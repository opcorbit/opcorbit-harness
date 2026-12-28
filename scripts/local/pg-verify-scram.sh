#!/usr/bin/env bash
set -euo pipefail

# Deterministic verification gate for PostgreSQL 18 SCRAM-SHA-256 hardening (G01 / C01).
# Exits non-zero if any trust/peer/non-scram rule exists, listen_addresses or pg_hba addresses
# allow non-loopback hosts, password_encryption != scram-sha-256, unauthenticated/wrong-password
# IPv4/IPv6/socket login succeeds, or opcorbit_ctrl timeouts are unset.
# NEVER prints plaintext passwords or exports secrets to child process environments.

PG_PREFIX="${PG_PREFIX:-/opt/homebrew/opt/postgresql@18}"
PG_BIN="${PG_PREFIX}/bin"
PGDATA="${PGDATA:-/opt/homebrew/var/postgresql@18}"
CONFIG_DIR="${OPCORBIT_CONFIG_DIR:-$HOME/.config/opcorbit-harness}"
ENV_FILE="${CONFIG_DIR}/pg-dev.env"

# Never inherit plaintext PGPASSWORD from caller environment
unset PGPASSWORD

FAILURES=0

pass() {
  echo "[PASS] $1"
}

fail() {
  echo "[FAIL] $1" >&2
  FAILURES=$((FAILURES + 1))
}

if [ ! -x "${PG_BIN}/psql" ] || [ ! -x "${PG_BIN}/pg_isready" ]; then
  echo "[FAIL] PostgreSQL 18 binaries not found at ${PG_BIN}" >&2
  exit 1
fi

# 1. Check env file existence and 0600 permissions
if [ ! -f "${ENV_FILE}" ]; then
  echo "[FAIL] Missing credentials file: ${ENV_FILE}. Run scripts/local/pg-bootstrap.sh first." >&2
  exit 1
fi

PERM="$(stat -f '%Lp' "${ENV_FILE}")"
if [ "${PERM}" = "600" ]; then
  pass "Credentials file ${ENV_FILE} exists with mode 600"
else
  fail "Credentials file ${ENV_FILE} has mode ${PERM} (expected 600)"
fi

# Parse env file into non-exported current-shell variables only (P1-5: no `set -a`, no `source`)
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

load_env_file "${ENV_FILE}"

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"
PG_ADMIN_USER="${PG_ADMIN_USER:-$(id -un)}"
PG_APP_USER="${PG_APP_USER:-opcorbit_app}"
PG_CTRL_USER="${PG_CTRL_USER:-opcorbit_ctrl}"
PG_DB_DEV="${PG_DB_DEV:-opcorbit_harness}"
PG_DB_TEST="${PG_DB_TEST:-opcorbit_harness_test}"

# 2. Full-field pg_hba.conf static parser audit (P1-8)
PG_HBA="${PGDATA}/pg_hba.conf"
if [ ! -f "${PG_HBA}" ]; then
  fail "pg_hba.conf not found at ${PG_HBA}"
else
  if HBA_AUDIT_MSG="$(python3 - "${PG_HBA}" <<'PY'
import ipaddress
import shlex
import sys
from pathlib import Path

hba_path = Path(sys.argv[1])
raw_lines = hba_path.read_text(encoding="utf-8").splitlines()

# Join backslash-continued lines per PostgreSQL HBA syntax
logical_lines = []
buf = ""
start_ln = 1
for idx, line in enumerate(raw_lines, start=1):
    if not buf:
        start_ln = idx
    if line.endswith("\\"):
        buf += line[:-1]
    else:
        buf += line
        logical_lines.append((start_ln, buf))
        buf = ""
if buf:
    logical_lines.append((start_ln, buf))

VALID_LOCAL_TYPES = {"local"}
VALID_HOST_TYPES = {"host", "hostssl", "hostnossl", "hostgssenc", "hostnogssenc"}
LOOPBACK_CIDRS = {
    ipaddress.ip_network("127.0.0.1/32"),
    ipaddress.ip_network("::1/128"),
}

rule_count = 0
errors = []

