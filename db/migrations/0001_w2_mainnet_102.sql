-- OpcOrbit Harness Wave 2 Additive PostgreSQL 18 Migration (102 Mainnet US Freeze)
-- Strictly additive DDL; zero destructive changes to 0000_f0_init.sql tables.
-- Preserves append-only control_epochs invariant and least-privilege separation.

BEGIN;

-- 1. Bot Lifecycle & Immutable Agent Revisions (US-006..009, 011..012, 020, 111, #05)
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  template_id TEXT,
  source_kind TEXT NOT NULL DEFAULT 'blank',
  active_revision_id TEXT,
  active_version_number INTEGER NOT NULL DEFAULT 1,
  lifecycle_status TEXT NOT NULL DEFAULT 'draft',
  readiness_state TEXT NOT NULL DEFAULT 'unconfigured',
  inherits_creator_privileges BOOLEAN NOT NULL DEFAULT FALSE,
  policy_epoch BIGINT NOT NULL DEFAULT 1,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  deactivated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT bots_no_creator_inherit_chk CHECK (inherits_creator_privileges = FALSE),
  CONSTRAINT bots_source_kind_chk CHECK (source_kind IN ('template', 'blank', 'natural_language_draft')),
  CONSTRAINT bots_lifecycle_status_chk CHECK (lifecycle_status IN ('draft', 'active', 'paused', 'deactivated')),
  CONSTRAINT bots_readiness_state_chk CHECK (
    readiness_state IN (
      'unconfigured',
      'needs_scope_binding',
      'ready_for_internal_use',
      'ready_for_controlled_production',
      'blocked_by_policy'
    )
  )
);

CREATE INDEX IF NOT EXISTS bots_tenant_project_idx ON bots (tenant_id, project_id);

