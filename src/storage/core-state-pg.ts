import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Actor, ExecutionMode, Session, Tenant } from '@contracts/identity';
import type { DeliverableDraftRecord } from '@contracts/deliverables';
import type { ArtifactRecord, ReleaseRecord } from '@contracts/releases';
import {
  internalBucketToPublicEpoch,
  publicEpochToInternalBucket,
} from '@/control-plane/epoch-memory';
import type {
  ConversationMessage,
  ConversationThread,
  ByosClientKind,
} from '@/domain/conversations/service';
import type {
  LeafTurnUsageReceipt,
  ModelSwitchEvent,
} from '@/domain/conversations/model-switch';
import type { ConversationVersionSnapshot } from '@/domain/conversations/multiturn';
import type {
  LateStaleResultRecord,
  SubmitDualDeviceDecisionResult,
  VersionedDecisionResource,
} from '@/policy/device-trust';

export type PgQueryable = Pool | PoolClient;

export class CorePersistenceUnavailableError extends Error {
  readonly code = 'PG_CORE_PERSISTENCE_UNAVAILABLE' as const;
  readonly status = 503 as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CorePersistenceUnavailableError';
  }
}

export class DurableVersionConflictError extends Error {
  readonly code:
    | 'CONFLICT_PARAMS_OR_INVALIDATED'
    | 'PRECONDITION_VERSION_MISMATCH'
    | 'CONTROL_EPOCH_STALE';
  readonly status: 409 | 412;

  constructor(
    status: 409 | 412,
    code:
      | 'CONFLICT_PARAMS_OR_INVALIDATED'
      | 'PRECONDITION_VERSION_MISMATCH'
      | 'CONTROL_EPOCH_STALE',
    message: string,
  ) {
    super(message);
    this.name = 'DurableVersionConflictError';
    this.status = status;
    this.code = code;
  }
}

export interface PersistedInboxRow {
  inboxId: string;
  tenantId: string;
  projectId: string;
  recipientActorId: string;
  sourceResourceType: 'opportunity' | 'work_item' | 'handoff' | 'deliverable_draft';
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
  preservedSnapshots?: ConversationVersionSnapshot[];
}

export interface PersistedOpportunityEvidenceRow {
  evidenceId: string;
  tenantId: string;
  opportunityId: string;
  evidenceVersion: number;
  sourceTitle: string;
  evidenceKind: string;
  excerpt: string;
  digest: string;
  observedDate: string;
  expired: boolean;
  isHiddenDependent: boolean;
  createdAt: string;
}

export interface PersistedDualDeviceDecisionResourceBundle {
  resource: VersionedDecisionResource;
  opReplayCache: Record<
    string,
    { paramsHash: string; result: SubmitDualDeviceDecisionResult }
  >;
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
  outcomeStatus: 'in_flight' | 'completed' | 'failed' | 'outcome_unknown';
  runId: string | null;
  auditEventId: string | null;
  status: number;
  body: Record<string, unknown>;
  etagVersion?: number;
  createdAt: string;
}

export interface PersistedDeviceTrustSessionRow {
  deviceTrustId: string;
  tenantId: string;
  actorId: string;
  sessionId: string;
  deviceId: string;
  deviceKind: 'mac_web' | 'iphone_safari' | 'desktop_tauri' | 'mobile_rn';
  deviceLabel: string;
  originUrl: string;
  trustStatus: 'trusted' | 'unbound_revoked';
  controlEpochAtBind: number;
  controlEpochAtRevoke: number | null;
  boundAt: string;
  unboundAt: string | null;
  tokenDigestSha256: string | null;
}

export type PgReserveIdempotencyResult =
  | { kind: 'reserved' }
  | { kind: 'replay'; record: PersistedIdempotencyRow }
  | { kind: 'reconciled_orphan_failed'; message: string };

const schemaReadyByPool = new WeakMap<Pool, Promise<void>>();

const W0_A_IDEMPOTENT_DDL = `
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS explicit_authorized_execution_mode TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'sessions_explicit_auth_mode_chk'
      AND conrelid = 'sessions'::regclass
  ) THEN
    ALTER TABLE sessions
      ADD CONSTRAINT sessions_explicit_auth_mode_chk
      CHECK (
        explicit_authorized_execution_mode IS NULL
        OR explicit_authorized_execution_mode IN ('byok', 'n1x_vllm', 'byos_internal_self_use')
      );
  END IF;
END $$;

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
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT conversations_exec_mode_chk
    CHECK (execution_mode IN ('byok', 'n1x_vllm', 'byos_internal_self_use')),
  CONSTRAINT conversations_byos_client_chk
    CHECK (byos_client IS NULL OR byos_client IN ('agy', 'codex')),
  CONSTRAINT conversations_version_positive_chk CHECK (version >= 1)
);

CREATE INDEX IF NOT EXISTS conversations_tenant_actor_idx
  ON conversations (tenant_id, actor_id, project_id);

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS preserved_snapshots JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'conversations_exec_mode_chk'
      AND conrelid = 'conversations'::regclass
  ) THEN
    ALTER TABLE conversations
      ADD CONSTRAINT conversations_exec_mode_chk
      CHECK (execution_mode IN ('byok', 'n1x_vllm', 'byos_internal_self_use'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'conversations_byos_client_chk'
      AND conrelid = 'conversations'::regclass
  ) THEN
    ALTER TABLE conversations
      ADD CONSTRAINT conversations_byos_client_chk
      CHECK (byos_client IS NULL OR byos_client IN ('agy', 'codex'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'conversations_version_positive_chk'
      AND conrelid = 'conversations'::regclass
  ) THEN
    ALTER TABLE conversations
      ADD CONSTRAINT conversations_version_positive_chk
      CHECK (version >= 1);
  END IF;
END $$;

ALTER TABLE inbox_items
  ADD COLUMN IF NOT EXISTS project_id TEXT NOT NULL DEFAULT 'proj_synth_pilot_a',
  ADD COLUMN IF NOT EXISTS summary TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS closed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS approval_signed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'inbox_items_read_never_signs_chk'
      AND conrelid = 'inbox_items'::regclass
  ) THEN
    ALTER TABLE inbox_items
      ADD CONSTRAINT inbox_items_read_never_signs_chk
      CHECK (approval_signed = FALSE);
  END IF;
END $$;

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
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT approval_receipts_resource_type_chk
    CHECK (resource_type IN ('deliverable_draft', 'release')),
  CONSTRAINT approval_receipts_sod_mode_chk
    CHECK (sod_mode IN ('two_person', 'single_person_self_review'))
);

CREATE INDEX IF NOT EXISTS approval_receipts_tenant_resource_idx
  ON approval_receipts (tenant_id, resource_type, resource_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_approval_receipts_resource_version
  ON approval_receipts (tenant_id, resource_type, resource_id, version);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_receipts_resource_type_chk'
      AND conrelid = 'approval_receipts'::regclass
  ) THEN
    ALTER TABLE approval_receipts
      ADD CONSTRAINT approval_receipts_resource_type_chk
      CHECK (resource_type IN ('deliverable_draft', 'release'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_receipts_sod_mode_chk'
      AND conrelid = 'approval_receipts'::regclass
  ) THEN
    ALTER TABLE approval_receipts
      ADD CONSTRAINT approval_receipts_sod_mode_chk
      CHECK (sod_mode IN ('two_person', 'single_person_self_review'));
  END IF;
END $$;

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
  op_replay_cache JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, resource_type, resource_id),
  CONSTRAINT dual_device_decision_resource_type_chk
    CHECK (resource_type IN ('release', 'deliverable_draft', 'work_item')),
  CONSTRAINT dual_device_decision_status_chk
    CHECK (status IN (
      'pending_review',
      'approved',
      'returned_for_revision',
      'revoked_invalidated',
      'cancelled',
      'reassigned',
      'invalidated_by_evidence'
    ))
);

ALTER TABLE dual_device_decision_resources
  ADD COLUMN IF NOT EXISTS op_replay_cache JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'dual_device_decision_resource_type_chk'
      AND conrelid = 'dual_device_decision_resources'::regclass
  ) THEN
    ALTER TABLE dual_device_decision_resources
      ADD CONSTRAINT dual_device_decision_resource_type_chk
      CHECK (resource_type IN ('release', 'deliverable_draft', 'work_item'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'dual_device_decision_status_chk'
      AND conrelid = 'dual_device_decision_resources'::regclass
  ) THEN
    ALTER TABLE dual_device_decision_resources
      ADD CONSTRAINT dual_device_decision_status_chk
      CHECK (status IN (
        'pending_review',
        'approved',
        'returned_for_revision',
        'revoked_invalidated',
        'cancelled',
        'reassigned',
        'invalidated_by_evidence'
      ));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS dual_device_decision_resources_tenant_project_idx
  ON dual_device_decision_resources (tenant_id, project_id, updated_at DESC);

ALTER TABLE device_trust_sessions
  ADD COLUMN IF NOT EXISTS token_digest_sha256 TEXT;
`;

export async function ensureCorePersistenceSchema(pool: Pool): Promise<void> {
  const existing = schemaReadyByPool.get(pool);
  if (existing) {
    return existing;
  }
  const initPromise = (async () => {
    let client: PoolClient | null = null;
    try {
      client = await pool.connect();
      await client.query(W0_A_IDEMPOTENT_DDL);
    } catch (err) {
      schemaReadyByPool.delete(pool);
      throw new CorePersistenceUnavailableError(
        `PG_CORE_PERSISTENCE_UNAVAILABLE: Failed to initialize core PG18 schema (${err instanceof Error ? err.message : String(err)})`,
        { cause: err },
      );
    } finally {
      client?.release();
    }
  })();
  schemaReadyByPool.set(pool, initPromise);
  return initPromise;
}

function isPgPool(queryable: PgQueryable): queryable is Pool {
  return typeof (queryable as { release?: unknown }).release !== 'function';
}

async function ensureSchemaIfPool(queryable: PgQueryable): Promise<void> {
  if (isPgPool(queryable)) {
    await ensureCorePersistenceSchema(queryable);
  }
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
  pool: PgQueryable,
  opp: PersistedOpportunityRow,
  options?: { expectedEvidenceVersion?: number },
): Promise<void> {
  await ensureSchemaIfPool(pool);
  const whereClause =
    options?.expectedEvidenceVersion !== undefined
      ? `WHERE opportunities.evidence_version = $10`
      : `WHERE opportunities.evidence_version <= EXCLUDED.evidence_version`;
  const params: unknown[] = [
    opp.opportunityId,
    opp.tenantId,
    opp.projectId,
    opp.codeName,
    opp.title,
    opp.evidenceVersion,
    opp.policyEpoch,
    opp.buyerVerified,
    opp.updatedAt,
  ];
  if (options?.expectedEvidenceVersion !== undefined) {
    params.push(options.expectedEvidenceVersion);
  }
  const res = await pool.query(
    `INSERT INTO opportunities (
       id, tenant_id, project_id, code_name, title,
       evidence_version, policy_epoch, buyer_verified, source_read_only, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9)
     ON CONFLICT (id) DO UPDATE SET
       evidence_version = EXCLUDED.evidence_version,
       policy_epoch = GREATEST(opportunities.policy_epoch, EXCLUDED.policy_epoch),
       buyer_verified = opportunities.buyer_verified OR EXCLUDED.buyer_verified,
       updated_at = EXCLUDED.updated_at
     ${whereClause}`,
    params,
  );
  if (res.rowCount === 0) {
    throw new DurableVersionConflictError(
      412,
      'PRECONDITION_VERSION_MISMATCH',
      `Stale opportunity write rejected for ${opp.opportunityId}: durable PG18 evidence_version changed`,
    );
  }
}

