import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  MissedRunRecoveryEngine,
  type MissedRunRecoveryInput,
  type MissedRunRecoveryResult,
  type RecoveryExecutionHooks,
  type RecoveryTriggerDeviceKind,
} from '@/dispatch/missed-run-recovery-d4a';

type Execute = NonNullable<RecoveryExecutionHooks['executeRecoveryRun']>;
type Execution = Awaited<ReturnType<Execute>>;
type Recovery = Promise<MissedRunRecoveryResult>;

const now = '2026-12-29T07:00:00.000Z';
const tenantId = 'tenant_r6d';
const artifact = {
  artifactId: 'artifact_r6d',
  artifactDigestSha256: 'a'.repeat(64),
  generatedAt: now,
};
const withArtifact: Execution = { runId: 'synthetic_execution', artifact, inferenceCallsMade: 2 };
const withoutArtifact: Execution = { runId: 'synthetic_execution', inferenceCallsMade: 0 };

function request(overrides: Partial<MissedRunRecoveryInput> = {}): MissedRunRecoveryInput {
  return {
    checkpointId: 'checkpoint_r6d',
    tenantId,
    jobId: 'job_r6d',
    originalRunId: 'run_primary',
    timezone: 'Etc/UTC',
    scheduledLocalWallClock: '2026-01-01T00:00:00',
    priorStatus: 'confirmed_missed',
    decision: 'reauthorize_run_once',
    reauthorization: { actorId: 'approver_r6d', authorizedAt: now },
    triggerDeviceId: 'device_primary',
    triggerDeviceKind: 'mac_web',
    nowIso: now,
    ...overrides,
  };
}

const sameRunOnly = { scheduledLocalWallClock: '2026-01-01T00:00:01' };
const sameSlotOnly = { originalRunId: 'run_alternate', checkpointId: 'checkpoint_alternate' };
const overlaps = [
  { axis: 'run', overrides: sameRunOnly },
  { axis: 'slot', overrides: sameSlotOnly },
] as const;

function contender(overrides: Partial<MissedRunRecoveryInput> = {}): MissedRunRecoveryInput {
  return request({ triggerDeviceId: 'device_contender', triggerDeviceKind: 'iphone_safari', ...overrides });
}

