import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Actor, ExecutionMode, Session, Tenant } from '@contracts/identity';
import type { DeliverableDraftRecord } from '@contracts/deliverables';
import type { ArtifactRecord, ReleaseRecord } from '@contracts/releases';
import type {
  ConversationMessage,
  ConversationThread,
  ByosClientKind,
} from '@/domain/conversations/service';
import type {
  LeafTurnUsageReceipt,
  ModelSwitchEvent,
} from '@/domain/conversations/model-switch';
import type { VersionedDecisionResource } from '@/policy/device-trust';

export class CorePersistenceUnavailableError extends Error {
  readonly code = 'PG_CORE_PERSISTENCE_UNAVAILABLE' as const;
  readonly status = 503 as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CorePersistenceUnavailableError';
  }
}

export interface PersistedInboxRow {
  inboxId: string;
  tenantId: string;
  projectId: string;
  recipientActorId: string;
  sourceResourceType: 'opportunity' | 'work_item' | 'handoff';
  sourceResourceId: string;
  sourceVersion: number;
  category: 'approval_required' | 'evidence_invalidated' | 'handoff_reply';
  title: string;
  summary: string;
  isRead: boolean;
  closed: boolean;
  approvalSigned: boolean;
  readAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface PersistedReleaseRow {
  record: ReleaseRecord;
  version: number;
  visibleToOperator: boolean;
  stage03Checklist: {
    serviceNameApproved: boolean;
    requiredInputsApproved: boolean;
    deliverableScopeApproved: boolean;
    expiresAtReviewed: boolean;
  };
  sodMode: 'two_person' | 'single_person_self_review';
  sodAuditTrail: {
    selfReviewMarker: boolean;
    stage1ConfirmationId: string;
    stage2ConfirmationId: string;
    confirmationSeparationMs: number;
  };
  revocationReason: string | null;
  controlEpoch: number;
  serverReceiptId: string | null;
}

export interface PersistedDeliverableDraftRow {
  record: DeliverableDraftRecord;
  markdown: string;
  visibleToOperator: boolean;
  priorDraftId: string | null;
  revisionIntent:
    | 'clarify_scope_boundary'
    | 'refine_internal_watermark'
    | 'format_checklist_clarity'
    | 'tighten_wording_within_release'
    | null;
  requiredChanges: string[];
  approvalDecision: {
    decisionId: string;
    receiptId?: string;
    reviewerActorId: string;
    approverActorId: string;
    sodMode: 'two_person' | 'single_person_self_review';
    selfReviewMarker: boolean;
    approvedVersion: number;
    approvedRenderedSha256: string;
    controlEpoch?: number;
    approvedAt: string;
  } | null;
  approvalReceiptId: string | null;
  approvedControlEpoch: number | null;
  approvedAt: string | null;
}

export interface PersistedApprovalReceiptRow {
  receiptId: string;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  resourceType: 'deliverable_draft' | 'release';
  resourceId: string;
  releaseId: string;
  version: number;
  expectedRenderedSha256: string;
  approverActorId: string;
  reviewerActorId: string;
  sodMode: 'two_person' | 'single_person_self_review';
  selfReviewMarker: boolean;
  policyEpoch: number;
  controlEpoch: number;
  operationId: string | null;
  idempotencyKey: string | null;
  recordedAt: string;
}

export interface PersistedArtifactRow {
  record: ArtifactRecord;
  bytes: Uint8Array;
  visibleToOperator: boolean;
  originalReleaseEpoch: number;
  controlEpoch: number;
  sessionId: string | null;
  supersededByArtifactId: string | null;
  revokedAt: string | null;
  revocationReason: string | null;
}

export interface PersistedArtifactReceiptRow {
  serverReleaseReceiptId: string;
  artifactId: string;
  releaseId: string;
  tenantId: string;
  projectId: string;
  requestedByActorId: string;
  serverReleasedSha256: string;
  byteLength: number;
  originalReleaseEpoch: number;
  sessionId: string | null;
  issuedAt: string;
}

export interface PersistedSessionRow {
  session: Session;
  explicitAuthorizedExecutionMode: ExecutionMode | null;
}

export interface PersistedConversationBundle {
  thread: ConversationThread;
  switchHistory: ModelSwitchEvent[];
  leafReceipts: LeafTurnUsageReceipt[];
}

export interface PersistedControlEpochRow {
  tenantId: string;
  opportunityId: string | null;
  partitionKey: string;
  epochValue: number;
}

export interface PersistedOpportunityRow {
  opportunityId: string;
  tenantId: string;
  projectId: string;
  codeName: string;
  title: string;
  evidenceVersion: number;
  policyEpoch: number;
  buyerVerified: boolean;
  updatedAt: string;
}

export interface PersistedIdempotencyRow {
  tenantId: string;
  actorId: string;
  scope: string;
  idempotencyKey: string;
  operationId: string | null;
  paramsHash: string;
  expectedVersion?: number;
  outcomeStatus: 'completed' | 'failed' | 'outcome_unknown';
  runId: string | null;
  auditEventId: string | null;
  status: number;
  body: Record<string, unknown>;
  etagVersion?: number;
  createdAt: string;
}

const schemaReadyByPool = new WeakMap<Pool, Promise<void>>();

const W0_A_IDEMPOTENT_DDL = `
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS explicit_authorized_execution_mode TEXT;

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  opportunity_id TEXT REFERENCES opportunities(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  bot_id TEXT NOT NULL,
  title TEXT NOT NULL,
  execution_mode TEXT NOT NULL DEFAULT 'byos_internal_self_use',
  byos_client TEXT,
  selected_model_id TEXT NOT NULL,
  mode_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  model_call_count INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  policy_epoch BIGINT NOT NULL DEFAULT 1,
  control_epoch BIGINT NOT NULL DEFAULT 1,
  switch_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  leaf_receipts JSONB NOT NULL DEFAULT '[]'::jsonb,
  preserved_snapshots JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS conversations_tenant_actor_idx
  ON conversations (tenant_id, actor_id, project_id);

ALTER TABLE inbox_items
  ADD COLUMN IF NOT EXISTS project_id TEXT NOT NULL DEFAULT 'proj_synth_pilot_a',
  ADD COLUMN IF NOT EXISTS summary TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS closed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS approval_signed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;

ALTER TABLE releases
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS visible_to_operator BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS stage03_checklist JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS sod_mode TEXT NOT NULL DEFAULT 'two_person',
  ADD COLUMN IF NOT EXISTS sod_audit_trail JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS revocation_reason TEXT,
  ADD COLUMN IF NOT EXISTS control_epoch BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS server_receipt_id TEXT;

ALTER TABLE deliverable_drafts
  ADD COLUMN IF NOT EXISTS markdown TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS visible_to_operator BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS prior_draft_id TEXT,
  ADD COLUMN IF NOT EXISTS revision_intent TEXT,
  ADD COLUMN IF NOT EXISTS required_changes JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS approval_decision JSONB,
  ADD COLUMN IF NOT EXISTS approval_receipt_id TEXT,
  ADD COLUMN IF NOT EXISTS approved_control_epoch BIGINT,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS approval_receipts (
  receipt_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL,
  expected_rendered_sha256 TEXT NOT NULL,
  approver_actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reviewer_actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  sod_mode TEXT NOT NULL,
  self_review_marker BOOLEAN NOT NULL DEFAULT FALSE,
  policy_epoch BIGINT NOT NULL,
  control_epoch BIGINT NOT NULL,
  operation_id TEXT,
  idempotency_key TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS approval_receipts_tenant_resource_idx
  ON approval_receipts (tenant_id, resource_type, resource_id);

ALTER TABLE artifacts
  ADD COLUMN IF NOT EXISTS content_base64 TEXT,
  ADD COLUMN IF NOT EXISTS original_release_epoch BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS control_epoch BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS session_id TEXT,
  ADD COLUMN IF NOT EXISTS superseded_by_artifact_id TEXT,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revocation_reason TEXT;

CREATE TABLE IF NOT EXISTS artifact_download_receipts (
  server_release_receipt_id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  requested_by_actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  server_released_sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  original_release_epoch BIGINT NOT NULL DEFAULT 1,
  session_id TEXT,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS artifact_download_receipts_artifact_idx
  ON artifact_download_receipts (tenant_id, artifact_id, requested_by_actor_id);

ALTER TABLE command_idempotency
  ADD COLUMN IF NOT EXISTS outcome_status TEXT NOT NULL DEFAULT 'completed',
  ADD COLUMN IF NOT EXISTS run_id TEXT,
  ADD COLUMN IF NOT EXISTS audit_event_id TEXT,
  ADD COLUMN IF NOT EXISTS etag_version INTEGER;

CREATE TABLE IF NOT EXISTS dual_device_decision_resources (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  evidence_version INTEGER NOT NULL DEFAULT 1,
  policy_epoch BIGINT NOT NULL DEFAULT 1,
  control_epoch BIGINT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending_review',
  effective_executor_id TEXT,
  dispatch_count INTEGER NOT NULL DEFAULT 0,
  active_decision JSONB,
  decision_log JSONB NOT NULL DEFAULT '[]'::jsonb,
  conflicts JSONB NOT NULL DEFAULT '[]'::jsonb,
  late_stale_results JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, resource_type, resource_id)
);

CREATE INDEX IF NOT EXISTS dual_device_decision_resources_tenant_project_idx
  ON dual_device_decision_resources (tenant_id, project_id, updated_at DESC);
`;

export async function ensureCorePersistenceSchema(pool: Pool): Promise<void> {
  const existing = schemaReadyByPool.get(pool);
  if (existing) {
    return existing;
  }
  const initPromise = (async () => {
    try {
      await pool.query(W0_A_IDEMPOTENT_DDL);
    } catch (err) {
      schemaReadyByPool.delete(pool);
      throw new CorePersistenceUnavailableError(
        `PG_CORE_PERSISTENCE_UNAVAILABLE: Failed to initialize core PG18 schema (${err instanceof Error ? err.message : String(err)})`,
        { cause: err },
      );
    }
  })();
  schemaReadyByPool.set(pool, initPromise);
  return initPromise;
}

export async function pgEnsureBaseEntities(
  queryable: Pick<Pool, 'query'> | PoolClient,
  params: {
    tenant: Tenant;
    actors: readonly Actor[];
    opportunities: ReadonlyArray<{
      opportunityId: string;
      tenantId: string;
      projectId: string;
      codeName: string;
      title: string;
      evidenceVersion: number;
      policyEpoch: number;
      buyerVerified: boolean;
    }>;
  },
): Promise<void> {
  await queryable.query(
    `INSERT INTO tenants (id, display_name, sme_single_person_mode_enabled, default_execution_mode)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO NOTHING`,
    [
      params.tenant.tenantId,
      params.tenant.displayName,
      params.tenant.smeSinglePersonModeEnabled,
      params.tenant.defaultExecutionMode,
    ],
  );

  for (const actor of params.actors) {
    await queryable.query(
      `INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids, active)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT (id) DO NOTHING`,
      [
        actor.actorId,
        actor.tenantId,
        actor.displayName,
        actor.role,
        JSON.stringify(actor.allowedProjectIds),
        actor.active,
      ],
    );
  }

  for (const opp of params.opportunities) {
    await queryable.query(
      `INSERT INTO opportunities (
         id, tenant_id, project_id, code_name, title,
         evidence_version, policy_epoch, buyer_verified, source_read_only, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, 'needs_verification')
       ON CONFLICT (id) DO NOTHING`,
      [
        opp.opportunityId,
        opp.tenantId,
        opp.projectId,
        opp.codeName,
        opp.title,
        opp.evidenceVersion,
        opp.policyEpoch,
        opp.buyerVerified,
      ],
    );
  }
}

export async function pgUpsertOpportunityState(
  pool: Pool,
  opp: PersistedOpportunityRow,
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  await pool.query(
    `INSERT INTO opportunities (
       id, tenant_id, project_id, code_name, title,
       evidence_version, policy_epoch, buyer_verified, source_read_only, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9)
     ON CONFLICT (id) DO UPDATE SET
       evidence_version = EXCLUDED.evidence_version,
       policy_epoch = EXCLUDED.policy_epoch,
       buyer_verified = EXCLUDED.buyer_verified,
       updated_at = EXCLUDED.updated_at`,
    [
      opp.opportunityId,
      opp.tenantId,
      opp.projectId,
      opp.codeName,
      opp.title,
      opp.evidenceVersion,
      opp.policyEpoch,
      opp.buyerVerified,
      opp.updatedAt,
    ],
  );
}

export async function pgLoadOpportunityStates(
  pool: Pool,
  tenantId: string,
): Promise<PersistedOpportunityRow[]> {
  await ensureCorePersistenceSchema(pool);
  const res = await pool.query<{
    id: string;
    tenant_id: string;
    project_id: string;
    code_name: string;
    title: string;
    evidence_version: number;
    policy_epoch: string | number;
    buyer_verified: boolean;
    updated_at: Date | string;
  }>(
    `SELECT id, tenant_id, project_id, code_name, title,
            evidence_version, policy_epoch, buyer_verified, updated_at
     FROM opportunities
     WHERE tenant_id = $1`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    opportunityId: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    codeName: r.code_name,
    title: r.title,
    evidenceVersion: Number(r.evidence_version),
    policyEpoch: Number(r.policy_epoch),
    buyerVerified: Boolean(r.buyer_verified),
    updatedAt:
      r.updated_at instanceof Date
        ? r.updated_at.toISOString()
        : new Date(r.updated_at).toISOString(),
  }));
}

