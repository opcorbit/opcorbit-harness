#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Desktop Boundary & Symlink Integrity Mechanical Gate (Role I · W1-I-Tools).
 *
 * Enforces:
 * 1. Production source code under `app/cockpit/**` and `features/**` MUST NOT contain
 *    ad-hoc platform sniffing (`isMac`, `navigator.platform`, `__TAURI__`, `__TAURI_INTERNALS__`)
 *    or reverse imports of `apps/desktop/src/lib/themeMode.ts` / `apps/desktop/**` / `@tauri-apps/*`.
 * 2. `CLAUDE.md` at repository root MUST be a symbolic link pointing directly to `AGENTS.md`
 *    (never a standalone regular file or broken/divergent symlink).
 *
 * Usage:
 *   node scripts/verify-desktop-boundary.mjs [--root <dir>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  'out',
  'coverage',
  'tests',
  '__tests__',
]);

const SCAN_ROOTS = ['app/cockpit', 'features'];

const FORBIDDEN_IDENTIFIERS = new Set([
  'isMac',
  '__TAURI__',
  '__TAURI_INTERNALS__',
]);

function normalizeToPosix(p) {
  return p.replace(/\\/g, '/');
}

function isTestFile(fileName) {
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(fileName);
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

function isInsideRoot(realRoot, targetPath) {
  const rel = path.relative(realRoot, targetPath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function collectProductionSources(
  dir,
  realRoot,
  out,
  symlinkViolations,
  visitedRealDirs,
  visitedRealFiles,
) {
  if (!fs.existsSync(dir)) {
    // Also detect dangling symlink directly at `dir`
    try {
      const lstat = fs.lstatSync(dir);
      if (lstat.isSymbolicLink()) {
        const rel = normalizeToPosix(path.relative(realRoot, dir));
        symlinkViolations.push({
          file: rel,
          line: 1,
          column: 1,
          ruleId: 'DESKTOP-BOUNDARY-SYMLINK-ESCAPE',
          token: fs.readlinkSync(dir, 'utf8'),
          reason: 'Dangling symlink inside desktop-boundary scan root',
          formatted: `${rel}:1 -> dangling symlink [DESKTOP-BOUNDARY-SYMLINK-ESCAPE]`,
        });
      }
    } catch {
      // Truly missing directory
    }
    return;
  }

  const handleSymlink = (linkPath) => {
    const relLink = normalizeToPosix(path.relative(realRoot, linkPath));
    const rawTarget = fs.readlinkSync(linkPath, 'utf8');
    const lexicalTarget = path.resolve(path.dirname(linkPath), rawTarget);
    const relLexical = normalizeToPosix(path.relative(realRoot, lexicalTarget));

    let realTarget;
    try {
      realTarget = fs.realpathSync(linkPath);
    } catch {
      symlinkViolations.push({
        file: relLink,
        line: 1,
        column: 1,
        ruleId: 'DESKTOP-BOUNDARY-SYMLINK-ESCAPE',
        token: rawTarget,
        reason: `Dangling symlink "${rawTarget}" inside shared UI/cockpit boundary`,
        formatted: `${relLink}:1 -> ${rawTarget} [DESKTOP-BOUNDARY-SYMLINK-ESCAPE] (dangling symlink)`,
      });
      return;
    }

    if (!isInsideRoot(realRoot, realTarget)) {
      symlinkViolations.push({
        file: relLink,
        line: 1,
        column: 1,
        ruleId: 'DESKTOP-BOUNDARY-SYMLINK-ESCAPE',
        token: normalizeToPosix(realTarget),
        reason: `Symlink escapes repository root (${normalizeToPosix(realTarget)})`,
        formatted: `${relLink}:1 -> ${normalizeToPosix(realTarget)} [DESKTOP-BOUNDARY-SYMLINK-ESCAPE] (escapes repo root)`,
      });
      return;
    }

    const relReal = normalizeToPosix(path.relative(realRoot, realTarget));
    if (
      /^apps\/desktop(?:\/|$)/i.test(relReal) ||
      /^apps\/desktop(?:\/|$)/i.test(relLexical)
    ) {
      symlinkViolations.push({
        file: relLink,
        line: 1,
        column: 1,
        ruleId: 'DESKTOP-BOUNDARY-REVERSE-IMPORT',
        token: relReal,
        reason: `Symlink targets apps/desktop/** (${relReal})`,
        formatted: `${relLink}:1 -> ${relReal} [DESKTOP-BOUNDARY-REVERSE-IMPORT] (symlink to apps/desktop)`,
      });
      return;
    }

    // Valid in-repo symlink: MUST NOT skip! Follow with cycle guard and AST-scan all targets.
    const targetStat = fs.statSync(realTarget);
    if (targetStat.isDirectory()) {
      if (visitedRealDirs.has(realTarget)) return;
      visitedRealDirs.add(realTarget);
      collectProductionSources(
        realTarget,
        realRoot,
        out,
        symlinkViolations,
        visitedRealDirs,
        visitedRealFiles,
      );
    } else if (targetStat.isFile()) {
      const base = path.basename(realTarget);
      if (
        !isTestFile(base) &&
        SOURCE_EXTENSIONS.has(path.extname(base).toLowerCase()) &&
        !visitedRealFiles.has(realTarget)
      ) {
        visitedRealFiles.add(realTarget);
        out.push({ absFile: realTarget, displayRelFile: relLink });
      }
    }
  };

  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink()) {
    handleSymlink(dir);
    return;
  }
  if (stat.isFile()) {
    const realFile = fs.realpathSync(dir);
    const base = path.basename(realFile);
    if (
      !isTestFile(base) &&
      SOURCE_EXTENSIONS.has(path.extname(base).toLowerCase()) &&
      !visitedRealFiles.has(realFile)
    ) {
      visitedRealFiles.add(realFile);
      out.push({
        absFile: realFile,
        displayRelFile: normalizeToPosix(path.relative(realRoot, dir)),
      });
    }
    return;
  }

  const realDir = fs.realpathSync(dir);
  visitedRealDirs.add(realDir);

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      handleSymlink(full);
      continue;
    }
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const childReal = fs.realpathSync(full);
      if (visitedRealDirs.has(childReal)) continue;
      collectProductionSources(
        full,
        realRoot,
        out,
        symlinkViolations,
        visitedRealDirs,
        visitedRealFiles,
      );
    } else if (entry.isFile()) {
      if (
        !isTestFile(entry.name) &&
        SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
      ) {
        const realFile = fs.realpathSync(full);
        if (!visitedRealFiles.has(realFile)) {
          visitedRealFiles.add(realFile);
          out.push({
            absFile: realFile,
            displayRelFile: normalizeToPosix(path.relative(realRoot, full)),
          });
        }
      }
    }
  }
}

