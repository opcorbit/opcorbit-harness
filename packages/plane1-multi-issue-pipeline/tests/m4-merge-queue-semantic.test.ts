import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MergeQueue } from '../src';
import { git } from '../src/m3-executor/lockfile-guard';
import { fileWorker, localGitHarness, tsGate } from './helpers/local-git-harness';

describe('M4 merge approval against real Git', () => {
  it('aborts a text-conflicted rebase, persists the conflict, and leaves main unchanged', async () => {
    const fixture = await localGitHarness();
    try {
      const first = await fixture.branch('first', { 'src/base.ts': 'export const base = 2;\n' });
      const second = await fixture.branch('second', { 'src/base.ts': 'export const base = 3;\n' });
      const queue = new MergeQueue({ resolveRepository: fixture.resolveRepository, approvalVerifier: fixture.verifier,
        evidenceDirectory: fixture.evidenceDirectory, gateCommands: [tsGate] });
      const item1 = await queue.enqueue({ repoSlug: fixture.repoSlug, branchName: 'first', candidateSha: first,
        runId: 'fixture', unitId: 'one' });
      const item2 = await queue.enqueue({ repoSlug: fixture.repoSlug, branchName: 'second', candidateSha: second,
        runId: 'fixture', unitId: 'two' });
      const ready = await queue.processNext();
      await expect(queue.approveAndMerge(item1.queueItemId, null)).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });
      const merged = await queue.approveAndMerge(item1.queueItemId,
        fixture.receipt('merge_queue_execute', item1.queueItemId, ready!.proof!.proofDigestSha256));
      const rejected = queue.list().find(({ queueItemId }) => queueItemId === item2.queueItemId);
      expect(rejected).toMatchObject({ status: 'rejected_text_conflict', conflictFiles: ['src/base.ts'] });
      expect(await fixture.readLog(rejected!.rebaseLog!.logFile)).toContain('rebase --abort exit: 0');
      expect(await fixture.mainSha()).toBe(merged.mergedMainSha);
      expect((await fixture.worktrees()).match(/^worktree /gm)).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  it('invalidates a proof after main moves, and approves only the freshly checked digest', async () => {
    const fixture = await localGitHarness();
    try {
      const candidate = await fixture.branch('candidate', { 'src/change.ts': 'export const change = 1;\n' });
      const differentMain = await fixture.branch('other', { 'src/independent.ts': 'export const other = 2;\n' });
      const queue = new MergeQueue({ resolveRepository: fixture.resolveRepository, approvalVerifier: fixture.verifier,
        evidenceDirectory: fixture.evidenceDirectory, gateCommands: [tsGate] });
      const input = await queue.enqueue({ repoSlug: fixture.repoSlug, branchName: 'candidate', candidateSha: candidate,
        runId: 'fixture', unitId: 'one' });
      const staleProof = (await queue.processNext())!.proof!;
      const receipt = fixture.receipt('merge_queue_execute', input.queueItemId, staleProof.proofDigestSha256);
      await git(fixture.repoPath, ['update-ref', 'refs/heads/main', differentMain, fixture.baseline]);
      await expect(queue.approveAndMerge(input.queueItemId, receipt)).rejects.toThrow('Main advanced');
      expect(await fixture.mainSha()).toBe(differentMain);
      expect(queue.list()[0]).toMatchObject({ status: 'queued' });
      const rechecked = (await queue.processNext())!.proof!;
      expect(rechecked.rebasedOntoMainSha).toBe(differentMain);
      expect(rechecked.proofDigestSha256).not.toBe(staleProof.proofDigestSha256);
      await expect(queue.approveAndMerge(input.queueItemId, receipt)).rejects.toMatchObject({ code: 'ERR_APPROVAL_MISMATCH' });
      const fresh = fixture.receipt('merge_queue_execute', input.queueItemId, rechecked.proofDigestSha256);
      expect((await queue.approveAndMerge(input.queueItemId, fresh)).status).toBe('merged');
    } finally {
      await fixture.close();
    }
  });

  it('executes every configured gate and rejects a gate-induced lockfile change', async () => {
    const fixture = await localGitHarness();
    try {
      const candidate = await fixture.branch('candidate', { 'src/change.ts': 'export const change = 1;\n' });
      const queue = new MergeQueue({ resolveRepository: fixture.resolveRepository, approvalVerifier: fixture.verifier,
        evidenceDirectory: fixture.evidenceDirectory, gateCommands: [
          { ...fileWorker({ 'pnpm-lock.yaml': 'changed\n' }), gateId: 'unexpected-change' }, tsGate,
        ] });
      await queue.enqueue({ repoSlug: fixture.repoSlug, branchName: 'candidate', candidateSha: candidate,
        runId: 'fixture', unitId: 'one' });
      const item = await queue.processNext();
      expect(item).toMatchObject({ status: 'rejected_semantic_conflict', failedGateId: 'lockfile-integrity',
        gateLogs: [{ exitCode: 0 }, { exitCode: 0 }, { exitCode: 1 }] });
      expect(await fixture.mainSha()).toBe(fixture.baseline);
    } finally {
      await fixture.close();
    }
  });

  it('rejects a rebased symlink before any configured gate can read through it', async () => {
    const fixture = await localGitHarness();
    try {
      const cwd = join(fixture.root, 'symlink-candidate');
      await git(fixture.repoPath, ['worktree', 'add', '-b', 'candidate', cwd, fixture.baseline]);
      await symlink('base.ts', join(cwd, 'src', 'alias.ts'));
      await git(cwd, ['add', 'src/alias.ts']);
      await git(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Add link']);
      const candidateSha = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
      await git(fixture.repoPath, ['worktree', 'remove', '--force', cwd]);
      const queue = new MergeQueue({ resolveRepository: fixture.resolveRepository, approvalVerifier: fixture.verifier,
        evidenceDirectory: fixture.evidenceDirectory, gateCommands: [tsGate] });
      await queue.enqueue({ repoSlug: fixture.repoSlug, branchName: 'candidate', candidateSha,
        runId: 'fixture', unitId: 'one' });
      const rejected = await queue.processNext();
      expect(rejected).toMatchObject({ status: 'rejected_semantic_conflict', failedGateId: 'lockfile-integrity',
        rebaseLog: { exitCode: 0 }, gateLogs: [{ gateId: 'lockfile-integrity', exitCode: 1 }] });
      expect(await fixture.readLog(rejected!.gateLogs![0]!.logFile)).toContain('symbolic link or path outside the worktree');
      expect(await fixture.mainSha()).toBe(fixture.baseline);
    } finally {
      await fixture.close();
    }
  });
});
