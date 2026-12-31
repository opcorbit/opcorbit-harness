-- Copyright 2026 OpcOrbit Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- Gate 1 Role I Migration: 0006_wb30_base.sql
-- Authoritative WB30 33-table baseline promoted from packages/plane1-cockpit-runtime/src/wb30/migrations.sql.
-- GUARANTEES: Strictly additive & idempotent PostgreSQL 18 DDL (CREATE TABLE IF NOT EXISTS / CREATE [UNIQUE] INDEX IF NOT EXISTS only).
-- ZERO DROP, ZERO ALTER, ZERO TRUNCATE, ZERO mutations to db/migrations/0000..0005.

BEGIN;
-- Copyright 2026 OpcOrbit Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- OOH-WB1230-BE-IB Combined Append-Only PostgreSQL 18 Migrations.
-- Synthesized strictly from core + directory + thread + evidence + home + role + access + model + knowledge schemas.
-- GUARANTEES: Strictly additive DDL (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS).
-- ZERO DROP, ZERO ALTER, ZERO TRUNCATE, ZERO mutations to existing legacy tables.

-- ===========================================================================
-- Section: I0 Core (wb30_operations, wb30_audit, wb30_outbox)
-- Source: packages/plane1-cockpit-runtime/src/wb30/core/schema.sql
-- ===========================================================================

-- Copyright 2026 OpcOrbit Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- OOH-WB1230-BE-I0 Append-Only PostgreSQL 18 Core Schema Proposal.
-- Strictly additive DDL (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only).
-- Audit records store sanitized metadata only (zero credentials or private chat bodies).

CREATE TABLE IF NOT EXISTS wb30_operations (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  action TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  state TEXT NOT NULL CHECK (state IN ('pending', 'committed', 'rejected')),
  resource_id TEXT,
  revision TEXT,
  receipt_json JSONB,
  response_json JSONB,
  http_status INTEGER NOT NULL,
  error_code TEXT,
  error_message TEXT,
  retryable BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_operations_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_operations_tenant_actor_op_uniq UNIQUE (tenant_id, actor_id, operation_id)
);

CREATE INDEX IF NOT EXISTS wb30_operations_tenant_state_idx
  ON wb30_operations (tenant_id, state, updated_at DESC);

CREATE INDEX IF NOT EXISTS wb30_operations_resource_idx
  ON wb30_operations (tenant_id, resource_id)
  WHERE resource_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS wb30_audit (
  audit_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('owner', 'member', 'reviewer', 'readonly')),
  deployment_id TEXT NOT NULL,
  boot_generation INTEGER NOT NULL,
  policy_epoch INTEGER NOT NULL,
  control_epoch INTEGER NOT NULL,
  operation_id TEXT NOT NULL,
  action TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  resource_id TEXT,
  revision TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('committed', 'rejected', 'denied')),
  error_code TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_audit_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS wb30_audit_tenant_created_idx
  ON wb30_audit (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS wb30_audit_operation_idx
  ON wb30_audit (tenant_id, operation_id);

CREATE TABLE IF NOT EXISTS wb30_outbox (
  event_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  event_type TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  resource_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_outbox_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_outbox_operation_seq_uniq UNIQUE (operation_id, seq)
);

CREATE INDEX IF NOT EXISTS wb30_outbox_tenant_created_idx
  ON wb30_outbox (tenant_id, created_at ASC);

CREATE INDEX IF NOT EXISTS wb30_outbox_dedupe_idx
  ON wb30_outbox (tenant_id, dedupe_key);

-- ===========================================================================
-- Section: Wave A4 Directory (wb30_bots, wb30_bot_templates, wb30_bot_previews)
-- Source: packages/plane1-cockpit-runtime/src/wb30/directory/schema.sql
-- ===========================================================================

-- Copyright 2026 OpcOrbit Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- OOH-WB1230-BE-A4 Append-Only PostgreSQL 18 Directory Schema Proposal.
-- Strictly additive DDL (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only).
-- Never stores raw provider credentials or private chat bodies.

CREATE TABLE IF NOT EXISTS wb30_bots (
  bot_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  owner_actor_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  allowed_spaces_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  name TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  responsibility TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  output_format TEXT NOT NULL DEFAULT '',
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('active', 'draft', 'paused', 'deactivated', 'unknown')),
  runtime TEXT NOT NULL CHECK (runtime IN ('idle', 'running', 'waiting_human', 'offline', 'error', 'blocked', 'unknown')),
  bot_version INTEGER NOT NULL DEFAULT 1 CHECK (bot_version >= 1),
  bot_revision TEXT NOT NULL,
  permission_revision TEXT NOT NULL,
  model_revision TEXT NOT NULL,
  knowledge_revision TEXT NOT NULL,
  policy_epoch INTEGER NOT NULL CHECK (policy_epoch >= 0),
  default_model_id TEXT NOT NULL,
  source_mode TEXT NOT NULL CHECK (source_mode IN ('description', 'template', 'blank', 'copy', 'seeded')),
  source_template_id TEXT,
  source_template_revision TEXT,
  source_preview_id TEXT,
  copied_from_bot_id TEXT,
  active_delegation_count INTEGER NOT NULL DEFAULT 0 CHECK (active_delegation_count >= 0),
  paused_reason TEXT,
  reauthorized_at TIMESTAMPTZ,
  created_by_actor_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, bot_id),
  CONSTRAINT wb30_bots_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS wb30_bots_personal_name_uniq
  ON wb30_bots (tenant_id, owner_actor_id, canonical_name)
  WHERE space_kind = 'personal';

