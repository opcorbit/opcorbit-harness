import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { RemoteRunnerCoordinator } from '../src/runner/coordinator';
import { NonceReplayGuard, verifyRunnerRequest } from '../src/runner/hmac';
import {
  ERR_RUNNER_AUTH_INVALID_SIGNATURE,
  ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
  RunnerConservativeRecoveryError,
  type RunnerDispatchRequest,
  type RunnerDispatchResponse,
  type RunnerDispatchStatus,
  type RunnerEvent,
} from '../src/runner/types';

type NodeId = 'a' | 'b';
type ExitEvent = Extract<RunnerEvent, { type: 'exited' }>;
type SignedDispatch = Pick<Parameters<typeof verifyRunnerRequest>[0],
  'method' | 'pathWithQuery' | 'rawBody' | 'headers'>;

const startedAt = '2025-01-01T00:00:00.000Z';
const exitedAt = '2025-01-01T00:00:00.050Z';
const request: RunnerDispatchRequest = {
  dispatchId: 'job-original',
  command: 'synthetic-job',
  args: ['summary'],
  controlEpoch: 7,
};
const exits = [
  { status: 'completed', exitCode: 0, signal: null },
  { status: 'failed', exitCode: 17, signal: null },
  { status: 'aborted', exitCode: null, signal: 'SIGTERM' },
  { status: 'timed_out', exitCode: null, signal: 'SIGKILL' },
] as const satisfies readonly Pick<ExitEvent, 'status' | 'exitCode' | 'signal'>[];

