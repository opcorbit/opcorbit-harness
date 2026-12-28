/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Real HTTP/SSE Runtime Integration Tests for `Plane1RuntimeServer` uniting all 8
 * Plane 1 packages (zero synthetic receipts, real Git repo, real child processes,
 * real Playwright Browser Ops, real file-backed decision persistence, and fail-closed
 * containment policy enforcement).
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PLANE1_SESSION_TOKEN_HEADER,
  Plane1RuntimeServer,
  type Plane1AutomationJobsResponse,
  type Plane1BotsResponse,
  type Plane1DecisionsResponse,
  type Plane1DiffResponse,
  type Plane1MobileCommuteResponse,
  type Plane1QuotaResponse,
  type Plane1RunnerNodesResponse,
  type Plane1RuntimeHealthResponse,
  type Plane1WorktreesResponse,
} from '../src/index.ts';
import type { CliCommandRunner } from '../../plane1-runtime-guard/src/index.ts';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const activeServers: Plane1RuntimeServer[] = [];
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function createFakeAgyBinary(dir: string): string {
  const binPath = path.join(dir, 'agy-real-worker.mjs');
  const script = `#!/usr/bin/env node
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('agy 2.4.1\\n');
  process.exit(0);
}

const isSlow = args.some((a) => a.includes('SLOW_ABORT_TEST')) || process.env.SLOW_MODE === '1';

const emit = (obj) => {
  process.stdout.write(JSON.stringify(obj) + '\\n');
};

let stdinText = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdinText += chunk; });
process.stdin.on('end', () => {
  const slowPrompt = isSlow || stdinText.includes('SLOW_ABORT_TEST');
  emit({ event: 'session_started', session_id: 'agy_sess_live_01' });
  emit({
    event: 'step_update',
    step_update: {
      step_type: 'agent_response',
      text_delta: 'Plane 1 real subprocess stream: ',
    },
  });
  if (slowPrompt) {
    // Spawn a real child process in the same process group to test <5s POSIX tree kill
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    emit({
      event: 'step_update',
      step_update: {
        step_type: 'agent_response',
        text_delta: 'holding-child-pid-' + child.pid,
      },
    });
    setInterval(() => {}, 1000);
    return;
  }
  emit({
    event: 'step_update',
    step_update: {
      step_type: 'agent_response',
      text_delta: 'verified-ok',
    },
  });
  emit({
    event: 'result',
    result: {
      status: 'SUCCESS',
      conversation_id: 'agy_sess_live_01',
      response: 'Plane 1 real subprocess stream: verified-ok',
    },
  });
  process.exit(0);
});
`;
  fs.writeFileSync(binPath, script, { encoding: 'utf8', mode: 0o755 });
  return binPath;
}

function createRealTempGitRepo(baseDir: string): string {
  const repoDir = path.join(baseDir, 'sample-repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'OpcOrbit Contributors'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'noreply@opcorbit.com'], { cwd: repoDir });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'guard.ts'),
    'export const THRESHOLD = 80;\nexport function isSafe(v: number) {\n  return v < THRESHOLD;\n}\n',
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: repoDir });
  // Create real unstaged modification
  fs.writeFileSync(
    path.join(repoDir, 'src', 'guard.ts'),
    'export const THRESHOLD = 90;\nexport function isSafe(v: number) {\n  return v < THRESHOLD && v >= 0;\n}\n',
    'utf8',
  );
  return repoDir;
}

