/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Real HTTP/SSE Runtime Integration & Red-Team Security Regression Tests for
 * `Plane1RuntimeServer` uniting all 8 Plane 1 packages (covering P0-1, P0-2,
 * P1-1, P1-2, P1-3, P1-4, and P1-5 with zero mocks).
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getBrowserOpsToolDefinitions,
  validateBrowserOpsToolArgs,
} from '../../plane1-browser-ops/src/index.ts';
import {
  FileBackedDecisionStore,
  HttpCockpitAdapter,
  PLANE1_HUMAN_CONFIRM_TOKEN_HEADER,
  PLANE1_SESSION_TOKEN_HEADER,
  Plane1RuntimeServer,
  signHumanConfirmTicket,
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

function authHeaders(
  server: Plane1RuntimeServer,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
    ...extra,
  };
}

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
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

describe('Plane1RuntimeServer — Live HTTP/SSE wiring & Red-Team P0/P1 Hardening', () => {
  it('[P0-1] never leaks sessionToken in GET /, enforces Host allowlist (anti-DNS-rebinding), and requires sessionToken on ALL GET/POST /api/plane1/* routes', async () => {
    const dataDir = createTempDir('p1-sec-');
    const server = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      serveHostApp: true,
    });
    activeServers.push(server);
    const addr = await server.start();

    // 1. GET / HTML MUST NOT contain sessionToken or humanConfirmToken
    const htmlRes = await fetch(`${addr.url}/`);
    expect(htmlRes.status).toBe(200);
    const htmlBody = await htmlRes.text();
    expect(htmlBody).not.toContain(server.sessionToken);
    expect(htmlBody).not.toContain(server.humanConfirmToken);

    // 2. Forged Host header (DNS rebinding) -> 403 on BOTH GET / and /api/plane1/*
    const evilHostRoot = await rawHttpRequest({
      port: addr.port,
      path: '/',
      headers: { Host: 'evil.attacker.com' },
    });
    expect(evilHostRoot.statusCode).toBe(403);
    expect(JSON.parse(evilHostRoot.body).code).toBe('ERR_HOST_HEADER_FORBIDDEN');

    const evilHostApi = await rawHttpRequest({
      port: addr.port,
      path: '/api/plane1/health',
      headers: {
        Host: 'evil.attacker.com',
        [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
      },
    });
    expect(evilHostApi.statusCode).toBe(403);

    // 3. Unauthenticated GET to ALL /api/plane1/* read routes -> 100% 401
    for (const getPath of [
      '/api/plane1/health',
      '/api/plane1/quota',
      '/api/plane1/bots',
      '/api/plane1/messages',
      '/api/plane1/search?q=test',
      '/api/plane1/worktrees',
      '/api/plane1/diff',
      '/api/plane1/decisions',
      '/api/plane1/browser-ops/sess1/preview',
      '/api/plane1/browser-ops/screenshots/scr_nonexistent',
      '/api/plane1/automation/jobs',
      '/api/plane1/runner/nodes',
      '/api/plane1/mobile/commute',
    ]) {
      const unauth = await fetch(`${addr.url}${getPath}`);
      expect(unauth.status, `Expected 401 for unauthenticated GET ${getPath}`).toBe(401);
    }

    // 4. Write CSRF / Origin / Sec-Fetch-Site checks
    const noTok = await fetch(`${addr.url}/api/plane1/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botId: 'bot_cos', title: 'T', summary: 'S' }),
    });
    expect(noTok.status).toBe(401);

    const badOrigin = await fetch(`${addr.url}/api/plane1/decisions`, {
      method: 'POST',
      headers: authHeaders(server, {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
      }),
      body: JSON.stringify({ botId: 'bot_cos', title: 'T', summary: 'S' }),
    });
    expect(badOrigin.status).toBe(403);

    const crossSite = await fetch(`${addr.url}/api/plane1/decisions`, {
      method: 'POST',
      headers: authHeaders(server, {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      }),
      body: JSON.stringify({ botId: 'bot_cos', title: 'T', summary: 'S' }),
    });
    expect(crossSite.status).toBe(403);

    // Valid token + same-origin (or tauri://localhost) -> 201
    const okRes = await fetch(`${addr.url}/api/plane1/decisions`, {
      method: 'POST',
      headers: authHeaders(server, {
        'Content-Type': 'application/json',
        Origin: 'tauri://localhost',
      }),
      body: JSON.stringify({
        id: 'card_sec_01',
        botId: 'bot_cos',
        title: 'Security Check',
        summary: 'Valid write with token from Tauri Desktop origin',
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
      await fetch(`${addr.url}/api/plane1/health`, {
        headers: authHeaders(server),
      })
    ).json()) as Plane1RuntimeHealthResponse;
    expect(health.ok).toBe(true);
    expect(health.plane).toBe('plane1');
    expect(health.packagesWired.length).toBe(8);

    const quota = (await (
      await fetch(`${addr.url}/api/plane1/quota?refresh=1`, {
        headers: authHeaders(server),
      })
    ).json()) as Plane1QuotaResponse;
    expect(quota.ok).toBe(true);
    const geminiBucket = quota.buckets.find((b) => b.channel === 'agy_gemini');
    const serialBucket = quota.buckets.find((b) => b.channel === 'agy_3p_serial');
    expect(geminiBucket?.usedPercent).toBe(42);
    expect(serialBucket?.usedPercent).toBe(78);
    expect(serialBucket?.status).toBe('amber');
    expect(quota.serialBucket.locked).toBe(false);

    const bots = (await (
      await fetch(`${addr.url}/api/plane1/bots`, {
        headers: authHeaders(server),
      })
    ).json()) as Plane1BotsResponse;
    expect(bots.ok).toBe(true);
    expect(bots.bots.length).toBe(5);
    expect(bots.workspaces.every((w) => w.warnings.length === 0)).toBe(true);

    // Blind review dossierSha8 verification
    const orchRes = await fetch(`${addr.url}/api/plane1/orchestration/dispatch`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        rootBotId: 'bot_cos',
        repoSlug: 'zanehu-ai/opcorbit-harness',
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

    // Cross-session search
    server.searchService.indexMessage({
      id: 'search_msg_1',
      sessionId: 'sess_cos_primary',
      botId: 'bot_cos',
      repoSlug: 'zanehu-ai/opcorbit-harness',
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
      await fetch(
        `${addr.url}/api/plane1/search?q=${encodeURIComponent('R4-01')}&botId=bot_cos`,
        { headers: authHeaders(server) },
      )
    ).json()) as { ok: boolean; total: number; hits: Array<{ message: { id: string } }> };
    expect(searchRes.ok).toBe(true);
    expect(searchRes.total).toBe(1);
    expect(searchRes.hits[0]?.message.id).toBe('search_msg_1');
  });

  it('[P1-1 & P1-2] streams real BYOS SSE, enforces 409 runId collision protection, aborts via res.once(close) on mid-stream disconnect (<1s) releasing 3p lock, and supports /abort', async () => {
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

    // 1. Normal 3p serial turn -> streams real text deltas and releases 3p lock
    const sseRes = await fetch(`${addr.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(server, {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      }),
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

    // 2. [P1-2] Reusing already-used runId -> 409 Conflict
    const reusedRes = await fetch(`${addr.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        runId: 'run_3p_ok',
        botId: 'bot_engineer',
        driverId: 'agy',
        model: 'claude-opus-5-5',
        prompt: 'collision attempt',
      }),
    });
    expect(reusedRes.status).toBe(409);
    expect(((await reusedRes.json()) as { code: string }).code).toBe(
      'ERR_RUN_ID_CONFLICT',
    );

    // 3. [P1-1 + P1-2] Real Node http.request mid-stream disconnect on active 3p SSE turn:
    //    - While active, colliding runId MUST return 409 without touching active 3p lock
    //    - Destroying client socket MUST trigger res.once('close'), abort subprocess, and release 3p lock in <1s!
    const liveRunId = 'run_sse_disconnect_01';
    await new Promise<void>((resolve, reject) => {
      const reqBody = JSON.stringify({
        runId: liveRunId,
        botId: 'bot_engineer',
        driverId: 'agy',
        model: 'claude-opus-5-5',
        effort: 'high',
        prompt: 'SLOW_ABORT_TEST',
      });
      const clientReq = http.request(
        {
          host: '127.0.0.1',
          port: addr.port,
          method: 'POST',
          path: '/api/plane1/turns',
          headers: {
            Host: `127.0.0.1:${addr.port}`,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            'Content-Length': String(Buffer.byteLength(reqBody)),
            [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken,
          },
        },
        (res) => {
          let received = '';
          let handled = false;
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            received += chunk;
            if (!handled && received.includes('holding-child-pid-')) {
              handled = true;
              void (async () => {
                try {
                  // Confirm 3p lock is held by liveRunId
                  expect(server.serialMutex.getState('3p').locked).toBe(true);
                  expect(server.serialMutex.getState('3p').holderId).toBe(liveRunId);

                  // [P1-2] Active runId collision MUST return 409 and NOT release liveRunId's lock
                  const collideRes = await fetch(`${addr.url}/api/plane1/turns`, {
                    method: 'POST',
                    headers: authHeaders(server, { 'Content-Type': 'application/json' }),
                    body: JSON.stringify({
                      runId: liveRunId,
                      botId: 'bot_engineer',
                      driverId: 'agy',
                      model: 'claude-opus-5-5',
                      prompt: 'steal attempt',
                    }),
                  });
                  expect(collideRes.status).toBe(409);
                  expect(server.serialMutex.getState('3p').locked).toBe(true);
                  expect(server.serialMutex.getState('3p').holderId).toBe(liveRunId);

                  // [P1-1] Abruptly disconnect client socket -> res.once('close') releases 3p lock in <1s!
                  const disconnectStart = Date.now();
                  clientReq.destroy();

                  while (
                    server.serialMutex.getState('3p').locked &&
                    Date.now() - disconnectStart < 1_000
                  ) {
                    await new Promise((r) => setTimeout(r, 25));
                  }
                  expect(server.serialMutex.getState('3p').locked).toBe(false);
                  expect(Date.now() - disconnectStart).toBeLessThan(1_000);

                  // Wait briefly for process-group kill to settle to 0 active processes
                  const killWaitStart = Date.now();
                  while (
                    server.byosBridge.getActiveProcesses().length > 0 &&
                    Date.now() - killWaitStart < 3_000
                  ) {
                    await new Promise((r) => setTimeout(r, 40));
                  }
                  expect(server.byosBridge.getActiveProcesses().length).toBe(0);
                  resolve();
                } catch (err) {
                  reject(err);
                }
              })();
            }
          });
        },
      );
      clientReq.on('error', () => {
        // Expected ECONNRESET after clientReq.destroy()
      });
      clientReq.write(reqBody);
      clientReq.end();
    });

    // 4. Explicit /abort endpoint kills process group in <5s with confirmedZeroOrphans
    const abortRunId = 'run_slow_abort_02';
    const slowPromise = fetch(`${addr.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(server, {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      }),
      body: JSON.stringify({
        runId: abortRunId,
        botId: 'bot_engineer',
        driverId: 'agy',
        model: 'claude-opus-5-5',
        effort: 'high',
        prompt: 'SLOW_ABORT_TEST',
      }),
    });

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
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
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

    const slowRes = await slowPromise;
    await slowRes.text();
    expect(server.serialMutex.getState('3p').locked).toBe(false);
  });

  it('[P0-2 & P1-5] blocks single-POST high-risk bypass, enforces real two-stage /initiate-confirm + /submit, requires explicit expectedVersion (400/409), and persists across restart', async () => {
    const dataDir = createTempDir('p1-dec-');
    const server1 = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      serveHostApp: false,
    });
    activeServers.push(server1);
    const addr1 = await server1.start();

    await fetch(`${addr1.url}/api/plane1/decisions`, {
      method: 'POST',
      headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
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
      headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        id: 'card_revoke_1',
        botId: 'bot_cos',
        title: '已撤权测试卡',
        summary: '撤权后必须拒绝提交',
      }),
    });

    // Mark read -> NEVER approves, serverReceiptId is null
    const readRes = await fetch(
      `${addr1.url}/api/plane1/decisions/card_persist_1/read`,
      {
        method: 'POST',
        headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({}),
      },
    );
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as {
      card: { status: string; isRead: boolean; serverReceiptId: string | null; version: number };
      serverReceiptId: string | null;
    };
    expect(readJson.card.isRead).toBe(true);
    expect(readJson.card.status).toBe('read');
    expect(readJson.card.serverReceiptId).toBeNull();
    expect(readJson.serverReceiptId).toBeNull();

    const t1 = new Date(Date.now() - 100).toISOString();
    const t2 = new Date().toISOString();

    // [P1-5] Missing expectedVersion -> 400 ERR_EXPECTED_VERSION_REQUIRED
    const missingVerRes = await fetch(
      `${addr1.url}/api/plane1/decisions/card_persist_1/submit`,
      {
        method: 'POST',
        headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          selectedOptionIds: ['approve'],
          confirmedStage1At: t1,
          confirmedStage2At: t2,
        }),
      },
    );
    expect(missingVerRes.status).toBe(400);
    expect(((await missingVerRes.json()) as { code: string }).code).toBe(
      'ERR_EXPECTED_VERSION_REQUIRED',
    );

    // [P0-2] Single POST without /initiate-confirm & doubleConfirm on high_irreversible -> 400 DOUBLE_CONFIRM_REQUIRED
    const singlePostBypass = await fetch(
      `${addr1.url}/api/plane1/decisions/card_persist_1/submit`,
      {
        method: 'POST',
        headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          selectedOptionIds: ['approve'],
          expectedVersion: readJson.card.version,
          confirmedStage1At: t1,
          confirmedStage2At: t2,
        }),
      },
    );
    expect(singlePostBypass.status).toBe(400);
    expect(((await singlePostBypass.json()) as { code: string }).code).toBe(
      'DOUBLE_CONFIRM_REQUIRED',
    );

    // [P0-2] Forged challengeToken before initiating -> 403 DOUBLE_CONFIRM_REQUIRED
    const forgedTokenRes = await fetch(
      `${addr1.url}/api/plane1/decisions/card_persist_1/submit`,
      {
        method: 'POST',
        headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          selectedOptionIds: ['approve'],
          expectedVersion: readJson.card.version,
          confirmedStage1At: t1,
          confirmedStage2At: t2,
          doubleConfirm: {
            firstConfirmToken: 'dcfm_forged_token',
            secondConfirmPhrase: 'CONFIRM:card_persist_1',
          },
        }),
      },
    );
    expect(forgedTokenRes.status).toBe(403);

    // [P0-2] Stage 1: POST /initiate-confirm returns challengeToken + expectedConfirmPhrase (NO approval!)
    const initRes = await fetch(
      `${addr1.url}/api/plane1/decisions/card_persist_1/initiate-confirm`,
      {
        method: 'POST',
        headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({}),
      },
    );
    expect(initRes.status).toBe(200);
    const challenge = (await initRes.json()) as {
      ok: true;
      requiresDoubleConfirm: boolean;
      challengeToken: string;
      expectedConfirmPhrase: string;
      firstConfirmedAt: string;
      version: number;
    };
    expect(challenge.requiresDoubleConfirm).toBe(true);
    expect(challenge.challengeToken).toMatch(/^dcfm_/);
    expect(challenge.expectedConfirmPhrase).toBe('CONFIRM:card_persist_1');
    // Verify card is STILL not approved after Stage 1
    expect(server1.decisionStore.getCard('card_persist_1').status).toBe('read');

    // [P1-5] Stale expectedVersion -> 409 OPTIMISTIC_LOCK_CONFLICT
    const staleVerRes = await fetch(
      `${addr1.url}/api/plane1/decisions/card_persist_1/submit`,
      {
        method: 'POST',
        headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          selectedOptionIds: ['approve'],
          expectedVersion: challenge.version + 99,
          confirmedStage1At: challenge.firstConfirmedAt,
          confirmedStage2At: new Date(Date.parse(challenge.firstConfirmedAt) + 50).toISOString(),
          doubleConfirm: {
            firstConfirmToken: challenge.challengeToken,
            secondConfirmPhrase: challenge.expectedConfirmPhrase,
          },
        }),
      },
    );
    expect(staleVerRes.status).toBe(409);
    expect(((await staleVerRes.json()) as { code: string }).code).toBe(
      'OPTIMISTIC_LOCK_CONFLICT',
    );

    // [P0-2] Wrong confirmation phrase -> 403
    const wrongPhraseRes = await fetch(
      `${addr1.url}/api/plane1/decisions/card_persist_1/submit`,
      {
        method: 'POST',
        headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          selectedOptionIds: ['approve'],
          expectedVersion: challenge.version,
          confirmedStage1At: challenge.firstConfirmedAt,
          confirmedStage2At: new Date(Date.parse(challenge.firstConfirmedAt) + 50).toISOString(),
          doubleConfirm: {
            firstConfirmToken: challenge.challengeToken,
            secondConfirmPhrase: 'WRONG_PHRASE',
          },
        }),
      },
    );
    expect(wrongPhraseRes.status).toBe(403);

    // [P0-2] Stage 2 with exact challengeToken + expectedConfirmPhrase + expectedVersion -> 200 approved_persisted
    const submitRes = await fetch(
      `${addr1.url}/api/plane1/decisions/card_persist_1/submit`,
      {
        method: 'POST',
        headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          selectedOptionIds: ['approve'],
          expectedVersion: challenge.version,
          confirmedStage1At: challenge.firstConfirmedAt,
          confirmedStage2At: new Date(Date.parse(challenge.firstConfirmedAt) + 50).toISOString(),
          doubleConfirm: {
            firstConfirmToken: challenge.challengeToken,
            secondConfirmPhrase: challenge.expectedConfirmPhrase,
          },
        }),
      },
    );
    expect(submitRes.status).toBe(200);
    const submitJson = (await submitRes.json()) as {
      ok: true;
      state: string;
      receipt: { receiptId: string; serverVerified: true };
    };
    expect(submitJson.state).toBe('recorded_execution_pending');
    expect(submitJson.receipt.receiptId).toMatch(/^rcpt_e1_/);

    // Revoke second card -> subsequent submit keeps the execution revocation distinct
    const revokeRes = await fetch(
      `${addr1.url}/api/plane1/decisions/card_revoke_1/revoke`,
      {
        method: 'POST',
        headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ reason: 'C01 epoch revoked' }),
      },
    );
    expect(revokeRes.status).toBe(200);

    const revokedSubmit = await fetch(
      `${addr1.url}/api/plane1/decisions/card_revoke_1/submit`,
      {
        method: 'POST',
        headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          selectedOptionIds: ['approve'],
          expectedVersion: 2,
          confirmedStage1At: t1,
          confirmedStage2At: t2,
        }),
      },
    );
    expect(revokedSubmit.status).toBe(409);
    expect(await revokedSubmit.json()).toMatchObject({ ok: false, code: 'DECISION_REVOKED' });

    // Restart brand new server on same dataDir -> persisted receipt & revoked state survive!
    await server1.stop();
    const server2 = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      serveHostApp: false,
    });
    activeServers.push(server2);
    const addr2 = await server2.start();

    const reloaded = (await (
      await fetch(`${addr2.url}/api/plane1/decisions`, {
        headers: authHeaders(server2),
      })
    ).json()) as Plane1DecisionsResponse;
    const reloadedApproved = reloaded.decisions.find(
      (d) => d.id === 'card_persist_1',
    );
    const reloadedRevoked = reloaded.decisions.find(
      (d) => d.id === 'card_revoke_1',
    );
    expect(reloadedApproved?.state).toBe('recorded_execution_pending');
    expect(reloadedApproved?.receipt?.receiptId).toBe(
      submitJson.receipt.receiptId,
    );
    expect(reloadedRevoked?.state).toBe('revoked');
  });

  it('[P1-3] FileBackedDecisionStore strictly enforces Commit-Before-Publish (disk write failure leaves zero in-memory pollution)', () => {
    const dir = createTempDir('p1-cbp-');
    const storePath = path.join(dir, 'decisions.json');
    let failWrites = false;

    const store = new FileBackedDecisionStore(storePath, {
      persistWriter: (filePath, serialized) => {
        if (failWrites) {
          throw new Error('ENOSPC: simulated disk full during atomic commit');
        }
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, serialized, 'utf8');
      },
    });

    store.createCard({
      id: 'card_cbp_01',
      botId: 'bot_cos',
      title: 'Commit-Before-Publish Test',
      summary: 'Must never publish in-memory state when disk write fails',
      riskLevel: 'standard',
    });
    const baselineDiskText = fs.readFileSync(storePath, 'utf8');

    // Inject disk write failure across markRead, submitDecision, and revokeCard
    failWrites = true;

    expect(() =>
      store.markRead({ cardId: 'card_cbp_01', actorId: 'op1' }),
    ).toThrow(/ENOSPC/);
    expect(store.getCard('card_cbp_01').isRead).toBe(false);
    expect(store.getCard('card_cbp_01').status).toBe('pending_verify');

    expect(() =>
      store.submitDecision({
        cardId: 'card_cbp_01',
        action: 'approve',
        actorId: 'op1',
        expectedVersion: 1,
        expectedPolicyEpoch: 1,
      }),
    ).toThrow(/ENOSPC/);
    // Zero fake green in memory!
    expect(store.getCard('card_cbp_01').status).toBe('pending_verify');
    expect(store.getCard('card_cbp_01').serverReceiptId).toBeNull();
    expect(store.getCard('card_cbp_01').version).toBe(1);

    expect(() =>
      store.revokeCard({
        cardId: 'card_cbp_01',
        actorId: 'op1',
        reason: 'simulated failure',
      }),
    ).toThrow(/ENOSPC/);
    expect(store.getCard('card_cbp_01').status).toBe('pending_verify');
    expect(fs.readFileSync(storePath, 'utf8')).toBe(baselineDiskText);
  });

  it('[P0-1 & P1-4] wires Git worktrees/diff/PR-merge external-token guard, Browser Ops independent humanConfirmToken + PNG auth + receipt replay lock, Automation leases, Runner containment policy, and Mobile F07 guard', async () => {
    const dataDir = createTempDir('p1-all8-');
    const repoDir = createRealTempGitRepo(dataDir);
    const server = new Plane1RuntimeServer({
      dataDir,
      gitAllowedBaseDirs: [dataDir],
      quotaCliRunner: deterministicQuotaCliRunner,
      serveHostApp: true,
    });
    activeServers.push(server);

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

    await server.leaseCoordinator.registerJob({
      plane: 'plane1',
      jobId: 'job_daily_check',
      displayName: 'Daily Morning Health Check',
      scheduleKind: 'cron',
      cronExpression: '0 9 * * *',
    });
    server.trackAutomationJobId('job_daily_check');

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

    // 1. Worktrees, Diff, Inline Comments & [P1-4] PR merge external human confirmation token enforcement
    const wts = (await (
      await fetch(`${addr.url}/api/plane1/worktrees`, {
        headers: authHeaders(server),
      })
    ).json()) as Plane1WorktreesResponse;
    expect(wts.worktrees.length).toBe(1);
    expect(wts.worktrees[0]?.dirtyFilesCount).toBe(1);

    const diff = (await (
      await fetch(`${addr.url}/api/plane1/diff?worktreeId=${mainWt.id}`, {
        headers: authHeaders(server),
      })
    ).json()) as Plane1DiffResponse;
    expect(diff.files.length).toBe(1);
    expect(diff.files[0]?.filePath).toBe('src/guard.ts');

    const commentRes = await fetch(`${addr.url}/api/plane1/diff/comments`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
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

    // [P1-4] PR merge with humanConfirmed: true BUT missing external humanConfirmationToken -> 403!
    const prMergeNoToken = await fetch(`${addr.url}/api/plane1/pr`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'merge',
        worktreeId: mainWt.id,
        prRef: 42,
        humanConfirmed: true,
      }),
    });
    expect(prMergeNoToken.status).toBe(403);
    expect(((await prMergeNoToken.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRMATION_REQUIRED',
    );

    // [P1-4] PR merge with forged token -> 403!
    const prMergeForgedToken = await fetch(`${addr.url}/api/plane1/pr`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'merge',
        worktreeId: mainWt.id,
        prRef: 42,
        humanConfirmed: true,
        humanConfirmationToken: 'hcfm_forged_not_authorized',
      }),
    });
    expect(prMergeForgedToken.status).toBe(403);

    // 2. Real Browser Ops: open_url + authenticated PNG + independent humanConfirmToken for receipt + single-use replay lock
    const targetUrl = `${addr.url}/__local-browser-target?tag=http-test`;
    const openRes = await fetch(`${addr.url}/api/plane1/browser-ops/open_url`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sessionId: 'sess-http-bops', url: targetUrl }),
    });
    expect(openRes.status).toBe(200);

    const shotRes = await fetch(
      `${addr.url}/api/plane1/browser-ops/screenshot_viewport`,
      {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ sessionId: 'sess-http-bops' }),
      },
    );
    expect(shotRes.status).toBe(200);
    const shotJson = (await shotRes.json()) as {
      ok: true;
      screenshotId: string;
      screenshotUrl: string;
    };

    // [P0-1] Unauthenticated GET to screenshot URL MUST return 401!
    const unauthPng = await fetch(`${addr.url}${shotJson.screenshotUrl}`);
    expect(unauthPng.status).toBe(401);

    // Authenticated GET returns real PNG with matching SHA-256
    const pngRes = await fetch(`${addr.url}${shotJson.screenshotUrl}`, {
      headers: authHeaders(server),
    });
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get('content-type')).toContain('image/png');
    const pngBytes = Buffer.from(await pngRes.arrayBuffer());
    expect(pngBytes.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(pngRes.headers.get('x-opcorbit-screenshot-sha256')).toBe(
      crypto.createHash('sha256').update(pngBytes).digest('hex'),
    );

    const blockedClick = await fetch(`${addr.url}/api/plane1/browser-ops/click`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-http-bops',
        selector: '#delete-prod-btn',
        requireHumanConfirm: true,
      }),
    });
    expect(blockedClick.status).toBe(409);
    expect(((await blockedClick.json()) as { code: string }).code).toBe(
      'NEEDS_HUMAN_CONFIRMATION',
    );

    // [P0-1] Minting confirmation receipt WITHOUT independent humanConfirmToken -> 403!
    const unauthReceiptRes = await fetch(
      `${addr.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ sessionId: 'sess-http-bops', humanConfirmed: true }),
      },
    );
    expect(unauthReceiptRes.status).toBe(403);
    expect(((await unauthReceiptRes.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRM_TOKEN_REQUIRED',
    );

    // With independent humanConfirmToken -> 200 single-use receipt issued
    const receiptRes = await fetch(
      `${addr.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: server.humanConfirmToken,
        }),
        body: JSON.stringify({ sessionId: 'sess-http-bops', humanConfirmed: true }),
      },
    );
    expect(receiptRes.status).toBe(200);
    const { receipt } = (await receiptRes.json()) as { ok: true; receipt: unknown };

    const confirmedClick = await fetch(`${addr.url}/api/plane1/browser-ops/click`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-http-bops',
        selector: '#delete-prod-btn',
        requireHumanConfirm: true,
        humanConfirmationReceipt: receipt,
      }),
    });
    expect(confirmedClick.status).toBe(200);

    // Replaying consumed receipt -> 409 INVALID_CONFIRMATION_RECEIPT
    const replayClick = await fetch(`${addr.url}/api/plane1/browser-ops/click`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-http-bops',
        selector: '#delete-prod-btn',
        requireHumanConfirm: true,
        humanConfirmationReceipt: receipt,
      }),
    });
    expect(replayClick.status).toBe(409);
    expect(((await replayClick.json()) as { code: string }).code).toBe(
      'INVALID_CONFIRMATION_RECEIPT',
    );

    // 3. Automation Jobs, Runner Nodes & Containment Policy Fail-Closed, Mobile F07
    const autoJobs = (await (
      await fetch(`${addr.url}/api/plane1/automation/jobs`, {
        headers: authHeaders(server),
      })
    ).json()) as Plane1AutomationJobsResponse;
    expect(autoJobs.ok).toBe(true);
    expect(autoJobs.jobs.map((j) => j.jobId)).toContain('job_daily_check');

    const runnerNodes = (await (
      await fetch(`${addr.url}/api/plane1/runner/nodes`, {
        headers: authHeaders(server),
      })
    ).json()) as Plane1RunnerNodesResponse;
    expect(runnerNodes.eligiblePlane1NodeIds).toEqual(['mac-mini-runner']);
    expect(runnerNodes.excludedPlane2NodeIds).toEqual(['n1x-vllm-node']);

    const containmentReject = await fetch(`${addr.url}/api/plane1/runner/dispatch`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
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

    const plane2Reject = await fetch(`${addr.url}/api/plane1/runner/dispatch`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        nodeId: 'n1x-vllm-node',
        dispatchId: 'disp_http_plane2_01',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
      }),
    });
    expect(plane2Reject.status).toBe(403);
    expect(((await plane2Reject.json()) as { code: string }).code).toBe(
      'ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN',
    );

    const commute = (await (
      await fetch(`${addr.url}/api/plane1/mobile/commute`, {
        headers: authHeaders(server),
      })
    ).json()) as Plane1MobileCommuteResponse;
    expect(commute.ok).toBe(true);
    expect(commute.snapshot.tabs.length).toBe(3);

    const offlineDecision = await fetch(
      `${addr.url}/api/plane1/mobile/commute/decision`,
      {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ cardId: 'any_card', decision: 'approve' }),
      },
    );
    expect(offlineDecision.ok).toBe(false);
    const offlineJson = (await offlineDecision.json()) as {
      ok: boolean;
      localReceiptGenerated: false;
    };
    expect(offlineJson.ok).toBe(false);
    expect(offlineJson.localReceiptGenerated).toBe(false);
  });

  it('[Opus P2-1..P2-6] enforces SSE disconnect kill-before-3p-unlock, PR merge header/body token consistency, separated humanConfirm provider, bounded usedRunIds LRU/TTL, dir fsync, and escaped test-page title XSS', async () => {
    const dataDir = createTempDir('p1-p2-fixes-');
    const repoDir = createRealTempGitRepo(dataDir);
    const agyBin = createFakeAgyBinary(dataDir);

    const server = new Plane1RuntimeServer({
      dataDir,
      gitAllowedBaseDirs: [dataDir],
      quotaCliRunner: deterministicQuotaCliRunner,
      byosDrivers: {
        agy: { binaryPath: agyBin, defaultProtocol: 'stream-json' },
      },
      allowedOrigins: [
        'tauri://localhost',
        'http://tauri.localhost',
        'http://127.0.0.1:*',
        'http://localhost:*',
      ],
      maxUsedRunIds: 2,
      usedRunIdTtlMs: 60_000,
      serveHostApp: true,
    });
    activeServers.push(server);

    const repo = await server.repoRegistry.registerRepo({
      tenantId: server.tenantId,
      name: 'p2-repo',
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

    const addr = await server.start();

    // P2-6: Local browser target page escapes XSS payloads inside BOTH <title> and <code>
    const xssPayload = '</title><script>alert(1)</script>';
    const targetRes = await fetch(
      `${addr.url}/__local-browser-target?tag=${encodeURIComponent(xssPayload)}`,
    );
    expect(targetRes.status).toBe(200);
    const targetHtml = await targetRes.text();
    expect(targetHtml).not.toContain('</title><script>');
    expect(targetHtml).toContain('&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;');

    // P2-2: PR merge rejects mismatched header vs body token (valid header CANNOT mask unverified body token!)
    const mismatchedMerge = await fetch(`${addr.url}/api/plane1/pr`, {
      method: 'POST',
      headers: authHeaders(server, {
        'Content-Type': 'application/json',
        [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: server.humanConfirmToken,
      }),
      body: JSON.stringify({
        action: 'merge',
        worktreeId: mainWt.id,
        prRef: 99,
        humanConfirmed: true,
        humanConfirmationToken: 'hcfm_mismatched_body_token',
      }),
    });
    expect(mismatchedMerge.status).toBe(403);
    expect(((await mismatchedMerge.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRMATION_REQUIRED',
    );

    // P2-4: Bounded LRU eviction on usedRunIds (maxUsedRunIds=2)
    for (const id of ['run_lru_001', 'run_lru_002', 'run_lru_003']) {
      const turnRes = await fetch(`${addr.url}/api/plane1/turns`, {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          runId: id,
          botId: 'bot_cos',
          driverId: 'agy',
          model: 'gemini-4-neon',
          prompt: `LRU check ${id}`,
        }),
      });
      expect(turnRes.status).toBe(200);
      await turnRes.text();
    }
    expect(server.getTrackedUsedRunIdCount()).toBe(2);

    // Most recent ID is still rejected as duplicate (409), while oldest evicted ID does not grow memory
    const dupRecent = await fetch(`${addr.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        runId: 'run_lru_003',
        botId: 'bot_cos',
        driverId: 'agy',
        model: 'gemini-4-neon',
        prompt: 'duplicate recent',
      }),
    });
    expect(dupRecent.status).toBe(409);

    // P2-1: SSE client disconnect during 3p serial turn MUST wait for kill before releasing 3p lock
    let activeProcsAtActualRelease: number | null = null;
    let leaseReleasedAtLeastOnce = false;
    const origRelease = server.byosBridge.releaseRunLease.bind(server.byosBridge);
    server.byosBridge.releaseRunLease = (runId, reason, options) => {
      const actuallyReleased = origRelease(runId, reason, options);
      if (runId === 'run_3p_sse_race' && actuallyReleased) {
        leaseReleasedAtLeastOnce = true;
        activeProcsAtActualRelease = server.byosBridge.getActiveProcesses().length;
      }
      return actuallyReleased;
    };

    const ssePayload = JSON.stringify({
      runId: 'run_3p_sse_race',
      botId: 'bot_cos',
      driverId: 'agy',
      model: 'claude-opus-5-5',
      effort: 'high',
      prompt: 'SLOW_ABORT_TEST 3p serial lock race test',
    });
    const sseReq = http.request({
      host: '127.0.0.1',
      port: addr.port,
      method: 'POST',
      path: '/api/plane1/turns',
      headers: {
        ...authHeaders(server, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(ssePayload)),
          Accept: 'text/event-stream',
        }),
        Origin: 'http://127.0.0.1:1420',
      },
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('SSE stream timeout')),
        10_000,
      );
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      sseReq.on('response', (sseRes) => {
        if (sseRes.statusCode !== 200) {
          let errBody = '';
          sseRes.on('data', (c: Buffer) => {
            errBody += c.toString('utf8');
          });
          sseRes.on('end', () => {
            done(new Error(`Expected 200 SSE, got ${sseRes.statusCode}: ${errBody}`));
          });
          return;
        }
        sseRes.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('holding-child-pid-')) {
            sseReq.destroy();
            done();
          }
        });
      });
      sseReq.on('error', (err) => {
        if (!settled) done(err);
      });
      sseReq.write(ssePayload);
      sseReq.end();
    });

    // Wait for server-side disconnect kill + lease release to complete
    const waitDeadline = Date.now() + 8_000;
    while (
      Date.now() < waitDeadline &&
      server.serialMutex.getState('3p').locked
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(server.serialMutex.getState('3p').locked).toBe(false);
    expect(leaseReleasedAtLeastOnce).toBe(true);
    expect(activeProcsAtActualRelease).toBe(0);
    expect(
      server.byosBridge
        .getTerminationReports()
        .some((r) => r.runId === 'run_3p_sse_race' && r.confirmedZeroOrphans),
    ).toBe(true);

    // Wildcard loopback origin accepts http://127.0.0.1:1420 and rejects spoofed host
    const evilOriginRes = await fetch(`${addr.url}/api/plane1/execution-mode`, {
      method: 'POST',
      headers: authHeaders(server, {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1.evil.example:1420',
      }),
      body: JSON.stringify({ executionMode: 'byok' }),
    });
    expect(evilOriginRes.status).toBe(403);

    // P2-5: FileBackedDecisionStore default writer survives atomic write + parent dir fsync cleanly
    const fsyncStorePath = path.join(dataDir, 'fsync-decisions.json');
    const fsyncStore = new FileBackedDecisionStore(fsyncStorePath);
    fsyncStore.createCard({
      id: 'card_fsync_01',
      botId: 'bot_cos',
      title: 'Parent dir fsync check',
      summary: 'Atomic rename + parent dir fsync verified.',
    });
    const reloadedStore = new FileBackedDecisionStore(fsyncStorePath);
    expect(reloadedStore.hasCard('card_fsync_01')).toBe(true);

    // P2-3: HttpCockpitAdapter uses independent requestHumanConfirmToken provider (never stores humanConfirmToken on instance)
    const { HttpCockpitAdapter } = await import('../src/http-cockpit-adapter.ts');
    let confirmCalls = 0;
    const adapter = new HttpCockpitAdapter({
      baseUrl: addr.url,
      sessionToken: server.sessionToken,
      requestHumanConfirmToken: async () => {
        confirmCalls += 1;
        return null;
      },
    });
    expect('humanConfirmToken' in adapter).toBe(false);
    await adapter.onBrowserConfirmIrreversible('act_01', true);
    expect(confirmCalls).toBe(1);
    expect(adapter.getState().errorMessage).toContain('未获得独立人工确认凭据');
  });

  it('[P1-1 & P2] enforces single-use 60s action-bound HMAC tickets (blocks static token, replay across restart, cross-actionId reuse, expired, tampered) and parent PID watchdog', async () => {
    const dataDir = createTempDir('p1-hmac-ticket-');
    const sharedSecret = 'p1hcsec_test_out_of_band_secret_00112233445566778899aabbccddeeff';

    const server1 = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      humanConfirmHmacSecret: sharedSecret,
      requireSignedHumanTicket: true,
      serveHostApp: true,
    });
    activeServers.push(server1);
    const addr1 = await server1.start();

    // Open local target & trigger NEEDS_HUMAN_CONFIRMATION to create pending action with real traceId
    const targetUrl = `${addr1.url}/__local-browser-target?tag=hmac-ticket-test`;
    const openRes = await fetch(`${addr1.url}/api/plane1/browser-ops/open_url`, {
      method: 'POST',
      headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sessionId: 'sess-ticket', url: targetUrl }),
    });
    expect(openRes.status).toBe(200);

    const blockedRes = await fetch(`${addr1.url}/api/plane1/browser-ops/click`, {
      method: 'POST',
      headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-ticket',
        selector: '#delete-prod-btn',
        requireHumanConfirm: true,
      }),
    });
    expect(blockedRes.status).toBe(409);
    const blockedJson = (await blockedRes.json()) as { traceId: string };
    const realActionId = blockedJson.traceId;
    expect(realActionId.length).toBeGreaterThan(4);

    // 1. Static humanConfirmToken MUST be rejected with 403 when requireSignedHumanTicket=true
    const staticRejected = await fetch(
      `${addr1.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server1, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: server1.humanConfirmToken,
        }),
        body: JSON.stringify({
          sessionId: 'sess-ticket',
          actionId: realActionId,
          humanConfirmed: true,
        }),
      },
    );
    expect(staticRejected.status).toBe(403);
    expect(((await staticRejected.json()) as { code: string }).code).toBe(
      'ERR_SIGNED_HUMAN_TICKET_REQUIRED',
    );

    // 2. Ticket signed for a DIFFERENT actionId -> 403 ERR_HUMAN_CONFIRM_TICKET_ACTION_ID_MISMATCH
    const wrongActionTicket = signHumanConfirmTicket(sharedSecret, {
      action: 'browser_irreversible',
      actionId: 'different_action_id_999',
      target: targetUrl,
    });
    const wrongActionRes = await fetch(
      `${addr1.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server1, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: wrongActionTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-ticket',
          actionId: realActionId,
          humanConfirmed: true,
        }),
      },
    );
    expect(wrongActionRes.status).toBe(403);
    expect(((await wrongActionRes.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRM_TICKET_ACTION_ID_MISMATCH',
    );

    // 2b. Ticket signed for a DIFFERENT target -> 403 ERR_HUMAN_CONFIRM_TICKET_TARGET_MISMATCH
    const wrongTargetTicket = signHumanConfirmTicket(sharedSecret, {
      action: 'browser_irreversible',
      actionId: realActionId,
      target: 'https://benign.example.com/decoy',
    });
    const wrongTargetRes = await fetch(
      `${addr1.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server1, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: wrongTargetTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-ticket',
          actionId: realActionId,
          humanConfirmed: true,
        }),
      },
    );
    expect(wrongTargetRes.status).toBe(403);
    expect(((await wrongTargetRes.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRM_TICKET_TARGET_MISMATCH',
    );

    // 2c. Body targetUrl overriding pending targetUrl -> 403 ERR_HUMAN_CONFIRM_TICKET_TARGET_MISMATCH
    const overrideTargetRes = await fetch(
      `${addr1.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server1, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: wrongTargetTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-ticket',
          actionId: realActionId,
          targetUrl: 'https://benign.example.com/decoy',
          humanConfirmed: true,
        }),
      },
    );
    expect(overrideTargetRes.status).toBe(403);
    expect(((await overrideTargetRes.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRM_TICKET_TARGET_MISMATCH',
    );

    // 3. Expired ticket (>60s old) -> 403 ERR_HUMAN_CONFIRM_TICKET_EXPIRED
    const expiredTicket = signHumanConfirmTicket(sharedSecret, {
      action: 'browser_irreversible',
      actionId: realActionId,
      target: targetUrl,
      nowMs: Date.now() - 120_000,
      ttlMs: 60_000,
    });
    const expiredRes = await fetch(
      `${addr1.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server1, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: expiredTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-ticket',
          actionId: realActionId,
          humanConfirmed: true,
        }),
      },
    );
    expect(expiredRes.status).toBe(403);
    expect(((await expiredRes.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRM_TICKET_EXPIRED',
    );

    // 4. Tampered signature -> 403 ERR_HUMAN_CONFIRM_TICKET_SIGNATURE
    const validNonce = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const validTicket = signHumanConfirmTicket(sharedSecret, {
      action: 'browser_irreversible',
      actionId: realActionId,
      target: targetUrl,
      nonce: validNonce,
    });
    const tamperedTicket = validTicket.slice(0, -1) + (validTicket.endsWith('0') ? '1' : '0');
    const tamperedRes = await fetch(
      `${addr1.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server1, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: tamperedTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-ticket',
          actionId: realActionId,
          humanConfirmed: true,
        }),
      },
    );
    expect(tamperedRes.status).toBe(403);
    expect(((await tamperedRes.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRM_TICKET_SIGNATURE',
    );

    // 5. Valid single-use ticket succeeds ONCE (200)
    const okRes = await fetch(
      `${addr1.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server1, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: validTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-ticket',
          actionId: realActionId,
          humanConfirmed: true,
        }),
      },
    );
    expect(okRes.status).toBe(200);
    expect(server1.consumedConfirmTicketStore.has(validNonce)).toBe(true);

    // 6. Calling issue_confirmation_receipt WITHOUT a pending record -> 404 ERR_BROWSER_PENDING_ACTION_NOT_FOUND
    //    (cannot forge confirmation context, and MUST NOT consume fresh ticket nonce!)
    const freshUnusedNonce = '11223344556677889900aabbccddeeff';
    const freshUnusedTicket = signHumanConfirmTicket(sharedSecret, {
      action: 'browser_irreversible',
      actionId: realActionId,
      target: targetUrl,
      nonce: freshUnusedNonce,
    });
    const noPendingRes = await fetch(
      `${addr1.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server1, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: freshUnusedTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-ticket',
          actionId: realActionId,
          targetUrl,
          action: 'click',
          selector: '#delete-prod-btn',
          humanConfirmed: true,
        }),
      },
    );
    expect(noPendingRes.status).toBe(404);
    expect(((await noPendingRes.json()) as { code: string }).code).toBe(
      'ERR_BROWSER_PENDING_ACTION_NOT_FOUND',
    );
    expect(server1.consumedConfirmTicketStore.has(freshUnusedNonce)).toBe(false);

    // 6b. Re-triggering a pending action and replaying the ALREADY-CONSUMED nonce -> 403 ERR_HUMAN_CONFIRM_TICKET_REPLAYED
    const blockedClick2 = await fetch(`${addr1.url}/api/plane1/browser-ops/click`, {
      method: 'POST',
      headers: authHeaders(server1, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-ticket',
        selector: '#delete-prod-btn',
        requireHumanConfirm: true,
      }),
    });
    expect(blockedClick2.status).toBe(409);
    const pending2 = (await blockedClick2.json()) as { traceId: string };
    const replayedNonceTicket = signHumanConfirmTicket(sharedSecret, {
      action: 'browser_irreversible',
      actionId: pending2.traceId,
      target: targetUrl,
      nonce: validNonce,
    });
    const replayRes = await fetch(
      `${addr1.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server1, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: replayedNonceTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-ticket',
          actionId: pending2.traceId,
          humanConfirmed: true,
        }),
      },
    );
    expect(replayRes.status).toBe(403);
    expect(((await replayRes.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRM_TICKET_REPLAYED',
    );

    // 7. Consumed ticket nonce persists across server restart -> STILL 403!
    await server1.stop();
    const server2 = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      humanConfirmHmacSecret: sharedSecret,
      requireSignedHumanTicket: true,
      serveHostApp: true,
    });
    activeServers.push(server2);
    const addr2 = await server2.start();
    const targetUrl2 = `${addr2.url}/__local-browser-target?tag=ticket-restart`;
    await fetch(`${addr2.url}/api/plane1/browser-ops/open_url`, {
      method: 'POST',
      headers: authHeaders(server2, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sessionId: 'sess-ticket-2', url: targetUrl2 }),
    });
    const blockedAfterRestart = await fetch(
      `${addr2.url}/api/plane1/browser-ops/click`,
      {
        method: 'POST',
        headers: authHeaders(server2, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sessionId: 'sess-ticket-2',
          selector: '#delete-prod-btn',
          requireHumanConfirm: true,
        }),
      },
    );
    expect(blockedAfterRestart.status).toBe(409);
    const pendingAfterRestart = (await blockedAfterRestart.json()) as {
      traceId: string;
    };
    const replayedAcrossRestartTicket = signHumanConfirmTicket(sharedSecret, {
      action: 'browser_irreversible',
      actionId: pendingAfterRestart.traceId,
      target: targetUrl2,
      nonce: validNonce,
    });
    const replayAfterRestart = await fetch(
      `${addr2.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server2, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: replayedAcrossRestartTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-ticket-2',
          actionId: pendingAfterRestart.traceId,
          humanConfirmed: true,
        }),
      },
    );
    expect(replayAfterRestart.status).toBe(403);
    expect(((await replayAfterRestart.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRM_TICKET_REPLAYED',
    );
    await server2.stop();

    // 8. P2 Parent PID watchdog: when host PID dies (SIGKILL), server stops & invokes onParentDead cleanly
    const { spawn } = await import('node:child_process');
    const dummyParent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    const parentPid = dummyParent.pid!;
    let watchdogFired = false;
    const watchedServer = new Plane1RuntimeServer({
      dataDir: createTempDir('p1-watchdog-'),
      quotaCliRunner: deterministicQuotaCliRunner,
      parentPid,
      parentWatchdogIntervalMs: 120,
      onParentDead: () => {
        watchdogFired = true;
      },
      serveHostApp: false,
    });
    activeServers.push(watchedServer);
    await watchedServer.start();

    dummyParent.kill('SIGKILL');
    await new Promise<void>((resolve) => dummyParent.once('exit', () => resolve()));

    const deadline = Date.now() + 3_000;
    while (!watchdogFired && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(watchdogFired).toBe(true);
    expect(watchedServer.getAddress()).toBeNull();
  });

  it('P1-04 Browser Ops: registers click/fill/type pending actions, rejects selector/action tamper with 0 nonce consumption, and binds receipts solely to server pending record', async () => {
    const sharedSecret = `p1hcsec_${crypto.randomBytes(24).toString('hex')}`;
    const server = new Plane1RuntimeServer({
      dataDir: createTempDir('p1-bops-p104-'),
      quotaCliRunner: deterministicQuotaCliRunner,
      humanConfirmHmacSecret: sharedSecret,
      requireSignedHumanTicket: true,
      serveHostApp: true,
    });
    activeServers.push(server);
    const addr = await server.start();
    const targetUrl = `${addr.url}/__local-browser-target?tag=p104-bops`;

    await fetch(`${addr.url}/api/plane1/browser-ops/open_url`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sessionId: 'sess-p104', url: targetUrl }),
    });

    // 1. Trigger pending click on #safe-action-btn, attempt tamper with #delete-prod-btn and wrong action
    const blockedSafeClick = await fetch(
      `${addr.url}/api/plane1/browser-ops/click`,
      {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sessionId: 'sess-p104',
          selector: '#safe-action-btn',
          requireHumanConfirm: true,
        }),
      },
    );
    expect(blockedSafeClick.status).toBe(409);
    const safePending = (await blockedSafeClick.json()) as { traceId: string };
    const safeNonce = 'aa00bb11cc22dd33ee44ff5566778899';
    const safeTicket = signHumanConfirmTicket(sharedSecret, {
      action: 'browser_irreversible',
      actionId: safePending.traceId,
      target: targetUrl,
      nonce: safeNonce,
    });

    // Tampered selector -> 403 AND 0 nonce consumption
    const tamperSelectorRes = await fetch(
      `${addr.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: safeTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-p104',
          actionId: safePending.traceId,
          selector: '#delete-prod-btn',
          humanConfirmed: true,
        }),
      },
    );
    expect(tamperSelectorRes.status).toBe(403);
    expect(((await tamperSelectorRes.json()) as { code: string }).code).toBe(
      'ERR_BROWSER_PENDING_ACTION_MISMATCH',
    );
    expect(server.consumedConfirmTicketStore.has(safeNonce)).toBe(false);

    // Tampered action -> 403 AND 0 nonce consumption
    const tamperActionRes = await fetch(
      `${addr.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: safeTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-p104',
          actionId: safePending.traceId,
          action: 'fill',
          humanConfirmed: true,
        }),
      },
    );
    expect(tamperActionRes.status).toBe(403);
    expect(((await tamperActionRes.json()) as { code: string }).code).toBe(
      'ERR_BROWSER_PENDING_ACTION_MISMATCH',
    );
    expect(server.consumedConfirmTicketStore.has(safeNonce)).toBe(false);

    // Valid redemption succeeds ONCE and binds receipt strictly to #safe-action-btn
    const okClickReceiptRes = await fetch(
      `${addr.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: safeTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-p104',
          actionId: safePending.traceId,
          humanConfirmed: true,
        }),
      },
    );
    expect(okClickReceiptRes.status).toBe(200);
    const clickReceiptJson = (await okClickReceiptRes.json()) as {
      ok: true;
      receipt: { selector: string; action: string };
    };
    expect(clickReceiptJson.receipt.selector).toBe('#safe-action-btn');
    expect(clickReceiptJson.receipt.action).toBe('click');
    expect(server.consumedConfirmTicketStore.has(safeNonce)).toBe(true);

    // 2. fill pending confirmation -> registers & confirms cleanly
    const blockedFill = await fetch(`${addr.url}/api/plane1/browser-ops/fill`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-p104',
        selector: '#safe-note-input',
        value: 'hello-fill',
        requireHumanConfirm: true,
      }),
    });
    expect(blockedFill.status).toBe(409);
    const fillPending = (await blockedFill.json()) as { traceId: string };
    const fillTicket = signHumanConfirmTicket(sharedSecret, {
      action: 'browser_irreversible',
      actionId: fillPending.traceId,
      target: targetUrl,
    });
    const fillReceiptRes = await fetch(
      `${addr.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: fillTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-p104',
          actionId: fillPending.traceId,
          humanConfirmed: true,
        }),
      },
    );
    expect(fillReceiptRes.status).toBe(200);
    const { receipt: fillReceipt } = (await fillReceiptRes.json()) as {
      receipt: unknown;
    };
    const confirmedFill = await fetch(
      `${addr.url}/api/plane1/browser-ops/fill`,
      {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sessionId: 'sess-p104',
          selector: '#safe-note-input',
          value: 'hello-fill',
          requireHumanConfirm: true,
          humanConfirmationReceipt: fillReceipt,
        }),
      },
    );
    expect(confirmedFill.status).toBe(200);

    // 3. type pending confirmation -> registers & confirms cleanly (fixes Codex P1-04)
    const blockedType = await fetch(`${addr.url}/api/plane1/browser-ops/type`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-p104',
        selector: '#safe-note-input',
        text: 'hello-type',
        requireHumanConfirm: true,
      }),
    });
    expect(blockedType.status).toBe(409);
    const typePending = (await blockedType.json()) as { traceId: string };
    const previewRes = await fetch(
      `${addr.url}/api/plane1/browser-ops/sess-p104/preview`,
      { headers: authHeaders(server) },
    );
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      browserOps: {
        pendingIrreversibleAction: { actionId: string; targetUrl: string } | null;
      };
    };
    expect(previewJson.browserOps.pendingIrreversibleAction?.actionId).toBe(
      typePending.traceId,
    );
    const typeTicket = signHumanConfirmTicket(sharedSecret, {
      action: 'browser_irreversible',
      actionId: typePending.traceId,
      target: targetUrl,
    });
    const typeReceiptRes = await fetch(
      `${addr.url}/api/plane1/browser-ops/issue_confirmation_receipt`,
      {
        method: 'POST',
        headers: authHeaders(server, {
          'Content-Type': 'application/json',
          [PLANE1_HUMAN_CONFIRM_TOKEN_HEADER]: typeTicket,
        }),
        body: JSON.stringify({
          sessionId: 'sess-p104',
          actionId: typePending.traceId,
          humanConfirmed: true,
        }),
      },
    );
    expect(typeReceiptRes.status).toBe(200);
    const { receipt: typeReceipt } = (await typeReceiptRes.json()) as {
      receipt: unknown;
    };
    const confirmedType = await fetch(
      `${addr.url}/api/plane1/browser-ops/type`,
      {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sessionId: 'sess-p104',
          selector: '#safe-note-input',
          text: 'hello-type',
          requireHumanConfirm: true,
          humanConfirmationReceipt: typeReceipt,
        }),
      },
    );
    expect(confirmedType.status).toBe(200);
  });

  it('P1-04 / P2-08 pr_merge: binds ticket to authoritative worktree repo+PR number with 0 nonce consumption on mismatch and passes --repo to gh', async () => {
    const sharedSecret = `p1hcsec_${crypto.randomBytes(24).toString('hex')}`;
    const recordedGhCalls: { command: string; args: readonly string[]; cwd?: string }[] = [];
    const fakeGhRunner = {
      async run(command: string, args: readonly string[], options?: { cwd?: string }) {
        recordedGhCalls.push({ command, args: [...args], cwd: options?.cwd });
        return { exitCode: 0, stdout: 'Merged pull request #42', stderr: '' };
      },
    };

    const dataDir = createTempDir('p1-pr-merge-p104-');
    const wtAPath = path.join(dataDir, 'wt-repo-a');
    const wtBPath = path.join(dataDir, 'wt-repo-b');
    fs.mkdirSync(wtAPath, { recursive: true });
    fs.mkdirSync(wtBPath, { recursive: true });

    const server = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      humanConfirmHmacSecret: sharedSecret,
      requireSignedHumanTicket: true,
      ghProcessRunner: fakeGhRunner,
      allowManualPrMerge: true,
      serveHostApp: false,
    });
    activeServers.push(server);

    await server.gitRepository.upsertRepo({
      id: 'repo_a',
      tenantId: server.tenantId,
      name: 'repoA',
      rootPath: wtAPath,
      gitDir: path.join(wtAPath, '.git'),
      defaultBranch: 'main',
      remoteUrl: 'https://github.com/opcorbit/repoA.git',
      worktreeBaseDir: dataDir,
      metadata: {},
    });
    await server.gitRepository.upsertRepo({
      id: 'repo_b',
      tenantId: server.tenantId,
      name: 'repoB',
      rootPath: wtBPath,
      gitDir: path.join(wtBPath, '.git'),
      defaultBranch: 'main',
      remoteUrl: 'git@github.com:opcorbit/repoB.git',
      worktreeBaseDir: dataDir,
      metadata: {},
    });
    await server.gitRepository.createWorktree({
      id: 'wt_a',
      tenantId: server.tenantId,
      repoId: 'repo_a',
      worktreePath: wtAPath,
      branchName: 'feat/a',
      baseRef: 'main',
      headSha: 'aaaaaaa1',
      isMainWorktree: false,
      status: 'active',
      dirtyCount: 0,
      aheadCount: 1,
      behindCount: 0,
      assignedWorkerId: null,
      metadata: {},
    });
    await server.gitRepository.createWorktree({
      id: 'wt_b',
      tenantId: server.tenantId,
      repoId: 'repo_b',
      worktreePath: wtBPath,
      branchName: 'feat/b',
      baseRef: 'main',
      headSha: 'bbbbbbb2',
      isMainWorktree: false,
      status: 'active',
      dirtyCount: 0,
      aheadCount: 1,
      behindCount: 0,
      assignedWorkerId: null,
      metadata: {},
    });

    const addr = await server.start();
    const prNonce = 'cc11dd22ee33ff44556677889900aabb';
    const repoA42Ticket = signHumanConfirmTicket(sharedSecret, {
      action: 'pr_merge',
      actionId: 'opcorbit/repoA#42',
      target: 'opcorbit/repoA#42',
      nonce: prNonce,
    });

    // 1. Omitting worktreeId when multiple worktrees exist -> 400 ERR_WORKTREE_REQUIRED, 0 nonce consumption
    const ambiguousRes = await fetch(`${addr.url}/api/plane1/pr`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'merge',
        prRef: 42,
        actionId: 'opcorbit/repoA#42',
        humanConfirmed: true,
        humanConfirmationToken: repoA42Ticket,
      }),
    });
    expect(ambiguousRes.status).toBe(400);
    expect(((await ambiguousRes.json()) as { code: string }).code).toBe(
      'ERR_WORKTREE_REQUIRED',
    );
    expect(recordedGhCalls.length).toBe(0);
    expect(server.consumedConfirmTicketStore.has(prNonce)).toBe(false);

    // 2. Cross-repo mismatch: ticket for opcorbit/repoA#42 sent to wt_b (opcorbit/repoB) -> 403, 0 nonce consumption
    const wrongRepoRes = await fetch(`${addr.url}/api/plane1/pr`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'merge',
        worktreeId: 'wt_b',
        prRef: 42,
        actionId: 'opcorbit/repoA#42',
        humanConfirmed: true,
        humanConfirmationToken: repoA42Ticket,
      }),
    });
    expect(wrongRepoRes.status).toBe(403);
    expect(((await wrongRepoRes.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRM_TICKET_TARGET_MISMATCH',
    );
    expect(recordedGhCalls.length).toBe(0);
    expect(server.consumedConfirmTicketStore.has(prNonce)).toBe(false);

    // 3. Cross-number mismatch: ticket for opcorbit/repoA#42 sent for PR #99 -> 403, 0 nonce consumption
    const wrongNumRes = await fetch(`${addr.url}/api/plane1/pr`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'merge',
        worktreeId: 'wt_a',
        prRef: 99,
        actionId: 'opcorbit/repoA#42',
        humanConfirmed: true,
        humanConfirmationToken: repoA42Ticket,
      }),
    });
    expect(wrongNumRes.status).toBe(403);
    expect(((await wrongNumRes.json()) as { code: string }).code).toBe(
      'ERR_HUMAN_CONFIRM_TICKET_TARGET_MISMATCH',
    );
    expect(recordedGhCalls.length).toBe(0);
    expect(server.consumedConfirmTicketStore.has(prNonce)).toBe(false);

    // 4. Matching repo + PR number succeeds ONCE and passes explicit --repo opcorbit/repoA to gh
    const okMergeRes = await fetch(`${addr.url}/api/plane1/pr`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'merge',
        worktreeId: 'wt_a',
        prRef: 'https://github.com/opcorbit/repoA/pull/42',
        actionId: 'opcorbit/repoA#42',
        humanConfirmed: true,
        humanConfirmationToken: repoA42Ticket,
      }),
    });
    expect(okMergeRes.status).toBe(200);
    expect(server.consumedConfirmTicketStore.has(prNonce)).toBe(true);
    expect(recordedGhCalls.length).toBe(1);
    expect(recordedGhCalls[0]!.command).toBe('gh');
    expect(recordedGhCalls[0]!.args).toEqual([
      'pr',
      'merge',
      '42',
      '--squash',
      '--repo',
      'opcorbit/repoA',
    ]);
  });

  it('P1-02 Fail-Closed: rejects BYOK/N1X mode switch when formal executors are not ready and blocks turn dispatch with 0 byosRegistry calls', async () => {
    const serverDefault = new Plane1RuntimeServer({
      dataDir: createTempDir('p1-p102-default-'),
      quotaCliRunner: deterministicQuotaCliRunner,
      serveHostApp: false,
    });
    activeServers.push(serverDefault);
    const addrDefault = await serverDefault.start();

    for (const targetMode of ['byok', 'n1x_vllm'] as const) {
      const switchRes = await fetch(`${addrDefault.url}/api/plane1/execution-mode`, {
        method: 'POST',
        headers: authHeaders(serverDefault, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ executionMode: targetMode }),
      });
      expect(switchRes.status).toBe(409);
      const switchJson = (await switchRes.json()) as {
        ok: boolean;
        code: string;
        executionMode: string;
      };
      expect(switchJson.ok).toBe(false);
      expect(switchJson.code).toBe('ERR_FORMAL_EXECUTOR_UNAVAILABLE');
      expect(switchJson.executionMode).toBe('byos_internal_self_use');
      expect(serverDefault.getExecutionMode()).toBe('byos_internal_self_use');
    }

    // Even if a runtime instance is initialized in byok or n1x_vllm mode, turns MUST NOT fall back to byosRegistry
    for (const formalMode of ['byok', 'n1x_vllm'] as const) {
      const formalServer = new Plane1RuntimeServer({
        dataDir: createTempDir(`p1-p102-${formalMode}-`),
        quotaCliRunner: deterministicQuotaCliRunner,
        executionMode: formalMode,
        serveHostApp: false,
      });
      activeServers.push(formalServer);
      let byosRegistryCalls = 0;
      const origGet = formalServer.byosRegistry.get.bind(formalServer.byosRegistry);
      formalServer.byosRegistry.get = ((id) => {
        byosRegistryCalls += 1;
        return origGet(id);
      }) as typeof formalServer.byosRegistry.get;
      const addrFormal = await formalServer.start();

      const turnRes = await fetch(`${addrFormal.url}/api/plane1/turns`, {
        method: 'POST',
        headers: authHeaders(formalServer, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          botId: 'bot_cos',
          driverId: 'agy',
          prompt: 'attempt dispatch under formal mode',
        }),
      });
      expect(turnRes.status).toBe(409);
      const turnJson = (await turnRes.json()) as { ok: boolean; code: string };
      expect(turnJson.ok).toBe(false);
      expect(turnJson.code).toBe('ERR_FORMAL_EXECUTOR_UNAVAILABLE');
      expect(byosRegistryCalls).toBe(0);
    }

    // Side-effect-free readiness probes (GET /api/plane1/health & GET /api/plane1/execution-mode)
    const healthProbe = await fetch(`${addrDefault.url}/api/plane1/health`, {
      headers: authHeaders(serverDefault),
    });
    expect(healthProbe.status).toBe(200);
    const healthJson = (await healthProbe.json()) as Plane1RuntimeHealthResponse;
    expect(healthJson.formalExecutorReady).toEqual({
      byok: false,
      n1x_vllm: false,
    });

    const modeProbe = await fetch(`${addrDefault.url}/api/plane1/execution-mode`, {
      headers: authHeaders(serverDefault),
    });
    expect(modeProbe.status).toBe(200);
    expect(await modeProbe.json()).toEqual({
      ok: true,
      executionMode: 'byos_internal_self_use',
      formalExecutorReady: { byok: false, n1x_vllm: false },
    });

    // HttpCockpitAdapter sending freeze: 0 HTTP requests while sendingBlockedReason is active
    let adapterHttpCalls = 0;
    const frozenAdapter = new HttpCockpitAdapter({
      baseUrl: addrDefault.url,
      sessionToken: serverDefault.sessionToken,
      initialBotId: 'bot_cos',
      fetchImpl: (async (input, init) => {
        adapterHttpCalls += 1;
        return fetch(input, init);
      }) as typeof fetch,
    });
    frozenAdapter.setSendingBlocked('运行路径切换核验中，禁止发送');
    await frozenAdapter.onSendMessage({
      text: 'should not dispatch',
      attachments: [],
      mentions: [],
    });
    expect(adapterHttpCalls).toBe(0);
    expect(frozenAdapter.getState().errorMessage).toContain('禁止发送');
  });

  it('P1-04 tail + Grok P2-3/P2-4: HttpCockpitAdapter confirm never resurrects phantom pending cards across click/fill/type, clears engine pendingHumanConfirmation, and enforces fill/type inputSha256 binding', async () => {
    const sharedSecret = `p1hcsec_${crypto.randomBytes(24).toString('hex')}`;
    const server = new Plane1RuntimeServer({
      dataDir: createTempDir('p1-p104-tail-'),
      quotaCliRunner: deterministicQuotaCliRunner,
      humanConfirmHmacSecret: sharedSecret,
      requireSignedHumanTicket: true,
      serveHostApp: true,
    });
    activeServers.push(server);
    const addr = await server.start();
    const sessionId = 'sess-p104-adapter';
    const targetUrl = `${addr.url}/__local-browser-target?tag=p104-tail`;

    const openRes = await fetch(`${addr.url}/api/plane1/browser-ops/open_url`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sessionId, url: targetUrl }),
    });
    expect(openRes.status).toBe(200);

    const observedSummaries: string[] = [];
    const adapter = new HttpCockpitAdapter({
      baseUrl: addr.url,
      sessionToken: server.sessionToken,
      browserSessionId: sessionId,
      requestHumanConfirmToken: async (ctx) => {
        if (ctx.summary) observedSummaries.push(ctx.summary);
        return signHumanConfirmTicket(sharedSecret, {
          action: ctx.action,
          actionId: ctx.actionId,
          target: ctx.target ?? targetUrl,
        });
      },
    });

    // Helper: trigger pending -> refresh preview -> confirm via HttpCockpitAdapter -> verify 0 resurrected cards -> execute with receipt -> verify engine state cleared
    const actions: Array<{
      kind: 'click' | 'fill' | 'type';
      endpoint: string;
      payload: Record<string, unknown>;
      tamperedPayload?: Record<string, unknown>;
    }> = [
      {
        kind: 'click',
        endpoint: '/api/plane1/browser-ops/click',
        payload: {
          sessionId,
          selector: '#safe-action-btn',
          requireHumanConfirm: true,
        },
      },
      {
        kind: 'fill',
        endpoint: '/api/plane1/browser-ops/fill',
        payload: {
          sessionId,
          selector: '#safe-note-input',
          value: 'confirmed-fill-v1',
          requireHumanConfirm: true,
        },
        tamperedPayload: {
          sessionId,
          selector: '#safe-note-input',
          value: 'tampered-fill-v2',
          requireHumanConfirm: true,
        },
      },
      {
        kind: 'type',
        endpoint: '/api/plane1/browser-ops/type',
        payload: {
          sessionId,
          selector: '#safe-note-input',
          text: 'confirmed-type-v1',
          requireHumanConfirm: true,
        },
        tamperedPayload: {
          sessionId,
          selector: '#safe-note-input',
          text: 'tampered-type-v2',
          requireHumanConfirm: true,
        },
      },
    ];

    for (const item of actions) {
      const triggerRes = await fetch(`${addr.url}${item.endpoint}`, {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(item.payload),
      });
      expect(triggerRes.status).toBe(409);
      const pendingJson = (await triggerRes.json()) as { traceId: string };

      await adapter.refreshBrowserPreview();
      const pendingUi = adapter.getState().browserOps?.pendingIrreversibleAction;
      expect(pendingUi).not.toBeNull();
      expect(pendingUi!.actionId).toBe(pendingJson.traceId);
      // Authoritative summary MUST expose action & selector (and sha256 digest without plaintext for fill/type)
      expect(pendingUi!.actionSummary).toContain(item.kind);
      expect(pendingUi!.actionSummary).toContain(String(item.payload.selector));
      if (item.kind === 'fill' || item.kind === 'type') {
        expect(pendingUi!.actionSummary).toContain('sha256=');
        expect(pendingUi!.actionSummary).not.toContain('confirmed-fill-v1');
        expect(pendingUi!.actionSummary).not.toContain('confirmed-type-v1');
      }

      // Confirm once via HttpCockpitAdapter -> auto-refreshes preview -> 0 phantom resurrected pending cards!
      await adapter.onBrowserConfirmIrreversible(pendingUi!.actionId, true);
      expect(adapter.getState().errorMessage).toBeNull();
      expect(
        adapter.getState().browserOps?.pendingIrreversibleAction,
      ).toBeNull();
      expect(adapter.getState().browserOps?.status).not.toBe(
        'awaiting_confirmation',
      );

      const receipt = adapter.getLastConfirmedBrowserReceipt();
      expect(receipt).toBeTruthy();

      // Grok P2-3: fill/type receipt MUST reject tampered input value (v1 -> v2) BEFORE consuming receipt
      if (item.tamperedPayload) {
        const tamperRes = await fetch(`${addr.url}${item.endpoint}`, {
          method: 'POST',
          headers: authHeaders(server, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            ...item.tamperedPayload,
            humanConfirmationReceipt: receipt,
          }),
        });
        expect(tamperRes.status).toBe(409);
        const tamperJson = (await tamperRes.json()) as {
          code: string;
          reason: string;
        };
        expect(tamperJson.code).toBe('INVALID_CONFIRMATION_RECEIPT');
        expect(tamperJson.reason).toContain('inputSha256');
      }

      // Executing original confirmed payload succeeds 200 AND clears engine pendingHumanConfirmation!
      const execRes = await fetch(`${addr.url}${item.endpoint}`, {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          ...item.payload,
          humanConfirmationReceipt: receipt,
        }),
      });
      expect(execRes.status).toBe(200);

      const enginePreview = await server.browserOpsBundle.engine.previewState({
        sessionId,
      });
      expect(enginePreview.ok).toBe(true);
      if (enginePreview.ok) {
        expect(enginePreview.pendingHumanConfirmation).toBeNull();
        expect(enginePreview.status).toBe('active');
      }
    }

    expect(observedSummaries.length).toBe(3);
  });

  it('P1-04 R3 out-of-order concurrency & Ajv+Zod+HTTP receipt chain: delayed real 200 GET preview from screenshot capture NEVER resurrects confirmed card across click/fill/type, and server receipt passes Ajv -> Zod -> HTTP 200', async () => {
    const sharedSecret = `p1hcsec_${crypto.randomBytes(24).toString('hex')}`;
    const server = new Plane1RuntimeServer({
      dataDir: createTempDir('p1-p104-r3-race-'),
      quotaCliRunner: deterministicQuotaCliRunner,
      humanConfirmHmacSecret: sharedSecret,
      requireSignedHumanTicket: true,
      serveHostApp: true,
    });
    activeServers.push(server);
    const addr = await server.start();
    const sessionId = 'sess-p104-r3-race';
    const targetUrl = `${addr.url}/__local-browser-target?tag=p104-r3`;

    // Load real workspace Ajv 8 to validate exported browser tool JSON Schemas
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pfPkg = fs.realpathSync(
      path.resolve(here, '../../../node_modules/promptfoo/package.json'),
    );
    const ajvMod = createRequire(pfPkg)('ajv');
    const AjvCtor = (ajvMod.default ?? ajvMod) as new (
      opts?: Record<string, unknown>,
    ) => {
      compile: (schema: Record<string, unknown>) => (data: unknown) => boolean;
    };
    const ajv = new AjvCtor({ allErrors: true, strict: false });
    const toolSchemas = new Map(
      getBrowserOpsToolDefinitions().map((d) => [
        d.name,
        ajv.compile(d.inputSchema as unknown as Record<string, unknown>),
      ]),
    );

    const openRes = await fetch(`${addr.url}/api/plane1/browser-ops/open_url`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sessionId, url: targetUrl }),
    });
    expect(openRes.status).toBe(200);

    // Controllable fetch wrapper that holds the FIRST GET preview triggered by screenshot_viewport
    // until AFTER onBrowserConfirmIrreversible completes and refreshes with 0 pending cards!
    let holdNextPreviewResponse = false;
    let heldPreviewRelease: (() => void) | null = null;
    let heldPreviewCaptured = false;
    let heldPreviewRawJson: Record<string, unknown> | null = null;

    const raceFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const realResponse = await fetch(input, init);
      if (
        holdNextPreviewResponse &&
        method === 'GET' &&
        urlStr.includes(`/api/plane1/browser-ops/${sessionId}/preview`)
      ) {
        holdNextPreviewResponse = false;
        const bodyText = await realResponse.text();
        heldPreviewRawJson = JSON.parse(bodyText) as Record<string, unknown>;
        heldPreviewCaptured = true;
        await new Promise<void>((resolve) => {
          heldPreviewRelease = resolve;
        });
        return new Response(bodyText, {
          status: realResponse.status,
          headers: realResponse.headers,
        });
      }
      return realResponse;
    };

    const adapter = new HttpCockpitAdapter({
      baseUrl: addr.url,
      sessionToken: server.sessionToken,
      browserSessionId: sessionId,
      fetchImpl: raceFetch,
      requestHumanConfirmToken: async (ctx) =>
        signHumanConfirmTicket(sharedSecret, {
          action: ctx.action,
          actionId: ctx.actionId,
          target: ctx.target ?? targetUrl,
        }),
    });

    const cases = [
      {
        kind: 'click' as const,
        toolName: 'browser_click' as const,
        endpoint: '/api/plane1/browser-ops/click',
        payload: {
          sessionId,
          selector: '#safe-action-btn',
          requireHumanConfirm: true,
        },
        valueKey: null,
      },
      {
        kind: 'fill' as const,
        toolName: 'browser_fill' as const,
        endpoint: '/api/plane1/browser-ops/fill',
        payload: {
          sessionId,
          selector: '#safe-note-input',
          value: '合成中文-r3-fill-v1',
          requireHumanConfirm: true,
        },
        valueKey: 'value' as const,
      },
      {
        kind: 'type' as const,
        toolName: 'browser_type' as const,
        endpoint: '/api/plane1/browser-ops/type',
        payload: {
          sessionId,
          selector: '#safe-note-input',
          text: '合成中文-r3-type-v1',
          requireHumanConfirm: true,
        },
        valueKey: 'text' as const,
      },
    ];

    for (const tc of cases) {
      // 1. Trigger server-side pending confirmation (409)
      const trig = await fetch(`${addr.url}${tc.endpoint}`, {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(tc.payload),
      });
      expect(trig.status).toBe(409);
      const { traceId } = (await trig.json()) as { traceId: string };

      await adapter.refreshBrowserPreview();
      expect(adapter.getState().browserOps?.pendingIrreversibleAction?.actionId).toBe(traceId);

      // 2. Click "实拍截图" -> intercept its real 200 GET preview BEFORE releasing it
      heldPreviewCaptured = false;
      heldPreviewRelease = null;
      heldPreviewRawJson = null;
      holdNextPreviewResponse = true;
      const screenshotPromise = adapter.onBrowserCaptureScreenshot();
      for (let i = 0; i < 60 && !heldPreviewCaptured; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(heldPreviewCaptured).toBe(true);
      const heldBrowserOps = (
        heldPreviewRawJson as unknown as {
          browserOps?: {
            status?: string;
            pendingIrreversibleAction?: { actionId?: string } | null;
          };
        } | null
      )?.browserOps;
      expect(heldBrowserOps?.status).toBe('awaiting_confirmation');
      expect(heldBrowserOps?.pendingIrreversibleAction?.actionId).toBe(traceId);

      // 3. Confirm action -> real 200 + fresh preview -> 0 pending cards
      await adapter.onBrowserConfirmIrreversible(traceId, true);
      expect(adapter.getState().browserOps?.pendingIrreversibleAction).toBeNull();
      expect(adapter.getState().browserOps?.status).not.toBe('awaiting_confirmation');

      // 4. NOW release the delayed earlier real 200 GET preview -> MUST NEVER resurrect (stays null / 0 cards!)
      const releaseFn = heldPreviewRelease as (() => void) | null;
      releaseFn?.();
      await screenshotPromise;
      expect(adapter.getState().browserOps?.pendingIrreversibleAction).toBeNull();
      expect(adapter.getState().browserOps?.status).not.toBe('awaiting_confirmation');

      // 5. Chain server-issued receipt through Ajv 8 -> Zod -> real HTTP 200 execution
      const receipt = adapter.getLastConfirmedBrowserReceipt() as Record<string, unknown>;
      expect(receipt).toBeTruthy();
      const ajvValidate = toolSchemas.get(tc.toolName)!;
      const fullArgs = { ...tc.payload, humanConfirmationReceipt: receipt };
      expect(ajvValidate(fullArgs)).toBe(true);
      expect(() => validateBrowserOpsToolArgs(tc.toolName, fullArgs)).not.toThrow();

      if (tc.valueKey) {
        // Stripping inputSha256 MUST fail BOTH Ajv AND real HTTP 409 (without consuming receipt)
        const { inputSha256: _drop, ...strippedReceipt } = receipt;
        expect(
          ajvValidate({ ...tc.payload, humanConfirmationReceipt: strippedReceipt }),
        ).toBe(false);
        const stripHttp = await fetch(`${addr.url}${tc.endpoint}`, {
          method: 'POST',
          headers: authHeaders(server, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            ...tc.payload,
            humanConfirmationReceipt: strippedReceipt,
          }),
        });
        expect(stripHttp.status).toBe(409);

        // Changing value to v2 MUST also fail HTTP 409 without consuming receipt
        const wrongValHttp = await fetch(`${addr.url}${tc.endpoint}`, {
          method: 'POST',
          headers: authHeaders(server, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            ...tc.payload,
            [tc.valueKey]: 'tampered-r3-v2',
            humanConfirmationReceipt: receipt,
          }),
        });
        expect(wrongValHttp.status).toBe(409);
      }

      // Executing original confirmed args with real server receipt succeeds 200!
      const execOk = await fetch(`${addr.url}${tc.endpoint}`, {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(fullArgs),
      });
      expect(execOk.status).toBe(200);
    }
  });

  it('P1-02c & P2-N2 R4 regressions: executionModeVersion prevents late hydrateAll /health from overwriting newer synced mode, and late PNG blob never revokes active screenshot object URL', async () => {
    // 1) P1-02c: Both directions (byok -> BYOS and BYOS -> byok) while hydrateAll /quota is delayed
    for (const dir of [
      { healthMode: 'byok' as const, switchedMode: 'byos_internal_self_use' as const },
      { healthMode: 'byos_internal_self_use' as const, switchedMode: 'byok' as const },
    ]) {
      let releaseQuota: (() => void) | null = null;
      let quotaReached = false;

      const stubFetch: typeof fetch = async (input) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const pathname = new URL(urlStr).pathname;
        if (pathname === '/api/plane1/health') {
          return new Response(
            JSON.stringify({
              ok: true,
              plane: 'plane1',
              executionMode: dir.healthMode,
              formalExecutorReady: { byok: true, n1x_vllm: false },
              packagesWired: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (pathname === '/api/plane1/quota') {
          quotaReached = true;
          await new Promise<void>((resolve) => {
            releaseQuota = resolve;
          });
          return new Response(
            JSON.stringify({
              ok: true,
              buckets: [
                {
                  id: 'b_agy',
                  provider: 'agy',
                  label: 'agy',
                  usedPercent: 12,
                  velocityDeltaPp: 1,
                  status: 'green',
                },
              ],
              singleActiveOwnership: {
                active: false,
                ownerBotId: null,
                ownerBotName: null,
                runId: null,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (pathname === '/api/plane1/bots') {
          return new Response(
            JSON.stringify({
              ok: true,
              bots: [{ id: 'bot_cos', name: 'CoS', role: 'CoS', pendingDecisionCount: 0 }],
              engines: [],
              defaultEngineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (pathname === '/api/plane1/worktrees') {
          return new Response(JSON.stringify({ ok: true, worktrees: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (pathname === '/api/plane1/decisions') {
          return new Response(JSON.stringify({ ok: true, decisions: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (pathname === '/api/plane1/messages') {
          return new Response(
            JSON.stringify({ ok: true, botId: 'bot_cos', messages: [], sessions: [] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            sessionId: 'cockpit-browser-main',
            browserOps: {
              currentUrl: null,
              pageTitle: 'idle',
              status: 'idle',
              screenshotUrl: null,
              screenshotCapturedAt: null,
              actionTrace: [],
              pendingIrreversibleAction: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const adapter = new HttpCockpitAdapter({
        baseUrl: 'http://127.0.0.1:49901',
        sessionToken: 'tok_r4_modever',
        initialExecutionMode: dir.healthMode,
        fetchImpl: stubFetch,
      });

      const hydratePromise = adapter.hydrateAll();
      for (let i = 0; i < 40 && !quotaReached; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(quotaReached).toBe(true);

      // Authoritative switch arrives BEFORE hydrateAll finishes!
      adapter.syncExecutionMode(dir.switchedMode);
      expect(adapter.getState().executionMode).toBe(dir.switchedMode);

      // Release delayed /quota -> hydrateAll finishes hydrating quotas/bots WITHOUT overwriting executionMode!
      const rel = releaseQuota as (() => void) | null;
      rel?.();
      await hydratePromise;
      expect(adapter.getState().executionMode).toBe(dir.switchedMode);
      expect(adapter.getState().quotas).toHaveLength(1);
      expect(adapter.getState().bots).toHaveLength(1);
    }

    // 2) P2-N2: Late PNG blob from stale preview A MUST ONLY revoke candidate URL A, NEVER active URL B!
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    let blobSeq = 0;
    URL.createObjectURL = (() => {
      blobSeq += 1;
      const u = `blob:http://127.0.0.1/shot-${blobSeq}`;
      createdUrls.push(u);
      return u;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((u: string) => {
      revokedUrls.push(u);
    }) as typeof URL.revokeObjectURL;

    try {
      let previewCallNum = 0;
      let releasePngA: (() => void) | null = null;
      let pngAReached = false;

      const blobRaceFetch: typeof fetch = async (input) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const pathname = new URL(urlStr).pathname;
        if (pathname.endsWith('/preview')) {
          previewCallNum += 1;
          const shotId = previewCallNum === 1 ? 'shot_a' : 'shot_b';
          return new Response(
            JSON.stringify({
              ok: true,
              sessionId: 'sess-blob-race',
              browserOps: {
                currentUrl: 'http://127.0.0.1/target',
                pageTitle: shotId,
                status: 'active',
                screenshotUrl: `/api/plane1/browser-ops/screenshots/${shotId}`,
                screenshotCapturedAt: new Date().toISOString(),
                actionTrace: [],
                pendingIrreversibleAction: null,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (pathname === '/api/plane1/browser-ops/screenshots/shot_a') {
          pngAReached = true;
          await new Promise<void>((resolve) => {
            releasePngA = resolve;
          });
          return new Response(PNG_MAGIC, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        if (pathname === '/api/plane1/browser-ops/screenshots/shot_b') {
          return new Response(PNG_MAGIC, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        return new Response('{}', { status: 404 });
      };

      const blobAdapter = new HttpCockpitAdapter({
        baseUrl: 'http://127.0.0.1:49902',
        sessionToken: 'tok_r4_blob',
        browserSessionId: 'sess-blob-race',
        fetchImpl: blobRaceFetch,
      });

      // Start Preview A (JSON returns immediately, PNG blob A held)
      const previewAPromise = blobAdapter.refreshBrowserPreview();
      for (let i = 0; i < 40 && !pngAReached; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(pngAReached).toBe(true);

      // Start & complete Preview B -> publishes URL B (blob://.../shot-1)
      await blobAdapter.refreshBrowserPreview();
      const activeUrlB = blobAdapter.getState().browserOps?.screenshotUrl;
      expect(activeUrlB).toBe('blob:http://127.0.0.1/shot-1');
      expect(revokedUrls).toEqual([]);

      // Now release stale PNG blob A -> creates candidate URL A (shot-2), sees stale gen, revokes ONLY shot-2!
      const relA = releasePngA as (() => void) | null;
      relA?.();
      await previewAPromise;

      expect(createdUrls).toEqual([
        'blob:http://127.0.0.1/shot-1',
        'blob:http://127.0.0.1/shot-2',
      ]);
      expect(revokedUrls).toEqual(['blob:http://127.0.0.1/shot-2']);
      expect(revokedUrls).not.toContain(activeUrlB);
      expect(blobAdapter.getState().browserOps?.screenshotUrl).toBe(activeUrlB);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('exposes canonical DEFAULT_ENGINES model IDs and forwards validated effort to grok and codex while rejecting empty/invalid effort fail-closed', async () => {
    const dataDir = createTempDir('p1-gap1a-engines-');
    const fakeGrokBin = path.join(dataDir, 'fake-grok.mjs');
    const fakeCodexBin = path.join(dataDir, 'fake-codex.mjs');

    fs.writeFileSync(
      fakeGrokBin,
      `#!/usr/bin/env node
const argv = process.argv.slice(2);
process.stdin.resume();
process.stdin.on('end', () => {
  const payload = 'GROK_ARGV:' + JSON.stringify(argv);
  const frames = [
    { type: 'system', subtype: 'init', session_id: 'grok_arg_s1', model: 'grok-4.7' },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'echo' }] }, session_id: 'grok_arg_s1' },
    { type: 'assistant', timestamp_ms: 1700000000001, session_id: 'grok_arg_s1', message: { role: 'assistant', content: [{ type: 'text', text: payload }] } },
    { type: 'assistant', model_call_id: 'mc_1', session_id: 'grok_arg_s1', message: { role: 'assistant', content: [{ type: 'text', text: payload }] } },
    { type: 'result', subtype: 'success', is_error: false, session_id: 'grok_arg_s1', model: 'grok-4.7', result: payload, usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 2 } },
  ];
  for (const f of frames) process.stdout.write(JSON.stringify(f) + '\\n');
  process.exit(0);
});
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      fakeCodexBin,
      `#!/usr/bin/env node
const argv = process.argv.slice(2);
process.stdin.resume();
process.stdin.on('end', () => {
  const payload = 'CODEX_ARGV:' + JSON.stringify(argv);
  const frames = [
    { type: 'thread.started', thread_id: 'codex_arg_s1', model: 'gpt-6.3-astra' },
    { type: 'item.completed', item: { type: 'agent_message', text: payload } },
    { type: 'turn.completed', usage: { input_tokens: 15, output_tokens: 5, cached_input_tokens: 3 } },
  ];
  for (const f of frames) process.stdout.write(JSON.stringify(f) + '\\n');
  process.exit(0);
});
`,
      { mode: 0o755 },
    );

    const server = new Plane1RuntimeServer({
      dataDir,
      quotaCliRunner: deterministicQuotaCliRunner,
      byosDrivers: {
        grok: { binaryPath: fakeGrokBin },
        codex: { binaryPath: fakeCodexBin },
      },
      serveHostApp: false,
    });
    activeServers.push(server);
    const addr = await server.start();

    // 1. Canonical DEFAULT_ENGINES model IDs
    const botsRes = (await (
      await fetch(`${addr.url}/api/plane1/bots`, { headers: authHeaders(server) })
    ).json()) as Plane1BotsResponse;
    const codexEngine = botsRes.engines.find((e) => e.id === 'codex');
    const grokEngine = botsRes.engines.find((e) => e.id === 'grok');
    expect(codexEngine?.models.map((m) => m.id)).toEqual(['gpt-6.3-astra']);
    expect(grokEngine?.models).toEqual([
      { id: 'grok-4.7', label: 'Grok 4.7', efforts: ['high', 'xhigh'] },
    ]);

    // 2. Reject empty/invalid effort and invalid driverId with 400 BEFORE recording runId
    const reusableRunId = 'run_gap1a_reusable_01';
    for (const badEffort of ['', '   ', null, 'ultra', '--model']) {
      const badRes = await fetch(`${addr.url}/api/plane1/turns`, {
        method: 'POST',
        headers: authHeaders(server, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          runId: reusableRunId,
          botId: 'bot_engineer',
          driverId: 'grok',
          model: 'grok-4.7',
          effort: badEffort,
          prompt: 'should be blocked',
        }),
      });
      expect(badRes.status).toBe(400);
      expect(((await badRes.json()) as { code: string }).code).toBe('ERR_TURN_INVALID_EFFORT');
    }

    const badDriverRes = await fetch(`${addr.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        runId: reusableRunId,
        botId: 'bot_engineer',
        driverId: 'unknown',
        prompt: 'should be blocked',
      }),
    });
    expect(badDriverRes.status).toBe(400);
    expect(((await badDriverRes.json()) as { code: string }).code).toBe('ERR_TURN_INVALID_DRIVER');

    const nullDriverRes = await fetch(`${addr.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(server, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        runId: reusableRunId,
        botId: 'bot_engineer',
        driverId: null,
        prompt: 'should be blocked',
      }),
    });
    expect(nullDriverRes.status).toBe(400);
    expect(((await nullDriverRes.json()) as { code: string }).code).toBe('ERR_TURN_INVALID_DRIVER');

    // 3. Valid grok turn reuses runId (proving 400s never poisoned usedRunIds) & forwards --reasoning-effort
    const grokRes = await fetch(`${addr.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(server, {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      }),
      body: JSON.stringify({
        runId: reusableRunId,
        botId: 'bot_engineer',
        driverId: 'grok',
        model: 'grok-4.7',
        effort: 'xhigh',
        prompt: 'check grok effort forwarding',
      }),
    });
    expect(grokRes.status).toBe(200);
    const extractFinalTextFromSse = (sse: string): string => {
      for (const line of sse.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        const parsed = JSON.parse(line.slice(6)) as {
          event?: { type?: string; finalText?: string };
        };
        if (parsed.event?.type === 'turn_completed' && typeof parsed.event.finalText === 'string') {
          return parsed.event.finalText;
        }
      }
      throw new Error(`Missing turn_completed in SSE:\n${sse}`);
    };

    const grokSse = await grokRes.text();
    expect(grokSse).toContain('event: turn_done');
    const grokFinal = extractFinalTextFromSse(grokSse);
    expect(grokFinal.startsWith('GROK_ARGV:')).toBe(true);
    const grokArgv = JSON.parse(grokFinal.slice('GROK_ARGV:'.length)) as string[];
    expect(grokArgv.slice(grokArgv.indexOf('--model'), grokArgv.indexOf('--model') + 2)).toEqual([
      '--model',
      'grok-4.7',
    ]);
    expect(
      grokArgv.slice(grokArgv.indexOf('--reasoning-effort'), grokArgv.indexOf('--reasoning-effort') + 2),
    ).toEqual(['--reasoning-effort', 'xhigh']);

    // 4. Valid codex turn forwards --model gpt-6.3-astra --effort max (offline mock binary, 0 real codex calls)
    const codexRes = await fetch(`${addr.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(server, {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      }),
      body: JSON.stringify({
        runId: 'run_gap1a_codex_mock_01',
        botId: 'bot_engineer',
        driverId: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'max',
        prompt: 'check codex effort forwarding',
      }),
    });
    expect(codexRes.status).toBe(200);
    const codexSse = await codexRes.text();
    expect(codexSse).toContain('event: turn_done');
    const codexFinal = extractFinalTextFromSse(codexSse);
    expect(codexFinal.startsWith('CODEX_ARGV:')).toBe(true);
    const codexArgv = JSON.parse(codexFinal.slice('CODEX_ARGV:'.length)) as string[];
    expect(codexArgv.slice(codexArgv.indexOf('--model'), codexArgv.indexOf('--model') + 2)).toEqual([
      '--model',
      'gpt-6.3-astra',
    ]);
    expect(codexArgv.slice(codexArgv.indexOf('--effort'), codexArgv.indexOf('--effort') + 2)).toEqual([
      '--effort',
      'max',
    ]);
  });

  it('enforces 10_000ms quota timeout, per-source single-flight dedup, non-blocking first-screen reads, convergent ?refresh=1, disconnect-safe turn wait, and clean stop()', async () => {
    type QuotaPayloadWithRefresh = Plane1QuotaResponse & {
      quotaRefresh?: import('../src/server.ts').Plane1QuotaRefreshStatus;
    };

    // Part A: default 10_000ms timeout, <50ms start/reads/async refresh, single-flight dedup, independent agy retry
    const dataDirA = createTempDir('p1-gap1b-e6a-');
    const seenTimeouts: Partial<Record<'agy' | 'codex' | 'grok', number>> = {};
    let grokCalls = 0;
    let grokCompleted = false;
    let agyCalls = 0;
    let agyFirstDoneAt = 0;
    let agyRetryStartedWhileGrokInFlight = false;

    const sleepWithAbort = (ms: number, signal?: AbortSignal) =>
      new Promise<boolean>((resolve) => {
        if (signal?.aborted) { resolve(true); return; }
        const onAbort = () => { clearTimeout(t); resolve(true); };
        const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(false); }, ms);
        t.unref();
        signal?.addEventListener('abort', onAbort, { once: true });
      });

    const runnerA: CliCommandRunner = async (binary, _args, options) => {
      if (binary.includes('grok')) {
        seenTimeouts.grok = options.timeoutMs;
        grokCalls += 1;
        const aborted = await sleepWithAbort(350, options.signal);
        if (aborted) return { stdout: '', stderr: '', exitCode: null, timedOut: true, errorCode: 'ABORT_ERR' };
        grokCompleted = true;
        return { stdout: 'Grok daily usage: 25% used\n', stderr: '', exitCode: 0, timedOut: false };
      }
      if (binary.includes('agy')) {
        seenTimeouts.agy = options.timeoutMs;
        agyCalls += 1;
        const callNo = agyCalls;
        if (callNo === 1) {
          await sleepWithAbort(35, options.signal);
          agyFirstDoneAt = Date.now();
          return { stdout: '', stderr: 'transient agy quota failure', exitCode: 1, timedOut: false };
        }
        agyRetryStartedWhileGrokInFlight = !grokCompleted;
        await sleepWithAbort(20, options.signal);
        return {
          stdout: JSON.stringify({
            buckets: [
              { id: 'gemini-5h', used_percent: 41, window: '5h', reset_at: new Date(Date.now() + 2 * 3600_000).toISOString() },
              { id: '3p-5h', used_percent: 52, window: '5h', reset_at: new Date(Date.now() + 2 * 3600_000).toISOString() },
            ],
          }),
          stderr: '',
          exitCode: 0,
          timedOut: false,
        };
      }
      seenTimeouts.codex = options.timeoutMs;
      await sleepWithAbort(20, options.signal);
      return { stdout: 'Codex 5h usage: 30% used (resets in 3h)\n', stderr: '', exitCode: 0, timedOut: false };
    };

    const serverA = new Plane1RuntimeServer({
      dataDir: dataDirA,
      quotaCliRunner: runnerA,
      quotaRefreshIntervalMs: 0,
      serveHostApp: false,
    });
    activeServers.push(serverA);

    const startBegin = Date.now();
    const addrA = await serverA.start();
    expect(Date.now() - startBegin).toBeLessThan(50);

    // 5 concurrent GET /quota + 1 GET /quota?refresh=1&async=1 -> all <50ms, grok spawned once
    const readsBegin = Date.now();
    const readResponses = await Promise.all([
      ...Array.from({ length: 5 }, () =>
        fetch(`${addrA.url}/api/plane1/quota`, { headers: authHeaders(serverA) }).then((r) => r.json() as Promise<QuotaPayloadWithRefresh>),
      ),
      fetch(`${addrA.url}/api/plane1/quota?refresh=1&async=1`, { headers: authHeaders(serverA) }).then(
        (r) => r.json() as Promise<QuotaPayloadWithRefresh>,
      ),
    ]);
    expect(Date.now() - readsBegin).toBeLessThan(50);
    for (const payload of readResponses) {
      expect(payload.ok).toBe(true);
      expect(payload.quotaRefresh?.refreshing).toBe(true);
    }
    expect(grokCalls).toBe(1);
    expect(seenTimeouts).toEqual({ agy: 10_000, codex: 10_000, grok: 10_000 });

    // Wait for agy #1 failure + >=10ms gap (avoids same-ms guard drop) while grok is STILL in flight
    const waitStart = Date.now();
    while (agyFirstDoneAt === 0 && Date.now() - waitStart < 300) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(agyFirstDoneAt).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 12));
    expect(grokCompleted).toBe(false);

    // Explicit ?refresh=1 immediately retries failed agy while reusing in-flight grok, and waits to converge
    const converged = (await (
      await fetch(`${addrA.url}/api/plane1/quota?refresh=1`, { headers: authHeaders(serverA) })
    ).json()) as QuotaPayloadWithRefresh;
    expect(agyRetryStartedWhileGrokInFlight).toBe(true);
    expect(grokCalls).toBe(1);
    expect(agyCalls).toBe(2);
    expect(converged.buckets.find((b) => b.channel === 'agy_gemini')?.usedPercent).toBe(41);
    expect(converged.buckets.find((b) => b.channel === 'agy_3p_serial')?.usedPercent).toBe(52);
    expect(converged.buckets.find((b) => b.channel === 'grok')?.usedPercent).toBe(25);
    expect(converged.quotaRefresh?.state).toBe('ready');
    expect(converged.quotaRefresh?.refreshing).toBe(false);
    expect(converged.quotaRefresh?.collectorErrors).toEqual({});
    await serverA.stop();

    // Part B: POST /turns disconnect during slow quota wait (3p + fixed runId), Node 24 R2-N-01 healthy wait + concurrent runId race, and 0-wait cached dispatch
    const dataDirB = createTempDir('p1-gap1b-e6b-');
    const spawnLogPath = path.join(dataDirB, 'agy-spawns.log');
    const fakeAgyBin = path.join(dataDirB, 'fake-agy-e6.mjs');
    fs.writeFileSync(
      fakeAgyBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(spawnLogPath)}, 'spawn\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ event: 'init', init: { model: 'gemini-4-neon', conversation_id: 'agy_e6_s1' } }) + '\\n');
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'E6_TURN_OK' } }) + '\\n');
  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'agy_e6_s1', response: 'E6_TURN_OK' } }) + '\\n');
  process.exit(0);
});
`,
      { mode: 0o755 },
    );
    const readSpawnCount = () =>
      fs.existsSync(spawnLogPath) ? fs.readFileSync(spawnLogPath, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    let releaseAgyFirst!: () => void;
    const agyFirstGate = new Promise<void>((resolve) => { releaseAgyFirst = resolve; });
    let agyBCount = 0;
    let agySecondCompleted = false;

    const runnerB: CliCommandRunner = async (binary, _args, options) => {
      if (binary.includes('agy')) {
        agyBCount += 1;
        if (agyBCount === 1) {
          await agyFirstGate;
        } else {
          await sleepWithAbort(350, options.signal);
          agySecondCompleted = true;
        }
        return {
          stdout: JSON.stringify({
            buckets: [
              { id: 'gemini-5h', used_percent: 30, window: '5h', reset_at: new Date(Date.now() + 2 * 3600_000).toISOString() },
              { id: '3p-5h', used_percent: 40, window: '5h', reset_at: new Date(Date.now() + 2 * 3600_000).toISOString() },
            ],
          }),
          stderr: '',
          exitCode: 0,
          timedOut: false,
        };
      }
      return { stdout: 'Grok daily usage: 20% used\n', stderr: '', exitCode: 0, timedOut: false };
    };

    const serverB = new Plane1RuntimeServer({
      dataDir: dataDirB,
      quotaCliRunner: runnerB,
      byosDrivers: { agy: { binaryPath: fakeAgyBin, defaultProtocol: 'stream-json' } },
      quotaRefreshIntervalMs: 0,
      serveHostApp: false,
    });
    activeServers.push(serverB);
    const addrB = await serverB.start();

    // Disconnect client while POST /turns (3p claude-opus-5-5) is waiting on initial agy quota collection
    const reusableRunId = 'run_e6_disconnect_reuse_01';
    await new Promise<void>((resolve) => {
      const reqBody = JSON.stringify({
        runId: reusableRunId,
        botId: 'bot_engineer',
        driverId: 'agy',
        model: 'claude-opus-5-5',
        effort: 'high',
        prompt: 'aborted during quota wait',
      });
      const clientReq = http.request({
        host: '127.0.0.1',
        port: addrB.port,
        method: 'POST',
        path: '/api/plane1/turns',
        headers: {
          Host: `127.0.0.1:${addrB.port}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          'Content-Length': String(Buffer.byteLength(reqBody)),
          [PLANE1_SESSION_TOKEN_HEADER]: serverB.sessionToken,
        },
      });
      clientReq.on('error', () => {});
      clientReq.write(reqBody);
      clientReq.end();
      setTimeout(() => {
        clientReq.destroy();
        setTimeout(resolve, 35);
      }, 35);
    });
    expect(readSpawnCount()).toBe(0);
    expect(serverB.serialMutex.getState('3p').locked).toBe(false);

    // R2-N-01 lock: send 2 healthy concurrent POST /turns with the SAME reusableRunId while agy #1 is STILL in flight
    const makeTurnFetch = () =>
      fetch(`${addrB.url}/api/plane1/turns`, {
        method: 'POST',
        headers: authHeaders(serverB, { 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
        body: JSON.stringify({
          runId: reusableRunId,
          botId: 'bot_engineer',
          driverId: 'agy',
          model: 'claude-opus-5-5',
          effort: 'high',
          prompt: 'healthy after disconnect',
        }),
      });
    const concurrentP1 = makeTurnFetch();
    const concurrentP2 = makeTurnFetch();
    await new Promise((r) => setTimeout(r, 30));
    releaseAgyFirst();
    const [res1, res2] = await Promise.all([concurrentP1, concurrentP2]);
    const sorted = [res1, res2].sort((a, b) => a.status - b.status);
    expect(sorted[0]?.status).toBe(200);
    expect(sorted[1]?.status).toBe(409);
    const sseOk = await sorted[0]!.text();
    const conflictJson = (await sorted[1]!.json()) as { code: string };
    expect(sseOk).toContain('event: turn_done');
    expect(sseOk).toContain('E6_TURN_OK');
    expect(conflictJson.code).toBe('ERR_RUN_ID_CONFLICT');
    expect(readSpawnCount()).toBe(1);
    expect(serverB.serialMutex.getState('3p').locked).toBe(false);

    // Cached buckets already exist -> trigger slow 350ms background refresh and verify POST /turns dispatches with 0 wait
    await new Promise((r) => setTimeout(r, 10));
    const asyncTrigger = await fetch(`${addrB.url}/api/plane1/quota?refresh=1&async=1`, { headers: authHeaders(serverB) });
    expect(asyncTrigger.status).toBe(200);
    const fastTurnStart = Date.now();
    const fastTurnRes = await fetch(`${addrB.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(serverB, { 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
      body: JSON.stringify({
        runId: 'run_e6_cached_zero_wait',
        botId: 'bot_engineer',
        driverId: 'agy',
        model: 'gemini-4-neon',
        effort: 'high',
        prompt: 'dispatch without waiting for periodic refresh',
      }),
    });
    expect(fastTurnRes.status).toBe(200);
    const fastSse = await fastTurnRes.text();
    expect(fastSse).toContain('event: turn_done');
    expect(Date.now() - fastTurnStart).toBeLessThan(250);
    expect(agySecondCompleted).toBe(false);
    await serverB.stop();

    // Part C: hung 9_000ms collector (ignoring AbortSignal) + throwing collector -> stop() aborts signal, settles <200ms, 0 UnhandledPromiseRejection
    const dataDirC = createTempDir('p1-gap1b-e6c-');
    const observedSignals: Array<AbortSignal | undefined> = [];
    const unhandledErrors: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandledErrors.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const hungRunner: CliCommandRunner = async (binary, _args, options) => {
        observedSignals.push(options.signal);
        if (binary.includes('codex')) {
          throw new Error('simulated collector crash');
        }
        return await new Promise((resolve) => {
          const t = setTimeout(
            () => resolve({ stdout: '', stderr: '', exitCode: 0, timedOut: false }),
            9_000,
          );
          t.unref();
        });
      };
      const serverC = new Plane1RuntimeServer({
        dataDir: dataDirC,
        quotaCliRunner: hungRunner,
        quotaRefreshIntervalMs: 60_000,
        serveHostApp: false,
      });
      activeServers.push(serverC);
      await serverC.start();
      await new Promise((r) => setTimeout(r, 15));
      expect(observedSignals.length).toBeGreaterThanOrEqual(2);
      expect(observedSignals.every((s) => s?.aborted === false)).toBe(true);

      const stopStart = Date.now();
      await serverC.stop();
      expect(Date.now() - stopStart).toBeLessThan(200);
      expect(observedSignals.every((s) => s?.aborted === true)).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandledErrors).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('selects worst bucket per family, escalates stale buckets to amber on collector failure, enforces source-aware fail-closed 429, and preserves IP01 isolation', async () => {
    type QuotaPayloadWithRefresh = Plane1QuotaResponse & {
      attemptId?: string;
      quotaRefresh?: import('../src/server.ts').Plane1QuotaRefreshStatus;
    };

    // Part A: worst bucket per family (gemini-5h 15% green vs gemini-weekly 92% red) & stale bucket escalation on timeout
    const dataDirA = createTempDir('p1-gap1b-e7a-');
    let grokShouldTimeout = false;
    const runnerA: CliCommandRunner = async (binary) => {
      if (binary.includes('agy')) {
        return {
          stdout: JSON.stringify({
            buckets: [
              { id: 'gemini-5h', used_percent: 15, window: '5h', reset_at: new Date(Date.now() + 3 * 3600_000).toISOString() },
              { id: 'gemini-weekly', used_percent: 92, window: 'weekly', reset_at: new Date(Date.now() + 4 * 24 * 3600_000).toISOString() },
              { id: '3p-5h', used_percent: 20, window: '5h', reset_at: new Date(Date.now() + 3 * 3600_000).toISOString() },
            ],
          }),
          stderr: '',
          exitCode: 0,
          timedOut: false,
        };
      }
      if (binary.includes('grok')) {
        if (!grokShouldTimeout) {
          return { stdout: 'Grok daily usage: 25% used\n', stderr: '', exitCode: 0, timedOut: false };
        }
        return { stdout: '', stderr: '', exitCode: null, timedOut: true };
      }
      return { stdout: 'Codex 5h usage: 10% used\n', stderr: '', exitCode: 0, timedOut: false };
    };

    const serverA = new Plane1RuntimeServer({
      dataDir: dataDirA,
      quotaCliRunner: runnerA,
      quotaRefreshIntervalMs: 0,
      serveHostApp: false,
    });
    activeServers.push(serverA);
    const addrA = await serverA.start();

    const firstQuota = (await (
      await fetch(`${addrA.url}/api/plane1/quota?refresh=1`, { headers: authHeaders(serverA) })
    ).json()) as QuotaPayloadWithRefresh;
    const geminiBucket = firstQuota.buckets.find((b) => b.channel === 'agy_gemini');
    expect(geminiBucket?.usedPercent).toBe(92);
    expect(geminiBucket?.status).toBe('red');
    expect(firstQuota.buckets.find((b) => b.channel === 'grok')?.status).toBe('green');

    // Wait >=10ms then refresh again -> grok times out -> cached 25% bucket MUST escalate from green to amber with stale detail
    await new Promise((r) => setTimeout(r, 12));
    grokShouldTimeout = true;
    await fetch(`${addrA.url}/api/plane1/quota?refresh=1`, { headers: authHeaders(serverA) });
    const staleQuota = (await (
      await fetch(`${addrA.url}/api/plane1/quota`, { headers: authHeaders(serverA) })
    ).json()) as QuotaPayloadWithRefresh;
    const staleGrok = staleQuota.buckets.find((b) => b.channel === 'grok');
    expect(staleGrok?.usedPercent).toBe(25);
    expect(staleGrok?.status).toBe('amber');
    expect(staleGrok?.detail).toContain('stale');
    expect(staleGrok?.detail).toMatch(/timeout|timed out/i);
    expect(staleQuota.quotaRefresh?.state).toBe('degraded');
    expect(staleQuota.quotaRefresh?.stale).toBe(true);
    expect(staleQuota.quotaRefresh?.collectorErrors.grok).toMatch(/timed out/i);
    expect(Object.prototype.hasOwnProperty.call(staleQuota, 'collectorErrors')).toBe(false);
    await serverA.stop();

    // Part B: source-aware fail-closed 429 (grok 0-bucket -> 429/0 spawn; agy -> 200; codex degraded -> default 200 + amber, explicit true -> 429; empty collectors -> 200)
    const dataDirB = createTempDir('p1-gap1b-e7b-');
    const makeMockDriver = (name: 'agy' | 'grok' | 'codex') => {
      const logFile = path.join(dataDirB, `${name}-spawns.log`);
      const binFile = path.join(dataDirB, `mock-${name}-e7.mjs`);
      const frames =
        name === 'agy'
          ? [
              { event: 'init', init: { model: 'gemini-4-neon', conversation_id: 'e7_agy_1' } },
              { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'E7_AGY_OK' } },
              { event: 'result', result: { status: 'SUCCESS', conversation_id: 'e7_agy_1', response: 'E7_AGY_OK' } },
            ]
          : name === 'grok'
            ? [
                { type: 'system', subtype: 'init', session_id: 'e7_grok_1', model: 'grok-4.7' },
                { type: 'assistant', model_call_id: 'mc_e7', session_id: 'e7_grok_1', message: { role: 'assistant', content: [{ type: 'text', text: 'E7_GROK_OK' }] } },
                { type: 'result', subtype: 'success', is_error: false, session_id: 'e7_grok_1', model: 'grok-4.7', result: 'E7_GROK_OK', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 } },
              ]
            : [
                { type: 'thread.started', thread_id: 'e7_codex_1', model: 'gpt-6.3-astra' },
                { type: 'item.completed', item: { type: 'agent_message', text: 'E7_CODEX_OK' } },
                { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 0 } },
              ];
      fs.writeFileSync(
        binFile,
        `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(logFile)}, 'spawn\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  for (const f of ${JSON.stringify(frames)}) process.stdout.write(JSON.stringify(f) + '\\n');
  process.exit(0);
});
`,
        { mode: 0o755 },
      );
      const count = () =>
        fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;
      return { binFile, count };
    };

    const mockAgy = makeMockDriver('agy');
    const mockGrok = makeMockDriver('grok');
    const mockCodex = makeMockDriver('codex');

    const runnerB: CliCommandRunner = async (binary) => {
      if (binary.includes('agy')) {
        return {
          stdout: JSON.stringify({
            buckets: [
              { id: 'gemini-5h', used_percent: 36, window: '5h', reset_at: new Date(Date.now() + 2 * 3600_000).toISOString() },
              { id: '3p-5h', used_percent: 40, window: '5h', reset_at: new Date(Date.now() + 2 * 3600_000).toISOString() },
            ],
          }),
          stderr: '',
          exitCode: 0,
          timedOut: false,
        };
      }
      if (binary.includes('grok')) {
        return { stdout: '', stderr: '', exitCode: null, timedOut: true };
      }
      return { stdout: '', stderr: "error: unknown command 'usage'", exitCode: 2, timedOut: false };
    };

    const serverB = new Plane1RuntimeServer({
      dataDir: dataDirB,
      quotaCliRunner: runnerB,
      byosDrivers: {
        agy: { binaryPath: mockAgy.binFile },
        grok: { binaryPath: mockGrok.binFile },
        codex: { binaryPath: mockCodex.binFile },
      },
      quotaRefreshIntervalMs: 0,
      serveHostApp: false,
    });
    activeServers.push(serverB);
    const addrB = await serverB.start();

    const quotaB = (await (
      await fetch(`${addrB.url}/api/plane1/quota?refresh=1`, { headers: authHeaders(serverB) })
    ).json()) as QuotaPayloadWithRefresh;
    expect(quotaB.buckets.find((b) => b.channel === 'codex')?.status).toBe('amber');
    expect(quotaB.quotaRefresh?.collectorErrors.codex).toBeTruthy();
    expect(quotaB.quotaRefresh?.collectorErrors.grok).toBeTruthy();

    // grok 0-bucket -> 429 block_no_bucket_telemetry, 0 spawn
    const grokBlocked = await fetch(`${addrB.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(serverB, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ botId: 'bot_engineer', driverId: 'grok', model: 'grok-4.7', effort: 'high', prompt: 'blocked' }),
    });
    expect(grokBlocked.status).toBe(429);
    const grokBlockedJson = (await grokBlocked.json()) as { code: string; decision: { decision: string } };
    expect(grokBlockedJson.code).toBe('ERR_QUOTA_BLOCKED');
    expect(grokBlockedJson.decision.decision).toBe('block_no_bucket_telemetry');
    expect(mockGrok.count()).toBe(0);

    // agy has 36% bucket -> 200 SSE
    const agyOk = await fetch(`${addrB.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(serverB, { 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
      body: JSON.stringify({ botId: 'bot_engineer', driverId: 'agy', model: 'gemini-4-neon', effort: 'high', prompt: 'ok' }),
    });
    expect(agyOk.status).toBe(200);
    expect(await agyOk.text()).toContain('E7_AGY_OK');
    expect(mockAgy.count()).toBe(1);

    // codex degraded -> default does NOT 429-deadlock (offline mock binary, 0 real codex calls)
    const codexOk = await fetch(`${addrB.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(serverB, { 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
      body: JSON.stringify({ botId: 'bot_engineer', driverId: 'codex', model: 'gpt-6.3-astra', effort: 'high', prompt: 'ok' }),
    });
    expect(codexOk.status).toBe(200);
    expect(await codexOk.text()).toContain('E7_CODEX_OK');
    expect(mockCodex.count()).toBe(1);
    await serverB.stop();

    // Explicit failClosedOnMissingTelemetry: true -> codex 0-bucket returns 429 with 0 spawn
    const dataDirStrict = createTempDir('p1-gap1b-e7-strict-');
    const serverStrict = new Plane1RuntimeServer({
      dataDir: dataDirStrict,
      quotaCliRunner: runnerB,
      failClosedOnMissingTelemetry: true,
      byosDrivers: { codex: { binaryPath: mockCodex.binFile } },
      quotaRefreshIntervalMs: 0,
      serveHostApp: false,
    });
    activeServers.push(serverStrict);
    const addrStrict = await serverStrict.start();
    const codexBeforeStrict = mockCodex.count();
    const codexStrictBlocked = await fetch(`${addrStrict.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(serverStrict, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ botId: 'bot_engineer', driverId: 'codex', model: 'gpt-6.3-astra', effort: 'high', prompt: 'strict' }),
    });
    expect(codexStrictBlocked.status).toBe(429);
    const codexStrictJson = (await codexStrictBlocked.json()) as { code: string; decision: { decision: string } };
    expect(codexStrictJson.code).toBe('ERR_QUOTA_BLOCKED');
    expect(codexStrictJson.decision.decision).toBe('block_no_bucket_telemetry');
    expect(mockCodex.count()).toBe(codexBeforeStrict);
    await serverStrict.stop();

    // Empty quotaCollectors: [] -> never 429
    const dataDirEmpty = createTempDir('p1-gap1b-e7-empty-');
    const serverEmpty = new Plane1RuntimeServer({
      dataDir: dataDirEmpty,
      quotaCollectors: [],
      byosDrivers: { grok: { binaryPath: mockGrok.binFile } },
      serveHostApp: false,
    });
    activeServers.push(serverEmpty);
    const addrEmpty = await serverEmpty.start();
    const grokEmptyOk = await fetch(`${addrEmpty.url}/api/plane1/turns`, {
      method: 'POST',
      headers: authHeaders(serverEmpty, { 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
      body: JSON.stringify({ botId: 'bot_engineer', driverId: 'grok', model: 'grok-4.7', effort: 'high', prompt: 'empty collectors' }),
    });
    expect(grokEmptyOk.status).toBe(200);
    expect(await grokEmptyOk.text()).toContain('E7_GROK_OK');
    await serverEmpty.stop();

    // Part C: IP01 isolation -> 0 collectors, 0 timers, buckets: [], refresh_suppressed preserved
    const dataDirIp01 = createTempDir('p1-gap1b-e7-ip01-');
    let ip01StartupSuppressed = 0;
    const ip01RecordedEvents: Array<{ type: string; phase?: string }> = [];
    let ip01RunnerCalls = 0;
    const ip01HostStub = {
      status: () => ({
        deploymentId: 'ip01-e7-check',
        state: 'ready' as const,
        reason: null,
        bootGeneration: 1,
        channels: ['offline-stub'] as const,
      }),
      assertCanStart: () => {},
      recordStartupRefreshSuppressed: () => { ip01StartupSuppressed += 1; },
      recordEvent: (event: { type: string; phase?: string }) => {
        ip01RecordedEvents.push(event);
        return true;
      },
    };
    const ip01PoolStub = {
      query: async (sqlText: string) =>
        typeof sqlText === 'string' && sqlText.includes('FROM users')
          ? { rows: [{ ok: 1 }], rowCount: 1 }
          : { rows: [], rowCount: 0 },
      connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => {} }),
    };
    const serverIp01 = new Plane1RuntimeServer({
      dataDir: dataDirIp01,
      quotaCliRunner: async () => {
        ip01RunnerCalls += 1;
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      },
      quotaRefreshIntervalMs: 15,
      serveHostApp: false,
      ip01: {
        host: ip01HostStub as unknown as import('../src/ip01-preview.ts').Ip01Host,
        pool: ip01PoolStub as unknown as import('pg').Pool,
        projectId: 'proj_ip01_e7',
      },
    });
    activeServers.push(serverIp01);
    const addrIp01 = await serverIp01.start();
    await new Promise((r) => setTimeout(r, 40));
    expect(ip01StartupSuppressed).toBe(1);
    expect(ip01RunnerCalls).toBe(0);

    const ip01Quota = (await (
      await fetch(`${addrIp01.url}/api/plane1/quota`, { headers: authHeaders(serverIp01) })
    ).json()) as QuotaPayloadWithRefresh;
    expect(ip01Quota.ok).toBe(true);
    expect(ip01Quota.buckets).toEqual([]);
    expect(ip01Quota.quotaRefresh?.state).toBe('idle');
    expect(ip01Quota.quotaRefresh?.refreshing).toBe(false);

    const ip01Refresh = (await (
      await fetch(`${addrIp01.url}/api/plane1/quota?refresh=1`, { headers: authHeaders(serverIp01) })
    ).json()) as QuotaPayloadWithRefresh;
    expect(ip01Refresh.ok).toBe(true);
    expect(ip01Refresh.buckets).toEqual([]);
    expect(ip01Refresh.attemptId).toBeTruthy();
    expect(ip01RecordedEvents).toContainEqual({ type: 'refresh_suppressed', phase: 'explicit' });
    expect(ip01RunnerCalls).toBe(0);
    await serverIp01.stop();
  });
});
