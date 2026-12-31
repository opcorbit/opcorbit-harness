#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Parameterized Layer-by-Layer macOS Inside-Out Signing Script (ADR-1 / T3 Option 1).
 *
 * Default `$0` Ad-Hoc Mode (`SIGNING_IDENTITY="-"`):
 *   - Runs `codesign --force --sign -` inside-out across nested dylibs/frameworks,
 *     the Node 24 Sidecar (with `node24-sidecar.entitlements.plist`), any helper binaries,
 *     and finally the main `.app` bundle (with `main-app.entitlements.plist`), followed by
 *     `codesign --verify --deep --strict --verbose=2`.
 *   - Explicitly reports `E14 = SKIPPED / PENDING_CERT` (never masquerades as passed).
 *
 * Official Apple Certificate Mode (`SIGNING_IDENTITY="Developer ID Application: ..."`):
 *   - Zero code rewrite: automatically adds `--options runtime --timestamp`.
 *
 * Usage:
 *   node apps/desktop/scripts/sign-macos-app.mjs --app <path/to/OpcOrbit Desktop.app> [--dry-run] [--json]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DESKTOP_DIR = path.resolve(SCRIPT_DIR, '..');
export const ENTITLEMENTS_DIR = path.join(DESKTOP_DIR, 'src-tauri', 'entitlements');
export const MAIN_APP_ENTITLEMENTS_PATH = path.join(
  ENTITLEMENTS_DIR,
  'main-app.entitlements.plist',
);
export const NODE24_SIDECAR_ENTITLEMENTS_PATH = path.join(
  ENTITLEMENTS_DIR,
  'node24-sidecar.entitlements.plist',
);

export const MAIN_APP_FORBIDDEN_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.allow-jit',
  'com.apple.security.cs.allow-unsigned-executable-memory',
  'com.apple.security.cs.disable-library-validation',
]);

export const NODE24_SIDECAR_REQUIRED_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.allow-jit',
]);

export const NODE24_SIDECAR_FORBIDDEN_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.disable-library-validation',
]);

export const E14_AD_HOC_STATUS = 'SKIPPED / PENDING_CERT';

/**
 * Extracts `<key>...</key>` entries from an Apple XML Property List.
 */
export function parsePlistKeys(plistXml) {
  const keys = [];
  const regex = /<key>([^<]+)<\/key>/g;
  let match;
  while ((match = regex.exec(plistXml)) !== null) {
    keys.push(match[1].trim());
  }
  return keys;
}

/**
 * Validates both entitlements plists against ADR-1 / T3 Hardened Runtime invariants.
 */
export function validateEntitlementsFiles({
  mainEntitlementsPath = MAIN_APP_ENTITLEMENTS_PATH,
  sidecarEntitlementsPath = NODE24_SIDECAR_ENTITLEMENTS_PATH,
} = {}) {
  if (!fs.existsSync(mainEntitlementsPath)) {
    throw new Error(`Missing main app entitlements plist: ${mainEntitlementsPath}`);
  }
  if (!fs.existsSync(sidecarEntitlementsPath)) {
    throw new Error(`Missing Node 24 sidecar entitlements plist: ${sidecarEntitlementsPath}`);
  }

  const mainXml = fs.readFileSync(mainEntitlementsPath, 'utf8');
  const sidecarXml = fs.readFileSync(sidecarEntitlementsPath, 'utf8');

  for (const [label, xml] of [
    ['main-app.entitlements.plist', mainXml],
    ['node24-sidecar.entitlements.plist', sidecarXml],
  ]) {
    if (!xml.includes('<!DOCTYPE plist') || !xml.includes('<plist version="1.0">') || !xml.includes('<dict>')) {
      throw new Error(`Invalid Apple plist XML structure in ${label}`);
    }
  }

  const mainKeys = parsePlistKeys(mainXml);
  const sidecarKeys = parsePlistKeys(sidecarXml);

  for (const forbidden of MAIN_APP_FORBIDDEN_ENTITLEMENTS) {
    if (mainKeys.includes(forbidden)) {
      throw new Error(
        `Hardened Runtime violation: main-app.entitlements.plist MUST NOT contain '${forbidden}'`,
      );
    }
  }
  for (const required of NODE24_SIDECAR_REQUIRED_ENTITLEMENTS) {
    if (!sidecarKeys.includes(required)) {
      throw new Error(
        `Sidecar entitlement missing required V8 JIT key '${required}' in node24-sidecar.entitlements.plist`,
      );
    }
  }
  for (const forbidden of NODE24_SIDECAR_FORBIDDEN_ENTITLEMENTS) {
    if (sidecarKeys.includes(forbidden)) {
      throw new Error(
        `Sidecar entitlement violation: node24-sidecar.entitlements.plist MUST NOT contain '${forbidden}'`,
      );
    }
  }

  return {
    mainKeys,
    sidecarKeys,
  };
}

