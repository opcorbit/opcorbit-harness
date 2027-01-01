/// <reference types="vitest/importMeta" />
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { evaluateRevokeBroadcast } from '../../src/cloud-protocol';
import { ip01Transaction } from '../../packages/plane1-cockpit-runtime/src/ip01-conversations.ts';
import { createHomeService } from '../../packages/plane1-cockpit-runtime/src/wb30/home/service.ts';
import { createDirectoryService } from '../../packages/plane1-cockpit-runtime/src/wb30/directory/service.ts';
import { createRoleService } from '../../packages/plane1-cockpit-runtime/src/wb30/role/service.ts';
import { createModelService } from '../../packages/plane1-cockpit-runtime/src/wb30/model/service.ts';
import { createAccessService } from '../../packages/plane1-cockpit-runtime/src/wb30/access/service.ts';
import type { Wb30ActionConfirmation } from '../../packages/plane1-cockpit-runtime/src/wb30/access/validation.ts';
import { createKnowledgeService } from '../../packages/plane1-cockpit-runtime/src/wb30/knowledge/service.ts';
import { InMemoryOfflineExecutor } from '../../packages/plane1-cockpit-runtime/src/wb30/core/test-harness.ts';
import { wb30Err, wb30Ok, type Wb30Result } from '../../packages/plane1-cockpit-runtime/src/wb30/core/contracts.ts';
import { executeIdempotentCommand } from '../../packages/plane1-cockpit-runtime/src/wb30/core/idempotency.ts';
import { lockPlan } from '../../packages/plane1-cockpit-runtime/src/wb30/pg/directory.ts';
import { openPg, type Authority } from '../../packages/plane1-cockpit-runtime/src/wb30/pg/repositories.ts';
import {
  businessEffect,
  spaceFrom,
  PgUnavailable,
} from '../../packages/plane1-cockpit-runtime/src/wb30/pg/transaction.ts';
import {
  authenticate,
  authorityFor,
  clock,
  cmd,
  digest,
  execute,
  turn,
  id,
  identity,
  isolated,
  isTimeTravelNoPg,
  poolFor,
  seed,
  success,
  type Identity,
} from './wb30-pg18-fixture';

export async function provision(pool: Pool, p: Identity, botId = id()) {
  await seed(pool, p, botId);
  const { tenantId, actorId } = p.actor;
  await pool.query(
    `INSERT INTO wb30_model_connections(tenant_id,connection_id,label,status,execution_channel,supported_model_ids,
    allowed_billing_owners,supported_currencies,allowed_spaces,updated_at)
    VALUES($1,$2,'Metered','available','byok',ARRAY['model-a','model-b','model-c'],$3,ARRAY['USD','EUR'],$4,now())`,
    [tenantId, botId, [actorId], JSON.stringify([p.space])],
  );
  await pool.query(`UPDATE wb30_bot_access SET locations_json=$3 WHERE tenant_id=$1 AND bot_id=$2`, [
    tenantId,
    botId,
    JSON.stringify([p.space]),
  ]);
  return botId;
}

