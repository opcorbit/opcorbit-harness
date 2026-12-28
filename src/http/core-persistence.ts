import { Pool } from 'pg';
import type { ExecutionMode, Session } from '@contracts/identity';
import {
  CorePersistenceUnavailableError,
  ensureCorePersistenceSchema,
  pgAppendControlEpoch,
  pgEnsureBaseEntities,
  pgInsertApprovalReceipt,
  pgInsertArtifactDownloadReceipt,
  pgLoadApprovalReceipts,
  pgLoadArtifactDownloadReceipts,
  pgLoadArtifacts,
  pgLoadCommandIdempotency,
  pgLoadConversations,
  pgLoadDeliverableDrafts,
  pgLoadDualDeviceDecisionResources,
  pgLoadInboxItems,
  pgLoadLatestControlEpochs,
  pgLoadOpportunityStates,
  pgLoadReleases,
  pgLoadSessions,
  pgUpsertArtifact,
  pgUpsertCommandIdempotency,
  pgUpsertConversation,
  pgUpsertDeliverableDraft,
  pgUpsertDualDeviceDecisionResource,
  pgUpsertInboxItem,
  pgUpsertOpportunityState,
  pgUpsertRelease,
  pgUpsertSession,
  type PersistedApprovalReceiptRow,
  type PersistedArtifactReceiptRow,
  type PersistedArtifactRow,
  type PersistedDeliverableDraftRow,
  type PersistedInboxRow,
  type PersistedReleaseRow,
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
  type ConversationThread,
} from '@/domain/conversations';
import {
  getDeviceTrustService,
  type DeviceTrustPolicyService,
  type VersionedDecisionResource,
} from '@/policy/device-trust';
import {
  getOrCreateAppPool,
  isServingRuntimeMode,
  resolveLivePgDatabaseUrl,
} from './integrated-adapters';
import {
  getRuntimeState,
  type RuntimeInboxItem,
  type RuntimeState,
  type StoredIdempotencyRecord,
} from './runtime-state';

export { CorePersistenceUnavailableError };

interface HydrationRecord {
  releaseStore: ReleaseStore;
  deliverableStore: DeliverableStore;
  vault: ArtifactVaultService;
  deviceService: DeviceTrustPolicyService;
  promise: Promise<void>;
}

const hydratedByRuntime = new WeakMap<RuntimeState, HydrationRecord>();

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
 * - Throws `CorePersistenceUnavailableError` (503) if PG is configured/required
 *   but unavailable (ZERO silent fallback to in-memory Maps).
 */
