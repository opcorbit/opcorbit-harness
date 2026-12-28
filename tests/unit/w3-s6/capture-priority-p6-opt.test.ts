import { beforeEach, describe, expect, it } from 'vitest';
import {
  ExtendedLifecycleOptRecordSchema,
  QuickCaptureItemSchema,
} from '@contracts/extended-w3';
import {
  CapturePriorityDomainError,
  getCapturePriorityService,
  resetCapturePriorityService,
} from '@/domain/daily/capture-priority-p6-opt';

const TENANT = 'tenant_synth_001';
const PROJ_A = 'proj_synth_pilot_a';
const PROJ_B = 'proj_synth_pilot_b';
const PROJ_C = 'proj_synth_pilot_c';
const SHA_V1 = 'a'.repeat(64);
const SHA_V2 = 'b'.repeat(64);
const NOW = '2026-12-28T09:00:00.000Z';

describe('Wave 3 Slot 6 · P6 Quick Capture & OPT Morning Verify / Priority (US-116, 117, 143, 144)', () => {
  beforeEach(() => {
    resetCapturePriorityService();
  });

  it('US-116: performs read-only morning verification of yesterday conclusions, flags conflicts with version link, and assigns supplement owner + review date without mutating sources', () => {
    const svc = getCapturePriorityService();

    const { report } = svc.verifyYesterdayConclusions({
      tenantId: TENANT,
      projectId: PROJ_A,
      businessDate: '2026-12-28',
      conclusions: [
        {
          conclusionId: 'conc_quote_v1',
          projectId: PROJ_A,
          title: '试点报价区间结论',
          yesterdayJudgment: '昨日确认报价维持 188,000 元',
          capturedAt: '2026-12-27T18:00:00.000Z',
          sourceVersionRef: 'ev_alpha_quote@v1',
          sourceVersionUrl: '/opportunities/opp_alpha_001?version=1',
          evidenceId: 'ev_alpha_quote',
          evidenceDigestSha256: SHA_V1,
        },
        {
          conclusionId: 'conc_policy_v1',
          projectId: PROJ_A,
          title: '安全出站规则结论',
          yesterdayJudgment: '昨日确认外部发送默认阻断',
          capturedAt: '2026-12-27T18:00:00.000Z',
          sourceVersionRef: 'ev_policy@v1',
          sourceVersionUrl: '/opportunities/opp_alpha_001?version=1',
          evidenceId: 'ev_policy',
          evidenceDigestSha256: SHA_V1,
        },
      ],
      currentEvidence: [
        {
          evidenceId: 'ev_alpha_quote',
          currentVersionRef: 'ev_alpha_quote@v2',
          currentDigestSha256: SHA_V2,
          currentSummary: '报价修订为 246,000 元（含私有化部署评估）',
          observedAt: NOW,
        },
        {
          evidenceId: 'ev_policy',
          currentVersionRef: 'ev_policy@v1',
          currentDigestSha256: SHA_V1,
          currentSummary: '外部发送默认阻断，无变化',
          observedAt: NOW,
        },
      ],
      checkedAt: NOW,
    });

    expect(report.candidateZoneReadOnly).toBe(true);
    expect(report.sourceMutated).toBe(false);
    expect(report.externalTaskStarted).toBe(false);
    expect(report.confirmedCount).toBe(1);
    expect(report.conflictCount).toBe(1);
    expect(ExtendedLifecycleOptRecordSchema.safeParse(report.optRecord).success).toBe(
      true,
    );

    const conflictItem = report.items.find(
      (i) => i.conclusionId === 'conc_quote_v1',
    )!;
    expect(conflictItem.status).toBe('conflict_needs_verification');
    expect(conflictItem.conflictReason).toContain('ev_alpha_quote@v2');
    expect(conflictItem.sourceVersionUrl).toBe(
      '/opportunities/opp_alpha_001?version=1',
    );

    const assigned = svc.assignVerificationFollowUp({
      tenantId: TENANT,
      projectId: PROJ_A,
      businessDate: '2026-12-28',
      conclusionId: 'conc_quote_v1',
      supplementOwnerActorId: 'reviewer_b',
      reviewDate: '2026-12-29',
    });
    expect(assigned.item.supplementOwnerActorId).toBe('reviewer_b');
    expect(assigned.item.reviewDate).toBe('2026-12-29');
  });

  it('US-117: orders multi-project today list (A & C in today, B in waiting with waitingOn & nextReviewAt), filters unauthorized projects, preserves origin links, and initiates 0 agent runs', () => {
    const svc = getCapturePriorityService();

    const { view } = svc.computeMultiProjectPriorityOrder({
      tenantId: TENANT,
      actorId: 'single_sme_owner',
      businessDate: '2026-12-28',
      allowedProjectIds: [PROJ_A, PROJ_B, PROJ_C],
      tasks: [
        {
          itemId: 'item_alpha',
          projectId: PROJ_A,
          projectDisplayName: '项目甲',
          title: '核对试点报价冲突',
          originItemUrl: '/projects/proj_synth_pilot_a/items/item_alpha',
          readiness: 'ready_today',
          urgencyScore: 95,
          deadlineAt: '2026-12-28T17:00:00.000Z',
          rationaleHint: '今日截止前需人工签核',
          waitingOn: null,
          nextReviewAt: null,
          blockingReason: null,
        },
        {
          itemId: 'item_beta',
          projectId: PROJ_B,
          projectDisplayName: '项目乙',
          title: '等待对方采购法务回传盖章',
          originItemUrl: '/projects/proj_synth_pilot_b/items/item_beta',
          readiness: 'waiting_external',
          urgencyScore: 70,
          deadlineAt: null,
          rationaleHint: '外部法务未回传',
          waitingOn: '采购法务·周总监',
          nextReviewAt: '2026-12-30T10:00:00.000Z',
          blockingReason: '等待外部盖章文件',
        },
        {
          itemId: 'item_gamma',
          projectId: PROJ_C,
          projectDisplayName: '项目丙',
          title: '复核品牌单页交付稿',
          originItemUrl: '/projects/proj_synth_pilot_c/items/item_gamma',
          readiness: 'ready_today',
          urgencyScore: 82,
          deadlineAt: '2026-12-29T12:00:00.000Z',
          rationaleHint: '证据齐备可直接推进',
          waitingOn: null,
          nextReviewAt: null,
          blockingReason: null,
        },
        {
          itemId: 'item_unauth',
          projectId: 'proj_secret_other',
          projectDisplayName: '未授权项目丁',
          title: '绝不能泄漏的任务',
          originItemUrl: '/projects/proj_secret_other/items/item_unauth',
          readiness: 'ready_today',
          urgencyScore: 100,
          deadlineAt: null,
          rationaleHint: '未授权',
          waitingOn: null,
          nextReviewAt: null,
          blockingReason: null,
        },
      ],
      generatedAt: NOW,
    });

    expect(view.excludedUnauthorizedCount).toBe(1);
    expect(view.agentRunsInitiated).toBe(0);
    expect(view.sourceMutated).toBe(false);
    expect(view.externalTaskStarted).toBe(false);
    expect(view.todayActionList.map((t) => t.itemId)).toEqual([
      'item_alpha',
      'item_gamma',
    ]);
    expect(view.waitingBlockedList).toHaveLength(1);
    expect(view.waitingBlockedList[0]?.itemId).toBe('item_beta');
    expect(view.waitingBlockedList[0]?.waitingOn).toBe('采购法务·周总监');
    expect(view.waitingBlockedList[0]?.nextReviewAt).toBe(
      '2026-12-30T10:00:00.000Z',
    );
    expect(ExtendedLifecycleOptRecordSchema.safeParse(view.optRecord).success).toBe(
      true,
    );

    // Manual reorder preserves origin refs and starts 0 agents
    const reordered = svc.reorderTodayPriority({
      tenantId: TENANT,
      actorId: 'single_sme_owner',
      businessDate: '2026-12-28',
      orderedItemIds: ['item_gamma', 'item_alpha'],
    });
    expect(reordered.view.todayActionList.map((t) => t.itemId)).toEqual([
      'item_gamma',
      'item_alpha',
    ]);
    expect(reordered.view.todayActionList[0]?.rank).toBe(1);
    expect(reordered.view.agentRunsInitiated).toBe(0);
  });

  it('US-143: saves quick capture with text + inert lazy links (0 web fetches, 0 inference runs) and retrieves cleanly across devices', () => {
    const svc = getCapturePriorityService();

    const { capture } = svc.createQuickCapture({
      tenantId: TENANT,
      projectId: PROJ_A,
      actorId: 'approver_a',
      rawContent: '记一条：客户发来的参考资料链接，回办公室再看',
      lazyLinks: [
        {
          url: 'https://synth-reference.invalid/spec-2026',
          label: '参考文档链接',
        },
      ],
      sourceSurface: 'mobile_quick_bar',
      capturedAt: NOW,
    });

    expect(capture.sourceSurface).toBe('mobile_quick_bar');
    expect(capture.capturedAt).toBe(NOW);
    expect(capture.storageLocation).toContain(`inbox/captures/${PROJ_A}/`);
    expect(capture.lifecycleState).toBe('captured_raw');
    expect(capture.webFetchRequestsMade).toBe(0);
    expect(capture.modelInferenceRunsOnCapture).toBe(0);
    expect(capture.lazyLinks).toHaveLength(1);
    expect(capture.lazyLinks[0]?.fetched).toBe(false);
    expect(capture.lazyLinks[0]?.fetchPolicy).toBe('inert_reference_only');
    expect(QuickCaptureItemSchema.safeParse(capture.contractItem).success).toBe(
      true,
    );

    // Mac workspace retrieves the mobile capture cleanly
    const macSnapshot = svc.getWorkspaceSnapshot({
      tenantId: TENANT,
      actorId: 'approver_a',
      allowedProjectIds: [PROJ_A],
      projectId: PROJ_A,
    });
    expect(macSnapshot.captures).toHaveLength(1);
    expect(macSnapshot.captures[0]?.captureId).toBe(capture.captureId);
    expect(macSnapshot.webFetchRequestsMade).toBe(0);
  });

  it('US-144: enforces explicit model auth & scoped memory grant, suggests duplicates preserving both sources, keeps unclear pending, creates todo once, keeps opportunity lead-only, and supports full undoable restore', () => {
    const svc = getCapturePriorityService();

    const c1 = svc.createQuickCapture({
      tenantId: TENANT,
      projectId: PROJ_A,
      actorId: 'approver_a',
      rawContent: '明天上午确认报价待办',
      sourceSurface: 'mobile_quick_bar',
      capturedAt: NOW,
    }).capture;

    const c2 = svc.createQuickCapture({
      tenantId: TENANT,
      projectId: PROJ_A,
      actorId: 'approver_a',
      rawContent: '明天上午确认报价待办！', // Duplicate phrasing from Mac
      sourceSurface: 'mac_desktop',
      capturedAt: '2026-12-28T09:05:00.000Z',
    }).capture;

    const c3 = svc.createQuickCapture({
      tenantId: TENANT,
      projectId: PROJ_A,
      actorId: 'approver_a',
      rawContent: '客户意向商机：华东渠道询问私有化报价线索',
      sourceSurface: 'mac_desktop',
      capturedAt: '2026-12-28T09:10:00.000Z',
    }).capture;

    const c4 = svc.createQuickCapture({
      tenantId: TENANT,
      projectId: PROJ_A,
      actorId: 'approver_a',
      rawContent: '随便记一句没上下文的话',
      sourceSurface: 'mobile_quick_bar',
      capturedAt: '2026-12-28T09:12:00.000Z',
    }).capture;

    // 1. Without explicit model authorization -> rejected (403)
    expect(() =>
      svc.classifyCapturesWithBot({
        tenantId: TENANT,
        projectId: PROJ_A,
        captureIds: [c1.captureId],
        modelClassificationAuthorized: false,
        scopedMemoryGrant: null,
      }),
    ).toThrowError(CapturePriorityDomainError);

    // 2. With cross-project memory grant -> rejected (403)
    expect(() =>
      svc.classifyCapturesWithBot({
        tenantId: TENANT,
        projectId: PROJ_A,
        captureIds: [c1.captureId],
        modelClassificationAuthorized: true,
        scopedMemoryGrant: {
          grantId: 'grant_bad_cross',
          scope: 'project_only',
          projectId: PROJ_A,
          allowCrossProjectMemory: true,
          grantedByActorId: 'approver_a',
          grantedAt: NOW,
        },
      }),
    ).toThrowError(CapturePriorityDomainError);

    // 3. Valid explicit authorization + scoped project memory grant
    const { result } = svc.classifyCapturesWithBot({
      tenantId: TENANT,
      projectId: PROJ_A,
      captureIds: [c1.captureId, c2.captureId, c3.captureId, c4.captureId],
      modelClassificationAuthorized: true,
      scopedMemoryGrant: {
        grantId: 'grant_scoped_01',
        scope: 'project_only',
        projectId: PROJ_A,
        allowCrossProjectMemory: false,
        grantedByActorId: 'approver_a',
        grantedAt: NOW,
      },
      classifiedAt: '2026-12-28T09:15:00.000Z',
    });

    expect(result.classifiedCount).toBe(3);
    expect(result.unclearPendingCount).toBe(1);
    expect(result.autoCreatedOpportunitiesCount).toBe(0);
    expect(result.webFetchRequestsMade).toBe(0);

    // Suspected duplicate group preserves BOTH sources without auto-merging
    expect(result.duplicateGroups).toHaveLength(1);
    expect(result.duplicateGroups[0]?.sourceCaptureIds).toEqual([
      c1.captureId,
      c2.captureId,
    ]);
    expect(result.duplicateGroups[0]?.bothSourcesPreserved).toBe(true);
    expect(result.duplicateGroups[0]?.autoMerged).toBe(false);

    // Unclear capture (`c4`) stays in `unclassified_pending`
    const unclear = result.captures.find((c) => c.captureId === c4.captureId)!;
    expect(unclear.lifecycleState).toBe('unclassified_pending');
    expect(unclear.assignmentUnclear).toBe(true);

    // Opportunity note (`c3`) is lead candidate only (`handedTo03: false`)
    const oppLead = result.captures.find((c) => c.captureId === c3.captureId)!;
    expect(oppLead.suggestedCategory).toBe('opportunity_note');
    expect(oppLead.opportunityLeadCandidate?.handedTo03).toBe(false);

    // Confirming todo (`c1`) creates todo ONCE (idempotent on repeated confirm)
    const confirm1 = svc.confirmCaptureClassification({
      tenantId: TENANT,
      captureId: c1.captureId,
    });
    expect(confirm1.todoCreatedNow).toBe(true);
    expect(confirm1.capture.createdTodoId).toBeTruthy();

    const confirm2 = svc.confirmCaptureClassification({
      tenantId: TENANT,
      captureId: c1.captureId,
    });
    expect(confirm2.todoCreatedNow).toBe(false);
    expect(confirm2.capture.createdTodoId).toBe(confirm1.capture.createdTodoId);

    // Explicit human handoff of `c3` to 03
    const handoff = svc.confirmCaptureClassification({
      tenantId: TENANT,
      captureId: c3.captureId,
      handoffLeadTo03: true,
    });
    expect(handoff.handedTo03Now).toBe(true);
    expect(handoff.capture.opportunityLeadCandidate?.handedTo03).toBe(true);

    // Wrong undoToken rejected
    expect(() =>
      svc.undoCaptureClassification({
        tenantId: TENANT,
        captureId: c1.captureId,
        undoToken: 'wrong_token_999',
      }),
    ).toThrowError(CapturePriorityDomainError);

    // Full undoable restore with genuine undoToken reverts todo & sets undoneAt
    const undone = svc.undoCaptureClassification({
      tenantId: TENANT,
      captureId: c1.captureId,
      undoToken: c1.undoToken,
      undoneAt: '2026-12-28T09:20:00.000Z',
    });
    expect(undone.restoredTodoId).toBe(confirm1.capture.createdTodoId);
    expect(undone.capture.lifecycleState).toBe('undone');
    expect(undone.capture.createdTodoId).toBeNull();
    expect(undone.capture.undoneAt).toBe('2026-12-28T09:20:00.000Z');
    expect(
      QuickCaptureItemSchema.safeParse(undone.capture.contractItem).success,
    ).toBe(true);

    // Direct human reclassification fixes Bot's guess
    const reclassed = svc.reclassifyCapture({
      tenantId: TENANT,
      captureId: c4.captureId,
      newCategory: 'deliverable_feedback',
      reasonNote: '实际是品牌单页改稿建议',
    });
    expect(reclassed.capture.suggestedCategory).toBe('deliverable_feedback');
    expect(reclassed.capture.assignmentUnclear).toBe(false);
  });
});