const deterministicQuotaCliRunner: CliCommandRunner = async (binary) => {
  if (binary.includes('agy')) {
    return {
      stdout: JSON.stringify({
        buckets: [
          {
            id: 'gemini-5h',
            used_percent: 42,
            window: '5h',
            reset_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
          },
          {
            id: '3p-5h',
            used_percent: 78,
            window: '5h',
            reset_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
          },
        ],
      }),
      stderr: '',
      exitCode: 0,
      timedOut: false,
    };
  }
  if (binary.includes('codex')) {
    return {
      stdout: 'Codex 5h usage: 35% used (resets in 3h)\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    };
  }
  return {
    stdout: 'Grok daily usage: 25% used\n',
    stderr: '',
    exitCode: 0,
    timedOut: false,
  };
};

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await srv.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Plane1RuntimeServer — Live HTTP/SSE wiring across all 8 Plane 1 packages', () => {
  it('enforces CSRF Origin / Sec-Fetch-Site / session-token guards on all write routes', async () => {
    const dataDir = createTempDir('p1-sec-');
    const server = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      serveHostApp: false,
    });
    activeServers.push(server);
    const addr = await server.start();

    // Missing token -> 401
    const noTok = await fetch(`${addr.url}/api/plane1/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botId: 'bot_cos', title: 'T', summary: 'S' }),
    });
    expect(noTok.status).toBe(401);

    // Wrong Origin -> 403
    const badOrigin = await fetch(`${addr.url}/api/plane1/decisions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({ botId: 'bot_cos', title: 'T', summary: 'S' }),
    });
    expect(badOrigin.status).toBe(403);

    // Cross-site Sec-Fetch-Site -> 403
    const crossSite = await fetch(`${addr.url}/api/plane1/decisions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({ botId: 'bot_cos', title: 'T', summary: 'S' }),
    });
    expect(crossSite.status).toBe(403);

    // Valid token + same-origin -> 201
    const okRes = await fetch(`${addr.url}/api/plane1/decisions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: addr.url,
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({
        id: 'card_sec_01',
        botId: 'bot_cos',
        title: 'Security Check',
        summary: 'Valid write with token',
      }),
    });
    expect(okRes.status).toBe(201);
  });

  it('serves health, live quota traffic lights, 5 disk-loaded bots, blind-review dossierSha8 validation, and cross-session search', async () => {
    const dataDir = createTempDir('p1-core-');
    const server = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      serveHostApp: false,
    });
    activeServers.push(server);
    const addr = await server.start();

    const health = (await (
      await fetch(`${addr.url}/api/plane1/health`)
    ).json()) as Plane1RuntimeHealthResponse;
    expect(health.ok).toBe(true);
    expect(health.plane).toBe('plane1');
    expect(health.packagesWired.length).toBe(8);

    const quota = (await (
      await fetch(`${addr.url}/api/plane1/quota?refresh=1`)
    ).json()) as Plane1QuotaResponse;
    expect(quota.ok).toBe(true);
    const geminiBucket = quota.buckets.find((b) => b.channel === 'agy_gemini');
    const serialBucket = quota.buckets.find((b) => b.channel === 'agy_3p_serial');
    expect(geminiBucket?.usedPercent).toBe(42);
    expect(serialBucket?.usedPercent).toBe(78);
    expect(serialBucket?.status).toBe('amber');
    expect(quota.serialBucket.locked).toBe(false);

    const bots = (await (
      await fetch(`${addr.url}/api/plane1/bots`)
    ).json()) as Plane1BotsResponse;
    expect(bots.ok).toBe(true);
    expect(bots.bots.length).toBe(5);
    expect(bots.workspaces.every((w) => w.warnings.length === 0)).toBe(true);

    // Blind review dossierSha8 verification: mismatched sha8 is rejected, matched passes
    const orchRes = await fetch(`${addr.url}/api/plane1/orchestration/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({
        rootBotId: 'bot_cos',
        repoSlug: 'opcorbit/opcorbit-harness',
        title: 'Three-Seat Blind Review',
        blindReviewRequired: true,
        dossierSha8: 'a1b2c3d4',
        tasks: [
          {
            title: 'Seat A',
            workerBotId: 'bot_researcher',
            taskKind: 'blind_review',
            completeImmediately: {
              outcome: 'succeeded',
              summary: 'Verified against a1b2c3d4',
              receiptDossierSha8: 'a1b2c3d4',
            },
          },
          {
            title: 'Seat B (Mismatched)',
            workerBotId: 'bot_release',
            taskKind: 'blind_review',
            completeImmediately: {
              outcome: 'succeeded',
              summary: 'Wrong dossier version',
              receiptDossierSha8: 'deadbeef',
            },
          },
        ],
      }),
    });
    expect(orchRes.status).toBe(200);
    const orchJson = (await orchRes.json()) as {
      ok: boolean;
      tasks: Array<{ title: string; status: string }>;
    };
    expect(orchJson.tasks.find((t) => t.title === 'Seat A')?.status).toBe('succeeded');
    expect(
      orchJson.tasks.find((t) => t.title === 'Seat B (Mismatched)')?.status,
    ).toBe('blind_review_rejected');

    // Cross-session search indexes & queries mixed CJK/English content
    server.searchService.indexMessage({
      id: 'search_msg_1',
      sessionId: 'sess_cos_primary',
      botId: 'bot_cos',
      repoSlug: 'opcorbit/opcorbit-harness',
      runId: null,
      taskId: null,
      policyEpoch: 1,
      role: 'assistant',
      content: '双平面隔离 R4-01 门禁已通过校验',
      occurredAt: new Date().toISOString(),
      toolTrace: [],
      screenshotRefs: [],
      revocationEvents: [],
    });
    const searchRes = (await (
      await fetch(`${addr.url}/api/plane1/search?q=${encodeURIComponent('R4-01')}&botId=bot_cos`)
    ).json()) as { ok: boolean; total: number; hits: Array<{ message: { id: string } }> };
    expect(searchRes.ok).toBe(true);
    expect(searchRes.total).toBe(1);
    expect(searchRes.hits[0]?.message.id).toBe('search_msg_1');
  });

  it('streams real BYOS subprocess turns over SSE, aborts with <5s process-group kill, and releases 3p serial lease', async () => {
    const dataDir = createTempDir('p1-byos-');
    const agyBin = createFakeAgyBinary(dataDir);
    const server = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      byosDrivers: {
        agy: {
          binaryPath: agyBin,
          defaultProtocol: 'stream-json',
        },
      },
      serveHostApp: false,
    });
    activeServers.push(server);
    const addr = await server.start();

    // 1. Normal 3p serial turn -> streams real text deltas and releases 3p lock in finally
    const sseRes = await fetch(`${addr.url}/api/plane1/turns`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({
        runId: 'run_3p_ok',
        botId: 'bot_engineer',
        driverId: 'agy',
        model: 'claude-opus-5-5',
        effort: 'high',
        prompt: 'hello plane1',
      }),
    });
    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).toContain('event: turn_started');
    expect(sseText).toContain('verified-ok');
    expect(sseText).toContain('event: turn_done');
    expect(server.serialMutex.getState('3p').locked).toBe(false);

    // 2. Slow turn with child process -> abort via /api/plane1/turns/:runId/abort kills process group cleanly
    const abortRunId = 'run_slow_abort_01';
    const slowPromise = fetch(`${addr.url}/api/plane1/turns`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({
        runId: abortRunId,
        botId: 'bot_engineer',
        driverId: 'agy',
        model: 'claude-opus-5-5',
        effort: 'high',
        prompt: 'SLOW_ABORT_TEST',
      }),
    });

    // Wait briefly for child subprocess to start & register
    let waited = 0;
    while (server.byosBridge.getActiveProcesses().length === 0 && waited < 4_000) {
      await new Promise((r) => setTimeout(r, 50));
      waited += 50;
    }
    expect(server.byosBridge.getActiveProcesses().length).toBe(1);

    const abortStarted = Date.now();
    const abortRes = await fetch(
      `${addr.url}/api/plane1/turns/${abortRunId}/abort`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
        },
        body: JSON.stringify({ reason: 'double_esc_abort' }),
      },
    );
    expect(abortRes.status).toBe(200);
    const abortJson = (await abortRes.json()) as {
      ok: boolean;
      aborted: boolean;
      terminationReport: { confirmedZeroOrphans: boolean; withinSla: boolean } | null;
    };
    expect(abortJson.ok).toBe(true);
    expect(abortJson.aborted).toBe(true);
    expect(Date.now() - abortStarted).toBeLessThan(5_000);
    if (abortJson.terminationReport) {
      expect(abortJson.terminationReport.confirmedZeroOrphans).toBe(true);
      expect(abortJson.terminationReport.withinSla).toBe(true);
    }

    // Drain SSE response and confirm 3p mutex released
    const slowRes = await slowPromise;
    await slowRes.text();
    expect(server.serialMutex.getState('3p').locked).toBe(false);
  });

  it('persists Decisions across restart, keeps /read non-green, and rejects revoked cards', async () => {
    const dataDir = createTempDir('p1-dec-');
    const server1 = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      serveHostApp: false,
    });
    activeServers.push(server1);
    const addr1 = await server1.start();

    // Create two cards: one to read + approve, one to revoke
    await fetch(`${addr1.url}/api/plane1/decisions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server1.sessionToken,
      },
      body: JSON.stringify({
        id: 'card_persist_1',
        botId: 'bot_cos',
        title: '放行发布清单',
        summary: '核验完成后放行',
        riskLevel: 'high_irreversible',
      }),
    });
    await fetch(`${addr1.url}/api/plane1/decisions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server1.sessionToken,
      },
      body: JSON.stringify({
        id: 'card_revoke_1',
        botId: 'bot_cos',
        title: '已撤权测试卡',
        summary: '撤权后必须拒绝提交',
      }),
    });

    // Mark read -> NEVER approves, serverReceiptId is null
    const readRes = await fetch(`${addr1.url}/api/plane1/decisions/card_persist_1/read`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server1.sessionToken,
      },
      body: JSON.stringify({}),
    });
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as {
      card: { status: string; isRead: boolean; serverReceiptId: string | null };
      serverReceiptId: string | null;
    };
    expect(readJson.card.isRead).toBe(true);
    expect(readJson.card.status).toBe('read');
    expect(readJson.card.serverReceiptId).toBeNull();
    expect(readJson.serverReceiptId).toBeNull();

    // Two-stage submit -> approved_persisted with real serverReceiptId
    const t1 = new Date(Date.now() - 100).toISOString();
    const t2 = new Date().toISOString();
    const submitRes = await fetch(
      `${addr1.url}/api/plane1/decisions/card_persist_1/submit`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [PLANE1_SESSION_TOKEN_HEADER]: server1.sessionToken,
        },
        body: JSON.stringify({
          selectedOptionIds: ['approve'],
          confirmedStage1At: t1,
          confirmedStage2At: t2,
        }),
      },
    );
    expect(submitRes.status).toBe(200);
    const submitJson = (await submitRes.json()) as {
      ok: true;
      state: string;
      receipt: { receiptId: string; serverVerified: true };
    };
    expect(submitJson.state).toBe('approved_persisted');
    expect(submitJson.receipt.receiptId).toMatch(/^rcpt_e1_/);

    // Revoke second card -> subsequent submit MUST fail closed with 401
    const revokeRes = await fetch(
      `${addr1.url}/api/plane1/decisions/card_revoke_1/revoke`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [PLANE1_SESSION_TOKEN_HEADER]: server1.sessionToken,
        },
        body: JSON.stringify({ reason: 'C01 epoch revoked' }),
      },
    );
    expect(revokeRes.status).toBe(200);

    const revokedSubmit = await fetch(
      `${addr1.url}/api/plane1/decisions/card_revoke_1/submit`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [PLANE1_SESSION_TOKEN_HEADER]: server1.sessionToken,
        },
        body: JSON.stringify({
          selectedOptionIds: ['approve'],
          confirmedStage1At: t1,
          confirmedStage2At: t2,
        }),
      },
    );
    expect(revokedSubmit.status).toBe(401);
    const revokedJson = (await revokedSubmit.json()) as { revoked: boolean };
    expect(revokedJson.revoked).toBe(true);

    // Restart a brand new Plane1RuntimeServer on same dataDir -> persisted receipt & revoked state survive!
    await server1.stop();
    const server2 = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      serveHostApp: false,
    });
    activeServers.push(server2);
    const addr2 = await server2.start();

    const reloaded = (await (
      await fetch(`${addr2.url}/api/plane1/decisions`)
    ).json()) as Plane1DecisionsResponse;
    const reloadedApproved = reloaded.decisions.find(
      (d) => d.id === 'card_persist_1',
    );
    const reloadedRevoked = reloaded.decisions.find(
      (d) => d.id === 'card_revoke_1',
    );
    expect(reloadedApproved?.state).toBe('approved_persisted');
    expect(reloadedApproved?.receipt?.receiptId).toBe(
      submitJson.receipt.receiptId,
    );
    expect(reloadedRevoked?.state).toBe('revoked');
  });

  it('wires real Git worktrees/diff/comments/PR-guard, Browser Ops guarded PNG & receipt replay lock, Automation leases, Runner containment policy fail-closed, and Mobile F07 guard', async () => {
    const dataDir = createTempDir('p1-all8-');
    const repoDir = createRealTempGitRepo(dataDir);
    const server = new Plane1RuntimeServer({
      dataDir,
      gitAllowedBaseDirs: [dataDir],
      quotaCliRunner: deterministicQuotaCliRunner,
      serveHostApp: true,
    });
    activeServers.push(server);

    // Register real Git repo + primary worktree
    const repo = await server.repoRegistry.registerRepo({
      tenantId: server.tenantId,
      name: 'sample-repo',
      rootPath: repoDir,
      worktreeBaseDir: path.join(dataDir, 'worktrees'),
    });
    const mainWt = await server.gitRepository.createWorktree({
      tenantId: server.tenantId,
      repoId: repo.id,
      worktreePath: repoDir,
      branchName: 'main',
      baseRef: 'main',
      headSha: null,
      isMainWorktree: true,
    });

    // Register an automation job in SingleActiveLeaseCoordinator
    await server.leaseCoordinator.registerJob({
      plane: 'plane1',
      jobId: 'job_daily_check',
      displayName: 'Daily Morning Health Check',
      scheduleKind: 'cron',
      cronExpression: '0 9 * * *',
    });
    server.trackAutomationJobId('job_daily_check');

    // Register both a Plane 1 Mac runner (posix_pgid_fd_fence) and a forbidden Plane 2 inference node
    server.runnerCoordinator.registerNode({
      nodeId: 'mac-mini-runner',
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      containmentLevel: 'posix_pgid_fd_fence',
      endpointUrl: 'http://127.0.0.1:19888',
    });
    server.runnerCoordinator.registerNode({
      nodeId: 'n1x-vllm-node',
      role: 'plane2_inference',
      plane: 'plane2',
      platform: 'linux',
      endpointUrl: 'http://127.0.0.1:19889',
    });

    const addr = await server.start();

    // 1. Worktrees & Real Diff & Inline Comments & PR auto-merge refusal
    const wts = (await (
      await fetch(`${addr.url}/api/plane1/worktrees`)
    ).json()) as Plane1WorktreesResponse;
    expect(wts.worktrees.length).toBe(1);
    expect(wts.worktrees[0]?.dirtyFilesCount).toBe(1);

    const diff = (await (
      await fetch(`${addr.url}/api/plane1/diff?worktreeId=${mainWt.id}`)
    ).json()) as Plane1DiffResponse;
    expect(diff.files.length).toBe(1);
    expect(diff.files[0]?.filePath).toBe('src/guard.ts');

    const commentRes = await fetch(`${addr.url}/api/plane1/diff/comments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({
        worktreeId: mainWt.id,
        filePath: 'src/guard.ts',
        side: 'new',
        lineNumber: 3,
        body: 'Verify negative input boundary',
        dispatchToWorker: true,
      }),
    });
    expect(commentRes.status).toBe(201);
    const commentJson = (await commentRes.json()) as {
      ok: boolean;
      annotations: Array<{ sentToWorker?: boolean }>;
      workerFixPrompt: { promptMarkdown: string } | null;
    };
    expect(commentJson.annotations.length).toBe(1);
    expect(commentJson.workerFixPrompt?.promptMarkdown).toContain('src/guard.ts');

    // PR merge without humanConfirmed -> 403 ERR_AUTO_MERGE_FORBIDDEN
    const prMergeBlocked = await fetch(`${addr.url}/api/plane1/pr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({
        action: 'merge',
        worktreeId: mainWt.id,
        prRef: 42,
        humanConfirmed: false,
      }),
    });
    expect(prMergeBlocked.status).toBe(403);

    // 2. Real Browser Ops open_url + real PNG screenshot + irreversible click confirmation gate
    const targetUrl = `${addr.url}/__local-browser-target?tag=http-test`;
    const openRes = await fetch(`${addr.url}/api/plane1/browser-ops/open_url`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({ sessionId: 'sess-http-bops', url: targetUrl }),
    });
    expect(openRes.status).toBe(200);

    const shotRes = await fetch(
      `${addr.url}/api/plane1/browser-ops/screenshot_viewport`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
        },
        body: JSON.stringify({ sessionId: 'sess-http-bops' }),
      },
    );
    expect(shotRes.status).toBe(200);
    const shotJson = (await shotRes.json()) as {
      ok: true;
      screenshotId: string;
      screenshotUrl: string;
    };
    const pngRes = await fetch(`${addr.url}${shotJson.screenshotUrl}`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get('content-type')).toContain('image/png');
    const pngBytes = Buffer.from(await pngRes.arrayBuffer());
    expect(pngBytes.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(pngRes.headers.get('x-opcorbit-screenshot-sha256')).toBe(
      crypto.createHash('sha256').update(pngBytes).digest('hex'),
    );

    // Irreversible button click blocked until human confirmation receipt issued, then single-use replay blocked!
    const blockedClick = await fetch(`${addr.url}/api/plane1/browser-ops/click`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({
        sessionId: 'sess-http-bops',
        selector: '#delete-prod-btn',
        requireHumanConfirm: true,
      }),
    });
    expect(blockedClick.status).toBe(409);
    const blockedJson = (await blockedClick.json()) as { code: string };
    expect(blockedJson.code).toBe('NEEDS_HUMAN_CONFIRMATION');

    const receiptRes = await fetch(
      `${addr.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
        },
        body: JSON.stringify({ sessionId: 'sess-http-bops' }),
      },
    );
    expect(receiptRes.status).toBe(200);
    const { receipt } = (await receiptRes.json()) as { ok: true; receipt: unknown };

    const confirmedClick = await fetch(`${addr.url}/api/plane1/browser-ops/click`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({
        sessionId: 'sess-http-bops',
        selector: '#delete-prod-btn',
        requireHumanConfirm: true,
        humanConfirmationReceipt: receipt,
      }),
    });
    expect(confirmedClick.status).toBe(200);

    // Replaying the exact same single-use receipt MUST be rejected by FileBackedConsumedReceiptStore
    const replayClick = await fetch(`${addr.url}/api/plane1/browser-ops/click`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({
        sessionId: 'sess-http-bops',
        selector: '#delete-prod-btn',
        requireHumanConfirm: true,
        humanConfirmationReceipt: receipt,
      }),
    });
    expect(replayClick.status).toBe(409);
    const replayJson = (await replayClick.json()) as { code: string };
    expect(replayJson.code).toBe('INVALID_CONFIRMATION_RECEIPT');

    // 3. Automation Jobs read-only view
    const autoJobs = (await (
      await fetch(`${addr.url}/api/plane1/automation/jobs`)
    ).json()) as Plane1AutomationJobsResponse;
    expect(autoJobs.ok).toBe(true);
    expect(autoJobs.jobs.map((j) => j.jobId)).toContain('job_daily_check');

    // 4. Remote Runner Nodes & HTTP /api/plane1/runner/dispatch containment policy + plane2 isolation fail-closed
    const runnerNodes = (await (
      await fetch(`${addr.url}/api/plane1/runner/nodes`)
    ).json()) as Plane1RunnerNodesResponse;
    expect(runnerNodes.eligiblePlane1NodeIds).toEqual(['mac-mini-runner']);
    expect(runnerNodes.excludedPlane2NodeIds).toEqual(['n1x-vllm-node']);

    // P1: kernel_cgroup_v2 required against posix_pgid_fd_fence node -> fail-closed 403 BEFORE dispatch!
    const containmentReject = await fetch(`${addr.url}/api/plane1/runner/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({
        nodeId: 'mac-mini-runner',
        dispatchId: 'disp_http_containment_01',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        requiredContainmentLevel: 'kernel_cgroup_v2',
      }),
    });
    expect(containmentReject.status).toBe(403);
    const containmentJson = (await containmentReject.json()) as {
      code: string;
      actualContainmentLevel: string;
      requiredContainmentLevel: string;
    };
    expect(containmentJson.code).toBe('ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION');
    expect(containmentJson.actualContainmentLevel).toBe('posix_pgid_fd_fence');
    expect(containmentJson.requiredContainmentLevel).toBe('kernel_cgroup_v2');

    // Plane 2 inference node forbidden -> 403 ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN
    const plane2Reject = await fetch(`${addr.url}/api/plane1/runner/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
      body: JSON.stringify({
        nodeId: 'n1x-vllm-node',
        dispatchId: 'disp_http_plane2_01',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
      }),
    });
    expect(plane2Reject.status).toBe(403);
    const plane2Json = (await plane2Reject.json()) as { code: string };
    expect(plane2Json.code).toBe('ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN');

    // 5. Mobile Commute F07/C01 view & offline approval refusal
    const commute = (await (
      await fetch(`${addr.url}/api/plane1/mobile/commute`)
    ).json()) as Plane1MobileCommuteResponse;
    expect(commute.ok).toBe(true);
    expect(commute.snapshot.tabs.length).toBe(3);

    // Unauthenticated/offline commute approval is blocked by F07
    const offlineDecision = await fetch(
      `${addr.url}/api/plane1/mobile/commute/decision`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
        },
        body: JSON.stringify({ cardId: 'any_card', decision: 'approve' }),
      },
    );
    expect(offlineDecision.ok).toBe(false);
    const offlineJson = (await offlineDecision.json()) as {
      ok: boolean;
      blockedByF07: boolean;
      localReceiptGenerated: false;
    };
    expect(offlineJson.ok).toBe(false);
    expect(offlineJson.localReceiptGenerated).toBe(false);
  });
});