export async function pgUpsertSession(
  pool: Pool,
  session: Session,
  explicitAuthorizedExecutionMode: ExecutionMode | null = null,
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  await pool.query(
    `INSERT INTO sessions (
       id, tenant_id, user_id, device_id, device_type,
       policy_epoch, control_epoch, execution_mode,
       explicit_authorized_execution_mode, issued_at, expires_at, revoked_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (id) DO UPDATE SET
       policy_epoch = EXCLUDED.policy_epoch,
       control_epoch = EXCLUDED.control_epoch,
       execution_mode = EXCLUDED.execution_mode,
       explicit_authorized_execution_mode = EXCLUDED.explicit_authorized_execution_mode,
       revoked_at = EXCLUDED.revoked_at`,
    [
      session.sessionId,
      session.tenantId,
      session.actorId,
      session.deviceId,
      session.deviceType,
      session.policyEpoch,
      session.controlEpoch,
      session.executionMode,
      explicitAuthorizedExecutionMode,
      session.issuedAt,
      session.expiresAt,
      session.revokedAt,
    ],
  );
}

export async function pgLoadSessions(
  pool: Pool,
  tenantId: string,
): Promise<PersistedSessionRow[]> {
  await ensureCorePersistenceSchema(pool);
  const res = await pool.query<{
    id: string;
    tenant_id: string;
    user_id: string;
    device_id: string;
    device_type: Session['deviceType'];
    policy_epoch: string | number;
    control_epoch: string | number;
    execution_mode: ExecutionMode;
    explicit_authorized_execution_mode: ExecutionMode | null;
    issued_at: Date | string;
    expires_at: Date | string;
    revoked_at: Date | string | null;
  }>(
    `SELECT id, tenant_id, user_id, device_id, device_type,
            policy_epoch, control_epoch, execution_mode,
            explicit_authorized_execution_mode, issued_at, expires_at, revoked_at
     FROM sessions
     WHERE tenant_id = $1`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    session: {
      sessionId: r.id,
      tenantId: r.tenant_id,
      actorId: r.user_id,
      deviceId: r.device_id,
      deviceType: r.device_type,
      policyEpoch: Number(r.policy_epoch),
      controlEpoch: Number(r.control_epoch),
      executionMode: r.execution_mode,
      issuedAt:
        r.issued_at instanceof Date
          ? r.issued_at.toISOString()
          : new Date(r.issued_at).toISOString(),
      expiresAt:
        r.expires_at instanceof Date
          ? r.expires_at.toISOString()
          : new Date(r.expires_at).toISOString(),
      revokedAt: r.revoked_at
        ? r.revoked_at instanceof Date
          ? r.revoked_at.toISOString()
          : new Date(r.revoked_at).toISOString()
        : null,
    },
    explicitAuthorizedExecutionMode: r.explicit_authorized_execution_mode ?? null,
  }));
}

