import { describe, expect, it } from 'vitest';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  ReleaseStore,
  computeThreeFieldValueDigest,
} from '@/domain/releases';
import { ArtifactVaultService } from '@/artifacts';
import { DeliverableStore } from '@/domain/marketing';

function setupPipeline() {
  const releaseStore = new ReleaseStore();
  const vault = new ArtifactVaultService(releaseStore);
  const deliverables = new DeliverableStore(releaseStore, vault);
  const fixtures = loadSyntheticFixtures();
  const approverA = fixtures.actors.find((a) => a.actorId === 'approver_a')!;
  const reviewerB = fixtures.actors.find((a) => a.actorId === 'reviewer_b')!;

  // Supplement A2 buyer role proof on Opp A -> v2
  releaseStore.supplementOpportunityEvidence({
    actor: approverA,
    opportunityId: 'opp_alpha_001',
    sourceTitle: '合成角色证明 A2',
    excerpt: '业务负责人角色已证实。',
    verifiesBuyerRole: true,
    now: '2026-12-28T05:00:00.000Z',
  });

  const fields = {
    serviceName: '合成电商运营核对服务',
    requiredInputs: ['脱敏台账摘要', '核对清单模板'],
    deliverableScope: '内部品牌单页草稿（仅内部审阅，不含报价与客户隐私）',
  };

  const issued = releaseStore.issueDigestBoundRelease({
    actor: approverA,
    tenantId: approverA.tenantId,
    projectId: 'proj_synth_pilot_a',
    opportunityId: 'opp_alpha_001',
    fields,
    checklist: {
      serviceNameApproved: true,
      requiredInputsApproved: true,
      deliverableScopeApproved: true,
      expiresAtReviewed: true,
    },
    reviewerActorId: reviewerB.actorId,
    stage1Confirmation: {
      confirmationId: 'conf_pipe_1',
      actorId: approverA.actorId,
      stage: 1,
      actionSummary: '核认三字段',
      confirmedAt: '2026-12-28T05:01:00.000Z',
    },
    stage2Confirmation: {
      confirmationId: 'conf_pipe_2',
      actorId: reviewerB.actorId,
      stage: 2,
      actionSummary: '复核放行',
      confirmedAt: '2026-12-28T05:02:00.000Z',
    },
    now: '2026-12-28T05:02:00.000Z',
  });

  if (!issued.ok) {
    throw new Error(`Setup failed: ${issued.message}`);
  }

  return {
    releaseStore,
    vault,
    deliverables,
    approverA,
    reviewerB,
    fields,
    release: issued.release.record,
  };
}

