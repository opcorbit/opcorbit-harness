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
