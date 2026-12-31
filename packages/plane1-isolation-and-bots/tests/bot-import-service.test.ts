import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotImportError, BotImportService } from '../src/bots/importer.js';
import { scanSecrets } from '../src/bots/secret-redactor.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildImportTestSecrets() {
  const dash = '-'.repeat(5);
  const rsaHead = `${dash}BEGIN RSA PRIVATE${' '}KEY${dash}`;
  const rsaTail = `${dash}END RSA PRIVATE${' '}KEY${dash}`;
  const lowerHead = `${dash}begin openssh private${' '}key${dash}`;
  const lowerTail = `${dash}end openssh private${' '}key${dash}`;
  const body = ['MIIEpAIBAAKCAQEA', '9xK2mP7qR4tV8wZ1', 'cN5jL3yF6bH0dS8u'].join('');

  return {
    openaiSk: ['sk', '-', 'proj', '-', 'Ab9xK2mP7qR4tV8wZ1cN5jL3'].join(''),
    stripeLiveSk: ['sk', '_live_', '51Nx9xK2mP7qR4tV8wZ1cN5j'].join(''),
    multilineSk: ['sk', '-', '\n', 'Zz8yW7vU6tS5rQ4pO3nM2lK1'].join(''),
    ghpToken: ['ghp', '_', 'Ab9xK2mP7qR4tV8wZ1cN5jL3yF6k'].join(''),
    googleKey: ['AI', 'za', 'SyAb9xK2mP7qR4tV8wZ1cN5jL3yF6kM9nP2'].join(''),
    lowerPem: [lowerHead, body, lowerTail].join('\n'),
    truncatedPem: `${rsaHead}\n${body}\ntruncated-secret-tail`,
    jsonEscapedPem: JSON.stringify({ privateKey: [rsaHead, body, rsaTail].join('\n'), note: 'ok' }),
    bearerAuth: ['Authorization: ', 'Bearer ', 'tok_9xK2mP7qR4tV8wZ1cN5j'].join(''),
    basicAuth: ['Authorization: ', 'Basic ', 'dXNlcjpwYXNz'].join(''),
    urlUserPass: `https://deploy:${['Sup3rSecr3t', 'Pass!'].join('')}@git.example.com/org/repo.git`,
    redisEmptyUser: `redis://:${['RedisAuth', 'Pass99'].join('')}@cache.internal:6379/0`,
    signedUrl: `https://cdn.example.com/export.tgz?sig=${['Ab9xK2mP7qR4tV8wZ1cN5jL3yF6'].join('')}&v=1`,
    awsSecretAssign: `${['AWS', '_SECRET_ACCESS_KEY'].join('')}=${['wJalrXUtnFEMI', '/', 'K7MDENG', '/', 'bPxRfiCY', '+', 'EXAMPLEKEY'].join('')}`,
    rawFragments: [
      'Ab9xK2mP7qR4tV8wZ1cN5jL3',
      '51Nx9xK2mP7qR4tV8wZ1cN5j',
      'Zz8yW7vU6tS5rQ4pO3nM2lK1',
      'SyAb9xK2mP7qR4tV8wZ1cN5jL3yF6kM9nP2',
      'MIIEpAIBAAKCAQEA',
      'truncated-secret-tail',
      'tok_9xK2mP7qR4tV8wZ1cN5j',
      'dXNlcjpwYXNz',
      'Sup3rSecr3tPass!',
      'RedisAuthPass99',
      'K7MDENG',
    ],
  };
}

