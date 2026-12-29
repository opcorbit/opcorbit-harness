import { describe, expect, it } from 'vitest';
import {
  MobilePushDispatcher,
  type PushDeliveryPayload,
  type PushDispatchReport,
  type PushTransport,
  type PushTransportReceipt,
  type PushTriggerEvent,
} from '../src/mobile/index';

const routes = ['approval', 'done-run', 'done-session', 'failed-run'] as const;
type Route = (typeof routes)[number];

const routeFacts: Record<Route, { link: string; fallback: string }> = {
  approval: { link: 'opcorbit://needs-you/card', fallback: 'needs_you_created:card' },
  'done-run': { link: 'opcorbit://run/finished', fallback: 'worker_done:finished' },
  'done-session': { link: 'opcorbit://session/chat', fallback: 'worker_done:chat' },
  'failed-run': { link: 'opcorbit://run/interrupted', fallback: 'worker_failed:interrupted' },
};

const owner = { tenantId: 'tenant-a', actorId: 'actor-a' };
const otherTenant = { ...owner, tenantId: 'tenant-b' };
const otherActor = { ...owner, actorId: 'actor-b' };

function event(
  route: Route,
  eventId: string,
  idempotencyKey?: string,
  audience = owner,
): PushTriggerEvent {
  const base = { ...audience, eventId, idempotencyKey, controlEpoch: 1 };
  switch (route) {
    case 'approval':
      return { ...base, type: 'needs_you_created', cardId: 'card' };
    case 'done-run':
      return { ...base, type: 'worker_done', dispatchId: 'finished' };
    case 'done-session':
      return {
        ...base, type: 'worker_done', dispatchId: 'finished', sessionId: 'chat', routeTarget: 'session',
      };
    case 'failed-run':
      return { ...base, type: 'worker_failed', dispatchId: 'interrupted' };
  }
}

