import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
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
