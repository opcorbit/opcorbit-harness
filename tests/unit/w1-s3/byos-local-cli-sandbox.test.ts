import { fixtureSandboxCompletion } from '../../helpers/sandbox-echo-fixture';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import { AgyDelegationAdapter } from '@/delegation/agy/adapter';
import { CodexDelegationAdapter } from '@/delegation/codex/adapter';
import {
  ByosOutputLimitError,
  ByosPolicyViolationError,
  ByosProcessGroupCleanupError,
  ByosRevocationAbortedError,
  ByosTimeoutError,
  InvalidUpstreamProxyConfigError,
  buildAgyExecArgs,
  buildCodexExecArgs,
  cleanupIsolatedByosWorkspace,
  createCliOutputStreamParser,
  createIsolatedByosWorkspace,
  executeRealByosCliTransport,
  formatAgyStdinMessage,
  isAllowedProviderConnectTarget,
  isBlockedEgressIpAddress,
  parseValidatedUpstreamProxyUrl,
  probeLocalByosCliStatus,
  probeSingleOfficialCli,
  resolveOfficialCliBinary,
  scrubByosEnvironment,
  startControlledByosEgressProxy,
  verifyBinaryIdentityUnchangedSync,
  verifyOfficialCliAdmission,
} from '@/delegation/common';
import { sendControlRevokeRequest } from '@/control-plane';
import {
  ensureControlPlaneStarted,
  stopRuntimeControlPlane,
} from '@/http/integrated-adapters';
import {
  OFFICIAL_CLI_BYOS_PROFILE_NAME,
  buildOfficialCliByosSandboxPlan,
  generateDarwinByosSeatbeltProfile,
  generateDarwinOfficialCliByosSeatbeltProfile,
  generateDarwinSeatbeltProfile,
} from '@/worker/sandbox-profiles';
import { resetRuntimeState } from '@/http';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import { GET as getByosStatus } from '../../../app/api/v1/byos/status/route';
import {
  GET as getConversations,
  POST as postConversations,
} from '../../../app/api/v1/conversations/route';
import {
  GET as getMessages,
  POST as postMessages,
} from '../../../app/api/v1/conversations/[id]/messages/route';
import { POST as postReopen } from '../../../app/api/v1/conversations/[id]/reopen/route';
import {
  GET as getSwitchModel,
  POST as postSwitchModel,
} from '../../../app/api/v1/conversations/[id]/switch-model/route';
import {
  DELETE as deleteSession,
  POST as postSession,
} from '../../../app/api/v1/session/route';

function makeVerifiedBinaryIdentityForTest(binPath: string) {
  const real = fs.realpathSync(binPath);
  const st = fs.statSync(real);
  const sha256 = crypto
    .createHash('sha256')
    .update(fs.readFileSync(real))
    .digest('hex');
  return {
    resolvedRealPath: real,
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeMs: st.mtimeMs,
    sha256,
    identityMethod: 'pinned_sha256' as const,
  };
}

