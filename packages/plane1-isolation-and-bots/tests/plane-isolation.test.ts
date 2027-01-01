import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runVerifyPlaneIsolationCli } from '../src/cli/verify-plane-isolation.js';
import { PlaneIsolationVerifier } from '../src/isolation/verifier.js';

const tempDirs: string[] = [];

function createTempPlane2Tree(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-r4-01-'));
  tempDirs.push(dir);

  fs.mkdirSync(path.join(dir, 'plane2', 'src', 'domain', 'billing'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'plane2', 'src', 'api'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'plane2', 'package.json'),
    JSON.stringify(
      {
        name: '@opcorbit/plane2-commercial',
        version: '0.1.0',
        dependencies: {
          react: '19.3.1',
          zod: '4.6.7',
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  fs.writeFileSync(
    path.join(dir, 'plane2', 'src', 'domain', 'billing', 'ledger.ts'),
    [
      "import { z } from 'zod';",
      '// Comments mentioning @opcorbit/plane1-byos-drivers must not trigger false positives',
      'export const docNote = "Plane 2 never imports @opcorbit/plane1-browser-ops";',
      'export const LedgerSchema = z.object({ id: z.string(), amountCents: z.number().int() });',
      'export function formatLedgerId(id: string): string { return `ldg_${id}`; }',
    ].join('\n') + '\n',
    'utf8',
  );

  fs.writeFileSync(
    path.join(dir, 'plane2', 'src', 'api', 'index.ts'),
    [
      "import { formatLedgerId } from '../domain/billing/ledger.js';",
      'export function getCommercialEntry(id: string): string {',
      '  return formatLedgerId(id);',
      '}',
    ].join('\n') + '\n',
    'utf8',
  );

  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('R4-01 Plane 1 vs Plane 2 Compile-Time Physical Isolation Gate', () => {
  it('passes 100% on a clean Plane 2 commercial directory tree (API + CLI)', () => {
    const root = createTempPlane2Tree();
    const verifier = new PlaneIsolationVerifier();
    const report = verifier.verify({
      rootDir: root,
      scanDirs: ['plane2'],
      entryPoints: ['plane2/src/api/index.ts'],
    });

    expect(report.passed).toBe(true);
    expect(report.violations).toHaveLength(0);
    expect(report.scannedFiles).toBe(2);
    expect(report.scannedPackageJsons).toBe(1);

    const cli = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--scan',
      'plane2',
      '--entry',
      'plane2/src/api/index.ts',
    ]);
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout).toContain('[R4-01 PASS]');
    expect(cli.stderr).toBe('');
  });

  it('fails and pinpoints exact file:line when deep file imports @opcorbit/plane1-byos-drivers', () => {
    const root = createTempPlane2Tree();
    const deepFile = path.join(root, 'plane2', 'src', 'domain', 'billing', 'deep-leak.ts');
    fs.writeFileSync(
      deepFile,
      [
        'export const step = 1;',
        'export const step2 = 2;',
        "import { runLocalDriver } from '@opcorbit/plane1-byos-drivers';",
        'export const exec = runLocalDriver;',
      ].join('\n') + '\n',
      'utf8',
    );

    const report = new PlaneIsolationVerifier().verify({
      rootDir: root,
      scanDirs: ['plane2'],
    });

    expect(report.passed).toBe(false);
    expect(report.violations).toHaveLength(1);
    const v = report.violations[0]!;
    expect(v.file).toBe('plane2/src/domain/billing/deep-leak.ts');
    expect(v.line).toBe(3);
    expect(v.specifier).toBe('@opcorbit/plane1-byos-drivers');
    expect(v.kind).toBe('import');
    expect(v.formatted).toContain(
      'plane2/src/domain/billing/deep-leak.ts:3 -> @opcorbit/plane1-byos-drivers',
    );

    const cli = runVerifyPlaneIsolationCli(['--root', root, '--scan', 'plane2']);
    expect(cli.exitCode).toBe(1);
    expect(cli.stderr).toContain('[R4-01 FAIL]');
    expect(cli.stderr).toContain(
      'plane2/src/domain/billing/deep-leak.ts:3 -> @opcorbit/plane1-byos-drivers',
    );
  });

  it('detects require(), dynamic import(), template-literal dynamic import(), export from, and CLI/quota/worktree leaks', () => {
    const root = createTempPlane2Tree();
    const multiLeakFile = path.join(root, 'plane2', 'src', 'api', 'multi-leak.ts');
    fs.writeFileSync(
      multiLeakFile,
      [
        "export { agyRun } from '@/delegation/agy/runner';",
        "const browser = require('../plane1-browser-ops');",
        "export async function loadQuota() { return await import('../personal-quota-collector'); }",
        'export async function loadWorktree(sub: string) { return await import(`@opcorbit/plane1-worktree-${sub}`); }',
        "export type CodexDriver = import('../../../src/delegation/codex/index').CodexDriver;",
        'export const ref = browser;',
      ].join('\n') + '\n',
      'utf8',
    );

    const report = new PlaneIsolationVerifier().verify({
      rootDir: root,
      scanDirs: ['plane2'],
    });

    expect(report.passed).toBe(false);
    expect(report.violations).toHaveLength(5);

    expect(report.violations.map((v) => ({ line: v.line, kind: v.kind, category: v.category }))).toEqual([
      { line: 1, kind: 'export_from', category: 'byos_cli_driver' },
      { line: 2, kind: 'require', category: 'plane1_package' },
      { line: 3, kind: 'dynamic_import', category: 'personal_quota_collector' },
      { line: 4, kind: 'dynamic_import', category: 'plane1_package' },
      { line: 5, kind: 'import_type', category: 'byos_cli_driver' },
    ]);
  });

  it('detects forbidden Plane 1 dependency in package.json with accurate line number', () => {
    const root = createTempPlane2Tree();
    const pkgPath = path.join(root, 'plane2', 'package.json');
    fs.writeFileSync(
      pkgPath,
      [
        '{',
        '  "name": "@opcorbit/plane2-commercial",',
        '  "version": "0.1.0",',
        '  "dependencies": {',
        '    "react": "19.3.1",',
        '    "@opcorbit/plane1-isolation-and-bots": "workspace:*"',
        '  }',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );

    const report = new PlaneIsolationVerifier().verify({
      rootDir: root,
      scanDirs: ['plane2'],
    });

    expect(report.passed).toBe(false);
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]?.file).toBe('plane2/package.json');
    expect(report.violations[0]?.line).toBe(6);
    expect(report.violations[0]?.kind).toBe('package_json_dependency');
    expect(report.violations[0]?.specifier).toBe('@opcorbit/plane1-isolation-and-bots@workspace:*');
  });

  it('catches transitive imports leaving Plane 2 into an external helper that pulls Plane 1 code', () => {
    const root = createTempPlane2Tree();
    const sharedBridge = path.join(root, 'shared', 'bridge.ts');
    fs.writeFileSync(
      sharedBridge,
      [
        'export const tag = "bridge";',
        "import { openWorktreeView } from '../packages/plane1-dev-tools/worktree-view';",
        'export const fn = openWorktreeView;',
      ].join('\n') + '\n',
      'utf8',
    );

    const entryFile = path.join(root, 'plane2', 'src', 'api', 'index.ts');
    fs.writeFileSync(
      entryFile,
      [
        "import { fn } from '../../../shared/bridge.js';",
        'export const exposed = fn;',
      ].join('\n') + '\n',
      'utf8',
    );

    const report = new PlaneIsolationVerifier().verify({
      rootDir: root,
      entryPoints: ['plane2/src/api/index.ts'],
    });

    expect(report.passed).toBe(false);
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]?.file).toBe('shared/bridge.ts');
    expect(report.violations[0]?.line).toBe(2);
    expect(report.violations[0]?.importChain).toEqual([
      'plane2/src/api/index.ts',
      'shared/bridge.ts',
      '../packages/plane1-dev-tools/worktree-view',
    ]);
  });

  it('fails closed (exit code 2) in CLI when target path does not exist', () => {
    const root = createTempPlane2Tree();
    const cli = runVerifyPlaneIsolationCli(['--root', root, '--scan', 'does-not-exist']);
    expect(cli.exitCode).toBe(2);
    expect(cli.stderr).toContain('does not exist');
  });

  it('P0-2 regression: intercepts createRequire aliases, new Function/eval dynamic loaders, non-literal dynamic import(), and tsconfig paths (@plane1/*)', () => {
    const root = createTempPlane2Tree();

    // Create tsconfig.json with @plane1/* alias pointing into packages/plane1-*
    fs.writeFileSync(
      path.join(root, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            baseUrl: '.',
            paths: {
              '@plane1/*': ['packages/plane1-*'],
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const bypassFile = path.join(root, 'plane2', 'src', 'api', 'bypass-attempts.ts');
    fs.writeFileSync(
      bypassFile,
      [
        "import { createRequire as makeReq } from 'node:module';",
        "import { bootDriver } from '@plane1/byos-drivers/src/index';",
        'const customReq = makeReq(import.meta.url);',
        "export const a = customReq('@opcorbit/plane1-runtime-guard');",
        "export const b = new Function(\"return import('@opcorbit/plane1-browser-ops')\")();",
        "const dynTarget = '@opcorbit/' + 'plane1-git-worktree';",
        'export const c = import(dynTarget);',
        'export const d = bootDriver;',
      ].join('\n') + '\n',
      'utf8',
    );

    const report = new PlaneIsolationVerifier().verify({
      rootDir: root,
      scanDirs: ['plane2'],
    });

    expect(report.passed).toBe(false);
    expect(report.violations.length).toBeGreaterThanOrEqual(4);
    expect(report.violations.some((v) => v.specifier === '@plane1/byos-drivers/src/index')).toBe(
      true,
    );
    expect(
      report.violations.some(
        (v) => v.kind === 'create_require' && v.specifier === '@opcorbit/plane1-runtime-guard',
      ),
    ).toBe(true);
    expect(
      report.violations.some(
        (v) => v.kind === 'eval_or_function' && v.specifier === '@opcorbit/plane1-browser-ops',
      ),
    ).toBe(true);
    expect(
      report.violations.some(
        (v) => v.kind === 'dynamic_import' && v.specifier === '@opcorbit/plane1-git-worktree',
      ),
    ).toBe(true);

    // Also verify CLI with explicit --tsconfig flag catches all bypasses and exits 1
    const cli = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--tsconfig',
      'tsconfig.json',
      '--scan',
      'plane2',
    ]);
    expect(cli.exitCode).toBe(1);
    expect(cli.stderr).toContain('@plane1/byos-drivers/src/index');
    expect(cli.stderr).toContain('@opcorbit/plane1-runtime-guard');
    expect(cli.stderr).toContain('@opcorbit/plane1-browser-ops');
    expect(cli.stderr).toContain('@opcorbit/plane1-git-worktree');
  });

  it('P0-2 tail regression: intercepts namespace property alias (mod.createRequire), await import(node:module) secondary calls, destructured renames, and unresolved dynamic createRequire', () => {
    const root = createTempPlane2Tree();
    const tailBypassFile = path.join(root, 'plane2', 'src', 'api', 'tail-bypass.ts');
    fs.writeFileSync(
      tailBypassFile,
      [
        "import * as mod from 'node:module';",
        'const makeReq = mod.createRequire;',
        "export const leak1 = makeReq(import.meta.url)('@opcorbit/plane1-byos-drivers');",
        'export async function loadViaAwaitImport(dynamicSpec: string) {',
        "  const dynMod = await import('node:module');",
        "  const leak2 = dynMod.createRequire(import.meta.url)('@opcorbit/plane1-byos-drivers');",
        '  const { createRequire: mk2 } = dynMod;',
        '  const req2 = mk2(import.meta.url);',
        "  const leak3 = req2('@opcorbit/plane1-browser-ops');",
        '  const leak4 = req2(dynamicSpec);',
        '  return { leak2, leak3, leak4 };',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );

    const report = new PlaneIsolationVerifier().verify({
      rootDir: root,
      scanDirs: ['plane2'],
    });

    expect(report.passed).toBe(false);
    expect(
      report.violations.some(
        (v) => v.line === 3 && v.kind === 'create_require' && v.specifier === '@opcorbit/plane1-byos-drivers',
      ),
    ).toBe(true);
    expect(
      report.violations.some(
        (v) => v.line === 6 && v.kind === 'create_require' && v.specifier === '@opcorbit/plane1-byos-drivers',
      ),
    ).toBe(true);
    expect(
      report.violations.some(
        (v) => v.line === 9 && v.kind === 'create_require' && v.specifier === '@opcorbit/plane1-browser-ops',
      ),
    ).toBe(true);
    expect(
      report.violations.some(
        (v) =>
          v.line === 10 &&
          v.kind === 'create_require' &&
          v.specifier === '__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__',
      ),
    ).toBe(true);
  });

  it('R4-01 three-direction CLI enforces packages/plane1-* prefix, symlink package roots, package-local subdirs, transitive leaks, and bidirectional symlinks', () => {
    const root = createTempPlane2Tree();
    fs.mkdirSync(path.join(root, 'packages', 'plane1-ok', 'src', 'features'), { recursive: true });
    fs.mkdirSync(path.join(root, 'packages', 'unauthorized-pkg'), { recursive: true });
    fs.mkdirSync(path.join(root, 'features', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(root, 'apps', 'desktop', 'src'), { recursive: true });

    // Package-local ./features/local.ts MUST NOT false-positive (P2-03)
    fs.writeFileSync(
      path.join(root, 'packages', 'plane1-ok', 'src', 'features', 'local.ts'),
      'export const localOnly = true;\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(root, 'packages', 'plane1-ok', 'src', 'clean.ts'),
      "import { localOnly } from './features/local';\nexport const ok = localOnly;\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(root, 'apps', 'desktop', 'src', 'themeMode.ts'),
      'export const theme = "system";\n',
      'utf8',
    );

    // Symlinked package root named plane1-* MUST be rejected (Bugbot #4)
    fs.symlinkSync(
      '../features/ui',
      path.join(root, 'packages', 'plane1-symlink-pkg'),
    );

    // Bidirectional symlinks across all 3 boundaries
    fs.symlinkSync(
      '../packages/plane1-ok/src/clean.ts',
      path.join(root, 'plane2', 'link-to-plane1.ts'),
    );
    fs.symlinkSync(
      '../../../features/ui/bad-tauri.ts',
      path.join(root, 'packages', 'plane1-ok', 'src', 'link-to-features.ts'),
    );
    fs.symlinkSync(
      '../../apps/desktop/src/themeMode.ts',
      path.join(root, 'features', 'ui', 'link-to-desktop.ts'),
    );

    // Transitive helper imports (Bugbot #3)
    fs.writeFileSync(
      path.join(root, 'shared', 'rev-helper.ts'),
      "import { x } from '../features/ui/bad-tauri';\nexport const h = x;\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(root, 'features', 'ui', 'bad-tauri.ts'),
      "import { invoke } from '@tauri-apps/api/core';\nexport const x = invoke;\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(root, 'packages', 'plane1-ok', 'src', 'bad-rev.ts'),
      "import { h } from '../../../shared/rev-helper';\nexport const y = h;\n",
      'utf8',
    );

    const dir1 = runVerifyPlaneIsolationCli(['--root', root, '--profile', 'wave1-packages', '--scan', 'plane2']);
    expect(dir1.exitCode).toBe(1);
    expect(dir1.stderr).toContain('R4-01-DIR1-PACKAGES-PREFIX');
    expect(dir1.stderr).toContain('R4-01-DIR1-PACKAGES-SYMLINK');
    expect(dir1.stderr).toContain('R4-01-DIR1-SYMLINK-ESCAPE');

    const dir2 = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--profile',
      'plane1-reverse',
      '--scan',
      'packages',
    ]);
    expect(dir2.exitCode).toBe(1);
    expect(dir2.stderr).toContain('R4-01-DIR2-PLANE1-NO-APP-FEATURES-APPS');
    expect(dir2.stderr).toContain('R4-01-DIR2-SYMLINK-ESCAPE');
    expect(dir2.stderr).toContain('R4-01-DIR1-PACKAGES-SYMLINK');
    expect(dir2.stderr).not.toContain('clean.ts');

    const dir3 = runVerifyPlaneIsolationCli([
      '--root',
      root,
      '--profile',
      'non-desktop',
      '--scan',
      'features',
    ]);
    expect(dir3.exitCode).toBe(1);
    expect(dir3.stderr).toContain('R4-01-DIR3-NO-TAURI-OR-DESKTOP');
    expect(dir3.stderr).toContain('R4-01-DIR3-SYMLINK-ESCAPE');
  });
});

