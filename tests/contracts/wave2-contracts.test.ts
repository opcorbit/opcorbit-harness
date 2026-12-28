import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AgentRevisionSchema,
  BotCopyRequestSchema,
  BotCreateRequestSchema,
  BotRecordSchema,
  CONTRACTS_VERSION,
  DailyBriefSnapshotSchema,
  DedupedLogicalUsageItemSchema,
  DeliverableDraftRecordSchema,
  DeliverableReturnForRevisionSchema,
  DeviceTrustSessionSchema,
  DualDeviceReviewConflictSchema,
  IncidentCloseAttemptSchema,
  IncidentCycleSchema,
  IsolatedRecoveryVerificationSchema,
  LocalFileReopenVerificationSchema,
  ReconciliationSummarySchema,
  Stage04ControlledRenderInputSchema,
  VerificationGateSummarySchema,
} from '@contracts/index';
import * as dbSchema from '@db/schema/index';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

describe('Wave 2 Additive Contracts (102 Mainnet US Freeze) & 0001_w2_mainnet_102.sql', () => {
  it('exports the current frozen CONTRACTS_VERSION', () => {
    expect(CONTRACTS_VERSION).toBe('2026.12.28-w3w4-full164');
  });

  describe('contracts/agents.ts (US-006..009, 011..012, 020, 111, #05)', () => {
    it('enforces template/natural-language requirements, immutable revisions, and zero-permission/history/credential copy (#05)', () => {
      expect(
        BotCreateRequestSchema.safeParse({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          createdByActorId: 'approver_a',
          sourceKind: 'template',
          templateId: null,
          displayName: '模板机器人',
          naturalLanguagePrompt: null,
          systemPrompt: '只读核查商机证据',
          allowedTools: ['opportunity.verify'],
          defaultExecutionMode: 'byos_internal_self_use',
          inheritsCreatorPrivileges: false,
        }).success,
      ).toBe(false);

      expect(
        BotCreateRequestSchema.safeParse({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          createdByActorId: 'approver_a',
          sourceKind: 'natural_language_draft',
          templateId: null,
          displayName: '自然语言草稿 Bot',
          naturalLanguagePrompt: '帮我核对报价单冲突并指出缺失签字',
          systemPrompt: '严格按证据核查，不得虚构',
          allowedTools: ['opportunity.verify'],
          defaultExecutionMode: 'byos_internal_self_use',
          inheritsCreatorPrivileges: false,
        }).success,
      ).toBe(true);

      expect(
        AgentRevisionSchema.safeParse({
          revisionId: 'rev_bot01_v1',
          botId: 'bot_opp_verify_01',
          tenantId: 'tenant_synth_001',
          versionNumber: 1,
          immutable: true,
          systemPrompt: '严格只读核查',
          allowedTools: ['opportunity.verify'],
          defaultExecutionMode: 'byok',
          configSha256: SHA_A,
          createdByActorId: 'approver_a',
          changeSummary: 'Initial immutable revision',
          createdAt: '2026-12-28T00:00:00.000Z',
        }).success,
      ).toBe(true);

      expect(
        BotRecordSchema.safeParse({
          botId: 'bot_opp_verify_01',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          displayName: '商机核查助手',
          templateId: 'tpl_opp_03',
          activeRevisionId: 'rev_bot01_v1',
          activeVersionNumber: 1,
          lifecycleStatus: 'active',
          readinessState: 'needs_scope_binding',
          inheritsCreatorPrivileges: false,
          policyEpoch: 1,
          createdByActorId: 'approver_a',
          deactivatedAt: null,
          createdAt: '2026-12-28T00:00:00.000Z',
          updatedAt: '2026-12-28T00:00:00.000Z',
        }).success,
      ).toBe(true);

      // #05 Copy with zero permissions, history, credentials
      expect(
        BotCopyRequestSchema.safeParse({
          sourceBotId: 'bot_opp_verify_01',
          targetTenantId: 'tenant_synth_001',
          targetProjectId: 'proj_synth_pilot_b',
          requestedByActorId: 'approver_a',
          newDisplayName: '商机核查助手（干净副本）',
          stripPermissions: true,
          stripConversationHistory: true,
          stripCredentialsAndTokens: true,
          copiedGrantIds: [],
          copiedHistoryTurnIds: [],
          copiedCredentialRefs: [],
        }).success,
      ).toBe(true);

      // Attempting to copy any grantId must be rejected
      expect(
        BotCopyRequestSchema.safeParse({
          sourceBotId: 'bot_opp_verify_01',
          targetTenantId: 'tenant_synth_001',
          targetProjectId: 'proj_synth_pilot_b',
          requestedByActorId: 'approver_a',
          newDisplayName: '非法携带权限副本',
          stripPermissions: true,
          stripConversationHistory: true,
          stripCredentialsAndTokens: true,
          copiedGrantIds: ['grt_leaked_01'],
          copiedHistoryTurnIds: [],
          copiedCredentialRefs: [],
        }).success,
      ).toBe(false);
    });
  });

  describe('contracts/deliverables.ts (US-018, 026..030, 032..039, 108..109, #11)', () => {
    it('enforces releaseId-only 04 input, revision re-sign, and local reopen SHA-256 verification', () => {
      expect(
        Stage04ControlledRenderInputSchema.safeParse({
          draftId: 'drf_alpha_001',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          releaseId: 'rel_alpha_visible_001',
          threeFieldValueDigest: SHA_A,
          approvedFields: {
            serviceName: 'AI 商机查证试点服务',
            requiredInputs: ['脱敏报价单', '范围确认清单'],
            deliverableScope: '内部审阅版品牌一页纸',
          },
          evidenceVersion: 2,
          policyEpoch: 2,
          rawOpportunitySourceAttached: false,
          rawEvidenceExcerptsAttached: false,
          stage04ReadOnlyBoundary: true,
          requestedByActorId: 'reviewer_b',
          requestedAt: '2026-12-28T00:05:00.000Z',
        }).success,
      ).toBe(true);

      // Reject attaching raw 03 opportunity source (#11)
      expect(
        Stage04ControlledRenderInputSchema.safeParse({
          draftId: 'drf_alpha_002',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          releaseId: 'rel_alpha_visible_001',
          threeFieldValueDigest: SHA_A,
          approvedFields: {
            serviceName: '服务',
            requiredInputs: ['输入'],
            deliverableScope: '范围',
          },
          evidenceVersion: 2,
          policyEpoch: 2,
          rawOpportunitySourceAttached: true,
          rawEvidenceExcerptsAttached: false,
          stage04ReadOnlyBoundary: true,
          requestedByActorId: 'reviewer_b',
          requestedAt: '2026-12-28T00:05:00.000Z',
        }).success,
      ).toBe(false);

      expect(
        DeliverableDraftRecordSchema.safeParse({
          draftId: 'drf_alpha_001',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          releaseId: 'rel_alpha_visible_001',
          artifactId: 'art_alpha_visible_001',
          version: 1,
          status: 'draft_pending_review',
          title: '品牌一页纸（内部审阅）',
          sections: [
            {
              sectionKey: 'service_overview',
              heading: '服务概览',
              bodyMarkdown: '基于放行三字段生成',
            },
          ],
          renderedSha256: SHA_A,
          evidenceVersion: 2,
          policyEpoch: 2,
          externalDistributionForbidden: true,
          returnReason: null,
          reviewerActorId: 'reviewer_b',
          createdAt: '2026-12-28T00:05:00.000Z',
          updatedAt: '2026-12-28T00:05:00.000Z',
        }).success,
      ).toBe(true);

      expect(
        DeliverableReturnForRevisionSchema.safeParse({
          draftId: 'drf_alpha_001',
          releaseId: 'rel_alpha_visible_001',
          reviewerActorId: 'reviewer_b',
          returnReason: '交付边界需明确不包含对外承诺并发指标',
          requiredChanges: ['补充内部评审水印'],
          invalidatesPriorApproval: true,
          requiresFreshResign: true,
          ifMatchVersion: 1,
          returnedAt: '2026-12-28T00:06:00.000Z',
        }).success,
      ).toBe(true);

      // Local reopen digest mismatch cannot claim verified=true
      expect(
        LocalFileReopenVerificationSchema.safeParse({
          artifactId: 'art_alpha_visible_001',
          releaseId: 'rel_alpha_visible_001',
          serverReleaseReceiptId: 'rcpt_dl_001',
          serverReleasedSha256: SHA_A,
          reopenedLocalSha256: SHA_B,
          reopenedByteLength: 4096,
          serverReceiptOnlyDoesNotProveLocalSave: true,
          verified: true,
          verifiedAt: '2026-12-28T00:07:00.000Z',
        }).success,
      ).toBe(false);
    });
  });

  describe('contracts/daily-incidents.ts (US-140..142, US-150..152)', () => {
    it('enforces manual-only daily brief, recurrence linking, and new-failure closure conflict', () => {
      expect(
        DailyBriefSnapshotSchema.safeParse({
          briefId: 'brf_20261228_am',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          period: 'morning',
          businessDate: '2026-12-28',
          triggeredByActorId: 'approver_a',
          manualOnly: true,
          autoScheduleEnabled: false,
          autoDispatchEnabled: false,
          readOnlyCheck: true,
          policyEpoch: 1,
          controlEpoch: 1,
          items: [
            {
              itemKey: 'pending_opp_alpha',
              category: 'pending_approval',
              severity: 'warn',
              title: '商机 A 待补买单人签字',
              summary: '只读核查摘要',
              deepLinkHref: '/opportunities/opp_alpha_001',
            },
          ],
          generatedAt: '2026-12-28T01:00:00.000Z',
        }).success,
      ).toBe(true);

      // Closing incident when latestFailureAt > recoveryVerifiedAt MUST fail (US-152)
      expect(
        IncidentCycleSchema.safeParse({
          incidentCycleId: 'inc_pg_001',
          tenantId: 'tenant_synth_001',
          cycleKey: 'pg_pool:timeout:cycle-1',
          fingerprint: 'fp_pg_timeout',
          cycleNumber: 1,
          previousClosedCycleId: null,
          status: 'closed_verified',
          mergedAlertCount: 7,
          sourceAlertIds: ['alt_01', 'alt_02'],
          diagnosticsReadOnly: true,
          escalatedToRole: 'sme_owner',
          latestFailureAt: '2026-12-28T01:10:00.000Z',
          recoveryVerifiedAt: '2026-12-28T01:05:00.000Z',
          closedAt: '2026-12-28T01:11:00.000Z',
          openedAt: '2026-12-28T01:00:00.000Z',
        }).success,
      ).toBe(false);

      // Recurrence cycleNumber > 1 without previousClosedCycleId MUST fail
      expect(
        IncidentCycleSchema.safeParse({
          incidentCycleId: 'inc_pg_002',
          tenantId: 'tenant_synth_001',
          cycleKey: 'pg_pool:timeout:cycle-2',
          fingerprint: 'fp_pg_timeout',
          cycleNumber: 2,
          previousClosedCycleId: null,
          status: 'open',
          mergedAlertCount: 6,
          sourceAlertIds: ['alt_08'],
          diagnosticsReadOnly: true,
          escalatedToRole: null,
          latestFailureAt: '2026-12-28T02:00:00.000Z',
          recoveryVerifiedAt: null,
          closedAt: null,
          openedAt: '2026-12-28T02:00:00.000Z',
        }).success,
      ).toBe(false);

      expect(
        IncidentCloseAttemptSchema.safeParse({
          incidentCycleId: 'inc_pg_001',
          actorId: 'approver_a',
          expectedLatestFailureAt: '2026-12-28T01:00:00.000Z',
          actualLatestFailureAt: '2026-12-28T01:06:00.000Z',
          recoveryCheckPassedAt: '2026-12-28T01:05:00.000Z',
          diagnosticsReadOnly: true,
        }).success,
      ).toBe(false);
    });
  });

  describe('contracts/reconciliation.ts (US-138..139 & unknown-cost separation)', () => {
    it('enforces strict separation between known spend and unknown-cost upper bounds', () => {
      expect(
        DedupedLogicalUsageItemSchema.safeParse({
          entryId: 'rec_item_001',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          logicalDelegationId: 'dlg_0001',
          displayName: '商机 A 证据摘要',
          executionMode: 'byok',
          mergedMirrorKeys: ['mir_a', 'mir_b', 'rcpt_official_1'],
          officialReceiptId: 'rcpt_official_1',
          countedQuantity: 1,
          reservedCents: 300,
          actualPaidCents: 240,
          refundCents: 20,
          unknownCostUpperBoundCents: null,
          coverageGapCents: 0,
          costClassification: 'settled_known',
          reconciledByActorId: 'approver_a',
          reconciledAt: '2026-12-28T00:10:00.000Z',
        }).success,
      ).toBe(true);

      // Mixing actualPaidCents into pending_remote_unknown MUST fail
      expect(
        DedupedLogicalUsageItemSchema.safeParse({
          entryId: 'rec_item_002',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          logicalDelegationId: 'dlg_0002',
          displayName: '商机 A 证据摘要',
          executionMode: 'byok',
          mergedMirrorKeys: ['mir_c'],
          officialReceiptId: null,
          countedQuantity: 1,
          reservedCents: 500,
          actualPaidCents: 500,
          refundCents: 0,
          unknownCostUpperBoundCents: 800,
          coverageGapCents: 300,
          costClassification: 'pending_remote_unknown',
          reconciledByActorId: null,
          reconciledAt: null,
        }).success,
      ).toBe(false);

      expect(
        ReconciliationSummarySchema.safeParse({
          tenantId: 'tenant_synth_001',
          periodLabel: '2026-12',
          rawMirrorRecordCount: 5,
          dedupedLogicalItemCount: 3,
          totalActualPaidCents: 1000,
          totalRefundCents: 100,
          netKnownSpendCents: 900,
          totalCoverageGapCents: 50,
          unknownCostItemCount: 1,
          unknownCostUpperBoundTotalCents: 800,
          unknownStrictlySeparatedFromKnown: true,
          sameNameDistinctIdPreserved: true,
          generatedAt: '2026-12-28T00:10:00.000Z',
        }).success,
      ).toBe(true);
    });
  });

  describe('contracts/devices-recovery.ts (F06, F08, US-044..045, 048..049, 102, 106)', () => {
    it('enforces HTTPS for non-loopback device trust, epoch bump on unbind, dual-device conflict, and out-of-snapshot recoveryId', () => {
      // Non-loopback plain HTTP MUST fail F06
      expect(
        DeviceTrustSessionSchema.safeParse({
          deviceTrustId: 'devt_iphone_01',
          tenantId: 'tenant_synth_001',
          actorId: 'approver_a',
          sessionId: 'sess_iphone_001',
          deviceId: 'iphone_15_pro',
          deviceKind: 'iphone_safari',
          deviceLabel: 'Operator iPhone',
          originUrl: 'http://198.51.100.50:3000',
          httpsRequiredForNonLoopback: true,
          independentIdentityVerified: true,
          trustStatus: 'trusted',
          controlEpochAtBind: 2,
          controlEpochAtRevoke: null,
          deepLinksRejectedAfterUnbind: true,
          clientCacheClearedOnUnbind: true,
          boundAt: '2026-12-28T00:00:00.000Z',
          unboundAt: null,
        }).success,
      ).toBe(false);

      // Valid HTTPS unbound device with bumped controlEpoch
      expect(
        DeviceTrustSessionSchema.safeParse({
          deviceTrustId: 'devt_iphone_01',
          tenantId: 'tenant_synth_001',
          actorId: 'approver_a',
          sessionId: 'sess_iphone_001',
          deviceId: 'iphone_15_pro',
          deviceKind: 'iphone_safari',
          deviceLabel: 'Operator iPhone',
          originUrl: 'https://harness.lan.internal',
          httpsRequiredForNonLoopback: true,
          independentIdentityVerified: true,
          trustStatus: 'unbound_revoked',
          controlEpochAtBind: 2,
          controlEpochAtRevoke: 3,
          deepLinksRejectedAfterUnbind: true,
          clientCacheClearedOnUnbind: true,
          boundAt: '2026-12-28T00:00:00.000Z',
          unboundAt: '2026-12-28T00:05:00.000Z',
        }).success,
      ).toBe(true);

      expect(
        DualDeviceReviewConflictSchema.safeParse({
          resourceType: 'deliverable_draft',
          resourceId: 'drf_alpha_001',
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          winnerDeviceId: 'macos_host_01',
          loserDeviceId: 'iphone_15_pro',
          expectedIfMatchVersion: 1,
          committedNewVersion: 2,
          loserHttpStatus: 412,
          silentOverwritePrevented: true,
          detectedAt: '2026-12-28T00:06:00.000Z',
        }).success,
      ).toBe(true);

      // Same recoveryId as snapshot MUST fail (US-048 / US-106)
      expect(
        IsolatedRecoveryVerificationSchema.safeParse({
          recoveryId: 'rec_snap_001',
          snapshotRecoveryId: 'rec_snap_001',
          restoredDatabaseName: 'opcorbit_harness_recovery_iso',
          productionDatabaseUntouched: true,
          staleLeaseResurrectionRejected: true,
          staleFenceRejectedCount: 1,
          excludedPendingOrUnknownOpsCount: 1,
          excludedManualClosedOpsCount: 1,
          verifiedAt: '2026-12-28T00:08:00.000Z',
        }).success,
      ).toBe(false);

      expect(
        VerificationGateSummarySchema.safeParse({
          milestone: 'M5b',
          totalMainnetStories: 102,
          verifiedMainnetStories: 102,
          totalTrackedStories: 164,
          verifiedTotalStories: 164,
          g01SandboxEscapes: 0,
          g02BlockRatePercent: 100,
          c01T0ToT1P95Ms: 10.08,
          gitleaksFindings: 0,
          dualDeviceMacAndIosVerified: true,
          generatedAt: '2026-12-28T00:09:00.000Z',
        }).success,
      ).toBe(true);
    });
  });

  describe('Wave 2 Drizzle Schema & 0001_w2_mainnet_102.sql Integrity', () => {
    it('exports all 9 new Drizzle tables (28 total) and declares idempotent SQL DDL', () => {
      const w2Tables = [
        'bots',
        'agent_revisions',
        'deliverable_drafts',
        'reconciliation_entries',
        'daily_briefs',
        'incident_cycles',
        'device_trust_sessions',
        'conversation_messages',
        'eval_runs',
      ];
      expect(Object.keys(dbSchema).length).toBeGreaterThanOrEqual(28);

      const sqlText = fs.readFileSync(
        path.join(ROOT_DIR, 'db/migrations/0001_w2_mainnet_102.sql'),
        'utf8',
      );
      for (const tbl of w2Tables) {
        expect(sqlText).toContain(`CREATE TABLE IF NOT EXISTS ${tbl}`);
      }
      expect(sqlText).toContain('BEGIN;');
      expect(sqlText).toContain('COMMIT;');
      expect(sqlText).not.toMatch(/DROP\s+TABLE/i);
    });
  });
});
