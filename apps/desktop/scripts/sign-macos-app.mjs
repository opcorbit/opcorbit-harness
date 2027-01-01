#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Parameterized Layer-by-Layer macOS Inside-Out Signing Script (ADR-1 / T3 Option 1 · Fix Round 1).
 *
 * Guarantees:
 *   1. Exact entitlement dictionary validation via `plutil -convert json -o -` (macOS):
 *      - `main-app.entitlements.plist` === `{ "com.apple.security.network.client": true, "com.apple.security.device.audio-input": true }`
 *      - `node24-sidecar.entitlements.plist` === `{ "com.apple.security.cs.allow-jit": true }`
 *   2. True containment post-order traversal: every nested binary/dylib/sidecar inside any
 *      ancestor `.framework` or bundle is signed strictly BEFORE its enclosing parent container,
 *      with entitlements chosen by target role and the `.app` root always signed last before
 *      `codesign --verify --deep --strict --verbose=2`.
 *   3. Honest E14 separation:
 *      - Default `$0` ad-hoc (`SIGNING_IDENTITY="-"`): `e14Status = "SKIPPED / PENDING_CERT"`
 *      - Official certificate single-run (`SIGNING_IDENTITY="Developer ID Application: ..."`):
 *        adds `--options runtime --timestamp`, requires >= 1 signed Node 24 sidecar binary,
 *        and reports `codesignVerified` separately from `e14Status = "PENDING_E14_RESIGN_MATRIX"`
 *        (never conflates single codesign verification with two-install Keychain ACL matrix E14).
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

export const EXPECTED_MAIN_APP_ENTITLEMENTS = Object.freeze({
  'com.apple.security.network.client': true,
  'com.apple.security.device.audio-input': true,
});

export const EXPECTED_NODE24_SIDECAR_ENTITLEMENTS = Object.freeze({
  'com.apple.security.cs.allow-jit': true,
});

export const MAIN_APP_FORBIDDEN_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.allow-jit',
  'com.apple.security.cs.allow-unsigned-executable-memory',
  'com.apple.security.cs.disable-library-validation',
]);

export const NODE24_SIDECAR_REQUIRED_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.allow-jit',
]);

export const NODE24_SIDECAR_FORBIDDEN_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.allow-unsigned-executable-memory',
  'com.apple.security.cs.disable-library-validation',
]);

export const E14_AD_HOC_STATUS = 'SKIPPED / PENDING_CERT';
export const E14_SINGLE_CERT_STATUS = 'PENDING_E14_RESIGN_MATRIX';

/**
 * Strict XML Property List dictionary parser for non-darwin fallback & direct unit testing.
 * Rejects ANY unsupported value type (`<integer>`, `<array>`, `<dict>`, `<data>`, `<date>`, etc.)
 * rather than silently skipping it (Bugbot #5108749418).
 */
export function parsePlistXmlFallback(xmlRaw, label = 'entitlements.plist') {
  const xml = String(xmlRaw).replace(/<!--[\s\S]*?-->/g, '');
  if (
    !xml.includes('<!DOCTYPE plist') ||
    !xml.includes('<plist version="1.0">') ||
    !xml.includes('<dict>')
  ) {
    throw new Error(`Invalid Apple plist XML structure in ${label}`);
  }
  const dictMatch = xml.match(/<dict>([\s\S]*)<\/dict>/);
  if (!dictMatch) {
    throw new Error(`Missing <dict> root element in ${label}`);
  }
  const body = dictMatch[1];
  const dict = {};
  let cursor = 0;

  while (cursor < body.length) {
    const rest = body.slice(cursor);
    const wsMatch = rest.match(/^\s+/);
    if (wsMatch) {
      cursor += wsMatch[0].length;
      continue;
    }
    const keyMatch = rest.match(/^<key>([^<]+)<\/key>\s*/);
    if (!keyMatch) {
      throw new Error(`Unexpected XML token in ${label} dictionary`);
    }
    const key = keyMatch[1].trim();
    cursor += keyMatch[0].length;

    const valRest = body.slice(cursor);
    const boolTrue = valRest.match(/^<true\s*\/>/);
    if (boolTrue) {
      dict[key] = true;
      cursor += boolTrue[0].length;
      continue;
    }
    const boolFalse = valRest.match(/^<false\s*\/>/);
    if (boolFalse) {
      dict[key] = false;
      cursor += boolFalse[0].length;
      continue;
    }
    const strMatch = valRest.match(/^<string>([^<]*)<\/string>/);
    if (strMatch) {
      dict[key] = strMatch[1];
      cursor += strMatch[0].length;
      continue;
    }
    const badTag = valRest.match(/^<([A-Za-z0-9_-]+)/)?.[1] ?? 'unknown';
    throw new Error(
      `Unsupported plist value type '<${badTag}>' for key '${key}' in ${label}`,
    );
  }
  return dict;
}

