import { beforeEach, describe, expect, it } from 'vitest';
import { ControlledSingleHopQaSchema } from '@contracts/specialized-w4';
import {
  GrokSingleHopG4Adapter,
  GrokSingleHopG4Error,
  resetGrokSingleHopG4Adapter,
} from '@/delegation/grok-singlehop-g4';

const TENANT = 'tenant_synth_001';
const PROJECT = 'proj_synth_pilot_a';
const ACTOR = 'single_sme_owner';
const NOW = '2026-12-28T01:35:00.000Z';

describe('Wave 4 Slot 2 — US-153 (G4) Controlled Antigravity -> Grok Bot Single-Hop Q&A', () => {
  let adapter: GrokSingleHopG4Adapter;

  beforeEach(() => {
    adapter = resetGrokSingleHopG4Adapter();
  });

  it('completes a single-hop Q&A lifecycle (submitted -> accepted -> answered -> adopted_once) and rejects second adopt (ALREADY_ADOPTED)', () => {
    const submitted = adapter.submitSingleHopQuestion({
      tenantId: TENANT,
      projectId: PROJECT,
      actorId: ACTOR,
      singleQuestionId: 'q_grok_001',
      targetBot: 'grok_bot',
      returnAnchor: {
        projectId: PROJECT,
        threadId: 'thr_ag_001',
        messageId: 'msg_ag_10',
        sectionAnchor: 'risk-check',
      },
      questionPrompt: '请仅就本段合规边界给出一次性参考判断，不得执行任何工具。',
      channelMode: 'synthetic_simulation',
      now: NOW,
    });

    const qa = submitted.record;
    expect(qa.sourceAgent).toBe('antigravity');
    expect(qa.targetBot).toBe('grok_bot');
    expect(qa.hopCount).toBe(1);
    expect(qa.callbackAllowed).toBe(false);
    expect(qa.isExecutionPath).toBe(false);
    expect(qa.fifthExecutionPathForbidden).toBe(true);
    expect(qa.toolDispatchAllowed).toBe(false);
    expect(qa.reDispatchAllowed).toBe(false);
    expect(qa.adoptedOnce).toBe(false);
    expect(qa.adoptionCount).toBe(0);
    expect(qa.statusTimeline.map((t) => t.stage)).toEqual(['submitted']);

    const accepted = adapter.markTargetAccepted({
      tenantId: TENANT,
      qaId: qa.qaId,
      responderBot: 'grok_bot',
      targetReceiptId: 'grok_rcpt_01',
      now: NOW,
    });
    expect(accepted.record.stage).toBe('target_accepted');

    const answered = adapter.receiveSingleHopAnswer({
      tenantId: TENANT,
      qaId: qa.qaId,
      responseQuestionId: qa.singleQuestionId,
      responseCorrelationId: qa.requestedCorrelationId,
      responseAttemptId: qa.attemptId,
      responderBot: 'grok_bot',
      answerText: '待判断材料：建议在对外交付前补齐逐次拦截审计。',
      citations: ['rc3-g4-spec#section-4'],
      now: NOW,
    });
    expect(answered.record.stage).toBe('answer_received');
    expect(answered.record.answer?.materialDisposition).toBe(
      'pending_judgment_material_only',
    );
    expect(answered.record.adoptedOnce).toBe(false);
    expect(answered.record.adoptionCount).toBe(0);

    // First adopt succeeds once
    const adopted = adapter.adoptSingleHopAnswer({
      tenantId: TENANT,
      qaId: qa.qaId,
      actorId: ACTOR,
      returnAnchorThreadId: 'thr_ag_001',
      now: NOW,
    });
    expect(adopted.record.adoptedOnce).toBe(true);
    expect(adopted.record.adoptionCount).toBe(1);
    expect(adopted.record.stage).toBe('adopted_once');
    expect(
      ControlledSingleHopQaSchema.safeParse(adopted.record.contractRecord)
        .success,
    ).toBe(true);
    expect(adopted.record.statusTimeline.map((t) => t.stage)).toEqual([
      'submitted',
      'target_accepted',
      'answer_received',
      'adopted_once',
    ]);

    // Second adopt MUST be rejected with ALREADY_ADOPTED
    try {
      adapter.adoptSingleHopAnswer({
        tenantId: TENANT,
        qaId: qa.qaId,
        actorId: ACTOR,
        returnAnchorThreadId: 'thr_ag_001',
        now: NOW,
      });
      expect.unreachable('Second adopt attempt must fail with ALREADY_ADOPTED');
    } catch (err) {
      expect(err).toBeInstanceOf(GrokSingleHopG4Error);
      const e = err as GrokSingleHopG4Error;
      expect(e.code).toBe('ALREADY_ADOPTED');
      expect(e.httpStatus).toBe(409);
    }

    // Adoption count remains strictly 1
    expect(adapter.getRecord(TENANT, qa.qaId)?.adoptionCount).toBe(1);
  });

  it('isolates and rejects wrong question/correlation ID (WRONG_QUESTION_ID_ISOLATED) without consuming active delegation', () => {
    const submitted = adapter.submitSingleHopQuestion({
      tenantId: TENANT,
      projectId: PROJECT,
      actorId: ACTOR,
      singleQuestionId: 'q_grok_wrongid_01',
      returnAnchor: { projectId: PROJECT, threadId: 'thr_ag_002' },
      questionPrompt: '核对问题号隔离',
      now: NOW,
    });

    const qa = submitted.record;

    // Mismatched correlation/question ID -> WRONG_QUESTION_ID_ISOLATED
    try {
      adapter.receiveSingleHopAnswer({
        tenantId: TENANT,
        qaId: qa.qaId,
        responseQuestionId: 'q_grok_OTHER_999',
        responseCorrelationId: 'corr_wrong_999',
        responderBot: 'grok_bot',
        answerText: '错号串台答复',
        now: NOW,
      });
      expect.unreachable('Wrong-ID response must be rejected & isolated');
    } catch (err) {
      expect(err).toBeInstanceOf(GrokSingleHopG4Error);
      const e = err as GrokSingleHopG4Error;
      expect(e.code).toBe('WRONG_QUESTION_ID_ISOLATED');
      expect(e.httpStatus).toBe(409);
    }

    // Isolated event recorded with schema-valid rejected_wrong_id & 0 adoption
    const isolated = adapter.listIsolatedEvents(TENANT, {
      singleQuestionId: 'q_grok_wrongid_01',
    });
    expect(isolated).toHaveLength(1);
    expect(isolated[0]?.reasonCode).toBe('WRONG_QUESTION_ID_ISOLATED');
    expect(isolated[0]?.consumedActiveDelegation).toBe(false);
    expect(isolated[0]?.contractSnapshot?.status).toBe('rejected_wrong_id');
    expect(isolated[0]?.contractSnapshot?.adoptionCount).toBe(0);
    expect(isolated[0]?.contractSnapshot?.oneTimeAdopted).toBe(false);

    // Active delegation was NOT consumed; genuine matching answer still succeeds
    const valid = adapter.receiveSingleHopAnswer({
      tenantId: TENANT,
      qaId: qa.qaId,
      responseQuestionId: qa.singleQuestionId,
      responseCorrelationId: qa.requestedCorrelationId,
      responseAttemptId: qa.attemptId,
      responderBot: 'grok_bot',
      answerText: '正确问题号的正式答复',
      now: NOW,
    });
    expect(valid.record.stage).toBe('answer_received');
    const adopted = adapter.adoptSingleHopAnswer({
      tenantId: TENANT,
      qaId: qa.qaId,
      actorId: ACTOR,
      now: NOW,
    });
    expect(adopted.record.adoptedOnce).toBe(true);
    expect(adopted.record.adoptionCount).toBe(1);
  });

  it('prevents stale previous attempt returning first from consuming a newer delegation (stale-attempt race)', () => {
    // Attempt 1 (epoch 1)
    const attempt1 = adapter.submitSingleHopQuestion({
      tenantId: TENANT,
      projectId: PROJECT,
      actorId: ACTOR,
      singleQuestionId: 'q_grok_race_01',
      returnAnchor: { projectId: PROJECT, threadId: 'thr_ag_race' },
      questionPrompt: '第一次尝试（稍后超时）',
      now: NOW,
    });

    // Attempt 2 (epoch 2) supersedes Attempt 1 for the same singleQuestionId
    const attempt2 = adapter.submitSingleHopQuestion({
      tenantId: TENANT,
      projectId: PROJECT,
      actorId: ACTOR,
      singleQuestionId: 'q_grok_race_01',
      returnAnchor: { projectId: PROJECT, threadId: 'thr_ag_race' },
      questionPrompt: '第二次新委托（代次 2）',
      now: NOW,
    });

    expect(attempt1.record.attemptEpoch).toBe(1);
    expect(attempt2.record.attemptEpoch).toBe(2);
    expect(adapter.getRecord(TENANT, attempt1.record.qaId)?.stage).toBe(
      'superseded',
    );

    // Race Case A: Stale Attempt 1 returns FIRST against its own qaId -> STALE_ATTEMPT_ISOLATED
    try {
      adapter.receiveSingleHopAnswer({
        tenantId: TENANT,
        qaId: attempt1.record.qaId,
        responseQuestionId: attempt1.record.singleQuestionId,
        responseCorrelationId: attempt1.record.requestedCorrelationId,
        responseAttemptId: attempt1.record.attemptId,
        responderBot: 'grok_bot',
        answerText: '旧尝试 1 抢先返回的内容',
        now: NOW,
      });
      expect.unreachable('Stale attempt 1 must be isolated');
    } catch (err) {
      expect(err).toBeInstanceOf(GrokSingleHopG4Error);
      expect((err as GrokSingleHopG4Error).code).toBe('STALE_ATTEMPT_ISOLATED');
    }

    // Race Case B: Stale Attempt 1 correlationId arrives against Attempt 2's qaId -> WRONG_QUESTION_ID_ISOLATED
    try {
      adapter.receiveSingleHopAnswer({
        tenantId: TENANT,
        qaId: attempt2.record.qaId,
        responseQuestionId: attempt1.record.singleQuestionId,
        responseCorrelationId: attempt1.record.requestedCorrelationId,
        responseAttemptId: attempt1.record.attemptId,
        responderBot: 'grok_bot',
        answerText: '试图用旧尝试 1 消费新委托 2',
        now: NOW,
      });
      expect.unreachable('Stale correlation ID cannot consume Attempt 2');
    } catch (err) {
      expect(err).toBeInstanceOf(GrokSingleHopG4Error);
      expect((err as GrokSingleHopG4Error).code).toBe(
        'WRONG_QUESTION_ID_ISOLATED',
      );
    }

    // Attempt 2 MUST remain completely unconsumed (stage='submitted', adoptionCount=0)
    const activeBefore = adapter.getActiveRecordForQuestion(
      TENANT,
      'q_grok_race_01',
    );
    expect(activeBefore?.qaId).toBe(attempt2.record.qaId);
    expect(activeBefore?.stage).toBe('submitted');
    expect(activeBefore?.adoptionCount).toBe(0);

    // Now Attempt 2's genuine answer arrives and is adopted once cleanly
    adapter.receiveSingleHopAnswer({
      tenantId: TENANT,
      qaId: attempt2.record.qaId,
      responseQuestionId: attempt2.record.singleQuestionId,
      responseCorrelationId: attempt2.record.requestedCorrelationId,
      responseAttemptId: attempt2.record.attemptId,
      responderBot: 'grok_bot',
      answerText: '新委托 2 的正式答复',
      now: NOW,
    });
    const adopted2 = adapter.adoptSingleHopAnswer({
      tenantId: TENANT,
      qaId: attempt2.record.qaId,
      actorId: ACTOR,
      now: NOW,
    });
    expect(adopted2.record.adoptedOnce).toBe(true);
    expect(adopted2.record.adoptionCount).toBe(1);
    expect(adopted2.record.answer?.answerText).toBe('新委托 2 的正式答复');
  });

  it('strictly enforces zero callback, no 5th execution path, no tool dispatch, and no re-dispatch/chaining', () => {
    // 1. Forbidden at submission time
    expect(() =>
      adapter.submitSingleHopQuestion({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        singleQuestionId: 'q_forbid_cb',
        returnAnchor: { projectId: PROJECT, threadId: 'thr_ag_003' },
        questionPrompt: 'attempt callback',
        callbackAllowed: true,
        now: NOW,
      }),
    ).toThrowError(/CALLBACK_FORBIDDEN/);

    expect(() =>
      adapter.submitSingleHopQuestion({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        singleQuestionId: 'q_forbid_5th',
        returnAnchor: { projectId: PROJECT, threadId: 'thr_ag_003' },
        questionPrompt: 'attempt 5th execution path',
        isExecutionPath: true,
        now: NOW,
      }),
    ).toThrowError(/FIFTH_EXECUTION_PATH_FORBIDDEN/);

    expect(() =>
      adapter.submitSingleHopQuestion({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        singleQuestionId: 'q_forbid_tool',
        returnAnchor: { projectId: PROJECT, threadId: 'thr_ag_003' },
        questionPrompt: 'attempt tool dispatch',
        allowToolDispatch: true,
        now: NOW,
      }),
    ).toThrowError(/FIFTH_EXECUTION_PATH_FORBIDDEN/);

    expect(() =>
      adapter.submitSingleHopQuestion({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        singleQuestionId: 'q_forbid_hop2',
        returnAnchor: { projectId: PROJECT, threadId: 'thr_ag_003' },
        questionPrompt: 'attempt hop 2 chaining',
        hopCount: 2,
        now: NOW,
      }),
    ).toThrowError(/RE_DISPATCH_FORBIDDEN/);

    expect(() =>
      adapter.submitSingleHopQuestion({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        singleQuestionId: 'q_forbid_live',
        returnAnchor: { projectId: PROJECT, threadId: 'thr_ag_003' },
        questionPrompt: 'attempt unverified live transfer',
        realLiveTransferWithoutProof: true,
        now: NOW,
      }),
    ).toThrowError(/UNVERIFIED_REAL_TRANSFER_FORBIDDEN/);

    // 2. Forbidden inside incoming answer payload & explicit runtime guards
    const qa = adapter.submitSingleHopQuestion({
      tenantId: TENANT,
      projectId: PROJECT,
      actorId: ACTOR,
      singleQuestionId: 'q_forbid_runtime',
      returnAnchor: { projectId: PROJECT, threadId: 'thr_ag_003' },
      questionPrompt: 'normal question',
      now: NOW,
    }).record;

    expect(() =>
      adapter.receiveSingleHopAnswer({
        tenantId: TENANT,
        qaId: qa.qaId,
        responseQuestionId: qa.singleQuestionId,
        responseCorrelationId: qa.requestedCorrelationId,
        responderBot: 'grok_bot',
        answerText: 'triggering tool',
        requestedToolCalls: [{ toolName: 'shell_exec', args: { cmd: 'ls' } }],
        now: NOW,
      }),
    ).toThrowError(/FIFTH_EXECUTION_PATH_FORBIDDEN/);

    expect(() =>
      adapter.receiveSingleHopAnswer({
        tenantId: TENANT,
        qaId: qa.qaId,
        responseQuestionId: qa.singleQuestionId,
        responseCorrelationId: qa.requestedCorrelationId,
        responderBot: 'grok_bot',
        answerText: 'calling back',
        callbackUrl: 'https://evil.invalid/callback',
        now: NOW,
      }),
    ).toThrowError(/CALLBACK_FORBIDDEN/);

    expect(() =>
      adapter.receiveSingleHopAnswer({
        tenantId: TENANT,
        qaId: qa.qaId,
        responseQuestionId: qa.singleQuestionId,
        responseCorrelationId: qa.requestedCorrelationId,
        responderBot: 'grok_bot',
        answerText: 're-dispatching',
        reDispatchTargetBot: 'codex_bot',
        now: NOW,
      }),
    ).toThrowError(/RE_DISPATCH_FORBIDDEN/);

    expect(() =>
      adapter.rejectForbiddenSideEffect({
        tenantId: TENANT,
        qaId: qa.qaId,
        attemptedAction: 'callback',
        target: 'antigravity-callback',
        now: NOW,
      }),
    ).toThrowError(/CALLBACK_FORBIDDEN/);

    expect(() =>
      adapter.rejectForbiddenSideEffect({
        tenantId: TENANT,
        qaId: qa.qaId,
        attemptedAction: 'tool_dispatch',
        target: 'sql_exec',
        now: NOW,
      }),
    ).toThrowError(/FIFTH_EXECUTION_PATH_FORBIDDEN/);

    expect(() =>
      adapter.rejectForbiddenSideEffect({
        tenantId: TENANT,
        qaId: qa.qaId,
        attemptedAction: 're_dispatch',
        target: 'other_bot',
        now: NOW,
      }),
    ).toThrowError(/RE_DISPATCH_FORBIDDEN/);
  });
});
