import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { wb30Err, wb30Ok, type Wb30Cmd, type Wb30Result, type Wb30Space } from '../core/contracts.ts';
import { sha256Hex } from '../core/schema.ts';
import type { ThreadReadPort, ThreadMessageSnapshot } from '../core/ports.ts';
import type { Wb30ThreadSnapshot } from '../thread/service.ts';
import { command, hashedId, type Infrastructure } from './operations.ts';
import {
  answer,
  businessEffect,
  epochFromSql,
  identifier,
  invariant,
  ordered,
  projectOf,
  refSchema,
  spaceFrom,
  timestamp,
  type Db,
  type PgScope,
  type Tx,
} from './transaction.ts';

export type Change = Wb30Cmd & Readonly<{ conversationId: string; expectedRevision: string }>;
export type Head = Readonly<{ conversationId: string; revision: string; archivedAt: string | null }>;
type Conv = Wb30ThreadSnapshot['conversations'][number];
type Message = Conv['messages'][number];
type Run = Wb30ThreadSnapshot['runs'][number];
type Turn = Readonly<{ message: Message; run: Run }>;
type Branch = Wb30ThreadSnapshot['branches'][number];

const spaceColumns = { space_kind: z.string(), space_project_id: z.string().nullable() };
const base = {
  ...spaceColumns,
  conversation_id: identifier,
  tenant_id: z.string(),
  owner_actor_id: z.string(),
  bot_id: identifier,
  bot_revision: identifier,
  model_revision: identifier,
  revision: identifier,
  version_seq: z.int().positive(),
  updated_at: timestamp,
};
const conversation = z.object({
  ...base,
  title: z.string(),
  parent_conversation_id: identifier.nullable(),
  created_at: timestamp,
  archived_at: timestamp.nullable(),
});
const message = z.object({
  message_id: identifier,
  revision: identifier,
  seq: z.int().positive(),
  role: z.enum(['user', 'assistant', 'system']),
  author_id: identifier,
  text_body: z.string(),
  created_at: timestamp,
  request_id: identifier.nullable(),
  run_id: identifier.nullable(),
  source_link_key: z.string().nullable(),
  source_message_id: identifier.nullable(),
  attachment_ids_json: z.array(identifier),
  context_revision: identifier.nullable(),
  quote_refs_json: z.array(z.strictObject({ ref: refSchema, excerpt: z.string() })),
});
const run = z.object({
  ...base,
  run_id: identifier,
  request_id: identifier,
  message_id: identifier,
  message_revision: identifier,
  state: z.enum(['queued', 'running', 'waiting_input', 'stopping', 'stopped', 'stop_failed', 'completed', 'failed']),
  configured_model_id: z.string(),
  actual_execution_channel: z.enum(['offline-stub', 'byok', 'n1x_vllm', 'byos_internal_self_use']),
  actual_model_version: z.string(),
  steps_json: z.array(
    z.strictObject({
      id: identifier,
      title: z.string(),
      detail: z.string().optional(),
      status: z.enum(['pending', 'running', 'done', 'failed']),
      startedAt: z.iso.datetime().optional(),
      endedAt: z.iso.datetime().optional(),
    }),
  ),
  started_at: timestamp,
  ended_at: timestamp.nullable(),
  stop_receipt_id: identifier.nullable(),
  stop_operation_id: identifier.nullable(),
  failure_reason: z.string().nullable(),
  usage_state: z.enum(['pending', 'unavailable', 'confirmed']),
  usage_receipt_id: identifier.nullable(),
  usage_reason: z.string().nullable(),
  input_tokens: z.int().nonnegative().nullable(),
  output_tokens: z.int().nonnegative().nullable(),
  total_tokens: z.int().nonnegative().nullable(),
  cost_cents: z.int().nonnegative().nullable(),
  currency: z.string().nullable(),
});

export function missing() {
  return wb30Err('NOT_FOUND', 'Matter or linked resource unavailable.');
}
export function conflict(currentRevision: string) {
  return wb30Err('REVISION_CONFLICT', 'Matter revision or state changed.', { currentRevision });
}

