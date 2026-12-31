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
