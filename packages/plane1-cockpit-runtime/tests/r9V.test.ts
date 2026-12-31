/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
  RemoteRunnerCoordinator,
  RemoteRunnerServer,
  type RunnerDispatchRequest,
  type RunnerDispatchResponse,
  type RunnerEvent,
} from '../../plane1-remote-and-push/src/runner/index.js';
import { PLANE1_SESSION_TOKEN_HEADER } from '../src/client-types.js';
import { Plane1RuntimeServer } from '../src/server.js';

const duplicate = {
  code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
  statusCode: 409,
};
const cleanup: Array<() => Promise<void>> = [];
const dirs: string[] = [];
const nodeIds = ['runner-a', 'runner-b'] as const;
type NodeId = typeof nodeIds[number];
type NodeUrls = Record<NodeId, string>;
type RuntimeAddress = { url: string; sessionToken: string };

function makeDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ooh-r9v-')));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    vi.unstubAllGlobals();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function secret(): string {
  return randomBytes(32).toString('hex');
}

function registerNodes(coordinator: RemoteRunnerCoordinator, urls: NodeUrls) {
  for (const nodeId of nodeIds) {
    coordinator.registerNode({
      nodeId, endpointUrl: urls[nodeId], role: 'plane1_mac_runner',
      plane: 'plane1', platform: 'darwin', containmentLevel: 'kernel_cgroup_v2',
    });
  }
}

function runtime(
  dataDir: string,
  urls: NodeUrls,
  signingKey: string,
  options: { botsRootDir?: string; runnerCoordinator?: RemoteRunnerCoordinator } = {},
) {
  const server = new Plane1RuntimeServer({
    dataDir, runnerSharedSecret: signingKey, quotaCollectors: [], serveHostApp: false, ...options,
  });
  cleanup.push(() => server.stop());
  registerNodes(server.runnerCoordinator, urls);
  return server;
}

async function httpDispatch(target: RuntimeAddress, nodeId: NodeId, task: RunnerDispatchRequest) {
  const response = await fetch(target.url + '/api/plane1/runner/dispatch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', [PLANE1_SESSION_TOKEN_HEADER]: target.sessionToken },
    body: JSON.stringify({ ...task, nodeId }),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, body: await response.json() };
}

async function realFleet(signingKey: string): Promise<NodeUrls> {
  const urls: NodeUrls = { 'runner-a': '', 'runner-b': '' };
  for (const nodeId of nodeIds) {
    const runner = new RemoteRunnerServer({
      nodeId, sharedSecret: signingKey, host: '127.0.0.1', port: 0,
      allowedCommands: [process.execPath],
    });
    cleanup.push(() => runner.close());
    urls[nodeId] = (await runner.start()).url;
  }
  return urls;
}

const runtimeProgram = `
  import { once } from 'node:events';
  const [config] = await once(process, 'message');
  const { Plane1RuntimeServer } = await import(process.argv[1]);
  const server = new Plane1RuntimeServer({
    dataDir: config.dataDir, runnerSharedSecret: config.signingKey,
    quotaCollectors: [], serveHostApp: false,
  });
  for (const [nodeId, endpointUrl] of Object.entries(config.urls)) {
    server.runnerCoordinator.registerNode({
      nodeId, endpointUrl, role: 'plane1_mac_runner', plane: 'plane1', platform: 'darwin',
    });
  }
  process.on('message', async ({ nodeId, dispatchId }) => {
    try {
      const events = [];
      for await (const event of server.runnerCoordinator.streamEvents(nodeId, dispatchId)) {
        events.push(event);
      }
      process.send({ kind: 'events', events });
    } catch (error) {
      process.send({ kind: 'error', message: String(error) });
    }
  });
  const { url } = await server.start();
  process.send({ kind: 'ready', url, sessionToken: server.sessionToken });
`;

