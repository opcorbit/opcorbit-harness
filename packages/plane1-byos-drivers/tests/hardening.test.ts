import { spawnSync, type ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { getEventListeners } from 'node:events';
import { inspect } from 'node:util';
import { redactDriverDiagnostic } from '../src/errors';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  ByosDriverError,
  CodexByosDriver,
  DefaultProcessGroupController,
  DriverCircuitBreaker,
  GrokByosDriver,
  NdjsonLineFramer,
  assertCliVersionSupported,
  buildCodexExecArgs,
  createDefaultByosDriverRegistry,
  parseAgyStreamJsonFrame,
  parseCodexJsonlFrame,
  parseGrokStreamJsonFrame,
  probeBinaryVersion,
  spawnManagedSubprocess,
  validateChannelAuthorization,
} from '../src/index';
import { collectEvents, createAuthoritativeAgyAuthOptions, createValidAuthContext, FIXTURE_PATHS } from './helpers';

const root = mkdtempSync(join(tmpdir(), 'byos-hardening-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeBinary(script: string) {
  const directory = mkdtempSync(join(root, 'binary-'));
  const binaryPath = join(directory, 'cli');
  const marker = join(directory, 'pid');
  writeFileSync(binaryPath, `#!${process.execPath}
const { renameSync, writeFileSync } = require('node:fs');
writeFileSync(${JSON.stringify(marker + '.new')}, String(process.pid));
renameSync(${JSON.stringify(marker + '.new')}, ${JSON.stringify(marker)});
setTimeout(() => process.exit(1), 7_000).unref();
${script}
`, { mode: 0o700 });
  return { binaryPath, marker };
}

function settlesBeforeTimeout(pending: Promise<unknown>) {
  const timer = AbortSignal.timeout(2_000);
  return Promise.race([
    pending,
    new Promise((_, reject) => timer.addEventListener('abort', () => {
      reject(new Error('Subprocess remained pending after cancellation'));
    }, { once: true })),
  ]);
}

const turn = { runId: 'hardening', prompt: 'synthetic turn' };
const protocolFailure = {
  failureKind: 'malformed_json',
  errorCode: 'ERR_PROTOCOL_MALFORMED_JSON',
} as const;

function captureError(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('Expected operation to fail closed');
}

describe('version probe cancellation', () => {
  it('does not spawn a pre-cancelled low-level probe', async () => {
    const { binaryPath, marker } = makeBinary("console.log('grok 2.0.25');");
    await expect(probeBinaryVersion({
      binaryPath, driverId: 'grok', abortSignal: AbortSignal.abort(),
    })).rejects.toMatchObject({ code: 'ERR_PROCESS_ABORTED' });
    expect(existsSync(marker)).toBe(false);
  });

  it.each(['agy', 'codex', 'grok'] as const)('passes cancellation through %s health probes', async (id) => {
    const registry = createDefaultByosDriverRegistry({ [id]: { binaryPath: FIXTURE_PATHS[id] } });
    await expect(registry.healthCheck(id, { abortSignal: AbortSignal.abort() }))
      .rejects.toMatchObject({ code: 'ERR_PROCESS_ABORTED' });
    expect(registry.getCircuitState(id).totalFailures).toBe(0);
  });

  it.each(['stop', 'shutdown'] as const)('cancels a registry-owned probe on %s', async (action) => {
    const { binaryPath, marker } = makeBinary('setInterval(() => {}, 1_000);');
    const registry = createDefaultByosDriverRegistry({ grok: { binaryPath } });
    const outcome = registry.runTurnWithFallbackDecision('grok', turn);
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 2_000 });
    if (action === 'stop') {
      await expect(registry.abortTurn('grok', turn.runId)).resolves.toMatchObject({ aborted: true });
    } else {
      await registry.abortAll();
    }
    await expect(settlesBeforeTimeout(outcome)).resolves.toMatchObject({
      error: { code: 'ERR_PROCESS_ABORTED' },
    });
  });

  it('honors cancellation during managed subprocess registration', async () => {
    const { binaryPath } = makeBinary('setInterval(() => {}, 1_000);');
    const controller = new AbortController();
    const groups = new DefaultProcessGroupController();
    const driver = new GrokByosDriver({
      binaryPath,
      processGroupController: {
        registerProcess(params) {
          const handle = groups.registerProcess(params);
          controller.abort();
          return handle;
        },
        terminateRun: (id, reason) => groups.terminateRun(id, reason),
      },
    });
    const outcome = collectEvents(driver.runTurn({ ...turn, abortSignal: controller.signal }));
    await expect(settlesBeforeTimeout(outcome.catch((error: unknown) => error)))
      .resolves.toMatchObject({ code: 'ERR_PROCESS_ABORTED' });
    await vi.waitFor(() => expect(groups.getActiveCount()).toBe(0));
  });

  it.each(['version', 'resume help'] as const)('interrupts a pending %s probe and kills the child', async (step) => {
    const { binaryPath, marker } = makeBinary('setInterval(() => {}, 1_000);');
    const controller = new AbortController();
    const request = { ...turn, abortSignal: controller.signal };
    const pending = step === 'version'
      ? collectEvents(createDefaultByosDriverRegistry({ grok: { binaryPath } }).runTurn('grok', request))
      : collectEvents(new CodexByosDriver({ binaryPath }).resumeTurn({ ...request, sessionId: 'synthetic-session' }));
    const outcome = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 2_000 });
    const pid = Number(readFileSync(marker, 'utf8'));
    controller.abort('synthetic stop');
    await expect(settlesBeforeTimeout(outcome)).resolves.toMatchObject({ code: 'ERR_PROCESS_ABORTED' });
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(
      expect.objectContaining({ code: 'ESRCH' }),
    ));
  });
});