export async function services(pool: Pool, p: Identity, key?: string, base = authorityFor(pool, p)) {
  const authority: Authority = {
    ...base,
    async botRelations(t, b) {
      const {
        rows: [r],
      } = await pool.query(`SELECT base_grant_ids_json FROM wb30_bot_access WHERE tenant_id=$1 AND bot_id=$2`, [t, b]);
      const { rows } = await pool.query(`SELECT connection_id FROM wb30_bot_models WHERE tenant_id=$1 AND bot_id=$2`, [
        t,
        b,
      ]);
      const runs = await pool.query(
        `SELECT run_id FROM wb30_runs WHERE tenant_id=$1 AND bot_id=$2 AND state='running'`,
        [t, b],
      );
      return {
        credentials: rows.map((row) => row.connection_id),
        activeDelegations: runs.rows.map((row) => row.run_id),
        grantIds: r?.base_grant_ids_json ?? [],
      };
    },
    async work(t, b) {
      const { rows } = await pool.query(
        `SELECT p.created_by,p.source_space_kind space_kind,p.source_space_project_id space_project_id,
        p.source_conversation_id,p.source_message_id,p.plan_revision,w.work_item_id,w.title,w.updated_at FROM wb30_plans p
        JOIN wb30_plan_tasks w USING(tenant_id,plan_id) WHERE p.tenant_id=$1 AND p.source_bot_id=$2 AND w.status='created'`,
        [t, b],
      );
      return rows.map((r) => ({
        tenantId: t,
        actorId: r.created_by,
        botId: b,
        space: spaceFrom(r),
        conversationId: r.source_conversation_id,
        messageId: r.source_message_id,
        revision: r.plan_revision,
        workItemId: r.work_item_id,
        title: r.title,
        updatedAt: r.updated_at.toISOString(),
      }));
    },
    library: {
      async checkLibraryRead(actor, { scope, libraryId, expectedRevision }) {
        const allowed = await base.authorize(actor, scope);
        if (!allowed.ok) return allowed;
        const {
          rows: [r],
        } = await pool.query(
          `SELECT title,content_sha256 FROM knowledge_candidates WHERE tenant_id=$1 AND id=$2
        AND project_id=$3 AND status='approved_for_manual_enable'`,
          [actor.tenantId, libraryId, scope.kind === 'project' ? scope.projectId : actor.actorId],
        );
        if (!r || (expectedRevision && expectedRevision !== r.content_sha256))
          return wb30Err('NOT_FOUND', 'Library unavailable.');
        return wb30Ok({ scope, libraryId, revision: r.content_sha256, label: r.title, excerpt: r.title });
      },
    },
    source: {
      async verifySourceReadable(actor, { sourceRef: f, sourceVersion }) {
        const allowed = await base.authorize(actor, f.space);
        if (!allowed.ok) return allowed;
        const {
          rows: [r],
        } = await pool.query(
          `SELECT c.title,m.revision FROM wb30_messages m JOIN wb30_conversations c USING(tenant_id,bot_id,conversation_id)
        WHERE m.tenant_id=$1 AND m.bot_id=$2 AND m.conversation_id=$3 AND m.message_id=$4 AND m.revision=$5 AND m.space_kind=$6
        AND m.space_project_id IS NOT DISTINCT FROM $7 AND (m.space_kind='project' OR c.owner_actor_id=$8)
        AND NOT EXISTS(SELECT FROM wb30_thread_archive a WHERE a.tenant_id=m.tenant_id AND a.conversation_id=m.conversation_id AND a.archived_at IS NOT NULL)`,
          [
            actor.tenantId,
            f.botId,
            f.conversationId,
            f.messageId,
            f.revision,
            f.space.kind,
            f.space.kind === 'project' ? f.space.projectId : null,
            actor.actorId,
          ],
        );
        if (!r || r.revision !== sourceVersion) return wb30Err('NOT_FOUND', 'Source unavailable.');
        return wb30Ok({ sourceRef: f, sourceVersion: r.revision, title: r.title });
      },
    },
  };
  const ports = await openPg(
    pool,
    ip01Transaction,
    async (proof, scope) => authenticate(p, proof, scope),
    authority,
    clock,
    key ? { proof: p.session, scope: 'sync:write', idempotencyKey: key } : { proof: p.session, scope: 'sync:read' },
  );
  return {
    ...ports,
    homeService: createHomeService({ ...ports, store: ports.home, threadReadPort: ports.thread }),
    dir: createDirectoryService({ ...ports, store: ports.directory }),
    roles: createRoleService({ ...ports, store: ports.role, executor: new InMemoryOfflineExecutor(clock) }),
    models: createModelService({ ...ports, store: ports.model }),
    permissions: createAccessService({ ...ports, store: ports.access }),
    kb: createKnowledgeService({
      ...ports,
      store: ports.knowledge,
      sourceReadPort: authority.source,
      libraryAclPort: authority.library,
    }),
  };
}

type Services = Awaited<ReturnType<typeof services>>;
type Writes = Services['dir'] & Services['roles'] & Services['models'] & Services['kb'] & Services['permissions'];
type Action =
  | 'patchBotRole'
  | 'createBot'
  | 'createBotPreview'
  | 'copyBot'
  | 'patchBotModel'
  | 'reserveBudget'
  | 'settleBudget'
  | 'releaseBudget'
  | 'recordUsageFromRun'
  | 'reconcileLateReceipt'
  | 'createPreference'
  | 'confirmPreference'
  | 'revokePreference'
  | 'patchBotKnowledge'
  | 'createBotTrial'
  | 'patchBotAccess';
