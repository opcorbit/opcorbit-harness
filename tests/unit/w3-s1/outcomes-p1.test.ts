import { beforeEach, describe, expect, it } from 'vitest';
import {
  OutcomesDomainError,
  OutcomesP1Service,
  resetOutcomesP1Service,
} from '@/orchestration/outcomes-p1';

const TENANT = 'tenant_synth_001';
const PROJ_A = 'proj_synth_pilot_a';
const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);
const SHA_3 = '3'.repeat(64);
const NOW = '2026-12-28T09:00:00.000Z';
const DUE = '2026-12-29T10:00:00.000Z';
const LATER_DUE = '2026-12-31T10:00:00.000Z';

describe('W3-S1 Outcomes P1 Engine (US-051, US-052, US-053, US-114, US-130)', () => {
  let service: OutcomesP1Service;

  beforeEach(() => {
    service = resetOutcomesP1Service();
  });

  it('US-051: generates unique internal next-step outcome pointing to valid delivery version with zero external send or ledger mutation', () => {
    const { outcome } = service.createOutcomeNextStep({
      outcomeId: 'out_051_01',
      tenantId: TENANT,
      projectId: PROJ_A,
      sourceKind: 'release',
      sourceId: 'rel_brand_001',
      sourceVersion: 2,
      sourceDigestSha256: SHA_1,
      nextStepKey: 'confirm_internal_quote_followup',
      ownerActorId: 'approver_a',
      title: '跟进已核准品牌单页的内部报价确认',
      summary: '来源指向已核准交付版 v2，仅生成内部待办',
      followUpDueAt: DUE,
      originalLedgerDigestSha256: SHA_2,
      now: NOW,
    });

    expect(outcome.record.outcomeId).toBe('out_051_01');
    expect(outcome.record.externalAutoSendBlocked).toBe(true);
    expect(outcome.dualDeviceVisible).toBe(true);
    expect(outcome.inActiveTodoList).toBe(true);
    expect(outcome.sourceVersion).toBe(2);
    expect(outcome.sourceDigestSha256).toBe(SHA_1);
    expect(outcome.originalLedgerMutationsCount).toBe(0);
    expect(outcome.customerMessagesSent).toBe(0);
    expect(outcome.separateBusinessClosureRequired).toBe(true);

    // Duplicate unique next-step for same delivery version MUST be rejected (409)
    expect(() =>
      service.createOutcomeNextStep({
        tenantId: TENANT,
        projectId: PROJ_A,
        sourceKind: 'release',
        sourceId: 'rel_brand_001',
        sourceVersion: 2,
        nextStepKey: 'confirm_internal_quote_followup',
        ownerActorId: 'approver_a',
        title: '重复待办',
        summary: '不应重复生成',
        now: NOW,
      }),
    ).toThrowError(OutcomesDomainError);

    // Negative guards: externalSend=true and mutateOriginalLedger=true MUST fail with 403
    expect(() =>
      service.createOutcomeNextStep({
        tenantId: TENANT,
        projectId: PROJ_A,
        sourceKind: 'release',
        sourceId: 'rel_brand_001',
        sourceVersion: 3,
        nextStepKey: 'bad_ext_send',
        ownerActorId: 'approver_a',
        title: '非法外发',
        summary: '尝试向客户发送消息',
        externalSend: true,
      }),
    ).toThrowError(/EXTERNAL_SEND_FORBIDDEN|forbidden/i);

    expect(() =>
      service.createOutcomeNextStep({
        tenantId: TENANT,
        projectId: PROJ_A,
        sourceKind: 'release',
        sourceId: 'rel_brand_001',
        sourceVersion: 3,
        nextStepKey: 'bad_ledger_write',
        ownerActorId: 'approver_a',
        title: '非法改原台账',
        summary: '尝试改写业务台账',
        mutateOriginalLedger: true,
      }),
    ).toThrowError(/ORIGINAL_LEDGER_MUTATION_FORBIDDEN|never mutate/i);
  });

  it('US-052: records follow-up results (needs_evidence, deferred with mandatory new date, completed) with zero original ledger mutation', () => {
    service.createOutcomeNextStep({
      outcomeId: 'out_052_01',
      tenantId: TENANT,
      projectId: PROJ_A,
      sourceKind: 'opportunity',
      sourceId: 'opp_alpha_001',
      sourceVersion: 1,
      nextStepKey: 'buyer_signoff_followup',
      ownerActorId: 'approver_a',
      title: '核验买单人确认进展',
      summary: '等待补证或完成',
      originalLedgerDigestSha256: SHA_2,
      now: NOW,
    });

    // 1. needs_evidence -> returns to original task (`opp_alpha_001`) without fabricating completion
    const needsEv = service.recordFollowUpResult({
      outcomeId: 'out_052_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      resultKind: 'needs_evidence',
      basisSummary: '缺少买单人书面确认，退回原任务补证',
      evidenceRefs: ['ev_missing_01'],
      currentOriginalLedgerDigestSha256: SHA_2,
      now: '2026-12-28T11:00:00.000Z',
    });
    expect(needsEv.entry.returnedToSourceId).toBe('opp_alpha_001');
    expect(needsEv.outcome.record.status).toBe('awaiting_confirmation');
    expect(needsEv.outcome.inActiveTodoList).toBe(true);
    expect(needsEv.outcome.originalLedgerMutationsCount).toBe(0);

    // 2. deferred WITHOUT newReviewDueAt -> MUST fail with 422
    expect(() =>
      service.recordFollowUpResult({
        outcomeId: 'out_052_01',
        tenantId: TENANT,
        actorId: 'approver_a',
        resultKind: 'deferred',
        basisSummary: '推迟复查但没写日期',
        newReviewDueAt: null,
      }),
    ).toThrowError(/newReviewDueAt/);

    // 3. deferred WITH newReviewDueAt -> succeeds and updates due date
    const deferred = service.recordFollowUpResult({
      outcomeId: 'out_052_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      resultKind: 'deferred',
      basisSummary: '等待周四评审后复查',
      newReviewDueAt: LATER_DUE,
      currentOriginalLedgerDigestSha256: SHA_2,
      now: '2026-12-28T12:00:00.000Z',
    });
    expect(deferred.outcome.record.followUpDueAt).toBe(LATER_DUE);
    expect(deferred.entry.newReviewDueAt).toBe(LATER_DUE);

    // 4. Negative guard: altered original ledger digest -> rejected (409)
    expect(() =>
      service.recordFollowUpResult({
        outcomeId: 'out_052_01',
        tenantId: TENANT,
        actorId: 'approver_a',
        resultKind: 'completed',
        basisSummary: '尝试伴随篡改原台账完成',
        currentOriginalLedgerDigestSha256: SHA_3,
      }),
    ).toThrowError(/Original business ledger digest changed/);

    // 5. completed -> exits active todo list and preserves traceable basis
    const completed = service.recordFollowUpResult({
      outcomeId: 'out_052_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      resultKind: 'completed',
      basisSummary: '已完成内部核对并归档依据',
      evidenceRefs: ['ev_signoff_02'],
      currentOriginalLedgerDigestSha256: SHA_2,
      now: '2026-12-28T15:00:00.000Z',
    });
    expect(completed.outcome.inActiveTodoList).toBe(false);
    expect(completed.outcome.record.status).toBe('completed');
    expect(completed.outcome.followUpHistory).toHaveLength(3);
    expect(completed.outcome.originalLedgerMutationsCount).toBe(0);
  });

  it('US-053: enforces pause (reviewer + date), terminate (preserves history), and reopen (re-verifies auth + evidence & preserves prior versions)', () => {
    service.createOutcomeNextStep({
      outcomeId: 'out_053_01',
      tenantId: TENANT,
      projectId: PROJ_A,
      sourceKind: 'opportunity',
      sourceId: 'opp_alpha_001',
      sourceVersion: 1,
      sourceDigestSha256: SHA_1,
      nextStepKey: 'pause_reopen_flow',
      ownerActorId: 'approver_a',
      title: '等待客户回复的暂停与重开流程',
      summary: '初始版本摘要',
      now: NOW,
    });

    // Pause without reviewer or review date -> 422
    expect(() =>
      service.pauseOutcome({
        outcomeId: 'out_053_01',
        tenantId: TENANT,
        actorId: 'approver_a',
        reviewerActorId: '',
        reviewDueAt: '',
        reason: '暂缓',
      }),
    ).toThrowError(/reviewerActorId and reviewDueAt/);

    // Valid pause -> preserves prior version 1 snapshot
    const paused = service.pauseOutcome({
      outcomeId: 'out_053_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      reviewerActorId: 'reviewer_b',
      reviewDueAt: DUE,
      reason: '客户预算暂缓，周二复查',
      now: '2026-12-28T10:30:00.000Z',
    });
    expect(paused.outcome.lifecycleState).toBe('paused');
    expect(paused.outcome.inActiveTodoList).toBe(false);
    expect(paused.outcome.pauseReviewerActorId).toBe('reviewer_b');
    expect(paused.outcome.pauseReviewDueAt).toBe(DUE);
    expect(paused.outcome.priorVersions).toHaveLength(1);
    expect(paused.outcome.priorVersions[0]?.version).toBe(1);

    // Reopen without valid auth -> 403
    expect(() =>
      service.reopenOutcome({
        outcomeId: 'out_053_01',
        tenantId: TENANT,
        actorId: 'approver_a',
        actorAuthorized: false,
        evidenceValid: true,
        verifiedSourceVersion: 2,
        verifiedSourceDigestSha256: SHA_2,
        reason: '无权尝试重开',
      }),
    ).toThrowError(/re-verified actor authorization/);

    // Reopen with stale/invalid evidence -> 409
    expect(() =>
      service.reopenOutcome({
        outcomeId: 'out_053_01',
        tenantId: TENANT,
        actorId: 'approver_a',
        actorAuthorized: true,
        evidenceValid: false,
        verifiedSourceVersion: 2,
        verifiedSourceDigestSha256: SHA_2,
        reason: '证据已失效尝试重开',
      }),
    ).toThrowError(/evidence is stale or invalid/);

    // Valid reopen -> increments version, preserves ALL prior versions, restores active todo
    const reopened = service.reopenOutcome({
      outcomeId: 'out_053_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      actorAuthorized: true,
      evidenceValid: true,
      verifiedSourceVersion: 2,
      verifiedSourceDigestSha256: SHA_2,
      reason: '权限与新版本证据复核通过后重开',
      now: '2026-12-28T14:00:00.000Z',
    });
    expect(reopened.outcome.lifecycleState).toBe('active');
    expect(reopened.outcome.inActiveTodoList).toBe(true);
    expect(reopened.outcome.version).toBe(3);
    expect(reopened.outcome.reopenedFromVersion).toBe(2);
    expect(reopened.outcome.priorVersions).toHaveLength(2);
    expect(reopened.outcome.priorVersions.map((v) => v.version)).toEqual([1, 2]);

    // Terminate -> exits active list while keeping complete history
    const terminated = service.terminateOutcome({
      outcomeId: 'out_053_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      reason: '项目取消，退出活动列表并保留历史',
      now: '2026-12-28T16:00:00.000Z',
    });
    expect(terminated.outcome.lifecycleState).toBe('terminated');
    expect(terminated.outcome.inActiveTodoList).toBe(false);
    expect(terminated.outcome.record.status).toBe('archived');
    expect(terminated.outcome.priorVersions).toHaveLength(3);
  });

  it('US-114: reconciles morning 3 items (1 signed-off, 1 awaiting evidence, 1 undispatched draft) linked to US-084 & US-050', () => {
    const { outcome: signedOutcome } = service.createOutcomeNextStep({
      outcomeId: 'out_114_signed',
      tenantId: TENANT,
      projectId: PROJ_A,
      sourceKind: 'conversation',
      sourceId: 'conv_morning_001',
      sourceVersion: 1,
      nextStepKey: 'morning_brand_signoff',
      ownerActorId: 'approver_a',
      title: '品牌单页签收',
      summary: '早上三件事之一',
      now: NOW,
    });
    service.recordFollowUpResult({
      outcomeId: signedOutcome.record.outcomeId,
      tenantId: TENANT,
      actorId: 'approver_a',
      resultKind: 'completed',
      basisSummary: '下午已签收',
      now: '2026-12-28T16:00:00.000Z',
    });

    const { outcome: quoteOutcome } = service.createOutcomeNextStep({
      outcomeId: 'out_114_quote',
      tenantId: TENANT,
      projectId: PROJ_A,
      sourceKind: 'conversation',
      sourceId: 'conv_morning_001',
      sourceVersion: 1,
      nextStepKey: 'morning_quote_evidence',
      ownerActorId: 'approver_a',
      title: '报价差异补证',
      summary: '早上三件事之二',
      now: NOW,
    });

    const { closeout } = service.createEodThreeItemCloseout({
      closeoutId: 'eod_20261228',
      tenantId: TENANT,
      projectId: PROJ_A,
      actorId: 'approver_a',
      businessDate: '2026-12-28',
      sourceConversion: {
        conversionId: 'conv_prev_morning_01',
        tenantId: TENANT,
        conversationId: 'conv_morning_001',
        previewCount: 3,
        targets: [
          {
            previewId: 'prev_1',
            disposition: 'work_item',
            targetId: 'wi_brand_1',
            title: '品牌单页签收',
          },
          {
            previewId: 'prev_2',
            disposition: 'work_item',
            targetId: 'wi_quote_2',
            title: '报价差异补证',
          },
          {
            previewId: 'prev_3',
            disposition: 'draft',
            targetId: 'draft_followup_3',
            title: '未派发客户跟进草稿',
          },
        ],
        createdWorkItemCount: 2,
        createdDraftCount: 1,
        createdAt: NOW,
      },
      originalMinutesId: 'min_morning_001',
      originalMinutesVersion: 1,
      originalMinutesDigestSha256: SHA_1,
      items: [
        {
          previewId: 'prev_1',
          title: '品牌单页签收',
          disposition: 'work_item',
          targetId: 'wi_brand_1',
          outcomeId: signedOutcome.record.outcomeId,
          eodStatus: 'signed_off',
          evidenceNote: '已签收 v1',
          adoptedFromMinutesExcerpt: '早会纪要 #1：确认品牌单页',
        },
        {
          previewId: 'prev_2',
          title: '报价差异补证',
          disposition: 'work_item',
          targetId: 'wi_quote_2',
          outcomeId: quoteOutcome.record.outcomeId,
          eodStatus: 'awaiting_evidence',
          evidenceNote: '等待采购确认最终报价',
          adoptedFromMinutesExcerpt: '早会纪要 #2：核对报价差异',
        },
        {
          previewId: 'prev_3',
          title: '未派发客户跟进草稿',
          disposition: 'draft',
          targetId: 'draft_followup_3',
          outcomeId: null,
          eodStatus: 'undispatched_draft',
          evidenceNote: '保留草稿，不计入已建工作项',
          adoptedFromMinutesExcerpt: '早会纪要 #3：暂存客户回访草稿',
        },
      ],
      now: '2026-12-28T18:00:00.000Z',
    });

    expect(closeout.totalMorningItems).toBe(3);
    expect(closeout.signedOffItems).toHaveLength(1);
    expect(closeout.awaitingEvidenceItems).toHaveLength(1);
    expect(closeout.undispatchedDraftItems).toHaveLength(1);
    expect(closeout.createdWorkItemCount).toBe(2);
    expect(closeout.undispatchedDraftCount).toBe(1);
    // Next-day todo MUST contain ONLY the quote awaiting evidence!
    expect(closeout.nextDayTodoItems.map((i) => i.previewId)).toEqual(['prev_2']);
    expect(closeout.originalMinutesId).toBe('min_morning_001');
    expect(closeout.adoptionRecords).toHaveLength(3);
    expect(closeout.externalAutoSendBlocked).toBe(true);
    expect(closeout.originalLedgerMutationsCount).toBe(0);
  });

  it('US-130: splits engineering requirement into independent return packages with single contract maintainer, freeze gate, critical path & review-only guard', () => {
    // Rejects >1 contract maintainer
    expect(() =>
      service.splitEngineeringRequirement({
        tenantId: TENANT,
        projectId: PROJ_A,
        requirementId: 'req_bad',
        requirementTitle: '非法双契约维护者',
        createdByActorId: 'approver_a',
        calendarAssumptionNote: '2 位并行开发',
        packages: [
          {
            packageId: 'pkg_c1',
            title: '契约 1',
            ownerActorId: 'approver_a',
            roleKind: 'contract_maintainer',
            inputs: ['PRD'],
            outputs: ['schema.ts'],
            dependsOnPackageIds: [],
            acceptanceCriteria: ['typecheck'],
            estimatedPersonDays: 1,
            calendarDaysAssumption: 1,
          },
          {
            packageId: 'pkg_c2',
            title: '契约 2',
            ownerActorId: 'reviewer_b',
            roleKind: 'contract_maintainer',
            inputs: ['PRD'],
            outputs: ['schema2.ts'],
            dependsOnPackageIds: [],
            acceptanceCriteria: ['typecheck'],
            estimatedPersonDays: 1,
            calendarDaysAssumption: 1,
          },
        ],
      }),
    ).toThrowError(/exactly 1 contract_maintainer/);

    // Valid split: 1 contract maintainer + 2 parallel implementation packages + 1 integration package
    const { split } = service.splitEngineeringRequirement({
      splitId: 'reqsplit_130_01',
      tenantId: TENANT,
      projectId: PROJ_A,
      requirementId: 'req_checkout_v2',
      requirementTitle: '拆解研发需求为可独立交回的 4 个包',
      createdByActorId: 'approver_a',
      calendarAssumptionNote: '契约冻结后后端与前端可并行，但均等待冻结版契约',
      packages: [
        {
          packageId: 'pkg_contract',
          title: '冻结接口与数据结构契约',
          ownerActorId: 'approver_a',
          roleKind: 'contract_maintainer',
          inputs: ['需求规格 v1'],
          outputs: ['contracts/v2.ts'],
          dependsOnPackageIds: [],
          acceptanceCriteria: ['Zod schema 冻结并附 SHA-256'],
          estimatedPersonDays: 1,
          calendarDaysAssumption: 1,
        },
        {
          packageId: 'pkg_backend',
          title: '服务端编排实现包',
          ownerActorId: 'operator_c',
          roleKind: 'implementation_package',
          inputs: ['contracts/v2.ts'],
          outputs: ['src/orchestration/v2.ts'],
          dependsOnPackageIds: ['pkg_contract'],
          acceptanceCriteria: ['单测全部通过'],
          estimatedPersonDays: 4,
          calendarDaysAssumption: 4,
        },
        {
          packageId: 'pkg_ui',
          title: '界面组件交付包',
          ownerActorId: 'reviewer_b',
          roleKind: 'implementation_package',
          inputs: ['contracts/v2.ts'],
          outputs: ['features/v2/'],
          dependsOnPackageIds: ['pkg_contract'],
          acceptanceCriteria: ['双端验收截图'],
          estimatedPersonDays: 2,
          calendarDaysAssumption: 2,
        },
        {
          packageId: 'pkg_verify',
          title: '联调与审阅回包',
          ownerActorId: 'reviewer_b',
          roleKind: 'implementation_package',
          inputs: ['src/orchestration/v2.ts', 'features/v2/'],
          outputs: ['review-report.md'],
          dependsOnPackageIds: ['pkg_backend', 'pkg_ui'],
          acceptanceCriteria: ['零阻断缺陷'],
          estimatedPersonDays: 1.5,
          calendarDaysAssumption: 2,
        },
      ],
      now: NOW,
    });

    expect(split.contractMaintainerPackageId).toBe('pkg_contract');
    expect(split.contractMaintainerActorId).toBe('approver_a');
    expect(split.criticalPathPackageIds).toEqual([
      'pkg_contract',
      'pkg_backend',
      'pkg_verify',
    ]);
    expect(split.criticalPathCalendarDays).toBe(7); // 1 + 4 + 2
    expect(split.totalPersonDays).toBe(8.5); // 1 + 4 + 2 + 1.5
    expect(split.reviewOnlyMode).toBe(true);
    expect(split.engineeringExecutionForbidden).toBe(true);
    expect(split.inferredExternalCompletion).toBe(false);
    expect(
      split.packages
        .filter((p) => p.roleKind === 'implementation_package')
        .every((p) => p.status === 'waiting_contract_freeze'),
    ).toBe(true);

    // Implementation package cannot be accepted before contract freeze (409)
    expect(() =>
      service.submitPackageReturnReview({
        splitId: 'reqsplit_130_01',
        tenantId: TENANT,
        packageId: 'pkg_backend',
        reviewerActorId: 'reviewer_b',
        reviewEvidenceDigestSha256: SHA_2,
        reviewNotes: '尝试提前提交',
      }),
    ).toThrowError(/waiting for frozen contract/);

    // Non-maintainer cannot freeze contract (403)
    expect(() =>
      service.freezeRequirementContract({
        splitId: 'reqsplit_130_01',
        tenantId: TENANT,
        actorId: 'reviewer_b',
        contractDigestSha256: SHA_1,
      }),
    ).toThrowError(/Only designated contract maintainer/);

    // Maintainer freezes contract -> unblocks implementation packages
    const frozen = service.freezeRequirementContract({
      splitId: 'reqsplit_130_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      contractDigestSha256: SHA_1,
      now: '2026-12-28T10:00:00.000Z',
    });
    expect(frozen.split.contractFrozen).toBe(true);
    expect(
      frozen.split.packages.find((p) => p.packageId === 'pkg_backend')?.status,
    ).toBe('ready_for_return');

    // Missing evidence digest -> stays pending_evidence, NEVER infers completion!
    const missingEvidenceReview = service.submitPackageReturnReview({
      splitId: 'reqsplit_130_01',
      tenantId: TENANT,
      packageId: 'pkg_backend',
      reviewerActorId: 'reviewer_b',
      reviewEvidenceDigestSha256: null,
      reviewNotes: '原工具缺少测试证据，保持待证不推断完成',
      now: '2026-12-28T11:00:00.000Z',
    });
    expect(missingEvidenceReview.reviewedPackage.status).toBe(
      'pending_evidence',
    );
    expect(missingEvidenceReview.reviewedPackage.inferredExternalCompletion).toBe(
      false,
    );

    // With explicit SHA-256 evidence -> reviewed_accepted
    const acceptedReview = service.submitPackageReturnReview({
      splitId: 'reqsplit_130_01',
      tenantId: TENANT,
      packageId: 'pkg_backend',
      reviewerActorId: 'reviewer_b',
      reviewEvidenceDigestSha256: SHA_2,
      reviewNotes: '核对完整证据摘要后验收通过',
      now: '2026-12-28T12:00:00.000Z',
    });
    expect(acceptedReview.reviewedPackage.status).toBe('reviewed_accepted');
    expect(acceptedReview.reviewedPackage.reviewEvidenceDigestSha256).toBe(SHA_2);
  });
});
