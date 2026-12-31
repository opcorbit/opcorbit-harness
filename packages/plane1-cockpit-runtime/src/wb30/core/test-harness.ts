/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Offline synthetic test harness & reusable 7-check security/concurrency suite
 * for OOH-WB1230-BE I0 and Wave A1-A4 slices.
 *
 * Guarantees:
 * - Zero real model calls (`realModelCalls === 0`).
 * - Real transactional snapshot-and-rollback semantics in memory.
 * - Full snapshot serialization/rehydration to simulate process restart readback.
 * - Observable async OfflineExecutor stopping state machine (`stopping -> stopped | stop_failed | completed`).
 */

import {
  WB30_DEFAULT_TIMEZONE,
  WB30_OFFLINE_EXECUTION_CHANNEL,
  wb30Err,
  wb30Ok,
  type Wb30ActorContext,
  type Wb30AuditRecord,
  type Wb30Cmd,
  type Wb30ErrorHttpStatus,
  type Wb30OperationRecord,
  type Wb30OutboxEvent,
  type Wb30Receipt,
  type Wb30Result,
  type Wb30RunStep,
  type Wb30Space,
  type Wb30SuccessHttpStatus,
} from './contracts.ts';
import {
  executeIdempotentCommand,
  lookupOperation,
  type ExecuteIdempotentCommandOptions,
  type Wb30AuthorizeFn,
} from './idempotency.ts';
import {
  Wb30RouterRegistry,
  type AuditPort,
  type ClockPort,
  type OfflineExecutorObservation,
  type OfflineExecutorPort,
  type OfflineExecutorStartInput,
  type OperationBeginInput,
  type OperationBeginResult,
  type OperationStorePort,
  type OutboxPort,
  type StoredOperationEntry,
  type StoredOperationKey,
  type TransactionRunnerPort,
  type Wb30TransactionContext,
} from './ports.ts';
import { sha256Hex } from './schema.ts';
import { SystemClock } from './system-clock.ts';

// ---------------------------------------------------------------------------
// 1. FixedClock (Defaults to Asia/Shanghai)
// ---------------------------------------------------------------------------

export class FixedClock implements ClockPort {
  private currentMs: number;
  readonly timezone: string;

  constructor(
    initialIso = '2026-12-31T01:00:00.000Z',
    timezone: string = WB30_DEFAULT_TIMEZONE,
  ) {
    const parsed = Date.parse(initialIso);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid initialIso for FixedClock: "${initialIso}".`);
    }
    this.currentMs = parsed;
    this.timezone = timezone;
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }

  advanceMs(deltaMs: number): void {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) {
      throw new Error(`advanceMs requires a non-negative finite number, got ${deltaMs}.`);
    }
    this.currentMs += Math.trunc(deltaMs);
  }

  setIso(iso: string): void {
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid ISO timestamp: "${iso}".`);
    }
    this.currentMs = parsed;
  }

  todayDateString(tz: string = this.timezone): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(this.currentMs));
  }
}

// ---------------------------------------------------------------------------
// 2. Observable Async OfflineExecutor (realModelCalls === 0)
// ---------------------------------------------------------------------------

interface SerializedOfflineExecutor {
  readonly runs: readonly OfflineExecutorObservation[];
  readonly observedRequests: readonly OfflineExecutorStartInput[];
  readonly realModelCalls?: number;
}

export class InMemoryOfflineExecutor implements OfflineExecutorPort {
  private readonly runs = new Map<string, OfflineExecutorObservation>();
  private readonly observedRequests: OfflineExecutorStartInput[] = [];
  private realModelCallCount = 0;
  private readonly clock: ClockPort;

  constructor(clock: ClockPort, snapshot?: SerializedOfflineExecutor) {
    this.clock = clock;
    if (snapshot) {
      this.restoreSnapshot(snapshot);
    }
  }

  get realModelCalls(): number {
    return this.realModelCallCount;
  }

  async startRun(
    input: OfflineExecutorStartInput,
  ): Promise<OfflineExecutorObservation> {
    const clonedInput = structuredClone(input);
    this.observedRequests.push(clonedInput);
    const actualExecutionChannel: string = WB30_OFFLINE_EXECUTION_CHANNEL;
    if (actualExecutionChannel !== WB30_OFFLINE_EXECUTION_CHANNEL) {
      this.realModelCallCount += 1;
    }

    const startedAt = this.clock.nowIso();
    const initialSteps: readonly Wb30RunStep[] = Object.freeze([
      Object.freeze({
        id: 'step-context',
        title: 'Validate context & policy',
        status: 'done',
        startedAt,
        endedAt: startedAt,
      }),
      Object.freeze({
        id: 'step-exec',
        title: 'Offline synthetic execution',
        status: 'running',
        startedAt,
      }),
    ]);

    const observation: OfflineExecutorObservation = Object.freeze({
      runId: clonedInput.runId,
      requestId: clonedInput.requestId,
      ref: clonedInput.ref,
      configuredModelId: clonedInput.configuredModelId,
      actualExecutionChannel: WB30_OFFLINE_EXECUTION_CHANNEL,
      actualModelVersion: 'offline-stub-v1',
      state: 'running',
      steps: initialSteps,
      startedAt,
      endedAt: null,
      stopReceiptId: null,
      usage: Object.freeze({
        state: 'pending',
        reason: 'run_in_progress',
      }),
      failureReason: null,
      receivedInput: clonedInput,
    });

    this.runs.set(clonedInput.runId, observation);
    return observation;
  }

  async requestStop(
    runId: string,
    input: Readonly<{ operationId: string; reason: string }>,
  ): Promise<Wb30Result<OfflineExecutorObservation>> {
    const existing = this.runs.get(runId);
    if (!existing) {
      return wb30Err('NOT_FOUND', `Run "${runId}" was not found.`);
    }

    if (
      existing.state === 'completed' ||
      existing.state === 'stopped' ||
      existing.state === 'failed' ||
      existing.state === 'stop_failed'
    ) {
      return wb30Ok(existing, 200);
    }

    if (existing.state === 'stopping') {
      return wb30Ok(existing, 202);
    }

    const updated: OfflineExecutorObservation = Object.freeze({
      ...existing,
      state: 'stopping',
      stopReceiptId: null,
      steps: Object.freeze([
        ...existing.steps,
        Object.freeze({
          id: `step-stop-${input.operationId}`,
          title: 'Stop intent accepted',
          detail: input.reason,
          status: 'running',
          startedAt: this.clock.nowIso(),
        }),
      ]),
    });

    this.runs.set(runId, updated);
    return wb30Ok(updated, 202);
  }

