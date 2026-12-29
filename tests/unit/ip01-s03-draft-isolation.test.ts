import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ArtifactVaultService } from '@/artifacts/vault-service';
import { ReleaseStore } from '@/domain/releases';
import { buildSandboxProfileSpec } from '@/worker/sandbox-profiles';
import * as sandboxRunner from '@/worker/sandbox-runner';
import {
  ConversationService,
  type Ip01ConversationScope,
  type Ip01ConversationWorkState,
  type Ip01ConversationWorkStore,
} from '@/domain/conversations/service';

const scope = {
  tenantId: 'tenant_demo',
  actorId: 'actor_demo',
  projectId: 'project_demo',
  botId: 'bot_demo',
  conversationId: 'conversation_demo',
};
const original = { ...scope, messageId: 'message_original' };
const correction = { ...scope, messageId: 'message_correction' };

function conversationFixture() {
  const conversations = new ConversationService();
  const thread = conversations.createConversation({ ...scope, title: '演示' }).thread;
  conversations.publishThread({
    ...thread,
    messages: [
      { messageId: original.messageId, role: 'user', content: '请整理交接清单', createdAt: thread.createdAt, receipt: null },
      { messageId: correction.messageId, role: 'user', content: '改为整理本周清单', createdAt: thread.createdAt, receipt: null },
      { messageId: 'assistant_message', role: 'assistant', content: '建议按周整理', createdAt: thread.createdAt, receipt: null },
    ],
  });
  const canAccess = vi.fn((candidate: Ip01ConversationScope) => candidate.projectId === scope.projectId);
  const rows = new Map<string, Ip01ConversationWorkState>();
  let pending: Promise<unknown> = Promise.resolve();
  const store: Ip01ConversationWorkStore = {
    transact<T>(key: Ip01ConversationScope, action: (state: Ip01ConversationWorkState) => T | Promise<T>) {
      const result = pending.then(async () => {
        const rowKey = JSON.stringify([key.tenantId, key.actorId, key.projectId, key.botId, key.conversationId]);
        const state = structuredClone(rows.get(rowKey) ?? { items: [] });
        const value = await action(state);
        rows.set(rowKey, state);
        return value;
      });
      pending = result.catch(() => {});
      return result;
    },
  };
  return { conversations, canAccess, store, rows };
}

describe('IP01 Step 03 conversation sources', () => {
  it('AC01 keeps a normal consultation out of the work store and CoS', async () => {
    const { conversations, store, canAccess, rows } = conversationFixture();
    const transact = vi.spyOn(store, 'transact');
    expect(await conversations.recordIp01WorkIntent(original, { kind: 'consultation' }, canAccess, store)).toBeNull();
    expect(transact).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
  });

  it('AC02 deduplicates an explicit assignment and emits only the minimum CoS summary once', async () => {
    const { conversations, store, canAccess, rows } = conversationFixture();
    const intent = { kind: 'assign' as const, title: '整理清单' };
    const [assigned, retry] = await Promise.all([
      conversations.recordIp01WorkIntent(original, intent, canAccess, store),
      conversations.recordIp01WorkIntent(original, intent, canAccess, store),
    ]);
    expect(assigned).toMatchObject({ work: { revision: 1 }, cosSummary: { title: '整理清单', revision: 1 } });
    expect(Object.keys(assigned!.cosSummary!).sort()).toEqual(['revision', 'title', 'workItemId']);
    expect(JSON.stringify(assigned!.cosSummary)).not.toContain('请整理交接清单');
    expect(retry).toEqual({ work: assigned!.work, cosSummary: null });
    expect([...rows.values()][0]?.items).toHaveLength(1);
  });

  it('AC06 locates the exact original quote only in its permitted scope', () => {
    const { conversations, canAccess } = conversationFixture();
    expect(conversations.locateIp01Source(original, canAccess)).toMatchObject({
      source: original, message: { content: '请整理交接清单' },
    });
    for (const wrongScope of [
      { tenantId: 'other' }, { actorId: 'other' }, { projectId: 'other' },
      { botId: 'other' }, { conversationId: 'other' }, { messageId: 'other' },
    ]) {
      expect(conversations.locateIp01Source({ ...original, ...wrongScope }, () => true)).toBeNull();
    }
    expect(conversations.locateIp01Source(original, () => false)).toBeNull();
  });

  it('AC07 binds corrections to the original work, rejects stale revisions and revokes old approval', async () => {
    const { conversations, store, canAccess } = conversationFixture();
    const assignment = await conversations.recordIp01WorkIntent(original, { kind: 'assign', title: '交接清单' }, canAccess, store);
    const workItemId = assignment!.work.workItemId;
    const authorization = await conversations.authorizeIp01Work(scope, workItemId, 1, canAccess, store);
    const consume = vi.fn(() => 'authorized');
    await expect(conversations.withIp01WorkAuthorization(scope, authorization, canAccess, store, consume)).resolves.toBe('authorized');

    const change = { kind: 'correct' as const, workItemId, expectedRevision: 1, title: '本周清单' };
    const revised = await conversations.recordIp01WorkIntent(correction, change, canAccess, store);
    expect(revised).toMatchObject({
      work: { workItemId, revision: 2, originalSource: original, currentSource: correction },
      cosSummary: null,
    });
    await expect(conversations.recordIp01WorkIntent(correction, change, canAccess, store)).rejects.toMatchObject({ status: 412 });
    await expect(conversations.withIp01WorkAuthorization(scope, authorization, canAccess, store, consume)).rejects.toMatchObject({ status: 412 });
    await expect(conversations.authorizeIp01Work(scope, workItemId, 1, canAccess, store)).rejects.toMatchObject({ status: 412 });
    const next = await conversations.authorizeIp01Work(scope, workItemId, 2, canAccess, store);
    await expect(conversations.withIp01WorkAuthorization(scope, next, canAccess, store, consume)).resolves.toBe('authorized');
    expect(consume).toHaveBeenCalledTimes(2);
  });

  it('rejects assistant-sourced work and correction without the original work in scope', async () => {
    const { conversations, store, canAccess, rows } = conversationFixture();
    await expect(conversations.recordIp01WorkIntent({ ...scope, messageId: 'assistant_message' }, {
      kind: 'assign', title: '清单',
    }, canAccess, store)).rejects.toMatchObject({ status: 404 });
    await expect(conversations.recordIp01WorkIntent(correction, {
      kind: 'correct', workItemId: 'unrelated_work', expectedRevision: 1, title: '清单',
    }, canAccess, store)).rejects.toMatchObject({ status: 404 });
    expect(rows.size).toBe(0);
  });
});

