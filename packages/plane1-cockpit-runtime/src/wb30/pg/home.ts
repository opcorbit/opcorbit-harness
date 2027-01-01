import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { wb30SpaceKey } from '../access/policy.ts';
import type { Wb30Space } from '../core/contracts.ts';
import { sha256Hex } from '../core/schema.ts';
import type { ThreadReadPort } from '../core/ports.ts';
import type {
  HomeStorePort,
  StoredDecisionRecord,
  StoredDecisionSourceRecord,
  StoredDecisionOperationBinding,
  StoredDecisionDeferralRecord,
  StoredHomeTaskRecord,
} from '../home/types.ts';
import { receiptSchema } from './operations.ts';
import {
  epochFromSql,
  epochToSql,
  identifier,
  invariant,
  projectOf,
  refSchema,
  spaceFrom,
  spaceSchema,
  timestamp,
  type Db,
  type PgScope,
} from './transaction.ts';

export function deferralId(actorId: string, decisionId: string) {
  return 'def_' + sha256Hex(actorId + ':' + decisionId).slice(0, 32);
}

export function recordedOptions(value: unknown) {
  return z.array(identifier).nullable().parse(value);
}

function decodeSpace(key: string): Wb30Space {
  const space = spaceSchema.parse(key === 'personal' ? { kind: 'personal' } : { kind: 'project', projectId: key.slice(8) });
  invariant(wb30SpaceKey(space) === key);
  return space;
}

function receiptId(tenant: string, actor: string, operation: string, decision: string, revision: string) {
  return 'rcpt_' + sha256Hex([tenant, actor, operation, decision, revision].join(':')).slice(0, 24);
}

const decisionRow = z.object({
  tenant_id: z.string(),
  decision_id: identifier,
  bot_id: identifier,
  space_key: z.string(),
  owner_actor_id: identifier,
  decision_version: z.int().positive(),
  revision: identifier,
  policy_epoch: z.string(),
  title: z.string(),
  summary: z.string(),
  server_state: z.enum(['pending', 'needs_evidence', 'verifying', 'resolved', 'revoked']),
  execution_permission: z.enum(['hidden', 'none', 'pending', 'granted', 'revoked']).nullable(),
  unread_by_actor_ids: z.array(identifier),
  due_day: z.string().nullable(),
  recorded_actor_id: identifier.nullable(),
  recorded_operation_id: identifier.nullable(),
  recorded_selected_option_ids: z.unknown(),
  updated_at: timestamp,
  committed_receipt: z.unknown(),
  submitted_version: z.int().nullable(),
  committed_version: z.int().nullable(),
  bound_options: z.unknown(),
});

function hydrate(d: z.infer<typeof decisionRow>, space: Wb30Space): StoredDecisionRecord {
  const selected = recordedOptions(d.recorded_selected_option_ids);
  const receipt = receiptSchema.safeParse(d.committed_receipt);
  const a = d.recorded_actor_id,
    o = d.recorded_operation_id;
  const verified =
    a &&
    o &&
    receipt.success &&
    d.server_state === 'resolved' &&
    selected !== null &&
    isDeepStrictEqual(selected, d.bound_options) &&
    d.committed_version === d.decision_version &&
    d.submitted_version === d.decision_version - 1 &&
    receipt.data.operationId === o &&
    receipt.data.resourceId === d.decision_id &&
    receipt.data.revision === d.revision &&
    receipt.data.receiptId === receiptId(d.tenant_id, a, o, d.decision_id, d.revision);
  return {
    tenantId: d.tenant_id,
    decisionId: d.decision_id,
    botId: d.bot_id,
    space,
    ownerActorId: d.owner_actor_id,
    decisionVersion: d.decision_version,
    revision: d.revision,
    policyEpoch: epochFromSql(d.policy_epoch, 0),
    title: d.title,
    summary: d.summary,
    serverState: d.server_state,
    executionPermission: d.execution_permission ?? undefined,
    unreadByActorIds: d.unread_by_actor_ids,
    dueDay: d.due_day,
    recordedActorId: a,
    recordedOperationId: o,
    recordedSelectedOptionIds: selected,
    recordedReceipt: verified ? receipt.data : null,
    updatedAt: d.updated_at,
  };
}