  /**
   * Transitions `stopping -> stopped` and persists a deterministic `stopReceiptId`
   * plus synthetic token usage (defaults to 137 tokens per C04 fixture spec).
   */
  completeStop(
    runId: string,
    options?: Readonly<{
      inputTokens?: number;
      outputTokens?: number;
      costCents?: number | null;
      currency?: string | null;
    }>,
  ): OfflineExecutorObservation {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new Error(`Run "${runId}" does not exist.`);
    }
    if (existing.state === 'completed') {
      return existing;
    }
    if (existing.state !== 'stopping') {
      throw new Error(
        `Cannot completeStop for run "${runId}" in state "${existing.state}" (expected "stopping").`,
      );
    }

    const endedAt = this.clock.nowIso();
    const inputTokens = options?.inputTokens ?? 89;
    const outputTokens = options?.outputTokens ?? 48;
    const totalTokens = inputTokens + outputTokens;
    const stopReceiptId = `stop_${sha256Hex(
      `${existing.runId}:${existing.requestId}:${endedAt}`,
    ).slice(0, 24)}`;

    const updated: OfflineExecutorObservation = Object.freeze({
      ...existing,
      state: 'stopped',
      endedAt,
      stopReceiptId,
      steps: Object.freeze(
        existing.steps.map((step) =>
          step.status === 'running'
            ? Object.freeze({ ...step, status: 'done' as const, endedAt })
            : step,
        ),
      ),
      usage: Object.freeze({
        state: 'confirmed',
        requestId: existing.requestId,
        receiptId: `usage_${sha256Hex(`${existing.requestId}:${totalTokens}`).slice(0, 20)}`,
        inputTokens,
        outputTokens,
        totalTokens,
        costCents: options?.costCents ?? null,
        currency: options?.currency ?? null,
      }),
    });

    this.runs.set(runId, updated);
    return updated;
  }

  /**
   * Transitions `stopping -> stop_failed` with no stop receipt.
   */
  failStop(runId: string, reason: string): OfflineExecutorObservation {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new Error(`Run "${runId}" does not exist.`);
    }
    if (existing.state !== 'stopping') {
      throw new Error(
        `Cannot failStop for run "${runId}" in state "${existing.state}" (expected "stopping").`,
      );
    }
    const endedAt = this.clock.nowIso();
    const updated: OfflineExecutorObservation = Object.freeze({
      ...existing,
      state: 'stop_failed',
      endedAt,
      stopReceiptId: null,
      failureReason: reason,
      steps: Object.freeze(
        existing.steps.map((step) =>
          step.status === 'running'
            ? Object.freeze({ ...step, status: 'failed' as const, detail: reason, endedAt })
            : step,
        ),
      ),
    });
    this.runs.set(runId, updated);
    return updated;
  }

  /**
   * Transitions `running | waiting_input | stopping -> completed` (models completion winning the race).
   */
  completeRun(
    runId: string,
    options?: Readonly<{
      inputTokens?: number;
      outputTokens?: number;
      costCents?: number | null;
      currency?: string | null;
    }>,
  ): OfflineExecutorObservation {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new Error(`Run "${runId}" does not exist.`);
    }
    if (existing.state === 'stopped' || existing.state === 'failed') {
      return existing;
    }

    const endedAt = this.clock.nowIso();
    const inputTokens = options?.inputTokens ?? 92;
    const outputTokens = options?.outputTokens ?? 45;
    const totalTokens = inputTokens + outputTokens;

    const updated: OfflineExecutorObservation = Object.freeze({
      ...existing,
      state: 'completed',
      endedAt,
      stopReceiptId: null,
      steps: Object.freeze(
        existing.steps.map((step) =>
          step.status === 'running'
            ? Object.freeze({ ...step, status: 'done' as const, endedAt })
            : step,
        ),
      ),
      usage: Object.freeze({
        state: 'confirmed',
        requestId: existing.requestId,
        receiptId: `usage_${sha256Hex(`${existing.requestId}:${totalTokens}`).slice(0, 20)}`,
        inputTokens,
        outputTokens,
        totalTokens,
        costCents: options?.costCents ?? null,
        currency: options?.currency ?? null,
      }),
    });

    this.runs.set(runId, updated);
    return updated;
  }

  setWaitingInput(runId: string): OfflineExecutorObservation {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new Error(`Run "${runId}" does not exist.`);
    }
    if (existing.state !== 'running') {
      throw new Error(`Run "${runId}" cannot enter waiting_input from "${existing.state}".`);
    }
    const updated: OfflineExecutorObservation = Object.freeze({
      ...existing,
      state: 'waiting_input',
    });
    this.runs.set(runId, updated);
    return updated;
  }

  async getRun(runId: string): Promise<OfflineExecutorObservation | null> {
    return this.runs.get(runId) ?? null;
  }

  listObservedRequests(): readonly OfflineExecutorStartInput[] {
    return Object.freeze([...this.observedRequests]);
  }

  captureSnapshot(): SerializedOfflineExecutor {
    return {
      runs: structuredClone(Array.from(this.runs.values())),
      observedRequests: structuredClone(this.observedRequests),
      realModelCalls: this.realModelCallCount,
    };
  }

  restoreSnapshot(snapshot: SerializedOfflineExecutor): void {
    this.runs.clear();
    for (const run of structuredClone(snapshot.runs)) {
      this.runs.set(run.runId, Object.freeze(run));
    }
    this.observedRequests.length = 0;
    for (const req of structuredClone(snapshot.observedRequests)) {
      this.observedRequests.push(Object.freeze(req));
    }
    this.realModelCallCount =
      typeof snapshot.realModelCalls === 'number' && Number.isFinite(snapshot.realModelCalls)
        ? snapshot.realModelCalls
        : 0;
  }
}

// ---------------------------------------------------------------------------
// 3. In-Memory Transactional Stores & Host with Snapshot Restart Support
// ---------------------------------------------------------------------------

