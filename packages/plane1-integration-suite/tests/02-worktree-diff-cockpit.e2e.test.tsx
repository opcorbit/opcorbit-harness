/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DiffReviewEngine,
  InMemoryGitWorktreeRepository,
  RepoRegistry,
  WorktreeManager,
  type DiffFile,
} from '../../plane1-git-worktree/src/index';
import {
  DiffReviewDrawerTab,
  type DiffFileItem,
  type DiffLineAnnotation,
} from '../../plane1-cockpit-ui/src/index';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Scenario 2 · W1-C × W1-E: Real Git Worktree Diff -> DiffReviewDrawerTab Direct Type Compatibility -> buildWorkerFixPrompt', () => {
  it('extracts real DiffFile[] from an isolated Git worktree, feeds directly into DiffReviewDrawerTab, collects line annotations, and builds a Worker fix prompt', async () => {
    const sandbox = createTempDir('opcorbit-w1c-w1e-');
    const repoPath = path.join(sandbox, 'demo-repo');
    const worktreeRoot = path.join(sandbox, 'worktrees');
    fs.mkdirSync(repoPath, { recursive: true });
    fs.mkdirSync(worktreeRoot, { recursive: true });

    // Initialize a real Git repository with a baseline commit
    git(repoPath, ['init', '-b', 'main']);
    git(repoPath, ['config', 'user.name', 'OpcOrbit Contributors']);
    git(repoPath, ['config', 'user.email', 'noreply@opcorbit.com']);

    const targetFile = path.join(repoPath, 'src', 'quota.ts');
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(
      targetFile,
      [
        'export function evaluateQuota(usedPercent: number): string {',
        '  if (usedPercent >= 95) {',
        '    return "red";',
        '  }',
        '  return "green";',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    git(repoPath, ['add', '.']);
    git(repoPath, ['commit', '-m', 'chore: initial baseline']);

    const repository = new InMemoryGitWorktreeRepository();
    const repoRegistry = new RepoRegistry({
      repository,
      allowedBaseDirs: [sandbox],
    });
    const worktreeManager = new WorktreeManager({
      repository,
      allowedBaseDirs: [sandbox],
    });
    const diffEngine = new DiffReviewEngine({
      repository,
      allowedBaseDirs: [sandbox],
    });

    const repoRecord = await repoRegistry.registerRepo({
      name: 'demo-repo',
      rootPath: repoPath,
      worktreeBaseDir: worktreeRoot,
    });

    const wtRecord = await worktreeManager.createWorktree({
      repoId: repoRecord.id,
      branchName: 'feat/quota-threshold-fix',
      baseRef: 'main',
      worktreeRoot,
      assignedWorkerId: 'worker_dev_01',
    });

    // Mutate tracked file + add an untracked file inside the isolated worktree
    const wtTargetFile = path.join(wtRecord.worktreePath, 'src', 'quota.ts');
    fs.writeFileSync(
      wtTargetFile,
      [
        'export function evaluateQuota(usedPercent: number): string {',
        '  if (usedPercent >= 90) {',
        '    return "red";',
        '  }',
        '  if (usedPercent >= 75) {',
        '    return "yellow";',
        '  }',
        '  return "green";',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    const untrackedFile = path.join(wtRecord.worktreePath, 'src', 'audit.ts');
    fs.writeFileSync(
      untrackedFile,
      'export const AUDIT_VERSION = 1;\n',
      'utf8',
    );

    // Extract real DiffFile[] from Git
    const diffFiles: DiffFile[] = await diffEngine.getWorktreeDiff(
      wtRecord.worktreePath,
      { scope: 'head', includeUntracked: true },
    );

    expect(diffFiles.length).toBe(2);
    const quotaDiff = diffFiles.find((f) => f.filePath === 'src/quota.ts');
    const auditDiff = diffFiles.find((f) => f.filePath === 'src/audit.ts');
    expect(quotaDiff).toBeDefined();
    expect(auditDiff).toBeDefined();
    expect(auditDiff?.status).toBe('untracked');

    // Compile-time & runtime verification: DiffFile[] from plane1-git-worktree is
    // 100% assignable directly to DiffReviewDrawerTab's `readonly DiffFileItem[]`
    // without casting or manual field renaming!
    const directUiFiles: readonly DiffFileItem[] = diffFiles;
    const html = renderToStaticMarkup(
      <DiffReviewDrawerTab
        files={directUiFiles}
        onSendDiffAnnotations={() => {}}
      />,
    );

    expect(html).toContain('data-testid="diff-review-drawer-tab"');
    expect(html).toContain('src/quota.ts');
    expect(html).toContain('src/audit.ts');
    expect(html).toContain('data-line-type="add"');

    // Also render with src/quota.ts first to verify delete + add + context lines render properly
    const quotaFirstHtml = renderToStaticMarkup(
      <DiffReviewDrawerTab
        files={[quotaDiff!]}
        onSendDiffAnnotations={() => {}}
      />,
    );
    expect(quotaFirstHtml).toContain('data-line-type="del"');
    expect(quotaFirstHtml).toContain('data-line-type="add"');
    expect(quotaFirstHtml).toContain('data-line-type="context"');
    expect(quotaFirstHtml).toContain('usedPercent &gt;= 90');

    // Collect annotations using cockpit UI's DiffLineAnnotation contract
    const uiAnnotations: DiffLineAnnotation[] = [
      {
        id: 'ann_ui_1',
        filePath: 'src/quota.ts',
        side: 'new',
        lineNumber: 2,
        comment: '请将 90 硬编码阈值抽离为命名常量 DEFAULT_HARD_CAP_PERCENT',
        createdAt: new Date().toISOString(),
        sentToWorker: true,
      },
      {
        id: 'ann_ui_2',
        filePath: 'src/audit.ts',
        side: 'new',
        lineNumber: 1,
        comment: '请补充 Apache-2.0 SPDX 版权头',
        createdAt: new Date().toISOString(),
        sentToWorker: true,
      },
    ];

    // Persist annotations into DiffReviewEngine with strict diff-anchor validation
    const persistedComments = [];
    for (const ann of uiAnnotations) {
      const stored = await diffEngine.addComment({
        worktreeId: wtRecord.id,
        filePath: ann.filePath,
        side: ann.side,
        lineNumber: ann.lineNumber,
        body: ann.comment,
        severity: 'major',
        authorId: 'reviewer_human',
        diffFiles,
        validateAnchor: true,
      });
      expect(stored.status).toBe('open');
      persistedComments.push(stored);
    }

    // Build structured Worker fix prompt and verify open -> dispatched transitions
    const fixPackage = await diffEngine.buildWorkerFixPrompt(persistedComments, {
      repoName: repoRecord.name,
      worktreeId: wtRecord.id,
      worktreePath: wtRecord.worktreePath,
      branchName: wtRecord.branchName,
      baseRef: wtRecord.baseRef,
      diffFiles,
      transitionToDispatched: true,
    });

    expect(fixPackage.items).toHaveLength(2);
    expect(fixPackage.transitions).toHaveLength(2);
    expect(fixPackage.transitions.every((t) => t.from === 'open' && t.to === 'dispatched')).toBe(
      true,
    );
    expect(fixPackage.promptMarkdown).toContain('src/quota.ts');
    expect(fixPackage.promptMarkdown).toContain('DEFAULT_HARD_CAP_PERCENT');
    expect(fixPackage.promptMarkdown).toContain('src/audit.ts');
    expect(fixPackage.promptMarkdown).toContain('Apache-2.0 SPDX');

    // Confirm repository state updated to dispatched
    const afterList = await diffEngine.listComments({
      worktreeId: wtRecord.id,
      status: 'dispatched',
    });
    expect(afterList).toHaveLength(2);
  });
});
