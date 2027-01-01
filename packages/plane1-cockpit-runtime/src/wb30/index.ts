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
import type { Wb30LiveExecutorPort } from './thread/service.ts';
import {
  createThreadService,
  registerThreadRoutes,
  type ThreadBotRoleSnapshotPort,
  type ThreadModelBudgetPort,
  type ThreadToolAccessPort,
  type Wb30ThreadService,
  type Wb30ThreadSnapshot,
} from './thread/index.ts';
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
  readonly liveExecutor?: Wb30LiveExecutorPort;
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
}

export interface Wb30DispatchRequest {
  readonly signal?: AbortSignal;
  readonly method: string;
  readonly pathname: string;
  readonly query?: Readonly<Record<string, string>> | URLSearchParams;
  readonly body?: unknown;
  /** Always derived from server-verified session auth; NEVER trusted from request body. */
  readonly actor: Wb30ActorContext;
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
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    // Do not leave a readable copy of the transaction we are rolling back.
    try { fs.unlinkSync(tmpPath); } catch { /* Preserve the publication error. */ }
    throw error;
  }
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

  // Re-entrant transaction runner via AsyncLocalStorage:
  // - Separate concurrent requests serialize strictly via `host.transactionRunner`.
  // - Cross-slice calls on the same async call chain join the active outer tx atomically
  //   with zero deadlock and shared rollback.
  // - Outermost commit atomically flushes `stateFile` when persistent storage is enabled.
  const activeTxStorage = new AsyncLocalStorage<{ tx: Wb30TransactionContext; alive: boolean }>();
  let stableVersion: symbol | null = Symbol();
  const reentrantTransactionRunner = {
    async runInTransaction<T>(fn: (tx: Wb30TransactionContext) => Promise<T>, changed = () => true): Promise<T> {
      const current = activeTxStorage.getStore();
      if (current?.alive === true) return fn(current.tx);

      return host.transactionRunner.runInTransaction(async (tx) => {
        const frame = { tx, alive: true };
        stableVersion = null;
        try {
          const result = await activeTxStorage.run(frame, () => fn(tx));
          // A failed rename must throw BEFORE the host discards its rollback copies.
          if (persistenceArmed && stateFile && changed()) flushSnapshot();
          return result;
        } finally {
          // Async descendants can retain this frame long after the queue advances.
          frame.alive = false;
          stableVersion = Symbol();
        }
      });
    },
  } satisfies TransactionRunnerPort;

  // Only trust a read-only fast path if no writer overlapped it. Rebuild the
  // plan in the queue: a concurrent repair may already have done all the work.
  const runIfChanged: NonNullable<ModelServicePorts['runIfChanged']> = async (prepare) => {
    const version = stableVersion;
    if (version !== null) {
      const plan = await prepare();
      if (version === stableVersion && !plan.write) return plan.result;
    }
    let changed = false;
    return reentrantTransactionRunner.runInTransaction(async (tx) => {
      const plan = await prepare(tx);
      changed = !!plan.write;
      await plan.write?.();
      return plan.result;
    }, () => changed);
  };

  // Core can deny a command before opening a transaction. Serialize that audit
  // separately so it cannot leak another command's pending state or be rolled back with it.
  const serializedAuditStore: AuditPort = {
    listByTenant: host.auditStore.listByTenant.bind(host.auditStore),
    append: (record, tx) => activeTxStorage.getStore()?.alive
      ? host.auditStore.append(record, tx)
      : reentrantTransactionRunner.runInTransaction((ownTx) => host.auditStore.append(record, ownTx)),
  };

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
  let threadBudget: Pick<ModelService, 'reserveBudget' | 'recordUsageFromRun' | 'settleBudget' | 'peekExecutionBinding'>;
  function budgetInTransaction() {
    if (!activeTxStorage.getStore()?.alive) throw new Error('Thread budget requires an active transaction.');
    return threadBudget;
  }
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

  const requestSignalStorage = new AsyncLocalStorage<AbortSignal | undefined>();
  const threadModelBudgetDelegate = Object.freeze<ThreadModelBudgetPort>({
    peekExecutionBinding: (...args) => model.peekExecutionBinding(...args),

    async reserveForRun(actor, input) {
      const existingModel = await modelStore.getBotModel(actor.tenantId, input.botId);
      if (!existingModel) {
        // Gracefully skip budget reservation only when bot has no model partition record
        // (preserves standalone Wave A tests that seed directoryStore only).
        return wb30Ok(null);
      }
      const binding = await budgetInTransaction().peekExecutionBinding(actor.tenantId, input.botId, input.space);
      const isByosRun =
        input.actualExecutionChannel === 'byos_internal_self_use' ||
        binding?.executionChannel === 'byos_internal_self_use';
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

      const reserveRes = await budgetInTransaction().reserveBudget(actor, {
        operationId: input.operationId,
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
      if (!reserveRes.ok) return reserveRes;
      const current = await budgetInTransaction().peekExecutionBinding(actor.tenantId, input.botId, input.space);
      const { snapshot } = reserveRes.data;
      if (isByosRun && (!current?.connectionAvailable || current.connectionId !== snapshot.connectionId ||
          current.configuredModelId !== snapshot.configuredModelId || current.modelRevision !== snapshot.modelRevisionSnapshot)) {
        return wb30Err('REVISION_CONFLICT', 'Execution binding changed during reservation.', { retryable: true });
      }
      return wb30Ok(
        Object.freeze({
          modelRevisionSnapshot: snapshot.modelRevisionSnapshot,
          configuredModelId: snapshot.configuredModelId,
          connectionId: snapshot.connectionId,
          executionChannel: current?.executionChannel,
          billingOwner: snapshot.billingOwner,
          currency: reserveRes.data.reservation.currency,
        }),
      );
    },

    async recordInitialUsage(actor, input) {
      return budgetInTransaction().recordUsageFromRun(actor, {
        operationId: input.operationId,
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
    },

    async settleOnTerminal(actor, input) {
      const usage = input.live ?? (input.usage.state === 'confirmed' ? input.usage : null);
      if (!usage) return;
      const reservation = await modelStore.getBudgetReservationByRequest(actor.tenantId, input.requestId);
      if (!reservation || reservation.state === 'released') {
        if (input.live) return wb30Err('NOT_FOUND', 'Missing active live reservation.');
        return;
      }
      return budgetInTransaction().settleBudget(actor, {
        operationId: input.operationId,
        space: input.space,
        expectedRevision: null,
        expectedPolicyEpoch: input.expectedPolicyEpoch,
        botId: input.botId,
        runId: input.runId,
        requestId: input.requestId,
        settlementReceiptId: usage.receiptId,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        actualCostCents: 'costCents' in usage ? usage.costCents : null,
        currency: 'currency' in usage ? usage.currency : null,
        cachedInputTokens: input.live?.cachedInputTokens,
        actualModelVersion: input.live?.actualModelVersion,
        conversationId: input.conversationId,
        runState: input.runState,
      });
    },

    async releaseOnFailure(actor, { systemScoped, ...input }) {
      if (!systemScoped) {
        // The terminal transaction deduplicates callbacks. Keep the nested release
        // lock private so it cannot wait on a client using the visible request ID.
        const operationId = `${input.operationId}_${crypto.randomUUID()}`;
        const result = await model.releaseBudget(actor, { ...input, operationId, expectedRevision: null });
        if (result.ok || !['ACTOR_REVOKED', 'FORBIDDEN', 'UNAUTHENTICATED'].includes(result.error.code)) return result;
      }
      const { requestId, runId, botId, runState, reason } = input;
      return model.systemReleaseReservationForRun({
        tenantId: actor.tenantId, requestId, runId, botId, targetRunState: runState, reason,
      });
    },
  });

  // 2. Wave A1 · THREAD (`ThreadService` & `ThreadReadPort`)
  const restoredThread = host.getRestoredSliceSnapshot('wb30-thread') as
    | Wb30ThreadSnapshot
    | undefined;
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
    recoveryAuditStore: host.auditStore,
    getRequestSignal: () => requestSignalStorage.getStore(),
    isInActiveTransaction: () => activeTxStorage.getStore()?.alive === true,
    runOutsideTransaction: (fn) => activeTxStorage.exit(fn),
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
  const model = createModelService({
    bindThreadBudget: (budget) => { threadBudget = budget; },
    runIfChanged,
    authorize,
    operationStore: host.operationStore,
    auditStore: serializedAuditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    store: modelStore,
    recoveryAuditStore: host.auditStore,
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

  // Slice restoration also runs during rollback. Reconcile only once, after all
  // slices have registered and before the first request can run.
  if (restoredFromSnapshot || restoredThread !== undefined) {
    const stranded = thread.captureSnapshot().runs
      .filter(({ state }) => state === 'failed' || state === 'stopped' || state === 'stop_failed')
      .map(({ tenantId, requestId, runId, botId, state }) => ({
        tenantId, requestId, runId, botId,
        targetRunState: state === 'stopped' ? 'stopped' : 'failed',
        reason: 'runtime_restarted_before_completion',
      } as const));
    const repaired = model.convergeStrandedRunReservationsSync(stranded);
    if (stateFile && (thread.coldStartRepaired || repaired > 0)) flushSnapshot();
  }
  persistenceArmed = true;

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

  async function syncPostDispatchPartitions(
    matched: Wb30RouteMatch,
    actor: Wb30ActorContext,
    result: Wb30Result<unknown>,
  ): Promise<void> {
    if (!result.ok) return;

    const { slice, method, pattern } = matched.spec;

    // Only enter the queue AFTER the command has released its operation lock.
    // The first commit may have survived a failed second rename, so replay repairs gaps too.
    const copy = pattern === `${WB30_ROUTE_PREFIX}/bots/:id/copy`;
    async function preparePartitions(botId: string) {
      const [dirBot, role, targetAccess, model, knowledge] = await Promise.all([
        directoryStore.getBot(actor.tenantId, botId), roleStore.getRole(actor.tenantId, botId),
        accessStore.getBotAccess(actor.tenantId, botId), modelStore.getBotModel(actor.tenantId, botId),
        knowledgeStore.getBot(actor.tenantId, botId),
      ]);
      if (!dirBot || (role && targetAccess && model && knowledge)) return { result: undefined };
      return { result: undefined, write: async () => {
        if (!role) {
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
        if (!targetAccess && copy) {
          const sourceBotId = matched.params.id;
          if (!sourceBotId) throw new Error('Missing source bot for structure-only copy.');
          // The directory copy is committed. Complete its zero-grant structure
          // even if the original actor no longer has permission to issue a command.
          const source = await accessStore.getBotAccess(actor.tenantId, sourceBotId);
          accessStore.seedBotAccess({
            tenantId: actor.tenantId, botId, ownerActorId: dirBot.ownerActorId,
            copiedFromBotId: sourceBotId, updatedByActorId: actor.actorId,
            permissionVersion: 1, permissionRevision: 'perm-v1', policyEpoch: dirBot.policyEpoch,
            skills: source?.skills.map((s) => ({ ...s, enabled: false })) ?? [],
            tools: source?.tools.map((t) => ({ ...t, mode: 'deny', ceilingMode: 'deny' })) ?? [],
            locations: [], baseGrantIds: [],
          });
        } else if (!targetAccess) {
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
        if (!model) {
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
        if (!knowledge) {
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
      } };
    }
    if (slice === 'directory' && method === 'POST' && (copy || pattern === `${WB30_ROUTE_PREFIX}/bots`)) {
      const botId = (result.data as { bot?: { botId: string } })?.bot?.botId;
      if (!botId) return;
      return runIfChanged(() => preparePartitions(botId));
    }

    // Read the authoritative partition inside the queue. A delayed or replayed
    // response may carry a revision older than another writer's successful PATCH.
    const isAccess = slice === 'access' && method === 'PATCH';
    if (isAccess || (slice === 'knowledge' && method !== 'GET')) {
      const botId = matched.params.id;
      if (!botId) return;
      const field = isAccess ? 'permissionRevision' : 'knowledgeRevision';
      await runIfChanged(async () => {
        const dirBot = await directoryStore.getBot(actor.tenantId, botId);
        const revision = isAccess
          ? (await accessStore.getBotAccess(actor.tenantId, botId))?.permissionRevision
          : (await knowledgeStore.getBot(actor.tenantId, botId))?.knowledgeRevision;
        if (!dirBot || !revision || dirBot[field] === revision) return { result: undefined };
        return { result: undefined, write: async () => {
          await directoryStore.saveBot({ ...dirBot, [field]: revision, updatedAt: host.clock.nowIso() });
        } };
      });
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

    const result = await requestSignalStorage.run(request.signal, () => matched.spec.handler({
      method: upper as Wb30HttpMethod,
      pathname: request.pathname,
      params: matched.params,
      query: queryResult.data,
      body: request.body,
      actor: request.actor,
    }));

    await syncPostDispatchPartitions(matched, request.actor, result);

    return result;
  }

  return Object.freeze<Wb30Runtime>({
    assemblyOrder: WB30_ASSEMBLY_ORDER,
    host,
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
export type {
  Wb30LiveExecutorPort, Wb30LivePreparedRun, Wb30LivePrepareRunInput, Wb30LiveRunLaunchMeta,
  Wb30LiveRunCallbacks, Wb30LiveRunCompleteInput, Wb30LiveRunFailInput, Wb30LiveRunStoppedInput,
  Wb30LiveExecutorObservation, Wb30LiveRunObservation,
} from './thread/service.ts';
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
