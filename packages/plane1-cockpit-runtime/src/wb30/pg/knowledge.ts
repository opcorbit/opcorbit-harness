import { z } from 'zod';
import { wb30Err, type Wb30Ref, type Wb30Space } from '../core/contracts.ts';
import type { StoredOperationEntry } from '../core/ports.ts';
import {
  sameWb30Space,
  sameWb30Ref,
  type BotKnowledgeLinkRecord,
  type BotPreferenceAuditRecord,
  type KnowledgeBotRecord,
  type KnowledgeStorePort,
  type StoredBotPreferenceRecord,
} from '../knowledge/store.ts';
import { hashedId } from './operations.ts';
import type { Authority } from './repositories.ts';
import { change, lockBot, visibleSpaces } from './directory.ts';
import {
  epochFromSql,
  identifier,
  invariant,
  projectOf,
  refSchema,
  requireOk,
  spaceFrom,
  spaceSchema,
  timestamp,
  type Db,
  type PgScope,
} from './transaction.ts';

type Source = { sourceRef: Wb30Ref; sourceVersion: string };
export function sourceMatches(saved: Source & { state: string }, grant: Source) {
  return (
    saved.state !== 'revoked' &&
    saved.sourceVersion === grant.sourceVersion &&
    sameWb30Ref(saved.sourceRef, grant.sourceRef)
  );
}

async function head(
  db: Db,
  t: string,
  b: string,
  locked?: WeakMap<Db, KnowledgeBotRecord>,
): Promise<KnowledgeBotRecord | null> {
  const { scope } = db;
  if (t !== scope.actor.tenantId || (locked && !(await lockBot(db, b, 'knowledge')))) return null;
  if (locked)
    await db.client.query('SELECT FROM wb30_knowledge_heads WHERE tenant_id=$1 AND bot_id=$2 FOR UPDATE', [t, b]);
  const {
    rows: [r],
  } = await db.client.query(
    `SELECT d.owner_actor_id,d.space_kind,d.space_project_id,d.knowledge_revision,
    d.policy_epoch,d.allowed_spaces_json,d.updated_at,h.allowed_spaces,h.config_actor_ids,h.knowledge_version,h.knowledge_revision head_revision,
    h.policy_epoch head_epoch,h.updated_at head_updated FROM wb30_bots d LEFT JOIN wb30_knowledge_heads h USING(tenant_id,bot_id,owner_actor_id)
    WHERE tenant_id=$1 AND bot_id=$2 AND d.policy_epoch=$3::bigint`,
    [t, b, String(scope.actor.policyEpoch)],
  );
  if (!r) return null;
  const spaces = z.array(spaceSchema).parse(r.allowed_spaces ?? r.allowed_spaces_json);
  const assignedSpaces = spaces.length || r.allowed_spaces !== null ? spaces : [spaceFrom(r)];
  const visible = await visibleSpaces(scope, r.owner_actor_id, assignedSpaces);
  if (!visible.length || (locked && !visible.some((s) => db.pending && sameWb30Space(s, db.pending.space))))
    return null;
  invariant(
    r.knowledge_version === null
      ? r.knowledge_revision === 'kbrev-1'
      : r.knowledge_revision === r.head_revision &&
          r.head_revision === 'kbrev-' + r.knowledge_version &&
          r.head_epoch === r.policy_epoch,
  );
  const bot: KnowledgeBotRecord = {
    tenantId: t,
    botId: b,
    ownerActorId: r.owner_actor_id,
    knowledgeRevision: r.knowledge_revision,
    knowledgeVersion: r.knowledge_version ?? 1,
    policyEpoch: epochFromSql(r.policy_epoch, 0),
    configActorIds: r.config_actor_ids,
    allowedSpaces: visible,
    updatedAt: timestamp.parse(r.head_updated ?? r.updated_at),
  };
  if (locked && bot.configActorIds && !bot.configActorIds.includes(scope.actor.actorId))
    return requireOk(wb30Err('FORBIDDEN', 'Configuration permission required.'));
  // A first write must seed the shared head with every assignment, including other projects.
  locked?.set(db, { ...bot, allowedSpaces: assignedSpaces });
  return bot;
}

function assigned(bot: KnowledgeBotRecord, space: Wb30Space, actor: string) {
  return (
    (space.kind !== 'personal' || bot.ownerActorId === actor) && bot.allowedSpaces.some((s) => sameWb30Space(s, space))
  );
}

