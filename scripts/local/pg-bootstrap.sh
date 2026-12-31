#!/usr/bin/env bash
set -euo pipefail

# Idempotent PostgreSQL 18 hardened bootstrap for opcorbit-harness (G01 / C01).
# Stores credentials ONLY outside git in ~/.config/opcorbit-harness/pg-dev.env (chmod 600).
# Never exports plaintext passwords to child environments; all psql calls use -w + temp PGPASSFILE.

PG_PREFIX="${PG_PREFIX:-/opt/homebrew/opt/postgresql@18}"
PG_BIN="${PG_PREFIX}/bin"
DEFAULT_PGDATA="/opt/homebrew/var/postgresql@18"
PGDATA="${PGDATA:-${DEFAULT_PGDATA}}"
PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"

CONFIG_DIR="${OPCORBIT_CONFIG_DIR:-$HOME/.config/opcorbit-harness}"
ENV_FILE="${CONFIG_DIR}/pg-dev.env"

PG_ADMIN_USER="${PG_ADMIN_USER:-$(id -un)}"
PG_APP_USER="opcorbit_app"
PG_CTRL_USER="opcorbit_ctrl"
PG_DB_DEV="opcorbit_harness"
PG_DB_TEST="opcorbit_harness_test"

# Never inherit plaintext PGPASSWORD from caller environment
unset PGPASSWORD

for bin in postgres psql initdb pg_ctl pg_isready; do
  if [ ! -x "${PG_BIN}/${bin}" ]; then
    echo "[pg-bootstrap] ERROR: PostgreSQL 18 binary not found at ${PG_BIN}/${bin}" >&2
    exit 1
  fi
done

TMP_PWFILE=""
TMP_PGPASS=""
cleanup() {
  [ -n "${TMP_PWFILE}" ] && rm -f "${TMP_PWFILE}"
  [ -n "${TMP_PGPASS}" ] && rm -f "${TMP_PGPASS}"
}
trap cleanup EXIT

# Parse env file into non-exported current-shell variables only (no `set -a`, no `source`)
load_env_file() {
  local file="$1"
  local line key val
  while IFS= read -r line || [ -n "${line}" ]; do
    case "${line}" in
      ''|'#'*) continue ;;
    esac
    key="${line%%=*}"
    val="${line#*=}"
    case "${key}" in
      PGHOST|PGPORT|PGDATA|PG_ADMIN_USER|PG_ADMIN_PASSWORD|PG_ADMIN_DATABASE_URL|\
      PG_APP_USER|PG_APP_PASSWORD|PG_CTRL_USER|PG_CTRL_PASSWORD|\
      PG_DB_DEV|PG_DB_TEST|DATABASE_URL|DATABASE_URL_TEST|\
      CONTROL_DATABASE_URL|CONTROL_DATABASE_URL_TEST)
        printf -v "${key}" '%s' "${val}"
        ;;
    esac
  done < "${file}"
}

# 1. Load or generate credentials outside git (chmod 600) BEFORE initdb (P0-1)
mkdir -p "${CONFIG_DIR}"
chmod 700 "${CONFIG_DIR}"

if [ -f "${ENV_FILE}" ]; then
  chmod 600 "${ENV_FILE}"
  load_env_file "${ENV_FILE}"
  echo "[pg-bootstrap] Loaded existing credentials from ${ENV_FILE} (redacted)"
