import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { RemoteRunnerCoordinator } from '../src/runner/coordinator';
import { RemoteRunnerServer } from '../src/runner/server';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function waitForEvidence(assertion: () => void | Promise<void>): Promise<void> {
  return vi.waitFor(assertion, { timeout: 5_000, interval: 50 });
}

type Demonstration = {
  operationId: string;
  lastOperationId: string;
  startedIds: string[];
  takeover: number;
  close: number;
  progress: number | undefined;
  reopen: number;
};

function demonstratesDetachment(evidence: Demonstration) {
  return evidence.startedIds.length === 1 && evidence.startedIds[0] === evidence.operationId &&
    evidence.lastOperationId === evidence.operationId && evidence.progress !== undefined &&
    evidence.takeover <= evidence.close && evidence.close < evidence.progress && evidence.progress < evidence.reopen;
}

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'ip01-s02-runner-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const sharedSecret = randomUUID();
  const eventFile = join(dir, 'runner.sqlite');
  const dispatchLedgerDir = join(dir, 'ledger');
  const startLog = join(dir, 'started');
  const gate = join(dir, 'release');
  const prep = join(dir, 'prep');
  const ready = join(dir, 'ready');
  const seal = join(dir, 'seal');
  const operationId = 'formal_fixture';
  const nodeId = 'original-fixture';
  const clock = { now: Date.now() };
  const now = () => clock.now;
  const advance = () => ++clock.now;
  const server = new RemoteRunnerServer({
    nodeId, sharedSecret, now, detachedEventJournalPath: eventFile,
    allowedCommands: [process.execPath],
  });
  const address = await server.start();
  cleanup.push(() => server.close());
  const coordinator = new RemoteRunnerCoordinator({ sharedSecret, now, dispatchLedgerDir });
  const registration = { nodeId, endpointUrl: address.url, role: 'plane1_mac_runner', plane: 'plane1', platform: 'linux' } as const;
  coordinator.registerNode(registration);
  const binding = {
    tenantId: 'tenant_fixture', actorId: 'actor_fixture', authorizationId: 'auth_fixture',
    sourceId: 'source_fixture', sourceRevision: 'rev_fixture', operationId,
    idempotencyKey: 'fixture_idem', controlEpoch: 4,
  };
  const assignment = { nodeId, endpointUrl: address.url, leaseExpiresAt: clock.now + 20_000 };
  const detached = {
    dispatchId: operationId, controlEpoch: binding.controlEpoch, command: process.execPath,
    args: ['-e', `
      const fs = require('node:fs');
      const [startLog, prep, gate, ready, seal, id] = process.argv.slice(1);
      fs.appendFileSync(startLog, id + '\\n');
      const prepare = setInterval(() => {
        if (!fs.existsSync(prep)) return;
        clearInterval(prepare);
        fs.writeFileSync(ready, '');
        const timer = setInterval(() => {
          if (!fs.existsSync(gate)) return;
          clearInterval(timer);
          process.stdout.write('synthetic checkpoint');
          const finish = setInterval(() => {
            if (!fs.existsSync(seal)) return;
            clearInterval(finish);
          }, 5);
        }, 5);
      }, 5);
    `, startLog, prep, gate, ready, seal, operationId],
  };
  async function dispatch() {
    await coordinator.dispatchDetached(nodeId, detached, assignment.leaseExpiresAt, assignment.endpointUrl);
  }
  function recover(afterSeq: number) {
    return coordinator.readDetached(nodeId, operationId, afterSeq);
  }
  return { sharedSecret, eventFile, dispatchLedgerDir, address, server, coordinator, registration, assignment,
    binding, operationId, startLog, prep, gate, ready, seal, now, advance, dir, dispatch, recover, detached,
    expire: () => { clock.now = assignment.leaseExpiresAt; },
  };
}

const pausePoints = ['P1_after_durable_takeover', 'P2_after_worker_ready'] as const;

