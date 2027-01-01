import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { evaluateRevokeBroadcast } from '../../src/cloud-protocol';
import {
  executeIdempotentCommand,
  lookupOperation,
} from '../../packages/plane1-cockpit-runtime/src/wb30/core/idempotency.ts';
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
  const stage = async (input: ContextManifestSnapshot, operationId = id(), member = p, expected: string | null = null) => {
    const next = await open(pool, member, id());
    const command = cmd(member, expected, operationId);
    return execute(
      next,
      member,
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

  it('EVAL-02 frozen Home and raw commands return structured binding conflicts, even on an advanced epoch', () =>
    isolated(async (pool) => {
      const root = issuer(),
        p = identity(root),
        key = id(),
        taskId = id();
      const { tenantId, actorId } = p.actor;
      await seed(pool, p);
      await pool.query(
        `INSERT INTO wb30_tasks(tenant_id,task_id,title,space_kind,space_project_id,owner_actor_id,revision)
        VALUES($1,$2,'Prepare','project',$3,$4,'rev-1')`,
        [tenantId, taskId, p.projectId, actorId],
      );
      const request = { ...cmd(p, 'rev-1'), taskId, done: true };
      const home = (await open(pool, p, key)).homeService;
      const first = success(await home.setTaskCompletion(p.actor, request));
      expect(await home.setTaskCompletion(p.actor, request)).toMatchObject({ ok: true, replayed: true, data: first });
      const differentIssuer = identity(
        { ...issuer(), tenantId, projectId: p.projectId },
        'owner',
        high,
        actorId,
        p.session.deviceId,
      );
      const advancedControl = identity(root, 'owner', high, actorId, p.session.deviceId, high + 1);
      const mismatch = { ok: false, httpStatus: 409, error: { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' } };
      const check = async (who: Identity, k: string, input: typeof request) => {
        const ports = await open(pool, who, k);
        await expect(ports.homeService.setTaskCompletion(who.actor, input)).resolves.toMatchObject(mismatch);
        const { taskId, done, ...command } = input;
        await expect(
          executeIdempotentCommand({
            ...ports,
            actor: who.actor,
            clock,
            action: 'wb30.home.task.completion',
            cmd: command,
            payload: { taskId, done },
            execute: async () => {
              throw Error('Rejected replay reached the business write');
            },
          }),
        ).resolves.toMatchObject(mismatch);
      };
      await check(p, id(), request);
      await check(p, key, { ...request, operationId: id() });
      await check(p, key, { ...request, done: false });
      await check(identity(root, 'owner', high, actorId), key, request);
      await check(differentIssuer, key, request);
      await check(advancedControl, key, request);
      await check(identity(root, 'owner', high, actorId, p.session.deviceId, high - 1), key, request);
      const foreignRead = await open(pool, differentIssuer);
      expect(
        success(
          await lookupOperation({
            ...foreignRead,
            actor: differentIssuer.actor,
            operationId: request.operationId,
            clock,
          }),
        ),
      ).toMatchObject({ state: 'unknown' });
      // Keep the original command hash identical. Only the signed session policy and current grants advance.
      for (const table of ['subject_policies', 'project_policies'])
        await pool.query('UPDATE wb30_' + table + ' SET policy_epoch=policy_epoch+1');
      await check(identity(root, 'owner', high + 1, actorId, p.session.deviceId, high), key, request);
      expect((await pool.query('SELECT outcome FROM wb30_audit')).rows).toEqual([{ outcome: 'committed' }]);
      await expect(home.setTaskCompletion(p.actor, request)).resolves.toMatchObject({
        ok: false,
        httpStatus: 403,
        error: { code: 'FORBIDDEN' },
      });
      expect((await pool.query('SELECT outcome,error_code FROM wb30_audit ORDER BY outcome')).rows).toEqual([
        { outcome: 'committed', error_code: null },
        { outcome: 'denied', error_code: 'FORBIDDEN' },
      ]);
      for (const table of ['operations', 'sync_mutations', 'outbox', 'outbox_refs'])
        expect((await pool.query('SELECT FROM wb30_' + table)).rowCount, table).toBe(1);
      expect((await pool.query('SELECT version,done FROM wb30_tasks')).rows).toEqual([{ version: 2, done: true }]);
    }));

  it('EVAL-02 denies a stale global policy in the frozen Home task and decision paths', () =>
    isolated(async (pool) => {
      const p = identity(),
        bot = await seed(pool, p);
      const decisionId = await decision(pool, p, bot);
      await pool.query(
        `INSERT INTO wb30_subject_policies(tenant_id,actor_id,space_key,tool_modes,policy_epoch)
        VALUES($1,$2,NULL,'{}',$3)`,
        [p.actor.tenantId, p.actor.actorId, high + 1],
      );
      const denied = { ok: false, httpStatus: 403, error: { code: 'FORBIDDEN' } };
      const task = await open(pool, p, id());
      const command = cmd(p, 'rev-1'),
        payload = { taskId: id(), done: true };
      await expect(task.homeService.setTaskCompletion(p.actor, { ...command, ...payload })).resolves.toMatchObject(denied);
      await expect(
        executeIdempotentCommand({
          ...task,
          actor: p.actor,
          clock,
          action: 'wb30.home.task.completion',
          cmd: command,
          payload,
          execute: async () => {
            throw Error('Stale policy reached the business write');
          },
        }),
      ).resolves.toMatchObject(denied);
      const decisions = (await open(pool, p, id())).homeService;
      await expect(
        decisions.recordDecisionSubmission(p.actor, {
          ...cmd(p, 'dec-rev-1'),
          decisionId,
          expectedDecisionVersion: 1,
          selectedOptionIds: ['review'],
        }),
      ).resolves.toMatchObject(denied);
      expect((await pool.query('SELECT decision_version FROM wb30_home_decisions')).rows).toEqual([{ decision_version: 1 }]);
      for (const table of ['operations', 'sync_mutations', 'decision_bindings', 'outbox'])
        expect((await pool.query('SELECT FROM wb30_' + table)).rowCount).toBe(0);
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

  it('EVAL-05 nested branches project selected ancestor and parent messages in order with exact child refs', () =>
    isolated(async (pool, schema) => {
      const root = issuer(),
        p = identity(root),
        q = identity(root, 'member');
      const bot = await seed(pool, p);
      await seed(pool, q);
      const first = await start(pool, p, bot);
      const c0 = first.conversationId;
      success(await append(pool, p, bot, c0));
      const reader = (await open(pool, q)).thread;
      const [excluded, inherited] = (await reader.byId(c0, p.space))!.messages;
      const fork = async (source: typeof first.message, ids: string[], parentRevision: string) => {
        const ports = await open(pool, q, id()),
          command = cmd(q, parentRevision);
        const branch = {
          tenantId: q.actor.tenantId,
          ownerActorId: q.actor.actorId,
          branchId: id(),
          conversationId: id(),
          parentConversationId: source.ref.conversationId,
          botId: bot,
          space: q.space,
          label: 'Follow-up',
          sourceRef: { ...source.ref, space: { ...q.space } },
          sourceVersion: parentRevision,
          selectedMessageIds: ids,
          createdAt: clock.nowIso(),
        };
        const result = await execute(
          ports,
          q,
          command,
          'wb30.thread.branch.create',
          branch,
          branch.conversationId,
          'rev-1',
          (tx) => ports.thread.saveBranch(branch, command, tx),
        );
        return { result, id: branch.conversationId };
      };
      const m = inherited!.ref.messageId;
      const c1 = await fork(inherited!, [m], 'rev-2');
      success(c1.result);
      success(await append(pool, q, bot, c1.id));
      const [projected, local] = (await reader.byId(c1.id, q.space))!.messages;
      expect(projected!.ref).toMatchObject({ revision: 'rev-1', conversationId: c1.id, messageId: m });
      const localId = local!.ref.messageId;
      const c2 = await fork(projected!, [localId, m], 'rev-2');
      success(c2.result);
      const history = (await cold(schema, job(q, bot, 'read', c2.id))).conv!.messages;
      const ref = { ...projected!.ref, conversationId: c2.id };
      expect(history).toMatchObject([
        { seq: 1, ref, authorId: p.actor.actorId, text: inherited!.text },
        { seq: 2, ref: { conversationId: c2.id, messageId: localId, revision: 'rev-1' }, authorId: q.actor.actorId },
      ]);
      expect(success(await reader.getMessageByRef(q.actor, ref))).toMatchObject({ ref, text: inherited!.text });
      const read = (messageIds: string[]) => reader.getMessagesByIds(q.actor, { ...ref, messageIds });
      expect(success(await read([localId, m])).map((x) => x.ref.messageId)).toEqual([localId, m]);
      expect(await read([excluded!.ref.messageId])).toMatchObject({ httpStatus: 404 });
      expect((await fork(history[0]!, [m, excluded!.ref.messageId], 'rev-1')).result).toMatchObject({ httpStatus: 404 });
      expect((await pool.query('SELECT FROM wb30_messages')).rowCount).toBe(3);
      // A corrupt descendant selection must not resurrect a message omitted by an intermediate branch.
      await pool.query(
        `UPDATE wb30_branches SET selected_message_ids_json=selected_message_ids_json||to_jsonb($1::text)
        WHERE conversation_id=$2`,
        [excluded!.ref.messageId, c2.id],
      );
      expect(await read([excluded!.ref.messageId])).toMatchObject({ httpStatus: 404 });
      await pool.query('UPDATE wb30_conversations SET space_project_id=$1 WHERE conversation_id=$2', [id(), c0]);
      expect(await read([m])).toMatchObject({ httpStatus: 404 });
      // Corrupt both parent pointers, creating a C2 -> C1 -> C2 cycle.
      for (const table of ['conversations', 'branches'])
        await pool.query('UPDATE wb30_' + table + ' SET parent_conversation_id=$1 WHERE conversation_id=$2', [c2.id, c1.id]);
      expect(await read([m])).toMatchObject({ httpStatus: 404 });
    }));

  it('EVAL-06 shares a project context CAS head across authorized members and rechecks access', () =>
    isolated(async (pool) => {
      const root = issuer(),
        p = identity(root),
        q = identity(root, 'member');
      await seed(pool, q);
      const f = await evidence(pool, p),
        { manifest, botId, conversationId } = f;
      success(await f.stage(manifest));
      const member = (await open(pool, q)).evidence;
      expect(await member.latest(q.space, botId, conversationId)).toEqual(manifest.contextRevision);
      expect(success(await member.resolveContextManifest(q.actor, manifest))).toEqual(manifest);
      expect(success(await member.materializeContextForExecution(q.actor, manifest))).toMatchObject({
        manifest,
        selectedRowMarkers: ['row', 'one', 'two', 'three'],
        messages: [{ ref: f.message.ref }],
      });
      const next = { ...manifest, contextRevision: id(), createdAt: clock.nowIso() };
      success(await f.stage(next, id(), q, manifest.contextRevision));
      expect(await (await open(pool, p)).evidence.latest(p.space, botId, conversationId)).toBe(next.contextRevision);
      expect(await f.stage({ ...next, contextRevision: id() }, id(), p, manifest.contextRevision)).toMatchObject({
        httpStatus: 409,
        error: { code: 'REVISION_CONFLICT', currentRevision: next.contextRevision },
      });
      await pool.query("UPDATE users SET allowed_project_ids='[]' WHERE id=$1", [q.actor.actorId]);
      expect(await member.latest(q.space, botId, conversationId)).toBeNull();
      expect(await member.resolveContextManifest(q.actor, manifest)).toMatchObject({ httpStatus: 403 });
      expect(await member.materializeContextForExecution(q.actor, next)).toMatchObject({ httpStatus: 403 });
      expect(await f.stage({ ...next, contextRevision: id() }, id(), q, next.contextRevision)).toMatchObject({
        httpStatus: 403,
      });
      expect((await pool.query('SELECT FROM wb30_contexts')).rowCount).toBe(2);
    }));

  it('EVAL-06 keeps personal context heads and manifests private even within the same tenant', () =>
    isolated(async (pool) => {
      const root = issuer(),
        p = { ...identity(root), space: { kind: 'personal' } as const };
      const other = { ...identity(root, 'member'), space: p.space };
      await seed(pool, other);
      const f = await evidence(pool, p);
      success(await f.stage(f.manifest));
      const reader = (await open(pool, other)).evidence;
      expect(await reader.latest(other.space, f.botId, f.conversationId)).toBeNull();
      expect(await reader.resolveContextManifest(other.actor, f.manifest)).toMatchObject({ httpStatus: 404 });
      expect(await reader.materializeContextForExecution(other.actor, f.manifest)).toMatchObject({ httpStatus: 404 });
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

  it('EVAL-08 Home counts other members’ project updates but excludes private and revoked spaces', () =>
    isolated(async (pool) => {
      const root = issuer(),
        p = identity(root),
        q = identity(root, 'member');
      await seed(pool, p);
      await seed(pool, q);
      const t = p.actor.tenantId,
        shared = id();
      for (const [update, space] of [
        [shared, 'project:' + p.projectId],
        [id(), 'personal'],
        [id(), 'project:' + id()],
      ])
        await pool.query(`INSERT INTO wb30_unread_updates VALUES($1,$2,$3,$4,'Review',ARRAY[$4,$5],now())`, [
          t,
          update,
          space,
          p.actor.actorId,
          q.actor.actorId,
        ]);
      const { home, homeService } = await open(pool, q);
      expect(await home.listUnreadUpdatesByTenant(t)).toMatchObject([{ updateId: shared, ownerActorId: p.actor.actorId }]);
      expect(success(await homeService.getHome(q.actor)).unreadCount).toBe(1);
      await pool.query("UPDATE users SET allowed_project_ids='[]' WHERE id=$1", [q.actor.actorId]);
      expect(await home.listUnreadUpdatesByTenant(t)).toEqual([]);
      expect(success(await homeService.getHome(q.actor)).unreadCount).toBe(0);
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
      const otherIssuer = identity(
        { ...issuer(), tenantId: t, projectId: p.projectId },
        'owner',
        high,
        p.actor.actorId,
        p.session.deviceId,
      );
      const foreign = (await open(pool, otherIssuer)).homeService;
      expect(success(await foreign.reconcileDecisionOperation(otherIssuer.actor, reconcile))).toMatchObject({
        status: 'unknown',
        keepLocked: true,
      });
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
        [
          { isSummaryFallback: true, text: 'Summary of an order awaiting review' },
          'summary_cannot_masquerade_as_original_request',
        ],
        [
          { isolatedSessionIdOnly: id(), originalSource: { ...message.ref, messageId: id() } },
          'isolated_session_id_is_not_verified_source',
        ],
        [{}, 'original_source_not_server_verified'],
      ] as const) {
        await saveSource(decisionSourceValues({ ...original, ...change }));
        const source = await read.home.getDecisionSource(t, d, 1);
        expect(source).toMatchObject({ verified: false, verifiedAt: null, verificationReason: reason });
        if ('isSummaryFallback' in change) expect(source).toMatchObject({ isSummaryFallback: true, text: change.text });
        expect(success(await read.homeService.getDecisionSource(p.actor, d))).toMatchObject({ reason });
        await pool.query('DELETE FROM wb30_decision_sources WHERE tenant_id=$1', [t]);
      }
      await saveSource(decisionSourceValues({ ...original, verified: true, verifiedAt: clock.nowIso() }));
      expect(success(await read.homeService.getDecisionSource(p.actor, d))).toMatchObject({ status: 'verified' });
      await pool.query("UPDATE wb30_messages SET text_body='Changed after verification' WHERE message_id=$1", [
        message.ref.messageId,
      ]);
      expect(await read.home.getDecisionSource(t, d, 1)).toBeNull();
      expect(success(await read.homeService.getDecisionSource(p.actor, d))).toMatchObject({ status: 'unavailable' });
    }));
});
