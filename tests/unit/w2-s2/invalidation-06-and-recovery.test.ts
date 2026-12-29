import { describe, expect, it } from 'vitest';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { ReleaseStore, computeThreeFieldValueDigest } from '@/domain/releases';
import { ArtifactVaultService } from '@/artifacts';
import { DeliverableStore } from '@/domain/marketing';

function setupIsolatedStores() {
  const releaseStore = new ReleaseStore();
  const vault = new ArtifactVaultService(releaseStore);
  const deliverables = new DeliverableStore(releaseStore, vault);
  const fixtures = loadSyntheticFixtures();
  const approverA = fixtures.actors.find((a) => a.actorId === 'approver_a')!;
  const reviewerB = fixtures.actors.find((a) => a.actorId === 'reviewer_b')!;
  const singleOwner = fixtures.actors.find(
    (a) => a.actorId === 'single_sme_owner',
  )!;
  return { releaseStore, vault, deliverables, fixtures, approverA, reviewerB, singleOwner };
}

describe('#06 Reverse-Dependency Invalidation, Source Recovery & 03 Verification Boundary (US-018, 026..030, 038, 039, 108, 109)', () => {
  it('#06 / US-038 / US-108: Opp A evidence revision atomically invalidates all Opp A releases, 04 drafts, artifacts & pending exports while leaving opp_beta_002 100% valid', () => {
    const { releaseStore, vault, deliverables, approverA, singleOwner } =
      setupIsolatedStores();

    // Verify Opp B is initially active and downloadable
    const betaBefore = vault.authorizeAndFetchArtifact({
      actor: singleOwner,
      artifactId: 'art_beta_active_001',
      action: 'download',
      requestId: 'req_beta_pre_001',
      now: '2026-12-28T02:00:00.000Z',
    });
    expect(betaBefore.ok).toBe(true);

    // Trigger atomic reverse-dependency invalidation on Opp A
    const inv = releaseStore.invalidateOpportunityCascade({
      actor: approverA,
      opportunityId: 'opp_alpha_001',
      triggerReason: 'evidence_revised',
      newEvidence: {
        sourceTitle: '合成补充证据 A2（修订版）',
        excerpt: '确认业务负责人角色，预算批准结果仍未知。',
        verifiesBuyerRole: true,
        buyerApproverRoleLabel: '业务负责人',
      },
      now: '2026-12-28T02:05:00.000Z',
    });

    expect(inv).not.toBeNull();
    // Backend truth records BOTH visible and hidden dependents of Opp A
    expect(inv!.backendInvalidation.allInvalidatedReleaseIds).toEqual(
      expect.arrayContaining(['rel_alpha_visible_001', 'rel_alpha_hidden_002']),
    );
    expect(inv!.backendInvalidation.allInvalidatedArtifactIds).toEqual(
      expect.arrayContaining(['art_alpha_visible_001', 'art_alpha_hidden_002']),
    );
    expect(inv!.backendInvalidation.unaffectedOpportunityIds).toContain(
      'opp_beta_002',
    );
    expect(inv!.invalidatedPendingExportIds).toContain('exp_alpha_pending_001');
    expect(inv!.invalidatedDraftIds).toContain('drf_alpha_visible_001');

    // G05 Dual Answer: non-sme_owner approverA sees ONLY authorized visible items (no hidden leak!)
    expect(
      inv!.authorizedProjection.authorizedInvalidatedReleaseIds,
    ).toEqual(['rel_alpha_visible_001']);
    expect(
      inv!.authorizedProjection.authorizedInvalidatedArtifactIds,
    ).not.toContain('art_alpha_hidden_002');
    expect(inv!.authorizedProjection.hiddenDependencyMetadataPresent).toBe(
      false,
    );

    // Offline copy disposal notice explicitly states remote recall is impossible
    expect(inv!.offlineCopyNotice.remoteRecallImpossible).toBe(true);
    expect(inv!.offlineCopyNotice.manualDisposalRequired).toBe(true);

    // Opp A old artifact preview/download MUST be rejected immediately with 410
    const alphaDownload = vault.authorizeAndFetchArtifact({
      actor: approverA,
      artifactId: 'art_alpha_visible_001',
      action: 'download',
      requestId: 'req_alpha_post_001',
      now: '2026-12-28T02:06:00.000Z',
    });
    expect(alphaDownload.ok).toBe(false);
    if (!alphaDownload.ok) {
      expect(alphaDownload.status).toBe(410);
      expect(alphaDownload.code).toBe('ARTIFACT_REVOKED_OR_SUPERSEDED');
    }

    // Cannot resurrect invalidated Opp A release
    const resurrect = releaseStore.attemptResurrectRelease(
      'rel_alpha_visible_001',
    );
    expect(resurrect.ok).toBe(false);
    expect(resurrect.code).toBe('RESURRECTION_FORBIDDEN');

    // Opp B (opp_beta_002) MUST remain 100% valid, active, and downloadable!
    const betaRel = releaseStore.releases.get('rel_beta_active_001')!;
    expect(betaRel.record.status).toBe('active');
    const betaDraft = deliverables.drafts.get('drf_beta_active_001')!;
    expect(betaDraft.record.status).toBe('approved_internal_only');
    const betaPendingExport = releaseStore.pendingExports.get(
      'exp_beta_pending_001',
    )!;
    expect(betaPendingExport.status).toBe('pending');

    const betaAfter = vault.authorizeAndFetchArtifact({
      actor: singleOwner,
      artifactId: 'art_beta_active_001',
      action: 'download',
      requestId: 'req_beta_post_001',
      now: '2026-12-28T02:06:00.000Z',
    });
    expect(betaAfter.ok).toBe(true);
  });

  it('US-038 bidirectional: revoking Opp B release invalidates Opp B only without affecting freshly issued Opp A', () => {
    const { releaseStore, vault, approverA, reviewerB, singleOwner } =
      setupIsolatedStores();

    // Bring Opp A to v2 with buyer role verified & issue fresh active release
    releaseStore.supplementOpportunityEvidence({
      actor: approverA,
      opportunityId: 'opp_alpha_001',
      sourceTitle: 'A2',
      excerpt: '业务负责人确认角色',
      verifiesBuyerRole: true,
      now: '2026-12-28T02:10:00.000Z',
    });

    const freshAlpha = releaseStore.issueDigestBoundRelease({
      actor: approverA,
      tenantId: approverA.tenantId,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      fields: {
        serviceName: '合成电商运营核对服务 V2',
        requiredInputs: ['脱敏台账摘要'],
        deliverableScope: '内部品牌单页 V2',
      },
      checklist: {
        serviceNameApproved: true,
        requiredInputsApproved: true,
        deliverableScopeApproved: true,
        expiresAtReviewed: true,
      },
      reviewerActorId: reviewerB.actorId,
      stage1Confirmation: {
        confirmationId: 'conf_bidir_1',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '核认',
        confirmedAt: '2026-12-28T02:11:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_bidir_2',
        actorId: reviewerB.actorId,
        stage: 2,
        actionSummary: '复核',
        confirmedAt: '2026-12-28T02:12:00.000Z',
      },
      now: '2026-12-28T02:12:00.000Z',
    });
    expect(freshAlpha.ok).toBe(true);

    // Now revoke Opp B release
    const revB = releaseStore.revokeRelease({
      actor: singleOwner,
      releaseId: 'rel_beta_active_001',
      reason: 'manual_revoke_drill',
      now: '2026-12-28T02:15:00.000Z',
    });
    expect(revB.ok).toBe(true);

    // Opp B artifact is now rejected with 410
    const betaDownload = vault.authorizeAndFetchArtifact({
      actor: singleOwner,
      artifactId: 'art_beta_active_001',
      action: 'download',
      requestId: 'req_beta_rev_001',
      now: '2026-12-28T02:16:00.000Z',
    });
    expect(betaDownload.ok).toBe(false);
    if (!betaDownload.ok) {
      expect(betaDownload.status).toBe(410);
    }

    // Fresh Opp A release remains 100% active!
    if (freshAlpha.ok) {
      const storedAlpha = releaseStore.releases.get(
        freshAlpha.release.record.releaseId,
      )!;
      expect(storedAlpha.record.status).toBe('active');
    }
  });

  it('US-039: unreadable source freezes release & download; recovery with changed evidence forces full re-sign chain', () => {
    const { releaseStore, vault, deliverables, singleOwner } =
      setupIsolatedStores();

    // Freeze Opp B source readability
    releaseStore.setSourceReadability({
      opportunityId: 'opp_beta_002',
      readable: false,
      reason: '源库连接中断，冻结放行与下载',
      now: '2026-12-28T03:00:00.000Z',
    });

    // Download while frozen MUST fail with 409 SOURCE_UNREADABLE_FROZEN
    const frozenDl = vault.authorizeAndFetchArtifact({
      actor: singleOwner,
      artifactId: 'art_beta_active_001',
      action: 'download',
      requestId: 'req_frozen_001',
      now: '2026-12-28T03:01:00.000Z',
    });
    expect(frozenDl.ok).toBe(false);
    if (!frozenDl.ok) {
      expect(frozenDl.status).toBe(409);
      expect(frozenDl.code).toBe('SOURCE_UNREADABLE_FROZEN');
    }

    // Issuing new release while frozen MUST also fail
    const frozenRel = releaseStore.issueDigestBoundRelease({
      actor: singleOwner,
      tenantId: singleOwner.tenantId,
      projectId: 'proj_synth_pilot_b',
      opportunityId: 'opp_beta_002',
      fields: {
        serviceName: '商机 B 服务',
        requiredInputs: ['脱敏规格'],
        deliverableScope: '内部单页',
      },
      checklist: {
        serviceNameApproved: true,
        requiredInputsApproved: true,
        deliverableScopeApproved: true,
        expiresAtReviewed: true,
      },
      reviewerActorId: singleOwner.actorId,
      smeSinglePersonModeEnabled: true,
      requestSinglePersonSelfReview: true,
      singlePersonModeOptInAt: '2026-12-28T02:55:00.000Z',
      stage1Confirmation: {
        confirmationId: 'conf_frz_1',
        actorId: singleOwner.actorId,
        stage: 1,
        actionSummary: '核认',
        confirmedAt: '2026-12-28T03:01:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_frz_2',
        actorId: singleOwner.actorId,
        stage: 2,
        actionSummary: '复核',
        confirmedAt: '2026-12-28T03:02:00.000Z',
      },
      now: '2026-12-28T03:02:00.000Z',
    });
    expect(frozenRel.ok).toBe(false);
    if (!frozenRel.ok) {
      expect(frozenRel.code).toBe('SOURCE_UNREADABLE_FROZEN');
    }

    // Recover source with updated evidence A3 -> old release & artifact invalidated, requires full re-sign
    const recovery = releaseStore.recoverSourceAndReverify({
      actor: singleOwner,
      opportunityId: 'opp_beta_002',
      updatedEvidence: {
        sourceTitle: '商机 B 恢复后更新依据 B2',
        excerpt: '样机状态更新，仍无客户收货签收。',
      },
      now: '2026-12-28T03:10:00.000Z',
    });
    expect(recovery).not.toBeNull();
    expect(recovery!.evidenceChanged).toBe(true);
    expect(recovery!.requiresFullResignChain).toBe(true);

    // Old artifact remains permanently blocked (410) even after source recovered!
    const oldAfterRecovery = vault.authorizeAndFetchArtifact({
      actor: singleOwner,
      artifactId: 'art_beta_active_001',
      action: 'download',
      requestId: 'req_old_after_rec_001',
      now: '2026-12-28T03:11:00.000Z',
    });
    expect(oldAfterRecovery.ok).toBe(false);
    if (!oldAfterRecovery.ok) {
      expect(oldAfterRecovery.status).toBe(410);
    }

    // Re-sign fresh release -> render 04 -> approve -> download succeeds on new version only
    const fieldsV2 = {
      serviceName: '商机 B 恢复后重签服务',
      requiredInputs: ['商机 B 脱敏规格 V2'],
      deliverableScope: '商机 B 内部审阅单页 V2',
    };
    const relV2 = releaseStore.issueDigestBoundRelease({
      actor: singleOwner,
      tenantId: singleOwner.tenantId,
      projectId: 'proj_synth_pilot_b',
      opportunityId: 'opp_beta_002',
      fields: fieldsV2,
      checklist: {
        serviceNameApproved: true,
        requiredInputsApproved: true,
        deliverableScopeApproved: true,
        expiresAtReviewed: true,
      },
      reviewerActorId: singleOwner.actorId,
      smeSinglePersonModeEnabled: true,
      requestSinglePersonSelfReview: true,
      singlePersonModeOptInAt: '2026-12-28T03:05:00.000Z',
      stage1Confirmation: {
        confirmationId: 'conf_rec_1',
        actorId: singleOwner.actorId,
        stage: 1,
        actionSummary: '重签第一阶段',
        confirmedAt: '2026-12-28T03:12:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_rec_2',
        actorId: singleOwner.actorId,
        stage: 2,
        actionSummary: '重签第二阶段',
        confirmedAt: '2026-12-28T03:13:00.000Z',
      },
      now: '2026-12-28T03:13:00.000Z',
    });
    expect(relV2.ok).toBe(true);
    if (!relV2.ok) return;

    const draftV2 = deliverables.generateBrandOnePager04({
      actor: singleOwner,
      draftId: 'drf_beta_recovered_v1',
      tenantId: singleOwner.tenantId,
      projectId: 'proj_synth_pilot_b',
      opportunityId: 'opp_beta_002',
      releaseId: relV2.release.record.releaseId,
      threeFieldValueDigest: computeThreeFieldValueDigest(fieldsV2),
      approvedFields: fieldsV2,
      evidenceVersion: recovery!.reverifiedEvidenceVersion,
      policyEpoch: recovery!.reverifiedPolicyEpoch,
      rawOpportunitySourceAttached: false,
      rawEvidenceExcerptsAttached: false,
      stage04ReadOnlyBoundary: true,
      requestedByActorId: singleOwner.actorId,
      requestedAt: '2026-12-28T03:14:00.000Z',
    });
    expect(draftV2.ok).toBe(true);
    if (!draftV2.ok) return;

    const approvedV2 = deliverables.acceptDeliverableVersion({
      actor: singleOwner,
      draftId: draftV2.draft.record.draftId,
      ifMatchVersion: 1,
      expectedControlEpoch: 1,
      expectedRenderedSha256: draftV2.draft.record.renderedSha256,
      smeSinglePersonModeEnabled: true,
      requestSinglePersonSelfReview: true,
      singlePersonModeOptInAt: '2026-12-28T03:05:00.000Z',
      stage1Confirmation: {
        confirmationId: 'conf_rec_app_1',
        actorId: singleOwner.actorId,
        stage: 1,
        actionSummary: '核准复核1',
        confirmedAt: '2026-12-28T03:15:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_rec_app_2',
        actorId: singleOwner.actorId,
        stage: 2,
        actionSummary: '核准复核2',
        confirmedAt: '2026-12-28T03:16:00.000Z',
      },
      approvedAt: '2026-12-28T03:16:00.000Z',
    });
    expect(approvedV2.ok).toBe(true);

    const dlNew = vault.authorizeAndFetchArtifact({
      actor: singleOwner,
      artifactId: draftV2.draft.record.artifactId!,
      action: 'download',
      requestId: 'req_new_after_rec_001',
      now: '2026-12-28T03:17:00.000Z',
    });
    expect(dlNew.ok).toBe(true);
  });

  it('US-018, US-026, US-027, US-029, US-030, US-109: preserves expired citation markers, quote conflicts, buyer role vs unknown budget approval, and zero device capability fabrication', () => {
    const { releaseStore, approverA } = setupIsolatedStores();
    const oppA = releaseStore.opportunities.get('opp_alpha_001')!;
    const oppB = releaseStore.opportunities.get('opp_beta_002')!;

    // US-018: expired citation is explicitly marked expired=true (must be re-verified, not treated as active proof)
    const expiredCite = oppA.evidence.find(
      (e) => e.evidenceId === 'ev_alpha_expired_schedule',
    );
    expect(expiredCite?.expired).toBe(true);

    // US-026 & US-027 & US-109: source ledger stays read-only, quote conflicts preserved, buyer initially unverified
    expect(oppA.sourceReadOnly).toBe(true);
    expect(oppA.conflicts.length).toBeGreaterThanOrEqual(1);
    expect(oppA.buyerVerified).toBe(false);
    expect(oppA.budgetApprovalStatus).toBe('unknown');

    // US-029 & US-109: supplementing A2 confirms approver role while keeping budgetApprovalStatus='unknown'
    releaseStore.supplementOpportunityEvidence({
      actor: approverA,
      opportunityId: 'opp_alpha_001',
      sourceTitle: '合成角色证明 A2',
      excerpt: '仅证明业务负责人是审批角色，预算尚未批准。',
      verifiesBuyerRole: true,
      buyerApproverRoleLabel: '业务负责人',
      now: '2026-12-28T04:00:00.000Z',
    });
    const oppAAfter = releaseStore.opportunities.get('opp_alpha_001')!;
    expect(oppAAfter.buyerVerified).toBe(true);
    expect(oppAAfter.buyerApproverRoleLabel).toBe('业务负责人');
    expect(oppAAfter.budgetApprovalStatus).toBe('unknown');
    expect(oppAAfter.conflicts.length).toBeGreaterThanOrEqual(1);

    // US-030: Opp B device evidence confirms internal test device only; concurrency benchmark stays missing
    expect(oppB.missingEvidence.some((m) => m.itemKey === 'beta_concurrency_benchmark')).toBe(true);
    expect(oppB.evidence[0]?.excerpt).toContain('客户尚未收货');
  });
});