export function resolveCorePersistencePool(
  runtime: RuntimeState = getRuntimeState(),
  options?: { allowUnconfiguredInServingMode?: boolean },
): Pool | null {
  if (runtime.pgHooks.appPool) {
    // Real pg.Pool instances always use live PG18 persistence; synthetic audit-only
    // mock objects injected in isolated unit tests are not pg.Pool instances.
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

function wrapPgError(op: string, err: unknown): CorePersistenceUnavailableError {
  if (err instanceof CorePersistenceUnavailableError) {
    return err;
  }
  return new CorePersistenceUnavailableError(
    `PG_CORE_PERSISTENCE_UNAVAILABLE: PostgreSQL 18 ${op} failed (${err instanceof Error ? err.message : String(err)}); refusing silent in-memory fallback`,
    { cause: err },
  );
}

async function ensureBaseRows(pool: Pool, runtime: RuntimeState): Promise<void> {
  await ensureCorePersistenceSchema(pool);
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
  await pgEnsureBaseEntities(pool, {
    tenant: runtime.tenant,
    actors: runtime.getAllActors(),
    opportunities: opps,
  });
}

/**
 * Hydrates ALL core server state from PostgreSQL 18 into the active server instances.
 * Automatically triggered once per cold-started RuntimeState / store tuple on the
 * first API request or explicitly after a simulated cold restart.
 */
export async function ensureCoreStateHydratedFromPg(
  runtime: RuntimeState = getRuntimeState(),
  options?: { force?: boolean; allowUnconfiguredInServingMode?: boolean },
): Promise<boolean> {
  const pool = resolveCorePersistencePool(runtime, {
    allowUnconfiguredInServingMode:
      options?.allowUnconfiguredInServingMode ?? true,
  });
  if (!pool) {
    return false;
  }

  const deliverableStore = getDeliverableStore();
  const releaseStore = getReleaseStore();
  const vault = getArtifactVault();
  const deviceService = getDeviceTrustService();

  const existing = hydratedByRuntime.get(runtime);
  if (
    !options?.force &&
    existing &&
    existing.releaseStore === releaseStore &&
    existing.deliverableStore === deliverableStore &&
    existing.vault === vault &&
    existing.deviceService === deviceService
  ) {
    await existing.promise;
    return true;
  }

  const runHydration = (async () => {
    try {
      await ensureBaseRows(pool, runtime);
      const tenantId = runtime.tenant.tenantId;

      const [
        controlEpochs,
        sessions,
        opportunities,
        inboxItems,
        releases,
        artifacts,
        artifactReceipts,
        drafts,
        approvalReceipts,
        conversations,
        idempotencyRows,
        decisionResources,
      ] = await Promise.all([
        pgLoadLatestControlEpochs(pool, tenantId),
        pgLoadSessions(pool, tenantId),
        pgLoadOpportunityStates(pool, tenantId),
        pgLoadInboxItems(pool, tenantId),
        pgLoadReleases(pool, tenantId),
        pgLoadArtifacts(pool, tenantId),
        pgLoadArtifactDownloadReceipts(pool, tenantId),
        pgLoadDeliverableDrafts(pool, tenantId),
        pgLoadApprovalReceipts(pool, tenantId),
        pgLoadConversations(pool, tenantId),
        pgLoadCommandIdempotency(pool, tenantId),
        pgLoadDualDeviceDecisionResources(pool, tenantId),
      ]);

      for (const ce of controlEpochs) {
        runtime.hydrateControlEpochFromPersisted(
          ce.tenantId,
          ce.opportunityId,
          ce.epochValue,
        );
        deviceService.syncTenantControlEpoch(ce.tenantId, ce.epochValue);
      }

      for (const row of sessions) {
        runtime.hydrateSessionFromPersisted(
          row.session,
          row.explicitAuthorizedExecutionMode,
        );
      }

      for (const opp of opportunities) {
        runtime.hydrateOpportunityFromPersisted(opp);
      }

      releaseStore.hydrateFromPersisted({
        opportunities,
        releases: releases.map((r) => ({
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
        artifacts.map((a) => ({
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
        artifactReceipts.map((rcpt) => ({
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
        drafts.map((d) => ({
          record: d.record,
          markdown: d.markdown,
          visibleToOperator: d.visibleToOperator,
          priorDraftId: d.priorDraftId,
          revisionIntent: d.revisionIntent,
          requiredChanges: d.requiredChanges,
          approvalDecision: d.approvalDecision,
          stage03HistoryInherited: false,
        })),
        approvalReceipts,
      );

      if (inboxItems.length > 0) {
        runtime.hydrateInboxFromPersisted(
          inboxItems.map((i) => ({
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

      if (conversations.length > 0) {
        runtime.conversations.hydrateThreadsFromPersisted(
          conversations.map((c) => c.thread),
        );
        const coordinator = getModelSwitchCoordinator(runtime.conversations);
        for (const c of conversations) {
          coordinator.hydrateConversationStateFromPersisted({
            conversationId: c.thread.conversationId,
            executionMode: c.thread.executionMode,
            modelId: c.thread.selectedModelId,
            byosClient: c.thread.byosClient,
            switchHistory: c.switchHistory,
            leafReceipts: c.leafReceipts,
          });
        }
      }

      if (idempotencyRows.length > 0) {
        runtime.hydrateIdempotencyFromPersisted(idempotencyRows);
      }

      if (decisionResources.length > 0) {
        deviceService.hydrateResourcesFromPersisted(decisionResources);
      }
    } catch (err) {
      hydratedByRuntime.delete(runtime);
      throw wrapPgError('hydrate', err);
    }
  })();

  hydratedByRuntime.set(runtime, {
    releaseStore,
    deliverableStore,
    vault,
    deviceService,
    promise: runHydration,
  });

  await runHydration;
  return true;
}

async function ensureReleaseParentPersisted(
  pool: Pool,
  releaseId: string,
): Promise<void> {
  const releaseStore = getReleaseStore();
  const managed = releaseStore.releases.get(releaseId);
  if (!managed) return;
  await pgUpsertRelease(pool, toPersistedReleaseRow(managed));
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

export async function persistSessionToPg(
  runtime: RuntimeState,
  session: Session,
  explicitAuthorizedMode: ExecutionMode | null = null,
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime, {
    allowUnconfiguredInServingMode: true,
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
    await pgUpsertConversation(pool, {
      thread,
      switchHistory: coordinator.getSwitchHistory(thread.conversationId),
      leafReceipts: coordinator.getLeafReceipts(thread.conversationId),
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
): Promise<void> {
  const pool = resolveCorePersistencePool(runtime);
  if (!pool) return;
  try {
    await ensureBaseRows(pool, runtime);
    await pgUpsertDualDeviceDecisionResource(pool, resource);
  } catch (err) {
    throw wrapPgError('persistDualDeviceDecisionResource', err);
  }
}
