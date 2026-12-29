import { describe, expect, it } from 'vitest';
import type { Actor } from '@contracts/identity';
import type { SseEventFrame } from '@contracts/http-sse';
import {
  formatSseResyncDirective,
  type InternalSsePublication,
  SseBus,
  type SseCatchupResult,
} from '@/http/sse-bus';

const emittedAt = '2026-01-02T03:04:05.000Z';
const local = actor('tenant-main', 'operator-main');
const sameTenant = actor(local.tenantId, 'operator-peer');
const sameActor = actor('tenant-other', local.actorId);
const project = 'project-open';

function actor(tenantId: string, actorId: string): Actor {
  return {
    tenantId,
    actorId,
    displayName: 'Synthetic operator',
    role: 'operator',
    allowedProjectIds: ['project-open'],
    active: true,
  };
}

function publication(
  resourceId: string,
  overrides: Partial<InternalSsePublication> = {},
): InternalSsePublication {
  return {
    tenantId: local.tenantId,
    projectId: null,
    eventType: 'work.changed',
    resourceId,
    resourceVersion: 9,
    policyEpoch: 4,
    controlEpoch: 7,
    emittedAt,
    projectForActor: () => ({ authorized: true, authorizedVisibleCount: 3 }),
    ...overrides,
  };
}

function publishFor(bus: SseBus, who: Actor, resourceId: string): void {
  bus.publish(publication(resourceId, {
    tenantId: who.tenantId,
    targetActorId: who.actorId,
  }), [who]);
}

function firstCursor(bus: SseBus, who: Actor): string {
  const [frame] = bus.getActorFrames(who);
  if (!frame) throw new Error('Expected a published frame for the synthetic actor');
  return frame.cursor;
}

function expectedFrame(resourceId: string, seq: number): SseEventFrame {
  return {
    seq,
    cursor: `cur_${local.tenantId}_${local.actorId}_${seq}`,
    eventType: 'work.changed',
    tenantId: local.tenantId,
    resourceId,
    resourceVersion: 9,
    policyEpoch: 4,
    controlEpoch: 7,
    authorizedVisibleCount: 3,
    projectionScope: 'caller_authorized_only',
    emittedAt,
  };
}

function expectResync(
  result: SseCatchupResult,
  who: Actor,
  cursor: string,
  expectedNextSeq: number,
  earliestAvailableSeq: number,
  latestSeq: number,
): void {
  expect(result.gapDetected).toBe(true);
  expect(result.resyncDirective).toEqual({
    gapDetected: true,
    requiresSnapshotReload: true,
    tenantId: who.tenantId,
    actorId: who.actorId,
    lastEventIdReceived: cursor,
    expectedNextSeq,
    earliestAvailableSeq,
    latestSeq,
    emittedAt: expect.any(String),
  });
}

function changeFrame(frame: SseEventFrame): void {
  frame.seq = 999;
  frame.cursor = 'changed-cursor';
  frame.resourceId = 'changed-resource';
  frame.authorizedVisibleCount = 999;
}

