#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_FORBIDDEN_RULES,
  DIRECTION1_FORBIDDEN_SYMLINK_TARGETS,
  DIRECTION2_FORBIDDEN_SYMLINK_TARGETS,
  DIRECTION3_FORBIDDEN_SYMLINK_TARGETS,
  LEGACY_CROSS_LAYER_TEST_EXCEPTIONS,
  NON_DESKTOP_BOUNDARY_RULES,
  PLANE1_REVERSE_IMPORT_RULES,
  checkPackagesDirectoryNaming,
  checkSymlinkBoundaryEscapes,
  normalizeToPosix,
  type BoundaryStructuralViolation,
  type ForbiddenImportRule,
  type LegacyCrossLayerTestException,
} from '../isolation/rules.js';
import {
  PlaneIsolationVerifier,
  type PlaneIsolationOptions,
  type PlaneIsolationViolation,
} from '../isolation/verifier.js';

export type IsolationCliProfile =
  | 'commercial-strict'
  | 'wave1-packages'
  | 'plane1-reverse'
  | 'non-desktop';

const VALID_PROFILES: ReadonlySet<IsolationCliProfile> = new Set([
  'commercial-strict',
  'wave1-packages',
  'plane1-reverse',
  'non-desktop',
]);

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function printUsage(): string {
  return [
    'Usage: verify-plane-isolation [options]',
    '',
    'Options:',
    '  --root <dir>           Root directory for path normalization (default: cwd)',
    '  --scan <dir>           Directory to scan recursively (repeatable)',
    '  --entry <file>         Entrypoint file for transitive import tracing (repeatable)',
    '  --package-json <file>  Additional package.json to scan (repeatable)',
    '  --tsconfig <file>      Explicit tsconfig.json path for paths/baseUrl resolution',
    '  --profile <name>               Rule profile: commercial-strict (default) | wave1-packages | plane1-reverse | non-desktop',
    '  --allow-legacy-test-exceptions Apply explicit single-file audit exceptions for pre-existing cross-layer tests',
    '  --json                         Emit structured JSON report',
    '  --help                         Show this help text',
  ].join('\n');
}

function selectRulesForProfile(
  profile: IsolationCliProfile,
): readonly ForbiddenImportRule[] {
  switch (profile) {
    case 'commercial-strict':
      return DEFAULT_FORBIDDEN_RULES;
    case 'wave1-packages':
      return DEFAULT_FORBIDDEN_RULES.filter((r) => r.id !== 'R4-01-BYOS-DRIVER');
    case 'plane1-reverse':
      return PLANE1_REVERSE_IMPORT_RULES;
    case 'non-desktop':
      return NON_DESKTOP_BOUNDARY_RULES;
  }
}

function toPlaneViolation(v: BoundaryStructuralViolation): PlaneIsolationViolation {
  return {
    file: v.file,
    line: v.line,
    column: v.column,
    specifier: v.specifier,
    kind: 'reference',
    ruleId: v.ruleId,
    category: v.category,
    reason: v.reason,
    formatted: v.formatted,
  };
}

