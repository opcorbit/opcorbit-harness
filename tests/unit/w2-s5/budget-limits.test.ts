import { describe, expect, it } from 'vitest';
import {
  BudgetGuardEngine,
  BudgetGuardError,
  MeteringLedger,
  computeBudgetBindingDigest,
} from '@/ai/metering';

function createGuardFixture(initialBalanceMicros = 10_000_000) {
  const ledger = new MeteringLedger();
  ledger.createAccount({
    accountId: 'acct_byok_shared',
    tenantId: 'tenant_synth_001',
    accountKind: 'byok_enterprise',
    currency: 'CNY',
    initialBalanceMicros,
  });

  const guard = new BudgetGuardEngine(ledger);
  guard.registerLimit({
    limitId: 'lim_shared_byok',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    accountId: 'acct_byok_shared',
    accountKind: 'byok_enterprise',
    currency: 'CNY',
    hardBudgetCapMicros: initialBalanceMicros,
    perTurnMaxCostMicros: 10_000_000,
    maxToolCallsPerTurn: 4,
    maxModelRequestsPerTurn: 6,
    maxOutputTokensPerRequest: 4096,
    updatedBy: 'single_sme_owner',
  });

  return { ledger, guard };
}

describe('W2-S5 Budget & Quota Guards (US-025, US-059, US-103, #08, #13)', () => {
  it('US-059: pre-send budget preview invokes zero models, separates known estimate vs max cap, and blocks unknown price boundaries', () => {
    const { ledger, guard } = createGuardFixture(10_000_000);

    const validPreview = guard.previewBudgetBeforeSend({
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      accountId: 'acct_byok_shared',
      executionPath: 'byok',
      requestedModel: 'gemini-2.5-pro',
      questionText: '核对商机 A 报价差异',
      referenceIds: ['ev_quote_1', 'ev_quote_2'],
      estimatedInputTokens: 6_000,
      maxOutputTokens: 2_048,
      estimatedCostMicros: 1_800_000,
      maxAllowedCostMicros: 4_000_000,
      requestedToolCalls: 2,
      requestedModelRequests: 2,
      priceBoundaryKnown: true,
    });

    expect(validPreview.modelInvoked).toBe(false);
    expect(validPreview.canDispatch).toBe(true);
    expect(validPreview.knownEstimateDisplay).toBe('¥1.80');
    expect(validPreview.maxAllowedCostDisplay).toBe('¥4.00');
    expect(validPreview.silentFallbackForbidden).toBe(true);
    // Pure preview: account reservedMicros stays 0
    expect(ledger.getAccountSnapshot('acct_byok_shared').reservedMicros).toBe(0);

    // Unknown price boundary -> MUST block, NEVER estimate as 0
    const unknownBoundary = guard.previewBudgetBeforeSend({
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      accountId: 'acct_byok_shared',
      executionPath: 'byok',
      requestedModel: 'custom-unpriced-model',
      questionText: '核对商机 A 报价差异',
      referenceIds: ['ev_quote_1'],
      estimatedInputTokens: null,
      maxOutputTokens: 2_048,
      estimatedCostMicros: null,
      maxAllowedCostMicros: null,
      requestedToolCalls: 1,
      requestedModelRequests: 1,
      priceBoundaryKnown: false,
    });

    expect(unknownBoundary.modelInvoked).toBe(false);
    expect(unknownBoundary.canDispatch).toBe(false);
    expect(unknownBoundary.knownEstimateDisplay).toBe('未知');
    expect(unknownBoundary.maxAllowedCostDisplay).toBe('未知');
    expect(unknownBoundary.blockingReasons.some((r) => r.includes('禁止按零估计'))).toBe(
      true,
    );
  });

  it('US-103 (#08): two Bots concurrently request ¥8 each from ¥10 shared BYOK pool -> ONLY ONE succeeds (¥2 left), other blocked with ¥6 shortfall', async () => {
    const { ledger, guard } = createGuardFixture(10_000_000); // ¥10.00 remaining

    const attempts = await Promise.allSettled([
      guard.reserveForDispatchAtomic({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        accountId: 'acct_byok_shared',
        operationId: 'op_bot_alpha_001',
        leafOperationId: 'leaf_bot_alpha_001',
        executionPath: 'byok',
        requestedModel: 'gemini-2.5-pro',
        requestedHardCapMicros: 8_000_000, // ¥8.00
        hardCapGuaranteed: true,
        branchId: 'branch_bot_a',
        simulateAsyncDelayMs: 5,
      }),
      guard.reserveForDispatchAtomic({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        accountId: 'acct_byok_shared',
        operationId: 'op_bot_beta_001',
        leafOperationId: 'leaf_bot_beta_001',
        executionPath: 'byok',
        requestedModel: 'gemini-2.5-pro',
        requestedHardCapMicros: 8_000_000, // ¥8.00
        hardCapGuaranteed: true,
        branchId: 'branch_bot_b',
        simulateAsyncDelayMs: 5,
      }),
    ]);

    const fulfilled = attempts.filter((a) => a.status === 'fulfilled');
    const rejected = attempts.filter((a) => a.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const err = (rejected[0] as PromiseRejectedResult).reason;
    expect(err).toBeInstanceOf(BudgetGuardError);
    const bErr = err as BudgetGuardError;
    expect(bErr.code).toBe('BUDGET_INSUFFICIENT');
    expect(bErr.availableMicros).toBe(2_000_000); // ¥2.00 left
    expect(bErr.shortfallMicros).toBe(6_000_000); // 差 ¥6.00
    expect(bErr.silentFallbackAttempted).toBe(false);
    expect(bErr.suggestedRemediations).toContain('narrow_scope');
    expect(bErr.suggestedRemediations).toContain('wait_for_release');
    expect(bErr.suggestedRemediations).toContain('request_additional_budget');

    const snap = ledger.getAccountSnapshot('acct_byok_shared');
    expect(snap.reservedMicros).toBe(8_000_000);
    expect(snap.availableMicros).toBe(2_000_000);
  });

  it('US-103 & #13: forbids silent BYOK fallback to subscription or another account, and blocks unenforceable hard caps', async () => {
    const { guard } = createGuardFixture(10_000_000);

    await expect(
      guard.reserveForDispatchAtomic({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        accountId: 'acct_byok_shared',
        operationId: 'op_silent_fb_01',
        leafOperationId: 'leaf_silent_fb_01',
        executionPath: 'byok',
        requestedModel: 'gemini-2.5-pro',
        requestedHardCapMicros: 2_000_000,
        hardCapGuaranteed: true,
        fallbackExecutionPath: 'byos_internal_self_use',
      }),
    ).rejects.toMatchObject({ code: 'SILENT_FALLBACK_FORBIDDEN' });

    await expect(
      guard.reserveForDispatchAtomic({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        accountId: 'acct_byok_shared',
        operationId: 'op_silent_acct_01',
        leafOperationId: 'leaf_silent_acct_01',
        executionPath: 'byok',
        requestedModel: 'gemini-2.5-pro',
        requestedHardCapMicros: 2_000_000,
        hardCapGuaranteed: true,
        fallbackAccountId: 'acct_other_payer',
      }),
    ).rejects.toMatchObject({ code: 'SILENT_FALLBACK_FORBIDDEN' });

    await expect(
      guard.reserveForDispatchAtomic({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        accountId: 'acct_byok_shared',
        operationId: 'op_no_hardcap_01',
        leafOperationId: 'leaf_no_hardcap_01',
        executionPath: 'byok',
        requestedModel: 'gemini-2.5-pro',
        requestedHardCapMicros: 2_000_000,
        hardCapGuaranteed: false,
      }),
    ).rejects.toMatchObject({ code: 'HARD_CAP_UNENFORCEABLE' });
  });

  it('US-025 (#08, #13): atomic step tool-quota contention, binding-change reauth, and unknown-cost block on path switching', async () => {
    const { ledger, guard } = createGuardFixture(10_000_000);

    // 1. Only 1 tool call quota left; 2 tools compete in the same step
    guard.initTurnToolQuota('turn_compete_01', 1);
    const toolClaims = await Promise.allSettled([
      guard.claimToolQuotaAtomic('turn_compete_01', 'tool_sql_read', 5),
      guard.claimToolQuotaAtomic('turn_compete_01', 'tool_doc_fetch', 5),
    ]);
    expect(toolClaims.filter((c) => c.status === 'fulfilled')).toHaveLength(1);
    expect(toolClaims.filter((c) => c.status === 'rejected')).toHaveLength(1);
    expect(guard.getRemainingToolQuota('turn_compete_01')).toBe(0);

    // 2. Confirmed binding changed -> reauth required
    const originalDigest = computeBudgetBindingDigest({
      questionText: '原问题 A',
      referenceIds: ['ev_1'],
      requestedModel: 'gemini-2.5-pro',
      executionPath: 'byok',
      accountId: 'acct_byok_shared',
      maxAllowedCostMicros: 3_000_000,
      maxToolCalls: 2,
      maxModelRequests: 2,
    });
    const alteredDigest = computeBudgetBindingDigest({
      questionText: '修改后的问题 B',
      referenceIds: ['ev_1'],
      requestedModel: 'gemini-2.5-pro',
      executionPath: 'byok',
      accountId: 'acct_byok_shared',
      maxAllowedCostMicros: 3_000_000,
      maxToolCalls: 2,
      maxModelRequests: 2,
    });

    await expect(
      guard.reserveForDispatchAtomic({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        accountId: 'acct_byok_shared',
        operationId: 'op_binding_changed',
        leafOperationId: 'leaf_binding_changed',
        executionPath: 'byok',
        requestedModel: 'gemini-2.5-pro',
        requestedHardCapMicros: 3_000_000,
        hardCapGuaranteed: true,
        confirmedBindingDigest: originalDigest,
        currentBindingDigest: alteredDigest,
      }),
    ).rejects.toMatchObject({ code: 'BINDING_CHANGED_REAUTH_REQUIRED' });

    // 3. Reserve and mark pending_remote_unknown -> blocks new dispatch AND blocks path switching!
    const pendingRes = await guard.reserveForDispatchAtomic({
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      accountId: 'acct_byok_shared',
      operationId: 'op_pending_freeze_01',
      leafOperationId: 'leaf_pending_freeze_01',
      executionPath: 'byok',
      requestedModel: 'gemini-2.5-pro',
      requestedHardCapMicros: 4_000_000,
      hardCapGuaranteed: true,
      branchId: 'branch_frozen',
    });

    ledger.markPendingReconcile({
      reservationId: pendingRes.reservationId,
      reason: 'Remote timeout mid-flight',
    });

    // Account frozen -> new dispatch blocked
    await expect(
      guard.reserveForDispatchAtomic({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        accountId: 'acct_byok_shared',
        operationId: 'op_after_freeze',
        leafOperationId: 'leaf_after_freeze',
        executionPath: 'byok',
        requestedModel: 'gemini-2.5-pro',
        requestedHardCapMicros: 1_000_000,
        hardCapGuaranteed: true,
        branchId: 'branch_sibling',
      }),
    ).rejects.toMatchObject({ code: 'UNKNOWN_COST_FREEZE_ACTIVE' });

    // Path switch ALSO blocked while original operation is pending_remote_unknown!
    expect(() =>
      guard.authorizeExplicitPathSwitch({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        businessGoalId: 'goal_001',
        previousOperationId: 'op_pending_freeze_01',
        previousExecutionPath: 'byok',
        targetExecutionPath: 'n1x_vllm',
        targetAccountId: 'acct_n1x_01',
        explicitUserConfirmed: true,
        confirmedBindingDigest: originalDigest,
        currentBindingDigest: originalDigest,
      }),
    ).toThrow(BudgetGuardError);

    // 4. After C02 manual_close, whitelisted independent branch CAN proceed on remaining ¥6 while original branch stays blocked!
    ledger.manualClose({
      reservationId: pendingRes.reservationId,
      manualClosedBy: 'approver_a',
      actorRole: 'opportunity_approver',
      riskAcceptanceNote:
        '远端超时已核，确认承担最坏上界风险，仅放行无依赖独立分支。',
      unknownCostUpperBoundMicros: 4_500_000,
      independentBranchIds: ['branch_frozen', 'branch_sibling_free'],
    });

    // Original branch STILL blocked
    await expect(
      guard.reserveForDispatchAtomic({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        accountId: 'acct_byok_shared',
        operationId: 'op_retry_orig_branch',
        leafOperationId: 'leaf_retry_orig_branch',
        executionPath: 'byok',
        requestedModel: 'gemini-2.5-pro',
        requestedHardCapMicros: 1_000_000,
        hardCapGuaranteed: true,
        branchId: 'branch_frozen',
      }),
    ).rejects.toMatchObject({ code: 'UNKNOWN_COST_FREEZE_ACTIVE' });

    // Whitelisted independent branch succeeds on remaining available ¥6.00 (while ¥4.00 stays locked!)
    const siblingRes = await guard.reserveForDispatchAtomic({
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      accountId: 'acct_byok_shared',
      operationId: 'op_independent_sibling_01',
      leafOperationId: 'leaf_independent_sibling_01',
      executionPath: 'byok',
      requestedModel: 'gemini-2.5-pro',
      requestedHardCapMicros: 2_000_000,
      hardCapGuaranteed: true,
      branchId: 'branch_sibling_free',
    });
    expect(siblingRes.status).toBe('reserved');
    expect(ledger.getAccountSnapshot('acct_byok_shared').reservedMicros).toBe(
      6_000_000,
    ); // 4M locked + 2M sibling

    // Explicit path switch on non-pending op requires user confirmation & creates new runId/operationId for same businessGoalId
    const switched = guard.authorizeExplicitPathSwitch({
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      businessGoalId: 'goal_001',
      previousOperationId: 'op_completed_exhausted',
      previousExecutionPath: 'byok',
      targetExecutionPath: 'n1x_vllm',
      targetAccountId: 'acct_n1x_01',
      explicitUserConfirmed: true,
      confirmedBindingDigest: originalDigest,
      currentBindingDigest: originalDigest,
    });
    expect(switched.authorized).toBe(true);
    expect(switched.businessGoalId).toBe('goal_001');
    expect(switched.newOperationId).not.toBe('op_completed_exhausted');
  });
});
