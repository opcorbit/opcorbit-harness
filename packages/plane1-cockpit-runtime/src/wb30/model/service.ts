/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B3 Model Configuration, Atomic Budget Reservation & Unique Usage Ledger Service.
 *
 * Guarantees:
 * - Partitioned `modelRevision` conditional updates (never overwrites B09/B10/B12 revisions).
 * - Blocks `offline`/`unavailable` connections with 422 CAPABILITY_UNSUPPORTED (zero silent fallback).
 * - Saving new defaults ONLY affects future runs; in-flight (`activeRunModelVersion`) and
 *   historical (`historicalModelVersion`) snapshots remain 100% immutable.
 * - Consumes A1's unique `(tenantId, requestId)` ledger with zero double-booking, per-currency
 *   cost summation, `costCents === null` reported in `unknownCostRequestIds`, and zero dropdown fabrication.
 * - Strictly serialized per-`billingOwner` atomic budget reservation so two concurrent over-limit
 *   requests NEVER both succeed (strictly 1 accepted, 1 rejected), with completion settlement and
 *   idempotent late-receipt correction by the same `requestId`.
 * - Side-effect-free `GET /bots/:id/model` and `GET /bots/:id/usage` (0 new requests, 0 model calls).
 */

import {
  wb30Err,
  wb30Ok,
  type PatchBotModelCmd,
  type PatchBotModelResult,
  type Wb30ActorContext,
  type Wb30AuditRecord,
  type Wb30Cmd,
  type Wb30Result,
  type Wb30Space,
} from '../core/contracts.ts';
import {
  executeIdempotentCommand,
  sanitizeWb30AuditMetadata,
  type ExecuteIdempotentCommandOptions,
  type Wb30AuthorizeFn,
  type Wb30CommandExecutionOutcome,
} from '../core/idempotency.ts';
import type {
  AuditPort,
  ClockPort,
  OperationStorePort,
  OutboxPort,
  TransactionRunnerPort,
  Wb30TransactionContext,
} from '../core/ports.ts';
import {
  assertNoForbiddenKeys,
  isValidWb30Identifier,
  parseSpace,
  sha256Hex,
} from '../core/schema.ts';
import {
  InMemoryModelStore,
  resolveTotalTokens,
  type ModelStorePort,
  type StoredBotModelRecord,
  type StoredUsageLedgerRecord,
} from './store.ts';
import type {
  BillingOwnerBudgetSummary,
  BotUsageLedgerEntry,
  BotUsageResult,
  BudgetReservationRecord,
  GetBotUsageQuery,
  ModelBudgetAndLedgerPort,
  ModelConfigResult,
  ModelConnectionDescriptor,
  ModelConnectionStatus,
  ReconcileLateReceiptCmd,
  ReconcileLateReceiptResult,
  RecordUsageFromRunCmd,
  RecordUsageFromRunResult,
  ReleaseBudgetCmd,
  ReleaseBudgetResult,
  ReserveBudgetCmd,
  ReserveBudgetResult,
  RunModelSnapshot,
  SettleBudgetCmd,
  SettleBudgetResult,
} from './types.ts';
import {
  isAllowedUnavailablePolicyId,
  isValidCurrencyCode,
  parsePatchBotModelCmd,
  parseReconcileLateReceiptCmd,
  parseRecordUsageFromRunCmd,
  parseReleaseBudgetCmd,
  parseReserveBudgetCmd,
  parseSettleBudgetCmd,
  parseUsageTimeRange,
  sameWb30Space,
} from './validation.ts';

export interface ModelServicePorts {
  /** Private adapter for the thread writer, never exposed by ModelService. */
  readonly bindThreadBudget?: (budget: Pick<ModelService,
    'reserveBudget' | 'recordUsageFromRun' | 'settleBudget' | 'peekExecutionBinding'>) => void;
  readonly runIfChanged?: <T>(prepare: (tx?: Wb30TransactionContext) =>
    Promise<{ result: T; write?: () => Promise<void> }>) => Promise<T>;
  readonly authorize: Wb30AuthorizeFn;
  readonly operationStore: OperationStorePort;
  readonly auditStore: AuditPort;
  /** Native snapshot-capable audit store used only during synchronous startup. */
  readonly recoveryAuditStore?: AuditPort;
  readonly outboxStore: OutboxPort;
  readonly clock: ClockPort;
  readonly transactionRunner: TransactionRunnerPort;
  readonly store?: ModelStorePort;
  /**
   * Optional transactional hook notified when a bot's partitioned `modelRevision` advances.
   */
  readonly onModelRevisionUpdated?: (
    actor: Wb30ActorContext,
    input: Readonly<{
      botId: string;
      space: Wb30Space;
      modelRevision: string;
      defaultModelId: string;
      connectionId: string;
    }>,
    tx: Wb30TransactionContext,
  ) => Promise<void>;
  /**
   * Optional async yield hook invoked inside the budget reservation check-and-commit
   * critical section to exercise concurrent race isolation in tests.
   */
  readonly beforeBudgetReserveCommit?: (
    input: Readonly<{
      tenantId: string;
      billingOwner: string;
      requestId: string;
    }>,
  ) => Promise<void>;
}

type RunRelease = Readonly<{
  tenantId: string;
  requestId: string;
  runId: string;
  botId: string;
  targetRunState: 'failed' | 'stopped';
  reason: string;
}>;

type ExecutionBinding = Readonly<{
  connectionId: string;
  configuredModelId: string;
  executionChannel: ModelConnectionDescriptor['executionChannel'] | null;
  modelRevision: string;
  connectionAvailable: boolean;
  ineligibleReason?: string;
}>;

export interface ModelService extends ModelBudgetAndLedgerPort {
  readonly budgetAndLedgerPort: ModelBudgetAndLedgerPort;
  readonly store: ModelStorePort;

  peekExecutionBinding(tenantId: string, botId: string, space: Wb30Space): Promise<ExecutionBinding | null>;
  systemReleaseReservationForRun(input: RunRelease): Promise<Wb30Result<void>>;
  convergeStrandedRunReservationsSync(entries: readonly RunRelease[]): number;