describe('Module syntax and reference boundaries', () => {
  it('follows bare triple-slash file references transitively without treating prose comments as imports', () => {
    const root = createTempPlane2Tree();
    const entry = 'plane2/src/api/index.ts';
    const helper = 'plane2/src/api/support.d.ts';
    fs.writeFileSync(path.join(root, entry), [
      '/// <reference path="support.d.ts" />',
      '// import("@opcorbit/plane1-comment")',
      'export const note = "require() documentation";',
    ].join('\n'));
    fs.writeFileSync(path.join(root, helper), 'export type Demo = import("@opcorbit/plane1-fixture").Demo;');

    const report = new PlaneIsolationVerifier().verify({ rootDir: root, entryPoints: [entry] });
    expect(report.violations).toEqual([expect.objectContaining({
      file: helper, line: 1, kind: 'import_type', specifier: '@opcorbit/plane1-fixture',
      importChain: [entry, helper, '@opcorbit/plane1-fixture'],
    })]);
  });

  it('checks every finite dynamic import branch and recognizes comments between loader tokens', () => {
    const root = createTempPlane2Tree();
    const entry = 'plane2/src/api/index.ts';
    fs.writeFileSync(path.join(root, entry), [
      'declare const featureEnabled: boolean;',
      'void import /* loader */ (featureEnabled ? "./safe.js" : "@opcorbit/plane1-fixture");',
      'require /* loader */ ("@opcorbit/plane1-other-fixture");',
      '// require("@opcorbit/plane1-comment");',
    ].join('\n'));
    const report = new PlaneIsolationVerifier().verify({ rootDir: root, entryPoints: [entry] });
    expect(report.violations).toEqual([
      expect.objectContaining({ file: entry, line: 2, kind: 'dynamic_import', specifier: '@opcorbit/plane1-fixture' }),
      expect.objectContaining({ file: entry, line: 3, kind: 'require', specifier: '@opcorbit/plane1-other-fixture' }),
    ]);
  });
});