else
  PG_ADMIN_PASSWORD="$(openssl rand -hex 24)"
  PG_APP_PASSWORD="$(openssl rand -hex 24)"
  PG_CTRL_PASSWORD="$(openssl rand -hex 24)"

  PG_ADMIN_DATABASE_URL="postgresql://${PG_ADMIN_USER}:${PG_ADMIN_PASSWORD}@${PGHOST}:${PGPORT}/postgres"
  DATABASE_URL="postgresql://${PG_APP_USER}:${PG_APP_PASSWORD}@${PGHOST}:${PGPORT}/${PG_DB_DEV}"
  DATABASE_URL_TEST="postgresql://${PG_APP_USER}:${PG_APP_PASSWORD}@${PGHOST}:${PGPORT}/${PG_DB_TEST}"
  CONTROL_DATABASE_URL="postgresql://${PG_CTRL_USER}:${PG_CTRL_PASSWORD}@${PGHOST}:${PGPORT}/${PG_DB_DEV}"
  CONTROL_DATABASE_URL_TEST="postgresql://${PG_CTRL_USER}:${PG_CTRL_PASSWORD}@${PGHOST}:${PGPORT}/${PG_DB_TEST}"

  (
    umask 077
    cat > "${ENV_FILE}.tmp" <<EOF
# Local PostgreSQL 18 credentials for opcorbit-harness (macos-host)
# NEVER commit this file or copy it into a git repository.
PGHOST=${PGHOST}
PGPORT=${PGPORT}
PGDATA=${PGDATA}
PG_ADMIN_USER=${PG_ADMIN_USER}
PG_ADMIN_PASSWORD=${PG_ADMIN_PASSWORD}
PG_ADMIN_DATABASE_URL=${PG_ADMIN_DATABASE_URL}
PG_APP_USER=${PG_APP_USER}
PG_APP_PASSWORD=${PG_APP_PASSWORD}
PG_CTRL_USER=${PG_CTRL_USER}
PG_CTRL_PASSWORD=${PG_CTRL_PASSWORD}
PG_DB_DEV=${PG_DB_DEV}
PG_DB_TEST=${PG_DB_TEST}
DATABASE_URL=${DATABASE_URL}
DATABASE_URL_TEST=${DATABASE_URL_TEST}
CONTROL_DATABASE_URL=${CONTROL_DATABASE_URL}
CONTROL_DATABASE_URL_TEST=${CONTROL_DATABASE_URL_TEST}
EOF
    mv "${ENV_FILE}.tmp" "${ENV_FILE}"
    chmod 600 "${ENV_FILE}"
  )
  echo "[pg-bootstrap] Generated new credentials at ${ENV_FILE} (chmod 600, redacted)"
fi

for var in PG_ADMIN_USER PG_ADMIN_PASSWORD PG_APP_PASSWORD PG_CTRL_PASSWORD; do
  if [ -z "${!var:-}" ]; then
    echo "[pg-bootstrap] ERROR: ${var} is empty in ${ENV_FILE}" >&2
    exit 1
  fi
done

# 2. Initialize PGDATA if missing, passing superuser password via chmod 600 --pwfile (P0-1)
if [ ! -f "${PGDATA}/PG_VERSION" ]; then
  echo "[pg-bootstrap] Initializing PostgreSQL 18 data directory at ${PGDATA}"
  mkdir -p "${PGDATA}"
  chmod 700 "${PGDATA}"
  TMP_PWFILE="$(mktemp)"
  chmod 600 "${TMP_PWFILE}"
  printf '%s\n' "${PG_ADMIN_PASSWORD}" > "${TMP_PWFILE}"
  "${PG_BIN}/initdb" \
    --locale=en_US.UTF-8 \
    -E UTF8 \
    --username="${PG_ADMIN_USER}" \
    --auth=scram-sha-256 \
    --pwfile="${TMP_PWFILE}" \
    -D "${PGDATA}" >/dev/null
  rm -f "${TMP_PWFILE}"
  TMP_PWFILE=""
fi

# 3. Update postgresql.conf for scram-sha-256, loopback-only listen_addresses, and target port
PG_CONF="${PGDATA}/postgresql.conf"
if [ ! -f "${PG_CONF}.orig" ]; then
  cp -p "${PG_CONF}" "${PG_CONF}.orig"
fi

CONF_RESTART_NEEDED="$(python3 - "${PG_CONF}" "${PGPORT}" <<'PY'
import re
import sys
from pathlib import Path

