import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { wb30Err } from '../core/contracts.ts';
import type { OperationStorePort, StoredOperationKey } from '../core/ports.ts';
import type { ModelStorePort, StoredBotModelRecord, StoredUsageLedgerRecord } from '../model/store.ts';
import type { BudgetReservationRecord } from '../model/types.ts';
import { hashedId, receiptSchema } from './operations.ts';
import { change, lockPlan } from './directory.ts';
import {
  epochFromSql,
  epochToSql,
  invariant,
  projectOf,
  requireOk,
  spaceFrom,
  timestamp,
  type Db,
  type PgScope,
} from './transaction.ts';

export function checkedTotal(values: readonly number[]) {
  const sum = values.reduce((n, value) => n + BigInt(epochToSql(value, 0)), 0n);
  return epochFromSql(String(sum), 0);
}
export function tokenCount(value: unknown) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 2147483647)
    throw new RangeError('Invalid token count');
  return value;
}
const cents = (n: number | null) => (n === null ? null : epochToSql(n, 0));
const money = (s: unknown) => (s === null ? null : epochFromSql(s, 0));
const mismatch = () =>
  requireOk(wb30Err('IDEMPOTENCY_PAYLOAD_MISMATCH', 'Request already bound to another usage record.'));
type ReadModel = (db: Db, t: string, b: string, lock: boolean) => Promise<StoredBotModelRecord | null>;
const reservationColumns = `reservation_id,tenant_id,request_id,run_id,bot_id,actor_id,billing_owner,space_kind,space_project_id,
 currency,budget_limit_cents,reserved_cents,settled_cents,state,model_revision_snapshot,configured_model_id,actual_execution_channel,
 actual_model_version,connection_id,settlement_receipt_id,settlement_revision,created_at,settled_at,updated_at`;

async function reservations(db: Db, request: string | null, owner?: string, currency?: string) {
  const { scope } = db;
  const { rows } = await db.client.query(
    `SELECT ${reservationColumns} FROM wb30_budget_reservations
    WHERE tenant_id=$1 AND ($2::text IS NULL OR request_id=$2) AND ($3::text IS NULL OR (billing_owner=$3 AND currency=$4))
    AND (space_kind='project' OR actor_id=$5) ORDER BY request_id`,
    [scope.actor.tenantId, request, owner, currency, scope.actor.actorId],
  );
  const result: BudgetReservationRecord[] = [];
  for (const r of rows) {
    const space = spaceFrom(r);
    if (!(await scope.visible(space, r.actor_id))) continue;
    result.push({
      reservationId: r.reservation_id,
      tenantId: r.tenant_id,
      requestId: r.request_id,
      runId: r.run_id,
      botId: r.bot_id,
      actorId: r.actor_id,
      billingOwner: r.billing_owner,
      space,
      currency: r.currency,
      budgetLimitCents: money(r.budget_limit_cents),
      reservedCents: epochFromSql(r.reserved_cents, 0),
      settledCents: money(r.settled_cents),
      state: r.state,
      modelRevisionSnapshot: r.model_revision_snapshot,
      configuredModelId: r.configured_model_id,
      actualExecutionChannel: r.actual_execution_channel,
      actualModelVersion: r.actual_model_version,
      connectionId: r.connection_id,
      settlementReceiptId: r.settlement_receipt_id,
      settlementRevision: r.settlement_revision,
      createdAt: timestamp.parse(r.created_at),
      settledAt: timestamp.nullable().parse(r.settled_at),
      updatedAt: timestamp.parse(r.updated_at),
    });
  }
  checkedTotal(
    result.map((r) => (r.state === 'reserved' ? r.reservedCents : r.state === 'settled' ? (r.settledCents ?? 0) : 0)),
  );
  return result;
}

