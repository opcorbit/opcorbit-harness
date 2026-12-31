#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Deterministic Code Hygiene & UI Baseline Guard Mechanical Gate (PR-Clean-2).
 * Zero external dependencies beyond repository-installed `typescript`.
 * Pure static ESM only (never calls `createRequire` to preserve R4-01 Direction 3).
 *
 * Rules:
 * 1. UI-BASELINE-GUARD (strict 0 tolerance, zero allowlist)
 * 2. subpackageLockfiles (path allowlist + maxCount dual ratchet)
 * 3. nonEmptyDirGitkeeps (path allowlist + maxCount dual ratchet)
 * 4. duplicateIdentityExports (TS AST path allowlist + maxCount dual ratchet)
 * 5. oversizedSourceFiles (>1000L non-test source, path allowlist + maxCount dual ratchet)
 * 6. deadExports (non-test runtime value exports, maxCount ratchet)
 *
 * Usage:
 *   node scripts/check-code-hygiene.mjs [--root <dir>] [--budget <path>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'out',
  'coverage',
  'target',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.icns',
  '.ico',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.pdf',
  '.zip',
  '.wasm',
]);

const UI_BASELINE_ACTIVE_ROOTS = [
  'AGENTS.md',
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'BETS.md',
  'DESIGN.md',
  'docs',
  'work',
  'contracts',
  'app',
  'features',
  'src',
  'apps/desktop',
  'packages',
];

// Segmented to prevent false positives in downstream plain-text scanners while preserving exact matching.
const FORBIDDEN_UI_ANCHORS = [
  ['opcorbit-mac-', 'hifi-v0.9'].join(''),
  ['6981', 'dd67'].join(''),
  ['review-v6-', '164'].join(''),
  ['six-platform-', 'design-constitution'].join(''),
  ['功能', '中心'].join(''),
];

const DUPLICATE_IDENTITY_EXPORTS = new Set([
  'INTERNAL_SELF_USE_NOTICE',
  'ExecutionMode',
]);

const FRAMEWORK_CONVENTION_EXPORTS = new Set([
  'default',
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'HEAD',
  'dynamic',
  'revalidate',
  'runtime',
  'metadata',
  'viewport',
  'generateMetadata',
  'config',
  'middleware',
  'register',
]);

const CONTRACT_VERSION_EXPORT_REGEX = /^[A-Z0-9_]+(?:_SCHEMA_VERSION|_VERSION)$/;
const TS_SOURCE_EXT_REGEX = /\.[cm]?tsx?$/i;
const JS_TS_REF_EXT_REGEX = /\.[cm]?[jt]sx?$/i;
const OVERSIZED_SOURCE_EXT_REGEX = /\.(?:[cm]?[jt]sx?|rs|css)$/i;
const SUBPACKAGE_LOCKFILE_REGEX = /^packages\/plane1-[^/]+\/(?:.*\/)?pnpm-lock\.yaml$/;
const IDENTIFIER_TOKEN_REGEX = /[A-Za-z_$][A-Za-z0-9_$]*/g;
const OVERSIZED_LINE_LIMIT = 1000;
const BINARY_PROBE_BYTES = 8192;

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeToPosix(inputPath) {
  return inputPath.replace(/\\/g, '/');
}

function isTestPath(relPosix) {
  return (
    relPosix === 'tests' ||
    relPosix.startsWith('tests/') ||
    /(?:^|\/)(?:__tests__|tests|testing)(?:\/|$)/.test(relPosix) ||
    /\.(?:test|spec)\.[^/]+$/i.test(relPosix)
  );
}

function isMobilePath(relPosix) {
  return relPosix === 'apps/mobile' || relPosix.startsWith('apps/mobile/');
}

function isDeclarationFile(relPosix) {
  return /\.d\.[cm]?ts$/i.test(relPosix);
}

function getScriptKind(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function countPhysicalLines(content) {
  if (content.length === 0) return 0;
  const lines = content.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  if (lines.at(-1) === '') lines.pop();
  return lines.length;
}

function isBinaryBuffer(buf) {
  const limit = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function hasModifier(node, kind) {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods && mods.some((m) => m.kind === kind));
}

function collectBindingNames(node, out) {
  if (ts.isIdentifier(node)) {
    out.push(node.text);
    return;
  }
  if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
    for (const el of node.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingNames(el.name, out);
      }
    }
  }
}

function walkRegularFiles(rootDir) {
  const files = [];

  function visit(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        visit(absPath);
      } else if (entry.isFile()) {
        const rel = normalizeToPosix(path.relative(rootDir, absPath));
        files.push({
          absPath,
          rel,
          name: entry.name,
          ext: path.extname(entry.name).toLowerCase(),
        });
      }
    }
  }

  visit(rootDir);
  files.sort((a, b) => compareCodeUnits(a.rel, b.rel));
  return files;
}

