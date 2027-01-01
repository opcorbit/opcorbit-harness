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
    'secret=',
    'password:',
    'private_key ',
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
  tool_call: { name: 'lookup', model: 'grok-4.7', arguments: { model: ${JSON.stringify(forbiddenModel)} } },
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
