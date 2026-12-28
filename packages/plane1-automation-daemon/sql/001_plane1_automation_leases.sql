-- OpcOrbit Plane 1 Automation Daemon — PostgreSQL 18 Isolated Schema Migration
-- File: packages/plane1-automation-daemon/sql/001_plane1_automation_leases.sql
-- Scope: R3-01 (Scheduler state) + R3-02 (Inbound webhook dedup) + R3-03 (Single-active lease & cutover)
-- Isolation: Lives exclusively under dedicated `plane1` schema; NEVER touches Plane 2 `public` tables.
-- Idempotent DDL for clean bootstrap and isolated verification.

BEGIN;

CREATE SCHEMA IF NOT EXISTS plane1;

-- 1. plane1.automation_jobs
-- Authoritative registry of Plane 1 automation jobs and one-by-one cutover ownership.
-- Default owner_plane is 'legacy_orca' so OOH Plane 1 never auto-usurps legacy schedules.
CREATE TABLE IF NOT EXISTS plane1.automation_jobs (
  job_id TEXT PRIMARY KEY,
  plane TEXT NOT NULL DEFAULT 'plane1',
  display_name TEXT NOT NULL,
  schedule_kind TEXT NOT NULL,
  cron_expression TEXT,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  one_shot_run_at TIMESTAMPTZ,
  misfire_policy TEXT NOT NULL DEFAULT 'coalesce_once',
  owner_plane TEXT NOT NULL DEFAULT 'legacy_orca',
  cutover_approval_receipt TEXT,
  cutover_approved_by TEXT,
  cutover_approved_at TIMESTAMPTZ,
  last_scheduled_slot TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plane1_jobs_plane_chk
    CHECK (plane = 'plane1'),
  CONSTRAINT plane1_jobs_schedule_kind_chk
    CHECK (schedule_kind IN ('cron', 'one_shot', 'webhook')),
  CONSTRAINT plane1_jobs_schedule_payload_chk
    CHECK (
      (schedule_kind = 'cron' AND cron_expression IS NOT NULL AND length(trim(cron_expression)) > 0)
      OR (schedule_kind = 'one_shot' AND one_shot_run_at IS NOT NULL)
      OR (schedule_kind = 'webhook')
    ),
  CONSTRAINT plane1_jobs_misfire_policy_chk
    CHECK (misfire_policy IN ('coalesce_once', 'skip')),
  CONSTRAINT plane1_jobs_owner_plane_chk
    CHECK (owner_plane IN ('legacy_orca', 'ooh_plane1')),
  CONSTRAINT plane1_jobs_cutover_receipt_required_chk
    CHECK (
      owner_plane <> 'ooh_plane1'
      OR (
        cutover_approval_receipt IS NOT NULL
        AND length(trim(cutover_approval_receipt)) >= 8
        AND cutover_approved_by IS NOT NULL
        AND length(trim(cutover_approved_by)) > 0
        AND cutover_approved_at IS NOT NULL
      )
    )
);

CREATE INDEX IF NOT EXISTS plane1_automation_jobs_owner_enabled_idx
  ON plane1.automation_jobs (owner_plane, enabled);

-- 2. plane1.automation_leases
-- Single-active exclusive execution lease per job with monotonically increasing fencing_token.
CREATE TABLE IF NOT EXISTS plane1.automation_leases (
  job_id TEXT PRIMARY KEY REFERENCES plane1.automation_jobs(job_id) ON DELETE RESTRICT,
  plane TEXT NOT NULL DEFAULT 'plane1',
  owner_plane TEXT NOT NULL DEFAULT 'legacy_orca',
  holder_id TEXT,
  active_run_id TEXT,
  fencing_token BIGINT NOT NULL DEFAULT 0,
  lease_acquired_at TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ,
  last_heartbeat_at TIMESTAMPTZ,
  last_idempotency_key TEXT,
  cutover_approval_receipt TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plane1_leases_plane_chk
    CHECK (plane = 'plane1'),
  CONSTRAINT plane1_leases_owner_plane_chk
    CHECK (owner_plane IN ('legacy_orca', 'ooh_plane1')),
  CONSTRAINT plane1_leases_fencing_token_non_negative_chk
    CHECK (fencing_token >= 0),
  CONSTRAINT plane1_leases_holder_expiry_pair_chk
    CHECK (
      (holder_id IS NULL AND lease_expires_at IS NULL)
      OR (holder_id IS NOT NULL AND lease_acquired_at IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at > lease_acquired_at)
    ),
  CONSTRAINT plane1_leases_ooh_requires_receipt_chk
    CHECK (
      owner_plane <> 'ooh_plane1'
      OR (cutover_approval_receipt IS NOT NULL AND length(trim(cutover_approval_receipt)) >= 8)
    ),
  CONSTRAINT plane1_leases_legacy_never_held_by_ooh_chk
    CHECK (owner_plane <> 'legacy_orca' OR holder_id IS NULL)
);

