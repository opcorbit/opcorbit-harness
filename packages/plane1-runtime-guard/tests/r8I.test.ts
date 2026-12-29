import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SERIAL_BUCKET_KEY,
  SerialBucketContentionError,
  SerialBucketMutex,
  type SerialBucketAcquireOptions,
  type SerialBucketLease,
} from '../src/serial-bucket-mutex.ts';

function acquireOutcome(mutex: SerialBucketMutex, options: SerialBucketAcquireOptions) {
  return mutex.acquire(options).then(
    (lease) => ({ kind: 'granted' as const, lease }),
    (error: unknown) => ({ kind: 'rejected' as const, error }),
  );
}

function expectAborted(error: unknown, details: Partial<SerialBucketContentionError>) {
  expect(error).toBeInstanceOf(SerialBucketContentionError);
  expect(error).toMatchObject({
    code: 'ERR_SERIAL_BUCKET_BUSY',
    reason: 'queue_aborted',
    ...details,
  });
}

describe('R8I serial bucket cancellation', () => {
  it('normal control: keeps FIFO, busy errors and independent buckets', async () => {
    const mutex = new SerialBucketMutex();
    const first = await mutex.acquire({ holderId: 'first' });
    const second = mutex.acquire({ holderId: 'second', mode: 'queue' });
    const third = mutex.acquire({ holderId: 'third', mode: 'queue' });
    const other = await mutex.acquire({ holderId: 'independent', bucketKey: 'other' });

    await expect(mutex.acquire({ holderId: 'busy' })).rejects.toMatchObject({
      reason: 'busy_rejected',
      holderId: 'first',
      queueDepth: 2,
    });
    expect(mutex.forceRelease('invalid-token', 'invalid')).toBe(false);
    expect(mutex.getState().queuedHolderIds).toEqual(['second', 'third']);

    first.release();
    first.release();
    const secondLease = await second;
    expect(mutex.getState()).toMatchObject({ holderId: 'second', queuedHolderIds: ['third'] });
    expect(mutex.forceRelease(secondLease.leaseToken, 'forced')).toBe(true);
    expect(secondLease.isReleased()).toBe(true);
    const thirdLease = await third;
    expect(mutex.getState().leaseToken).toBe(thirdLease.leaseToken);

    thirdLease.release();
    expect(mutex.getState()).toMatchObject({ locked: false, queueDepth: 0 });
    expect(mutex.getState('other').leaseToken).toBe(other.leaseToken);
    other.release();
    expect(mutex.getState('other').locked).toBe(false);
  });

  it('normal control: times out and removes a queued request before handing off', async () => {
    vi.useFakeTimers();
    try {
      const mutex = new SerialBucketMutex();
      const owner = await mutex.acquire({ holderId: 'owner' });
      const expired = acquireOutcome(mutex, { holderId: 'expired', mode: 'queue', waitTimeoutMs: 5 });
      const waiting = mutex.acquire({ holderId: 'waiting', mode: 'queue' });

      await vi.advanceTimersByTimeAsync(5);
      expect(await expired).toMatchObject({
        kind: 'rejected',
        error: { reason: 'queue_timeout', holderId: 'owner', queueDepth: 1 },
      });
      expect(mutex.getState().queuedHolderIds).toEqual(['waiting']);
      owner.release();
      (await waiting).release();
      expect(mutex.getState().locked).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a pre-aborted request on an idle bucket without granting or creating it', async () => {
    const grants: string[] = [];
    const mutex = new SerialBucketMutex({
      auditSink: (event) => {
        if (event.action === 'acquired') grants.push(event.runId!);
      },
    });

    const attempts = [
      { holderId: 'default-mode' },
      { holderId: 'explicit-reject', bucketKey: 'reject', mode: 'reject' },
      { holderId: 'explicit-queue', bucketKey: 'queue', mode: 'queue' },
    ] satisfies readonly SerialBucketAcquireOptions[];

    for (const attempt of attempts) {
      const bucketKey = attempt.bucketKey ?? DEFAULT_SERIAL_BUCKET_KEY;
      const result = await acquireOutcome(mutex, { ...attempt, signal: AbortSignal.abort() });
      expect(result.kind, attempt.holderId).toBe('rejected');
      if (result.kind === 'rejected') {
        expectAborted(result.error, {
          bucketKey,
          requesterId: attempt.holderId,
          holderId: '',
          holderAcquiredAt: '',
          queueDepth: 0,
        });
      }
      expect(mutex.getState(bucketKey)).toMatchObject({
        locked: false, holderId: null, leaseToken: null, acquiredAt: null, queueDepth: 0,
      });
    }

    expect(Object.keys(mutex.getAllStates())).toEqual([DEFAULT_SERIAL_BUCKET_KEY]);
    expect(grants).toEqual([]);
    const live = await mutex.acquire({ holderId: 'live' });
    expect(grants).toEqual(['live']);
    live.release();
  });

  it('prioritizes pre-abort over both busy modes without changing the holder or queue', async () => {
    const mutex = new SerialBucketMutex();
    const owner = await mutex.acquire({ holderId: 'owner' });
    const waiting = mutex.acquire({ holderId: 'waiting', mode: 'queue' });

    for (const mode of [undefined, 'reject', 'queue'] as const) {
      const result = await acquireOutcome(mutex, {
        holderId: 'cancelled', mode, signal: AbortSignal.abort(),
      });
      expect(result.kind).toBe('rejected');
      if (result.kind === 'rejected') {
        expectAborted(result.error, {
          requesterId: 'cancelled',
          holderId: owner.holderId,
          holderAcquiredAt: owner.acquiredAt,
          queueDepth: 1,
        });
      }
      expect(mutex.getState()).toMatchObject({
        leaseToken: owner.leaseToken, queuedHolderIds: ['waiting'],
      });
    }

    owner.release();
    (await waiting).release();
  });

  it('removes a cancelled queued request immediately and preserves both FIFO neighbors', async () => {
    const controller = new AbortController();
    const mutex = new SerialBucketMutex();
    const owner = await mutex.acquire({ holderId: 'owner' });
    const before = mutex.acquire({ holderId: 'before', mode: 'queue' });
    const cancelled = acquireOutcome(mutex, {
      holderId: 'cancelled', mode: 'queue', signal: controller.signal,
    });
    const after = mutex.acquire({ holderId: 'after', mode: 'queue' });
    expect(mutex.getState().queuedHolderIds).toEqual(['before', 'cancelled', 'after']);

    controller.abort();
    expect(mutex.getState()).toMatchObject({
      leaseToken: owner.leaseToken, queuedHolderIds: ['before', 'after'],
    });
    const result = await cancelled;
    expect(result.kind).toBe('rejected');
    if (result.kind === 'rejected') {
      expectAborted(result.error, { holderId: owner.holderId, queueDepth: 2 });
    }
    owner.release();
    (await before).release();
    (await after).release();
    expect(mutex.getState().locked).toBe(false);
  });

  it('checks cancellation at handoff even when release runs before the waiter abort listener', async () => {
    for (const force of [false, true]) {
      const controller = new AbortController();
      const mutex = new SerialBucketMutex();
      const owner = await mutex.acquire({ holderId: 'owner' });

      // AbortSignal sets aborted before dispatching listeners. The first listener releases.
      controller.signal.addEventListener('abort', () => {
        if (force) mutex.forceRelease(owner.leaseToken, 'handoff');
        else owner.release();
      });

      const cancelled = acquireOutcome(mutex, {
        holderId: 'cancelled', mode: 'queue', signal: controller.signal,
      });
      const live = mutex.acquire({ holderId: 'live', mode: 'queue' });
      controller.abort();
      const result = await cancelled;
      expect(result.kind).toBe('rejected');
      if (result.kind === 'rejected') {
        expectAborted(result.error, { requesterId: 'cancelled', queueDepth: 1 });
      }
      expect(mutex.getState().holderId).toBe('live');
      (await live).release();
      expect(mutex.getState().locked).toBe(false);
    }
  });

  it('rejects a pre-aborted arrival from a release audit callback before handing off to FIFO', async () => {
    const arrivals: ReturnType<typeof acquireOutcome>[] = [];
    const mutex = new SerialBucketMutex({
      auditSink: (event) => {
        if (event.action === 'released' && event.runId === 'owner') {
          arrivals.push(acquireOutcome(mutex, {
            holderId: 'cancelled', signal: AbortSignal.abort(),
          }));
        }
      },
    });

    const owner = await mutex.acquire({ holderId: 'owner' });
    const waiting = mutex.acquire({ holderId: 'waiting', mode: 'queue' });
    owner.release();

    const [result] = await Promise.all(arrivals);
    expect(result?.kind).toBe('rejected');
    if (result?.kind === 'rejected') {
      expectAborted(result.error, { requesterId: 'cancelled', queueDepth: 1 });
    }
    expect(mutex.getState().holderId).toBe('waiting');
    (await waiting).release();
  });

  it('keeps legally granted direct and queued leases when their signal aborts at grant', async () => {
    const directController = new AbortController();
    const queuedController = new AbortController();
    const mutex = new SerialBucketMutex({
      auditSink: (event) => {
        if (event.action === 'acquired' && event.runId === 'direct') directController.abort();
        if (event.action === 'acquired_from_queue' && event.runId === 'queued') queuedController.abort();
      },
    });

    const direct = await mutex.acquire({ holderId: 'direct', signal: directController.signal });
    const queued = mutex.acquire({ holderId: 'queued', mode: 'queue', signal: queuedController.signal });
    const tail = mutex.acquire({ holderId: 'tail', mode: 'queue' });
    expect(directController.signal.aborted).toBe(true);
    expect(direct.isReleased()).toBe(false);
    expect(mutex.getState().leaseToken).toBe(direct.leaseToken);
    direct.release();

    const fromQueue = await queued;
    expect(queuedController.signal.aborted).toBe(true);
    expect(fromQueue.isReleased()).toBe(false);
    expect(mutex.getState()).toMatchObject({
      leaseToken: fromQueue.leaseToken, queuedHolderIds: ['tail'],
    });
    fromQueue.release();
    (await tail).release();
    expect(mutex.getState().locked).toBe(false);
  });

  it('matches an independent FIFO and cancellation oracle for 1024 distinct input schedules', async () => {
    const phases = ['keep', 'pre-abort', 'queue-abort', 'handoff-abort'] as const;
    const signatures = new Set<string>();
    const count = phases.length ** 5;

    for (let index = 0; index < count; index++) {
      const requests = Array.from({ length: 5 }, (_, position) => ({
        holderId: `waiter-${position}`,
        phase: phases[Math.floor(index / phases.length ** position) % phases.length]!,
        controller: new AbortController(),
      }));

      // Expected states derive from cancellation checkpoints, independently of mutex results.
      const admitted = requests.filter(({ phase }) => phase !== 'pre-abort');
      const atRelease = admitted.filter(({ phase }) => phase !== 'queue-abort');
      const survivors = atRelease.filter(({ phase }) => phase !== 'handoff-abort');
      const ids = (entries: typeof requests) => entries.map(({ holderId }) => holderId);
      const expectedOutcomes = requests.map(({ phase }) => phase === 'keep' ? 'granted' : 'queue_aborted');
      const signature = JSON.stringify([ids(admitted), ids(atRelease), ids(survivors), expectedOutcomes]);
      expect(signatures.has(signature), signature).toBe(false);
      signatures.add(signature);

      const grants: string[] = [];
      const mutex = new SerialBucketMutex({
        auditSink: (event) => {
          if (event.action === 'released' && event.runId === 'owner') {
            for (const request of requests) {
              if (request.phase === 'handoff-abort') request.controller.abort();
            }
          }
          if (event.action === 'acquired_from_queue') grants.push(event.runId!);
        },
      });
      const owner = await mutex.acquire({ holderId: 'owner' });
      const outcomes = requests.map(({ holderId, phase, controller }) => {
        if (phase === 'pre-abort') controller.abort();
        return acquireOutcome(mutex, { holderId, mode: 'queue', signal: controller.signal });
      });

      expect(mutex.getState().queuedHolderIds, signature).toEqual(ids(admitted));
      for (const { phase, controller } of requests) {
        if (phase === 'queue-abort') controller.abort();
      }
      expect(mutex.getState().queuedHolderIds, signature).toEqual(ids(atRelease));
      owner.release();

      for (const { holderId } of survivors) {
        const state = mutex.getState();
        expect(state.holderId, signature).toBe(holderId);
        expect(mutex.forceRelease(state.leaseToken!, 'next'), signature).toBe(true);
      }

      const actualOutcomes = (await Promise.all(outcomes)).map((result, position) => {
        const requesterId = requests[position]!.holderId;
        if (result.kind === 'rejected') {
          expectAborted(result.error, { requesterId });
          return 'queue_aborted';
        }
        const lease: SerialBucketLease = result.lease;
        expect(lease.holderId, signature).toBe(requesterId);
        expect(lease.isReleased(), signature).toBe(true);
        return 'granted';
      });

      expect(actualOutcomes, signature).toEqual(expectedOutcomes);
      expect(grants, signature).toEqual(ids(survivors));
      expect(mutex.getState(), signature).toMatchObject({ locked: false, queueDepth: 0 });
    }

    expect(signatures.size).toBe(count);
    console.log(`R8I_CASES=${signatures.size}`);
  });
});