function isInsideUiBaselineRoots(relPosix) {
  for (const root of UI_BASELINE_ACTIVE_ROOTS) {
    if (relPosix === root || relPosix.startsWith(`${root}/`)) {
      return true;
    }
  }
  return false;
}

function evaluateUiBaselineGuard(files) {
  const violations = [];
  const anchorsLower = FORBIDDEN_UI_ANCHORS.map((anchor) => ({
    anchor,
    lower: anchor.toLowerCase(),
  }));
  let scannedFiles = 0;

  for (const file of files) {
    if (!isInsideUiBaselineRoots(file.rel)) continue;
    if (isMobilePath(file.rel)) continue;
    if (isTestPath(file.rel)) continue;
    if (file.rel === 'scripts/check-code-hygiene.mjs') continue;
    if (BINARY_EXTENSIONS.has(file.ext)) continue;

    let buf;
    try {
      buf = fs.readFileSync(file.absPath);
    } catch {
      continue;
    }
    if (isBinaryBuffer(buf)) continue;

    scannedFiles += 1;
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const lines = text.split(/\r\n|\n|\r/);
    for (let i = 0; i < lines.length; i += 1) {
      const lineLower = lines[i].toLowerCase();
      for (const { anchor, lower } of anchorsLower) {
        if (lineLower.includes(lower)) {
          const lineNum = i + 1;
          violations.push({
            file: file.rel,
            line: lineNum,
            keyword: anchor,
            formatted: `${file.rel}:${lineNum} -> forbidden legacy UI anchor "${anchor}"`,
          });
        }
      }
    }
  }

  return {
    rule: 'UI-BASELINE-GUARD',
    status: violations.length === 0 ? 'PASS' : 'FAIL',
    scannedFiles,
    actualCount: violations.length,
    maxCount: 0,
    headroom: 0,
    violations,
  };
}

function evaluatePathRatchet(rule, actualPaths, ruleBudget) {
  const allowedPaths = [...ruleBudget.allowedLegacyPaths].sort(compareCodeUnits);
  const allowedSet = new Set(allowedPaths);
  const actualSet = new Set(actualPaths);
  const unexpectedPaths = actualPaths.filter((p) => !allowedSet.has(p));
  const clearedLegacyPaths = allowedPaths.filter((p) => !actualSet.has(p));
  const overBudget = actualPaths.length > ruleBudget.maxCount;
  const violations = [];

  for (const p of unexpectedPaths) {
    violations.push({
      file: p,
      reason: `Path is not in allowedLegacyPaths for ${rule}`,
      formatted: `${p} [UNALLOWED_PATH] (not in scripts/hygiene-budget.json ${rule}.allowedLegacyPaths)`,
    });
  }
  if (overBudget) {
    violations.push({
      file: 'scripts/hygiene-budget.json',
      reason: `Actual count ${actualPaths.length} exceeds maxCount ${ruleBudget.maxCount}`,
      formatted: `${rule}: actualCount=${actualPaths.length} > maxCount=${ruleBudget.maxCount}`,
    });
  }

  return {
    rule,
    status: violations.length === 0 ? 'PASS' : 'FAIL',
    actualCount: actualPaths.length,
    maxCount: ruleBudget.maxCount,
    headroom: Math.max(0, ruleBudget.maxCount - actualPaths.length),
    actualPaths,
    unexpectedPaths,
    clearedLegacyPaths,
    violations,
  };
}

function collectSubpackageLockfiles(files) {
  return files
    .filter((f) => SUBPACKAGE_LOCKFILE_REGEX.test(f.rel))
    .map((f) => f.rel)
    .sort(compareCodeUnits);
}

function collectNonEmptyDirGitkeeps(files) {
  const hits = [];
  for (const file of files) {
    if (file.name !== '.gitkeep') continue;
    const dir = path.dirname(file.absPath);
    let siblings;
    try {
      siblings = fs.readdirSync(dir);
    } catch {
      continue;
    }
    if (siblings.length > 1) {
      hits.push(file.rel);
    }
  }
  hits.sort(compareCodeUnits);
  return hits;
}