async function decisions(db: Db, tenant: string, id: string | null) {
  const { scope, pending: op } = db;
  scope.check(tenant);
  const locked = !!(id && op && !op.final && ['wb30_decision', 'wb30_decision_deferral'].includes(op.type));
  if (locked && id && op) {
    const key = op.type === 'wb30_decision' ? id : deferralId(op.actorId, id);
    await db.entity(op.type, id, key);
    if (!(await db.checkPolicy(op.space, true)).ok) return [];
    await db.lock('decision', [id]);
  }
  const { rows } = await db.client.query(
    `SELECT d.tenant_id,d.decision_id,d.bot_id,d.space_key,d.owner_actor_id,
    d.decision_version,d.revision,d.policy_epoch,d.title,d.summary,d.server_state,d.execution_permission,d.unread_by_actor_ids,
    d.due_day,d.recorded_actor_id,d.recorded_operation_id,d.recorded_selected_option_ids,d.updated_at,
    o.receipt_json AS committed_receipt,b.submitted_version,b.committed_version,b.selected_option_ids AS bound_options
    FROM wb30_home_decisions d LEFT JOIN wb30_operations o ON o.tenant_id=d.tenant_id AND o.actor_id=d.recorded_actor_id
      AND o.operation_id=d.recorded_operation_id AND o.action='wb30.home.decision.submit'
      AND o.resource_id=d.decision_id AND o.revision=d.revision AND o.state='committed' AND o.receipt_json->'serverVerified'='true'::jsonb
    LEFT JOIN wb30_decision_bindings b ON b.tenant_id=d.tenant_id AND b.actor_id=d.recorded_actor_id
      AND b.operation_id=d.recorded_operation_id AND b.decision_id=d.decision_id
    WHERE d.tenant_id=$1 AND ($2::text IS NULL OR d.decision_id=$2) AND (d.space_key<>'personal' OR d.owner_actor_id=$3)
    ORDER BY d.decision_id ${locked ? 'FOR UPDATE OF d' : ''}`,
    [tenant, id, scope.actor.actorId],
  );
  const result: StoredDecisionRecord[] = [];
  for (const raw of rows) {
    const d = decisionRow.parse(raw),
      space = decodeSpace(d.space_key);
    if (await scope.visible(space, d.owner_actor_id)) result.push(hydrate(d, space));
  }
  return result;
}

async function binding(db: Db, t: string, a: string, o: string): Promise<StoredDecisionOperationBinding | null> {
  db.scope.check(t, a);
  const {
    rows: [r],
  } = await db.client.query(
    `SELECT b.decision_id,b.submitted_version,b.committed_version,b.selected_option_ids,
    b.created_at,p.space_kind,p.space_project_id FROM wb30_decision_bindings b
    JOIN wb30_operations p USING(tenant_id,actor_id,operation_id)
    WHERE b.tenant_id=$1 AND b.actor_id=$2 AND b.operation_id=$3 AND p.action='wb30.home.decision.submit'`,
    [t, a, o],
  );
  if (!r || !(await db.scope.visible(spaceFrom({ space_kind: r.space_kind, space_project_id: r.space_project_id }), a)))
    return null;
  return {
    tenantId: t,
    actorId: a,
    operationId: o,
    decisionId: identifier.parse(r.decision_id),
    submittedDecisionVersion: z.int().positive().parse(r.submitted_version),
    committedDecisionVersion: z.int().nullable().parse(r.committed_version),
    selectedOptionIds: z.array(identifier).parse(r.selected_option_ids),
    createdAt: timestamp.parse(r.created_at),
  };
}