it.each(pausePoints)('keeps one process progressing after close at %s', async (pausePoint) => {
  const f = await harness();
  const { Ip01DetachSessionManager, SqliteIp01DetachStore } = await import('../../plane1-cockpit-runtime/src/ip01-detach-session');
  const store = new SqliteIp01DetachStore(join(f.dir, 'session.sqlite'));
  const manager = new Ip01DetachSessionManager({
    store, now: f.now, pollIntervalMs: 15,
    launch: f.dispatch,
    read: (_assignment, _operationId, afterSeq) => f.recover(afterSeq),
    stopThroughControl: async () => { throw new Error('unexpected stop'); },
  });
  cleanup.push(() => { manager.dispose(); store.close(); });
  manager.submit(f.binding);
  manager.reserve(f.operationId, f.assignment);
  const updates = vi.fn();
  const unsubscribe = manager.subscribe(f.operationId, updates);
  await manager.start(f.operationId);
  await waitForEvidence(() => expect(manager.view(f.operationId).phase).toBe('taken_over'));
  if (pausePoint === 'P2_after_worker_ready') {
    writeFileSync(f.prep, '');
    await waitForEvidence(() => expect(existsSync(f.ready)).toBe(true));
  } else {
    expect(existsSync(f.ready)).toBe(false);
  }
  const takeover = Date.parse(manager.view(f.operationId).takenOverAt!);
  const close = f.advance();
  manager.closePage({ kind: 'formal', unsubscribe });
  const countAtClose = updates.mock.calls.length;
  expect(manager.view(f.operationId).progress).toEqual([]);
  writeFileSync(f.prep, '');
  await waitForEvidence(() => expect(existsSync(f.ready)).toBe(true));
  f.advance();
  writeFileSync(f.gate, '');
  await waitForEvidence(() => expect(manager.view(f.operationId).progress).toHaveLength(1));
  expect(updates).toHaveBeenCalledTimes(countAtClose);
  const reopen = f.advance();
  const reopened = vi.fn();
  cleanup.push(manager.subscribe(f.operationId, reopened));
  const projection = manager.view(f.operationId);
  expect(reopened).toHaveBeenCalledOnce();
  expect(demonstratesDetachment({
    operationId: f.operationId, lastOperationId: projection.receipt.operationId,
    startedIds: readFileSync(f.startLog, 'utf8').trim().split('\n'), takeover, close,
    progress: Date.parse(projection.progress[0]!.ts), reopen,
  })).toBe(true);
  writeFileSync(f.seal, '');
  await waitForEvidence(() => expect(manager.view(f.operationId).phase).toBe('completed'));
  expect((await f.recover(0)).events.map((event) => [event.seq, event.type])).toEqual([
    [1, 'started'], [2, 'taken_over'], [3, 'stdout'], [4, 'exited'],
  ]);
});

const resets = pausePoints.flatMap((pause) => [1, 2, 3].map((number) => ({ pause, number })));

it.each(resets)('$pause reset $number rejects heartbeat-only and a real changed-number run', async ({ pause }) => {
  const f = await harness();
  await f.dispatch();
  const initial = await f.recover(0);
  expect(initial.events.map((event) => event.type)).toEqual(['started', 'taken_over']);
  if (pause === 'P2_after_worker_ready') {
    writeFileSync(f.prep, '');
    await waitForEvidence(() => expect(existsSync(f.ready)).toBe(true));
  } else {
    expect(existsSync(f.ready)).toBe(false);
  }
  const takeover = Date.parse(initial.events[1]!.ts);
  const close = f.advance();
  await f.coordinator.checkNodeHealth(f.assignment.nodeId);
  expect((await f.recover(2)).events).toEqual([]);
  expect(demonstratesDetachment({
    operationId: f.operationId, lastOperationId: f.operationId,
    startedIds: [f.operationId], takeover, close, progress: undefined, reopen: f.advance(),
  })).toBe(false);

  // Inject the invalid retry as an actual second synthetic worker. The normal manager never issues it.
  const replacement = 'replacement_fixture';
  const alternateGate = join(f.dir, 'alternate-gate');
  const alternateReady = join(f.dir, 'alternate-ready');
  const alternateSeal = join(f.dir, 'alternate-seal');
  writeFileSync(f.prep, '');
  writeFileSync(alternateSeal, '');
  await f.coordinator.dispatchDetached(f.assignment.nodeId, {
    ...f.detached,
    dispatchId: replacement,
    args: [...f.detached.args.slice(0, 4), alternateGate, alternateReady, alternateSeal, replacement],
  }, f.assignment.leaseExpiresAt, f.assignment.endpointUrl);
  await waitForEvidence(() => expect(existsSync(alternateReady)).toBe(true));
  f.advance();
  writeFileSync(alternateGate, '');
  let progress: number | undefined;
  await waitForEvidence(async () => {
    const read = await f.coordinator.readDetached(f.assignment.nodeId, replacement, 0);
    const evidence = read.events.find((event) => event.type === 'stdout');
    expect(evidence).toMatchObject({ dispatchId: replacement, chunk: 'synthetic checkpoint' });
    progress = Date.parse(evidence!.ts);
  });
  expect((await f.recover(2)).events).toEqual([]);
  f.coordinator.unregisterNode(f.assignment.nodeId);
  expect(await f.recover(2)).toMatchObject({ state: 'unverifiable', events: [] });
  const startedIds = readFileSync(f.startLog, 'utf8').trim().split('\n');
  expect(startedIds.sort()).toEqual([f.operationId, replacement].sort());
  expect(demonstratesDetachment({
    operationId: f.operationId, lastOperationId: replacement,
    startedIds, takeover, close, progress, reopen: f.advance(),
  })).toBe(false);
});

