import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  writeHeartbeatSync,
} from '@/control-plane';

const partition = 'tenant_epoch:opp_a';
const maxEpoch = 0x7fffffff;
const now = 1_700_000_000_000;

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
      const signals: Array<[string, number]> = [];
      handle.registerControlFdListener(({ commandId, frame }) => signals.push([commandId, frame.controlEpoch]));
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
      await expect.poll(() => signals).toEqual([
        [revoke.commandId, 1], [revoke.commandId, 1], ['command_epoch_second', 2], [revoke.commandId, 2],
      ]);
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

  it.skipIf(!process.env.CONTROL_DATABASE_URL_TEST)('replays a persisted command after restart without advancing the epoch', async () => {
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
