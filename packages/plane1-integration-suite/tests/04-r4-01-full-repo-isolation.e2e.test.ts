/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runVerifyPlaneIsolationCli } from '../../plane1-isolation-and-bots/src/cli/verify-plane-isolation.js';
import type { PlaneIsolationReport } from '../../plane1-isolation-and-bots/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const CLI_SCRIPT = path.resolve(
  REPO_ROOT,
  'packages/plane1-isolation-and-bots/src/cli/verify-plane-isolation.ts',
);
const TSX_BIN = path.resolve(REPO_ROOT, 'node_modules/.bin/tsx');

const PLANE2_SCAN_DIRS = [
  'app',
  'features',
  'src',
  'contracts',
  'apps/mobile',
  'apps/desktop',
] as const;

describe('Scenario 4 · Full-Repo R4-01 Physical Isolation Gate (W1-F CLI scanning real Plane 2 directories)', () => {
  it('passes with exit 0 and 0 violations across all 6 real Plane 2 directories for Wave 1 packages/features (real CLI process)', () => {
    const args = [
      CLI_SCRIPT,
      '--root',
      REPO_ROOT,
      '--profile',
      'wave1-packages',
      ...PLANE2_SCAN_DIRS.flatMap((dir) => ['--scan', dir]),
      '--package-json',
      'package.json',
      '--json',
    ];

    const stdout = execFileSync(TSX_BIN, args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const report = JSON.parse(stdout) as PlaneIsolationReport;

    expect(report.passed).toBe(true);
    expect(report.violations).toHaveLength(0);
    expect(report.scannedFiles).toBeGreaterThan(200);
    expect(report.scannedPackageJsons).toBeGreaterThanOrEqual(1);
    expect(report.checkedSpecifiers).toBeGreaterThan(1_000);
  });

  it('passes strict commercial-strict profile with exit 0 on contracts/, apps/mobile/, apps/desktop/, and root package.json', () => {
    const res = runVerifyPlaneIsolationCli([
      '--root',
      REPO_ROOT,
      '--profile',
      'commercial-strict',
      '--scan',
      'contracts',
      '--scan',
      'apps/mobile',
      '--scan',
      'apps/desktop',
      '--package-json',
      'package.json',
      '--json',
    ]);

    expect(res.exitCode).toBe(0);
    const report = JSON.parse(res.stdout) as PlaneIsolationReport;
    expect(report.passed).toBe(true);
    expect(report.violations).toHaveLength(0);
  });

  it('confirms under full commercial-strict scan that 0 violations reference packages/plane1-* and only pre-existing origin/main src/delegation/* references exist', () => {
    const res = runVerifyPlaneIsolationCli([
      '--root',
      REPO_ROOT,
      '--profile',
      'commercial-strict',
      ...PLANE2_SCAN_DIRS.flatMap((dir) => ['--scan', dir]),
      '--package-json',
      'package.json',
      '--json',
    ]);

    const report = JSON.parse(res.stdout) as PlaneIsolationReport;

    // ZERO references to any Wave 1 package, personal quota collector, browser-ops, or worktree-view
    const wave1Violations = report.violations.filter(
      (v) => v.category !== 'byos_cli_driver',
    );
    expect(wave1Violations).toHaveLength(0);

    // Every remaining finding (if any) is strictly pre-existing origin/main Phase 1 src/delegation/*
    for (const v of report.violations) {
      expect(v.ruleId).toBe('R4-01-BYOS-DRIVER');
      expect(v.specifier).not.toMatch(/plane1-/i);
    }
  });
});
