import { describe, expect, it, vi } from 'vitest';
import {
  ApnsPushTransport,
  COMMUTE_TABS,
  CommuteRemoteStore,
  ERR_DEEP_LINK_INVALID,
  ERR_DEEP_LINK_REVOKED,
  ERR_PUSH_TOKEN_STALE_CONTROL_EPOCH,
  ExpoPushTransport,
  F07_OFFLINE_APPROVAL_REJECTED_TEXT,
  InMemoryPushTransport,
  MIN_BODY_FONT_PT,
  MIN_TOUCH_TARGET_PT,
  MobilePushDispatcher,
  PushDispatcherError,
  buildNeedsYouDeepLink,
  buildRunDeepLink,
  buildSessionDeepLink,
  parseCommuteDeepLink,
  redactLockScreenText,
  validateCommuteAccessibilityMetrics,
  type BackendRehydrateResponse,
  type BackendSubmitDecisionResponse,
  type CommuteBackendAdapter,
  type NeedsYouCard,
} from '../src/mobile/index';

function makeSampleCard(overrides?: Partial<NeedsYouCard>): NeedsYouCard {
  return {
    cardId: 'card_release_001',
    title: '03→04 方案外发审批',
    summary: '合成测试商机放行确认',
    actionKind: 'approve',
    status: 'pending',
    version: 3,
    opportunityId: 'opp_synth_001',
    sessionId: 'sess_commute_001',
    updatedAt: '2026-12-28T13:00:00.000Z',
    ...overrides,
  };
}

