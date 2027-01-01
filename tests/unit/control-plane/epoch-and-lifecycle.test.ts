import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageChannel, markAsUncloneable, receiveMessageOnPort, type MessagePort } from 'node:worker_threads';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  CONTROL_HEALTH_FAULTED,
  CONTROL_HEALTH_OK,
  CONTROL_HEALTH_SHUTTING_DOWN,
  assertNotRevokedSync,
  createControlEpochMemory,
  fetchControlHealth,
  getActiveControlPlane,
  isEgressAllowedSync,
  publishRevocationEpochAtomic,
  raisePartitionEpochAtomic,
  readControlHealthSync,
  readExactPartitionBucketSync,
  readGlobalEpochSync,
  sendControlRevokeRequest,
  setControlHealthSync,
  startControlPlane,
  startControlWorkerRuntime,
  writeHeartbeatSync,
} from '@/control-plane';

const partition = 'tenant_epoch:opp_a';
const maxEpoch = 0x7fffffff;
const now = 1_700_000_000_000;

// Node 24.3 returns true on enqueue. Exercise the declared void contract too,
// forwarding each message to the real port and verifying receipt on its peer.
function forwardWithoutReturn(port: MessagePort): void {
  const post = port.postMessage.bind(port);
  port.postMessage = (value) => { post(value); };
}

describe('control-plane epoch memory', () => {
  it('ignores stale replay writes and rejects values that cannot be represented', () => {
    const view = createControlEpochMemory(16);
    expect(raisePartitionEpochAtomic(view, partition, 7)).toBe(7);
    expect(raisePartitionEpochAtomic(view, partition, 2)).toBe(7);
    expect(raisePartitionEpochAtomic(view, partition, 7)).toBe(7);
    for (const invalid of [NaN, 1.25, -1, maxEpoch + 1]) {
      expect(() => raisePartitionEpochAtomic(view, partition, invalid)).toThrow(RangeError);
      expect(() => publishRevocationEpochAtomic(view, partition, invalid)).toThrow(RangeError);
    }
    expect(() => createControlEpochMemory(16, maxEpoch + 1)).toThrow(RangeError);
    expect(readExactPartitionBucketSync(view, partition)).toBe(7);
    expect(readGlobalEpochSync(view)).toBe(7);
  });

  it('fails closed without wrapping an exhausted epoch', () => {
    const view = createControlEpochMemory(16);
    setControlHealthSync(view, CONTROL_HEALTH_OK);
    writeHeartbeatSync(view, now);
    raisePartitionEpochAtomic(view, partition, maxEpoch);
    expect(() => publishRevocationEpochAtomic(view, partition)).toThrow(RangeError);
    expect(readExactPartitionBucketSync(view, partition)).toBe(maxEpoch);
    expect(readGlobalEpochSync(view)).toBe(maxEpoch);
    expect(readControlHealthSync(view)).toBe(CONTROL_HEALTH_FAULTED);
    expect(isEgressAllowedSync(view, partition, maxEpoch, 500, now)).toBe(false);
  });

  it('enforces the same heartbeat age inputs in throwing and boolean guards', () => {
    const view = createControlEpochMemory(16);
    setControlHealthSync(view, CONTROL_HEALTH_OK);
    writeHeartbeatSync(view, now);
    expect(isEgressAllowedSync(view, partition, 0, 500, now + 500)).toBe(true);
    for (const [ageLimit, clock] of [[NaN, now], [0, now], [500, NaN], [500, now + 501]] as const) {
      expect(() => assertNotRevokedSync(view, partition, 0, ageLimit, clock))
        .toThrow(expect.objectContaining({ code: 'HEARTBEAT_EXPIRED_FAIL_CLOSED' }));
      expect(isEgressAllowedSync(view, partition, 0, ageLimit, clock)).toBe(false);
    }
  });
});

