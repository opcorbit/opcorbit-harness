import { expect, it } from 'vitest';
import {
  OrchestrationEngine,
  OrchestrationError,
  type CompleteDispatchInput,
} from '../src/orchestration/engine.js';
import type { OrchestrationDispatch, WorkerDoneEvent } from '../src/orchestration/types.js';

const digest = 'a1b2c3d4';

function setup() {
  const engine = new OrchestrationEngine();
  const run = engine.createRun({ id: 'run', rootBotId: 'coordinator', repoSlug: 'synthetic/repo', title: 'Recovery' });
  return { engine, runId: run.id };
}

function assignment(taskId: string, workerBotId = 'worker') {
  return { taskId, workerBotId };
}

function settle(
  engine: OrchestrationEngine,
  dispatch: OrchestrationDispatch,
  outcome: CompleteDispatchInput['outcome'],
  receiptDossierSha8?: string,
) {
  return engine.completeDispatch({ dispatchId: dispatch.id, outcome, receiptDossierSha8, summary: outcome });
}

it('keeps ordinary dispatch ready-only and rejects batches atomically while a failed task blocks its dependent', () => {
  const { engine, runId } = setup();
  const build = engine.createTask({ id: 'build', runId, title: 'Build' });
  const prep = engine.createTask({ id: 'prep', runId, title: 'Prepare' });
  const spare = engine.createTask({ id: 'spare', runId, title: 'Independent' });
  const join = engine.createTask({ id: 'join', runId, title: 'Join', dependsOnTaskIds: [build.id, prep.id] });
  const [first, second] = engine.dispatchParallel(runId, [assignment(build.id), assignment(prep.id)]);
  settle(engine, first!, 'failed');
  expect(settle(engine, second!, 'succeeded').newlyReadyTaskIds).toEqual([]);
  expect(engine.getTask(join.id).status).toBe('blocked');

  for (const taskId of [build.id, join.id]) {
    expect(() => engine.dispatchParallel(runId, [assignment(spare.id), assignment(taskId)])).toThrowError(
      expect.objectContaining({ code: 'TASK_NOT_READY' }),
    );
    expect(engine.getTask(spare.id)).toEqual(spare);
  }
  expect(engine.dispatchParallel(runId, [assignment(spare.id)])[0]?.attemptNo).toBe(1);
});

it('reopens a terminal failed run and rejects duplicate retries and old receipts without emitting events', () => {
  const { engine, runId } = setup();
  const task = engine.createTask({ id: 'build', runId, title: 'Build', expectedDossierSha8: digest });
  const [first] = engine.dispatchParallel(runId, [assignment(task.id)]);
  const events: WorkerDoneEvent[] = [];
  engine.onWorkerDone((event) => events.push(event));
  const failed = settle(engine, first!, 'failed', digest);
  expect(failed.run.status).toBe('failed');
  expect(failed.run.completedAt).not.toBeNull();
  expect(failed.task.receivedDossierSha8).toBe(digest);

  const retry = engine.retryFailedTask(runId, assignment(task.id, 'replacement-worker'), first!.id);
  expect(retry.id).not.toBe(first!.id);
  expect(retry).toMatchObject({
    runId, taskId: task.id, workerBotId: 'replacement-worker', attemptNo: 2, status: 'running',
    expectedDossierSha8: digest, receiptDossierSha8: null, summary: null, settledAt: null,
  });
  const runningTask = engine.getTask(task.id);
  const runningRun = engine.getRun(runId);
  expect(runningTask).toEqual({
    ...task, assignedBotId: 'replacement-worker', status: 'running', updatedAt: retry.dispatchedAt,
  });
  expect(runningRun).toEqual({ ...failed.run, status: 'running', completedAt: null, updatedAt: retry.dispatchedAt });
  expect(() => engine.retryFailedTask(runId, assignment(task.id), first!.id)).toThrowError(OrchestrationError);

  for (const outcome of ['succeeded', 'failed'] as const) {
    expect(() => settle(engine, first!, outcome, digest)).toThrowError(
      expect.objectContaining({ code: 'DISPATCH_ALREADY_SETTLED' }),
    );
  }
  expect(engine.getTask(task.id)).toEqual(runningTask);
  expect(engine.getRun(runId)).toEqual(runningRun);
  expect(engine.getWakeLog().map((wake) => wake.dispatchId)).toEqual([first!.id]);
  expect(events).toEqual([failed]);

  const done = settle(engine, retry, 'succeeded', digest.toUpperCase());
  expect(done.task).toMatchObject({ status: 'succeeded', dossierMatchStatus: 'matched', mergeAllowed: true });
  expect(done.run.status).toBe('completed');
  expect(done.run.completedAt).not.toBeNull();
  expect(() => engine.retryFailedTask(runId, assignment(task.id), retry.id)).toThrowError(OrchestrationError);
  expect(engine.getWakeLog().map((wake) => wake.dispatchId)).toEqual([first!.id, retry.id]);
  expect(events).toEqual([failed, done]);
});

