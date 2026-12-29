import { describe, expect, it } from 'vitest';
import type { SseEventFrame } from '@contracts/http-sse';
import {
  OfflineSyncController,
  type ActiveIdentityScope,
  type AuthoritativeSnapshotReloadResult,
  type ReconciledOperationReceipt,
  type SubmitClientActionInput,
} from '@/client-runtime/offline-sync';
import { ScopedCacheStore } from '@/client-runtime/scoped-cache';

const identity: ActiveIdentityScope = {
  tenantId: 'tenant_demo',
  actorId: 'actor_demo',
  sessionId: 'session_demo',
  deviceId: 'device_demo',
};
const now = new Date('2026-12-28T00:30:00.000Z');
const emptyBatch = { committed: [], stillPendingUnknown: [], clearedRejectedOrNotFound: [] };
const interrupted = new Error('synthetic transport failure');

function deferred<T>() {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve, reject };
}

function setup() {
  const cache = new ScopedCacheStore();
  const controller = new OfflineSyncController({ identity, cacheStore: cache });
  return { controller, cache };
}

function action(operationId: string, overrides: Partial<SubmitClientActionInput> = {}) {
  return {
    operationId,
    idempotencyKey: `idem-${operationId}`,
    paramsHash: 'original',
    resourceId: `resource-${operationId}`,
    intent: 'approve_release',
    ifMatchVersion: 4,
    reservedCents: 250,
    now,
    ...overrides,
  };
}

function register(controller: OfflineSyncController, input: SubmitClientActionInput) {
  const outcome = controller.beginAction(input);
  if (!outcome.allowed) throw new Error(`Registration failed: ${outcome.code}`);
  return outcome.operation;
}

function frame(
  seq: number,
  overrides: Partial<SseEventFrame> = {},
): SseEventFrame {
  return {
    seq,
    cursor: `event-${seq}`,
    tenantId: identity.tenantId,
    eventType: 'work.changed',
    resourceId: 'resource-target',
    resourceVersion: 4,
    policyEpoch: 2,
    controlEpoch: 4,
    authorizedVisibleCount: 1,
    projectionScope: 'caller_authorized_only',
    emittedAt: now.toISOString(),
    ...overrides,
  };
}

function snapshot(
  seq: number,
  resourceVersions: Record<string, number>,
  revoked = false,
): AuthoritativeSnapshotReloadResult {
  return {
    seq,
    cursor: `snapshot-${seq}`,
    resourceVersions,
    policyEpoch: 2,
    controlEpoch: 4,
    revoked,
  };
}

function stale(event: SseEventFrame) {
  return {
    kind: 'deduplicated_or_late',
    reason: 'duplicate_or_stale_seq',
    seq: event.seq,
    resourceId: event.resourceId,
    gapDetected: false,
    fullSnapshotReloaded: false,
  };
}

