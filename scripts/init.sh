#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[init] opcorbit-harness bootstrap check at $ROOT_DIR"
node -v
if command -v pnpm >/dev/null 2>&1; then
  pnpm -v || true
fi

# 1. Verify flat v0.11 x RC8 layout (packages/ reserved ONLY for R4-01 isolated packages/plane1-*; apps/ reserved ONLY for native desktop & mobile lanes)
if [ -d "packages" ]; then
  for entry in packages/*; do
    [ -e "$entry" ] || continue
    case "$entry" in
      packages/plane1-*) ;;
      *)
        echo "[init] ERROR: Unauthorized legacy directory under packages/: $entry (only R4-01 isolated packages/plane1-* allowed)" >&2
        exit 1
        ;;
    esac
  done
fi
if [ -d "apps" ]; then
  for entry in apps/*; do
    [ -e "$entry" ] || continue
    case "$entry" in
      apps/desktop|apps/mobile) ;;
      *)
        echo "[init] ERROR: Unauthorized directory under apps/: $entry (only apps/desktop and apps/mobile allowed)" >&2
        exit 1
        ;;
    esac
  done
fi

# 2. Verify thin governance entry docs & core code/schema contracts exist
node -e "
const fs = require('fs');
const required = [
  'AGENTS.md',
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'BETS.md',
  'docs/engineering-os.md',
  'docs/setup/macos-local-setup.md',
  'work/_templates/intent.md',
  'work/_templates/spec.md',
  'contracts/index.ts',
  'contracts/design-tokens.ts',
  'db/schema/index.ts',
  'db/migrations/0000_f0_init.sql',
  'db/pools.ts'
];
for (const f of required) {
  if (!fs.existsSync(f)) {
    console.error('[init] MISSING:', f);
    process.exit(1);
  }
}
console.log('[init] thin entry docs and core contracts verified');
"

# 3. Verify CLAUDE.md symlink resolves directly to AGENTS.md & Engineering OS gate passes
if [ ! -L "CLAUDE.md" ] || [ ! -e "CLAUDE.md" ] || [ "$(readlink CLAUDE.md)" != "AGENTS.md" ]; then
  echo "[init] ERROR: CLAUDE.md must be a symlink pointing directly to AGENTS.md" >&2
  exit 1
fi
node scripts/check-engineering-os.mjs

# 4. Verify zero leaked secrets if gitleaks is installed
if command -v gitleaks >/dev/null 2>&1; then
  if [ -e ".git" ]; then
    gitleaks detect --source . --redact --no-banner
  else
    gitleaks detect --no-git --source . --redact --no-banner
  fi
fi

echo "[init] ALL GREEN"