describe('R7A SseBus compatibility and regressions', () => {
  it('control: replays local and numeric cursors and preserves retention and ahead rules', () => {
    const bus = new SseBus({ maxHistoryPerActor: 2 });
    publishFor(bus, local, 'first');
    const first = firstCursor(bus, local);
    publishFor(bus, local, 'second');
    publishFor(bus, local, 'third');
    const second = expectedFrame('second', 2);
    const third = expectedFrame('third', 3);
    for (const cursor of [null, '  ']) {
      expect(bus.getCatchupEvents(local, cursor)).toEqual({
        gapDetected: false, resyncDirective: null, frames: [second, third], latestSeq: 3,
      });
    }
    for (const cursor of [first, '  0001  ']) {
      expect(bus.getCatchupEvents(local, cursor)).toEqual({
        gapDetected: false, resyncDirective: null, frames: [second, third], latestSeq: 3,
      });
    }
    expect(bus.getCatchupEvents(local, third.cursor)).toEqual({
      gapDetected: false, resyncDirective: null, frames: [], latestSeq: 3,
    });
    const ahead = bus.getCatchupEvents(local, '4');
    expectResync(ahead, local, '4', 5, 2, 3);
    expect(ahead.frames).toEqual([]);

    publishFor(bus, local, 'fourth');
    const evicted = bus.getCatchupEvents(local, first);
    expectResync(evicted, local, first, 2, 3, 4);
    expect(evicted.frames).toEqual([third, expectedFrame('fourth', 4)]);

    const unambiguous = actor('org_', 'dev-team');
    publishFor(bus, unambiguous, 'first');
    const legacy = firstCursor(bus, unambiguous);
    expect(legacy).toBe('cur_org__dev-team_1');
    publishFor(bus, unambiguous, 'second');
    expect(bus.getCatchupEvents(unambiguous, legacy).frames.map((frame) => frame.seq))
      .toEqual([2]);
  });

  it.each([sameTenant, sameActor])(
    'rejects the real cursor of $tenantId/$actorId with the same sequence',
    (other) => {
      const bus = new SseBus();
      publishFor(bus, other, 'private-source');
      const cursor = firstCursor(bus, other);

      publishFor(bus, local, 'first');
      publishFor(bus, local, 'second');
      const stale = bus.getCatchupEvents(local, cursor);
      expectResync(stale, local, cursor, 1, 1, 2);
      expect(stale.frames).toEqual([expectedFrame('first', 1), expectedFrame('second', 2)]);
      const directive = stale.resyncDirective;
      if (!directive) throw new Error('Expected a snapshot reload directive');
      expect(formatSseResyncDirective(directive))
        .toBe(`event: resync\ndata: ${JSON.stringify(directive)}\n\n`);

      bus.clearActorLog(local.tenantId, local.actorId);
      const empty = bus.getCatchupEvents(local, cursor);
      expectResync(empty, local, cursor, 1, 1, 0);
      expect(empty.frames).toEqual([]);
    },
  );

  it('keeps legal underscore identities with the same legacy spelling in distinct streams', () => {
    const left = actor('org_east', 'ops');
    const right = actor('org', 'east_ops');
    const bus = new SseBus();
    publishFor(bus, left, 'left-first');
    publishFor(bus, right, 'right-first');
    const leftCursor = firstCursor(bus, left);
    const rightCursor = firstCursor(bus, right);
    expect(leftCursor).not.toBe(rightCursor);

    const legacy = 'cur_org_east_ops_1';
    for (const [who, own, foreign] of [
      [left, leftCursor, rightCursor],
      [right, rightCursor, leftCursor],
    ] as const) {
      publishFor(bus, who, 'second');
      const resume = bus.getCatchupEvents(who, own);
      expect(resume.gapDetected).toBe(false);
      expect(resume.frames.map((frame) => frame.resourceId)).toEqual(['second']);

      for (const cursor of [foreign, legacy]) {
        const result = bus.getCatchupEvents(who, cursor);
        expectResync(result, who, cursor, 1, 1, 2);
        expect(result.frames.map((frame) => frame.tenantId)).toEqual([who.tenantId, who.tenantId]);
      }
    }
  });

  it('does not lose a new first frame when reconnecting with a pre-clear cursor', () => {
    const bus = new SseBus();
    publishFor(bus, local, 'before-clear');
    const stale = firstCursor(bus, local);

    bus.clearActorLog(local.tenantId, local.actorId);
    publishFor(bus, local, 'after-clear');

    const result = bus.getCatchupEvents(local, stale);
    expect({
      gapDetected: result.gapDetected,
      resources: result.frames.map((frame) => frame.resourceId),
    }).toEqual({ gapDetected: true, resources: ['after-clear'] });
    expectResync(result, local, stale, 1, 1, 1);
  });

  it('accepts current composite and numeric cursors after clearing and leaves peers alone', () => {
    const bus = new SseBus();
    publishFor(bus, local, 'before-clear');
    const stale = firstCursor(bus, local);
    publishFor(bus, sameTenant, 'peer-first');
    const peerCursor = firstCursor(bus, sameTenant);
    publishFor(bus, sameTenant, 'peer-second');

    bus.clearActorLog(local.tenantId, local.actorId);
    publishFor(bus, local, 'fresh-first');
    const fresh = firstCursor(bus, local);
    expect(fresh).not.toBe(stale);
    expect(bus.getCatchupEvents(local, fresh)).toEqual({
      gapDetected: false, resyncDirective: null, frames: [], latestSeq: 1,
    });

    publishFor(bus, local, 'fresh-second');
    const journal = bus.getActorFrames(local);
    expect(journal.map(({ seq, resourceId }) => [seq, resourceId])).toEqual([
      [1, 'fresh-first'], [2, 'fresh-second'],
    ]);
    for (const cursor of [fresh, ' 0001 ']) {
      expect(bus.getCatchupEvents(local, cursor)).toEqual({
        gapDetected: false, resyncDirective: null, frames: [journal[1]], latestSeq: 2,
      });
    }
    const peerResult = bus.getCatchupEvents(sameTenant, peerCursor);
    expect(peerResult.gapDetected).toBe(false);
    expect(peerResult.frames.map((frame) => frame.resourceId)).toEqual(['peer-second']);
  });

  it('rejects every superseded generation across empty and repeated clears', () => {
    const bus = new SseBus();
    const retired: string[] = [];
    for (const resource of ['first-generation', 'second-generation', 'third-generation']) {
      publishFor(bus, local, resource);
      const current = firstCursor(bus, local);
      expect(retired).not.toContain(current);
      for (const cursor of retired) {
        const result = bus.getCatchupEvents(local, cursor);
        expectResync(result, local, cursor, 1, 1, 1);
        expect(result.frames.map((frame) => frame.resourceId)).toEqual([resource]);
      }

      retired.push(current);
      bus.clearActorLog(local.tenantId, local.actorId);
      bus.clearActorLog(local.tenantId, local.actorId);
      for (const cursor of retired) {
        const empty = bus.getCatchupEvents(local, cursor);
        expectResync(empty, local, cursor, 1, 1, 0);
        expect(empty.frames).toEqual([]);
      }
    }
  });

  it('rejects arbitrary suffixes and malformed cursor spellings', () => {
    const bus = new SseBus();
    publishFor(bus, local, 'first');
    const issued = firstCursor(bus, local);
    for (const cursor of [
      'garbage_1', issued.replace(/1$/, '01'), `${issued}x`, '0', '-1', '1.5',
      '９', '9007199254740992', issued.replace(/1$/, '9007199254740992'),
    ]) {
      const result = bus.getCatchupEvents(local, cursor);
      expectResync(result, local, cursor, 1, 1, 1);
      expect(result.frames).toEqual([expectedFrame('first', 1)]);
    }
  });

  it('contains a throwing subscriber and still delivers to later subscribers and actors', () => {
    const bus = new SseBus();
    const received: SseEventFrame[] = [];
    const peerReceived: SseEventFrame[] = [];
    bus.subscribe(local, () => { throw new Error('synthetic subscriber error'); });
    bus.subscribe(local, (frame) => { received.push(frame); });
    bus.subscribe(sameTenant, (frame) => { peerReceived.push(frame); });
    expect(bus.publish(publication('first'), [])).toEqual({
      published: true, deliveredActorIds: [local.actorId, sameTenant.actorId],
    });
    expect(received).toEqual([expectedFrame('first', 1)]);
    expect(peerReceived.map((frame) => frame.resourceId)).toEqual(['first']);
    expect(bus.getActorFrames(local)).toEqual(received);
  });

  it('contains an async subscriber rejection and keeps the other copies intact', async () => {
    const bus = new SseBus();
    const received: SseEventFrame[] = [];
    bus.subscribe(local, async (frame) => {
      await Promise.resolve();
      changeFrame(frame);
      throw new Error('synthetic rejected subscriber');
    });
    bus.subscribe(local, (frame) => { received.push(frame); });
    publishFor(bus, local, 'first');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(received).toEqual([expectedFrame('first', 1)]);
    expect(bus.getActorFrames(local)).toEqual(received);
  });

  it('isolates subscriber frame mutations from sibling subscribers and the log', () => {
    const bus = new SseBus();
    const received: SseEventFrame[] = [];
    bus.subscribe(local, changeFrame);
    bus.subscribe(local, (frame) => { received.push(frame); });
    publishFor(bus, local, 'first');
    publishFor(bus, local, 'second');
    const frames = [expectedFrame('first', 1), expectedFrame('second', 2)];
    expect(received).toEqual(frames);
    changeFrame(received[0]!);
    expect(bus.getActorFrames(local)).toEqual(frames);
    expect(bus.getCatchupEvents(local, null).frames).toEqual(frames);
  });

  it.each(['history', 'initial', 'invalid', 'valid', 'evicted'] as const)(
    'isolates frame and array mutations from the %s history path',
    (path) => {
      const bus = new SseBus({ maxHistoryPerActor: 2 });
      for (const resource of ['first', 'second', 'third', 'fourth']) {
        publishFor(bus, local, resource);
      }
      const views = {
        history: () => bus.getActorFrames(local),
        initial: () => bus.getCatchupEvents(local, null).frames,
        invalid: () => bus.getCatchupEvents(local, 'invalid').frames,
        valid: () => bus.getCatchupEvents(local, '2').frames,
        evicted: () => bus.getCatchupEvents(local, '1').frames,
      };
      const copy = views[path]();
      expect(copy).toEqual([expectedFrame('third', 3), expectedFrame('fourth', 4)]);
      changeFrame(copy[0]!);
      copy.pop();
      expect(bus.getActorFrames(local)).toEqual([
        expectedFrame('third', 3), expectedFrame('fourth', 4),
      ]);
      expect(bus.getCatchupEvents(local, '3').frames).toEqual([expectedFrame('fourth', 4)]);
    },
  );
});

