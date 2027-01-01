import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { evaluateRevokeBroadcast } from '../../src/cloud-protocol';
import type { ContextManifestSnapshot } from '../../packages/plane1-cockpit-runtime/src/wb30/core/ports.ts';
import { deferralId, recordedOptions, decisionSourceValues } from '../../packages/plane1-cockpit-runtime/src/wb30/pg/home.ts';
import {
  append,
  clock,
  cmd,
  digest,
  execute,
  high,
  id,
  identity,
  isolated,
  issuer,
  isTimeTravelNoPg,
  open,
  seed,
  start,
  success,
  turn,
  type Identity,
} from './wb30-pg18-fixture';
import { barrier, cold, job } from './wb30-pg18-process';

it('[pure] actor-scoped deferrals and recorded options preserve identity and order', () => {
  const ids = ['member_a', 'member_b'].map((actor) => {
    const actual = deferralId(actor, 'decision:1');
    expect(actual).toBe(
      'def_' +
        createHash('sha256')
          .update(actor + ':decision:1')
          .digest('hex')
          .slice(0, 32),
    );
    expect(actual).toHaveLength(36);
    return actual;
  });
  expect(ids[0]).not.toEqual(ids[1]);
  expect(recordedOptions(['second', 'first'])).toEqual(['second', 'first']);
  expect(recordedOptions(null)).toBeNull();
  expect(() => recordedOptions([false])).toThrow();
});

async function evidence(pool: Pool, p: Identity) {
  const botId = await seed(pool, p);
  const { conversationId, message } = await start(pool, p, botId);
  const attachmentId = id(),
    fileRevision = id(),
    knowledgeId = id();
  const ref = { attachmentId, fileRevision, sheet: 'Orders' };
  const rows = { ...ref, range: { kind: 'rows', from: 1, to: 1 } } as const;
  const cells = { ...ref, range: { kind: 'cells', a1: 'B2:C2' } } as const;
  const rowsBySheet = {
    Orders: [
      { rowNumber: 1, values: ['row', 'one'] },
      { rowNumber: 2, values: ['hidden', 'two', 'three', 'hidden'] },
    ],
  };
  const bytes = JSON.stringify(rowsBySheet);
  const file = {
    ...cmd(p),
    conversationId,
    attachmentId,
    fileRevision,
    name: 'Orders',
    mimeType: 'text/csv',
    sizeBytes: Buffer.byteLength(bytes),
    contentSha256: digest(bytes),
    sheets: [{ sheet: 'Orders', totalRows: 2 }],
    rowsBySheet,
    availableSelections: [rows, cells],
    status: 'ready' as const,
    unavailableReason: null,
  };
  const ports = await open(pool, p, id());
  success(
    await execute(
      ports,
      p,
      cmd(p, null, file.operationId),
      'wb30.evidence.attachment.create',
      file,
      attachmentId,
      fileRevision,
      (tx) => ports.evidence.putAttachment(file, tx),
    ),
  );
  await pool.query(
    `INSERT INTO wb30_bot_knowledge_links(tenant_id,bot_id,space_kind,space_project_id,
    library_id,library_revision,library_label,linked_by_actor_id,knowledge_revision,operation_id)
    VALUES($1,$2,$3,$4,$5,'lib-1','Orders',$6,'kbrev-1',$7)`,
    [
      p.actor.tenantId,
      botId,
      p.space.kind,
      p.space.kind === 'project' ? p.projectId : null,
      knowledgeId,
      p.actor.actorId,
      id(),
    ],
  );
  const manifest: ContextManifestSnapshot = {
    contextRevision: id(),
    conversationId,
    botId,
    space: p.space,
    messageIds: [message.ref.messageId],
    selections: [rows, cells],
    knowledgeRefs: [{ knowledgeId, scope: { ...p.space }, revision: 'lib-1' }],
    noTransfer: false,
    createdAt: clock.nowIso(),
  };
  const stage = async (input: ContextManifestSnapshot, operationId = id()) => {
    const next = await open(pool, p, id());
    const command = cmd(p, null, operationId);
    return execute(
      next,
      p,
      command,
      'wb30.evidence.context.stage',
      input,
      input.contextRevision,
      input.contextRevision,
      (tx) => next.evidence.stage(command, input, tx),
    );
  };
  return { stage, manifest, rows, cells, message, botId, conversationId, attachmentId };
}