type Task =
  | { [A in Action]: { action: A; input: Parameters<Writes[A]>[1]; key?: string } }[Action]
  | { action: 'confirm'; input: Wb30ActionConfirmation; target: string; key?: string }
  | { action: 'read'; botId: string; runId?: string; requestId?: string; key?: never };
async function invoke(pool: Pool, p: Identity, j: Task): Promise<Wb30Result<unknown>> {
  const s = await services(pool, p, j.action === 'read' ? undefined : (j.key ?? id()));
  const { actor } = p;
  switch (j.action) {
    case 'read': {
      const t = actor.tenantId,
        b = j.botId;
      return wb30Ok({
        bot: await s.directory.getBot(t, b),
        role: await s.role.getRole(t, b),
        history: await s.role.listRevisions(t, b),
        trials: await s.role.listTrialsByBot(t, b),
        model: await s.model.getBotModel(t, b),
        access: await s.access.getBotAccess(t, b),
        audits: await s.access.listAudits(t, { botId: b }),
        knowledge: await s.knowledge.getBot(t, b),
        links: await s.knowledge.listLinksForBot(t, b),
        prefs: await s.knowledge.listPreferencesForBot(t, b),
        changes: await s.knowledge.listPreferenceAudit(t, { botId: b }),
        generations: await s.directory.listConfigGenerationRequests(t),
        run: j.runId && (await s.model.getRunSnapshot(t, j.runId)),
        usage: j.requestId && (await s.model.getUsageEntryByRequest(t, j.requestId)),
        reservation: j.requestId && (await s.model.getBudgetReservationByRequest(t, j.requestId)),
      });
    }
    case 'confirm':
      return s.permissions.evaluateEffectiveToolAccess(
        { actor, space: p.space, operationId: id(), targetResourceId: j.target },
        j.input.botId,
        j.input.toolId,
        j.input,
      );
    case 'patchBotRole':
      return s.roles.patchBotRole(actor, j.input);
    case 'createBotTrial':
      return s.roles.createBotTrial(actor, j.input);
    case 'createBotPreview':
      return s.dir.createBotPreview(actor, j.input);
    case 'createBot':
      return s.dir.createBot(actor, j.input);
    case 'copyBot':
      return s.dir.copyBot(actor, j.input);
    case 'patchBotModel':
      return s.models.patchBotModel(actor, j.input);
    case 'patchBotAccess':
      return s.permissions.patchBotAccess(actor, j.input);
    case 'reserveBudget':
      return s.models.reserveBudget(actor, j.input);
    case 'settleBudget':
      return s.models.settleBudget(actor, j.input);
    case 'releaseBudget':
      return s.models.releaseBudget(actor, j.input);
    case 'recordUsageFromRun':
      return s.models.recordUsageFromRun(actor, j.input);
    case 'reconcileLateReceipt':
      return s.models.reconcileLateReceipt(actor, j.input);
    case 'createPreference':
      return s.kb.createPreference(actor, j.input);
    case 'confirmPreference':
      return s.kb.confirmPreference(actor, j.input);
    case 'revokePreference':
      return s.kb.revokePreference(actor, j.input);
    case 'patchBotKnowledge':
      return s.kb.patchBotKnowledge(actor, j.input);
  }
}