type PublicationKind = 'visible' | 'denied' | 'wrong-project' | 'target-peer' | 'duplicate';

const plans = [
  ['visible', 'visible'],
  ['visible', 'denied', 'visible', 'wrong-project', 'visible'],
  ['visible', 'target-peer', 'visible', 'duplicate', 'visible', 'visible', 'visible'],
  ['visible', 'visible', 'wrong-project', 'visible', 'visible', 'visible', 'denied',
    'visible', 'visible', 'target-peer', 'visible', 'visible', 'visible'],
] as const satisfies readonly (readonly PublicationKind[])[];

const expectedResources = [
  [0, 1],
  [0, 2, 4],
  [0, 2, 4, 5, 6],
  [0, 1, 3, 4, 5, 7, 8, 10, 11, 12],
] as const;

function matrixPublication(kind: PublicationKind, index: number): InternalSsePublication {
  return publication(`step-${index}`, {
    projectId: kind === 'wrong-project' ? 'project-blocked' : project,
    targetActorId: kind === 'target-peer' ? sameTenant.actorId : null,
    dedupeKey: kind === 'duplicate' ? 'dedupe-0' : `dedupe-${index}`,
    projectForActor: () => ({ authorized: kind !== 'denied', authorizedVisibleCount: 3 }),
  });
}

