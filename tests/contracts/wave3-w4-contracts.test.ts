import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BillingCycleReportSchema,
  CONTRACTS_VERSION,
  CampaignPlanSchema,
  ControlledSingleHopQaSchema,
  CrossBotVerificationSchema,
  DeliverableAnnotationSchema,
  DeliverableSuiteRetrievalSchema,
  DstSafeMissedRunCheckpointSchema,
  DualToolSameVersionReviewSchema,
  EngineeringEvidenceReviewSchema,
  ExtendedLifecycleOptRecordSchema,
  HostTopologyContinuitySchema,
  KnowledgeCandidateSchema,
  OffScreenDiffSummarySchema,
  PersonalAutomationRuleSchema,
  QuickCaptureItemSchema,
  ReminderDeliveryAuditSchema,
  ResearchCitationRecordSchema,
  RetainToolHandoffSchema,
  S2DualSlotRunSchema,
  SessionForkOrCompressionSchema,
  SessionPreviewConversionSchema,
  SessionProvenanceRecordSchema,
  StrictSelectionIsolationProofSchema,
  SyntheticMailThreadSchema,
  WorkOutcomeRecordSchema,
} from '@contracts/index';
import * as dbSchema from '@db/schema/index';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const NOW = '2026-12-28T01:12:00.000Z';
const LATER = '2026-12-28T01:15:00.000Z';

