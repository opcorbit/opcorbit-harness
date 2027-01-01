import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApnsPushTransport,
  CommuteRemoteStore,
  ERR_PUSH_TOKEN_INVALID,
  ERR_PUSH_TOKEN_STALE_CONTROL_EPOCH,
  ExpoPushTransport,
  InMemoryPushTransport,
  MobilePushDispatcher,
  PushDispatcherError,
  buildApnsWireRequest,
  buildExpoPushWireMessage,
  type CommuteBackendAdapter,
  type DevicePushTokenRegistration,
  type NeedsYouCard,
  type PushDeliveryPayload,
  type PushTransport,
  type PushTransportReceipt,
  type PushTriggerEvent,
} from '../src/mobile/index';

const audience = { tenantId: 'tenant-1', actorId: 'actor-1' };
const registration = {
  ...audience, deviceId: 'phone-1', deviceToken: 'aaaa-0001', provider: 'expo', controlEpoch: 2,
} satisfies DevicePushTokenRegistration;
const eventBase = { ...audience, controlEpoch: 2, eventId: 'event-1', idempotencyKey: 'idem-0001' };
const businessText = '报价及审批备注';
const credentialText = ['ghp', '0011'.repeat(9)].join('_');
const controlText = 'note\u0000\r\nheader';
const privateText = [businessText, credentialText, controlText].join(' ');
const extras = {
  ['__proto__']: { privateFixture: privateText },
  constructor: { prototype: { privateFixture: privateText } },
  unlisted: { privateFixture: privateText },
};

function expectNoPrivateText(value: unknown) {
  const serialized = JSON.stringify(value) ?? '';
  for (const sample of [businessText, credentialText, controlText]) {
    const escaped = JSON.stringify(sample).slice(1, -1);
    expect(serialized.includes(escaped), 'serialized output contains a private fixture').toBe(false);
  }
}

const events = [
  {
    event: {
      ...eventBase, type: 'needs_you_created', cardId: 'card-1', sessionId: 'session-1',
      sensitivePrompt: privateText,
    },
    deepLink: 'opcorbit://needs-you/card-1',
    ids: { cardId: 'card-1', sessionId: 'session-1' },
    title: 'OpcOrbit · 待拍板',
    body: '有 1 项待确认决策，解锁后查看详情',
  },
  {
    event: {
      ...eventBase, type: 'worker_done', dispatchId: 'dispatch-1', sessionId: 'session-1',
      routeTarget: 'session',
    },
    deepLink: 'opcorbit://session/session-1',
    ids: { dispatchId: 'dispatch-1', sessionId: 'session-1' },
    title: 'OpcOrbit · 任务已完成',
    body: '后台 Worker 已执行完毕，解锁后查看结果',
  },
  {
    event: { ...eventBase, type: 'worker_failed', dispatchId: 'dispatch-1', errorDetail: privateText },
    deepLink: 'opcorbit://run/dispatch-1',
    ids: { dispatchId: 'dispatch-1' },
    title: 'OpcOrbit · 任务异常中断',
    body: '后台 Worker 运行异常，解锁后查看详情',
  },
] as const satisfies readonly { event: PushTriggerEvent; deepLink: string; ids: object; title: string; body: string }[];

afterEach(() => vi.restoreAllMocks());

