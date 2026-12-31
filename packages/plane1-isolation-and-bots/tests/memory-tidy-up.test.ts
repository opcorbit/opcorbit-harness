import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scaffoldDefaultBotFleet } from '../src/bots/loader.js';
import { MemoryTidyUpError, MemoryTidyUpService } from '../src/bots/memory-tidy-up.js';
import { redactSecrets, scanSecrets } from '../src/bots/secret-redactor.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function formatUtcDateOffset(baseNow: Date, offsetDays: number): string {
  const d = new Date(Date.UTC(baseNow.getUTCFullYear(), baseNow.getUTCMonth(), baseNow.getUTCDate() + offsetDays));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function buildSyntheticSecrets() {
  const pemDash = '-'.repeat(5);
  const rsaHead = `${pemDash}BEGIN RSA PRIVATE${' '}KEY${pemDash}`;
  const rsaTail = `${pemDash}END RSA PRIVATE${' '}KEY${pemDash}`;
  const lowerHead = `${pemDash}begin openssh private${' '}key${pemDash}`;
  const lowerTail = `${pemDash}end openssh private${' '}key${pemDash}`;
  const body = ['MIIEpAIBAAKCAQEA', '9xK2mP7qR4tV8wZ1', 'cN5jL3yF6bH0dS8u'].join('');

  return {
    rsaPem: [rsaHead, body, rsaTail].join('\n'),
    lowerPem: [lowerHead, body, lowerTail].join('\n'),
    jsonEscapedPem: JSON.stringify({ key: [rsaHead, body, rsaTail].join('\n'), safe: 'ok' }),
    jsonTruncatedPem: `{"key":"${rsaHead}\\n${body}TRUNCATED","keep":"visible"}`,
    rawTruncatedPem: `prefix\n${rsaHead}\n${body}\nstill-secret-tail`,
    openaiSk: ['sk', '-', 'proj', '-', 'Ab9xK2mP7qR4tV8wZ1cN5jL3'].join(''),
    splitSk: ['sk', '-', '\n', 'Ab9xK2mP7qR4tV8wZ1cN5jL3'].join(''),
    ghpToken: ['ghp', '_', 'Ab9xK2mP7qR4tV8wZ1cN5jL3yF6k'].join(''),
    ghPat: ['github', '_pat_', '11A2B3C4D5E6F7G8H9I0J1K2L3'].join(''),
    googleKey: ['AI', 'za', 'SyAb9xK2mP7qR4tV8wZ1cN5jL3yF6kM9nP2'].join(''),
    slackToken: ['xox', 'b-', '1234567890-Ab9xK2mP7qR4'].join(''),
    awsKey: ['AK', 'IA', 'IOSFODNN7EXAMPLE'].join(''),
    jwt: [
      ['eyJ', 'hbGciOiJIUzI1NiJ9'].join(''),
      ['eyJ', 'zdWIiOiJ1c2VyXzAxIn0'].join(''),
      ['SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join(''),
    ].join('.'),
    bearerHeader: ['Authorization: ', 'Bearer ', 'tok_9xK2mP7qR4tV8wZ1cN5j'].join(''),
    basicHeader: ['Authorization: ', 'Basic ', 'dXNlcjpwYXNz'].join(''),
    urlWithCredsAndParam: [
      'https://alice:',
      ['SuperPass', '99!'].join(''),
      '@db.example.com/v1/export?api_key=',
      ['myKey', '12345678'].join(''),
      '&opaque=',
      ['Ab9xK2mP7qR4tV8wZ1cN5jL3yF6'].join(''),
      '&tab=readme',
    ].join(''),
    credAssignBase64: ['client_', 'secret = "', 'Ab9x+K2m/P7qR4tV8wZ1cN==', '"'].join(''),
    standaloneHighEntropy: ['tK9mP4xQ7vR2wZ8nL5jF3cB6yH1dA0'].join(''),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('secret-redactor (Zero-FN + D-01 Zero-FP)', () => {
  it('redacts full spectrum of PEM (including lowercase, JSON-escaped & truncated), URL creds/params, auth headers, JWT, provider keys, assignments & high-entropy tokens idempotently without leaking raw secrets in scan metadata', () => {
    const s = buildSyntheticSecrets();
    const cases: Array<{ name: string; input: string; rawFragment: string; expectRule: string }> = [
      { name: 'rsaPem', input: `a\n${s.rsaPem}\nb`, rawFragment: 'MIIEpAIBAAKCAQEA', expectRule: 'PEM_PRIVATE_KEY' },
      { name: 'lowerPem', input: s.lowerPem, rawFragment: 'MIIEpAIBAAKCAQEA', expectRule: 'PEM_PRIVATE_KEY' },
      { name: 'jsonEscapedPem', input: s.jsonEscapedPem, rawFragment: 'MIIEpAIBAAKCAQEA', expectRule: 'PEM_PRIVATE_KEY' },
      { name: 'jsonTruncatedPem', input: s.jsonTruncatedPem, rawFragment: 'TRUNCATED', expectRule: 'PEM_PRIVATE_KEY' },
      { name: 'rawTruncatedPem', input: s.rawTruncatedPem, rawFragment: 'still-secret-tail', expectRule: 'PEM_PRIVATE_KEY' },
      { name: 'openaiSk', input: `key ${s.openaiSk} end`, rawFragment: 'Ab9xK2mP7qR4tV8wZ1cN5jL3', expectRule: 'PROVIDER_API_KEY' },
      { name: 'splitSk', input: `key ${s.splitSk} end`, rawFragment: 'Ab9xK2mP7qR4tV8wZ1cN5jL3', expectRule: 'PROVIDER_API_KEY' },
      { name: 'ghpToken', input: `gh ${s.ghpToken}`, rawFragment: 'Ab9xK2mP7qR4tV8wZ1cN5jL3yF6k', expectRule: 'PROVIDER_API_KEY' },
      { name: 'ghPat', input: `pat ${s.ghPat}`, rawFragment: '11A2B3C4D5E6F7G8H9I0J1K2L3', expectRule: 'PROVIDER_API_KEY' },
      { name: 'googleKey', input: `g ${s.googleKey}`, rawFragment: 'SyAb9xK2mP7qR4tV8wZ1cN5jL3yF6kM9nP2', expectRule: 'PROVIDER_API_KEY' },
      { name: 'slackToken', input: `sl ${s.slackToken}`, rawFragment: '1234567890-Ab9xK2mP7qR4', expectRule: 'PROVIDER_API_KEY' },
      { name: 'awsKey', input: `aws ${s.awsKey}`, rawFragment: 'IOSFODNN7EXAMPLE', expectRule: 'PROVIDER_API_KEY' },
      { name: 'jwt', input: `jwt=${s.jwt}`, rawFragment: 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c', expectRule: 'JWT_TOKEN' },
      { name: 'bearerHeader', input: s.bearerHeader, rawFragment: 'tok_9xK2mP7qR4tV8wZ1cN5j', expectRule: 'HTTP_AUTHORIZATION' },
      { name: 'basicHeader', input: s.basicHeader, rawFragment: 'dXNlcjpwYXNz', expectRule: 'HTTP_AUTHORIZATION' },
      { name: 'credAssignBase64', input: s.credAssignBase64, rawFragment: 'Ab9x+K2m/P7qR4tV8wZ1cN==', expectRule: 'CREDENTIAL_ASSIGNMENT' },
      { name: 'standaloneHighEntropy', input: `val=${s.standaloneHighEntropy}`, rawFragment: s.standaloneHighEntropy, expectRule: 'HIGH_ENTROPY_TOKEN' },
    ];

    for (const c of cases) {
      const scan = scanSecrets(c.input);
      expect(scan.hasSecrets, c.name).toBe(true);
      expect(scan.byRule[c.expectRule as keyof typeof scan.byRule], c.name).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(scan), `${c.name} scan metadata must not expose secret`).not.toContain(c.rawFragment);

      const redacted = redactSecrets(c.input);
      expect(redacted.changed, c.name).toBe(true);
      expect(redacted.redactedText, c.name).not.toContain(c.rawFragment);
      expect(scanSecrets(redacted.redactedText).total, `${c.name} idempotent second scan`).toBe(0);
    }

    // Truncated PEM inside JSON preserves sibling field
    const jsonTruncRes = redactSecrets(s.jsonTruncatedPem);
    expect(jsonTruncRes.redactedText).toContain('"keep":"visible"');
    expect(JSON.parse(jsonTruncRes.redactedText)).toEqual({
      key: '[REDACTED:PEM_PRIVATE_KEY]',
      keep: 'visible',
    });

    // Combined URL with both embedded password + sensitive param + high-entropy param + benign param
    const urlRes = redactSecrets(s.urlWithCredsAndParam);
    expect(urlRes.byRule.URL_EMBEDDED_CREDENTIAL).toBe(1);
    expect(urlRes.byRule.URL_SENSITIVE_PARAM).toBe(2);
    expect(urlRes.redactedText).toContain('alice:[REDACTED:URL_EMBEDDED_CREDENTIAL]@db.example.com');
    expect(urlRes.redactedText).toContain('api_key=[REDACTED:URL_SENSITIVE_PARAM]');
    expect(urlRes.redactedText).toContain('opaque=[REDACTED:URL_SENSITIVE_PARAM]');
    expect(urlRes.redactedText).toContain('tab=readme');
    expect(scanSecrets(urlRes.redactedText).total).toBe(0);
  });

  it('produces zero false positives on D-01 repo paths, GitHub blob URLs, UUIDs, SHA digests, identifiers, and CJK prose', () => {
    const safeCorpus = [
      'src/domain/opportunity/L0_SQL_Cache_v2026_12_28',
      'docs/R4-01/OpcOrbit_v11_RC8_bf35166e_2026',
      'https://github.com/zanehu-ai/opcorbit-harness/blob/3dbeef04/docs/M0-SPEC',
      'https://docs.example.com/guide?tab=overview&page=2#section-alpha',
      'UUID: 550e8400-e29b-41d4-a716-446655440000',
      `SHA1: ${'a1b2c3d4e5'.repeat(4)}`,
      `SHA256: ${'0123456789abcdef'.repeat(4)}`,
      'Identifier: DefaultBotWorkspaceLoaderConfigV2 and UPPER_SNAKE_CONSTANT_2026',
      '中文架构说明：夜间记忆整理保留核心规则与代码块，零误杀合法仓库路径。',
    ].join('\n');

    expect(scanSecrets(safeCorpus).total).toBe(0);
    const res = redactSecrets(safeCorpus);
    expect(res.changed).toBe(false);
    expect(res.redactedText).toBe(safeCorpus);
  });

  it('scans large malformed PEM-like inputs in linear time without ReDoS', () => {
    const bigInput = `${'-'.repeat(5)}BEGIN PRIVATE${' '}KEY${'-'.repeat(5)}\n${'A'.repeat(60_000)}`;
    const t0 = Date.now();
    const res = redactSecrets(bigInput);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(res.redactedText).toBe('[REDACTED:PEM_PRIVATE_KEY]');
    expect(scanSecrets(res.redactedText).total).toBe(0);
  });
});

describe('MemoryTidyUpService (R1-G04, F-04, Atomic Archive & D-01)', () => {
  it('protects default scaffoldDefaultBotFleet rules without [CORE] or expires under maxEntries: 1 and accepts D-01 paths', () => {
    const root = createTempDir('opcorbit-tidy-default-');
    scaffoldDefaultBotFleet(root);

    const cosMemoryPath = path.join(root, 'cos', 'MEMORY.md');
    fs.appendFileSync(
      cosMemoryPath,
      [
        '- Check src/domain/opportunity/L0_SQL_Cache_v2026_12_28 before release.',
        '- Review docs/R4-01/OpcOrbit_v11_RC8_bf35166e_2026 and https://github.com/zanehu-ai/opcorbit-harness/blob/3dbeef04/docs/M0-SPEC',
      ].join('\n') + '\n',
      'utf8',
    );

    const svc = new MemoryTidyUpService(root);
    const now = new Date();
    const res = svc.tidyUpBotMemory('cos', { now, maxEntries: 1 });

    expect(res.diff.changed).toBe(false);
    expect(res.diff.totalEntriesBefore).toBe(4);
    expect(res.diff.totalEntriesAfter).toBe(4);
    expect(res.diff.overflowPrunedCount).toBe(0);
    expect(res.diff.coreProtectedCount).toBe(4);
    expect(res.diff.coreProtectedOverflowCount).toBe(3);
    expect(res.archive).toBeNull();
  });

  it('handles relative-clock UTC end-of-day expiry, invalid calendar dates fail-preserve, dedup, fenced blocks, indented sub-lines, and oldest-first non-core overflow pruning', () => {
    const root = createTempDir('opcorbit-tidy-rules-');
    scaffoldDefaultBotFleet(root);

    const baseNow = new Date();
    const todayStr = formatUtcDateOffset(baseNow, 0);
    const yesterdayStr = formatUtcDateOffset(baseNow, -1);
    const tomorrowStr = formatUtcDateOffset(baseNow, 1);
    const nextWeekStr = formatUtcDateOffset(baseNow, 7);
    const sameDayEndUtc = new Date(`${todayStr}T23:59:59.999Z`);
    const nextDayStartUtc = new Date(`${tomorrowStr}T00:00:00.000Z`);

    const memoryPath = path.join(root, 'engineer', 'MEMORY.md');
    const content = [
      '# MEMORY — Engineer',
      '',
      '- Default core rule without expiry tag.',
      `  - Indented detail stays attached to parent bullet.`,
      `- ${yesterdayStr} Keep migrations idempotent.`,
      `- ${todayStr} Keep migrations idempotent.`,
      `- [CORE] Pinned rule with past tag (expires: ${yesterdayStr})`,
      `- Expired temp note (expires: ${yesterdayStr})`,
      `- Same-day valid note (expires: ${todayStr})`,
      `- Older future temp note (expires: ${tomorrowStr})`,
      `- Newer future temp note (expires: ${nextWeekStr})`,
      '- Invalid calendar date must fail-preserve (expires: 2026-02-30)',
      '',
      '```markdown',
      `- not a real bullet (expires: ${yesterdayStr})`,
      `- not a real bullet (expires: ${yesterdayStr})`,
      '```',
      '',
    ].join('\n');
    fs.writeFileSync(memoryPath, content, 'utf8');

    const svc = new MemoryTidyUpService(root);

    // Dry-run at same-day 23:59:59.999Z keeps same-day expiry inclusive & writes nothing
    const dryRes = svc.tidyUpBotMemory('engineer', { now: sameDayEndUtc, dryRun: true });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.archive).toBeNull();
    expect(dryRes.diff.deduplicatedCount).toBe(1);
    expect(dryRes.diff.expiredRemovedCount).toBe(1);
    expect(dryRes.diff.preservedInvalidExpiryCount).toBe(1);
    expect(dryRes.tidiedContent).toContain(`- ${todayStr} Keep migrations idempotent.`);
    expect(dryRes.tidiedContent).not.toContain(`- ${yesterdayStr} Keep migrations idempotent.`);
    expect(dryRes.tidiedContent).toContain(`[CORE] Pinned rule with past tag`);
    expect(dryRes.tidiedContent).toContain(`Same-day valid note (expires: ${todayStr})`);
    expect(dryRes.tidiedContent).toContain('expires: 2026-02-30');
    expect(dryRes.tidiedContent).toContain('  - Indented detail stays attached to parent bullet.');
    // Fenced code block duplicate lines remain untouched
    expect(dryRes.tidiedContent.match(/- not a real bullet/g)).toHaveLength(2);
    expect(fs.existsSync(path.join(root, 'engineer', 'memory', 'archive'))).toBe(false);

    // Real run past midnight UTC prunes same-day note AND maxEntries=5 prunes oldest non-core future note while preserving all 4 core items
    const realRes = svc.tidyUpBotMemory('engineer', { now: nextDayStartUtc, maxEntries: 5 });
    expect(realRes.archive).not.toBeNull();
    expect(realRes.diff.expiredRemovedCount).toBe(2);
    expect(realRes.diff.overflowPrunedCount).toBe(1);
    expect(realRes.diff.coreProtectedCount).toBe(4);
    expect(realRes.tidiedContent).not.toContain(`Same-day valid note`);
    expect(realRes.tidiedContent).not.toContain(`Older future temp note`);
    expect(realRes.tidiedContent).toContain(`Newer future temp note (expires: ${nextWeekStr})`);
    expect(realRes.tidiedContent).toContain('expires: 2026-02-30');

    // Archive file exists and preserves exact pre-tidy bytes
    const archiveAbs = path.join(root, 'engineer', realRes.archive!.relativePath);
    expect(fs.readFileSync(archiveAbs, 'utf8')).toBe(content);
    expect(fs.readFileSync(memoryPath, 'utf8')).toBe(realRes.tidiedContent);
  });

  it('rejects invalid clock and invalid options deterministically', () => {
    const root = createTempDir('opcorbit-tidy-clock-');
    scaffoldDefaultBotFleet(root);
    const svc = new MemoryTidyUpService(root);

    expect(() => svc.tidyUpBotMemory('cos', { now: 'not-a-valid-date' })).toThrowError(MemoryTidyUpError);
    try {
      svc.tidyUpBotMemory('cos', { now: Number.NaN });
      expect.unreachable();
    } catch (err) {
      expect((err as MemoryTidyUpError).code).toBe('INVALID_CLOCK');
    }

    try {
      svc.tidyUpBotMemory('cos', { maxEntries: 0 });
      expect.unreachable();
    } catch (err) {
      expect((err as MemoryTidyUpError).code).toBe('INVALID_OPTIONS');
    }
  });

  it('fails closed before writing archive or temp files when MEMORY.md contains secrets', () => {
    const root = createTempDir('opcorbit-tidy-secret-');
    scaffoldDefaultBotFleet(root);
    const s = buildSyntheticSecrets();
    const memoryPath = path.join(root, 'intake', 'MEMORY.md');
    const tainted = `# MEMORY\n\n- Duplicate item\n- Duplicate item\n- Leaked ${s.openaiSk}\n`;
    fs.writeFileSync(memoryPath, tainted, 'utf8');

    const svc = new MemoryTidyUpService(root);
    try {
      svc.tidyUpBotMemory('intake', { now: new Date() });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(MemoryTidyUpError);
      expect((err as MemoryTidyUpError).code).toBe('SENSITIVE_CONTENT_DETECTED');
    }

    // 0 archive dir created, 0 temp files left, original file bytes untouched
    expect(fs.existsSync(path.join(root, 'intake', 'memory', 'archive'))).toBe(false);
    expect(fs.readdirSync(path.join(root, 'intake')).filter((f) => f.startsWith('.MEMORY.md.tmp.'))).toHaveLength(0);
    expect(fs.readFileSync(memoryPath, 'utf8')).toBe(tainted);
  });

  it('enforces ancestor symlink fence across botsRoot, botDir, memory/archive, MEMORY.md, and path traversal', () => {
    const root = createTempDir('opcorbit-tidy-symlink-');
    const outside = createTempDir('opcorbit-tidy-outside-');
    scaffoldDefaultBotFleet(root);

    // Symlink memory/archive -> outside
    fs.symlinkSync(outside, path.join(root, 'cos', 'memory', 'archive'));
    const svc = new MemoryTidyUpService(root);
    expect(() => svc.tidyUpBotMemory('cos', { now: new Date() })).toThrowError(MemoryTidyUpError);
    expect(fs.readdirSync(outside)).toHaveLength(0);

    // Symlink botDir -> outside
    const outsideBot = path.join(outside, 'ext-bot');
    fs.mkdirSync(outsideBot, { recursive: true });
    fs.writeFileSync(path.join(outsideBot, 'MEMORY.md'), '# Ext\n- A\n- A\n', 'utf8');
    fs.symlinkSync(outsideBot, path.join(root, 'linked-bot'));
    expect(() => svc.tidyUpBotMemory('linked-bot', { now: new Date() })).toThrowError(MemoryTidyUpError);

    // Symlink MEMORY.md -> outside file
    const outsideFile = path.join(outside, 'outside.md');
    fs.writeFileSync(outsideFile, '# Outside\n', 'utf8');
    fs.unlinkSync(path.join(root, 'release', 'MEMORY.md'));
    fs.symlinkSync(outsideFile, path.join(root, 'release', 'MEMORY.md'));
    expect(() => svc.tidyUpBotMemory('release', { now: new Date() })).toThrowError(MemoryTidyUpError);

    // Symlink botsRootDir itself
    const rootLink = path.join(outside, 'root-link');
    fs.symlinkSync(root, rootLink);
    expect(() => new MemoryTidyUpService(rootLink).tidyUpBotMemory('engineer', { now: new Date() })).toThrowError(
      MemoryTidyUpError,
    );

    // Path traversal attempts
    for (const bad of ['../outside', '/etc', 'engineer\0bad', '']) {
      expect(() => svc.tidyUpBotMemory(bad, { now: new Date() })).toThrowError(MemoryTidyUpError);
    }
  });

  it('creates unique wx archives across runs and preserves original MEMORY.md bytes with zero leftover temp files on simulated EIO crash before rename', () => {
    const root = createTempDir('opcorbit-tidy-crash-');
    scaffoldDefaultBotFleet(root);
    const memoryPath = path.join(root, 'researcher', 'MEMORY.md');
    const initial = '# MEMORY\n\n- Duplicate line\n- Duplicate line\n';
    fs.writeFileSync(memoryPath, initial, 'utf8');

    const svc = new MemoryTidyUpService(root);
    const now = new Date();

    // Simulated EIO crash right before atomic rename
    expect(() =>
      svc.tidyUpBotMemory('researcher', {
        now,
        beforeRenameHook: (tmpPath) => {
          expect(fs.existsSync(tmpPath)).toBe(true);
          const err = Object.assign(new Error('Simulated disk EIO before rename'), { code: 'EIO' });
          throw err;
        },
      }),
    ).toThrow(/EIO/);

    // Original MEMORY.md bytes are 100% intact and temp file cleaned up
    expect(fs.readFileSync(memoryPath, 'utf8')).toBe(initial);
    expect(fs.readdirSync(path.join(root, 'researcher')).filter((f) => f.startsWith('.MEMORY.md.tmp.'))).toHaveLength(0);

    // Subsequent clean run succeeds and creates a second distinct wx archive without overwriting the first
    const ok = svc.tidyUpBotMemory('researcher', { now });
    expect(ok.diff.changed).toBe(true);
    expect(ok.archive).not.toBeNull();
    const archives = fs.readdirSync(path.join(root, 'researcher', 'memory', 'archive'));
    expect(archives.length).toBeGreaterThanOrEqual(2);
    expect(fs.readFileSync(memoryPath, 'utf8')).toBe('# MEMORY\n\n- Duplicate line\n');
  });
});
