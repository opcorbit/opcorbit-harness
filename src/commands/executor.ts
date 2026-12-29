import crypto from 'node:crypto';
import {
  BusinessCommandEnvelopeSchema,
  ExecutionAuditMetadataSchema,
  INTERNAL_SELF_USE_NOTICE,
  type BusinessCommandEnvelope,
  type ExecutionMode,
} from '../../contracts/index';
import * as schema from '../../db/schema/index';
import { and, DrizzleQueryError, eq, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool, PoolClient } from 'pg';
import {
  DEFAULT_MAX_HEARTBEAT_AGE_MS,
  assertNotRevokedSync,
  type ControlEpochMemoryView,
} from '../control-plane/epoch-memory';

export type CommandTransactionDb = NodePgDatabase<typeof schema>;

export class IdempotencyConflictError extends Error {
  readonly status = 409 as const;
  readonly code = 'CONFLICT_PARAMS_OR_INVALIDATED' as const;
  readonly idempotencyKey: string;
  readonly expectedParamsHash: string;
  readonly providedParamsHash: string;

  constructor(details: {
    idempotencyKey: string;
    expectedParamsHash: string;
    providedParamsHash: string;
  }) {
    super(
      `Idempotency conflict (#12): key "${details.idempotencyKey}" already used with different paramsHash`,
    );
    this.name = 'IdempotencyConflictError';
    this.idempotencyKey = details.idempotencyKey;
    this.expectedParamsHash = details.expectedParamsHash;
    this.providedParamsHash = details.providedParamsHash;
  }
}

export class OperationIdConflictError extends Error {
  readonly status = 409 as const;
  readonly code = 'CONFLICT_PARAMS_OR_INVALIDATED' as const;
  readonly operationId: string;

  constructor(operationId: string) {
    super(
      `OperationId conflict: operationId "${operationId}" has already been committed`,
    );
    this.name = 'OperationIdConflictError';
    this.operationId = operationId;
  }
}