it('fails the commercial profile when a loader target cannot be determined statically', () => {
  const root = createTempPlane2Tree();
  const entry = 'plane2/src/api/index.ts';
  fs.writeFileSync(path.join(root, entry), [
    'declare const target: string;',
    'void import(target);',
    'require(target);',
  ].join('\n'));
  const report = new PlaneIsolationVerifier().verify({ rootDir: root, entryPoints: [entry] });
  expect(report.violations).toEqual([
    expect.objectContaining({ file: entry, line: 2, kind: 'dynamic_import' }),
    expect.objectContaining({ file: entry, line: 3, kind: 'require' }),
  ]);
});

it('checks the fixed module name when a resolved path is converted to a file URL', () => {
  const root = createTempPlane2Tree();
  const entry = 'plane2/src/api/index.ts';
  fs.writeFileSync(path.join(root, entry), [
    'import { createRequire } from "node:module";',
    'import { pathToFileURL as toUrl } from "node:url";',
    'const resolveFromHere = createRequire(import.meta.url);',
    'void import(toUrl(resolveFromHere.resolve("vitest")).href);',
    'void import(toUrl(resolveFromHere.resolve("@opcorbit/plane1-fixture")).href);',
  ].join('\n'));
  const report = new PlaneIsolationVerifier().verify({ rootDir: root, entryPoints: [entry] });
  expect(report.violations.map(({ line, kind, specifier }) => ({ line, kind, specifier }))).toEqual([
    { line: 5, kind: 'dynamic_import', specifier: '@opcorbit/plane1-fixture' },
    { line: 5, kind: 'create_require', specifier: '@opcorbit/plane1-fixture' },
  ]);
});

