#!/usr/bin/env bash
set -euo pipefail

# Idempotent PostgreSQL 18 migration & least-privilege grant runner for opcorbit-harness.
# Applies db/migrations/*.sql to both opcorbit_harness (dev) and opcorbit_harness_test (test),
# then enforces strict least-privilege grants for opcorbit_ctrl (C01 / Patch-1).
# NEVER prints plaintext passwords or connection URLs.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MIGRATIONS_DIR="${ROOT_DIR}/db/migrations"
PG_PREFIX="${PG_PREFIX:-/opt/homebrew/opt/postgresql@18}"
PG_BIN="${PG_PREFIX}/bin"
CONFIG_DIR="${OPCORBIT_CONFIG_DIR:-$HOME/.config/opcorbit-harness}"
ENV_FILE="${CONFIG_DIR}/pg-dev.env"

if [ ! -x "${PG_BIN}/psql" ]; then
  echo "[pg-apply-migrations] ERROR: PostgreSQL 18 psql not found at ${PG_BIN}/psql" >&2
  exit 1
fi

if [ ! -f "${ENV_FILE}" ]; then
  echo "[pg-apply-migrations] ERROR: Missing ${ENV_FILE}. Run scripts/local/pg-bootstrap.sh first." >&2
  exit 1
fi

# shellcheck disable=SC1090
set -a
source "${ENV_FILE}"
set +a

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"
PG_ADMIN_USER="${PG_ADMIN_USER:-$(id -un)}"
PG_APP_USER="${PG_APP_USER:-opcorbit_app}"
PG_CTRL_USER="${PG_CTRL_USER:-opcorbit_ctrl}"
PG_DB_DEV="${PG_DB_DEV:-opcorbit_harness}"
PG_DB_TEST="${PG_DB_TEST:-opcorbit_harness_test}"

for var in PG_ADMIN_PASSWORD PG_APP_PASSWORD PG_CTRL_PASSWORD; do
  if [ -z "${!var:-}" ]; then
    echo "[pg-apply-migrations] ERROR: ${var} is empty in ${ENV_FILE}" >&2
    exit 1
  fi
done

if ! "${PG_BIN}/pg_isready" -h "${PGHOST}" -p "${PGPORT}" -q; then
  echo "[pg-apply-migrations] ERROR: PostgreSQL 18 is not ready on ${PGHOST}:${PGPORT}" >&2
  exit 1
fi

TMP_PGPASS="$(mktemp)"
cleanup() {
  rm -f "${TMP_PGPASS}"
}
trap cleanup EXIT
chmod 600 "${TMP_PGPASS}"
cat > "${TMP_PGPASS}" <<EOF
${PGHOST}:${PGPORT}:*:${PG_ADMIN_USER}:${PG_ADMIN_PASSWORD}
${PGHOST}:${PGPORT}:*:${PG_APP_USER}:${PG_APP_PASSWORD}
${PGHOST}:${PGPORT}:*:${PG_CTRL_USER}:${PG_CTRL_PASSWORD}
EOF

psql_as() {
  local user="$1"
  local db="$2"
  shift 2
  PGPASSFILE="${TMP_PGPASS}" "${PG_BIN}/psql" \
    -h "${PGHOST}" -p "${PGPORT}" -U "${user}" -d "${db}" \
    -v ON_ERROR_STOP=1 -q "$@"
}

MIGRATION_FILES=()
while IFS= read -r file; do
  MIGRATION_FILES+=("$file")
done < <(LC_ALL=C find "${MIGRATIONS_DIR}" -maxdepth 1 -type f -name '*.sql' | LC_ALL=C sort)

if [ "${#MIGRATION_FILES[@]}" -eq 0 ]; then
  echo "[pg-apply-migrations] ERROR: No SQL files found in ${MIGRATIONS_DIR}" >&2
  exit 1
fi

for db in "${PG_DB_DEV}" "${PG_DB_TEST}"; do
  echo "[pg-apply-migrations] Applying ${#MIGRATION_FILES[@]} migration(s) to ${db}..."
  for sql_file in "${MIGRATION_FILES[@]}"; do
    echo "  -> $(basename "${sql_file}")"
    psql_as "${PG_APP_USER}" "${db}" -f "${sql_file}"
  done

  echo "[pg-apply-migrations] Applying least-privilege grants for ${PG_CTRL_USER} on ${db}..."
  psql_as "${PG_ADMIN_USER}" "${db}" <<SQL
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM "${PG_CTRL_USER}";
GRANT USAGE ON SCHEMA public TO "${PG_CTRL_USER}";
SQL

  psql_as "${PG_APP_USER}" "${db}" <<SQL
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${PG_CTRL_USER}";
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "${PG_CTRL_USER}";

-- Append-only control_epochs: SELECT + INSERT only (NO UPDATE, NO DELETE, NO TRUNCATE)
GRANT SELECT, INSERT ON TABLE control_epochs TO "${PG_CTRL_USER}";
GRANT USAGE, SELECT ON SEQUENCE control_epochs_seq_seq TO "${PG_CTRL_USER}";

-- Read-only control-plane lookup tables (including F06 device_trust_sessions)
GRANT SELECT ON TABLE tenants, opportunities, authorization_grants, sessions, device_trust_sessions TO "${PG_CTRL_USER}";
SQL

  TABLE_COUNT="$(psql_as "${PG_APP_USER}" "${db}" -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';")"
  echo "[pg-apply-migrations] OK: ${db} now has ${TABLE_COUNT} tables in public schema"
done

echo "[pg-apply-migrations] ALL MIGRATIONS & LEAST-PRIVILEGE GRANTS APPLIED"