CREATE UNIQUE INDEX IF NOT EXISTS wb30_bots_project_name_uniq
  ON wb30_bots (tenant_id, space_project_id, canonical_name)
  WHERE space_kind = 'project';

CREATE INDEX IF NOT EXISTS wb30_bots_tenant_space_updated_idx
  ON wb30_bots (tenant_id, space_kind, space_project_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS wb30_bots_tenant_owner_updated_idx
  ON wb30_bots (tenant_id, owner_actor_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS wb30_bots_tenant_lifecycle_runtime_idx
  ON wb30_bots (tenant_id, lifecycle, runtime);

CREATE TABLE IF NOT EXISTS wb30_bot_templates (
  template_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  template_revision TEXT NOT NULL,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  output_format TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, template_id)
);

CREATE INDEX IF NOT EXISTS wb30_bot_templates_tenant_updated_idx
  ON wb30_bot_templates (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS wb30_bot_previews (
  preview_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('description', 'template', 'blank')),
  template_id TEXT,
  template_revision TEXT,
  config_json JSONB NOT NULL,
  config_generation_requested BOOLEAN NOT NULL DEFAULT FALSE,
  config_generation_request_id TEXT,
  consumed_by_bot_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, preview_id),
  CONSTRAINT wb30_bot_previews_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_bot_previews_tenant_actor_op_uniq UNIQUE (tenant_id, actor_id, operation_id)
);

CREATE INDEX IF NOT EXISTS wb30_bot_previews_tenant_actor_created_idx
  ON wb30_bot_previews (tenant_id, actor_id, created_at DESC);

CREATE INDEX IF NOT EXISTS wb30_bot_previews_config_gen_req_idx
  ON wb30_bot_previews (tenant_id, config_generation_request_id)
  WHERE config_generation_request_id IS NOT NULL;

-- ===========================================================================
-- Section: Wave A1 Thread (wb30_conversations, wb30_messages, wb30_runs, wb30_branches)
-- Source: packages/plane1-cockpit-runtime/src/wb30/thread/schema.sql
-- ===========================================================================

-- Copyright 2026 OpcOrbit Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- OOH-WB1230-BE-A1 (THREAD) Append-Only PostgreSQL 18 Schema Proposal.
-- Strictly additive DDL (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only).
-- Never mutates core tables or legacy tables; enforces explicit personal vs project space
-- separation and unique per-requestId run/usage ledger accounting.

CREATE TABLE IF NOT EXISTS wb30_conversations (
  conversation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_actor_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  bot_id TEXT NOT NULL,
  bot_revision TEXT NOT NULL,
  model_revision TEXT NOT NULL,
  revision TEXT NOT NULL,
  version_seq INTEGER NOT NULL CHECK (version_seq >= 1),
  title TEXT NOT NULL,
  parent_conversation_id TEXT REFERENCES wb30_conversations (conversation_id),
  created_operation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_conversations_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_conversations_tenant_op_uniq UNIQUE (tenant_id, owner_actor_id, created_operation_id)
);

