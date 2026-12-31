import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ByosDriverRegistry,
  DriverCircuitBreaker,
  GROK_DEFAULT_ALLOWED_MODELS,
  GROK_DEFAULT_MODEL,
  GrokByosDriver,
  buildGrokExecArgs,
  parseGrokStreamJsonFrame,
  type GrokModelRejectionRecord,
  type ReasoningEffort,
} from '../src/index';
import { FIXTURE_PATHS, collectEvents } from './helpers';

describe('R1-03 · GrokByosDriver (Strict Whitelist Anti-Billing Hard Lock)', () => {
  it('defaults exclusively to grok-4.7 and builds exact -p --output-format stream-json -r args', () => {
    expect(GROK_DEFAULT_MODEL).toBe('grok-4.7');
    expect(GROK_DEFAULT_ALLOWED_MODELS).toEqual(['grok-4.7']);

    const freshArgs = buildGrokExecArgs({
      model: 'grok-4.7',
      effort: 'xhigh',
    });
    expect(freshArgs.slice(0, 5)).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--model',
      'grok-4.7',
    ]);
    expect(freshArgs).toContain('--reasoning-effort');
    expect(freshArgs).toContain('xhigh');
    expect(freshArgs).toContain('--sandbox');
    expect(freshArgs).toContain('enabled');
    expect(freshArgs).toContain('--permission-mode');
    expect(freshArgs).toContain('default');

    // Disabling sandbox must fail closed
    expect(() =>
      buildGrokExecArgs({ model: 'grok-4.7', sandboxProfile: 'disabled' }),
    ).toThrowError(/Disabling grok sandbox/i);

    const resumeArgs = buildGrokExecArgs({
      model: 'grok-4.7',
      sessionId: 'grok_sess_abc',
    });
    expect(resumeArgs.slice(0, 7)).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '-r',
      'grok_sess_abc',
      '--model',
      'grok-4.7',
    ]);
  });

  it('refuses third-party models even at constructor allowlist configuration level', () => {
    expect(
      () => new GrokByosDriver({ allowedModels: ['claude-opus-5-6'] }),
    ).toThrowError(/ERR_GROK_ALLOWLIST_VIOLATION|non-xAI/i);

    expect(
      () => new GrokByosDriver({ allowedModels: ['gpt-6.3-astra'] }),
    ).toThrowError(/non-xAI/i);

    expect(
      () => new GrokByosDriver({ allowedModels: ['gemini-4-neon'] }),
    ).toThrowError(/non-xAI/i);

    expect(() => new GrokByosDriver({ allowedModels: [] })).toThrowError();
  });

  it('hard-blocks third-party models, unknown IDs, and extraArgs --model/-m injection BEFORE spawn with ERR_GROK_MODEL_FORBIDDEN + structured log', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sentinel-'));
    const markerFile = path.join(tmpDir, 'OPCORBIT_FORBIDDEN_SPAWN_DETECTED.marker');
    const capturedLogs: GrokModelRejectionRecord[] = [];

    const driver = new GrokByosDriver({
      binaryPath: FIXTURE_PATHS.spawnSentinel,
      onModelRejected: (rec) => capturedLogs.push(rec),
    });
    const baseEnv = { ...process.env, TMPDIR: tmpDir };

    const forbiddenModels = [
      'claude-opus-5-6',
      'claude-opus-5-5',
      'gpt-6.3-astra',
      'gpt-5.3-codex',
      'gemini-4-neon',
      'grok-4.6',
      'default',
      'unknown-model-x',
      '',
    ];

    const forbiddenExtraArgsMatrix: readonly (readonly string[])[] = [
      ['--model', 'claude-opus-5-6'],
      ['--model=gpt-6.3-astra'],
      ['--MODEL=claude-opus-5-6'],
      ['-m', 'claude-opus-5-6'],
      ['-mgpt-6.3-astra'],
      ['-pm', 'gpt-6.3-astra'],
      ['--bedrock'],
      ['--output-format', 'plain'],
      ['--cwd', '/tmp/escape'],
      ['--cwd=/tmp/escape'],
      ['--sandbox', 'disabled'],
      ['--sandbox=disabled'],
      ['--permission-mode', 'bypassPermissions'],
      ['--permission-mode=dontAsk'],
      ['--always-approve'],
      ['--always-approve=true'],
      ['--auto-approve'],
      ['--yes'],
      ['-y'],
      ['-py'],
    ];

    try {
      for (let i = 0; i < forbiddenModels.length; i += 1) {
        await expect(
          collectEvents(
            driver.runTurn({
              runId: `grok_block_model_${i}`,
              prompt: 'Should never spawn',
              model: forbiddenModels[i],
              sourceEnv: baseEnv,
            }),
          ),
        ).rejects.toMatchObject({ code: 'ERR_GROK_MODEL_FORBIDDEN' });
      }

      for (let i = 0; i < forbiddenExtraArgsMatrix.length; i += 1) {
        await expect(
          collectEvents(
            driver.runTurn({
              runId: `grok_block_extra_${i}`,
              prompt: 'Should never spawn',
              model: 'grok-4.7',
              grok: { extraArgs: forbiddenExtraArgsMatrix[i] },
              sourceEnv: baseEnv,
            }),
          ),
        ).rejects.toMatchObject({ code: 'ERR_GROK_MODEL_FORBIDDEN' });
      }

      // Also verify resumeTurn hard-blocks third-party models and extraArgs injection
      await expect(
        collectEvents(
          driver.resumeTurn({
            runId: 'grok_resume_block_1',
            sessionId: 'grok_sess_001',
            prompt: 'Should never spawn on resume',
            model: 'claude-opus-5-6',
            sourceEnv: baseEnv,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_GROK_MODEL_FORBIDDEN' });

      await expect(
        collectEvents(
          driver.resumeTurn({
            runId: 'grok_resume_block_2',
            sessionId: 'grok_sess_001',
            prompt: 'Should never spawn on resume extraArgs',
            model: 'grok-4.7',
            grok: { extraArgs: ['--model', 'gpt-6.3-astra'] },
            sourceEnv: baseEnv,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ERR_GROK_MODEL_FORBIDDEN' });

      // Verify structured rejection logs were recorded for EVERY attempt
      const expectedTotal =
        forbiddenModels.length + forbiddenExtraArgsMatrix.length + 2;
      expect(capturedLogs.length).toBe(expectedTotal);
      expect(driver.getRejectionLogs().length).toBe(expectedTotal);
      expect(capturedLogs.every((r) => r.code === 'ERR_GROK_MODEL_FORBIDDEN')).toBe(
        true,
      );
      expect(
        capturedLogs.some((r) => r.rejectionKind === 'third_party_model_blocked'),
      ).toBe(true);
      expect(
        capturedLogs.some((r) => r.rejectionKind === 'extra_args_model_injection'),
      ).toBe(true);

      // Zero-spawn physical proof!
      expect(fs.existsSync(markerFile)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts mid-stream if upstream ever reports a non-whitelisted model (defense-in-depth)', async () => {
    const capturedLogs: GrokModelRejectionRecord[] = [];
    const driver = new GrokByosDriver({
      binaryPath: FIXTURE_PATHS.grok,
      onModelRejected: (rec) => capturedLogs.push(rec),
    });

    await expect(
      collectEvents(
        driver.runTurn({
          runId: 'grok_upstream_swap',
          prompt: 'SCENARIO:upstream_forbidden_model',
          model: 'grok-4.7',
        }),
      ),
    ).rejects.toMatchObject({ code: 'ERR_GROK_MODEL_FORBIDDEN' });

    expect(
      capturedLogs.some(
        (r) =>
          r.rejectionKind === 'upstream_reported_forbidden_model' &&
          r.requestedModel === 'claude-opus-5-6',
      ),
    ).toBe(true);
  });

  it('runs real subprocess stream-json with fragmented UTF-8 chunks, resume -r, and scrubbed env', async () => {
    const driver = new GrokByosDriver({ binaryPath: FIXTURE_PATHS.grok });

    const events = await collectEvents(
      driver.runTurn({
        runId: 'grok_ok_1',
        prompt: 'SCENARIO:partial_chunks SCENARIO:verify_env_scrubbed',
        model: 'grok-4.7',
        grok: { effort: 'xhigh' },
        sourceEnv: {
          ...process.env,
          XAI_API_KEY: 'synthetic-scrub-check-xai',
          OPENAI_API_KEY: 'synthetic-scrub-check-openai',
          DATABASE_URL: 'synthetic-scrub-check-db-url',
        },
      }),
    );

    const deltas = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => (e.type === 'text_delta' ? e.delta : ''))
      .join('');
    expect(deltas).toBe('Grok白名单响应(grok-4.7:grok_sess_001)');
    expect(events.some((e) => e.type === 'tool_call')).toBe(true);
    expect(events.some((e) => e.type === 'tool_result')).toBe(true);

    const completed = events.find((e) => e.type === 'turn_completed');
    expect(completed?.type).toBe('turn_completed');
    if (completed?.type === 'turn_completed') {
      expect(completed.modelId).toBe('grok-4.7');
      expect(completed.sessionId).toBe('grok_sess_001');
      expect(completed.usage.inputTokens).toBe(88);
      expect(completed.usage.outputTokens).toBe(22);
    }

    // Resume via -r <sessionId>
    const resumed = await collectEvents(
      driver.resumeTurn({
        runId: 'grok_resume_2',
        sessionId: 'grok_sess_001',
        prompt: 'Second turn on grok-4.7',
        model: 'grok-4.7',
      }),
    );
    const resumedDone = resumed.find((e) => e.type === 'turn_completed');
    expect(resumedDone?.type === 'turn_completed' && resumedDone.finalText).toBe(
      'Grok白名单响应(grok-4.7:grok_sess_001)',
    );

    // Explicit abortTurn() terminates hung grok subprocess
    const hangAssertion = expect(
      collectEvents(
        driver.runTurn({
          runId: 'grok_abort_active',
          prompt: 'SCENARIO:hang_timeout',
          model: 'grok-4.7',
          timeoutMs: 10_000,
        }),
      ),
    ).rejects.toMatchObject({
      code: 'ERR_PROCESS_ABORTED',
    });
    await new Promise((r) => setTimeout(r, 100));
    const abortRes = await driver.abortTurn('grok_abort_active', 'user_stop');
    expect(abortRes.aborted).toBe(true);
    await hangAssertion;
  });

  it('handles grok 2.0.31 stream-json frames (user, thinking delta/completed, retry, partial assistant dedup, camelCase usage) without protocol error or circuit trips', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-2031-'));
    const fakeCli = path.join(tmpDir, 'mock-grok-2031.mjs');
    fs.writeFileSync(
      fakeCli,
      `#!/usr/bin/env node
const frames = [
  { type: 'system', subtype: 'init', apiKeySource: 'login', session_id: 'grok_2031_sess', model: 'grok-4.7', permissionMode: 'default' },
  { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Reply with exactly: BYOS_GROK_OK' }] }, session_id: 'grok_2031_sess' },
  { type: 'thinking', subtype: 'delta', text: 'Checking prompt...', session_id: 'grok_2031_sess', timestamp_ms: 1700000000001 },
  { type: 'thinking', subtype: 'completed', session_id: 'grok_2031_sess', timestamp_ms: 1700000000002 },
  { type: 'assistant', timestamp_ms: 1700000000003, session_id: 'grok_2031_sess', message: { role: 'assistant', content: [{ type: 'text', text: 'Draft' }] } },
  { type: 'retry', subtype: 'starting', attempt: 1, is_resume: false, session_id: 'grok_2031_sess' },
  { type: 'assistant', timestamp_ms: 1700000000004, session_id: 'grok_2031_sess', message: { role: 'assistant', content: [{ type: 'text', text: 'Step1 ' }] } },
  { type: 'assistant', model_call_id: 'mc_1', session_id: 'grok_2031_sess', message: { role: 'assistant', content: [{ type: 'text', text: 'Step1 ' }] } },
  { type: 'tool_call', subtype: 'started', call_id: 'tc_1', session_id: 'grok_2031_sess', tool_call: { name: 'read_file', arguments: {} } },
  { type: 'tool_call', subtype: 'completed', call_id: 'tc_1', session_id: 'grok_2031_sess', tool_call: { name: 'read_file', result: 'ok', is_error: false } },
  { type: 'assistant', timestamp_ms: 1700000000005, session_id: 'grok_2031_sess', message: { role: 'assistant', content: [{ type: 'text', text: 'BYOS_' }] } },
  { type: 'assistant', timestamp_ms: 1700000000006, session_id: 'grok_2031_sess', message: { role: 'assistant', content: [{ type: 'text', text: 'GROK_OK' }] } },
  { type: 'assistant', model_call_id: 'mc_2', session_id: 'grok_2031_sess', message: { role: 'assistant', content: [{ type: 'text', text: 'BYOS_GROK_OK' }] } },
  { type: 'result', subtype: 'success', is_error: false, session_id: 'grok_2031_sess', model: 'grok-4.7', result: 'BYOS_GROK_OK', usage: { inputTokens: 30, outputTokens: 7, cacheReadTokens: 60, cacheWriteTokens: 10, reasoningTokens: 3 } },
];
for (const frame of frames) process.stdout.write(JSON.stringify(frame) + '\\n');
process.exit(0);
`,
      { mode: 0o755 },
    );

    try {
      const breaker = new DriverCircuitBreaker({ failureThreshold: 3 });
      const registry = new ByosDriverRegistry({ circuitBreaker: breaker }).register(
        new GrokByosDriver({ binaryPath: fakeCli }),
      );

      for (let i = 0; i < 4; i += 1) {
        const outcome = await registry.runTurnWithFallbackDecision('grok', {
          runId: `grok_2031_ok_${i}`,
          prompt: 'Reply with exactly: BYOS_GROK_OK',
          model: 'grok-4.7',
          grok: { effort: 'high' },
        });
        expect(outcome.outcome).toBe('completed');
        if (outcome.outcome === 'completed') {
          const reasoning = outcome.events
            .filter((e) => e.type === 'reasoning_delta')
            .map((e) => (e.type === 'reasoning_delta' ? e.delta : ''))
            .join('');
          expect(reasoning).toBe('Checking prompt...');
          const textDeltas = outcome.events
            .filter((e) => e.type === 'text_delta')
            .map((e) => (e.type === 'text_delta' ? e.delta : ''))
            .join('');
          expect(textDeltas).toBe('DraftStep1 BYOS_GROK_OK');
          expect(outcome.terminalEvent.finalText).toBe('BYOS_GROK_OK');
          expect(outcome.terminalEvent.usage).toEqual({
            inputTokens: 30,
            outputTokens: 7,
            cachedInputTokens: 60,
            totalTokens: 37,
          });
        }
      }

      expect(registry.getCircuitState('grok')).toMatchObject({
        state: 'closed',
        totalFailures: 0,
        consecutiveFailures: 0,
      });

      // Verify zero-cache preservation & invalid usage normalization without silent fallback
      const zeroCache = parseGrokStreamJsonFrame(
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 },
        }),
      );
      expect(zeroCache.usage).toEqual({
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 0,
        totalTokens: 15,
      });

      const invalidCache = parseGrokStreamJsonFrame(
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: -5, cached_input_tokens: 99 },
        }),
      );
      expect(invalidCache.usage?.cachedInputTokens).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects dual-model shadowing in user/assistant frames, malformed user/thinking frames, post-terminal frames, and empty/invalid effort', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-neg-'));
    const markerFile = path.join(tmpDir, 'OPCORBIT_FORBIDDEN_SPAWN_DETECTED.marker');
    const makeFrameCli = (name: string, frames: readonly unknown[]) => {
      const p = path.join(tmpDir, name);
      fs.writeFileSync(
        p,
        `#!/usr/bin/env node\nfor (const f of ${JSON.stringify(frames)}) process.stdout.write(JSON.stringify(f) + '\\n');\nprocess.exit(0);\n`,
        { mode: 0o755 },
      );
      return p;
    };

    try {
      // 1. Dual-model shadowing in user & assistant frames -> 403 ERR_GROK_MODEL_FORBIDDEN
      for (const [label, frame] of [
        ['user_shadow', { type: 'user', model: 'grok-4.7', message: { role: 'user', model: 'claude-opus-5-6', content: [] } }],
        ['assistant_shadow', { type: 'assistant', model: 'grok-4.7', message: { role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'hi' }] } }],
      ] as const) {
        const logs: GrokModelRejectionRecord[] = [];
        const cli = makeFrameCli(`${label}.mjs`, [
          { type: 'system', subtype: 'init', session_id: 's1', model: 'grok-4.7' },
          frame,
        ]);
        const drv = new GrokByosDriver({ binaryPath: cli, onModelRejected: (r) => logs.push(r) });
        await expect(
          collectEvents(drv.runTurn({ runId: `run_${label}`, prompt: 'hi', model: 'grok-4.7' })),
        ).rejects.toMatchObject({ code: 'ERR_GROK_MODEL_FORBIDDEN' });
        expect(logs.some((r) => r.requestedModel === 'claude-opus-5-6')).toBe(true);
      }

      // 2. Malformed user & thinking frames -> 502 ERR_PROTOCOL_UNKNOWN_EVENT
      expect(() =>
        parseGrokStreamJsonFrame(JSON.stringify({ type: 'user', message: { role: 'assistant' } })),
      ).toThrowError(/Unexpected message\.role/);
      expect(() =>
        parseGrokStreamJsonFrame(JSON.stringify({ type: 'user', message: 'not-object' })),
      ).toThrowError(/Invalid "message" payload/);
      expect(() =>
        parseGrokStreamJsonFrame(JSON.stringify({ type: 'thinking', subtype: 'alien' })),
      ).toThrowError(/Unsupported grok stream-json thinking subtype/);

      // 3. Post-terminal frames (user / thinking completed / retry / system) -> 502 ERR_PROTOCOL_CONTRADICTORY_TERMINAL
      for (const [label, trailing] of [
        ['post_user', { type: 'user', message: { role: 'user', content: [] }, session_id: 's1' }],
        ['post_thinking', { type: 'thinking', subtype: 'completed', session_id: 's1' }],
        ['post_retry', { type: 'retry', subtype: 'starting', attempt: 1, session_id: 's1' }],
        ['post_system', { type: 'system', subtype: 'init', session_id: 's1', model: 'grok-4.7' }],
      ] as const) {
        const cli = makeFrameCli(`${label}.mjs`, [
          { type: 'system', subtype: 'init', session_id: 's1', model: 'grok-4.7' },
          { type: 'result', subtype: 'success', is_error: false, session_id: 's1', model: 'grok-4.7', result: 'ok' },
          trailing,
        ]);
        const drv = new GrokByosDriver({ binaryPath: cli });
        await expect(
          collectEvents(drv.runTurn({ runId: `run_${label}`, prompt: 'hi', model: 'grok-4.7' })),
        ).rejects.toMatchObject({ code: 'ERR_PROTOCOL_CONTRADICTORY_TERMINAL' });
      }

      // 4. Empty & invalid effort -> 422 ERR_REASONING_EFFORT_INVALID, 0 spawn, 0 circuit breaker trips
      const sentinelRegistry = new ByosDriverRegistry().register(
        new GrokByosDriver({ binaryPath: FIXTURE_PATHS.spawnSentinel }),
      );
      const baseEnv = { ...process.env, TMPDIR: tmpDir };
      for (const badEffort of ['', '   ', null, 'ultra', '--model']) {
        expect(() =>
          buildGrokExecArgs({ model: 'grok-4.7', effort: badEffort as unknown as ReasoningEffort }),
        ).toThrowError(/Invalid reasoning effort/);
        await expect(
          collectEvents(
            sentinelRegistry.runTurn('grok', {
              runId: `grok_bad_effort_${String(badEffort)}`,
              prompt: 'blocked',
              model: 'grok-4.7',
              grok: { effort: badEffort as unknown as ReasoningEffort },
              sourceEnv: baseEnv,
            }),
          ),
        ).rejects.toMatchObject({ code: 'ERR_REASONING_EFFORT_INVALID', httpStatus: 422 });
      }
      expect(fs.existsSync(markerFile)).toBe(false);
      expect(sentinelRegistry.getCircuitState('grok').totalFailures).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves multi-segment whole assistant frames, partial tail completion, stale finalText reset, and no-model_call_id duplicate whole echoes (PR27-N-01 & PR27-G-01)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-seg-'));
    const runFrames = async (
      name: string,
      frames: readonly unknown[],
      includePartialMessages?: boolean,
    ) => {
      const cli = path.join(tmpDir, `${name}.mjs`);
      fs.writeFileSync(
        cli,
        `#!/usr/bin/env node\nfor (const f of ${JSON.stringify(frames)}) process.stdout.write(JSON.stringify(f) + '\\n');\nprocess.exit(0);\n`,
        { mode: 0o755 },
      );
      const drv = new GrokByosDriver({ binaryPath: cli });
      const events = await collectEvents(
        drv.runTurn({
          runId: `run_${name}`,
          prompt: 'test',
          model: 'grok-4.7',
          grok: { includePartialMessages },
        }),
      );
      const deltas = events
        .filter((e) => e.type === 'text_delta')
        .map((e) => (e.type === 'text_delta' ? e.delta : ''))
        .join('');
      const done = events.find((e) => e.type === 'turn_completed');
      return {
        deltas,
        finalText: done?.type === 'turn_completed' ? done.finalText : null,
      };
    };

    try {
      // PR27-N-01 Path A: multi-segment whole-only assistant messages (includePartialMessages: false)
      const pathA = await runFrames(
        'multi_whole_no_partial',
        [
          { type: 'system', subtype: 'init', session_id: 's_a', model: 'grok-4.7' },
          { type: 'assistant', model_call_id: 'mc_1', session_id: 's_a', message: { role: 'assistant', content: [{ type: 'text', text: 'Step 1.' }] } },
          { type: 'tool_call', subtype: 'started', call_id: 'tc_1', session_id: 's_a', tool_call: { name: 'lookup', arguments: {} } },
          { type: 'tool_call', subtype: 'completed', call_id: 'tc_1', session_id: 's_a', tool_call: { name: 'lookup', result: '42', is_error: false } },
          { type: 'assistant', session_id: 's_a', message: { role: 'assistant', content: [{ type: 'text', text: 'Final answer: 42' }] } },
          { type: 'result', subtype: 'success', is_error: false, session_id: 's_a', model: 'grok-4.7', result: 'Final answer: 42' },
        ],
        false,
      );
      expect(pathA.deltas).toBe('Step 1.Final answer: 42');
      expect(pathA.finalText).toBe('Final answer: 42');

      // PR27-N-01 Path B: partial("Draft") -> retry -> whole("Recovered answer")
      const pathB = await runFrames('partial_retry_whole', [
        { type: 'system', subtype: 'init', session_id: 's_b', model: 'grok-4.7' },
        { type: 'assistant', timestamp_ms: 1700000000001, session_id: 's_b', message: { role: 'assistant', content: [{ type: 'text', text: 'Draft' }] } },
        { type: 'retry', subtype: 'starting', attempt: 1, session_id: 's_b' },
        { type: 'assistant', model_call_id: 'mc_2', session_id: 's_b', message: { role: 'assistant', content: [{ type: 'text', text: 'Recovered answer' }] } },
        { type: 'result', subtype: 'success', is_error: false, session_id: 's_b', model: 'grok-4.7', result: 'Recovered answer' },
      ]);
      expect(pathB.deltas).toBe('DraftRecovered answer');
      expect(pathB.finalText).toBe('Recovered answer');

      // PR27-N-01 Path C: partial("BYOS_") -> whole("BYOS_GROK_OK") completes missing tail without doubling
      const pathC = await runFrames('partial_tail_completion', [
        { type: 'system', subtype: 'init', session_id: 's_c', model: 'grok-4.7' },
        { type: 'assistant', timestamp_ms: 1700000000001, session_id: 's_c', message: { role: 'assistant', content: [{ type: 'text', text: 'BYOS_' }] } },
        { type: 'assistant', model_call_id: 'mc_3', session_id: 's_c', message: { role: 'assistant', content: [{ type: 'text', text: 'BYOS_GROK_OK' }] } },
        { type: 'result', subtype: 'success', is_error: false, session_id: 's_c', model: 'grok-4.7', result: 'BYOS_GROK_OK' },
      ]);
      expect(pathC.deltas).toBe('BYOS_GROK_OK');
      expect(pathC.finalText).toBe('BYOS_GROK_OK');

      // PR27-N-01 Path D: whole("Step 1.") -> tool_call -> partial("Step 2.") -> result without `result` field clears stale finalResponseText
      const pathD = await runFrames('stale_final_text_reset', [
        { type: 'system', subtype: 'init', session_id: 's_d', model: 'grok-4.7' },
        { type: 'assistant', model_call_id: 'mc_4', session_id: 's_d', message: { role: 'assistant', content: [{ type: 'text', text: 'Step 1.' }] } },
        { type: 'tool_call', subtype: 'started', call_id: 'tc_2', session_id: 's_d', tool_call: { name: 'check', arguments: {} } },
        { type: 'tool_call', subtype: 'completed', call_id: 'tc_2', session_id: 's_d', tool_call: { name: 'check', result: 'ok', is_error: false } },
        { type: 'assistant', timestamp_ms: 1700000000002, session_id: 's_d', message: { role: 'assistant', content: [{ type: 'text', text: 'Step 2.' }] } },
        { type: 'result', subtype: 'success', is_error: false, session_id: 's_d', model: 'grok-4.7' },
      ]);
      expect(pathD.deltas).toBe('Step 1.Step 2.');
      expect(pathD.finalText).toBe('Step 1.Step 2.');

      // PR27-G-01 Path 1: pre-tool whole assistant without model_call_id (same keys as chunk) does not double
      const g1Path1 = await runFrames('no_id_whole_before_tool', [
        { type: 'system', subtype: 'init', session_id: 's_g1', model: 'grok-4.7' },
        { type: 'assistant', timestamp_ms: 1700000000001, session_id: 's_g1', message: { role: 'assistant', content: [{ type: 'text', text: 'Listing' }] } },
        { type: 'assistant', timestamp_ms: 1700000000002, session_id: 's_g1', message: { role: 'assistant', content: [{ type: 'text', text: ' them.' }] } },
        { type: 'assistant', timestamp_ms: 1700000000003, session_id: 's_g1', message: { role: 'assistant', content: [{ type: 'text', text: 'Listing them.' }] } },
        { type: 'tool_call', subtype: 'started', call_id: 'tc_g1', session_id: 's_g1', tool_call: { name: 'ls', arguments: {} } },
        { type: 'tool_call', subtype: 'completed', call_id: 'tc_g1', session_id: 's_g1', tool_call: { name: 'ls', result: 'a.rs', is_error: false } },
        { type: 'assistant', timestamp_ms: 1700000000004, session_id: 's_g1', message: { role: 'assistant', content: [{ type: 'text', text: 'One file: a.rs' }] } },
        { type: 'assistant', session_id: 's_g1', message: { role: 'assistant', content: [{ type: 'text', text: 'One file: a.rs' }] } },
        { type: 'result', subtype: 'success', is_error: false, session_id: 's_g1', model: 'grok-4.7', result: 'Listing them.One file: a.rs' },
      ]);
      expect(g1Path1.deltas).toBe('Listing them.One file: a.rs');
      expect(g1Path1.finalText).toBe('Listing them.One file: a.rs');

      // PR27-G-01 Path 2: pre-retry held whole assistant without model_call_id does not produce DraftDraft
      const g1Path2 = await runFrames('no_id_whole_before_retry', [
        { type: 'system', subtype: 'init', session_id: 's_g2', model: 'grok-4.7' },
        { type: 'assistant', timestamp_ms: 1700000000001, session_id: 's_g2', message: { role: 'assistant', content: [{ type: 'text', text: 'Draft' }] } },
        { type: 'assistant', timestamp_ms: 1700000000002, session_id: 's_g2', message: { role: 'assistant', content: [{ type: 'text', text: 'Draft' }] } },
        { type: 'retry', subtype: 'starting', attempt: 1, session_id: 's_g2' },
        { type: 'assistant', session_id: 's_g2', message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }] } },
        { type: 'result', subtype: 'success', is_error: false, session_id: 's_g2', model: 'grok-4.7', result: 'OK' },
      ]);
      expect(g1Path2.deltas).toBe('DraftOK');
      expect(g1Path2.finalText).toBe('OK');

      // PR27-G-01 Path 3: consecutive identical single-token chunks "a" + "a" + whole_no_id("aa") + tool_call -> "aa" (0 dropped, 0 doubled)
      const g1Path3 = await runFrames('repeated_chunks_then_no_id_whole', [
        { type: 'system', subtype: 'init', session_id: 's_g3', model: 'grok-4.7' },
        { type: 'assistant', timestamp_ms: 1700000000001, session_id: 's_g3', message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } },
        { type: 'assistant', timestamp_ms: 1700000000002, session_id: 's_g3', message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } },
        { type: 'assistant', timestamp_ms: 1700000000003, session_id: 's_g3', message: { role: 'assistant', content: [{ type: 'text', text: 'aa' }] } },
        { type: 'tool_call', subtype: 'started', call_id: 'tc_g3', session_id: 's_g3', tool_call: { name: 'noop', arguments: {} } },
        { type: 'tool_call', subtype: 'completed', call_id: 'tc_g3', session_id: 's_g3', tool_call: { name: 'noop', result: 'ok', is_error: false } },
        { type: 'result', subtype: 'success', is_error: false, session_id: 's_g3', model: 'grok-4.7', result: 'aa' },
      ]);
      expect(g1Path3.deltas).toBe('aa');
      expect(g1Path3.finalText).toBe('aa');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