const RESOLVE_CANDIDATE_SUFFIXES = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.js',
  '/index.jsx',
  '/index.mjs',
];

function resolveRealPathOrAncestor(absPath) {
  try {
    return fs.realpathSync(absPath);
  } catch {
    const trailing = [];
    let current = path.resolve(absPath);
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      trailing.unshift(path.basename(current));
      current = parent;
      if (fs.existsSync(current)) {
        try {
          const realAncestor = fs.realpathSync(current);
          return path.join(realAncestor, ...trailing);
        } catch {
          return null;
        }
      }
    }
  }
}

function collectCandidatePaths(candidateBase) {
  const bases = [candidateBase];
  if (candidateBase.endsWith('.js')) {
    bases.push(
      candidateBase.slice(0, -3) + '.ts',
      candidateBase.slice(0, -3) + '.tsx',
    );
  } else if (candidateBase.endsWith('.mjs')) {
    bases.push(candidateBase.slice(0, -4) + '.mts');
  } else if (candidateBase.endsWith('.cjs')) {
    bases.push(candidateBase.slice(0, -4) + '.cts');
  }

  const hits = [];
  for (const base of bases) {
    for (const suffix of RESOLVE_CANDIDATE_SUFFIXES) {
      const probe = base + suffix;
      if (fs.existsSync(probe)) {
        hits.push(path.resolve(probe));
      }
    }
  }
  if (hits.length === 0) {
    hits.push(path.resolve(candidateBase));
  }
  return hits;
}

