import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { wb30SpaceKey } from '../access/policy.ts';
import { wb30Err } from '../core/contracts.ts';
import type { ModelStorePort, StoredBotModelRecord } from '../model/store.ts';
import type { ModelConnectionDescriptor, RunModelSnapshot } from '../model/types.ts';
import { ledgerStore } from './ledger.ts';
import { change, lockBot } from './directory.ts';
import {
  epochFromSql,
  epochToSql,
  invariant,
  projectOf,
  requireOk,
  spaceFrom,
  spaceSchema,
  timestamp,
  type Db,
  type PgScope,
} from './transaction.ts';

async function connections(db: Db, t: string, id?: string) {
  if (t !== db.scope.actor.tenantId) return [];
  const { rows } = await db.client.query(
    `SELECT connection_id,label,status,unavailable_reason,execution_channel,supported_model_ids,
    allowed_billing_owners,supported_currencies,allowed_spaces,updated_at FROM wb30_model_connections
    WHERE tenant_id=$1 AND ($2::text IS NULL OR connection_id=$2) ORDER BY connection_id
    ${db.pending?.type === 'wb30_model' ? 'FOR SHARE' : ''}`,
    [t, id],
  );
  const result: ModelConnectionDescriptor[] = [];
  for (const r of rows) {
    const spaces = z.array(spaceSchema).nullable().parse(r.allowed_spaces);
    const allowed = [];
    for (const s of spaces ?? []) if ((await db.scope.authority.authorize(db.scope.actor, s)).ok) allowed.push(s);
    if (spaces && !allowed.length) continue;
    result.push({
      tenantId: t,
      connectionId: r.connection_id,
      label: r.label,
      status: r.status,
      unavailableReason: r.unavailable_reason,
      executionChannel: r.execution_channel,
      supportedModelIds: r.supported_model_ids,
      allowedBillingOwners: r.allowed_billing_owners,
      supportedCurrencies: r.supported_currencies,
      allowedSpaces: spaces ? allowed : null,
      updatedAt: timestamp.parse(r.updated_at),
    });
  }
  return result;
}

async function model(db: Db, t: string, b: string, lock = false): Promise<StoredBotModelRecord | null> {
  const { scope } = db;
  if (t !== scope.actor.tenantId) return null;
  if (lock && !(await lockBot(db, b, 'model'))) return null;
  const {
    rows: [r],
  } = await db.client.query(
    `SELECT m.owner_actor_id,m.space_kind,m.space_project_id,m.allowed_spaces_json,
    m.model_version,m.model_revision,m.policy_epoch,m.default_model_id,m.connection_id,m.budget_cents,m.currency,m.billing_owner,
    m.unavailable_policy_id,m.updated_by_actor_id,m.created_at,m.updated_at FROM wb30_bot_models m
    JOIN wb30_bots d USING(tenant_id,bot_id,owner_actor_id,space_kind) WHERE m.tenant_id=$1 AND m.bot_id=$2
    AND m.space_project_id IS NOT DISTINCT FROM d.space_project_id AND (m.space_kind='project' OR m.owner_actor_id=$3)
    AND m.policy_epoch=d.policy_epoch AND m.policy_epoch=$4::bigint ${lock ? 'FOR UPDATE OF m' : ''}`,
    [t, b, scope.actor.actorId, String(scope.actor.policyEpoch)],
  );
  if (!r || !(await scope.visible(spaceFrom(r), r.owner_actor_id))) return null;
  const space = spaceFrom(r),
    allowed = z.array(spaceSchema).parse(r.allowed_spaces_json);
  return {
    tenantId: t,
    botId: b,
    ownerActorId: r.owner_actor_id,
    space,
    allowedSpaces: allowed.length ? allowed : [space],
    modelVersion: r.model_version,
    modelRevision: r.model_revision,
    policyEpoch: epochFromSql(r.policy_epoch, 0),
    defaultModelId: r.default_model_id,
    connectionId: r.connection_id,
    budgetCents: r.budget_cents === null ? null : epochFromSql(r.budget_cents, 0),
    currency: r.currency,
    billingOwner: r.billing_owner,
    unavailablePolicyId: r.unavailable_policy_id,
    updatedByActorId: r.updated_by_actor_id,
    createdAt: timestamp.parse(r.created_at),
    updatedAt: timestamp.parse(r.updated_at),
  };
}

