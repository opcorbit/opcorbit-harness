-- OpcOrbit Plane 1 Isolated PostgreSQL 18 Migration
-- Scope: Persistent Bot Fleet, Async Run/Task/Dispatch Orchestration, Cross-Bot Mailbox,
--        Needs-You Decision Cards, and Cross-Session Full-Text Search Index.
-- Isolation Invariant (R4-01):
--   All tables live strictly inside schema `plane1` with zero foreign keys into
--   Plane 2 commercial (`public`) tables. Idempotent for clean bootstrap & recovery.

BEGIN;

CREATE SCHEMA IF NOT EXISTS plane1;

-- ============================================================================
-- 1. Persistent Bot Fleet Registry (`plane1.bots`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS plane1.bots (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  home_dir_rel TEXT NOT NULL,
  default_agent TEXT NOT NULL,
  default_model TEXT NOT NULL,
  default_effort TEXT NOT NULL DEFAULT 'high',
  soul_sha256 TEXT NOT NULL,
  memory_sha256 TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plane1_bots_slug_chk
    CHECK (slug ~ '^[a-z][a-z0-9_-]{1,63}$'),
  CONSTRAINT plane1_bots_home_dir_rel_safe_chk
    CHECK (
      home_dir_rel <> ''
      AND home_dir_rel NOT LIKE '/%'
      AND home_dir_rel NOT LIKE '%..%'
      AND home_dir_rel NOT LIKE '%\\%'
    ),
  CONSTRAINT plane1_bots_default_effort_chk
    CHECK (default_effort IN ('low', 'medium', 'high', 'xhigh')),
  CONSTRAINT plane1_bots_soul_sha256_chk
    CHECK (soul_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT plane1_bots_memory_sha256_chk
    CHECK (memory_sha256 ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS plane1_bots_updated_at_idx
  ON plane1.bots (updated_at DESC);

-- ============================================================================
-- 2. Async Orchestration Runs (`plane1.orchestration_runs`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS plane1.orchestration_runs (
  id TEXT PRIMARY KEY,
  root_bot_id TEXT NOT NULL REFERENCES plane1.bots(id) ON DELETE RESTRICT,
  repo_slug TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  policy_epoch BIGINT NOT NULL DEFAULT 1,
  blind_review_required BOOLEAN NOT NULL DEFAULT FALSE,
  dossier_sha8 TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT plane1_orch_runs_status_chk
    CHECK (status IN ('queued', 'running', 'waiting_review', 'completed', 'failed', 'cancelled')),
  CONSTRAINT plane1_orch_runs_policy_epoch_chk
    CHECK (policy_epoch >= 1),
  CONSTRAINT plane1_orch_runs_dossier_sha8_chk
    CHECK (dossier_sha8 IS NULL OR dossier_sha8 ~ '^[0-9a-f]{8}$'),
  CONSTRAINT plane1_orch_runs_terminal_chk
    CHECK (
      (status IN ('completed', 'failed', 'cancelled') AND completed_at IS NOT NULL)
      OR (status IN ('queued', 'running', 'waiting_review') AND completed_at IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS plane1_orch_runs_bot_status_idx
  ON plane1.orchestration_runs (root_bot_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS plane1_orch_runs_repo_idx
  ON plane1.orchestration_runs (repo_slug, created_at DESC);

-- ============================================================================
-- 3. Orchestration Tasks with DAG & Blind-Review Dossier Lock (`plane1.orchestration_tasks`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS plane1.orchestration_tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES plane1.orchestration_runs(id) ON DELETE CASCADE,
  parent_task_id TEXT REFERENCES plane1.orchestration_tasks(id) ON DELETE RESTRICT,
  assigned_bot_id TEXT REFERENCES plane1.bots(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  task_kind TEXT NOT NULL DEFAULT 'execution',
  depends_on_task_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending',
  expected_dossier_sha8 TEXT,
  received_dossier_sha8 TEXT,
  dossier_match_status TEXT NOT NULL DEFAULT 'not_applicable',
  result_summary TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  terminal_at TIMESTAMPTZ,
  CONSTRAINT plane1_orch_tasks_no_self_parent_chk
    CHECK (parent_task_id IS NULL OR parent_task_id <> id),
  CONSTRAINT plane1_orch_tasks_kind_chk
    CHECK (task_kind IN ('execution', 'blind_review', 'verification', 'synthesis')),
  CONSTRAINT plane1_orch_tasks_depends_array_chk
    CHECK (jsonb_typeof(depends_on_task_ids) = 'array'),
  CONSTRAINT plane1_orch_tasks_status_chk
    CHECK (status IN ('pending', 'ready', 'running', 'blocked', 'blind_review_rejected', 'succeeded', 'failed', 'cancelled')),
  CONSTRAINT plane1_orch_tasks_expected_sha8_chk
    CHECK (expected_dossier_sha8 IS NULL OR expected_dossier_sha8 ~ '^[0-9a-f]{8}$'),
  CONSTRAINT plane1_orch_tasks_received_sha8_chk
    CHECK (received_dossier_sha8 IS NULL OR received_dossier_sha8 ~ '^[0-9a-f]{8}$'),
  CONSTRAINT plane1_orch_tasks_dossier_match_chk
    CHECK (dossier_match_status IN ('not_applicable', 'pending', 'matched', 'mismatch_rejected')),
  CONSTRAINT plane1_orch_tasks_terminal_chk
    CHECK (
      (status IN ('blind_review_rejected', 'succeeded', 'failed', 'cancelled') AND terminal_at IS NOT NULL)
      OR (status IN ('pending', 'ready', 'running', 'blocked') AND terminal_at IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS plane1_orch_tasks_run_status_idx
  ON plane1.orchestration_tasks (run_id, status);
CREATE INDEX IF NOT EXISTS plane1_orch_tasks_parent_idx
  ON plane1.orchestration_tasks (parent_task_id)
  WHERE parent_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS plane1_orch_tasks_bot_idx
  ON plane1.orchestration_tasks (assigned_bot_id, status);

-- ============================================================================
-- 4. Worker Dispatches (`plane1.orchestration_dispatches`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS plane1.orchestration_dispatches (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES plane1.orchestration_runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES plane1.orchestration_tasks(id) ON DELETE CASCADE,
  worker_bot_id TEXT NOT NULL REFERENCES plane1.bots(id) ON DELETE RESTRICT,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'dispatched',
  expected_dossier_sha8 TEXT,
  receipt_dossier_sha8 TEXT,
  worker_done_payload JSONB,
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at TIMESTAMPTZ,
  CONSTRAINT plane1_orch_dispatches_attempt_chk
    CHECK (attempt_no >= 1),
  CONSTRAINT plane1_orch_dispatches_status_chk
    CHECK (status IN ('dispatched', 'running', 'worker_done_succeeded', 'worker_done_failed', 'blind_review_mismatch', 'timed_out', 'cancelled')),
  CONSTRAINT plane1_orch_dispatches_expected_sha8_chk
    CHECK (expected_dossier_sha8 IS NULL OR expected_dossier_sha8 ~ '^[0-9a-f]{8}$'),
  CONSTRAINT plane1_orch_dispatches_receipt_sha8_chk
    CHECK (receipt_dossier_sha8 IS NULL OR receipt_dossier_sha8 ~ '^[0-9a-f]{8}$'),
  CONSTRAINT plane1_orch_dispatches_terminal_chk
    CHECK (
      (status IN ('worker_done_succeeded', 'worker_done_failed', 'blind_review_mismatch', 'timed_out', 'cancelled') AND settled_at IS NOT NULL)
      OR (status IN ('dispatched', 'running') AND settled_at IS NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS plane1_orch_dispatches_task_attempt_uidx
  ON plane1.orchestration_dispatches (task_id, attempt_no);
CREATE INDEX IF NOT EXISTS plane1_orch_dispatches_run_worker_idx
  ON plane1.orchestration_dispatches (run_id, worker_bot_id, status);

-- ============================================================================
-- 5. Cross-Bot Mailbox (`plane1.bot_mailbox`)
--    Invariant: status_note NEVER wakes recipient; handoff/question ALWAYS wake;
--               idempotent deduplication via UNIQUE(request_id).
-- ============================================================================
CREATE TABLE IF NOT EXISTS plane1.bot_mailbox (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  run_id TEXT REFERENCES plane1.orchestration_runs(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES plane1.orchestration_tasks(id) ON DELETE SET NULL,
  from_bot_id TEXT NOT NULL REFERENCES plane1.bots(id) ON DELETE RESTRICT,
  to_bot_id TEXT NOT NULL REFERENCES plane1.bots(id) ON DELETE RESTRICT,
  message_type TEXT NOT NULL,
  in_reply_to_id TEXT REFERENCES plane1.bot_mailbox(id) ON DELETE RESTRICT,
  should_wake_recipient BOOLEAN NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  delivered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at TIMESTAMPTZ,
  woken_at TIMESTAMPTZ,
  CONSTRAINT plane1_bot_mailbox_type_chk
    CHECK (message_type IN ('handoff', 'question', 'reply', 'status_note')),
  CONSTRAINT plane1_bot_mailbox_wake_policy_chk
    CHECK (
      (message_type = 'status_note' AND should_wake_recipient = FALSE)
      OR (message_type IN ('handoff', 'question') AND should_wake_recipient = TRUE)
      OR (message_type = 'reply')
    ),
  CONSTRAINT plane1_bot_mailbox_reply_ref_chk
    CHECK (message_type <> 'reply' OR in_reply_to_id IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS plane1_bot_mailbox_request_id_uidx
  ON plane1.bot_mailbox (request_id);
CREATE INDEX IF NOT EXISTS plane1_bot_mailbox_recipient_idx
  ON plane1.bot_mailbox (to_bot_id, delivered_at DESC);
CREATE INDEX IF NOT EXISTS plane1_bot_mailbox_run_idx
  ON plane1.bot_mailbox (run_id, delivered_at DESC)
  WHERE run_id IS NOT NULL;

-- ============================================================================
-- 6. Unified `Needs you` Decision Cards (`plane1.decision_cards`)
--    Invariant: Strict 5-state machine (`read | pending_verify | approved_persisted | rejected | revoked`),
--               optimistic locking via `version`, `policy_epoch` binding, `server_receipt_id`,
--               and irreversible double-confirmation audit trail.
-- ============================================================================
CREATE TABLE IF NOT EXISTS plane1.decision_cards (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES plane1.orchestration_runs(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES plane1.orchestration_tasks(id) ON DELETE SET NULL,
  bot_id TEXT NOT NULL REFERENCES plane1.bots(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  risk_level TEXT NOT NULL DEFAULT 'standard',
  requires_double_confirm BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'pending_verify',
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ,
  read_by TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  policy_epoch BIGINT NOT NULL DEFAULT 1,
  control_epoch BIGINT NOT NULL DEFAULT 1,
  server_receipt_id TEXT,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  first_confirm_token_sha256 TEXT,
  first_confirmed_at TIMESTAMPTZ,
  second_confirm_phrase TEXT,
  second_confirmed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  audit_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plane1_decision_cards_risk_chk
    CHECK (risk_level IN ('standard', 'high_irreversible')),
  CONSTRAINT plane1_decision_cards_status_chk
    CHECK (status IN ('read', 'pending_verify', 'approved_persisted', 'rejected', 'revoked')),
  CONSTRAINT plane1_decision_cards_version_chk
    CHECK (version >= 1),
  CONSTRAINT plane1_decision_cards_epoch_chk
    CHECK (policy_epoch >= 1 AND control_epoch >= 1),
  CONSTRAINT plane1_decision_cards_approved_receipt_chk
    CHECK (
      status <> 'approved_persisted'
      OR (server_receipt_id IS NOT NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL)
    ),
  CONSTRAINT plane1_decision_cards_rejected_audit_chk
    CHECK (
      status <> 'rejected'
      OR (server_receipt_id IS NOT NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL)
    ),
  CONSTRAINT plane1_decision_cards_double_confirm_chk
    CHECK (
      NOT (requires_double_confirm = TRUE AND status = 'approved_persisted')
      OR (
        first_confirm_token_sha256 IS NOT NULL
        AND first_confirmed_at IS NOT NULL
        AND second_confirm_phrase IS NOT NULL
        AND second_confirmed_at IS NOT NULL
        AND second_confirmed_at >= first_confirmed_at
      )
    ),
  CONSTRAINT plane1_decision_cards_revoked_chk
    CHECK (status <> 'revoked' OR revoked_at IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS plane1_decision_cards_receipt_uidx
  ON plane1.decision_cards (server_receipt_id)
  WHERE server_receipt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS plane1_decision_cards_status_epoch_idx
  ON plane1.decision_cards (status, policy_epoch, updated_at DESC);
CREATE INDEX IF NOT EXISTS plane1_decision_cards_bot_idx
  ON plane1.decision_cards (bot_id, status, created_at DESC);

-- ============================================================================
-- 7. Cross-Session Messages & Full-Text GIN Search Index (`plane1.session_messages`)
--    Uses `to_tsvector('simple', ...)` for mixed CJK + English keyword retrieval
--    alongside Bot / Repo / Time filtering and tool/screenshot/revocation traces.
-- ============================================================================
CREATE TABLE IF NOT EXISTS plane1.session_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT REFERENCES plane1.orchestration_runs(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES plane1.orchestration_tasks(id) ON DELETE SET NULL,
  bot_id TEXT NOT NULL REFERENCES plane1.bots(id) ON DELETE RESTRICT,
  repo_slug TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_trace JSONB NOT NULL DEFAULT '[]'::jsonb,
  screenshot_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  revocation_events JSONB NOT NULL DEFAULT '[]'::jsonb,
  policy_epoch BIGINT NOT NULL DEFAULT 1,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  search_vector TSVECTOR GENERATED ALWAYS AS (
    to_tsvector(
      'simple',
      COALESCE(content, '') || ' ' || COALESCE(repo_slug, '') || ' ' || COALESCE(bot_id, '')
    )
  ) STORED,
  CONSTRAINT plane1_session_messages_role_chk
    CHECK (role IN ('user', 'assistant', 'tool', 'system', 'revocation')),
  CONSTRAINT plane1_session_messages_json_arrays_chk
    CHECK (
      jsonb_typeof(tool_trace) = 'array'
      AND jsonb_typeof(screenshot_refs) = 'array'
      AND jsonb_typeof(revocation_events) = 'array'
    ),
  CONSTRAINT plane1_session_messages_policy_epoch_chk
    CHECK (policy_epoch >= 1)
);

CREATE INDEX IF NOT EXISTS plane1_session_messages_search_gin_idx
  ON plane1.session_messages USING GIN (search_vector);
CREATE INDEX IF NOT EXISTS plane1_session_messages_bot_time_idx
  ON plane1.session_messages (bot_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS plane1_session_messages_repo_time_idx
  ON plane1.session_messages (repo_slug, occurred_at DESC);
CREATE INDEX IF NOT EXISTS plane1_session_messages_session_time_idx
  ON plane1.session_messages (session_id, occurred_at ASC);
CREATE INDEX IF NOT EXISTS plane1_session_messages_occurred_idx
  ON plane1.session_messages (occurred_at DESC);

COMMIT;
