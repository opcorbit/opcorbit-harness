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
import {
  DecisionCardError,
  DecisionCardService,
  type CreateDecisionCardInput,
  type DecisionCard,
  type DoubleConfirmChallenge,
  type MarkReadInput,
  type RevokeDecisionCardInput,
  type SubmitDecisionInput,
  type SubmitDecisionResult,
} from '../../plane1-isolation-and-bots/src/index.js';

export interface DecisionCardMetadata {
  readonly targetLabel?: string;
  readonly selectedOptionIds?: readonly string[];
  readonly rationale?: string | null;
  readonly confirmedStage1At?: string | null;
  readonly confirmedStage2At?: string | null;
}

export interface PersistedDecisionRecord {
  readonly card: DecisionCard;
  readonly targetLabel?: string;
  readonly selectedOptionIds?: readonly string[];
  readonly rationale?: string | null;
  readonly confirmedStage1At?: string | null;
  readonly confirmedStage2At?: string | null;
}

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
}

interface CommittedSnapshot extends StoreSnapshot {
  readonly fileImage: Buffer;
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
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
      selectedOptionIds: meta.selectedOptionIds
        ? [...meta.selectedOptionIds]
        : undefined,
    });
  }
  return {
    service: shadowService,
    orderedIds: [...source.orderedIds],
    metadataById,
  };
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

    const fileImage = this.readFileImage();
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
    };
    this.live = this.withWriteLock(fileImage, () => this.commitSnapshotToDisk(initial));
  }

  private readFileImage(): Buffer | null {
    try {
      return fs.readFileSync(this.storagePath);
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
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
    for (const rec of parsed.records) {
      cardsMap.set(rec.card.id, { ...rec.card });
      orderedIds.push(rec.card.id);
      metadataById.set(rec.card.id, {
        targetLabel: rec.targetLabel,
        selectedOptionIds: rec.selectedOptionIds
          ? [...rec.selectedOptionIds]
          : undefined,
        rationale: rec.rationale,
        confirmedStage1At: rec.confirmedStage1At,
        confirmedStage2At: rec.confirmedStage2At,
      });
    }
    return { service, orderedIds, metadataById, fileImage };
  }

  private withWriteLock<T>(expected: Buffer | null, write: () => T): T {
    const lockPath = `${this.storagePath}.lock`;
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new DecisionCardError(
        'PERSISTENCE_CONFLICT',
        `Another writer holds the decision store lock at ${this.filePath}`,
      );
    }

    try {
      const current = this.readFileImage();
      const matches = expected === null ? current === null : current?.equals(expected);
      if (!matches) {
        throw new DecisionCardError(
          'PERSISTENCE_CONFLICT',
          `Decision store changed at ${this.filePath}; reopen it before writing`,
        );
      }
      return write();
    } finally {
      fs.rmdirSync(lockPath);
    }
  }

  private serializeSnapshot(snapshot: StoreSnapshot): string {
    const records: PersistedDecisionRecord[] = snapshot.orderedIds.map((id) => {
      const card = snapshot.service.getCard(id);
      const meta = snapshot.metadataById.get(id);
      return {
        card,
        targetLabel: meta?.targetLabel,
        selectedOptionIds: meta?.selectedOptionIds,
        rationale: meta?.rationale,
        confirmedStage1At: meta?.confirmedStage1At,
        confirmedStage2At: meta?.confirmedStage2At,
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

  private commitSnapshotToDisk(snapshot: StoreSnapshot): CommittedSnapshot {
    const serialized = this.serializeSnapshot(snapshot);
    const fileImage = Buffer.from(serialized, 'utf8');
    this.persistWriter(this.storagePath, serialized);
    return { ...snapshot, fileImage };
  }

  /**
   * Executes `mutate` against a shadow clone, atomically commits the resulting
   * snapshot to disk, and ONLY publishes to `this.live` after disk commit succeeds.
   */
  private runCommitBeforePublish<T>(
    mutate: (shadow: StoreSnapshot) => T,
  ): T {
    const { committed, result } = this.withWriteLock(this.live.fileImage, () => {
      const shadow = cloneSnapshot(this.live);
      const result = mutate(shadow);
      return { committed: this.commitSnapshotToDisk(shadow), result };
    });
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
    input: CreateDecisionCardInput & { readonly targetLabel?: string },
  ): DecisionCard {
    return this.runCommitBeforePublish((shadow) => {
      const card = shadow.service.createCard(input);
      shadow.orderedIds.push(card.id);
      shadow.metadataById.set(card.id, {
        targetLabel: input.targetLabel,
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

  revokeCard(input: RevokeDecisionCardInput): DecisionCard {
    return this.runCommitBeforePublish((shadow) =>
      shadow.service.revokeCard(input),
    );
  }
}