function collectDuplicateIdentityExports(files, textCache) {
  const hits = [];
  const details = [];

  for (const file of files) {
    if (!TS_SOURCE_EXT_REGEX.test(file.rel)) continue;
    if (isDeclarationFile(file.rel) || isTestPath(file.rel)) continue;
    if (file.rel === 'contracts/identity.ts' || file.rel === 'contracts/index.ts') {
      continue;
    }

    const content = textCache.get(file.rel);
    if (
      content === undefined ||
      (!content.includes('INTERNAL_SELF_USE_NOTICE') &&
        !content.includes('ExecutionMode'))
    ) {
      continue;
    }

    const sf = ts.createSourceFile(
      file.absPath,
      content,
      ts.ScriptTarget.Latest,
      true,
      getScriptKind(file.absPath),
    );
    const matchedSymbols = new Set();

    for (const stmt of sf.statements) {
      if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            const names = [];
            collectBindingNames(decl.name, names);
            for (const name of names) {
              if (DUPLICATE_IDENTITY_EXPORTS.has(name)) {
                matchedSymbols.add(name);
              }
            }
          }
        } else if (
          (ts.isTypeAliasDeclaration(stmt) ||
            ts.isInterfaceDeclaration(stmt) ||
            ts.isFunctionDeclaration(stmt) ||
            ts.isClassDeclaration(stmt) ||
            ts.isEnumDeclaration(stmt)) &&
          stmt.name &&
          DUPLICATE_IDENTITY_EXPORTS.has(stmt.name.text)
        ) {
          matchedSymbols.add(stmt.name.text);
        }
      } else if (
        ts.isExportDeclaration(stmt) &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        for (const el of stmt.exportClause.elements) {
          if (DUPLICATE_IDENTITY_EXPORTS.has(el.name.text)) {
            matchedSymbols.add(el.name.text);
          }
        }
      }
    }

    if (matchedSymbols.size > 0) {
      hits.push(file.rel);
      details.push({
        file: file.rel,
        symbols: [...matchedSymbols].sort(compareCodeUnits),
      });
    }
  }

  hits.sort(compareCodeUnits);
  return { paths: hits, details };
}

function collectOversizedSourceFiles(files, textCache) {
  const hits = [];
  const lineCounts = {};

  for (const file of files) {
    if (!OVERSIZED_SOURCE_EXT_REGEX.test(file.rel)) continue;
    if (isDeclarationFile(file.rel) || isTestPath(file.rel)) continue;

    const content = textCache.get(file.rel);
    if (content === undefined) continue;

    const lines = countPhysicalLines(content);
    if (lines > OVERSIZED_LINE_LIMIT) {
      hits.push(file.rel);
      lineCounts[file.rel] = lines;
    }
  }

  hits.sort(compareCodeUnits);
  return { paths: hits, lineCounts };
}

