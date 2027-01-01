import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { wb30Ok, wb30Err, type Wb30Space } from '../core/contracts.ts';
import { sha256Hex } from '../core/schema.ts';
import { canonicalBotName, normalizeBotLifecycle, normalizeBotRuntime, wb30SpaceKey } from '../directory/policy.ts';
import type {
  DirectoryStorePort,
  DirectoryBotRecord,
  DirectoryPreviewRecord,
  DirectoryConfigGenerationRequest,
} from '../directory/store.ts';
import { hashedId } from './operations.ts';
import type { Authority } from './repositories.ts';
import {
  epochFromSql,
  epochToSql,
  invariant,
  answer,
  ordered,
  PgUnavailable,
  type Tx,
  projectOf,
  requireOk,
  spaceFrom,
  spaceSchema,
  timestamp,
  type Db,
  type PgScope,
} from './transaction.ts';

// One order for all bot commands, including empty owner pools and absent requests.
type Keys = Partial<
  Record<
    'bot' | 'role' | 'access' | 'model' | 'knowledge' | 'owner' | 'request' | 'conversation',
    readonly (readonly string[])[]
  >
>;
export function lockPlan(keys: Keys) {
  const order = ['bot', 'role', 'access', 'model', 'knowledge', 'owner', 'request', 'conversation'] as const;
  return order.flatMap((domain) => {
    const entries = new Map(keys[domain]?.map((ids) => [JSON.stringify(ids), ids]));
    return ordered([...entries.keys()]).map((k) => ({ domain, ids: entries.get(k)! }));
  });
}

export async function visibleSpaces(scope: PgScope, owner: string, spaces: readonly Wb30Space[]) {
  const visible: Wb30Space[] = [];
  for (const space of spaces) if (await scope.visible(space, owner)) visible.push(space);
  return visible;
}

function directorySpaces(row: { space_kind: unknown; space_project_id: unknown; allowed_spaces_json: unknown }) {
  const spaces = z.array(spaceSchema).parse(row.allowed_spaces_json);
  return spaces.length ? spaces : [spaceFrom(row)];
}

export async function lockBot(db: Db, botId: string, partition?: 'role' | 'access' | 'model' | 'knowledge') {
  const { actor } = db.scope;
  const keys: Keys = { bot: [[botId]] };
  if (partition) keys[partition] = [[botId]];
  for (const { domain, ids } of lockPlan(keys)) await db.lock(domain, ids);
  const {
    rows: [bot],
  } = await db.client.query(
    `SELECT space_kind,space_project_id,owner_actor_id,allowed_spaces_json
    FROM wb30_bots WHERE tenant_id=$1 AND bot_id=$2 AND policy_epoch=$3::bigint FOR UPDATE`,
    [actor.tenantId, botId, String(actor.policyEpoch)],
  );
  if (!bot) return false;
  const target = db.pending?.space;
  // B10 and B12 own their location lists. Their locked rows must also admit this exact target.
  if (target && (partition === 'access' || partition === 'knowledge'))
    return db.scope.visible(target, bot.owner_actor_id);
  const spaces = partition ? [spaceFrom(bot)] : directorySpaces(bot);
  const candidates = target ? spaces.filter((s) => isDeepStrictEqual(s, target)) : spaces;
  return (await visibleSpaces(db.scope, bot.owner_actor_id, candidates)).length > 0;
}

// A void/record-returning frozen store cannot return a Wb30Error. Keep refusals
// separate from SQL failures (which poison the entire transaction in PgScope).
export async function change<T>(scope: PgScope, tx: Tx | undefined, fn: (db: Db) => Promise<T>) {
  const result = await scope.write(tx, (db) => answer(async () => wb30Ok(await fn(db))));
  if (!result.ok && !tx) throw new PgUnavailable();
  return requireOk(result);
}