conf_path = Path(sys.argv[1])
port = sys.argv[2]
text = conf_path.read_text(encoding="utf-8")

def current_active_val(src: str, key: str):
    matches = re.findall(rf"^[ \t]*{re.escape(key)}[ \t]*=[ \t]*([^#\n]+)", src, re.MULTILINE)
    return matches[-1].strip() if matches else None

prev_listen = current_active_val(text, "listen_addresses")
prev_port = current_active_val(text, "port")

settings = {
    "listen_addresses": "'localhost'",
    "port": port,
    "password_encryption": "'scram-sha-256'",
}

for key, val in settings.items():
    pattern = re.compile(rf"^[#\s]*{re.escape(key)}\s*=.*$", re.MULTILINE)
    replacement = f"{key} = {val}"
    if pattern.search(text):
        text = pattern.sub(replacement, text, count=1)
    else:
        text += f"\n{replacement}\n"

conf_path.write_text(text, encoding="utf-8")

needs_restart = (prev_listen != "'localhost'") or (prev_port != port)
print("1" if needs_restart else "0")
PY
)"

# Decide service control mode: use brew services only for default Homebrew PGDATA & port 5432
use_brew_service() {
  [ "${PG_USE_PG_CTL:-0}" != "1" ] &&
    [ "$(realpath "${PGDATA}")" = "$(realpath "${DEFAULT_PGDATA}" 2>/dev/null || echo "${DEFAULT_PGDATA}")" ] &&
    [ "${PGPORT}" = "5432" ] &&
    command -v brew >/dev/null 2>&1
}

wait_pg_ready() {
  for _ in $(seq 1 30); do
    if "${PG_BIN}/pg_isready" -h "${PGHOST}" -p "${PGPORT}" -q 2>/dev/null; then
      return 0
    fi
    sleep 0.5
  done
  echo "[pg-bootstrap] ERROR: PostgreSQL 18 did not become ready on ${PGHOST}:${PGPORT}" >&2
  exit 1
}

start_pg() {
  if "${PG_BIN}/pg_isready" -h "${PGHOST}" -p "${PGPORT}" -q 2>/dev/null; then
    return 0
  fi
  echo "[pg-bootstrap] Starting PostgreSQL 18 on ${PGHOST}:${PGPORT}..."
  if use_brew_service; then
    brew services start postgresql@18 >/dev/null
  else
    "${PG_BIN}/pg_ctl" -D "${PGDATA}" -l "${PGDATA}/server.log" start >/dev/null
  fi
  wait_pg_ready
}

restart_pg() {
  echo "[pg-bootstrap] Restarting PostgreSQL 18 to apply listen_addresses/port changes..."
  if use_brew_service; then
    brew services restart postgresql@18 >/dev/null
  else
    "${PG_BIN}/pg_ctl" -D "${PGDATA}" -l "${PGDATA}/server.log" restart >/dev/null
  fi
  wait_pg_ready
}

WAS_RUNNING=0
if "${PG_BIN}/pg_isready" -h "${PGHOST}" -p "${PGPORT}" -q 2>/dev/null; then
  WAS_RUNNING=1
fi

start_pg

# 4. Prepare temporary chmod 600 PGPASSFILE (zero passwords in argv or exported env)
TMP_PGPASS="$(mktemp)"
chmod 600 "${TMP_PGPASS}"
cat > "${TMP_PGPASS}" <<EOF
${PGHOST}:${PGPORT}:*:${PG_ADMIN_USER}:${PG_ADMIN_PASSWORD}
localhost:${PGPORT}:*:${PG_ADMIN_USER}:${PG_ADMIN_PASSWORD}
::1:${PGPORT}:*:${PG_ADMIN_USER}:${PG_ADMIN_PASSWORD}
*:${PGPORT}:*:${PG_ADMIN_USER}:${PG_ADMIN_PASSWORD}
EOF

