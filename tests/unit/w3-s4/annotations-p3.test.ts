import { beforeEach, describe, expect, it } from 'vitest';
import {
  DeliverableAnnotationSchema,
  DeliverableSuiteRetrievalSchema,
} from '@contracts/extended-w3';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  AnnotationsP3Service,
  computeTextSha256,
  resetAnnotationsP3Service,
  type SuiteBundleMember,
} from '@/artifacts/annotations-p3';
import { resetArtifactVault } from '@/artifacts/vault-service';
import { resetReleaseStore } from '@/domain/releases';

describe('Wave 3 Slot 4 — P3: File/Screenshot Review & Anchor Annotations (US-074, 082, 125, 127)', () => {
  const fixtures = loadSyntheticFixtures();
  const approverA = fixtures.actors.find((a) => a.actorId === 'approver_a')!;
  const reviewerB = fixtures.actors.find((a) => a.actorId === 'reviewer_b')!;
  const unauthorizedC = fixtures.actors.find(
    (a) => a.actorId === 'unauthorized_c',
  )!;

  let service: AnnotationsP3Service;

  beforeEach(() => {
    const releaseStore = resetReleaseStore();
    const vault = resetArtifactVault(releaseStore);
    service = resetAnnotationsP3Service(vault);
  });

  it('US-074 & US-082: logs strictly read-only screenshot questions and file revision reviews, rejecting any direct file mutation', () => {
    // Direct mutation attempt MUST fail closed with 403 READ_ONLY_REVIEW_ORIGINAL_TOOL_ONLY
    const blockedMutation = service.createReadOnlyMediaReview({
      actor: reviewerB,
      deliverableId: 'deliv_opp_alpha_001',
      usId: 'US-074',
      mediaKind: 'screenshot_region',
      anchorSelector: 'bbox:24,48,360,120',
      questionOrFinding: '标题右侧数字与最新口径不符',
      handbackInstructionForOriginalTool: '请在原设计稿中更新右侧数字后重新导出截图',
      attemptDirectMutation: true,
    });
    expect(blockedMutation.ok).toBe(false);
    if (!blockedMutation.ok) {
      expect(blockedMutation.status).toBe(403);
      expect(blockedMutation.code).toBe('READ_ONLY_REVIEW_ORIGINAL_TOOL_ONLY');
    }

    // Valid US-074 screenshot question (read-only, original tool executes mutation)
    const screenshotQ = service.createReadOnlyMediaReview({
      actor: reviewerB,
      deliverableId: 'deliv_opp_alpha_001',
      usId: 'US-074',
      mediaKind: 'screenshot_region',
      anchorSelector: 'bbox:24,48,360,120',
      questionOrFinding: '右上角指标缺少脱敏说明，请确认口径',
      handbackInstructionForOriginalTool: '在原工具更新右上角指标注释并导出 v2 截图',
    });
    expect(screenshotQ.ok).toBe(true);
    if (screenshotQ.ok) {
      expect(screenshotQ.data.usId).toBe('US-074');
      expect(screenshotQ.data.reviewReadOnly).toBe(true);
      expect(screenshotQ.data.directFileMutationForbidden).toBe(true);
      expect(screenshotQ.data.originalToolExecutesMutation).toBe(true);
      expect(screenshotQ.data.revisionVerifiedStatus).toBe('question_logged');
    }

    // Valid US-082 file revision review comparing previous SHA-256 against current immutable version
    const fileRev = service.createReadOnlyMediaReview({
      actor: approverA,
      deliverableId: 'deliv_opp_alpha_001',
      usId: 'US-082',
      mediaKind: 'document_text',
      anchorSelector: 'offset:0..24',
      questionOrFinding: '已复核原工具修改后的文件结果，措辞符合内部审阅要求',
      handbackInstructionForOriginalTool: '如后续再改，请仍在原文档工具生成新版本',
      previousArtifactSha256: 'a'.repeat(64),
    });
    expect(fileRev.ok).toBe(true);
    if (fileRev.ok) {
      expect(fileRev.data.usId).toBe('US-082');
      expect(fileRev.data.reviewReadOnly).toBe(true);
      expect(fileRev.data.revisionVerifiedStatus).toBe(
        'revision_observed_read_only',
      );
      expect(fileRev.data.previousArtifactSha256).toBe('a'.repeat(64));
    }
  });

  it('US-125: anchors comments to immutable offset/hash, triggers ANCHOR_LOST_RESELECT_REQUIRED on revision, blocks approval until re-selected & versioned re-signed', () => {
    const deliverables = service.listAuthorizedDeliverables(reviewerB);
    const alphaDeliv = deliverables.find(
      (d) => d.deliverableId === 'deliv_opp_alpha_001',
    )!;
    expect(alphaDeliv).toBeDefined();

    // Create new offset-bound annotation on v1
    const startOffset = alphaDeliv.contentUtf8.indexOf('所需输入：');
    const endOffset = alphaDeliv.contentUtf8.indexOf('\n', startOffset);
    const created = service.createAnnotation({
      actor: reviewerB,
      deliverableId: alphaDeliv.deliverableId,
      mediaKind: 'document_text',
      anchorSelector: `offset:${startOffset}..${endOffset}`,
      contentOffset: { startOffset, endOffset },
      commentText: '所需输入清单需明确写出脱敏客户样本编号。',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const annId = created.data.record.annotationId;
    expect(DeliverableAnnotationSchema.safeParse(created.data.record).success).toBe(
      true,
    );
    expect(created.data.record.anchorStatus).toBe('attached');
    expect(created.data.record.versionedResignRequired).toBe(false);
    expect(created.data.contentAnchor?.excerptSha256).toMatch(/^[a-f0-9]{64}$/);

    // Deliverable revises in original tool to v2 -> anchored region changes!
    const v2Content = [
      '# 全新修订版内部审阅单页 (v2)',
      '新版范围说明：仅限内部复核，禁止对外报价与发送。',
      '全新输入规范：脱敏样本 S-2026-01 与核验回执。',
      '合规水印：v2 已由原工具修订完成。',
    ].join('\n');

    const revised = service.reviseDeliverableVersion({
      actor: approverA,
      deliverableId: alphaDeliv.deliverableId,
      newVersion: 2,
      newContentUtf8: v2Content,
      originalToolRevisionRef: 'orig_tool_rev_v2',
    });
    expect(revised.ok).toBe(true);
    if (!revised.ok) return;

    expect(revised.data.approvalBlockedByLostAnchors).toBe(true);
    expect(revised.data.errorCodeIfBlocked).toBe('ANCHOR_LOST_RESELECT_REQUIRED');
    expect(revised.data.lostAnchorAnnotationIds).toContain(annId);

    // Approval gate MUST block with ANCHOR_LOST_RESELECT_REQUIRED!
    const blockedGate = service.checkDeliverableApprovalGate(
      approverA,
      alphaDeliv.deliverableId,
    );
    expect(blockedGate.ok).toBe(false);
    if (!blockedGate.ok) {
      expect(blockedGate.status).toBe(409);
      expect(blockedGate.code).toBe('ANCHOR_LOST_RESELECT_REQUIRED');
    }

    // Attempt reselect WITHOUT resignConfirmed=true -> MUST reject (422)
    const missingResign = service.reselectAndResignAnnotation({
      actor: reviewerB,
      annotationId: annId,
      newAnchorSelector: 'offset:0..20',
      contentOffset: { startOffset: 0, endOffset: 20 },
      expectedDeliverableVersion: 2,
      resignConfirmed: false,
    });
    expect(missingResign.ok).toBe(false);
    if (!missingResign.ok) {
      expect(missingResign.code).toBe('RESIGN_CONFIRMATION_REQUIRED');
    }

    // Attempt reselect with stale deliverable version (v1 instead of v2) -> MUST reject (412)
    const staleVersion = service.reselectAndResignAnnotation({
      actor: reviewerB,
      annotationId: annId,
      newAnchorSelector: 'offset:0..20',
      contentOffset: { startOffset: 0, endOffset: 20 },
      expectedDeliverableVersion: 1,
      resignConfirmed: true,
    });
    expect(staleVersion.ok).toBe(false);
    if (!staleVersion.ok) {
      expect(staleVersion.status).toBe(412);
      expect(staleVersion.code).toBe('VERSION_MISMATCH');
    }

    // Re-select & versioned re-sign ALL lost annotations against v2
    for (const lostId of revised.data.lostAnchorAnnotationIds) {
      const resigned = service.reselectAndResignAnnotation({
        actor: reviewerB,
        annotationId: lostId,
        newAnchorSelector: 'offset:0..20',
        contentOffset: { startOffset: 0, endOffset: 20 },
        updatedCommentText: '已在 v2 重新框选并确认修改符合要求',
        expectedDeliverableVersion: 2,
        resignConfirmed: true,
      });
      expect(resigned.ok).toBe(true);
      if (resigned.ok) {
        expect(resigned.data.record.anchorStatus).toBe('reattached');
        expect(resigned.data.record.versionedResignRequired).toBe(false);
        expect(resigned.data.record.artifactVersion).toBe(2);
        expect(resigned.data.resignDigestSha256).toMatch(/^[a-f0-9]{64}$/);
      }
    }

    // Approval gate now passes!
    const openGate = service.checkDeliverableApprovalGate(
      approverA,
      alphaDeliv.deliverableId,
    );
    expect(openGate.ok).toBe(true);
    if (openGate.ok) {
      expect(openGate.data.approvalReady).toBe(true);
      expect(openGate.data.lostAnchorCount).toBe(0);
    }
  });

  it('US-127: retrieves bundled deliverable suite ONLY when all artifacts share exact same approved version (bundleVersionConsistent: true)', () => {
    const consistentBundle: SuiteBundleMember[] = [
      {
        artifactId: 'art_suite_onepager_v2',
        artifactKind: 'brand_onepager_04',
        version: 2,
        evidenceVersion: 3,
        policyEpoch: 2,
        sha256Digest: computeTextSha256('onepager-v2'),
        byteLength: 1024,
        approvalStatus: 'approved_internal_only',
      },
      {
        artifactId: 'art_suite_audit_v2',
        artifactKind: 'audit_pack',
        version: 2,
        evidenceVersion: 3,
        policyEpoch: 2,
        sha256Digest: computeTextSha256('audit-v2'),
        byteLength: 512,
        approvalStatus: 'approved_internal_only',
      },
    ];

    const okSuite = service.verifyAndRetrieveDeliverableSuite({
      actor: approverA,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      releaseId: 'rel_alpha_001',
      artifacts: consistentBundle,
    });
    expect(okSuite.ok).toBe(true);
    if (okSuite.ok) {
      expect(okSuite.data.bundleVersionConsistent).toBe(true);
      expect(okSuite.data.approvedVersion).toBe(2);
      expect(
        DeliverableSuiteRetrievalSchema.safeParse(okSuite.data.suite).success,
      ).toBe(true);
    }

    // Mixed version bundle (v2 + v1) MUST FAIL CLOSED with 409 BUNDLE_VERSION_INCONSISTENT!
    const mixedBundle: SuiteBundleMember[] = [
      consistentBundle[0]!,
      {
        ...consistentBundle[1]!,
        artifactId: 'art_suite_stale_v1',
        version: 1,
      },
    ];
    const rejectedMixed = service.verifyAndRetrieveDeliverableSuite({
      actor: approverA,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      releaseId: 'rel_alpha_001',
      artifacts: mixedBundle,
    });
    expect(rejectedMixed.ok).toBe(false);
    if (!rejectedMixed.ok) {
      expect(rejectedMixed.status).toBe(409);
      expect(rejectedMixed.code).toBe('BUNDLE_VERSION_INCONSISTENT');
    }

    // Unapproved artifact in bundle MUST fail closed!
    const unapprovedBundle: SuiteBundleMember[] = [
      consistentBundle[0]!,
      {
        ...consistentBundle[1]!,
        approvalStatus: 'draft_pending_review',
      },
    ];
    const rejectedDraft = service.verifyAndRetrieveDeliverableSuite({
      actor: approverA,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      releaseId: 'rel_alpha_001',
      artifacts: unapprovedBundle,
    });
    expect(rejectedDraft.ok).toBe(false);
    if (!rejectedDraft.ok) {
      expect(rejectedDraft.status).toBe(409);
      expect(rejectedDraft.code).toBe('BUNDLE_UNAPPROVED_OR_EMPTY');
    }
  });

  it('G05: returns byte-identical Uniform 404 for unauthorized vs nonexistent annotations', () => {
    const unauthLookup = service.getAnnotationConstantWork(
      unauthorizedC,
      'ann_alpha_seed_001',
      'req_g05_probe_same',
    );
    const missingLookup = service.getAnnotationConstantWork(
      unauthorizedC,
      'ann_does_not_exist_999',
      'req_g05_probe_same',
    );
    expect(unauthLookup.ok).toBe(false);
    expect(missingLookup.ok).toBe(false);
    if (!unauthLookup.ok && !missingLookup.ok) {
      expect(unauthLookup.status).toBe(404);
      expect(missingLookup.status).toBe(404);
      if (
        unauthLookup.status === 404 &&
        missingLookup.status === 404
      ) {
        expect(unauthLookup.serializedBody).toBe(missingLookup.serializedBody);
      }
    }
  });
});