/**
 * Parses an Apple XML Property List into a plain dictionary.
 * On macOS (`darwin`), delegates to native `plutil -convert json -o -` for canonical parsing.
 */
export function parsePlistDictionary(plistPath) {
  if (!fs.existsSync(plistPath)) {
    throw new Error(`Missing entitlements plist: ${plistPath}`);
  }
  if (process.platform === 'darwin') {
    const res = spawnSync('plutil', ['-convert', 'json', '-o', '-', plistPath], {
      encoding: 'utf8',
    });
    if (res.error || res.status !== 0) {
      throw new Error(
        `plutil failed to parse plist '${path.basename(plistPath)}': ${res.stderr || res.error?.message || 'unknown error'}`,
      );
    }
    const parsed = JSON.parse(res.stdout);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Entitlements plist '${path.basename(plistPath)}' must be a dictionary`);
    }
    return parsed;
  }

  const xml = fs.readFileSync(plistPath, 'utf8');
  return parsePlistXmlFallback(xml, path.basename(plistPath));
}

function assertExactEntitlementDict(label, actualDict, expectedDict) {
  const actualKeys = Object.keys(actualDict).sort();
  const expectedKeys = Object.keys(expectedDict).sort();
  if (
    actualKeys.length !== expectedKeys.length ||
    actualKeys.some((k, idx) => k !== expectedKeys[idx])
  ) {
    throw new Error(
      `Entitlements key set mismatch in ${label}: expected [${expectedKeys.join(', ')}], got [${actualKeys.join(', ')}]`,
    );
  }
  for (const key of expectedKeys) {
    if (actualDict[key] !== expectedDict[key]) {
      throw new Error(
        `Entitlements value mismatch for '${key}' in ${label}: expected ${JSON.stringify(expectedDict[key])}, got ${JSON.stringify(actualDict[key])}`,
      );
    }
  }
}

/**
 * Strictly validates both entitlements plists by parsed dictionary equality (P1-08).
 */
export function validateEntitlementsFiles({
  mainEntitlementsPath = MAIN_APP_ENTITLEMENTS_PATH,
  sidecarEntitlementsPath = NODE24_SIDECAR_ENTITLEMENTS_PATH,
} = {}) {
  const mainDict = parsePlistDictionary(mainEntitlementsPath);
  const sidecarDict = parsePlistDictionary(sidecarEntitlementsPath);

  assertExactEntitlementDict(
    'main-app.entitlements.plist',
    mainDict,
    EXPECTED_MAIN_APP_ENTITLEMENTS,
  );
  assertExactEntitlementDict(
    'node24-sidecar.entitlements.plist',
    sidecarDict,
    EXPECTED_NODE24_SIDECAR_ENTITLEMENTS,
  );

  return {
    mainEntitlements: mainDict,
    sidecarEntitlements: sidecarDict,
    mainKeys: Object.keys(mainDict).sort(),
    sidecarKeys: Object.keys(sidecarDict).sort(),
  };
}

const NON_BINARY_RESOURCE_EXTENSIONS = new Set([
  '.plist',
  '.json',
  '.txt',
  '.md',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.html',
  '.css',
  '.map',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.icns',
  '.strings',
  '.xml',
  '.yaml',
  '.yml',
]);

const MIN_MACHO_HEADER_BYTES = 28;
const MH_EXECUTE = 2;

function isThinMachOExecutableHeader(header, bytesRead) {
  if (bytesRead < MIN_MACHO_HEADER_BYTES) return false;
  const magicBE = header.readUInt32BE(0);
  const magicLE = header.readUInt32LE(0);

  // Thin 64-bit Mach-O (`MH_MAGIC_64` / `MH_CIGAM_64`, requires >= 32 bytes and MH_EXECUTE)
  if (magicLE === 0xfeedfacf) {
    return bytesRead >= 32 && header.readUInt32LE(12) === MH_EXECUTE;
  }
  if (magicBE === 0xfeedfacf) {
    return bytesRead >= 32 && header.readUInt32BE(12) === MH_EXECUTE;
  }
  // Thin 32-bit Mach-O (`MH_MAGIC` / `MH_CIGAM`, requires >= 28 bytes and MH_EXECUTE)
  if (magicLE === 0xfeedface) {
    return header.readUInt32LE(12) === MH_EXECUTE;
  }
  if (magicBE === 0xfeedface) {
    return header.readUInt32BE(12) === MH_EXECUTE;
  }
  return false;
}

/**
 * P1-07 + P1-E: Strictly requires BOTH executable permission bit AND a valid Mach-O / Fat binary:
 * - Thin 32-bit/64-bit Mach-O: valid header length & `filetype === MH_EXECUTE (2)`;
 * - Universal Fat32 (`0xcafebabe`/`0xbebafeca`) & Fat64 (`0xcafebabf`/`0xbfbafeca`):
 *   valid `1 <= nfat_arch <= 16`, full arch table fits in file, AND EVERY slice validates
 *   `size >= 28`, `offset >= headerEnd`, `offset + size <= fileSize`, and a thin `MH_EXECUTE` header
 *   at `offset` (>= 1 valid slice, 0 zero-length/out-of-bounds/non-executable slices)!
 */
function isExecutableMachOBinary(fullPath) {
  try {
    const st = fs.statSync(fullPath);
    if (!st.isFile()) return false;
    if ((st.mode & 0o111) === 0) return false;
    if (st.size < MIN_MACHO_HEADER_BYTES) return false;
    const fd = fs.openSync(fullPath, 'r');
    try {
      const header = Buffer.alloc(32);
      const read = fs.readSync(fd, header, 0, Math.min(32, st.size), 0);
      if (read < MIN_MACHO_HEADER_BYTES) return false;

      if (isThinMachOExecutableHeader(header, read)) {
        return true;
      }

      const magicBE = header.readUInt32BE(0);
      const magicLE = header.readUInt32LE(0);
      const isFat32BE = magicBE === 0xcafebabe;
      const isFat32LE = magicLE === 0xcafebabe;
      const isFat64BE = magicBE === 0xcafebabf;
      const isFat64LE = magicLE === 0xcafebabf;
      if (!isFat32BE && !isFat32LE && !isFat64BE && !isFat64LE) {
        return false;
      }

      const isBigEndian = isFat32BE || isFat64BE;
      const isFat64 = isFat64BE || isFat64LE;
      const entrySize = isFat64 ? 32 : 20;
      const nfatArch = isBigEndian ? header.readUInt32BE(4) : header.readUInt32LE(4);
      if (nfatArch < 1 || nfatArch > 16) {
        return false;
      }
      const archTableBytes = nfatArch * entrySize;
      const headerEnd = 8 + archTableBytes;
      if (st.size < headerEnd) {
        return false;
      }

      const archTable = Buffer.alloc(archTableBytes);
      const archRead = fs.readSync(fd, archTable, 0, archTableBytes, 8);
      if (archRead !== archTableBytes) {
        return false;
      }

      const sliceHeader = Buffer.alloc(32);
      for (let i = 0; i < nfatArch; i += 1) {
        const base = i * entrySize;
        let sliceOffset;
        let sliceSize;
        if (isFat64) {
          const offsetBig = isBigEndian
            ? archTable.readBigUInt64BE(base + 8)
            : archTable.readBigUInt64LE(base + 8);
          const sizeBig = isBigEndian
            ? archTable.readBigUInt64BE(base + 16)
            : archTable.readBigUInt64LE(base + 16);
          if (
            offsetBig > BigInt(Number.MAX_SAFE_INTEGER) ||
            sizeBig > BigInt(Number.MAX_SAFE_INTEGER)
          ) {
            return false;
          }
          sliceOffset = Number(offsetBig);
          sliceSize = Number(sizeBig);
        } else {
          sliceOffset = isBigEndian
            ? archTable.readUInt32BE(base + 8)
            : archTable.readUInt32LE(base + 8);
          sliceSize = isBigEndian
            ? archTable.readUInt32BE(base + 12)
            : archTable.readUInt32LE(base + 12);
        }

        if (
          sliceSize < MIN_MACHO_HEADER_BYTES ||
          sliceOffset < headerEnd ||
          sliceOffset + sliceSize > st.size
        ) {
          return false;
        }
        const toRead = Math.min(32, sliceSize);
        sliceHeader.fill(0);
        const sliceRead = fs.readSync(fd, sliceHeader, 0, toRead, sliceOffset);
        if (!isThinMachOExecutableHeader(sliceHeader, sliceRead)) {
          return false;
        }
      }
      return true;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Strictly identifies executable Node 24 sidecar binaries (P1-07):
 * - Excludes `Contents/Resources/**` and non-binary resource extensions (`.plist`, `.json`, `.mjs`, etc.);
 * - Requires executable bundle directory (`Contents/MacOS/`, `Contents/Helpers/`, `Contents/Frameworks/` or `/Helpers/`);
 * - Requires BOTH executable file mode bit AND valid Mach-O executable header!
 */
function isNodeSidecarTarget(relPosixPath, fullPath) {
  if (relPosixPath.startsWith('Contents/Resources/')) {
    return false;
  }
  const inExecDir =
    relPosixPath.startsWith('Contents/MacOS/') ||
    relPosixPath.startsWith('Contents/Helpers/') ||
    relPosixPath.startsWith('Contents/Frameworks/') ||
    relPosixPath.includes('/Helpers/');
  if (!inExecDir) {
    return false;
  }
  const base = path.posix.basename(relPosixPath).toLowerCase();
  const ext = path.posix.extname(base);
  if (ext && NON_BINARY_RESOURCE_EXTENSIONS.has(ext)) {
    return false;
  }
  const matchesName =
    base === 'node' ||
    base === 'node24' ||
    base === 'node-sidecar' ||
    base === 'node24-sidecar' ||
    /^node(?:24)?-sidecar-[a-z0-9._-]+$/.test(base);
  if (!matchesName) {
    return false;
  }
  return isExecutableMachOBinary(fullPath);
}

function toPosixRelative(rootDir, targetPath) {
  return path.relative(rootDir, targetPath).split(path.sep).join('/');
}

/**
 * Compares two bundle-relative POSIX paths so that:
 * 1. If A is strictly inside B (`A.startsWith(B + '/')`), A ALWAYS comes BEFORE B (post-order containment);
 * 2. Otherwise, deeper paths come before shallower paths;
 * 3. Tie-break deterministically by lexicographical POSIX path.
 */
export function compareContainmentPostOrder(relA, relB) {
  if (relA === relB) return 0;
  if (relA.startsWith(`${relB}/`)) return -1;
  if (relB.startsWith(`${relA}/`)) return 1;
  const depthDiff = relB.split('/').length - relA.split('/').length;
  if (depthDiff !== 0) return depthDiff;
  return relA.localeCompare(relB);
}

/**
 * Discovers all signable targets inside a `.app` bundle and returns them in strict
 * post-order containment order (P1-07): every descendant inside any `.framework` or
 * nested bundle is guaranteed to precede its enclosing parent container.
 */
export function discoverBundleTargets(appBundlePath) {
  const discovered = [];
  const contentsDir = path.join(appBundlePath, 'Contents');
  if (!fs.existsSync(contentsDir)) {
    return {
      orderedTargets: [],
      nodeSidecars: [],
      nestedLibrariesAndFrameworks: [],
      helperBinaries: [],
    };
  }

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
      const relPosix = toPosixRelative(appBundlePath, fullPath);
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        // Post-order: descend into child entries FIRST, then register enclosing bundle/framework.
        walk(fullPath);
        if (
          entry.name.endsWith('.framework') ||
          entry.name.endsWith('.app') ||
          entry.name.endsWith('.xpc')
        ) {
          discovered.push({
            path: fullPath,
            relPath: relPosix,
            role: 'framework_or_bundle',
          });
        }
        continue;
      }

      if (isNodeSidecarTarget(relPosix, fullPath)) {
        discovered.push({
          path: fullPath,
          relPath: relPosix,
          role: 'node24_sidecar',
        });
      } else if (entry.name.endsWith('.dylib') || entry.name.endsWith('.so')) {
        discovered.push({
          path: fullPath,
          relPath: relPosix,
          role: 'nested_library',
        });
      } else if (
        relPosix.startsWith('Contents/Helpers/') ||
        relPosix.includes('/Helpers/') ||
        (relPosix.startsWith('Contents/MacOS/') && entry.name !== mainExecutableName)
      ) {
        discovered.push({
          path: fullPath,
          relPath: relPosix,
          role: 'helper_binary',
        });
      }
    }
  }

  walk(contentsDir);
  discovered.sort((a, b) => compareContainmentPostOrder(a.relPath, b.relPath));

  return {
    orderedTargets: discovered,
    nodeSidecars: discovered.filter((t) => t.role === 'node24_sidecar').map((t) => t.path),
    nestedLibrariesAndFrameworks: discovered
      .filter((t) => t.role === 'nested_library' || t.role === 'framework_or_bundle')
      .map((t) => t.path),
    helperBinaries: discovered.filter((t) => t.role === 'helper_binary').map((t) => t.path),
  };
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