const file = fileURLToPath(import.meta.url);
// This file doubles as the IPC entrypoint. Node children never load Vitest.
if (process.send && process.argv[1] === file && !isTimeTravelNoPg) {
  process.once('message', async ({ schema, p, task }: { schema: string; p: Identity; task: Task }) => {
    const pool = poolFor(schema);
    try {
      const {
        rows: [peer],
      } = await pool.query('SELECT pg_backend_pid() backend,current_schema() ns');
      assert.equal(peer.ns, schema);
      authenticate(p, p.session, task.action === 'read' ? 'sync:read' : 'sync:write');
      // Read the contested revision on each independent backend before release.
      if (
        task.action === 'patchBotRole' ||
        task.action === 'patchBotModel' ||
        task.action === 'confirm' ||
        task.action === 'reserveBudget'
      ) {
        const {
          rows: [head],
        } = await pool.query(
          `SELECT bot_revision,model_revision,permission_revision FROM wb30_bots
          WHERE tenant_id=$1 AND bot_id=$2`,
          [p.actor.tenantId, task.input.botId],
        );
        assert.ok(head);
        if (task.action === 'patchBotRole') {
          const existing = await pool.query(
            'SELECT FROM wb30_operations WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3',
            [p.actor.tenantId, p.actor.actorId, task.input.operationId],
          );
          if (!existing.rowCount) assert.equal(head.bot_revision, task.input.expectedRevision);
        }
        if (task.action === 'patchBotModel') assert.equal(head.model_revision, task.input.expectedModelRevision);
        if (task.action === 'reserveBudget') assert.equal(head.model_revision, task.input.expectedRevision);
        if (task.action === 'confirm') assert.equal(head.permission_revision, task.input.permissionRevision);
      }
      await new Promise<void>((release) => {
        process.once('message', () => release());
        process.send?.({ ready: { pid: process.pid, backend: peer.backend } });
      });
      process.send?.({ result: await invoke(pool, p, task) });
    } catch (error) {
      process.send?.({
        failure:
          error instanceof Error
            ? error.name + ' ' + error.message + ' ' + (error instanceof PgUnavailable ? error.sqlState : '')
            : 'child failed',
      });
      process.exitCode = 1;
    } finally {
      await pool.end();
      process.disconnect();
    }
  });
}

