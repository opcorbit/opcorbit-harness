import { describe, expect, it, vi } from 'vitest';
import { SYNTHETIC_INBOX_ITEMS } from '../data/synthetic-fixtures';
import {
  LOCAL_BACKEND_URL,
  rehydrateMobileVersionTruth,
  signInMobileSession,
} from '../runtime/api';
import {
  executeGuardedInboxAction,
  type TwoStageConfirmationBundle,
} from '../runtime/inbox-actions';
import { handleForegroundResume } from '../runtime/lifecycle';
import {
  F07_OFFLINE_APPROVAL_REJECTED_TEXT,
  applyConnectivityChange,
  completeServerRehydrate,
  createInitialOfflineGuardState,
  evaluateOfflineGuard,
  type VerifiedTargetSnapshot,
} from '../runtime/offline-guard';
import { ScopedCacheStore } from '../runtime/scoped-cache';

const SAMPLE_SHA256 =
  'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

function makeVerifiedOnlineGuard() {
  const target: VerifiedTargetSnapshot = {
    targetId: 'drf_alpha_visible_001',
    targetKind: 'deliverable_draft',
    projectId: 'proj_synth_pilot_a',
    version: 3,
    renderedSha256: SAMPLE_SHA256,
    policyEpoch: 2,
    controlEpoch: 4,
    allowedActions: ['return_for_revision', 'approve_internal_only'],
    status: 'draft_pending_review',
    verifiedAt: '2026-12-28T03:00:00.000Z',
    syncGeneration: 1,
  };
  return createInitialOfflineGuardState(3, 4, 'authoritative', [target], 2);
}

function makeTwoStageConfirmation(): TwoStageConfirmationBundle {
  return {
    stage1Confirmation: {
      confirmationId: 'conf_s1_p1_001',
      actorId: 'approver_a',
      stage: 1,
      actionSummary: '阶段 1 核对 drf_alpha_visible_001 v3 与 SHA-256 摘要',
      confirmedAt: '2026-12-28T03:00:00.000Z',
    },
    stage2Confirmation: {
      confirmationId: 'conf_s2_p1_002',
      actorId: 'reviewer_b',
      stage: 2,
      actionSummary: '阶段 2 独立复核人签认 drf_alpha_visible_001 v3',
      confirmedAt: '2026-12-28T03:00:05.000Z',
    },
  };
}