function simulate(options: {
  exit?: (typeof exits)[number];
  reply?: 'drop' | 503 | 403;
  waitForA?: Promise<void>;
  captureDispatch?: (signed: SignedDispatch) => void;
} = {}) {
  const sharedSecret = randomUUID();
  let now = Date.parse(startedAt);
  const posts: Array<{ nodeId: NodeId; payload: RunnerDispatchRequest }> = [];
  const executions = new Set<string>();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const nodeId = url.hostname === 'a.invalid' ? 'a' : 'b';
    if (url.origin !== `http://${nodeId}.invalid`) {
      throw new Error(`Unexpected synthetic origin ${url.origin}`);
    }

    if (init?.method === 'POST' && url.pathname === '/v1/runner/dispatch') {
      const rawBody = String(init.body);
      options.captureDispatch?.({
        method: init.method,
        pathWithQuery: url.pathname + url.search,
        rawBody,
        headers: Object.fromEntries(new Headers(init.headers).entries()),
      });
      const payload = JSON.parse(rawBody) as RunnerDispatchRequest;
      const key = `${nodeId}:${payload.dispatchId}`;
      posts.push({ nodeId, payload });
      if (executions.has(key)) {
        return Response.json({
          code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
          message: 'Duplicate already known to the synthetic node',
        }, { status: 409 });
      }
      if (nodeId === 'a' && options.reply === 403) {
        return Response.json({ code: 'ERR_RUNNER_COMMAND_FORBIDDEN' }, { status: 403 });
      }

      executions.add(key);
      if (nodeId === 'a' && options.reply === 'drop') throw new Error('Synthetic transport drop');
      if (nodeId === 'a' && options.reply === 503) return Response.json({}, { status: 503 });
      if (nodeId === 'a') await options.waitForA;

      const pid = nodeId === 'a' ? 701 : 801;
      return Response.json({
        ok: true,
        dispatchId: payload.dispatchId,
        nodeId,
        plane: 'plane1',
        role: 'plane1_mac_runner',
        pid,
        pgid: pid + 1,
        controlEpoch: payload.controlEpoch,
        status: 'running',
        startedAt,
        eventsPath: `/v1/runner/events/${payload.dispatchId}`,
        abortPath: `/v1/runner/abort/${payload.dispatchId}`,
      } satisfies RunnerDispatchResponse);
    }

    const eventsPrefix = '/v1/runner/events/';
    if (init?.method === 'GET' && url.pathname.startsWith(eventsPrefix)) {
      const dispatchId = decodeURIComponent(url.pathname.slice(eventsPrefix.length));
      if (executions.has(`${nodeId}:${dispatchId}`)) {
        const event: ExitEvent = {
          seq: 1,
          type: 'exited',
          dispatchId,
          ...(options.exit ?? exits[0]),
          durationMs: 50,
          ts: exitedAt,
        };
        return new Response(`data: ${JSON.stringify(event)}\n\n`, {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
    }
    throw new Error(`Unexpected synthetic route ${init?.method} ${url.pathname}`);
  };

  const coordinator = new RemoteRunnerCoordinator({
    sharedSecret,
    fetchImpl,
    now: () => now,
    unverifiableTimeoutMs: 200,
    lostTimeoutMs: 400,
  });
  for (const nodeId of ['a', 'b'] as const) {
    coordinator.registerNode({
      nodeId,
      label: `Synthetic node ${nodeId}`,
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      endpointUrl: `http://${nodeId}.invalid`,
    });
  }
  function verifyDispatch(signed: SignedDispatch) {
    const result = verifyRunnerRequest({
      ...signed,
      secret: sharedSecret,
      replayGuard: new NonceReplayGuard(),
      nowMs: now,
    });
    return result.ok ? 'accepted' : result.code;
  }
  return { coordinator, posts, executions, verifyDispatch, advance: (ms: number) => { now += ms; } };
}

async function collectExit(coordinator: RemoteRunnerCoordinator, nodeId: NodeId, dispatchId: string) {
  const events: RunnerEvent[] = [];
  for await (const event of coordinator.streamEvents(nodeId, dispatchId)) {
    events.push(event);
  }
  expect(events).toHaveLength(1);
  return events[0];
}

function conflict(dispatchId: string, currentStatus: RunnerDispatchStatus) {
  return {
    code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
    statusCode: 409,
    dispatchId,
    currentStatus,
  };
}

it('accepts an initial dispatch and an explicit new ID on another node', async () => {
  const { coordinator, executions } = simulate();
  await expect(coordinator.dispatch('a', request)).resolves.toMatchObject({ nodeId: 'a', pid: 701 });
  await expect(collectExit(coordinator, 'a', request.dispatchId)).resolves.toMatchObject({
    status: 'completed', exitCode: 0,
  });
  const retry = { ...request, dispatchId: 'job-new' };
  await expect(coordinator.dispatch('b', retry)).resolves.toMatchObject({
    nodeId: 'b', pid: 801, dispatchId: retry.dispatchId,
  });
  expect(coordinator.getTrackedDispatch(request.dispatchId)).toMatchObject({
    nodeId: 'a', pid: 701, status: 'completed', lastExitCode: 0,
  });
  expect(executions).toEqual(new Set(['a:job-original', 'b:job-new']));
});

it('keeps signed dispatches and tracked outcomes isolated between coordinator instances', async () => {
  const sentByFirst: SignedDispatch[] = [];
  const sentBySecond: SignedDispatch[] = [];
  const first = simulate({ captureDispatch: (signed) => sentByFirst.push(signed) });
  const second = simulate({ exit: exits[1], captureDispatch: (signed) => sentBySecond.push(signed) });

  await expect(first.coordinator.dispatch('a', request)).resolves.toMatchObject({
    nodeId: 'a', pid: 701,
  });
  await expect(second.coordinator.dispatch('b', request)).resolves.toMatchObject({
    nodeId: 'b', pid: 801,
  });
  await collectExit(first.coordinator, 'a', request.dispatchId);
  await collectExit(second.coordinator, 'b', request.dispatchId);
  expect(first.coordinator.getTrackedDispatch(request.dispatchId)).toMatchObject({
    nodeId: 'a', pid: 701, status: 'completed', lastExitCode: 0,
  });
  expect(second.coordinator.getTrackedDispatch(request.dispatchId)).toMatchObject({
    nodeId: 'b', pid: 801, status: 'failed', lastExitCode: 17,
  });
  expect(first.executions).toEqual(new Set(['a:job-original']));
  expect(second.executions).toEqual(new Set(['b:job-original']));
  expect(sentByFirst).toHaveLength(1);
  expect(sentBySecond).toHaveLength(1);

  const [firstDispatch] = sentByFirst;
  const [secondDispatch] = sentBySecond;
  if (!firstDispatch || !secondDispatch) throw new Error('Missing synthetic dispatch');
  expect(first.verifyDispatch(firstDispatch)).toBe('accepted');
  expect(second.verifyDispatch(secondDispatch)).toBe('accepted');
  expect.soft(first.verifyDispatch(secondDispatch)).toBe(ERR_RUNNER_AUTH_INVALID_SIGNATURE);
  expect.soft(second.verifyDispatch(firstDispatch)).toBe(ERR_RUNNER_AUTH_INVALID_SIGNATURE);
});

it.each(['a', 'b'] as const)('rejects a completed ID on %s and retains the original record', async (target) => {
  const { coordinator, posts, executions } = simulate();
  await coordinator.dispatch('a', request);
  await collectExit(coordinator, 'a', request.dispatchId);
  const original = coordinator.getTrackedDispatch(request.dispatchId);
  expect(original).toMatchObject({ nodeId: 'a', pid: 701, status: 'completed', lastExitCode: 0 });

  const outcome = await Promise.allSettled([coordinator.dispatch(target, request)]);
  expect.soft(posts).toHaveLength(1);
  expect.soft(executions).toEqual(new Set(['a:job-original']));
  expect.soft(coordinator.getTrackedDispatch(request.dispatchId)).toEqual(original);
  expect.soft(outcome).toEqual([{
    status: 'rejected',
    reason: expect.objectContaining(conflict(request.dispatchId, 'completed')),
  }]);
});

it('reserves the ID while the initial transport reply is pending on A', async () => {
  let releaseReply!: () => void;
  const reply = new Promise<void>((resolve) => { releaseReply = resolve; });
  const { coordinator, posts, executions } = simulate({ waitForA: reply });
  const first = coordinator.dispatch('a', request);
  const contenders = [coordinator.dispatch('a', request), coordinator.dispatch('b', request)];
  try {
    expect(coordinator.getTrackedDispatch(request.dispatchId)).toMatchObject({
      nodeId: 'a', status: 'running', pid: null,
    });
    for (const contender of await Promise.allSettled(contenders)) {
      expect(contender).toEqual({
        status: 'rejected',
        reason: expect.objectContaining(conflict(request.dispatchId, 'running')),
      });
    }
    expect(posts).toHaveLength(1);
  } finally {
    releaseReply();
    await first;
  }
  expect(executions).toEqual(new Set(['a:job-original']));
  expect(await collectExit(coordinator, 'a', request.dispatchId)).toMatchObject({ status: 'completed' });
});

it.each(['drop', 503] as const)('keeps an ambiguous %s attempt reserved', async (reply) => {
  const { coordinator, posts, executions } = simulate({ reply });
  await expect(coordinator.dispatch('a', request)).rejects.toMatchObject({
    statusCode: 503,
  });
  const original = coordinator.getTrackedDispatch(request.dispatchId);
  expect(original).toMatchObject({ nodeId: 'a', status: 'unverifiable', pid: null });
  for (const target of ['a', 'b']) {
    await expect(coordinator.dispatch(target, request)).rejects.toMatchObject(
      conflict(request.dispatchId, 'unverifiable'),
    );
  }
  expect(coordinator.getTrackedDispatch(request.dispatchId)).toEqual(original);
  expect(posts).toHaveLength(1);
  expect(executions).toEqual(new Set(['a:job-original']));
  const retry = { ...request, dispatchId: 'job-new' };
  await expect(coordinator.dispatch('b', retry)).resolves.toMatchObject({ nodeId: 'b', pid: 801 });
});

it('keeps a heartbeat-lost attempt reserved with its original PID', async () => {
  const { coordinator, posts, advance } = simulate();
  await coordinator.dispatch('a', request);
  advance(400);
  expect(coordinator.evaluateHeartbeats()).toEqual({
    lostNodeIds: ['a'], unverifiableNodeIds: [], affectedDispatchIds: [request.dispatchId],
    autoRedispatchedCount: 0,
  });
  const original = coordinator.getTrackedDispatch(request.dispatchId);
  expect(original).toMatchObject({ nodeId: 'a', status: 'lost', pid: 701 });
  await expect(coordinator.dispatch('b', request)).rejects.toMatchObject(conflict(request.dispatchId, 'lost'));
  expect(coordinator.getTrackedDispatch(request.dispatchId)).toEqual(original);
  expect(posts).toHaveLength(1);
});

it('keeps a deterministic pre-execution 403 as a rejection without recording an execution', async () => {
  const { coordinator, executions } = simulate({ reply: 403 });
  await expect(coordinator.dispatch('a', request)).rejects.toMatchObject({
    statusCode: 403, code: 'ERR_RUNNER_COMMAND_FORBIDDEN',
  });
  expect(coordinator.getTrackedDispatch(request.dispatchId)).toBeUndefined();
  expect(executions.size).toBe(0);
});

it('matches independent terminal and conflict expectations for 1024 distinct business cases', async () => {
  const seen = new Set<string>();
  const nodes = ['a', 'b'] as const;
  const jobs = [
    { command: 'summarize', args: ['daily', 'zh'] },
    { command: 'generate-report', args: ['monthly', 'csv'] },
    { command: 'validate', args: ['schema', 'strict'] },
    { command: 'aggregate', args: ['entries', 'by-region'] },
  ] as const;
  const cases = exits.flatMap((exit) => nodes.flatMap((origin) => nodes.flatMap((target) =>
    jobs.flatMap((job) => [0, 7, 31, 256].flatMap((controlEpoch) =>
      [200, 700, 1500, 3500].map((timeoutMs) => ({
        exit, origin, target, job, controlEpoch, timeoutMs,
      })),
    )),
  )));
  for (const input of cases) {
    const { exit, origin, target, job, controlEpoch, timeoutMs } = input;
    const semanticKey = JSON.stringify(input);
    expect(seen.has(semanticKey), semanticKey).toBe(false);
    seen.add(semanticKey);
    const { coordinator, posts, executions } = simulate({ exit });
    const payload = { dispatchId: request.dispatchId, ...job, controlEpoch, timeoutMs };
    const pid = origin === 'a' ? 701 : 801;
    await expect(coordinator.dispatch(origin, payload), semanticKey).resolves.toMatchObject({
      dispatchId: request.dispatchId, nodeId: origin, pid, pgid: pid + 1, controlEpoch,
    });
    expect(await collectExit(coordinator, origin, request.dispatchId), semanticKey)
      .toMatchObject({ dispatchId: request.dispatchId, ...exit });

    const expectedRecord = {
      dispatchId: request.dispatchId,
      nodeId: origin,
      controlEpoch,
      status: exit.status,
      pid,
      pgid: pid + 1,
      startedAt,
      updatedAt: exitedAt,
      autoRedispatchForbidden: true,
      recoveryNote: null,
      lastExitCode: exit.exitCode,
      lastSignal: exit.signal,
    };
    expect(coordinator.listTrackedDispatches(), semanticKey).toEqual([expectedRecord]);
    const outcome = await Promise.allSettled([coordinator.dispatch(target, payload)]);
    expect(outcome, semanticKey).toEqual([{
      status: 'rejected',
      reason: expect.any(RunnerConservativeRecoveryError),
    }]);
    expect(outcome, semanticKey).toEqual([{
      status: 'rejected',
      reason: expect.objectContaining(conflict(request.dispatchId, exit.status)),
    }]);
    expect(posts, semanticKey).toEqual([{ nodeId: origin, payload: { ...payload, plane: 'plane1' } }]);
    expect(executions, semanticKey).toEqual(new Set([`${origin}:${request.dispatchId}`]));
    expect(coordinator.listTrackedDispatches(), semanticKey).toEqual([expectedRecord]);
  }
  expect(seen.size).toBe(1024);
  console.log(`R8N_CASES=${seen.size}`);
});
