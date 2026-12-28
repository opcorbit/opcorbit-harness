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