describe('circuit breaker half-open execution', () => {
  it('admits one trial at the exact cooldown boundary and starts a new cooldown on failure', () => {
    let now = 0;
    const breaker = new DriverCircuitBreaker({ now: () => now, cooldownMs: 100, failureThreshold: 1 });
    breaker.recordFailure('grok', protocolFailure);
    now = 99;
    expect(breaker.canExecute('grok')).toMatchObject({ allowed: false, state: 'open' });
    now = 100;
    expect(breaker.getSnapshot('grok').state).toBe('half_open');
    expect(breaker.canExecute('grok')).toMatchObject({ allowed: true, state: 'half_open' });
    expect(breaker.canExecute('grok')).toMatchObject({ allowed: false, state: 'open' });
    breaker.recordFailure('grok', protocolFailure);
    now = 199;
    expect(breaker.canExecute('grok')).toMatchObject({ allowed: false });
    now = 200;
    expect(breaker.canExecute('grok')).toMatchObject({ allowed: true, state: 'half_open' });
  });

  it('keeps one registry trial through probe and turn, releasing a cancelled trial for retry', async () => {
    let now = 0;
    const breaker = new DriverCircuitBreaker({ now: () => now, cooldownMs: 100, failureThreshold: 1 });
    const registry = createDefaultByosDriverRegistry({ grok: { binaryPath: FIXTURE_PATHS.grok }, circuitBreaker: breaker });
    breaker.recordFailure('grok', protocolFailure);
    now = 100;
    const owner = registry.runTurn('grok', { ...turn })[Symbol.asyncIterator]();
    try {
      await expect(owner.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
      const other = await registry.runTurnWithFallbackDecision('grok', { ...turn, runId: 'concurrent' });
      expect(other).toMatchObject({ error: { code: 'ERR_CIRCUIT_BREAKER_OPEN' } });
    } finally {
      await owner.return?.();
    }
    expect(registry.getCircuitState('grok').state).toBe('half_open');
    await expect(registry.runTurnWithFallbackDecision('grok', { ...turn, runId: 'retry' }))
      .resolves.toMatchObject({ outcome: 'completed' });
    expect(registry.getCircuitState('grok').state).toBe('closed');
  });

  it('does not close a newly opened circuit on completion of an older turn', async () => {
    const breaker = new DriverCircuitBreaker({ failureThreshold: 1 });
    const registry = createDefaultByosDriverRegistry({ grok: { binaryPath: FIXTURE_PATHS.grok }, circuitBreaker: breaker });
    const iterator = registry.runTurn('grok', turn)[Symbol.asyncIterator]();
    try {
      await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
      breaker.recordFailure('grok', protocolFailure);
      let next = await iterator.next();
      while (!next.done) next = await iterator.next();
      expect(registry.getCircuitState('grok').state).toBe('open');
    } finally {
      await iterator.return?.();
    }
  });
});

describe('protocol and authorization boundaries', () => {
  it('accepts CRLF at the byte cap regardless of chunk boundary and ignores blank lines', () => {
    const line = '{"a":"中"}';
    const framer = new NdjsonLineFramer({ driverId: 'grok', maxLineBytes: Buffer.byteLength(line) });
    expect(framer.push(Buffer.from(`\n${line}\r`))).toEqual([]);
    expect(framer.push(Buffer.from('\n \r\n'))).toEqual([line]);
    expect(framer.flush()).toEqual([]);
  });

  it('rejects a split oversized tail and does not emit it on flush', () => {
    const framer = new NdjsonLineFramer({ driverId: 'grok', maxLineBytes: 8 });
    expect(framer.push('12345678')).toEqual([]);
    expect(() => framer.push('9'.repeat(64 * 1024))).toThrowError(
      expect.objectContaining({ code: 'ERR_PROTOCOL_LINE_LIMIT_EXCEEDED' }),
    );
    expect(framer.flush()).toEqual([]);
  });

  it('rejects invalid UTF-8 inside an otherwise valid JSON frame', () => {
    const framer = new NdjsonLineFramer({ driverId: 'grok' });
    expect(() => framer.push(Buffer.from([34, 0xff, 34, 10]))).toThrowError(
      expect.objectContaining({ code: 'ERR_PROTOCOL_MALFORMED_JSON' }),
    );
  });

  it.each([
    ['agy', parseAgyStreamJsonFrame],
    ['codex', parseCodexJsonlFrame],
    ['grok', parseGrokStreamJsonFrame],
  ] as const)('omits malformed payload and parser cause from %s errors', (_, parse) => {
    const marker = 'synthetic-private-value';
    const error = captureError(() => parse(`{"prompt":"${marker}"!`));
    expect(error).toMatchObject({
      code: 'ERR_PROTOCOL_MALFORMED_JSON', message: expect.not.stringContaining(marker),
    });
    expect(error).not.toHaveProperty('cause');
  });

  it('fails closed and suppresses exceptions thrown by contextual token verification', () => {
    const marker = 'synthetic-private-value';
    const authContext = createValidAuthContext('agy', {
      verifyTokenSignature: () => { throw new Error(marker); },
    });
    const error = captureError(() => validateChannelAuthorization({
      requiredProvider: 'agy', authContext, ...createAuthoritativeAgyAuthOptions(),
    }));
    expect(error).toMatchObject({
      code: 'ERR_CHANNEL_TOKEN_INVALID', message: expect.not.stringContaining(marker),
    });
    expect(error).not.toHaveProperty('cause');
  });

  it.each(['codex-cli 0.180.0.', 'codex-cli 0.180.0-alpha..5', 'codex-cli 00.180.0', 'codex-cli vv0.180.0', 'codex-cli 1.0.0-alpha.1'])(
    'rejects malformed or out-of-range version banner %s',
    (banner) => expect(() => assertCliVersionSupported('codex', banner)).toThrowError(
      expect.objectContaining({ code: 'ERR_CLI_VERSION_UNSUPPORTED' }),
    ),
  );

  it('keeps Codex explicit model argv separate and rejects NUL in a model value', () => {
    const options = { sandboxMode: 'read-only', cwd: root } as const;
    const args = buildCodexExecArgs({ ...options, model: 'gpt-5.4' });
    const modelIndex = args.indexOf('--model');
    expect(modelIndex).toBeGreaterThanOrEqual(0);
    expect(args[modelIndex + 1]).toBe('gpt-5.4');
    expect(buildCodexExecArgs({ ...options, model: 'codex-local-subscription' })).not.toContain('--model');
    expect(() => buildCodexExecArgs({ ...options, model: 'gpt-5.4\0' })).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_INPUT_NUL_BYTE' }),
    );
  });

  it('rejects a forbidden upstream model in a Grok tool frame', async () => {
    const { binaryPath } = makeBinary(`
console.log(JSON.stringify({ type: 'tool_call', model: 'claude-opus-5-6' }));
console.log(JSON.stringify({ type: 'result', result: 'completed' }));
`);
    await expect(collectEvents(new GrokByosDriver({ binaryPath }).runTurn(turn)))
      .rejects.toMatchObject({ code: 'ERR_GROK_MODEL_FORBIDDEN' });
  });

  it('rejects an incomplete UTF-8 sequence at EOF and discards its frame', () => {
    const framer = new NdjsonLineFramer({ driverId: 'grok' });
    expect(framer.push(Buffer.from([34, 0xe4, 0xb8]))).toEqual([]);
    expect(() => framer.flush()).toThrowError(
      expect.objectContaining({ code: 'ERR_PROTOCOL_MALFORMED_JSON' }),
    );
    expect(framer.flush()).toEqual([]);
  });

  it.each(['Authorization: Bearer', 'access_token=', 'GROK_API_KEY='])(
    'redacts credentials tagged %s from stderr, error events and fallback diagnostics',
    async (label) => {
      const marker = 'synthetic-private-value';
      const { binaryPath } = makeBinary(`
if (process.argv.includes('--version')) console.log('grok 2.0.25');
else {
  console.error(${JSON.stringify(`${label} ${marker}`)});
  process.exitCode = 17;
}
`);
      const registry = createDefaultByosDriverRegistry({
        grok: { binaryPath }, circuitBreakerOptions: { failureThreshold: 1 },
      });
      const result = await registry.runTurnWithFallbackDecision('grok', turn);
      expect(result).toMatchObject({
        outcome: 'circuit_open_fallback_required',
        error: { code: 'ERR_PROCESS_NON_ZERO_EXIT', details: { exitCode: 17 } },
        events: [expect.objectContaining({ type: 'error' })],
      });
      expect(JSON.stringify(result)).not.toContain(marker);
      if (result.outcome !== 'completed') expect(result.error.message).not.toContain(marker);
    },
  );
});