function stageNameForRole(role) {
  switch (role) {
    case 'node24_sidecar':
      return 'inner_node24_sidecar_jit';
    case 'framework_or_bundle':
      return 'inner_framework_or_bundle';
    case 'nested_library':
      return 'inner_nested_library';
    default:
      return 'inner_helper_binary';
  }
}

/**
 * Builds the complete layer-by-layer containment post-order inside-out signing plan:
 *   1. All inner targets in strict containment post-order (children BEFORE enclosing parents),
 *      with Node 24 sidecar targets signed using `node24-sidecar.entitlements.plist`
 *   2. Main `.app` bundle signed LAST with `main-app.entitlements.plist`
 *   3. Final `codesign --verify --deep --strict --verbose=2 <appPath>`
 */
export function buildInsideOutSigningPlan({
  appPath,
  signingIdentity = process.env.SIGNING_IDENTITY || '-',
  mainEntitlementsPath = MAIN_APP_ENTITLEMENTS_PATH,
  sidecarEntitlementsPath = NODE24_SIDECAR_ENTITLEMENTS_PATH,
  targets = null,
  dryRun = false,
  requireNodeSidecar = !dryRun,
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

  let orderedTargets = [];
  if (targets) {
    if (Array.isArray(targets.orderedTargets)) {
      orderedTargets = [...targets.orderedTargets];
    } else {
      for (const p of targets.nestedLibrariesAndFrameworks ?? []) {
        orderedTargets.push({
          path: p,
          relPath: toPosixRelative(appPath, p),
          role: p.endsWith('.framework') ? 'framework_or_bundle' : 'nested_library',
        });
      }
      for (const p of targets.nodeSidecars ?? []) {
        orderedTargets.push({
          path: p,
          relPath: toPosixRelative(appPath, p),
          role: 'node24_sidecar',
        });
      }
      for (const p of targets.helperBinaries ?? []) {
        orderedTargets.push({
          path: p,
          relPath: toPosixRelative(appPath, p),
          role: 'helper_binary',
        });
      }
    }
    orderedTargets.sort((a, b) => compareContainmentPostOrder(a.relPath, b.relPath));
  } else {
    orderedTargets = discoverBundleTargets(appPath).orderedTargets;
  }

  const nodeSidecarPaths = orderedTargets
    .filter((t) => t.role === 'node24_sidecar')
    .map((t) => t.path);

  const steps = [];
  for (const item of orderedTargets) {
    const entitlement =
      item.role === 'node24_sidecar' ? sidecarEntitlementsPath : null;
    steps.push({
      stage: stageNameForRole(item.role),
      role: item.role,
      target: item.path,
      relPath: item.relPath,
      entitlements: entitlement,
      command: 'codesign',
      args: buildCodesignArgs({
        signingIdentity: normalizedIdentity,
        targetPath: item.path,
        entitlementsPath: entitlement,
      }),
    });
  }

  steps.push({
    stage: 'main_app_bundle',
    role: 'main_app',
    target: appPath,
    relPath: '.',
    entitlements: mainEntitlementsPath,
    command: 'codesign',
    args: buildCodesignArgs({
      signingIdentity: normalizedIdentity,
      targetPath: appPath,
      entitlementsPath: mainEntitlementsPath,
    }),
  });

  steps.push({
    stage: 'verify_deep_strict',
    role: 'verify',
    target: appPath,
    relPath: '.',
    entitlements: null,
    command: 'codesign',
    args: ['--verify', '--deep', '--strict', '--verbose=2', appPath],
  });

  const e14Status = isAdHoc
    ? E14_AD_HOC_STATUS
    : dryRun
      ? 'DRY_RUN_NOT_VERIFIED'
      : E14_SINGLE_CERT_STATUS;

  return {
    appPath,
    signingIdentity: normalizedIdentity,
    mode: isAdHoc ? 'ad_hoc_zero_cost' : 'apple_certificate_hardened_runtime',
    isAdHoc,
    dryRun,
    requireNodeSidecar,
    nodeSidecarCount: nodeSidecarPaths.length,
    nodeSidecars: nodeSidecarPaths,
    codesignVerified: false,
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
      codesignVerified: false,
    };
  }
  if (process.platform !== 'darwin') {
    throw new Error(`macOS codesign execution requires darwin, got ${process.platform}`);
  }
  if (!fs.existsSync(plan.appPath)) {
    throw new Error(`Target macOS .app bundle does not exist: ${plan.appPath}`);
  }
  // P1-07: Refuse to mark a live signing run verified when expected Node 24 sidecar is absent!
  if (plan.requireNodeSidecar && plan.nodeSidecarCount === 0) {
    return {
      ...plan,
      executed: false,
      verified: false,
      codesignVerified: false,
      failureCode: 'MISSING_NODE24_SIDECAR',
      e14Status: plan.isAdHoc ? E14_AD_HOC_STATUS : E14_SINGLE_CERT_STATUS,
    };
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
    codesignVerified: true,
    // P1-07: Decouple single codesign verification from E14 two-install Keychain ACL matrix!
    e14Status: plan.isAdHoc ? E14_AD_HOC_STATUS : E14_SINGLE_CERT_STATUS,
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
    console.log(`codesignVerified: ${result.codesignVerified}`);
    console.log(`E14 Status: ${result.e14Status}`);
    for (const step of result.steps) {
      console.log(`  [${step.stage}] ${step.command} ${step.args.join(' ')}`);
    }
  }
  // Bugbot #5108749412 / R2-P2-05: Non-dry-run failure MUST exit with non-zero code!
  if (!dryRun && (result.failureCode || !result.verified)) {
    process.exitCode = 1;
  }
}
