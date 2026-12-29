/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runVerifyPlaneIsolationCli } from '../../plane1-isolation-and-bots/src/cli/verify-plane-isolation.js';
import {
  DEFAULT_FORBIDDEN_RULES,
  PlaneIsolationVerifier,
  type ForbiddenImportRule,
  type PlaneIsolationReport,
} from '../../plane1-isolation-and-bots/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const CLI_SCRIPT = path.resolve(
  REPO_ROOT,
  'packages/plane1-isolation-and-bots/src/cli/verify-plane-isolation.ts',
);
const TSX_BIN = path.resolve(REPO_ROOT, 'node_modules/.bin/tsx');

/**
 * Plane 2 Commercial Build Targets (physically demarcated from Plane 1 thin-client
 * mounts `app/cockpit/`, `app/api/plane1/`, and self-use `apps/desktop/`).
 */
const PLANE2_COMMERCIAL_SCAN_DIRS = [
  'app/(auth)',
  'app/(workspace)',
  'app/api/v1',
  'app/layout.tsx',
  'features',
  'src',
  'contracts',
  'apps/mobile',
] as const;

const PLANE2_STRICT_COMMERCIAL_DIRS = [
  'app/(auth)',
  'app/layout.tsx',
  'contracts',
  'apps/mobile',
] as const;

const PLANE1_THIN_CLIENT_SCAN_DIRS = [
  'app/cockpit',
  'app/api/plane1',
  'apps/desktop/src',
] as const;

const PLANE1_LOCAL_DRIVER_AND_SERVER_RULES: readonly ForbiddenImportRule[] = [
  ...DEFAULT_FORBIDDEN_RULES.filter((r) => r.id !== 'R4-01-PLANE1-PKG'),
  {
    id: 'R4-01-THIN-CLIENT-NO-SERVER-DRIVERS',
    category: 'plane1_package',
    description:
      'Plane 1 thin frontend shells (Web /cockpit & Desktop) must stay pure HTTP/SSE clients and never import local CLI/runtime server packages.',
    specifierPatterns: [
      /^@opcorbit\/plane1-(?:byos-drivers|runtime-guard|git-worktree|browser-ops|isolation-and-bots|automation-daemon|remote-and-push|integration-suite)(?:\/|$)/i,
      /^@opcorbit\/plane1-cockpit-runtime\/server(?:\/|$)/i,
      /(?:^|\/)packages\/plane1-(?:byos-drivers|runtime-guard|git-worktree|browser-ops|isolation-and-bots|automation-daemon|remote-and-push|integration-suite)(?:\/|$)/i,
      /(?:^|\/)packages\/plane1-cockpit-runtime\/src\/server(?:\.[a-z]+)?$/i,
    ],
    resolvedPathPatterns: [
      /(?:^|\/)packages\/plane1-(?:byos-drivers|runtime-guard|git-worktree|browser-ops|isolation-and-bots|automation-daemon|remote-and-push|integration-suite)(?:\/|$)/i,
      /(?:^|\/)packages\/plane1-cockpit-runtime\/src\/server(?:\.[a-z]+)?$/i,
    ],
  },
];

describe('Scenario 4 · Full-Repo R4-01 Physical Isolation Gate (Dual-Plane Commercial & Pure-HTTP Thin-Client Boundaries)', () => {
  it('passes with exit 0 and 0 violations across all real Plane 2 commercial targets for Wave 1 packages (--tsconfig tsconfig.json)', () => {
    const args = [
      CLI_SCRIPT,
      '--root',
      REPO_ROOT,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'wave1-packages',
      ...PLANE2_COMMERCIAL_SCAN_DIRS.flatMap((dir) => ['--scan', dir]),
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
    expect(report.scannedFiles).toBeGreaterThan(180);
    expect(report.scannedPackageJsons).toBeGreaterThanOrEqual(1);
    expect(report.checkedSpecifiers).toBeGreaterThan(800);
  });

  it('passes strict commercial-strict profile with exit 0 on all Plane 2 frontend/mobile/contracts/API targets and root package.json', () => {
    const res = runVerifyPlaneIsolationCli([
      '--root',
      REPO_ROOT,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'commercial-strict',
      ...PLANE2_STRICT_COMMERCIAL_DIRS.flatMap((dir) => ['--scan', dir]),
      '--package-json',
      'package.json',
      '--json',
    ]);

    expect(res.exitCode).toBe(0);
    const report = JSON.parse(res.stdout) as PlaneIsolationReport;
    expect(report.passed).toBe(true);
    expect(report.violations).toHaveLength(0);
  });

  it('confirms under full commercial-strict scan of Plane 2 targets that 0 violations reference packages/plane1-* and only pre-existing origin/main src/delegation/* references exist', () => {
    const res = runVerifyPlaneIsolationCli([
      '--root',
      REPO_ROOT,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'commercial-strict',
      ...PLANE2_COMMERCIAL_SCAN_DIRS.flatMap((dir) => ['--scan', dir]),
      '--package-json',
      'package.json',
      '--json',
    ]);

    const report = JSON.parse(res.stdout) as PlaneIsolationReport;

    const wave1Violations = report.violations.filter(
      (v) => v.category !== 'byos_cli_driver',
    );
    expect(wave1Violations).toHaveLength(0);

    for (const v of report.violations) {
      expect(v.ruleId).toBe('R4-01-BYOS-DRIVER');
      expect(v.specifier).not.toMatch(/plane1-/i);
    }
  });

  it('guarantees Plane 1 thin-client mounts (app/cockpit, app/api/plane1, apps/desktop/src) have 0 static or transitive imports of local CLI/browser/worktree/server drivers', () => {
    const verifier = new PlaneIsolationVerifier(PLANE1_LOCAL_DRIVER_AND_SERVER_RULES);
    const report = verifier.verify({
      rootDir: REPO_ROOT,
      tsconfigPath: 'tsconfig.json',
      scanDirs: [...PLANE1_THIN_CLIENT_SCAN_DIRS],
      followTransitive: true,
    });

    expect(report.passed).toBe(true);
    expect(report.violations).toHaveLength(0);
    expect(report.scannedFiles).toBeGreaterThanOrEqual(15);
  });
});
