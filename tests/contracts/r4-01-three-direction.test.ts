/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * R4-01 Three-Direction Isolation & Bidirectional Symlink Escape Fixtures:
 * - Direction 1 extension: forbids non-`plane1-*` directories under `packages/`
 * - Direction 2: forbids `packages/plane1-*` from importing `app/**`, `features/**`, or `apps/**`
 * - Direction 3: forbids non-`apps/desktop/**` from importing `@tauri-apps/*` or `apps/desktop/**`
 * - Bidirectional symlinks: rejects symlink escapes across all three boundaries
 * - Positive fixture: clean multi-boundary repo passes all profiles with exit 0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runVerifyPlaneIsolationCli } from '../../packages/plane1-isolation-and-bots/src/cli/verify-plane-isolation';

const tempDirs: string[] = [];

function createCleanThreeDirectionRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-r4-3dir-'));
  tempDirs.push(root);

  for (const dir of [
    'app/(auth)',
    'features/shell',
    'src/domain',
    'contracts',
    'apps/desktop/src/lib',
    'apps/mobile/src',
    'packages/plane1-sample/src',
  ]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }

  fs.writeFileSync(
    path.join(root, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@features/*': ['./features/*'],
            '@contracts/*': ['./contracts/*'],
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'fixture-root', version: '0.1.0', dependencies: { zod: '4.6.7' } }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'packages/plane1-sample/package.json'),
    JSON.stringify({ name: '@opcorbit/plane1-sample', version: '0.1.0' }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'app/(auth)/login.ts'),
    'export const loginReady = true;\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'features/shell/nav.ts'),
    'export const navTitle = "功能中心";\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'src/domain/core.ts'),
    'export const coreOk = true;\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'contracts/shared.ts'),
    'export const contractVersion = 1;\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'apps/desktop/src/lib/themeMode.ts'),
    'export const desktopTheme = "system";\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'apps/mobile/src/index.ts'),
    'export const mobileOk = true;\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'packages/plane1-sample/src/index.ts'),
    "import { contractVersion } from '../../../contracts/shared';\nexport const v = contractVersion;\n",
    'utf8',
  );

  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('R4-01 Three-Direction Mechanical Isolation & Bidirectional Symlink Fixtures', () => {
  it('Positive fixture: passes all 3 directions with exit 0 on a clean repo tree', () => {
    const root = createCleanThreeDirectionRepo();

    const dir1 = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'commercial-strict',
      '--scan',
      'app/(auth)',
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
    expect(dir1.exitCode).toBe(0);

    const dir2 = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'plane1-reverse',
      '--scan',
      'packages/plane1-sample/src',
      '--package-json',
      'packages/plane1-sample/package.json',
    ]);
    expect(dir2.exitCode).toBe(0);

    const dir3 = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'non-desktop',
      '--scan',
      'app',
      '--scan',
      'features',
      '--scan',
      'src',
      '--scan',
      'contracts',
      '--scan',
      'apps/mobile',
      '--scan',
      'packages/plane1-sample/src',
      '--package-json',
      'package.json',
    ]);
    expect(dir3.exitCode).toBe(0);
  });

  it('Negative fixture 1 (Direction 1 extension): rejects unauthorized non-plane1-* subdirectory under packages/', () => {
    const root = createCleanThreeDirectionRepo();
    fs.mkdirSync(path.join(root, 'packages/shared-legacy/src'), {
      recursive: true,
    });

    const res = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--profile',
      'commercial-strict',
      '--scan',
      'contracts',
      '--json',
    ]);
    expect(res.exitCode).toBe(1);
    const report = JSON.parse(res.stdout) as {
      passed: boolean;
      violations: Array<{ ruleId: string; file: string }>;
    };
    expect(report.passed).toBe(false);
    expect(
      report.violations.some(
        (v) =>
          v.ruleId === 'R4-01-DIR1-PACKAGES-PREFIX' &&
          v.file === 'packages/shared-legacy',
      ),
    ).toBe(true);
  });

  it('Negative fixture 2 (Direction 2): rejects packages/plane1-* importing app/**, features/**, apps/**, @features/*, or dynamic import', () => {
    const root = createCleanThreeDirectionRepo();
    fs.writeFileSync(
      path.join(root, 'packages/plane1-sample/src/leak.ts'),
      [
        "import { loginReady } from '../../../app/(auth)/login';",
        "import { navTitle } from '@features/shell/nav';",
        "export async function loadMobile() { return await import('../../../apps/mobile/src/index'); }",
        'export const leak = [loginReady, navTitle];',
      ].join('\n') + '\n',
      'utf8',
    );

    const res = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'plane1-reverse',
      '--scan',
      'packages/plane1-sample/src',
      '--json',
    ]);
    expect(res.exitCode).toBe(1);
    const report = JSON.parse(res.stdout) as {
      passed: boolean;
      violations: Array<{ ruleId: string; line: number }>;
    };
    expect(report.passed).toBe(false);
    expect(report.violations.map((v) => v.line)).toEqual([1, 2, 3]);
    expect(
      report.violations.every(
        (v) => v.ruleId === 'R4-01-DIR2-PLANE1-NO-APP-FEATURES-APPS',
      ),
    ).toBe(true);
  });

  it('Negative fixture 3 (Direction 3): rejects non-apps/desktop/** importing @tauri-apps/* or apps/desktop/**', () => {
    const root = createCleanThreeDirectionRepo();
    fs.writeFileSync(
      path.join(root, 'features/shell/desktop-leak.ts'),
      [
        "import { invoke } from '@tauri-apps/api/core';",
        "import { desktopTheme } from '../../apps/desktop/src/lib/themeMode';",
        'export const leaked = { invoke, desktopTheme };',
      ].join('\n') + '\n',
      'utf8',
    );

    const res = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'non-desktop',
      '--scan',
      'features',
      '--json',
    ]);
    expect(res.exitCode).toBe(1);
    const report = JSON.parse(res.stdout) as {
      passed: boolean;
      violations: Array<{ ruleId: string; line: number }>;
    };
    expect(report.passed).toBe(false);
    expect(report.violations.map((v) => v.line)).toEqual([1, 2]);
    expect(
      report.violations.every(
        (v) => v.ruleId === 'R4-01-DIR3-NO-TAURI-OR-DESKTOP',
      ),
    ).toBe(true);
  });

  it('Negative fixture 4 (Bidirectional Symlinks): rejects symlink escapes across Direction 1, Direction 2, and Direction 3', () => {
    // Direction 1 symlink: Plane 2 -> packages/plane1-*
    const root1 = createCleanThreeDirectionRepo();
    fs.symlinkSync(
      '../../packages/plane1-sample/src/index.ts',
      path.join(root1, 'src/domain/escaped-plane1.ts'),
    );
    const res1 = runVerifyPlaneIsolationCli([
      '--root',
      root1,
      '--profile',
      'wave1-packages',
      '--scan',
      'src',
      '--json',
    ]);
    expect(res1.exitCode).toBe(1);
    expect(res1.stdout).toContain('R4-01-DIR1-SYMLINK-ESCAPE');

    // Direction 2 symlink: packages/plane1-* -> features/
    const root2 = createCleanThreeDirectionRepo();
    fs.symlinkSync(
      '../../../features/shell/nav.ts',
      path.join(root2, 'packages/plane1-sample/src/escaped-feature.ts'),
    );
    const res2 = runVerifyPlaneIsolationCli([
      '--root',
      root2,
      '--profile',
      'plane1-reverse',
      '--scan',
      'packages/plane1-sample/src',
      '--json',
    ]);
    expect(res2.exitCode).toBe(1);
    expect(res2.stdout).toContain('R4-01-DIR2-SYMLINK-ESCAPE');

    // Direction 3 symlink: features/ -> apps/desktop/
    const root3 = createCleanThreeDirectionRepo();
    fs.symlinkSync(
      '../../apps/desktop/src/lib/themeMode.ts',
      path.join(root3, 'features/shell/escaped-desktop.ts'),
    );
    const res3 = runVerifyPlaneIsolationCli([
      '--root',
      root3,
      '--profile',
      'non-desktop',
      '--scan',
      'features',
      '--json',
    ]);
    expect(res3.exitCode).toBe(1);
    expect(res3.stdout).toContain('R4-01-DIR3-SYMLINK-ESCAPE');
  });
});