it('checks 1024 distinct deterministic replay and delivery combinations', () => {
  const cases = new Set<string>();
  const retentions = [2, 3, 5, 8] as const;
  const cursorKinds = ['none', 'latest', 'numeric', 'own', 'peer', 'other-tenant',
    'bad-prefix', 'ahead'] as const;
  const callbackKinds = ['observe', 'mutate', 'throw', 'mutate-and-throw'] as const;

  for (const retention of retentions) {
    for (const [planIndex, plan] of plans.entries()) {
      for (const cursorKind of cursorKinds) {
        for (const callbackKind of callbackKinds) {
          for (const editHistory of [false, true]) {
            const key = JSON.stringify([retention, plan, cursorKind, callbackKind, editHistory]);
            expect(cases.has(key), key).toBe(false);
            cases.add(key);

            const bus = new SseBus({ maxHistoryPerActor: retention });
            publishFor(bus, sameTenant, 'peer-private');
            publishFor(bus, sameActor, 'other-tenant-private');
            const actualLive: SseEventFrame[] = [];
            bus.subscribe(local, (frame) => {
              if (callbackKind === 'mutate' || callbackKind === 'mutate-and-throw') {
                changeFrame(frame);
              }
              if (callbackKind === 'throw' || callbackKind === 'mutate-and-throw') {
                throw new Error('synthetic callback failure');
              }
            });
            bus.subscribe(local, (frame) => { actualLive.push(frame); });

            plan.forEach((kind, index) => {
              const result = bus.publish(matrixPublication(kind, index), [local, sameTenant, sameActor]);
              expect(result.published, key).toBe(kind !== 'duplicate');
            });

            const journal = expectedResources[planIndex]!
              .map((index, offset) => expectedFrame(`step-${index}`, offset + 1));
            const retained = journal.slice(-retention);
            const latest = journal.length;
            const earliest = latest - retained.length + 1;
            const cursor = {
              none: null,
              latest: String(latest),
              numeric: ' 0001 ',
              own: journal[0]!.cursor,
              peer: firstCursor(bus, sameTenant),
              'other-tenant': firstCursor(bus, sameActor),
              'bad-prefix': 'arbitrary_1',
              ahead: String(latest + 2),
            }[cursorKind];

            const history = bus.getActorFrames(local);
            if (editHistory) {
              changeFrame(history[0]!);
              history.reverse();
              history.pop();
            }
            expect(actualLive, key).toEqual(journal);

            const resume = bus.getCatchupEvents(local, cursor);
            expect(resume.latestSeq, key).toBe(latest);
            switch (cursorKind) {
              case 'none':
                expect(resume.resyncDirective, key).toBeNull();
                expect(resume.gapDetected, key).toBe(false);
                expect(resume.frames, key).toEqual(retained);
                break;
              case 'latest':
                expect(resume.resyncDirective, key).toBeNull();
                expect(resume.gapDetected, key).toBe(false);
                expect(resume.frames, key).toEqual([]);
                break;
              case 'numeric':
              case 'own':
                if (earliest > 2) {
                  expectResync(resume, local, cursor!, 2, earliest, latest);
                } else {
                  expect(resume.resyncDirective, key).toBeNull();
                  expect(resume.gapDetected, key).toBe(false);
                }
                expect(resume.frames, key).toEqual(retained.filter((frame) => frame.seq > 1));
                break;
              case 'ahead':
                expectResync(resume, local, cursor!, latest + 3, earliest, latest);
                expect(resume.frames, key).toEqual([]);
                break;
              default:
                expectResync(resume, local, cursor!, 1, earliest, latest);
                expect(resume.frames, key).toEqual(retained);
                break;
            }
            if (editHistory && resume.frames[0]) changeFrame(resume.frames[0]);
            expect(bus.getActorFrames(local), key).toEqual(retained);
          }
        }
      }
    }
  }
  expect(cases.size).toBe(1024);
  console.log(`R7A_CASES=${cases.size}`);
});
