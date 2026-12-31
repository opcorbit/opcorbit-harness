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
