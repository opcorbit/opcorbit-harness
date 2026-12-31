/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * W1-I-Tools & next.config.ts Unit Verification Suite:
 * 1. `next.config.ts` Permissions-Policy (`microphone=(self)`) + zero loosening of other headers
 * 2. `scripts/generate-design-tokens.mjs` byte-for-byte determinism, locale-independence (`en_US` vs `cs_CZ`),
 *    `--check` pass/fail, and `--check --stdout` mutual exclusion (`exit 2`)
 * 3. `scripts/verify-desktop-boundary.mjs` positive/negative fixtures + symlink file/dir traversal & escape guards
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const GENERATE_TOKENS_SCRIPT = path.join(
  ROOT_DIR,
  'scripts/generate-design-tokens.mjs',
);
const DESKTOP_BOUNDARY_SCRIPT = path.join(
  ROOT_DIR,
  'scripts/verify-desktop-boundary.mjs',
);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Gate 1 · next.config.ts Security Headers Contract', () => {
  it('enables microphone=(self) while preserving all other security headers unchanged', async () => {
    expect(typeof nextConfig.headers).toBe('function');
    const rules = await nextConfig.headers!();
    const globalRule = rules.find((r) => r.source === '/(.*)');
    expect(globalRule).toBeDefined();

    const byKey = new Map(
      globalRule!.headers.map((h) => [h.key, h.value]),
    );
    expect(byKey.get('Permissions-Policy')).toBe(
      'camera=(), microphone=(self), geolocation=()',
    );
    expect(byKey.get('X-Frame-Options')).toBe('DENY');
    expect(byKey.get('X-Content-Type-Options')).toBe('nosniff');
    expect(byKey.get('Referrer-Policy')).toBe('same-origin');
  });
});

describe('W1-I-Tools · scripts/generate-design-tokens.mjs', () => {
  it('generates byte-identical CSS across repeated runs, supports --check pass/fail, and embeds Light/Dark Constitution truth values', () => {
    const tmp = makeTempDir('opcorbit-tokens-');
    const out1 = path.join(tmp, 'run1', 'tokens.css');
    const out2 = path.join(tmp, 'run2', 'tokens.css');

    execFileSync(process.execPath, [GENERATE_TOKENS_SCRIPT, '--output', out1], {
      cwd: ROOT_DIR,
    });
    execFileSync(process.execPath, [GENERATE_TOKENS_SCRIPT, '--output', out2], {
      cwd: ROOT_DIR,
    });

    const bytes1 = fs.readFileSync(out1);
    const bytes2 = fs.readFileSync(out2);
    const sha1 = createHash('sha256').update(bytes1).digest('hex');
    const sha2 = createHash('sha256').update(bytes2).digest('hex');
    expect(sha1).toBe(sha2);

    const stdoutBytes = execFileSync(
      process.execPath,
      [GENERATE_TOKENS_SCRIPT, '--stdout'],
      { cwd: ROOT_DIR },
    );
    expect(Buffer.compare(stdoutBytes, bytes1)).toBe(0);

    const passRes = spawnSync(
      process.execPath,
      [GENERATE_TOKENS_SCRIPT, '--check', '--output', out1],
      { cwd: ROOT_DIR, encoding: 'utf8' },
    );
    expect(passRes.status).toBe(0);
    expect(passRes.stdout).toContain('PASS');

    fs.appendFileSync(out1, '\n/* drift */\n', 'utf8');
    const failRes = spawnSync(
      process.execPath,
      [GENERATE_TOKENS_SCRIPT, '--check', '--output', out1],
      { cwd: ROOT_DIR, encoding: 'utf8' },
    );
    expect(failRes.status).toBe(1);
    expect(failRes.stderr).toContain('drift detected');

    const css = bytes2.toString('utf8');
    for (const token of [
      '--wb30-rail: #fcfcfe;',
      '--wb30-panel: #f7f8fa;',
      '--home-bg: #fdfdfe;',
      '--home-subtle: #f5f6fa;',
      '--primary: #455bc4;',
      '--home-primary: #4357bf;',
      '--wb30-selected: #e9edff;',
      '--wb30-line: #e9ebf1;',
      '--wb30-text: #222632;',
      '--wb30-muted: #565e70;',
      '--wb30-rail: #1c1e24;',
      '--wb30-panel: #23262e;',
      '--home-bg: #191b24;',
      '--home-subtle: #222635;',
      '--primary: #97a7fc;',
      '--p1-primary: #5267d1;',
      '--home-primary: #5267d1;',
      '--wb30-selected: #343d63;',
      '--wb30-line: #383d49;',
      '--wb30-text: #ecedf1;',
      '--wb30-violet: #6249d1;',
      '--wb30-blue: #3759bf;',
      '--wb30-green: #28796d;',
      '--wb30-orange: #a3530f;',
      '--wb30-pink: #af416b;',
      '--layout-rail-width: 64px;',
      '--layout-tree-width: 224px;',
      '--layout-mobile-breakpoint: 768px;',
    ]) {
      expect(css).toContain(token);
    }
  });

  it('P1-05: produces byte-identical output across distinct OS locales (en_US.UTF-8 vs cs_CZ.UTF-8)', () => {
    const outEn = execFileSync(
      process.execPath,
      [GENERATE_TOKENS_SCRIPT, '--stdout'],
      {
        cwd: ROOT_DIR,
        env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' },
      },
    );
    const outCs = execFileSync(
      process.execPath,
      [GENERATE_TOKENS_SCRIPT, '--stdout'],
      {
        cwd: ROOT_DIR,
        env: { ...process.env, LANG: 'cs_CZ.UTF-8', LC_ALL: 'cs_CZ.UTF-8' },
      },
    );
    expect(Buffer.compare(outEn, outCs)).toBe(0);
    expect(createHash('sha256').update(outEn).digest('hex')).toBe(
      createHash('sha256').update(outCs).digest('hex'),
    );
  });

  it('P2-02: rejects mutually exclusive --check and --stdout flags in both argument orders with exit 2', () => {
    for (const args of [
      ['--check', '--stdout'],
      ['--stdout', '--check'],
    ]) {
      const res = spawnSync(
        process.execPath,
        [GENERATE_TOKENS_SCRIPT, ...args],
        { cwd: ROOT_DIR, encoding: 'utf8' },
      );
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('mutually exclusive');
    }
  });
});

