import { Pool, type PoolClient } from 'pg';
import type { ExecutionMode, Session } from '@contracts/identity';
import {
  CorePersistenceUnavailableError,
  DurableVersionConflictError,
  ensureCorePersistenceSchema,
  pgAcquireIdempotencyAdvisoryLock,
  pgAppendControlEpoch,
  pgAppendDualDeviceLateStaleResult,
  pgAssertApprovalReplayStillValid,
  pgAssertDeliverableDraftMutableForApproval,
  pgAssertDeliverableDraftMutableForRedraft,
  pgAssertDeliverableDraftMutableForReturn,
  pgAssertDualDeviceDecisionMutable,
  pgAssertOpportunityEvidenceVersion,
  pgCascadeInvalidateDualDeviceResources,
  pgEnsureBaseEntities,
  pgFetchCoreStateWatermark,
  pgFinalizeCommandIdempotency,
  pgInsertApprovalReceipt,
  pgInsertArtifactDownloadReceipt,
  pgInsertOpportunityEvidence,
  pgLoadCoreSnapshotRepeatableRead,
  pgLockReleaseForUpdate,
  pgMarkCommandIdempotencyFailed,
  pgReleaseCommandIdempotencyInFlight,
  pgReserveCommandIdempotencyInFlight,
  pgUpsertArtifact,
  pgUpsertCommandIdempotency,
  pgUpsertConversation,
  pgUpsertDeliverableDraft,
  pgUpsertDeviceTrustSession,
  pgUpsertDualDeviceDecisionResource,
  pgUpsertInboxItem,
  pgUpsertOpportunityState,
  pgUpsertRelease,
  pgUpsertSession,
  type PersistedApprovalReceiptRow,
  type PersistedArtifactReceiptRow,
  type PersistedArtifactRow,
  type PersistedDeliverableDraftRow,
  type PersistedDeviceTrustSessionRow,
  type PersistedIdempotencyRow,
  type PersistedInboxRow,
  type PersistedOpportunityEvidenceRow,
  type PersistedReleaseRow,
  type PgIdempotencyAdvisoryLockHandle,
  type PgQueryable,
  type PgReserveIdempotencyResult,
} from '@/storage/core-state-pg';
import {
  getArtifactVault,
  type ArtifactVaultService,
  type DownloadReceiptRecord,
  type StoredArtifactEntry,
} from '@/artifacts';
import {
  getReleaseStore,
  type ManagedReleaseRecord,
  type ReleaseStore,
} from '@/domain/releases';
import {
  getDeliverableStore,
  type DeliverableStore,
  type ManagedDeliverableDraft,
  type ServerApprovalReceipt,
} from '@/domain/marketing';
import {
  getModelSwitchCoordinator,
  getMultiTurnEngine,
  type ConversationThread,
} from '@/domain/conversations';
import {
  getDeviceTrustService,
  type DeviceTrustPolicyService,
  type LateStaleResultRecord,
  type SubmitDualDeviceDecisionResult,
  type VersionedDecisionResource,
} from '@/policy/device-trust';
import {
  getOrCreateAppPool,
  isServingRuntimeMode,
  resolveLivePgDatabaseUrl,
} from './integrated-adapters';
import { apiErrorResponse } from './errors';
import {
  getRuntimeState,
  type RuntimeInboxItem,
  type RuntimeState,
  type StoredIdempotencyRecord,
} from './runtime-state';

export { CorePersistenceUnavailableError, DurableVersionConflictError };

interface HydrationRecord {
  releaseStore: ReleaseStore;
  deliverableStore: DeliverableStore;
  vault: ArtifactVaultService;
  deviceService: DeviceTrustPolicyService;
  lastWatermark: string | null;
  inFlightRefresh: Promise<void> | null;
  refreshSeq: number;
}

const hydratedByRuntime = new WeakMap<RuntimeState, HydrationRecord>();
const publishGenerationByRuntime = new WeakMap<RuntimeState, number>();
const ensuredBaseRowsByPool = new WeakSet<Pool>();
const advisoryLockPoolByAppPool = new WeakMap<Pool, Pool>();

/**
 * Attempt 5b: Dedicated session-advisory-lock pool paired 1:1 with each business `appPool`.
 * Holding a session-level PG advisory lock across long-running external BYOS/BYOK turns
 * MUST NEVER consume slots of the 12-slot business `appPool` (otherwise 12 concurrent turns
 * or an 11/12 saturated pool would self-deadlock when opening the commit/audit transaction!).
 * Paired `appPool.end()` cleanly drains and closes this advisory-lock pool too.
 */
function getOrCreateAdvisoryLockPool(appPool: Pool): Pool {
  const existing = advisoryLockPoolByAppPool.get(appPool);
  if (existing && !existing.ended && !existing.ending) {
    return existing;
  }
  const opts = (appPool as unknown as { options?: Record<string, unknown> })
    .options;
  const lockPool = new Pool({
    ...(opts ?? {}),
    max: 16,
    idleTimeoutMillis: 1_000,
    allowExitOnIdle: true,
    application_name: 'opcorbit-idempotency-advisory-lock',
  });
  lockPool.on('error', () => {
    // Broken lock sockets are destroyed via client.release(true); PG drops session locks automatically.
  });
  advisoryLockPoolByAppPool.set(appPool, lockPool);

  const origEnd = appPool.end.bind(appPool);
  appPool.end = (async () => {
    try {
      await origEnd();
    } finally {
      if (!lockPool.ended && !lockPool.ending) {
        await lockPool.end().catch(() => {});
      }
    }
  }) as typeof appPool.end;

  return lockPool;
}

function getPublishGeneration(runtime: RuntimeState): number {
  return publishGenerationByRuntime.get(runtime) ?? 0;
}

export function bumpCorePublishGeneration(runtime: RuntimeState): number {
  const next = getPublishGeneration(runtime) + 1;
  publishGenerationByRuntime.set(runtime, next);
  const rec = hydratedByRuntime.get(runtime);
  if (rec) {
    rec.lastWatermark = null;
  }
  return next;
}

function isPersistentCoreRequired(runtime: RuntimeState): boolean {
  const isTestRuntime =
    process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
  if (isTestRuntime && runtime.pgHooks.allowInMemoryAuditForTesting === true) {
    return false;
  }
  return Boolean(
    runtime.pgHooks.appPool ||
      runtime.pgHooks.requirePgL0FastPath ||
      isServingRuntimeMode(),
  );
}

