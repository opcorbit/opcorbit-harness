import { describe, expect, it } from 'vitest';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  ReleaseStore,
  computeThreeFieldValueDigest,
  verifyThreeFieldValueDigest,
} from '@/domain/releases';

function getFixturesAndActors() {
  const fixtures = loadSyntheticFixtures();
  const approverA = fixtures.actors.find((a) => a.actorId === 'approver_a')!;
  const reviewerB = fixtures.actors.find((a) => a.actorId === 'reviewer_b')!;
  const unauthorizedC = fixtures.actors.find(
    (a) => a.actorId === 'unauthorized_c',
  )!;
  const singleOwner = fixtures.actors.find(
    (a) => a.actorId === 'single_sme_owner',
  )!;
  return { fixtures, approverA, reviewerB, unauthorizedC, singleOwner };
}

describe('Role L: Digest-Bound 03->04 Releases & G06 SME Separation of Duties (US-028, US-032, US-033, G06)', () => {
  const approvedFields = {
    serviceName: '合成电商运营核对服务',
    requiredInputs: ['脱敏台账摘要', '核对清单模板'],
    deliverableScope: '内部品牌单页草稿（仅内部审阅，不含报价与客户隐私）',
  };

  const fullChecklist = {
    serviceNameApproved: true,
    requiredInputsApproved: true,
    deliverableScopeApproved: true,
    expiresAtReviewed: true,
  };

  it('US-028: blocks 03->04 release when buyer signoff evidence is missing even if all 3 fields are filled', () => {
    const store = new ReleaseStore();
    const { approverA, reviewerB } = getFixturesAndActors();

    const beforeCount = store.releases.size;
    const res = store.issueDigestBoundRelease({
      actor: approverA,
      tenantId: approverA.tenantId,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      fields: approvedFields,
      checklist: fullChecklist,
      reviewerActorId: reviewerB.actorId,
      stage1Confirmation: {
        confirmationId: 'conf_us028_1',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '核认三字段',
        confirmedAt: '2026-12-28T01:00:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_us028_2',
        actorId: reviewerB.actorId,
        stage: 2,
        actionSummary: '复核放行',
        confirmedAt: '2026-12-28T01:02:00.000Z',
      },
      now: '2026-12-28T01:02:00.000Z',
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(422);
      expect(res.code).toBe('MISSING_REQUIRED_EVIDENCE');
      expect(res.missingItems?.[0]?.itemKey).toBe('buyer_signoff');
      expect(res.returnPath).toBe('/opportunities/opp_alpha_001');
    }
    expect(store.releases.size).toBe(beforeCount);
  });

  it('US-033: enforces item-by-item 3-field checklist, rejects missing check or stale evidenceVersion, and binds deterministic SHA-256 threeFieldValueDigest', () => {
    const store = new ReleaseStore();
    const { approverA, reviewerB } = getFixturesAndActors();

    // Supplement A2 buyer role proof so buyerVerified becomes true (v2)
    store.supplementOpportunityEvidence({
      actor: approverA,
      opportunityId: 'opp_alpha_001',
      sourceTitle: '合成角色证明 A2',
      excerpt: '业务负责人为预算审批角色，具体预算批准结果仍待确认。',
      verifiesBuyerRole: true,
      buyerApproverRoleLabel: '业务负责人',
      now: '2026-12-28T01:05:00.000Z',
    });

    // Missing one checklist item MUST fail
    const incomplete = store.issueDigestBoundRelease({
      actor: approverA,
      tenantId: approverA.tenantId,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      fields: approvedFields,
      checklist: {
        ...fullChecklist,
        deliverableScopeApproved: false,
      },
      reviewerActorId: reviewerB.actorId,
      stage1Confirmation: {
        confirmationId: 'conf_inc_1',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '核认三字段',
        confirmedAt: '2026-12-28T01:06:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_inc_2',
        actorId: reviewerB.actorId,
        stage: 2,
        actionSummary: '复核放行',
        confirmedAt: '2026-12-28T01:07:00.000Z',
      },
      now: '2026-12-28T01:07:00.000Z',
    });
    expect(incomplete.ok).toBe(false);
    if (!incomplete.ok) {
      expect(incomplete.code).toBe('INCOMPLETE_ITEM_APPROVAL');
    }

    // Stale expectedEvidenceVersion MUST fail (v1 while current is v2)
    const staleVer = store.issueDigestBoundRelease({
      actor: approverA,
      tenantId: approverA.tenantId,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      fields: approvedFields,
      checklist: fullChecklist,
      expectedEvidenceVersion: 1,
      reviewerActorId: reviewerB.actorId,
      stage1Confirmation: {
        confirmationId: 'conf_stale_1',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '核认三字段',
        confirmedAt: '2026-12-28T01:06:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_stale_2',
        actorId: reviewerB.actorId,
        stage: 2,
        actionSummary: '复核放行',
        confirmedAt: '2026-12-28T01:07:00.000Z',
      },
      now: '2026-12-28T01:07:00.000Z',
    });
    expect(staleVer.ok).toBe(false);
    if (!staleVer.ok) {
      expect(staleVer.status).toBe(412);
      expect(staleVer.code).toBe('STALE_EVIDENCE_VERSION');
    }

    // Complete two-person issuance succeeds with deterministic SHA-256 digest
    const issued = store.issueDigestBoundRelease({
      actor: approverA,
      tenantId: approverA.tenantId,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      fields: approvedFields,
      checklist: fullChecklist,
      expectedEvidenceVersion: 2,
      reviewerActorId: reviewerB.actorId,
      stage1Confirmation: {
        confirmationId: 'conf_ok_1',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '逐项核认三字段摘要',
        confirmedAt: '2026-12-28T01:06:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_ok_2',
        actorId: reviewerB.actorId,
        stage: 2,
        actionSummary: '独立复核放行许可',
        confirmedAt: '2026-12-28T01:07:00.000Z',
      },
      now: '2026-12-28T01:07:00.000Z',
    });

    expect(issued.ok).toBe(true);
    if (issued.ok) {
      const expectedDigest = computeThreeFieldValueDigest(approvedFields);
      expect(issued.release.record.threeFieldValueDigest).toBe(expectedDigest);
      expect(
        verifyThreeFieldValueDigest(
          approvedFields,
          issued.release.record.threeFieldValueDigest,
        ),
      ).toBe(true);
      expect(
        verifyThreeFieldValueDigest(
          { ...approvedFields, serviceName: '篡改后服务名' },
          issued.release.record.threeFieldValueDigest,
        ),
      ).toBe(false);
      expect(issued.release.record.issuer).toBe('main_ts_control_plane');
      expect(issued.release.record.approverId).toBe(approverA.actorId);
      expect(issued.release.sodMode).toBe('two_person');
      expect(issued.release.sodAuditTrail.selfReviewMarker).toBe(false);
    }
  });

  it('G06: blocks stage 04 self-sign/escalation (0 violations) and enforces two-person default vs explicit single-person dual sequential confirmation', () => {
    const store = new ReleaseStore();
    const { approverA, reviewerB, singleOwner } = getFixturesAndActors();

    store.supplementOpportunityEvidence({
      actor: approverA,
      opportunityId: 'opp_alpha_001',
      sourceTitle: '角色证明 A2',
      excerpt: '业务负责人确认角色',
      verifiesBuyerRole: true,
      now: '2026-12-28T01:10:00.000Z',
    });

    // 1. Stage 04 reviewer CANNOT self-issue or escalate into approver
    const stage04Escalation = store.issueDigestBoundRelease({
      actor: reviewerB,
      tenantId: reviewerB.tenantId,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      fields: approvedFields,
      checklist: fullChecklist,
      reviewerActorId: approverA.actorId,
      stage1Confirmation: {
        confirmationId: 'conf_esc_1',
        actorId: reviewerB.actorId,
        stage: 1,
        actionSummary: '试图越权签发',
        confirmedAt: '2026-12-28T01:11:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_esc_2',
        actorId: approverA.actorId,
        stage: 2,
        actionSummary: '确认',
        confirmedAt: '2026-12-28T01:12:00.000Z',
      },
      now: '2026-12-28T01:12:00.000Z',
    });
    expect(stage04Escalation.ok).toBe(false);
    if (!stage04Escalation.ok) {
      expect(stage04Escalation.status).toBe(403);
      expect(stage04Escalation.code).toBe('FORBIDDEN_ROLE_ESCALATION');
    }

    // 2. Spoofed non-main_ts_control_plane issuer MUST be rejected
    const spoofedIssuer = store.issueDigestBoundRelease({
      actor: approverA,
      tenantId: approverA.tenantId,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      issuer: 'stage_04_agent',
      fields: approvedFields,
      checklist: fullChecklist,
      reviewerActorId: reviewerB.actorId,
      stage1Confirmation: {
        confirmationId: 'conf_spoof_1',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '确认',
        confirmedAt: '2026-12-28T01:11:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_spoof_2',
        actorId: reviewerB.actorId,
        stage: 2,
        actionSummary: '确认',
        confirmedAt: '2026-12-28T01:12:00.000Z',
      },
      now: '2026-12-28T01:12:00.000Z',
    });
    expect(spoofedIssuer.ok).toBe(false);
    if (!spoofedIssuer.ok) {
      expect(spoofedIssuer.code).toBe('FORBIDDEN_ISSUER');
    }

    // 3. Default two-person mode: approverId === reviewerId MUST fail
    const samePersonDefault = store.issueDigestBoundRelease({
      actor: approverA,
      tenantId: approverA.tenantId,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      fields: approvedFields,
      checklist: fullChecklist,
      reviewerActorId: approverA.actorId,
      stage1Confirmation: {
        confirmationId: 'conf_same_1',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '自审1',
        confirmedAt: '2026-12-28T01:11:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_same_2',
        actorId: approverA.actorId,
        stage: 2,
        actionSummary: '自审2',
        confirmedAt: '2026-12-28T01:12:00.000Z',
      },
      now: '2026-12-28T01:12:00.000Z',
    });
    expect(samePersonDefault.ok).toBe(false);
    if (!samePersonDefault.ok) {
      expect(samePersonDefault.status).toBe(403);
      expect(samePersonDefault.code).toBe('G06_SOD_VIOLATION');
    }

    // 4. Single-person mode with non-sequential confirmation (stage2 <= stage1) MUST fail
    const nonSeqSingle = store.issueDigestBoundRelease({
      actor: singleOwner,
      tenantId: singleOwner.tenantId,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      fields: approvedFields,
      checklist: fullChecklist,
      reviewerActorId: singleOwner.actorId,
      smeSinglePersonModeEnabled: true,
      requestSinglePersonSelfReview: true,
      singlePersonModeOptInAt: '2026-12-28T01:10:00.000Z',
      stage1Confirmation: {
        confirmationId: 'conf_nonseq_1',
        actorId: singleOwner.actorId,
        stage: 1,
        actionSummary: '第一阶段核认',
        confirmedAt: '2026-12-28T01:12:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_nonseq_2',
        actorId: singleOwner.actorId,
        stage: 2,
        actionSummary: '第二阶段核认',
        confirmedAt: '2026-12-28T01:12:00.000Z',
      },
      now: '2026-12-28T01:12:00.000Z',
    });
    expect(nonSeqSingle.ok).toBe(false);
    if (!nonSeqSingle.ok) {
      expect(nonSeqSingle.code).toBe('G06_SOD_VIOLATION');
    }

    // 5. Explicit single-person mode with opt-in timestamp + selfReviewMarker + stage2 > stage1 PASSES
    const validSingle = store.issueDigestBoundRelease({
      actor: singleOwner,
      tenantId: singleOwner.tenantId,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      fields: approvedFields,
      checklist: fullChecklist,
      reviewerActorId: singleOwner.actorId,
      smeSinglePersonModeEnabled: true,
      requestSinglePersonSelfReview: true,
      singlePersonModeOptInAt: '2026-12-28T01:10:00.000Z',
      stage1Confirmation: {
        confirmationId: 'conf_single_1',
        actorId: singleOwner.actorId,
        stage: 1,
        actionSummary: '小微单人第一阶段三字段核认',
        confirmedAt: '2026-12-28T01:11:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_single_2',
        actorId: singleOwner.actorId,
        stage: 2,
        actionSummary: '小微单人第二阶段独立复核',
        confirmedAt: '2026-12-28T01:13:00.000Z',
      },
      now: '2026-12-28T01:13:00.000Z',
    });
    expect(validSingle.ok).toBe(true);
    if (validSingle.ok) {
      expect(validSingle.release.sodMode).toBe('single_person_self_review');
      expect(validSingle.release.record.smeSeparationOfDuties.selfReviewMarker).toBe(
        true,
      );
      expect(
        validSingle.release.record.smeSeparationOfDuties.singlePersonModeOptInAt,
      ).toBe('2026-12-28T01:10:00.000Z');
      expect(validSingle.release.sodAuditTrail.confirmationSeparationMs).toBe(
        120_000,
      );
    }
  });

  it('US-032: human takeover bumps fencing epoch and rejects stale delayed executor writes', () => {
    const store = new ReleaseStore();
    const { approverA } = getFixturesAndActors();

    expect(store.assertWriteFenceValid('opp_alpha_001', 1).ok).toBe(true);
    const takeover = store.recordHumanTakeover({
      actor: approverA,
      opportunityId: 'opp_alpha_001',
      now: '2026-12-28T01:20:00.000Z',
    });
    expect(takeover).not.toBeNull();
    expect(takeover?.previousFenceEpoch).toBe(1);
    expect(takeover?.newFenceEpoch).toBe(2);

    // Delayed write from superseded executor epoch 1 MUST be rejected
    const staleWrite = store.assertWriteFenceValid('opp_alpha_001', 1);
    expect(staleWrite.ok).toBe(false);
    if (!staleWrite.ok) {
      expect(staleWrite.code).toBe('STALE_FENCE_REJECTED');
    }
    expect(store.assertWriteFenceValid('opp_alpha_001', 2).ok).toBe(true);
  });
});