CREATE TABLE IF NOT EXISTS agent_revisions (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  version_number INTEGER NOT NULL,
  immutable BOOLEAN NOT NULL DEFAULT TRUE,
  system_prompt TEXT NOT NULL,
  allowed_tools JSONB NOT NULL DEFAULT '[]'::jsonb,
  default_execution_mode TEXT NOT NULL DEFAULT 'byos_internal_self_use',
  config_sha256 TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  change_summary TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT agent_revisions_immutable_chk CHECK (immutable = TRUE),
  CONSTRAINT agent_revisions_exec_mode_chk CHECK (
    default_execution_mode IN ('byok', 'n1x_vllm', 'byos_internal_self_use')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_revisions_bot_version_uidx
  ON agent_revisions (bot_id, version_number);
CREATE INDEX IF NOT EXISTS agent_revisions_tenant_bot_idx
  ON agent_revisions (tenant_id, bot_id);

-- 2. Stage 04 Deliverable Drafts (US-018, 026..030, 032..039, 108..109, #11)
CREATE TABLE IF NOT EXISTS deliverable_drafts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE RESTRICT,
  artifact_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft_pending_review',
  title TEXT NOT NULL,
  sections JSONB NOT NULL DEFAULT '[]'::jsonb,
  rendered_sha256 TEXT NOT NULL,
  evidence_version INTEGER NOT NULL,
  policy_epoch BIGINT NOT NULL,
  external_distribution_forbidden BOOLEAN NOT NULL DEFAULT TRUE,
  return_reason TEXT,
  reviewer_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT deliverable_drafts_status_chk CHECK (
    status IN (
      'draft_rendering',
      'draft_pending_review',
      'returned_for_revision',
      'approved_internal_only',
      'invalidated'
    )
  ),
  CONSTRAINT deliverable_drafts_external_block_chk CHECK (external_distribution_forbidden = TRUE)
);

CREATE UNIQUE INDEX IF NOT EXISTS deliverable_drafts_release_version_uidx
  ON deliverable_drafts (release_id, version);
CREATE INDEX IF NOT EXISTS deliverable_drafts_tenant_opp_idx
  ON deliverable_drafts (tenant_id, opportunity_id);

-- 3. Source Mirror Dedup & Financial Reconciliation Entries (US-025, 059, 063..068, 138..139)
CREATE TABLE IF NOT EXISTS reconciliation_entries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  logical_delegation_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  execution_mode TEXT NOT NULL,
  merged_mirror_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
  official_receipt_id TEXT,
  counted_quantity INTEGER NOT NULL DEFAULT 1,
  reserved_cents INTEGER NOT NULL DEFAULT 0,
  actual_paid_cents INTEGER,
  refund_cents INTEGER NOT NULL DEFAULT 0,
  unknown_cost_upper_bound_cents INTEGER,
  coverage_gap_cents INTEGER NOT NULL DEFAULT 0,
  cost_classification TEXT NOT NULL,
  reconciled_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  reconciled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT reconciliation_entries_counted_one_chk CHECK (counted_quantity = 1),
  CONSTRAINT reconciliation_entries_exec_mode_chk CHECK (
    execution_mode IN ('byok', 'n1x_vllm', 'byos_internal_self_use')
  ),
  CONSTRAINT reconciliation_entries_unknown_sep_chk CHECK (
    (
      cost_classification IN ('pending_remote_unknown', 'manual_closed_unknown_pending_reconciliation')
      AND actual_paid_cents IS NULL
      AND unknown_cost_upper_bound_cents IS NOT NULL
    )
    OR (
      cost_classification IN ('settled_known', 'refunded_known', 'reconciled_after_manual_close')
      AND actual_paid_cents IS NOT NULL
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS reconciliation_entries_tenant_delegation_uidx
  ON reconciliation_entries (tenant_id, logical_delegation_id);
CREATE INDEX IF NOT EXISTS reconciliation_entries_tenant_class_idx
  ON reconciliation_entries (tenant_id, cost_classification);

-- 4. Synthetic Morning / Evening Daily Briefs (US-140..142, manual-only)
CREATE TABLE IF NOT EXISTS daily_briefs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  period TEXT NOT NULL,
  business_date TEXT NOT NULL,
  triggered_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  manual_only BOOLEAN NOT NULL DEFAULT TRUE,
  auto_schedule_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  read_only_check BOOLEAN NOT NULL DEFAULT TRUE,
  policy_epoch BIGINT NOT NULL,
  control_epoch BIGINT NOT NULL,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT daily_briefs_period_chk CHECK (period IN ('morning', 'evening')),
  CONSTRAINT daily_briefs_manual_only_chk CHECK (
    manual_only = TRUE AND auto_schedule_enabled = FALSE AND read_only_check = TRUE
  )
);

CREATE INDEX IF NOT EXISTS daily_briefs_tenant_date_idx
  ON daily_briefs (tenant_id, project_id, business_date, period);

-- 5. Incident Cycles (US-150..152: 13->2 dedup, read-only diagnostics, close conflict & recurrence link)
CREATE TABLE IF NOT EXISTS incident_cycles (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  cycle_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  cycle_number INTEGER NOT NULL DEFAULT 1,
  previous_closed_cycle_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  merged_alert_count INTEGER NOT NULL DEFAULT 1,
  source_alert_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  diagnostics_read_only BOOLEAN NOT NULL DEFAULT TRUE,
  escalated_to_role TEXT,
  latest_failure_at TIMESTAMPTZ NOT NULL,
  recovery_verified_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT incident_cycles_status_chk CHECK (
    status IN (
      'open',
      'investigating',
      'escalated',
      'closure_blocked_by_new_failure',
      'closed_verified'
    )
  ),
  CONSTRAINT incident_cycles_readonly_diag_chk CHECK (diagnostics_read_only = TRUE),
  CONSTRAINT incident_cycles_recurrence_link_chk CHECK (
    cycle_number = 1 OR previous_closed_cycle_id IS NOT NULL
  ),
  CONSTRAINT incident_cycles_close_guard_chk CHECK (
    status <> 'closed_verified'
    OR (
      recovery_verified_at IS NOT NULL
      AND closed_at IS NOT NULL
      AND latest_failure_at <= recovery_verified_at
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS incident_cycles_tenant_key_uidx
  ON incident_cycles (tenant_id, cycle_key);
CREATE INDEX IF NOT EXISTS incident_cycles_tenant_fp_idx
  ON incident_cycles (tenant_id, fingerprint);

-- 6. Controlled Device Trust Sessions (F06 / US-045)
CREATE TABLE IF NOT EXISTS device_trust_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  device_id TEXT NOT NULL,
  device_kind TEXT NOT NULL,
  device_label TEXT NOT NULL,
  origin_url TEXT NOT NULL,
  trust_status TEXT NOT NULL DEFAULT 'trusted',
  control_epoch_at_bind BIGINT NOT NULL,
  control_epoch_at_revoke BIGINT,
  bound_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unbound_at TIMESTAMPTZ,
  CONSTRAINT device_trust_kind_chk CHECK (
    device_kind IN ('mac_web', 'iphone_safari', 'desktop_tauri', 'mobile_rn')
  ),
  CONSTRAINT device_trust_status_chk CHECK (
    trust_status IN ('trusted', 'unbound_revoked')
  ),
  CONSTRAINT device_trust_unbind_epoch_chk CHECK (
    trust_status <> 'unbound_revoked'
    OR (
      unbound_at IS NOT NULL
      AND control_epoch_at_revoke IS NOT NULL
      AND control_epoch_at_revoke > control_epoch_at_bind
    )
  )
);

CREATE INDEX IF NOT EXISTS device_trust_sessions_tenant_user_idx
  ON device_trust_sessions (tenant_id, user_id, trust_status);
CREATE UNIQUE INDEX IF NOT EXISTS device_trust_sessions_session_uidx
  ON device_trust_sessions (session_id);

-- 7. Persisted Multi-Turn Conversation Messages
CREATE TABLE IF NOT EXISTS conversation_messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  opportunity_id TEXT REFERENCES opportunities(id) ON DELETE RESTRICT,
  author_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  role TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  execution_mode TEXT NOT NULL,
  content_text TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  policy_epoch BIGINT NOT NULL,
  control_epoch BIGINT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT conversation_messages_role_chk CHECK (
    role IN ('user', 'assistant', 'system_notice')
  ),
  CONSTRAINT conversation_messages_exec_mode_chk CHECK (
    execution_mode IN ('byok', 'n1x_vllm', 'byos_internal_self_use')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS conversation_messages_thread_turn_uidx
  ON conversation_messages (tenant_id, thread_id, turn_index);
CREATE INDEX IF NOT EXISTS conversation_messages_tenant_thread_idx
  ON conversation_messages (tenant_id, thread_id);

-- 8. Offline Eval & RC8 Statistical Run Ledger (US-049 / M4 / M5)
CREATE TABLE IF NOT EXISTS eval_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  track TEXT NOT NULL,
  milestone TEXT NOT NULL,
  triggered_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  n_ctrl INTEGER NOT NULL,
  n_cand INTEGER NOT NULL,
  speedup_lower_bound_x TEXT NOT NULL,
  first_try_pass_count INTEGER NOT NULL DEFAULT 0,
  first_delivery_pass_count INTEGER NOT NULL DEFAULT 0,
  total_tasks INTEGER NOT NULL DEFAULT 1,
  passed BOOLEAN NOT NULL DEFAULT FALSE,
  report_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT eval_runs_track_chk CHECK (track IN ('L0_50x', 'L1_5x_to_15x')),
  CONSTRAINT eval_runs_milestone_chk CHECK (milestone IN ('M4', 'M5a', 'M5b')),
  CONSTRAINT eval_runs_pass_split_chk CHECK (
    first_try_pass_count <= first_delivery_pass_count
    AND first_delivery_pass_count <= total_tasks
  )
);

CREATE INDEX IF NOT EXISTS eval_runs_tenant_track_idx
  ON eval_runs (tenant_id, track);

COMMIT;