function isNodeSidecarTarget(relPath) {
  const base = path.basename(relPath).toLowerCase();
  return (
    base === 'node' ||
    base === 'node24' ||
    base.startsWith('node-sidecar') ||
    base.startsWith('node24-sidecar')
  );
}

/**
 * Discovers signable Mach-O / framework targets inside a `.app` bundle directory.
 */
export function discoverBundleTargets(appBundlePath) {
  const nestedLibrariesAndFrameworks = [];
  const nodeSidecars = [];
  const helperBinaries = [];

  const contentsDir = path.join(appBundlePath, 'Contents');
  if (!fs.existsSync(contentsDir)) {
    return { nestedLibrariesAndFrameworks, nodeSidecars, helperBinaries };
  }

  // Read CFBundleExecutable if Info.plist exists so main executable isn't double-listed as helper.
  let mainExecutableName = null;
  const infoPlistPath = path.join(contentsDir, 'Info.plist');
  if (fs.existsSync(infoPlistPath)) {
    const infoRaw = fs.readFileSync(infoPlistPath, 'utf8');
    const m = infoRaw.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/);
    if (m) mainExecutableName = m[1].trim();
  }

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(appBundlePath, fullPath);
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (entry.name.endsWith('.framework')) {
          // Walk inside framework first so nested dylibs sign before the enclosing .framework
          walk(fullPath);
          nestedLibrariesAndFrameworks.push(fullPath);
        } else {
          walk(fullPath);
        }
        continue;
      }

      if (entry.name.endsWith('.dylib') || entry.name.endsWith('.so')) {
        nestedLibrariesAndFrameworks.push(fullPath);
      } else if (isNodeSidecarTarget(relPath)) {
        nodeSidecars.push(fullPath);
      } else if (
        relPath.startsWith(path.join('Contents', 'Helpers')) ||
        (relPath.startsWith(path.join('Contents', 'MacOS')) &&
          entry.name !== mainExecutableName)
      ) {
        helperBinaries.push(fullPath);
      }
    }
  }

  walk(contentsDir);

  // Sort deepest path first inside each bucket for strict inside-out signing determinism.
  const deepestFirst = (a, b) => {
    const depthDiff = b.split(path.sep).length - a.split(path.sep).length;
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
  };
  nestedLibrariesAndFrameworks.sort(deepestFirst);
  nodeSidecars.sort(deepestFirst);
  helperBinaries.sort(deepestFirst);

  return { nestedLibrariesAndFrameworks, nodeSidecars, helperBinaries };
}

/**
 * Builds deterministic `codesign` argument vector for a single target.
 */
export function buildCodesignArgs({
  signingIdentity,
  targetPath,
  entitlementsPath = null,
}) {
  const isAdHoc = signingIdentity === '-';
  const args = ['--force'];
  if (!isAdHoc) {
    args.push('--options', 'runtime', '--timestamp');
  }
  args.push('--sign', signingIdentity);
  if (entitlementsPath) {
    args.push('--entitlements', entitlementsPath);
  }
  args.push(targetPath);
  return args;
}

/**
 * Builds the complete layer-by-layer inside-out signing plan:
 *   Stage 1: Nested `.dylib` / `.so` / `.framework` (deepest first)
 *   Stage 2: Node 24 Sidecar binary (`node24-sidecar.entitlements.plist`)
 *   Stage 3: Other helper binaries
 *   Stage 4: Main `.app` bundle (`main-app.entitlements.plist`)
 *   Stage 5: `codesign --verify --deep --strict --verbose=2 <appPath>`
 */
