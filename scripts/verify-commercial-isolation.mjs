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
import { inspectNftDocumentCommercialIsolation } from './commercial-nft-adapter.mjs';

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

const SOURCE_FILE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const SKIP_TOP_LEVEL_DIRS = new Set([
  '.git',
  '.github',
  '.next',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.turbo',
]);

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Dynamically discovers ALL non-`apps/desktop/**` Direction 3 scan targets for a repository:
 * - Every top-level source file (`instrumentation.ts`, `next.config.ts`, `drizzle.config.ts`,
 *   `vitest.config.ts`, `playwright.config.ts`, etc.) as `--entry`
 * - Every top-level managed directory (except `apps`, hidden/build dirs), plus every child
 *   under `apps/*` except `apps/desktop` (automatically covers `apps/mobile` and future non-desktop apps).
 */
export function collectNonDesktopDirection3Targets(repoRoot = REPO_ROOT) {
  const scanDirs = [];
  const rootEntries = [];

  for (const entry of fs.readdirSync(repoRoot, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP_TOP_LEVEL_DIRS.has(entry.name)) {
      continue;
    }

    if (entry.name === 'apps' && entry.isDirectory()) {
      const appsDir = path.join(repoRoot, 'apps');
      for (const appEntry of fs.readdirSync(appsDir, { withFileTypes: true })) {
        if (appEntry.name.startsWith('.') || appEntry.name === 'desktop') {
          continue;
        }
        const rel = `apps/${appEntry.name}`;
        if (appEntry.isDirectory()) {
          scanDirs.push(rel);
        } else if (
          appEntry.isFile() &&
          SOURCE_FILE_EXTENSIONS.has(path.extname(appEntry.name).toLowerCase())
        ) {
          rootEntries.push(rel);
        }
      }
      continue;
    }

    if (entry.isDirectory()) {
      scanDirs.push(entry.name);
    } else if (
      entry.isFile() &&
      SOURCE_FILE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
    ) {
      rootEntries.push(entry.name);
    }
  }

  scanDirs.sort(compareCodeUnits);
  rootEntries.sort(compareCodeUnits);
  return { scanDirs, rootEntries };
}