function register(dispatcher: MobilePushDispatcher, deviceId: string, audience = owner) {
  dispatcher.registerDeviceToken({
    ...audience, deviceId, deviceToken: `memory-device-${deviceId}`, provider: 'expo', controlEpoch: 1,
  });
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function receipt(ok: boolean, tokenInvalidated = false): PushTransportReceipt {
  return { provider: 'expo', ok, receiptId: ok ? 'memory-receipt' : null, tokenInvalidated };
}

function memoryTransport(
  respond: (payload: PushDeliveryPayload) => PushTransportReceipt | Promise<PushTransportReceipt> =
    () => receipt(true),
) {
  const attempted: PushDeliveryPayload[] = [];
  const accepted: PushDeliveryPayload[] = [];
  const transport: PushTransport = {
    provider: 'expo',
    async send(payload) {
      attempted.push(payload);
      const result = await respond(payload);
      if (result.ok) accepted.push(payload);
      return result;
    },
  };
  return { transport, attempted, accepted };
}

function deviceIds(records: PushDispatchReport['delivered']): string[] {
  return records.map(({ deviceId }) => deviceId);
}

describe('R7N MobilePushDispatcher', () => {
  it('preserves serial dedupe, independent keys, fanout, and expiry at the window boundary', async () => {
    const memory = memoryTransport();
    let now = 10_000;
    const dispatcher = new MobilePushDispatcher({
      transports: [memory.transport], dedupeWindowMs: 1_000, now: () => now,
    });
    register(dispatcher, 'phone');
    register(dispatcher, 'tablet');
    const first = await dispatcher.dispatchEvent(event('approval', 'first', 'job'));
    expect(deviceIds(first.delivered)).toEqual(['phone', 'tablet']);
    now += 999;
    const replay = await dispatcher.dispatchEvent(event('done-run', 'replay', ' job '));
    expect(replay.delivered).toEqual([]);
    expect(replay.deduplicatedDeviceIds).toEqual(['phone', 'tablet']);
    const independent = await dispatcher.dispatchEvent(event('done-session', 'other', 'other'));
    expect(deviceIds(independent.delivered)).toEqual(['phone', 'tablet']);
    now += 1;
    const expired = await dispatcher.dispatchEvent(event('failed-run', 'expired', 'job'));
    expect(deviceIds(expired.delivered)).toEqual(['phone', 'tablet']);
    expect(memory.attempted.map(({ eventId }) => eventId)).toEqual([
      'first', 'first', 'other', 'other', 'expired', 'expired',
    ]);
  });

  it('deduplicates different concurrent events during one held send', async () => {
    const held = gate();
    const memory = memoryTransport(async () => {
      await held.promise;
      return receipt(true);
    });
    const dispatcher = new MobilePushDispatcher({ transports: [memory.transport] });
    register(dispatcher, 'phone');

    const first = dispatcher.dispatchEvent(event('approval', 'first', 'job'));
    const replay = dispatcher.dispatchEvent(event('failed-run', 'replay', ' job '));
    held.resolve();
    const [leader, follower] = await Promise.all([first, replay]);

    expect(memory.attempted.map(({ eventId }) => eventId)).toEqual(['first']);
    expect(deviceIds(leader.delivered)).toEqual(['phone']);
    expect(follower.delivered).toEqual([]);
    expect(follower.deduplicatedDeviceIds).toEqual(['phone']);
    expect(follower.deepLink).toBe(routeFacts['failed-run'].link);
  });

  it('releases the key after a failed receipt or rejected send so an explicit retry can succeed', async () => {
    for (const mode of ['receipt', 'rejection'] as const) {
      const held = gate();
      const error = new Error('synthetic send rejected');
      const memory = memoryTransport(async ({ eventId }) => {
        if (eventId !== 'first') return receipt(true);
        await held.promise;
        if (mode === 'rejection') throw error;
        return receipt(false);
      });
      const dispatcher = new MobilePushDispatcher({ transports: [memory.transport] });
      register(dispatcher, 'phone');

      const first = dispatcher.dispatchEvent(event('approval', 'first', 'job'));
      const outcome = first.then((report) => report, (reason: unknown) => reason);
      const replay = dispatcher.dispatchEvent(event('done-run', 'overlap', 'job'));
      held.resolve();
      const overlapping = await replay;
      if (mode === 'rejection') {
        expect(await outcome).toBe(error);
      } else {
        expect(await outcome).toMatchObject({ delivered: [], failed: [{ deviceId: 'phone' }] });
      }
      expect(overlapping.deduplicatedDeviceIds).toEqual(['phone']);

      const retry = await dispatcher.dispatchEvent(event('done-run', 'retry', 'job'));
      expect(deviceIds(retry.delivered)).toEqual(['phone']);
      expect(memory.attempted.map(({ eventId }) => eventId)).toEqual(['first', 'retry']);
    }
  });

  it('does not confuse device and idempotency key boundaries', async () => {
    const memory = memoryTransport();
    const dispatcher = new MobilePushDispatcher({ transports: [memory.transport] });
    register(dispatcher, 'phone::part');
    register(dispatcher, 'phone');
    await dispatcher.dispatchEvent(event('approval', 'short-key', 'job'));
    const result = await dispatcher.dispatchEvent(event('approval', 'long-key', 'part::job'));
    expect(deviceIds(result.delivered)).toEqual(['phone::part', 'phone']);
    expect(result.deduplicatedDeviceIds).toEqual([]);
  });

  it('keeps in-flight, completed and category state local to the registered owner', async () => {
    const held = gate();
    const memory = memoryTransport(async ({ eventId }) => {
      if (eventId === 'first') await held.promise;
      return receipt(true);
    });
    const dispatcher = new MobilePushDispatcher({
      transports: [memory.transport], minIntervalPerCategoryMs: 1_000, now: () => 10_000,
    });
    register(dispatcher, 'phone');
    const oldOwner = dispatcher.dispatchEvent(event('approval', 'first', 'job'));
    register(dispatcher, 'phone', otherTenant);
    const newOwner = dispatcher.dispatchEvent(event('approval', 'new-owner', 'job', otherTenant));
    held.resolve();
    const [a, b] = await Promise.all([oldOwner, newOwner]);
    expect(deviceIds(a.delivered)).toEqual(['phone']);
    expect(deviceIds(b.delivered)).toEqual(['phone']);

    register(dispatcher, 'phone', otherActor);
    const sameKey = await dispatcher.dispatchEvent(event('approval', 'same-key', 'job', otherActor));
    expect(deviceIds(sameKey.delivered)).toEqual(['phone']);
    register(dispatcher, 'phone', { tenantId: 'tenant-c', actorId: owner.actorId });
    const differentKey = await dispatcher.dispatchEvent(
      event('approval', 'different-key', 'other', { tenantId: 'tenant-c', actorId: owner.actorId }),
    );
    expect(deviceIds(differentKey.delivered)).toEqual(['phone']);
  });

  it('ignores a recycled device from a pending fanout and keeps replacement on old invalidation', async () => {
    const held = gate();
    const memory = memoryTransport(async ({ deviceId, eventId }) => {
      if (deviceId === 'phone' && eventId === 'old-owner') {
        await held.promise;
        return receipt(false, true);
      }
      return receipt(true);
    });
    const dispatcher = new MobilePushDispatcher({ transports: [memory.transport] });
    register(dispatcher, 'phone');
    register(dispatcher, 'tablet');
    const dispatch = dispatcher.dispatchEvent(event('approval', 'old-owner', 'job'));

    register(dispatcher, 'phone', otherTenant);
    register(dispatcher, 'tablet', otherTenant);
    held.resolve();
    const old = await dispatch;
    const replacement = await dispatcher.dispatchEvent(event('approval', 'new-owner', 'job', otherTenant));

    expect(deviceIds(old.failed)).toEqual(['phone']);
    expect(old.delivered).toEqual([]);
    expect(deviceIds(replacement.delivered)).toEqual(['phone', 'tablet']);
    expect(memory.attempted.map(({ eventId, deviceId }) => [eventId, deviceId])).toEqual([
      ['old-owner', 'phone'], ['new-owner', 'phone'], ['new-owner', 'tablet'],
    ]);
  });

  it('checks 1024 distinct deterministic business combinations against independent outcomes', async () => {
    const keyModes = [
      { name: 'explicit', first: 'job', replay: 'job', firstKey: 'job', replayKey: 'job', overlaps: true },
      { name: 'trimmed', first: ' job ', replay: '\tjob ', firstKey: 'job', replayKey: 'job', overlaps: true },
      { name: 'fallback', first: ' ', replay: 'fallback', firstKey: 'fallback', replayKey: 'fallback', overlaps: true },
      { name: 'independent', first: 'job', replay: 'other', firstKey: 'job', replayKey: 'other', overlaps: false },
    ] as const;
    const audiences = [
      { name: 'foreign-tenant-same-actor', value: otherTenant },
      { name: 'same-tenant-other-actor', value: otherActor },
    ] as const;
    const combinations = new Set<string>();
    const examples: string[] = [];
    let mismatches = 0;

    const routePairs = routes.flatMap((firstRoute) =>
      routes.map((replayRoute) => ({ firstRoute, replayRoute })),
    );
    const scenarios = keyModes.flatMap((mode) =>
      [1, 2].flatMap((fanout) =>
        [1, 3].flatMap((replayCount) =>
          [true, false].flatMap((firstOk) =>
            audiences.map((outsider) => ({ mode, fanout, replayCount, firstOk, outsider })),
          ),
        ),
      ),
    );
    for (const { firstRoute, replayRoute } of routePairs) {
      for (const { mode, fanout, replayCount, firstOk, outsider } of scenarios) {
        const signature = JSON.stringify([
          firstRoute, replayRoute, mode.name, fanout, replayCount, firstOk, outsider.name,
        ]);
        expect(combinations.has(signature)).toBe(false);
        combinations.add(signature);
        const targets = fanout === 1 ? ['phone'] : ['phone', 'tablet'];
        const firstKey = mode.name === 'fallback' ? routeFacts[firstRoute].fallback : mode.firstKey;
        const replayKey = mode.name === 'fallback' ? firstKey : mode.replayKey;
        const replayInput = mode.name === 'fallback' ? replayKey : mode.replay;
        const held = gate();
        const memory = memoryTransport(async ({ deviceId, eventId }) => {
          if (deviceId !== 'phone' || eventId !== 'first') return receipt(true);
          await held.promise;
          return receipt(firstOk);
        });
        const dispatcher = new MobilePushDispatcher({ transports: [memory.transport], now: () => 10_000 });
        for (const device of targets) register(dispatcher, device);
        register(dispatcher, 'outside', outsider.value);

        const first = dispatcher.dispatchEvent(event(firstRoute, 'first', mode.first));
        const outside = dispatcher.dispatchEvent(event(replayRoute, 'outside', firstKey, outsider.value));
        const concurrent = Promise.all(Array.from({ length: replayCount }, (_, index) =>
          dispatcher.dispatchEvent(event(replayRoute, `replay-${index}`, replayInput)),
        ));
        // Let the contenders finish while the original device remains busy.
        const [other, replays] = await Promise.all([outside, concurrent]).finally(held.resolve);
        const initial = await first;
        const retry = await dispatcher.dispatchEvent(event(firstRoute, 'retry', firstKey));

        const expectedDeliveries = [
          ...targets.map((device) => JSON.stringify([device, firstKey])),
          JSON.stringify(['outside', firstKey]),
          ...(mode.overlaps ? [] : targets.map((device) => JSON.stringify([device, replayKey]))),
        ].sort();
        const expectedReplayDeliveries = mode.overlaps ? targets.slice(1) : targets;
        const accepted = memory.accepted.map(({ deviceId, idempotencyKey }) =>
          JSON.stringify([deviceId, idempotencyKey]),
        );
          const uniqueAccepted = new Set(accepted);
        const actual = {
          initialDelivered: deviceIds(initial.delivered),
          initialFailed: deviceIds(initial.failed),
          initialDuplicates: initial.deduplicatedDeviceIds,
          outsideDelivered: deviceIds(other.delivered),
          replayDelivered: replays.flatMap(({ delivered }) => deviceIds(delivered)).sort(),
          replayDuplicates: replays.flatMap(({ deduplicatedDeviceIds }) => deduplicatedDeviceIds).length,
          retryDelivered: deviceIds(retry.delivered),
          retryDuplicates: retry.deduplicatedDeviceIds,
            accepted: [...uniqueAccepted].sort(),
            duplicateAccepts: accepted.length - uniqueAccepted.size,
          attempts: memory.attempted.length,
          invalidRoutes: memory.attempted.filter(({ eventId, deepLink }) =>
            deepLink !== routeFacts[eventId === 'first' || eventId === 'retry' ? firstRoute : replayRoute].link,
          ).length,
        };
        const expected: typeof actual = {
          initialDelivered: [
            ...(firstOk ? ['phone'] : []),
            ...(mode.overlaps ? [] : targets.slice(1)),
          ],
          initialFailed: firstOk ? [] : ['phone'],
          initialDuplicates: mode.overlaps ? targets.slice(1) : [],
          outsideDelivered: ['outside'],
          replayDelivered: expectedReplayDeliveries,
          replayDuplicates: replayCount * targets.length - expectedReplayDeliveries.length,
          retryDelivered: firstOk ? [] : ['phone'],
          retryDuplicates: firstOk ? targets : targets.slice(1),
          accepted: expectedDeliveries,
          duplicateAccepts: 0,
          attempts: expectedDeliveries.length + Number(!firstOk),
          invalidRoutes: 0,
        };
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          mismatches += 1;
          if (examples.length < 3) {
            examples.push(`${signature}\n  expected ${JSON.stringify(expected)}\n  received ${JSON.stringify(actual)}`);
          }
        }
      }
    }

    console.log(`R7N_CASES=${combinations.size}`);
    expect(combinations.size).toBe(1024);
    expect(mismatches, examples.join('\n')).toBe(0);
  });
});