describe('R6B reconnect and account boundaries', () => {
  it('reconciles the original ID after disconnect and preserves amounts, locks and version floors', async () => {
    const { controller } = setup();
    const pending = register(controller, action('target'));
    const rejected = register(controller, action('reject'));
    const missing = register(controller, action('missing'));
    const zero = register(controller, action('zero'));
    await controller.processSseFrame(frame(3, { resourceVersion: 10 }));
    controller.setNetworkState('offline');
    controller.setNetworkState('online');
    const calls: string[] = [];
    const batch = await controller.reconcilePendingOperations(async (operationId) => {
      calls.push(operationId);
      if (operationId === 'reject') return { operationId, status: 'rejected' };
      if (operationId === 'missing') return { operationId, status: 'not_found' };
      if (operationId === 'zero') {
        return { operationId, status: 'still_pending_unknown', reservedCentsPreserved: 0 };
      }
      return { operationId, status: 'still_pending_unknown' };
    });
    expect(calls).toEqual(['target', 'reject', 'missing', 'zero']);
    expect(batch).toEqual({
      ...emptyBatch,
      stillPendingUnknown: [
        { ...pending, status: 'unknown_pending_reconcile' },
        { ...zero, status: 'unknown_pending_reconcile', reservedCents: 0 },
      ],
      clearedRejectedOrNotFound: ['reject', 'missing'],
    });
    expect(controller.listPendingOperations()).toEqual(batch.stillPendingUnknown);
    expect(controller.beginAction(action('target', { paramsHash: 'different' })))
      .toMatchObject({ allowed: false, code: 'PARAMS_MUTATION_REJECTED' });
    expect(controller.beginAction(action('target')))
      .toMatchObject({ allowed: false, code: 'IDEMPOTENT_REPLAY_ALREADY_PENDING' });
    expect(controller.beginAction(action('fresh', { resourceId: pending.resourceId })))
      .toMatchObject({ allowed: false, code: 'PRIOR_OPERATION_PENDING' });

    const receipt = { operationId: 'target', status: 'committed', decisionId: 'decision' } as const;
    expect(await controller.reconcilePendingOperations(async (operationId) =>
      operationId === 'zero' ? { operationId, status: 'not_found' } : receipt,
    )).toEqual({ ...emptyBatch, committed: [receipt], clearedRejectedOrNotFound: ['zero'] });
    expect(controller.getCommittedDecision('target')).toEqual({
      decisionId: 'decision',
      committedVersion: 5,
    });
    expect(controller.getAppliedResourceVersion(pending.resourceId)).toBe(10);
    expect(controller.listPendingOperations()).toEqual([]);
    for (const record of [rejected, missing, pending, zero]) {
      expect(controller.beginAction(action(record.operationId))).toMatchObject({ allowed: true });
    }
  });

  it('loads a same-identity snapshot and keeps the existing error and revocation outcomes', async () => {
    const { controller, cache } = setup();
    await controller.processSseFrame(frame(3, { resourceVersion: 8 }));
    const load = deferred<AuthoritativeSnapshotReloadResult>();
    controller.setSnapshotLoader(() => load.promise);
    const gap = controller.processSseFrame(frame(7));
    expect(controller.switchIdentity({ ...identity }, now)).toEqual({
      cleared: false, event: null,
    });
    load.resolve(snapshot(8, { 'resource-target': 6, 'resource-other': 5 }));
    expect(await gap).toEqual({
      kind: 'gap_reloaded_snapshot',
      gapDetected: true,
      fullSnapshotReloaded: true,
      expectedSeq: 4,
      receivedSeq: 7,
      syncedSeq: 8,
      syncedCursor: 'snapshot-8',
    });
    expect(controller.getAppliedResourceVersion('resource-target')).toBe(8);
    expect(controller.getAppliedResourceVersion('resource-other')).toBe(5);
    expect(await controller.processSseFrame(frame(8))).toEqual(stale(frame(8)));
    expect(await controller.processSseFrame(frame(9))).toMatchObject({
      kind: 'deduplicated_or_late', reason: 'stale_resource_version',
    });
    controller.setSnapshotLoader(async () => { throw interrupted; });
    await expect(controller.processSseFrame(frame(12))).rejects.toBe(interrupted);
    register(controller, action('target'));
    await expect(controller.reconcilePendingOperations(async () => { throw interrupted; }))
      .rejects.toBe(interrupted);
    expect(controller.listPendingOperations()).toHaveLength(1);
    expect(controller.totalFullSnapshotReloads).toBe(1);

    cache.set({ tenantId: identity.tenantId, opportunityId: 'opp' }, 'state', 'active');
    controller.setSnapshotLoader(async () => snapshot(2, {}, true));
    expect(await controller.processSseFrame(frame(12))).toEqual({
      kind: 'revoked_screen_cleared', reason: 'snapshot_revoked', clearScreen: true,
    });
    expect(controller.currentSseSeq).toBe(0);
    expect(controller.totalScreenClears).toBe(1);
    expect(controller.totalFullSnapshotReloads).toBe(2);
    expect(controller.listPendingOperations()).toEqual([]);
    expect(cache.size).toBe(0);
  });

  it.each(['still_pending_unknown', 'committed', 'rejected', 'not_found'] as const)(
    'ignores a duplicate %s completion after a parallel commit',
    async (status) => {
      const { controller } = setup();
      register(controller, action('target'));
      const slow = deferred<ReconciledOperationReceipt>();
      const older = controller.reconcilePendingOperations(() => slow.promise);
      const winner = { operationId: 'target', status: 'committed', decisionId: 'winner' } as const;
      expect(await controller.reconcilePendingOperations(async () => winner))
        .toEqual({ ...emptyBatch, committed: [winner] });
      slow.resolve({ operationId: 'target', status, committedVersion: 50, decisionId: 'older' });
      expect(await older).toEqual(emptyBatch);
      expect(controller.listPendingOperations()).toEqual([]);
      expect(controller.getCommittedDecision('target')).toEqual({
        decisionId: 'winner', committedVersion: 5,
      });
      expect(controller.getAppliedResourceVersion('resource-target')).toBe(5);
      expect(controller.beginAction(action('new', { resourceId: 'resource-target' })))
        .toMatchObject({ allowed: true });
    },
  );

  it.each(['committed', 'still_pending_unknown', 'rejected', 'not_found'] as const)(
    'ignores a mismatched %s receipt and still reconciles the correct next operation',
    async (status) => {
      const { controller } = setup();
      const first = register(controller, action('target'));
      register(controller, action('sibling'));
      expect(await controller.reconcilePendingOperations(async (operationId) => ({
        operationId: 'sibling',
        status: operationId === 'target' ? status : 'not_found',
        committedVersion: 90,
        decisionId: 'wrong',
        reservedCentsPreserved: 0,
      }))).toEqual({ ...emptyBatch, clearedRejectedOrNotFound: ['sibling'] });
      expect(controller.listPendingOperations()).toEqual([first]);
      expect(controller.getCommittedDecision('target')).toBeUndefined();
      expect(controller.getAppliedResourceVersion(first.resourceId)).toBeUndefined();
      expect(controller.beginAction(action('fresh', { resourceId: first.resourceId })))
        .toMatchObject({ allowed: false, code: 'PRIOR_OPERATION_PENDING' });
    },
  );

  it('keeps an in-flight query eligible while offline and preserves a newer amount when omitted', async () => {
    const { controller } = setup();
    const pending = register(controller, action('target'));
    const slow = deferred<ReconciledOperationReceipt>();
    const older = controller.reconcilePendingOperations(() => slow.promise);
    controller.setNetworkState('host_unreachable');
    controller.setNetworkState('online');
    await controller.reconcilePendingOperations(async (operationId) => ({
      operationId, status: 'still_pending_unknown', reservedCentsPreserved: 73,
    }));
    slow.resolve({ operationId: 'target', status: 'still_pending_unknown' });
    const expected = { ...pending, status: 'unknown_pending_reconcile', reservedCents: 73 };
    expect(await older).toEqual({ ...emptyBatch, stillPendingUnknown: [expected] });
    expect(controller.listPendingOperations()).toEqual([expected]);
  });

  it('skips a batch member replaced during a prior query in the same identity', async () => {
    const { controller } = setup();
    register(controller, action('earlier'));
    const input = action('target');
    register(controller, input);
    const hold = deferred<ReconciledOperationReceipt>();
    const queried: string[] = [];
    const older = controller.reconcilePendingOperations(async (operationId) => {
      queried.push(operationId);
      return operationId === 'earlier' ? hold.promise : { operationId, status: 'rejected' };
    });
    await controller.reconcilePendingOperations(async (operationId) => ({
      operationId, status: operationId === 'earlier' ? 'still_pending_unknown' : 'not_found',
    }));
    const fresh = register(controller, input);
    hold.resolve({ operationId: 'earlier', status: 'rejected' });
    expect(await older).toEqual({ ...emptyBatch, clearedRejectedOrNotFound: ['earlier'] });
    expect(queried).toEqual(['earlier']);
    expect(controller.listPendingOperations()).toEqual([fresh]);
  });

  it('does not delete an identical same-ID replacement while the original query is in flight', async () => {
    const { controller } = setup();
    const input = action('target');
    register(controller, input);
    const hold = deferred<ReconciledOperationReceipt>();
    const older = controller.reconcilePendingOperations(() => hold.promise);
    await controller.reconcilePendingOperations(async (operationId) => ({
      operationId, status: 'not_found',
    }));
    const fresh = register(controller, input);
    hold.resolve({ operationId: input.operationId, status: 'rejected' });
    expect(await older).toEqual(emptyBatch);
    expect(controller.listPendingOperations()).toEqual([fresh]);
    expect(controller.beginAction(action('new', { resourceId: fresh.resourceId })))
      .toMatchObject({ allowed: false, code: 'PRIOR_OPERATION_PENDING' });
  });

  it.each(['loaded', 'revoked', 'transport-error'] as const)(
    'ignores a %s gap result after switching session while the loader waits',
    async (delivery) => {
      const { controller, cache } = setup();
      await controller.processSseFrame(frame(4));
      const slow = deferred<AuthoritativeSnapshotReloadResult>();
      controller.setSnapshotLoader(() => slow.promise);
      const gap = frame(8);
      const older = controller.processSseFrame(gap);
      controller.switchIdentity({ ...identity, sessionId: 'session_new' }, now);
      const pending = register(controller, action('target'));
      const scope = { tenantId: identity.tenantId, opportunityId: 'opp' };
      cache.set(scope, 'panel', 'new');
      await controller.processSseFrame(frame(3, { resourceVersion: 7 }));
      if (delivery === 'transport-error') slow.reject(interrupted);
      else slow.resolve(snapshot(9, { 'resource-target': 99 }, delivery === 'revoked'));
      expect(await older).toEqual(stale(gap));
      expect(controller.totalFullSnapshotReloads).toBe(0);
      expect(controller.totalScreenClears).toBe(1);
      expect(controller.currentSseSeq).toBe(3);
      expect(controller.getAppliedResourceVersion('resource-target')).toBe(7);
      expect(controller.listPendingOperations()).toEqual([pending]);
      expect(cache.get(scope, 'panel')).toBe('new');
    },
  );

  it('keeps same-identity SSE progress when gap snapshots complete out of order', async () => {
    const { controller } = setup();
    await controller.processSseFrame(frame(3));
    const slow = deferred<AuthoritativeSnapshotReloadResult>();
    controller.setSnapshotLoader(() => slow.promise);
    const gap = frame(5);
    const older = controller.processSseFrame(gap);
    controller.setSnapshotLoader(async () => snapshot(9, { 'resource-target': 8 }));
    expect(await controller.processSseFrame(frame(8))).toMatchObject({
      kind: 'gap_reloaded_snapshot', syncedSeq: 9,
    });
    slow.resolve(snapshot(6, { 'resource-old': 12 }));
    expect(await older).toEqual(stale(gap));
    expect(controller.currentSseSeq).toBe(9);
    expect(controller.totalFullSnapshotReloads).toBe(1);
    expect(controller.getAppliedResourceVersion('resource-old')).toBeUndefined();
  });
});

