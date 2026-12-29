import { describe, expect, it } from 'vitest';
import {
  OrchestrationEngine,
  OrchestrationError,
  type CompleteDispatchInput,
  type DispatchAssignment,
} from '../src/orchestration/engine.js';
import type {
  BotWakeEvent,
  OrchestrationDispatch,
  WorkerDoneEvent,
} from '../src/orchestration/types.js';

const LOCK = 'a1b2c3d4';
const OTHER = 'deadbeef';
const ORDINARY_LOCK = 'fedcba98';

function makeBatch(dossierSha8: string | null = LOCK) {
  const engine = new OrchestrationEngine();
  const run = engine.createRun({
    id: 'review-run',
    rootBotId: 'coordinator',
    repoSlug: 'synthetic/review',
    title: 'Dossier review',
    blindReviewRequired: true,
    dossierSha8,
  });
  const wakes: BotWakeEvent[] = [];
  const done: WorkerDoneEvent[] = [];
  engine.onBotWake((event) => wakes.push(event));
  engine.onWorkerDone((event) => done.push(event));
  return { engine, run, wakes, done };
}

function addReview(
  engine: OrchestrationEngine,
  runId: string,
  id: string,
  expectedDossierSha8?: string,
) {
  return engine.createTask({
    id,
    runId,
    title: 'Blind review',
    taskKind: 'blind_review',
    expectedDossierSha8,
  });
}

function addSynthesis(engine: OrchestrationEngine, runId: string, dependsOnTaskIds: string[]) {
  return engine.createTask({
    id: 'synthesis',
    runId,
    title: 'Aggregate reviews',
    taskKind: 'synthesis',
    dependsOnTaskIds,
  });
}

function assign(taskId: string, expectedDossierSha8?: string | null): DispatchAssignment {
  return { taskId, workerBotId: `worker-for-${taskId}`, expectedDossierSha8 };
}

function settle(
  engine: OrchestrationEngine,
  dispatch: OrchestrationDispatch,
  receiptDossierSha8?: string | null,
  outcome: CompleteDispatchInput['outcome'] = 'succeeded',
) {
  return engine.completeDispatch({
    dispatchId: dispatch.id,
    outcome,
    summary: 'Synthetic worker result',
    receiptDossierSha8,
  });
}

function rejectionCode(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    if (error instanceof OrchestrationError) return error.code;
    throw error;
  }
}

