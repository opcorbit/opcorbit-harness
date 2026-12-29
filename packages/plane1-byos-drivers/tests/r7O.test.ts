import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ByosDriverRegistry,
  DriverCircuitBreaker,
  GrokByosDriver,
  createDefaultByosDriverRegistry,
  type ByosDriverErrorCode,
  type ByosDriverId,
  type ByosResumeTurnRequest,
  type ByosStreamEvent,
  type ByosTurnRequest,
  type CircuitBreakerFallbackDecision,
} from '../src/index';
import {
  FIXTURE_PATHS,
  collectEvents,
  createAuthoritativeAgyAuthOptions,
  createValidAuthContext,
} from './helpers';

const drivers = ['agy', 'codex', 'grok'] as const;
const methods = ['run', 'resume'] as const;
type Method = (typeof methods)[number];
type Surface = 'stream' | 'outcome';
type VersionAnswer = 'supported' | 'unsupported' | 'unavailable';

const supportedOutput = {
  agy: 'agy 1.6.4',
  codex: 'codex-cli 0.180.0-alpha.5.1',
  grok: 'grok 2.0.25 (public 1.0.116) [unified]',
};
const upperEdge = { agy: '2.0.0', codex: '1.0.0', grok: '3.0.0' };
const lowerEdge = { agy: '1.6.0', codex: '0.100.0-0', grok: '1.0.100' };
const belowFloor = { agy: '1.5.99', codex: '0.99.99', grok: '1.0.99' };
const freshSession = {
  agy: 'agy_conv_fresh_001',
  codex: 'codex_thread_001',
  grok: 'grok_sess_001',
};
const fallbackChannel = { agy: 'byos', codex: 'byok', grok: 'manual_handoff' };
const resumedSession = 'r7o_synthetic_session';
const root = mkdtempSync(join(tmpdir(), 'r7o-fixtures-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function versionLine(driverId: ByosDriverId, version: string): string {
  return `${driverId} v${version}`;
}

function makeFixture(
  directory: string,
  driverId: ByosDriverId,
  output: string,
  fd: 1 | 2 = 1,
  exitCode = 0,
) {
  mkdirSync(directory, { recursive: true });
  const binary = join(directory, driverId);
  const trace = join(directory, `${driverId}.trace`);
  const versionFile = join(directory, `${driverId}.version`);
  writeFileSync(versionFile, output);
  writeFileSync(trace, '');
  writeFileSync(
    binary,
    `#!${process.execPath}
(async () => {
  const { appendFileSync, readFileSync, writeFileSync } = await import('node:fs');
  const args = process.argv.slice(2);
  const step = args.includes('--version') ? 'version' : args.includes('--help') ? 'help' : 'execute';
  appendFileSync(${JSON.stringify(trace)}, step + '\\n');
  if (step === 'version') {
    writeFileSync(${fd}, readFileSync(${JSON.stringify(versionFile)}));
    process.exitCode = ${exitCode};
    return;
  }
  await import(${JSON.stringify(pathToFileURL(FIXTURE_PATHS[driverId]).href)});
})().catch((error) => { console.error(error); process.exitCode = 1; });
`,
    { mode: 0o700 },
  );
  return {
    binary,
    setVersion: (version: string) => writeFileSync(versionFile, version),
    steps: () => readFileSync(trace, 'utf8').split('\n').filter(Boolean),
  };
}

function makeRegistry(
  driverId: ByosDriverId,
  binary: string,
  breaker?: DriverCircuitBreaker,
) {
  const paths = { ...FIXTURE_PATHS, [driverId]: binary };
  return createDefaultByosDriverRegistry({
    agy: { binaryPath: paths.agy, ...createAuthoritativeAgyAuthOptions() },
    codex: { binaryPath: paths.codex },
    grok: { binaryPath: paths.grok },
    circuitBreaker: breaker,
  });
}

function requestFor(driverId: ByosDriverId): ByosResumeTurnRequest {
  return {
    runId: 'r7o_synthetic_run',
    sessionId: resumedSession,
    prompt: 'offline synthetic request',
    authContext: driverId === 'agy' ? createValidAuthContext('agy') : undefined,
    sourceEnv: { PATH: dirname(process.execPath), HOME: root },
  };
}

function stream(
  registry: ByosDriverRegistry,
  driverId: ByosDriverId,
  method: Method,
  request: ByosResumeTurnRequest,
) {
  return method === 'resume'
    ? registry.resumeTurn(driverId, request)
    : registry.runTurn(driverId, request);
}

async function invoke(
  registry: ByosDriverRegistry,
  driverId: ByosDriverId,
  method: Method,
  surface: Surface,
  request: ByosResumeTurnRequest,
) {
  if (surface === 'outcome') {
    const outcome = method === 'resume'
      ? await registry.resumeTurnWithFallbackDecision(driverId, request)
      : await registry.runTurnWithFallbackDecision(driverId, request);
    return outcome.outcome === 'completed'
      ? { outcome: outcome.outcome, events: outcome.events, terminal: outcome.terminalEvent }
      : {
          outcome: outcome.outcome,
          events: outcome.events,
          error: outcome.error,
          decision: outcome.outcome === 'circuit_open_fallback_required' ? outcome.fallbackDecision : undefined,
        };
  }

  const events: ByosStreamEvent[] = [];
  try {
    for await (const event of stream(registry, driverId, method, request)) {
      events.push(event);
    }
    return {
      outcome: 'completed',
      events,
      terminal: events.find((event) => event.type === 'turn_completed'),
    };
  } catch (error) {
    const decision = (error as { fallbackDecision?: CircuitBreakerFallbackDecision })?.fallbackDecision;
    return { outcome: decision ? 'circuit_open_fallback_required' : 'failed', events, error, decision };
  }
}

function expectFallback(
  decision: CircuitBreakerFallbackDecision | undefined,
  driverId: ByosDriverId,
  kind: 'unsupported_cli_version' | 'malformed_json',
) {
  expect(decision).toMatchObject({
    driverId,
    lastFailureKind: kind,
    fallbackTarget: { channel: fallbackChannel[driverId] },
    silentDowngradeForbidden: true,
    requiresExplicitConfirmation: true,
    fallbackReason: expect.stringContaining(kind),
    explicitDowngradeNotice: expect.stringContaining('禁止静默降档'),
  });
}

describe('R7O default registry version gate', () => {
  it.each(drivers)('supported baseline control: %s runs and resumes without an explicit health check', async (driverId) => {
    const registry = makeRegistry(driverId, FIXTURE_PATHS[driverId]);
    for (const method of methods) {
      const result = await invoke(registry, driverId, method, 'outcome', requestFor(driverId));
      expect(result).toMatchObject({
        outcome: 'completed',
        terminal: {
          type: 'turn_completed',
          sessionId: method === 'resume' ? resumedSession : freshSession[driverId],
        },
      });
    }
    expect(registry.getCircuitState(driverId).state).toBe('closed');
  });

  it.each(drivers.flatMap((driver) => methods.map((method) => [driver, method] as const)))(
    'cold 99.0.1: %s %s rejects before dispatch and surfaces explicit fallback',
    async (driverId, method) => {
      const directory = join(root, `cold-${driverId}-${method}`);
      const primary = makeFixture(directory, driverId, versionLine(driverId, '99.0.1'));
      const agy = driverId === 'agy' ? primary : makeFixture(directory, 'agy', supportedOutput.agy);
      const codex = driverId === 'codex' ? primary : makeFixture(directory, 'codex', supportedOutput.codex);
      const grok = driverId === 'grok' ? primary : makeFixture(directory, 'grok', supportedOutput.grok);
      const registry = createDefaultByosDriverRegistry({
        agy: { binaryPath: agy.binary, ...createAuthoritativeAgyAuthOptions() },
        codex: { binaryPath: codex.binary },
        grok: { binaryPath: grok.binary },
      });
      const request = requestFor(driverId);
      const outcome = await invoke(registry, driverId, method, 'outcome', request);
      const expectedTraces = drivers.map((id) => id === driverId ? ['version'] : []);
      expect({
        outcome: outcome.outcome,
        invocations: [agy.steps(), codex.steps(), grok.steps()],
      }).toEqual({ outcome: 'circuit_open_fallback_required', invocations: expectedTraces });
      expect(outcome.events).toEqual([]);
      expect(outcome.error).toMatchObject({ code: 'ERR_CLI_VERSION_UNSUPPORTED', driverId });
      expectFallback(outcome.decision, driverId, 'unsupported_cli_version');
      expect(outcome.decision?.fallbackReason).toContain('99.0.1');
      await expect(collectEvents(stream(registry, driverId, method, request))).rejects.toMatchObject({
        code: 'ERR_CIRCUIT_BREAKER_OPEN',
        fallbackDecision: outcome.decision,
      });
      expect(primary.steps()).toEqual(['version']);
      expect(registry.getCircuitState(driverId)).toMatchObject({ state: 'open', totalFailures: 1 });
    },
  );

  it.each(drivers)('supported stop and resume: %s aborts an active run and preserves the session', async (driverId) => {
    const fixture = makeFixture(join(root, `stop-${driverId}`), driverId, supportedOutput[driverId]);
    const registry = makeRegistry(driverId, fixture.binary);
    const request = requestFor(driverId);
    let sessionId: string | null = null;
    const stopped = async () => {
      for await (const event of registry.runTurn(driverId, { ...request, prompt: 'SCENARIO:hang_timeout' })) {
        if (event.type === 'session_started') {
          sessionId = event.sessionId;
          expect(await registry.abortTurn(driverId, request.runId, 'r7o_operator_stop')).toMatchObject({
            aborted: true,
            reason: 'r7o_operator_stop',
          });
        }
      }
    };
    await expect(stopped()).rejects.toMatchObject({ code: 'ERR_PROCESS_ABORTED' });
    expect(sessionId).toBe(freshSession[driverId]);
    if (!sessionId) throw new Error('Expected the aborted turn to return its session ID');
    const recovered = await registry.resumeTurnWithFallbackDecision(driverId, { ...request, sessionId });
    expect(recovered).toMatchObject({ outcome: 'completed', terminalEvent: { sessionId } });
    expect(registry.getCircuitState(driverId)).toMatchObject({ state: 'closed', totalFailures: 0 });
  });

  it('probes again after a supported turn and only resumes after the version is restored and cooldown elapses', async () => {
    const fixture = makeFixture(join(root, 'rollback'), 'codex', supportedOutput.codex);
    let now = 0;
    const registry = makeRegistry('codex', fixture.binary, new DriverCircuitBreaker({ now: () => now, cooldownMs: 100 }));
    const request = requestFor('codex');
    expect(await registry.runTurnWithFallbackDecision('codex', request)).toMatchObject({ outcome: 'completed' });
    fixture.setVersion('codex-cli 99.0.1');
    expect(await registry.resumeTurnWithFallbackDecision('codex', request)).toMatchObject({
      outcome: 'circuit_open_fallback_required',
      error: { code: 'ERR_CLI_VERSION_UNSUPPORTED' },
    });
    fixture.setVersion(supportedOutput.codex);
    expect(await registry.resumeTurnWithFallbackDecision('codex', request)).toMatchObject({
      error: { code: 'ERR_CIRCUIT_BREAKER_OPEN' },
    });
    now = 100;
    expect(await registry.resumeTurnWithFallbackDecision('codex', request)).toMatchObject({
      outcome: 'completed',
      terminalEvent: { sessionId: resumedSession },
    });
    expect(fixture.steps()).toEqual(['version', 'execute', 'version', 'version', 'help', 'execute']);
    expect(registry.getCircuitState('codex')).toMatchObject({ state: 'closed', consecutiveFailures: 0 });
  });

  it('respects the version breaker threshold override without permitting the incompatible turn', async () => {
    const fixture = makeFixture(join(root, 'threshold'), 'grok', 'grok 99.0.1');
    const registry = makeRegistry('grok', fixture.binary, new DriverCircuitBreaker({
      tripImmediatelyOnVersionDrift: false,
      failureThreshold: 2,
    }));
    const request = requestFor('grok');
    expect(await registry.runTurnWithFallbackDecision('grok', request)).toMatchObject({
      outcome: 'failed', fallbackTriggered: false, error: { code: 'ERR_CLI_VERSION_UNSUPPORTED' },
    });
    expect(await registry.resumeTurnWithFallbackDecision('grok', request)).toMatchObject({
      outcome: 'circuit_open_fallback_required', fallbackTriggered: true,
      error: { code: 'ERR_CLI_VERSION_UNSUPPORTED' },
    });
    expect(fixture.steps()).toEqual(['version', 'version']);
  });

  it('preserves manual registration, including replacement of a default driver', async () => {
    const fixture = makeFixture(join(root, 'manual'), 'grok', supportedOutput.grok);
    const manualDriver = new GrokByosDriver({ binaryPath: fixture.binary });
    const registries = [
      new ByosDriverRegistry().register(manualDriver),
      makeRegistry('grok', FIXTURE_PATHS.grok).register(manualDriver),
    ];
    for (const registry of registries) {
      expect(await registry.runTurnWithFallbackDecision('grok', requestFor('grok'))).toMatchObject({ outcome: 'completed' });
    }
    expect(fixture.steps()).toEqual(['execute', 'execute']);
  });

  it('does not dispatch a pre-aborted turn or revive a revoked resume fence', async () => {
    const fixture = makeFixture(join(root, 'stopped'), 'grok', supportedOutput.grok);
    const registry = makeRegistry('grok', fixture.binary);
    const request = requestFor('grok');
    const blockedRun: ByosTurnRequest = { ...request, abortSignal: AbortSignal.abort('operator_stop') };
    await expect(collectEvents(registry.runTurn('grok', blockedRun))).rejects.toMatchObject({ code: 'ERR_PROCESS_ABORTED' });
    await expect(collectEvents(registry.resumeTurn('grok', {
      ...request,
      sessionFence: {
        fenceId: 'r7o_revoked_fence',
        checkSync: () => ({ sessionId: resumedSession, fenceEpoch: 2, revoked: true }),
      },
    }))).rejects.toMatchObject({ code: 'ERR_SESSION_FENCE_REVOKED' });
    expect(fixture.steps()).not.toContain('execute');
    expect(registry.getCircuitState('grok')).toMatchObject({ state: 'closed', totalFailures: 0 });
  });

  it('uses the execution cwd for relative PATH lookup', async () => {
    const packageDir = process.cwd();
    const fixtureRelativeDir = 'relative-fixture-bin';
    const probeCwd = mkdtempSync(join(packageDir, '.r7o-cwd-'));
    try {
      const lookup = join(probeCwd, fixtureRelativeDir);
      const working = join(probeCwd, 'execution-cwd');
      const supported = makeFixture(lookup, 'grok', supportedOutput.grok);
      // Identical PATH strings select different executables from the parent and execution directories.
      const relativePath = `${probeCwd.slice(packageDir.length + 1)}/${fixtureRelativeDir}`;
      const anchored = makeFixture(join(working, relativePath), 'grok', 'grok 99.0.1');
      const registry = makeRegistry('grok', 'grok');
      expect(await registry.runTurnWithFallbackDecision('grok', {
        ...requestFor('grok'), cwd: working, sourceEnv: { PATH: relativePath, HOME: root },
      })).toMatchObject({
        outcome: 'circuit_open_fallback_required',
        error: { code: 'ERR_CLI_VERSION_UNSUPPORTED' },
      });
      expect(supported.steps()).toEqual([]);
      expect(anchored.steps()).toEqual(['version']);
    } finally {
      rmSync(probeCwd, { recursive: true, force: true });
    }
  });

  it('checks 1152 distinct version, circuit, routing and caller combinations', async () => {
    const reports = [
      { label: 'pinned', output: (id: ByosDriverId) => supportedOutput[id], answer: 'supported' },
      { label: 'inclusive-floor', output: (id: ByosDriverId) => versionLine(id, lowerEdge[id]), answer: 'supported' },
      { label: 'below-floor', output: (id: ByosDriverId) => versionLine(id, belowFloor[id]), answer: 'unsupported' },
      { label: 'exclusive-ceiling', output: (id: ByosDriverId) => versionLine(id, upperEdge[id]), answer: 'unsupported' },
      { label: 'major-jump', output: (id: ByosDriverId) => versionLine(id, '99.0.1'), answer: 'unsupported' },
      { label: 'malformed', output: (id: ByosDriverId) => `${id}: version unavailable`, answer: 'unsupported' },
      { label: 'empty', output: () => '', answer: 'unsupported' },
      { label: 'nonzero-exit', output: (id: ByosDriverId) => supportedOutput[id], answer: 'unavailable' },
    ] as const satisfies readonly {
      label: string;
      output: (id: ByosDriverId) => string;
      answer: VersionAnswer;
    }[];
    const circuits = ['closed', 'open', 'half_open'] as const;
    const routes = ['absolute', 'search-path'] as const;
    const fds = [1, 2] as const;
    const surfaces = ['stream', 'outcome'] as const;
    const seen = new Set<string>();
    const pending: (() => Promise<void>)[] = [];

    for (const driverId of drivers) {
      for (const method of methods) {
        for (const report of reports) {
          for (const state of circuits) {
            for (const route of routes) {
              for (const fd of fds) {
                for (const surface of surfaces) {
                  // Distinguish silent output from a whitespace-only version banner.
                  const exitCode = report.label === 'nonzero-exit' ? (fd === 1 ? 1 : 42) : 0;
                  const output = report.label === 'empty' && fd === 2 ? '\n' : report.output(driverId);
                  const key = JSON.stringify([driverId, method, state, route, output, fd, exitCode, surface]);
                  expect(seen.has(key), key).toBe(false);
                  seen.add(key);
                  pending.push(async () => {
                    const directory = mkdtempSync(join(root, 'case-'));
                    try {
                      const fixture = makeFixture(directory, driverId, output, fd, exitCode);
                      let now = 0;
                      const breaker = new DriverCircuitBreaker({ now: () => now, cooldownMs: 100, failureThreshold: 1 });
                      if (state !== 'closed') {
                        breaker.recordFailure(driverId, {
                          failureKind: 'malformed_json', errorCode: 'ERR_PROTOCOL_MALFORMED_JSON',
                        });
                      }
                      if (state === 'half_open') now = 100;
                      const registry = makeRegistry(driverId, route === 'absolute' ? fixture.binary : driverId, breaker);
                      const result = await invoke(registry, driverId, method, surface, {
                        ...requestFor(driverId),
                        sourceEnv: { PATH: [directory, dirname(process.execPath)].join(delimiter), HOME: root },
                      });

                      const expectedCode: ByosDriverErrorCode | undefined = state === 'open'
                        ? 'ERR_CIRCUIT_BREAKER_OPEN'
                        : report.answer === 'unsupported' ? 'ERR_CLI_VERSION_UNSUPPORTED'
                          : report.answer === 'unavailable' ? 'ERR_CLI_BINARY_UNAVAILABLE' : undefined;
                      if (expectedCode === undefined) {
                        expect(result, key).toMatchObject({
                          outcome: 'completed',
                          terminal: { sessionId: method === 'resume' ? resumedSession : freshSession[driverId] },
                        });
                        expect(fixture.steps(), key).toEqual(
                          driverId === 'codex' && method === 'resume'
                            ? ['version', 'help', 'execute'] : ['version', 'execute'],
                        );
                        expect(registry.getCircuitState(driverId).state, key).toBe('closed');
                        return;
                      }
                      const expectedFallback = expectedCode !== 'ERR_CLI_BINARY_UNAVAILABLE';
                      expect(result, key).toMatchObject({
                        outcome: expectedFallback ? 'circuit_open_fallback_required' : 'failed',
                        events: [],
                        error: { code: expectedCode, driverId },
                      });
                      expect(fixture.steps(), key).toEqual(state === 'open' ? [] : ['version']);
                      if (expectedFallback) {
                        expectFallback(result.decision, driverId, state === 'open' ? 'malformed_json' : 'unsupported_cli_version');
                        expect(registry.getCircuitState(driverId).state, key).toBe('open');
                      } else {
                        expect(result.decision, key).toBeUndefined();
                        expect(registry.getCircuitState(driverId).state, key).toBe(state);
                      }
                    } finally {
                      rmSync(directory, { recursive: true, force: true });
                    }
                  });
                }
              }
            }
          }
        }
      }
    }

    for (let offset = 0; offset < pending.length; offset += 12) {
      const batch = await Promise.allSettled(pending.slice(offset, offset + 12).map((run) => run()));
      const failed = batch.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    }
    expect(seen.size).toBe(pending.length);
    expect(seen.size).toBe(1152);
    console.log(`R7O_CASES=${seen.size}`);
  }, 120_000);
});
