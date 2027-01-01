import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('closes R1 redactor regressions: U+0130 PEM offset, escaped/mixed quotes, AWS_SECRET_ACCESS_KEY, URL empty-user/@-in-pass/single-token, percent-encoded query keys, bare key exemptions, trailing-dot entropy, and public PEM exemption', () => {
    const s = buildSyntheticSecrets();

    // Neon F-01 (P0): U+0130 ('İstanbul') expands UTF-16 length under toLowerCase(); must still detect full & truncated PEM
    const turkishPrefix = 'Note from \u0130stanbul ops center:\n';
    const fullAfterI = redactSecrets(`${turkishPrefix}${s.rsaPem}\ndone`);
    expect(fullAfterI.byRule.PEM_PRIVATE_KEY).toBe(1);
    expect(fullAfterI.redactedText).toContain('[REDACTED:PEM_PRIVATE_KEY]');
    expect(fullAfterI.redactedText).not.toContain('MIIEpAIBAAKCAQEA');
    expect(scanSecrets(fullAfterI.redactedText).total).toBe(0);

    const truncAfterI = redactSecrets(`${turkishPrefix}${s.rawTruncatedPem}`);
    expect(truncAfterI.byRule.PEM_PRIVATE_KEY).toBe(1);
    expect(truncAfterI.redactedText).not.toContain('still-secret-tail');
    expect(scanSecrets(truncAfterI.redactedText).total).toBe(0);

    // Neon F-02 + Bugbot #5: JSON escaped quotes (long & short prefix) remain valid JSON with zero suffix leak; mixed quotes caught
    const jsonEscLong = `{"password": "${['12345678', '\\"', 'my-corp-db-password'].join('')}"}`;
    const resEscLong = redactSecrets(jsonEscLong);
    expect(resEscLong.redactedText).not.toContain('my-corp-db-password');
    expect(JSON.parse(resEscLong.redactedText)).toEqual({ password: '[REDACTED:CREDENTIAL_ASSIGNMENT]' });
    expect(scanSecrets(resEscLong.redactedText).total).toBe(0);

    const jsonEscShort = `{"password": "${['ab', '\\"', 'my-corp-db-password'].join('')}"}`;
    const resEscShort = redactSecrets(jsonEscShort);
    expect(resEscShort.redactedText).not.toContain('my-corp-db-password');
    expect(JSON.parse(resEscShort.redactedText)).toEqual({ password: '[REDACTED:CREDENTIAL_ASSIGNMENT]' });

    const mixedDq = `password = "${["my'sec", "ret'value"].join('')}"`;
    const mixedSq = `password = '${['my"sec', 'ret"value'].join('')}'`;
    const unquotedAmp = `password=${['mySecret', '&', 'Pass#2026'].join('')}`;
    for (const sample of [mixedDq, mixedSq, unquotedAmp]) {
      const r = redactSecrets(sample);
      expect(r.byRule.CREDENTIAL_ASSIGNMENT).toBe(1);
      expect(r.redactedText).toContain('[REDACTED:CREDENTIAL_ASSIGNMENT]');
      expect(scanSecrets(r.redactedText).total).toBe(0);
    }

    // Grok G-R1-01: AWS_SECRET_ACCESS_KEY with '/' and '+' + benign bare token/secret doc values
    const awsSecretVal = ['wJalrXUtnFEMI', '/', 'K7MDENG', '/', 'bPxRfiCY', '+', 'EXAMPLEKEY'].join('');
    const awsAssign = redactSecrets(`${['AWS', '_SECRET_ACCESS_KEY'].join('')}=${awsSecretVal}`);
    expect(awsAssign.byRule.CREDENTIAL_ASSIGNMENT).toBe(1);
    expect(awsAssign.redactedText).not.toContain('K7MDENG');
    expect(scanSecrets(awsAssign.redactedText).total).toBe(0);

    expect(scanSecrets('token: placeholder\nsecret: disabled\ntoken = undefined\nsecret = optional').total).toBe(0);

    // Neon F-03 + Bugbot #6/#7 + Grok G-R1-05: empty user, '@' inside password, single-token userinfo & 0-FP non-creds
    const redisEmptyUser = `redis://:${['supersecret', 'pass'].join('')}@redis.internal:6379/0`;
    const httpsEmptyUser = `https://:${['mySecret', 'Pass99'].join('')}@api.example.com/v1`;
    const atInPass = `https://alice:${['p@ssW0rd', 'Value'].join('')}@db.example.com/v1`;
    const singleTokUrl = `https://${['secretToken', '123456'].join('')}@github.com/org/repo.git`;

    const rRedis = redactSecrets(redisEmptyUser);
    expect(rRedis.redactedText).toBe('redis://:[REDACTED:URL_EMBEDDED_CREDENTIAL]@redis.internal:6379/0');
    expect(scanSecrets(rRedis.redactedText).total).toBe(0);

    const rHttpsEmpty = redactSecrets(httpsEmptyUser);
    expect(rHttpsEmpty.redactedText).toBe('https://:[REDACTED:URL_EMBEDDED_CREDENTIAL]@api.example.com/v1');
    expect(scanSecrets(rHttpsEmpty.redactedText).total).toBe(0);

    const rAtPass = redactSecrets(atInPass);
    expect(rAtPass.redactedText).toBe('https://alice:[REDACTED:URL_EMBEDDED_CREDENTIAL]@db.example.com/v1');
    expect(rAtPass.redactedText).not.toContain('ssW0rdValue');
    expect(scanSecrets(rAtPass.redactedText).total).toBe(0);

    const rSingleTok = redactSecrets(singleTokUrl);
    expect(rSingleTok.redactedText).toBe('https://[REDACTED:URL_EMBEDDED_CREDENTIAL]@github.com/org/repo.git');
    expect(scanSecrets(rSingleTok.redactedText).total).toBe(0);

    const nonCredUrls = [
      'https://host:8080/foo@bar',
      'file:///a:b@c',
      'mailto:alice@example.com',
      'https://git@github.com/org/repo',
      'https://developer@example.com/repo',
      'https://example.com,alice@example.com',
    ].join('\n');
    expect(scanSecrets(nonCredUrls).total).toBe(0);

    // Grok G-R1-02 + Bugbot #4: percent-encoded query keys caught, benign ?key=overview 0 FP
    const pctUrl = `https://api.example.com/v1?api%5Fkey=${['short', 'sek'].join('')}&%74oken=${['abc', '12345'].join('')}&key=overview`;
    const rPct = redactSecrets(pctUrl);
    expect(rPct.byRule.URL_SENSITIVE_PARAM).toBe(2);
    expect(rPct.redactedText).toContain('api%5Fkey=[REDACTED:URL_SENSITIVE_PARAM]');
    expect(rPct.redactedText).toContain('%74oken=[REDACTED:URL_SENSITIVE_PARAM]');
    expect(rPct.redactedText).toContain('&key=overview');
    expect(scanSecrets(rPct.redactedText).total).toBe(0);
    expect(scanSecrets('https://docs.example.com/guide?key=overview&tab=docs').total).toBe(0);

    // Neon F-08 + Grok G-R1-07: sentence-ending bare high-entropy token caught; PUBLIC KEY & CERTIFICATE 0 FP
    const sentenceEnd = `- Use backup key ${s.standaloneHighEntropy}.`;
    const rEnd = redactSecrets(sentenceEnd);
    expect(rEnd.byRule.HIGH_ENTROPY_TOKEN).toBe(1);
    expect(rEnd.redactedText).toBe('- Use backup key [REDACTED:HIGH_ENTROPY_TOKEN].');
    expect(scanSecrets(rEnd.redactedText).total).toBe(0);

    const pubPem = [
      `${'-'.repeat(5)}BEGIN PUBLIC KEY${'-'.repeat(5)}`,
      'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA9xK2mP7qR4tV8wZ1cN5j',
      `${'-'.repeat(5)}END PUBLIC KEY${'-'.repeat(5)}`,
      `${'-'.repeat(5)}BEGIN CERTIFICATE${'-'.repeat(5)}`,
      'MIIDXTCCAkWgAwIBAgIJALa8xK2mP7qR4tV8wZ1cN5jL3yF6bH0dS8uQ9wE2rT5y',
      `${'-'.repeat(5)}END CERTIFICATE${'-'.repeat(5)}`,
    ].join('\n');
    expect(scanSecrets(pubPem).total).toBe(0);
  });

  it('closes R2 redactor regressions: underscore-prefixed env keys caught while CJK/English policy prose, TS code refs, and benign ?key= slugs stay 0-FP', () => {
    // Underscore-prefixed strong credential keys (Bugbot #5)
    const ghEnv = `${['GITHUB', '_TOKEN'].join('')}=${['short', 'secret'].join('')}`;
    const appSec = `${['APP', '_SECRET'].join('')}=${['mySecret', 'Pass'].join('')}`;
    const botTok = `${['BOT', '_AUTH_TOKEN'].join('')}=${['tokVal', '9988'].join('')}`;
    const bareTok = `token=${['SuperSecret', '99xx'].join('')}`;
    const bareSec = `secret=${['myPass', '1234'].join('')}`;
    for (const sample of [ghEnv, appSec, botTok, bareTok, bareSec]) {
      const r = redactSecrets(sample);
      expect(r.byRule.CREDENTIAL_ASSIGNMENT, sample).toBe(1);
      expect(r.redactedText, sample).toContain('[REDACTED:CREDENTIAL_ASSIGNMENT]');
      expect(scanSecrets(r.redactedText).total, sample).toBe(0);
    }

    // Neon R2-NEW-01 + Grok G-R2-01: CJK memory rules, English policy values & TypeScript code snippets -> 0 FP
    const safeProseAndTs = [
      '- 规范 secret: 严禁明文写入记忆文件',
      '- 预算控制 token: 单次上限不超过四万字',
      '- 密钥规范 api_key: 仅允许从环境变量注入',
      '- Policy token: production',
      '- Policy secret: rotation',
      '- Policy token: rotation-required',
      '- Policy secret: encrypted-at-rest',
      'const token = getAccessToken();',
      'const secret = process.env.APP_SECRET;',
      'const api_key = process.env.OPENAI_API_KEY;',
      'const password = getDbPassword();',
      'interface Auth { token: SessionToken; }',
    ].join('\n');
    expect(scanSecrets(safeProseAndTs).total).toBe(0);

    // Grok Bugbot #4: benign ?key= slugs stay 0-FP while high-entropy / prefixed ?key= is redacted
    const safeBareKeyUrls = [
      'https://docs.example.com/guide?key=overview',
      'https://docs.example.com/guide?key=getting-started',
      'https://docs.example.com/guide?key=page-overview',
      'https://docs.example.com/guide?key=section-alpha',
      'https://docs.example.com/guide?key=overview2026',
    ].join('\n');
    expect(scanSecrets(safeBareKeyUrls).total).toBe(0);

    const highEntropyKeyUrl = `https://api.example.com/v1?key=${['Ab9xK2mP7qR4tV8wZ1cN5jL3yF6'].join('')}`;
    const rHighKey = redactSecrets(highEntropyKeyUrl);
    expect(rHighKey.byRule.URL_SENSITIVE_PARAM).toBe(1);
    expect(rHighKey.redactedText).toBe('https://api.example.com/v1?key=[REDACTED:URL_SENSITIVE_PARAM]');
    expect(scanSecrets(rHighKey.redactedText).total).toBe(0);
  });

  it('closes item:174 edge #1: catches unquoted credentials adjacent to CJK punctuation/hanzi and mixed CJK+ASCII credentials while keeping Chinese docs 0-FP', () => {
    const dbPass = ['MyDbPass', '2026'].join('');
    const prodKey = ['myProdKey', '1234'].join('');
    const prodSec = ['ProdSecret', '9876'].join('');
    const cjkCredCases: Array<[string, string, string, string?]> = [
      ['unquoted password + CJK comma', `password=${dbPass}，请轮换`, dbPass, 'password=[REDACTED:CREDENTIAL_ASSIGNMENT]，请轮换'],
      ['unquoted api_key + CJK period', `api_key=${prodKey}。请尽快轮换`, prodKey, 'api_key=[REDACTED:CREDENTIAL_ASSIGNMENT]。请尽快轮换'],
      ['unquoted bare secret + hanzi', `secret=${prodSec}请轮换`, prodSec],
      ['unquoted password + leading hanzi', `password=测试${dbPass}`, dbPass],
      ['quoted password mixing ASCII & CJK', `password="${dbPass}中文"`, dbPass],
      ['quoted bare secret mixing ASCII & CJK', `secret="${prodSec}中文"`, prodSec],
      ['quoted api_key mixing ASCII & CJK punct', `api_key="${prodKey}。请轮换"`, prodKey],
      ['unquoted password + full-width parens', `password=${dbPass}（临时）`, dbPass, 'password=[REDACTED:CREDENTIAL_ASSIGNMENT]（临时）'],
    ];

    for (const [name, input, rawFragment, expectedText] of cjkCredCases) {
      const scan = scanSecrets(input);
      expect(scan.hasSecrets, name).toBe(true);
      expect(scan.byRule.CREDENTIAL_ASSIGNMENT, name).toBe(1);
      const res = redactSecrets(input);
      expect(res.changed, name).toBe(true);
      expect(res.redactedText, name).not.toContain(rawFragment);
      expect(res.redactedText, name).toContain('[REDACTED:CREDENTIAL_ASSIGNMENT]');
      if (expectedText !== undefined) expect(res.redactedText, name).toBe(expectedText);
      expect(scanSecrets(res.redactedText).total, `${name} idempotent`).toBe(0);
    }

    const safeChineseDocs = [
      'password: 你的密码',
      'token: 请填写环境变量',
      'api_key: 请填写你的密钥',
      'api_key: 请配置OPENAI_API_KEY',
      'token: 请配置process.env.API_TOKEN',
      'password: 长度至少12位',
      'token: 仅支持OAuth2协议',
      '- 规范 secret: 严禁明文写入记忆文件',
      '- 预算控制 token: 单次上限不超过四万字',
    ].join('\n');
    expect(scanSecrets(safeChineseDocs).total).toBe(0);
    expect(redactSecrets(safeChineseDocs).redactedText).toBe(safeChineseDocs);
  });

  it.each([
    ['backtick', '`password=', ['mySecret', 'AlphaPass'].join(''), '请保管`'],
    ['bold', '**token=', ['abcdef', 'GhijkLmnop'].join(''), '请勿外泄**'],
    ['italic', '*api_key=', ['alphabetic', 'examplekey'].join(''), '请保管*'],
    ['Chinese full stop', 'secret=', ['superSecret', 'Value'].join(''), '中文说明。'],
    ['English full stop', 'secret=', ['superSecret', 'Value'].join(''), '中文说明.'],
    ['full-width parentheses', 'token=', ['myToken', 'AlphaValue'].join(''), '请保管（临时）'],
    ['ASCII parentheses', '(password=', ['mySecret', 'AlphaPass'].join(''), '请保管(临时))'],
    ['newline', 'secret=', ['mySecret', 'AlphaValue'].join(''), '请保管\n下一行'],
    ['digits and underscores', '**TOKEN=', ['Mixed_2026', '_Sample'].join(''), '请保管**'],
    ['nested Markdown', `${'背景说明。\n'.repeat(800)}> **\`password=`, ['mySecret', 'AlphaPass'].join(''), '请保管`**.'],
    ['R1-F1 backtick hyphenated password', '`password=', ['my-super-', 'secret-key'].join(''), '请轮换`'],
    ['R1-F1 period hyphenated password', 'password=', ['my-super-', 'secret-key'].join(''), '请轮换.'],
    ['R1-F1 bold hyphenated password', '**password=', ['my-super-', 'secret-key'].join(''), '请轮换**'],
    ['R1-F1 italic snake api_key', '*api_key=', ['my_secret_', 'api_key'].join(''), '请保管*'],
    ['R1-F1 period GITHUB_TOKEN', `${['GITHUB', '_TOKEN'].join('')}=`, ['my-super-', 'secret-key'].join(''), '请轮换.'],
    ['R1-F1 bold alpha+1digit password', '**password=', ['correct', 'horse1'].join(''), '请保管**'],
    ['R1-F1 bold alpha+symbol password', '**password=', ['super', 'secret!'].join(''), '请保管**'],
    ['R1-F1 bold all-digit password', '**password=', ['12345', '67890'].join(''), '请保管**'],
    ['R1-F1 bold short alpha+digit password', '**password=', ['pass', '1234'].join(''), '请保管**'],
    ['R1-F1 bold bare token alpha+1digit', '**token=', ['mysecret', '1'].join(''), '请保管**'],
    ['R1-F1 bold bare token alpha+digits', '**token=', ['pass', '1234'].join(''), '请保管**'],
    ['R1-F1 bold bare secret high-entropy symbols', '**secret=', ['my!secret@', 'key#val$'].join(''), '请保管**'],
    ['R1-F3 full-width alpha bare secret', 'secret=', ['mySecret', 'Ａｌｐｈａ'].join(''), '请保管'],
    ['R1-F3 full-width alpha bare secret + period', 'secret=', ['mySecret', 'Ａｌｐｈａ'].join(''), '请保管.'],
    ['R2-N1 dotted password + Hanzi', 'password=', ['CorrectHorse.', 'BatteryStaple'].join(''), '请轮换'],
    ['R2-N1 multi-dot password + Hanzi', 'password=', ['live.api.', 'CorrectHorseBattery'].join(''), '请保管'],
    ['R2-N3 uppercase snake SK_LIVE password', 'password=', ['SK_', 'LIVE_', 'ABCDEFGHIJKLMNOP'].join(''), '请轮换'],
    ['R2-N3 uppercase snake real secret password', 'password=', ['MY_REAL_', 'SECRET_KEY'].join(''), '请保管'],
    ['R2-N3 uppercase snake api_key symmetry (period)', 'api_key=', ['OPENAI_', 'API_KEY'].join(''), '请配置。'],
    ['R2-N3 uppercase snake api_key symmetry (backtick)', '`api_key=', ['OPENAI_', 'API_KEY'].join(''), '请配置`'],
    ['R2-N4 https URL-shaped password', 'password=', ['https://vault.internal/', 's3cr3t'].join(''), '请轮换'],
    ['R2-N4 https URL-shaped api_key + full stop', 'api_key=', ['https://vault.internal/', 's3cr3tValue'].join(''), '请配置。'],
    ['R2-N4 http IP URL-shaped password', 'password=', ['http://10.0.0.8/', 'adminPass99'].join(''), '请轮换'],
    ['R3-N1 os.getenv dotted password + Hanzi', 'password=', ['os.getenv.', 'Pass2026'].join(''), '请轮换'],
    ['Option A Fail-Closed api_key=config.apiKey symmetry', 'api_key=', 'config.apiKey', '请配置。'],
    ['Bugbot open model-prefix claude password', 'password=', ['claude-', 'SuperSecret99'].join(''), '请保管'],
    ['Bugbot open model-prefix gemini password', 'password=', ['gemini-', 'MySecret2026'].join(''), '请轮换'],
    ['Bugbot open model-prefix gpt-4 password', 'password=', ['gpt-4', 'MySecret99'].join(''), '请保管'],
  ])('preserves the Hanzi suffix and delimiters after a credential (%s)', (_label, prefix, credential, suffix) => {
    const input = `${prefix}${credential}${suffix}`;
    const result = redactSecrets(input);
    expect(result.redactedText).toBe(`${prefix}[REDACTED:CREDENTIAL_ASSIGNMENT]${suffix}`);
    expect(result.matches).toEqual([
      {
        ruleId: 'CREDENTIAL_ASSIGNMENT',
        count: 1,
        positions: [{ start: prefix.length, end: prefix.length + credential.length }],
      },
    ]);
    expect(scanSecrets(result.redactedText).total).toBe(0);
  });

  it.each([
    '`password=请填写密码`',
    '**token=示例值**',
    '*secret=仅用于演示请参考说明*',
    'password=placeholder请替换.',
    '**password=OAuth2.0协议说明**',
    '`api_key=process.env.APP_KEY请配置`',
    'token=production环境说明。',
    'password=（see README）',
    'token: "See the guide for rotation policy"',
    '`token=config.v2.token请配置`',
    'token=config.v2.token请配置.',
    'token=process.env.APP_KEY请配置.',
    'token=Rotation-Required请参考.',
    '**secret=Encrypted-At-Rest请参考**',
    '**token=Read_Only_Mode请参考**',
    'password=OAuth2.0协议说明。',
    'password=AES-256-GCM加密说明。',
    'password=TLS1.3协议说明。',
    'password=docs/R4-01说明。',
    'api_key=process.env.APP_KEY请配置。',
    'const token = auth.oauth2Token;',
    'token: RFC-7519规范',
  ])('preserves benign credential documentation (%s)', (input) => {
    expect(scanSecrets(input).total).toBe(0);
    expect(redactSecrets(input).redactedText).toBe(input);
  });

  it('rejects a 50,000-character Hanzi boundary near miss within 250 ms', () => {
    const prefix = 'token=placeholder';
    const hanzi = '文'.repeat(24_000);
    const input = `${prefix}${hanzi}${'*'.repeat(50_000 - prefix.length - hanzi.length - 1)}尾`;
    expect(input).toHaveLength(50_000);
    redactSecrets(`${prefix}文**尾`);

    const start = performance.now();
    const result = redactSecrets(input);
    const elapsedMs = performance.now() - start;
    console.info(`50k Hanzi boundary ReDoS: ${elapsedMs.toFixed(3)} ms`);

    expect(elapsedMs).toBeLessThan(250);
    expect(result.changed).toBe(false);
    expect(result.totalRedactions).toBe(0);
  });

  it('closes item:174 edge #2: catches strong credentials immediately followed by parenthetical annotations while keeping parenthetical placeholders and function calls 0-FP', () => {
    const dbPass = ['MyDbPass', '2026'].join('');
    const prodKey = ['myProdKey', '1234'].join('');
    const ghpShort = ['ghp', '_', 'abc1234567890'].join('');
    const symPass = ['SuperSecret', '!99'].join('');
    const alphaKey = ['mySuper', 'SecretKey'].join('');
    const parenCredCases: Array<[string, string, string, string]> = [
      ['api_key + expiry paren', `api_key=${prodKey}(expires: 2027-01-01)`, prodKey, 'api_key=[REDACTED:CREDENTIAL_ASSIGNMENT](expires: 2027-01-01)'],
      ['password + prod paren', `password=${dbPass}(prod)`, dbPass, 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](prod)'],
      ['token ghp prefix + temp paren', `token=${ghpShort}(temp)`, ghpShort, 'token=[REDACTED:CREDENTIAL_ASSIGNMENT](temp)'],
      ['password with symbols + temp paren', `password=${symPass}(temp)`, symPass, 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](temp)'],
      ['pure-alpha api_key + colon paren', `api_key=${alphaKey}(expires: 2027-01-01)`, alphaKey, 'api_key=[REDACTED:CREDENTIAL_ASSIGNMENT](expires: 2027-01-01)'],
      ['password + Chinese paren', `password=${dbPass}(临时)`, dbPass, 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](临时)'],
    ];

    for (const [name, input, rawFragment, expectedText] of parenCredCases) {
      const scan = scanSecrets(input);
      expect(scan.hasSecrets, name).toBe(true);
      expect(scan.byRule.CREDENTIAL_ASSIGNMENT, name).toBe(1);
      const res = redactSecrets(input);
      expect(res.changed, name).toBe(true);
      expect(res.redactedText, name).not.toContain(rawFragment);
      expect(res.redactedText, name).toBe(expectedText);
      expect(scanSecrets(res.redactedText).total, `${name} idempotent`).toBe(0);
    }

    const safeParenAndCalls = [
      'password: (unset)',
      'api_key: (optional)',
      'token: (see README)',
      'password=(placeholder)',
      'password="(unset)"',
      'api_key="(optional)"',
      'token="(see README)"',
      'password="(placeholder)"',
      'const password = getDbPassword();',
      'const token = getAccessToken();',
      "const api_key = config.getApiKey('openai');",
      "const secret = vault.fetchSecret({ env: 'prod' });",
    ].join('\n');
    expect(scanSecrets(safeParenAndCalls).total).toBe(0);
    expect(redactSecrets(safeParenAndCalls).redactedText).toBe(safeParenAndCalls);
  });

  it('closes R1 F-01/F-02/F-03: full-width alnum, CJK brackets, hanzi boundaries, tech-doc/code-call 0-FP, paren annotations, strict see-placeholder & 50k ReDoS linear bound', () => {
    const dbPass = ['MyDbPass', '2026'].join('');
    const prodKey = ['myProdKey', '1234'].join('');
    const prodSec = ['ProdSecret', '9876'].join('');
    const skMixed = `${['sk', '_live_'].join('')}abc12345.def67890`;
    const ghpMixed = `${['ghp', '_'].join('')}short12345.extra`;

    // F-01 + F-02 + F-03 positive cases (MUST detect & redact with 0 residue + idempotent rescan)
    const mustRedact: Array<[string, string, string[], string?]> = [
      // F-01: full-width digits/letters
      ['fw digits bare', 'password=MyDbPass２０２６', ['MyDbPass', '２０２６'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT]'],
      ['fw digits + CJK comma', 'password=MyDbPass２０２６，请轮换', ['MyDbPass', '２０２６'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT]，请轮换'],
      ['fw digits + paren', 'api_key=myProdKey１２３４(prod)', ['myProdKey', '１２３４'], 'api_key=[REDACTED:CREDENTIAL_ASSIGNMENT](prod)'],
      ['fw letters + digits', 'password=ＭｙＤｂＰａｓｓ2026，请轮换', ['ＭｙＤｂＰａｓｓ', '2026'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT]，请轮换'],
      // F-01: CJK bracket wrapped
      ['CJK lenticular bracket', `password=【${dbPass}】`, [dbPass], 'password=【[REDACTED:CREDENTIAL_ASSIGNMENT]】'],
      ['CJK corner bracket', `api_key=「${prodKey}」`, [prodKey], 'api_key=「[REDACTED:CREDENTIAL_ASSIGNMENT]」'],
      ['CJK full-width paren', `password=（${dbPass}）`, [dbPass], 'password=（[REDACTED:CREDENTIAL_ASSIGNMENT]）'],
      ['CJK angle bracket', `password=《${dbPass}》`, [dbPass], 'password=《[REDACTED:CREDENTIAL_ASSIGNMENT]》'],
      // F-01: ASCII leading glued to hanzi (preserve trailing Chinese)
      ['ASCII alpha glued to hanzi', 'password=CorrectHorseBattery请妥善保管', ['CorrectHorseBattery'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT]请妥善保管'],
      ['ASCII hyphen glued to hanzi', 'password=my-super-secret-key请轮换', ['my-super-secret-key'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT]请轮换'],
      ['ASCII dotted glued to hanzi', 'password=Pass2026.Secret99请轮换', ['Pass2026.Secret99'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT]请轮换'],
      ['bare secret glued to hanzi keeps Chinese', `secret=${prodSec}请轮换`, [prodSec], 'secret=[REDACTED:CREDENTIAL_ASSIGNMENT]请轮换'],
      // F-02: mixed CJK quoted strong credentials
      ['quoted sk_live dotted + CJK', `token="${skMixed}中文"`, ['abc12345.def67890']],
      ['quoted ghp dotted + CJK', `token="${ghpMixed}中文"`, ['short12345.extra']],
      ['quoted dotted cred + CJK', 'password="Pass2026.Secret99中文"', ['Pass2026.Secret99']],
      ['quoted semicolon cred + CJK', 'password="Ab12;Cd34中文"', ['Ab12;Cd34']],
      ['quoted paren cred + CJK', 'password="MyPass1(2026)临时"', ['MyPass1(2026)']],
      ['quoted camelCase cred + CJK', 'password="mySuperSecretKey中文"', ['mySuperSecretKey']],
      ['quoted api_key camelCase + CJK punct', 'api_key="mySuperSecretKey。请轮换"', ['mySuperSecretKey']],
      // F-03: pure-alpha strong credentials + paren annotations & see-bypass
      ['pure-alpha + (prod)', 'password=mySuperSecretKey(prod)', ['mySuperSecretKey'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](prod)'],
      ['pure-alpha + (temp)', 'api_key=mySuperSecretKey(temp)', ['mySuperSecretKey'], 'api_key=[REDACTED:CREDENTIAL_ASSIGNMENT](temp)'],
      ['pure-alpha + (staging)', 'password=mySuperSecretKey(staging)', ['mySuperSecretKey'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](staging)'],
      ['bare secret pure-alpha + (old)', 'secret=mySuperSecretKey(old)', ['mySuperSecretKey'], 'secret=[REDACTED:CREDENTIAL_ASSIGNMENT](old)'],
      ['pure-alpha + (expires date)', 'api_key=mySuperSecretKey(expires 2027-01-01)', ['mySuperSecretKey'], 'api_key=[REDACTED:CREDENTIAL_ASSIGNMENT](expires 2027-01-01)'],
      ['pure-alpha + (do not share)', 'password=mySuperSecretKey(do not share)', ['mySuperSecretKey'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](do not share)'],
      ['pure-alpha + (expires quoted)', 'api_key=mySuperSecretKey(expires: "2027-01-01")', ['mySuperSecretKey'], 'api_key=[REDACTED:CREDENTIAL_ASSIGNMENT](expires: "2027-01-01")'],
      ['quoted see + secret must not bypass', `password="(see ${dbPass})"`, [dbPass]],
    ];

    for (const [name, input, fragments, expectedText] of mustRedact) {
      const scan = scanSecrets(input);
      expect(scan.hasSecrets, name).toBe(true);
      const res = redactSecrets(input);
      expect(res.changed, name).toBe(true);
      for (const frag of fragments) {
        expect(res.redactedText, `${name} leaked ${frag}`).not.toContain(frag);
      }
      if (expectedText !== undefined) expect(res.redactedText, name).toBe(expectedText);
      expect(scanSecrets(res.redactedText).total, `${name} idempotent`).toBe(0);
    }

    // F-01 + F-02 + F-03 negative cases (MUST stay 0-FP)
    const safeR1Corpus = [
      // F-01 CJK bracket placeholders
      'password=（unset）',
      'password=（可选）',
      'api_key=（optional）',
      'token=（placeholder）',
      'password=（see README）',
      // F-02 English quoted docs with spaces
      'token: "Supports OAuth2.0 protocol"',
      'secret: "See docs/R4-01 for rotation policy"',
      'secret: "Encrypted with AES-256-GCM at rest"',
      'token: "Max context for gpt-4o-mini is 128k"',
      // F-02 Chinese technical docs
      'token: 仅支持OAuth2.0协议',
      'password: 必须使用AES-256-GCM加密',
      'password: 采用argon2id哈希存储',
      'api_key: 仅限gpt-4o-mini模型使用',
      'token: 参见docs/R4-01文档',
      'api_key: 存放于/etc/opcorbit/keys.env',
      'password: 符合ISO27001合规要求',
      'token: 关联item:174修复单',
      'token: 使用HMAC-SHA256签名',
      'password: 支持Windows10系统',
      // F-03 Code function calls (digit identifiers, syntax args, CJK args/comments)
      'const token = getOAuth2Token();',
      'const api_key = getApiKeyV2();',
      'const password = getPass2();',
      'const password = db2.getPassword();',
      'const access_token = auth.getOAuth2Token();',
      'const api_key = client.v2.getKey("openai");',
      'const password = pbkdf2Sync(raw, salt);',
      'const password = argon2Hash(raw);',
      'const secret_key = sha256Hash(input);',
      'const api_key = getApiKey(isProd ? prodName : devName);',
      'const password = getDbPassword(buf[0:16]);',
      'const api_key = loadApiKey(Env::Prod);',
      'const password = getDbPassword(/* 生产库 */);',
      'const api_key = fetchApiKey(`https://vault.internal/key`);',
      'const password = getDbPassword(用户);',
      'const api_key = config.getApiKey(生产);',
      'password = loadSecret(env: prod)',
      'const password = customHelper(foo, bar);',
    ];
    for (const line of safeR1Corpus) {
      expect(scanSecrets(line).total, `FP on: ${line}`).toBe(0);
      expect(redactSecrets(line).redactedText, `mutated: ${line}`).toBe(line);
    }

    // 50k ReDoS linear-time bound check
    const bigCredInput = `password=${'a'.repeat(25_000)}(${'x'.repeat(25_000)}\nsecret=测试${'a'.repeat(50_000)}`;
    const t0 = Date.now();
    redactSecrets(bigCredInput);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('closes R2-1..R2-4: tight TECH_PATH/TECH_REF, full unquoted CJK-embedded credentials, apostrophe paren fail-closed, and digit/member-chain call tightening', () => {
    const dbPass = ['MyDbPass', '2026'].join('');
    const prodKey = ['myProdKey', '1234'].join('');

    const mustRedactR2: Array<[string, string, string[], string?]> = [
      // R2-1: TECH_PATH_RE & TECH_REF_RE must never swallow strong credentials
      ['R2-1 docs/ cred prose', `password: 请保存docs/${dbPass}到保险库`, [dbPass]],
      ['R2-1 quoted docs/ + CJK', `password="docs/${dbPass}中文"`, [dbPass]],
      ['R2-1 quoted src/ + CJK punct', `api_key="src/${prodKey}。请轮换"`, [prodKey]],
      ['R2-1 /etc/ cred prose', `password: 使用/etc/opcorbit/${dbPass}登录`, [dbPass]],
      ['R2-1 ticket: cred', `password: 见ticket:${dbPass}即可`, [dbPass]],
      ['R2-1 item: cred', `password: 见item:${dbPass}即可`, [dbPass]],
      // R2-2: unquoted CJK-embedded credentials must redact in full (0 tail leak)
      ['R2-2 ASCII+CJK+ASCII tail', `password=${dbPass}中文ExtraSecret99`, [dbPass, 'ExtraSecret99'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT]'],
      ['R2-2 short prefix + CJK + cred', `password=Abc12中文${dbPass}`, ['Abc12', dbPass], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT]'],
      ['R2-2 api_key short prefix + CJK + cred', `api_key=abc12中文${prodKey}`, ['abc12', prodKey], 'api_key=[REDACTED:CREDENTIAL_ASSIGNMENT]'],
      // R2-3: English apostrophe inside parenthetical note must not fail-open
      ['R2-3 password dont share', "password=mySuperSecretKey(don't share)", ['mySuperSecretKey'], "password=[REDACTED:CREDENTIAL_ASSIGNMENT](don't share)"],
      ['R2-3 api_key dont share', "api_key=mySuperSecretKey(don't share)", ['mySuperSecretKey'], "api_key=[REDACTED:CREDENTIAL_ASSIGNMENT](don't share)"],
      ['R2-3 bare secret dont share', "secret=mySuperSecretKey(don't share)", ['mySuperSecretKey'], "secret=[REDACTED:CREDENTIAL_ASSIGNMENT](don't share)"],
      ['R2-3 prod - dont share', "password=mySuperSecretKey(prod - don't share)", ['mySuperSecretKey'], "password=[REDACTED:CREDENTIAL_ASSIGNMENT](prod - don't share)"],
      ['R2-3 note its temporary', "password=mySuperSecretKey(note: it's temporary)", ['mySuperSecretKey'], "password=[REDACTED:CREDENTIAL_ASSIGNMENT](note: it's temporary)"],
      ['R2-3 dotted cred dont share', "password=Pass2026.Secret99(don't share)", ['Pass2026.Secret99'], "password=[REDACTED:CREDENTIAL_ASSIGNMENT](don't share)"],
      ['R2-3 verb-prefix digit cred dont share', "password=getSecret2026(don't share)", ['getSecret2026'], "password=[REDACTED:CREDENTIAL_ASSIGNMENT](don't share)"],
      // R2-4: member-chain & verb-prefix digit credentials with parenthetical notes
      ['R2-4 dotted + CJK paren', 'password=Pass2026.Secret99(仅内部)', ['Pass2026.Secret99'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](仅内部)'],
      ['R2-4 dotted + CJK colon paren', 'password=Pass2026.Secret99(备注：生产库)', ['Pass2026.Secret99'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](备注：生产库)'],
      ['R2-4 dotted + env paren', 'password=Pass2026.Secret99(env: us-east-1)', ['Pass2026.Secret99'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](env: us-east-1)'],
      ['R2-4 dotted + db1 paren', 'password=Pass2026.Secret99(db1)', ['Pass2026.Secret99'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](db1)'],
      ['R2-4 loadPass9999 + CJK', 'password=loadPass9999(临时)', ['loadPass9999'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](临时)'],
      ['R2-4 makePass2026 + old', 'password=makePass2026(old)', ['makePass2026'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](old)'],
      ['R2-4 readKey1234 + temp', 'password=readKey1234(temp)', ['readKey1234'], 'password=[REDACTED:CREDENTIAL_ASSIGNMENT](temp)'],
    ];

    for (const [name, input, fragments, expectedText] of mustRedactR2) {
      const scan = scanSecrets(input);
      expect(scan.hasSecrets, name).toBe(true);
      const res = redactSecrets(input);
      expect(res.changed, name).toBe(true);
      for (const frag of fragments) {
        expect(res.redactedText, `${name} leaked ${frag}`).not.toContain(frag);
      }
      if (expectedText !== undefined) expect(res.redactedText, name).toBe(expectedText);
      expect(scanSecrets(res.redactedText).total, `${name} idempotent`).toBe(0);
    }

    const safeR2Docs = [
      'token: 参见docs/R4-01文档',
      'api_key: 存放于/etc/opcorbit/keys.env',
      'token: 参见config/v2/auth.ts说明',
      'token: 关联item:174修复单',
      'token: 参见RFC-7519规范',
      'token: 关联CVE-2026-12345漏洞',
    ];
    for (const line of safeR2Docs) {
      expect(scanSecrets(line).total, `FP on: ${line}`).toBe(0);
      expect(redactSecrets(line).redactedText, `mutated: ${line}`).toBe(line);
    }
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

  it('closes R1 tidy-up regressions: indented fenced tag isolation, prose expires 0-FP, unclosed list fence, renewal/core dedup, null clock rejection, concurrent modification guard, and write failure zero residue', () => {
    const root = createTempDir('opcorbit-tidy-r1-');
    scaffoldDefaultBotFleet(root);

    const baseNow = new Date();
    const yesterdayStr = formatUtcDateOffset(baseNow, -1);
    const tomorrowStr = formatUtcDateOffset(baseNow, 1);
    const nextWeekStr = formatUtcDateOffset(baseNow, 7);

    // 1. Indented code block tags ignored (F-04/Bugbot #8), prose expires ignored (G-R1-03/Bugbot #3),
    //    unclosed list fence does not swallow next top-level entry (Bugbot #2), renewal dedup & core priority (F-05)
    const engPath = path.join(root, 'engineer', 'MEMORY.md');
    fs.writeFileSync(
      engPath,
      [
        '# MEMORY — Engineer',
        '',
        '- Policy: cert expires: 2020-01-01 is forbidden.',
        `- Expired note with fake core inside code block (expires: ${yesterdayStr})`,
        '  ```md',
        '  - [CORE] fake tag inside indented code',
        '  ```',
        '- Core doc showing expiry syntax in code',
        '  ```md',
        `  - sample (expires: ${yesterdayStr})`,
        '  ```',
        '- Broken entry with unclosed fence',
        '  ```ts',
        '  const broken = true;',
        `- Independent expired entry after unclosed fence (expires: ${yesterdayStr})`,
        '- Core invariant never overwritten',
        `- Core invariant never overwritten (expires: ${nextWeekStr})`,
        `- Sprint reminder (expires: ${tomorrowStr})`,
        `- Sprint reminder (expires: ${nextWeekStr})`,
        '',
      ].join('\n'),
      'utf8',
    );

    const svc = new MemoryTidyUpService(root);
    const r = svc.tidyUpBotMemory('engineer', { now: baseNow });
    // Prose expires kept intact
    expect(r.tidiedContent).toContain('- Policy: cert expires: 2020-01-01 is forbidden.');
    // Expired entry whose only [CORE] was inside indented code block IS pruned
    expect(r.tidiedContent).not.toContain('Expired note with fake core inside code block');
    // Core doc whose only expires was inside indented code block IS preserved
    expect(r.tidiedContent).toContain('- Core doc showing expiry syntax in code');
    // Entry after unclosed list fence was NOT swallowed and was independently expired
    expect(r.tidiedContent).toContain('- Broken entry with unclosed fence');
    expect(r.tidiedContent).not.toContain('Independent expired entry after unclosed fence');
    // Core-protected invariant beats expiring duplicate; renewed sprint reminder keeps later expiry
    expect(r.tidiedContent).toContain('- Core invariant never overwritten\n');
    expect(r.tidiedContent).not.toContain(`- Core invariant never overwritten (expires: ${nextWeekStr})`);
    expect(r.tidiedContent).toContain(`- Sprint reminder (expires: ${nextWeekStr})`);
    expect(r.tidiedContent).not.toContain(`- Sprint reminder (expires: ${tomorrowStr})`);

    // 2. Grok G-R1-11: now: null or boolean rejected as INVALID_CLOCK
    for (const badClock of [null, true, {}]) {
      try {
        svc.tidyUpBotMemory('cos', { now: badClock as unknown as Date });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(MemoryTidyUpError);
        expect((err as MemoryTidyUpError).code).toBe('INVALID_CLOCK');
      }
    }

    // 3. Bugbot #10: concurrent modification between read and rename aborts with CONCURRENT_MODIFICATION, preserves appended memory & cleans tmp
    const cosPath = path.join(root, 'cos', 'MEMORY.md');
    fs.writeFileSync(cosPath, '# MEMORY\n\n- Dup\n- Dup\n', 'utf8');
    const concurrentAppend = '\n- Concurrently appended critical memory\n';
    try {
      svc.tidyUpBotMemory('cos', {
        now: baseNow,
        beforeRenameHook: (_tmp, target) => {
          fs.appendFileSync(target, concurrentAppend, 'utf8');
        },
      });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(MemoryTidyUpError);
      expect((err as MemoryTidyUpError).code).toBe('CONCURRENT_MODIFICATION');
    }
    expect(fs.readFileSync(cosPath, 'utf8')).toContain('Concurrently appended critical memory');
    expect(fs.readdirSync(path.join(root, 'cos')).filter((f) => f.startsWith('.MEMORY.md.tmp.'))).toHaveLength(0);

    // 4. Neon F-06 + Grok G-R1-04 + Bugbot #9: write/fsync failure leaves zero half-written archive or temp files
    const intakePath = path.join(root, 'intake', 'MEMORY.md');
    const intakeBefore = '# MEMORY\n\n- Dup A\n- Dup A\n';
    fs.writeFileSync(intakePath, intakeBefore, 'utf8');
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('Simulated ENOSPC'), { code: 'ENOSPC' });
    });
    try {
      expect(() => svc.tidyUpBotMemory('intake', { now: baseNow })).toThrow(/ENOSPC/);
    } finally {
      fsyncSpy.mockRestore();
    }
    const intakeArchiveDir = path.join(root, 'intake', 'memory', 'archive');
    expect(fs.existsSync(intakeArchiveDir) ? fs.readdirSync(intakeArchiveDir) : []).toHaveLength(0);
    expect(fs.readdirSync(path.join(root, 'intake')).filter((f) => f.startsWith('.MEMORY.md.tmp.'))).toHaveLength(0);
    expect(fs.readFileSync(intakePath, 'utf8')).toBe(intakeBefore);
  });

  it('closes R2 tidy-up regressions: unclosed indented fence stops at any col-0 line (paragraph/blockquote/top-level fence), isolates unclosed code examples from tag extraction, ignores trailing semicolon prose expires, and handles standalone metadata lines', () => {
    const root = createTempDir('opcorbit-tidy-r2-');
    scaffoldDefaultBotFleet(root);

    const baseNow = new Date();
    const yesterdayStr = formatUtcDateOffset(baseNow, -1);
    const tomorrowStr = formatUtcDateOffset(baseNow, 1);
    const nextWeekStr = formatUtcDateOffset(baseNow, 7);

    const relPath = path.join(root, 'release', 'MEMORY.md');
    fs.writeFileSync(
      relPath,
      [
        '# MEMORY — Release',
        '',
        `- Expired item with unclosed indented fence (expires: ${yesterdayStr})`,
        '  ```ts',
        '  const broken = true;',
        'Top-level paragraph after unclosed fence must survive.',
        '```bash',
        'echo "top-level bash fence must survive"',
        '```',
        '- Core rule with unclosed fence showing expiry example',
        '  ```md',
        `  - demo (expires: ${yesterdayStr})`,
        `- Keep production credentials rotated; expires: ${yesterdayStr}`,
        `- expires: ${yesterdayStr}`,
        '- Standalone expiry renewal target',
        `  expires: ${tomorrowStr}`,
        '- Standalone expiry renewal target',
        `  expires: ${nextWeekStr}`,
        '- 规范 secret: 严禁明文写入记忆文件',
        '- 预算控制 token: 单次上限不超过四万字',
        '',
      ].join('\n'),
      'utf8',
    );

    const svc = new MemoryTidyUpService(root);
    const res = svc.tidyUpBotMemory('release', { now: baseNow });

    // Expired entry with unclosed fence pruned, while subsequent col-0 paragraph & top-level ```bash block survive intact
    expect(res.tidiedContent).not.toContain('Expired item with unclosed indented fence');
    expect(res.tidiedContent).toContain('Top-level paragraph after unclosed fence must survive.');
    expect(res.tidiedContent).toContain('```bash\necho "top-level bash fence must survive"\n```');

    // Core rule whose unclosed indented fence contains (expires: yesterday) is NOT falsely expired
    expect(res.tidiedContent).toContain('- Core rule with unclosed fence showing expiry example');

    // Trailing semicolon prose '; expires: ...' is NOT treated as structured expiry -> preserved as core rule
    expect(res.tidiedContent).toContain(`- Keep production credentials rotated; expires: ${yesterdayStr}`);

    // Standalone '- expires: yesterday' metadata bullet IS recognized and pruned
    expect(res.tidiedContent).not.toContain(`\n- expires: ${yesterdayStr}\n`);

    // Standalone indented metadata line supports renewal deduplication keeping later date
    expect(res.tidiedContent).toContain(`- Standalone expiry renewal target\n  expires: ${nextWeekStr}`);
    expect(res.tidiedContent).not.toContain(`  expires: ${tomorrowStr}`);

    // CJK policy bullets containing 'secret:' / 'token:' pass secret scan with 0 false blocks
    expect(res.tidiedContent).toContain('- 规范 secret: 严禁明文写入记忆文件');
    expect(res.tidiedContent).toContain('- 预算控制 token: 单次上限不超过四万字');
  });
});