CREATE INDEX IF NOT EXISTS wb30_conversations_tenant_space_updated_idx
  ON wb30_conversations (tenant_id, space_kind, space_project_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS wb30_conversations_tenant_bot_updated_idx
  ON wb30_conversations (tenant_id, bot_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS wb30_messages (
  message_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES wb30_conversations (conversation_id),
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  bot_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  author_id TEXT NOT NULL,
  text_body TEXT NOT NULL,
  request_id TEXT,
  run_id TEXT,
  source_link_key TEXT,
  source_message_id TEXT,
  attachment_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  context_revision TEXT,
  quote_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_messages_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_messages_conv_seq_uniq UNIQUE (conversation_id, seq)
);

CREATE INDEX IF NOT EXISTS wb30_messages_tenant_conv_seq_idx
  ON wb30_messages (tenant_id, conversation_id, seq ASC);

CREATE INDEX IF NOT EXISTS wb30_messages_tenant_run_idx
  ON wb30_messages (tenant_id, run_id)
  WHERE run_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS wb30_runs (
  run_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_actor_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES wb30_conversations (conversation_id),
  message_id TEXT NOT NULL REFERENCES wb30_messages (message_id),
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  bot_id TEXT NOT NULL,
  bot_revision TEXT NOT NULL,
  model_revision TEXT NOT NULL,
  revision TEXT NOT NULL,
  version_seq INTEGER NOT NULL CHECK (version_seq >= 1),
  state TEXT NOT NULL CHECK (
    state IN (
      'queued',
      'running',
      'waiting_input',
      'stopping',
      'stopped',
      'stop_failed',
      'completed',
      'failed'
    )
  ),
  configured_model_id TEXT NOT NULL,
  actual_execution_channel TEXT NOT NULL CHECK (
    actual_execution_channel IN (
      'offline-stub',
      'byok',
      'n1x_vllm',
      'byos_internal_self_use'
    )
  ),
  actual_model_version TEXT NOT NULL,
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  stop_receipt_id TEXT,
  stop_operation_id TEXT,
  failure_reason TEXT,
  usage_state TEXT NOT NULL CHECK (usage_state IN ('pending', 'unavailable', 'confirmed')),
  usage_receipt_id TEXT,
  usage_reason TEXT,
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
  cost_cents INTEGER CHECK (cost_cents IS NULL OR cost_cents >= 0),
  currency TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_runs_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_runs_tenant_request_uniq UNIQUE (tenant_id, request_id)
);

CREATE INDEX IF NOT EXISTS wb30_runs_tenant_conv_started_idx
  ON wb30_runs (tenant_id, conversation_id, started_at DESC);

CREATE INDEX IF NOT EXISTS wb30_runs_tenant_bot_started_idx
  ON wb30_runs (tenant_id, bot_id, started_at DESC);

CREATE TABLE IF NOT EXISTS wb30_branches (
  branch_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_actor_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES wb30_conversations (conversation_id),
  parent_conversation_id TEXT NOT NULL REFERENCES wb30_conversations (conversation_id),
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  bot_id TEXT NOT NULL,
  label TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  source_version TEXT NOT NULL,
  selected_message_ids_json JSONB NOT NULL,
  created_operation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_branches_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_branches_tenant_conv_uniq UNIQUE (tenant_id, conversation_id)
);

CREATE INDEX IF NOT EXISTS wb30_branches_tenant_parent_created_idx
  ON wb30_branches (tenant_id, parent_conversation_id, created_at ASC);

-- ===========================================================================
-- Section: Wave A3 Evidence (wb30_attachments, wb30_evidence, wb30_contexts, wb30_bookmarks, wb30_artifacts, wb30_plans, wb30_plan_tasks)
-- Source: packages/plane1-cockpit-runtime/src/wb30/evidence/schema.sql
-- ===========================================================================

-- Copyright 2026 OpcOrbit Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- OOH-WB1230-BE-A3 Append-Only PostgreSQL 18 Evidence Schema Proposal.
-- Strictly additive DDL (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only).
-- Covers attachments, F3-separated evidence citations, staged next-turn contexts,
-- strictly private personal bookmarks, project artifacts, plans, and per-task outcomes.

CREATE TABLE IF NOT EXISTS wb30_attachments (
  attachment_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  conversation_id TEXT,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
  file_revision TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ready', 'processing', 'failed', 'unavailable')),
  available_selections_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  sheets_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_attachments_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS wb30_attachments_tenant_conv_idx
  ON wb30_attachments (tenant_id, conversation_id, created_at DESC)
  WHERE conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS wb30_attachments_tenant_space_idx
  ON wb30_attachments (tenant_id, space_kind, space_project_id);

CREATE TABLE IF NOT EXISTS wb30_evidence (
  evidence_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  bot_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  target_message_id TEXT NOT NULL,
  target_revision TEXT NOT NULL,
  source_link_key TEXT,
  source_message_id TEXT,
  reply_message_id TEXT,
  facts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  judgments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  gaps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  citations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  answer_complete BOOLEAN NOT NULL DEFAULT FALSE,
  owner_actor_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_evidence_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_evidence_explicit_target_uniq UNIQUE (
    tenant_id,
    bot_id,
    conversation_id,
    target_message_id,
    target_revision
  )
);

CREATE INDEX IF NOT EXISTS wb30_evidence_tenant_target_idx
  ON wb30_evidence (tenant_id, conversation_id, target_message_id);

CREATE TABLE IF NOT EXISTS wb30_contexts (
  context_revision TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  bot_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  selections_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  knowledge_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  no_transfer BOOLEAN NOT NULL DEFAULT FALSE,
  operation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_contexts_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_contexts_notransfer_chk CHECK (
    (no_transfer = FALSE) OR (jsonb_array_length(selections_json) = 0)
  )
);

CREATE INDEX IF NOT EXISTS wb30_contexts_tenant_conv_idx
  ON wb30_contexts (tenant_id, conversation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS wb30_bookmarks (
  bookmark_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  source_space_kind TEXT NOT NULL CHECK (source_space_kind IN ('personal', 'project')),
  source_space_project_id TEXT,
  source_bot_id TEXT NOT NULL,
  source_conversation_id TEXT NOT NULL,
  target_message_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  source_link_key TEXT,
  visibility TEXT NOT NULL CHECK (visibility = 'private_personal'),
  note TEXT,
  operation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_bookmarks_source_space_chk CHECK (
    (source_space_kind = 'personal' AND source_space_project_id IS NULL) OR
    (source_space_kind = 'project' AND source_space_project_id IS NOT NULL AND length(trim(source_space_project_id)) > 0)
  ),
  CONSTRAINT wb30_bookmarks_actor_target_uniq UNIQUE (
    tenant_id,
    actor_id,
    source_conversation_id,
    target_message_id,
    source_revision
  )
);

CREATE INDEX IF NOT EXISTS wb30_bookmarks_tenant_actor_idx
  ON wb30_bookmarks (tenant_id, actor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS wb30_artifacts (
  artifact_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_space_kind TEXT NOT NULL CHECK (source_space_kind IN ('personal', 'project')),
  source_space_project_id TEXT,
  source_bot_id TEXT NOT NULL,
  source_conversation_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  source_version TEXT NOT NULL,
  target_project_id TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('project_members', 'project_admins', 'private_personal')),
  selected_excerpt TEXT NOT NULL,
  created_by TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, artifact_id, revision),
  CONSTRAINT wb30_artifacts_source_space_chk CHECK (
    (source_space_kind = 'personal' AND source_space_project_id IS NULL) OR
    (source_space_kind = 'project' AND source_space_project_id IS NOT NULL AND length(trim(source_space_project_id)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS wb30_artifacts_tenant_project_idx
  ON wb30_artifacts (tenant_id, target_project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS wb30_plans (
  plan_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  plan_revision TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_revision TEXT NOT NULL,
  source_space_kind TEXT NOT NULL CHECK (source_space_kind IN ('personal', 'project')),
  source_space_project_id TEXT,
  source_bot_id TEXT NOT NULL,
  source_conversation_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  initial_project_id TEXT,
  target_project_id TEXT,
  tasks_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  initially_selected_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  carry_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_plans_source_space_chk CHECK (
    (source_space_kind = 'personal' AND source_space_project_id IS NULL) OR
    (source_space_kind = 'project' AND source_space_project_id IS NOT NULL AND length(trim(source_space_project_id)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS wb30_plans_tenant_artifact_idx
  ON wb30_plans (tenant_id, artifact_id, artifact_revision);

CREATE TABLE IF NOT EXISTS wb30_plan_tasks (
  tenant_id TEXT NOT NULL,
  plan_id TEXT NOT NULL REFERENCES wb30_plans (plan_id),
  task_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  target_project_id TEXT,
  title TEXT NOT NULL,
  owner_id TEXT,
  due_date DATE,
  scope TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('created', 'failed', 'draft')),
  work_item_id TEXT,
  receipt_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  reason TEXT,
  last_operation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, plan_id, task_id),
  CONSTRAINT wb30_plan_tasks_idem_uniq UNIQUE (tenant_id, plan_id, idempotency_key),
  CONSTRAINT wb30_plan_tasks_created_chk CHECK (
    (status <> 'created') OR (work_item_id IS NOT NULL AND receipt_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS wb30_plan_tasks_work_item_uniq
  ON wb30_plan_tasks (tenant_id, work_item_id)
  WHERE work_item_id IS NOT NULL;

-- ===========================================================================
-- Section: Wave A2 Home (wb30_tasks, wb30_decision_deferrals, wb30_decision_sources, wb30_brief_snapshots)
-- Source: packages/plane1-cockpit-runtime/src/wb30/home/schema.sql
-- ===========================================================================

-- Copyright 2026 OpcOrbit Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- OOH-WB1230-BE-A2 (HOME) Append-Only PostgreSQL 18 Schema Proposal.
-- Strictly additive DDL (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only).
-- Zero destructive statements; zero alteration of existing core or Plane 1 tables.

CREATE TABLE IF NOT EXISTS wb30_tasks (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  owner_actor_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  due_day TEXT CHECK (due_day IS NULL OR due_day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  due_time TEXT,
  done BOOLEAN NOT NULL DEFAULT FALSE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  revision TEXT NOT NULL CHECK (length(trim(revision)) > 0),
  source_ref_json JSONB,
  last_operation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, task_id),
  CONSTRAINT wb30_tasks_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS wb30_tasks_tenant_due_idx
  ON wb30_tasks (tenant_id, due_day, done)
  WHERE due_day IS NOT NULL;

CREATE INDEX IF NOT EXISTS wb30_tasks_tenant_space_idx
  ON wb30_tasks (tenant_id, space_kind, space_project_id, owner_actor_id);

CREATE TABLE IF NOT EXISTS wb30_decision_deferrals (
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  decision_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  decision_version INTEGER NOT NULL CHECK (decision_version >= 1),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  revision TEXT NOT NULL CHECK (length(trim(revision)) > 0),
  deferred BOOLEAN NOT NULL DEFAULT FALSE,
  deferred_until TIMESTAMPTZ,
  cleared_by_resolution_at TIMESTAMPTZ,
  last_operation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, actor_id, decision_id),
  CONSTRAINT wb30_decision_deferrals_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_decision_deferrals_until_chk CHECK (
    deferred = TRUE OR deferred_until IS NULL
  )
);

CREATE INDEX IF NOT EXISTS wb30_decision_deferrals_decision_idx
  ON wb30_decision_deferrals (tenant_id, decision_id)
  WHERE deferred = TRUE;

CREATE INDEX IF NOT EXISTS wb30_decision_deferrals_actor_active_idx
  ON wb30_decision_deferrals (tenant_id, actor_id, deferred, updated_at DESC);

CREATE TABLE IF NOT EXISTS wb30_decision_sources (
  tenant_id TEXT NOT NULL,
  decision_id TEXT NOT NULL,
  decision_version INTEGER NOT NULL CHECK (decision_version >= 1),
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  bot_id TEXT NOT NULL CHECK (length(trim(bot_id)) > 0),
  conversation_id TEXT NOT NULL CHECK (length(trim(conversation_id)) > 0),
  message_id TEXT NOT NULL CHECK (length(trim(message_id)) > 0),
  message_revision TEXT NOT NULL CHECK (length(trim(message_revision)) > 0),
  author_id TEXT NOT NULL CHECK (length(trim(author_id)) > 0),
  message_created_at TIMESTAMPTZ NOT NULL,
  message_text TEXT NOT NULL CHECK (length(trim(message_text)) > 0),
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  verified_at TIMESTAMPTZ,
  verification_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, decision_id, decision_version),
  CONSTRAINT wb30_decision_sources_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_decision_sources_verified_chk CHECK (
    verified = FALSE OR verified_at IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS wb30_decision_sources_ref_idx
  ON wb30_decision_sources (tenant_id, bot_id, conversation_id, message_id);

CREATE TABLE IF NOT EXISTS wb30_brief_snapshots (
  tenant_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  revision TEXT NOT NULL CHECK (length(trim(revision)) > 0),
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  owner_actor_id TEXT NOT NULL,
  day TEXT NOT NULL CHECK (day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  tz TEXT NOT NULL CHECK (length(trim(tz)) > 0),
  title TEXT,
  author_id TEXT NOT NULL CHECK (length(trim(author_id)) > 0),
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, report_id, revision),
  CONSTRAINT wb30_brief_snapshots_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS wb30_brief_snapshots_lookup_idx
  ON wb30_brief_snapshots (tenant_id, day, owner_actor_id, updated_at DESC);

-- ===========================================================================
-- Section: Wave B1 Role (wb30_bot_roles, wb30_bot_role_revisions, wb30_bot_trials)
-- Source: packages/plane1-cockpit-runtime/src/wb30/role/schema.sql
-- ===========================================================================

-- Copyright 2026 OpcOrbit Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- OOH-WB1230-BE-B1 Append-Only PostgreSQL 18 Role Partition Schema Proposal.
-- Strictly additive DDL (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only).
-- Owns ONLY the botRevision / role partition (`wb30_bot_roles`, `wb30_bot_role_revisions`)
-- and isolated profile-trial-only records (`wb30_bot_trials`).
-- Never modifies access, model, knowledge, or formal conversation tables, and never
-- stores raw credentials or formal chat bodies.

CREATE TABLE IF NOT EXISTS wb30_bot_roles (
  bot_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  owner_actor_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  allowed_spaces_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  manager_actor_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  bot_version INTEGER NOT NULL DEFAULT 1 CHECK (bot_version >= 1),
  bot_revision TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  description TEXT NOT NULL DEFAULT '',
  instruction TEXT NOT NULL CHECK (length(trim(instruction)) > 0),
  role_label TEXT NOT NULL CHECK (length(trim(role_label)) > 0),
  trial_available BOOLEAN NOT NULL DEFAULT TRUE,
  policy_epoch INTEGER NOT NULL DEFAULT 1 CHECK (policy_epoch >= 0),
  created_by_actor_id TEXT NOT NULL,
  updated_by_actor_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, bot_id),
  CONSTRAINT wb30_bot_roles_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS wb30_bot_roles_tenant_space_updated_idx
  ON wb30_bot_roles (tenant_id, space_kind, space_project_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS wb30_bot_roles_tenant_owner_updated_idx
  ON wb30_bot_roles (tenant_id, owner_actor_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS wb30_bot_role_revisions (
  tenant_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  bot_revision TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  description TEXT NOT NULL DEFAULT '',
  instruction TEXT NOT NULL CHECK (length(trim(instruction)) > 0),
  role_label TEXT NOT NULL CHECK (length(trim(role_label)) > 0),
  instruction_sha256 TEXT NOT NULL CHECK (length(instruction_sha256) = 64),
  change_label TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  operation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, bot_id, bot_revision),
  CONSTRAINT wb30_bot_role_revisions_version_uniq UNIQUE (tenant_id, bot_id, version),
  CONSTRAINT wb30_bot_role_revisions_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_bot_role_revisions_role_fk
    FOREIGN KEY (tenant_id, bot_id) REFERENCES wb30_bot_roles (tenant_id, bot_id)
);

CREATE INDEX IF NOT EXISTS wb30_bot_role_revisions_tenant_bot_version_idx
  ON wb30_bot_role_revisions (tenant_id, bot_id, version DESC);

CREATE TABLE IF NOT EXISTS wb30_bot_trials (
  trial_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  trial_namespace TEXT NOT NULL,
  isolation_mode TEXT NOT NULL CHECK (isolation_mode = 'profile-trial-only'),
  base_bot_revision TEXT NOT NULL,
  draft_revision TEXT NOT NULL,
  draft_sha256 TEXT NOT NULL CHECK (length(draft_sha256) = 64),
  run_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  input_length INTEGER NOT NULL CHECK (input_length >= 0),
  actual_execution_channel TEXT NOT NULL CHECK (actual_execution_channel = 'offline-stub'),
  actual_model_version TEXT NOT NULL,
  usage_json JSONB NOT NULL,
  formal_message_count_impact INTEGER NOT NULL DEFAULT 0 CHECK (formal_message_count_impact = 0),
  external_dispatch_count INTEGER NOT NULL DEFAULT 0 CHECK (external_dispatch_count = 0),
  real_model_calls INTEGER NOT NULL DEFAULT 0 CHECK (real_model_calls = 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, trial_id),
  CONSTRAINT wb30_bot_trials_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_bot_trials_tenant_actor_op_uniq UNIQUE (tenant_id, actor_id, operation_id),
  CONSTRAINT wb30_bot_trials_request_uniq UNIQUE (tenant_id, request_id),
  CONSTRAINT wb30_bot_trials_role_fk
    FOREIGN KEY (tenant_id, bot_id) REFERENCES wb30_bot_roles (tenant_id, bot_id)
);

CREATE INDEX IF NOT EXISTS wb30_bot_trials_tenant_bot_created_idx
  ON wb30_bot_trials (tenant_id, bot_id, created_at DESC);

CREATE INDEX IF NOT EXISTS wb30_bot_trials_namespace_idx
  ON wb30_bot_trials (tenant_id, trial_namespace, created_at DESC);

-- ===========================================================================
-- Section: Wave B2 Access (wb30_bot_access, wb30_bot_access_audit, wb30_bot_access_confirmations)
-- Source: packages/plane1-cockpit-runtime/src/wb30/access/schema.sql
-- ===========================================================================

-- Copyright 2026 OpcOrbit Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- OOH-WB1230-BE-B2 Append-Only PostgreSQL 18 Access & Audit Schema Proposal.
-- Strictly additive DDL (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only).
-- Never alters existing tables, never drops data, and never stores raw credentials or private chat text.

CREATE TABLE IF NOT EXISTS wb30_bot_access (
  bot_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  owner_actor_id TEXT NOT NULL,
  permission_version INTEGER NOT NULL DEFAULT 1 CHECK (permission_version >= 1),
  permission_revision TEXT NOT NULL,
  policy_epoch INTEGER NOT NULL CHECK (policy_epoch >= 0),
  skills_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  tools_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  locations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  base_grant_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  effective_grant_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  copied_from_bot_id TEXT,
  updated_by_actor_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, bot_id)
);

CREATE INDEX IF NOT EXISTS wb30_bot_access_tenant_updated_idx
  ON wb30_bot_access (tenant_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS wb30_bot_access_tenant_owner_idx
  ON wb30_bot_access (tenant_id, owner_actor_id);

CREATE TABLE IF NOT EXISTS wb30_bot_access_audit (
  audit_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('owner', 'member', 'reviewer', 'readonly')),
  operation_id TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('access_patch', 'tool_access_denied')),
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  tool_id TEXT,
  action_name TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('committed', 'denied')),
  http_status INTEGER NOT NULL,
  error_code TEXT,
  permission_revision TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  before_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  after_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_bot_access_audit_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS wb30_bot_access_audit_tenant_bot_created_idx
  ON wb30_bot_access_audit (tenant_id, bot_id, created_at DESC);

CREATE INDEX IF NOT EXISTS wb30_bot_access_audit_tenant_space_outcome_idx
  ON wb30_bot_access_audit (tenant_id, space_kind, space_project_id, outcome, created_at DESC);

CREATE INDEX IF NOT EXISTS wb30_bot_access_audit_tenant_op_idx
  ON wb30_bot_access_audit (tenant_id, operation_id);

CREATE TABLE IF NOT EXISTS wb30_bot_access_confirmations (
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  confirmation_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  permission_revision TEXT NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, actor_id, confirmation_id),
  CONSTRAINT wb30_bot_access_confirmations_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  )
);

-- ===========================================================================
-- Section: Wave B3 Model (wb30_bot_models, wb30_usage_ledger, wb30_budget_reservations)
-- Source: packages/plane1-cockpit-runtime/src/wb30/model/schema.sql
-- ===========================================================================

-- Copyright 2026 OpcOrbit Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- OOH-WB1230-BE-B3 Append-Only PostgreSQL 18 Model, Unique Usage Ledger & Atomic Budget Schema Proposal.
-- Strictly additive DDL (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS / CREATE UNIQUE INDEX IF NOT EXISTS only).
-- Partitioned `model_revision` isolates B11 model settings from B09/B10/B12 revisions.
-- Consumes A1's unique `(tenant_id, request_id)` ledger with zero double-booking.
-- Never stores raw provider credentials or private chat bodies.

CREATE TABLE IF NOT EXISTS wb30_bot_models (
  bot_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  owner_actor_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  allowed_spaces_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  model_version INTEGER NOT NULL DEFAULT 1 CHECK (model_version >= 1),
  model_revision TEXT NOT NULL,
  policy_epoch INTEGER NOT NULL CHECK (policy_epoch >= 0),
  default_model_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  connection_status TEXT NOT NULL CHECK (connection_status IN ('available', 'degraded', 'offline', 'unavailable')),
  budget_cents BIGINT CHECK (budget_cents IS NULL OR budget_cents >= 0),
  currency TEXT NOT NULL CHECK (length(currency) BETWEEN 3 AND 8),
  billing_owner TEXT NOT NULL,
  unavailable_policy_id TEXT NOT NULL CHECK (unavailable_policy_id IN ('ask', 'stop', 'fail_closed')),
  updated_by_actor_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, bot_id),
  CONSTRAINT wb30_bot_models_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS wb30_bot_models_tenant_billing_idx
  ON wb30_bot_models (tenant_id, billing_owner, currency);

CREATE INDEX IF NOT EXISTS wb30_bot_models_tenant_connection_idx
  ON wb30_bot_models (tenant_id, connection_id);

CREATE TABLE IF NOT EXISTS wb30_usage_ledger (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  conversation_id TEXT,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  actor_id TEXT NOT NULL,
  billing_owner TEXT NOT NULL,
  model_revision_snapshot TEXT NOT NULL,
  configured_model_id TEXT NOT NULL,
  actual_execution_channel TEXT NOT NULL CHECK (
    actual_execution_channel IN ('offline-stub', 'byok', 'n1x_vllm', 'byos_internal_self_use')
  ),
  actual_model_version TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
  cost_cents BIGINT CHECK (cost_cents IS NULL OR cost_cents >= 0),
  currency TEXT CHECK (currency IS NULL OR (length(currency) BETWEEN 3 AND 8)),
  cost_status TEXT NOT NULL CHECK (cost_status IN ('verified', 'pending_verification')),
  receipt_revision INTEGER NOT NULL DEFAULT 1 CHECK (receipt_revision >= 1),
  last_receipt_id TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_usage_ledger_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_usage_ledger_cost_status_chk CHECK (
    (cost_status = 'verified' AND cost_cents IS NOT NULL AND currency IS NOT NULL) OR
    (cost_status = 'pending_verification' AND cost_cents IS NULL)
  ),
  CONSTRAINT wb30_usage_ledger_tenant_request_uniq UNIQUE (tenant_id, request_id)
);

CREATE INDEX IF NOT EXISTS wb30_usage_ledger_tenant_bot_recorded_idx
  ON wb30_usage_ledger (tenant_id, bot_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS wb30_usage_ledger_tenant_billing_owner_idx
  ON wb30_usage_ledger (tenant_id, billing_owner, recorded_at DESC);

CREATE INDEX IF NOT EXISTS wb30_usage_ledger_tenant_run_idx
  ON wb30_usage_ledger (tenant_id, run_id);

CREATE TABLE IF NOT EXISTS wb30_budget_reservations (
  reservation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  billing_owner TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  currency TEXT NOT NULL CHECK (length(currency) BETWEEN 3 AND 8),
  budget_limit_cents BIGINT CHECK (budget_limit_cents IS NULL OR budget_limit_cents >= 0),
  reserved_cents BIGINT NOT NULL CHECK (reserved_cents >= 0),
  settled_cents BIGINT CHECK (settled_cents IS NULL OR settled_cents >= 0),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'settled', 'released', 'rejected')),
  model_revision_snapshot TEXT NOT NULL,
  configured_model_id TEXT NOT NULL,
  actual_execution_channel TEXT NOT NULL CHECK (
    actual_execution_channel IN ('offline-stub', 'byok', 'n1x_vllm', 'byos_internal_self_use')
  ),
  actual_model_version TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  settlement_receipt_id TEXT,
  settlement_revision INTEGER NOT NULL DEFAULT 0 CHECK (settlement_revision >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_budget_reservations_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  ),
  CONSTRAINT wb30_budget_reservations_tenant_request_uniq UNIQUE (tenant_id, request_id)
);

CREATE INDEX IF NOT EXISTS wb30_budget_reservations_owner_pool_idx
  ON wb30_budget_reservations (tenant_id, billing_owner, currency, state);

CREATE INDEX IF NOT EXISTS wb30_budget_reservations_tenant_bot_idx
  ON wb30_budget_reservations (tenant_id, bot_id, created_at DESC);

-- ===========================================================================
-- Section: Wave B4 Knowledge (wb30_bot_knowledge_links, wb30_bot_preferences, wb30_bot_preference_audit)
-- Source: packages/plane1-cockpit-runtime/src/wb30/knowledge/schema.sql
-- ===========================================================================

-- Copyright 2026 OpcOrbit Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- OOH-WB1230-BE-B4 Append-Only PostgreSQL 18 Knowledge Schema Proposal.
-- Strictly additive DDL (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only).
--
-- Security invariants:
-- 1. `wb30_bot_knowledge_links` stores bot-to-library link references only and NEVER mutates or expands
--    original library ACLs (every link & read re-verifies actor read access against the library ACL).
-- 2. `wb30_bot_preferences` binds every preference strictly to `(tenant_id, bot_id, scope)` and starts
--    in `state = 'pending'` (never effective before explicit confirmation).
-- 3. `wb30_bot_preference_audit` is append-only and permanently preserves `source_ref` + `source_version`
--    provenance across `created`, `confirmed`, and `revoked` transitions without storing credentials or chat bodies.

CREATE TABLE IF NOT EXISTS wb30_bot_knowledge_links (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  space_kind TEXT NOT NULL CHECK (space_kind IN ('personal', 'project')),
  space_project_id TEXT,
  library_id TEXT NOT NULL,
  library_revision TEXT NOT NULL,
  library_label TEXT NOT NULL,
  linked_by_actor_id TEXT NOT NULL,
  knowledge_revision TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_bot_knowledge_links_space_chk CHECK (
    (space_kind = 'personal' AND space_project_id IS NULL) OR
    (space_kind = 'project' AND space_project_id IS NOT NULL AND length(trim(space_project_id)) > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS wb30_bot_knowledge_links_personal_uniq
  ON wb30_bot_knowledge_links (tenant_id, bot_id, library_id)
  WHERE space_kind = 'personal';

CREATE UNIQUE INDEX IF NOT EXISTS wb30_bot_knowledge_links_project_uniq
  ON wb30_bot_knowledge_links (tenant_id, bot_id, space_project_id, library_id)
  WHERE space_kind = 'project';

CREATE INDEX IF NOT EXISTS wb30_bot_knowledge_links_bot_space_idx
  ON wb30_bot_knowledge_links (tenant_id, bot_id, space_kind, space_project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS wb30_bot_preferences (
  tenant_id TEXT NOT NULL,
  preference_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  owner_actor_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'revoked')),
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('personal', 'project')),
  scope_project_id TEXT,
  source_space_kind TEXT NOT NULL CHECK (source_space_kind IN ('personal', 'project')),
  source_space_project_id TEXT,
  source_bot_id TEXT NOT NULL,
  source_conversation_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  source_version TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  preference_version INTEGER NOT NULL DEFAULT 1 CHECK (preference_version >= 1),
  revision TEXT NOT NULL,
  knowledge_revision TEXT NOT NULL,
  created_by_actor_id TEXT NOT NULL,
  confirmed_by_actor_id TEXT,
  confirmed_at TIMESTAMPTZ,
  revoked_by_actor_id TEXT,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, preference_id),
  CONSTRAINT wb30_bot_preferences_scope_chk CHECK (
    (scope_kind = 'personal' AND scope_project_id IS NULL) OR
    (scope_kind = 'project' AND scope_project_id IS NOT NULL AND length(trim(scope_project_id)) > 0)
  ),
  CONSTRAINT wb30_bot_preferences_source_space_chk CHECK (
    (source_space_kind = 'personal' AND source_space_project_id IS NULL) OR
    (source_space_kind = 'project' AND source_space_project_id IS NOT NULL AND length(trim(source_space_project_id)) > 0)
  ),
  CONSTRAINT wb30_bot_preferences_source_bot_chk CHECK (source_bot_id = bot_id),
  CONSTRAINT wb30_bot_preferences_scope_matches_source_chk CHECK (
    scope_kind = source_space_kind AND scope_project_id IS NOT DISTINCT FROM source_space_project_id
  ),
  CONSTRAINT wb30_bot_preferences_confirmed_meta_chk CHECK (
    state <> 'confirmed' OR (confirmed_by_actor_id IS NOT NULL AND confirmed_at IS NOT NULL)
  ),
  CONSTRAINT wb30_bot_preferences_revoked_meta_chk CHECK (
    state <> 'revoked' OR (revoked_by_actor_id IS NOT NULL AND revoked_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS wb30_bot_preferences_effective_idx
  ON wb30_bot_preferences (tenant_id, bot_id, scope_kind, scope_project_id, updated_at DESC)
  WHERE state = 'confirmed';

CREATE INDEX IF NOT EXISTS wb30_bot_preferences_bot_scope_idx
  ON wb30_bot_preferences (tenant_id, bot_id, scope_kind, scope_project_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS wb30_bot_preferences_owner_personal_idx
  ON wb30_bot_preferences (tenant_id, owner_actor_id, bot_id, updated_at DESC)
  WHERE scope_kind = 'personal';

CREATE TABLE IF NOT EXISTS wb30_bot_preference_audit (
  audit_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  preference_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('created', 'confirmed', 'revoked')),
  from_state TEXT CHECK (from_state IS NULL OR from_state IN ('pending', 'confirmed', 'revoked')),
  to_state TEXT NOT NULL CHECK (to_state IN ('pending', 'confirmed', 'revoked')),
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('personal', 'project')),
  scope_project_id TEXT,
  source_space_kind TEXT NOT NULL CHECK (source_space_kind IN ('personal', 'project')),
  source_space_project_id TEXT,
  source_bot_id TEXT NOT NULL,
  source_conversation_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  source_version TEXT NOT NULL,
  preference_revision TEXT NOT NULL,
  knowledge_revision TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wb30_bot_preference_audit_scope_chk CHECK (
    (scope_kind = 'personal' AND scope_project_id IS NULL) OR
    (scope_kind = 'project' AND scope_project_id IS NOT NULL AND length(trim(scope_project_id)) > 0)
  ),
  CONSTRAINT wb30_bot_preference_audit_source_space_chk CHECK (
    (source_space_kind = 'personal' AND source_space_project_id IS NULL) OR
    (source_space_kind = 'project' AND source_space_project_id IS NOT NULL AND length(trim(source_space_project_id)) > 0)
  ),
  CONSTRAINT wb30_bot_preference_audit_tenant_pref_fk
    FOREIGN KEY (tenant_id, preference_id)
    REFERENCES wb30_bot_preferences (tenant_id, preference_id),
  CONSTRAINT wb30_bot_preference_audit_op_uniq
    UNIQUE (tenant_id, actor_id, operation_id, action)
);

CREATE INDEX IF NOT EXISTS wb30_bot_preference_audit_pref_created_idx
  ON wb30_bot_preference_audit (tenant_id, preference_id, created_at ASC);

CREATE INDEX IF NOT EXISTS wb30_bot_preference_audit_bot_created_idx
  ON wb30_bot_preference_audit (tenant_id, bot_id, created_at DESC);

COMMIT;
