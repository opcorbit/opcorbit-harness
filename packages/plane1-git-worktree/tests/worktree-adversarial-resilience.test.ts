import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultProcessRunner,
  DiffReviewEngine,
  InMemoryGitWorktreeRepository,
  RepoRegistry,
  WorktreeManager,
  type CreateWorktreeInput,
  type ProcessRunner,
  type RepoRecord,
} from '../src/index';

const trackedFile = 'tracked.txt';
const outsideFile = 'sentinel.txt';
const seedContent = 'committed fixture\n';
const outsideContent = 'outside fixture unchanged\n';
const commitTime = '2025-01-01T00:00:00Z';
const invalidNames = [
  ['upload-pack option', '--upload-pack'],
  ['config option', '-c'],
  ['traversal', '../outside'],
  ['double dot', 'review..draft'],
  ['reflog syntax', 'review@{1}'],
  ['space', 'review draft'],
  ['BiDi override', 'review\u202Edraft'],
  ['NUL', 'review\0draft'],
  ['newline', 'review\ndraft'],
  ['control', 'review\x1fdraft'],
] as const;

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('real Git worktree isolation and recovery', () => {
  let fixtureDir = '';
  let allowed: string;
  let outside: string;
  let worktreeRoot: string;
  let env: NodeJS.ProcessEnv;
  let repository: InMemoryGitWorktreeRepository;
  let repo: RepoRecord;
  let manager: WorktreeManager;
  let beforeGit: ((args: readonly string[]) => Promise<void>) | undefined;
  const calls: Array<readonly string[]> = [];

  const runner: ProcessRunner = {
    async run(command, args, options) {
      calls.push(args);
      await beforeGit?.(args);
      return defaultProcessRunner.run(command, args, { ...options, env });
    },
  };

  async function git(cwd: string, ...args: string[]) {
    const result = await defaultProcessRunner.run('git', args, { cwd, env });
    if (result.exitCode !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    }
    return result.stdout;
  }

  function create(input: Partial<CreateWorktreeInput> = {}) {
    return manager.createWorktree({
      repoId: repo.id,
      branchName: 'review/one',
      worktreeRoot,
      ...input,
    });
  }

  async function gitWorktreePaths() {
    const porcelain = await git(repo.rootPath, 'worktree', 'list', '--porcelain', '-z');
    return porcelain.split('\0')
      .filter((field) => field.startsWith('worktree '))
      .map((field) => field.slice('worktree '.length))
      .sort();
  }

  async function branches() {
    const refs = await git(repo.rootPath, 'for-each-ref', '--format=%(refname)', 'refs/heads/');
    return refs.trim().split('\n');
  }

  async function expectOutsideUntouched() {
    expect(await fs.readdir(outside)).toEqual([outsideFile]);
    expect(await fs.readFile(path.join(outside, outsideFile), 'utf8')).toBe(outsideContent);
  }

  async function expectNoGitChanges() {
    expect(await gitWorktreePaths()).toEqual([repo.rootPath]);
    expect(await branches()).toEqual(['refs/heads/main']);
    expect(await repository.listWorktreesByRepo(repo.id, { includeInactive: true })).toEqual([]);
  }

  beforeEach(async () => {
    fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), 'plane1-worktree-resilience-'));
    fixtureDir = await fs.realpath(fixtureDir);
    allowed = path.join(fixtureDir, 'allowed');
    outside = path.join(fixtureDir, 'outside');
    const repoPath = path.join(allowed, 'repo');
    worktreeRoot = path.join(allowed, 'worktree pool');
    const config = path.join(fixtureDir, 'empty.gitconfig');
    await Promise.all([
      fs.mkdir(repoPath, { recursive: true }),
      fs.mkdir(worktreeRoot, { recursive: true }),
      fs.mkdir(outside),
      fs.writeFile(config, ''),
    ]);
    await fs.writeFile(path.join(outside, outsideFile), outsideContent);
    env = {
      ...Object.fromEntries(Object.keys(process.env)
        .filter((name) => name.startsWith('GIT_'))
        .map((name) => [name, undefined])),
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: config,
      GIT_ALLOW_PROTOCOL: '',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_AUTHOR_DATE: commitTime,
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_DATE: commitTime,
    };
    await git(repoPath, 'init', '--quiet', '--template=', '--initial-branch=main');
    await fs.writeFile(path.join(repoPath, trackedFile), seedContent);
    await git(repoPath, 'add', '--', trackedFile);
    await git(repoPath, 'commit', '--quiet', '-m', 'fixture');
    repository = new InMemoryGitWorktreeRepository();
    const options = { repository, runner, allowedBaseDirs: [allowed] };
    repo = await new RepoRegistry(options).registerRepo({ rootPath: repoPath });
    manager = new WorktreeManager(options);
    calls.length = 0;
  });

  afterEach(async () => {
    beforeGit = undefined;
    vi.useRealTimers();
    await fs.rm(fixtureDir, { recursive: true, force: true });
  });

  it.each(invalidNames)('rejects %s in branch, base ref and worktree slug before Git', async (_, input) => {
    await expect(create({ branchName: input })).rejects.toMatchObject({ code: 'INVALID_GIT_REF' });
    await expect(create({ baseRef: input })).rejects.toMatchObject({ code: 'INVALID_GIT_REF' });
    await expect(create({ worktreeName: input })).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' });
    expect(calls).toEqual([]);
    expect(await fs.readdir(worktreeRoot)).toEqual([]);
    await expectNoGitChanges();
    await expectOutsideUntouched();
  });

  it('rejects traversal, out-of-bounds absolute paths, and absolute directory slugs', async () => {
    // String assembly preserves the raw traversal segment for the API.
    const traversal = [allowed, '..', 'outside'].join(path.sep);
    await expect(create({ worktreeRoot: traversal })).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' });
    for (const worktreePath of [outside, path.join(outside, 'missing', 'child')]) {
      await expect(create({ worktreeRoot: worktreePath })).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' });
    }
    await expect(create({ worktreeName: outside })).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' });
    for (const worktreePath of [traversal, outside]) {
      await expect(manager.removeWorktree({ worktreePath, repoPath: repo.rootPath, force: true }))
        .rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' });
    }
    expect(calls).toEqual([]);
    expect(await fs.readdir(worktreeRoot)).toEqual([]);
    await expectNoGitChanges();
    await expectOutsideUntouched();
  });

  it.each([
    ['NUL', '\0'],
    ['newline', '\n'],
    ['control', '\x1f'],
  ])('rejects %s in root and removal paths before Git', async (_, character) => {
    const worktreePath = path.join(worktreeRoot, `bad${character}path`);
    await expect(create({ worktreeRoot: worktreePath }))
      .rejects.toMatchObject({ code: 'SECURITY_VIOLATION' });
    await expect(manager.removeWorktree({ worktreePath, repoPath: repo.rootPath, force: true }))
      .rejects.toMatchObject({ code: 'SECURITY_VIOLATION' });
    expect(calls).toEqual([]);
    expect(await fs.readdir(worktreeRoot)).toEqual([]);
    await expectNoGitChanges();
    await expectOutsideUntouched();
  });

  it('rejects a linked root, a linked ancestor, and occupied or dangling target links', async () => {
    const link = path.join(allowed, 'linked-root');
    await fs.symlink(outside, link, 'dir');
    const existing = path.join(worktreeRoot, 'occupied');
    const dangling = path.join(worktreeRoot, 'dangling');
    await fs.symlink(outside, existing, 'dir');
    await fs.symlink(path.join(outside, 'missing'), dangling, 'dir');

    for (const worktreePath of [link, path.join(link, 'missing', 'child')]) {
      await expect(create({ worktreeRoot: worktreePath })).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' });
    }
    for (const worktreeName of ['occupied', 'dangling']) {
      await expect(create({ worktreeName })).rejects.toMatchObject({ code: 'WORKTREE_ALREADY_EXISTS' });
    }
    await expect(manager.removeWorktree({ worktreePath: existing, force: true }))
      .rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' });
    expect(calls).toEqual([]);
    expect(await fs.readlink(existing)).toBe(outside);
    expect(await fs.readlink(dangling)).toBe(path.join(outside, 'missing'));
    await expectNoGitChanges();
    await expectOutsideUntouched();
  });

  it('omits links to outside files from real untracked previews', async () => {
    const wt = await create();
    const engine = new DiffReviewEngine({ repository, runner, allowedBaseDirs: [allowed] });
    await fs.symlink(path.join(outside, outsideFile), path.join(wt.worktreePath, 'linked.txt'));
    await fs.writeFile(path.join(wt.worktreePath, 'untracked.txt'), 'local preview\n');
    expect(await git(wt.worktreePath, 'ls-files', '--others', '--exclude-standard', '-z'))
      .toBe('linked.txt\0untracked.txt\0');
    const diff = await engine.getWorktreeDiff(wt.worktreePath);
    expect(diff.map((file) => file.filePath)).toEqual(['untracked.txt']);
    expect(diff[0]?.hunks[0]?.lines[0]?.content).toBe('local preview');
    await expectOutsideUntouched();
  });

  it('has one winner for a burst of same-branch and same-directory creates and removes', async () => {
    const target = path.join(worktreeRoot, 'review-one');
    const creates = await Promise.allSettled(Array.from({ length: 8 }, () => create()));
    const winners = creates.filter((outcome) => outcome.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    for (const outcome of creates.filter((item) => item.status === 'rejected')) {
      expect(outcome.reason).toMatchObject({ code: 'WORKTREE_ALREADY_EXISTS' });
    }
    const wt = winners[0]!.value;
    expect(wt).toMatchObject({ worktreePath: target, status: 'active' });
    expect(await repository.listWorktreesByRepo(repo.id)).toEqual([wt]);
    expect(await gitWorktreePaths()).toEqual([repo.rootPath, target]);
    expect(await fs.readdir(path.join(repo.gitDir, 'worktrees'))).toEqual(['review-one']);
    expect(await branches()).toEqual(['refs/heads/main', 'refs/heads/review/one']);

    const alias = path.join(allowed, 'pool-alias');
    await fs.symlink(worktreeRoot, alias, 'dir');
    const secondManager = new WorktreeManager({ repository, runner, allowedBaseDirs: [allowed] });
    const removes = await Promise.allSettled(Array.from({ length: 8 }, (_, index) => {
      const client = index % 2 === 0 ? manager : secondManager;
      const worktreePath = index % 2 === 0 ? target : path.join(alias, 'review-one');
      return client.removeWorktree({ worktreePath, repoPath: repo.rootPath, deleteBranch: true });
    }));
    expect(removes.filter((outcome) => outcome.status === 'fulfilled').map((outcome) => outcome.value))
      .toEqual([expect.objectContaining({ worktreePath: target, removed: true, branchDeleted: true })]);
    for (const outcome of removes.filter((item) => item.status === 'rejected')) {
      expect(outcome.reason).toMatchObject({ code: 'WORKTREE_NOT_FOUND' });
    }
    expect(await gitWorktreePaths()).toEqual([repo.rootPath]);
    expect(await branches()).toEqual(['refs/heads/main']);
    expect(await fs.readdir(worktreeRoot)).toEqual([]);
    expect(await repository.getWorktreeById(wt.id)).toMatchObject({ status: 'removed' });
    expect(await repository.listWorktreesByRepo(repo.id)).toEqual([]);
  });

  it('admits only one checkout of an existing branch across different directories', async () => {
    await git(repo.rootPath, 'branch', 'review/one');
    const creates = await Promise.allSettled(Array.from({ length: 8 }, (_, index) =>
      create({ worktreeName: `slot-${index}` }),
    ));
    const winners = creates.filter((outcome) => outcome.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    for (const outcome of creates.filter((item) => item.status === 'rejected')) {
      expect(outcome.reason).toMatchObject({ code: 'GIT_COMMAND_FAILED' });
    }
    const wt = winners[0]!.value;
    expect(await gitWorktreePaths()).toEqual([repo.rootPath, wt.worktreePath]);
    expect(await fs.readdir(worktreeRoot)).toEqual([path.basename(wt.worktreePath)]);
    expect(await repository.listWorktreesByRepo(repo.id)).toEqual([wt]);
  });

  it('queues recreation of the same directory behind removal', async () => {
    const wt = await create();
    await expect(create({ branchName: 'review/other', worktreeName: 'review-one' }))
      .rejects.toMatchObject({ code: 'WORKTREE_ALREADY_EXISTS' });
    const ready = signal();
    const release = signal();
    beforeGit = async (args) => {
      if (args.includes('worktree') && args.includes('remove')) {
        ready.resolve();
        await release.promise;
      }
    };
    const removal = manager.removeWorktree({ worktreePath: wt.worktreePath });
    let replacement: ReturnType<typeof create>;
    try {
      await Promise.race([
        ready.promise,
        removal.then(() => { throw new Error('Removal did not reach its Git boundary'); }),
      ]);
      replacement = create();
    } finally {
      release.resolve();
    }
    const [removed, recreated] = await Promise.all([removal, replacement]);
    expect(removed).toMatchObject({ worktreePath: wt.worktreePath, removed: true, branchDeleted: false });
    expect(recreated).toMatchObject({ worktreePath: wt.worktreePath, status: 'active', headSha: wt.headSha });
    expect(recreated.id).not.toBe(wt.id);
    expect(await branches()).toEqual(['refs/heads/main', 'refs/heads/review/one']);
    expect(await repository.listWorktreesByRepo(repo.id)).toEqual([recreated]);
    expect(await gitWorktreePaths()).toEqual([repo.rootPath, wt.worktreePath]);
  });

  it.each([
    { kind: 'unstaged', file: trackedFile, status: ' M' },
    { kind: 'staged', file: trackedFile, status: 'M ' },
    { kind: 'untracked', file: 'draft.txt', status: '??' },
  ])('preserves $kind data and Git state when removal is refused', async ({ kind, file, status }) => {
    const wt = await create();
    const diskPath = path.join(wt.worktreePath, file);
    const content = 'local changes\n';
    await fs.writeFile(diskPath, content);
    if (kind === 'staged') await git(wt.worktreePath, 'add', '--', file);
    const porcelain = `${status} ${file}`;
    await expect(manager.removeWorktree({ worktreePath: wt.worktreePath, deleteBranch: true }))
      .rejects.toMatchObject({ code: 'DIRTY_WORKTREE', dirtyCount: 1, dirtyFiles: [porcelain] });
    expect(calls.some((args) => args.includes('remove'))).toBe(false);
    expect(await fs.readFile(diskPath, 'utf8')).toBe(content);
    expect(await git(wt.worktreePath, 'status', '--porcelain=v1', '-uall')).toBe(`${porcelain}\n`);
    expect(await gitWorktreePaths()).toEqual([repo.rootPath, wt.worktreePath]);
    expect(await repository.getWorktreeById(wt.id)).toEqual(wt);
  });

  it('uses Git’s dirty check when a new file arrives after the manager status check', async () => {
    const wt = await create();
    const draft = path.join(wt.worktreePath, 'late.txt');
    beforeGit = async (args) => {
      if (args.includes('worktree') && args.includes('remove')) {
        await fs.writeFile(draft, 'late write\n', { flag: 'wx' });
      }
    };
    await expect(manager.removeWorktree({ worktreePath: wt.worktreePath, deleteBranch: true }))
      .rejects.toMatchObject({
        code: 'GIT_COMMAND_FAILED',
        stderr: expect.stringMatching(/modified or untracked|untracked or modified/),
      });
    expect(await fs.readFile(draft, 'utf8')).toBe('late write\n');
    expect(await gitWorktreePaths()).toEqual([repo.rootPath, wt.worktreePath]);
    expect(await branches()).toEqual(['refs/heads/main', 'refs/heads/review/one']);
    expect(await repository.getWorktreeById(wt.id)).toEqual(wt);
  });

  it('persists completed removal when a concurrent Git ref lock blocks branch cleanup', async () => {
    const wt = await create();
    const branchRef = `refs/heads/${wt.branchName}`;
    const writer = spawn('git', ['update-ref', '--stdin'], {
      cwd: repo.rootPath,
      env: { PATH: process.env.PATH, ...env },
      stdio: ['pipe', 'pipe', 'inherit'],
      timeout: 10_000,
    });
    const writerClosed = once(writer, 'close');
    const replies = createInterface({ input: writer.stdout })[Symbol.asyncIterator]();
    try {
      writer.stdin.write(`start\nupdate ${branchRef} ${wt.headSha} ${wt.headSha}\nprepare\n`);
      expect(await replies.next()).toMatchObject({ value: 'start: ok' });
      expect(await replies.next()).toMatchObject({ value: 'prepare: ok' });
      await expect(manager.removeWorktree({ worktreePath: wt.worktreePath, deleteBranch: true }))
        .rejects.toMatchObject({ code: 'GIT_COMMAND_FAILED', stderr: expect.stringMatching(/\.lock/) });
      expect(await gitWorktreePaths()).toEqual([repo.rootPath]);
      expect(await fs.readdir(worktreeRoot)).toEqual([]);
      expect(await branches()).toEqual(['refs/heads/main', branchRef]);
      expect(await repository.getWorktreeById(wt.id)).toMatchObject({ status: 'removed' });
    } finally {
      writer.stdin.end('abort\n');
      expect(await writerClosed).toEqual([0, null]);
    }

    const retry = await create();
    expect(retry).toMatchObject({ worktreePath: wt.worktreePath, headSha: wt.headSha, status: 'active' });
    await expect(manager.removeWorktree({ worktreePath: retry.worktreePath, deleteBranch: true }))
      .resolves.toMatchObject({ removed: true, branchDeleted: true });
    expect(await branches()).toEqual(['refs/heads/main']);
    expect(await repository.listWorktreesByRepo(repo.id)).toEqual([]);
  }, 15_000);

  it('reconciles orphaned worktrees and preserves locks until explicitly unlocked', async () => {
    const offsetDays = Number(process.env.OPCORBIT_TIME_TRAVEL_DAYS ?? 0);
    const offset = offsetDays * 86_400_000;
    expect(Math.abs(Date.now() - (performance.timeOrigin + performance.now()) - offset))
      .toBeLessThan(5_000);
    vi.useFakeTimers({ toFake: ['Date'] });
    const createdAt = '2025-01-01T00:00:00.000Z';
    const firstPruneAt = '2026-02-05T00:00:00.000Z';
    const nextPruneAt = '2026-02-06T00:00:00.000Z';
    vi.setSystemTime(createdAt);

    const orphan = await create({ branchName: 'review/orphan' });
    const locked = await create({ branchName: 'review/locked' });
    const live = await create({ branchName: 'review/live' });
    expect(orphan.createdAt).toBe(createdAt);
    expect(await git(live.worktreePath, 'show', '-s', '--format=%ct', 'HEAD'))
      .toBe(`${Date.parse(commitTime) / 1_000}\n`);
    const lockReason = 'initializing';
    await git(repo.rootPath, 'worktree', 'lock', '--reason', lockReason, '--', locked.worktreePath);
    const adminDir = (await git(locked.worktreePath, 'rev-parse', '--absolute-git-dir')).trim();
    const lockFile = path.join(adminDir, 'locked');
    const old = new Date(createdAt);
    await fs.utimes(lockFile, old, old);
    await fs.rm(orphan.worktreePath, { recursive: true });
    await fs.rm(locked.worktreePath, { recursive: true });

    vi.setSystemTime(firstPruneAt);
    const first = await manager.pruneWorktrees(repo.rootPath);
    expect(first.prunedCount).toBe(1);
    expect(first.remainingWorktrees.find((item) => item.worktreeId === locked.id))
      .toMatchObject({ isLocked: true, lockReason });
    expect(await repository.getWorktreeById(orphan.id))
      .toMatchObject({ status: 'pruned', removedAt: firstPruneAt });
    expect(await repository.getWorktreeById(locked.id)).toMatchObject({ status: 'active', removedAt: null });
    expect((await fs.readFile(lockFile, 'utf8')).trim()).toBe(lockReason);

    // A confirmed abandoned lock requires an explicit Git unlock.
    await git(repo.rootPath, 'worktree', 'unlock', '--', locked.worktreePath);
    vi.setSystemTime(nextPruneAt);
    const second = await manager.pruneWorktrees(repo.rootPath);
    expect(second.prunedCount).toBe(1);
    await expect(fs.stat(adminDir)).rejects.toMatchObject({ code: 'ENOENT' });
    const pruned = await repository.getWorktreeById(locked.id);
    expect(pruned).toMatchObject({ status: 'pruned', removedAt: nextPruneAt });
    const third = await manager.pruneWorktrees(repo.rootPath);
    expect(third.prunedEntries).toEqual([]);
    expect(third.prunedCount).toBe(0);
    expect(await repository.getWorktreeById(locked.id)).toEqual(pruned);
    expect(await gitWorktreePaths()).toEqual([repo.rootPath, live.worktreePath]);
    expect(await repository.listWorktreesByRepo(repo.id)).toMatchObject([{ id: live.id, status: 'active' }]);
    expect(await fs.readFile(path.join(live.worktreePath, trackedFile), 'utf8')).toBe(seedContent);

    const recovered = await create({ branchName: locked.branchName });
    expect(recovered).toMatchObject({
      worktreePath: locked.worktreePath, status: 'active', createdAt: nextPruneAt, removedAt: null,
    });
    expect(await git(recovered.worktreePath, 'branch', '--show-current')).toBe(`${locked.branchName}\n`);
  });

  it('serializes cross-directory branch creation behind removal with branch deletion', async () => {
    const slotA = await create({ branchName: 'review/one', worktreeName: 'slot-a' });
    const slotBPath = path.join(worktreeRoot, 'slot-b');
    const deleteReady = signal();
    const deleteRelease = signal();
    let deleteReleased = false;
    let createReachedGitDuringDelete = false;
    beforeGit = async (args) => {
      if (args.includes('branch') && args.includes('-d')) {
        deleteReady.resolve();
        await deleteRelease.promise;
        return;
      }
      if (!deleteReleased && (args.includes('show-ref') || (args.includes('worktree') && args.includes('add')))) {
        createReachedGitDuringDelete = true;
      }
    };

    const removal = manager.removeWorktree({
      worktreePath: slotA.worktreePath,
      deleteBranch: true,
    });
    let recreation: ReturnType<typeof create>;
    try {
      await Promise.race([
        deleteReady.promise,
        removal.then(() => { throw new Error('Removal did not reach branch delete boundary'); }),
      ]);
      recreation = create({ branchName: 'review/one', worktreeName: 'slot-b' });
      for (let i = 0; i < 8; i += 1) {
        await fs.realpath(worktreeRoot);
      }
    } finally {
      deleteReleased = true;
      deleteRelease.resolve();
    }

    const [removed, recreated] = await Promise.all([removal, recreation]);
    expect(createReachedGitDuringDelete).toBe(false);
    expect(removed).toMatchObject({
      worktreePath: slotA.worktreePath,
      removed: true,
      branchDeleted: true,
      deletedBranchName: 'review/one',
    });
    expect(recreated).toMatchObject({
      worktreePath: slotBPath,
      branchName: 'review/one',
      status: 'active',
      headSha: slotA.headSha,
    });
    expect(await repository.getWorktreeById(slotA.id)).toMatchObject({ status: 'removed' });
    expect(await repository.listWorktreesByRepo(repo.id)).toEqual([recreated]);
    expect(await gitWorktreePaths()).toEqual([repo.rootPath, slotBPath]);
    expect(await branches()).toEqual(['refs/heads/main', 'refs/heads/review/one']);
    expect(await git(slotBPath, 'branch', '--show-current')).toBe('review/one\n');
  });

  it('preserves a worktree created concurrently during pruneWorktrees listWorktrees window', async () => {
    const orphan = await create({ branchName: 'review/orphan' });
    const live = await create({ branchName: 'review/live' });
    await fs.rm(orphan.worktreePath, { recursive: true });

    const inListWindow = signal();
    const releaseListWindow = signal();
    let pausedOnce = false;
    beforeGit = async (args) => {
      if (!pausedOnce && args.includes('status')) {
        pausedOnce = true;
        inListWindow.resolve();
        await releaseListWindow.promise;
      }
    };

    const pruning = manager.pruneWorktrees(repo.rootPath);
    let concurrentLive: Awaited<ReturnType<typeof create>>;
    try {
      await Promise.race([
        inListWindow.promise,
        pruning.then(() => { throw new Error('pruneWorktrees did not enter listWorktrees status boundary'); }),
      ]);
      concurrentLive = await create({ branchName: 'review/concurrent-live' });
    } finally {
      releaseListWindow.resolve();
    }

    const result = await pruning;
    expect(result.prunedCount).toBe(1);
    expect(await repository.getWorktreeById(orphan.id)).toMatchObject({ status: 'pruned' });
    expect(await repository.getWorktreeById(live.id)).toMatchObject({ status: 'active', removedAt: null });
    expect(await repository.getWorktreeById(concurrentLive.id)).toMatchObject({
      status: 'active',
      removedAt: null,
    });
    expect(await gitWorktreePaths()).toEqual(
      [repo.rootPath, concurrentLive.worktreePath, live.worktreePath].sort(),
    );
    expect((await repository.listWorktreesByRepo(repo.id)).map((item) => item.id).sort()).toEqual(
      [concurrentLive.id, live.id].sort(),
    );
  });

  it('canonicalizes missing-parent symlink aliases to the same lock key as createWorktree', async () => {
    const realBase = path.join(allowed, 'real-base');
    await fs.mkdir(realBase, { recursive: true });
    const aliasBase = path.join(allowed, 'alias-base');
    await fs.symlink(realBase, aliasBase, 'dir');
    const nestedRoot = path.join(realBase, 'missing-pool');
    const realTarget = path.join(nestedRoot, 'review-one');
    const aliasTarget = path.join(aliasBase, 'missing-pool', 'review-one');

    const listReady = signal();
    const listRelease = signal();
    let listReleased = false;
    let createOverlappedRemoval = false;
    beforeGit = async (args) => {
      if (!listReleased && args.includes('worktree') && args.includes('list')) {
        listReady.resolve();
        await listRelease.promise;
        return;
      }
      if (!listReleased && (args.includes('show-ref') || (args.includes('worktree') && args.includes('add')))) {
        createOverlappedRemoval = true;
      }
    };

    const removal = manager.removeWorktree({
      worktreePath: aliasTarget,
      repoPath: repo.rootPath,
    });
    let creation: ReturnType<typeof create>;
    try {
      await Promise.race([
        listReady.promise,
        removal.then(
          () => { throw new Error('Removal unexpectedly succeeded'); },
          () => { throw new Error('Removal failed before reaching Git list boundary'); },
        ),
      ]);
      creation = create({ worktreeRoot: nestedRoot, branchName: 'review/one' });
      for (let i = 0; i < 64; i += 1) {
        try {
          await fs.realpath(nestedRoot);
          break;
        } catch {
          await fs.realpath(realBase);
        }
      }
      for (let i = 0; i < 8; i += 1) {
        await fs.realpath(nestedRoot);
      }
    } finally {
      listReleased = true;
      listRelease.resolve();
    }

    const [removalOutcome, creationOutcome] = await Promise.allSettled([removal, creation]);
    expect(createOverlappedRemoval).toBe(false);
    expect(removalOutcome).toMatchObject({
      status: 'rejected',
      reason: { code: 'WORKTREE_NOT_FOUND' },
    });
    expect(creationOutcome.status).toBe('fulfilled');
    if (creationOutcome.status !== 'fulfilled') {
      throw creationOutcome.reason;
    }
    expect(creationOutcome.value).toMatchObject({
      worktreePath: realTarget,
      branchName: 'review/one',
      status: 'active',
    });

    // Follow-up removal via the symlinked ancestor while create is paused also serializes cleanly.
    const addReady = signal();
    const addRelease = signal();
    beforeGit = async (args) => {
      if (args.includes('worktree') && args.includes('remove')) {
        addReady.resolve();
        await addRelease.promise;
      }
    };
    const cleanup = manager.removeWorktree({
      worktreePath: aliasTarget,
      repoPath: repo.rootPath,
      deleteBranch: true,
    });
    let followUp: ReturnType<typeof create>;
    try {
      await Promise.race([
        addReady.promise,
        cleanup.then(() => { throw new Error('Alias cleanup did not reach Git remove boundary'); }),
      ]);
      followUp = create({ worktreeRoot: nestedRoot, branchName: 'review/one' });
    } finally {
      addRelease.resolve();
    }

    const [cleaned, recreated] = await Promise.all([cleanup, followUp]);
    expect(cleaned).toMatchObject({ worktreePath: realTarget, removed: true, branchDeleted: true });
    expect(recreated).toMatchObject({ worktreePath: realTarget, status: 'active' });
    expect(await gitWorktreePaths()).toEqual([repo.rootPath, realTarget].sort());
    expect(await repository.listWorktreesByRepo(repo.id)).toEqual([recreated]);
  });

  it.each(['worktree list', 'status'] as const)(
    'serializes cross-directory branch creation behind removal paused at git %s',
    async (stage) => {
      const slotA = await create({ branchName: 'review/one', worktreeName: 'slot-a' });
      const slotBPath = path.join(worktreeRoot, 'slot-b');
      const stageReady = signal();
      const stageRelease = signal();
      let pausedOnce = false;
      let stageReleased = false;
      let createEnteredGitWhilePaused = false;

      beforeGit = async (args) => {
        const matchesStage =
          stage === 'worktree list'
            ? args.includes('worktree') && args.includes('list')
            : args.includes('status');
        if (!pausedOnce && matchesStage) {
          pausedOnce = true;
          stageReady.resolve();
          await stageRelease.promise;
          return;
        }
        if (
          !stageReleased &&
          (args.includes('show-ref') || (args.includes('worktree') && args.includes('add')))
        ) {
          createEnteredGitWhilePaused = true;
        }
      };

      const removal = manager.removeWorktree({
        worktreePath: slotA.worktreePath,
        deleteBranch: false,
      });
      let recreation: ReturnType<typeof create>;
      try {
        await Promise.race([
          stageReady.promise,
          removal.then(() => {
            throw new Error(`Removal did not reach git ${stage} boundary`);
          }),
        ]);
        recreation = create({ branchName: 'review/one', worktreeName: 'slot-b' });
        for (let i = 0; i < 8; i += 1) {
          await fs.realpath(worktreeRoot);
        }
      } finally {
        stageReleased = true;
        stageRelease.resolve();
      }

      const [removed, recreated] = await Promise.all([removal, recreation]);
      expect(createEnteredGitWhilePaused).toBe(false);
      expect(removed).toMatchObject({
        worktreePath: slotA.worktreePath,
        removed: true,
        branchDeleted: false,
      });
      expect(recreated).toMatchObject({
        worktreePath: slotBPath,
        branchName: 'review/one',
        status: 'active',
        headSha: slotA.headSha,
      });
      expect(await repository.getWorktreeById(slotA.id)).toMatchObject({ status: 'removed' });
      expect(await repository.listWorktreesByRepo(repo.id)).toEqual([recreated]);
      expect(await gitWorktreePaths()).toEqual([repo.rootPath, slotBPath].sort());
      expect(await branches()).toEqual(['refs/heads/main', 'refs/heads/review/one']);
      expect(await git(slotBPath, 'branch', '--show-current')).toBe('review/one\n');
    },
  );
});
