#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_FORBIDDEN_RULES } from '../isolation/rules.js';
import { PlaneIsolationVerifier, type PlaneIsolationOptions } from '../isolation/verifier.js';

export type IsolationCliProfile = 'commercial-strict' | 'wave1-packages';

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
    '  --scan <dir>           Plane 2 directory to scan recursively (repeatable)',
    '  --entry <file>         Plane 2 entrypoint file for transitive import tracing (repeatable)',
    '  --package-json <file>  Additional package.json to scan (repeatable)',
    '  --tsconfig <file>      Explicit tsconfig.json path for paths/baseUrl resolution',
    '  --profile <name>       Rule profile: commercial-strict (default) | wave1-packages',
    '  --json                 Emit structured JSON report',
    '  --help                 Show this help text',
  ].join('\n');
}

export function runVerifyPlaneIsolationCli(argv: readonly string[]): CliResult {
  let rootDir = process.cwd();
  const scanDirs: string[] = [];
  const entryPoints: string[] = [];
  const packageJsonPaths: string[] = [];
  let tsconfigPath: string | undefined;
  let profile: IsolationCliProfile = 'commercial-strict';
  let jsonMode = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { exitCode: 0, stdout: printUsage(), stderr: '' };
    }
    if (arg === '--json') {
      jsonMode = true;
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
        if (next !== 'commercial-strict' && next !== 'wave1-packages') {
          return {
            exitCode: 2,
            stdout: '',
            stderr: `[R4-01] Unknown profile "${next}" (expected commercial-strict or wave1-packages)\n`,
          };
        }
        profile = next;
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

  const rules =
    profile === 'wave1-packages'
      ? DEFAULT_FORBIDDEN_RULES.filter((r) => r.id !== 'R4-01-BYOS-DRIVER')
      : DEFAULT_FORBIDDEN_RULES;

  const options: PlaneIsolationOptions = {
    rootDir,
    scanDirs,
    entryPoints,
    packageJsonPaths,
    ...(tsconfigPath ? { tsconfigPath } : {}),
    rules,
    followTransitive: true,
  };

  const verifier = new PlaneIsolationVerifier();
  const report = verifier.verify(options);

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
        `[R4-01 PASS] Plane 2 isolation verified: ` +
        `${report.scannedFiles} source file(s), ${report.scannedPackageJsons} package.json(s), ` +
        `${report.checkedSpecifiers} specifier(s), 0 violations.\n`,
      stderr: '',
    };
  }

  const lines = [
    `[R4-01 FAIL] Plane 2 isolation violated (${report.violations.length} finding(s)):`,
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