describe('R2-04 MobilePushDispatcher (deep links, Expo/APNs transports, privacy redaction, dedupe, C01 revoke)', () => {
  it('builds and parses all 3 commute deep-link routes strictly', () => {
    const nyUrl = buildNeedsYouDeepLink('card_release_001');
    const sessUrl = buildSessionDeepLink('sess_commute_001');
    const runUrl = buildRunDeepLink('disp_worker_001');

    expect(nyUrl).toBe('opcorbit://needs-you/card_release_001');
    expect(sessUrl).toBe('opcorbit://session/sess_commute_001');
    expect(runUrl).toBe('opcorbit://run/disp_worker_001');

    expect(parseCommuteDeepLink(nyUrl)).toMatchObject({
      ok: true,
      route: 'needs_you',
      tab: 'needs_you',
      cardId: 'card_release_001',
    });
    expect(parseCommuteDeepLink(sessUrl)).toMatchObject({
      ok: true,
      route: 'session',
      tab: 'chat',
      sessionId: 'sess_commute_001',
    });
    expect(parseCommuteDeepLink(runUrl)).toMatchObject({
      ok: true,
      route: 'run',
      tab: 'runs',
      dispatchId: 'disp_worker_001',
    });

    const invalid = parseCommuteDeepLink('https://example.com/needs-you/123');
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.code).toBe(ERR_DEEP_LINK_INVALID);
    }

    const traversal = parseCommuteDeepLink('opcorbit://needs-you/..%2Fsecret');
    expect(traversal.ok).toBe(false);
  });

  it('redacts sensitive lock-screen text by default and deduplicates duplicate push events', async () => {
    let nowMs = 1_798_460_000_000;
    const expoTransport = new InMemoryPushTransport('expo');
    const apnsTransport = new InMemoryPushTransport('apns');

    const dispatcher = new MobilePushDispatcher({
      transports: [expoTransport, apnsTransport],
      dedupeWindowMs: 60_000,
      now: () => nowMs,
    });

    dispatcher.registerDeviceToken({
      deviceId: 'ios_device_expo_1',
      actorId: 'actor_sme_owner',
      tenantId: 'tenant_synth_001',
      provider: 'expo',
      deviceToken: 'expo-synthetic-device-ref-001',
      controlEpoch: 4,
    });
    dispatcher.registerDeviceToken({
      deviceId: 'ios_device_apns_2',
      actorId: 'actor_sme_owner',
      tenantId: 'tenant_synth_001',
      provider: 'apns',
      deviceToken: 'apns-synthetic-device-ref-002',
      controlEpoch: 4,
    });

    const sensitiveLeak = 'CONFIDENTIAL_BID_PRICE_99999_CLIENT_ACME';
    const first = await dispatcher.dispatchEvent({
      type: 'needs_you_created',
      eventId: 'evt_ny_001',
      tenantId: 'tenant_synth_001',
      actorId: 'actor_sme_owner',
      cardId: 'card_release_001',
      controlEpoch: 4,
      badgeCount: 2,
      idempotencyKey: 'idem_ny_card_release_001',
      sensitiveSummary: sensitiveLeak,
      sensitivePrompt: 'PRIVATE_CONTRACT_CLAUSE_XYZ',
    });

    expect(first.deepLink).toBe('opcorbit://needs-you/card_release_001');
    expect(first.delivered).toHaveLength(2);
    expect(first.deduplicatedDeviceIds).toEqual([]);

    // Lock-screen privacy redaction: ZERO sensitive substrings anywhere in title, body, or data!
    for (const payload of [...expoTransport.deliveries, ...apnsTransport.deliveries]) {
      expect(payload.privacyRedacted).toBe(true);
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(sensitiveLeak);
      expect(serialized).not.toContain('PRIVATE_CONTRACT_CLAUSE_XYZ');
      expect(payload.deepLink).toBe('opcorbit://needs-you/card_release_001');
    }

    // Re-dispatching identical event within dedupeWindowMs MUST be suppressed
    const duplicate = await dispatcher.dispatchEvent({
      type: 'needs_you_created',
      eventId: 'evt_ny_001_retry',
      tenantId: 'tenant_synth_001',
      actorId: 'actor_sme_owner',
      cardId: 'card_release_001',
      controlEpoch: 4,
      idempotencyKey: 'idem_ny_card_release_001',
      sensitiveSummary: sensitiveLeak,
    });
    expect(duplicate.delivered).toHaveLength(0);
    expect(duplicate.deduplicatedDeviceIds.sort()).toEqual([
      'ios_device_apns_2',
      'ios_device_expo_1',
    ]);

    // worker_done -> run or session deep link; worker_failed -> run deep link with redacted error
    const doneSession = await dispatcher.dispatchEvent({
      type: 'worker_done',
      eventId: 'evt_done_sess',
      tenantId: 'tenant_synth_001',
      actorId: 'actor_sme_owner',
      dispatchId: 'disp_001',
      sessionId: 'sess_commute_001',
      routeTarget: 'session',
      controlEpoch: 4,
    });
    expect(doneSession.deepLink).toBe('opcorbit://session/sess_commute_001');
    expect(doneSession.delivered).toHaveLength(2);

    const failedRun = await dispatcher.dispatchEvent({
      type: 'worker_failed',
      eventId: 'evt_fail_run',
      tenantId: 'tenant_synth_001',
      actorId: 'actor_sme_owner',
      dispatchId: 'disp_002',
      controlEpoch: 4,
      errorDetail: 'SECRET_STACK_TRACE_INTERNAL_SQL',
    });
    expect(failedRun.deepLink).toBe('opcorbit://run/disp_002');
    expect(failedRun.delivered).toHaveLength(2);
    expect(JSON.stringify(expoTransport.deliveries.at(-1))).not.toContain(
      'SECRET_STACK_TRACE_INTERNAL_SQL',
    );

    // After dedupeWindowMs expires, same key may be sent again
    nowMs += 65_000;
    const afterWindow = await dispatcher.dispatchEvent({
      type: 'needs_you_created',
      eventId: 'evt_ny_001_later',
      tenantId: 'tenant_synth_001',
      actorId: 'actor_sme_owner',
      cardId: 'card_release_001',
      controlEpoch: 4,
      idempotencyKey: 'idem_ny_card_release_001',
    });
    expect(afterWindow.delivered).toHaveLength(2);

    // Sanity check text redaction helper
    const sanitized = redactLockScreenText(
      'Contact demo@example.com phone 13800138000 price ¥58000',
    );
    expect(sanitized).not.toContain('demo@example.com');
    expect(sanitized).not.toContain('13800138000');
    expect(sanitized).not.toContain('58000');
  });

  it('wires pluggable ExpoPushTransport and ApnsPushTransport cleanly with injectable senders', async () => {
    const expoBodies: unknown[] = [];
    const expoTransport = new ExpoPushTransport({
      endpointUrl: 'http://127.0.0.1:9999/mock-expo',
      fetchImpl: (async (_url, init) => {
        expoBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(
          JSON.stringify({ data: { status: 'ok', id: 'expo_ticket_001' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const apnsRequests: unknown[] = [];
    const apnsTransport = new ApnsPushTransport({
      topic: 'com.opcorbit.mobile',
      sender: async (req) => {
        apnsRequests.push(req);
        return { statusCode: 200, apnsId: 'apns_msg_001' };
      },
    });

    const dispatcher = new MobilePushDispatcher({
      transports: [expoTransport, apnsTransport],
    });

    dispatcher.registerDeviceToken({
      deviceId: 'dev_expo',
      actorId: 'actor_1',
      tenantId: 'tenant_1',
      provider: 'expo',
      deviceToken: 'expo-synthetic-device-ref-101',
      controlEpoch: 1,
    });
    dispatcher.registerDeviceToken({
      deviceId: 'dev_apns',
      actorId: 'actor_1',
      tenantId: 'tenant_1',
      provider: 'apns',
      deviceToken: 'apns-synthetic-device-ref-102',
      controlEpoch: 1,
    });

    const report = await dispatcher.dispatchEvent({
      type: 'worker_done',
      eventId: 'evt_wire_001',
      tenantId: 'tenant_1',
      actorId: 'actor_1',
      dispatchId: 'disp_wire_001',
      controlEpoch: 1,
    });

    expect(report.delivered).toHaveLength(2);
    expect(expoBodies).toHaveLength(1);
    expect(apnsRequests).toHaveLength(1);
  });

  it('immediately revokes push tokens on C01 revocation and blocks stale-epoch re-registration', async () => {
    const expoTransport = new InMemoryPushTransport('expo');
    const dispatcher = new MobilePushDispatcher({
      transports: [expoTransport],
    });

    dispatcher.registerDeviceToken({
      deviceId: 'iphone_commute_01',
      actorId: 'actor_1',
      tenantId: 'tenant_1',
      provider: 'expo',
      deviceToken: 'expo-synthetic-device-ref-rev01',
      controlEpoch: 4,
    });
    dispatcher.registerDeviceToken({
      deviceId: 'ipad_other_02',
      actorId: 'actor_1',
      tenantId: 'tenant_1',
      provider: 'expo',
      deviceToken: 'expo-synthetic-device-ref-rev02',
      controlEpoch: 4,
    });

    // Single-device C01 revocation purges ONLY iphone_commute_01, keeping ipad_other_02 unaffected
    const deviceRevoke = dispatcher.revokeDeviceTokensByControlEpoch({
      deviceId: 'iphone_commute_01',
      newControlEpoch: 5,
      reason: 'device_unbound_c01',
    });
    expect(deviceRevoke.revokedCount).toBe(1);
    expect(deviceRevoke.revokedDeviceIds).toEqual(['iphone_commute_01']);

    // Stale-epoch re-registration for revoked device MUST fail
    expect(() =>
      dispatcher.registerDeviceToken({
        deviceId: 'iphone_commute_01',
        actorId: 'actor_1',
        tenantId: 'tenant_1',
        provider: 'expo',
        deviceToken: 'expo-synthetic-device-ref-rev01',
        controlEpoch: 4,
      }),
    ).toThrow(PushDispatcherError);

    try {
      dispatcher.registerDeviceToken({
        deviceId: 'iphone_commute_01',
        actorId: 'actor_1',
        tenantId: 'tenant_1',
        provider: 'expo',
        deviceToken: 'expo-synthetic-device-ref-rev01',
        controlEpoch: 4,
      });
    } catch (err) {
      expect((err as PushDispatcherError).code).toBe(
        ERR_PUSH_TOKEN_STALE_CONTROL_EPOCH,
      );
    }

    // Actor-wide C01 revocation purges all remaining tokens for actor_1
    const actorRevoke = dispatcher.revokeDeviceTokensByControlEpoch({
      actorId: 'actor_1',
      newControlEpoch: 6,
      reason: 'actor_session_revoked_c01',
    });
    expect(actorRevoke.revokedCount).toBe(1);
    expect(dispatcher.listActiveTokens({ actorId: 'actor_1' })).toEqual([]);

    // Post-revocation push dispatch delivers 0 notifications (zero lock-screen leakage!)
    const report = await dispatcher.dispatchEvent({
      type: 'needs_you_created',
      eventId: 'evt_after_revoke',
      tenantId: 'tenant_1',
      actorId: 'actor_1',
      cardId: 'card_after_revoke',
      controlEpoch: 6,
    });
    expect(report.delivered).toHaveLength(0);
    expect(expoTransport.deliveries).toHaveLength(0);
  });

  it('enforces anti-spam rate limiting and auto-purges provider-invalidated tokens', async () => {
    let nowMs = 1_798_460_100_000;
    const expoTransport = new InMemoryPushTransport('expo');
    const dispatcher = new MobilePushDispatcher({
      transports: [expoTransport],
      minIntervalPerCategoryMs: 10_000,
      now: () => nowMs,
    });

    dispatcher.registerDeviceToken({
      deviceId: 'iphone_rate_01',
      actorId: 'actor_rate',
      tenantId: 'tenant_1',
      provider: 'expo',
      deviceToken: 'expo-synthetic-device-ref-rate01',
      controlEpoch: 1,
    });

    const first = await dispatcher.dispatchEvent({
      type: 'worker_done',
      eventId: 'evt_burst_1',
      tenantId: 'tenant_1',
      actorId: 'actor_rate',
      dispatchId: 'disp_burst_1',
      controlEpoch: 1,
    });
    expect(first.delivered).toHaveLength(1);

    // Distinct event in same category 2s later -> rate-limited to prevent notification spam
    nowMs += 2_000;
    const second = await dispatcher.dispatchEvent({
      type: 'worker_done',
      eventId: 'evt_burst_2',
      tenantId: 'tenant_1',
      actorId: 'actor_rate',
      dispatchId: 'disp_burst_2',
      controlEpoch: 1,
    });
    expect(second.delivered).toHaveLength(0);
    expect(second.rateLimitedDeviceIds).toEqual(['iphone_rate_01']);

    // After interval passes, provider returns DeviceNotRegistered -> token auto-removed
    nowMs += 10_000;
    expoTransport.setSimulatedFailure('DeviceNotRegistered', {
      invalidateToken: true,
    });
    const third = await dispatcher.dispatchEvent({
      type: 'worker_done',
      eventId: 'evt_burst_3',
      tenantId: 'tenant_1',
      actorId: 'actor_rate',
      dispatchId: 'disp_burst_3',
      controlEpoch: 1,
    });
    expect(third.failed).toHaveLength(1);
    expect(dispatcher.listActiveTokens({ deviceId: 'iphone_rate_01' })).toEqual(
      [],
    );
  });
});

describe('R2-04 CommuteRemoteStore (3-Tab ViewModel, F07 hard lock, persistent receipt gate, C01 clear-screen)', () => {
  it('enforces 3 solid tabs and mandatory accessibility constants (44pt / 16pt)', () => {
    expect(MIN_TOUCH_TARGET_PT).toBe(44);
    expect(MIN_BODY_FONT_PT).toBe(16);
    expect(COMMUTE_TABS.map((t) => t.id)).toEqual(['needs_you', 'chat', 'runs']);
    expect(COMMUTE_TABS.map((t) => t.label)).toEqual([
      '待拍板',
      '主力对话',
      '跑着的任务',
    ]);

    expect(
      validateCommuteAccessibilityMetrics({ touchTargetPt: 44, bodyFontPt: 16 })
        .valid,
    ).toBe(true);
    const badMetrics = validateCommuteAccessibilityMetrics({
      touchTargetPt: 36,
      bodyFontPt: 14,
    });
    expect(badMetrics.valid).toBe(false);
    expect(badMetrics.violations).toHaveLength(2);
  });

  it('100% blocks approvals when offline or before post-reconnect target re-read, and rejects missing persisted server receipts', async () => {
    const sampleCard = makeSampleCard();
    let rehydrateResult: BackendRehydrateResponse = {
      ok: true,
      httpStatus: 200,
      serverVersion: 3,
      controlEpoch: 4,
      syncedAt: '2026-12-28T13:01:00.000Z',
      cards: [sampleCard],
      runs: [
        {
          dispatchId: 'disp_run_01',
          nodeId: 'mac-node-a',
          title: '证据核验 Worker',
          status: 'running',
          controlEpoch: 4,
          startedAt: '2026-12-28T13:00:00.000Z',
          updatedAt: '2026-12-28T13:01:00.000Z',
        },
      ],
    };

    const submitSpy = vi.fn<CommuteBackendAdapter['submitNeedsYouDecision']>();
    const backend: CommuteBackendAdapter = {
      fetchAuthoritativeState: async () => rehydrateResult,
      submitNeedsYouDecision: submitSpy,
    };

    const store = new CommuteRemoteStore({ backend });
    store.authenticateSession({
      actorId: 'actor_sme_owner',
      tenantId: 'tenant_synth_001',
      deviceId: 'iphone_commute_01',
      sessionToken: 'signed-session-bearer-synth-001',
      controlEpoch: 4,
    });
    store.seedLocalPreviewData({ cards: [sampleCard] });

    // 1. Cold start is fail-closed (stale_offline) -> approval blocked BEFORE backend call!
    const coldAttempt = await store.submitNeedsYouDecision({
      cardId: sampleCard.cardId,
      decision: 'approve',
    });
    expect(coldAttempt.ok).toBe(false);
    expect(coldAttempt.approved).toBe(false);
    expect(coldAttempt.blockedByF07).toBe(true);
    expect(coldAttempt.localReceiptGenerated).toBe(false);
    expect(submitSpy).not.toHaveBeenCalled();

    // 2. Authoritative rehydrate unlocks target
    const rehydrated = await store.rehydrateFromServer([sampleCard.cardId]);
    expect(rehydrated.ok).toBe(true);
    expect(store.getSnapshot().needsYouBadgeCount).toBe(1);
    expect(store.getSnapshot().runningCount).toBe(1);

    // 3. Go offline -> 100% hard-blocked!
    store.setConnectivity({ isConnected: false, isInternetReachable: false });
    const offlineAttempt = await store.submitNeedsYouDecision({
      cardId: sampleCard.cardId,
      decision: 'approve',
    });
    expect(offlineAttempt.ok).toBe(false);
    expect(offlineAttempt.approved).toBe(false);
    expect(offlineAttempt.blockedByF07).toBe(true);
    expect(offlineAttempt.gateDecision?.reasonCode).toBe('OFFLINE_HARD_BLOCKED');
    expect(submitSpy).not.toHaveBeenCalled();

    // 4. Reconnect WITHOUT server target re-read -> STILL 100% hard-blocked!
    store.setConnectivity({ isConnected: true, isInternetReachable: true });
    const preRereadAttempt = await store.submitNeedsYouDecision({
      cardId: sampleCard.cardId,
      decision: 'approve',
    });
    expect(preRereadAttempt.ok).toBe(false);
    expect(preRereadAttempt.approved).toBe(false);
    expect(preRereadAttempt.blockedByF07).toBe(true);
    expect(preRereadAttempt.gateDecision?.reasonCode).toBe(
      'RECONNECT_REHYDRATE_REQUIRED',
    );
    expect(submitSpy).not.toHaveBeenCalled();

    // 5. Complete post-reconnect re-read, then simulate server returning HTTP 200 WITHOUT persisted receipt!
    await store.rehydrateFromServer([sampleCard.cardId]);

    submitSpy.mockResolvedValueOnce({
      ok: true,
      httpStatus: 200,
      receipt: {
        persisted: false,
        receiptId: '',
        cardId: sampleCard.cardId,
      },
    } satisfies BackendSubmitDecisionResponse);

    const noReceiptAttempt = await store.submitNeedsYouDecision({
      cardId: sampleCard.cardId,
      decision: 'approve',
    });
    expect(noReceiptAttempt.ok).toBe(false);
    expect(noReceiptAttempt.approved).toBe(false);
    expect(noReceiptAttempt.localReceiptGenerated).toBe(false);
    expect(noReceiptAttempt.message).toContain(F07_OFFLINE_APPROVAL_REJECTED_TEXT);
    expect(store.getSnapshot().needsYouCards[0]?.status).toBe('pending');
    expect(store.getSnapshot().needsYouBadgeCount).toBe(1);

    // Also reject HTTP 202 (non-authoritative async accepted, not persisted 200/201)
    await store.rehydrateFromServer([sampleCard.cardId]);
    submitSpy.mockImplementationOnce(async (req) => ({
      ok: true,
      httpStatus: 202,
      receipt: {
        persisted: true,
        receiptId: 'rcpt_async_202',
        cardId: req.cardId,
        operationId: req.operationId,
        decision: req.decision,
        serverVersion: 4,
        controlEpoch: 4,
        persistedAt: '2026-12-28T13:02:00.000Z',
      },
    }));
    const async202Attempt = await store.submitNeedsYouDecision({
      cardId: sampleCard.cardId,
      decision: 'approve',
    });
    expect(async202Attempt.ok).toBe(false);
    expect(async202Attempt.approved).toBe(false);
    expect(store.getSnapshot().needsYouCards[0]?.status).toBe('pending');

    // Also reject missing receipt (receipt: null) and mismatched operationId!
    await store.rehydrateFromServer([sampleCard.cardId]);
    submitSpy.mockResolvedValueOnce({
      ok: true,
      httpStatus: 200,
      receipt: null,
    });
    const nullReceiptAttempt = await store.submitNeedsYouDecision({
      cardId: sampleCard.cardId,
      decision: 'approve',
    });
    expect(nullReceiptAttempt.ok).toBe(false);
    expect(nullReceiptAttempt.approved).toBe(false);
    expect(store.getSnapshot().needsYouCards[0]?.status).toBe('pending');

    // Verify per-target re-read lock: card_unreread locally seeded without server re-read MUST be blocked!
    await store.rehydrateFromServer([sampleCard.cardId]);
    const unrereadCard = makeSampleCard({
      cardId: 'card_unreread_002',
      version: 9,
    });
    store.seedLocalPreviewData({ cards: [sampleCard, unrereadCard] });
    const unrereadAttempt = await store.submitNeedsYouDecision({
      cardId: unrereadCard.cardId,
      decision: 'approve',
    });
    expect(unrereadAttempt.ok).toBe(false);
    expect(unrereadAttempt.approved).toBe(false);
    expect(unrereadAttempt.blockedByF07).toBe(true);
    expect(unrereadAttempt.gateDecision?.reasonCode).toBe('TARGET_REREAD_REQUIRED');

    // 6. Now return authoritative HTTP 200 WITH persisted receipt -> transitions to approved!
    await store.rehydrateFromServer([sampleCard.cardId]);
    submitSpy.mockImplementationOnce(async (req) => ({
      ok: true,
      httpStatus: 200,
      receipt: {
        persisted: true,
        receiptId: 'rcpt_persisted_001',
        cardId: req.cardId,
        operationId: req.operationId,
        decision: req.decision,
        serverVersion: 4,
        controlEpoch: 4,
        persistedAt: '2026-12-28T13:03:00.000Z',
      },
    }));

    const validApproval = await store.submitNeedsYouDecision({
      cardId: sampleCard.cardId,
      decision: 'approve',
    });
    expect(validApproval.ok).toBe(true);
    expect(validApproval.approved).toBe(true);
    expect(validApproval.serverReceipt?.receiptId).toBe('rcpt_persisted_001');
    expect(store.getSnapshot().needsYouCards[0]?.status).toBe('approved');
    expect(store.getSnapshot().needsYouBadgeCount).toBe(0);
  });

  it('performs C01 atomic clear-screen (zeroes badges/drafts/chats/runs) AND unregisters push tokens simultaneously', async () => {
    const expoTransport = new InMemoryPushTransport('expo');
    const pushDispatcher = new MobilePushDispatcher({
      transports: [expoTransport],
    });

    const card = makeSampleCard();
    const backend: CommuteBackendAdapter = {
      fetchAuthoritativeState: async () => ({
        ok: true,
        httpStatus: 200,
        serverVersion: 3,
        controlEpoch: 4,
        syncedAt: '2026-12-28T13:05:00.000Z',
        cards: [card],
        runs: [
          {
            dispatchId: 'disp_active_1',
            nodeId: 'mac-node-a',
            title: '后台校验任务',
            status: 'running',
            controlEpoch: 4,
            startedAt: '2026-12-28T13:00:00.000Z',
            updatedAt: '2026-12-28T13:05:00.000Z',
          },
        ],
        messages: [
          {
            messageId: 'msg_1',
            sessionId: 'sess_commute_001',
            role: 'assistant',
            content: '已准备待拍板摘要',
            createdAt: '2026-12-28T13:04:00.000Z',
          },
        ],
      }),
      submitNeedsYouDecision: async () => ({
        ok: false,
        httpStatus: 401,
        revoked: true,
        clearClientCache: true,
        errorCode: 'CONTROL_EPOCH_STALE',
        message: 'Session revoked by C01 control plane',
      }),
    };

    const store = new CommuteRemoteStore({
      backend,
      pushDispatcher,
    });

    let listenerCalls = 0;
    const unsubscribe = store.subscribe(() => {
      listenerCalls += 1;
    });

    store.authenticateSession({
      actorId: 'actor_sme_owner',
      tenantId: 'tenant_synth_001',
      deviceId: 'iphone_commute_01',
      sessionToken: 'signed-session-bearer-synth-002',
      controlEpoch: 4,
      pushRegistration: {
        provider: 'expo',
        deviceToken: 'expo-synthetic-device-ref-c01',
      },
    });
    await store.rehydrateFromServer([card.cardId]);
    store.setChatDraft('未发送的通勤草稿内容');

    // Deep link opens cleanly while authenticated
    const navOk = store.openDeepLink('opcorbit://needs-you/card_release_001');
    expect(navOk.ok).toBe(true);
    expect(store.getSnapshot().selectedCardId).toBe('card_release_001');
    expect(store.getSnapshot().needsYouBadgeCount).toBe(1);
    expect(store.getSnapshot().chatDraft).toBe('未发送的通勤草稿内容');
    expect(store.getSnapshot().chatMessages).toHaveLength(1);
    expect(store.getSnapshot().activeRuns).toHaveLength(1);
    expect(
      pushDispatcher.listActiveTokens({ deviceId: 'iphone_commute_01' }),
    ).toHaveLength(1);

    // Backend returns 401 CONTROL_EPOCH_STALE during submit -> triggers C01 atomic clear-screen + push token purge!
    const submitRes = await store.submitNeedsYouDecision({
      cardId: card.cardId,
      decision: 'approve',
    });
    expect(submitRes.ok).toBe(false);
    expect(submitRes.approved).toBe(false);
    expect(submitRes.revoked).toBe(true);

    const snap = store.getSnapshot();
    expect(snap.revoked).toBe(true);
    expect(snap.authStatus).toBe('UNAUTHENTICATED');
    expect(snap.needsYouBadgeCount).toBe(0);
    expect(snap.needsYouCards).toEqual([]);
    expect(snap.chatDraft).toBe('');
    expect(snap.chatMessages).toEqual([]);
    expect(snap.activeRuns).toEqual([]);
    expect(snap.runningCount).toBe(0);
    expect(snap.selectedCardId).toBeNull();
    expect(snap.offlineGuard.versionSyncState).toBe('stale_offline');
    expect(snap.lastPushRevocation?.revokedCount).toBe(1);
    expect(listenerCalls).toBeGreaterThan(0);

    // Push token MUST be gone immediately and subsequent push events deliver 0 notifications
    expect(
      pushDispatcher.listActiveTokens({ deviceId: 'iphone_commute_01' }),
    ).toEqual([]);
    const postRevokePush = await pushDispatcher.dispatchEvent({
      type: 'needs_you_created',
      eventId: 'evt_post_c01',
      tenantId: 'tenant_synth_001',
      actorId: 'actor_sme_owner',
      cardId: 'card_new_after_c01',
      controlEpoch: 5,
    });
    expect(postRevokePush.delivered).toHaveLength(0);
    expect(expoTransport.deliveries).toHaveLength(0);

    // Deep link MUST be rejected after C01 revocation
    const navBlocked = store.openDeepLink('opcorbit://needs-you/card_release_001');
    expect(navBlocked.ok).toBe(false);
    if (!navBlocked.ok) {
      expect(navBlocked.code).toBe(ERR_DEEP_LINK_REVOKED);
    }

    unsubscribe();
  });

  it('[P0-4] silently discards late in-flight rehydrateFromServer and submitNeedsYouDecision HTTP 200 responses after C01 revokeAndClearScreen', async () => {
    let resolveRehydrate!: (res: BackendRehydrateResponse) => void;
    const deferredRehydrate = new Promise<BackendRehydrateResponse>((resolve) => {
      resolveRehydrate = resolve;
    });

    const backend: CommuteBackendAdapter = {
      fetchAuthoritativeState: () => deferredRehydrate,
      submitNeedsYouDecision: async () => ({
        ok: false,
        httpStatus: 503,
        message: 'unused',
      }),
    };

    const pushDispatcher = new MobilePushDispatcher({
      transports: [new InMemoryPushTransport('expo')],
    });

    const store = new CommuteRemoteStore({
      backend,
      pushDispatcher,
    });

    store.authenticateSession({
      actorId: 'actor_sme_owner',
      tenantId: 'tenant_synth_001',
      deviceId: 'iphone_p04_01',
      sessionToken: 'signed-session-bearer-p04-001',
      controlEpoch: 4,
      pushRegistration: {
        provider: 'expo',
        deviceToken: 'expo-synthetic-device-ref-p04',
      },
    });

    // Start in-flight rehydrateFromServer (suspended waiting on backend HTTP 200)
    const pendingRehydrate = store.rehydrateFromServer(['card_sensitive_p04']);

    // While in flight, C01 revocation clears the screen & increments revocationGeneration
    const genBefore = store.getSnapshot().revocationGeneration;
    store.revokeAndClearScreen('c01_mid_flight_revoke', 5);
    expect(store.getSnapshot().revocationGeneration).toBe(genBefore + 1);
    expect(store.getSnapshot().revoked).toBe(true);
    expect(store.getSnapshot().needsYouCards).toHaveLength(0);
    expect(store.getSnapshot().unreadCount).toBe(0);

    // Release the late HTTP 200 response containing sensitive cards, chats, and runs
    resolveRehydrate({
      ok: true,
      httpStatus: 200,
      serverVersion: 10,
      controlEpoch: 4,
      syncedAt: '2026-12-28T13:20:00.000Z',
      cards: [
        makeSampleCard({
          cardId: 'card_sensitive_p04',
          title: '机密合同审批（绝不可回显）',
          summary: '迟到响应必须静默丢弃',
        }),
      ],
      runs: [
        {
          dispatchId: 'disp_late_p04',
          nodeId: 'mac-node-a',
          title: '迟到运行记录',
          status: 'running',
          controlEpoch: 4,
          startedAt: '2026-12-28T13:19:00.000Z',
          updatedAt: '2026-12-28T13:20:00.000Z',
        },
      ],
      messages: [
        {
          messageId: 'msg_late_p04',
          sessionId: 'sess_p04',
          role: 'assistant',
          content: '迟到对话内容',
          createdAt: '2026-12-28T13:20:00.000Z',
        },
      ],
    });

    const lateOutcome = await pendingRehydrate;
    expect(lateOutcome.ok).toBe(false);
    expect(lateOutcome.revoked).toBe(true);

    // Strictly assert screen stays 100% cleared (ZERO resurrected cards/chats/runs/badges!)
    const snap = store.getSnapshot();
    expect(snap.revoked).toBe(true);
    expect(snap.needsYouCards.length).toBe(0);
    expect(snap.unreadCount).toBe(0);
    expect(snap.needsYouBadgeCount).toBe(0);
    expect(snap.chatMessages.length).toBe(0);
    expect(snap.activeRuns.length).toBe(0);
    expect(snap.chatDraft).toBe('');
    expect(snap.authStatus).toBe('UNAUTHENTICATED');
  });

  it('[P0-4] prevents late in-flight submitNeedsYouDecision and cross-session rehydrate responses from mutating state after revocation/re-login', async () => {
    const cardA = makeSampleCard({ cardId: 'card_user_a', version: 2 });
    let resolveSubmit!: (res: BackendSubmitDecisionResponse) => void;
    const deferredSubmit = new Promise<BackendSubmitDecisionResponse>((resolve) => {
      resolveSubmit = resolve;
    });

    let rehydrateCalls = 0;
    let resolveUserALateRehydrate!: (res: BackendRehydrateResponse) => void;
    const deferredUserARehydrate = new Promise<BackendRehydrateResponse>((resolve) => {
      resolveUserALateRehydrate = resolve;
    });

    const backend: CommuteBackendAdapter = {
      fetchAuthoritativeState: async () => {
        rehydrateCalls += 1;
        if (rehydrateCalls === 1) {
          return {
            ok: true,
            httpStatus: 200,
            serverVersion: 2,
            controlEpoch: 4,
            syncedAt: '2026-12-28T13:21:00.000Z',
            cards: [cardA],
          };
        }
        return deferredUserARehydrate;
      },
      submitNeedsYouDecision: () => deferredSubmit,
    };

    const store = new CommuteRemoteStore({ backend });
    store.authenticateSession({
      actorId: 'actor_user_a',
      tenantId: 'tenant_synth_001',
      deviceId: 'iphone_p04_02',
      sessionToken: 'signed-session-bearer-user-a',
      controlEpoch: 4,
    });
    await store.rehydrateFromServer([cardA.cardId]);

    // Kick off BOTH an in-flight decision submit AND a second in-flight rehydrate for User A
    const pendingSubmit = store.submitNeedsYouDecision({
      cardId: cardA.cardId,
      decision: 'approve',
    });
    const pendingUserARehydrate = store.rehydrateFromServer([cardA.cardId]);

    // Revoke User A, then re-authenticate as User B before User A's HTTP calls return
    store.revokeAndClearScreen('c01_switch_actor_revoke', 5);
    store.authenticateSession({
      actorId: 'actor_user_b',
      tenantId: 'tenant_synth_002',
      deviceId: 'iphone_p04_02',
      sessionToken: 'signed-session-bearer-user-b',
      controlEpoch: 6,
    });

    // Release User A's late HTTP 200 approval receipt and late HTTP 200 rehydrate response
    resolveSubmit({
      ok: true,
      httpStatus: 200,
      receipt: {
        persisted: true,
        receiptId: 'rcpt_stale_user_a',
        cardId: cardA.cardId,
        operationId: 'op_stale',
        decision: 'approve',
        serverVersion: 3,
        controlEpoch: 4,
        persistedAt: '2026-12-28T13:22:00.000Z',
      },
    });
    resolveUserALateRehydrate({
      ok: true,
      httpStatus: 200,
      serverVersion: 3,
      controlEpoch: 4,
      syncedAt: '2026-12-28T13:22:00.000Z',
      cards: [cardA],
    });

    const submitOutcome = await pendingSubmit;
    const rehydrateOutcome = await pendingUserARehydrate;

    expect(submitOutcome.ok).toBe(false);
    expect(submitOutcome.approved).toBe(false);
    expect(rehydrateOutcome.ok).toBe(false);

    // User B's state MUST NOT be polluted by User A's late responses!
    const snap = store.getSnapshot();
    expect(snap.actorId).toBe('actor_user_b');
    expect(snap.tenantId).toBe('tenant_synth_002');
    expect(snap.needsYouCards.length).toBe(0);
    expect(snap.unreadCount).toBe(0);
  });
});