it('keeps the failed worker receipt coherent when the coordinator retries synchronously on wake', () => {
  const { engine, runId } = setup();
  const task = engine.createTask({ id: 'build', runId, title: 'Build' });
  const [first] = engine.dispatchParallel(runId, [assignment(task.id)]);
  const events: WorkerDoneEvent[] = [];
  const retries: OrchestrationDispatch[] = [];
  engine.onBotWake((wake) => {
    if (wake.dispatchId === first!.id) {
      retries.push(engine.retryFailedTask(runId, assignment(task.id, 'recovery-worker'), first!.id));
    }
  });
  engine.onWorkerDone((event) => events.push(event));

  const failed = settle(engine, first!, 'failed');
  expect(retries).toHaveLength(1);
  expect(engine.getTask(task.id).status).toBe('running');
  expect(engine.getRun(runId).status).toBe('running');
  expect(failed).toMatchObject({
    dispatch: { id: first!.id, status: 'worker_done_failed' },
    task: { status: 'failed', assignedBotId: 'worker', resultSummary: 'failed' },
    run: { status: 'failed' },
    mergeAllowed: false,
  });
  expect(events).toEqual([failed]);
  expect(settle(engine, retries[0]!, 'succeeded').run.status).toBe('completed');
});

it('rejects missing, cross-run, cross-task and stale identifiers, and invalid digest without mutation', () => {
  const { engine, runId } = setup();
  const otherRun = engine.createRun({ id: 'foreign-run', rootBotId: 'coordinator', repoSlug: 'synthetic/repo', title: 'Other' });
  const task = engine.createTask({ id: 'build', runId, title: 'Build' });
  const peer = engine.createTask({ id: 'peer', runId, title: 'Peer' });
  const foreign = engine.createTask({ id: 'foreign', runId: otherRun.id, title: 'Foreign' });
  const [first, peerDispatch] = engine.dispatchParallel(runId, [assignment(task.id), assignment(peer.id)]);
  const [foreignDispatch] = engine.dispatchParallel(otherRun.id, [assignment(foreign.id)]);
  settle(engine, first!, 'failed');
  settle(engine, peerDispatch!, 'failed');
  settle(engine, foreignDispatch!, 'failed');

  const retry = engine.retryFailedTask(runId, assignment(task.id), first!.id);
  expect(retry.expectedDossierSha8).toBeNull();
  expect(engine.getTask(task.id)).toMatchObject({ dossierMatchStatus: 'not_applicable', mergeAllowed: false });
  settle(engine, retry, 'failed');

  const snapshot = () => ({
    run: engine.getRun(runId), foreignRun: engine.getRun(otherRun.id),
    tasks: engine.listTasksForRun(runId), foreignTasks: engine.listTasksForRun(otherRun.id), wakes: engine.getWakeLog(),
  });
  const before = snapshot();
  const invalid = [
    ['missing-run', task.id, retry.id],
    [runId, 'missing-task', retry.id],
    [runId, task.id, 'missing-dispatch'],
    [otherRun.id, task.id, retry.id],
    [runId, task.id, foreignDispatch!.id],
    [runId, task.id, peerDispatch!.id],
    [runId, task.id, first!.id],
  ] as const;
  for (const [requestRunId, requestTaskId, dispatchId] of invalid) {
    expect(() => engine.retryFailedTask(requestRunId, assignment(requestTaskId), dispatchId)).toThrowError(OrchestrationError);
    expect(snapshot()).toEqual(before);
  }
  expect(() => engine.retryFailedTask(runId, { ...assignment(task.id), expectedDossierSha8: 'invalid' }, retry.id))
    .toThrowError(expect.objectContaining({ code: 'INVALID_DOSSIER_SHA8' }));
  expect(snapshot()).toEqual(before);

  const third = engine.retryFailedTask(runId, { ...assignment(task.id), expectedDossierSha8: ' 1234ABCD ' }, retry.id);
  expect(third).toMatchObject({ attemptNo: 3, expectedDossierSha8: '1234abcd' });
  expect(settle(engine, third, 'succeeded', '1234abcd').task.status).toBe('succeeded');
});