const boundaries = [
  'actor', 'tenant', 'session', 'clear', 'explicit-revoke',
  'sse-revoke', 'switch-back', 'foreign-frame',
] as const;
type Boundary = typeof boundaries[number];

async function crossBoundary(controller: OfflineSyncController, boundary: Boundary) {
  switch (boundary) {
    case 'actor':
      expect(controller.switchIdentity({ ...identity, actorId: 'actor_next' }, now).cleared)
        .toBe(true);
      break;
    case 'tenant':
      expect(controller.switchIdentity({ ...identity, tenantId: 'tenant_next' }, now).cleared)
        .toBe(true);
      break;
    case 'session':
      expect(controller.switchIdentity({ ...identity, sessionId: 'session_next' }, now).cleared)
        .toBe(true);
      break;
    case 'clear':
      controller.clearScreenAndWipeCache('manual', now);
      break;
    case 'explicit-revoke':
      controller.handleRevocation('device_unbound', now);
      break;
    case 'sse-revoke':
      expect(await controller.processSseFrame(frame(1, { eventType: 'session.revoked' })))
        .toMatchObject({ kind: 'revoked_screen_cleared', reason: 'sse_session_revoked' });
      break;
    case 'switch-back':
      expect(controller.switchIdentity({ ...identity, actorId: 'actor_next' }, now).cleared)
        .toBe(true);
      expect(controller.switchIdentity(identity, now).cleared).toBe(true);
      break;
    case 'foreign-frame':
      expect(await controller.processSseFrame(frame(1, { tenantId: 'tenant_foreign' })))
        .toMatchObject({ kind: 'revoked_screen_cleared' });
      break;
  }
  expect(controller.currentIdentity).toEqual({
    ...identity,
    ...(boundary === 'actor' && { actorId: 'actor_next' }),
    ...(boundary === 'tenant' && { tenantId: 'tenant_next' }),
    ...(boundary === 'session' && { sessionId: 'session_next' }),
  });
  expect(controller.totalScreenClears).toBe(boundary === 'switch-back' ? 2 : 1);
}