  getBotModel(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<ModelConfigResult>>;

  patchBotModel(
    actor: Wb30ActorContext,
    cmd: PatchBotModelCmd,
  ): Promise<Wb30Result<PatchBotModelResult>>;

  getBotUsage(
    actor: Wb30ActorContext,
    query: GetBotUsageQuery & Readonly<{ space?: Wb30Space | null }>,
  ): Promise<Wb30Result<BotUsageResult>>;
}

// ---------------------------------------------------------------------------
// Per-Store Per-BillingOwner Atomic Mutex
// ---------------------------------------------------------------------------

const billingOwnerLocks = new WeakMap<
  ModelStorePort,
  Map<string, Promise<void>>
>();

function getBillingOwnerLockMap(
  store: ModelStorePort,
): Map<string, Promise<void>> {
  let map = billingOwnerLocks.get(store);
  if (!map) {
    map = new Map<string, Promise<void>>();
    billingOwnerLocks.set(store, map);
  }
  return map;
}

async function withBillingOwnerLock<T>(
  store: ModelStorePort,
  tenantId: string,
  billingOwner: string,
  currency: string,
  fn: () => Promise<T>,
): Promise<T> {
  const map = getBillingOwnerLockMap(store);
  const key = `${tenantId}\u0000${billingOwner}\u0000${currency}`;
  const previous = map.get(key) ?? Promise.resolve();

  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous.then(() => current);
  map.set(key, chained);

  await previous;
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (map.get(key) === chained) {
      map.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// Internal Domain Helpers
// ---------------------------------------------------------------------------

function isBotModelVisibleInSpace(
  record: StoredBotModelRecord,
  actor: Wb30ActorContext,
  space: Wb30Space,
): boolean {
  if (record.tenantId !== actor.tenantId) {
    return false;
  }
  if (!record.allowedSpaces.some((s) => sameWb30Space(s, space))) {
    return false;
  }
  if (space.kind === 'personal') {
    return record.ownerActorId === actor.actorId;
  }
  return true;
}

async function resolveVisibleSpacesForBot(
  record: StoredBotModelRecord,
  actor: Wb30ActorContext,
  authorize: Wb30AuthorizeFn,
): Promise<readonly Wb30Space[]> {
  if (record.tenantId !== actor.tenantId) {
    return Object.freeze([]);
  }
  const visible: Wb30Space[] = [];
  for (const candidate of record.allowedSpaces) {
    if (candidate.kind === 'personal' && record.ownerActorId !== actor.actorId) {
      continue;
    }
    const auth = await authorize(actor, candidate);
    if (auth.ok) {
      visible.push(candidate);
    }
  }
  return Object.freeze(visible);
}

function isConnectionUnavailableStatus(status: ModelConnectionStatus): boolean {
  return status === 'offline' || status === 'unavailable';
}

function isConnectionAllowedInSpace(
  conn: ModelConnectionDescriptor,
  space: Wb30Space,
): boolean {
  if (conn.allowedSpaces === null || conn.allowedSpaces.length === 0) {
    return true;
  }
  return conn.allowedSpaces.some((s) => sameWb30Space(s, space));
}

function validateConnectionForExecution(
  connection: ModelConnectionDescriptor | null,
  model: Pick<StoredBotModelRecord, 'defaultModelId' | 'billingOwner' | 'currency'>,
  space: Wb30Space,
  currency = model.currency,
  channel = connection?.executionChannel,
) {
  if (!connection) return 'connection_unavailable';
  if (!isConnectionAllowedInSpace(connection, space)) return 'connection_space_forbidden';
  const byos = channel === 'byos_internal_self_use' ||
    connection.executionChannel === 'byos_internal_self_use';
  if (isConnectionUnavailableStatus(connection.status) || (byos && connection.status !== 'available')) {
    return 'connection_unavailable';
  }
  if (!connection.supportedModelIds.includes(model.defaultModelId)) {
    return 'model_not_supported_by_connection';
  }
  if (!connection.allowedBillingOwners.includes(model.billingOwner)) {
    return 'billing_owner_not_supported_by_connection';
  }
  if (!connection.supportedCurrencies.includes(currency)) return 'currency_not_supported_by_connection';
  return null;
}

const RELEASE_REASONS = new Set([
  'actor_revoked', 'live_execution_failed', 'live_launch_failed', 'live_stop_failed',
  'live_stopped', 'runtime_restarted_before_completion',
]);

// Both paths require the same pair of pinned records. Never infer a missing key
// from one side, and never create a new reservation or rewrite a settled amount.
function planRunRelease(
  input: RunRelease,
  reservation: BudgetReservationRecord | null | undefined,
  snapshot: RunModelSnapshot | null | undefined,
  now: string,
) {
  const { tenantId, requestId, runId, botId, targetRunState } = input;
  if (!reservation || !snapshot || snapshot.runState === 'completed') return null;
  if (![tenantId, requestId, runId, botId].every(isValidWb30Identifier)) return null;
  if (targetRunState !== 'failed' && targetRunState !== 'stopped') return null;
  for (const record of [reservation, snapshot]) {
    if (
      record.tenantId !== tenantId || record.requestId !== requestId ||
      record.runId !== runId || record.botId !== botId
    ) return null;
  }

  const finalized = snapshot.runState === 'active' || snapshot.finalizedAt === null
    ? { ...snapshot, runState: snapshot.runState === 'active' ? targetRunState : snapshot.runState,
        finalizedAt: snapshot.finalizedAt ?? now }
    : snapshot;
  if (reservation.state !== 'reserved') return { reservation, snapshot: finalized };

  const released: BudgetReservationRecord = {
    ...reservation, state: 'released', settledCents: 0, settlementRevision: reservation.settlementRevision + 1,
    settledAt: reservation.settledAt ?? now, updatedAt: now,
  };
  const reason = RELEASE_REASONS.has(input.reason) ? input.reason : 'live_execution_failed';
  const suffix = sha256Hex(`${reservation.reservationId}:${released.settlementRevision}`).slice(0, 24);
  const audit: Wb30AuditRecord = {
    auditId: `aud_sysrel_${suffix}`, operationId: `op_sysrel_${suffix}`,
    tenantId, actorId: 'wb30-system', actorRole: 'owner', deploymentId: 'system-runtime',
    bootGeneration: 1, policyEpoch: 1, controlEpoch: 1,
    action: 'wb30.model.budget.release', space: reservation.space,
    resourceId: released.reservationId, revision: `release-${released.settlementRevision}`,
    outcome: 'committed', errorCode: null, createdAt: now,
    metadata: sanitizeWb30AuditMetadata({ botId, requestId, runId, reason, systemScoped: true }),
  };
  return { reservation: released, snapshot: finalized, audit };
}

function minNonNull(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function computeBillingOwnerSummary(params: {
  tenantId: string;
  billingOwner: string;
  currency: string;
  limitCents: number | null;
  reservations: readonly BudgetReservationRecord[];
}): BillingOwnerBudgetSummary {
  let reservedCents = 0;
  let settledCents = 0;
  let activeReservationCount = 0;

  for (const item of params.reservations) {
    if (item.state === 'reserved') {
      reservedCents += item.reservedCents;
      activeReservationCount += 1;
    } else if (item.state === 'settled') {
      settledCents += item.settledCents ?? 0;
    }
  }

  const usedCents = reservedCents + settledCents;
  const remainingCents =
    params.limitCents === null
      ? null
      : Math.max(0, params.limitCents - usedCents);

  return Object.freeze({
    tenantId: params.tenantId,
    billingOwner: params.billingOwner,
    currency: params.currency,
    limitCents: params.limitCents,
    reservedCents,
    settledCents,
    usedCents,
    remainingCents,
    activeReservationCount,
  });
}

function toPublicUsageEntry(
  record: StoredUsageLedgerRecord,
): BotUsageLedgerEntry {
  return Object.freeze({
    requestId: record.requestId,
    runId: record.runId,
    configuredModelId: record.configuredModelId,
    actualExecutionChannel: record.actualExecutionChannel,
    actualModelVersion: record.actualModelVersion,
    modelVersion: record.actualModelVersion,
    connectionId: record.connectionId,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    totalTokens: record.totalTokens,
    tokens: record.totalTokens,
    ...(record.cachedInputTokens !== undefined
      ? { cachedInputTokens: record.cachedInputTokens }
      : {}),
    costCents: record.costCents,
    currency: record.currency,
    recordedAt: record.recordedAt,
    modelRevisionSnapshot: record.modelRevisionSnapshot,
    billingOwner: record.billingOwner,
    conversationId: record.conversationId,
    costStatus: record.costStatus,
    receiptRevision: record.receiptRevision,
    lastReceiptId: record.lastReceiptId,
  });
}

function toBaseCmd(cmd: Wb30Cmd): Wb30Cmd {
  return Object.freeze({
    operationId: cmd.operationId,
    space: cmd.space,
    expectedRevision: cmd.expectedRevision,
    expectedPolicyEpoch: cmd.expectedPolicyEpoch,
  });
}

// ---------------------------------------------------------------------------
// Service Factory
// ---------------------------------------------------------------------------

export function createModelService(ports: ModelServicePorts): ModelService {
  const store: ModelStorePort = ports.store ?? new InMemoryModelStore();
  const {
    authorize,
    operationStore,
    auditStore,
    outboxStore,
    clock,
    transactionRunner,
  } = ports;

  // Let Core take the operation lock first. Acquire the billing mutex inside
  // the transaction, including when a thread already owns the outer queue slot.
  function runBillingCommand<T>(
    tenantId: string,
    billingOwner: string,
    currency: string,
    command: (runner: TransactionRunnerPort) => Promise<T>,
  ): Promise<T> {
    return command({
      runInTransaction: (fn) => transactionRunner.runInTransaction((tx) =>
        withBillingOwnerLock(store, tenantId, billingOwner, currency, () => fn(tx))),
    });
  }

  const lastModelEvent = new WeakMap<Wb30TransactionContext, number>();
  // The thread command already owns its operation key and transaction. Reuse the
  // parsed model command, owner mutex and mutation, never take a second operation lock.
  async function executeInThread<I, T>(options: ExecuteIdempotentCommandOptions<I, T>): Promise<Wb30Result<T>> {
    const { actor, action, cmd, auditMetadata, execute } = options;
    const { tenantId, actorId } = actor;
    const { operationId, space } = cmd;
    return options.transactionRunner.runInTransaction(async (tx) => {
      const base = await authorize(actor, null);
      const auth = !base.ok ? base : actor.role === 'readonly' || actor.role === 'reviewer'
        ? wb30Err('READ_ONLY_ROLE', 'Actor cannot write a thread budget.') : await authorize(actor, space);
      const result: Wb30CommandExecutionOutcome<T> = auth.ok
        ? await execute(tx, cmd) : { ok: false, error: auth.error };
      const createdAt = clock.nowIso();
      const key = `${tenantId}:${actorId}:${operationId}:${action}`;
      await auditStore.append({
        auditId: `aud_${sha256Hex(key).slice(0, 24)}`, tenantId, actorId, actorRole: actor.role,
        deploymentId: actor.deploymentId, bootGeneration: actor.bootGeneration,
        policyEpoch: actor.policyEpoch, controlEpoch: actor.controlEpoch, operationId, action, space,
        resourceId: result.resourceId ?? null, revision: result.revision ?? null, createdAt,
        outcome: result.ok ? 'committed' : auth.ok ? 'rejected' : 'denied',
        errorCode: result.ok ? null : result.error.code,
        metadata: sanitizeWb30AuditMetadata({ ...auditMetadata, ...result.auditMetadata }),
      }, tx);
      if (!result.ok) return { ok: false, httpStatus: result.error.httpStatus, error: { ...result.error, operationId } };

      const { resourceId, revision } = result;
      // Thread publishes up to two events after this callback. Reserve its slots
      // and number model drafts within the same transaction without scanning the outbox.
      for (const draft of result.outboxEvents ?? []) {
        const seq = (lastModelEvent.get(tx) ?? 2) + 1;
        lastModelEvent.set(tx, seq);
        await outboxStore.append({
          eventId: `evt_${sha256Hex(`${key}:${seq}:${draft.eventType}`).slice(0, 24)}`,
          tenantId, actorId, operationId, seq, eventType: draft.eventType, space, resourceId, revision,
          dedupeKey: `${operationId}:${seq}`, payload: sanitizeWb30AuditMetadata(draft.payload), createdAt,
        }, tx);
      }
      return wb30Ok(result.buildData({
        operationId, resourceId, revision, receiptId: result.receiptId ?? `rcpt_${sha256Hex(key).slice(0, 24)}`,
        persistedAt: createdAt, serverVerified: true,
      }), result.httpStatus, false);
    });
  }

  async function peekExecutionBinding(
    tenantId: string, botId: string, space: Wb30Space,
  ): Promise<ExecutionBinding | null> {
    const model = await store.getBotModel(tenantId, botId);
    if (!model) return null;
    const connection = await store.getConnection(tenantId, model.connectionId);
    const reason = validateConnectionForExecution(connection, model, space);
    return Object.freeze({
      connectionId: model.connectionId,
      configuredModelId: model.defaultModelId,
      executionChannel: connection?.executionChannel ?? null,
      modelRevision: model.modelRevision,
      connectionAvailable: reason === null,
      ...(reason ? { ineligibleReason: reason } : {}),
    });
  }

  async function systemReleaseReservationForRun(input: RunRelease): Promise<Wb30Result<void>> {
    async function prepare(tx?: Wb30TransactionContext) {
      const reservation = await store.getBudgetReservationByRequest(input.tenantId, input.requestId, tx);
      const snapshot = await store.getRunSnapshot(input.tenantId, input.runId, tx);
      const next = planRunRelease(input, reservation, snapshot, clock.nowIso());
      if (!next) return { result: wb30Err('NOT_FOUND', 'No matching run and reservation.') };
      const result = wb30Ok(undefined);
      if (next.reservation === reservation && next.snapshot === snapshot) return { result };
      return { result, write: async () => {
        if (next.reservation !== reservation) await store.saveBudgetReservation(next.reservation, tx);
        if (next.snapshot !== snapshot) await store.saveRunSnapshot(next.snapshot, tx);
        if (next.audit) await auditStore.append(next.audit, tx);
      } };
    }
    if (ports.runIfChanged) return ports.runIfChanged(prepare);
    return transactionRunner.runInTransaction(async (tx) => {
      const plan = await prepare(tx);
      await plan.write?.();
      return plan.result;
    });
  }

  function convergeStrandedRunReservationsSync(entries: readonly RunRelease[]): number {
    if (!entries.length || !(store instanceof InMemoryModelStore)) return 0;
    const state = store.captureSnapshot();
    const byRequest = new Map(state.budgetReservations.map((r) => [`${r.tenantId}\u0000${r.requestId}`, r]));
    const byRun = new Map(state.runSnapshots.map((r) => [`${r.tenantId}\u0000${r.runId}`, r]));
    const audits: Wb30AuditRecord[] = [];
    const now = clock.nowIso();
    let changedCount = 0;
    for (const entry of entries) {
      const requestKey = `${entry.tenantId}\u0000${entry.requestId}`;
      const runKey = `${entry.tenantId}\u0000${entry.runId}`;
      const reservation = byRequest.get(requestKey);
      const snapshot = byRun.get(runKey);
      const next = planRunRelease(entry, reservation, snapshot, now);
      if (!next || (next.reservation === reservation && next.snapshot === snapshot)) continue;
      byRequest.set(requestKey, next.reservation);
      byRun.set(runKey, next.snapshot);
      if (next.audit) audits.push(next.audit);
      changedCount++;
    }
    if (!changedCount) return 0;
    // Startup is synchronous. Use the same in-memory snapshots as host rollback,
    // without scheduling a second transaction or an unawaited async append.
    if (audits.length) {
      const native = ports.recoveryAuditStore ?? auditStore;
      if (!('captureSnapshot' in native && typeof native.captureSnapshot === 'function' &&
            'restoreSnapshot' in native && typeof native.restoreSnapshot === 'function')) {
        throw new Error('Synchronous run recovery requires a snapshot-capable audit store.');
      }
      native.restoreSnapshot([...native.captureSnapshot(), ...audits]);
    }
    store.restoreSnapshot({ ...state, budgetReservations: [...byRequest.values()], runSnapshots: [...byRun.values()] });
    return changedCount;
  }

  async function getBotModel(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<ModelConfigResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const guard = assertNoForbiddenKeys(input, 'getBotModel');
    if (!guard.ok) return guard;
    if (!isValidWb30Identifier(input.botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
    }

    let requestedSpace: Wb30Space | null = null;
    if (input.space !== undefined && input.space !== null) {
      const parsed = parseSpace(input.space);
      if (!parsed.ok) return parsed;
      requestedSpace = parsed.data;
      const spaceAuth = await authorize(actor, requestedSpace);
      if (!spaceAuth.ok) return spaceAuth;
    }

    const record = await store.getBotModel(actor.tenantId, input.botId);
    if (!record) {
      return wb30Err(
        'NOT_FOUND',
        `Bot model configuration for "${input.botId}" was not found.`,
      );
    }

    const visibleSpaces = await resolveVisibleSpacesForBot(
      record,
      actor,
      authorize,
    );
    if (visibleSpaces.length === 0) {
      return wb30Err(
        'NOT_FOUND',
        `Bot "${input.botId}" is not visible to actor "${actor.actorId}".`,
      );
    }
    if (
      requestedSpace !== null &&
      !visibleSpaces.some((s) => sameWb30Space(s, requestedSpace))
    ) {
      return wb30Err(
        'NOT_FOUND',
        `Bot "${input.botId}" is not assigned to the requested space.`,
      );
    }

    const connection = await store.getConnection(
      actor.tenantId,
      record.connectionId,
    );
    const connectionStatus: ModelConnectionStatus =
      connection !== null ? connection.status : 'unavailable';
    const connectionStatusReason: string | null =
      connection !== null
        ? connection.unavailableReason
        : 'connection_not_found';

    const tenantConnections = await store.listConnections(actor.tenantId);
    const availableConnections = Object.freeze(
      tenantConnections
        .filter(
          (conn) =>
            conn.tenantId === actor.tenantId &&
            (requestedSpace !== null
              ? isConnectionAllowedInSpace(conn, requestedSpace)
              : visibleSpaces.some((space) =>
                  isConnectionAllowedInSpace(conn, space),
                )),
        )
        .map((conn) => Object.freeze(conn)),
    );

    return wb30Ok(
      Object.freeze({
        botId: record.botId,
        modelRevision: record.modelRevision,
        defaultModelId: record.defaultModelId,
        connectionId: record.connectionId,
        connectionStatus,
        connectionStatusReason,
        executionChannel: connection !== null ? connection.executionChannel : null,
        budgetCents: record.budgetCents,
        currency: record.currency,
        billingOwner: record.billingOwner,
        unavailablePolicyId: record.unavailablePolicyId,
        updatedAt: record.updatedAt,
        availableConnections,
      }),
      200,
    );
  }

  async function patchBotModel(
    actor: Wb30ActorContext,
    rawCmd: PatchBotModelCmd,
  ): Promise<Wb30Result<PatchBotModelResult>> {
    const parsedRes = parsePatchBotModelCmd(rawCmd);
    if (!parsedRes.ok) return parsedRes;
    const cmd = parsedRes.data;

    return executeIdempotentCommand<Record<string, unknown>, PatchBotModelResult>(
      {
        actor,
        action: 'wb30.model.patch',
        cmd: toBaseCmd(cmd),
        payload: {
          botId: cmd.botId,
          expectedModelRevision: cmd.expectedModelRevision,
          defaultModelId: cmd.defaultModelId,
          connectionId: cmd.connectionId,
          budgetCents: cmd.budgetCents,
          currency: cmd.currency,
          billingOwner: cmd.billingOwner,
          unavailablePolicyId: cmd.unavailablePolicyId,
        },
        authorize,
        operationStore,
        auditStore,
        outboxStore,
        clock,
        transactionRunner,
        auditMetadata: {
          botId: cmd.botId,
          connectionId: cmd.connectionId,
          defaultModelId: cmd.defaultModelId,
          billingOwner: cmd.billingOwner,
          currency: cmd.currency,
        },
        execute: async (tx, parsedCmd) => {
          if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message:
                  'Policy epoch is stale; refresh bot model settings before saving.',
                retryable: false,
              },
              resourceId: cmd.botId,
            };
          }

          const current = await store.getBotModel(actor.tenantId, cmd.botId, tx);
          if (
            !current ||
            !isBotModelVisibleInSpace(current, actor, parsedCmd.space)
          ) {
            return {
              ok: false,
              error: {
                code: 'NOT_FOUND',
                httpStatus: 404,
                message: `Bot "${cmd.botId}" was not found in the requested space.`,
                retryable: false,
              },
            };
          }

          // Strict partitioned optimistic lock on `modelRevision`.
          if (current.modelRevision !== cmd.expectedModelRevision) {
            return {
              ok: false,
              error: {
                code: 'REVISION_CONFLICT',
                httpStatus: 409,
                message: `Expected modelRevision "${cmd.expectedModelRevision}" does not match current "${current.modelRevision}".`,
                retryable: false,
                currentRevision: current.modelRevision,
              },
              resourceId: current.botId,
              revision: current.modelRevision,
            };
          }

          // Block silent-fallback unavailable policies.
          if (!isAllowedUnavailablePolicyId(cmd.unavailablePolicyId)) {
            return {
              ok: false,
              error: {
                code: 'CAPABILITY_UNSUPPORTED',
                httpStatus: 422,
                message: `Unavailable policy "${cmd.unavailablePolicyId}" is not permitted; silent fallback is forbidden.`,
                retryable: false,
                details: {
                  reason: 'silent_fallback_policy_forbidden',
                  unavailablePolicyId: cmd.unavailablePolicyId,
                  allowedPolicies: ALLOWED_POLICY_LIST,
                },
              },
              resourceId: current.botId,
              revision: current.modelRevision,
            };
          }

          // Validate target connection availability & compatibility (NEVER silent reroute!).
          const connection = await store.getConnection(
            actor.tenantId,
            cmd.connectionId,
            tx,
          );
          if (!connection) {
            return {
              ok: false,
              error: {
                code: 'NOT_FOUND',
                httpStatus: 404,
                message: `Connection "${cmd.connectionId}" was not found.`,
                retryable: false,
                details: {
                  reason: 'connection_not_found',
                  connectionId: cmd.connectionId,
                  silentFallbackBlocked: true,
                },
              },
              resourceId: current.botId,
              revision: current.modelRevision,
            };
          }

          const reason = validateConnectionForExecution(connection, cmd, parsedCmd.space);
          if (reason === 'connection_space_forbidden') {
            return {
              ok: false,
              error: {
                code: 'FORBIDDEN',
                httpStatus: 403,
                message: `Connection "${cmd.connectionId}" is not authorized in this space.`,
                retryable: false,
              },
              resourceId: current.botId,
              revision: current.modelRevision,
            };
          }

          if (reason === 'connection_unavailable') {
            return {
              ok: false,
              error: {
                code: 'CAPABILITY_UNSUPPORTED',
                httpStatus: 422,
                message: `Connection "${connection.connectionId}" is "${connection.status}"; saving or silent rerouting is strictly forbidden.`,
                retryable: false,
                details: {
                  reason: 'connection_unavailable',
                  connectionId: connection.connectionId,
                  connectionStatus: connection.status,
                  unavailableReason: connection.unavailableReason,
                  silentFallbackBlocked: true,
                },
              },
              resourceId: current.botId,
              revision: current.modelRevision,
              auditMetadata: {
                connectionStatus: connection.status,
                silentFallbackBlocked: true,
              },
            };
          }

          if (reason === 'model_not_supported_by_connection') {
            return {
              ok: false,
              error: {
                code: 'CAPABILITY_UNSUPPORTED',
                httpStatus: 422,
                message: `Model "${cmd.defaultModelId}" is not supported by connection "${connection.connectionId}".`,
                retryable: false,
                details: {
                  reason: 'model_not_supported_by_connection',
                  connectionId: connection.connectionId,
                  defaultModelId: cmd.defaultModelId,
                },
              },
              resourceId: current.botId,
              revision: current.modelRevision,
            };
          }

          if (reason === 'billing_owner_not_supported_by_connection') {
            return {
              ok: false,
              error: {
                code: 'CAPABILITY_UNSUPPORTED',
                httpStatus: 422,
                message: `Billing owner "${cmd.billingOwner}" is not authorized on connection "${connection.connectionId}".`,
                retryable: false,
                details: {
                  reason: 'billing_owner_not_supported_by_connection',
                  connectionId: connection.connectionId,
                  billingOwner: cmd.billingOwner,
                },
              },
              resourceId: current.botId,
              revision: current.modelRevision,
            };
          }

          if (reason === 'currency_not_supported_by_connection') {
            return {
              ok: false,
              error: {
                code: 'CAPABILITY_UNSUPPORTED',
                httpStatus: 422,
                message: `Currency "${cmd.currency}" is not supported by connection "${connection.connectionId}".`,
                retryable: false,
                details: {
                  reason: 'currency_not_supported_by_connection',
                  connectionId: connection.connectionId,
                  currency: cmd.currency,
                },
              },
              resourceId: current.botId,
              revision: current.modelRevision,
            };
          }

          const nextVersion = current.modelVersion + 1;
          const nextRevision = `modelrev-${nextVersion}`;
          const now = clock.nowIso();

          // Partitioned update: ONLY updates model config & modelRevision for FUTURE runs.
          // Existing `runSnapshots` and `usageLedger` entries are NEVER mutated.
          const updated: StoredBotModelRecord = Object.freeze({
            ...current,
            modelVersion: nextVersion,
            modelRevision: nextRevision,
            defaultModelId: cmd.defaultModelId,
            connectionId: cmd.connectionId,
            budgetCents: cmd.budgetCents,
            currency: cmd.currency,
            billingOwner: cmd.billingOwner,
            unavailablePolicyId: cmd.unavailablePolicyId,
            updatedByActorId: actor.actorId,
            updatedAt: now,
          });

          await store.saveBotModel(updated, tx);

          if (ports.onModelRevisionUpdated) {
            await ports.onModelRevisionUpdated(
              actor,
              {
                botId: updated.botId,
                space: parsedCmd.space,
                modelRevision: updated.modelRevision,
                defaultModelId: updated.defaultModelId,
                connectionId: updated.connectionId,
              },
              tx,
            );
          }

          const readback = await store.getBotModel(
            actor.tenantId,
            updated.botId,
            tx,
          );
          if (!readback || readback.modelRevision !== nextRevision) {
            throw new Error(
              `Model readback failed after saving bot "${updated.botId}".`,
            );
          }

          return {
            ok: true,
            resourceId: readback.botId,
            revision: readback.modelRevision,
            httpStatus: 200,
            auditMetadata: {
              botId: readback.botId,
              previousModelRevision: current.modelRevision,
              modelRevision: readback.modelRevision,
              connectionId: readback.connectionId,
              connectionStatus: connection.status,
              defaultModelId: readback.defaultModelId,
              budgetCents: readback.budgetCents,
              currency: readback.currency,
              billingOwner: readback.billingOwner,
              unavailablePolicyId: readback.unavailablePolicyId,
            },
            outboxEvents: [
              {
                eventType: 'wb30.bot.model.updated',
                payload: {
                  botId: readback.botId,
                  modelRevision: readback.modelRevision,
                  defaultModelId: readback.defaultModelId,
                  connectionId: readback.connectionId,
                  billingOwner: readback.billingOwner,
                },
              },
            ],
            buildData: (receipt) =>
              Object.freeze({
                receipt,
                botId: readback.botId,
                modelRevision: readback.modelRevision,
              }),
          };
        },
      },
    );
  }

  async function getBotUsage(
    actor: Wb30ActorContext,
    query: GetBotUsageQuery & Readonly<{ space?: Wb30Space | null }>,
  ): Promise<Wb30Result<BotUsageResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const guard = assertNoForbiddenKeys(query, 'getBotUsage');
    if (!guard.ok) return guard;

    if (!isValidWb30Identifier(query.botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
    }

    const rangeRes = parseUsageTimeRange(query.from, query.to);
    if (!rangeRes.ok) return rangeRes;
    const range = rangeRes.data;

    let requestedSpace: Wb30Space | null = null;
    if (query.space !== undefined && query.space !== null) {
      const parsedSpace = parseSpace(query.space);
      if (!parsedSpace.ok) return parsedSpace;
      requestedSpace = parsedSpace.data;
      const spaceAuth = await authorize(actor, requestedSpace);
      if (!spaceAuth.ok) return spaceAuth;
    }

    const botModel = await store.getBotModel(actor.tenantId, query.botId);
    if (!botModel) {
      return wb30Err('NOT_FOUND', `Bot "${query.botId}" was not found.`);
    }

    const visibleSpaces = await resolveVisibleSpacesForBot(
      botModel,
      actor,
      authorize,
    );
    if (visibleSpaces.length === 0) {
      return wb30Err(
        'NOT_FOUND',
        `Bot "${query.botId}" is not visible to actor "${actor.actorId}".`,
      );
    }
    if (
      requestedSpace !== null &&
      !visibleSpaces.some((s) => sameWb30Space(s, requestedSpace))
    ) {
      return wb30Err(
        'NOT_FOUND',
        `Bot "${query.botId}" is not assigned to the requested space.`,
      );
    }

    const rawEntries = await store.listUsageEntriesForBot(
      actor.tenantId,
      botModel.botId,
    );

    // Strictly deduplicate by `requestId` (defense-in-depth; store also enforces unique key),
    // filter to time window & actor-visible spaces, and NEVER fabricate costs or mutate state.
    const uniqueByRequestId = new Map<string, StoredUsageLedgerRecord>();
    for (const item of rawEntries) {
      if (item.tenantId !== actor.tenantId || item.botId !== botModel.botId) {
        continue;
      }
      if (requestedSpace !== null && !sameWb30Space(item.space, requestedSpace)) {
        continue;
      }
      if (!visibleSpaces.some((s) => sameWb30Space(s, item.space))) {
        continue;
      }
      if (item.space.kind === 'personal' && item.actorId !== actor.actorId) {
        continue;
      }
      const recordedMs = Date.parse(item.recordedAt);
      if (
        !Number.isFinite(recordedMs) ||
        recordedMs < range.fromMs ||
        recordedMs > range.toMs
      ) {
        continue;
      }
      const existing = uniqueByRequestId.get(item.requestId);
      if (!existing || item.receiptRevision > existing.receiptRevision) {
        uniqueByRequestId.set(item.requestId, item);
      }
    }

    const sortedRecords = Array.from(uniqueByRequestId.values()).sort((a, b) => {
      if (a.recordedAt !== b.recordedAt) {
        return a.recordedAt < b.recordedAt ? -1 : 1;
      }
      return a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0;
    });

    const currencyTotals = new Map<string, number>();
    const unknownCostRequestIds: string[] = [];
    const entries: BotUsageLedgerEntry[] = [];

    for (const rec of sortedRecords) {
      entries.push(toPublicUsageEntry(rec));
      if (rec.costCents === null || rec.currency === null) {
        unknownCostRequestIds.push(rec.requestId);
      } else {
        currencyTotals.set(
          rec.currency,
          (currencyTotals.get(rec.currency) ?? 0) + rec.costCents,
        );
      }
    }

    unknownCostRequestIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const sortedCurrencies = Array.from(currencyTotals.keys()).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const knownCostCentsByCurrency: Record<string, number> = {};
    for (const ccy of sortedCurrencies) {
      const total = currencyTotals.get(ccy);
      if (total !== undefined) {
        knownCostCentsByCurrency[ccy] = total;
      }
    }

    return wb30Ok(
      Object.freeze({
        botId: botModel.botId,
        modelRevision: botModel.modelRevision,
        from: range.from,
        to: range.to,
        entries: Object.freeze(entries),
        knownCostCentsByCurrency: Object.freeze(knownCostCentsByCurrency),
        unknownCostRequestIds: Object.freeze(unknownCostRequestIds),
      }),
      200,
    );
  }

  async function reserveBudget(
    actor: Wb30ActorContext,
    rawCmd: ReserveBudgetCmd,
    run = executeIdempotentCommand,
  ): Promise<Wb30Result<ReserveBudgetResult>> {
    const parsedRes = parseReserveBudgetCmd(rawCmd);
    if (!parsedRes.ok) return parsedRes;
    const cmd = parsedRes.data;

    // Resolve lock target billingOwner from explicit cmd or current bot model.
    const peekBot = await store.getBotModel(actor.tenantId, cmd.botId);
    const lockOwner =
      cmd.billingOwner ?? peekBot?.billingOwner ?? `bot:${cmd.botId}`;

    return runBillingCommand(
      actor.tenantId,
      lockOwner,
      cmd.currency,
      (billingTx) =>
        run<Record<string, unknown>, ReserveBudgetResult>({
          actor,
          action: 'wb30.model.budget.reserve',
          cmd: toBaseCmd(cmd),
          payload: {
            botId: cmd.botId,
            runId: cmd.runId,
            requestId: cmd.requestId,
            estimatedCostCents: cmd.estimatedCostCents,
            currency: cmd.currency,
            actualExecutionChannel: cmd.actualExecutionChannel,
            actualModelVersion: cmd.actualModelVersion,
            billingOwner: cmd.billingOwner ?? null,
            conversationId: cmd.conversationId ?? null,
          },
          authorize,
          operationStore,
          auditStore,
          outboxStore,
          clock,
          transactionRunner: billingTx,
          auditMetadata: {
            botId: cmd.botId,
            runId: cmd.runId,
            requestId: cmd.requestId,
            billingOwner: lockOwner,
            currency: cmd.currency,
            estimatedCostCents: cmd.estimatedCostCents,
          },
          execute: async (tx, parsedCmd) => {
            if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
              return {
                ok: false,
                error: {
                  code: 'REVISION_CONFLICT',
                  httpStatus: 409,
                  message:
                    'Policy epoch is stale; re-verify session before reserving budget.',
                  retryable: false,
                },
                resourceId: cmd.requestId,
              };
            }

            const botModel = await store.getBotModel(
              actor.tenantId,
              cmd.botId,
              tx,
            );
            if (
              !botModel ||
              !isBotModelVisibleInSpace(botModel, actor, parsedCmd.space)
            ) {
              return {
                ok: false,
                error: {
                  code: 'NOT_FOUND',
                  httpStatus: 404,
                  message: `Bot "${cmd.botId}" was not found in the requested space.`,
                  retryable: false,
                },
              };
            }

            if (
              parsedCmd.expectedRevision !== null &&
              parsedCmd.expectedRevision !== botModel.modelRevision
            ) {
              return {
                ok: false,
                error: {
                  code: 'REVISION_CONFLICT',
                  httpStatus: 409,
                  message: `Expected modelRevision "${parsedCmd.expectedRevision}" does not match current "${botModel.modelRevision}".`,
                  retryable: false,
                  currentRevision: botModel.modelRevision,
                },
                resourceId: botModel.botId,
                revision: botModel.modelRevision,
              };
            }

            if (
              cmd.billingOwner !== undefined &&
              cmd.billingOwner !== botModel.billingOwner
            ) {
              return {
                ok: false,
                error: {
                  code: 'CAPABILITY_UNSUPPORTED',
                  httpStatus: 422,
                  message: `Requested billingOwner "${cmd.billingOwner}" does not match bot's configured billingOwner "${botModel.billingOwner}".`,
                  retryable: false,
                  details: {
                    reason: 'billing_owner_mismatch',
                    configuredBillingOwner: botModel.billingOwner,
                    requestedBillingOwner: cmd.billingOwner,
                  },
                },
                resourceId: botModel.botId,
                revision: botModel.modelRevision,
              };
            }

            if (botModel.billingOwner !== lockOwner) {
              return {
                ok: false,
                error: {
                  code: 'REVISION_CONFLICT',
                  httpStatus: 409,
                  message:
                    'Bot billingOwner changed concurrently; retry with the updated modelRevision.',
                  retryable: true,
                  currentRevision: botModel.modelRevision,
                },
                resourceId: botModel.botId,
                revision: botModel.modelRevision,
              };
            }

            const checkConnection = async () => {
              const connection = await store.getConnection(actor.tenantId, botModel.connectionId, tx);
              const reason = validateConnectionForExecution(
                connection, botModel, parsedCmd.space, cmd.currency, cmd.actualExecutionChannel,
              );
              if (!reason) return null;
              const forbidden = reason === 'connection_space_forbidden';
              return {
                ok: false,
                error: {
                  code: forbidden ? 'FORBIDDEN' : 'CAPABILITY_UNSUPPORTED',
                  httpStatus: forbidden ? 403 : 422,
                  message: `Connection "${botModel.connectionId}" is ineligible for this run (${reason}).`,
                  retryable: false,
                  details: {
                    reason, connectionId: botModel.connectionId,
                    connectionStatus: connection?.status ?? 'unavailable',
                    silentFallbackBlocked: true,
                  },
                },
                resourceId: cmd.requestId,
                revision: botModel.modelRevision,
              } as const;
            };
            const rejection = await checkConnection();
            if (rejection) return rejection;

            // Prevent double-reservation on the same unique `(tenantId, requestId)` from a different operationId.
            const existingRes = await store.getBudgetReservationByRequest(
              actor.tenantId,
              cmd.requestId,
              tx,
            );
            if (existingRes !== null) {
              return {
                ok: false,
                error: {
                  code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                  httpStatus: 409,
                  message: `Request "${cmd.requestId}" already has a budget reservation (${existingRes.reservationId}).`,
                  retryable: false,
                  details: {
                    reason: 'duplicate_request_id',
                    reservationId: existingRes.reservationId,
                  },
                },
                resourceId: existingRes.reservationId,
                revision: existingRes.modelRevisionSnapshot,
              };
            }

            // Compute atomic pool usage across all reservations for `(tenantId, billingOwner, currency)`.
            const ownerPoolLimit = await store.getOwnerBudgetLimit(
              actor.tenantId,
              botModel.billingOwner,
              cmd.currency,
              tx,
            );
            const botBudgetCap =
              botModel.currency === cmd.currency ? botModel.budgetCents : null;
            const effectiveLimit = minNonNull(ownerPoolLimit, botBudgetCap);

            const currentReservations =
              await store.listBudgetReservationsByOwner(
                actor.tenantId,
                botModel.billingOwner,
                cmd.currency,
                tx,
              );
            const beforeSummary = computeBillingOwnerSummary({
              tenantId: actor.tenantId,
              billingOwner: botModel.billingOwner,
              currency: cmd.currency,
              limitCents: effectiveLimit,
              reservations: currentReservations,
            });

            // Optional test hook to yield while holding the billingOwner lock & tx.
            if (ports.beforeBudgetReserveCommit) {
              await ports.beforeBudgetReserveCommit({
                tenantId: actor.tenantId,
                billingOwner: botModel.billingOwner,
                requestId: cmd.requestId,
              });
            }

            // The hook and pool reads can yield to connection refreshes.
            const changed = await checkConnection();
            if (changed) return changed;

            if (
              effectiveLimit !== null &&
              beforeSummary.usedCents + cmd.estimatedCostCents > effectiveLimit
            ) {
              return {
                ok: false,
                error: {
                  code: 'CAPABILITY_UNSUPPORTED',
                  httpStatus: 422,
                  message: `Budget exceeded for billingOwner "${botModel.billingOwner}" (${cmd.currency}): requested ${cmd.estimatedCostCents} cents with only ${beforeSummary.remainingCents ?? 0} cents remaining of ${effectiveLimit}.`,
                  retryable: false,
                  details: {
                    reason: 'budget_exceeded',
                    billingOwner: botModel.billingOwner,
                    currency: cmd.currency,
                    budgetLimitCents: effectiveLimit,
                    currentUsedCents: beforeSummary.usedCents,
                    requestedCents: cmd.estimatedCostCents,
                    remainingCents: beforeSummary.remainingCents ?? 0,
                  },
                },
                resourceId: cmd.requestId,
                revision: botModel.modelRevision,
                auditMetadata: {
                  reason: 'budget_exceeded',
                  billingOwner: botModel.billingOwner,
                  budgetLimitCents: effectiveLimit,
                  currentUsedCents: beforeSummary.usedCents,
                  requestedCents: cmd.estimatedCostCents,
                },
              };
            }

            const now = clock.nowIso();
            const reservationId = `resv_${sha256Hex(
              `${actor.tenantId}:${cmd.requestId}:${cmd.runId}:${botModel.billingOwner}`,
            ).slice(0, 24)}`;

            const reservation: BudgetReservationRecord = Object.freeze({
              reservationId,
              tenantId: actor.tenantId,
              requestId: cmd.requestId,
              runId: cmd.runId,
              botId: botModel.botId,
              actorId: actor.actorId,
              billingOwner: botModel.billingOwner,
              space: Object.freeze(structuredClone(parsedCmd.space)),
              currency: cmd.currency,
              budgetLimitCents: effectiveLimit,
              reservedCents: cmd.estimatedCostCents,
              settledCents: null,
              state: 'reserved',
              modelRevisionSnapshot: botModel.modelRevision,
              configuredModelId: botModel.defaultModelId,
              actualExecutionChannel: cmd.actualExecutionChannel,
              actualModelVersion: cmd.actualModelVersion,
              connectionId: botModel.connectionId,
              settlementReceiptId: null,
              settlementRevision: 0,
              createdAt: now,
              settledAt: null,
              updatedAt: now,
            });

            // Pin immutable RunModelSnapshot at acceptance time (future PATCHes NEVER alter this).
            const snapshot: RunModelSnapshot = Object.freeze({
              tenantId: actor.tenantId,
              runId: cmd.runId,
              requestId: cmd.requestId,
              botId: botModel.botId,
              actorId: actor.actorId,
              space: Object.freeze(structuredClone(parsedCmd.space)),
              modelRevisionSnapshot: botModel.modelRevision,
              configuredModelId: botModel.defaultModelId,
              actualExecutionChannel: cmd.actualExecutionChannel,
              actualModelVersion: cmd.actualModelVersion,
              connectionId: botModel.connectionId,
              billingOwner: botModel.billingOwner,
              runState: 'active',
              capturedAt: now,
              finalizedAt: null,
            });

            await store.saveBudgetReservation(reservation, tx);
            await store.saveRunSnapshot(snapshot, tx);

            const afterReservations = await store.listBudgetReservationsByOwner(
              actor.tenantId,
              botModel.billingOwner,
              cmd.currency,
              tx,
            );
            const ownerBudget = computeBillingOwnerSummary({
              tenantId: actor.tenantId,
              billingOwner: botModel.billingOwner,
              currency: cmd.currency,
              limitCents: effectiveLimit,
              reservations: afterReservations,
            });

            return {
              ok: true,
              resourceId: reservation.reservationId,
              revision: reservation.modelRevisionSnapshot,
              httpStatus: 201,
              auditMetadata: {
                reservationId: reservation.reservationId,
                requestId: reservation.requestId,
                runId: reservation.runId,
                billingOwner: reservation.billingOwner,
                reservedCents: reservation.reservedCents,
                currency: reservation.currency,
                modelRevisionSnapshot: reservation.modelRevisionSnapshot,
                actualExecutionChannel: reservation.actualExecutionChannel,
                actualModelVersion: reservation.actualModelVersion,
              },
              outboxEvents: [
                {
                  eventType: 'wb30.budget.reserved',
                  payload: {
                    reservationId: reservation.reservationId,
                    requestId: reservation.requestId,
                    runId: reservation.runId,
                    billingOwner: reservation.billingOwner,
                    reservedCents: reservation.reservedCents,
                    currency: reservation.currency,
                  },
                },
              ],
              buildData: (receipt) =>
                Object.freeze({
                  receipt,
                  reservation,
                  snapshot,
                  ownerBudget,
                }),
            };
          },
        }),
    );
  }

  async function settleBudget(
    actor: Wb30ActorContext,
    rawCmd: SettleBudgetCmd,
    run = executeIdempotentCommand,
  ): Promise<Wb30Result<SettleBudgetResult>> {
    const parsedRes = parseSettleBudgetCmd(rawCmd);
    if (!parsedRes.ok) return parsedRes;
    const cmd = parsedRes.data;

    const peekResv = await store.getBudgetReservationByRequest(
      actor.tenantId,
      cmd.requestId,
    );
    const lockOwner = peekResv?.billingOwner ?? `req:${cmd.requestId}`;
    const lockCurrency = peekResv?.currency ?? cmd.currency ?? 'UNKNOWN';

    return runBillingCommand(
      actor.tenantId,
      lockOwner,
      lockCurrency,
      (billingTx) =>
        run<Record<string, unknown>, SettleBudgetResult>({
          actor,
          action: 'wb30.model.budget.settle',
          cmd: toBaseCmd(cmd),
          payload: {
            botId: cmd.botId,
            runId: cmd.runId,
            requestId: cmd.requestId,
            settlementReceiptId: cmd.settlementReceiptId,
            inputTokens: cmd.inputTokens,
            outputTokens: cmd.outputTokens,
            totalTokens: cmd.totalTokens,
            ...(cmd.cachedInputTokens !== undefined
              ? { cachedInputTokens: cmd.cachedInputTokens }
              : {}),
            ...(cmd.actualModelVersion !== undefined
              ? { actualModelVersion: cmd.actualModelVersion }
              : {}),
            actualCostCents: cmd.actualCostCents,
            currency: cmd.currency,
            conversationId: cmd.conversationId ?? null,
            runState: cmd.runState ?? 'completed',
            recordedAt: cmd.recordedAt ?? null,
          },
          authorize,
          operationStore,
          auditStore,
          outboxStore,
          clock,
          transactionRunner: billingTx,
          auditMetadata: {
            botId: cmd.botId,
            runId: cmd.runId,
            requestId: cmd.requestId,
            settlementReceiptId: cmd.settlementReceiptId,
            totalTokens: resolveTotalTokens(
              cmd.inputTokens,
              cmd.outputTokens,
              cmd.totalTokens,
            ),
            costCents: cmd.actualCostCents,
            currency: cmd.currency,
          },
          execute: async (tx, parsedCmd) => {
            if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
              return {
                ok: false,
                error: {
                  code: 'REVISION_CONFLICT',
                  httpStatus: 409,
                  message:
                    'Policy epoch is stale; re-verify session before settling budget.',
                  retryable: false,
                },
                resourceId: cmd.requestId,
              };
            }

            const existingResv = await store.getBudgetReservationByRequest(
              actor.tenantId,
              cmd.requestId,
              tx,
            );
            if (!existingResv) {
              return {
                ok: false,
                error: {
                  code: 'NOT_FOUND',
                  httpStatus: 404,
                  message: `Budget reservation for request "${cmd.requestId}" was not found.`,
                  retryable: false,
                },
              };
            }

            if (
              existingResv.botId !== cmd.botId ||
              existingResv.runId !== cmd.runId ||
              !sameWb30Space(existingResv.space, parsedCmd.space)
            ) {
              return {
                ok: false,
                error: {
                  code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                  httpStatus: 409,
                  message: `Request "${cmd.requestId}" does not match reservation botId/runId/space.`,
                  retryable: false,
                },
                resourceId: existingResv.reservationId,
              };
            }

            if (
              existingResv.space.kind === 'personal' &&
              existingResv.actorId !== actor.actorId
            ) {
              return {
                ok: false,
                error: {
                  code: 'NOT_FOUND',
                  httpStatus: 404,
                  message: `Budget reservation for request "${cmd.requestId}" was not found.`,
                  retryable: false,
                },
              };
            }

            if (existingResv.state === 'released') {
              return {
                ok: false,
                error: {
                  code: 'REVISION_CONFLICT',
                  httpStatus: 409,
                  message: `Budget reservation "${existingResv.reservationId}" was already released.`,
                  retryable: false,
                },
                resourceId: existingResv.reservationId,
              };
            }

            if (
              cmd.currency !== null &&
              cmd.currency !== existingResv.currency
            ) {
              return {
                ok: false,
                error: {
                  code: 'CAPABILITY_UNSUPPORTED',
                  httpStatus: 422,
                  message: `Settlement currency "${cmd.currency}" does not match reservation currency "${existingResv.currency}".`,
                  retryable: false,
                },
                resourceId: existingResv.reservationId,
              };
            }

            const existingLedger = await store.getUsageEntryByRequest(
              actor.tenantId,
              cmd.requestId,
              tx,
            );
            const existingSnap = await store.getRunSnapshot(
              actor.tenantId,
              existingResv.runId,
              tx,
            );
            const totalTokens = resolveTotalTokens(
              cmd.inputTokens,
              cmd.outputTokens,
              cmd.totalTokens,
            );
            const now = clock.nowIso();

            // Check duplicate replay with the same settlementReceiptId from a new operationId.
            if (
              existingLedger !== null &&
              existingLedger.lastReceiptId === cmd.settlementReceiptId
            ) {
              const expectedActualModelVersion =
                cmd.actualModelVersion ??
                existingSnap?.actualModelVersion ??
                existingLedger.actualModelVersion ??
                existingResv.actualModelVersion;
              const expectedCachedInputTokens =
                cmd.cachedInputTokens !== undefined
                  ? cmd.cachedInputTokens
                  : existingLedger.cachedInputTokens;
              const sameValues =
                existingLedger.costCents === cmd.actualCostCents &&
                existingLedger.currency === cmd.currency &&
                existingLedger.inputTokens === cmd.inputTokens &&
                existingLedger.outputTokens === cmd.outputTokens &&
                existingLedger.totalTokens === totalTokens &&
                existingLedger.cachedInputTokens === expectedCachedInputTokens &&
                existingLedger.actualModelVersion === expectedActualModelVersion;
              if (!sameValues) {
                return {
                  ok: false,
                  error: {
                    code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                    httpStatus: 409,
                    message: `Settlement receipt "${cmd.settlementReceiptId}" for request "${cmd.requestId}" conflicts with previously recorded values.`,
                    retryable: false,
                  },
                  resourceId: existingResv.reservationId,
                };
              }

              const ownerPoolLimit = await store.getOwnerBudgetLimit(
                actor.tenantId,
                existingResv.billingOwner,
                existingResv.currency,
                tx,
              );
              const reservations = await store.listBudgetReservationsByOwner(
                actor.tenantId,
                existingResv.billingOwner,
                existingResv.currency,
                tx,
              );
              const ownerBudget = computeBillingOwnerSummary({
                tenantId: actor.tenantId,
                billingOwner: existingResv.billingOwner,
                currency: existingResv.currency,
                limitCents: minNonNull(
                  ownerPoolLimit,
                  existingResv.budgetLimitCents,
                ),
                reservations,
              });

              return {
                ok: true,
                resourceId: existingResv.reservationId,
                revision: `settle-${existingResv.settlementRevision}`,
                httpStatus: 200,
                buildData: (receipt) =>
                  Object.freeze({
                    receipt,
                    reservation: existingResv,
                    ledgerEntry: toPublicUsageEntry(existingLedger),
                    ownerBudget,
                    corrected: false,
                    deduplicated: true,
                  }),
              };
            }

            const isVerifiedCost =
              cmd.actualCostCents !== null && cmd.currency !== null;
            const corrected = existingLedger !== null;
            const nextSettlementRevision = existingResv.settlementRevision + 1;

            const updatedResv: BudgetReservationRecord = Object.freeze({
              ...existingResv,
              // If actualCostCents is null (pending verification), hold the reservation conservatively!
              state: isVerifiedCost ? 'settled' : existingResv.state,
              settledCents: isVerifiedCost
                ? cmd.actualCostCents
                : existingResv.settledCents,
              settlementReceiptId: cmd.settlementReceiptId,
              settlementRevision: nextSettlementRevision,
              settledAt: isVerifiedCost
                ? (existingResv.settledAt ?? now)
                : existingResv.settledAt,
              updatedAt: now,
            });

            const resolvedActualModelVersion =
              cmd.actualModelVersion ??
              existingSnap?.actualModelVersion ??
              existingLedger?.actualModelVersion ??
              existingResv.actualModelVersion;
            const nextCachedInputTokens =
              cmd.cachedInputTokens !== undefined
                ? cmd.cachedInputTokens
                : existingLedger?.cachedInputTokens;

            // Always pin snapshot fields from the reservation (NEVER from current bot dropdown!).
            const ledgerRecord: StoredUsageLedgerRecord = Object.freeze({
              tenantId: actor.tenantId,
              botId: existingResv.botId,
              actorId: existingResv.actorId,
              space: existingResv.space,
              requestId: existingResv.requestId,
              runId: existingResv.runId,
              conversationId:
                cmd.conversationId ?? existingLedger?.conversationId ?? null,
              modelRevisionSnapshot: existingResv.modelRevisionSnapshot,
              configuredModelId: existingResv.configuredModelId,
              actualExecutionChannel: existingResv.actualExecutionChannel,
              actualModelVersion: resolvedActualModelVersion,
              modelVersion: resolvedActualModelVersion,
              connectionId: existingResv.connectionId,
              billingOwner: existingResv.billingOwner,
              inputTokens: cmd.inputTokens,
              outputTokens: cmd.outputTokens,
              totalTokens,
              tokens: totalTokens,
              ...(nextCachedInputTokens !== undefined
                ? { cachedInputTokens: nextCachedInputTokens }
                : {}),
              costCents: isVerifiedCost ? cmd.actualCostCents : null,
              currency: cmd.currency,
              costStatus: isVerifiedCost ? 'verified' : 'pending_verification',
              receiptRevision: (existingLedger?.receiptRevision ?? 0) + 1,
              lastReceiptId: cmd.settlementReceiptId,
              recordedAt:
                existingLedger?.recordedAt ?? cmd.recordedAt ?? now,
              updatedAt: now,
            });

            await store.saveBudgetReservation(updatedResv, tx);
            await store.upsertUsageEntry(ledgerRecord, tx);

            // Finalize RunModelSnapshot lifecycle state while keeping configuredModelId & modelRevisionSnapshot immutable.
            if (existingSnap) {
              await store.saveRunSnapshot(
                Object.freeze({
                  ...existingSnap,
                  actualModelVersion: resolvedActualModelVersion,
                  runState: cmd.runState ?? 'completed',
                  finalizedAt: existingSnap.finalizedAt ?? now,
                }),
                tx,
              );
            }

            const ownerPoolLimit = await store.getOwnerBudgetLimit(
              actor.tenantId,
              updatedResv.billingOwner,
              updatedResv.currency,
              tx,
            );
            const reservations = await store.listBudgetReservationsByOwner(
              actor.tenantId,
              updatedResv.billingOwner,
              updatedResv.currency,
              tx,
            );
            const ownerBudget = computeBillingOwnerSummary({
              tenantId: actor.tenantId,
              billingOwner: updatedResv.billingOwner,
              currency: updatedResv.currency,
              limitCents: minNonNull(
                ownerPoolLimit,
                updatedResv.budgetLimitCents,
              ),
              reservations,
            });

            return {
              ok: true,
              resourceId: updatedResv.reservationId,
              revision: `settle-${updatedResv.settlementRevision}`,
              httpStatus: 200,
              auditMetadata: {
                reservationId: updatedResv.reservationId,
                requestId: updatedResv.requestId,
                billingOwner: updatedResv.billingOwner,
                settledCents: updatedResv.settledCents,
                costStatus: ledgerRecord.costStatus,
                totalTokens: ledgerRecord.totalTokens,
                corrected,
              },
              outboxEvents: [
                {
                  eventType: corrected
                    ? 'wb30.budget.reconciled'
                    : 'wb30.budget.settled',
                  payload: {
                    reservationId: updatedResv.reservationId,
                    requestId: updatedResv.requestId,
                    billingOwner: updatedResv.billingOwner,
                    settledCents: updatedResv.settledCents,
                    costStatus: ledgerRecord.costStatus,
                  },
                },
              ],
              buildData: (receipt) =>
                Object.freeze({
                  receipt,
                  reservation: updatedResv,
                  ledgerEntry: toPublicUsageEntry(ledgerRecord),
                  ownerBudget,
                  corrected,
                  deduplicated: false,
                }),
            };
          },
        }),
    );
  }

