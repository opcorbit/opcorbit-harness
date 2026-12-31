import { access, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isPidAlive } from '../../plane1-runtime-guard/src/process-group-supervisor';
import { FileBackedSessionFenceStore, SessionFenceRegistry } from '../../plane1-runtime-guard/src/session-fence';
import { LockfileIntegrityGuard, STAGE01_FORBIDDEN_PATHS } from '../src';
import type { WorkerCommand } from '../src';
import { git } from '../src/m3-executor/lockfile-guard';
import { fileWorker, issue, LocalReviewWip, localGitHarness, poll, sourceTreeChangedPaths, waitRun, writeFiles }
  from './helpers/local-git-harness';
import type { LocalGitHarness } from './helpers/local-git-harness';

async function guardWorktree(fixture: LocalGitHarness, run: (cwd: string, guard: LockfileIntegrityGuard) => Promise<void>) {
  const cwd = join(fixture.root, 'probe');
  await git(fixture.repoPath, ['worktree', 'add', '--detach', cwd, fixture.baseline]);
  try {
    await run(cwd, await LockfileIntegrityGuard.capture(cwd, fixture.baseline));
  } finally {
    await git(fixture.repoPath, ['worktree', 'remove', '--force', cwd]);
  }
}

function processTreeWorker(marker: string, exitNaturally = false): WorkerCommand {
  return { command: process.execPath, args: ['-e', `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const child = spawn(process.execPath, ['-e',
      'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    child.unref();
    process.on('SIGTERM', () => {});
    if (process.argv[2] === 'true') fs.writeFileSync('src/base.ts', 'export const base = 3;\\n');
    fs.writeFileSync(process.argv[1], JSON.stringify({ pids: [process.pid, child.pid],
      port: process.env.PORT, mipPort: process.env.MIP_WORKER_PORT, forbidInstall: process.env.MIP_FORBID_PKG_INSTALL,
      temp: process.env.TMPDIR }));
    if (process.argv[2] === 'false') setInterval(() => {}, 1000);
  `, marker, String(exitNaturally)] };
}

interface ProcessMarker { pids: number[]; port: string; mipPort: string; forbidInstall: string; temp: string }

async function readProcessMarker(marker: string): Promise<ProcessMarker> {
  const record = await poll(async (): Promise<ProcessMarker | null> => {
    try { return JSON.parse(await readFile(marker, 'utf8')); } catch { return null; }
  }, (entry) => entry?.pids.length === 2);
  if (!record) throw new Error('Missing process record');
  return record;
}

