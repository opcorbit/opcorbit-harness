import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApnsPushTransport,
  ERR_PUSH_TOKEN_STALE_CONTROL_EPOCH,
  ExpoPushTransport,
  InMemoryPushTransport,
  MobilePushDispatcher,
  buildApnsWireRequest,
  buildExpoPushWireMessage,
  type DevicePushTokenRegistration,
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
  expect((await first).delivered.map(({ deviceId }) => deviceId)).toEqual([registration.deviceId]);
  expect(await dispatcher.dispatchEvent(event)).toMatchObject({
    delivered: [], failed: [], deduplicatedDeviceIds: [registration.deviceId],
  });
  expect(send.mock.calls.map(([payload]) => payload.deviceId)).toEqual([registration.deviceId]);

  now += 400 * 86_400_000;
  const retry = await dispatcher.dispatchEvent(event);
  expect(retry.delivered.map(({ deviceId }) => deviceId)).toEqual([registration.deviceId]);
  expect(send.mock.calls.map(([payload]) => payload.deviceId)).toEqual([registration.deviceId, registration.deviceId]);
});