const config = z.strictObject({
  name: z.string(),
  responsibility: z.string(),
  systemPrompt: z.string(),
  outputFormat: z.string(),
});
const botColumns = `bot_id,tenant_id,owner_actor_id,space_kind,space_project_id,allowed_spaces_json,name,canonical_name,
 responsibility,system_prompt,output_format,lifecycle,runtime,bot_version,bot_revision,permission_revision,model_revision,
 knowledge_revision,policy_epoch,default_model_id,source_mode,source_template_id,source_template_revision,source_preview_id,
 copied_from_bot_id,active_delegation_count,paused_reason,reauthorized_at,created_by_actor_id,created_at,updated_at`;

async function bots(
  db: Db,
  authority: Authority,
  id?: string,
  filter?: { space: Wb30Space; name: string; exclude?: string },
) {
  const { scope, client } = db,
    { tenantId: t, actorId: a } = scope.actor;
  const { rows } = await client.query(
    `SELECT ${botColumns} FROM wb30_bots WHERE tenant_id=$1
    AND (owner_actor_id=$2 OR space_kind='project' OR allowed_spaces_json @> '[{"kind":"project"}]'::jsonb)
    AND ($3::text IS NULL OR bot_id=$3)
    AND ($4::text IS NULL OR (space_kind=$4 AND space_project_id IS NOT DISTINCT FROM $5 AND canonical_name=$6))
    AND bot_id IS DISTINCT FROM $7 ORDER BY updated_at DESC,bot_id`,
    [t, a, id, filter?.space.kind, filter && projectOf(filter.space), filter?.name, filter?.exclude],
  );
  const result: DirectoryBotRecord[] = [];
  for (const r of rows) {
    const space = spaceFrom(r);
    if (epochFromSql(r.policy_epoch, 0) !== scope.actor.policyEpoch) continue;
    const allowed = await visibleSpaces(scope, r.owner_actor_id, directorySpaces(r));
    if (!allowed.length || (filter && !allowed.some((s) => isDeepStrictEqual(s, filter.space)))) continue;
    const { credentials, activeDelegations, grantIds } = await authority.botRelations(t, r.bot_id, db.tx);
    const relations = { credentials, activeDelegations, grantIds };
    invariant(
      relations.activeDelegations.length === r.active_delegation_count && canonicalBotName(r.name) === r.canonical_name,
    );
    if (r.copied_from_bot_id && db.pending?.action === 'wb30.directory.bot.copy' && db.pending.resource === r.bot_id)
      invariant(!credentials.length && !activeDelegations.length && !grantIds.length);
    result.push({
      ...relations,
      botId: r.bot_id,
      tenantId: t,
      ownerActorId: r.owner_actor_id,
      space,
      allowedSpaces: allowed,
      name: r.name,
      canonicalName: r.canonical_name,
      responsibility: r.responsibility,
      systemPrompt: r.system_prompt,
      outputFormat: r.output_format,
      lifecycle: normalizeBotLifecycle(r.lifecycle),
      runtime: normalizeBotRuntime(r.runtime),
      botVersion: r.bot_version,
      botRevision: r.bot_revision,
      permissionRevision: r.permission_revision,
      modelRevision: r.model_revision,
      knowledgeRevision: r.knowledge_revision,
      policyEpoch: epochFromSql(r.policy_epoch, 0),
      defaultModelId: r.default_model_id,
      sourceMode: r.source_mode,
      sourceTemplateId: r.source_template_id,
      sourceTemplateRevision: r.source_template_revision,
      sourcePreviewId: r.source_preview_id,
      copiedFromBotId: r.copied_from_bot_id,
      pausedReason: r.paused_reason,
      reauthorizedAt: timestamp.nullable().parse(r.reauthorized_at),
      createdByActorId: r.created_by_actor_id,
      createdAt: timestamp.parse(r.created_at),
      updatedAt: timestamp.parse(r.updated_at),
    });
  }
  return result;
}

function generation(r: DirectoryPreviewRecord): DirectoryConfigGenerationRequest {
  invariant(r.configGenerationRequested && r.configGenerationRequestId);
  const { tenantId, actorId, operationId, previewId, space, mode, createdAt } = r;
  return { requestId: r.configGenerationRequestId, tenantId, actorId, operationId, previewId, space, mode, createdAt };
}

