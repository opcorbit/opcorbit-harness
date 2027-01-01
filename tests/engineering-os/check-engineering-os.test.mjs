import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runEngineeringOsCheck } from '../../scripts/check-engineering-os.mjs';

const execFileAsync = promisify(execFile);
const script = fileURLToPath(new URL('../../scripts/check-engineering-os.mjs', import.meta.url));
const requiredDocs = [
  'BETS.md',
  'docs/engineering-os.md',
  'work/_templates/intent.md',
  'work/_templates/spec.md',
];
const intentFile = 'work/example/intent.md';
const specFile = 'work/example/spec.md';
const conflictHeading = '## 0. Policy Conflicts & Areas of Concern';
const thinMap = '# Repository map\n';
const intent = [
  '# Example intent',
  '## Why',
  '## Outcome',
  '## Non-goals',
  '## Constraints',
  '## Three Elemental Skills',
].join('\n') + '\n';
const spec = ['# Example spec', conflictHeading, 'Status: READY', '## Evals', ''].join('\n');

// All leak fixtures are synthetic and carry no live credentials or local usernames.
const fakeUnixPath = '/Users/' + 'example-user/secret';
const fakeToken = 'sk-' + 'test1234567890abcdef';
const fakeBusinessId = 'example-external-tenant-492';

async function fixture(t, { full = true, linked = false, agents = thinMap } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'engineering-os-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function write(file, contents) {
    const path = join(root, file);
    const directory = dirname(path);
    if (directory !== root) await mkdir(directory, { recursive: true });
    await writeFile(path, contents);
  }

  await Promise.all([
    write('AGENTS.md', agents),
    linked ? symlink('AGENTS.md', join(root, 'CLAUDE.md')) : write('CLAUDE.md', agents),
    ...(full ? [
      ...requiredDocs.map((file) => write(file, '# Example governance document\n')),
      write(intentFile, intent),
      write(specFile, spec),
    ] : []),
  ]);
  return { root, write };
}

async function run(root, { args = ['--json'], useCwd = false, privateIdentifiers } = {}) {
  const env = { ...process.env };
  delete env.ENGINEERING_OS_PRIVATE_IDENTIFIERS;
  if (privateIdentifiers !== undefined) env.ENGINEERING_OS_PRIVATE_IDENTIFIERS = privateIdentifiers;

  try {
    const result = await execFileAsync(process.execPath, [
      script, ...args, ...(useCwd ? [] : ['--root', root]),
    ], { cwd: useCwd ? root : dirname(root), encoding: 'utf8', env });
    return { ...result, status: 0 };
  } catch (error) {
    if (!Number.isInteger(error.code)) throw error;
    return { stdout: error.stdout, stderr: error.stderr, status: error.code };
  }
}

async function jsonResult(root, status, options) {
  const result = await run(root, options);
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, status === 0);
  assert.equal(report.checks.length, 7);
  return report;
}

function check(rootDir, options) {
  return runEngineeringOsCheck({ rootDir, ...options });
}

function expectFailure(report, rule, file, line, reason) {
  assert.equal(report.ok, false);
  const check = report.checks.find((candidate) => candidate.rule === rule);
  assert.equal(check?.status, 'FAIL', JSON.stringify(report));
  const violation = check.violations.find((item) =>
    item.file === file && item.line === line && reason.test(item.message));
  assert.ok(violation, JSON.stringify(check));
}