describe('control-plane worker lifecycle', () => {
  it.each(['false', 'throw'])('recovers from postMessage failure (%s) with a live void-returning port', async (failure) => {
    const view = createControlEpochMemory();
    const { port1, port2 } = new MessageChannel();
    const hadRef = port1.hasRef();
    const controlAuthToken = randomUUID();
    const runtime = await startControlWorkerRuntime({
      sharedBuffer: view.buffer, bucketCount: view.bucketCount, controlAuthToken, controlPort: port1,
    });
    const send = () => sendControlRevokeRequest({ ...runtime, controlAuthToken }, {
      commandId: 'command_port_retry', tenantId: 'tenant_epoch', opportunityId: 'opp_a',
      partitionKey: partition, actorId: 'actor_epoch', reason: 'user_stop_or_plan_only',
      tightenOnly: true, requestedAt: new Date(now).toISOString(),
    });
    try {
      expect(port1.hasRef()).toBe(hadRef);
      const original = port1.postMessage;
      port1.postMessage = (value) => {
        if (failure === 'false') return false;
        markAsUncloneable(value);
        return original.call(port1, value);
      };
      await expect(send()).rejects.toThrow('status=503');
      expect(receiveMessageOnPort(port2)).toBeUndefined();
      expect(readExactPartitionBucketSync(view, partition)).toBe(1);
      const globalEpoch = readGlobalEpochSync(view);
      port1.postMessage = original;
      forwardWithoutReturn(port1);
      expect(port1.postMessage('probe')).toBeUndefined();
      expect(receiveMessageOnPort(port2)?.message).toBe('probe');
      await expect(send()).resolves.toMatchObject({ ok: true, newControlEpoch: 1 });
      expect(receiveMessageOnPort(port2)?.message).toMatchObject({
        commandId: 'command_port_retry', frame: { frameType: 'control.revoke_now', controlEpoch: 1 },
      });
      await expect(send()).resolves.toMatchObject({ ok: true, newControlEpoch: 1 });
      expect(receiveMessageOnPort(port2)).toBeUndefined();
      expect(readGlobalEpochSync(view)).toBe(globalEpoch);
    } finally {
      await runtime.shutdown();
      port2.close();
    }
  });

  it('retries unfinished broadcast and commit cancellation without a second epoch bump', async () => {
    const view = createControlEpochMemory();
    const disconnected = new MessageChannel();
    const channel = new MessageChannel();
    const config = {
      sharedBuffer: view.buffer, bucketCount: view.bucketCount,
      controlAuthToken: randomUUID(), controlPort: disconnected.port2,
    };
    const runtime = await startControlWorkerRuntime(config);
    const request = {
      commandId: 'command_fence_retry', tenantId: 'tenant_epoch', opportunityId: 'opp_a',
      partitionKey: partition, actorId: 'actor_epoch', reason: 'user_stop_or_plan_only',
      tightenOnly: true, requestedAt: new Date(now).toISOString(),
    } as const;
    const send = () => sendControlRevokeRequest({ ...runtime, controlAuthToken: config.controlAuthToken }, request);
    const signal = { commandId: request.commandId, frame: { frameType: 'control.revoke_now', controlEpoch: 1 } };
    try {
      disconnected.port2.close();
      await expect(send()).rejects.toThrow('status=503');
      expect(readExactPartitionBucketSync(view, partition)).toBe(1);
      const globalEpoch = readGlobalEpochSync(view);

      // A replacement may have already emitted close before it is installed.
      const stale = new MessageChannel();
      const closed = once(stale.port1, 'close');
      stale.port2.close();
      await closed;
      config.controlPort = stale.port1;
      await expect(send()).rejects.toThrow('status=503');

      config.controlPort = channel.port2;
      const unreachable = {
        commitId: 'unreachable', writerPid: 1, tenantId: request.tenantId, opportunityId: request.opportunityId,
        cancelPoolConfig: { host: join(tmpdir(), randomUUID()) },
      };
      runtime.registerActivePgCommit(unreachable);
      // A real connection to a missing PG socket must fail closed on every attempt.
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(send()).rejects.toThrow('status=503');
        expect(receiveMessageOnPort(channel.port1)?.message).toMatchObject(signal);
      }
      runtime.unregisterActivePgCommit('unreachable');
      await expect(send()).resolves.toMatchObject({ newControlEpoch: 1 });
      expect(receiveMessageOnPort(channel.port1)?.message).toMatchObject(signal);
      // A completed command must not re-cancel work registered afterwards.
      runtime.registerActivePgCommit({ ...unreachable, commitId: 'later' });
      await expect(send()).resolves.toMatchObject({ newControlEpoch: 1 });
      expect(receiveMessageOnPort(channel.port1)).toBeUndefined();
      expect(readExactPartitionBucketSync(view, partition)).toBe(1);
      expect(readGlobalEpochSync(view)).toBe(globalEpoch);
    } finally {
      await runtime.shutdown();
      disconnected.port1.close();
      channel.port1.close();
      channel.port2.close();
    }
  });

  it('acknowledges duplicate and late retries without advancing the epoch again', async () => {
    const handle = await startControlPlane({ registerAsActive: false });
    const revoke = {
      commandId: 'command_epoch_first',
      tenantId: 'tenant_epoch',
      opportunityId: 'opp_a',
      partitionKey: partition,
      actorId: 'actor_epoch',
      reason: 'user_stop_or_plan_only',
      tightenOnly: true,
      requestedAt: new Date(now).toISOString(),
    } as const;
    try {
      const firstSignal = once(handle.controlPort, 'message');
      const results = await Promise.all([
        sendControlRevokeRequest(handle, revoke),
        sendControlRevokeRequest(handle, revoke),
      ]);
      expect((await firstSignal)[0]).toMatchObject({ commandId: revoke.commandId });
      expect(results.map((result) => result.newControlEpoch)).toEqual([1, 1]);
      const next = await sendControlRevokeRequest(handle, { ...revoke, commandId: 'command_epoch_second' });
      expect(next.newControlEpoch).toBe(2);
      const globalEpoch = handle.getGlobalEpoch();
      await sendControlRevokeRequest(handle, revoke);
      expect(readExactPartitionBucketSync(handle.view, partition)).toBe(2);
      expect(handle.getGlobalEpoch()).toBe(globalEpoch);
      await expect(sendControlRevokeRequest(handle, {
        ...revoke,
        opportunityId: 'opp_b',
        partitionKey: 'tenant_epoch:opp_b',
      })).rejects.toThrow('status=409');
      expect(readExactPartitionBucketSync(handle.view, 'tenant_epoch:opp_b')).toBe(0);
    } finally {
      await handle.stop();
    }
  });

  it.skipIf(!process.env.CONTROL_DATABASE_URL_TEST)('replays the fence after restart without republishing the persisted epoch', async () => {
    const controlDatabaseUrl = process.env.CONTROL_DATABASE_URL_TEST!;
    const db = new Pool({ connectionString: process.env.DATABASE_URL_TEST ?? controlDatabaseUrl });
    const suffix = randomUUID().slice(0, 12);
    const tenantId = `tenant_replay_${suffix}`;
    const actorId = `actor_replay_${suffix}`;
    const partitionKey = `${tenantId}:opp_a`;
    const payload = {
      commandId: `command_replay_${suffix}`, tenantId, actorId, partitionKey, opportunityId: 'opp_a',
      reason: 'user_stop_or_plan_only', tightenOnly: true, requestedAt: new Date(now).toISOString(),
    } as const;
    let handle: Awaited<ReturnType<typeof startControlPlane>> | undefined;
    try {
      await db.query("INSERT INTO tenants (id, display_name, default_execution_mode) VALUES ($1, $1, 'byok')", [tenantId]);
      await db.query(
        "INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids, active) VALUES ($1, $2, $1, 'sme_owner', '[]', true)",
        [actorId, tenantId],
      );
      handle = await startControlPlane({ controlDatabaseUrl, registerAsActive: false });
      await sendControlRevokeRequest(handle, payload);
      await handle.stop();
      handle = await startControlPlane({ controlDatabaseUrl, registerAsActive: false });
      const restoredEpoch = readExactPartitionBucketSync(handle.view, partitionKey);
      expect(restoredEpoch).toBeGreaterThanOrEqual(1);
      const restoredGlobal = handle.getGlobalEpoch();
      const signal = once(handle.controlPort, 'message', { signal: AbortSignal.timeout(2_000) });
      const replay = await sendControlRevokeRequest(handle, payload);
      expect(replay.newControlEpoch).toBe(restoredEpoch);
      expect(handle.getGlobalEpoch()).toBe(restoredGlobal);
      expect((await signal)[0]).toMatchObject({
        commandId: payload.commandId, frame: { frameType: 'control.revoke_now', controlEpoch: restoredEpoch },
      });
      const rows = await db.query('SELECT epoch_value::text FROM control_epochs WHERE partition_key = $1', [partitionKey]);
      expect(rows.rows).toEqual([{ epoch_value: '1' }]);
      const next = await sendControlRevokeRequest(handle, { ...payload, commandId: `${payload.commandId}_next` });
      expect(next.newControlEpoch).toBe(restoredEpoch + 1);
    } finally {
      await handle?.stop();
      await db.end();
    }
  });

  it.skipIf(!process.env.CONTROL_DATABASE_URL_TEST).each([
    'native', 'void',
  ])('cancels a live blocked PG COMMIT on retry after a lost control port (%s return)', async (mode) => {
    const connectionString = process.env.DATABASE_URL_TEST ?? process.env.CONTROL_DATABASE_URL_TEST!;
    const db = new Pool({ connectionString });
    const view = createControlEpochMemory();
    const lost = new MessageChannel();
    const channel = new MessageChannel();
    const config = {
      sharedBuffer: view.buffer, bucketCount: view.bucketCount,
      controlAuthToken: randomUUID(), controlPort: lost.port2,
    };
    const runtime = await startControlWorkerRuntime(config);
    const writer = await db.connect();
    const blocker = await db.connect();
    try {
      const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await blocker.query('SELECT pg_advisory_lock($1)', [pid]);
      // A deferred trigger on a session-local table holds COMMIT until cancelled.
      await writer.query(`
        CREATE TEMP TABLE fence_probe (id int);
        CREATE FUNCTION pg_temp.block_commit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(pg_backend_pid()); RETURN NEW; END $$;
        CREATE CONSTRAINT TRIGGER fence_block AFTER INSERT ON fence_probe
          DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pg_temp.block_commit();
      `);
      await writer.query('BEGIN');
      await writer.query('INSERT INTO fence_probe VALUES (1)');
      const commit = writer.query('COMMIT').then(() => 'committed', (err: { code: string }) => err.code);
      const isBlocked = async () => (await blocker.query(
        'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [pid],
      )).rows[0].blocked;
      await expect.poll(isBlocked).toBe(true);
      runtime.registerActivePgCommit({
        commitId: 'blocked', tenantId: 'tenant_epoch', opportunityId: 'opp_a',
        writerPid: pid, cancelPoolConfig: { connectionString },
      });
      const send = () => sendControlRevokeRequest({ ...runtime, controlAuthToken: config.controlAuthToken }, {
        commandId: 'command_live_retry', tenantId: 'tenant_epoch', opportunityId: 'opp_a',
        partitionKey: partition, actorId: 'actor_epoch', reason: 'user_stop_or_plan_only',
        tightenOnly: true, requestedAt: new Date(now).toISOString(),
      });
      lost.port2.close();
      await expect(send()).rejects.toThrow('status=503');
      expect(readExactPartitionBucketSync(view, partition)).toBe(1);
      expect(await isBlocked()).toBe(true);
      if (mode === 'void') forwardWithoutReturn(channel.port1);
      config.controlPort = channel.port1;
      await expect(send()).resolves.toMatchObject({ newControlEpoch: 1 });
      expect(receiveMessageOnPort(channel.port2)?.message.frame).toMatchObject({
        frameType: 'control.revoke_now', controlEpoch: 1,
      });
      await expect.poll(isBlocked).toBe(false);
      await expect(commit).resolves.toBe('57014');
      expect((await writer.query('SELECT * FROM fence_probe')).rows).toEqual([]);
      // The registration is still present. A second cancellation would fail.
      await expect(send()).resolves.toMatchObject({ ok: true, newControlEpoch: 1 });
      expect(receiveMessageOnPort(channel.port2)).toBeUndefined();
    } finally {
      blocker.release(true);
      writer.release(true);
      await runtime.shutdown();
      lost.port1.close();
      channel.port1.close();
      channel.port2.close();
      await db.end();
    }
  });

  it('shares shutdown completion across reentrant callers and fences egress immediately', async () => {
    const handle = await startControlPlane({ registerAsActive: false });
    try {
      const first = handle.stop();
      const second = handle.stop();
      expect(second).toBe(first);
      expect(readControlHealthSync(handle.view)).toBe(CONTROL_HEALTH_SHUTTING_DOWN);
      await second;
      expect(handle.worker.threadId).toBe(-1);
    } finally {
      await handle.stop();
    }
  });

  it('preserves the listening worker when a second worker requests the same socket', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'c01-'));
    const socketPath = join(directory, 'control.sock');
    const first = await startControlPlane({ socketPath, registerAsActive: false });
    try {
      const attempt = startControlPlane({ socketPath, registerAsActive: false });
      // Clean up the contender if it incorrectly binds the active socket.
      void attempt.then((contender) => contender.stop(), () => {});
      await expect(attempt).rejects.toThrow('EADDRINUSE');
      expect((await fetchControlHealth({ socketPath })).threadId).toBe(first.threadId);
    } finally {
      await first.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fences egress and clears the active handle after an unexpected worker exit', async () => {
    const handle = await startControlPlane();
    try {
      await handle.worker.terminate();
      expect(getActiveControlPlane()).toBeNull();
      expect(readControlHealthSync(handle.view)).toBe(CONTROL_HEALTH_FAULTED);
    } finally {
      await handle.stop();
    }
  });
});
