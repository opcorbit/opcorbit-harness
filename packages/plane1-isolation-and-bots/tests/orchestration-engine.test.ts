import { describe, expect, it } from 'vitest';
import { OrchestrationEngine, OrchestrationError } from '../src/orchestration/engine.js';
import type { BotWakeEvent, WorkerDoneEvent } from '../src/orchestration/types.js';

describe('OrchestrationEngine (Parallel Dispatch, Blind Review Lock, Mailbox Dedupe)', () => {
  it('tracks parallel multi-worker dispatches and unlocks downstream DAG tasks upon completion', () => {
    const engine = new OrchestrationEngine();
    const workerDoneEvents: WorkerDoneEvent[] = [];
    engine.onWorkerDone((evt) => workerDoneEvents.push(evt));

    const run = engine.createRun({
      rootBotId: 'bot_cos',
      repoSlug: 'acme/sample-service',
      title: 'Wave 2 Parallel Feature Build',
    });

    const taskBuild = engine.createTask({
      runId: run.id,
      title: 'Implement API module',
      taskKind: 'execution',
    });
    const taskDocs = engine.createTask({
      runId: run.id,
      title: 'Draft verification dossier',
      taskKind: 'verification',
    });
    const taskSynth = engine.createTask({
      runId: run.id,
      title: 'Synthesize release packet',
      taskKind: 'synthesis',
      dependsOnTaskIds: [taskBuild.id, taskDocs.id],
    });

    expect(taskBuild.status).toBe('ready');
    expect(taskDocs.status).toBe('ready');
    expect(taskSynth.status).toBe('pending');

    const dispatches = engine.dispatchParallel(run.id, [
      { taskId: taskBuild.id, workerBotId: 'bot_engineer' },
      { taskId: taskDocs.id, workerBotId: 'bot_researcher' },
    ]);
    expect(dispatches).toHaveLength(2);
    expect(engine.getRun(run.id).status).toBe('running');

    const done1 = engine.completeDispatch({
      dispatchId: dispatches[0]!.id,
      outcome: 'succeeded',
      summary: 'API module implemented and tested.',
    });
    expect(done1.mergeAllowed).toBe(true);
    expect(done1.newlyReadyTaskIds).toEqual([]);
    expect(engine.getTask(taskSynth.id).status).toBe('pending');

    const done2 = engine.completeDispatch({
      dispatchId: dispatches[1]!.id,
      outcome: 'succeeded',
      summary: 'Verification dossier completed.',
    });
    expect(done2.mergeAllowed).toBe(true);
    expect(done2.newlyReadyTaskIds).toEqual([taskSynth.id]);
    expect(engine.getTask(taskSynth.id).status).toBe('ready');
    expect(workerDoneEvents).toHaveLength(2);
  });

  it('auto red-flags and rejects merge when blind-review receipt dossierSha8 mismatches expected lock', () => {
    const engine = new OrchestrationEngine();
    const run = engine.createRun({
      rootBotId: 'bot_cos',
      repoSlug: 'acme/sample-service',
      title: 'Blind Review Verification',
      blindReviewRequired: true,
      dossierSha8: 'a1b2c3d4',
    });

    const reviewTask = engine.createTask({
      runId: run.id,
      title: 'Independent blind review',
      taskKind: 'blind_review',
      expectedDossierSha8: 'a1b2c3d4',
    });
    const mergeTask = engine.createTask({
      runId: run.id,
      title: 'Final merge step',
      taskKind: 'synthesis',
      dependsOnTaskIds: [reviewTask.id],
    });

    const [dispatch] = engine.dispatchParallel(run.id, [
      { taskId: reviewTask.id, workerBotId: 'bot_release' },
    ]);

    const mismatchEvent = engine.completeDispatch({
      dispatchId: dispatch!.id,
      outcome: 'succeeded',
      summary: 'Approved stale artifact.',
      receiptDossierSha8: 'deadbeef',
    });

    expect(mismatchEvent.mergeAllowed).toBe(false);
    expect(mismatchEvent.dispatch.status).toBe('blind_review_mismatch');
    expect(mismatchEvent.task.status).toBe('blind_review_rejected');
    expect(mismatchEvent.task.dossierMatchStatus).toBe('mismatch_rejected');
    expect(mismatchEvent.redFlagReason).toContain('BLIND_REVIEW_DOSSIER_MISMATCH');
    expect(mismatchEvent.redFlagReason).toContain('a1b2c3d4');
    expect(mismatchEvent.redFlagReason).toContain('deadbeef');
    expect(engine.getTask(mergeTask.id).status).toBe('blocked');

    // Duplicate settlement on same dispatch must be rejected
    expect(() =>
      engine.completeDispatch({
        dispatchId: dispatch!.id,
        outcome: 'succeeded',
        summary: 'Retry with corrected hash on settled dispatch',
        receiptDossierSha8: 'a1b2c3d4',
      }),
    ).toThrowError(OrchestrationError);
  });

  it('allows merge and unlocks downstream task when blind-review dossierSha8 matches exactly', () => {
    const engine = new OrchestrationEngine();
    const run = engine.createRun({
      rootBotId: 'bot_cos',
      repoSlug: 'acme/sample-service',
      title: 'Blind Review Pass',
      blindReviewRequired: true,
      dossierSha8: '9f8e7d6c',
    });

    const reviewTask = engine.createTask({
      runId: run.id,
      title: 'Independent blind review',
      taskKind: 'blind_review',
    });
    const mergeTask = engine.createTask({
      runId: run.id,
      title: 'Merge approved branch',
      dependsOnTaskIds: [reviewTask.id],
    });

    const [dispatch] = engine.dispatchParallel(run.id, [
      { taskId: reviewTask.id, workerBotId: 'bot_release' },
    ]);

    const okEvent = engine.completeDispatch({
      dispatchId: dispatch!.id,
      outcome: 'succeeded',
      summary: 'Verified exact dossier digest.',
      receiptDossierSha8: '9F8E7D6C', // case-insensitive normalized to lowercase
    });

    expect(okEvent.mergeAllowed).toBe(true);
    expect(okEvent.redFlagReason).toBeNull();
    expect(okEvent.task.dossierMatchStatus).toBe('matched');
    expect(okEvent.task.status).toBe('succeeded');
    expect(okEvent.newlyReadyTaskIds).toEqual([mergeTask.id]);
  });

  it('enforces bot_mailbox wake policy (status_note never wakes, question/handoff wake once) and requestId idempotency', () => {
    const engine = new OrchestrationEngine();
    const wakes: BotWakeEvent[] = [];
    engine.onBotWake((evt) => wakes.push(evt));

    // Passive status update NEVER wakes recipient
    const statusRes = engine.sendMailboxMessage({
      requestId: 'req-status-001',
      fromBotId: 'bot_engineer',
      toBotId: 'bot_cos',
      messageType: 'status_note',
      subject: 'Heartbeat',
      body: 'Typecheck running cleanly.',
    });
    expect(statusRes.deduplicated).toBe(false);
    expect(statusRes.wokeRecipient).toBe(false);
    expect(statusRes.message.shouldWakeRecipient).toBe(false);
    expect(wakes).toHaveLength(0);

    // Question wakes recipient once
    const q1 = engine.sendMailboxMessage({
      requestId: 'req-question-001',
      fromBotId: 'bot_engineer',
      toBotId: 'bot_cos',
      messageType: 'question',
      subject: 'Need schema confirmation',
      body: 'Confirm retention window for session_messages?',
    });
    expect(q1.deduplicated).toBe(false);
    expect(q1.wokeRecipient).toBe(true);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.reason).toBe('mailbox_question');

    // Re-sending identical requestId MUST deduplicate and MUST NOT wake a second time
    const q1Dup = engine.sendMailboxMessage({
      requestId: 'req-question-001',
      fromBotId: 'bot_engineer',
      toBotId: 'bot_cos',
      messageType: 'question',
      subject: 'Need schema confirmation',
      body: 'Confirm retention window for session_messages?',
    });
    expect(q1Dup.deduplicated).toBe(true);
    expect(q1Dup.wokeRecipient).toBe(false);
    expect(q1Dup.message.id).toBe(q1.message.id);
    expect(wakes).toHaveLength(1);

    // Handoff wakes recipient once
    const handoff = engine.sendMailboxMessage({
      requestId: 'req-handoff-001',
      fromBotId: 'bot_intake',
      toBotId: 'bot_researcher',
      messageType: 'handoff',
      subject: 'Spec packet ready',
      body: 'Please verify architecture invariants.',
    });
    expect(handoff.wokeRecipient).toBe(true);
    expect(wakes).toHaveLength(2);
    expect(wakes[1]?.reason).toBe('mailbox_handoff');

    // Reply requires valid inReplyToId
    expect(() =>
      engine.sendMailboxMessage({
        requestId: 'req-reply-invalid',
        fromBotId: 'bot_cos',
        toBotId: 'bot_engineer',
        messageType: 'reply',
        subject: 'Re: missing parent',
        body: 'Should fail.',
      }),
    ).toThrowError(OrchestrationError);

    const reply = engine.sendMailboxMessage({
      requestId: 'req-reply-001',
      fromBotId: 'bot_cos',
      toBotId: 'bot_engineer',
      messageType: 'reply',
      inReplyToId: q1.message.id,
      subject: 'Re: Need schema confirmation',
      body: 'Keep 90 days in Plane 1.',
    });
    expect(reply.wokeRecipient).toBe(true);
    expect(wakes).toHaveLength(3);
  });
});

