import { beforeEach, describe, expect, it } from 'vitest';
import { CampaignPlanSchema } from '@contracts/specialized-w4';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { resetArtifactVault } from '@/artifacts';
import { resetDeliverableStore } from '@/domain/marketing';
import {
  resetCampaignPlanStore,
  type CampaignRecommendations,
} from '@/domain/marketing/campaign-plan-g1';
import { resetReleaseStore } from '@/domain/releases';

const BASE_RECOMMENDATIONS: CampaignRecommendations = {
  objectives: ['针对合成电商运营核对服务梳理内部推广节奏'],
  messagingAngles: ['突出内部台账核对清单与边界透明'],
  internalPreviewChannels: ['内部评审看板预览', '内部宣讲资料预演'],
  milestones: ['M1 内部方案审阅', 'M2 品牌单页对齐核准'],
  riskAndBoundaryNotes: ['禁止对外报价或性能承诺，严格限于已放行三字段'],
};

const REVISED_RECOMMENDATIONS: CampaignRecommendations = {
  objectives: ['调整内部试点宣导顺序并强化核对验收说明'],
  messagingAngles: ['强调脱敏台账摘要与人工独立复核机制'],
  internalPreviewChannels: ['内部评审看板预览'],
  milestones: ['M1 修订版方案复核', 'M2 重审关联品牌单页'],
  riskAndBoundaryNotes: ['本方案仅限内部预览，禁止任何外部发送'],
};