export async function loadConversation(db: Db, id: string, space: Wb30Space, lock = false) {
  const { actor } = db.scope;
  if (!(await db.scope.visible(space, actor.actorId))) return null;
  if (lock) await db.lock('conversation', [id]);
  const { rows } = await db.client.query(
    `SELECT c.tenant_id,c.owner_actor_id,c.conversation_id,c.space_kind,c.space_project_id,
    c.bot_id,c.bot_revision,c.model_revision,c.revision,c.version_seq,c.title,c.parent_conversation_id,c.created_at,c.updated_at,
    a.archived_at FROM wb30_conversations c LEFT JOIN wb30_thread_archive a USING(tenant_id,conversation_id)
    WHERE c.tenant_id=$1 AND c.conversation_id=$2 AND c.space_kind=$3 AND c.space_project_id IS NOT DISTINCT FROM $4
      AND (c.space_kind='project' OR c.owner_actor_id=$5) ${lock ? 'FOR UPDATE OF c' : ''}`,
    [actor.tenantId, id, space.kind, projectOf(space), actor.actorId],
  );
  return rows.length ? conversation.parse(rows[0]) : null;
}

export async function lockedHead(db: Db, cmd: Change) {
  invariant(db.pending?.operationId === cmd.operationId);
  await db.entity('wb30_thread', cmd.conversationId);
  await db.policy(cmd.space);
  const row = await loadConversation(db, cmd.conversationId, cmd.space, true);
  if (!row) return missing();
  if (row.revision !== cmd.expectedRevision) return conflict(row.revision);
  return wb30Ok({ conversationId: row.conversation_id, revision: row.revision, archivedAt: row.archived_at });
}

export async function advance(db: Db, cmd: Change, archivedAt: string | null, now: string): Promise<Head> {
  const { actor } = db.scope;
  const {
    rows: [next],
  } = await db.client.query<{ revision: string; version_seq: number }>(
    `UPDATE wb30_conversations
    SET revision='rev-' || (version_seq+1),version_seq=version_seq+1,updated_at=$4
    WHERE tenant_id=$1 AND conversation_id=$2 AND revision=$3 AND space_kind=$5
      AND space_project_id IS NOT DISTINCT FROM $6 AND (space_kind='project' OR owner_actor_id=$7)
    RETURNING revision,version_seq`,
    [actor.tenantId, cmd.conversationId, cmd.expectedRevision, now, cmd.space.kind, projectOf(cmd.space), actor.actorId],
  );
  invariant(next && db.pending);
  db.pending.resultRevision = next.revision;
  db.pending.version = next.version_seq;
  db.pending.changed = true;
  return { conversationId: cmd.conversationId, archivedAt, revision: next.revision };
}

async function policy(db: Db, space: Wb30Space, botId: string) {
  await db.policy(space);
  const { actor } = db.scope;
  const params = [actor.tenantId, botId, space.kind, projectOf(space), actor.actorId];
  await db.lock('bot', [botId]);
  const {
    rows: [bot],
  } = await db.client.query<{ bot_revision: string; model_revision: string; policy_epoch: string; default_model_id: string }>(
    `
    SELECT bot_revision,model_revision,policy_epoch,default_model_id FROM wb30_bots WHERE tenant_id=$1 AND bot_id=$2
      AND space_kind=$3 AND space_project_id IS NOT DISTINCT FROM $4 AND (space_kind='project' OR owner_actor_id=$5)
      AND lifecycle='active' AND runtime IN ('idle','running','waiting_human') FOR SHARE`,
    params,
  );
  if (!bot || epochFromSql(bot.policy_epoch, 0) !== actor.policyEpoch) return null;
  await db.lock('role', [botId]);
  const role = await db.client.query(
    `SELECT FROM wb30_bot_roles WHERE tenant_id=$1 AND bot_id=$2 AND space_kind=$3
    AND space_project_id IS NOT DISTINCT FROM $4 AND (space_kind='project' OR owner_actor_id=$5)
    AND bot_revision=$6 AND policy_epoch=$7::bigint FOR SHARE`,
    [...params, bot.bot_revision, bot.policy_epoch],
  );
  await db.lock('access', [botId]);
  const access = await db.client.query(
    `SELECT FROM wb30_bot_access WHERE tenant_id=$1 AND bot_id=$2
    AND policy_epoch=$3::bigint FOR SHARE`,
    [actor.tenantId, botId, bot.policy_epoch],
  );
  await db.lock('model', [botId]);
  const model = await db.client.query(
    `SELECT FROM wb30_bot_models WHERE tenant_id=$1 AND bot_id=$2 AND space_kind=$3
    AND space_project_id IS NOT DISTINCT FROM $4 AND (space_kind='project' OR owner_actor_id=$5)
    AND model_revision=$6 AND policy_epoch=$7::bigint AND default_model_id=$8 AND connection_status='available' FOR SHARE`,
    [...params, bot.model_revision, bot.policy_epoch, bot.default_model_id],
  );
  return role.rowCount && access.rowCount && model.rowCount ? bot : null;
}

