/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * R4-01 Three-Direction Isolation, Transitive Tracing, Package-Local Subdirs & Symlink Escape Fixtures:
 * - Direction 1 extension: forbids non-`plane1-*` directories AND symlinked package roots under `packages/`
 * - Direction 2: forbids `packages/plane1-*` from importing repo-root `app/**`, `features/**`, or `apps/**`
 *   (including transitive helpers) while allowing package-local `./features/*` subdirectories
 * - Direction 3: forbids non-`apps/desktop/**` from importing `@tauri-apps/*` or `apps/desktop/**`
 *   (including transitive helpers)
 * - Bidirectional symlinks: rejects symlink escapes across all three boundaries
 * - Legacy audit exception list: fails closed if an exempted file no longer exists on disk
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runVerifyPlaneIsolationCli } from '../../packages/plane1-isolation-and-bots/src/cli/verify-plane-isolation';
import {
  LEGACY_CROSS_LAYER_TEST_EXCEPTIONS,
  PLANE1_REVERSE_IMPORT_RULES,
  matchForbiddenRule,
} from '../../packages/plane1-isolation-and-bots/src/isolation/rules';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const tempDirs: string[] = [];

function createCleanThreeDirectionRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-r4-3dir-'));
  tempDirs.push(root);

  for (const dir of [
    'app/(auth)',
    'features/shell',
    'src/domain',
    'contracts',
    'shared',
    'apps/desktop/src/lib',
    'apps/mobile/src',
    'packages/plane1-sample/src/features',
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
  // P2-03 positive control: package-local ./features/list subdirectory MUST be allowed
  fs.writeFileSync(
    path.join(root, 'packages/plane1-sample/src/features/list.ts'),
    'export const localFeatureList = ["ok"];\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'packages/plane1-sample/src/index.ts'),
    [
      "import { contractVersion } from '../../../contracts/shared';",
      "import { localFeatureList } from './features/list';",
      'export const v = { contractVersion, localFeatureList };',
    ].join('\n') + '\n',
    'utf8',
  );

  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('R4-01 Three-Direction Mechanical Isolation, Transitive & Symlink Fixtures', () => {
  it('Positive fixture (incl. P2-03 package-local ./features/list): passes all 3 directions with exit 0', () => {
    expect(
      matchForbiddenRule(
        './features/list',
        'packages/plane1-sample/src/features/list.ts',
        PLANE1_REVERSE_IMPORT_RULES,
      ),
    ).toBeNull();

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
      'packages',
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
      'packages',
      '--package-json',
      'package.json',
    ]);
    expect(dir3.exitCode).toBe(0);
  });

  it('Negative fixture 1 (Direction 1 & Bugbot #4): rejects non-plane1-* dirs AND symlinked plane1-* package roots under packages/', () => {
    const root1 = createCleanThreeDirectionRepo();
    fs.mkdirSync(path.join(root1, 'packages/shared-legacy/src'), {
      recursive: true,
    });
    const res1 = runVerifyPlaneIsolationCli([
      '--root',
      root1,
      '--profile',
      'commercial-strict',
      '--scan',
      'contracts',
      '--json',
    ]);
    expect(res1.exitCode).toBe(1);
    expect(res1.stdout).toContain('R4-01-DIR1-PACKAGES-PREFIX');

    // Bugbot #4: symlinked package root even when named plane1-*
    const root2 = createCleanThreeDirectionRepo();
    fs.symlinkSync(
      '../features/shell',
      path.join(root2, 'packages/plane1-symlink-pkg'),
    );
    const res2Dir1 = runVerifyPlaneIsolationCli([
      '--root',
      root2,
      '--profile',
      'wave1-packages',
      '--scan',
      'contracts',
      '--json',
    ]);
    expect(res2Dir1.exitCode).toBe(1);
    expect(res2Dir1.stdout).toContain('R4-01-DIR1-PACKAGES-SYMLINK');

    const res2Dir2 = runVerifyPlaneIsolationCli([
      '--root',
      root2,
      '--profile',
      'plane1-reverse',
      '--scan',
      'packages',
      '--json',
    ]);
    expect(res2Dir2.exitCode).toBe(1);
    expect(res2Dir2.stdout).toContain('R4-01-DIR1-PACKAGES-SYMLINK');
  });

  it('Negative fixture 2 (Direction 2 direct & Bugbot #3 transitive): rejects packages/plane1-* importing app/**, features/**, apps/** directly or via unscanned helper', () => {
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

    const directRes = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'plane1-reverse',
      '--scan',
      'packages',
      '--json',
    ]);
    expect(directRes.exitCode).toBe(1);
    const directReport = JSON.parse(directRes.stdout) as {
      violations: Array<{ ruleId: string; line: number }>;
    };
    expect(directReport.violations.map((v) => v.line)).toEqual([1, 2, 3]);

    // Bugbot #3: transitive import through unscanned shared/helper.ts -> features/shell/nav.ts
    const rootTrans = createCleanThreeDirectionRepo();
    fs.writeFileSync(
      path.join(rootTrans, 'shared/helper.ts'),
      "import { navTitle } from '../features/shell/nav';\nexport const h = navTitle;\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(rootTrans, 'packages/plane1-sample/src/index.ts'),
      "import { h } from '../../../shared/helper';\nexport const leaked = h;\n",
      'utf8',
    );
    const transRes = runVerifyPlaneIsolationCli([
      '--root',
      rootTrans,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'plane1-reverse',
      '--scan',
      'packages',
      '--json',
    ]);
    expect(transRes.exitCode).toBe(1);
    expect(transRes.stdout).toContain('R4-01-DIR2-PLANE1-NO-APP-FEATURES-APPS');
    expect(transRes.stdout).toContain('shared/helper.ts');
  });

  it('Negative fixture 3 (Direction 3 direct & Bugbot #3 transitive): rejects non-apps/desktop/** importing @tauri-apps/* or apps/desktop/** directly or via unscanned helper', () => {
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
      violations: Array<{ ruleId: string; line: number }>;
    };
    expect(report.violations.map((v) => v.line)).toEqual([1, 2]);

    // Bugbot #3: transitive import through unscanned shared/helper.ts -> @tauri-apps/api/core
    const rootTrans = createCleanThreeDirectionRepo();
    fs.writeFileSync(
      path.join(rootTrans, 'shared/tauri-helper.ts'),
      "import { invoke } from '@tauri-apps/api/core';\nexport const call = invoke;\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(rootTrans, 'features/shell/nav.ts'),
      "import { call } from '../../shared/tauri-helper';\nexport const navCall = call;\n",
      'utf8',
    );
    const transRes = runVerifyPlaneIsolationCli([
      '--root',
      rootTrans,
      '--tsconfig',
      'tsconfig.json',
      '--profile',
      'non-desktop',
      '--scan',
      'features',
      '--json',
    ]);
    expect(transRes.exitCode).toBe(1);
    expect(transRes.stdout).toContain('R4-01-DIR3-NO-TAURI-OR-DESKTOP');
    expect(transRes.stdout).toContain('shared/tauri-helper.ts');
  });

  it('Negative fixture 4 (Bidirectional Symlinks): rejects symlink escapes across Direction 1, Direction 2, and Direction 3', () => {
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
      'packages',
      '--json',
    ]);
    expect(res2.exitCode).toBe(1);
    expect(res2.stdout).toContain('R4-01-DIR2-SYMLINK-ESCAPE');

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

  it('P1-01 audit list guard: verifies all 2 legacy single-file exceptions exist in repo and fails closed (exit 2) when missing', () => {
    expect(LEGACY_CROSS_LAYER_TEST_EXCEPTIONS).toHaveLength(2);
    for (const ex of LEGACY_CROSS_LAYER_TEST_EXCEPTIONS) {
      expect(
        fs.existsSync(path.join(REPO_ROOT, ex.file)),
        `Legacy exception file missing: ${ex.file}`,
      ).toBe(true);
    }

    const emptyRoot = createCleanThreeDirectionRepo();
    const staleRes = runVerifyPlaneIsolationCli([
      '--root',
      emptyRoot,
      '--profile',
      'plane1-reverse',
      '--allow-legacy-test-exceptions',
      '--scan',
      'packages',
    ]);
    expect(staleRes.exitCode).toBe(2);
    expect(staleRes.stderr).toContain('Stale legacy cross-layer exception');
  });
});
