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
