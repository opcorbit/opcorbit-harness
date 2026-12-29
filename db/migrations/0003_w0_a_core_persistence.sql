-- OpcOrbit Harness Wave 0 Track W0-A Additive PostgreSQL 18 Migration
-- Core State Persistence (R0-05a): conversations, sessions, inbox, releases,
-- deliverable approvals & immutable receipts, F04 artifacts & real release epochs,
-- download receipts, and idempotency metadata.
-- Strictly additive & idempotent DDL; preserves append-only control_epochs invariant.

BEGIN;

-- 1. Sessions: track explicit session-bound channel authorization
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

-- 2. Conversations header table (pairs with conversation_messages from 0001)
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

-- 3. Inbox items: full persistence with strict "read never signs approval" invariant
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

-- 4. Releases: full metadata + server receipt & control epoch persistence
ALTER TABLE releases
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS visible_to_operator BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS stage03_checklist JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS sod_mode TEXT NOT NULL DEFAULT 'two_person',
  ADD COLUMN IF NOT EXISTS sod_audit_trail JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS revocation_reason TEXT,
  ADD COLUMN IF NOT EXISTS control_epoch BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS server_receipt_id TEXT;

-- 5. Deliverable drafts: full markdown, revision metadata & approval decision persistence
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

-- 6. Immutable Server-Persisted Approval & Release Receipts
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

-- 7. F04 Immutable Artifacts: persist immutable bytes, originalReleaseEpoch & revocation state
ALTER TABLE artifacts
  ADD COLUMN IF NOT EXISTS content_base64 TEXT,
  ADD COLUMN IF NOT EXISTS original_release_epoch BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS control_epoch BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS session_id TEXT,
  ADD COLUMN IF NOT EXISTS superseded_by_artifact_id TEXT,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revocation_reason TEXT;

-- 8. Server-Persisted Artifact Download & F04 Registration Receipts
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

-- 9. Command Idempotency: additive outcome/correlation metadata
ALTER TABLE command_idempotency
  ADD COLUMN IF NOT EXISTS outcome_status TEXT NOT NULL DEFAULT 'completed',
  ADD COLUMN IF NOT EXISTS run_id TEXT,
  ADD COLUMN IF NOT EXISTS audit_event_id TEXT,
  ADD COLUMN IF NOT EXISTS etag_version INTEGER;

-- 10. Dual-Device Decision Resources (F08 / Mobile submit_review PG18 persistence)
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

-- 11. Device Trust Sessions: persist device token digest for restart-safe F06 verification
ALTER TABLE device_trust_sessions
  ADD COLUMN IF NOT EXISTS token_digest_sha256 TEXT;

COMMIT;