describe('Wave 4 Native Mobile Hardening — P1-3 Real Bearer Login & P1-4 Zero Fake Local Approved', () => {
  it('P1-3: authenticates via real POST /api/v1/session, stores Bearer token, wipes cache, and never sends x-opcorbit-actor', async () => {
    const cache = new ScopedCacheStore();
    cache.set(
      { tenantId: 'tenant_synth_001', opportunityId: 'opp_alpha_001' },
      'prev',
      { leaked: true },
    );

    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        capturedUrl = typeof input === 'string' ? input : input.toString();
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        return new Response(
          JSON.stringify({
            ok: true,
            status: 201,
            meta: { policyEpoch: 3, controlEpoch: 5 },
            data: {
              sessionToken: 'sess_ios_001.hmac_sig_mobile_999',
              actor: {
                actorId: 'approver_a',
                tenantId: 'tenant_synth_001',
                displayName: '合成负责人甲',
                role: 'opportunity_approver',
                allowedProjectIds: ['proj_synth_pilot_a'],
              },
              session: {
                sessionId: 'sess_ios_001',
                policyEpoch: 3,
                controlEpoch: 5,
                executionMode: 'byos_internal_self_use',
              },
              executionMode: 'byos_internal_self_use',
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      },
    ) as unknown as typeof fetch;

    const result = await signInMobileSession({
      baseUrl: LOCAL_BACKEND_URL,
      actorId: 'approver_a',
      tenantId: 'tenant_synth_001',
      passcode: 'synth-pass-approver_a-v2',
      cacheStore: cache,
      fetchImpl: fetchMock,
    });

    expect(cache.size).toBe(0);
    expect(capturedUrl).toBe('http://127.0.0.1:3000/api/v1/session');
    expect(capturedBody.action).toBe('login');
    expect(capturedBody.actorId).toBe('approver_a');
    expect(capturedBody.passcode).toBe('synth-pass-approver_a-v2');
    expect(capturedHeaders['x-opcorbit-actor']).toBeUndefined();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.authStatus).toBe('AUTHENTICATED');
      expect(result.sessionToken).toBe('sess_ios_001.hmac_sig_mobile_999');
      expect(result.controlEpoch).toBe(5);
    }
  });

  it('P1-3: marks session OFFLINE_UNAUTHENTICATED when server is unreachable and refuses bare actorId login', async () => {
    const cache = new ScopedCacheStore();

    const neverCalled = vi.fn() as unknown as typeof fetch;
    const bareLogin = await signInMobileSession({
      baseUrl: LOCAL_BACKEND_URL,
      actorId: 'approver_a',
      passcode: '',
      cacheStore: cache,
      fetchImpl: neverCalled,
    });
    expect(bareLogin.ok).toBe(false);
    expect(bareLogin.authStatus).toBe('UNAUTHENTICATED');
    expect(bareLogin.sessionToken).toBeNull();
    expect(neverCalled).not.toHaveBeenCalled();

    const offlineFetch = vi.fn(async () => {
      throw new TypeError('Network request failed');
    }) as unknown as typeof fetch;

    const offlineLogin = await signInMobileSession({
      baseUrl: LOCAL_BACKEND_URL,
      actorId: 'approver_a',
      passcode: 'synth-pass-approver_a-v2',
      cacheStore: cache,
      fetchImpl: offlineFetch,
    });
    expect(offlineLogin.ok).toBe(false);
    expect(offlineLogin.authStatus).toBe('OFFLINE_UNAUTHENTICATED');
    expect(offlineLogin.sessionToken).toBeNull();
  });

  it('P1-4: leaves inbox item strictly unapproved (approved === false) when offline', async () => {
    const cache = new ScopedCacheStore();
    const offlineState = applyConnectivityChange(makeVerifiedOnlineGuard(), {
      simulatedOffline: true,
    });
    const neverCalledFetch = vi.fn() as unknown as typeof fetch;

    const outcome = await executeGuardedInboxAction({
      itemId: 'appr_alpha_v3_001',
      items: SYNTHETIC_INBOX_ITEMS,
      guardState: offlineState,
      authStatus: 'AUTHENTICATED',
      sessionToken: 'sess_ios_001.hmac_sig_mobile_999',
      baseUrl: LOCAL_BACKEND_URL,
      actorId: 'reviewer_b',
      confirmation: makeTwoStageConfirmation(),
      cacheStore: cache,
      fetchImpl: neverCalledFetch,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.approved).toBe(false);
    expect(outcome.message).toBe(F07_OFFLINE_APPROVAL_REJECTED_TEXT);
    expect(outcome.message).toBe(
      'F07 离线禁止审批（无服务端权威回执，拒绝本地假通过）',
    );
    expect(
      outcome.items.find((i) => i.id === 'appr_alpha_v3_001')?.status,
    ).toBe('pending');
    expect(neverCalledFetch).not.toHaveBeenCalled();
  });

  it('P1-4: leaves inbox item strictly unapproved (approved === false) on HTTP 503 and marks versionSyncState=stale_offline', async () => {
    const cache = new ScopedCacheStore();
    const onlineState = makeVerifiedOnlineGuard();

    const fetch503 = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          status: 503,
          code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
          message: 'Backend temporarily unavailable',
          requestId: 'req_mob_503_01',
          operationId: null,
          clearClientCache: false,
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const outcome = await executeGuardedInboxAction({
      itemId: 'appr_alpha_v3_001',
      items: SYNTHETIC_INBOX_ITEMS,
      guardState: onlineState,
      authStatus: 'AUTHENTICATED',
      sessionToken: 'sess_ios_001.hmac_sig_mobile_999',
      baseUrl: LOCAL_BACKEND_URL,
      actorId: 'reviewer_b',
      confirmation: makeTwoStageConfirmation(),
      cacheStore: cache,
      fetchImpl: fetch503,
    });

    expect(fetch503).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(false);
    expect(outcome.approved).toBe(false);
    expect(outcome.status).toBe(503);
    expect(outcome.message).toBe(
      'F07 离线禁止审批（无服务端权威回执，拒绝本地假通过）',
    );
    expect(
      outcome.items.find((i) => i.id === 'appr_alpha_v3_001')?.status,
    ).toBe('pending');
    expect(outcome.nextGuardState.versionSyncState).toBe('stale_offline');
    expect(evaluateOfflineGuard(outcome.nextGuardState, 'approve').disabled).toBe(
      true,
    );
  });

  it('P1-4: leaves inbox item strictly unapproved (approved === false) on network error / timeout', async () => {
    const cache = new ScopedCacheStore();
    const onlineState = makeVerifiedOnlineGuard();

    const networkErrFetch = vi.fn(async () => {
      throw new Error('ECONNRESET: network timeout');
    }) as unknown as typeof fetch;

    const outcome = await executeGuardedInboxAction({
      itemId: 'appr_alpha_v3_001',
      items: SYNTHETIC_INBOX_ITEMS,
      guardState: onlineState,
      authStatus: 'AUTHENTICATED',
      sessionToken: 'sess_ios_001.hmac_sig_mobile_999',
      baseUrl: LOCAL_BACKEND_URL,
      actorId: 'reviewer_b',
      confirmation: makeTwoStageConfirmation(),
      cacheStore: cache,
      fetchImpl: networkErrFetch,
    });

    expect(networkErrFetch).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(false);
    expect(outcome.approved).toBe(false);
    expect(outcome.message).toBe(
      'F07 离线禁止审批（无服务端权威回执，拒绝本地假通过）',
    );
    expect(
      outcome.items.find((i) => i.id === 'appr_alpha_v3_001')?.status,
    ).toBe('pending');
    expect(outcome.nextGuardState.versionSyncState).toBe('stale_offline');
    expect(evaluateOfflineGuard(outcome.nextGuardState, 'approve').allowed).toBe(
      false,
    );
  });

  it('P1-4 + P1-3 + R0-02: marks item approved ONLY on actual HTTP 200/201 server receipt carrying approvalSigned=true + persisted decision + Bearer auth', async () => {
    const cache = new ScopedCacheStore();
    const onlineState = makeVerifiedOnlineGuard();
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};

    const fetch200 = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = typeof url === 'string' ? url : url.toString();
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            data: {
              approvalSigned: true,
              serverReceipt: {
                receiptId: 'appr_rcpt_srv_200_001',
              },
              deliverable: {
                record: {
                  draftId: 'drf_alpha_visible_001',
                  projectId: 'proj_synth_pilot_a',
                  version: 3,
                  status: 'approved_internal_only',
                  renderedSha256: SAMPLE_SHA256,
                },
                approvalDecision: {
                  decisionId: 'dec_srv_200_001',
                  receiptId: 'appr_rcpt_srv_200_001',
                  approvedVersion: 3,
                  approvedRenderedSha256: SAMPLE_SHA256,
                  approvedAt: '2026-12-28T03:00:06.000Z',
                },
              },
              externalMessagesSent: 0,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    ) as unknown as typeof fetch;

    const outcome = await executeGuardedInboxAction({
      itemId: 'appr_alpha_v3_001',
      items: SYNTHETIC_INBOX_ITEMS,
      guardState: onlineState,
      authStatus: 'AUTHENTICATED',
      sessionToken: 'sess_ios_001.hmac_sig_mobile_999',
      baseUrl: LOCAL_BACKEND_URL,
      actorId: 'reviewer_b',
      confirmation: makeTwoStageConfirmation(),
      cacheStore: cache,
      fetchImpl: fetch200,
    });

    expect(capturedUrl).toBe(
      'http://127.0.0.1:3000/api/v1/deliverables/drf_alpha_visible_001/approve',
    );
    expect(capturedHeaders.Authorization).toBe(
      'Bearer sess_ios_001.hmac_sig_mobile_999',
    );
    expect(capturedHeaders['If-Match']).toBe('"v3"');
    expect(capturedHeaders['Idempotency-Key']).toBeTruthy();
    expect(capturedHeaders['x-opcorbit-actor']).toBeUndefined();

    expect(outcome.ok).toBe(true);
    expect(outcome.approved).toBe(true);
    expect(outcome.receiptId).toBe('appr_rcpt_srv_200_001');
    expect(outcome.decisionId).toBe('dec_srv_200_001');
    expect(outcome.status).toBe(200);
    expect(
      outcome.items.find((i) => i.id === 'appr_alpha_v3_001')?.status,
    ).toBe('approved');
  });

  it('P1-4: marks versionSyncState=stale_offline and keeps approvals hard-locked when backend refresh or resume fails', async () => {
    const cache = new ScopedCacheStore();
    const initial = makeVerifiedOnlineGuard();

    const networkErrFetch = vi.fn(async () => {
      throw new TypeError('connect ECONNREFUSED');
    }) as unknown as typeof fetch;

    const refreshRes = await rehydrateMobileVersionTruth({
      baseUrl: LOCAL_BACKEND_URL,
      guardState: initial,
      sessionToken: 'sess_ios_001.hmac_sig_mobile_999',
      targetDraftIds: ['drf_alpha_visible_001'],
      cacheStore: cache,
      fetchImpl: networkErrFetch,
    });

    expect(refreshRes.ok).toBe(false);
    expect(refreshRes.nextGuardState.versionSyncState).toBe('stale_offline');
    expect(refreshRes.nextGuardState.requiresServerRehydrate).toBe(true);
    expect(
      evaluateOfflineGuard(refreshRes.nextGuardState, 'approve').allowed,
    ).toBe(false);
    expect(
      evaluateOfflineGuard(refreshRes.nextGuardState, 'approve').disabled,
    ).toBe(true);

    const resumeRes = await handleForegroundResume({
      prevAppState: 'background',
      nextAppState: 'active',
      guardState: initial,
      cacheStore: cache,
      baseUrl: LOCAL_BACKEND_URL,
      sessionToken: 'sess_ios_001.hmac_sig_mobile_999',
      targetDraftIds: ['drf_alpha_visible_001'],
      fetchImpl: networkErrFetch,
    });
    expect(resumeRes.action).toBe('deferred_offline');
    expect(resumeRes.nextGuardState.versionSyncState).toBe('stale_offline');
    expect(
      evaluateOfflineGuard(resumeRes.nextGuardState, 'release').disabled,
    ).toBe(true);
  });

  it('P1-2: mobile logout If-Match is strictly bound to server session.policyEpoch (1) and NEVER offlineGuard.lastServerVersion (3)', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const { signOutMobileSession } = await import('../runtime/api');

    const cache = new ScopedCacheStore();
    const loginFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          meta: { policyEpoch: 1, controlEpoch: 1, workRev: 3 },
          data: {
            sessionToken: 'sess_ios_epoch1.hmac_sig_001',
            session: {
              sessionId: 'sess_ios_epoch1',
              policyEpoch: 1,
              controlEpoch: 1,
            },
            actor: {
              actorId: 'approver_a',
              tenantId: 'tenant_synth_001',
              role: 'opportunity_approver',
            },
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const signIn = await signInMobileSession({
      baseUrl: LOCAL_BACKEND_URL,
      actorId: 'approver_a',
      passcode: 'synth-pass-a',
      cacheStore: cache,
      fetchImpl: loginFetch,
    });
    expect(signIn.ok).toBe(true);
    if (!signIn.ok) return;
    expect(signIn.policyEpoch).toBe(1);

    // Offline guard tracks work/draft version = 3 (higher than session.policyEpoch = 1)
    const guardAtV3 = completeServerRehydrate(
      createInitialOfflineGuardState(3, 1, 'stale_offline'),
      {
        version: 3,
        policyEpoch: 1,
        controlEpoch: 1,
        syncedAt: '2026-12-28T03:30:00.000Z',
        verifiedTargets: [
          {
            targetId: 'drf_alpha_visible_001',
            targetKind: 'deliverable_draft',
            projectId: 'proj_synth_pilot_a',
            version: 3,
            renderedSha256: SAMPLE_SHA256,
            policyEpoch: 1,
            controlEpoch: 1,
            allowedActions: ['approve_internal_only'],
            status: 'draft_pending_review',
            verifiedAt: '2026-12-28T03:30:00.000Z',
            syncGeneration: 1,
          },
        ],
      },
    );
    expect(guardAtV3.lastServerVersion).toBe(3);

    let logoutIfMatch: string | null = null;
    let logoutStatus = 0;
    const logoutFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const hdrs = new Headers(init?.headers);
      logoutIfMatch = hdrs.get('If-Match');
      const status = logoutIfMatch === '"v1"' ? 200 : 412;
      logoutStatus = status;
      return new Response(
        JSON.stringify(
          status === 200
            ? { ok: true, data: { revoked: true } }
            : { ok: false, code: 'PRECONDITION_VERSION_MISMATCH' },
        ),
        { status, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    await signOutMobileSession({
      baseUrl: LOCAL_BACKEND_URL,
      sessionToken: signIn.sessionToken,
      policyEpoch: signIn.policyEpoch,
      cacheStore: cache,
      fetchImpl: logoutFetch,
    });

    expect(logoutIfMatch).toBe('"v1"');
    expect(logoutStatus).toBe(200);

    // Verify state.tsx binds signOut strictly to sessionPolicyEpochRef.current (never offlineGuard.lastServerVersion)
    const stateSrc = readFileSync(
      resolve(__dirname, '../runtime/state.tsx'),
      'utf8',
    );
    expect(stateSrc).toContain('sessionPolicyEpochRef.current');
    expect(stateSrc).not.toContain('policyEpoch: offlineGuard.lastServerVersion');
  });
});