function evaluateDeadExports(files, textCache, ruleBudget) {
  // 1. Build lexical identifier -> Set<file> inverted index across ALL non-mobile JS/TS files (prod + tests + scripts)
  const tokenToFiles = new Map();
  for (const file of files) {
    if (!JS_TS_REF_EXT_REGEX.test(file.rel)) continue;
    if (isMobilePath(file.rel)) continue;
    const content = textCache.get(file.rel);
    if (content === undefined) continue;

    const matches = content.match(IDENTIFIER_TOKEN_REGEX);
    if (!matches) continue;
    const uniqueTokens = new Set(matches);
    for (const token of uniqueTokens) {
      let fileSet = tokenToFiles.get(token);
      if (!fileSet) {
        fileSet = new Set();
        tokenToFiles.set(token, fileSet);
      }
      fileSet.add(file.rel);
    }
  }

  // 2. Extract non-test runtime value exports (excluding apps/mobile/** and *.d.ts)
  const deadItems = [];
  let totalRuntimeExports = 0;

  for (const file of files) {
    if (!TS_SOURCE_EXT_REGEX.test(file.rel)) continue;
    if (isDeclarationFile(file.rel) || isTestPath(file.rel) || isMobilePath(file.rel)) {
      continue;
    }
    const content = textCache.get(file.rel);
    if (content === undefined) continue;

    const sf = ts.createSourceFile(
      file.absPath,
      content,
      ts.ScriptTarget.Latest,
      true,
      getScriptKind(file.absPath),
    );

    const localTypeOnlyNames = new Set();
    const localRuntimeNames = new Set();
    for (const stmt of sf.statements) {
      if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) {
        if (stmt.name) localTypeOnlyNames.add(stmt.name.text);
      } else if (
        ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)
      ) {
        if (stmt.name) localRuntimeNames.add(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          const names = [];
          collectBindingNames(decl.name, names);
          for (const n of names) localRuntimeNames.add(n);
        }
      }
    }

    const exportedNames = new Set();
    for (const stmt of sf.statements) {
      const isExport = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);
      const isDeclare = hasModifier(stmt, ts.SyntaxKind.DeclareKeyword);

      if (isExport && !isDefault && !isDeclare) {
        if (
          ts.isFunctionDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt)
        ) {
          if (stmt.name) exportedNames.add(stmt.name.text);
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            const names = [];
            collectBindingNames(decl.name, names);
            for (const n of names) exportedNames.add(n);
          }
        }
      } else if (
        ts.isExportDeclaration(stmt) &&
        !stmt.moduleSpecifier &&
        !stmt.isTypeOnly &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const localName = el.propertyName ? el.propertyName.text : el.name.text;
          if (localTypeOnlyNames.has(localName) && !localRuntimeNames.has(localName)) {
            continue;
          }
          exportedNames.add(el.name.text);
        }
      }
    }

    const sortedNames = [...exportedNames].sort(compareCodeUnits);
    for (const name of sortedNames) {
      if (
        FRAMEWORK_CONVENTION_EXPORTS.has(name) ||
        CONTRACT_VERSION_EXPORT_REGEX.test(name)
      ) {
        continue;
      }
      totalRuntimeExports += 1;

      const refs = tokenToFiles.get(name);
      let hasExternalRef = false;
      if (refs) {
        for (const refFile of refs) {
          if (refFile !== file.rel) {
            hasExternalRef = true;
            break;
          }
        }
      }
      if (!hasExternalRef) {
        deadItems.push({
          file: file.rel,
          name,
          formatted: `${file.rel} -> ${name}`,
        });
      }
    }
  }

  const violations = [];
  if (deadItems.length > ruleBudget.maxCount) {
    violations.push({
      file: 'scripts/hygiene-budget.json',
      reason: `Runtime dead exports count ${deadItems.length} exceeds maxCount ${ruleBudget.maxCount}`,
      formatted: `deadExports: actualCount=${deadItems.length} > maxCount=${ruleBudget.maxCount} (+${deadItems.length - ruleBudget.maxCount} over budget)`,
    });
  }

  return {
    rule: 'deadExports',
    status: violations.length === 0 ? 'PASS' : 'FAIL',
    actualCount: deadItems.length,
    totalRuntimeExports,
    maxCount: ruleBudget.maxCount,
    headroom: Math.max(0, ruleBudget.maxCount - deadItems.length),
    sampleDeadExports: deadItems.slice(0, 25).map((item) => item.formatted),
    violations,
  };
}

