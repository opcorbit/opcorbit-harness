import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ip01Transaction } from '../../packages/plane1-cockpit-runtime/src/ip01-conversations.ts';
import { append, cmd, id, open, poolFor, start, type Identity } from './wb30-pg18-fixture';

type Job = {
  p: Identity;
  action: 'start' | 'read' | 'append' | 'archive' | 'bind' | 'defer' | 'before' | 'after' | 'submit' | 'restore';
  conversationId: string;
  botId: string;
  operationId: string;
  key: string;
  decisionId?: string;
  contextRevision?: string;
  reference?: { kind: 'contract' | 'order' | 'url'; value: string };
  receiptIds?: string[];
};

export function job(p: Identity, botId: string, action: Job['action'], conversationId = id()): Job {
  return { p, botId, action, conversationId, key: id(), operationId: id() };
}

async function child(schema: string, j: Job) {
  const pool = poolFor(schema);
  const { p, action, botId, conversationId, operationId, key, decisionId, contextRevision, reference } = j;
  const { actor, space } = p;
  try {
    const {
      rows: [db],
    } = await pool.query('SELECT pg_backend_pid() backend,current_schema() s');
    assert.equal(db.s, schema);
    const read = await open(pool, p);
    const conv = await read.thread.byId(conversationId, space);
    const decision = decisionId ? await read.home.getDecision(actor.tenantId, decisionId) : null;
    const ready = { pid: process.pid, backend: db.backend, revision: conv?.revision, decision: decision?.revision };
    await new Promise<void>((release) => {
      process.once('message', () => release());
      process.send?.({ ready });
    });
    if (action === 'read') {
      const { rows } = await pool.query(
        `SELECT entity_type,entity_id,entity_version,policy_epoch,control_epoch,
        device_id,issuer_fingerprint,idempotency_key,committed FROM wb30_sync_mutations
        WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3`,
        [actor.tenantId, actor.actorId, operationId],
      );
      const binding = await read.home.getDecisionOperationBinding(actor.tenantId, actor.actorId, operationId);
      const audit = await read.auditStore.listByTenant(actor.tenantId, { operationId });
      const { rows: epochs } = await pool.query(
        `SELECT b.policy_epoch b,r.policy_epoch r,a.policy_epoch a,m.policy_epoch m
        FROM wb30_bots b JOIN wb30_bot_roles r USING(tenant_id,bot_id)
        JOIN wb30_bot_access a USING(tenant_id,bot_id) JOIN wb30_bot_models m USING(tenant_id,bot_id)
        WHERE b.tenant_id=$1 AND b.bot_id=$2`,
        [actor.tenantId, botId],
      );
      return {
        conv,
        decision,
        binding,
        epochs,
        audit,
        mutation: rows[0],
        run: conv?.messages[0]?.runId && (await read.thread.runById(conv.messages[0].runId)),
        events: await read.outboxStore.listByOperation(actor.tenantId, operationId),
        list: await read.home.listDecisionsByTenant(actor.tenantId),
        reconcile:
          decisionId &&
          binding &&
          (await read.homeService.reconcileDecisionOperation(actor, {
            decisionId,
            operationId,
            expectedDecisionVersion: binding.submittedDecisionVersion,
            expectedSelectedOptionIds: binding.selectedOptionIds,
          })),
        hits: reference && (await read.thread.lookup(reference)),
        material:
          contextRevision &&
          (await read.evidence.materializeContextForExecution(actor, { space, botId, conversationId, contextRevision })),
      };
    }
    if (action === 'start') return (await start(pool, p, botId, conversationId, key, operationId)).result;
    if (action === 'append')
      return await append(pool, p, botId, conversationId, conv!.revision, 'modelrev-1', key, operationId);
    const ports = await open(
      pool,
      p,
      key,
      action === 'before' || action === 'after'
        ? async (dbPool, fn) => {
            const value = await ip01Transaction(dbPool, async (c) => {
              const result = await fn(c);
              if (
                action === 'before' &&
                (await c.query('SELECT FROM wb30_thread_archive WHERE operation_id=$1', [operationId])).rowCount
              ) {
                process.send?.({ pause: 'before' });
                await new Promise<void>((resolve) => process.once('message', () => resolve()));
              }
              return result;
            });
            if (
              action === 'after' &&
              (await dbPool.query('SELECT FROM wb30_thread_archive WHERE operation_id=$1', [operationId])).rowCount
            ) {
              process.send?.({ pause: 'after' });
              await new Promise<void>((resolve) => process.once('message', () => resolve()));
            }
            return value;
          }
        : ip01Transaction,
    );
    if (action === 'defer')
      return await ports.homeService.setDecisionDeferral(actor, {
        ...cmd(p, decision!.revision, operationId),
        decisionId: decisionId!,
        deferred: true,
      });
    if (action === 'submit')
      return await ports.homeService.recordDecisionSubmission(actor, {
        ...cmd(p, decision!.revision, operationId),
        decisionId: decisionId!,
        expectedDecisionVersion: 1,
        selectedOptionIds: ['second', 'first'],
      });
    const change = { ...cmd(p, conv!.revision, operationId), expectedRevision: conv!.revision, conversationId };
    if (action === 'bind')
      return await ports.thread.bind({ ...change, reference: reference!, receiptIds: j.receiptIds ?? [] });
    if (action === 'restore') return await ports.thread.restore(change);
    return await ports.thread.archive(change);
  } finally {
    await pool.end();
  }
}