describe('Wave 3 + Wave 4 Additive Contracts (Full 164 US Freeze) & 0002_w3_w4_full_164.sql', () => {
  it('bumps CONTRACTS_VERSION to 2026.12.28-w3w4-full164', () => {
    expect(CONTRACTS_VERSION).toBe('2026.12.28-w3w4-full164');
  });

  describe('contracts/extended-w3.ts (54 Wave 3 US)', () => {
    it('validates P1 outcomes, P2 3-preview->2 work items+1 draft & cross-bot distinct verifier', () => {
      expect(
        WorkOutcomeRecordSchema.safeParse({
          outcomeId: 'out_001',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          sourceKind: 'opportunity',
          sourceId: 'opp_alpha_001',
          ownerActorId: 'approver_a',
          title: '核对报价差异并补齐买方确认',
          summary: '保留证据版本 1 并等待人工确认',
          status: 'open_followup',
          followUpDueAt: LATER,
          externalAutoSendBlocked: true,
          createdAt: NOW,
          updatedAt: NOW,
        }).success,
      ).toBe(true);

      // P2: 3-preview -> 2 work items + 1 draft
      expect(
        SessionPreviewConversionSchema.safeParse({
          conversionId: 'conv_prev_01',
          tenantId: 'tenant_synth_001',
          conversationId: 'conv_001',
          previewCount: 3,
          targets: [
            { previewId: 'p_1', disposition: 'work_item', targetId: 'wi_1', title: '事项一' },
            { previewId: 'p_2', disposition: 'work_item', targetId: 'wi_2', title: '事项二' },
            { previewId: 'p_3', disposition: 'draft', targetId: 'dr_1', title: '草稿一' },
          ],
          createdWorkItemCount: 2,
          createdDraftCount: 1,
          createdAt: NOW,
        }).success,
      ).toBe(true);

      // Reject mismatched preview count
      expect(
        SessionPreviewConversionSchema.safeParse({
          conversionId: 'conv_prev_bad',
          tenantId: 'tenant_synth_001',
          conversationId: 'conv_001',
          previewCount: 3,
          targets: [
            { previewId: 'p_1', disposition: 'work_item', targetId: 'wi_1', title: '事项一' },
          ],
          createdWorkItemCount: 1,
          createdDraftCount: 0,
          createdAt: NOW,
        }).success,
      ).toBe(false);

      expect(
        OffScreenDiffSummarySchema.safeParse({
          diffId: 'diff_001',
          conversationId: 'conv_001',
          beforeTurnCount: 2,
          afterTurnCount: 5,
          changedFields: ['summary', 'riskFlag'],
          summaryText: '离线期间更新了 3 轮对话摘要',
          capturedAt: NOW,
        }).success,
      ).toBe(true);

      // Cross-bot verification must reject same bot verifying itself
      expect(
        CrossBotVerificationSchema.safeParse({
          verificationId: 'cbv_bad',
          tenantId: 'tenant_synth_001',
          primaryBotId: 'bot_01',
          verifierBotId: 'bot_01',
          sourceArtifactSha256: SHA_A,
          verdict: 'consistent',
          findings: [],
          verifiedAt: NOW,
        }).success,
      ).toBe(false);

      expect(
        SessionForkOrCompressionSchema.safeParse({
          operationId: 'sf_01',
          tenantId: 'tenant_synth_001',
          sourceConversationId: 'conv_001',
          kind: 'fork_branch',
          resultConversationId: 'conv_002',
          preservedEvidenceDigest: SHA_A,
          createdByActorId: 'approver_a',
          createdAt: NOW,
        }).success,
      ).toBe(true);
    });

    it('enforces P3 lost-anchor re-sign, P4 candidate-only zone, P5 read-only stages & P6 undoable capture', () => {
      // P3: lost anchor without versionedResignRequired must fail
      expect(
        DeliverableAnnotationSchema.safeParse({
          annotationId: 'ann_bad',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          deliverableId: 'deliv_01',
          artifactVersion: 2,
          artifactSha256: SHA_A,
          mediaKind: 'screenshot_region',
          anchorSelector: 'bbox:10,20,300,120',
          anchorStatus: 'anchor_lost_reselect_required',
          requiresReselectOnLostAnchor: true,
          versionedResignRequired: false,
          commentText: '图框锚点丢失',
          authorActorId: 'reviewer_b',
          createdAt: NOW,
          updatedAt: NOW,
        }).success,
      ).toBe(false);

      expect(
        DeliverableSuiteRetrievalSchema.safeParse({
          suiteId: 'suite_01',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          releaseId: 'rel_01',
          artifactIds: ['art_01', 'art_02'],
          suiteDigestSha256: SHA_A,
          retrievedAt: NOW,
        }).success,
      ).toBe(true);

      // P4: candidate-only zone rejects sourceWriteAllowed=true or autoEnableAllowed=true
      expect(
        KnowledgeCandidateSchema.safeParse({
          candidateId: 'kc_01',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          zone: 'candidate_only',
          sourceWriteAllowed: true,
          autoEnableAllowed: false,
          kind: 'knowledge_snippet',
          title: '候选知识',
          sourceRef: 'conv_001',
          contentSha256: SHA_A,
          status: 'candidate_pending_review',
          reviewedByActorId: null,
          reviewedAt: null,
          createdAt: NOW,
        }).success,
      ).toBe(false);

      // P5: deployed requires deploymentRef; modified forbids deploymentRef
      expect(
        EngineeringEvidenceReviewSchema.safeParse({
          reviewId: 'eer_bad',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          readOnly: true,
          engineeringExecutionForbidden: true,
          stage: 'deployed',
          commitSha: 'b47e3ac',
          prNumber: 1,
          deploymentRef: null,
          evidenceSummary: '缺少部署引用',
          reviewedAt: NOW,
        }).success,
      ).toBe(false);

      // P6: undone requires undoneAt
      expect(
        QuickCaptureItemSchema.safeParse({
          captureId: 'qc_bad',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          actorId: 'approver_a',
          rawContent: '记一条待办',
          suggestedCategory: 'followup_todo',
          classificationStatus: 'undone',
          undoable: true,
          undoToken: 'undo_tok_001',
          undoneAt: null,
          createdAt: NOW,
        }).success,
      ).toBe(false);
    });

    it('enforces P7 synthetic mail stop-gate, P8 8/22 split, P9 stage progression, P10, P11 zero-request URL guard, L2/OPT & S2 dual-slot', () => {
      // P7: stopFollowUpTriggered=true must block nextFollowUpAllowed
      expect(
        SyntheticMailThreadSchema.safeParse({
          threadId: 'mail_01',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          syntheticOnly: true,
          externalSendBlocked: true,
          primaryMailboxAlias: 'synth-alias-01',
          aliasThreadIds: ['thr_a', 'thr_b'],
          overdueTier: 'overdue_72h',
          hoursSinceLastResponse: 80,
          stopFollowUpTriggered: true,
          stopReason: '别名会话已收到回复，触发止跟闸门',
          nextFollowUpAllowed: true,
          updatedAt: NOW,
        }).success,
      ).toBe(false);

      // P8: 8/22 monthly split valid; autoRenewEnabled=true rejected
      expect(
        BillingCycleReportSchema.safeParse({
          reportId: 'bill_01',
          tenantId: 'tenant_synth_001',
          periodKind: 'monthly',
          earlyWindowDays: 8,
          lateWindowDays: 22,
          knownActualPaidCents: 12000,
          unknownCostItemCount: 2,
          unknownCostRankHidden: true,
          coverageGapCents: 350,
          autoRenewEnabled: false,
          generatedAt: NOW,
        }).success,
      ).toBe(true);

      // P9: out-of-order stage history rejected
      expect(
        ReminderDeliveryAuditSchema.safeParse({
          reminderId: 'rem_01',
          tenantId: 'tenant_synth_001',
          recipientActorId: 'approver_a',
          currentStage: 'delivered',
          stageHistory: [
            { stage: 'generated', at: NOW },
            { stage: 'read', at: NOW },
            { stage: 'delivered', at: LATER },
          ],
        }).success,
      ).toBe(false);

      expect(
        RetainToolHandoffSchema.safeParse({
          handoffId: 'rth_01',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          kind: 'retain_tool_handoff',
          retainOriginalTool: true,
          fromActorId: 'operator_a',
          toActorId: 'approver_a',
          stateDigestSha256: SHA_A,
          rollbackSupported: true,
          createdAt: NOW,
        }).success,
      ).toBe(true);

      // P11 (US-075): unauthorized URL with networkRequestsMade > 0 rejected
      expect(
        ResearchCitationRecordSchema.safeParse({
          citationId: 'cit_bad',
          tenantId: 'tenant_synth_001',
          url: 'https://unapproved.example.invalid/doc',
          urlAuthorized: false,
          networkRequestsMade: 1,
          status: 'blocked_unauthorized_url',
          contentSha256: null,
          checkedAt: NOW,
        }).success,
      ).toBe(false);

      expect(
        ExtendedLifecycleOptRecordSchema.safeParse({
          recordId: 'opt_01',
          tenantId: 'tenant_synth_001',
          usId: 'US-154',
          category: 'l2_lifecycle',
          explicitOptIn: true,
          nonDestructive: true,
          auditSummary: '显式开启归档只读策略',
          recordedAt: NOW,
        }).success,
      ).toBe(true);

      // S2: completed_parallel requires overlapWindowMs > 0 and max 2 slots / <= 8 nodes / BYOK read-only
      expect(
        S2DualSlotRunSchema.safeParse({
          runId: 's2_ok',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          workGraphId: 'wg_01',
          executionMode: 'byok',
          readOnly: true,
          maxConcurrentSlots: 2,
          activeSlots: 2,
          subGraphNodeCount: 8,
          overlapWindowMs: 145,
          downgradedToS1: false,
          downgradeReason: null,
          status: 'completed_parallel',
          slots: [
            { slotIndex: 1, nodeId: 'node_a', startedAt: NOW, endedAt: LATER },
            { slotIndex: 2, nodeId: 'node_b', startedAt: NOW, endedAt: LATER },
          ],
          createdAt: NOW,
        }).success,
      ).toBe(true);

      expect(
        S2DualSlotRunSchema.safeParse({
          runId: 's2_bad_nodes',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          workGraphId: 'wg_01',
          executionMode: 'byok',
          readOnly: true,
          maxConcurrentSlots: 2,
          activeSlots: 2,
          subGraphNodeCount: 9,
          overlapWindowMs: 100,
          downgradedToS1: false,
          downgradeReason: null,
          status: 'completed_parallel',
          slots: [],
          createdAt: NOW,
        }).success,
      ).toBe(false);
    });
  });

  describe('contracts/specialized-w4.ts (8 Wave 4 US)', () => {
    it('enforces G1 campaign invalidation, G2 zero-byte selection isolation, G3/D2a provenance & dual-tool review', () => {
      // G1: revision with linked one-pagers must record invalidatedOnePagerIds
      expect(
        CampaignPlanSchema.safeParse({
          planId: 'camp_bad',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          independentVersion: 2,
          title: 'Q1 活动方案 v2',
          status: 'revised',
          linkedOnePagerReleaseIds: ['rel_01'],
          revisionTriggeredInvalidation: true,
          invalidatedOnePagerIds: [],
          externalDistributionForbidden: true,
          ownerActorId: 'approver_a',
          updatedAt: NOW,
        }).success,
      ).toBe(false);

      // G2: unprovable isolation must block outbound with 0 bytes
      expect(
        StrictSelectionIsolationProofSchema.safeParse({
          proofId: 'sel_bad',
          tenantId: 'tenant_synth_001',
          selectionSha256: SHA_A,
          selectedBytes: 256,
          outOfSelectionBytes: 0,
          hiddenFieldsBytes: 0,
          exifMetadataBytes: 0,
          proofStatus: 'unprovable_zero_outbound',
          outboundBlocked: false,
          outboundPayloadBytes: 128,
          verifiedAt: NOW,
        }).success,
      ).toBe(false);

      // G3 & D2a: dual-tool must review identical digest with distinct tools
      expect(
        SessionProvenanceRecordSchema.safeParse({
          provenanceId: 'prov_01',
          tenantId: 'tenant_synth_001',
          sessionId: 'sess_desktop_01',
          clientSurface: 'desktop_tauri',
          sourceToolId: 'opcorbit-desktop',
          provenanceSeparated: true,
          targetVersionDigest: SHA_A,
          recordedAt: NOW,
        }).success,
      ).toBe(true);

      expect(
        DualToolSameVersionReviewSchema.safeParse({
          reviewPairId: 'dt_bad_digest',
          tenantId: 'tenant_synth_001',
          targetVersionDigest: SHA_A,
          toolA: {
            toolId: 'desktop_app',
            clientSurface: 'desktop_tauri',
            reviewedDigest: SHA_A,
            verdict: 'approved',
            reviewedAt: NOW,
          },
          toolB: {
            toolId: 'cli_verifier',
            clientSurface: 'cli',
            reviewedDigest: SHA_B,
            verdict: 'approved',
            reviewedAt: NOW,
          },
        }).success,
      ).toBe(false);
    });

    it('enforces G4 single-hop wrong-id rejection, D1a/D4a DST gap empty UTC & D3a preview-before-activate', () => {
      // G4: wrong correlation ID must be rejected_wrong_id with 0 adoptions
      expect(
        ControlledSingleHopQaSchema.safeParse({
          qaId: 'qa_bad_id',
          tenantId: 'tenant_synth_001',
          sourceAgent: 'antigravity',
          targetAgent: 'grok_bot',
          hopCount: 1,
          callbackAllowed: false,
          fifthExecutionPathForbidden: true,
          requestedCorrelationId: 'corr_req_01',
          responseCorrelationId: 'corr_wrong_99',
          status: 'adopted_once',
          oneTimeAdopted: true,
          adoptionCount: 1,
          createdAt: NOW,
        }).success,
      ).toBe(false);

      expect(
        HostTopologyContinuitySchema.safeParse({
          continuityId: 'topo_01',
          tenantId: 'tenant_synth_001',
          topology: 'mac_plus_n1x_lan',
          activeHostId: 'macos-host',
          failoverHostId: 'secondary-macos-host',
          stateDigestSha256: SHA_A,
          continuityVerified: true,
          checkedAt: NOW,
        }).success,
      ).toBe(true);

      // D4a (US-160): spring_forward_gap MUST leave utcExecutionTimestamp null & executionCount 0
      expect(
        DstSafeMissedRunCheckpointSchema.safeParse({
          checkpointId: 'dst_bad',
          tenantId: 'tenant_synth_001',
          jobId: 'job_daily_01',
          originalRunId: 'run_orig_01',
          timezone: 'America/Los_Angeles',
          scheduledLocalWallClock: '2026-03-08T02:30:00',
          dstTransitionKind: 'spring_forward_gap',
          utcExecutionTimestamp: NOW,
          singleRunOnly: true,
          executionCount: 1,
          unknownStateCheckMode: 'original_run_id_only',
          recoveryOutcome: 'executed_once',
          updatedAt: NOW,
        }).success,
      ).toBe(false);

      expect(
        DstSafeMissedRunCheckpointSchema.safeParse({
          checkpointId: 'dst_ok_gap',
          tenantId: 'tenant_synth_001',
          jobId: 'job_daily_01',
          originalRunId: 'run_orig_02',
          timezone: 'America/Los_Angeles',
          scheduledLocalWallClock: '2026-03-08T02:30:00',
          dstTransitionKind: 'spring_forward_gap',
          utcExecutionTimestamp: null,
          singleRunOnly: true,
          executionCount: 0,
          unknownStateCheckMode: 'original_run_id_only',
          recoveryOutcome: 'skipped_dst_gap_empty_utc',
          updatedAt: NOW,
        }).success,
      ).toBe(true);

      // D3a (US-158): active without previewedAt rejected
      expect(
        PersonalAutomationRuleSchema.safeParse({
          automationId: 'auto_bad',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          ownerActorId: 'approver_a',
          title: '每日内部分类待办',
          lifecycleStage: 'active',
          targetActionKind: 'internal_todo_only',
          externalSendBlocked: true,
          triggerSpec: 'manual_or_morning_brief',
          previewSummary: null,
          previewedAt: null,
          activatedAt: NOW,
          createdAt: NOW,
          updatedAt: NOW,
        }).success,
      ).toBe(false);
    });
  });

  describe('db/schema/extended.ts & db/migrations/0002_w3_w4_full_164.sql', () => {
    it('exports all 9 additive tables in Drizzle schema and idempotent SQL migration', () => {
      const sqlText = fs.readFileSync(
        path.join(ROOT_DIR, 'db/migrations/0002_w3_w4_full_164.sql'),
        'utf8',
      );
      const expectedTables = [
        'work_outcomes',
        'knowledge_candidates',
        'deliverable_annotations',
        'synthetic_mail_threads',
        'quick_captures',
        'personal_automations',
        'campaign_plans',
        's2_dual_slot_runs',
        'missed_run_checkpoints',
      ];
      for (const table of expectedTables) {
        expect(sqlText).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      expect(dbSchema.workOutcomes).toBeDefined();
      expect(dbSchema.knowledgeCandidates).toBeDefined();
      expect(dbSchema.deliverableAnnotations).toBeDefined();
      expect(dbSchema.syntheticMailThreads).toBeDefined();
      expect(dbSchema.quickCaptures).toBeDefined();
      expect(dbSchema.personalAutomations).toBeDefined();
      expect(dbSchema.campaignPlans).toBeDefined();
      expect(dbSchema.s2DualSlotRuns).toBeDefined();
      expect(dbSchema.missedRunCheckpoints).toBeDefined();
    });
  });
});
