BEGIN;

ALTER TABLE ip01_approved_draft_sources
  ADD COLUMN conversation_id text REFERENCES conversations(id);

ALTER TABLE ip01_report_origins
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN execution_key text;

CREATE TABLE ip01_report_recovery_keys (
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  report_id text NOT NULL,
  version integer NOT NULL,
  recovery_key text NOT NULL,
  PRIMARY KEY (tenant_id, project_id, report_id, version),
  FOREIGN KEY (tenant_id, project_id, report_id, version)
    REFERENCES ip01_internal_report_versions (tenant_id, project_id, report_id, version)
);

CREATE TRIGGER ip01_guard_report_recovery_key
  BEFORE UPDATE OR DELETE ON ip01_report_recovery_keys
  FOR EACH ROW EXECUTE FUNCTION ip01_reject_history_mutation();

COMMIT;
