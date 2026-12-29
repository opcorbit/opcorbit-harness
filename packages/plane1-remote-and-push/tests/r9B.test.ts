import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { RemoteRunnerCoordinator } from '../src/runner/coordinator';
import {
  NonceReplayGuard, RUNNER_HEADER_NONCE, RUNNER_HEADER_SIGNATURE, verifyRunnerRequest,
} from '../src/runner/hmac';
import {
  ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
  ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION,
  ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
  type RunnerAbortReceipt,
  type RunnerDispatchRequest,
  type RunnerDispatchResponse,
  type RunnerEvent,
  type RunnerRevokeReceipt,
} from '../src/runner/types';

type Exit = Extract<RunnerEvent, { type: 'exited' }>;
type Outcome = Pick<Exit, 'status' | 'exitCode' | 'signal'>;
type Reply = 'drop' | 'invalid-json' | 'wrong-owner' | 503 | 403 | 409;
const began = '2026-01-01T00:00:00.000Z';
const ended = '2026-01-01T00:00:00.050Z';
const outcomes = [
  { status: 'completed', exitCode: 0, signal: null },
  { status: 'failed', exitCode: 17, signal: null },
  { status: 'aborted', exitCode: null, signal: 'SIGTERM' },
  { status: 'timed_out', exitCode: null, signal: 'SIGKILL' },
] as const satisfies readonly Outcome[];
const duplicate = {
  code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
  statusCode: 409,
};
const directories = new Set<string>();

function ledgerDir() {
  const dir = mkdtempSync(join(tmpdir(), 'ooh-r9b-ledger-'));
  directories.add(dir);
  return dir;
}

function removeLedgerDir(dir: string) {
  rmSync(dir, { recursive: true, force: true });
  directories.delete(dir);
}

afterEach(() => {
  for (const dir of directories) removeLedgerDir(dir);
});

function workload(overrides?: Partial<RunnerDispatchRequest>): RunnerDispatchRequest {
  return {
    dispatchId: 'synthetic-run',
    command: 'synth-render',
    args: ['private-argument'],
    cwd: '/synthetic/private-cwd',
    env: { PRIVATE_VALUE: randomUUID() },
    controlEpoch: 31,
    ...overrides,
  };
}