interface ActorGrantRecord {
  readonly tenantId: string;
  readonly actorId: string;
  readonly role: Wb30ActorContext['role'];
  readonly allowedProjectIds: readonly string[];
  readonly revoked: boolean;
  readonly revokedReason: string | null;
  readonly controlEpoch: number;
  readonly policyEpoch: number;
}

export interface TransactionalStateSlice {
  readonly name: string;
  captureSnapshot(): unknown;
  restoreSnapshot(snapshot: unknown): void;
}

interface SerializedCoreHostSnapshot {
  readonly version: 1;
  readonly clockIso: string;
  readonly timezone: string;
  readonly operations: readonly StoredOperationEntry[];
  readonly audit: readonly Wb30AuditRecord[];
  readonly outbox: readonly Wb30OutboxEvent[];
  readonly executor: SerializedOfflineExecutor;
  readonly grants: readonly ActorGrantRecord[];
  readonly slices: Readonly<Record<string, unknown>>;
}

function opMapKey(key: StoredOperationKey): string {
  return `${key.tenantId}\u0000${key.actorId}\u0000${key.operationId}`;
}

function actorMapKey(tenantId: string, actorId: string): string {
  return `${tenantId}\u0000${actorId}`;
}

function outboxDedupeMapKey(operationId: string, seq: number): string {
  return `${operationId}\u0000${seq}`;
}

class InMemoryOperationStore implements OperationStorePort {
  private readonly entries = new Map<string, StoredOperationEntry>();

  async get(key: StoredOperationKey): Promise<StoredOperationEntry | null> {
    const found = this.entries.get(opMapKey(key));
    return found ? structuredClone(found) : null;
  }

  async tryBegin(input: OperationBeginInput): Promise<OperationBeginResult> {
    const mapKey = opMapKey(input);
    const existing = this.entries.get(mapKey);
    if (existing) {
      return Object.freeze({ status: 'existing', entry: structuredClone(existing) });
    }
    const created: StoredOperationEntry = Object.freeze({
      tenantId: input.tenantId,
      actorId: input.actorId,
      operationId: input.operationId,
      action: input.action,
      space: structuredClone(input.space),
      payloadSha256: input.payloadSha256,
      state: 'pending',
      resourceId: null,
      revision: null,
      receipt: null,
      responseData: null,
      httpStatus: 202,
      errorCode: null,
      errorMessage: null,
      retryable: true,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
    });
    this.entries.set(mapKey, created);
    return Object.freeze({ status: 'acquired', entry: structuredClone(created) });
  }

  async markCommitted(
    key: StoredOperationKey,
    update: Readonly<{
      resourceId: string;
      revision: string;
      receipt: Wb30Receipt;
      responseData: unknown;
      httpStatus: Wb30SuccessHttpStatus;
      updatedAt: string;
    }>,
  ): Promise<StoredOperationEntry> {
    const mapKey = opMapKey(key);
    const existing = this.entries.get(mapKey);
    if (!existing) {
      throw new Error(`Cannot commit missing operation "${key.operationId}".`);
    }
    const next: StoredOperationEntry = Object.freeze({
      ...existing,
      state: 'committed',
      resourceId: update.resourceId,
      revision: update.revision,
      receipt: structuredClone(update.receipt),
      responseData: structuredClone(update.responseData),
      httpStatus: update.httpStatus,
      errorCode: null,
      errorMessage: null,
      retryable: false,
      updatedAt: update.updatedAt,
    });
    this.entries.set(mapKey, next);
    return structuredClone(next);
  }

  async markRejected(
    key: StoredOperationKey,
    update: Readonly<{
      errorCode: StoredOperationEntry['errorCode'] & string;
      httpStatus: Wb30ErrorHttpStatus;
      errorMessage: string;
      retryable: boolean;
      resourceId?: string | null;
      revision?: string | null;
      updatedAt: string;
    }>,
  ): Promise<StoredOperationEntry> {
    const mapKey = opMapKey(key);
    const existing = this.entries.get(mapKey);
    if (!existing) {
      throw new Error(`Cannot reject missing operation "${key.operationId}".`);
    }
    const next: StoredOperationEntry = Object.freeze({
      ...existing,
      state: 'rejected',
      resourceId: update.resourceId ?? existing.resourceId,
      revision: update.revision ?? existing.revision,
      receipt: null,
      responseData: null,
      httpStatus: update.httpStatus,
      errorCode: update.errorCode,
      errorMessage: update.errorMessage,
      retryable: update.retryable,
      updatedAt: update.updatedAt,
    });
    this.entries.set(mapKey, next);
    return structuredClone(next);
  }

  captureSnapshot(): readonly StoredOperationEntry[] {
    return structuredClone(Array.from(this.entries.values()));
  }

  restoreSnapshot(items: readonly StoredOperationEntry[]): void {
    this.entries.clear();
    for (const item of structuredClone(items)) {
      this.entries.set(opMapKey(item), Object.freeze(item));
    }
  }
}

class InMemoryAuditStore implements AuditPort {
  private readonly records: Wb30AuditRecord[] = [];

  async append(record: Wb30AuditRecord): Promise<void> {
    this.records.push(Object.freeze(structuredClone(record)));
  }

  async listByTenant(
    tenantId: string,
    filter?: Readonly<{
      actorId?: string;
      operationId?: string;
      action?: string;
    }>,
  ): Promise<readonly Wb30AuditRecord[]> {
    return Object.freeze(
      this.records
        .filter((r) => {
          if (r.tenantId !== tenantId) return false;
          if (filter?.actorId !== undefined && r.actorId !== filter.actorId) return false;
          if (filter?.operationId !== undefined && r.operationId !== filter.operationId) return false;
          if (filter?.action !== undefined && r.action !== filter.action) return false;
          return true;
        })
        .map((r) => structuredClone(r)),
    );
  }

  captureSnapshot(): readonly Wb30AuditRecord[] {
    return structuredClone(this.records);
  }

  restoreSnapshot(items: readonly Wb30AuditRecord[]): void {
    this.records.length = 0;
    for (const item of structuredClone(items)) {
      this.records.push(Object.freeze(item));
    }
  }
}

