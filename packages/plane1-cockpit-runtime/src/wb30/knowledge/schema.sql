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