describe('M3 real worktrees and dispatch guards', () => {
  it('rejects same-repository reentry while paused and releases the lease after abort', async () => {
    const harness = await localGitHarness();
    const reviews = new LocalReviewWip();
    const options = { reviewWipLimit: 1, reviewWipProvider: reviews };
    const first = harness.service(options);
    const second = harness.service(options);
    try {
      const bootstrap = await harness.plan(first, [issue(1, ['src/base.ts'])]);
      const run = await first.startExecution({ planId: bootstrap.planId });
      expect((await waitRun(first, run.runId)).units[0]?.status).toBe('succeeded');
      const backpressured = await first.startExecution({ planId: bootstrap.planId });
      await poll(() => first.getRun(backpressured.runId), (state) => state?.status === 'paused');
      const overlapping = await harness.plan(second, [issue(2, ['src/base.ts'])]);
      await expect(second.startExecution({ planId: overlapping.planId })).rejects.toThrow('lease');
      expect((await first.getHealth()).activeRunIds).toEqual([backpressured.runId]);
      expect((await first.abortRun({ runId: backpressured.runId, reason: 'test' })).status).toBe('aborted');
      reviews.release();
      const resumed = await second.startExecution({ planId: overlapping.planId });
      expect((await waitRun(second, resumed.runId)).status).toBe('completed');
    } finally {
      for (const service of [first, second]) {
        for (const run of await service.listRuns()) {
          if (run.status === 'running' || run.status === 'paused') {
            await service.abortRun({ runId: run.runId, reason: 'test cleanup' });
          }
        }
      }
      await harness.close();
    }
  });

  it('detects a newly created Stage 01 file, removes the worktree and skips publication', async () => {
    const harness = await localGitHarness();
    try {
      const file = STAGE01_FORBIDDEN_PATHS[0]!;
      const service = harness.service({ resolveWorkerCommand: () => fileWorker({ [file]: 'export {};\n' }) });
      const plan = await harness.plan(service, [issue(1, ['src/base.ts'])]);
      const run = await service.startExecution({ planId: plan.planId });
      expect((await waitRun(service, run.runId)).units[0]).toMatchObject({
        status: 'failed_guard_violation', guardViolation: 'STAGE01_FORBIDDEN_FILE_TOUCHED',
      });
      expect((await harness.worktrees()).match(/^worktree /gm)).toHaveLength(1);
      expect(harness.reviews.opened).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it.each([
    ['Contracts/identity.ts', 'STAGE01_FORBIDDEN_FILE_TOUCHED'],
    ['App/Cockpit/page.plane1.tsx', 'STAGE01_FORBIDDEN_FILE_TOUCHED'],
    ['SRC/policy/delegation.ts', 'RED_TIER_PATH_ESCALATION'],
    ['DB/Migrations/001.sql', 'RED_TIER_PATH_ESCALATION'],
  ])('blocks case-folded filesystem path %s', async (path, code) => {
    const fixture = await localGitHarness();
    try {
      await guardWorktree(fixture, async (cwd, guard) => {
        await writeFiles(cwd, { [path]: 'restricted\n' });
        await expect(guard.verify()).rejects.toMatchObject({ code,
          paths: [expect.stringMatching(new RegExp(`^${path.replaceAll('.', '\\.')}$`, 'i'))] });
      });
    } finally {
      await fixture.close();
    }
  });

  it('rejects internal symlinks, ignored symlinks and a linked directory outside the worktree', async () => {
    const fixture = await localGitHarness({ '.gitignore': 'ignored/\n' });
    try {
      await guardWorktree(fixture, async (cwd, guard) => {
        await symlink('base.ts', join(cwd, 'src', 'alias.ts'));
        await mkdir(join(cwd, 'ignored'));
        await symlink('../src/base.ts', join(cwd, 'ignored', 'local.ts'));
        await symlink(fixture.evidenceDirectory, join(cwd, 'external'));
        await expect(guard.verify()).rejects.toMatchObject({ code: 'RED_TIER_PATH_ESCALATION',
          paths: ['external', 'ignored/local.ts', 'src/alias.ts'] });
      });
    } finally {
      await fixture.close();
    }
  });

  it('rejects index and historical Git mode 120000 after the corresponding on-disk links are gone', async () => {
    const fixture = await localGitHarness();
    try {
      await guardWorktree(fixture, async (cwd, guard) => {
        const staged = join(cwd, 'src', 'staged.ts');
        await symlink('base.ts', staged);
        await git(cwd, ['add', 'src/staged.ts']);
        await rm(staged);
        await writeFile(staged, 'export {};\n');
        await expect(guard.verify()).rejects.toMatchObject({ paths: ['src/staged.ts'] });
        await git(cwd, ['reset', '--hard']);
        const commit = (summary: string) => git(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
          'commit', '-m', summary]);
        await symlink('base.ts', join(cwd, 'src', 'historical.ts'));
        await git(cwd, ['add', 'src/historical.ts']);
        await commit('Add fixture link');
        await git(cwd, ['rm', 'src/historical.ts']);
        await commit('Remove fixture link');
        await expect(guard.verify()).rejects.toMatchObject({ paths: ['src/historical.ts'] });
      });
    } finally {
      await fixture.close();
    }
  });

  it('sees committed and root-level untracked changes from a nested package cwd', async () => {
    const fixture = await localGitHarness();
    try {
      const committed = await fixture.branch('source-check', { [STAGE01_FORBIDDEN_PATHS[0]]: 'commit\n' });
      const cwd = join(fixture.root, 'source-checkout');
      await git(fixture.repoPath, ['worktree', 'add', '--detach', cwd, committed]);
      await writeFiles(cwd, { 'App/Cockpit/page.plane1.tsx': 'untracked\n',
        'packages/probe/test.ts': 'export {};\n', 'root-probe.txt': 'untracked\n' });
      expect((await sourceTreeChangedPaths(join(cwd, 'packages/probe'))).map((path) => path.toLowerCase()).sort()).toEqual([
        STAGE01_FORBIDDEN_PATHS[0], 'app/cockpit/page.plane1.tsx', 'packages/probe/test.ts', 'root-probe.txt',
      ]);
      await git(fixture.repoPath, ['worktree', 'remove', '--force', cwd]);
    } finally {
      await fixture.close();
    }
  });

  it('kills a timed-out worker tree, cleans its temp directory, and continues an independent unit', async () => {
    const fixture = await localGitHarness();
    const marker = join(fixture.root, 'timeout.json');
    const service = fixture.service({ maxConcurrency: 1, workerTimeoutMs: 900,
      resolveWorkerCommand: ({ unit }) => unit.issueNumbers[0] === 1 ? processTreeWorker(marker) :
        fileWorker({ 'src/next/change.ts': 'export const next = 1;\n' }) });
    try {
      const plan = await fixture.plan(service, [issue(1, ['src/slow/change.ts']), issue(2, ['src/next/change.ts'])]);
      const started = await service.startExecution({ planId: plan.planId });
      const record = await readProcessMarker(marker);
      const state = await waitRun(service, started.runId);
      expect(state.units[0]).toMatchObject({ status: 'failed', error: 'Worker timed out after 900ms' });
      expect(state.units[1]?.status).toBe('succeeded');
      expect(record.pids.filter(isPidAlive)).toEqual([]);
      expect(record).toMatchObject({ mipPort: record.port, forbidInstall: '1' });
      await expect(access(record.temp)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await fixture.worktrees()).match(/^worktree /gm)).toHaveLength(1);
      expect(fixture.reviews.opened).toHaveLength(1);
    } finally {
      for (const run of await service.listRuns()) await service.abortRun({ runId: run.runId, reason: 'test cleanup' });
      await fixture.close();
    }
  });

  it('sweeps a live same-group child after normal exit without fencing the session', async () => {
    const fixture = await localGitHarness();
    const marker = join(fixture.root, 'natural.json');
    const service = fixture.service({ resolveWorkerCommand: () => processTreeWorker(marker, true) });
    try {
      const plan = await fixture.plan(service, [issue(1, ['src/base.ts'])]);
      const started = await service.startExecution({ planId: plan.planId });
      const record = await readProcessMarker(marker);
      expect((await waitRun(service, started.runId)).status).toBe('completed');
      expect(record.pids.filter(isPidAlive)).toEqual([]);
      const fences = new SessionFenceRegistry({ store: new FileBackedSessionFenceStore(join(fixture.root, 'state', 'session-fences.json')) });
      expect(await fences.listFencedSessions()).toEqual([]);
      await expect(access(record.temp)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      for (const run of await service.listRuns()) await service.abortRun({ runId: run.runId, reason: 'test cleanup' });
      await fixture.close();
    }
  });

  it('cancels in-flight work when a later WIP lookup fails', async () => {
    const fixture = await localGitHarness();
    const marker = join(fixture.root, 'scheduler.json');
    let checks = 0;
    const service = fixture.service({ maxConcurrency: 2, workerTimeoutMs: 60_000,
      resolveWorkerCommand: () => processTreeWorker(marker),
      reviewWipProvider: {
        async getPendingReviewCount() {
          if (++checks === 1) return 0;
          await readProcessMarker(marker);
          throw new Error('WIP provider unavailable');
        },
        publishCandidate: (candidate) => fixture.reviews.publishCandidate(candidate),
      } });
    try {
      const plan = await fixture.plan(service, [issue(1, ['src/slow/change.ts']), issue(2, ['src/next/change.ts'])]);
      const started = await service.startExecution({ planId: plan.planId });
      const record = await readProcessMarker(marker);
      const before = performance.now();
      const failed = await waitRun(service, started.runId);
      expect(performance.now() - before).toBeLessThan(5_000);
      expect(failed).toMatchObject({ status: 'failed', error: 'WIP provider unavailable' });
      expect(record.pids.filter(isPidAlive)).toEqual([]);
      expect(fixture.reviews.opened).toHaveLength(0);
      expect((await fixture.worktrees()).match(/^worktree /gm)).toHaveLength(1);
    } finally {
      for (const run of await service.listRuns()) await service.abortRun({ runId: run.runId, reason: 'test cleanup' });
      await fixture.close();
    }
  });
});