async function spawnRuntime(dataDir: string, urls: NodeUrls, signingKey: string) {
  const child = spawn(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e', runtimeProgram,
    new URL('../src/server.ts', import.meta.url).href,
  ], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      PATH: process.env.PATH,
      TMPDIR: os.tmpdir(),
      TSX_DISABLE_CACHE: '1',
      ...(process.env.OPCORBIT_TIME_TRAVEL_DAYS
        ? {
            OPCORBIT_TIME_TRAVEL_DAYS: process.env.OPCORBIT_TIME_TRAVEL_DAYS,
            ...(process.env.NODE_OPTIONS
              ? { NODE_OPTIONS: process.env.NODE_OPTIONS }
              : {}),
          }
        : {}),
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const closed = once(child, 'close');
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  };
  cleanup.push(close);
  const receive = async (): Promise<unknown> => await Promise.race([
    once(child, 'message').then(([message]) => message),
    closed.then(([code, signal]) => { throw new Error(`Runtime exited (${code}, ${signal})\n${stderr}`); }),
  ]);
  const ready = receive();
  child.send({ dataDir, signingKey, urls });
  const address = await ready as RuntimeAddress & { kind: 'ready' };
  expect(address).toMatchObject({ kind: 'ready', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) });
  return {
    address, close,
    async events(nodeId: NodeId, dispatchId: string) {
      const reply = receive();
      child.send({ nodeId, dispatchId });
      const message = await reply as { kind: 'events'; events: RunnerEvent[] };
      expect(message.kind, JSON.stringify(message)).toBe('events');
      return message.events;
    },
  };
}

function workerTask(dispatchId: string, starts: string): RunnerDispatchRequest {
  return {
    dispatchId, command: process.execPath, controlEpoch: 3,
    args: ['-e', 'require("node:fs").appendFileSync(process.argv[1], "started\\n");', starts],
  };
}

it('normal control: one live runtime rejects its own duplicate and can run an explicit new task', async () => {
  const signingKey = secret();
  const urls = await realFleet(signingKey);
  const dir = makeDir();
  const live = await spawnRuntime(dir, urls, signingKey);
  const starts = path.join(dir, 'normal-starts');
  const task = workerTask('normal', starts);
  expect(await httpDispatch(live.address, 'runner-a', task)).toMatchObject({ status: 200 });
  expect(await live.events('runner-a', task.dispatchId)).toContainEqual(
    expect.objectContaining({ type: 'exited', status: 'completed' }),
  );
  expect(await httpDispatch(live.address, 'runner-b', task)).toMatchObject({
    status: 409, body: { code: duplicate.code },
  });
  const fresh = workerTask('explicit-new', starts);
  expect(await httpDispatch(live.address, 'runner-b', fresh)).toMatchObject({ status: 200 });
  expect(await live.events('runner-b', fresh.dispatchId)).toContainEqual(
    expect.objectContaining({ type: 'exited', status: 'completed' }),
  );
  expect(fs.readFileSync(starts, 'utf8')).toBe('started\nstarted\n');
});

it('reopening the same dataDir in another process refuses a second real worker', async () => {
  const signingKey = secret();
  const urls = await realFleet(signingKey);
  const dir = makeDir();
  const starts = path.join(dir, 'restart-starts');
  const task = workerTask('persistent-dispatch', starts);
  const original = await spawnRuntime(dir, urls, signingKey);
  expect(await httpDispatch(original.address, 'runner-a', task)).toMatchObject({ status: 200 });
  expect(await original.events('runner-a', task.dispatchId)).toContainEqual(
    expect.objectContaining({ type: 'exited', status: 'completed' }),
  );
  await original.close();

  const reopened = await spawnRuntime(dir, urls, signingKey);
  const retry = await httpDispatch(reopened.address, 'runner-b', task);
  if (retry.status === 200) await reopened.events('runner-b', task.dispatchId);
  expect.soft(retry).toMatchObject({ status: 409, body: { code: duplicate.code } });
  expect.soft(fs.readFileSync(starts, 'utf8')).toBe('started\n');
  expect(await reopened.events('runner-a', task.dispatchId)).toContainEqual(
    expect.objectContaining({ type: 'exited', status: 'completed' }),
  );
  const fresh = workerTask('operator-new-dispatch', path.join(dir, 'explicit-starts'));
  expect(await httpDispatch(reopened.address, 'runner-b', fresh)).toMatchObject({ status: 200 });
  expect(await reopened.events('runner-b', fresh.dispatchId)).toContainEqual(
    expect.objectContaining({ type: 'exited', status: 'completed' }),
  );
});