async function usage(db: Db, request: string | null, b?: string) {
  const { scope } = db;
  const { rows } = await db.client.query(
    `SELECT l.tenant_id,l.request_id,l.bot_id,l.run_id,l.conversation_id,l.space_kind,
    l.space_project_id,l.actor_id,l.billing_owner,l.model_revision_snapshot,l.configured_model_id,l.actual_execution_channel,
    l.actual_model_version,l.connection_id,l.input_tokens,l.output_tokens,l.total_tokens,l.cost_cents,l.currency,l.cost_status,
    l.receipt_revision,l.last_receipt_id,l.recorded_at,l.updated_at,c.request_id cache_id,c.cached_input_tokens
    FROM wb30_usage_ledger l LEFT JOIN wb30_usage_cache_counts c USING(tenant_id,request_id)
    WHERE l.tenant_id=$1 AND ($2::text IS NULL OR l.request_id=$2) AND ($3::text IS NULL OR l.bot_id=$3)
    AND (l.space_kind='project' OR l.actor_id=$4) ORDER BY l.recorded_at DESC,l.request_id`,
    [scope.actor.tenantId, request, b, scope.actor.actorId],
  );
  const result: StoredUsageLedgerRecord[] = [],
    totals = new Map<string, number>();
  for (const r of rows) {
    const space = spaceFrom(r);
    if (!(await scope.visible(space, r.actor_id))) continue;
    const costCents = money(r.cost_cents);
    if (costCents !== null) totals.set(r.currency, checkedTotal([totals.get(r.currency) ?? 0, costCents]));
    result.push({
      tenantId: r.tenant_id,
      requestId: r.request_id,
      runId: r.run_id,
      botId: r.bot_id,
      actorId: r.actor_id,
      space,
      conversationId: r.conversation_id,
      modelRevisionSnapshot: r.model_revision_snapshot,
      billingOwner: r.billing_owner,
      configuredModelId: r.configured_model_id,
      actualExecutionChannel: r.actual_execution_channel,
      actualModelVersion: r.actual_model_version,
      modelVersion: r.actual_model_version,
      connectionId: r.connection_id,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      totalTokens: r.total_tokens,
      tokens: r.total_tokens,
      ...(r.cache_id ? { cachedInputTokens: tokenCount(r.cached_input_tokens) } : {}),
      costCents,
      currency: r.currency,
      costStatus: r.cost_status,
      receiptRevision: r.receipt_revision,
      lastReceiptId: r.last_receipt_id,
      recordedAt: timestamp.parse(r.recorded_at),
      updatedAt: timestamp.parse(r.updated_at),
    });
  }
  return result;
}

async function ownerLimit(db: Db, owner: string, currency: string) {
  const {
    rows: [r],
  } = await db.client.query(
    `SELECT limit_cents FROM wb30_owner_limits
    WHERE tenant_id=$1 AND billing_owner=$2 AND currency=$3 ${db.pending ? 'FOR SHARE' : ''}`,
    [db.scope.actor.tenantId, owner, currency],
  );
  return r ? epochFromSql(r.limit_cents, 0) : null;
}

async function visibleOwner(db: Db, owner: string) {
  const { scope } = db;
  const { rows } = await db.client.query(
    `SELECT space_kind,space_project_id,owner_actor_id FROM wb30_bot_models
    WHERE tenant_id=$1 AND billing_owner=$2 AND (space_kind='project' OR owner_actor_id=$3) AND policy_epoch=$4::bigint
    UNION SELECT space_kind,space_project_id,actor_id FROM wb30_budget_reservations
    WHERE tenant_id=$1 AND billing_owner=$2 AND (space_kind='project' OR actor_id=$3)`,
    [scope.actor.tenantId, owner, scope.actor.actorId, String(scope.actor.policyEpoch)],
  );
  for (const r of rows) if (await scope.visible(spaceFrom(r), r.owner_actor_id)) return true;
  return false;
}