export async function pgAppendControlEpoch(
  pool: Pool,
  params: {
    tenantId: string;
    opportunityId: string | null;
    epochValue: number;
    actorId: string;
    reason: string;
  },
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  const partitionKey = `${params.tenantId}:${params.opportunityId ?? '*'}`;
  const commandId = `cmd_epoch_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const t0Ns = String(process.hrtime.bigint());
  await pool.query(
    `INSERT INTO control_epochs (
       tenant_id, opportunity_id, partition_key, epoch_value,
       command_id, actor_id, reason, t0_accepted_at_ns
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (partition_key, epoch_value) DO NOTHING`,
    [
      params.tenantId,
      params.opportunityId,
      partitionKey,
      params.epochValue,
      commandId,
      params.actorId,
      params.reason,
      t0Ns,
    ],
  );
}

export async function pgLoadLatestControlEpochs(
  pool: Pool,
  tenantId: string,
): Promise<PersistedControlEpochRow[]> {
  await ensureCorePersistenceSchema(pool);
  const res = await pool.query<{
    tenant_id: string;
    opportunity_id: string | null;
    partition_key: string;
    max_epoch: string | number;
  }>(
    `SELECT tenant_id, opportunity_id, partition_key, MAX(epoch_value) AS max_epoch
     FROM control_epochs
     WHERE tenant_id = $1
     GROUP BY tenant_id, opportunity_id, partition_key`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    tenantId: r.tenant_id,
    opportunityId: r.opportunity_id,
    partitionKey: r.partition_key,
    epochValue: Number(r.max_epoch),
  }));
}

export async function pgUpsertInboxItem(
  pool: Pool,
  item: PersistedInboxRow,
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  await pool.query(
    `INSERT INTO inbox_items (
       id, tenant_id, project_id, recipient_user_id,
       source_resource_type, source_resource_id, source_version,
       category, title, summary, is_read, closed, approval_signed,
       read_at, revoked_at, created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, FALSE, $13, $14, $15)
     ON CONFLICT (id) DO UPDATE SET
       is_read = EXCLUDED.is_read,
       closed = EXCLUDED.closed,
       approval_signed = FALSE,
       read_at = COALESCE(EXCLUDED.read_at, inbox_items.read_at),
       revoked_at = EXCLUDED.revoked_at`,
    [
      item.inboxId,
      item.tenantId,
      item.projectId,
      item.recipientActorId,
      item.sourceResourceType,
      item.sourceResourceId,
      item.sourceVersion,
      item.category,
      item.title,
      item.summary,
      item.isRead,
      item.closed,
      item.readAt,
      item.revokedAt,
      item.createdAt,
    ],
  );
}

export async function pgLoadInboxItems(
  pool: Pool,
  tenantId: string,
): Promise<PersistedInboxRow[]> {
  await ensureCorePersistenceSchema(pool);
  const res = await pool.query<{
    id: string;
    tenant_id: string;
    project_id: string;
    recipient_user_id: string;
    source_resource_type: PersistedInboxRow['sourceResourceType'];
    source_resource_id: string;
    source_version: number;
    category: PersistedInboxRow['category'];
    title: string;
    summary: string;
    is_read: boolean;
    closed: boolean;
    approval_signed: boolean;
    read_at: Date | string | null;
    revoked_at: Date | string | null;
    created_at: Date | string;
  }>(
    `SELECT id, tenant_id, project_id, recipient_user_id,
            source_resource_type, source_resource_id, source_version,
            category, title, summary, is_read, closed, approval_signed,
            read_at, revoked_at, created_at
     FROM inbox_items
     WHERE tenant_id = $1`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    inboxId: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    recipientActorId: r.recipient_user_id,
    sourceResourceType: r.source_resource_type,
    sourceResourceId: r.source_resource_id,
    sourceVersion: Number(r.source_version),
    category: r.category,
    title: r.title,
    summary: r.summary ?? '',
    isRead: Boolean(r.is_read),
    closed: Boolean(r.closed),
    approvalSigned: false,
    readAt: r.read_at
      ? r.read_at instanceof Date
        ? r.read_at.toISOString()
        : new Date(r.read_at).toISOString()
      : null,
    revokedAt: r.revoked_at
      ? r.revoked_at instanceof Date
        ? r.revoked_at.toISOString()
        : new Date(r.revoked_at).toISOString()
      : null,
    createdAt:
      r.created_at instanceof Date
        ? r.created_at.toISOString()
        : new Date(r.created_at).toISOString(),
  }));
}

export async function pgUpsertRelease(
  pool: Pool,
  rel: PersistedReleaseRow,
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  const rec = rel.record;
  const sod = rec.smeSeparationOfDuties;
  await pool.query(
    `INSERT INTO releases (
       id, tenant_id, project_id, opportunity_id, issuer,
       service_name, required_inputs, deliverable_scope, three_field_value_digest,
       approver_user_id, reviewer_user_id, sme_single_person_mode,
       self_review_marker, single_person_mode_opt_in_at,
       confirmation_stage1_at, confirmation_stage2_at,
       purpose, evidence_version, policy_epoch, status,
       version, visible_to_operator, stage03_checklist, sod_mode,
       sod_audit_trail, revocation_reason, control_epoch, server_receipt_id,
       issued_at, expires_at, invalidated_at
     )
     VALUES (
       $1, $2, $3, $4, $5,
       $6, $7::jsonb, $8, $9,
       $10, $11, $12,
       $13, $14,
       $15, $16,
       $17, $18, $19, $20,
       $21, $22, $23::jsonb, $24,
       $25::jsonb, $26, $27, $28,
       $29, $30, $31
     )
     ON CONFLICT (id) DO UPDATE SET
       status = EXCLUDED.status,
       version = EXCLUDED.version,
       visible_to_operator = EXCLUDED.visible_to_operator,
       revocation_reason = EXCLUDED.revocation_reason,
       control_epoch = EXCLUDED.control_epoch,
       server_receipt_id = COALESCE(EXCLUDED.server_receipt_id, releases.server_receipt_id),
       invalidated_at = EXCLUDED.invalidated_at`,
    [
      rec.releaseId,
      rec.tenantId,
      rec.projectId,
      rec.opportunityId,
      rec.issuer,
      rec.fields.serviceName,
      JSON.stringify(rec.fields.requiredInputs),
      rec.fields.deliverableScope,
      rec.threeFieldValueDigest,
      rec.approverId,
      sod.reviewerActorId,
      sod.smeSinglePersonMode,
      sod.selfReviewMarker,
      sod.singlePersonModeOptInAt,
      sod.confirmationStage1At,
      sod.confirmationStage2At,
      rec.purpose,
      rec.evidenceVersion,
      rec.policyEpoch,
      rec.status,
      rel.version,
      rel.visibleToOperator,
      JSON.stringify(rel.stage03Checklist),
      rel.sodMode,
      JSON.stringify(rel.sodAuditTrail),
      rel.revocationReason,
      rel.controlEpoch,
      rel.serverReceiptId,
      rec.issuedAt,
      rec.expiresAt,
      rec.invalidatedAt,
    ],
  );
}

export async function pgLoadReleases(
  pool: Pool,
  tenantId: string,
): Promise<PersistedReleaseRow[]> {
  await ensureCorePersistenceSchema(pool);
  const res = await pool.query<{
    id: string;
    tenant_id: string;
    project_id: string;
    opportunity_id: string;
    issuer: 'main_ts_control_plane';
    service_name: string;
    required_inputs: string[];
    deliverable_scope: string;
    three_field_value_digest: string;
    approver_user_id: string;
    reviewer_user_id: string | null;
    sme_single_person_mode: boolean;
    self_review_marker: boolean;
    single_person_mode_opt_in_at: Date | string | null;
    confirmation_stage1_at: Date | string | null;
    confirmation_stage2_at: Date | string | null;
    purpose: ReleaseRecord['purpose'];
    evidence_version: number;
    policy_epoch: string | number;
    status: ReleaseRecord['status'];
    version: number;
    visible_to_operator: boolean;
    stage03_checklist: PersistedReleaseRow['stage03Checklist'] | null;
    sod_mode: 'two_person' | 'single_person_self_review';
    sod_audit_trail: PersistedReleaseRow['sodAuditTrail'] | null;
    revocation_reason: string | null;
    control_epoch: string | number;
    server_receipt_id: string | null;
    issued_at: Date | string;
    expires_at: Date | string;
    invalidated_at: Date | string | null;
  }>(
    `SELECT * FROM releases WHERE tenant_id = $1`,
    [tenantId],
  );

  const toIso = (v: Date | string): string =>
    v instanceof Date ? v.toISOString() : new Date(v).toISOString();

  return res.rows.map((r) => ({
    record: {
      releaseId: r.id,
      tenantId: r.tenant_id,
      projectId: r.project_id,
      opportunityId: r.opportunity_id,
      issuer: 'main_ts_control_plane',
      stage04ReadOnly: true,
      fields: {
        serviceName: r.service_name,
        requiredInputs: Array.isArray(r.required_inputs)
          ? r.required_inputs
          : [],
        deliverableScope: r.deliverable_scope,
      },
      threeFieldValueDigest: r.three_field_value_digest,
      approverId: r.approver_user_id,
      purpose: r.purpose,
      evidenceVersion: Number(r.evidence_version),
      policyEpoch: Number(r.policy_epoch),
      smeSeparationOfDuties: {
        approverActorId: r.approver_user_id,
        reviewerActorId: r.reviewer_user_id ?? r.approver_user_id,
        smeSinglePersonMode: Boolean(r.sme_single_person_mode),
        selfReviewMarker: Boolean(r.self_review_marker),
        singlePersonModeOptInAt: r.single_person_mode_opt_in_at
          ? toIso(r.single_person_mode_opt_in_at)
          : null,
        confirmationStage1At: r.confirmation_stage1_at
          ? toIso(r.confirmation_stage1_at)
          : toIso(r.issued_at),
        confirmationStage2At: r.confirmation_stage2_at
          ? toIso(r.confirmation_stage2_at)
          : toIso(r.issued_at),
      },
      status: r.status,
      issuedAt: toIso(r.issued_at),
      expiresAt: toIso(r.expires_at),
      invalidatedAt: r.invalidated_at ? toIso(r.invalidated_at) : null,
    },
    version: Number(r.version ?? 1),
    visibleToOperator: r.visible_to_operator ?? true,
    stage03Checklist:
      r.stage03_checklist &&
      typeof r.stage03_checklist.serviceNameApproved === 'boolean'
        ? r.stage03_checklist
        : {
            serviceNameApproved: true,
            requiredInputsApproved: true,
            deliverableScopeApproved: true,
            expiresAtReviewed: true,
          },
    sodMode: r.sod_mode ?? 'two_person',
    sodAuditTrail:
      r.sod_audit_trail &&
      typeof r.sod_audit_trail.stage1ConfirmationId === 'string'
        ? r.sod_audit_trail
        : {
            selfReviewMarker: Boolean(r.self_review_marker),
            stage1ConfirmationId: `conf_pg_${r.id}_s1`,
            stage2ConfirmationId: `conf_pg_${r.id}_s2`,
            confirmationSeparationMs: 60_000,
          },
    revocationReason: r.revocation_reason ?? null,
    controlEpoch: Number(r.control_epoch ?? 1),
    serverReceiptId: r.server_receipt_id ?? null,
  }));
}

export async function pgUpsertArtifact(
  pool: Pool,
  entry: PersistedArtifactRow,
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  const rec = entry.record;
  const contentBase64 = Buffer.from(entry.bytes).toString('base64');
  await pool.query(
    `INSERT INTO artifacts (
       id, tenant_id, project_id, opportunity_id, release_id,
       artifact_kind, version, sha256_digest, byte_length, storage_zone,
       evidence_version, policy_epoch, approval_status, is_hidden_from_operator,
       content_base64, original_release_epoch, control_epoch, session_id,
       superseded_by_artifact_id, revoked_at, revocation_reason, created_at
     )
     VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9, $10,
       $11, $12, $13, $14,
       $15, $16, $17, $18,
       $19, $20, $21, $22
     )
     ON CONFLICT (id) DO UPDATE SET
       approval_status = EXCLUDED.approval_status,
       superseded_by_artifact_id = EXCLUDED.superseded_by_artifact_id,
       revoked_at = COALESCE(artifacts.revoked_at, EXCLUDED.revoked_at),
       revocation_reason = COALESCE(artifacts.revocation_reason, EXCLUDED.revocation_reason)`,
    [
      rec.artifactId,
      rec.tenantId,
      rec.projectId,
      rec.opportunityId,
      rec.releaseId,
      rec.artifactKind,
      rec.version,
      rec.sha256Digest,
      rec.byteLength,
      rec.storageZone,
      rec.evidenceVersion,
      rec.policyEpoch,
      rec.approvalStatus,
      !entry.visibleToOperator,
      contentBase64,
      entry.originalReleaseEpoch,
      entry.controlEpoch,
      entry.sessionId,
      entry.supersededByArtifactId,
      entry.revokedAt,
      entry.revocationReason,
      rec.createdAt,
    ],
  );
}

export async function pgLoadArtifacts(
  pool: Pool,
  tenantId: string,
): Promise<PersistedArtifactRow[]> {
  await ensureCorePersistenceSchema(pool);
  const res = await pool.query<{
    id: string;
    tenant_id: string;
    project_id: string;
    opportunity_id: string;
    release_id: string;
    artifact_kind: ArtifactRecord['artifactKind'];
    version: number;
    sha256_digest: string;
    byte_length: number;
    storage_zone: 'isolated_immutable_vault';
    evidence_version: number;
    policy_epoch: string | number;
    approval_status: ArtifactRecord['approvalStatus'];
    is_hidden_from_operator: boolean;
    content_base64: string | null;
    original_release_epoch: string | number;
    control_epoch: string | number;
    session_id: string | null;
    superseded_by_artifact_id: string | null;
    revoked_at: Date | string | null;
    revocation_reason: string | null;
    created_at: Date | string;
  }>(
    `SELECT * FROM artifacts WHERE tenant_id = $1`,
    [tenantId],
  );

  const toIso = (v: Date | string): string =>
    v instanceof Date ? v.toISOString() : new Date(v).toISOString();

  return res.rows.map((r) => {
    const bytes = r.content_base64
      ? new Uint8Array(Buffer.from(r.content_base64, 'base64'))
      : new Uint8Array(0);
    return {
      record: {
        artifactId: r.id,
        tenantId: r.tenant_id,
        projectId: r.project_id,
        opportunityId: r.opportunity_id,
        releaseId: r.release_id,
        artifactKind: r.artifact_kind,
        version: Number(r.version),
        sha256Digest: r.sha256_digest,
        byteLength: Number(r.byte_length),
        storageZone: 'isolated_immutable_vault',
        evidenceVersion: Number(r.evidence_version),
        policyEpoch: Number(r.policy_epoch),
        approvalStatus: r.approval_status,
        externalDistributionForbidden: true,
        createdAt: toIso(r.created_at),
      },
      bytes,
      visibleToOperator: !r.is_hidden_from_operator,
      originalReleaseEpoch: Number(r.original_release_epoch ?? 1),
      controlEpoch: Number(r.control_epoch ?? 1),
      sessionId: r.session_id ?? null,
      supersededByArtifactId: r.superseded_by_artifact_id ?? null,
      revokedAt: r.revoked_at ? toIso(r.revoked_at) : null,
      revocationReason: r.revocation_reason ?? null,
    };
  });
}

export async function pgInsertArtifactDownloadReceipt(
  pool: Pool,
  receipt: PersistedArtifactReceiptRow,
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  await pool.query(
    `INSERT INTO artifact_download_receipts (
       server_release_receipt_id, artifact_id, release_id,
       tenant_id, project_id, requested_by_actor_id,
       server_released_sha256, byte_length, original_release_epoch,
       session_id, issued_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (server_release_receipt_id) DO NOTHING`,
    [
      receipt.serverReleaseReceiptId,
      receipt.artifactId,
      receipt.releaseId,
      receipt.tenantId,
      receipt.projectId,
      receipt.requestedByActorId,
      receipt.serverReleasedSha256,
      receipt.byteLength,
      receipt.originalReleaseEpoch,
      receipt.sessionId,
      receipt.issuedAt,
    ],
  );
}

export async function pgLoadArtifactDownloadReceipts(
  pool: Pool,
  tenantId: string,
): Promise<PersistedArtifactReceiptRow[]> {
  await ensureCorePersistenceSchema(pool);
  const res = await pool.query<{
    server_release_receipt_id: string;
    artifact_id: string;
    release_id: string;
    tenant_id: string;
    project_id: string;
    requested_by_actor_id: string;
    server_released_sha256: string;
    byte_length: number;
    original_release_epoch: string | number;
    session_id: string | null;
    issued_at: Date | string;
  }>(
    `SELECT * FROM artifact_download_receipts WHERE tenant_id = $1`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    serverReleaseReceiptId: r.server_release_receipt_id,
    artifactId: r.artifact_id,
    releaseId: r.release_id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    requestedByActorId: r.requested_by_actor_id,
    serverReleasedSha256: r.server_released_sha256,
    byteLength: Number(r.byte_length),
    originalReleaseEpoch: Number(r.original_release_epoch ?? 1),
    sessionId: r.session_id ?? null,
    issuedAt:
      r.issued_at instanceof Date
        ? r.issued_at.toISOString()
        : new Date(r.issued_at).toISOString(),
  }));
}

export async function pgUpsertDeliverableDraft(
  pool: Pool,
  draft: PersistedDeliverableDraftRow,
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  const rec = draft.record;
  await pool.query(
    `INSERT INTO deliverable_drafts (
       id, tenant_id, project_id, opportunity_id, release_id, artifact_id,
       version, status, title, sections, rendered_sha256,
       evidence_version, policy_epoch, external_distribution_forbidden,
       return_reason, reviewer_user_id, markdown, visible_to_operator,
       prior_draft_id, revision_intent, required_changes,
       approval_decision, approval_receipt_id, approved_control_epoch, approved_at,
       created_at, updated_at
     )
     VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10::jsonb, $11,
       $12, $13, TRUE,
       $14, $15, $16, $17,
       $18, $19, $20::jsonb,
       $21::jsonb, $22, $23, $24,
       $25, $26
     )
     ON CONFLICT (id) DO UPDATE SET
       status = EXCLUDED.status,
       return_reason = EXCLUDED.return_reason,
       reviewer_user_id = EXCLUDED.reviewer_user_id,
       required_changes = EXCLUDED.required_changes,
       approval_decision = EXCLUDED.approval_decision,
       approval_receipt_id = EXCLUDED.approval_receipt_id,
       approved_control_epoch = EXCLUDED.approved_control_epoch,
       approved_at = EXCLUDED.approved_at,
       updated_at = EXCLUDED.updated_at`,
    [
      rec.draftId,
      rec.tenantId,
      rec.projectId,
      rec.opportunityId,
      rec.releaseId,
      rec.artifactId,
      rec.version,
      rec.status,
      rec.title,
      JSON.stringify(rec.sections),
      rec.renderedSha256,
      rec.evidenceVersion,
      rec.policyEpoch,
      rec.returnReason,
      rec.reviewerActorId,
      draft.markdown,
      draft.visibleToOperator,
      draft.priorDraftId,
      draft.revisionIntent,
      JSON.stringify(draft.requiredChanges),
      draft.approvalDecision ? JSON.stringify(draft.approvalDecision) : null,
      draft.approvalReceiptId,
      draft.approvedControlEpoch,
      draft.approvedAt,
      rec.createdAt,
      rec.updatedAt,
    ],
  );
}

export async function pgLoadDeliverableDrafts(
  pool: Pool,
  tenantId: string,
): Promise<PersistedDeliverableDraftRow[]> {
  await ensureCorePersistenceSchema(pool);
  const res = await pool.query<{
    id: string;
    tenant_id: string;
    project_id: string;
    opportunity_id: string;
    release_id: string;
    artifact_id: string | null;
    version: number;
    status: DeliverableDraftRecord['status'];
    title: string;
    sections: DeliverableDraftRecord['sections'];
    rendered_sha256: string;
    evidence_version: number;
    policy_epoch: string | number;
    return_reason: string | null;
    reviewer_user_id: string | null;
    markdown: string;
    visible_to_operator: boolean;
    prior_draft_id: string | null;
    revision_intent: PersistedDeliverableDraftRow['revisionIntent'];
    required_changes: string[] | null;
    approval_decision: PersistedDeliverableDraftRow['approvalDecision'];
    approval_receipt_id: string | null;
    approved_control_epoch: string | number | null;
    approved_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  }>(
    `SELECT * FROM deliverable_drafts WHERE tenant_id = $1`,
    [tenantId],
  );

  const toIso = (v: Date | string): string =>
    v instanceof Date ? v.toISOString() : new Date(v).toISOString();

  return res.rows.map((r) => ({
    record: {
      draftId: r.id,
      tenantId: r.tenant_id,
      projectId: r.project_id,
      opportunityId: r.opportunity_id,
      releaseId: r.release_id,
      artifactId: r.artifact_id,
      version: Number(r.version),
      status: r.status,
      title: r.title,
      sections: Array.isArray(r.sections) ? r.sections : [],
      renderedSha256: r.rendered_sha256,
      evidenceVersion: Number(r.evidence_version),
      policyEpoch: Number(r.policy_epoch),
      externalDistributionForbidden: true,
      returnReason: r.return_reason,
      reviewerActorId: r.reviewer_user_id,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    },
    markdown: r.markdown ?? '',
    visibleToOperator: r.visible_to_operator ?? true,
    priorDraftId: r.prior_draft_id ?? null,
    revisionIntent: r.revision_intent ?? null,
    requiredChanges: Array.isArray(r.required_changes) ? r.required_changes : [],
    approvalDecision: r.approval_decision ?? null,
    approvalReceiptId: r.approval_receipt_id ?? null,
    approvedControlEpoch:
      r.approved_control_epoch !== null && r.approved_control_epoch !== undefined
        ? Number(r.approved_control_epoch)
        : null,
    approvedAt: r.approved_at ? toIso(r.approved_at) : null,
  }));
}

export async function pgInsertApprovalReceipt(
  pool: Pool,
  receipt: PersistedApprovalReceiptRow,
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  await pool.query(
    `INSERT INTO approval_receipts (
       receipt_id, tenant_id, project_id, opportunity_id,
       resource_type, resource_id, release_id, version,
       expected_rendered_sha256, approver_actor_id, reviewer_actor_id,
       sod_mode, self_review_marker, policy_epoch, control_epoch,
       operation_id, idempotency_key, recorded_at
     )
     VALUES (
       $1, $2, $3, $4,
       $5, $6, $7, $8,
       $9, $10, $11,
       $12, $13, $14, $15,
       $16, $17, $18
     )
     ON CONFLICT (receipt_id) DO NOTHING`,
    [
      receipt.receiptId,
      receipt.tenantId,
      receipt.projectId,
      receipt.opportunityId,
      receipt.resourceType,
      receipt.resourceId,
      receipt.releaseId,
      receipt.version,
      receipt.expectedRenderedSha256,
      receipt.approverActorId,
      receipt.reviewerActorId,
      receipt.sodMode,
      receipt.selfReviewMarker,
      receipt.policyEpoch,
      receipt.controlEpoch,
      receipt.operationId,
      receipt.idempotencyKey,
      receipt.recordedAt,
    ],
  );
}

export async function pgLoadApprovalReceipts(
  pool: Pool,
  tenantId: string,
): Promise<PersistedApprovalReceiptRow[]> {
  await ensureCorePersistenceSchema(pool);
  const res = await pool.query<{
    receipt_id: string;
    tenant_id: string;
    project_id: string;
    opportunity_id: string;
    resource_type: 'deliverable_draft' | 'release';
    resource_id: string;
    release_id: string;
    version: number;
    expected_rendered_sha256: string;
    approver_actor_id: string;
    reviewer_actor_id: string;
    sod_mode: 'two_person' | 'single_person_self_review';
    self_review_marker: boolean;
    policy_epoch: string | number;
    control_epoch: string | number;
    operation_id: string | null;
    idempotency_key: string | null;
    recorded_at: Date | string;
  }>(
    `SELECT * FROM approval_receipts WHERE tenant_id = $1 ORDER BY recorded_at ASC`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    receiptId: r.receipt_id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    opportunityId: r.opportunity_id,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    releaseId: r.release_id,
    version: Number(r.version),
    expectedRenderedSha256: r.expected_rendered_sha256,
    approverActorId: r.approver_actor_id,
    reviewerActorId: r.reviewer_actor_id,
    sodMode: r.sod_mode,
    selfReviewMarker: Boolean(r.self_review_marker),
    policyEpoch: Number(r.policy_epoch),
    controlEpoch: Number(r.control_epoch),
    operationId: r.operation_id,
    idempotencyKey: r.idempotency_key,
    recordedAt:
      r.recorded_at instanceof Date
        ? r.recorded_at.toISOString()
        : new Date(r.recorded_at).toISOString(),
  }));
}

export async function pgUpsertConversation(
  pool: Pool,
  bundle: PersistedConversationBundle,
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const t = bundle.thread;
    await client.query(
      `INSERT INTO conversations (
         id, tenant_id, project_id, opportunity_id, actor_id, bot_id,
         title, execution_mode, byos_client, selected_model_id, mode_policy,
         model_call_count, version, policy_epoch, control_epoch,
         switch_history, leaf_receipts, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11::jsonb,
         $12, $13, $14, $15,
         $16::jsonb, $17::jsonb, $18, $19
       )
       ON CONFLICT (id) DO UPDATE SET
         execution_mode = EXCLUDED.execution_mode,
         byos_client = EXCLUDED.byos_client,
         selected_model_id = EXCLUDED.selected_model_id,
         mode_policy = EXCLUDED.mode_policy,
         model_call_count = EXCLUDED.model_call_count,
         version = EXCLUDED.version,
         policy_epoch = EXCLUDED.policy_epoch,
         control_epoch = EXCLUDED.control_epoch,
         switch_history = EXCLUDED.switch_history,
         leaf_receipts = EXCLUDED.leaf_receipts,
         updated_at = EXCLUDED.updated_at`,
      [
        t.conversationId,
        t.tenantId,
        t.projectId,
        t.opportunityId,
        t.actorId,
        t.botId,
        t.title,
        t.executionMode,
        t.byosClient,
        t.selectedModelId,
        JSON.stringify(t.modePolicy),
        t.modelCallCount,
        t.version,
        t.policyEpoch,
        t.controlEpoch,
        JSON.stringify(bundle.switchHistory),
        JSON.stringify(bundle.leafReceipts),
        t.createdAt,
        t.updatedAt,
      ],
    );

    for (let i = 0; i < t.messages.length; i += 1) {
      const msg = t.messages[i]!;
      const dbRole = msg.role === 'system' ? 'system_notice' : msg.role;
      const contentSha256 = createHash('sha256')
        .update(msg.content, 'utf8')
        .digest('hex');
      await client.query(
        `INSERT INTO conversation_messages (
           id, tenant_id, project_id, thread_id, opportunity_id,
           author_user_id, role, turn_index, execution_mode,
           content_text, content_sha256, policy_epoch, control_epoch,
           metadata, created_at
         )
         VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11, $12, $13,
           $14::jsonb, $15
         )
         ON CONFLICT (tenant_id, thread_id, turn_index) DO UPDATE SET
           content_text = EXCLUDED.content_text,
           content_sha256 = EXCLUDED.content_sha256,
           metadata = EXCLUDED.metadata`,
        [
          msg.messageId,
          t.tenantId,
          t.projectId,
          t.conversationId,
          t.opportunityId,
          t.actorId,
          dbRole,
          i + 1,
          msg.receipt?.executionMode ?? t.executionMode,
          msg.content,
          contentSha256,
          msg.receipt?.policyEpoch ?? t.policyEpoch,
          msg.receipt?.controlEpoch ?? t.controlEpoch,
          JSON.stringify({ receipt: msg.receipt ?? null }),
          msg.createdAt,
        ],
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function pgLoadConversations(
  pool: Pool,
  tenantId: string,
): Promise<PersistedConversationBundle[]> {
  await ensureCorePersistenceSchema(pool);
  const convRes = await pool.query<{
    id: string;
    tenant_id: string;
    project_id: string;
    opportunity_id: string | null;
    actor_id: string;
    bot_id: string;
    title: string;
    execution_mode: ExecutionMode;
    byos_client: ByosClientKind | null;
    selected_model_id: string;
    mode_policy: ConversationThread['modePolicy'];
    model_call_count: number;
    version: number;
    policy_epoch: string | number;
    control_epoch: string | number;
    switch_history: ModelSwitchEvent[] | null;
    leaf_receipts: LeafTurnUsageReceipt[] | null;
    created_at: Date | string;
    updated_at: Date | string;
  }>(
    `SELECT * FROM conversations WHERE tenant_id = $1 ORDER BY created_at ASC`,
    [tenantId],
  );

  if (convRes.rows.length === 0) return [];

  const msgRes = await pool.query<{
    id: string;
    thread_id: string;
    role: 'user' | 'assistant' | 'system_notice';
    turn_index: number;
    content_text: string;
    metadata: { receipt?: ConversationMessage['receipt'] } | null;
    created_at: Date | string;
  }>(
    `SELECT id, thread_id, role, turn_index, content_text, metadata, created_at
     FROM conversation_messages
     WHERE tenant_id = $1
     ORDER BY thread_id ASC, turn_index ASC`,
    [tenantId],
  );

  const msgsByThread = new Map<string, ConversationMessage[]>();
  for (const m of msgRes.rows) {
    const arr = msgsByThread.get(m.thread_id) ?? [];
    arr.push({
      messageId: m.id,
      role: m.role === 'system_notice' ? 'system' : m.role,
      content: m.content_text,
      createdAt:
        m.created_at instanceof Date
          ? m.created_at.toISOString()
          : new Date(m.created_at).toISOString(),
      receipt: m.metadata?.receipt ?? null,
    });
    msgsByThread.set(m.thread_id, arr);
  }

  const toIso = (v: Date | string): string =>
    v instanceof Date ? v.toISOString() : new Date(v).toISOString();

  return convRes.rows.map((r) => ({
    thread: {
      conversationId: r.id,
      tenantId: r.tenant_id,
      projectId: r.project_id,
      opportunityId: r.opportunity_id,
      actorId: r.actor_id,
      botId: r.bot_id,
      title: r.title,
      executionMode: r.execution_mode,
      byosClient: r.byos_client,
      selectedModelId: r.selected_model_id,
      modePolicy: r.mode_policy,
      modelCallCount: Number(r.model_call_count),
      version: Number(r.version),
      policyEpoch: Number(r.policy_epoch),
      controlEpoch: Number(r.control_epoch),
      messages: msgsByThread.get(r.id) ?? [],
      auditEvents: [],
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    },
    switchHistory: Array.isArray(r.switch_history) ? r.switch_history : [],
    leafReceipts: Array.isArray(r.leaf_receipts) ? r.leaf_receipts : [],
  }));
}

export async function pgUpsertCommandIdempotency(
  pool: Pool,
  record: PersistedIdempotencyRow,
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  const rowId = `idem_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const opId =
    record.operationId ??
    `op_auto_${createHash('sha256')
      .update(`${record.tenantId}:${record.actorId}:${record.scope}:${record.idempotencyKey}`)
      .digest('hex')
      .slice(0, 20)}`;
  await pool.query(
    `INSERT INTO command_idempotency (
       id, tenant_id, actor_id, idempotency_key, operation_id,
       scope, intent, params_hash, if_match_version,
       response_status, response_snapshot,
       outcome_status, run_id, audit_event_id, etag_version, created_at
     )
     VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9,
       $10, $11::jsonb,
       $12, $13, $14, $15, $16
     )
     ON CONFLICT (tenant_id, actor_id, scope, idempotency_key) DO UPDATE SET
       response_status = EXCLUDED.response_status,
       response_snapshot = EXCLUDED.response_snapshot,
       outcome_status = EXCLUDED.outcome_status,
       run_id = EXCLUDED.run_id,
       audit_event_id = EXCLUDED.audit_event_id,
       etag_version = EXCLUDED.etag_version`,
    [
      rowId,
      record.tenantId,
      record.actorId,
      record.idempotencyKey,
      opId,
      record.scope,
      record.scope,
      record.paramsHash,
      record.expectedVersion ?? record.etagVersion ?? 1,
      record.status,
      JSON.stringify(record.body),
      record.outcomeStatus,
      record.runId,
      record.auditEventId,
      record.etagVersion ?? null,
      record.createdAt,
    ],
  );
}

