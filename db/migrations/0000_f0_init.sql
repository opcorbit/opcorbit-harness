-- OpcOrbit Harness F0 Initial PostgreSQL 18 Migration
-- Baseline: v0.11 x v1.10 RC8 (bf35166e) + Round 2 Patch-1 & Patch-2
-- Auth invariant: scram-sha-256 enforced in pg_hba.conf; executor OS users excluded.
-- Idempotent DDL for clean bootstrap & isolated recovery verification.

BEGIN;

-- 1. Identity & Sessions
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  sme_single_person_mode_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  default_execution_mode TEXT NOT NULL DEFAULT 'byos_internal_self_use',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tenants_execution_mode_chk
    CHECK (default_execution_mode IN ('byok', 'n1x_vllm', 'byos_internal_self_use'))
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL,
  allowed_project_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT users_role_chk
    CHECK (role IN ('sme_owner', 'opportunity_approver', 'deliverable_reviewer', 'operator', 'auditor_readonly'))
);

CREATE INDEX IF NOT EXISTS users_tenant_idx ON users (tenant_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  device_id TEXT NOT NULL,
  device_type TEXT NOT NULL,
  policy_epoch BIGINT NOT NULL DEFAULT 1,
  control_epoch BIGINT NOT NULL DEFAULT 1,
  execution_mode TEXT NOT NULL DEFAULT 'byos_internal_self_use',
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT sessions_device_type_chk
    CHECK (device_type IN ('mac_web', 'iphone_safari', 'desktop_tauri', 'mobile_rn')),
  CONSTRAINT sessions_execution_mode_chk
    CHECK (execution_mode IN ('byok', 'n1x_vllm', 'byos_internal_self_use'))
);

