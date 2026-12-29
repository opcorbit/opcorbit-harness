import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ByosDriverError,
  createDefaultByosDriverRegistry,
  probeBinaryVersion,
  type ByosDriverId,
} from '../src/index';
import { FIXTURE_PATHS, createAuthoritativeAgyAuthOptions, createValidAuthContext } from './helpers';

const drivers = ['agy', 'codex', 'grok'] as const;
const transports = ['stderr', 'terminal'] as const;
type Transport = (typeof transports)[number];

const fixtureSource = (probeFixture: string) => `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('--help')) {
  await import(${JSON.stringify(pathToFileURL(probeFixture).href)});
} else {
  const input = process.env.XDG_STATE_HOME;
  const { driverId, message, transport } = JSON.parse(readFileSync(input, 'utf8'));
  appendFileSync(input + '.starts', 'started\\n');
  if (transport === 'stderr') {
    process.stderr.write(message + '\\n');
    process.exitCode = 17;
  } else {
    const frames = {
      agy: { event: 'result', result: { status: 'ERROR', error: message } },
      codex: { type: 'turn.failed', error: { message } },
      grok: { type: 'error', error: { message } },
    };
    process.stdout.write(JSON.stringify(frames[driverId]) + '\\n');
  }
}
`;

const pendingFixtureWork = new Set<Promise<unknown>>();
const fixtureShutdown = new AbortController();
let fixtures: string;
let binaryPaths: Record<ByosDriverId, string>;

function trackFixtureWork<T>(start: () => Promise<T>): Promise<T> {
  const work = start();
  pendingFixtureWork.add(work);
  const untrack = () => { pendingFixtureWork.delete(work); };
  void work.then(untrack, untrack);
  return work;
}