function fixture(config: {
  outcome?: Outcome;
  reply?: Reply;
  unblock?: Promise<void>;
  foreignExit?: boolean;
} = {}) {
  const sharedSecret = randomUUID();
  const keyId = randomUUID();
  const guard = new NonceReplayGuard();
  const credentials = new Set<string>([sharedSecret, keyId]);
  const posts: Array<{ nodeId: string; task: RunnerDispatchRequest }> = [];
  const reads: Array<{ nodeId: string; dispatchId: string; after: number }> = [];
  const calls: string[] = [];
  const work = new Map<string, RunnerDispatchRequest>();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const nodeId = url.hostname.slice(0, url.hostname.indexOf('.'));
    if (!nodeId || !['a', 'b', 'c'].includes(nodeId) || url.origin !== `https://${nodeId}.invalid`) {
      throw new Error('Unexpected synthetic origin');
    }
    const method = init?.method ?? 'GET';
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const headers = new Headers(init?.headers);
    for (const name of [RUNNER_HEADER_NONCE, RUNNER_HEADER_SIGNATURE]) {
      const value = headers.get(name);
      if (value) credentials.add(value);
    }
    const verified = verifyRunnerRequest({
      method,
      pathWithQuery: url.pathname + url.search,
      rawBody,
      headers: Object.fromEntries(headers.entries()),
      secret: sharedSecret,
      nowMs: Date.parse(began),
      replayGuard: guard,
    });
    expect(verified).toMatchObject({ ok: true, keyId });
    calls.push(`${nodeId} ${method} ${url.pathname}`);

    if (method === 'POST' && url.pathname === '/v1/runner/dispatch') {
      const task = JSON.parse(rawBody) as RunnerDispatchRequest;
      posts.push({ nodeId, task });
      const key = JSON.stringify([nodeId, task.dispatchId]);
      if (work.has(key)) return Response.json({}, { status: 409 });
      if (nodeId === 'a' && config.reply === 403) return Response.json({}, { status: 403 });
      work.set(key, task);
      if (nodeId === 'a') {
        await config.unblock;
        if (config.reply === 'drop') throw new Error('Synthetic disconnect after acceptance');
        if (config.reply === 503 || config.reply === 409) {
          return Response.json({}, { status: config.reply });
        }
        if (config.reply === 'invalid-json') return new Response('{');
      }
      return Response.json({
        ok: true,
        dispatchId: task.dispatchId,
        nodeId: config.reply === 'wrong-owner' ? 'unrelated' : nodeId,
        plane: 'plane1',
        role: 'plane1_mac_runner',
        pid: 101,
        pgid: 102,
        controlEpoch: task.controlEpoch,
        status: 'running',
        startedAt: began,
        eventsPath: '/v1/runner/events/',
        abortPath: '/v1/runner/abort/',
      } satisfies RunnerDispatchResponse);
    }

    function receipt(dispatchId: string): RunnerAbortReceipt {
      return {
        ok: true, dispatchId, nodeId, pgid: 102, status: 'aborted',
        signalsSent: ['SIGTERM'], killDurationMs: 50, survivingPids: [],
        survivingOrphanCount: 0, verifiedZeroOrphans: true, sentinelPipeClosed: true,
        containmentLevel: 'posix_pgid_fd_fence', controlEpoch: 31, abortedAt: ended,
      };
    }

    if (method === 'POST' && url.pathname.startsWith('/v1/runner/abort/')) {
      return Response.json(receipt(decodeURIComponent(url.pathname.slice('/v1/runner/abort/'.length))));
    }

    if (method === 'POST' && url.pathname === '/v1/runner/revoke') {
      return Response.json({
        ok: true, nodeId, minControlEpoch: 32, abortedDispatches: [receipt('synthetic-run')],
        totalSurvivingOrphans: 0, verifiedZeroOrphans: true, allSentinelPipesClosed: true,
        containmentLevel: 'posix_pgid_fd_fence', revokedAt: ended,
      } satisfies RunnerRevokeReceipt);
    }

    const prefix = '/v1/runner/events/';
    if (method === 'GET' && url.pathname.startsWith(prefix)) {
      const dispatchId = decodeURIComponent(url.pathname.slice(prefix.length));
      const after = Number(url.searchParams.get('afterSeq') ?? 0);
      reads.push({ nodeId, dispatchId, after });
      const task = work.get(JSON.stringify([nodeId, dispatchId]));
      if (!task) return Response.json({}, { status: 404 });
      const events: RunnerEvent[] = [
        { seq: 1, type: 'started', dispatchId, pid: 101, pgid: 102, controlEpoch: task.controlEpoch, ts: began },
        { seq: 2, type: 'stdout', dispatchId, chunk: task.command, ts: began },
        { seq: 3, type: 'stderr', dispatchId, chunk: task.args?.join(',') ?? '', ts: began },
        {
          seq: 4, type: 'exited', dispatchId: config.foreignExit ? 'other-dispatch' : dispatchId,
          ...config.outcome ?? outcomes[0], durationMs: 50, ts: ended,
        },
      ];
      const frames = events.filter((event) => event.seq > after)
        .map((event) => `data: ${JSON.stringify(event)}`).join('\n\n');
      // The last frame deliberately lacks a blank-line terminator.
      return new Response(frames, { headers: { 'Content-Type': 'text/event-stream' } });
    }
    throw new Error('Unexpected synthetic route');
  };

  function build(dispatchLedgerDir?: string, originForA = 'https://a.invalid') {
    const options = { sharedSecret, keyId, fetchImpl, now: () => Date.parse(began), dispatchLedgerDir };
    const coordinator = new RemoteRunnerCoordinator(options);
    for (const nodeId of ['a', 'b']) {
      coordinator.registerNode({
        nodeId, endpointUrl: nodeId === 'a' ? originForA : 'https://b.invalid',
        role: 'plane1_mac_runner', plane: 'plane1', platform: 'darwin',
        containmentLevel: 'posix_pgid_fd_fence',
      });
    }
    return coordinator;
  }

  return { build, posts, reads, calls, work, credentials };
}