function runStep(label, bin, args, extraEnv = {}) {
  console.log(`[verify:commercial-isolation] ${label}`);
  execFileSync(bin, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
}

function runAllCommercialIsolationChecks() {
// 1. Commercial-only TypeScript compilation
runStep('1/7 tsc -p tsconfig.commercial.json --noEmit', TSC_BIN, [
  '-p',
  'tsconfig.commercial.json',
  '--noEmit',
]);

// 2. R4-01 Direction 1 (commercial-strict + packages/plane1-* naming + symlink guard)
runStep(
  '2/7 R4-01 Direction 1 --profile commercial-strict (--tsconfig tsconfig.commercial.json)',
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

// 3. R4-01 Direction 1 (wave1-packages + packages/plane1-* naming + symlink guard)
runStep('3/7 R4-01 Direction 1 --profile wave1-packages (--tsconfig tsconfig.json)', TSX_BIN, [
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

// 4. R4-01 Direction 2: ENTIRE packages/ tree (src, scripts, tests, top-level files, package.json, symlinks)
//    must NEVER reverse-import app/**, features/**, or apps/** (with explicit 1-file legacy parity test audit list)
const packagesDir = path.join(REPO_ROOT, 'packages');
if (fs.existsSync(packagesDir)) {
  runStep(
    '4/7 R4-01 Direction 2 --profile plane1-reverse (full packages/** -/-> app, features, apps)',
    TSX_BIN,
    [
      R4_CLI,
      '--root',
      REPO_ROOT,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'plane1-reverse',
      '--allow-legacy-test-exceptions',
      '--scan',
      'packages',
    ],
  );
}

// 5. R4-01 Direction 3: ALL non-apps/desktop/** managed directories, future non-desktop apps/*,
//    AND repository-root source files (instrumentation.ts, next.config.ts, etc.) must NEVER
//    import @tauri-apps/*, apps/desktop/**, or unapproved dynamic createRequire loaders.
const { scanDirs: nonDesktopManagedDirs, rootEntries: nonDesktopRootEntries } =
  collectNonDesktopDirection3Targets(REPO_ROOT);

runStep(
  '5/7 R4-01 Direction 3 --profile non-desktop (all non-apps/desktop managed trees + root sources -/-> @tauri-apps/*, apps/desktop/**)',
  TSX_BIN,
  [
    R4_CLI,
    '--root',
    REPO_ROOT,
    '--tsconfig',
    'tsconfig.json',
    '--profile',
    'non-desktop',
    '--allow-legacy-test-exceptions',
    ...nonDesktopManagedDirs.flatMap((dir) => ['--scan', dir]),
    ...nonDesktopRootEntries.flatMap((entry) => ['--entry', entry]),
    '--package-json',
    'package.json',
  ],
);

// 6. Programmatic Next 16 production build-input isolation verification (P1-05 + P2-N1)
console.log(
  '[verify:commercial-isolation] 6/7 Programmatic Next 16 loadConfig / loadJsConfig / findPageFile isolation check (root + alternate cwd)',
);
const nextProbeScript = `
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const repoRoot = process.argv[1];
const repoReq = createRequire(path.join(repoRoot, 'package.json'));
const { PHASE_PRODUCTION_BUILD } = repoReq('next/constants');
const loadConfig = repoReq('next/dist/server/config').default;
const loadJsConfig = repoReq('next/dist/build/load-jsconfig').default;
const { findPageFile } = repoReq('next/dist/server/lib/find-page-file');
(async () => {
  const expectCommercial = process.argv[2] === 'commercial';
  const cfg = await loadConfig(PHASE_PRODUCTION_BUILD, repoRoot);
  const expectedAdapter = path.resolve(repoRoot, 'scripts/commercial-nft-adapter.mjs');
  if (expectCommercial) {
    if (cfg.typescript?.tsconfigPath !== 'tsconfig.commercial.json') {
      throw new Error('Expected tsconfigPath=tsconfig.commercial.json, got: ' + cfg.typescript?.tsconfigPath);
    }
    if (cfg.adapterPath !== expectedAdapter) {
      throw new Error('Expected adapterPath=' + expectedAdapter + ', got: ' + cfg.adapterPath);
    }
    if (!fs.existsSync(cfg.adapterPath)) {
      throw new Error('Resolved commercial adapterPath does not exist: ' + cfg.adapterPath);
    }
    const mod = await import(pathToFileURL(cfg.adapterPath).href);
    if (typeof mod?.default?.onBuildComplete !== 'function') {
      throw new Error('Commercial adapter module missing onBuildComplete export');
    }
    const jsCfg = await loadJsConfig(repoRoot, cfg);
    const paths = jsCfg?.jsConfig?.compilerOptions?.paths || {};
    const plane1Aliases = Object.keys(paths).filter((k) => k.includes('plane1'));
    if (plane1Aliases.length !== 0) {
      throw new Error('Commercial tsconfig leaked plane1 aliases: ' + JSON.stringify(plane1Aliases));
    }
    if (Array.isArray(cfg.transpilePackages) && cfg.transpilePackages.some((p) => String(p).includes('plane1'))) {
      throw new Error('Commercial transpilePackages leaked plane1 packages');
    }
    const appDir = path.join(repoRoot, 'app');
    for (const route of ['/cockpit/page', '/cockpit/layout', '/api/plane1/[...path]/route']) {
      const found = await findPageFile(appDir, route, cfg.pageExtensions, true);
      if (found !== null) {
        throw new Error('Commercial Next App Router still discovered Plane 1 route ' + route + ' -> ' + found);
      }
    }
  } else {
    if (cfg.adapterPath !== undefined) {
      throw new Error('Default profile must not set commercial adapterPath, got: ' + cfg.adapterPath);
    }
    const appDir = path.join(repoRoot, 'app');
    const foundCockpit = await findPageFile(appDir, '/cockpit/page', cfg.pageExtensions, true);
    if (!foundCockpit) {
      throw new Error('Default profile failed to discover /cockpit/page from cwd=' + process.cwd());
    }
  }
  console.log('[verify:commercial-isolation] Next 16 loadConfig verified (mode=' + process.argv[2] + ', cwd=' + path.relative(repoRoot, process.cwd() || '.') + ').');
})().catch((err) => {
  console.error('[verify:commercial-isolation] FAIL:', err);
  process.exit(1);
});
`;
// 4a. Commercial profile from REPO_ROOT
execFileSync(process.execPath, ['-e', nextProbeScript, REPO_ROOT, 'commercial'], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
  env: { ...process.env, OPCORBIT_BUILD_PROFILE: 'commercial' },
});
// 4b. P2-N1: Bidirectional alternate-cwd checks from apps/desktop passing explicit REPO_ROOT
const altCwd = path.join(REPO_ROOT, 'apps', 'desktop');
execFileSync(process.execPath, ['-e', nextProbeScript, REPO_ROOT, 'commercial'], {
  cwd: altCwd,
  stdio: 'inherit',
  env: { ...process.env, OPCORBIT_BUILD_PROFILE: 'commercial' },
});
const defaultEnv = { ...process.env };
delete defaultEnv.OPCORBIT_BUILD_PROFILE;
execFileSync(process.execPath, ['-e', nextProbeScript, REPO_ROOT, 'default'], {
  cwd: altCwd,
  stdio: 'inherit',
  env: defaultEnv,
});

// 7. Runtime defense-in-depth hard-404 execution check (+ commercial manifest check if present)
console.log(
  '[verify:commercial-isolation] 7/7 Executing runtime hard-404 guard under OPCORBIT_BUILD_PROFILE=commercial',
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

  // Grok P2-2 + P2-3 + P2-N3: Walk ALL .next/**/*.nft.json traces (routes, instrumentation, next-server),
  // resolve every file & symlink tuple (same-root, rootIndex=-1, rootIndex>=0) to project-relative paths
  // per Next 16 `nft.js:95-98`, and verify ZERO excluded directory/file leaks AND strict metadata parity.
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
  const rootRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
  const { mapNftFileEntries } = rootRequire('next/dist/build/nft');
  const leakedNftEntries = [];
  const integrityErrors = [];
  let totalMappedEntries = 0;

  for (const nftPath of nftFiles) {
    const parsed = JSON.parse(fs.readFileSync(nftPath, 'utf8'));
    const audit = inspectNftDocumentCommercialIsolation(
      parsed,
      nftPath,
      REPO_ROOT,
      mapNftFileEntries,
    );
    leakedNftEntries.push(...audit.leakedEntries);
    integrityErrors.push(...audit.integrityErrors);
    totalMappedEntries += audit.mappedCount;
  }
  if (leakedNftEntries.length > 0) {
    console.error(
      `[verify:commercial-isolation] FAIL: commercial .nft.json traces leaked ${leakedNftEntries.length} Plane 1 file(s):`,
      leakedNftEntries.slice(0, 10),
    );
    process.exit(1);
  }
  if (integrityErrors.length > 0) {
    console.error(
      `[verify:commercial-isolation] FAIL: commercial .nft.json metadata integrity check failed (${integrityErrors.length} error(s)):`,
      integrityErrors.slice(0, 10),
    );
    process.exit(1);
  }
  console.log(
    `[verify:commercial-isolation] Commercial .nft.json file tracing & metadata verified: ${nftFiles.length} trace files scanned, ${totalMappedEntries} entries mapped via Next mapNftFileEntries, 0 Plane 1 leaks, 0 fileHashes/symlinks index mismatches.`,
  );
}

// Keep createRequire referenced only if needed by future extensions
void createRequire;
console.log(
  '[verify:commercial-isolation] PASS: All commercial isolation, Next build-input & runtime hard-404 checks succeeded.',
);
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runAllCommercialIsolationChecks();
}
