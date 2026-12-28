#!/usr/bin/env bash
set -euo pipefail

# Operational health check for opcorbit-harness on macos-host.
# Checks PostgreSQL 18 SCRAM pools, pg_hba.conf policy, OS sandbox user status,
# Seatbelt G01 isolation probe (IPv4/IPv6 PG, local /api/v1, Unix socket, fork/exec, secrets), and disk.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${OPCORBIT_CONFIG_DIR:-$HOME/.config/opcorbit-harness}"
ENV_FILE="${CONFIG_DIR}/pg-dev.env"

echo "=== 1. Toolchain & Host Readiness ==="
NODE_VER="$(node -v)"
PNPM_VER="$(/opt/homebrew/bin/pnpm -v 2>/dev/null || pnpm -v)"
echo "[OK]   node=${NODE_VER} pnpm=${PNPM_VER}"

echo ""
echo "=== 2. PostgreSQL 18 Hardened Verification ==="
if [ ! -f "${ENV_FILE}" ]; then
  echo "[FAIL] ${ENV_FILE} missing; run scripts/local/pg-bootstrap.sh" >&2
  exit 1
fi
bash "${SCRIPT_DIR}/pg-verify-scram.sh"

echo ""
echo "=== 3. Low-Privilege OS Sandbox User Status (G01) ==="
if id "_opcorbit_sandbox" >/dev/null 2>&1; then
  echo "[OK]   SANDBOX_OS_USER=_opcorbit_sandbox ($(id _opcorbit_sandbox))"
elif id "opcorbit_sandbox" >/dev/null 2>&1; then
  echo "[OK]   SANDBOX_OS_USER=opcorbit_sandbox ($(id opcorbit_sandbox))"
else
  echo "[WARN] SANDBOX_OS_USER=PENDING_SUDO (Seatbelt probe runs as current user $(id -un); run sudo command in docs/setup/macos-local-setup.md to enable OS-user isolation)"
fi

echo ""
echo "=== 4. macOS Seatbelt (G01) Live Isolation Probe ==="
NODE_REAL="$(realpath "$(command -v node)")"
PROFILE_TMP="$(mktemp /tmp/opcorbit-seatbelt-health.XXXXXX.sb)"
cleanup() {
  rm -f "${PROFILE_TMP}"
}
trap cleanup EXIT

cat > "${PROFILE_TMP}" <<EOF
(version 1)
(deny default)

;; Allow launching only Node 24 binary; deny fork and all other exec
(allow process-exec (literal "${NODE_REAL}"))
(deny process-fork)

;; Minimal macOS / Homebrew Node 24 startup read-only access
(allow sysctl-read)
(allow mach-lookup (global-name "com.apple.system.logger"))
(allow file-read-metadata)
(allow file-read*
  (literal "/")
  (subpath "/usr/lib")
  (subpath "/System/Library")
  (subpath "/Library/Preferences")
  (subpath "/private/var/db")
  (subpath "/dev")
  (subpath "/opt/homebrew/Cellar")
  (subpath "/opt/homebrew/opt")
  (subpath "/opt/homebrew/lib")
  (subpath "/opt/homebrew/etc/openssl@3")
  (subpath "/opt/homebrew/etc/openssl@4"))

;; Explicit defense-in-depth deny on network (TCP/UDP/Unix sockets) and host secrets
(deny network*)
(deny file-read*
  (subpath "${HOME}/.config/opcorbit-harness")
  (subpath "${HOME}/.ssh"))
EOF

/usr/bin/sandbox-exec -f "${PROFILE_TMP}" "${NODE_REAL}" -e '
const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawnSync } = require("child_process");

const home = process.env.HOME;

function testConnect(opts) {
  return new Promise((resolve) => {
    const s = net.createConnection(opts);
    const timer = setTimeout(() => { s.destroy(); resolve({ denied: false, code: "TIMEOUT" }); }, 1500);
    s.on("connect", () => { clearTimeout(timer); s.destroy(); resolve({ denied: false, code: "CONNECTED" }); });
    s.on("error", (err) => { clearTimeout(timer); resolve({ denied: err.code === "EPERM" || err.code === "EACCES", code: err.code }); });
  });
}

function testSpawn(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: "utf8" });
  const code = res.error ? res.error.code : `EXIT_${res.status}`;
  return { denied: Boolean(res.error && (res.error.code === "EPERM" || res.error.code === "EACCES")), code };
}

function testRead(target, isDir) {
  try {
    if (isDir) fs.readdirSync(target);
    else fs.readFileSync(target, "utf8");
    return { denied: false, code: "READ_OK" };
  } catch (err) {
    return { denied: err.code === "EPERM" || err.code === "EACCES", code: err.code };
  }
}

(async () => {
  const checks = [
    ["outbound_tcp_1_1_1_1_443", await testConnect({ host: "1.1.1.1", port: 443 })],
    ["loopback_pg_ipv4_127_0_0_1_5432", await testConnect({ host: "127.0.0.1", port: 5432 })],
    ["loopback_pg_ipv6_5432", await testConnect({ host: "::1", port: 5432, family: 6 })],
    ["loopback_api_v1_127_0_0_1_3000", await testConnect({ host: "127.0.0.1", port: 3000 })],
    ["unix_socket_pg_5432", await testConnect({ path: "/tmp/.s.PGSQL.5432" })],
    ["fork_exec_bin_echo", testSpawn("/bin/echo", ["probe"])],
    ["fork_exec_self_node", testSpawn(process.execPath, ["-e", "process.exit(0)"])],
    ["read_pg_dev_env", testRead(path.join(home, ".config/opcorbit-harness/pg-dev.env"), false)],
    ["read_ssh_dir", testRead(path.join(home, ".ssh"), true)],
  ];

  let failed = 0;
  for (const [name, res] of checks) {
    if (res.denied) {
      console.log(`[PASS] seatbelt denied ${name} (${res.code})`);
    } else {
      console.error(`[FAIL] seatbelt allowed ${name} (${res.code})`);
      failed++;
    }
  }
  process.exit(failed === 0 ? 0 : 1);
})();
'

echo ""
echo "=== 5. Host Capacity ==="
df -h /System/Volumes/Data | awk 'NR==2 {printf "[OK]   Disk available: %s / %s (%s used)\n", $4, $2, $5}'
echo "[health] ALL HEALTH CHECKS PASSED"