function loadAndValidateBudget(budgetPath) {
  if (!fs.existsSync(budgetPath)) {
    throw new Error(`Budget file does not exist: ${budgetPath}`);
  }
  const raw = fs.readFileSync(budgetPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Budget file is not a valid JSON object: ${budgetPath}`);
  }

  const pathRules = [
    'subpackageLockfiles',
    'nonEmptyDirGitkeeps',
    'duplicateIdentityExports',
    'oversizedSourceFiles',
  ];
  for (const key of pathRules) {
    const entry = parsed[key];
    if (
      !entry ||
      typeof entry !== 'object' ||
      !Number.isInteger(entry.maxCount) ||
      entry.maxCount < 0 ||
      !Array.isArray(entry.allowedLegacyPaths) ||
      !entry.allowedLegacyPaths.every((p) => typeof p === 'string')
    ) {
      throw new Error(`Invalid budget entry for "${key}" in ${budgetPath}`);
    }
  }

  const dead = parsed.deadExports;
  if (
    !dead ||
    typeof dead !== 'object' ||
    !Number.isInteger(dead.maxCount) ||
    dead.maxCount < 0
  ) {
    throw new Error(`Invalid budget entry for "deadExports" in ${budgetPath}`);
  }

  return parsed;
}

export function runCodeHygieneCheck(options = {}) {
  const startMs = Date.now();
  const rootDir = fs.existsSync(options.rootDir ?? DEFAULT_ROOT)
    ? fs.realpathSync(path.resolve(options.rootDir ?? DEFAULT_ROOT))
    : path.resolve(options.rootDir ?? DEFAULT_ROOT);
  const budgetPath = options.budgetPath
    ? path.resolve(options.budgetPath)
    : path.join(rootDir, 'scripts', 'hygiene-budget.json');

  const budget = loadAndValidateBudget(budgetPath);
  const files = walkRegularFiles(rootDir);

  // Pre-read JS/TS/RS/CSS files once to avoid duplicate disk I/O across rules 4, 5, 6
  const textCache = new Map();
  for (const file of files) {
    if (
      !OVERSIZED_SOURCE_EXT_REGEX.test(file.rel) &&
      !JS_TS_REF_EXT_REGEX.test(file.rel)
    ) {
      continue;
    }
    try {
      const buf = fs.readFileSync(file.absPath);
      if (isBinaryBuffer(buf)) continue;
      textCache.set(file.rel, buf.toString('utf8'));
    } catch {
      // Skip unreadable files gracefully
    }
  }

  const uiGuard = evaluateUiBaselineGuard(files);
  const subpackageLockfiles = evaluatePathRatchet(
    'subpackageLockfiles',
    collectSubpackageLockfiles(files),
    budget.subpackageLockfiles,
  );
  const nonEmptyDirGitkeeps = evaluatePathRatchet(
    'nonEmptyDirGitkeeps',
    collectNonEmptyDirGitkeeps(files),
    budget.nonEmptyDirGitkeeps,
  );
  const dupIdentity = collectDuplicateIdentityExports(files, textCache);
  const duplicateIdentityExports = evaluatePathRatchet(
    'duplicateIdentityExports',
    dupIdentity.paths,
    budget.duplicateIdentityExports,
  );
  duplicateIdentityExports.details = dupIdentity.details;

  const oversized = collectOversizedSourceFiles(files, textCache);
  const oversizedSourceFiles = evaluatePathRatchet(
    'oversizedSourceFiles',
    oversized.paths,
    budget.oversizedSourceFiles,
  );

  const deadExports = evaluateDeadExports(files, textCache, budget.deadExports);

  const checks = [
    uiGuard,
    subpackageLockfiles,
    nonEmptyDirGitkeeps,
    duplicateIdentityExports,
    oversizedSourceFiles,
    deadExports,
  ];
  const passed = checks.every((c) => c.status === 'PASS');
  const headroomNotes = checks
    .filter((c) => c.status === 'PASS' && c.headroom > 0)
    .map(
      (c) =>
        `${c.rule}: actual=${c.actualCount} < maxCount=${c.maxCount} (headroom=${c.headroom}; consider tightening scripts/hygiene-budget.json)`,
    );

  return {
    passed,
    rootDir: normalizeToPosix(rootDir),
    budgetPath: normalizeToPosix(budgetPath),
    durationMs: Date.now() - startMs,
    checks,
    headroomNotes,
  };
}

function printUsage() {
  return [
    'Usage: node scripts/check-code-hygiene.mjs [options]',
    '',
    'Options:',
    '  --root <dir>     Repository root directory (default: repo root)',
    '  --budget <path>  Path to hygiene-budget.json (default: <root>/scripts/hygiene-budget.json)',
    '  --json           Emit machine-readable JSON report',
    '  --help           Show this help text',
  ].join('\n');
}

function main() {
  const argv = process.argv.slice(2);
  let rootDir = DEFAULT_ROOT;
  let budgetPath;
  let jsonMode = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${printUsage()}\n`);
      process.exit(0);
    }
    if (arg === '--json') {
      jsonMode = true;
      continue;
    }
    if (arg === '--root') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        process.stderr.write('[check-code-hygiene] Missing value for --root\n');
        process.exit(2);
      }
      rootDir = path.resolve(next);
      i += 1;
      continue;
    }
    if (arg === '--budget') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        process.stderr.write('[check-code-hygiene] Missing value for --budget\n');
        process.exit(2);
      }
      budgetPath = path.resolve(process.cwd(), next);
      i += 1;
      continue;
    }
    process.stderr.write(`[check-code-hygiene] Unknown argument: ${arg}\n`);
    process.exit(2);
  }

  let report;
  try {
    report = runCodeHygieneCheck({ rootDir, budgetPath });
  } catch (err) {
    process.stderr.write(
      `[check-code-hygiene] ERROR: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.passed ? 0 : 1);
  }

  const lines = [];
  for (const check of report.checks) {
    const countSummary =
      check.rule === 'deadExports'
        ? `${check.actualCount}/${check.maxCount} (runtimeExports=${check.totalRuntimeExports})`
        : `${check.actualCount}/${check.maxCount}`;
    lines.push(
      `[check-code-hygiene] ${check.status} ${check.rule}: ${countSummary}`,
    );
    if (check.violations.length > 0) {
      for (const v of check.violations) {
        lines.push(`  - ${v.formatted}`);
      }
    }
  }
  for (const note of report.headroomNotes) {
    lines.push(`[check-code-hygiene] HEADROOM ${note}`);
  }
  lines.push(
    `[check-code-hygiene] ${report.passed ? 'PASS' : 'FAIL'} (${report.durationMs}ms)`,
  );

  if (report.passed) {
    process.stdout.write(`${lines.join('\n')}\n`);
    process.exit(0);
  }
  process.stderr.write(`${lines.join('\n')}\n`);
  process.exit(1);
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main();
}
