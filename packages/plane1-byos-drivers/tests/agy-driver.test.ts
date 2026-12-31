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
  parseAgyStreamJsonFrame,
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

  it('extracts nested init.model and cache_read_tokens while preserving legacy fields and rejecting invalid token counts', async () => {
    // 1. Nested agy 1.6.7 init.model & init.conversation_id + cache_read_tokens
    const initFrame = parseAgyStreamJsonFrame(
      JSON.stringify({
        event: 'init',
        init: { model: 'gemini-4-neon', conversation_id: 'agy_167_conv' },
      }),
    );
    expect(initFrame).toMatchObject({
      kind: 'session_started',
      sessionId: 'agy_167_conv',
      reportedModelId: 'gemini-4-neon',
    });

    const resultFrame = parseAgyStreamJsonFrame(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: 'BYOS_AGY_OK',
          usage: {
            input_tokens: 21048,
            output_tokens: 92,
            cache_read_tokens: 18000,
            thinking_tokens: 40,
            total_tokens: 21180,
          },
        },
      }),
    );
    expect(resultFrame.usage).toEqual({
      inputTokens: 21048,
      outputTokens: 92,
      cachedInputTokens: 18000,
      totalTokens: 21140,
    });

    // 2. Preserves explicit zero cache_read_tokens (not null)
    const zeroCacheFrame = parseAgyStreamJsonFrame(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: 'ok',
          usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0 },
        },
      }),
    );
    expect(zeroCacheFrame.usage?.cachedInputTokens).toBe(0);

    // 3. Legacy top-level model & legacy cached token aliases remain compatible
    const legacyInit = parseAgyStreamJsonFrame(
      JSON.stringify({
        event: 'session_started',
        conversation_id: 'agy_legacy_conv',
        model: 'gemini-4-neon',
      }),
    );
    expect(legacyInit).toMatchObject({
      sessionId: 'agy_legacy_conv',
      reportedModelId: 'gemini-4-neon',
    });

    for (const [key, expected] of [
      ['cached_input_tokens', 50],
      ['cache_read_input_tokens', 60],
      ['cachedInputTokens', 70],
    ] as const) {
      const legacyUsage = parseAgyStreamJsonFrame(
        JSON.stringify({
          event: 'result',
          result: {
            status: 'SUCCESS',
            response: 'ok',
            usage: { input_tokens: 200, output_tokens: 30, [key]: expected },
          },
        }),
      );
      expect(legacyUsage.usage?.cachedInputTokens).toBe(expected);
    }

    // 4. Explicit invalid token counts normalize to null without silent fallback
    for (const badVal of [-5, 3.14, '100']) {
      const invalidUsage = parseAgyStreamJsonFrame(
        JSON.stringify({
          event: 'result',
          result: {
            status: 'SUCCESS',
            response: 'ok',
            usage: {
              input_tokens: 200,
              output_tokens: 30,
              cache_read_tokens: badVal,
              cached_input_tokens: 99,
            },
          },
        }),
      );
      expect(invalidUsage.usage?.cachedInputTokens).toBeNull();
    }

    // 5. Real subprocess stream-json E2E through AgyByosDriver emits reportedModelId & cachedInputTokens
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-167-'));
    const fakeAgy167 = path.join(tmpDir, 'mock-agy-167.mjs');
    fs.writeFileSync(
      fakeAgy167,
      `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  const frames = [
    { event: 'init', init: { model: 'gemini-4-neon', conversation_id: 'agy_167_live' } },
    { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'BYOS_AGY_OK' } },
    { event: 'result', result: { status: 'SUCCESS', response: 'BYOS_AGY_OK', usage: { input_tokens: 21048, output_tokens: 92, cache_read_tokens: 18000, thinking_tokens: 40 } } },
  ];
  for (const f of frames) process.stdout.write(JSON.stringify(f) + '\\n');
  process.exit(0);
});
`,
      { mode: 0o755 },
    );
    try {
      const driver = new AgyByosDriver({
        binaryPath: fakeAgy167,
        ...createAuthoritativeAgyAuthOptions(),
      });
      const events = await collectEvents(
        driver.runTurn({
          runId: 'run_agy_167_compat',
          prompt: 'hi',
          model: 'gemini-4-neon',
          agy: { effort: 'high' },
          authContext: createValidAuthContext('agy'),
        }),
      );
      const started = events.find((e) => e.type === 'session_started');
      expect(started?.type === 'session_started' && started.reportedModelId).toBe('gemini-4-neon');
      const done = events.find((e) => e.type === 'turn_completed');
      expect(done?.type).toBe('turn_completed');
      if (done?.type === 'turn_completed') {
        expect(done.sessionId).toBe('agy_167_live');
        expect(done.reportedModelId).toBe('gemini-4-neon');
        expect(done.usage).toEqual({
          inputTokens: 21048,
          outputTokens: 92,
          cachedInputTokens: 18000,
          totalTokens: 21140,
        });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
