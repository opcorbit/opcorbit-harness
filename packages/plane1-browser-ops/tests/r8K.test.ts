/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  BrowserOpsEventEmitter,
  type BrowserOpsDrawerEvent,
  type BrowserOpsEventType,
} from '../src/events.ts';

const sessionId = 'session-original';
const otherSession = 'session-other';
const url = 'https://fixture.invalid/drawer';

function navigation(payload?: Record<string, unknown>) {
  return { sessionId, type: 'navigation' as const, url, payload };
}

type Detail = { entries: { value: string }[] };

function changeDetail(event: BrowserOpsDrawerEvent, value: string): void {
  (event.payload.detail as Detail).entries.splice(0, 1, { value });
}

describe('R8K BrowserOpsEventEmitter', () => {
  it('control preserves channel order, duplicate registrations, unsubscribe and history behavior', () => {
    const bus = new BrowserOpsEventEmitter({ historyLimit: 2 });
    const trace: string[] = [];
    const append = (label: string) => () => { trace.push(label); };
    const duplicate = append('duplicate');
    const offFirst = bus.onAny(duplicate);
    bus.onAny(duplicate);
    const offLaterAny = bus.onAny(append('later any'));
    const offLaterType = bus.onType('navigation', append('later type'));
    bus.onAny(() => {
      trace.push('remover');
      offLaterAny();
      offLaterType();
    });
    const offType = bus.onType('navigation', append('type'));
    const offSession = bus.onSession(sessionId, append('session'));
    bus.onSession(otherSession, append('other session'));

    const first = bus.publish(navigation());
    expect(trace).toEqual(['duplicate', 'duplicate', 'later any', 'remover', 'type', 'session']);
    expect(first.payload).toEqual({});
    expect(first.eventId).toMatch(/^evt_[\da-f]{32}$/);
    expect(new Date(first.timestamp).toISOString()).toBe(first.timestamp);
    expect(bus.formatSseChunk(first)).toBe(
      `id: ${first.eventId}\nevent: navigation\ndata: ${JSON.stringify(first)}\n\n`,
    );

    trace.length = 0;
    offFirst();
    offType();
    offSession();
    const second = bus.publish({ ...navigation(), sessionId: otherSession });
    expect(trace).toEqual(['duplicate', 'remover', 'other session']);

    trace.length = 0;
    offFirst();
    const third = bus.publish(navigation());
    expect(trace).toEqual(['remover']);
    expect(bus.getRecentEvents().map((event) => event.eventId)).toEqual([second.eventId, third.eventId]);
    expect(bus.getRecentEvents(sessionId).map((event) => event.eventId)).toEqual([third.eventId]);
    expect(bus.getRecentEvents(undefined, 0).map((event) => event.eventId)).toEqual([third.eventId]);
    bus.clearSessionHistory(sessionId);
    expect(bus.getRecentEvents()).toEqual([second]);
  });

  it('routes using the published envelope when a subscriber changes its own envelope', () => {
    const bus = new BrowserOpsEventEmitter();
    const received: string[] = [];
    const observe = (channel: string) => (event: BrowserOpsDrawerEvent) => {
      received.push(`${channel}:${event.sessionId}:${event.type}:${event.url}`);
    };
    bus.onAny((event) => {
      event.sessionId = otherSession;
      event.type = 'session_closed';
      event.url = 'https://changed.invalid/';
    });
    bus.onAny(observe('any'));
    bus.onType('navigation', observe('type'));
    bus.onType('session_closed', observe('wrong type'));
    bus.onSession(sessionId, observe('session'));
    bus.onSession(otherSession, observe('wrong session'));

    const published = bus.publish(navigation());
    expect(received).toEqual(['any', 'type', 'session'].map(
      (channel) => `${channel}:${sessionId}:navigation:${url}`,
    ));
    expect(published).toMatchObject({ sessionId, type: 'navigation', url });
    expect(bus.getRecentEvents(sessionId)).toEqual([published]);
    expect(bus.getRecentEvents(otherSession)).toEqual([]);
  });

  it('gives every subscriber its own nested payload and isolates retained listener references', () => {
    const bus = new BrowserOpsEventEmitter();
    const consumerEvents: BrowserOpsDrawerEvent[] = [];
    bus.onAny((event) => {
      consumerEvents.push(event);
      changeDetail(event, 'edited by any');
    });
    bus.onAny((event) => { consumerEvents.push(event); });
    bus.onType('navigation', (event) => {
      consumerEvents.push(event);
      changeDetail(event, 'edited by type');
    });
    bus.onSession(sessionId, (event) => { consumerEvents.push(event); });
    const detail = { entries: [{ value: 'original' }] };
    const published = bus.publish(navigation({ detail }));

    expect(consumerEvents.map((event) => event.payload.detail)).toEqual([
      { entries: [{ value: 'edited by any' }] },
      { entries: [{ value: 'original' }] },
      { entries: [{ value: 'edited by type' }] },
      { entries: [{ value: 'original' }] },
    ]);
    expect(new Set(consumerEvents).size).toBe(4);
    for (const event of consumerEvents) changeDetail(event, 'edited after publish');
    expect(detail.entries).toEqual([{ value: 'original' }]);
    expect(published.payload.detail).toEqual({ entries: [{ value: 'original' }] });
    expect(bus.getRecentEvents()).toEqual([published]);
  });

  it('isolates caller input, publish return and independent history snapshots', () => {
    const bus = new BrowserOpsEventEmitter();
    const detail = { entries: [{ value: 'published' }] };
    const input = navigation({ detail });
    const published = bus.publish(input);
    input.sessionId = otherSession;
    detail.entries.splice(0, 1, { value: 'input edit' });
    expect(published.payload.detail).toEqual({ entries: [{ value: 'published' }] });

    changeDetail(published, 'return edit');
    published.sessionId = otherSession;
    const recent = bus.getRecentEvents(sessionId);
    expect(recent).toHaveLength(1);
    const [read] = recent;
    if (!read) throw new Error('missing history event');
    expect(read.payload.detail).toEqual({ entries: [{ value: 'published' }] });
    changeDetail(read, 'read edit');
    read.sessionId = otherSession;
    recent.length = 0;
    expect(bus.getRecentEvents(sessionId)).toMatchObject([
      { sessionId, payload: { detail: { entries: [{ value: 'published' }] } } },
    ]);
    expect(bus.getRecentEvents(otherSession)).toEqual([]);
  });

  it('keeps supported binary payload values private and preserves their SSE projection', () => {
    const bus = new BrowserOpsEventEmitter();
    const bytes = Buffer.from([8, 24]);
    const published = bus.publish(navigation({ packet: { bytes }, maybe: undefined }));
    const captured = (published.payload.packet as { bytes: Buffer }).bytes;
    bytes[0] = 0;
    expect(captured).toEqual(Buffer.from([8, 24]));
    captured[1] = 0;
    const [stored] = bus.getRecentEvents();
    if (!stored) throw new Error('missing history event');
    expect(stored.payload).toStrictEqual({ packet: { bytes: Buffer.from([8, 24]) }, maybe: undefined });
    expect(bus.formatSseChunk(stored)).toContain('"bytes":{"type":"Buffer","data":[8,24]}');
  });

  it('continues in order after throwing listeners on each channel', () => {
    const bus = new BrowserOpsEventEmitter();
    const trace: string[] = [];
    const fault = (label: string) => () => {
      trace.push(label);
      throw new Error(label);
    };
    bus.onAny(fault('any fault'));
    bus.onAny(() => { trace.push('any success'); });
    bus.onType('navigation', fault('type fault'));
    bus.onType('navigation', () => { trace.push('type success'); });
    bus.onSession(sessionId, fault('session fault'));
    bus.onSession(sessionId, () => { trace.push('session success'); });

    const published = bus.publish(navigation());
    expect(trace).toEqual([
      'any fault', 'any success', 'type fault', 'type success', 'session fault', 'session success',
    ]);
    expect(bus.getRecentEvents()).toEqual([published]);
  });

  it('contains a rejected async listener and delivers synchronously to the other channels', async () => {
    const bus = new BrowserOpsEventEmitter();
    const trace: string[] = [];
    bus.onAny(async () => {
      trace.push('async start');
      await Promise.resolve();
      trace.push('async rejection');
      throw new Error('synthetic rejection');
    });
    bus.onType('navigation', () => { trace.push('type'); });
    bus.onSession(sessionId, () => { trace.push('session'); });

    bus.publish(navigation());
    expect(trace).toEqual(['async start', 'type', 'session']);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(trace).toEqual(['async start', 'type', 'session', 'async rejection']);
  });

  const invalidPayloads: [string, () => Record<string, unknown>][] = [
    ['a nested function', () => ({ detail: [{ callback() {} }] })],
    ['a nested symbol', () => ({ detail: { label: Symbol('synthetic') } })],
    ['a cycle in JSON data', () => {
      const detail: { parent?: unknown } = {};
      detail.parent = detail;
      return { detail };
    }],
    ['a bigint in JSON data', () => ({ detail: [1n] })],
    ['a shared buffer', () => ({ detail: new Map([['shared', new SharedArrayBuffer(4)]]) })],
    ['an array instead of a record', () => [] as unknown as Record<string, unknown>],
    ['a throwing getter', () => ({
      detail: { get value(): never { throw new Error('synthetic getter fault'); } },
    })],
  ];

  it.each(invalidPayloads)('rejects %s before any delivery or eviction', (_label, payload) => {
    const bus = new BrowserOpsEventEmitter({ historyLimit: 1 });
    const prior = bus.publish(navigation({ outcome: 'before' }));
    const calls: string[] = [];
    bus.onAny(() => { calls.push('any'); });
    bus.onType('navigation', () => { calls.push('type'); });
    bus.onSession(sessionId, () => { calls.push('session'); });

    expect.soft(() => bus.publish(navigation(payload()))).toThrow();
    expect.soft(calls).toEqual([]);
    expect.soft(bus.getRecentEvents()).toEqual([prior]);
    expect.soft(bus.getRecentEvents(sessionId)).toEqual([prior]);
    calls.length = 0;
    const valid = bus.publish(navigation({ outcome: 'after' }));
    expect(calls).toEqual(['any', 'type', 'session']);
    expect(bus.getRecentEvents()).toEqual([valid]);
  });

  it('checks 1024 distinct deterministic drawer events against an independent oracle', () => {
    const kinds: readonly BrowserOpsEventType[] = [
      'navigation', 'action_started', 'action_completed', 'network_failure',
    ];
    const statuses = [200, 302, 404, 503];
    const durations = [0, 12, 240, 5000];
    const destinations = ['overview', 'inventory', 'billing', 'timeline'];
    const attempts = ['initial', 'retry', 'fallback', 'resume'];
    const cases = new Set<string>();
    const failures: string[] = [];

    for (const type of kinds) {
      for (const status of statuses) {
        for (const durationMs of durations) {
          for (const destination of destinations) {
            for (const attempt of attempts) {
              const caseUrl = `${url}/${destination}`;
              const payload = {
                detail: { status, durationMs, checks: [{ destination, attempt }] },
              };
              const key = JSON.stringify([type, payload]);
              cases.add(key);
              const baseline = {
                sessionId, type, url: caseUrl,
                payload: {
                  detail: { status, durationMs, checks: [{ destination, attempt }] },
                },
              };
              const expected = ['any', 'type', 'session', 'return', 'history'].map(
                (channel) => JSON.stringify({ channel, ...baseline }),
              );
              const bus = new BrowserOpsEventEmitter();
              const actual: string[] = [];
              const observe = (channel: string) => (event: BrowserOpsDrawerEvent) => {
                actual.push(JSON.stringify({
                  channel,
                  sessionId: event.sessionId,
                  type: event.type,
                  url: event.url,
                  payload: event.payload,
                }));
              };
              bus.onAny((event) => {
                if (attempt === 'initial' || attempt === 'resume') event.sessionId = otherSession;
                if (attempt === 'retry' || attempt === 'resume') event.type = 'captcha_detected';
                if (attempt !== 'initial') event.payload.detail = { status: -1, checks: [] };
                if (attempt === 'fallback') throw new Error('synthetic listener fault');
              });
              bus.onAny(observe('any'));
              bus.onType(type, observe('type'));
              bus.onType('captcha_detected', observe('wrong type'));
              bus.onSession(sessionId, observe('session'));
              bus.onSession(otherSession, observe('wrong session'));

              try {
                observe('return')(bus.publish({ sessionId, type, url: caseUrl, payload }));
              } catch {
                actual.push('publish threw');
              }
              for (const event of bus.getRecentEvents(sessionId)) observe('history')(event);
              if (actual.length !== expected.length || actual.some((value, index) => value !== expected[index])) {
                failures.push(`${key}: saw ${actual.length} observations, expected ${expected.length}`);
              }
            }
          }
        }
      }
    }
    console.log(`R8K_CASES=${cases.size}`);
    expect(cases.size).toBe(1024);
    expect(failures.slice(0, 3), `${failures.length} cases diverged from the oracle`).toEqual([]);
  });
});
