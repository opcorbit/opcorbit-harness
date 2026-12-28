import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BotPathTraversalError,
  BotWorkspaceLoader,
  BotWorkspaceValidationError,
  scaffoldDefaultBotFleet,
} from '../src/bots/loader.js';

const tempDirs: string[] = [];

function createTempBotsRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-bots-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('BotWorkspaceLoader (5-Bot Persistent Fleet)', () => {
  it('scaffolds and loads all 5 sanitized standard bots with deterministic SHA-256 digests', () => {
    const root = createTempBotsRoot();
    scaffoldDefaultBotFleet(root);

    const loader = new BotWorkspaceLoader(root);
    const fleet = loader.loadStandardFleet({ failOnSensitiveWarning: true });

    expect(fleet).toHaveLength(5);
    expect(fleet.map((b) => b.slug)).toEqual(['cos', 'researcher', 'intake', 'engineer', 'release']);

    for (const bot of fleet) {
      expect(bot.soulSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(bot.memorySha256).toMatch(/^[0-9a-f]{64}$/);
      expect(bot.workspaceSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(bot.memoryFiles).toHaveLength(1);
      expect(bot.skills.length).toBeGreaterThanOrEqual(1);
      expect(bot.warnings).toHaveLength(0);
    }

    // Mutating SOUL.md must deterministically change soulSha256 and workspaceSha256
    const before = fleet[0]!;
    fs.appendFileSync(path.join(root, 'cos', 'SOUL.md'), '\n- Extra verified invariant.\n', 'utf8');
    const after = loader.loadBot({ slug: 'cos', homeDirRel: 'cos' });
    expect(after.soulSha256).not.toBe(before.soulSha256);
    expect(after.workspaceSha256).not.toBe(before.workspaceSha256);
    expect(after.memorySha256).toBe(before.memorySha256);
  });

  it('blocks 100% of path traversal attempts including ../../etc/passwd, absolute paths, and symlink escapes', () => {
    const root = createTempBotsRoot();
    scaffoldDefaultBotFleet(root);
    const loader = new BotWorkspaceLoader(root);

    const traversalAttempts = [
      '../../etc/passwd',
      '../../../etc/shadow',
      '/etc/passwd',
      'cos/../../outside',
      'cos\\..\\..\\secret',
      'cos\0bad',
    ];

    for (const badPath of traversalAttempts) {
      expect(() =>
        loader.loadBot({
          slug: 'malicious',
          homeDirRel: badPath,
        }),
      ).toThrowError(BotPathTraversalError);
    }

    // Create an external secret file outside botsRoot and symlink SOUL.md to it
    const outsideDir = createTempBotsRoot();
    const outsideFile = path.join(outsideDir, 'outside-secret.md');
    fs.writeFileSync(outsideFile, '# OUTSIDE SECRET\n', 'utf8');

    const symlinkBotDir = path.join(root, 'symlink_escape');
    fs.mkdirSync(symlinkBotDir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(symlinkBotDir, 'SOUL.md'));
    fs.writeFileSync(path.join(symlinkBotDir, 'MEMORY.md'), '# ok\n', 'utf8');

    expect(() =>
      loader.loadBot({
        slug: 'symlink_escape',
        homeDirRel: 'symlink_escape',
      }),
    ).toThrowError(BotPathTraversalError);
  });

  it('surfaces sensitive pattern warnings and optionally blocks loading when failOnSensitiveWarning=true', () => {
    const root = createTempBotsRoot();
    scaffoldDefaultBotFleet(root);

    const syntheticHomePath = ['/', 'Users', 'demo_person', 'notes.md'].join('/');
    const syntheticLanIp = ['192', '168', '42', '10'].join('.');
    fs.appendFileSync(
      path.join(root, 'engineer', 'MEMORY.md'),
      `\nDo not embed ${syntheticHomePath} or ${syntheticLanIp} in public repos.\n`,
      'utf8',
    );

    const loader = new BotWorkspaceLoader(root);
    const loaded = loader.loadBot({ slug: 'engineer', homeDirRel: 'engineer' });
    expect(loaded.warnings.map((w) => w.ruleId)).toEqual(
      expect.arrayContaining(['PERSONAL_HOME_PATH', 'PRIVATE_LAN_IP']),
    );

    expect(() =>
      loader.loadBot(
        { slug: 'engineer', homeDirRel: 'engineer' },
        { failOnSensitiveWarning: true },
      ),
    ).toThrowError(BotWorkspaceValidationError);
  });
});