for ln, text in logical_lines:
    lex = shlex.shlex(text, posix=True)
    lex.whitespace_split = True
    lex.commenters = "#"
    try:
        tokens = list(lex)
    except ValueError as exc:
        errors.append(f"line {ln}: malformed quoting ({exc})")
        continue
    if not tokens:
        continue

    conn_type = tokens[0]
    if conn_type in {"include", "include_if_exists", "include_dir"}:
        errors.append(f"line {ln}: unverified directive '{conn_type}' disallowed")
        continue

    rule_count += 1
    if conn_type in VALID_LOCAL_TYPES:
        if len(tokens) < 4:
            errors.append(f"line {ln}: local rule requires at least 4 fields")
            continue
        _db, users, auth_method = tokens[1], tokens[2], tokens[3]
    elif conn_type in VALID_HOST_TYPES:
        if len(tokens) < 5:
            errors.append(f"line {ln}: {conn_type} rule requires at least 5 fields")
            continue
        _db, users, addr_tok = tokens[1], tokens[2], tokens[3]
        if "/" in addr_tok:
            try:
                net = ipaddress.ip_network(addr_tok, strict=True)
            except ValueError as exc:
                errors.append(f"line {ln}: invalid CIDR '{addr_tok}' ({exc})")
                continue
            auth_method = tokens[4]
        else:
            if len(tokens) < 6:
                errors.append(f"line {ln}: {conn_type} rule with non-CIDR address requires ip + mask + method")
                continue
            mask_tok = tokens[4]
            try:
                net = ipaddress.ip_network(f"{addr_tok}/{mask_tok}", strict=True)
            except ValueError as exc:
                errors.append(f"line {ln}: invalid ip/mask '{addr_tok} {mask_tok}' ({exc})")
                continue
            auth_method = tokens[5]
        if net not in LOOPBACK_CIDRS:
            errors.append(f"line {ln}: non-loopback address '{net}' disallowed")
    else:
        errors.append(f"line {ln}: unknown connection type '{conn_type}'")
        continue

    if auth_method != "scram-sha-256":
        errors.append(f"line {ln}: auth_method '{auth_method}' != 'scram-sha-256'")

    for u in users.split(","):
        if "sandbox" in u.lower():
            errors.append(f"line {ln}: sandbox user '{u}' must not appear in pg_hba.conf")

if rule_count == 0:
    errors.append("pg_hba.conf has 0 active rules")

if errors:
    for e in errors:
        print(e, file=sys.stderr)
    sys.exit(1)

print(f"pg_hba.conf full-field parser audit: {rule_count} rules, ALL scram-sha-256, loopback-only, 0 trust/peer/md5, 0 sandbox")
PY
  )"; then
    pass "${HBA_AUDIT_MSG}"
  else
    fail "pg_hba.conf full-field parser audit failed"
  fi
fi

# Prepare temporary chmod 600 PGPASSFILEs (cleaned up on EXIT; zero exported secrets)
TMP_PGPASS="$(mktemp)"
TMP_BAD_PGPASS="$(mktemp)"
cleanup() {
  rm -f "${TMP_PGPASS}" "${TMP_BAD_PGPASS}"
}
trap cleanup EXIT
chmod 600 "${TMP_PGPASS}" "${TMP_BAD_PGPASS}"

cat > "${TMP_PGPASS}" <<EOF
${PGHOST}:${PGPORT}:*:${PG_ADMIN_USER}:${PG_ADMIN_PASSWORD}
localhost:${PGPORT}:*:${PG_ADMIN_USER}:${PG_ADMIN_PASSWORD}
::1:${PGPORT}:*:${PG_ADMIN_USER}:${PG_ADMIN_PASSWORD}
*:${PGPORT}:*:${PG_ADMIN_USER}:${PG_ADMIN_PASSWORD}
${PGHOST}:${PGPORT}:*:${PG_APP_USER}:${PG_APP_PASSWORD}
::1:${PGPORT}:*:${PG_APP_USER}:${PG_APP_PASSWORD}
*:${PGPORT}:*:${PG_APP_USER}:${PG_APP_PASSWORD}
${PGHOST}:${PGPORT}:*:${PG_CTRL_USER}:${PG_CTRL_PASSWORD}
::1:${PGPORT}:*:${PG_CTRL_USER}:${PG_CTRL_PASSWORD}
*:${PGPORT}:*:${PG_CTRL_USER}:${PG_CTRL_PASSWORD}
EOF

BAD_PW_PROBE="invalid-probe-000"
cat > "${TMP_BAD_PGPASS}" <<EOF
*:${PGPORT}:*:*:${BAD_PW_PROBE}
EOF

psql_with_passfile() {
  local passfile="$1"
  shift
  env -u PGPASSWORD PGPASSFILE="${passfile}" "${PG_BIN}/psql" -w "$@"
}