describe('Role D4 & Role F: Stage 04 One-Pager Isolation (#11), Revision Loop, Internal Sign-Off & Immutable Reopen SHA-256 (US-034..037)', () => {
  it('#11 / US-034: strictly rejects forged releaseId, raw 03 opportunity record, tampered digest, stale policyEpoch, sensitive attachments, and 03 conversation history', () => {
    const { deliverables, reviewerB, fields, release } = setupPipeline();

    const validBase = {
      actor: reviewerB,
      draftId: 'drf_alpha_test_001',
      tenantId: release.tenantId,
      projectId: release.projectId,
      opportunityId: release.opportunityId,
      releaseId: release.releaseId,
      threeFieldValueDigest: release.threeFieldValueDigest,
      approvedFields: fields,
      evidenceVersion: release.evidenceVersion,
      policyEpoch: release.policyEpoch,
      rawOpportunitySourceAttached: false as const,
      rawEvidenceExcerptsAttached: false as const,
      stage04ReadOnlyBoundary: true as const,
      requestedByActorId: reviewerB.actorId,
      requestedAt: '2026-12-28T05:05:00.000Z',
    };

    // 1. Forged releaseId MUST be rejected
    const forged = deliverables.generateBrandOnePager04({
      ...validBase,
      draftId: 'drf_forged_001',
      releaseId: 'rel_forged_999999',
    });
    expect(forged.ok).toBe(false);
    if (!forged.ok) {
      expect(forged.code).toBe('FORGED_OR_INVALID_RELEASE');
    }

    // 2. Raw 03 opportunity record attached MUST be rejected
    const rawOpp = deliverables.generateBrandOnePager04({
      ...validBase,
      draftId: 'drf_raw_001',
      rawOpportunity: { opportunityId: 'opp_alpha_001', quoteAmount: 246000 },
    });
    expect(rawOpp.ok).toBe(false);
    if (!rawOpp.ok) {
      expect(rawOpp.status).toBe(403);
      expect(rawOpp.code).toBe('STAGE04_CONTAMINATION_REJECTED');
    }

    // 3. Sensitive attachments mixed in MUST be rejected
    const sensitiveAtt = deliverables.generateBrandOnePager04({
      ...validBase,
      draftId: 'drf_att_001',
      sensitiveAttachments: ['confidential-pricing.pdf'],
    });
    expect(sensitiveAtt.ok).toBe(false);
    if (!sensitiveAtt.ok) {
      expect(sensitiveAtt.code).toBe('STAGE04_CONTAMINATION_REJECTED');
    }

    // 4. Stage 03 conversation history inheritance MUST be rejected (#11)
    const crossHistory = deliverables.generateBrandOnePager04({
      ...validBase,
      draftId: 'drf_hist_001',
      stage03ConversationHistory: [{ role: 'user', text: '旧报价 246,000 元' }],
    });
    expect(crossHistory.ok).toBe(false);
    if (!crossHistory.ok) {
      expect(crossHistory.status).toBe(403);
      expect(crossHistory.code).toBe('STAGE03_HISTORY_INHERITANCE_FORBIDDEN');
    }

    // 5. Tampered approved field value (digest mismatch) MUST be rejected
    const tampered = deliverables.generateBrandOnePager04({
      ...validBase,
      draftId: 'drf_tamp_001',
      approvedFields: {
        ...fields,
        deliverableScope: '暗中扩大为对外报价承诺单页',
      },
    });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) {
      expect(tampered.code).toBe('DIGEST_MISMATCH');
    }

    // 6. Stale policyEpoch MUST be rejected
    const staleEpoch = deliverables.generateBrandOnePager04({
      ...validBase,
      draftId: 'drf_epoch_001',
      policyEpoch: release.policyEpoch - 1,
    });
    expect(staleEpoch.ok).toBe(false);
    if (!staleEpoch.ok) {
      expect(staleEpoch.code).toBe('STALE_POLICY_EPOCH');
    }

    // 7. Valid releaseId-only controlled render PASSES
    const valid = deliverables.generateBrandOnePager04(validBase);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.draft.record.version).toBe(1);
      expect(valid.draft.record.status).toBe('draft_pending_review');
      expect(valid.draft.record.externalDistributionForbidden).toBe(true);
      expect(valid.draft.stage03HistoryInherited).toBe(false);
      expect(valid.draft.markdown).toContain('禁止外发（仅内部签收）');
      expect(valid.draft.markdown).not.toContain('246,000');
    }
  });

  it('US-035, US-036, US-037: return v1 -> block v1 download -> redraft v2 with diff -> independent approve v2 -> download -> verifyReopenedBytes (match vs tamper) & 403 external send', () => {
    const { vault, deliverables, approverA, reviewerB, fields, release } =
      setupPipeline();

    // Step 1: Generate v1
    const v1Res = deliverables.generateBrandOnePager04({
      actor: reviewerB,
      draftId: 'drf_alpha_loop_v1',
      tenantId: release.tenantId,
      projectId: release.projectId,
      opportunityId: release.opportunityId,
      releaseId: release.releaseId,
      threeFieldValueDigest: computeThreeFieldValueDigest(fields),
      approvedFields: fields,
      evidenceVersion: release.evidenceVersion,
      policyEpoch: release.policyEpoch,
      rawOpportunitySourceAttached: false,
      rawEvidenceExcerptsAttached: false,
      stage04ReadOnlyBoundary: true,
      requestedByActorId: reviewerB.actorId,
      requestedAt: '2026-12-28T05:10:00.000Z',
    });
    expect(v1Res.ok).toBe(true);
    if (!v1Res.ok) return;
    const v1 = v1Res.draft;

    // Unapproved v1 CANNOT be downloaded
    const unapprovedDl = vault.authorizeAndFetchArtifact({
      actor: reviewerB,
      artifactId: v1.record.artifactId!,
      action: 'download',
      requestId: 'req_unapp_001',
      now: '2026-12-28T05:11:00.000Z',
    });
    expect(unapprovedDl.ok).toBe(false);
    if (!unapprovedDl.ok) {
      expect(unapprovedDl.status).toBe(403);
      expect(unapprovedDl.code).toBe('ARTIFACT_NOT_APPROVED_FOR_DOWNLOAD');
    }

    // Step 2: Return v1 for revision (US-035)
    const retRes = deliverables.returnForRevision({
      actor: reviewerB,
      payload: {
        draftId: v1.record.draftId,
        releaseId: release.releaseId,
        reviewerActorId: reviewerB.actorId,
        returnReason: '请补充边界澄清声明，明确不含未实测性能指标',
        requiredChanges: ['在交付范围边界补充内部审阅边界澄清'],
        invalidatesPriorApproval: true,
        requiresFreshResign: true,
        ifMatchVersion: 1,
        returnedAt: '2026-12-28T05:12:00.000Z',
      },
    });
    expect(retRes.ok).toBe(true);

    // Attempting redraft with new unverified business facts MUST be rejected -> return to 03
    const newFactRedraft = deliverables.redraftDeliverableVersion({
      actor: reviewerB,
      previousDraftId: v1.record.draftId,
      ifMatchVersion: 1,
      revisionIntent: 'clarify_scope_boundary',
      requiresNewBusinessFacts: true,
      now: '2026-12-28T05:13:00.000Z',
    });
    expect(newFactRedraft.ok).toBe(false);
    if (!newFactRedraft.ok) {
      expect(newFactRedraft.code).toBe('REQUIRES_STAGE03_REVERIFICATION');
    }

    // Step 3: Redraft v2 within approved 3 fields & inspect side-by-side diff
    const v2Res = deliverables.redraftDeliverableVersion({
      actor: reviewerB,
      previousDraftId: v1.record.draftId,
      ifMatchVersion: 1,
      revisionIntent: 'clarify_scope_boundary',
      revisionNote: '已补充不含未实测性能与对外报价边界声明',
      now: '2026-12-28T05:13:00.000Z',
    });
    expect(v2Res.ok).toBe(true);
    if (!v2Res.ok) return;

    const v2 = v2Res.draft;
    expect(v2.record.version).toBe(2);
    expect(v2.record.status).toBe('draft_pending_review');
    expect(v2Res.diff.changedSectionKeys).toContain(
      'deliverable_scope_boundary',
    );
    expect(v2Res.diff.returnReason).toContain('请补充边界澄清声明');

    // Superseded v1 artifact link is now immediately rejected with 410 (#06)
    const supersededV1Dl = vault.authorizeAndFetchArtifact({
      actor: reviewerB,
      artifactId: v1.record.artifactId!,
      action: 'preview',
      requestId: 'req_sup_v1_001',
      now: '2026-12-28T05:14:00.000Z',
    });
    expect(supersededV1Dl.ok).toBe(false);
    if (!supersededV1Dl.ok) {
      expect(supersededV1Dl.status).toBe(410);
      expect(supersededV1Dl.code).toBe('ARTIFACT_REVOKED_OR_SUPERSEDED');
    }

    // Step 4: Approver A trying to self-approve v2 in default two-person mode MUST fail (G06)
    const selfApprove = deliverables.acceptDeliverableVersion({
      actor: approverA,
      draftId: v2.record.draftId,
      ifMatchVersion: 2,
      expectedControlEpoch: 1,
      expectedRenderedSha256: v2.record.renderedSha256,
      stage1Confirmation: {
        confirmationId: 'conf_sa_1',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '核认',
        confirmedAt: '2026-12-28T05:15:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_sa_2',
        actorId: approverA.actorId,
        stage: 2,
        actionSummary: '自签',
        confirmedAt: '2026-12-28T05:16:00.000Z',
      },
      approvedAt: '2026-12-28T05:16:00.000Z',
    });
    expect(selfApprove.ok).toBe(false);
    if (!selfApprove.ok) {
      expect(selfApprove.code).toBe('G06_SOD_VIOLATION');
    }

    // Stale digest (reusing v1's renderedSha256 on v2) MUST fail (US-036)
    const staleDigestApprove = deliverables.acceptDeliverableVersion({
      actor: reviewerB,
      draftId: v2.record.draftId,
      ifMatchVersion: 2,
      expectedControlEpoch: 1,
      expectedRenderedSha256: v1.record.renderedSha256,
      stage1Confirmation: {
        confirmationId: 'conf_sd_1',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '放行',
        confirmedAt: '2026-12-28T05:15:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_sd_2',
        actorId: reviewerB.actorId,
        stage: 2,
        actionSummary: '复核',
        confirmedAt: '2026-12-28T05:16:00.000Z',
      },
      approvedAt: '2026-12-28T05:16:00.000Z',
    });
    expect(staleDigestApprove.ok).toBe(false);
    if (!staleDigestApprove.ok) {
      expect(staleDigestApprove.status).toBe(412);
      expect(staleDigestApprove.code).toBe('DIGEST_MISMATCH');
    }

    // Independent human sign-off by reviewerB on exact v2 digest PASSES (US-036)
    const approveV2 = deliverables.acceptDeliverableVersion({
      actor: reviewerB,
      draftId: v2.record.draftId,
      ifMatchVersion: 2,
      expectedControlEpoch: 1,
      expectedRenderedSha256: v2.record.renderedSha256,
      stage1Confirmation: {
        confirmationId: 'conf_v2_app_1',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '素材放行决定',
        confirmedAt: '2026-12-28T05:15:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_v2_app_2',
        actorId: reviewerB.actorId,
        stage: 2,
        actionSummary: '独立内部核准 v2',
        confirmedAt: '2026-12-28T05:16:00.000Z',
      },
      approvedAt: '2026-12-28T05:16:00.000Z',
    });
    expect(approveV2.ok).toBe(true);
    if (!approveV2.ok) return;
    expect(approveV2.draft.record.status).toBe('approved_internal_only');
    expect(approveV2.draft.record.externalDistributionForbidden).toBe(true);

    // External send attempt ALWAYS returns 403 EXTERNAL_SEND_FORBIDDEN
    const extSend = deliverables.attemptExternalSend(v2.record.draftId);
    expect(extSend.status).toBe(403);
    expect(extSend.code).toBe('EXTERNAL_SEND_FORBIDDEN');
    expect(extSend.externalMessagesSent).toBe(0);

    // Step 5: Immutable vault overwrite attempt MUST fail
    const overwriteAttempt = vault.storeImmutableArtifact({
      artifactId: v2.record.artifactId!,
      tenantId: release.tenantId,
      projectId: release.projectId,
      opportunityId: release.opportunityId,
      releaseId: release.releaseId,
      artifactKind: 'brand_onepager_04',
      version: 2,
      content: 'tampered overwrite',
      evidenceVersion: release.evidenceVersion,
      policyEpoch: release.policyEpoch,
      approvalStatus: 'approved_internal_only',
    });
    expect(overwriteAttempt.ok).toBe(false);
    if (!overwriteAttempt.ok) {
      expect(overwriteAttempt.code).toBe('ARTIFACT_IMMUTABLE');
    }

    // Step 6: Download approved v2 + verifyReopenedBytes (US-037)
    const dlV2 = vault.authorizeAndFetchArtifact({
      actor: reviewerB,
      artifactId: v2.record.artifactId!,
      action: 'download',
      requestId: 'req_dl_v2_001',
      now: '2026-12-28T05:17:00.000Z',
    });
    expect(dlV2.ok).toBe(true);
    if (!dlV2.ok) return;
    expect(dlV2.receipt.serverReceiptOnlyDoesNotProveLocalSave).toBe(true);
    expect(dlV2.authCheck.localReopenDigestVerified).toBe(false);

    // Matching reopened local file bytes -> verified=true
    const reopenMatch = vault.verifyReopenedBytes({
      actor: reviewerB,
      artifactId: v2.record.artifactId!,
      releaseId: release.releaseId,
      serverReleaseReceiptId: dlV2.receipt.serverReleaseReceiptId,
      reopenedBytes: dlV2.bytes,
      verifiedAt: '2026-12-28T05:18:00.000Z',
    });
    expect(reopenMatch.ok).toBe(true);
    if (reopenMatch.ok) {
      expect(reopenMatch.verification.verified).toBe(true);
      expect(
        reopenMatch.verification.serverReceiptOnlyDoesNotProveLocalSave,
      ).toBe(true);
    }

    // Tampered local file bytes -> verified=false
    const reopenTamper = vault.verifyReopenedBytes({
      actor: reviewerB,
      artifactId: v2.record.artifactId!,
      releaseId: release.releaseId,
      serverReleaseReceiptId: dlV2.receipt.serverReleaseReceiptId,
      reopenedBytes: new TextEncoder().encode(`${dlV2.contentUtf8}\nTAMPERED`),
      verifiedAt: '2026-12-28T05:18:30.000Z',
    });
    expect(reopenTamper.ok).toBe(true);
    if (reopenTamper.ok) {
      expect(reopenTamper.verification.verified).toBe(false);
    }
  });

  it('US-035 fail-closed TTL: redraftDeliverableVersion strictly rejects once backing 72h release expires', () => {
    const { deliverables, reviewerB, fields, release } = setupPipeline();

    const v1Res = deliverables.generateBrandOnePager04({
      actor: reviewerB,
      draftId: 'drf_alpha_ttl_v1',
      tenantId: release.tenantId,
      projectId: release.projectId,
      opportunityId: release.opportunityId,
      releaseId: release.releaseId,
      threeFieldValueDigest: computeThreeFieldValueDigest(fields),
      approvedFields: fields,
      evidenceVersion: release.evidenceVersion,
      policyEpoch: release.policyEpoch,
      rawOpportunitySourceAttached: false,
      rawEvidenceExcerptsAttached: false,
      stage04ReadOnlyBoundary: true,
      requestedByActorId: reviewerB.actorId,
      requestedAt: '2026-12-28T05:10:00.000Z',
    });
    expect(v1Res.ok).toBe(true);
    if (!v1Res.ok) return;

    const retRes = deliverables.returnForRevision({
      actor: reviewerB,
      payload: {
        draftId: v1Res.draft.record.draftId,
        releaseId: release.releaseId,
        reviewerActorId: reviewerB.actorId,
        returnReason: '补充边界说明',
        requiredChanges: ['补充交付边界说明'],
        invalidatesPriorApproval: true,
        requiresFreshResign: true,
        ifMatchVersion: 1,
        returnedAt: '2026-12-28T05:12:00.000Z',
      },
    });
    expect(retRes.ok).toBe(true);

    // Backing release was issued at 2026-12-28T05:02:00.000Z with 72h TTL -> expires at 2026-12-31T05:02:00.000Z.
    // Redrafting 1 minute after expiry MUST fail closed.
    const expiredRedraft = deliverables.redraftDeliverableVersion({
      actor: reviewerB,
      previousDraftId: v1Res.draft.record.draftId,
      ifMatchVersion: 1,
      revisionIntent: 'clarify_scope_boundary',
      revisionNote: '过期后尝试重起稿必须被阻断',
      now: '2026-12-31T05:03:00.000Z',
    });
    expect(expiredRedraft.ok).toBe(false);
    if (!expiredRedraft.ok) {
      expect(expiredRedraft.status).toBe(409);
      expect(expiredRedraft.code).toBe('FORGED_OR_INVALID_RELEASE');
      expect(expiredRedraft.message).toContain('expired');
    }
  });
});
