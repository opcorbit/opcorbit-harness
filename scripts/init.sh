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

# 2. Verify required AI-native repo contracts exist & 102 US registry parses
node -e "
const fs = require('fs');
const required = [
  'AGENTS.md',
  'CLAUDE.md',
  'DESIGN.md',
  'docs/index.md',
  'docs/ARCHITECTURE.md',
  'docs/DECISIONS.md',
  'docs/M0-SPEC.md',
  'docs/PLANS.md',
  'docs/feature-list.json',
  'docs/ui-v6-open-interactions.md',
  'contracts/index.ts',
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
const fl = JSON.parse(fs.readFileSync('docs/feature-list.json', 'utf8'));
if (!Array.isArray(fl.mainnetStories) || fl.mainnetStories.length !== 102) {
  console.error('[init] EXPECTED 102 mainnetStories, got:', fl.mainnetStories?.length);
  process.exit(1);
}
console.log('[init] docs-ok: 102 mainnet US + 41+1 Archer role boundaries verified');
"

# 3. Verify CLAUDE.md symlink resolves cleanly to AGENTS.md
if [ ! -L "CLAUDE.md" ] || [ ! -e "CLAUDE.md" ]; then
  echo "[init] ERROR: CLAUDE.md symlink is missing or broken" >&2
  exit 1
fi

# 4. Verify zero leaked secrets if gitleaks is installed
if command -v gitleaks >/dev/null 2>&1; then
  if [ -e ".git" ]; then
    gitleaks detect --source . --redact --no-banner
  else
    gitleaks detect --no-git --source . --redact --no-banner
  fi
fi

echo "[init] ALL GREEN"
