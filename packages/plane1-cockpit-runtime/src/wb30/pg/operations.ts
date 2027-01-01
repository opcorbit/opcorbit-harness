import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Wb30Cmd, Wb30Error, Wb30Receipt, Wb30Result } from '../core/contracts.ts';
import { WB30_ERROR_HTTP_STATUS, wb30Err, wb30Ok, type Wb30OutboxEvent } from '../core/contracts.ts';
import { sha256Hex } from '../core/schema.ts';
import { executeIdempotentCommand, sanitizeWb30AuditMetadata } from '../core/idempotency.ts';
import type {
  AuditPort,
  OperationBeginInput,
  OperationBeginResult,
  OperationStorePort,
  OutboxPort,
  StoredOperationEntry,
  StoredOperationKey,
} from '../core/ports.ts';
import {
  answer,
  businessEffect,
  epochFromSql,
  epochToSql,
  identifier,
  invariant,
  jsonObject,
  projectOf,
  requireOk,
  spaceFrom,
  timestamp,
  type Db,
  type PgScope,
} from './transaction.ts';

// Central dispatch for the frozen write actions. A reservation cannot publish until
// its repository has locked a matching aggregate and recorded the actual effect.
const types = new Map([
  ['wb30.directory.bot.create', 'wb30_bot'],
  ['wb30.directory.bot.copy', 'wb30_bot'],
  ['wb30.directory.bot.pause', 'wb30_bot'],
  ['wb30.directory.bot.resume', 'wb30_bot'],
  ['wb30.directory.bot.update_draft', 'wb30_bot'],
  ['wb30.directory.preview.create', 'wb30_preview'],
  ['wb30.role.patch', 'wb30_role'],
  ['wb30.role.trial.create', 'wb30_trial'],
  ['wb30.access.bot.patch', 'wb30_access'],
  ['wb30.model.patch', 'wb30_model'],
  ['wb30.model.budget.reserve', 'wb30_budget'],
  ['wb30.model.budget.settle', 'wb30_budget'],
  ['wb30.model.budget.release', 'wb30_budget'],
  ['wb30.model.ledger.record', 'wb30_budget'],
  ['wb30.model.ledger.reconcile_late_receipt', 'wb30_budget'],
  ['wb30.knowledge.links.patch', 'wb30_knowledge'],
  ['wb30.knowledge.preference.create', 'wb30_preference'],
  ['wb30.knowledge.preference.confirm', 'wb30_preference'],
  ['wb30.knowledge.preference.revoke', 'wb30_preference'],
  ['wb30.evidence.bookmark.create', 'wb30_bookmark'],
  ['wb30.evidence.artifact.create', 'wb30_artifact'],
  ['wb30.evidence.plan.tasks.create', 'wb30_plan_tasks'],
  ['wb30.thread.conversation.create', 'wb30_thread'],
  ['wb30.thread.turn.create', 'wb30_thread'],
  ['wb30.thread.archive', 'wb30_thread'],
  ['wb30.thread.restore', 'wb30_thread'],
  ['wb30.thread.reference.bind', 'wb30_thread'],
  ['wb30.thread.branch.create', 'wb30_branch'],
  ['wb30.thread.run.stop', 'wb30_run'],
  ['wb30.evidence.attachment.create', 'wb30_attachment'],
  ['wb30.evidence.context.stage', 'wb30_context'],
  ['wb30.home.task.completion', 'wb30_task'],
  ['wb30.home.decision.submit', 'wb30_decision'],
  ['wb30.home.decision.deferral', 'wb30_decision_deferral'],
]);