describe('Push privacy at the dispatcher and provider wire boundaries', () => {
  it.each(events)('projects only approved fields for $event.type', async ({ event, deepLink, ids, title, body }) => {
    const memory = new InMemoryPushTransport('expo');
    const dispatcher = new MobilePushDispatcher({ transports: [memory] });
    const { tokenId } = dispatcher.registerDeviceToken(registration);
    const input = { ...event, ...extras, sensitiveSummary: privateText, title: privateText, body: privateText, badgeCount: 2 };
    expect(Object.hasOwn(input, '__proto__')).toBe(true);
    expect(Object.hasOwn(input, 'constructor')).toBe(true);

    const report = await dispatcher.dispatchEvent(input);
    const data = { eventType: event.type, deepLink, ...ids, controlEpoch: 2 };
    expect(report.delivered).toHaveLength(1);
    expect(report.failed).toEqual([]);
    expectNoPrivateText([report, memory.deliveries]);
    expect(memory.deliveries).toStrictEqual([{
      tokenId, deviceId: registration.deviceId, deviceToken: registration.deviceToken, provider: 'expo',
      title, body, deepLink, badge: 2, category: event.type, collapseId: 'idem-0001',
      eventId: 'event-1', idempotencyKey: 'idem-0001', privacyRedacted: true, data,
    }]);

    const payload = memory.deliveries[0]!;
    const untrustedMetadata = { ...payload, ...extras, data: { ...payload.data, ...extras } };
    const expo = buildExpoPushWireMessage(untrustedMetadata);
    const apns = buildApnsWireRequest(untrustedMetadata, 'test.push');
    expectNoPrivateText([expo, apns]);
    expect(expo).toStrictEqual({
      to: registration.deviceToken, title, body, sound: 'default', priority: 'high',
      mutableContent: true, categoryId: event.type, badge: 2, data,
    });
    expect(apns.body).toStrictEqual({
      aps: {
        alert: { title, body }, sound: 'default', badge: 2, 'mutable-content': 1,
        category: event.type, 'thread-id': 'opcorbit.' + event.type,
      },
      opcorbit: data,
    });
    expect(Object.hasOwn(Object.prototype, 'privateFixture')).toBe(false);
  });

  it('uses opaque APNs request identifiers for an idempotency input with private text and controls', async () => {
    const requests = vi.fn<ConstructorParameters<typeof ApnsPushTransport>[0]['sender']>()
      .mockResolvedValue({ statusCode: 200, apnsId: 'receipt-1' });
    const dispatcher = new MobilePushDispatcher({
      transports: [new ApnsPushTransport({ topic: 'test.push', sender: requests })],
    });
    dispatcher.registerDeviceToken({ ...registration, provider: 'apns' });

    expect((await dispatcher.dispatchEvent({ ...events[0].event, idempotencyKey: privateText })).delivered)
      .toHaveLength(1);
    expect(requests).toHaveBeenCalledTimes(1);
    const request = requests.mock.calls[0]![0];
    expectNoPrivateText(request);
    expect(request.headers['apns-collapse-id']).toMatch(/^[a-f0-9]{64}$/);
    expect(request.headers['apns-id']).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    expect(JSON.stringify(request.headers).includes('\\r\\n')).toBe(false);
  });

  it('rejects a malformed push route without echoing any of its input', async () => {
    const memory = new InMemoryPushTransport('expo');
    const dispatcher = new MobilePushDispatcher({ transports: [memory] });
    dispatcher.registerDeviceToken(registration);
    const outcome = await dispatcher.dispatchEvent({ ...events[0].event, cardId: privateText })
      .then(() => null, (error: unknown) => error);

    expect(outcome instanceof Error).toBe(true);
    expectNoPrivateText((outcome as Error).message);
    expect(memory.deliveries).toEqual([]);
  });

  it.each([
    ['Expo rejection', 'expo', true],
    ['Expo transport exception', 'expo', false],
    ['APNs rejection', 'apns', true],
    ['APNs sender exception', 'apns', false],
  ] as const)('keeps %s free of upstream text in receipts and logs', async (_label, provider, rejected) => {
    const errorLog = vi.spyOn(console, 'error');
    const warningLog = vi.spyOn(console, 'warn');
    const infoLog = vi.spyOn(console, 'info');
    const outputLog = vi.spyOn(console, 'log');
    const response = 'provider ' + privateText;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      if (!rejected) throw new Error(response);
      return Response.json({ data: { status: 'error', message: response, details: { error: 'DeviceNotRegistered' } } });
    });
    const sender = vi.fn(async () => {
      if (!rejected) throw new Error(response);
      return { statusCode: 410, reason: response };
    });
    const transport = provider === 'expo'
      ? new ExpoPushTransport({ endpointUrl: 'https://push.invalid/send', fetchImpl })
      : new ApnsPushTransport({ topic: 'test.push', sender });
    const dispatcher = new MobilePushDispatcher({ transports: [transport] });
    dispatcher.registerDeviceToken({ ...registration, provider });

    const result = await dispatcher.dispatchEvent(events[0].event);
    expect(provider === 'expo' ? fetchImpl : sender).toHaveBeenCalledTimes(1);
    expect(result.delivered).toEqual([]);
    expect(result.failed).toHaveLength(1);
    const receipt = result.failed[0]?.receipt;
    expect(receipt).toMatchObject({ ok: false, provider, receiptId: null, errorMessage: expect.any(String) });
    expect(receipt?.tokenInvalidated ?? false).toBe(rejected);
    expect(dispatcher.listActiveTokens()).toHaveLength(rejected ? 0 : 1);
    expectNoPrivateText(result);
    for (const log of [errorLog, warningLog, infoLog, outputLog]) {
      expect(log).not.toHaveBeenCalled();
    }
  });
});