export async function pgLoadCommandIdempotency(
  pool: Pool,
  tenantId: string,
): Promise<PersistedIdempotencyRow[]> {
  await ensureCorePersistenceSchema(pool);
  const res = await pool.query<{
    tenant_id: string;
    actor_id: string;
    idempotency_key: string;
    operation_id: string;
    scope: string;
    params_hash: string;
    if_match_version: number;
    response_status: number;
    response_snapshot: Record<string, unknown>;
    outcome_status: 'completed' | 'failed' | 'outcome_unknown';
    run_id: string | null;
    audit_event_id: string | null;
    etag_version: number | null;
    created_at: Date | string;
  }>(
    `SELECT tenant_id, actor_id, idempotency_key, operation_id, scope,
            params_hash, if_match_version, response_status, response_snapshot,
            outcome_status, run_id, audit_event_id, etag_version, created_at
     FROM command_idempotency
     WHERE tenant_id = $1`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    tenantId: r.tenant_id,
    actorId: r.actor_id,
    scope: r.scope,
    idempotencyKey: r.idempotency_key,
    operationId: r.operation_id.startsWith('op_auto_') ? null : r.operation_id,
    paramsHash: r.params_hash,
    expectedVersion: Number(r.if_match_version),
    outcomeStatus: r.outcome_status ?? 'completed',
    runId: r.run_id ?? null,
    auditEventId: r.audit_event_id ?? null,
    status: Number(r.response_status),
    body: r.response_snapshot ?? {},
    etagVersion:
      r.etag_version !== null && r.etag_version !== undefined
        ? Number(r.etag_version)
        : undefined,
    createdAt:
      r.created_at instanceof Date
        ? r.created_at.toISOString()
        : new Date(r.created_at).toISOString(),
  }));
}