describe('engineering OS gate', { concurrency: 8 }, () => {
  test('a complete fixture passes via cwd and the reusable API', async (t) => {
    const { root } = await fixture(t, { linked: true });
    const report = await jsonResult(root, 0, { useCwd: true });
    assert.equal(report.errorCount, 0);
    assert.deepEqual(report.checks.map(({ status }) => status), Array(7).fill('PASS'));
    assert.equal(
      report.checks.find((c) => c.rule === 'core-docs')?.reason,
      'All four governance documents exist',
    );
    assert.deepEqual(check(root), report);
  });

  test('the plain CLI prints seven rule outcomes and identifies a failing location', async (t) => {
    const { root, write } = await fixture(t);
    await write(specFile, spec.replace('READY', 'BLOCKED'));
    const result = await run(root, { args: [] });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.match(/^PASS\b/gm)?.length, 6);
    assert.match(result.stdout, /^FAIL\s+spec-structure\b/m);
    assert.match(result.stdout, /work\/example\/spec\.md:3\b.*BLOCKED/);
  });

  test('80 AGENTS lines with BOM, CRLF and terminal newline pass', async (t) => {
    const { root } = await fixture(t, { agents: '\uFEFF' + 'map\r\n'.repeat(80) });
    assert.equal(check(root).errorCount, 0);
  });

  test('81 AGENTS lines fail at line 81 under the thin-map rule', async (t) => {
    const { root } = await fixture(t, { agents: 'map\n'.repeat(81) });
    expectFailure(await jsonResult(root, 1), 'agents-thin-map', 'AGENTS.md', 81, /81.*80/);
  });

  test('blank or missing AGENTS files fail', async (t) => {
    const { root, write } = await fixture(t);
    await write('AGENTS.md', '\n \t\n');
    expectFailure(check(root), 'agents-thin-map', 'AGENTS.md', 1, /empty/i);
    await rm(join(root, 'AGENTS.md'));
    expectFailure(check(root), 'agents-thin-map', 'AGENTS.md', null, /missing/i);
  });

  test('divergent CLAUDE content fails on its first changed line', async (t) => {
    const { root, write } = await fixture(t);
    await write('CLAUDE.md', thinMap + 'Additional instruction\n');
    expectFailure(check(root), 'agents-thin-map', 'CLAUDE.md', 2, /match/i);
  });

  test('strict mode reports every missing document and isolation mode permits absent sets', async (t) => {
    const { root } = await fixture(t, { full: false });
    const report = await jsonResult(root, 1);
    assert.equal(report.errorCount, requiredDocs.length);
    for (const file of requiredDocs) {
      expectFailure(report, 'core-docs', file, null, /missing/i);
    }
    assert.equal((await jsonResult(root, 0, { args: ['--json', '--allow-missing-docs'] })).errorCount, 0);
  });

  test('isolation mode still rejects an incomplete governance directory', async (t) => {
    const { root, write } = await fixture(t, { full: false });
    await write('work/_templates/intent.md', '# Example\n');
    const report = check(root, { allowMissingDocs: true });
    expectFailure(report, 'core-docs', 'work/_templates/spec.md', null, /missing/i);
  });

  test('an 80-line intent and policy heading on physical line 40 pass', async (t) => {
    const { root, write } = await fixture(t);
    await write(intentFile, intent + '\n'.repeat(74));
    await write(specFile, '# Example spec\n' + '\n'.repeat(38) + conflictHeading + '\n## Verification\n');
    assert.equal(check(root).errorCount, 0);
  });

  test('an 81-line intent fails at line 81', async (t) => {
    const { root, write } = await fixture(t);
    await write(intentFile, intent + '\n'.repeat(75));
    expectFailure(await jsonResult(root, 1), 'intent-structure', intentFile, 81, /81.*80/);
  });

  test('an intent missing the Non-goals section fails despite a fenced copy', async (t) => {
    const { root, write } = await fixture(t);
    await write(intentFile, intent.replace('## Non-goals', '```markdown\n## Non-goals\n```'));
    expectFailure(check(root), 'intent-structure', intentFile, null, /Non-goals/);
  });

  for (const sql of ['CREATE TABLE sample (id int)', 'ALTER\nTABLE sample ADD COLUMN id int']) {
    test(`intent rejects ${sql.split(/\s/)[0]} TABLE at its starting line`, async (t) => {
      const { root, write } = await fixture(t);
      await write(intentFile, intent + sql + '\n');
      expectFailure(check(root), 'intent-structure', intentFile, 7, /implementation/i);
    });
  }

  test('the spec policy heading at line 41 is too late', async (t) => {
    const { root, write } = await fixture(t);
    await write(specFile, '# Example spec\n' + '\n'.repeat(39) + conflictHeading + '\n## Evals\n');
    expectFailure(await jsonResult(root, 1), 'spec-structure', specFile, 41, /first 40/i);
  });

  test('the spec requires a policy heading and an Evals or Verification heading', async (t) => {
    const { root, write } = await fixture(t);
    await write(specFile, spec.replace(conflictHeading, 'Policy prose').replace('## Evals', 'Evals prose'));
    const report = check(root);
    expectFailure(report, 'spec-structure', specFile, null, /Policy Conflicts/);
    expectFailure(report, 'spec-structure', specFile, null, /Evals.*Verification/);
  });

  test('an unresolved BLOCKED status fails at the conflicting line', async (t) => {
    const { root, write } = await fixture(t);
    await write(specFile, spec + '\n- **Status:** BLOCKED\n');
    expectFailure(check(root), 'spec-structure', specFile, 6, /BLOCKED.*conflict/i);
  });

  test('work lanes require both documents and template structure is exempt', async (t) => {
    const { root, write } = await fixture(t);
    await write('work/_templates/intent.md', 'template content\n');
    await rm(join(root, specFile));
    expectFailure(check(root), 'spec-structure', specFile, null, /missing/i);
  });

  test('leaks across all eight scan scopes fail with exact paths and lines', async (t) => {
    const { root, write } = await fixture(t);
    const samples = [
      ['BETS.md', fakeUnixPath, /local.*path/i],
      ['AGENTS.md', '/home/' + 'example-user/secret', /local.*path/i],
      ['README.md', fakeToken, /credential/i],
      ['CONTRIBUTING.md', 'ghp_' + 'fakeFixtureOnly', /credential/i],
      ['SECURITY.md', 'xoxb-' + 'fakeFixtureOnly', /credential/i],
      ['docs/nested/example.md', fakeToken, /credential/i],
      ['work/_templates/example.md', 'ghp_' + 'fakeFixtureOnly', /credential/i],
      ['app/cockpit/proto-ai-os/nested/example.txt', 'C:\\Users\\' + 'example-user', /local.*path/i],
      ['app/cockpit/proto-ai-os/another.txt', 'BEGIN ' + 'PRIVATE KEY', /credential/i],
    ];
    await Promise.all(samples.map(([file, leak]) => write(file, `# Example\n${leak}\n`)));
    const report = await jsonResult(root, 1);
    for (const [file, leak, reason] of samples) {
      expectFailure(report, 'public-repo-leaks', file, 2, reason);
      assert.ok(!JSON.stringify(report).includes(leak), 'diagnostics must not echo the matched value');
    }
  });

  test('a committed symlink target is scanned without opening its destination', async (t) => {
    const { root } = await fixture(t);
    await symlink(fakeUnixPath, join(root, 'docs/example-link'));
    expectFailure(check(root), 'public-repo-leaks',
      'docs/example-link', 1, /local.*path/i);
  });

  test('a link to an in-repo regular file cannot hide leaks from its scan scope', async (t) => {
    const { root, write } = await fixture(t);
    await write('example-target.txt', `# Example\n${fakeToken}\n`);
    await symlink('../example-target.txt', join(root, 'docs/example-link'));
    expectFailure(check(root), 'public-repo-leaks',
      'docs/example-link', 2, /credential/i);
  });

  test('configured private external business identifiers fail without echoing their values', async (t) => {
    const { root, write } = await fixture(t);
    await write('BETS.md', `# Example\nhttps://example.invalid/${fakeBusinessId.toUpperCase()}\n`);
    const report = await jsonResult(root, 1, { privateIdentifiers: JSON.stringify([fakeBusinessId]) });
    expectFailure(report, 'public-repo-leaks', 'BETS.md', 2, /private.*business identifier/i);
    assert.ok(!JSON.stringify(report).toLowerCase().includes(fakeBusinessId));
  });

  test('an ambiguous private-identifier policy fails instead of silently skipping the rule', async (t) => {
    const { root } = await fixture(t);
    const result = await run(root, { privateIdentifiers: 'not a JSON array' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ENGINEERING_OS_PRIVATE_IDENTIFIERS.*JSON array/);
    assert.ok(!result.stderr.includes('not a JSON array'));
  });

  test('numbered compound template headings pass while unrelated headings still fail', async (t) => {
    const { root, write } = await fixture(t);
    await write(intentFile, [
      '## 1. Why & Problem',
      '## 2. Outcome & Scope',
      '## 3. Non-goals',
      '## 4. Constraints',
      '## 5. Three Elemental Skills',
      '',
    ].join('\n'));
    await write(specFile, [
      conflictHeading,
      'Status: RESOLVED',
      '## 3. Executable Evals & Verification',
      '',
    ].join('\n'));
    assert.equal(check(root).errorCount, 0);

    await write(intentFile, [
      '## 1. Why this fails',
      '## 2. Outcome & Scope',
      '## 3. Non-goals',
      '## 4. Constraints',
      '## 5. Three Elemental Skills',
      '',
    ].join('\n'));
    await write(specFile, [
      conflictHeading,
      'Status: RESOLVED',
      '## 3. Notes about evals',
      '',
    ].join('\n'));
    const report = check(root);
    expectFailure(report, 'intent-structure', intentFile, null, /Missing Why heading/);
    expectFailure(report, 'spec-structure', specFile, null, /Missing Evals or Verification heading/);
  });

  test('out-of-scope paths and an ordinary task-prefixed word are ignored', async (t) => {
    const { root, write } = await fixture(t);
    await write('notes/unrelated.md', fakeToken);
    await write('features/ai-os-prototype/unrelated.ts', fakeUnixPath);
    await write('BETS.md', 'task-owner\n');
    assert.equal(check(root).errorCount, 0);
  });

  test('markdown-links blocks missing files, bad heading anchors, same-page broken anchors, broken reference links, absolute/escape paths, and dangling .md symlinks (NEG-1)', async (t) => {
    const { root, write } = await fixture(t, { linked: true });
    await write('docs/guide.md', [
      '# Guide',
      '[broken](./does-not-exist.md)',
      '[bad-anchor](../AGENTS.md#no-such-heading)',
      '[ref-broken][dead]',
      '[abs](/etc/hosts)',
      '[escape](../../../outside.md)',
      '[broken-self](#no-such-local-heading)',
      '',
      '[dead]: ./missing-ref.md "ref title"',
    ].join('\n') + '\n');
    await symlink('./nope-missing.md', join(root, 'docs/dangling.md'));

    const report = await jsonResult(root, 1);
    expectFailure(report, 'markdown-links', 'docs/guide.md', 2, /broken markdown link/i);
    expectFailure(report, 'markdown-links', 'docs/guide.md', 3, /heading anchor/i);
    expectFailure(report, 'markdown-links', 'docs/guide.md', 5, /absolute markdown link/i);
    expectFailure(report, 'markdown-links', 'docs/guide.md', 6, /escapes repository root/i);
    expectFailure(report, 'markdown-links', 'docs/guide.md', 7, /heading anchor/i);
    expectFailure(report, 'markdown-links', 'docs/guide.md', 9, /broken markdown link/i);
    expectFailure(report, 'markdown-links', 'docs/dangling.md', null, /broken markdown symbolic link/i);
  });

  test('markdown-links accepts titles, angle-bracket spaced paths, Chinese/duplicate heading slugs, valid same-page anchors, reference links, and ignores code/comments', async (t) => {
    const { root, write } = await fixture(t, { linked: true });
    await write('docs/with spaces.md', [
      '# 5. Three `Elemental` **Skills**',
      '## 中文标题 Test',
      '## Duplicate Heading',
      '## Duplicate Heading',
    ].join('\n') + '\n');
    await write('docs/valid.md', [
      '# Valid Links',
      '## Actual Heading',
      '## Actual Heading',
      '[with-dbl-title](../BETS.md "Bets doc")',
      "[with-sgl-title](../BETS.md 'Bets doc')",
      '[spaced](<with spaces.md#5-three-elemental-skills> "spaced")',
      '[zh](<with spaces.md#中文标题-test>)',
      '[dup](<with spaces.md#duplicate-heading-1>)',
      '[ref-ok][okref]',
      '[valid-self](#actual-heading) [valid-self-dup](#actual-heading-1) [empty-hash](#)',
      '[external](https://example.com/missing) [mail](mailto:a@b.invalid) [same](#valid-links)',
      'Inline code `[not-a-link](./missing-inline.md)` is ignored.',
      '<!-- [comment-link](./missing-comment.md) -->',
      '```md',
      '[fenced-link](./missing-fenced.md)',
      '```',
      '',
      '[okref]: ../AGENTS.md "Agents map"',
    ].join('\n') + '\n');
    await write('work/_templates/intent.md', '# Template\nSee [rule](<placeholder>) for details.\n');

    const report = await jsonResult(root, 0);
    assert.equal(report.errorCount, 0);
  });

  test('clock-determinism blocks hardcoded expiry/lease ISO literals without frozen clock and passes once fixed (red -> green)', async (t) => {
    const { root, write } = await fixture(t);
    const expiryKey = 'expires' + 'At';
    const grantKey = 'grant' + 'ExpiresAt';
    const leaseKey = 'lease' + 'ExpiresAt';
    const validKey = 'valid' + 'Until';
    const bombIso = '2026-12-31T00:00:00.000Z';

    // RED: unfrozen test files & near-term fixture JSON with hardcoded expiry literals MUST fail
    await write('tests/unit/time-bomb.test.ts', [
      'const payload = {',
      `  ${expiryKey}: '${bombIso}',`,
      `  ${grantKey}: '2027-01-15T00:00:00.000Z',`,
      '};',
      `const ${leaseKey} = '2026-12-31T12:00:00.000Z';`,
      '',
    ].join('\n'));
    await write('packages/plane1-sample/tests/lease-bomb.test.ts', [
      `const grant = { ${validKey}: '${bombIso}' };`,
      '',
    ].join('\n'));
    await write('fixtures/v1/sample.json', JSON.stringify({ [expiryKey]: bombIso }, null, 2));

    const redReport = await jsonResult(root, 1);
    expectFailure(redReport, 'clock-determinism', 'tests/unit/time-bomb.test.ts', 2, /expiresAt/);
    expectFailure(redReport, 'clock-determinism', 'tests/unit/time-bomb.test.ts', 3, /grantExpiresAt/);
    expectFailure(redReport, 'clock-determinism', 'tests/unit/time-bomb.test.ts', 5, /leaseExpiresAt/);
    expectFailure(redReport, 'clock-determinism', 'packages/plane1-sample/tests/lease-bomb.test.ts', 1, /validUntil/);
    expectFailure(redReport, 'clock-determinism', 'fixtures/v1/sample.json', 2, /expiresAt/);

    // GREEN 1: relative time expressions pass
    await write('tests/unit/time-bomb.test.ts', [
      'const payload = {',
      `  ${expiryKey}: new Date(Date.now() + 86_400_000).toISOString(),`,
      `  ${grantKey}: new Date(Date.now() + 3600_000).toISOString(),`,
      '};',
      `// ${expiryKey}: '${bombIso}' in comments must not false-positive`,
      `/* ${grantKey}: '${bombIso}' in block comments must not false-positive */`,
      `const expiredSentinel = { ${expiryKey}: '2020-01-01T00:00:00.000Z' };`,
      '',
    ].join('\n'));

    // GREEN 2: frozen clock via vi.useFakeTimers() + vi.setSystemTime() passes
    await write('packages/plane1-sample/tests/lease-bomb.test.ts', [
      'vi.useFakeTimers();',
      `vi.setSystemTime(new Date('2026-12-30T00:00:00.000Z'));`,
      `const grant = { ${validKey}: '${bombIso}' };`,
      '',
    ].join('\n'));

    // GREEN 3: static JSON far-future sentinel (>= 2099) passes
    await write('fixtures/v1/sample.json', JSON.stringify({ [expiryKey]: '2099-12-31T00:00:00.000Z' }, null, 2));

    const greenReport = await jsonResult(root, 0);
    assert.equal(greenReport.errorCount, 0);
  });

  test('clock-determinism AST guard enforces scope-local freezes, catches multiline/template/Date.parse/assignment/regex cases, and avoids prose false positives', async (t) => {
    const { root, write } = await fixture(t);
    const expiryKey = 'expires' + 'At';
    const bombIso = '2026-12-31T00:00:00.000Z';

    // 1. Sibling it() freezing & restoring timers must NOT exempt another it(), nor post-useRealTimers code
    await write('tests/unit/scope-leak.test.ts', [
      "describe('scope leak', () => {",
      "  it('freezes locally', () => {",
      '    vi.useFakeTimers();',
      `    vi.setSystemTime(new Date('2026-12-30T00:00:00.000Z'));`,
      `    const ok = { ${expiryKey}: '${bombIso}' };`,
      '    vi.useRealTimers();',
      `    const afterRestore = { ${expiryKey}: '${bombIso}' };`,
      '    void ok; void afterRestore;',
      '  });',
      "  it('unfrozen sibling with vi.useFakeTimers() and setSystemTime() in title', () => {",
      `    const sibling = { ${expiryKey}: '${bombIso}' };`,
      '    void sibling;',
      '  });',
      '});',
      '',
    ].join('\n'));

    // 2. Multiline, Date.parse, static template, member assignment, and regex literals
    await write('tests/unit/ast-variants.test.ts', [
      'const obj = {',
      `  ${expiryKey}:`,
      `    '${bombIso}',`,
      '};',
      `const parsed = { ${expiryKey}: Date.parse('${bombIso}') };`,
      `const templated = { ${expiryKey}: \`${bombIso}\` };`,
      `const wrapped = { ${expiryKey}: new Date(\n  '${bombIso}',\n) };`,
      `const target: Record<string, string> = {};`,
      `target.${expiryKey} = '${bombIso}';`,
      'const re1 = /[/*]/;',
      `const afterRegex1 = { ${expiryKey}: '${bombIso}' };`,
      `const re2 = /[//]/; const ${expiryKey} = '${bombIso}';`,
      'void obj; void parsed; void templated; void wrapped; void target; void re1; void afterRegex1; void re2;',
      '',
    ].join('\n'));

    // 3. Valid cases: prose example string, relative math, and enclosing beforeEach freeze
    await write('tests/unit/ast-safe.test.ts', [
      `const docExample = "example: { ${expiryKey}: '${bombIso}' }";`,
      `const rel1 = { ${expiryKey}: new Date(Date.now() + 86_400_000).toISOString() };`,
      `const rel2 = { ${expiryKey}: Date.parse('${bombIso}') + 3600_000 };`,
      "describe('frozen by beforeEach', () => {",
      '  beforeEach(() => {',
      '    vi.useFakeTimers();',
      `    vi.setSystemTime(new Date('2026-12-30T00:00:00.000Z'));`,
      '  });',
      '  afterEach(() => { vi.useRealTimers(); });',
      "  it('uses frozen clock safely', () => {",
      `    const frozen = { ${expiryKey}: '${bombIso}' };`,
      '    void frozen;',
      '  });',
      '});',
      'void docExample; void rel1; void rel2;',
      '',
    ].join('\n'));

    const report = await jsonResult(root, 1);
    const clockCheck = report.checks.find((c) => c.rule === 'clock-determinism');
    assert.ok(clockCheck);

    // scope-leak.test.ts: line 7 (after useRealTimers) & line 11 (sibling it); line 5 MUST pass
    expectFailure(report, 'clock-determinism', 'tests/unit/scope-leak.test.ts', 7, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/scope-leak.test.ts', 11, /expiresAt/);
    assert.ok(
      !clockCheck.violations.some((v) => v.file === 'tests/unit/scope-leak.test.ts' && v.line === 5),
      'line 5 inside active frozen clock must not fail',
    );

    // ast-variants.test.ts: all 7 variants caught at exact lines
    for (const expectedLine of [3, 5, 6, 7, 11, 13, 14]) {
      expectFailure(report, 'clock-determinism', 'tests/unit/ast-variants.test.ts', expectedLine, /expiresAt/);
    }

    // ast-safe.test.ts: zero false positives
    assert.equal(
      clockCheck.violations.filter((v) => v.file === 'tests/unit/ast-safe.test.ts').length,
      0,
      JSON.stringify(clockCheck.violations),
    );
  });

  test('clock-determinism AST guard catches branch-join restores, sequential hook restores, toFake excluding Date, .getTime()/.valueOf(), and multiline JSON fixtures', async (t) => {
    const { root, write } = await fixture(t);
    const expiryKey = 'expires' + 'At';
    const bombIso = '2026-12-31T00:00:00.000Z';

    // 1. Branch restore: if (...) vi.useRealTimers() clears freeze after merge
    await write('tests/unit/branch-restore.test.ts', [
      "it('conditional restore', () => {",
      '  vi.useFakeTimers();',
      '  vi.setSystemTime(0);',
      '  if (vi.isFakeTimers()) vi.useRealTimers();',
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      '',
    ].join('\n'));

    // 2. Sequential beforeEach hooks: 2nd hook restores timers so subsequent it() is unfrozen
    await write('tests/unit/hook-chain.test.ts', [
      "describe('chained hooks', () => {",
      '  beforeEach(() => {',
      '    vi.useFakeTimers();',
      '    vi.setSystemTime(0);',
      '  });',
      '  beforeEach(() => {',
      '    vi.useRealTimers();',
      '  });',
      "  it('runs unfrozen after second beforeEach', () => {",
      `    const row = { ${expiryKey}: '${bombIso}' };`,
      '    void row;',
      '  });',
      '});',
      '',
    ].join('\n'));

    // 3. toFake explicitly excluding Date MUST NOT count as frozen Date
    await write('tests/unit/tofake-no-date.test.ts', [
      "it('only fakes setTimeout', () => {",
      "  vi.useFakeTimers({ toFake: ['setTimeout'], now: 0 });",
      `  const row = { ${expiryKey}: '${bombIso}' };`,
      '  void row;',
      '});',
      "it('explicitly fakes Date with now', () => {",
      "  vi.useFakeTimers({ toFake: ['Date'], now: 0 });",
      `  const safeRow = { ${expiryKey}: '${bombIso}' };`,
      '  void safeRow;',
      '});',
      '',
    ].join('\n'));

    // 4. Direct .getTime() and .valueOf() on fixed Date MUST fail; relative arithmetic MUST pass
    await write('tests/unit/date-numeric.test.ts', [
      `const ${expiryKey} = new Date('${bombIso}').getTime();`,
      `const row = { ${expiryKey}: new Date('${bombIso}').valueOf() };`,
      `const rel = { ${expiryKey}: new Date('${bombIso}').getTime() + 60_000 };`,
      `void ${expiryKey}; void row; void rel;`,
      '',
    ].join('\n'));

    // 5. Multiline JSON fixture: near-term value on next line MUST fail; >=2099 / <=2020 MUST pass
    await write('fixtures/v1/multiline-bomb.json', [
      '{',
      `  "${expiryKey}":`,
      `    "${bombIso}"`,
      '}',
      '',
    ].join('\n'));
    await write('fixtures/v1/multiline-safe.json', [
      '{',
      `  "${expiryKey}":`,
      '    "2099-12-31T00:00:00.000Z",',
      '  "validUntil":',
      '    "2020-01-01T00:00:00.000Z"',
      '}',
      '',
    ].join('\n'));

    const report = await jsonResult(root, 1);
    const clockCheck = report.checks.find((c) => c.rule === 'clock-determinism');
    assert.ok(clockCheck);

    expectFailure(report, 'clock-determinism', 'tests/unit/branch-restore.test.ts', 5, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/hook-chain.test.ts', 10, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/tofake-no-date.test.ts', 3, /expiresAt/);
    assert.ok(
      !clockCheck.violations.some((v) => v.file === 'tests/unit/tofake-no-date.test.ts' && v.line === 8),
      'toFake including Date with now must not fail',
    );
    expectFailure(report, 'clock-determinism', 'tests/unit/date-numeric.test.ts', 1, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/date-numeric.test.ts', 2, /expiresAt/);
    assert.ok(
      !clockCheck.violations.some((v) => v.file === 'tests/unit/date-numeric.test.ts' && v.line === 3),
      'relative .getTime() + 60_000 must not fail',
    );
    expectFailure(report, 'clock-determinism', 'fixtures/v1/multiline-bomb.json', 3, /expiresAt/);
    assert.equal(
      clockCheck.violations.filter((v) => v.file === 'fixtures/v1/multiline-safe.json').length,
      0,
    );
  });

  test('clock-determinism AST guard models CFG exits (break/return/throw/switch-fallthrough/try-catch/loops/short-circuit) and two-phase beforeAll->beforeEach hook ordering', async (t) => {
    const { root, write } = await fixture(t);
    const expiryKey = 'expires' + 'At';
    const bombIso = '2026-12-31T00:00:00.000Z';

    // 1. do { if (!vi.isFakeTimers()) break; vi.useFakeTimers({ now: 0 }); } while (false) -> MUST fail
    await write('tests/unit/cfg-do-break.test.ts', [
      "it('break skips the freeze', () => {",
      '  do {',
      '    if (!vi.isFakeTimers()) break;',
      '    vi.useFakeTimers({ now: 0 });',
      '  } while (false);',
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      '',
    ].join('\n'));

    // 2. switch fallthrough + switch early break -> MUST fail
    await write('tests/unit/cfg-switch.test.ts', [
      "it('restored case falls through', () => {",
      '  vi.useFakeTimers({ now: 0 });',
      '  switch (vi.isFakeTimers()) {',
      '    case true:',
      '      vi.useRealTimers();',
      '    default: {',
      `      const ${expiryKey} = '${bombIso}';`,
      `      void ${expiryKey};`,
      '      break;',
      '    }',
      '  }',
      '});',
      "it('switch early break after restore', () => {",
      '  vi.useFakeTimers({ now: 0 });',
      '  switch (vi.isFakeTimers()) {',
      '    case true:',
      '      vi.useRealTimers();',
      '      if (Math.random() > 0.5) break;',
      '      vi.useFakeTimers({ now: 0 });',
      '      break;',
      '    default:',
      '      break;',
      '  }',
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      '',
    ].join('\n'));

    // 3. try/catch: restore+throw into catch, and restore+mayThrow+refreeze with empty catch -> MUST fail
    await write('tests/unit/cfg-try-catch.test.ts', [
      "it('try restores and throws into catch', () => {",
      '  vi.useFakeTimers({ now: 0 });',
      '  try {',
      '    vi.useRealTimers();',
      "    throw new Error('boom');",
      '  } catch {',
      `    const ${expiryKey} = '${bombIso}';`,
      `    void ${expiryKey};`,
      '  }',
      '});',
      "it('try restores before throwable call then refreezes with empty catch', () => {",
      '  vi.useFakeTimers({ now: 0 });',
      '  const mayThrow = () => { throw new Error("boom"); };',
      '  try {',
      '    vi.useRealTimers();',
      '    mayThrow();',
      '    vi.useFakeTimers({ now: 0 });',
      '  } catch {}',
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      '',
    ].join('\n'));

    // 4. Late-declared beforeEach and beforeAll restoring timers AFTER it() -> MUST fail
    await write('tests/unit/hooks-late-before-each.test.ts', [
      'beforeEach(() => { vi.useFakeTimers({ now: 0 }); });',
      "it('uses both beforeEach hooks', () => {",
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      'beforeEach(() => { vi.useRealTimers(); });',
      '',
    ].join('\n'));
    await write('tests/unit/hooks-late-before-all.test.ts', [
      'beforeAll(() => { vi.useFakeTimers({ now: 0 }); });',
      "it('uses both beforeAll hooks', () => {",
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      'beforeAll(() => { vi.useRealTimers(); });',
      '',
    ].join('\n'));

    // 5. Phase order: beforeEach(restore) declared BEFORE beforeAll(freeze) -> beforeAll runs first, then beforeEach restores -> MUST fail
    await write('tests/unit/hooks-phase-order.test.ts', [
      'beforeEach(() => { vi.useRealTimers(); });',
      'beforeAll(() => { vi.useFakeTimers({ now: 0 }); });',
      "it('runs beforeAll then beforeEach so it is unfrozen', () => {",
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      '',
    ].join('\n'));

    // 6. for-of restore+break+refreeze AND short-circuit/ternary conditional freezes -> MUST fail
    await write('tests/unit/cfg-loop-and-shortcircuit.test.ts', [
      "it('for-of restores and breaks before refreeze', () => {",
      '  vi.useFakeTimers({ now: 0 });',
      '  for (const item of [true, false]) {',
      '    vi.useRealTimers();',
      '    if (item) break;',
      '    vi.useFakeTimers({ now: 0 });',
      '  }',
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      "it('short-circuit freeze is not unconditional', () => {",
      '  const cond = false;',
      '  cond && vi.useFakeTimers({ now: 0 });',
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      "it('ternary single-branch freeze is not unconditional', () => {",
      '  const cond = false;',
      '  cond ? vi.useFakeTimers({ now: 0 }) : undefined;',
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      '',
    ].join('\n'));

    // 7. Positive control: early return after restore does NOT dilute reachable frozen path -> MUST PASS (0 violations)
    await write('tests/unit/cfg-early-return-safe.test.ts', [
      "it('returned restore branch cannot reach expiry literal', () => {",
      '  const abort = false;',
      '  vi.useFakeTimers({ now: 0 });',
      '  if (abort) {',
      '    vi.useRealTimers();',
      '    return;',
      '  }',
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      "it('finally re-freeze remains safe', () => {",
      '  try {',
      '    vi.useRealTimers();',
      '  } finally {',
      '    vi.useFakeTimers({ now: 0 });',
      '  }',
      `  const ${expiryKey} = '${bombIso}';`,
      `  void ${expiryKey};`,
      '});',
      '',
    ].join('\n'));

    const report = await jsonResult(root, 1);
    const clockCheck = report.checks.find((c) => c.rule === 'clock-determinism');
    assert.ok(clockCheck);

    expectFailure(report, 'clock-determinism', 'tests/unit/cfg-do-break.test.ts', 6, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/cfg-switch.test.ts', 7, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/cfg-switch.test.ts', 24, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/cfg-try-catch.test.ts', 7, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/cfg-try-catch.test.ts', 19, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/hooks-late-before-each.test.ts', 3, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/hooks-late-before-all.test.ts', 3, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/hooks-phase-order.test.ts', 4, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/cfg-loop-and-shortcircuit.test.ts', 8, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/cfg-loop-and-shortcircuit.test.ts', 14, /expiresAt/);
    expectFailure(report, 'clock-determinism', 'tests/unit/cfg-loop-and-shortcircuit.test.ts', 20, /expiresAt/);

    // Positive controls MUST produce 0 violations
    assert.equal(
      clockCheck.violations.filter((v) => v.file === 'tests/unit/cfg-early-return-safe.test.ts').length,
      0,
      JSON.stringify(clockCheck.violations),
    );
  });
});

const baselineRoot = process.env.ENGINEERING_OS_BASELINE_ROOT;
test('the clean public baseline fails the default CLI because governance docs are absent', {
  skip: baselineRoot ? false : 'set ENGINEERING_OS_BASELINE_ROOT to the pinned clean checkout',
}, async () => {
  const result = await run(baselineRoot, { args: [], useCwd: true });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^FAIL core-docs\b/m);
  assert.match(result.stdout, /^  BETS\.md — Required document is missing$/m);
  assert.match(result.stdout, /^  docs\/engineering-os\.md — Required document is missing$/m);
});
