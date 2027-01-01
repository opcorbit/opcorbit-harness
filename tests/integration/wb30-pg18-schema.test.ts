import { describe, expect, it } from 'vitest';
import * as cloud from '../../src/cloud-protocol';
import { epochFromSql, epochToSql } from '../../packages/plane1-cockpit-runtime/src/wb30/pg/transaction.ts';
import {
  apply,
  authenticate,
  digest,
  high,
  id,
  identity,
  isolated,
  issuer,
  isTimeTravelNoPg,
  migrations,
  open,
  seed,
} from './wb30-pg18-fixture';
import { barrier, cold, job } from './wb30-pg18-process';

const max = Number.MAX_SAFE_INTEGER;
it('[pure] preserves the int8 boundary without accepting rounded or noncanonical input', () => {
  for (const n of [0, 1, 2_147_483_647, high, max]) expect(epochFromSql(epochToSql(n, 0), 0)).toBe(n);
  for (const x of [null, undefined, NaN, -1, Infinity, 0.01, max + 1, '1', 1n]) expect(() => epochToSql(x, 0)).toThrow();
  for (const x of [0, null, undefined, '', '00', ' 1', '+1', '1e3', '1.0', '-1', '1\n', String(max + 1)])
    expect(() => epochFromSql(x, 0)).toThrow();
  expect(() => epochFromSql('0', 1)).toThrow();
  expect(() => epochToSql(0, 1)).toThrow();
});

const audit = `INSERT INTO wb30_audit(audit_id,tenant_id,actor_id,actor_role,deployment_id,boot_generation,
  policy_epoch,control_epoch,operation_id,action,space_kind,outcome)
  VALUES($1,$2,$3,'owner',$4,1,2147483647,$5,$6,'wb30.thread.archive','personal','committed')`;
const protectedRows = `SELECT t.oid,t.tgenabled,t.tgfoid,c.relacl FROM pg_trigger t
  JOIN pg_class c ON c.oid=t.tgrelid WHERE c.oid='wb30_audit'::regclass AND NOT t.tgisinternal ORDER BY t.oid`;
const names = ['wb30_conv_tc', 'wb30_conv_tcp', 'wb30_approval_tpr', 'wb30_att_ta'];
const drift = [
  'ALTER TABLE wb30_unread_updates DROP COLUMN title',
  'ALTER TABLE wb30_unread_updates ALTER COLUMN title TYPE varchar(200)',
  'ALTER TABLE wb30_unread_updates ALTER COLUMN title DROP NOT NULL',
  'ALTER TABLE wb30_sync_mutations ALTER COLUMN committed SET DEFAULT true',
  'ALTER TABLE wb30_thread_archive DROP CONSTRAINT wb30_thread_archive_tenant_id_conversation_id_fkey',
  'ALTER TABLE wb30_unread_updates ADD FOREIGN KEY (tenant_id) REFERENCES tenants(id)',
  'ALTER TABLE wb30_thread_archive DROP CONSTRAINT wb30_thread_archive_pkey',
  'ALTER TABLE wb30_unread_updates ADD UNIQUE(title)',
  'ALTER TABLE wb30_home_decisions DROP CONSTRAINT wb30_home_decisions_check1',
  'ALTER TABLE wb30_home_decisions ADD CHECK (title <> summary)',
  'ALTER TABLE wb30_bot_models DROP CONSTRAINT wb30_model_budget_safe',
  'DROP TABLE wb30_unread_updates',
  'DROP INDEX wb30_sync_version',
  ...['CREATE INDEX', 'CREATE UNIQUE INDEX'].map(
    (prefix, i) => `DROP INDEX wb30_sync_version;
    ${prefix} wb30_sync_version ON wb30_sync_mutations(tenant_id,issuer_fingerprint,entity_type,entity_id,entity_version)
    WHERE ${i ? 'NOT' : ''} committed`,
  ),
  'DROP INDEX wb30_archived_idx; CREATE INDEX wb30_archived_idx ON wb30_thread_archive(tenant_id,conversation_id)',
  'DROP INDEX wb30_ref_by_thread; CREATE INDEX wb30_ref_by_thread ON wb30_thread_references(conversation_id,tenant_id)',
  ...names.map((name) => 'ALTER INDEX ' + name + ' RENAME TO moved'),
];

