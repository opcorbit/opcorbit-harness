import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { canonicalUrl, type RefInput } from '../../packages/plane1-cockpit-runtime/src/wb30/pg/reference.ts';
import {
  append,
  cmd,
  digest,
  id,
  identity,
  isolated,
  issuer,
  isTimeTravelNoPg,
  open,
  seed,
  start,
  success,
  type Identity,
} from './wb30-pg18-fixture';
import { barrier, cold, job } from './wb30-pg18-process';

const invalid = [
  ' ',
  '\u200b',
  'relative',
  'file:///a',
  'https://a:b@example.test',
  'https://example.test/a\\../b',
  'https://example.test/\t',
  'https://example.test/a\nb',
  'https://example.test/\x7f',
  'https://example.test/%0z',
  'https://example.test/%',
  'https://example.test/?Token=secret',
  'https://example.test/?%54oken=x',
  'https://example.test/?x=1&SiGnAtUrE=x&x=2',
  'https://example.test/?Api_Key=x',
  'https://example.test/?x=1&x=2&%41UTH=x',
  'https://example.test/' + '界'.repeat(720),
  ' https://example.test/',
  'https://@example.test/',
  'https:////example.test',
];
const url = { kind: 'url', value: 'HTTPS://EXAMPLE.TEST:443/a/../B?x=1&x=2#top' } as const;
const contract = { kind: 'contract', value: ' ａｂ-001 ' } as const;
const order = { kind: 'order', value: 'AB-001' } as const;

it('[pure] rejects lossy URL parsing and decoded sensitive query keys, retaining order and case', () => {
  for (const raw of invalid) expect(canonicalUrl(raw)).toBeNull();
  expect(canonicalUrl(url.value)).toBe('https://example.test/B?x=1&x=2');
  expect(canonicalUrl('http://Example.test:80/b')).toBe('http://example.test/b');
  expect(canonicalUrl('https://example.test/B/?Z=2&Z=1')).toBe('https://example.test/B/?Z=2&Z=1');
});

async function approvals(pool: Pool, p: Identity) {
  const {
    projectId,
    actor: { tenantId, policyEpoch },
  } = p;
  const opp = id(),
    release = id(),
    draft = id(),
    approver = id(),
    reviewer = id(),
    releaseReceipt = id(),
    draftReceipt = id();
  for (const [actor, role] of [
    [approver, 'opportunity_approver'],
    [reviewer, 'deliverable_reviewer'],
  ])
    await pool.query(
      `INSERT INTO users(id,tenant_id,display_name,role,allowed_project_ids)
      VALUES($1,$2,$1,$3,$4)`,
      [actor, tenantId, role, JSON.stringify([projectId])],
    );
  await pool.query(
    `INSERT INTO opportunities(id,tenant_id,project_id,code_name,title,policy_epoch)
    VALUES($1,$2,$3,$1,'Fulfilment',$4)`,
    [opp, tenantId, projectId, policyEpoch],
  );
  const releaseHash = digest('Review|[]|Orders'),
    text = 'Order approval ' + id(),
    draftHash = digest(text);
  await pool.query(
    `INSERT INTO releases(id,tenant_id,project_id,opportunity_id,service_name,required_inputs,
    deliverable_scope,three_field_value_digest,approver_user_id,reviewer_user_id,purpose,evidence_version,policy_epoch,
    control_epoch,expires_at,server_receipt_id) VALUES($1,$2,$3,$4,'Review','[]','Orders',$5,$6,$7,'Review',1,$8,$8,$9,$10)`,
    [
      release,
      tenantId,
      projectId,
      opp,
      releaseHash,
      approver,
      reviewer,
      policyEpoch,
      new Date(Date.now() + 3600_000),
      releaseReceipt,
    ],
  );
  await pool.query(
    `INSERT INTO deliverable_drafts(id,tenant_id,project_id,opportunity_id,release_id,title,rendered_sha256,
    evidence_version,policy_epoch,markdown,reviewer_user_id,approval_receipt_id,status,approved_at,approved_control_epoch)
    VALUES($1,$2,$3,$4,$5,'Order',$6,1,$7,$8,$9,$10,'approved_internal_only',now(),$7)`,
    [draft, tenantId, projectId, opp, release, draftHash, policyEpoch, text, reviewer, draftReceipt],
  );
  for (const [receipt, kind, resource, hash] of [
    [releaseReceipt, 'release', release, releaseHash],
    [draftReceipt, 'deliverable_draft', draft, draftHash],
  ])
    await pool.query(
      `INSERT INTO approval_receipts(receipt_id,tenant_id,project_id,opportunity_id,resource_type,resource_id,
      release_id,version,expected_rendered_sha256,approver_actor_id,reviewer_actor_id,sod_mode,policy_epoch,control_epoch,operation_id,idempotency_key)
      VALUES($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$10,'two_person',$11,$11,$12,$13)`,
      [receipt, tenantId, projectId, opp, kind, resource, release, hash, approver, reviewer, policyEpoch, id(), id()],
    );
  return { release, draft, releaseReceipt, draftReceipt };
}