describe('Round 1 review regressions', () => {
  const marker = 'synthetic-private-value';

  it.each([
    '--api-key ',
    '--token\t',
    '--password ',
    'token=',
    'key:',
    'credential ',
    'private_key ',
    'credentials\t',
    'api_key ',
    'auth-token ',
    'access_token ',
    'refresh-token ',
    '--credential ',
    'credential=',
    '--secret ',
    '--auth-token ',
    '--access-token ',
    '--refresh-token ',
    'secret=',
    'password:',
    '--private-key ',
    'private_key=',
    'Bearer ',
    'Digest ',
    'api_key=Digest ',
    'auth_token: Bearer ',
    'access_token=Digest ',
    'refresh_token=',
    'api_key=Basic ',
    'Basic ',
  ])('redacts the complete credential after %j', (prefix) => {
    const error = new ByosDriverError('ERR_PROCESS_NON_ZERO_EXIT', prefix + marker);
    expect(error.message).toContain('[REDACTED]');
    expect(error.message).not.toContain(marker);
  });

  it('redacts a quoted credential cut off by the diagnostic excerpt', () => {
    const error = new ByosDriverError('ERR_PROCESS_NON_ZERO_EXIT', `--api-key "${marker} truncated`);
    expect(error.message).toBe('--api-key [REDACTED]');
  });

  it('redacts the credential from a CLI failure event and fallback reason', async () => {
    const { binaryPath } = makeBinary(`
if (process.argv.includes('--version')) console.log('grok 2.0.25');
else {
  console.error(${JSON.stringify(`--api-key ${marker}`)});
  process.exitCode = 17;
}
`);
    const registry = createDefaultByosDriverRegistry({
      grok: { binaryPath }, circuitBreakerOptions: { failureThreshold: 1 },
    });
    const result = await registry.runTurnWithFallbackDecision('grok', turn);
    expect(result).toMatchObject({
      outcome: 'circuit_open_fallback_required',
      events: [expect.objectContaining({ type: 'error', message: expect.stringContaining('[REDACTED]') })],
      fallbackReason: expect.stringContaining('[REDACTED]'),
    });
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  const forbiddenModel = 'claude-opus-5-6';

  it.each([
    ['assistant content', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi', model: forbiddenModel }] } }],
    ['content_block array', { type: 'system', content_block: [{ model_id: forbiddenModel }] }],
    ['error envelope', { type: 'error', error: { model: forbiddenModel } }],
    ['system modelId', { type: 'system', modelId: forbiddenModel }],
    ['system reportedModel', { type: 'system', model: 'grok-4.7', reportedModel: forbiddenModel }],
    ['tool_call message.model', { type: 'tool_call', model: 'grok-4.7', message: { model: forbiddenModel } }],
    ['tool_call tool_call.model', { type: 'tool_call', tool_call: { name: 'lookup', model: forbiddenModel } }],
    ['text_delta model', { type: 'text_delta', delta: 'synthetic output', model: forbiddenModel }],
    ['thinking_delta model', { type: 'thinking_delta', delta: 'synthetic output', model: forbiddenModel }],
    ['reasoning_delta message.model', { type: 'reasoning_delta', delta: 'synthetic output', message: { model: forbiddenModel } }],
    ['stream_event event.model', { type: 'stream_event', event: { model: forbiddenModel, delta: { type: 'text_delta', text: 'synthetic output' } } }],
    ['stream_event event.delta.model', { type: 'stream_event', event: { delta: { type: 'thinking_delta', model: forbiddenModel, thinking: 'synthetic output' } } }],
    ['stream_event metadata-only model', { type: 'stream_event', event: { payload: { message: { model: forbiddenModel } } } }],
  ] as const)('rejects a forbidden model in %s before yielding output', async (_, frame) => {
    const { binaryPath } = makeBinary(`
console.log(${JSON.stringify(JSON.stringify(frame))});
console.log(JSON.stringify({ type: 'result', result: 'completed' }));
`);
    const iterator = new GrokByosDriver({ binaryPath }).runTurn(turn)[Symbol.asyncIterator]();
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        value: { type: 'error', code: 'ERR_GROK_MODEL_FORBIDDEN' },
      });
      await expect(iterator.next()).rejects.toMatchObject({ code: 'ERR_GROK_MODEL_FORBIDDEN' });
    } finally {
      await iterator.return?.();
    }
  });

  it('treats model names in tool arguments as data and reports the envelope model', async () => {
    const { binaryPath } = makeBinary(`
console.log(JSON.stringify({
  type: 'tool_call',
  tool_call: {
    name: 'lookup', model: 'grok-4.7', arguments: { model: ${JSON.stringify(forbiddenModel)} },
    input: { model: ${JSON.stringify(forbiddenModel)} },
    output: { model: ${JSON.stringify(forbiddenModel)} },
    result: { model: ${JSON.stringify(forbiddenModel)} },
  },
}));
console.log(JSON.stringify({ type: 'result', result: 'completed' }));
`);
    const events = await collectEvents(new GrokByosDriver({ binaryPath }).runTurn(turn));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_call', input: { model: forbiddenModel },
    }));
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', reportedModelId: 'grok-4.7' });
  });

  it.each([
    ['a signal-shaped object', { ...turn, abortSignal: { aborted: false } as AbortSignal }, { code: 'ERR_INVALID_ABORT_SIGNAL', httpStatus: 422 }],
    ['a forged signal prototype', { ...turn, abortSignal: Object.create(AbortSignal.prototype) as AbortSignal }, { code: 'ERR_INVALID_ABORT_SIGNAL', httpStatus: 422 }],
    ['a throwing getter', { ...turn, get abortSignal(): AbortSignal { throw new Error('synthetic accessor failure'); } }, { message: 'synthetic accessor failure' }],
    ['a getter throwing a contract error', {
      ...turn,
      get abortSignal(): AbortSignal {
        throw new ByosDriverError('ERR_PROTOCOL_MALFORMED_JSON', 'synthetic accessor failure');
      },
    }, { message: 'synthetic accessor failure' }],
  ] as const)('releases the half-open trial and active turn after %s', async (_, request, expectedError) => {
    let now = 0;
    const breaker = new DriverCircuitBreaker({ now: () => now, cooldownMs: 100, failureThreshold: 1 });
    breaker.recordFailure('grok', protocolFailure);
    now = 100;
    const registry = createDefaultByosDriverRegistry({ grok: { binaryPath: FIXTURE_PATHS.grok }, circuitBreaker: breaker });

    await expect.soft(collectEvents(registry.runTurn('grok', request))).rejects.toMatchObject(expectedError);
    await expect.soft(registry.abortTurn('grok', turn.runId)).resolves.toMatchObject({
      aborted: false, reason: 'run_not_active',
    });
    await expect(registry.runTurnWithFallbackDecision('grok', {
      ...turn, runId: 'review-valid-retry', abortSignal: new AbortController().signal,
    })).resolves.toMatchObject({ outcome: 'completed' });
    expect(registry.getCircuitState('grok')).toMatchObject({ state: 'closed', totalFailures: 1 });
  });

  it('returns and preserves the breaker decision when an alert listener throws', () => {
    const onAlert = vi.fn(() => { throw new Error('synthetic alert failure'); });
    const breaker = new DriverCircuitBreaker({ failureThreshold: 1, onAlert });
    const record = breaker.recordFailure('grok', protocolFailure);
    expect(record).toMatchObject({
      tripped: true,
      state: 'open',
      fallbackDecision: { requiresExplicitConfirmation: true, silentDowngradeForbidden: true },
    });
    expect(onAlert).toHaveBeenCalledExactlyOnceWith(record.fallbackDecision?.alert);
    expect(breaker.getAlerts()).toEqual([record.fallbackDecision?.alert]);
    expect(breaker.getSnapshot('grok').lastFallbackDecision).toBe(record.fallbackDecision);
  });

  it('keeps the registry circuit fallback explicit when an alert listener throws', async () => {
    const registry = createDefaultByosDriverRegistry({
      grok: { binaryPath: FIXTURE_PATHS.grok },
      circuitBreakerOptions: {
        failureThreshold: 1, onAlert: () => { throw new Error('synthetic alert failure'); },
      },
    });
    const fallbackDecision = {
      requiresExplicitConfirmation: true,
      silentDowngradeForbidden: true,
      fallbackReason: expect.stringContaining('malformed_json'),
      explicitDowngradeNotice: expect.any(String),
    };

    await expect(collectEvents(registry.runTurn('grok', {
      ...turn, prompt: 'SCENARIO:malformed_json',
    }))).rejects.toMatchObject({ code: 'ERR_PROTOCOL_MALFORMED_JSON', fallbackDecision });
    await expect(collectEvents(registry.runTurn('grok', turn))).rejects.toMatchObject({
      code: 'ERR_CIRCUIT_BREAKER_OPEN', fallbackDecision,
    });
  });

  it('discards incomplete UTF-8 bytes in the same chunk as an oversized frame', () => {
    const framer = new NdjsonLineFramer({ driverId: 'grok', maxLineBytes: 5 });
    expect(() => framer.push(Buffer.concat([
      Buffer.from('123456\n"'), Buffer.from([0xe4, 0xb8]),
    ]))).toThrowError(expect.objectContaining({ code: 'ERR_PROTOCOL_LINE_LIMIT_EXCEEDED' }));
    expect(framer.flush()).toEqual([]);
    expect(framer.push(Buffer.from('"中"\n'))).toEqual(['"中"']);
  });

  it('keeps credentials out of rejection details and emitted rejection records', async () => {
    const { binaryPath, marker: spawned } = makeBinary('process.exit(1);');
    const onModelRejected = vi.fn();
    const driver = new GrokByosDriver({ binaryPath, onModelRejected });
    await expect(collectEvents(driver.runTurn({
      ...turn, grok: { extraArgs: [`--model=token=${marker}`] },
    }))).rejects.toMatchObject({
      code: 'ERR_GROK_MODEL_FORBIDDEN',
      details: { rejectionRecord: { rejectedArg: '--model=token=[REDACTED]' } },
    });
    expect(onModelRejected).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onModelRejected.mock.calls)).not.toContain(marker);
    expect(JSON.stringify(driver.getRejectionLogs())).not.toContain(marker);
    expect(existsSync(spawned)).toBe(false);
  });

  it('redacts textual non-Error causes on the registry outcome', async () => {
    const registry = createDefaultByosDriverRegistry({
      grok: { binaryPath: FIXTURE_PATHS.grok, onModelRejected: () => { throw `token=${marker}`; } },
    });
    const result = await registry.runTurnWithFallbackDecision('grok', { ...turn, model: forbiddenModel });
    expect(result).toMatchObject({
      outcome: 'failed',
      error: { message: 'token=[REDACTED]', cause: 'token=[REDACTED]' },
    });
  });
});