const receiptDeliveries = [
  { status: 'committed', committedVersion: 99, decisionId: 'old' },
  { status: 'committed', decisionId: 'old' },
  { status: 'still_pending_unknown' },
  { status: 'still_pending_unknown', reservedCentsPreserved: 0 },
  { status: 'still_pending_unknown', reservedCentsPreserved: 777 },
  { status: 'rejected' },
  { status: 'not_found' },
  'transport-error',
] as const;
const newReservation = [0, 310] as const;
const orders = ['new-first', 'old-first'] as const;
const layouts = ['same-registration-key', 'different-registration-key'] as const;
const versionProfiles = [
  { ifMatchVersion: 3, committedVersion: 7, expectedDecisionVersion: 7, expectedVersion: 11 },
  { ifMatchVersion: 14, expectedDecisionVersion: 15, expectedVersion: 15 },
] as const;
const batches = ['single', 'prefix-and-tail'] as const;
const snapshotDeliveries = ['loaded', 'revoked', 'transport-error'] as const;
const gaps = [
  { start: 2, frame: 5, oldSnapshot: 6, freshSnapshot: 7 },
  { start: 9, frame: 16, oldSnapshot: 18, freshSnapshot: 19 },
] as const;

function* scenarios() {
  for (const boundary of boundaries) {
    for (const delivery of receiptDeliveries) {
      for (const order of orders) {
        for (const layout of layouts) {
          for (const reservedCents of newReservation) {
            for (const version of versionProfiles) {
              for (const batch of batches) {
                yield { kind: 'receipt', boundary, delivery, order, layout, reservedCents, version, batch } as const;
              }
            }
          }
        }
      }
    }
    for (const delivery of snapshotDeliveries) {
      for (const order of orders) {
        for (const gap of gaps) {
          for (const reservation of newReservation) {
            yield { kind: 'snapshot', boundary, delivery, order, gap, reservation } as const;
          }
        }
      }
    }
  }
}

