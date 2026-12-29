import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgyByosDriver,
  INTERNAL_SELF_USE_NOTICE,
  adaptW0AChannelPolicyDecision,
  buildAgyAcpArgs,
  buildAgyStreamJsonArgs,
  formatAgyStreamJsonStdinMessage,
  resolveAgyModelSelection,
  type BucketConcurrencyLock,
  type SessionFence,
  type SessionFenceSnapshot,
} from '../src/index';
import {
  FIXTURE_PATHS,
  collectEvents,
  createAuthoritativeAgyAuthOptions,
  createValidAuthContext,
} from './helpers';

describe('R1-01 · AgyByosDriver', () => {
  it('constructs exact stream-json and ACP CLI arguments & model bucket metadata', () => {
    const gemini = resolveAgyModelSelection('gemini-4-neon', 'xhigh');
    expect(gemini).toEqual({
      modelId: 'gemini-4-neon',
      effort: 'xhigh',
      bucket: 'google_primary',
      requiresSerialBucketLock: false,
    });

    const opus = resolveAgyModelSelection('claude-opus-5-5', 'high');
    expect(opus).toEqual({
      modelId: 'claude-opus-5-5',
      effort: 'high',
      bucket: '3p',
      requiresSerialBucketLock: true,
    });

    expect(() => resolveAgyModelSelection('claude-opus-5-5', 'xhigh')).toThrowError(
      /not supported/i,
    );

    const streamArgs = buildAgyStreamJsonArgs({
      modelId: 'gemini-4-neon',
      effort: 'xhigh',
      timeoutMs: 45_000,
      sessionId: 'conv_resume_99',
    });
    expect(streamArgs).toContain('--input-format');
    expect(streamArgs).toContain('stream-json');
    expect(streamArgs).toContain('--output-format');
    expect(streamArgs).toContain('--conversation');
    expect(streamArgs).toContain('conv_resume_99');
    expect(streamArgs).toContain('--model');
    expect(streamArgs).toContain('gemini-4-neon');
    expect(streamArgs).toContain('--effort');
    expect(streamArgs).toContain('xhigh');
    expect(streamArgs.slice(-2)).toEqual(['-p', '']);

    const acpArgs = buildAgyAcpArgs({ addDirs: ['/tmp/work'] });
    expect(acpArgs.slice(0, 4)).toEqual([
      'acp',
      '--stdio',
      '--sandbox',
      '--process-per-session',
    ]);
    expect(acpArgs).toContain('--add-dir');
    expect(acpArgs).toContain('/tmp/work');

    const stdinLine = formatAgyStreamJsonStdinMessage('hello agy');
    expect(JSON.parse(stdinLine)).toEqual({
      event: 'user',
      message: { content: 'hello agy' },
    });
  });

  it('hard-blocks EVERY unauthorized or invalid ChannelPolicyDecision BEFORE spawning subprocess', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sentinel-'));
    const markerFile = path.join(tmpDir, 'OPCORBIT_FORBIDDEN_SPAWN_DETECTED.marker');
    const driver = new AgyByosDriver({
      binaryPath: FIXTURE_PATHS.spawnSentinel,
      ...createAuthoritativeAgyAuthOptions(),
    });
    const baseEnv = { ...process.env, TMPDIR: tmpDir };

    try {
      // 1. Missing authContext completely
      await expect(
        collectEvents(
          driver.runTurn({
            runId: 'run_unauth_1',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_AUTH_REQUIRED' });

      // 2. policyDecision.allowed = false
      await expect(
        collectEvents(
          driver.runTurn({
            runId: 'run_unauth_2',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: createValidAuthContext('agy', { allowed: false }),
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_POLICY_DENIED' });

      // 3. allowedProvider mismatch ('codex' token trying to invoke 'agy')
      await expect(
        collectEvents(
          driver.runTurn({
            runId: 'run_unauth_3',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: createValidAuthContext('codex'),
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_PROVIDER_MISMATCH' });

      // 4. switchModelVerified = false
      await expect(
        collectEvents(
          driver.runTurn({
            runId: 'run_unauth_4',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: createValidAuthContext('agy', { switchModelVerified: false }),
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_SWITCH_MODEL_NOT_VERIFIED' });

      // 5. Stale policyEpoch (< currentPolicyEpoch)
      await expect(
        collectEvents(
          driver.runTurn({
            runId: 'run_unauth_5',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: createValidAuthContext('agy', {
              policyEpoch: 4,
              currentPolicyEpoch: 5,
            }),
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_POLICY_EPOCH_STALE' });

      // 6. Read-only auditor escalation attempt
      await expect(
        collectEvents(
          driver.runTurn({
            runId: 'run_unauth_6',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: createValidAuthContext('agy', {
              actorRole: 'auditor_readonly',
            }),
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_FORBIDDEN_ROLE_CHANNEL_ESCALATION' });

      // 7. Preselect-only policy decision attempting execution
      await expect(
        collectEvents(
          driver.runTurn({
            runId: 'run_unauth_7',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: createValidAuthContext('agy', { action: 'preselect' }),
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_POLICY_DENIED' });

      // 8. Expired auth token
      await expect(
        collectEvents(
          driver.runTurn({
            runId: 'run_unauth_8',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: createValidAuthContext('agy', {
              expiresAt: new Date(Date.now() - 10_000).toISOString(),
            }),
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_TOKEN_EXPIRED' });

      // 9. W0-A adapted denied decision (zero-relaxation fallback)
      const adaptedDenied = adaptW0AChannelPolicyDecision({
        decision: {
          allowed: false,
          httpStatus: 403,
          code: 'BYOS_CHANNEL_EXECUTION_FORBIDDEN',
          message: 'W0-A denied agy rerun',
          rule: { client: 'agy', executionEnabled: false },
        },
        action: 'execute_rerun',
        policyEpoch: 5,
        controlEpoch: 3,
        switchModelVerified: true,
        actorRole: 'sme_owner',
      });
      const baseCtx = createValidAuthContext('agy');
      await expect(
        collectEvents(
          driver.runTurn({
            runId: 'run_unauth_9',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: {
              ...baseCtx,
              policyDecision: adaptedDenied,
            },
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_POLICY_DENIED' });

      // 10. resumeTurn without authContext -> blocked BEFORE spawn
      await expect(
        collectEvents(
          driver.resumeTurn({
            runId: 'run_unauth_resume_10',
            sessionId: 'agy_conv_1234',
            prompt: 'blocked resume',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_AUTH_REQUIRED' });

      // 11. P0-1 regression: missing policyEpochProvider or tokenSignatureVerifier on driver -> fail-closed (0 spawn)
      const driverMissingEpoch = new AgyByosDriver({
        binaryPath: FIXTURE_PATHS.spawnSentinel,
        tokenSignatureVerifier: () => true,
      });
      await expect(
        collectEvents(
          driverMissingEpoch.runTurn({
            runId: 'run_unauth_missing_epoch_provider',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: createValidAuthContext('agy'),
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_AUTH_REQUIRED' });

      const driverMissingVerifier = new AgyByosDriver({
        binaryPath: FIXTURE_PATHS.spawnSentinel,
        policyEpochProvider: () => ({ policyEpoch: 5, controlEpoch: 3 }),
      });
      await expect(
        collectEvents(
          driverMissingVerifier.runTurn({
            runId: 'run_unauth_missing_sig_verifier',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: createValidAuthContext('agy'),
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_AUTH_REQUIRED' });

      // 12. P0-1 regression: forged token signature or caller omitting currentPolicyEpoch cannot bypass authoritative epoch/signature checks
      const forgedCtx = createValidAuthContext('agy');
      await expect(
        collectEvents(
          driver.runTurn({
            runId: 'run_unauth_forged_sig',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: {
              ...forgedCtx,
              authToken: { ...forgedCtx.authToken, signature: 'sig_forged_bad' },
              currentPolicyEpoch: undefined,
              currentControlEpoch: undefined,
              verifyTokenSignature: undefined,
            },
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_TOKEN_INVALID' });

      const staleOmittedCtx = createValidAuthContext('agy', { policyEpoch: 4 });
      await expect(
        collectEvents(
          driver.runTurn({
            runId: 'run_unauth_stale_omitted_current',
            prompt: 'blocked',
            model: 'gemini-4-neon',
            sourceEnv: baseEnv,
            authContext: {
              ...staleOmittedCtx,
              currentPolicyEpoch: undefined,
              currentControlEpoch: undefined,
            },
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_CHANNEL_POLICY_EPOCH_STALE' });

      // 13. strictConstructorAuth rejects missing provider/verifier immediately at construction
      expect(
        () =>
          new AgyByosDriver({
            binaryPath: FIXTURE_PATHS.spawnSentinel,
            strictConstructorAuth: true,
          }),
      ).toThrowError(/authoritative policyEpochProvider and tokenSignatureVerifier/i);

      // Zero-spawn physical proof: sentinel marker MUST NOT exist!
      expect(fs.existsSync(markerFile)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('streams real subprocess stream-json events with fragmented UTF-8 chunks, resume, and scrubbed env', async () => {
    const driver = new AgyByosDriver({
      binaryPath: FIXTURE_PATHS.agy,
      ...createAuthoritativeAgyAuthOptions(),
    });
    const authContext = createValidAuthContext('agy');

    const events = await collectEvents(
      driver.runTurn({
        runId: 'run_agy_stream_1',
        prompt: 'SCENARIO:partial_chunks SCENARIO:verify_env_scrubbed',
        model: 'gemini-4-neon',
        agy: { protocol: 'stream-json', effort: 'xhigh' },
        authContext,
        sourceEnv: {
          ...process.env,
          OPENAI_API_KEY: 'synthetic-scrub-check-openai',
          ANTHROPIC_API_KEY: 'synthetic-scrub-check-anthropic',
          GEMINI_API_KEY: 'synthetic-scrub-check-gemini',
          DATABASE_URL: 'synthetic-scrub-check-db-url',
        },
      }),
    );

    const started = events.find((e) => e.type === 'session_started');
    expect(started?.type === 'session_started' && started.bucket).toBe('google_primary');
    expect(started?.type === 'session_started' && started.internalSelfUseNotice).toBe(
      INTERNAL_SELF_USE_NOTICE,
    );

    const deltas = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => (e.type === 'text_delta' ? e.delta : ''))
      .join('');
    expect(deltas).toBe('中文分片 ok(gemini-4-neon:xhigh:agy_conv_fresh_001)');

    expect(events.some((e) => e.type === 'tool_call')).toBe(true);
    expect(events.some((e) => e.type === 'tool_result')).toBe(true);
    expect(events.some((e) => e.type === 'reasoning_delta')).toBe(true);

    const completed = events.find((e) => e.type === 'turn_completed');
    expect(completed?.type).toBe('turn_completed');
    if (completed?.type === 'turn_completed') {
      expect(completed.sessionId).toBe('agy_conv_fresh_001');
      expect(completed.usage.inputTokens).toBe(120);
      expect(completed.usage.outputTokens).toBe(45);
      expect(completed.exitCode).toBe(0);
    }

    // Multi-turn resume via sessionId
    const resumedEvents = await collectEvents(
      driver.resumeTurn({
        runId: 'run_agy_resume_2',
        sessionId: 'agy_conv_fresh_001',
        prompt: 'Follow-up turn',
        model: 'gemini-4-neon',
        agy: { protocol: 'stream-json', effort: 'high' },
        authContext,
      }),
    );
    const resumedDone = resumedEvents.find((e) => e.type === 'turn_completed');
    expect(
      resumedDone?.type === 'turn_completed' && resumedDone.finalText,
    ).toContain('gemini-4-neon:high:agy_conv_fresh_001');
  });

  it('explicitly marks bucket="3p" for claude-opus-5-5 and acquires/releases serial bucket lock', async () => {
    const lockEvents: string[] = [];
    const serialLock: BucketConcurrencyLock = {
      async acquire(params) {
        lockEvents.push(`acquire:${params.bucket}:${params.modelId}`);
        return () => {
          lockEvents.push(`release:${params.bucket}:${params.modelId}`);
        };
      },
    };

    const driver = new AgyByosDriver({
      binaryPath: FIXTURE_PATHS.agy,
      requireBucketLockFor3p: true,
      ...createAuthoritativeAgyAuthOptions(),
    });
    const authContext = createValidAuthContext('agy');

    // Without lock when requireBucketLockFor3p=true -> fail-closed
    await expect(
      collectEvents(
        driver.runTurn({
          runId: 'run_opus_nolock',
          prompt: 'hi',
          model: 'claude-opus-5-5',
          agy: { effort: 'high' },
          authContext,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_AGY_BUCKET_LOCK_REQUIRED' });

    // With lock -> executes and annotates bucket='3p'
    const events = await collectEvents(
      driver.runTurn({
        runId: 'run_opus_locked',
        prompt: 'Audit contract',
        model: 'claude-opus-5-5',
        agy: { effort: 'high' },
        authContext,
        bucketLock: serialLock,
      }),
    );

    expect(lockEvents).toEqual([
      'acquire:3p:claude-opus-5-5',
      'release:3p:claude-opus-5-5',
    ]);
    const notice = events.find(
      (e) => e.type === 'notice' && e.code === 'AGY_3P_BUCKET_SERIAL_CONSTRAINT',
    );
    expect(notice).toBeDefined();
    const completed = events.find((e) => e.type === 'turn_completed');
    expect(completed?.type === 'turn_completed' && completed.bucket).toBe('3p');
  });

  it('runs real subprocess ACP (--stdio --sandbox --process-per-session) handshake, fragmented streaming, and resume', async () => {
    const driver = new AgyByosDriver({
      binaryPath: FIXTURE_PATHS.agy,
      defaultProtocol: 'acp',
      ...createAuthoritativeAgyAuthOptions(),
    });
    const authContext = createValidAuthContext('agy');

    const freshEvents = await collectEvents(
      driver.runTurn({
        runId: 'run_agy_acp_1',
        prompt: 'SCENARIO:partial_chunks inspect ACP',
        model: 'gemini-4-neon',
        agy: { protocol: 'acp', effort: 'xhigh' },
        authContext,
      }),
    );

    const started = freshEvents.find((e) => e.type === 'session_started');
    expect(started?.type === 'session_started' && started.protocol).toBe('acp');
    expect(started?.type === 'session_started' && started.sessionId).toBe(
      'acp_sess_created_101',
    );
    expect(freshEvents.some((e) => e.type === 'tool_call')).toBe(true);
    expect(freshEvents.some((e) => e.type === 'tool_result')).toBe(true);
    const done = freshEvents.find((e) => e.type === 'turn_completed');
    expect(done?.type === 'turn_completed' && done.finalText).toBe(
      '你好 ACP session=acp_sess_created_101 model=gemini-4-neon',
    );

    // ACP session/load resume
    const resumed = await collectEvents(
      driver.resumeTurn({
        runId: 'run_agy_acp_2',
        sessionId: 'acp_sess_created_101',
        prompt: 'Continue ACP session',
        model: 'claude-opus-5-5',
        agy: { protocol: 'acp', effort: 'high' },
        authContext,
      }),
    );
    const resumedDone = resumed.find((e) => e.type === 'turn_completed');
    expect(resumedDone?.type === 'turn_completed' && resumedDone.sessionId).toBe(
      'acp_sess_created_101',
    );
    expect(resumedDone?.type === 'turn_completed' && resumedDone.bucket).toBe('3p');
  });

  it('aborts hung subprocess immediately on SessionFence revocation and abortTurn()', async () => {
    const driver = new AgyByosDriver({
      binaryPath: FIXTURE_PATHS.agy,
      ...createAuthoritativeAgyAuthOptions(),
    });
    const authContext = createValidAuthContext('agy');

    let revoked = false;
    const listeners = new Set<(snap: SessionFenceSnapshot) => void>();
    const fence: SessionFence = {
      fenceId: 'fence_agy_test',
      checkSync: () => ({
        sessionId: 'sess_synth_001',
        fenceEpoch: 3,
        revoked,
        reason: revoked ? 'operator_stop' : undefined,
      }),
      onRevoke: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };

    const runPromise = collectEvents(
      driver.runTurn({
        runId: 'run_agy_fence_abort',
        prompt: 'SCENARIO:hang_timeout',
        model: 'gemini-4-neon',
        authContext,
        sessionFence: fence,
        timeoutMs: 10_000,
      }),
    );

    setTimeout(() => {
      revoked = true;
      for (const cb of listeners) {
        cb({
          sessionId: 'sess_synth_001',
          fenceEpoch: 4,
          revoked: true,
          reason: 'operator_stop',
        });
      }
    }, 80);

    await expect(runPromise).rejects.toMatchObject({
      code: 'ERR_SESSION_FENCE_REVOKED',
    });

    // Also verify explicit abortTurn() on ACP subprocess
    const acpHangAssertion = expect(
      collectEvents(
        driver.runTurn({
          runId: 'run_agy_acp_abort',
          prompt: 'SCENARIO:hang_timeout',
          model: 'gemini-4-neon',
          agy: { protocol: 'acp', effort: 'high' },
          authContext,
          timeoutMs: 10_000,
        }),
      ),
    ).rejects.toMatchObject({
      code: 'ERR_PROCESS_ABORTED',
    });

    await new Promise((r) => setTimeout(r, 120));
    const abortRes = await driver.abortTurn('run_agy_acp_abort', 'user_cancel_acp');
    expect(abortRes.aborted).toBe(true);
    await acpHangAssertion;
  });
});
