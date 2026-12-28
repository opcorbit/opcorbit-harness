#!/usr/bin/env bash
set -euo pipefail

# macos-host environment audit for opcorbit-harness (Role J).
# Verifies required toolchain versions, PostgreSQL 18, sandbox-exec, and host resources.

REQUIRED_FAILURES=0
WARNINGS=0

ok()   { echo "[OK]   $1"; }
warn() { echo "[WARN] $1"; WARNINGS=$((WARNINGS + 1)); }
err()  { echo "[FAIL] $1" >&2; REQUIRED_FAILURES=$((REQUIRED_FAILURES + 1)); }

echo "=== Host & OS ==="
echo "hostname: $(hostname)"
echo "kernel:   $(uname -srm)"
echo "macos:    $(sw_vers -productName) $(sw_vers -productVersion) ($(sw_vers -buildVersion))"

echo ""
echo "=== Toolchain ==="

# 1. Node 24.x
if command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
  NODE_VER="$(node -v)"
  if [[ "${NODE_VER}" == v24.* ]]; then
    ok "node ${NODE_VER} (${NODE_BIN})"
  else
    err "node ${NODE_VER} (${NODE_BIN}) — expected v24.x"
  fi
else
  err "node not found in PATH"
fi

# 2. pnpm (handle Corepack shim shadowing /opt/homebrew/bin/pnpm)
RESOLVED_PNPM="$(command -v pnpm || true)"
BREW_PNPM="/opt/homebrew/bin/pnpm"
if [ -x "${BREW_PNPM}" ]; then
  PNPM_VER="$("${BREW_PNPM}" -v)"
  if [ "${RESOLVED_PNPM}" != "${BREW_PNPM}" ] && [ -n "${RESOLVED_PNPM}" ]; then
    PNPM_TARGET="$(readlink "${RESOLVED_PNPM}" 2>/dev/null || true)"
    if [[ "${PNPM_TARGET}" == *corepack* ]]; then
      warn "PATH shadowing detected: '${RESOLVED_PNPM}' -> '${PNPM_TARGET}' shadows '${BREW_PNPM}' (${PNPM_VER}); prepend /opt/homebrew/bin before /opt/homebrew/opt/node@24/bin or set packageManager in package.json"
    fi
  fi
  if [[ "${PNPM_VER}" == 10.* ]]; then
    ok "pnpm ${PNPM_VER} (${BREW_PNPM})"
  else
    warn "pnpm ${PNPM_VER} (${BREW_PNPM}) — expected 10.33.3"
  fi
elif [ -n "${RESOLVED_PNPM}" ]; then
  PNPM_VER="$(COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm -v 2>/dev/null || echo unknown)"
  ok "pnpm ${PNPM_VER} (${RESOLVED_PNPM})"
else
  err "pnpm not found"
fi

# 3. git
if command -v git >/dev/null 2>&1; then
  ok "$(git --version)"
else
  err "git not found"
fi

# 4. gh & auth
if command -v gh >/dev/null 2>&1; then
  GH_VER="$(gh --version | head -n 1)"
  if gh auth status >/dev/null 2>&1; then
    GH_USER="$(gh api user -q .login 2>/dev/null || echo authenticated)"
    ok "${GH_VER} (auth: logged in as ${GH_USER})"
  else
    warn "${GH_VER} (not authenticated)"
  fi
else
  warn "gh CLI not found"
fi

# 5. gitleaks
if command -v gitleaks >/dev/null 2>&1; then
  ok "gitleaks $(gitleaks version)"
else
  err "gitleaks not found"
fi

# 6. Playwright / browsers (informational at M0 preflight)
PW_CACHE="${HOME}/Library/Caches/ms-playwright"
if command -v playwright >/dev/null 2>&1 || [ -d "${PW_CACHE}" ]; then
  ok "playwright detected (cache: ${PW_CACHE})"
else
  warn "playwright CLI / ${PW_CACHE} not installed yet (Google Chrome present: $([ -d '/Applications/Google Chrome.app' ] && echo yes || echo no))"
fi

echo ""
echo "=== PostgreSQL 18 ==="
PG_PREFIX="${PG_PREFIX:-/opt/homebrew/opt/postgresql@18}"
PG_BIN="${PG_PREFIX}/bin"
if [ -x "${PG_BIN}/postgres" ]; then
  ok "$("${PG_BIN}/postgres" --version) (${PG_PREFIX})"
  if "${PG_BIN}/pg_isready" -h 127.0.0.1 -p 5432 -q 2>/dev/null; then
    ok "PostgreSQL 18 accepting connections on 127.0.0.1:5432"
  else
    warn "PostgreSQL 18 is installed but not listening on 127.0.0.1:5432 (run scripts/local/pg-bootstrap.sh)"
  fi
else
  err "PostgreSQL 18 not found at ${PG_PREFIX}"
fi

echo ""
echo "=== Sandbox (G01) ==="
if [ -x "/usr/bin/sandbox-exec" ]; then
  ok "macOS Seatbelt available (/usr/bin/sandbox-exec)"
else
  err "/usr/bin/sandbox-exec not found"
fi

if id "_opcorbit_sandbox" >/dev/null 2>&1; then
  ok "Low-privilege OS sandbox user _opcorbit_sandbox exists ($(id _opcorbit_sandbox))"
elif id "opcorbit_sandbox" >/dev/null 2>&1; then
  ok "Low-privilege OS sandbox user opcorbit_sandbox exists ($(id opcorbit_sandbox))"
else
  warn "Dedicated OS sandbox user (_opcorbit_sandbox) not yet created (requires interactive sudo; see docs/setup/macos-local-setup.md)"
fi

echo ""
echo "=== Resources (RAM & Disk) ==="
MEM_BYTES="$(sysctl -n hw.memsize)"
MEM_GB="$((MEM_BYTES / 1024 / 1024 / 1024))"
PAGE_SIZE="$(pagesize)"
PAGES_FREE="$(vm_stat | awk '/Pages free:/ {gsub(/\./,"",$3); print $3}')"
PAGES_INACTIVE="$(vm_stat | awk '/Pages inactive:/ {gsub(/\./,"",$3); print $3}')"
PAGES_SPEC="$(vm_stat | awk '/Pages speculative:/ {gsub(/\./,"",$3); print $3}')"
AVAIL_MB="$(( (PAGES_FREE + PAGES_INACTIVE + PAGES_SPEC) * PAGE_SIZE / 1024 / 1024 ))"
DISK_AVAIL="$(df -h /System/Volumes/Data | awk 'NR==2 {print $4 " free of " $2 " (" $5 " used)"}')"
ok "RAM: ${MEM_GB} GiB total (~${AVAIL_MB} MiB free+inactive+speculative)"
ok "Disk (/System/Volumes/Data): ${DISK_AVAIL}"

echo ""
if [ "${REQUIRED_FAILURES}" -gt 0 ]; then
  echo "[env-check] FAILED (${REQUIRED_FAILURES} required failures, ${WARNINGS} warnings)" >&2
  exit 1
fi

echo "[env-check] PASS (0 required failures, ${WARNINGS} warnings)"