type Scenario = ReturnType<typeof scenarios> extends Generator<infer T> ? T : never;

async function runReceiptScenario(scenario: Extract<Scenario, { kind: 'receipt' }>) {
  const { controller, cache } = setup();
  const oldScope = { tenantId: identity.tenantId, opportunityId: 'opp' };
  cache.set(oldScope, 'old', 'old-cache');
  const oldInput = action('target');
  if (scenario.batch === 'prefix-and-tail') register(controller, action('prefix'));
  register(controller, oldInput);
  if (scenario.batch === 'prefix-and-tail') register(controller, action('tail'));

  const slow = deferred<ReconciledOperationReceipt>();
  const started = deferred<void>();
  const queried: string[] = [];
  const older = controller.reconcilePendingOperations(async (operationId) => {
    queried.push(operationId);
    if (operationId === 'target') {
      started.resolve();
      return slow.promise;
    }
    return { operationId, status: 'committed', decisionId: 'old-prefix' };
  });
  await started.promise;
  if (scenario.batch === 'prefix-and-tail') {
    expect(controller.getCommittedDecision('prefix')?.decisionId).toBe('old-prefix');
  }
  await crossBoundary(controller, scenario.boundary);

  const newId = scenario.layout === 'same-registration-key' ? 'target' : 'next';
  const next = register(controller, action(newId, {
    paramsHash: 'new-parameters',
    reservedCents: scenario.reservedCents,
    ifMatchVersion: scenario.version.ifMatchVersion,
  }));
  expect(next).toMatchObject({
    operationId: newId,
    status: 'pending',
    reservedCents: scenario.reservedCents,
    ifMatchVersion: scenario.version.ifMatchVersion,
  });
  const expectedPending = { ...next };
  const newScope = { ...oldScope, tenantId: controller.currentIdentity.tenantId };
  cache.set(newScope, 'new', 'new-cache');
  await controller.processSseFrame(frame(3, {
    tenantId: newScope.tenantId, resourceId: next.resourceId, resourceVersion: 11,
  }));
  const receipt: ReconciledOperationReceipt = {
    operationId: newId, status: 'committed', decisionId: 'fresh',
    ...('committedVersion' in scenario.version
      ? { committedVersion: scenario.version.committedVersion }
      : {}),
  };
  const finishNew = async () => {
    const requests: string[] = [];
    expect(await controller.reconcilePendingOperations(async (operationId) => {
      requests.push(operationId);
      return receipt;
    })).toEqual({ ...emptyBatch, committed: [receipt] });
    expect(requests).toEqual([newId]);
  };
  if (scenario.order === 'new-first') await finishNew();
  if (scenario.delivery === 'transport-error') slow.reject(interrupted);
  else slow.resolve({ operationId: 'target', ...scenario.delivery });

  expect(await older).toEqual(emptyBatch);
  expect(queried).toEqual(scenario.batch === 'single' ? ['target'] : ['prefix', 'target']);
  expect(controller.listPendingOperations()).toEqual(
    scenario.order === 'old-first' ? [expectedPending] : [],
  );
  if (scenario.order === 'old-first') {
    expect(controller.getAppliedResourceVersion(next.resourceId)).toBe(11);
    expect(controller.getCommittedDecision(newId)).toBeUndefined();
    expect(controller.beginAction(action('fresh', { resourceId: next.resourceId })))
      .toMatchObject({ allowed: false, code: 'PRIOR_OPERATION_PENDING', blockingOperationId: newId });
    await finishNew();
  }
  expect(controller.listPendingOperations()).toEqual([]);
  expect(controller.getCommittedDecision('prefix')).toBeUndefined();
  expect(controller.getCommittedDecision('tail')).toBeUndefined();
  expect(controller.getCommittedDecision(newId)).toEqual({
    decisionId: 'fresh', committedVersion: scenario.version.expectedDecisionVersion,
  });
  expect(controller.getAppliedResourceVersion(next.resourceId)).toBe(scenario.version.expectedVersion);
  if (newId !== 'target') {
    expect(controller.getAppliedResourceVersion(oldInput.resourceId)).toBeUndefined();
    expect(controller.getCommittedDecision('target')).toBeUndefined();
  }
  expect(cache.get(oldScope, 'old')).toBeUndefined();
  expect(cache.get(newScope, 'new')).toBe('new-cache');
  expect(controller.currentSseSeq).toBe(3);
}