export function buildInsideOutSigningPlan({
  appPath,
  signingIdentity = process.env.SIGNING_IDENTITY || '-',
  mainEntitlementsPath = MAIN_APP_ENTITLEMENTS_PATH,
  sidecarEntitlementsPath = NODE24_SIDECAR_ENTITLEMENTS_PATH,
  targets = null,
  dryRun = false,
}) {
  if (!appPath || typeof appPath !== 'string' || !appPath.trim()) {
    throw new Error('appPath is required to build an inside-out macOS signing plan');
  }
  const normalizedIdentity = String(signingIdentity || '-').trim() || '-';
  const isAdHoc = normalizedIdentity === '-';

  const entitlementsCheck = validateEntitlementsFiles({
    mainEntitlementsPath,
    sidecarEntitlementsPath,
  });

  const discovered = targets ?? discoverBundleTargets(appPath);
  const steps = [];

  for (const libTarget of discovered.nestedLibrariesAndFrameworks ?? []) {
    steps.push({
      stage: '1_nested_libraries_and_frameworks',
      target: libTarget,
      entitlements: null,
      command: 'codesign',
      args: buildCodesignArgs({
        signingIdentity: normalizedIdentity,
        targetPath: libTarget,
        entitlementsPath: null,
      }),
    });
  }

  for (const sidecarTarget of discovered.nodeSidecars ?? []) {
    steps.push({
      stage: '2_node24_sidecar_jit',
      target: sidecarTarget,
      entitlements: sidecarEntitlementsPath,
      command: 'codesign',
      args: buildCodesignArgs({
        signingIdentity: normalizedIdentity,
        targetPath: sidecarTarget,
        entitlementsPath: sidecarEntitlementsPath,
      }),
    });
  }

  for (const helperTarget of discovered.helperBinaries ?? []) {
    steps.push({
      stage: '3_helper_binaries',
      target: helperTarget,
      entitlements: null,
      command: 'codesign',
      args: buildCodesignArgs({
        signingIdentity: normalizedIdentity,
        targetPath: helperTarget,
        entitlementsPath: null,
      }),
    });
  }

  steps.push({
    stage: '4_main_app_bundle',
    target: appPath,
    entitlements: mainEntitlementsPath,
    command: 'codesign',
    args: buildCodesignArgs({
      signingIdentity: normalizedIdentity,
      targetPath: appPath,
      entitlementsPath: mainEntitlementsPath,
    }),
  });

  steps.push({
    stage: '5_verify_deep_strict',
    target: appPath,
    entitlements: null,
    command: 'codesign',
    args: ['--verify', '--deep', '--strict', '--verbose=2', appPath],
  });

  const e14Status = isAdHoc
    ? E14_AD_HOC_STATUS
    : dryRun
      ? 'DRY_RUN_NOT_VERIFIED'
      : 'PENDING_LIVE_RESIGN_VERIFICATION';

  return {
    appPath,
    signingIdentity: normalizedIdentity,
    mode: isAdHoc ? 'ad_hoc_zero_cost' : 'apple_certificate_hardened_runtime',
    isAdHoc,
    dryRun,
    e14Status,
    entitlements: entitlementsCheck,
    steps,
  };
}

export function executeSigningPlan(plan, { execImpl = spawnSync } = {}) {
  if (plan.dryRun) {
    return {
      ...plan,
      executed: false,
      verified: false,
    };
  }
  if (process.platform !== 'darwin') {
    throw new Error(`macOS codesign execution requires darwin, got ${process.platform}`);
  }
  if (!fs.existsSync(plan.appPath)) {
    throw new Error(`Target macOS .app bundle does not exist: ${plan.appPath}`);
  }

  for (const step of plan.steps) {
    const res = execImpl(step.command, step.args, {
      stdio: 'inherit',
      env: process.env,
    });
    if (res.error) {
      throw new Error(`Failed to invoke ${step.command}: ${res.error.message}`);
    }
    if (res.status !== 0) {
      throw new Error(
        `Signing step '${step.stage}' failed for '${step.target}' with exit code ${res.status ?? 'null'}`,
      );
    }
  }

  return {
    ...plan,
    executed: true,
    verified: true,
    // Even after ad-hoc codesign --verify passes, E14 MUST remain SKIPPED / PENDING_CERT!
    e14Status: plan.isAdHoc ? E14_AD_HOC_STATUS : 'SIGNED_AND_VERIFIED_WITH_CERT',
  };
}

function parseCliArgs(argv) {
  let appPath = '';
  let dryRun = false;
  let jsonOutput = false;
  let signingIdentity = process.env.SIGNING_IDENTITY || '-';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--app' && i + 1 < argv.length) {
      appPath = argv[i + 1];
      i += 1;
    } else if (arg === '--identity' && i + 1 < argv.length) {
      signingIdentity = argv[i + 1];
      i += 1;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      jsonOutput = true;
    }
  }
  return { appPath, dryRun, jsonOutput, signingIdentity };
}

const IS_MAIN_MODULE =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_MAIN_MODULE) {
  const { appPath, dryRun, jsonOutput, signingIdentity } = parseCliArgs(process.argv.slice(2));
  const resolvedApp =
    appPath ||
    path.join(
      DESKTOP_DIR,
      'src-tauri',
      'target',
      'release',
      'bundle',
      'macos',
      'OpcOrbit Desktop.app',
    );
  const plan = buildInsideOutSigningPlan({
    appPath: resolvedApp,
    signingIdentity,
    dryRun,
  });
  const result = executeSigningPlan(plan);
  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`=== OpcOrbit macOS Inside-Out Signing (${result.mode}) ===`);
    console.log(`SIGNING_IDENTITY: ${result.signingIdentity}`);
    console.log(`E14 Status: ${result.e14Status}`);
    for (const step of result.steps) {
      console.log(`  [${step.stage}] ${step.command} ${step.args.join(' ')}`);
    }
  }
}