async function previews(db: Db, id?: string) {
  const { actorId, tenantId } = db.scope.actor;
  const { rows } = await db.client.query(
    `SELECT preview_id,operation_id,space_kind,space_project_id,mode,template_id,
    template_revision,config_json,config_generation_requested,config_generation_request_id,consumed_by_bot_id,created_at
    FROM wb30_bot_previews WHERE tenant_id=$1 AND actor_id=$2 AND ($3::text IS NULL OR preview_id=$3)
    AND ($3::text IS NULL OR expires_at IS NULL OR expires_at>$4) ORDER BY created_at,preview_id`,
    [tenantId, actorId, id, db.scope.clock.nowIso()],
  );
  const items: DirectoryPreviewRecord[] = [];
  for (const r of rows) {
    const space = spaceFrom(r);
    if (await db.scope.visible(space, actorId))
      items.push({
        tenantId,
        actorId,
        space,
        previewId: r.preview_id,
        operationId: r.operation_id,
        mode: r.mode,
        templateId: r.template_id,
        templateRevision: r.template_revision,
        config: config.parse(r.config_json),
        configGenerationRequested: r.config_generation_requested,
        configGenerationRequestId: r.config_generation_request_id,
        consumedByBotId: r.consumed_by_bot_id,
        createdAt: timestamp.parse(r.created_at),
      });
  }
  return items;
}

// Lifecycle and draft edits share botRevision with B09. If a formal
// partition already exists, advance it and preserve the immutable snapshot.
async function advanceRole(db: Db, r: DirectoryBotRecord, oldRevision: string) {
  const op = db.pending;
  invariant(op);
  await db.lock('role', [r.botId]);
  const args = [r.tenantId, r.botId, r.space.kind, projectOf(r.space), r.ownerActorId];
  const {
    rows: [old],
  } = await db.client.query(
    `SELECT bot_revision,name,description,instruction,role_label FROM wb30_bot_roles
    WHERE tenant_id=$1 AND bot_id=$2 AND space_kind=$3 AND space_project_id IS NOT DISTINCT FROM $4 AND owner_actor_id=$5 FOR UPDATE`,
    args,
  );
  if (!old) return;
  if (old.bot_revision !== oldRevision)
    requireOk(wb30Err('REVISION_CONFLICT', 'Role changed.', { currentRevision: old.bot_revision }));
  const draft = op.action.endsWith('.update_draft');
  const values = [
    ...args,
    r.botRevision,
    r.botVersion,
    draft ? r.name : old.name,
    draft ? r.responsibility : old.description,
    draft && r.systemPrompt.trim() ? r.systemPrompt : old.instruction,
    op.actorId,
    r.updatedAt,
  ];
  invariant(
    (
      await db.client.query(
        `UPDATE wb30_bot_roles SET bot_revision=$6,bot_version=$7,name=$8,description=$9,
    instruction=$10,updated_by_actor_id=$11,updated_at=$12 WHERE tenant_id=$1 AND bot_id=$2 AND space_kind=$3 AND
    space_project_id IS NOT DISTINCT FROM $4 AND owner_actor_id=$5 AND bot_revision=$13 AND bot_version=$7::int-1`,
        [...values, oldRevision],
      )
    ).rowCount === 1,
  );
  await db.client.query(
    `INSERT INTO wb30_bot_role_revisions(tenant_id,bot_id,space_kind,space_project_id,bot_revision,version,
    name,description,instruction,actor_id,created_at,role_label,instruction_sha256,change_label,operation_id)
    SELECT tenant_id,bot_id,space_kind,space_project_id,bot_revision,bot_version,name,description,instruction,updated_by_actor_id,
      updated_at,role_label,encode(sha256(convert_to(instruction,'UTF8')),'hex'),$6,$7 FROM wb30_bot_roles
    WHERE tenant_id=$1 AND bot_id=$2 AND space_kind=$3 AND space_project_id IS NOT DISTINCT FROM $4 AND owner_actor_id=$5`,
    [...args, op.action, op.operationId],
  );
}

