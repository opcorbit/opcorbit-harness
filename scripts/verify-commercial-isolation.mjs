#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Commercial Build Physical Isolation & Hard-404 Gate (`P1-2` + `P1-05` + `R4-01`):
 * 1. Runs `tsc -p tsconfig.commercial.json --noEmit` (zero Plane 1 files/types in commercial compilation).
 * 2. Runs `R4-01` CLI under `--profile commercial-strict --tsconfig tsconfig.commercial.json`
 *    and `--profile wave1-packages --tsconfig tsconfig.json` (must exit 0, 0 violations).
 * 3. Programmatically verifies Next 16 production config under `OPCORBIT_BUILD_PROFILE=commercial`:
 *    - `loadConfig(PHASE_PRODUCTION_BUILD, REPO_ROOT)` selects `tsconfig.commercial.json`
 *    - `loadJsConfig` resolves ZERO `@opcorbit/plane1-*` path aliases
 *    - `findPageFile` resolves `null` for `/cockpit/page`, `/cockpit/layout`, and `/api/plane1/[...path]/route`
 *    - Live runtime invocation of `route.plane1.ts` `GET`/`POST` returns `404` under `OPCORBIT_BUILD_PROFILE=commercial`
 *    - If `.next/server/app-paths-manifest.json` exists and `OPCORBIT_BUILD_PROFILE=commercial` is active,
 *      verifies ZERO `/cockpit` or `/api/plane1` entries in the built manifest.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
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
runStep('1/5 tsc -p tsconfig.commercial.json --noEmit', TSC_BIN, [
  '-p',
  'tsconfig.commercial.json',
  '--noEmit',
]);

// 2. R4-01 commercial-strict scan on Plane 2 commercial targets + root package.json
runStep(
  '2/5 R4-01 --profile commercial-strict (--tsconfig tsconfig.commercial.json)',
  TSX_BIN,
  [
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
  ],
);

// 3. R4-01 wave1-packages scan across all Plane 2 commercial directories + root package.json
runStep('3/5 R4-01 --profile wave1-packages (--tsconfig tsconfig.json)', TSX_BIN, [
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

// 4. Programmatic Next 16 production build-input isolation verification (P1-05)
console.log(
  '[verify:commercial-isolation] 4/5 Programmatic Next 16 loadConfig / loadJsConfig / findPageFile isolation check',
);
const nextProbeScript = `
const path = require('node:path');
const { PHASE_PRODUCTION_BUILD } = require('next/constants');
const loadConfig = require('next/dist/server/config').default;
const loadJsConfig = require('next/dist/build/load-jsconfig').default;
const { findPageFile } = require('next/dist/server/lib/find-page-file');
(async () => {
  const cwd = process.cwd();
  const cfg = await loadConfig(PHASE_PRODUCTION_BUILD, cwd);
  if (cfg.typescript?.tsconfigPath !== 'tsconfig.commercial.json') {
    throw new Error('Expected tsconfigPath=tsconfig.commercial.json, got: ' + cfg.typescript?.tsconfigPath);
  }
  const jsCfg = await loadJsConfig(cwd, cfg);
  const paths = jsCfg?.jsConfig?.compilerOptions?.paths || {};
  const plane1Aliases = Object.keys(paths).filter((k) => k.includes('plane1'));
  if (plane1Aliases.length !== 0) {
    throw new Error('Commercial tsconfig leaked plane1 aliases: ' + JSON.stringify(plane1Aliases));
  }
  if (Array.isArray(cfg.transpilePackages) && cfg.transpilePackages.some((p) => String(p).includes('plane1'))) {
    throw new Error('Commercial transpilePackages leaked plane1 packages');
  }
  const appDir = path.join(cwd, 'app');
  for (const route of ['/cockpit/page', '/cockpit/layout', '/api/plane1/[...path]/route']) {
    const found = await findPageFile(appDir, route, cfg.pageExtensions, true);
    if (found !== null) {
      throw new Error('Commercial Next App Router still discovered Plane 1 route ' + route + ' -> ' + found);
    }
  }
  console.log('[verify:commercial-isolation] Next 16 commercial build-input verified: tsconfig.commercial.json, 0 plane1 aliases, 0 discovered Plane 1 routes.');
})().catch((err) => {
  console.error('[verify:commercial-isolation] FAIL:', err);
  process.exit(1);
});
`;
execFileSync(process.execPath, ['-e', nextProbeScript], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
  env: { ...process.env, OPCORBIT_BUILD_PROFILE: 'commercial' },
});

// 5. Runtime defense-in-depth hard-404 execution check (+ commercial manifest check if present)
console.log(
  '[verify:commercial-isolation] 5/5 Executing runtime hard-404 guard under OPCORBIT_BUILD_PROFILE=commercial',
);
const runtime404Script = `
import { NextRequest } from 'next/server';
import { GET, POST, PUT, PATCH, DELETE, OPTIONS } from './app/api/plane1/[...path]/route.plane1.ts';

(async () => {
  process.env.OPCORBIT_BUILD_PROFILE = 'commercial';
  process.env.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT = '1';

  const ctx = { params: Promise.resolve({ path: ['health'] }) };
  for (const [name, fn] of [
    ['GET', GET],
    ['POST', POST],
    ['PUT', PUT],
    ['PATCH', PATCH],
    ['DELETE', DELETE],
    ['OPTIONS', OPTIONS],
  ] as const) {
    const req = new NextRequest('http://127.0.0.1:3000/api/plane1/health', {
      method: name,
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
    });
    const res = await fn(req, ctx);
    if (res.status !== 404) {
      throw new Error('Expected 404 for ' + name + ' under commercial profile, got ' + res.status);
    }
  }
  console.log('[verify:commercial-isolation] Runtime hard-404 verified across GET/POST/PUT/PATCH/DELETE/OPTIONS.');
})().catch((err) => {
  console.error('[verify:commercial-isolation] FAIL:', err);
  process.exit(1);
});
`;
execFileSync(TSX_BIN, ['-e', runtime404Script], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
  env: {
    ...process.env,
    OPCORBIT_BUILD_PROFILE: 'commercial',
    OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT: '1',
  },
});