async function readEvents(
  coordinator: RemoteRunnerCoordinator, nodeId: string, dispatchId: string, afterSeq = 0,
) {
  const events: RunnerEvent[] = [];
  for await (const event of coordinator.streamEvents(nodeId, dispatchId, { afterSeq })) {
    events.push(event);
  }
  return events;
}

it('preserves the control without a ledger and permits an explicit new ID', async () => {
  const service = fixture();
  const task = workload();
  const first = service.build();
  await expect(first.dispatch('a', task)).resolves.toMatchObject({ nodeId: 'a' });
  await readEvents(first, 'a', task.dispatchId);
  await expect(first.dispatch('b', task)).rejects.toMatchObject(duplicate);
  await expect(service.build().dispatch('b', task)).resolves.toMatchObject({ nodeId: 'b' });
  expect(service.posts.map(({ nodeId }) => nodeId)).toEqual(['a', 'b']);

  const rejected = fixture({ reply: 403 });
  const original = rejected.build();
  await expect(original.dispatch('a', task)).rejects.toMatchObject({ statusCode: 403 });
  await expect(original.dispatch('b', task)).resolves.toMatchObject({ nodeId: 'b' });
});

it('reproduces duplicate execution across a coordinator restart on another node', async () => {
  const dir = ledgerDir();
  const service = fixture();
  const task = workload();
  await expect(service.build(dir).dispatch('a', task)).resolves.toMatchObject({ nodeId: 'a' });
  const restarted = service.build(dir);
  const retry = await Promise.allSettled([restarted.dispatch('b', task)]);
  expect(service.posts.map(({ nodeId }) => nodeId)).toEqual(['a']);
  expect(service.work.size).toBe(1);
  expect(retry).toMatchObject([{ status: 'rejected', reason: duplicate }]);
  expect(restarted.getTrackedDispatch(task.dispatchId)).toMatchObject({ nodeId: 'a' });
  await expect(restarted.dispatch('missing', task)).rejects.toMatchObject(duplicate);
  await expect(restarted.dispatch('b', { ...task, dispatchId: 'explicit-new-id' }))
    .resolves.toMatchObject({ nodeId: 'b' });
});

it('commits the owner before sending while two coordinators race', async () => {
  let release!: () => void;
  const unblock = new Promise<void>((resolve) => { release = resolve; });
  const service = fixture({ unblock });
  const dir = ledgerDir();
  const first = service.build(dir);
  const second = service.build(dir);
  const task = workload();
  const pending = first.dispatch('a', task);
  try {
    await expect(second.dispatch('b', task)).rejects.toMatchObject(duplicate);
    expect(second.getTrackedDispatch(task.dispatchId)).toMatchObject({
      nodeId: 'a', status: 'unverifiable', autoRedispatchForbidden: true,
    });
    expect(service.posts).toHaveLength(1);
  } finally {
    release();
    await pending;
  }
});

it('retains ownership for every ambiguous response and for an explicit HTTP rejection', async () => {
  for (const reply of ['drop', 'invalid-json', 'wrong-owner', 503, 409, 403] as const) {
    const dir = ledgerDir();
    const service = fixture({ reply });
    const task = workload();
    await expect(service.build(dir).dispatch('a', task), reply.toString()).rejects.toBeDefined();
    const restarted = service.build(dir);
    await expect(restarted.dispatch('b', task)).rejects.toMatchObject(duplicate);
    expect(restarted.getTrackedDispatch(task.dispatchId)).toMatchObject({
      nodeId: 'a', status: 'unverifiable',
    });
    expect(service.posts).toHaveLength(1);
    expect(service.work.size).toBe(reply === 403 ? 0 : 1);
    if (reply !== 403) {
      await expect(readEvents(restarted, 'a', task.dispatchId)).resolves.toHaveLength(4);
      expect(service.build(dir).getTrackedDispatch(task.dispatchId)?.status).toBe('completed');
    }
  }
});

