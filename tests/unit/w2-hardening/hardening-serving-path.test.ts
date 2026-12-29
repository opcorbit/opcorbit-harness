import { SandboxUnsupportedError } from '@/worker/sandbox-profiles';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import { createAppPool } from '@db/pools';
import { sendControlRevokeRequest } from '@/control-plane';
import {
  cleanupIsolatedByosWorkspace,
  createIsolatedByosWorkspace,
  executeRealByosCliTransport,
  scrubByosEnvironment,
} from '@/delegation/common/protocol';
import {
  ConversationDomainError,
  ConversationService,
} from '@/domain/conversations/service';
import { getRuntimeState, resetRuntimeState } from '@/http';
import { signActorAuthToken } from '@/http/auth-context';
import {
  closeCachedAppPool,
  ensureControlPlaneStarted,
  stopRuntimeControlPlane,
} from '@/http/integrated-adapters';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import { POST as postInvalidate } from '../../../app/api/v1/opportunities/[id]/invalidate/route';
import { GET as getSession, POST as postSession } from '../../../app/api/v1/session/route';
import { PATCH as patchWorkItem } from '../../../app/api/v1/work-items/[id]/route';
import { loadPgTestEnv } from '../w1-s2/pg-env';

function detectLivePgAvailable(): boolean {
  try {
    const env = loadPgTestEnv();
    return Boolean(env.DATABASE_URL_TEST);
  } catch {
    return false;
  }
}

const hasLivePg = detectLivePgAvailable();