function change(p: Identity, conversationId: string, expectedRevision: string, operationId = id()) {
  return { ...cmd(p, expectedRevision, operationId), conversationId, expectedRevision };
}

async function bind(
  pool: Pool,
  p: Identity,
  c: string,
  revision: string,
  reference: RefInput,
  receiptIds: string[] = [],
  key = id(),
  op = id(),
) {
  return (await open(pool, p, key)).thread.bind({ ...change(p, c, revision, op), reference, receiptIds });
}

describe.skipIf(isTimeTravelNoPg)('live PG18', () => {
  it('EVAL-09 archive and restore survive restart and preserve existing history', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        bot = await seed(pool, p),
        { conversationId: c, message } = await start(pool, p, bot);
      const task = job(p, bot, 'archive', c);
      const [writer] = await barrier(schema, task);
      const reader = (await open(pool, p)).thread;
      const all = success(await reader.list(p.space, true));
      expect(all).toMatchObject([{ conversationId: c, revision: 'rev-2', archivedAt: expect.any(String) }]);
      expect(success(await reader.list(p.space))).toEqual([]);
      expect((await pool.query('SELECT archived_at FROM wb30_thread_archive')).rows[0].archived_at.toISOString()).toEqual(
        all[0]!.archivedAt,
      );
      const replay = await (await open(pool, p, task.key)).thread.archive(change(p, c, 'rev-1', task.operationId));
      expect(replay.ok && replay.replayed).toBe(true);
      expect(writer!.result).toMatchObject({ data: success(replay) });
      expect(await (await open(pool, p, id())).thread.archive(change(p, c, 'rev-2'))).toMatchObject({ httpStatus: 409 });
      expect(await append(pool, p, bot, c, 'rev-2')).toMatchObject({ httpStatus: 409 });
      const [restore] = await barrier(schema, job(p, bot, 'restore', c));
      expect(restore!.result).toMatchObject({ ok: true, data: { revision: 'rev-3', archivedAt: null } });
      expect((await cold(schema, task)).conv).toMatchObject({ versionSeq: 3, messages: [message] });
      expect(success(await reader.list(p.space))).toHaveLength(1);
    }));

  it('EVAL-10 archive races append and bind on the same read version without orphan writes', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        bot = await seed(pool, p);
      for (const action of ['append', 'bind'] as const) {
        const { conversationId: c } = await start(pool, p, bot);
        const jobs = [job(p, bot, 'archive', c), { ...job(p, bot, action, c), reference: contract }];
        const results = await barrier(schema, ...jobs);
        expect(results.map((x) => x.result)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ httpStatus: 409 }),
            expect.objectContaining({
              ok: true,
              data: expect.objectContaining({ receipt: expect.objectContaining({ revision: 'rev-2' }) }),
            }),
          ]),
        );
        const winner = results.findIndex((r) => typeof r.result === 'object' && 'ok' in r.result && r.result.ok);
        const { rows } = await pool.query(
          `SELECT outcome,operation_id,revision FROM wb30_audit WHERE operation_id=ANY($1) ORDER BY outcome`,
          [jobs.map((j) => j.operationId)],
        );
        expect(rows).toMatchObject([
          { outcome: 'committed', operation_id: jobs[winner]!.operationId, revision: 'rev-2' },
          { outcome: 'rejected' },
        ]);
        expect((await pool.query('SELECT FROM wb30_thread_references WHERE conversation_id=$1', [c])).rowCount).toBe(
          Number(action === 'bind' && winner === 1),
        );
        expect((await pool.query('SELECT FROM wb30_messages WHERE conversation_id=$1', [c])).rowCount).toBe(
          1 + Number(action === 'append' && winner === 1),
        );
      }
    }));

  it('EVAL-11 exact digest lookup, edge de-duplication, multiple matters, archived hits and replay', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        bot = await seed(pool, p),
        a = await approvals(pool, p);
      const { conversationId: c } = await start(pool, p, bot),
        second = (await start(pool, p, bot)).conversationId;
      const read = (await open(pool, p)).thread;
      const key = id(),
        op = id();
      const result = success(await bind(pool, p, c, 'rev-1', contract, [a.releaseReceipt], key, op));
      const ascii = { ...contract, value: 'AB-001' };
      expect(await bind(pool, p, c, 'rev-1', ascii, [a.releaseReceipt, a.releaseReceipt], key, op)).toMatchObject({
        replayed: true,
        data: result,
      });
      expect(await bind(pool, p, c, 'rev-2', ascii, [a.releaseReceipt])).toMatchObject({ httpStatus: 409 });
      expect(success(await read.lookup(order))).toEqual([]);
      expect(success(await read.lookup({ ...ascii, value: 'AB-1' }))).toEqual([]);
      const both = success(await bind(pool, p, c, 'rev-2', ascii, [a.releaseReceipt, a.draftReceipt]));
      expect(both.approvals.map((x) => x.receiptId)).toEqual([a.draftReceipt, a.releaseReceipt].sort());
      success(await bind(pool, p, c, 'rev-3', url));
      success(await bind(pool, p, c, 'rev-4', order));
      success(await bind(pool, p, second, 'rev-1', ascii, [a.releaseReceipt]));
      success(await (await open(pool, p, id())).thread.archive(change(p, c, 'rev-5')));
      const after = await cold(schema, { ...job(p, bot, 'read', c), reference: ascii });
      expect(after.hits).toMatchObject({ ok: true, data: [c, second].sort().map((conversationId) => ({ conversationId })) });
      const canonical = { ...url, value: 'https://example.test/B?x=1&x=2' };
      expect(success(await read.lookup(canonical))).toMatchObject([
        { conversationId: c, archivedAt: expect.any(String), approvals: both.approvals },
      ]);
      for (const value of [
        'https://example.test/b?x=1&x=2',
        'https://example.test/B?x=2&x=1',
        'https://example.test/B/?x=1&x=2',
      ])
        expect(success(await read.lookup({ ...url, value }))).toEqual([]);
      const hash = digest(JSON.stringify(['wb30-ref-v1', p.actor.tenantId, 'contract', 'AB-001']));
      expect((await pool.query('SELECT FROM wb30_thread_references WHERE canonical_sha256=$1', [hash])).rowCount).toBe(2);
      for (const table of ['thread_references', 'audit', 'outbox', 'operations']) {
        const data = JSON.stringify((await pool.query('SELECT * FROM wb30_' + table)).rows);
        expect(data).not.toContain(url.value);
        expect(data).not.toContain(ascii.value);
      }
    }));

  it('EVAL-12 rejects malformed and sensitive references before both write and lookup', () =>
    isolated(async (pool) => {
      const p = identity(),
        bot = await seed(pool, p),
        { conversationId: c } = await start(pool, p, bot);
      const read = (await open(pool, p)).thread;
      const bad = [
        ...invalid.map((value) => ({ ...url, value })),
        ...['', ' \t', '\u200b', 'a'.repeat(129), '_bad', 'abc\n'].map((value) => ({ ...order, value })),
        { kind: String('other'), value: id() } as RefInput,
      ];
      for (const ref of bad) {
        for (const r of [await bind(pool, p, c, 'rev-1', ref), await read.lookup(ref)]) {
          expect(r.httpStatus).toBe(400);
          if (ref.value.length > 4) expect(JSON.stringify(r)).not.toContain(ref.value);
        }
      }
      expect((await pool.query('SELECT FROM wb30_thread_references')).rowCount).toBe(0);
      expect((await pool.query('SELECT version_seq FROM wb30_conversations')).rows).toEqual([{ version_seq: 1 }]);
      expect(JSON.stringify((await pool.query('SELECT * FROM wb30_audit')).rows)).not.toContain('example.test');
      success(await bind(pool, p, c, 'rev-1', { ...url, value: 'https://example.test/b' }));
    }));

  it('EVAL-13 both 0003 resource types recheck the underlying project even when both composite FKs pass', () =>
    isolated(async (pool) => {
      const root = issuer(),
        p = identity(root),
        bot = await seed(pool, p),
        a = await approvals(pool, p);
      const read = (await open(pool, p)).thread;
      const viewer = identity(root, 'readonly');
      await seed(pool, viewer);
      for (const [table, resource, receipt] of [
        ['releases', a.release, a.releaseReceipt],
        ['deliverable_drafts', a.draft, a.draftReceipt],
      ] as const) {
        const { conversationId: c, operationId } = await start(pool, p, bot);
        const ref = { ...order, value: id() };
        success(await bind(pool, p, c, 'rev-1', ref));
        expect(success(await read.lookup(ref))).toMatchObject([{ approvals: [] }]);
        const update = (project: string) => pool.query(`UPDATE ${table} SET project_id=$1 WHERE id=$2`, [project, resource]);
        const dirty = (project: string) =>
          pool.query(`INSERT INTO wb30_thread_approvals VALUES($1,$2,$3,$4,$5,$6,now())`, [
            p.actor.tenantId,
            c,
            project,
            receipt,
            p.actor.actorId,
            operationId,
          ]);
        await expect(dirty(id())).rejects.toMatchObject({ code: '23503' });
        await update(id());
        expect(await bind(pool, p, c, 'rev-2', contract, [a.releaseReceipt, a.draftReceipt])).toMatchObject({
          httpStatus: 404,
        });
        expect((await read.byId(c, p.space))!.revision).toBe('rev-2');
        expect((await pool.query('SELECT FROM wb30_thread_approvals WHERE conversation_id=$1', [c])).rowCount).toBe(0);
        await dirty(p.projectId);
        expect(await read.lookup(ref)).toMatchObject({ httpStatus: 404 });
        await update(p.projectId);
        expect(success(await read.lookup(ref))).toMatchObject([{ approvals: [{ receiptId: receipt }] }]);
        expect(success(await (await open(pool, viewer)).thread.lookup(ref))).toMatchObject([{ approvals: [] }]);
        const key = id(),
          op = id();
        success(await bind(pool, p, c, 'rev-2', contract, [receipt], key, op));
        await update(id());
        expect(await read.lookup(contract)).toMatchObject({ httpStatus: 404 });
        expect(await bind(pool, p, c, 'rev-2', contract, [receipt], key, op)).toMatchObject({ httpStatus: 404 });
        await update(p.projectId);
        expect(await bind(pool, p, c, 'rev-3', url, [id()])).toMatchObject({ httpStatus: 404 });
        const {
          rows: [real],
        } = await pool.query('SELECT expected_rendered_sha256,reviewer_actor_id FROM approval_receipts WHERE receipt_id=$1', [
          receipt,
        ]);
        await pool.query('UPDATE approval_receipts SET expected_rendered_sha256=$2 WHERE receipt_id=$1', [
          receipt,
          digest(id()),
        ]);
        expect(await read.lookup(ref)).toMatchObject({ httpStatus: 404 });
        await pool.query(
          'UPDATE approval_receipts SET expected_rendered_sha256=$2,reviewer_actor_id=approver_actor_id WHERE receipt_id=$1',
          [receipt, real.expected_rendered_sha256],
        );
        expect(await read.lookup(ref)).toMatchObject({ httpStatus: 404 });
        await pool.query('UPDATE approval_receipts SET reviewer_actor_id=$2 WHERE receipt_id=$1', [
          receipt,
          real.reviewer_actor_id,
        ]);
        expect(success(await read.lookup(ref))).toHaveLength(1);
      }
      await expect(pool.query("UPDATE approval_receipts SET resource_type='decision'")).rejects.toMatchObject({
        code: '23514',
      });
      const personal = { ...p, space: { kind: 'personal' } as const };
      const c = (await start(pool, personal, await seed(pool, personal))).conversationId;
      expect(await bind(pool, personal, c, 'rev-1', order, [a.releaseReceipt])).toMatchObject({ httpStatus: 404 });
      success(await bind(pool, personal, c, 'rev-1', order));
    }));

  it('EVAL-13 rejects a real Home receipt as a formal approval regardless of selected option', () =>
    isolated(async (pool) => {
      const p = identity(),
        bot = await seed(pool, p),
        first = await start(pool, p, bot);
      for (const option of ['approve', 'reject', 'defer']) {
        const decisionId = id();
        await pool.query(
          `INSERT INTO wb30_home_decisions(tenant_id,decision_id,bot_id,space_key,owner_actor_id,
        decision_version,revision,policy_epoch,title,summary,server_state,unread_by_actor_ids,updated_at)
        VALUES($1,$2,$3,$4,$5,1,'dec-rev-1',$6,'Review','Order','pending',ARRAY[$5],now())`,
          [p.actor.tenantId, decisionId, bot, 'project:' + p.projectId, p.actor.actorId, p.actor.policyEpoch],
        );
        const accepted = success(
          await (
            await open(pool, p, id())
          ).homeService.recordDecisionSubmission(p.actor, {
            ...cmd(p, 'dec-rev-1'),
            decisionId,
            expectedDecisionVersion: 1,
            selectedOptionIds: [option],
          }),
        );
        expect(await bind(pool, p, first.conversationId, 'rev-1', contract, [accepted.receipt.receiptId])).toMatchObject({
          httpStatus: 404,
        });
      }
      expect((await pool.query('SELECT FROM wb30_thread_approvals')).rowCount).toBe(0);
      expect((await pool.query('SELECT FROM wb30_thread_references')).rowCount).toBe(0);
    }));

  it('EVAL-14 equal keys never cross tenants, memberships or physical approval FKs', () =>
    isolated(async (pool) => {
      const root = issuer(),
        left = identity(root),
        right = identity(),
        hidden = identity(root, 'member');
      const parties = [left, right];
      const threads = [];
      for (const p of parties) {
        const first = await start(pool, p, await seed(pool, p));
        const a = await approvals(pool, p);
        threads.push({ ...first, ...a });
        for (const [i, ref] of [contract, order, url].entries())
          success(await bind(pool, p, first.conversationId, 'rev-' + (i + 1), ref, [a.releaseReceipt]));
      }
      const only = { ...contract, value: id() };
      success(await bind(pool, right, threads[1]!.conversationId, 'rev-4', only));
      for (const [i, p] of parties.entries()) {
        const reader = (await open(pool, p)).thread;
        for (const ref of [contract, order, url])
          expect(success(await reader.lookup(ref))).toMatchObject([
            { conversationId: threads[i]!.conversationId, approvals: [{ receiptId: threads[i]!.releaseReceipt }] },
          ]);
      }
      const read = await open(pool, left);
      expect(success(await read.thread.lookup(only))).toEqual([]);
      await seed(pool, hidden);
      await pool.query("UPDATE users SET allowed_project_ids='[]' WHERE id=$1", [hidden.actor.actorId]);
      expect(success(await (await open(pool, hidden)).thread.lookup(contract))).toEqual([]);
      await expect(
        pool.query(`INSERT INTO wb30_thread_approvals VALUES($1,$2,$3,$4,$5,$6,now())`, [
          left.actor.tenantId,
          threads[0]!.conversationId,
          left.projectId,
          threads[1]!.releaseReceipt,
          left.actor.actorId,
          threads[0]!.operationId,
        ]),
      ).rejects.toMatchObject({ code: '23503' });
    }));
});