describe('W1-I-Tools · scripts/verify-desktop-boundary.mjs', () => {
  function createCleanRepoFixture(): string {
    const tmp = makeTempDir('opcorbit-desktop-boundary-');
    fs.writeFileSync(path.join(tmp, 'AGENTS.md'), '# AGENTS\n', 'utf8');
    fs.symlinkSync('AGENTS.md', path.join(tmp, 'CLAUDE.md'));
    fs.mkdirSync(path.join(tmp, 'app/cockpit'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'features/shell'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'shared/helpers'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'apps/desktop/src/lib'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'apps/desktop/src/lib/themeMode.ts'),
      'export const desktopTheme = "system";\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmp, 'app/cockpit/clean.tsx'),
      'export const view = "clean"; // comment mentioning isMac and __TAURI__ is ignored\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmp, 'features/shell/clean.ts'),
      'export function label(): string { return "功能中心"; }\n',
      'utf8',
    );
    return tmp;
  }

  it('passes with exit 0 on the real repository and on a clean fixture', () => {
    const realRes = spawnSync(process.execPath, [DESKTOP_BOUNDARY_SCRIPT], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    });
    expect(realRes.status).toBe(0);
    expect(realRes.stdout).toContain('PASS');

    const cleanRoot = createCleanRepoFixture();
    const cleanRes = spawnSync(
      process.execPath,
      [DESKTOP_BOUNDARY_SCRIPT, '--root', cleanRoot],
      { cwd: ROOT_DIR, encoding: 'utf8' },
    );
    expect(cleanRes.status).toBe(0);
  });

  it('fails with exit 1 on platform sniffs, apps/desktop reverse imports, non-symlink CLAUDE.md, and Bugbot #5 symlink files/dirs', () => {
    const cases: Array<[string, (root: string) => void, string]> = [
      [
        'isMac identifier',
        (root) =>
          fs.writeFileSync(
            path.join(root, 'features/shell/bad.ts'),
            'export const isMac = true;\n',
            'utf8',
          ),
        'DESKTOP-BOUNDARY-PLATFORM-SNIFF',
      ],
      [
        'navigator.platform',
        (root) =>
          fs.writeFileSync(
            path.join(root, 'app/cockpit/bad.ts'),
            'export const p = navigator.platform;\n',
            'utf8',
          ),
        'DESKTOP-BOUNDARY-PLATFORM-SNIFF',
      ],
      [
        '__TAURI__ probe',
        (root) =>
          fs.writeFileSync(
            path.join(root, 'features/shell/bad.ts'),
            'export const hasTauri = "__TAURI__" in globalThis;\n',
            'utf8',
          ),
        'DESKTOP-BOUNDARY-PLATFORM-SNIFF',
      ],
      [
        '__TAURI_INTERNALS__ probe',
        (root) =>
          fs.writeFileSync(
            path.join(root, 'app/cockpit/bad.ts'),
            'export const t = (globalThis as any).__TAURI_INTERNALS__;\n',
            'utf8',
          ),
        'DESKTOP-BOUNDARY-PLATFORM-SNIFF',
      ],
      [
        'reverse import of apps/desktop/src/lib/themeMode.ts',
        (root) =>
          fs.writeFileSync(
            path.join(root, 'features/shell/bad.ts'),
            "import { applyTheme } from '../../apps/desktop/src/lib/themeMode';\nexport const x = applyTheme;\n",
            'utf8',
          ),
        'DESKTOP-BOUNDARY-REVERSE-IMPORT',
      ],
      [
        'standalone non-symlink CLAUDE.md',
        (root) => {
          fs.unlinkSync(path.join(root, 'CLAUDE.md'));
          fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# AGENTS\n', 'utf8');
        },
        'DESKTOP-BOUNDARY-CLAUDE-SYMLINK',
      ],
      [
        'Bugbot #5: symlink file pointing to in-repo file containing isMac',
        (root) => {
          fs.writeFileSync(
            path.join(root, 'shared/helpers/sniff.ts'),
            'export const isMac = true;\n',
            'utf8',
          );
          fs.symlinkSync(
            '../../shared/helpers/sniff.ts',
            path.join(root, 'features/shell/linked-sniff.ts'),
          );
        },
        'DESKTOP-BOUNDARY-PLATFORM-SNIFF',
      ],
      [
        'Bugbot #5: symlink directory pointing to in-repo directory importing apps/desktop',
        (root) => {
          fs.writeFileSync(
            path.join(root, 'shared/helpers/linked-import.ts'),
            "import { desktopTheme } from '../../apps/desktop/src/lib/themeMode';\nexport const d = desktopTheme;\n",
            'utf8',
          );
          fs.symlinkSync(
            '../../shared/helpers',
            path.join(root, 'app/cockpit/linked-dir'),
          );
        },
        'DESKTOP-BOUNDARY-REVERSE-IMPORT',
      ],
      [
        'Bugbot #5: symlink file pointing directly to apps/desktop/**',
        (root) => {
          fs.symlinkSync(
            '../../apps/desktop/src/lib/themeMode.ts',
            path.join(root, 'features/shell/direct-desktop-link.ts'),
          );
        },
        'DESKTOP-BOUNDARY-REVERSE-IMPORT',
      ],
      [
        'Bugbot #5: dangling symlink inside features/',
        (root) => {
          fs.symlinkSync(
            '../../nonexistent/file.ts',
            path.join(root, 'features/shell/dangling.ts'),
          );
        },
        'DESKTOP-BOUNDARY-SYMLINK-ESCAPE',
      ],
      [
        'N-P1-01 db-trampoline: repo-root deskalias -> apps/desktop imported from features/t.ts',
        (root) => {
          fs.symlinkSync('apps/desktop', path.join(root, 'deskalias'));
          fs.writeFileSync(
            path.join(root, 'features/t.ts'),
            "import { desktopTheme } from '../deskalias/src/lib/themeMode';\nexport const x = desktopTheme;\n",
            'utf8',
          );
        },
        'DESKTOP-BOUNDARY-REVERSE-IMPORT',
      ],
      [
        'N-P1-01 outside-trampoline: repo-root extalias escaping repository root',
        (root) => {
          const outside = makeTempDir('opcorbit-outside-trampoline-');
          fs.writeFileSync(
            path.join(outside, 'secret.ts'),
            'export const ext = 1;\n',
            'utf8',
          );
          fs.symlinkSync(outside, path.join(root, 'extalias'));
          fs.writeFileSync(
            path.join(root, 'features/t.ts'),
            "import { ext } from '../extalias/secret';\nexport const x = ext;\n",
            'utf8',
          );
        },
        'DESKTOP-BOUNDARY-SYMLINK-ESCAPE',
      ],
    ];

    for (const [label, mutate, expectedRule] of cases) {
      const root = createCleanRepoFixture();
      mutate(root);
      const res = spawnSync(
        process.execPath,
        [DESKTOP_BOUNDARY_SCRIPT, '--root', root, '--json'],
        { cwd: ROOT_DIR, encoding: 'utf8' },
      );
      expect(res.status, `Expected exit 1 for ${label}`).toBe(1);
      const report = JSON.parse(res.stdout) as {
        passed: boolean;
        violations: Array<{ ruleId: string }>;
      };
      expect(report.passed).toBe(false);
      expect(
        report.violations.some((v) => v.ruleId === expectedRule),
        `Expected rule ${expectedRule} for ${label}, got: ${JSON.stringify(report.violations)}`,
      ).toBe(true);
    }
  });
});