describe('node:module destructuring', () => {
  const forbidden = '@opcorbit/plane1-fixture';
  const load = `make(import.meta.url)("${forbidden}")`;

  function verify(source: string) {
    const root = createTempPlane2Tree();
    const entry = 'plane2/src/api/index.ts';
    fs.writeFileSync(path.join(root, entry), `import * as mod from "node:module";\n${source}`);
    return new PlaneIsolationVerifier().verify({ rootDir: root, entryPoints: [entry] });
  }

  it.each([
    'let make; ({ createRequire: make = fallback } = mod);',
    'let make; ({ createRequire: (make) = fallback } = mod);',
    'let make; ({ ["createRequire"]: ((make)) = fallback } = require("module"));',
    'let make; ({ createRequire: (make) } = mod);',
    'const { createRequire: make = fallback } = mod;',
    'const { ...rest } = mod; const make = rest.createRequire;',
    'let rest; ({ ...rest } = mod); const { createRequire: make } = rest;',
    'const { isBuiltin, ...rest } = await import("node:module"); const make = rest["createRequire"];',
    'const { api: { createRequire: make } = mod } = {};',
    'const { default: { createRequire: make } } = mod;',
    'const { Module: api } = mod; const { createRequire: make } = api;',
    'const { createRequire: make } = mod.default;',
    'const { createRequire: make } = mod["Module"];',
    'import api = require("module"); const { createRequire: make } = api;',
    'let api, make; ({ createRequire: make = fallback } = api = mod);',
    'const { createRequire: make } = { ...mod };',
    'const { createRequire: make } = flag ? mod : otherObj;',
    'const local = mod.createRequire(import.meta.url); const { createRequire: make } = local("node:module");',
    'let api; (api) = mod; const { createRequire: make } = api;',
    'let make; (make) = mod.createRequire;',
  ])('tracks the renamed factory in %s', (binding) => {
    expect(verify(`${binding}\n${load};`).violations).toEqual([
      expect.objectContaining({ line: 3, kind: 'create_require', specifier: forbidden }),
    ]);
  });

  it.each([
    `let createRequire; ({ createRequire = fallback } = mod); createRequire(import.meta.url)("${forbidden}");`,
    `function run({ createRequire: make = fallback } = mod) { ${load}; } run();`,
    `function run({ ...rest } = mod) { rest.createRequire(import.meta.url)("${forbidden}"); } run();`,
    `function run({ createRequire: make }) { ${load}; } run(mod);`,
    `const run = ({ createRequire: make }) => ${load}; run(mod);`,
    `const run = ((_, { createRequire: make }) => ${load}); run(1, mod);`,
    `(({ createRequire: make }) => ${load})(mod);`,
    `import("node:module").then(({ createRequire: make }) => ${load});`,
    `const { createRequire: make } = mod; const { resolve: find } = make(import.meta.url); find("${forbidden}");`,
  ])('tracks shorthand and parameter bindings in %s', (source) => {
    expect(verify(source).violations).toEqual([
      expect.objectContaining({ kind: 'create_require', specifier: forbidden }),
    ]);
  });

  it.each([
    '({ createRequire: obj.make } = mod);',
    '({ createRequire: obj.make = fallback } = mod);',
    '({ ["createRequire"]: arr[0] } = mod);',
    '({ createRequire: { name } } = mod);',
    '({ createRequire: [first] } = mod);',
    '({ ...obj.rest } = mod);',
    'obj.make = mod.createRequire;',
    'obj.ns = mod;',
    'const { createRequire: { name } } = mod;',
    'const { createRequire: [first] } = mod;',
    'function run({ createRequire: { name } } = mod) {}',
    'function run({ [key]: make = fallback } = mod) {}',
  ])('rejects an untrackable factory or rest target once in %s', (source) => {
    expect(verify(source).violations).toEqual([
      expect.objectContaining({ line: 2, kind: 'create_require', specifier: '__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__' }),
    ]);
  });

  it.each([
    'let check; ({ isBuiltin: check = fallback } = mod); check("node:fs");',
    'let make; ({ createRequire: make = fallback } = mod); make(import.meta.url)("node:fs");',
    'let b; ({ a: b = 1 } = otherObj);',
    '({ createRequire: obj.make, ...obj.rest } = otherObj);',
    'const { ...rest } = mod; rest.isBuiltin("node:fs");',
    '({ isBuiltin: obj.check = fallback } = mod);',
    'const { isBuiltin: { name } } = mod;',
    'const { createRequire: make } = { ...otherObj }; make("test")("node:fs");',
    'const { main } = require;',
    'const { createRequire: make } = mod; const { cache, resolve: find } = make(import.meta.url); find("node:fs");',
    `function run({ createRequire: make }) { ${load}; } run(otherObj);`,
  ])('allows safe destructuring in %s', (source) => {
    expect(verify(source).violations).toEqual([]);
  });
});