CREATE INDEX IF NOT EXISTS sessions_tenant_user_idx ON sessions (tenant_id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS sessions_tenant_device_active_idx
  ON sessions (tenant_id, user_id, device_id, issued_at);

-- 2. Opportunities & Evidence (Stage 03 Read-Only Source Ledger)
CREATE TABLE IF NOT EXISTS opportunities (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  code_name TEXT NOT NULL,
  title TEXT NOT NULL,
  evidence_version INTEGER NOT NULL DEFAULT 1,
  policy_epoch BIGINT NOT NULL DEFAULT 1,
  buyer_verified BOOLEAN NOT NULL DEFAULT FALSE,
  source_read_only BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'needs_verification',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT opportunities_source_readonly_chk CHECK (source_read_only = TRUE),
  CONSTRAINT opportunities_evidence_ver_chk CHECK (evidence_version >= 1)
);

CREATE INDEX IF NOT EXISTS opportunities_tenant_project_idx
  ON opportunities (tenant_id, project_id);

CREATE TABLE IF NOT EXISTS opportunity_evidence (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  evidence_version INTEGER NOT NULL,
  source_title TEXT NOT NULL,
  evidence_kind TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  sha256_digest TEXT NOT NULL,
  observed_date TEXT NOT NULL,
  is_expired BOOLEAN NOT NULL DEFAULT FALSE,
  is_hidden_dependent BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS opportunity_evidence_opp_ver_idx
  ON opportunity_evidence (tenant_id, opportunity_id, evidence_version);
CREATE UNIQUE INDEX IF NOT EXISTS opportunity_evidence_unique_digest_idx
  ON opportunity_evidence (opportunity_id, evidence_version, sha256_digest);

-- 3. Authorization Grants & Append-Only Control Epochs (C01 + Patch-1)
CREATE TABLE IF NOT EXISTS authorization_grants (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  opportunity_id TEXT REFERENCES opportunities(id) ON DELETE RESTRICT,
  grantee_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  granter_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  bot_instance_id TEXT,
  allowed_fields JSONB NOT NULL,
  purpose TEXT NOT NULL,
  destination TEXT NOT NULL,
  policy_epoch BIGINT NOT NULL,
  control_epoch BIGINT NOT NULL,
  inherits_creator_privileges BOOLEAN NOT NULL DEFAULT FALSE,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT auth_grants_no_creator_inherit_chk CHECK (inherits_creator_privileges = FALSE)
);

CREATE INDEX IF NOT EXISTS auth_grants_scope_idx
  ON authorization_grants (tenant_id, project_id, opportunity_id, grantee_user_id);

CREATE TABLE IF NOT EXISTS control_epochs (
  seq BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  opportunity_id TEXT,
  partition_key TEXT NOT NULL,
  epoch_value BIGINT NOT NULL,
  command_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  t0_accepted_at_ns TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT control_epochs_value_positive_chk CHECK (epoch_value >= 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS control_epochs_partition_epoch_uidx
  ON control_epochs (partition_key, epoch_value);
CREATE UNIQUE INDEX IF NOT EXISTS control_epochs_command_uidx
  ON control_epochs (command_id);
CREATE INDEX IF NOT EXISTS control_epochs_tenant_partition_idx
  ON control_epochs (tenant_id, partition_key);

-- Enforce strict append-only invariant on control_epochs (no UPDATE or DELETE)
CREATE OR REPLACE FUNCTION opcorbit_enforce_control_epochs_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'control_epochs is strictly append-only (UPDATE/DELETE forbidden for C01 revocation integrity)';
END;
$$;

DROP TRIGGER IF EXISTS trg_control_epochs_append_only ON control_epochs;
CREATE TRIGGER trg_control_epochs_append_only
  BEFORE UPDATE OR DELETE ON control_epochs
  FOR EACH ROW
  EXECUTE FUNCTION opcorbit_enforce_control_epochs_append_only();

-- 4. Releases (03 -> 04 Digest-Bound) & Immutable Artifacts
CREATE TABLE IF NOT EXISTS releases (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  issuer TEXT NOT NULL DEFAULT 'main_ts_control_plane',
  service_name TEXT NOT NULL,
  required_inputs JSONB NOT NULL,
  deliverable_scope TEXT NOT NULL,
  three_field_value_digest TEXT NOT NULL,
  approver_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reviewer_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  sme_single_person_mode BOOLEAN NOT NULL DEFAULT FALSE,
  self_review_marker BOOLEAN NOT NULL DEFAULT FALSE,
  single_person_mode_opt_in_at TIMESTAMPTZ,
  confirmation_stage1_at TIMESTAMPTZ,
  confirmation_stage2_at TIMESTAMPTZ,
  purpose TEXT NOT NULL,
  evidence_version INTEGER NOT NULL,
  policy_epoch BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  invalidated_at TIMESTAMPTZ,
  CONSTRAINT releases_issuer_chk CHECK (issuer = 'main_ts_control_plane'),
  CONSTRAINT releases_status_chk CHECK (status IN ('active', 'invalidated', 'expired', 'revoked')),
  CONSTRAINT releases_sod_self_review_chk
    CHECK (
      (
        sme_single_person_mode = FALSE
        AND reviewer_user_id IS NOT NULL
        AND reviewer_user_id <> approver_user_id
        AND self_review_marker = FALSE
      )
      OR (
        sme_single_person_mode = TRUE
        AND self_review_marker = TRUE
        AND single_person_mode_opt_in_at IS NOT NULL
        AND confirmation_stage1_at IS NOT NULL
        AND confirmation_stage2_at IS NOT NULL
        AND confirmation_stage2_at > confirmation_stage1_at
      )
    )
);

CREATE INDEX IF NOT EXISTS releases_tenant_opp_idx
  ON releases (tenant_id, opportunity_id);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE RESTRICT,
  artifact_kind TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  sha256_digest TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  storage_zone TEXT NOT NULL DEFAULT 'isolated_immutable_vault',
  evidence_version INTEGER NOT NULL,
  policy_epoch BIGINT NOT NULL,
  approval_status TEXT NOT NULL DEFAULT 'draft_pending_review',
  is_hidden_from_operator BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT artifacts_storage_zone_chk CHECK (storage_zone = 'isolated_immutable_vault')
);

CREATE INDEX IF NOT EXISTS artifacts_opp_release_idx
  ON artifacts (tenant_id, opportunity_id, release_id);
CREATE UNIQUE INDEX IF NOT EXISTS artifacts_release_version_uidx
  ON artifacts (release_id, version);

-- 5. Commands, S1 Work Graphs, Leases & One-Time Execution Tickets
CREATE TABLE IF NOT EXISTS command_idempotency (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  intent TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  if_match_version INTEGER NOT NULL,
  response_status INTEGER NOT NULL,
  response_snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS command_idempotency_tenant_key_uidx
  ON command_idempotency (tenant_id, actor_id, scope, idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS command_idempotency_operation_uidx
  ON command_idempotency (operation_id);

CREATE TABLE IF NOT EXISTS work_graphs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  work_rev INTEGER NOT NULL DEFAULT 1,
  plan_rev INTEGER NOT NULL DEFAULT 1,
  graph_rev INTEGER NOT NULL DEFAULT 1,
  max_active_slots INTEGER NOT NULL DEFAULT 1,
  allow_recursion BOOLEAN NOT NULL DEFAULT FALSE,
  total_budget_cap_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'planning',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT work_graphs_s1_single_slot_chk CHECK (max_active_slots = 1),
  CONSTRAINT work_graphs_no_recursion_chk CHECK (allow_recursion = FALSE)
);

CREATE INDEX IF NOT EXISTS work_graphs_tenant_project_idx
  ON work_graphs (tenant_id, project_id);

CREATE TABLE IF NOT EXISTS work_nodes (
  id TEXT PRIMARY KEY,
  work_graph_id TEXT NOT NULL REFERENCES work_graphs(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  node_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  depends_on_node_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
  required_for_closure BOOLEAN NOT NULL DEFAULT TRUE,
  budget_cap_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'not_dispatched',
  execution_id TEXT,
  node_rev INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS work_nodes_graph_key_uidx
  ON work_nodes (work_graph_id, node_key);
CREATE INDEX IF NOT EXISTS work_nodes_tenant_status_idx
  ON work_nodes (tenant_id, status);

CREATE TABLE IF NOT EXISTS run_leases (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  work_graph_id TEXT NOT NULL REFERENCES work_graphs(id) ON DELETE RESTRICT,
  work_node_id TEXT NOT NULL REFERENCES work_nodes(id) ON DELETE RESTRICT,
  execution_id TEXT NOT NULL,
  fence BIGINT NOT NULL,
  attempt INTEGER NOT NULL,
  policy_epoch BIGINT NOT NULL,
  control_epoch BIGINT NOT NULL,
  recovery_id TEXT NOT NULL,
  worker_pid INTEGER NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  released_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS run_leases_execution_uidx
  ON run_leases (execution_id);
CREATE UNIQUE INDEX IF NOT EXISTS run_leases_recovery_fence_uidx
  ON run_leases (work_node_id, recovery_id, fence);
CREATE INDEX IF NOT EXISTS run_leases_tenant_active_idx
  ON run_leases (tenant_id, released_at);

CREATE TABLE IF NOT EXISTS execution_tickets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  target_resource_id TEXT NOT NULL,
  capture_point TEXT NOT NULL,
  raw_payload_sha256 TEXT,
  canonical_args_sha256 TEXT NOT NULL,
  server_tool_parser_note TEXT,
  evidence_version INTEGER NOT NULL,
  policy_epoch BIGINT NOT NULL,
  control_epoch BIGINT NOT NULL,
  approval_ref TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued',
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CONSTRAINT execution_tickets_status_chk
    CHECK (status IN ('issued', 'consumed', 'revoked', 'expired')),
  CONSTRAINT execution_tickets_capture_point_chk
    CHECK (capture_point IN ('byok_sse_raw_bytes', 'n1x_vllm_raw_response', 'gemini_structured_canonical'))
);

CREATE UNIQUE INDEX IF NOT EXISTS execution_tickets_operation_uidx
  ON execution_tickets (operation_id);
CREATE UNIQUE INDEX IF NOT EXISTS execution_tickets_run_call_uidx
  ON execution_tickets (run_id, call_id);

-- 6. Metering, Reservations (with C02 manual_closed) & Audit Events
CREATE TABLE IF NOT EXISTS metering_accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  account_kind TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  balance_cents BIGINT NOT NULL DEFAULT 0,
  reserved_cents BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT metering_accounts_nonneg_bal_chk CHECK (balance_cents >= 0),
  CONSTRAINT metering_accounts_nonneg_res_chk CHECK (reserved_cents >= 0),
  CONSTRAINT metering_accounts_kind_chk
    CHECK (account_kind IN ('byok_enterprise', 'n1x_local_compute', 'byos_internal_self_use'))
);

CREATE INDEX IF NOT EXISTS metering_accounts_tenant_idx
  ON metering_accounts (tenant_id);

CREATE TABLE IF NOT EXISTS metering_reservations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES metering_accounts(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  operation_id TEXT NOT NULL,
  leaf_operation_id TEXT NOT NULL,
  reserved_cents INTEGER NOT NULL,
  settled_cents INTEGER,
  currency TEXT NOT NULL DEFAULT 'CNY',
  status TEXT NOT NULL DEFAULT 'reserved',
  auto_release_forbidden BOOLEAN NOT NULL DEFAULT FALSE,
  excluded_from_ticket_issuance BOOLEAN NOT NULL DEFAULT FALSE,
  manual_closed_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  manual_closed_at TIMESTAMPTZ,
  risk_acceptance_note TEXT,
  unknown_cost_upper_bound_cents INTEGER,
  manual_close_audit_event_id TEXT,
  reconciled_at TIMESTAMPTZ,
  reconciliation_ref TEXT,
  partial_unfreeze_branch_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT metering_reservations_status_chk
    CHECK (status IN ('reserved', 'settled', 'released_unexecuted', 'pending_remote_unknown', 'manual_closed', 'reconciled_after_manual_close')),
  CONSTRAINT metering_reservations_manual_close_guard_chk
    CHECK (
      status <> 'manual_closed'
      OR (
        auto_release_forbidden = TRUE
        AND excluded_from_ticket_issuance = TRUE
        AND manual_closed_by_user_id IS NOT NULL
        AND manual_closed_at IS NOT NULL
        AND risk_acceptance_note IS NOT NULL
        AND unknown_cost_upper_bound_cents IS NOT NULL
        AND manual_close_audit_event_id IS NOT NULL
      )
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS metering_reservations_op_uidx
  ON metering_reservations (operation_id);
CREATE UNIQUE INDEX IF NOT EXISTS metering_reservations_leaf_op_uidx
  ON metering_reservations (leaf_operation_id);
CREATE INDEX IF NOT EXISTS metering_reservations_tenant_status_idx
  ON metering_reservations (tenant_id, status);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  execution_mode TEXT NOT NULL,
  internal_self_use_notice TEXT,
  retry_interception_supported BOOLEAN NOT NULL DEFAULT TRUE,
  external_customer_delivery_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  policy_epoch BIGINT NOT NULL,
  control_epoch BIGINT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT audit_events_execution_mode_chk
    CHECK (execution_mode IN ('byok', 'n1x_vllm', 'byos_internal_self_use')),
  CONSTRAINT audit_events_byos_notice_chk
    CHECK (
      execution_mode <> 'byos_internal_self_use'
      OR (
        internal_self_use_notice IS NOT NULL
        AND retry_interception_supported = FALSE
        AND external_customer_delivery_blocked = TRUE
      )
    )
);

CREATE INDEX IF NOT EXISTS audit_events_tenant_resource_idx
  ON audit_events (tenant_id, resource_type, resource_id);

-- 7. R0 Dual-Target Handoffs & Authorized Inbox Projections
CREATE TABLE IF NOT EXISTS handoffs_r0 (
  id TEXT PRIMARY KEY,
  handoff_group_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  work_graph_id TEXT NOT NULL REFERENCES work_graphs(id) ON DELETE RESTRICT,
  source_thread_id TEXT NOT NULL,
  target_thread_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  gate_id TEXT NOT NULL,
  shared_excerpt_digest TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  approval_version INTEGER NOT NULL,
  policy_epoch BIGINT NOT NULL,
  return_location TEXT NOT NULL,
  return_payload_digest TEXT,
  returned_for_source_version INTEGER,
  official_receipt_id TEXT,
  source_mirror_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft_only',
  requested_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT handoffs_r0_target_kind_chk
    CHECK (target_kind IN ('in_product_thread', 'manual_external_draft'))
);

CREATE UNIQUE INDEX IF NOT EXISTS handoffs_r0_group_target_uidx
  ON handoffs_r0 (handoff_group_id, target_thread_id);
CREATE INDEX IF NOT EXISTS handoffs_r0_tenant_work_idx
  ON handoffs_r0 (tenant_id, work_graph_id);

CREATE TABLE IF NOT EXISTS inbox_items (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  source_resource_type TEXT NOT NULL,
  source_resource_id TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS inbox_items_recipient_idx
  ON inbox_items (tenant_id, recipient_user_id, revoked_at);
CREATE UNIQUE INDEX IF NOT EXISTS inbox_items_dedupe_source_uidx
  ON inbox_items (tenant_id, recipient_user_id, source_resource_type, source_resource_id, source_version);

COMMIT;
