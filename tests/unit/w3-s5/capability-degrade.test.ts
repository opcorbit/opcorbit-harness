import { describe, expect, it } from 'vitest';
import { ExtendedLifecycleOptRecordSchema } from '@contracts/extended-w3';
import {
  CapabilityDegradeDomainError,
  applyManualToolEvidenceBackfill,
  buildMultiToolCapabilityInventory,
  evaluateNearQuotaManualDegrade,
  executeManualDegradedAction,
  inspectManualDegradeView,
  previewOrApplyQuotaRecovery,
  separateGrokAccountingAndCapabilities,
} from '@/delegation/common/capability-degrade';

const TENANT = 'tenant_synth_001';
const PROJECT = 'proj_synth_pilot_a';
const ACTOR = 'single_sme_owner';

describe('Wave 3 Slot 5 — Grok Separation, Multi-Tool Inventory & Near-Quota Manual Degrade (US-157, US-161, US-162)', () => {
  describe('US-161: Grok accounting & capability separation', () => {
    it('isolates Grok from BYOK/BYOS/N1X, forbids same-name/timestamp cross-inference, excludes connection events from chat/billing, and deduplicates mirrors', () => {
      const sameTimestamp = '2026-12-27T10:00:00.000Z';
      const result = separateGrokAccountingAndCapabilities({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        syntheticOnly: true,
        events: [
          // Same displayName + identical timestamp across Bot, CLI, API WITHOUT verifiableCorrelationId -> ZERO cross-inference!
          {
            eventId: 'ev_bot_unlinked',
            mirrorKey: 'm_bot_1',
            role: 'grok_bot',
            displayName: 'Grok 助手',
            originApp: 'Feishu',
            receivingTool: 'Grok Bot',
            knownModel: 'grok-4',
            verifiableCorrelationId: null,
            costKnown: false,
            costCents: null,
            observedAt: sameTimestamp,
          },
          // Mirror duplicate of ev_bot_unlinked -> MUST NOT inflate botChatCount!
          {
            eventId: 'ev_bot_unlinked',
            mirrorKey: 'm_bot_1_mirror',
            role: 'grok_bot',
            displayName: 'Grok 助手',
            originApp: 'Feishu',
            receivingTool: 'Grok Bot',
            knownModel: 'grok-4',
            verifiableCorrelationId: null,
            costKnown: false,
            costCents: null,
            observedAt: sameTimestamp,
          },
          {
            eventId: 'ev_cli_unlinked',
            mirrorKey: 'm_cli_1',
            role: 'grok_cli',
            displayName: 'Grok 助手',
            originApp: 'Terminal',
            receivingTool: 'Grok CLI',
            knownModel: 'grok-4-code',
            verifiableCorrelationId: null,
            costKnown: false,
            costCents: null,
            observedAt: sameTimestamp,
          },
          {
            eventId: 'ev_api_unlinked',
            mirrorKey: 'm_api_1',
            role: 'grok_api',
            displayName: 'Grok 助手',
            originApp: 'Worker',
            receivingTool: 'Grok Model API',
            knownModel: 'grok-4.7',
            verifiableCorrelationId: null,
            costKnown: true,
            costCents: 180,
            currency: 'USD',
            observedAt: sameTimestamp,
          },
          // Explicitly correlated pair WITH verifiableCorrelationId -> forms 1 verified group
          {
            eventId: 'ev_bot_linked',
            mirrorKey: 'm_bot_linked',
            role: 'grok_bot',
            displayName: 'Grok 协同',
            originApp: 'OpcOrbit',
            receivingTool: 'Grok Bot',
            knownModel: 'grok-4.7',
            verifiableCorrelationId: 'corr_trace_verified_9981',
            costKnown: false,
            costCents: null,
            observedAt: '2026-12-27T10:05:00.000Z',
          },
          {
            eventId: 'ev_api_linked',
            mirrorKey: 'm_api_linked',
            role: 'grok_api',
            displayName: 'Grok API',
            originApp: 'Grok Bot',
            receivingTool: 'Grok Model API',
            knownModel: 'grok-4.7',
            verifiableCorrelationId: 'corr_trace_verified_9981',
            costKnown: true,
            costCents: 240,
            currency: 'USD',
            observedAt: '2026-12-27T10:05:01.000Z',
          },
          // Connection event -> strictly serviceStatusEvents, NEVER chat or billing!
          {
            eventId: 'ev_conn_ws_01',
            mirrorKey: 'm_conn_1',
            role: 'grok_connection_event',
            displayName: 'Grok 助手',
            originApp: 'Grok Gateway',
            receivingTool: 'WebSocket Keepalive',
            knownModel: null,
            verifiableCorrelationId: 'corr_trace_verified_9981',
            costKnown: true,
            costCents: 999, // Must be ignored for connection status events!
            observedAt: sameTimestamp,
          },
        ],
        generatedAt: '2026-12-27T12:00:00.000Z',
      });

      expect(result.usId).toBe('US-161');
      expect(result.isolatedFromChannels).toEqual([
        'byok',
        'byos_internal_self_use',
        'n1x_vllm',
      ]);
      expect(result.crossChannelInferenceForbidden).toBe(true);
      expect(result.zeroCrossInferenceByNameOrTime).toBe(true);
      expect(result.connectionEventsExcludedFromChatAndBilling).toBe(true);
      expect(result.mirrorsNeverInflateCount).toBe(true);

      // Counts after deduplicating 1 mirror and excluding connection event
      expect(result.duplicateMirrorsCollapsed).toBe(1);
      expect(result.botChatCount).toBe(2);
      expect(result.cliInvocationCount).toBe(1);
      expect(result.apiCallCount).toBe(2);
      expect(result.serviceStatusEventCount).toBe(1);
      expect(result.billableEventCount).toBe(2);
      expect(result.knownGrokSpendCents).toBe(420); // 180 + 240, connection event 999 ignored!

      // ONLY the verifiableCorrelationId pair is grouped; the 3 same-name/same-time records stay uncorrelated!
      expect(result.correlatedGroups).toHaveLength(1);
      expect(result.correlatedGroups[0]!.verifiableCorrelationId).toBe(
        'corr_trace_verified_9981',
      );
      expect(result.correlatedGroups[0]!.eventIds).toEqual([
        'ev_api_linked',
        'ev_bot_linked',
      ]);
      expect(result.uncorrelatedEvents.map((e) => e.eventId).sort()).toEqual([
        'ev_api_unlinked',
        'ev_bot_unlinked',
        'ev_cli_unlinked',
      ]);

      expect(() => ExtendedLifecycleOptRecordSchema.parse(result.l2Record)).not.toThrow();
    });
  });

  describe('US-162: Multi-tool capability inventory', () => {
    const SHA_ALIGNED = 'a'.repeat(64);
    const SHA_MISMATCH = 'b'.repeat(64);

    it('tracks verified vs pending tools, aligns Claude Code reviews with Cursor changes by version, never activates connections, and never counts external edits as user speech', () => {
      const inv = buildMultiToolCapabilityInventory({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        syntheticOnly: true,
        tools: [
          {
            toolId: 'claude_code',
            toolName: 'Claude Code',
            vendor: 'Anthropic',
            evidenceDate: '2026-12-26T09:00:00.000Z',
            sourceRef: 'review_log_20261226',
            verifiableCapabilities: ['只读代码复核', '风险清单导出'],
            knownGaps: ['未接入自动合并'],
          },
          {
            toolId: 'cursor',
            toolName: 'Cursor',
            vendor: 'Anysphere',
            evidenceDate: '2026-12-26T09:30:00.000Z',
            sourceRef: 'git_diff_v12',
            verifiableCapabilities: ['工作区补丁生成'],
            knownGaps: ['无服务端计费直连'],
          },
          // 3 unverified tools -> MUST remain pending_verification
          {
            toolId: 'windsurf',
            toolName: 'Windsurf',
            vendor: 'Codeium',
          },
          {
            toolId: 'devin',
            toolName: 'Devin',
            vendor: 'Cognition',
          },
          {
            toolId: 'copilot_workspace',
            toolName: 'Copilot Workspace',
            vendor: 'GitHub',
          },
        ],
        versionArtifacts: [
          {
            toolId: 'claude_code',
            artifactKind: 'review_comment',
            targetVersion: 'v1.2.0',
            artifactSha256: SHA_ALIGNED,
            summary: '确认边界校验无遗漏',
            observedAt: '2026-12-26T10:00:00.000Z',
          },
          {
            toolId: 'cursor',
            artifactKind: 'code_change',
            targetVersion: 'v1.2.0',
            artifactSha256: SHA_ALIGNED,
            summary: '补齐边界校验补丁',
            observedAt: '2026-12-26T09:50:00.000Z',
          },
          {
            toolId: 'claude_code',
            artifactKind: 'review_comment',
            targetVersion: 'v1.3.0',
            artifactSha256: SHA_ALIGNED,
            summary: '旧版摘要复核',
            observedAt: '2026-12-27T10:00:00.000Z',
          },
          {
            toolId: 'cursor',
            artifactKind: 'code_change',
            targetVersion: 'v1.3.0',
            artifactSha256: SHA_MISMATCH,
            summary: '新版变更补丁',
            observedAt: '2026-12-27T10:10:00.000Z',
          },
        ],
        generatedAt: '2026-12-27T12:00:00.000Z',
      });

      expect(inv.usId).toBe('US-162');
      expect(inv.inventoryOnly).toBe(true);
      expect(inv.connectionsActivatedCount).toBe(0);
      expect(inv.executionCapabilitiesAddedCount).toBe(0);
      expect(inv.delegationsInitiated).toBe(0);
      expect(inv.externalChangesAndReviewsCountAsUserSpeech).toBe(false);
      expect(inv.userUtteranceCountDelta).toBe(0);
      expect(inv.verifiedCount).toBe(2);
      expect(inv.pendingVerificationCount).toBe(3);

      // Version comparison checks
      const v12 = inv.versionComparisons.find((v) => v.targetVersion === 'v1.2.0');
      expect(v12?.versionAligned).toBe(true);
      expect(v12?.countsAsUserUtterance).toBe(false);
      const v13 = inv.versionComparisons.find((v) => v.targetVersion === 'v1.3.0');
      expect(v13?.versionAligned).toBe(false);
      expect(v13?.mismatchReason).toContain('SHA-256');

      // Manual source backfill updates metadata while keeping connectionActivated=false
      const updated = applyManualToolEvidenceBackfill(inv, {
        tenantId: TENANT,
        actorId: ACTOR,
        toolId: 'windsurf',
        evidenceDate: '2026-12-27T13:00:00.000Z',
        sourceRef: 'manual_note_ws_01',
        verifiableCapabilities: ['本地单文件补全'],
        remainingGaps: ['未接入审批'],
      });
      expect(updated.verifiedCount).toBe(3);
      expect(updated.pendingVerificationCount).toBe(2);
      expect(updated.connectionsActivatedCount).toBe(0);
      expect(
        updated.entries.find((e) => e.toolId === 'windsurf')?.connectionActivated,
      ).toBe(false);

      expect(() => ExtendedLifecycleOptRecordSchema.parse(inv.l2Record)).not.toThrow();
    });

    it('rejects any attempt to activate a live connection via inventory registration', () => {
      expect(() =>
        buildMultiToolCapabilityInventory({
          tenantId: TENANT,
          projectId: PROJECT,
          actorId: ACTOR,
          syntheticOnly: true,
          tools: [
            {
              toolId: 'cursor',
              toolName: 'Cursor',
              vendor: 'Anysphere',
              attemptActivateConnection: true,
            },
          ],
        }),
      ).toThrowError(CapabilityDegradeDomainError);
    });
  });

  describe('US-157: Near-quota shared-bucket graceful downgrade to manual mode', () => {
    it('merges all aliases into one shared bucket, sets unsent actions = 0 once near-quota, keeps in-flight exposure locked, and guarantees zero retries/path-switch on manual view', () => {
      const evaluation = evaluateNearQuotaManualDegrade({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        payerEntity: 'OpcOrbit-CN-HQ',
        billingCycle: '2026-12',
        quotaBucketId: 'bucket_shared_byok_cn',
        currency: 'CNY',
        thresholdSource: 'org_policy_20pct_remaining',
        bucketLimitCents: 10000, // ¥100.00
        nearQuotaRemainingPctThreshold: 20,
        quotaKnown: true,
        tightenedManually: false,
        quotaUpdatedAt: '2026-12-27T15:00:00.000Z',
        aliasUsages: [
          {
            aliasId: 'alias_web_prod',
            aliasLabel: 'Web 别名',
            consumedCents: 5000,
            reservedInFlightCents: 500,
          },
          {
            aliasId: 'alias_cli_dev',
            aliasLabel: 'CLI 别名',
            consumedCents: 2500,
            reservedInFlightCents: 600,
          },
        ],
        inFlightActions: [
          {
            actionId: 'act_inflight_1',
            workItemId: 'wi_alpha_001',
            aliasId: 'alias_web_prod',
            reservedExposureCents: 500,
            actualSettledCents: null,
            status: 'in_flight_locked',
          },
          {
            actionId: 'act_inflight_2',
            workItemId: 'wi_alpha_002',
            aliasId: 'alias_cli_dev',
            reservedExposureCents: 600,
            actualSettledCents: null,
            status: 'in_flight_locked',
          },
        ],
        unsentActions: [
          {
            actionId: 'act_unsent_bg_summary',
            workItemId: 'wi_bg_01',
            title: '非必要背景摘要',
            essential: false,
            estimatedCostCents: 300,
            requiresQuota: true,
            originalPermissionGranted: true,
          },
          {
            actionId: 'act_unsent_followup',
            workItemId: 'wi_bg_02',
            title: '自动补充调研',
            essential: false,
            estimatedCostCents: 400,
            requiresQuota: true,
            originalPermissionGranted: false,
          },
        ],
        syntheticOnly: true,
        evaluatedAt: '2026-12-27T15:01:00.000Z',
      });

      // Shared bucket merged: 5000 + 2500 consumed + 1100 locked in-flight = 8600 -> 1400 remaining (14% <= 20%)!
      expect(evaluation.usId).toBe('US-157');
      expect(evaluation.allAliasesMergedIntoSharedBucket).toBe(true);
      expect(evaluation.mergedAliasIds).toEqual(['alias_cli_dev', 'alias_web_prod']);
      expect(evaluation.mergedConsumedCents).toBe(7500);
      expect(evaluation.inFlightExposureLockedCents).toBe(1100);
      expect(evaluation.knownRemainingCents).toBe(1400);
      expect(evaluation.remainingRatioPct).toBe(14);
      expect(evaluation.mode).toBe('manual_degraded');
      expect(evaluation.degradeTriggerReason).toBe('near_quota_threshold_reached');

      // Core invariants: unsent = 0 dispatched, in-flight stays strictly locked!
      expect(evaluation.unsentActionsDispatched).toBe(0);
      expect(evaluation.unsentNonEssentialDispatched).toBe(0);
      expect(evaluation.inFlightExposureRemainsLocked).toBe(true);
      expect(evaluation.inFlightExposureReleasedPrematurely).toBe(false);
      expect(evaluation.manualViewAutoRetriesTriggered).toBe(0);
      expect(evaluation.silentPathSwitchTriggered).toBe(false);

      // Pure read-only manual viewing triggers 0 retries & 0 path switches
      const view = inspectManualDegradeView(evaluation, ACTOR);
      expect(view.autoRetriesTriggered).toBe(0);
      expect(view.silentPathSwitchTriggered).toBe(false);
      expect(view.newCallsInitiated).toBe(0);
      expect(view.inFlightExposureLockedCents).toBe(1100);

      // Manual execution STILL enforces original permission and forbids silent path switch
      expect(() =>
        executeManualDegradedAction({
          evaluation,
          actionId: 'act_unsent_followup',
          actorId: ACTOR,
          originalPermissionGranted: false,
        }),
      ).toThrowError(/original action authorization/i);

      expect(() =>
        executeManualDegradedAction({
          evaluation,
          actionId: 'act_unsent_bg_summary',
          actorId: ACTOR,
          originalPermissionGranted: true,
          attemptSilentPathSwitch: true,
        }),
      ).toThrowError(/silent path switching/i);

      const okExec = executeManualDegradedAction({
        evaluation,
        actionId: 'act_unsent_bg_summary',
        actorId: ACTOR,
        originalPermissionGranted: true,
      });
      expect(okExec.originalPermissionVerified).toBe(true);
      expect(okExec.autoRetriesTriggered).toBe(0);
      expect(okExec.silentPathSwitchTriggered).toBe(false);

      // Recovery preview shows budget delta + authorization changes and refuses unconfirmed recovery
      const previewOnly = previewOrApplyQuotaRecovery(evaluation, {
        proposedBucketLimitCents: 20000,
        proposedQuotaKnown: true,
        authorizationChanges: ['仅恢复非敏感只读摘要'],
        explicitRecoveryConfirmed: false,
      });
      expect(previewOnly.budgetDeltaCents).toBe(10000);
      expect(previewOnly.recoveryApplied).toBe(false);
      expect(previewOnly.nextMode).toBe('manual_degraded');

      const applied = previewOrApplyQuotaRecovery(evaluation, {
        proposedBucketLimitCents: 20000,
        proposedQuotaKnown: true,
        authorizationChanges: ['恢复共享桶自动派发，保留在途锁定'],
        explicitRecoveryConfirmed: true,
      });
      expect(applied.recoveryApplied).toBe(true);
      expect(applied.nextMode).toBe('normal');
      expect(applied.inFlightExposureStillLockedCents).toBe(1100);

      expect(() => ExtendedLifecycleOptRecordSchema.parse(evaluation.l2Record)).not.toThrow();
    });

    it('fails closed when shared quota is unknown and blocks all quota-dependent actions', () => {
      const unknownEval = evaluateNearQuotaManualDegrade({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        payerEntity: 'OpcOrbit-CN-HQ',
        billingCycle: '2026-12',
        quotaBucketId: 'bucket_unknown',
        thresholdSource: 'provider_telemetry_timeout',
        bucketLimitCents: null,
        quotaKnown: false,
        quotaUpdatedAt: '2026-12-27T15:00:00.000Z',
        aliasUsages: [{ aliasId: 'alias_a', aliasLabel: '主别名', consumedCents: 0 }],
        unsentActions: [
          {
            actionId: 'act_dep_1',
            workItemId: 'wi_dep_1',
            title: '依赖额度的任务',
            essential: true,
            estimatedCostCents: 200,
            requiresQuota: true,
            originalPermissionGranted: true,
          },
        ],
        syntheticOnly: true,
      });

      expect(unknownEval.quotaKnown).toBe(false);
      expect(unknownEval.mode).toBe('manual_degraded');
      expect(unknownEval.degradeTriggerReason).toBe('quota_unknown_fail_closed');
      expect(unknownEval.quotaUnknownBlockedDependentActions).toBe(true);
      expect(unknownEval.unsentActionsDispatched).toBe(0);
      expect(unknownEval.affectedWorkItems[0]!.disposition).toBe(
        'blocked_quota_unknown',
      );
    });
  });
});
