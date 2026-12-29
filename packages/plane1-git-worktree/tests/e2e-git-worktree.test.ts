import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  defaultProcessRunner,
  DiffReviewEngine,
  DiffReviewError,
  DirtyWorktreeError,
  InMemoryGitWorktreeRepository,
  ProtectedBranchError,
  RepoRegistry,
  SecurityViolationError,
  WorktreeManager,
} from '../src/index';

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const res = await defaultProcessRunner.run('git', args, { cwd });
  if (res.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (exit ${String(res.exitCode)}): ${res.stderr || res.stdout}`,
    );
  }
  return res.stdout.trim();
}

describe('E2E real temporary Git repo: multi-repo worktree + diff review + fix prompt + cleanup', () => {
  let sandboxDir = '';
  let bareRemoteDir = '';
  let mainRepoDir = '';
  let worktreesRootDir = '';

  beforeAll(async () => {
    sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opcorbit-w1c-e2e-'));
    bareRemoteDir = path.join(sandboxDir, 'origin.git');
    mainRepoDir = path.join(sandboxDir, 'demo-app');
    worktreesRootDir = path.join(sandboxDir, 'worktrees');

    await fs.mkdir(bareRemoteDir, { recursive: true });
    await fs.mkdir(worktreesRootDir, { recursive: true });

    // 1. Initialize real bare remote repository
    await git(bareRemoteDir, ['init', '--bare', '--initial-branch=main']);

    // 2. Clone into real working repository
    await git(sandboxDir, ['clone', bareRemoteDir, mainRepoDir]);
    await git(mainRepoDir, ['config', 'user.name', 'OpcOrbit Contributors']);
    await git(mainRepoDir, ['config', 'user.email', 'noreply@opcorbit.com']);
    await git(mainRepoDir, ['checkout', '-B', 'main']);

    // 3. Seed multiline source files on main and push to bare origin
    await fs.mkdir(path.join(mainRepoDir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(mainRepoDir, 'src', 'calculator.ts'),
      [
        'export function sum(values: number[]): number {',
        '  let total = 0;',
        '  for (const value of values) {',
        '    total += value;',
        '  }',
        '  return total;',
        '}',
        '',
        'export function divide(a: number, b: number): number {',
        '  return a / b;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(mainRepoDir, 'README.md'),
      '# Demo App\n\nBaseline repository for Plane 1 E2E verification.\n',
      'utf8',
    );
    await git(mainRepoDir, ['add', '.']);
    await git(mainRepoDir, ['commit', '-m', 'chore: initial baseline']);
    await git(mainRepoDir, ['push', '-u', 'origin', 'main']);
    await git(bareRemoteDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    await git(mainRepoDir, ['remote', 'set-head', 'origin', 'main']);
  });

  afterAll(async () => {
    if (sandboxDir) {
      await fs.rm(sandboxDir, { recursive: true, force: true });
    }
  });

  it('executes the complete R1-06 lifecycle on real Git repositories without mocks', async () => {
    const repository = new InMemoryGitWorktreeRepository();
    const registry = new RepoRegistry({
      repository,
      allowedBaseDirs: [sandboxDir],
    });
    const worktreeManager = new WorktreeManager({
      repository,
      allowedBaseDirs: [sandboxDir],
    });
    const diffReviewEngine = new DiffReviewEngine({
      repository,
      allowedBaseDirs: [sandboxDir],
    });

    // Step 1: Register real working repository
    const registeredRepo = await registry.registerRepo({
      name: 'demo-app',
      rootPath: mainRepoDir,
      worktreeBaseDir: worktreesRootDir,
    });
    expect(registeredRepo.name).toBe('demo-app');
    expect(registeredRepo.defaultBranch).toBe('main');
    expect(registeredRepo.remoteUrl).toBe(bareRemoteDir);
    expect(registeredRepo.rootPath).toBe(await fs.realpath(mainRepoDir));

    // Step 2: Block protected branches and injection attempts on createWorktree
    await expect(
      worktreeManager.createWorktree({
        repoId: registeredRepo.id,
        branchName: 'main',
        baseRef: 'origin/main',
        worktreeRoot: worktreesRootDir,
      }),
    ).rejects.toThrow(ProtectedBranchError);

    await expect(
      worktreeManager.createWorktree({
        repoId: registeredRepo.id,
        branchName: 'master',
        baseRef: 'origin/main',
        worktreeRoot: worktreesRootDir,
      }),
    ).rejects.toThrow(ProtectedBranchError);

    await expect(
      worktreeManager.createWorktree({
        repoId: registeredRepo.id,
        branchName: 'feat/ok; rm -rf /',
        baseRef: 'origin/main',
        worktreeRoot: worktreesRootDir,
      }),
    ).rejects.toThrow(SecurityViolationError);

    await expect(
      worktreeManager.createWorktree({
        repoId: registeredRepo.id,
        branchName: '../escape',
        baseRef: 'origin/main',
        worktreeRoot: worktreesRootDir,
      }),
    ).rejects.toThrow(SecurityViolationError);

    // Step 3: Create isolated child worktree on feature branch
    const childWorktree = await worktreeManager.createWorktree({
      repoId: registeredRepo.id,
      branchName: 'feat/safe-division',
      baseRef: 'origin/main',
      worktreeRoot: worktreesRootDir,
      assignedWorkerId: 'worker-e2e-1',
    });

    expect(childWorktree.branchName).toBe('feat/safe-division');
    expect(childWorktree.isMainWorktree).toBe(false);
    expect(childWorktree.status).toBe('active');
    expect(childWorktree.worktreePath.startsWith(await fs.realpath(worktreesRootDir))).toBe(
      true,
    );

    // Confirm listWorktrees shows both main and child cleanly
    const initialList = await worktreeManager.listWorktrees(registeredRepo.rootPath);
    expect(initialList).toHaveLength(2);
    const listedMain = initialList.find((w) => w.isMain);
    const listedChild = initialList.find((w) => w.worktreeId === childWorktree.id);
    expect(listedMain?.branchName).toBe('main');
    expect(listedChild?.branchName).toBe('feat/safe-division');
    expect(listedChild?.dirtyCount).toBe(0);
    expect(listedChild?.aheadCount).toBe(0);

    // Step 4: Make one commit (for aheadCount=1), then edit multiline file + add untracked file
    await fs.writeFile(
      path.join(childWorktree.worktreePath, 'README.md'),
      '# Demo App\n\nBaseline repository for Plane 1 E2E verification.\n- Safe division rollout.\n',
      'utf8',
    );
    await git(childWorktree.worktreePath, ['add', 'README.md']);
    await git(childWorktree.worktreePath, ['commit', '-m', 'docs: note safe division']);

    await fs.writeFile(
      path.join(childWorktree.worktreePath, 'src', 'calculator.ts'),
      [
        'export function sum(values: number[]): number {',
        '  let total = 0;',
        '  for (const value of values) {',
        '    total += value;',
        '  }',
        '  return total;',
        '}',
        '',
        'export function divide(a: number, b: number): number {',
        '  if (b === 0) {',
        '    throw new RangeError("Division by zero is not allowed");',
        '  }',
        '  return Number((a / b).toFixed(6));',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    await fs.writeFile(
      path.join(childWorktree.worktreePath, 'src', 'validator.ts'),
      [
        'export function assertPositiveInt(value: number): number {',
        '  if (!Number.isInteger(value) || value <= 0) {',
        '    throw new Error("Expected positive integer");',
        '  }',
        '  return value;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const dirtyList = await worktreeManager.listWorktrees(registeredRepo.rootPath);
    const dirtyChild = dirtyList.find((w) => w.worktreeId === childWorktree.id);
    expect(dirtyChild?.dirtyCount).toBe(2);
    expect(dirtyChild?.unstagedCount).toBe(1);
    expect(dirtyChild?.untrackedCount).toBe(1);
    expect(dirtyChild?.aheadCount).toBe(1);
    expect(dirtyChild?.behindCount).toBe(0);

    // Step 5: Extract real git diff --unified=3 + untracked preview and verify exact line numbers
    const diffFiles = await diffReviewEngine.getWorktreeDiff(
      childWorktree.worktreePath,
    );
    expect(diffFiles.map((f) => f.filePath)).toEqual([
      'src/calculator.ts',
      'src/validator.ts',
    ]);

    const calcDiff = diffFiles.find((f) => f.filePath === 'src/calculator.ts')!;
    expect(calcDiff.status).toBe('modified');
    expect(calcDiff.language).toBe('typescript');
    expect(calcDiff.additions).toBe(4);
    expect(calcDiff.deletions).toBe(1);
    const deletedOldReturnLine = calcDiff.hunks[0]?.lines.find(
      (line) => line.kind === 'delete' && line.content.includes('return a / b;'),
    );
    expect(deletedOldReturnLine?.oldLineNumber).toBe(10);
    expect(deletedOldReturnLine?.newLineNumber).toBeNull();

    const addedThrowLine = calcDiff.hunks[0]?.lines.find(
      (line) =>
        line.kind === 'add' && line.content.includes('Division by zero'),
    );
    expect(addedThrowLine?.newLineNumber).toBe(11);
    expect(addedThrowLine?.oldLineNumber).toBeNull();

    // Also verify branch-wide base_ref diff against origin/main includes committed README.md
    const branchDiffFiles = await diffReviewEngine.getWorktreeDiff(
      childWorktree.worktreePath,
      { scope: 'base_ref', baseRef: 'origin/main' },
    );
    expect(branchDiffFiles.map((f) => f.filePath)).toEqual([
      'README.md',
      'src/calculator.ts',
      'src/validator.ts',
    ]);

    const untrackedDiff = diffFiles.find((f) => f.filePath === 'src/validator.ts')!;
    expect(untrackedDiff.status).toBe('untracked');
    expect(untrackedDiff.isUntracked).toBe(true);
    expect(untrackedDiff.language).toBe('typescript');
    expect(untrackedDiff.additions).toBe(6);
    expect(untrackedDiff.hunks[0]?.lines[2]?.newLineNumber).toBe(3);

    // Reject comment anchored to a non-existent line in diff
    await expect(
      diffReviewEngine.addComment({
        worktreeId: childWorktree.id,
        filePath: 'src/calculator.ts',
        side: 'new',
        lineNumber: 999,
        body: 'Nonexistent line',
        authorId: 'reviewer-1',
        diffFiles,
      }),
    ).rejects.toThrow(DiffReviewError);

    // Step 6: Attach 3 inline diff comments (1 old side + 1 new side + 1 untracked range)
    const comment1 = await diffReviewEngine.addComment({
      worktreeId: childWorktree.id,
      filePath: 'src/calculator.ts',
      side: 'old',
      lineNumber: 10,
      body: 'Preserve NaN guard when returning division result.',
      severity: 'major',
      authorId: 'reviewer-1',
      diffFiles,
    });
    const comment2 = await diffReviewEngine.addComment({
      worktreeId: childWorktree.id,
      filePath: 'src/calculator.ts',
      side: 'new',
      lineNumber: 11,
      body: 'Include dividend value in error message for easier debugging.',
      severity: 'blocker',
      authorId: 'reviewer-1',
      diffFiles,
    });
    const comment3 = await diffReviewEngine.addComment({
      worktreeId: childWorktree.id,
      filePath: 'src/validator.ts',
      side: 'new',
      lineNumber: 2,
      endLineNumber: 4,
      body: 'Use RangeError instead of generic Error in assertPositiveInt.',
      severity: 'suggestion',
      authorId: 'reviewer-2',
      diffFiles,
    });

    // Edit comment2 before dispatching
    const editedComment2 = await diffReviewEngine.updateComment(comment2.id, {
      body: 'Include both operands in RangeError message for easier debugging.',
    });
    expect(editedComment2.status).toBe('open');
    expect(editedComment2.body).toContain('both operands');

    // Step 7: Package all 3 comments into a structured Worker fix prompt & track open -> dispatched -> resolved
    const openComments = await diffReviewEngine.listComments({
      worktreeId: childWorktree.id,
      status: 'open',
    });
    expect(openComments).toHaveLength(3);

    const fixPrompt = await diffReviewEngine.buildWorkerFixPrompt(openComments, {
      repoName: registeredRepo.name,
      worktreeId: childWorktree.id,
      worktreePath: childWorktree.worktreePath,
      branchName: childWorktree.branchName,
      baseRef: 'origin/main',
      diffFiles,
      additionalInstructions: 'Run unit tests after applying fixes.',
    });

    expect(fixPrompt.commentIds).toHaveLength(3);
    expect(fixPrompt.items).toHaveLength(3);
    expect(fixPrompt.transitions).toHaveLength(3);
    for (const t of fixPrompt.transitions) {
      expect(t.from).toBe('open');
      expect(t.to).toBe('dispatched');
    }

    expect(fixPrompt.promptMarkdown).toContain(fixPrompt.batchId);
    expect(fixPrompt.promptMarkdown).toContain('src/calculator.ts:L10');
    expect(fixPrompt.promptMarkdown).toContain('src/calculator.ts:L11');
    expect(fixPrompt.promptMarkdown).toContain('src/validator.ts:L2-L4');
    expect(fixPrompt.promptMarkdown).toContain('Division by zero is not allowed');
    expect(fixPrompt.promptMarkdown).toContain('Expected positive integer');
    expect(fixPrompt.promptMarkdown).toContain('Run unit tests after applying fixes.');

    const dispatchedComments = await diffReviewEngine.listComments({
      worktreeId: childWorktree.id,
      status: 'dispatched',
    });
    expect(dispatchedComments).toHaveLength(3);
    expect(
      dispatchedComments.every((c) => c.dispatchBatchId === fixPrompt.batchId),
    ).toBe(true);

    // Resolve batch after worker fix completes
    const resolvedBatch = await diffReviewEngine.markBatchResolved(
      childWorktree.id,
      fixPrompt.batchId,
      {
        resolvedBy: 'worker-e2e-1',
        resolutionNote: 'Applied all 3 review fixes and verified locally.',
      },
    );
    expect(resolvedBatch).toHaveLength(3);
    expect(resolvedBatch.every((c) => c.status === 'resolved')).toBe(true);
    expect(resolvedBatch.every((c) => c.resolvedAt !== null)).toBe(true);

    // Verify resolved comments cannot be re-dispatched
    await expect(
      diffReviewEngine.buildWorkerFixPrompt([resolvedBatch[0]!], {
        repoName: registeredRepo.name,
        worktreePath: childWorktree.worktreePath,
        branchName: childWorktree.branchName,
      }),
    ).rejects.toThrow(DiffReviewError);

    // Verify comment1/comment3 IDs are all resolved in store
    const storedFinal = await diffReviewEngine.listComments({
      worktreeId: childWorktree.id,
      status: 'resolved',
    });
    expect(storedFinal.map((c) => c.id).sort()).toEqual(
      [comment1.id, comment2.id, comment3.id].sort(),
    );

    // Step 8: Dirty worktree deletion guard, primary worktree protection, force removal & branch cleanup
    await expect(
      worktreeManager.removeWorktree({
        worktreePath: registeredRepo.rootPath,
      }),
    ).rejects.toThrow(ProtectedBranchError);

    let dirtyErr: unknown;
    try {
      await worktreeManager.removeWorktree({
        worktreePath: childWorktree.worktreePath,
      });
    } catch (err) {
      dirtyErr = err;
    }
    expect(dirtyErr).toBeInstanceOf(DirtyWorktreeError);
    expect((dirtyErr as DirtyWorktreeError).dirtyCount).toBe(2);

    // Force remove dirty worktree and delete its feature branch
    const removed = await worktreeManager.removeWorktree({
      worktreePath: childWorktree.worktreePath,
      force: true,
      deleteBranch: true,
    });
    expect(removed.removed).toBe(true);
    expect(removed.forced).toBe(true);
    expect(removed.dirtyCountAtRemoval).toBe(2);
    expect(removed.branchDeleted).toBe(true);
    expect(removed.deletedBranchName).toBe('feat/safe-division');

    // Step 9: Verify checking out an existing local branch + orphaned worktree prune leaves zero residuals
    await git(registeredRepo.rootPath, [
      'branch',
      'feat/orphan-prune-test',
      'origin/main',
    ]);
    const orphanWorktree = await worktreeManager.createWorktree({
      repoId: registeredRepo.id,
      branchName: 'feat/orphan-prune-test',
      baseRef: 'origin/main',
      worktreeRoot: worktreesRootDir,
    });
    await fs.rm(orphanWorktree.worktreePath, { recursive: true, force: true });

    const pruneResult = await worktreeManager.pruneWorktrees(
      registeredRepo.rootPath,
    );
    expect(pruneResult.prunedCount).toBeGreaterThanOrEqual(1);
    expect(pruneResult.remainingWorktrees).toHaveLength(1);
    expect(pruneResult.remainingWorktrees[0]?.isMain).toBe(true);

    // Clean up orphan branch too so repository stays spotless
    await git(registeredRepo.rootPath, ['branch', '-D', 'feat/orphan-prune-test']);

    const persistedOrphan = await repository.getWorktreeById(orphanWorktree.id);
    expect(persistedOrphan?.status).toBe('pruned');

    const finalPorcelain = await git(registeredRepo.rootPath, [
      'worktree',
      'list',
      '--porcelain',
    ]);
    expect(finalPorcelain.split('\n').filter((l) => l.startsWith('worktree '))).toHaveLength(
      1,
    );
  });
});
