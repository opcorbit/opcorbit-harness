-- OpcOrbit Harness Wave 3 + Wave 4 Additive Migration (`0002_w3_w4_full_164.sql`)
-- Adds 9 strictly additive tables covering all 62 extended/specialized US (164/164 total).
-- Brings public schema from 28 tables (0000 + 0001) to 37 tables.
-- 100% idempotent; zero destructive edits to existing tables or control_epochs triggers.

-- 1. work_outcomes (P1: US-050..053)
CREATE TABLE IF NOT EXISTS work_outcomes (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  follow_up_due_at TIMESTAMPTZ,
  external_auto_send_blocked BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT work_outcomes_source_kind_chk CHECK (
    source_kind IN ('opportunity', 'release', 'conversation', 'work_node')
  ),
  CONSTRAINT work_outcomes_status_chk CHECK (
    status IN ('draft', 'open_followup', 'awaiting_confirmation', 'completed', 'archived')
  ),
  CONSTRAINT work_outcomes_external_send_chk CHECK (
    external_auto_send_blocked = true
  )
);
CREATE INDEX IF NOT EXISTS work_outcomes_tenant_project_idx
  ON work_outcomes (tenant_id, project_id);

-- 2. knowledge_candidates (P4: US-097, 118..121, 135)
CREATE TABLE IF NOT EXISTS knowledge_candidates (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  zone TEXT NOT NULL DEFAULT 'candidate_only',
  source_write_allowed BOOLEAN NOT NULL DEFAULT false,
  auto_enable_allowed BOOLEAN NOT NULL DEFAULT false,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidate_pending_review',
  reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT knowledge_candidates_zone_chk CHECK (
    zone = 'candidate_only' AND source_write_allowed = false AND auto_enable_allowed = false
  ),
  CONSTRAINT knowledge_candidates_kind_chk CHECK (
    kind IN ('knowledge_snippet', 'skill_draft', 'workflow_pattern')
  ),
  CONSTRAINT knowledge_candidates_status_chk CHECK (
    status IN ('candidate_pending_review', 'approved_for_manual_enable', 'rejected', 'archived')
  )
);
CREATE INDEX IF NOT EXISTS knowledge_candidates_tenant_status_idx
  ON knowledge_candidates (tenant_id, status);

-- 3. deliverable_annotations (P3: US-074, 082, 125, 127)
CREATE TABLE IF NOT EXISTS deliverable_annotations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  deliverable_id TEXT NOT NULL,
  artifact_version INTEGER NOT NULL DEFAULT 1,
  artifact_sha256 TEXT NOT NULL,
  media_kind TEXT NOT NULL,
  anchor_selector TEXT NOT NULL,
  anchor_status TEXT NOT NULL DEFAULT 'attached',
  requires_reselect_on_lost_anchor BOOLEAN NOT NULL DEFAULT true,
  versioned_resign_required BOOLEAN NOT NULL DEFAULT false,
  comment_text TEXT NOT NULL,
  author_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT deliverable_annotations_media_kind_chk CHECK (
    media_kind IN ('document_text', 'screenshot_region', 'pdf_page')
  ),
  CONSTRAINT deliverable_annotations_anchor_status_chk CHECK (
    anchor_status IN ('attached', 'anchor_lost_reselect_required', 'reattached')
  ),
  CONSTRAINT deliverable_annotations_lost_anchor_resign_chk CHECK (
    requires_reselect_on_lost_anchor = true
    AND (anchor_status <> 'anchor_lost_reselect_required' OR versioned_resign_required = true)
  )
);
CREATE INDEX IF NOT EXISTS deliverable_annotations_tenant_deliv_idx
  ON deliverable_annotations (tenant_id, deliverable_id);

