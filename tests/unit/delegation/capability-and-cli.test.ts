import { describe, expect, it } from 'vitest';
import { CodexDelegationAdapter } from '@/delegation/codex/adapter';
import {
  evaluateNearQuotaManualDegrade,
  executeManualDegradedAction,
  inspectManualDegradeView,
} from '@/delegation/common/capability-degrade';
import { buildAgyExecArgs, buildCodexExecArgs, formatAgyStdinMessage } from '@/delegation/common/local-cli';
import { scrubByosEnvironment } from '@/delegation/common/protocol';

describe('quota degradation receipts', () => {
  it('reports unknown quota explicitly and keeps quota-dependent work blocked', () => {
    const now = '2026-12-28T01:35:00.000Z';
    const actorId = 'single_sme_owner';
    const evaluation = evaluateNearQuotaManualDegrade({
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      actorId,
      payerEntity: 'test',
      billingCycle: '2026-12',
      quotaBucketId: 'bucket_unknown',
      thresholdSource: 'fixture',
      bucketLimitCents: null,
      quotaUpdatedAt: now,
      evaluatedAt: now,
      syntheticOnly: true,
      aliasUsages: [{ aliasId: 'alias_test', aliasLabel: 'test', consumedCents: 0 }],
      unsentActions: [
        { actionId: 'action_quota', workItemId: 'work_quota', title: 'Billed', estimatedCostCents: 1 },
        { actionId: 'action_free', workItemId: 'work_free', title: 'Local', estimatedCostCents: 0, requiresQuota: false },
      ],
    });

    expect.soft(evaluation).toMatchObject({
      mode: 'manual_degraded',
      degradeTriggerReason: 'quota_unknown_fail_closed',
      unsentActionsDispatched: 0,
      silentPathSwitchTriggered: false,
      affectedWorkItems: [
        { disposition: 'blocked_quota_unknown', reason: expect.stringContaining('共享额度未知') },
        { disposition: 'held_manual_only', reason: expect.stringContaining('共享额度未知') },
      ],
    });
    expect.soft(inspectManualDegradeView(evaluation, actorId)).toMatchObject({
      degradeTriggerReason: 'quota_unknown_fail_closed',
      autoRetriesTriggered: 0,
      newCallsInitiated: 0,
    });
    const params = { evaluation, actorId, originalPermissionGranted: true };
    expect(() => executeManualDegradedAction({ ...params, actionId: 'action_quota' }))
      .toThrow(expect.objectContaining({ code: 'MANUAL_ACTION_NOT_ELIGIBLE' }));
    expect(executeManualDegradedAction({ ...params, actionId: 'action_free' }))
      .toMatchObject({ executionMode: 'manual_single_step', autoRetriesTriggered: 0 });
  });
});

describe('local CLI isolation', () => {
  it('keeps unrecognized model text out of argv and prompt text in stdin data', () => {
    const flagLikeText = '--unrecognized-option';
    expect(buildCodexExecArgs({ workDir: 'isolated', modelId: flagLikeText }))
      .toEqual(buildCodexExecArgs({ workDir: 'isolated' }));
    const stdin = formatAgyStdinMessage(flagLikeText);
    expect(JSON.parse(stdin)).toEqual({ event: 'user', message: { content: flagLikeText } });
  });

  it('rejects an invalid effort value at the argv boundary', () => {
    expect(() => Reflect.apply(buildAgyExecArgs, undefined, [{ effort: 'invalid' }]))
      .toThrow(/BYOS_CLI_EFFORT_INVALID/);
    expect(buildAgyExecArgs({ effort: 'medium' })).toContain('medium');
  });

  it('rejects environment overrides outside the explicitly supported keys', () => {
    expect(() => scrubByosEnvironment({}, 'isolated', { NODE_OPTIONS: '--no-warnings' }))
      .toThrow(/BYOS_ENV_OVERRIDE_FORBIDDEN/);
  });

  it('exposes a normalized version without trailing diagnostics', async () => {
    const adapter = new CodexDelegationAdapter({
      transport: async () => ({
        exitCode: 0, stdout: 'codex-cli 1.2.3\nfixture diagnostic', stderr: '', durationMs: 0,
      }),
    });
    await expect(adapter.probeCapability()).resolves.toMatchObject({
      available: true,
      versionOutput: 'codex-cli 1.2.3',
    });
  });

  it('returns a stable failure code when the transport throws', async () => {
    const adapter = new CodexDelegationAdapter({
      transport: async () => { throw new Error('fixture diagnostic'); },
    });
    await expect(adapter.probeCapability()).resolves.toMatchObject({
      available: false,
      versionOutput: 'VERSION_PROBE_FAILED',
    });
  });
});
