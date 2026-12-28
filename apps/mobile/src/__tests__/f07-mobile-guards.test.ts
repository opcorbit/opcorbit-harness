import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_BACKEND_URL,
  INTERNAL_SELF_USE_NOTICE,
  normalizeBaseUrl,
  opcorbitMobileFetch,
} from '../runtime/api';
import { handleForegroundResume } from '../runtime/lifecycle';
import {
  OFFLINE_APPROVAL_BANNER_TEXT,
  RECONNECT_RESYNC_BANNER_TEXT,
  applyConnectivityChange,
  completeServerRehydrate,
  createInitialOfflineGuardState,
  evaluateOfflineGuard,
  executeGuardedAction,
  type VerifiedTargetSnapshot,
} from '../runtime/offline-guard';
import { requestOptionalPermissionSafely } from '../runtime/permissions';
import { ScopedCacheStore } from '../runtime/scoped-cache';

const SAMPLE_SHA256 =
  'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

function makeVerifiedDraftTarget(
  overrides: Partial<VerifiedTargetSnapshot> = {},
): VerifiedTargetSnapshot {
  return {
    targetId: 'drf_alpha_visible_001',
    targetKind: 'deliverable_draft',
    projectId: 'proj_synth_pilot_a',
    version: 5,
    renderedSha256: SAMPLE_SHA256,
    policyEpoch: 2,
    controlEpoch: 6,
    allowedActions: ['return_for_revision', 'approve_internal_only'],
    status: 'draft_pending_review',
    verifiedAt: '2026-12-27T16:00:00.000Z',
    syncGeneration: 1,
    ...overrides,
  };
}