export class PreconditionVersionError extends Error {
  readonly status = 412 as const;
  readonly code = 'PRECONDITION_VERSION_MISMATCH' as const;
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor(expectedVersion: number, actualVersion: number) {
    super(
      `Optimistic concurrency mismatch (If-Match): expected version ${expectedVersion}, actual version ${actualVersion}`,
    );
    this.name = 'PreconditionVersionError';
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

function canonicalSerialize(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerialize(item)).join(',')}]`;
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalSerialize(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Deterministic canonical SHA-256 lowercase 64-char hex digest of command parameters.
 */
export function computeParamsHash(params: unknown): string {
  return crypto
    .createHash('sha256')
    .update(canonicalSerialize(params), 'utf8')
    .digest('hex');
}

export const PENDING_DISPATCH_EVENT_TYPE = 'dispatch.pending';

export class PendingDispatchRequiredError extends Error {
  constructor(operationId: string) {
    super(`Required pending dispatch for operation "${operationId}" is missing or was not persisted.`);
    this.name = 'PendingDispatchRequiredError';
  }
}

export interface PendingDispatchIntent {
  dispatchId: string;
  kind: string;
  targetResourceId: string;
  payload: Record<string, unknown>;
}

export interface CommandMutationResult<TReceipt extends Record<string, unknown>> {
  responseStatus?: number;
  receipt: TReceipt;
  auditPayload?: Record<string, unknown>;
  pendingDispatch?: PendingDispatchIntent | null;
}

export interface ExecuteAtomicCommandInput<
  TReceipt extends Record<string, unknown> = Record<string, unknown>,
> {
  pool: Pool;
  envelope: BusinessCommandEnvelope;
  resourceType: string;
  resourceId: string;
  executionMode: ExecutionMode;
  policyEpoch: number;
  controlEpoch: number;
  /**
   * Optional out-of-loop C01 control memory view. When supplied,
   * `assertNotRevokedSync` is checked both before opening the transaction and
   * immediately before COMMIT (fail-closed).
   */
  controlMemory?: ControlEpochMemoryView;
  partitionKey?: string;
  maxHeartbeatAgeMs?: number;
  /**
   * Loads the current version of the target aggregate inside the transaction
   * (e.g. SELECT ... FOR UPDATE) to enforce `If-Match` optimistic concurrency.
   */
  loadCurrentVersion: (
    tx: CommandTransactionDb,
    client: PoolClient,
  ) => Promise<number>;
  /**
   * Executes the domain state mutation inside the same atomic transaction as
   * `command_idempotency` and `audit_events`.
   */
  mutate: (
    tx: CommandTransactionDb,
    client: PoolClient,
  ) => Promise<CommandMutationResult<TReceipt>>;
  /** Formal assignments require an intent with dispatchId equal to the stable operationId. */
  requirePendingDispatch?: true;
  /** Additional transactional projection for callers with an existing dispatch store. */
  persistPendingDispatch?: (
    tx: CommandTransactionDb,
    client: PoolClient,
    dispatch: PendingDispatchIntent,
  ) => Promise<void>;
}

export interface ExecuteAtomicCommandOutput<
  TReceipt extends Record<string, unknown> = Record<string, unknown>,
> {
  idempotentReplay: boolean;
  status: number;
  operationId: string;
  idempotencyKey: string;
  receipt: TReceipt;
  auditEventId: string | null;
  pendingDispatch: PendingDispatchIntent | null;
}

function getPgUniqueConstraint(error: unknown): string | undefined {
  const cause = error instanceof DrizzleQueryError ? error.cause : error;
  if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === '23505' &&
      'constraint' in cause && typeof cause.constraint === 'string') return cause.constraint;
  return undefined;
}

function resolveAuditPolicyFields(executionMode: ExecutionMode): {
  internalSelfUseNotice: string | null;
  retryInterceptionSupported: boolean;
  externalCustomerDeliveryBlocked: boolean;
} {
  if (executionMode === 'byos_internal_self_use') {
    return {
      internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
      retryInterceptionSupported: false,
      externalCustomerDeliveryBlocked: true,
    };
  }
  return {
    internalSelfUseNotice: null,
    retryInterceptionSupported: true,
    externalCustomerDeliveryBlocked: false,
  };
}

async function assertPendingDispatchCommitted(
  db: CommandTransactionDb,
  envelope: BusinessCommandEnvelope,
  operationId: string,
): Promise<void> {
  const [pending] = await db.select({ id: schema.auditEvents.id }).from(schema.auditEvents).where(and(
    eq(schema.auditEvents.tenantId, envelope.tenantId),
    eq(schema.auditEvents.actorId, envelope.actorId),
    eq(schema.auditEvents.eventType, PENDING_DISPATCH_EVENT_TYPE),
    sql`${schema.auditEvents.payload}->>'operationId' = ${operationId}`,
    sql`${schema.auditEvents.payload}->>'scope' = ${envelope.scope}`,
    sql`${schema.auditEvents.payload}->'dispatch'->>'dispatchId' = ${operationId}`,
  )).limit(1);
  if (!pending) throw new PendingDispatchRequiredError(operationId);
}

/**
 * Role B1 Atomic Business Command Executor:
 * Executes idempotency check/insert + If-Match version check + state mutation +
 * receipt persistence + audit_events insert + pending dispatch persistence in a
 * SINGLE PostgreSQL transaction, fenced by synchronous C01 revocation checks.
 */
export async function executeAtomicCommand<
  TReceipt extends Record<string, unknown> = Record<string, unknown>,
>(
  input: ExecuteAtomicCommandInput<TReceipt>,
): Promise<ExecuteAtomicCommandOutput<TReceipt>> {
  const envelope = BusinessCommandEnvelopeSchema.parse(input.envelope);
  const partitionKey = input.partitionKey ?? `${envelope.tenantId}:*`;
  const maxHeartbeatAgeMs =
    input.maxHeartbeatAgeMs ?? DEFAULT_MAX_HEARTBEAT_AGE_MS;

  // Validate audit metadata contract upfront (enforces verbatim BYOS notice)
  const auditPolicy = resolveAuditPolicyFields(input.executionMode);
  const auditEventId = `aud_${crypto.randomBytes(12).toString('hex')}`;
  ExecutionAuditMetadataSchema.parse({
    auditEventId,
    tenantId: envelope.tenantId,
    actorId: envelope.actorId,
    executionMode: input.executionMode,
    internalSelfUseNotice: auditPolicy.internalSelfUseNotice,
    retryInterceptionSupported: auditPolicy.retryInterceptionSupported,
    externalCustomerDeliveryBlocked:
      auditPolicy.externalCustomerDeliveryBlocked,
    policyEpoch: input.policyEpoch,
    controlEpoch: input.controlEpoch,
    recordedAt: new Date().toISOString(),
  });

  // 1. Pre-transaction synchronous C01 revocation check (fail-closed)
  if (input.controlMemory) {
    assertNotRevokedSync(
      input.controlMemory,
      partitionKey,
      input.controlEpoch,
      maxHeartbeatAgeMs,
    );
  }

  const client = await input.pool.connect();
  let inTransaction = false;

  try {
    await client.query('BEGIN');
    inTransaction = true;
    const tx = drizzle(client, { schema });

    // 2. Check existing command_idempotency entry for (tenantId, actorId, scope, idempotencyKey)
    const existingByKey = await tx
      .select()
      .from(schema.commandIdempotency)
      .where(
        and(
          eq(schema.commandIdempotency.tenantId, envelope.tenantId),
          eq(schema.commandIdempotency.actorId, envelope.actorId),
          eq(schema.commandIdempotency.scope, envelope.scope),
          eq(schema.commandIdempotency.idempotencyKey, envelope.idempotencyKey),
        ),
      )
      .limit(1);

    if (existingByKey.length > 0) {
      const stored = existingByKey[0]!;
      if (stored.paramsHash !== envelope.paramsHash) {
        await client.query('ROLLBACK');
        inTransaction = false;
        throw new IdempotencyConflictError({
          idempotencyKey: envelope.idempotencyKey,
          expectedParamsHash: stored.paramsHash,
          providedParamsHash: envelope.paramsHash,
        });
      }

      // Identical idempotencyKey + paramsHash: at-most-once replay of stored receipt
      if (input.requirePendingDispatch) await assertPendingDispatchCommitted(tx, envelope, stored.operationId);
      await client.query('COMMIT');
      inTransaction = false;
      return {
        idempotentReplay: true,
        status: stored.responseStatus,
        operationId: stored.operationId,
        idempotencyKey: stored.idempotencyKey,
        receipt: stored.responseSnapshot as TReceipt,
        auditEventId: null,
        pendingDispatch: null,
      };
    }

    // 3. Enforce operationId uniqueness before mutating state
    const existingByOp = await tx
      .select({ id: schema.commandIdempotency.id })
      .from(schema.commandIdempotency)
      .where(eq(schema.commandIdempotency.operationId, envelope.operationId))
      .limit(1);

    if (existingByOp.length > 0) {
      await client.query('ROLLBACK');
      inTransaction = false;
      throw new OperationIdConflictError(envelope.operationId);
    }

    // 4. Enforce If-Match optimistic concurrency version inside the transaction
    const currentVersion = await input.loadCurrentVersion(tx, client);
    if (currentVersion !== envelope.ifMatchVersion) {
      await client.query('ROLLBACK');
      inTransaction = false;
      throw new PreconditionVersionError(
        envelope.ifMatchVersion,
        currentVersion,
      );
    }

    // 5. Execute caller's atomic state mutation
    const mutation = await input.mutate(tx, client);
    const responseStatus = mutation.responseStatus ?? 200;
    const pendingDispatch = mutation.pendingDispatch ?? null;
    if (input.requirePendingDispatch && pendingDispatch?.dispatchId !== envelope.operationId) {
      throw new PendingDispatchRequiredError(envelope.operationId);
    }

    // 6. Persist command_idempotency receipt snapshot atomically
    const idempotencyRowId = `cmd_${crypto.randomBytes(12).toString('hex')}`;
    await tx.insert(schema.commandIdempotency).values({
      id: idempotencyRowId,
      tenantId: envelope.tenantId,
      actorId: envelope.actorId,
      idempotencyKey: envelope.idempotencyKey,
      operationId: envelope.operationId,
      scope: envelope.scope,
      intent: envelope.intent,
      paramsHash: envelope.paramsHash,
      ifMatchVersion: envelope.ifMatchVersion,
      responseStatus,
      responseSnapshot: mutation.receipt,
    });

    const auditContext = {
      tenantId: envelope.tenantId,
      actorId: envelope.actorId,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      executionMode: input.executionMode,
      ...auditPolicy,
      policyEpoch: input.policyEpoch,
      controlEpoch: input.controlEpoch,
    };

    // 7. Persist immutable audit_events entry inside the SAME transaction
    await tx.insert(schema.auditEvents).values({
      ...auditContext,
      id: auditEventId,
      eventType: `command.${envelope.intent}`,
      payload: {
        idempotencyKey: envelope.idempotencyKey,
        operationId: envelope.operationId,
        scope: envelope.scope,
        ifMatchVersion: envelope.ifMatchVersion,
        paramsHash: envelope.paramsHash,
        pendingDispatchId: pendingDispatch?.dispatchId ?? null,
        ...(mutation.auditPayload ?? {}),
      },
    });

    // 8. An append-only pending record is the durable handoff to the scheduler.
    // Its insert must succeed on this transaction's client before exposing the receipt.
    if (pendingDispatch) {
      const pendingId = `aud_${crypto.randomBytes(12).toString('hex')}`;
      const [written] = await tx.insert(schema.auditEvents).values({
        ...auditContext,
        id: pendingId,
        eventType: PENDING_DISPATCH_EVENT_TYPE,
        payload: {
          operationId: envelope.operationId,
          idempotencyKey: envelope.idempotencyKey,
          scope: envelope.scope,
          dispatch: pendingDispatch,
        },
      }).returning({ id: schema.auditEvents.id });
      if (written?.id !== pendingId) throw new PendingDispatchRequiredError(envelope.operationId);
      await input.persistPendingDispatch?.(tx, client, pendingDispatch);
    }

    // 9. Final synchronous pre-commit C01 revocation fence (fail-closed)
    if (input.controlMemory) {
      assertNotRevokedSync(
        input.controlMemory,
        partitionKey,
        input.controlEpoch,
        maxHeartbeatAgeMs,
      );
    }

    await client.query('COMMIT');
    inTransaction = false;

    return {
      idempotentReplay: false,
      status: responseStatus,
      operationId: envelope.operationId,
      idempotencyKey: envelope.idempotencyKey,
      receipt: mutation.receipt,
      auditEventId,
      pendingDispatch,
    };
  } catch (err) {
    if (inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure on dead connection
      }
      inTransaction = false;
    }

    // Either unique index can be the first to report a concurrent replay.
    const constraint = getPgUniqueConstraint(err);
    if (constraint === 'command_idempotency_tenant_key_uidx' ||
        constraint === 'command_idempotency_operation_uidx') {
      const db = drizzle(client, { schema });
      const [winner] = await db
        .select()
        .from(schema.commandIdempotency)
        .where(
          and(
            eq(schema.commandIdempotency.tenantId, envelope.tenantId),
            eq(schema.commandIdempotency.actorId, envelope.actorId),
            eq(schema.commandIdempotency.scope, envelope.scope),
            eq(schema.commandIdempotency.idempotencyKey, envelope.idempotencyKey),
          ),
        )
        .limit(1);
      if (winner) {
        if (winner.paramsHash !== envelope.paramsHash) {
          throw new IdempotencyConflictError({
            idempotencyKey: envelope.idempotencyKey,
            expectedParamsHash: winner.paramsHash,
            providedParamsHash: envelope.paramsHash,
          });
        }
        if (input.requirePendingDispatch) await assertPendingDispatchCommitted(db, envelope, winner.operationId);
        return {
          idempotentReplay: true,
          status: winner.responseStatus,
          operationId: winner.operationId,
          idempotencyKey: winner.idempotencyKey,
          receipt: winner.responseSnapshot as TReceipt,
          auditEventId: null,
          pendingDispatch: null,
        };
      }
      if (constraint === 'command_idempotency_operation_uidx') throw new OperationIdConflictError(envelope.operationId);
    }

    throw err;
  } finally {
    client.release();
  }
}
