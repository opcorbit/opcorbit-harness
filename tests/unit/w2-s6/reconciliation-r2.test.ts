import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  dispatchDualTargetHandoff,
  evaluatePreconditions,
  explainAndRevise,
  getCapabilityInventory,
  reconcileSourceMirrors,
  recordDualTargetReturn,
} from '@/domain/reconciliation';

const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');

describe('W2-S6 Cross-Tool R2 & Source Mirror Reconciliation (US-123, 124, 126, 134, 138, 139)', () => {
  describe('US-123: evaluatePreconditions (business input vs execution authorization)', () => {
    it('Counter-example A: blocks ONLY missing business input branch while allowing independent branches to proceed with 0 paid delegations', () => {
      const result = evaluatePreconditions({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        workItemId: 'wi_alpha_001',
        actorId: 'single_sme_owner',
        globalExecutionAuthorizationGranted: true,
        branches: [
          {
            branchId: 'branch_cost',
            branchTitle: '成本核算支',
            requiredBusinessInputs: ['budgetCapCny'],
            providedBusinessInputs: {},
            affectedConclusions: ['报价底价与毛利率测算'],
            requiresPaidExecution: true,
            executionAuthorizationGranted: true,
            executionAuthorizationTokenId: 'auth_tok_001',
          },
          {
            branchId: 'branch_scope',
            branchTitle: '交付范围支',
            requiredBusinessInputs: ['scopeBrief'],
            providedBusinessInputs: { scopeBrief: '华东智造一期验收清单' },
            affectedConclusions: ['首版范围清单'],
            requiresPaidExecution: false,
            executionAuthorizationGranted: false,
            executionAuthorizationTokenId: null,
          },
          {
            branchId: 'branch_timeline',
            branchTitle: '里程碑排期支',
            requiredBusinessInputs: ['targetDate'],
            providedBusinessInputs: { targetDate: '2027-01-15' },
            affectedConclusions: ['初版排期表'],
            requiresPaidExecution: false,
            executionAuthorizationGranted: false,
            executionAuthorizationTokenId: null,
          },
        ],
      });

      expect(result.overallStatus).toBe('partial_blocked_missing_business_input');
      expect(result.missingBusinessInput).toBe(true);
      expect(result.missingExecutionAuthorization).toBe(false);
      expect(result.blockedByInputBranchIds).toEqual(['branch_cost']);
      expect(result.blockedByAuthBranchIds).toEqual([]);
      expect(result.runnableBranchIds).toEqual(['branch_scope', 'branch_timeline']);
      expect(result.newPaidDelegationsCount).toBe(0);
      expect(result.paidDelegationDispatched).toBe(false);
      expect(result.autoChargeTriggered).toBe(false);
      expect(result.clarifications).toHaveLength(1);
      expect(result.clarifications[0]?.kind).toBe('missing_business_input');
      expect(result.clarifications[0]?.defaultAutoSubmitted).toBe(false);
      expect(result.clarifications[0]?.affectedConclusions).toContain('报价底价与毛利率测算');
    });

    it('Counter-example B: answering budget business input DOES NOT grant spend authorization (still blocked with 0 paid delegations)', () => {
      const result = evaluatePreconditions({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        workItemId: 'wi_alpha_001',
        actorId: 'single_sme_owner',
        globalExecutionAuthorizationGranted: false,
        branches: [
          {
            branchId: 'branch_cost',
            branchTitle: '成本核算支',
            requiredBusinessInputs: ['budgetCapCny'],
            providedBusinessInputs: { budgetCapCny: 50000 },
            affectedConclusions: ['付费模型精算结论'],
            requiresPaidExecution: true,
            executionAuthorizationGranted: false,
            executionAuthorizationTokenId: null,
          },
        ],
      });

      expect(result.overallStatus).toBe('blocked_missing_execution_authorization');
      expect(result.missingBusinessInput).toBe(false);
      expect(result.missingExecutionAuthorization).toBe(true);
      expect(result.businessInputDoesNotGrantSpendAuthorization).toBe(true);
      expect(result.blockedByInputBranchIds).toEqual([]);
      expect(result.blockedByAuthBranchIds).toEqual(['branch_cost']);
      expect(result.runnableBranchIds).toEqual([]);
      expect(result.newPaidDelegationsCount).toBe(0);
      expect(result.paidDelegationDispatched).toBe(false);
      expect(result.clarifications[0]?.kind).toBe('missing_execution_authorization');
    });

    it('detects question version conflict and blocks without auto-submitting stale answers', () => {
      const result = evaluatePreconditions({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        workItemId: 'wi_alpha_001',
        actorId: 'single_sme_owner',
        questionVersion: 3,
        answeredQuestionVersion: 2,
        globalExecutionAuthorizationGranted: true,
        branches: [
          {
            branchId: 'branch_cost',
            branchTitle: '成本核算支',
            requiredBusinessInputs: ['budgetCapCny'],
            providedBusinessInputs: { budgetCapCny: 50000 },
            affectedConclusions: ['成本结论'],
            requiresPaidExecution: true,
            executionAuthorizationGranted: true,
            executionAuthorizationTokenId: 'auth_tok_001',
          },
        ],
      });

      expect(result.overallStatus).toBe('blocked_question_version_conflict');
      expect(result.questionVersionConflict).toBe(true);
      expect(result.runnableBranchIds).toEqual([]);
      expect(result.newPaidDelegationsCount).toBe(0);
      expect(result.clarifications[0]?.kind).toBe('question_version_conflict');
    });
  });

  describe('US-124: explainAndRevise (explain first, explicit confirm to create V2)', () => {
    const v1Sections = [
      {
        sectionId: 'sec_1',
        heading: '一、商机背景',
        body: '客户位于华东地区，需在 Q1 完成样机验收。',
        evidenceIds: ['ev_001'],
        assumptions: ['验收窗口在 2027-03 前不变'],
      },
      {
        sectionId: 'sec_2',
        heading: '二、交付周期结论',
        body: '预计 4 周内完成首轮交付。',
        evidenceIds: ['ev_002'],
        assumptions: ['客户接口文档本周到位'],
      },
    ];

    it('explains with evidence & counterexample and records candidate fact WITHOUT mutating V1', () => {
      const explained = explainAndRevise({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        draftId: 'draft_alpha_01',
        currentVersion: 1,
        actorId: 'single_sme_owner',
        targetSectionId: 'sec_2',
        sections: v1Sections,
        questionPrompt: '为什么预计 4 周？',
        counterexampleQuery: '如果客户接口文档延期两周会怎样？',
        candidateFactCorrection: '客户最新通知接口文档顺延 10 个工作日',
        confirmRevision: false,
      });

      expect(explained.phase).toBe('explained_only');
      expect(explained.draftMutated).toBe(false);
      expect(explained.newVersionCreated).toBe(false);
      expect(explained.resultingVersion).toBe(1);
      expect(explained.newPaidDelegationsCount).toBe(0);
      expect(explained.explanation.citedEvidenceIds).toEqual(['ev_002']);
      expect(explained.explanation.counterexampleAnalysis).toContain('接口文档延期两周');
      expect(explained.explanation.candidateCorrection).toEqual({
        factText: '客户最新通知接口文档顺延 10 个工作日',
        status: 'candidate_only',
      });
      expect(explained.revision).toBeNull();
    });

    it('gates explanation behind metering authorization if a new model run is needed', () => {
      const gated = explainAndRevise({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        draftId: 'draft_alpha_01',
        currentVersion: 1,
        actorId: 'single_sme_owner',
        targetSectionId: 'sec_2',
        sections: v1Sections,
        questionPrompt: '重新用新模型推导最坏排期',
        requiresNewModelRun: true,
        meteringAuthorizationGranted: false,
        confirmRevision: false,
      });

      expect(gated.phase).toBe('metering_authorization_required');
      expect(gated.newPaidDelegationsCount).toBe(0);
      expect(gated.draftMutated).toBe(false);
    });

    it('creates V2 with localized diff on sec_2 while keeping sec_1 reusable after explicit confirm', () => {
      const revised = explainAndRevise({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        draftId: 'draft_alpha_01',
        currentVersion: 1,
        actorId: 'single_sme_owner',
        targetSectionId: 'sec_2',
        sections: v1Sections,
        questionPrompt: '按新事实仅修改第二段',
        candidateFactCorrection: '接口文档顺延 10 个工作日',
        proposedRevisedBody: '因接口文档顺延 10 个工作日，首轮交付调整为 6 周。',
        confirmRevision: true,
        confirmedOriginalJudgmentError: true,
        affectedJudgmentRefs: ['milestone_q1_signoff'],
      });

      expect(revised.phase).toBe('revised_version_created');
      expect(revised.draftMutated).toBe(true);
      expect(revised.newVersionCreated).toBe(true);
      expect(revised.resultingVersion).toBe(2);
      expect(revised.explanation.affectedOriginalJudgments).toEqual(['milestone_q1_signoff']);
      expect(revised.revision?.revisedSectionIds).toEqual(['sec_2']);
      expect(revised.revision?.reusableSectionIds).toEqual(['sec_1']);
      expect(revised.revision?.previousVersionSnapshot[1]?.body).toBe('预计 4 周内完成首轮交付。');
      expect(revised.revision?.newVersionSections[1]?.body).toContain('调整为 6 周');
    });
  });

  describe('US-126 & US-139: dispatchDualTargetHandoff & sanitized return receipt ledger', () => {
    it('dispatches in-product target, strictly forces external target to manual-draft only, tracks partial return & stale conflict, and preserves 4 US-139 statuses', () => {
      const ledger = dispatchDualTargetHandoff({
        handoffGroupId: 'hg_align_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        workItemId: 'wi_alpha_001',
        sourceThreadId: 'thr_plan_001',
        sourceVersion: 2,
        approvalVersion: 2,
        policyEpoch: 1,
        requestedByActorId: 'single_sme_owner',
        explicitlyAuthorized: true,
        alignedUsIds: ['US-126', 'US-139'],
        sharedExcerptText: 'UI 与架构共同评审脱敏摘录',
        attemptAutoExternalDispatch: true,
        targets: [
          {
            targetRoleLabel: 'UI 会话',
            targetKind: 'in_product_thread',
            targetThreadId: 'thr_ui_001',
            gateId: 'gate_ui_review',
            returnLocation: '/work-items/wi_alpha_001#ui',
            requiredReturnFields: ['designCoverage', 'openItems'],
          },
          {
            targetRoleLabel: '外部架构工具',
            targetKind: 'manual_external_draft',
            targetThreadId: 'thr_arch_ext_001',
            gateId: 'gate_arch_review',
            returnLocation: '/work-items/wi_alpha_001#arch',
            requiredReturnFields: ['archSupport', 'risks'],
          },
        ],
        carryItems: [
          {
            itemId: 'ci_1',
            title: '已签收口径',
            status: 'decided_approved',
            ownerActorId: 'approver_a',
            nextCheckpoint: '2026-12-29 10:00',
            sourceRefId: 'ref_01',
            sourceVersion: 2,
            allowedReference: true,
            revoked: false,
            sanitizedSummary: '已签收结论摘要',
          },
          {
            itemId: 'ci_2',
            title: '否决建议',
            status: 'rejected_suggestion',
            ownerActorId: 'reviewer_b',
            nextCheckpoint: '已归档不再采纳',
            sourceRefId: 'ref_02',
            sourceVersion: 2,
            allowedReference: true,
            revoked: false,
            sanitizedSummary: '否决自动外发方案',
          },
          {
            itemId: 'ci_3',
            title: '待复验条款',
            status: 'pending_reverification',
            ownerActorId: 'single_sme_owner',
            nextCheckpoint: '2026-12-30 16:00',
            sourceRefId: 'ref_03',
            sourceVersion: 2,
            allowedReference: true,
            revoked: false,
            sanitizedSummary: '待客户补充盖章页',
          },
          {
            itemId: 'ci_4',
            title: '未核回执',
            status: 'unverified_receipt',
            ownerActorId: 'single_sme_owner',
            nextCheckpoint: '次日对账',
            sourceRefId: 'ref_04',
            sourceVersion: 2,
            allowedReference: true,
            revoked: false,
            sanitizedSummary: '官方账单暂未返回',
          },
          {
            itemId: 'ci_5_revoked',
            title: '已撤权敏感原文',
            status: 'decided_approved',
            ownerActorId: 'approver_a',
            nextCheckpoint: 'N/A',
            sourceRefId: 'ref_revoked_05',
            sourceVersion: 2,
            allowedReference: true,
            revoked: true,
            sanitizedSummary: '不得在撤权后恢复',
          },
        ],
      });

      expect(ledger.externalAutoDispatchBlocked).toBe(true);
      expect(ledger.externalWriteExecuted).toBe(false);
      expect(ledger.targets).toHaveLength(2);
      expect(ledger.targets[0]?.manualDraftOnly).toBe(false);
      expect(ledger.targets[0]?.receipt.deliveryStatus).toBe('dispatched');
      expect(ledger.targets[1]?.manualDraftOnly).toBe(true);
      expect(ledger.targets[1]?.receipt.deliveryStatus).toBe('draft_only');
      expect(ledger.targets[1]?.statusLabel).toBe('仅保存交接稿');

      // US-139 4 statuses + revoked reference stripped
      expect(ledger.sanitizedDraft.decidedApproved).toHaveLength(1);
      expect(ledger.sanitizedDraft.rejectedSuggestions).toHaveLength(1);
      expect(ledger.sanitizedDraft.pendingReverification).toHaveLength(1);
      expect(ledger.sanitizedDraft.unverifiedReceipts).toHaveLength(1);
      expect(ledger.sanitizedDraft.revokedReferenceIds).toEqual(['ref_revoked_05']);
      expect(ledger.sanitizedDraft.sessionClosePreservesPending).toBe(true);

      // UI returns on matching version v2 -> partial_pending (NEVER all_completed while arch is pending)
      const uiTarget = ledger.targets[0]!;
      const afterUi = recordDualTargetReturn(ledger, {
        tenantId: 'tenant_synth_001',
        handoffGroupId: 'hg_align_001',
        handoffId: uiTarget.handoffId,
        gateId: uiTarget.gateId,
        targetThreadId: uiTarget.targetThreadId,
        returnedForSourceVersion: 2,
        returnPayloadDigest: sha('ui_return_v2'),
        returnLocation: uiTarget.returnLocation,
        coveredUsIds: ['US-126', 'US-139'],
        acceptedByActorId: 'single_sme_owner',
      });

      expect(afterUi.handoffReturn.unlocksGate).toBe(true);
      expect(afterUi.ledger.overallStatus).toBe('partial_pending');
      expect(afterUi.ledger.allTargetsCompleted).toBe(false);

      // Architecture returns stale v1 -> blocked from unlocking gate & recorded in versionConflicts
      const archTarget = afterUi.ledger.targets[1]!;
      const afterStaleArch = recordDualTargetReturn(afterUi.ledger, {
        tenantId: 'tenant_synth_001',
        handoffGroupId: 'hg_align_001',
        handoffId: archTarget.handoffId,
        gateId: archTarget.gateId,
        targetThreadId: archTarget.targetThreadId,
        returnedForSourceVersion: 1,
        returnPayloadDigest: sha('arch_return_stale_v1'),
        returnLocation: archTarget.returnLocation,
        coveredUsIds: ['US-126'],
        acceptedByActorId: 'single_sme_owner',
      });

      expect(afterStaleArch.handoffReturn.unlocksGate).toBe(false);
      expect(afterStaleArch.ledger.overallStatus).toBe('version_conflict_detected');
      expect(afterStaleArch.ledger.versionConflicts).toHaveLength(1);
      expect(afterStaleArch.ledger.allTargetsCompleted).toBe(false);
    });
  });

  describe('US-134: getCapabilityInventory', () => {
    it('separates tools vs models, exposes verbatim BYOS limitations, blocks BYOS for external delivery, and initiates 0 delegations', () => {
      const inv = getCapabilityInventory({
        requestedTaskKind: 'external_delivery',
        requireExternalDelivery: true,
        requirePerCallInterception: true,
      });

      expect(inv.toolAndModelStrictlySeparated).toBe(true);
      expect(inv.delegationsInitiated).toBe(0);
      expect(inv.cards.map((c) => c.pathId)).toEqual([
        'byos_agy',
        'byos_codex',
        'byok',
        'n1x_vllm',
        'manual_tools',
      ]);

      const agyCard = inv.cards.find((c) => c.pathId === 'byos_agy')!;
      expect(agyCard.internalSelfUseNotice).toBe(INTERNAL_SELF_USE_NOTICE);
      expect(agyCard.retryInterceptionSupported).toBe(false);
      expect(agyCard.externalCustomerDeliveryBlocked).toBe(true);
      expect(agyCard.autoDelegationAllowed).toBe(false);
      expect(agyCard.rejectionReasons.length).toBeGreaterThanOrEqual(2);

      const byokCard = inv.cards.find((c) => c.pathId === 'byok')!;
      expect(byokCard.retryInterceptionSupported).toBe(true);
      expect(byokCard.rawProviderCaptureRequired).toBe(true);
      expect(byokCard.autoDelegationAllowed).toBe(true);

      const n1xCard = inv.cards.find((c) => c.pathId === 'n1x_vllm')!;
      expect(n1xCard.retryInterceptionSupported).toBe(true);
      expect(n1xCard.autoDelegationAllowed).toBe(true);

      const manualCard = inv.cards.find((c) => c.pathId === 'manual_tools')!;
      expect(manualCard.autoDelegationAllowed).toBe(false);
      expect(manualCard.recommendedAction).toBe('manual_handoff_only');
    });
  });

  describe('US-138: reconcileSourceMirrors (1+2+1=1 & same-name distinct-ID preserved, zero K2 mutation)', () => {
    it('merges 1 source record + 2 mirror copies + 1 official receipt into EXACTLY 1 logical delegation', () => {
      const res = reconcileSourceMirrors({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        periodLabel: '2026-12',
        actorId: 'single_sme_owner',
        records: [
          {
            mirrorKey: 'src_order_001',
            sourceSystem: 'byok_provider_bill',
            logicalDelegationId: 'dlg_alpha_001',
            displayName: '华东智造商机核验委派',
            externalReceiptId: null,
            amountCents: null,
            refundCents: 0,
            costKnown: false,
            observedAt: '2026-12-28T01:00:00.000Z',
          },
          {
            mirrorKey: 'mirror_copy_orca_001',
            sourceSystem: 'handoff_mirror',
            logicalDelegationId: 'dlg_alpha_001',
            displayName: '华东智造商机核验委派',
            externalReceiptId: null,
            amountCents: null,
            refundCents: 0,
            costKnown: false,
            observedAt: '2026-12-28T01:01:00.000Z',
          },
          {
            mirrorKey: 'mirror_copy_local_002',
            sourceSystem: 'byos_local_receipt',
            logicalDelegationId: 'dlg_alpha_001',
            displayName: '华东智造商机核验委派',
            externalReceiptId: null,
            amountCents: null,
            refundCents: 0,
            costKnown: false,
            observedAt: '2026-12-28T01:02:00.000Z',
          },
          {
            mirrorKey: 'official_rcpt_001',
            sourceSystem: 'official_receipt_ledger',
            logicalDelegationId: 'dlg_alpha_001',
            displayName: '华东智造商机核验委派',
            externalReceiptId: 'rcpt_official_8801',
            amountCents: 1250,
            refundCents: 50,
            costKnown: true,
            observedAt: '2026-12-28T01:05:00.000Z',
          },
        ],
        quotaLedgerSnapshot: [
          {
            logicalDelegationId: 'dlg_alpha_001',
            reservedCents: 1200,
            settledCents: 1200,
            status: 'settled',
            unknownCostUpperBoundCents: null,
          },
        ],
      });

      expect(res.rawRecordCount).toBe(4);
      expect(res.dedupedCount).toBe(1);
      expect(res.summary.dedupedLogicalItemCount).toBe(1);
      expect(res.items).toHaveLength(1);
      expect(res.items[0]?.countedQuantity).toBe(1);
      expect(res.items[0]?.mergedMirrorKeys).toHaveLength(4);
      expect(res.items[0]?.officialReceiptId).toBe('rcpt_official_8801');
      expect(res.items[0]?.actualPaidCents).toBe(1250);
      expect(res.items[0]?.refundCents).toBe(50);
      expect(res.summary.netKnownSpendCents).toBe(1200);
      expect(res.sameNameDistinctIdPreserved).toBe(true);
      expect(res.unknownStrictlySeparatedFromKnown).toBe(true);
      expect(res.quotaLedgerMutated).toBe(false);
      expect(res.reconciliationDiffs[0]?.diffType).toBe('amount_mismatch');
      expect(res.reconciliationDiffs[0]?.deltaCents).toBe(50);
    });

    it('strictly preserves distinct delegations that share the EXACT SAME displayName and keeps unknown costs separated', () => {
      const res = reconcileSourceMirrors({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        periodLabel: '2026-12',
        actorId: 'single_sme_owner',
        records: [
          // Delegation 1: 1 source + 2 mirrors + 1 official receipt => 1 counted item
          {
            mirrorKey: 'm_a_src',
            sourceSystem: 'byok_provider_bill',
            logicalDelegationId: 'dlg_same_name_001',
            displayName: '报价复核任务',
            externalReceiptId: null,
            amountCents: null,
            refundCents: 0,
            costKnown: false,
            observedAt: '2026-12-28T01:00:00.000Z',
          },
          {
            mirrorKey: 'm_a_copy1',
            sourceSystem: 'handoff_mirror',
            logicalDelegationId: 'dlg_same_name_001',
            displayName: '报价复核任务',
            externalReceiptId: null,
            amountCents: null,
            refundCents: 0,
            costKnown: false,
            observedAt: '2026-12-28T01:01:00.000Z',
          },
          {
            mirrorKey: 'm_a_copy2',
            sourceSystem: 'handoff_mirror',
            logicalDelegationId: 'dlg_same_name_001',
            displayName: '报价复核任务',
            externalReceiptId: null,
            amountCents: null,
            refundCents: 0,
            costKnown: false,
            observedAt: '2026-12-28T01:02:00.000Z',
          },
          {
            mirrorKey: 'm_a_official',
            sourceSystem: 'official_receipt_ledger',
            logicalDelegationId: 'dlg_same_name_001',
            displayName: '报价复核任务',
            externalReceiptId: 'rcpt_off_001',
            amountCents: 800,
            refundCents: 0,
            costKnown: true,
            observedAt: '2026-12-28T01:03:00.000Z',
          },
          // Delegation 2: EXACT SAME displayName, DISTINCT logicalDelegationId, unknown cost
          {
            mirrorKey: 'm_b_src',
            sourceSystem: 'byos_local_receipt',
            logicalDelegationId: 'dlg_same_name_002',
            displayName: '报价复核任务',
            externalReceiptId: null,
            amountCents: null,
            refundCents: 0,
            costKnown: false,
            observedAt: '2026-12-28T01:04:00.000Z',
          },
        ],
        quotaLedgerSnapshot: [
          {
            logicalDelegationId: 'dlg_same_name_002',
            reservedCents: 500,
            settledCents: null,
            status: 'manual_closed',
            unknownCostUpperBoundCents: 500,
          },
        ],
      });

      expect(res.rawRecordCount).toBe(5);
      expect(res.dedupedCount).toBe(2);
      expect(res.sameNameDistinctIdPreserved).toBe(true);
      expect(res.byDisplayNameAudit).toEqual([
        {
          displayName: '报价复核任务',
          distinctLogicalDelegationIds: ['dlg_same_name_001', 'dlg_same_name_002'],
          keptSeparate: true,
        },
      ]);

      const first = res.items.find((i) => i.logicalDelegationId === 'dlg_same_name_001')!;
      const second = res.items.find((i) => i.logicalDelegationId === 'dlg_same_name_002')!;
      expect(first.mergedMirrorKeys).toHaveLength(4);
      expect(first.actualPaidCents).toBe(800);
      expect(second.actualPaidCents).toBeNull();
      expect(second.unknownCostUpperBoundCents).toBe(500);
      expect(second.costClassification).toBe('manual_closed_unknown_pending_reconciliation');

      // Unknown upper bound (500) NEVER folded into netKnownSpendCents (800)
      expect(res.summary.totalActualPaidCents).toBe(800);
      expect(res.summary.netKnownSpendCents).toBe(800);
      expect(res.summary.unknownCostItemCount).toBe(1);
      expect(res.summary.unknownCostUpperBoundTotalCents).toBe(500);
      expect(res.quotaLedgerMutated).toBe(false);
    });
  });
});