describe('R1 module-target checks', () => {
  it('reports partial createRequire targets with or without a conditional branch', () => {
    const root = createTempPlane2Tree();
    const entry = 'plane2/src/api/index.ts';
    fs.writeFileSync(path.join(root, entry), [
      'import { createRequire } from "node:module";',
      'const load = createRequire(import.meta.url);',
      'declare const flag: boolean, variant: string;',
      'load(flag ? `./fixtures/${variant}` : "./safe");',
      'load(flag ? "./fixtures/" + variant + "@opcorbit/plane1-fixture" : "./safe");',
      'load(`@opcorbit/${variant}-fixture`);',
      'load(flag ? "./alpha" : "./safe");',
    ].join('\n'));
    const report = new PlaneIsolationVerifier().verify({ rootDir: root, entryPoints: [entry] });
    const sentinels = report.violations.filter(({ specifier }) => specifier === '__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__');
    expect(sentinels.map(({ line, kind, specifier }) => ({ line, kind, specifier }))).toEqual(
      [4, 5, 6].map((line) => ({ line, kind: 'create_require', specifier: '__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__' })),
    );
    expect(report.violations).toContainEqual(expect.objectContaining({ line: 5, specifier: '@opcorbit/plane1-fixture' }));
  });

  it.each([
    ['plane1-reverse', 'packages/plane1-sample/src/index.ts'],
    ['non-desktop', 'features/sample.ts'],
  ] as const)('rejects unknown import and require targets in the %s profile', (profile, entry) => {
    const root = createTempPlane2Tree();
    fs.mkdirSync(path.dirname(path.join(root, entry)), { recursive: true });
    fs.writeFileSync(path.join(root, entry), 'declare const target: string;\nvoid import(target);\nrequire(target);');
    const report = runVerifyPlaneIsolationCli(['--root', root, '--profile', profile, '--entry', entry]);
    expect(report.exitCode).toBe(1);
    expect(report.stderr.match(/\[R4-01-UNRESOLVED-MODULE-LOAD\]/g)).toHaveLength(2);
    expect(report.stderr).toContain('(dynamic_import)');
    expect(report.stderr).toContain('(require)');
  });

  it('distinguishes mutable targets from constants and inspects computed resolver members', () => {
    const root = createTempPlane2Tree();
    const entry = 'plane2/src/api/index.ts';
    fs.writeFileSync(path.join(root, entry), [
      'import { createRequire } from "node:module";',
      'const load = createRequire(import.meta.url);',
      'declare const key: string;',
      'let target = "./safe.js";',
      'target = "./other.js";',
      'void import(target);',
      'var variable = "./safe.js";',
      'void import(variable);',
      'require["resolve"]("@opcorbit/plane1-fixture");',
      'load["resolve"]("@opcorbit/plane1-fixture");',
      'load[key]("./safe.js");',
      'const fixed = "./safe.js";',
      'void import(fixed);',
      'load["cache"]("./safe.js");',
      'function useShadow(fixed: string) { void import(fixed); }',
    ].join('\n'));
    const report = new PlaneIsolationVerifier().verify({ rootDir: root, entryPoints: [entry] });
    expect(report.violations.map(({ line, kind, specifier }) => ({ line, kind, specifier }))).toEqual([
      { line: 6, kind: 'dynamic_import', specifier: '__UNRESOLVED_MODULE_LOAD__' },
      { line: 8, kind: 'dynamic_import', specifier: '__UNRESOLVED_MODULE_LOAD__' },
      { line: 9, kind: 'require', specifier: '@opcorbit/plane1-fixture' },
      { line: 10, kind: 'create_require', specifier: '@opcorbit/plane1-fixture' },
      { line: 11, kind: 'create_require', specifier: '__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__' },
      { line: 13, kind: 'dynamic_import', specifier: '__UNRESOLVED_MODULE_LOAD__' },
      { line: 15, kind: 'dynamic_import', specifier: '__UNRESOLVED_MODULE_LOAD__' },
    ]);
  });

  it.each([
    ['shadowed key', [
      'import * as mod from "node:module";',
      'function decoy() { const k = "other"; return k; }',
      'const k = "createRequire";',
      'const load = mod[k](import.meta.url);',
      'load("@opcorbit/plane1-fixture");',
    ]],
    ['mutable key', [
      'import * as mod from "module";',
      'let k = "createRequire";',
      'const load = mod[k](import.meta.url);',
      'load("@opcorbit/plane1-fixture");',
    ]],
    ['factory alias with a parameter key', [
      'import * as mod from "node:module";',
      'function use(k: string) {',
      '  const f = mod[k];',
      '  f(import.meta.url)("@opcorbit/plane1-fixture");',
      '}',
    ]],
    ['CommonJS factory', [
      'let k = "createRequire";',
      'require("node:module")[k](__filename)("@opcorbit/plane1-fixture");',
    ]],
    ['computed binding on a namespace alias', [
      'const ns = await import("node:module");',
      'const alias = ns;',
      'const { [key]: make } = alias;',
      'make(import.meta.url)("@opcorbit/plane1-fixture");',
    ]],
    ['partially resolved key', [
      'import * as mod from "module";',
      'const f = mod["create" + suffix];',
      'f(import.meta.url)("@opcorbit/plane1-fixture");',
    ]],
    ['destructuring assignment', [
      'let make, k = "createRequire";',
      '({ [k]: make } = require("module"));',
      'make(__filename)("@opcorbit/plane1-fixture");',
    ]],
  ] as const)('fails closed on a possible createRequire factory via %s', (_, source) => {
    const root = createTempPlane2Tree();
    const entry = 'plane2/src/api/index.ts';
    fs.writeFileSync(path.join(root, entry), source.join('\n'));
    const report = new PlaneIsolationVerifier().verify({ rootDir: root, entryPoints: [entry] });
    expect(report.violations).toContainEqual(expect.objectContaining({
      kind: 'create_require', specifier: '__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__',
    }));
  });

  it('follows statically computed createRequire bindings and ignores known non-loaders', () => {
    const root = createTempPlane2Tree();
    const entry = 'plane2/src/api/index.ts';
    fs.writeFileSync(path.join(root, entry), [
      'import * as mod from "node:module";',
      'const k = "create" + "Require";',
      'const { [k]: make } = mod;',
      'make(import.meta.url)("@opcorbit/plane1-fixture");',
      'const { createRequire: direct } = mod;',
      'direct(import.meta.url)("@opcorbit/plane1-fixture");',
      'const safe = "isBuiltin";',
      'mod[safe]("node:fs");',
      'const { [safe]: check } = mod;',
      'check("node:fs");',
      'const other = { run() {} };',
      'other[dynamicKey]();',
    ].join('\n'));
    const report = new PlaneIsolationVerifier().verify({ rootDir: root, entryPoints: [entry] });
    expect(report.violations.map(({ line, kind, specifier }) => ({ line, kind, specifier }))).toEqual(
      [4, 6].map((line) => ({ line, kind: 'create_require', specifier: '@opcorbit/plane1-fixture' })),
    );
  });

  it('traverses an audited fixed target and rejects changes to the source that owns it', () => {
    const root = createTempPlane2Tree();
    const generator = 'scripts/generate-design-tokens.mjs';
    const source = fs.readFileSync(new URL(`../../../${generator}`, import.meta.url), 'utf8');
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.mkdirSync(path.join(root, 'contracts'));
    fs.writeFileSync(path.join(root, generator), source);
    fs.writeFileSync(path.join(root, 'contracts/design-tokens.ts'), 'import "@tauri-apps/api/path";');
    const args = ['--root', root, '--profile', 'non-desktop', '--entry', generator, '--json'];
    const unchanged = runVerifyPlaneIsolationCli(args);
    expect(unchanged.exitCode).toBe(1);
    expect(JSON.parse(unchanged.stdout).violations).toEqual([expect.objectContaining({
      file: 'contracts/design-tokens.ts', specifier: '@tauri-apps/api/path',
    })]);

    fs.appendFileSync(path.join(root, generator), '\nconst extra = process.argv[2];\nvoid import(extra);\n');
    const modified = runVerifyPlaneIsolationCli(args);
    expect(modified.exitCode).toBe(1);
    expect(JSON.parse(modified.stdout).violations).toEqual([
      expect.objectContaining({ file: generator, ruleId: 'R4-01-UNRESOLVED-MODULE-LOAD' }),
      expect.objectContaining({ file: generator, ruleId: 'R4-01-UNRESOLVED-MODULE-LOAD' }),
    ]);
  });

  it.each(['support.d.ts', 'support.d.mts', 'support.d.cts', 'support/index.d.ts', 'support/index.d.mts', 'support/index.d.cts'])(
    'follows extensionless references to %s outside the initial scan',
    (declaration) => {
      const root = createTempPlane2Tree();
      const entry = 'plane2/src/api/index.ts';
      const helper = `shared/${declaration}`;
      fs.mkdirSync(path.dirname(path.join(root, helper)), { recursive: true });
      fs.writeFileSync(path.join(root, entry), '/// <reference path="../../../shared/support" />\nexport {};');
      fs.writeFileSync(path.join(root, helper), 'export type Demo = import("@opcorbit/plane1-fixture").Demo;');
      const report = new PlaneIsolationVerifier().verify({ rootDir: root, entryPoints: [entry] });
      expect(report.violations).toEqual([expect.objectContaining({
        file: helper, specifier: '@opcorbit/plane1-fixture', kind: 'import_type',
        importChain: [entry, helper, '@opcorbit/plane1-fixture'],
      })]);
    },
  );
});