psql_admin() {
  local db="$1"
  shift
  env -u PGPASSWORD PGPASSFILE="${TMP_PGPASS}" "${PG_BIN}/psql" \
    -w -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d "${db}" \
    -v ON_ERROR_STOP=1 -q "$@"
}

# 5. Enforce data_directory == PGDATA and server_version == 18.x (P1-1)
verify_server_identity() {
  local live_datadir expected_datadir live_version
  live_datadir="$(psql_admin postgres -tAc "SHOW data_directory;")"
  expected_datadir="$(realpath "${PGDATA}")"
  live_datadir="$(realpath "${live_datadir}")"
  if [ "${live_datadir}" != "${expected_datadir}" ]; then
    echo "[pg-bootstrap] ERROR: Running server data_directory '${live_datadir}' != target PGDATA '${expected_datadir}'" >&2
    exit 1
  fi

  live_version="$(psql_admin postgres -tAc "SHOW server_version;")"
  if [[ ! "${live_version}" =~ ^18(\.|$|[[:space:]]) ]]; then
    echo "[pg-bootstrap] ERROR: Running server_version '${live_version}' is not PostgreSQL 18.x" >&2
    exit 1
  fi
}

verify_server_identity

# 6. Reload or restart if listen_addresses/port changed or pending_restart is set (P1-3)
psql_admin postgres -c "SELECT pg_reload_conf();" >/dev/null
PENDING_RESTART="$(psql_admin postgres -tAc "SELECT count(*) FROM pg_settings WHERE name IN ('listen_addresses', 'port') AND pending_restart;")"
if [ "${WAS_RUNNING}" = "1" ] && { [ "${CONF_RESTART_NEEDED}" = "1" ] || [ "${PENDING_RESTART}" != "0" ]; }; then
  restart_pg
  verify_server_identity
fi

# 7. Provision admin password, non-superuser roles, timeouts, databases, and least-privilege grants
psql_admin postgres <<SQL
SET password_encryption = 'scram-sha-256';

ALTER ROLE "${PG_ADMIN_USER}" WITH PASSWORD '${PG_ADMIN_PASSWORD}';

DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${PG_APP_USER}') THEN
    EXECUTE format(
      'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',
      '${PG_APP_USER}', '${PG_APP_PASSWORD}'
    );
  ELSE
    EXECUTE format(
      'ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',
      '${PG_APP_USER}', '${PG_APP_PASSWORD}'
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${PG_CTRL_USER}') THEN
    EXECUTE format(
      'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',
      '${PG_CTRL_USER}', '${PG_CTRL_PASSWORD}'
    );
  ELSE
    EXECUTE format(
      'ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',
      '${PG_CTRL_USER}', '${PG_CTRL_PASSWORD}'
    );
  END IF;
END
\$\$;

ALTER ROLE "${PG_CTRL_USER}" SET lock_timeout = '150ms';
ALTER ROLE "${PG_CTRL_USER}" SET statement_timeout = '500ms';
SQL

for db in "${PG_DB_DEV}" "${PG_DB_TEST}"; do
  DB_EXISTS="$(psql_admin postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '${db}';")"
  if [ "${DB_EXISTS}" != "1" ]; then
    psql_admin postgres -c "CREATE DATABASE \"${db}\" OWNER \"${PG_APP_USER}\" ENCODING 'UTF8';"
  else
    psql_admin postgres -c "ALTER DATABASE \"${db}\" OWNER TO \"${PG_APP_USER}\";"
  fi

  psql_admin postgres <<SQL
REVOKE ALL ON DATABASE "${db}" FROM PUBLIC;
GRANT CONNECT ON DATABASE "${db}" TO "${PG_APP_USER}", "${PG_CTRL_USER}";
SQL

  psql_admin "${db}" <<SQL
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO "${PG_APP_USER}";
GRANT USAGE ON SCHEMA public TO "${PG_CTRL_USER}";

