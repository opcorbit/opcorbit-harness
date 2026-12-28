import { describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE, type Actor } from '@contracts/identity';
import {
  UsageRollupError,
  UsageRollupStore,
  validateModelReceiptBinding,
  type LeafMeteringEventInput,
} from '@/ai/metering';

function makeBaseLeaf(
  overrides: Partial<LeafMeteringEventInput> & {
    leafRequestId: string;
    operationId: string;
  },
): LeafMeteringEventInput {
  return {
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    projectName: '项目甲 · 商机试点',
    workItemId: 'wi_alpha_001',
    workItemTitle: '商机 A 核证',
    branchId: 'branch_main',
    conversationId: 'conv_alpha_01',
    conversationTitle: '商机 A 主会话',
    answerId: 'ans_01',
    answerLabel: '第 1 轮回答',
    turnIndex: 1,
    botId: 'bot_research',
    botName: '商机查证 Bot',
    runId: 'run_01',
    actorId: 'approver_a',
    connectionId: 'conn_byok_01',
    executionPath: 'byok',
    channelSource: 'byok_api',
    accountId: 'acct_byok_a',
    accountKind: 'byok_enterprise',
    requestedModel: 'gemini-2.5-pro',
    actualModel: 'gemini-2.5-pro-202612',
    approvedModelBinding: 'gemini-2.5-pro-202612',
    stopReason: 'end_turn',
    outcomeStatus: 'completed',
    billingBasis: 'currency_api',
    currency: 'CNY',
    costStatus: 'settled',
    settledCostMicros: 2_000_000,
    heldReservationMicros: 0,
    unknownCostUpperBoundMicros: 0,
    inputTokens: 10_000,
    outputTokens: 2_000,
    cachedInputTokens: 3_000,
    reasoningTokens: 500,
    toolCallCount: 1,
    durationMs: 3_000,
    createdAt: '2026-12-27T10:00:00.000Z',
    updatedAt: '2026-12-27T10:00:03.000Z',
    ...overrides,
  };
}

