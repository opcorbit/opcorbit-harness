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