function req(
  urlPath: string,
  opts: {
    method?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Request {
  const headers = new Headers(opts.headers);
  if (opts.cookie) headers.set('cookie', opts.cookie);
  if (opts.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`https://opcorbit.local${urlPath}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

async function loginCookie(actorId: string): Promise<string> {
  const res = await postSession(
    req('/api/v1/session', {
      method: 'POST',
      body: { actorId, passcode: getSyntheticActorTestPasscode(actorId) },
    }),
  );
  expect(res.status).toBe(201);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

describe('Wave 2 Hardening Serving-Path End-to-End Verification (P0-1..3, P1-1..10, P2-1..6)', () => {
  afterEach(async () => {
    delete process.env.OPCORBIT_ALLOW_TEST_ACTOR_HEADER;
    await stopRuntimeControlPlane();
  });

  afterAll(async () => {
    await stopRuntimeControlPlane();
    await closeCachedAppPool();
  });

  it('P0-1 + P1-9: supports HMAC authToken login and enforces server-side executionMode switch re-authorization with new runId', async () => {
    const runtime = resetRuntimeState();
    const token = signActorAuthToken(
      'approver_a',
      Date.now() + 60_000,
      runtime.getAuthSecret(),
    );

    // Login via HMAC-signed authToken
    const loginRes = await postSession(
      req('/api/v1/session', {
        method: 'POST',
        body: { actorId: 'approver_a', authToken: token },
      }),
    );
    expect(loginRes.status).toBe(201);
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    // Unauthenticated mode switch -> 401
    const unauthSwitch = await postSession(
      req('/api/v1/session', {
        method: 'POST',
        body: {
          action: 'switch_execution_mode',
          executionMode: 'byok',
          reauthConfirmed: true,
        },
      }),
    );
    expect(unauthSwitch.status).toBe(401);

    // Missing reauthConfirmed=true -> 409
    const unconfirmedSwitch = await postSession(
      req('/api/v1/session', {
        method: 'POST',
        cookie,
        body: {
          action: 'switch_execution_mode',
          executionMode: 'byok',
          reauthConfirmed: false,
        },
      }),
    );
    expect(unconfirmedSwitch.status).toBe(409);

    // Confirmed server-side mode switch -> 200 + fresh runId + updated session mode
    const confirmedSwitch = await postSession(
      req('/api/v1/session', {
        method: 'POST',
        cookie,
        headers: {
          'Idempotency-Key': 'idem_mode_switch_hardening_01',
          'If-Match': '"v1"',
        },
        body: {
          action: 'switch_execution_mode',
          executionMode: 'byok',
          reauthConfirmed: true,
        },
      }),
    );
    expect(confirmedSwitch.status).toBe(200);
    const switchedJson = await confirmedSwitch.json();
    expect(switchedJson.data.executionMode).toBe('byok');
    expect(switchedJson.data.runId).toMatch(/^run_[a-f0-9]+$/);
    expect(switchedJson.data.internalSelfUseNotice).toBeNull();

    // Verify GET /api/v1/session reflects updated server executionMode
    const sessionAfter = await getSession(req('/api/v1/session', { cookie }));
    expect((await sessionAfter.json()).data.executionMode).toBe('byok');

    // Verify WorkbenchShell.tsx submits real POST /api/v1/session on confirm
    const shellSource = fs.readFileSync(
      path.resolve(process.cwd(), 'features/shell/WorkbenchShell.tsx'),
      'utf8',
    );
    expect(shellSource).toContain("fetch('/api/v1/session'");
    expect(shellSource).toContain("action: 'switch_execution_mode'");
    expect(shellSource).toContain('reauthConfirmed: true');
  });

  it('P0-2 + P1-4: wires live out-of-loop C01 control plane into /api/v1 mutations, blocking synchronously on revoke and heartbeat expiry', async () => {
    resetRuntimeState();
    const ctrl = await ensureControlPlaneStarted({
      heartbeatIntervalMs: 30,
      defaultMaxHeartbeatAgeMs: 140,
    });
    const cookie = await loginCookie('approver_a');

    // Authorized POST /control/v1/revoke bumps tenant wildcard epoch in SharedArrayBuffer
    const revResp = await sendControlRevokeRequest(
      {
        host: ctrl.host,
        port: ctrl.port,
        controlAuthToken: ctrl.controlAuthToken,
      },
      {
        commandId: `cmd_harden_rev_${Date.now()}`,
        tenantId: 'tenant_synth_001',
        opportunityId: null,
        partitionKey: 'tenant_synth_001:*',
        actorId: 'approver_a',
        reason: 'user_stop_or_plan_only',
        tightenOnly: true,
        requestedAt: new Date().toISOString(),
      },
    );
    expect(revResp.ok).toBe(true);

    // Existing session attempting PATCH /api/v1/work-items/wi_alpha_001 MUST fail closed with 409 CONTROL_EPOCH_STALE!
    const blockedPatch = await patchWorkItem(
      req('/api/v1/work-items/wi_alpha_001', {
        method: 'PATCH',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'test-idem-1',
        },
        body: {
          action: 'dispatch',
          nodeId: 'n2_branch_quote',
          executionId: 'exec_blocked_01',
        },
      }),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(blockedPatch.status).toBe(409);
    expect((await blockedPatch.json()).code).toBe('CONTROL_EPOCH_STALE');

    // Re-login at fresh controlEpoch, then pause heartbeat -> MUST fail closed on heartbeat expiry!
    const freshCookie = await loginCookie('approver_a');
    ctrl.pauseHeartbeat();
    await new Promise((r) => setTimeout(r, 200));

    const blockedHb = await postInvalidate(
      req('/api/v1/opportunities/opp_alpha_001/invalidate', {
        method: 'POST',
        cookie: freshCookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'test-idem-2',
        },
        body: { triggerReason: 'evidence_revised' },
      }),
      { params: Promise.resolve({ id: 'opp_alpha_001' }) },
    );
    expect(blockedHb.status).toBe(409);
    expect((await blockedHb.json()).code).toBe('CONTROL_EPOCH_STALE');
  });

  it('P0-3: ConversationService.executeTurn fails closed when unconfigured (503) and runs real raw-capture + TicketEgressGuard + darwin OS sandbox when configured', async () => {
    const svc = new ConversationService();
    const { thread } = svc.createConversation({
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      actorId: 'approver_a',
      botId: 'bot_main',
      title: 'P0-3 Real Execution Pipeline',
      executionMode: 'byok',
    });

    // Unconfigured BYOK -> MUST fail closed with UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED (503)
    try {
      await svc.executeTurn({
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        conversationId: thread.conversationId,
        content: 'Verify opportunity',
      });
      expect.unreachable('Expected fail-closed error when BYOK unconfigured');
    } catch (err) {
      expect(err).toBeInstanceOf(ConversationDomainError);
      expect((err as ConversationDomainError).code).toBe(
        'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
      );
      expect((err as ConversationDomainError).status).toBe(503);
    }

    // Configure real mock raw SSE transport & execute full async pipeline (raw-validator + TicketEgressGuard + runInOsSandbox)
    const ssePayload = Buffer.from(
      [
        `data: ${JSON.stringify({
          seq: 0,
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_exec_byok_01',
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
        })}\n\n`,
        'data: [DONE]\n\n',
      ].join(''),
      'utf8',
    );

    svc.configureExecution({
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key-placeholder',
        transport: async () => ssePayload,
      },
      n1xVllm: {
        endpointUrl: 'http://127.0.0.1:8000/v1/chat/completions',
        serverToolParserName: 'qwen3_hermes_tool_parser',
        transport: async () =>
          Buffer.from(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    tool_calls: [
                      {
                        id: 'call_exec_vllm_01',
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
            'utf8',
          ),
      },
    });

    const byokTurn = await svc.executeTurn({
      tenantId: 'tenant_synth_001',
      actorId: 'approver_a',
      conversationId: thread.conversationId,
      content: 'Run formal BYOK verification',
    }).catch((error: unknown) => {
      if (process.platform === 'linux' && error instanceof SandboxUnsupportedError) return error;
      throw error;
    });
    if (byokTurn instanceof SandboxUnsupportedError) {
      expect(byokTurn.code).toBe('SANDBOX_UNSUPPORTED');
      expect(svc.getConversation('tenant_synth_001', 'approver_a', thread.conversationId)?.messages).toEqual([]);
      return;
    }
    expect(byokTurn.receipt.rawCaptureSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(byokTurn.receipt.ticketId).toMatch(/^tkt_/);
    expect(byokTurn.receipt.sandboxMechanism).toBe(process.platform === 'linux' ? 'seccomp_bpf' : 'seatbelt_profile');
    expect(byokTurn.assistantMessage.content).not.toContain('已通过正式通道受理指令');

    // Switch to N1X vLLM with explicit reauth and execute async turn
    svc.preSelectExecutionMode({
      tenantId: 'tenant_synth_001',
      actorId: 'approver_a',
      conversationId: thread.conversationId,
      executionMode: 'n1x_vllm',
      reauthConfirmed: true,
    });
    const vllmTurn = await svc.executeTurn({
      tenantId: 'tenant_synth_001',
      actorId: 'approver_a',
      conversationId: thread.conversationId,
      content: 'Run N1X vLLM verification',
    });
    expect(vllmTurn.receipt.executionMode).toBe('n1x_vllm');
    expect(vllmTurn.receipt.rawCaptureSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(vllmTurn.receipt.ticketId).toMatch(/^tkt_/);
    expect(vllmTurn.receipt.sandboxMechanism).toBe(process.platform === 'linux' ? 'seccomp_bpf' : 'seatbelt_profile');
    expect(vllmTurn.receipt.internalSelfUseNotice).toBeNull();
  });

  it.skipIf(process.platform !== 'darwin')(
    'P0-B: executeRealByosCliTransport uses strict (deny default) Seatbelt blocking fresh host /tmp secret outside workspace with EPERM and 0 leaked bytes',
    async () => {
      const workDir = createIsolatedByosWorkspace('codex');
      const hostSecretPath = path.join(
        '/tmp',
        `opcorbit-byos-host-secret-${crypto.randomBytes(6).toString('hex')}.env`,
      );
      const canary = 'OPCORBIT_BYOS_CANARY_MUST_NOT_LEAK_998877';
      fs.writeFileSync(hostSecretPath, `SECRET=${canary}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });

      try {
        // Hermetic preflight: unsandboxed parent MUST read the host secret file cleanly
        expect(fs.readFileSync(hostSecretPath, 'utf8')).toContain(canary);

        const { env } = scrubByosEnvironment(process.env, workDir);
        const nodeReal = fs.realpathSync(process.execPath);
        const nodeStat = fs.statSync(nodeReal);
        const nodeSha256 = crypto
          .createHash('sha256')
          .update(fs.readFileSync(nodeReal))
          .digest('hex');
        const res = await executeRealByosCliTransport({
          client: 'codex',
          binaryPath: process.execPath,
          binaryIdentity: {
            resolvedRealPath: nodeReal,
            dev: nodeStat.dev,
            ino: nodeStat.ino,
            size: nodeStat.size,
            mtimeMs: nodeStat.mtimeMs,
            sha256: nodeSha256,
            identityMethod: 'pinned_sha256',
          },
          args: [
            '-e',
            `const fs = require('node:fs');
             const path = require('node:path');
             let code = 'READ_OK';
             let leakedBytes = 0;
             try {
               const txt = fs.readFileSync(${JSON.stringify(hostSecretPath)}, 'utf8');
               leakedBytes = Buffer.byteLength(txt, 'utf8');
             } catch (e) {
               code = e && e.code ? String(e.code) : 'ERR';
             }
             const wsFile = path.join(process.cwd(), 'allowed-inside.txt');
             fs.writeFileSync(wsFile, 'inside-ok', 'utf8');
             const wsReadOk = fs.readFileSync(wsFile, 'utf8') === 'inside-ok';
             process.stdout.write(JSON.stringify({ code, leakedBytes, wsReadOk }));`,
          ],
          cwd: workDir,
          env,
          prompt: '',
          timeoutMs: 8_000,
        });
        expect(res.exitCode).toBe(0);
        expect(res.sandboxed).toBe(true);
        expect(res.sandboxMechanism).toBe('darwin_seatbelt');
        expect(res.stdout).not.toContain(canary);
        const out = JSON.parse(res.stdout) as {
          code: string;
          leakedBytes: number;
          wsReadOk: boolean;
        };
        expect(out.code).toBe('EPERM');
        expect(out.leakedBytes).toBe(0);
        expect(out.wsReadOk).toBe(true);
      } finally {
        if (fs.existsSync(hostSecretPath)) {
          fs.unlinkSync(hostSecretPath);
        }
        cleanupIsolatedByosWorkspace(workDir);
      }
    },
  );

  it.skipIf(!hasLivePg)(
    'P1-8: wires live PostgreSQL 18 executeL0InvalidationFastPath into POST /api/v1/opportunities/[id]/invalidate with G05 dual-answer projection',
    async () => {
    const pgEnv = loadPgTestEnv();
    const appPool = createAppPool({ DATABASE_URL: pgEnv.DATABASE_URL_TEST });
    const suffix = crypto.randomBytes(4).toString('hex');
    const tenantId = `tenant_harden_${suffix}`;
    const actorId = `approver_harden_${suffix}`;
    const reviewerId = `reviewer_harden_${suffix}`;
    const oppAlphaId = `opp_harden_a_${suffix}`;
    const oppBetaId = `opp_harden_b_${suffix}`;
    const relVisId = `rel_vis_${suffix}`;
    const relHidId = `rel_hid_${suffix}`;
    const artVisId = `art_vis_${suffix}`;
    const artHidId = `art_hid_${suffix}`;
    const relBetaId = `rel_beta_${suffix}`;

    try {
      // Seed real PG 18 rows in opcorbit_harness_test
      await appPool.query(
        `INSERT INTO tenants (id, display_name, default_execution_mode)
         VALUES ($1, $2, 'byos_internal_self_use')`,
        [tenantId, `Harden L0 Tenant ${suffix}`],
      );
      await appPool.query(
        `INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids, active)
         VALUES
           ($1, $3, 'Approver', 'opportunity_approver', '["proj_a"]'::jsonb, true),
           ($2, $3, 'Reviewer', 'deliverable_reviewer', '["proj_a"]'::jsonb, true)`,
        [actorId, reviewerId, tenantId],
      );
      await appPool.query(
        `INSERT INTO opportunities (id, tenant_id, project_id, code_name, title, status, evidence_version, policy_epoch)
         VALUES
           ($1, $3, 'proj_a', 'ALPHA', 'Opp Alpha', 'verified', 1, 1),
           ($2, $3, 'proj_b', 'BETA', 'Opp Beta', 'verified', 1, 1)`,
        [oppAlphaId, oppBetaId, tenantId],
      );
      const nowIso = new Date().toISOString();
      const expIso = new Date(Date.now() + 86_400_000).toISOString();
      await appPool.query(
        `INSERT INTO releases (
           id, tenant_id, project_id, opportunity_id, service_name, required_inputs, deliverable_scope,
           three_field_value_digest, approver_user_id, reviewer_user_id, purpose, evidence_version, policy_epoch,
           status, issued_at, expires_at
         )
         VALUES
           ($1, $4, 'proj_a', $5, 'brand_04', '["i1"]'::jsonb, 'visible', $7, $8, $9, 'release_issue_03_to_04', 1, 1, 'active', $10, $11),
           ($2, $4, 'proj_a', $5, 'brand_04', '["i1"]'::jsonb, 'hidden',  $7, $8, $9, 'release_issue_03_to_04', 1, 1, 'active', $10, $11),
           ($3, $4, 'proj_b', $6, 'brand_04', '["i2"]'::jsonb, 'beta',    $7, $8, $9, 'release_issue_03_to_04', 1, 1, 'active', $10, $11)`,
        [
          relVisId,
          relHidId,
          relBetaId,
          tenantId,
          oppAlphaId,
          oppBetaId,
          'a'.repeat(64),
          actorId,
          reviewerId,
          nowIso,
          expIso,
        ],
      );
      await appPool.query(
        `INSERT INTO artifacts (
           id, tenant_id, project_id, opportunity_id, release_id, artifact_kind, version,
           sha256_digest, byte_length, evidence_version, policy_epoch,
           approval_status, is_hidden_from_operator
         )
         VALUES
           ($1, $3, 'proj_a', $4, $5, 'brand_onepager_04', 1, $7, 128, 1, 1, 'approved_internal_only', false),
           ($2, $3, 'proj_a', $4, $6, 'brand_onepager_04', 1, $7, 128, 1, 1, 'approved_internal_only', true)`,
        [artVisId, artHidId, tenantId, oppAlphaId, relVisId, relHidId, 'b'.repeat(64)],
      );

      // Mount RuntimeState wired to live PG 18 appPool with strict L0 fast-path enabled
      const runtime = resetRuntimeState({
        pgHooks: {
          appPool,
          requirePgL0FastPath: true,
        },
      });
      runtime.actors.set(actorId, {
        actorId,
        tenantId,
        displayName: 'Approver',
        role: 'opportunity_approver',
        allowedProjectIds: ['proj_a'],
        active: true,
      });
      runtime.setActorPasscode(actorId, 'harden-pg18-passcode');
      runtime.opportunities.set(oppAlphaId, {
        ...runtime.opportunities.get('opp_alpha_001')!,
        opportunityId: oppAlphaId as 'opp_alpha_001',
        tenantId,
        projectId: 'proj_a',
        evidenceVersion: 1,
        policyEpoch: 1,
        releases: [],
        artifacts: [],
        invalidationHistory: [],
      });

      const loginRes = await postSession(
        req('/api/v1/session', {
          method: 'POST',
          body: { actorId, passcode: 'harden-pg18-passcode' },
        }),
      );
      expect(loginRes.status).toBe(201);
      const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

      const invRes = await postInvalidate(
        req(`/api/v1/opportunities/${oppAlphaId}/invalidate`, {
          method: 'POST',
          cookie,
          headers: {
            'if-match': '"v1"',
            'idempotency-key': `idem_pg18_l0_${suffix}`,
          },
          body: { triggerReason: 'evidence_revised' },
        }),
        { params: Promise.resolve({ id: oppAlphaId }) },
      );

      expect(invRes.status).toBe(200);
      const invJson = await invRes.json();
      expect(invJson.data.l0ExecutionSource).toBe('pg18_l0_sql_fast_path');

      // G05 Dual Answer: HTTP response returns ONLY visible release + visible artifact (NEVER hidden!)
      const proj = invJson.data.authorizedProjection;
      expect(proj.authorizedInvalidatedReleaseIds).toEqual([relVisId]);
      expect(proj.authorizedInvalidatedArtifactIds).toEqual([artVisId]);
      expect(proj.authorizedVisibleInvalidatedCount).toBe(2);
      expect(proj.hiddenDependencyMetadataPresent).toBe(false);
      expect(JSON.stringify(invJson)).not.toContain(relHidId);
      expect(JSON.stringify(invJson)).not.toContain(artHidId);

      // Verify PG 18 ground truth: BOTH visible AND hidden invalidated for Alpha, Beta untouched!
      const pgAlpha = await appPool.query<{ evidence_version: number }>(
        `SELECT evidence_version FROM opportunities WHERE id = $1`,
        [oppAlphaId],
      );
      expect(pgAlpha.rows[0]?.evidence_version).toBe(2);

      const pgReleases = await appPool.query<{ id: string; status: string }>(
        `SELECT id, status FROM releases WHERE tenant_id = $1 ORDER BY id`,
        [tenantId],
      );
      const byId = new Map(pgReleases.rows.map((r) => [r.id, r.status]));
      expect(byId.get(relVisId)).toBe('invalidated');
      expect(byId.get(relHidId)).toBe('invalidated');
      expect(byId.get(relBetaId)).toBe('active');
    } finally {
      await appPool.query(`DELETE FROM audit_events WHERE tenant_id = $1`, [tenantId]).catch(() => {});
      await appPool.query(`DELETE FROM artifacts WHERE tenant_id = $1`, [tenantId]).catch(() => {});
      await appPool.query(`DELETE FROM releases WHERE tenant_id = $1`, [tenantId]).catch(() => {});
      await appPool.query(`DELETE FROM opportunities WHERE tenant_id = $1`, [tenantId]).catch(() => {});
      await appPool.query(`DELETE FROM users WHERE tenant_id = $1`, [tenantId]).catch(() => {});
      await appPool.query(`DELETE FROM tenants WHERE id = $1`, [tenantId]).catch(() => {});
      await appPool.end();
    }
  });

  it('keeps INTERNAL_SELF_USE_NOTICE verbatim and non-empty', () => {
    expect(INTERNAL_SELF_USE_NOTICE).toContain('内部自用模式');
  });

  it('W5-DUAL-FINAL-6 Fix 4 & 5: single-session logout preserves sibling user session, and policyEpoch=2 rejects If-Match "v1" (412) while accepting "v2" (200)', async () => {
    const runtime = resetRuntimeState();
    const tokenA = signActorAuthToken(
      'approver_a',
      Date.now() + 60_000,
      runtime.getAuthSecret(),
    );
    const tokenB = signActorAuthToken(
      'single_sme_owner',
      Date.now() + 60_000,
      runtime.getAuthSecret(),
    );

    const loginA = await postSession(
      req('/api/v1/session', {
        method: 'POST',
        body: { actorId: 'approver_a', authToken: tokenA },
      }),
    );
    expect(loginA.status).toBe(201);
    const cookieA = (loginA.headers.get('set-cookie') ?? '').split(';')[0]!;

    const loginB = await postSession(
      req('/api/v1/session', {
        method: 'POST',
        body: { actorId: 'single_sme_owner', authToken: tokenB },
      }),
    );
    expect(loginB.status).toBe(201);
    const cookieB = (loginB.headers.get('set-cookie') ?? '').split(';')[0]!;

    // Advance tenant policyEpoch to 2 and verify If-Match: "v1" -> 412 while "v2" -> 200
    const alpha = runtime.opportunities.get('opp_alpha_001');
    if (alpha) alpha.policyEpoch = 2;
    expect(runtime.getTenantPolicyEpoch('tenant_synth_001')).toBe(2);
    const loginA2 = await postSession(
      req('/api/v1/session', {
        method: 'POST',
        body: { actorId: 'approver_a', authToken: tokenA },
      }),
    );
    expect(loginA2.status).toBe(201);
    const cookieA2 = (loginA2.headers.get('set-cookie') ?? '').split(';')[0]!;

    const staleSwitch = await postSession(
      req('/api/v1/session', {
        method: 'POST',
        cookie: cookieA2,
        headers: {
          'Idempotency-Key': 'key-e1',
          'If-Match': '"v1"',
        },
        body: {
          action: 'switch_execution_mode',
          executionMode: 'byok',
          reauthConfirmed: true,
        },
      }),
    );
    expect(staleSwitch.status).toBe(412);

    const freshSwitch = await postSession(
      req('/api/v1/session', {
        method: 'POST',
        cookie: cookieA2,
        headers: {
          'Idempotency-Key': 'key-e2',
          'If-Match': '"v2"',
        },
        body: {
          action: 'switch_execution_mode',
          executionMode: 'byok',
          reauthConfirmed: true,
        },
      }),
    );
    expect(freshSwitch.status).toBe(200);

    // User A logs out -> User A revoked (401), User B stays active (200) without tenant epoch bump!
    const { DELETE: deleteSession } = await import('../../../app/api/v1/session/route');
    const logoutA = await deleteSession(
      req('/api/v1/session', {
        method: 'DELETE',
        cookie: cookieA,
        headers: {
          'Idempotency-Key': 'idem-logout-a-1',
          'If-Match': '"v1"',
        },
      }),
    );
    expect(logoutA.status).toBe(200);

    const checkA = await getSession(req('/api/v1/session', { cookie: cookieA }));
    expect(checkA.status).toBe(401);

    const checkB = await getSession(req('/api/v1/session', { cookie: cookieB }));
    expect(checkB.status).toBe(200);
  });
});