const provenance = `scope_kind,scope_project_id,source_space_kind,source_space_project_id,source_bot_id,source_conversation_id,
 source_message_id,source_revision,source_version`;
function provenanceValues(r: Source & { scope: Wb30Space }) {
  const ref = refSchema.parse(r.sourceRef);
  invariant(sameWb30Space(r.scope, ref.space));
  return [
    r.scope.kind,
    projectOf(r.scope),
    ref.space.kind,
    projectOf(ref.space),
    ref.botId,
    ref.conversationId,
    ref.messageId,
    ref.revision,
    r.sourceVersion,
  ];
}
function origin(r: Record<string, unknown>) {
  const scope = spaceFrom({ space_kind: r.scope_kind, space_project_id: r.scope_project_id });
  const space = spaceFrom({ space_kind: r.source_space_kind, space_project_id: r.source_space_project_id });
  invariant(sameWb30Space(scope, space) && r.source_bot_id === r.bot_id);
  return {
    scope,
    sourceVersion: z.string().parse(r.source_version),
    sourceRef: refSchema.parse({
      space,
      botId: r.source_bot_id,
      conversationId: r.source_conversation_id,
      messageId: r.source_message_id,
      revision: r.source_revision,
    }),
  };
}

async function preferences(
  db: Db,
  auth: Authority,
  b?: string,
  id?: string,
  space?: Wb30Space | null,
  internal = false,
) {
  const { actor } = db.scope;
  const { rows } = await db.client.query(
    `SELECT preference_id,bot_id,owner_actor_id,state,${provenance},source_title,excerpt,
    preference_version,revision,knowledge_revision,created_by_actor_id,confirmed_by_actor_id,confirmed_at,revoked_by_actor_id,
    revoked_at,created_at,updated_at FROM wb30_bot_preferences JOIN wb30_preference_titles USING(tenant_id,preference_id)
    WHERE tenant_id=$1 AND ($2::text IS NULL OR bot_id=$2) AND ($3::text IS NULL OR preference_id=$3)
    AND ($4::text IS NULL OR (scope_kind=$4 AND scope_project_id IS NOT DISTINCT FROM $5))
    AND (scope_kind='project' OR owner_actor_id=$6) ORDER BY updated_at DESC,preference_id`,
    [actor.tenantId, b, id, space?.kind, space && projectOf(space), actor.actorId],
  );
  const result: StoredBotPreferenceRecord[] = [];
  for (const r of rows) {
    const source = origin(r),
      bot = await head(db, actor.tenantId, r.bot_id);
    if (
      !bot ||
      !assigned(bot, source.scope, actor.actorId) ||
      !(await db.scope.visible(source.scope, r.owner_actor_id))
    )
      continue;
    if (!internal) {
      if (r.state === 'revoked') continue;
      const grant = await auth.source.verifySourceReadable(actor, source);
      if (!grant.ok || !sourceMatches({ ...source, state: r.state }, grant.data)) continue;
    }
    result.push({
      ...source,
      tenantId: actor.tenantId,
      botId: r.bot_id,
      preferenceId: r.preference_id,
      ownerActorId: r.owner_actor_id,
      state: r.state,
      sourceTitle: r.source_title,
      excerpt: r.excerpt,
      preferenceVersion: r.preference_version,
      revision: r.revision,
      knowledgeRevision: r.knowledge_revision,
      createdByActorId: r.created_by_actor_id,
      confirmedByActorId: r.confirmed_by_actor_id,
      confirmedAt: timestamp.nullable().parse(r.confirmed_at),
      revokedByActorId: r.revoked_by_actor_id,
      revokedAt: timestamp.nullable().parse(r.revoked_at),
      createdAt: timestamp.parse(r.created_at),
      updatedAt: timestamp.parse(r.updated_at),
    });
  }
  return result;
}

export async function recheckKnowledge(db: Db, entry: StoredOperationEntry, auth: Authority) {
  const { botId } = z.object({ botId: identifier }).parse(entry.responseData);
  const bot = await head(db, entry.tenantId, botId);
  if (!bot || !assigned(bot, entry.space, entry.actorId)) requireOk(wb30Err('NOT_FOUND', 'Knowledge unavailable.'));
  if (entry.action.startsWith('wb30.knowledge.preference.') && !entry.action.endsWith('.revoke')) {
    const record = (await preferences(db, auth, botId, entry.resourceId ?? '', entry.space))[0];
    if (!record) requireOk(wb30Err('NOT_FOUND', 'Source unavailable.'));
  }
}