# 3. Live PostgreSQL server, listen_addresses, and pg_hba_file_rules audit (P1-3, P1-4)
if ! "${PG_BIN}/pg_isready" -h "${PGHOST}" -p "${PGPORT}" -q; then
  echo "[FAIL] PostgreSQL 18 is not accepting connections on ${PGHOST}:${PGPORT}" >&2
  exit 1
fi
pass "pg_isready succeeded on ${PGHOST}:${PGPORT}"

PW_ENC="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -tAc "SHOW password_encryption;")"
if [ "${PW_ENC}" = "scram-sha-256" ]; then
  pass "SHOW password_encryption = scram-sha-256"
else
  fail "SHOW password_encryption = '${PW_ENC}' (expected scram-sha-256)"
fi

LISTEN_ADDRS="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -tAc "SHOW listen_addresses;")"
if python3 - "${LISTEN_ADDRS}" <<'PY'
import sys

raw = sys.argv[1].strip()
tokens = [t.strip() for t in raw.split(",") if t.strip()]
allowed = {"127.0.0.1", "localhost", "::1"}
if not tokens or any(t not in allowed for t in tokens):
    sys.exit(1)
PY
then
  pass "SHOW listen_addresses = '${LISTEN_ADDRS}' (loopback-only verified)"
else
  fail "SHOW listen_addresses = '${LISTEN_ADDRS}' allows non-loopback binding"
fi

HBA_ERRORS="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -tAc "SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL;")"
HBA_NON_SCRAM="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -tAc "SELECT count(*) FROM pg_hba_file_rules WHERE auth_method IS DISTINCT FROM 'scram-sha-256';")"
HBA_TRUST_PEER="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -tAc "SELECT count(*) FROM pg_hba_file_rules WHERE auth_method IN ('trust', 'peer');")"
HBA_SANDBOX="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -tAc "SELECT count(*) FROM pg_hba_file_rules WHERE array_to_string(user_name, ',') ILIKE '%sandbox%';")"
HBA_NON_LOOPBACK="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -tAc "
  SELECT count(*) FROM pg_hba_file_rules
  WHERE (address IS NOT NULL AND NOT (
    (address = '127.0.0.1' AND netmask = '255.255.255.255')
    OR (address = '::1' AND netmask = 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
  ))
  OR (type <> 'local' AND address IS NULL);
")"
HBA_TOTAL="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -tAc "SELECT count(*) FROM pg_hba_file_rules;")"

if [ "${HBA_ERRORS}" = "0" ] && [ "${HBA_NON_SCRAM}" = "0" ] && [ "${HBA_TRUST_PEER}" = "0" ] && [ "${HBA_SANDBOX}" = "0" ] && [ "${HBA_NON_LOOPBACK}" = "0" ] && [ "${HBA_TOTAL}" -gt 0 ]; then
  pass "pg_hba_file_rules live audit: ${HBA_TOTAL} rules, 0 errors, 0 non-scram, 0 trust/peer, 0 non-loopback, 0 sandbox"
else
  fail "pg_hba_file_rules live audit failed (total=${HBA_TOTAL}, errors=${HBA_ERRORS}, non_scram=${HBA_NON_SCRAM}, trust_peer=${HBA_TRUST_PEER}, non_loopback=${HBA_NON_LOOPBACK}, sandbox=${HBA_SANDBOX})"
fi

# Verify all 3 roles have SCRAM-SHA-256 verifier hashes and app/ctrl are non-superusers
BAD_HASHES="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -tAc "
  SELECT count(*) FROM pg_authid
  WHERE rolname IN ('${PG_ADMIN_USER}', '${PG_APP_USER}', '${PG_CTRL_USER}')
    AND (rolpassword IS NULL OR rolpassword NOT LIKE 'SCRAM-SHA-256\$%');
")"
if [ "${BAD_HASHES}" = "0" ]; then
  pass "pg_authid verifies SCRAM-SHA-256 verifier hash for ${PG_ADMIN_USER}, ${PG_APP_USER}, ${PG_CTRL_USER}"
else
  fail "pg_authid found ${BAD_HASHES} role(s) without SCRAM-SHA-256 hash"
fi

PRIV_LEAK="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -tAc "
  SELECT count(*) FROM pg_roles
  WHERE rolname IN ('${PG_APP_USER}', '${PG_CTRL_USER}')
    AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication);