it('refuses corrupt entries and an unwritable directory before dispatch', async () => {
  const service = fixture();
  const dir = ledgerDir();
  const task = workload();
  await service.build(dir).dispatch('a', task);
  const entries = readdirSync(dir, { withFileTypes: true });
  expect(entries.filter((entry) => entry.isFile())).toHaveLength(1);
  for (const entry of entries) writeFileSync(join(dir, entry.name), '{"partial":');
  const restarted = service.build(dir);
  expect(() => restarted.getTrackedDispatch(task.dispatchId)).toThrow();
  await expect(restarted.dispatch('b', task)).rejects.toBeDefined();
  await expect(restarted.dispatch('b', { ...task, dispatchId: 'new-on-damaged-ledger' }))
    .rejects.toBeDefined();
  await expect(readEvents(restarted, 'a', task.dispatchId)).rejects.toBeDefined();
  expect(service.calls).toHaveLength(1);

  const unwritable = ledgerDir();
  const writer = service.build(unwritable);
  chmodSync(unwritable, 0o500);
  try {
    await expect(writer.dispatch('b', task)).rejects.toBeDefined();
    expect(service.calls).toHaveLength(1);
  } finally {
    chmodSync(unwritable, 0o700);
  }
});

it('binds recovery to the original node and origin and preserves dispatch policy gates', async () => {
  const dir = ledgerDir();
  const service = fixture();
  const task = workload();
  const first = service.build(dir);
  await expect(first.dispatch('a', { ...task, plane: 'plane2' })).rejects.toMatchObject({
    code: ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
  });
  await expect(first.dispatch('a', { ...task, requiredContainmentLevel: 'kernel_cgroup_v2' }))
    .rejects.toMatchObject({ code: ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION });
  expect(readdirSync(dir)).toEqual([]);
  expect(service.calls).toEqual([]);
  await first.dispatch('a', task);

  const restarted = service.build(dir);
  await expect(readEvents(restarted, 'b', task.dispatchId)).rejects.toMatchObject(duplicate);
  await expect(readEvents(service.build(dir, 'https://c.invalid'), 'a', task.dispatchId))
    .rejects.toMatchObject(duplicate);
  expect(service.reads).toEqual([]);
  await expect(readEvents(restarted, 'a', task.dispatchId, 3)).resolves.toHaveLength(1);
  expect(service.reads).toEqual([{ nodeId: 'a', dispatchId: task.dispatchId, after: 3 }]);

  const wrongEvent = fixture({ foreignExit: true });
  const wrongDir = ledgerDir();
  await wrongEvent.build(wrongDir).dispatch('a', task);
  await expect(readEvents(wrongEvent.build(wrongDir), 'a', task.dispatchId)).rejects.toBeDefined();
  expect(wrongEvent.build(wrongDir).getTrackedDispatch(task.dispatchId)?.status).toBe('unverifiable');
});

it('recovers confirmed abort and revoke results and retains richer exit evidence', async () => {
  for (const action of ['abort', 'revoke'] as const) {
    const dir = ledgerDir();
    const service = fixture({ outcome: outcomes[2] });
    const task = workload();
    await service.build(dir).dispatch('a', task);
    const restarted = service.build(dir);
    if (action === 'abort') await restarted.abort('a', task.dispatchId);
    else await restarted.revokeNodeByControlEpoch('a', { controlEpoch: 32 });
    expect(service.build(dir).getTrackedDispatch(task.dispatchId)).toMatchObject({
      status: 'aborted', lastSignal: null, updatedAt: ended,
    });
    await readEvents(service.build(dir), 'a', task.dispatchId, 3);
    expect(service.build(dir).getTrackedDispatch(task.dispatchId)).toMatchObject({
      status: 'aborted', lastSignal: 'SIGTERM', updatedAt: ended,
    });
  }
});