describe('F07 Mobile Guardrails — Offline Approval Block, Revocation Wipe & Resume Reload', () => {
  it('hard-blocks ALL approve, release, and submit actions when offline with exact banner text and ZERO fake local receipts', async () => {
    const initial = createInitialOfflineGuardState(3, 4, 'authoritative', [
      makeVerifiedDraftTarget({ version: 3, controlEpoch: 4 }),
    ]);
    const offlineState = applyConnectivityChange(initial, {
      isConnected: false,
      isInternetReachable: false,
    });

    expect(offlineState.phase).toBe('offline');
    expect(offlineState.requiresServerRehydrate).toBe(true);
    expect(offlineState.targetSnapshotVerified).toBe(false);

    for (const actionKind of ['approve', 'release', 'submit'] as const) {
      const decision = evaluateOfflineGuard(offlineState, actionKind);
      expect(decision.allowed).toBe(false);
      expect(decision.disabled).toBe(true);
      expect(decision.reasonCode).toBe('OFFLINE_HARD_BLOCKED');
      expect(decision.bannerMessage).toBe(OFFLINE_APPROVAL_BANNER_TEXT);
      expect(decision.fakeLocalReceiptForbidden).toBe(true);

      const executor = vi.fn(async () => 'should-never-run');
      const result = await executeGuardedAction(
        offlineState,
        actionKind,
        executor,
      );
      expect(result.executed).toBe(false);
      expect(result.localReceiptGenerated).toBe(false);
      expect(executor).not.toHaveBeenCalled();
    }
  });

  it('keeps approvals locked after reconnect until authoritative target version, hash, permissions and controlEpoch are re-read', async () => {
    const initial = createInitialOfflineGuardState(3, 4, 'authoritative', [
      makeVerifiedDraftTarget({ version: 3, controlEpoch: 4 }),
    ]);
    const offline = applyConnectivityChange(initial, {
      simulatedOffline: true,
    });
    const reconnectedButStale = applyConnectivityChange(offline, {
      simulatedOffline: false,
    });

    expect(reconnectedButStale.phase).toBe('reconnecting_resync_required');
    expect(reconnectedButStale.requiresServerRehydrate).toBe(true);

    const staleDecision = evaluateOfflineGuard(reconnectedButStale, 'approve');
    expect(staleDecision.allowed).toBe(false);
    expect(staleDecision.disabled).toBe(true);
    expect(staleDecision.reasonCode).toBe('RECONNECT_REHYDRATE_REQUIRED');
    expect(staleDecision.bannerMessage).toBe(RECONNECT_RESYNC_BANNER_TEXT);

    // Session-only rehydrate without verifiedTargets MUST stay hard-locked!
    const sessionOnlyStillLocked = completeServerRehydrate(reconnectedButStale, {
      version: 5,
      controlEpoch: 6,
      syncedAt: '2026-12-27T16:00:00.000Z',
    });
    expect(sessionOnlyStillLocked.phase).toBe('reconnecting_resync_required');
    expect(sessionOnlyStillLocked.requiresServerRehydrate).toBe(true);
    expect(evaluateOfflineGuard(sessionOnlyStillLocked, 'approve').disabled).toBe(
      true,
    );

    // Full target rehydrate unlocks cleanly
    const synced = completeServerRehydrate(reconnectedButStale, {
      version: 5,
      policyEpoch: 2,
      controlEpoch: 6,
      syncedAt: '2026-12-27T16:00:00.000Z',
      verifiedTargets: [makeVerifiedDraftTarget()],
    });
    expect(synced.phase).toBe('online_verified');
    expect(synced.requiresServerRehydrate).toBe(false);
    expect(synced.targetSnapshotVerified).toBe(true);
    expect(synced.lastServerVersion).toBe(5);
    expect(synced.lastControlEpoch).toBe(6);

    const unlocked = evaluateOfflineGuard(synced, 'approve', {
      targetId: 'drf_alpha_visible_001',
      targetKind: 'deliverable_draft',
      projectId: 'proj_synth_pilot_a',
      expectedVersion: 5,
      expectedRenderedSha256: SAMPLE_SHA256,
      expectedPolicyEpoch: 2,
      expectedControlEpoch: 6,
      requiredAction: 'approve_internal_only',
    });
    expect(unlocked.allowed).toBe(true);
    expect(unlocked.disabled).toBe(false);
  });

  it('re-fetches authoritative session, target draft hash, permissions & controlEpoch on background -> foreground resume', async () => {
    const cache = new ScopedCacheStore();
    cache.set(
      { tenantId: 'tenant_synth_001', opportunityId: 'opp_alpha_001' },
      'summary',
      { version: 3 },
    );
    const guard = createInitialOfflineGuardState(3, 4, 'authoritative', [
      makeVerifiedDraftTarget({ version: 3, controlEpoch: 4 }),
    ]);

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/v1/session')) {
        return new Response(
          JSON.stringify({
            ok: true,
            meta: { workRev: 7, policyEpoch: 3, controlEpoch: 9 },
            data: {
              actor: {
                actorId: 'reviewer_b',
                tenantId: 'tenant_synth_001',
                allowedProjectIds: ['proj_synth_pilot_a'],
              },
              session: { policyEpoch: 3, controlEpoch: 9 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/deliverables/drf_alpha_visible_001')) {
        return new Response(
          JSON.stringify({
            ok: true,
            meta: {
              workRev: 7,
              policyEpoch: 3,
              controlEpoch: 9,
              allowedActions: ['return_for_revision', 'approve_internal_only'],
            },
            data: {
              deliverable: {
                record: {
                  draftId: 'drf_alpha_visible_001',
                  projectId: 'proj_synth_pilot_a',
                  opportunityId: 'opp_alpha_001',
                  version: 7,
                  status: 'draft_pending_review',
                  renderedSha256: SAMPLE_SHA256,
                  policyEpoch: 3,
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/deliverables')) {
        return new Response(
          JSON.stringify({
            ok: true,
            meta: { policyEpoch: 3, controlEpoch: 9 },
            data: { deliverables: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/inbox')) {
        return new Response(
          JSON.stringify({
            ok: true,
            meta: { policyEpoch: 3, controlEpoch: 9 },
            data: { items: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    }) as unknown as typeof fetch;

    const resumed = await handleForegroundResume({
      prevAppState: 'background',
      nextAppState: 'active',
      guardState: guard,
      cacheStore: cache,
      baseUrl: DEFAULT_BACKEND_URL,
      sessionToken: 'sess_resume_001.hmac_sig',
      targetDraftIds: ['drf_alpha_visible_001'],
      fetchImpl: fetchMock,
    });

    expect(resumed.action).toBe('refreshed');
    expect(resumed.nextGuardState.lastServerVersion).toBe(7);
    expect(resumed.nextGuardState.lastControlEpoch).toBe(9);
    expect(resumed.nextGuardState.targetSnapshotVerified).toBe(true);
    expect(cache.size).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('immediately clears tenant/opportunity cache on revocation during background resume or 401 response', async () => {
    const cache = new ScopedCacheStore();
    const onRevoke = vi.fn();
    cache.subscribeRevocation(onRevoke);

    cache.set(
      { tenantId: 'tenant_synth_001', opportunityId: 'opp_alpha_001' },
      'summary',
      { secret: 'synth_canary' },
    );
    cache.set(
      { tenantId: 'tenant_synth_001', opportunityId: 'opp_beta_002' },
      'summary',
      { secret: 'synth_beta' },
    );
    expect(cache.size).toBe(2);

    const fetch401 = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          status: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: 'Session revoked',
          requestId: 'req_revoke_001',
          operationId: null,
          clearClientCache: true,
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const resumed = await handleForegroundResume({
      prevAppState: 'background',
      nextAppState: 'active',
      guardState: createInitialOfflineGuardState(3, 4, 'authoritative', [
        makeVerifiedDraftTarget({ version: 3, controlEpoch: 4 }),
      ]),
      cacheStore: cache,
      baseUrl: DEFAULT_BACKEND_URL,
      sessionToken: 'sess_revoked_001.hmac_sig',
      targetDraftIds: ['drf_alpha_visible_001'],
      fetchImpl: fetch401,
    });

    expect(resumed.action).toBe('revoked_cleared');
    expect(cache.size).toBe(0);
    expect(cache.generation).toBeGreaterThanOrEqual(1);
    expect(onRevoke).toHaveBeenCalled();
  });

  it('enforces If-Match, Idempotency-Key, X-Operation-Id, uniform 404, and offline pre-flight block in mobile API client', async () => {
    const cache = new ScopedCacheStore();
    const verifiedOnlineState = createInitialOfflineGuardState(
      3,
      4,
      'authoritative',
      [makeVerifiedDraftTarget({ version: 3, controlEpoch: 4 })],
    );
    const offlineState = applyConnectivityChange(verifiedOnlineState, {
      simulatedOffline: true,
    });

    const neverCalledFetch = vi.fn() as unknown as typeof fetch;
    const blocked = await opcorbitMobileFetch(
      '/api/v1/deliverables/drf_alpha_visible_001/approve',
      z.object({ ok: z.literal(true) }),
      {
        method: 'POST',
        ifMatchVersion: 3,
        operationId: 'op_test_001',
        guardedAction: 'approve',
        offlineGuardState: offlineState,
        cacheStore: cache,
        fetchImpl: neverCalledFetch,
      },
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('OFFLINE_APPROVAL_BLOCKED');
      expect(blocked.error.message).toBe(OFFLINE_APPROVAL_BANNER_TEXT);
    }
    expect(neverCalledFetch).not.toHaveBeenCalled();

    // Verify headers & uniform 404 normalization on online request
    let capturedHeaders: Record<string, string> = {};
    const fetch404 = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({ detail: 'secret hidden reason should not leak' }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const notFound = await opcorbitMobileFetch(
      '/api/v1/opportunities/opp_hidden_999',
      z.object({ id: z.string() }),
      {
        method: 'POST',
        ifMatchVersion: 3,
        idempotencyKey: 'idem_mobile_001',
        operationId: 'op_mobile_001',
        guardedAction: 'submit',
        offlineGuardState: verifiedOnlineState,
        cacheStore: cache,
        fetchImpl: fetch404,
      },
    );

    expect(capturedHeaders['If-Match']).toBe('"v3"');
    expect(capturedHeaders['Idempotency-Key']).toBe('idem_mobile_001');
    expect(capturedHeaders['X-Operation-Id']).toBe('op_mobile_001');
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.status).toBe(404);
      expect(notFound.error.code).toBe('RESOURCE_NOT_FOUND');
      expect(notFound.error.message).toBe('Resource not found');
    }
  });

  it('degrades gracefully without throwing when system permissions are denied or throw', async () => {
    const deniedNotif = await requestOptionalPermissionSafely(
      'notifications',
      async () => 'denied',
    );
    expect(deniedNotif.status).toBe('denied');
    expect(deniedNotif.coreWorkflowBlocked).toBe(false);
    expect(deniedNotif.fallbackMessage).toContain('主业务流程不受阻断');

    const throwingAdapter = await requestOptionalPermissionSafely(
      'file_save',
      async () => {
        throw new Error('OS permission dialog unavailable');
      },
    );
    expect(throwingAdapter.status).toBe('denied');
    expect(throwingAdapter.coreWorkflowBlocked).toBe(false);
    expect(throwingAdapter.fallbackMessage).toContain('不生成虚假已保存回执');
  });

  it('preserves exact verbatim BYOS self-use banner copy and validates backend URLs', () => {
    expect(INTERNAL_SELF_USE_NOTICE).toBe(
      '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）',
    );
    expect(normalizeBaseUrl('http://198.51.100.10:3000/')).toBe(
      'http://198.51.100.10:3000',
    );
    expect(normalizeBaseUrl('http://127.0.0.1:3000/')).toBe(
      'http://127.0.0.1:3000',
    );
    expect(() => normalizeBaseUrl('javascript:alert(1)')).toThrow();
  });
});