export async function pgAssertOpportunityEvidenceVersion(
  queryable: PgQueryable,
  opportunityId: string,
  expectedEvidenceVersion: number,
): Promise<{ evidenceVersion: number; buyerVerified: boolean } | null> {
  await ensureSchemaIfPool(queryable);
  const res = await queryable.query<{
    evidence_version: number;
    buyer_verified: boolean;
  }>(
    `SELECT evidence_version, buyer_verified
     FROM opportunities
     WHERE id = $1
     FOR UPDATE`,
    [opportunityId],
  );
  const row = res.rows[0];
  if (!row) return null;
  const durableVersion = Number(row.evidence_version);
  if (durableVersion !== expectedEvidenceVersion) {
    throw new DurableVersionConflictError(
      412,
      'PRECONDITION_VERSION_MISMATCH',
      `Durable PG18 opportunity ${opportunityId} evidence_version mismatch: expected v${expectedEvidenceVersion}, durable v${durableVersion}`,
    );
  }
  return {
    evidenceVersion: durableVersion,
    buyerVerified: Boolean(row.buyer_verified),
  };
}

export async function pgInsertOpportunityEvidence(
  queryable: PgQueryable,
  ev: PersistedOpportunityEvidenceRow,
): Promise<void> {
  await ensureSchemaIfPool(queryable);
  await queryable.query(
    `INSERT INTO opportunity_evidence (
       id, tenant_id, opportunity_id, evidence_version,
       source_title, evidence_kind, excerpt, sha256_digest,
       observed_date, is_expired, is_hidden_dependent, created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (id) DO NOTHING`,
    [
      ev.evidenceId,
      ev.tenantId,
      ev.opportunityId,
      ev.evidenceVersion,
      ev.sourceTitle,
      ev.evidenceKind,
      ev.excerpt,
      ev.digest,
      ev.observedDate,
      ev.expired,
      ev.isHiddenDependent,
      ev.createdAt,
    ],
  );
}

export async function pgLoadOpportunityEvidence(
  queryable: PgQueryable,
  tenantId: string,
): Promise<PersistedOpportunityEvidenceRow[]> {
  await ensureSchemaIfPool(queryable);
  const res = await queryable.query<{
    id: string;
    tenant_id: string;
    opportunity_id: string;
    evidence_version: number;
    source_title: string;
    evidence_kind: string;
    excerpt: string;
    sha256_digest: string;
    observed_date: string;
    is_expired: boolean;
    is_hidden_dependent: boolean;
    created_at: Date | string;
  }>(
    `SELECT id, tenant_id, opportunity_id, evidence_version,
            source_title, evidence_kind, excerpt, sha256_digest,
            observed_date, is_expired, is_hidden_dependent, created_at
     FROM opportunity_evidence
     WHERE tenant_id = $1
     ORDER BY created_at ASC, id ASC`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    evidenceId: r.id,
    tenantId: r.tenant_id,
    opportunityId: r.opportunity_id,
    evidenceVersion: Number(r.evidence_version),
    sourceTitle: r.source_title,
    evidenceKind: r.evidence_kind,
    excerpt: r.excerpt,
    digest: r.sha256_digest,
    observedDate: r.observed_date,
    expired: Boolean(r.is_expired),
    isHiddenDependent: Boolean(r.is_hidden_dependent),
    createdAt:
      r.created_at instanceof Date
        ? r.created_at.toISOString()
        : new Date(r.created_at).toISOString(),
  }));
}

export async function pgLoadOpportunityStates(
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedOpportunityRow[]> {
  await ensureSchemaIfPool(pool);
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
  pool: PgQueryable,
  session: Session,
  explicitAuthorizedExecutionMode: ExecutionMode | null = null,
): Promise<void> {
  await ensureSchemaIfPool(pool);
  await pool.query(
    `INSERT INTO sessions (
       id, tenant_id, user_id, device_id, device_type,
       policy_epoch, control_epoch, execution_mode,
       explicit_authorized_execution_mode, issued_at, expires_at, revoked_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (id) DO UPDATE SET
       policy_epoch = GREATEST(sessions.policy_epoch, EXCLUDED.policy_epoch),
       control_epoch = GREATEST(sessions.control_epoch, EXCLUDED.control_epoch),
       execution_mode = EXCLUDED.execution_mode,
       explicit_authorized_execution_mode = EXCLUDED.explicit_authorized_execution_mode,
       revoked_at = COALESCE(sessions.revoked_at, EXCLUDED.revoked_at)`,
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
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedSessionRow[]> {
  await ensureSchemaIfPool(pool);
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
  pool: PgQueryable,
  params: {
    tenantId: string;
    opportunityId: string | null;
    epochValue: number;
    actorId: string;
    reason: string;
  },
): Promise<void> {
  await ensureSchemaIfPool(pool);
  // Codex P1-03: Persist canonical internal bucket epoch (`publicEpoch - 1`, >= 1)
  // matching `control-worker.ts` so worker reload never double-increments public epoch!
  const internalBucket = publicEpochToInternalBucket(params.epochValue);
  if (internalBucket < 1) {
    return;
  }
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
      internalBucket,
      commandId,
      params.actorId,
      params.reason,
      t0Ns,
    ],
  );
}

export async function pgLoadLatestControlEpochs(
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedControlEpochRow[]> {
  await ensureSchemaIfPool(pool);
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
    epochValue: internalBucketToPublicEpoch(Number(r.max_epoch)),
  }));
}

export async function pgUpsertInboxItem(
  pool: PgQueryable,
  item: PersistedInboxRow,
): Promise<void> {
  await ensureSchemaIfPool(pool);
  const res = await pool.query(
    `INSERT INTO inbox_items (
       id, tenant_id, project_id, recipient_user_id,
       source_resource_type, source_resource_id, source_version,
       category, title, summary, is_read, closed, approval_signed,
       read_at, revoked_at, created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, FALSE, $13, $14, $15)
     ON CONFLICT (id) DO UPDATE SET
       source_version = GREATEST(inbox_items.source_version, EXCLUDED.source_version),
       is_read = inbox_items.is_read OR EXCLUDED.is_read,
       closed = inbox_items.closed OR EXCLUDED.closed,
       approval_signed = FALSE,
       read_at = COALESCE(inbox_items.read_at, EXCLUDED.read_at),
       revoked_at = COALESCE(inbox_items.revoked_at, EXCLUDED.revoked_at)
     WHERE inbox_items.source_version <= EXCLUDED.source_version`,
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
  if (res.rowCount === 0) {
    throw new DurableVersionConflictError(
      412,
      'PRECONDITION_VERSION_MISMATCH',
      `Stale inbox item write rejected for ${item.inboxId}: durable source_version exceeds v${item.sourceVersion}`,
    );
  }
}

export async function pgLoadInboxItems(
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedInboxRow[]> {
  await ensureSchemaIfPool(pool);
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

export async function pgLockReleaseForUpdate(
  queryable: PgQueryable,
  releaseId: string,
): Promise<{ status: string; version: number } | null> {
  await ensureSchemaIfPool(queryable);
  const res = await queryable.query<{ status: string; version: number }>(
    `SELECT status, version FROM releases WHERE id = $1 FOR UPDATE`,
    [releaseId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return { status: row.status, version: Number(row.version ?? 1) };
}

export async function pgUpsertRelease(
  pool: PgQueryable,
  rel: PersistedReleaseRow,
): Promise<void> {
  await ensureSchemaIfPool(pool);
  const rec = rel.record;
  const sod = rec.smeSeparationOfDuties;
  const res = await pool.query(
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
       revocation_reason = COALESCE(EXCLUDED.revocation_reason, releases.revocation_reason),
       control_epoch = GREATEST(releases.control_epoch, EXCLUDED.control_epoch),
       server_receipt_id = COALESCE(releases.server_receipt_id, EXCLUDED.server_receipt_id),
       invalidated_at = COALESCE(releases.invalidated_at, EXCLUDED.invalidated_at)
     WHERE releases.version <= EXCLUDED.version
       AND NOT (releases.status IN ('revoked', 'invalidated', 'expired') AND EXCLUDED.status = 'active')`,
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
  if (res.rowCount === 0) {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `Stale release write rejected for ${rec.releaseId}: durable PG18 release state is newer or revoked/invalidated`,
    );
  }
}

export async function pgLoadReleases(
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedReleaseRow[]> {
  await ensureSchemaIfPool(pool);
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
  pool: PgQueryable,
  entry: PersistedArtifactRow,
): Promise<void> {
  await ensureSchemaIfPool(pool);
  const rec = entry.record;
  const contentBase64 =
    entry.bytes.byteLength > 0
      ? Buffer.from(entry.bytes).toString('base64')
      : null;
  const res = await pool.query(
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
       content_base64 = CASE
         WHEN artifacts.content_base64 IS NULL
           AND EXCLUDED.content_base64 IS NOT NULL
           AND artifacts.sha256_digest = EXCLUDED.sha256_digest
           AND artifacts.byte_length = EXCLUDED.byte_length
           THEN EXCLUDED.content_base64
         ELSE artifacts.content_base64
       END,
       original_release_epoch = CASE
         WHEN artifacts.approval_status = 'draft_pending_review' AND EXCLUDED.approval_status = 'approved_internal_only'
           THEN GREATEST(artifacts.original_release_epoch, EXCLUDED.original_release_epoch)
         ELSE artifacts.original_release_epoch
       END,
       control_epoch = GREATEST(artifacts.control_epoch, EXCLUDED.control_epoch),
       superseded_by_artifact_id = COALESCE(artifacts.superseded_by_artifact_id, EXCLUDED.superseded_by_artifact_id),
       revoked_at = COALESCE(artifacts.revoked_at, EXCLUDED.revoked_at),
       revocation_reason = COALESCE(artifacts.revocation_reason, EXCLUDED.revocation_reason)
     WHERE (artifacts.approval_status <> 'invalidated' OR EXCLUDED.approval_status = 'invalidated')
       AND NOT (artifacts.approval_status = 'approved_internal_only' AND EXCLUDED.approval_status IN ('draft_pending_review', 'returned_for_revision'))
       AND NOT (artifacts.approval_status = 'returned_for_revision' AND EXCLUDED.approval_status = 'approved_internal_only')`,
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
  if (res.rowCount === 0) {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `Stale artifact state transition rejected for ${rec.artifactId}: durable PG18 artifact status forbids transition to ${rec.approvalStatus}`,
    );
  }
}

export async function pgLoadArtifacts(
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedArtifactRow[]> {
  await ensureSchemaIfPool(pool);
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
  pool: PgQueryable,
  receipt: PersistedArtifactReceiptRow,
): Promise<void> {
  await ensureSchemaIfPool(pool);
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
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedArtifactReceiptRow[]> {
  await ensureSchemaIfPool(pool);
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

export async function pgAssertDeliverableDraftMutableForApproval(
  queryable: PgQueryable,
  draftId: string,
  expectedVersion: number,
): Promise<{ version: number; status: string; approvalReceiptId: string | null } | null> {
  await ensureSchemaIfPool(queryable);
  const res = await queryable.query<{
    version: number;
    status: string;
    approval_receipt_id: string | null;
  }>(
    `SELECT version, status, approval_receipt_id
     FROM deliverable_drafts
     WHERE id = $1
     FOR UPDATE`,
    [draftId],
  );
  const row = res.rows[0];
  if (!row) return null;
  const durableVersion = Number(row.version);
  if (row.status === 'approved_internal_only') {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `DRAFT_ALREADY_APPROVED: Deliverable ${draftId} is already approved in PostgreSQL 18 (receipt=${row.approval_receipt_id ?? 'recorded'})`,
    );
  }
  if (row.status === 'returned_for_revision') {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `DRAFT_RETURNED_FOR_REVISION: Deliverable ${draftId} was returned for revision and must be redrafted before approval`,
    );
  }
  if (row.status === 'invalidated') {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `DRAFT_INVALIDATED: Deliverable ${draftId} is already invalidated in PostgreSQL 18`,
    );
  }
  if (row.status !== 'draft_pending_review') {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `DRAFT_NOT_PENDING_REVIEW: Deliverable ${draftId} status is ${row.status}`,
    );
  }
  if (durableVersion !== expectedVersion) {
    throw new DurableVersionConflictError(
      412,
      'PRECONDITION_VERSION_MISMATCH',
      `Deliverable ${draftId} version mismatch in PostgreSQL 18: expected v${expectedVersion}, durable v${durableVersion}`,
    );
  }
  return {
    version: durableVersion,
    status: row.status,
    approvalReceiptId: row.approval_receipt_id,
  };
}

export async function pgAssertDeliverableDraftMutableForReturn(
  queryable: PgQueryable,
  draftId: string,
  expectedVersion: number,
): Promise<{ version: number; status: string } | null> {
  await ensureSchemaIfPool(queryable);
  const res = await queryable.query<{
    version: number;
    status: string;
    approval_receipt_id: string | null;
  }>(
    `SELECT version, status, approval_receipt_id
     FROM deliverable_drafts
     WHERE id = $1
     FOR UPDATE`,
    [draftId],
  );
  const row = res.rows[0];
  if (!row) return null;
  const durableVersion = Number(row.version);
  if (row.status === 'approved_internal_only') {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `DRAFT_ALREADY_APPROVED: Cannot return already-approved deliverable ${draftId} (receipt=${row.approval_receipt_id ?? 'recorded'})`,
    );
  }
  if (row.status === 'returned_for_revision') {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `DRAFT_ALREADY_RETURNED: Deliverable ${draftId} is already returned for revision`,
    );
  }
  if (row.status === 'invalidated') {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `DRAFT_INVALIDATED: Deliverable ${draftId} is already invalidated in PostgreSQL 18`,
    );
  }
  if (row.status !== 'draft_pending_review') {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `DRAFT_NOT_PENDING_REVIEW: Cannot return deliverable ${draftId} in status ${row.status}`,
    );
  }
  if (durableVersion !== expectedVersion) {
    throw new DurableVersionConflictError(
      412,
      'PRECONDITION_VERSION_MISMATCH',
      `Deliverable ${draftId} version mismatch in PostgreSQL 18: expected v${expectedVersion}, durable v${durableVersion}`,
    );
  }
  return { version: durableVersion, status: row.status };
}