function entityType(action: string) {
  if (/^wb30\.access\.tool\.[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(action)) return 'wb30_confirmation';
  return types.get(action);
}

export function hashedId(tag: string, ...ids: readonly string[]) {
  return tag + '_' + sha256Hex(JSON.stringify(ids));
}

export const receiptSchema = z.strictObject({
  operationId: identifier,
  resourceId: identifier,
  revision: identifier,
  receiptId: identifier,
  persistedAt: z.iso.datetime(),
  serverVerified: z.literal(true),
});
const errorCode = z
  .custom<
    keyof typeof WB30_ERROR_HTTP_STATUS
  >((code) => typeof code === 'string' && Object.hasOwn(WB30_ERROR_HTTP_STATUS, code))
  .nullable();
const spaceColumns = { space_kind: z.string(), space_project_id: z.string().nullable() };
const operationRow = z.object({
  ...spaceColumns,
  tenant_id: z.string(),
  actor_id: z.string(),
  operation_id: identifier,
  action: identifier,
  payload_sha256: z.hash('sha256'),
  state: z.enum(['pending', 'committed', 'rejected']),
  resource_id: identifier.nullable(),
  revision: identifier.nullable(),
  receipt_json: z.unknown(),
  response_json: z.unknown(),
  http_status: z.literal([200, 201, 202, 400, 401, 403, 404, 409, 422, 423]),
  error_code: errorCode,
  error_message: z.string().nullable(),
  retryable: z.boolean(),
  created_at: timestamp,
  updated_at: timestamp,
  issuer_fingerprint: z.hash('sha256'),
  device_id: identifier,
  policy_epoch: z.string(),
  control_epoch: z.string(),
  idempotency_key: identifier,
  entity_type: z.string(),
  committed: z.boolean(),
  outbox_operation_id: z.hash('sha256'),
});
const auditRow = z.object({
  ...spaceColumns,
  audit_id: identifier,
  tenant_id: z.string(),
  actor_id: z.string(),
  actor_role: z.enum(['owner', 'member', 'reviewer', 'readonly']),
  deployment_id: z.string(),
  boot_generation: z.int(),
  policy_epoch: z.string(),
  control_epoch: z.string(),
  operation_id: identifier,
  action: identifier,
  resource_id: identifier.nullable(),
  revision: identifier.nullable(),
  outcome: z.enum(['committed', 'rejected', 'denied']),
  error_code: errorCode,
  metadata_json: jsonObject,
  created_at: timestamp,
});
const eventRow = z.object({
  ...spaceColumns,
  event_id: z.string(),
  operation_id: z.string(),
  tenant_id: z.string(),
  actor_id: z.string(),
  seq: z.int().positive(),
  event_type: z.string(),
  resource_id: z.string(),
  revision: z.string(),
  dedupe_key: z.string(),
  payload_json: jsonObject,
  created_at: timestamp,
  physical_event_id: z.hash('sha256'),
});

function tuple(key: StoredOperationKey) {
  return [key.tenantId, key.actorId, identifier.parse(key.operationId)];
}
function hash(values: readonly unknown[]) {
  return sha256Hex(JSON.stringify(values));
}

async function find(db: Db, key: StoredOperationKey, lock = false): Promise<StoredOperationEntry | null> {
  const { scope, client } = db;
  scope.check(key.tenantId, key.actorId);
  const ids = tuple(key);
  const { session, actor } = scope;
  const { rows } = await client.query(
    `SELECT o.tenant_id,o.actor_id,o.operation_id,o.action,o.space_kind,o.space_project_id,
    o.payload_sha256,o.state,o.resource_id,o.revision,o.receipt_json,o.response_json,o.http_status,o.error_code,
    o.error_message,o.retryable,o.created_at,o.updated_at,s.issuer_fingerprint,s.device_id,s.policy_epoch,s.control_epoch,
    s.idempotency_key,s.entity_type,s.committed,s.outbox_operation_id
    FROM wb30_operations o LEFT JOIN wb30_sync_mutations s USING(tenant_id,actor_id,operation_id)
    WHERE o.tenant_id=$1 AND o.actor_id=$2 AND o.operation_id=$3 ${lock ? 'FOR UPDATE OF o' : ''}`,
    ids,
  );
  if (scope.key !== undefined) {
    const {
      rows: [claimed],
    } = await client.query<{ actor_id: string; operation_id: string }>(
      `SELECT actor_id,operation_id
      FROM wb30_sync_mutations WHERE tenant_id=$1 AND issuer_fingerprint=$2 AND idempotency_key=$3 ${lock ? 'FOR UPDATE' : ''}`,
      [actor.tenantId, session.issuerFingerprint, scope.key],
    );
    if (claimed && (claimed.actor_id !== actor.actorId || claimed.operation_id !== key.operationId))
      requireOk(wb30Err('IDEMPOTENCY_PAYLOAD_MISMATCH', 'Synchronization key already bound.'));
  }
  if (!rows.length) return null;
  const row = operationRow.parse(rows[0]);
  const space = spaceFrom(row);
  requireOk(await scope.authority.authorize(actor, space));
  invariant(
    row.committed === (row.state === 'committed') &&
      row.outbox_operation_id === hash(ids) &&
      row.entity_type === entityType(row.action),
  );
  if (
    row.issuer_fingerprint !== session.issuerFingerprint ||
    (scope.key !== undefined &&
      (row.device_id !== session.deviceId ||
        row.idempotency_key !== scope.key ||
        epochFromSql(row.policy_epoch, 0) !== actor.policyEpoch ||
        epochFromSql(row.control_epoch, 1) !== actor.controlEpoch))
  )
    requireOk(wb30Err('IDEMPOTENCY_PAYLOAD_MISMATCH', 'Operation binding mismatch.'));
  const receipt = receiptSchema.safeParse(row.receipt_json);
  const verified =
    receipt.success &&
    receipt.data.operationId === key.operationId &&
    receipt.data.resourceId === row.resource_id &&
    receipt.data.revision === row.revision
      ? receipt.data
      : null;
  if (scope.key && row.committed) invariant(verified);
  if (row.state === 'rejected') invariant(row.error_code && row.http_status === WB30_ERROR_HTTP_STATUS[row.error_code]);
  return {
    tenantId: row.tenant_id,
    actorId: row.actor_id,
    operationId: row.operation_id,
    space,
    action: row.action,
    payloadSha256: row.payload_sha256,
    state: row.state,
    resourceId: row.resource_id,
    revision: row.revision,
    receipt: verified,
    responseData: verified ? row.response_json : null,
    httpStatus: row.http_status,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    retryable: row.retryable,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function publish(db: Db, key: StoredOperationKey, update: Parameters<OperationStorePort['markCommitted']>[1]) {
  const { scope, client, pending: op } = db;
  const ids = tuple(key);
  invariant(
    op?.operationId === key.operationId && op.changed && !op.final && op.entityId && op.resource === update.resourceId,
  );
  scope.check(key.tenantId, key.actorId);
  invariant(op.resultRevision === update.revision);
  const receipt = receiptSchema.parse(update.receipt);
  invariant(
    receipt.operationId === op.operationId &&
      receipt.resourceId === op.resource &&
      receipt.revision === update.revision &&
      (!op.receiptId || op.receiptId === receipt.receiptId),
  );
  const { issuerFingerprint } = scope.session;
  // The K lock predates the business row locks. A separate statement sees the previous winner.
  const {
    rows: [previous],
  } = await client.query<{ version: string | null; collision: boolean }>(
    `SELECT max(s.entity_version) version,
    bool_or(o.resource_id IS DISTINCT FROM $5 OR (s.entity_type='wb30_decision_deferral' AND s.actor_id<>$6)) collision
    FROM wb30_sync_mutations s JOIN wb30_operations o USING(tenant_id,actor_id,operation_id)
    WHERE s.tenant_id=$1 AND s.issuer_fingerprint=$2 AND s.entity_type=$3 AND s.entity_id=$4 AND s.committed`,
    [op.tenantId, issuerFingerprint, op.type, op.entityId, op.resource, op.actorId],
  );
  invariant(previous && !previous.collision);
  const last = previous.version === null ? 0 : epochFromSql(previous.version, 1);
  const version = op.version ?? last + 1;
  invariant(version > last);
  invariant(
    (
      await client.query(
        `UPDATE wb30_sync_mutations SET entity_id=$6,entity_version=$7::bigint,committed=true
    WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND issuer_fingerprint=$4 AND idempotency_key=$5 AND NOT committed`,
        [...ids, issuerFingerprint, scope.key, op.entityId, epochToSql(version, 1)],
      )
    ).rowCount === 1,
  );
  invariant(
    (
      await client.query(
        `UPDATE wb30_operations SET state='committed',resource_id=$4,revision=$5,
    receipt_json=$6,response_json=$7,http_status=$8,updated_at=$9
    WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND state='pending'`,
        [
          ...ids,
          op.resource,
          update.revision,
          JSON.stringify(receipt),
          JSON.stringify(update.responseData),
          update.httpStatus,
          update.updatedAt,
        ],
      )
    ).rowCount === 1,
  );
  op.final = 'committed';
}

// The frozen begin port has two outcomes. Feed resolveExistingEntry a rejection
// for this request only. Never persist it or disclose the other binding's data.
function refused(input: OperationBeginInput, error: Wb30Error): OperationBeginResult {
  return {
    status: 'existing',
    entry: {
      tenantId: input.tenantId,
      actorId: input.actorId,
      operationId: input.operationId,
      action: input.action,
      space: input.space,
      payloadSha256: input.payloadSha256,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
      state: 'rejected',
      resourceId: null,
      revision: null,
      receipt: null,
      responseData: null,
      httpStatus: error.httpStatus,
      errorCode: error.code,
      errorMessage: error.message,
      retryable: error.retryable,
    },
  };
}

function operations(scope: PgScope, recheck: (db: Db, entry: StoredOperationEntry) => Promise<void>): OperationStorePort {
  const read = async (db: Db, key: StoredOperationKey, lock = false) => {
    const entry = await find(db, key, lock);
    if (entry && !lock && scope.key !== undefined && entry.action.startsWith('wb30.home.'))
      requireOk(await db.checkPolicy(entry.space, false));
    if (entry?.state === 'committed') await recheck(db, entry);
    return entry;
  };
  const existing = async (db: Db, input: OperationBeginInput): Promise<OperationBeginResult | null> => {
    const result = await answer(async () => {
      requireOk(
        input.action.startsWith('wb30.home.')
          ? await db.checkPolicy(input.space, false)
          : await scope.authority.authorize(scope.actor, input.space),
      );
      return wb30Ok(await read(db, input, true));
    });
    if (!result.ok) return refused(input, result.error);
    return result.data ? { status: 'existing', entry: result.data } : null;
  };
  return {
    get: (key, tx) =>
      scope.read(tx, async (db) => {
        // get has no request envelope. Hide inaccessible entries from lookupOperation.
        // For a write, the frozen executor continues into tryBegin, which checks both
        // bindings under lock and can return the exact error for that envelope.
        const result = await answer(async () => wb30Ok(await read(db, key)));
        return result.ok ? result.data : null;
      }),
    tryBegin: (input, tx) =>
      scope.write(tx, async (db) => {
        const { actorId, tenantId, operationId, space, action } = input;
        if (tenantId !== scope.actor.tenantId || actorId !== scope.actor.actorId) {
          const denied = wb30Err('FORBIDDEN', 'Identity mismatch.');
          invariant(!denied.ok);
          return refused(input, denied.error);
        }
        const type = entityType(action);
        invariant(type && !db.pending && scope.key);
        const ids = tuple(input);
        const { issuerFingerprint, deviceId } = scope.session;
        await db.lock('operation', [actorId, operationId]);
        await db.lock('sync', [issuerFingerprint, scope.key]);
        const prior = await existing(db, input);
        if (prior) return prior;
        const { client } = db;
        await client.query('SAVEPOINT wb30_acquire');
        const parent = await client.query(
          `INSERT INTO wb30_operations(tenant_id,actor_id,operation_id,action,space_kind,
        space_project_id,payload_sha256,state,http_status,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,'pending',202,$8,$9)
        ON CONFLICT ON CONSTRAINT wb30_operations_tenant_actor_op_uniq DO NOTHING RETURNING id`,
          [...ids, action, space.kind, projectOf(space), input.payloadSha256, input.createdAt, input.updatedAt],
        );
        const sync =
          parent.rowCount &&
          (await client.query(
            `INSERT INTO wb30_sync_mutations(tenant_id,actor_id,operation_id,
        issuer_fingerprint,device_id,protocol_version,policy_epoch,control_epoch,idempotency_key,entity_type,outbox_operation_id)
        VALUES($1,$2,$3,$4,$5,1,$6::bigint,$7::bigint,$8,$9,$10)
        ON CONFLICT (tenant_id,issuer_fingerprint,idempotency_key) DO NOTHING RETURNING operation_id`,
            [
              ...ids,
              issuerFingerprint,
              deviceId,
              epochToSql(scope.actor.policyEpoch, 0),
              epochToSql(scope.actor.controlEpoch, 1),
              scope.key,
              type,
              hash(ids),
            ],
          ));
        if (!sync || sync.rowCount !== 1) {
          await client.query('ROLLBACK TO SAVEPOINT wb30_acquire');
          await client.query('RELEASE SAVEPOINT wb30_acquire');
          const winner = await existing(db, input);
          invariant(winner);
          return winner;
        }
        const acquired = await answer(async () => wb30Ok(await find(db, input)));
        if (!acquired.ok) await client.query('ROLLBACK TO SAVEPOINT wb30_acquire');
        await client.query('RELEASE SAVEPOINT wb30_acquire');
        if (!acquired.ok) return refused(input, acquired.error);
        db.pending = { ...input, type };
        invariant(acquired.data);
        return { status: 'acquired' as const, entry: acquired.data };
      }),
    markCommitted: (key, update, tx) =>
      scope.write(tx, async (db) => {
        await publish(db, key, update);
        const entry = await find(db, key);
        invariant(entry?.receipt);
        return entry;
      }),
    markRejected: (key, update, tx) =>
      scope.write(tx, async (db) => {
        scope.check(key.tenantId, key.actorId);
        const op = db.pending;
        invariant(op && op.operationId === key.operationId && !op.final && !op.changed);
        invariant(
          (
            await db.client.query(
              `UPDATE wb30_operations SET state='rejected',error_code=$4,http_status=$5,
          error_message=$6,retryable=$7,resource_id=$8,revision=$9,updated_at=$10
          WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND state='pending'`,
              [
                ...tuple(key),
                update.errorCode,
                update.httpStatus,
                update.errorMessage,
                update.retryable,
                update.resourceId ?? null,
                update.revision ?? null,
                update.updatedAt,
              ],
            )
          ).rowCount === 1,
        );
        op.final = 'rejected';
        const entry = await find(db, key);
        invariant(entry);
        return entry;
      }),
  } satisfies OperationStorePort;
}

function audits(scope: PgScope): AuditPort {
  return {
    append: (r, tx) =>
      scope.write(tx, async (db) => {
        scope.check(r.tenantId, r.actorId);
        const a = scope.actor;
        invariant(
          r.actorRole === a.role &&
            r.deploymentId === a.deploymentId &&
            r.bootGeneration === a.bootGeneration &&
            r.policyEpoch === a.policyEpoch &&
            r.controlEpoch === a.controlEpoch,
        );
        await db.lock('audit', [r.actorId, r.operationId]);
        await db.client.query(
          `INSERT INTO wb30_audit(audit_id,tenant_id,actor_id,actor_role,deployment_id,boot_generation,
        policy_epoch,control_epoch,operation_id,action,space_kind,space_project_id,resource_id,revision,outcome,error_code,
        metadata_json,created_at) VALUES($1,$2,$3,$4,$5,$6,$7::bigint,$8::bigint,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
          [
            r.auditId,
            r.tenantId,
            r.actorId,
            r.actorRole,
            r.deploymentId,
            r.bootGeneration,
            epochToSql(r.policyEpoch, 0),
            epochToSql(r.controlEpoch, 0),
            r.operationId,
            r.action,
            r.space.kind,
            projectOf(r.space),
            r.resourceId,
            r.revision,
            r.outcome,
            r.errorCode,
            JSON.stringify(sanitizeWb30AuditMetadata(r.metadata)),
            r.createdAt,
          ],
        );
        const op = db.pending;
        if (op) {
          invariant(r.operationId === op.operationId && r.action === op.action && r.outcome !== 'denied' && !op.audited);
          invariant(isDeepStrictEqual(r.space, op.space));
          if (r.outcome === 'committed') invariant(r.revision === op.resultRevision && r.resourceId === op.resource);
          op.audited = r.outcome;
          op.rejection = r.errorCode ?? undefined;
        }
      }),
    listByTenant: (tenant, filter) =>
      scope.read(undefined, async (db) => {
        scope.check(tenant, filter?.actorId);
        const { rows } = await db.client.query(
          `SELECT audit_id,tenant_id,actor_id,actor_role,deployment_id,boot_generation,
        policy_epoch,control_epoch,operation_id,action,space_kind,space_project_id,resource_id,revision,outcome,error_code,
        metadata_json,created_at FROM wb30_audit WHERE tenant_id=$1 AND actor_id=$2 AND ($3::text IS NULL OR operation_id=$3)
        AND ($4::text IS NULL OR action=$4) ORDER BY created_at,audit_id`,
          [tenant, scope.actor.actorId, filter?.operationId ?? null, filter?.action ?? null],
        );
        const result = [];
        for (const raw of rows) {
          const r = auditRow.parse(raw),
            space = spaceFrom(r);
          if (await scope.visible(space, r.actor_id))
            result.push({
              auditId: r.audit_id,
              tenantId: tenant,
              actorId: r.actor_id,
              actorRole: r.actor_role,
              deploymentId: r.deployment_id,
              bootGeneration: r.boot_generation,
              policyEpoch: epochFromSql(r.policy_epoch, 0),
              controlEpoch: epochFromSql(r.control_epoch, 0),
              operationId: r.operation_id,
              action: r.action,
              space,
              resourceId: r.resource_id,
              revision: r.revision,
              outcome: r.outcome,
              errorCode: r.error_code,
              metadata: r.metadata_json,
              createdAt: r.created_at,
            });
        }
        return result;
      }),
  } satisfies AuditPort;
}

async function events(db: Db, operationId: string): Promise<Wb30OutboxEvent[]> {
  const { actorId, tenantId } = db.scope.actor;
  const ids = [tenantId, actorId, operationId];
  const args = [...ids, hash(ids)];
  const { rows } = await db.client.query(
    `SELECT r.logical_event_id event_id,r.logical_operation_id operation_id,
    r.physical_event_id,e.tenant_id,e.actor_id,e.seq,e.event_type,e.space_kind,e.space_project_id,
    e.resource_id,e.revision,e.dedupe_key,e.payload_json,e.created_at
    FROM wb30_outbox e JOIN wb30_outbox_refs r ON e.event_id=r.physical_event_id
      AND e.tenant_id=r.tenant_id AND e.actor_id=r.actor_id
    WHERE r.tenant_id=$1 AND r.actor_id=$2 AND r.logical_operation_id=$3 AND e.operation_id=$4 ORDER BY e.seq`,
    args,
  );
  const {
    rows: [counts],
  } = await db.client.query<{ physical: number; logical: number }>(
    `SELECT
    (SELECT count(*)::int FROM wb30_outbox e WHERE e.tenant_id=$1 AND e.actor_id=$2
       AND (operation_id=$4 OR (operation_id=$3 AND NOT EXISTS
         (SELECT FROM wb30_outbox_refs r WHERE r.physical_event_id=e.event_id)))) physical,
    (SELECT count(*)::int FROM wb30_outbox_refs WHERE tenant_id=$1 AND actor_id=$2 AND logical_operation_id=$3) logical`,
    args,
  );
  invariant(counts && counts.physical === rows.length && counts.logical === rows.length);
  const result: Wb30OutboxEvent[] = [];
  for (const raw of rows) {
    const row = eventRow.parse(raw),
      space = spaceFrom(row);
    invariant(hash([...ids, row.seq]) === row.physical_event_id);
    requireOk(await db.scope.authority.authorize(db.scope.actor, space));
    result.push({
      eventId: row.event_id,
      operationId,
      tenantId,
      actorId,
      space,
      seq: row.seq,
      eventType: row.event_type,
      resourceId: row.resource_id,
      revision: row.revision,
      dedupeKey: row.dedupe_key,
      payload: row.payload_json,
      createdAt: row.created_at,
    });
  }
  return result;
}

function outbox(scope: PgScope): OutboxPort {
  return {
    append: (event, tx) =>
      scope.write(tx, async (db) => {
        scope.check(event.tenantId, event.actorId);
        requireOk(await scope.authority.authorize(scope.actor, event.space));
        if (db.pending)
          invariant(
            db.pending.final === 'committed' &&
              db.pending.operationId === event.operationId &&
              isDeepStrictEqual(event.space, db.pending.space) &&
              db.pending.resource === event.resourceId &&
              db.pending.resultRevision === event.revision,
          );
        const ids = tuple(event),
          physical = hash(ids),
          eventId = hash([...ids, event.seq]);
        await db.lock('outbox', [physical]);
        const previous = (await events(db, event.operationId)).find((e) => e.seq === event.seq);
        if (previous) {
          invariant(isDeepStrictEqual(previous, event));
          return { inserted: false };
        }
        invariant(isDeepStrictEqual(sanitizeWb30AuditMetadata(event.payload), event.payload));
        const insert = await db.client.query(
          `INSERT INTO wb30_outbox(event_id,tenant_id,actor_id,operation_id,seq,event_type,
        space_kind,space_project_id,resource_id,revision,dedupe_key,payload_json,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT ON CONSTRAINT wb30_outbox_operation_seq_uniq DO NOTHING RETURNING event_id`,
          [
            eventId,
            event.tenantId,
            event.actorId,
            physical,
            event.seq,
            event.eventType,
            event.space.kind,
            projectOf(event.space),
            event.resourceId,
            event.revision,
            event.dedupeKey,
            JSON.stringify(event.payload),
            event.createdAt,
          ],
        );
        if (!insert.rowCount) {
          invariant(
            isDeepStrictEqual(
              (await events(db, event.operationId)).find((e) => e.seq === event.seq),
              event,
            ),
          );
          return { inserted: false };
        }
        await db.lock('outbox_refs', [physical]);
        await db.client.query(
          `INSERT INTO wb30_outbox_refs(physical_event_id,tenant_id,actor_id,logical_event_id,logical_operation_id)
        VALUES($1,$2,$3,$4,$5)`,
          [eventId, event.tenantId, event.actorId, event.eventId, event.operationId],
        );
        return { inserted: true };
      }),
    listByOperation: (tenant, op) =>
      scope.read(undefined, (db) => {
        scope.check(tenant);
        return events(db, op);
      }),
  } satisfies OutboxPort;
}

export function operationPorts(scope: PgScope, recheck: (db: Db, entry: StoredOperationEntry) => Promise<void>) {
  const transactionRunner = { runInTransaction: scope.runInTransaction.bind(scope) };
  return {
    transactionRunner,
    operationStore: operations(scope, recheck),
    auditStore: audits(scope),
    outboxStore: outbox(scope),
    clock: scope.clock,
  };
}

export type Infrastructure = ReturnType<typeof operationPorts>;

export async function command<T>(
  scope: PgScope,
  ports: Infrastructure,
  input: Wb30Cmd,
  action: string,
  payload: unknown,
  resourceId: string,
  effect: (db: Db) => Promise<Wb30Result<T & { revision: string }>>,
) {
  if (scope.key === undefined) requireOk(wb30Err('FORBIDDEN', 'Write scope required.'));
  const { operationId, space, expectedRevision, expectedPolicyEpoch } = input;
  const cmd = { operationId, space, expectedRevision, expectedPolicyEpoch };
  return answer(() =>
    executeIdempotentCommand<unknown, T & { revision: string; receipt: Wb30Receipt }>({
      ...ports,
      actor: scope.actor,
      cmd,
      action,
      payload,
      authorize: async (actor, target) => {
        scope.assertActor(actor);
        await scope.live();
        return scope.authority.authorize(actor, target);
      },
      execute: async (tx) => {
        const result = await scope.write(tx, (db) =>
          businessEffect(tx, async () => {
            if (expectedPolicyEpoch !== scope.actor.policyEpoch) return wb30Err('REVISION_CONFLICT', 'Policy changed.');
            const result = await effect(db);
            if (result.ok) {
              invariant(db.pending);
              db.pending.resultRevision = result.data.revision;
            }
            return result;
          }),
        );
        if (!result.ok) return { ...result, resourceId, revision: result.error.currentRevision };
        const data = result.data;
        return {
          ok: true,
          resourceId,
          revision: data.revision,
          buildData: (receipt) => ({ ...data, receipt }),
          outboxEvents: [{ eventType: action, payload: { resourceId, revision: data.revision } }],
        };
      },
    }),
  );
}
