import { describe, expect, it } from 'vitest';
import {
  AutoMergeForbiddenError,
  GhCliError,
  GhNotAuthenticatedError,
  GhPrService,
  InMemoryGitWorktreeRepository,
  ProtectedBranchError,
  type ProcessExecResult,
  type ProcessRunner,
} from '../src/index';

interface RecordedCall {
  command: string;
  args: readonly string[];
  cwd?: string;
}

function createScriptedRunner(
  handler: (call: RecordedCall) => ProcessExecResult,
): { runner: ProcessRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: ProcessRunner = {
    async run(command, args, options) {
      const call: RecordedCall = { command, args, cwd: options?.cwd };
      calls.push(call);
      return handler(call);
    },
  };
  return { runner, calls };
}

const SAMPLE_PR_VIEW_CLEAN = JSON.stringify({
  number: 108,
  title: 'feat(plane1): add git worktree and diff review engine',
  url: 'https://github.com/zanehu-ai/opcorbit-harness/pull/108',
  state: 'OPEN',
  isDraft: false,
  headRefName: 'feat/w1-c-git-worktree',
  headRefOid: 'abc1234567890',
  baseRefName: 'main',
  baseRefOid: '6fe6c4a000000',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  additions: 420,
  deletions: 12,
  changedFiles: 9,
  createdAt: '2026-12-28T10:00:00Z',
  updatedAt: '2026-12-28T11:30:00Z',
  mergedAt: null,
  closedAt: null,
  author: { login: 'opcorbit-contributor' },
  statusCheckRollup: [
    {
      name: 'typecheck',
      workflowName: 'CI',
      conclusion: 'SUCCESS',
      status: 'COMPLETED',
      detailsUrl: 'https://github.com/zanehu-ai/opcorbit-harness/actions/runs/1',
    },
  ],
});

const SAMPLE_CHECKS_ALL_GREEN = JSON.stringify([
  {
    bucket: 'pass',
    completedAt: '2026-12-28T11:28:00Z',
    description: 'TypeScript check passed',
    event: 'pull_request',
    link: 'https://github.com/zanehu-ai/opcorbit-harness/actions/runs/101',
    name: 'typecheck',
    startedAt: '2026-12-28T11:27:00Z',
    state: 'SUCCESS',
    workflow: 'CI',
  },
  {
    bucket: 'pass',
    completedAt: '2026-12-28T11:29:00Z',
    description: 'Vitest suite passed',
    event: 'pull_request',
    link: 'https://github.com/zanehu-ai/opcorbit-harness/actions/runs/102',
    name: 'unit-and-e2e',
    startedAt: '2026-12-28T11:27:10Z',
    state: 'SUCCESS',
    workflow: 'CI',
  },
  {
    bucket: 'skipping',
    completedAt: '2026-12-28T11:29:05Z',
    description: 'Skipped for docs-only path',
    event: 'pull_request',
    link: 'https://github.com/zanehu-ai/opcorbit-harness/actions/runs/103',
    name: 'optional-macos-bundle',
    startedAt: '2026-12-28T11:29:04Z',
    state: 'SKIPPED',
    workflow: 'CI',
  },
]);

const SAMPLE_CHECKS_FAILED = JSON.stringify([
  {
    bucket: 'pass',
    completedAt: '2026-12-28T11:28:00Z',
    description: 'Typecheck ok',
    event: 'pull_request',
    link: 'https://github.com/zanehu-ai/opcorbit-harness/actions/runs/201',
    name: 'typecheck',
    startedAt: '2026-12-28T11:27:00Z',
    state: 'SUCCESS',
    workflow: 'CI',
  },
  {
    bucket: 'fail',
    completedAt: '2026-12-28T11:28:40Z',
    description: '2 tests failed',
    event: 'pull_request',
    link: 'https://github.com/zanehu-ai/opcorbit-harness/actions/runs/202',
    name: 'vitest',
    startedAt: '2026-12-28T11:27:10Z',
    state: 'FAILURE',
    workflow: 'CI',
  },
]);