export function knowledgeStore(scope: PgScope, auth: Authority): KnowledgeStorePort {
  const { actor } = scope,
    { tenantId, actorId } = actor;
  const locked = new WeakMap<Db, KnowledgeBotRecord>();
  async function acquire(db: Db, b: string, preferenceId?: string) {
    const op = db.pending;
    invariant(op);
    if (preferenceId) await db.entity('wb30_preference', preferenceId, hashedId('pref', b, preferenceId));
    else await db.entity('wb30_knowledge', b);
    requireOk(await db.checkPolicy(op.space, true));
    const bot = await head(db, tenantId, b, locked);
    if (!bot || !assigned(bot, op.space, actorId)) return requireOk(wb30Err('NOT_FOUND', 'Knowledge unavailable.'));
    return bot;
  }
  return {
    getBot: (t, b, tx) =>
      scope.read(tx, async (db) =>
        t === tenantId && db.pending?.type === 'wb30_knowledge' ? acquire(db, b) : head(db, t, b),
      ),
    saveBot: (r, tx) =>
      change(scope, tx, async (db) => {
        const old = locked.get(db),
          op = db.pending;
        invariant(
          old &&
            op &&
            r.tenantId === tenantId &&
            old.botId === r.botId &&
            r.knowledgeVersion === old.knowledgeVersion + 1 &&
            r.knowledgeRevision === 'kbrev-' + r.knowledgeVersion,
        );
        const args = [
          tenantId,
          r.botId,
          old.ownerActorId,
          r.knowledgeVersion,
          r.knowledgeRevision,
          r.updatedAt,
          old.knowledgeRevision,
        ];
        const result = await db.client.query(
          `INSERT INTO wb30_knowledge_heads AS h(tenant_id,bot_id,owner_actor_id,knowledge_version,
        knowledge_revision,updated_at,allowed_spaces,config_actor_ids,policy_epoch) VALUES($1,$2,$3,$4,$5,$6,$8,$9,$10::bigint)
        ON CONFLICT (tenant_id,bot_id) DO UPDATE SET knowledge_version=$4,knowledge_revision=$5,updated_at=$6
        WHERE h.owner_actor_id=$3 AND h.knowledge_revision=$7 AND h.knowledge_version=$4::int-1`,
          [...args, JSON.stringify(old.allowedSpaces), old.configActorIds, String(old.policyEpoch)],
        );
        invariant(
          result.rowCount === 1 &&
            (
              await db.client.query(
                `UPDATE wb30_bots SET knowledge_revision=$3,updated_at=$4
        WHERE tenant_id=$1 AND bot_id=$2 AND knowledge_revision=$5 AND owner_actor_id=$6`,
                [tenantId, r.botId, r.knowledgeRevision, r.updatedAt, old.knowledgeRevision, old.ownerActorId],
              )
            ).rowCount === 1,
        );
        op.changed = true;
        op.resultRevision = r.knowledgeRevision;
        if (op.type === 'wb30_knowledge') op.version = r.knowledgeVersion;
        return r;
      }),
    listLinksForBot: (t, b, space, tx) =>
      scope.read(tx, async (db) => {
        const bot = await head(db, t, b);
        if (!bot) return [];
        const { rows } = await db.client.query(
          `SELECT space_kind,space_project_id,library_id,library_revision,library_label,
        linked_by_actor_id,knowledge_revision,operation_id,linked_at,updated_at FROM wb30_bot_knowledge_links WHERE tenant_id=$1
        AND bot_id=$2 AND ($3::text IS NULL OR (space_kind=$3 AND space_project_id IS NOT DISTINCT FROM $4)) ORDER BY library_id`,
          [t, b, space?.kind, space && projectOf(space)],
        );
        const result: BotKnowledgeLinkRecord[] = [];
        for (const r of rows) {
          const target = spaceFrom(r);
          if (!assigned(bot, target, actorId) || !(await scope.visible(target, bot.ownerActorId))) continue;
          const grant = await auth.library.checkLibraryRead(actor, {
            scope: target,
            libraryId: r.library_id,
            expectedRevision: r.library_revision,
          });
          if (
            !grant.ok ||
            grant.data.libraryId !== r.library_id ||
            grant.data.revision !== r.library_revision ||
            !sameWb30Space(grant.data.scope, target)
          )
            continue;
          result.push({
            tenantId: t,
            botId: b,
            space: target,
            libraryId: r.library_id,
            revision: r.library_revision,
            label: grant.data.label,
            linkedByActorId: r.linked_by_actor_id,
            knowledgeRevision: r.knowledge_revision,
            operationId: r.operation_id,
            linkedAt: timestamp.parse(r.linked_at),
            updatedAt: timestamp.parse(r.updated_at),
          });
        }
        return result;
      }),
    replaceLinksForBotSpace: (t, b, space, links, tx) =>
      change(scope, tx, async (db) => {
        const bot = locked.get(db),
          op = db.pending;
        invariant(
          bot &&
            op &&
            t === tenantId &&
            bot.botId === b &&
            op.type === 'wb30_knowledge' &&
            sameWb30Space(op.space, space),
        );
        const args = [t, b, space.kind, projectOf(space)];
        for (const link of links) {
          invariant(
            link.tenantId === t &&
              link.botId === b &&
              sameWb30Space(link.space, space) &&
              link.linkedByActorId === actorId &&
              link.operationId === op.operationId &&
              link.knowledgeRevision === 'kbrev-' + (bot.knowledgeVersion + 1),
          );
          const grant = requireOk(
            await auth.library.checkLibraryRead(actor, {
              scope: space,
              libraryId: link.libraryId,
              expectedRevision: link.revision,
            }),
          );
          invariant(
            grant.libraryId === link.libraryId && grant.revision === link.revision && sameWb30Space(grant.scope, space),
          );
        }
        await db.client.query(
          `DELETE FROM wb30_bot_knowledge_links WHERE tenant_id=$1 AND bot_id=$2 AND space_kind=$3
        AND space_project_id IS NOT DISTINCT FROM $4`,
          args,
        );
        for (const r of links)
          await db.client.query(
            `INSERT INTO wb30_bot_knowledge_links(tenant_id,bot_id,space_kind,space_project_id,
        library_id,library_revision,library_label,linked_by_actor_id,knowledge_revision,operation_id,linked_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [
              ...args,
              r.libraryId,
              r.revision,
              r.label,
              actorId,
              r.knowledgeRevision,
              r.operationId,
              r.linkedAt,
              r.updatedAt,
            ],
          );
        op.changed = true;
        return links;
      }),
    listPreferencesForBot: (t, b, s, tx) =>
      scope.read(tx, async (db) => (t === tenantId ? preferences(db, auth, b, undefined, s) : [])),
    getPreference: (t, id, tx) =>
      scope.read(tx, async (db) =>
        t === tenantId
          ? ((await preferences(db, auth, undefined, id, null, db.pending?.type === 'wb30_preference'))[0] ?? null)
          : null,
      ),
    savePreference: (r, tx) =>
      change(scope, tx, async (db) => {
        const bot = await acquire(db, r.botId, r.preferenceId),
          op = db.pending;
        invariant(
          op &&
            r.tenantId === tenantId &&
            r.botId === r.sourceRef.botId &&
            sameWb30Space(r.scope, op.space) &&
            r.revision === 'prefrev-' + r.preferenceVersion,
        );
        if (r.knowledgeRevision !== 'kbrev-' + (bot.knowledgeVersion + 1))
          requireOk(wb30Err('REVISION_CONFLICT', 'Knowledge changed.', { currentRevision: bot.knowledgeRevision }));
        if (r.state !== 'revoked') {
          const source = requireOk(
            await auth.source.verifySourceReadable(actor, { sourceRef: r.sourceRef, sourceVersion: r.sourceVersion }),
          );
          if (!sourceMatches(r, source)) requireOk(wb30Err('NOT_FOUND', 'Source unavailable.'));
        }
        const ids = [tenantId, r.botId, r.preferenceId];
        if (r.state === 'pending') {
          invariant(op.action.endsWith('.create') && r.ownerActorId === actorId && r.preferenceVersion === 1);
          await db.client.query(
            `INSERT INTO wb30_bot_preferences(tenant_id,bot_id,preference_id,${provenance},owner_actor_id,state,
          excerpt,revision,knowledge_revision,created_by_actor_id,created_at,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pending',$14,$15,$16,$13,$17,$17)`,
            [...ids, ...provenanceValues(r), actorId, r.excerpt, r.revision, r.knowledgeRevision, r.createdAt],
          );
          await db.client.query(
            'INSERT INTO wb30_preference_titles(tenant_id,preference_id,source_title) VALUES($1,$2,$3)',
            [tenantId, r.preferenceId, r.sourceTitle],
          );
        } else {
          const prior = (await preferences(db, auth, r.botId, r.preferenceId, r.scope, true))[0];
          invariant(
            prior &&
              sameWb30Ref(prior.sourceRef, r.sourceRef) &&
              prior.sourceVersion === r.sourceVersion &&
              prior.ownerActorId === r.ownerActorId,
          );
          const confirm = r.state === 'confirmed';
          invariant(op.action.endsWith(confirm ? '.confirm' : '.revoke'));
          const result = await db.client.query(
            `UPDATE wb30_bot_preferences SET state=$4,preference_version=$5,revision=$6,
          knowledge_revision=$7,updated_at=$8,${confirm ? 'confirmed_by_actor_id=$9,confirmed_at=$8' : 'revoked_by_actor_id=$9,revoked_at=$8'}
          WHERE tenant_id=$1 AND bot_id=$2 AND preference_id=$3 AND preference_version=$5::int-1
          AND (scope_kind='project' OR owner_actor_id=$9) AND scope_kind=$10 AND scope_project_id IS NOT DISTINCT FROM $11
          AND (state='pending' OR (state='confirmed' AND $4='revoked'))`,
            [
              ...ids,
              r.state,
              r.preferenceVersion,
              r.revision,
              r.knowledgeRevision,
              r.updatedAt,
              actorId,
              r.scope.kind,
              projectOf(r.scope),
            ],
          );
          if (!result.rowCount)
            requireOk(wb30Err('REVISION_CONFLICT', 'Preference changed.', { currentRevision: prior.revision }));
        }
        op.changed = true;
        return r;
      }),
    appendPreferenceAudit: (r, tx) =>
      change(scope, tx, async (db) => {
        invariant(
          r.tenantId === tenantId &&
            r.actorId === actorId &&
            db.pending?.resource === r.preferenceId &&
            db.pending.operationId === r.operationId &&
            db.pending.resultRevision === r.knowledgeRevision,
        );
        await db.lock('audit', [actorId, r.operationId]);
        await db.client.query(
          `INSERT INTO wb30_bot_preference_audit(tenant_id,bot_id,preference_id,${provenance},audit_id,action,
        from_state,to_state,preference_revision,knowledge_revision,actor_id,operation_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
          [
            tenantId,
            r.botId,
            r.preferenceId,
            ...provenanceValues(r),
            r.auditId,
            r.action,
            r.fromState,
            r.toState,
            r.preferenceRevision,
            r.knowledgeRevision,
            actorId,
            r.operationId,
            r.createdAt,
          ],
        );
      }),
    listPreferenceAudit: (t, f, tx) =>
      scope.read(tx, async (db) => {
        const bot = await head(db, t, f.botId);
        if (!bot) return [];
        const { rows } = await db.client.query(
          `SELECT a.audit_id,a.bot_id,a.preference_id,a.action,a.from_state,a.to_state,
        a.scope_kind,a.scope_project_id,a.source_space_kind,a.source_space_project_id,a.source_bot_id,a.source_conversation_id,
        a.source_message_id,a.source_revision,a.source_version,a.preference_revision,a.knowledge_revision,a.actor_id,a.operation_id,a.created_at
        FROM wb30_bot_preference_audit a JOIN wb30_bot_preferences p USING(tenant_id,bot_id,preference_id)
        WHERE a.tenant_id=$1 AND a.bot_id=$2 AND ($3::text IS NULL OR a.preference_id=$3)
        AND (a.scope_kind='project' OR p.owner_actor_id=$4) ORDER BY a.created_at,a.preference_id,
        CASE a.action WHEN 'created' THEN 1 WHEN 'confirmed' THEN 2 ELSE 3 END`,
          [t, f.botId, f.preferenceId, actorId],
        );
        const result: BotPreferenceAuditRecord[] = [];
        for (const r of rows) {
          const source = origin(r);
          if (assigned(bot, source.scope, actorId) && (await scope.visible(source.scope, bot.ownerActorId)))
            result.push({
              ...source,
              tenantId: t,
              botId: f.botId,
              preferenceId: r.preference_id,
              auditId: r.audit_id,
              action: r.action,
              fromState: r.from_state,
              toState: r.to_state,
              preferenceRevision: r.preference_revision,
              knowledgeRevision: r.knowledge_revision,
              actorId: r.actor_id,
              operationId: r.operation_id,
              createdAt: timestamp.parse(r.created_at),
            });
        }
        return result;
      }),
  } satisfies KnowledgeStorePort;
}