-- 4. synthetic_mail_threads (P7: US-146..149)
CREATE TABLE IF NOT EXISTS synthetic_mail_threads (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  synthetic_only BOOLEAN NOT NULL DEFAULT true,
  external_send_blocked BOOLEAN NOT NULL DEFAULT true,
  primary_mailbox_alias TEXT NOT NULL,
  alias_thread_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  overdue_tier TEXT NOT NULL DEFAULT 'on_time',
  hours_since_last_response INTEGER NOT NULL DEFAULT 0,
  stop_follow_up_triggered BOOLEAN NOT NULL DEFAULT false,
  stop_reason TEXT,
  next_follow_up_allowed BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT synthetic_mail_threads_safety_chk CHECK (
    synthetic_only = true AND external_send_blocked = true
  ),
  CONSTRAINT synthetic_mail_threads_tier_chk CHECK (
    overdue_tier IN ('on_time', 'overdue_72h', 'overdue_7d')
  ),
  CONSTRAINT synthetic_mail_threads_stop_gate_chk CHECK (
    stop_follow_up_triggered = false OR (next_follow_up_allowed = false AND stop_reason IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS synthetic_mail_threads_tenant_tier_idx
  ON synthetic_mail_threads (tenant_id, overdue_tier);

-- 5. quick_captures (P6: US-143..145)
CREATE TABLE IF NOT EXISTS quick_captures (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  raw_content TEXT NOT NULL,
  suggested_category TEXT NOT NULL,
  classification_status TEXT NOT NULL DEFAULT 'pre_classified',
  undoable BOOLEAN NOT NULL DEFAULT true,
  undo_token TEXT NOT NULL,
  undone_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT quick_captures_category_chk CHECK (
    suggested_category IN ('opportunity_note', 'followup_todo', 'deliverable_feedback', 'knowledge_candidate')
  ),
  CONSTRAINT quick_captures_status_chk CHECK (
    undoable = true
    AND classification_status IN ('pre_classified', 'confirmed', 'undone')
    AND (classification_status <> 'undone' OR undone_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS quick_captures_tenant_user_idx
  ON quick_captures (tenant_id, user_id);

-- 6. personal_automations (D3a: US-158)
CREATE TABLE IF NOT EXISTS personal_automations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  lifecycle_stage TEXT NOT NULL DEFAULT 'draft',
  target_action_kind TEXT NOT NULL DEFAULT 'internal_todo_only',
  external_send_blocked BOOLEAN NOT NULL DEFAULT true,
  trigger_spec TEXT NOT NULL,
  preview_summary TEXT,
  previewed_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT personal_automations_internal_only_chk CHECK (
    target_action_kind = 'internal_todo_only' AND external_send_blocked = true
  ),
  CONSTRAINT personal_automations_stage_chk CHECK (
    lifecycle_stage IN ('draft', 'previewed', 'active', 'paused')
  ),
  CONSTRAINT personal_automations_preview_before_active_chk CHECK (
    lifecycle_stage <> 'active'
    OR (previewed_at IS NOT NULL AND activated_at IS NOT NULL AND activated_at >= previewed_at)
  )
);
CREATE INDEX IF NOT EXISTS personal_automations_tenant_owner_idx
  ON personal_automations (tenant_id, owner_user_id);

-- 7. campaign_plans (G1: US-110)
CREATE TABLE IF NOT EXISTS campaign_plans (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  independent_version INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  linked_one_pager_release_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  revision_triggered_invalidation BOOLEAN NOT NULL DEFAULT false,
  invalidated_one_pager_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  external_distribution_forbidden BOOLEAN NOT NULL DEFAULT true,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT campaign_plans_version_external_chk CHECK (
    independent_version >= 1 AND external_distribution_forbidden = true
  ),
  CONSTRAINT campaign_plans_status_chk CHECK (
    status IN ('draft', 'active', 'revised', 'archived')
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS campaign_plans_opp_version_uidx
  ON campaign_plans (opportunity_id, independent_version);
CREATE INDEX IF NOT EXISTS campaign_plans_tenant_opp_idx
  ON campaign_plans (tenant_id, opportunity_id);

-- 8. s2_dual_slot_runs (S2: US-078, 094..095)
CREATE TABLE IF NOT EXISTS s2_dual_slot_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL,
  work_graph_id TEXT NOT NULL,
  execution_mode TEXT NOT NULL DEFAULT 'byok',
  read_only BOOLEAN NOT NULL DEFAULT true,
  max_concurrent_slots INTEGER NOT NULL DEFAULT 2,
  active_slots INTEGER NOT NULL DEFAULT 0,
  sub_graph_node_count INTEGER NOT NULL DEFAULT 1,
  overlap_window_ms INTEGER NOT NULL DEFAULT 0,
  downgraded_to_s1 BOOLEAN NOT NULL DEFAULT false,
  downgrade_reason TEXT,
  status TEXT NOT NULL DEFAULT 'running_parallel',
  slots JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT s2_dual_slot_runs_guard_chk CHECK (
    execution_mode = 'byok'
    AND read_only = true
    AND max_concurrent_slots = 2
    AND active_slots BETWEEN 0 AND 2
    AND sub_graph_node_count BETWEEN 1 AND 8
  ),
  CONSTRAINT s2_dual_slot_runs_status_chk CHECK (
    status IN ('running_parallel', 'completed_parallel', 'downgraded_s1_completed', 'aborted_revoked')
  ),
  CONSTRAINT s2_dual_slot_runs_downgrade_chk CHECK (
    downgraded_to_s1 = false OR downgrade_reason IS NOT NULL
  )
);
CREATE INDEX IF NOT EXISTS s2_dual_slot_runs_tenant_graph_idx
  ON s2_dual_slot_runs (tenant_id, work_graph_id);

-- 9. missed_run_checkpoints (D4a: US-160)
CREATE TABLE IF NOT EXISTS missed_run_checkpoints (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL,
  original_run_id TEXT NOT NULL,
  timezone TEXT NOT NULL,
  scheduled_local_wall_clock TEXT NOT NULL,
  dst_transition_kind TEXT NOT NULL DEFAULT 'none',
  utc_execution_timestamp TIMESTAMPTZ,
  single_run_only BOOLEAN NOT NULL DEFAULT true,
  execution_count INTEGER NOT NULL DEFAULT 0,
  unknown_state_check_mode TEXT NOT NULL DEFAULT 'original_run_id_only',
  recovery_outcome TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT missed_run_checkpoints_single_run_chk CHECK (
    single_run_only = true
    AND unknown_state_check_mode = 'original_run_id_only'
    AND execution_count BETWEEN 0 AND 1
  ),
  CONSTRAINT missed_run_checkpoints_dst_gap_chk CHECK (
    dst_transition_kind IN ('none', 'spring_forward_gap', 'fall_back_repeat')
    AND (dst_transition_kind <> 'spring_forward_gap' OR (utc_execution_timestamp IS NULL AND execution_count = 0))
  ),
  CONSTRAINT missed_run_checkpoints_outcome_chk CHECK (
    recovery_outcome IN ('executed_once', 'skipped_dst_gap_empty_utc', 'deduped_fall_back_once', 'checked_original_id_pending')
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS missed_run_checkpoints_tenant_orig_run_uidx
  ON missed_run_checkpoints (tenant_id, original_run_id);
CREATE INDEX IF NOT EXISTS missed_run_checkpoints_tenant_job_idx
  ON missed_run_checkpoints (tenant_id, job_id);