// The frozen service reads the model before it discloses requestId, and currency
// after it. Acquire K on first request lookup and re-read the model under L.
export function ledgerStore(scope: PgScope, reads: WeakMap<Db, StoredBotModelRecord>, model: ReadModel) {
  const { tenantId, actorId } = scope.actor;
  const locked = new WeakMap<Db, { id: string; owner: string; currency: string }>();
  async function lockPool(db: Db, id: string, owner: string, currency: string) {
    const bound = locked.get(db);
    if (bound) {
      if (bound.id !== id || bound.owner !== owner || bound.currency !== currency) mismatch();
      return;
    }
    for (const { domain, ids } of lockPlan({ owner: [[owner, currency]], request: [[id]] })) await db.lock(domain, ids);
    await ownerLimit(db, owner, currency);
    await db.client.query(`SELECT FROM wb30_budget_reservations WHERE tenant_id=$1 AND request_id=$2 FOR UPDATE`, [
      tenantId,
      id,
    ]);
    await db.client.query(`SELECT FROM wb30_usage_ledger WHERE tenant_id=$1 AND request_id=$2 FOR UPDATE`, [
      tenantId,
      id,
    ]);
    locked.set(db, { id, owner, currency });
  }
  async function prepare(db: Db, id: string) {
    const op = db.pending;
    if (!op || op.type !== 'wb30_budget') return;
    if (op.entityId) {
      invariant(op.resource === id);
      return;
    }
    await db.entity(op.type, id, hashedId('req', id));
    requireOk(await db.checkPolicy(op.space, true));
    const pre = reads.get(db);
    const r = (await reservations(db, id))[0],
      l = (await usage(db, id))[0];
    const anchor = r ?? l;
    const bot = pre?.botId ?? anchor?.botId;
    if (!bot) return;
    const current = await model(db, tenantId, bot, true);
    if (!current) requireOk(wb30Err('NOT_FOUND', 'Bot unavailable.'));
    if (pre && !isDeepStrictEqual(pre, current))
      requireOk(wb30Err('REVISION_CONFLICT', 'Model changed.', { currentRevision: current?.modelRevision }));
    if (anchor && (anchor.botId !== bot || !isDeepStrictEqual(anchor.space, op.space))) mismatch();
    if (r && l && (r.botId !== l.botId || r.runId !== l.runId || r.billingOwner !== l.billingOwner)) mismatch();
    if (anchor?.currency) await lockPool(db, id, anchor.billingOwner, anchor.currency);
    if (op.action.endsWith('.reserve') && l && !r) mismatch();
    if (op.action.endsWith('.record') && r && !l) mismatch();
    if (r?.state === 'released' && op.action.includes('.ledger.')) mismatch();
  }
  return {
    getOwnerBudgetLimit: (t, owner, currency, tx) =>
      scope.read(tx, async (db) => {
        if (t !== tenantId || !(await visibleOwner(db, owner))) return null;
        if (db.pending?.type === 'wb30_budget' && db.pending.resource)
          await lockPool(db, db.pending.resource, owner, currency);
        return ownerLimit(db, owner, currency);
      }),
    getBudgetReservationByRequest: (t, id, tx) =>
      scope.read(tx, async (db) => {
        if (t !== tenantId) return null;
        await prepare(db, id);
        return (await reservations(db, id))[0] ?? null;
      }),
    listBudgetReservationsByOwner: (t, owner, currency, tx) =>
      scope.read(tx, async (db) => (t === tenantId ? reservations(db, null, owner, currency) : [])),
    saveBudgetReservation: (r, tx) =>
      change(scope, tx, async (db) => {
        const op = db.pending;
        invariant(
          op &&
            r.tenantId === tenantId &&
            isDeepStrictEqual(r.space, op.space) &&
            (await scope.visible(r.space, r.actorId)),
        );
        invariant(op.type === 'wb30_budget' && op.resource === r.requestId);
        await lockPool(db, r.requestId, r.billingOwner, r.currency);
        const ids = [
          tenantId,
          r.requestId,
          r.reservationId,
          r.botId,
          r.runId,
          r.actorId,
          r.billingOwner,
          r.currency,
          r.space.kind,
          projectOf(r.space),
        ];
        if (r.settlementRevision === 0) {
          const bot = reads.get(db);
          invariant(
            bot &&
              bot.botId === r.botId &&
              r.billingOwner === bot.billingOwner &&
              r.actorId === actorId &&
              r.state === 'reserved' &&
              r.modelRevisionSnapshot === bot.modelRevision &&
              r.configuredModelId === bot.defaultModelId &&
              r.connectionId === bot.connectionId,
          );
          const connection = await db.client.query(
            `SELECT FROM wb30_model_connections WHERE tenant_id=$1 AND connection_id=$2
          AND status IN ('available','degraded') AND $3=ANY(supported_currencies) AND $4=ANY(allowed_billing_owners)
          AND $5=ANY(supported_model_ids) AND execution_channel=$6 AND (allowed_spaces IS NULL OR allowed_spaces @> $7::jsonb) FOR SHARE`,
            [
              tenantId,
              r.connectionId,
              r.currency,
              r.billingOwner,
              r.configuredModelId,
              r.actualExecutionChannel,
              JSON.stringify([r.space]),
            ],
          );
          if (!connection.rowCount)
            requireOk(wb30Err('CAPABILITY_UNSUPPORTED', 'Connection cannot execute this request.'));
          const owner = await ownerLimit(db, r.billingOwner, r.currency);
          const limits = [owner, bot.currency === r.currency ? bot.budgetCents : null].filter((n) => n !== null);
          const limit = limits.length ? Math.min(...limits) : null;
          invariant(limit === r.budgetLimitCents);
          // Include charges from every sibling space without exposing their rows.
          const {
            rows: [total],
          } = await db.client.query(
            `SELECT COALESCE(sum(CASE WHEN state='reserved' THEN reserved_cents
          ELSE settled_cents END),0)::text used FROM wb30_budget_reservations WHERE tenant_id=$1 AND billing_owner=$2
          AND currency=$3 AND state IN ('reserved','settled')`,
            [tenantId, r.billingOwner, r.currency],
          );
          const after = BigInt(epochToSql(r.reservedCents, 0)) + BigInt(total.used);
          if (after > BigInt(limit ?? Number.MAX_SAFE_INTEGER))
            requireOk(wb30Err('CAPABILITY_UNSUPPORTED', 'Budget exceeded.'));
          const result = await db.client.query(
            `INSERT INTO wb30_budget_reservations(${reservationColumns})
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,NULL,'reserved',$13,$14,$15,$16,$17,NULL,0,$18,NULL,$19)
          ON CONFLICT DO NOTHING RETURNING reservation_id`,
            [
              r.reservationId,
              tenantId,
              r.requestId,
              r.runId,
              r.botId,
              r.actorId,
              r.billingOwner,
              r.space.kind,
              projectOf(r.space),
              r.currency,
              cents(limit),
              cents(r.reservedCents),
              r.modelRevisionSnapshot,
              r.configuredModelId,
              r.actualExecutionChannel,
              r.actualModelVersion,
              r.connectionId,
              r.createdAt,
              r.updatedAt,
            ],
          );
          if (!result.rowCount) mismatch();
        } else {
          const result = await db.client.query(
            `UPDATE wb30_budget_reservations SET state=$11,settled_cents=$12::bigint,
          settlement_receipt_id=$13,settlement_revision=settlement_revision+1,settled_at=$14,updated_at=$15
          WHERE tenant_id=$1 AND request_id=$2 AND reservation_id=$3 AND bot_id=$4 AND run_id=$5 AND actor_id=$6
          AND billing_owner=$7 AND currency=$8 AND space_kind=$9 AND space_project_id IS NOT DISTINCT FROM $10
          AND settlement_revision=$16 AND state='reserved' AND reserved_cents=$17::bigint`,
            [
              ...ids,
              r.state,
              cents(r.settledCents),
              r.settlementReceiptId,
              r.settledAt,
              r.updatedAt,
              r.settlementRevision - 1,
              cents(r.reservedCents),
            ],
          );
          if (!result.rowCount) mismatch();
        }
        op.changed = true;
        return r;
      }),
    getUsageEntryByRequest: (t, id, tx) =>
      scope.read(tx, async (db) => {
        if (t !== tenantId) return null;
        await prepare(db, id);
        return (await usage(db, id))[0] ?? null;
      }),
    listUsageEntriesForBot: (t, b, tx) => scope.read(tx, async (db) => (t === tenantId ? usage(db, null, b) : [])),
    upsertUsageEntry: (r, tx) =>
      change(scope, tx, async (db) => {
        const op = db.pending;
        invariant(
          op &&
            r.tenantId === tenantId &&
            isDeepStrictEqual(r.space, op.space) &&
            (await scope.visible(r.space, r.actorId)),
        );
        const currency = r.currency ?? locked.get(db)?.currency ?? reads.get(db)?.currency;
        if (op.type === 'wb30_budget') invariant(op.resource === r.requestId);
        else {
          // A secondary charge is only legal inside a planned, atomic bot effect.
          const bot = reads.get(db);
          invariant(
            db.depth > 0 &&
              op.changed &&
              op.resource === r.botId &&
              bot?.botId === r.botId &&
              bot.billingOwner === r.billingOwner &&
              currency === bot.currency &&
              r.actorId === actorId &&
              db.locks.has(
                JSON.stringify([
                  'entity',
                  tenantId,
                  scope.session.issuerFingerprint,
                  'wb30_budget',
                  hashedId('req', r.requestId),
                ]),
              ) &&
              db.locks.has(JSON.stringify(['owner', tenantId, r.billingOwner, currency])) &&
              db.locks.has(JSON.stringify(['request', tenantId, r.requestId])),
          );
        }
        if (currency) await lockPool(db, r.requestId, r.billingOwner, currency);
        else await db.lock('request', [r.requestId]);
        if (op.action === 'wb30.model.ledger.record' && r.receiptRevision === 1) {
          const bot = reads.get(db);
          if (
            !bot ||
            bot.botId !== r.botId ||
            bot.billingOwner !== r.billingOwner ||
            bot.connectionId !== r.connectionId ||
            bot.defaultModelId !== r.configuredModelId ||
            bot.modelRevision !== r.modelRevisionSnapshot
          ) {
            const pinned = await db.client.query(
              `SELECT FROM wb30_run_models WHERE tenant_id=$1 AND run_id=$2 AND request_id=$3
            AND bot_id=$4 AND actor_id=$5 AND billing_owner=$6 AND connection_id=$7 AND configured_model_id=$8
            AND model_revision_snapshot=$9 AND actual_execution_channel=$10 FOR SHARE`,
              [
                tenantId,
                r.runId,
                r.requestId,
                r.botId,
                actorId,
                r.billingOwner,
                r.connectionId,
                r.configuredModelId,
                r.modelRevisionSnapshot,
                r.actualExecutionChannel,
              ],
            );
            if (!pinned.rowCount) mismatch();
          }
        }
        for (const n of [r.inputTokens, r.outputTokens, r.totalTokens, r.cachedInputTokens])
          if (n !== null && n !== undefined && (!Number.isInteger(n) || n < 0 || n > 2147483647))
            requireOk(wb30Err('VALIDATION_ERROR', 'Invalid token count.'));
        const result = await db.client.query(
          `INSERT INTO wb30_usage_ledger AS l (tenant_id,request_id,bot_id,run_id,conversation_id,
        space_kind,space_project_id,actor_id,billing_owner,model_revision_snapshot,configured_model_id,actual_execution_channel,
        actual_model_version,connection_id,input_tokens,output_tokens,total_tokens,cost_cents,currency,cost_status,receipt_revision,
        last_receipt_id,recorded_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
        $18::bigint,$19,$20,$21,$22,$23,$24)
        ON CONFLICT ON CONSTRAINT wb30_usage_ledger_tenant_request_uniq DO UPDATE SET input_tokens=$15,output_tokens=$16,
        total_tokens=$17,cost_cents=$18::bigint,currency=$19,cost_status=$20,receipt_revision=$21,last_receipt_id=$22,updated_at=$24
        WHERE l.bot_id=$3 AND l.run_id=$4 AND l.space_kind=$6 AND l.space_project_id IS NOT DISTINCT FROM $7 AND l.actor_id=$8
        AND l.billing_owner=$9 AND l.model_revision_snapshot=$10 AND l.configured_model_id=$11 AND l.actual_execution_channel=$12
        AND l.actual_model_version=$13 AND l.connection_id=$14 AND l.receipt_revision=1 AND $21=2 AND l.last_receipt_id<>$22
        AND l.cost_status='pending_verification' AND $20='verified' AND (l.currency IS NULL OR l.currency=$19)
        RETURNING receipt_revision`,
          [
            tenantId,
            r.requestId,
            r.botId,
            r.runId,
            r.conversationId,
            r.space.kind,
            projectOf(r.space),
            r.actorId,
            r.billingOwner,
            r.modelRevisionSnapshot,
            r.configuredModelId,
            r.actualExecutionChannel,
            r.actualModelVersion,
            r.connectionId,
            tokenCount(r.inputTokens),
            tokenCount(r.outputTokens),
            tokenCount(r.totalTokens),
            cents(r.costCents),
            r.currency,
            r.costStatus,
            r.receiptRevision,
            r.lastReceiptId,
            r.recordedAt,
            r.updatedAt,
          ],
        );
        if (!result.rowCount) mismatch();
        if (r.cachedInputTokens !== undefined)
          await db.client.query(
            `INSERT INTO wb30_usage_cache_counts(tenant_id,request_id,cached_input_tokens)
        VALUES($1,$2,$3) ON CONFLICT (tenant_id,request_id) DO UPDATE SET cached_input_tokens=excluded.cached_input_tokens`,
            [tenantId, r.requestId, tokenCount(r.cachedInputTokens)],
          );
        op.changed = true;
        return r;
      }),
  } satisfies Omit<
    ModelStorePort,
    'getBotModel' | 'saveBotModel' | 'listConnections' | 'getConnection' | 'getRunSnapshot' | 'saveRunSnapshot'
  >;
}