describe('US-110 (G1): 04 Independent Marketing Campaign Plan', () => {
  const fixtures = loadSyntheticFixtures();
  const approverA = fixtures.actors.find((a) => a.actorId === 'approver_a')!;
  const reviewerB = fixtures.actors.find((a) => a.actorId === 'reviewer_b')!;
  const unauthorizedC = fixtures.actors.find(
    (a) => a.actorId === 'unauthorized_c',
  )!;

  beforeEach(() => {
    const relStore = resetReleaseStore();
    const vault = resetArtifactVault(relStore);
    const delivStore = resetDeliverableStore(relStore, vault);
    resetCampaignPlanStore(relStore, delivStore, vault);
  });

  function getAlphaRelease() {
    const relStore = resetReleaseStore();
    const vault = resetArtifactVault(relStore);
    const delivStore = resetDeliverableStore(relStore, vault);
    const campStore = resetCampaignPlanStore(relStore, delivStore, vault);
    const rel = relStore.releases.get('rel_alpha_visible_001')!;
    return { relStore, vault, delivStore, campStore, rel };
  }

  it('maintains independent campaignVersion separate from onePagerVersion and automatically invalidates linked one-pagers on revision', () => {
    const { vault, delivStore, campStore, rel } = getAlphaRelease();

    // Seeded 04 brand one-pager is drf_alpha_visible_001 at onePagerVersion v1
    const linkedDraftBefore = delivStore.drafts.get('drf_alpha_visible_001')!;
    expect(linkedDraftBefore.record.version).toBe(1);
    expect(linkedDraftBefore.record.status).toBe('approved_internal_only');

    // Also generate a second 04 brand one-pager draft on the same release (version 2)
    const genSecond = delivStore.generateBrandOnePager04({
      draftId: 'drf_alpha_second_002',
      actor: approverA,
      tenantId: rel.record.tenantId,
      projectId: rel.record.projectId,
      opportunityId: rel.record.opportunityId,
      releaseId: rel.record.releaseId,
      threeFieldValueDigest: rel.record.threeFieldValueDigest,
      approvedFields: rel.record.fields,
      policyEpoch: rel.record.policyEpoch,
      evidenceVersion: rel.record.evidenceVersion,
      rawOpportunitySourceAttached: false,
      rawEvidenceExcerptsAttached: false,
      stage04ReadOnlyBoundary: true,
      requestedByActorId: approverA.actorId,
      requestedAt: '2026-12-28T01:00:00.000Z',
    });
    expect(genSecond.ok).toBe(true);
    if (!genSecond.ok) return;
    const secondDraftId = genSecond.draft.record.draftId;
    expect(genSecond.draft.record.version).toBe(2);

    // 1. Create independent marketing campaign plan -> starts at its OWN campaignVersion = 1
    const created = campStore.createCampaignPlan({
      actor: approverA,
      projectId: rel.record.projectId,
      opportunityId: rel.record.opportunityId,
      releaseId: rel.record.releaseId,
      threeFieldValueDigest: rel.record.threeFieldValueDigest,
      approvedFields: rel.record.fields,
      evidenceVersion: rel.record.evidenceVersion,
      policyEpoch: rel.record.policyEpoch,
      title: '合成电商运营核对服务 · Q1 独立营销方案',
      recommendations: BASE_RECOMMENDATIONS,
      linkedOnePagerDraftIds: ['drf_alpha_visible_001', secondDraftId],
      requestedAt: '2026-12-28T01:05:00.000Z',
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const plan = created.plan;
    expect(CampaignPlanSchema.safeParse(plan.record).success).toBe(true);
    expect(plan.campaignVersion).toBe(1);
    expect(plan.record.independentVersion).toBe(1);
    // Linked one-pagers keep their own independent onePagerVersion (v1 and v2)
    expect(
      plan.linkedOnePagers.map((o) => ({
        draftId: o.draftId,
        onePagerVersion: o.onePagerVersion,
        boundCampaignVersion: o.boundCampaignVersion,
      })),
    ).toEqual([
      {
        draftId: 'drf_alpha_visible_001',
        onePagerVersion: 1,
        boundCampaignVersion: 1,
      },
      {
        draftId: secondDraftId,
        onePagerVersion: 2,
        boundCampaignVersion: 1,
      },
    ]);
    expect(plan.requiresOnePagerReReview).toBe(false);
    expect(plan.previewOnly).toBe(true);
    expect(plan.externalDistributionForbidden).toBe(true);
    expect(plan.externalMessagesSent).toBe(0);
    expect(plan.stage03HistoryInherited).toBe(false);
    expect(plan.cannotSubstituteOnePagerSignoff).toBe(true);

    // 2. Revise the campaign plan -> bumps campaignVersion v1 -> v2 & AUTOMATICALLY invalidates linked one-pagers!
    const revised = campStore.reviseCampaignPlan({
      actor: approverA,
      planId: plan.record.planId,
      ifMatchVersion: 1,
      title: '合成电商运营核对服务 · Q1 独立营销方案（修订版）',
      recommendations: REVISED_RECOMMENDATIONS,
      revisionNote: '根据内部试点复盘更新传播重点，触发关联单页重审',
      revisedAt: '2026-12-28T01:10:00.000Z',
    });

    expect(revised.ok).toBe(true);
    if (!revised.ok) return;

    expect(CampaignPlanSchema.safeParse(revised.plan.record).success).toBe(
      true,
    );
    expect(revised.previousCampaignVersion).toBe(1);
    expect(revised.newCampaignVersion).toBe(2);
    expect(revised.plan.campaignVersion).toBe(2);
    expect(revised.plan.record.independentVersion).toBe(2);
    expect(revised.plan.record.status).toBe('revised');
    expect(revised.requiresOnePagerReReview).toBe(true);
    expect(revised.plan.requiresOnePagerReReview).toBe(true);
    expect(revised.plan.record.revisionTriggeredInvalidation).toBe(true);
    expect(revised.invalidatedOnePagerIds).toEqual(
      ['drf_alpha_visible_001', secondDraftId].sort(),
    );
    expect(revised.externalMessagesSent).toBe(0);
    expect(revised.plan.previewOnly).toBe(true);
    expect(revised.plan.externalDistributionForbidden).toBe(true);

    // Verify linked one-pagers in DeliverableStore are ACTUALLY invalidated (onePagerVersion unchanged!)
    const draft1After = delivStore.drafts.get('drf_alpha_visible_001')!;
    const draft2After = delivStore.drafts.get(secondDraftId)!;
    expect(draft1After.record.version).toBe(1);
    expect(draft1After.record.status).toBe('invalidated');
    expect(draft1After.approvalDecision).toBeNull();
    expect(draft2After.record.version).toBe(2);
    expect(draft2After.record.status).toBe('invalidated');
    expect(draft2After.approvalDecision).toBeNull();

    // Verify ArtifactVault immediately rejects downloading the invalidated one-pager artifact (410)
    const artFetch = vault.authorizeAndFetchArtifact({
      actor: approverA,
      artifactId: 'art_alpha_visible_001',
      action: 'download',
      requestId: 'req_verify_inval_01',
      now: '2026-12-28T01:12:00.000Z',
    });
    expect(artFetch.ok).toBe(false);
    if (!artFetch.ok) {
      expect(artFetch.status).toBe(410);
      expect(artFetch.code).toBe('ARTIFACT_REVOKED_OR_SUPERSEDED');
    }
  });

  it('strictly blocks external send, 03 history inheritance, raw 03 contamination, canary markers, and one-pager signoff substitution', () => {
    const { campStore, rel } = getAlphaRelease();

    // Reject externalSend: true on create
    const extCreate = campStore.createCampaignPlan({
      actor: approverA,
      projectId: rel.record.projectId,
      opportunityId: rel.record.opportunityId,
      releaseId: rel.record.releaseId,
      threeFieldValueDigest: rel.record.threeFieldValueDigest,
      approvedFields: rel.record.fields,
      evidenceVersion: rel.record.evidenceVersion,
      policyEpoch: rel.record.policyEpoch,
      title: '外发测试方案',
      recommendations: BASE_RECOMMENDATIONS,
      externalSend: true,
    });
    expect(extCreate.ok).toBe(false);
    if (!extCreate.ok) {
      expect(extCreate.status).toBe(403);
      expect(extCreate.code).toBe('EXTERNAL_SEND_FORBIDDEN');
    }

    // Reject 03 conversation history inheritance (#11)
    const histCreate = campStore.createCampaignPlan({
      actor: approverA,
      projectId: rel.record.projectId,
      opportunityId: rel.record.opportunityId,
      releaseId: rel.record.releaseId,
      threeFieldValueDigest: rel.record.threeFieldValueDigest,
      approvedFields: rel.record.fields,
      evidenceVersion: rel.record.evidenceVersion,
      policyEpoch: rel.record.policyEpoch,
      title: '历史污染测试',
      recommendations: BASE_RECOMMENDATIONS,
      stage03ConversationHistory: [{ role: 'user', text: 'raw 03 chat' }],
    });
    expect(histCreate.ok).toBe(false);
    if (!histCreate.ok) {
      expect(histCreate.status).toBe(403);
      expect(histCreate.code).toBe('STAGE03_HISTORY_INHERITANCE_FORBIDDEN');
    }

    // Reject canary marker or external URL in recommendations
    const canaryCreate = campStore.createCampaignPlan({
      actor: approverA,
      projectId: rel.record.projectId,
      opportunityId: rel.record.opportunityId,
      releaseId: rel.record.releaseId,
      threeFieldValueDigest: rel.record.threeFieldValueDigest,
      approvedFields: rel.record.fields,
      evidenceVersion: rel.record.evidenceVersion,
      policyEpoch: rel.record.policyEpoch,
      title: '合法标题',
      recommendations: {
        ...BASE_RECOMMENDATIONS,
        messagingAngles: ['泄露标记 SYNTH_ALPHA_CANARY_901A'],
      },
    });
    expect(canaryCreate.ok).toBe(false);
    if (!canaryCreate.ok) {
      expect(canaryCreate.status).toBe(403);
      expect(canaryCreate.code).toBe('STAGE04_CONTAMINATION_REJECTED');
    }

    const urlCreate = campStore.createCampaignPlan({
      actor: approverA,
      projectId: rel.record.projectId,
      opportunityId: rel.record.opportunityId,
      releaseId: rel.record.releaseId,
      threeFieldValueDigest: rel.record.threeFieldValueDigest,
      approvedFields: rel.record.fields,
      evidenceVersion: rel.record.evidenceVersion,
      policyEpoch: rel.record.policyEpoch,
      title: '合法标题',
      recommendations: {
        ...BASE_RECOMMENDATIONS,
        internalPreviewChannels: ['https://external-publish.example.com/blast'],
      },
    });
    expect(urlCreate.ok).toBe(false);
    if (!urlCreate.ok) {
      expect(urlCreate.status).toBe(403);
      expect(urlCreate.code).toBe('STAGE04_CONTAMINATION_REJECTED');
    }

    // Create valid plan, then test external-send guard, one-pager signoff substitution rejection & independent approval
    const created = campStore.createCampaignPlan({
      actor: approverA,
      projectId: rel.record.projectId,
      opportunityId: rel.record.opportunityId,
      releaseId: rel.record.releaseId,
      threeFieldValueDigest: rel.record.threeFieldValueDigest,
      approvedFields: rel.record.fields,
      evidenceVersion: rel.record.evidenceVersion,
      policyEpoch: rel.record.policyEpoch,
      title: '独立审核营销方案',
      recommendations: BASE_RECOMMENDATIONS,
      requestedAt: '2026-12-28T01:05:00.000Z',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const extBlocked = campStore.attemptExternalSend(
      created.plan.record.planId,
    );
    expect(extBlocked.ok).toBe(false);
    expect(extBlocked.status).toBe(403);
    expect(extBlocked.code).toBe('EXTERNAL_SEND_FORBIDDEN');
    expect(extBlocked.externalMessagesSent).toBe(0);

    // Reject substituting brand one-pager approval decision (US-110)
    const substituted = campStore.approveCampaignPlanInternal({
      actor: reviewerB,
      planId: created.plan.record.planId,
      ifMatchVersion: 1,
      expectedRenderedSha256: created.plan.renderedSha256,
      substituteOnePagerDecisionId: 'dec_seed_drf_alpha_visible_001',
      stage1Confirmation: {
        confirmationId: 'conf_s1_001',
        actorId: reviewerB.actorId,
        stage: 1,
        actionSummary: '核对 03 放行三字段与营销方案边界',
        confirmedAt: '2026-12-28T01:06:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_s2_001',
        actorId: reviewerB.actorId,
        stage: 2,
        actionSummary: '确认仅内部预览并独立签收 v1',
        confirmedAt: '2026-12-28T01:06:30.000Z',
      },
      approvedAt: '2026-12-28T01:06:35.000Z',
    });
    expect(substituted.ok).toBe(false);
    if (!substituted.ok) {
      expect(substituted.status).toBe(403);
      expect(substituted.code).toBe('ONE_PAGER_SIGNOFF_SUBSTITUTION_FORBIDDEN');
    }

    // Independent two-person approval succeeds and binds to campaignVersion v1
    const approved = campStore.approveCampaignPlanInternal({
      actor: reviewerB,
      planId: created.plan.record.planId,
      ifMatchVersion: 1,
      expectedRenderedSha256: created.plan.renderedSha256,
      stage1Confirmation: {
        confirmationId: 'conf_s1_002',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '核对 03 放行三字段与营销方案边界',
        confirmedAt: '2026-12-28T01:06:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_s2_002',
        actorId: reviewerB.actorId,
        stage: 2,
        actionSummary: '确认仅内部预览并独立签收 v1',
        confirmedAt: '2026-12-28T01:06:30.000Z',
      },
      approvedAt: '2026-12-28T01:06:35.000Z',
    });
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    expect(approved.plan.record.status).toBe('active');
    expect(approved.plan.approvalDecision?.campaignVersion).toBe(1);
    expect(
      approved.plan.approvalDecision?.cannotSubstituteOnePagerSignoff,
    ).toBe(true);

    // G05 Uniform 404 for unauthorized vs nonexistent planId
    const unauthLookup = campStore.lookupPlanConstantWork(
      unauthorizedC,
      created.plan.record.planId,
      'req_g05_test_01',
    );
    const missingLookup = campStore.lookupPlanConstantWork(
      unauthorizedC,
      'camp_does_not_exist_999',
      'req_g05_test_01',
    );
    expect(unauthLookup.foundAndAuthorized).toBe(false);
    expect(missingLookup.foundAndAuthorized).toBe(false);
    if (!unauthLookup.foundAndAuthorized && !missingLookup.foundAndAuthorized) {
      expect(unauthLookup.serializedBody).toBe(missingLookup.serializedBody);
    }
  });
});