it('suppresses concurrent and serial duplicate pushes and fences a revoked device during fanout', async () => {
  let now = Date.now();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const send = vi.fn<PushTransport['send']>(async () => {
    await held;
    return { ok: true, provider: 'expo', receiptId: 'receipt-1' } satisfies PushTransportReceipt;
  });
  const dispatcher = new MobilePushDispatcher({ transports: [{ provider: 'expo', send }], now: () => now });
  dispatcher.registerDeviceToken(registration);
  const second = { ...registration, deviceId: 'phone-2', deviceToken: 'aaaa-0002' };
  dispatcher.registerDeviceToken(second);
  const event = events[0].event;
  const first = dispatcher.dispatchEvent(event);
  try {
    expect(send).toHaveBeenCalledTimes(1);
    const revoked = dispatcher.revokeDeviceTokensByControlEpoch({
      deviceId: second.deviceId, newControlEpoch: second.controlEpoch, reason: 'c01',
    });
    expect(revoked.revokedDeviceIds).toEqual([second.deviceId]);
    expect(revoked.revokedAt).toBe(new Date(now).toISOString());
    expect(dispatcher.listActiveTokens({ deviceId: second.deviceId })).toEqual([]);
    expect(() => dispatcher.registerDeviceToken(second)).toThrow(
      expect.objectContaining({ code: ERR_PUSH_TOKEN_STALE_CONTROL_EPOCH }),
    );
    const contenders = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      dispatcher.dispatchEvent({ ...event, eventId: 'overlap-' + i }),
    ));
    for (const contender of contenders) {
      expect(contender).toMatchObject({ delivered: [], failed: [], deduplicatedDeviceIds: [registration.deviceId] });
    }
  } finally {
    release();
    await first;
  }
  const firstReport = await first;
  expect(firstReport.delivered.map(({ deviceId }) => deviceId)).toEqual([registration.deviceId]);
  expect(firstReport.skippedRevokedCount).toBe(1);
  expect(await dispatcher.dispatchEvent(event)).toMatchObject({
    delivered: [], failed: [], deduplicatedDeviceIds: [registration.deviceId],
  });
  expect(send.mock.calls.map(([payload]) => payload.deviceId)).toEqual([registration.deviceId]);

  now += 400 * 86_400_000;
  const retry = await dispatcher.dispatchEvent(event);
  expect(retry.delivered.map(({ deviceId }) => deviceId)).toEqual([registration.deviceId]);
  expect(send.mock.calls.map(([payload]) => payload.deviceId)).toEqual([registration.deviceId, registration.deviceId]);
});

