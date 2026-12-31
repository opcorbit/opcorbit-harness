import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CodexByosDriver,
  buildCodexExecArgs,
  buildCodexResumeArgs,
  verifyIsolatedGitWorktree,
  type ReasoningEffort,
} from '../src/index';
import { FIXTURE_PATHS, collectEvents } from './helpers';

function createTempGitRepoWithWorktree(): {
  baseDir: string;
  mainRepoDir: string;
  featureWorktreeDir: string;
  nonGitDir: string;
  cleanup: () => void;
} {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-wt-test-'));
  const mainRepoDir = path.join(baseDir, 'main-repo');
  const featureWorktreeDir = path.join(baseDir, 'wt-feature');
  const nonGitDir = path.join(baseDir, 'plain-dir');

  fs.mkdirSync(mainRepoDir, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

  const git = (args: string[], cwd: string) =>
    execFileSync('git', args, {
      cwd,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'OpcOrbit Contributors',
        GIT_AUTHOR_EMAIL: 'noreply@opcorbit.com',
        GIT_COMMITTER_NAME: 'OpcOrbit Contributors',
        GIT_COMMITTER_EMAIL: 'noreply@opcorbit.com',
      },
    });

  git(['init', '-b', 'main'], mainRepoDir);
  fs.writeFileSync(path.join(mainRepoDir, 'README.md'), '# synthetic repo\n', 'utf8');
  git(['add', 'README.md'], mainRepoDir);
  git(['commit', '-m', 'chore: init synthetic test repo'], mainRepoDir);
  git(['worktree', 'add', '-b', 'feat/isolated-wt', featureWorktreeDir], mainRepoDir);

  return {
    baseDir,
    mainRepoDir,
    featureWorktreeDir,
    nonGitDir,
    cleanup: () => {
      fs.rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

describe('R1-02 · CodexByosDriver (Dual Mode)', () => {
  it('constructs exact read-only, workspace-write, and exec resume CLI arguments', () => {
    const roArgs = buildCodexExecArgs({
      sandboxMode: 'read-only',
      cwd: '/tmp/audit',
      model: 'gpt-6.3-astra',
      effort: 'xhigh',
    });
    expect(roArgs).toEqual([
      'exec',
      '--ephemeral',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--json',
      '--color',
      'never',
      '--cd',
      '/tmp/audit',
      '--model',
      'gpt-6.3-astra',
      '--effort',
      'xhigh',
      '-',
    ]);

    const wwArgs = buildCodexExecArgs({
      sandboxMode: 'workspace-write',
      cwd: '/tmp/wt-feat',
      model: 'gpt-6.3-astra',
    });
    expect(wwArgs).not.toContain('--ephemeral');
    expect(wwArgs).toContain('workspace-write');

    const resumeArgs = buildCodexResumeArgs({
      sessionId: 'codex_thread_001',
      sandboxMode: 'workspace-write',
      cwd: '/tmp/wt-feat',
      model: 'gpt-6.3-astra',
    });
    expect(resumeArgs).toEqual([
      'exec',
      '--sandbox',
      'workspace-write',
      '--cd',
      '/tmp/wt-feat',
      'resume',
      '--json',
      '--ignore-user-config',
      '--model',
      'gpt-6.3-astra',
      'codex_thread_001',
      '-',
    ]);

    // Flag-injection sessionId must be rejected
    expect(() =>
      buildCodexResumeArgs({
        sessionId: '--dangerously-bypass-approvals-and-sandbox',
        sandboxMode: 'read-only',
        cwd: '/tmp/audit',
      }),
    ).toThrowError(/Invalid Codex resume sessionId/);
  });

  it('hard-blocks workspace-write on main repo, non-git dir, nonexistent path, and main flags BEFORE spawn', async () => {
    const repo = createTempGitRepoWithWorktree();
    const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sentinel-'));
    const markerFile = path.join(markerDir, 'OPCORBIT_FORBIDDEN_SPAWN_DETECTED.marker');
    const sentinelDriver = new CodexByosDriver({
      binaryPath: FIXTURE_PATHS.spawnSentinel,
    });
    const baseEnv = { ...process.env, TMPDIR: markerDir };

    try {
      // 1. Primary repo checkout (main branch, .git directory) -> FORBIDDEN
      const mainCheck = verifyIsolatedGitWorktree(repo.mainRepoDir);
      expect(mainCheck.valid).toBe(false);
      expect(mainCheck.reasonCode).toBe('ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN');

      await expect(
        collectEvents(
          sentinelDriver.runTurn({
            runId: 'codex_deny_main_repo',
            prompt: 'edit file',
            cwd: repo.mainRepoDir,
            codex: { sandboxMode: 'workspace-write' },
            sourceEnv: baseEnv,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN' });

      // 2. Plain non-git directory -> FORBIDDEN
      await expect(
        collectEvents(
          sentinelDriver.runTurn({
            runId: 'codex_deny_nongit',
            prompt: 'edit file',
            cwd: repo.nonGitDir,
            codex: { sandboxMode: 'workspace-write' },
            sourceEnv: baseEnv,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CODEX_WORKTREE_REQUIRED' });

      // 3. Non-existent directory -> FORBIDDEN
      await expect(
        collectEvents(
          sentinelDriver.runTurn({
            runId: 'codex_deny_missing',
            prompt: 'edit file',
            cwd: path.join(repo.baseDir, 'does-not-exist'),
            codex: { sandboxMode: 'workspace-write' },
            sourceEnv: baseEnv,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CODEX_INVALID_CWD' });

      // 4. Explicit main flags even with valid worktree path -> FORBIDDEN
      await expect(
        collectEvents(
          sentinelDriver.runTurn({
            runId: 'codex_deny_main_flag',
            prompt: 'edit file',
            cwd: repo.featureWorktreeDir,
            codex: { sandboxMode: 'workspace-write', isMainBranch: true },
            sourceEnv: baseEnv,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN' });

      await expect(
        collectEvents(
          sentinelDriver.runTurn({
            runId: 'codex_deny_branch_main',
            prompt: 'edit file',
            cwd: repo.featureWorktreeDir,
            codex: { sandboxMode: 'workspace-write', branchName: 'main' },
            sourceEnv: baseEnv,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN' });

      // 5. Linked worktree whose HEAD points to protected branch `main` -> FORBIDDEN
      const fakeMainWtDir = path.join(repo.baseDir, 'wt-pointing-main');
      const fakeGitDir = path.join(repo.mainRepoDir, '.git', 'worktrees', 'wt-pointing-main');
      fs.mkdirSync(fakeMainWtDir, { recursive: true });
      fs.mkdirSync(fakeGitDir, { recursive: true });
      fs.writeFileSync(path.join(fakeGitDir, 'commondir'), '../..\n', 'utf8');
      fs.writeFileSync(path.join(fakeGitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      fs.writeFileSync(path.join(fakeMainWtDir, '.git'), `gitdir: ${fakeGitDir}\n`, 'utf8');

      await expect(
        collectEvents(
          sentinelDriver.runTurn({
            runId: 'codex_deny_linked_main_head',
            prompt: 'edit file',
            cwd: fakeMainWtDir,
            codex: { sandboxMode: 'workspace-write' },
            sourceEnv: baseEnv,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN' });

      // Zero-spawn physical proof
      expect(fs.existsSync(markerFile)).toBe(false);
    } finally {
      repo.cleanup();
      fs.rmSync(markerDir, { recursive: true, force: true });
    }
  });

  it('executes real subprocess read-only audit, isolated worktree workspace-write, full event parsing, and exec resume', async () => {
    const repo = createTempGitRepoWithWorktree();
    const driver = new CodexByosDriver({ binaryPath: FIXTURE_PATHS.codex });

    try {
      const wtCheck = verifyIsolatedGitWorktree(repo.featureWorktreeDir);
      expect(wtCheck.valid).toBe(true);
      expect(wtCheck.isLinkedWorktree).toBe(true);
      expect(wtCheck.isMainBranch).toBe(false);
      expect(wtCheck.branchName).toBe('feat/isolated-wt');

      // 1. Read-only mode with fragmented UTF-8 chunks + env scrubbing proof
      const roEvents = await collectEvents(
        driver.runTurn({
          runId: 'codex_ro_1',
          prompt: 'SCENARIO:partial_chunks SCENARIO:verify_env_scrubbed audit diff',
          cwd: repo.mainRepoDir,
          codex: { sandboxMode: 'read-only' },
          sourceEnv: {
            ...process.env,
            OPENAI_API_KEY: 'synthetic-scrub-check-openai',
            DATABASE_URL: 'synthetic-scrub-check-db-url',
          },
        }),
      );

      expect(roEvents.some((e) => e.type === 'session_started')).toBe(true);
      expect(roEvents.some((e) => e.type === 'tool_call')).toBe(true);
      expect(roEvents.some((e) => e.type === 'tool_result')).toBe(true);

      const cmdEvent = roEvents.find((e) => e.type === 'command_output');
      expect(cmdEvent?.type).toBe('command_output');
      if (cmdEvent?.type === 'command_output') {
        expect(cmdEvent.command).toBe('git status --short');
        expect(cmdEvent.stdout).toBe('clean\n');
        expect(cmdEvent.exitCode).toBe(0);
        expect(cmdEvent.status).toBe('completed');
      }

      const roDone = roEvents.find((e) => e.type === 'turn_completed');
      expect(roDone?.type).toBe('turn_completed');
      if (roDone?.type === 'turn_completed') {
        expect(roDone.sessionId).toBe('codex_thread_001');
        expect(roDone.sandboxMode).toBe('read-only');
        expect(roDone.usage.inputTokens).toBe(210);
        expect(roDone.usage.cachedInputTokens).toBe(50);
        expect(roDone.usage.outputTokens).toBe(80);
        expect(roDone.finalText).toContain('校验通过');
      }

      // 2. Isolated worktree workspace-write mode
      const wwEvents = await collectEvents(
        driver.runTurn({
          runId: 'codex_ww_1',
          prompt: 'Implement patch in worktree',
          cwd: repo.featureWorktreeDir,
          codex: { sandboxMode: 'workspace-write' },
        }),
      );
      const wwDone = wwEvents.find((e) => e.type === 'turn_completed');
      expect(wwDone?.type === 'turn_completed' && wwDone.sandboxMode).toBe(
        'workspace-write',
      );
      expect(wwDone?.type === 'turn_completed' && wwDone.finalText).toContain(
        fs.realpathSync(repo.featureWorktreeDir),
      );

      // 3. Multi-turn `codex exec resume <sessionId>`
      const resumedEvents = await collectEvents(
        driver.resumeTurn({
          runId: 'codex_ww_resume_2',
          sessionId: 'codex_thread_001',
          prompt: 'Continue verifying worktree patch',
          cwd: repo.featureWorktreeDir,
          codex: { sandboxMode: 'workspace-write' },
        }),
      );
      const resumedDone = resumedEvents.find((e) => e.type === 'turn_completed');
      expect(resumedDone?.type === 'turn_completed' && resumedDone.sessionId).toBe(
        'codex_thread_001',
      );
      expect(resumedDone?.type === 'turn_completed' && resumedDone.finalText).toContain(
        `Codex[workspace-write] session=codex_thread_001 cwd=${fs.realpathSync(repo.featureWorktreeDir)}`,
      );

      // 3b. P1-1 regression: legacy codex binary lacking --sandbox/--cd resume support MUST fail closed
      const legacyDriver = new CodexByosDriver({
        binaryPath: FIXTURE_PATHS.codexLegacyResume,
      });
      await expect(
        collectEvents(
          legacyDriver.resumeTurn({
            runId: 'codex_legacy_resume_blocked',
            sessionId: 'codex_thread_001',
            prompt: 'must fail closed',
            cwd: repo.featureWorktreeDir,
            codex: { sandboxMode: 'workspace-write' },
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CODEX_RESUME_SANDBOX_UNSUPPORTED' });

      // 4. Explicit abortTurn() kills active hung codex subprocess cleanly
      const hangAssertion = expect(
        collectEvents(
          driver.runTurn({
            runId: 'codex_abort_active',
            prompt: 'SCENARIO:hang_timeout',
            cwd: repo.mainRepoDir,
            codex: { sandboxMode: 'read-only' },
            timeoutMs: 10_000,
          }),
        ),
      ).rejects.toMatchObject({
        code: 'ERR_PROCESS_ABORTED',
      });
      await new Promise((r) => setTimeout(r, 100));
      const abortRes = await driver.abortTurn('codex_abort_active', 'user_stop');
      expect(abortRes.aborted).toBe(true);
      await hangAssertion;
    } finally {
      repo.cleanup();
    }
  });

  it('rejects empty and invalid reasoning effort fail-closed before spawn in exec and resume args', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-effort-sentinel-'));
    const markerFile = path.join(tmpDir, 'OPCORBIT_FORBIDDEN_SPAWN_DETECTED.marker');
    const sentinelDriver = new CodexByosDriver({ binaryPath: FIXTURE_PATHS.spawnSentinel });
    const baseEnv = { ...process.env, TMPDIR: tmpDir };

    try {
      for (const badEffort of ['', '   ', null, 'ultra', '--sandbox']) {
        expect(() =>
          buildCodexExecArgs({
            sandboxMode: 'read-only',
            cwd: tmpDir,
            model: 'gpt-6.3-astra',
            effort: badEffort as unknown as ReasoningEffort,
          }),
        ).toThrowError(/Invalid reasoning effort/);

        expect(() =>
          buildCodexResumeArgs({
            sessionId: 'codex_thread_001',
            sandboxMode: 'read-only',
            cwd: tmpDir,
            model: 'gpt-6.3-astra',
            effort: badEffort as unknown as ReasoningEffort,
          }),
        ).toThrowError(/Invalid reasoning effort/);

        await expect(
          collectEvents(
            sentinelDriver.runTurn({
              runId: `codex_bad_effort_${String(badEffort)}`,
              prompt: 'blocked',
              cwd: tmpDir,
              model: 'gpt-6.3-astra',
              codex: { sandboxMode: 'read-only', effort: badEffort as unknown as ReasoningEffort },
              sourceEnv: baseEnv,
            }),
          ),
        ).rejects.toMatchObject({ code: 'ERR_REASONING_EFFORT_INVALID', httpStatus: 422 });

        await expect(
          collectEvents(
            sentinelDriver.resumeTurn({
              runId: `codex_resume_bad_effort_${String(badEffort)}`,
              sessionId: 'codex_thread_001',
              prompt: 'blocked resume',
              cwd: tmpDir,
              model: 'gpt-6.3-astra',
              codex: { sandboxMode: 'read-only', effort: badEffort as unknown as ReasoningEffort },
              sourceEnv: baseEnv,
            }),
          ),
        ).rejects.toMatchObject({ code: 'ERR_REASONING_EFFORT_INVALID', httpStatus: 422 });
      }

      for (const validEffort of ['medium', 'high', 'xhigh', 'max'] as const) {
        const execArgs = buildCodexExecArgs({
          sandboxMode: 'read-only',
          cwd: tmpDir,
          model: 'gpt-6.3-astra',
          effort: validEffort,
        });
        expect(execArgs).toContain('--effort');
        expect(execArgs).toContain(validEffort);
      }

      expect(fs.existsSync(markerFile)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