function checkIsolatedNode(body: string) {
  const script = `
    import assert from 'node:assert/strict';
    import { createDefaultByosDriverRegistry, DriverCircuitBreaker } from './src/index.ts';
    ${body}
    await new Promise(resolve => setTimeout(resolve, 30));
    console.log('settled');
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10_000,
  });
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout.trim()).toBe('settled');
}

describe('native signals and host process stability', () => {
  it('rejects a forged health signal before spawn without an uncaught close callback', () => {
    const { binaryPath, marker } = makeBinary("console.log('grok 2.0.25');");
    checkIsolatedNode(`
      const registry = createDefaultByosDriverRegistry({ grok: { binaryPath: ${JSON.stringify(binaryPath)} } });
      await assert.rejects(registry.healthCheck('grok', { abortSignal: { aborted: false } }),
        { code: 'ERR_INVALID_ABORT_SIGNAL', httpStatus: 422 });
    `);
    expect(existsSync(marker)).toBe(false);
  });

  it('validates direct probe and managed process signals before spawn', async () => {
    const { binaryPath, marker } = makeBinary("console.log('grok 2.0.25');");
    const invalid = { ...turn, driverId: 'grok', binaryPath, abortSignal: { aborted: false } as AbortSignal } as const;
    const expected = { code: 'ERR_INVALID_ABORT_SIGNAL', httpStatus: 422 };
    await expect(probeBinaryVersion(invalid)).rejects.toMatchObject(expected);
    expect(() => spawnManagedSubprocess({
      ...invalid, args: [], cwd: root, env: {}, timeoutMs: 1_000,
      processGroupController: new DefaultProcessGroupController(), onFatalInterrupt: vi.fn(),
    })).toThrow(expect.objectContaining(expected));
    expect(existsSync(marker)).toBe(false);
  });

  it('reads each caller signal once for probes and execution', async () => {
    const registry = createDefaultByosDriverRegistry({ grok: { binaryPath: FIXTURE_PATHS.grok } });
    const once = () => {
      let read = false;
      return {
        ...turn,
        get abortSignal() {
          if (read) throw new Error('signal read twice');
          read = true;
          return new AbortController().signal;
        },
      };
    };
    await expect(registry.healthCheck('grok', once())).resolves.toMatchObject({ healthy: true });
    await expect(registry.runTurnWithFallbackDecision('grok', once())).resolves.toMatchObject({ outcome: 'completed' });
    const getter = once();
    await expect(probeBinaryVersion({ ...turn, driverId: 'grok', binaryPath: FIXTURE_PATHS.grok,
      get abortSignal() { return getter.abortSignal; },
    })).resolves.toMatchObject({ available: true });
  });

  it('contains synchronous throws and async rejections without losing the trip', () => {
    checkIsolatedNode(`
      for (const onAlert of [
        () => { throw Error('sync failure'); },
        async () => { throw Error('async failure'); },
      ]) {
        const breaker = new DriverCircuitBreaker({ failureThreshold: 1, onAlert });
        const result = breaker.recordFailure('grok', ${JSON.stringify(protocolFailure)});
        assert.equal(result.tripped, true);
        assert.equal(result.state, 'open');
        assert.equal(result.fallbackDecision.requiresExplicitConfirmation, true);
        assert.equal(breaker.getSnapshot('grok').lastFallbackDecision, result.fallbackDecision);
      }
    `);
  });
});

describe('execution ownership', () => {
  const hang = { ...turn, prompt: 'SCENARIO:hang_timeout' };

  it.each(['abortTurn', 'abortAll', 'signal'])('releases a paused half-open owner on %s without return()', async (action) => {
    let now = 0;
    const breaker = new DriverCircuitBreaker({ now: () => now, cooldownMs: 100, failureThreshold: 1 });
    const groups = new DefaultProcessGroupController();
    const registry = createDefaultByosDriverRegistry({
      grok: { binaryPath: FIXTURE_PATHS.grok }, circuitBreaker: breaker, processGroupController: groups,
    });
    breaker.recordFailure('grok', protocolFailure);
    now = 100;
    const caller = new AbortController();
    const old = registry.runTurn('grok', { ...hang, abortSignal: caller.signal })[Symbol.asyncIterator]();
    try {
      await expect(old.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
      expect(groups.getActiveCount()).toBe(1);
      if (action === 'abortTurn') {
        await expect(registry.abortTurn('grok', turn.runId)).resolves.toMatchObject({ aborted: true });
      } else if (action === 'abortAll') {
        await registry.abortAll();
      } else {
        caller.abort();
        await vi.waitFor(() => expect(groups.getActiveCount()).toBe(0));
      }
      expect(groups.getActiveCount()).toBe(0);
      await expect(registry.runTurnWithFallbackDecision('grok', { ...turn, runId: 'retry' }))
        .resolves.toMatchObject({ outcome: 'completed' });
      expect(registry.getCircuitState('grok').state).toBe('closed');

      // Reuse the first ID in a new generation before the old consumer returns.
      breaker.recordFailure('grok', protocolFailure);
      now += 100;
      const newer = registry.runTurn('grok', hang)[Symbol.asyncIterator]();
      try {
        await expect(newer.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
        await old.return?.();
        await expect(registry.runTurnWithFallbackDecision('grok', turn))
          .resolves.toMatchObject({ error: { code: 'ERR_RUN_ALREADY_ACTIVE' } });
        await expect(registry.runTurnWithFallbackDecision('grok', { ...turn, runId: 'other' }))
          .resolves.toMatchObject({ error: { code: 'ERR_CIRCUIT_BREAKER_OPEN' } });
        await expect(registry.abortTurn('grok', turn.runId)).resolves.toMatchObject({ aborted: true });
        expect(groups.getActiveCount()).toBe(0);
      } finally {
        await newer.return?.();
      }
    } finally {
      await old.return?.();
      await registry.abortAll();
    }
  });

  it.each(['abortTurn', 'abortAll'])('retains a probe after a pre-aborted duplicate until %s', async (action) => {
    const executed = join(root, 'executed-' + action);
    const { binaryPath, marker } = makeBinary(`
if (process.argv.includes('--version')) setInterval(() => {}, 1_000);
else writeFileSync(${JSON.stringify(executed)}, 'executed');
`);
    const registry = createDefaultByosDriverRegistry({ grok: { binaryPath } });
    const first = registry.runTurnWithFallbackDecision('grok', turn);
    try {
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 2_000 });
      const pid = Number(readFileSync(marker, 'utf8'));
      await expect(registry.runTurnWithFallbackDecision('grok', { ...turn, abortSignal: AbortSignal.abort() }))
        .resolves.toMatchObject({ error: { code: 'ERR_RUN_ALREADY_ACTIVE', httpStatus: 409 } });
      if (action === 'abortAll') await registry.abortAll();
      else await expect(registry.abortTurn('grok', turn.runId)).resolves.toMatchObject({ aborted: true });
      await expect(settlesBeforeTimeout(first)).resolves.toMatchObject({ error: { code: 'ERR_PROCESS_ABORTED' } });
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })));
      expect(existsSync(executed)).toBe(false);
    } finally {
      await registry.abortAll();
    }
  });

  it('rejects an overlapping hang without losing the original PID', async () => {
    const { binaryPath, marker } = makeBinary(`
if (process.argv.includes('--version')) console.log('grok 2.0.25');
else {
  console.log(JSON.stringify({ type: 'system', model: 'grok-4.7' }));
  setInterval(() => {}, 1_000);
}
`);
    const groups = new DefaultProcessGroupController();
    const registry = createDefaultByosDriverRegistry({ grok: { binaryPath }, processGroupController: groups });
    const owner = registry.runTurn('grok', hang)[Symbol.asyncIterator]();
    try {
      await expect(owner.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
      const pid = Number(readFileSync(marker, 'utf8'));
      await expect(registry.runTurnWithFallbackDecision('grok', hang))
        .resolves.toMatchObject({ error: { code: 'ERR_RUN_ALREADY_ACTIVE' } });
      expect(groups.getActiveCount()).toBe(1);
      await expect(registry.abortTurn('grok', hang.runId)).resolves.toMatchObject({ aborted: true });
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })));
      expect(groups.getActiveCount()).toBe(0);
    } finally {
      await owner.return?.();
      await registry.abortAll();
    }
  });

  it.each(['driver', 'controller'])('tracks every same-ID child until direct %s abort', async (mode) => {
    const groups = new DefaultProcessGroupController();
    const driver = new GrokByosDriver({ binaryPath: FIXTURE_PATHS.grok, processGroupController: groups });
    const owners = [driver.runTurn(hang), driver.runTurn(hang)].map(stream => stream[Symbol.asyncIterator]());
    try {
      for (const owner of owners) {
        await expect(owner.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
      }
      expect(groups.getActiveCount()).toBe(2);
      if (mode === 'driver') await driver.abortTurn(hang.runId);
      else await groups.terminateRun(hang.runId, 'stop');
      expect(groups.getActiveCount()).toBe(0);
      await expect(driver.healthCheck()).resolves.toMatchObject({ activeRunCount: 0 });
    } finally {
      await Promise.all(owners.map(owner => owner.return?.()));
      await groups.terminateAll('cleanup');
    }
  });

  it('unregisters process groups on each natural exit', async () => {
    const groups = new DefaultProcessGroupController();
    const driver = new GrokByosDriver({ binaryPath: FIXTURE_PATHS.grok, processGroupController: groups });
    for (const runId of ['one', 'two']) {
      const events = await collectEvents(driver.runTurn({ ...turn, runId }));
      expect(events.at(-1)?.type).toBe('turn_completed');
      expect(groups.getActiveCount()).toBe(0);
    }
  });
});

describe('Grok routing and diagnostic boundaries', () => {
  const marker = 'synthetic-private-value';

  it('rejects credentials and routing overrides before the version probe with no value echo', async () => {
    const { binaryPath, marker: spawned } = makeBinary("console.log('grok 2.0.25');");
    const onModelRejected = vi.fn();
    const registry = createDefaultByosDriverRegistry({ grok: { binaryPath, onModelRejected } });
    const flags = [
      '--api-key', '--xai-api-key', '--grok-api-key', '--openai-api-key', '--anthropic-api-key',
      '--google-api-key', '--gemini-api-key', '--token', '--auth-token', '--access-token',
      '--password', '--secret', '--provider', '--backend', '--base-url', '--api-base', '--endpoint',
      '--url', '--proxy', '--config', '--config-file', '--env-file', '--header', '-H', '-k', '-c',
    ];
    const cases = [
      ...flags.flatMap(flag => [[flag, marker], [`${flag}=${marker}`]]),
      ['--provider', 'openai'], ['--provider=anthropic'], ['--base-url', 'https://api.openai.com'],
      ['--openai-api-key=sk-test'], ['-H', `Authorization: Bearer ${marker}`],
      [`-HAuthorization: Bearer ${marker}`], [`-k${marker}`], [`-c${marker}`],
    ];
    for (const extraArgs of cases) {
      const result = await registry.runTurnWithFallbackDecision('grok', { ...turn, grok: { extraArgs } });
      expect(result).toMatchObject({
        outcome: 'failed', error: { code: 'ERR_GROK_MODEL_FORBIDDEN', details: {
          rejectionRecord: { rejectionKind: 'extra_args_model_injection' },
        } },
      });
      expect(inspect(result, { depth: null })).not.toContain(marker);
    }
    expect(onModelRejected).toHaveBeenCalledTimes(cases.length);
    expect(JSON.stringify(onModelRejected.mock.calls)).not.toContain(marker);
    const logs = (registry.get('grok') as GrokByosDriver).getRejectionLogs();
    expect(logs).toHaveLength(cases.length);
    expect(JSON.stringify(logs)).not.toContain(marker);
    expect(existsSync(spawned)).toBe(false);
  });

  it.each(['request', 'upstream'])('redacts the %s model in rejection records, callbacks and errors', async (source) => {
    const model = `token=${marker}`;
    const { binaryPath } = makeBinary(`console.log(JSON.stringify({ type: 'system', model: ${JSON.stringify(model)} }));`);
    const onModelRejected = vi.fn();
    const driver = new GrokByosDriver({ binaryPath, onModelRejected });
    const error = await collectEvents(driver.runTurn({
      ...turn, model: source === 'request' ? model : 'grok-4.7',
    })).catch((err: unknown) => err);
    const record = { requestedModel: 'token=[REDACTED]', reason: expect.stringContaining('[REDACTED]') };
    expect(error).toMatchObject({ code: 'ERR_GROK_MODEL_FORBIDDEN', details: { rejectionRecord: record } });
    expect(onModelRejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(record));
    expect(driver.getRejectionLogs()).toMatchObject([record]);
    expect(JSON.stringify([error, onModelRejected.mock.calls, driver.getRejectionLogs()])).not.toContain(marker);
    expect(inspect(error)).not.toContain(marker);
  });

  it('keeps inspected Error causes safe without changing a clean cause', async () => {
    const cause = new Error(`Authorization: Bearer ${marker}`);
    const registry = createDefaultByosDriverRegistry({
      grok: { binaryPath: FIXTURE_PATHS.grok, onModelRejected: () => { throw cause; } },
    });
    const result = await registry.runTurnWithFallbackDecision('grok', { ...turn, model: 'claude-opus-5-6' });
    expect(result.outcome).toBe('failed');
    if (result.outcome !== 'failed') throw new Error('Expected rejected turn');
    expect(result.error.cause).toMatchObject({
      message: 'Authorization: [REDACTED]', stack: expect.stringContaining('[REDACTED]'),
    });
    expect(inspect(result.error)).toContain('[REDACTED]');
    expect(inspect(result.error)).not.toContain(marker);
    const clean = new Error('benign');
    expect(new ByosDriverError('ERR_PROCESS_NON_ZERO_EXIT', 'outer', { cause: clean }).cause).toBe(clean);
  });

  it('copies only changed error chains and cuts off cycles and unchecked tails', () => {
    const wrap = (cause: Error) => new ByosDriverError('ERR_PROCESS_NON_ZERO_EXIT', 'outer', { cause });
    const nested = new TypeError('inner');
    nested.stack = `stack token=${marker}`;
    const parent = new Error('parent', { cause: nested });
    expect(wrap(parent).cause).toMatchObject({ cause: { name: 'TypeError', stack: 'stack token=[REDACTED]' } });
    const cycle = new Error('loop');
    cycle.cause = cycle;
    expect(wrap(cycle).cause).toMatchObject({ cause: '[REDACTED]' });
    let deep = new Error(marker);
    for (let i = 0; i < 5; i++) deep = new Error('level', { cause: deep });
    expect(inspect(wrap(deep), { depth: null })).not.toContain(marker);
  });

  it('redacts failure detail before storing the fallback decision and alert', () => {
    const breaker = new DriverCircuitBreaker({ failureThreshold: 1 });
    const result = breaker.recordFailure('grok', { ...protocolFailure, detail: `token=${marker}` });
    expect(result.fallbackDecision?.fallbackReason).toContain('token=[REDACTED]');
    expect(JSON.stringify([result, breaker.getAlerts(), breaker.getSnapshot('grok')])).not.toContain(marker);
  });

  it.each([
    'ChannelAuthToken is missing mandatory identity fields',
    'ChannelAuthToken "tok_synth_001" expired',
    'Role mismatch between authToken ("sme_owner")',
    'Policy epoch mismatch between token (5) and decision (6)',
    'Refusing to inject sensitive env key "GROK_API_KEY"',
    'token quota exhausted',
  ])('preserves diagnostic prose %s', (message) => {
    expect(redactDriverDiagnostic(message)).toBe(message);
  });

  it('redacts quoted JSON values', () => {
    expect(redactDriverDiagnostic(JSON.stringify({ token: marker }))).toBe('{"token":[REDACTED]}');
  });

  it('strips the leading UTF-8 BOM from the first JSON frame', () => {
    const framer = new NdjsonLineFramer({ driverId: 'grok' });
    expect(framer.push(Buffer.from('\uFEFF{"a":1}\n'))).toEqual(['{"a":1}']);
  });
});

describe('R2 signal and cleanup regressions', () => {
  it('rejects spread signal copies at all seven entry points with one read and zero spawns', () => {
    const { binaryPath, marker } = makeBinary("console.log('grok 2.0.25');");
    checkIsolatedNode(`
      import { probeBinaryVersion, spawnManagedSubprocess, DefaultProcessGroupController } from './src/index.ts';
      const binaryPath = ${JSON.stringify(binaryPath)};
      const registry = createDefaultByosDriverRegistry({
        agy: { binaryPath }, codex: { binaryPath }, grok: { binaryPath },
      });
      const calls = [
        args => probeBinaryVersion(args),
        args => spawnManagedSubprocess(args),
        ...['agy', 'codex', 'grok'].map(id => args => registry.get(id).probeCapabilities(args)),
        args => registry.healthCheck('grok', args),
        args => registry.runTurn('grok', args)[Symbol.asyncIterator]().next(),
      ];
      for (const call of calls) {
        const copy = { ...new AbortController().signal };
        let reads = 0;
        const args = {
          binaryPath, driverId: 'grok', runId: 'spread', prompt: 'test', args: [], env: {},
          cwd: process.cwd(), timeoutMs: 2000, onFatalInterrupt() {},
          processGroupController: new DefaultProcessGroupController(),
          get abortSignal() { reads++; return copy; },
        };
        await assert.rejects(async () => call(args), { code: 'ERR_INVALID_ABORT_SIGNAL', httpStatus: 422 });
        assert.equal(reads, 1);
      }
    `);
    expect(existsSync(marker)).toBe(false);
  });

  it.each(['abortTurn', 'abortAll', 'signal'])(
    'releases a paused trial even when cleanup rejects after %s killed the process',
    async (action) => {
      let now = 0;
      let pid = 0;
      const groups = new DefaultProcessGroupController();
      const breaker = new DriverCircuitBreaker({ now: () => now, cooldownMs: 100, failureThreshold: 1 });
      const registry = createDefaultByosDriverRegistry({
        grok: { binaryPath: FIXTURE_PATHS.grok }, circuitBreaker: breaker, processGroupController: groups,
      });
      breaker.recordFailure('grok', protocolFailure);
      now = 100;
      const caller = new AbortController();
      const failure = new Error('cleanup-report-rejected');
      let reported = false;
      const hang = { ...turn, prompt: 'SCENARIO:hang_timeout' };
      const old = registry.runTurn('grok', {
        ...hang, abortSignal: caller.signal,
        processGroupController: {
          registerProcess(params) {
            pid = params.pid;
            const handle = groups.registerProcess(params);
            return {
              ...handle,
              async terminate(signal, graceMs) {
                await handle.terminate(signal, graceMs);
                reported = true;
                throw failure;
              },
            };
          },
          terminateRun: (id, reason) => groups.terminateRun(id, reason),
        },
      })[Symbol.asyncIterator]();
      try {
        await expect(old.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
        expect(groups.getActiveCount()).toBe(1);
        if (action === 'signal') {
          caller.abort();
          await vi.waitFor(() => expect(reported).toBe(true));
        } else {
          const cancel = action === 'abortAll' ? registry.abortAll() : registry.abortTurn('grok', turn.runId);
          await expect(cancel).rejects.toBe(failure);
        }
        expect(reported).toBe(true);
        expect(groups.getActiveCount()).toBe(0);
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        await expect(registry.healthCheck('grok')).resolves.toMatchObject({ activeRunCount: 0 });
        for (const runId of [turn.runId, 'other']) {
          await expect(registry.runTurnWithFallbackDecision('grok', { ...turn, runId }))
            .resolves.toMatchObject({ outcome: 'completed' });
          expect(registry.getCircuitState('grok').state).toBe('closed');
        }
        breaker.recordFailure('grok', protocolFailure);
        now += 100;
        const newer = registry.runTurn('grok', hang)[Symbol.asyncIterator]();
        try {
          await expect(newer.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
          await old.return?.();
          await expect(registry.runTurnWithFallbackDecision('grok', turn))
            .resolves.toMatchObject({ error: { code: 'ERR_RUN_ALREADY_ACTIVE' } });
          await expect(registry.runTurnWithFallbackDecision('grok', { ...turn, runId: 'other' }))
            .resolves.toMatchObject({ error: { code: 'ERR_CIRCUIT_BREAKER_OPEN' } });
          await expect(registry.abortTurn('grok', turn.runId)).resolves.toMatchObject({ aborted: true });
        } finally {
          await newer.return?.();
        }
      } finally {
        await old.return?.();
        await groups.terminateAll('cleanup');
      }
    },
  );

  it('waits for child close and lease release when abortAll shares the handle rejection', async () => {
    // Each ID must be the first retry while the old consumer is still paused.
    for (const runId of [turn.runId, 'other']) {
      let now = 0;
      const breaker = new DriverCircuitBreaker({ now: () => now, cooldownMs: 100, failureThreshold: 1 });
      breaker.recordFailure('grok', protocolFailure);
      now = 100;
      const failure = new Error('shared cleanup failure');
      let shared: Promise<void> | undefined;
      const terminate = vi.fn(() => shared ??= Promise.reject<void>(failure));
      const terminateAll = vi.fn(() => terminate());
      let pid = 0;
      let closed = false;
      const children = channel('child_process');
      const observe = (message: unknown) => {
        const child = (message as { process: ChildProcess }).process;
        child.once('close', () => { if (child.pid === pid) closed = true; });
      };
      const registry = createDefaultByosDriverRegistry({
        grok: { binaryPath: FIXTURE_PATHS.grok }, circuitBreaker: breaker,
        processGroupController: {
          registerProcess(params) {
            pid = params.pid;
            return { ...params, terminate };
          },
          terminateRun: terminate,
          terminateAll,
        },
      });
      const caller = new AbortController();
      const old = registry.runTurn('grok', {
        ...turn, prompt: 'SCENARIO:hang_timeout', abortSignal: caller.signal,
      })[Symbol.asyncIterator]();
      children.subscribe(observe);
      try {
        await expect(old.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
        expect(closed).toBe(false);
        expect(getEventListeners(caller.signal, 'abort')).toHaveLength(1);
        await expect(registry.abortAll()).rejects.toBe(failure);
        expect(closed).toBe(true);
        expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        expect(terminate).toHaveBeenCalledTimes(2);
        expect(terminateAll.mock.results[0]?.value).toBe(terminate.mock.results[0]?.value);
        await expect(registry.runTurnWithFallbackDecision('grok', { ...turn, runId }))
          .resolves.toMatchObject({ outcome: 'completed' });
        expect(registry.getCircuitState('grok').state).toBe('closed');
      } finally {
        children.unsubscribe(observe);
        await old.return?.();
      }
    }
  });

  it('terminates a still-live child before returning an early controller rejection', async () => {
    const registry = createDefaultByosDriverRegistry({ grok: { binaryPath: FIXTURE_PATHS.grok } });
    let pid = 0;
    const owner = registry.runTurn('grok', {
      ...turn, prompt: 'SCENARIO:hang_timeout',
      processGroupController: {
        registerProcess(params) {
          pid = params.pid;
          return { ...params, async terminate() { throw new Error('termination-rejected'); } };
        },
        async terminateRun() { throw new Error('termination-rejected'); },
      },
    })[Symbol.asyncIterator]();
    try {
      await expect(owner.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
      expect(pid).toBeGreaterThan(0);
      await expect(settlesBeforeTimeout(registry.abortTurn('grok', turn.runId)))
        .rejects.toThrow('termination-rejected');
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      await expect(registry.runTurnWithFallbackDecision('grok', turn)).resolves.toMatchObject({ outcome: 'completed' });
    } finally {
      await owner.return?.();
    }
  });
});

describe('process group ownership and abortAll ordering', () => {
  it.each([
    { action: 'abortTurn', caller: false, localFallback: false },
    { action: 'abortAll', caller: true, localFallback: false },
    { action: 'abortTurn', caller: true, localFallback: true },
    { action: 'abortAll', caller: false, localFallback: true },
  ])('holds the entire EPERM tree until exit ($action, caller=$caller, fallback=$localFallback)', async ({
    action, caller, localFallback,
  }) => {
    const cwd = mkdtempSync(join(root, 'tree-'));
    const { binaryPath } = makeBinary(`
      const fs = require('node:fs');
      const depth = process.argv[2] === 'child' ? Number(process.argv[3]) : 0;
      if (process.argv.includes('--version') || (!depth && fs.existsSync('pids'))) {
        import(${JSON.stringify(FIXTURE_PATHS.grok)});
      } else {
        process.on('SIGTERM', () => {});
        fs.appendFileSync('pids', process.pid + '\\n');
        if (depth < 2) require('node:child_process').spawn(process.execPath,
          [__filename, 'child', depth + 1], { stdio: 'ignore' });
        if (!depth) console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'tree' }));
        setInterval(() => {}, 1000);
      }
    `);
    let now = 0;
    const breaker = new DriverCircuitBreaker({ now: () => now, cooldownMs: 100, failureThreshold: 1 });
    const release = vi.spyOn(breaker, 'releaseHalfOpenProbe');
    const registry = createDefaultByosDriverRegistry({ grok: { binaryPath }, circuitBreaker: breaker });
    breaker.recordFailure('grok', protocolFailure);
    now = 100;
    const denied = Object.assign(new Error('group signal denied'), { code: 'EPERM' });
    const failure = localFallback ? new Error('controller rejected') : denied;
    let pgid = 0;
    const signal = caller ? new AbortController().signal : undefined;
    const request = { ...turn, cwd };
    const owner = registry.runTurn('grok', {
      ...request, abortSignal: signal,
      processGroupController: {
        registerProcess(params) {
          pgid = params.pgid;
          return { ...params, async terminate() {
            if (localFallback) throw failure;
            process.kill(-pgid, 'SIGTERM');
          } };
        },
        async terminateRun() { throw failure; },
      },
    })[Symbol.asyncIterator]();
    const kill = process.kill.bind(process);
    const refuse = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
      if (pgid > 1 && pid === -pgid) throw denied; // Includes the liveness probe.
      return kill(pid, sig);
    });
    try {
      await expect(owner.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
      const pids = () => readFileSync(join(cwd, 'pids'), 'utf8').trim().split(/\s+/).map(Number);
      await vi.waitFor(() => expect(pids()).toHaveLength(3), { timeout: 2_000 });
      const cancel = action === 'abortAll' ? registry.abortAll() : registry.abortTurn('grok', turn.runId);
      await expect(settlesBeforeTimeout(cancel)).rejects.toBe(denied);
      expect(refuse.mock.calls.some(([pid, sig]) => pid === -pgid && sig === 'SIGTERM')).toBe(true);
      expect(refuse.mock.calls.some(([pid, sig]) => pid === pgid && sig !== 0)).toBe(false);
      expect(pids().every(pid => kill(pid, 0))).toBe(true);
      await expect(registry.runTurnWithFallbackDecision('grok', request))
        .resolves.toMatchObject({ error: { code: 'ERR_RUN_ALREADY_ACTIVE' } });
      await expect(registry.runTurnWithFallbackDecision('grok', { ...request, runId: 'other' }))
        .resolves.toMatchObject({ error: { code: 'ERR_CIRCUIT_BREAKER_OPEN' } });
      expect(release).not.toHaveBeenCalled();
      refuse.mockClear();
      kill(-pgid, 'SIGKILL');
      // Even after close, a denied group probe must keep the lease until ESRCH.
      await vi.waitFor(() => expect(refuse).toHaveBeenCalledWith(-pgid, 0), { timeout: 2_000 });
      expect(release).not.toHaveBeenCalled();
      refuse.mockRestore();
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1), { timeout: 2_000 });
      expect(() => kill(-pgid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      pgid = 0;
      await expect(registry.runTurnWithFallbackDecision('grok', request)).resolves.toMatchObject({ outcome: 'completed' });
      expect(registry.getCircuitState('grok').state).toBe('closed');
    } finally {
      refuse.mockRestore();
      if (pgid > 1) {
        try { kill(-pgid, 'SIGKILL'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      await owner.return?.();
    }
  });

  it.each(['global first', 'turn first', 'sync falsy throw'])(
    'waits for teardown and preserves the first abortAll rejection (%s)', async (order) => {
      const globalError = order === 'sync falsy throw' ? undefined : new Error('global');
      const turnError = new Error('turn');
      let rejectTurn!: (error: unknown) => void;
      let rejectGlobal!: (error: unknown) => void;
      let pid = 0;
      const local = new Promise<never>((_, reject) => { rejectTurn = reject; });
      const global = new Promise<never>((_, reject) => { rejectGlobal = reject; });
      const registry = createDefaultByosDriverRegistry({
        grok: { binaryPath: FIXTURE_PATHS.grok },
        processGroupController: {
          registerProcess(params) {
            pid = params.pid;
            return { ...params, terminate: () => local };
          },
          terminateRun: () => local,
          terminateAll() {
            if (order === 'sync falsy throw') throw globalError;
            return global;
          },
        },
      });
      const release = vi.spyOn(registry.getCircuitBreaker(), 'releaseHalfOpenProbe');
      const old = registry.runTurn('grok', { ...turn, prompt: 'SCENARIO:hang_timeout' })[Symbol.asyncIterator]();
      let closed = false;
      const observe = (message: unknown) => {
        const child = (message as { process: ChildProcess }).process;
        child.once('close', () => { if (child.pid === pid) closed = true; });
      };
      const children = channel('child_process');
      children.subscribe(observe);
      try {
        await expect(old.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
        let settled = false;
        const observed = registry.abortAll().finally(() => { settled = true; });
        const expected = order === 'turn first' ? turnError : globalError;
        const check = expect(observed).rejects.toBe(expected);
        if (order === 'turn first') {
          rejectTurn(turnError);
          await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
          expect(settled).toBe(false);
          rejectGlobal(globalError);
        } else {
          if (order === 'global first') rejectGlobal(globalError);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(settled).toBe(false);
          rejectTurn(turnError);
        }
        await check;
        expect(closed).toBe(true);
        expect(release).toHaveBeenCalledTimes(1);
        await expect(registry.runTurnWithFallbackDecision('grok', turn)).resolves.toMatchObject({ outcome: 'completed' });
      } finally {
        children.unsubscribe(observe);
        await old.return?.();
      }
    },
  );
});

describe('early interruption and cached cancellation failures', () => {
  const hang = { ...turn, prompt: 'SCENARIO:hang_timeout' };
  const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));
  function killFixtureGroup(pgid: number) {
    if (pgid <= 1) return;
    try { process.kill(-pgid, 'SIGKILL'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }

  it.each(['fence', 'fence with caller', 'registration'])(
    'holds the half-open turn across delayed EPERM during %s', async (mode) => {
      let pgid = 0;
      let now = 0;
      let revoked = false;
      let revoke!: () => void;
      const snapshot = () => ({ sessionId: 'test', fenceEpoch: 1, revoked, reason: 'test' });
      const caller = mode === 'fence' ? undefined : new AbortController();
      const breaker = new DriverCircuitBreaker({ now: () => now, cooldownMs: 100, failureThreshold: 1 });
      const release = vi.spyOn(breaker, 'releaseHalfOpenProbe');
      const registry = createDefaultByosDriverRegistry({ grok: { binaryPath: FIXTURE_PATHS.grok }, circuitBreaker: breaker });
      breaker.recordFailure('grok', protocolFailure);
      now = 100;
      const denied = Object.assign(new Error('delayed refusal'), { code: 'EPERM' });
      const terminate = vi.fn(async () => { await nextTick(); throw denied; });
      const stream = registry.runTurn('grok', {
        ...hang, abortSignal: caller?.signal,
        sessionFence: {
          fenceId: 'test', checkSync: snapshot,
          onRevoke(listener) {
            revoke = () => { revoked = true; listener(snapshot()); };
            return () => {};
          },
        },
        processGroupController: {
          registerProcess(params) {
            pgid = params.pgid;
            if (mode === 'registration') caller!.abort();
            return { ...params, terminate };
          },
          async terminateRun() { throw denied; },
        },
      });
      const drain = async () => {
        for await (const event of stream) {
          if (event.type === 'session_started' && mode !== 'registration') revoke();
        }
      };
      try {
        await expect(settlesBeforeTimeout(drain())).rejects.toMatchObject({
          code: mode === 'registration' ? 'ERR_PROCESS_ABORTED' : 'ERR_SESSION_FENCE_REVOKED',
        });
        expect(terminate).toHaveBeenCalledTimes(1);
        await expect(terminate.mock.results[0]!.value).rejects.toBe(denied);
        expect(process.kill(-pgid, 0)).toBe(true);
        expect(release).not.toHaveBeenCalled();
        await expect(registry.runTurnWithFallbackDecision('grok', turn))
          .resolves.toMatchObject({ error: { code: 'ERR_RUN_ALREADY_ACTIVE' } });
        await expect(registry.runTurnWithFallbackDecision('grok', { ...turn, runId: 'other' }))
          .resolves.toMatchObject({ error: { code: 'ERR_CIRCUIT_BREAKER_OPEN' } });
      } finally {
        killFixtureGroup(pgid);
      }
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1), { timeout: 2_000 });
      expect(() => process.kill(-pgid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      for (const runId of [turn.runId, 'other']) {
        await expect(registry.runTurnWithFallbackDecision('grok', { ...turn, runId }))
          .resolves.toMatchObject({ outcome: 'completed' });
      }
      expect(registry.getCircuitState('grok').state).toBe('closed');
    },
  );

  it.each([new Error('sync'), undefined])(
    'keeps cached EPERM ahead of synchronous terminateAll failure %s and waits for the slow turn', async (later) => {
      const denied = Object.assign(new Error('first'), { code: 'EPERM' });
      const pids = new Map<string, number>();
      let failSlow!: (reason: Error) => void;
      const slow = new Promise<never>((_, reject) => { failSlow = reject; });
      const terminateAll = vi.fn(() => { throw later; });
      const registry = createDefaultByosDriverRegistry({
        grok: { binaryPath: FIXTURE_PATHS.grok },
        processGroupController: {
          registerProcess(params) {
            pids.set(params.runId, params.pgid);
            return { ...params, terminate: () => params.runId === 'retained' ? Promise.reject(denied) : slow };
          },
          async terminateRun() { throw denied; },
          terminateAll,
        },
      });
      const owners = ['retained', 'slow'].map(runId =>
        registry.runTurn('grok', { ...hang, runId })[Symbol.asyncIterator]());
      try {
        for (const owner of owners) {
          await expect(owner.next()).resolves.toMatchObject({ value: { type: 'session_started' } });
        }
        await expect(registry.abortTurn('grok', 'retained')).rejects.toBe(denied);
        let settled = false;
        const observed = registry.abortAll().then(() => undefined, error => error).finally(() => { settled = true; });
        await nextTick();
        expect(terminateAll).toHaveBeenCalledOnce();
        expect(settled).toBe(false);
        failSlow(new Error('slow failure'));
        await expect(settlesBeforeTimeout(observed)).resolves.toBe(denied);
        expect(() => process.kill(-pids.get('slow')!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        expect(process.kill(-pids.get('retained')!, 0)).toBe(true);
        pids.delete('slow');
      } finally {
        failSlow(new Error('cleanup'));
        for (const pid of pids.values()) killFixtureGroup(pid);
        for (const owner of owners) await owner.return?.();
      }
    },
  );
});

describe('R2 error and diagnostic regressions', () => {
  const marker = 'synthetic-private-value';
  const wrap = (cause: unknown) => new ByosDriverError('ERR_PROCESS_NON_ZERO_EXIT', 'outer', { cause });

  it('sanitizes aggregate members on a registry outcome even with unlimited inspection depth', async () => {
    const cause = new AggregateError([new Error(`Authorization: Bearer ${marker}`)], 'aggregate');
    const registry = createDefaultByosDriverRegistry({
      grok: { binaryPath: FIXTURE_PATHS.grok, onModelRejected() { throw cause; } },
    });
    const result = await registry.runTurnWithFallbackDecision('grok', { ...turn, model: 'off-catalog' });
    if (result.outcome !== 'failed') throw new Error('Expected rejected turn');
    expect(result.error.cause).toBeInstanceOf(AggregateError);
    expect(result.error.cause).toMatchObject({ errors: [{ message: 'Authorization: [REDACTED]' }] });
    expect(inspect(result.error)).not.toContain(marker);
    expect(inspect(result.error, { depth: null })).not.toContain(marker);
  });

  it.each([0, false, null, undefined, 1n, NaN])('keeps a clean Error with cause %s intact', (primitive) => {
    const clean = new Error('ok', { cause: primitive });
    const cause = wrap(clean).cause as Error;
    expect(cause).toBe(clean);
    expect(cause.cause).toBe(primitive);
    expect(wrap(primitive).cause).toBe(primitive);
  });

  it('preserves clean aggregates with shared siblings and bounds cyclic or oversized arrays', () => {
    const member = new Error('benign', { cause: false });
    const clean = new AggregateError([member, member, 0, null], 'aggregate', { cause: member });
    expect(wrap(clean).cause).toBe(clean);
    const cycle = new AggregateError([], 'cycle');
    cycle.errors.push(cycle);
    expect(wrap(cycle).cause).toMatchObject({ errors: ['[REDACTED]'] });
    const large = new AggregateError([...Array(16).fill(0), new Error(marker)], 'large');
    const bounded = wrap(large).cause as AggregateError;
    expect(bounded.errors).toEqual([...Array(16).fill(0), '[REDACTED]']);
    expect(inspect(bounded, { depth: null })).not.toContain(marker);
    const custom = Object.assign(new Error('ordinary'), { errors: [`token=${marker}`] });
    expect(wrap(custom).cause).toMatchObject({ errors: ['token=[REDACTED]'] });
  });

  it.each(['credential ', 'private_key '])('redacts exit-17 stderr tagged %j across all diagnostics', async (prefix) => {
    const { binaryPath } = makeBinary(`
if (process.argv.includes('--version')) console.log('grok 2.0.25');
else {
  console.error(${JSON.stringify(prefix + marker)});
  process.exitCode = 17;
}
`);
    const onAlert = vi.fn();
    const registry = createDefaultByosDriverRegistry({
      grok: { binaryPath }, circuitBreakerOptions: { failureThreshold: 1, onAlert },
    });
    const result = await registry.runTurnWithFallbackDecision('grok', turn);
    if (result.outcome !== 'circuit_open_fallback_required') throw new Error('Expected explicit fallback');
    expect(result.error).toMatchObject({ code: 'ERR_PROCESS_NON_ZERO_EXIT', details: { exitCode: 17 } });
    expect(result.events).toContainEqual(expect.objectContaining({ type: 'error' }));
    expect(onAlert).toHaveBeenCalledOnce();
    for (const diagnostic of [
      result.error.message, result.events, result.fallbackReason,
      onAlert.mock.calls, registry.getCircuitState('grok'),
    ]) {
      const rendered = inspect(diagnostic, { depth: null });
      expect(rendered).toContain('[REDACTED]');
      expect(rendered).not.toContain(marker);
    }
  });
});