async function messages(db: Db, id: string, botId: string, space: Wb30Space): Promise<Message[]> {
  // 0006 gives each message one physical home. Walk the authorized branch chain and
  // require the ID to have been selected on every intervening edge. Older ancestors
  // precede their descendants' local appends, independent of selection input order.
  const { rows } = await db.client.query(
    `WITH RECURSIVE lineage(conversation_id,parent_conversation_id,depth,selected) AS (
      SELECT c.conversation_id,c.parent_conversation_id,0,NULL::jsonb
      FROM wb30_conversations c
      WHERE c.tenant_id=$1 AND c.conversation_id=$2 AND c.bot_id=$3
        AND c.space_kind=$4 AND c.space_project_id IS NOT DISTINCT FROM $5
        AND (c.space_kind='project' OR c.owner_actor_id=$6)
      UNION ALL
      SELECT p.conversation_id,p.parent_conversation_id,l.depth+1,b.selected_message_ids_json
      FROM lineage l JOIN wb30_branches b ON b.conversation_id=l.conversation_id
        AND b.parent_conversation_id=l.parent_conversation_id AND b.tenant_id=$1 AND b.bot_id=$3
        AND b.space_kind=$4 AND b.space_project_id IS NOT DISTINCT FROM $5
        AND (b.space_kind='project' OR b.owner_actor_id=$6)
      JOIN wb30_conversations p ON p.tenant_id=b.tenant_id AND p.conversation_id=b.parent_conversation_id
        AND p.bot_id=b.bot_id AND p.space_kind=b.space_kind AND p.space_project_id IS NOT DISTINCT FROM b.space_project_id
        AND (p.space_kind='project' OR p.owner_actor_id=$6)
    ) CYCLE conversation_id SET cyclic USING path
    SELECT m.message_id,m.revision,m.seq,m.role,m.author_id,m.text_body,m.created_at,m.request_id,m.run_id,m.source_link_key,
      m.source_message_id,m.attachment_ids_json,m.context_revision,m.quote_refs_json,l.depth>0 AS inherited
    FROM lineage l JOIN wb30_messages m ON m.conversation_id=l.conversation_id AND m.tenant_id=$1 AND m.bot_id=$3
      AND m.space_kind=$4 AND m.space_project_id IS NOT DISTINCT FROM $5
    WHERE EXISTS (SELECT FROM lineage WHERE parent_conversation_id IS NULL)
      AND NOT EXISTS (SELECT FROM lineage edge WHERE edge.depth BETWEEN 1 AND l.depth
        AND NOT (edge.selected ? m.message_id))
    ORDER BY l.depth DESC,m.seq`,
    [db.scope.actor.tenantId, id, botId, space.kind, projectOf(space), db.scope.actor.actorId],
  );
  const ids = new Set(rows.map((r) => r.message_id));
  return rows.map((raw, index) => {
    const r = message.parse(raw),
      inherited = raw.inherited === true;
    const keep = !inherited || ids.has(r.source_message_id);
    return {
      ref: { space, botId, conversationId: id, messageId: r.message_id, revision: inherited ? 'rev-1' : r.revision },
      seq: inherited ? index + 1 : r.seq,
      role: r.role,
      authorId: r.author_id,
      text: r.text_body,
      createdAt: r.created_at,
      requestId: r.request_id,
      runId: r.run_id,
      sourceLinkKey: keep ? r.source_link_key : null,
      sourceMessageId: keep ? r.source_message_id : null,
      attachmentIds: r.attachment_ids_json,
      contextRevision: r.context_revision,
      quoteRefs: r.quote_refs_json,
    };
  });
}

