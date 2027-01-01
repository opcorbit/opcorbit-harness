import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { wb30SpaceKey } from '../access/policy.ts';
import { wb30Err, type Wb30ActorContext, type Wb30Error, type Wb30Result, type Wb30Space } from '../core/contracts.ts';
import type {
  ClockPort,
  KnowledgeRefPort,
  OperationBeginInput,
  TransactionRunnerPort,
  Wb30TransactionContext,
} from '../core/ports.ts';
import type { Wb30ThreadServicePorts } from '../thread/service.ts';

export type { Db };
export type Tx = Wb30TransactionContext;
type Actor = Wb30ActorContext;
type Scope = 'sync:read' | 'sync:write';
type Session = Readonly<{ actor: Actor; deviceId: string; issuerFingerprint: string; protocolVersion: 1 }>;
export type Verify = (proof: unknown, scope: Scope) => Promise<Session>;
export type Transact = <T>(pool: Pool, fn: (client: PoolClient) => Promise<T>) => Promise<T>;
export type Request = Readonly<
  { proof: unknown } & ({ scope: 'sync:read'; idempotencyKey?: never } | { scope: 'sync:write'; idempotencyKey: string })
>;

export interface MatterAuthority {
  canReadDraft?(actor: Actor, space: Wb30Space, botId: string, draftId: string, tx: Tx): Promise<boolean>;
  authorize: Wb30ThreadServicePorts['authorize'];
  knowledgeRefs: KnowledgeRefPort;
  canReadApproval(actor: Actor, projectId: string, receiptId: string, tx: Tx): Promise<boolean>;
  assertLive(session: Session, scope: Scope, tx?: Tx): Promise<void>;
}

export class PgUnavailable extends Error {
  constructor(readonly sqlState?: string) {
    super('WB30 PostgreSQL unavailable or inconsistent');
    this.name = 'PgUnavailable';
  }
}

class CommandRefused extends Error {
  constructor(readonly error: Wb30Error) {
    super(error.code);
  }
}

export function requireOk<T>(result: Wb30Result<T>): T {
  if (!result.ok) throw new CommandRefused(result.error);
  return result.data;
}

export async function answer<T>(fn: () => Promise<Wb30Result<T>>): Promise<Wb30Result<T>> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof CommandRefused) return { ok: false, httpStatus: error.error.httpStatus, error: error.error };
    throw error;
  }
}

export function invariant(value: unknown): asserts value {
  if (!value) throw new PgUnavailable();
}

export function epochToSql(value: unknown, min: 0 | 1): string {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new RangeError('invalid epoch');
  return String(value);
}

export function epochFromSql(value: unknown, min: 0 | 1): number {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(value)) throw new RangeError('invalid pg int8');
  const n = BigInt(value);
  if (n < BigInt(min) || n > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('pg int8 out of safe range');
  return Number(n);
}

export const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
const project = z.string().regex(/^[a-z0-9][a-z0-9_-]{2,63}$/);
export const spaceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({ kind: z.literal('project'), projectId: project }),
]);
export const refSchema = z.strictObject({
  space: spaceSchema,
  botId: identifier,
  conversationId: identifier,
  messageId: identifier,
  revision: identifier,
});
export const timestamp = z.date().transform((d) => d.toISOString());
export const jsonObject = z.record(z.string(), z.json());

export function spaceFrom(row: { space_kind: unknown; space_project_id: unknown }): Wb30Space {
  if (row.space_kind === 'personal' && row.space_project_id === null) return { kind: 'personal' };
  return spaceSchema.parse({ kind: row.space_kind, projectId: row.space_project_id });
}

export function projectOf(space: Wb30Space) {
  spaceSchema.parse(space);
  return space.kind === 'project' ? space.projectId : null;
}

