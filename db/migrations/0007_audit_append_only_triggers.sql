-- D12: PostgreSQL 18 database-level append-only immutability triggers and
-- least-privilege ACL hardening for core audit tables.
-- Intentionally omits outer BEGIN/COMMIT (matching 0002_w3_w4_full_164.sql) so callers
-- executing this migration inside an enclosing transaction never commit early.

CREATE OR REPLACE FUNCTION opcorbit_enforce_audit_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'Audit table %.% is strictly append-only (% forbidden for D12 audit immutability)',
    TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = '23514';
END;
$$;

DO $$
DECLARE
  v_schema TEXT := current_schema();
  v_tbl TEXT;
  v_trg_row TEXT;
  v_trg_trunc TEXT;
  v_tables CONSTANT TEXT[] := ARRAY[
    'audit_events',
    'wb30_audit',
    'wb30_bot_access_audit',
    'wb30_bot_preference_audit'
  ];
BEGIN
  IF v_schema IS NULL THEN
    RAISE EXCEPTION 'current_schema() is NULL; search_path must resolve a target schema'
      USING ERRCODE = '3F000';
  END IF;

  FOREACH v_tbl IN ARRAY v_tables LOOP
    IF to_regclass(format('%I.%I', v_schema, v_tbl)) IS NULL THEN
      RAISE EXCEPTION 'Required audit table %.% not found in current_schema()', v_schema, v_tbl
        USING ERRCODE = '42P01';
    END IF;

    v_trg_row := format('trg_%s_append_only', v_tbl);
    v_trg_trunc := format('trg_%s_append_only_truncate', v_tbl);

    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I.%I', v_trg_row, v_schema, v_tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION %I.opcorbit_enforce_audit_append_only()',
      v_trg_row, v_schema, v_tbl, v_schema
    );

    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I.%I', v_trg_trunc, v_schema, v_tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION %I.opcorbit_enforce_audit_append_only()',
      v_trg_trunc, v_schema, v_tbl, v_schema
    );

    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE %I.%I FROM PUBLIC', v_schema, v_tbl);

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opcorbit_app') THEN
      EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE %I.%I FROM opcorbit_app', v_schema, v_tbl);
      EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.%I TO opcorbit_app', v_schema, v_tbl);
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opcorbit_ctrl') THEN
      EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE %I.%I FROM opcorbit_ctrl', v_schema, v_tbl);
    END IF;
  END LOOP;
END;
$$;
