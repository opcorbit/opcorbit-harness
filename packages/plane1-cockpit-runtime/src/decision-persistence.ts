/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * File-backed persistence layer around `DecisionCardService` (`plane1-isolation-and-bots`)
 * enforcing strict Commit-Before-Publish:
 * every state mutation executes on an isolated shadow clone and is atomically flushed
 * (`tmp` + `fsync` + `rename`) BEFORE live in-memory state is updated. Writers compare
 * their loaded file image under an exclusive filesystem lock before committing.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { INTERNAL_SELF_USE_NOTICE } from '../../plane1-byos-drivers/src/types.js';
import {
  DecisionCardError,
  DecisionCardService,
  newDecisionAttemptId,
  type CreateDecisionCardInput,
  type DecisionCard,
  type DecisionIntent,
  type DoubleConfirmChallenge,
  type MarkReadInput,
  type RevokeDecisionCardInput,
  type SubmitDecisionInput,
  type SubmitDecisionResult,
} from '../../plane1-isolation-and-bots/src/decisions/index.js';

export interface DecisionCardOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly recommended?: boolean;
  readonly destructive?: boolean;
}

export interface DecisionCardMetadata {
  readonly targetLabel?: string;
  readonly options?: readonly DecisionCardOption[];
  readonly selectedOptionIds?: readonly string[];
  readonly rationale?: string | null;
  readonly confirmedStage1At?: string | null;
  readonly confirmedStage2At?: string | null;
}

export interface PersistedDecisionRecord {
  readonly card: DecisionCard;
  readonly targetLabel?: string;
  readonly options?: readonly DecisionCardOption[];
  readonly selectedOptionIds?: readonly string[];
  readonly rationale?: string | null;
  readonly confirmedStage1At?: string | null;
  readonly confirmedStage2At?: string | null;
  readonly attempts?: readonly DecisionAttempt[];
}

export interface DecisionPermission {
  readonly cardId: string;
  readonly canView: boolean;
  readonly canDecide: boolean;
  readonly checkedAt: string;
  readonly policyEpoch: number;
  readonly controlEpoch: number;
}

interface DecisionScope {
  readonly cardId: string;
  readonly runId: string | null;
  readonly taskId: string | null;
}

const BYOS_DECISION_AUDIT = {
  internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
  retryInterceptionSupported: false,
  externalCustomerDeliveryBlocked: true,
} as const;

interface ByosDecisionEvidence {
  readonly displayedNotice?: string;
  readonly audit?: {
    readonly internalSelfUseNotice?: string;
    readonly retryInterceptionSupported?: boolean;
    readonly externalCustomerDeliveryBlocked?: boolean;
  };
}

export type Ip01DecisionSourceEvidence = {
  readonly tenantId: string;
  readonly projectId: string;
  readonly reportId: string;
  readonly version: number;
  readonly originalRef: string;
  readonly sha256: string;
  readonly authorActorId: string;
};

export interface DecisionAttemptInput extends Omit<SubmitDecisionInput, 'action'>, DecisionCardMetadata {
  readonly entry: 'cockpit' | 'mobile';
  readonly sourceOperationId?: string;
  readonly reportSource?: Ip01DecisionSourceEvidence;
  readonly reportAdoption?: Ip01DecisionSourceEvidence & { readonly t4DecisionId: string };
  readonly intent: DecisionIntent;
  readonly permission: DecisionPermission;
  readonly scope: DecisionScope;
  readonly executionMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm';
  readonly byosEvidence?: ByosDecisionEvidence;
}

interface DecisionAction {
  readonly kind: 'execute_approved_scope';
  readonly decisionId: string;
  readonly scope: DecisionScope;
}

type DecisionFreezeReason = 'BYOS_NOTICE_MISSING' | 'BYOS_AUDIT_MISSING';

export interface DecisionAttempt extends Omit<DecisionAttemptInput, 'doubleConfirm'> {
  readonly attemptId: string;
  readonly recordedAt: string;
  readonly responseLost: boolean;
  readonly outcome: 'committed' | 'conflict' | 'blocked';
  readonly code?: string;
  readonly decisionId: string | null;
  readonly newActions: readonly DecisionAction[];
  readonly freezeReason?: DecisionFreezeReason;
  readonly byosAudit?: typeof BYOS_DECISION_AUDIT;
}

