import { hash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexDelegationAdapter } from '@/delegation/codex/adapter';
import {
  evaluateNearQuotaManualDegrade,
  executeManualDegradedAction,
  inspectManualDegradeView,
  type EvaluateQuotaDegradeInput,
} from '@/delegation/common/capability-degrade';
import { buildAgyExecArgs, buildCodexExecArgs, formatAgyStdinMessage } from '@/delegation/common/local-cli';
import { InvalidUpstreamProxyConfigError } from '@/delegation/common/egress-proxy';
import {
  cleanupIsolatedByosWorkspace,
  createIsolatedByosWorkspace,
  executeRealByosCliTransport,
  scrubByosEnvironment,
} from '@/delegation/common/protocol';

describe('quota degradation receipts', () => {
  it('reports unknown quota explicitly and keeps quota-dependent work blocked', () => {
    const now = '2026-12-28T01:35:00.000Z';
    const actorId = 'single_sme_owner';
    const input = {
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
    } satisfies EvaluateQuotaDegradeInput;
    const evaluation = evaluateNearQuotaManualDegrade(input);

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
      heldManualActionCount: 1,
      degradeTriggerReason: 'quota_unknown_fail_closed',
      autoRetriesTriggered: 0,
      newCallsInitiated: 0,
    });
    const blocked = evaluateNearQuotaManualDegrade({
      ...input, unsentActions: input.unsentActions.slice(0, 1),
    });
    expect(blocked.affectedWorkItems).toMatchObject([{ disposition: 'blocked_quota_unknown' }]);
    expect.soft(inspectManualDegradeView(blocked, actorId).heldManualActionCount).toBe(0);
    const params = { evaluation, actorId, originalPermissionGranted: true };
    expect(() => executeManualDegradedAction({ ...params, actionId: 'action_quota' }))
      .toThrow(expect.objectContaining({ code: 'MANUAL_ACTION_NOT_ELIGIBLE' }));
    expect(executeManualDegradedAction({ ...params, actionId: 'action_free' }))
      .toMatchObject({ executionMode: 'manual_single_step', autoRetriesTriggered: 0 });
  });
});

describe('official CLI upstream selection', () => {
  const invalid = 'http://127.0.0.1:080';
  const valid = 'http://127.0.0.1:8080';
  const request = {
    runId: 'run_proxy', tenantId: 'tenant_synth_001', actorId: 'single_sme_owner',
    prompt: '', deploymentProfile: 'byos_internal_self_use',
    allowOfficialCliRuntime: true, checkRevocationSync: () => ({ revoked: false }),
  } as const;
  beforeEach(() => {
    for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
      vi.stubEnv(key, undefined);
    }
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    { HTTPS_PROXY: invalid },
    { HTTPS_PROXY: invalid, HTTP_PROXY: valid },
    { HTTPS_PROXY: '', https_proxy: '   ', HTTP_PROXY: valid },
    { HTTPS_PROXY: '', https_proxy: '', HTTP_PROXY: invalid },
    { HTTP_PROXY: 'http://user@127.0.0.1:8080', http_proxy: valid },
    { http_proxy: invalid },
  ])('rejects the first configured proxy before the Codex runner (#%#)', async (sourceEnv) => {
    const transport = vi.fn(async () => { throw new Error('unexpected transport call'); });
    const adapter = new CodexDelegationAdapter({ transport });
    await expect(adapter.run({ ...request, sourceEnv })).rejects.toBeInstanceOf(InvalidUpstreamProxyConfigError);
    expect(transport).not.toHaveBeenCalled();
  });

  it('checks the host fallback only when no source proxy wins', async () => {
    vi.stubEnv('HTTPS_PROXY', invalid);
    vi.stubEnv('HTTP_PROXY', valid);
    const reached = new Error('runner reached');
    const transport = vi.fn(async () => { throw reached; });
    const adapter = new CodexDelegationAdapter({ transport });
    await expect(adapter.run({ ...request, sourceEnv: {} }))
      .rejects.toBeInstanceOf(InvalidUpstreamProxyConfigError);
    expect(transport).not.toHaveBeenCalled();
    await expect(adapter.run({ ...request, sourceEnv: { https_proxy: valid, HTTP_PROXY: invalid } }))
      .rejects.toBe(reached);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([{ HTTPS_PROXY: invalid }, { HTTPS_PROXY: invalid, HTTP_PROXY: valid }])(
    'keeps a rejected primary fail-closed through scrub and real transport (#%#)',
    async (sourceEnv) => {
      const cwd = createIsolatedByosWorkspace('codex');
      try {
        const { env } = scrubByosEnvironment(sourceEnv, cwd);
        expect(env.HTTPS_PROXY).toBeUndefined();
        const binaryPath = realpathSync(process.execPath);
        await expect(executeRealByosCliTransport({
          client: 'codex', binaryPath, args: ['--version'], cwd, hostRealHomeDir: cwd,
          binaryIdentity: {
            ...statSync(binaryPath), resolvedRealPath: binaryPath,
            sha256: hash('sha256', readFileSync(binaryPath)),
          },
          env: { ...env }, prompt: '', timeoutMs: 5000, allowOfficialCliRuntime: true,
          checkRevocationSync: request.checkRevocationSync,
        })).rejects.toBeInstanceOf(InvalidUpstreamProxyConfigError);
      } finally {
        cleanupIsolatedByosWorkspace(cwd);
      }
    },
  );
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
