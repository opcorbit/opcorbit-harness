import { describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_REVOKE_ERROR_ALERT,
  desktopAuthorizedFetch,
  executeControlPlaneRevoke,
  fetchDesktopByosStatus,
  fetchDesktopConversationState,
  recoverDesktopUnknownOutcomeTurn,
  sendDesktopAssistantTurn,
  signInDesktopSession,
  switchDesktopExecutionMode,
} from './apiClient';

describe('OpcOrbit Desktop P0-A real revoke & P1-2 Bearer auth hardening', () => {
  it('signs in via POST /api/v1/session and attaches Authorization: Bearer on all API calls without x-opcorbit-actor', async () => {
    const capturedCalls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      capturedCalls.push({ url, init });

      if (url.endsWith('/api/v1/session') && init?.method === 'POST') {
        const parsedBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        if (parsedBody.action === 'switch_execution_mode') {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              data: { executionMode: parsedBody.executionMode },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 201,
            meta: { policyEpoch: 3, controlEpoch: 5 },
            data: {
              sessionToken: 'sess_desk_001.hmac_sig_verified_abc123',
              actor: {
                actorId: 'approver_a',
                tenantId: 'tenant_synth_001',
                role: 'opportunity_approver',
              },
              session: {
                sessionId: 'sess_desk_001',
                executionMode: 'byos_internal_self_use',
                policyEpoch: 3,
                controlEpoch: 5,
              },
              executionMode: 'byos_internal_self_use',
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const signIn = await signInDesktopSession({
      serverUrl: 'http://127.0.0.1:3000',
      actorId: 'approver_a',
      tenantId: 'tenant_synth_001',
      passcode: 'synth-pass-approver_a-v2',
      fetchImpl: fetchMock,
    });

    expect(signIn.ok).toBe(true);
    if (!signIn.ok) throw new Error('expected sign-in success');
    expect(signIn.session.status).toBe('AUTHENTICATED');
    expect(signIn.session.sessionToken).toBe('sess_desk_001.hmac_sig_verified_abc123');
    expect(signIn.session.policyEpoch).toBe(3);
    expect(signIn.session.controlEpoch).toBe(5);

    const loginHeaders = (capturedCalls[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(loginHeaders['x-opcorbit-actor']).toBeUndefined();
    expect(loginHeaders['X-OpcOrbit-Actor']).toBeUndefined();

    const switched = await switchDesktopExecutionMode({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: signIn.session.sessionToken,
      sessionOrigin: signIn.session.origin,
      executionMode: 'byok',
      fetchImpl: fetchMock,
    });
    expect(switched.ok).toBe(true);

    const switchHeaders = (capturedCalls[1]?.init?.headers ?? {}) as Record<string, string>;
    expect(switchHeaders.Authorization).toBe('Bearer sess_desk_001.hmac_sig_verified_abc123');
    expect(switchHeaders['x-opcorbit-actor']).toBeUndefined();

    await desktopAuthorizedFetch({
      serverUrl: 'http://127.0.0.1:3000',
      path: '/api/v1/today',
      sessionToken: signIn.session.sessionToken,
      sessionOrigin: signIn.session.origin,
      fetchImpl: fetchMock,
    });
    const todayHeaders = (capturedCalls[2]?.init?.headers ?? {}) as Record<string, string>;
    expect(todayHeaders.Authorization).toBe('Bearer sess_desk_001.hmac_sig_verified_abc123');
    expect(todayHeaders['x-opcorbit-actor']).toBeUndefined();
  });

  it('rejects bare actorId sign-in, marks OFFLINE_UNAUTHENTICATED on unreachable server, and refuses 2xx without sessionToken', async () => {
    const neverCalled = vi.fn() as unknown as typeof fetch;
    const missingPasscode = await signInDesktopSession({
      serverUrl: 'http://127.0.0.1:3000',
      actorId: 'approver_a',
      passcode: '',
      fetchImpl: neverCalled,
    });
    expect(missingPasscode.ok).toBe(false);
    expect(neverCalled).not.toHaveBeenCalled();

    const networkDownFetch = vi.fn(async () => {
      throw new TypeError('fetch failed: ECONNREFUSED');
    }) as unknown as typeof fetch;
    const offlineLogin = await signInDesktopSession({
      serverUrl: 'http://127.0.0.1:3000',
      actorId: 'approver_a',
      passcode: 'synth-pass-approver_a-v2',
      fetchImpl: networkDownFetch,
    });
    expect(offlineLogin.ok).toBe(false);
    if (!offlineLogin.ok) {
      expect(offlineLogin.authStatus).toBe('OFFLINE_UNAUTHENTICATED');
    }

    const tokenless201Fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ ok: true, data: { actor: { actorId: 'approver_a' } } }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const missingTokenLogin = await signInDesktopSession({
      serverUrl: 'http://127.0.0.1:3000',
      actorId: 'approver_a',
      passcode: 'synth-pass-approver_a-v2',
      fetchImpl: tokenless201Fetch,
    });
    expect(missingTokenLogin.ok).toBe(false);
    if (!missingTokenLogin.ok) {
      expect(missingTokenLogin.authStatus).toBe('UNAUTHENTICATED');
    }
  });

  it('issues real POST /control/v1/revoke with Bearer, Idempotency-Key, and If-Match on 2xx receipt (P0-A)', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === 'string' ? input : input.toString();
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          ok: true,
          endpoint: '/control/v1/revoke',
          controlIngressBypassedMainLoop: true,
          partitionKey: 'tenant_synth_001:*',
          newControlEpoch: 6,
          t0AcceptedAtNs: '1000',
          t1EpochPublishedAtNs: '1050',
          localEffectLatencyMs: 0.42,
          eventLoopDelayP99Ms: 0.1,
          atomicsPublished: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const result = await executeControlPlaneRevoke({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_desk_001.hmac_sig_verified',
      sessionOrigin: 'http://127.0.0.1:3000',
      tenantId: 'tenant_synth_001',
      actorId: 'approver_a',
      policyEpoch: 2,
      releaseEpoch: 4,
      idempotencyKey: 'idem_revoke_test_001',
      commandId: 'cmd_rev_test_001',
      fetchImpl: fetchMock,
    });

    expect(capturedUrl).toBe('http://127.0.0.1:3000/control/v1/revoke');
    expect(capturedHeaders.Authorization).toBe('Bearer sess_desk_001.hmac_sig_verified');
    expect(capturedHeaders['Idempotency-Key']).toBe('idem_revoke_test_001');
    expect(capturedHeaders['If-Match']).toBe('"v4"');
    expect(capturedHeaders['x-opcorbit-actor']).toBeUndefined();
    expect(capturedBody.tightenOnly).toBe(true);
    expect(capturedBody.partitionKey).toBe('tenant_synth_001:*');
    expect(capturedBody.reason).toBe('user_stop_or_plan_only');

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe(200);
      expect(result.newControlEpoch).toBe(6);
      expect(result.nextPolicyEpoch).toBeGreaterThanOrEqual(6);
      expect(result.nextReleaseEpoch).toBeGreaterThanOrEqual(6);
    }
  });

  it('fails closed with honest error alert when control plane is unreachable or returns non-2xx (P0-A)', async () => {
    const unreachableFetch = vi.fn(async () => {
      throw new TypeError('connect ECONNREFUSED 127.0.0.1:3000');
    }) as unknown as typeof fetch;

    const offlineRevoke = await executeControlPlaneRevoke({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_desk_001.hmac_sig_verified',
      sessionOrigin: 'http://127.0.0.1:3000',
      tenantId: 'tenant_synth_001',
      actorId: 'approver_a',
      policyEpoch: 2,
      releaseEpoch: 2,
      fetchImpl: unreachableFetch,
    });

    expect(offlineRevoke.ok).toBe(false);
    if (!offlineRevoke.ok) {
      expect(offlineRevoke.errorAlert).toBe(DESKTOP_REVOKE_ERROR_ALERT);
      expect(offlineRevoke.errorAlert).toBe('撤权控制面不可达或拒绝 — 未生效');
    }

    const rejected503Fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ ok: false, message: 'Control plane unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const deniedRevoke = await executeControlPlaneRevoke({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_desk_001.hmac_sig_verified',
      sessionOrigin: 'http://127.0.0.1:3000',
      tenantId: 'tenant_synth_001',
      actorId: 'approver_a',
      policyEpoch: 2,
      releaseEpoch: 2,
      fetchImpl: rejected503Fetch,
    });

    expect(deniedRevoke.ok).toBe(false);
    if (!deniedRevoke.ok) {
      expect(deniedRevoke.status).toBe(503);
      expect(deniedRevoke.errorAlert).toBe('撤权控制面不可达或拒绝 — 未生效');
    }

    const unauthFetch = vi.fn() as unknown as typeof fetch;
    const unauthRevoke = await executeControlPlaneRevoke({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: null,
      tenantId: 'tenant_synth_001',
      actorId: 'approver_a',
      policyEpoch: 2,
      releaseEpoch: 2,
      fetchImpl: unauthFetch,
    });
    expect(unauthRevoke.ok).toBe(false);
    expect(unauthFetch).not.toHaveBeenCalled();
    if (!unauthRevoke.ok) {
      expect(unauthRevoke.errorAlert).toBe('撤权控制面不可达或拒绝 — 未生效');
    }
  });

  it('P2-2: desktop App preserves sessionPolicyEpoch across /control/v1/revoke and binds logout/mode-switch If-Match to sessionPolicyEpoch', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const appSrc = readFileSync(resolve(__dirname, '../App.tsx'), 'utf8');
    expect(appSrc).toContain('const [sessionPolicyEpoch, setSessionPolicyEpoch]');
    expect(appSrc).toContain('setSessionPolicyEpoch(result.session.policyEpoch)');
    expect(appSrc).toContain('policyEpoch: currentSessionPolicyEpoch');
    expect(appSrc).toContain('policyEpoch: sessionPolicyEpoch');
    expect(appSrc).not.toContain('setSessionPolicyEpoch(result.nextPolicyEpoch)');
  });

  it('PR #2 + P0-3 + P1-13 + P1-14 + P2-3: asserts exact Bearer/If-Match/Idempotency-Key headers, preselect_mode on channel/client switch, strict envelope validation, and 401 clearClientCache', async () => {
    const unauth = await fetchDesktopByosStatus({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: null,
    });
    expect(unauth.ok).toBe(false);
    if (!unauth.ok) {
      expect(unauth.status).toBe(401);
      expect(unauth.clearClientCache).toBe(true);
    }

    const calls: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body: Record<string, unknown> | null;
    }> = [];

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      calls.push({ url, method: init?.method ?? 'GET', headers, body });

      if (url.endsWith('/api/v1/byos/status')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              enabled: true,
              sandboxProfile: 'official_cli_byos',
              sandboxSupported: true,
              internalSelfUseNotice:
                '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）',
              clients: {
                agy: {
                  client: 'agy',
                  installed: true,
                  versionVerified: true,
                  authState: 'delegated_to_official_cli_unknown',
                  sandboxSupported: true,
                  executionEnabled: true,
                  binaryPath: '/opt/local/bin/agy',
                  version: '1.6.4',
                  ready: true,
                  errorCode: null,
                },
                codex: {
                  client: 'codex',
                  installed: true,
                  versionVerified: true,
                  authState: 'delegated_to_official_cli_unknown',
                  sandboxSupported: true,
                  executionEnabled: true,
                  binaryPath: '/opt/local/bin/codex',
                  version: '0.180.0',
                  ready: true,
                  errorCode: null,
                },
              },
              checkedAt: '2026-12-28T02:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/conversations')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              conversation: {
                conversationId: 'conv_desk_01',
                version: 1,
                projectId: body?.projectId ?? 'proj_synth_pilot_a',
                opportunityId: body?.opportunityId ?? 'opp_alpha_001',
                executionMode: body?.executionMode ?? 'byos_internal_self_use',
                byosClient: body?.byosClient ?? 'codex',
                selectedModelId: body?.selectedModelId ?? 'codex-local-subscription',
              },
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body?.action === 'preselect_mode') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              conversation: {
                conversationId: 'conv_desk_01',
                version: 3,
                projectId: 'proj_synth_pilot_a',
                opportunityId: 'opp_alpha_001',
                executionMode: body.executionMode,
                byosClient: body.byosClient ?? null,
                selectedModelId: body.selectedModelId ?? 'n1x-private-vllm-qwen3-coder',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const nextVersion = headers['If-Match'] === '"v3"' ? 4 : 2;
      const isSwitchedToN1x = headers['If-Match'] === '"v3"';
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            conversation: {
              conversationId: 'conv_desk_01',
              version: nextVersion,
              executionMode: isSwitchedToN1x ? 'n1x_vllm' : 'byos_internal_self_use',
            },
            assistantMessage: {
              content: isSwitchedToN1x ? 'N1X 推理回复' : '03 商机查证真实回复',
            },
            receipt: isSwitchedToN1x
              ? {
                  conversationId: 'conv_desk_01',
                  runId: 'run_n1x_desk_02',
                  terminalStatus: 'completed',
                  executionMode: 'n1x_vllm',
                  byosClient: null,
                  cliProvider: null,
                  selectedModelId: 'n1x-private-vllm-qwen3-coder',
                  durationMs: 310,
                  exitCode: null,
                  sandboxProfileName: null,
                  retryInterceptionSupported: true,
                  retryInterceptionGuaranteed: true,
                  externalCustomerDeliveryBlocked: false,
                }
              : {
                  conversationId: 'conv_desk_01',
                  runId: 'run_codex_desk_01',
                  terminalStatus: 'completed',
                  executionMode: 'byos_internal_self_use',
                  byosClient: 'codex',
                  cliProvider: 'codex',
                  selectedModelId: 'codex-local-subscription',
                  durationMs: 2450,
                  exitCode: 0,
                  sandboxProfileName: 'official_cli_byos',
                  retryInterceptionSupported: false,
                  retryInterceptionGuaranteed: false,
                  externalCustomerDeliveryBlocked: true,
                },
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const status = await fetchDesktopByosStatus({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_desk_01.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      fetchImpl: mockFetch,
    });
    expect(status.ok).toBe(true);
    expect(calls[0]?.headers.Authorization).toBe('Bearer sess_desk_01.sig');
    expect(calls[0]?.headers['x-opcorbit-actor']).toBeUndefined();
    if (status.ok) {
      expect(status.data.enabled).toBe(true);
      expect(status.data.clients.codex.version).toBe('0.180.0');
      expect(status.data.clients.codex.versionVerified).toBe(true);
      expect(status.data.clients.codex.authState).toBe('delegated_to_official_cli_unknown');
    }

    // Turn 1: creates conversation + sends content with Bearer, If-Match, Idempotency-Key
    const turn1 = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_desk_01.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      content: '核对商机 A 报价冲突',
      fetchImpl: mockFetch,
    });
    expect(turn1.ok).toBe(true);
    if (!turn1.ok) throw new Error('expected turn1 ok');
    expect(turn1.receipt.cliProvider).toBe('codex');
    expect(turn1.receipt.durationMs).toBe(2450);
    expect(turn1.receipt.exitCode).toBe(0);
    expect(turn1.receipt.sandboxProfileName).toBe('official_cli_byos');
    expect(turn1.receipt.externalCustomerDeliveryBlocked).toBe(true);
    expect(calls[1]?.url).toContain('/api/v1/conversations');
    expect(calls[1]?.headers.Authorization).toBe('Bearer sess_desk_01.sig');
    expect(calls[1]?.headers['Idempotency-Key']).toBeTruthy();
    expect(calls[2]?.headers['If-Match']).toBe('"v1"');
    expect(calls[2]?.headers['Idempotency-Key']).toBeTruthy();
    expect(calls[2]?.body?.content).toBe('核对商机 A 报价冲突');

    // Turn 2 (P0-3): switch channel from codex -> n1x_vllm on existing conversation MUST issue preselect_mode BEFORE content!
    const turn2 = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_desk_01.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'n1x_vllm',
      content: '切到 N1X 后继续核查',
      conversationId: turn1.receipt.conversationId,
      conversationVersion: turn1.receipt.version,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      preselectReauthConfirmed: true,
      fetchImpl: mockFetch,
    });
    expect(turn2.ok).toBe(true);
    if (!turn2.ok) throw new Error('expected turn2 ok');
    // calls[3] MUST be preselect_mode with If-Match: "v2" and reauthConfirmed: true
    expect(calls[3]?.body).toEqual(
      expect.objectContaining({
        action: 'preselect_mode',
        executionMode: 'n1x_vllm',
        reauthConfirmed: true,
      }),
    );
    expect(calls[3]?.headers['If-Match']).toBe('"v2"');
    expect(calls[3]?.headers['Idempotency-Key']).toBeTruthy();
    // calls[4] MUST send content using the new version v3 from preselect_mode
    expect(calls[4]?.headers['If-Match']).toBe('"v3"');
    expect(calls[4]?.body).toEqual(
      expect.objectContaining({
        content: '切到 N1X 后继续核查',
        expectedExecutionMode: 'n1x_vllm',
      }),
    );
    expect(turn2.receipt.executionMode).toBe('n1x_vllm');
    expect(turn2.receipt.externalCustomerDeliveryBlocked).toBe(false);

    // P1-14: Empty `{}` HTTP 200 envelope MUST be rejected (never fake success!)
    const empty200Fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    ) as unknown as typeof fetch;
    const emptyTurn = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_desk_01.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      content: 'test',
      conversationId: 'conv_desk_01',
      conversationVersion: 4,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      fetchImpl: empty200Fetch,
    });
    expect(emptyTurn.ok).toBe(false);

    // P1-13: HTTP 401 MUST propagate clearClientCache: true
    const unauth401Fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ ok: false, code: 'UNAUTHORIZED', message: 'revoked' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as unknown as typeof fetch;
    const revokedStatus = await fetchDesktopByosStatus({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_desk_01.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      fetchImpl: unauth401Fetch,
    });
    expect(revokedStatus.ok).toBe(false);
    if (!revokedStatus.ok) {
      expect(revokedStatus.status).toBe(401);
      expect(revokedStatus.clearClientCache).toBe(true);
    }
  });

  it('P0-5: refuses cross-origin Bearer token leakage when origin switches from 3000 to 3195 during a delayed login', async () => {
    const fetch3195 = vi.fn(async () => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    // Simulate a delayed login on 3000 resolving AFTER user switched target origin to 3195
    let releaseDelayed3000Login!: () => void;
    const delayedLoginFetch = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        releaseDelayed3000Login = resolve;
      });
      return new Response(
        JSON.stringify({
          ok: true,
          status: 201,
          data: {
            sessionToken: 'sess_3000_secret_bearer',
            actor: { actorId: 'approver_a', tenantId: 'tenant_synth_001' },
            session: { sessionId: 'sess_3000', executionMode: 'byos_internal_self_use', policyEpoch: 2, controlEpoch: 2 },
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const loginPromise = signInDesktopSession({
      serverUrl: 'http://127.0.0.1:3000',
      actorId: 'approver_a',
      passcode: 'test-passcode-1234',
      fetchImpl: delayedLoginFetch,
    });
    while (!releaseDelayed3000Login) await new Promise((r) => setTimeout(r, 5));
    releaseDelayed3000Login();
    const loginRes = await loginPromise;
    expect(loginRes.ok).toBe(true);
    if (!loginRes.ok) throw new Error('expected login ok');
    expect(loginRes.session.origin).toBe('http://127.0.0.1:3000');

    // Attempting to send 3000's token to 3195 MUST fail closed BEFORE calling fetch!
    const crossOriginAttempt = await desktopAuthorizedFetch({
      serverUrl: 'http://127.0.0.1:3195',
      path: '/api/v1/byos/status',
      sessionToken: loginRes.session.sessionToken,
      sessionOrigin: loginRes.session.origin,
      fetchImpl: fetch3195,
    });
    expect(crossOriginAttempt.ok).toBe(false);
    if (!crossOriginAttempt.ok) {
      expect(crossOriginAttempt.status).toBe(401);
      expect(crossOriginAttempt.clearClientCache).toBe(true);
    }
    expect(fetch3195).not.toHaveBeenCalled();

    // Also verify App.tsx enforces originGenRef + currentOriginRef + sessionOrigin fence on late login & probe
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const appSrc = readFileSync(resolve(__dirname, '../App.tsx'), 'utf8');
    expect(appSrc).toContain('originGenRef');
    expect(appSrc).toContain('currentOriginRef');
    expect(appSrc).toContain('loginAbortRef');
    expect(appSrc).toContain('sessionOrigin={sessionState.origin}');
  });

  it('P1-14 + P1-19 + P2-8: rejects mismatched create/preselect/turn receipts and preserves confirmedBinding on post-preselect send failure', async () => {
    // P1-19: Mismatched create response (wrong executionMode) MUST abort BEFORE sending message!
    const createMismatchCalls: string[] = [];
    const createMismatchFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      createMismatchCalls.push(url);
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            conversation: {
              conversationId: 'conv_wrong_mode',
              version: 1,
              executionMode: 'byok', // requested n1x_vllm!
              byosClient: null,
            },
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const badCreate = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'n1x_vllm',
      content: '不应发出正文',
      fetchImpl: createMismatchFetch,
    });
    expect(badCreate.ok).toBe(false);
    expect(createMismatchCalls).toHaveLength(1); // NEVER called /messages!

    // P1-14: Final turn receipt missing explicit policy booleans OR failed terminalStatus MUST be rejected!
    const missingFlagsFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            conversation: { conversationId: 'conv_01', version: 2 },
            assistantMessage: { content: '缺少策略字段的回复' },
            receipt: {
              executionMode: 'byos_internal_self_use',
              cliProvider: 'agy',
              // Missing externalCustomerDeliveryBlocked & retryInterceptionSupported!
            },
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const missingFlagsRes = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'agy',
      content: 'test missing flags',
      conversationId: 'conv_01',
      conversationVersion: 1,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'agy',
      fetchImpl: missingFlagsFetch,
    });
    expect(missingFlagsRes.ok).toBe(false);

    // P2-8: Preselect succeeds (v4 -> v5) then message send fails with 503 -> returns confirmedBinding with version 5!
    const preselectThenFailFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (body.action === 'preselect_mode') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              conversation: {
                conversationId: 'conv_p2_8',
                version: 5,
                projectId: 'proj_synth_pilot_a',
                opportunityId: 'opp_alpha_001',
                executionMode: 'n1x_vllm',
                byosClient: null,
                selectedModelId: 'n1x-private-vllm-qwen3-coder',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ ok: false, code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK', message: 'N1X down' }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const p28Res = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'n1x_vllm',
      content: 'retry after preselect',
      conversationId: 'conv_p2_8',
      conversationVersion: 4,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      preselectReauthConfirmed: true,
      fetchImpl: preselectThenFailFetch,
    });
    expect(p28Res.ok).toBe(false);
    if (!p28Res.ok) {
      expect(p28Res.status).toBe(503);
      expect(p28Res.confirmedBinding).toEqual(
        expect.objectContaining({
          conversationId: 'conv_p2_8',
          version: 5,
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          executionMode: 'n1x_vllm',
          byosClient: null,
        }),
      );
    }
  });

  it('R3 D09 + D10 + D12 + E03 + E04: rejects missing sessionOrigin, triggers preselect on model-only change, rejects conflicting receipt fields, retains idempotencyKey on network drop, and resets revokePending cleanly', async () => {
    // E04: Missing sessionOrigin alongside sessionToken MUST fail closed 401 BEFORE fetch!
    const neverFetch = vi.fn() as unknown as typeof fetch;
    const noOriginRes = await desktopAuthorizedFetch({
      serverUrl: 'http://127.0.0.1:3000',
      path: '/api/v1/byos/status',
      sessionToken: 'sess_missing_origin.sig',
      // sessionOrigin intentionally omitted!
      fetchImpl: neverFetch,
    });
    expect(noOriginRes.ok).toBe(false);
    if (!noOriginRes.ok) {
      expect(noOriginRes.status).toBe(401);
      expect(noOriginRes.clearClientCache).toBe(true);
    }
    expect(neverFetch).not.toHaveBeenCalled();

    // D10: Model-only change on existing conversation MUST trigger preselect_mode BEFORE message POST!
    const modelSwitchBodies: Array<Record<string, unknown>> = [];
    const modelSwitchFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      modelSwitchBodies.push(body);
      if (body.action === 'preselect_mode') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              conversation: {
                conversationId: 'conv_model_only',
                version: 2,
                projectId: 'proj_synth_pilot_a',
                opportunityId: 'opp_alpha_001',
                executionMode: 'byos_internal_self_use',
                byosClient: 'codex',
                selectedModelId: 'gpt-5.3-codex',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      // D09: Return conflicting cliProvider vs byosClient -> MUST be rejected 502!
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            conversation: { conversationId: 'conv_model_only', version: 3 },
            assistantMessage: { content: 'conflict test' },
            receipt: {
              conversationId: 'conv_model_only',
              runId: 'run_conflict_01',
              terminalStatus: 'completed',
              executionMode: 'byos_internal_self_use',
              byosClient: 'agy', // CONFLICTS with codex!
              cliProvider: 'codex',
              selectedModelId: 'gpt-5.3-codex',
              retryInterceptionSupported: false,
              retryInterceptionGuaranteed: false,
              externalCustomerDeliveryBlocked: true,
            },
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const modelRes = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      selectedModelId: 'gpt-5.3-codex',
      content: 'model switch test',
      conversationId: 'conv_model_only',
      conversationVersion: 1,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      boundSelectedModelId: 'codex-local-subscription',
      fetchImpl: modelSwitchFetch,
    });
    expect(modelSwitchBodies[0]?.action).toBe('preselect_mode');
    expect(modelSwitchBodies[0]?.selectedModelId).toBe('gpt-5.3-codex');
    expect(modelSwitchBodies[1]?.expectedSelectedModelId).toBe('gpt-5.3-codex');
    expect(modelRes.ok).toBe(false); // Rejected conflicting cliProvider vs byosClient (D09)!

    // E03: Transport error (response drop) retains original idempotencyKey and marks outcomeUnknown: true!
    const dropFetch = vi.fn(async () => {
      throw new TypeError('network connection dropped mid-response');
    }) as unknown as typeof fetch;
    const droppedRes = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      content: 'dropped message',
      conversationId: 'conv_drop_01',
      conversationVersion: 2,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      idempotencyKey: 'idem_keep_exact_001',
      fetchImpl: dropFetch,
    });
    expect(droppedRes.ok).toBe(false);
    if (!droppedRes.ok) {
      expect(droppedRes.outcomeUnknown).toBe(true);
      expect(droppedRes.idempotencyKey).toBe('idem_keep_exact_001');
    }

    // D12 + E04 + R2-06: Verify App.tsx uses independent revokeOpRef, clears loginPasscode on origin switch,
    // mounts Plane1ThinHostApp, and has 100% removed legacy synthetic TodayPane & AssistantPane demos
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const appSrc = readFileSync(resolve(__dirname, '../App.tsx'), 'utf8');
    expect(appSrc).toContain('revokeOpRef');
    expect(appSrc).toContain("setLoginPasscode('')");
    expect(appSrc).toContain('Plane1ThinHostApp');
    expect(appSrc).not.toContain('TodayPane');
    expect(appSrc).not.toContain('AssistantPane');
    expect(existsSync(resolve(__dirname, '../components/TodayPane.tsx'))).toBe(false);
    expect(existsSync(resolve(__dirname, '../components/AssistantPane.tsx'))).toBe(false);
  });

  it('R4 P1-6 + P1-7 + P2-3: bound-thread 404 signals wipe without auto-create, contradictory model receipts are rejected in both directions, and lost-response recovery replays frozen v1 + idempotencyKey', async () => {
    // P1-6: Bound thread receiving uniform 404 (clearClientCache: false) returns threadNotFound=true with NO auto-create!
    const calls404: string[] = [];
    const fetch404 = vi.fn(async (url: RequestInfo | URL) => {
      calls404.push(String(url));
      return new Response(
        JSON.stringify({
          ok: false,
          code: 'RESOURCE_NOT_FOUND',
          message: 'Not found',
          clearClientCache: false,
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const notFoundRes = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      selectedModelId: 'codex-local-subscription',
      content: 'second turn after access revoked',
      conversationId: 'conv_bound_404',
      conversationVersion: 2,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      boundSelectedModelId: 'codex-local-subscription',
      fetchImpl: fetch404,
    });
    expect(notFoundRes.ok).toBe(false);
    if (!notFoundRes.ok) {
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.threadNotFound).toBe(true);
      expect(notFoundRes.confirmedBinding).toBeUndefined();
    }
    expect(calls404).toHaveLength(1);
    expect(calls404[0]).toContain('/api/v1/conversations/conv_bound_404/messages');

    // P1-7: Contradictory model receipts rejected in BOTH directions (NO selected || requested fallback!)
    const makeContradictoryFetch = (
      selectedModelId: string,
      requestedModelId: string,
    ) =>
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            requestId: 'req_p17_test',
            data: {
              conversation: { conversationId: 'conv_p17', version: 2 },
              assistantMessage: { content: 'synthetic reply' },
              receipt: {
                conversationId: 'conv_p17',
                runId: 'run_p17',
                terminalStatus: 'completed',
                executionMode: 'byos_internal_self_use',
                byosClient: 'codex',
                cliProvider: 'codex',
                selectedModelId,
                requestedModelId,
                retryInterceptionSupported: false,
                retryInterceptionGuaranteed: false,
                externalCustomerDeliveryBlocked: true,
              },
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
      ) as unknown as typeof fetch;

    const wrongSelectedRightRequested = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      selectedModelId: 'codex-local-subscription',
      content: 'model check 1',
      conversationId: 'conv_p17',
      conversationVersion: 1,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      boundSelectedModelId: 'codex-local-subscription',
      fetchImpl: makeContradictoryFetch(
        'wrong-model-id',
        'codex-local-subscription',
      ),
    });
    expect(wrongSelectedRightRequested.ok).toBe(false);

    const rightSelectedWrongRequested = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      selectedModelId: 'codex-local-subscription',
      content: 'model check 2',
      conversationId: 'conv_p17',
      conversationVersion: 1,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      boundSelectedModelId: 'codex-local-subscription',
      fetchImpl: makeContradictoryFetch(
        'codex-local-subscription',
        'wrong-requested-model',
      ),
    });
    expect(rightSelectedWrongRequested.ok).toBe(false);

    // P2-3: Lost-response recovery replays with FROZEN originalVersion="v1" + original idempotencyKey + operationId
    // (recovers cached 201 with X-Idempotency-Replayed: true instead of sending v2 -> 412 or double-executing!)
    let serverExecCount = 0;
    const replayLog: Array<{
      method: string;
      ifMatch: string | null;
      idemKey: string | null;
      opId: string | null;
    }> = [];
    let shouldDropFirst = true;

    const statefulServerFetch = vi.fn(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        const hdrs = new Headers(init?.headers);
        if (method === 'GET' && u.includes('/api/v1/conversations/conv_p23/messages')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                conversation: {
                  conversationId: 'conv_p23',
                  version: 3, // server already moved ahead to v3!
                  projectId: 'proj_synth_pilot_a',
                  opportunityId: 'opp_alpha_001',
                  executionMode: 'byos_internal_self_use',
                  byosClient: 'codex',
                  selectedModelId: 'codex-local-subscription',
                },
                messages: [{ role: 'user' }, { role: 'assistant' }],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        const ifMatch = hdrs.get('If-Match');
        const idemKey = hdrs.get('Idempotency-Key');
        const opId = hdrs.get('X-Operation-Id');
        replayLog.push({ method, ifMatch, idemKey, opId });

        if (shouldDropFirst) {
          shouldDropFirst = false;
          serverExecCount += 1; // Server committed v1 -> v2, then network dropped before response!
          throw new TypeError('socket hang up after server commit');
        }

        // Strict server replay rule: ONLY frozen original "v1" + same idemKey replays cached 201!
        if (ifMatch !== '"v1"') {
          return new Response(
            JSON.stringify({ ok: false, code: 'PRECONDITION_VERSION_MISMATCH' }),
            { status: 412, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return new Response(
          JSON.stringify({
            ok: true,
            requestId: 'req_p23_replay',
            data: {
              conversation: { conversationId: 'conv_p23', version: 2 },
              assistantMessage: { content: 'recovered cached reply' },
              receipt: {
                conversationId: 'conv_p23',
                runId: 'run_p23_orig',
                terminalStatus: 'completed',
                executionMode: 'byos_internal_self_use',
                byosClient: 'codex',
                cliProvider: 'codex',
                selectedModelId: 'codex-local-subscription',
                requestedModelId: 'codex-local-subscription',
                retryInterceptionSupported: false,
                retryInterceptionGuaranteed: false,
                externalCustomerDeliveryBlocked: true,
              },
            },
          }),
          {
            status: 201,
            headers: {
              'Content-Type': 'application/json',
              'X-Idempotency-Replayed': 'true',
            },
          },
        );
      },
    ) as unknown as typeof fetch;

    const firstAttempt = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      selectedModelId: 'codex-local-subscription',
      content: 'commit then drop',
      conversationId: 'conv_p23',
      conversationVersion: 1,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      boundSelectedModelId: 'codex-local-subscription',
      idempotencyKey: 'idem-23',
      operationId: 'op-23',
      fetchImpl: statefulServerFetch,
    });
    expect(firstAttempt.ok).toBe(false);
    expect(firstAttempt.ok ? null : firstAttempt.outcomeUnknown).toBe(true);
    const recovery = !firstAttempt.ok ? firstAttempt.pendingRecovery : undefined;
    expect(recovery).toBeDefined();
    expect(recovery?.originalVersion).toBe(1);
    expect(recovery?.idempotencyKey).toBe('idem-23');
    expect(recovery?.operationId).toBe('op-23');

    const recovered = await recoverDesktopUnknownOutcomeTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      recovery: recovery!,
      fetchImpl: statefulServerFetch,
    });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.receipt.replayed).toBe(true);
      expect(recovered.receipt.replyText).toBe('recovered cached reply');
      // P2-7: Historical receipt keeps original v2 while latestBinding carries full authoritative v3 state!
      expect(recovered.receipt.version).toBe(2);
      expect(recovered.latestBinding?.version).toBe(3);
      expect(recovered.latestBinding?.executionMode).toBe('byos_internal_self_use');
    }
    expect(serverExecCount).toBe(1);
    expect(replayLog).toHaveLength(2);
    expect(replayLog[1]?.ifMatch).toBe('"v1"');
    expect(replayLog[1]?.idemKey).toBe('idem-23');
    expect(replayLog[1]?.opId).toBe('op-23');
    expect(typeof fetchDesktopConversationState).toBe('function');
  });

  it('R5 P0-1 + P1-4 + P2-6 + P2-7: explicit 503 never sets pendingRecovery, replay-only misses return replayRecordNotFound, post-replay GET 404/401 discards reply, body-read drop preserves frozen recovery, and GET v3 mode change merges full latestBinding', async () => {
    // P0-1 + P1-5: Explicit pre-execution HTTP 503 JSON admission failure (`executionOutcome: 'not_executed'`)
    // is KNOWN failure (outcomeUnknown=false, NO pendingRecovery!)
    const fetch503 = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: false,
          code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
          message: 'BYOS transport not configured',
          executionOutcome: 'not_executed',
        }),
        {
          status: 503,
          headers: {
            'Content-Type': 'application/json',
            'x-opcorbit-error-reason': 'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          },
        },
      ),
    ) as unknown as typeof fetch;
    const res503 = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      selectedModelId: 'codex-local-subscription',
      content: 'explicit 503 check',
      conversationId: 'conv_503',
      conversationVersion: 1,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      boundSelectedModelId: 'codex-local-subscription',
      fetchImpl: fetch503,
    });
    expect(res503.ok).toBe(false);
    if (!res503.ok) {
      expect(res503.outcomeUnknown).toBe(false);
      expect(res503.pendingRecovery).toBeUndefined();
    }

    // P0-1: recoverDesktopUnknownOutcomeTurn sends X-Idempotency-Replay-Only: 1 and returns replayRecordNotFound on 404!
    let sawReplayOnlyHeader: string | null = null;
    const fetchReplayMiss = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      sawReplayOnlyHeader = new Headers(init?.headers).get('X-Idempotency-Replay-Only');
      return new Response(
        JSON.stringify({ ok: false, code: 'RESOURCE_NOT_FOUND', message: 'Not found' }),
        {
          status: 404,
          headers: {
            'Content-Type': 'application/json',
            'x-opcorbit-error-reason': 'IDEMPOTENCY_RECORD_NOT_FOUND',
          },
        },
      );
    }) as unknown as typeof fetch;
    const replayMiss = await recoverDesktopUnknownOutcomeTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      recovery: {
        conversationId: 'conv_miss',
        originalVersion: 1,
        content: 'never reached server',
        operationId: 'op-miss',
        idempotencyKey: 'idem-miss',
        projectId: 'proj_synth_pilot_a',
        opportunityId: 'opp_alpha_001',
        executionMode: 'byos_internal_self_use',
        byosClient: 'codex',
        selectedModelId: 'codex-local-subscription',
      },
      fetchImpl: fetchReplayMiss,
    });
    expect(sawReplayOnlyHeader).toBe('1');
    expect(replayMiss.ok).toBe(false);
    if (!replayMiss.ok) {
      expect(replayMiss.replayRecordNotFound).toBe(true);
    }

    // P1-4: Post-replay GET returning 404 or 401 MUST discard replayed 201 reply!
    for (const getStatus of [404, 401] as const) {
      const fetchPostReplayDenied = vi.fn(
        async (_u: RequestInfo | URL, init?: RequestInit) => {
          if ((init?.method ?? 'GET') === 'GET') {
            return new Response(
              JSON.stringify({
                ok: false,
                code: getStatus === 404 ? 'RESOURCE_NOT_FOUND' : 'AUTH_REQUIRED',
                clearClientCache: getStatus === 401,
              }),
              { status: getStatus, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              ok: true,
              requestId: 'req_r5_p14',
              data: {
                conversation: { conversationId: 'conv_p14', version: 2 },
                assistantMessage: { content: 'SECRET_MUST_BE_DISCARDED' },
                receipt: {
                  conversationId: 'conv_p14',
                  runId: 'run_p14',
                  terminalStatus: 'completed',
                  executionMode: 'byos_internal_self_use',
                  byosClient: 'codex',
                  cliProvider: 'codex',
                  selectedModelId: 'codex-local-subscription',
                  requestedModelId: 'codex-local-subscription',
                  retryInterceptionSupported: false,
                  retryInterceptionGuaranteed: false,
                  externalCustomerDeliveryBlocked: true,
                },
              },
            }),
            {
              status: 201,
              headers: {
                'Content-Type': 'application/json',
                'X-Idempotency-Replayed': 'true',
              },
            },
          );
        },
      ) as unknown as typeof fetch;

      const deniedRecovery = await recoverDesktopUnknownOutcomeTurn({
        serverUrl: 'http://127.0.0.1:3000',
        sessionToken: 'sess_ok.sig',
        sessionOrigin: 'http://127.0.0.1:3000',
        recovery: {
          conversationId: 'conv_p14',
          originalVersion: 1,
          content: 'replayed then revoked',
          operationId: 'op-p14',
          idempotencyKey: 'idem-p14',
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          executionMode: 'byos_internal_self_use',
          byosClient: 'codex',
          selectedModelId: 'codex-local-subscription',
        },
        fetchImpl: fetchPostReplayDenied,
      });
      expect(deniedRecovery.ok).toBe(false);
      if (!deniedRecovery.ok) {
        expect(deniedRecovery.status).toBe(getStatus);
        if (getStatus === 404) expect(deniedRecovery.threadNotFound).toBe(true);
        if (getStatus === 401) expect(deniedRecovery.clearClientCache).toBe(true);
      }
    }

    // P2-6: HTTP 201 whose response body stream interrupts mid-read preserves outcomeUnknown + pendingRecovery!
    const fetchBodyInterrupt = vi.fn(async () => ({
      ok: true,
      status: 201,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      text: async () => {
        throw new TypeError('body stream interrupted after 201 headers');
      },
    })) as unknown as typeof fetch;
    const bodyDropRes = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      selectedModelId: 'codex-local-subscription',
      content: 'body interrupt check',
      conversationId: 'conv_p26',
      conversationVersion: 1,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      boundSelectedModelId: 'codex-local-subscription',
      idempotencyKey: 'idem-26',
      operationId: 'op-26',
      fetchImpl: fetchBodyInterrupt,
    });
    expect(bodyDropRes.ok).toBe(false);
    if (!bodyDropRes.ok) {
      expect(bodyDropRes.outcomeUnknown).toBe(true);
      expect(bodyDropRes.pendingRecovery?.originalVersion).toBe(1);
      expect(bodyDropRes.pendingRecovery?.idempotencyKey).toBe('idem-26');
      expect(bodyDropRes.pendingRecovery?.operationId).toBe('op-26');
    }

    // P2-7: When GET after replay shows server moved to v3 on n1x_vllm, latestBinding carries full n1x_vllm state!
    const fetchModeChangedV3 = vi.fn(
      async (_u: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                conversation: {
                  conversationId: 'conv_p27',
                  version: 3,
                  projectId: 'proj_synth_pilot_a',
                  opportunityId: 'opp_alpha_001',
                  executionMode: 'n1x_vllm',
                  byosClient: null,
                  selectedModelId: 'n1x-private-vllm-qwen3-coder',
                },
                messages: [{ role: 'user' }, { role: 'assistant' }],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            requestId: 'req_p27',
            data: {
              conversation: { conversationId: 'conv_p27', version: 2 },
              assistantMessage: { content: 'old byos reply' },
              receipt: {
                conversationId: 'conv_p27',
                runId: 'run_p27',
                terminalStatus: 'completed',
                executionMode: 'byos_internal_self_use',
                byosClient: 'codex',
                cliProvider: 'codex',
                selectedModelId: 'codex-local-subscription',
                requestedModelId: 'codex-local-subscription',
                retryInterceptionSupported: false,
                retryInterceptionGuaranteed: false,
                externalCustomerDeliveryBlocked: true,
              },
            },
          }),
          {
            status: 201,
            headers: { 'Content-Type': 'application/json', 'X-Idempotency-Replayed': 'true' },
          },
        );
      },
    ) as unknown as typeof fetch;
    const p27Res = await recoverDesktopUnknownOutcomeTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      recovery: {
        conversationId: 'conv_p27',
        originalVersion: 1,
        content: 'p27 msg',
        operationId: 'op-27',
        idempotencyKey: 'idem-27',
        projectId: 'proj_synth_pilot_a',
        opportunityId: 'opp_alpha_001',
        executionMode: 'byos_internal_self_use',
        byosClient: 'codex',
        selectedModelId: 'codex-local-subscription',
      },
      fetchImpl: fetchModeChangedV3,
    });
    expect(p27Res.ok).toBe(true);
    if (p27Res.ok) {
      expect(p27Res.receipt.version).toBe(2);
      expect(p27Res.latestBinding?.version).toBe(3);
      expect(p27Res.latestBinding?.executionMode).toBe('n1x_vllm');
      expect(p27Res.latestBinding?.byosClient).toBeNull();
      expect(p27Res.latestBinding?.selectedModelId).toBe('n1x-private-vllm-qwen3-coder');
    }
  });

  it('R6 P0-1 + P0-2 + P1-4 + P1-5 + P1-6: aborts stale create chain on channel switch, blocks auto reauthConfirmed=true, wipes on 404/401 body-stream drop, freezes timeout 503 & in-flight 409', async () => {
    // P0-1: Holding create 201 while channel switches to N1X MUST abort BEFORE issuing POST /messages!
    let channelCurrent = true;
    let msgPostsAfterCreate = 0;
    let releaseCreate!: () => void;
    const createHeld = new Promise<void>((r) => {
      releaseCreate = r;
    });
    const p01Fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/v1/conversations')) {
        await createHeld;
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              conversation: {
                conversationId: 'conv_r6_p01',
                version: 1,
                projectId: 'proj_synth_pilot_a',
                opportunityId: 'opp_alpha_001',
                executionMode: 'byos_internal_self_use',
                byosClient: 'codex',
                selectedModelId: 'codex-local-subscription',
              },
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      msgPostsAfterCreate += 1;
      return new Response('{}', { status: 201 });
    }) as unknown as typeof fetch;

    const p01TurnP = sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      content: 'stale create chain check',
      assertChannelUnchanged: () => channelCurrent,
      fetchImpl: p01Fetch,
    });
    channelCurrent = false;
    releaseCreate();
    const p01Res = await p01TurnP;
    expect(p01Res.ok).toBe(false);
    if (!p01Res.ok) {
      expect(p01Res.channelAborted).toBe(true);
    }
    expect(msgPostsAfterCreate).toBe(0);

    // P0-2: Cross-mode turn WITHOUT explicit preselectReauthConfirmed MUST fail closed 409 (0 fetch calls!)
    const zeroCallFetch = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    const p02Res = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      content: 'must not auto switch back to BYOS',
      conversationId: 'conv_r6_p02',
      conversationVersion: 3,
      boundExecutionMode: 'n1x_vllm',
      boundByosClient: null,
      boundSelectedModelId: 'n1x-private-vllm-qwen3-coder',
      fetchImpl: zeroCallFetch,
    });
    expect(p02Res.ok).toBe(false);
    if (!p02Res.ok) {
      expect(p02Res.status).toBe(409);
      expect(p02Res.reauthRequired).toBe(true);
    }
    expect(zeroCallFetch).not.toHaveBeenCalled();

    // P1-4: Post-replay GET receives 404 or 401 headers then body stream fails -> MUST still discard & signal wipe!
    for (const failStatus of [404, 401] as const) {
      let step = 0;
      const bodyDropGetFetch = vi.fn(async () => {
        step += 1;
        if (step === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                conversation: { conversationId: 'conv_r6_p14', version: 2 },
                assistantMessage: { content: 'STALE_REPLAY_REPLY' },
                receipt: {
                  conversationId: 'conv_r6_p14',
                  runId: 'run_r6_p14',
                  executionMode: 'byos_internal_self_use',
                  cliProvider: 'codex',
                  byosClient: 'codex',
                  selectedModelId: 'codex-local-subscription',
                  requestedModelId: 'codex-local-subscription',
                  terminalStatus: 'completed',
                  retryInterceptionSupported: false,
                  retryInterceptionGuaranteed: false,
                  externalCustomerDeliveryBlocked: true,
                },
              },
            }),
            {
              status: 201,
              headers: {
                'Content-Type': 'application/json',
                'x-idempotency-replayed': 'true',
              },
            },
          );
        }
        return {
          ok: false,
          status: failStatus,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          text: async () => {
            throw new TypeError('body stream interrupted after status header');
          },
        } as unknown as Response;
      }) as unknown as typeof fetch;

      const p14Res = await recoverDesktopUnknownOutcomeTurn({
        serverUrl: 'http://127.0.0.1:3000',
        sessionToken: 'sess_ok.sig',
        sessionOrigin: 'http://127.0.0.1:3000',
        recovery: {
          conversationId: 'conv_r6_p14',
          originalVersion: 1,
          content: 'p1-4 body drop test',
          operationId: 'op-r6-p14',
          idempotencyKey: 'idem-r6-p14',
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          executionMode: 'byos_internal_self_use',
          byosClient: 'codex',
          selectedModelId: 'codex-local-subscription',
        },
        fetchImpl: bodyDropGetFetch,
      });
      expect(p14Res.ok).toBe(false);
      if (!p14Res.ok) {
        expect(p14Res.status).toBe(failStatus);
        if (failStatus === 404) {
          expect(p14Res.threadNotFound).toBe(true);
        } else {
          expect(p14Res.clearClientCache).toBe(true);
        }
      }
    }

    // P1-5: Timeout 503 (`BYOS_EXECUTION_TIMEOUT`, `executionOutcome: 'unknown'`) MUST freeze pendingRecovery!
    const timeout503Fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: false,
          code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
          message: 'BYOS timed out',
          executionOutcome: 'unknown',
        }),
        {
          status: 503,
          headers: {
            'Content-Type': 'application/json',
            'x-opcorbit-error-reason': 'BYOS_EXECUTION_TIMEOUT',
          },
        },
      ),
    ) as unknown as typeof fetch;
    const timeoutRes = await sendDesktopAssistantTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      executionMode: 'byos_internal_self_use',
      byosClient: 'codex',
      content: 'timeout freeze test',
      conversationId: 'conv_r6_p15',
      conversationVersion: 1,
      boundExecutionMode: 'byos_internal_self_use',
      boundByosClient: 'codex',
      boundSelectedModelId: 'codex-local-subscription',
      fetchImpl: timeout503Fetch,
    });
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) {
      expect(timeoutRes.outcomeUnknown).toBe(true);
      expect(timeoutRes.pendingRecovery?.conversationId).toBe('conv_r6_p15');
    }

    // P1-6: Replay-only 409 IDEMPOTENCY_IN_FLIGHT MUST keep pendingRecovery frozen!
    const inFlight409Fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: false,
          code: 'CONFLICT_PARAMS_OR_INVALIDATED',
          message: 'Still executing in flight',
          executionOutcome: 'unknown',
        }),
        {
          status: 409,
          headers: {
            'Content-Type': 'application/json',
            'x-opcorbit-error-reason': 'IDEMPOTENCY_IN_FLIGHT',
          },
        },
      ),
    ) as unknown as typeof fetch;
    const inFlightRecovery = {
      conversationId: 'conv_r6_p16',
      originalVersion: 1,
      content: 'in flight test',
      operationId: 'op-r6-p16',
      idempotencyKey: 'idem-r6-p16',
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      executionMode: 'byos_internal_self_use' as const,
      byosClient: 'codex' as const,
      selectedModelId: 'codex-local-subscription',
    };
    const p16Res = await recoverDesktopUnknownOutcomeTurn({
      serverUrl: 'http://127.0.0.1:3000',
      sessionToken: 'sess_ok.sig',
      sessionOrigin: 'http://127.0.0.1:3000',
      recovery: inFlightRecovery,
      fetchImpl: inFlight409Fetch,
    });
    expect(p16Res.ok).toBe(false);
    if (!p16Res.ok) {
      expect(p16Res.status).toBe(409);
      expect(p16Res.replayInFlightOrUnknown).toBe(true);
      expect(p16Res.pendingRecovery).toEqual(inFlightRecovery);
    }
  });
});