describe.skipIf(isTimeTravelNoPg)('live PG18', () => {
  it('EVAL-01 checks the fixed manifest on install and replay, preserving the 0007 triggers and ACL', () =>
    isolated(async (pool, schema) => {
      const c = await pool.connect();
      try {
        const sql = migrations()[8]!;
        expect(digest(sql)).toBe('6a84175bdc59f32636076dd505df94a34502484a05a921d0f882bae408d900ce');
        await c.query(audit, [id(), id(), id(), id(), 0, id()]);
        const before = (await c.query(protectedRows)).rows;
        expect(before).toHaveLength(2);
        const tables = async () =>
          (
            await c.query(`SELECT relname,oid,relfilenode,relkind FROM pg_class
        WHERE relnamespace=current_schema()::regnamespace AND starts_with(relname,'wb30_') ORDER BY relname`)
          ).rows;
        const old = await tables();
        await apply(c, sql, schema);
        const all = await tables();
        const added = all.filter((row) => !old.some((r) => r.relname === row.relname));
        const targets = added.filter((x) => x.relkind === 'r').map((x) => x.oid);
        expect(targets).toHaveLength(19);
        expect(all.filter((x) => x.relkind === 'r')).toHaveLength(52);
        expect(added.filter((x) => x.relkind === 'i')).toHaveLength(33);
        expect(
          (await c.query('SELECT FROM pg_attribute WHERE attnum>0 AND attrelid=ANY($1::oid[])', [targets])).rowCount,
        ).toBe(143);
        expect(
          (
            await c.query(
              `SELECT FROM pg_constraint WHERE connamespace=current_schema()::regnamespace
        AND ((conrelid=ANY($1::oid[]) AND contype IN ('p','u','f','c')) OR conname=ANY($2))`,
              [
                targets,
                ['wb30_model_budget_safe', 'wb30_limit_safe', 'wb30_reserved_safe', 'wb30_settled_safe', 'wb30_cost_safe'],
              ],
            )
          ).rowCount,
        ).toBe(92);
        expect(
          (
            await c.query(`SELECT FROM pg_constraint WHERE connamespace=current_schema()::regnamespace
        AND conname LIKE '%epoch_safe' AND convalidated AND conenforced`)
          ).rowCount,
        ).toBe(6);
        expect(
          (
            await c.query(`SELECT FROM pg_constraint WHERE connamespace=current_schema()::regnamespace
        AND conname LIKE 'wb30_bot%policy_epoch_check'`)
          ).rowCount,
        ).toBe(4);
        expect(
          (
            await c.query(`SELECT column_default FROM information_schema.columns WHERE table_schema=current_schema()
        AND table_name='wb30_bot_roles' AND column_name='policy_epoch'`)
          ).rows[0].column_default,
        ).toBe('1');
        await apply(c, sql, schema);
        expect(await tables()).toEqual(all);
        expect((await c.query(protectedRows)).rows).toEqual(before);
        expect((await c.query('SELECT policy_epoch,control_epoch FROM wb30_audit')).rows).toEqual([
          { policy_epoch: '2147483647', control_epoch: '0' },
        ]);
        for (const change of drift) {
          await c.query('BEGIN');
          await c.query(change);
          await expect(apply(c, sql, schema), change).rejects.toMatchObject({ code: '42P07' });
        }
        await apply(c, sql, schema);
        for (const statement of ['UPDATE wb30_audit SET control_epoch=1', 'DELETE FROM wb30_audit', 'TRUNCATE wb30_audit'])
          await expect(c.query(statement)).rejects.toMatchObject({ code: '23514' });
      } finally {
        c.release();
      }
    }, 8));

  it('EVAL-01 rolls back a partial install, old bad epoch and fifth-table lock timeout on the same client', () =>
    isolated(async (pool, schema) => {
      const c = await pool.connect(),
        other = await pool.connect();
      const check = async (code: string) => {
        await expect(apply(c, migrations()[8]!, schema)).rejects.toMatchObject({ code });
        expect(
          (
            await other.query(`SELECT atttypid::regtype::text t,to_regclass('wb30_sync_mutations') s
        FROM pg_attribute WHERE attrelid='wb30_audit'::regclass AND attname='control_epoch'`)
          ).rows,
        ).toEqual([{ t: 'integer', s: null }]);
      };
      try {
        await c.query('BEGIN; CREATE TABLE wb30_thread_archive(id text)');
        await check('42P07');
        await c.query('BEGIN');
        await c.query(audit, [id(), id(), id(), id(), -1, id()]);
        await check('23514');
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO wb30_bot_models(bot_id,tenant_id,owner_actor_id,space_kind,model_revision,policy_epoch,
        default_model_id,connection_id,connection_status,currency,billing_owner,unavailable_policy_id,updated_by_actor_id,budget_cents)
        VALUES($1,$2,$3,'personal','modelrev-1',1,$1,$1,'available','USD',$3,'fail_closed',$3,9007199254740992)`,
          [id(), id(), id()],
        );
        await check('23514');
        await other.query('BEGIN; LOCK wb30_bot_models IN ACCESS SHARE MODE');
        await check('55P03');
        await other.query('ROLLBACK');
        await apply(c, migrations()[8]!, schema);
      } finally {
        await other.query('ROLLBACK');
        other.release();
        c.release();
      }
    }, 8));

  it('EVAL-04 cold reads eight high epochs via P8 and rejects invalid writes at both boundaries', () =>
    isolated(async (pool, schema) => {
      for (const epoch of [high, max]) {
        const p = identity(issuer(), 'owner', epoch);
        const bot = await seed(pool, p);
        const task = job(p, bot, 'start');
        const [writer] = await barrier(schema, task);
        const r = await cold(schema, task);
        expect(r.ready.pid).not.toBe(writer!.ready.pid);
        expect(r.ready.backend).not.toBe(writer!.ready.backend);
        const n = String(epoch);
        expect(r.epochs).toEqual([{ b: n, r: n, a: n, m: n }]);
        expect(r.audit).toMatchObject([{ policyEpoch: epoch, controlEpoch: epoch }]);
        expect(r.mutation).toMatchObject({ policy_epoch: n, control_epoch: n, entity_version: '1' });
        const {
          rows: [row],
        } = await pool.query('SELECT * FROM wb30_audit WHERE operation_id=$1', [task.operationId]);
        // A fresh insert exercises the epoch guards independently of the UPDATE trigger.
        for (const value of ['-1', '9007199254740992']) {
          for (const field of ['policy_epoch', 'control_epoch']) {
            await expect(
              pool.query(`INSERT INTO wb30_audit SELECT (jsonb_populate_record(NULL::wb30_audit,$1)).*`, [
                JSON.stringify({ ...row, audit_id: id(), [field]: value }),
              ]),
            ).rejects.toMatchObject({ code: '23514' });
            await expect(pool.query(`UPDATE wb30_sync_mutations SET ${field}=$1`, [value])).rejects.toMatchObject({
              code: '23514',
            });
          }
          for (const table of ['bots', 'bot_roles', 'bot_access', 'bot_models'])
            await expect(pool.query(`UPDATE wb30_${table} SET policy_epoch=$1`, [value])).rejects.toMatchObject({
              code: '23514',
            });
        }
      }
      for (const change of [
        'entity_version=0',
        "issuer_fingerprint=repeat('0',64)",
        'control_epoch=0',
        "outbox_operation_id=repeat('A',64)",
        "device_id=repeat('x',65)",
        "device_id='abc'",
      ])
        await expect(pool.query('UPDATE wb30_sync_mutations SET ' + change)).rejects.toMatchObject({ code: '23514' });
      for (const length of [3, 4, 64, 65]) {
        const p = identity(issuer(), 'owner', high, id(), 'd'.repeat(length));
        expect(cloud.validateDeviceTrustRegistration(p.registration).ok).toBe(length === 4 || length === 64);
      }
      const p = identity();
      await seed(pool, p);
      for (const length of [7, 8, 128, 129]) {
        const result = open(pool, p, 'k'.repeat(length));
        if (length === 7 || length === 129) await expect(result).rejects.toThrow();
        else expect(await result).toBeDefined();
      }
      for (const change of [
        { tenantId: id() },
        { controlEpoch: 0 },
        { issuerFingerprint: '0'.repeat(64) },
        { expiresAt: new Date(Date.now() - 100).toISOString() },
      ])
        expect(() => authenticate(p, { ...p.session, ...change }, 'sync:write')).toThrow();
      expect(cloud.validateCloudAuthSession({ ...p.session, policyEpoch: 0 }).ok).toBe(true);
      await expect(open(pool, identity(issuer(), 'readonly'), id())).rejects.toThrow();
      await expect(open(pool, { ...p, actor: { ...p.actor, actorId: id() } })).rejects.toThrow();
      await expect(open(pool, { ...p, deviceKey: identity().deviceKey })).rejects.toThrow();
      await expect(open(pool, { ...p, issuerPublicKey: identity().issuerPublicKey })).rejects.toThrow();
      await expect(open(pool, { ...p, expectedNonce: id() })).rejects.toThrow();
      const ports = await open(pool, p, id());
      p.heartbeatAt = Date.now() - 121_000;
      await expect(ports.thread.list(p.space)).rejects.toThrow();
      p.heartbeatAt = Date.now();
      p.local.controlEpoch++;
      await expect(ports.thread.list(p.space)).rejects.toThrow();
    }));

  it('EVAL-01 enforces all five money guards and the int4 cache limit', () =>
    isolated(async (pool) => {
      const p = identity();
      const bot = await seed(pool, p);
      const args = [id(), p.actor.tenantId, bot, p.actor.actorId];
      await pool.query(
        `INSERT INTO wb30_usage_ledger(request_id,tenant_id,bot_id,actor_id,run_id,space_kind,billing_owner,
      model_revision_snapshot,configured_model_id,actual_execution_channel,actual_model_version,connection_id,cost_status,last_receipt_id)
      VALUES($1,$2,$3,$4,$1,'personal',$4,'modelrev-1','model-a','byok','model-a',$3,'pending_verification',$1)`,
        args,
      );
      await pool.query(
        `INSERT INTO wb30_budget_reservations(request_id,tenant_id,bot_id,actor_id,reservation_id,run_id,billing_owner,
      space_kind,currency,reserved_cents,state,model_revision_snapshot,configured_model_id,actual_execution_channel,actual_model_version,connection_id)
      VALUES($1,$2,$3,$4,$1,$1,$4,'personal','USD',0,'reserved','modelrev-1','model-a','byok','model-a',$3)`,
        args,
      );
      for (const [table, col] of [
        ['usage_ledger', 'cost_cents'],
        ['bot_models', 'budget_cents'],
        ...['budget_limit_cents', 'reserved_cents', 'settled_cents'].map((c) => ['budget_reservations', c]),
      ])
        await expect(pool.query(`UPDATE wb30_${table} SET ${col}=9007199254740992`)).rejects.toMatchObject({ code: '23514' });
      await pool.query('INSERT INTO wb30_usage_cache_counts VALUES($2,$1,2147483647)', args.slice(0, 2));
      for (const [value, code] of [
        [-1, '23514'],
        [2147483648, '22003'],
      ])
        await expect(pool.query('UPDATE wb30_usage_cache_counts SET cached_input_tokens=$1', [value])).rejects.toMatchObject({
          code,
        });
    }));
});