async function runSnapshotScenario(scenario: Extract<Scenario, { kind: 'snapshot' }>) {
  const { controller, cache } = setup();
  const { gap } = scenario;
  await controller.processSseFrame(frame(gap.start));
  const previous = deferred<AuthoritativeSnapshotReloadResult>();
  controller.setSnapshotLoader(() => previous.promise);
  const oldFrame = frame(gap.frame);
  const older = controller.processSseFrame(oldFrame);
  await crossBoundary(controller, scenario.boundary);

  const scope = { tenantId: controller.currentIdentity.tenantId, opportunityId: 'opp' };
  cache.set(scope, 'panel', 'new-cache');
  const pending = register(controller, action('target', { reservedCents: scenario.reservation }));
  const expectedPending = { ...pending, status: 'pending', reservedCents: scenario.reservation };
  const clearCount = controller.totalScreenClears;
  await controller.processSseFrame(frame(gap.start, { tenantId: scope.tenantId, resourceVersion: 10 }));

  const fresh = deferred<AuthoritativeSnapshotReloadResult>();
  controller.setSnapshotLoader(() => fresh.promise);
  const newer = controller.processSseFrame(frame(gap.frame, { tenantId: scope.tenantId }));
  const finishNew = async () => {
    fresh.resolve(snapshot(gap.freshSnapshot, { 'resource-target': 12 }));
    expect(await newer).toEqual({
      kind: 'gap_reloaded_snapshot', gapDetected: true, fullSnapshotReloaded: true,
      expectedSeq: gap.start + 1, receivedSeq: gap.frame,
      syncedSeq: gap.freshSnapshot, syncedCursor: `snapshot-${gap.freshSnapshot}`,
    });
  };
  if (scenario.order === 'new-first') await finishNew();
  if (scenario.delivery === 'transport-error') previous.reject(interrupted);
  else previous.resolve(snapshot(gap.oldSnapshot, {
    'resource-target': 99, 'resource-old': 90,
  }, scenario.delivery === 'revoked'));

  expect(await older).toEqual(stale(oldFrame));
  if (scenario.order === 'old-first') {
    expect(controller.totalFullSnapshotReloads).toBe(0);
    expect(controller.currentSseSeq).toBe(gap.start);
    expect(controller.getAppliedResourceVersion('resource-target')).toBe(10);
    await finishNew();
  }
  expect(controller.totalFullSnapshotReloads).toBe(1);
  expect(controller.currentSseSeq).toBe(gap.freshSnapshot);
  expect(controller.getAppliedResourceVersion('resource-target')).toBe(12);
  expect(controller.getAppliedResourceVersion('resource-old')).toBeUndefined();
  expect(controller.totalScreenClears).toBe(clearCount);
  expect(controller.listPendingOperations()).toEqual([expectedPending]);
  expect(cache.get(scope, 'panel')).toBe('new-cache');
}