export function modelStore(scope: PgScope): ModelStorePort {
  const reads = new WeakMap<Db, StoredBotModelRecord>();
  const { actorId, tenantId } = scope.actor;
  return {
    ...ledgerStore(scope, reads, model),
    getBotModel: (t, b, tx) =>
      scope.read(tx, async (db) => {
        const op = db.pending,
          patch = op?.type === 'wb30_model';
        if (patch) {
          await db.entity(op.type, b);
          if (!(await db.checkPolicy(op.space, true)).ok) return null;
        }
        const row = await model(db, t, b, patch || op?.type === 'wb30_role');
        if (row && op) reads.set(db, row);
        return row;
      }),
    saveBotModel: (n, tx) =>
      change(scope, tx, async (db) => {
        const prior = reads.get(db),
          op = db.pending;
        if (
          !prior ||
          !op ||
          prior.botId !== n.botId ||
          n.tenantId !== tenantId ||
          prior.modelVersion + 1 !== n.modelVersion ||
          n.modelRevision !== 'modelrev-' + n.modelVersion ||
          prior.ownerActorId !== n.ownerActorId ||
          !isDeepStrictEqual(prior.space, n.space)
        )
          return requireOk(wb30Err('REVISION_CONFLICT', 'Model changed.', { currentRevision: prior?.modelRevision }));
        invariant(op.type === 'wb30_model' && op.resource === n.botId && n.updatedByActorId === actorId);
        const args = [
          tenantId,
          n.botId,
          n.space.kind,
          projectOf(n.space),
          actorId,
          prior.modelRevision,
          n.modelRevision,
          n.defaultModelId,
          n.updatedAt,
        ];
        const result = await db.client.query(
          `UPDATE wb30_bot_models m SET model_version=model_version+1,model_revision=$7,
        default_model_id=$8,updated_at=$9,updated_by_actor_id=$5,connection_id=$10,budget_cents=$11::bigint,currency=$12,
        billing_owner=$13,unavailable_policy_id=$14,connection_status=c.status FROM wb30_model_connections c
        WHERE m.tenant_id=$1 AND m.bot_id=$2 AND m.space_kind=$3 AND m.space_project_id IS NOT DISTINCT FROM $4
        AND (m.space_kind='project' OR m.owner_actor_id=$5) AND model_revision=$6 AND model_version=$15 AND c.tenant_id=m.tenant_id
        AND c.connection_id=$10 AND c.status IN ('available','degraded') AND $8=ANY(c.supported_model_ids)
        AND $12=ANY(c.supported_currencies) AND $13=ANY(c.allowed_billing_owners)
        AND (c.allowed_spaces IS NULL OR c.allowed_spaces @> $16::jsonb) RETURNING model_version`,
          [
            ...args,
            n.connectionId,
            n.budgetCents === null ? null : epochToSql(n.budgetCents, 0),
            n.currency,
            n.billingOwner,
            n.unavailablePolicyId,
            prior.modelVersion,
            JSON.stringify([n.space]),
          ],
        );
        if (!result.rowCount)
          return requireOk(
            wb30Err('REVISION_CONFLICT', 'Model changed.', {
              currentRevision: (await model(db, tenantId, n.botId))?.modelRevision,
            }),
          );
        invariant(
          (
            await db.client.query(
              `UPDATE wb30_bots SET model_revision=$7,default_model_id=$8,updated_at=$9
        WHERE tenant_id=$1 AND bot_id=$2 AND space_kind=$3 AND space_project_id IS NOT DISTINCT FROM $4
        AND (space_kind='project' OR owner_actor_id=$5) AND model_revision=$6`,
              args,
            )
          ).rowCount === 1,
        );
        op.version = n.modelVersion;
        op.resultRevision = n.modelRevision;
        op.changed = true;
        return n;
      }),
    listConnections: (t, tx) => scope.read(tx, (db) => connections(db, t)),
    getConnection: (t, id, tx) => scope.read(tx, async (db) => (await connections(db, t, id))[0] ?? null),
    getRunSnapshot: (t, runId, tx) =>
      scope.read(tx, async (db): Promise<RunModelSnapshot | null> => {
        if (t !== tenantId) return null;
        const {
          rows: [r],
        } = await db.client.query(
          `SELECT run_id,request_id,bot_id,actor_id,space_key,model_revision_snapshot,
        configured_model_id,actual_execution_channel,actual_model_version,connection_id,billing_owner,run_state,captured_at,finalized_at
        FROM wb30_run_models WHERE tenant_id=$1 AND run_id=$2 AND (space_key<>'personal' OR actor_id=$3)`,
          [t, runId, actorId],
        );
        if (!r) return null;
        const space = spaceSchema.parse(
          r.space_key === 'personal' ? { kind: 'personal' } : { kind: 'project', projectId: r.space_key.slice(8) },
        );
        invariant(wb30SpaceKey(space) === r.space_key);
        if (!(await scope.visible(space, r.actor_id))) return null;
        return {
          tenantId: t,
          runId,
          requestId: r.request_id,
          botId: r.bot_id,
          actorId: r.actor_id,
          space,
          modelRevisionSnapshot: r.model_revision_snapshot,
          configuredModelId: r.configured_model_id,
          actualExecutionChannel: r.actual_execution_channel,
          actualModelVersion: r.actual_model_version,
          connectionId: r.connection_id,
          billingOwner: r.billing_owner,
          runState: r.run_state,
          capturedAt: timestamp.parse(r.captured_at),
          finalizedAt: timestamp.nullable().parse(r.finalized_at),
        };
      }),
    saveRunSnapshot: (s, tx) =>
      change(scope, tx, async (db) => {
        invariant(
          s.tenantId === tenantId &&
            db.pending?.type === 'wb30_budget' &&
            db.pending.resource === s.requestId &&
            isDeepStrictEqual(db.pending.space, s.space) &&
            (await scope.visible(s.space, s.actorId)),
        );
        await db.lock('run', [s.runId]);
        const args = [
          tenantId,
          s.runId,
          s.requestId,
          s.botId,
          s.actorId,
          wb30SpaceKey(s.space),
          s.modelRevisionSnapshot,
          s.configuredModelId,
          s.actualExecutionChannel,
          s.actualModelVersion,
          s.connectionId,
          s.billingOwner,
          s.runState,
          s.capturedAt,
          s.finalizedAt,
        ];
        const added = await db.client.query(
          `INSERT INTO wb30_run_models(tenant_id,run_id,request_id,bot_id,actor_id,space_key,
        model_revision_snapshot,configured_model_id,actual_execution_channel,actual_model_version,connection_id,billing_owner,
        run_state,captured_at,finalized_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
        ON CONFLICT DO NOTHING`,
          args,
        );
        if (!added.rowCount) {
          const finalized = await db.client.query(
            `UPDATE wb30_run_models SET run_state=$13,finalized_at=$15,actual_model_version=$10
          WHERE tenant_id=$1 AND run_id=$2 AND request_id=$3 AND bot_id=$4 AND actor_id=$5 AND space_key=$6
          AND model_revision_snapshot=$7 AND configured_model_id=$8 AND actual_execution_channel=$9 AND connection_id=$11
          AND billing_owner=$12 AND captured_at=$14 AND (run_state='active' OR
          (run_state=$13 AND actual_model_version=$10 AND finalized_at IS NOT DISTINCT FROM $15))`,
            args,
          );
          if (!finalized.rowCount) requireOk(wb30Err('IDEMPOTENCY_PAYLOAD_MISMATCH', 'Run already bound.'));
        }
        return s;
      }),
  } satisfies ModelStorePort;
}