async function bindNewBot(db: Db, space: Wb30Space, source?: DirectoryBotRecord) {
  const op = db.pending;
  invariant(op?.type === 'wb30_bot');
  if (op.entityId) return;
  const prefix = op.tenantId + ':' + op.actorId + ':' + op.operationId + ':';
  const id = source
    ? 'bot_copy_' + sha256Hex(prefix + source.botId + ':' + wb30SpaceKey(space)).slice(0, 20)
    : 'bot_' + sha256Hex(prefix + wb30SpaceKey(space)).slice(0, 24);
  await db.entity(op.type, id);
  const spaces = [op.space, space];
  const keys = spaces.map((s) => wb30SpaceKey(s));
  await db.lock('policy', ...keys.map((k) => [op.actorId, k]));
  await db.lock('project', ...keys.map((k) => [k]));
  for (const s of spaces) requireOk(await db.checkPolicy(s, true));
  await db.lock('bot', [id], ...(source ? [[source.botId]] : []));
  if (source) {
    const current = await db.client.query(
      `SELECT space_kind,space_project_id,allowed_spaces_json FROM wb30_bots WHERE tenant_id=$1 AND bot_id=$2 AND bot_revision=$3
      AND owner_actor_id=$4 FOR SHARE`,
      [op.tenantId, source.botId, source.botRevision, source.ownerActorId],
    );
    if (
      !current.rowCount ||
      !directorySpaces(current.rows[0]).some((s) => isDeepStrictEqual(s, op.space)) ||
      !(await db.scope.visible(op.space, source.ownerActorId))
    )
      requireOk(wb30Err('REVISION_CONFLICT', 'Copy source changed.'));
  }
}