async function saveBinding(db: Db, b: StoredDecisionOperationBinding) {
  db.scope.check(b.tenantId, b.actorId);
  const op = db.pending;
  invariant(op && !op.final && op.type === 'wb30_decision' && op.operationId === b.operationId);
  const version = b.committedDecisionVersion ?? null;
  invariant(version === null || (op.binding && version === b.submittedDecisionVersion + 1));
  await db.entity(op.type, b.decisionId);
  // Deliberately no FK or pre-read of the target. A rejected 404 must retain the submitted fact.
  const result = await db.client.query(
    `INSERT INTO wb30_decision_bindings AS old(tenant_id,actor_id,operation_id,
      decision_id,submitted_version,selected_option_ids,committed_version,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (tenant_id,actor_id,operation_id) DO UPDATE SET committed_version=excluded.committed_version
      WHERE old.decision_id=excluded.decision_id AND old.submitted_version=excluded.submitted_version
      AND old.selected_option_ids=excluded.selected_option_ids AND
      (old.committed_version IS NULL OR old.committed_version=excluded.committed_version)`,
    [
      b.tenantId,
      b.actorId,
      b.operationId,
      b.decisionId,
      b.submittedDecisionVersion,
      b.selectedOptionIds,
      version,
      b.createdAt,
    ],
  );
  invariant(result.rowCount === 1);
  op.binding = true;
}

async function saveDecision(db: Db, d: StoredDecisionRecord) {
  db.scope.check(d.tenantId);
  const op = db.pending;
  invariant(
    op?.type === 'wb30_decision' &&
      op.binding &&
      !op.final &&
      op.resource === d.decisionId &&
      d.recordedActorId === op.actorId &&
      d.recordedOperationId === op.operationId &&
      isDeepStrictEqual(d.space, op.space),
  );
  const receipt = receiptSchema.parse(d.recordedReceipt);
  const b = await binding(db, d.tenantId, op.actorId, op.operationId);
  invariant(
    b?.decisionId === d.decisionId &&
      b.committedDecisionVersion === d.decisionVersion &&
      isDeepStrictEqual(b.selectedOptionIds, d.recordedSelectedOptionIds) &&
      receipt.operationId === op.operationId &&
      receipt.resourceId === d.decisionId &&
      receipt.revision === d.revision &&
      receipt.receiptId === receiptId(d.tenantId, op.actorId, op.operationId, d.decisionId, d.revision),
  );
  invariant(
    (
      await db.client.query(
        `UPDATE wb30_home_decisions SET decision_version=$3,revision=$4,
    policy_epoch=$5::bigint,title=$6,summary=$7,server_state=$8,execution_permission=$9,unread_by_actor_ids=$10,due_day=$11,
    recorded_actor_id=$12,recorded_operation_id=$13,recorded_selected_option_ids=$14,updated_at=$15
    WHERE tenant_id=$1 AND decision_id=$2 AND decision_version=$3-1 AND space_key=$16 AND bot_id=$17 AND owner_actor_id=$18
      AND (space_key<>'personal' OR owner_actor_id=$12) AND recorded_operation_id IS NULL`,
        [
          d.tenantId,
          d.decisionId,
          d.decisionVersion,
          d.revision,
          epochToSql(d.policyEpoch, 0),
          d.title,
          d.summary,
          d.serverState,
          d.executionPermission ?? null,
          d.unreadByActorIds,
          d.dueDay ?? null,
          op.actorId,
          op.operationId,
          d.recordedSelectedOptionIds,
          d.updatedAt,
          wb30SpaceKey(d.space),
          d.botId,
          d.ownerActorId,
        ],
      )
    ).rowCount === 1,
  );
  op.receiptId = receipt.receiptId;
  op.resultRevision = d.revision;
  op.version = d.decisionVersion;
  op.changed = true;
}

async function tasks(db: Db, t: string, id: string | null) {
  const { scope, pending: op } = db;
  scope.check(t);
  const lock = !!(id && op?.type === 'wb30_task' && !op.final);
  if (lock && id && op) {
    await db.entity(op.type, id);
    if (!(await db.checkPolicy(op.space, true)).ok) return [];
    await db.lock('task', [id]);
  }
  const { rows } = await db.client.query(
    `SELECT task_id,space_kind,space_project_id,owner_actor_id,title,due_day,due_time,
    done,version,revision,source_ref_json,last_operation_id,created_at,updated_at FROM wb30_tasks
    WHERE tenant_id=$1 AND ($2::text IS NULL OR task_id=$2) AND (space_kind='project' OR owner_actor_id=$3)
    ORDER BY task_id ${lock ? 'FOR UPDATE' : ''}`,
    [t, id, scope.actor.actorId],
  );
  const result: StoredHomeTaskRecord[] = [];
  for (const r of rows) {
    const space = spaceFrom({ space_kind: r.space_kind, space_project_id: r.space_project_id });
    if (await scope.visible(space, r.owner_actor_id))
      result.push({
        tenantId: t,
        taskId: r.task_id,
        space,
        ownerActorId: r.owner_actor_id,
        title: r.title,
        dueDay: r.due_day,
        dueTime: r.due_time,
        done: r.done,
        version: r.version,
        revision: r.revision,
        sourceRef: refSchema.nullable().parse(r.source_ref_json),
        lastOperationId: r.last_operation_id,
        createdAt: timestamp.parse(r.created_at),
        updatedAt: timestamp.parse(r.updated_at),
      });
  }
  return result;
}