function snapshotTree(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        out[rel] = `symlink:${fs.readlinkSync(abs)}`;
      } else if (st.isDirectory()) {
        out[rel] = 'dir';
        walk(abs, rel);
      } else if (st.isFile()) {
        out[rel] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      } else {
        out[rel] = 'special';
      }
    }
  };
  walk(rootDir, '');
  return out;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('BotImportService (4-source detection, full-spectrum redaction, 0-FP & two-phase containment)', () => {
  it('deterministically identifies all 4 source kinds with priority openclaw > hermes > orca > local_draft', () => {
    const svc = new BotImportService();

    // openclaw beats orca when both markers exist
    const ocDir = createTempDir('opcorbit-imp-openclaw-');
    fs.writeFileSync(path.join(ocDir, 'openclaw.json'), '{"name":"oc"}\n', 'utf8');
    fs.writeFileSync(path.join(ocDir, 'SOUL.md'), '# Soul\n', 'utf8');
    fs.writeFileSync(path.join(ocDir, 'MEMORY.md'), '# Memory\n', 'utf8');
    expect(svc.scanAndPlan(ocDir, { botSlug: 'oc-bot' }).sourceKind).toBe('openclaw');

    // hermes beats orca when both markers exist
    const hermesDir = createTempDir('opcorbit-imp-hermes-');
    fs.writeFileSync(path.join(hermesDir, 'hermes.yaml'), 'agent: hermes\n', 'utf8');
    fs.writeFileSync(path.join(hermesDir, 'SOUL.md'), '# Soul\n', 'utf8');
    fs.writeFileSync(path.join(hermesDir, 'bot.config.json'), '{}\n', 'utf8');
    expect(svc.scanAndPlan(hermesDir, { botSlug: 'hermes-bot' }).sourceKind).toBe('hermes');

    // orca requires SOUL.md + (MEMORY.md or bot.config.json)
    const orcaDir = createTempDir('opcorbit-imp-orca-');
    fs.writeFileSync(path.join(orcaDir, 'SOUL.md'), '# Soul\n', 'utf8');
    fs.writeFileSync(path.join(orcaDir, 'MEMORY.md'), '# Memory\n', 'utf8');
    expect(svc.scanAndPlan(orcaDir, { botSlug: 'orca-bot' }).sourceKind).toBe('orca');

    // local_draft fallback
    const draftDir = createTempDir('opcorbit-imp-draft-');
    fs.writeFileSync(path.join(draftDir, 'notes.md'), '# Draft notes\n', 'utf8');
    const draftPlan = svc.scanAndPlan(draftDir, { botSlug: 'draft-bot' });
    expect(draftPlan.sourceKind).toBe('local_draft');
    expect(draftPlan.detectedSourceKind).toBe('local_draft');

    // Explicit sourceHint override works, invalid sourceHint rejected
    expect(svc.scanAndPlan(draftDir, { botSlug: 'draft-bot', sourceHint: 'orca' }).sourceKind).toBe('orca');
    expect(() =>
      svc.scanAndPlan(draftDir, { botSlug: 'draft-bot', sourceHint: 'invalid_src' as never }),
    ).toThrowError(BotImportError);
  });

  it('redacts full spectrum of secrets with 0 plaintext residue in plan, receipt, and applied files while keeping 0 false positives on safe corpus', () => {
    const srcDir = createTempDir('opcorbit-imp-secrets-');
    const targetRoot = createTempDir('opcorbit-imp-target-');
    const s = buildImportTestSecrets();

    fs.writeFileSync(path.join(srcDir, 'SOUL.md'), '# Imported Agent\n', 'utf8');
    fs.writeFileSync(
      path.join(srcDir, 'MEMORY.md'),
      [
        '# Secret Corpus',
        `openai=${s.openaiSk}`,
        `stripe=${s.stripeLiveSk}`,
        `split=${s.multilineSk}`,
        `gh=${s.ghpToken}`,
        `google=${s.googleKey}`,
        s.bearerAuth,
        s.basicAuth,
        s.urlUserPass,
        s.redisEmptyUser,
        s.signedUrl,
        s.awsSecretAssign,
        s.lowerPem,
      ].join('\n') + '\n',
      'utf8',
    );
    fs.mkdirSync(path.join(srcDir, 'keys'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'keys', 'json-pem.json'), s.jsonEscapedPem, 'utf8');
    fs.writeFileSync(path.join(srcDir, 'keys', 'trunc.pem'), s.truncatedPem, 'utf8');

    const safeText = [
      '# Safe Knowledge',
      '- Repo path: src/domain/opportunity/L0_SQL_Cache_v2026_12_28',
      '- GitHub blob: https://github.com/zanehu-ai/opcorbit-harness/blob/3dbeef04/docs/M0-SPEC',
      '- UUID: 550e8400-e29b-41d4-a716-446655440000',
      `- SHA256: ${'0123456789abcdef'.repeat(4)}`,
      '- Docs URL: https://docs.example.com/guide?tab=overview&page=2',
      '- Bare key slug: https://docs.example.com/guide?key=getting-started',
      '- Identifier: DefaultBotWorkspaceLoaderConfigV2',
      '- 规范 secret: 严禁明文写入记忆文件',
      '- 预算控制 token: 单次上限不超过四万字',
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(srcDir, 'safe-rules.md'), safeText, 'utf8');

    const svc = new BotImportService();
    const plan = svc.scanAndPlan(srcDir, { botSlug: 'migrated-cos', now: Date.now() });

    expect(plan.sourceKind).toBe('orca');
    expect(plan.receipt.plaintextLeakCheckPassed).toBe(true);
    expect(plan.receipt.totalSecretsRedacted).toBeGreaterThanOrEqual(14);

    // Zero raw secret fragments in serialized plan & receipt
    const serializedPlan = JSON.stringify(plan);
    const serializedReceipt = JSON.stringify(plan.receipt);
    for (const frag of s.rawFragments) {
      expect(serializedPlan, `plan leaked ${frag}`).not.toContain(frag);
      expect(serializedReceipt, `receipt leaked ${frag}`).not.toContain(frag);
    }

    // Zero false positives on safe-rules.md
    const safeEntry = plan.entries.find((e) => e.relativePath === 'safe-rules.md');
    expect(safeEntry).toBeDefined();
    expect(safeEntry!.redactionCount).toBe(0);
    expect(safeEntry!.sanitizedContent).toBe(safeText);

    // Apply plan atomically and verify every materialized file on disk has 0 leaks & safe file is byte-identical
    const applied = svc.applyPlan(plan, targetRoot, { now: Date.now() });
    expect(applied.writtenFiles).toHaveLength(plan.entries.length);
    expect(applied.overwrittenFiles).toEqual([]);

    for (const rel of applied.writtenFiles) {
      const diskContent = fs.readFileSync(path.join(targetRoot, 'migrated-cos', rel), 'utf8');
      expect(scanSecrets(diskContent).total, `${rel} disk rescan`).toBe(0);
      for (const frag of s.rawFragments) {
        expect(diskContent, `${rel} leaked ${frag}`).not.toContain(frag);
      }
    }
    expect(fs.readFileSync(path.join(targetRoot, 'migrated-cos', 'safe-rules.md'), 'utf8')).toBe(safeText);
  });

  it('guarantees two-phase zero partial dirty writes and enforces destination symlink/traversal/conflict fence', () => {
    const srcDir = createTempDir('opcorbit-imp-phase-src-');
    fs.writeFileSync(path.join(srcDir, 'a-clean.md'), '# Clean A\n', 'utf8');
    fs.writeFileSync(path.join(srcDir, 'b-clean.md'), '# Clean B\n', 'utf8');

    const svc = new BotImportService();
    const basePlan = svc.scanAndPlan(srcDir, { botSlug: 'phase-bot' });

    // 1. entries[0] clean + entries[1] tampered with sk- -> throws UNREDACTED_SECRET_DETECTED & writes 0 files/dirs
    const targetDirtyTest = createTempDir('opcorbit-imp-dirty-');
    const tamperedSecretPlan = {
      ...basePlan,
      entries: [
        { ...basePlan.entries[0]! },
        { ...basePlan.entries[1]!, sanitizedContent: `leaked=${['sk', '-', 'proj', '-', 'Ab9xK2mP7qR4tV8wZ1cN5jL3'].join('')}\n` },
      ],
    };
    try {
      svc.applyPlan(tamperedSecretPlan, targetDirtyTest);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(BotImportError);
      expect((err as BotImportError).code).toBe('UNREDACTED_SECRET_DETECTED');
    }
    expect(fs.readdirSync(targetDirtyTest)).toHaveLength(0);

    // 2. Traversal relativePath '../../outside.md' rejected with 0 writes and outside file untouched
    const targetTrav = createTempDir('opcorbit-imp-trav-');
    const outsideGuard = createTempDir('opcorbit-imp-outside-');
    const outsideSentinel = path.join(outsideGuard, 'outside.md');
    fs.writeFileSync(outsideSentinel, 'ORIGINAL_OUTSIDE\n', 'utf8');

    const travPlan = {
      ...basePlan,
      entries: [
        { ...basePlan.entries[0]! },
        { ...basePlan.entries[1]!, relativePath: '../../outside.md' },
      ],
    };
    try {
      svc.applyPlan(travPlan, targetTrav);
      expect.unreachable();
    } catch (err) {
      expect((err as BotImportError).code).toBe('PATH_OUTSIDE_ROOT');
    }
    expect(fs.readdirSync(targetTrav)).toHaveLength(0);
    expect(fs.readFileSync(outsideSentinel, 'utf8')).toBe('ORIGINAL_OUTSIDE\n');

    // 3. Existing target symlink pointing outside root rejected even with overwrite: true
    const targetSym = createTempDir('opcorbit-imp-symdest-');
    const preBotDir = path.join(targetSym, 'phase-bot');
    fs.mkdirSync(preBotDir, { recursive: true });
    fs.symlinkSync(outsideSentinel, path.join(preBotDir, 'b-clean.md'));
    try {
      svc.applyPlan(basePlan, targetSym, { overwrite: true });
      expect.unreachable();
    } catch (err) {
      expect((err as BotImportError).code).toBe('PATH_OUTSIDE_ROOT');
    }
    expect(fs.existsSync(path.join(preBotDir, 'a-clean.md'))).toBe(false);
    expect(fs.readFileSync(outsideSentinel, 'utf8')).toBe('ORIGINAL_OUTSIDE\n');

    // 4. Default overwrite: false rejects existing target with 0 partial writes; overwrite: true succeeds
    const targetConflict = createTempDir('opcorbit-imp-conflict-');
    const conflictBotDir = path.join(targetConflict, 'phase-bot');
    fs.mkdirSync(conflictBotDir, { recursive: true });
    fs.writeFileSync(path.join(conflictBotDir, 'b-clean.md'), 'EXISTING_CONTENT\n', 'utf8');

    try {
      svc.applyPlan(basePlan, targetConflict);
      expect.unreachable();
    } catch (err) {
      expect((err as BotImportError).code).toBe('TARGET_ALREADY_EXISTS');
    }
    expect(fs.existsSync(path.join(conflictBotDir, 'a-clean.md'))).toBe(false);
    expect(fs.readFileSync(path.join(conflictBotDir, 'b-clean.md'), 'utf8')).toBe('EXISTING_CONTENT\n');

    const overwritten = svc.applyPlan(basePlan, targetConflict, { overwrite: true });
    expect(overwritten.writtenFiles).toEqual(['a-clean.md', 'b-clean.md']);
    expect(overwritten.overwrittenFiles).toEqual(['b-clean.md']);
    expect(fs.readFileSync(path.join(conflictBotDir, 'b-clean.md'), 'utf8')).toBe('# Clean B\n');

    // 5. Existing ancestor directory symlink, invalid botSlug, unverified receipt, duplicate/prefix collision -> 0 writes
    const targetAncSym = createTempDir('opcorbit-imp-ancsym-');
    const ancBotDir = path.join(targetAncSym, 'phase-bot');
    fs.mkdirSync(ancBotDir, { recursive: true });
    fs.symlinkSync(outsideGuard, path.join(ancBotDir, 'memory'));
    const nestedPlan = {
      ...basePlan,
      entries: [
        { ...basePlan.entries[0]! },
        { ...basePlan.entries[1]!, relativePath: 'memory/note.md' },
      ],
    };
    try {
      svc.applyPlan(nestedPlan, targetAncSym);
      expect.unreachable();
    } catch (err) {
      expect((err as BotImportError).code).toBe('PATH_OUTSIDE_ROOT');
    }
    expect(fs.existsSync(path.join(ancBotDir, 'a-clean.md'))).toBe(false);
    expect(fs.existsSync(path.join(outsideGuard, 'note.md'))).toBe(false);

    const targetMeta = createTempDir('opcorbit-imp-meta-');
    expect(() =>
      svc.applyPlan({ ...basePlan, botSlug: '../escape' }, targetMeta),
    ).toThrowError(BotImportError);
    expect(() =>
      svc.applyPlan(
        { ...basePlan, receipt: { ...basePlan.receipt, plaintextLeakCheckPassed: false } },
        targetMeta,
      ),
    ).toThrowError(BotImportError);
    expect(() =>
      svc.applyPlan(
        {
          ...basePlan,
          entries: [
            { ...basePlan.entries[0]!, relativePath: 'dup' },
            { ...basePlan.entries[1]!, relativePath: 'dup/child.md' },
          ],
        },
        targetMeta,
      ),
    ).toThrowError(BotImportError);
    expect(fs.readdirSync(targetMeta)).toHaveLength(0);

    // 6. Simulated ENOSPC during fsyncSync leaves zero leftover temp files
    const targetEnospc = createTempDir('opcorbit-imp-enospc-');
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('Simulated ENOSPC'), { code: 'ENOSPC' });
    });
    try {
      expect(() => svc.applyPlan(basePlan, targetEnospc)).toThrow(/ENOSPC/);
    } finally {
      fsyncSpy.mockRestore();
    }
    const enospcBotDir = path.join(targetEnospc, 'phase-bot');
    const leftovers = fs.existsSync(enospcBotDir)
      ? fs.readdirSync(enospcBotDir).filter((name) => name.includes('.import.tmp.'))
      : [];
    expect(leftovers).toHaveLength(0);
  });

  it('keeps sourceDir 100% read-only and guards against source symlink root, symlink cycles, external symlinks, oversized >1MiB files, NUL binaries, and maxFiles cap', () => {
    const srcDir = createTempDir('opcorbit-imp-readonly-');
    const outsideDir = createTempDir('opcorbit-imp-ext-');
    const outsideSecretFile = path.join(outsideDir, 'outside-secret.md');
    fs.writeFileSync(outsideSecretFile, 'OUTSIDE_SENSITIVE_MARKER\n', 'utf8');

    fs.writeFileSync(path.join(srcDir, 'SOUL.md'), '# Clean Soul\n', 'utf8');
    fs.writeFileSync(path.join(srcDir, 'MEMORY.md'), '# Clean Memory\n', 'utf8');
    // Symlink cycle pointing back to sourceDir
    fs.symlinkSync(srcDir, path.join(srcDir, 'loop-dir'));
    // Symlink pointing outside sourceDir
    fs.symlinkSync(outsideSecretFile, path.join(srcDir, 'escape-link.md'));
    // Oversized file > 1 MiB (must be skipped, NEVER truncated)
    fs.writeFileSync(path.join(srcDir, 'huge.log'), Buffer.alloc(1_048_576 + 256, 0x41));
    // Binary file containing NUL byte
    fs.writeFileSync(path.join(srcDir, 'avatar.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    // Real FIFO (named pipe) on POSIX: must be skipped via lstat without blocking open()
    let hasFifo = false;
    if (process.platform !== 'win32') {
      execFileSync('mkfifo', [path.join(srcDir, 'pipe.fifo')]);
      hasFifo = true;
    }

    const beforeSnapshot = snapshotTree(srcDir);
    const svc = new BotImportService();

    // Symlink as source root is rejected
    const rootLink = path.join(outsideDir, 'src-root-symlink');
    fs.symlinkSync(srcDir, rootLink);
    try {
      svc.scanAndPlan(rootLink, { botSlug: 'bad-root' });
      expect.unreachable();
    } catch (err) {
      expect((err as BotImportError).code).toBe('INVALID_SOURCE_DIR');
    }

    // Normal scan succeeds, skips all unsafe/oversized/binary entries, and never reads outside file
    const plan = svc.scanAndPlan(srcDir, { botSlug: 'safe-bot' });
    expect(plan.entries.map((e) => e.relativePath)).toEqual(['MEMORY.md', 'SOUL.md']);
    expect(plan.receipt.skippedSymlinks).toEqual(['escape-link.md', 'loop-dir']);
    expect(plan.receipt.skippedOversizedFiles).toEqual(['huge.log']);
    expect(plan.receipt.skippedBinaryFiles).toEqual(['avatar.bin']);
    if (hasFifo) {
      expect(plan.receipt.skippedSpecialFiles).toEqual(['pipe.fifo']);
    }
    expect(plan.receipt.truncatedByFileLimit).toBe(false);
    expect(JSON.stringify(plan)).not.toContain('OUTSIDE_SENSITIVE_MARKER');

    // Source directory is 100% unchanged byte-for-byte
    expect(snapshotTree(srcDir)).toEqual(beforeSnapshot);

    // maxFiles cap truncates deterministically while still detecting sourceKind
    const capped = svc.scanAndPlan(srcDir, { botSlug: 'capped-bot', maxFiles: 1 });
    expect(capped.entries).toHaveLength(1);
    expect(capped.receipt.truncatedByFileLimit).toBe(true);
    expect(capped.sourceKind).toBe('orca');
  });
});