export async function pgUpsertDualDeviceDecisionResource(
  pool: Pool,
  resource: VersionedDecisionResource,
): Promise<void> {
  await ensureCorePersistenceSchema(pool);
  await pool.query(
    `INSERT INTO dual_device_decision_resources (
       tenant_id, resource_type, resource_id, project_id, opportunity_id,
       version, evidence_version, policy_epoch, control_epoch, status,
       effective_executor_id, dispatch_count, active_decision,
       decision_log, conflicts, late_stale_results, updated_at
     )
     VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9, $10,
       $11, $12, $13::jsonb,
       $14::jsonb, $15::jsonb, $16::jsonb, $17
     )
     ON CONFLICT (tenant_id, resource_type, resource_id) DO UPDATE SET
       project_id = EXCLUDED.project_id,
       opportunity_id = EXCLUDED.opportunity_id,
       version = EXCLUDED.version,
       evidence_version = EXCLUDED.evidence_version,
       policy_epoch = EXCLUDED.policy_epoch,
       control_epoch = EXCLUDED.control_epoch,
       status = EXCLUDED.status,
       effective_executor_id = EXCLUDED.effective_executor_id,
       dispatch_count = EXCLUDED.dispatch_count,
       active_decision = EXCLUDED.active_decision,
       decision_log = EXCLUDED.decision_log,
       conflicts = EXCLUDED.conflicts,
       late_stale_results = EXCLUDED.late_stale_results,
       updated_at = EXCLUDED.updated_at`,
    [
      resource.tenantId,
      resource.resourceType,
      resource.resourceId,
      resource.projectId,
      resource.opportunityId,
      resource.version,
      resource.evidenceVersion,
      resource.policyEpoch,
      resource.controlEpoch,
      resource.status,
      resource.effectiveExecutorId,
      resource.dispatchCount,
      resource.activeDecision ? JSON.stringify(resource.activeDecision) : null,
      JSON.stringify(resource.decisionLog),
      JSON.stringify(resource.conflicts),
      JSON.stringify(resource.lateStaleResults),
      resource.updatedAt,
    ],
  );
}

