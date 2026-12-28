import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GROK_DEFAULT_ALLOWED_MODELS,
  GROK_DEFAULT_MODEL,
  GrokByosDriver,
  buildGrokExecArgs,
  type GrokModelRejectionRecord,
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
});