describe('Orchestration failure, cancellation and replay boundaries', () => {
  function createRun() {
    const engine = new OrchestrationEngine();
    const run = engine.createRun({ id: 'run', rootBotId: 'root', repoSlug: 'org/repo', title: 'Workflow' });
    return { engine, run, runId: run.id };
  }

  it('blocks late direct dependents and releases the unready DAG in dependency order after retry', () => {
    const { engine, runId } = createRun();
    const add = (id: string, ...dependsOnTaskIds: string[]) =>
      engine.createTask({ id, runId, title: id, dependsOnTaskIds });
    add('build');
    add('review', 'build');
    add('publish', 'review');
    const dispatch = (taskId: string) => engine.dispatchParallel(runId, [{ taskId, workerBotId: 'worker' }])[0]!;
    const settle = (dispatchId: string, outcome: 'succeeded' | 'failed') =>
      engine.completeDispatch({ dispatchId, outcome, summary: outcome });
    const first = dispatch('build');
    settle(first.id, 'failed');
    expect(add('audit', 'build', 'publish').status).toBe('blocked');
    expect(engine.getTask('review').status).toBe('blocked');
    expect(engine.getTask('publish').status).toBe('pending');
    expect(engine.listReadyTasks(runId)).toEqual([]);

    const retry = engine.retryFailedTask(runId, { taskId: 'build', workerBotId: 'worker' }, first.id);
    expect(() => settle(first.id, 'succeeded')).toThrowError(expect.objectContaining({ code: 'DISPATCH_ALREADY_SETTLED' }));
    expect(settle(retry.id, 'succeeded').newlyReadyTaskIds).toEqual(['review']);
    expect(engine.getTask('publish').status).toBe('pending');
    expect(settle(dispatch('review').id, 'succeeded').newlyReadyTaskIds).toEqual(['publish']);
    expect(settle(dispatch('publish').id, 'succeeded').newlyReadyTaskIds).toEqual(['audit']);
    expect(settle(dispatch('audit').id, 'succeeded').run.status).toBe('completed');
  });

  it('cancels pending and active work once and rejects new work, retries and late receipts', () => {
    const { engine, runId } = createRun();
    for (const id of ['completed', 'failed', 'active', 'ready', 'dependent']) {
      engine.createTask({ id, runId, title: id, dependsOnTaskIds: id === 'dependent' ? ['active'] : [] });
    }
    const [done, failed, active] = engine.dispatchParallel(runId, ['completed', 'failed', 'active'].map((taskId) => ({ taskId, workerBotId: 'worker' })));
    engine.completeDispatch({ dispatchId: done!.id, outcome: 'succeeded', summary: 'done' });
    engine.completeDispatch({ dispatchId: failed!.id, outcome: 'failed', summary: 'fail' });
    const wakes = engine.getWakeLog();
    const cancelled = engine.cancelRun(runId);
    expect(cancelled).toMatchObject({ status: 'cancelled', completedAt: expect.any(String) });
    expect(engine.cancelRun(runId)).toEqual(cancelled);
    expect(engine.listTasksForRun(runId).map(({ status }) => status)).toEqual(['succeeded', 'failed', 'cancelled', 'cancelled', 'cancelled']);
    expect(engine.getTask('active')).toMatchObject({ mergeAllowed: false, terminalAt: cancelled.completedAt });
    expect(() => engine.createTask({ id: 'late', runId, title: 'Late' })).toThrowError(expect.objectContaining({ code: 'RUN_CANCELLED' }));
    expect(() => engine.retryFailedTask(runId, { taskId: 'failed', workerBotId: 'worker' }, failed!.id)).toThrowError(expect.objectContaining({ code: 'RUN_CANCELLED' }));
    expect(() => engine.completeDispatch({ dispatchId: active!.id, outcome: 'succeeded', summary: 'late' }))
      .toThrowError(expect.objectContaining({ code: 'DISPATCH_ALREADY_SETTLED' }));
    expect(engine.getRun(runId)).toEqual(cancelled);
    expect(engine.getWakeLog()).toEqual(wakes);
  });

  it('rejects invalid edges and never lets changes to returned dependencies alter the graph', () => {
    const { engine, runId } = createRun();
    const task = { id: 'first', runId, title: 'First' };
    expect(() => engine.createTask({ ...task, dependsOnTaskIds: ['first'] })).toThrowError(expect.objectContaining({ code: 'DAG_CYCLE' }));
    expect(() => engine.createTask({ ...task, dependsOnTaskIds: ['second'] })).toThrowError(expect.objectContaining({ code: 'INVALID_DEPENDENCY' }));
    engine.createTask(task);
    const next = engine.createTask({ id: 'second', runId, title: 'Second', dependsOnTaskIds: ['first'] });
    next.dependsOnTaskIds.push('second');
    const foreign = engine.createRun({ rootBotId: 'other-root', repoSlug: 'org/other', title: 'Other' });
    expect(() => engine.createTask({ runId: foreign.id, title: 'Cross-run', dependsOnTaskIds: ['first'] }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_DEPENDENCY' }));
    expect(engine.getTask(next.id).dependsOnTaskIds).toEqual(['first']);
  });

  it('rejects mailbox request IDs reused on another route without exposing or replaying the first delivery', () => {
    const { engine, runId } = createRun();
    const input = { requestId: 'mail-request', fromBotId: 'worker', toBotId: 'root', runId, messageType: 'question' as const, subject: 'Question', body: 'Review needed' };
    const first = engine.sendMailboxMessage(input);
    expect(engine.sendMailboxMessage({ ...input, requestId: ' mail-request ' })).toEqual({
      message: first.message, deduplicated: true, wokeRecipient: false,
    });
    for (const changed of [{ fromBotId: 'other' }, { toBotId: 'other' }, { runId: 'other' }]) {
      expect(() => engine.sendMailboxMessage({ ...input, ...changed })).toThrowError(expect.objectContaining({ code: 'MAILBOX_REQUEST_CONFLICT' }));
    }
    expect(engine.getWakeLog()).toHaveLength(1);
    expect(engine.listMailboxForBot('other')).toEqual([]);
  });
});

describe('R1 orchestration settlement and mailbox content', () => {
  it('compares nested payload data independently of key order and keeps the original delivery immutable', () => {
    const engine = new OrchestrationEngine();
    const input = {
      requestId: 'content-retry', fromBotId: 'worker', toBotId: 'root',
      messageType: 'question' as const, subject: 'Review', body: 'Ready',
      payload: { data: { first: 1, second: 2 }, order: ['a', 'b'] },
    };
    const first = engine.sendMailboxMessage(input);
    const sameContent = { ...input, payload: { order: ['a', 'b'], data: { second: 2, first: 1 } } };
    expect(engine.sendMailboxMessage(sameContent)).toEqual({
      message: first.message, deduplicated: true, wokeRecipient: false,
    });
    for (const changed of [
      { subject: 'New subject' },
      { body: 'New body' },
      { payload: { ...input.payload, data: { ...input.payload.data, second: 3 } } },
      { payload: { ...input.payload, order: ['b', 'a'] } },
    ]) {
      expect(() => engine.sendMailboxMessage({ ...input, ...changed }))
        .toThrowError(expect.objectContaining({ code: 'MAILBOX_REQUEST_CONFLICT' }));
    }
    input.payload.data.first = 99;
    (first.message.payload.data as { second: number }).second = 99;
    expect(engine.sendMailboxMessage(sameContent).message.payload).toEqual(sameContent.payload);
    expect(engine.getWakeLog()).toHaveLength(1);
  });

  it.each(['succeeded', 'failed'] as const)('rejects new work after a run settles as %s', (outcome) => {
    const engine = new OrchestrationEngine();
    const run = engine.createRun({ id: 'r1-run', rootBotId: 'root', repoSlug: 'org/repo', title: 'Run' });
    const task = engine.createTask({ id: 'build', runId: run.id, title: 'Build' });
    const assignment = { taskId: task.id, workerBotId: 'worker' };
    const [dispatch] = engine.dispatchParallel(run.id, [assignment]);
    const settled = engine.completeDispatch({ dispatchId: dispatch!.id, outcome, summary: outcome });
    expect(settled.run.status).toBe(outcome === 'succeeded' ? 'completed' : 'failed');

    expect(() => engine.createTask({ id: 'late', runId: run.id, title: 'Late' }))
      .toThrowError(expect.objectContaining({ code: 'RUN_ALREADY_SETTLED' }));
    expect(() => engine.dispatchParallel(run.id, [assignment]))
      .toThrowError(expect.objectContaining({ code: 'RUN_ALREADY_SETTLED' }));
    expect(engine.getRun(run.id)).toEqual(settled.run);
    expect(engine.listTasksForRun(run.id)).toEqual([settled.task]);
    expect(engine.getWakeLog()).toHaveLength(1);

    if (outcome === 'failed') {
      expect(engine.retryFailedTask(run.id, assignment, dispatch!.id)).toMatchObject({ attemptNo: 2, status: 'running' });
      expect(engine.getRun(run.id)).toMatchObject({ status: 'running', completedAt: null });
    } else {
      expect(() => engine.retryFailedTask(run.id, assignment, dispatch!.id))
        .toThrowError(expect.objectContaining({ code: 'RUN_ALREADY_SETTLED' }));
    }
  });
});
