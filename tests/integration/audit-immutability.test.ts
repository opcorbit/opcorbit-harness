import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppPool } from '@db/pools';
import { resolveTestDatabaseUrl } from '../unit/w1-s1/pg-test-env';

const ROOT = path.resolve(__dirname, '../..');
const MIG_0007 = path.join(ROOT, 'db/migrations/0007_audit_append_only_triggers.sql');
const BOOTSTRAP = path.join(ROOT, 'scripts/local/pg-bootstrap.sh');
const SPECS = [
  ['audit_events', 'id', 'ae', 'event_type', 'd12.seed', 'tampered'],
  ['wb30_audit', 'audit_id', 'wa', 'action', 'bot.create', 'tampered'],
  ['wb30_bot_access_audit', 'audit_id', 'ba', 'summary', 'seed', 'tampered'],
  ['wb30_bot_preference_audit', 'audit_id', 'pa', 'action', 'created', 'confirmed'],
] as const;
const AUDIT_TABLES = SPECS.map(([t]) => t);
const IDS = { tenantId: 'ten_d12', actorId: 'usr_d12', botId: 'bot_d12', prefId: 'prf_d12', tag: 's1' } as const;
const AE_INS = `INSERT INTO audit_events (id, tenant_id, actor_id, event_type, resource_type, resource_id, execution_mode, policy_epoch, control_epoch, payload) VALUES ($1,$2,$3,'d12.seed','release','rel_1','byok',1,1,'{"k":"v"}'::jsonb)`;
type Queryable = Pick<Pool | PoolClient, 'query'>;

async function expectPgError(q: Queryable, sql: string, params: unknown[], code: string, sp = false) {
  if (sp) await q.query('SAVEPOINT sp_d12');
  let err: { code?: string } | undefined;
  try { await q.query(sql, params); } catch (e) { err = e as { code?: string }; } finally {
    if (sp) { await q.query('ROLLBACK TO SAVEPOINT sp_d12'); await q.query('RELEASE SAVEPOINT sp_d12'); }
  }
  expect(err?.code).toBe(code);
}

async function withRollbackTx(pool: Pool, fn: (c: PoolClient) => Promise<void>) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); await fn(c); await c.query('ROLLBACK'); }
  catch (err) { await c.query('ROLLBACK').catch(() => {}); throw err; }
  finally { c.release(); }
}

async function seedParents(q: Queryable) {
  await q.query(`INSERT INTO tenants (id, display_name, default_execution_mode) VALUES ($1,'D12 Tenant','byok')`, [IDS.tenantId]);
  await q.query(`INSERT INTO users (id, tenant_id, display_name, role) VALUES ($1,$2,'D12 Auditor','auditor_readonly')`, [IDS.actorId, IDS.tenantId]);
  await q.query(`INSERT INTO wb30_bot_preferences (tenant_id, preference_id, bot_id, owner_actor_id, state, scope_kind, source_space_kind, source_bot_id, source_conversation_id, source_message_id, source_revision, source_version, excerpt, revision, knowledge_revision, created_by_actor_id) VALUES ($1,$2,$3,$4,'pending','personal','personal',$3,'c1','m1','r1','v1','seed','pr1','kr1',$4)`, [IDS.tenantId, IDS.prefId, IDS.botId, IDS.actorId]);
}

async function insertAuditRows(q: Queryable, sfx: string) {
  await q.query(AE_INS, [`ae_${sfx}`, IDS.tenantId, IDS.actorId]);
  await q.query(`INSERT INTO wb30_audit (audit_id, tenant_id, actor_id, actor_role, deployment_id, boot_generation, policy_epoch, control_epoch, operation_id, action, space_kind, outcome, metadata_json) VALUES ($1,$2,$3,'owner','dep_1',1,1,1,$4,'bot.create','personal','committed','{"k":"v"}'::jsonb)`, [`wa_${sfx}`, IDS.tenantId, IDS.actorId, `op_wa_${sfx}`]);
  await q.query(`INSERT INTO wb30_bot_access_audit (audit_id, tenant_id, bot_id, actor_id, actor_role, operation_id, event_kind, space_kind, outcome, http_status, permission_revision, summary) VALUES ($1,$2,$3,$4,'owner',$5,'access_patch','personal','committed',200,'pr_1','seed')`, [`ba_${sfx}`, IDS.tenantId, IDS.botId, IDS.actorId, `op_ba_${sfx}`]);
  await q.query(`INSERT INTO wb30_bot_preference_audit (audit_id, tenant_id, bot_id, preference_id, action, to_state, scope_kind, source_space_kind, source_bot_id, source_conversation_id, source_message_id, source_revision, source_version, preference_revision, knowledge_revision, actor_id, operation_id) VALUES ($1,$2,$3,$4,'created','pending','personal','personal',$3,'c1','m1','r1','v1','pr1','kr1',$5,$6)`, [`pa_${sfx}`, IDS.tenantId, IDS.botId, IDS.prefId, IDS.actorId, `op_pa_${sfx}`]);
}