describe('US-160 recovery claim ownership', () => {
  it('control: joins asynchronous Mac and iPhone requests, commits once and deduplicates notification replay', async () => {
    const engine = new MissedRunRecoveryEngine();
    const gate = Promise.withResolvers<Execution>();
    const execute = vi.fn<Execute>(() => gate.promise);
    const deliverNotification = vi.fn(async () => {});
    const hooks = { executeRecoveryRun: execute, deliverNotification };
    const primary = request({ redeliverNotification: true });
    const follower = contender({ redeliverNotification: true });
    const owner = engine.recoverMissedRun(primary, hooks);
    const peer = engine.recoverMissedRun(follower, hooks);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(engine.getCheckpoint(tenantId, primary.originalRunId)).toBeNull();

    gate.resolve(withArtifact);
    const [executed, joined] = await Promise.all([owner, peer]);
    const replayed = await engine.recoverMissedRun(follower, hooks);
    expect(executed).toMatchObject({
      executedByThisCall: true, dispatchedNewRun: true, inferenceCallsMade: 2,
      artifact, notificationRedelivered: true, notificationDeduplicated: false,
    });
    for (const duplicate of [joined, replayed]) {
      expect(duplicate).toMatchObject({
        checkpoint: executed.checkpoint, winnerDeviceId: primary.triggerDeviceId, artifact,
        actionOutcome: 'deduped_concurrent_or_replay', executedByThisCall: false,
        dispatchedNewRun: false, inferenceCallsMade: 0, notificationRedelivered: false,
        notificationDeduplicated: true,
      });
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(deliverNotification).toHaveBeenCalledExactlyOnceWith({
      tenantId, originalRunId: primary.originalRunId,
      notificationDedupKey: 'notify:run_primary', artifactId: artifact.artifactId,
    });
    expect(engine.getTenantVersion(tenantId)).toBe(1);
  });

  it.each(overlaps)('joins synchronous reentry sharing only the $axis key', async ({ overrides }) => {
    const engine = new MissedRunRecoveryEngine();
    const primary = request();
    const alternate = contender(overrides);
    const followerHook = vi.fn<Execute>(async () => withoutArtifact);
    const followers: Recovery[] = [];
    const ownerHook = vi.fn<Execute>(() => {
      followers.push(engine.recoverMissedRun(alternate, { executeRecoveryRun: followerHook }));
      return Promise.resolve(withArtifact);
    });

    const executed = await engine.recoverMissedRun(primary, { executeRecoveryRun: ownerHook });
    const joined = await Promise.all(followers);
    expect(ownerHook).toHaveBeenCalledTimes(1);
    expect(followerHook).toHaveBeenCalledTimes(0);
    expect(executed).toMatchObject({
      executedByThisCall: true, winnerDeviceId: primary.triggerDeviceId, artifact,
    });
    expect(joined).toMatchObject([{
      checkpoint: executed.checkpoint, winnerDeviceId: primary.triggerDeviceId, artifact,
      executedByThisCall: false, dispatchedNewRun: false, inferenceCallsMade: 0, deduplicated: true,
    }]);
    expect(engine.listClosedHistoricalBatches(tenantId)).toHaveLength(1);
  });

  it.each(overlaps)('releases the $axis key after a synchronous throw and requires fresh explicit authorisation', async ({ overrides }) => {
    const engine = new MissedRunRecoveryEngine();
    const error = new Error('synthetic synchronous dispatch failure');
    const failedHook = vi.fn<Execute>(() => { throw error; });
    const retryHook = vi.fn<Execute>(async () => withArtifact);
    const retry = contender(overrides);

    await expect(engine.recoverMissedRun(request(), { executeRecoveryRun: failedHook })).rejects.toBe(error);
    expect(failedHook).toHaveBeenCalledTimes(1);
    expect(engine.listCheckpoints(tenantId)).toEqual([]);
    expect(engine.listClosedHistoricalBatches(tenantId)).toEqual([]);
    expect(engine.getTenantVersion(tenantId)).toBe(0);
    await expect(engine.recoverMissedRun(
      { ...retry, reauthorization: undefined },
      { executeRecoveryRun: retryHook },
    )).rejects.toMatchObject({ code: 'REAUTHORIZATION_REQUIRED', httpStatus: 409 });
    expect(retryHook).toHaveBeenCalledTimes(0);

    await expect(engine.recoverMissedRun(retry, { executeRecoveryRun: retryHook })).resolves.toMatchObject({
      executedByThisCall: true, dispatchedNewRun: true, winnerDeviceId: retry.triggerDeviceId,
      checkpoint: { originalRunId: retry.originalRunId, executionCount: 1 },
    });
    expect(failedHook).toHaveBeenCalledTimes(1);
    expect(retryHook).toHaveBeenCalledTimes(1);
  });

  it('shares a synchronous failure with callers that reentered before it threw and never dispatches a waiter', async () => {
    const engine = new MissedRunRecoveryEngine();
    const error = new Error('synthetic reentrant dispatch failure');
    const followerHook = vi.fn<Execute>(async () => withArtifact);
    const followers: Recovery[] = [];
    const ownerHook = vi.fn<Execute>(() => {
      for (const { overrides } of overlaps) {
        followers.push(engine.recoverMissedRun(contender(overrides), { executeRecoveryRun: followerHook }));
      }
      throw error;
    });

    const owner = engine.recoverMissedRun(request(), { executeRecoveryRun: ownerHook });
    expect(await Promise.allSettled([owner, ...followers])).toEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ]);
    expect(ownerHook).toHaveBeenCalledTimes(1);
    expect(followerHook).toHaveBeenCalledTimes(0);
    expect(engine.listCheckpoints(tenantId)).toEqual([]);
  });

  it.each(['execution rejection', 'notification completion'] as const)(
    'keeps both replacement keys when a claim predating reset settles by %s',
    async (settlement) => {
      const engine = new MissedRunRecoveryEngine();
      const oldExecution = Promise.withResolvers<Execution>();
      const notificationStarted = Promise.withResolvers<void>();
      const oldNotification = Promise.withResolvers<void>();
      const first = engine.recoverMissedRun(request({ redeliverNotification: true }), {
        executeRecoveryRun: () => oldExecution.promise,
        deliverNotification: () => {
          notificationStarted.resolve();
          return oldNotification.promise;
        },
      });
      const firstResult = Promise.allSettled([first]);
      if (settlement === 'notification completion') {
        oldExecution.resolve(withArtifact);
        await notificationStarted.promise;
      }
      engine.reset();

      const replacementGate = Promise.withResolvers<Execution>();
      const replacementRequest = contender();
      const replacement = engine.recoverMissedRun(replacementRequest, {
        executeRecoveryRun: () => replacementGate.promise,
      });
      if (settlement === 'execution rejection') {
        const failure = new Error('synthetic old claim failure');
        oldExecution.reject(failure);
        expect(await firstResult).toEqual([{ status: 'rejected', reason: failure }]);
      } else {
        oldNotification.resolve();
        expect(await firstResult).toMatchObject([{ status: 'fulfilled', value: { executedByThisCall: true } }]);
      }

      const unexpected = vi.fn<Execute>(async () => withArtifact);
      const peers = overlaps.map(({ overrides }) => engine.recoverMissedRun(
        request(overrides), { executeRecoveryRun: unexpected },
      ));
      replacementGate.resolve(withoutArtifact);
      const [executed, ...joined] = await Promise.all([replacement, ...peers]);
      expect(unexpected).toHaveBeenCalledTimes(0);
      for (const duplicate of joined) {
        expect(duplicate).toMatchObject({
          checkpoint: executed.checkpoint, winnerDeviceId: replacementRequest.triggerDeviceId,
          executedByThisCall: false, dispatchedNewRun: false, deduplicated: true,
        });
      }
      expect(engine.getTenantVersion(tenantId)).toBe(1);
    },
  );

  it('retains the committed execution when notification delivery rejects', async () => {
    const engine = new MissedRunRecoveryEngine();
    const error = new Error('synthetic delivery failure');
    const execute = vi.fn<Execute>(async () => withArtifact);
    const deliverNotification = vi.fn(async () => { throw error; });
    const hooks = { executeRecoveryRun: execute, deliverNotification };
    const first = request({ redeliverNotification: true });
    await expect(engine.recoverMissedRun(first, hooks)).rejects.toBe(error);
    await expect(engine.recoverMissedRun(
      contender({ ...sameSlotOnly, redeliverNotification: true }), hooks,
    )).resolves.toMatchObject({
      actionOutcome: 'deduped_concurrent_or_replay', dispatchedNewRun: false, inferenceCallsMade: 0,
      notificationRedelivered: false, notificationDeduplicated: true,
      checkpoint: { originalRunId: first.originalRunId, executionCount: 1 },
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(deliverNotification).toHaveBeenCalledTimes(1);
  });
});

const devicePairs = [
  ['mac_web', 'iphone_safari'],
  ['iphone_safari', 'mac_web'],
  ['desktop_tauri', 'mobile_ios'],
  ['mobile_ios', 'cli'],
  ['cli', 'desktop_tauri'],
] as const satisfies ReadonlyArray<readonly [RecoveryTriggerDeviceKind, RecoveryTriggerDeviceKind]>;

const schedules = [
  {
    zone: 'Etc/UTC',
    first: ['2026-01-01T00:00:00', '2026-01-01T00:00:00.000Z'],
    next: ['2026-01-01T00:00:01', '2026-01-01T00:00:01.000Z'],
  },
  {
    zone: 'Asia/Shanghai',
    first: ['2026-06-01T00:00:00', '2026-05-31T16:00:00.000Z'],
    next: ['2026-06-01T00:01:00', '2026-05-31T16:01:00.000Z'],
  },
  {
    zone: 'America/Los_Angeles',
    first: ['2026-03-08T01:59:58', '2026-03-08T09:59:58.000Z'],
    next: ['2026-03-08T01:59:59', '2026-03-08T09:59:59.000Z'],
  },
  {
    zone: 'America/Los_Angeles',
    first: ['2026-03-08T03:00:00', '2026-03-08T10:00:00.000Z'],
    next: ['2026-03-08T03:00:01', '2026-03-08T10:00:01.000Z'],
  },
  {
    zone: 'America/Los_Angeles',
    first: ['2026-11-01T01:30:00', '2026-11-01T08:30:00.000Z'],
    next: ['2026-11-01T01:45:00', '2026-11-01T08:45:00.000Z'],
    firstTriggerOccurrence: 2,
  },
  {
    zone: 'Europe/London',
    first: ['2026-10-25T01:15:00', '2026-10-25T00:15:00.000Z'],
    next: ['2026-10-25T01:45:00', '2026-10-25T00:45:00.000Z'],
    firstTriggerOccurrence: 1,
  },
  {
    zone: 'Australia/Lord_Howe',
    first: ['2026-04-05T01:30:00', '2026-04-04T14:30:00.000Z'],
    next: ['2026-04-05T01:59:59', '2026-04-04T14:59:59.000Z'],
    firstTriggerOccurrence: 2,
  },
  {
    zone: 'Asia/Kathmandu',
    first: ['2026-01-01T00:00:00', '2025-12-31T18:15:00.000Z'],
    next: ['2026-01-01T00:00:01', '2025-12-31T18:15:01.000Z'],
  },
] as const;

const relations = [
  { sharesRun: true, sharesSlot: true },
  { sharesRun: true, sharesSlot: false },
  { sharesRun: false, sharesSlot: true },
  { sharesRun: false, sharesSlot: false },
] as const;
const arrivals = ['inside hook', 'same turn', 'microtask', 'next turn'] as const;
const outcomes = [
  { primary: 'artifact', secondary: 'zero', firstToSettle: 'primary' },
  { primary: 'zero', secondary: 'artifact', firstToSettle: 'secondary' },
  { primary: 'reject', secondary: 'artifact', firstToSettle: 'secondary', retryFrom: 'primary' },
  { primary: 'reject', secondary: 'zero', firstToSettle: 'primary', retryFrom: 'secondary' },
] as const;

type Outcome = (typeof outcomes)[number];
type Scenario = {
  devices: (typeof devicePairs)[number];
  schedule: (typeof schedules)[number];
  relation: (typeof relations)[number];
  arrival: (typeof arrivals)[number];
  outcome: Outcome;
};

function observe(recovery: Recovery) {
  return recovery.then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (reason: unknown) => ({ status: 'rejected' as const, reason }),
  );
}

