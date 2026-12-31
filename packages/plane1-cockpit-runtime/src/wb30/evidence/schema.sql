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