async function assertConflictNoop(q: Queryable) {
  const res = await q.query(`${AE_INS} ON CONFLICT (id) DO NOTHING`, [`ae_${IDS.tag}`, IDS.tenantId, IDS.actorId]);
  expect(res.rowCount).toBe(0);
}

async function assertRowsIntact(q: Queryable, count = 1) {
  for (const [tbl, pk, pfx, col, val] of SPECS) {
    expect(Number((await q.query<{ c: string }>(`SELECT count(*) AS c FROM ${tbl}`)).rows[0]?.c)).toBe(count);
    expect((await q.query<Record<string, string>>(`SELECT ${col} FROM ${tbl} WHERE ${pk} = $1`, [`${pfx}_${IDS.tag}`])).rows[0]?.[col]).toBe(val);
  }
}

async function assertLeastPriv(q: Queryable, schema: string, roleExpr: string) {
  for (const tbl of AUDIT_TABLES) {
    const { rows } = await q.query(
      `SELECT has_table_privilege(${roleExpr},$1,'SELECT') AS sel, has_table_privilege(${roleExpr},$1,'INSERT') AS ins, has_table_privilege(${roleExpr},$1,'UPDATE') AS upd, has_table_privilege(${roleExpr},$1,'DELETE') AS del, has_table_privilege(${roleExpr},$1,'TRUNCATE') AS trn`,
      [`${schema}.${tbl}`],
    );
    expect(rows[0]).toEqual({ sel: true, ins: true, upd: false, del: false, trn: false });
  }
}

async function assertMutationsBlocked(q: Queryable, code: string, sp: boolean, cascade: boolean) {
  for (const [tbl, pk, pfx, col, , mut] of SPECS) {
    await expectPgError(q, `UPDATE ${tbl} SET ${col} = $1 WHERE ${pk} = $2`, [mut, `${pfx}_${IDS.tag}`], code, sp);
    await expectPgError(q, `DELETE FROM ${tbl} WHERE ${pk} = $1`, [`${pfx}_${IDS.tag}`], code, sp);
    await expectPgError(q, `TRUNCATE TABLE ${tbl}`, [], code, sp);
  }
  await expectPgError(q, `${AE_INS} ON CONFLICT (id) DO UPDATE SET event_type = 'x'`, [`ae_${IDS.tag}`, IDS.tenantId, IDS.actorId], code, sp);
  if (cascade) await expectPgError(q, `TRUNCATE TABLE tenants CASCADE`, [], code, sp);
}

describe('D12 Static Contract — 0007 Migration & pg-bootstrap.sh', () => {
  it('validates 0007 trigger DDL, current_schema scoping, pg_roles guards, and no outer BEGIN/COMMIT', () => {
    const sql = fs.readFileSync(MIG_0007, 'utf8');
    const stripped = sql.replace(/--[^\n]*/g, '');
    for (const tok of [
      ...AUDIT_TABLES.map((t) => `'${t}'`),
      'CREATE OR REPLACE FUNCTION opcorbit_enforce_audit_append_only()', "ERRCODE = '23514'",
      'current_schema()', "to_regclass(format('%I.%I', v_schema, v_tbl))",
      'DROP TRIGGER IF EXISTS', 'BEFORE UPDATE OR DELETE', 'BEFORE TRUNCATE',
      'EXECUTE FUNCTION %I.opcorbit_enforce_audit_append_only()', "rolname = 'opcorbit_app'", "rolname = 'opcorbit_ctrl'",
    ]) expect(sql).toContain(tok);
    expect(sql).not.toMatch(/\bpublic\./i);
    expect(stripped).not.toMatch(/\bCOMMIT\s*;/i);
    expect(stripped.slice(0, stripped.search(/CREATE\s+OR\s+REPLACE\s+FUNCTION/i))).not.toMatch(/\bBEGIN\s*;/i);
  });

  it('validates pg-bootstrap.sh syntax, escaped DO \\$\\$ heredoc, and least-privilege audit ACLs', () => {
    execFileSync('bash', ['-n', BOOTSTRAP], { stdio: 'pipe' });
    const sh = fs.readFileSync(BOOTSTRAP, 'utf8');
    expect(sh).toContain('DO \\$\\$');
    const heredocs = [...sh.matchAll(/<<SQL\n([\s\S]*?)\nSQL/g)].map((m) => m[1] ?? '');
    expect(heredocs.length).toBeGreaterThan(0);
    for (const block of heredocs) expect(block).not.toMatch(/\bDO\s+\$\$/);
    for (const tok of ["to_regclass(format('public.%I', v_tbl)) IS NOT NULL", 'REVOKE UPDATE, DELETE, TRUNCATE', 'GRANT SELECT, INSERT', ...AUDIT_TABLES]) expect(sh).toContain(tok);
  });
});

const REQUIRE_PG_K1 = process.env.K1_REQUIRE_PG === '1' && process.env.OPCORBIT_TIME_TRAVEL_NO_PG !== '1';
const TEST_DB_URL = resolveTestDatabaseUrl();
const HAS_PG_TEST = Boolean(TEST_DB_URL);
if (REQUIRE_PG_K1 && !HAS_PG_TEST) {
  throw new Error('K1_REQUIRE_PG=1 is set but DATABASE_URL_TEST is missing; refusing silent skip!');
}