it('rejects failed reviews, dossier rejections, and other non-execution tasks', () => {
  const cases = [
    { taskKind: 'blind_review', receipt: digest, status: 'failed' },
    { taskKind: 'blind_review', receipt: 'deadbeef', status: 'blind_review_rejected' },
    { taskKind: 'verification', receipt: digest, status: 'failed' },
    { taskKind: 'synthesis', receipt: digest, status: 'failed' },
    { taskKind: 'execution', receipt: 'deadbeef', status: 'blind_review_rejected' },
  ] as const;
  for (const { taskKind, receipt, status } of cases) {
    const { engine, runId } = setup();
    const task = engine.createTask({ runId, title: 'Eligibility', taskKind, expectedDossierSha8: digest });
    const [dispatch] = engine.dispatchParallel(runId, [assignment(task.id)]);
    const failed = settle(engine, dispatch!, 'failed', receipt);
    expect(failed.run.status).toBe('failed');
    expect(failed.task.status).toBe(status);
    expect(failed.mergeAllowed).toBe(false);
    const wakes = engine.getWakeLog();
    expect(() => engine.retryFailedTask(runId, assignment(task.id), dispatch!.id)).toThrowError(OrchestrationError);
    expect(engine.getTask(task.id)).toEqual(failed.task);
    expect(engine.getRun(runId)).toEqual(failed.run);
    expect(engine.getWakeLog()).toEqual(wakes);
  }
});

it('releases a waiting review for its first dispatch while preserving its dossier guard', () => {
  const { engine, runId } = setup();
  const build = engine.createTask({ id: 'build', runId, title: 'Build' });
  const review = engine.createTask({
    id: 'review', runId, title: 'Blind review', taskKind: 'blind_review',
    dependsOnTaskIds: [build.id], expectedDossierSha8: digest,
  });
  const merge = engine.createTask({ id: 'merge', runId, title: 'Merge', dependsOnTaskIds: [review.id] });
  const [first] = engine.dispatchParallel(runId, [assignment(build.id)]);
  expect(settle(engine, first!, 'failed').run.status).toBe('waiting_review');
  const retry = engine.retryFailedTask(runId, assignment(build.id), first!.id);
  expect(engine.getRun(runId).status).toBe('running');
  expect(engine.getTask(review.id).status).toBe('blocked');
  expect(settle(engine, retry, 'succeeded').newlyReadyTaskIds).toEqual([review.id]);
  expect(engine.listReadyTasks(runId).map((task) => task.id)).toEqual([review.id]);
  expect(engine.getTask(merge.id).status).toBe('pending');

  const [reviewDispatch] = engine.dispatchParallel(runId, [assignment(review.id)]);
  expect(reviewDispatch?.attemptNo).toBe(1);
  const rejected = settle(engine, reviewDispatch!, 'succeeded', 'deadbeef');
  expect(rejected).toMatchObject({ mergeAllowed: false, task: { status: 'blind_review_rejected' }, newlyReadyTaskIds: [] });
  expect(engine.getTask(merge.id).status).toBe('blocked');
  expect(() => engine.retryFailedTask(runId, assignment(review.id), reviewDispatch!.id)).toThrowError(OrchestrationError);
  expect(engine.getTask(review.id)).toEqual(rejected.task);
});