describe('W2-S5 Hierarchical Leaf-Request Usage Rollup (US-063..068, US-105, Q04)', () => {
  it('US-063: verifies actual model vs requested model, marks 版本不可见 without copying requestedModel, and halts on binding mismatch', () => {
    const hidden = validateModelReceiptBinding({
      requestedModel: 'agy-pro',
      actualModel: null,
      executionPath: 'byos_internal_self_use',
    });
    expect(hidden.ok).toBe(true);
    expect(hidden.actualModel).toBeNull();
    expect(hidden.actualModelDisplay).toBe('版本不可见');
    expect(hidden.visibility).toBe('client_native_version_hidden');

    const strictMissing = validateModelReceiptBinding({
      requestedModel: 'gemini-2.5-pro',
      actualModel: null,
      executionPath: 'byok',
      requireStrictBindingProof: true,
    });
    expect(strictMissing.ok).toBe(false);
    expect(strictMissing.blocksRealConnection).toBe(true);
    expect(strictMissing.blocksApprovalPromotion).toBe(true);

    const mismatch = validateModelReceiptBinding({
      requestedModel: 'gemini-2.5-pro',
      actualModel: 'gemini-2.0-flash-unexpected',
      approvedModelBinding: 'gemini-2.5-pro-202612',
      executionPath: 'byok',
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.visibility).toBe('mismatch_anomaly');
    expect(mismatch.blocksSubsequentCalls).toBe(true);
    expect(mismatch.blocksApprovalPromotion).toBe(true);
  });

  it('US-064: rolls up 2 unique model requests per answer without double-counting cached/reasoning sub-items or conflating tool calls', () => {
    const store = new UsageRollupStore();

    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_turn1_req1',
        operationId: 'op_turn1_req1',
        answerId: 'ans_turn_1',
        inputTokens: 10_000,
        outputTokens: 2_000,
        cachedInputTokens: 4_000, // sub-item of inputTokens
        reasoningTokens: 600, // sub-item of outputTokens
        toolCallCount: 3,
        settledCostMicros: 1_500_000,
      }),
    );

    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_turn1_req2',
        operationId: 'op_turn1_req2',
        answerId: 'ans_turn_1',
        inputTokens: 5_000,
        outputTokens: 1_000,
        cachedInputTokens: 2_000,
        reasoningTokens: 300,
        toolCallCount: 2,
        settledCostMicros: 800_000,
      }),
    );

    // Partial missing token leaf
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_turn2_partial',
        operationId: 'op_turn2_partial',
        answerId: 'ans_turn_2',
        inputTokens: 4_000,
        outputTokens: null,
        cachedInputTokens: null,
        reasoningTokens: null,
        toolCallCount: 1,
        settledCostMicros: 400_000,
      }),
    );

    const summary = store.summarize({ tenantId: 'tenant_synth_001' });
    const ans1 = summary.byAnswer.find((b) => b.key === 'ans_turn_1')!;
    expect(ans1.leafRequestCount).toBe(2);
    expect(ans1.modelCallCount).toBe(2); // NOT 2 + 5 tool calls
    expect(ans1.toolCallCount).toBe(5);
    expect(ans1.tokens.knownInputTokens).toBe(15_000);
    expect(ans1.tokens.knownOutputTokens).toBe(3_000);
    // Total tokens = 15,000 + 3,000 = 18,000 (cached 6,000 + reasoning 900 NOT double-counted!)
    expect(ans1.tokens.knownTotalTokens).toBe(18_000);
    expect(ans1.tokens.knownCachedInputTokens).toBe(6_000);
    expect(ans1.tokens.knownReasoningTokens).toBe(900);
    expect(ans1.settledCostMicros).toBe(2_300_000);

    const ans2 = summary.byAnswer.find((b) => b.key === 'ans_turn_2')!;
    expect(ans2.tokens.partialTokenRequestCount).toBe(1);
    expect(ans2.tokens.knownInputTokens).toBe(4_000);
    expect(ans2.tokens.knownTotalTokens).toBe(0);
  });

  it('US-065 & US-068: separates currencies (CNY vs USD), preserves stopped/failed/retried rows, and deduplicates repeat/late receipts', () => {
    const store = new UsageRollupStore();

    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_cny_ok',
        operationId: 'op_cny_ok',
        currency: 'CNY',
        settledCostMicros: 2_000_000,
        outcomeStatus: 'completed',
      }),
    );
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_usd_stopped',
        operationId: 'op_usd_stopped',
        currency: 'USD',
        settledCostMicros: 1_200_000,
        outcomeStatus: 'stopped',
        stopReason: 'stopped_by_user',
      }),
    );
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_cny_late',
        operationId: 'op_cny_late',
        currency: 'CNY',
        costStatus: 'pending_remote_unknown',
        outcomeStatus: 'pending_unknown',
        settledCostMicros: null,
        heldReservationMicros: 4_000_000,
        unknownCostUpperBoundMicros: 4_500_000,
      }),
    );

    // Duplicate delivery of settled leaf & pending leaf (refresh / webhook replay)
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_cny_ok',
        operationId: 'op_cny_ok',
        currency: 'CNY',
        settledCostMicros: 2_000_000,
      }),
    );

    const beforeLate = store.summarize({ tenantId: 'tenant_synth_001' });
    expect(beforeLate.totals.leafRequestCount).toBe(3); // deduped!
    expect(beforeLate.totals.hasMixedCurrencies).toBe(true);
    // Multi-currency scalar is null so CNY & USD are NEVER summed into one number
    expect(beforeLate.totals.settledCostMicros).toBeNull();
    expect(beforeLate.totals.costsByCurrency.CNY.settledCostMicros).toBe(2_000_000);
    expect(beforeLate.totals.costsByCurrency.USD.settledCostMicros).toBe(1_200_000);
    expect(beforeLate.totals.costsByCurrency.CNY.heldReservationMicros).toBe(4_000_000);
    expect(beforeLate.totals.costsByCurrency.CNY.unknownCostUpperBoundMicros).toBe(4_500_000);
    expect(beforeLate.totals.stoppedOrFailedCount).toBe(1);

    // Late receipt arrives for leaf_cny_late -> updates SAME record, releases reservation
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_cny_late',
        operationId: 'op_cny_late',
        currency: 'CNY',
        costStatus: 'settled',
        outcomeStatus: 'completed',
        settledCostMicros: 3_100_000,
        heldReservationMicros: 0,
        unknownCostUpperBoundMicros: 0,
      }),
    );
    // Duplicate late receipt arrives again -> MUST NOT double charge!
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_cny_late',
        operationId: 'op_cny_late',
        currency: 'CNY',
        costStatus: 'settled',
        outcomeStatus: 'completed',
        settledCostMicros: 3_100_000,
        heldReservationMicros: 0,
        unknownCostUpperBoundMicros: 0,
      }),
    );

    const afterLate = store.summarize({ tenantId: 'tenant_synth_001' });
    expect(afterLate.totals.leafRequestCount).toBe(3);
    expect(afterLate.totals.costsByCurrency.CNY.settledCostMicros).toBe(5_100_000);
    expect(afterLate.totals.costsByCurrency.CNY.heldReservationMicros).toBe(0);
    expect(afterLate.totals.costsByCurrency.CNY.unknownCostUpperBoundMicros).toBe(0);
  });

  it('rejects unresolved currency leaf with unknownCostUpperBoundMicros === 0 (unknown is NEVER zero)', () => {
    const store = new UsageRollupStore();
    expect(() =>
      store.recordLeafEvent(
        makeBaseLeaf({
          leafRequestId: 'leaf_bad_zero_unknown',
          operationId: 'op_bad_zero_unknown',
          costStatus: 'pending_remote_unknown',
          outcomeStatus: 'pending_unknown',
          settledCostMicros: null,
          heldReservationMicros: 0,
          unknownCostUpperBoundMicros: 0,
        }),
      ),
    ).toThrow(UsageRollupError);
  });

  it('US-105 (Q04): 5-leaf cross-channel parent rollup, duplicate first receipt, late settlement of ¥4 held -> ¥3 settled, and cross-dimension reconciliation', () => {
    const store = new UsageRollupStore();

    // 1. Research ¥2
    const researchLeaf = makeBaseLeaf({
      leafRequestId: 'leaf_us105_1_research',
      operationId: 'op_us105_1',
      workItemId: 'wi_us105',
      branchId: 'br_research',
      answerId: 'ans_us105_1',
      botId: 'bot_research',
      botName: '调研 Bot',
      settledCostMicros: 2_000_000,
    });
    store.recordLeafEvent(researchLeaf);

    // 2. Review 1 ¥3
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_us105_2_review1',
        operationId: 'op_us105_2',
        workItemId: 'wi_us105',
        branchId: 'br_review1',
        answerId: 'ans_us105_2',
        botId: 'bot_review_1',
        botName: '评审一 Bot',
        settledCostMicros: 3_000_000,
      }),
    );

    // 3. Review 2: subscription eligibility verified, quota unavailable, tokens unknown
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_us105_3_review2_sub',
        operationId: 'op_us105_3',
        workItemId: 'wi_us105',
        branchId: 'br_review2',
        answerId: 'ans_us105_3',
        botId: 'bot_review_2',
        botName: '评审二订阅 Bot',
        executionPath: 'byos_internal_self_use',
        channelSource: 'byos_agy',
        accountKind: 'byos_internal_self_use',
        byosClient: 'agy',
        requestedModel: 'agy-native',
        actualModel: null,
        approvedModelBinding: null,
        billingBasis: 'subscription_quota',
        currency: null,
        costStatus: 'subscription_quota_only',
        settledCostMicros: null,
        heldReservationMicros: 0,
        unknownCostUpperBoundMicros: 0,
        inputTokens: null,
        outputTokens: null,
        cachedInputTokens: null,
        reasoningTokens: null,
        subscriptionQuotaSnapshot: {
          eligible: true,
          eligibilityVerified: true,
          remainingQuotaLabel: null,
          quotaSourceStatus: 'unavailable_unknown',
          updatedAt: '2026-12-27T10:10:00.000Z',
        },
      }),
    );

    // 4. Review 3: local N1X vLLM 20 seconds (non-free)
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_us105_4_review3_local',
        operationId: 'op_us105_4',
        workItemId: 'wi_us105',
        branchId: 'br_review3',
        answerId: 'ans_us105_4',
        botId: 'bot_review_3',
        botName: '评审三本地 Bot',
        executionPath: 'n1x_vllm',
        channelSource: 'n1x_vllm',
        accountKind: 'n1x_local_compute',
        requestedModel: 'qwen3-32b-awq',
        actualModel: 'qwen3-32b-awq',
        approvedModelBinding: 'qwen3-32b-awq',
        billingBasis: 'local_compute_time',
        currency: null,
        costStatus: 'local_compute_only',
        settledCostMicros: null,
        heldReservationMicros: 0,
        unknownCostUpperBoundMicros: 0,
        durationMs: 20_000,
      }),
    );

    // 5. Summary reserved ¥4 pending unknown
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_us105_5_summary_pending',
        operationId: 'op_us105_5',
        workItemId: 'wi_us105',
        branchId: 'br_summary',
        answerId: 'ans_us105_5',
        botId: 'bot_summary',
        botName: '汇总 Bot',
        costStatus: 'pending_remote_unknown',
        outcomeStatus: 'pending_unknown',
        settledCostMicros: null,
        heldReservationMicros: 4_000_000,
        unknownCostUpperBoundMicros: 4_000_000,
        inputTokens: null,
        outputTokens: null,
        cachedInputTokens: null,
        reasoningTokens: null,
      }),
    );

    // Duplicate delivery of first leaf (Research ¥2)
    store.recordLeafEvent(researchLeaf);

    // Snapshot 1: known ¥5, held ¥4, unknown upper bound ¥4, subscription unknown, local 20s
    const snap1 = store.summarize({ tenantId: 'tenant_synth_001', workItemId: 'wi_us105' });
    expect(snap1.reconciliationCheck.uniqueLeafCount).toBe(5);
    expect(snap1.reconciliationCheck.parentDoubleCountDetected).toBe(false);
    expect(snap1.reconciliationCheck.crossDimensionConsistent).toBe(true);
    expect(snap1.totals.settledCostMicros).toBe(5_000_000);
    expect(snap1.totals.heldReservationMicros).toBe(4_000_000);
    expect(snap1.totals.unknownCostUpperBoundMicros).toBe(4_000_000);
    expect(snap1.totals.localComputeUsage.durationMs).toBe(20_000);
    expect(snap1.totals.localComputeUsage.pricingLabel).toContain('非免费');
    expect(snap1.totals.subscriptionUsage.unknownTokenCount).toBe(1);
    expect(snap1.totals.subscriptionUsage.eligibilityVerifiedCount).toBe(1);
    expect(snap1.totals.subscriptionUsage.quotaUnavailableCount).toBe(1);
    expect(snap1.executionModeDisclaimer.containsByosInternalSelfUse).toBe(true);
    expect(snap1.executionModeDisclaimer.internalSelfUseNotice).toBe(
      INTERNAL_SELF_USE_NOTICE,
    );

    // Late settlement arrives for Summary: actual ¥3, held reservation released
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_us105_5_summary_pending',
        operationId: 'op_us105_5',
        workItemId: 'wi_us105',
        branchId: 'br_summary',
        answerId: 'ans_us105_5',
        botId: 'bot_summary',
        botName: '汇总 Bot',
        costStatus: 'settled',
        outcomeStatus: 'completed',
        settledCostMicros: 3_000_000,
        heldReservationMicros: 0,
        unknownCostUpperBoundMicros: 0,
      }),
    );

    // Snapshot 2: ¥8 settled, ¥0 held, ¥0 unknown upper bound, subscription still unknown, all 6 dimensions reconcile
    const snap2 = store.summarize({ tenantId: 'tenant_synth_001', workItemId: 'wi_us105' });
    expect(snap2.reconciliationCheck.uniqueLeafCount).toBe(5);
    expect(snap2.reconciliationCheck.crossDimensionConsistent).toBe(true);
    expect(snap2.totals.settledCostMicros).toBe(8_000_000);
    expect(snap2.totals.heldReservationMicros).toBe(0);
    expect(snap2.totals.unknownCostUpperBoundMicros).toBe(0);
    expect(snap2.totals.subscriptionUsage.unknownTokenCount).toBe(1);

    // Cross-dimension trace: leaf_us105_1_research appears in every dimension exactly once
    for (const dim of [
      snap2.byAnswer,
      snap2.byConversation,
      snap2.byBot,
      snap2.byWorkItem,
      snap2.byProject,
      snap2.byExecutionPath,
    ]) {
      const hits = dim.filter((b) =>
        b.leafRequestIds.includes('leaf_us105_1_research'),
      );
      expect(hits).toHaveLength(1);
    }
  });

  it('US-066 & US-067: enforces actor RBAC project visibility, period filters, and 4-channel separation', () => {
    const store = new UsageRollupStore({
      nowMs: () => Date.parse('2026-12-27T12:00:00.000Z'),
    });

    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_proj_a_today',
        operationId: 'op_a_today',
        projectId: 'proj_synth_pilot_a',
        createdAt: '2026-12-27T10:00:00.000Z',
        settledCostMicros: 2_000_000,
      }),
    );
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_proj_a_old',
        operationId: 'op_a_old',
        projectId: 'proj_synth_pilot_a',
        createdAt: '2026-11-10T10:00:00.000Z',
        settledCostMicros: 9_000_000,
      }),
    );
    store.recordLeafEvent(
      makeBaseLeaf({
        leafRequestId: 'leaf_proj_b_secret',
        operationId: 'op_b_secret',
        projectId: 'proj_synth_pilot_b',
        createdAt: '2026-12-27T11:00:00.000Z',
        settledCostMicros: 50_000_000,
      }),
    );

    const actorA: Actor = {
      actorId: 'approver_a',
      tenantId: 'tenant_synth_001',
      displayName: '负责人甲',
      role: 'opportunity_approver',
      allowedProjectIds: ['proj_synth_pilot_a'],
      active: true,
    };

    const todayOnly = store.summarizeForActor(actorA, {
      period: 'today',
      timezone: 'Asia/Shanghai',
    });
    expect(todayOnly.totals.leafRequestCount).toBe(1);
    expect(todayOnly.totals.settledCostMicros).toBe(2_000_000);
    expect(todayOnly.byProject.map((p) => p.key)).toEqual(['proj_synth_pilot_a']);
    // Must NEVER leak Project B's ¥50 into totals
    expect(todayOnly.leafEvents.some((e) => e.projectId === 'proj_synth_pilot_b')).toBe(
      false,
    );

    // Channel breakdown always includes all 4 distinct sources
    expect(todayOnly.channelBreakdown.map((c) => c.channelSource)).toEqual([
      'byok_api',
      'byos_agy',
      'byos_codex',
      'n1x_vllm',
    ]);
  });
});