export function directoryStore(scope: PgScope, authority: Authority): DirectoryStorePort {
  const { tenantId, actorId } = scope.actor;
  const sources = new WeakMap<Db, DirectoryBotRecord>();
  const templates = async (db: Db, t: string, id?: string) => {
    if (t !== tenantId) return [];
    const { rows } = await db.client.query(
      `SELECT template_id,template_revision,name,summary,system_prompt,output_format
      FROM wb30_bot_templates g WHERE (tenant_id=$1 OR (tenant_id='*' AND NOT EXISTS
      (SELECT FROM wb30_bot_templates l WHERE l.tenant_id=$1 AND (l.template_id=g.template_id OR
        ($2::text IS NULL AND lower(trim(l.name))=lower(trim(g.name)))))))
      AND ($2::text IS NULL OR template_id=$2) ORDER BY template_id ${db.pending ? 'FOR SHARE' : ''}`,
      [t, id],
    );
    return rows.map((r) => ({
      templateId: r.template_id,
      templateRevision: r.template_revision,
      name: r.name,
      summary: r.summary,
      systemPrompt: r.system_prompt,
      outputFormat: r.output_format,
    }));
  };
  return {
    listBotsByTenant: (t, tx) => scope.read(tx, async (db) => (t === tenantId ? bots(db, authority) : [])),
    getBot: (t, b, tx) =>
      scope.read(tx, async (db) => {
        if (t !== tenantId) return null;
        const op = db.pending;
        if (op?.type === 'wb30_bot' && !op.entityId && !op.action.endsWith('.copy')) {
          await db.entity(op.type, b);
          if (!(await db.checkPolicy(op.space, true)).ok || !(await lockBot(db, b))) return null;
        }
        const row = (await bots(db, authority, b))[0] ?? null;
        if (row && op?.action === 'wb30.directory.bot.copy' && !op.entityId) sources.set(db, row);
        return row;
      }),
    findBotByCanonicalNameInSpace: (t, space, owner, name, exclude, tx) =>
      scope.read(tx, async (db) => {
        if (t !== tenantId || !(await scope.visible(space, owner))) return null;
        if (db.pending?.type === 'wb30_bot' && !db.pending.entityId) await bindNewBot(db, space, sources.get(db));
        return (await bots(db, authority, undefined, { space, name, exclude }))[0] ?? null;
      }),
    saveBot: (r, tx) =>
      change(scope, tx, async (db) => {
        const op = db.pending;
        invariant(
          op?.type === 'wb30_bot' &&
            op.resource === r.botId &&
            r.tenantId === tenantId &&
            r.policyEpoch === scope.actor.policyEpoch &&
            r.canonicalName === canonicalBotName(r.name) &&
            r.botRevision === 'botrev-' + r.botVersion &&
            (await scope.visible(op.action.endsWith('.copy') ? r.space : op.space, r.ownerActorId)),
        );
        const insert = op.action.endsWith('.copy') || op.action.endsWith('.create');
        if (insert)
          invariant(
            r.ownerActorId === actorId &&
              r.botVersion === 1 &&
              !r.activeDelegations.length &&
              !r.credentials.length &&
              !r.grantIds.length,
          );
        const values = [
          r.botId,
          tenantId,
          r.ownerActorId,
          r.space.kind,
          projectOf(r.space),
          JSON.stringify(r.allowedSpaces),
          r.name,
          r.canonicalName,
          r.responsibility,
          r.systemPrompt,
          r.outputFormat,
          r.lifecycle,
          r.runtime,
          r.botVersion,
          r.botRevision,
          r.permissionRevision,
          r.modelRevision,
          r.knowledgeRevision,
          epochToSql(r.policyEpoch, 0),
          r.defaultModelId,
          r.sourceMode,
          r.sourceTemplateId,
          r.sourceTemplateRevision,
          r.sourcePreviewId,
          r.copiedFromBotId,
          r.activeDelegations.length,
          r.pausedReason,
          r.reauthorizedAt,
          r.createdByActorId,
          r.createdAt,
          r.updatedAt,
        ];
        await db.client.query('SAVEPOINT directory_name');
        try {
          const result = insert
            ? await db.client.query(
                `INSERT INTO wb30_bots(${botColumns})
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::bigint,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31)`,
                values,
              )
            : await db.client.query(
                `UPDATE wb30_bots SET name=$6,canonical_name=$7,responsibility=$8,system_prompt=$9,output_format=$10,
          lifecycle=$11,bot_version=$12,bot_revision=$13,active_delegation_count=$14,paused_reason=$15,reauthorized_at=$16,updated_at=$17
          WHERE bot_id=$1 AND tenant_id=$2 AND owner_actor_id=$3 AND space_kind=$4 AND space_project_id IS NOT DISTINCT FROM $5
          AND bot_version=$12::int-1 AND bot_revision=$18`,
                [
                  ...values.slice(0, 5),
                  ...values.slice(6, 12),
                  r.botVersion,
                  r.botRevision,
                  r.activeDelegations.length,
                  r.pausedReason,
                  r.reauthorizedAt,
                  r.updatedAt,
                  'botrev-' + (r.botVersion - 1),
                ],
              );
          if (!result.rowCount) requireOk(wb30Err('REVISION_CONFLICT', 'Bot changed.'));
        } catch (error) {
          const duplicate = z.object({
            code: z.literal('23505'),
            constraint: z.enum(['wb30_bots_personal_name_uniq', 'wb30_bots_project_name_uniq']),
          });
          if (!duplicate.safeParse(error).success) throw error;
          await db.client.query('ROLLBACK TO SAVEPOINT directory_name');
          requireOk(wb30Err('REVISION_CONFLICT', 'Bot name already in use.'));
        }
        await db.client.query('RELEASE SAVEPOINT directory_name');
        if (!insert) await advanceRole(db, r, 'botrev-' + (r.botVersion - 1));
        op.changed = true;
        op.resultRevision = r.botRevision;
        return r;
      }),
    listTemplates: (t, tx) => scope.read(tx, (db) => templates(db, t)),
    getTemplate: (t, id, tx) => scope.read(tx, async (db) => (await templates(db, t, id))[0] ?? null),
    getPreview: (t, id, tx) =>
      scope.read(tx, async (db) => {
        if (t !== tenantId) return null;
        if (db.pending?.action === 'wb30.directory.bot.create' && !db.pending.entityId)
          await bindNewBot(db, db.pending.space);
        return (await previews(db, id))[0] ?? null;
      }),
    savePreview: (r, tx) =>
      change(scope, tx, async (db) => {
        invariant(
          r.tenantId === tenantId &&
            r.actorId === actorId &&
            db.pending &&
            isDeepStrictEqual(r.space, db.pending.space),
        );
        const args = [tenantId, actorId, r.previewId, r.operationId, r.space.kind, projectOf(r.space)];
        if (r.consumedByBotId) {
          invariant(db.pending.type === 'wb30_bot' && db.pending.resource === r.consumedByBotId && db.pending.changed);
          const result = await db.client.query(
            `UPDATE wb30_bot_previews SET consumed_by_bot_id=$7 WHERE tenant_id=$1 AND actor_id=$2
          AND preview_id=$3 AND operation_id=$4 AND space_kind=$5 AND space_project_id IS NOT DISTINCT FROM $6 AND consumed_by_bot_id IS NULL`,
            [...args, r.consumedByBotId],
          );
          if (!result.rowCount) requireOk(wb30Err('REVISION_CONFLICT', 'Preview already consumed.'));
        } else {
          const op = await db.entity('wb30_preview', r.previewId, hashedId('pre', actorId, r.previewId));
          invariant(
            op.operationId === r.operationId && r.configGenerationRequested === (r.configGenerationRequestId !== null),
          );
          requireOk(await db.checkPolicy(r.space, true));
          await db.client.query(
            `INSERT INTO wb30_bot_previews(tenant_id,actor_id,preview_id,operation_id,space_kind,space_project_id,
         mode,template_id,template_revision,config_json,config_generation_requested,config_generation_request_id,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [
              ...args,
              r.mode,
              r.templateId,
              r.templateRevision,
              config.parse(r.config),
              r.configGenerationRequested,
              r.configGenerationRequestId,
              r.createdAt,
            ],
          );
          op.changed = true;
          op.resultRevision = 'prevrev-1';
        }
        return r;
      }),
    recordConfigGenerationRequest: (r, tx) =>
      change(scope, tx, async (db) => {
        const preview = (await previews(db, r.previewId))[0];
        invariant(preview && isDeepStrictEqual(generation(preview), r));
      }),
    listConfigGenerationRequests: (t) =>
      scope.read(undefined, async (db) =>
        t === tenantId ? (await previews(db)).filter((r) => r.configGenerationRequested).map(generation) : [],
      ),
    listConversationsForBot: (t, b, tx) =>
      scope.read(tx, async (db) => {
        if (t !== tenantId || !(await bots(db, authority, b)).length) return [];
        const { rows } = await db.client.query(
          `SELECT conversation_id,owner_actor_id,space_kind,space_project_id,title,updated_at
        FROM wb30_conversations WHERE tenant_id=$1 AND bot_id=$2 AND (space_kind='project' OR owner_actor_id=$3) ORDER BY updated_at DESC`,
          [t, b, actorId],
        );
        const result = [];
        for (const r of rows) {
          const space = spaceFrom(r);
          if (await scope.visible(space, r.owner_actor_id))
            result.push({
              tenantId: t,
              botId: b,
              actorId: r.owner_actor_id,
              space,
              conversationId: r.conversation_id,
              title: r.title,
              updatedAt: timestamp.parse(r.updated_at),
            });
        }
        return result;
      }),
    listWorkForBot: (t, b, tx) =>
      scope.read(tx, async (db) => {
        if (t !== tenantId || !(await bots(db, authority, b)).length) return [];
        const result = [];
        for (const item of await authority.work(t, b, db.tx))
          if (item.tenantId === t && item.botId === b && (await scope.visible(item.space, item.actorId)))
            result.push(item);
        return result;
      }),
  } satisfies DirectoryStorePort;
}
