/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified OOH-WB1230-BE-IA Backend Facade, Collision-Safe Route Assembly & Persistent Snapshot Runtime.
 *
 * Assembles Wave A slices strictly in Codex dependency order without circular imports:
 *   A4 (`BotPolicyPort`) -> A1 (`ThreadService` / `ThreadReadPort`)
 *     -> A3 (`EvidenceService` / `ContextManifestPort`) -> A2 (`HomeService`)
 *
 * Registers all 4 domain route sets + `GET /api/plane1/ip01/wb30/operations/:id`
 * (32 collision-free routes total) onto a single `Wb30RouterRegistry`, with optional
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

export const WB30_ASSEMBLY_ORDER = Object.freeze([
  'directory',
  'thread',
  'evidence',
  'home',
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

const DEFAULT_EMPTY_KNOWLEDGE_PORT: KnowledgeRefPort = Object.freeze({
  async listConfirmedKnowledge() {
    return wb30Ok(Object.freeze([]));
  },
});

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
}

export interface Wb30DispatchRequest {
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
 * Instantiates the complete Wave A1-A4 WB30 runtime strictly in Codex order:
 *   A4 (Directory / BotPolicyPort) -> A1 (Thread / ThreadReadPort)
 *     -> A3 (Evidence / ContextManifestPort) -> A2 (Home)
 * and registers all domain routes + `GET /api/plane1/ip01/wb30/operations/:id`.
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
  // - Nested calls on the same async call chain join the active outer tx atomically.
  // - Outermost commit atomically flushes `stateFile` when persistent storage is enabled.
  const activeTxStorage = new AsyncLocalStorage<Wb30TransactionContext>();
  const reentrantTransactionRunner: TransactionRunnerPort = {
    async runInTransaction<T>(fn: (tx: Wb30TransactionContext) => Promise<T>): Promise<T> {
      const existing = activeTxStorage.getStore();
      if (existing) {
        return fn(existing);
      }
      const outcome = await host.transactionRunner.runInTransaction(async (tx) =>
        activeTxStorage.run(tx, () => fn(tx)),
      );
      if (persistenceArmed && stateFile) {
        flushSnapshot();
      }
      return outcome;
    },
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
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    store: directoryStore,
    onRevokeBotDelegations: options?.onRevokeBotDelegations,
    verifyResumeAuthorization: options?.verifyResumeAuthorization,
  });

  // Late-bound A3 reference used strictly at call time so module assembly remains acyclic (A4 -> A1 -> A3 -> A2).
  let evidenceRef: EvidenceService | null = null;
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

  // 2. Wave A1 · THREAD (`ThreadService` & `ThreadReadPort`)
  const restoredThread = host.getRestoredSliceSnapshot('wb30-thread') as
    | Wb30ThreadSnapshot
    | undefined;
  const thread = createThreadService({
    authorize,
    operationStore: host.operationStore,
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    botPolicy: directory.botPolicyPort,
    contextManifest: contextManifestDelegate,
    offlineExecutor: host.executor,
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

  // 3. Wave A3 · EVIDENCE (`EvidenceService` & `ContextManifestPort`)
  const restoredEvidence = host.getRestoredSliceSnapshot('wb30-evidence');
  const evidence = createEvidenceService({
    authorize,
    operationStore: host.operationStore,
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    threadReadPort: thread.readPort,
    knowledgeRefPort: options?.knowledgeRefPort ?? DEFAULT_EMPTY_KNOWLEDGE_PORT,
    projectAccessPort: options?.projectAccessPort,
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
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: reentrantTransactionRunner,
    threadReadPort: thread.readPort,
  });

  // Register core operation terminal-state lookup + all 4 Wave A slices onto the single registry.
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

  persistenceArmed = true;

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

    const result = await matched.spec.handler({
      method: upper as Wb30HttpMethod,
      pathname: request.pathname,
      params: matched.params,
      query: queryResult.data,
      body: request.body,
      actor: request.actor,
    });

    if (stateFile && upper !== 'GET') {
      flushSnapshot();
    }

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
    directory,
    botPolicyPort: directory.botPolicyPort,
    thread,
    threadReadPort: thread.readPort,
    evidence,
    contextManifestPort: evidence.contextManifestPort,
    home,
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
