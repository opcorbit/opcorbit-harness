import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ExecutionAuditMetadataSchema,
  INTERNAL_SELF_USE_NOTICE,
} from '@contracts/identity';
import {
  AgyDelegationAdapter,
  ByosFallbackForbiddenError,
  ByosPolicyViolationError,
  CodexDelegationAdapter,
  scrubByosEnvironment,
  type ByosTransportRequest,
} from '@/delegation';

const DIRTY_ENV: Record<string, string | undefined> = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/testuser',
  LANG: 'en_US.UTF-8',
  OPENAI_API_KEY: 'dummy-openai-value',
  ANTHROPIC_API_KEY: 'dummy-anthropic-value',
  GEMINI_API_KEY: 'dummy-gemini-value',
  GOOGLE_API_KEY: 'dummy-google-value',
  DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/opcorbit',
  PGPASSWORD: 'dummy-pg-password',
  CUSTOM_SERVICE_SECRET: 'dummy-custom-secret',
};

describe('BYOS Delegation Protocol, Internal Self-Use First Mode & Enterprise Boundary (Roles S/G/C)', () => {
  it('scrubs paid API keys and database credentials from BYOS child environment (#10/#16/#17)', () => {
    const { env, strippedKeys } = scrubByosEnvironment(
      DIRTY_ENV,
      '/tmp/isolated-byos-test',
    );

    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.GOOGLE_API_KEY).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.PGPASSWORD).toBeUndefined();
    expect(env.CUSTOM_SERVICE_SECRET).toBeUndefined();
    expect(env.TMPDIR).toBe('/tmp/isolated-byos-test');
    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(strippedKeys).toEqual(
      expect.arrayContaining([
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'GEMINI_API_KEY',
        'DATABASE_URL',
        'PGPASSWORD',
      ]),
    );
  });

  it('blocks agy under zero-relaxation (0 spawn) and runs codex under byos_internal_self_use with structured JSON output, verbatim INTERNAL_SELF_USE_NOTICE, retryInterceptionGuaranteed=false, isolated workspace cleanup, and scrubbed env', async () => {
    const capturedRequests: ByosTransportRequest[] = [];
    const mockTransport = async (req: ByosTransportRequest) => {
      capturedRequests.push(req);
      // Verify workspace exists and is clean during execution
      expect(fs.existsSync(req.cwd)).toBe(true);
      expect(fs.readdirSync(req.cwd)).toHaveLength(0);
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: `${req.client}:completed` } })}\n${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } })}\n`,
        stderr: '',
        durationMs: 12,
      };
    };

    // Owner Mandate (e2022): agy fails closed with AGY_STRICT_SANDBOX_DISABLED and 0 spawn!
    const agy = new AgyDelegationAdapter({ transport: mockTransport });
    await expect(
      agy.run({
        runId: 'run_byos_agy_001',
        tenantId: 'tenant_internal_01',
        actorId: 'owner_primary_01',
        prompt: 'Draft internal analysis',
        deploymentProfile: 'byos_internal_self_use',
        sourceEnv: DIRTY_ENV,
        policyEpoch: 3,
        controlEpoch: 4,
      }),
    ).rejects.toThrow(/AGY_STRICT_SANDBOX_DISABLED/);
    expect(capturedRequests).toHaveLength(0);

    const codex = new CodexDelegationAdapter({ transport: mockTransport });
    const codexOutcome = await codex.run({
      runId: 'run_byos_codex_001',
      tenantId: 'tenant_internal_01',
      actorId: 'owner_primary_01',
      prompt: 'Run isolated codex task',
      deploymentProfile: 'byos_internal_self_use',
      sourceEnv: DIRTY_ENV,
      policyEpoch: 3,
      controlEpoch: 4,
    });

    expect(codexOutcome.kind).toBe('byos_execution_receipt');
    if (codexOutcome.kind === 'byos_execution_receipt') {
      expect(codexOutcome.client).toBe('codex');
      expect(codexOutcome.stdout).toBe('codex:completed');
      expect(codexOutcome.internalSelfUseNotice).toBe(INTERNAL_SELF_USE_NOTICE);
      expect(codexOutcome.retryInterceptionGuaranteed).toBe(false);
      expect(codexOutcome.externalCustomerDeliveryBlocked).toBe(true);
      expect(codexOutcome.fallbackAttempted).toBe(false);
      expect(codexOutcome.isolatedWorkDirCleaned).toBe(true);
      expect(fs.existsSync(codexOutcome.isolatedWorkDir)).toBe(false);
      expect(
        ExecutionAuditMetadataSchema.parse(codexOutcome.auditRecord),
      ).toBeTruthy();
      expect(codexOutcome.auditRecord.internalSelfUseNotice).toBe(
        INTERNAL_SELF_USE_NOTICE,
      );
      expect(codexOutcome.auditRecord.retryInterceptionSupported).toBe(false);
      expect(codexOutcome.auditRecord.externalCustomerDeliveryBlocked).toBe(true);
    }

    // D07: Standalone Codex adapter MUST reject plain-text non-JSON output (zero plain-text fallback!)
    const plainTextCodex = new CodexDelegationAdapter({
      transport: async () => ({
        exitCode: 0,
        stdout: 'plain text without structured turn.completed',
        stderr: '',
        durationMs: 5,
      }),
    });
    await expect(
      plainTextCodex.run({
        runId: 'run_byos_codex_plain',
        tenantId: 'tenant_internal_01',
        actorId: 'owner_primary_01',
        prompt: 'Plain text must fail',
        deploymentProfile: 'byos_internal_self_use',
      }),
    ).rejects.toBeInstanceOf(ByosPolicyViolationError);

    // Verify transport call received no paid API keys or DB credentials, and Codex ran --ephemeral
    expect(capturedRequests).toHaveLength(1);
    for (const req of capturedRequests) {
      expect(req.env.OPENAI_API_KEY).toBeUndefined();
      expect(req.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(req.env.GEMINI_API_KEY).toBeUndefined();
      expect(req.env.DATABASE_URL).toBeUndefined();
    }
    expect(capturedRequests[0]?.args).toContain('--ephemeral');
    expect(capturedRequests[0]?.env.CODEX_HOME).toContain('opcorbit-byos-codex-');
  });

  it('forbids cross-fallback between agy, codex, and paid API (#10/#16/#17)', async () => {
    const agy = new AgyDelegationAdapter({
      transport: async () => ({
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        durationMs: 1,
      }),
    });
    const codex = new CodexDelegationAdapter({
      transport: async () => ({
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        durationMs: 1,
      }),
    });

    await expect(
      agy.run({
        runId: 'run_fb_01',
        tenantId: 'tenant_internal_01',
        actorId: 'owner_primary_01',
        prompt: 'test',
        deploymentProfile: 'byos_internal_self_use',
        fallbackClient: 'codex',
      }),
    ).rejects.toBeInstanceOf(ByosFallbackForbiddenError);

    await expect(
      codex.run({
        runId: 'run_fb_02',
        tenantId: 'tenant_internal_01',
        actorId: 'owner_primary_01',
        prompt: 'test',
        deploymentProfile: 'byos_internal_self_use',
        fallbackClient: 'agy',
      }),
    ).rejects.toBeInstanceOf(ByosFallbackForbiddenError);

    await expect(
      codex.run({
        runId: 'run_fb_03',
        tenantId: 'tenant_internal_01',
        actorId: 'owner_primary_01',
        prompt: 'test',
        deploymentProfile: 'byos_internal_self_use',
        fallbackToPaidApi: true,
      }),
    ).rejects.toBeInstanceOf(ByosFallbackForbiddenError);
  });

  it('disables automatic delegation in enterprise_external mode with ZERO spawn and returns sanitized manual handoff draft (US-098)', async () => {
    let spawnCount = 0;
    const countingTransport = async () => {
      spawnCount += 1;
      return { exitCode: 0, stdout: 'should-not-run', stderr: '', durationMs: 1 };
    };

    const syntheticBearer = ['Bearer', 'eyJhbGciOiJIUzI1NiJ9.payload.sig'].join(' ');
    const syntheticDb = ['postgres://admin:secretpass', '@127.0.0.1:5432/prod'].join('');
    const promptWithSecrets = `Review report using ${syntheticBearer} and ${syntheticDb}`;

    const agy = new AgyDelegationAdapter({ transport: countingTransport });
    const draftAgy = await agy.run({
      runId: 'run_ent_001',
      tenantId: 'tenant_customer_01',
      actorId: 'operator_01',
      prompt: promptWithSecrets,
      deploymentProfile: 'enterprise_external',
    });

    const codex = new CodexDelegationAdapter({ transport: countingTransport });
    const draftCodex = await codex.run({
      runId: 'run_ent_002',
      tenantId: 'tenant_customer_01',
      actorId: 'operator_01',
      prompt: promptWithSecrets,
      deploymentProfile: 'enterprise_external',
    });

    expect(spawnCount).toBe(0);
    for (const draft of [draftAgy, draftCodex]) {
      expect(draft.kind).toBe('manual_handoff_draft');
      if (draft.kind === 'manual_handoff_draft') {
        expect(draft.spawnedProcess).toBe(false);
        expect(draft.handoffMode).toBe('manual_draft_only');
        expect(draft.redactedSecretCount).toBeGreaterThanOrEqual(2);
        expect(draft.sanitizedPrompt).not.toContain('secretpass');
        expect(draft.sanitizedPrompt).not.toContain('eyJhbGciOiJIUzI1NiJ9');
        expect(draft.sanitizedPrompt).toContain('[REDACTED_SECRET]');
      }
    }
  });
});