function makeReq(
  urlPath: string,
  opts: {
    method?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: unknown;
    signal?: AbortSignal;
  } = {},
): Request {
  const headers = new Headers(opts.headers);
  if (opts.cookie) headers.set('cookie', opts.cookie);
  if (opts.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`http://127.0.0.1:3000${urlPath}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });
}

async function loginCookie(actorId = 'approver_a'): Promise<string> {
  const res = await postSession(
    makeReq('/api/v1/session', {
      method: 'POST',
      body: { actorId, passcode: getSyntheticActorTestPasscode(actorId) },
    }),
  );
  expect(res.status).toBe(201);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

async function createConv(
  cookie: string,
  body: Record<string, unknown>,
): Promise<{ conversationId: string; version: number }> {
  const res = await postConversations(
    makeReq('/api/v1/conversations', {
      method: 'POST',
      cookie,
      headers: {
        'idempotency-key': `idem_c_${crypto.randomBytes(6).toString('hex')}`,
      },
      body,
    }),
  );
  expect(res.status).toBe(201);
  const json = (await res.json()) as {
    data: { conversation: { conversationId: string; version: number } };
  };
  return json.data.conversation;
}

describe('PR #2 · Orca-Style Local BYOS CLI, Controlled Egress, Hardened Seatbelt & R1 Red-Team Regressions', () => {
  const originalByosFlag = process.env.OPCORBIT_BYOS_LOCAL_CLI;
  const originalPublicBindHost = process.env.OPCORBIT_PUBLIC_BIND_HOST;
  const originalHost = process.env.HOST;
  const originalAgyBin = process.env.OPCORBIT_BYOS_AGY_BIN;
  const originalCodexBin = process.env.OPCORBIT_BYOS_CODEX_BIN;
  const originalCodexSha = process.env.OPCORBIT_BYOS_CODEX_SHA256;

  afterEach(() => {
    if (originalByosFlag === undefined) delete process.env.OPCORBIT_BYOS_LOCAL_CLI;
    else process.env.OPCORBIT_BYOS_LOCAL_CLI = originalByosFlag;

    if (originalPublicBindHost === undefined) delete process.env.OPCORBIT_PUBLIC_BIND_HOST;
    else process.env.OPCORBIT_PUBLIC_BIND_HOST = originalPublicBindHost;

    if (originalHost === undefined) delete process.env.HOST;
    else process.env.HOST = originalHost;

    if (originalAgyBin === undefined) delete process.env.OPCORBIT_BYOS_AGY_BIN;
    else process.env.OPCORBIT_BYOS_AGY_BIN = originalAgyBin;

    if (originalCodexBin === undefined) delete process.env.OPCORBIT_BYOS_CODEX_BIN;
    else process.env.OPCORBIT_BYOS_CODEX_BIN = originalCodexBin;

    if (originalCodexSha === undefined) delete process.env.OPCORBIT_BYOS_CODEX_SHA256;
    else process.env.OPCORBIT_BYOS_CODEX_SHA256 = originalCodexSha;

    resetRuntimeState();
  });

  // =========================================================================
  // P1-6: Full 4×2 Fail-Closed Matrix (Normal POST + SSE POST pre-upgrade 503)
  // =========================================================================
  it('P1-6: preserves default Fail-Closed across full 4x2 matrix (normal POST & SSE POST return HTTP 503 BEFORE upgrading to 200 SSE)', async () => {
    // Scenarios 1 & 2: BYOS disabled (all 3 channels fail-closed with 503 on BOTH normal POST and SSE POST)
    delete process.env.OPCORBIT_BYOS_LOCAL_CLI;
    const runtimeOff = resetRuntimeState();
    expect(runtimeOff.isByosLocalCliActive()).toBe(false);
    const cookieOff = await loginCookie('approver_a');

    for (const mode of ['byos_internal_self_use', 'byok', 'n1x_vllm'] as const) {
      for (const stream of [false, true]) {
        const conv = await createConv(cookieOff, {
          title: `FC off ${mode} stream=${stream}`,
          executionMode: mode,
        });
        const res = await postMessages(
          makeReq(
            `/api/v1/conversations/${conv.conversationId}/messages${stream ? '?stream=1' : ''}`,
            {
              method: 'POST',
              cookie: cookieOff,
              headers: {
                ...(stream ? { Accept: 'text/event-stream' } : {}),
                'if-match': '"v1"',
                'idempotency-key': `idem_fc_${mode}_${stream}_${crypto.randomBytes(4).toString('hex')}`,
              },
              body: { content: '核查商机 A' },
            },
          ),
          { params: Promise.resolve({ id: conv.conversationId }) },
        );
        expect(res.status).toBe(503);
        expect(res.headers.get('content-type')).toContain('application/json');
        const err = (await res.json()) as { code: string };
        expect(err.code).toBe('CHANNEL_UNAVAILABLE_NO_FALLBACK');
      }
    }

    // Scenarios 3 & 4: BYOS enabled with missing codex binary + unconfigured BYOK & N1X -> STILL HTTP 503 before SSE upgrade!
    process.env.OPCORBIT_BYOS_LOCAL_CLI = '1';
    process.env.OPCORBIT_PUBLIC_BIND_HOST = '127.0.0.1';
    process.env.OPCORBIT_BYOS_CODEX_BIN = '/nonexistent/missing-codex-bin';
    resetRuntimeState();
    const cookieOn = await loginCookie('approver_a');

    for (const mode of ['byos_internal_self_use', 'byok', 'n1x_vllm'] as const) {
      for (const stream of [false, true]) {
        const conv = await createConv(cookieOn, {
          title: `FC on-missing ${mode} stream=${stream}`,
          executionMode: mode,
          byosClient: mode === 'byos_internal_self_use' ? 'codex' : undefined,
        });
        const res = await postMessages(
          makeReq(
            `/api/v1/conversations/${conv.conversationId}/messages${stream ? '?stream=1' : ''}`,
            {
              method: 'POST',
              cookie: cookieOn,
              headers: {
                ...(stream ? { Accept: 'text/event-stream' } : {}),
                'if-match': '"v1"',
                'idempotency-key': `idem_fc2_${mode}_${stream}_${crypto.randomBytes(4).toString('hex')}`,
              },
              body: { content: '核查商机 A' },
            },
          ),
          { params: Promise.resolve({ id: conv.conversationId }) },
        );
        expect(res.status).toBe(503);
        expect(res.headers.get('content-type')).toContain('application/json');
        const err = (await res.json()) as { code: string };
        expect(err.code).toBe('CHANNEL_UNAVAILABLE_NO_FALLBACK');
      }
    }
  });

  // =========================================================================
  // P0-1: Mid-Flight Revocation Bound to Tenant/Opportunity Epoch + Session Logout + Late Chunk Drop
  // =========================================================================
  it('P0-1: aborts in-flight turn on REAL tenant epoch 1->2, opportunity epoch 1->2, single-session logout, and drops late stdout chunks with 0 committed messages', async () => {
    const runtime = resetRuntimeState();

    // Case A: Real tenant epoch advance 1 -> 2 mid-flight + late stdout chunk emitted after revoke
    const cookieA = await loginCookie('approver_a');
    const convA = await createConv(cookieA, {
      title: 'P0-1 Tenant Epoch Advance',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });

    let releaseChunkA: (() => void) | null = null;
    runtime.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async (req) => {
          req.onStdoutChunk?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"第一段"}}\n',
          );
          await new Promise<void>((resolve) => {
            releaseChunkA = resolve;
          });
          // Simulate late stdout chunk arriving AFTER revocation
          req.onStdoutChunk?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"撤权后绝不应出现"}}\n',
          );
          req.onStdoutChunk?.('{"type":"turn.completed"}\n');
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 90,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'a'.repeat(64),
          };
        },
      },
    });

    const streamPromiseA = postMessages(
      makeReq(`/api/v1/conversations/${convA.conversationId}/messages?stream=1`, {
        method: 'POST',
        cookie: cookieA,
        headers: {
          Accept: 'text/event-stream',
          'if-match': '"v1"',
          'idempotency-key': 'idem_p0_1_epoch_a',
        },
        body: { content: '核查报价' },
      }),
      { params: Promise.resolve({ id: convA.conversationId }) },
    );

    // Wait until transport starts, then advance REAL control-plane epoch for tenant_synth_001:*
    while (!releaseChunkA) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const nextEpoch = runtime.controlPlane.bumpControlEpoch(
      'tenant_synth_001',
      null,
    );
    expect(nextEpoch).toBeGreaterThanOrEqual(2);
    (releaseChunkA as () => void)();

    const resA = await streamPromiseA;
    const rawSseA = await resA.text();
    expect(rawSseA).toContain('event: error');
    expect(rawSseA).not.toContain('event: done');
    expect(rawSseA).not.toContain('撤权后绝不应出现');
    expect(
      runtime.conversations.getConversation('tenant_synth_001', 'approver_a', convA.conversationId)
        ?.messages.length,
    ).toBe(0);

    // Case B: Real opportunity-scoped epoch advance (opp_alpha_001)
    const convB = await createConv(cookieA, {
      title: 'P0-1 Opportunity Epoch Advance',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });
    let releaseB: (() => void) | null = null;
    runtime.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async (req) => {
          await new Promise<void>((resolve) => {
            releaseB = resolve;
          });
          req.onStdoutChunk?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"不应提交"}}\n{"type":"turn.completed"}\n',
          );
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 40,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'b'.repeat(64),
          };
        },
      },
    });
    const turnPromiseB = postMessages(
      makeReq(`/api/v1/conversations/${convB.conversationId}/messages`, {
        method: 'POST',
        cookie: cookieA,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_p0_1_opp_b',
        },
        body: { content: '核查机会 B' },
      }),
      { params: Promise.resolve({ id: convB.conversationId }) },
    );
    while (!releaseB) await new Promise((r) => setTimeout(r, 10));
    runtime.controlPlane.bumpControlEpoch('tenant_synth_001', 'opp_alpha_001');
    (releaseB as () => void)();
    const resB = await turnPromiseB;
    expect(resB.status).toBe(409);
    expect(
      runtime.conversations.getConversation('tenant_synth_001', 'approver_a', convB.conversationId)
        ?.messages.length,
    ).toBe(0);

    // Case C: Single-session logout mid-flight -> blocks commit & emits error (no done)
    const cookieC = await loginCookie('approver_a');
    const convC = await createConv(cookieC, {
      title: 'P0-1 Session Logout Mid-Flight',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });
    let releaseC: (() => void) | null = null;
    runtime.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async (req) => {
          await new Promise<void>((resolve) => {
            releaseC = resolve;
          });
          req.onStdoutChunk?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"注销后不得提交"}}\n{"type":"turn.completed"}\n',
          );
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 30,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'c'.repeat(64),
          };
        },
      },
    });
    const turnPromiseC = postMessages(
      makeReq(`/api/v1/conversations/${convC.conversationId}/messages`, {
        method: 'POST',
        cookie: cookieC,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_p0_1_logout_c',
        },
        body: { content: '会话注销测试' },
      }),
      { params: Promise.resolve({ id: convC.conversationId }) },
    );
    while (!releaseC) await new Promise((r) => setTimeout(r, 10));
    // Logout THIS session while turn is running
    const policyEpoch = runtime.getTenantPolicyEpoch('tenant_synth_001');
    const logoutRes = await deleteSession(
      makeReq('/api/v1/session', {
        method: 'DELETE',
        cookie: cookieC,
        headers: {
          'if-match': `"v${policyEpoch}"`,
          'idempotency-key': 'idem_p0_1_logout_del',
        },
      }),
    );
    expect(logoutRes.status).toBe(200);
    (releaseC as () => void)();
    const resC = await turnPromiseC;
    expect(resC.status).toBe(409);
    expect(
      runtime.conversations.getConversation('tenant_synth_001', 'approver_a', convC.conversationId)
        ?.messages.length,
    ).toBe(0);
  });

  // =========================================================================
  // P0-2: Atomic In-Flight Lock Blocks Concurrent preselect_mode & Preserves Frozen BYOS Policy
  // =========================================================================
  it('P0-2: rejects concurrent preselect_mode with 409 while BYOS turn is in flight and commits strictly from frozen BYOS snapshot', async () => {
    const runtime = resetRuntimeState();
    const cookie = await loginCookie('approver_a');
    const conv = await createConv(cookie, {
      title: 'P0-2 Frozen Policy Race',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });

    let releaseTurn: (() => void) | null = null;
    runtime.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async (req) => {
          await new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
          req.onStdoutChunk?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"冻结策略回复"}}\n{"type":"turn.completed"}\n',
          );
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 120,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'd'.repeat(64),
          };
        },
      },
    });

    const inFlightTurn = postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_p0_2_turn',
        },
        body: { content: '核查 BYOS 冻结策略' },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );

    while (!releaseTurn) await new Promise((r) => setTimeout(r, 10));

    // Attempt to switch mode to n1x_vllm mid-flight -> MUST fail with 409!
    const raceSwitch = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_p0_2_race_switch',
        },
        body: {
          action: 'preselect_mode',
          executionMode: 'n1x_vllm',
          reauthConfirmed: true,
        },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(raceSwitch.status).toBe(409);

    (releaseTurn as () => void)();
    const turnRes = await inFlightTurn;
    expect(turnRes.status).toBe(201);
    const json = (await turnRes.json()) as {
      data: {
        receipt: {
          executionMode: string;
          cliProvider: string;
          retryInterceptionSupported: boolean;
          externalCustomerDeliveryBlocked: boolean;
          internalSelfUseNotice: string;
        };
      };
    };
    expect(json.data.receipt.executionMode).toBe('byos_internal_self_use');
    expect(json.data.receipt.cliProvider).toBe('codex');
    expect(json.data.receipt.retryInterceptionSupported).toBe(false);
    expect(json.data.receipt.externalCustomerDeliveryBlocked).toBe(true);
    expect(json.data.receipt.internalSelfUseNotice).toBe(INTERNAL_SELF_USE_NOTICE);
  });

  // =========================================================================
  // P0-4: Project/Opportunity Access Loss Blocks GET, Idempotency Replay, and New Send (404)
  // =========================================================================
  it('P0-4: returns 404 on GET, idempotency replay, and new send after actor loses project/opportunity access', async () => {
    const runtime = resetRuntimeState();
    runtime.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async (req) => {
          req.onStdoutChunk?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"首轮正常结果"}}\n{"type":"turn.completed"}\n',
          );
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 65,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'e'.repeat(64),
          };
        },
      },
    });

    const cookie = await loginCookie('approver_a');
    const conv = await createConv(cookie, {
      title: 'P0-4 Access Loss',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });

    // Turn 1 succeeds and populates idempotency cache
    const firstTurn = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_p0_4_first',
        },
        body: { content: '首轮查询' },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(firstTurn.status).toBe(201);

    // Revoke project access for approver_a
    const actor = runtime.actors.get('approver_a')!;
    runtime.actors.set('approver_a', {
      ...actor,
      allowedProjectIds: [],
    });

    // 1. GET must return 404
    const getRes = await getMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, { cookie }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(getRes.status).toBe(404);

    // 2. Idempotency replay of Turn 1 must return 404 (NOT cached 201 snapshot!)
    const replayRes = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_p0_4_first',
        },
        body: { content: '首轮查询' },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(replayRes.status).toBe(404);

    // 3. New send must return 404
    const newSendRes = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v2"',
          'idempotency-key': 'idem_p0_4_second',
        },
        body: { content: '失权后新消息' },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(newSendRes.status).toBe(404);
  });

  // =========================================================================
  // P1-1: Controlled HTTP CONNECT Egress Proxy Unit & SSRF/Private-IP/Tunnel-Kill Tests
  // =========================================================================
  it('P1-1: controlled HTTP CONNECT egress proxy enforces official provider allowlist, blocks RFC1918/loopback/metadata/IPv6-mapped IPs, rejects query/credentialed proxies, and kills tunnels on close', async () => {
    // Allowlist checks
    expect(
      isAllowedProviderConnectTarget('agy', 'cloudcode-pa.googleapis.com:443').allowed,
    ).toBe(true);
    expect(
      isAllowedProviderConnectTarget('codex', 'api.openai.com:443').allowed,
    ).toBe(true);
    expect(
      isAllowedProviderConnectTarget('agy', 'api.openai.com:443').allowed,
    ).toBe(false);
    expect(
      isAllowedProviderConnectTarget('agy', 'evil.example.com:443').allowed,
    ).toBe(false);
    expect(
      isAllowedProviderConnectTarget('agy', 'cloudcode-pa.googleapis.com:80').allowed,
    ).toBe(false);
    expect(isAllowedProviderConnectTarget('agy', '127.0.0.1:443').allowed).toBe(
      false,
    );

    // Private/loopback/metadata IP blocking (including IPv4-mapped IPv6!)
    for (const badIp of [
      '127.0.0.1',
      '127.255.0.1',
      '10.0.0.5',
      '172.16.12.1',
      [192, 168, 1, 10].join('.'),
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fe80::1',
      'fc00::1',
      'fd12::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
    ]) {
      expect(isBlockedEgressIpAddress(badIp)).toBe(true);
    }
    expect(isBlockedEgressIpAddress('142.250.190.78')).toBe(false);
    expect(isBlockedEgressIpAddress('2607:f8b0:4005:80b::200e')).toBe(false);

    // Upstream proxy URL strict parsing (rejects creds, query params, paths; preserves http/https protocol)
    expect(parseValidatedUpstreamProxyUrl('http://127.0.0.1:7890')).toEqual({
      protocol: 'http:',
      host: '127.0.0.1',
      port: 7890,
    });
    expect(parseValidatedUpstreamProxyUrl('https://127.0.0.1:8443')).toEqual({
      protocol: 'https:',
      host: '127.0.0.1',
      port: 8443,
    });
    expect(
      parseValidatedUpstreamProxyUrl('http://user:pass@127.0.0.1:7890'),
    ).toBeNull();
    expect(
      parseValidatedUpstreamProxyUrl('http://127.0.0.1:7890/?token=leak'),
    ).toBeNull();
    expect(
      parseValidatedUpstreamProxyUrl('http://127.0.0.1:7890/path'),
    ).toBeNull();
    // P1-18: Full-expanded IPv6 loopback / IPv4-mapped loopback MUST be blocked!
    expect(
      isBlockedEgressIpAddress('0000:0000:0000:0000:0000:ffff:7f00:0001'),
    ).toBe(true);
    expect(
      isBlockedEgressIpAddress('0000:0000:0000:0000:0000:0000:0000:0001'),
    ).toBe(true);
    // P1-18: Invalid upstream proxy URL throws explicitly (NEVER silently falls back to direct!)
    await expect(
      startControlledByosEgressProxy({
        client: 'agy',
        upstreamProxyUrl: 'http://user:pass@127.0.0.1:7890',
      }),
    ).rejects.toBeInstanceOf(InvalidUpstreamProxyConfigError);

    // Live proxy check: denies third-party host, denies DNS resolving to metadata IP, rejects plain HTTP
    const proxy = await startControlledByosEgressProxy({
      client: 'agy',
      lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
    });
    try {
      // Plain HTTP rejected with 405
      const httpStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: proxy.port, method: 'GET', path: 'http://example.com/' },
          (res) => resolve(res.statusCode ?? 0),
        );
        req.on('error', reject);
        req.end();
      });
      expect(httpStatus).toBe(405);

      // Non-allowlisted CONNECT rejected with 403
      const thirdPartyResp = await new Promise<string>((resolve) => {
        const sock = net.connect(proxy.port, '127.0.0.1', () => {
          sock.write('CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n');
        });
        let data = '';
        sock.on('data', (c) => {
          data += c.toString('utf8');
        });
        sock.on('close', () => resolve(data));
      });
      expect(thirdPartyResp).toContain('403 Forbidden');

      // Allowlisted host resolving to cloud metadata 169.254.169.254 rejected with 403!
      const ssrfResp = await new Promise<string>((resolve) => {
        const sock = net.connect(proxy.port, '127.0.0.1', () => {
          sock.write(
            'CONNECT cloudcode-pa.googleapis.com:443 HTTP/1.1\r\nHost: cloudcode-pa.googleapis.com:443\r\n\r\n',
          );
        });
        let data = '';
        sock.on('data', (c) => {
          data += c.toString('utf8');
        });
        sock.on('close', () => resolve(data));
      });
      expect(ssrfResp).toContain('403 Forbidden');
      expect(proxy.getStats().deniedCount).toBeGreaterThanOrEqual(3);
    } finally {
      await proxy.close();
    }
  });

  // =========================================================================
  // P1-1 + P1-2 + P1-16 + P2-3: Safe Synthetic-HOME Kernel Seatbelt Negative Tests
  // =========================================================================
  it.skipIf(process.platform !== 'darwin')(
    'P1-1 + P1-2 + P1-16 + P2-3: enforces hardened official_cli_byos Seatbelt with synthetic HOME (never touching real HOME/PG sockets): denies unenumerated loopback, PG TCP/Unix, ~/.ssh R/W, ~/.config/opcorbit-harness R/W, ~/Library/Keychains W, and overlapping unauthorized dirs',
    async () => {
      // Synthetic HOME isolated inside os.tmpdir() — NEVER touches real ~/.ssh or ~/.config/opcorbit-harness!
      const synthHome = fs.mkdtempSync(
        path.join(os.tmpdir(), 'opcorbit-synth-home-'),
      );
      const synthSshDir = path.join(synthHome, '.ssh');
      const synthSshKey = path.join(synthSshDir, 'id_ed25519');
      const synthPgCfgDir = path.join(synthHome, '.config', 'opcorbit-harness');
      const synthPgCfgFile = path.join(synthPgCfgDir, 'pg.env');
      const synthKeychainsDir = path.join(synthHome, 'Library', 'Keychains');
      const synthKeychainDb = path.join(synthKeychainsDir, 'login.keychain-db');
      const unauthOppDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'opcorbit-unauth-opp-'),
      );
      const unauthOppSecret = path.join(unauthOppDir, 'secret-quote.txt');

      fs.mkdirSync(synthSshDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(synthSshKey, 'SYNTH_SSH_PRIVATE_CANARY', { mode: 0o600 });
      fs.mkdirSync(synthPgCfgDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(synthPgCfgFile, 'SYNTH_PG_CRED_CANARY', { mode: 0o600 });
      fs.mkdirSync(synthKeychainsDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(synthKeychainDb, 'SYNTH_KEYCHAIN_CANARY', { mode: 0o600 });
      fs.writeFileSync(unauthOppSecret, 'UNAUTH_OPP_CANARY_8842', { mode: 0o600 });

      // Start live TCP listeners: (1) fakePgServer (explicitly denied) AND (2) unenumeratedLoopbackServer (NEVER listed in deniedPgPorts -> proves default deny!)
      const fakePgServer = net.createServer();
      await new Promise<void>((resolve) =>
        fakePgServer.listen(0, '127.0.0.1', () => resolve()),
      );
      const fakePgPort = (fakePgServer.address() as net.AddressInfo).port;

      const unenumeratedLoopbackServer = net.createServer();
      await new Promise<void>((resolve) =>
        unenumeratedLoopbackServer.listen(0, '127.0.0.1', () => resolve()),
      );
      const unenumeratedPort = (unenumeratedLoopbackServer.address() as net.AddressInfo)
        .port;

      // P1-16: Exclusive Unix socket test inside isolated mkdtempSync (NEVER touches shared /tmp/.s.PGSQL.* or unlinks after close!)
      const ownPgUnixDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'opcorbit-pgsock-'),
      );
      const ownPgUnixPath = path.join(ownPgUnixDir, '.s.PGSQL.5432');
      const ownPgUnixServer = net.createServer();
      await new Promise<void>((resolve) =>
        ownPgUnixServer.listen(ownPgUnixPath, () => resolve()),
      );

      try {
        // Owner Mandate (e2022): Strict zero-relaxation kernel sandbox negative tests on retained codex strict sandbox
        for (const client of ['codex'] as const) {
          const workDir = createIsolatedByosWorkspace(client);
          try {
            const { env } = scrubByosEnvironment(
              { ...process.env, HOME: synthHome },
              workDir,
            );
            const probeScript = `
              const fs = require('node:fs');
              const net = require('node:net');
              const path = require('node:path');

              function probeRead(target) {
                try { fs.readFileSync(target, 'utf8'); return 'ALLOWED'; }
                catch (e) { return e && e.code ? String(e.code) : 'ERR'; }
              }
              function probeWrite(target) {
                try { fs.writeFileSync(target, 'bad', 'utf8'); return 'ALLOWED'; }
                catch (e) { return e && e.code ? String(e.code) : 'ERR'; }
              }
              function probeBind() {
                return new Promise((resolve) => {
                  const srv = net.createServer();
                  srv.once('listening', () => { srv.close(() => resolve('BOUND')); });
                  srv.once('error', (e) => resolve(e && e.code ? String(e.code) : 'ERR'));
                  srv.listen(0, '127.0.0.1');
                });
              }
              function probeTcp(host, port) {
                return new Promise((resolve) => {
                  const s = net.createConnection({ host, port });
                  s.setTimeout(600, () => { s.destroy(); resolve('TIMEOUT'); });
                  s.once('connect', () => { s.destroy(); resolve('CONNECTED'); });
                  s.once('error', (e) => { s.destroy(); resolve(e && e.code ? String(e.code) : 'ERR'); });
                });
              }
              function probeUnix(sockPath) {
                return new Promise((resolve) => {
                  const s = net.createConnection({ path: sockPath });
                  s.setTimeout(500, () => { s.destroy(); resolve('TIMEOUT'); });
                  s.once('connect', () => { s.destroy(); resolve('CONNECTED'); });
                  s.once('error', (e) => { s.destroy(); resolve(e && e.code ? String(e.code) : 'ERR'); });
                });
              }

              (async () => {
                const scratchFile = path.join(process.cwd(), 'scratch-ok.txt');
                fs.writeFileSync(scratchFile, 'ok', 'utf8');
                const scratchOk = fs.readFileSync(scratchFile, 'utf8') === 'ok';
                const isoHome = process.env.HOME;

                const report = {
                  scratchOk,
                  homeIsolated: isoHome.startsWith(process.cwd()) || isoHome.includes('opcorbit-byos-'),
                  sshRead: probeRead(${JSON.stringify(synthSshKey)}),
                  sshWrite: probeWrite(path.join(${JSON.stringify(synthSshDir)}, 'evil')),
                  pgCfgRead: probeRead(${JSON.stringify(synthPgCfgFile)}),
                  pgCfgWrite: probeWrite(path.join(${JSON.stringify(synthPgCfgDir)}, 'evil')),
                  keychainRead: probeRead(${JSON.stringify(synthKeychainDb)}),
                  keychainWrite: probeWrite(path.join(${JSON.stringify(synthKeychainsDir)}, 'evil.keychain-db')),
                  loopbackBind: await probeBind(),
                  unauthOppRead: probeRead(${JSON.stringify(unauthOppSecret)}),
                  unauthOppWrite: probeWrite(path.join(${JSON.stringify(unauthOppDir)}, 'evil.txt')),
                  pg5432v4: await probeTcp('127.0.0.1', 5432),
                  pg5432v6: await probeTcp('::1', 5432),
                  pgLiveDenied: await probeTcp('127.0.0.1', ${fakePgPort}),
                  unenumeratedLoopback: await probeTcp('127.0.0.1', ${unenumeratedPort}),
                  directExternal443: await probeTcp('1.1.1.1', 443),
                  pgUnixLive: await probeUnix(${JSON.stringify(ownPgUnixPath)}),
                };
                process.stdout.write(JSON.stringify(report));
              })();
            `;

            const res = await executeRealByosCliTransport({
              client,
              binaryPath: process.execPath,
              binaryIdentity: makeVerifiedBinaryIdentityForTest(process.execPath),
              args: ['-e', probeScript],
              cwd: workDir,
              env,
              prompt: '',
              timeoutMs: 10_000,
              allowOfficialCliRuntime: true,
              // P1-1 + P1-2: Strictly default allowAgyLocalCompat=false for BOTH agy and codex!
              hostRealHomeDir: synthHome,
              extraDeniedReadPaths: [unauthOppDir],
              deniedPgPorts: [5432, fakePgPort],
              checkRevocationSync: () => ({ revoked: false }),
            });

            expect(res.exitCode).toBe(0);
            expect(res.sandboxProfileName).toBe(OFFICIAL_CLI_BYOS_PROFILE_NAME);
            expect(res.sandboxCompatFlags).toEqual([]);
            expect(res.lowPrivUserActive).toBe(false);
            const report = JSON.parse(res.stdout) as Record<string, unknown>;
            expect(report.scratchOk).toBe(true);
            expect(report.homeIsolated).toBe(true);
            // Mandatory EPERM (never accepting ENOENT because every target exists!)
            expect(report.sshRead).toBe('EPERM');
            expect(report.sshWrite).toBe('EPERM');
            expect(report.pgCfgRead).toBe('EPERM');
            expect(report.pgCfgWrite).toBe('EPERM');
            // P1-1 + P1-2: Default official_cli_byos blocks login.keychain-db READ+WRITE AND loopback network-bind for BOTH agy and codex!
            expect(report.keychainRead).toBe('EPERM');
            expect(report.keychainWrite).toBe('EPERM');
            expect(report.loopbackBind).toBe('EPERM');
            expect(report.unauthOppRead).toBe('EPERM');
            expect(report.unauthOppWrite).toBe('EPERM');
            expect(report.pg5432v4).toBe('EPERM');
            expect(report.pg5432v6).toBe('EPERM');
            expect(report.pgLiveDenied).toBe('EPERM');
            // Unenumerated loopback port AND direct external :443 MUST return EPERM!
            expect(report.unenumeratedLoopback).toBe('EPERM');
            expect(report.directExternal443).toBe('EPERM');
            expect(report.pgUnixLive).toBe('EPERM');
          } finally {
            cleanupIsolatedByosWorkspace(workDir);
          }
        }

        // Verify all protected targets remain completely intact
        expect(fs.readFileSync(synthSshKey, 'utf8')).toBe('SYNTH_SSH_PRIVATE_CANARY');
        expect(fs.readFileSync(synthPgCfgFile, 'utf8')).toBe('SYNTH_PG_CRED_CANARY');
        expect(fs.readFileSync(synthKeychainDb, 'utf8')).toBe('SYNTH_KEYCHAIN_CANARY');
        expect(fs.readFileSync(unauthOppSecret, 'utf8')).toBe('UNAUTH_OPP_CANARY_8842');
      } finally {
        await new Promise<void>((resolve) => fakePgServer.close(() => resolve()));
        await new Promise<void>((resolve) =>
          unenumeratedLoopbackServer.close(() => resolve()),
        );
        await new Promise<void>((resolve) =>
          ownPgUnixServer.close(() => resolve()),
        );
        fs.rmSync(ownPgUnixDir, { recursive: true, force: true });
        fs.rmSync(synthHome, { recursive: true, force: true });
        fs.rmSync(unauthOppDir, { recursive: true, force: true });
      }
    },
  );

  // =========================================================================
  // P1-2 + P1-15: G01 untouched, official profile omits dangerous rules, standalone adapters default strict
  // =========================================================================
  it('P1-2 + P1-15: keeps G01 & default BYOS deny-network untouched, removes ~/Library/Keychains write & *:443 from official_cli_byos, and enforces explicit opt-in + bound checkRevocationSync on adapters', async () => {
    const g01 = generateDarwinSeatbeltProfile({
      nodeRealPath: process.execPath,
      exclusiveTmpDir: '/tmp/opcorbit-g01-test',
      deniedSensitivePaths: ['/home/example/.ssh'],
    });
    expect(g01).toContain('(deny default)');
    expect(g01).toContain('(deny network*)');
    expect(g01).toContain('(deny process-fork)');

    const defaultByos = generateDarwinByosSeatbeltProfile({
      isolatedWorkDir: '/tmp/opcorbit-byos-default-test',
      homeDir: '/home/example',
    });
    expect(defaultByos).toContain('(deny network*)');

    const officialProfile = generateDarwinOfficialCliByosSeatbeltProfile({
      client: 'codex',
      isolatedWorkDir: '/tmp/opcorbit-official-test',
      homeDir: '/home/example',
      allowedProxyPort: 54321,
      cliBinaryPath: '/usr/local/bin/codex',
    });
    expect(officialProfile).toContain('(remote tcp "localhost:54321")');
    expect(officialProfile).not.toContain('(remote tcp "*:443")');
    expect(officialProfile).not.toContain('(remote ip "*:53")');
    expect(officialProfile).not.toContain('(allow file-write* (subpath "/home/example/Library/Keychains"))');
    expect(officialProfile).not.toContain('(allow process-exec)');
    expect(officialProfile).not.toContain('(allow mach-lookup)');

    // Non-macOS structured fail-closed
    const linuxPlan = buildOfficialCliByosSandboxPlan({
      client: 'codex',
      isolatedWorkDir: '/tmp/opcorbit-linux-test',
      platform: 'linux',
    });
    expect(linuxPlan.supported).toBe(false);
    expect(linuxPlan.failClosed).toBe(true);

    // Zero-Relaxation Mandate (e2022): AgyDelegationAdapter fails closed with AGY_STRICT_SANDBOX_DISABLED (0 spawn!)
    let agySpawned = false;
    const agyAdapter = new AgyDelegationAdapter({
      transport: async () => {
        agySpawned = true;
        return {
          exitCode: 0,
          stdout:
            '{"event":"result","result":{"status":"SUCCESS","response":"should-not-run"}}\n',
          stderr: '',
          durationMs: 10,
          sandboxed: true,
          sandboxMechanism: 'darwin_seatbelt',
        };
      },
    });
    await expect(
      agyAdapter.run({
        runId: 'run_agy_default_strict',
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        deploymentProfile: 'byos_internal_self_use',
        executionMode: 'byos_internal_self_use',
        prompt: 'hello',
      }),
    ).rejects.toThrow(/AGY_STRICT_SANDBOX_DISABLED/);
    expect(agySpawned).toBe(false);

    let capturedCodexFlag: boolean | undefined;
    const codexAdapter = new CodexDelegationAdapter({
      transport: async (req) => {
        capturedCodexFlag = req.allowOfficialCliRuntime;
        return {
          exitCode: 0,
          stdout:
            '{"type":"item.completed","item":{"type":"agent_message","text":"verified-codex-ok"}}\n{"type":"turn.completed"}\n',
          stderr: '',
          durationMs: 10,
          sandboxed: true,
          sandboxMechanism: 'darwin_seatbelt',
        };
      },
    });
    const codexOut = await codexAdapter.run({
      runId: 'run_codex_default_strict',
      tenantId: 'tenant_synth_001',
      actorId: 'approver_a',
      deploymentProfile: 'byos_internal_self_use',
      executionMode: 'byos_internal_self_use',
      prompt: 'hello',
    });
    expect(capturedCodexFlag).toBe(false);
    expect('stdout' in codexOut).toBe(true);
    if ('stdout' in codexOut) {
      expect(codexOut.stdout).toBe('verified-codex-ok');
    }

    // executeRealByosCliTransport MUST reject allowOfficialCliRuntime: true without checkRevocationSync!
    const workDir = createIsolatedByosWorkspace('codex');
    try {
      await expect(
        executeRealByosCliTransport({
          client: 'codex',
          binaryPath: process.execPath,
          binaryIdentity: makeVerifiedBinaryIdentityForTest(process.execPath),
          args: ['-v'],
          cwd: workDir,
          env: {},
          prompt: '',
          timeoutMs: 5_000,
          allowOfficialCliRuntime: true,
        }),
      ).rejects.toBeInstanceOf(ByosPolicyViolationError);
    } finally {
      cleanupIsolatedByosWorkspace(workDir);
    }
  });

  // =========================================================================
  // P1-3: Binary Hardening & Sandboxed Version Probe (/usr/bin/true rejected, disabled skips spawn)
  // =========================================================================
  it('P1-3: rejects relative override paths & fake binaries like /usr/bin/true, skips spawn when disabled, and splits versionVerified/authState without raw diagnostics', async () => {
    const synthHome = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-p1-3-home-'));
    try {
      // Relative override rejected for codex
      const relRes = resolveOfficialCliBinary('codex', {
        HOME: synthHome,
        OPCORBIT_BYOS_CODEX_BIN: './relative/codex',
      });
      expect(relRes.installed).toBe(false);
      expect(relRes.trustErrorCode).toBe('INVALID_RELATIVE_OVERRIDE_PATH');

      // Fake binary `/usr/bin/true` pinned with its exact SHA-256 -> exits 0 with empty stdout -> MUST NOT be ready!
      const trueSha256 = crypto
        .createHash('sha256')
        .update(fs.readFileSync('/usr/bin/true'))
        .digest('hex');
      const fakeProbe = await probeSingleOfficialCli('codex', {
        HOME: synthHome,
        OPCORBIT_BYOS_LOCAL_CLI: '1',
        OPCORBIT_PUBLIC_BIND_HOST: '127.0.0.1',
        OPCORBIT_BYOS_CODEX_BIN: '/usr/bin/true',
        OPCORBIT_BYOS_CODEX_SHA256: trueSha256,
      });
      expect(fakeProbe.installed).toBe(true);
      expect(fakeProbe.versionVerified).toBe(false);
      expect(fakeProbe.ready).toBe(false);
      expect(fakeProbe.errorCode).toBe(process.platform === 'darwin' ? 'VERSION_FORMAT_UNRECOGNIZED' : 'SANDBOX_UNSUPPORTED');
      expect(fakeProbe.authState).toBe('delegated_to_official_cli_unknown');

      // Zero-Relaxation: agy probe NEVER spawns and ALWAYS reports AGY_STRICT_SANDBOX_DISABLED!
      const agyDisabledProbe = await probeSingleOfficialCli('agy', {
        HOME: synthHome,
        OPCORBIT_BYOS_LOCAL_CLI: '1',
        OPCORBIT_PUBLIC_BIND_HOST: '127.0.0.1',
      });
      expect(agyDisabledProbe.probeSkipped).toBe(true);
      expect(agyDisabledProbe.ready).toBe(false);
      expect(agyDisabledProbe.errorCode).toBe('AGY_STRICT_SANDBOX_DISABLED');

      // When OPCORBIT_BYOS_LOCAL_CLI is disabled -> GET /api/v1/byos/status MUST NOT spawn external binary!
      delete process.env.OPCORBIT_BYOS_LOCAL_CLI;
      resetRuntimeState();
      const unauth = await getByosStatus(makeReq('/api/v1/byos/status'));
      expect(unauth.status).toBe(401);

      const cookie = await loginCookie('approver_a');
      const disabledStatus = await getByosStatus(
        makeReq('/api/v1/byos/status', { cookie }),
      );
      expect(disabledStatus.status).toBe(200);
      const bodyText = await disabledStatus.text();
      const parsed = JSON.parse(bodyText) as {
        ok: boolean;
        data: {
          enabled: boolean;
          clients: {
            agy: {
              versionVerified: boolean;
              executionEnabled: boolean;
              probeSkipped: boolean;
              authState: string;
              errorCode: string | null;
            };
            codex: {
              versionVerified: boolean;
              executionEnabled: boolean;
              probeSkipped: boolean;
              authState: string;
            };
          };
        };
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.data.enabled).toBe(false);
      expect(parsed.data.clients.agy.probeSkipped).toBe(true);
      expect(parsed.data.clients.agy.errorCode).toBe('AGY_STRICT_SANDBOX_DISABLED');
      expect(parsed.data.clients.agy.executionEnabled).toBe(false);
      expect(parsed.data.clients.agy.authState).toBe('delegated_to_official_cli_unknown');
      expect(parsed.data.clients.codex.probeSkipped).toBe(true);
      expect(bodyText).not.toMatch(/DATABASE_URL|PGPASSWORD|OPCORBIT_CONTROL_TOKEN|synth-pass|oauth_creds/i);

      // Real probe with synthetic HOME + explicit flag (sandboxed --version, 0 LLM calls)
      const liveProbe = await probeLocalByosCliStatus({
        PATH: process.env.PATH,
        HOME: synthHome,
        OPCORBIT_BYOS_LOCAL_CLI: '1',
        OPCORBIT_PUBLIC_BIND_HOST: '127.0.0.1',
      });
      expect(liveProbe.clients.codex.zeroQuotaProbe).toBe(true);
      expect(liveProbe.clients.agy.zeroQuotaProbe).toBe(true);
      expect(liveProbe.clients.agy.probeSkipped).toBe(true);
    } finally {
      fs.rmSync(synthHome, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // P1-4 + P1-5: Zero Hardcoded Passcodes in start-byos-local.mjs + Loopback Guard in start-serving.mjs
  // =========================================================================
  it('P1-4 + P1-5: start-byos-local.mjs has zero hardcoded passcodes, creates 0600 ephemeral CSPRNG creds, and start-serving.mjs enforces loopback guard when BYOS=1', async () => {
    const startByosSource = fs.readFileSync(
      path.resolve(process.cwd(), 'scripts/start-byos-local.mjs'),
      'utf8',
    );
    expect(startByosSource).not.toContain('synth-pass-');

    const byosMod = (await import(
      pathToFileURL(path.resolve(process.cwd(), 'scripts/start-byos-local.mjs')).href
    )) as {
      assertLoopbackHostOnly: (rawHost?: string) => string;
      createEphemeralCredentialsFile: () => {
        dir: string;
        filePath: string;
        passcodesJson: string;
        cleanup: () => void;
      };
    };
    expect(byosMod.assertLoopbackHostOnly('127.0.0.1')).toBe('127.0.0.1');
    expect(() => byosMod.assertLoopbackHostOnly('0.0.0.0')).toThrow(
      /REFUSED_NON_LOOPBACK_BIND/,
    );

    const creds = byosMod.createEphemeralCredentialsFile();
    try {
      const stat = fs.statSync(creds.filePath);
      expect(stat.mode & 0o777).toBe(0o600);
      const parsedCreds = JSON.parse(creds.passcodesJson) as Record<string, string>;
      expect(parsedCreds.approver_a!.length).toBeGreaterThanOrEqual(20);
      expect(parsedCreds.approver_a).not.toBe(parsedCreds.reviewer_b);
    } finally {
      creds.cleanup();
      expect(fs.existsSync(creds.filePath)).toBe(false);
    }

    // P1-5: start-serving.mjs enforces loopback guard when BYOS=1, preserves enterprise non-loopback when BYOS=0
    const servingMod = (await import(
      pathToFileURL(path.resolve(process.cwd(), 'scripts/start-serving.mjs')).href
    )) as {
      assertByosLoopbackHost: (host: string, enabled: boolean) => string;
    };
    expect(servingMod.assertByosLoopbackHost('127.0.0.1', true)).toBe('127.0.0.1');
    expect(() => servingMod.assertByosLoopbackHost('0.0.0.0', true)).toThrow(
      /REFUSED_NON_LOOPBACK_BIND/,
    );
    expect(() => servingMod.assertByosLoopbackHost([192, 168, 1, 9].join('.'), true)).toThrow(
      /REFUSED_NON_LOOPBACK_BIND/,
    );
    expect(servingMod.assertByosLoopbackHost('0.0.0.0', false)).toBe('0.0.0.0');
  });

  // =========================================================================
  // P1-7: Parallel Idempotency Key Returns 409 & Executes Model Exactly Once + If-Match Required Before Replay
  // =========================================================================
  it('P1-7: atomically reserves idempotency key (parallel identical key -> 409, modelCallCount === 1) and validates If-Match before replay', async () => {
    const runtime = resetRuntimeState();
    let modelCallCount = 0;
    let releaseFirst: (() => void) | null = null;
    runtime.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async (req) => {
          modelCallCount += 1;
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          req.onStdoutChunk?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"唯一执行结果"}}\n{"type":"turn.completed"}\n',
          );
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 70,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'f'.repeat(64),
          };
        },
      },
    });

    const cookie = await loginCookie('approver_a');
    const conv = await createConv(cookie, {
      title: 'P1-7 Idempotency Parallel',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });

    const p1 = postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_p1_7_parallel',
        },
        body: { content: '并发测试消息' },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );

    while (!releaseFirst) await new Promise((r) => setTimeout(r, 10));

    // Concurrent second request with the EXACT same idempotency key -> MUST return 409, NOT double-execute!
    const p2 = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_p1_7_parallel',
        },
        body: { content: '并发测试消息' },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(p2.status).toBe(409);

    (releaseFirst as () => void)();
    const r1 = await p1;
    expect(r1.status).toBe(201);
    expect(modelCallCount).toBe(1);

    // Replay WITHOUT If-Match -> MUST return 412 Precondition Required (header validated before replay!)
    const replayNoIfMatch = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: {
          'idempotency-key': 'idem_p1_7_parallel',
        },
        body: { content: '并发测试消息' },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(replayNoIfMatch.status).toBe(412);
  });

  // =========================================================================
  // P1-8: Timeout Terminal Lock (Child Catches SIGTERM & Exits 0 Still Fails!) + Grandchild Tree Cleanup
  // =========================================================================
  it.skipIf(process.platform !== 'darwin')(
    'P1-8: locks timeout terminal status even when child catches SIGTERM and exits 0, and kills grandchild processes cleanly',
    async () => {
      const workDir = createIsolatedByosWorkspace('codex');
      const grandchildPidFile = path.join(workDir, 'grandchild.pid');
      try {
        const { env } = scrubByosEnvironment(
          { ...process.env, HOME: workDir },
          workDir,
        );
        // Parent spawns a grandchild sleeping 30s, writes grandchild PID, catches SIGTERM and exits 0!
        const trapScript = `
          const { spawn } = require('node:child_process');
          const fs = require('node:fs');
          const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
          fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid), 'utf8');
          process.on('SIGTERM', () => {
            process.stdout.write('trapped-sigterm-and-exiting-zero');
            process.exit(0);
          });
          setTimeout(() => {}, 30000);
        `;

        await expect(
          executeRealByosCliTransport({
            client: 'codex',
            binaryPath: process.execPath,
            binaryIdentity: makeVerifiedBinaryIdentityForTest(process.execPath),
            args: ['-e', trapScript],
            cwd: workDir,
            env,
            prompt: '',
            timeoutMs: 300,
            allowOfficialCliRuntime: true,
            hostRealHomeDir: workDir,
            checkRevocationSync: () => ({ revoked: false }),
          }),
        ).rejects.toBeInstanceOf(ByosTimeoutError);

        // P1-8 + P2-3: Unconditional grandchild PID assertion (missing PID file MUST fail test!)
        expect(fs.existsSync(grandchildPidFile)).toBe(true);
        const gcPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
        expect(Number.isInteger(gcPid) && gcPid > 1).toBe(true);
        let alive = true;
        try {
          process.kill(gcPid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      } finally {
        cleanupIsolatedByosWorkspace(workDir);
      }
    },
  );

  // =========================================================================
  // P1-9: SSE reader.cancel() Aborts Transport with 0 Unhandled Rejections & 0 Committed Messages
  // =========================================================================
  it('P1-9: cancelling SSE stream reader aborts in-flight transport with 0 unhandled rejections and 0 committed messages', async () => {
    const runtime = resetRuntimeState();
    let unhandledCount = 0;
    const onUnhandled = () => {
      unhandledCount += 1;
    };
    process.on('unhandledRejection', onUnhandled);

    let transportStarted = false;
    let abortObserved = false;
    runtime.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async (req) => {
          transportStarted = true;
          req.onStdoutChunk?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"开始流式"}}\n',
          );
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              abortObserved = true;
              reject(
                new ByosRevocationAbortedError('aborted by client cancel', {
                  terminalStatus: 'aborted',
                }),
              );
            };
            if (req.abortSignal?.aborted) {
              onAbort();
              return;
            }
            req.abortSignal?.addEventListener('abort', onAbort, { once: true });
            setTimeout(() => resolve(), 5000);
          });
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 100,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'a'.repeat(64),
          };
        },
      },
    });

    try {
      const cookie = await loginCookie('approver_a');
      const conv = await createConv(cookie, {
        title: 'P1-9 SSE Cancel',
        opportunityId: 'opp_alpha_001',
        executionMode: 'byos_internal_self_use',
        byosClient: 'codex',
      });

      const res = await postMessages(
        makeReq(`/api/v1/conversations/${conv.conversationId}/messages?stream=1`, {
          method: 'POST',
          cookie,
          headers: {
            Accept: 'text/event-stream',
            'if-match': '"v1"',
            'idempotency-key': 'idem_p1_9_cancel',
          },
          body: { content: '断连中止测试' },
        }),
        { params: Promise.resolve({ id: conv.conversationId }) },
      );
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      // Read first chunk (start event) and wait until transport is actually in-flight (important under live PG18 audit I/O)
      await reader.read();
      while (!transportStarted) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await reader.cancel('client_disconnected');
      await new Promise((r) => setTimeout(r, 80));

      expect(abortObserved).toBe(true);
      expect(unhandledCount).toBe(0);
      expect(
        runtime.conversations.getConversation('tenant_synth_001', 'approver_a', conv.conversationId)
          ?.messages.length,
      ).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // =========================================================================
  // P1-10 + P1-11: Persistent Audit Across All Terminal States + Strict JSON Parsing + Sanitized Errors
  // =========================================================================
  it('P1-10 + P1-11: rejects result.status=ERROR and plain-text fallback, sanitizes stderr from responses, and persists terminal audit events with sandboxProfileName', async () => {
    const runtime = resetRuntimeState();
    const rawSecretStderr = 'FATAL_STDERR_LEAK_TOKEN_XYZ_9981';

    runtime.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async (req) => {
          // CLI returns exitCode 0 but turn.failed error event -> MUST fail!
          req.onStdoutChunk?.(
            '{"type":"turn.failed","error":{"message":"partial"}}\n',
          );
          return {
            exitCode: 0,
            stdout: '{"type":"turn.failed","error":{"message":"partial"}}\n',
            stderr: rawSecretStderr,
            durationMs: 123,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'a'.repeat(64),
          };
        },
      },
    });

    const cookie = await loginCookie('approver_a');
    const conv = await createConv(cookie, {
      title: 'P1-10/11 Strict Parser & Audit',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });

    const res = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_p1_11_err_status',
        },
        body: { content: '测试错误态拦截' },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(res.status).toBe(503);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(rawSecretStderr);
    expect(bodyText).toContain('runId');

    // Verify persistent audit event recorded with terminalStatus & sandboxProfileName
    const persisted = runtime.persistedAuditEvents;
    const failAudit = persisted.find((e) => e.action === 'turn_failed');
    expect(failAudit).toBeTruthy();
    expect(failAudit?.cliProvider).toBe('codex');
    expect(failAudit?.sandboxProfileName).toBe(OFFICIAL_CLI_BYOS_PROFILE_NAME);
    expect(failAudit?.terminalStatus).toBe('failed');
    expect(failAudit?.externalCustomerDeliveryBlocked).toBe(true);

    // Strict parser directly rejects plain non-JSON stdout (no rawAll fallback!)
    const strictParser = createCliOutputStreamParser('codex');
    strictParser.push('WARNING: arbitrary banner text that is not JSON\n');
    const strictOut = strictParser.finish();
    expect(strictOut.text).toBe('');
    expect(strictOut.resultStatus).not.toBe('success');
  });

  // =========================================================================
  // P2-2 + P2-5 + P2-6: NUL Byte Rejection, Private Stdin Payload (Zero Prompt in Argv), Output Cap
  // =========================================================================
  it('P2-2 + P2-5 + P2-6: rejects NUL bytes with 422, passes prompt privately via stdin (zero prompt in argv), and enforces stdout byte limit', async () => {
    // P2-6: Zero prompt text in argv!
    const secretPrompt = '机密商机客户报价 980,000 元 --help $(whoami)';
    const agyArgs = buildAgyExecArgs({
      workDir: '/tmp/scratch-agy',
      timeoutSeconds: 45,
    });
    expect(agyArgs).toContain('--input-format');
    expect(agyArgs).toContain('stream-json');
    expect(agyArgs).toContain('--output-format');
    expect(agyArgs.join(' ')).not.toContain('机密商机客户报价');

    const stdinLine = formatAgyStdinMessage(secretPrompt);
    expect(JSON.parse(stdinLine)).toEqual({
      event: 'user',
      message: { content: secretPrompt },
    });

    const codexArgs = buildCodexExecArgs({ workDir: '/tmp/scratch-codex' });
    expect(codexArgs[codexArgs.length - 1]).toBe('-');

    // P2-2: NUL byte rejected at API boundary with 422 before creating workspace
    resetRuntimeState();
    const cookie = await loginCookie('approver_a');
    const conv = await createConv(cookie, {
      title: 'P2-2 NUL rejection',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });
    const nulRes = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_p2_2_nul',
        },
        body: { content: '包含非法空字节\u0000内容' },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(nulRes.status).toBe(422);

    // P2-5: Stdout byte cap enforced on real child process
    if (process.platform === 'darwin') {
      const workDir = createIsolatedByosWorkspace('codex');
      try {
        const { env } = scrubByosEnvironment(
          { ...process.env, HOME: workDir },
          workDir,
        );
        await expect(
          executeRealByosCliTransport({
            client: 'codex',
            binaryPath: process.execPath,
            binaryIdentity: makeVerifiedBinaryIdentityForTest(process.execPath),
            args: ['-e', 'process.stdout.write("A".repeat(4096));'],
            cwd: workDir,
            env,
            prompt: '',
            timeoutMs: 5_000,
            maxStdoutBytes: 512,
            allowOfficialCliRuntime: true,
            hostRealHomeDir: workDir,
            checkRevocationSync: () => ({ revoked: false }),
          }),
        ).rejects.toBeInstanceOf(ByosOutputLimitError);
      } finally {
        cleanupIsolatedByosWorkspace(workDir);
      }
    }
  });

  // =========================================================================
  // R2 P0-1: Real Out-of-Loop control-worker Raw-Slot Opportunity Revocation (Not Masked by Tenant Wildcard!)
  // =========================================================================
  it('R2 P0-1: real startControlPlane worker catches opportunity epoch 1 even after tenant wildcard epoch reached 2', async () => {
    const runtime = resetRuntimeState();
    const ctrl = await ensureControlPlaneStarted({
      heartbeatIntervalMs: 50,
      defaultMaxHeartbeatAgeMs: 1500,
    });

    const postRevoke = async (opportunityId: string | null) => {
      const resp = await sendControlRevokeRequest(
        {
          host: ctrl.host,
          port: ctrl.port,
          controlAuthToken: ctrl.controlAuthToken,
        },
        {
          commandId: `cmd_${crypto.randomBytes(6).toString('hex')}`,
          tenantId: 'tenant_synth_001',
          opportunityId,
          partitionKey: `tenant_synth_001:${opportunityId ?? '*'}`,
          actorId: 'approver_a',
          reason: 'user_stop_or_plan_only',
          tightenOnly: true,
          requestedAt: new Date().toISOString(),
        },
      );
      expect(resp.ok).toBe(true);
      return resp;
    };

    try {
      // Step 1: Advance tenant wildcard epoch twice -> tenant:* reaches epoch 2 (while opp_alpha_001 is still 0!)
      await postRevoke(null);
      const wildcardRevoke2 = await postRevoke(null);
      expect(wildcardRevoke2.newControlEpoch).toBeGreaterThanOrEqual(2);

      // Step 2: Re-authenticate and open conversation on opp_alpha_001
      const cookie = await loginCookie('approver_a');
      const conv = await createConv(cookie, {
        title: 'R2 P0-1 Real Worker Raw Slot',
        opportunityId: 'opp_alpha_001',
        executionMode: 'byos_internal_self_use',
        byosClient: 'codex',
      });

      let releaseChunk: (() => void) | null = null;
      runtime.conversations.configureExecution({
        byos: {
          allowLocalCli: true,
          allowOfficialCliRuntime: true,
          transport: async (req) => {
            req.onStdoutChunk?.(
              '{"type":"item.completed","item":{"type":"agent_message","text":"初段"}}\n',
            );
            await new Promise<void>((resolve) => {
              releaseChunk = resolve;
            });
            // Late stdout after first opportunity revoke (epoch 1 < wildcard 2!)
            req.onStdoutChunk?.(
              '{"type":"item.completed","item":{"type":"agent_message","text":"掩盖漏洞泄漏"}}\n',
            );
            req.onStdoutChunk?.('{"type":"turn.completed"}\n');
            return {
              exitCode: 0,
              stdout: '',
              stderr: '',
              durationMs: 50,
              sandboxed: true,
              sandboxMechanism: 'darwin_seatbelt',
              sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
              sandboxProfileDigest: 'a'.repeat(64),
            };
          },
        },
      });

      const ssePromise = postMessages(
        makeReq(`/api/v1/conversations/${conv.conversationId}/messages?stream=1`, {
          method: 'POST',
          cookie,
          headers: {
            Accept: 'text/event-stream',
            'if-match': '"v1"',
            'idempotency-key': 'idem-raw-1',
          },
          body: { content: '核查原始槽撤权' },
        }),
        { params: Promise.resolve({ id: conv.conversationId }) },
      );

      while (!releaseChunk) await new Promise((r) => setTimeout(r, 10));

      // Step 3: Issue FIRST opportunity-scoped revoke (epoch 0 -> 1, strictly LESS than tenant wildcard 2!)
      const oppRevoke = await postRevoke('opp_alpha_001');
      expect(oppRevoke.newControlEpoch).toBe(1);
      (releaseChunk as () => void)();

      const res = await ssePromise;
      const body = await res.text();
      expect(body).toContain('event: error');
      expect(body).toContain('CONTROL_EPOCH_STALE');
      expect(body).toContain('"clearClientCache":true');
      expect(body).not.toContain('event: done');
      expect(body).not.toContain('掩盖漏洞泄漏');
      expect(
        runtime.conversations.getConversation('tenant_synth_001', 'approver_a', conv.conversationId)
          ?.messages.length,
      ).toBe(0);
    } finally {
      await stopRuntimeControlPlane();
    }
  });

  // =========================================================================
  // R2 P0-2: Segmented ReadableStream Request Body Race Returns 412 with 0 Transport Calls
  // =========================================================================
  it('R2 P0-2: rejects stale If-Match v1 with 412 and 0 transport calls when preselect_mode upgrades v1->v2 during segmented body read', async () => {
    const runtime = resetRuntimeState();
    let transportCalls = 0;
    runtime.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async () => {
          transportCalls += 1;
          return {
            exitCode: 0,
            stdout: '{"event":"result","result":{"status":"SUCCESS","response":"不应运行"}}\n',
            stderr: '',
            durationMs: 10,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'a'.repeat(64),
          };
        },
      },
    });

    const cookie = await loginCookie('approver_a');
    const conv = await createConv(cookie, {
      title: 'R2 P0-2 Segmented Body Race',
      opportunityId: 'opp_alpha_001',
      executionMode: 'n1x_vllm',
    });

    let pushSecondChunk!: () => void;
    const encoder = new TextEncoder();
    const segmentedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"content":"旧版'));
        pushSecondChunk = () => {
          controller.enqueue(encoder.encode(' N1X 正文"}'));
          controller.close();
        };
      },
    });

    const staleReq = new Request(
      `http://127.0.0.1:3000/api/v1/conversations/${conv.conversationId}/messages`,
      {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          'if-match': '"v1"',
          'idempotency-key': 'idem-stale-1',
        },
        body: segmentedBody,
        // @ts-expect-error duplex required by Node undici Request for ReadableStream body
        duplex: 'half',
      },
    );

    const stalePromise = postMessages(staleReq, {
      params: Promise.resolve({ id: conv.conversationId }),
    });

    // While staleReq is suspended inside await request.json(), upgrade thread v1 -> v2 (n1x -> codex)!
    const switchRes = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem_r2_p0_2_upgrade',
        },
        body: {
          action: 'preselect_mode',
          executionMode: 'byos_internal_self_use',
          byosClient: 'codex',
          reauthConfirmed: true,
        },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(switchRes.status).toBe(200);

    // Release second body chunk -> MUST hit post-JSON atomic check and return 412 with 0 transport calls!
    pushSecondChunk();
    const staleRes = await stalePromise;
    expect(staleRes.status).toBe(412);
    expect(transportCalls).toBe(0);
  });

  // =========================================================================
  // R2 P0-4: Access Loss Blocks Conversation List, Reopen, Switch-Model, Mid-Read Replay, Zero-Call & Mid-Reopen Logout
  // =========================================================================
  it('R2 P0-4: filters GET /conversations, blocks reopen/switch-model/mid-read replay/zero-call with 404 after access loss, and aborts mid-reopen session logout', async () => {
    const runtime = resetRuntimeState();
    let releaseReopen: (() => void) | null = null;
    let holdNextTurn = false;
    runtime.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async (req) => {
          if (holdNextTurn) {
            holdNextTurn = false;
            await new Promise<void>((resolve) => {
              releaseReopen = resolve;
            });
          }
          req.onStdoutChunk?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n{"type":"turn.completed"}\n',
          );
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 25,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'a'.repeat(64),
          };
        },
      },
    });

    const cookie = await loginCookie('approver_a');
    const conv = await createConv(cookie, {
      title: 'R2 P0-4 Full Gate',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });

    // Complete Turn 1 so idempotency cache & targetTurnId exist
    const t1 = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem_r2_p0_4_t1' },
        body: { content: '首轮' },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(t1.status).toBe(201);
    const t1Thread = runtime.conversations.getConversation(
      'tenant_synth_001',
      'approver_a',
      conv.conversationId,
    )!;
    const targetTurnId =
      t1Thread.messages[1]?.receipt?.turnId ??
      `turn_msg_${t1Thread.messages[0]!.messageId}`;

    // Mid-reopen session logout MUST abort reopen and commit 0 new messages!
    holdNextTurn = true;
    const cookieLogout = await loginCookie('approver_a');
    let reopenSettledRes: Response | null = null;
    const reopenLogoutPromise = postReopen(
      makeReq(`/api/v1/conversations/${conv.conversationId}/reopen`, {
        method: 'POST',
        cookie: cookieLogout,
        headers: {
          'if-match': `"v${t1Thread.version}"`,
          'idempotency-key': 'idem_r2_p0_4_reopen_logout',
          'x-operation-id': 'op_r2_p0_4_reopen_logout',
        },
        body: {
          mode: 'rerun_turn_with_model',
          reason: 'reopen-logout 中途注销回归测试',
          targetTurnId,
          targetModelId: t1Thread.selectedModelId,
          targetExecutionMode: 'byos_internal_self_use',
          targetByosClient: 'codex',
          reauthConfirmed: true,
        },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    ).then((r) => {
      reopenSettledRes = r;
      return r;
    });
    while (!releaseReopen && !reopenSettledRes) {
      await new Promise((r) => setTimeout(r, 10));
    }
    if (!releaseReopen && reopenSettledRes) {
      const earlyBody = await (reopenSettledRes as Response).text();
      throw new Error(
        `reopen settled early (${(reopenSettledRes as Response).status}): ${earlyBody}`,
      );
    }
    const policyEpoch = runtime.getTenantPolicyEpoch('tenant_synth_001');
    const delRes = await deleteSession(
      makeReq('/api/v1/session', {
        method: 'DELETE',
        cookie: cookieLogout,
        headers: {
          'if-match': `"v${policyEpoch}"`,
          'idempotency-key': 'idem_r2_p0_4_del_sess',
        },
      }),
    );
    expect(delRes.status).toBe(200);
    (releaseReopen as unknown as () => void)();
    const reopenLogoutRes = await reopenLogoutPromise;
    expect(reopenLogoutRes.status).toBe(409);

    // Now start segmented replay request, revoke project access mid-read, and verify 404!
    let finishReplayBody!: () => void;
    const enc = new TextEncoder();
    const replayStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(enc.encode('{"content":"'));
        finishReplayBody = () => {
          ctrl.enqueue(enc.encode('首轮"}'));
          ctrl.close();
        };
      },
    });
    const midReadReplayPromise = postMessages(
      new Request(
        `http://127.0.0.1:3000/api/v1/conversations/${conv.conversationId}/messages`,
        {
          method: 'POST',
          headers: {
            cookie,
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': 'idem_r2_p0_4_t1',
          },
          body: replayStream,
          // @ts-expect-error duplex required by Node undici Request
          duplex: 'half',
        },
      ),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );

    // Revoke project access for approver_a while replay body is in flight
    const actor = runtime.actors.get('approver_a')!;
    runtime.actors.set('approver_a', { ...actor, allowedProjectIds: [] });
    finishReplayBody();

    expect((await midReadReplayPromise).status).toBe(404);

    // GET /api/v1/conversations MUST filter out inaccessible thread & recompute count!
    const listRes = await getConversations(
      makeReq('/api/v1/conversations', { cookie }),
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      data: { conversations: unknown[]; count: number };
    };
    expect(listJson.data.conversations).toHaveLength(0);
    expect(listJson.data.count).toBe(0);

    // reopen, switch-model, and zero-call preselect_mode MUST ALL return 404!
    const reopen404 = await postReopen(
      makeReq(`/api/v1/conversations/${conv.conversationId}/reopen`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v2"',
          'idempotency-key': 'idem_r2_p0_4_ro404',
          'x-operation-id': 'op_r2_p0_4_ro404',
        },
        body: {
          mode: 'reopen_thread',
          reason: '失权重开拦截测试',
        },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(reopen404.status).toBe(404);

    const switch404 = await postSwitchModel(
      makeReq(`/api/v1/conversations/${conv.conversationId}/switch-model`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v2"',
          'idempotency-key': 'idem_r2_p0_4_sw404',
          'x-operation-id': 'op_r2_p0_4_sw404',
        },
        body: { targetModelId: 'enterprise-gpt-4.1', reauthConfirmed: true },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(switch404.status).toBe(404);

    const zeroCall404 = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v3"', 'idempotency-key': 'idem_r2_p0_4_zc404' },
        body: { action: 'preselect_mode', executionMode: 'byok', reauthConfirmed: true },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(zeroCall404.status).toBe(404);
  });

  // =========================================================================
  // R2 + R3 Zero-Relaxation (e2022): Strict Profile, AGY_STRICT_SANDBOX_DISABLED, Unified Admission (/usr/bin/true), Redacted Status & Parent Dir Trust
  // =========================================================================
  it('R2/R3 Zero-Relaxation: agy fails closed pre-SSE (0 spawn), /usr/bin/true fails pre-SSE, group-writable dir rejected, status redacts paths, and start-serving pins flags', async () => {
    // Profile checks: ZERO bind, ZERO inbound, ZERO keychain, ZERO /usr/bin/security, ZERO /bin/sh
    const strictCodexProfile = generateDarwinOfficialCliByosSeatbeltProfile({
      client: 'codex',
      isolatedWorkDir: '/tmp/opcorbit-r3-codex-strict',
      homeDir: '/tmp/synth-home',
      allowedProxyPort: 54321,
      cliBinaryPath: '/usr/local/bin/codex',
    });
    expect(strictCodexProfile).toContain('(deny network-bind)');
    expect(strictCodexProfile).toContain('(deny network-inbound)');
    expect(strictCodexProfile).not.toContain('login.keychain-db');
    expect(strictCodexProfile).not.toContain('/usr/bin/security');
    expect(strictCodexProfile).not.toContain('/bin/sh');

    // Zero-Relaxation Mandate: agy fails closed BEFORE SSE upgrade with AGY_STRICT_SANDBOX_DISABLED!
    process.env.OPCORBIT_BYOS_LOCAL_CLI = '1';
    process.env.OPCORBIT_PUBLIC_BIND_HOST = '127.0.0.1';
    resetRuntimeState();
    const cookie = await loginCookie('approver_a');
    const convAgy = await createConv(cookie, {
      title: 'R3 Agy Strictly Disabled',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'agy',
    });
    const agyDisabledRes = await postMessages(
      makeReq(`/api/v1/conversations/${convAgy.conversationId}/messages?stream=1`, {
        method: 'POST',
        cookie,
        headers: {
          Accept: 'text/event-stream',
          'if-match': '"v1"',
          'idempotency-key': 'idem-zero-agy-1',
        },
        body: { content: '测试零放开禁行 agy' },
      }),
      { params: Promise.resolve({ id: convAgy.conversationId }) },
    );
    expect(agyDisabledRes.status).toBe(503);
    expect(agyDisabledRes.headers.get('content-type')).toContain('application/json');
    expect(await agyDisabledRes.text()).toContain('AGY_STRICT_SANDBOX_DISABLED');

    // Unified admission: /usr/bin/true with pinned SHA-256 STILL fails BEFORE SSE upgrade!
    const trueSha256 = crypto
      .createHash('sha256')
      .update(fs.readFileSync('/usr/bin/true'))
      .digest('hex');
    process.env.OPCORBIT_BYOS_CODEX_BIN = '/usr/bin/true';
    process.env.OPCORBIT_BYOS_CODEX_SHA256 = trueSha256;
    resetRuntimeState();
    const cookieTrue = await loginCookie('approver_a');
    const convTrue = await createConv(cookieTrue, {
      title: 'R2 Fake Binary Pre-SSE Reject',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });
    const trueRes = await postMessages(
      makeReq(`/api/v1/conversations/${convTrue.conversationId}/messages?stream=1`, {
        method: 'POST',
        cookie: cookieTrue,
        headers: {
          Accept: 'text/event-stream',
          'if-match': '"v1"',
          'idempotency-key': 'idem_r2_true_bin',
        },
        body: { content: '假二进制拦截测试' },
      }),
      { params: Promise.resolve({ id: convTrue.conversationId }) },
    );
    expect(trueRes.status).toBe(503);
    expect(trueRes.headers.get('content-type')).toContain('application/json');

    // Public /api/v1/byos/status redacts absolute host binaryPath/resolvedRealPath
    const statusRes = await getByosStatus(
      makeReq('/api/v1/byos/status', { cookie: cookieTrue }),
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      data: {
        loopbackBindProven: boolean;
        lowPrivUserActive: boolean;
        clients: {
          agy: { ready: boolean; probeSkipped: boolean; errorCode: string | null };
          codex: { binaryPath: string | null; resolvedRealPath: string | null; binaryResolved: boolean };
        };
      };
    };
    expect(statusJson.data.loopbackBindProven).toBe(true);
    expect(statusJson.data.lowPrivUserActive).toBe(false);
    expect(statusJson.data.clients.agy.ready).toBe(false);
    expect(statusJson.data.clients.agy.probeSkipped).toBe(true);
    expect(statusJson.data.clients.agy.errorCode).toBe('AGY_STRICT_SANDBOX_DISABLED');
    expect(statusJson.data.clients.codex.binaryPath).toBeNull();
    expect(statusJson.data.clients.codex.resolvedRealPath).toBeNull();
    expect(statusJson.data.clients.codex.binaryResolved).toBe(true);

    // P1-3: Non-root group-writable parent directory rejected by resolveOfficialCliBinary
    const gwParent = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-gw-'));
    try {
      fs.chmodSync(gwParent, 0o775);
      const fakeBin = path.join(gwParent, 'codex');
      fs.writeFileSync(fakeBin, '#!/bin/sh\necho codex-cli 0.180.0\n', { mode: 0o755 });
      const gwCheck = resolveOfficialCliBinary('codex', {
        OPCORBIT_BYOS_CODEX_BIN: fakeBin,
      });
      expect(gwCheck.installed).toBe(false);
      expect(gwCheck.trustErrorCode).toBe(
        'UNTRUSTED_BINARY_OWNERSHIP_OR_PERMISSIONS',
      );
    } finally {
      fs.rmSync(gwParent, { recursive: true, force: true });
    }

    // P1-5 + D02: start-serving.mjs pins OPCORBIT_BYOS_LOCAL_CLI and OPCORBIT_PUBLIC_BIND_HOST explicitly (and deletes OPCORBIT_BYOS_AGY_LOCAL_COMPAT!)
    const startServingSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'scripts/start-serving.mjs'),
      'utf8',
    );
    expect(startServingSrc).not.toContain('delete childEnv.OPCORBIT_BYOS_LOCAL_CLI');
    expect(startServingSrc).toContain("OPCORBIT_BYOS_LOCAL_CLI: byosLocalCli ? '1' : '0'");
    expect(startServingSrc).toContain('OPCORBIT_PUBLIC_BIND_HOST: publicHost');
    expect(startServingSrc).toContain('delete childEnv.OPCORBIT_BYOS_AGY_LOCAL_COMPAT');
  });

  // =========================================================================
  // R2 P1-7 + P1-8 + P1-9 + P1-10 + P1-11 + P1-17 + P1-20 + P2-7: Comprehensive Hardening Regressions
  // =========================================================================
  it('R2 P1-7/P1-9/P1-10/P1-11/P2-7: retains timeout idempotency record (409), validates replay If-Match version, propagates BYOK/N1X AbortSignal, blocks commit on audit DB error, rejects contradictory terminals, and derives projectId for opp_beta_002', async () => {
    const runtime = resetRuntimeState();
    let timeoutCalls = 0;
    runtime.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async () => {
          timeoutCalls += 1;
          throw new ByosTimeoutError('cli timed out', { durationMs: 5000 });
        },
      },
      byok: {
        endpointUrl: 'https://byok.internal.test/v1/chat/completions',
        apiKey: 'test-byok-key',
        transport: async (req) => {
          await new Promise<void>((resolve, reject) => {
            if (req.abortSignal?.aborted) {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
              return;
            }
            req.abortSignal?.addEventListener(
              'abort',
              () => {
                const e = new Error('aborted');
                e.name = 'AbortError';
                reject(e);
              },
              { once: true },
            );
            setTimeout(() => resolve(), 5000);
          });
          return new TextEncoder().encode(
            JSON.stringify({ choices: [{ message: { content: 'should-not-commit' } }] }),
          );
        },
      },
    });

    const cookie = await loginCookie('approver_a');
    const ownerCookie = await loginCookie('single_sme_owner');

    // P2-7: approver_a lacks proj_synth_pilot_b (404 fail-closed); single_sme_owner omitting projectId derives proj_synth_pilot_b!
    const unauthBetaRes = await postConversations(
      makeReq('/api/v1/conversations', {
        method: 'POST',
        cookie,
        headers: { 'idempotency-key': 'idem_p2_7_unauth_beta' },
        body: {
          title: 'Unauth Beta',
          opportunityId: 'opp_beta_002',
          executionMode: 'byos_internal_self_use',
          byosClient: 'agy',
        },
      }),
    );
    expect(unauthBetaRes.status).toBe(404);

    const convBeta = await createConv(ownerCookie, {
      title: 'R2 P2-7 Beta Derived Project',
      opportunityId: 'opp_beta_002',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });
    const betaThread = runtime.conversations.getConversation(
      'tenant_synth_001',
      'single_sme_owner',
      convBeta.conversationId,
    );
    expect(betaThread?.projectId).toBe('proj_synth_pilot_b');

    // P1-7 + P1-10: Timeout retains durable idempotency record -> retry with SAME key returns 409 (model called ONCE) + JSON timeout includes runId & auditEventId!
    const tOut1 = await postMessages(
      makeReq(`/api/v1/conversations/${convBeta.conversationId}/messages`, {
        method: 'POST',
        cookie: ownerCookie,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem_r2_timeout_once' },
        body: { content: '触发超时保留幂等键' },
      }),
      { params: Promise.resolve({ id: convBeta.conversationId }) },
    );
    expect(tOut1.status).toBe(503);
    expect(tOut1.headers.get('x-opcorbit-run-id')).toBeTruthy();
    expect(tOut1.headers.get('x-opcorbit-audit-event-id')).toBeTruthy();
    const tOut1Text = await tOut1.text();
    expect(tOut1Text).toContain('runId=');
    expect(tOut1Text).toContain('auditEventId=');

    const tOut2 = await postMessages(
      makeReq(`/api/v1/conversations/${convBeta.conversationId}/messages`, {
        method: 'POST',
        cookie: ownerCookie,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem_r2_timeout_once' },
        body: { content: '触发超时保留幂等键' },
      }),
      { params: Promise.resolve({ id: convBeta.conversationId }) },
    );
    expect(tOut2.status).toBe(409);
    expect(timeoutCalls).toBe(1);

    // P1-9: Formal BYOK AbortSignal cancellation aborts cleanly and commits 0 messages
    const convByok = await createConv(cookie, {
      title: 'R2 P1-9 BYOK Abort',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byok',
    });
    const byokAbort = new AbortController();
    const byokPromise = postMessages(
      makeReq(`/api/v1/conversations/${convByok.conversationId}/messages`, {
        method: 'POST',
        cookie,
        signal: byokAbort.signal,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-abort-1' },
        body: { content: 'BYOK 取消测试' },
      }),
      { params: Promise.resolve({ id: convByok.conversationId }) },
    );
    await new Promise((r) => setTimeout(r, 30));
    byokAbort.abort();
    const byokRes = await byokPromise;
    expect(byokRes.status).toBe(409);
    expect(
      runtime.conversations.getConversation('tenant_synth_001', 'approver_a', convByok.conversationId)
        ?.messages.length,
    ).toBe(0);

    // P1-10: Failing persistent DB audit pool MUST block 201 commit (503 AUDIT_PERSISTENCE_FAILED, 0 messages)!
    runtime.conversations.configureExecution({
      onAuditEvent: async (ev) => {
        if (ev.action === 'turn_executed') {
          throw new Error('simulated PG audit_events disk full');
        }
      },
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async (req) => {
          req.onStdoutChunk?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"不应静默吞掉审计失败"}}\n{"type":"turn.completed"}\n',
          );
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 20,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'a'.repeat(64),
          };
        },
      },
    });
    const convAuditFail = await createConv(cookie, {
      title: 'R2 P1-10 Audit Fail Closed',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });
    const auditFailRes = await postMessages(
      makeReq(`/api/v1/conversations/${convAuditFail.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem_r2_audit_fail' },
        body: { content: '审计落库失败拦截' },
      }),
      { params: Promise.resolve({ id: convAuditFail.conversationId }) },
    );
    expect(auditFailRes.status).toBe(503);
    // D06: Failed audit persistence MUST NOT emit an unpersisted audit event ID header!
    expect(auditFailRes.headers.get('x-opcorbit-audit-event-id')).toBeNull();
    expect(
      runtime.conversations.getConversation(
        'tenant_synth_001',
        'approver_a',
        convAuditFail.conversationId,
      )?.messages.length,
    ).toBe(0);

    // P1-11: Contradictory ERROR -> SUCCESS terminal frames MUST lock as error!
    const contraParser = createCliOutputStreamParser('codex');
    contraParser.push(
      '{"type":"turn.failed","error":{"message":"bad"}}\n{"type":"turn.completed"}\n',
    );
    const contraOut = contraParser.finish();
    expect(contraOut.resultStatus).toBe('error');
    expect(contraOut.text).toBe('');

    // P1-11: Standalone Codex adapter rejects structured ERROR on exit 0 with ZERO raw stdout/stderr leak!
    const errCodexAdapter = new CodexDelegationAdapter({
      transport: async () => ({
        exitCode: 0,
        stdout: '{"type":"turn.failed","error":{"message":"LEAK_RAW_STDOUT_991"}}\n',
        stderr: 'LEAK_RAW_STDERR_SECRET_992',
        durationMs: 12,
        sandboxed: true,
        sandboxMechanism: 'darwin_seatbelt',
      }),
    });
    let adapterErrMsg = '';
    try {
      await errCodexAdapter.run({
        runId: 'run_r2_p1_11_err',
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        deploymentProfile: 'byos_internal_self_use',
        executionMode: 'byos_internal_self_use',
        prompt: 'test',
      });
    } catch (e) {
      adapterErrMsg = e instanceof Error ? e.message : String(e);
    }
    expect(adapterErrMsg).toBeTruthy();
    expect(adapterErrMsg).not.toContain('LEAK_RAW_STDOUT_991');
    expect(adapterErrMsg).not.toContain('LEAK_RAW_STDERR_SECRET_992');

    // P1-7: Replay with malformed or wrong If-Match returns 412!
    runtime.conversations.configureExecution({ onAuditEvent: undefined });
    const convReplay = await createConv(cookie, {
      title: 'R2 P1-7 Replay Version',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
    });
    const okTurn = await postMessages(
      makeReq(`/api/v1/conversations/${convReplay.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem_r2_p1_7_ver' },
        body: { content: '首轮' },
      }),
      { params: Promise.resolve({ id: convReplay.conversationId }) },
    );
    expect(okTurn.status).toBe(201);
    const badIfMatchReplay = await postMessages(
      makeReq(`/api/v1/conversations/${convReplay.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: { 'if-match': 'malformed', 'idempotency-key': 'idem_r2_p1_7_ver' },
        body: { content: '首轮' },
      }),
      { params: Promise.resolve({ id: convReplay.conversationId }) },
    );
    expect(badIfMatchReplay.status).toBe(412);
    const wrongVerReplay = await postMessages(
      makeReq(`/api/v1/conversations/${convReplay.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v99"', 'idempotency-key': 'idem_r2_p1_7_ver' },
        body: { content: '首轮' },
      }),
      { params: Promise.resolve({ id: convReplay.conversationId }) },
    );
    expect(wrongVerReplay.status).toBe(412);
  });

  // =========================================================================
  // R2 P1-8 (normal exit grandchild) + P1-17 (line limit catch + true pause/resume) + P1-20 (proxy revoke destroys established tunnel & refuses reconnect)
  // =========================================================================
  it('R2 P1-8/P1-17/P1-20: cleans surviving grandchild after normal exit, catches stdout line-limit with 0 uncaughtException, pauses single-chunk parser immediately, and irreversibly closes proxy on revoke', async () => {
    // P1-17: Per-event single-chunk pause/resume
    const delivered: string[] = [];
    let allowMore = false;
    const bpParser = createCliOutputStreamParser('agy', (delta) => {
      delivered.push(delta);
      return allowMore;
    });
    const multiEvents = Array.from({ length: 10 }, (_, idx) =>
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'agent_response', text_delta: `d${idx}` },
      }),
    ).join('\n') + '\n';
    const okPush = bpParser.push(multiEvents);
    expect(okPush).toBe(false);
    expect(delivered).toEqual(['d0']);
    expect(bpParser.hasPending()).toBe(true);
    allowMore = true;
    expect(bpParser.resumePending()).toBe(true);
    expect(delivered).toHaveLength(10);
    expect(bpParser.hasPending()).toBe(false);

    // P1-20: Established active tunnel destroyed on revoke() AND subsequent reconnect rejected!
    const upstreamTarget = net.createServer((sock) => {
      sock.on('data', (chunk) => sock.write(chunk));
    });
    await new Promise<void>((resolve) =>
      upstreamTarget.listen(0, '127.0.0.1', () => resolve()),
    );
    const upstreamPort = (upstreamTarget.address() as net.AddressInfo).port;
    const proxy = await startControlledByosEgressProxy({
      client: 'agy',
      // Use a controlled loopback upstream proxy that echoes CONNECT 200 to our target
      upstreamProxyUrl: `http://127.0.0.1:${upstreamPort}`,
    });
    // Start a tiny local HTTP CONNECT mock server as upstreamProxy to establish a real active tunnel!
    await proxy.close();
    await new Promise<void>((resolve) => upstreamTarget.close(() => resolve()));

    const mockUpstreamProxy = net.createServer((sock) => {
      sock.once('data', () => {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      });
    });
    await new Promise<void>((resolve) =>
      mockUpstreamProxy.listen(0, '127.0.0.1', () => resolve()),
    );
    const mockUpstreamPort = (mockUpstreamProxy.address() as net.AddressInfo).port;

    const revocableProxy = await startControlledByosEgressProxy({
      client: 'codex',
      upstreamProxyUrl: `http://127.0.0.1:${mockUpstreamPort}`,
      lookupFn: async () => [{ address: '104.18.32.47', family: 4 }],
    });
    try {
      const tunnelSock = net.connect(revocableProxy.port, '127.0.0.1');
      await new Promise<void>((resolve, reject) => {
        tunnelSock.once('connect', () => {
          tunnelSock.write(
            'CONNECT api.openai.com:443 HTTP/1.1\r\nHost: api.openai.com:443\r\n\r\n',
          );
        });
        tunnelSock.once('data', (buf) => {
          if (buf.toString('utf8').includes('200 Connection Established')) resolve();
          else reject(new Error('unexpected handshake'));
        });
        tunnelSock.once('error', reject);
      });
      expect(revocableProxy.getStats().activeSockets).toBeGreaterThanOrEqual(1);

      const tunnelClosed = new Promise<void>((resolve) =>
        tunnelSock.once('close', () => resolve()),
      );
      revocableProxy.revoke();
      await tunnelClosed;
      expect(revocableProxy.getStats().closed).toBe(true);
      expect(revocableProxy.getStats().activeSockets).toBe(0);

      // Reconnect AFTER revoke MUST fail/refuse immediately!
      const reconnectOutcome = await new Promise<'REFUSED' | 'CLOSED'>((resolve) => {
        const s = net.connect(revocableProxy.port, '127.0.0.1');
        s.once('error', () => resolve('REFUSED'));
        s.once('close', () => resolve('CLOSED'));
      });
      expect(['REFUSED', 'CLOSED']).toContain(reconnectOutcome);
    } finally {
      await revocableProxy.close();
      await new Promise<void>((resolve) => mockUpstreamProxy.close(() => resolve()));
    }

    // P1-8 (normal-exit child leaving surviving grandchild) & P1-17 (line limit caught inside stdout listener with 0 uncaughtException)
    if (process.platform === 'darwin') {
      const workDir1 = createIsolatedByosWorkspace('codex');
      const gcPidFile = path.join(workDir1, 'normal-exit-gc.pid');
      try {
        const { env } = scrubByosEnvironment(
          { ...process.env, HOME: workDir1 },
          workDir1,
        );
        const normalExitScript = `
          const { spawn } = require('node:child_process');
          const fs = require('node:fs');
          const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
          fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), 'utf8');
          process.stdout.write('done-fast');
          process.exit(0);
        `;
        const normalRes = await executeRealByosCliTransport({
          client: 'codex',
          binaryPath: process.execPath,
          binaryIdentity: makeVerifiedBinaryIdentityForTest(process.execPath),
          args: ['-e', normalExitScript],
          cwd: workDir1,
          env,
          prompt: '',
          timeoutMs: 8_000,
          allowOfficialCliRuntime: true,
          hostRealHomeDir: workDir1,
          checkRevocationSync: () => ({ revoked: false }),
        });
        expect(normalRes.exitCode).toBe(0);
        expect(fs.existsSync(gcPidFile)).toBe(true);
        const pid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
        expect(Number.isInteger(pid) && pid > 1).toBe(true);
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      } finally {
        cleanupIsolatedByosWorkspace(workDir1);
      }

      // P1-17: Throwing inside onStdoutChunk (line limit exceeded) MUST be caught -> 0 uncaughtException!
      let uncaughtCount = 0;
      const onUncaught = () => {
        uncaughtCount += 1;
      };
      process.on('uncaughtException', onUncaught);
      const workDir2 = createIsolatedByosWorkspace('codex');
      try {
        const { env } = scrubByosEnvironment(
          { ...process.env, HOME: workDir2 },
          workDir2,
        );
        const lineParser = createCliOutputStreamParser('codex', undefined, {
          maxLineBytes: 512,
        });
        await expect(
          executeRealByosCliTransport({
            client: 'codex',
            binaryPath: process.execPath,
            binaryIdentity: makeVerifiedBinaryIdentityForTest(process.execPath),
            args: ['-e', 'process.stdout.write("X".repeat(2048));'],
            cwd: workDir2,
            env,
            prompt: '',
            timeoutMs: 8_000,
            allowOfficialCliRuntime: true,
            hostRealHomeDir: workDir2,
            checkRevocationSync: () => ({ revoked: false }),
            onStdoutChunk: (chunk) => lineParser.push(chunk),
          }),
        ).rejects.toBeInstanceOf(ByosOutputLimitError);
        expect(uncaughtCount).toBe(0);
      } finally {
        process.off('uncaughtException', onUncaught);
        cleanupIsolatedByosWorkspace(workDir2);
      }
    }
  });

  // =========================================================================
  // R3 P0-A: Mid-Audit-Wait Revocation, Access Loss & Cancellation (0 Committed Messages, 0 Orphan Threads)
  // =========================================================================
  it('R3 P0-A: blocks commit & leaks 0 messages/threads when revocation, access loss, or abort occurs during paused async audit persistence (BYOS/BYOK/N1X/preselect/create)', async () => {
    const runtime = resetRuntimeState();
    const ctrl = await ensureControlPlaneStarted({
      heartbeatIntervalMs: 50,
      defaultMaxHeartbeatAgeMs: 2000,
    });

    try {
      const cookie = await loginCookie('approver_a');

      // 1. Pause audit during POST /conversations (create) -> revoke project access mid-audit -> 404 + 0 orphan threads!
      let releaseCreateAudit: (() => void) | null = null;
      runtime.conversations.configureExecution({
        onAuditEvent: async (ev) => {
          if (ev.action === 'mode_preselected' && !releaseCreateAudit) {
            await new Promise<void>((resolve) => {
              releaseCreateAudit = resolve;
            });
          }
        },
      });
      const createPromise = postConversations(
        makeReq('/api/v1/conversations', {
          method: 'POST',
          cookie,
          headers: { 'idempotency-key': 'idem-r3-p0a-create' },
          body: {
            opportunityId: 'opp_alpha_001',
            executionMode: 'byos_internal_self_use',
            byosClient: 'codex',
            title: 'R3 P0-A Create Audit Pause',
          },
        }),
      );
      while (!releaseCreateAudit) await new Promise((r) => setTimeout(r, 10));
      const actorOrig = runtime.actors.get('approver_a')!;
      runtime.actors.set('approver_a', { ...actorOrig, allowedProjectIds: [] });
      (releaseCreateAudit as () => void)();
      const createRes = await createPromise;
      expect(createRes.status).toBe(404);
      expect(
        runtime.conversations.listConversations('tenant_synth_001', 'approver_a'),
      ).toHaveLength(0);

      // Restore actor access and create conversation cleanly
      runtime.actors.set('approver_a', actorOrig);
      runtime.conversations.configureExecution({ onAuditEvent: undefined });
      const conv = await createConv(cookie, {
        opportunityId: 'opp_alpha_001',
        executionMode: 'byos_internal_self_use',
        byosClient: 'codex',
        title: 'R3 P0-A Turn Audit Pause',
      });

      // 2. Pause audit on conversation.turn_executed -> revoke via REAL control-worker -> 409 + 0 messages committed!
      let releaseExecAudit: (() => void) | null = null;
      runtime.conversations.configureExecution({
        onAuditEvent: async (ev) => {
          if (ev.action === 'turn_executed') {
            await new Promise<void>((resolve) => {
              releaseExecAudit = resolve;
            });
          }
        },
        byos: {
          allowLocalCli: true,
          allowOfficialCliRuntime: true,
          transport: async (req) => {
            req.onStdoutChunk?.(
              '{"type":"item.completed","item":{"type":"agent_message","text":"绝不可提交正文"}}\n{"type":"turn.completed"}\n',
            );
            return {
              exitCode: 0,
              stdout: '',
              stderr: '',
              durationMs: 25,
              sandboxed: true,
              sandboxMechanism: 'darwin_seatbelt',
              sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
              sandboxProfileDigest: 'a'.repeat(64),
            };
          },
        },
      });

      const turnPromise = postMessages(
        makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
          method: 'POST',
          cookie,
          headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-test-1' },
          body: { content: '审记等待窗撤权测试' },
        }),
        { params: Promise.resolve({ id: conv.conversationId }) },
      );
      while (!releaseExecAudit) await new Promise((r) => setTimeout(r, 10));

      const revAck = await sendControlRevokeRequest(
        {
          host: ctrl.host,
          port: ctrl.port,
          controlAuthToken: ctrl.controlAuthToken,
        },
        {
          commandId: `cmd_r3_p0a_${crypto.randomBytes(4).toString('hex')}`,
          tenantId: 'tenant_synth_001',
          opportunityId: 'opp_alpha_001',
          partitionKey: 'tenant_synth_001:opp_alpha_001',
          actorId: 'approver_a',
          reason: 'user_stop_or_plan_only',
          tightenOnly: true,
          requestedAt: new Date().toISOString(),
        },
      );
      expect(revAck.ok).toBe(true);
      (releaseExecAudit as () => void)();

      const turnRes = await turnPromise;
      expect(turnRes.status).toBe(409);
      const turnBody = await turnRes.text();
      expect(turnBody).not.toContain('绝不可提交正文');
      const threadAfter = runtime.conversations.getConversation(
        'tenant_synth_001',
        'approver_a',
        conv.conversationId,
      )!;
      expect(threadAfter.messages).toHaveLength(0);
      expect(threadAfter.version).toBe(1);
    } finally {
      await stopRuntimeControlPlane();
    }
  });

  // =========================================================================
  // R3 P0-B: GET /switch-model Zero Side-Effect + Cross-Mode Reopen Without Reauth -> 409 (0 BYOS Calls) + Atomic Coordinator Rollback
  // =========================================================================
  it('R3 P0-B: GET /switch-model has 0 cache side-effects, cross-mode reopen without reauthConfirmed returns 409 (0 BYOS calls), and failed switch-model rolls back coordinator atomically', async () => {
    using sandboxFixture = process.platform === 'linux' ? fixtureSandboxCompletion() : undefined;
    const runtime = resetRuntimeState();
    let byosCalls = 0;
    const n1xJsonReply = new TextEncoder().encode(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'N1X 首轮查证结论',
              tool_calls: [
                {
                  id: 'call_n1x_p0b_1',
                  type: 'function',
                  function: {
                    name: 'opportunity_evidence_read',
                    arguments: JSON.stringify({ opportunityId: 'opp_alpha_001' }),
                  },
                },
              ],
            },
          },
        ],
      }),
    );

    let releaseByosTurn: (() => void) | null = null;
    runtime.conversations.configureExecution({
      n1xVllm: {
        endpointUrl: 'http://127.0.0.1:8000/v1/chat/completions',
        serverToolParserName: 'qwen3_hermes_tool_parser',
        responseFormat: 'json',
        transport: async () => n1xJsonReply,
      },
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: true,
        transport: async (req) => {
          byosCalls += 1;
          await new Promise<void>((resolve) => {
            releaseByosTurn = resolve;
          });
          req.onStdoutChunk?.(
            '{"type":"item.completed","item":{"type":"agent_message","text":"codex-ok"}}\n{"type":"turn.completed"}\n',
          );
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 20,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'a'.repeat(64),
          };
        },
      },
    });

    const cookie = await loginCookie('approver_a');
    const conv = await createConv(cookie, {
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      title: 'R3 P0-B Differential',
    });

    // Step 1: Read-only GET /switch-model MUST NOT leave stale BYOS cache poisoning future reauth checks!
    const getSw1 = await getSwitchModel(
      makeReq(`/api/v1/conversations/${conv.conversationId}/switch-model`, { cookie }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(getSw1.status).toBe(200);

    // Step 2: Cross-mode preselect WITHOUT reauthConfirmed BEFORE first call MUST STILL return 409!
    const noReauthPre = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-p0b-noreauth' },
        body: { action: 'preselect_mode', executionMode: 'n1x_vllm', reauthConfirmed: false },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(noReauthPre.status).toBe(409);

    // Step 3: Confirmed preselect to n1x_vllm (v1 -> v2) and send N1X turn (v2 -> v3)
    const okPre = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-test-2' },
        body: { action: 'preselect_mode', executionMode: 'n1x_vllm', reauthConfirmed: true },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(okPre.status).toBe(200);

    const n1xTurn = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v2"', 'idempotency-key': 'idem-test-3' },
        body: { content: 'N1X 首轮查证' },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(n1xTurn.status, await n1xTurn.clone().text()).toBe(201);
    const tThread = runtime.conversations.getConversation(
      'tenant_synth_001',
      'approver_a',
      conv.conversationId,
    )!;
    const targetTurnId = tThread.messages[1]!.receipt!.turnId;

    // Step 4: Reopen rerun_turn_with_model back to BYOS with reauthConfirmed: false -> MUST return 409 & 0 BYOS calls!
    const badReopen = await postReopen(
      makeReq(`/api/v1/conversations/${conv.conversationId}/reopen`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': `"v${tThread.version}"`,
          'idempotency-key': 'idem-p0b-reopen-deny',
          'x-operation-id': 'op-p0b-reopen-deny',
        },
        body: {
          mode: 'rerun_turn_with_model',
          reason: '未确认跨通道重答必须被拒',
          targetTurnId,
          targetExecutionMode: 'byos_internal_self_use',
          targetByosClient: 'codex',
          targetModelId: 'gpt-5.3-codex',
          reauthConfirmed: false,
        },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(badReopen.status).toBe(409);
    expect(byosCalls).toBe(0);

    // Step 5: Switch back to BYOS cleanly, hold BYOS turn in-flight, attempt POST /switch-model to N1X -> 409 + GET /switch-model STILL reports BYOS!
    const conv2 = await createConv(cookie, {
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      title: 'R3 P0-B Rollback Check',
    });
    const inFlightByos = postMessages(
      makeReq(`/api/v1/conversations/${conv2.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-p0b-inflight' },
        body: { content: 'BYOS 处理中' },
      }),
      { params: Promise.resolve({ id: conv2.conversationId }) },
    );
    while (!releaseByosTurn) await new Promise((r) => setTimeout(r, 10));

    const blockedSwitch = await postSwitchModel(
      makeReq(`/api/v1/conversations/${conv2.conversationId}/switch-model`, {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem-test-4',
          'x-operation-id': 'op-p0b-sw-fail',
        },
        body: {
          targetModelId: 'qwen3-32b-n1x-int4',
          executionMode: 'n1x_vllm',
          reauthConfirmed: true,
        },
      }),
      { params: Promise.resolve({ id: conv2.conversationId }) },
    );
    expect(blockedSwitch.status).toBe(409);

    const getSwAfterFail = await getSwitchModel(
      makeReq(`/api/v1/conversations/${conv2.conversationId}/switch-model`, { cookie }),
      { params: Promise.resolve({ id: conv2.conversationId }) },
    );
    const swJson = (await getSwAfterFail.json()) as {
      data: { activeSelection: { executionMode: string } };
    };
    expect(swJson.data.activeSelection.executionMode).toBe('byos_internal_self_use');

    (releaseByosTurn as () => void)();
    expect((await inFlightByos).status).toBe(201);
  });

  // =========================================================================
  // R3 P0-C + D11: Established CONNECT Tunnel Emits 0 Post-Revocation Sentinel Bytes + Chained Proxy DNS Enforcement
  // =========================================================================
  it('R3 P0-C + D11: established CONNECT tunnel forwards 0 new sentinel bytes after real control-worker revoke, and chained proxy rejects empty/private DNS', async () => {
    const runtime = resetRuntimeState();
    const ctrl = await ensureControlPlaneStarted({
      heartbeatIntervalMs: 50,
      defaultMaxHeartbeatAgeMs: 2000,
    });

    const receivedAtUpstream: string[] = [];
    const mockUpstream = net.createServer((sock) => {
      let handshakeDone = false;
      sock.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        if (!handshakeDone) {
          handshakeDone = true;
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          return;
        }
        receivedAtUpstream.push(text);
      });
    });
    await new Promise<void>((resolve) =>
      mockUpstream.listen(0, '127.0.0.1', () => resolve()),
    );
    const upstreamPort = (mockUpstream.address() as net.AddressInfo).port;

    const boundEpoch = runtime.controlPlane.getExactPartitionEpoch!(
      'tenant_synth_001',
      'opp_alpha_001',
    );
    const checkRevocationSync = () => {
      try {
        runtime.controlPlane.assertExactPartitionNotRevokedSync!(
          'tenant_synth_001',
          'opp_alpha_001',
          boundEpoch,
        );
        return { revoked: false };
      } catch {
        return { revoked: true };
      }
    };

    const proxy = await startControlledByosEgressProxy({
      client: 'codex',
      upstreamProxyUrl: `http://127.0.0.1:${upstreamPort}`,
      checkRevocationSync,
      lookupFn: async () => [{ address: '104.18.32.47', family: 4 }],
    });

    try {
      const sock = net.connect(proxy.port, '127.0.0.1');
      await new Promise<void>((resolve, reject) => {
        sock.once('connect', () => {
          sock.write('CONNECT api.openai.com:443 HTTP/1.1\r\nHost: api.openai.com:443\r\n\r\n');
        });
        sock.once('data', (d) => {
          if (d.toString('utf8').includes('200 Connection Established')) resolve();
          else reject(new Error('unexpected connect resp'));
        });
        sock.once('error', reject);
      });

      // Pre-revocation bytes flow cleanly
      sock.write('PRE_REVOKE_OK');
      await new Promise((r) => setTimeout(r, 40));
      expect(receivedAtUpstream.join('')).toContain('PRE_REVOKE_OK');

      // Publish REAL control-worker revocation and wait for ACK + revoked=true
      const ack = await sendControlRevokeRequest(
        {
          host: ctrl.host,
          port: ctrl.port,
          controlAuthToken: ctrl.controlAuthToken,
        },
        {
          commandId: `cmd_p0c_${crypto.randomBytes(4).toString('hex')}`,
          tenantId: 'tenant_synth_001',
          opportunityId: 'opp_alpha_001',
          partitionKey: 'tenant_synth_001:opp_alpha_001',
          actorId: 'approver_a',
          reason: 'user_stop_or_plan_only',
          tightenOnly: true,
          requestedAt: new Date().toISOString(),
        },
      );
      expect(ack.ok).toBe(true);
      expect(checkRevocationSync().revoked).toBe(true);

      // Immediately write fresh sentinel bytes into established tunnel BEFORE any timer ticks!
      const sentinel = 'POST_REVOKE_SENTINEL_MUST_BE_ZERO_BYTES';
      try {
        sock.write(sentinel);
      } catch {
        // socket may already be destroyed
      }
      await new Promise((r) => setTimeout(r, 80));
      expect(receivedAtUpstream.join('')).not.toContain(sentinel);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
      await stopRuntimeControlPlane();
    }

    // D11: Chained upstream proxy MUST reject empty DNS / private-only DNS / DNS error!
    const badDnsProxy = await startControlledByosEgressProxy({
      client: 'codex',
      upstreamProxyUrl: 'http://127.0.0.1:1',
      lookupFn: async () => [{ address: 'fd12::1', family: 6 }], // ULA-only -> 0 allowed public IPs!
    });
    try {
      const resp = await new Promise<string>((resolve) => {
        const s = net.connect(badDnsProxy.port, '127.0.0.1', () => {
          s.write('CONNECT api.openai.com:443 HTTP/1.1\r\nHost: api.openai.com:443\r\n\r\n');
        });
        let out = '';
        s.on('data', (c) => (out += c.toString('utf8')));
        s.on('close', () => resolve(out));
      });
      expect(resp).toContain('403 Forbidden');
    } finally {
      await badDnsProxy.close();
    }
  });

  // =========================================================================
  // R3 D01 + D02 + D03 + D04 + D06 + D07 + D08 + D10 + D13 + E02: Full P1 & P2 Regression Suite
  // =========================================================================
  it('R3 D01/D02/D03/D04/D06/D07/D08/D10/D13/E02: covers zero-call lock, loopback proof, publisher identity/SHA256, strong ETag, audit rollback, post-terminal rejection, formal C01 409, launcher shutdown, and EOF backpressure', async () => {
    const runtime = resetRuntimeState();
    const cookie = await loginCookie('approver_a');

    // D02: OPCORBIT_BYOS_LOCAL_CLI=1 WITHOUT OPCORBIT_PUBLIC_BIND_HOST=127.0.0.1 OR with HOST=0.0.0.0 fails closed!
    process.env.OPCORBIT_BYOS_LOCAL_CLI = '1';
    delete process.env.OPCORBIT_PUBLIC_BIND_HOST;
    process.env.HOST = '0.0.0.0';
    const rtNoProof = resetRuntimeState();
    expect(rtNoProof.isByosLocalCliActive()).toBe(false);
    delete process.env.HOST;

    // D03: Self-compiled native Mach-O binary echoing `codex-cli 0.180.0` WITHOUT pinned SHA-256 MUST fail UNTRUSTED_BINARY_PUBLISHER_IDENTITY!
    const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-d03-'));
    fs.chmodSync(tmpBinDir, 0o700);
    const unsignedSrc = path.join(tmpBinDir, 'fake_codex.c');
    const unsignedCodex = path.join(tmpBinDir, 'codex');
    fs.writeFileSync(
      unsignedSrc,
      '#include <stdio.h>\nint main(void){ puts("codex-cli 0.180.0"); return 0; }\n',
      { mode: 0o600 },
    );
    execFileSync('/usr/bin/cc', ['-O0', '-o', unsignedCodex, unsignedSrc], {
      timeout: 15_000,
    });
    fs.chmodSync(unsignedCodex, 0o700);
    try {
      const unsignedAdmission = await verifyOfficialCliAdmission('codex', {
        HOME: tmpBinDir,
        OPCORBIT_BYOS_LOCAL_CLI: '1',
        OPCORBIT_PUBLIC_BIND_HOST: '127.0.0.1',
        OPCORBIT_BYOS_CODEX_BIN: unsignedCodex,
      });
      expect(unsignedAdmission.allowed).toBe(false);
      expect(unsignedAdmission.errorCode).toBe('UNTRUSTED_BINARY_PUBLISHER_IDENTITY');

      // With exact pinned SHA-256 -> passes, and tampering post-verification fails verifyBinaryIdentityUnchangedSync!
      const pinnedSha = crypto
        .createHash('sha256')
        .update(fs.readFileSync(unsignedCodex))
        .digest('hex');
      const pinnedAdmission = await verifyOfficialCliAdmission('codex', {
        HOME: tmpBinDir,
        OPCORBIT_BYOS_LOCAL_CLI: '1',
        OPCORBIT_PUBLIC_BIND_HOST: '127.0.0.1',
        OPCORBIT_BYOS_CODEX_BIN: unsignedCodex,
        OPCORBIT_BYOS_CODEX_SHA256: pinnedSha,
      });
      if (process.platform !== 'darwin') {
        expect(pinnedAdmission).toMatchObject({ allowed: false, errorCode: 'SANDBOX_UNSUPPORTED' });
      } else {
        expect(pinnedAdmission.allowed).toBe(true);
        expect(pinnedAdmission.fileIdentity?.identityMethod).toBe('pinned_sha256');
        expect(
          verifyBinaryIdentityUnchangedSync(
            pinnedAdmission.resolvedRealPath!,
            pinnedAdmission.fileIdentity,
          ),
        ).toBe(true);
        // Missing metadata MUST return false (fail closed)
        expect(
          verifyBinaryIdentityUnchangedSync(pinnedAdmission.resolvedRealPath!, null),
        ).toBe(false);
        // Tamper file content -> MUST return false!
        fs.appendFileSync(unsignedCodex, Buffer.from('\n'));
        expect(
          verifyBinaryIdentityUnchangedSync(
            pinnedAdmission.resolvedRealPath!,
            pinnedAdmission.fileIdentity,
          ),
        ).toBe(false);
      }
    } finally {
      fs.rmSync(tmpBinDir, { recursive: true, force: true });
    }

    // Reset clean runtime for D01, D04, D06, D07, D08, D10
    delete process.env.OPCORBIT_BYOS_LOCAL_CLI;
    const rt = resetRuntimeState();
    const cookie2 = await loginCookie('approver_a');
    const conv = await createConv(cookie2, {
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      title: 'R3 D-Suite',
    });

    // D04: Reject unbalanced & weak ETags ("v1, v1", W/"v1") with 412!
    for (const badTag of ['"v1', 'v1"', 'W/"v1"', 'v1']) {
      const badEtagRes = await postMessages(
        makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
          method: 'POST',
          cookie: cookie2,
          headers: { 'if-match': badTag, 'idempotency-key': `idem-etag-${badTag}` },
          body: { content: 'test' },
        }),
        { params: Promise.resolve({ id: conv.conversationId }) },
      );
      expect(badEtagRes.status).toBe(412);
    }

    // D10: Server rejects mismatched expectedProjectId / expectedSelectedModelId with 409!
    const badScopeRes = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie: cookie2,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-d10-scope' },
        body: {
          content: 'test',
          expectedProjectId: 'proj_wrong_999',
        },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(badScopeRes.status).toBe(409);

    // D01: explainExistingOnly zero-call acquires inFlightByConversation lock -> concurrent preselect returns 409!
    let releaseZeroAudit: (() => void) | null = null;
    rt.conversations.configureExecution({
      onAuditEvent: async (ev) => {
        if (ev.action === 'explain_existing_zero_call') {
          await new Promise<void>((resolve) => {
            releaseZeroAudit = resolve;
          });
        }
      },
    });
    const zeroPromise = postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie: cookie2,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-d01-zero' },
        body: { content: '仅解释已有依据', explainExistingOnly: true },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    while (!releaseZeroAudit) await new Promise((r) => setTimeout(r, 10));
    const racePre = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie: cookie2,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-d01-race' },
        body: { action: 'preselect_mode', executionMode: 'byok', reauthConfirmed: true },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(racePre.status).toBe(409);
    (releaseZeroAudit as () => void)();
    expect((await zeroPromise).status).toBe(201);

    // D06: Audit DB failure during preselect_mode leaves thread version untouched (no bump on 503)!
    rt.conversations.configureExecution({
      onAuditEvent: async () => {
        throw new Error('PG disk full');
      },
    });
    const preAuditFail = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie: cookie2,
        headers: { 'if-match': '"v2"', 'idempotency-key': 'idem-d06-pre' },
        body: { action: 'preselect_mode', executionMode: 'byok', reauthConfirmed: true },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(preAuditFail.status).toBe(503);
    expect(
      rt.conversations.getConversation('tenant_synth_001', 'approver_a', conv.conversationId)
        ?.version,
    ).toBe(2);

    // D08: Formal BYOK C01_REVOKED_AT_EGRESS maps to 409 CONTROL_EPOCH_STALE + clearClientCache: true + turn_revoked audit!
    rt.conversations.configureExecution({
      onAuditEvent: undefined,
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key',
        transport: async () => {
          throw Object.assign(new Error('revoked at egress boundary'), {
            code: 'C01_REVOKED_AT_EGRESS',
          });
        },
      },
    });
    const convByok = await createConv(cookie2, {
      opportunityId: 'opp_alpha_001',
      executionMode: 'byok',
      title: 'R3 D08 Egress Revoke',
    });
    const egressRevRes = await postMessages(
      makeReq(`/api/v1/conversations/${convByok.conversationId}/messages`, {
        method: 'POST',
        cookie: cookie2,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-d08-byok' },
        body: { content: 'BYOK 出口撤权测试' },
      }),
      { params: Promise.resolve({ id: convByok.conversationId }) },
    );
    expect(egressRevRes.status).toBe(409);
    const egressJson = (await egressRevRes.json()) as {
      code: string;
      clearClientCache?: boolean;
    };
    expect(egressJson.code).toBe('CONTROL_EPOCH_STALE');
    expect(egressJson.clearClientCache).toBe(true);

    // D07: Post-terminal content event (`turn.completed` followed by `item.completed`) MUST lock parser to error!
    const postTermParser = createCliOutputStreamParser('codex');
    postTermParser.push(
      '{"type":"item.completed","item":{"type":"agent_message","text":"first"}}\n' +
        '{"type":"turn.completed"}\n' +
        '{"type":"item.completed","item":{"type":"agent_message","text":"smuggled-after-terminal"}}\n',
    );
    const postTermOut = postTermParser.finish();
    expect(postTermOut.resultStatus).toBe('error');
    expect(postTermOut.text).toBe('');

    // E02: finish() respects active backpressure (paused) instead of draining ignoring false!
    const bpDelivered: string[] = [];
    const e02Parser = createCliOutputStreamParser('codex', (delta) => {
      bpDelivered.push(delta);
      return false; // consumer stays paused!
    });
    e02Parser.push(
      '{"type":"agent_message.delta","delta":"chunk1"}\n' +
        '{"type":"agent_message.delta","delta":"chunk2"}\n' +
        '{"type":"turn.completed"}\n',
    );
    const pausedFinish = e02Parser.finish();
    expect(bpDelivered).toEqual(['chunk1']);
    expect(pausedFinish.resultStatus).toBe('incomplete');
    expect(pausedFinish.pausedPendingCount).toBeGreaterThan(0);

    // D05: ByosProcessGroupCleanupError class exported & typed cleanly
    expect(new ByosProcessGroupCleanupError(99999, 'pgid still alive').name).toBe(
      'ByosProcessGroupCleanupError',
    );

    // D13 + P2-1: launchByosLocalSelfUse invokes original handle.shutdown() & runs cleanly in bare git archive (injectable build/PG/probe)!
    const byosMod = (await import(
      pathToFileURL(path.resolve(process.cwd(), 'scripts/start-byos-local.mjs')).href
    )) as {
      launchByosLocalSelfUse: (opts: Record<string, unknown>) => Promise<{
        shutdown: () => Promise<void>;
        ephemeralCredentialsFilePath: string | null;
      }>;
    };
    let originalShutdownCalled = 0;
    let receivedAbortSignal: AbortSignal | undefined;
    const handle = await byosMod.launchByosLocalSelfUse({
      host: '127.0.0.1',
      port: 3000,
      registerSignals: false,
      checkBuildReady: async () => {},
      checkPgReady: async () => ({ configuredPgPort: 5432, reachable: false }),
      probeClients: async () => ({
        clients: {
          codex: { ready: true, version: 'codex-cli 0.180.0-test', errorCode: null },
          agy: { ready: false, version: null, errorCode: 'AGY_STRICT_SANDBOX_DISABLED' },
        },
      }),
      startServingImpl: async (opts: { abortSignal?: AbortSignal }) => {
        receivedAbortSignal = opts.abortSignal;
        return {
          publicPort: 3000,
          shutdown: async () => {
            originalShutdownCalled += 1;
          },
        };
      },
    });
    expect(receivedAbortSignal).toBeInstanceOf(AbortSignal);
    const credPath = handle.ephemeralCredentialsFilePath;
    expect(credPath).toBeTruthy();
    expect(fs.existsSync(credPath!)).toBe(true);
    await handle.shutdown();
    expect(originalShutdownCalled).toBe(1);
    expect(fs.existsSync(credPath!)).toBe(false);
  });

  // =========================================================================
  // R4 P1-1 + P1-2 + P2-4: PG18 2nd-Connection Transaction Rollback on Revocation,
  // Serving-Mode Missing Audit Pool Fail-Closed (3-way), and N1X Explicit Egress Revocation 409
  // =========================================================================
  it('R4 P1-1 + P1-2 + P2-4: PG transaction rolls back completed audit on pre-commit revocation (2nd connection sees 0 completed & 1 turn_revoked), serving mode fails closed without audit pool, and N1X C01_REVOKED_AT_EGRESS maps to 409', async () => {
    // --- Part A (P1-1): Transactional PG commit gate (real PG18 if DATABASE_URL_TEST configured, plus deterministic transactional PoolClient check!) ---
    const committedRows: Array<{ eventType: string; terminalStatus: string | null }> = [];
    let releaseTurnExecutedInsert: (() => void) | null = null;
    const txPool = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('INSERT INTO audit_events') && Array.isArray(params)) {
          const eventType = String(params[3] ?? '');
          const payload = JSON.parse(String(params[11] ?? '{}')) as { terminalStatus?: string | null };
          committedRows.push({ eventType, terminalStatus: payload.terminalStatus ?? null });
        }
        return { rows: [], rowCount: 1 };
      },
      connect: async () => {
        const pendingTxRows: Array<{ eventType: string; terminalStatus: string | null }> = [];
        return {
          query: async (sql: string, params?: unknown[]) => {
            if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
            if (sql === 'COMMIT') {
              committedRows.push(...pendingTxRows);
              pendingTxRows.length = 0;
              return { rows: [], rowCount: 0 };
            }
            if (sql === 'ROLLBACK') {
              pendingTxRows.length = 0;
              return { rows: [], rowCount: 0 };
            }
            if (sql.includes('INSERT INTO audit_events') && Array.isArray(params)) {
              const eventType = String(params[3] ?? '');
              const payload = JSON.parse(String(params[11] ?? '{}')) as { terminalStatus?: string | null };
              if (eventType === 'conversation.turn_executed') {
                await new Promise<void>((resolve) => {
                  releaseTurnExecutedInsert = resolve;
                });
              }
              pendingTxRows.push({ eventType, terminalStatus: payload.terminalStatus ?? null });
            }
            return { rows: [], rowCount: 1 };
          },
          release: () => {},
        };
      },
    };

    const ctrl = await ensureControlPlaneStarted({ heartbeatIntervalMs: 40 });
    try {
      const runtime = resetRuntimeState({
        pgHooks: { appPool: txPool as never },
      });
      runtime.conversations.configureExecution({
        byos: {
          allowLocalCli: true,
          allowOfficialCliRuntime: true,
          transport: async (req) => {
            req.onStdoutChunk?.(
              '{"type":"item.completed","item":{"type":"agent_message","text":"tx-rollback-secret"}}\n{"type":"turn.completed"}\n',
            );
            return {
              exitCode: 0,
              stdout: '',
              stderr: '',
              durationMs: 12,
              sandboxed: true,
              sandboxMechanism: 'darwin_seatbelt',
              sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
              sandboxProfileDigest: 'a'.repeat(64),
            };
          },
        },
      });
      const cookie = await loginCookie('approver_a');
      const conv = await createConv(cookie, {
        opportunityId: 'opp_alpha_001',
        executionMode: 'byos_internal_self_use',
        byosClient: 'codex',
        title: 'R4 P1-1 TX Gate',
      });

      const turnPromise = postMessages(
        makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
          method: 'POST',
          cookie,
          headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-p11-tx' },
          body: { content: 'test tx rollback before commit' },
        }),
        { params: Promise.resolve({ id: conv.conversationId }) },
      );

      while (!releaseTurnExecutedInsert) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const revAck = await sendControlRevokeRequest(
        { host: ctrl.host, port: ctrl.port, controlAuthToken: ctrl.controlAuthToken },
        {
          commandId: `cmd_r4_p11_${crypto.randomBytes(4).toString('hex')}`,
          tenantId: 'tenant_synth_001',
          opportunityId: 'opp_alpha_001',
          partitionKey: 'tenant_synth_001:opp_alpha_001',
          actorId: 'approver_a',
          reason: 'user_stop_or_plan_only',
          tightenOnly: true,
          requestedAt: new Date().toISOString(),
        },
      );
      expect(revAck.ok).toBe(true);
      (releaseTurnExecutedInsert as () => void)();

      const turnRes = await turnPromise;
      expect(turnRes.status).toBe(409);
      const threadAfter = runtime.conversations.getConversation(
        'tenant_synth_001',
        'approver_a',
        conv.conversationId,
      )!;
      expect(threadAfter.messages).toHaveLength(0);
      expect(threadAfter.version).toBe(1);
      // 2nd-connection view: ZERO committed `completed` rows, and 1 committed `turn_revoked` row!
      expect(
        committedRows.filter((r) => r.eventType === 'conversation.turn_executed'),
      ).toHaveLength(0);
      expect(
        committedRows.filter(
          (r) => r.eventType === 'conversation.turn_revoked' && r.terminalStatus === 'revoked',
        ),
      ).toHaveLength(1);

      // --- Real live PG18 2nd-connection check when DATABASE_URL_TEST is present ---
      const liveDbUrl = process.env.DATABASE_URL_TEST?.trim();
      if (liveDbUrl) {
        const { Pool } = await import('pg');
        const writerPool = new Pool({ connectionString: liveDbUrl, max: 3 });
        const readerPool = new Pool({ connectionString: liveDbUrl, max: 2 });
        let releaseLiveInsert: (() => void) | null = null;
        try {
          const origConnect = writerPool.connect.bind(writerPool);
          const wrappedPool = Object.assign(Object.create(writerPool), {
            query: writerPool.query.bind(writerPool),
            connect: async () => {
              const client = await origConnect();
              const origClientQuery = client.query.bind(client);
              return Object.assign(Object.create(client), {
                release: client.release.bind(client),
                query: async (sql: unknown, params?: unknown[]) => {
                  if (
                    typeof sql === 'string' &&
                    sql.includes('INSERT INTO audit_events') &&
                    Array.isArray(params) &&
                    params[3] === 'conversation.turn_executed'
                  ) {
                    await new Promise<void>((resolve) => {
                      releaseLiveInsert = resolve;
                    });
                  }
                  return origClientQuery(sql as string, params);
                },
              });
            },
          });

          const liveRt = resetRuntimeState({ pgHooks: { appPool: wrappedPool } });
          // Ensure synthetic FK rows exist in live PG18 test DB
          await writerPool.query(
            `INSERT INTO tenants (id, display_name, sme_single_person_mode_enabled, default_execution_mode)
             VALUES ('tenant_synth_001', '合成测试商贸有限公司', true, 'byos_internal_self_use')
             ON CONFLICT (id) DO NOTHING`,
          );
          await writerPool.query(
            `INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids, active)
             VALUES ('approver_a', 'tenant_synth_001', 'Approver A', 'opportunity_approver', '["proj_synth_pilot_a"]'::jsonb, true)
             ON CONFLICT (id) DO NOTHING`,
          );

          liveRt.conversations.configureExecution({
            byos: {
              allowLocalCli: true,
              allowOfficialCliRuntime: true,
              transport: async (req) => {
                req.onStdoutChunk?.(
                  '{"type":"item.completed","item":{"type":"agent_message","text":"live-pg-rollback"}}\n{"type":"turn.completed"}\n',
                );
                return {
                  exitCode: 0,
                  stdout: '',
                  stderr: '',
                  durationMs: 10,
                  sandboxed: true,
                  sandboxMechanism: 'darwin_seatbelt',
                  sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
                  sandboxProfileDigest: 'a'.repeat(64),
                };
              },
            },
          });
          const liveCookie = await loginCookie('approver_a');
          const liveConv = await createConv(liveCookie, {
            opportunityId: 'opp_alpha_001',
            executionMode: 'byos_internal_self_use',
            byosClient: 'codex',
            title: 'R4 Live PG18 2nd Conn Check',
          });
          const liveTurnP = postMessages(
            makeReq(`/api/v1/conversations/${liveConv.conversationId}/messages`, {
              method: 'POST',
              cookie: liveCookie,
              headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-p11-pg18' },
              body: { content: 'live pg18 tx rollback check' },
            }),
            { params: Promise.resolve({ id: liveConv.conversationId }) },
          );
          while (!releaseLiveInsert) await new Promise((r) => setTimeout(r, 10));
          const liveAck = await sendControlRevokeRequest(
            { host: ctrl.host, port: ctrl.port, controlAuthToken: ctrl.controlAuthToken },
            {
              commandId: `cmd_r4_pg18_${crypto.randomBytes(4).toString('hex')}`,
              tenantId: 'tenant_synth_001',
              opportunityId: 'opp_alpha_001',
              partitionKey: 'tenant_synth_001:opp_alpha_001',
              actorId: 'approver_a',
              reason: 'user_stop_or_plan_only',
              tightenOnly: true,
              requestedAt: new Date().toISOString(),
            },
          );
          expect(liveAck.ok).toBe(true);
          (releaseLiveInsert as () => void)();
          const liveTurnRes = await liveTurnP;
          expect(liveTurnRes.status).toBe(409);

          // Query from SECOND independent PG18 connection!
          const secondConnRows = await readerPool.query<{
            event_type: string;
            payload: { terminalStatus?: string };
          }>(
            `SELECT event_type, payload FROM audit_events WHERE resource_id = $1 ORDER BY created_at ASC`,
            [liveConv.conversationId],
          );
          expect(
            secondConnRows.rows.filter((r) => r.event_type === 'conversation.turn_executed'),
          ).toHaveLength(0);
          expect(
            secondConnRows.rows.filter(
              (r) =>
                r.event_type === 'conversation.turn_revoked' &&
                r.payload?.terminalStatus === 'revoked',
            ),
          ).toHaveLength(1);
        } finally {
          await writerPool.end();
          await readerPool.end();
        }
      }

      // --- Part B (P1-2): Serving mode without audit pool/URL fails closed (503, 0 transport, 0 audit header) ---
      const savedServing = process.env.OPCORBIT_SERVING_MODE;
      const savedDbUrl = process.env.DATABASE_URL;
      const savedDbUrlTest = process.env.DATABASE_URL_TEST;
      try {
        process.env.OPCORBIT_SERVING_MODE = '1';
        delete process.env.DATABASE_URL;
        delete process.env.DATABASE_URL_TEST;
        let servingTransportCalls = 0;

        // Case 1: Missing DATABASE_URL & appPool -> BOTH /session and /conversations fail closed 503 (P0-A)
        delete process.env.OPCORBIT_SERVING_MODE;
        const rtNoUrl = resetRuntimeState();
        const servingCookie = await loginCookie('approver_a');
        process.env.OPCORBIT_SERVING_MODE = '1';
        rtNoUrl.pgHooks.requirePgL0FastPath = true;
        rtNoUrl.conversations.configureExecution({
          byos: {
            allowLocalCli: true,
            allowOfficialCliRuntime: true,
            transport: async () => {
              servingTransportCalls += 1;
              return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
            },
          },
        });
        const noUrlLogin = await postSession(
          makeReq('/api/v1/session', {
            method: 'POST',
            body: {
              actorId: 'approver_a',
              passcode: getSyntheticActorTestPasscode('approver_a'),
            },
          }),
        );
        expect(noUrlLogin.status).toBe(503);
        const noUrlCreate = await postConversations(
          makeReq('/api/v1/conversations', {
            method: 'POST',
            cookie: servingCookie,
            headers: { 'idempotency-key': 'idem-12' },
            body: {
              projectId: 'proj_synth_pilot_a',
              opportunityId: 'opp_alpha_001',
              botId: 'bot_sales_03',
              title: 'No URL Serving Mode',
            },
          }),
        );
        expect(noUrlCreate.status).toBe(503);
        expect(noUrlCreate.headers.get('x-opcorbit-audit-event-id')).toBeNull();
        expect(servingTransportCalls).toBe(0);

        // Case 2: Disabled fast-path pool with serving mode -> fails 503 on preselect & turn (0 transport!)
        delete process.env.OPCORBIT_SERVING_MODE;
        const rtNoPool = resetRuntimeState();
        const cookieNoPool = await loginCookie('approver_a');
        process.env.OPCORBIT_SERVING_MODE = '1';
        rtNoPool.pgHooks.requirePgL0FastPath = true;
        rtNoPool.pgHooks.disablePgFastPath = true;
        const seededThread = rtNoPool.conversations.createConversation({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          actorId: 'approver_a',
          botId: 'bot_sales_03',
          title: 'Seeded No Pool',
        }).thread;
        rtNoPool.conversations.configureExecution({
          byos: {
            allowLocalCli: true,
            allowOfficialCliRuntime: true,
            transport: async () => {
              servingTransportCalls += 1;
              return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
            },
          },
        });
        const noPoolMsg = await postMessages(
          makeReq(`/api/v1/conversations/${seededThread.conversationId}/messages`, {
            method: 'POST',
            cookie: cookieNoPool,
            headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-p12-nopool' },
            body: { content: 'must block before transport' },
          }),
          { params: Promise.resolve({ id: seededThread.conversationId }) },
        );
        expect(noPoolMsg.status).toBe(503);
        expect(noPoolMsg.headers.get('x-opcorbit-audit-event-id')).toBeNull();
        expect(servingTransportCalls).toBe(0);

        // Case 3: Pool rejects write -> fails 503 with 0 transport calls & 0 audit header
        const rejectPool = {
          query: async () => {
            throw new Error('PG_WRITE_REJECTED');
          },
        };
        const rtReject = resetRuntimeState({
          pgHooks: { appPool: rejectPool as never, requirePgL0FastPath: true },
        });
        const seededRej = rtReject.conversations.createConversation({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          actorId: 'approver_a',
          botId: 'bot_sales_03',
          title: 'Seeded Reject Pool',
        }).thread;
        rtReject.conversations.configureExecution({
          byos: {
            allowLocalCli: true,
            allowOfficialCliRuntime: true,
            transport: async () => {
              servingTransportCalls += 1;
              return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
            },
          },
        });
        const cookieRej = await loginCookie('approver_a');
        const rejMsg = await postMessages(
          makeReq(`/api/v1/conversations/${seededRej.conversationId}/messages`, {
            method: 'POST',
            cookie: cookieRej,
            headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-p12-rej' },
            body: { content: 'attempt audit fails before transport' },
          }),
          { params: Promise.resolve({ id: seededRej.conversationId }) },
        );
        expect(rejMsg.status).toBe(503);
        expect(rejMsg.headers.get('x-opcorbit-audit-event-id')).toBeNull();
        expect(servingTransportCalls).toBe(0);
      } finally {
        if (savedServing === undefined) delete process.env.OPCORBIT_SERVING_MODE;
        else process.env.OPCORBIT_SERVING_MODE = savedServing;
        if (savedDbUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = savedDbUrl;
        if (savedDbUrlTest === undefined) delete process.env.DATABASE_URL_TEST;
        else process.env.DATABASE_URL_TEST = savedDbUrlTest;
      }

      // --- Part C (P2-4): N1X explicit C01_REVOKED_AT_EGRESS maps to 409 CONTROL_EPOCH_STALE + clearClientCache + turn_revoked ---
      const n1xRt = resetRuntimeState();
      n1xRt.conversations.configureExecution({
        n1xVllm: {
          endpointUrl: 'http://127.0.0.1:8000/v1/chat/completions',
          serverToolParserName: 'qwen3_hermes_tool_parser',
          responseFormat: 'json',
          transport: async () => {
            const revErr = Object.assign(new Error('Revoked at egress'), {
              code: 'C01_REVOKED_AT_EGRESS',
            });
            throw revErr;
          },
        },
      });
      const n1xCookie = await loginCookie('approver_a');
      const n1xConv = await createConv(n1xCookie, {
        opportunityId: 'opp_alpha_001',
        executionMode: 'n1x_vllm',
        title: 'R4 P2-4 N1X Egress Revoke',
      });
      const n1xRes = await postMessages(
        makeReq(`/api/v1/conversations/${n1xConv.conversationId}/messages`, {
          method: 'POST',
          cookie: n1xCookie,
          headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-p24-n1x' },
          body: { content: 'trigger explicit egress revoke' },
        }),
        { params: Promise.resolve({ id: n1xConv.conversationId }) },
      );
      expect(n1xRes.status).toBe(409);
      const n1xJson = (await n1xRes.json()) as {
        code?: string;
        clearClientCache?: boolean;
      };
      expect(n1xJson.code).toBe('CONTROL_EPOCH_STALE');
      expect(n1xJson.clearClientCache).toBe(true);
      const n1xThread = n1xRt.conversations.getConversation(
        'tenant_synth_001',
        'approver_a',
        n1xConv.conversationId,
      )!;
      expect(n1xThread.messages).toHaveLength(0);
      expect(
        n1xThread.auditEvents.some(
          (e) => e.action === 'turn_revoked' && e.terminalStatus === 'revoked',
        ),
      ).toBe(true);
    } finally {
      await stopRuntimeControlPlane();
    }
  });

  // =========================================================================
  // R4 P1-3 + P1-4 + P1-5 + P2-2: Unified Codex Probe (0 spawn), 198.18/15 Default Block
  // + Chained Proxy Verified IP Binding, Readiness SIGTERM SIGKILL Upgrade, and EOF No-Newline Backpressure
  // =========================================================================
  it('R4 P1-3 + P1-4 + P1-5 + P2-2: Codex probe rejects /usr/bin/true & non-Mach-O with 0 spawn, egress blocks 198.18/15 & binds verified IP on chained CONNECT, readiness SIGTERM kills TERM-ignoring child, and EOF without trailing newline respects backpressure', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-r4-sec-'));
    try {
      // --- P1-3: Standalone CodexDelegationAdapter.probeCapability rejects /usr/bin/true & missing loopback proof (0 spawn!) ---
      const codexAdapter = new CodexDelegationAdapter({
        binaryPath: '/usr/bin/true',
        allowRealCliSpawn: true,
      });
      const probeNoBind = await codexAdapter.probeCapability({
        binaryPath: '/usr/bin/true',
        sourceEnv: {
          HOME: tmpRoot,
          OPCORBIT_BYOS_LOCAL_CLI: '1',
          // Missing OPCORBIT_PUBLIC_BIND_HOST!
        },
      });
      expect(probeNoBind.available).toBe(false);
      expect(probeNoBind.probeExitCode).toBeNull();
      // P2-3: Fails closed on LOOPBACK_BIND_PROOF_REQUIRED BEFORE invoking codesign!
      expect(probeNoBind.versionOutput).toBe('LOOPBACK_BIND_PROOF_REQUIRED');

      const probeTrueWithBind = await codexAdapter.probeCapability({
        binaryPath: '/usr/bin/true',
        sourceEnv: {
          HOME: tmpRoot,
          OPCORBIT_BYOS_LOCAL_CLI: '1',
          OPCORBIT_PUBLIC_BIND_HOST: '127.0.0.1',
        },
      });
      expect(probeTrueWithBind.available).toBe(false);
      expect(probeTrueWithBind.probeExitCode).toBeNull();
      expect(probeTrueWithBind.versionOutput).toBe('UNTRUSTED_BINARY_PUBLISHER_IDENTITY');

      // P1-3: Non-Mach-O script rejected EVEN when explicit OPCORBIT_BYOS_CODEX_SHA256 matches!
      if (process.platform === 'darwin') {
        const fakeScript = path.join(tmpRoot, 'fake-codex.sh');
        fs.writeFileSync(fakeScript, '#!/bin/sh\necho "codex-cli 0.180.0"\n', {
          mode: 0o755,
        });
        const scriptSha = crypto
          .createHash('sha256')
          .update(fs.readFileSync(fakeScript))
          .digest('hex');
        const nonMachoRes = resolveOfficialCliBinary('codex', {
          HOME: tmpRoot,
          OPCORBIT_BYOS_LOCAL_CLI: '1',
          OPCORBIT_PUBLIC_BIND_HOST: '127.0.0.1',
          OPCORBIT_BYOS_CODEX_BIN: fakeScript,
          OPCORBIT_BYOS_CODEX_SHA256: scriptSha,
        });
        expect(nonMachoRes.fileIdentity).toBeNull();
        expect(nonMachoRes.trustErrorCode).toBe('UNTRUSTED_BINARY_FORMAT_NOT_MACHO');
        const nonMachoAdm = await verifyOfficialCliAdmission('codex', {
          HOME: tmpRoot,
          OPCORBIT_BYOS_LOCAL_CLI: '1',
          OPCORBIT_PUBLIC_BIND_HOST: '127.0.0.1',
          OPCORBIT_BYOS_CODEX_BIN: fakeScript,
          OPCORBIT_BYOS_CODEX_SHA256: scriptSha,
        }, { bypassCache: true });
        expect(nonMachoAdm.allowed).toBe(false);
        expect(nonMachoAdm.errorCode).toBe('UNTRUSTED_BINARY_FORMAT_NOT_MACHO');
      }

      // P1-3: executeRealByosCliTransport rejects missing binaryIdentity unconditionally!
      const workDirId = createIsolatedByosWorkspace('codex');
      try {
        await expect(
          executeRealByosCliTransport({
            client: 'codex',
            binaryPath: process.execPath,
            args: ['-v'],
            cwd: workDirId,
            env: {},
            prompt: '',
            timeoutMs: 3_000,
            allowOfficialCliRuntime: false,
          }),
        ).rejects.toThrow(/BYOS_BINARY_IDENTITY_REQUIRED/);
      } finally {
        cleanupIsolatedByosWorkspace(workDirId);
      }

      // --- P1-4: Default-block 198.18.0.0/15 & mapped IPv6; chained upstream proxy receives CONNECT <verifiedPublicIp>:443! ---
      expect(isBlockedEgressIpAddress('198.18.0.1')).toBe(true);
      expect(isBlockedEgressIpAddress('198.18.0.7')).toBe(true);
      expect(isBlockedEgressIpAddress('198.19.255.254')).toBe(true);
      expect(isBlockedEgressIpAddress('::ffff:198.18.0.7')).toBe(true);
      expect(isBlockedEgressIpAddress('0000:0000:0000:0000:0000:ffff:c612:0007')).toBe(true);
      expect(isBlockedEgressIpAddress('1.1.1.1')).toBe(false);

      const upstreamConnectTargets: string[] = [];
      const mockUpstream = http.createServer((_req, res) => {
        res.writeHead(405);
        res.end();
      });
      mockUpstream.on('connect', (req, sock) => {
        upstreamConnectTargets.push(req.url ?? '');
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        sock.end();
      });
      await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
      const upPort = (mockUpstream.address() as net.AddressInfo).port;

      const sendRawConnect = (proxyPort: number, target: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const s = net.connect(proxyPort, '127.0.0.1', () => {
            s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
          });
          let buf = '';
          s.on('data', (c) => {
            buf += c.toString('latin1');
            if (buf.includes('\r\n\r\n')) {
              s.destroy();
              resolve(buf.split('\r\n')[0] ?? '');
            }
          });
          s.on('error', reject);
        });

      const benchProxy = await startControlledByosEgressProxy({
        client: 'codex',
        upstreamProxyUrl: `http://127.0.0.1:${upPort}`,
        approvedUpstreamProxyHosts: new Set(['127.0.0.1']),
        lookupFn: async () => [{ address: '198.18.0.7', family: 4 }],
      });
      try {
        const stBench = await sendRawConnect(benchProxy.port, 'api.openai.com:443');
        expect(stBench).toContain('403');
        expect(upstreamConnectTargets).toHaveLength(0);
      } finally {
        await benchProxy.close();
      }

      const boundIpProxy = await startControlledByosEgressProxy({
        client: 'codex',
        upstreamProxyUrl: `http://127.0.0.1:${upPort}`,
        approvedUpstreamProxyHosts: new Set(['127.0.0.1']),
        lookupFn: async () => [
          { address: '1.1.1.1', family: 4 },
          { address: 'fd12:1:1:1::1', family: 6 },
        ],
      });
      try {
        const stGlobal = await sendRawConnect(boundIpProxy.port, 'api.openai.com:443');
        expect(stGlobal).toContain('200');
        // MUST bind chained CONNECT to exact verified global IP literal, NEVER unbound hostname!
        expect(upstreamConnectTargets).toEqual(['1.1.1.1:443']);
      } finally {
        await boundIpProxy.close();
        await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
      }

      // --- P1-5: Readiness-phase SIGTERM kills a TERM-ignoring child via SIGKILL & deletes 0600 creds before parent exits! ---
      const childPidFile = path.join(tmpRoot, 'stubborn-child.pid');
      const stubbornChildScript = path.join(tmpRoot, 'stubborn-next.cjs');
      fs.writeFileSync(
        stubbornChildScript,
        `const fs = require('node:fs');
         fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid), 'utf8');
         process.on('SIGTERM', () => { /* intentionally ignore SIGTERM */ });
         setInterval(() => {}, 1000);`,
        { mode: 0o600 },
      );
      const credsDir = path.join(tmpRoot, 'creds');
      fs.mkdirSync(credsDir, { recursive: true });
      const launcherScript = `
        import { launchByosLocalSelfUse } from ${JSON.stringify(
          pathToFileURL(path.resolve(process.cwd(), 'scripts/start-byos-local.mjs')).href,
        )};
        launchByosLocalSelfUse({
          host: '127.0.0.1',
          port: 39871,
          checkBuildReady: async () => {},
          checkPgReady: async () => ({ configuredPgPort: 5432, reachable: false }),
          probeClients: async () => ({
            clients: {
              codex: { ready: true, version: 'codex-cli 0.180.0-test', errorCode: null },
              agy: { ready: false, version: null, errorCode: 'AGY_STRICT_SANDBOX_DISABLED' },
            },
          }),
          credentialsBaseDir: ${JSON.stringify(credsDir)},
          nextBin: process.execPath,
          nextArgs: [${JSON.stringify(stubbornChildScript)}],
          childGraceTimeoutMs: 250,
        }).catch(() => process.exit(1));
      `;
      const launcherFile = path.join(tmpRoot, 'run-launcher.mjs');
      fs.writeFileSync(launcherFile, launcherScript, 'utf8');
      const { spawn: spawnChild } = await import('node:child_process');
      const launcherProc = spawnChild(process.execPath, [launcherFile], {
        cwd: process.cwd(),
        env: { ...process.env, OPCORBIT_ACTOR_PASSCODES_JSON: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let launcherErr = '';
      launcherProc.stderr?.on('data', (c) => {
        launcherErr += c.toString('utf8');
      });
      const waitPidDeadline = Date.now() + 8_000;
      while (!fs.existsSync(childPidFile) && Date.now() < waitPidDeadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      if (!fs.existsSync(childPidFile)) {
        throw new Error(`stubborn child did not start; launcher stderr=${launcherErr}`);
      }
      expect(fs.existsSync(childPidFile)).toBe(true);
      const stubbornPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
      expect(Number.isInteger(stubbornPid) && stubbornPid > 1).toBe(true);

      launcherProc.kill('SIGTERM');
      const launcherExitCode = await new Promise<number | null>((resolve) => {
        const t = setTimeout(() => resolve(-999), 8_000);
        launcherProc.once('exit', (code) => {
          clearTimeout(t);
          resolve(code);
        });
      });
      expect(launcherExitCode).toBe(130);
      // Immediately after launcher exits, stubborn TERM-ignoring child MUST ALREADY be dead (ESRCH)!
      let childStillAlive = true;
      try {
        process.kill(stubbornPid, 0);
      } catch {
        childStillAlive = false;
      }
      expect(childStillAlive).toBe(false);
      // And 0600 credentials directory MUST be cleaned!
      expect(fs.readdirSync(credsDir)).toHaveLength(0);

      // --- P2-2: High-water 32 backpressure stall with AND without trailing `\n` at EOF ---
      for (const withTrailingNewline of [true, false]) {
        const rtBp = resetRuntimeState();
        rtBp.conversations.configureExecution({
          byos: {
            allowLocalCli: true,
            allowOfficialCliRuntime: true,
            transport: async (req) => {
              // Emit 31 deltas + 1 final turn.completed (filling highWaterMark=32!)
              for (let i = 1; i <= 31; i += 1) {
                req.onStdoutChunk?.(
                  `{"type":"agent_message.delta","delta":"d${i}-"}\n`,
                );
              }
              req.onStdoutChunk?.(
                withTrailingNewline
                  ? '{"type":"turn.completed"}\n'
                  : '{"type":"turn.completed"}',
              );
              return {
                exitCode: 0,
                stdout: '',
                stderr: '',
                durationMs: 15,
                sandboxed: true,
                sandboxMechanism: 'darwin_seatbelt',
                sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
                sandboxProfileDigest: 'a'.repeat(64),
              };
            },
          },
        });
        const bpCookie = await loginCookie('approver_a');
        const bpConv = await createConv(bpCookie, {
          opportunityId: 'opp_alpha_001',
          executionMode: 'byos_internal_self_use',
          byosClient: 'codex',
          title: `R4 P2-2 EOF nl=${String(withTrailingNewline)}`,
        });
        const sseRes = await postMessages(
          makeReq(`/api/v1/conversations/${bpConv.conversationId}/messages?stream=1`, {
            method: 'POST',
            cookie: bpCookie,
            headers: {
              'if-match': '"v1"',
              'idempotency-key': `idem-p22-${withTrailingNewline ? 'nl' : 'nonl'}`,
              accept: 'text/event-stream',
            },
            body: { content: 'backpressure eof test' },
          }),
          { params: Promise.resolve({ id: bpConv.conversationId }) },
        );
        expect(sseRes.status).toBe(200);
        const reader = sseRes.body!.getReader();
        const dec = new TextDecoder();
        // Stall reading for 80ms after stream opens to trigger highWaterMark=32 backpressure!
        await new Promise((r) => setTimeout(r, 80));
        let fullSse = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          fullSse += dec.decode(value, { stream: true });
        }
        expect(fullSse).toContain('event: done');
        expect(fullSse).not.toContain('event: error');
        const bpThread = rtBp.conversations.getConversation(
          'tenant_synth_001',
          'approver_a',
          bpConv.conversationId,
        )!;
        expect(bpThread.version).toBe(2);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 20_000);

  // =========================================================================
  // R5 P0-1(server) + P1-1(mid-COMMIT cancel) + P1-2(Next prod) + P1-3(0-row INSERT) + P2-1(no turn_failed rewrite)
  // =========================================================================
  it('R5 P0-1 + P1-1 + P1-2 + P1-3 + P2-1: replay-only misses return 404 (0 exec), NODE_ENV=production+NEXT_RUNTIME=nodejs requires durable PG audit, 0-row ON CONFLICT fails closed, mid-COMMIT revocation cancels PG COMMIT cleanly (0 dual terminals), and revocation audit error never rewrites to turn_failed', async () => {
    // --- 1. P0-1 server half: X-Idempotency-Replay-Only: 1 with uncached key returns 404 & 0 transport calls ---
    {
      const rt = resetRuntimeState();
      let calls = 0;
      rt.conversations.configureExecution({
        byos: {
          allowLocalCli: true,
          allowOfficialCliRuntime: true,
          transport: async () => {
            calls += 1;
            return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
          },
        },
      });
      const cookie = await loginCookie('approver_a');
      const conv = await createConv(cookie, {
        opportunityId: 'opp_alpha_001',
        executionMode: 'byos_internal_self_use',
        byosClient: 'codex',
        title: 'R5 Replay-Only Miss',
      });
      const missRes = await postMessages(
        makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
          method: 'POST',
          cookie,
          headers: {
            'if-match': '"v1"',
            'idempotency-key': 'idem-r5-miss',
            'x-idempotency-replay-only': '1',
          },
          body: { content: 'never executed before' },
        }),
        { params: Promise.resolve({ id: conv.conversationId }) },
      );
      expect(missRes.status).toBe(404);
      expect(missRes.headers.get('x-opcorbit-error-reason')).toBe(
        'IDEMPOTENCY_RECORD_NOT_FOUND',
      );
      expect(calls).toBe(0);
    }

    // --- 2. P1-2: NODE_ENV=production + NEXT_RUNTIME=nodejs without OPCORBIT_SERVING_MODE / PG URL fails closed 503 ---
    {
      const savedEnv = {
        NODE_ENV: process.env.NODE_ENV,
        NEXT_RUNTIME: process.env.NEXT_RUNTIME,
        OPCORBIT_SERVING_MODE: process.env.OPCORBIT_SERVING_MODE,
        DATABASE_URL: process.env.DATABASE_URL,
        DATABASE_URL_TEST: process.env.DATABASE_URL_TEST,
      };
      const ctrl = await ensureControlPlaneStarted({ heartbeatIntervalMs: 40 });
      try {
        (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
        process.env.NEXT_RUNTIME = 'nodejs';
        delete process.env.OPCORBIT_SERVING_MODE;
        delete process.env.DATABASE_URL;
        delete process.env.DATABASE_URL_TEST;

        let prodCalls = 0;
        // Mint a valid session cookie BEFORE switching to production serving mode without PG,
        // then verify BOTH /session login AND /conversations fail closed with HTTP 503 (P0-A)!
        (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
        delete process.env.NEXT_RUNTIME;
        const prodRt = resetRuntimeState();
        prodRt.setActorPasscode('approver_a', 'prod-ephemeral-pass-r5');
        const preProdLogin = await postSession(
          makeReq('/api/v1/session', {
            method: 'POST',
            body: { actorId: 'approver_a', passcode: 'prod-ephemeral-pass-r5' },
          }),
        );
        expect(preProdLogin.status).toBe(201);
        const cookie = (preProdLogin.headers.get('set-cookie') ?? '').split(';')[0]!;

        (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
        process.env.NEXT_RUNTIME = 'nodejs';
        prodRt.conversations.configureExecution({
          byos: {
            allowLocalCli: true,
            allowOfficialCliRuntime: true,
            transport: async () => {
              prodCalls += 1;
              return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
            },
          },
        });
        const prodLogin = await postSession(
          makeReq('/api/v1/session', {
            method: 'POST',
            body: { actorId: 'approver_a', passcode: 'prod-ephemeral-pass-r5' },
          }),
        );
        expect(prodLogin.status).toBe(503);
        const prodCreate = await postConversations(
          makeReq('/api/v1/conversations', {
            method: 'POST',
            cookie,
            headers: { 'idempotency-key': 'idem-r5-prod' },
            body: {
              projectId: 'proj_synth_pilot_a',
              opportunityId: 'opp_alpha_001',
              botId: 'bot_sales_03',
              title: 'Prod Missing PG',
            },
          }),
        );
        expect(prodCreate.status).toBe(503);
        expect([
          'AUDIT_PERSISTENCE_UNAVAILABLE',
          'PG_CORE_PERSISTENCE_UNAVAILABLE',
        ]).toContain(prodCreate.headers.get('x-opcorbit-error-reason'));
        expect(prodCalls).toBe(0);
      } finally {
        for (const [k, v] of Object.entries(savedEnv)) {
          if (v === undefined) delete (process.env as Record<string, string | undefined>)[k];
          else (process.env as Record<string, string | undefined>)[k] = v;
        }
        await stopRuntimeControlPlane();
        void ctrl;
      }
    }

    // --- 3. P1-3: INSERT ... ON CONFLICT (id) DO NOTHING returning rowCount=0 with mismatched existing row fails closed 503 ---
    {
      let zeroRowTransportCalls = 0;
      const conflictPool = {
        query: async (sql: string) => {
          if (sql.includes('INSERT INTO audit_events')) {
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes('SELECT id, tenant_id, event_type, resource_id, payload')) {
            return {
              rows: [
                {
                  id: 'aud_conflict',
                  tenant_id: 'tenant_synth_001',
                  event_type: 'conversation.turn_attempted',
                  resource_id: 'conv_OTHER_RESOURCE',
                  payload: { runId: 'run_OTHER', terminalStatus: 'attempted' },
                },
              ],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 1 };
        },
      };
      const rtConflict = resetRuntimeState({
        pgHooks: { appPool: conflictPool as never },
      });
      const seeded = rtConflict.conversations.createConversation({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        opportunityId: 'opp_alpha_001',
        actorId: 'approver_a',
        botId: 'bot_sales_03',
        title: 'R5 0-Row Conflict',
      }).thread;
      rtConflict.conversations.configureExecution({
        byos: {
          allowLocalCli: true,
          allowOfficialCliRuntime: true,
          transport: async () => {
            zeroRowTransportCalls += 1;
            return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
          },
        },
      });
      const cookie = await loginCookie('approver_a');
      const resZeroRow = await postMessages(
        makeReq(`/api/v1/conversations/${seeded.conversationId}/messages`, {
          method: 'POST',
          cookie,
          headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-r5-zero' },
          body: { content: '0-row conflict must reject before transport' },
        }),
        { params: Promise.resolve({ id: seeded.conversationId }) },
      );
      expect(resZeroRow.status).toBe(503);
      expect(zeroRowTransportCalls).toBe(0);
    }

    // --- 4. P2-1 + P1-1: Revocation audit write failure NEVER rewrites into turn_failed; mid-COMMIT cancel rolls back cleanly! ---
    {
      const ctrl = await ensureControlPlaneStarted({ heartbeatIntervalMs: 40 });
      try {
        const writtenTypes: string[] = [];
        let releaseCommitGate: (() => void) | null = null;
        let canceledPid: number | null = null;
        let rejectCommitQuery: ((e: Error) => void) | null = null;
        const midCommitPool = {
          query: async (sql: string, params?: unknown[]) => {
            if (sql.includes('pg_cancel_backend') && Array.isArray(params)) {
              canceledPid = Number(params[0]);
              rejectCommitQuery?.(
                Object.assign(new Error('canceling statement due to user request'), {
                  code: '57014',
                }),
              );
              return { rows: [{ pg_cancel_backend: true }], rowCount: 1 };
            }
            if (sql.includes('INSERT INTO audit_events') && Array.isArray(params)) {
              const evType = String(params[3] ?? '');
              if (evType === 'conversation.turn_revoked') {
                // P2-1: Simulate PG rejecting turn_revoked write -> MUST NOT fall back to turn_failed!
                throw new Error('PG_REJECT_REVOKED_TEST');
              }
              writtenTypes.push(evType);
            }
            return { rows: [], rowCount: 1 };
          },
          connect: async () => {
            const txRows: string[] = [];
            return {
              processID: 424242,
              query: async (sql: string, params?: unknown[]) => {
                if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
                if (sql === 'ROLLBACK') {
                  txRows.length = 0;
                  return { rows: [], rowCount: 0 };
                }
                if (sql === 'COMMIT') {
                  if (txRows.includes('conversation.turn_executed')) {
                    await new Promise<void>((resolve, reject) => {
                      releaseCommitGate = resolve;
                      rejectCommitQuery = reject;
                    });
                  }
                  writtenTypes.push(...txRows);
                  txRows.length = 0;
                  return { rows: [], rowCount: 0 };
                }
                if (sql.includes('INSERT INTO audit_events') && Array.isArray(params)) {
                  txRows.push(String(params[3] ?? ''));
                }
                return { rows: [], rowCount: 1 };
              },
              release: () => {},
            };
          },
        };

        const rtMid = resetRuntimeState({
          pgHooks: { appPool: midCommitPool as never },
        });
        rtMid.conversations.configureExecution({
          byos: {
            allowLocalCli: true,
            allowOfficialCliRuntime: true,
            transport: async (req) => {
              req.onStdoutChunk?.(
                '{"type":"item.completed","item":{"type":"agent_message","text":"mid-commit-ok"}}\n{"type":"turn.completed"}\n',
              );
              return {
                exitCode: 0,
                stdout: '',
                stderr: '',
                durationMs: 10,
                sandboxed: true,
                sandboxMechanism: 'darwin_seatbelt',
                sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
                sandboxProfileDigest: 'a'.repeat(64),
              };
            },
          },
        });
        const cookie = await loginCookie('approver_a');
        const conv = await createConv(cookie, {
          opportunityId: 'opp_alpha_001',
          executionMode: 'byos_internal_self_use',
          byosClient: 'codex',
          title: 'R5 Mid-COMMIT Cancel + P2-1',
        });

        const turnP = postMessages(
          makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
            method: 'POST',
            cookie,
            headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-r5-mid' },
            body: { content: 'block during COMMIT then revoke' },
          }),
          { params: Promise.resolve({ id: conv.conversationId }) },
        );
        while (!releaseCommitGate) await new Promise((r) => setTimeout(r, 10));

        const ack = await sendControlRevokeRequest(
          { host: ctrl.host, port: ctrl.port, controlAuthToken: ctrl.controlAuthToken },
          {
            commandId: `cmd_r5_mid_${crypto.randomBytes(4).toString('hex')}`,
            tenantId: 'tenant_synth_001',
            opportunityId: 'opp_alpha_001',
            partitionKey: 'tenant_synth_001:opp_alpha_001',
            actorId: 'approver_a',
            reason: 'user_stop_or_plan_only',
            tightenOnly: true,
            requestedAt: new Date().toISOString(),
          },
        );
        expect(ack.ok).toBe(true);
        const turnRes = await turnP;
        expect(turnRes.status).toBe(409);
        expect(canceledPid).toBe(424242);
        // Zero committed completed rows AND P2-1: ZERO turn_failed rewrite when turn_revoked write threw!
        expect(writtenTypes).not.toContain('conversation.turn_executed');
        expect(writtenTypes).not.toContain('conversation.turn_failed');

        // --- 5. Live PG18 deferred constraint trigger + advisory lock blocking COMMIT (exact R5 repro!) ---
        const liveDbUrl = String(process.env.DATABASE_URL_TEST ?? '').trim();
        if (liveDbUrl) {
          const { Pool } = await import('pg');
          const adminPool = new Pool({ connectionString: liveDbUrl, max: 4 });
          const readerPool = new Pool({ connectionString: liveDbUrl, max: 2 });
          const lockKey = 77889911;
          const lockClient = await readerPool.connect();
          let triggerInstalled = false;
          try {
            // Install temporary deferred constraint trigger on audit_events ONLY when test role has DDL privilege
            try {
              await adminPool.query(`
                CREATE OR REPLACE FUNCTION trg_r5_hold_commit_fn() RETURNS trigger AS $$
                BEGIN
                  IF NEW.event_type IN ('conversation.mode_preselected', 'conversation.turn_executed') THEN
                    PERFORM pg_advisory_xact_lock(${lockKey});
                  END IF;
                  RETURN NEW;
                END;
                $$ LANGUAGE plpgsql;
                DROP TRIGGER IF EXISTS trg_r5_hold_commit ON audit_events;
                CREATE CONSTRAINT TRIGGER trg_r5_hold_commit
                  AFTER INSERT ON audit_events
                  DEFERRABLE INITIALLY DEFERRED
                  FOR EACH ROW EXECUTE FUNCTION trg_r5_hold_commit_fn();
              `);
              triggerInstalled = true;
            } catch {
              triggerInstalled = false;
            }
            if (triggerInstalled) {
            await adminPool.query(
              `INSERT INTO tenants (id, display_name, sme_single_person_mode_enabled, default_execution_mode)
               VALUES ('tenant_synth_001', '合成测试商贸有限公司', true, 'byos_internal_self_use')
               ON CONFLICT (id) DO NOTHING`,
            );
            await adminPool.query(
              `INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids, active)
               VALUES ('approver_a', 'tenant_synth_001', 'Approver A', 'opportunity_approver', '["proj_synth_pilot_a"]'::jsonb, true)
               ON CONFLICT (id) DO NOTHING`,
            );

            const liveRt = resetRuntimeState({ pgHooks: { appPool: adminPool } });
            liveRt.conversations.configureExecution({
              byos: {
                allowLocalCli: true,
                allowOfficialCliRuntime: true,
                transport: async (req) => {
                  req.onStdoutChunk?.(
                    '{"type":"item.completed","item":{"type":"agent_message","text":"pg18-mid-commit-body"}}\n{"type":"turn.completed"}\n',
                  );
                  return {
                    exitCode: 0,
                    stdout: '',
                    stderr: '',
                    durationMs: 10,
                    sandboxed: true,
                    sandboxMechanism: 'darwin_seatbelt',
                    sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
                    sandboxProfileDigest: 'a'.repeat(64),
                  };
                },
              },
            });
            const liveCookie = await loginCookie('approver_a');
            const liveConv = await createConv(liveCookie, {
              opportunityId: 'opp_alpha_001',
              executionMode: 'byos_internal_self_use',
              byosClient: 'codex',
              title: 'R5 Live PG18 Deferred COMMIT Cancel',
            });

            // Hold advisory lock on 2nd connection so writer's COMMIT blocks on advisory wait!
            await lockClient.query('SELECT pg_advisory_lock($1)', [lockKey]);
            const liveTurnP = postMessages(
              makeReq(`/api/v1/conversations/${liveConv.conversationId}/messages`, {
                method: 'POST',
                cookie: liveCookie,
                headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-r5-pg18' },
                body: { content: 'deferred commit trigger test' },
              }),
              { params: Promise.resolve({ id: liveConv.conversationId }) },
            );

            // Wait until PG writer is actively blocked in COMMIT!
            const waitDeadline = Date.now() + 5_000;
            let sawBlockedCommit = false;
            while (Date.now() < waitDeadline) {
              const act = await readerPool.query<{ query: string }>(
                `SELECT query FROM pg_stat_activity WHERE state = 'active' AND query = 'COMMIT'`,
              );
              if (act.rows.length > 0) {
                sawBlockedCommit = true;
                break;
              }
              await new Promise((r) => setTimeout(r, 20));
            }
            expect(sawBlockedCommit).toBe(true);

            // Revoke via independent control-worker while PG is blocked in COMMIT!
            const liveAck = await sendControlRevokeRequest(
              { host: ctrl.host, port: ctrl.port, controlAuthToken: ctrl.controlAuthToken },
              {
                commandId: `cmd_r5_live_${crypto.randomBytes(4).toString('hex')}`,
                tenantId: 'tenant_synth_001',
                opportunityId: 'opp_alpha_001',
                partitionKey: 'tenant_synth_001:opp_alpha_001',
                actorId: 'approver_a',
                reason: 'user_stop_or_plan_only',
                tightenOnly: true,
                requestedAt: new Date().toISOString(),
              },
            );
            expect(liveAck.ok).toBe(true);

            // pg_cancel_backend cancels COMMIT even while lockClient still holds advisory lock!
            const liveTurnRes = await liveTurnP;
            await lockClient.query('SELECT pg_advisory_unlock($1)', [lockKey]);
            expect(liveTurnRes.status).toBe(409);

            // Independent 2nd PG connection MUST see 0 completed & 1 revoked (0 dual-terminals!)
            const finalRows = await readerPool.query<{
              event_type: string;
              payload: { terminalStatus?: string };
            }>(
              `SELECT event_type, payload FROM audit_events WHERE resource_id = $1`,
              [liveConv.conversationId],
            );
            expect(
              finalRows.rows.filter((r) => r.event_type === 'conversation.turn_executed'),
            ).toHaveLength(0);
            expect(
              finalRows.rows.filter(
                (r) =>
                  r.event_type === 'conversation.turn_revoked' &&
                  r.payload?.terminalStatus === 'revoked',
              ),
            ).toHaveLength(1);
            }
          } finally {
            await lockClient.query('SELECT pg_advisory_unlock_all()').catch(() => {});
            lockClient.release();
            await adminPool
              .query(
                `DROP TRIGGER IF EXISTS trg_r5_hold_commit ON audit_events;
                 DROP FUNCTION IF EXISTS trg_r5_hold_commit_fn();`,
              )
              .catch(() => {});
            await adminPool.end();
            await readerPool.end();
          }
        }
      } finally {
        await stopRuntimeControlPlane();
      }
    }
  }, 20_000);

  it('R6 P0-1 + P1-1 + P1-2 + P1-3 + P1-5 + P1-6 + P2-1 + P2-2 + P2-3 + P2-5: covers server channel guard, replay-only in-flight 409, timeout unknown 503, pendingTerminalAudits, pre-SSE 503, CORS headers, and live PG18 ACK+0ms/pool-saturation+pg_sleep+3-variant ON CONFLICT', async () => {
    const { POST: postSession } = await import('../../../app/api/v1/session/route');
    const { createRevocationSplitProxy } = await import('@/http/reverse-proxy');

    // === 1. [P0-1] Server-side session channel mismatch guard ===
    const rt = resetRuntimeState();
    let transportRuns = 0;
    rt.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: false,
        binaryPaths: { codex: '/usr/bin/true' },
        transport: async () => {
          transportRuns += 1;
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'OK' } }),
            stderr: '',
            durationMs: 5,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'a'.repeat(64),
          };
        },
      },
    });
    const cookie = await loginCookie('approver_a');
    const conv = await createConv(cookie, {
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      title: 'R6 Server Session Channel Guard',
    });

    // Switch signed session explicitly to n1x_vllm via POST /api/v1/session!
    const switchRes = await postSession(
      makeReq('/api/v1/session', {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-r6-sw' },
        body: {
          action: 'switch_execution_mode',
          executionMode: 'n1x_vllm',
          reauthConfirmed: true,
        },
      }),
    );
    expect(switchRes.status).toBe(200);

    // Stale BYOS POST /messages MUST be rejected 409 SESSION_CHANNEL_MISMATCH with 0 transport runs!
    const staleByosRes = await postMessages(
      makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-r6-stale' },
        body: {
          content: 'stale byos after n1x switch',
          expectedExecutionMode: 'byos_internal_self_use',
        },
      }),
      { params: Promise.resolve({ id: conv.conversationId }) },
    );
    expect(staleByosRes.status).toBe(409);
    expect(staleByosRes.headers.get('x-opcorbit-error-reason')).toBe(
      'SESSION_CHANNEL_MISMATCH',
    );
    const staleJson = (await staleByosRes.json()) as { executionOutcome?: string };
    expect(staleJson.executionOutcome).toBe('not_executed');
    expect(transportRuns).toBe(0);

    // === 2. [P1-5] + [P1-6]: In-flight replay-only -> 409 IDEMPOTENCY_IN_FLIGHT -> timeout 503 unknown -> 409 IDEMPOTENCY_OUTCOME_UNKNOWN ===
    const rt2 = resetRuntimeState();
    let timeoutTransportCount = 0;
    let releaseTimeoutTurn!: () => void;
    const timeoutGate = new Promise<void>((r) => {
      releaseTimeoutTurn = r;
    });
    rt2.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: false,
        binaryPaths: { codex: '/usr/bin/true' },
        transport: async () => {
          timeoutTransportCount += 1;
          await timeoutGate;
          throw new ByosTimeoutError('codex', {
            durationMs: 90_000,
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'b'.repeat(64),
          });
        },
      },
    });
    const cookie2 = await loginCookie('approver_a');
    const conv2 = await createConv(cookie2, {
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      title: 'R6 In-Flight & Timeout Unknown',
    });

    const firstTurnP = postMessages(
      makeReq(`/api/v1/conversations/${conv2.conversationId}/messages`, {
        method: 'POST',
        cookie: cookie2,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem-r6-fly',
          'x-operation-id': 'op-r6-fly1',
        },
        body: { content: 'in flight turn' },
      }),
      { params: Promise.resolve({ id: conv2.conversationId }) },
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(timeoutTransportCount).toBe(1);

    // Replay-only probe while first turn is STILL in flight MUST return 409 IDEMPOTENCY_IN_FLIGHT (NOT 404!)
    const inFlightProbeRes = await postMessages(
      makeReq(`/api/v1/conversations/${conv2.conversationId}/messages`, {
        method: 'POST',
        cookie: cookie2,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem-r6-fly',
          'x-operation-id': 'op-r6-fly1',
          'x-idempotency-replay-only': '1',
        },
        body: { content: 'in flight turn' },
      }),
      { params: Promise.resolve({ id: conv2.conversationId }) },
    );
    expect(inFlightProbeRes.status).toBe(409);
    expect(inFlightProbeRes.headers.get('x-opcorbit-error-reason')).toBe(
      'IDEMPOTENCY_IN_FLIGHT',
    );
    const inFlightJson = (await inFlightProbeRes.json()) as {
      executionOutcome?: string;
    };
    expect(inFlightJson.executionOutcome).toBe('unknown');

    // Release first turn to time out -> 503 with executionOutcome='unknown'
    releaseTimeoutTurn();
    const timedOutRes = await firstTurnP;
    expect(timedOutRes.status).toBe(503);
    expect(timedOutRes.headers.get('x-opcorbit-error-reason')).toBe(
      'BYOS_EXECUTION_TIMEOUT',
    );
    const timedOutJson = (await timedOutRes.json()) as {
      executionOutcome?: string;
    };
    expect(timedOutJson.executionOutcome).toBe('unknown');

    // Subsequent replay-only probe MUST return 409 IDEMPOTENCY_OUTCOME_UNKNOWN (still total calls === 1!)
    const afterTimeoutProbe = await postMessages(
      makeReq(`/api/v1/conversations/${conv2.conversationId}/messages`, {
        method: 'POST',
        cookie: cookie2,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem-r6-fly',
          'x-operation-id': 'op-r6-fly1',
          'x-idempotency-replay-only': '1',
        },
        body: { content: 'in flight turn' },
      }),
      { params: Promise.resolve({ id: conv2.conversationId }) },
    );
    expect(afterTimeoutProbe.status).toBe(409);
    expect(afterTimeoutProbe.headers.get('x-opcorbit-error-reason')).toBe(
      'IDEMPOTENCY_OUTCOME_UNKNOWN',
    );
    expect(timeoutTransportCount).toBe(1);

    // === 3. [P2-1] Revocation audit failure queues into pendingTerminalAudits with modelCallsExecuted=1 & upstreamInvocationStarted=true ===
    let rejectRevokedWrite = false;
    const mockP21Pool = {
      query: async (sql: string, params?: unknown[]) => {
        if (
          rejectRevokedWrite &&
          sql.includes('INSERT INTO audit_events') &&
          params?.[3] === 'conversation.turn_revoked'
        ) {
          throw new Error('simulated pg turn_revoked rejection');
        }
        return { rows: [{ id: params?.[0] ?? 'aud_1' }], rowCount: 1 };
      },
    } as unknown as import('pg').Pool;
    const rtP21 = resetRuntimeState({
      pgHooks: { appPool: mockP21Pool },
    });
    const cookieP21 = await loginCookie('approver_a');
    const convP21 = await createConv(cookieP21, {
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      title: 'R6 P2-1 Pending Terminal Queue',
    });
    rtP21.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: false,
        binaryPaths: { codex: '/usr/bin/true' },
        transport: async () => {
          // Revoke right after upstream invocation started & force turn_revoked DB write failure
          rtP21.controlPlane.bumpControlEpoch('tenant_synth_001', 'opp_alpha_001');
          rejectRevokedWrite = true;
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'LATE' } }),
            stderr: '',
            durationMs: 5,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'c'.repeat(64),
          };
        },
      },
    });
    const p21Res = await postMessages(
      makeReq(`/api/v1/conversations/${convP21.conversationId}/messages`, {
        method: 'POST',
        cookie: cookieP21,
        headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-r6-p21' },
        body: { content: 'p2-1 pending terminal check' },
      }),
      { params: Promise.resolve({ id: convP21.conversationId }) },
    );
    expect(p21Res.status).toBe(409);
    expect(rtP21.pendingTerminalAudits.length).toBeGreaterThanOrEqual(1);
    const queuedRev = rtP21.pendingTerminalAudits.at(-1)!;
    expect(queuedRev.event.action).toBe('turn_revoked');
    expect(queuedRev.event.upstreamInvocationStarted).toBe(true);
    expect(queuedRev.event.modelCallsExecuted).toBe(1);
    expect(queuedRev.event.businessCommitted).toBe(false);

    // === 4. [P2-2] Pre-SSE `turn_attempted` DB rejection returns HTTP 503 JSON (NOT 200 text/event-stream!) ===
    let sseTransportCalled = 0;
    const mockRejectAttemptPool = {
      query: async (sql: string, params?: unknown[]) => {
        if (
          sql.includes('INSERT INTO audit_events') &&
          params?.[3] === 'conversation.turn_attempted'
        ) {
          throw new Error('simulated attempted reject');
        }
        return { rows: [{ id: params?.[0] ?? 'aud_1' }], rowCount: 1 };
      },
    } as unknown as import('pg').Pool;
    const rtP22 = resetRuntimeState({
      pgHooks: { appPool: mockRejectAttemptPool },
    });
    rtP22.conversations.configureExecution({
      byos: {
        allowLocalCli: true,
        allowOfficialCliRuntime: false,
        binaryPaths: { codex: '/usr/bin/true' },
        transport: async () => {
          sseTransportCalled += 1;
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 1,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'd'.repeat(64),
          };
        },
      },
    });
    const cookieP22 = await loginCookie('approver_a');
    const convP22 = await createConv(cookieP22, {
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      title: 'R6 P2-2 Pre-SSE 503',
    });
    const sseRejectRes = await postMessages(
      makeReq(`/api/v1/conversations/${convP22.conversationId}/messages?stream=1`, {
        method: 'POST',
        cookie: cookieP22,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'idem-r6-p22',
          accept: 'text/event-stream',
        },
        body: { content: 'sse pre-attempt reject' },
      }),
      { params: Promise.resolve({ id: convP22.conversationId }) },
    );
    expect(sseRejectRes.status).toBe(503);
    expect(sseRejectRes.headers.get('content-type') ?? '').toContain('application/json');
    expect(sseTransportCalled).toBe(0);

    // === 5. [P2-3] Pre-codesign non-Codex filter rejects unpinned /usr/bin/true cleanly ===
    const trueAdm = await verifyOfficialCliAdmission('codex', {
      ...process.env,
      OPCORBIT_BYOS_LOCAL_CLI: '1',
      OPCORBIT_PUBLIC_BIND_HOST: '127.0.0.1',
      OPCORBIT_BYOS_CODEX_BIN: '/usr/bin/true',
      OPCORBIT_BYOS_CODEX_SHA256: '',
    });
    expect(trueAdm.allowed).toBe(false);
    expect(trueAdm.errorCode).toBe('UNTRUSTED_BINARY_PUBLISHER_IDENTITY');

    // === 6. [P2-5] Reverse-proxy CORS allows X-Idempotency-Replay-Only & exposes recovery headers ===
    const proxy = createRevocationSplitProxy({
      appTarget: { host: '127.0.0.1', port: 1 },
      controlTarget: { host: '127.0.0.1', port: 1 },
      sessionAuthSecret: 'cors-test-'.repeat(4),
    });
    const proxyInfo = await proxy.start(0, '127.0.0.1');
    try {
      for (const origin of [
        'tauri://localhost',
        'http://tauri.localhost',
        'https://tauri.localhost',
      ]) {
        const preflight = await fetch(`${proxyInfo.baseUrl}/api/v1/conversations/c1/messages`, {
          method: 'OPTIONS',
          headers: {
            Origin: origin,
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'Authorization, Content-Type, If-Match, Idempotency-Key, X-Idempotency-Replay-Only',
          },
        });
        expect(preflight.status).toBe(204);
        const allowHeaders = (preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase();
        const exposeHeaders = (preflight.headers.get('access-control-expose-headers') ?? '').toLowerCase();
        expect(allowHeaders).toContain('x-idempotency-replay-only');
        expect(exposeHeaders).toContain('x-idempotency-replayed');
        expect(exposeHeaders).toContain('x-opcorbit-error-reason');
        expect(exposeHeaders).toContain('x-opcorbit-execution-outcome');
      }
    } finally {
      await proxy.close();
    }

    // === 7. Live PG18 [P1-1] + [P1-2] + [P1-3]: ACK+0ms unlock, 11/12 pool saturation + queued pg_sleep 0 mis-cancels, and 3-variant ON CONFLICT ===
    const liveDbUrl = String(process.env.DATABASE_URL_TEST ?? '').trim();
    if (liveDbUrl) {
      const { Pool: PgPool } = await import('pg');
      const { createAppPool } = await import('@db/pools');
      const liveAppPool = createAppPool({ DATABASE_URL: liveDbUrl });
      const readerPool = new PgPool({ connectionString: liveDbUrl, max: 4 });
      const lockClient = await readerPool.connect();
      const satClients: Array<import('pg').PoolClient> = [];
      const lockKey = 77889922;
      const holderPid = (await lockClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      const blockedCommit = `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'active' AND query = 'COMMIT'
          AND $1::integer = ANY (pg_blocking_pids(pid))`;

      const ctrl = await ensureControlPlaneStarted({
        bindHost: '127.0.0.1',
        bindPort: 0,
        controlAuthToken: 'r6-live-ctrl-token',
      });
      try {
        const rtLive = resetRuntimeState({
          pgHooks: { appPool: liveAppPool },
        });
        const actorInfo = rtLive.getActor('approver_a')!;
        // Seed synthetic tenant & actor FK rows once on the fresh live PG18 DB (since liveAppPool is explicit)
        await readerPool.query(
          `INSERT INTO tenants (id, display_name, sme_single_person_mode_enabled, default_execution_mode)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO NOTHING`,
          [
            rtLive.tenant.tenantId,
            rtLive.tenant.displayName,
            rtLive.tenant.smeSinglePersonModeEnabled,
            rtLive.tenant.defaultExecutionMode,
          ],
        );
        await readerPool.query(
          `INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids, active)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)
           ON CONFLICT (id) DO NOTHING`,
          [
            actorInfo.actorId,
            actorInfo.tenantId,
            actorInfo.displayName,
            actorInfo.role,
            JSON.stringify(actorInfo.allowedProjectIds),
            actorInfo.active,
          ],
        );

        // [P1-3] Same-resource different execution_mode & mutated payload.operationId collision MUST fail 503!
        const liveCookie = await loginCookie('approver_a');
        const convP13 = await createConv(liveCookie, {
          opportunityId: 'opp_alpha_001',
          executionMode: 'byos_internal_self_use',
          byosClient: 'codex',
          title: 'R6 P1-3 Strict 0-Row Conflict',
        });
        // Seed a conflicting row with SAME resource_id & event_type but DIFFERENT execution_mode ('byok')
        const conflictId = `aud_r6_conf_${crypto.randomBytes(4).toString('hex')}`;
        await readerPool.query(
          `INSERT INTO audit_events (
             id, tenant_id, actor_id, event_type, resource_type, resource_id,
             execution_mode, internal_self_use_notice, retry_interception_supported,
             external_customer_delivery_blocked, policy_epoch, control_epoch, payload, created_at
           ) VALUES ($1,$2,$3,'conversation.mode_preselected','conversation',$4,'byok',NULL,true,false,1,1,$5::jsonb,NOW())`,
          [
            conflictId,
            'tenant_synth_001',
            'approver_a',
            convP13.conversationId,
            JSON.stringify({
              action: 'mode_preselected',
              conversationId: convP13.conversationId,
              executionMode: 'byok',
              operationId: 'op_other_conflict',
              modelCallsExecuted: 0,
            }),
          ],
        );
        // Verify direct duplicate-id write with mismatched execution_mode throws AUDIT_PERSISTENCE_FAILED (503)
        let conflictErrCode: string | null = null;
        try {
          await rtLive.conversations.persistLifecycleAuditEvent(
            'tenant_synth_001',
            'approver_a',
            convP13.conversationId,
            {
              auditEventId: conflictId,
              tenantId: 'tenant_synth_001',
              actorId: 'approver_a',
              conversationId: convP13.conversationId,
              action: 'mode_preselected',
              executionMode: 'n1x_vllm',
              byosClient: null,
              selectedModelId: 'n1x-private-vllm-qwen3-coder',
              internalSelfUseNotice: null,
              retryInterceptionSupported: true,
              retryInterceptionGuaranteed: true,
              externalCustomerDeliveryBlocked: false,
              policyEpoch: 1,
              controlEpoch: 1,
              modelCallsExecuted: 0,
              operationId: 'op_my_preselect',
              recordedAt: new Date().toISOString(),
            },
          );
        } catch (err) {
          conflictErrCode =
            err instanceof Error && 'code' in err
              ? String((err as { code?: unknown }).code)
              : null;
        }
        expect(conflictErrCode).toBe('AUDIT_PERSISTENCE_FAILED');

        // Install deferred constraint trigger for [P1-1] & [P1-2] stress proofs
        let triggerInstalled = false;
        try {
          await readerPool.query(`
            CREATE OR REPLACE FUNCTION trg_r6_hold_commit_fn() RETURNS trigger AS $$
            BEGIN
              IF NEW.event_type IN ('conversation.turn_executed') THEN
                PERFORM pg_advisory_xact_lock(${lockKey});
              END IF;
              RETURN NEW;
            END;
            $$ LANGUAGE plpgsql;
            DROP TRIGGER IF EXISTS trg_r6_hold_commit ON audit_events;
            CREATE CONSTRAINT TRIGGER trg_r6_hold_commit
              AFTER INSERT ON audit_events
              DEFERRABLE INITIALLY DEFERRED
              FOR EACH ROW EXECUTE FUNCTION trg_r6_hold_commit_fn();
          `);
          triggerInstalled = true;
        } catch {
          triggerInstalled = false;
        }

        expect(triggerInstalled).toBe(true);
        if (triggerInstalled) {
          rtLive.conversations.configureExecution({
            byos: {
              allowLocalCli: true,
              allowOfficialCliRuntime: false,
              binaryPaths: { codex: '/usr/bin/true' },
              transport: async () => ({
                exitCode: 0,
                stdout:
                  JSON.stringify({
                    type: 'item.completed',
                    item: { type: 'agent_message', text: 'SHOULD_ROLLBACK_ON_ACK_0MS' },
                  }) +
                  '\n' +
                  JSON.stringify({
                    type: 'turn.completed',
                    usage: { input_tokens: 10, output_tokens: 10 },
                  }) +
                  '\n',
                stderr: '',
                durationMs: 5,
                sandboxed: true,
                sandboxMechanism: 'darwin_seatbelt',
                sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
                sandboxProfileDigest: 'e'.repeat(64),
              }),
            },
          });

          // [P1-1] Group A: ACK + 0ms IMMEDIATE unlock!
          const convAck0 = await createConv(liveCookie, {
            opportunityId: 'opp_alpha_001',
            executionMode: 'byos_internal_self_use',
            byosClient: 'codex',
            title: 'R6 P1-1 ACK+0ms Unlock',
          });
          await lockClient.query('SELECT pg_advisory_lock($1)', [lockKey]);
          const turnAck0P = postMessages(
            makeReq(`/api/v1/conversations/${convAck0.conversationId}/messages`, {
              method: 'POST',
              cookie: liveCookie,
              headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-r6-ack0' },
              body: { content: 'ack 0ms immediate unlock test' },
            }),
            { params: Promise.resolve({ id: convAck0.conversationId }) },
          );
          const d1 = Date.now() + 5_000;
          let sawCommit1 = false;
          while (Date.now() < d1) {
            const act = await readerPool.query(
              blockedCommit, [holderPid],
            );
            if (act.rows.length > 0) {
              sawCommit1 = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 15));
          }
          expect(sawCommit1).toBe(true);
          const ack0 = await sendControlRevokeRequest(
            { host: ctrl.host, port: ctrl.port, controlAuthToken: ctrl.controlAuthToken },
            {
              commandId: `cmd_r6_ack0_${crypto.randomBytes(4).toString('hex')}`,
              tenantId: 'tenant_synth_001',
              opportunityId: 'opp_alpha_001',
              partitionKey: 'tenant_synth_001:opp_alpha_001',
              actorId: 'approver_a',
              reason: 'user_stop_or_plan_only',
              tightenOnly: true,
              requestedAt: new Date().toISOString(),
            },
          );
          expect(ack0.ok).toBe(true);
          // Immediately unlock 0ms after ACK!
          await lockClient.query('SELECT pg_advisory_unlock($1)', [lockKey]);
          const turnAck0Res = await turnAck0P;
          expect(
            turnAck0Res.status,
            await turnAck0Res.clone().text(),
          ).toBe(409);
          const rowsAck0 = await readerPool.query<{ event_type: string }>(
            `SELECT event_type FROM audit_events WHERE resource_id = $1`,
            [convAck0.conversationId],
          );
          expect(
            rowsAck0.rows.filter((r) => r.event_type === 'conversation.turn_executed'),
          ).toHaveLength(0);
          expect(
            rowsAck0.rows.filter((r) => r.event_type === 'conversation.turn_revoked'),
          ).toHaveLength(1);

          // [P1-1] + [P1-2] Group B: Occupy 11/12 business appPool slots + queue independent `SELECT pg_sleep(0.25)` + revoke!
          const freshCookieB = await loginCookie('approver_a');
          const convSat = await createConv(freshCookieB, {
            opportunityId: 'opp_alpha_001',
            executionMode: 'byos_internal_self_use',
            byosClient: 'codex',
            title: 'R6 P1-1+P1-2 Saturated Pool + pg_sleep',
          });
          // Occupy 11 of 12 slots on liveAppPool
          for (let i = 0; i < 11; i += 1) {
            satClients.push(await liveAppPool.connect());
          }
          await lockClient.query('SELECT pg_advisory_lock($1)', [lockKey]);
          const turnSatP = postMessages(
            makeReq(`/api/v1/conversations/${convSat.conversationId}/messages`, {
              method: 'POST',
              cookie: freshCookieB,
              headers: { 'if-match': '"v1"', 'idempotency-key': 'idem-r6-sat' },
              body: { content: 'saturated pool + pg_sleep test' },
            }),
            { params: Promise.resolve({ id: convSat.conversationId }) },
          );
          const d2 = Date.now() + 5_000;
          let sawCommit2 = false;
          while (Date.now() < d2) {
            const act = await readerPool.query(
              blockedCommit, [holderPid],
            );
            if (act.rows.length > 0) {
              sawCommit2 = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 15));
          }
          expect(sawCommit2).toBe(true);
          // Queue independent sibling query on the saturated 12-slot appPool!
          const siblingSleepP = liveAppPool.query<{ ok: number }>(
            'SELECT 1 AS ok FROM pg_sleep(0.25)',
          );
          const ackSat = await sendControlRevokeRequest(
            { host: ctrl.host, port: ctrl.port, controlAuthToken: ctrl.controlAuthToken },
            {
              commandId: `cmd_r6_sat_${crypto.randomBytes(4).toString('hex')}`,
              tenantId: 'tenant_synth_001',
              opportunityId: 'opp_alpha_001',
              partitionKey: 'tenant_synth_001:opp_alpha_001',
              actorId: 'approver_a',
              reason: 'user_stop_or_plan_only',
              tightenOnly: true,
              requestedAt: new Date().toISOString(),
            },
          );
          expect(ackSat.ok).toBe(true);
          // Release clients held by the fixture before the terminal audit needs a pool slot.
          // The sibling was queued while COMMIT was blocked and all 12 slots were occupied.
          for (const c of satClients.splice(0)) c.release();
          await lockClient.query('SELECT pg_advisory_unlock($1)', [lockKey]);
          const [turnSatRes, siblingRes] = await Promise.all([
            turnSatP,
            siblingSleepP,
          ]);
          expect(turnSatRes.status).toBe(409);
          // [P1-2]: Sibling query MUST complete cleanly with 0 `57014` mis-cancellations!
          expect(siblingRes.rows[0]?.ok).toBe(1);
          const rowsSat = await readerPool.query<{ event_type: string }>(
            `SELECT event_type FROM audit_events WHERE resource_id = $1`,
            [convSat.conversationId],
          );
          expect(
            rowsSat.rows.filter((r) => r.event_type === 'conversation.turn_executed'),
          ).toHaveLength(0);
          expect(
            rowsSat.rows.filter((r) => r.event_type === 'conversation.turn_revoked'),
            JSON.stringify({ response: await turnSatRes.clone().json(),
              pending: rtLive.pendingTerminalAudits.filter(({ event }) => event.conversationId === convSat.conversationId) }),
          ).toHaveLength(1);
        }
      } finally {
        for (const c of satClients.splice(0)) {
          c.release();
        }
        await lockClient.query('SELECT pg_advisory_unlock_all()').catch(() => {});
        lockClient.release();
        await readerPool
          .query(
            `DROP TRIGGER IF EXISTS trg_r6_hold_commit ON audit_events;
             DROP FUNCTION IF EXISTS trg_r6_hold_commit_fn();`,
          )
          .catch(() => {});
        await liveAppPool.end().catch(() => {});
        await readerPool.end().catch(() => {});
        await stopRuntimeControlPlane();
      }
    }
  }, 30_000);

  // =========================================================================
  // R7 Final 3-Item Micro-Fix Verification:
  //   1. [P1-3] ON CONFLICT DO NOTHING 0-row verification checks ALL immutable columns + full canonical JSONB payload
  //             (ticketId, upstreamInvocationStarted, businessCommitted, missing key vs false/null) across BYOS/BYOK/N1X
  //   2. [P2-1] BYOK post-sandbox revocation & abort propagate upstreamInvocationStarted=true, modelCallsExecuted=1,
  //             businessCommitted=false, and consumed ticketId to BOTH DB audit and pendingTerminalAudits queue
  //   3. [P2-4] Both direct entrypoints (start-serving.mjs & start-byos-local.mjs) return exit code 1 (NOT 0)
  //             when ready-state shutdown fails with CHILD_EXIT_UNCONFIRMED_AFTER_SIGKILL, while cleaning 0600 creds
  // =========================================================================
  it('R7 P1-3 + P2-1 + P2-4: full canonical JSONB audit equality, BYOK post-sandbox facts, and ready-state non-zero direct-entry exit', async () => {
    using sandboxFixture = process.platform === 'linux' ? fixtureSandboxCompletion() : undefined;
    const byokSseBytes = Buffer.from(
      `data: ${JSON.stringify({
        seq: 0,
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_r7_byok_01',
                  function: {
                    name: 'verify_opportunity',
                    arguments: '{"opportunityId":"opp_alpha_001"}',
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      })}\n\ndata: [DONE]\n\n`,
      'utf8',
    );
    const n1xJsonBytes = new TextEncoder().encode(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'N1X R7 verification',
              tool_calls: [
                {
                  id: 'call_r7_n1x_01',
                  type: 'function',
                  function: {
                    name: 'verify_opportunity',
                    arguments: '{"opportunityId":"opp_alpha_001"}',
                  },
                },
              ],
            },
          },
        ],
      }),
    );

    // === 1. [P2-1] BYOK post-sandbox revocation & abort -> normal DB write AND DB-rejected pendingTerminalAudits ===
    for (const scenario of [
      { kind: 'revoked' as const, rejectDb: false },
      { kind: 'revoked' as const, rejectDb: true },
      { kind: 'aborted' as const, rejectDb: false },
      { kind: 'aborted' as const, rejectDb: true },
    ]) {
      const recordedPayloads: Array<{
        eventType: string;
        payload: Record<string, unknown>;
      }> = [];
      const mockP21Pool = {
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes('INSERT INTO audit_events')) {
            const eventType = String(params?.[3] ?? '');
            if (
              scenario.rejectDb &&
              (eventType === 'conversation.turn_revoked' ||
                eventType === 'conversation.turn_aborted')
            ) {
              throw new Error(`simulated db reject for ${eventType}`);
            }
            const parsedPayload =
              typeof params?.[11] === 'string'
                ? (JSON.parse(params[11]) as Record<string, unknown>)
                : {};
            recordedPayloads.push({ eventType, payload: parsedPayload });
          }
          return { rows: [{ id: params?.[0] ?? 'aud_r7_p21' }], rowCount: 1 };
        },
      } as unknown as import('pg').Pool;

      const rt = resetRuntimeState({ pgHooks: { appPool: mockP21Pool } });
      const cookie = await loginCookie('approver_a');
      const conv = await createConv(cookie, {
        opportunityId: 'opp_alpha_001',
        executionMode: 'byok',
        title: `R7 P2-1 BYOK ${scenario.kind} rejectDb=${String(scenario.rejectDb)}`,
      });

      const ac = new AbortController();
      let byokTransportDone = false;
      let postTransportRevChecks = 0;
      const origAssert = rt.controlPlane.assertExactPartitionNotRevokedSync!.bind(
        rt.controlPlane,
      );
      rt.controlPlane.assertExactPartitionNotRevokedSync = (
        tenantId,
        opportunityId,
        expected,
      ) => {
        if (byokTransportDone) {
          postTransportRevChecks += 1;
          // Call #1 after transport = midRev; Call #2 = ticketGuard.consumeTicket; Call #3 = post-sandbox postRev!
          if (scenario.kind === 'aborted' && postTransportRevChecks === 2) {
            setTimeout(() => ac.abort(), 5);
          }
          if (scenario.kind === 'revoked' && postTransportRevChecks === 3) {
            rt.controlPlane.bumpControlEpoch(tenantId, opportunityId);
          }
        }
        return origAssert(tenantId, opportunityId, expected);
      };

      rt.conversations.configureExecution({
        byok: {
          endpointUrl: 'https://byok.r7.invalid/v1/chat/completions',
          apiKey: 'r7-byok-key',
          transport: async () => {
            byokTransportDone = true;
            return new Uint8Array(byokSseBytes);
          },
        },
      });

      const res = await postMessages(
        makeReq(`/api/v1/conversations/${conv.conversationId}/messages`, {
          method: 'POST',
          cookie,
          signal: ac.signal,
          headers: {
            'if-match': '"v1"',
            'idempotency-key': `idem-r7-p21-${scenario.kind}-${String(scenario.rejectDb)}`,
          },
          body: { content: 'R7 BYOK post-sandbox fact check' },
        }),
        { params: Promise.resolve({ id: conv.conversationId }) },
      );
      expect(res.status, await res.clone().text()).toBe(409);
      const threadAfter = rt.conversations.getConversation(
        'tenant_synth_001',
        'approver_a',
        conv.conversationId,
      )!;
      expect(threadAfter.version).toBe(1);
      expect(threadAfter.messages).toHaveLength(0);

      const expectedEventType =
        scenario.kind === 'revoked'
          ? 'conversation.turn_revoked'
          : 'conversation.turn_aborted';

      if (scenario.rejectDb) {
        expect(rt.pendingTerminalAudits.length).toBeGreaterThanOrEqual(1);
        const queued = rt.pendingTerminalAudits.at(-1)!.event;
        expect(`conversation.${queued.action}`).toBe(expectedEventType);
        expect(queued.modelCallsExecuted).toBe(1);
        expect(queued.upstreamInvocationStarted).toBe(true);
        expect(queued.businessCommitted).toBe(false);
        expect(typeof queued.ticketId).toBe('string');
        expect(queued.ticketId).toMatch(/^tkt_/);
      } else {
        const termRow = recordedPayloads.find(
          (r) => r.eventType === expectedEventType,
        );
        expect(termRow).toBeDefined();
        expect(termRow!.payload.modelCallsExecuted).toBe(1);
        expect(termRow!.payload.upstreamInvocationStarted).toBe(true);
        expect(termRow!.payload.businessCommitted).toBe(false);
        expect(typeof termRow!.payload.ticketId).toBe('string');
        expect(String(termRow!.payload.ticketId)).toMatch(/^tkt_/);
      }
    }

    // === 2. [P1-3] ON CONFLICT DO NOTHING 0-row check: mock-pool unit check (No-DB) + Live PG18 3-channel 6-variant matrix ===
    type MutateVariant =
      | 'identical'
      | 'operationId'
      | 'ticketId'
      | 'upstreamInvocationStarted'
      | 'businessCommitted'
      | 'missingKey';

    const mutatePayload = (
      base: Record<string, unknown>,
      variant: MutateVariant,
    ): Record<string, unknown> => {
      const copy: Record<string, unknown> = structuredClone(base);
      if (variant === 'operationId') copy.operationId = 'op_r7_tampered';
      else if (variant === 'ticketId') copy.ticketId = 'tkt_r7_tampered';
      else if (variant === 'upstreamInvocationStarted') {
        copy.upstreamInvocationStarted = false;
      } else if (variant === 'businessCommitted') {
        copy.businessCommitted = false;
      } else if (variant === 'missingKey') {
        delete copy.businessCommitted;
      }
      return copy;
    };

    // 2a. Fast No-DB mock-pool check verifying all 6 variants including missing key vs explicit boolean
    for (const variant of [
      'identical',
      'operationId',
      'ticketId',
      'upstreamInvocationStarted',
      'businessCommitted',
      'missingKey',
    ] as const) {
      let storedRow: Record<string, unknown> | null = null;
      const mockP13Pool = {
        query: async (sql: string, params?: unknown[]) => {
          if (
            sql.includes('INSERT INTO audit_events') &&
            params?.[3] === 'conversation.turn_executed'
          ) {
            const payload = JSON.parse(String(params[11])) as Record<
              string,
              unknown
            >;
            storedRow = {
              id: params[0],
              tenant_id: params[1],
              actor_id: params[2],
              event_type: params[3],
              resource_type: 'conversation',
              resource_id: params[4],
              execution_mode: params[5],
              internal_self_use_notice: params[6],
              retry_interception_supported: params[7],
              external_customer_delivery_blocked: params[8],
              policy_epoch: params[9],
              control_epoch: params[10],
              payload: mutatePayload(payload, variant),
            };
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes('FROM audit_events') && storedRow) {
            return { rows: [storedRow], rowCount: 1 };
          }
          return { rows: [{ id: params?.[0] ?? 'aud_r7_m' }], rowCount: 1 };
        },
      } as unknown as import('pg').Pool;

      const rtM = resetRuntimeState({ pgHooks: { appPool: mockP13Pool } });
      rtM.conversations.configureExecution({
        byos: {
          allowLocalCli: true,
          allowOfficialCliRuntime: false,
          binaryPaths: { codex: '/usr/bin/true' },
          transport: async () => ({
            exitCode: 0,
            stdout:
              JSON.stringify({
                type: 'item.completed',
                item: { type: 'agent_message', text: 'R7_P13_MOCK_OK' },
              }) + '\n{"type":"turn.completed"}\n',
            stderr: '',
            durationMs: 4,
            sandboxed: true,
            sandboxMechanism: 'darwin_seatbelt',
            sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
            sandboxProfileDigest: 'a'.repeat(64),
          }),
        },
      });
      const cookieM = await loginCookie('approver_a');
      const convM = await createConv(cookieM, {
        opportunityId: 'opp_alpha_001',
        executionMode: 'byos_internal_self_use',
        byosClient: 'codex',
        title: `R7 P1-3 Mock ${variant}`,
      });
      const resM = await postMessages(
        makeReq(`/api/v1/conversations/${convM.conversationId}/messages`, {
          method: 'POST',
          cookie: cookieM,
          headers: {
            'if-match': '"v1"',
            'idempotency-key': `idem-r7-m-${variant}`,
            'x-operation-id': `op-r7-m-${variant}`,
          },
          body: { content: `mock variant ${variant}` },
        }),
        { params: Promise.resolve({ id: convM.conversationId }) },
      );
      const threadM = rtM.conversations.getConversation(
        'tenant_synth_001',
        'approver_a',
        convM.conversationId,
      )!;
      if (variant === 'identical') {
        expect(resM.status).toBe(201);
        expect(threadM.version).toBe(2);
        expect(threadM.messages).toHaveLength(2);
      } else {
        expect(resM.status).toBe(503);
        expect(threadM.version).toBe(1);
        expect(threadM.messages).toHaveLength(0);
      }
    }

    // 2b. Live PG18 full 3-channel (BYOS / BYOK / N1X) × 6-variant matrix (1 positive + 5 negative)
    const liveDbUrl = String(process.env.DATABASE_URL_TEST ?? '').trim();
    if (liveDbUrl) {
      const { Pool: PgPool } = await import('pg');
      const { createAppPool } = await import('@db/pools');
      const liveAppPool = createAppPool({ DATABASE_URL: liveDbUrl });
      const readerPool = new PgPool({ connectionString: liveDbUrl, max: 4 });
      let activeVariant: MutateVariant | null = null;
      const wrappedClients = new WeakSet<object>();
      const origConnect = liveAppPool.connect.bind(liveAppPool);
      const wrappedPool = new Proxy(liveAppPool, {
        get(target, prop) {
          if (prop === 'connect') {
            return async () => {
              const client = await origConnect();
              if (!wrappedClients.has(client)) {
                wrappedClients.add(client);
                const origQuery = client.query.bind(client);
                (client as { query: typeof client.query }).query = (async (
                  ...args: unknown[]
                ) => {
                  const [sql, params] = args;
                  if (
                    activeVariant !== null &&
                    typeof sql === 'string' &&
                    sql.includes('INSERT INTO audit_events') &&
                    Array.isArray(params) &&
                    params[3] === 'conversation.turn_executed'
                  ) {
                    const payloadObj = JSON.parse(String(params[11])) as Record<
                      string,
                      unknown
                    >;
                    const seededPayload = mutatePayload(
                      payloadObj,
                      activeVariant,
                    );
                    await readerPool.query(
                      `INSERT INTO audit_events (
                         id, tenant_id, actor_id, event_type, resource_type, resource_id,
                         execution_mode, internal_self_use_notice, retry_interception_supported,
                         external_customer_delivery_blocked, policy_epoch, control_epoch, payload, created_at
                       ) VALUES ($1,$2,$3,$4,'conversation',$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)`,
                      [
                        params[0],
                        params[1],
                        params[2],
                        params[3],
                        params[4],
                        params[5],
                        params[6],
                        params[7],
                        params[8],
                        params[9],
                        params[10],
                        JSON.stringify(seededPayload),
                        params[12],
                      ],
                    );
                  }
                  return (origQuery as (...a: unknown[]) => unknown)(...args);
                }) as typeof client.query;
              }
              return client;
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });

      try {
        const rtPg = resetRuntimeState({ pgHooks: { appPool: wrappedPool } });
        const actorInfo = rtPg.getActor('approver_a')!;
        await readerPool.query(
          `INSERT INTO tenants (id, display_name, sme_single_person_mode_enabled, default_execution_mode)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO NOTHING`,
          [
            rtPg.tenant.tenantId,
            rtPg.tenant.displayName,
            rtPg.tenant.smeSinglePersonModeEnabled,
            rtPg.tenant.defaultExecutionMode,
          ],
        );
        await readerPool.query(
          `INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids, active)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)
           ON CONFLICT (id) DO NOTHING`,
          [
            actorInfo.actorId,
            actorInfo.tenantId,
            actorInfo.displayName,
            actorInfo.role,
            JSON.stringify(actorInfo.allowedProjectIds),
            actorInfo.active,
          ],
        );

        rtPg.conversations.configureExecution({
          byos: {
            allowLocalCli: true,
            allowOfficialCliRuntime: false,
            binaryPaths: { codex: '/usr/bin/true' },
            transport: async () => ({
              exitCode: 0,
              stdout:
                JSON.stringify({
                  type: 'item.completed',
                  item: { type: 'agent_message', text: 'R7_LIVE_BYOS_OK' },
                }) + '\n{"type":"turn.completed"}\n',
              stderr: '',
              durationMs: 4,
              sandboxed: true,
              sandboxMechanism: 'darwin_seatbelt',
              sandboxProfileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
              sandboxProfileDigest: 'a'.repeat(64),
            }),
          },
          byok: {
            endpointUrl: 'https://byok.r7.invalid/v1/chat/completions',
            apiKey: 'r7-live-byok-key',
            transport: async () => new Uint8Array(byokSseBytes),
          },
          n1xVllm: {
            endpointUrl: 'http://127.0.0.1:8000/v1/chat/completions',
            serverToolParserName: 'qwen3_hermes_tool_parser',
            responseFormat: 'json',
            transport: async () => new Uint8Array(n1xJsonBytes),
          },
        });

        const pgCookie = await loginCookie('approver_a');
        const modes = [
          { executionMode: 'byos_internal_self_use' as const, byosClient: 'codex' as const },
          { executionMode: 'byok' as const, byosClient: undefined },
          { executionMode: 'n1x_vllm' as const, byosClient: undefined },
        ];
        const variants: MutateVariant[] = [
          'identical',
          'operationId',
          'ticketId',
          'upstreamInvocationStarted',
          'businessCommitted',
          'missingKey',
        ];
        const r7RunId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        for (const modeCfg of modes) {
          for (const variant of variants) {
            activeVariant = null;
            const convPg = await createConv(pgCookie, {
              opportunityId: 'opp_alpha_001',
              executionMode: modeCfg.executionMode,
              byosClient: modeCfg.byosClient,
              title: `R7 PG18 ${r7RunId} ${modeCfg.executionMode} ${variant}`,
            });
            activeVariant = variant;
            const resPg = await postMessages(
              makeReq(`/api/v1/conversations/${convPg.conversationId}/messages`, {
                method: 'POST',
                cookie: pgCookie,
                headers: {
                  'if-match': '"v1"',
                  'idempotency-key': `idem-r7-pg-${r7RunId}-${modeCfg.executionMode}-${variant}`,
                  'x-operation-id': `op-r7-pg-${r7RunId}-${modeCfg.executionMode}-${variant}`,
                },
                body: { content: `PG18 ${modeCfg.executionMode} ${variant}` },
              }),
              { params: Promise.resolve({ id: convPg.conversationId }) },
            );
            activeVariant = null;
            const threadPg = rtPg.conversations.getConversation(
              'tenant_synth_001',
              'approver_a',
              convPg.conversationId,
            )!;
            if (variant === 'identical') {
              expect(
                resPg.status,
                `${modeCfg.executionMode}/${variant} expected 201`,
              ).toBe(201);
              expect(threadPg.version).toBe(2);
              expect(threadPg.messages).toHaveLength(2);
            } else {
              expect(
                resPg.status,
                `${modeCfg.executionMode}/${variant} expected 503`,
              ).toBe(503);
              expect(threadPg.version).toBe(1);
              expect(threadPg.messages).toHaveLength(0);
            }
          }
        }
      } finally {
        activeVariant = null;
        await liveAppPool.end().catch(() => {});
        await readerPool.end().catch(() => {});
      }
    }

    // === 3. [P2-4] Both direct entrypoints (start-serving.mjs & start-byos-local.mjs) return exit 1 when ready-state shutdown fails ===
    const { spawn: spawnChild } = await import('node:child_process');
    const tmpP24Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-r7-p24-'));
    fs.chmodSync(tmpP24Dir, 0o700);
    const mockChildPath = path.join(tmpP24Dir, 'mock-next-stubborn.mjs');
    const preloadPath = path.join(tmpP24Dir, 'preload-p24.mjs');

    fs.writeFileSync(
      mockChildPath,
      `
import http from 'node:http';
const args = process.argv.slice(2);
const portIdx = args.indexOf('-p');
const appPort = Number(args[portIdx + 1]);
const controlPort = Number(process.env.OPCORBIT_CONTROL_PORT);
const byosActive = process.env.OPCORBIT_BYOS_LOCAL_CLI === '1';

const appSrv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, data: { byosLocalCliActive: byosActive } }));
});
const ctrlSrv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});
appSrv.listen(appPort, '127.0.0.1');
ctrlSrv.listen(controlPort, '127.0.0.1');

// Ignore SIGTERM so parent escalates to SIGKILL, then exit cleanly 4.3s later to conclude supervision!
process.on('SIGTERM', () => {
  setTimeout(() => {
    appSrv.close();
    ctrlSrv.close();
    process.exit(0);
  }, 4350);
});
`,
      { mode: 0o600 },
    );

    fs.writeFileSync(
      preloadPath,
      `
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import moduleApi from 'node:module';

const fakeBuildId = path.resolve(process.cwd(), '.next', 'BUILD_ID');
const origExistsSync = fs.existsSync;
fs.existsSync = function patchedExistsSync(p) {
  if (typeof p === 'string' && path.resolve(p) === fakeBuildId) {
    return true;
  }
  return origExistsSync.apply(this, arguments);
};

const origSpawn = childProcess.spawn;
childProcess.spawn = function patchedSpawn(cmd, args, opts) {
  if (typeof cmd === 'string' && cmd.endsWith(path.join('node_modules', '.bin', 'next'))) {
    const child = origSpawn.call(
      this,
      process.execPath,
      [${JSON.stringify(mockChildPath)}, ...(Array.isArray(args) ? args : [])],
      opts,
    );
    const origKill = child.kill.bind(child);
    let failedSigkillOnce = false;
    child.kill = (sig) => {
      if (sig === 'SIGKILL' && !failedSigkillOnce) {
        failedSigkillOnce = true;
        return false;
      }
      return origKill(sig);
    };
    return child;
  }
  return origSpawn.apply(this, arguments);
};

moduleApi.syncBuiltinESMExports();
`,
      { mode: 0o600 },
    );

    const allocateFreePort = () =>
      new Promise<number>((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          srv.close((err) => (err ? reject(err) : resolve(port)));
        });
      });

    const runDirectEntryShutdownCheck = async (
      scriptRel: string,
      readyMarker: string,
      extraEnv: Record<string, string>,
    ) => {
      const publicPort = await allocateFreePort();
      const child = spawnChild(
        process.execPath,
        ['--import', preloadPath, path.resolve(process.cwd(), scriptRel)],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            HOST: '127.0.0.1',
            PORT: String(publicPort),
            OPCORBIT_PUBLIC_BIND_HOST: '127.0.0.1',
            ...extraEnv,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      let sentSigterm = false;
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (!sentSigterm && stdout.includes(readyMarker)) {
          sentSigterm = true;
          child.kill('SIGTERM');
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      const exitResult = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(
            new Error(
              `Direct-entry shutdown timed out for ${scriptRel}: stdout=${stdout} stderr=${stderr}`,
            ),
          );
        }, 18_000);
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });
      return { ...exitResult, stdout, stderr, sentSigterm };
    };

    try {
      const [servingRes, localRes] = await Promise.all([
        runDirectEntryShutdownCheck(
          'scripts/start-serving.mjs',
          '[opcorbit-serving] Split proxy listening on',
          { OPCORBIT_BYOS_LOCAL_CLI: '0' },
        ),
        runDirectEntryShutdownCheck(
          'scripts/start-byos-local.mjs',
          '本机 BYOS 内部自用联调服务已就绪',
          {
            OPCORBIT_BYOS_LOCAL_CLI: '1',
            OPCORBIT_BYOS_CODEX_BIN: '/nonexistent-codex-r7-p24',
            OPCORBIT_ACTOR_PASSCODES_JSON: '',
          },
        ),
      ]);

      expect(servingRes.sentSigterm).toBe(true);
      expect(servingRes.code).toBe(1);
      expect(servingRes.stderr).toContain('CHILD_EXIT_UNCONFIRMED_AFTER_SIGKILL');

      expect(localRes.sentSigterm).toBe(true);
      expect(localRes.code).toBe(1);
      expect(localRes.stderr).toContain('CHILD_EXIT_UNCONFIRMED_AFTER_SIGKILL');

      // Verify 0600 ephemeral credentials file & directory were deleted before exit 1!
      const credMatch = localRes.stdout.match(
        /属主只读凭证文件 \(0600\):\s*(.+)/,
      );
      expect(credMatch).not.toBeNull();
      const credPath = credMatch![1]!.trim();
      expect(fs.existsSync(credPath)).toBe(false);
      expect(fs.existsSync(path.dirname(credPath))).toBe(false);
    } finally {
      fs.rmSync(tmpP24Dir, { recursive: true, force: true });
    }
  }, 35_000);
});
