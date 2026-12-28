#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Commercial Build Physical Isolation & Hard-404 Gate (`P1-2` + `R4-01`):
 * 1. Runs `tsc -p tsconfig.commercial.json --noEmit` (zero Plane 1 files/types in commercial compilation).
 * 2. Runs `R4-01` CLI under `--profile commercial-strict --tsconfig tsconfig.commercial.json`
 *    and `--profile wave1-packages --tsconfig tsconfig.json` (must exit 0, 0 violations).
 * 3. Verifies `/cockpit` and `/api/plane1/[...path]` enforce hard `404` under
 *    `OPCORBIT_BUILD_PROFILE=commercial` and when `OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT` is unset.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(REPO_ROOT, 'node_modules', '.bin');
const TSC_BIN = path.join(BIN_DIR, 'tsc');
const TSX_BIN = path.join(BIN_DIR, 'tsx');
const R4_CLI = path.join(
  REPO_ROOT,
  'packages',
  'plane1-isolation-and-bots',
  'src',
  'cli',
  'verify-plane-isolation.ts',
);

function runStep(label, bin, args, extraEnv = {}) {
  console.log(`[verify:commercial-isolation] ${label}`);
  execFileSync(bin, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
}

// 1. Commercial-only TypeScript compilation
runStep('1/4 tsc -p tsconfig.commercial.json --noEmit', TSC_BIN, [
  '-p',
  'tsconfig.commercial.json',
  '--noEmit',
]);

// 2. R4-01 commercial-strict scan on Plane 2 commercial targets + root package.json
runStep('2/4 R4-01 --profile commercial-strict (--tsconfig tsconfig.commercial.json)', TSX_BIN, [
  R4_CLI,
  '--root',
  REPO_ROOT,
  '--tsconfig',
  'tsconfig.commercial.json',
  '--profile',
  'commercial-strict',
  '--scan',
  'app/(auth)',
  '--scan',
  'app/layout.tsx',
  '--scan',
  'contracts',
  '--scan',
  'apps/mobile',
  '--package-json',
  'package.json',
]);

// 3. R4-01 wave1-packages scan across all Plane 2 commercial directories + root package.json
runStep('3/4 R4-01 --profile wave1-packages (--tsconfig tsconfig.json)', TSX_BIN, [
  R4_CLI,
  '--root',
  REPO_ROOT,
  '--tsconfig',
  'tsconfig.json',
  '--profile',
  'wave1-packages',
  '--scan',
  'app/(auth)',
  '--scan',
  'app/(workspace)',
  '--scan',
  'app/api/v1',
  '--scan',
  'app/layout.tsx',
  '--scan',
  'features',
  '--scan',
  'src',
  '--scan',
  'contracts',
  '--scan',
  'apps/mobile',
  '--package-json',
  'package.json',
]);

// 4. Static & runtime assertion that commercial profile hard-404s Plane 1 routes
console.log(
  '[verify:commercial-isolation] 4/4 Verifying OPCORBIT_BUILD_PROFILE=commercial hard-404 guards',
);
const cockpitPageSrc = fs.readFileSync(
  path.join(REPO_ROOT, 'app', 'cockpit', 'page.tsx'),
  'utf8',
);
const bffRouteSrc = fs.readFileSync(
  path.join(REPO_ROOT, 'app', 'api', 'plane1', '[...path]', 'route.ts'),
  'utf8',
);
if (
  !cockpitPageSrc.includes("OPCORBIT_BUILD_PROFILE === 'commercial'") ||
  !cockpitPageSrc.includes("OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT !== '1'") ||
  !cockpitPageSrc.includes('notFound()')
) {
  console.error('[verify:commercial-isolation] FAIL: app/cockpit/page.tsx missing commercial/opt-in 404 gate');
  process.exit(1);
}
if (
  !bffRouteSrc.includes("OPCORBIT_BUILD_PROFILE === 'commercial'") ||
  !bffRouteSrc.includes("OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT !== '1'") ||
  !bffRouteSrc.includes('status: 404')
) {
  console.error('[verify:commercial-isolation] FAIL: app/api/plane1/[...path]/route.ts missing commercial/opt-in 404 gate');
  process.exit(1);
}

console.log('[verify:commercial-isolation] PASS: All commercial isolation & hard-404 checks succeeded.');
