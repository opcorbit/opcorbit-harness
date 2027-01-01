/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified OOH-WB1230-BE-IB Backend Facade, Cross-Slice Port Assembly & Persistent Snapshot Runtime.
 *
 * Assembles Wave A + Wave B slices strictly in acyclic order without circular imports:
 *   A4 (`BotPolicyPort`) -> A1 (`ThreadService` / `ThreadReadPort`)
 *     -> A3 (`EvidenceService` / `ContextManifestPort`) -> A2 (`HomeService`)
 *     -> B1 (`RoleService` / `BotRoleSnapshotReadPort`)
 *     -> B2 (`AccessService` / `evaluateEffectiveToolAccess`)
 *     -> B3 (`ModelService` / `ModelBudgetAndLedgerPort`)
 *     -> B4 (`KnowledgeService` / `KnowledgeRefPort`)
 *
 * Registers all 8 domain route sets + `GET /api/plane1/ip01/wb30/operations/:id`
 * (47 collision-free routes total) onto a single `Wb30RouterRegistry`, with optional
 * atomic write-to-disk snapshot persistence (`stateFile`) for full process-restart readback.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import {
  WB30_FORBIDDEN_KEYS,
  WB30_ROUTE_PREFIX,
  createInMemoryWb30CoreHost,
  lookupOperation,
  sha256Hex,
  wb30Err,
  wb30Ok,
  type AuditPort,
  type BotPolicyPort,
  type ClockPort,
  type ContextManifestPort,
  type InMemoryWb30CoreHost,
  type KnowledgeRefPort,
  type ThreadReadPort,
  type TransactionRunnerPort,
  type Wb30ActorContext,
  type Wb30AuthorizeFn,
  type Wb30HttpMethod,
  type Wb30OperationRecord,
  type Wb30Result,
  type Wb30RouteMatch,
  type Wb30RouteSpec,
  type Wb30RouterRegistry,
  type Wb30Space,
  type Wb30TransactionContext,
} from './core/index.ts';
import {
  InMemoryDirectoryStore,
  createDirectoryService,
  registerDirectoryRoutes,
  type DirectoryService,
  type DirectoryServicePorts,
} from './directory/index.ts';
import {
  createThreadService,
  registerThreadRoutes,
  type ThreadBotRoleSnapshotPort,
  type ThreadModelBudgetPort,
  type ThreadToolAccessPort,
  type Wb30ThreadService,
  type Wb30ThreadSnapshot,
} from './thread/index.ts';
import type { Wb30LiveExecutorPort } from './thread/service.ts';
import {
  createEvidenceService,
  registerEvidenceRoutes,
  type EvidenceService,
  type ProjectAccessPort,
  type WorkItemCreatorPort,
} from './evidence/index.ts';
import {
  InMemoryHomeStore,
  createHomeService,
  registerHomeRoutes,
  type HomeService,
} from './home/index.ts';
import {
  InMemoryRoleStore,
  createRoleService,
  registerRoleRoutes,
  type BotRoleSnapshotReadPort,
  type RoleService,
} from './role/index.ts';
import {
  InMemoryAccessStore,
  createAccessService,
  registerAccessRoutes,
  type AccessService,
} from './access/index.ts';
import {
  InMemoryModelStore,
  createModelService,
  registerModelRoutes,
  sameWb30Space,
  type ModelBudgetAndLedgerPort,
  type ModelConnectionDescriptor,
  type ModelService,
  type ModelServicePorts,
} from './model/index.ts';
import {
  InMemoryKnowledgeStore,
  createKnowledgeService,
  registerKnowledgeRoutes,
  type KnowledgeService,
  type KnowledgeSourceReadPort,
} from './knowledge/index.ts';

export const WB30_ASSEMBLY_ORDER = Object.freeze([
  'directory',
  'thread',
  'evidence',
  'home',
  'role',
  'access',
  'model',
  'knowledge',
] as const);

export const WB30_OPERATIONS_ROUTE = `${WB30_ROUTE_PREFIX}/operations/:id` as const;

const ALLOWED_HTTP_METHODS: ReadonlySet<string> = new Set<Wb30HttpMethod>([
  'GET',
  'POST',
  'PATCH',
  'PUT',
  'DELETE',
]);

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set<string>(WB30_FORBIDDEN_KEYS);

const DEFAULT_ESTIMATED_RUN_COST_CENTS = 10;
const UNASSIGNED_BOT_CONNECTION_ID = 'conn-unassigned';

export interface Wb30RunCostEstimateInput {
  readonly botId: string;
  readonly space: Wb30Space;
  readonly budgetCents: number | null;
  readonly currency: string;
  readonly billingOwner: string;
}

export interface Wb30RuntimeOptions {
  readonly host?: InMemoryWb30CoreHost;
  readonly clock?: ClockPort;
  readonly initialIso?: string;
  readonly timezone?: string;
  readonly snapshot?: string;
  /**
   * Optional atomic JSON snapshot file path for persistent process-restart readback.
   * When omitted, runtime operates strictly in memory with zero filesystem side effects.
   */
  readonly stateFile?: string;
  readonly authorize?: Wb30AuthorizeFn;
  readonly knowledgeRefPort?: KnowledgeRefPort;
  readonly projectAccessPort?: ProjectAccessPort;
  readonly workItemCreator?: WorkItemCreatorPort;
  readonly attachmentTransferAllowed?: boolean;
  readonly seedDefaultTemplates?: boolean;
  readonly onRevokeBotDelegations?: DirectoryServicePorts['onRevokeBotDelegations'];
  readonly verifyResumeAuthorization?: DirectoryServicePorts['verifyResumeAuthorization'];
  readonly beforeBudgetReserveCommit?: ModelServicePorts['beforeBudgetReserveCommit'];
  /** Optional default per-run estimated budget reservation in minor units (default: 10). */
  readonly defaultEstimatedRunCostCents?: number;
  readonly estimateRunCostCents?: (input: Wb30RunCostEstimateInput) => number;
  readonly liveExecutor?: Wb30LiveExecutorPort;
}

export interface Wb30DispatchRequest {
  readonly method: string;
  readonly pathname: string;
  readonly query?: Readonly<Record<string, string>> | URLSearchParams;
  readonly body?: unknown;
  /** Always derived from server-verified session auth; NEVER trusted from request body. */
  readonly actor: Wb30ActorContext;
  readonly signal?: AbortSignal;
}

export interface Wb30Runtime {
  readonly assemblyOrder: typeof WB30_ASSEMBLY_ORDER;
  readonly host: InMemoryWb30CoreHost;
  readonly router: Wb30RouterRegistry;
  readonly stateFile: string | null;
  readonly restoredFromSnapshot: boolean;
  readonly directoryStore: InMemoryDirectoryStore;
  readonly homeStore: InMemoryHomeStore;
  readonly roleStore: InMemoryRoleStore;
  readonly accessStore: InMemoryAccessStore;
  readonly modelStore: InMemoryModelStore;
  readonly knowledgeStore: InMemoryKnowledgeStore;
  /** Wave A4: Directory & BotPolicyPort */
  readonly directory: DirectoryService;
  readonly botPolicyPort: BotPolicyPort;
  /** Wave A1: Thread & ThreadReadPort */
  readonly thread: Wb30ThreadService;
  readonly threadReadPort: ThreadReadPort;
  /** Wave A3: Evidence & ContextManifestPort */
  readonly evidence: EvidenceService;
  readonly contextManifestPort: ContextManifestPort;
  /** Wave A2: Home & 409 Decision Reconciliation */
  readonly home: HomeService;
  /** Wave B1: Role & BotRoleSnapshotReadPort */
  readonly role: RoleService;
  readonly roleSnapshotPort: BotRoleSnapshotReadPort;
  /** Wave B2: Access & Real-Time Intersection Evaluator */
  readonly access: AccessService;
  /** Wave B3: Model, Atomic Budget Reservation & Unique Usage Ledger */
  readonly model: ModelService;
  readonly modelBudgetAndLedgerPort: ModelBudgetAndLedgerPort;
  /** Wave B4: Knowledge & Confirmed KnowledgeRefPort */
  readonly knowledge: KnowledgeService;
  readonly knowledgeRefPort: KnowledgeRefPort;

