import { readlinkSync, readdirSync, readFileSync } from 'node:fs';
import type { PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { evaluateOfflineReconnectGate, evaluateRevokeBroadcast } from '../../src/cloud-protocol';
import { ip01Transaction } from '../../packages/plane1-cockpit-runtime/src/ip01-conversations.ts';
import { openMatterPg } from '../../packages/plane1-cockpit-runtime/src/wb30/pg/archive.ts';
import { executeIdempotentCommand } from '../../packages/plane1-cockpit-runtime/src/wb30/core/idempotency.ts';
import { wb30Err } from '../../packages/plane1-cockpit-runtime/src/wb30/core/contracts.ts';
import type { Wb30TransactionContext } from '../../packages/plane1-cockpit-runtime/src/wb30/core/ports.ts';
import { businessEffect, PgUnavailable } from '../../packages/plane1-cockpit-runtime/src/wb30/pg/transaction.ts';
import {
  assertAuditImmutable,
  authenticate,
  authorityFor,
  clock,
  cmd,
  digest,
  id,
  identity,
  isolated,
  isTimeTravelNoPg,
  open,
  poolFor,
  seed,
  seedUser,
  start,
  success,
  turn,
} from './wb30-pg18-fixture';
import { barrier, cold, job } from './wb30-pg18-process';

it('[pure] real P8 signatures enforce freshness, partition, challenge and monotone epochs', () => {
  const p = identity();
  const { local, reconnect, revoke } = p;
  const options = { issuerPublicKey: p.issuerPublicKey, expectedNonce: p.expectedNonce, nowMs: Date.now() };
  expect(evaluateOfflineReconnectGate(reconnect, local, options)).toMatchObject({
    ok: true,
    data: { action: 'resume_sync' },
  });
  expect(evaluateOfflineReconnectGate(reconnect, { ...local, policyEpoch: 0 }, options)).toMatchObject({
    ok: true,
    data: { action: 'invalidate_and_resync' },
  });
  expect(evaluateOfflineReconnectGate(reconnect, local, { ...options, nowMs: Date.now() + 360_000 })).toMatchObject({
    code: 'STALE_RECONNECT_PROOF',
  });
  expect(evaluateOfflineReconnectGate(reconnect, local, { ...options, expectedNonce: id() })).toMatchObject({
    code: 'RECONNECT_NONCE_MISMATCH',
  });
  expect(evaluateOfflineReconnectGate({ ...reconnect, signature: revoke.signature }, local, options)).toMatchObject({
    code: 'INVALID_RECONNECT_SIGNATURE',
  });
  expect(evaluateRevokeBroadcast({ ...revoke, signature: reconnect.signature }, local, p)).toMatchObject({
    code: 'INVALID_REVOKE_SIGNATURE',
  });
  expect(evaluateRevokeBroadcast(revoke, { ...local, deviceId: id() }, p)).toMatchObject({
    data: { action: 'noop_other_device' },
  });
  expect(evaluateRevokeBroadcast(revoke, local, p)).toMatchObject({ data: { action: 'revoke_and_clear_screen' } });
  expect(
    evaluateRevokeBroadcast(revoke, { ...local, lastAppliedRevokeOperationId: revoke.revokeOperationId }, p),
  ).toMatchObject({ data: { action: 'noop_already_at_epoch' } });
  for (const key of ['policyEpoch', 'controlEpoch'] as const) {
    const advanced = { ...local, [key]: local[key] + 1 };
    expect(evaluateRevokeBroadcast(revoke, advanced, p).ok).toBe(false);
    expect(evaluateOfflineReconnectGate(reconnect, advanced, options).ok).toBe(false);
  }
});

describe.skipIf(isTimeTravelNoPg)('live PG18', () => {
  it('EVAL-15 actual outbox, mapping and FK faults roll back the entire write and permit the same key', () =>
    isolated(async (pool) => {
      const p = identity(),
        bot = await seed(pool, p);
      for (const target of ['wb30_outbox', 'wb30_outbox_refs', 'fk']) {
        const { conversationId: c } = await start(pool, p, bot);
        const key = id(),
          operationId = id();
        const change = {
          ...cmd(p, 'rev-1', operationId),
          conversationId: c,
          expectedRevision: 'rev-1',
          reference: { kind: 'order' as const, value: id() },
          receiptIds: [],
        };
        const table = target === 'fk' ? 'wb30_outbox_refs' : target;
        const failure =
          target === 'fk'
            ? "NEW.physical_event_id='unmapped'; RETURN NEW;"
            : "RAISE EXCEPTION 'write blocked' USING ERRCODE='23514';";
        await pool.query(`CREATE FUNCTION reject_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${failure} END $$;
        CREATE TRIGGER fail BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION reject_write()`);
        const run = async () => (await open(pool, p, key)).thread.bind(change);
        await expect(run()).rejects.toBeInstanceOf(PgUnavailable);
        expect(
          (await pool.query('SELECT version_seq FROM wb30_conversations WHERE conversation_id=$1', [c])).rows[0].version_seq,
        ).toBe(1);
        for (const name of ['thread_references', 'operations', 'audit', 'sync_mutations'])
          expect((await pool.query('SELECT FROM wb30_' + name + ' WHERE operation_id=$1', [operationId])).rowCount).toBe(0);
        expect(
          (
            await pool.query('SELECT FROM wb30_outbox WHERE operation_id=$1', [
              digest(JSON.stringify([p.actor.tenantId, p.actor.actorId, operationId])),
            ])
          ).rowCount,
        ).toBe(0);
        expect((await pool.query('SELECT FROM wb30_outbox_refs WHERE logical_operation_id=$1', [operationId])).rowCount).toBe(
          0,
        );
        await pool.query('DROP TRIGGER fail ON ' + table + '; DROP FUNCTION reject_write()');
        success(await run());
      }
      const client = await pool.connect();
      try {
        await assertAuditImmutable(client, 'UPDATE wb30_audit SET revision=NULL');
      } finally {
        client.release();
      }
    }));

  it('EVAL-15 savepoint rolls back a completed inner write and cleans only nonpersistent rejected reservations', () =>
    isolated(async (pool) => {
      const p = identity(),
        bot = await seed(pool, p),
        t = p.actor.tenantId;
      const { conversationId: c } = await start(pool, p, bot);
      const other = id(),
        op = id();
      await pool.query(
        `INSERT INTO wb30_operations(tenant_id,actor_id,operation_id,action,space_kind,payload_sha256,state,http_status)
      VALUES($1,$2,$3,'wb30.thread.turn.create','personal',$4,'pending',202)`,
        [t, other, op, digest(op)],
      );
      await pool.query(
        `INSERT INTO wb30_sync_mutations(tenant_id,actor_id,operation_id,issuer_fingerprint,device_id,protocol_version,
      policy_epoch,control_epoch,idempotency_key,entity_type,outbox_operation_id)
      VALUES($1,$2,$3,$4,$5,1,$6,$6,$7,'wb30_thread',$8)`,
        [
          t,
          other,
          op,
          p.local.issuerFingerprint,
          p.local.deviceId,
          p.actor.policyEpoch,
          id(),
          digest(JSON.stringify([t, other, op])),
        ],
      );
      await expect(pool.query('DELETE FROM wb30_operations WHERE actor_id=$1', [other])).rejects.toMatchObject({
        code: '23001',
      });
      for (const persistRejection of [false, true]) {
        let backend: PoolClient;
        const ports = await open(pool, p, id(), (db, fn) =>
          ip01Transaction(db, (client) => {
            backend = client;
            return fn(client);
          }),
        );
        const held = async () =>
          (
            await backend.query(
              "SELECT classid,objid FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory' AND granted ORDER BY 1,2",
            )
          ).rows;
        const command = cmd(p, 'rev-1');
        const result = await executeIdempotentCommand({
          ...ports,
          actor: p.actor,
          cmd: command,
          clock,
          action: 'wb30.thread.turn.create',
          payload: { conversationId: c },
          execute: async (tx) => {
            const prior = await held();
            let acquired: Awaited<ReturnType<typeof held>> = [];
            const result = await businessEffect(tx, async () => {
              const write = await ports.thread.append(
                { ...command, conversationId: c, expectedRevision: 'rev-1' },
                turn(p, bot, c, 2),
                tx,
              );
              expect(write.ok).toBe(true);
              acquired = await held();
              expect(acquired.length).toBeGreaterThan(prior.length);
              return wb30Err('REVISION_CONFLICT', 'Late business conflict');
            });
            expect(await held()).toEqual(acquired);
            if (result.ok) throw Error('Expected a discriminated rejection');
            return { ...result, persistRejection };
          },
        });
        expect(result).toMatchObject({ httpStatus: 409 });
        for (const table of ['operations', 'sync_mutations']) {
          const { rows } = await pool.query('SELECT * FROM wb30_' + table + ' WHERE operation_id=$1', [command.operationId]);
          expect(rows).toHaveLength(Number(persistRejection));
          if (persistRejection)
            expect(rows[0]).toMatchObject(table === 'operations' ? { state: 'rejected' } : { committed: false });
          expect((await pool.query('SELECT FROM wb30_' + table + ' WHERE actor_id=$1', [other])).rowCount).toBe(1);
        }
        expect(await ports.auditStore.listByTenant(t, { operationId: command.operationId })).toMatchObject([
          { outcome: 'rejected' },
        ]);
        expect((await pool.query('SELECT FROM wb30_messages')).rowCount).toBe(1);
        expect((await ports.thread.byId(c, p.space))?.versionSeq).toBe(1);
      }
      const ports = await open(pool, p, id());
      const unfinished = id();
      await expect(
        ports.transactionRunner.runInTransaction((tx) =>
          ports.operationStore.tryBegin(
            {
              ...p.actor,
              operationId: unfinished,
              space: p.space,
              action: 'wb30.thread.archive',
              payloadSha256: digest(unfinished),
              createdAt: clock.nowIso(),
              updatedAt: clock.nowIso(),
            },
            tx,
          ),
        ),
      ).rejects.toThrow();
      expect((await pool.query('SELECT FROM wb30_operations WHERE operation_id=$1', [unfinished])).rowCount).toBe(0);
    }));

  it('EVAL-15 rejects a receipt whose revision disagrees with the committed row', () =>
    isolated(async (pool) => {
      const p = identity(),
        bot = await seed(pool, p),
        first = await start(pool, p, bot);
      const ports = await open(pool, p, id());
      const command = cmd(p, 'rev-1');
      const c = first.conversationId;
      await expect(
        executeIdempotentCommand({
          ...ports,
          actor: p.actor,
          cmd: command,
          clock,
          action: 'wb30.thread.turn.create',
          payload: { conversationId: c },
          execute: async (tx) => {
            success(
              await ports.thread.append({ ...command, conversationId: c, expectedRevision: 'rev-1' }, turn(p, bot, c, 2), tx),
            );
            return { ok: true, resourceId: c, revision: 'rev-99', buildData: (receipt) => ({ receipt }) };
          },
        }),
      ).rejects.toBeInstanceOf(PgUnavailable);
      expect((await pool.query('SELECT version_seq FROM wb30_conversations')).rows).toEqual([{ version_seq: 1 }]);
      expect((await pool.query('SELECT FROM wb30_operations WHERE operation_id=$1', [command.operationId])).rowCount).toBe(0);
    }));

  it('EVAL-16 terminates only the writer at each side of COMMIT and checks durability from another process', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        bot = await seed(pool, p);
      for (const phase of ['before', 'after'] as const) {
        const { conversationId: c } = await start(pool, p, bot);
        const task = job(p, bot, phase, c);
        const [killed] = await barrier(schema, task);
        expect(killed!.result).toBe(phase);
        const read = await cold(schema, task);
        expect(read.conv?.versionSeq).toBe(phase === 'before' ? 1 : 2);
        expect(read.audit).toHaveLength(Number(phase === 'after'));
        const result = await (
          await open(pool, p, task.key)
        ).thread.archive({
          ...cmd(p, 'rev-1', task.operationId),
          expectedRevision: 'rev-1',
          conversationId: c,
        });
        expect(result).toMatchObject({ ok: true, replayed: phase === 'after', data: { revision: 'rev-2' } });
        const final = await cold(schema, task);
        expect(final.audit).toHaveLength(1);
        expect(final.events).toHaveLength(1);
      }
    }));

  it('EVAL-17 rejects foreign, expired and concurrent contexts, and closed pools', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        bot = await seed(pool, p);
      const { conversationId: c } = await start(pool, p, bot);
      const a = await open(pool, p, id()),
        b = await open(pool, p, id());
      let expired: Wb30TransactionContext | undefined;
      await a.transactionRunner.runInTransaction(async (tx) => {
        expired = tx;
        await expect(b.thread.byId(c, p.space, tx)).rejects.toThrow();
        expect(await a.transactionRunner.runInTransaction(async (nested) => nested)).toBe(tx);
      });
      await expect(a.thread.byId(c, p.space, expired)).rejects.toThrow();
      await expect(
        a.transactionRunner.runInTransaction(async () => {
          await a.transactionRunner.runInTransaction(async () => {
            throw Error('nested abort');
          });
        }),
      ).rejects.toThrow();
      const closed = poolFor(schema);
      const reader = await open(closed, p);
      await closed.end();
      await expect(reader.thread.byId(c, p.space)).rejects.toBeInstanceOf(PgUnavailable);
      await expect(
        (await open(pool, p)).thread.archive({ ...cmd(p, 'rev-1'), expectedRevision: 'rev-1', conversationId: c }),
      ).rejects.toThrow();
      const owner = await open(pool, p, id());
      const key = id();
      // Both writes start in the same callback. Even a caught error must poison the outer transaction.
      await expect(
        owner.transactionRunner.runInTransaction(async (tx) => {
          const audit = (await owner.auditStore.listByTenant(p.actor.tenantId))[0]!;
          const write = () => owner.auditStore.append({ ...audit, auditId: id(), operationId: key }, tx);
          const attempts = await Promise.allSettled([write(), write()]);
          expect(attempts.filter((result) => result.status === 'rejected')).toHaveLength(1);
        }),
      ).rejects.toBeInstanceOf(PgUnavailable);
      expect((await pool.query('SELECT FROM wb30_audit WHERE operation_id=$1', [key])).rowCount).toBe(0);
      expect(Object.keys(owner.transactionRunner)).toEqual(['runInTransaction']);
      expect(pool.waitingCount).toBe(0);
    }));

  it('EVAL-17 never treats an uninstalled schema as empty storage', () =>
    isolated(async (pool) => {
      // Use an authorized, int4-compatible identity so only the absent 0008 relation can fail this probe.
      const p = identity(undefined, 'owner', 1);
      await seedUser(pool, p);
      await expect(
        openMatterPg(
          pool,
          ip01Transaction,
          async (proof, scope) => authenticate(p, proof, scope),
          authorityFor(pool, p),
          clock,
          { scope: 'sync:read', proof: p.session },
        ),
      ).rejects.toMatchObject({ name: 'PgUnavailable', sqlState: '42P01' });
    }, 8));

  it('EVAL-25 gate collection, frozen boundaries, no suppressions or state-file fallback', () =>
    isolated(async (pool) => {
      expect((await pool.query("SELECT current_setting('server_version_num')::int v")).rows[0].v).toBeGreaterThanOrEqual(
        180000,
      );
      expect(readlinkSync('CLAUDE.md')).toBe('AGENTS.md');
      const dir = 'packages/plane1-cockpit-runtime/src/wb30/pg/';
      for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
        const source = readFileSync(dir + file, 'utf8');
        expect(source).not.toMatch(/@ts-ignore|eslint-disable|wb30-state\.json|InMemory/);
        expect(source.split('\n').length).toBeGreaterThan(25);
      }
      for (const file of ['schema', 'restart', 'archive-reference', 'atomicity']) {
        const source = readFileSync('tests/integration/wb30-pg18-' + file + '.test.ts', 'utf8');
        expect(source).toContain('describe.skipIf(isTimeTravelNoPg)');
        expect(source).toContain('[pure]');
      }
    }));
});