DO \$\$
DECLARE
  v_tbl TEXT;
  v_tables CONSTANT TEXT[] := ARRAY[
    'audit_events',
    'wb30_audit',
    'wb30_bot_access_audit',
    'wb30_bot_preference_audit'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_tables LOOP
    IF to_regclass(format('public.%I', v_tbl)) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.%I FROM PUBLIC, %I, %I',
        v_tbl, '${PG_APP_USER}', '${PG_CTRL_USER}'
      );
      EXECUTE format(
        'GRANT SELECT, INSERT ON TABLE public.%I TO %I',
        v_tbl, '${PG_APP_USER}'
      );
    END IF;
  END LOOP;
END
\$\$;
SQL
done

# 8. Harden pg_hba.conf: strictly scram-sha-256, loopback-only, ZERO trust/peer/md5, NO sandbox user
PG_HBA="${PGDATA}/pg_hba.conf"
if [ ! -f "${PG_HBA}.orig" ]; then
  cp -p "${PG_HBA}" "${PG_HBA}.orig"
fi

(
  umask 077
  cat > "${PG_HBA}.tmp" <<EOF
# Hardened PostgreSQL 18 Client Authentication Configuration (opcorbit-harness)
# Managed by scripts/local/pg-bootstrap.sh for G01 / C01 compliance.
# Policy:
#   - Strictly scram-sha-256 for ALL non-comment entries (local + 127.0.0.1/32 + ::1/128).
#   - ZERO trust, ZERO peer, ZERO md5 rules.
#   - Any OS sandbox user (e.g. _opcorbit_sandbox) is explicitly excluded.

# TYPE  DATABASE                                 USER                            ADDRESS          METHOD
local   all                                      ${PG_ADMIN_USER}                scram-sha-256
host    all                                      ${PG_ADMIN_USER}                127.0.0.1/32     scram-sha-256
host    all                                      ${PG_ADMIN_USER}                ::1/128          scram-sha-256
local   ${PG_DB_DEV},${PG_DB_TEST}               ${PG_APP_USER},${PG_CTRL_USER}  scram-sha-256
host    ${PG_DB_DEV},${PG_DB_TEST}               ${PG_APP_USER},${PG_CTRL_USER}  127.0.0.1/32     scram-sha-256
host    ${PG_DB_DEV},${PG_DB_TEST}               ${PG_APP_USER},${PG_CTRL_USER}  ::1/128          scram-sha-256
EOF
  mv "${PG_HBA}.tmp" "${PG_HBA}"
  chmod 600 "${PG_HBA}"
)

# 9. Reload PostgreSQL configuration so pg_hba.conf takes effect immediately
"${PG_BIN}/pg_ctl" -D "${PGDATA}" reload >/dev/null

# Verify post-reload authenticated admin connectivity
psql_admin postgres -c "SELECT 'pg_bootstrap_ok';" >/dev/null

echo "[pg-bootstrap] OK: PostgreSQL 18 hardened on ${PGHOST}:${PGPORT} (PGDATA=${PGDATA})"
echo "[pg-bootstrap] Roles: ${PG_ADMIN_USER} (admin), ${PG_APP_USER} (app), ${PG_CTRL_USER} (ctrl: lock_timeout=150ms, statement_timeout=500ms)"
echo "[pg-bootstrap] Databases: ${PG_DB_DEV}, ${PG_DB_TEST} (owner=${PG_APP_USER})"
echo "[pg-bootstrap] Auth: pg_hba.conf locked to scram-sha-256 only; credentials in ${ENV_FILE} (chmod 600)"
echo "[pg-bootstrap] Audit ACL (D12): least-privilege enforced on audit_events, wb30_audit, wb30_bot_access_audit, wb30_bot_preference_audit (${PG_APP_USER}=SELECT,INSERT only)"