function expectedDispatch(input: MissedRunRecoveryInput, utcExecutionTimestamp: string) {
  return {
    tenantId: input.tenantId, jobId: input.jobId, originalRunId: input.originalRunId,
    triggerDeviceId: input.triggerDeviceId, triggerDeviceKind: input.triggerDeviceKind,
    utcExecutionTimestamp,
  };
}

async function checkScenario({ devices, schedule, relation, arrival, outcome }: Scenario) {
  const engine = new MissedRunRecoveryEngine();
  const independent = !relation.sharesRun && !relation.sharesSlot;
  const occurrence = 'firstTriggerOccurrence' in schedule ? schedule.firstTriggerOccurrence : undefined;
  const [firstWallClock, firstUtc] = schedule.first;
  const [nextWallClock, nextUtc] = relation.sharesSlot ? schedule.first : schedule.next;
  const primary = request({
    timezone: schedule.zone, scheduledLocalWallClock: firstWallClock,
    triggerDeviceKind: devices[0], fallBackOccurrenceIndex: occurrence,
  });
  const secondary = contender({
    ...(!relation.sharesRun ? sameSlotOnly : {}),
    timezone: schedule.zone, scheduledLocalWallClock: nextWallClock,
    triggerDeviceKind: devices[1],
    fallBackOccurrenceIndex: occurrence === 1 ? 2 : occurrence === 2 ? 1 : undefined,
  });
  const primaryGate = Promise.withResolvers<Execution>();
  const secondaryGate = Promise.withResolvers<Execution>();
  const secondaryHook = vi.fn<Execute>(() => secondaryGate.promise);
  const startSecondary = () => observe(engine.recoverMissedRun(secondary, { executeRecoveryRun: secondaryHook }));
  let secondaryResult: ReturnType<typeof startSecondary> | undefined;
  const primaryHook = vi.fn<Execute>(() => {
    if (arrival === 'inside hook') secondaryResult = startSecondary();
    return primaryGate.promise;
  });
  const primaryResult = observe(engine.recoverMissedRun(primary, { executeRecoveryRun: primaryHook }));
  if (arrival === 'microtask') await Promise.resolve();
  if (arrival === 'next turn') await setImmediate();
  if (arrival !== 'inside hook') secondaryResult = startSecondary();
  if (!secondaryResult) throw new Error('The execution hook did not run on the initiating stack');

  expect(primaryHook).toHaveBeenCalledExactlyOnceWith(expectedDispatch(primary, firstUtc));
  const secondaryCallsBeforeSettlement = secondaryHook.mock.calls.length;
  expect(engine.listCheckpoints(tenantId)).toEqual([]);

  const failure = new Error('synthetic asynchronous dispatch failure');
  const primaryExecution = outcome.primary === 'artifact' ? withArtifact : withoutArtifact;
  const secondaryExecution = outcome.secondary === 'artifact' ? withArtifact : withoutArtifact;
  const settlePrimary = () => {
    if (outcome.primary === 'reject') primaryGate.reject(failure);
    else primaryGate.resolve(primaryExecution);
  };
  const settleSecondary = () => secondaryGate.resolve(secondaryExecution);

  if (independent) expect(secondaryCallsBeforeSettlement).toBe(1);
  if (outcome.firstToSettle === 'primary') {
    settlePrimary();
    await primaryResult;
    settleSecondary();
  } else {
    settleSecondary();
    if (independent) await secondaryResult;
    settlePrimary();
  }

  const [observedPrimary, observedSecondary] = await Promise.all([primaryResult, secondaryResult]);
  const executedOutcome = occurrence === undefined ? 'executed_once' : 'deduped_fall_back_once';
  const duplicateOutcome = occurrence === undefined ? 'deduped_concurrent_or_replay' : 'deduped_fall_back_once';
  function expectedExecution(input: MissedRunRecoveryInput, utc: string, execution: Execution) {
    return {
      actionOutcome: executedOutcome, executedByThisCall: true, dispatchedNewRun: true,
      deduplicated: false, winnerDeviceId: input.triggerDeviceId,
      artifact: execution.artifact ?? null, inferenceCallsMade: execution.inferenceCallsMade,
      checkpoint: { originalRunId: input.originalRunId, utcExecutionTimestamp: utc, executionCount: 1 },
      dstResolution: { firstOccurrenceOnly: true, shiftedSilently: false },
    };
  }

  if (outcome.primary === 'reject') {
    expect(observedPrimary).toEqual({ status: 'rejected', reason: failure });
  } else {
    expect(observedPrimary).toMatchObject({
      status: 'fulfilled', value: expectedExecution(primary, firstUtc, primaryExecution),
    });
  }
  if (independent) {
    expect(secondaryHook).toHaveBeenCalledExactlyOnceWith(expectedDispatch(secondary, nextUtc));
    expect(observedSecondary).toMatchObject({
      status: 'fulfilled', value: expectedExecution(secondary, nextUtc, secondaryExecution),
    });
  } else {
    expect(secondaryCallsBeforeSettlement).toBe(0);
    expect(secondaryHook).toHaveBeenCalledTimes(0);
    if (outcome.primary === 'reject') {
      expect(observedSecondary).toEqual({ status: 'rejected', reason: failure });
    } else {
      expect(observedSecondary).toMatchObject({
        status: 'fulfilled',
        value: {
          checkpoint: { originalRunId: primary.originalRunId, utcExecutionTimestamp: firstUtc, executionCount: 1 },
          actionOutcome: duplicateOutcome, executedByThisCall: false, dispatchedNewRun: false,
          deduplicated: true, winnerDeviceId: primary.triggerDeviceId,
          inferenceCallsMade: 0, artifact: primaryExecution.artifact ?? null,
        },
      });
    }
  }

  const committedBeforeRetry = Number(outcome.primary !== 'reject') + Number(independent);
  expect(engine.listClosedHistoricalBatches(tenantId)).toHaveLength(committedBeforeRetry);
  expect(engine.getTenantVersion(tenantId)).toBe(committedBeforeRetry);

  let committedPrimary = primary;
  if (outcome.primary === 'reject') {
    const retryHook = vi.fn<Execute>(async () => withArtifact);
    if (outcome.retryFrom === 'secondary') {
      committedPrimary = {
        ...primary, triggerDeviceId: secondary.triggerDeviceId, triggerDeviceKind: secondary.triggerDeviceKind,
        reauthorization: { actorId: 'second_approver_r6d', authorizedAt: now },
      };
    }
    await expect(engine.recoverMissedRun(committedPrimary, { executeRecoveryRun: retryHook }))
      .resolves.toMatchObject(expectedExecution(committedPrimary, firstUtc, withArtifact));
    expect(retryHook).toHaveBeenCalledExactlyOnceWith(expectedDispatch(committedPrimary, firstUtc));
  }

  const unexpected = vi.fn<Execute>(async () => withoutArtifact);
  const replay = await engine.recoverMissedRun(secondary, { executeRecoveryRun: unexpected });
  expect(replay).toMatchObject({
    checkpoint: { originalRunId: independent ? secondary.originalRunId : primary.originalRunId, executionCount: 1 },
    winnerDeviceId: independent ? secondary.triggerDeviceId : committedPrimary.triggerDeviceId,
    actionOutcome: duplicateOutcome, dispatchedNewRun: false, inferenceCallsMade: 0, deduplicated: true,
  });
  expect(unexpected).toHaveBeenCalledTimes(0);
  expect(engine.listCheckpoints(tenantId)).toHaveLength(independent ? 2 : 1);
}