async function runDriverWorkers(
  signal: AbortSignal,
  run: (driverId: ByosDriverId, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  signal.throwIfAborted();
  const stopPeers = new AbortController();
  const workerSignal = AbortSignal.any([signal, stopPeers.signal, fixtureShutdown.signal]);
  const results = await trackFixtureWork(() => Promise.allSettled(drivers.map(async (driverId) => {
    try {
      await run(driverId, workerSignal);
    } catch (error) {
      stopPeers.abort();
      throw error;
    }
  })));
  const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
  if (failures.length) throw new AggregateError(failures, 'R8G driver workers failed');
  signal.throwIfAborted();
}

beforeAll(async () => {
  fixtures = await mkdtemp(join(tmpdir(), 'r8g-fixture-'));
  binaryPaths = {
    agy: join(fixtures, 'agy', 'cli.mjs'),
    codex: join(fixtures, 'codex', 'cli.mjs'),
    grok: join(fixtures, 'grok', 'cli.mjs'),
  };
  for (const driverId of drivers) {
    await mkdir(dirname(binaryPaths[driverId]));
    await writeFile(binaryPaths[driverId], fixtureSource(FIXTURE_PATHS[driverId]), { mode: 0o700 });
  }
});

afterAll(async () => {
  fixtureShutdown.abort();
  await Promise.allSettled(pendingFixtureWork);
  await rm(fixtures, { recursive: true, force: true });
  console.log('R8G_FIXTURE_CLEANUP=complete');
}, 30_000);

function createRegistry(failureThreshold = 2_000) {
  return createDefaultByosDriverRegistry({
    agy: { binaryPath: binaryPaths.agy, ...createAuthoritativeAgyAuthOptions() },
    codex: { binaryPath: binaryPaths.codex },
    grok: { binaryPath: binaryPaths.grok },
    circuitBreakerOptions: { failureThreshold },
  });
}

function runFixture(
  registry: ReturnType<typeof createRegistry>,
  driverId: ByosDriverId,
  transport: Transport,
  message: string,
  shouldSpawn = true,
) {
  return trackFixtureWork(async () => {
    fixtureShutdown.signal.throwIfAborted();
    const directory = await mkdtemp(join(dirname(binaryPaths[driverId]), 'case-'));
    const input = join(directory, 'scenario.json');
    await writeFile(input, JSON.stringify({ driverId, transport, message }));
    const outcome = await registry.runTurnWithFallbackDecision(driverId, {
      runId: 'r8g-synthetic',
      prompt: 'synthetic request',
      cwd: directory,
      timeoutMs: 10_000,
      authContext: driverId === 'agy' ? createValidAuthContext('agy') : undefined,
      sourceEnv: { PATH: dirname(process.execPath), XDG_STATE_HOME: input },
    });
    if (shouldSpawn) {
      expect(await readFile(input + '.starts', 'utf8')).toBe('started\n');
    } else {
      await expect(readFile(input + '.starts', 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
    return outcome;
  });
}

async function readFailure(
  registry: ReturnType<typeof createRegistry>,
  driverId: ByosDriverId,
  transport: Transport,
  message: string,
) {
  const result = await runFixture(registry, driverId, transport, message);
  if (result.outcome !== 'failed') {
    throw new Error(`Expected failed ${driverId} ${transport} outcome, got ${result.outcome}`);
  }
  expect(result.error).toBeInstanceOf(ByosDriverError);
  expect(result.error).toMatchObject({
    code: 'ERR_PROCESS_NON_ZERO_EXIT',
    driverId,
    httpStatus: 502,
    retryable: false,
  });
  expect(result.error.message).toContain(message);
  expect(result.error.details?.exitCode).toBe(transport === 'stderr' ? 17 : undefined);
  return result.error.details?.failureKind;
}

const diagnostics = [
  ['quota exhausted', true],
  ['quota exceeded', true],
  ['Your quota is exhausted', true],
  ['The quota has been exhausted', true],
  ['API quota exhausted', true],
  ['Daily quota limit exceeded', true],
  ['Request quota has been exceeded', true],
  ['Quota for this account has been exhausted', true],
  ['You exceeded your current quota, please check your plan and billing details.', true],
  ['You have exhausted your subscription quota.', true],
  ['QUOTA_EXHAUSTED', true],
  ['insufficient_quota', true],
  ['connection refused', false],
  ['429', false],
  ['Too Many Requests', false],
  ['rate limit exceeded', false],
  ['RESOURCE_EXHAUSTED', false],
  ['quota', false],
  ['quota is not exhausted', false],
  ['no quota exhausted error occurred', false],
  ['not a quota exhausted error', false],
  ['quota exhausted: false', false],
  ['quota exhausted? no', false],
  ['quota exhausted (false alarm)', false],
  ['quota exhausted was ruled out', false],
  ['could not determine whether quota was exhausted', false],
  ['warning: quota nearly exhausted', false],
  ['cannot open /tmp/quota_exhausted.log', false],
  ['quota-exhausted.json', false],
  ['quota_exhausted.log', false],
  ['failed to load "quota exhausted"', false],
  ['quota exceeded report.csv', false],
] as const;

const contexts = [
  (message: string) => message,
  (message: string) => `Error: ${message}`,
  (message: string) => `429 ${message}`,
  (message: string) => `HTTP 429 Too Many Requests: ${message}`,
  (message: string) => `status=429: ${message}`,
  (message: string) => `HTTP 503 Service Unavailable: ${message}`,
];

const scopedDiagnostics = [
  ['429 synthetic quota exhausted', true],
  ['HTTP 429: provider quota exhausted', true],
  ['429 tenant quota has been exhausted', true],
  ['HTTP 429: Atlas-1 project quota exceeded', true],
  ['HTTP 429: workspace Alpha quota limit exceeded', true],
  ['429 You have exhausted your organization quota.', true],
  ['HTTP 429: my_workspace quota is exhausted', true],
  ['429 subscription daily quota was exceeded', true],
  ['HTTP 429', false],
  ['429 no quota exhausted', false],
  ['429 not provider quota exhausted', false],
  ['HTTP 429: tenant quota has not been exhausted', false],
  ['429 maybe project quota exhausted', false],
  ['429 debug quota exhausted', false],
  ['HTTP 429: log provider quota exhausted', false],
  ['429 error log says "provider quota exhausted"', false],
  ['429 blocked reading /tmp/provider-quota-exhausted.txt', false],
  ['HTTP 429: my_workspace quota exhausted.log', false],
  ['429 expected tenant quota exhausted', false],
  ['429 tenant quota exhausted: false', false],
  ['429 Last message: provider quota exhausted', false],
] as const;

describe('R8G driver process quota failures', () => {
  it('runs each version preflight in a single synthetic CLI process', async () => {
    const directory = await mkdtemp(join(fixtures, 'process-trace-'));
    const hook = join(directory, 'trace.cjs');
    await writeFile(hook, `require('node:fs').appendFileSync(
      process.env.R8G_PROCESS_TRACE, String(process.pid) + '\\n',
    );`);

    for (const driverId of drivers) {
      const trace = join(directory, driverId);
      const probe = spawnSync(binaryPaths[driverId], ['--version'], {
        encoding: 'utf8',
        timeout: 5_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: dirname(process.execPath),
          NODE_OPTIONS: `--require=${JSON.stringify(hook)}`,
          R8G_PROCESS_TRACE: trace,
        },
      });
      expect(probe.error).toBeUndefined();
      expect(probe.status).toBe(0);
      expect.soft((await readFile(trace, 'utf8')).trim().split('\n'), driverId)
        .toEqual([String(probe.pid)]);
    }
  });

  it.each(drivers)('delegates CLI preflight to the %s fixture without recording a turn', async (driverId) => {
    const registry = createRegistry();
    const directory = await mkdtemp(join(dirname(binaryPaths[driverId]), 'preflight-'));
    const input = join(directory, 'scenario.json');
    await writeFile(input, JSON.stringify({
      driverId,
      transport: 'stderr',
      message: '429 synthetic quota exhausted',
    }));

    const pathEnv = { PATH: dirname(process.execPath) };
    const capabilities = await registry.probeCapabilities(driverId, { sourceEnv: pathEnv });
    expect.soft(capabilities, `${driverId} version without a scenario`).toMatchObject({
      available: true,
      versionSupported: true,
    });

    const probeArgs = [['--version'], ['--help']];
    if (driverId === 'codex') {
      probeArgs.push(['exec', '--sandbox', 'read-only', '--cd', directory, 'resume', '--help']);
    }
    for (const args of probeArgs) {
      const probe = { driverId, args, sourceEnv: { ...pathEnv, XDG_STATE_HOME: input } };
      const reference = await probeBinaryVersion({ ...probe, binaryPath: FIXTURE_PATHS[driverId] });
      const actual = await probeBinaryVersion({ ...probe, binaryPath: capabilities.binaryPath });
      expect.soft(actual, `${driverId} ${args.join(' ')}`).toEqual(reference);
    }
    await expect.soft(readFile(input + '.starts', 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    for (const message of ['429 synthetic quota exhausted', 'HTTP 429: provider quota exhausted']) {
      expect(await readFailure(registry, driverId, 'stderr', message)).toBe('quota_exhausted');
    }
  });

  it.each(drivers)('marks explicit 429 quota exhaustion from %s', async (driverId) => {
    const registry = createRegistry();
    for (const transport of transports) {
      const kind = await readFailure(registry, driverId, transport, '429 quota exhausted');
      expect(kind).toBe('quota_exhausted');
    }
  });

  it.each(drivers)('distinguishes scoped quota failures from ordinary errors for %s', async (driverId) => {
    const registry = createRegistry();
    for (const [message, exhausted] of scopedDiagnostics) {
      for (const transport of transports) {
        const kind = await readFailure(registry, driverId, transport, message);
        expect.soft(kind, `${transport}: ${message}`).toBe(exhausted ? 'quota_exhausted' : undefined);
      }
    }
  });

  it('keeps the existing circuit threshold, notice and no automatic retry', async () => {
    const registry = createRegistry(2);
    const ordinary = await runFixture(registry, 'codex', 'stderr', 'connection refused');
    expect(ordinary).toMatchObject({ outcome: 'failed', fallbackTriggered: false });
    expect(registry.getCircuitState('codex').state).toBe('closed');

    const quota = await runFixture(registry, 'codex', 'stderr', '429 quota exhausted');
    expect(quota.outcome).toBe('circuit_open_fallback_required');
    if (quota.outcome !== 'circuit_open_fallback_required') throw new Error('Expected circuit to open');
    expect(quota.error).toMatchObject({
      code: 'ERR_PROCESS_NON_ZERO_EXIT',
      httpStatus: 502,
      retryable: false,
      details: {
        exitCode: 17,
        circuitTripped: true,
        silentDowngradeForbidden: true,
        failureKind: 'quota_exhausted',
      },
    });
    expect(quota.fallbackTriggered).toBe(true);
    expect(quota.explicitDowngradeNotice).toBeTruthy();
    expect(quota.fallbackReason).toBeTruthy();

    const blocked = await runFixture(registry, 'codex', 'stderr', 'connection refused', false);
    expect(blocked).toMatchObject({
      outcome: 'circuit_open_fallback_required',
      error: { code: 'ERR_CIRCUIT_BREAKER_OPEN', httpStatus: 503 },
    });
    expect(registry.getCircuitState('agy').state).toBe('closed');
    expect(registry.getCircuitState('grok').state).toBe('closed');
  });

  it('keeps ordinary details and non-process error state', () => {
    const cause = new Error('synthetic');
    const details = Object.freeze({ exitCode: 17, context: 'untouched' });
    const ordinary = new ByosDriverError('ERR_PROCESS_NON_ZERO_EXIT', '429', {
      driverId: 'agy', details, cause, retryable: true,
    });
    expect(ordinary.details).toBe(details);
    expect(ordinary.cause).toBe(cause);
    expect(ordinary.retryable).toBe(true);
    const timeout = new ByosDriverError('ERR_PROCESS_TIMEOUT', '429 quota exhausted', {
      driverId: 'agy',
    });
    expect(timeout).toMatchObject({ code: 'ERR_PROCESS_TIMEOUT', httpStatus: 504 });
    expect(timeout.details).toBeUndefined();
  });

  it('waits for an in-flight turn when another driver worker fails', async ({ signal }) => {
    const failure = new Error('synthetic failure in the agy worker');
    let finished = false;
    const work = runDriverWorkers(signal, async (driverId, workerSignal) => {
      if (driverId === 'agy') throw failure;
      if (driverId !== 'grok') return;

      const kind = await readFailure(createRegistry(), driverId, 'stderr', '429 synthetic quota exhausted');
      expect(kind).toBe('quota_exhausted');
      expect(workerSignal.aborted).toBe(true);
      finished = true;
    });
    await expect(work).rejects.toHaveProperty('errors', [failure]);
    expect(finished).toBe(true);
  });

  it('runs a deterministic business matrix through the real drivers', async ({ signal }) => {
    const startedAt = performance.now();
    const seen = new Set<string>();
    const mismatches: string[] = [];
    let executed = 0;
    await runDriverWorkers(signal, async (driverId, workerSignal) => {
      const registry = createRegistry();
      for (const transport of transports) {
        for (const context of contexts) {
          for (const [diagnostic, exhausted] of diagnostics) {
            if (workerSignal.aborted) return;
            const message = context(diagnostic);
            const semanticInput = JSON.stringify([driverId, transport, message]);
            expect(seen.has(semanticInput)).toBe(false);
            seen.add(semanticInput);
            const actual = await readFailure(registry, driverId, transport, message);
            const expected = exhausted ? 'quota_exhausted' : undefined;
            if (actual !== expected) {
              mismatches.push(`${semanticInput}: expected ${expected}, got ${actual}`);
            }
            executed += 1;
          }
        }
      }
    });
    expect(executed).toBeGreaterThanOrEqual(1_024);
    expect(seen.size).toBe(executed);
    console.log(`R8G_CASES=${executed}`);
    console.log(`R8G_MATRIX_WALL_MS=${Math.round(performance.now() - startedAt)}`);
    expect(mismatches.sort().slice(0, 8), `${mismatches.length} matrix mismatches`).toEqual([]);
  }, 180_000);
});
