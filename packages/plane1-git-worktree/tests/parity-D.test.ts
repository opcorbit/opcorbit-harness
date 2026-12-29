import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

function git(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync(
    'git',
    [
      '--no-optional-locks',
      '-c', 'core.fsmonitor=false',
      '-c', 'filter.previewprobe.clean=',
      '-c', 'filter.previewprobe.required=false',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      input,
      env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' },
    },
  );
}

async function seed(repo: string, tag: string): Promise<string> {
  await fs.mkdir(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main', '--template=']);
  await fs.writeFile(path.join(repo, 'tracked file.txt'), `initial ${tag}\n`);
  await fs.writeFile(path.join(repo, 'merge file.txt'), 'merge base\n');
  await fs.writeFile(path.join(repo, '.gitattributes'), 'tracked* filter=previewprobe\n');
  git(repo, ['add', '--', '.']);
  git(repo, [
    '-c', 'user.name=Parity D Fixture',
    '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', 'Synthetic initial snapshot',
  ]);
  return git(repo, ['rev-parse', 'HEAD']).trim();
}

function hash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface SnapshotEntry {
  readonly path: string;
  readonly mode: bigint;
  readonly mtimeNs: bigint;
  readonly size: bigint;
  readonly sha256?: string;
  readonly linkTarget?: string;
}

async function snapshotTree(root: string) {
  const entries: SnapshotEntry[] = [];
  const ctimes = new Map<string, bigint>();
  async function visit(relative: string): Promise<void> {
    const file = path.join(root, relative);
    const info = await fs.lstat(file, { bigint: true });
    const metadata = { path: relative, mode: info.mode, mtimeNs: info.mtimeNs, size: info.size };
    ctimes.set(relative, info.ctimeNs);
    if (info.isSymbolicLink()) {
      entries.push({ ...metadata, linkTarget: await fs.readlink(file) });
    } else if (info.isDirectory()) {
      entries.push(metadata);
      for (const child of (await fs.readdir(file)).sort()) {
        await visit(path.join(relative, child));
      }
    } else {
      entries.push({ ...metadata, sha256: hash(await fs.readFile(file)) });
    }
  }
  await visit('.');
  return { entries, ctimes };
}

async function expectUnchangedFixture(root: string, before: Awaited<ReturnType<typeof snapshotTree>>) {
  const after = await snapshotTree(root);
  const changedCtimes = [...after.ctimes].filter(([file, ctime]) => before.ctimes.get(file) !== ctime);
  if (changedCtimes.length > 0) {
    console.info('Fixture ctime observations', changedCtimes.map(([file, ctime]) => ({
      path: file,
      beforeNs: before.ctimes.get(file)?.toString(),
      afterNs: ctime.toString(),
    })));
  }
  expect(after.entries).toEqual(before.entries);
}

function readGitState(worktree: string) {
  const index = git(worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).slice(0, -1);
  return {
    indexSha256: hash(readFileSync(index)),
    head: git(worktree, ['rev-parse', 'HEAD']),
    namedHead: git(worktree, ['rev-parse', '--symbolic-full-name', 'HEAD']),
    refs: git(worktree, ['show-ref', '--head']),
    worktrees: git(worktree, ['worktree', 'list', '--porcelain', '-z']),
    status: git(worktree, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames']),
  };
}

async function preview(paths: readonly string[]) {
  // Keep the Git control runnable on the fixed source before the preview module exists.
  const modulePath = '../src/import-preview/index.ts';
  const module: typeof import('../src/import-preview/index') =
    await import(/* @vite-ignore */ modulePath);
  return module.previewImport(paths);
}

describe('Parity D: read-only Git import preview', () => {
  let root: string;
  let alpha: string;
  let beta: string;
  let alphaHead: string;
  let betaHead: string;
  let dirty: string;
  let duplicateBranch: string;
  let betaAttached: string;
  let detached: string;
  let missing: string;
  let alias: string;
  let unregistered: string;
  let absent: string;
  let plain: string;
  let newFile: string;

  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'opcorbit-parity-d-')));
    alpha = path.join(root, 'alpha', 'Same project');
    beta = path.join(root, 'beta', 'Same project');
    dirty = path.join(root, 'dirty worktree \nwith spaces');
    duplicateBranch = path.join(root, 'second checkout');
    betaAttached = path.join(root, 'beta attached');
    detached = path.join(root, 'detached');
    missing = path.join(root, 'missing registered worktree');
    alias = path.join(root, 'alias to alpha');
    unregistered = path.join(root, 'unregistered directory');
    absent = path.join(root, 'unknown path');
    plain = path.join(root, 'plain directory');
    newFile = 'new folder/untracked file\n.txt';

    alphaHead = await seed(alpha, 'alpha');
    betaHead = await seed(beta, 'beta');
    git(alpha, ['worktree', 'add', '-qb', 'shared/topic', dirty]);
    git(alpha, ['worktree', 'add', '-qf', duplicateBranch, 'shared/topic']);
    git(beta, ['worktree', 'add', '-qb', 'shared/topic', betaAttached]);
    git(alpha, ['worktree', 'add', '-q', '--detach', detached, alphaHead]);
    git(alpha, ['worktree', 'add', '-qb', 'gone', missing]);
    await fs.rm(missing, { recursive: true });
    await fs.symlink(alpha, alias, 'junction');
    await fs.mkdir(plain);
    await fs.mkdir(unregistered);
    await fs.copyFile(path.join(betaAttached, '.git'), path.join(unregistered, '.git'));

    await fs.writeFile(path.join(dirty, 'tracked file.txt'), 'staged\n');
    git(dirty, ['add', '--', 'tracked file.txt']);
    await fs.writeFile(path.join(dirty, 'tracked file.txt'), 'unstaged\n');
    await fs.mkdir(path.join(dirty, 'new folder'));
    await fs.writeFile(path.join(dirty, newFile), 'untracked\n');

    const baseBlob = git(alpha, ['rev-parse', 'HEAD:merge file.txt']).trim();
    const otherBlob = git(alpha, ['rev-parse', 'HEAD:tracked file.txt']).trim();
    git(dirty, ['update-index', '--index-info'], [
      `0 ${'0'.repeat(baseBlob.length)}\tmerge file.txt`,
      `100644 ${baseBlob} 1\tmerge file.txt`,
      `100644 ${otherBlob} 2\tmerge file.txt`,
      `100644 ${baseBlob} 3\tmerge file.txt`,
      '',
    ].join('\n'));

    const fsmonitor = path.join(root, 'fixture-fsmonitor.sh');
    await fs.writeFile(fsmonitor, '#!/bin/sh\nprintf ran > preview-fsmonitor-ran\n', { mode: 0o755 });
    git(alpha, ['config', 'core.fsmonitor', fsmonitor]);
    git(alpha, ['config', 'filter.previewprobe.clean', 'printf ran > preview-filter-ran; cat']);
    git(alpha, ['config', 'filter.previewprobe.required', 'true']);
  });

  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it('agrees with the Git control for two real synthetic repositories', () => {
    expect(alphaHead).toMatch(/^[0-9a-f]{40,64}$/);
    expect(betaHead).not.toBe(alphaHead);
    const alphaGit = readGitState(alpha);
    expect(alphaGit.worktrees).toContain(`worktree ${dirty}\0HEAD ${alphaHead}\0branch refs/heads/shared/topic\0`);
    expect(alphaGit.worktrees).toContain(`worktree ${missing}\0HEAD ${alphaHead}\0branch refs/heads/gone\0prunable `);
    expect(readGitState(dirty).status.split('\0').filter(Boolean).sort()).toEqual([
      `?? ${newFile}`, 'MM tracked file.txt', 'UU merge file.txt',
    ]);
    expect(readGitState(betaAttached).status).toBe('');
    expect(readGitState(betaAttached).head.trim()).toBe(betaHead);
  });

  it('previews exact paths, heads, file states and one repo-scoped branch conflict', async () => {
    const result = await preview([dirty, alias, alpha, beta, betaAttached, beta]);
    expect(result.issues).toEqual([]);
    expect(result.projects.map(({ name, path: projectPath, gitCommonDir }) => ({
      name, path: projectPath, gitCommonDir,
    }))).toEqual([
      { name: 'Same project', path: alpha, gitCommonDir: path.join(alpha, '.git') },
      { name: 'Same project', path: beta, gitCommonDir: path.join(beta, '.git') },
    ]);

    const alphaWorktrees = result.projects.find((project) => project.path === alpha)?.worktrees;
    const betaWorktrees = result.projects.find((project) => project.path === beta)?.worktrees;
    expect(alphaWorktrees).toHaveLength(5);
    expect(betaWorktrees).toHaveLength(2);
    expect(alphaWorktrees?.find((tree) => tree.path === alpha)).toEqual({
      path: alpha,
      head: { kind: 'branch', branch: 'main', oid: alphaHead },
      status: { kind: 'clean' },
    });
    expect(alphaWorktrees?.find((tree) => tree.path === dirty)).toEqual({
      path: dirty,
      head: { kind: 'branch', branch: 'shared/topic', oid: alphaHead },
      status: {
        kind: 'dirty',
        changes: [
          { path: 'merge file.txt', xy: 'UU', kind: 'conflicted' },
          { path: 'tracked file.txt', xy: 'MM', kind: 'tracked' },
          { path: newFile, xy: '??', kind: 'untracked' },
        ],
      },
    });
    expect(alphaWorktrees?.find((tree) => tree.path === detached)).toEqual({
      path: detached,
      head: { kind: 'detached', branch: null, oid: alphaHead },
      status: { kind: 'clean' },
    });
    expect(betaWorktrees?.find((tree) => tree.path === betaAttached)).toEqual({
      path: betaAttached,
      head: { kind: 'branch', branch: 'shared/topic', oid: betaHead },
      status: { kind: 'clean' },
    });
    expect(result.branchConflicts).toEqual([
      { projectPath: alpha, branch: 'shared/topic', worktreePaths: [dirty, duplicateBranch].sort() },
    ]);
  });

  it('preserves missing checkout metadata and deduplicates invalid inputs', async () => {
    const nested = path.join(dirty, 'new folder');
    const regularFile = path.join(alpha, 'tracked file.txt');
    const result = await preview([absent, path.join(absent, '.'), plain, nested, regularFile, alpha, missing]);
    expect(result.issues).toEqual([
      { path: absent, reason: 'missing' },
      { path: plain, reason: 'not-worktree' },
      { path: nested, reason: 'not-worktree' },
      { path: regularFile, reason: 'not-worktree' },
      { path: missing, reason: 'missing' },
    ]);
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]?.worktrees.find((tree) => tree.path === missing)).toEqual({
      path: missing,
      head: { kind: 'branch', branch: 'gone', oid: alphaHead },
      status: { kind: 'missing' },
    });
  });

  it('rejects a directory with a copied .git pointer that Git never registered', async () => {
    expect(git(unregistered, ['rev-parse', '--is-inside-work-tree']).trim()).toBe('true');
    for (const inputs of [[unregistered, beta], [beta, unregistered]]) {
      const result = await preview(inputs);
      expect(result.issues).toEqual([{ path: unregistered, reason: 'not-worktree' }]);
      expect(result.projects.map((project) => project.path)).toEqual([beta]);
      expect(result.projects[0]?.worktrees.some((tree) => tree.path === unregistered)).toBe(false);
    }
  });

  it.each([
    { variant: 'different branches', suffix: 'different', sameBranch: false },
    { variant: 'the same branch', suffix: 'same', sameBranch: true },
  ])('rejects a moved worktree at another registration with $variant and the same HEAD', async ({ suffix, sameBranch }) => {
    const scenario = path.join(root, `manual move ${suffix}`);
    const oldPath = path.join(scenario, 'review checkout');
    const nextPath = path.join(scenario, 'next checkout');
    const movedPath = path.join(scenario, 'review aside');
    const reviewBranch = `topic/review-${suffix}`;
    const nextBranch = sameBranch ? reviewBranch : `topic/next-${suffix}`;
    const marker = 'next checkout marker.txt';

    await fs.mkdir(scenario);
    git(alpha, ['worktree', 'add', '-qb', reviewBranch, oldPath]);
    const nextArgs = sameBranch ? ['--force', nextPath, nextBranch] : ['-b', nextBranch, nextPath];
    git(alpha, ['worktree', 'add', '-q', ...nextArgs]);
    const reviewPrivateDir = git(oldPath, ['rev-parse', '--absolute-git-dir']).slice(0, -1);
    const nextPrivateDir = git(nextPath, ['rev-parse', '--absolute-git-dir']).slice(0, -1);
    expect(reviewPrivateDir).not.toBe(nextPrivateDir);
    expect(git(oldPath, ['rev-parse', 'HEAD']).trim()).toBe(alphaHead);
    expect(git(nextPath, ['rev-parse', 'HEAD']).trim()).toBe(alphaHead);

    const control = await preview([alpha, oldPath]);
    expect(control.issues).toEqual([]);
    expect(control.projects[0]?.worktrees.find((tree) => tree.path === oldPath)?.status).toEqual({ kind: 'clean' });

    await fs.rename(oldPath, movedPath);
    await fs.rename(nextPath, oldPath);
    try {
      await fs.writeFile(path.join(oldPath, marker), 'belongs to the next checkout\n');
      expect(git(oldPath, ['rev-parse', '--absolute-git-dir']).slice(0, -1)).toBe(nextPrivateDir);
      expect(git(oldPath, ['symbolic-ref', 'HEAD']).trim()).toBe(`refs/heads/${nextBranch}`);
      expect(git(oldPath, ['rev-parse', 'HEAD']).trim()).toBe(alphaHead);
      const nextBacklink = await fs.readFile(path.join(nextPrivateDir, 'gitdir'), 'utf8');
      expect(path.resolve(nextPrivateDir, nextBacklink.slice(0, -1))).toBe(path.join(nextPath, '.git'));
      const beforeGit = [alpha, oldPath].map(readGitState);
      expect(beforeGit[0]?.worktrees).toContain(
        `worktree ${oldPath}\0HEAD ${alphaHead}\0branch refs/heads/${reviewBranch}\0`,
      );
      const beforeFiles = await snapshotTree(root);

      const result = await preview([alpha, oldPath]);
      const inputAlone = await preview([oldPath]);

      await expectUnchangedFixture(root, beforeFiles);
      expect([alpha, oldPath].map(readGitState)).toEqual(beforeGit);
      expect(result.projects).toHaveLength(1);
      const worktrees = result.projects[0]?.worktrees ?? [];
      expect.soft(result.issues).toEqual([{ path: oldPath, reason: 'identity-mismatch' }]);
      expect(worktrees.find((tree) => tree.path === oldPath)).toEqual({
        path: oldPath,
        head: { kind: 'branch', branch: reviewBranch, oid: alphaHead },
        status: { kind: 'unavailable', reason: 'identity-mismatch' },
      });
      expect(worktrees.find((tree) => tree.path === nextPath)?.status).toEqual({ kind: 'missing' });
      expect(worktrees.flatMap(({ status }) => status.kind === 'dirty' ? status.changes.map((change) => change.path) : []))
        .not.toContain(marker);
      expect(inputAlone).toEqual({
        projects: [],
        issues: [{ path: oldPath, reason: 'identity-mismatch' }],
        branchConflicts: [],
      });
    } finally {
      await fs.rename(oldPath, nextPath);
      await fs.rename(movedPath, oldPath);
      git(alpha, ['worktree', 'remove', '--force', nextPath]);
      git(alpha, ['worktree', 'remove', oldPath]);
    }
  }, 15_000);

  it('is repeatable and leaves fixture files, indexes, refs and worktree registration unchanged', async () => {
    const livePaths = [alpha, dirty, duplicateBranch, detached, beta, betaAttached];
    const beforeGit = livePaths.map(readGitState);
    const beforeFiles = await snapshotTree(root);
    const wanted = await preview([alpha, beta]);
    expect(wanted.projects).toHaveLength(2);

    vi.stubEnv('GIT_DIR', path.join(beta, '.git'));
    vi.stubEnv('GIT_WORK_TREE', beta);
    vi.stubEnv('GIT_INDEX_FILE', path.join(beta, '.git', 'index'));
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.fsmonitor');
    vi.stubEnv('GIT_CONFIG_VALUE_0', path.join(root, 'fixture-fsmonitor.sh'));
    const repeated = await preview([alpha, beta]);
    vi.unstubAllEnvs();

    expect(repeated).toEqual(wanted);
    await expectUnchangedFixture(root, beforeFiles);
    expect(livePaths.map(readGitState)).toEqual(beforeGit);
  });
});