describe.skipIf(!HAS_PG_TEST)('D12 Live PG18 — Dual-Layer Audit Immutability & ACLs', () => {
  const schemaName = `audit_immut_${randomBytes(5).toString('hex')}`;
  const openPools = new Set<Pool>();
  const openPool = () => { const p = createAppPool({ DATABASE_URL: TEST_DB_URL! }, { options: `-c search_path=${schemaName}` }); openPools.add(p); return p; };
  const closePool = async (p: Pool) => { openPools.delete(p); await p.end(); };
  let writerPool: Pool;

  beforeAll(async () => {
    const setup = createAppPool({ DATABASE_URL: TEST_DB_URL! });
    try { await setup.query(`CREATE SCHEMA "${schemaName}"`); } finally { await setup.end(); }
    writerPool = openPool();
    const migDir = path.join(ROOT, 'db/migrations');
    for (const f of fs.readdirSync(migDir).filter((n) => n.endsWith('.sql')).sort()) {
      await writerPool.query(fs.readFileSync(path.join(migDir, f), 'utf8'));
    }
    await writerPool.query(fs.readFileSync(MIG_0007, 'utf8'));
  });

  afterAll(async () => {
    await Promise.allSettled([...openPools].map((p) => closePool(p)));
    const drop = createAppPool({ DATABASE_URL: TEST_DB_URL! });
    try { await drop.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`); } finally { await drop.end(); }
  });

  it('enforces idempotent triggers, persistence across reconnect, and both 42501 ACL + 23514 trigger layers', async () => {
    const trgs = await writerPool.query<{ tbl: string; trg: string }>(
      `SELECT c.relname AS tbl, t.tgname AS trg FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = ANY($2) AND NOT t.tgisinternal AND t.tgenabled::text = 'O'`,
      [schemaName, AUDIT_TABLES],
    );
    for (const tbl of AUDIT_TABLES) {
      expect(trgs.rows.filter((r) => r.tbl === tbl).map((r) => r.trg).sort()).toEqual([`trg_${tbl}_append_only`, `trg_${tbl}_append_only_truncate`]);
    }
    await seedParents(writerPool);
    await insertAuditRows(writerPool, IDS.tag);
    await assertRowsIntact(writerPool);
    await assertConflictNoop(writerPool);

    const isSuper = (await writerPool.query<{ s: string }>(`SELECT current_setting('is_superuser') AS s`)).rows[0]?.s === 'on';
    const directCode = isSuper ? '23514' : '42501';
    if (!isSuper) await assertLeastPriv(writerPool, schemaName, 'CURRENT_USER');
    await assertMutationsBlocked(writerPool, directCode, false, isSuper);
    await assertRowsIntact(writerPool);
    await closePool(writerPool);

    const freshPool = openPool();
    await assertRowsIntact(freshPool);
    await assertMutationsBlocked(freshPool, directCode, false, isSuper);

    if (!isSuper) {
      await withRollbackTx(freshPool, async (c) => {
        await c.query(`GRANT UPDATE, DELETE, TRUNCATE ON TABLE ${AUDIT_TABLES.join(', ')} TO CURRENT_USER`);
        await assertMutationsBlocked(c, '23514', true, true);
      });
      expect((await freshPool.query<{ u: boolean }>(`SELECT has_table_privilege(CURRENT_USER,$1,'UPDATE') AS u`, [`${schemaName}.audit_events`])).rows[0]?.u).toBe(false);
    } else {
      const pre = (await freshPool.query<{ cnt: number; sup: boolean | null }>(`SELECT count(*)::int AS cnt, bool_or(rolsuper) AS sup FROM pg_roles WHERE rolname = 'opcorbit_app'`)).rows[0]!;
      await withRollbackTx(freshPool, async (c) => {
        if (pre.cnt === 0) await c.query(`CREATE ROLE opcorbit_app NOLOGIN NOSUPERUSER`);
        else expect(pre.sup).toBe(false);
        await c.query(`GRANT USAGE ON SCHEMA "${schemaName}" TO opcorbit_app`);
        await c.query(`GRANT SELECT ON TABLE tenants, users, wb30_bot_preferences TO opcorbit_app`);
        await c.query(fs.readFileSync(MIG_0007, 'utf8'));
        await assertLeastPriv(c, schemaName, "'opcorbit_app'");
        await c.query(`SET LOCAL ROLE opcorbit_app`);
        await insertAuditRows(c, 's2');
        await assertRowsIntact(c, 2);
        await assertConflictNoop(c);
        await assertMutationsBlocked(c, '42501', true, false);
      });
      expect((await freshPool.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM pg_roles WHERE rolname = 'opcorbit_app'`)).rows[0]?.cnt).toBe(pre.cnt);
    }
    await assertRowsIntact(freshPool, 1);
  });
});
