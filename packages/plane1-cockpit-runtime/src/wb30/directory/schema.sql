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