export async function pgAssertDeliverableDraftMutableForRedraft(
  queryable: PgQueryable,
  draftId: string,
  expectedVersion: number,
): Promise<{ version: number; status: string } | null> {
  await ensureSchemaIfPool(queryable);
  const res = await queryable.query<{ version: number; status: string }>(
    `SELECT version, status
     FROM deliverable_drafts
     WHERE id = $1
     FOR UPDATE`,
    [draftId],
  );
  const row = res.rows[0];
  if (!row) return null;
  const durableVersion = Number(row.version);
  if (row.status === 'approved_internal_only') {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `DRAFT_ALREADY_APPROVED: Deliverable ${draftId} is already approved and cannot be redrafted`,
    );
  }
  if (row.status === 'invalidated') {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `DRAFT_INVALIDATED: Deliverable ${draftId} is invalidated and cannot be redrafted`,
    );
  }
  if (durableVersion !== expectedVersion) {
    throw new DurableVersionConflictError(
      412,
      'PRECONDITION_VERSION_MISMATCH',
      `Deliverable ${draftId} version mismatch in PostgreSQL 18: expected v${expectedVersion}, durable v${durableVersion}`,
    );
  }
  return { version: durableVersion, status: row.status };
}

export async function pgUpsertDeliverableDraft(
  pool: PgQueryable,
  draft: PersistedDeliverableDraftRow,
  _options?: { enforceMonotonicUpdate?: boolean },
): Promise<void> {
  await ensureSchemaIfPool(pool);
  const rec = draft.record;
  const res = await pool.query(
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
       artifact_id = COALESCE(deliverable_drafts.artifact_id, EXCLUDED.artifact_id),
       version = EXCLUDED.version,
       status = EXCLUDED.status,
       title = EXCLUDED.title,
       sections = EXCLUDED.sections,
       rendered_sha256 = EXCLUDED.rendered_sha256,
       evidence_version = EXCLUDED.evidence_version,
       policy_epoch = GREATEST(deliverable_drafts.policy_epoch, EXCLUDED.policy_epoch),
       return_reason = EXCLUDED.return_reason,
       reviewer_user_id = EXCLUDED.reviewer_user_id,
       markdown = EXCLUDED.markdown,
       required_changes = EXCLUDED.required_changes,
       approval_decision = COALESCE(deliverable_drafts.approval_decision, EXCLUDED.approval_decision),
       approval_receipt_id = COALESCE(deliverable_drafts.approval_receipt_id, EXCLUDED.approval_receipt_id),
       approved_control_epoch = COALESCE(deliverable_drafts.approved_control_epoch, EXCLUDED.approved_control_epoch),
       approved_at = COALESCE(deliverable_drafts.approved_at, EXCLUDED.approved_at),
       updated_at = EXCLUDED.updated_at
     WHERE deliverable_drafts.version <= EXCLUDED.version
       AND NOT (deliverable_drafts.status = 'approved_internal_only' AND EXCLUDED.status IN ('draft_rendering', 'draft_pending_review', 'returned_for_revision'))
       AND NOT (deliverable_drafts.status = 'invalidated' AND EXCLUDED.status <> 'invalidated')
       AND NOT (deliverable_drafts.status = 'returned_for_revision' AND EXCLUDED.status = 'approved_internal_only' AND deliverable_drafts.version = EXCLUDED.version)
       AND NOT (
         deliverable_drafts.version = EXCLUDED.version
         AND (
           deliverable_drafts.rendered_sha256 <> EXCLUDED.rendered_sha256
           OR deliverable_drafts.markdown <> EXCLUDED.markdown
         )
       )`,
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
  if (res.rowCount === 0) {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `Stale deliverable write rejected for ${rec.draftId}: durable PG18 state forbids transition to ${rec.status} at v${rec.version}`,
    );
  }
}

export async function pgLoadDeliverableDrafts(
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedDeliverableDraftRow[]> {
  await ensureSchemaIfPool(pool);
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
  pool: PgQueryable,
  receipt: PersistedApprovalReceiptRow,
): Promise<void> {
  await ensureSchemaIfPool(pool);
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
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedApprovalReceiptRow[]> {
  await ensureSchemaIfPool(pool);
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

async function upsertConversationOnClient(
  client: PoolClient,
  bundle: PersistedConversationBundle,
  options?: { expectedPreviousVersion?: number; isCreate?: boolean },
): Promise<void> {
  const t = bundle.thread;
  const snapshots = bundle.preservedSnapshots ?? [];

  if (options?.isCreate) {
    const insRes = await client.query(
      `INSERT INTO conversations (
         id, tenant_id, project_id, opportunity_id, actor_id, bot_id,
         title, execution_mode, byos_client, selected_model_id, mode_policy,
         model_call_count, version, policy_epoch, control_epoch,
         switch_history, leaf_receipts, preserved_snapshots, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11::jsonb,
         $12, $13, $14, $15,
         $16::jsonb, $17::jsonb, $18::jsonb, $19, $20
       )
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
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
        JSON.stringify(snapshots),
        t.createdAt,
        t.updatedAt,
      ],
    );
    if (insRes.rowCount === 0) {
      throw new DurableVersionConflictError(
        409,
        'CONFLICT_PARAMS_OR_INVALIDATED',
        `Conversation ${t.conversationId} already exists in PostgreSQL 18`,
      );
    }
  } else if (options?.expectedPreviousVersion !== undefined) {
    const updRes = await client.query(
      `UPDATE conversations SET
         execution_mode = $2,
         byos_client = $3,
         selected_model_id = $4,
         mode_policy = $5::jsonb,
         model_call_count = GREATEST(conversations.model_call_count, $6),
         version = $7,
         policy_epoch = GREATEST(conversations.policy_epoch, $8),
         control_epoch = GREATEST(conversations.control_epoch, $9),
         switch_history = $10::jsonb,
         leaf_receipts = $11::jsonb,
         preserved_snapshots = CASE
           WHEN jsonb_array_length($12::jsonb) >= jsonb_array_length(conversations.preserved_snapshots)
             THEN $12::jsonb
           ELSE conversations.preserved_snapshots
         END,
         updated_at = $13
       WHERE id = $1 AND version = $14`,
      [
        t.conversationId,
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
        JSON.stringify(snapshots),
        t.updatedAt,
        options.expectedPreviousVersion,
      ],
    );
    if (updRes.rowCount === 0) {
      throw new DurableVersionConflictError(
        412,
        'PRECONDITION_VERSION_MISMATCH',
        `Stale conversation write rejected for ${t.conversationId}: durable PG18 version did not match expected v${options.expectedPreviousVersion}`,
      );
    }
  } else {
    const res = await client.query(
      `INSERT INTO conversations (
         id, tenant_id, project_id, opportunity_id, actor_id, bot_id,
         title, execution_mode, byos_client, selected_model_id, mode_policy,
         model_call_count, version, policy_epoch, control_epoch,
         switch_history, leaf_receipts, preserved_snapshots, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11::jsonb,
         $12, $13, $14, $15,
         $16::jsonb, $17::jsonb, $18::jsonb, $19, $20
       )
       ON CONFLICT (id) DO UPDATE SET
         execution_mode = EXCLUDED.execution_mode,
         byos_client = EXCLUDED.byos_client,
         selected_model_id = EXCLUDED.selected_model_id,
         mode_policy = EXCLUDED.mode_policy,
         model_call_count = GREATEST(conversations.model_call_count, EXCLUDED.model_call_count),
         version = EXCLUDED.version,
         policy_epoch = GREATEST(conversations.policy_epoch, EXCLUDED.policy_epoch),
         control_epoch = GREATEST(conversations.control_epoch, EXCLUDED.control_epoch),
         switch_history = EXCLUDED.switch_history,
         leaf_receipts = EXCLUDED.leaf_receipts,
         preserved_snapshots = CASE
           WHEN jsonb_array_length(EXCLUDED.preserved_snapshots) >= jsonb_array_length(conversations.preserved_snapshots)
             THEN EXCLUDED.preserved_snapshots
           ELSE conversations.preserved_snapshots
         END,
         updated_at = EXCLUDED.updated_at
       WHERE conversations.version < EXCLUDED.version`,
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
        JSON.stringify(snapshots),
        t.createdAt,
        t.updatedAt,
      ],
    );
    if (res.rowCount === 0) {
      throw new DurableVersionConflictError(
        412,
        'PRECONDITION_VERSION_MISMATCH',
        `Stale conversation write rejected for ${t.conversationId}: durable PG18 version is already >= v${t.version}`,
      );
    }
  }

  for (let i = 0; i < t.messages.length; i += 1) {
    const msg = t.messages[i]!;
    const dbRole = msg.role === 'system' ? 'system_notice' : msg.role;
    const contentSha256 = createHash('sha256')
      .update(msg.content, 'utf8')
      .digest('hex');
    const msgRes = await client.query(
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
       ON CONFLICT (tenant_id, thread_id, turn_index) DO NOTHING
       RETURNING id`,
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
    if (msgRes.rowCount === 0) {
      const existingMsg = await client.query<{
        id: string;
        content_sha256: string;
      }>(
        `SELECT id, content_sha256
         FROM conversation_messages
         WHERE tenant_id = $1 AND thread_id = $2 AND turn_index = $3`,
        [t.tenantId, t.conversationId, i + 1],
      );
      const durable = existingMsg.rows[0];
      if (
        !durable ||
        durable.id !== msg.messageId ||
        durable.content_sha256 !== contentSha256
      ) {
        throw new DurableVersionConflictError(
          409,
          'CONFLICT_PARAMS_OR_INVALIDATED',
          `Conflicting immutable conversation message at thread=${t.conversationId} turn_index=${i + 1}`,
        );
      }
    }
  }
}

export async function pgUpsertConversation(
  queryable: PgQueryable,
  bundle: PersistedConversationBundle,
  options?: { expectedPreviousVersion?: number; isCreate?: boolean },
): Promise<void> {
  if (!isPgPool(queryable)) {
    await upsertConversationOnClient(queryable, bundle, options);
    return;
  }
  const pool = queryable;
  await ensureCorePersistenceSchema(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await upsertConversationOnClient(client, bundle, options);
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
  pool: PgQueryable,
  tenantId: string,
  scope?: Pick<ConversationThread, 'actorId' | 'projectId' | 'botId'>,
): Promise<PersistedConversationBundle[]> {
  await ensureSchemaIfPool(pool);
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
    preserved_snapshots: ConversationVersionSnapshot[] | null;
    created_at: Date | string;
    updated_at: Date | string;
  }>(
    `SELECT * FROM conversations WHERE tenant_id = $1
       ${scope ? 'AND actor_id = $2 AND project_id = $3 AND bot_id = $4' : ''}
       ORDER BY created_at ASC, id ASC`,
    scope ? [tenantId, scope.actorId, scope.projectId, scope.botId] : [tenantId],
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
    preservedSnapshots: Array.isArray(r.preserved_snapshots)
      ? r.preserved_snapshots
      : [],
  }));
}

export interface PgIdempotencyAdvisoryLockHandle {
  acquired: true;
  client: PoolClient;
  isHeld: () => boolean;
  markBroken: () => void;
  release: () => Promise<void>;
}

function computeIdempotencyAdvisoryLockKeys(params: {
  tenantId: string;
  actorId: string;
  scope: string;
  idempotencyKey: string;
}): [number, number] {
  const digest = createHash('sha256')
    .update(
      `ooh:idem:${params.tenantId}\0${params.actorId}\0${params.scope}\0${params.idempotencyKey}`,
    )
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

function isLockClientIdleTransaction(client: PoolClient): boolean {
  const c = client as unknown as {
    _txStatus?: string | null;
    getTransactionStatus?: () => string | null;
    connection?: { _transactionStatus?: string | null };
  };
  const status =
    typeof c.getTransactionStatus === 'function'
      ? c.getTransactionStatus()
      : (c._txStatus ?? c.connection?._transactionStatus ?? null);
  // If driver exposes transaction status, require strictly idle 'I' (never return 'T' or 'E' to pool!).
  return status === null || status === 'I';
}

/**
 * Attempt 5b + Attempt 5c + Attempt 5d (Codex R6-1 + Grok R6 P1-1 + Codex R7-1/R7-1b/R8-2):
 * Acquires a non-blocking PostgreSQL 18 session-level advisory lock on a dedicated
 * checked-out PoolClient for `(tenantId, actorId, scope, idempotencyKey)`.
 * - Checks out via callback form `pool.connect((err, client, done) => ...)` and attaches
 *   `'error'` & `'end'` listeners SYNCHRONOUSLY inside the connect callback before
 *   resolving the Promise — ZERO same-tick unhandled `'error'` window after `pg-pool`
 *   detaches its idle error listener!
 * - Exposes `client` so reservation & orphan reconciliation execute on the EXACT SAME
 *   PostgreSQL backend session holding the advisory lock.
 * - `release()` is strictly idempotent: healthy idle (`'I'`) clients detach listeners &
 *   return to pool after `pg_advisory_unlock`; broken, lost, or non-idle (`'T'`/`'E'`)
 *   clients destroy the socket via `done(true)` once (keeping the error swallow listener
 *   on the dying socket).
 */
export async function pgAcquireIdempotencyAdvisoryLock(
  pool: Pool,
  params: {
    tenantId: string;
    actorId: string;
    scope: string;
    idempotencyKey: string;
  },
): Promise<{ acquired: false } | PgIdempotencyAdvisoryLockHandle> {
  const [lockKey1, lockKey2] = computeIdempotencyAdvisoryLockKeys(params);
  let lockLost = false;
  let released = false;
  const onError = () => {
    lockLost = true;
  };
  const onEnd = () => {
    lockLost = true;
  };

  const { lockClient, done } = await new Promise<{
    lockClient: PoolClient;
    done: (release?: unknown) => void;
  }>((resolve, reject) => {
    pool.connect((err, client, release) => {
      if (err || !client || !release) {
        reject(
          err ??
            new CorePersistenceUnavailableError(
              'PG_ADVISORY_LOCK_CONNECT_FAILED: Pool returned empty client',
            ),
        );
        return;
      }
      client.on('error', onError);
      client.on('end', onEnd);
      resolve({ lockClient: client, done: release });
    });
  });

  const destroyClientOnce = () => {
    lockClient.removeListener('end', onEnd);
    // Keep `onError` attached on the destroyed client so trailing socket close
    // errors never become unhandled 'error' events!
    done(true);
  };

  if (lockLost) {
    released = true;
    destroyClientOnce();
    throw new CorePersistenceUnavailableError(
      'PG_ADVISORY_LOCK_LOST: Lock client disconnected immediately upon checkout',
    );
  }

  try {
    const res = await lockClient.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_lock($1::int4, $2::int4) AS acquired`,
      [lockKey1, lockKey2],
    );
    if (lockLost) {
      released = true;
      destroyClientOnce();
      throw new CorePersistenceUnavailableError(
        'PG_ADVISORY_LOCK_LOST: Lock client disconnected during pg_try_advisory_lock',
      );
    }
    if (res.rows[0]?.acquired !== true) {
      released = true;
      if (!isLockClientIdleTransaction(lockClient)) {
        destroyClientOnce();
      } else {
        lockClient.removeListener('error', onError);
        lockClient.removeListener('end', onEnd);
        done();
      }
      return { acquired: false };
    }
    return {
      acquired: true,
      client: lockClient,
      isHeld: () => !released && !lockLost,
      markBroken: () => {
        lockLost = true;
      },
      release: async () => {
        if (released) return;
        released = true;
        if (lockLost) {
          destroyClientOnce();
          return;
        }
        try {
          await lockClient.query(
            `SELECT pg_advisory_unlock($1::int4, $2::int4)`,
            [lockKey1, lockKey2],
          );
          if (lockLost || !isLockClientIdleTransaction(lockClient)) {
            destroyClientOnce();
          } else {
            lockClient.removeListener('error', onError);
            lockClient.removeListener('end', onEnd);
            done();
          }
        } catch {
          // Destroy broken socket so PostgreSQL drops the session advisory lock
          // and the pool never leaks a held lock!
          lockLost = true;
          destroyClientOnce();
        }
      },
    };
  } catch (err) {
    if (!released) {
      released = true;
      lockLost = true;
      destroyClientOnce();
    }
    throw err;
  }
}