  matchRoute(method: string, pathname: string): Wb30RouteMatch | null;
  listRoutes(): readonly Wb30RouteSpec<unknown>[];
  dispatch(request: Wb30DispatchRequest): Promise<Wb30Result<unknown>>;
  lookupOperation(
    actor: Wb30ActorContext,
    operationId: string,
  ): Promise<Wb30Result<Wb30OperationRecord>>;
  serializeSnapshot(): string;
  flushSnapshot(): void;
}

function normalizeQueryMap(
  input?: Readonly<Record<string, string>> | URLSearchParams,
): Wb30Result<Readonly<Record<string, string>>> {
  const safe: Record<string, string> = {};
  if (!input) {
    return wb30Ok(Object.freeze(safe));
  }
  if (input instanceof URLSearchParams) {
    for (const [key, value] of input.entries()) {
      if (FORBIDDEN_KEY_SET.has(key)) {
        return wb30Err(
          'VALIDATION_ERROR',
          `Query parameter "${key}" is forbidden.`,
        );
      }
      safe[key] = value;
    }
    return wb30Ok(Object.freeze(safe));
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(input, key)) continue;
    if (FORBIDDEN_KEY_SET.has(key)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `Query parameter "${key}" is forbidden.`,
      );
    }
    const val = input[key];
    if (typeof val === 'string') {
      safe[key] = val;
    }
  }
  return wb30Ok(Object.freeze(safe));
}

