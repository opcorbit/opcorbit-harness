import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertNotProtectedBranch,
  assertSafePrRef,
  assertSafeRelativeFilePath,
  assertSafeWorktreeDirectoryName,
  assertValidBranchName,
  assertValidGitRef,
  defaultProcessRunner,
  InMemoryGitWorktreeRepository,
  InvalidRepositoryError,
  ProtectedBranchError,
  RepoRegistry,
  SecurityViolationError,
  WorktreeManager,
} from '../src/index';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('validation & security guardrails', () => {
  it('blocks shell injection, traversal, and option-smuggling branch names', () => {
    const maliciousBranches = [
      '',
      ' ',
      'feat/ok; rm -rf /',
      '; rm -rf /tmp/x',
      'feat/$(whoami)',
      'feat/`id`',
      'feat/a|cat /etc/passwd',
      'feat/a&&echo pwned',
      '../escape',
      'feat/../main',
      'feat//double',
      '--upload-pack=evil',
      '-b',
      '-force',
      'feat/branch.lock',
      'feat/line\nbreak',
      'feat/null\u0000byte',
      'feat/quote"name',
      "feat/single'quote",
      'HEAD',
      '@',
      '/leading-slash',
      'trailing-slash/',
      '.leading-dot',
      'trailing-dot.',
    ];

    for (const branch of maliciousBranches) {
      expect(
        () => assertValidBranchName(branch),
        `Expected branch "${branch}" to be rejected`,
      ).toThrow(SecurityViolationError);
    }

    expect(assertValidBranchName('feat/w1-c-git-worktree')).toBe(
      'feat/w1-c-git-worktree',
    );
    expect(assertValidBranchName('fix/issue_123.v2')).toBe('fix/issue_123.v2');
  });

  it('blocks protected branches regardless of case or ref prefix', () => {
    const protectedInputs = [
      'main',
      'master',
      'MAIN',
      'Master',
      'refs/heads/main',
      'refs/heads/master',
      'origin/main',
      'refs/remotes/origin/master',
    ];

    for (const branch of protectedInputs) {
      expect(() => assertNotProtectedBranch(branch)).toThrow(
        ProtectedBranchError,
      );
    }

    expect(() => assertNotProtectedBranch('feat/main-helper')).not.toThrow();
    expect(() => assertNotProtectedBranch('release/v1')).not.toThrow();
  });

  it('blocks path traversal and shell metacharacters in refs, worktree slugs, PR refs, and relative file paths', () => {
    expect(() => assertValidGitRef('origin/main; ls')).toThrow(
      SecurityViolationError,
    );
    expect(() => assertValidGitRef('--all')).toThrow(SecurityViolationError);
    expect(assertValidGitRef('origin/main')).toBe('origin/main');
    expect(assertValidGitRef('HEAD')).toBe('HEAD');

    expect(() => assertSafeWorktreeDirectoryName('../escape')).toThrow(
      SecurityViolationError,
    );
    expect(() => assertSafeWorktreeDirectoryName('wt;rm')).toThrow(
      SecurityViolationError,
    );
    expect(() => assertSafeWorktreeDirectoryName('a/b')).toThrow(
      SecurityViolationError,
    );

    expect(() => assertSafeRelativeFilePath('../secret.txt')).toThrow(
      SecurityViolationError,
    );
    expect(() => assertSafeRelativeFilePath('/etc/hosts')).toThrow(
      SecurityViolationError,
    );
    expect(() => assertSafeRelativeFilePath('src/../../outside.ts')).toThrow(
      SecurityViolationError,
    );
    expect(assertSafeRelativeFilePath('src/utils/diff.ts')).toBe(
      'src/utils/diff.ts',
    );

    expect(() => assertSafePrRef('--json')).toThrow(SecurityViolationError);
    expect(() => assertSafePrRef('123; rm -rf /')).toThrow(
      SecurityViolationError,
    );
    expect(assertSafePrRef(42)).toBe('42');
    expect(
      assertSafePrRef('https://github.com/zanehu-ai/opcorbit-harness/pull/42'),
    ).toBe('https://github.com/zanehu-ai/opcorbit-harness/pull/42');
  });

  it('rejects non-git directories, repo subdirectories, symlinked repo roots, and symlinked .git entries', async () => {
    const sandbox = await makeTempDir('opcorbit-sec-');
    const allowedDir = path.join(sandbox, 'allowed');
    const outsideDir = path.join(sandbox, 'outside');
    await fs.mkdir(allowedDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    // Create a genuine git repo outside allowedDir
    const outsideRepo = path.join(outsideDir, 'real-repo');
    await fs.mkdir(outsideRepo, { recursive: true });
    const initRes = await defaultProcessRunner.run(
      'git',
      ['init', '-b', 'main', outsideRepo],
      { cwd: outsideRepo },
    );
    expect(initRes.exitCode).toBe(0);

    // Create a genuine git repo inside allowedDir
    const insideRepo = path.join(allowedDir, 'inside-repo');
    await fs.mkdir(path.join(insideRepo, 'nested'), { recursive: true });
    expect(
      (
        await defaultProcessRunner.run('git', ['init', '-b', 'main', insideRepo], {
          cwd: insideRepo,
        })
      ).exitCode,
    ).toBe(0);

    // Symlink inside allowedDir pointing outside
    const symlinkRepo = path.join(allowedDir, 'symlink-escape-repo');
    await fs.symlink(outsideRepo, symlinkRepo);

    // Directory with a symlinked .git entry
    const forgedRepo = path.join(allowedDir, 'forged-dotgit-repo');
    await fs.mkdir(forgedRepo, { recursive: true });
    await fs.symlink(path.join(insideRepo, '.git'), path.join(forgedRepo, '.git'));

    // Non-git directory
    const plainDir = path.join(allowedDir, 'not-a-repo');
    await fs.mkdir(plainDir, { recursive: true });

    const repository = new InMemoryGitWorktreeRepository();
    const registry = new RepoRegistry({
      repository,
      allowedBaseDirs: [allowedDir],
    });

    await expect(
      registry.registerRepo({ rootPath: plainDir }),
    ).rejects.toThrow(InvalidRepositoryError);

    await expect(
      registry.registerRepo({ rootPath: path.join(insideRepo, 'nested') }),
    ).rejects.toThrow(InvalidRepositoryError);

    await expect(
      registry.registerRepo({ rootPath: symlinkRepo }),
    ).rejects.toThrow(SecurityViolationError);

    await expect(
      registry.registerRepo({ rootPath: forgedRepo }),
    ).rejects.toThrow(SecurityViolationError);

    await expect(
      registry.registerRepo({ rootPath: outsideRepo }),
    ).rejects.toThrow(SecurityViolationError);

    // Genuine repo inside allowedDir succeeds
    const registered = await registry.registerRepo({ rootPath: insideRepo });
    expect(registered.rootPath).toBe(await fs.realpath(insideRepo));

    // Worktree creation into repo root or via traversal is rejected
    const wtManager = new WorktreeManager({
      repository,
      allowedBaseDirs: [allowedDir],
    });

    await expect(
      wtManager.createWorktree({
        repoId: registered.id,
        branchName: 'feat/nested-bad',
        worktreeRoot: insideRepo,
      }),
    ).rejects.toThrow(SecurityViolationError);

    await expect(
      wtManager.createWorktree({
        repoId: registered.id,
        branchName: 'feat/escape-bad',
        worktreeRoot: path.join(allowedDir, '..', 'outside'),
      }),
    ).rejects.toThrow(SecurityViolationError);
  });
});
