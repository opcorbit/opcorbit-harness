import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const HYGIENE_SCRIPT = path.join(ROOT_DIR, 'scripts/check-code-hygiene.mjs');
const GENERATE_TOKENS_SCRIPT = path.join(
  ROOT_DIR,
  'scripts/generate-design-tokens.mjs',
);

const FORBIDDEN_ANCHORS = [
  ['opcorbit-mac-', 'hifi-v0.9'].join(''),
  ['6981', 'dd67'].join(''),
  ['review-v6-', '164'].join(''),
  ['six-platform-', 'design-constitution'].join(''),
  ['功能', '中心'].join(''),
];

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRel(rootDir, relPath, content) {
  const full = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, typeof content === 'string' ? 'utf8' : undefined);
}

function runHygiene(rootDir, extraArgs = []) {
  const res = spawnSync(
    process.execPath,
    [HYGIENE_SCRIPT, '--root', rootDir, '--json', ...extraArgs],
    { cwd: ROOT_DIR, encoding: 'utf8' },
  );
  let report = null;
  if (res.stdout.trim()) {
    try {
      report = JSON.parse(res.stdout);
    } catch {
      report = null;
    }
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, report };
}

function createBaselineFixture() {
  const root = makeTempDir('opcorbit-hygiene-');
  const legacyGitkeeps = Array.from(
    { length: 40 },
    (_, i) => `src/legacy-dir-${String(i + 1).padStart(2, '0')}/.gitkeep`,
  );

  writeRel(root, 'AGENTS.md', '# AGENTS WB1230\n');
  writeRel(root, 'contracts/identity.ts', "export const INTERNAL_SELF_USE_NOTICE = 'ok';\nexport type ExecutionMode = 'byok';\n");
  writeRel(root, 'contracts/index.ts', "export * from './identity';\n");
  writeRel(root, 'tests/unit/identity-ref.test.ts', "import { INTERNAL_SELF_USE_NOTICE } from '../../contracts/identity';\nvoid INTERNAL_SELF_USE_NOTICE;\n");
  writeRel(root, 'packages/plane1-cockpit-ui/pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
  writeRel(root, 'packages/plane1-byos-drivers/pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
  writeRel(root, 'packages/plane1-cockpit-ui/src/types.ts', "export type ExecutionMode = 'byok';\n");
  writeRel(root, 'src/legacy-large.ts', `${Array.from({ length: 1005 }, (_, i) => `const line${i} = ${i};`).join('\n')}\n`);
  writeRel(root, 'src/legacy-dead.ts', 'export function legacyDeadOne() { return 1; }\n');
  writeRel(root, 'tests/e2e/devices/.gitkeep', '');

  for (const gk of legacyGitkeeps) {
    writeRel(root, gk, '');
    writeRel(root, path.join(path.dirname(gk), 'keep-me.ts'), 'export const kept = 1;\n');
    writeRel(root, `tests/unit/ref-${path.basename(path.dirname(gk))}.test.ts`, 'export const r = kept;\n');
  }

  const budget = {
    schemaVersion: 'hygiene-budget.v1',
    subpackageLockfiles: {
      maxCount: 2,
      allowedLegacyPaths: [
        'packages/plane1-byos-drivers/pnpm-lock.yaml',
        'packages/plane1-cockpit-ui/pnpm-lock.yaml',
      ],
    },
    nonEmptyDirGitkeeps: {
      maxCount: 40,
      allowedLegacyPaths: legacyGitkeeps,
    },
    duplicateIdentityExports: {
      maxCount: 1,
      allowedLegacyPaths: ['packages/plane1-cockpit-ui/src/types.ts'],
    },
    oversizedSourceFiles: {
      maxCount: 1,
      allowedLegacyPaths: ['src/legacy-large.ts'],
    },
    deadExports: {
      maxCount: 1,
    },
  };
  writeRel(root, 'scripts/hygiene-budget.json', `${JSON.stringify(budget, null, 2)}\n`);
  return { root, legacyGitkeeps };
}

function getRule(report, ruleName) {
  assert.ok(report, 'Expected JSON report from check-code-hygiene.mjs');
  const found = report.checks.find((c) => c.rule === ruleName);
  assert.ok(found, `Expected rule ${ruleName} in report`);
  return found;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('check-code-hygiene.mjs · real repository verification', () => {
  it('passes all 6 rules on the real repository within 5s', () => {
    const res = runHygiene(ROOT_DIR);
    assert.equal(res.status, 0, `Expected exit 0, stderr=${res.stderr}`);
    assert.equal(res.report.passed, true);
    assert.equal(res.report.checks.length, 6);
    assert.ok(
      res.report.durationMs <= 5000,
      `Expected durationMs <= 5000, got ${res.report.durationMs}ms`,
    );
    for (const check of res.report.checks) {
      assert.equal(check.status, 'PASS', `Rule ${check.rule} failed`);
    }
  });
});

describe('NEG-3 · UI-BASELINE-GUARD zero-tolerance legacy anchor guard', () => {
  it('fails with exact path:line for every forbidden legacy UI anchor across active roots', () => {
    const targets = [
      'AGENTS.md',
      'features/shell/view.ts',
      'contracts/sample.ts',
      'docs/note.md',
      'DESIGN.md',
    ];
    for (let i = 0; i < FORBIDDEN_ANCHORS.length; i += 1) {
      const anchor = FORBIDDEN_ANCHORS[i];
      const target = targets[i];
      const { root } = createBaselineFixture();
      writeRel(root, target, `line 1\nline 2\nref: ${anchor.toUpperCase()}\n`);

      const res = runHygiene(root);
      assert.equal(res.status, 1, `Expected FAIL for anchor "${anchor}" in ${target}`);
      const guard = getRule(res.report, 'UI-BASELINE-GUARD');
      assert.equal(guard.status, 'FAIL');
      assert.ok(
        guard.violations.some((v) => v.file === target && v.line === 3 && v.keyword === anchor),
        `Expected violation at ${target}:3 for ${anchor}, got ${JSON.stringify(guard.violations)}`,
      );
    }
  });

  it('exempts frozen apps/mobile, test directories, binary files, and Rust target/ artifacts', () => {
    const { root } = createBaselineFixture();
    const payload = FORBIDDEN_ANCHORS.join(' | ');
    writeRel(root, 'apps/mobile/src/legacy.ts', `// ${payload}\n`);
    writeRel(root, 'tests/unit/fixture.test.ts', `export const x = '${payload}';\n`);
    writeRel(root, 'features/shell/__tests__/sample.ts', `export const y = '${payload}';\n`);
    writeRel(root, 'packages/plane1-cockpit-ui/tests/sample.ts', `export const z = '${payload}';\n`);
    writeRel(root, 'apps/desktop/src-tauri/target/debug/out.txt', `${payload}\n`);
    writeRel(
      root,
      'docs/binary.bin',
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from(payload, 'utf8')]),
    );

    const res = runHygiene(root);
    assert.equal(res.status, 0, `Expected PASS for exempted paths, got ${JSON.stringify(res.report)}`);
    assert.equal(getRule(res.report, 'UI-BASELINE-GUARD').status, 'PASS');
  });
});

describe('NEG-4 · design tokens CSS drift detection', () => {
  it('exits 0 on generated tokens.css and exits 1 with drift detected on tampered copy', () => {
    const tmp = makeTempDir('opcorbit-tokens-neg4-');
    const copyPath = path.join(tmp, 'tokens-drift-check.css');
    fs.copyFileSync(path.join(ROOT_DIR, 'src/ui/theme/tokens.css'), copyPath);

    const cleanRes = spawnSync(
      process.execPath,
      [GENERATE_TOKENS_SCRIPT, '--check', '--output', copyPath],
      { cwd: ROOT_DIR, encoding: 'utf8' },
    );
    assert.equal(cleanRes.status, 0, `Expected exit 0, stderr=${cleanRes.stderr}`);

    fs.appendFileSync(copyPath, '\n/* drift */\n', 'utf8');
    const driftRes = spawnSync(
      process.execPath,
      [GENERATE_TOKENS_SCRIPT, '--check', '--output', copyPath],
      { cwd: ROOT_DIR, encoding: 'utf8' },
    );
    assert.equal(driftRes.status, 1, 'Expected exit 1 on drifted tokens.css');
    assert.match(driftRes.stderr, /drift detected/i);
  });
});

describe('NEG-6 · dual ratchet (reject additions & swaps, allow reductions & exemptions)', () => {
  it('passes baseline fixture and allows PR-Clean-3 cleanup reductions with headroom reporting', () => {
    const { root, legacyGitkeeps } = createBaselineFixture();
    const baseRes = runHygiene(root);
    assert.equal(baseRes.status, 0, `Baseline fixture should pass: ${JSON.stringify(baseRes.report)}`);

    // Simulate PR-Clean-3 deleting allowlisted lockfile and all 40 non-empty .gitkeep files
    fs.rmSync(path.join(root, 'packages/plane1-cockpit-ui/pnpm-lock.yaml'));
    for (const gk of legacyGitkeeps) {
      fs.rmSync(path.join(root, gk));
    }

    const reducedRes = runHygiene(root);
    assert.equal(reducedRes.status, 0, `Reductions must pass: ${JSON.stringify(reducedRes.report)}`);
    assert.equal(getRule(reducedRes.report, 'subpackageLockfiles').actualCount, 1);
    assert.equal(getRule(reducedRes.report, 'subpackageLockfiles').headroom, 1);
    assert.equal(getRule(reducedRes.report, 'nonEmptyDirGitkeeps').actualCount, 0);
    assert.equal(getRule(reducedRes.report, 'nonEmptyDirGitkeeps').headroom, 40);
    assert.ok(reducedRes.report.headroomNotes.length >= 2);
  });

  it('rejects any new non-allowlisted subpackage lockfile, even when deleting an allowlisted one (no swap)', () => {
    const { root } = createBaselineFixture();
    fs.rmSync(path.join(root, 'packages/plane1-cockpit-ui/pnpm-lock.yaml'));
    writeRel(root, 'packages/plane1-new/pnpm-lock.yaml', 'lockfileVersion: 9.0\n');

    const res = runHygiene(root);
    assert.equal(res.status, 1);
    const rule = getRule(res.report, 'subpackageLockfiles');
    assert.equal(rule.status, 'FAIL');
    assert.deepEqual(rule.unexpectedPaths, ['packages/plane1-new/pnpm-lock.yaml']);
  });

  it('rejects any new non-empty .gitkeep (even with swap) while allowing truly empty directory .gitkeep', () => {
    const { root, legacyGitkeeps } = createBaselineFixture();
    writeRel(root, 'tests/e2e/another-empty/.gitkeep', '');
    assert.equal(runHygiene(root).status, 0);

    // Swap: remove an allowlisted non-empty .gitkeep and introduce a new unallowed one
    fs.rmSync(path.join(root, legacyGitkeeps[0]));
    writeRel(root, 'src/brand-new/.gitkeep', '');
    writeRel(root, 'src/brand-new/index.ts', 'export const a = 1;\n');
    writeRel(root, 'tests/unit/ref-brand-new.test.ts', 'void a;\n');

    const res = runHygiene(root);
    assert.equal(res.status, 1);
    const rule = getRule(res.report, 'nonEmptyDirGitkeeps');
    assert.equal(rule.status, 'FAIL');
    assert.deepEqual(rule.unexpectedPaths, ['src/brand-new/.gitkeep']);
  });

  it('rejects new duplicateIdentityExports (type, const, named re-export, and no-swap)', () => {
    const cases = [
      ['src/dup-type.ts', "export type ExecutionMode = 'byok';\n"],
      ['src/dup-const.ts', "export const INTERNAL_SELF_USE_NOTICE = 'copy';\n"],
      ['src/dup-reexport.ts', "export { ExecutionMode } from '../contracts/identity';\n"],
    ];
    for (const [relPath, code] of cases) {
      const { root } = createBaselineFixture();
      // Remove the allowlisted one to verify swap is forbidden
      fs.rmSync(path.join(root, 'packages/plane1-cockpit-ui/src/types.ts'));
      writeRel(root, relPath, code);

      const res = runHygiene(root);
      assert.equal(res.status, 1, `Expected FAIL for duplicateIdentityExports in ${relPath}`);
      const rule = getRule(res.report, 'duplicateIdentityExports');
      assert.equal(rule.status, 'FAIL');
      assert.deepEqual(rule.unexpectedPaths, [relPath]);
    }
  });

  it('rejects new >1000L non-test source file (even with swap) while exempting >1000L test files', () => {
    const { root } = createBaselineFixture();
    const bigBody = `${Array.from({ length: 1050 }, (_, i) => `const x${i} = ${i};`).join('\n')}\n`;

    // Test files >1000L are exempt
    writeRel(root, 'tests/unit/giant.test.ts', bigBody);
    writeRel(root, 'apps/desktop/src/lib/f04.test.ts', bigBody);
    assert.equal(runHygiene(root).status, 0);

    // Swap out legacy allowlisted oversized file for a new non-allowlisted source file
    fs.rmSync(path.join(root, 'src/legacy-large.ts'));
    writeRel(root, 'src/new-huge.ts', bigBody);

    const res = runHygiene(root);
    assert.equal(res.status, 1);
    const rule = getRule(res.report, 'oversizedSourceFiles');
    assert.equal(rule.status, 'FAIL');
    assert.deepEqual(rule.unexpectedPaths, ['src/new-huge.ts']);
  });

  it('rejects unreferenced runtime deadExports while exempting pure types, version constants, and framework exports', () => {
    const { root } = createBaselineFixture();
    writeRel(
      root,
      'src/exempt-exports.ts',
      [
        'export type PureAlias = string;',
        'export interface PureInterface { id: string; }',
        'type LocalOnlyType = number;',
        'export { LocalOnlyType };',
        "export const FOO_SCHEMA_VERSION = '1';",
        "export const BAR_VERSION = '2';",
        'export default function DefaultPage() { return null; }',
        'export function GET() { return 200; }',
        'export function usedHelper() { return 42; }',
      ].join('\n') + '\n',
    );
    writeRel(root, 'tests/unit/used-helper.test.ts', 'import { usedHelper } from "../../src/exempt-exports"; void usedHelper;\n');

    const okRes = runHygiene(root);
    assert.equal(okRes.status, 0, `Exempted & referenced exports must pass: ${JSON.stringify(okRes.report)}`);
    assert.equal(getRule(okRes.report, 'deadExports').actualCount, 1);

    // Adding an unreferenced runtime export must fail immediately
    writeRel(root, 'src/new-dead.ts', 'export function deadFn() { return 1; }\n');
    const badRes = runHygiene(root);
    assert.equal(badRes.status, 1);
    const deadRule = getRule(badRes.report, 'deadExports');
    assert.equal(deadRule.status, 'FAIL');
    assert.equal(deadRule.actualCount, 2);
  });

  it('fails closed when --budget points to a missing file', () => {
    const { root } = createBaselineFixture();
    const res = runHygiene(root, ['--budget', path.join(root, 'does-not-exist.json')]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Budget file does not exist/);
  });
});