export function ordered(values: readonly string[]) {
  return [...new Set(values)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

// One verified write request can acquire exactly one logical operation and one primary aggregate.
interface Pending extends OperationBeginInput {
  type: string;
  entityId?: string;
  resource?: string;
  version?: number;
  receiptId?: string;
  resultRevision?: string;
  binding?: boolean;
  changed?: boolean;
  final?: 'committed' | 'rejected';
  audited?: 'committed' | 'rejected';
  rejection?: string;
}

// Each domain is acquired in this order, including absent rows. Full keys are always re-read.
const order = [
  'operation',
  'sync',
  'entity',
  'policy',
  'project',
  'confirmation',
  'bot',
  'role',
  'access',
  'model',
  'knowledge',
  'owner',
  'request',
  'conversation',
  'message',
  'run',
  'attachment',
  'task',
  'decision',
  'deferral',
  'receipt',
  'opportunity',
  'release',
  'draft',
  'reference',
  'audit',
  'outbox',
  'outbox_refs',
] as const;
type Domain = (typeof order)[number];
const contexts = new WeakMap<Tx, Db>();
const current = new AsyncLocalStorage<Db>();

class Db {
  readonly tx: Tx = Object.freeze({ txId: randomUUID() });
  readonly locks = new Set<string>();
  private rank = -1;
  private acquire(name: string) {
    return this.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [name]);
  }
  async restoreLocks(from: number) {
    // PostgreSQL releases xact locks first acquired inside an aborted subtransaction.
    // Retain the ordering frontier and reacquire that suffix in its original lock order.
    for (const name of [...this.locks].slice(from)) await this.acquire(name);
  }
  private last = '';
  busy = false;
  nested = false;
  depth = 0;
  failed = false;
  pending?: Pending;

  constructor(
    readonly scope: PgScope,
    readonly client: PoolClient,
    readonly writable: boolean,
  ) {}

  async lock(domain: Domain, ...keys: readonly (readonly unknown[])[]) {
    invariant(this.writable);
    const rank = order.indexOf(domain);
    const names = ordered(keys.map((ids) => JSON.stringify([domain, this.scope.actor.tenantId, ...ids])));
    for (const name of names) {
      if (this.locks.has(name)) continue;
      invariant(rank > this.rank || (rank === this.rank && Buffer.compare(Buffer.from(name), Buffer.from(this.last)) > 0));
      await this.acquire(name);
      this.rank = rank;
      this.last = name;
      this.locks.add(name);
    }
    await this.scope.live(this.tx);
  }

  async entity(type: string, resource: string, entityId = resource) {
    const op = this.pending;
    invariant(
      op && op.type === type && !op.final && (!op.entityId || (op.entityId === entityId && op.resource === resource)),
    );
    identifier.parse(entityId);
    await this.lock('entity', [this.scope.session.issuerFingerprint, type, entityId]);
    op.entityId = entityId;
    op.resource = resource;
    return op;
  }

  async policy(space: Wb30Space) {
    requireOk(await this.checkPolicy(space, true));
  }

  // Operation lookup can reject stale grants before reserving anything. The
  // authoritative write check still locks policy rows after the entity lock.
  async checkPolicy(space: Wb30Space, lock: boolean): Promise<Wb30Result<void>> {
    const { actor, authority } = this.scope;
    const key = wb30SpaceKey(space);
    const args = [actor.tenantId, actor.actorId, key];
    if (lock) {
      await this.lock('policy', [actor.actorId, key]);
      await this.lock('project', [key]);
    }
    const share = lock ? 'FOR SHARE' : '';
    const subjects = await this.client.query<{ policy_epoch: string }>(
      `SELECT policy_epoch FROM wb30_subject_policies
      WHERE tenant_id=$1 AND actor_id=$2 AND (space_key=$3 OR space_key IS NULL)
      ORDER BY space_key COLLATE "C" NULLS FIRST ${share}`,
      args,
    );
    const policies = await this.client.query<{ policy_epoch: string }>(
      `SELECT policy_epoch FROM wb30_project_policies
      WHERE tenant_id=$1 AND space_key=$2 ${share}`,
      [actor.tenantId, key],
    );
    if (
      !subjects.rowCount ||
      !policies.rowCount ||
      [...subjects.rows, ...policies.rows].some((row) => epochFromSql(row.policy_epoch, 0) !== actor.policyEpoch)
    )
      return wb30Err('FORBIDDEN', 'Current policy required.');
    return authority.authorize(actor, space);
  }

  async finish(value: unknown) {
    const op = this.pending;
    if (!op) return;
    if (op.final) {
      invariant(op.audited === op.final && (op.final === 'committed' || !op.changed));
      return;
    }
    // Frozen executeIdempotentCommand leaves pending only for persistRejection=false.
    // Never sweep existing or unrelated pending operations, even on the same connection.
    const failure = z
      .object({ ok: z.literal(false), error: z.object({ operationId: z.string(), code: z.string() }) })
      .safeParse(value);
    invariant(
      !op.binding &&
        !op.changed &&
        op.audited === 'rejected' &&
        failure.success &&
        failure.data.error.operationId === op.operationId &&
        failure.data.error.code === op.rejection,
    );
    const args = [op.tenantId, op.actorId, op.operationId];
    invariant(
      (
        await this.client.query(
          `DELETE FROM wb30_sync_mutations
      WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3
      AND issuer_fingerprint=$4 AND idempotency_key=$5 AND NOT committed`,
          [...args, this.scope.session.issuerFingerprint, this.scope.key],
        )
      ).rowCount === 1,
    );
    invariant(
      (
        await this.client.query(
          `DELETE FROM wb30_operations WHERE tenant_id=$1 AND actor_id=$2
      AND operation_id=$3 AND state='pending'`,
          args,
        )
      ).rowCount === 1,
    );
  }
}

// Reservations, Home bindings and rejection audits live outside this boundary.
export async function businessEffect<T>(tx: Tx, fn: () => Promise<Wb30Result<T>>): Promise<Wb30Result<T>> {
  const db = contexts.get(tx);
  invariant(db && db === current.getStore() && db.writable && db.pending && !db.pending.final);
  const snapshot = { ...db.pending };
  const priorLocks = db.locks.size;
  const name = db.depth++ === 0 ? 'wb30_effect' : 'wb30_effect_' + db.depth;
  await db.client.query('SAVEPOINT ' + name);
  try {
    let result: Wb30Result<T>;
    try {
      result = await answer(fn);
    } catch (error) {
      // Only these user-selected targets can disappear independently of the write.
      // Internal FKs (especially outbox mapping) and the 0007 guards must abort the transaction.
      const fk = z
        .object({
          code: z.literal('23503'),
          constraint: z.enum([
            'wb30_thread_approvals_tenant_id_project_id_receipt_id_fkey',
            'wb30_thread_approvals_tenant_id_conversation_id_project_id_fkey',
            'wb30_thread_references_tenant_id_conversation_id_fkey',
            'wb30_thread_archive_tenant_id_conversation_id_fkey',
          ]),
        })
        .safeParse(error);
      if (!fk.success) throw error;
      result = wb30Err('NOT_FOUND', 'Linked resource unavailable.');
    }
    if (!result.ok) {
      await db.client.query('ROLLBACK TO SAVEPOINT ' + name);
      await db.restoreLocks(priorLocks);
      db.pending = snapshot;
    }
    await db.client.query('RELEASE SAVEPOINT ' + name);
    return result;
  } catch (error) {
    db.failed = true;
    throw error;
  } finally {
    db.depth--;
  }
}

export class PgScope implements TransactionRunnerPort {
  readonly actor: Actor;

  constructor(
    private readonly pool: Pool,
    private readonly transact: Transact,
    readonly session: Session,
    readonly authority: MatterAuthority,
    readonly clock: ClockPort,
    readonly key?: string,
  ) {
    this.actor = session.actor;
    const { actor, deviceId, protocolVersion, issuerFingerprint } = session;
    project.parse(actor.tenantId);
    project.parse(actor.actorId);
    epochToSql(actor.policyEpoch, 0);
    epochToSql(actor.controlEpoch, 1);
    invariant(
      protocolVersion === 1 &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$/.test(deviceId) &&
        /^[a-f0-9]{64}$/.test(issuerFingerprint) &&
        issuerFingerprint !== '0'.repeat(64),
    );
    if (key !== undefined) {
      invariant(typeof key === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(key));
      if (actor.role !== 'owner' && actor.role !== 'member') requireOk(wb30Err('READ_ONLY_ROLE', 'Write scope required.'));
    }
  }

  live(tx?: Tx) {
    return this.authority.assertLive(this.session, this.key === undefined ? 'sync:read' : 'sync:write', tx);
  }

  assertActor(actor: Actor) {
    if (!isDeepStrictEqual(actor, this.actor)) requireOk(wb30Err('UNAUTHENTICATED', 'Session mismatch.'));
  }

  check(tenant: string, actor = this.actor.actorId) {
    if (this.actor.tenantId !== tenant || this.actor.actorId !== actor) requireOk(wb30Err('FORBIDDEN', 'Identity mismatch.'));
  }

  async visible(space: Wb30Space, owner: string) {
    projectOf(space);
    return (
      (space.kind !== 'personal' || owner === this.actor.actorId) && (await this.authority.authorize(this.actor, space)).ok
    );
  }

  private async transaction<T>(writable: boolean, fn: (db: Db) => Promise<T>): Promise<T> {
    if (writable && this.key === undefined) throw new PgUnavailable();
    await this.live();
    try {
      return await this.transact(this.pool, async (client) => {
        await client.query(
          writable
            ? 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED'
            : 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY',
        );
        const db = new Db(this, client, writable);
        contexts.set(db.tx, db);
        try {
          return await current.run(db, async () => {
            await this.live(db.tx);
            const value = await fn(db);
            invariant(!db.busy && !db.failed && db.depth === 0);
            await db.finish(value);
            await this.live(db.tx);
            return value;
          });
        } finally {
          contexts.delete(db.tx);
        }
      });
    } catch (error) {
      if (error instanceof CommandRefused || error instanceof PgUnavailable) throw error;
      const sql = z.object({ code: z.string().regex(/^[0-9A-Z]{5}$/) }).safeParse(error);
      throw new PgUnavailable(sql.success ? sql.data.code : undefined);
    }
  }

  private bound(tx?: Tx) {
    const db = current.getStore();
    if (db || tx) invariant(db && db.scope === this && contexts.get(tx ?? db.tx) === db);
    return db;
  }

  async runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const db = this.bound();
    if (!db) return this.transaction(this.key !== undefined, (d) => fn(d.tx));
    if (db.nested || db.busy) {
      db.failed = true;
      throw new PgUnavailable();
    }
    db.nested = true;
    try {
      return await fn(db.tx);
    } catch (error) {
      db.failed = true;
      throw error;
    } finally {
      db.nested = false;
    }
  }

  async read<T>(tx: Tx | undefined, fn: (db: Db) => Promise<T>): Promise<T> {
    const db = this.bound(tx);
    if (!db) return this.transaction(false, fn);
    await this.live(db.tx);
    try {
      return await fn(db);
    } catch (error) {
      if (!(error instanceof CommandRefused)) db.failed = true;
      throw error;
    }
  }

  async write<T>(tx: Tx | undefined, fn: (db: Db) => Promise<T>): Promise<T> {
    const db = this.bound(tx);
    if (!db) return this.transaction(true, fn);
    if (db.busy || !db.writable) {
      db.failed = true;
      throw new PgUnavailable();
    }
    db.busy = true;
    try {
      await this.live(db.tx);
      return await fn(db);
    } catch (error) {
      db.failed = true;
      throw error;
    } finally {
      db.busy = false;
    }
  }
}