/**
 * Resolves the live PostgreSQL 18 pool for core business state persistence.
 * - Returns `null` ONLY in non-serving in-memory unit tests without DATABASE_URL.
 * - Throws `CorePersistenceUnavailableError` (503) in serving mode or when PG
 *   is configured/required but unavailable (ZERO silent fallback to in-memory Maps).
 */
export function resolveCorePersistencePool(
  runtime: RuntimeState = getRuntimeState(),
  options?: { allowUnconfiguredInServingMode?: boolean },
): Pool | null {
  if (runtime.pgHooks.appPool) {
    if (runtime.pgHooks.appPool instanceof Pool) {
      return runtime.pgHooks.appPool;
    }
    return null;
  }
  if (runtime.pgHooks.disablePgFastPath) {
    if (
      !options?.allowUnconfiguredInServingMode &&
      isPersistentCoreRequired(runtime)
    ) {
      throw new CorePersistenceUnavailableError(
        'PG_CORE_PERSISTENCE_UNAVAILABLE: Serving mode requires durable PostgreSQL 18 persistence; fast-path/pool disabled',
      );
    }
    return null;
  }

  const isTestRuntime =
    process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
  if (
    isTestRuntime &&
    !isServingRuntimeMode() &&
    !runtime.pgHooks.databaseUrl &&
    !runtime.pgHooks.requirePgL0FastPath
  ) {
    return null;
  }

  const dbUrl = resolveLivePgDatabaseUrl(runtime.pgHooks);
  if (!dbUrl) {
    if (
      !options?.allowUnconfiguredInServingMode &&
      isPersistentCoreRequired(runtime)
    ) {
      throw new CorePersistenceUnavailableError(
        'PG_CORE_PERSISTENCE_UNAVAILABLE: Serving mode requires PostgreSQL 18 DATABASE_URL; refusing silent in-memory fallback',
      );
    }
    return null;
  }

  const poolRef = getOrCreateAppPool(runtime.pgHooks);
  if (!poolRef) {
    throw new CorePersistenceUnavailableError(
      'PG_CORE_PERSISTENCE_UNAVAILABLE: DATABASE_URL is configured but PostgreSQL 18 pool could not be initialized',
    );
  }
  return poolRef.pool;
}