async function deferrals(db: Db, t: string, a: string, id: string | null) {
  db.scope.check(t, a);
  const lock = !!(id && db.pending?.type === 'wb30_decision_deferral');
  if (lock) await db.lock('deferral', [a, id]);
  const { rows } = await db.client.query(
    `SELECT decision_id,space_kind,space_project_id,decision_version,version,revision,
    deferred,deferred_until,cleared_by_resolution_at,last_operation_id,created_at,updated_at FROM wb30_decision_deferrals
    WHERE tenant_id=$1 AND actor_id=$2 AND ($3::text IS NULL OR decision_id=$3) ORDER BY decision_id ${lock ? 'FOR UPDATE' : ''}`,
    [t, a, id],
  );
  const result: StoredDecisionDeferralRecord[] = [];
  for (const r of rows) {
    const space = spaceFrom({ space_kind: r.space_kind, space_project_id: r.space_project_id });
    if (await db.scope.visible(space, a))
      result.push({
        tenantId: t,
        actorId: a,
        decisionId: r.decision_id,
        space,
        decisionVersion: r.decision_version,
        version: r.version,
        revision: r.revision,
        deferred: r.deferred,
        until: timestamp.nullable().parse(r.deferred_until),
        clearedByResolutionAt: timestamp.nullable().parse(r.cleared_by_resolution_at),
        lastOperationId: r.last_operation_id,
        createdAt: timestamp.parse(r.created_at),
        updatedAt: timestamp.parse(r.updated_at),
      });
  }
  return result;
}

// The existing Home port is read-only for provenance. Keep the authorized import codec
// separate so no new client write method can set a verification flag.
export function decisionSourceValues(s: StoredDecisionSourceRecord) {
  if (!s.originalSource) return null;
  const ref = refSchema.parse(s.originalSource);
  const verified = s.verified && !!s.verifiedAt && !s.isSummaryFallback && !s.isolatedSessionIdOnly;
  const reason = verified
    ? null
    : (s.verificationReason ??
      (s.isSummaryFallback
        ? 'summary_cannot_masquerade_as_original_request'
        : s.isolatedSessionIdOnly
          ? 'isolated_session_id_is_not_verified_source'
          : 'original_source_not_server_verified'));
  return [
    s.tenantId,
    s.decisionId,
    s.decisionVersion,
    ref.space.kind,
    projectOf(ref.space),
    ref.botId,
    ref.conversationId,
    ref.messageId,
    ref.revision,
    s.authorId,
    s.createdAt,
    s.text,
    verified,
    verified ? s.verifiedAt : null,
    reason,
  ];
}

