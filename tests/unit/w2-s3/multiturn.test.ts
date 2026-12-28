import { describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  MultiTurnConversationEngine,
  MultiTurnError,
  sha256Hex,
  type ContextCitation,
} from '@/domain/conversations';

describe('W2-S3 · Multi-Turn Engine (US-013..017, 019, 058, 060..062, 071, 073, 080, 090, 099, 100)', () => {
  it('handles 3-turn ordering, history reopen zero-call, revocation hiding & final answer without auto business write (US-013, 014, 015, 019)', () => {
    const engine = new MultiTurnConversationEngine();
    const created = engine.createSession({
      tenantId: 'tenant_synth_sme',
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      actorId: 'approver_a',
      botId: 'bot_minutes_assistant',
      botKind: 'custom',
      botTitle: '纪要助手',
      title: '样本 M 会议纪要整理',
      executionMode: 'byok',
      modelId: 'enterprise-claude-sonnet',
    });
    expect(created.preSelectZeroCall).toBe(true);
    expect(created.modelCallsExecuted).toBe(0);

    const convId = created.session.conversationId;

    const t1 = engine.executeTurn({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_t1',
      prompt: '整理样本 M 三项任务，保留负责人、日期及未知项',
      simulatedReply: '1) 小林-合同核对-周三；2) 老王-样机归还-周四；3) 小林-问卷-日期待定',
    });
    const t2 = engine.executeTurn({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_t2',
      prompt: '我是小林，只列我的事项，按日期排序',
      simulatedReply: '1) 合同核对-周三；2) 问卷-日期待定（排最后）',
    });
    const t3 = engine.executeTurn({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_t3',
      prompt: '问卷改到周五，仍由我负责；按刚才更正整理最终版',
      markAsFinalAnswer: true,
      simulatedReply: '最终版：1) 合同核对-周三；2) 问卷-周五（小林负责）',
    });

    expect(t1.turn.turnIndex).toBe(1);
    expect(t2.turn.turnIndex).toBe(2);
    expect(t3.turn.turnIndex).toBe(3);
    expect(new Set([t1.versionSnapshot.runId, t2.versionSnapshot.runId, t3.versionSnapshot.runId]).size).toBe(3);
    expect(t3.autoBusinessWritePerformed).toBe(false);
    expect(t3.session.finalAnswerTurnId).toBe(t3.turn.turnId);

    // US-015: Reopening history executes 0 model calls and retrieves final version & all 3 turns
    const history = engine.openHistory({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
    });
    expect(history.openHistoryZeroCall).toBe(true);
    expect(history.modelCallsExecuted).toBe(0);
    expect(history.session.turns).toHaveLength(3);
    expect(history.session.finalAnswerTurnId).toBe(t3.turn.turnId);

    // Another actor or revoked session MUST NOT view history
    expect(() =>
      engine.openHistory({
        tenantId: 'tenant_synth_sme',
        actorId: 'unauthorized_c',
        conversationId: convId,
      }),
    ).toThrowError(MultiTurnError);

    engine.revokeSession('tenant_synth_sme', convId);
    expect(() =>
      engine.openHistory({
        tenantId: 'tenant_synth_sme',
        actorId: 'approver_a',
        conversationId: convId,
      }),
    ).toThrowError(/revoked/i);
  });

  it('isolates blank conversations & Bot switches and quarantines late-arriving responses (US-016)', () => {
    const engine = new MultiTurnConversationEngine();
    const minutesConv = engine.createSession({
      tenantId: 'tenant_synth_sme',
      projectId: 'proj_synth_pilot_a',
      actorId: 'approver_a',
      botId: 'bot_minutes',
      title: '纪要原会话',
      executionMode: 'byok',
      modelId: 'enterprise-claude-sonnet',
    }).session;

    engine.executeTurn({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: minutesConv.conversationId,
      operationId: 'op_m1',
      prompt: '样本 M 纪要内容',
      simulatedReply: '样本 M 纪要整理结果（已隔离于本会话）',
    });

    const blankSameBot = engine.createSession({
      tenantId: 'tenant_synth_sme',
      projectId: 'proj_synth_pilot_a',
      actorId: 'approver_a',
      botId: 'bot_minutes',
      botKind: 'blank',
      title: '空白新会话',
      executionMode: 'byok',
      modelId: 'enterprise-claude-sonnet',
    }).session;

    const trainingBotConv = engine.createSession({
      tenantId: 'tenant_synth_sme',
      projectId: 'proj_synth_pilot_a',
      actorId: 'approver_a',
      botId: 'bot_training',
      title: '培训助手会话',
      executionMode: 'byok',
      modelId: 'enterprise-claude-sonnet',
    }).session;

    // Blank & other-Bot previews have zero leakage from minutesConv
    const blankPreview = engine.previewContext({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: blankSameBot.conversationId,
    });
    expect(blankPreview.includedTurns).toHaveLength(0);
    expect(blankPreview.zeroHiddenLeakage).toBe(true);

    const trainingPreview = engine.previewContext({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: trainingBotConv.conversationId,
    });
    expect(trainingPreview.includedTurns).toHaveLength(0);

    // Late-arriving response from minutesConv MUST be quarantined and never shown in trainingBotConv
    const late = engine.registerLateResponse({
      originConversationId: minutesConv.conversationId,
      originBotId: 'bot_minutes',
      activeConversationId: trainingBotConv.conversationId,
      activeBotId: 'bot_training',
      runId: 'run_late_001',
    });
    expect(late.quarantined).toBe(true);
    expect(late.visibleInActiveWindow).toBe(false);
    expect(late.attributionNotice).toContain(minutesConv.conversationId);
  });

  it('previews exact context with zero hidden leakage, excluding revoked, cross-conversation, manually-removed & stage-04-disallowed items (US-058)', () => {
    const engine = new MultiTurnConversationEngine();
    const convId = engine.createSession({
      tenantId: 'tenant_synth_sme',
      projectId: 'proj_synth_pilot_a',
      actorId: 'approver_a',
      botId: 'bot_verify',
      title: '上下文预览测试',
      executionMode: 'byok',
      modelId: 'enterprise-claude-sonnet',
    }).session.conversationId;

    const citations: ContextCitation[] = [
      {
        citationId: 'cit_ok',
        title: '获授权商机摘录',
        version: 2,
        digest: sha256Hex('cit_ok_v2'),
        opportunityId: 'opp_alpha_001',
        conversationId: convId,
        authorized: true,
        revoked: false,
        stage04Permitted: true,
        tokenEstimate: 100,
      },
      {
        citationId: 'cit_removed',
        title: '手动移出引用',
        version: 1,
        digest: sha256Hex('cit_removed'),
        opportunityId: 'opp_alpha_001',
        conversationId: convId,
        authorized: true,
        revoked: false,
        stage04Permitted: true,
        tokenEstimate: 80,
      },
      {
        citationId: 'cit_revoked',
        title: '已撤权引用',
        version: 1,
        digest: sha256Hex('cit_revoked'),
        opportunityId: 'opp_alpha_001',
        conversationId: convId,
        authorized: true,
        revoked: true,
        stage04Permitted: true,
        tokenEstimate: 60,
      },
      {
        citationId: 'cit_cross_conv',
        title: '其他会话引用',
        version: 1,
        digest: sha256Hex('cit_cross'),
        opportunityId: 'opp_beta_002',
        conversationId: 'conv_other_999',
        authorized: true,
        revoked: false,
        stage04Permitted: true,
        tokenEstimate: 90,
      },
      {
        citationId: 'cit_stage04_blocked',
        title: '仅限内部原始字段',
        version: 1,
        digest: sha256Hex('cit_raw'),
        opportunityId: 'opp_alpha_001',
        conversationId: convId,
        authorized: true,
        revoked: false,
        stage04Permitted: false,
        tokenEstimate: 70,
      },
    ];

    const preview = engine.previewContext({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      citations,
      removedCitationIds: ['cit_removed'],
      stage04Restricted: true,
    });

    expect(preview.modelCallsExecuted).toBe(0);
    expect(preview.zeroHiddenLeakage).toBe(true);
    expect(preview.includedCitations.map((c) => c.citationId)).toEqual(['cit_ok']);
    expect(preview.excludedItems.map((e) => [e.itemId, e.reason])).toEqual([
      ['cit_removed', 'manually_removed'],
      ['cit_revoked', 'revoked'],
      ['cit_cross_conv', 'cross_conversation_blocked'],
      ['cit_stage04_blocked', 'stage04_field_disallowed'],
    ]);
    expect(preview.hasRevokedOrOverBudgetWarning).toBe(true);
  });

  it('enforces stop generation confirmation, mid-task model pre-select & pending-verification lock (US-017, US-061)', () => {
    const engine = new MultiTurnConversationEngine();
    const convId = engine.createSession({
      tenantId: 'tenant_synth_sme',
      projectId: 'proj_synth_pilot_a',
      actorId: 'approver_a',
      botId: 'bot_verify',
      title: '中途停止与改模型',
      executionMode: 'byok',
      modelId: 'enterprise-claude-sonnet',
    }).session.conversationId;

    const inFlight = engine.beginInFlightTurn({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      prompt: '整理全量报价风险',
    });

    // While A is running, pre-select B (0 calls) -> running turn stays attributed to A
    const preSelectB = engine.switchModel({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_preselect_b',
      targetModelId: 'enterprise-gpt-4.1',
    });
    expect(preSelectB.modelCallsExecuted).toBe(0);

    // Starting a new run BEFORE stop is confirmed MUST be rejected
    expect(() =>
      engine.executeTurn({
        tenantId: 'tenant_synth_sme',
        actorId: 'approver_a',
        conversationId: convId,
        operationId: 'op_blocked_before_stop',
        prompt: '用 B 重发',
      }),
    ).toThrowError(/Cannot start a new run/i);

    // Confirm stop on A -> incomplete draft preserved, A keeps incurred receipt, now B can run
    const stopped = engine.requestStopTurn({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      turnId: inFlight.turn.turnId,
      outcome: 'confirmed',
      incurredInputTokens: 200,
      incurredOutputTokens: 45,
    });
    expect(stopped.versionSnapshot.status).toBe('stopped_confirmed');
    expect(stopped.versionSnapshot.modelId).toBe('enterprise-claude-sonnet');
    expect(stopped.versionSnapshot.isIncompleteDraft).toBe(true);
    expect(stopped.canStartNewRun).toBe(true);

    // Now B executes a clean new run
    const runB = engine.executeTurn({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_run_b_after_stop',
      prompt: '修正后由 B 整理报价风险',
      simulatedReply: '模型 B 已基于修正后指令完成报价风险核对。',
    });
    expect(runB.versionSnapshot.modelId).toBe('enterprise-gpt-4.1');
    expect(runB.receipt.modelId).toBe('enterprise-gpt-4.1');

    // Pending verification stop locks new runs (autoRetryForbidden=true)
    const inFlight2 = engine.beginInFlightTurn({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      prompt: '二次校验',
    });
    const pendingStop = engine.requestStopTurn({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      turnId: inFlight2.turn.turnId,
      outcome: 'pending_verification',
    });
    expect(pendingStop.versionSnapshot.status).toBe('stop_pending_verification');
    expect(pendingStop.versionSnapshot.autoRetryForbidden).toBe(true);
    expect(pendingStop.canStartNewRun).toBe(false);
  });

  it('preserves old version immutably on pause/reopen & model rerun, blocks side-effect replay, and records independent leaf receipts (US-061, US-062)', () => {
    const engine = new MultiTurnConversationEngine();
    const convId = engine.createSession({
      tenantId: 'tenant_synth_sme',
      projectId: 'proj_synth_pilot_a',
      actorId: 'approver_a',
      botId: 'bot_verify',
      title: '换模型重答与旧版保留',
      executionMode: 'byok',
      modelId: 'enterprise-claude-sonnet',
    }).session.conversationId;

    const first = engine.executeTurn({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_first_a',
      prompt: '核对商机 A 缺失证据',
      sourceMaterialVersion: 1,
      simulatedReply: '模型 A 核对结论：缺失买单人签字与报价 V2 确认记录。',
    });
    const originalDigest = first.versionSnapshot.contentDigest;

    // Pause for human decision (0 model calls)
    const paused = engine.pauseForHuman({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      reason: '等待人工核对后重开',
    });
    expect(paused.session.lifecycleStatus).toBe('waiting_human');
    expect(paused.modelCallsExecuted).toBe(0);

    // Side-effect replay MUST be rejected
    expect(() =>
      engine.reopenPreservingVersion({
        tenantId: 'tenant_synth_sme',
        actorId: 'approver_a',
        conversationId: convId,
        operationId: 'op_side_effect',
        mode: 'rerun_turn_with_model',
        reason: '尝试重放审批',
        targetTurnId: first.turn.turnId,
        targetModelId: 'enterprise-gpt-4.1',
        containsSideEffectReplay: true,
      }),
    ).toThrowError(/MUST NOT replay side-effect/i);

    // Rerun turn with Model B preserving A's version immutably (default includePreviousAnswerInRerun=false)
    const rerun = engine.reopenPreservingVersion({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_rerun_b',
      mode: 'rerun_turn_with_model',
      reason: '换用 GPT-4.1 重新回答对比',
      targetTurnId: first.turn.turnId,
      targetModelId: 'enterprise-gpt-4.1',
      currentSourceMaterialVersion: 2,
      simulatedReply: '模型 B 独立重答结论：须补齐买单人签字并核对 V2 金额差异。',
    });
    expect(rerun.preservedOldVersion).toBe(true);
    expect(rerun.sourceMaterialChangedWarning).toContain('v1');
    expect(rerun.rerunTurnVersion?.versionNumber).toBe(2);
    expect(rerun.rerunTurnVersion?.includedPreviousAnswerInRerun).toBe(false);
    expect(rerun.leafReceipt?.modelId).toBe('enterprise-gpt-4.1');

    const reloadedTurn = rerun.session.turns.find(
      (t) => t.turnId === first.turn.turnId,
    )!;
    expect(reloadedTurn.versions).toHaveLength(2);
    // Old version A is 100% untouched!
    expect(reloadedTurn.versions[0]?.contentDigest).toBe(originalDigest);
    expect(reloadedTurn.versions[0]?.modelId).toBe('enterprise-claude-sonnet');
    expect(reloadedTurn.versions[1]?.modelId).toBe('enterprise-gpt-4.1');

    // Can explicitly select which version the next turn builds upon
    const switchedBack = engine.selectActiveTurnVersion({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      turnId: first.turn.turnId,
      versionId: reloadedTurn.versions[0]!.versionId,
    });
    expect(switchedBack.activeVersionId).toBe(reloadedTurn.versions[0]!.versionId);
  });

  it('handles clarifying questions without spurious paid dispatch, work-item dedupe, history search, and targeted handoff (US-071, 073, 080, 090)', () => {
    const engine = new MultiTurnConversationEngine();
    const convId = engine.createSession({
      tenantId: 'tenant_synth_sme',
      projectId: 'proj_synth_pilot_a',
      actorId: 'approver_a',
      botId: 'bot_plan',
      title: '澄清与交接会话',
      executionMode: 'byos_internal_self_use',
      byosClient: 'agy',
      modelId: 'gemini-4-neon',
    }).session.conversationId;

    const turn = engine.executeTurn({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      operationId: 'op_byos_t1',
      prompt: '梳理报价冲突项并确认下一步',
      simulatedReply: `[gemini-4-neon · ${INTERNAL_SELF_USE_NOTICE}] 已梳理报价冲突项，待确认按 V2 核对。`,
    });
    expect(turn.receipt.internalSelfUseNotice).toBe(INTERNAL_SELF_USE_NOTICE);
    expect(turn.receipt.externalCustomerDeliveryBlocked).toBe(true);

    // US-080: Open & answer clarifying question with 0 paid dispatches and no permission elevation
    const opened = engine.openClarifyingQuestion({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      workItemId: 'wi_alpha_001',
      prompt: '是否按 V2 报价整理核对单？',
      options: [
        { optionId: 'opt_v2', label: '按 V2 核对', impactSummary: '不修改源台账' },
      ],
    });
    expect(opened.modelCallsExecuted).toBe(0);
    expect(opened.session.lifecycleStatus).toBe('waiting_human');

    const answered = engine.answerClarifyingQuestion({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      questionId: opened.question.questionId,
      selectedOptionId: 'opt_v2',
      answerText: '按 V2 核对并保留 V1 差异说明',
      deviceLabel: 'iphone_safari',
    });
    expect(answered.modelCallsExecuted).toBe(0);
    expect(answered.permissionElevationOccurred).toBe(false);
    expect(answered.resumedWorkItemId).toBe('wi_alpha_001');
    expect(answered.session.lifecycleStatus).toBe('active');

    // Duplicate answer rejected to protect latest decision
    expect(() =>
      engine.answerClarifyingQuestion({
        tenantId: 'tenant_synth_sme',
        actorId: 'approver_a',
        conversationId: convId,
        questionId: opened.question.questionId,
        selectedOptionId: 'opt_v2',
      }),
    ).toThrowError(/already answered/i);

    // US-071: Conversation-to-work-item deduplication & unauthorized citation stripping
    const wi1 = engine.convertMessageToWorkItem({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      sourceMessageId: turn.turn.turnId,
      expectedDeliverable: '03 报价核查单',
      acceptanceCriteria: '列出全部金额差异与缺失签字',
      ownerActorId: 'approver_a',
      dueDate: '2026-12-30',
      citations: [
        {
          citationId: 'cit_good',
          title: '合法引用',
          version: 1,
          digest: sha256Hex('good'),
          opportunityId: 'opp_alpha_001',
          conversationId: convId,
          authorized: true,
          revoked: false,
          stage04Permitted: true,
          tokenEstimate: 50,
        },
        {
          citationId: 'cit_unauth',
          title: '无权引用',
          version: 1,
          digest: sha256Hex('unauth'),
          opportunityId: 'opp_beta_002',
          conversationId: convId,
          authorized: false,
          revoked: false,
          stage04Permitted: false,
          tokenEstimate: 50,
        },
      ],
    });
    const wi2 = engine.convertMessageToWorkItem({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      sourceMessageId: turn.turn.turnId,
      expectedDeliverable: '03 报价核查单',
      acceptanceCriteria: '列出全部金额差异与缺失签字',
      ownerActorId: 'approver_a',
      dueDate: '2026-12-30',
    });
    expect(wi1.deduplicated).toBe(false);
    expect(wi2.deduplicated).toBe(true);
    expect(wi2.record.workItemId).toBe(wi1.record.workItemId);
    expect(wi1.record.attachedCitationIds).toEqual(['cit_good']);
    expect(wi1.record.strippedUnauthorizedCitationIds).toEqual(['cit_unauth']);

    // US-073: Long history search executes 0 model calls
    const search = engine.searchConversationHistory({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      conversationId: convId,
      query: '报价冲突',
    });
    expect(search.modelCallsExecuted).toBe(0);
    expect(search.matches).toHaveLength(1);
    expect(search.lastVerifiedConclusion).toBeTruthy();

    // US-090: Targeted excerpt handoff idempotency, 0 inference when allowInference=false, zero reroute
    const h1 = engine.sendTargetedHandoff({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      operationId: 'op_handoff_arch_001',
      sourceConversationId: convId,
      targetProjectId: 'proj_synth_pilot_a',
      targetThreadId: 'conv_arch_origin',
      targetThreadTitle: '技术架构原会话',
      targetBotId: 'bot_architect',
      targetAuthorized: true,
      selectedExcerpt: '需求摘录：仅保留 V2 报价核验范围',
      sourceVersionLink: 'conv://v2#turn_1',
      returnLocation: 'conv://plan#turn_1',
      allowInference: false,
    });
    const h2 = engine.sendTargetedHandoff({
      tenantId: 'tenant_synth_sme',
      actorId: 'approver_a',
      operationId: 'op_handoff_arch_001',
      sourceConversationId: convId,
      targetProjectId: 'proj_synth_pilot_a',
      targetThreadId: 'conv_arch_origin',
      targetThreadTitle: '技术架构原会话',
      targetBotId: 'bot_architect',
      targetAuthorized: true,
      selectedExcerpt: '需求摘录：仅保留 V2 报价核验范围',
      sourceVersionLink: 'conv://v2#turn_1',
      returnLocation: 'conv://plan#turn_1',
      allowInference: false,
    });
    expect(h1.record.modelCallsExecuted).toBe(0);
    expect(h2.deduplicated).toBe(true);
    expect(h2.record.handoffId).toBe(h1.record.handoffId);

    const accepted = engine.updateTargetedHandoffStatus(
      h1.record.handoffId,
      'accepted',
    );
    expect(accepted.deliveryStatus).toBe('accepted');

    expect(() =>
      engine.sendTargetedHandoff({
        tenantId: 'tenant_synth_sme',
        actorId: 'approver_a',
        operationId: 'op_handoff_unauth',
        sourceConversationId: convId,
        targetProjectId: 'proj_synth_pilot_a',
        targetThreadId: 'conv_archived',
        targetThreadTitle: '已封存会话',
        targetBotId: 'bot_other',
        targetAuthorized: true,
        targetArchived: true,
        selectedExcerpt: 'excerpt',
        sourceVersionLink: 'link',
        returnLocation: 'loc',
        allowInference: false,
      }),
    ).toThrowError(/rerouting to another Bot is forbidden/i);
  });

  it('enforces mid-task optional/group cancellation, required-check lock, and selective failed-branch retry (US-099, US-100)', () => {
    const engine = new MultiTurnConversationEngine();
    const convId = engine.createSession({
      tenantId: 'tenant_synth_sme',
      projectId: 'proj_synth_pilot_a',
      actorId: 'approver_a',
      botId: 'bot_plan',
      title: '多支任务控制',
      executionMode: 'byok',
      modelId: 'enterprise-claude-sonnet',
    }).session.conversationId;

    const group = engine.createTaskGroup({
      conversationId: convId,
      tenantId: 'tenant_synth_sme',
      branches: [
        {
          branchId: 'br_a',
          title: '分支 A（基础核查）',
          kind: 'base',
          requiredForClosure: true,
          status: 'completed',
          attemptCount: 1,
          inputDigest: sha256Hex('input_a'),
          policyEpoch: 1,
          outputDigest: sha256Hex('out_a'),
          receiptId: 'rcpt_a_1',
          estimatedRetryCostCents: 10,
          failedAttempts: [],
        },
        {
          branchId: 'br_b_failed',
          title: '分支 B（未受理失败）',
          kind: 'parallel_worker',
          requiredForClosure: true,
          status: 'failed_not_accepted',
          attemptCount: 1,
          inputDigest: sha256Hex('input_b'),
          policyEpoch: 1,
          outputDigest: null,
          receiptId: null,
          estimatedRetryCostCents: 12,
          failedAttempts: [
            {
              attempt: 1,
              status: 'failed_not_accepted',
              reason: '上游连接明确未受理',
              recordedAt: '2026-12-28T00:10:00.000Z',
            },
          ],
        },
        {
          branchId: 'br_c',
          title: '分支 C（合规复核）',
          kind: 'required_check',
          requiredForClosure: true,
          status: 'completed',
          attemptCount: 1,
          inputDigest: sha256Hex('input_c'),
          policyEpoch: 1,
          outputDigest: sha256Hex('out_c'),
          receiptId: 'rcpt_c_1',
          estimatedRetryCostCents: 10,
          failedAttempts: [],
        },
        {
          branchId: 'br_opt',
          title: '可选竞品对比',
          kind: 'optional_compare',
          requiredForClosure: false,
          status: 'queued',
          attemptCount: 0,
          inputDigest: sha256Hex('input_opt'),
          policyEpoch: 1,
          outputDigest: null,
          receiptId: null,
          estimatedRetryCostCents: 8,
          failedAttempts: [],
        },
        {
          branchId: 'br_unknown',
          title: '断线未知分支',
          kind: 'parallel_worker',
          requiredForClosure: false,
          status: 'disconnected_unknown',
          attemptCount: 1,
          inputDigest: sha256Hex('input_u'),
          policyEpoch: 1,
          outputDigest: null,
          receiptId: null,
          estimatedRetryCostCents: 10,
          failedAttempts: [],
        },
      ],
    });

    // US-099: Cannot skip required check
    expect(() =>
      engine.applyMidTaskOverride({
        groupId: group.groupId,
        tenantId: 'tenant_synth_sme',
        action: 'skip_branch',
        branchId: 'br_c',
        reason: '想加快进度',
      }),
    ).toThrowError(/cannot be skipped/i);

    // US-099: Cancel optional branch preserves base draft and notes gap
    const afterOptCancel = engine.applyMidTaskOverride({
      groupId: group.groupId,
      tenantId: 'tenant_synth_sme',
      action: 'cancel_optional_branch',
      branchId: 'br_opt',
      reason: '无需额外竞品对比',
    });
    expect(afterOptCancel.baseDraftPreserved).toBe(true);
    expect(afterOptCancel.notedGaps[0]).toContain('可选竞品对比');

    // US-100: Disconnected unknown branch MUST block blind retry
    expect(() =>
      engine.retryFailedBranchOnly({
        groupId: group.groupId,
        tenantId: 'tenant_synth_sme',
        targetBranchId: 'br_unknown',
        reauthorizedOperationId: 'op_retry_unknown',
      }),
    ).toThrowError(/only receipt verification or manual reconciliation/i);

    // US-100: Selective retry of B reuses A (unchanged) and flags C if C's input changed
    const retried = engine.retryFailedBranchOnly({
      groupId: group.groupId,
      tenantId: 'tenant_synth_sme',
      targetBranchId: 'br_b_failed',
      reauthorizedOperationId: 'op_retry_b_v2',
      currentInputDigestsByBranch: {
        br_a: sha256Hex('input_a'),
        br_c: sha256Hex('input_c_changed'),
      },
      currentPolicyEpoch: 1,
    });
    expect(retried.retriedBranch.status).toBe('completed');
    expect(retried.retriedBranch.attemptCount).toBe(2);
    expect(retried.retriedBranch.failedAttempts).toHaveLength(1);
    expect(retried.reusedBranchIds).toEqual(['br_a']);
    expect(retried.branchesRequiringReReview).toEqual(['br_c']);
    expect(retried.group.synthesisCount).toBe(2);

    // US-099: Whole-group cancellation stops dispatch & keeps requiredForClosure true
    const cancelledGroup = engine.applyMidTaskOverride({
      groupId: group.groupId,
      tenantId: 'tenant_synth_sme',
      action: 'cancel_whole_group',
      reason: '客户暂停本次核验',
    });
    expect(cancelledGroup.status).toBe('cancelled_stopped_dispatch');
    expect(
      cancelledGroup.branches.find((b) => b.branchId === 'br_c')
        ?.requiredForClosure,
    ).toBe(true);
  });
});