const SAMPLE_CHECKS_PENDING = JSON.stringify([
  {
    bucket: 'pass',
    completedAt: '2026-12-28T11:28:00Z',
    description: 'Lint passed',
    event: 'pull_request',
    link: 'https://github.com/zanehu-ai/opcorbit-harness/actions/runs/301',
    name: 'lint',
    startedAt: '2026-12-28T11:27:00Z',
    state: 'SUCCESS',
    workflow: 'CI',
  },
  {
    bucket: 'pending',
    completedAt: '',
    description: 'Running integration tests',
    event: 'pull_request',
    link: 'https://github.com/zanehu-ai/opcorbit-harness/actions/runs/302',
    name: 'integration',
    startedAt: '2026-12-28T11:28:05Z',
    state: 'IN_PROGRESS',
    workflow: 'CI',
  },
]);

describe('GhPrService', () => {
  it('parses green, failed (exit 1), and pending (exit 8) real gh pr checks JSON payloads and evaluates mergeability', async () => {
    // 1. All green
    const greenHarness = createScriptedRunner((call) => {
      if (call.command === 'gh' && call.args[1] === 'view') {
        return { exitCode: 0, stdout: SAMPLE_PR_VIEW_CLEAN, stderr: '' };
      }
      if (call.command === 'gh' && call.args[1] === 'checks') {
        return { exitCode: 0, stdout: SAMPLE_CHECKS_ALL_GREEN, stderr: '' };
      }
      throw new Error(`Unexpected call: ${call.command} ${call.args.join(' ')}`);
    });
    const greenService = new GhPrService({ runner: greenHarness.runner });
    const greenMergeability = await greenService.getPrMergeability({
      cwd: '/workspace/repo',
      prRef: 108,
    });
    expect(greenMergeability.isReadyForHumanMerge).toBe(true);
    expect(greenMergeability.blockingReasons).toEqual([]);
    expect(greenMergeability.autoMergeAllowed).toBe(false);
    expect(greenMergeability.checks.overallStatus).toBe('pass');
    expect(greenMergeability.checks.counts).toEqual({
      total: 3,
      pass: 2,
      fail: 0,
      pending: 0,
      skipping: 1,
      cancel: 0,
      unknown: 0,
    });

    // 2. Failing checks (real gh exits 1 with valid JSON stdout)
    const failHarness = createScriptedRunner((call) => {
      if (call.command === 'gh' && call.args[1] === 'view') {
        return { exitCode: 0, stdout: SAMPLE_PR_VIEW_CLEAN, stderr: '' };
      }
      if (call.command === 'gh' && call.args[1] === 'checks') {
        return { exitCode: 1, stdout: SAMPLE_CHECKS_FAILED, stderr: '' };
      }
      throw new Error(`Unexpected call: ${call.command}`);
    });
    const failService = new GhPrService({ runner: failHarness.runner });
    const failMergeability = await failService.getPrMergeability({
      cwd: '/workspace/repo',
      prRef: 108,
    });
    expect(failMergeability.checks.overallStatus).toBe('fail');
    expect(failMergeability.checks.counts.fail).toBe(1);
    expect(failMergeability.isReadyForHumanMerge).toBe(false);
    expect(failMergeability.blockingReasons).toContain('CHECKS_FAILED');

    // 3. Pending checks (real gh exits 8 with valid JSON stdout)
    const pendingHarness = createScriptedRunner((call) => {
      if (call.command === 'gh' && call.args[1] === 'view') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ...JSON.parse(SAMPLE_PR_VIEW_CLEAN),
            isDraft: true,
            mergeable: 'CONFLICTING',
            mergeStateStatus: 'DIRTY',
            reviewDecision: 'CHANGES_REQUESTED',
          }),
          stderr: '',
        };
      }
      if (call.command === 'gh' && call.args[1] === 'checks') {
        return { exitCode: 8, stdout: SAMPLE_CHECKS_PENDING, stderr: '' };
      }
      throw new Error(`Unexpected call: ${call.command}`);
    });
    const pendingService = new GhPrService({ runner: pendingHarness.runner });
    const pendingMergeability = await pendingService.getPrMergeability({
      cwd: '/workspace/repo',
      prRef: 108,
    });
    expect(pendingMergeability.checks.overallStatus).toBe('pending');
    expect(pendingMergeability.checks.counts.pending).toBe(1);
    expect(pendingMergeability.isReadyForHumanMerge).toBe(false);
    expect(pendingMergeability.blockingReasons).toEqual(
      expect.arrayContaining([
        'PR_IS_DRAFT',
        'MERGE_CONFLICTS',
        'MERGE_STATE_BLOCKED',
        'CHANGES_REQUESTED',
        'CHECKS_PENDING',
      ]),
    );
  });

  it('clearly classifies gh unauthenticated and missing-binary errors with actionable guidance', async () => {
    const authHarness = createScriptedRunner(() => ({
      exitCode: 4,
      stdout: '',
      stderr:
        'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n',
    }));
    const authService = new GhPrService({ runner: authHarness.runner });

    let caught: unknown;
    try {
      await authService.getPrStatus({ cwd: '/workspace/repo', prRef: 108 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GhNotAuthenticatedError);
    expect((caught as GhNotAuthenticatedError).code).toBe(
      'GH_NOT_AUTHENTICATED',
    );
    expect((caught as GhNotAuthenticatedError).guidance).toContain(
      'gh auth login',
    );

    const notInstalledHarness = createScriptedRunner(() => ({
      exitCode: null,
      stdout: '',
      stderr: 'spawn gh ENOENT',
      errorCode: 'ENOENT',
    }));
    const missingService = new GhPrService({
      runner: notInstalledHarness.runner,
    });
    await expect(
      missingService.listPrChecks({ cwd: '/workspace/repo', prRef: 108 }),
    ).rejects.toMatchObject({
      code: 'GH_NOT_INSTALLED',
    } satisfies Partial<GhCliError>);
  });

  it('blocks PR creation from main/master or branches tracking origin/main, and persists PR link on valid branch', async () => {
    // 1. Checked out on main -> blocked before calling gh
    const mainHarness = createScriptedRunner((call) => {
      if (call.command === 'git' && call.args.includes('symbolic-ref')) {
        return { exitCode: 0, stdout: 'main\n', stderr: '' };
      }
      throw new Error(`gh should never run when on main: ${call.command}`);
    });
    const mainService = new GhPrService({ runner: mainHarness.runner });
    await expect(
      mainService.createPr({
        cwd: '/workspace/repo',
        title: 'Should never create from main',
        body: 'Blocked',
      }),
    ).rejects.toThrow(ProtectedBranchError);
    expect(mainHarness.calls.some((c) => c.command === 'gh')).toBe(false);

    // 2. Feature branch tracking origin/main -> blocked before calling gh
    const upstreamMainHarness = createScriptedRunner((call) => {
      if (call.command === 'git' && call.args.includes('symbolic-ref')) {
        return { exitCode: 0, stdout: 'feat/misconfigured\n', stderr: '' };
      }
      if (call.command === 'git' && call.args.includes('@{upstream}')) {
        return { exitCode: 0, stdout: 'origin/main\n', stderr: '' };
      }
      throw new Error(`gh should never run when tracking origin/main`);
    });
    const upstreamMainService = new GhPrService({
      runner: upstreamMainHarness.runner,
    });
    await expect(
      upstreamMainService.createPr({
        cwd: '/workspace/repo',
        title: 'Blocked tracking origin/main',
        body: 'Blocked',
      }),
    ).rejects.toThrow(ProtectedBranchError);
    expect(upstreamMainHarness.calls.some((c) => c.command === 'gh')).toBe(false);

    // 3. Valid isolated branch -> creates PR and records plane1.pr_links with autoMergeBlocked=true
    const repository = new InMemoryGitWorktreeRepository();
    const repo = await repository.upsertRepo({
      name: 'demo-repo',
      rootPath: '/workspace/repo',
      gitDir: '/workspace/repo/.git',
      defaultBranch: 'main',
      remoteUrl: 'https://github.com/zanehu-ai/opcorbit-harness.git',
      worktreeBaseDir: null,
    });

    const validHarness = createScriptedRunner((call) => {
      if (call.command === 'git' && call.args.includes('symbolic-ref')) {
        return { exitCode: 0, stdout: 'feat/w1-c-git-worktree\n', stderr: '' };
      }
      if (call.command === 'git' && call.args.includes('@{upstream}')) {
        return {
          exitCode: 0,
          stdout: 'origin/feat/w1-c-git-worktree\n',
          stderr: '',
        };
      }
      if (call.command === 'gh' && call.args[1] === 'create') {
        return {
          exitCode: 0,
          stdout: 'https://github.com/zanehu-ai/opcorbit-harness/pull/108\n',
          stderr: '',
        };
      }
      if (call.command === 'gh' && call.args[1] === 'view') {
        return { exitCode: 0, stdout: SAMPLE_PR_VIEW_CLEAN, stderr: '' };
      }
      throw new Error(`Unexpected call: ${call.command} ${call.args.join(' ')}`);
    });

    const validService = new GhPrService({
      runner: validHarness.runner,
      repository,
    });

    const created = await validService.createPr({
      cwd: '/workspace/repo',
      title: 'feat(plane1): add git worktree and diff review engine',
      body: 'Automated PR test body',
      baseBranch: 'main',
      repoId: repo.id,
    });

    expect(created.number).toBe(108);
    expect(created.headBranch).toBe('feat/w1-c-git-worktree');
    expect(created.prLink?.autoMergeBlocked).toBe(true);
    expect(created.prLink?.prNumber).toBe(108);
  });

  it('forbids automated PR merge by default and requires verified human confirmation token for manual merge', async () => {
    const defaultHarness = createScriptedRunner(() => {
      throw new Error('gh pr merge must never be called without authorization');
    });
    const defaultService = new GhPrService({ runner: defaultHarness.runner });

    await expect(
      defaultService.mergePr({
        cwd: '/workspace/repo',
        prRef: 108,
        mergeMethod: 'squash',
        confirmedBy: 'reviewer-1',
        humanConfirmationToken: 'human-confirm-token-test-01',
      }),
    ).rejects.toThrow(AutoMergeForbiddenError);
    expect(defaultHarness.calls).toHaveLength(0);

    // Explicit opt-in with verifier: invalid token still rejected
    const gatedHarness = createScriptedRunner(() => ({
      exitCode: 0,
      stdout: 'Merged pull request #108',
      stderr: '',
    }));
    const gatedService = new GhPrService({
      runner: gatedHarness.runner,
      allowManualMerge: true,
      verifyHumanConfirmationToken: (token, ctx) =>
        token === 'confirmed-human-approval-108' &&
        ctx.prNumber === 108 &&
        ctx.confirmedBy === 'maintainer-alice',
    });

    await expect(
      gatedService.mergePr({
        cwd: '/workspace/repo',
        prRef: 108,
        mergeMethod: 'squash',
        confirmedBy: 'maintainer-alice',
        humanConfirmationToken: 'wrong-token',
      }),
    ).rejects.toThrow(AutoMergeForbiddenError);
    expect(gatedHarness.calls).toHaveLength(0);

    // Verified human confirmation succeeds and NEVER passes --auto or --admin
    const merged = await gatedService.mergePr({
      cwd: '/workspace/repo',
      prRef: 108,
      mergeMethod: 'squash',
      confirmedBy: 'maintainer-alice',
      humanConfirmationToken: 'confirmed-human-approval-108',
      deleteBranch: true,
    });
    expect(merged.merged).toBe(true);
    expect(merged.prNumber).toBe(108);
    expect(gatedHarness.calls).toHaveLength(1);
    const mergeArgs = gatedHarness.calls[0]!.args;
    expect(mergeArgs).toEqual([
      'pr',
      'merge',
      '108',
      '--squash',
      '--delete-branch',
    ]);
    expect(mergeArgs).not.toContain('--auto');
    expect(mergeArgs).not.toContain('--admin');
  });
});