export function homeStore(scope: PgScope, thread: ThreadReadPort): HomeStorePort {
  const store = {
    getBriefForDay: (t, day, tz, tx) =>
      scope.read(tx, async (db) => {
        scope.check(t);
        const { rows } = await db.client.query(
          `SELECT report_id,revision,space_kind,space_project_id,owner_actor_id,title,
        author_id,updated_at,created_at FROM wb30_brief_snapshots WHERE tenant_id=$1 AND day=$2 AND tz=$3
        AND (space_kind='project' OR owner_actor_id=$4) ORDER BY updated_at DESC,report_id`,
          [t, day, tz, scope.actor.actorId],
        );
        const result = [];
        for (const r of rows) {
          const space = spaceFrom({ space_kind: r.space_kind, space_project_id: r.space_project_id });
          if (await scope.visible(space, r.owner_actor_id))
            result.push({
              tenantId: t,
              reportId: r.report_id,
              revision: r.revision,
              space,
              ownerActorId: r.owner_actor_id,
              day,
              tz,
              title: r.title ?? undefined,
              authorId: r.author_id,
              updatedAt: timestamp.parse(r.updated_at),
              createdAt: timestamp.parse(r.created_at),
            });
        }
        return result;
      }),
    listTasksByTenant: (t, tx) => scope.read(tx, (db) => tasks(db, t, null)),
    getTask: (t, id, tx) => scope.read(tx, async (db) => (await tasks(db, t, id))[0] ?? null),
    saveTask: (r, tx) =>
      scope.write(tx, async (db) => {
        scope.check(r.tenantId);
        const op = db.pending;
        invariant(
          op?.type === 'wb30_task' &&
            op.resource === r.taskId &&
            !op.final &&
            op.operationId === r.lastOperationId &&
            isDeepStrictEqual(op.space, r.space) &&
            (await scope.visible(r.space, r.ownerActorId)),
        );
        invariant(
          (
            await db.client.query(
              `UPDATE wb30_tasks SET title=$3,due_day=$4,due_time=$5,done=$6,version=$7,
        revision=$8,source_ref_json=$9,last_operation_id=$10,updated_at=$11 WHERE tenant_id=$1 AND task_id=$2
        AND version=$7-1 AND space_kind=$12 AND space_project_id IS NOT DISTINCT FROM $13 AND owner_actor_id=$14`,
              [
                r.tenantId,
                r.taskId,
                r.title,
                r.dueDay,
                r.dueTime ?? null,
                r.done,
                r.version,
                r.revision,
                r.sourceRef ?? null,
                r.lastOperationId,
                r.updatedAt,
                r.space.kind,
                projectOf(r.space),
                r.ownerActorId,
              ],
            )
          ).rowCount === 1,
        );
        op.resultRevision = r.revision;
        op.version = r.version;
        op.changed = true;
      }),
    listDecisionsByTenant: (t, tx) => scope.read(tx, (db) => decisions(db, t, null)),
    getDecision: (t, id, tx) => scope.read(tx, async (db) => (await decisions(db, t, id))[0] ?? null),
    saveDecision: (d, tx) => scope.write(tx, (db) => saveDecision(db, d)),
    listDeferralsForActor: (t, a, tx) => scope.read(tx, (db) => deferrals(db, t, a, null)),
    getDeferral: (t, a, id, tx) => scope.read(tx, async (db) => (await deferrals(db, t, a, id))[0] ?? null),
    saveDeferral: (d, tx) =>
      scope.write(tx, async (db) => {
        scope.check(d.tenantId, d.actorId);
        const op = db.pending;
        invariant(
          op?.type === 'wb30_decision_deferral' &&
            !op.final &&
            op.resource === d.decisionId &&
            op.operationId === d.lastOperationId &&
            (await scope.visible(d.space, d.actorId)),
        );
        await db.lock('deferral', [d.actorId, d.decisionId]);
        invariant(
          (
            await db.client.query(
              `INSERT INTO wb30_decision_deferrals AS old(tenant_id,actor_id,decision_id,
        space_kind,space_project_id,decision_version,version,revision,deferred,deferred_until,cleared_by_resolution_at,
        last_operation_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT(tenant_id,actor_id,decision_id) DO UPDATE SET decision_version=excluded.decision_version,
          version=excluded.version,revision=excluded.revision,deferred=excluded.deferred,deferred_until=excluded.deferred_until,
          cleared_by_resolution_at=excluded.cleared_by_resolution_at,last_operation_id=excluded.last_operation_id,
          updated_at=excluded.updated_at WHERE old.version=excluded.version-1 AND old.space_kind=excluded.space_kind
          AND old.space_project_id IS NOT DISTINCT FROM excluded.space_project_id`,
              [
                d.tenantId,
                d.actorId,
                d.decisionId,
                d.space.kind,
                projectOf(d.space),
                d.decisionVersion,
                d.version,
                d.revision,
                d.deferred,
                d.until,
                d.clearedByResolutionAt,
                d.lastOperationId,
                d.createdAt,
                d.updatedAt,
              ],
            )
          ).rowCount === 1,
        );
        op.resultRevision = d.revision;
        op.version = d.version;
        op.changed = true;
      }),
    clearDeferralsForDecision: (t, id, time, tx) =>
      scope.write(tx, async (db) => {
        scope.check(t);
        const op = db.pending;
        invariant(op?.type === 'wb30_decision' && op.resource === id && op.binding && !op.final);
        const rows = await db.client.query<{ actor_id: string }>(
          `SELECT actor_id FROM wb30_decision_deferrals
        WHERE tenant_id=$1 AND decision_id=$2 AND deferred ORDER BY actor_id COLLATE "C"`,
          [t, id],
        );
        await db.lock('deferral', ...rows.rows.map((r) => [r.actor_id, id]));
        const cleared = await db.client.query(
          `UPDATE wb30_decision_deferrals SET version=version+1,revision='def-rev-'||(version+1),
        deferred=false,deferred_until=NULL,cleared_by_resolution_at=$3,updated_at=$3
        WHERE tenant_id=$1 AND decision_id=$2 AND deferred AND space_kind=$4 AND space_project_id IS NOT DISTINCT FROM $5`,
          [t, id, time, op.space.kind, projectOf(op.space)],
        );
        invariant(cleared.rowCount === rows.rowCount);
        if (cleared.rowCount) op.changed = true;
        return cleared.rowCount ?? 0;
      }),
    getDecisionSource: (t, id, version, tx) =>
      scope.read(tx, async (db) => {
        const [d] = await decisions(db, t, id);
        if (!d || d.decisionVersion !== version) return null;
        const {
          rows: [r],
        } = await db.client.query(
          `SELECT space_kind,space_project_id,bot_id,conversation_id,message_id,
        message_revision,author_id,message_created_at,message_text,verified,verified_at,verification_reason
        FROM wb30_decision_sources WHERE tenant_id=$1 AND decision_id=$2 AND decision_version=$3 AND bot_id=$4
          AND space_kind=$5 AND space_project_id IS NOT DISTINCT FROM $6`,
          [t, id, version, d.botId, d.space.kind, projectOf(d.space)],
        );
        if (!r) return null;
        const ref = refSchema.parse({
          space: d.space,
          botId: d.botId,
          conversationId: r.conversation_id,
          messageId: r.message_id,
          revision: r.message_revision,
        });
        const createdAt = timestamp.parse(r.message_created_at);
        if (r.verified) {
          const live = await thread.getMessageByRef(scope.actor, ref);
          if (
            !live.ok ||
            live.data.authorId !== r.author_id ||
            live.data.text !== r.message_text ||
            live.data.createdAt !== createdAt
          )
            return null;
        }
        return {
          tenantId: t,
          decisionId: id,
          decisionVersion: version,
          verified: r.verified === true && !!r.verified_at && r.verification_reason === null,
          verifiedAt: r.verified ? timestamp.parse(r.verified_at) : null,
          verificationReason: r.verification_reason,
          isSummaryFallback: !r.verified && r.verification_reason === 'summary_cannot_masquerade_as_original_request',
          originalSource: ref,
          authorId: r.author_id,
          createdAt,
          text: r.message_text,
        };
      }),
    listUnreadUpdatesByTenant: (t, tx) =>
      scope.read(tx, async (db) => {
        scope.check(t);
        const { rows } = await db.client.query(
          `SELECT update_id,space_key,owner_actor_id,title,unread_by_actor_ids,updated_at
        FROM wb30_unread_updates WHERE tenant_id=$1 AND (space_key<>'personal' OR owner_actor_id=$2)
        ORDER BY updated_at DESC,update_id`,
          [t, scope.actor.actorId],
        );
        const items = [];
        for (const r of rows) {
          const space = decodeSpace(r.space_key);
          if (await scope.visible(space, r.owner_actor_id))
            items.push({
              tenantId: t,
              updateId: r.update_id,
              space,
              ownerActorId: r.owner_actor_id,
              title: r.title,
              unreadByActorIds: z.array(identifier).parse(r.unread_by_actor_ids),
              updatedAt: timestamp.parse(r.updated_at),
            });
        }
        return items;
      }),
    getDecisionOperationBinding: (t, a, o, tx) => scope.read(tx, (db) => binding(db, t, a, o)),
    saveDecisionOperationBinding: (b, tx) => scope.write(tx, (db) => saveBinding(db, b)),
  } satisfies HomeStorePort;
  return store;
}