export async function pgReserveCommandIdempotencyInFlight(
  client: PoolClient,
  params: {
    tenantId: string;
    actorId: string;
    scope: string;
    idempotencyKey: string;
    operationId: string | null;
    paramsHash: string;
    expectedVersion?: number;
    createdAt?: string;
    runtimeBootId?: string;
    isLocallyInFlight?: boolean;
    externalExecutionMayHaveStarted?: boolean;
    advisoryLockHeldByCaller?: boolean;
  },
): Promise<PgReserveIdempotencyResult> {
  const rowId = `idem_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const opId =
    params.operationId ??
    `op_auto_${createHash('sha256')
      .update(
        `${params.tenantId}:${params.actorId}:${params.scope}:${params.idempotencyKey}`,
      )
      .digest('hex')
      .slice(0, 20)}`;
  const versionVal = params.expectedVersion ?? 1;
  const createdAt = params.createdAt ?? new Date().toISOString();
  const inFlightSnapshot = JSON.stringify(
    params.runtimeBootId
      ? {
          __inFlightMeta: {
            runtimeBootId: params.runtimeBootId,
            reservedAtIso: createdAt,
            externalExecutionMayHaveStarted:
              params.externalExecutionMayHaveStarted ?? true,
          },
        }
      : {},
  );

  const insRes = await client.query<{ idempotency_key: string }>(
    `INSERT INTO command_idempotency (
       id, tenant_id, actor_id, idempotency_key, operation_id,
       scope, intent, params_hash, if_match_version,
       response_status, response_snapshot,
       outcome_status, run_id, audit_event_id, etag_version, created_at
     )
     VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9,
       0, $11::jsonb,
       'in_flight', NULL, NULL, NULL, $10
     )
     ON CONFLICT (tenant_id, actor_id, scope, idempotency_key) DO NOTHING
     RETURNING idempotency_key`,
    [
      rowId,
      params.tenantId,
      params.actorId,
      params.idempotencyKey,
      opId,
      params.scope,
      params.scope,
      params.paramsHash,
      versionVal,
      createdAt,
      inFlightSnapshot,
    ],
  );

  if (insRes.rowCount === 1) {
    return { kind: 'reserved' };
  }

  const lockRes = await client.query<{
    tenant_id: string;
    actor_id: string;
    idempotency_key: string;
    operation_id: string;
    scope: string;
    params_hash: string;
    if_match_version: number;
    response_status: number;
    response_snapshot: Record<string, unknown>;
    outcome_status: 'in_flight' | 'completed' | 'failed' | 'outcome_unknown';
    run_id: string | null;
    audit_event_id: string | null;
    etag_version: number | null;
    created_at: Date | string;
  }>(
    `SELECT tenant_id, actor_id, idempotency_key, operation_id, scope,
            params_hash, if_match_version, response_status, response_snapshot,
            outcome_status, run_id, audit_event_id, etag_version, created_at
     FROM command_idempotency
     WHERE tenant_id = $1 AND actor_id = $2 AND scope = $3 AND idempotency_key = $4
     FOR UPDATE`,
    [params.tenantId, params.actorId, params.scope, params.idempotencyKey],
  );
  const existing = lockRes.rows[0];
  if (!existing) {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      'IDEMPOTENCY_RESERVATION_RACE: Concurrent idempotency key disappeared',
    );
  }
  if (existing.outcome_status === 'in_flight') {
    const rawMeta =
      existing.response_snapshot &&
      typeof existing.response_snapshot === 'object' &&
      !Array.isArray(existing.response_snapshot)
        ? (existing.response_snapshot.__inFlightMeta as
            | {
                runtimeBootId?: string | null;
                reservedAtIso?: string;
                externalExecutionMayHaveStarted?: boolean;
              }
            | undefined)
        : undefined;
    const hasBootOwner =
      typeof rawMeta?.runtimeBootId === 'string' &&
      rawMeta.runtimeBootId.length > 0;
    const isSameLiveProcess =
      hasBootOwner &&
      params.runtimeBootId !== undefined &&
      rawMeta!.runtimeBootId === params.runtimeBootId &&
      params.isLocallyInFlight === true;

    // Attempt 5b (Codex R6-1 + Grok R6 P1-1 + Grok R6 P2-1):
    // ONLY reconcile/reclaim an existing `in_flight` row when the caller EXCLUSIVELY holds
    // the PostgreSQL session-level advisory lock (`advisoryLockHeldByCaller === true`) AND
    // this process is NOT already executing it locally!
    // Holding the PG session advisory lock mathematically proves NO live process in the
    // cluster is executing this key (including legacy rows without `__inFlightMeta`).
    if (params.advisoryLockHeldByCaller === true && !isSameLiveProcess) {
      if (existing.params_hash !== params.paramsHash) {
        throw new DurableVersionConflictError(
          409,
          'CONFLICT_PARAMS_OR_INVALIDATED',
          'IDEMPOTENCY_CONFLICT: Idempotency-Key reused with different request parameters',
        );
      }
      if (
        params.expectedVersion !== undefined &&
        Number(existing.if_match_version) !== params.expectedVersion
      ) {
        throw new DurableVersionConflictError(
          412,
          'PRECONDITION_VERSION_MISMATCH',
          `Idempotency-Key reused with different If-Match version (recorded v${existing.if_match_version}, got v${params.expectedVersion})`,
        );
      }
      if (rawMeta?.externalExecutionMayHaveStarted === false) {
        const reclaimRes = await client.query(
          `UPDATE command_idempotency
              SET operation_id = $5,
                  response_snapshot = $6::jsonb,
                  created_at = $7
            WHERE tenant_id = $1 AND actor_id = $2 AND scope = $3 AND idempotency_key = $4
              AND outcome_status = 'in_flight'`,
          [
            params.tenantId,
            params.actorId,
            params.scope,
            params.idempotencyKey,
            opId,
            inFlightSnapshot,
            createdAt,
          ],
        );
        if (reclaimRes.rowCount !== 1) {
          throw new DurableVersionConflictError(
            409,
            'CONFLICT_PARAMS_OR_INVALIDATED',
            'IDEMPOTENCY_IN_FLIGHT: Concurrent orphan reclaim conflict',
          );
        }
        return { kind: 'reserved' };
      }

      const reconciledBody = {
        ok: false,
        code: 'IDEMPOTENCY_PREVIOUSLY_FAILED',
        outcomeUnknown: true,
        reconciledFromOrphanedInFlight: true,
        priorRuntimeBootId: rawMeta?.runtimeBootId ?? null,
        reconciledAt: createdAt,
      };
      const recRes = await client.query(
        `UPDATE command_idempotency
            SET response_status = 503,
                response_snapshot = $5::jsonb,
                outcome_status = 'failed'
          WHERE tenant_id = $1 AND actor_id = $2 AND scope = $3 AND idempotency_key = $4
            AND outcome_status = 'in_flight'`,
        [
          params.tenantId,
          params.actorId,
          params.scope,
          params.idempotencyKey,
          JSON.stringify(reconciledBody),
        ],
      );
      if (recRes.rowCount !== 1) {
        throw new DurableVersionConflictError(
          409,
          'CONFLICT_PARAMS_OR_INVALIDATED',
          'IDEMPOTENCY_IN_FLIGHT: Orphan reconciliation race',
        );
      }
      return {
        kind: 'reconciled_orphan_failed',
        message:
          'IDEMPOTENCY_PREVIOUSLY_FAILED: Reconciled orphaned in_flight execution from prior process/request (outcome unknown; zero external re-execution)',
      };
    }

    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      'IDEMPOTENCY_IN_FLIGHT: Request with this Idempotency-Key is already in flight',
    );
  }
  if (existing.params_hash !== params.paramsHash) {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      'IDEMPOTENCY_CONFLICT: Idempotency-Key reused with different request parameters',
    );
  }
  if (
    params.expectedVersion !== undefined &&
    Number(existing.if_match_version) !== params.expectedVersion
  ) {
    throw new DurableVersionConflictError(
      412,
      'PRECONDITION_VERSION_MISMATCH',
      `Idempotency-Key reused with different If-Match version (recorded v${existing.if_match_version}, got v${params.expectedVersion})`,
    );
  }
  if (
    existing.outcome_status === 'failed' ||
    existing.outcome_status === 'outcome_unknown'
  ) {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `IDEMPOTENCY_PREVIOUSLY_${existing.outcome_status.toUpperCase()}`,
    );
  }

  return {
    kind: 'replay',
    record: {
      tenantId: existing.tenant_id,
      actorId: existing.actor_id,
      scope: existing.scope,
      idempotencyKey: existing.idempotency_key,
      operationId: existing.operation_id.startsWith('op_auto_')
        ? null
        : existing.operation_id,
      paramsHash: existing.params_hash,
      expectedVersion: Number(existing.if_match_version),
      outcomeStatus: existing.outcome_status,
      runId: existing.run_id ?? null,
      auditEventId: existing.audit_event_id ?? null,
      status: Number(existing.response_status),
      body: existing.response_snapshot ?? {},
      etagVersion:
        existing.etag_version !== null && existing.etag_version !== undefined
          ? Number(existing.etag_version)
          : undefined,
      createdAt:
        existing.created_at instanceof Date
          ? existing.created_at.toISOString()
          : new Date(existing.created_at).toISOString(),
    },
  };
}

export async function pgReleaseCommandIdempotencyInFlight(
  pool: PgQueryable,
  params: {
    tenantId: string;
    scope: string;
    idempotencyKey: string;
    operationId?: string | null;
    runtimeBootId?: string | null;
  },
): Promise<void> {
  await ensureSchemaIfPool(pool);
  const run = async (q: PgQueryable) => {
    await q.query(
      `DELETE FROM command_idempotency
        WHERE tenant_id = $1
          AND scope = $2
          AND idempotency_key = $3
          AND outcome_status = 'in_flight'
          AND ($4::text IS NULL OR operation_id = $4)
          AND ($5::text IS NULL OR response_snapshot->'__inFlightMeta'->>'runtimeBootId' = $5)`,
      [
        params.tenantId,
        params.scope,
        params.idempotencyKey,
        params.operationId ?? null,
        params.runtimeBootId ?? null,
      ],
    );
  };
  if (isPgPool(pool)) {
    const client = await pool.connect();
    try {
      await run(client);
    } finally {
      client.release();
    }
  } else {
    await run(pool);
  }
}

/**
 * Attempt 4 Point 6 (Grok R4 P1-1): Transitions an `in_flight` command_idempotency row
 * to terminal `failed` (or `outcome_unknown`) when an external execution fails persist (503),
 * preventing an immortal `in_flight` row across cold restarts!
 */
export async function pgMarkCommandIdempotencyFailed(
  pool: PgQueryable,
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
    runtimeBootId?: string | null;
  },
): Promise<{ updated: boolean }> {
  await ensureSchemaIfPool(pool);
  const versionVal = params.expectedVersion ?? 1;
  const run = async (q: PgQueryable): Promise<{ updated: boolean }> => {
    const res = await q.query(
      `UPDATE command_idempotency SET
         response_status = $5,
         response_snapshot = $6::jsonb,
         outcome_status = $7,
         run_id = $8,
         audit_event_id = $9
       WHERE tenant_id = $1
         AND actor_id = $2
         AND scope = $3
         AND idempotency_key = $4
         AND params_hash = $10
         AND if_match_version = $11
         AND outcome_status = 'in_flight'
         AND ($12::text IS NULL OR response_snapshot->'__inFlightMeta'->>'runtimeBootId' = $12)`,
      [
        params.tenantId,
        params.actorId,
        params.scope,
        params.idempotencyKey,
        params.statusCode,
        JSON.stringify(params.body),
        params.outcomeStatus ?? 'failed',
        params.runId ?? null,
        params.auditEventId ?? null,
        params.paramsHash,
        versionVal,
        params.runtimeBootId ?? null,
      ],
    );
    return { updated: (res.rowCount ?? 0) === 1 };
  };
  if (isPgPool(pool)) {
    const client = await pool.connect();
    try {
      return await run(client);
    } finally {
      client.release();
    }
  } else {
    return await run(pool);
  }
}

/**
 * Attempt 3 P0-A1 + Attempt 4 Point 1 (Codex R4 A1):
 * Re-validates live PG18 control_epochs (including exact opportunity partition!),
 * underlying deliverable_draft / release rows, and dual_device_decision_resources status
 * BEFORE replaying any cached/PG `approvalSigned=true` idempotency record.
 * Blocks post-revocation / post-invalidation / post-cancel stale replay with HTTP 409.
 */
export async function pgAssertApprovalReplayStillValid(
  client: PgQueryable,
  params: {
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
  },
): Promise<void> {
  let resolvedOppId = params.opportunityId ?? null;
  const effectiveDraftId =
    params.draftId ??
    (params.dualDeviceResourceType === 'deliverable_draft'
      ? (params.dualDeviceResourceId ?? null)
      : null);
  const effectiveReleaseId =
    params.releaseId ??
    (params.dualDeviceResourceType === 'release'
      ? (params.dualDeviceResourceId ?? null)
      : null);

  if (effectiveDraftId) {
    const draftRes = await client.query<{
      status: string;
      release_id: string;
      opportunity_id: string | null;
    }>(
      `SELECT status, release_id, opportunity_id FROM deliverable_drafts WHERE id = $1`,
      [effectiveDraftId],
    );
    const row = draftRes.rows[0];
    if (row?.opportunity_id && !resolvedOppId) {
      resolvedOppId = row.opportunity_id;
    }
    if (row && row.status === 'invalidated') {
      throw new DurableVersionConflictError(
        409,
        'CONFLICT_PARAMS_OR_INVALIDATED',
        `Deliverable draft ${effectiveDraftId} is invalidated; replaying stale approvalSigned=true response is forbidden`,
      );
    }
    if (row?.release_id && !effectiveReleaseId) {
      const relRes = await client.query<{ status: string }>(
        `SELECT status FROM releases WHERE id = $1`,
        [row.release_id],
      );
      const relStatus = relRes.rows[0]?.status;
      if (relStatus === 'invalidated' || relStatus === 'revoked') {
        throw new DurableVersionConflictError(
          409,
          'CONFLICT_PARAMS_OR_INVALIDATED',
          `Parent release ${row.release_id} is ${relStatus}; replaying stale approvalSigned=true response is forbidden`,
        );
      }
    }
  }

  if (effectiveReleaseId) {
    const relRes = await client.query<{
      status: string;
      opportunity_id: string | null;
    }>(`SELECT status, opportunity_id FROM releases WHERE id = $1`, [
      effectiveReleaseId,
    ]);
    const relRow = relRes.rows[0];
    if (relRow?.opportunity_id && !resolvedOppId) {
      resolvedOppId = relRow.opportunity_id;
    }
    const relStatus = relRow?.status;
    if (relStatus === 'invalidated' || relStatus === 'revoked') {
      throw new DurableVersionConflictError(
        409,
        'CONFLICT_PARAMS_OR_INVALIDATED',
        `Release ${effectiveReleaseId} is ${relStatus}; replaying stale approvalSigned=true response is forbidden`,
      );
    }
  }

  if (params.dualDeviceResourceType && params.dualDeviceResourceId) {
    const decRes = await client.query<{
      status: string;
      version: number;
      control_epoch: number;
      opportunity_id: string | null;
      active_decision: {
        decisionId?: string;
        priorApprovalInvalidated?: boolean;
      } | null;
    }>(
      `SELECT status, version, control_epoch, opportunity_id, active_decision
         FROM dual_device_decision_resources
        WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3`,
      [
        params.tenantId,
        params.dualDeviceResourceType,
        params.dualDeviceResourceId,
      ],
    );
    const row = decRes.rows[0];
    if (row?.opportunity_id && !resolvedOppId) {
      resolvedOppId = row.opportunity_id;
    }
    if (row) {
      const isSignedApproval = Boolean(params.replayedApprovalSigned);
      const invalidatedStatus =
        row.status === 'invalidated_by_evidence' ||
        row.status === 'revoked_invalidated' ||
        row.status === 'revoked';
      const epochAdvanced =
        Number(row.control_epoch) > params.expectedControlEpoch;

      if (isSignedApproval) {
        const approvalBlockedStatus =
          invalidatedStatus ||
          row.status === 'cancelled' ||
          row.status === 'returned_for_revision' ||
          row.status !== 'approved' ||
          Boolean(row.active_decision?.priorApprovalInvalidated);
        if (approvalBlockedStatus || epochAdvanced) {
          throw new DurableVersionConflictError(
            409,
            'CONTROL_EPOCH_STALE',
            `Dual-device resource ${params.dualDeviceResourceId} is ${row.status} at controlEpoch ${row.control_epoch}; replaying stale approval is forbidden`,
          );
        }
      } else {
        // Attempt 5 Fix 3 (Codex R5-1): Non-approval decisions (`cancel` / `return_for_revision`)
        // may safely replay 200 iff the DB row STILL matches this exact decision (version, status, decisionId)
        // and was NOT invalidated or epoch-advanced!
        const matchesExactReplayedDecision =
          typeof params.replayedDecisionId === 'string' &&
          params.replayedDecisionId.length > 0 &&
          row.active_decision?.decisionId === params.replayedDecisionId &&
          (params.replayedVersion === null ||
            params.replayedVersion === undefined ||
            Number(row.version) === params.replayedVersion) &&
          (params.replayedStatus === null ||
            params.replayedStatus === undefined ||
            row.status === params.replayedStatus);
        if (invalidatedStatus || epochAdvanced || !matchesExactReplayedDecision) {
          throw new DurableVersionConflictError(
            409,
            'CONTROL_EPOCH_STALE',
            `Dual-device resource ${params.dualDeviceResourceId} is ${row.status} at v${row.version} (controlEpoch=${row.control_epoch}); replaying superseded decision is forbidden`,
          );
        }
      }
    }
  }

  const epochRes = await client.query<{ max_epoch: string | null }>(
    `SELECT MAX(epoch_value)::text AS max_epoch
       FROM control_epochs
      WHERE tenant_id = $1
        AND (opportunity_id IS NULL OR ($2::text IS NOT NULL AND opportunity_id = $2))`,
    [params.tenantId, resolvedOppId],
  );
  const maxRawEpoch = epochRes.rows[0]?.max_epoch;
  if (maxRawEpoch !== null && maxRawEpoch !== undefined) {
    const livePublicEpoch = internalBucketToPublicEpoch(Number(maxRawEpoch));
    if (livePublicEpoch > params.expectedControlEpoch) {
      throw new DurableVersionConflictError(
        409,
        'CONTROL_EPOCH_STALE',
        `Control epoch advanced to ${livePublicEpoch} (expected ${params.expectedControlEpoch}); replaying stale approvalSigned=true response is forbidden`,
      );
    }
  }

  if (
    resolvedOppId &&
    typeof params.expectedExactOpportunityEpoch === 'number' &&
    params.expectedExactOpportunityEpoch >= 1
  ) {
    const exactOppRes = await client.query<{ max_epoch: string | null }>(
      `SELECT MAX(epoch_value)::text AS max_epoch
         FROM control_epochs
        WHERE tenant_id = $1 AND opportunity_id = $2`,
      [params.tenantId, resolvedOppId],
    );
    const exactRaw = exactOppRes.rows[0]?.max_epoch;
    if (exactRaw !== null && exactRaw !== undefined) {
      const liveExactPublic = internalBucketToPublicEpoch(Number(exactRaw));
      if (liveExactPublic > params.expectedExactOpportunityEpoch) {
        throw new DurableVersionConflictError(
          409,
          'CONTROL_EPOCH_STALE',
          `Opportunity ${resolvedOppId} exact partition epoch advanced to ${liveExactPublic} (expected ${params.expectedExactOpportunityEpoch}); replaying stale approval is forbidden`,
        );
      }
    }
  }
}

export async function pgFinalizeCommandIdempotency(
  client: PoolClient,
  record: PersistedIdempotencyRow,
): Promise<void> {
  // MUST match pgReserveCommandIdempotencyInFlight's `params.expectedVersion ?? 1` identically!
  const versionVal = record.expectedVersion ?? 1;
  const updRes = await client.query(
    `UPDATE command_idempotency SET
       response_status = $5,
       response_snapshot = $6::jsonb,
       outcome_status = $7,
       run_id = $8,
       audit_event_id = $9,
       etag_version = $10
     WHERE tenant_id = $1
       AND actor_id = $2
       AND scope = $3
       AND idempotency_key = $4
       AND params_hash = $11
       AND if_match_version = $12
       AND outcome_status = 'in_flight'`,
    [
      record.tenantId,
      record.actorId,
      record.scope,
      record.idempotencyKey,
      record.status,
      JSON.stringify(record.body),
      record.outcomeStatus,
      record.runId,
      record.auditEventId,
      record.etagVersion ?? null,
      record.paramsHash,
      versionVal,
    ],
  );
  if (updRes.rowCount !== 1) {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `IDEMPOTENCY_FINALIZE_ZERO_ROWS: Refusing COMMIT because in_flight reservation for ${record.scope}/${record.idempotencyKey} was missing or already finalized`,
    );
  }
}

export async function pgUpsertCommandIdempotency(
  pool: PgQueryable,
  record: PersistedIdempotencyRow,
): Promise<void> {
  await ensureSchemaIfPool(pool);
  const rowId = `idem_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const opId =
    record.operationId ??
    `op_auto_${createHash('sha256')
      .update(`${record.tenantId}:${record.actorId}:${record.scope}:${record.idempotencyKey}`)
      .digest('hex')
      .slice(0, 20)}`;
  const res = await pool.query(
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
       etag_version = EXCLUDED.etag_version
     WHERE command_idempotency.params_hash = EXCLUDED.params_hash
       AND command_idempotency.if_match_version = EXCLUDED.if_match_version
       AND command_idempotency.outcome_status = 'in_flight'`,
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
  if (res.rowCount !== 1) {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `IDEMPOTENCY_UPSERT_CONFLICT: Refusing COMMIT because command_idempotency row for ${record.scope}/${record.idempotencyKey} already exists with non-in_flight or conflicting parameters`,
    );
  }
}

export async function pgLoadCommandIdempotency(
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedIdempotencyRow[]> {
  await ensureSchemaIfPool(pool);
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
    outcome_status: 'in_flight' | 'completed' | 'failed' | 'outcome_unknown';
    run_id: string | null;
    audit_event_id: string | null;
    etag_version: number | null;
    created_at: Date | string;
  }>(
    `SELECT tenant_id, actor_id, idempotency_key, operation_id, scope,
            params_hash, if_match_version, response_status, response_snapshot,
            outcome_status, run_id, audit_event_id, etag_version, created_at
     FROM command_idempotency
     WHERE tenant_id = $1
       AND outcome_status <> 'in_flight'`,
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

export async function pgAssertDualDeviceDecisionMutable(
  queryable: PgQueryable,
  tenantId: string,
  resourceType: VersionedDecisionResource['resourceType'],
  resourceId: string,
  expectedVersion: number,
): Promise<{ version: number; status: string } | null> {
  await ensureSchemaIfPool(queryable);
  const res = await queryable.query<{ version: number; status: string }>(
    `SELECT version, status
     FROM dual_device_decision_resources
     WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3
     FOR UPDATE`,
    [tenantId, resourceType, resourceId],
  );
  const row = res.rows[0];
  if (!row) return null;
  const durableVersion = Number(row.version);
  if (durableVersion !== expectedVersion) {
    throw new DurableVersionConflictError(
      412,
      'PRECONDITION_VERSION_MISMATCH',
      `Durable PG18 dual-device resource ${resourceId} version mismatch: expected v${expectedVersion}, durable v${durableVersion}`,
    );
  }
  return { version: durableVersion, status: row.status };
}

export async function pgUpsertDualDeviceDecisionResource(
  pool: PgQueryable,
  resource: VersionedDecisionResource,
  opReplayCache: Record<
    string,
    { paramsHash: string; result: SubmitDualDeviceDecisionResult }
  > = {},
  options?: { expectedPreviousVersion?: number; isInitialCreate?: boolean },
): Promise<void> {
  await ensureSchemaIfPool(pool);
  if (options?.isInitialCreate) {
    const insRes = await pool.query<{ resource_id: string }>(
      `INSERT INTO dual_device_decision_resources (
         tenant_id, resource_type, resource_id, project_id, opportunity_id,
         version, evidence_version, policy_epoch, control_epoch, status,
         effective_executor_id, dispatch_count, active_decision,
         decision_log, conflicts, late_stale_results, op_replay_cache, updated_at
       )
       VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9, $10,
         $11, $12, $13::jsonb,
         $14::jsonb, $15::jsonb, $16::jsonb, $17::jsonb, $18
       )
       ON CONFLICT (tenant_id, resource_type, resource_id) DO NOTHING
       RETURNING resource_id`,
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
        JSON.stringify(opReplayCache),
        resource.updatedAt,
      ],
    );
    if (insRes.rowCount === 0) {
      throw new DurableVersionConflictError(
        409,
        'CONFLICT_PARAMS_OR_INVALIDATED',
        `Concurrent first write rejected for dual-device resource ${resource.resourceId}: row already created by another winner`,
      );
    }
    return;
  }

  if (options?.expectedPreviousVersion !== undefined) {
    const updRes = await pool.query(
      `UPDATE dual_device_decision_resources SET
         project_id = $4,
         opportunity_id = $5,
         version = $6,
         evidence_version = $7,
         policy_epoch = GREATEST(dual_device_decision_resources.policy_epoch, $8),
         control_epoch = GREATEST(dual_device_decision_resources.control_epoch, $9),
         status = $10,
         effective_executor_id = $11,
         dispatch_count = $12,
         active_decision = $13::jsonb,
         decision_log = $14::jsonb,
         conflicts = $15::jsonb,
         late_stale_results = COALESCE(
           (SELECT jsonb_agg(el) FROM (
              SELECT DISTINCT ON (e->>'staleResultId') e AS el
                FROM jsonb_array_elements(
                  COALESCE(dual_device_decision_resources.late_stale_results, '[]'::jsonb) || COALESCE($16::jsonb, '[]'::jsonb)
                ) AS e
            ) merged_late),
           '[]'::jsonb
         ),
         op_replay_cache = dual_device_decision_resources.op_replay_cache || $17::jsonb,
         updated_at = $18
       WHERE tenant_id = $1
         AND resource_type = $2
         AND resource_id = $3
         AND version = $19`,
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
        JSON.stringify(opReplayCache),
        resource.updatedAt,
        options.expectedPreviousVersion,
      ],
    );
    if (updRes.rowCount === 0) {
      throw new DurableVersionConflictError(
        412,
        'PRECONDITION_VERSION_MISMATCH',
        `Stale dual-device decision write rejected for ${resource.resourceId}: durable PG18 version did not match expected v${options.expectedPreviousVersion}`,
      );
    }
    return;
  }

  const res = await pool.query(
    `INSERT INTO dual_device_decision_resources (
       tenant_id, resource_type, resource_id, project_id, opportunity_id,
       version, evidence_version, policy_epoch, control_epoch, status,
       effective_executor_id, dispatch_count, active_decision,
       decision_log, conflicts, late_stale_results, op_replay_cache, updated_at
     )
     VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9, $10,
       $11, $12, $13::jsonb,
       $14::jsonb, $15::jsonb, $16::jsonb, $17::jsonb, $18
     )
     ON CONFLICT (tenant_id, resource_type, resource_id) DO UPDATE SET
       project_id = EXCLUDED.project_id,
       opportunity_id = EXCLUDED.opportunity_id,
       version = EXCLUDED.version,
       evidence_version = EXCLUDED.evidence_version,
       policy_epoch = GREATEST(dual_device_decision_resources.policy_epoch, EXCLUDED.policy_epoch),
       control_epoch = GREATEST(dual_device_decision_resources.control_epoch, EXCLUDED.control_epoch),
       status = EXCLUDED.status,
       effective_executor_id = EXCLUDED.effective_executor_id,
       dispatch_count = EXCLUDED.dispatch_count,
       active_decision = EXCLUDED.active_decision,
       decision_log = EXCLUDED.decision_log,
       conflicts = EXCLUDED.conflicts,
       late_stale_results = COALESCE(
         (SELECT jsonb_agg(el) FROM (
            SELECT DISTINCT ON (e->>'staleResultId') e AS el
              FROM jsonb_array_elements(
                COALESCE(dual_device_decision_resources.late_stale_results, '[]'::jsonb) || COALESCE(EXCLUDED.late_stale_results, '[]'::jsonb)
              ) AS e
          ) merged_late),
         '[]'::jsonb
       ),
       op_replay_cache = dual_device_decision_resources.op_replay_cache || EXCLUDED.op_replay_cache,
       updated_at = EXCLUDED.updated_at
     WHERE dual_device_decision_resources.version < EXCLUDED.version`,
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
      JSON.stringify(opReplayCache),
      resource.updatedAt,
    ],
  );
  if (res.rowCount === 0) {
    throw new DurableVersionConflictError(
      412,
      'PRECONDITION_VERSION_MISMATCH',
      `Stale dual-device decision write rejected for ${resource.resourceId}: durable PG18 version is already >= v${resource.version}`,
    );
  }
}

/**
 * Attempt 4 Point 1 (Codex R4 A1): Cascade-invalidates matching `dual_device_decision_resources`
 * rows inside the same PG transaction when releases/drafts are revoked or invalidated.
 */
export async function pgCascadeInvalidateDualDeviceResources(
  pool: PgQueryable,
  params: {
    tenantId: string;
    releaseIds: readonly string[];
    draftIds: readonly string[];
    controlEpoch: number;
    updatedAt: string;
  },
): Promise<void> {
  if (params.releaseIds.length === 0 && params.draftIds.length === 0) return;
  await ensureSchemaIfPool(pool);
  await pool.query(
    `UPDATE dual_device_decision_resources
        SET status = 'invalidated_by_evidence',
            control_epoch = GREATEST(control_epoch, $4),
            updated_at = $5
      WHERE tenant_id = $1
        AND (
          (resource_type = 'release' AND resource_id = ANY($2::text[]))
          OR (resource_type = 'deliverable_draft' AND resource_id = ANY($3::text[]))
        )`,
    [
      params.tenantId,
      [...params.releaseIds],
      [...params.draftIds],
      params.controlEpoch,
      params.updatedAt,
    ],
  );
}

/**
 * Attempt 3 P0-A3 / B6 + Attempt 4 Point 3 (Codex R4 N2 + Grok R4 P2-2):
 * Locks the target `dual_device_decision_resources` row `FOR UPDATE` (creating
 * an unpersisted default seed row atomically if absent) and atomically appends
 * the single `newRecord` (deduplicated by `staleResultId`) onto the DB-locked
 * `late_stale_results` array — zero lost records under concurrent `late_result` writes!
 */
export async function pgAppendDualDeviceLateStaleResult(
  pool: PgQueryable,
  params: {
    tenantId: string;
    resourceType: VersionedDecisionResource['resourceType'];
    resourceId: string;
    expectedVersion: number;
    newRecord: LateStaleResultRecord;
    initialResource?: VersionedDecisionResource;
    updatedAt: string;
  },
): Promise<LateStaleResultRecord[]> {
  await ensureSchemaIfPool(pool);
  let locked = await pool.query<{ version: number }>(
    `SELECT version
       FROM dual_device_decision_resources
      WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3
      FOR UPDATE`,
    [params.tenantId, params.resourceType, params.resourceId],
  );

  if (locked.rows.length === 0 && params.initialResource) {
    const seed = params.initialResource;
    const insRes = await pool.query<{
      late_stale_results: LateStaleResultRecord[];
    }>(
      `INSERT INTO dual_device_decision_resources (
         tenant_id, resource_type, resource_id, project_id, opportunity_id,
         version, evidence_version, policy_epoch, control_epoch, status,
         effective_executor_id, dispatch_count, active_decision,
         decision_log, conflicts, late_stale_results, op_replay_cache, updated_at
       )
       VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9, $10,
         $11, $12, $13::jsonb,
         $14::jsonb, $15::jsonb, $16::jsonb, '{}'::jsonb, $17
       )
       ON CONFLICT (tenant_id, resource_type, resource_id) DO NOTHING
       RETURNING late_stale_results`,
      [
        seed.tenantId,
        seed.resourceType,
        seed.resourceId,
        seed.projectId,
        seed.opportunityId,
        seed.version,
        seed.evidenceVersion,
        seed.policyEpoch,
        seed.controlEpoch,
        seed.status,
        seed.effectiveExecutorId,
        seed.dispatchCount,
        seed.activeDecision ? JSON.stringify(seed.activeDecision) : null,
        JSON.stringify(seed.decisionLog),
        JSON.stringify(seed.conflicts),
        JSON.stringify(seed.lateStaleResults),
        params.updatedAt,
      ],
    );
    if (insRes.rowCount === 1) {
      return insRes.rows[0]!.late_stale_results ?? [];
    }
    // Concurrent insert won — re-lock the winning row and merge!
    locked = await pool.query<{ version: number }>(
      `SELECT version
         FROM dual_device_decision_resources
        WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3
        FOR UPDATE`,
      [params.tenantId, params.resourceType, params.resourceId],
    );
  }

  if (
    locked.rows.length === 0 ||
    Number(locked.rows[0]!.version) !== params.expectedVersion
  ) {
    throw new DurableVersionConflictError(
      412,
      'PRECONDITION_VERSION_MISMATCH',
      `Failed to append late stale result for ${params.resourceId}: durable PG18 row missing or version != v${params.expectedVersion}`,
    );
  }

  const res = await pool.query<{ late_stale_results: LateStaleResultRecord[] }>(
    `UPDATE dual_device_decision_resources
        SET late_stale_results = CASE
              WHEN EXISTS (
                SELECT 1
                  FROM jsonb_array_elements(COALESCE(dual_device_decision_resources.late_stale_results, '[]'::jsonb)) AS el
                 WHERE el->>'staleResultId' = $5
              ) THEN COALESCE(dual_device_decision_resources.late_stale_results, '[]'::jsonb)
              ELSE COALESCE(dual_device_decision_resources.late_stale_results, '[]'::jsonb) || jsonb_build_array($6::jsonb)
            END,
            updated_at = $7
      WHERE tenant_id = $1
        AND resource_type = $2
        AND resource_id = $3
        AND version = $4
      RETURNING late_stale_results`,
    [
      params.tenantId,
      params.resourceType,
      params.resourceId,
      params.expectedVersion,
      params.newRecord.staleResultId,
      JSON.stringify(params.newRecord),
      params.updatedAt,
    ],
  );
  if (res.rowCount === 0) {
    throw new DurableVersionConflictError(
      412,
      'PRECONDITION_VERSION_MISMATCH',
      `Failed to append late stale result for ${params.resourceId}: durable PG18 row missing or version != v${params.expectedVersion}`,
    );
  }
  return res.rows[0]!.late_stale_results ?? [];
}

export async function pgUpsertDeviceTrustSession(
  pool: PgQueryable,
  row: PersistedDeviceTrustSessionRow,
): Promise<void> {
  await ensureSchemaIfPool(pool);
  const res = await pool.query(
    `INSERT INTO device_trust_sessions (
       id, tenant_id, user_id, session_id, device_id, device_kind,
       device_label, origin_url, trust_status,
       control_epoch_at_bind, control_epoch_at_revoke,
       bound_at, unbound_at, token_digest_sha256
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (id) DO UPDATE SET
       trust_status = EXCLUDED.trust_status,
       control_epoch_at_revoke = COALESCE(device_trust_sessions.control_epoch_at_revoke, EXCLUDED.control_epoch_at_revoke),
       unbound_at = COALESCE(device_trust_sessions.unbound_at, EXCLUDED.unbound_at),
       token_digest_sha256 = COALESCE(device_trust_sessions.token_digest_sha256, EXCLUDED.token_digest_sha256)
     WHERE NOT (device_trust_sessions.trust_status = 'unbound_revoked' AND EXCLUDED.trust_status = 'trusted')`,
    [
      row.deviceTrustId,
      row.tenantId,
      row.actorId,
      row.sessionId,
      row.deviceId,
      row.deviceKind,
      row.deviceLabel,
      row.originUrl,
      row.trustStatus,
      row.controlEpochAtBind,
      row.controlEpochAtRevoke,
      row.boundAt,
      row.unboundAt,
      row.tokenDigestSha256,
    ],
  );
  if (res.rowCount === 0) {
    throw new DurableVersionConflictError(
      409,
      'CONFLICT_PARAMS_OR_INVALIDATED',
      `Device trust session ${row.deviceTrustId} is already revoked and cannot be re-trusted`,
    );
  }
}

export async function pgLoadDeviceTrustSessions(
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedDeviceTrustSessionRow[]> {
  await ensureSchemaIfPool(pool);
  const res = await pool.query<{
    id: string;
    tenant_id: string;
    user_id: string;
    session_id: string;
    device_id: string;
    device_kind: PersistedDeviceTrustSessionRow['deviceKind'];
    device_label: string;
    origin_url: string;
    trust_status: PersistedDeviceTrustSessionRow['trustStatus'];
    control_epoch_at_bind: string | number;
    control_epoch_at_revoke: string | number | null;
    bound_at: Date | string;
    unbound_at: Date | string | null;
    token_digest_sha256: string | null;
  }>(
    `SELECT id, tenant_id, user_id, session_id, device_id, device_kind,
            device_label, origin_url, trust_status,
            control_epoch_at_bind, control_epoch_at_revoke,
            bound_at, unbound_at, token_digest_sha256
     FROM device_trust_sessions
     WHERE tenant_id = $1
     ORDER BY bound_at ASC`,
    [tenantId],
  );
  const toIso = (v: Date | string): string =>
    v instanceof Date ? v.toISOString() : new Date(v).toISOString();
  return res.rows.map((r) => ({
    deviceTrustId: r.id,
    tenantId: r.tenant_id,
    actorId: r.user_id,
    sessionId: r.session_id,
    deviceId: r.device_id,
    deviceKind: r.device_kind,
    deviceLabel: r.device_label,
    originUrl: r.origin_url,
    trustStatus: r.trust_status,
    controlEpochAtBind: Number(r.control_epoch_at_bind),
    controlEpochAtRevoke:
      r.control_epoch_at_revoke !== null && r.control_epoch_at_revoke !== undefined
        ? Number(r.control_epoch_at_revoke)
        : null,
    boundAt: toIso(r.bound_at),
    unboundAt: r.unbound_at ? toIso(r.unbound_at) : null,
    tokenDigestSha256: r.token_digest_sha256 ?? null,
  }));
}

export async function pgLoadDualDeviceDecisionResources(
  pool: PgQueryable,
  tenantId: string,
): Promise<PersistedDualDeviceDecisionResourceBundle[]> {
  await ensureSchemaIfPool(pool);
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
    op_replay_cache: Record<
      string,
      { paramsHash: string; result: SubmitDualDeviceDecisionResult }
    > | null;
    updated_at: Date | string;
  }>(
    `SELECT tenant_id, resource_type, resource_id, project_id, opportunity_id,
            version, evidence_version, policy_epoch, control_epoch, status,
            effective_executor_id, dispatch_count, active_decision,
            decision_log, conflicts, late_stale_results, op_replay_cache, updated_at
     FROM dual_device_decision_resources
     WHERE tenant_id = $1`,
    [tenantId],
  );
  return res.rows.map((r) => ({
    resource: {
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
    },
    opReplayCache:
      r.op_replay_cache && typeof r.op_replay_cache === 'object'
        ? r.op_replay_cache
        : {},
  }));
}

export interface PersistedCoreSnapshot {
  watermark: string;
  controlEpochs: PersistedControlEpochRow[];
  sessions: PersistedSessionRow[];
  deviceTrustSessions: PersistedDeviceTrustSessionRow[];
  opportunities: PersistedOpportunityRow[];
  opportunityEvidence: PersistedOpportunityEvidenceRow[];
  inboxItems: PersistedInboxRow[];
  releases: PersistedReleaseRow[];
  artifacts: PersistedArtifactRow[];
  artifactReceipts: PersistedArtifactReceiptRow[];
  drafts: PersistedDeliverableDraftRow[];
  approvalReceipts: PersistedApprovalReceiptRow[];
  conversations: PersistedConversationBundle[];
  idempotencyRows: PersistedIdempotencyRow[];
  decisionResources: PersistedDualDeviceDecisionResourceBundle[];
}

/**
 * Consensus P1-A (Codex B1 + Grok P1-1): Shared watermark query that can run
 * either standalone (via `pgFetchCoreStateWatermark`) OR inside the SAME
 * `REPEATABLE READ` snapshot transaction so `snapshot` and `watermark` are
 * guaranteed 100% transactionally atomic!
 */
export async function pgQueryCoreStateWatermark(
  client: PgQueryable,
  tenantId: string,
): Promise<string> {
  const res = await client.query<{ wm: string }>(
    `SELECT concat_ws('|',
       (SELECT COALESCE(MAX(epoch_value), 0) || ':' || COUNT(*) FROM control_epochs WHERE tenant_id = $1),
       (SELECT COUNT(*) || ':' || COALESCE(MAX(revoked_at)::text, '') FROM sessions WHERE tenant_id = $1),
       (SELECT COUNT(*) || ':' || COALESCE(MAX(unbound_at)::text, '') FROM device_trust_sessions WHERE tenant_id = $1),
       (SELECT COALESCE(SUM(evidence_version), 0) || ':' || COALESCE(MAX(updated_at)::text, '') FROM opportunities WHERE tenant_id = $1),
       (SELECT COUNT(*) FROM opportunity_evidence WHERE tenant_id = $1),
       (SELECT COUNT(*) || ':' || COUNT(*) FILTER (WHERE is_read) || ':' || COUNT(*) FILTER (WHERE closed) FROM inbox_items WHERE tenant_id = $1),
       (SELECT COUNT(*) || ':' || COALESCE(SUM(version), 0) || ':' || COALESCE(MAX(invalidated_at)::text, '') FROM releases WHERE tenant_id = $1),
       (SELECT COUNT(*) || ':' || COALESCE(SUM(version), 0) || ':' || COALESCE(MAX(updated_at)::text, '') || ':' || COALESCE(COUNT(*) FILTER (WHERE status = 'approved_internal_only'), 0) || ':' || COALESCE(COUNT(*) FILTER (WHERE status = 'returned_for_revision'), 0) FROM deliverable_drafts WHERE tenant_id = $1),
       (SELECT COUNT(*) || ':' || COALESCE(MAX(revoked_at)::text, '') FROM artifacts WHERE tenant_id = $1),
       (SELECT COUNT(*) FROM approval_receipts WHERE tenant_id = $1),
       (SELECT COUNT(*) || ':' || COALESCE(SUM(version), 0) || ':' || COALESCE(MAX(updated_at)::text, '') FROM conversations WHERE tenant_id = $1),
       (SELECT COUNT(*) || ':' || COALESCE(SUM(version), 0) || ':' || COALESCE(MAX(updated_at)::text, '') || ':' || COALESCE(SUM(jsonb_array_length(late_stale_results)), 0) FROM dual_device_decision_resources WHERE tenant_id = $1),
       (SELECT COUNT(*) FROM command_idempotency WHERE tenant_id = $1 AND outcome_status <> 'in_flight')
     ) AS wm`,
    [tenantId],
  );
  return res.rows[0]?.wm ?? '';
}

/**
 * Codex P1-01: Fast single-query PG18 liveness + cross-process change watermark.
 * Immediately fails if PG18 is unreachable and detects commits from any other process.
 */
export async function pgFetchCoreStateWatermark(
  pool: Pool,
  tenantId: string,
): Promise<string> {
  await ensureCorePersistenceSchema(pool);
  const client = await pool.connect();
  try {
    return await pgQueryCoreStateWatermark(client, tenantId);
  } finally {
    client.release();
  }
}

/**
 * P0-D + Consensus P1-A (Codex B1 + Grok P1-1):
 * Single REPEATABLE READ snapshot across ALL core tables + atomic in-snapshot
 * watermark sampled on the EXACT SAME client BEFORE COMMIT so concurrent
 * commits from another process can NEVER desync `lastWatermark` from memory!
 */
export async function pgLoadCoreSnapshotRepeatableRead(
  pool: Pool,
  tenantId: string,
): Promise<PersistedCoreSnapshot> {
  await ensureCorePersistenceSchema(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const watermark = await pgQueryCoreStateWatermark(client, tenantId);
    const controlEpochs = await pgLoadLatestControlEpochs(client, tenantId);
    const sessions = await pgLoadSessions(client, tenantId);
    const deviceTrustSessions = await pgLoadDeviceTrustSessions(client, tenantId);
    const opportunities = await pgLoadOpportunityStates(client, tenantId);
    const opportunityEvidence = await pgLoadOpportunityEvidence(client, tenantId);
    const inboxItems = await pgLoadInboxItems(client, tenantId);
    const releases = await pgLoadReleases(client, tenantId);
    const artifacts = await pgLoadArtifacts(client, tenantId);
    const artifactReceipts = await pgLoadArtifactDownloadReceipts(client, tenantId);
    const drafts = await pgLoadDeliverableDrafts(client, tenantId);
    const approvalReceipts = await pgLoadApprovalReceipts(client, tenantId);
    const conversations = await pgLoadConversations(client, tenantId);
    const idempotencyRows = await pgLoadCommandIdempotency(client, tenantId);
    const decisionResources = await pgLoadDualDeviceDecisionResources(
      client,
      tenantId,
    );
    await client.query('COMMIT');
    return {
      watermark,
      controlEpochs,
      sessions,
      deviceTrustSessions,
      opportunities,
      opportunityEvidence,
      inboxItems,
      releases,
      artifacts,
      artifactReceipts,
      drafts,
      approvalReceipts,
      conversations,
      idempotencyRows,
      decisionResources,
    };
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