const draftScope = {
  tenantId: scope.tenantId,
  userId: scope.actorId,
  projectId: scope.projectId,
  botId: scope.botId,
};
const marker = `IP01_T3_PRIVATE_${randomUUID()}`;

describe('IP01 Step 03 PostgreSQL draft isolation', () => {
  it('AC21–25 exposes a separate PG schema and single-writer service', async () => {
    const { ip01Drafts } = await import('@db/schema/ip01-drafts');
    const { Ip01DraftService } = await import('@/domain/drafts/ip01-draft-service');
    expect(ip01Drafts.draftId.name).toBe('draft_id');
    expect(typeof Ip01DraftService).toBe('function');
  });

  describe.skipIf(!process.env.IP01_TEST_DATABASE_URL)('real local PG', () => {
    let pool: pg.Pool;
    let namespace: string;
    const dbOptions = () => ({ connectionString: process.env.IP01_TEST_DATABASE_URL, options: `-c search_path=${namespace}` });

    beforeAll(async () => {
      namespace = `ip01_s03_${randomUUID().replaceAll('-', '')}`;
      pool = new pg.Pool(dbOptions());
      await pool.query(`CREATE SCHEMA ${namespace}`);
      await pool.query(`
        CREATE TABLE ip01_drafts (
          draft_id text PRIMARY KEY, tenant_id text NOT NULL, user_id text NOT NULL,
          project_id text NOT NULL, bot_id text NOT NULL, version integer NOT NULL CHECK (version > 0),
          body text NOT NULL CHECK (body NOT LIKE 'reject-private:%'), work_item_id text UNIQUE,
          created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX ip01_drafts_scope_version_idx
          ON ip01_drafts (tenant_id, user_id, project_id, bot_id, draft_id, version);
        CREATE TABLE test_work_sources (work_item_id text PRIMARY KEY, source jsonb NOT NULL);
      `);
    });

    afterAll(async () => {
      if (pool) {
        try { await pool.query(`DROP SCHEMA ${namespace} CASCADE`); }
        finally { await pool.end(); }
      }
    });

    it('AC21–24 persists private text across service and pool recreation, with version and owner isolation', async () => {
      const { Ip01DraftService } = await import('@/domain/drafts/ip01-draft-service');
      const firstPool = new pg.Pool(dbOptions());
      let saved;
      try {
        const service = new Ip01DraftService(firstPool, () => true);
        saved = await service.save(draftScope, marker);
      } finally {
        await firstPool.end();
      }
      const readAfterRestart = execFileSync(process.execPath, [
        '--import', 'tsx', '--input-type=module', '-e', `
          import pg from 'pg';
          import * as draftModule from './src/domain/drafts/ip01-draft-service.ts';
          const { Ip01DraftService } = draftModule.default ?? draftModule;
          const [scope, draftId] = JSON.parse(process.argv[1]);
          const pool = new pg.Pool({
            connectionString: process.env.IP01_TEST_DATABASE_URL,
            options: process.env.PGOPTIONS,
          });
          try {
            console.log(JSON.stringify(await new Ip01DraftService(pool, () => true).get(scope, draftId)));
          } finally {
            await pool.end();
          }
        `,
        JSON.stringify([draftScope, saved.draftId]),
      ], { encoding: 'utf8', env: { ...process.env, PGOPTIONS: dbOptions().options } });
      expect(JSON.parse(readAfterRestart)).toMatchObject({ body: marker, version: 1 });
      const service = new Ip01DraftService(pool, () => true);
      expect(await service.list(draftScope)).toEqual([saved]);
      expect(await service.get(draftScope, saved.draftId)).toMatchObject({ body: marker, version: 1 });
      for (const other of [{ tenantId: 'other' }, { userId: 'other' }, { projectId: 'other' }, { botId: 'other' }]) {
        const wrong = { ...draftScope, ...other };
        expect(await service.get(wrong, saved.draftId)).toBeNull();
        expect(await service.list(wrong)).toEqual([]);
        await expect(service.edit(wrong, saved.draftId, 1, '跨域')).rejects.toMatchObject({ status: 404 });
      }
      const revoked = new Ip01DraftService(pool, () => false);
      await expect(revoked.get(draftScope, saved.draftId)).rejects.toMatchObject({ status: 404 });
      const edits = await Promise.allSettled([
        service.edit(draftScope, saved.draftId, 1, `${marker} 第一版修改`),
        service.edit(draftScope, saved.draftId, 1, `${marker} 第二版修改`),
      ]);
      expect(edits.filter((edit) => edit.status === 'fulfilled')).toHaveLength(1);
      expect(edits.find((edit) => edit.status === 'rejected')).toMatchObject({ reason: { status: 412 } });
      expect(await service.get(draftScope, saved.draftId)).toMatchObject({ version: 2 });
      expect((await pool.query('SELECT * FROM test_work_sources')).rows).toEqual([]);
    });

    it('AC25 converts only on explicit current approval and commits only the new work-source link once', async () => {
      const { Ip01DraftService } = await import('@/domain/drafts/ip01-draft-service');
      const { sql } = await import('drizzle-orm');
      let canAccess = true;
      const service = new Ip01DraftService(pool, () => canAccess);
      const saved = await service.save(draftScope, marker);
      const approval = { draftId: saved.draftId, expectedVersion: 1, approved: true as const };
      const workWriter = vi.fn<Parameters<typeof service.approveAsWork>[2]>(async (tx, link) => {
        await tx.execute(sql`INSERT INTO test_work_sources (work_item_id, source) VALUES (${link.workItemId}, ${JSON.stringify(link)}::jsonb)`);
      });
      await expect(service.approveAsWork(draftScope, { ...approval, approved: false as true }, workWriter)).rejects.toMatchObject({ status: 422 });
      await expect(service.approveAsWork(draftScope, { ...approval, expectedVersion: 2 }, workWriter)).rejects.toMatchObject({ status: 412 });
      await expect(service.approveAsWork(draftScope, approval, async (tx, link) => {
        await workWriter(tx, link);
        throw new Error('force rollback');
      })).rejects.toMatchObject({ code: 'IP01_DRAFT_STORAGE_FAILED', status: 503 });
      await expect(service.approveAsWork(draftScope, approval, async (tx, link) => {
        await workWriter(tx, link);
        canAccess = false;
      })).rejects.toMatchObject({ code: 'IP01_DRAFT_NOT_FOUND', status: 404 });
      canAccess = true;
      expect((await pool.query('SELECT * FROM test_work_sources')).rows).toEqual([]);
      expect(await service.get(draftScope, saved.draftId)).toMatchObject({ workItemId: null });
      workWriter.mockClear();

      const [converted, retry] = await Promise.all([
        service.approveAsWork(draftScope, approval, workWriter),
        service.approveAsWork(draftScope, approval, workWriter),
      ]);
      expect(retry).toEqual(converted);
      expect(converted).toEqual({
        kind: 'approved_draft', ...draftScope, draftId: saved.draftId,
        draftVersion: 1, workItemId: expect.any(String),
      });
      expect(workWriter).toHaveBeenCalledTimes(1);
      const links = (await pool.query('SELECT source FROM test_work_sources')).rows;
      expect(links).toEqual([{ source: converted }]);
      expect(JSON.stringify(links)).not.toContain(marker);
      await expect(service.edit(draftScope, saved.draftId, 1, '改动')).rejects.toMatchObject({ status: 409 });
    });

    it('sanitizes private SQL write errors before they can reach shared logs', async () => {
      const { Ip01DraftError, Ip01DraftService } = await import('@/domain/drafts/ip01-draft-service');
      const service = new Ip01DraftService(pool, () => true);
      const saved = await service.save(draftScope, '正常草稿');
      const rejected = `reject-private:${marker}`;
      for (const write of [
        () => service.save(draftScope, rejected),
        () => service.edit(draftScope, saved.draftId, 1, rejected),
      ]) {
        const error = await write().catch((failure: unknown) => failure);
        expect(error).toBeInstanceOf(Ip01DraftError);
        expect(error).toMatchObject({ code: 'IP01_DRAFT_STORAGE_FAILED', status: 503 });
        expect(error).not.toHaveProperty('cause');
        expect(error).not.toHaveProperty('params');
        expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(marker);
      }
      expect(await service.get(draftScope, saved.draftId)).toMatchObject({ body: '正常草稿', version: 1 });
    });

    it('AC21–25 keeps the persisted marker out of CoS, offline execution input, report, artifact and receipts', async () => {
      const { Ip01DraftService } = await import('@/domain/drafts/ip01-draft-service');
      const service = new Ip01DraftService(pool, () => true);
      const saved = await service.save(draftScope, marker);
      const { conversations, canAccess, store } = conversationFixture();
      const assignment = await conversations.recordIp01WorkIntent(
        original, { kind: 'assign', title: '正常清单请求' }, canAccess, store,
      );
      const summary = assignment!.cosSummary!;
      expect(summary.title).toBe('正常清单请求');
      const authorization = await conversations.authorizeIp01Work(scope, summary.workItemId, 1, canAccess, store);
      const report = '# 合成执行报告\n正常清单已整理';
      const transport = vi.fn(() => ({ exitCode: 0, stdout: report, stderr: '' }));
      const sandbox = vi.spyOn(sandboxRunner, 'runInOsSandboxSync').mockReturnValue({
        ok: true, output: null, lowPrivUserActive: false, lowPrivUserStatus: 'PENDING_SUDO',
        tmpDirCleaned: true,
        sandboxProfile: buildSandboxProfileSpec({ platform: 'linux', exclusiveTmpDir: '/synthetic-ip01' }).profile,
      });
      conversations.configureExecution({ byos: { syncTransport: transport } });
      try {
        const work = await conversations.withIp01WorkAuthorization(
          scope, authorization, canAccess, store, (admitted) => admitted,
        );
        const turn = conversations.appendTurn({ ...scope, content: work.title });
        expect(transport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: '正常清单请求' }));
        expect(sandbox).toHaveBeenCalledTimes(1);
        expect(turn.assistantMessage.content).toContain(report);
        const projectId = 'proj_synth_pilot_a';
        const artifact = new ArtifactVaultService(new ReleaseStore()).registerF04Artifact({
          actor: {
            actorId: 'ip01_synthetic_owner', tenantId: 'tenant_synth_001', displayName: '合成账户',
            role: 'sme_owner', allowedProjectIds: [projectId], active: true,
          },
          projectId, opportunityId: 'opp_alpha_001', releaseId: 'rel_alpha_visible_001',
          content: turn.assistantMessage.content, originalReleaseEpoch: 1,
          now: '2026-12-28T03:00:00.000Z',
        });
        expect(artifact.ok).toBe(true);
        if (!artifact.ok) throw new Error(artifact.code);
        const bytes = new TextDecoder().decode(artifact.entry.bytes);
        expect(bytes).toContain(report);
        expect(artifact.receipt.artifactId).toBe(artifact.entry.record.artifactId);
        for (const payload of [
          summary, transport.mock.calls, sandbox.mock.calls, turn.thread.messages, turn.receipt,
          turn.auditEvent, bytes, artifact.entry.record, artifact.receipt,
        ]) {
          expect(JSON.stringify(payload)).not.toContain(marker);
        }
        expect((await service.get(draftScope, saved.draftId))?.body).toBe(marker);
      } finally {
        sandbox.mockRestore();
      }
    });
  });
});