async function decision(pool: Pool, p: Identity, bot: string, decisionId = id()) {
  await pool.query(
    `INSERT INTO wb30_home_decisions(tenant_id,decision_id,bot_id,space_key,owner_actor_id,
    decision_version,revision,policy_epoch,title,summary,server_state,unread_by_actor_ids,updated_at)
    VALUES($1,$2,$3,$4,$5,1,'dec-rev-1',$6,'Review','Order','pending',ARRAY[$5],now())`,
    [p.actor.tenantId, decisionId, bot, 'project:' + p.projectId, p.actor.actorId, p.actor.policyEpoch],
  );
  return decisionId;
}

describe.skipIf(isTimeTravelNoPg)('live PG18', () => {
  it('EVAL-02 checks both key directions, payload, device and live revocation before replay', () =>
    isolated(async (pool, schema) => {
      const root = issuer(),
        p = identity(root),
        bot = await seed(pool, p);
      const task = job(p, bot, 'start');
      const [writer] = await barrier(schema, task);
      const { conversationId, key, operationId } = task;
      const read = await cold(schema, task);
      expect(read.ready.pid).not.toBe(writer!.ready.pid);
      expect(read.mutation).toEqual({
        entity_type: 'wb30_thread',
        entity_id: conversationId,
        entity_version: '1',
        issuer_fingerprint: p.session.issuerFingerprint,
        idempotency_key: key,
        device_id: p.session.deviceId,
        policy_epoch: String(high),
        control_epoch: String(high),
        committed: true,
      });
      const replay = await start(pool, p, bot, conversationId, key, operationId);
      expect(replay.result).toMatchObject({
        replayed: true,
        httpStatus: 200,
        data: expect.objectContaining({ receipt: expect.any(Object) }),
      });
      expect(writer!.result).toMatchObject({ data: success(replay.result), httpStatus: 201 });
      const change = { ...cmd(p, 'rev-1'), expectedRevision: 'rev-1', conversationId };
      const k = id();
      const archived = await (await open(pool, p, k)).thread.archive(change);
      success(archived);
      for (const [who, other, request] of [
        [p, id(), change],
        [p, k, { ...change, operationId: id() }],
        [p, k, { ...change, expectedRevision: 'rev-2' }],
        [identity(root, 'owner', high, p.actor.actorId), k, change],
      ] as const)
        expect(await (await open(pool, who, other)).thread.archive(request)).toMatchObject({
          httpStatus: 409,
          error: { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' },
        });
      for (const table of ['audit', 'outbox', 'sync_mutations'])
        expect((await pool.query('SELECT FROM wb30_' + table)).rowCount).toBe(2);
      await expect((await open(pool, p)).thread.archive(change)).rejects.toThrow();
      const existing = await open(pool, p, k);
      const revoke = evaluateRevokeBroadcast(p.revoke, p.local, p);
      expect(revoke).toMatchObject({ ok: true, data: { action: 'revoke_and_clear_screen' } });
      if (revoke.ok) Object.assign(p.local, { lastAppliedRevokeOperationId: revoke.data.appliedRevokeOperationId });
      await expect(existing.thread.archive(change)).rejects.toThrow();
    }));

  it('EVAL-03 same-key race commits once and outbox recovers arbitrary IDs in each actor partition', () =>
    isolated(async (pool, schema) => {
      const root = issuer(),
        p = identity(root);
      const task = job(p, await seed(pool, p), 'start');
      const results = await barrier(schema, task, task);
      expect(results.map((r) => r.result)).toEqual(
        expect.arrayContaining([expect.objectContaining({ replayed: true }), expect.objectContaining({ replayed: false })]),
      );
      const eventId = id(),
        operationId = id();
      for (const actor of [p, identity(root, 'member'), identity()]) {
        const bot = actor === p ? task.botId : await seed(pool, actor);
        const ports = await open(pool, actor, id());
        const event = {
          tenantId: actor.actor.tenantId,
          actorId: actor.actor.actorId,
          eventId,
          operationId,
          seq: 1,
          eventType: 'order.reviewed',
          space: actor.space,
          resourceId: id(),
          revision: 'rev-1',
          dedupeKey: id(),
          payload: { flags: [1, 2], verified: true },
          createdAt: clock.nowIso(),
        };
        const second = { ...event, seq: 2, eventId: id(), dedupeKey: id() };
        expect(await ports.outboxStore.append(second)).toEqual({ inserted: true });
        expect(await ports.outboxStore.append(event)).toEqual({ inserted: true });
        expect(await ports.outboxStore.append(event)).toEqual({ inserted: false });
        for (const conflict of [
          { ...event, dedupeKey: id() },
          { ...event, seq: 3 },
          { ...event, payload: {} },
        ])
          await expect(ports.outboxStore.append(conflict)).rejects.toThrow();
        const read = await cold(schema, { ...job(actor, bot, 'read'), operationId });
        expect(read.events).toEqual([event, second]);
        const physical = digest(JSON.stringify([event.tenantId, event.actorId, operationId]));
        expect(
          (await pool.query(`SELECT event_id,payload_json FROM wb30_outbox WHERE operation_id=$1 AND seq=1`, [physical]))
            .rows,
        ).toEqual([
          { event_id: digest(JSON.stringify([event.tenantId, event.actorId, operationId, 1])), payload_json: event.payload },
        ]);
      }
      expect((await pool.query('SELECT FROM wb30_outbox')).rowCount).toBe(7);
      expect((await pool.query('SELECT FROM wb30_outbox_refs')).rowCount).toBe(7);
      await pool.query(`DELETE FROM wb30_outbox_refs WHERE logical_event_id=$1 AND actor_id=$2`, [eventId, p.actor.actorId]);
      await expect((await open(pool, p)).outboxStore.listByOperation(p.actor.tenantId, operationId)).rejects.toThrow();
    }));

  it('EVAL-05 first turn, append CAS, branch, run stop and exact message read survive restart', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        bot = await seed(pool, p);
      const first = await start(pool, p, bot);
      const c = first.conversationId;
      const reader = await open(pool, p);
      expect(await reader.thread.byId(c, p.space)).toEqual(first.conversation);
      expect(await reader.thread.runById(first.run.runId)).toEqual(first.run);
      const jobs = [job(p, bot, 'append', c), job(p, bot, 'append', c)];
      const results = await barrier(schema, ...jobs);
      expect(results.map((x) => x.result)).toEqual(
        expect.arrayContaining([expect.objectContaining({ httpStatus: 201 }), expect.objectContaining({ httpStatus: 409 })]),
      );
      expect(await append(pool, p, bot, c)).toMatchObject({ httpStatus: 409 });
      expect(await append(pool, p, bot, c, 'rev-2', 'wrong')).toMatchObject({ httpStatus: 409 });
      expect(await append(pool, p, id(), c, 'rev-2')).toMatchObject({ httpStatus: 404 });
      expect(await reader.thread.byId(c, { kind: 'project', projectId: id() })).toBeNull();
      const exact = await reader.thread.getMessageByRef(p.actor, first.message.ref);
      expect(success(exact).text).toBe(first.message.text);
      expect(await reader.thread.getMessageByRef(p.actor, { ...first.message.ref, revision: 'rev-2' })).toMatchObject({
        httpStatus: 404,
      });
      const fork = await open(pool, p, id());
      const command = cmd(p, 'rev-2');
      const branch = {
        branchId: id(),
        tenantId: p.actor.tenantId,
        ownerActorId: p.actor.actorId,
        conversationId: id(),
        parentConversationId: c,
        space: p.space,
        botId: bot,
        label: 'Follow-up',
        sourceRef: { ...first.message.ref, space: { ...p.space } },
        sourceVersion: 'rev-2',
        selectedMessageIds: [first.message.ref.messageId],
        createdAt: clock.nowIso(),
      };
      success(
        await execute(fork, p, command, 'wb30.thread.branch.create', branch, branch.conversationId, 'rev-1', (tx) =>
          fork.thread.saveBranch(branch, command, tx),
        ),
      );
      expect(await reader.thread.byId(branch.conversationId, p.space)).toMatchObject({
        parentConversationId: c,
        messages: [
          { ref: { conversationId: branch.conversationId, messageId: first.run.messageId }, text: first.message.text },
        ],
      });
      const branchKey = 'br_' + digest(JSON.stringify([branch.branchId, branch.conversationId]));
      expect(
        (await pool.query("SELECT entity_id FROM wb30_sync_mutations WHERE committed AND entity_type='wb30_branch'")).rows,
      ).toEqual([{ entity_id: branchKey }]);
      expect((await pool.query('SELECT source_message_id FROM wb30_branches')).rows).toEqual([
        { source_message_id: first.run.messageId },
      ]);
      const stop = await open(pool, p, id());
      const stopped = await stop.thread.stop({ ...cmd(p, 'run-rev-1'), runId: first.run.runId });
      success(stopped);
      const read = await cold(schema, { ...job(p, bot, 'read', c), operationId: first.operationId });
      expect(read.conv?.messages.map((m) => m.seq)).toEqual([1, 2]);
      expect(
        (
          await pool.query(
            "SELECT entity_id,entity_version FROM wb30_sync_mutations WHERE committed AND entity_type='wb30_run'",
          )
        ).rows,
      ).toEqual([{ entity_id: 'run_' + digest(JSON.stringify([c, first.run.runId])), entity_version: '1' }]);
      expect(read.run).toMatchObject({
        state: 'stopped',
        modelRevision: 'modelrev-1',
        stopReceiptId: success(stopped).receipt.receiptId,
      });
      expect(
        (
          await pool.query(
            "SELECT entity_version FROM wb30_sync_mutations WHERE committed AND entity_type='wb30_thread' ORDER BY 1",
          )
        ).rows,
      ).toEqual([{ entity_version: '1' }, { entity_version: '2' }]);
    }));

  it('EVAL-06 materializes only selected rows and cells, rechecking exact messages and knowledge', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        f = await evidence(pool, p);
      const { botId, conversationId, manifest, message } = f;
      const operationId = id();
      success(await f.stage(manifest, operationId));
      const read = await cold(schema, {
        ...job(p, botId, 'read', conversationId),
        operationId,
        contextRevision: manifest.contextRevision,
      });
      expect(read.mutation).toMatchObject({
        entity_type: 'wb30_context',
        entity_version: '1',
        entity_id:
          'ctx_' +
          digest(
            JSON.stringify([p.actor.actorId, botId, 'project:' + p.projectId, conversationId, manifest.contextRevision]),
          ),
      });
      expect(
        (await pool.query("SELECT entity_id FROM wb30_sync_mutations WHERE entity_type='wb30_attachment'")).rows,
      ).toEqual([{ entity_id: 'att_' + digest(JSON.stringify([f.attachmentId])) }]);
      expect(read.material).toMatchObject({
        ok: true,
        data: {
          manifest,
          messages: [{ ref: message.ref, text: message.text }],
          knowledgeItems: [{ knowledgeId: manifest.knowledgeRefs[0]!.knowledgeId }],
          attachmentReadsDelta: 2,
          selectedRowMarkers: ['row', 'one', 'two', 'three'],
        },
      });
      expect(JSON.stringify(read.material)).not.toContain('hidden');
      const { evidence: port } = await open(pool, p);
      expect(await port.latest(p.space, botId, conversationId)).toBe(manifest.contextRevision);
      await pool.query("UPDATE wb30_attachment_rows SET cell_values=ARRAY['changed'] WHERE row_number=1");
      expect(success(await port.materializeContextForExecution(p.actor, manifest)).selectedRowMarkers[0]).toBe('changed');
      await pool.query("UPDATE wb30_bot_knowledge_links SET library_revision='lib-2'");
      expect(await port.materializeContextForExecution(p.actor, manifest)).toMatchObject({ httpStatus: 403 });
      expect(await f.stage({ ...manifest, contextRevision: id() })).toMatchObject({ httpStatus: 403 });
    }));

  it('EVAL-07 invalid selections reject and noTransfer never accesses attachment rows', () =>
    isolated(async (pool) => {
      const root = issuer(),
        p = { ...identity(root), space: { kind: 'personal' } as const };
      const other = { ...identity(root, 'member'), space: p.space };
      await seed(pool, other);
      const f = await evidence(pool, p);
      const { rows, manifest } = f;
      expect(await (await open(pool, other)).evidence.getAttachmentSelection(other.actor, rows)).toMatchObject({
        httpStatus: 403,
      });
      const port = (await open(pool, p)).evidence;
      await pool.query("UPDATE wb30_attachments SET status='processing'");
      expect(await f.stage(manifest)).toMatchObject({ httpStatus: 422 });
      await pool.query("UPDATE wb30_attachments SET status='ready'");
      for (const [query, httpStatus] of [
        [{ ...rows, fileRevision: id() }, 409],
        [{ ...rows, sheet: 'Missing' }, 404],
        [{ ...rows, range: { kind: 'rows', from: 1, to: 3 } }, 400],
      ] as const)
        expect(await port.getAttachmentSelection(p.actor, query)).toMatchObject({ httpStatus });
      expect(await f.stage({ ...manifest, noTransfer: true })).toMatchObject({ httpStatus: 422 });
      expect((await pool.query('SELECT FROM wb30_contexts')).rowCount).toBe(0);
      expect((await pool.query("SELECT FROM wb30_audit WHERE outcome='rejected'")).rowCount).toBe(2);
      // Any attempt to resolve a row, including a SELECT later discarded, must fail.
      await pool.query('ALTER TABLE wb30_attachment_rows RENAME TO inaccessible_rows');
      const empty = { ...manifest, noTransfer: true, selections: [] };
      success(await f.stage(empty));
      expect(success(await port.materializeContextForExecution(p.actor, empty)).attachmentReadsDelta).toBe(0);
      await expect(pool.query("UPDATE wb30_contexts SET selections_json='[{}]'")).rejects.toMatchObject({ code: '23514' });
      await pool.query('DELETE FROM wb30_bot_knowledge_links');
      expect(await port.resolveContextManifest(p.actor, empty)).toMatchObject({ httpStatus: 403 });
    }));

  it('EVAL-08 cold Home decisions hydrate committed receipts, options and actor-local deferrals', () =>
    isolated(async (pool, schema) => {
      const root = issuer(),
        p = identity(root),
        q = identity(root, 'member');
      const bot = await seed(pool, p),
        t = p.actor.tenantId;
      await seed(pool, q);
      const d = await decision(pool, p, bot);
      const d2 = await decision(pool, p, bot);
      const reader = await open(pool, p);
      const args = [t, id(), p.projectId, p.actor.actorId, clock.todayDateString(), clock.timezone];
      await pool.query(
        `INSERT INTO wb30_brief_snapshots(tenant_id,report_id,revision,space_kind,space_project_id,
      owner_actor_id,day,tz,author_id,updated_at) VALUES($1,$2,'rev-1','project',$3,$4,$5,$6,$4,now())`,
        args,
      );
      await pool.query(
        `INSERT INTO wb30_tasks(tenant_id,task_id,title,space_kind,space_project_id,owner_actor_id,revision)
      VALUES($1,$2,'Prepare','project',$3,$4,'rev-1')`,
        args.slice(0, 4),
      );
      await pool.query(
        `INSERT INTO wb30_unread_updates VALUES($1,$2,'project:'||$3,$4,'Review',ARRAY[$4],now())`,
        args.slice(0, 4),
      );
      expect(await reader.home.getBriefForDay(t, clock.todayDateString(), clock.timezone)).toHaveLength(1);
      expect(await reader.home.listUnreadUpdatesByTenant(t)).toHaveLength(1);
      success(
        await (
          await open(pool, p, id())
        ).homeService.setTaskCompletion(p.actor, { ...cmd(p, 'rev-1'), taskId: args[1]!, done: true }),
      );
      expect(await reader.home.listTasksByTenant(t)).toMatchObject([{ version: 2, done: true }]);
      expect(
        (await pool.query("SELECT entity_id,entity_version FROM wb30_sync_mutations WHERE entity_type='wb30_task'")).rows,
      ).toEqual([{ entity_id: args[1], entity_version: '2' }]);
      success(
        await (
          await open(pool, p, id())
        ).homeService.setDecisionDeferral(p.actor, { ...cmd(p), decisionId: d2, deferred: true }),
      );
      const jobs = [p, q].map((who) => ({ ...job(who, bot, 'defer'), decisionId: d }));
      for (const r of await barrier(schema, ...jobs)) expect(r.result).toMatchObject({ ok: true });
      const deferrals = await pool.query(
        `SELECT entity_id,entity_version FROM wb30_sync_mutations WHERE operation_id=ANY($1)`,
        [jobs.map((j) => j.operationId)],
      );
      expect(deferrals.rows).toEqual(
        expect.arrayContaining([p, q].map((who) => ({ entity_id: deferralId(who.actor.actorId, d), entity_version: '1' }))),
      );
      const task = { ...job(p, bot, 'submit'), decisionId: d };
      const [writer] = await barrier(schema, task);
      expect(writer!.result).toMatchObject({ ok: true, data: { clearedDeferralCount: 2, decisionVersion: 2 } });
      const r = await cold(schema, task);
      expect(r.mutation).toMatchObject({ entity_id: d, entity_type: 'wb30_decision', entity_version: '2' });
      const options = ['second', 'first'];
      expect(r.binding).toMatchObject({
        committedDecisionVersion: 2,
        submittedDecisionVersion: 1,
        selectedOptionIds: options,
      });
      expect(r.decision).toMatchObject({
        recordedSelectedOptionIds: options,
        recordedReceipt: { operationId: task.operationId, serverVerified: true },
      });
      expect(r.list).toContainEqual(r.decision);
      expect(r.reconcile).toMatchObject({ data: { status: 'committed', receipt: r.decision!.recordedReceipt } });
      expect((await pool.query('SELECT decision_id FROM wb30_decision_deferrals WHERE deferred')).rows).toEqual([
        { decision_id: d2 },
      ]);
      const reconcile = {
        decisionId: d,
        operationId: task.operationId,
        expectedDecisionVersion: 1,
        expectedSelectedOptionIds: options,
      };
      const wrong = (await open(pool, q)).homeService;
      expect(success(await wrong.reconcileDecisionOperation(q.actor, reconcile))).toMatchObject({ keepLocked: true });
      expect(
        success(
          await reader.homeService.reconcileDecisionOperation(p.actor, {
            ...reconcile,
            expectedSelectedOptionIds: ['wrong'],
          }),
        ),
      ).toMatchObject({ keepLocked: true });
      await pool.query(`UPDATE wb30_home_decisions SET recorded_selected_option_ids=ARRAY['wrong'] WHERE decision_id=$1`, [
        d,
      ]);
      expect((await reader.home.getDecision(t, d))?.recordedReceipt).toBeNull();
      expect(success(await reader.homeService.reconcileDecisionOperation(p.actor, reconcile))).toMatchObject({
        keepLocked: true,
      });
      await pool.query('UPDATE wb30_home_decisions SET recorded_selected_option_ids=$2 WHERE decision_id=$1', [d, options]);
      await pool.query(
        `UPDATE wb30_operations SET receipt_json=jsonb_set(receipt_json,'{serverVerified}','false') WHERE operation_id=$1`,
        [task.operationId],
      );
      expect((await reader.home.listDecisionsByTenant(t)).find((x) => x.decisionId === d)?.recordedReceipt).toBeNull();
      expect(success(await reader.homeService.reconcileDecisionOperation(p.actor, reconcile))).toMatchObject({
        keepLocked: true,
      });
    }));

  it('EVAL-08 persists rejection bindings, preserves exact source reasons and enforces composite ownership', () =>
    isolated(async (pool) => {
      const p = identity(),
        other = identity(),
        bot = await seed(pool, p),
        foreign = await seed(pool, other);
      const d = await decision(pool, p, bot),
        alien = await decision(pool, other, foreign);
      const read = await open(pool, p),
        t = p.actor.tenantId;
      for (const decisionId of [id(), alien, d]) {
        const operationId = id();
        const result = await (
          await open(pool, p, id())
        ).homeService.recordDecisionSubmission(p.actor, {
          ...cmd(p, 'dec-rev-2', operationId),
          decisionId,
          expectedDecisionVersion: 2,
          selectedOptionIds: ['review'],
        });
        expect(result).toMatchObject({ httpStatus: decisionId === d ? 409 : 404 });
        const binding = await read.home.getDecisionOperationBinding(t, p.actor.actorId, operationId);
        expect(binding).toMatchObject({ decisionId, committedDecisionVersion: null });
        expect(await read.auditStore.listByTenant(t, { operationId })).toMatchObject([{ outcome: 'rejected' }]);
        const check = await read.homeService.reconcileDecisionOperation(p.actor, {
          decisionId,
          operationId,
          expectedDecisionVersion: 2,
          expectedSelectedOptionIds: ['review'],
        });
        if (decisionId === d) {
          expect(success(check)).toMatchObject({ status: 'rejected', canResetChallengeAndReconfirm: false });
          for (const code of ['DECISION_RECEIPT_UNVERIFIED', 'OPERATION_PENDING']) {
            await pool.query('UPDATE wb30_operations SET error_code=$1 WHERE tenant_id=$2 AND operation_id=$3', [
              code,
              t,
              operationId,
            ]);
            const unresolved = await read.homeService.reconcileDecisionOperation(p.actor, {
              decisionId,
              operationId,
              expectedDecisionVersion: 2,
              expectedSelectedOptionIds: ['review'],
            });
            expect(success(unresolved)).toMatchObject({ status: 'unknown', keepLocked: true });
          }
        } else expect(check.httpStatus).toBe(404);
      }
      await expect(decision(pool, p, foreign)).rejects.toMatchObject({ code: '23503' });
      for (const sql of ["space_key='project:BAD'", "recorded_selected_option_ids=ARRAY['bad']"])
        await expect(pool.query('UPDATE wb30_home_decisions SET ' + sql)).rejects.toMatchObject({ code: '23514' });
      expect(success(await read.homeService.getDecisionSource(p.actor, d))).toMatchObject({
        reason: 'verified_original_source_missing_for_version',
      });
      const { message } = await start(pool, p, bot);
      const original = {
        tenantId: t,
        decisionId: d,
        decisionVersion: 1,
        originalSource: message.ref,
        authorId: p.actor.actorId,
        createdAt: message.createdAt,
        text: message.text,
        verified: false,
        verifiedAt: null,
      };
      const saveSource = async (values: ReturnType<typeof decisionSourceValues>) => {
        if (!values) throw Error('A real source is required');
        await pool.query(
          `INSERT INTO wb30_decision_sources(tenant_id,decision_id,decision_version,space_kind,space_project_id,
        bot_id,conversation_id,message_id,message_revision,author_id,message_created_at,message_text,verified,verified_at,verification_reason)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          values,
        );
      };
      expect(decisionSourceValues({ ...original, originalSource: null })).toBeNull();
      for (const [change, reason] of [
        [{ isSummaryFallback: true }, 'summary_cannot_masquerade_as_original_request'],
        [{ isolatedSessionIdOnly: id() }, 'isolated_session_id_is_not_verified_source'],
        [{}, 'original_source_not_server_verified'],
      ] as const) {
        await saveSource(decisionSourceValues({ ...original, ...change }));
        expect(success(await read.homeService.getDecisionSource(p.actor, d))).toMatchObject({ reason });
        await pool.query('DELETE FROM wb30_decision_sources WHERE tenant_id=$1', [t]);
      }
      await saveSource(decisionSourceValues({ ...original, verified: true, verifiedAt: clock.nowIso() }));
      expect(success(await read.homeService.getDecisionSource(p.actor, d))).toMatchObject({ status: 'verified' });
    }));
});