// Budget receipts use reservationId, ledger receipts use requestId. Validate both
// aliases against the same locked row instead of conflating their public IDs.
export async function publishBudget(
  db: Db,
  key: StoredOperationKey,
  u: Parameters<OperationStorePort['markCommitted']>[1],
) {
  const { pending: op, scope, client } = db;
  invariant(
    op &&
      op.type === 'wb30_budget' &&
      !op.final &&
      op.operationId === key.operationId &&
      op.tenantId === key.tenantId &&
      op.actorId === key.actorId &&
      op.resource &&
      op.entityId === hashedId('req', op.resource),
  );
  const id = op.resource,
    receipt = receiptSchema.parse(u.receipt);
  const reservation = (await reservations(db, id))[0],
    entry = (await usage(db, id))[0];
  const ledger = op.action.includes('.ledger.');
  const rev = ledger
    ? 'ledger-' + entry?.receiptRevision
    : op.action.endsWith('.reserve')
      ? reservation?.modelRevisionSnapshot
      : (op.action.endsWith('.release') ? 'release-' : 'settle-') + reservation?.settlementRevision;
  invariant(
    (ledger ? entry : reservation) &&
      (op.changed || z.object({ deduplicated: z.literal(true) }).safeParse(u.responseData).success) &&
      u.resourceId === (ledger ? id : reservation?.reservationId) &&
      u.revision === rev &&
      receipt.revision === rev &&
      receipt.operationId === op.operationId &&
      receipt.resourceId === u.resourceId,
  );
  const ids = [op.tenantId, op.actorId, op.operationId],
    issuer = scope.session.issuerFingerprint;
  const {
    rows: [prev],
  } = await client.query(
    `SELECT max(s.entity_version) version,
    bool_or(o.resource_id IS DISTINCT FROM $4 AND o.resource_id IS DISTINCT FROM $5) collision
    FROM wb30_sync_mutations s JOIN wb30_operations o USING(tenant_id,actor_id,operation_id)
    WHERE s.tenant_id=$1 AND s.issuer_fingerprint=$2 AND s.entity_type='wb30_budget' AND s.entity_id=$3 AND s.committed`,
    [op.tenantId, issuer, op.entityId, id, reservation?.reservationId],
  );
  invariant(!prev.collision);
  const next = epochToSql((prev.version === null ? 0 : epochFromSql(prev.version, 1)) + 1, 1);
  invariant(
    (
      await client.query(
        `UPDATE wb30_sync_mutations SET entity_id=$6,entity_version=$7::bigint,committed=true
    WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND issuer_fingerprint=$4 AND idempotency_key=$5 AND NOT committed`,
        [...ids, issuer, scope.key, op.entityId, next],
      )
    ).rowCount === 1,
  );
  invariant(
    (
      await client.query(
        `UPDATE wb30_operations SET state='committed',resource_id=$4,revision=$5,receipt_json=$6,
    response_json=$7,http_status=$8,updated_at=$9 WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND state='pending'`,
        [...ids, u.resourceId, u.revision, receipt, JSON.stringify(u.responseData), u.httpStatus, u.updatedAt],
      )
    ).rowCount === 1,
  );
  op.final = 'committed';
  op.resource = u.resourceId;
  op.resultRevision = u.revision;
}