function isForbiddenDesktopSpecifier(specifier, fromFile, rootDir) {
  const normalized = normalizeToPosix(specifier.trim());
  if (/^@tauri-apps(?:\/|$)/i.test(normalized)) {
    return {
      ruleId: 'DESKTOP-BOUNDARY-TAURI-IMPORT',
      reason: 'Shared web/cockpit/features code must not import @tauri-apps/*',
    };
  }
  if (/(?:^|\/)apps\/desktop(?:\/|$)/i.test(normalized)) {
    return {
      ruleId: 'DESKTOP-BOUNDARY-REVERSE-IMPORT',
      reason:
        'Shared web/cockpit/features code must not reverse-import apps/desktop/** (including themeMode.ts)',
    };
  }
  if (
    normalized.startsWith('./') ||
    normalized.startsWith('../') ||
    normalized === '.' ||
    normalized === '..'
  ) {
    const candidateBase = path.resolve(path.dirname(fromFile), normalized);
    const lexicalRel = normalizeToPosix(path.relative(rootDir, candidateBase));
    if (/^apps\/desktop(?:\/|$)/i.test(lexicalRel)) {
      return {
        ruleId: 'DESKTOP-BOUNDARY-REVERSE-IMPORT',
        reason: `Relative import resolves into apps/desktop/** (${lexicalRel})`,
      };
    }

    // N-P1-01 + Bugbot 5109881762: resolve symlinks (including out-of-scan repo-root trampolines)
    // via realpathSync so imports like `../deskalias/src/lib/themeMode` cannot bypass desktop boundary.
    const candidates = collectCandidatePaths(candidateBase);
    for (const candidate of candidates) {
      const realTarget = resolveRealPathOrAncestor(candidate);
      if (realTarget === null) continue;
      if (!isInsideRoot(rootDir, realTarget)) {
        return {
          ruleId: 'DESKTOP-BOUNDARY-SYMLINK-ESCAPE',
          reason: `Relative import escapes repository root via symlink (${normalizeToPosix(realTarget)})`,
        };
      }
      const realRel = normalizeToPosix(path.relative(rootDir, realTarget));
      if (/^apps\/desktop(?:\/|$)/i.test(realRel)) {
        return {
          ruleId: 'DESKTOP-BOUNDARY-REVERSE-IMPORT',
          reason: `Relative import resolves via symlink into apps/desktop/** (${realRel})`,
        };
      }
    }
  }
  return null;
}