it('matches an independent prerequisite model for 1024 distinct recovery schedules', () => {
  const schedules = ['before-failure', 'during-retry', 'after-retry', 'fails'] as const;
  const receipts = [
    { outcome: 'succeeded', receipt: digest.toUpperCase(), status: 'succeeded' },
    { outcome: 'failed', receipt: digest, status: 'failed' },
    { outcome: 'succeeded', receipt: 'deadbeef', status: 'blind_review_rejected' },
    { outcome: 'succeeded', receipt: undefined, status: 'blind_review_rejected' },
  ] as const;
  const scenarios = [1, 2, 3, 4].flatMap((failedAttempts) =>
    receipts.flatMap((receipt) =>
      schedules.flatMap((prep) =>
        schedules.flatMap((verify) =>
          [1, 2, 3, 4].map((fanout) => ({ failedAttempts, receipt, gates: [prep, verify], fanout })),
        ),
      ),
    ),
  );

  const semanticInputs = new Set<string>();
  for (const { failedAttempts, receipt, gates, fanout } of scenarios) {
    const key = JSON.stringify([failedAttempts, receipt.outcome, receipt.receipt ?? null, gates, fanout]);
    expect(semanticInputs.has(key), key).toBe(false);
    semanticInputs.add(key);

    const { engine, runId } = setup();
    const primary = engine.createTask({ id: 'primary', runId, title: 'Build', expectedDossierSha8: digest }).id;
    const prep = engine.createTask({ id: 'prep', runId, title: 'Prepare' }).id;
    const verify = engine.createTask({ id: 'verify', runId, title: 'Verify', taskKind: 'verification' }).id;
    const prerequisites = [primary, prep, verify];
    const children = Array.from({ length: fanout }, (_, index) => engine.createTask({
      id: `child-${index}`, runId, title: 'Synthesize', taskKind: 'synthesis', dependsOnTaskIds: prerequisites,
    }).id);
    const grandchild = engine.createTask({
      id: 'grandchild', runId, title: 'Publish', dependsOnTaskIds: [children[0]!],
    });
    const [first, prepDispatch, verifyDispatch] = engine.dispatchParallel(runId, prerequisites.map((id) => assignment(id)));
    const companions = [prepDispatch!, verifyDispatch!];
    let latest = first!;
    const successes = new Set<string>();
    const settleAndCheck = (
      dispatch: OrchestrationDispatch,
      outcome: CompleteDispatchInput['outcome'],
      expectedStatus: WorkerDoneEvent['task']['status'],
      expectedReceipt?: string,
    ) => {
      const alreadyReleased = successes.size === prerequisites.length;
      if (expectedStatus === 'succeeded') successes.add(dispatch.taskId);
      const allSucceeded = successes.size === prerequisites.length;
      const event = settle(engine, dispatch, outcome, expectedReceipt);
      expect(event.task.status, key).toBe(expectedStatus);
      expect(event.newlyReadyTaskIds, key).toEqual(allSucceeded && !alreadyReleased ? children : []);
      expect(engine.getTask(grandchild.id).status, key).toBe('pending');
    };

    for (const [index, gate] of gates.entries()) {
      if (gate === 'before-failure') settleAndCheck(companions[index]!, 'succeeded', 'succeeded');
    }
    for (let attempt = 1; attempt <= failedAttempts; attempt += 1) {
      settleAndCheck(latest, 'failed', 'failed', digest);
      expect(children.map((id) => engine.getTask(id).status), key).toEqual(children.map(() => 'blocked'));
      const next = engine.retryFailedTask(runId, assignment(primary, 'recovery-worker'), latest.id);
      expect(next.id, key).not.toBe(latest.id);
      expect(next.attemptNo, key).toBe(attempt + 1);
      expect(children.map((id) => engine.getTask(id).status), key).toEqual(children.map(() => 'blocked'));
      latest = next;
    }
    for (const [index, gate] of gates.entries()) {
      if (gate === 'during-retry') settleAndCheck(companions[index]!, 'succeeded', 'succeeded');
      if (gate === 'fails') settleAndCheck(companions[index]!, 'failed', 'failed');
    }
    settleAndCheck(latest, receipt.outcome, receipt.status, receipt.receipt);
    for (const [index, gate] of gates.entries()) {
      if (gate === 'after-retry') settleAndCheck(companions[index]!, 'succeeded', 'succeeded');
    }
    const allMustSucceed = receipt.status === 'succeeded' && gates.every((gate) => gate !== 'fails');
    expect(children.map((id) => engine.getTask(id).status), key).toEqual(
      children.map(() => allMustSucceed ? 'ready' : 'blocked'),
    );
    expect(engine.listReadyTasks(runId).map((task) => task.id), key).toEqual(allMustSucceed ? children : []);
  }
  expect(semanticInputs.size).toBe(1024);
  console.log(`R8F_CASES=${semanticInputs.size}`);
});