export type DecisionLookup =
  | { readonly access: 'lost' }
  | { readonly access: 'pending' }
  | {
      readonly access: 'visible';
      readonly card: DecisionCard;
      readonly decision: {
        readonly decisionId: string;
        readonly intent: DecisionIntent;
        readonly freezeReason?: DecisionFreezeReason;
        readonly newActions: readonly [];
      } | null;
    };

interface PersistedDecisionFileSchema {
  readonly schemaVersion: 1;
  readonly policyEpoch: number;
  readonly controlEpoch: number;
  readonly records: PersistedDecisionRecord[];
}

export type AtomicPersistWriter = (filePath: string, serialized: string) => void;

export interface FileBackedDecisionStoreOptions {
  readonly initialPolicyEpoch?: number;
  readonly initialControlEpoch?: number;
  /** Synchronously persist the supplied bytes atomically or throw. */
  readonly persistWriter?: AtomicPersistWriter;
}

function defaultAtomicPersistWriter(filePath: string, serialized: string): void {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, serialized, 'utf8');
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error on rollback
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup error
    }
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, filePath);
  syncDirectory(dir);
}

function syncDirectory(dir: string): void {
  const dirFd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(dirFd);
  } finally {
    fs.closeSync(dirFd);
  }
}

interface StoreSnapshot {
  service: DecisionCardService;
  orderedIds: string[];
  metadataById: Map<string, DecisionCardMetadata>;
  attemptsById: Map<string, readonly DecisionAttempt[]>;
}