// Importing the helper in Vitest never starts a worker, resolves a profile or opens a connection.
if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  process.once('message', async ({ schema, task }: { schema: string; task: Job }) => {
    try {
      const result = await child(schema, task);
      process.send?.({ result });
    } catch (error) {
      process.send?.({ failure: error instanceof Error ? error.name + ' ' + error.message : 'child failed' });
      process.exitCode = 1;
    } finally {
      process.disconnect();
    }
  });
}

type Ready = { pid: number; backend: number; revision?: string; decision?: string };
type Reply = { ready: Ready; result: Awaited<ReturnType<typeof child>> | string };

export async function barrier(schema: string, ...jobs: Job[]) {
  const cwd = mkdtempSync(join(tmpdir(), 'wb30_pg18_'));
  const workers = jobs.map((task) => {
    const proc = fork(fileURLToPath(import.meta.url), [], {
      cwd,
      execArgv: ['--import', createRequire(import.meta.url).resolve('tsx')],
      env: { ...process.env, TSX_TSCONFIG_PATH: resolve('tsconfig.json') },
    });
    const ready = Promise.withResolvers<Ready>();
    const reply = Promise.withResolvers<Reply>();
    const closed = Promise.withResolvers<void>();
    let observed: Ready;
    let value: Reply['result'];
    let failure: string | undefined;
    const timer = setTimeout(() => proc.kill('SIGKILL'), 20_000);
    proc.on('error', (err) => {
      failure = err.message;
    });
    proc.on('message', (msg) => {
      const message = msg as Reply & { pause?: string; failure?: string };
      if (message.ready) ready.resolve((observed = message.ready));
      else if (message.pause === task.action && (task.action === 'before' || task.action === 'after')) {
        value = task.action;
        proc.kill('SIGKILL');
      } else {
        value = message.result;
        failure = message.failure;
      }
    });
    proc.once('close', (code, signal) => {
      clearTimeout(timer);
      closed.resolve();
      if (!observed || value === undefined || (code !== 0 && !(signal === 'SIGKILL' && value === task.action))) {
        const error = Error(failure ?? 'Unexpected PG child exit ' + (signal ?? code));
        if (observed) reply.reject(error);
        else ready.reject(error);
      } else reply.resolve({ ready: observed, result: value });
    });
    proc.send({ schema, task });
    return { proc, ready, reply, closed };
  });
  const results = Promise.all(workers.map((w) => w.reply.promise));
  results.catch(() => {});
  try {
    const ready = await Promise.all(workers.map((w) => w.ready.promise));
    assert.equal(new Set(ready.map((r) => r.backend)).size, jobs.length);
    assert.equal(new Set(ready.map((r) => r.pid)).size, jobs.length);
    assert.equal(new Set(ready.map((r) => r.revision)).size, 1);
    assert.equal(new Set(ready.map((r) => r.decision)).size, 1);
    for (const w of workers) w.proc.send('release');
    return await results;
  } finally {
    for (const w of workers) if (w.proc.exitCode === null && !w.proc.signalCode) w.proc.kill('SIGKILL');
    await Promise.all(workers.map((w) => w.closed.promise));
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function cold(schema: string, task: Job) {
  const { p, botId, conversationId, operationId, decisionId, contextRevision, reference } = task;
  const [reply] = await barrier(schema, {
    ...job(p, botId, 'read', conversationId),
    operationId,
    decisionId,
    contextRevision,
    reference,
  });
  assert.ok(reply && typeof reply.result === 'object' && 'conv' in reply.result);
  return { ...reply.result, ready: reply.ready };
}