export async function pgLoadDualDeviceDecisionResources(
  pool: Pool,
  tenantId: string,
): Promise<VersionedDecisionResource[]> {
  await ensureCorePersistenceSchema(pool);
  const res = await pool.query<{
    tenant_id: string;
    resource_type: VersionedDecisionResource['resourceType'];
    resource_id: string;
    project_id: string;
    opportunity_id: string;
    version: number;
    evidence_version: number;
    policy_epoch: string | number;
    control_epoch: string | number;
    status: VersionedDecisionResource['status'];
    effective_executor_id: string | null;
    dispatch_count: number;
    active_decision: VersionedDecisionResource['activeDecision'];
    decision_log: VersionedDecisionResource['decisionLog'] | null;
    conflicts: VersionedDecisionResource['conflicts'] | null;
    late_stale_results: VersionedDecisionResource['lateStaleResults'] | null;
    updated_at: Date | string;
  }>(
    `SELECT tenant_id, resource_type, resource_id, project_id, opportunity_id,
            version, evidence_version, policy_epoch, control_epoch, status,
            effective_executor_id, dispatch_count, active_decision,
            decision_log, conflicts, late_stale_results, updated_at
     FROM dual_device_decision_resources
     WHERE tenant_id = $1`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    tenantId: r.tenant_id,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    projectId: r.project_id,
    opportunityId: r.opportunity_id,
    version: Number(r.version),
    evidenceVersion: Number(r.evidence_version),
    policyEpoch: Number(r.policy_epoch),
    controlEpoch: Number(r.control_epoch),
    status: r.status,
    effectiveExecutorId: r.effective_executor_id ?? null,
    dispatchCount: Number(r.dispatch_count),
    maxConcurrentDispatches: 1,
    activeDecision: r.active_decision ?? null,
    decisionLog: Array.isArray(r.decision_log) ? r.decision_log : [],
    conflicts: Array.isArray(r.conflicts) ? r.conflicts : [],
    lateStaleResults: Array.isArray(r.late_stale_results)
      ? r.late_stale_results
      : [],
    updatedAt:
      r.updated_at instanceof Date
        ? r.updated_at.toISOString()
        : new Date(r.updated_at).toISOString(),
  }));
}
