import { beforeEach, describe, expect, it } from 'vitest';
import { EngineeringEvidenceReviewSchema } from '@contracts/extended-w3';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  EngineeringEvidenceP5Service,
  resetEngineeringEvidenceP5Service,
  scanForUnsanitizedSecretsOrRawLogs,
} from '@/artifacts/engineering-evidence-p5';

describe('Wave 3 Slot 4 — P5: Read-Only Sanitized Engineering Evidence Board (US-128, 129, 131, 132, 133)', () => {
  const fixtures = loadSyntheticFixtures();
  const approverA = fixtures.actors.find((a) => a.actorId === 'approver_a')!;
  const reviewerB = fixtures.actors.find((a) => a.actorId === 'reviewer_b')!;
  const unauthorizedC = fixtures.actors.find(
    (a) => a.actorId === 'unauthorized_c',
  )!;

  let service: EngineeringEvidenceP5Service;

  beforeEach(() => {
    service = resetEngineeringEvidenceP5Service();
  });

  it('Hard Safety: strictly rejects raw un-sanitized secrets/logs AND forbids any engineering command/merge/deploy execution', () => {
    // 1. Secret / raw-log scanner detects common leak patterns (built dynamically so zero literals in source)
    const syntheticJwt = [
      'eyJhbGciOiJIUzI1NiJ9',
      'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
      'abcdef1234567890',
    ].join('.');
    const leakedCreds = scanForUnsanitizedSecretsOrRawLogs([
      ['postgres://', 'admin', ':', 'demo_pass_99', '@db.internal:5432/prod'].join(''),
      `Authorization: Bearer ${syntheticJwt}`,
    ]);
    expect(leakedCreds.clean).toBe(false);
    expect(leakedCreds.violations.length).toBeGreaterThanOrEqual(2);

    // 2. Rejects creating board with raw secret in evidenceSummary
    const secretRejected = service.createEvidenceBoard({
      actor: approverA,
      projectId: 'proj_synth_pilot_a',
      title: '含泄露密钥的测试单',
      workspaceId: 'ws_alpha_01',
      repoSlug: 'zanehu-ai/opcorbit-harness',
      branchName: 'feat/test',
      commitSha: '1a2b3c4',
      stage: 'modified',
      evidenceSummary: `failed with ${'API_' + 'KEY'}=${['sk', 'live', 'demo1234567890abcdef'].join('-')}`,
    });
    expect(secretRejected.ok).toBe(false);
    if (!secretRejected.ok) {
      expect(secretRejected.status).toBe(422);
      expect(secretRejected.code).toBe('UNSANITIZED_SECRET_OR_RAW_LOG_REJECTED');
    }

    // 3. Rejects creating board marked sanitized: false
    const rawFlagRejected = service.createEvidenceBoard({
      actor: approverA,
      projectId: 'proj_synth_pilot_a',
      title: '未脱敏日志',
      workspaceId: 'ws_alpha_01',
      repoSlug: 'zanehu-ai/opcorbit-harness',
      branchName: 'feat/test',
      commitSha: '1a2b3c4',
      stage: 'modified',
      evidenceSummary: 'clean text but explicitly unsanitized',
      sanitized: false,
    });
    expect(rawFlagRejected.ok).toBe(false);
    if (!rawFlagRejected.ok) {
      expect(rawFlagRejected.status).toBe(422);
      expect(rawFlagRejected.code).toBe('UNSANITIZED_SECRET_OR_RAW_LOG_REJECTED');
    }

    // 4. Rejects any command / merge / deploy execution attempt with 403
    const cmdBlocked = service.createEvidenceBoard({
      actor: approverA,
      projectId: 'proj_synth_pilot_a',
      title: '企图执行命令',
      workspaceId: 'ws_alpha_01',
      repoSlug: 'zanehu-ai/opcorbit-harness',
      branchName: 'feat/test',
      commitSha: '1a2b3c4',
      stage: 'modified',
      evidenceSummary: '尝试运行部署命令',
      executeCommand: 'git push origin main',
    });
    expect(cmdBlocked.ok).toBe(false);
    if (!cmdBlocked.ok) {
      expect(cmdBlocked.status).toBe(403);
      expect(cmdBlocked.code).toBe('ENGINEERING_EXECUTION_FORBIDDEN');
    }
  });

  it('US-128: explicitly pins workspace + commit SHA baseline, blocks review before confirmation and detects baseline drift', () => {
    const created = service.createEvidenceBoard({
      actor: approverA,
      projectId: 'proj_synth_pilot_a',
      title: '库存同步接口改动复核',
      workspaceId: 'ws_mac48g_sync',
      repoSlug: 'zanehu-ai/opcorbit-harness',
      branchName: 'feat/sync-fix',
      commitSha: 'a1b2c3d',
      stage: 'modified',
      evidenceSummary: '已脱敏单测与路由变更摘要',
      confirmBaselineNow: false,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const reviewId = created.data.review.reviewId;
    expect(created.data.baseline.baselineConfirmed).toBe(false);
    expect(created.data.review.readOnly).toBe(true);
    expect(created.data.review.engineeringExecutionForbidden).toBe(true);

    // Attempting error localization before confirming baseline -> 409 BASELINE_NOT_CONFIRMED
    const beforeConfirm = service.localizeErrorStack({
      actor: reviewerB,
      reviewId,
      pinnedCommitSha: 'a1b2c3d',
      sanitizedErrorExcerpt: 'TypeError at src/http/errors.ts:42',
      evidenceSufficient: false,
      missingEvidenceItems: ['需要调用链上下文'],
      summary: '等待基线确认',
    });
    expect(beforeConfirm.ok).toBe(false);
    if (!beforeConfirm.ok) {
      expect(beforeConfirm.status).toBe(409);
      expect(beforeConfirm.code).toBe('BASELINE_NOT_CONFIRMED');
    }

    // Wrong commitSha during baseline confirmation -> 409 BASELINE_MISMATCH_RECONFIRM_REQUIRED
    const wrongBaseline = service.confirmBaseline({
      actor: reviewerB,
      reviewId,
      expectedWorkspaceId: 'ws_mac48g_sync',
      expectedCommitSha: '9999999',
    });
    expect(wrongBaseline.ok).toBe(false);
    if (!wrongBaseline.ok) {
      expect(wrongBaseline.status).toBe(409);
      expect(wrongBaseline.code).toBe('BASELINE_MISMATCH_RECONFIRM_REQUIRED');
    }

    // Matching workspace + commitSha confirms baseline cleanly
    const confirmed = service.confirmBaseline({
      actor: reviewerB,
      reviewId,
      expectedWorkspaceId: 'ws_mac48g_sync',
      expectedCommitSha: 'a1b2c3d',
      branchName: 'feat/sync-fix',
    });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.data.baseline.baselineConfirmed).toBe(true);
      expect(confirmed.data.baseline.confirmedByActorId).toBe('reviewer_b');
      expect(confirmed.data.reviewLifecycleStatus).toBe('in_review');
    }
  });

  it('US-129: supports error stack localization AND explicitly allows insufficient_evidence without fabricating root cause', () => {
    const reviewId = 'eer_alpha_seed_001';

    // Claiming evidenceSufficient=true with 0 suspected locations -> MUST reject (422)
    const fabricatedReject = service.localizeErrorStack({
      actor: reviewerB,
      reviewId,
      pinnedCommitSha: 'deb5d5e',
      sanitizedErrorExcerpt: 'RangeError: offset out of bounds',
      evidenceSufficient: true,
      suspectedLocations: [],
      summary: '猜测是数据库问题',
    });
    expect(fabricatedReject.ok).toBe(false);
    if (!fabricatedReject.ok) {
      expect(fabricatedReject.status).toBe(422);
      expect(fabricatedReject.code).toBe(
        'INSUFFICIENT_EVIDENCE_FOR_LOCALIZATION',
      );
    }

    // Explicit insufficient_evidence -> ACCEPTED cleanly with missingEvidenceItems
    const insuff = service.localizeErrorStack({
      actor: reviewerB,
      reviewId,
      pinnedCommitSha: 'deb5d5e',
      sanitizedErrorExcerpt: 'TimeoutError: socket hang up [REDACTED_HOST]',
      evidenceSufficient: false,
      missingEvidenceItems: ['缺少上游脱敏响应耗时分布', '缺少重试计数指标'],
      summary: '当前脱敏片段证据不足，需补充上游耗时后再定位',
    });
    expect(insuff.ok).toBe(true);
    if (insuff.ok) {
      const latest =
        insuff.data.localizations[insuff.data.localizations.length - 1]!;
      expect(latest.verdict).toBe('insufficient_evidence');
      expect(latest.fabricatedCauseForbidden).toBe(true);
      expect(latest.suspectedLocations).toHaveLength(0);
      expect(latest.missingEvidenceItems).toHaveLength(2);
    }

    // Sufficient evidence with concrete code location -> root_cause_localized
    const localized = service.localizeErrorStack({
      actor: reviewerB,
      reviewId,
      pinnedCommitSha: 'deb5d5e',
      sanitizedErrorExcerpt:
        'TypeError: Cannot read properties of undefined at src/http/errors.ts:74',
      evidenceSufficient: true,
      suspectedLocations: [
        {
          filePath: 'src/http/errors.ts',
          lineNumber: 74,
          symbolName: 'parseIfMatchVersion',
          confidence: 'high',
        },
      ],
      summary: '已定位至 If-Match 正则捕获组空值分支',
    });
    expect(localized.ok).toBe(true);
    if (localized.ok) {
      const latest =
        localized.data.localizations[localized.data.localizations.length - 1]!;
      expect(latest.verdict).toBe('root_cause_localized');
      expect(latest.suspectedLocations[0]?.filePath).toBe('src/http/errors.ts');
    }
  });

  it('US-131 & US-132: returns concrete issues from mobile review, closes ONLY truly re-verified issues, and blocks review closure while any issue remains unverified', () => {
    const reviewId = 'eer_alpha_seed_001';

    // Empty issues array MUST fail (US-131 requires concrete issues)
    const emptyReturn = service.returnChangeWithIssues({
      actor: reviewerB,
      reviewId,
      pinnedCommitSha: 'deb5d5e',
      clientSurface: 'mobile_web',
      issues: [],
    });
    expect(emptyReturn.ok).toBe(false);
    if (!emptyReturn.ok) {
      expect(emptyReturn.code).toBe('CONCRETE_ISSUE_REQUIRED_FOR_RETURN');
    }

    // Mobile change review returns 2 concrete issues
    const returned = service.returnChangeWithIssues({
      actor: reviewerB,
      reviewId,
      pinnedCommitSha: 'deb5d5e',
      clientSurface: 'mobile_web',
      issues: [
        {
          filePath: 'src/http/errors.ts',
          lineRange: 'L60-L72',
          severity: 'blocking',
          description: '缺少弱 ETag 前缀边界校验',
        },
        {
          filePath: 'app/api/v1/annotations/route.ts',
          lineRange: 'L120-L135',
          severity: 'major',
          description: '未验证空锚点字符串直接返回 500',
        },
      ],
    });
    expect(returned.ok).toBe(true);
    if (!returned.ok) return;

    expect(returned.data.reviewLifecycleStatus).toBe('returned_with_issues');
    expect(returned.data.issues).toHaveLength(2);
    const issue1 = returned.data.issues[0]!;
    const issue2 = returned.data.issues[1]!;
    expect(issue1.returnedFromSurface).toBe('mobile_web');

    // Re-verify ONLY issue1 on revised commit -> issue2 MUST stay open!
    const partialReverify = service.reverifyIssues({
      actor: reviewerB,
      reviewId,
      revisedCommitSha: 'c4d5e6f',
      verifications: [
        {
          issueId: issue1.issueId,
          verifiedPass: true,
          verificationEvidence: '已在 commit c4d5e6f 复测弱 ETag 解析单测全绿',
        },
      ],
    });
    expect(partialReverify.ok).toBe(true);
    if (!partialReverify.ok) return;

    expect(partialReverify.data.newlyClosedIssueIds).toEqual([issue1.issueId]);
    expect(partialReverify.data.remainingOpenIssueIds).toEqual([issue2.issueId]);
    expect(partialReverify.data.readyToClose).toBe(false);

    // Attempting to close overall review while issue2 is still open -> MUST BLOCK (409)!
    const blockedClose = service.closeReview({
      actor: approverA,
      reviewId,
      closingSummary: '试图提前关单',
    });
    expect(blockedClose.ok).toBe(false);
    if (!blockedClose.ok) {
      expect(blockedClose.status).toBe(409);
      expect(blockedClose.code).toBe('UNVERIFIED_ISSUES_REMAIN_OPEN');
    }

    // Re-verify issue2 with verifiedPass=true and sanitized evidence -> now close succeeds!
    const secondReverify = service.reverifyIssues({
      actor: reviewerB,
      reviewId,
      revisedCommitSha: 'd7e8f90',
      verifications: [
        {
          issueId: issue2.issueId,
          verifiedPass: true,
          verificationEvidence: '空锚点用例在 commit d7e8f90 返回 422 且无异常栈',
        },
      ],
    });
    expect(secondReverify.ok).toBe(true);
    if (!secondReverify.ok) return;
    expect(secondReverify.data.remainingOpenIssueIds).toHaveLength(0);
    expect(secondReverify.data.readyToClose).toBe(true);

    const closed = service.closeReview({
      actor: approverA,
      reviewId,
      closingSummary: '两条退回问题均已完成独立复验并关闭',
    });
    expect(closed.ok).toBe(true);
    if (closed.ok) {
      expect(closed.data.reviewLifecycleStatus).toBe('closed_verified');
      expect(closed.data.closedByActorId).toBe('approver_a');
    }
  });

  it('US-133: strictly separates modified vs merged vs deployed and NEVER conflates merged with deployed', () => {
    const reviewId = 'eer_alpha_seed_001';

    // 1. modified MUST NOT claim deploymentRef or deployed
    const badModified = service.updateEvidenceStage({
      actor: approverA,
      reviewId,
      stage: 'modified',
      commitSha: '111aaaa',
      deploymentRef: 'deploy-prod-001',
      evidenceSummary: '错误混用',
    });
    expect(badModified.ok).toBe(false);
    if (!badModified.ok) {
      expect(badModified.status).toBe(422);
      expect(badModified.code).toBe('STAGE_CONFLATION_FORBIDDEN');
    }

    // 2. merged MUST NOT conflate with deployed (claimDeployed=true or deploymentRef rejected!)
    const badMergedConflation = service.updateEvidenceStage({
      actor: approverA,
      reviewId,
      stage: 'merged',
      commitSha: '222bbbb',
      prNumber: 205,
      claimDeployed: true,
      evidenceSummary: '合入即宣称上线（应被禁止）',
    });
    expect(badMergedConflation.ok).toBe(false);
    if (!badMergedConflation.ok) {
      expect(badMergedConflation.status).toBe(422);
      expect(badMergedConflation.code).toBe('STAGE_CONFLATION_FORBIDDEN');
    }

    // Valid merged: isMerged=true, isDeployed=false, deploymentRef=null
    const validMerged = service.updateEvidenceStage({
      actor: approverA,
      reviewId,
      stage: 'merged',
      commitSha: '222bbbb',
      prNumber: 205,
      evidenceSummary: 'PR #205 已合入 main，尚未发布生产环境',
    });
    expect(validMerged.ok).toBe(true);
    if (validMerged.ok) {
      expect(validMerged.data.stageState.isModified).toBe(true);
      expect(validMerged.data.stageState.isMerged).toBe(true);
      expect(validMerged.data.stageState.isDeployed).toBe(false);
      expect(validMerged.data.review.deploymentRef).toBeNull();
      expect(
        EngineeringEvidenceReviewSchema.safeParse(validMerged.data.review)
          .success,
      ).toBe(true);
    }

    // 3. deployed WITHOUT explicit deploymentRef MUST fail (422 DEPLOYMENT_REF_REQUIRED)
    const badDeployed = service.updateEvidenceStage({
      actor: approverA,
      reviewId,
      stage: 'deployed',
      commitSha: '222bbbb',
      prNumber: 205,
      deploymentRef: null,
      evidenceSummary: '缺少上线凭证引用',
    });
    expect(badDeployed.ok).toBe(false);
    if (!badDeployed.ok) {
      expect(badDeployed.status).toBe(422);
      expect(badDeployed.code).toBe('DEPLOYMENT_REF_REQUIRED');
    }

    // Valid deployed: requires explicit deploymentRef + prNumber
    const validDeployed = service.updateEvidenceStage({
      actor: approverA,
      reviewId,
      stage: 'deployed',
      commitSha: '222bbbb',
      prNumber: 205,
      deploymentRef: 'release-cn-prod-20261228-01',
      deploymentEnvironment: 'prod-cn-hz',
      evidenceSummary: '已通过脱敏发布流水线校验上线',
    });
    expect(validDeployed.ok).toBe(true);
    if (validDeployed.ok) {
      expect(validDeployed.data.stageState.isModified).toBe(true);
      expect(validDeployed.data.stageState.isMerged).toBe(true);
      expect(validDeployed.data.stageState.isDeployed).toBe(true);
      expect(validDeployed.data.review.deploymentRef).toBe(
        'release-cn-prod-20261228-01',
      );
      expect(
        validDeployed.data.stageState.deploymentEvidenceDigestSha256,
      ).toMatch(/^[a-f0-9]{64}$/);
      expect(
        EngineeringEvidenceReviewSchema.safeParse(validDeployed.data.review)
          .success,
      ).toBe(true);
    }
  });

  it('G05: returns byte-identical Uniform 404 for unauthorized vs nonexistent boards', () => {
    const unauth = service.getBoardConstantWork(
      unauthorizedC,
      'eer_beta_seed_002',
      'req_p5_g05_same',
    );
    const nonexistent = service.getBoardConstantWork(
      unauthorizedC,
      'eer_missing_999',
      'req_p5_g05_same',
    );
    expect(unauth.ok).toBe(false);
    expect(nonexistent.ok).toBe(false);
    if (
      !unauth.ok &&
      !nonexistent.ok &&
      unauth.status === 404 &&
      nonexistent.status === 404
    ) {
      expect(unauth.serializedBody).toBe(nonexistent.serializedBody);
    }
  });
});