it.each(['address', 'expiry', 'gap'] as const)('preserves the last confirmed position when recovery meets %s', async (fault) => {
  const f = await harness();
  await f.dispatch();
  expect(await f.recover(0)).toMatchObject({ state: 'live', events: [{ seq: 1 }, { seq: 2 }] });
  if (fault === 'address') f.coordinator.registerNode({ ...f.registration, endpointUrl: 'http://127.0.0.1:1' });
  if (fault === 'expiry') f.expire();
  if (fault === 'gap') {
    writeFileSync(f.prep, '');
    writeFileSync(f.gate, '');
    await waitForEvidence(async () => expect((await f.recover(2)).events).toHaveLength(1));
    writeFileSync(f.seal, '');
    await waitForEvidence(async () => expect((await f.recover(2)).state).toBe('terminal'));
    const db = new DatabaseSync(f.eventFile);
    db.exec('DELETE FROM detached_events WHERE seq = 3');
    db.close();
  }
  expect(await f.recover(2)).toMatchObject({ state: 'unverifiable', events: [] });
});

it('reads a persistent terminal journal after runner reset and forbids another physical start', async () => {
  const f = await harness();
  await f.dispatch();
  writeFileSync(f.prep, '');
  writeFileSync(f.gate, '');
  writeFileSync(f.seal, '');
  await waitForEvidence(async () => expect((await f.recover(0)).state).toBe('terminal'));
  await f.server.close();
  const restarted = new RemoteRunnerServer({
    nodeId: f.assignment.nodeId, sharedSecret: f.sharedSecret, now: f.now, port: f.address.port,
    detachedEventJournalPath: f.eventFile, allowedCommands: [process.execPath],
  });
  await restarted.start();
  cleanup.push(() => restarted.close());
  const restored = new RemoteRunnerCoordinator({
    sharedSecret: f.sharedSecret, now: f.now, dispatchLedgerDir: f.dispatchLedgerDir,
  });
  restored.registerNode(f.registration);
  await waitForEvidence(async () => {
    expect(await restored.readDetached(f.assignment.nodeId, f.operationId, 2))
      .toMatchObject({ state: 'terminal', events: [{ seq: 3 }, { seq: 4 }] });
  });
  await expect(f.dispatch()).rejects.toThrow();
  const unrelatedCoordinator = new RemoteRunnerCoordinator({
    sharedSecret: f.sharedSecret, now: f.now, dispatchLedgerDir: join(f.dir, 'other-ledger'),
  });
  unrelatedCoordinator.registerNode(f.registration);
  await expect(unrelatedCoordinator.dispatchDetached(f.assignment.nodeId, f.detached,
    f.assignment.leaseExpiresAt, f.assignment.endpointUrl))
    .rejects.toMatchObject({ code: 'ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH' });
  expect(readFileSync(f.startLog, 'utf8').trim().split('\n')).toEqual([f.operationId]);
});