function wrapPgError(op: string, err: unknown): Error {
  if (
    err instanceof CorePersistenceUnavailableError ||
    err instanceof DurableVersionConflictError
  ) {
    return err;
  }
  const pgCode =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  if (pgCode === '23505') {
    return new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `PostgreSQL 18 unique constraint conflict during ${op}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return new CorePersistenceUnavailableError(
    `PG_CORE_PERSISTENCE_UNAVAILABLE: PostgreSQL 18 ${op} failed (${err instanceof Error ? err.message : String(err)}); refusing silent in-memory fallback`,
    { cause: err },
  );
}

/**
 * Maps PG18 persistence unavailability (503) and durable optimistic-lock
 * conflicts (409/412) to structured HTTP responses (never uncaught 500s).
 */
export function mapCorePersistenceErrorToResponse(
  err: unknown,
  requestId: string,
  operationId?: string | null,
) {
  if (err instanceof CorePersistenceUnavailableError) {
    return apiErrorResponse({
      status: 503,
      code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message: err.message,
      requestId,
      operationId,
      headers: { 'x-opcorbit-error-reason': 'PG_CORE_PERSISTENCE_UNAVAILABLE' },
    });
  }
  if (err instanceof DurableVersionConflictError) {
    return apiErrorResponse({
      status: err.status,
      code: err.code,
      message: err.message,
      requestId,
      operationId,
    });
  }
  return null;
}

async function ensureBaseRows(
  queryable: PgQueryable,
  runtime: RuntimeState,
): Promise<void> {
  const isPool = typeof (queryable as { release?: unknown }).release !== 'function';
  if (isPool) {
    const pool = queryable as Pool;
    if (ensuredBaseRowsByPool.has(pool)) {
      return;
    }
    await ensureCorePersistenceSchema(pool);
  }
  const opps = Array.from(runtime.opportunities.values()).map((o) => ({
    opportunityId: o.opportunityId,
    tenantId: o.tenantId,
    projectId: o.projectId,
    codeName: o.codeName,
    title: o.title,
    evidenceVersion: o.evidenceVersion,
    policyEpoch: o.policyEpoch,
    buyerVerified: o.buyerVerified,
  }));
  const payload = {
    tenant: runtime.tenant,
    actors: runtime.getAllActors(),
    opportunities: opps,
  };
  if (isPool) {
    const pool = queryable as Pool;
    const client = await pool.connect();
    try {
      await pgEnsureBaseEntities(client, payload);
      ensuredBaseRowsByPool.add(pool);
    } finally {
      client.release();
    }
  } else {
    await pgEnsureBaseEntities(queryable, payload);
  }
}

function toPersistedReleaseRow(
  managed: ManagedReleaseRecord,
): PersistedReleaseRow {
  return {
    record: managed.record,
    version: managed.version,
    visibleToOperator: managed.visibleToOperator,
    stage03Checklist: managed.stage03Checklist,
    sodMode: managed.sodMode,
    sodAuditTrail: managed.sodAuditTrail,
    revocationReason: managed.revocationReason,
    controlEpoch: managed.controlEpoch ?? 1,
    serverReceiptId: managed.serverReceiptId ?? null,
  };
}

function toPersistedArtifactRow(
  entry: StoredArtifactEntry,
): PersistedArtifactRow {
  return {
    record: entry.record,
    bytes: entry.bytes,
    visibleToOperator: entry.visibleToOperator,
    originalReleaseEpoch: entry.originalReleaseEpoch,
    controlEpoch: entry.controlEpoch,
    sessionId: entry.sessionId,
    supersededByArtifactId: entry.supersededByArtifactId,
    revokedAt: entry.revokedAt,
    revocationReason: entry.revocationReason,
  };
}

function toPersistedDraftRow(
  draft: ManagedDeliverableDraft,
): PersistedDeliverableDraftRow {
  return {
    record: draft.record,
    markdown: draft.markdown,
    visibleToOperator: draft.visibleToOperator,
    priorDraftId: draft.priorDraftId,
    revisionIntent: draft.revisionIntent,
    requiredChanges: draft.requiredChanges,
    approvalDecision: draft.approvalDecision,
    approvalReceiptId: draft.approvalDecision?.receiptId ?? null,
    approvedControlEpoch: draft.approvalDecision?.controlEpoch ?? null,
    approvedAt: draft.approvalDecision?.approvedAt ?? null,
  };
}

async function ensureReleaseParentPersisted(
  queryable: PgQueryable,
  releaseId: string,
): Promise<void> {
  const releaseStore = getReleaseStore();
  const managed = releaseStore.releases.get(releaseId);
  if (!managed) return;
  await pgUpsertRelease(queryable, toPersistedReleaseRow(managed));
}

export interface CorePersistenceTx {
  readonly client: PoolClient;
  reserveIdempotencyInFlight(params: {
    tenantId: string;
    actorId: string;
    scope: string;
    idempotencyKey: string;
    operationId: string | null;
    paramsHash: string;
    expectedVersion?: number;
    createdAt?: string;
  }): Promise<PgReserveIdempotencyResult>;
  finalizeIdempotency(record: StoredIdempotencyRecord): Promise<void>;
  assertApprovalReplayStillValid(params: {
    tenantId: string;
    opportunityId?: string | null;
    expectedControlEpoch: number;
    expectedExactOpportunityEpoch?: number | null;
    draftId?: string | null;
    releaseId?: string | null;
    dualDeviceResourceType?: string | null;
    dualDeviceResourceId?: string | null;
    replayedApprovalSigned?: boolean;
    replayedDecisionId?: string | null;
    replayedVersion?: number | null;
    replayedStatus?: string | null;
  }): Promise<void>;
  cascadeInvalidateDualDeviceResources(params: {
    tenantId: string;
    releaseIds: readonly string[];
    draftIds: readonly string[];
    controlEpoch: number;
    updatedAt: string;
  }): Promise<void>;
  lockReleaseForUpdate(
    releaseId: string,
  ): Promise<{ status: string; version: number } | null>;
  assertDeliverableDraftMutableForApproval(
    draftId: string,
    expectedVersion: number,
  ): Promise<{ version: number; status: string; approvalReceiptId: string | null } | null>;
  assertDeliverableDraftMutableForReturn(
    draftId: string,
    expectedVersion: number,
  ): Promise<{ version: number; status: string } | null>;
  assertDeliverableDraftMutableForRedraft(
    draftId: string,
    expectedVersion: number,
  ): Promise<{ version: number; status: string } | null>;
  assertOpportunityEvidenceVersion(
    opportunityId: string,
    expectedEvidenceVersion: number,
  ): Promise<{ evidenceVersion: number; buyerVerified: boolean } | null>;
  assertDualDeviceDecisionMutable(
    tenantId: string,
    resourceType: VersionedDecisionResource['resourceType'],
    resourceId: string,
    expectedVersion: number,
  ): Promise<{ version: number; status: string } | null>;
  upsertSession(
    session: Session,
    explicitAuthorizedMode?: ExecutionMode | null,
  ): Promise<void>;
  upsertDeviceTrustSession(row: PersistedDeviceTrustSessionRow): Promise<void>;
  appendControlEpoch(params: {
    tenantId: string;
    opportunityId: string | null;
    epochValue: number;
    actorId: string;
    reason: string;
  }): Promise<void>;
  upsertOpportunity(
    opp: {
      opportunityId: string;
      tenantId: string;
      projectId: string;
      codeName: string;
      title: string;
      evidenceVersion: number;
      policyEpoch: number;
      buyerVerified: boolean;
      updatedAt: string;
    },
    options?: { expectedEvidenceVersion?: number },
  ): Promise<void>;
  insertOpportunityEvidence(ev: PersistedOpportunityEvidenceRow): Promise<void>;
  upsertInboxItem(item: RuntimeInboxItem, readAt?: string | null): Promise<void>;
  upsertRelease(managed: ManagedReleaseRecord): Promise<void>;
  upsertArtifact(
    entry: StoredArtifactEntry,
    options?: { skipParentReleaseUpsert?: boolean },
  ): Promise<void>;
  insertArtifactReceipt(receipt: DownloadReceiptRecord): Promise<void>;
  upsertDeliverableDraft(
    draft: ManagedDeliverableDraft,
    options?: {
      enforceMonotonicUpdate?: boolean;
      stagedArtifactEntry?: StoredArtifactEntry | null;
      skipParentReleaseUpsert?: boolean;
    },
  ): Promise<void>;
  insertApprovalReceipt(
    receipt: ServerApprovalReceipt,
    options?: { skipParentReleaseUpsert?: boolean },
  ): Promise<void>;
  upsertConversation(
    thread: ConversationThread,
    options?: {
      expectedPreviousVersion?: number;
      isCreate?: boolean;
      switchHistory?: ReturnType<ReturnType<typeof getModelSwitchCoordinator>['getSwitchHistory']>;
      leafReceipts?: ReturnType<ReturnType<typeof getModelSwitchCoordinator>['getLeafReceipts']>;
      preservedSnapshots?: ReturnType<ReturnType<typeof getMultiTurnEngine>['getPreservedSnapshots']>;
    },
  ): Promise<void>;
  upsertIdempotency(record: StoredIdempotencyRecord): Promise<void>;
  upsertDualDeviceDecisionResource(
    resource: VersionedDecisionResource,
    opReplayCache?: Record<
      string,
      { paramsHash: string; result: SubmitDualDeviceDecisionResult }
    >,
    options?: { expectedPreviousVersion?: number; isInitialCreate?: boolean },
  ): Promise<void>;
  appendDualDeviceLateStaleResult(params: {
    tenantId: string;
    resourceType: VersionedDecisionResource['resourceType'];
    resourceId: string;
    expectedVersion: number;
    newRecord: LateStaleResultRecord;
    initialResource?: VersionedDecisionResource;
    updatedAt: string;
  }): Promise<LateStaleResultRecord[]>;
}

function buildCorePersistenceTx(
  client: PoolClient,
  runtime: RuntimeState,
): CorePersistenceTx {
  return {
    client,
    reserveIdempotencyInFlight: async (params) => {
      const localKey = `${params.tenantId}::${params.actorId}::${params.scope}::${params.idempotencyKey}`;
      const res = await pgReserveCommandIdempotencyInFlight(client, {
        ...params,
        runtimeBootId: runtime.runtimeBootId,
        isLocallyInFlight: runtime.isLocalPgInFlight(localKey),
      });
      if (res.kind === 'reconciled_orphan_failed') {
        throw new DurableVersionConflictError(
          409,
          'CONFLICT_PARAMS_OR_INVALIDATED',
          res.message,
        );
      }
      return res;
    },
    finalizeIdempotency: (record) =>
      pgFinalizeCommandIdempotency(client, {
        tenantId: record.tenantId,
        actorId: record.actorId,
        scope: record.scope,
        idempotencyKey: record.idempotencyKey,
        operationId: record.operationId,
        paramsHash: record.paramsHash,
        expectedVersion: record.expectedVersion,
        outcomeStatus: record.outcomeStatus ?? 'completed',
        runId: record.runId ?? null,
        auditEventId: record.auditEventId ?? null,
        status: record.status,
        body: record.body,
        etagVersion: record.etagVersion,
        createdAt: record.createdAt,
      }),
    assertApprovalReplayStillValid: (params) =>
      pgAssertApprovalReplayStillValid(client, params),
    cascadeInvalidateDualDeviceResources: (params) =>
      pgCascadeInvalidateDualDeviceResources(client, params),
    lockReleaseForUpdate: (releaseId) =>
      pgLockReleaseForUpdate(client, releaseId),
    assertDeliverableDraftMutableForApproval: (draftId, expectedVersion) =>
      pgAssertDeliverableDraftMutableForApproval(client, draftId, expectedVersion),
    assertDeliverableDraftMutableForReturn: (draftId, expectedVersion) =>
      pgAssertDeliverableDraftMutableForReturn(client, draftId, expectedVersion),
    assertDeliverableDraftMutableForRedraft: (draftId, expectedVersion) =>
      pgAssertDeliverableDraftMutableForRedraft(client, draftId, expectedVersion),
    assertOpportunityEvidenceVersion: (opportunityId, expectedEvidenceVersion) =>
      pgAssertOpportunityEvidenceVersion(
        client,
        opportunityId,
        expectedEvidenceVersion,
      ),
    assertDualDeviceDecisionMutable: (
      tenantId,
      resourceType,
      resourceId,
      expectedVersion,
    ) =>
      pgAssertDualDeviceDecisionMutable(
        client,
        tenantId,
        resourceType,
        resourceId,
        expectedVersion,
      ),
    upsertSession: (session, explicitAuthorizedMode = null) =>
      pgUpsertSession(client, session, explicitAuthorizedMode),
    upsertDeviceTrustSession: (row) => pgUpsertDeviceTrustSession(client, row),
    appendControlEpoch: (params) => pgAppendControlEpoch(client, params),
    upsertOpportunity: (opp, options) =>
      pgUpsertOpportunityState(client, opp, options),
    insertOpportunityEvidence: (ev) => pgInsertOpportunityEvidence(client, ev),
    upsertInboxItem: (item, readAt = null) =>
      pgUpsertInboxItem(client, { ...item, approvalSigned: false, readAt }),
    upsertRelease: (managed) =>
      pgUpsertRelease(client, toPersistedReleaseRow(managed)),
    upsertArtifact: async (entry, options) => {
      if (!options?.skipParentReleaseUpsert) {
        await ensureReleaseParentPersisted(client, entry.record.releaseId);
      }
      await pgUpsertArtifact(client, toPersistedArtifactRow(entry));
    },
    insertArtifactReceipt: async (receipt) => {
      await ensureReleaseParentPersisted(client, receipt.releaseId);
      const entry = getArtifactVault().getEntrySnapshot(receipt.artifactId);
      if (entry) {
        await pgUpsertArtifact(client, toPersistedArtifactRow(entry));
      }
      const row: PersistedArtifactReceiptRow = {
        serverReleaseReceiptId: receipt.serverReleaseReceiptId,
        artifactId: receipt.artifactId,
        releaseId: receipt.releaseId,
        tenantId: receipt.tenantId,
        projectId: receipt.projectId,
        requestedByActorId: receipt.requestedByActorId,
        serverReleasedSha256: receipt.serverReleasedSha256,
        byteLength: receipt.byteLength,
        originalReleaseEpoch: receipt.originalReleaseEpoch,
        sessionId: receipt.sessionId,
        issuedAt: receipt.issuedAt,
      };
      await pgInsertArtifactDownloadReceipt(client, row);
    },
    upsertDeliverableDraft: async (draft, options) => {
      // Canonical lock order (Grok P1-9): release parent BEFORE draft & artifact!
      // Insert/upsert artifact BEFORE deliverable_drafts to satisfy FK deliverable_drafts.artifact_id -> artifacts(id).
      if (!options?.skipParentReleaseUpsert) {
        await ensureReleaseParentPersisted(client, draft.record.releaseId);
      }
      const artEntry =
        options?.stagedArtifactEntry ??
        (draft.record.artifactId
          ? getArtifactVault().getEntrySnapshot(draft.record.artifactId)
          : null);
      if (artEntry) {
        await pgUpsertArtifact(client, toPersistedArtifactRow(artEntry));
      }
      await pgUpsertDeliverableDraft(client, toPersistedDraftRow(draft), options);
    },
    insertApprovalReceipt: async (receipt, options) => {
      if (!options?.skipParentReleaseUpsert) {
        await ensureReleaseParentPersisted(client, receipt.releaseId);
      }
      const row: PersistedApprovalReceiptRow = { ...receipt };
      await pgInsertApprovalReceipt(client, row);
    },
    upsertConversation: async (thread, options) => {
      const coordinator = getModelSwitchCoordinator(runtime.conversations);
      const engine = getMultiTurnEngine(runtime.conversations);
      await pgUpsertConversation(
        client,
        {
          thread,
          switchHistory:
            options?.switchHistory ??
            coordinator.getSwitchHistory(thread.conversationId),
          leafReceipts:
            options?.leafReceipts ??
            coordinator.getLeafReceipts(thread.conversationId),
          preservedSnapshots:
            options?.preservedSnapshots ??
            engine.getPreservedSnapshots(thread.conversationId),
        },
        {
          expectedPreviousVersion: options?.expectedPreviousVersion,
          isCreate: options?.isCreate,
        },
      );
    },
    upsertIdempotency: (record) =>
      pgUpsertCommandIdempotency(client, {
        tenantId: record.tenantId,
        actorId: record.actorId,
        scope: record.scope,
        idempotencyKey: record.idempotencyKey,
        operationId: record.operationId,
        paramsHash: record.paramsHash,
        expectedVersion: record.expectedVersion,
        outcomeStatus: record.outcomeStatus ?? 'completed',
        runId: record.runId ?? null,
        auditEventId: record.auditEventId ?? null,
        status: record.status,
        body: record.body,
        etagVersion: record.etagVersion,
        createdAt: record.createdAt,
      }),
    upsertDualDeviceDecisionResource: (
      resource,
      opReplayCache = {},
      options,
    ) =>
      pgUpsertDualDeviceDecisionResource(
        client,
        resource,
        opReplayCache,
        options,
      ),
    appendDualDeviceLateStaleResult: (params) =>
      pgAppendDualDeviceLateStaleResult(client, params),
  };
}

/**
 * Attempt 3 P0-A2: Reserve PG18 command_idempotency BEFORE executing an external
 * or streaming conversation turn so duplicate requests immediately replay the
 * persisted winner without executing a second turn or mutating state!
 */
export async function reservePgIdempotencyBeforeExecution(
  runtime: RuntimeState,
  params: {
    tenantId: string;
    actorId: string;
    scope: string;
    idempotencyKey: string;
    operationId: string | null;
    paramsHash: string;
    expectedVersion?: number;
    createdAt?: string;
    externalExecutionMayHaveStarted?: boolean;
  },
): Promise<
  | { enabled: false }
  | {
      enabled: true;
      kind: 'reserved';
      advisoryLock: PgIdempotencyAdvisoryLockHandle;
      releaseAdvisoryLock: () => Promise<void>;
    }
  | { enabled: true; kind: 'replay'; record: PersistedIdempotencyRow }
> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return { enabled: false };
  const localKey = `${params.tenantId}::${params.actorId}::${params.scope}::${params.idempotencyKey}`;

  // Attempt 5b: Same-process in-flight fast guard BEFORE acquiring PG advisory lock
  if (runtime.isLocalPgInFlight(localKey)) {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      'IDEMPOTENCY_IN_FLIGHT: Request with this Idempotency-Key is already in flight',
    );
  }

  let advisoryLock: PgIdempotencyAdvisoryLockHandle | null = null;
  try {
    await ensureCorePersistenceSchema(pool);
    const lockPool = getOrCreateAdvisoryLockPool(pool);
    const lockAttempt = await pgAcquireIdempotencyAdvisoryLock(lockPool, {
      tenantId: params.tenantId,
      actorId: params.actorId,
      scope: params.scope,
      idempotencyKey: params.idempotencyKey,
    });
    if (!lockAttempt.acquired) {
      // Another live worker in the cluster holds this session advisory lock right now!
      // NEVER touch or mutate command_idempotency — return 409 IDEMPOTENCY_IN_FLIGHT!
      throw new DurableVersionConflictError(
        409,
        'CONFLICT_PARAMS_OR_INVALIDATED',
        'IDEMPOTENCY_IN_FLIGHT: Request with this Idempotency-Key is currently in flight in another live worker',
      );
    }
    advisoryLock = lockAttempt;
  } catch (err) {
    throw wrapPgError('advisoryLock', err);
  }

  // Attempt 5c (Codex R7-1): Execute reservation & orphan-reconciliation transaction
  // DIRECTLY ON `advisoryLock.client` (the exact PostgreSQL backend session holding the
  // session advisory lock!). If the lock socket drops before or during reservation, PG
  // kills the session simultaneously — making it physically impossible for a disconnected
  // worker to mutate another live worker's `in_flight` row!
  let inTx = false;
  let committedReconciledError: DurableVersionConflictError | null = null;
  let handoffLockToCaller = false;
  try {
    if (!advisoryLock.isHeld()) {
      throw new CorePersistenceUnavailableError(
        'PG_ADVISORY_LOCK_LOST: Advisory lock connection dropped before reservation',
      );
    }
    // Attempt 5d Fix 4 (Codex R8 R8-2): Set `inTx = true` BEFORE `BEGIN` so any
    // client `query_timeout` during `BEGIN` still runs `ROLLBACK` / `markBroken()`.
    inTx = true;
    await advisoryLock.client.query('BEGIN');
    await ensureBaseRows(advisoryLock.client, runtime);
    const res = await pgReserveCommandIdempotencyInFlight(advisoryLock.client, {
      ...params,
      runtimeBootId: runtime.runtimeBootId,
      isLocallyInFlight: runtime.isLocalPgInFlight(localKey),
      externalExecutionMayHaveStarted:
        params.externalExecutionMayHaveStarted ?? true,
      advisoryLockHeldByCaller: true,
    });
    await advisoryLock.client.query('COMMIT');
    inTx = false;
    if (!advisoryLock.isHeld()) {
      // Attempt 5d Fix 5 (Grok R8 P2-1): If lock dropped right after COMMIT before handoff
      // (0 external calls started!), run best-effort boot-fenced delete of our unexecuted
      // `in_flight` row so client can safely retry with the same Idempotency-Key!
      if (res.kind === 'reserved') {
        await releasePgIdempotencyInFlight(runtime, {
          tenantId: params.tenantId,
          actorId: params.actorId,
          scope: params.scope,
          idempotencyKey: params.idempotencyKey,
          operationId: params.operationId,
        });
      }
      throw new CorePersistenceUnavailableError(
        'PG_ADVISORY_LOCK_LOST: Advisory lock connection dropped during reservation',
      );
    }
    if (res.kind === 'reconciled_orphan_failed') {
      committedReconciledError = new DurableVersionConflictError(
        409,
        'CONFLICT_PARAMS_OR_INVALIDATED',
        res.message,
      );
      throw committedReconciledError;
    }
    if (res.kind === 'reserved') {
      runtime.markLocalPgInFlight(localKey);
      handoffLockToCaller = true;
      return {
        enabled: true,
        kind: 'reserved',
        advisoryLock,
        releaseAdvisoryLock: advisoryLock.release,
      };
    }
    return { enabled: true, kind: 'replay', record: res.record };
  } catch (err) {
    if (committedReconciledError && err === committedReconciledError) {
      throw err;
    }
    if (inTx) {
      if (advisoryLock.isHeld()) {
        try {
          await advisoryLock.client.query('ROLLBACK');
        } catch {
          advisoryLock.markBroken();
        }
      } else {
        advisoryLock.markBroken();
      }
    }
    throw wrapPgError('reserveIdempotency', err);
  } finally {
    if (!handoffLockToCaller) {
      await advisoryLock.release();
    }
  }
}

export async function releasePgIdempotencyInFlight(
  runtime: RuntimeState,
  params: {
    tenantId: string;
    actorId?: string;
    scope: string;
    idempotencyKey: string;
    operationId?: string | null;
  },
): Promise<void> {
  if (params.actorId) {
    runtime.unmarkLocalPgInFlight(
      `${params.tenantId}::${params.actorId}::${params.scope}::${params.idempotencyKey}`,
    );
  }
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await pgReleaseCommandIdempotencyInFlight(pool, {
      ...params,
      runtimeBootId: runtime.runtimeBootId,
    });
  } catch {
    // best-effort cleanup on abort/503 rollback
  }
}

export async function markPgIdempotencyFailed(
  runtime: RuntimeState,
  params: {
    tenantId: string;
    actorId: string;
    scope: string;
    idempotencyKey: string;
    paramsHash: string;
    expectedVersion?: number;
    outcomeStatus?: 'failed' | 'outcome_unknown';
    statusCode: number;
    body: Record<string, unknown>;
    runId?: string | null;
    auditEventId?: string | null;
  },
): Promise<boolean> {
  runtime.unmarkLocalPgInFlight(
    `${params.tenantId}::${params.actorId}::${params.scope}::${params.idempotencyKey}`,
  );
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return false;
  try {
    const res = await pgMarkCommandIdempotencyFailed(pool, {
      ...params,
      runtimeBootId: runtime.runtimeBootId,
    });
    return res.updated;
  } catch {
    // best-effort cleanup when PG itself is temporarily down; orphaned in_flight
    // rows are reconciled atomically on retry via runtimeBootId ownership!
    return false;
  }
}

/**
 * P0-B + Codex P1-01: Executes ALL durability mutations for a command inside ONE
 * single PostgreSQL 18 `BEGIN ... COMMIT` transaction on a single `PoolClient`.
 * - `pool.connect()` is strictly inside `try/catch` so connection failures map to 503.
 * - Rolls back atomically and throws `CorePersistenceUnavailableError` (503)
 *   or `DurableVersionConflictError` (409/412) on any failure.
 */
export async function withCorePersistenceTransaction(
  runtime: RuntimeState,
  fn: (tx: CorePersistenceTx) => Promise<void>,
): Promise<boolean> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return false;
  let client: PoolClient | null = null;
  try {
    await ensureCorePersistenceSchema(pool);
    client = await pool.connect();
    await client.query('BEGIN');
    await ensureBaseRows(client, runtime);
    const tx = buildCorePersistenceTx(client, runtime);
    await fn(tx);
    await client.query('COMMIT');
    // Consensus P1-A (Codex B1 + Grok P1-1):
    // Increment publishGeneration AND invalidate cached watermark (`null`) instead of
    // pinning live DB watermark — prevents swallowing Process B's concurrent commits AND
    // blocks any in-flight pre-commit hydration from clobbering this newly committed write!
    bumpCorePublishGeneration(runtime);
    return true;
  } catch (err) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error
      }
    }
    throw wrapPgError('transaction', err);
  } finally {
    client?.release();
  }
}

/**
 * Hydrates ALL core server state from PostgreSQL 18 using a SINGLE
 * `REPEATABLE READ` consistent snapshot across all tables (P0-D).
 * - P0-A: `allowUnconfiguredInServingMode` defaults strictly to `false`.
 * - Codex P1-01: On post-warmup calls, checks PG18 watermark liveness FIRST so
 *   PG-down immediately fails closed 503 and cross-process commits refresh immediately.
 */
export async function ensureCoreStateHydratedFromPg(
  runtime: RuntimeState = getRuntimeState(),
  options?: { force?: boolean; allowUnconfiguredInServingMode?: boolean },
): Promise<boolean> {
  const pool = resolveCorePersistencePool(runtime, {
    allowUnconfiguredInServingMode:
      options?.allowUnconfiguredInServingMode ?? false,
  });
  if (!pool) {
    return false;
  }

  const deliverableStore = getDeliverableStore();
  const releaseStore = getReleaseStore();
  const vault = getArtifactVault();
  const deviceService = getDeviceTrustService();
  const tenantId = runtime.tenant.tenantId;

  let record = hydratedByRuntime.get(runtime);
  if (
    !record ||
    record.releaseStore !== releaseStore ||
    record.deliverableStore !== deliverableStore ||
    record.vault !== vault ||
    record.deviceService !== deviceService
  ) {
    record = {
      releaseStore,
      deliverableStore,
      vault,
      deviceService,
      lastWatermark: null,
      inFlightRefresh: null,
      refreshSeq: 0,
    };
    hydratedByRuntime.set(runtime, record);
  }

  // Attempt 5 Fix 1 (Codex R5 Point 5) + Attempt 4 Point 5 (Codex R4 B1 + Grok R4 P1-3 + P2-1):
  // Unconditional single-flight serialized hydration loop per runtime (BOTH normal AND `{ force: true }`!):
  // - `while (record.inFlightRefresh !== null)` strictly guarantees at most ONE REPEATABLE READ
  //   transaction runs per runtime at ANY instant — zero overlapping RR transactions or 2 -> 1 regressions!
  // - Entire apply block is strictly synchronous (zero awaits) and checks publishGeneration
  //   at entry before overwriting memory or updating lastWatermark.
  const enteredRefreshSeq = record.refreshSeq;
  let remainingForce = Boolean(options?.force);
  for (;;) {
    while (record.inFlightRefresh !== null) {
      await record.inFlightRefresh;
    }

    if (
      (!remainingForce || record.refreshSeq > enteredRefreshSeq) &&
      record.lastWatermark !== null
    ) {
      let liveWatermark: string;
      try {
        liveWatermark = await pgFetchCoreStateWatermark(pool, tenantId);
      } catch (err) {
        throw wrapPgError('watermark', err);
      }
      if (record.inFlightRefresh !== null) continue;
      if (liveWatermark === record.lastWatermark) {
        return true;
      }
    }

    const activeRecord = record;
    remainingForce = false;
    activeRecord.refreshSeq += 1;
    let refreshPromise: Promise<void> | null = null;
    refreshPromise = (async () => {
      try {
        await ensureBaseRows(pool, runtime);
        const genBefore = getPublishGeneration(runtime);
        const snapshot = await pgLoadCoreSnapshotRepeatableRead(pool, tenantId);

        // STRICTLY SYNCHRONOUS APPLY BLOCK (ZERO awaits!)
        // If a local PG COMMIT happened while this snapshot was in flight,
        // DO NOT overwrite newer committed in-memory state!
        if (getPublishGeneration(runtime) !== genBefore) {
          activeRecord.lastWatermark = null;
          return;
        }

        for (const ce of snapshot.controlEpochs) {
          runtime.hydrateControlEpochFromPersisted(
            ce.tenantId,
            ce.opportunityId,
            ce.epochValue,
          );
          if (ce.opportunityId === null) {
            deviceService.syncTenantControlEpoch(ce.tenantId, ce.epochValue);
          }
        }

        for (const row of snapshot.sessions) {
          runtime.hydrateSessionFromPersisted(
            row.session,
            row.explicitAuthorizedExecutionMode,
          );
        }

        if (snapshot.deviceTrustSessions.length > 0) {
          deviceService.hydrateDevicesFromPersisted(snapshot.deviceTrustSessions);
        }

        for (const opp of snapshot.opportunities) {
          runtime.hydrateOpportunityFromPersisted(opp);
        }

        if (snapshot.opportunityEvidence.length > 0) {
          runtime.hydrateOpportunityEvidenceFromPersisted(
            snapshot.opportunityEvidence,
          );
        }

        releaseStore.hydrateFromPersisted({
          opportunities: snapshot.opportunities,
          releases: snapshot.releases.map((r) => ({
            record: r.record,
            version: r.version,
            visibleToOperator: r.visibleToOperator,
            stage03Checklist: r.stage03Checklist,
            sodMode: r.sodMode,
            sodAuditTrail: r.sodAuditTrail,
            revocationReason: r.revocationReason,
            controlEpoch: r.controlEpoch,
            serverReceiptId: r.serverReceiptId,
          })),
        });

        vault.hydrateFromPersisted(
          snapshot.artifacts.map((a) => ({
            record: a.record,
            bytes: a.bytes,
            visibleToOperator: a.visibleToOperator,
            originalReleaseEpoch: a.originalReleaseEpoch,
            controlEpoch: a.controlEpoch,
            sessionId: a.sessionId,
            supersededByArtifactId: a.supersededByArtifactId,
            revokedAt: a.revokedAt,
            revocationReason: a.revocationReason,
          })),
          snapshot.artifactReceipts.map((rcpt) => ({
            serverReleaseReceiptId: rcpt.serverReleaseReceiptId,
            artifactId: rcpt.artifactId,
            releaseId: rcpt.releaseId,
            tenantId: rcpt.tenantId,
            projectId: rcpt.projectId,
            requestedByActorId: rcpt.requestedByActorId,
            serverReleasedSha256: rcpt.serverReleasedSha256,
            byteLength: rcpt.byteLength,
            originalReleaseEpoch: rcpt.originalReleaseEpoch,
            sessionId: rcpt.sessionId,
            serverReceiptOnlyDoesNotProveLocalSave: true,
            issuedAt: rcpt.issuedAt,
          })),
        );

        deliverableStore.hydrateFromPersisted(
          snapshot.drafts.map((d) => ({
            record: d.record,
            markdown: d.markdown,
            visibleToOperator: d.visibleToOperator,
            priorDraftId: d.priorDraftId,
            revisionIntent: d.revisionIntent,
            requiredChanges: d.requiredChanges,
            approvalDecision: d.approvalDecision,
            stage03HistoryInherited: false,
          })),
          snapshot.approvalReceipts,
        );

        if (snapshot.inboxItems.length > 0) {
          runtime.hydrateInboxFromPersisted(
            snapshot.inboxItems.map((i) => ({
              inboxId: i.inboxId,
              tenantId: i.tenantId,
              projectId: i.projectId,
              recipientActorId: i.recipientActorId,
              sourceResourceType: i.sourceResourceType,
              sourceResourceId: i.sourceResourceId,
              sourceVersion: i.sourceVersion,
              category: i.category,
              title: i.title,
              summary: i.summary,
              isRead: i.isRead,
              closed: i.closed,
              approvalSigned: false,
              revokedAt: i.revokedAt,
              createdAt: i.createdAt,
            })),
          );
        }

        if (snapshot.conversations.length > 0) {
          runtime.conversations.hydrateThreadsFromPersisted(
            snapshot.conversations.map((c) => c.thread),
          );
          const coordinator = getModelSwitchCoordinator(runtime.conversations);
          const engine = getMultiTurnEngine(runtime.conversations);
          for (const c of snapshot.conversations) {
            coordinator.hydrateConversationStateFromPersisted({
              conversationId: c.thread.conversationId,
              executionMode: c.thread.executionMode,
              modelId: c.thread.selectedModelId,
              byosClient: c.thread.byosClient,
              switchHistory: c.switchHistory,
              leafReceipts: c.leafReceipts,
            });
            engine.hydrateFromThread(c.thread);
            if (c.preservedSnapshots && c.preservedSnapshots.length > 0) {
              engine.hydratePreservedSnapshots(
                c.thread.conversationId,
                c.preservedSnapshots,
              );
            }
          }
        }

        if (snapshot.idempotencyRows.length > 0) {
          runtime.hydrateIdempotencyFromPersisted(
            snapshot.idempotencyRows.filter(
              (r): r is typeof r & {
                outcomeStatus: 'completed' | 'failed' | 'outcome_unknown';
              } => r.outcomeStatus !== 'in_flight',
            ),
          );
        }

        if (snapshot.decisionResources.length > 0) {
          const replayByKey = new Map<
            string,
            Record<
              string,
              { paramsHash: string; result: SubmitDualDeviceDecisionResult }
            >
          >();
          for (const bundle of snapshot.decisionResources) {
            const key = `${bundle.resource.tenantId}::${bundle.resource.resourceType}::${bundle.resource.resourceId}`;
            replayByKey.set(key, bundle.opReplayCache);
          }
          deviceService.hydrateResourcesFromPersisted(
            snapshot.decisionResources.map((b) => b.resource),
            replayByKey,
          );
        }

        activeRecord.lastWatermark = snapshot.watermark;
      } catch (err) {
        activeRecord.lastWatermark = null;
        throw wrapPgError('hydrate', err);
      } finally {
        if (activeRecord.inFlightRefresh === refreshPromise) {
          activeRecord.inFlightRefresh = null;
        }
      }
    })();

    activeRecord.inFlightRefresh = refreshPromise;
    await refreshPromise;
    return true;
  }
}

export async function persistSessionToPg(
  runtime: RuntimeState,
  session: Session,
  explicitAuthorizedMode: ExecutionMode | null = null,
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime, {
    allowUnconfiguredInServingMode: false,
  });
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    await pgUpsertSession(pool, session, explicitAuthorizedMode);
  } catch (err) {
    throw wrapPgError('persistSession', err);
  }
}

export async function persistInboxItemToPg(
  runtime: RuntimeState,
  item: RuntimeInboxItem,
  readAt: string | null = null,
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    const row: PersistedInboxRow = {
      ...item,
      approvalSigned: false,
      readAt,
    };
    await pgUpsertInboxItem(pool, row);
  } catch (err) {
    throw wrapPgError('persistInboxItem', err);
  }
}

export async function persistControlEpochToPg(
  runtime: RuntimeState,
  params: {
    tenantId: string;
    opportunityId: string | null;
    epochValue: number;
    actorId: string;
    reason: string;
  },
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    await pgAppendControlEpoch(pool, params);
  } catch (err) {
    throw wrapPgError('persistControlEpoch', err);
  }
}

export async function persistOpportunityToPg(
  runtime: RuntimeState,
  opp: {
    opportunityId: string;
    tenantId: string;
    projectId: string;
    codeName: string;
    title: string;
    evidenceVersion: number;
    policyEpoch: number;
    buyerVerified: boolean;
    updatedAt: string;
  },
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    await pgUpsertOpportunityState(pool, opp);
  } catch (err) {
    throw wrapPgError('persistOpportunity', err);
  }
}

export async function persistReleaseToPg(
  runtime: RuntimeState,
  managed: ManagedReleaseRecord,
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    await pgUpsertRelease(pool, toPersistedReleaseRow(managed));
  } catch (err) {
    throw wrapPgError('persistRelease', err);
  }
}

export async function persistArtifactToPg(
  runtime: RuntimeState,
  entry: StoredArtifactEntry,
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    await ensureReleaseParentPersisted(pool, entry.record.releaseId);
    await pgUpsertArtifact(pool, toPersistedArtifactRow(entry));
  } catch (err) {
    throw wrapPgError('persistArtifact', err);
  }
}

export async function persistArtifactReceiptToPg(
  runtime: RuntimeState,
  receipt: DownloadReceiptRecord,
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    await ensureReleaseParentPersisted(pool, receipt.releaseId);
    const vault = getArtifactVault();
    const entry = vault.getEntrySnapshot(receipt.artifactId);
    if (entry) {
      await pgUpsertArtifact(pool, toPersistedArtifactRow(entry));
    }
    const row: PersistedArtifactReceiptRow = {
      serverReleaseReceiptId: receipt.serverReleaseReceiptId,
      artifactId: receipt.artifactId,
      releaseId: receipt.releaseId,
      tenantId: receipt.tenantId,
      projectId: receipt.projectId,
      requestedByActorId: receipt.requestedByActorId,
      serverReleasedSha256: receipt.serverReleasedSha256,
      byteLength: receipt.byteLength,
      originalReleaseEpoch: receipt.originalReleaseEpoch,
      sessionId: receipt.sessionId,
      issuedAt: receipt.issuedAt,
    };
    await pgInsertArtifactDownloadReceipt(pool, row);
  } catch (err) {
    throw wrapPgError('persistArtifactReceipt', err);
  }
}

export async function persistDeliverableDraftToPg(
  runtime: RuntimeState,
  draft: ManagedDeliverableDraft,
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    await ensureReleaseParentPersisted(pool, draft.record.releaseId);
    if (draft.record.artifactId) {
      const vault = getArtifactVault();
      const entry = vault.getEntrySnapshot(draft.record.artifactId);
      if (entry) {
        await pgUpsertArtifact(pool, toPersistedArtifactRow(entry));
      }
    }
    await pgUpsertDeliverableDraft(pool, toPersistedDraftRow(draft));
  } catch (err) {
    throw wrapPgError('persistDeliverableDraft', err);
  }
}

export async function persistApprovalReceiptToPg(
  runtime: RuntimeState,
  receipt: ServerApprovalReceipt,
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    await ensureReleaseParentPersisted(pool, receipt.releaseId);
    const row: PersistedApprovalReceiptRow = { ...receipt };
    await pgInsertApprovalReceipt(pool, row);
  } catch (err) {
    throw wrapPgError('persistApprovalReceipt', err);
  }
}

export async function persistConversationToPg(
  runtime: RuntimeState,
  thread: ConversationThread,
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    const coordinator = getModelSwitchCoordinator(runtime.conversations);
    const engine = getMultiTurnEngine(runtime.conversations);
    await pgUpsertConversation(pool, {
      thread,
      switchHistory: coordinator.getSwitchHistory(thread.conversationId),
      leafReceipts: coordinator.getLeafReceipts(thread.conversationId),
      preservedSnapshots: engine.getPreservedSnapshots(thread.conversationId),
    });
  } catch (err) {
    throw wrapPgError('persistConversation', err);
  }
}

export async function persistIdempotencyToPg(
  runtime: RuntimeState,
  record: StoredIdempotencyRecord,
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    await pgUpsertCommandIdempotency(pool, {
      tenantId: record.tenantId,
      actorId: record.actorId,
      scope: record.scope,
      idempotencyKey: record.idempotencyKey,
      operationId: record.operationId,
      paramsHash: record.paramsHash,
      expectedVersion: record.expectedVersion,
      outcomeStatus: record.outcomeStatus ?? 'completed',
      runId: record.runId ?? null,
      auditEventId: record.auditEventId ?? null,
      status: record.status,
      body: record.body,
      etagVersion: record.etagVersion,
      createdAt: record.createdAt,
    });
  } catch (err) {
    throw wrapPgError('persistIdempotency', err);
  }
}

export async function persistDualDeviceDecisionResourceToPg(
  runtime: RuntimeState,
  resource: VersionedDecisionResource,
  opReplayCache?: Record<
    string,
    { paramsHash: string; result: SubmitDualDeviceDecisionResult }
  >,
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    await pgUpsertDualDeviceDecisionResource(pool, resource, opReplayCache);
  } catch (err) {
    throw wrapPgError('persistDualDeviceDecisionResource', err);
  }
}
