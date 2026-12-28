import { beforeEach, describe, expect, it } from 'vitest';
import {
  DualToolSameVersionReviewSchema,
  SessionProvenanceRecordSchema,
} from '@contracts/specialized-w4';
import {
  computeSelectionDigestSha256,
  ContinuityD2aG3Engine,
  ContinuityD2aG3Error,
  resetContinuityD2aG3Engine,
} from '@/domain/conversations/continuity-d2a-g3';

const TENANT = 'tenant_synth_001';
const PROJECT = 'proj_synth_pilot_a';
const ACTOR = 'single_sme_owner';
const NOW = '2026-12-28T01:30:00.000Z';

describe('Wave 4 Slot 2 — US-137 (G3) Provenance Separation & US-136 (D2a) Bidirectional Cross-Tool Review', () => {
  let engine: ContinuityD2aG3Engine;

  beforeEach(() => {
    engine = resetContinuityD2aG3Engine();
  });

  describe('US-137 (G3): Desktop Session / CLI Delegation / Mobile Continuity Provenance Separation', () => {
    it('strictly separates desktop_session, cli_delegation, and mobile_continuity records with contract validation', () => {
      const digest = computeSelectionDigestSha256('draft-v1-selection');

      const desktop = engine.recordSessionProvenance({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        sessionId: 'sess_desktop_001',
        originChannel: 'desktop_session',
        sourceToolId: 'opcorbit-desktop',
        originalThreadId: 'thr_orig_001',
        nativeContinuityVerified: true,
        targetVersionDigest: digest,
        handoffSummary: 'Desktop 原会话已完成架构核对',
        openItems: ['确认 03 证据摘要'],
        nativeProof: {
          nativeCapabilityAttestationId: 'att_desktop_native_001',
          verifiedPlatformAdapter: 'desktop_tauri_native',
          originalThreadId: 'thr_orig_001',
          originalThreadDigestSha256: digest,
          verifiedAt: NOW,
        },
        now: NOW,
      });

      const cli = engine.recordSessionProvenance({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        sessionId: 'sess_cli_deleg_001',
        originChannel: 'cli_delegation',
        sourceToolId: 'codex-cli',
        originalThreadId: 'thr_orig_001',
        targetVersionDigest: digest,
        handoffSummary: 'CLI 临时委派仅返回摘要，不具备原生会话接续',
        openItems: ['人工核对 CLI 变更'],
        now: NOW,
      });

      const mobile = engine.recordSessionProvenance({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        sessionId: 'sess_mobile_001',
        originChannel: 'mobile_continuity',
        sourceToolId: 'opcorbit-ios',
        originalThreadId: 'thr_orig_001',
        isManualPointer: true,
        targetVersionDigest: digest,
        handoffSummary: '手机端手工指针查看交接摘要',
        openItems: ['回 Mac 桌面处理卡点'],
        now: NOW,
      });

      expect(desktop.record.originChannel).toBe('desktop_session');
      expect(desktop.record.clientSurface).toBe('desktop_tauri');
      expect(desktop.record.nativeContinuityVerified).toBe(true);
      expect(desktop.record.continuityMode).toBe('verified_native_continuation');
      expect(desktop.record.provenanceSeparated).toBe(true);
      expect(
        SessionProvenanceRecordSchema.safeParse(desktop.record.contractRecord)
          .success,
      ).toBe(true);

      expect(cli.record.originChannel).toBe('cli_delegation');
      expect(cli.record.clientSurface).toBe('cli');
      expect(cli.record.nativeContinuityVerified).toBe(false);
      expect(cli.record.isTemporaryDelegation).toBe(true);
      expect(cli.record.continuityMode).toBe('temporary_delegation');

      expect(mobile.record.originChannel).toBe('mobile_continuity');
      expect(mobile.record.clientSurface).toBe('mobile_ios');
      expect(mobile.record.nativeContinuityVerified).toBe(false);
      expect(mobile.record.isManualPointer).toBe(true);
      expect(mobile.record.continuityMode).toBe('manual_pointer_only');

      // Explicit three-action separation for US-137
      const mobileLabels = mobile.record.availableActions.map((a) => a.label);
      expect(mobileLabels).toEqual([
        '查看交接摘要',
        '回原会话',
        '新建独立任务',
      ]);
      const returnAction = mobile.record.availableActions.find(
        (a) => a.action === 'return_to_original_session',
      );
      expect(returnAction?.requiresManualReturn).toBe(true);

      // Mac can inspect the exact same handoff record via macReadableHandoffRef
      const macView = engine.getProvenance(
        TENANT,
        mobile.record.macReadableHandoffRef,
      );
      expect(macView?.provenanceId).toBe(mobile.record.provenanceId);
      expect(macView?.handoffSummary).toBe('手机端手工指针查看交接摘要');
    });

    it('rejects manual pointer or temporary CLI delegation masquerading as verified native continuation', () => {
      const digest = computeSelectionDigestSha256('draft-v1-masquerade');

      // 1. Manual pointer claiming nativeContinuityVerified=true -> REJECTED
      expect(() =>
        engine.recordSessionProvenance({
          tenantId: TENANT,
          projectId: PROJECT,
          actorId: ACTOR,
          sessionId: 'sess_manual_spoof',
          originChannel: 'mobile_continuity',
          sourceToolId: 'opcorbit-ios',
          originalThreadId: 'thr_orig_002',
          isManualPointer: true,
          nativeContinuityVerified: true,
          targetVersionDigest: digest,
          handoffSummary: '伪装原生接续的手工指针',
          nativeProof: {
            nativeCapabilityAttestationId: 'att_spoof_001',
            verifiedPlatformAdapter: 'mobile_ios_native',
            originalThreadId: 'thr_orig_002',
            originalThreadDigestSha256: digest,
            verifiedAt: NOW,
          },
          now: NOW,
        }),
      ).toThrowError(ContinuityD2aG3Error);

      try {
        engine.recordSessionProvenance({
          tenantId: TENANT,
          projectId: PROJECT,
          actorId: ACTOR,
          sessionId: 'sess_manual_spoof_2',
          originChannel: 'mobile_continuity',
          sourceToolId: 'opcorbit-ios',
          originalThreadId: 'thr_orig_002',
          isManualPointer: true,
          requestedContinuityMode: 'verified_native_continuation',
          targetVersionDigest: digest,
          handoffSummary: '手工指针伪装原生',
          now: NOW,
        });
      } catch (err) {
        expect(err).toBeInstanceOf(ContinuityD2aG3Error);
        expect((err as ContinuityD2aG3Error).code).toBe(
          'PROVENANCE_MASQUERADE_REJECTED',
        );
      }

      // 2. CLI temporary delegation claiming nativeContinuityVerified=true -> REJECTED
      try {
        engine.recordSessionProvenance({
          tenantId: TENANT,
          projectId: PROJECT,
          actorId: ACTOR,
          sessionId: 'sess_cli_spoof',
          originChannel: 'cli_delegation',
          sourceToolId: 'agy-cli',
          originalThreadId: 'thr_orig_002',
          nativeContinuityVerified: true,
          targetVersionDigest: digest,
          handoffSummary: '临时 CLI 委派伪装原生原会话',
          nativeProof: {
            nativeCapabilityAttestationId: 'att_cli_fake_001',
            verifiedPlatformAdapter: 'desktop_tauri_native',
            originalThreadId: 'thr_orig_002',
            originalThreadDigestSha256: digest,
            verifiedAt: NOW,
          },
          now: NOW,
        });
        expect.unreachable('CLI delegation must not masquerade as native');
      } catch (err) {
        expect(err).toBeInstanceOf(ContinuityD2aG3Error);
        expect((err as ContinuityD2aG3Error).code).toBe(
          'PROVENANCE_MASQUERADE_REJECTED',
        );
      }

      // 3. Attempting to upgrade an existing manual pointer to verified_native_continuation -> REJECTED
      const recorded = engine.recordSessionProvenance({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        sessionId: 'sess_mobile_manual_only',
        originChannel: 'mobile_continuity',
        sourceToolId: 'opcorbit-ios',
        originalThreadId: 'thr_orig_002',
        isManualPointer: true,
        targetVersionDigest: digest,
        handoffSummary: '手机手工查看',
        now: NOW,
      });

      expect(() =>
        engine.verifyContinuationAttempt({
          tenantId: TENANT,
          provenanceId: recorded.record.provenanceId,
          targetSurface: 'mobile_ios',
          requestedMode: 'verified_native_continuation',
        }),
      ).toThrowError(/PROVENANCE_MASQUERADE_REJECTED/);
    });

    it('spawns an independent task with necessary summary + openItems and strictly zero original tool history', () => {
      const cli = engine.recordSessionProvenance({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        sessionId: 'sess_cli_handoff_01',
        originChannel: 'cli_delegation',
        sourceToolId: 'codex-cli',
        originalThreadId: 'thr_orig_003',
        handoffSummary: '已完成接口字段对照，尚有两项待核',
        openItems: ['核对 412 冲突语义', '确认只读权限边界'],
        now: NOW,
      });

      const spawned = engine.spawnIndependentTaskFromProvenance({
        tenantId: TENANT,
        provenanceId: cli.record.provenanceId,
        actorId: ACTOR,
        taskTitle: '新建独立核对任务',
        now: NOW,
      });

      expect(spawned.task.carriesOriginalToolHistory).toBe(false);
      expect(spawned.task.originalToolHistoryBytes).toBe(0);
      expect(spawned.task.necessarySummary).toBe(cli.record.handoffSummary);
      expect(spawned.task.openItems).toEqual([
        '核对 412 冲突语义',
        '确认只读权限边界',
      ]);
      expect(spawned.task.macReadableHandoffRef).toBe(
        cli.record.macReadableHandoffRef,
      );
    });
  });

  describe('US-136 (D2a): Bidirectional Cross-Tool Same-Version Review', () => {
    it('supports bidirectional same-version review with isolated selection digest, explicit cost, and authority kept in original tool', () => {
      const excerpt = '方案 V1 选定段落：仅传递当前版本核心决策条款。';
      const created = engine.createCrossToolReview({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        direction: 'tool_a_to_tool_b',
        authorToolId: 'antigravity',
        authorSurface: 'desktop_tauri',
        authorModelId: 'gemini-neon',
        authorModelVisibility: 'disclosed',
        authorEstimatedCostCents: 120,
        reviewerToolId: 'codex',
        reviewerSurface: 'cli',
        reviewerModelId: 'gpt-codex',
        reviewerModelVisibility: 'subscription_opaque',
        reviewerEstimatedCostCents: 45,
        currency: 'CNY',
        sourceVersion: 1,
        selectionExcerpt: excerpt,
        now: NOW,
      });

      const review = created.review;
      expect(review.selectionDigestSha256).toBe(
        computeSelectionDigestSha256(excerpt),
      );
      expect(review.isolationGuarantees).toEqual({
        selectedDraftOnly: true,
        fullHistoryShared: false,
        authorPrivateContextShared: false,
        otherReviewerVerdictsShared: false,
      });
      expect(review.authorityGuarantees).toEqual({
        executionAuthorityOwnerToolId: 'antigravity',
        executionAuthorityRetainedBySourceTool: true,
        reviewerExecutionAuthority: 'read_only_review_only',
      });
      expect(review.authorDelegation.estimatedCostCents).toBe(120);
      expect(review.reviewerDelegation.estimatedCostCents).toBe(45);
      expect(review.reviewerDelegation.executionAuthority).toBe(
        'read_only_review_only',
      );

      // Submit independent review from tool B (codex) on exact same sourceVersion=1
      const stepB = engine.submitCrossToolReview({
        tenantId: TENANT,
        reviewPairId: review.reviewPairId,
        actorId: ACTOR,
        toolId: 'codex',
        clientSurface: 'cli',
        reviewVersion: 1,
        reviewedDigestSha256: review.selectionDigestSha256,
        verdict: 'changes_requested',
        findings: [
          {
            findingId: 'fnd_v1_01',
            severity: 'high',
            summary: '需补充 412 版本冲突回滚条件',
            suggestedChange: '显式校验 sourceVersion === reviewVersion',
          },
        ],
        now: NOW,
      });
      expect(stepB.review.status).toBe('partially_reviewed');

      // Submit matching tool A (antigravity) review record -> dual_reviewed contract validated
      const stepA = engine.submitCrossToolReview({
        tenantId: TENANT,
        reviewPairId: review.reviewPairId,
        actorId: ACTOR,
        toolId: 'antigravity',
        clientSurface: 'desktop_tauri',
        reviewVersion: 1,
        reviewedDigestSha256: review.selectionDigestSha256,
        verdict: 'approved',
        now: NOW,
      });
      expect(stepA.review.status).toBe('dual_reviewed');
      expect(stepA.review.contractReview).not.toBeNull();
      expect(
        DualToolSameVersionReviewSchema.safeParse(stepA.review.contractReview)
          .success,
      ).toBe(true);

      // Bidirectional reverse direction (tool_b_to_tool_a): codex authors, antigravity reviews
      const reverse = engine.createCrossToolReview({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        direction: 'tool_b_to_tool_a',
        authorToolId: 'codex',
        authorSurface: 'cli',
        authorModelId: 'gpt-codex',
        reviewerToolId: 'antigravity',
        reviewerSurface: 'desktop_tauri',
        reviewerModelId: 'gemini-neon',
        sourceVersion: 1,
        selectionExcerpt: '反向复核选定稿件 V1',
        now: NOW,
      });
      expect(reverse.review.authorityGuarantees.executionAuthorityOwnerToolId).toBe(
        'codex',
      );
      expect(reverse.review.direction).toBe('tool_b_to_tool_a');
    });

    it('rejects sourceVersion !== reviewVersion and digest mismatch with HTTP 412', () => {
      const created = engine.createCrossToolReview({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        authorToolId: 'antigravity',
        authorSurface: 'desktop_tauri',
        authorModelId: 'gemini-neon',
        reviewerToolId: 'codex',
        reviewerSurface: 'cli',
        reviewerModelId: 'gpt-codex',
        sourceVersion: 2,
        selectionExcerpt: '方案 V2 选定内容',
        now: NOW,
      });

      // Version mismatch (reviewVersion 1 vs sourceVersion 2) -> 412
      try {
        engine.submitCrossToolReview({
          tenantId: TENANT,
          reviewPairId: created.review.reviewPairId,
          actorId: ACTOR,
          toolId: 'codex',
          clientSurface: 'cli',
          reviewVersion: 1,
          verdict: 'approved',
          now: NOW,
        });
        expect.unreachable('Version mismatch must fail with 412');
      } catch (err) {
        expect(err).toBeInstanceOf(ContinuityD2aG3Error);
        const e = err as ContinuityD2aG3Error;
        expect(e.httpStatus).toBe(412);
        expect(e.code).toBe('VERSION_MISMATCH_412');
      }

      // Digest mismatch on same version -> 412
      try {
        engine.submitCrossToolReview({
          tenantId: TENANT,
          reviewPairId: created.review.reviewPairId,
          actorId: ACTOR,
          toolId: 'codex',
          clientSurface: 'cli',
          reviewVersion: 2,
          reviewedDigestSha256: computeSelectionDigestSha256('tampered-excerpt'),
          verdict: 'approved',
          now: NOW,
        });
        expect.unreachable('Digest mismatch must fail with 412');
      } catch (err) {
        expect(err).toBeInstanceOf(ContinuityD2aG3Error);
        const e = err as ContinuityD2aG3Error;
        expect(e.httpStatus).toBe(412);
        expect(e.code).toBe('VERSION_MISMATCH_412');
      }
    });

    it('rejects isolation leakage, execution authority transfer, and same-tool self-review, and tracks V2 dispositions', () => {
      // Leakage rejected
      expect(() =>
        engine.createCrossToolReview({
          tenantId: TENANT,
          projectId: PROJECT,
          actorId: ACTOR,
          authorToolId: 'antigravity',
          authorSurface: 'desktop_tauri',
          authorModelId: 'gemini-neon',
          reviewerToolId: 'codex',
          reviewerSurface: 'cli',
          reviewerModelId: 'gpt-codex',
          sourceVersion: 1,
          selectionExcerpt: 'selected-only',
          includeFullHistory: true,
        }),
      ).toThrowError(/ISOLATION_BOUNDARY_VIOLATION/);

      // Execution authority transfer rejected (403)
      try {
        engine.createCrossToolReview({
          tenantId: TENANT,
          projectId: PROJECT,
          actorId: ACTOR,
          authorToolId: 'antigravity',
          authorSurface: 'desktop_tauri',
          authorModelId: 'gemini-neon',
          reviewerToolId: 'codex',
          reviewerSurface: 'cli',
          reviewerModelId: 'gpt-codex',
          sourceVersion: 1,
          selectionExcerpt: 'selected-only',
          grantExecutionAuthorityToReviewer: true,
        });
        expect.unreachable('Authority transfer must fail with 403');
      } catch (err) {
        expect((err as ContinuityD2aG3Error).httpStatus).toBe(403);
        expect((err as ContinuityD2aG3Error).code).toBe(
          'EXECUTION_AUTHORITY_TRANSFER_FORBIDDEN',
        );
      }

      // Same-tool self-review rejected
      expect(() =>
        engine.createCrossToolReview({
          tenantId: TENANT,
          projectId: PROJECT,
          actorId: ACTOR,
          authorToolId: 'antigravity',
          authorSurface: 'desktop_tauri',
          authorModelId: 'gemini-neon',
          reviewerToolId: 'antigravity',
          reviewerSurface: 'desktop_tauri',
          reviewerModelId: 'gemini-neon',
          sourceVersion: 1,
          selectionExcerpt: 'selected-only',
        }),
      ).toThrowError(/SAME_TOOL_REVIEW_FORBIDDEN/);

      // V2 disposition tracking & post-revision stale V1 rejection (412)
      const created = engine.createCrossToolReview({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        authorToolId: 'antigravity',
        authorSurface: 'desktop_tauri',
        authorModelId: 'gemini-neon',
        reviewerToolId: 'codex',
        reviewerSurface: 'cli',
        reviewerModelId: 'gpt-codex',
        sourceVersion: 1,
        selectionExcerpt: '方案 V1',
        now: NOW,
      });

      engine.submitCrossToolReview({
        tenantId: TENANT,
        reviewPairId: created.review.reviewPairId,
        actorId: ACTOR,
        toolId: 'codex',
        clientSurface: 'cli',
        reviewVersion: 1,
        verdict: 'changes_requested',
        findings: [
          {
            findingId: 'fnd_track_01',
            severity: 'medium',
            summary: '明确成本归属字段',
            suggestedChange: '增加 costOwnerToolId',
          },
        ],
        now: NOW,
      });

      const v2 = engine.recordRevisionDisposition({
        tenantId: TENANT,
        reviewPairId: created.review.reviewPairId,
        actorId: ACTOR,
        newVersion: 2,
        newSelectionExcerpt: '方案 V2：已显式注明成本归属与执行权边界',
        resolutions: [
          {
            findingId: 'fnd_track_01',
            disposition: 'accepted',
            rationale: '已在 V2 中补齐 costOwnerToolId 字段',
          },
        ],
        now: NOW,
      });

      expect(v2.review.sourceVersion).toBe(2);
      expect(v2.review.revisionHistory).toHaveLength(1);
      expect(v2.review.revisionHistory[0]?.resolutions[0]?.disposition).toBe(
        'accepted',
      );

      // Late V1 review against revised V2 must fail with 412
      expect(() =>
        engine.submitCrossToolReview({
          tenantId: TENANT,
          reviewPairId: created.review.reviewPairId,
          actorId: ACTOR,
          toolId: 'codex',
          clientSurface: 'cli',
          reviewVersion: 1,
          verdict: 'approved',
          now: NOW,
        }),
      ).toThrowError(/VERSION_MISMATCH_412/);
    });
  });
});