function scanSourceFile(rootDir, absFile, displayRelFile) {
  const relFile =
    displayRelFile ?? normalizeToPosix(path.relative(rootDir, absFile));
  const raw = fs.readFileSync(absFile, 'utf8');
  const sf = ts.createSourceFile(
    absFile,
    raw,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(absFile),
  );
  const violations = [];
  const seen = new Set();

  function addViolation(node, ruleId, token, reason) {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const lineNum = line + 1;
    const colNum = character + 1;
    const key = `${relFile}:${lineNum}:${colNum}:${ruleId}:${token}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({
      file: relFile,
      line: lineNum,
      column: colNum,
      ruleId,
      token,
      reason,
      formatted: `${relFile}:${lineNum} -> ${token} [${ruleId}] (${reason})`,
    });
  }

  function inspectSpecifier(node, specifier) {
    const hit = isForbiddenDesktopSpecifier(specifier, absFile, rootDir);
    if (hit) {
      addViolation(node, hit.ruleId, specifier, hit.reason);
    }
  }

  function visit(node) {
    // 1. Static imports / re-exports / import type / require() / dynamic import()
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      inspectSpecifier(node.moduleSpecifier, node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      inspectSpecifier(node.moduleSpecifier, node.moduleSpecifier.text);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      inspectSpecifier(node.argument.literal, node.argument.literal.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const arg0 = node.arguments[0];
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isReq = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (
        (isDynImport || isReq) &&
        arg0 &&
        (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))
      ) {
        inspectSpecifier(arg0, arg0.text);
      }
    }

    // 2. Forbidden platform sniffing identifiers (`isMac`, `__TAURI__`, `__TAURI_INTERNALS__`)
    if (ts.isIdentifier(node) && FORBIDDEN_IDENTIFIERS.has(node.text)) {
      addViolation(
        node,
        'DESKTOP-BOUNDARY-PLATFORM-SNIFF',
        node.text,
        `Forbidden platform sniffing identifier "${node.text}"; use contracts/platform-capability.ts instead`,
      );
    }

    // 3. `navigator.platform` or `navigator['platform']`
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'platform') {
      const target = node.expression;
      const isNavigator =
        (ts.isIdentifier(target) && target.text === 'navigator') ||
        (ts.isPropertyAccessExpression(target) && target.name.text === 'navigator');
      if (isNavigator) {
        addViolation(
          node,
          'DESKTOP-BOUNDARY-PLATFORM-SNIFF',
          'navigator.platform',
          'Forbidden navigator.platform check; use contracts/platform-capability.ts instead',
        );
      }
    } else if (ts.isElementAccessExpression(node) && node.argumentExpression) {
      const arg = node.argumentExpression;
      const key =
        ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)
          ? arg.text
          : null;
      if (key === '__TAURI__' || key === '__TAURI_INTERNALS__') {
        addViolation(
          node,
          'DESKTOP-BOUNDARY-PLATFORM-SNIFF',
          key,
          `Forbidden Tauri global probe "${key}"; use contracts/platform-capability.ts instead`,
        );
      } else if (key === 'platform') {
        const target = node.expression;
        const isNavigator =
          (ts.isIdentifier(target) && target.text === 'navigator') ||
          (ts.isPropertyAccessExpression(target) && target.name.text === 'navigator');
        if (isNavigator) {
          addViolation(
            node,
            'DESKTOP-BOUNDARY-PLATFORM-SNIFF',
            "navigator['platform']",
            'Forbidden navigator.platform check; use contracts/platform-capability.ts instead',
          );
        }
      }
    }

    // 4. `'__TAURI__' in window` / `'__TAURI_INTERNALS__' in globalThis`
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      (ts.isStringLiteral(node.left) || ts.isNoSubstitutionTemplateLiteral(node.left)) &&
      (node.left.text === '__TAURI__' || node.left.text === '__TAURI_INTERNALS__')
    ) {
      addViolation(
        node,
        'DESKTOP-BOUNDARY-PLATFORM-SNIFF',
        node.left.text,
        `Forbidden Tauri global check "${node.left.text}"; use contracts/platform-capability.ts instead`,
      );
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

function checkClaudeSymlink(rootDir) {
  const claudePath = path.join(rootDir, 'CLAUDE.md');
  const agentsPath = path.join(rootDir, 'AGENTS.md');
  const violations = [];

  let stat;
  try {
    stat = fs.lstatSync(claudePath);
  } catch {
    violations.push({
      file: 'CLAUDE.md',
      line: 1,
      column: 1,
      ruleId: 'DESKTOP-BOUNDARY-CLAUDE-SYMLINK',
      token: 'CLAUDE.md',
      reason: 'CLAUDE.md is missing (must be a symbolic link to AGENTS.md)',
      formatted: 'CLAUDE.md:1 -> CLAUDE.md [DESKTOP-BOUNDARY-CLAUDE-SYMLINK] (missing)',
    });
    return violations;
  }

  if (!stat.isSymbolicLink()) {
    violations.push({
      file: 'CLAUDE.md',
      line: 1,
      column: 1,
      ruleId: 'DESKTOP-BOUNDARY-CLAUDE-SYMLINK',
      token: 'CLAUDE.md',
      reason: 'CLAUDE.md must be a symbolic link to AGENTS.md, not a standalone file',
      formatted:
        'CLAUDE.md:1 -> CLAUDE.md [DESKTOP-BOUNDARY-CLAUDE-SYMLINK] (not a symlink)',
    });
    return violations;
  }

  const target = fs.readlinkSync(claudePath, 'utf8');
  if (target !== 'AGENTS.md') {
    violations.push({
      file: 'CLAUDE.md',
      line: 1,
      column: 1,
      ruleId: 'DESKTOP-BOUNDARY-CLAUDE-SYMLINK',
      token: target,
      reason: `CLAUDE.md symlink must point directly to "AGENTS.md", got "${target}"`,
      formatted: `CLAUDE.md:1 -> ${target} [DESKTOP-BOUNDARY-CLAUDE-SYMLINK] (unexpected target)`,
    });
  } else if (!fs.existsSync(agentsPath)) {
    violations.push({
      file: 'CLAUDE.md',
      line: 1,
      column: 1,
      ruleId: 'DESKTOP-BOUNDARY-CLAUDE-SYMLINK',
      token: 'AGENTS.md',
      reason: 'CLAUDE.md symlink target AGENTS.md does not exist',
      formatted:
        'CLAUDE.md:1 -> AGENTS.md [DESKTOP-BOUNDARY-CLAUDE-SYMLINK] (broken symlink)',
    });
  }

  return violations;
}

export function verifyDesktopBoundary(rootDir = DEFAULT_ROOT) {
  const resolvedRoot = fs.existsSync(rootDir)
    ? fs.realpathSync(path.resolve(rootDir))
    : path.resolve(rootDir);
  const files = [];
  const symlinkViolations = [];
  const visitedRealDirs = new Set();
  const visitedRealFiles = new Set();

  for (const relRoot of SCAN_ROOTS) {
    collectProductionSources(
      path.join(resolvedRoot, relRoot),
      resolvedRoot,
      files,
      symlinkViolations,
      visitedRealDirs,
      visitedRealFiles,
    );
  }
  files.sort((a, b) =>
    a.displayRelFile < b.displayRelFile
      ? -1
      : a.displayRelFile > b.displayRelFile
        ? 1
        : 0,
  );

  const violations = [...checkClaudeSymlink(resolvedRoot), ...symlinkViolations];
  for (const item of files) {
    violations.push(
      ...scanSourceFile(resolvedRoot, item.absFile, item.displayRelFile),
    );
  }

  return {
    passed: violations.length === 0,
    rootDir: normalizeToPosix(resolvedRoot),
    scannedFiles: files.length,
    claudeSymlinkValid: !violations.some(
      (v) => v.ruleId === 'DESKTOP-BOUNDARY-CLAUDE-SYMLINK',
    ),
    violations,
  };
}

function main() {
  const argv = process.argv.slice(2);
  let rootDir = DEFAULT_ROOT;
  let jsonMode = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/verify-desktop-boundary.mjs [--root <dir>] [--json]\n',
      );
      process.exit(0);
    }
    if (arg === '--json') {
      jsonMode = true;
      continue;
    }
    if (arg === '--root') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        process.stderr.write('[verify:desktop-boundary] Missing value for --root\n');
        process.exit(2);
      }
      rootDir = path.resolve(next);
      i += 1;
      continue;
    }
    process.stderr.write(`[verify:desktop-boundary] Unknown argument: ${arg}\n`);
    process.exit(2);
  }

  const report = verifyDesktopBoundary(rootDir);
  if (jsonMode) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exit(report.passed ? 0 : 1);
  }

  if (report.passed) {
    process.stdout.write(
      `[verify:desktop-boundary] PASS: ${report.scannedFiles} production file(s) scanned under app/cockpit & features, CLAUDE.md -> AGENTS.md symlink verified, 0 violations.\n`,
    );
    process.exit(0);
  }

  process.stderr.write(
    `[verify:desktop-boundary] FAIL: ${report.violations.length} violation(s) found:\n` +
      report.violations.map((v) => `  - ${v.formatted}`).join('\n') +
      '\n',
  );
  process.exit(1);
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main();
}