export function runVerifyPlaneIsolationCli(argv: readonly string[]): CliResult {
  let rootDir = process.cwd();
  const scanDirs: string[] = [];
  const entryPoints: string[] = [];
  const packageJsonPaths: string[] = [];
  let tsconfigPath: string | undefined;
  let profile: IsolationCliProfile = 'commercial-strict';
  let jsonMode = false;
  let allowLegacyTestExceptions = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { exitCode: 0, stdout: printUsage(), stderr: '' };
    }
    if (arg === '--json') {
      jsonMode = true;
      continue;
    }
    if (arg === '--allow-legacy-test-exceptions') {
      allowLegacyTestExceptions = true;
      continue;
    }
    if (
      arg === '--root' ||
      arg === '--scan' ||
      arg === '--entry' ||
      arg === '--package-json' ||
      arg === '--tsconfig' ||
      arg === '--profile'
    ) {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        return { exitCode: 2, stdout: '', stderr: `[R4-01] Missing value for ${arg}\n` };
      }
      i += 1;
      if (arg === '--root') rootDir = path.resolve(next);
      else if (arg === '--scan') scanDirs.push(next);
      else if (arg === '--entry') entryPoints.push(next);
      else if (arg === '--package-json') packageJsonPaths.push(next);
      else if (arg === '--tsconfig') tsconfigPath = next;
      else if (arg === '--profile') {
        if (!VALID_PROFILES.has(next as IsolationCliProfile)) {
          return {
            exitCode: 2,
            stdout: '',
            stderr: `[R4-01] Unknown profile "${next}" (expected commercial-strict, wave1-packages, plane1-reverse, or non-desktop)\n`,
          };
        }
        profile = next as IsolationCliProfile;
      }
      continue;
    }
    return { exitCode: 2, stdout: '', stderr: `[R4-01] Unknown argument: ${arg}\n` };
  }

  if (!fs.existsSync(rootDir)) {
    return { exitCode: 2, stdout: '', stderr: `[R4-01] Root directory does not exist: ${rootDir}\n` };
  }

  if (scanDirs.length === 0 && entryPoints.length === 0 && packageJsonPaths.length === 0) {
    return {
      exitCode: 2,
      stdout: '',
      stderr: '[R4-01] At least one --scan, --entry, or --package-json target must be provided.\n',
    };
  }

  for (const dir of scanDirs) {
    const abs = path.isAbsolute(dir) ? dir : path.resolve(rootDir, dir);
    if (!fs.existsSync(abs)) {
      return { exitCode: 2, stdout: '', stderr: `[R4-01] Scan target does not exist: ${abs}\n` };
    }
  }
  for (const entry of entryPoints) {
    const abs = path.isAbsolute(entry) ? entry : path.resolve(rootDir, entry);
    if (!fs.existsSync(abs)) {
      return { exitCode: 2, stdout: '', stderr: `[R4-01] Entrypoint does not exist: ${abs}\n` };
    }
  }
  for (const pkg of packageJsonPaths) {
    const abs = path.isAbsolute(pkg) ? pkg : path.resolve(rootDir, pkg);
    if (!fs.existsSync(abs)) {
      return { exitCode: 2, stdout: '', stderr: `[R4-01] package.json does not exist: ${abs}\n` };
    }
  }

  if (tsconfigPath) {
    const abs = path.isAbsolute(tsconfigPath)
      ? tsconfigPath
      : path.resolve(rootDir, tsconfigPath);
    if (!fs.existsSync(abs)) {
      return { exitCode: 2, stdout: '', stderr: `[R4-01] tsconfig does not exist: ${abs}\n` };
    }
  }

  const rules = selectRulesForProfile(profile);
  const options: PlaneIsolationOptions = {
    rootDir,
    scanDirs,
    entryPoints,
    packageJsonPaths,
    ...(tsconfigPath ? { tsconfigPath } : {}),
    rules,
    // Transitive import graph traversal enabled across ALL 3 directions
    followTransitive: true,
  };

  const verifier = new PlaneIsolationVerifier();
  const report = verifier.verify(options);

  // Explicit exact-tuple `{ file, specifier, ruleId }` audit exceptions (only when opted in by repo CI):
  // - Any new violation inside an exempted file still fails (`exit 1`).
  // - Any missing file OR exception tuple that no longer reproduces fails closed (`exit 2`).
  if (
    allowLegacyTestExceptions &&
    (profile === 'plane1-reverse' || profile === 'non-desktop')
  ) {
    const activeExceptions = LEGACY_CROSS_LAYER_TEST_EXCEPTIONS.filter(
      (ex) => ex.profile === profile,
    );
    const makeTupleKey = (file: string, specifier: string, ruleId: string): string =>
      `${normalizeToPosix(file)}\0${specifier}\0${ruleId}`;

    const expectedTuples = new Map<string, LegacyCrossLayerTestException>();
    for (const ex of activeExceptions) {
      const absEx = path.resolve(rootDir, ex.file);
      if (!fs.existsSync(absEx)) {
        return {
          exitCode: 2,
          stdout: '',
          stderr: `[R4-01] Stale legacy cross-layer exception does not exist on disk: ${ex.file} (remove from LEGACY_CROSS_LAYER_TEST_EXCEPTIONS)\n`,
        };
      }
      expectedTuples.set(makeTupleKey(ex.file, ex.specifier, ex.ruleId), ex);
    }

    const matchedKeys = new Set<string>();
    const remainingViolations: PlaneIsolationViolation[] = [];
    for (const v of report.violations) {
      const key = makeTupleKey(v.file, v.specifier, v.ruleId);
      if (expectedTuples.has(key)) {
        matchedKeys.add(key);
      } else {
        remainingViolations.push(v);
      }
    }

    const staleTuples: LegacyCrossLayerTestException[] = [];
    for (const [key, ex] of expectedTuples.entries()) {
      if (!matchedKeys.has(key)) {
        staleTuples.push(ex);
      }
    }
    if (staleTuples.length > 0) {
      const details = staleTuples
        .map((ex) => `  - ${ex.file} -> ${ex.specifier} [${ex.ruleId}]`)
        .join('\n');
      return {
        exitCode: 2,
        stdout: '',
        stderr:
          `[R4-01] Stale legacy cross-layer exception(s) no longer match any violation (remove from LEGACY_CROSS_LAYER_TEST_EXCEPTIONS):\n${details}\n`,
      };
    }

    report.violations = remainingViolations;
    report.passed = report.violations.length === 0;
  }

  // Structural directory & repo-wide bidirectional symlink boundary guards
  // Walks the entire worktree root (plus any explicit scanDirs) so top-level or out-of-scan
  // trampoline symlinks (e.g. `deskalias -> apps/desktop`) are caught across all 3 directions.
  const symlinkWalkTargets = [...new Set([rootDir, ...scanDirs])];
  const structuralViolations: BoundaryStructuralViolation[] = [
    ...checkPackagesDirectoryNaming(rootDir),
  ];
  if (profile === 'commercial-strict' || profile === 'wave1-packages') {
    structuralViolations.push(
      ...checkSymlinkBoundaryEscapes(
        rootDir,
        symlinkWalkTargets,
        DIRECTION1_FORBIDDEN_SYMLINK_TARGETS,
        'R4-01-DIR1-SYMLINK-ESCAPE',
        'R4-01 Direction 1 symlink boundary violation',
        { skipRelativePrefixes: ['packages', 'apps/desktop'] },
      ),
    );
  } else if (profile === 'plane1-reverse') {
    structuralViolations.push(
      ...checkSymlinkBoundaryEscapes(
        rootDir,
        symlinkWalkTargets,
        DIRECTION2_FORBIDDEN_SYMLINK_TARGETS,
        'R4-01-DIR2-SYMLINK-ESCAPE',
        'R4-01 Direction 2 symlink boundary violation',
        { skipRelativePrefixes: ['app', 'features', 'apps'] },
      ),
    );
  } else if (profile === 'non-desktop') {
    structuralViolations.push(
      ...checkSymlinkBoundaryEscapes(
        rootDir,
        symlinkWalkTargets,
        DIRECTION3_FORBIDDEN_SYMLINK_TARGETS,
        'R4-01-DIR3-SYMLINK-ESCAPE',
        'R4-01 Direction 3 symlink boundary violation',
        { skipRelativePrefixes: ['apps/desktop'] },
      ),
    );
  }

  if (structuralViolations.length > 0) {
    report.violations.push(...structuralViolations.map(toPlaneViolation));
    report.violations.sort(
      (a, b) =>
        (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
        a.line - b.line ||
        a.column - b.column,
    );
    report.passed = false;
  }

  if (jsonMode) {
    return {
      exitCode: report.passed ? 0 : 1,
      stdout: JSON.stringify(report, null, 2) + '\n',
      stderr: '',
    };
  }

  if (report.passed) {
    return {
      exitCode: 0,
      stdout:
        `[R4-01 PASS] Isolation verified (profile=${profile}): ` +
        `${report.scannedFiles} source file(s), ${report.scannedPackageJsons} package.json(s), ` +
        `${report.checkedSpecifiers} specifier(s), 0 violations.\n`,
      stderr: '',
    };
  }

  const lines = [
    `[R4-01 FAIL] Isolation violated (profile=${profile}, ${report.violations.length} finding(s)):`,
    ...report.violations.map((v) => {
      const chainSuffix = v.importChain ? ` (chain: ${v.importChain.join(' -> ')})` : '';
      return `  - ${v.formatted}${chainSuffix}`;
    }),
  ];
  return {
    exitCode: 1,
    stdout: '',
    stderr: lines.join('\n') + '\n',
  };
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]).endsWith(path.join('cli', 'verify-plane-isolation.ts'));

if (isDirectExecution) {
  const result = runVerifyPlaneIsolationCli(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