")"
if [ "${PRIV_LEAK}" = "0" ]; then
  pass "Roles ${PG_APP_USER} and ${PG_CTRL_USER} are non-superuser least-privilege roles"
else
  fail "Elevated privileges detected on ${PG_APP_USER} or ${PG_CTRL_USER}"
fi

# 4. Positive auth & timeout verification (IPv4, IPv6, Unix socket)
for db in "${PG_DB_DEV}" "${PG_DB_TEST}"; do
  APP_WHO="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_APP_USER}" -d "${db}" -tAc "SELECT current_user || '@' || current_database();")"
  if [ "${APP_WHO}" = "${PG_APP_USER}@${db}" ]; then
    pass "Positive SCRAM auth (IPv4): ${PG_APP_USER} connected to ${db} via ${PGHOST}:${PGPORT}"
  else
    fail "Positive SCRAM auth (IPv4) failed for ${PG_APP_USER} on ${db}"
  fi

  CTRL_CHECK="$(psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_CTRL_USER}" -d "${db}" -tAc "SELECT current_user || '|' || current_setting('lock_timeout') || '|' || current_setting('statement_timeout');")"
  if [ "${CTRL_CHECK}" = "${PG_CTRL_USER}|150ms|500ms" ]; then
    pass "Positive SCRAM auth + timeouts (IPv4): ${PG_CTRL_USER} on ${db} (lock_timeout=150ms, statement_timeout=500ms)"
  else
    fail "Control role check failed on ${db}: got '${CTRL_CHECK}' (expected '${PG_CTRL_USER}|150ms|500ms')"
  fi
done

APP_V6="$(psql_with_passfile "${TMP_PGPASS}" -h "::1" -p "${PGPORT}" -U "${PG_APP_USER}" -d "${PG_DB_DEV}" -tAc "SELECT current_user;")"
if [ "${APP_V6}" = "${PG_APP_USER}" ]; then
  pass "Positive SCRAM auth (IPv6 ::1): ${PG_APP_USER} connected to ${PG_DB_DEV}"
else
  fail "Positive SCRAM auth (IPv6 ::1) failed for ${PG_APP_USER}"
fi

SOCK_WHO="$(psql_with_passfile "${TMP_PGPASS}" -p "${PGPORT}" -U "${PG_APP_USER}" -d "${PG_DB_DEV}" -tAc "SELECT current_user;")"
if [ "${SOCK_WHO}" = "${PG_APP_USER}" ]; then
  pass "Positive SCRAM auth via local Unix socket for ${PG_APP_USER}"
else
  fail "Positive SCRAM auth via local Unix socket failed for ${PG_APP_USER}"
fi

# Verify env URL entries parse cleanly and match configured endpoints (without printing secrets)
python3 - "${ENV_FILE}" "${PGHOST}" "${PGPORT}" "${PG_APP_USER}" "${PG_CTRL_USER}" "${PG_DB_DEV}" "${PG_DB_TEST}" <<'PY'
import sys
from urllib.parse import urlparse

env_path, host, port, app_user, ctrl_user, db_dev, db_test = sys.argv[1:8]
vals = {}
with open(env_path, "r", encoding="utf-8") as fh:
    for line in fh:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        vals[k] = v

expected = {
    "DATABASE_URL": (app_user, host, int(port), f"/{db_dev}"),
    "DATABASE_URL_TEST": (app_user, host, int(port), f"/{db_test}"),
    "CONTROL_DATABASE_URL": (ctrl_user, host, int(port), f"/{db_dev}"),
    "CONTROL_DATABASE_URL_TEST": (ctrl_user, host, int(port), f"/{db_test}"),
}

for key, (u, h, p, path) in expected.items():
    raw = vals.get(key, "")
    parsed = urlparse(raw)
    if (parsed.scheme, parsed.username, parsed.hostname, parsed.port, parsed.path) != ("postgresql", u, h, p, path) or not parsed.password:
        print(f"[FAIL] {key} in pg-dev.env is malformed or mismatched", file=sys.stderr)
        sys.exit(1)
print("[PASS] DATABASE_URL / DATABASE_URL_TEST / CONTROL_DATABASE_URL / CONTROL_DATABASE_URL_TEST verified (redacted)")
PY