it('simultaneous runtime processes with the same dataDir start exactly one worker', async () => {
  const signingKey = secret();
  const urls = await realFleet(signingKey);
  const dir = makeDir();
  const first = await spawnRuntime(dir, urls, signingKey);
  const second = await spawnRuntime(dir, urls, signingKey);
  const starts = path.join(dir, 'race-starts');
  const task = workerTask('concurrent-dispatch', starts);

  const replies = await Promise.all([
    httpDispatch(first.address, 'runner-a', task),
    httpDispatch(second.address, 'runner-b', task),
  ]);
  if (replies[0]?.status === 200) await first.events('runner-a', task.dispatchId);
  if (replies[1]?.status === 200) await second.events('runner-b', task.dispatchId);
  expect.soft(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect.soft(replies.find(({ status }) => status === 409)?.body).toMatchObject({ code: duplicate.code });
  expect(fs.readFileSync(starts, 'utf8')).toBe('started\n');
});

const syntheticUrls: NodeUrls = { 'runner-a': 'http://runner-a.invalid', 'runner-b': 'http://runner-b.invalid' };
const began = '2026-01-01T00:00:00.000Z';
const ended = '2026-01-01T00:00:00.050Z';

function syntheticFleet() {
  const posts: Array<{ nodeId: NodeId; task: RunnerDispatchRequest }> = [];
  const reads: Array<{ nodeId: NodeId; dispatchId: string }> = [];
  const tasks = new Map<string, RunnerDispatchRequest>();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const nodeId = nodeIds.find((id) => syntheticUrls[id] === url.origin);
    if (!nodeId) throw new Error('Unexpected synthetic runner origin');
    if (init?.method === 'POST' && url.pathname === '/v1/runner/dispatch') {
      if (typeof init.body !== 'string') throw new Error('Expected JSON dispatch body');
      const task = JSON.parse(init.body) as RunnerDispatchRequest;
      posts.push({ nodeId, task });
      tasks.set(JSON.stringify([nodeId, task.dispatchId]), task);
      return Response.json({
        ok: true, dispatchId: task.dispatchId, nodeId, plane: 'plane1', role: 'plane1_mac_runner',
        status: 'running', controlEpoch: task.controlEpoch, pid: 101, pgid: 101, startedAt: began,
        eventsPath: '/v1/runner/events/', abortPath: '/v1/runner/abort/',
      } satisfies RunnerDispatchResponse);
    }
    const prefix = '/v1/runner/events/';
    if (init?.method === 'GET' && url.pathname.startsWith(prefix)) {
      const dispatchId = decodeURIComponent(url.pathname.slice(prefix.length));
      const task = tasks.get(JSON.stringify([nodeId, dispatchId]));
      if (!task) throw new Error('Unexpected synthetic event stream');
      reads.push({ nodeId, dispatchId });
      const failed = task.env?.SYNTHETIC_RESULT === 'failure';
      const event = {
        seq: 1, type: 'exited', dispatchId, status: failed ? 'failed' : 'completed',
        exitCode: failed ? 17 : 0, signal: null, durationMs: 50, ts: ended,
      } satisfies RunnerEvent;
      return new Response(`data: ${JSON.stringify(event)}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    throw new Error('Unexpected synthetic runner request');
  };
  vi.stubGlobal('fetch', fetchImpl);
  return { posts, reads, fetchImpl };
}

it('isolates different data directories and leaves an injected coordinator in charge of its own state', async () => {
  const fleet = syntheticFleet();
  const signingKey = secret();
  const leftDir = makeDir();
  const rightDir = makeDir();
  const left = runtime(leftDir, syntheticUrls, signingKey);
  const right = runtime(rightDir, syntheticUrls, signingKey);
  const task = { dispatchId: 'shared-name', command: 'synthetic-invoice', controlEpoch: 1 };
  await expect(left.runnerCoordinator.dispatch('runner-a', task)).resolves.toMatchObject({ nodeId: 'runner-a' });
  await expect(right.runnerCoordinator.dispatch('runner-b', task)).resolves.toMatchObject({ nodeId: 'runner-b' });

  const custom = new RemoteRunnerCoordinator({ sharedSecret: secret(), fetchImpl: fleet.fetchImpl });
  const injected = runtime(leftDir, syntheticUrls, signingKey, { runnerCoordinator: custom });
  expect(injected.runnerCoordinator).toBe(custom);
  await expect(injected.runnerCoordinator.dispatch('runner-b', task)).resolves.toMatchObject({ nodeId: 'runner-b' });
  await expect(injected.runnerCoordinator.dispatch('runner-a', task)).rejects.toMatchObject(duplicate);

  const reopenedLeft = runtime(leftDir, syntheticUrls, signingKey);
  const reopenedRight = runtime(rightDir, syntheticUrls, signingKey);
  expect(reopenedLeft.runnerCoordinator.getTrackedDispatch(task.dispatchId)?.nodeId).toBe('runner-a');
  expect(reopenedRight.runnerCoordinator.getTrackedDispatch(task.dispatchId)?.nodeId).toBe('runner-b');
  expect(fleet.posts.map(({ nodeId }) => nodeId)).toEqual(['runner-a', 'runner-b', 'runner-b']);
});

it('checks 1024 distinct business inputs through batched runtime reopen and recovery', async () => {
  const fleet = syntheticFleet();
  const signingKey = secret();
  const root = makeDir();
  const botsRootDir = path.join(root, 'bots');
  const cwdValues = [makeDir(), makeDir()] as const;
  const semantics = new Set<string>();
  const batchSize = 32;

  for (let batch = 0; batch < 1024 / batchSize; batch++) {
    const dataDir = path.join(root, `batch-${batch}`);
    const first = runtime(dataDir, syntheticUrls, signingKey, { botsRootDir });
    const records = [];
    for (let caseInBatch = 0; caseInBatch < batchSize; caseInBatch++) {
      const scenario = batch * batchSize + caseInBatch;
      const bit = (position: number) => (scenario & (1 << position)) !== 0;
      const owner = bit(0) ? 'runner-b' : 'runner-a';
      const failed = bit(9);
      const task: RunnerDispatchRequest = {
        dispatchId: `case-${caseInBatch}`,
        command: bit(1) ? 'render-receipt' : 'render-invoice',
        args: [bit(2) ? '--detailed' : '--summary'],
        cwd: cwdValues[bit(3) ? 1 : 0],
        env: { SYNTHETIC_FORMAT: bit(4) ? 'json' : 'csv', SYNTHETIC_RESULT: failed ? 'failure' : 'success' },
        controlEpoch: bit(5) ? 29 : 11,
        timeoutMs: bit(6) ? 2300 : 1000,
        gracePeriodMs: bit(7) ? 90 : 50,
        requiredContainmentLevel: bit(8) ? 'kernel_cgroup_v2' : 'posix_pgid_fd_fence',
      };
      await expect(first.runnerCoordinator.dispatch(owner, task)).resolves.toMatchObject({
        nodeId: owner, dispatchId: task.dispatchId, controlEpoch: task.controlEpoch,
      });
      const sent = fleet.posts.at(-1);
      expect(sent).toEqual({ nodeId: owner, task: { ...task, plane: 'plane1' } });
      if (!sent) throw new Error('Missing synthetic dispatch');
      records.push({ sent, owner, task, failed });
    }
    await first.stop();
    const reopened = runtime(dataDir, syntheticUrls, signingKey, { botsRootDir });
    const sentCount = fleet.posts.length;
    for (const { sent, owner, task, failed } of records) {
      expect(reopened.runnerCoordinator.getTrackedDispatch(task.dispatchId)).toMatchObject({
        nodeId: owner, controlEpoch: task.controlEpoch, autoRedispatchForbidden: true, status: 'unverifiable',
      });
      const other = owner === 'runner-a' ? 'runner-b' : 'runner-a';
      await expect(reopened.runnerCoordinator.dispatch(other, task)).rejects.toMatchObject(duplicate);
      const events: RunnerEvent[] = [];
      for await (const event of reopened.runnerCoordinator.streamEvents(owner, task.dispatchId)) events.push(event);
      const outcome = { status: failed ? 'failed' : 'completed', exitCode: failed ? 17 : 0 };
      expect(events).toEqual([{
        ...outcome, seq: 1, type: 'exited', dispatchId: task.dispatchId, signal: null, durationMs: 50, ts: ended,
      }]);
      expect(fleet.reads.at(-1)).toEqual({ nodeId: owner, dispatchId: task.dispatchId });
      expect(reopened.runnerCoordinator.getTrackedDispatch(task.dispatchId)).toMatchObject({
        nodeId: owner, status: outcome.status, lastExitCode: outcome.exitCode, autoRedispatchForbidden: true,
      });

      const { command, args, cwd, env, controlEpoch, timeoutMs, gracePeriodMs, requiredContainmentLevel } = sent.task;
      semantics.add(JSON.stringify({
        nodeId: sent.nodeId, command, args, cwd, env, controlEpoch, timeoutMs, gracePeriodMs,
        requiredContainmentLevel, status: events[0]?.type === 'exited' ? events[0].status : null,
      }));
    }
    expect(fleet.posts).toHaveLength(sentCount);
    await reopened.stop();
  }
  expect(semantics.size).toBe(1024);
  expect(fleet.posts).toHaveLength(1024);
  expect(fleet.reads).toHaveLength(1024);
  console.log(`R9V_CASES=${semantics.size}`);
}, 300_000);