it('runs the deterministic device, arrival, schedule, overlap and result matrix', async () => {
  const seen = new Set<string>();
  const expectedCount = 2560;
  for (const devices of devicePairs) {
    for (const schedule of schedules) {
      for (const relation of relations) {
        for (const arrival of arrivals) {
          for (const outcome of outcomes) {
            const scenario = { devices, schedule, relation, arrival, outcome };
            const independent = !relation.sharesRun && !relation.sharesSlot;
            const semanticKey = JSON.stringify({
              devices, relation, arrival, zone: schedule.zone,
              firstWallClock: schedule.first[0],
              secondWallClock: relation.sharesSlot ? schedule.first[0] : schedule.next[0],
              occurrence: 'firstTriggerOccurrence' in schedule ? schedule.firstTriggerOccurrence : null,
              primaryOutcome: outcome.primary,
              secondaryOutcome: independent ? outcome.secondary : null,
              settlementOrder: independent ? outcome.firstToSettle : null,
              retryFrom: 'retryFrom' in outcome ? outcome.retryFrom : null,
            });
            expect(seen.has(semanticKey), semanticKey).toBe(false);
            seen.add(semanticKey);
            try {
              await checkScenario(scenario);
            } catch (error) {
              throw new Error(semanticKey, { cause: error });
            }
          }
        }
      }
    }
  }
  expect(seen.size).toBe(expectedCount);
  console.info(`R6D_CASES=${seen.size}`);
}, 60_000);