# Verify least privilege: opcorbit_ctrl cannot create tables in public schema
if psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_CTRL_USER}" -d "${PG_DB_TEST}" -c "CREATE TABLE _least_priv_probe (id int);" >/dev/null 2>&1; then
  psql_with_passfile "${TMP_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d "${PG_DB_TEST}" -c "DROP TABLE IF EXISTS _least_priv_probe;" >/dev/null 2>&1 || true
  fail "Least-privilege check FAILED: ${PG_CTRL_USER} was able to CREATE TABLE in public schema"
else
  pass "Least-privilege check: ${PG_CTRL_USER} denied CREATE TABLE in public schema"
fi

# 5. Negative auth verification (IPv4 + IPv6 ::1 + Unix socket; MUST ALL FAIL)
expect_reject() {
  local label="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    fail "Negative check FAILED (unexpectedly accepted): ${label}"
  else
    pass "Negative check REJECTED as expected: ${label}"
  fi
}

# IPv4 no-password
expect_reject "IPv4 TCP no-password login as ${PG_APP_USER}" \
  psql_with_passfile /dev/null -h "${PGHOST}" -p "${PGPORT}" -U "${PG_APP_USER}" -d "${PG_DB_DEV}" -c "SELECT 1;"

expect_reject "IPv4 TCP no-password login as ${PG_CTRL_USER}" \
  psql_with_passfile /dev/null -h "${PGHOST}" -p "${PGPORT}" -U "${PG_CTRL_USER}" -d "${PG_DB_DEV}" -c "SELECT 1;"

expect_reject "IPv4 TCP no-password login as ${PG_ADMIN_USER}" \
  psql_with_passfile /dev/null -h "${PGHOST}" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -c "SELECT 1;"

# IPv6 ::1 no-password (P1-8)
expect_reject "IPv6 ::1 no-password login as ${PG_APP_USER}" \
  psql_with_passfile /dev/null -h "::1" -p "${PGPORT}" -U "${PG_APP_USER}" -d "${PG_DB_DEV}" -c "SELECT 1;"

expect_reject "IPv6 ::1 no-password login as ${PG_CTRL_USER}" \
  psql_with_passfile /dev/null -h "::1" -p "${PGPORT}" -U "${PG_CTRL_USER}" -d "${PG_DB_DEV}" -c "SELECT 1;"

expect_reject "IPv6 ::1 no-password login as ${PG_ADMIN_USER}" \
  psql_with_passfile /dev/null -h "::1" -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -c "SELECT 1;"

# Unix socket no-password
expect_reject "Unix socket no-password login as ${PG_ADMIN_USER}" \
  psql_with_passfile /dev/null -p "${PGPORT}" -U "${PG_ADMIN_USER}" -d postgres -c "SELECT 1;"

# IPv4 wrong-password (via temp PGPASSFILE, no PGPASSWORD env)
expect_reject "IPv4 TCP wrong-password login as ${PG_APP_USER}" \
  psql_with_passfile "${TMP_BAD_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_APP_USER}" -d "${PG_DB_DEV}" -c "SELECT 1;"

expect_reject "IPv4 TCP wrong-password login as ${PG_CTRL_USER}" \
  psql_with_passfile "${TMP_BAD_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "${PG_CTRL_USER}" -d "${PG_DB_DEV}" -c "SELECT 1;"

# IPv6 ::1 wrong-password (P1-8)
expect_reject "IPv6 ::1 wrong-password login as ${PG_APP_USER}" \
  psql_with_passfile "${TMP_BAD_PGPASS}" -h "::1" -p "${PGPORT}" -U "${PG_APP_USER}" -d "${PG_DB_DEV}" -c "SELECT 1;"

expect_reject "IPv6 ::1 wrong-password login as ${PG_CTRL_USER}" \
  psql_with_passfile "${TMP_BAD_PGPASS}" -h "::1" -p "${PGPORT}" -U "${PG_CTRL_USER}" -d "${PG_DB_DEV}" -c "SELECT 1;"

# Sandbox user login rejected
expect_reject "IPv4 TCP login attempt as sandbox user _opcorbit_sandbox" \
  psql_with_passfile "${TMP_BAD_PGPASS}" -h "${PGHOST}" -p "${PGPORT}" -U "_opcorbit_sandbox" -d "${PG_DB_DEV}" -c "SELECT 1;"

if [ "${FAILURES}" -gt 0 ]; then
  echo "[pg-verify-scram] FAILED with ${FAILURES} error(s)" >&2
  exit 1
fi

echo "[pg-verify-scram] ALL CHECKS PASSED"