async function byId(db: Db, id: string, space: Wb30Space): Promise<Conv | null> {
  const c = await loadConversation(db, id, space);
  if (!c) return null;
  const { rows } = await db.client.query(
    `SELECT a.artifact_id,a.revision,a.title,a.source_message_id,a.target_project_id,a.visibility
    FROM wb30_artifacts a JOIN wb30_messages m ON m.tenant_id=a.tenant_id AND m.message_id=a.source_message_id
    AND m.conversation_id=a.source_conversation_id AND m.revision=a.source_revision AND m.bot_id=a.source_bot_id
    WHERE a.tenant_id=$1 AND a.source_conversation_id=$2 AND a.source_bot_id=$3 AND a.source_space_kind=$4
      AND a.source_space_project_id IS NOT DISTINCT FROM $5 AND (a.visibility<>'private_personal' OR a.created_by=$6)
      ORDER BY a.artifact_id,a.revision`,
    [c.tenant_id, id, c.bot_id, space.kind, projectOf(space), db.scope.actor.actorId],
  );
  const artifactRefs = [];
  for (const row of rows) {
    const visibility = z.enum(['project_members', 'project_admins', 'private_personal']).parse(row.visibility);
    if (visibility === 'project_admins' && db.scope.actor.role !== 'owner') continue;
    if (await db.scope.visible({ kind: 'project', projectId: row.target_project_id }, c.owner_actor_id))
      artifactRefs.push({
        visibility,
        artifactId: row.artifact_id,
        revision: row.revision,
        title: row.title,
        sourceMessageId: row.source_message_id,
        targetProjectId: row.target_project_id,
      });
  }
  return {
    conversationId: id,
    tenantId: c.tenant_id,
    ownerActorId: c.owner_actor_id,
    space,
    botId: c.bot_id,
    botRevision: c.bot_revision,
    modelRevision: c.model_revision,
    revision: c.revision,
    versionSeq: c.version_seq,
    title: c.title,
    parentConversationId: c.parent_conversation_id,
    messages: await messages(db, id, c.bot_id, space),
    artifactRefs,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
}

async function runById(db: Db, id: string, lock = false): Promise<Run | null> {
  const { actor } = db.scope;
  const { rows } = await db.client.query(
    `SELECT r.tenant_id,r.run_id,r.owner_actor_id,r.request_id,r.conversation_id,
    r.message_id,r.space_kind,r.space_project_id,r.bot_id,r.bot_revision,r.model_revision,r.revision,r.version_seq,
    r.state,r.configured_model_id,r.actual_execution_channel,r.actual_model_version,r.steps_json,r.started_at,r.ended_at,
    r.stop_receipt_id,r.stop_operation_id,r.failure_reason,r.usage_state,r.usage_receipt_id,r.usage_reason,r.input_tokens,
    r.output_tokens,r.total_tokens,r.cost_cents,r.currency,r.updated_at,m.revision message_revision FROM wb30_runs r
    JOIN wb30_messages m ON m.tenant_id=r.tenant_id AND m.conversation_id=r.conversation_id AND m.message_id=r.message_id
      AND m.run_id=r.run_id AND m.request_id=r.request_id AND m.bot_id=r.bot_id
    JOIN wb30_conversations c ON c.tenant_id=r.tenant_id AND c.conversation_id=r.conversation_id AND c.bot_id=r.bot_id
      AND c.space_kind=r.space_kind AND c.space_project_id IS NOT DISTINCT FROM r.space_project_id
    WHERE r.tenant_id=$1 AND r.run_id=$2 AND (r.space_kind='project' OR (r.owner_actor_id=$3 AND c.owner_actor_id=$3))
    ${lock ? 'FOR UPDATE OF r' : ''}`,
    [actor.tenantId, id, actor.actorId],
  );
  if (!rows.length) return null;
  const r = run.parse(rows[0]),
    space = spaceFrom(r);
  if (!(await db.scope.visible(space, r.owner_actor_id))) return null;
  const state = r.usage_state;
  const usage: Run['usage'] =
    state === 'confirmed'
      ? {
          state,
          receiptId: identifier.parse(r.usage_receipt_id),
          requestId: r.request_id,
          inputTokens: z.int().parse(r.input_tokens),
          outputTokens: z.int().parse(r.output_tokens),
          totalTokens: z.int().parse(r.total_tokens),
          costCents: r.cost_cents,
          currency: r.currency,
        }
      : { state, reason: z.string().parse(r.usage_reason) };
  return {
    runId: id,
    tenantId: r.tenant_id,
    ownerActorId: r.owner_actor_id,
    requestId: r.request_id,
    conversationId: r.conversation_id,
    messageId: r.message_id,
    space,
    botId: r.bot_id,
    botRevision: r.bot_revision,
    modelRevision: r.model_revision,
    ref: { space, botId: r.bot_id, conversationId: r.conversation_id, messageId: r.message_id, revision: r.message_revision },
    revision: r.revision,
    versionSeq: r.version_seq,
    state: r.state,
    configuredModelId: r.configured_model_id,
    actualExecutionChannel: r.actual_execution_channel,
    actualModelVersion: r.actual_model_version,
    steps: r.steps_json,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    stopReceiptId: r.stop_receipt_id,
    stopOperationId: r.stop_operation_id,
    failureReason: r.failure_reason,
    usage,
    updatedAt: r.updated_at,
  };
}

async function create(db: Db, c: Omit<Conv, 'messages' | 'artifactRefs'>, op: string) {
  await db.client.query(
    `INSERT INTO wb30_conversations(conversation_id,tenant_id,owner_actor_id,space_kind,space_project_id,
    bot_id,bot_revision,model_revision,revision,version_seq,title,parent_conversation_id,created_operation_id,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'rev-1',1,$9,$10,$11,$12,$13)`,
    [
      c.conversationId,
      c.tenantId,
      c.ownerActorId,
      c.space.kind,
      projectOf(c.space),
      c.botId,
      c.botRevision,
      c.modelRevision,
      c.title,
      c.parentConversationId,
      op,
      c.createdAt,
      c.updatedAt,
    ],
  );
}

async function storeTurn(db: Db, { message: m, run: r }: Turn) {
  const { tenantId: t, conversationId: c, botId, space } = r;
  await db.lock('message', [c, m.ref.messageId]);
  await db.lock('run', [c, r.runId]);
  const {
    rows: [row],
  } = await db.client.query<{ next: number }>(
    `SELECT greatest(coalesce(max(seq),0),
    coalesce((SELECT jsonb_array_length(selected_message_ids_json) FROM wb30_branches WHERE tenant_id=$1 AND conversation_id=$2),0))+1 AS next
    FROM wb30_messages WHERE tenant_id=$1 AND conversation_id=$2`,
    [t, c],
  );
  invariant(row);
  await db.client.query(
    `INSERT INTO wb30_messages(message_id,tenant_id,conversation_id,space_kind,space_project_id,bot_id,
    revision,seq,role,author_id,text_body,request_id,run_id,source_link_key,source_message_id,attachment_ids_json,
    context_revision,quote_refs_json,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
    [
      m.ref.messageId,
      t,
      c,
      space.kind,
      projectOf(space),
      botId,
      m.ref.revision,
      row.next,
      m.role,
      m.authorId,
      m.text,
      m.requestId,
      m.runId,
      m.sourceLinkKey,
      m.sourceMessageId,
      JSON.stringify(m.attachmentIds),
      m.contextRevision,
      JSON.stringify(m.quoteRefs),
      m.createdAt,
    ],
  );
  const u = r.usage,
    confirmed = u.state === 'confirmed' ? u : null;
  await db.client.query(
    `INSERT INTO wb30_runs(run_id,tenant_id,owner_actor_id,request_id,conversation_id,message_id,space_kind,
    space_project_id,bot_id,bot_revision,model_revision,revision,version_seq,state,configured_model_id,actual_execution_channel,
    actual_model_version,steps_json,started_at,ended_at,stop_receipt_id,stop_operation_id,failure_reason,usage_state,usage_receipt_id,
    usage_reason,input_tokens,output_tokens,total_tokens,cost_cents,currency,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32)`,
    [
      r.runId,
      t,
      r.ownerActorId,
      r.requestId,
      c,
      r.messageId,
      space.kind,
      projectOf(space),
      botId,
      r.botRevision,
      r.modelRevision,
      r.revision,
      r.versionSeq,
      r.state,
      r.configuredModelId,
      r.actualExecutionChannel,
      r.actualModelVersion,
      JSON.stringify(r.steps),
      r.startedAt,
      r.endedAt,
      r.stopReceiptId,
      r.stopOperationId,
      r.failureReason,
      u.state,
      confirmed?.receiptId ?? null,
      u.state === 'confirmed' ? null : u.reason,
      confirmed?.inputTokens ?? null,
      confirmed?.outputTokens ?? null,
      confirmed?.totalTokens ?? null,
      confirmed?.costCents ?? null,
      confirmed?.currency ?? null,
      r.updatedAt,
    ],
  );
}

async function accept(db: Db, cmd: Wb30Cmd, id: string, next: Turn, first?: Conv): Promise<Wb30Result<Head>> {
  const { run: r, message: m } = next,
    { scope } = db;
  const { actor } = scope;
  if (cmd.expectedPolicyEpoch !== actor.policyEpoch) return wb30Err('REVISION_CONFLICT', 'Policy changed.');
  if ((first && cmd.expectedRevision !== null) || (!first && !cmd.expectedRevision))
    return wb30Err('VALIDATION_ERROR', 'Invalid expected revision.');
  if (
    r.tenantId !== actor.tenantId ||
    r.ownerActorId !== actor.actorId ||
    m.authorId !== actor.actorId ||
    r.conversationId !== id ||
    r.botId !== m.ref.botId ||
    !isDeepStrictEqual(cmd.space, r.space) ||
    !isDeepStrictEqual(r.ref, m.ref) ||
    m.ref.conversationId !== id ||
    !isDeepStrictEqual(m.ref.space, cmd.space)
  )
    return missing();
  if (
    m.requestId !== r.requestId ||
    m.runId !== r.runId ||
    m.ref.messageId !== r.messageId ||
    m.role !== 'user' ||
    (!m.text.trim() && !m.attachmentIds.length) ||
    (r.usage.state === 'confirmed' && r.usage.requestId !== r.requestId)
  )
    return wb30Err('VALIDATION_ERROR', 'Inconsistent accepted turn.');
  const op = await db.entity('wb30_thread', id);
  invariant(
    op.operationId === cmd.operationId &&
      isDeepStrictEqual(op.space, cmd.space) &&
      op.action === (first ? 'wb30.thread.conversation.create' : 'wb30.thread.turn.create'),
  );
  const bot = await policy(db, cmd.space, r.botId);
  if (!bot) return missing();
  const current = await loadConversation(db, id, cmd.space, true);
  if (!first && (!current || current.bot_id !== r.botId)) return missing();
  if (
    bot.bot_revision !== r.botRevision ||
    bot.model_revision !== r.modelRevision ||
    bot.default_model_id !== r.configuredModelId
  )
    return conflict(current?.revision ?? bot.model_revision);
  if (current && (first || current.archived_at || current.revision !== cmd.expectedRevision))
    return conflict(current.revision);
  if (m.ref.revision !== 'rev-' + ((current?.version_seq ?? 0) + 1))
    return wb30Err('VALIDATION_ERROR', 'Invalid message revision.');
  if (first) {
    if (
      first.tenantId !== actor.tenantId ||
      first.ownerActorId !== actor.actorId ||
      first.parentConversationId ||
      first.botId !== r.botId ||
      !isDeepStrictEqual(first.space, r.space) ||
      first.modelRevision !== r.modelRevision ||
      first.botRevision !== r.botRevision ||
      first.versionSeq !== 1 ||
      first.revision !== 'rev-1' ||
      first.messages.length !== 1 ||
      !isDeepStrictEqual(first.messages[0], m) ||
      first.artifactRefs.length
    )
      return wb30Err('VALIDATION_ERROR', 'Invalid initial conversation.');
    await create(db, first, cmd.operationId);
    op.resultRevision = first.revision;
    op.version = 1;
    op.changed = true;
  }
  await storeTurn(db, next);
  if (first) return wb30Ok({ conversationId: id, revision: 'rev-1', archivedAt: null });
  invariant(cmd.expectedRevision);
  return wb30Ok(
    await advance(db, { ...cmd, conversationId: id, expectedRevision: cmd.expectedRevision }, null, scope.clock.nowIso()),
  );
}

async function branch(db: Db, b: Branch, cmd: Wb30Cmd) {
  const { actor } = db.scope;
  if (
    b.tenantId !== actor.tenantId ||
    b.ownerActorId !== actor.actorId ||
    !isDeepStrictEqual(cmd.space, b.space) ||
    b.conversationId === b.parentConversationId ||
    b.sourceRef.conversationId !== b.parentConversationId ||
    b.sourceRef.botId !== b.botId ||
    !isDeepStrictEqual(b.sourceRef.space, b.space)
  )
    return missing();
  const op = await db.entity('wb30_branch', b.conversationId, hashedId('br', b.branchId, b.conversationId));
  invariant(op.operationId === cmd.operationId && isDeepStrictEqual(op.space, cmd.space));
  const bot = await policy(db, b.space, b.botId);
  if (!bot) return missing();
  const keys = ordered([b.parentConversationId, b.conversationId]);
  await db.lock('conversation', ...keys.map((key) => [key]));
  const parent = await loadConversation(db, b.parentConversationId, b.space, true);
  if (!parent || parent.bot_id !== b.botId) return missing();
  if (
    cmd.expectedPolicyEpoch !== actor.policyEpoch ||
    parent.revision !== b.sourceVersion ||
    (cmd.expectedRevision !== null && cmd.expectedRevision !== b.sourceVersion)
  )
    return conflict(parent.revision);
  const history = await messages(db, b.parentConversationId, b.botId, b.space);
  const selected = history.filter((m) => b.selectedMessageIds.includes(m.ref.messageId));
  if (
    !selected.length ||
    selected.length !== b.selectedMessageIds.length ||
    !selected.some((m) => isDeepStrictEqual(m.ref, b.sourceRef))
  )
    return missing();
  await create(
    db,
    {
      ...b,
      botRevision: bot.bot_revision,
      modelRevision: bot.model_revision,
      versionSeq: 1,
      revision: 'rev-1',
      title: b.label,
      updatedAt: b.createdAt,
    },
    cmd.operationId,
  );
  await db.client.query(
    `INSERT INTO wb30_branches(branch_id,tenant_id,owner_actor_id,conversation_id,parent_conversation_id,
    space_kind,space_project_id,bot_id,label,source_message_id,source_revision,source_version,selected_message_ids_json,
    created_operation_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      b.branchId,
      b.tenantId,
      b.ownerActorId,
      b.conversationId,
      b.parentConversationId,
      b.space.kind,
      projectOf(b.space),
      b.botId,
      b.label,
      b.sourceRef.messageId,
      b.sourceRef.revision,
      b.sourceVersion,
      JSON.stringify(selected.map((m) => m.ref.messageId)),
      cmd.operationId,
      b.createdAt,
    ],
  );
  op.resultRevision = 'rev-1';
  op.changed = true;
  return wb30Ok(undefined);
}

export function threadStore(scope: PgScope, ports: Infrastructure) {
  const reads = {
    getMessagesByIds: (actor, input) =>
      answer(() =>
        scope.read(undefined, async (db) => {
          scope.assertActor(actor);
          const { conversationId, space, botId, messageIds } = input;
          const c = await loadConversation(db, conversationId, space);
          if (!c || c.bot_id !== botId) return missing();
          const history = await messages(db, conversationId, botId, space);
          const result: ThreadMessageSnapshot[] = [];
          for (const id of messageIds) {
            const m = history.find((item) => item.ref.messageId === id);
            if (!m) return missing();
            const { ref, role, authorId, text, createdAt, runId, requestId, attachmentIds, sourceLinkKey } = m;
            result.push({ ref, role, authorId, text, createdAt, runId, requestId, attachmentIds, sourceLinkKey });
          }
          return wb30Ok(result);
        }),
      ),
    async getMessageByRef(actor, ref): Promise<Wb30Result<ThreadMessageSnapshot>> {
      const result = await reads.getMessagesByIds(actor, { ...ref, messageIds: [ref.messageId] });
      if (!result.ok) return result;
      const m = result.data[0];
      return m && isDeepStrictEqual(m.ref, ref) ? wb30Ok(m) : missing();
    },
  } satisfies ThreadReadPort;
  return {
    ...reads,
    byId: (id: string, space: Wb30Space, tx?: Tx) => scope.read(tx, (db) => byId(db, id, space)),
    runById: (id: string, tx?: Tx) => scope.read(tx, (db) => runById(db, id)),
    insert: (c: Conv, first: Turn, cmd: Wb30Cmd, tx: Tx) =>
      scope.write(tx, (db) => businessEffect(tx, () => accept(db, cmd, c.conversationId, first, c))),
    append: (cmd: Change, next: Turn, tx: Tx) =>
      scope.write(tx, (db) => businessEffect(tx, () => accept(db, cmd, cmd.conversationId, next))),
    saveBranch: (b: Branch, cmd: Wb30Cmd, tx: Tx) => scope.write(tx, (db) => businessEffect(tx, () => branch(db, b, cmd))),
    stop: (cmd: Wb30Cmd & { runId: string }) =>
      command(scope, ports, cmd, 'wb30.thread.run.stop', { runId: cmd.runId }, cmd.runId, async (db) => {
        const before = await runById(db, cmd.runId);
        if (!before || !isDeepStrictEqual(before.space, cmd.space)) return missing();
        const op = await db.entity('wb30_run', cmd.runId, hashedId('run', before.conversationId, cmd.runId));
        await db.policy(cmd.space);
        if (!(await loadConversation(db, before.conversationId, cmd.space, true))) return missing();
        await db.lock('run', [before.conversationId, cmd.runId]);
        const r = await runById(db, cmd.runId, true);
        if (!r || r.conversationId !== before.conversationId) return missing();
        if (cmd.expectedRevision !== null && cmd.expectedRevision !== r.revision) return conflict(r.revision);
        if (['completed', 'stopped', 'failed'].includes(r.state)) {
          op.changed = true;
          return wb30Ok({ revision: r.revision, state: r.state });
        }
        // Only queued work can be withdrawn locally. An executing job requires an executor observation.
        if (r.state !== 'queued') return wb30Err('CAPABILITY_UNSUPPORTED', 'Executor observation required.');
        const revision = 'run-rev-' + (r.versionSeq + 1);
        const receipt =
          'rcpt_' + sha256Hex([r.tenantId, scope.actor.actorId, cmd.operationId, r.runId, revision].join(':')).slice(0, 24);
        invariant(
          (
            await db.client.query(
              `UPDATE wb30_runs SET state='stopped',version_seq=version_seq+1,
        revision=$4,ended_at=$5,updated_at=$5,stop_receipt_id=$6,stop_operation_id=$7 WHERE tenant_id=$1 AND run_id=$2
        AND revision=$3 AND state='queued' AND conversation_id=$8`,
              [r.tenantId, r.runId, r.revision, revision, scope.clock.nowIso(), receipt, cmd.operationId, r.conversationId],
            )
          ).rowCount === 1,
        );
        op.changed = true;
        return wb30Ok({ revision, state: 'stopped' as const });
      }),
  };
}