function atomicWriteUtf8File(filePath: string, content: string, seq: number): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${seq}`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

/**
 * Instantiates the complete Wave A1-A4 + Wave B1-B4 WB30 runtime strictly in acyclic order:
 *   A4 (Directory) -> A1 (Thread) -> A3 (Evidence) -> A2 (Home)
 *     -> B1 (Role) -> B2 (Access) -> B3 (Model) -> B4 (Knowledge)
 * and registers all 47 collision-free routes onto a single `Wb30RouterRegistry`.
 */
export function createWb30Runtime(options?: Wb30RuntimeOptions): Wb30Runtime {
  const stateFile = options?.stateFile ? path.resolve(options.stateFile) : null;
  let initialSnapshot = options?.snapshot;
  if (initialSnapshot === undefined && stateFile && fs.existsSync(stateFile)) {
    initialSnapshot = fs.readFileSync(stateFile, 'utf8');
  }
  const restoredFromSnapshot = Boolean(initialSnapshot);

  const host =
    options?.host ??
    createInMemoryWb30CoreHost({
      clock: options?.clock,
      initialIso: options?.initialIso,
      timezone: options?.timezone,
      snapshot: initialSnapshot,
    });
  const authorize: Wb30AuthorizeFn = options?.authorize ?? host.authorizeActor;

  let writeSeq = 0;
  let persistenceArmed = false;

  function flushSnapshot(): void {
    if (!stateFile) {
      return;
    }
    writeSeq += 1;
    atomicWriteUtf8File(stateFile, host.serializeSnapshot(), writeSeq);
  }

  // Re-entrant transaction runner via AsyncLocalStorage (PR58-C-01/C-02):
  // - Separate concurrent requests serialize strictly via `host.transactionRunner`.
  // - Cross-slice calls on the same async call chain join the active outer tx atomically
  //   with zero deadlock and shared rollback.
  // - Outermost commit flushes `stateFile` INSIDE `host.transactionRunner` while holding
  //   `txQueue` so ENOSPC/rename failure rolls back all slices + operations atomically and
  //   zero uncommitted/intermediate snapshots can ever be published.
  const activeTxStorage = new AsyncLocalStorage<Wb30TransactionContext>();
  const requestSignalStorage = new AsyncLocalStorage<AbortSignal | undefined>();
  const rawHostTxRunner = host.transactionRunner;
  const reentrantTransactionRunner: TransactionRunnerPort = {
    async runInTransaction<T>(fn: (tx: Wb30TransactionContext) => Promise<T>): Promise<T> {
      const existing = activeTxStorage.getStore();
      if (existing) {
        return fn(existing);
      }
      return rawHostTxRunner.runInTransaction(async (tx) => {
        const outcome = await activeTxStorage.run(tx, () => fn(tx));
        if (persistenceArmed && stateFile) {
          flushSnapshot();
        }
        return outcome;
      });
    },
  };
  // Proxy exposed host.transactionRunner through reentrantTransactionRunner so callers
  // using runtime.host.transactionRunner share activeTxStorage without txQueue self-deadlock.
  const exposedHost: InMemoryWb30CoreHost = Object.freeze({
    ...host,
    transactionRunner: reentrantTransactionRunner,
  });

  // Serialize out-of-transaction denial audits through the same outermost tx boundary so
  // concurrent reads/rejections can never flush another request's uncommitted pending state.
  const rawSerializedAuditStore: AuditPort = {
    async append(record, tx) {
      if (tx !== undefined || activeTxStorage.getStore() !== undefined) {
        await host.auditStore.append(record, tx);
        return;
      }
      await reentrantTransactionRunner.runInTransaction((innerTx) =>
        host.auditStore.append(record, innerTx),
      );
    },
    listByTenant: (tenantId, filter) => host.auditStore.listByTenant(tenantId, filter),
  };
  const serializedAuditStore: AuditPort = Object.freeze(rawSerializedAuditStore);

  // 1. Wave A4 · DIRECTORY (`BotPolicyPort`)
  const directoryStore = new InMemoryDirectoryStore({
    seedDefaultTemplates: options?.seedDefaultTemplates ?? true,
    clock: host.clock,
  });
  const restoredDirectory = host.getRestoredSliceSnapshot(directoryStore.name);
  if (restoredDirectory !== undefined) {
    directoryStore.restoreSnapshot(restoredDirectory);
  }
  host.registerTransactionalSlice(directoryStore);

  const directory = createDirectoryService({
    authorize,
    operationStore: host.operationStore,
    auditStore: serializedAuditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    store: directoryStore,
    onRevokeBotDelegations: options?.onRevokeBotDelegations,
    verifyResumeAuthorization: options?.verifyResumeAuthorization,
  });

  // Late-bound cross-slice delegates (strictly call-time so assembly stays acyclic).
  let evidenceRef: EvidenceService | null = null;
  let roleRef: RoleService | null = null;
  let accessRef: AccessService | null = null;
  let modelRef: ModelService | null = null;
  let knowledgeRef: KnowledgeService | null = null;

  const accessStore = new InMemoryAccessStore({ clock: host.clock });
  const restoredAccess = host.getRestoredSliceSnapshot(accessStore.name);
  if (restoredAccess !== undefined) {
    accessStore.restoreSnapshot(restoredAccess);
  }
  host.registerTransactionalSlice(accessStore);

  const modelStore = new InMemoryModelStore({ clock: host.clock });
  const restoredModel = host.getRestoredSliceSnapshot(modelStore.name);
  if (restoredModel !== undefined) {
    modelStore.restoreSnapshot(restoredModel);
  }
  host.registerTransactionalSlice(modelStore);

  const roleStore = new InMemoryRoleStore({ clock: host.clock });
  const restoredRole = host.getRestoredSliceSnapshot(roleStore.name);
  if (restoredRole !== undefined) {
    roleStore.restoreSnapshot(restoredRole);
  }
  host.registerTransactionalSlice(roleStore);

  const knowledgeStore = new InMemoryKnowledgeStore({ clock: host.clock });
  const restoredKnowledge = host.getRestoredSliceSnapshot(knowledgeStore.name);
  if (restoredKnowledge !== undefined) {
    knowledgeStore.restoreSnapshot(restoredKnowledge);
  }
  host.registerTransactionalSlice(knowledgeStore);

  const contextManifestDelegate: ContextManifestPort = Object.freeze<ContextManifestPort>({
    async resolveContextManifest(actor, input) {
      if (!evidenceRef) {
        return wb30Err(
          'NOT_FOUND',
          'Evidence context manifest port is not initialized.',
        );
      }
      return evidenceRef.resolveContextManifest(actor, input);
    },
  });

  const roleSnapshotDelegate: ThreadBotRoleSnapshotPort =
    Object.freeze<ThreadBotRoleSnapshotPort>({
      async getCurrentRoleSnapshot(actor, input) {
        if (!roleRef) {
          return wb30Err('NOT_FOUND', 'Role snapshot port is not initialized.');
        }
        return roleRef.roleSnapshotPort.getCurrentRoleSnapshot(actor, input);
      },
    });

  const threadToolAccessDelegate: ThreadToolAccessPort =
    Object.freeze<ThreadToolAccessPort>({
      async evaluateToolAccess(ctx, botId, toolId) {
        if (!accessRef) {
          return wb30Ok(undefined);
        }
        const existingAccess = await accessStore.getBotAccess(ctx.actor.tenantId, botId);
        const existingDirBot = await directoryStore.getBot(ctx.actor.tenantId, botId);
        const hasPolicy =
          existingAccess !== null ||
          existingDirBot === null ||
          (await accessStore.getSubjectPolicy(ctx.actor.tenantId, ctx.actor.actorId, ctx.space)) !== null ||
          (await accessStore.getProjectPolicy(ctx.actor.tenantId, ctx.space)) !== null;
        if (!hasPolicy) {
          return wb30Ok(undefined);
        }
        return accessRef.evaluateEffectiveToolAccess(ctx, botId, toolId);
      },
    });

  const defaultEstimatedCost =
    options?.defaultEstimatedRunCostCents ?? DEFAULT_ESTIMATED_RUN_COST_CENTS;

  const threadModelBudgetDelegate: ThreadModelBudgetPort =
    Object.freeze<ThreadModelBudgetPort>({
      async peekExecutionBinding(actor, input) {
        const existingModel = await modelStore.getBotModel(actor.tenantId, input.botId);
        if (
          !existingModel ||
          !existingModel.allowedSpaces.some((s) => sameWb30Space(s, input.space)) ||
          (input.space.kind === 'personal' && existingModel.ownerActorId !== actor.actorId)
        ) return null;
        const conn = await modelStore.getConnection(actor.tenantId, existingModel.connectionId);
        const connectionAvailable =
          conn !== null &&
          conn.status === 'available' &&
          isConnectionAllowedInSpace(conn, input.space) &&
          conn.supportedModelIds.includes(existingModel.defaultModelId) &&
          conn.allowedBillingOwners.includes(existingModel.billingOwner) &&
          conn.supportedCurrencies.includes(existingModel.currency);
        return Object.freeze({
          connectionId: existingModel.connectionId,
          executionChannel: conn?.executionChannel ?? 'offline-stub',
          configuredModelId: existingModel.defaultModelId,
          modelRevision: existingModel.modelRevision,
          connectionAvailable,
        });
      },

      async reserveForRun(actor, input) {
      if (!modelRef) {
        return wb30Ok(null);
      }
      const existingModel = await modelStore.getBotModel(actor.tenantId, input.botId);
      if (!existingModel) {
        // Gracefully skip budget reservation only when bot has no model partition record
        // (preserves standalone Wave A tests that seed directoryStore only).
        return wb30Ok(null);
      }
      const connection = await modelStore.getConnection(
        actor.tenantId,
        existingModel.connectionId,
      );
      const isByosRun =
        input.actualExecutionChannel === 'byos_internal_self_use' ||
        connection?.executionChannel === 'byos_internal_self_use';
      const estimatedCostCents = options?.estimateRunCostCents
        ? options.estimateRunCostCents({
            botId: existingModel.botId,
            space: input.space,
            budgetCents: existingModel.budgetCents,
            currency: existingModel.currency,
            billingOwner: existingModel.billingOwner,
          })
        : isByosRun
          ? 0
          : defaultEstimatedCost;

      const reserveOpId = `op_rsv_${sha256Hex(`${input.operationId}:${input.requestId}`).slice(0, 24)}`;
      const reserveRes = await modelRef.reserveBudget(actor, {
        operationId: reserveOpId,
        space: input.space,
        expectedRevision: input.modelRevision,
        expectedPolicyEpoch: input.expectedPolicyEpoch,
        botId: input.botId,
        runId: input.runId,
        requestId: input.requestId,
        estimatedCostCents,
        currency: existingModel.currency,
        actualExecutionChannel: input.actualExecutionChannel,
        actualModelVersion: input.actualModelVersion,
        billingOwner: existingModel.billingOwner,
        conversationId: input.conversationId,
      });
      if (!reserveRes.ok) {
        return reserveRes;
      }
      const pinnedConn = await modelStore.getConnection(actor.tenantId, reserveRes.data.snapshot.connectionId);
      return wb30Ok(
        Object.freeze({
          modelRevisionSnapshot: reserveRes.data.snapshot.modelRevisionSnapshot,
          configuredModelId: reserveRes.data.snapshot.configuredModelId,
          connectionId: reserveRes.data.snapshot.connectionId,
          billingOwner: reserveRes.data.snapshot.billingOwner,
          currency: reserveRes.data.reservation.currency,
          executionChannel: pinnedConn?.executionChannel ?? reserveRes.data.snapshot.actualExecutionChannel,
        }),
      );
    },

    async recordInitialUsage(actor, input) {
      if (!modelRef) return wb30Ok(undefined);
      const usageOpId = `op_usg_${sha256Hex(`${input.operationId}:${input.requestId}`).slice(0, 24)}`;
      const res = await modelRef.recordUsageFromRun(actor, {
        operationId: usageOpId,
        space: input.space,
        expectedRevision: null,
        expectedPolicyEpoch: input.expectedPolicyEpoch,
        botId: input.botId,
        runId: input.runId,
        requestId: input.requestId,
        receiptId: `init_${input.requestId}`,
        conversationId: input.conversationId,
        modelRevisionSnapshot: input.modelRevisionSnapshot,
        configuredModelId: input.configuredModelId,
        actualExecutionChannel: input.actualExecutionChannel,
        actualModelVersion: input.actualModelVersion,
        connectionId: input.connectionId,
        billingOwner: input.billingOwner,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        costCents: null,
        currency: null,
        runState: 'active',
      });
      return res.ok ? wb30Ok(undefined) : res;
    },

    async settleOnTerminal(actor, input, liveMeta) {
      if (!modelRef) return wb30Ok(undefined);
      const confirmed = input.usage.state === 'confirmed' ? input.usage : null;
      const hasLiveMeta =
        liveMeta !== undefined &&
        (liveMeta.actualModelVersion !== undefined ||
          liveMeta.cachedInputTokens !== undefined ||
          liveMeta.rawTokens !== undefined);
      if (!confirmed && !hasLiveMeta) return wb30Ok(undefined);
      const existingResv = await modelStore.getBudgetReservationByRequest(actor.tenantId, input.requestId);
      if (!existingResv || existingResv.state === 'released') return wb30Ok(undefined);
      const receiptId =
        confirmed?.receiptId ??
        liveMeta?.settlementReceiptId ??
        `rcpt_stl_${sha256Hex(`${input.operationId}:${input.requestId}`).slice(0, 20)}`;
      const settleOpId = `op_stl_${sha256Hex(`${input.operationId}:${input.requestId}:${receiptId}`).slice(0, 24)}`;
      const res = await modelRef.settleBudget(actor, {
        operationId: settleOpId, space: input.space, expectedRevision: null,
        expectedPolicyEpoch: input.expectedPolicyEpoch, botId: input.botId,
        runId: input.runId, requestId: input.requestId, settlementReceiptId: receiptId,
        inputTokens: confirmed ? confirmed.inputTokens : (liveMeta?.rawTokens?.inputTokens ?? null),
        outputTokens: confirmed ? confirmed.outputTokens : (liveMeta?.rawTokens?.outputTokens ?? null),
        totalTokens: confirmed ? confirmed.totalTokens : (liveMeta?.rawTokens?.totalTokens ?? null),
        ...(liveMeta?.cachedInputTokens !== undefined ? { cachedInputTokens: liveMeta.cachedInputTokens } : {}),
        ...(liveMeta?.actualModelVersion !== undefined ? { actualModelVersion: liveMeta.actualModelVersion } : {}),
        actualCostCents: confirmed ? confirmed.costCents : null,
        currency: confirmed ? confirmed.currency : null,
        conversationId: input.conversationId, runState: input.runState,
      });
      return res.ok ? wb30Ok(undefined) : res;
    },

    async releaseOnFailure(actor, input) {
      if (!modelRef) return wb30Ok(undefined);
      const existingResv = await modelStore.getBudgetReservationByRequest(actor.tenantId, input.requestId);
      if (!existingResv || existingResv.state === 'released' || existingResv.state === 'settled') {
        if (existingResv) {
          await modelRef.systemReleaseReservationForRun({
            tenantId: actor.tenantId, botId: input.botId, runId: input.runId,
            requestId: input.requestId, reason: input.reason,
            runState: input.runState ?? 'failed', auditActor: actor,
          });
        }
        return wb30Ok(undefined);
      }
      if (input.systemScoped) {
        return modelRef.systemReleaseReservationForRun({
          tenantId: actor.tenantId, botId: input.botId, runId: input.runId,
          requestId: input.requestId, reason: input.reason,
          runState: input.runState ?? 'failed', auditActor: actor,
        });
      }
      const res = await modelRef.releaseBudget(actor, {
        operationId: `op_rel_${sha256Hex(`${input.operationId ?? input.runId}:${input.requestId}:${input.reason}`).slice(0, 24)}`,
        space: input.space ?? existingResv.space, expectedRevision: null,
        expectedPolicyEpoch: input.expectedPolicyEpoch ?? actor.policyEpoch,
        botId: input.botId, runId: input.runId, requestId: input.requestId, reason: input.reason,
        ...(input.runState !== undefined ? { runState: input.runState } : {}),
      });
      if (res.ok) return wb30Ok(undefined);
      // PR58-C-08 & Bugbot #5114776324: If the interactive actor lost authorization or epoch
      // mid-run, fall back strictly to server-scoped release for THIS original reservation.
      if (
        res.error.code === 'ACTOR_REVOKED' ||
        res.error.code === 'FORBIDDEN' ||
        res.error.code === 'UNAUTHENTICATED' ||
        res.error.code === 'READ_ONLY_ROLE' ||
        res.error.code === 'REVISION_CONFLICT'
      ) {
        return modelRef.systemReleaseReservationForRun({
          tenantId: actor.tenantId, botId: input.botId, runId: input.runId,
          requestId: input.requestId, reason: input.reason,
          runState: input.runState ?? 'failed', auditActor: actor,
        });
      }
      return res;
    },
  });

  // 2. Wave A1 · THREAD (`ThreadService` & `ThreadReadPort`)
  const restoredThread = host.getRestoredSliceSnapshot('wb30-thread') as
    | Wb30ThreadSnapshot
    | undefined;
  const hadStrandedLiveRuns = Boolean(
    restoredThread?.runs?.some(
      (r) =>
        r.actualExecutionChannel === 'byos_internal_self_use' &&
        (r.state === 'running' ||
          r.state === 'stopping' ||
          ((r.state === 'failed' || r.state === 'stopped' || r.state === 'stop_failed') &&
            r.usage.state === 'pending')),
    ),
  );
  const thread = createThreadService({
    authorize,
    operationStore: host.operationStore,
    auditStore: serializedAuditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    botPolicy: directory.botPolicyPort,
    contextManifest: contextManifestDelegate,
    offlineExecutor: host.executor,
    liveExecutor: options?.liveExecutor,
    runOutsideTransaction: (fn) => activeTxStorage.exit(fn),
    isInActiveTransaction: () => activeTxStorage.getStore() !== undefined,
    getRequestSignal: () => requestSignalStorage.getStore(),
    roleSnapshotPort: roleSnapshotDelegate,
    toolAccessPort: threadToolAccessDelegate,
    modelBudgetPort: threadModelBudgetDelegate,
    getConversationContextMetadata: async (actor, input) => {
      if (!evidenceRef) {
        return Object.freeze({
          attachmentTransferAllowed: options?.attachmentTransferAllowed ?? true,
          attachments: Object.freeze([]),
        });
      }
      return evidenceRef.getConversationContextMetadata(actor, input);
    },
    registerTransactionalSlice: (slice) => host.registerTransactionalSlice(slice),
    initialSnapshot: restoredThread,
  });

  // B4 -> A3 KnowledgeRefPort delegate
  const knowledgeRefDelegate: KnowledgeRefPort = Object.freeze<KnowledgeRefPort>({
    async listConfirmedKnowledge(actor, input) {
      if (options?.knowledgeRefPort) {
        return options.knowledgeRefPort.listConfirmedKnowledge(actor, input);
      }
      if (!knowledgeRef) {
        return wb30Ok(Object.freeze([]));
      }
      return knowledgeRef.knowledgeRefPort.listConfirmedKnowledge(actor, input);
    },
  });

  // B2 -> A3 ProjectAccessPort wiring (real-time 4-layer intersection + immutable denial audit)
  const wiredProjectAccessPort: ProjectAccessPort = Object.freeze<ProjectAccessPort>({
    async canWriteProject(actor, input) {
      if (options?.projectAccessPort?.canWriteProject) {
        const customCheck = await options.projectAccessPort.canWriteProject(actor, input);
        if (!customCheck.ok) {
          return customCheck;
        }
      }
      if (!accessRef || !input.botId) {
        return wb30Ok(undefined);
      }
      const targetSpace: Wb30Space = Object.freeze({
        kind: 'project',
        projectId: input.projectId,
      });
      const existingAccess = await accessStore.getBotAccess(actor.tenantId, input.botId);
      const existingDirBot = await directoryStore.getBot(actor.tenantId, input.botId);
      const hasPolicy =
        existingAccess !== null ||
        existingDirBot === null ||
        (await accessStore.getSubjectPolicy(actor.tenantId, actor.actorId, targetSpace)) !== null ||
        (await accessStore.getProjectPolicy(actor.tenantId, targetSpace)) !== null;
      if (!hasPolicy) {
        return wb30Ok(undefined);
      }
      const toolId = existingAccess?.tools.some((t) => t.toolId === 'artifact_save')
        ? 'artifact_save'
        : 'write';
      const decision = await accessRef.evaluateEffectiveToolAccess(
        {
          actor,
          space: targetSpace,
          actionName: input.action,
          targetResourceId: input.projectId,
        },
        input.botId,
        toolId,
      );
      if (!decision.ok) {
        return decision;
      }
      return wb30Ok(undefined);
    },
  });

  // 3. Wave A3 · EVIDENCE (`EvidenceService` & `ContextManifestPort`)
  const restoredEvidence = host.getRestoredSliceSnapshot('wb30-evidence');
  const evidence = createEvidenceService({
    authorize,
    operationStore: host.operationStore,
    auditStore: serializedAuditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    threadReadPort: thread.readPort,
    knowledgeRefPort: knowledgeRefDelegate,
    projectAccessPort: wiredProjectAccessPort,
    workItemCreator: options?.workItemCreator,
    attachmentTransferAllowed: options?.attachmentTransferAllowed ?? true,
    registerTransactionalSlice: (slice) => host.registerTransactionalSlice(slice),
    restoredSnapshot: restoredEvidence,
  });
  evidenceRef = evidence;

  // 4. Wave A2 · HOME (`HomeService`)
  const homeStore = new InMemoryHomeStore(
    host.getRestoredSliceSnapshot('wb30-home-store'),
  );
  host.registerTransactionalSlice(homeStore);

  const home = createHomeService({
    store: homeStore,
    authorize,
    operationStore: host.operationStore,
    auditStore: serializedAuditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    threadReadPort: thread.readPort,
  });

  // 5. Wave B1 · ROLE (`RoleService` & `BotRoleSnapshotReadPort`)
  const role = createRoleService({
    authorize,
    operationStore: host.operationStore,
    auditStore: serializedAuditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    executor: host.executor,
    store: roleStore,
    botPolicyPort: directory.botPolicyPort,
    onRoleRevisionCommitted: async (snapshot) => {
      // Partitioned sync: update ONLY role-owned fields on directory read model
      // (NEVER touches permissionRevision, modelRevision, or knowledgeRevision).
      const dirBot = await directoryStore.getBot(snapshot.tenantId, snapshot.botId);
      if (!dirBot) return;
      await directoryStore.saveBot(
        Object.freeze({
          ...dirBot,
          botVersion: snapshot.version,
          botRevision: snapshot.botRevision,
          name: snapshot.name,
          responsibility: snapshot.description || dirBot.responsibility,
          systemPrompt: snapshot.instruction,
          updatedAt: snapshot.createdAt,
        }),
      );
    },
  });
  roleRef = role;

  // 6. Wave B2 · ACCESS (`AccessService` & `evaluateEffectiveToolAccess`)
  const access = createAccessService({
    authorize,
    operationStore: host.operationStore,
    auditStore: serializedAuditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    store: accessStore,
    botPolicyPort: directory.botPolicyPort,
  });
  accessRef = access;

  // 7. Wave B3 · MODEL (`ModelService` & `ModelBudgetAndLedgerPort`)
  const rawModel = createModelService({
    authorize,
    operationStore: host.operationStore,
    auditStore: serializedAuditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    store: modelStore,
    beforeBudgetReserveCommit: options?.beforeBudgetReserveCommit,
    onModelRevisionUpdated: async (actor, update) => {
      // Partitioned sync: update ONLY modelRevision + defaultModelId on directory read model
      // (NEVER touches botRevision, permissionRevision, or knowledgeRevision).
      const dirBot = await directoryStore.getBot(actor.tenantId, update.botId);
      if (!dirBot) return;
      await directoryStore.saveBot(
        Object.freeze({
          ...dirBot,
          modelRevision: update.modelRevision,
          defaultModelId: update.defaultModelId,
          updatedAt: host.clock.nowIso(),
        }),
      );
    },
  });

  // Consistent lock ordering wrapper: always acquires `reentrantTransactionRunner` BEFORE
  // `model`'s per-billingOwner mutex so concurrent `thread` + `model` calls cannot AB-BA deadlock.
  const model: ModelService = Object.freeze<ModelService>({
    store: rawModel.store,
    get budgetAndLedgerPort(): ModelBudgetAndLedgerPort {
      return model;
    },
    getBotModel: (actor, input) => rawModel.getBotModel(actor, input),
    getBotUsage: (actor, query) => rawModel.getBotUsage(actor, query),
    getRunModelSnapshot: (actor, input) => rawModel.getRunModelSnapshot(actor, input),
    getBillingOwnerBudgetSummary: (actor, input) =>
      rawModel.getBillingOwnerBudgetSummary(actor, input),
    patchBotModel: (actor, cmd) =>
      reentrantTransactionRunner.runInTransaction(() => rawModel.patchBotModel(actor, cmd)),
    reserveBudget: (actor, cmd) =>
      reentrantTransactionRunner.runInTransaction(() => rawModel.reserveBudget(actor, cmd)),
    settleBudget: (actor, cmd) =>
      reentrantTransactionRunner.runInTransaction(() => rawModel.settleBudget(actor, cmd)),
    releaseBudget: (actor, cmd) =>
      reentrantTransactionRunner.runInTransaction(() => rawModel.releaseBudget(actor, cmd)),
    recordUsageFromRun: (actor, cmd) =>
      reentrantTransactionRunner.runInTransaction(() => rawModel.recordUsageFromRun(actor, cmd)),
    reconcileLateReceipt: (actor, cmd) =>
      reentrantTransactionRunner.runInTransaction(() =>
        rawModel.reconcileLateReceipt(actor, cmd),
      ),
    systemReleaseReservationForRun: (input) =>
      reentrantTransactionRunner.runInTransaction(() =>
        rawModel.systemReleaseReservationForRun(input),
      ),
    convergeStrandedRunReservationsSync: (runs) =>
      rawModel.convergeStrandedRunReservationsSync(runs),
  });
  modelRef = model;

  // 8. Wave B4 · KNOWLEDGE (`KnowledgeService` & `KnowledgeRefPort`)
  // Composite source reader: respects seeded catalog overrides/denials first, then verifies
  // real Wave A1 thread messages via `thread.readPort`.
  const compositeSourceReadPort: KnowledgeSourceReadPort =
    Object.freeze<KnowledgeSourceReadPort>({
      async verifySourceReadable(actor, input) {
      const seededCheck = await knowledgeStore.verifySourceReadable(actor, input);
      if (seededCheck.ok || seededCheck.error.code !== 'NOT_FOUND') {
        return seededCheck;
      }
      const msgRes = await thread.readPort.getMessageByRef(actor, input.sourceRef);
      if (!msgRes.ok) {
        return msgRes;
      }
      if (msgRes.data.ref.revision !== input.sourceVersion) {
        return wb30Err(
          'REVISION_CONFLICT',
          `Source version "${input.sourceVersion}" does not match current revision "${msgRes.data.ref.revision}".`,
          { currentRevision: msgRes.data.ref.revision },
        );
      }
      const title =
        msgRes.data.text.replace(/\s+/g, ' ').trim().slice(0, 60) ||
        `消息 ${msgRes.data.ref.messageId}`;
      return wb30Ok(
        Object.freeze({
          sourceRef: msgRes.data.ref,
          sourceVersion: input.sourceVersion,
          title,
        }),
        200,
      );
    },
  });

  const knowledge = createKnowledgeService({
    authorize,
    operationStore: host.operationStore,
    auditStore: serializedAuditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    store: knowledgeStore,
    libraryAclPort: knowledgeStore,
    sourceReadPort: compositeSourceReadPort,
    threadReadPort: thread.readPort,
    botPolicyPort: directory.botPolicyPort,
  });
  knowledgeRef = knowledge;

  // Register core operation lookup + all 8 Wave A + Wave B domain route sets onto ONE registry.
  const router = host.router;
  if (!router.has('GET', WB30_OPERATIONS_ROUTE)) {
    router.register({
      slice: 'core',
      method: 'GET',
      pattern: WB30_OPERATIONS_ROUTE,
      requiresWriteAccess: false,
      summary:
        'Read server-verified operation terminal status (pending | committed | rejected | unknown)',
      handler: async (req) =>
        lookupOperation({
          actor: req.actor,
          operationId: req.params.id ?? '',
          authorize,
          operationStore: host.operationStore,
          clock: host.clock,
        }),
    });
  }

  registerDirectoryRoutes(router, directory);
  registerThreadRoutes(router, thread);
  registerEvidenceRoutes(router, evidence);
  registerHomeRoutes(router, home);
  registerRoleRoutes(router, role);
  registerAccessRoutes(router, access);
  registerModelRoutes(router, model);
  registerKnowledgeRoutes(router, knowledge);

  // PR58-C-09/G-01 & R2 #4: Cross-slice cold-start convergence AFTER both thread & model
  // slices restored; heals ALL non-completed terminal live runs with lingering reservations/snapshots.
  const coldStartStrandedRuns = thread
    .captureSnapshot()
    .runs.filter(
      (r) =>
        r.actualExecutionChannel === 'byos_internal_self_use' &&
        (r.state === 'failed' || r.state === 'stopped' || r.state === 'stop_failed'),
    )
    .map((r) =>
      Object.freeze({
        tenantId: r.tenantId,
        botId: r.botId,
        runId: r.runId,
        requestId: r.requestId,
        runState: (r.state === 'stopped' ? 'stopped' : 'failed') as 'failed' | 'stopped',
      }),
    );
  const convergedModelCount = model.convergeStrandedRunReservationsSync(coldStartStrandedRuns);

  persistenceArmed = true;
  if (restoredFromSnapshot && (hadStrandedLiveRuns || convergedModelCount > 0) && stateFile) {
    flushSnapshot();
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

  function selectDefaultBotConnection(
    conns: readonly ModelConnectionDescriptor[],
    space: Wb30Space,
  ): ModelConnectionDescriptor | undefined {
    return (
      conns.find(
        (c) =>
          c.connectionId === 'conn-offline-stub' &&
          c.status === 'available' &&
          isConnectionAllowedInSpace(c, space),
      ) ??
      conns.find(
        (c) => c.status === 'available' && isConnectionAllowedInSpace(c, space),
      )
    );
  }

  async function resolveDefaultBotConnection(
    tenantId: string,
    space: Wb30Space,
    defaultModelId: string,
  ): Promise<ModelConnectionDescriptor | undefined> {
    const conns = await modelStore.listConnections(tenantId);
    const matched = selectDefaultBotConnection(conns, space);
    if (matched) return matched;
    if (conns.some((c) => c.connectionId === 'conn-offline-stub')) {
      return undefined;
    }
    return modelStore.seedConnection({
      tenantId,
      connectionId: 'conn-offline-stub',
      label: '本地离线模拟连接',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: [defaultModelId, 'gemini-4-neon', 'offline-stub-default'],
      allowedBillingOwners: ['owner_personal', 'team_project'],
      supportedCurrencies: ['CNY', 'USD'],
      updatedAt: host.clock.nowIso(),
    });
  }

  function needsPostDispatchPartitionSync(matched: Wb30RouteMatch): boolean {
    const { slice, method, pattern } = matched.spec;
    return (
      (slice === 'directory' && method === 'POST' && (pattern === `${WB30_ROUTE_PREFIX}/bots` || pattern === `${WB30_ROUTE_PREFIX}/bots/:id/copy`)) ||
      (slice === 'access' && method === 'PATCH' && pattern === `${WB30_ROUTE_PREFIX}/bots/:id/access`) ||
      (slice === 'knowledge' && method !== 'GET')
    );
  }

  async function syncPostDispatchPartitions(
    matched: Wb30RouteMatch,
    actor: Wb30ActorContext,
    result: Wb30Result<unknown>,
  ): Promise<void> {
    if (!result.ok) return;

    const { slice, method, pattern } = matched.spec;

    // Sync Wave A4 newly created bot into Wave B1-B4 partitions so B09-B12 tabs work immediately.
    if (slice === 'directory' && method === 'POST' && pattern === `${WB30_ROUTE_PREFIX}/bots`) {
      const created = result.data as { bot?: { botId: string; space: Wb30Space } };
      const botId = created?.bot?.botId;
      if (!botId) return;
      await reentrantTransactionRunner.runInTransaction(async () => {
        const dirBot = await directoryStore.getBot(actor.tenantId, botId);
        if (!dirBot) return;
        if (!(await roleStore.getRole(actor.tenantId, botId))) {
          roleStore.seedRole({
            botId,
            tenantId: actor.tenantId,
            ownerActorId: dirBot.ownerActorId,
            space: dirBot.space,
            allowedSpaces: dirBot.allowedSpaces,
            botVersion: dirBot.botVersion,
            botRevision: dirBot.botRevision,
            name: dirBot.name,
            description: dirBot.responsibility,
            instruction: dirBot.systemPrompt || `你是 ${dirBot.name}。`,
            roleLabel: dirBot.responsibility || dirBot.name,
            policyEpoch: dirBot.policyEpoch,
            createdByActorId: dirBot.createdByActorId,
            createdAt: dirBot.createdAt,
            updatedAt: dirBot.updatedAt,
          });
        }
        if (!(await accessStore.getBotAccess(actor.tenantId, botId))) {
          accessStore.seedBotAccess({
            botId,
            tenantId: actor.tenantId,
            ownerActorId: dirBot.ownerActorId,
            permissionVersion: 1,
            permissionRevision: dirBot.permissionRevision,
            policyEpoch: dirBot.policyEpoch,
            skills: [
              { skillId: 'verify', label: '资料核查', description: '核对选定资料，附上出处。', enabled: true, editable: true },
              { skillId: 'compare', label: '方案对比', description: '整理差异、风险和待确认项。', enabled: false, editable: true },
            ],
            tools: [
              { toolId: 'attachment', label: '读取附件', description: '只读取当前会话中选择的材料。', mode: 'allow', ceilingMode: 'allow', requiresWriteRole: false },
              { toolId: 'web', label: '联网查证', description: '使用获准的搜索工具。', mode: 'confirm', ceilingMode: 'allow', requiresWriteRole: false },
              { toolId: 'write', label: '写入项目文件', description: '仅限已加入的项目。', mode: 'confirm', ceilingMode: 'allow', requiresWriteRole: true },
              { toolId: 'send', label: '对外发送', description: '包括邮件和邀请。', mode: 'deny', ceilingMode: 'deny', requiresWriteRole: true },
            ],
            locations: dirBot.allowedSpaces,
            createdAt: dirBot.createdAt,
            updatedAt: dirBot.updatedAt,
          });
        }
        if (!(await modelStore.getBotModel(actor.tenantId, botId))) {
          const defaultConn = await resolveDefaultBotConnection(
            actor.tenantId,
            dirBot.space,
            dirBot.defaultModelId,
          );
          modelStore.seedBotModel({
            botId,
            tenantId: actor.tenantId,
            ownerActorId: dirBot.ownerActorId,
            space: dirBot.space,
            allowedSpaces: dirBot.allowedSpaces,
            modelVersion: 1,
            modelRevision: dirBot.modelRevision,
            policyEpoch: dirBot.policyEpoch,
            defaultModelId: defaultConn
              ? defaultConn.supportedModelIds.includes(dirBot.defaultModelId)
                ? dirBot.defaultModelId
                : (defaultConn.supportedModelIds[0] ?? 'offline-stub-default')
              : dirBot.defaultModelId || 'offline-stub-default',
            connectionId: defaultConn?.connectionId ?? UNASSIGNED_BOT_CONNECTION_ID,
            budgetCents: 5_000,
            currency: defaultConn?.supportedCurrencies[0] ?? 'CNY',
            billingOwner:
              defaultConn?.allowedBillingOwners[0] ??
              (dirBot.space.kind === 'personal' ? 'owner_personal' : 'team_project'),
            unavailablePolicyId: 'ask',
            createdAt: dirBot.createdAt,
            updatedAt: dirBot.updatedAt,
          });
        }
        if (!(await knowledgeStore.getBot(actor.tenantId, botId))) {
          knowledgeStore.seedBot({
            tenantId: actor.tenantId,
            botId,
            ownerActorId: dirBot.ownerActorId,
            allowedSpaces: dirBot.allowedSpaces,
            knowledgeVersion: 1,
            knowledgeRevision: dirBot.knowledgeRevision,
            policyEpoch: dirBot.policyEpoch,
            updatedAt: dirBot.updatedAt,
          });
        }
      });
      return;
    }

    // Sync Wave A4 structure-only bot copy with STRICT 0 copied grants / 0 copied memories.
    if (
      slice === 'directory' &&
      method === 'POST' &&
      pattern === `${WB30_ROUTE_PREFIX}/bots/:id/copy`
    ) {
      const copied = result.data as { bot?: { botId: string } };
      const targetBotId = copied?.bot?.botId;
      const sourceBotId = matched.params.id;
      if (!targetBotId || !sourceBotId) return;
      await reentrantTransactionRunner.runInTransaction(async () => {
        const dirBot = await directoryStore.getBot(actor.tenantId, targetBotId);
        if (!dirBot) return;
        if (!(await roleStore.getRole(actor.tenantId, targetBotId))) {
          roleStore.seedRole({
            botId: targetBotId,
            tenantId: actor.tenantId,
            ownerActorId: dirBot.ownerActorId,
            space: dirBot.space,
            allowedSpaces: dirBot.allowedSpaces,
            botVersion: dirBot.botVersion,
            botRevision: dirBot.botRevision,
            name: dirBot.name,
            description: dirBot.responsibility,
            instruction: dirBot.systemPrompt || `你是 ${dirBot.name}。`,
            roleLabel: dirBot.responsibility || dirBot.name,
            policyEpoch: dirBot.policyEpoch,
            createdByActorId: dirBot.createdByActorId,
            createdAt: dirBot.createdAt,
            updatedAt: dirBot.updatedAt,
          });
        }
        if (
          !(await accessStore.getBotAccess(actor.tenantId, targetBotId)) &&
          (await accessStore.getBotAccess(actor.tenantId, sourceBotId))
        ) {
          await access.copyBotAccessStructureOnly(actor, {
            sourceBotId,
            targetBotId,
            targetOwnerActorId: dirBot.ownerActorId,
          });
        }
        if (!(await modelStore.getBotModel(actor.tenantId, targetBotId))) {
          const defaultConn = await resolveDefaultBotConnection(
            actor.tenantId,
            dirBot.space,
            dirBot.defaultModelId,
          );
          modelStore.seedBotModel({
            botId: targetBotId,
            tenantId: actor.tenantId,
            ownerActorId: dirBot.ownerActorId,
            space: dirBot.space,
            allowedSpaces: dirBot.allowedSpaces,
            modelVersion: 1,
            modelRevision: dirBot.modelRevision,
            policyEpoch: dirBot.policyEpoch,
            defaultModelId: defaultConn
              ? defaultConn.supportedModelIds.includes(dirBot.defaultModelId)
                ? dirBot.defaultModelId
                : (defaultConn.supportedModelIds[0] ?? 'offline-stub-default')
              : dirBot.defaultModelId || 'offline-stub-default',
            connectionId: defaultConn?.connectionId ?? UNASSIGNED_BOT_CONNECTION_ID,
            budgetCents: 5_000,
            currency: defaultConn?.supportedCurrencies[0] ?? 'CNY',
            billingOwner:
              defaultConn?.allowedBillingOwners[0] ??
              (dirBot.space.kind === 'personal' ? 'owner_personal' : 'team_project'),
            unavailablePolicyId: 'ask',
            createdAt: dirBot.createdAt,
            updatedAt: dirBot.updatedAt,
          });
        }
        if (!(await knowledgeStore.getBot(actor.tenantId, targetBotId))) {
          knowledgeStore.seedBot({
            tenantId: actor.tenantId,
            botId: targetBotId,
            ownerActorId: dirBot.ownerActorId,
            allowedSpaces: dirBot.allowedSpaces,
            knowledgeVersion: 1,
            knowledgeRevision: dirBot.knowledgeRevision,
            policyEpoch: dirBot.policyEpoch,
            updatedAt: dirBot.updatedAt,
          });
        }
      });
      return;
    }

    if (result.replayed) return;

    // Partitioned directory overview sync for B2 permissionRevision
    if (
      slice === 'access' &&
      method === 'PATCH' &&
      pattern === `${WB30_ROUTE_PREFIX}/bots/:id/access`
    ) {
      const patched = result.data as { botId?: string; permissionRevision?: string };
      if (patched?.botId && patched?.permissionRevision) {
        await reentrantTransactionRunner.runInTransaction(async () => {
          const dirBot = await directoryStore.getBot(actor.tenantId, patched.botId!);
          if (!dirBot) return;
          await directoryStore.saveBot(
            Object.freeze({
              ...dirBot,
              permissionRevision: patched.permissionRevision!,
              updatedAt: host.clock.nowIso(),
            }),
          );
        });
      }
      return;
    }

    // Partitioned directory overview sync for B4 knowledgeRevision
    if (slice === 'knowledge' && method !== 'GET') {
      const updated = result.data as { botId?: string; knowledgeRevision?: string };
      if (updated?.botId && updated?.knowledgeRevision) {
        await reentrantTransactionRunner.runInTransaction(async () => {
          const dirBot = await directoryStore.getBot(actor.tenantId, updated.botId!);
          if (!dirBot) return;
          await directoryStore.saveBot(
            Object.freeze({
              ...dirBot,
              knowledgeRevision: updated.knowledgeRevision!,
              updatedAt: host.clock.nowIso(),
            }),
          );
        });
      }
    }
  }

  function matchRoute(method: string, pathname: string): Wb30RouteMatch | null {
    const upper = method.toUpperCase();
    if (!ALLOWED_HTTP_METHODS.has(upper)) {
      return null;
    }
    return router.match(upper as Wb30HttpMethod, pathname);
  }

  async function dispatch(
    request: Wb30DispatchRequest,
  ): Promise<Wb30Result<unknown>> {
    const upper = request.method.toUpperCase();
    if (!ALLOWED_HTTP_METHODS.has(upper)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `Unsupported HTTP method "${request.method}" for WB30 route.`,
      );
    }

    const matched = router.match(upper as Wb30HttpMethod, request.pathname);
    if (!matched) {
      return wb30Err(
        'NOT_FOUND',
        `WB30 route "${upper} ${request.pathname}" was not found.`,
      );
    }

    const queryResult = normalizeQueryMap(request.query);
    if (!queryResult.ok) {
      return queryResult;
    }

    const runHandler = () =>
      matched.spec.handler({
        method: upper as Wb30HttpMethod, pathname: request.pathname, params: matched.params,
        query: queryResult.data, body: request.body, actor: request.actor,
      });

    // Bugbot #5114979176: Keep bot create/copy + downstream partition seeding atomic inside ONE
    // outermost transaction so flushSnapshot() failure rolls back both together cleanly.
    return requestSignalStorage.run(request.signal, () =>
      needsPostDispatchPartitionSync(matched)
        ? reentrantTransactionRunner.runInTransaction(async () => {
            const result = await runHandler();
            await syncPostDispatchPartitions(matched, request.actor, result);
            return result;
          })
        : runHandler(),
    );
  }

  return Object.freeze<Wb30Runtime>({
    assemblyOrder: WB30_ASSEMBLY_ORDER,
    host: exposedHost,
    router,
    stateFile,
    restoredFromSnapshot,
    directoryStore,
    homeStore,
    roleStore,
    accessStore,
    modelStore,
    knowledgeStore,
    directory,
    botPolicyPort: directory.botPolicyPort,
    thread,
    threadReadPort: thread.readPort,
    evidence,
    contextManifestPort: evidence.contextManifestPort,
    home,
    role,
    roleSnapshotPort: role.roleSnapshotPort,
    access,
    model,
    modelBudgetAndLedgerPort: model.budgetAndLedgerPort,
    knowledge,
    knowledgeRefPort: knowledge.knowledgeRefPort,
    matchRoute,
    listRoutes: () => router.list(),
    dispatch,
    lookupOperation: (actor: Wb30ActorContext, operationId: string) =>
      lookupOperation({
        actor,
        operationId,
        authorize,
        operationStore: host.operationStore,
        clock: host.clock,
      }),
    serializeSnapshot: () => host.serializeSnapshot(),
    flushSnapshot,
  });
}

export * from './core/index.ts';
export {
  InMemoryDirectoryStore,
  WB30_DIRECTORY_ROUTES,
  createDirectoryService,
  registerDirectoryRoutes,
  type DirectoryService,
  type DirectoryServicePorts,
  type SeedDirectoryBotInput,
  type SeedDirectoryConversationInput,
  type SeedDirectoryTemplateInput,
  type SeedDirectoryWorkInput,
} from './directory/index.ts';
export {
  WB30_THREAD_ROUTES,
  createThreadService,
  registerThreadRoutes,
  type RecordAssistantReplyInput,
  type ThreadBotRoleSnapshotPort,
  type ThreadModelBudgetPort,
  type ThreadReservedBudgetInfo,
  type ThreadToolAccessPort,
  type Wb30ThreadConversationSummary,
  type Wb30ThreadRunResult,
  type Wb30ThreadService,
  type Wb30ThreadServicePorts,
  type Wb30ThreadSnapshot,
} from './thread/index.ts';
export {
  type ThreadExecutionBinding,
  type ThreadModelBudgetSettleLiveMeta,
  type Wb30LiveExecutorObservation,
  type Wb30LiveExecutorPort,
  type Wb30LivePrepareRunInput,
  type Wb30LivePreparedRun,
  type Wb30LiveRunCompleteInput,
  type Wb30LiveRunFailInput,
  type Wb30LiveRunLaunchMeta,
  type Wb30LiveRunStoppedInput,
} from './thread/service.ts';
export {
  createContextManifestPort,
  createEvidenceService,
  registerEvidenceRoutes,
  type CreateArtifactResult,
  type EvidenceService,
  type EvidenceServicePorts,
  type EvidenceTelemetry,
  type ListBookmarksResult,
  type ProjectAccessPort,
  type SeedArtifactPlanInput,
  type SeedAttachmentInput,
  type SeedEvidenceInput,
  type WorkItemCreatorPort,
} from './evidence/index.ts';
export {
  HOME_ROUTE_PATTERNS,
  InMemoryHomeStore,
  createHomeService,
  registerHomeRoutes,
  type HomeService,
  type HomeServicePorts,
  type HomeStorePort,
  type StoredDecisionDeferralRecord,
  type StoredDecisionRecord,
  type StoredDecisionSourceRecord,
  type StoredHomeBriefRecord,
  type StoredHomeTaskRecord,
  type StoredUnreadUpdateRecord,
} from './home/index.ts';
export {
  InMemoryRoleStore,
  WB30_ROLE_DEFAULT_TRIAL_DISCLOSURE,
  WB30_ROLE_ROUTES,
  WB30_ROLE_TRIAL_ISOLATION,
  createRoleService,
  registerRoleRoutes,
  type BotRoleDraftInput,
  type BotRoleRecord,
  type BotRoleRevisionRecord,
  type BotRoleRevisionSnapshot,
  type BotRoleSnapshotReadPort,
  type BotTrialRecord,
  type CreateBotTrialInput,
  type CreateBotTrialViewResult,
  type GetBotRoleInput,
  type GetBotRoleViewResult,
  type PatchBotRoleInput,
  type PatchBotRoleViewResult,
  type RoleRevisionHistoryEntry,
  type RoleService,
  type RoleServicePorts,
  type RoleStorePort,
  type SeedBotRoleInput,
} from './role/index.ts';
export {
  InMemoryAccessStore,
  WB30_ACCESS_ROUTES,
  WB30_TOOL_ACCESS_MODES,
  createAccessService,
  evaluateEffectiveToolAccess,
  registerAccessRoutes,
  type AccessAuditEntryView,
  type AccessAuditResult,
  type AccessEvaluationCallContext,
  type AccessPatchResult,
  type AccessService,
  type AccessServicePorts,
  type AccessSkillView,
  type AccessStorePort,
  type AccessToolView,
  type AccessViewResult,
  type CopyBotAccessResult,
  type EffectiveToolAccessDecision,
  type SeedBotAccessInput,
  type SeedProjectPolicyInput,
  type SeedSubjectPolicyInput,
} from './access/index.ts';
export {
  ALLOWED_UNAVAILABLE_POLICIES,
  InMemoryModelStore,
  MODEL_CONNECTION_STATUSES,
  MODEL_EXECUTION_CHANNELS,
  WB30_MODEL_ROUTES,
  createModelService,
  registerModelRoutes,
  type BillingOwnerBudgetSummary,
  type BotUsageLedgerEntry,
  type BotUsageResult,
  type BudgetReservationRecord,
  type ModelBudgetAndLedgerPort,
  type ModelConfigResult,
  type ModelConnectionDescriptor,
  type ModelConnectionStatus,
  type ModelService,
  type ModelServicePorts,
  type ModelStorePort,
  type RunModelSnapshot,
  type SeedBotModelInput,
  type SeedConnectionInput,
  type SeedOwnerBudgetInput,
  type SeedRunSnapshotInput,
  type SeedUsageLedgerInput,
} from './model/index.ts';
export {
  InMemoryKnowledgeStore,
  WB30_KNOWLEDGE_ROUTES,
  createKnowledgeRefPort,
  createKnowledgeService,
  registerKnowledgeRoutes,
  type BotKnowledgeLinkRecord,
  type BotPreferenceAuditRecord,
  type GetBotKnowledgeProjectionResult,
  type GetBotPreferenceAuditResult,
  type KnowledgeLibraryAclPort,
  type KnowledgeService,
  type KnowledgeServicePorts,
  type KnowledgeSourceReadPort,
  type KnowledgeStorePort,
  type SeedKnowledgeBotInput,
  type SeedKnowledgeLibraryInput,
  type SeedKnowledgeSourceInput,
} from './knowledge/index.ts';