export async function race(schema: string, p: Identity, ...tasks: Task[]) {
  assert.ok(!isTimeTravelNoPg);
  const cwd = mkdtempSync(join(tmpdir(), 'pg18_bot_'));
  const children = tasks.map((task) => {
    const proc = fork(file, [], {
      cwd,
      execArgv: ['--import', createRequire(import.meta.url).resolve('tsx')],
      env: { ...process.env, TSX_TSCONFIG_PATH: resolve('tsconfig.json') },
    });
    const ready = Promise.withResolvers<{ pid: number; backend: number }>(),
      closed = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Wb30Result<unknown>>();
    const timer = setTimeout(() => proc.kill('SIGKILL'), 20000);
    let result: Wb30Result<unknown> | undefined, failure: string | undefined;
    proc.on('error', (e) => {
      failure = e.message;
    });
    proc.on('message', (raw) => {
      const message = raw as {
        ready?: { pid: number; backend: number };
        failure?: string;
        result?: Wb30Result<unknown>;
      };
      if (message.ready) ready.resolve(message.ready);
      else {
        result = message.result;
        failure = message.failure;
      }
    });
    proc.once('close', (code) => {
      clearTimeout(timer);
      closed.resolve();
      if (!result || code !== 0) {
        const error = Error(failure ?? 'PG child exited ' + code);
        ready.reject(error);
        answer.reject(error);
      } else answer.resolve(result);
    });
    proc.send({ schema, p, task });
    return { proc, ready, closed, answer };
  });
  const results = Promise.all(children.map((c) => c.answer.promise));
  results.catch(() => {});
  try {
    const peers = await Promise.all(children.map((c) => c.ready.promise));
    assert.equal(new Set(peers.map((r) => r.pid)).size, tasks.length);
    assert.equal(new Set(peers.map((r) => r.backend)).size, tasks.length);
    for (const c of children) c.proc.send('release');
    return await results;
  } finally {
    for (const { proc } of children) if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL');
    await Promise.all(children.map((c) => c.closed.promise));
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function coldRead(schema: string, p: Identity, botId: string, requestId?: string, runId?: string) {
  return success((await race(schema, p, { action: 'read', botId, requestId, runId }))[0]!);
}

export async function immutable(pool: Pool, table: 'wb30_bot_access_audit' | 'wb30_bot_preference_audit') {
  const {
    rows: [r],
  } = await pool.query(
    `SELECT current_user AS role,current_setting('is_superuser') su,
    has_table_privilege($1,'UPDATE') u,has_table_privilege($1,'DELETE') d,has_table_privilege($1,'TRUNCATE') t`,
    [table],
  );
  const rows = async () => (await pool.query('SELECT * FROM ' + table + ' ORDER BY audit_id')).rows;
  const before = await rows();
  assert.ok(before.length);
  for (const [sql, allowed] of [
    [`UPDATE ${table} SET actor_id=actor_id`, r.u],
    ['DELETE FROM ' + table, r.d],
    ['TRUNCATE ' + table, r.t],
  ] as const) {
    if (r.role === 'opcorbit_app' && r.su === 'off') assert.equal(allowed, false);
    if (r.su === 'on') assert.equal(allowed, true);
    await assert.rejects(pool.query(sql), { code: allowed ? '23514' : '42501' });
  }
  assert.deepEqual(await rows(), before);
}

if (import.meta.vitest) {
  const { it, describe, expect } = import.meta.vitest;
  it('[pure] EVAL-25 byte order is independent of traversal and locks owner before request and conversation', () => {
    const plan = lockPlan({
      conversation: [['c']],
      request: [['r']],
      owner: [['o', 'USD']],
      bot: [['z'], ['a'], ['z']],
    });
    expect(plan).toEqual(
      lockPlan({ bot: [['a'], ['z']], owner: [['o', 'USD']], request: [['r']], conversation: [['c']] }),
    );
    expect(plan.map((k) => k.domain)).toEqual(['bot', 'bot', 'owner', 'request', 'conversation']);
  });
  describe.skipIf(isTimeTravelNoPg)('live PG18 cross-domain', () => {
    it('EVAL-24 openPg writes a thread and evidence, then reads all eight slices in one snapshot', () =>
      isolated(async (pool) => {
        const p = identity(),
          botId = await provision(pool, p),
          conversationId = id();
        const t = p.actor.tenantId,
          first = turn(p, botId, conversationId),
          create = cmd(p);
        const writer = await services(pool, p, id());
        success(
          await execute(
            writer,
            p,
            create,
            'wb30.thread.conversation.create',
            { botId, conversationId, text: first.message.text },
            conversationId,
            'rev-1',
            (tx) => writer.thread.insert(first.conversation, first, create, tx),
          ),
        );
        const ref = {
          attachmentId: id(),
          fileRevision: id(),
          sheet: 'Orders',
          range: { kind: 'rows' as const, from: 1, to: 1 },
        };
        const rowsBySheet = { Orders: [{ rowNumber: 1, values: ['A', 'B'] }] },
          bytes = JSON.stringify(rowsBySheet);
        const file = {
          ...cmd(p),
          conversationId,
          attachmentId: ref.attachmentId,
          fileRevision: ref.fileRevision,
          name: 'Orders',
          mimeType: 'text/csv',
          sizeBytes: Buffer.byteLength(bytes),
          contentSha256: digest(bytes),
          sheets: [{ sheet: 'Orders', totalRows: 1 }],
          rowsBySheet,
          availableSelections: [ref],
          status: 'ready' as const,
          unavailableReason: null,
        };
        const attachment = await services(pool, p, id());
        success(
          await execute(
            attachment,
            p,
            cmd(p, null, file.operationId),
            'wb30.evidence.attachment.create',
            file,
            ref.attachmentId,
            ref.fileRevision,
            (tx) => attachment.evidence.putAttachment(file, tx),
          ),
        );
        const taskId = id();
        await pool.query(
          `INSERT INTO wb30_tasks(tenant_id,task_id,title,space_kind,space_project_id,owner_actor_id,revision)
          VALUES($1,$2,'Prepare','project',$3,$4,'rev-1')`,
          [t, taskId, p.projectId, p.actor.actorId],
        );
        const task = { ...cmd(p, 'rev-1'), taskId, done: true };
        const home = (await services(pool, p, id())).homeService;
        success(await home.setTaskCompletion(p.actor, task));
        expect(await home.setTaskCompletion(p.actor, task)).toMatchObject({ ok: true, replayed: true });
        const reader = await services(pool, p);
        await reader.transactionRunner.runInTransaction(async (tx) => {
          expect(await reader.thread.byId(conversationId, p.space)).toEqual(first.conversation);
          const selected = success(await reader.evidence.getAttachmentSelection(p.actor, { ...ref, space: p.space }));
          expect(selected).toEqual({ ...ref, available: true, rows: rowsBySheet.Orders });
          expect(await reader.home.listTasksByTenant(t, tx)).toMatchObject([{ taskId, done: true }]);
          expect((await reader.directory.getBot(t, botId, tx))?.botId).toBe(botId);
          expect((await reader.role.getRole(t, botId, tx))?.botId).toBe(botId);
          expect((await reader.access.getBotAccess(t, botId, tx))?.botId).toBe(botId);
          expect((await reader.model.getBotModel(t, botId, tx))?.botId).toBe(botId);
          expect((await reader.knowledge.getBot(t, botId, tx))?.botId).toBe(botId);
        });
      }));
    it('EVAL-24 saves only rejection on model conflict and aborts everything on ledger SQL failure', () =>
      isolated(async (pool) => {
        const p = identity(),
          b = await provision(pool, p),
          t = p.actor.tenantId;
        const stale = await (await services(pool, p)).model.getBotModel(t, b);
        assert.ok(stale);
        success(
          await (
            await services(pool, p, id())
          ).models.patchBotModel(p.actor, {
            ...cmd(p, 'modelrev-1'),
            botId: b,
            expectedModelRevision: 'modelrev-1',
            defaultModelId: 'model-b',
            connectionId: b,
            billingOwner: p.actor.actorId,
            currency: 'USD',
            unavailablePolicyId: 'fail_closed',
            budgetCents: 100,
          }),
        );
        const attempt = async (operationId: string, sqlFault: boolean) => {
          const s = await services(pool, p, id());
          return executeIdempotentCommand({
            ...s,
            actor: p.actor,
            cmd: cmd(p, 'botrev-1', operationId),
            action: 'wb30.role.patch',
            payload: { b, sqlFault },
            execute: async (tx) => {
              const requestId = id();
              const planned = await s.transactionRunner.prelockBot(
                tx,
                b,
                sqlFault ? { billingOwner: p.actor.actorId, currency: 'USD', requestId } : undefined,
              );
              if (!planned.ok) return planned;
              const role = await s.role.getRole(t, b, tx),
                model = await s.model.getBotModel(t, b, tx);
              assert.ok(role && model);
              const result = await businessEffect(tx, async () => {
                const now = clock.nowIso(),
                  instruction = 'Amended';
                const cas = await s.role.compareAndSwapRole(
                  {
                    tenantId: t,
                    botId: b,
                    expectedBotRevision: 'botrev-1',
                    nextRole: { ...role, botRevision: 'botrev-2', botVersion: 2, instruction, updatedAt: now },
                    revisionEntry: {
                      ...role,
                      botRevision: 'botrev-2',
                      version: 2,
                      instruction,
                      instructionSha256: digest(instruction),
                      changeLabel: 'Revised',
                      actorId: p.actor.actorId,
                      operationId,
                      createdAt: now,
                    },
                  },
                  tx,
                );
                assert.equal(cas.status, 'updated');
                if (sqlFault) {
                  await s.model.upsertUsageEntry(
                    {
                      tenantId: t,
                      botId: b,
                      actorId: p.actor.actorId,
                      space: p.space,
                      runId: id(),
                      requestId,
                      conversationId: null,
                      modelRevisionSnapshot: model.modelRevision,
                      configuredModelId: model.defaultModelId,
                      actualExecutionChannel: 'byok',
                      actualModelVersion: 'v1',
                      modelVersion: 'v1',
                      connectionId: b,
                      billingOwner: model.billingOwner,
                      inputTokens: 1,
                      outputTokens: 1,
                      totalTokens: 2,
                      tokens: 2,
                      costCents: 1,
                      currency: 'USD',
                      costStatus: 'verified',
                      receiptRevision: 1,
                      lastReceiptId: id(),
                      recordedAt: now,
                      updatedAt: now,
                    },
                    tx,
                  );
                }
                await s.model.saveBotModel({ ...stale, modelVersion: 2, modelRevision: 'modelrev-2' }, tx);
                return wb30Ok(undefined);
              });
              if (!result.ok) return result;
              throw Error('Stale model accepted');
            },
          });
        };
        const rejected = id(),
          fault = id();
        expect(await attempt(rejected, false)).toMatchObject({
          ok: false,
          httpStatus: 409,
          error: { code: 'REVISION_CONFLICT', currentRevision: 'modelrev-2' },
        });
        await pool.query(`CREATE FUNCTION refuse_ledger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION 'ledger rejected' USING ERRCODE='23514'; END $$;
        CREATE TRIGGER refuse_write BEFORE INSERT ON wb30_usage_ledger FOR EACH ROW EXECUTE FUNCTION refuse_ledger()`);
        await expect(attempt(fault, true)).rejects.toMatchObject({ name: 'PgUnavailable', sqlState: '23514' });
        expect((await pool.query('SELECT bot_revision,model_revision FROM wb30_bots')).rows).toEqual([
          { bot_revision: 'botrev-1', model_revision: 'modelrev-2' },
        ]);
        for (const table of ['wb30_usage_ledger', 'wb30_bot_role_revisions'])
          expect((await pool.query('SELECT FROM ' + table)).rowCount).toBe(0);
        expect(
          (
            await pool.query(`SELECT o.operation_id,o.state,s.committed,a.outcome FROM wb30_operations o JOIN wb30_sync_mutations s
        USING(tenant_id,actor_id,operation_id) JOIN wb30_audit a USING(tenant_id,actor_id,operation_id) WHERE o.action='wb30.role.patch'`)
          ).rows,
        ).toEqual([{ operation_id: rejected, state: 'rejected', committed: false, outcome: 'rejected' }]);
        expect((await pool.query('SELECT logical_operation_id FROM wb30_outbox_refs')).rows).toHaveLength(1);
        for (const table of ['wb30_operations', 'wb30_sync_mutations', 'wb30_audit'])
          expect((await pool.query('SELECT FROM ' + table + ' WHERE operation_id=$1', [fault])).rowCount).toBe(0);
      }));
    it('EVAL-24 frozen services refuse stale policies, foreign sessions and reused keys without exposing private errors', () =>
      isolated(async (pool) => {
        const p = identity(),
          botId = await provision(pool, p),
          key = id();
        const patch = { ...cmd(p, 'botrev-1'), botId, draft: { instruction: 'Review in order', roleLabel: 'Review' } };
        success(await (await services(pool, p, key)).roles.patchBotRole(p.actor, patch));
        const s = await services(pool, p, key);
        expect(await s.roles.patchBotRole(p.actor, { ...patch, operationId: id() })).toMatchObject({
          httpStatus: 409,
          error: { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' },
        });
        expect(await s.roles.patchBotRole({ ...p.actor, actorId: id() }, patch)).toMatchObject({ httpStatus: 401 });
        await pool.query(
          `INSERT INTO wb30_subject_policies(tenant_id,actor_id,space_key,tool_modes,policy_epoch)
        VALUES($1,$2,NULL,'{}',$3)`,
          [p.actor.tenantId, p.actor.actorId, p.actor.policyEpoch + 1],
        );
        expect(await s.roles.patchBotRole(p.actor, patch)).toMatchObject({ ok: false, httpStatus: 403 });
        expect(
          await (
            await services(pool, p, id())
          ).dir.pauseBot(p.actor, { ...cmd(p, 'botrev-2'), botId, reason: 'Pause' }),
        ).toMatchObject({ httpStatus: 403 });
        expect((await pool.query('SELECT FROM wb30_operations')).rowCount).toBe(1);
      }));
    it('EVAL-24 signed revocation interrupts committed fast-path replay before disclosure', () =>
      isolated(async (pool) => {
        const p = identity(),
          botId = await provision(pool, p),
          key = id();
        const patch = { ...cmd(p, 'botrev-1'), botId, draft: { instruction: 'Review in order', roleLabel: 'Review' } };
        success(await (await services(pool, p, key)).roles.patchBotRole(p.actor, patch));
        const base = authorityFor(pool, p);
        const entered = Promise.withResolvers<void>(),
          resume = Promise.withResolvers<void>();
        let armed = false;
        const s = await services(pool, p, key, {
          ...base,
          async assertLive(bound, scope, tx) {
            if (armed && tx) {
              entered.resolve();
              await resume.promise;
            }
            await base.assertLive(bound, scope, tx);
          },
        });
        armed = true;
        const replay = s.roles.patchBotRole(p.actor, patch);
        await entered.promise;
        const verdict = evaluateRevokeBroadcast(p.revoke, p.local, p);
        assert.ok(verdict.ok && verdict.data.action === 'revoke_and_clear_screen');
        Object.assign(p.local, { lastAppliedRevokeOperationId: p.revoke.revokeOperationId });
        resume.resolve();
        await expect(replay).rejects.toBeInstanceOf(PgUnavailable);
        expect((await pool.query('SELECT FROM wb30_bot_role_revisions')).rowCount).toBe(1);
      }));
  });
}