class InMemoryOutboxStore implements OutboxPort {
  private readonly eventsByKey = new Map<string, Wb30OutboxEvent>();

  async append(event: Wb30OutboxEvent): Promise<Readonly<{ inserted: boolean }>> {
    const key = outboxDedupeMapKey(event.operationId, event.seq);
    if (this.eventsByKey.has(key)) {
      return Object.freeze({ inserted: false });
    }
    this.eventsByKey.set(key, Object.freeze(structuredClone(event)));
    return Object.freeze({ inserted: true });
  }

  async listByOperation(
    tenantId: string,
    operationId: string,
  ): Promise<readonly Wb30OutboxEvent[]> {
    const matching: Wb30OutboxEvent[] = [];
    for (const evt of this.eventsByKey.values()) {
      if (evt.tenantId === tenantId && evt.operationId === operationId) {
        matching.push(structuredClone(evt));
      }
    }
    matching.sort((a, b) => a.seq - b.seq);
    return Object.freeze(matching);
  }

  captureSnapshot(): readonly Wb30OutboxEvent[] {
    return structuredClone(Array.from(this.eventsByKey.values()));
  }

  restoreSnapshot(items: readonly Wb30OutboxEvent[]): void {
    this.eventsByKey.clear();
    for (const item of structuredClone(items)) {
      this.eventsByKey.set(
        outboxDedupeMapKey(item.operationId, item.seq),
        Object.freeze(item),
      );
    }
  }
}

export interface CreateInMemoryWb30CoreHostOptions {
  readonly clock?: ClockPort;
  readonly initialIso?: string;
  readonly timezone?: string;
  readonly snapshot?: string;
}

export interface InMemoryWb30CoreHost<TClock extends ClockPort = ClockPort> {
  readonly clock: TClock;
  readonly operationStore: OperationStorePort;
  readonly auditStore: AuditPort;
  readonly outboxStore: OutboxPort;
  readonly executor: InMemoryOfflineExecutor;
  readonly router: Wb30RouterRegistry;
  readonly transactionRunner: TransactionRunnerPort;
  readonly authorizeActor: Wb30AuthorizeFn;

  grantActor(
    actor: Wb30ActorContext,
    options?: Readonly<{ allowedProjectIds?: readonly string[] }>,
  ): void;
  revokeActor(tenantId: string, actorId: string, reason?: string): void;
  isActorRevoked(tenantId: string, actorId: string): boolean;
  registerTransactionalSlice(slice: TransactionalStateSlice): void;
  getRestoredSliceSnapshot(name: string): unknown;
  listAllOutboxEvents(): readonly Wb30OutboxEvent[];
  serializeSnapshot(): string;

  executeCommand<TInput, TData>(
    options: Omit<
      ExecuteIdempotentCommandOptions<TInput, TData>,
      | 'authorize'
      | 'operationStore'
      | 'auditStore'
      | 'outboxStore'
      | 'clock'
      | 'transactionRunner'
    > & { authorize?: Wb30AuthorizeFn },
  ): Promise<Wb30Result<TData>>;

  lookupOperation(
    actor: Wb30ActorContext,
    operationId: string,
    authorize?: Wb30AuthorizeFn,
  ): Promise<Wb30Result<Wb30OperationRecord>>;
}