interface CommittedSnapshot extends StoreSnapshot {
  readonly fileImage: Buffer;
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function readFileImage(storagePath: string): Buffer | null {
  try {
    return fs.readFileSync(storagePath);
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

const LOCK_HEADER = 'opcorbit-decision-store:sqlite:v1';
const LOCK_MARKER_LIMIT = 128;
const LOCK_APPLICATION_ID = 0x4f4f484c;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

function lockConflict(storagePath: string): DecisionCardError {
  return new DecisionCardError(
    'PERSISTENCE_CONFLICT',
    `Another writer or an unrecognized lock blocks the decision store at ${storagePath}`,
  );
}

function lockDatabasePath(lockPath: string, id: string): string {
  return path.join(path.dirname(lockPath), `.decision-lock-${id}.sqlite`);
}

function publishLockFile(lockPath: string): void {
  const id = crypto.randomUUID();
  const databasePath = lockDatabasePath(lockPath, id);
  const markerPath = databasePath + '.marker';
  fs.closeSync(fs.openSync(databasePath, 'wx', 0o600));
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`PRAGMA application_id = ${LOCK_APPLICATION_ID}`);
  } finally {
    database.close();
  }

  const inode = fs.lstatSync(databasePath, { bigint: true }).ino;
  const fd = fs.openSync(markerPath, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, `${LOCK_HEADER}\n${id}\n${inode}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    // Publish the fully initialized pair in one step. An interrupted candidate
    // before the link is unreferenced and can never become a competing lock.
    try {
      fs.linkSync(markerPath, lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      fs.unlinkSync(databasePath);
    }
  } finally {
    fs.unlinkSync(markerPath);
  }
}

function readLockMarker(lockPath: string, storagePath: string): { id: string; inode: bigint } {
  const entry = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!entry?.isFile() || entry.size > LOCK_MARKER_LIMIT) throw lockConflict(storagePath);

  // The marker has a separate inode from the database. Opening and closing a
  // raw database fd could release a POSIX lock held by another SQLite connection.
  const fd = fs.openSync(
    lockPath,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > LOCK_MARKER_LIMIT) throw lockConflict(storagePath);
    const bytes = Buffer.alloc(LOCK_MARKER_LIMIT);
    const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const [header, id, inode, end, extra] = bytes.toString('utf8', 0, length).split('\n');
    if (
      header !== LOCK_HEADER || !id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
      !inode || !/^[1-9][0-9]*$/.test(inode) || end !== '' || extra !== undefined
    ) {
      throw lockConflict(storagePath);
    }
    return { id, inode: BigInt(inode) };
  } finally {
    fs.closeSync(fd);
  }
}

function beginExclusiveWrite(database: DatabaseSync, storagePath: string): void {
  try {
    database.exec('BEGIN IMMEDIATE');
  } catch (error) {
    const errcode = (error as { errcode?: number }).errcode;
    const primaryCode = errcode === undefined ? undefined : errcode & 0xff;
    if (primaryCode === SQLITE_BUSY || primaryCode === SQLITE_LOCKED) throw lockConflict(storagePath);
    throw error;
  }
}

class CurrentDecisionWriteLock {
  readonly #storagePath: string;

  private constructor(storagePath: string) {
    this.#storagePath = storagePath;
  }

  get storagePath(): string {
    return this.#storagePath;
  }

  static run<T>(
    storagePath: string,
    expected: Buffer | null | undefined,
    write: (lock: CurrentDecisionWriteLock, current: Buffer | null) => T,
    readOnly = false,
  ): T {
    const lockPath = `${storagePath}.lock`;
    if (readOnly) {
      if (!fs.lstatSync(lockPath, { throwIfNoEntry: false })) {
        const current = readFileImage(storagePath);
        // A legacy file can predate the lock. If a writer published it during
        // the read, join that lock before exposing the newer snapshot.
        if (!fs.lstatSync(lockPath, { throwIfNoEntry: false })) {
          return write(new CurrentDecisionWriteLock(storagePath), current);
        }
      }
    } else {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      if (!fs.lstatSync(lockPath, { throwIfNoEntry: false })) publishLockFile(lockPath);
    }
    const marker = readLockMarker(lockPath, storagePath);
    const databasePath = lockDatabasePath(lockPath, marker.id);
    const entry = fs.lstatSync(databasePath, { bigint: true, throwIfNoEntry: false });
    if (!entry?.isFile() || entry.ino !== marker.inode) throw lockConflict(storagePath);
    // A valid lock never writes after publication and has no recovery sidecars.
    for (const suffix of ['-journal', '-wal', '-shm']) {
      if (fs.lstatSync(databasePath + suffix, { throwIfNoEntry: false })) {
        throw lockConflict(storagePath);
      }
    }

    const database = new DatabaseSync(databasePath);
    try {
      // Native SQLite coordinates both connections in the same process and
      // processes on the same host. This transaction never writes lock data.
      if (expected === undefined && !readOnly) database.exec('PRAGMA busy_timeout = 5000');
      beginExclusiveWrite(database, storagePath);
      const named = fs.lstatSync(databasePath, { bigint: true, throwIfNoEntry: false });
      const currentMarker = readLockMarker(lockPath, storagePath);
      if (
        !named?.isFile() || named.dev !== entry.dev || named.ino !== entry.ino ||
        currentMarker.id !== marker.id || currentMarker.inode !== marker.inode ||
        database.prepare('PRAGMA application_id').get()?.application_id !== LOCK_APPLICATION_ID
      ) {
        throw lockConflict(storagePath);
      }
      const current = readFileImage(storagePath);
      if (expected !== undefined && !(expected === null ? current === null : current?.equals(expected))) {
        throw new DecisionCardError(
          'PERSISTENCE_CONFLICT',
          `Decision store changed at ${storagePath}; reopen it before writing`,
        );
      }
      return write(new CurrentDecisionWriteLock(storagePath), current);
    } finally {
      // Closing rolls back the reservation. Process and worker termination
      // also close the native handle, so no ownership is inferred from time.
      database.close();
    }
  }
}

function getInternalCardsMap(
  service: DecisionCardService,
): Map<string, DecisionCard> {
  return (service as unknown as { cards: Map<string, DecisionCard> }).cards;
}

function cloneSnapshot(source: StoreSnapshot): StoreSnapshot {
  const shadowService = new DecisionCardService(
    source.service.getCurrentPolicyEpoch(),
    source.service.getCurrentControlEpoch(),
  );
  const srcCards = getInternalCardsMap(source.service);
  const dstCards = getInternalCardsMap(shadowService);
  for (const [id, card] of srcCards.entries()) {
    dstCards.set(id, { ...card });
  }
  const metadataById = new Map<string, DecisionCardMetadata>();
  for (const [id, meta] of source.metadataById.entries()) {
    metadataById.set(id, {
      ...meta,
      options: meta.options ? meta.options.map((opt) => ({ ...opt })) : undefined,
      selectedOptionIds: meta.selectedOptionIds
        ? [...meta.selectedOptionIds]
        : undefined,
    });
  }
  return {
    service: shadowService,
    orderedIds: [...source.orderedIds],
    metadataById,
    attemptsById: new Map(source.attemptsById),
  };
}

function checkedBy(
  permission: DecisionPermission,
  cardId: string,
  service: DecisionCardService,
  at: string,
): boolean {
  const checkedAt = Date.parse(permission.checkedAt);
  return permission.cardId === cardId && permission.canView === true &&
    Number.isFinite(checkedAt) && checkedAt <= Date.parse(at) &&
    permission.policyEpoch === service.getCurrentPolicyEpoch() &&
    permission.controlEpoch === service.getCurrentControlEpoch();
}

function freezeByosExecution(input: DecisionAttemptInput): DecisionFreezeReason | undefined {
  if (input.executionMode !== 'byos_internal_self_use' || input.intent !== 'approve') return;
  if (input.byosEvidence?.displayedNotice !== INTERNAL_SELF_USE_NOTICE) return 'BYOS_NOTICE_MISSING';
  const audit = input.byosEvidence.audit;
  if (
    audit?.internalSelfUseNotice !== INTERNAL_SELF_USE_NOTICE ||
    audit.retryInterceptionSupported !== false ||
    audit.externalCustomerDeliveryBlocked !== true
  ) return 'BYOS_AUDIT_MISSING';
}

export class FileBackedDecisionStore {
  readonly filePath: string;
  private readonly storagePath: string;
  private readonly persistWriter: AtomicPersistWriter;
  private live: CommittedSnapshot;

  constructor(filePath: string, options: FileBackedDecisionStoreOptions = {}) {
    this.filePath = path.resolve(filePath);
    // Resolve an existing alias so writers through it lock and replace the same file.
    try {
      this.storagePath = fs.realpathSync(this.filePath);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      this.storagePath = this.filePath;
    }
    this.persistWriter = options.persistWriter ?? defaultAtomicPersistWriter;

    const fileImage = readFileImage(this.storagePath);
    if (fileImage !== null) {
      const raw = fileImage.toString('utf8').trim();
      if (raw) {
        this.live = this.loadSnapshot(fileImage, raw);
        return;
      }
    }

    const initial: StoreSnapshot = {
      service: new DecisionCardService(
        options.initialPolicyEpoch ?? 1,
        options.initialControlEpoch ?? 1,
      ),
      orderedIds: [],
      metadataById: new Map(),
      attemptsById: new Map(),
    };
    this.live = CurrentDecisionWriteLock.run(this.storagePath, fileImage, (lock) =>
      this.commitSnapshotToDisk(lock, initial),
    );
  }

  private loadSnapshot(fileImage: Buffer, raw: string): CommittedSnapshot {
    const parsed = JSON.parse(raw) as Partial<PersistedDecisionFileSchema> | null;
    if (
      parsed?.schemaVersion !== 1 ||
      typeof parsed.policyEpoch !== 'number' ||
      typeof parsed.controlEpoch !== 'number' ||
      !Array.isArray(parsed.records)
    ) {
      throw new DecisionCardError(
        'CORRUPT_PERSISTENCE_STORE',
        `Invalid persisted decision store format at ${this.filePath}`,
      );
    }
    const service = new DecisionCardService(parsed.policyEpoch, parsed.controlEpoch);
    const cardsMap = getInternalCardsMap(service);
    const orderedIds: string[] = [];
    const metadataById = new Map<string, DecisionCardMetadata>();
    const attemptsById = new Map<string, readonly DecisionAttempt[]>();
    for (const rec of parsed.records) {
      cardsMap.set(rec.card.id, { ...rec.card });
      orderedIds.push(rec.card.id);
      metadataById.set(rec.card.id, {
        targetLabel: rec.targetLabel,
        options: Array.isArray(rec.options)
          ? rec.options.map((opt) => ({ ...opt }))
          : undefined,
        selectedOptionIds: rec.selectedOptionIds
          ? [...rec.selectedOptionIds]
          : undefined,
        rationale: rec.rationale,
        confirmedStage1At: rec.confirmedStage1At,
        confirmedStage2At: rec.confirmedStage2At,
      });
      if (rec.attempts) attemptsById.set(rec.card.id, rec.attempts);
    }
    return { service, orderedIds, metadataById, attemptsById, fileImage };
  }

  private snapshotFromDisk(fileImage: Buffer | null): CommittedSnapshot {
    if (!fileImage) {
      throw new DecisionCardError('CORRUPT_PERSISTENCE_STORE', 'The decision store file disappeared.');
    }
    return this.live.fileImage.equals(fileImage)
      ? this.live
      : this.loadSnapshot(fileImage, fileImage.toString('utf8'));
  }

  private readCommittedSnapshot<T>(inspect: (latest: CommittedSnapshot) => T): T {
    return CurrentDecisionWriteLock.run(this.storagePath, undefined, (_lock, current) => {
      const latest = this.snapshotFromDisk(current);
      // A writer can die between rename and directory fsync. Confirm durability
      // under the same lock before exposing that file as an original decision.
      const fd = fs.openSync(this.storagePath, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      syncDirectory(path.dirname(this.storagePath));
      return inspect(latest);
    }, true);
  }

  private serializeSnapshot(snapshot: StoreSnapshot): string {
    const records: PersistedDecisionRecord[] = snapshot.orderedIds.map((id) => {
      const card = snapshot.service.getCard(id);
      const meta = snapshot.metadataById.get(id);
      return {
        card,
        targetLabel: meta?.targetLabel,
        options: meta?.options ? meta.options.map((opt) => ({ ...opt })) : undefined,
        selectedOptionIds: meta?.selectedOptionIds,
        rationale: meta?.rationale,
        confirmedStage1At: meta?.confirmedStage1At,
        confirmedStage2At: meta?.confirmedStage2At,
        attempts: snapshot.attemptsById.get(id),
      };
    });
    const payload: PersistedDecisionFileSchema = {
      schemaVersion: 1,
      policyEpoch: snapshot.service.getCurrentPolicyEpoch(),
      controlEpoch: snapshot.service.getCurrentControlEpoch(),
      records,
    };
    return JSON.stringify(payload, null, 2) + '\n';
  }

  private commitSnapshotToDisk(lock: CurrentDecisionWriteLock, snapshot: StoreSnapshot): CommittedSnapshot {
    const serialized = this.serializeSnapshot(snapshot);
    const fileImage = Buffer.from(serialized, 'utf8');
    this.persistWriter(lock.storagePath, serialized);
    return { ...snapshot, fileImage };
  }

  /**
   * Executes `mutate` against a shadow clone, atomically commits the resulting
   * snapshot to disk, and ONLY publishes to `this.live` after disk commit succeeds.
   */
  private runCommitBeforePublish<T>(
    mutate: (shadow: StoreSnapshot) => T,
    useLatest = false,
  ): T {
    const { committed, result } = CurrentDecisionWriteLock.run(
      this.storagePath,
      useLatest ? undefined : this.live.fileImage,
      (lock, current) => {
        const shadow = cloneSnapshot(useLatest ? this.snapshotFromDisk(current) : this.live);
        const result = mutate(shadow);
        return { committed: this.commitSnapshotToDisk(lock, shadow), result };
      },
    );
    this.live = committed;
    return result;
  }

  getCurrentPolicyEpoch(): number {
    return this.live.service.getCurrentPolicyEpoch();
  }

  getCurrentControlEpoch(): number {
    return this.live.service.getCurrentControlEpoch();
  }

  advancePolicyEpoch(nextEpoch: number, reason: string): number {
    return this.runCommitBeforePublish((shadow) =>
      shadow.service.advancePolicyEpoch(nextEpoch, reason),
    );
  }

  advanceControlEpoch(nextControlEpoch: number): number {
    return this.runCommitBeforePublish((shadow) =>
      shadow.service.advanceControlEpoch(nextControlEpoch),
    );
  }

  hasCard(cardId: string): boolean {
    return this.live.orderedIds.includes(cardId);
  }

  createCard(
    input: CreateDecisionCardInput & {
      readonly targetLabel?: string;
      readonly options?: readonly DecisionCardOption[];
    },
  ): DecisionCard {
    return this.runCommitBeforePublish((shadow) => {
      const card = shadow.service.createCard(input);
      shadow.orderedIds.push(card.id);
      shadow.metadataById.set(card.id, {
        targetLabel: input.targetLabel,
        options: input.options?.length
          ? input.options.map((opt) => ({ ...opt }))
          : undefined,
      });
      return card;
    });
  }

  getCard(cardId: string): DecisionCard {
    return this.live.service.getCard(cardId);
  }

  getMetadata(cardId: string): DecisionCardMetadata {
    const meta = this.live.metadataById.get(cardId);
    if (!meta) return {};
    return {
      ...meta,
      options: meta.options ? meta.options.map((opt) => ({ ...opt })) : undefined,
      selectedOptionIds: meta.selectedOptionIds
        ? [...meta.selectedOptionIds]
        : undefined,
    };
  }

  listCards(): DecisionCard[] {
    return this.live.orderedIds.map((id) => this.live.service.getCard(id));
  }

  markRead(input: MarkReadInput): DecisionCard {
    return this.runCommitBeforePublish((shadow) =>
      shadow.service.markRead(input),
    );
  }

  initiateDoubleConfirm(cardId: string): DoubleConfirmChallenge {
    return this.runCommitBeforePublish((shadow) =>
      shadow.service.initiateDoubleConfirm(cardId),
    );
  }

  submitDecision(
    input: SubmitDecisionInput & {
      readonly selectedOptionIds?: readonly string[];
      readonly rationale?: string | null;
      readonly confirmedStage1At?: string | null;
      readonly confirmedStage2At?: string | null;
    },
  ): SubmitDecisionResult {
    return this.runCommitBeforePublish((shadow) => {
      const result = shadow.service.submitDecision(input);
      const prev = shadow.metadataById.get(input.cardId) ?? {};
      shadow.metadataById.set(input.cardId, {
        ...prev,
        selectedOptionIds: input.selectedOptionIds ?? prev.selectedOptionIds,
        rationale: input.rationale ?? prev.rationale,
        confirmedStage1At: input.confirmedStage1At ?? prev.confirmedStage1At,
        confirmedStage2At: input.confirmedStage2At ?? prev.confirmedStage2At,
      });
      return result;
    });
  }

  /** Submit each independently authorized entry once. A loser is an audited attempt. */
  submitDecisionAttempt(input: DecisionAttemptInput): DecisionAttempt {
    const attemptId = newDecisionAttemptId();
    const {
      cardId, actorId, entry, sourceOperationId, intent, expectedVersion, expectedPolicyEpoch, doubleConfirm,
      targetLabel, selectedOptionIds, rationale, confirmedStage1At, confirmedStage2At,
      executionMode,
    } = input;
    const permission = { ...input.permission };
    const scope = { ...input.scope };
    return this.runCommitBeforePublish((shadow) => {
      const card = shadow.service.getCard(cardId);
      const recordedAt = new Date().toISOString();
      const raw = {
        attemptId, cardId, actorId, entry, sourceOperationId, intent, expectedVersion, expectedPolicyEpoch,
        permission, scope, executionMode, recordedAt, responseLost: false, targetLabel,
        selectedOptionIds: selectedOptionIds?.slice(), rationale, confirmedStage1At, confirmedStage2At,
        byosEvidence: input.byosEvidence ? structuredClone(input.byosEvidence) : undefined,
        reportSource: input.reportSource ? { ...input.reportSource } : undefined,
        reportAdoption: input.reportAdoption ? { ...input.reportAdoption } : undefined,
        byosAudit: executionMode === 'byos_internal_self_use' ? BYOS_DECISION_AUDIT : undefined,
      };
      let attempt: DecisionAttempt;
      let freezeReason: DecisionFreezeReason | undefined;
      const reject = (code: string) => new DecisionCardError(code, code);
      try {
        if (permission.canView !== true || permission.cardId !== cardId) throw reject('ACCESS_LOST');
        if (permission.canDecide !== true) throw reject('DECISION_PERMISSION_DENIED');
        if (scope.cardId !== card.id || scope.runId !== card.runId || scope.taskId !== card.taskId) {
          throw reject('DECISION_SCOPE_MISMATCH');
        }
        if (
          (entry !== 'cockpit' && entry !== 'mobile') || !actorId.trim() ||
          (executionMode !== 'byos_internal_self_use' && executionMode !== 'byok' && executionMode !== 'n1x_vllm')
        ) throw reject('INVALID_DECISION_ATTEMPT');
        if (intent !== 'approve' && intent !== 'reject' && intent !== 'review_report' && intent !== 'adopt_report' && intent !== 'defer') {
          throw reject('INVALID_DECISION_ACTION');
        }
        if (permission.policyEpoch !== shadow.service.getCurrentPolicyEpoch()) throw reject('STALE_POLICY_EPOCH');
        if (permission.controlEpoch !== shadow.service.getCurrentControlEpoch()) throw reject('STALE_CONTROL_EPOCH');
        if (!checkedBy(permission, cardId, shadow.service, recordedAt)) throw reject('DECISION_PERMISSION_DENIED');

        freezeReason = freezeByosExecution(input);
        if (entry === 'mobile' && freezeReason) throw reject(freezeReason);
        const result = shadow.service.submitDecision({
          cardId, actorId, expectedVersion, expectedPolicyEpoch, doubleConfirm, intent,
          action: intent === 'reject' ? 'reject' : 'approve',
          expectedControlEpoch: permission.controlEpoch,
        });
        const decisionId = result.serverReceiptId;
        const newActions: DecisionAction[] = intent === 'approve' && !freezeReason
          ? [{ kind: 'execute_approved_scope', decisionId, scope }]
          : [];
        attempt = { ...raw, outcome: 'committed', decisionId, newActions, freezeReason };

        const prev = shadow.metadataById.get(cardId);
        shadow.metadataById.set(cardId, {
          ...prev, selectedOptionIds: raw.selectedOptionIds ?? prev?.selectedOptionIds,
          rationale, confirmedStage1At, confirmedStage2At,
        });
      } catch (error) {
        if (!(error instanceof DecisionCardError)) throw error;
        const conflict = error.code === 'CARD_ALREADY_DECIDED';
        attempt = {
          ...raw, outcome: conflict ? 'conflict' : 'blocked', code: error.code,
          decisionId: conflict ? card.serverReceiptId : null, newActions: [], freezeReason,
        };
      }
      shadow.attemptsById.set(cardId, [...(shadow.attemptsById.get(cardId) ?? []), attempt]);
      return structuredClone(attempt);
    }, true);
  }

  /** Server-side audit only. Callers must not use raw attempts as a client projection. */
  getDecisionAttempts(cardId: string): readonly DecisionAttempt[] {
    return this.readCommittedSnapshot((latest) =>
      structuredClone(latest.attemptsById.get(cardId) ?? []),
    );
  }

  /** A transport may record a known response loss without re-submitting the intent. */
  recordDecisionResponseLoss(cardId: string, attemptId: string): void {
    this.runCommitBeforePublish((shadow) => {
      const attempts = shadow.attemptsById.get(cardId) ?? [];
      if (!attempts.some((attempt) => attempt.attemptId === attemptId)) {
        throw new DecisionCardError('ATTEMPT_NOT_FOUND', 'Decision attempt not found.');
      }
      shadow.attemptsById.set(cardId, attempts.map((attempt) =>
        attempt.attemptId === attemptId ? { ...attempt, responseLost: true } : attempt,
      ));
    }, true);
  }

  /** Reconciliation is read-only and never returns newly eligible actions. */
  lookupDecision(cardId: string, permission: DecisionPermission): DecisionLookup {
    if (permission.canView !== true || permission.cardId !== cardId) return { access: 'lost' };
    try {
      return this.readCommittedSnapshot((latest) => {
        if (!checkedBy(permission, cardId, latest.service, new Date().toISOString())) return { access: 'lost' };
        const card = latest.service.getCard(cardId);
        const winner = latest.attemptsById.get(cardId)?.find((attempt) => attempt.outcome === 'committed');
        const decision = winner?.decisionId ? {
          decisionId: winner.decisionId, intent: winner.intent, freezeReason: winner.freezeReason,
          newActions: [] as const,
        } : null;
        return { access: 'visible', card, decision };
      });
    } catch (error) {
      if (error instanceof DecisionCardError && error.code === 'PERSISTENCE_CONFLICT') {
        return { access: 'pending' };
      }
      throw error;
    }
  }

  revokeCard(input: RevokeDecisionCardInput): DecisionCard {
    return this.runCommitBeforePublish((shadow) =>
      shadow.service.revokeCard(input),
    );
  }
}
