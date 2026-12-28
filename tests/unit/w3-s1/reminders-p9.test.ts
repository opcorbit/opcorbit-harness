import { beforeEach, describe, expect, it } from 'vitest';
import {
  RemindersP9Error,
  RemindersP9Service,
  resetRemindersP9Service,
} from '@/orchestration/reminders-p9';

const TENANT = 'tenant_synth_001';
const PROJ_A = 'proj_synth_pilot_a';
const PROJ_B = 'proj_synth_pilot_b';
const NOW = '2026-12-28T08:00:00.000Z';
const DUE = '2026-12-28T09:00:00.000Z';
const FUTURE_EXP = '2026-12-30T00:00:00.000Z';
const PAST_EXP = '2026-12-27T00:00:00.000Z';

describe('W3-S1 Reminders P9, Mobile Single-Answer & Counter-Examples (US-081, US-097, US-118, US-159)', () => {
  let service: RemindersP9Service;

  beforeEach(() => {
    service = resetRemindersP9Service();
  });

  it('US-081 + US-159: enforces 5-stage audit, zero silent fallback on push denied, unknown without receipt, zero emissions when handled & late receipt never resurrects', () => {
    // 1. Create one-shot reminder with push denied -> zero silent fallback, explicit failure recorded, internal inbox first
    const { reminder: deniedRem } = service.createReminder({
      reminderId: 'rem_push_denied',
      tenantId: TENANT,
      projectId: PROJ_A,
      recipientActorId: 'approver_a',
      title: '早间简报核查提醒',
      body: '请在 09:00 前核查报价冲突',
      scheduleKind: 'one_shot',
      dueAt: DUE,
      pushChannelRequested: true,
      pushPermission: 'denied',
      now: NOW,
    });
    expect(deniedRem.audit.currentStage).toBe('generated');
    expect(deniedRem.internalInboxFirst).toBe(true);
    expect(deniedRem.silentFallbackUsed).toBe(false);
    expect(deniedRem.channels.ios_push.deliveryEvidenceStatus).toBe('blocked');
    expect(deniedRem.failureReasons.length).toBeGreaterThanOrEqual(1);

    // Trigger due -> push stays blocked (zero silent fallback), internal inbox explicitly dispatched & recoverable
    const triggeredDenied = service.triggerDueReminder({
      reminderId: 'rem_push_denied',
      tenantId: TENANT,
      expectedEventVersion: 1,
      recipientAuthorized: true,
      targetPushChannel: 'ios_push',
      now: DUE,
    });
    expect(triggeredDenied.emitted).toBe(true);
    expect(triggeredDenied.pushBlocked).toBe(true);
    expect(triggeredDenied.silentFallbackUsed).toBe(false);
    expect(triggeredDenied.reminder.channels.ios_push.blockReason).toBe(
      'PUSH_PERMISSION_DENIED',
    );
    expect(triggeredDenied.reminder.channels.internal_inbox.stage).toBe(
      'dispatched',
    );
    expect(triggeredDenied.reminder.milestones.dueTriggeredAt).toBe(DUE);
    expect(triggeredDenied.reminder.milestones.outputGeneratedAt).toBe(DUE);

    // Attempting to falsely mark blocked ios_push as delivered MUST fail
    expect(() =>
      service.advanceReminderStage({
        reminderId: 'rem_push_denied',
        tenantId: TENANT,
        actorId: 'approver_a',
        nextStage: 'delivered',
        channel: 'ios_push',
        expectedEventVersion: 1,
        recipientAuthorized: true,
        deviceReceiptId: 'rcpt_fake_01',
      }),
    ).toThrowError(/CHANNEL_BLOCKED_NO_SILENT_FALLBACK|blocked/i);

    // 2. Periodic review reminder with granted push -> dispatched MUST mark delivery evidence `unknown` until receipt arrives
    const { reminder: periodicRem } = service.createReminder({
      reminderId: 'rem_periodic_01',
      tenantId: TENANT,
      projectId: PROJ_A,
      recipientActorId: 'approver_a',
      title: '每周复盘回顾',
      body: '周期回顾简报',
      scheduleKind: 'periodic_review',
      cronOrRule: '0 9 * * 1',
      dueAt: DUE,
      pushChannelRequested: true,
      pushPermission: 'granted',
      now: NOW,
    });
    expect(periodicRem.scheduleKind).toBe('periodic_review');

    const dispatched = service.triggerDueReminder({
      reminderId: 'rem_periodic_01',
      tenantId: TENANT,
      expectedEventVersion: 1,
      recipientAuthorized: true,
      targetPushChannel: 'ios_push',
      now: '2026-12-28T09:00:00.000Z',
    });
    expect(dispatched.reminder.audit.currentStage).toBe('dispatched');
    // Missing device receipt MUST be marked `unknown`!
    expect(dispatched.reminder.channels.ios_push.deliveryEvidenceStatus).toBe(
      'unknown',
    );

    // Attempting to mark push `delivered` WITHOUT device receipt MUST fail and stay `unknown`!
    expect(() =>
      service.advanceReminderStage({
        reminderId: 'rem_periodic_01',
        tenantId: TENANT,
        actorId: 'approver_a',
        nextStage: 'delivered',
        channel: 'ios_push',
        expectedEventVersion: 1,
        recipientAuthorized: true,
        deviceReceiptId: null,
        now: '2026-12-28T09:01:00.000Z',
      }),
    ).toThrowError(/unknown/i);
    expect(
      service.getReminder(TENANT, 'rem_periodic_01')?.channels.ios_push
        .deliveryEvidenceStatus,
    ).toBe('unknown');

    // Stale eventVersion MUST be rejected (409)
    expect(() =>
      service.advanceReminderStage({
        reminderId: 'rem_periodic_01',
        tenantId: TENANT,
        actorId: 'approver_a',
        nextStage: 'delivered',
        channel: 'ios_push',
        expectedEventVersion: 99,
        recipientAuthorized: true,
        deviceReceiptId: 'ios_rcpt_001',
      }),
    ).toThrowError(/Event version mismatch/);

    // Progress strictly through delivered -> read -> handled with verifiable receipt
    const delivered = service.advanceReminderStage({
      reminderId: 'rem_periodic_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      nextStage: 'delivered',
      channel: 'ios_push',
      expectedEventVersion: 1,
      recipientAuthorized: true,
      deviceReceiptId: 'ios_rcpt_001',
      now: '2026-12-28T09:02:00.000Z',
    });
    expect(delivered.reminder.channels.ios_push.deliveryEvidenceStatus).toBe(
      'verified',
    );

    service.advanceReminderStage({
      reminderId: 'rem_periodic_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      nextStage: 'read',
      channel: 'internal_inbox',
      expectedEventVersion: 1,
      recipientAuthorized: true,
      now: '2026-12-28T09:03:00.000Z',
    });

    const handled = service.advanceReminderStage({
      reminderId: 'rem_periodic_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      nextStage: 'handled',
      channel: 'internal_inbox',
      expectedEventVersion: 1,
      recipientAuthorized: true,
      now: '2026-12-28T09:05:00.000Z',
    });
    expect(handled.reminder.audit.currentStage).toBe('handled');
    expect(handled.reminder.audit.stageHistory.map((s) => s.stage)).toEqual([
      'generated',
      'dispatched',
      'delivered',
      'read',
      'handled',
    ]);
    expect(handled.reminder.itemClosed).toBe(true);

    // Handled items MUST emit ZERO new reminders!
    const afterHandled = service.triggerDueReminder({
      reminderId: 'rem_periodic_01',
      tenantId: TENANT,
      expectedEventVersion: 1,
      recipientAuthorized: true,
      now: '2026-12-28T10:00:00.000Z',
    });
    expect(afterHandled.emitted).toBe(false);
    expect(afterHandled.emittedCountDelta).toBe(0);
    expect(afterHandled.suppressedReason).toBe('ALREADY_HANDLED_ZERO_EMISSION');
    expect(afterHandled.reminder.emittedCount).toBe(1);

    // Late device receipt arriving AFTER handled MUST NEVER resurrect closed item!
    const lateReceipt = service.recordLateDeviceReceipt({
      reminderId: 'rem_periodic_01',
      tenantId: TENANT,
      channel: 'ios_push',
      receiptId: 'ios_late_rcpt_999',
      reportedStage: 'delivered',
      now: '2026-12-28T12:00:00.000Z',
    });
    expect(lateReceipt.resurrected).toBe(false);
    expect(lateReceipt.lateReceiptIgnored).toBe(true);
    expect(lateReceipt.reminder.audit.currentStage).toBe('handled');
    expect(lateReceipt.reminder.itemClosed).toBe(true);
    expect(lateReceipt.reminder.lateReceiptsAudit).toHaveLength(1);

    // Disable reminder stops future emissions
    service.createReminder({
      reminderId: 'rem_disable_test',
      tenantId: TENANT,
      projectId: PROJ_A,
      recipientActorId: 'approver_a',
      title: '可停用提醒',
      body: '测试停用',
      scheduleKind: 'one_shot',
      dueAt: DUE,
      now: NOW,
    });
    service.disableReminder({
      reminderId: 'rem_disable_test',
      tenantId: TENANT,
      reason: '用户手动停用',
      now: '2026-12-28T08:30:00.000Z',
    });
    const disabledTrigger = service.triggerDueReminder({
      reminderId: 'rem_disable_test',
      tenantId: TENANT,
      expectedEventVersion: 1,
      recipientAuthorized: true,
      now: DUE,
    });
    expect(disabledTrigger.emitted).toBe(false);
    expect(disabledTrigger.emittedCountDelta).toBe(0);
    expect(disabledTrigger.suppressedReason).toBe('REMINDER_DISABLED');
  });

  it('US-097: mobile single-answer resolves ONLY matching authorized cross-branch items with individual receipts and leaves unmatched / independent-approval / other-recipient items waiting', () => {
    // 2 matching waiting branches for approver_a
    service.registerWaitingBranchQuestion({
      waitingItemId: 'wq_branch_1',
      tenantId: TENANT,
      projectId: PROJ_A,
      workItemId: 'wi_alpha_001',
      branchId: 'branch_quote',
      recipientActorId: 'approver_a',
      sharedQuestionKey: 'q_delivery_window',
      questionPrompt: '请确认 Q1 试点交付窗口',
      requiresIndependentApproval: false,
      grantApprovalEpoch: 2,
      currentApprovalEpoch: 2,
      grantExpiresAt: FUTURE_EXP,
    });
    service.registerWaitingBranchQuestion({
      waitingItemId: 'wq_branch_2',
      tenantId: TENANT,
      projectId: PROJ_A,
      workItemId: 'wi_alpha_001',
      branchId: 'branch_brand',
      recipientActorId: 'approver_a',
      sharedQuestionKey: 'q_delivery_window',
      questionPrompt: '请确认 Q1 试点交付窗口',
      requiresIndependentApproval: false,
      grantApprovalEpoch: 2,
      currentApprovalEpoch: 2,
      grantExpiresAt: FUTURE_EXP,
    });
    // 3rd item: different question -> MUST stay waiting
    service.registerWaitingBranchQuestion({
      waitingItemId: 'wq_branch_3_other_q',
      tenantId: TENANT,
      projectId: PROJ_A,
      workItemId: 'wi_alpha_001',
      branchId: 'branch_pricing',
      recipientActorId: 'approver_a',
      sharedQuestionKey: 'q_discount_floor',
      questionPrompt: '请确认最低折扣底线',
      requiresIndependentApproval: false,
      grantApprovalEpoch: 2,
      currentApprovalEpoch: 2,
      grantExpiresAt: FUTURE_EXP,
    });
    // 4th item: SAME question key, but requires independent approval -> MUST stay waiting
    service.registerWaitingBranchQuestion({
      waitingItemId: 'wq_branch_4_indep_approval',
      tenantId: TENANT,
      projectId: PROJ_A,
      workItemId: 'wi_alpha_001',
      branchId: 'branch_release_signoff',
      recipientActorId: 'approver_a',
      sharedQuestionKey: 'q_delivery_window',
      questionPrompt: '正式发版独立审批',
      requiresIndependentApproval: true,
      grantApprovalEpoch: 2,
      currentApprovalEpoch: 2,
      grantExpiresAt: FUTURE_EXP,
    });
    // 5th item: expired grant -> MUST NOT resolve
    service.registerWaitingBranchQuestion({
      waitingItemId: 'wq_branch_5_expired',
      tenantId: TENANT,
      projectId: PROJ_A,
      workItemId: 'wi_alpha_001',
      branchId: 'branch_stale',
      recipientActorId: 'approver_a',
      sharedQuestionKey: 'q_delivery_window',
      questionPrompt: '旧许可已过期',
      requiresIndependentApproval: false,
      grantApprovalEpoch: 1,
      currentApprovalEpoch: 2,
      grantExpiresAt: PAST_EXP,
    });
    // 6th item: belongs to another recipient (`reviewer_b`) -> MUST be scoped out / forbidden
    service.registerWaitingBranchQuestion({
      waitingItemId: 'wq_other_recipient',
      tenantId: TENANT,
      projectId: PROJ_B,
      workItemId: 'wi_beta_001',
      branchId: 'branch_beta',
      recipientActorId: 'reviewer_b',
      sharedQuestionKey: 'q_delivery_window',
      questionPrompt: '另一接收人的待答项',
      requiresIndependentApproval: false,
      grantApprovalEpoch: 2,
      currentApprovalEpoch: 2,
      grantExpiresAt: FUTURE_EXP,
    });

    // Preview lists only approver_a's recipient-scoped items and classifies each explicitly
    const preview = service.previewMobileSingleAnswer({
      tenantId: TENANT,
      actorId: 'approver_a',
      allowedProjectIds: [PROJ_A],
      sharedQuestionKey: 'q_delivery_window',
      now: NOW,
    });
    expect(preview.recipientsListed).toEqual(['approver_a']);
    expect(preview.willResolveCount).toBe(2);
    expect(preview.stillWaitingCount).toBe(3);
    expect(
      preview.items.find((i) => i.waitingItemId === 'wq_other_recipient'),
    ).toBeUndefined();

    // Negative guard: explicitly targeting another recipient's item MUST fail with 403
    expect(() =>
      service.commitMobileSingleAnswer({
        tenantId: TENANT,
        actorId: 'approver_a',
        allowedProjectIds: [PROJ_A],
        sharedQuestionKey: 'q_delivery_window',
        answerText: '试图越权代答',
        targetWaitingItemIds: ['wq_other_recipient'],
        now: NOW,
      }),
    ).toThrowError(RemindersP9Error);

    // Commit single mobile answer -> resolves ONLY wq_branch_1 & wq_branch_2 with 2 distinct receipts
    const committed = service.commitMobileSingleAnswer({
      tenantId: TENANT,
      actorId: 'approver_a',
      allowedProjectIds: [PROJ_A],
      sharedQuestionKey: 'q_delivery_window',
      answerText: '统一按 2027-01-15 前完成第一批试点交付',
      now: '2026-12-28T09:10:00.000Z',
    });
    expect(committed.singleExecutionAuthority).toBe(true);
    expect(committed.resolvedWaitingItemIds).toEqual([
      'wq_branch_1',
      'wq_branch_2',
    ]);
    expect(committed.receipts).toHaveLength(2);
    expect(committed.receipts[0]?.receiptId).not.toBe(
      committed.receipts[1]?.receiptId,
    );
    expect(committed.stillWaitingItemIds).toEqual([
      'wq_branch_3_other_q',
      'wq_branch_4_indep_approval',
      'wq_branch_5_expired',
    ]);
    expect(committed.blockedIndependentApprovalIds).toEqual([
      'wq_branch_4_indep_approval',
    ]);
    expect(committed.blockedExpiredOrStaleGrantIds).toEqual([
      'wq_branch_5_expired',
    ]);
  });

  it('US-118: compares pre-decision options with counter-examples in candidate-only zone, explains ranking change on reweight & supports defer with revisit condition', () => {
    const { analysis } = service.createDecisionAnalysis({
      analysisId: 'dec_118_01',
      tenantId: TENANT,
      projectId: PROJ_A,
      title: 'Q1 客户试点部署方案决策反例评审',
      createdByActorId: 'approver_a',
      weights: { costControl: 0.7, speedToValue: 0.3 },
      options: [
        {
          optionId: 'opt_a_local_n1x',
          title: '方案 A：N1X 私有本地推理优先',
          evidence: ['本地单次推理边际成本接近零', '满足数据不出厂要求'],
          assumptions: ['本地显存满足并发峰值'],
          counterExamples: [
            {
              counterExampleId: 'ce_1',
              raisedByRole: 'infra_reviewer',
              claimChallenged: '单机可承载 20 并发',
              counterEvidence: '8B 模型长上下文压测超过 6 并发延迟翻倍',
              severity: 'high',
            },
          ],
          minimumValidationAction: '在 N1X 实机跑 10 分钟 6 并发合成压测',
          criteriaScores: { costControl: 95, speedToValue: 50 },
        },
        {
          optionId: 'opt_b_byok_cloud',
          title: '方案 B：企业 BYOK 云端优先',
          evidence: ['当天即可上线，零硬件运维'],
          assumptions: ['客户接受脱敏后走官方企业 API'],
          counterExamples: [
            {
              counterExampleId: 'ce_2',
              raisedByRole: 'finance_reviewer',
              claimChallenged: '月度预算可控在 3000 元内',
              counterEvidence: '多轮长文档重试可能突破月度限额 40%',
              severity: 'medium',
            },
          ],
          minimumValidationAction: '用 5 份脱敏合同跑一周预算预演并核对账单',
          criteriaScores: { costControl: 55, speedToValue: 95 },
        },
      ],
      now: NOW,
    });

    expect(analysis.zone).toBe('candidate_only');
    expect(analysis.sourceWriteAllowed).toBe(false);
    expect(analysis.autoEnableAllowed).toBe(false);
    expect(analysis.externalTasksEnabled).toBe(false);
    expect(analysis.rankedOptions[0]?.optionId).toBe('opt_a_local_n1x');

    // Change weight to prioritize speedToValue -> Option B overtakes Option A with explicit explanation
    const reweighted = service.reweightDecisionAnalysis({
      analysisId: 'dec_118_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      newWeights: { costControl: 0.2, speedToValue: 0.8 },
      now: '2026-12-28T10:00:00.000Z',
    });
    expect(reweighted.analysis.rankedOptions[0]?.optionId).toBe(
      'opt_b_byok_cloud',
    );
    expect(reweighted.analysis.lastRankingChanges).toHaveLength(2);
    expect(reweighted.analysis.lastRankingChanges[0]?.explanation).toContain(
      'moved from #2 to #1',
    );

    // Defer without revisitCondition -> 422
    expect(() =>
      service.deferDecisionAnalysis({
        analysisId: 'dec_118_01',
        tenantId: TENANT,
        actorId: 'approver_a',
        revisitCondition: '',
        revisitDueAt: FUTURE_EXP,
      }),
    ).toThrowError(/revisitCondition/);

    // Valid defer with revisit condition
    const deferred = service.deferDecisionAnalysis({
      analysisId: 'dec_118_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      revisitCondition: '待 N1X 6 并发合成压测报告出具后再定',
      revisitDueAt: FUTURE_EXP,
      now: '2026-12-28T10:30:00.000Z',
    });
    expect(deferred.analysis.status).toBe('deferred');
    expect(deferred.analysis.revisitCondition).toContain('N1X');
    expect(deferred.analysis.revisitDueAt).toBe(FUTURE_EXP);
  });
});