describe('R2 surgical regression tests for F-01, F-02, and F-03', () => {
  it('[F-01] enforces same-epoch revoke floor across fanout/tenants and allows E+1 re-auth in CommuteRemoteStore', async () => {
    // 1. Cross-tenant / same-epoch revoke-floor during dispatchEvent checks `<= revokedFloor`
    const held = { resolve: () => {} };
    const barrier = new Promise<void>((resolve) => { held.resolve = resolve; });
    const sent: string[] = [];
    const transport: PushTransport = {
      provider: 'expo',
      async send(payload) {
        sent.push(payload.deviceId);
        if (payload.deviceId === 'phone-a') await barrier;
        return { ok: true, provider: 'expo', receiptId: `r_${payload.deviceId}` };
      },
    };
    const dispatcher = new MobilePushDispatcher({ transports: [transport] });
    dispatcher.registerDeviceToken({ ...registration, deviceId: 'phone-a', deviceToken: 'aaaa-0011', controlEpoch: 4 });
    dispatcher.registerDeviceToken({ ...registration, deviceId: 'phone-b', deviceToken: 'aaaa-0012', controlEpoch: 4 });

    const inFlight = dispatcher.dispatchEvent({ ...events[0].event, controlEpoch: 4, eventId: 'evt-f01-fanout' });
    // Revoke tenant at the exact same epoch 4 while phone-a send is in flight (leaves phone-b in candidateTokens)
    dispatcher.revokeDeviceTokensByControlEpoch({
      tenantId: audience.tenantId,
      newControlEpoch: 4,
      reason: 'tenant_c01_same_epoch',
    });
    held.resolve();
    const fanoutReport = await inFlight;
    expect(fanoutReport.delivered.map((d) => d.deviceId)).toEqual(['phone-a']);
    expect(fanoutReport.skippedRevokedCount).toBe(1);
    expect(sent).toEqual(['phone-a']);

    // Re-registration at epoch 4 is rejected, while epoch 5 succeeds
    expect(() =>
      dispatcher.registerDeviceToken({ ...registration, deviceId: 'phone-b', deviceToken: 'aaaa-0012', controlEpoch: 4 }),
    ).toThrow(expect.objectContaining({ code: ERR_PUSH_TOKEN_STALE_CONTROL_EPOCH }));
    expect(
      dispatcher.registerDeviceToken({ ...registration, deviceId: 'phone-b', deviceToken: 'aaaa-0012', controlEpoch: 5 }),
    ).toMatchObject({ deviceId: 'phone-b', controlEpoch: 5 });

    // Cross-tenant revoke-floor check: token remains in map while effective revokedFloor == token.controlEpoch
    const crossMem = new InMemoryPushTransport('expo');
    const crossDispatcher = new MobilePushDispatcher({ transports: [crossMem] });
    crossDispatcher.registerDeviceToken({
      tenantId: 'tenant-2', actorId: 'actor-2', deviceId: 'dev-t2',
      deviceToken: 'bbbb-0001', provider: 'expo', controlEpoch: 3,
    });
    // Revoke deviceId under tenant-1 filter at epoch 3: sets revokedEpochByDevice('dev-t2') = 3
    // while leaving tenant-2's token in tokensByDevice until dispatchEvent enforces `<= revokedFloor`.
    const crossRevoke = crossDispatcher.revokeDeviceTokensByControlEpoch({
      tenantId: 'tenant-1', deviceId: 'dev-t2', newControlEpoch: 3, reason: 'cross_tenant_floor',
    });
    expect(crossRevoke.revokedCount).toBe(0);
    const crossReport = await crossDispatcher.dispatchEvent({
      type: 'needs_you_created', eventId: 'evt-cross', tenantId: 'tenant-2', actorId: 'actor-2',
      cardId: 'card-cross', controlEpoch: 3,
    });
    expect(crossReport.skippedRevokedCount).toBe(1);
    expect(crossReport.delivered).toEqual([]);
    expect(crossMem.deliveries).toEqual([]);
    expect(crossDispatcher.listActiveTokens({ deviceId: 'dev-t2' })).toEqual([]);

    // 2. CommuteRemoteStore 401 CONTROL_EPOCH_STALE at epoch E -> E blocked, E+1 re-auth succeeds cleanly
    const storePushMem = new InMemoryPushTransport('expo');
    const storePush = new MobilePushDispatcher({ transports: [storePushMem] });
    const sampleCard: NeedsYouCard = {
      cardId: 'card_f01_reauth',
      title: 'F01 Approval',
      summary: 'Synthetic F01 test',
      actionKind: 'approve',
      status: 'pending',
      version: 2,
      updatedAt: '2026-12-28T13:00:00.000Z',
    };
    const backend: CommuteBackendAdapter = {
      fetchAuthoritativeState: async () => ({
        ok: true,
        httpStatus: 200,
        serverVersion: 2,
        controlEpoch: 4,
        syncedAt: '2026-12-28T13:01:00.000Z',
        cards: [sampleCard],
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
    const store = new CommuteRemoteStore({ backend, pushDispatcher: storePush });
    store.authenticateSession({
      actorId: 'actor_f01',
      tenantId: 'tenant_f01',
      deviceId: 'iphone_f01',
      sessionToken: 'token-epoch-4',
      controlEpoch: 4,
      pushRegistration: { provider: 'expo', deviceToken: 'expo-f01-device-token' },
    });
    await store.rehydrateFromServer([sampleCard.cardId]);
    const staleSubmit = await store.submitNeedsYouDecision({ cardId: sampleCard.cardId, decision: 'approve' });
    expect(staleSubmit.revoked).toBe(true);
    expect(store.getSnapshot().revoked).toBe(true);
    expect(store.getSnapshot().controlEpoch).toBe(5);
    expect(storePush.listActiveTokens({ deviceId: 'iphone_f01' })).toEqual([]);

    // Re-authenticating with stale epoch E=4 MUST fail without corrupting store authStatus/revoked state
    expect(() =>
      store.authenticateSession({
        actorId: 'actor_f01',
        tenantId: 'tenant_f01',
        deviceId: 'iphone_f01',
        sessionToken: 'token-stale-4',
        controlEpoch: 4,
        pushRegistration: { provider: 'expo', deviceToken: 'expo-f01-device-token' },
      }),
    ).toThrow(expect.objectContaining({ code: ERR_PUSH_TOKEN_STALE_CONTROL_EPOCH }));
    expect(store.getSnapshot().revoked).toBe(true);
    expect(store.getSnapshot().authStatus).toBe('UNAUTHENTICATED');

    // Re-authenticating on the new server epoch E+1=5 MUST succeed cleanly
    expect(() =>
      store.authenticateSession({
        actorId: 'actor_f01',
        tenantId: 'tenant_f01',
        deviceId: 'iphone_f01',
        sessionToken: 'token-fresh-5',
        controlEpoch: 5,
        pushRegistration: { provider: 'expo', deviceToken: 'expo-f01-device-token' },
      }),
    ).not.toThrow();
    expect(store.getSnapshot().revoked).toBe(false);
    expect(store.getSnapshot().authStatus).toBe('AUTHENTICATED');
    expect(store.getSnapshot().controlEpoch).toBe(5);
    expect(storePush.listActiveTokens({ deviceId: 'iphone_f01' })).toHaveLength(1);
    expect(storePush.listActiveTokens({ deviceId: 'iphone_f01' })[0]?.controlEpoch).toBe(5);
  });

  it('[F-02] rejects malicious secondary IDs, control-char primary IDs, prototype-chain props, and non-scalar wire fields', async () => {
    const memory = new InMemoryPushTransport('expo');
    const dispatcher = new MobilePushDispatcher({ transports: [memory] });
    dispatcher.registerDeviceToken(registration);

    // 1. Malicious secondary sessionId on needs_you_created & worker_failed & run-routed worker_done
    const maliciousEvents: PushTriggerEvent[] = [
      { ...events[0].event, sessionId: privateText },
      { ...events[0].event, sessionId: `Bearer ${credentialText}` },
      { ...events[0].event, sessionId: 'sess\u0000\r\n' },
      { ...events[0].event, sessionId: { secret: privateText } as unknown as string },
      // 2. Malicious secondary dispatchId on session-routed worker_done
      { ...events[1].event, dispatchId: privateText },
      { ...events[1].event, dispatchId: 'disp-1\r\n' },
      // 3. Malicious secondary sessionId on run-routed worker_done & worker_failed
      { ...eventBase, type: 'worker_done', dispatchId: 'dispatch-1', routeTarget: 'run', sessionId: privateText },
      { ...events[2].event, sessionId: privateText },
      // 4. Trailing/leading \r\n or \u0000 on primary cardId
      { ...events[0].event, cardId: 'card-1\r\n' },
      { ...events[0].event, cardId: '\r\ncard-1' },
      { ...events[0].event, cardId: 'card-1\u0000' },
    ];

    for (const badEvent of maliciousEvents) {
      const err = await dispatcher.dispatchEvent(badEvent).then(() => null, (e: unknown) => e);
      expect(err instanceof Error).toBe(true);
      expectNoPrivateText((err as Error).message);
    }
    expect(memory.deliveries).toEqual([]);

    // Canonicalization: leading/trailing ASCII spaces on primary/secondary IDs never leak untrimmed into data or collapseId
    const paddedReport = await dispatcher.dispatchEvent({
      ...audience,
      controlEpoch: 2,
      eventId: 'evt-padded',
      type: 'needs_you_created',
      cardId: '  card-trimmed  ',
      sessionId: '  session-trimmed  ',
    });
    expect(paddedReport.delivered).toHaveLength(1);
    const paddedDelivery = memory.deliveries[0]!;
    expect(paddedDelivery.collapseId).toBe('needs_you_created:card-trimmed');
    expect(paddedDelivery.data).toStrictEqual({
      eventType: 'needs_you_created',
      deepLink: 'opcorbit://needs-you/card-trimmed',
      cardId: 'card-trimmed',
      sessionId: 'session-trimmed',
      controlEpoch: 2,
    });

    // 5. Direct buildExpoPushWireMessage / buildApnsWireRequest prototype-chain stripping & non-scalar rejection
    const inheritedData = Object.create({
      sessionId: 'leaked-from-proto',
      cardId: 'leaked-card-proto',
      dispatchId: 'leaked-dispatch-proto',
    }) as PushDeliveryPayload['data'];
    inheritedData.eventType = 'worker_failed';
    inheritedData.deepLink = 'opcorbit://run/dispatch-1';
    inheritedData.dispatchId = 'dispatch-1';
    inheritedData.controlEpoch = 2;

    const protoPayload: PushDeliveryPayload = {
      ...paddedDelivery,
      category: 'worker_failed',
      deepLink: 'opcorbit://run/dispatch-1',
      data: inheritedData,
    };
    const expoWire = buildExpoPushWireMessage(protoPayload);
    const apnsWire = buildApnsWireRequest(protoPayload, 'test.push');
    expect(expoWire.data).toStrictEqual({
      eventType: 'worker_failed',
      deepLink: 'opcorbit://run/dispatch-1',
      dispatchId: 'dispatch-1',
      controlEpoch: 2,
    });
    expect(Object.hasOwn(expoWire.data, 'sessionId')).toBe(false);
    expect(Object.hasOwn(expoWire.data, 'cardId')).toBe(false);
    expect(apnsWire.body.opcorbit).toStrictEqual(expoWire.data);

    const invalidWireDataList: unknown[] = [
      { ...paddedDelivery.data, cardId: { secret: privateText } },
      { ...paddedDelivery.data, sessionId: ['nested', privateText] },
      { ...paddedDelivery.data, dispatchId: 12345 },
      { ...paddedDelivery.data, cardId: 'card-1\r\n' },
      { ...paddedDelivery.data, controlEpoch: { secret: privateText } },
      { ...paddedDelivery.data, controlEpoch: 0 },
      { ...paddedDelivery.data, controlEpoch: 1.5 },
      { ...paddedDelivery.data, controlEpoch: NaN },
      { ...paddedDelivery.data, deepLink: 'opcorbit://needs-you/card-trimmed\r\n' },
      { ...paddedDelivery.data, deepLink: 'https://evil.invalid/steal' },
      { ...paddedDelivery.data, eventType: 'unknown_event' },
    ];
    for (const badData of invalidWireDataList) {
      const badPayload = { ...paddedDelivery, data: badData as PushDeliveryPayload['data'] };
      for (const build of [
        () => buildExpoPushWireMessage(badPayload),
        () => buildApnsWireRequest(badPayload, 'test.push'),
      ]) {
        let thrown: unknown = null;
        try {
          build();
        } catch (err) {
          thrown = err;
        }
        expect(thrown instanceof Error).toBe(true);
        expectNoPrivateText((thrown as Error).message);
      }
    }
  });

  it('[F-03] rejects non-positive, non-integer, or non-numeric event.controlEpoch before transport send', async () => {
    const memory = new InMemoryPushTransport('expo');
    const dispatcher = new MobilePushDispatcher({ transports: [memory] });
    dispatcher.registerDeviceToken(registration);

    const invalidEpochs: unknown[] = [
      { secret: privateText },
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '2',
      null,
      undefined,
    ];

    for (const badEpoch of invalidEpochs) {
      const err = await dispatcher
        .dispatchEvent({ ...events[0].event, controlEpoch: badEpoch as number })
        .then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(PushDispatcherError);
      expect((err as PushDispatcherError).code).toBe(ERR_PUSH_TOKEN_INVALID);
      expectNoPrivateText((err as Error).message);
    }
    expect(memory.deliveries).toEqual([]);
  });
});
