import { beforeEach, describe, expect, it } from 'vitest';
import {
  CrossBotVerificationSchema,
  OffScreenDiffSummarySchema,
  RetainToolHandoffSchema,
  SessionForkOrCompressionSchema,
  SessionPreviewConversionSchema,
} from '@contracts/extended-w3';
import {
  getSessionEnhanceP2Engine,
  resetSessionEnhanceP2Engine,
  SessionEnhanceError,
} from '@/domain/conversations/session-enhance-p2';

const TENANT = 'tenant_synth_001';
const PROJECT = 'proj_synth_pilot_a';
const ACTOR = 'single_sme_owner';
const DAY1 = '2026-12-28T03:00:00.000Z';
const DAY1_LATER = '2026-12-28T04:00:00.000Z';
const DAY2 = '2026-12-29T09:00:00.000Z';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

describe('US-083..088 Session Enhancements & Retain-Tool Handoff Engine', () => {
  beforeEach(() => {
    resetSessionEnhanceP2Engine();
  });

  // --------------------------------------------------------------------------
  // US-083: Retain-Tool Handoff Ledger
  // --------------------------------------------------------------------------
  it('US-083: creates retain-tool handoff ledger, hard-blocks workbench execution hijack, requires verified receipt to close, and supports rollback to original tool', () => {
    const engine = getSessionEnhanceP2Engine();
    const { record } = engine.createRetainToolHandoff({
      tenantId: TENANT,
      projectId: PROJECT,
      fromActorId: ACTOR,
      toActorId: 'reviewer_b',
      originalToolName: 'cursor',
      externalTaskRef: 'cursor-task-42',
      statePayload: '{"step":"draft_v1"}',
      now: DAY1,
    });

    expect(RetainToolHandoffSchema.safeParse(record.contract).success).toBe(true);
    expect(record.contract.retainOriginalTool).toBe(true);
    expect(record.workbenchRole).toBe('query_and_review_only');
    expect(record.externalToolExclusiveExecutor).toBe(true);
    expect(record.doubleDispatchBlocked).toBe(true);

    // Workbench attempts to hijack external execution -> HARD-BLOCKED (0 dispatches)
    const hijack = engine.attemptWorkbenchExecution({
      tenantId: TENANT,
      handoffId: record.contract.handoffId,
      actorId: ACTOR,
      attemptedAction: 'dispatch_duplicate_run_on_workbench',
      now: DAY1_LATER,
    });
    expect(hijack.allowed).toBe(false);
    expect(hijack.dispatchesExecuted).toBe(0);
    expect(hijack.externalToolExecutionHijackBlocked).toBe(true);
    expect(hijack.record.blockedHijackAttempts).toHaveLength(1);

    // Rollback/return to original tool cleanly without double-dispatch
    const returned = engine.returnToOriginalTool({
      tenantId: TENANT,
      handoffId: record.contract.handoffId,
      actorId: 'reviewer_b',
      reason: '需要原工具补齐测试快照后再交接',
      now: DAY1_LATER,
    });
    expect(returned.record.status).toBe('returned_to_original_tool');
    expect(returned.record.rollbackHistory).toHaveLength(1);

    // Closing with mismatched digest fails
    expect(() =>
      engine.verifyExternalReceiptAndClose({
        tenantId: TENANT,
        handoffId: record.contract.handoffId,
        verifierActorId: 'reviewer_b',
        externalReceiptId: 'rcpt_ext_001',
        receiptPayload: 'real-receipt-payload',
        expectedDigestSha256: SHA_A,
        completedAt: DAY1_LATER,
        now: DAY1_LATER,
      }),
    ).toThrow(SessionEnhanceError);

    // Closing with verified receipt succeeds
    const closed = engine.verifyExternalReceiptAndClose({
      tenantId: TENANT,
      handoffId: record.contract.handoffId,
      verifierActorId: 'reviewer_b',
      externalReceiptId: 'rcpt_ext_001',
      receiptPayload: 'real-receipt-payload',
      completedAt: DAY1_LATER,
      now: DAY1_LATER,
    });
    expect(closed.record.status).toBe('verified_closed');
    expect(closed.record.externalReceipt?.externalReceiptId).toBe('rcpt_ext_001');
  });

  // --------------------------------------------------------------------------
  // US-084: One Sentence -> Three Tasks (3 previews -> 2 work items + 1 draft; cross-day quote only)
  // --------------------------------------------------------------------------
  it('US-084: generates 3 editable previews first with 0 delegations, commits 2 work items + 1 draft only on same-day explicit confirmation', () => {
    const engine = getSessionEnhanceP2Engine();
    const { batch } = engine.createThreeTaskPreview({
      tenantId: TENANT,
      projectId: PROJECT,
      conversationId: 'conv_084_main',
      actorId: ACTOR,
      sourceSentence: '把今天客户会整理纪要、核对 03 报价、再起草一个活动提纲',
      now: DAY1,
    });

    expect(batch.status).toBe('preview_pending_confirmation');
    expect(batch.previews).toHaveLength(3);
    expect(batch.delegationsDispatched).toBe(0);
    expect(batch.committedWorkItemCount).toBe(0);
    expect(batch.committedDraftCount).toBe(0);

    // Edit preview card before confirming
    const edited = engine.editPreviewCard({
      tenantId: TENANT,
      previewBatchId: batch.previewBatchId,
      previewId: batch.previews[0]!.previewId,
      title: '整理客户会纪要（自建纪要 Bot）',
      now: DAY1,
    });
    expect(edited.batch.previews[0]?.title).toBe('整理客户会纪要（自建纪要 Bot）');

    // Unconfirmed attempt is rejected
    expect(() =>
      engine.confirmPreviewConversion({
        tenantId: TENANT,
        previewBatchId: batch.previewBatchId,
        actorId: ACTOR,
        explicitConfirmed: false,
        now: DAY1_LATER,
      }),
    ).toThrow(SessionEnhanceError);

    // Same-day explicit confirmation commits strictly 2 work items + 1 draft
    const confirmed = engine.confirmPreviewConversion({
      tenantId: TENANT,
      previewBatchId: batch.previewBatchId,
      actorId: ACTOR,
      explicitConfirmed: true,
      now: DAY1_LATER,
    });
    expect(confirmed.batch.status).toBe('committed');
    expect(confirmed.batch.committedWorkItemCount).toBe(2);
    expect(confirmed.batch.committedDraftCount).toBe(1);
    expect(confirmed.batch.delegationsDispatched).toBe(2);
    expect(confirmed.batch.committedTargets).toHaveLength(3);
    expect(
      SessionPreviewConversionSchema.safeParse(confirmed.batch.conversionContract)
        .success,
    ).toBe(true);
  });

  it('US-084: cross-day confirmation keeps quote ONLY and commits 0 work items / 0 drafts', () => {
    const engine = getSessionEnhanceP2Engine();
    const { batch } = engine.createThreeTaskPreview({
      tenantId: TENANT,
      projectId: PROJECT,
      conversationId: 'conv_084_crossday',
      actorId: ACTOR,
      sourceSentence: '明天上午前整理三件事：纪要、报价、提纲',
      now: DAY1,
    });

    const nextDayResult = engine.confirmPreviewConversion({
      tenantId: TENANT,
      previewBatchId: batch.previewBatchId,
      actorId: ACTOR,
      explicitConfirmed: true,
      now: DAY2, // Different calendar day!
    });

    expect(nextDayResult.batch.status).toBe(
      'cross_day_quote_only_reconfirm_required',
    );
    expect(nextDayResult.batch.crossDayQuoteOnly).toBe(true);
    expect(nextDayResult.batch.quoteSnapshot).toContain('引用交办原句');
    expect(nextDayResult.batch.committedWorkItemCount).toBe(0);
    expect(nextDayResult.batch.committedDraftCount).toBe(0);
    expect(nextDayResult.batch.delegationsDispatched).toBe(0);
    expect(nextDayResult.batch.committedTargets).toHaveLength(0);
  });

  // --------------------------------------------------------------------------
  // US-085: Off-Screen Changes Diff Summary
  // --------------------------------------------------------------------------
  it('US-085: merges per-item off-screen changes with direct message refs, strips revoked events, and keeps unanswered questions pending after read sync', () => {
    const engine = getSessionEnhanceP2Engine();

    engine.recordOffScreenEvent({
      tenantId: TENANT,
      conversationId: 'conv_085',
      itemKey: 'quote_alpha',
      itemTitle: '甲客户报价单',
      previousVersion: 1,
      newVersion: 2,
      changedField: 'unitPrice',
      changeDescription: '单价调整为 8800 元',
      nextAction: '请确认阶梯折扣上限',
      messageId: 'msg_003',
      turnIndex: 3,
      requiresUserReply: false,
      occurredAt: DAY1,
    });
    engine.recordOffScreenEvent({
      tenantId: TENANT,
      conversationId: 'conv_085',
      itemKey: 'quote_alpha',
      itemTitle: '甲客户报价单',
      previousVersion: 2,
      newVersion: 3,
      changedField: 'discountApproval',
      changeDescription: '是否同意增加 5% 首年优惠？',
      nextAction: '答复折扣审批问题',
      messageId: 'msg_004',
      turnIndex: 4,
      requiresUserReply: true,
      occurredAt: DAY1_LATER,
    });
    // Revoked event must be stripped
    engine.recordOffScreenEvent({
      tenantId: TENANT,
      conversationId: 'conv_085',
      itemKey: 'secret_revoked',
      itemTitle: '已撤权项目',
      previousVersion: 1,
      newVersion: 2,
      changedField: 'secret',
      changeDescription: '不应泄露的内容',
      nextAction: '不可见',
      messageId: 'msg_005',
      turnIndex: 5,
      revoked: true,
      occurredAt: DAY1_LATER,
    });

    const { diff } = engine.computeOffScreenDiff({
      tenantId: TENANT,
      actorId: ACTOR,
      conversationId: 'conv_085',
      beforeTurnCount: 2,
      now: DAY1_LATER,
    });

    expect(OffScreenDiffSummarySchema.safeParse(diff.contract).success).toBe(true);
    expect(diff.excludedRevokedCount).toBe(1);
    expect(diff.mergedItems).toHaveLength(1);
    expect(diff.mergedItems[0]?.fromVersion).toBe(1);
    expect(diff.mergedItems[0]?.latestVersion).toBe(3);
    expect(diff.mergedItems[0]?.mergedEventCount).toBe(2);
    expect(diff.mergedItems[0]?.directMessageRef.messageId).toBe('msg_004');
    expect(diff.pendingTodoQuestions).toHaveLength(1);
    expect(diff.pendingTodoQuestions[0]?.answered).toBe(false);

    // Syncing read across devices does NOT close unanswered questions!
    const afterRead = engine.syncOffScreenDiffRead({
      tenantId: TENANT,
      diffId: diff.contract.diffId,
      deviceId: 'iphone_16_pro',
      now: DAY1_LATER,
    });
    expect(afterRead.diff.readSynced).toBe(true);
    expect(afterRead.diff.readSyncedDevices).toContain('iphone_16_pro');
    expect(afterRead.diff.pendingTodoQuestions[0]?.answered).toBe(false);

    // Only explicit reply marks question answered
    const afterAnswer = engine.answerPendingQuestion({
      tenantId: TENANT,
      diffId: diff.contract.diffId,
      questionId: diff.pendingTodoQuestions[0]!.questionId,
      answerText: '同意 5% 首年优惠，仅限年付合同。',
      now: DAY1_LATER,
    });
    expect(afterAnswer.diff.pendingTodoQuestions[0]?.answered).toBe(true);
  });

  // --------------------------------------------------------------------------
  // US-086: Unsent Draft Isolation & Cross-Bot Verification (Zero Privilege Bleed)
  // --------------------------------------------------------------------------
  it('US-086: isolates local unsent draft to exact bot+device with 0 inference calls and enforces cross-bot verification without privilege bleed', () => {
    const engine = getSessionEnhanceP2Engine();

    const saved = engine.saveLocalUnsentDraft({
      tenantId: TENANT,
      actorId: ACTOR,
      botId: 'bot_alpha',
      deviceId: 'mac_studio_01',
      conversationId: 'conv_086',
      draftText: '草稿：正在准备 03 证据核对...',
      referencedCitationIds: ['cit_1'],
      attachedImageIds: ['img_1'],
      preSelectedModelId: 'byok/qwen3-max',
      now: DAY1,
    });
    expect(saved.draft.inferenceCallsExecuted).toBe(0);

    // Same bot + same device restores draft cleanly
    const restored = engine.getLocalUnsentDraft({
      tenantId: TENANT,
      actorId: ACTOR,
      botId: 'bot_alpha',
      deviceId: 'mac_studio_01',
      conversationId: 'conv_086',
    });
    expect(restored?.draftText).toBe('草稿：正在准备 03 证据核对...');

    // Bot B cannot see Bot A's draft
    expect(
      engine.getLocalUnsentDraft({
        tenantId: TENANT,
        actorId: ACTOR,
        botId: 'bot_beta_verifier',
        deviceId: 'mac_studio_01',
        conversationId: 'conv_086',
      }),
    ).toBeNull();

    // Another device cannot see unsent local draft
    expect(
      engine.getLocalUnsentDraft({
        tenantId: TENANT,
        actorId: ACTOR,
        botId: 'bot_alpha',
        deviceId: 'iphone_other_02',
        conversationId: 'conv_086',
      }),
    ).toBeNull();

    // Self-verification is forbidden
    expect(() =>
      engine.runCrossBotVerification({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        primaryBotId: 'bot_alpha',
        verifierBotId: 'bot_alpha',
        primaryPermissions: ['read:opportunity', 'write:release'],
        verifierPermissions: ['read:opportunity'],
        sourceArtifactContent: 'artifact-body',
        verdict: 'consistent',
        findings: [],
        now: DAY1,
      }),
    ).toThrow(SessionEnhanceError);

    // Cross-bot verification blocks privilege bleed: verifier CANNOT inherit primary's write:release or read:raw_customer
    const verified = engine.runCrossBotVerification({
      tenantId: TENANT,
      projectId: PROJECT,
      actorId: ACTOR,
      primaryBotId: 'bot_alpha',
      verifierBotId: 'bot_beta_verifier',
      primaryPermissions: ['read:raw_customer', 'write:release', 'read:shared_artifact'],
      verifierPermissions: ['read:shared_artifact'],
      requestedVerifierPermissions: ['read:shared_artifact', 'write:release', 'read:raw_customer'],
      sourceArtifactContent: 'approved-excerpt-v1',
      verdict: 'consistent',
      findings: ['数值与共享摘要一致'],
      now: DAY1_LATER,
    });

    expect(
      CrossBotVerificationSchema.safeParse(verified.record.contract).success,
    ).toBe(true);
    expect(verified.record.inheritedPrimaryPrivileges).toEqual([]);
    expect(verified.record.privilegeBleedBlocked).toBe(true);
    expect(verified.record.primaryDraftVisibleToVerifier).toBe(false);
    expect(verified.record.effectiveVerifierPermissions).toEqual(['read:shared_artifact']);
    expect(verified.record.blockedEscalations).toEqual([
      'write:release',
      'read:raw_customer',
    ]);
  });

  // --------------------------------------------------------------------------
  // US-087: Long Conversation Compression Preserving Citations & Revocations
  // --------------------------------------------------------------------------
  it('US-087: compresses long conversation while NEVER dropping evidence citations, revocation tombstones, or prohibitions, and honors planning-only continuation', () => {
    const engine = getSessionEnhanceP2Engine();

    const { record } = engine.compressConversation({
      tenantId: TENANT,
      projectId: PROJECT,
      actorId: ACTOR,
      sourceConversationId: 'conv_long_087',
      maxSummaryTokenBudget: 96, // Tight token budget — still MUST NEVER drop revocations or citations!
      messages: [
        {
          messageId: 'm_01',
          turnIndex: 1,
          role: 'user',
          category: 'goal',
          content: '目标：完成 Q1 试点客户交付方案评审',
        },
        {
          messageId: 'm_02',
          turnIndex: 2,
          role: 'assistant',
          category: 'superseded',
          content: '旧说法：默认采用按月自动续费',
          supersededByMessageId: 'm_04',
        },
        {
          messageId: 'm_03',
          turnIndex: 3,
          role: 'user',
          category: 'prohibition',
          content: '禁令：禁止直接外发给客户，只输出规划建议不直接执行写操作',
        },
        {
          messageId: 'm_04',
          turnIndex: 4,
          role: 'assistant',
          category: 'decision',
          content: '有效决定：仅采用人工确认年付方案，禁止自动续费',
          citations: [
            {
              citationId: 'cit_pricing_01',
              title: '定价审批纪要 v2',
              contentSha256: SHA_A,
            },
          ],
        },
        {
          messageId: 'm_05',
          turnIndex: 5,
          role: 'assistant',
          category: 'discussion',
          content: '已被撤权的敏感正文绝对不能出现在压缩摘要中',
          revoked: true,
          revokedResourceId: 'res_revoked_009',
          revokedAt: DAY1,
          revokedControlEpoch: 7,
        },
        {
          messageId: 'm_06',
          turnIndex: 6,
          role: 'user',
          category: 'todo',
          content: '待办：补齐买方签字日期',
          citations: [
            {
              citationId: 'cit_contract_02',
              title: '合同附件核验表',
              contentSha256: SHA_B,
            },
          ],
        },
      ],
      now: DAY1,
    });

    expect(
      SessionForkOrCompressionSchema.safeParse(record.contract).success,
    ).toBe(true);
    expect(record.originalThreadPreserved).toBe(true);
    expect(record.revocationStatePreserved).toBe(true);
    expect(record.evidenceCitationsPreserved).toBe(true);

    // Every category structured & traceable to sourceMessageId
    expect(record.goals[0]?.sourceMessageId).toBe('m_01');
    expect(record.supersededStatements[0]?.supersededByMessageId).toBe('m_04');
    expect(record.prohibitions[0]?.sourceMessageId).toBe('m_03');
    expect(record.activeDecisions[0]?.sourceMessageId).toBe('m_04');
    expect(record.todos[0]?.sourceMessageId).toBe('m_06');

    // NEVER drops evidence citations or revocation state!
    expect(record.preservedCitations).toHaveLength(2);
    expect(record.preservedRevocations).toHaveLength(1);
    expect(record.preservedRevocations[0]?.resourceId).toBe('res_revoked_009');
    expect(record.preservedRevocations[0]?.controlEpoch).toBe(7);
    expect(record.preservedRevocations[0]?.redacted).toBe(true);

    // Revoked body text MUST NOT leak anywhere in the serialized compressed record
    expect(JSON.stringify(record)).not.toContain('已被撤权的敏感正文');

    // Continuing with "下一步呢" yields planning_advice_only with 0 side effects
    const continuation = engine.continueCompressedConversation({
      tenantId: TENANT,
      operationId: record.contract.operationId,
      prompt: '下一步呢',
      now: DAY1_LATER,
    });
    expect(continuation.responseMode).toBe('planning_advice_only');
    expect(continuation.sideEffectsExecuted).toBe(0);
    expect(continuation.honoredProhibitions).toHaveLength(1);
    expect(continuation.preservedRevocationCount).toBe(1);
  });

  // --------------------------------------------------------------------------
  // US-088: Forked Exploratory Branch Isolated From Main Thread
  // --------------------------------------------------------------------------
  it('US-088: forks exploratory branch from mid-thread with isolated messages & usage, adopts only selected diffs into new main version, and supports rollback', () => {
    const engine = getSessionEnhanceP2Engine();

    const { workspace } = engine.forkConversationBranch({
      tenantId: TENANT,
      projectId: PROJECT,
      actorId: ACTOR,
      mainConversationId: 'conv_main_088',
      forkFromMessageId: 'msg_2',
      mainMessages: [
        {
          messageId: 'msg_1',
          turnIndex: 1,
          role: 'user',
          content: '需求：制定 Q1 市场投放策略',
          tokensUsed: 120,
          createdAt: DAY1,
        },
        {
          messageId: 'msg_2',
          turnIndex: 2,
          role: 'assistant',
          content: '主线方案 A：聚焦华东区域线下沙龙',
          tokensUsed: 280,
          createdAt: DAY1,
        },
        {
          messageId: 'msg_3',
          turnIndex: 3,
          role: 'user',
          content: '主线继续细化华东场地预算',
          tokensUsed: 100,
          createdAt: DAY1,
        },
      ],
      now: DAY1,
    });

    expect(
      SessionForkOrCompressionSchema.safeParse(workspace.contract).success,
    ).toBe(true);
    expect(workspace.branchIsolatedFromMain).toBe(true);
    expect(workspace.mainUsageTokens).toBe(500);
    expect(workspace.branchUsageTokens).toBe(0);
    expect(workspace.branchMessages).toHaveLength(2); // Forked from msg_2 (does not include msg_3)

    // Explore alternatives on branch -> main thread stays 100% untouched!
    const b1 = engine.appendBranchMessage({
      tenantId: TENANT,
      operationId: workspace.contract.operationId,
      role: 'user',
      content: '备选方案 B：改为线上直播 + 案例白皮书下载',
      tokensUsed: 90,
      now: DAY1_LATER,
    });
    const b2 = engine.appendBranchMessage({
      tenantId: TENANT,
      operationId: workspace.contract.operationId,
      role: 'assistant',
      content: '方案 B 预估获客成本降低 35%，适合 10-50 人 SME 客户',
      tokensUsed: 210,
      now: DAY1_LATER,
    });

    expect(b2.workspace.branchUsageTokens).toBe(300);
    expect(b2.workspace.mainUsageTokens).toBe(500); // Independent usage!
    expect(b2.workspace.mainActiveVersion).toBe(1);
    expect(b2.workspace.mainVersionHistory[0]?.messages).toHaveLength(3); // Untouched!

    // Explicitly adopt ONLY b2 into main thread -> creates main version 2
    const adopted = engine.adoptBranchDiffToMain({
      tenantId: TENANT,
      operationId: workspace.contract.operationId,
      actorId: ACTOR,
      selectedMessageIds: [b2.message.messageId],
      diffSummary: '引入线上直播获客成本对比结论',
      applicabilityConditions: '仅适用于 10-50 人规模 SME 批次',
      now: DAY1_LATER,
    });

    expect(adopted.newMainVersion).toBe(2);
    expect(adopted.workspace.mainActiveVersion).toBe(2);
    expect(adopted.workspace.mainVersionHistory).toHaveLength(2);
    expect(adopted.workspace.mainVersionHistory[1]?.messages).toHaveLength(4);
    expect(adopted.workspace.mainVersionHistory[1]?.adoptedDiffs[0]?.selectedMessageIds).toEqual([
      b2.message.messageId,
    ]);
    // b1 was NOT selected, so only b2 is adopted
    expect(adopted.workspace.mainVersionHistory[1]?.adoptedDiffs[0]?.selectedMessageIds).not.toContain(
      b1.message.messageId,
    );

    // Rollback main thread to version 1 cleanly without destroying branch
    const rolled = engine.rollbackMainThreadVersion({
      tenantId: TENANT,
      operationId: workspace.contract.operationId,
      targetVersion: 1,
      now: DAY1_LATER,
    });
    expect(rolled.workspace.mainActiveVersion).toBe(1);
    expect(rolled.activeSnapshot.messages).toHaveLength(3);
    expect(rolled.workspace.branchMessages).toHaveLength(4); // Branch preserved!
  });
});