describe('R7M blind review dossier consistency', () => {
  it('control: unlocks synthesis only after both reviews of the locked dossier succeed', () => {
    const { engine, run, wakes, done } = makeBatch('  A1B2C3D4 ');
    const reviewA = addReview(engine, run.id, 'review-a');
    const reviewB = addReview(engine, run.id, 'review-b', 'A1B2C3D4');
    const synthesis = addSynthesis(engine, run.id, [reviewA.id, reviewB.id]);
    const [a, b] = engine.dispatchParallel(run.id, [
      assign(reviewA.id, null),
      assign(reviewB.id, ' A1B2C3D4 '),
    ]);

    expect(settle(engine, b!, ' A1B2C3D4 ').newlyReadyTaskIds).toEqual([]);
    expect(engine.getTask(synthesis.id).status).toBe('pending');
    expect(settle(engine, a!, LOCK).newlyReadyTaskIds).toEqual([synthesis.id]);
    expect(engine.getTask(synthesis.id).status).toBe('ready');
    expect(wakes.map((wake) => wake.taskId)).toEqual([reviewB.id, reviewA.id]);
    expect(done.every((event) => event.mergeAllowed)).toBe(true);
  });

  it('control: keeps ordinary assignment overrides and distinguishes waiting from terminal failure', () => {
    const { engine, run } = makeBatch();
    const ordinary = engine.createTask({
      runId: run.id,
      title: 'Verify independent document',
      taskKind: 'verification',
      expectedDossierSha8: ORDINARY_LOCK,
    });
    const synthesis = addSynthesis(engine, run.id, [ordinary.id]);
    const [dispatch] = engine.dispatchParallel(run.id, [assign(ordinary.id, OTHER)]);
    expect(dispatch?.expectedDossierSha8).toBe(OTHER);
    const result = settle(engine, dispatch!, OTHER, 'failed');
    expect(result).toMatchObject({
      mergeAllowed: false,
      dispatch: { status: 'worker_done_failed' },
      task: { status: 'failed', dossierMatchStatus: 'matched' },
      run: { status: 'waiting_review', completedAt: null },
      newlyReadyTaskIds: [],
    });
    expect(engine.getTask(synthesis.id).status).toBe('blocked');
    expect(rejectionCode(() => engine.dispatchParallel(run.id, [assign(ordinary.id)])))
      .toBe('TASK_NOT_READY');
    expect(rejectionCode(() => settle(engine, dispatch!, OTHER))).toBe('DISPATCH_ALREADY_SETTLED');

    const single = makeBatch();
    const review = addReview(single.engine, single.run.id, 'only-review');
    const [only] = single.engine.dispatchParallel(single.run.id, [assign(review.id)]);
    const failedRun = settle(single.engine, only!, LOCK, 'failed').run;
    expect(failedRun.status).toBe('failed');
    expect(failedRun.completedAt).toBeTypeOf('string');
    expect(rejectionCode(() => settle(single.engine, only!, LOCK))).toBe('DISPATCH_ALREADY_SETTLED');
  });

  it('rejects a second review override even when the worker would echo the overridden digest', () => {
    const { engine, run, wakes, done } = makeBatch();
    const reviewA = addReview(engine, run.id, 'review-a');
    const reviewB = addReview(engine, run.id, 'review-b');
    const synthesis = addSynthesis(engine, run.id, [reviewA.id, reviewB.id]);
    const [a] = engine.dispatchParallel(run.id, [assign(reviewA.id)]);
    settle(engine, a!, LOCK);
    const before = { run: engine.getRun(run.id), tasks: engine.listTasksForRun(run.id) };

    const errorCode = rejectionCode(() => {
      const [overridden] = engine.dispatchParallel(run.id, [assign(reviewB.id, OTHER)]);
      const echoed = settle(engine, overridden!, OTHER);
      expect({
        mergeAllowed: echoed.mergeAllowed,
        synthesis: engine.getTask(synthesis.id).status,
      }).toEqual({ mergeAllowed: false, synthesis: 'pending' });
    });

    expect(errorCode).toBe('BLIND_REVIEW_DOSSIER_MISMATCH');
    expect({ run: engine.getRun(run.id), tasks: engine.listTasksForRun(run.id) }).toEqual(before);
    expect(wakes).toHaveLength(1);
    expect(done).toHaveLength(1);
    const [b] = engine.dispatchParallel(run.id, [assign(reviewB.id, ' A1B2C3D4 ')]);
    expect(b?.attemptNo).toBe(1);
    expect(settle(engine, b!, LOCK).newlyReadyTaskIds).toEqual([synthesis.id]);
  });

  it('rejects a blind task lock that differs from an explicit run lock', () => {
    const { engine, run } = makeBatch();
    expect(rejectionCode(() => addReview(engine, run.id, 'review-a', OTHER)))
      .toBe('BLIND_REVIEW_DOSSIER_MISMATCH');
    expect(engine.listTasksForRun(run.id)).toEqual([]);
    expect(addReview(engine, run.id, 'review-a', ' A1B2C3D4 ').expectedDossierSha8).toBe(LOCK);
  });

  it.each([
    ['conflicting blind digest', OTHER, undefined, 'BLIND_REVIEW_DOSSIER_MISMATCH'],
    ['invalid blind digest', 'not-hex', undefined, 'INVALID_DOSSIER_SHA8'],
    ['invalid ordinary digest', undefined, 'xyz', 'INVALID_DOSSIER_SHA8'],
  ] as const)('keeps a mixed dispatch atomic with a later %s', (_, reviewSha, ordinarySha, code) => {
    const { engine, run, wakes, done } = makeBatch();
    const first = engine.createTask({
      id: 'first',
      runId: run.id,
      title: 'Ordinary work',
      assignedBotId: 'original-worker',
    });
    const review = addReview(engine, run.id, 'review');
    const last = engine.createTask({ id: 'last', runId: run.id, title: 'Other work' });
    const synthesis = addSynthesis(engine, run.id, [first.id, review.id, last.id]);
    const before = { run: engine.getRun(run.id), tasks: engine.listTasksForRun(run.id) };

    expect(rejectionCode(() => engine.dispatchParallel(run.id, [
      assign(first.id, ORDINARY_LOCK),
      assign(review.id, reviewSha),
      assign(last.id, ordinarySha),
    ]))).toBe(code);
    expect({ run: engine.getRun(run.id), tasks: engine.listTasksForRun(run.id) }).toEqual(before);
    expect(engine.getWakeLog()).toEqual([]);
    expect(wakes).toEqual([]);
    expect(done).toEqual([]);

    const retry = engine.dispatchParallel(run.id, [
      assign(first.id, ORDINARY_LOCK),
      assign(review.id),
      assign(last.id),
    ]);
    expect(retry.map(({ taskId, attemptNo, expectedDossierSha8 }) => ({
      taskId, attemptNo, expectedDossierSha8,
    }))).toEqual([
      { taskId: first.id, attemptNo: 1, expectedDossierSha8: ORDINARY_LOCK },
      { taskId: review.id, attemptNo: 1, expectedDossierSha8: LOCK },
      { taskId: last.id, attemptNo: 1, expectedDossierSha8: null },
    ]);
    settle(engine, retry[0]!, ORDINARY_LOCK);
    settle(engine, retry[1]!, LOCK);
    expect(settle(engine, retry[2]!).newlyReadyTaskIds).toEqual([synthesis.id]);
    expect(done).toHaveLength(3);
  });

  it('rejects a sparse assignment batch before starting a valid first assignment', () => {
    const { engine, run, wakes, done } = makeBatch();
    const task = engine.createTask({ runId: run.id, title: 'Ordinary work' });
    const assignments = new Array<DispatchAssignment>(2);
    assignments[0] = assign(task.id);

    expect(() => engine.dispatchParallel(run.id, assignments)).toThrow(TypeError);
    expect(engine.getRun(run.id)).toEqual(run);
    expect(engine.getTask(task.id)).toEqual(task);
    expect([...wakes, ...done]).toEqual([]);
    const [dispatch] = engine.dispatchParallel(run.id, [assign(task.id)]);
    expect(dispatch?.attemptNo).toBe(1);
  });

  it('pins a task-only run from its first valid review dispatch across batches', () => {
    const { engine, run } = makeBatch(null);
    const early = addReview(engine, run.id, 'early', OTHER);
    const accepted = addReview(engine, run.id, 'accepted', LOCK);
    const later = addReview(engine, run.id, 'later', ' A1B2C3D4 ');
    const synthesis = addSynthesis(engine, run.id, [accepted.id, later.id]);
    const before = { run: engine.getRun(run.id), tasks: engine.listTasksForRun(run.id) };

    expect(rejectionCode(() => engine.dispatchParallel(run.id, [assign(early.id), assign(accepted.id)])))
      .toBe('BLIND_REVIEW_DOSSIER_MISMATCH');
    expect({ run: engine.getRun(run.id), tasks: engine.listTasksForRun(run.id) }).toEqual(before);
    const [first] = engine.dispatchParallel(run.id, [assign(accepted.id)]);
    expect(first?.attemptNo).toBe(1);
    settle(engine, first!, LOCK);
    expect(rejectionCode(() => engine.dispatchParallel(run.id, [assign(early.id, LOCK)])))
      .toBe('BLIND_REVIEW_DOSSIER_MISMATCH');
    expect(rejectionCode(() => engine.dispatchParallel(run.id, [assign(early.id)])))
      .toBe('BLIND_REVIEW_DOSSIER_MISMATCH');
    expect(rejectionCode(() => addReview(engine, run.id, 'too-late', OTHER)))
      .toBe('BLIND_REVIEW_DOSSIER_MISMATCH');
    const [second] = engine.dispatchParallel(run.id, [assign(later.id)]);
    expect(settle(engine, second!, LOCK).newlyReadyTaskIds).toEqual([synthesis.id]);
    expect(engine.getRun(run.id).dossierSha8).toBeNull();
  });

  it('replays at least 1024 distinct deterministic business scenarios in one test', () => {
    const cases = combinations(
      ['run', 'task'],
      ['one-batch', 'two-batches'],
      ['a-first', 'b-first'],
      ordinaryVariants,
      receiptVariants,
      receiptVariants,
      ['succeeded', 'failed'],
      ['both-reviews', 'reviews-and-ordinary'],
    );
    const seen = new Set<string>();
    for (const [lockSource, layout, order, ordinary, aReceipt, bReceipt, bOutcome, dependencies] of cases) {
      const key = JSON.stringify([
        lockSource, layout, order, ordinary.taskLock, ordinary.override,
        aReceipt.input, bReceipt.input, bOutcome, dependencies,
      ]);
      expect(seen.has(key), key).toBe(false);
      seen.add(key);

      const { engine, run, wakes, done } = makeBatch(lockSource === 'run' ? LOCK : null);
      const taskLock = lockSource === 'task' ? LOCK : undefined;
      const a = addReview(engine, run.id, 'a', taskLock);
      const b = addReview(engine, run.id, 'b', taskLock);
      const work = engine.createTask({
        id: 'work',
        runId: run.id,
        title: 'Ordinary work',
        expectedDossierSha8: ordinary.taskLock,
      });
      const prerequisites = dependencies === 'both-reviews' ? [a.id, b.id] : [a.id, b.id, work.id];
      const synthesis = addSynthesis(engine, run.id, prerequisites);

      const first = order === 'a-first' ? a : b;
      const second = order === 'a-first' ? b : a;
      const before = { run: engine.getRun(run.id), tasks: engine.listTasksForRun(run.id) };
      expect(rejectionCode(() => engine.dispatchParallel(run.id, [
        assign(first.id), assign(work.id, ordinary.override), assign(second.id, OTHER),
      ])), key).toBe('BLIND_REVIEW_DOSSIER_MISMATCH');
      expect({ run: engine.getRun(run.id), tasks: engine.listTasksForRun(run.id) }, key).toEqual(before);
      expect([...wakes, ...done], key).toEqual([]);

      const start = [assign(first.id, ' A1B2C3D4 '), assign(work.id, ordinary.override)];
      const next = assign(second.id, null);
      const dispatches = layout === 'one-batch'
        ? engine.dispatchParallel(run.id, [...start, next])
        : [...engine.dispatchParallel(run.id, start), ...engine.dispatchParallel(run.id, [next])];
      expect(dispatches.map((dispatch) => dispatch.taskId), key).toEqual([first.id, work.id, second.id]);
      expect(dispatches.map((dispatch) => dispatch.attemptNo), key).toEqual([1, 1, 1]);
      expect(dispatches.map((dispatch) => dispatch.expectedDossierSha8), key)
        .toEqual([LOCK, ordinary.expected, LOCK]);
      const byTask = new Map(dispatches.map((dispatch) => [dispatch.taskId, dispatch]));
      const expectedByTask = new Map([
        [a.id, { ...aReceipt, outcome: 'succeeded' as const }],
        [b.id, { ...bReceipt, outcome: bOutcome }],
      ]);
      const failed = !aReceipt.matches || !bReceipt.matches || bOutcome === 'failed';
      let blocked = false;

      for (const [index, review] of [first, second].entries()) {
        const expected = expectedByTask.get(review.id)!;
        const result = settle(engine, byTask.get(review.id)!, expected.input, expected.outcome);
        const mergeAllowed = expected.matches && expected.outcome === 'succeeded';
        blocked ||= !mergeAllowed;
        const ready = index === 1 && !failed && dependencies === 'both-reviews';
        expect(result, key).toMatchObject({
          mergeAllowed,
          run: { status: 'running', completedAt: null },
          dispatch: {
            expectedDossierSha8: LOCK,
            receiptDossierSha8: expected.stored,
            status: mergeAllowed ? 'worker_done_succeeded' :
              expected.matches ? 'worker_done_failed' : 'blind_review_mismatch',
          },
          task: {
            status: mergeAllowed ? 'succeeded' : expected.matches ? 'failed' : 'blind_review_rejected',
            dossierMatchStatus: expected.matches ? 'matched' : 'mismatch_rejected',
            mergeAllowed,
          },
          newlyReadyTaskIds: ready ? [synthesis.id] : [],
        });
        if (expected.matches) {
          expect(result.redFlagReason, key).toBeNull();
        } else {
          expect(result.redFlagReason, key).toContain('BLIND_REVIEW_DOSSIER_MISMATCH');
        }
        expect(engine.getTask(synthesis.id).status, key)
          .toBe(blocked ? 'blocked' : ready ? 'ready' : 'pending');
      }

      const ordinaryResult = settle(engine, byTask.get(work.id)!, ordinary.expected);
      expect(ordinaryResult, key).toMatchObject({
        mergeAllowed: true,
        task: { status: 'succeeded', dossierMatchStatus: ordinary.expected ? 'matched' : 'not_applicable' },
        run: { status: failed ? 'waiting_review' : 'running', completedAt: null },
        newlyReadyTaskIds: !failed && dependencies === 'reviews-and-ordinary' ? [synthesis.id] : [],
      });
      expect(engine.getTask(synthesis.id).status, key).toBe(failed ? 'blocked' : 'ready');
      expect(wakes.map((event) => event.taskId), key).toEqual([first.id, second.id, work.id]);
      expect(done.map((event) => event.task.id), key).toEqual([first.id, second.id, work.id]);
    }
    expect(seen.size).toBe(cases.length);
    expect(seen.size).toBeGreaterThanOrEqual(1024);
    console.log(`R7M_CASES=${seen.size}`);
  }, 30_000);
});

const ordinaryVariants = [
  { taskLock: null, override: undefined, expected: null },
  { taskLock: ORDINARY_LOCK, override: null, expected: ORDINARY_LOCK },
  { taskLock: ORDINARY_LOCK, override: ' DEADBEEF ', expected: OTHER },
] as const;

const receiptVariants = [
  { input: ' A1B2C3D4 ', stored: LOCK, matches: true },
  { input: undefined, stored: null, matches: false },
  { input: OTHER, stored: OTHER, matches: false },
  { input: ' bad-digest ', stored: 'bad-digest', matches: false },
] as const;

type Combination<Axes extends ReadonlyArray<readonly unknown[]>> = {
  -readonly [Index in keyof Axes]: Axes[Index][number];
};

function combinations<const Axes extends ReadonlyArray<readonly unknown[]>>(
  ...axes: Axes
): Array<Combination<Axes>> {
  let rows: unknown[][] = [[]];
  for (const axis of axes) {
    rows = rows.flatMap((row) => axis.map((value) => [...row, value]));
  }
  return rows as Array<Combination<Axes>>;
}
