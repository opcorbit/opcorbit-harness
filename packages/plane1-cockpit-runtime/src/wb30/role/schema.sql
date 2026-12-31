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