  async function releaseBudget(
    actor: Wb30ActorContext,
    rawCmd: ReleaseBudgetCmd,
  ): Promise<Wb30Result<ReleaseBudgetResult>> {
    const parsedRes = parseReleaseBudgetCmd(rawCmd);
    if (!parsedRes.ok) return parsedRes;
    const cmd = parsedRes.data;

    const peekResv = await store.getBudgetReservationByRequest(
      actor.tenantId,
      cmd.requestId,
    );
    const lockOwner = peekResv?.billingOwner ?? `req:${cmd.requestId}`;
    const lockCurrency = peekResv?.currency ?? 'UNKNOWN';

    return runBillingCommand(
      actor.tenantId,
      lockOwner,
      lockCurrency,
      (billingTx) =>
        executeIdempotentCommand<Record<string, unknown>, ReleaseBudgetResult>({
          actor,
          action: 'wb30.model.budget.release',
          cmd: toBaseCmd(cmd),
          payload: {
            botId: cmd.botId,
            runId: cmd.runId,
            requestId: cmd.requestId,
            reason: cmd.reason,
            runState: cmd.runState ?? 'failed',
          },
          authorize,
          operationStore,
          auditStore,
          outboxStore,
          clock,
          transactionRunner: billingTx,
          auditMetadata: {
            botId: cmd.botId,
            runId: cmd.runId,
            requestId: cmd.requestId,
            reason: cmd.reason,
          },
          execute: async (tx, parsedCmd) => {
            if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
              return {
                ok: false,
                error: {
                  code: 'REVISION_CONFLICT',
                  httpStatus: 409,
                  message:
                    'Policy epoch is stale; re-verify session before releasing budget.',
                  retryable: false,
                },
                resourceId: cmd.requestId,
              };
            }

            const existingResv = await store.getBudgetReservationByRequest(
              actor.tenantId,
              cmd.requestId,
              tx,
            );
            if (!existingResv) {
              return {
                ok: false,
                error: {
                  code: 'NOT_FOUND',
                  httpStatus: 404,
                  message: `Budget reservation for request "${cmd.requestId}" was not found.`,
                  retryable: false,
                },
              };
            }

            if (
              existingResv.botId !== cmd.botId ||
              existingResv.runId !== cmd.runId ||
              !sameWb30Space(existingResv.space, parsedCmd.space)
            ) {
              return {
                ok: false,
                error: {
                  code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                  httpStatus: 409,
                  message: `Request "${cmd.requestId}" does not match reservation botId/runId/space.`,
                  retryable: false,
                },
                resourceId: existingResv.reservationId,
              };
            }

            if (existingResv.state === 'settled') {
              return {
                ok: false,
                error: {
                  code: 'REVISION_CONFLICT',
                  httpStatus: 409,
                  message: `Budget reservation "${existingResv.reservationId}" is already settled and cannot be released.`,
                  retryable: false,
                },
                resourceId: existingResv.reservationId,
              };
            }

            const now = clock.nowIso();
            const updatedResv: BudgetReservationRecord = Object.freeze({
              ...existingResv,
              state: 'released',
              settledCents: 0,
              settlementRevision: existingResv.settlementRevision + 1,
              settledAt: existingResv.settledAt ?? now,
              updatedAt: now,
            });
            await store.saveBudgetReservation(updatedResv, tx);

            const existingSnap = await store.getRunSnapshot(
              actor.tenantId,
              existingResv.runId,
              tx,
            );
            if (existingSnap) {
              await store.saveRunSnapshot(
                Object.freeze({
                  ...existingSnap,
                  runState: cmd.runState ?? 'failed',
                  finalizedAt: existingSnap.finalizedAt ?? now,
                }),
                tx,
              );
            }

            const ownerPoolLimit = await store.getOwnerBudgetLimit(
              actor.tenantId,
              updatedResv.billingOwner,
              updatedResv.currency,
              tx,
            );
            const reservations = await store.listBudgetReservationsByOwner(
              actor.tenantId,
              updatedResv.billingOwner,
              updatedResv.currency,
              tx,
            );
            const ownerBudget = computeBillingOwnerSummary({
              tenantId: actor.tenantId,
              billingOwner: updatedResv.billingOwner,
              currency: updatedResv.currency,
              limitCents: minNonNull(
                ownerPoolLimit,
                updatedResv.budgetLimitCents,
              ),
              reservations,
            });

            return {
              ok: true,
              resourceId: updatedResv.reservationId,
              revision: `release-${updatedResv.settlementRevision}`,
              httpStatus: 200,
              outboxEvents: [
                {
                  eventType: 'wb30.budget.released',
                  payload: {
                    reservationId: updatedResv.reservationId,
                    requestId: updatedResv.requestId,
                    billingOwner: updatedResv.billingOwner,
                    reason: cmd.reason,
                  },
                },
              ],
              buildData: (receipt) =>
                Object.freeze({
                  receipt,
                  reservation: updatedResv,
                  ownerBudget,
                }),
            };
          },
        }),
    );
  }

  async function recordUsageFromRun(
    actor: Wb30ActorContext,
    rawCmd: RecordUsageFromRunCmd,
    run = executeIdempotentCommand,
  ): Promise<Wb30Result<RecordUsageFromRunResult>> {
    const parsedRes = parseRecordUsageFromRunCmd(rawCmd);
    if (!parsedRes.ok) return parsedRes;
    const cmd = parsedRes.data;

    return runBillingCommand(
      actor.tenantId,
      cmd.billingOwner,
      cmd.currency ?? 'UNKNOWN',
      (billingTx) =>
        run<Record<string, unknown>, RecordUsageFromRunResult>({
          actor,
          action: 'wb30.model.ledger.record',
          cmd: toBaseCmd(cmd),
          payload: {
            botId: cmd.botId,
            runId: cmd.runId,
            requestId: cmd.requestId,
            receiptId: cmd.receiptId,
            conversationId: cmd.conversationId ?? null,
            modelRevisionSnapshot: cmd.modelRevisionSnapshot,
            configuredModelId: cmd.configuredModelId,
            actualExecutionChannel: cmd.actualExecutionChannel,
            actualModelVersion: cmd.actualModelVersion,
            connectionId: cmd.connectionId,
            billingOwner: cmd.billingOwner,
            inputTokens: cmd.inputTokens,
            outputTokens: cmd.outputTokens,
            totalTokens: cmd.totalTokens,
            ...(cmd.cachedInputTokens !== undefined
              ? { cachedInputTokens: cmd.cachedInputTokens }
              : {}),
            costCents: cmd.costCents,
            currency: cmd.currency,
            recordedAt: cmd.recordedAt ?? null,
            runState: cmd.runState ?? 'completed',
          },
          authorize,
          operationStore,
          auditStore,
          outboxStore,
          clock,
          transactionRunner: billingTx,
          auditMetadata: {
            botId: cmd.botId,
            runId: cmd.runId,
            requestId: cmd.requestId,
            receiptId: cmd.receiptId,
            actualExecutionChannel: cmd.actualExecutionChannel,
            actualModelVersion: cmd.actualModelVersion,
            totalTokens: resolveTotalTokens(
              cmd.inputTokens,
              cmd.outputTokens,
              cmd.totalTokens,
            ),
            costCents: cmd.costCents,
            currency: cmd.currency,
          },
          execute: async (tx, parsedCmd) => {
            if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
              return {
                ok: false,
                error: {
                  code: 'REVISION_CONFLICT',
                  httpStatus: 409,
                  message:
                    'Policy epoch is stale; re-verify session before recording usage.',
                  retryable: false,
                },
                resourceId: cmd.requestId,
              };
            }

            const botModel = await store.getBotModel(
              actor.tenantId,
              cmd.botId,
              tx,
            );
            if (
              !botModel ||
              !isBotModelVisibleInSpace(botModel, actor, parsedCmd.space)
            ) {
              return {
                ok: false,
                error: {
                  code: 'NOT_FOUND',
                  httpStatus: 404,
                  message: `Bot "${cmd.botId}" was not found in the requested space.`,
                  retryable: false,
                },
              };
            }

            const existing = await store.getUsageEntryByRequest(
              actor.tenantId,
              cmd.requestId,
              tx,
            );
            const totalTokens = resolveTotalTokens(
              cmd.inputTokens,
              cmd.outputTokens,
              cmd.totalTokens,
            );
            const now = clock.nowIso();

            if (existing !== null) {
              // Immutable identity & snapshot fields MUST match for the same requestId.
              if (
                existing.botId !== cmd.botId ||
                existing.runId !== cmd.runId ||
                existing.actualExecutionChannel !== cmd.actualExecutionChannel ||
                existing.actualModelVersion !== cmd.actualModelVersion ||
                existing.modelRevisionSnapshot !== cmd.modelRevisionSnapshot ||
                !sameWb30Space(existing.space, parsedCmd.space)
              ) {
                return {
                  ok: false,
                  error: {
                    code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                    httpStatus: 409,
                    message: `Usage requestId "${cmd.requestId}" already belongs to another run or immutable model snapshot.`,
                    retryable: false,
                  },
                  resourceId: existing.requestId,
                };
              }

              // Exact same receipt & metering data -> strict idempotent dedupe (0 double-booking).
              if (existing.lastReceiptId === cmd.receiptId) {
                const expectedCachedInputTokens =
                  cmd.cachedInputTokens !== undefined
                    ? cmd.cachedInputTokens
                    : existing.cachedInputTokens;
                const sameMetrics =
                  existing.inputTokens === cmd.inputTokens &&
                  existing.outputTokens === cmd.outputTokens &&
                  existing.totalTokens === totalTokens &&
                  existing.cachedInputTokens === expectedCachedInputTokens &&
                  existing.costCents === cmd.costCents &&
                  existing.currency === cmd.currency;
                if (!sameMetrics) {
                  return {
                    ok: false,
                    error: {
                      code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                      httpStatus: 409,
                      message: `Receipt "${cmd.receiptId}" for request "${cmd.requestId}" conflicts with previously recorded values.`,
                      retryable: false,
                    },
                    resourceId: existing.requestId,
                  };
                }
                const snap =
                  (await store.getRunSnapshot(actor.tenantId, existing.runId, tx)) ??
                  Object.freeze({
                    tenantId: actor.tenantId,
                    runId: existing.runId,
                    requestId: existing.requestId,
                    botId: existing.botId,
                    actorId: existing.actorId,
                    space: existing.space,
                    modelRevisionSnapshot: existing.modelRevisionSnapshot,
                    configuredModelId: existing.configuredModelId,
                    actualExecutionChannel: existing.actualExecutionChannel,
                    actualModelVersion: existing.actualModelVersion,
                    connectionId: existing.connectionId,
                    billingOwner: existing.billingOwner,
                    runState: cmd.runState ?? 'completed',
                    capturedAt: existing.recordedAt,
                    finalizedAt: now,
                  });
                return {
                  ok: true,
                  resourceId: existing.requestId,
                  revision: `ledger-${existing.receiptRevision}`,
                  httpStatus: 200,
                  buildData: (receipt) =>
                    Object.freeze({
                      receipt,
                      entry: toPublicUsageEntry(existing),
                      snapshot: snap,
                      deduplicated: true,
                      corrected: false,
                    }),
                };
              }
            }

            const isVerified = cmd.costCents !== null && cmd.currency !== null;
            const corrected = existing !== null;
            const nextReceiptRev = (existing?.receiptRevision ?? 0) + 1;

            const nextCachedInputTokens =
              cmd.cachedInputTokens !== undefined
                ? cmd.cachedInputTokens
                : existing?.cachedInputTokens;

            const ledgerRecord: StoredUsageLedgerRecord = Object.freeze({
              tenantId: actor.tenantId,
              botId: cmd.botId,
              actorId: existing?.actorId ?? actor.actorId,
              space: existing?.space ?? Object.freeze(structuredClone(parsedCmd.space)),
              requestId: cmd.requestId,
              runId: cmd.runId,
              conversationId:
                cmd.conversationId ?? existing?.conversationId ?? null,
              modelRevisionSnapshot:
                existing?.modelRevisionSnapshot ?? cmd.modelRevisionSnapshot,
              configuredModelId:
                existing?.configuredModelId ?? cmd.configuredModelId,
              actualExecutionChannel:
                existing?.actualExecutionChannel ?? cmd.actualExecutionChannel,
              actualModelVersion:
                existing?.actualModelVersion ?? cmd.actualModelVersion,
              modelVersion:
                existing?.actualModelVersion ?? cmd.actualModelVersion,
              connectionId: existing?.connectionId ?? cmd.connectionId,
              billingOwner: existing?.billingOwner ?? cmd.billingOwner,
              inputTokens: cmd.inputTokens,
              outputTokens: cmd.outputTokens,
              totalTokens,
              tokens: totalTokens,
              ...(nextCachedInputTokens !== undefined
                ? { cachedInputTokens: nextCachedInputTokens }
                : {}),
              costCents: isVerified ? cmd.costCents : null,
              currency: cmd.currency,
              costStatus: isVerified ? 'verified' : 'pending_verification',
              receiptRevision: nextReceiptRev,
              lastReceiptId: cmd.receiptId,
              recordedAt: existing?.recordedAt ?? cmd.recordedAt ?? now,
              updatedAt: now,
            });

            await store.upsertUsageEntry(ledgerRecord, tx);

            const existingSnap = await store.getRunSnapshot(
              actor.tenantId,
              cmd.runId,
              tx,
            );
            const runState = cmd.runState ?? 'completed';
            const snapshot: RunModelSnapshot = existingSnap
              ? Object.freeze({
                  ...existingSnap,
                  runState,
                  finalizedAt:
                    runState === 'active'
                      ? existingSnap.finalizedAt
                      : (existingSnap.finalizedAt ?? now),
                })
              : Object.freeze({
                  tenantId: actor.tenantId,
                  runId: cmd.runId,
                  requestId: cmd.requestId,
                  botId: cmd.botId,
                  actorId: actor.actorId,
                  space: Object.freeze(structuredClone(parsedCmd.space)),
                  modelRevisionSnapshot: cmd.modelRevisionSnapshot,
                  configuredModelId: cmd.configuredModelId,
                  actualExecutionChannel: cmd.actualExecutionChannel,
                  actualModelVersion: cmd.actualModelVersion,
                  connectionId: cmd.connectionId,
                  billingOwner: cmd.billingOwner,
                  runState,
                  capturedAt: ledgerRecord.recordedAt,
                  finalizedAt: runState === 'active' ? null : now,
                });
            await store.saveRunSnapshot(snapshot, tx);

            return {
              ok: true,
              resourceId: ledgerRecord.requestId,
              revision: `ledger-${ledgerRecord.receiptRevision}`,
              httpStatus: corrected ? 200 : 201,
              auditMetadata: {
                requestId: ledgerRecord.requestId,
                runId: ledgerRecord.runId,
                receiptRevision: ledgerRecord.receiptRevision,
                costStatus: ledgerRecord.costStatus,
                totalTokens: ledgerRecord.totalTokens,
                corrected,
              },
              outboxEvents: [
                {
                  eventType: corrected
                    ? 'wb30.usage.ledger.corrected'
                    : 'wb30.usage.ledger.recorded',
                  payload: {
                    requestId: ledgerRecord.requestId,
                    runId: ledgerRecord.runId,
                    botId: ledgerRecord.botId,
                    receiptRevision: ledgerRecord.receiptRevision,
                    costStatus: ledgerRecord.costStatus,
                  },
                },
              ],
              buildData: (receipt) =>
                Object.freeze({
                  receipt,
                  entry: toPublicUsageEntry(ledgerRecord),
                  snapshot,
                  deduplicated: false,
                  corrected,
                }),
            };
          },
        }),
    );
  }

  async function reconcileLateReceipt(
    actor: Wb30ActorContext,
    rawCmd: ReconcileLateReceiptCmd,
  ): Promise<Wb30Result<ReconcileLateReceiptResult>> {
    const parsedRes = parseReconcileLateReceiptCmd(rawCmd);
    if (!parsedRes.ok) return parsedRes;
    const cmd = parsedRes.data;

    const peekResv = await store.getBudgetReservationByRequest(
      actor.tenantId,
      cmd.requestId,
    );
    const peekLedger = await store.getUsageEntryByRequest(
      actor.tenantId,
      cmd.requestId,
    );
    const lockOwner =
      peekResv?.billingOwner ??
      peekLedger?.billingOwner ??
      `req:${cmd.requestId}`;
    const lockCurrency =
      peekResv?.currency ?? peekLedger?.currency ?? cmd.currency ?? 'UNKNOWN';

    return runBillingCommand(
      actor.tenantId,
      lockOwner,
      lockCurrency,
      (billingTx) =>
        executeIdempotentCommand<
          Record<string, unknown>,
          ReconcileLateReceiptResult
        >({
          actor,
          action: 'wb30.model.ledger.reconcile_late_receipt',
          cmd: toBaseCmd(cmd),
          payload: {
            botId: cmd.botId,
            runId: cmd.runId,
            requestId: cmd.requestId,
            receiptId: cmd.receiptId,
            inputTokens: cmd.inputTokens ?? null,
            outputTokens: cmd.outputTokens ?? null,
            totalTokens: cmd.totalTokens ?? null,
            costCents: cmd.costCents,
            currency: cmd.currency,
          },
          authorize,
          operationStore,
          auditStore,
          outboxStore,
          clock,
          transactionRunner: billingTx,
          auditMetadata: {
            botId: cmd.botId,
            runId: cmd.runId,
            requestId: cmd.requestId,
            receiptId: cmd.receiptId,
            costCents: cmd.costCents,
            currency: cmd.currency,
          },
          execute: async (tx, parsedCmd) => {
            if (parsedCmd.expectedPolicyEpoch !== actor.policyEpoch) {
              return {
                ok: false,
                error: {
                  code: 'REVISION_CONFLICT',
                  httpStatus: 409,
                  message:
                    'Policy epoch is stale; re-verify session before reconciling late receipt.',
                  retryable: false,
                },
                resourceId: cmd.requestId,
              };
            }

            const existingLedger = await store.getUsageEntryByRequest(
              actor.tenantId,
              cmd.requestId,
              tx,
            );
            const existingResv = await store.getBudgetReservationByRequest(
              actor.tenantId,
              cmd.requestId,
              tx,
            );

            if (!existingLedger && !existingResv) {
              return {
                ok: false,
                error: {
                  code: 'NOT_FOUND',
                  httpStatus: 404,
                  message: `No usage entry or reservation found for request "${cmd.requestId}".`,
                  retryable: false,
                },
              };
            }

            const anchorBotId = existingLedger?.botId ?? existingResv!.botId;
            const anchorRunId = existingLedger?.runId ?? existingResv!.runId;
            const anchorSpace = existingLedger?.space ?? existingResv!.space;
            const anchorActorId =
              existingLedger?.actorId ?? existingResv!.actorId;

            if (
              anchorBotId !== cmd.botId ||
              anchorRunId !== cmd.runId ||
              !sameWb30Space(anchorSpace, parsedCmd.space)
            ) {
              return {
                ok: false,
                error: {
                  code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                  httpStatus: 409,
                  message: `Late receipt for request "${cmd.requestId}" does not match original botId/runId/space.`,
                  retryable: false,
                },
                resourceId: cmd.requestId,
              };
            }

            if (
              anchorSpace.kind === 'personal' &&
              anchorActorId !== actor.actorId
            ) {
              return {
                ok: false,
                error: {
                  code: 'NOT_FOUND',
                  httpStatus: 404,
                  message: `Request "${cmd.requestId}" was not found.`,
                  retryable: false,
                },
              };
            }

            if (
              existingResv !== null &&
              cmd.currency !== null &&
              cmd.currency !== existingResv.currency
            ) {
              return {
                ok: false,
                error: {
                  code: 'CAPABILITY_UNSUPPORTED',
                  httpStatus: 422,
                  message: `Late receipt currency "${cmd.currency}" does not match reservation currency "${existingResv.currency}".`,
                  retryable: false,
                },
                resourceId: cmd.requestId,
              };
            }

            const nextInputTokens =
              cmd.inputTokens !== undefined
                ? cmd.inputTokens
                : (existingLedger?.inputTokens ?? null);
            const nextOutputTokens =
              cmd.outputTokens !== undefined
                ? cmd.outputTokens
                : (existingLedger?.outputTokens ?? null);
            const nextTotalTokens = resolveTotalTokens(
              nextInputTokens,
              nextOutputTokens,
              cmd.totalTokens !== undefined
                ? cmd.totalTokens
                : existingLedger?.totalTokens,
            );

            // Idempotent replay check when the same late receiptId arrives again under a new operationId.
            if (
              existingLedger !== null &&
              existingLedger.lastReceiptId === cmd.receiptId
            ) {
              const identical =
                existingLedger.costCents === cmd.costCents &&
                existingLedger.currency === cmd.currency &&
                existingLedger.inputTokens === nextInputTokens &&
                existingLedger.outputTokens === nextOutputTokens &&
                existingLedger.totalTokens === nextTotalTokens;
              if (!identical) {
                return {
                  ok: false,
                  error: {
                    code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                    httpStatus: 409,
                    message: `Late receipt "${cmd.receiptId}" for request "${cmd.requestId}" conflicts with already applied receipt.`,
                    retryable: false,
                  },
                  resourceId: cmd.requestId,
                };
              }

              let ownerBudget: BillingOwnerBudgetSummary | null = null;
              if (existingResv) {
                const poolLimit = await store.getOwnerBudgetLimit(
                  actor.tenantId,
                  existingResv.billingOwner,
                  existingResv.currency,
                  tx,
                );
                const list = await store.listBudgetReservationsByOwner(
                  actor.tenantId,
                  existingResv.billingOwner,
                  existingResv.currency,
                  tx,
                );
                ownerBudget = computeBillingOwnerSummary({
                  tenantId: actor.tenantId,
                  billingOwner: existingResv.billingOwner,
                  currency: existingResv.currency,
                  limitCents: minNonNull(poolLimit, existingResv.budgetLimitCents),
                  reservations: list,
                });
              }

              return {
                ok: true,
                resourceId: existingLedger.requestId,
                revision: `ledger-${existingLedger.receiptRevision}`,
                httpStatus: 200,
                buildData: (receipt) =>
                  Object.freeze({
                    receipt,
                    entry: toPublicUsageEntry(existingLedger),
                    reservation: existingResv,
                    ownerBudget,
                    corrected: false,
                    deduplicated: true,
                  }),
              };
            }

            const now = clock.nowIso();
            const isVerified = cmd.costCents !== null && cmd.currency !== null;

            // Update the SINGLE ledger row in-place; immutable execution snapshot NEVER mutates.
            const updatedLedger: StoredUsageLedgerRecord = Object.freeze({
              tenantId: actor.tenantId,
              botId: anchorBotId,
              actorId: anchorActorId,
              space: anchorSpace,
              requestId: cmd.requestId,
              runId: anchorRunId,
              conversationId: existingLedger?.conversationId ?? null,
              modelRevisionSnapshot:
                existingLedger?.modelRevisionSnapshot ??
                existingResv!.modelRevisionSnapshot,
              configuredModelId:
                existingLedger?.configuredModelId ??
                existingResv!.configuredModelId,
              actualExecutionChannel:
                existingLedger?.actualExecutionChannel ??
                existingResv!.actualExecutionChannel,
              actualModelVersion:
                existingLedger?.actualModelVersion ??
                existingResv!.actualModelVersion,
              modelVersion:
                existingLedger?.actualModelVersion ??
                existingResv!.actualModelVersion,
              connectionId:
                existingLedger?.connectionId ?? existingResv!.connectionId,
              billingOwner:
                existingLedger?.billingOwner ?? existingResv!.billingOwner,
              inputTokens: nextInputTokens,
              outputTokens: nextOutputTokens,
              totalTokens: nextTotalTokens,
              tokens: nextTotalTokens,
              ...(existingLedger?.cachedInputTokens !== undefined
                ? { cachedInputTokens: existingLedger.cachedInputTokens }
                : {}),
              costCents: isVerified ? cmd.costCents : null,
              currency: cmd.currency,
              costStatus: isVerified ? 'verified' : 'pending_verification',
              receiptRevision: (existingLedger?.receiptRevision ?? 0) + 1,
              lastReceiptId: cmd.receiptId,
              recordedAt: existingLedger?.recordedAt ?? existingResv!.createdAt,
              updatedAt: now,
            });
            await store.upsertUsageEntry(updatedLedger, tx);

            let updatedResv: BudgetReservationRecord | null = existingResv;
            let ownerBudget: BillingOwnerBudgetSummary | null = null;
            if (existingResv !== null) {
              let nextResv: BudgetReservationRecord = existingResv;
              if (isVerified) {
                nextResv = Object.freeze({
                  ...existingResv,
                  state: 'settled',
                  settledCents: cmd.costCents,
                  settlementReceiptId: cmd.receiptId,
                  settlementRevision: existingResv.settlementRevision + 1,
                  settledAt: existingResv.settledAt ?? now,
                  updatedAt: now,
                });
                await store.saveBudgetReservation(nextResv, tx);
              } else if (existingResv.state === 'settled') {
                // Keep reservation conservatively held if verified cost is reverted to pending verification.
                nextResv = Object.freeze({
                  ...existingResv,
                  state: 'reserved',
                  settledCents: null,
                  settlementReceiptId: cmd.receiptId,
                  settlementRevision: existingResv.settlementRevision + 1,
                  updatedAt: now,
                });
                await store.saveBudgetReservation(nextResv, tx);
              }
              updatedResv = nextResv;
              const poolLimit = await store.getOwnerBudgetLimit(
                actor.tenantId,
                nextResv.billingOwner,
                nextResv.currency,
                tx,
              );
              const list = await store.listBudgetReservationsByOwner(
                actor.tenantId,
                nextResv.billingOwner,
                nextResv.currency,
                tx,
              );
              ownerBudget = computeBillingOwnerSummary({
                tenantId: actor.tenantId,
                billingOwner: nextResv.billingOwner,
                currency: nextResv.currency,
                limitCents: minNonNull(poolLimit, nextResv.budgetLimitCents),
                reservations: list,
              });
            }

            return {
              ok: true,
              resourceId: updatedLedger.requestId,
              revision: `ledger-${updatedLedger.receiptRevision}`,
              httpStatus: 200,
              auditMetadata: {
                requestId: updatedLedger.requestId,
                runId: updatedLedger.runId,
                receiptId: cmd.receiptId,
                receiptRevision: updatedLedger.receiptRevision,
                costCents: updatedLedger.costCents,
                currency: updatedLedger.currency,
                costStatus: updatedLedger.costStatus,
              },
              outboxEvents: [
                {
                  eventType: 'wb30.usage.late_receipt.reconciled',
                  payload: {
                    requestId: updatedLedger.requestId,
                    runId: updatedLedger.runId,
                    receiptId: cmd.receiptId,
                    receiptRevision: updatedLedger.receiptRevision,
                    costCents: updatedLedger.costCents,
                    currency: updatedLedger.currency,
                  },
                },
              ],
              buildData: (receipt) =>
                Object.freeze({
                  receipt,
                  entry: toPublicUsageEntry(updatedLedger),
                  reservation: updatedResv,
                  ownerBudget,
                  corrected: true,
                  deduplicated: false,
                }),
            };
          },
        }),
    );
  }

  async function getRunModelSnapshot(
    actor: Wb30ActorContext,
    input: Readonly<{ runId: string }>,
  ): Promise<Wb30Result<RunModelSnapshot>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    if (!isValidWb30Identifier(input.runId)) {
      return wb30Err('VALIDATION_ERROR', 'runId must be a valid identifier.');
    }

    const snap = await store.getRunSnapshot(actor.tenantId, input.runId);
    if (!snap) {
      return wb30Err('NOT_FOUND', `Run snapshot "${input.runId}" was not found.`);
    }

    if (snap.space.kind === 'personal' && snap.actorId !== actor.actorId) {
      return wb30Err('NOT_FOUND', `Run snapshot "${input.runId}" was not found.`);
    }

    const spaceAuth = await authorize(actor, snap.space);
    if (!spaceAuth.ok) {
      return wb30Err('NOT_FOUND', `Run snapshot "${input.runId}" was not found.`);
    }

    return wb30Ok(snap, 200);
  }

  async function getBillingOwnerBudgetSummary(
    actor: Wb30ActorContext,
    input: Readonly<{
      billingOwner: string;
      currency: string;
      space: Wb30Space;
    }>,
  ): Promise<Wb30Result<BillingOwnerBudgetSummary>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const spaceRes = parseSpace(input.space);
    if (!spaceRes.ok) return spaceRes;
    const spaceAuth = await authorize(actor, spaceRes.data);
    if (!spaceAuth.ok) return spaceAuth;

    if (!isValidWb30Identifier(input.billingOwner)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'billingOwner must be a valid identifier.',
      );
    }
    if (!isValidCurrencyCode(input.currency)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'currency must be an uppercase 3-8 character currency code.',
      );
    }

    const limitCents = await store.getOwnerBudgetLimit(
      actor.tenantId,
      input.billingOwner,
      input.currency,
    );
    const reservations = await store.listBudgetReservationsByOwner(
      actor.tenantId,
      input.billingOwner,
      input.currency,
    );

    return wb30Ok(
      computeBillingOwnerSummary({
        tenantId: actor.tenantId,
        billingOwner: input.billingOwner,
        currency: input.currency,
        limitCents,
        reservations,
      }),
      200,
    );
  }

  ports.bindThreadBudget?.({
    peekExecutionBinding,
    reserveBudget: (actor, cmd) => reserveBudget(actor, cmd, executeInThread),
    settleBudget: (actor, cmd) => settleBudget(actor, cmd, executeInThread),
    recordUsageFromRun: (actor, cmd) => recordUsageFromRun(actor, cmd, executeInThread),
  });
  const budgetAndLedgerPort = Object.freeze<ModelBudgetAndLedgerPort>({
    reserveBudget: (actor, cmd) => reserveBudget(actor, cmd),
    settleBudget: (actor, cmd) => settleBudget(actor, cmd),
    releaseBudget,
    recordUsageFromRun: (actor, cmd) => recordUsageFromRun(actor, cmd),
    reconcileLateReceipt,
    getRunModelSnapshot,
    getBillingOwnerBudgetSummary,
  });

  return Object.freeze({
    budgetAndLedgerPort,
    store,
    peekExecutionBinding,
    systemReleaseReservationForRun,
    convergeStrandedRunReservationsSync,
    getBotModel,
    patchBotModel,
    getBotUsage,
    ...budgetAndLedgerPort,
  });
}

const ALLOWED_POLICY_LIST = Object.freeze(['ask', 'stop', 'fail_closed'] as const);
