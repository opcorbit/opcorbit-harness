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
// @ts-expect-error ESM .mjs helper script without .d.ts
import { collectNonDesktopDirection3Targets } from '../../scripts/verify-commercial-isolation.mjs';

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

  it('P1-01 & N-P2-02 audit tuple guard: verifies exact {file, specifier, ruleId} tuples, rejects new violations in exempted files (exit 1), and rejects stale cleaned exceptions (exit 2)', () => {
    expect(LEGACY_CROSS_LAYER_TEST_EXCEPTIONS).toHaveLength(5);
    for (const ex of LEGACY_CROSS_LAYER_TEST_EXCEPTIONS) {
      expect(ex.specifier.length).toBeGreaterThan(0);
      expect(ex.ruleId.length).toBeGreaterThan(0);
      expect(
        fs.existsSync(path.join(REPO_ROOT, ex.file)),
        `Legacy exception file missing: ${ex.file}`,
      ).toBe(true);
    }

    // Missing exempted file -> exit 2
    const emptyRoot = createCleanThreeDirectionRepo();
    const missingRes = runVerifyPlaneIsolationCli([
      '--root',
      emptyRoot,
      '--profile',
      'plane1-reverse',
      '--allow-legacy-test-exceptions',
      '--scan',
      'packages',
    ]);
    expect(missingRes.exitCode).toBe(2);
    expect(missingRes.stderr).toContain('Stale legacy cross-layer exception');

    // Cleaned exempted file (violation no longer reproduces) -> exit 2
    const cleanedRoot = createCleanThreeDirectionRepo();
    fs.mkdirSync(
      path.join(cleanedRoot, 'packages/plane1-multi-issue-pipeline/tests'),
      { recursive: true },
    );
    fs.writeFileSync(
      path.join(
        cleanedRoot,
        'packages/plane1-multi-issue-pipeline/tests/client-types-parity.test.ts',
      ),
      'export const cleaned = true;\n',
      'utf8',
    );
    const staleTupleRes = runVerifyPlaneIsolationCli([
      '--root',
      cleanedRoot,
      '--profile',
      'plane1-reverse',
      '--allow-legacy-test-exceptions',
      '--scan',
      'packages',
    ]);
    expect(staleTupleRes.exitCode).toBe(2);
    expect(staleTupleRes.stderr).toContain('no longer match any violation');

    // Exempted file with expected legacy imports PLUS a NEW unauthorized violation -> exit 1
    const addedViolationRoot = createCleanThreeDirectionRepo();
    fs.mkdirSync(path.join(addedViolationRoot, 'tests/integration'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(addedViolationRoot, 'scripts'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(
        addedViolationRoot,
        'tests/integration/w0-k1-cross-client-e2e.test.ts',
      ),
      [
        "import '@tauri-apps/plugin-shell';",
        "export async function run() {",
        "  await import('../../apps/desktop/src/lib/apiClient');",
        "  await import('../../apps/desktop/src/lib/tauriBridge');",
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(addedViolationRoot, 'scripts/start-byos-local.mjs'),
      [
        "import { createRequire } from 'node:module';",
        'const req = createRequire(import.meta.url);',
        'export const mod = req(process.env.LOCAL_TARGET);',
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(addedViolationRoot, 'scripts/start-serving.mjs'),
      [
        "import { createRequire } from 'node:module';",
        'const req = createRequire(import.meta.url);',
        'export const mod = req(process.env.SERVING_TARGET);',
      ].join('\n') + '\n',
      'utf8',
    );
    const addedRes = runVerifyPlaneIsolationCli([
      '--root',
      addedViolationRoot,
      '--profile',
      'non-desktop',
      '--allow-legacy-test-exceptions',
      '--scan',
      'tests',
      '--scan',
      'scripts',
      '--json',
    ]);
    expect(addedRes.exitCode).toBe(1);
    const addedReport = JSON.parse(addedRes.stdout) as {
      violations: Array<{ file: string; specifier: string; ruleId: string }>;
    };
    expect(addedReport.violations).toHaveLength(1);
    expect(addedReport.violations[0]?.specifier).toBe('@tauri-apps/plugin-shell');
  });

  it('N-P1-01 + Bugbot 5109881762: blocks out-of-scan repo-root trampoline symlinks across all 3 directions while allowing package-local ./features symlinks', () => {
    // d1-trampoline: repo-root p1alias -> packages/plane1-secret; src/c.ts imports ../p1alias/src/index
    const d1Root = createCleanThreeDirectionRepo();
    fs.mkdirSync(path.join(d1Root, 'packages/plane1-secret/src'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(d1Root, 'packages/plane1-secret/src/index.ts'),
      'export const secret = 1;\n',
      'utf8',
    );
    fs.symlinkSync('packages/plane1-secret', path.join(d1Root, 'p1alias'));
    fs.writeFileSync(
      path.join(d1Root, 'src/c.ts'),
      "import { secret } from '../p1alias/src/index';\nexport const x = secret;\n",
      'utf8',
    );
    const d1Res = runVerifyPlaneIsolationCli([
      '--root',
      d1Root,
      '--profile',
      'commercial-strict',
      '--scan',
      'src',
      '--json',
    ]);
    expect(d1Res.exitCode).toBe(1);
    expect(d1Res.stdout).toContain('R4-01-PLANE1-PKG');
    expect(d1Res.stdout).toContain('R4-01-DIR1-SYMLINK-ESCAPE');

    // d2-trampoline: repo-root featalias -> features; packages/plane1-a/src/e.ts imports ../../../featalias/y
    const d2Root = createCleanThreeDirectionRepo();
    fs.mkdirSync(path.join(d2Root, 'packages/plane1-a/src'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(d2Root, 'features/y.ts'),
      'export const feat = 2;\n',
      'utf8',
    );
    fs.symlinkSync('features', path.join(d2Root, 'featalias'));
    fs.writeFileSync(
      path.join(d2Root, 'packages/plane1-a/src/e.ts'),
      "import { feat } from '../../../featalias/y';\nexport const y = feat;\n",
      'utf8',
    );
    const d2Res = runVerifyPlaneIsolationCli([
      '--root',
      d2Root,
      '--profile',
      'plane1-reverse',
      '--scan',
      'packages',
      '--json',
    ]);
    expect(d2Res.exitCode).toBe(1);
    expect(d2Res.stdout).toContain('R4-01-DIR2-PLANE1-NO-APP-FEATURES-APPS');
    expect(d2Res.stdout).toContain('R4-01-DIR2-SYMLINK-ESCAPE');

    // d3-trampoline: repo-root deskalias -> apps/desktop; src/d.ts imports ../deskalias/src/lib/themeMode
    const d3Root = createCleanThreeDirectionRepo();
    fs.symlinkSync('apps/desktop', path.join(d3Root, 'deskalias'));
    fs.writeFileSync(
      path.join(d3Root, 'src/d.ts'),
      "import { desktopTheme } from '../deskalias/src/lib/themeMode';\nexport const t = desktopTheme;\n",
      'utf8',
    );
    const d3Res = runVerifyPlaneIsolationCli([
      '--root',
      d3Root,
      '--profile',
      'non-desktop',
      '--scan',
      'src',
      '--json',
    ]);
    expect(d3Res.exitCode).toBe(1);
    expect(d3Res.stdout).toContain('R4-01-DIR3-NO-TAURI-OR-DESKTOP');
    expect(d3Res.stdout).toContain('R4-01-DIR3-SYMLINK-ESCAPE');

    // Omission Slot positive control: package-local symlink `./local-link -> ./features` MUST NOT false-positive
    const localLinkRoot = createCleanThreeDirectionRepo();
    fs.symlinkSync(
      './features',
      path.join(localLinkRoot, 'packages/plane1-sample/src/local-link'),
    );
    const localLinkRes = runVerifyPlaneIsolationCli([
      '--root',
      localLinkRoot,
      '--profile',
      'plane1-reverse',
      '--scan',
      'packages',
    ]);
    expect(localLinkRes.exitCode).toBe(0);
  });

  it('N-P2-01 + Bugbot 5109881742: Direction 3 blocks unresolved dynamic createRequire loaders', () => {
    const root = createCleanThreeDirectionRepo();
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'scripts/bad-dynamic.mjs'),
      [
        "import { createRequire } from 'node:module';",
        'export const loaded = createRequire(import.meta.url)(process.env.DESKTOP_MOD);',
      ].join('\n') + '\n',
      'utf8',
    );
    const res = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--profile',
      'non-desktop',
      '--scan',
      'scripts',
      '--json',
    ]);
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toContain('__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__');
    expect(res.stdout).toContain('R4-01-DIR3-NO-TAURI-OR-DESKTOP');
  });

  it('N-P2-04: Direction 3 dynamically covers repository-root source files (instrumentation.ts, next.config.ts, etc.) and future non-desktop apps/*', () => {
    const realTargets = collectNonDesktopDirection3Targets(REPO_ROOT) as {
      scanDirs: string[];
      rootEntries: string[];
    };
    for (const rootFile of [
      'instrumentation.ts',
      'next.config.ts',
      'drizzle.config.ts',
      'vitest.config.ts',
      'playwright.config.ts',
    ]) {
      expect(realTargets.rootEntries).toContain(rootFile);
    }
    expect(realTargets.scanDirs).toContain('apps/mobile');
    expect(realTargets.scanDirs).not.toContain('apps/desktop');

    // Fixture: root instrumentation.ts importing @tauri-apps/api + future apps/h5-web dir
    const root = createCleanThreeDirectionRepo();
    fs.mkdirSync(path.join(root, 'apps/h5-web/src'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'apps/h5-web/src/index.ts'),
      'export const h5Ok = true;\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(root, 'instrumentation.ts'),
      "import { invoke } from '@tauri-apps/api';\nexport const boot = invoke;\n",
      'utf8',
    );

    const targets = collectNonDesktopDirection3Targets(root) as {
      scanDirs: string[];
      rootEntries: string[];
    };
    expect(targets.rootEntries).toContain('instrumentation.ts');
    expect(targets.scanDirs).toContain('apps/h5-web');
    expect(targets.scanDirs).not.toContain('apps/desktop');

    const res = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--profile',
      'non-desktop',
      ...targets.scanDirs.flatMap((d) => ['--scan', d]),
      ...targets.rootEntries.flatMap((e) => ['--entry', e]),
      '--json',
    ]);
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toContain('instrumentation.ts');
    expect(res.stdout).toContain('@tauri-apps/api');
  });
});