it('checks every deterministic receipt and snapshot business scenario', async () => {
  const seen = new Set<string>();
  let completed = 0;
  for (const scenario of scenarios()) {
    const key = JSON.stringify(scenario.kind === 'receipt'
      ? { ...scenario, version: {
          ifMatchVersion: scenario.version.ifMatchVersion,
          committedVersion: 'committedVersion' in scenario.version
            ? scenario.version.committedVersion
            : undefined,
        } }
      : scenario);
    expect(seen.has(key), `duplicate scenario ${key}`).toBe(false);
    seen.add(key);
    try {
      if (scenario.kind === 'receipt') await runReceiptScenario(scenario);
      else await runSnapshotScenario(scenario);
    } catch (error) {
      throw new Error(`R6B matrix scenario: ${key}`, { cause: error });
    }
    completed += 1;
  }
  expect(completed).toBe(2048 + 192);
  expect(seen.size).toBe(completed);
  console.log(`R6B_CASES=${completed}`);
}, 60_000);

describe('R6B v2 gap snapshot admission', () => {
  it('keeps the first applied snapshot when parallel gaps return the same sequence', async () => {
    const { controller } = setup();
    await controller.processSseFrame(frame(1));
    const first = deferred<AuthoritativeSnapshotReloadResult>();
    const second = deferred<AuthoritativeSnapshotReloadResult>();
    controller.setSnapshotLoader(() => first.promise);
    const oldGap = frame(5);
    const older = controller.processSseFrame(oldGap);
    controller.setSnapshotLoader(() => second.promise);
    const newer = controller.processSseFrame(frame(8));

    second.resolve({
      ...snapshot(12, { 'resource-target': 16 }),
      cursor: 'cursor-newer',
    });
    expect(await newer).toEqual({
      kind: 'gap_reloaded_snapshot', gapDetected: true, fullSnapshotReloaded: true,
      expectedSeq: 2, receivedSeq: 8, syncedSeq: 12, syncedCursor: 'cursor-newer',
    });
    first.resolve({
      ...snapshot(12, { 'resource-target': 100, 'resource-old': 110 }),
      cursor: 'cursor-older',
    });

    expect({
      result: await older,
      sequence: controller.currentSseSeq,
      version: controller.getAppliedResourceVersion('resource-target'),
      oldOnlyVersion: controller.getAppliedResourceVersion('resource-old'),
      reloads: controller.totalFullSnapshotReloads,
    }).toEqual({
      result: stale(oldGap), sequence: 12, version: 16, oldOnlyVersion: undefined, reloads: 1,
    });
    expect(await controller.processSseFrame(frame(13, { resourceVersion: 17 })))
      .toMatchObject({ kind: 'applied' });
  });

  const candidate = snapshot(8, { 'resource-target': 999, 'resource-partial': 777 });
  const invalidVersions = (version: unknown) => ({
    ...candidate.resourceVersions,
    'resource-invalid': version,
  });

  it.each([
    ['fractional sequence 4.5', { ...candidate, seq: 4.5 }],
    ['zero sequence', { ...candidate, seq: 0 }],
    ['negative sequence', { ...candidate, seq: -1 }],
    ['NaN sequence', { ...candidate, seq: NaN }],
    ['infinite sequence', { ...candidate, seq: Infinity }],
    ['unsafe sequence', { ...candidate, seq: Number.MAX_SAFE_INTEGER + 1 }],
    ['nonnumeric sequence', { ...candidate, seq: '8' }],
    ['empty cursor', { ...candidate, cursor: '' }],
    ['blank cursor', { ...candidate, cursor: ' \t\n ' }],
    ['nonstrings as cursors', { ...candidate, cursor: 8 }],
    ['missing resource map', { ...candidate, resourceVersions: undefined }],
    ['array resource map', { ...candidate, resourceVersions: [99] }],
    ['negative resource version', { ...candidate, resourceVersions: invalidVersions(-1) }],
    ['fractional resource version', { ...candidate, resourceVersions: invalidVersions(9.5) }],
    ['NaN resource version', { ...candidate, resourceVersions: invalidVersions(NaN) }],
    ['infinite resource version', { ...candidate, resourceVersions: invalidVersions(Infinity) }],
    ['unsafe resource version', {
      ...candidate,
      resourceVersions: invalidVersions(Number.MAX_SAFE_INTEGER + 1),
    }],
    ['nonnumeric resource version', { ...candidate, resourceVersions: invalidVersions('900') }],
    ['invalid version under a special own key', {
      ...candidate,
      resourceVersions: { ...candidate.resourceVersions, ['__proto__']: -9 },
    }],
    ['negative policy epoch', { ...candidate, policyEpoch: -1 }],
    ['fractional control epoch', { ...candidate, controlEpoch: 4.5 }],
    ['truthy nonboolean revocation', { ...candidate, revoked: 'true' }],
    ['missing snapshot', null],
  ] as const)('rejects %s before applying any snapshot data', async (_label, invalid) => {
    const { controller, cache } = setup();
    await controller.processSseFrame(frame(2, { resourceVersion: 7 }));
    const pending = register(controller, action('target'));
    const scope = { tenantId: identity.tenantId, opportunityId: 'opp' };
    cache.set(scope, 'panel', 'active');
    const gap = frame(4);

    // Model the runtime output of a loader deserializing a malformed response.
    controller.setSnapshotLoader(async () => invalid as AuthoritativeSnapshotReloadResult);
    expect({
      result: await controller.processSseFrame(gap),
      sequence: controller.currentSseSeq,
      version: controller.getAppliedResourceVersion('resource-target'),
      partialVersion: controller.getAppliedResourceVersion('resource-partial'),
      invalidVersion: controller.getAppliedResourceVersion('resource-invalid'),
      specialVersion: controller.getAppliedResourceVersion('__proto__'),
      reloads: controller.totalFullSnapshotReloads,
      clears: controller.totalScreenClears,
    }).toEqual({
      result: stale(gap), sequence: 2, version: 7, partialVersion: undefined,
      invalidVersion: undefined, specialVersion: undefined, reloads: 0, clears: 0,
    });
    expect(controller.listPendingOperations()).toEqual([pending]);
    expect(cache.get(scope, 'panel')).toBe('active');

    controller.setSnapshotLoader(async () => ({
      ...snapshot(8, { 'resource-target': 9, 'resource-zero': 0 }),
      cursor: 'opaque cursor ',
    }));
    expect(await controller.processSseFrame(gap)).toEqual({
      kind: 'gap_reloaded_snapshot', gapDetected: true, fullSnapshotReloaded: true,
      expectedSeq: 3, receivedSeq: 4, syncedSeq: 8, syncedCursor: 'opaque cursor ',
    });
    expect(controller.getAppliedResourceVersion('resource-target')).toBe(9);
    expect(controller.getAppliedResourceVersion('resource-zero')).toBe(0);
    expect(controller.totalFullSnapshotReloads).toBe(1);
  });

  it('retains valid resource versions on a record with a special own key', async () => {
    const { controller } = setup();
    await controller.processSseFrame(frame(2));
    controller.setSnapshotLoader(async () => snapshot(8, { ['__proto__']: 3 }));
    expect(await controller.processSseFrame(frame(4))).toMatchObject({
      kind: 'gap_reloaded_snapshot', syncedSeq: 8,
    });
    expect(controller.getAppliedResourceVersion('__proto__')).toBe(3);
    expect(controller.totalFullSnapshotReloads).toBe(1);
  });

  it.each(['current', 'earlier'] as const)(
    'prioritizes explicit revocation from the %s generation according to scope',
    async (generation) => {
      const { controller, cache } = setup();
      await controller.processSseFrame(frame(2));
      const response = deferred<AuthoritativeSnapshotReloadResult>();
      controller.setSnapshotLoader(() => response.promise);
      const gap = frame(4);
      const result = controller.processSseFrame(gap);

      if (generation === 'earlier') {
        controller.switchIdentity({ ...identity, sessionId: 'session_next' }, now);
        await controller.processSseFrame(frame(6, { resourceVersion: 11 }));
      }
      const pending = register(controller, action('target'));
      const scope = { tenantId: identity.tenantId, opportunityId: 'opp' };
      cache.set(scope, 'panel', 'active');
      response.resolve({
        ...snapshot(2, { 'resource-target': Infinity }, true),
        cursor: '',
      });

      if (generation === 'earlier') {
        expect(await result).toEqual(stale(gap));
        expect(controller.currentSseSeq).toBe(6);
        expect(controller.getAppliedResourceVersion('resource-target')).toBe(11);
        expect(controller.totalFullSnapshotReloads).toBe(0);
        expect(controller.listPendingOperations()).toEqual([pending]);
        expect(cache.get(scope, 'panel')).toBe('active');
      } else {
        expect(await result).toEqual({
          kind: 'revoked_screen_cleared', reason: 'snapshot_revoked', clearScreen: true,
        });
        expect(controller.currentSseSeq).toBe(0);
        expect(controller.getAppliedResourceVersion('resource-target')).toBeUndefined();
        expect(controller.totalFullSnapshotReloads).toBe(1);
        expect(controller.listPendingOperations()).toEqual([]);
        expect(cache.size).toBe(0);
      }
      expect(controller.totalScreenClears).toBe(1);
    },
  );
});