CREATE INDEX IF NOT EXISTS plane1_automation_leases_owner_expiry_idx
  ON plane1.automation_leases (owner_plane, lease_expires_at);

-- Enforce strict monotonic fencing_token and authorized cutover transitions on plane1.automation_leases
CREATE OR REPLACE FUNCTION plane1.enforce_automation_lease_invariants()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.plane <> 'plane1' THEN
    RAISE EXCEPTION 'plane1.automation_leases rejects non-plane1 mutation: %', NEW.plane;
  END IF;

  IF NEW.fencing_token < OLD.fencing_token THEN
    RAISE EXCEPTION 'fencing_token must be monotonically non-decreasing (old=%, new=%)',
      OLD.fencing_token, NEW.fencing_token;
  END IF;

  IF OLD.owner_plane = 'legacy_orca' AND NEW.owner_plane = 'ooh_plane1' THEN
    IF NEW.cutover_approval_receipt IS NULL OR length(trim(NEW.cutover_approval_receipt)) < 8 THEN
      RAISE EXCEPTION 'cutover from legacy_orca to ooh_plane1 requires explicit cutover_approval_receipt';
    END IF;
    IF NEW.fencing_token <= OLD.fencing_token THEN
      RAISE EXCEPTION 'cutover from legacy_orca to ooh_plane1 must advance fencing_token';
    END IF;
  END IF;

  IF OLD.owner_plane = 'ooh_plane1' AND NEW.owner_plane = 'legacy_orca' THEN
    IF NEW.holder_id IS NOT NULL THEN
      RAISE EXCEPTION 'rollback to legacy_orca must clear active holder_id';
    END IF;
    IF NEW.fencing_token <= OLD.fencing_token THEN
      RAISE EXCEPTION 'rollback to legacy_orca must advance fencing_token to fence stale workers';
    END IF;
  END IF;

  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS plane1_automation_leases_invariants_trg ON plane1.automation_leases;
CREATE TRIGGER plane1_automation_leases_invariants_trg
  BEFORE UPDATE ON plane1.automation_leases
  FOR EACH ROW
  EXECUTE FUNCTION plane1.enforce_automation_lease_invariants();

-- 3. plane1.automation_runs
-- Immutable execution & suppression ledger with hard unique partial index on (job_id, idempotency_key)
-- for active/completed runs so double execution is structurally impossible at the database engine layer.
CREATE TABLE IF NOT EXISTS plane1.automation_runs (
  run_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES plane1.automation_jobs(job_id) ON DELETE RESTRICT,
  plane TEXT NOT NULL DEFAULT 'plane1',
  owner_plane TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  fencing_token BIGINT NOT NULL DEFAULT 0,
  holder_id TEXT NOT NULL,
  trigger_source TEXT NOT NULL,
  status TEXT NOT NULL,
  scheduled_slot TIMESTAMPTZ,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  error_message TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT plane1_runs_plane_chk
    CHECK (plane = 'plane1'),
  CONSTRAINT plane1_runs_owner_plane_chk
    CHECK (owner_plane IN ('legacy_orca', 'ooh_plane1')),
  CONSTRAINT plane1_runs_fencing_token_non_negative_chk
    CHECK (fencing_token >= 0),
  CONSTRAINT plane1_runs_trigger_source_chk
    CHECK (trigger_source IN ('cron', 'one_shot', 'wake_catchup', 'github_webhook', 'alert_webhook', 'manual_replay')),
  CONSTRAINT plane1_runs_status_chk
    CHECK (
      status IN (
        'running',
        'succeeded',
        'failed',
        'failed_expired',
        'skipped_legacy_owner',
        'rejected_duplicate',
        'rejected_lease_conflict',
        'rejected_cross_plane'
      )
    ),
  CONSTRAINT plane1_runs_legacy_never_executes_chk
    CHECK (owner_plane <> 'legacy_orca' OR status NOT IN ('running', 'succeeded'))
);