it('stops via an independent control callback after the formal subscriber has closed', async () => {
  const f = await harness();
  const { Ip01DetachSessionManager, SqliteIp01DetachStore } = await import('../../plane1-cockpit-runtime/src/ip01-detach-session');
  const store = new SqliteIp01DetachStore(join(f.dir, 'stop.sqlite'));
  const stopThroughControl = vi.fn(async ({ stopOperationId }: { stopOperationId: string }) => ({
    ...await f.coordinator.abortDetached(f.assignment.nodeId, f.operationId,
      f.assignment.leaseExpiresAt, f.assignment.endpointUrl, {
        reason: 'fixture_p_ctrl', controlEpoch: f.binding.controlEpoch,
      }),
    stopOperationId,
  }));
  const manager = new Ip01DetachSessionManager({
    store, now: f.now, pollIntervalMs: 15, launch: f.dispatch,
    read: (_assignment, _operationId, afterSeq) => f.recover(afterSeq),
    stopThroughControl,
  });
  cleanup.push(() => { manager.dispose(); store.close(); });
  manager.submit(f.binding);
  manager.reserve(f.operationId, f.assignment);
  const unsubscribe = manager.subscribe(f.operationId, () => {});
  await manager.start(f.operationId);
  await waitForEvidence(() => expect(manager.view(f.operationId).phase).toBe('taken_over'));
  manager.closePage({ kind: 'formal', unsubscribe });
  f.advance();
  const stopping = manager.stop(f.operationId, 'independent_stop_fixture');
  expect(manager.view(f.operationId).phase).toBe('stop_pending_verification');
  await stopping;
  expect(manager.view(f.operationId).phase).toBe('stopped');
  await waitForEvidence(async () => {
    expect(await f.recover(2)).toMatchObject({
      state: 'terminal', events: [
        { type: 'abort_requested', seq: 3 }, { type: 'exited', seq: 4, status: 'aborted' },
      ],
    });
  });
  expect(stopThroughControl).toHaveBeenCalledOnce();
});

it('fences a delayed dispatch at the original node when control arrives first', async () => {
  const f = await harness();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const delayed = new RemoteRunnerCoordinator({
    sharedSecret: f.sharedSecret, now: f.now, dispatchLedgerDir: f.dispatchLedgerDir,
    fetchImpl: async (input, init) => {
      if (init?.method === 'POST' && new URL(String(input)).pathname === '/v1/runner/dispatch') await gate;
      return fetch(input, init);
    },
  });
  delayed.registerNode(f.registration);
  const launch = delayed.dispatchDetached(f.assignment.nodeId, f.detached,
    f.assignment.leaseExpiresAt, f.assignment.endpointUrl);
  const rejectLaunch = expect(launch).rejects.toMatchObject({
    code: 'ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH',
  });
  try {
    await expect(f.coordinator.abortDetached(f.assignment.nodeId, f.operationId,
      f.assignment.leaseExpiresAt, f.assignment.endpointUrl, {
        controlEpoch: f.binding.controlEpoch, reason: 'fixture_control_before_launch',
      })).rejects.toMatchObject({ code: 'ERR_RUNNER_DISPATCH_NOT_FOUND' });
  } finally {
    release();
  }
  await rejectLaunch;
  expect(existsSync(f.startLog)).toBe(false);
});

it('recovers the original journal after losing the launch acknowledgement without a second dispatch', async () => {
  const f = await harness();
  let posts = 0;
  const dropping = new RemoteRunnerCoordinator({
    sharedSecret: f.sharedSecret, now: f.now, dispatchLedgerDir: f.dispatchLedgerDir,
    fetchImpl: async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === 'POST') {
        posts += 1;
        await response.text();
        throw new Error('synthetic acknowledgement loss');
      }
      return response;
    },
  });
  dropping.registerNode(f.registration);
  await expect(dropping.dispatchDetached(f.assignment.nodeId, f.detached,
    f.assignment.leaseExpiresAt, f.assignment.endpointUrl)).rejects.toThrow();
  expect(await dropping.readDetached(f.assignment.nodeId, f.operationId, 0)).toMatchObject({
    state: 'live', events: [{ type: 'started', seq: 1 }, { type: 'taken_over', seq: 2 }],
  });
  await expect(dropping.dispatchDetached(f.assignment.nodeId, f.detached,
    f.assignment.leaseExpiresAt, f.assignment.endpointUrl)).rejects.toThrow();
  expect(posts).toBe(1);
});

it('rejects a different node behind the original address before launching a worker', async () => {
  const f = await harness();
  const wrongIdentity = 'unexpected-fixture';
  f.coordinator.registerNode({ ...f.registration, nodeId: wrongIdentity });
  await expect(f.coordinator.dispatchDetached(wrongIdentity, f.detached,
    f.assignment.leaseExpiresAt, f.assignment.endpointUrl)).rejects.toMatchObject({
    code: 'ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH',
  });
  expect(existsSync(f.startLog)).toBe(false);
});