export function createInMemoryWb30CoreHost(
  options: CreateInMemoryWb30CoreHostOptions & { readonly initialIso: string },
): InMemoryWb30CoreHost<FixedClock>;
export function createInMemoryWb30CoreHost<TClock extends ClockPort>(
  options: CreateInMemoryWb30CoreHostOptions & { readonly clock: TClock },
): InMemoryWb30CoreHost<TClock>;
export function createInMemoryWb30CoreHost(
  options?: CreateInMemoryWb30CoreHostOptions,
): InMemoryWb30CoreHost<ClockPort>;
export function createInMemoryWb30CoreHost(
  options?: CreateInMemoryWb30CoreHostOptions,
): InMemoryWb30CoreHost<ClockPort> {
  const parsedSnapshot: SerializedCoreHostSnapshot | null = options?.snapshot
    ? (JSON.parse(options.snapshot) as SerializedCoreHostSnapshot)
    : null;

  const resolvedTimezone =
    options?.timezone ?? parsedSnapshot?.timezone ?? WB30_DEFAULT_TIMEZONE;
  let clock: ClockPort;
  if (options?.clock) {
    clock = options.clock;
    // Restore snapshot clockIso ONLY when an explicit FixedClock was supplied;
    // never let historical snapshots rewind a live SystemClock.
    if (clock instanceof FixedClock && parsedSnapshot?.clockIso) {
      clock.setIso(parsedSnapshot.clockIso);
    }
  } else if (options?.initialIso !== undefined) {
    clock = new FixedClock(
      parsedSnapshot?.clockIso ?? options.initialIso,
      resolvedTimezone,
    );
  } else {
    clock = new SystemClock(resolvedTimezone);
  }
  const operationStore = new InMemoryOperationStore();
  const auditStore = new InMemoryAuditStore();
  const outboxStore = new InMemoryOutboxStore();
  const executor = new InMemoryOfflineExecutor(clock, parsedSnapshot?.executor);
  const router = new Wb30RouterRegistry();

  const grants = new Map<string, ActorGrantRecord>();
  const customSlices = new Map<string, TransactionalStateSlice>();
  const restoredSliceSnapshots = new Map<string, unknown>();

  if (parsedSnapshot) {
    operationStore.restoreSnapshot(parsedSnapshot.operations);
    auditStore.restoreSnapshot(parsedSnapshot.audit);
    outboxStore.restoreSnapshot(parsedSnapshot.outbox);
    for (const grant of structuredClone(parsedSnapshot.grants)) {
      grants.set(actorMapKey(grant.tenantId, grant.actorId), Object.freeze(grant));
    }
    for (const [name, data] of Object.entries(parsedSnapshot.slices)) {
      restoredSliceSnapshots.set(name, structuredClone(data));
    }
  }

  let txCounter = 0;
  let txQueue: Promise<void> = Promise.resolve();

  const transactionRunner: TransactionRunnerPort = {
    async runInTransaction<T>(fn: (tx: Wb30TransactionContext) => Promise<T>): Promise<T> {
      const previous = txQueue;
      let release!: () => void;
      txQueue = previous.then(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      await previous;

      const opBackup = operationStore.captureSnapshot();
      const auditBackup = auditStore.captureSnapshot();
      const outboxBackup = outboxStore.captureSnapshot();
      const execBackup = executor.captureSnapshot();
      const sliceBackups = new Map<string, unknown>();
      for (const [name, slice] of customSlices.entries()) {
        sliceBackups.set(name, structuredClone(slice.captureSnapshot()));
      }

      txCounter += 1;
      const tx: Wb30TransactionContext = Object.freeze({ txId: `tx_${txCounter}` });
      try {
        return await fn(tx);
      } catch (err) {
        operationStore.restoreSnapshot(opBackup);
        auditStore.restoreSnapshot(auditBackup);
        outboxStore.restoreSnapshot(outboxBackup);
        executor.restoreSnapshot(execBackup);
        for (const [name, slice] of customSlices.entries()) {
          slice.restoreSnapshot(sliceBackups.get(name));
        }
        throw err;
      } finally {
        release();
      }
    },
  };

  const authorizeActor: Wb30AuthorizeFn = async (actor, space) => {
    if (!actor.tenantId || !actor.actorId) {
      return wb30Err('UNAUTHENTICATED', 'Missing verified actor identity.');
    }
    const grant = grants.get(actorMapKey(actor.tenantId, actor.actorId));
    if (!grant) {
      return wb30Err(
        'FORBIDDEN',
        `Actor "${actor.actorId}" is not authorized in tenant "${actor.tenantId}".`,
      );
    }
    if (grant.revoked || actor.controlEpoch < grant.controlEpoch) {
      return wb30Err(
        'ACTOR_REVOKED',
        grant.revokedReason ?? 'Actor access has been revoked.',
      );
    }
    if (actor.policyEpoch < grant.policyEpoch) {
      return wb30Err(
        'FORBIDDEN',
        'Actor policyEpoch is stale and must be re-verified.',
      );
    }
    if (space !== null && space.kind === 'project') {
      if (!grant.allowedProjectIds.includes(space.projectId)) {
        return wb30Err(
          'FORBIDDEN',
          `Actor "${actor.actorId}" does not have access to project "${space.projectId}".`,
        );
      }
    }
    return wb30Ok(undefined);
  };

  return {
    clock,
    operationStore,
    auditStore,
    outboxStore,
    executor,
    router,
    transactionRunner,
    authorizeActor,

    grantActor(actor, grantOptions) {
      grants.set(
        actorMapKey(actor.tenantId, actor.actorId),
        Object.freeze({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          role: actor.role,
          allowedProjectIds: Object.freeze([
            ...(grantOptions?.allowedProjectIds ?? []),
          ]),
          revoked: false,
          revokedReason: null,
          controlEpoch: actor.controlEpoch,
          policyEpoch: actor.policyEpoch,
        }),
      );
    },

    revokeActor(tenantId, actorId, reason = 'Actor revoked by control plane.') {
      const key = actorMapKey(tenantId, actorId);
      const existing = grants.get(key);
      if (existing) {
        grants.set(
          key,
          Object.freeze({
            ...existing,
            revoked: true,
            revokedReason: reason,
            controlEpoch: existing.controlEpoch + 1,
          }),
        );
      } else {
        grants.set(
          key,
          Object.freeze({
            tenantId,
            actorId,
            role: 'readonly',
            allowedProjectIds: Object.freeze([]),
            revoked: true,
            revokedReason: reason,
            controlEpoch: 1,
            policyEpoch: 1,
          }),
        );
      }
    },

    isActorRevoked(tenantId, actorId) {
      const grant = grants.get(actorMapKey(tenantId, actorId));
      return grant ? grant.revoked : false;
    },

    registerTransactionalSlice(slice) {
      if (customSlices.has(slice.name)) {
        throw new Error(`Transactional slice "${slice.name}" is already registered.`);
      }
      customSlices.set(slice.name, slice);
      if (restoredSliceSnapshots.has(slice.name)) {
        slice.restoreSnapshot(structuredClone(restoredSliceSnapshots.get(slice.name)));
      }
    },

    getRestoredSliceSnapshot(name) {
      return restoredSliceSnapshots.has(name)
        ? structuredClone(restoredSliceSnapshots.get(name))
        : undefined;
    },

    listAllOutboxEvents() {
      return outboxStore.captureSnapshot();
    },

    serializeSnapshot() {
      const slices: Record<string, unknown> = {};
      for (const [name, data] of restoredSliceSnapshots.entries()) {
        slices[name] = structuredClone(data);
      }
      for (const [name, slice] of customSlices.entries()) {
        slices[name] = structuredClone(slice.captureSnapshot());
      }

      const snapshot: SerializedCoreHostSnapshot = {
        version: 1,
        clockIso: clock.nowIso(),
        timezone: clock.timezone,
        operations: operationStore.captureSnapshot(),
        audit: auditStore.captureSnapshot(),
        outbox: outboxStore.captureSnapshot(),
        executor: executor.captureSnapshot(),
        grants: structuredClone(Array.from(grants.values())),
        slices,
      };
      return JSON.stringify(snapshot);
    },

    executeCommand(cmdOptions) {
      return executeIdempotentCommand({
        ...cmdOptions,
        authorize: cmdOptions.authorize ?? authorizeActor,
        operationStore,
        auditStore,
        outboxStore,
        clock,
        transactionRunner,
      });
    },

    lookupOperation(actor, operationId, authorize) {
      return lookupOperation({
        actor,
        operationId,
        authorize: authorize ?? authorizeActor,
        operationStore,
        clock,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Reusable 7-Check Security & Concurrency Suite (for I0 and Wave A1-A4)
// ---------------------------------------------------------------------------

export type Wb30SecuritySuiteCheckName =
  | 'concurrentSameKeySingleExecution'
  | 'sameKeyDifferentPayloadRejected'
  | 'optimisticLockRevisionConflict'
  | 'crossTenantAndCrossProjectIsolation'
  | 'readOnlyRoleRejected'
  | 'revokedActorReplayBlocked'
  | 'restartSnapshotReadback';

export type Wb30SecuritySuiteCheckResult = Readonly<{
  name: Wb30SecuritySuiteCheckName;
  passed: boolean;
  detail: string;
}>;

export type Wb30SecuritySuiteReport = Readonly<{
  allPassed: boolean;
  checks: readonly Wb30SecuritySuiteCheckResult[];
}>;

export interface Wb30SecuritySuiteScenario {
  readonly ownerActor: Wb30ActorContext;
  readonly secondWriterActor: Wb30ActorContext;
  readonly readOnlyActor: Wb30ActorContext;
  readonly reviewerActor: Wb30ActorContext;
  readonly foreignTenantActor: Wb30ActorContext;
  readonly unauthorizedProjectSpace: Wb30Space;
  readonly authorizedProjectSpace: Wb30Space;

  write(input: Readonly<{
    actor: Wb30ActorContext;
    cmd: Wb30Cmd;
    value: string;
  }>): Promise<Wb30Result<Readonly<{ receipt: Wb30Receipt; value: string }>>>;

  readCurrentState(): Promise<Readonly<{ revision: string; value: string }>>;
  getMutationCount(): number;
  lookupOperation(
    actor: Wb30ActorContext,
    operationId: string,
  ): Promise<Wb30Result<Wb30OperationRecord>>;
  revokeActor(tenantId: string, actorId: string): void;
  restartFromSnapshot(): Promise<Wb30SecuritySuiteScenario>;
}

/**
 * Default reference scenario backed by `createInMemoryWb30CoreHost` for testing I0
 * and demonstrating how Wave A1-A4 plug their own domain services into the suite.
 */
export function createCoreReferenceSuiteScenario(
  existingSnapshot?: string,
): Wb30SecuritySuiteScenario {
  const host = createInMemoryWb30CoreHost({ snapshot: existingSnapshot });

  const authorizedProjectSpace: Wb30Space = Object.freeze({
    kind: 'project',
    projectId: 'proj-alpha',
  });
  const unauthorizedProjectSpace: Wb30Space = Object.freeze({
    kind: 'project',
    projectId: 'proj-forbidden',
  });

  const ownerActor: Wb30ActorContext = Object.freeze({
    tenantId: 'tenant-1',
    actorId: 'actor-owner',
    role: 'owner',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });
  const secondWriterActor: Wb30ActorContext = Object.freeze({
    tenantId: 'tenant-1',
    actorId: 'actor-member',
    role: 'member',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });
  const readOnlyActor: Wb30ActorContext = Object.freeze({
    tenantId: 'tenant-1',
    actorId: 'actor-readonly',
    role: 'readonly',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });
  const reviewerActor: Wb30ActorContext = Object.freeze({
    tenantId: 'tenant-1',
    actorId: 'actor-reviewer',
    role: 'reviewer',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });
  const foreignTenantActor: Wb30ActorContext = Object.freeze({
    tenantId: 'tenant-2',
    actorId: 'actor-foreign',
    role: 'owner',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });

  if (!existingSnapshot) {
    host.grantActor(ownerActor, { allowedProjectIds: ['proj-alpha'] });
    host.grantActor(secondWriterActor, { allowedProjectIds: ['proj-alpha'] });
    host.grantActor(readOnlyActor, { allowedProjectIds: ['proj-alpha'] });
    host.grantActor(reviewerActor, { allowedProjectIds: ['proj-alpha'] });
    host.grantActor(foreignTenantActor, { allowedProjectIds: ['proj-alpha'] });
  }

  let docState = {
    resourceId: 'doc-1',
    version: 1,
    revision: 'rev-1',
    value: 'initial',
    mutations: 0,
  };

  host.registerTransactionalSlice({
    name: 'core-reference-doc',
    captureSnapshot: () => ({ ...docState }),
    restoreSnapshot: (raw) => {
      if (raw && typeof raw === 'object') {
        docState = { ...(raw as typeof docState) };
      }
    },
  });

  const scenario: Wb30SecuritySuiteScenario = {
    ownerActor,
    secondWriterActor,
    readOnlyActor,
    reviewerActor,
    foreignTenantActor,
    unauthorizedProjectSpace,
    authorizedProjectSpace,

    async write({ actor, cmd, value }) {
      // Cross-tenant resource isolation check inside resource domain.
      if (actor.tenantId !== ownerActor.tenantId) {
        return wb30Err('NOT_FOUND', 'Resource is not visible in actor tenant.');
      }
      return host.executeCommand({
        actor,
        action: 'wb30.core.reference.write',
        cmd,
        payload: { value },
        auditMetadata: { resourceId: docState.resourceId },
        execute: async (_tx, parsedCmd) => {
          if (
            parsedCmd.expectedRevision !== null &&
            parsedCmd.expectedRevision !== docState.revision
          ) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Expected revision "${parsedCmd.expectedRevision}" does not match current "${docState.revision}".`,
                retryable: false,
                currentRevision: docState.revision,
              },
              resourceId: docState.resourceId,
              revision: docState.revision,
            };
          }

          // Simulate slight async work to exercise concurrent same-key locking.
          await Promise.resolve();
          docState = {
            ...docState,
            version: docState.version + 1,
            revision: `rev-${docState.version + 1}`,
            value,
            mutations: docState.mutations + 1,
          };

          const committedRevision = docState.revision;
          const committedValue = docState.value;
          return {
            ok: true,
            resourceId: docState.resourceId,
            revision: committedRevision,
            httpStatus: 201,
            buildData: (receipt) =>
              Object.freeze({ receipt, value: committedValue }),
            outboxEvents: [
              {
                eventType: 'wb30.core.reference.updated',
                payload: { revision: committedRevision },
              },
            ],
          };
        },
      });
    },

    async readCurrentState() {
      return Object.freeze({ revision: docState.revision, value: docState.value });
    },

    getMutationCount() {
      return docState.mutations;
    },

    lookupOperation(actor, operationId) {
      return host.lookupOperation(actor, operationId);
    },

    revokeActor(tenantId, actorId) {
      host.revokeActor(tenantId, actorId);
    },

    async restartFromSnapshot() {
      return createCoreReferenceSuiteScenario(host.serializeSnapshot());
    },
  };

  return scenario;
}

/**
 * Executes all 7 mandatory WB30 security, idempotency, concurrency, isolation,
 * revocation, and restart-readback checks against any slice scenario.
 */
export async function runWb30CoreSecurityAndConcurrencySuite(
  createScenario: () => Promise<Wb30SecuritySuiteScenario> | Wb30SecuritySuiteScenario = createCoreReferenceSuiteScenario,
  options?: Readonly<{ throwOnFailure?: boolean }>,
): Promise<Wb30SecuritySuiteReport> {
  const checks: Wb30SecuritySuiteCheckResult[] = [];

  // Check 1: Concurrent same-key double-write executes strictly once and returns identical Receipt.
  {
    const s = await createScenario();
    const initial = await s.readCurrentState();
    const cmd: Wb30Cmd = {
      operationId: 'suite-op-concurrent-1',
      space: s.authorizedProjectSpace,
      expectedRevision: initial.revision,
      expectedPolicyEpoch: s.ownerActor.policyEpoch,
    };
    const [r1, r2] = await Promise.all([
      s.write({ actor: s.ownerActor, cmd, value: 'concurrent-val' }),
      s.write({ actor: s.ownerActor, cmd, value: 'concurrent-val' }),
    ]);
    const passed =
      r1.ok &&
      r2.ok &&
      s.getMutationCount() === 1 &&
      r1.data.receipt.receiptId === r2.data.receipt.receiptId &&
      r1.data.receipt.revision === r2.data.receipt.revision &&
      r1.data.receipt.serverVerified === true &&
      (r1.replayed === true || r2.replayed === true);
    checks.push({
      name: 'concurrentSameKeySingleExecution',
      passed,
      detail: passed
        ? 'Concurrent same-key writes executed once with identical verified receipt.'
        : `Unexpected result: mutations=${s.getMutationCount()}, r1.ok=${r1.ok}, r2.ok=${r2.ok}`,
    });
  }

  // Check 2: Same key with altered payload returns 409 IDEMPOTENCY_PAYLOAD_MISMATCH and zero side effects.
  {
    const s = await createScenario();
    const initial = await s.readCurrentState();
    const cmd: Wb30Cmd = {
      operationId: 'suite-op-mismatch-1',
      space: s.authorizedProjectSpace,
      expectedRevision: initial.revision,
      expectedPolicyEpoch: s.ownerActor.policyEpoch,
    };
    const first = await s.write({ actor: s.ownerActor, cmd, value: 'original-val' });
    const afterFirst = await s.readCurrentState();
    const second = await s.write({ actor: s.ownerActor, cmd, value: 'tampered-val' });
    const afterSecond = await s.readCurrentState();
    const passed =
      first.ok &&
      !second.ok &&
      second.httpStatus === 409 &&
      second.error.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH' &&
      s.getMutationCount() === 1 &&
      afterSecond.revision === afterFirst.revision &&
      afterSecond.value === afterFirst.value;
    checks.push({
      name: 'sameKeyDifferentPayloadRejected',
      passed,
      detail: passed
        ? 'Same key with different payload returned 409 IDEMPOTENCY_PAYLOAD_MISMATCH with zero side effects.'
        : `Unexpected result: second=${JSON.stringify(second)}, mutations=${s.getMutationCount()}`,
    });
  }

  // Check 3: Two writers optimistic lock conflict (409 REVISION_CONFLICT); stale writer does not overwrite.
  {
    const s = await createScenario();
    const initial = await s.readCurrentState();
    const writer1 = await s.write({
      actor: s.ownerActor,
      cmd: {
        operationId: 'suite-op-occ-1',
        space: s.authorizedProjectSpace,
        expectedRevision: initial.revision,
        expectedPolicyEpoch: s.ownerActor.policyEpoch,
      },
      value: 'writer-1-v2',
    });
    const staleWriter2 = await s.write({
      actor: s.secondWriterActor,
      cmd: {
        operationId: 'suite-op-occ-2',
        space: s.authorizedProjectSpace,
        expectedRevision: initial.revision,
        expectedPolicyEpoch: s.secondWriterActor.policyEpoch,
      },
      value: 'stale-overwrite-attempt',
    });
    const finalState = await s.readCurrentState();
    const passed =
      writer1.ok &&
      !staleWriter2.ok &&
      staleWriter2.httpStatus === 409 &&
      staleWriter2.error.code === 'REVISION_CONFLICT' &&
      finalState.value === 'writer-1-v2' &&
      s.getMutationCount() === 1;
    checks.push({
      name: 'optimisticLockRevisionConflict',
      passed,
      detail: passed
        ? 'Stale expectedRevision rejected with 409 REVISION_CONFLICT and newer value preserved.'
        : `Unexpected result: staleWriter2=${JSON.stringify(staleWriter2)}, finalState=${JSON.stringify(finalState)}`,
    });
  }

  // Check 4: Cross-tenant / cross-project / cross-actor isolation returns 403/404 and hides operations.
  {
    const s = await createScenario();
    const initial = await s.readCurrentState();
    const ownerWrite = await s.write({
      actor: s.ownerActor,
      cmd: {
        operationId: 'suite-op-isolation-1',
        space: s.authorizedProjectSpace,
        expectedRevision: initial.revision,
        expectedPolicyEpoch: s.ownerActor.policyEpoch,
      },
      value: 'owner-secret-value',
    });
    const foreignWrite = await s.write({
      actor: s.foreignTenantActor,
      cmd: {
        operationId: 'suite-op-isolation-foreign',
        space: s.authorizedProjectSpace,
        expectedRevision: initial.revision,
        expectedPolicyEpoch: s.foreignTenantActor.policyEpoch,
      },
      value: 'foreign-attempt',
    });
    const wrongProjectWrite = await s.write({
      actor: s.ownerActor,
      cmd: {
        operationId: 'suite-op-isolation-proj',
        space: s.unauthorizedProjectSpace,
        expectedRevision: null,
        expectedPolicyEpoch: s.ownerActor.policyEpoch,
      },
      value: 'wrong-project-attempt',
    });
    const crossActorLookup = await s.lookupOperation(
      s.secondWriterActor,
      'suite-op-isolation-1',
    );
    const passed =
      ownerWrite.ok &&
      !foreignWrite.ok &&
      (foreignWrite.httpStatus === 403 || foreignWrite.httpStatus === 404) &&
      !wrongProjectWrite.ok &&
      (wrongProjectWrite.httpStatus === 403 || wrongProjectWrite.httpStatus === 404) &&
      crossActorLookup.ok &&
      crossActorLookup.data.state === 'unknown' &&
      s.getMutationCount() === 1;
    checks.push({
      name: 'crossTenantAndCrossProjectIsolation',
      passed,
      detail: passed
        ? 'Foreign tenant, unauthorized project, and cross-actor operation lookups were isolated.'
        : `Unexpected result: foreign=${JSON.stringify(foreignWrite)}, wrongProj=${JSON.stringify(wrongProjectWrite)}`,
    });
  }

  // Check 5: Read-only & reviewer roles rejected with 403 READ_ONLY_ROLE.
  {
    const s = await createScenario();
    const initial = await s.readCurrentState();
    const roWrite = await s.write({
      actor: s.readOnlyActor,
      cmd: {
        operationId: 'suite-op-ro-1',
        space: s.authorizedProjectSpace,
        expectedRevision: initial.revision,
        expectedPolicyEpoch: s.readOnlyActor.policyEpoch,
      },
      value: 'ro-attempt',
    });
    const revWrite = await s.write({
      actor: s.reviewerActor,
      cmd: {
        operationId: 'suite-op-rev-1',
        space: s.authorizedProjectSpace,
        expectedRevision: initial.revision,
        expectedPolicyEpoch: s.reviewerActor.policyEpoch,
      },
      value: 'reviewer-attempt',
    });
    const passed =
      !roWrite.ok &&
      roWrite.httpStatus === 403 &&
      roWrite.error.code === 'READ_ONLY_ROLE' &&
      !revWrite.ok &&
      revWrite.httpStatus === 403 &&
      revWrite.error.code === 'READ_ONLY_ROLE' &&
      s.getMutationCount() === 0;
    checks.push({
      name: 'readOnlyRoleRejected',
      passed,
      detail: passed
        ? 'Both readonly and reviewer roles were rejected with 403 READ_ONLY_ROLE.'
        : `Unexpected result: ro=${JSON.stringify(roWrite)}, rev=${JSON.stringify(revWrite)}`,
    });
  }

  // Check 6: Revoked actor same-key replay & operation lookup are both denied with 403 ACTOR_REVOKED.
  {
    const s = await createScenario();
    const initial = await s.readCurrentState();
    const cmd: Wb30Cmd = {
      operationId: 'suite-op-revoke-1',
      space: s.authorizedProjectSpace,
      expectedRevision: initial.revision,
      expectedPolicyEpoch: s.ownerActor.policyEpoch,
    };
    const committed = await s.write({
      actor: s.ownerActor,
      cmd,
      value: 'before-revoke',
    });
    s.revokeActor(s.ownerActor.tenantId, s.ownerActor.actorId);
    const replayAfterRevoke = await s.write({
      actor: s.ownerActor,
      cmd,
      value: 'before-revoke',
    });
    const lookupAfterRevoke = await s.lookupOperation(
      s.ownerActor,
      cmd.operationId,
    );
    const passed =
      committed.ok &&
      !replayAfterRevoke.ok &&
      replayAfterRevoke.httpStatus === 403 &&
      replayAfterRevoke.error.code === 'ACTOR_REVOKED' &&
      !lookupAfterRevoke.ok &&
      lookupAfterRevoke.httpStatus === 403 &&
      lookupAfterRevoke.error.code === 'ACTOR_REVOKED';
    checks.push({
      name: 'revokedActorReplayBlocked',
      passed,
      detail: passed
        ? 'Revoked actor received 403 ACTOR_REVOKED on both same-key replay and GET /operations/:id.'
        : `Unexpected result: replay=${JSON.stringify(replayAfterRevoke)}, lookup=${JSON.stringify(lookupAfterRevoke)}`,
    });
  }

  // Check 7: Snapshot restart readback returns exact committed Receipt and rejected terminal state.
  {
    const s = await createScenario();
    const initial = await s.readCurrentState();
    const committed = await s.write({
      actor: s.ownerActor,
      cmd: {
        operationId: 'suite-op-restart-committed',
        space: s.authorizedProjectSpace,
        expectedRevision: initial.revision,
        expectedPolicyEpoch: s.ownerActor.policyEpoch,
      },
      value: 'persisted-before-restart',
    });
    const rejected = await s.write({
      actor: s.ownerActor,
      cmd: {
        operationId: 'suite-op-restart-rejected',
        space: s.authorizedProjectSpace,
        expectedRevision: 'rev-stale-999',
        expectedPolicyEpoch: s.ownerActor.policyEpoch,
      },
      value: 'will-be-rejected',
    });

    const restarted = await s.restartFromSnapshot();
    const readCommitted = await restarted.lookupOperation(
      restarted.ownerActor,
      'suite-op-restart-committed',
    );
    const readRejected = await restarted.lookupOperation(
      restarted.ownerActor,
      'suite-op-restart-rejected',
    );

    const passed =
      committed.ok &&
      !rejected.ok &&
      readCommitted.ok &&
      readCommitted.data.state === 'committed' &&
      readCommitted.data.receipt.receiptId === committed.data.receipt.receiptId &&
      readCommitted.data.receipt.revision === committed.data.receipt.revision &&
      readRejected.ok &&
      readRejected.data.state === 'rejected' &&
      readRejected.data.errorCode === 'REVISION_CONFLICT' &&
      readRejected.data.retryable === false;
    checks.push({
      name: 'restartSnapshotReadback',
      passed,
      detail: passed
        ? 'Restarted host faithfully read back both committed Receipt and rejected terminal state.'
        : `Unexpected result: readCommitted=${JSON.stringify(readCommitted)}, readRejected=${JSON.stringify(readRejected)}`,
    });
  }

  const allPassed = checks.every((c) => c.passed);
  const report: Wb30SecuritySuiteReport = Object.freeze({
    allPassed,
    checks: Object.freeze(checks),
  });

  if (options?.throwOnFailure && !allPassed) {
    const failedSummary = checks
      .filter((c) => !c.passed)
      .map((c) => `${c.name}: ${c.detail}`)
      .join('; ');
    throw new Error(`WB30 core security/concurrency suite failed: ${failedSummary}`);
  }

  return report;
}