it('round-trips 1024 distinct combinations of task inputs, epoch, event cursor and outcome', async () => {
  const operations = [
    ['synth-render', 'pdf'], ['synth-render', 'html'], ['synth-render', 'svg'],
    ['synth-summarize', 'brief'], ['synth-summarize', 'extended'],
    ['synth-classify', 'financial'], ['synth-classify', 'marketing'], ['synth-extract', 'tables'],
  ] as const;
  const epochs = [0, 1, 3, 7, 31, 120, 1024, 65535];
  const cursors = [0, 1, 2, 3] as const;
  const expectedSeq = [[1, 2, 3, 4], [2, 3, 4], [3, 4], [4]] as const;
  const semantics = new Set<string>();
  let cases = 0;
  for (const [command, mode] of operations) {
    for (const controlEpoch of epochs) {
      for (const after of cursors) {
        for (const outcome of outcomes) {
          const signature = JSON.stringify([command, mode, controlEpoch, after, outcome]);
          expect(semantics.has(signature)).toBe(false);
          semantics.add(signature);
          const dir = ledgerDir();
          const service = fixture({ outcome });
          const task = workload({ dispatchId: 'synthetic:matrix-dispatch', command, args: [mode], controlEpoch });
          await service.build(dir).dispatch('a', task);
          expect(service.posts).toEqual([{ nodeId: 'a', task: { ...task, plane: 'plane1' } }]);
          const restarted = service.build(dir);
          expect(restarted.getTrackedDispatch(task.dispatchId)).toMatchObject({
            dispatchId: task.dispatchId, nodeId: 'a', controlEpoch, autoRedispatchForbidden: true,
          });
          const events = await readEvents(restarted, 'a', task.dispatchId, after);
          expect(events.map(({ seq }) => seq)).toEqual(expectedSeq[after]);
          expect(events.at(-1)).toMatchObject({ type: 'exited', dispatchId: task.dispatchId, ...outcome });
          expect(service.reads).toEqual([{ nodeId: 'a', dispatchId: task.dispatchId, after }]);
          const reopened = service.build(dir);
          expect(reopened.getTrackedDispatch(task.dispatchId)).toMatchObject({
            nodeId: 'a', controlEpoch, status: outcome.status, lastExitCode: outcome.exitCode,
            lastSignal: outcome.signal, updatedAt: ended, autoRedispatchForbidden: true,
          });
          await expect(reopened.dispatch('b', task)).rejects.toMatchObject(duplicate);
          expect(service.posts).toHaveLength(1);
          removeLedgerDir(dir);
          cases++;
        }
      }
    }
  }
  expect(semantics.size).toBe(1024);
  expect(cases).toBe(semantics.size);
  console.log(`R9B_CASES=${cases}`);
}, 240_000);

it('keeps task material, authentication and streamed text out of ledger entries', async () => {
  const service = fixture();
  const dir = ledgerDir();
  const task = workload();
  await service.build(dir).dispatch('a', task);
  const restarted = service.build(dir);
  await readEvents(restarted, 'a', task.dispatchId);
  const names = readdirSync(dir);
  expect(names.length).toBeGreaterThan(0);
  const stored = names.map((name) => name + readFileSync(join(dir, name), 'utf8')).join('\n');
  for (const value of [
    task.dispatchId, task.command, ...task.args ?? [], task.cwd!, task.env!.PRIVATE_VALUE!,
    ...service.credentials, 'https://a.invalid',
  ]) {
    expect(stored).not.toContain(value);
  }
});