const manifestPath = path.join(
  REPO_ROOT,
  '.next',
  'server',
  'app-paths-manifest.json',
);
if (
  process.env.OPCORBIT_BUILD_PROFILE === 'commercial' &&
  fs.existsSync(manifestPath)
) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const leaked = Object.keys(manifest).filter(
    (k) => k.includes('cockpit') || k.includes('plane1'),
  );
  if (leaked.length > 0) {
    console.error(
      '[verify:commercial-isolation] FAIL: commercial .next manifest leaked Plane 1 routes:',
      leaked,
    );
    process.exit(1);
  }
  console.log(
    `[verify:commercial-isolation] Commercial .next manifest verified: ${Object.keys(manifest).length} routes, 0 Plane 1 leaks.`,
  );

  // Grok P2-2: Walk ALL .next/**/*.nft.json traces (routes, instrumentation, next-server) and verify ZERO Plane 1 source leaks
  const nextDir = path.join(REPO_ROOT, '.next');
  const nftFiles = [];
  const walkNft = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkNft(full);
      } else if (entry.isFile() && entry.name.endsWith('.nft.json')) {
        nftFiles.push(full);
      }
    }
  };
  if (fs.existsSync(nextDir)) {
    walkNft(nextDir);
  }
  const leakedNftEntries = [];
  for (const nftPath of nftFiles) {
    const parsed = JSON.parse(fs.readFileSync(nftPath, 'utf8'));
    const files = Array.isArray(parsed.files) ? parsed.files : [];
    const hashKeys =
      parsed.fileHashes && typeof parsed.fileHashes === 'object'
        ? Object.keys(parsed.fileHashes)
        : [];
    for (const traced of [...files, ...hashKeys]) {
      const normalized = String(traced).replace(/\\/g, '/');
      if (
        normalized.includes('packages/plane1-') ||
        normalized.includes('app/cockpit') ||
        normalized.includes('app/api/plane1')
      ) {
        leakedNftEntries.push(`${path.relative(REPO_ROOT, nftPath)} -> ${normalized}`);
      }
    }
  }
  if (leakedNftEntries.length > 0) {
    console.error(
      `[verify:commercial-isolation] FAIL: commercial .nft.json traces leaked ${leakedNftEntries.length} Plane 1 file(s):`,
      leakedNftEntries.slice(0, 10),
    );
    process.exit(1);
  }
  console.log(
    `[verify:commercial-isolation] Commercial .nft.json file tracing verified: ${nftFiles.length} trace files scanned, 0 Plane 1 leaks.`,
  );
}

// Keep createRequire referenced only if needed by future extensions
void createRequire;
console.log(
  '[verify:commercial-isolation] PASS: All commercial isolation, Next build-input & runtime hard-404 checks succeeded.',
);