-- Hard zero-double-execution guarantee: at most ONE running or succeeded execution per (job_id, idempotency_key)
CREATE UNIQUE INDEX IF NOT EXISTS plane1_automation_runs_single_exec_uidx
  ON plane1.automation_runs (job_id, idempotency_key)
  WHERE status IN ('running', 'succeeded');

CREATE INDEX IF NOT EXISTS plane1_automation_runs_job_started_idx
  ON plane1.automation_runs (job_id, started_at DESC);

CREATE INDEX IF NOT EXISTS plane1_automation_runs_idempotency_idx
  ON plane1.automation_runs (idempotency_key, status);

-- 4. plane1.inbound_dedup
-- Replay-protection ledger for HMAC-bound GitHub & alert webhook fingerprints and delivery IDs.
CREATE TABLE IF NOT EXISTS plane1.inbound_dedup (
  source TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  plane TEXT NOT NULL DEFAULT 'plane1',
  event_kind TEXT NOT NULL,
  request_timestamp TIMESTAMPTZ NOT NULL,
  body_sha256 TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (source, delivery_id),
  CONSTRAINT plane1_inbound_dedup_source_chk
    CHECK (source IN ('github', 'alert_webhook')),
  CONSTRAINT plane1_inbound_dedup_plane_chk
    CHECK (plane = 'plane1'),
  CONSTRAINT plane1_inbound_dedup_sha256_chk
    CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT plane1_inbound_dedup_expiry_chk
    CHECK (expires_at > received_at)
);

CREATE INDEX IF NOT EXISTS plane1_inbound_dedup_expires_idx
  ON plane1.inbound_dedup (expires_at);

-- 5. plane1.cutover_consumed_receipts
-- Single-use cryptographic cutover approval receipt ledger preventing replay of
-- previously consumed HMAC-SHA256 signed receipts.
CREATE TABLE IF NOT EXISTS plane1.cutover_consumed_receipts (
  receipt_digest TEXT PRIMARY KEY,
  receipt_id TEXT NOT NULL UNIQUE,
  nonce TEXT NOT NULL UNIQUE,
  job_id TEXT NOT NULL REFERENCES plane1.automation_jobs(job_id) ON DELETE RESTRICT,
  plane TEXT NOT NULL DEFAULT 'plane1',
  approved_by TEXT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plane1_consumed_receipts_plane_chk
    CHECK (plane = 'plane1'),
  CONSTRAINT plane1_consumed_receipts_digest_chk
    CHECK (receipt_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT plane1_consumed_receipts_window_chk
    CHECK (expires_at > issued_at)
);

-- 6. plane1.cutover_audit_log (strictly append-only)
-- Records every ownership transition, unauthorized cutover block, receipt digest, and cross-plane rejection.
CREATE TABLE IF NOT EXISTS plane1.cutover_audit_log (
  seq BIGSERIAL PRIMARY KEY,
  plane TEXT NOT NULL DEFAULT 'plane1',
  job_id TEXT NOT NULL,
  action TEXT NOT NULL,
  from_owner_plane TEXT,
  to_owner_plane TEXT,
  fencing_token BIGINT NOT NULL DEFAULT 0,
  approval_receipt TEXT,
  receipt_digest TEXT,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plane1_cutover_audit_plane_chk
    CHECK (plane = 'plane1'),
  CONSTRAINT plane1_cutover_audit_action_chk
    CHECK (
      action IN (
        'job_registered',
        'cutover_to_ooh_plane1',
        'cutover_denied_missing_receipt',
        'cutover_denied_invalid_receipt',
        'cutover_denied_replayed_receipt',
        'rollback_to_legacy_orca',
        'cross_plane_ack_rejected'
      )
    )
);

CREATE INDEX IF NOT EXISTS plane1_cutover_audit_job_idx
  ON plane1.cutover_audit_log (job_id, seq DESC);

CREATE OR REPLACE FUNCTION plane1.enforce_cutover_audit_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'plane1.cutover_audit_log is strictly append-only (UPDATE/DELETE forbidden)';
END;
$$;

DROP TRIGGER IF EXISTS plane1_cutover_audit_no_update_trg ON plane1.cutover_audit_log;
CREATE TRIGGER plane1_cutover_audit_no_update_trg
  BEFORE UPDATE OR DELETE ON plane1.cutover_audit_log
  FOR EACH ROW
  EXECUTE FUNCTION plane1.enforce_cutover_audit_append_only();

COMMIT;
