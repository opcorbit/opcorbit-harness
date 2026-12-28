import crypto from 'node:crypto';
import { asc, eq, inArray, or, and } from 'drizzle-orm';
import type { Pool, PoolConfig } from 'pg';
import {
  TenantIdSchema,
  OpportunityIdSchema,
  UniformNotFoundErrorSchema,
  type UniformNotFoundError,
} from '@contracts/index';
import {
  createAppDb,
  createAppPool,
  type AppPoolEnv,
} from '@db/pools';
import {
  commandIdempotency,
  meteringAccounts,
  opportunities,
  tenants,
  workGraphs,
  workNodes,
} from '@db/schema/index';

export type AppDatabase = ReturnType<typeof createAppDb>;
export type AppTransaction = Parameters<
  Parameters<AppDatabase['transaction']>[0]
>[0];
export type AppDbOrTx = AppDatabase | AppTransaction;

export const DETERMINISTIC_LOCK_ORDER = [
  'tenants',
  'opportunities',
  'work_graphs',
  'work_nodes',
  'metering_accounts',
] as const;

export type LockableTable = (typeof DETERMINISTIC_LOCK_ORDER)[number];

export interface DeterministicLockRequest {
  /** Optional tenant scope enforced when locking tenant-owned tables. */
  tenantId?: string;
  tenantIds?: readonly string[];
  opportunityIds?: readonly string[];
  workGraphIds?: readonly string[];
  workNodeIds?: readonly string[];
  meteringAccountIds?: readonly string[];
}

export interface DeterministicLockStep {
  table: LockableTable;
  ids: string[];
}

export interface AcquiredLocksResult {
  plan: DeterministicLockStep[];
  lockedByTable: Record<LockableTable, string[]>;
}

export interface TenantScope {
  tenantId: string;
  actorId?: string;
  projectId?: string;
  allowedProjectIds?: readonly string[];
  authorizedOpportunityIds?: readonly string[];
}

export interface OpportunityScope extends TenantScope {
  opportunityId: string;
}

export interface AppTransactionOptions {
  isolationLevel?: 'read committed' | 'repeatable read' | 'serializable';
  readOnly?: boolean;
  locks?: DeterministicLockRequest;
}

export class StorageError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus: number) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export class TenantScopeViolationError extends StorageError {
  readonly expectedTenantId: string;
  readonly actualTenantId: string | null;

  constructor(
    expectedTenantId: string,
    actualTenantId: string | null,
    context = 'storage_operation',
  ) {
    super(
      'TENANT_SCOPE_VIOLATION',
      `Cross-tenant access rejected during ${context}`,
      403,
    );
    this.expectedTenantId = expectedTenantId;
    this.actualTenantId = actualTenantId;
  }
}

export class OpportunityScopeViolationError extends StorageError {
  readonly expectedOpportunityId: string | null;
  readonly actualOpportunityId: string | null;

  constructor(
    expectedOpportunityId: string | null,
    actualOpportunityId: string | null,
    context = 'opportunity_operation',
  ) {
    super(
      'OPPORTUNITY_SCOPE_VIOLATION',
      `Cross-opportunity access rejected during ${context}`,
      403,
    );
    this.expectedOpportunityId = expectedOpportunityId;
    this.actualOpportunityId = actualOpportunityId;
  }
}

export class VersionConflictError extends StorageError {
  readonly resourceType: string;
  readonly resourceId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor(params: {
    resourceType: string;
    resourceId: string;
    expectedVersion: number;
    actualVersion: number;
  }) {
    super(
      'PRECONDITION_VERSION_MISMATCH',
      `Optimistic version conflict on ${params.resourceType}:${params.resourceId} (expected If-Match=${params.expectedVersion}, actual=${params.actualVersion})`,
      412,
    );
    this.resourceType = params.resourceType;
    this.resourceId = params.resourceId;
    this.expectedVersion = params.expectedVersion;
    this.actualVersion = params.actualVersion;
  }
}

export class DuplicateSubmissionError extends StorageError {
  readonly idempotencyKey: string;
  readonly operationId: string;
  readonly sameParamsHash: boolean;

  constructor(params: {
    idempotencyKey: string;
    operationId: string;
    sameParamsHash: boolean;
    detail?: string;
  }) {
    super(
      'CONFLICT_DUPLICATE_SUBMISSION',
      params.detail ??
        `Duplicate submission rejected for idempotencyKey=${params.idempotencyKey} operationId=${params.operationId}`,
      409,
    );
    this.idempotencyKey = params.idempotencyKey;
    this.operationId = params.operationId;
    this.sameParamsHash = params.sameParamsHash;
  }
}

export class SourceLedgerReadOnlyError extends StorageError {
  constructor(opportunityId: string, detail?: string) {
    super(
      'SOURCE_LEDGER_READ_ONLY',
      detail ??
        `Opportunity ${opportunityId} source ledger is strictly read-only`,
      409,
    );
  }
}

export class ResourceNotFoundError extends StorageError {
  constructor() {
    super('RESOURCE_NOT_FOUND', 'Resource not found', 404);
  }

  toUniformError(requestId: string): UniformNotFoundError {
    return buildUniformNotFoundError(requestId);
  }
}

/**
 * G05 Uniform 404 response builder: returns identical shape and message for
 * unauthorized and nonexistent resources so callers cannot infer existence.
 */
export function buildUniformNotFoundError(
  requestId: string,
): UniformNotFoundError {
  return UniformNotFoundErrorSchema.parse({
    ok: false,
    status: 404,
    code: 'RESOURCE_NOT_FOUND',
    message: 'Resource not found',
    requestId,
  });
}

export function isPgErrorCode(err: unknown, pgCode: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const direct = (err as { code?: unknown }).code;
  if (direct === pgCode) return true;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    return (cause as { code?: unknown }).code === pgCode;
  }
  return false;
}

export function assertValidTenantScope(scope: TenantScope): string {
  const parsed = TenantIdSchema.safeParse(scope.tenantId);
  if (!parsed.success) {
    throw new TenantScopeViolationError(
      scope.tenantId ?? '',
      null,
      'invalid_tenant_scope',
    );
  }
  return parsed.data;
}

export function assertTenantScope(
  scope: TenantScope,
  recordTenantId: string | null | undefined,
  context = 'storage_operation',
): void {
  const expectedTenantId = assertValidTenantScope(scope);
  if (!recordTenantId || recordTenantId !== expectedTenantId) {
    throw new TenantScopeViolationError(
      expectedTenantId,
      recordTenantId ?? null,
      context,
    );
  }
}

export function assertOpportunityScope(
  scope: TenantScope,
  target: {
    tenantId: string;
    opportunityId: string;
    projectId?: string;
  },
  context = 'opportunity_operation',
): void {
  assertTenantScope(scope, target.tenantId, context);

  const oppParsed = OpportunityIdSchema.safeParse(target.opportunityId);
  if (!oppParsed.success) {
    throw new OpportunityScopeViolationError(
      null,
      target.opportunityId,
      context,
    );
  }

  if (
    'opportunityId' in scope &&
    typeof (scope as OpportunityScope).opportunityId === 'string' &&
    (scope as OpportunityScope).opportunityId !== target.opportunityId
  ) {
    throw new OpportunityScopeViolationError(
      (scope as OpportunityScope).opportunityId,
      target.opportunityId,
      context,
    );
  }

  if (
    scope.authorizedOpportunityIds !== undefined &&
    !scope.authorizedOpportunityIds.includes(target.opportunityId)
  ) {
    throw new OpportunityScopeViolationError(
      scope.authorizedOpportunityIds[0] ?? null,
      target.opportunityId,
      context,
    );
  }

  if (
    target.projectId !== undefined &&
    scope.projectId !== undefined &&
    scope.projectId !== target.projectId
  ) {
    throw new OpportunityScopeViolationError(
      scope.projectId,
      target.projectId,
      `${context}:project`,
    );
  }

  if (
    target.projectId !== undefined &&
    scope.allowedProjectIds !== undefined &&
    !scope.allowedProjectIds.includes(target.projectId)
  ) {
    throw new OpportunityScopeViolationError(
      scope.allowedProjectIds[0] ?? null,
      target.projectId,
      `${context}:allowed_projects`,
    );
  }
}

function dedupeAndSortLex(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  const unique = new Set<string>();
  for (const id of ids) {
    const trimmed = id.trim();
    if (trimmed.length > 0) {
      unique.add(trimmed);
    }
  }
  return Array.from(unique).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Pure deterministic lock ordering planner.
 * Always produces locks in canonical hierarchy order:
 *   tenants -> opportunities -> work_graphs -> work_nodes -> metering_accounts
 * with deduplicated lexicographically sorted IDs per table to eliminate deadlocks.
 */
export function buildDeterministicLockPlan(
  request: DeterministicLockRequest,
): DeterministicLockStep[] {
  const byTable: Record<LockableTable, string[]> = {
    tenants: dedupeAndSortLex(
      request.tenantId
        ? [...(request.tenantIds ?? []), request.tenantId]
        : request.tenantIds,
    ),
    opportunities: dedupeAndSortLex(request.opportunityIds),
    work_graphs: dedupeAndSortLex(request.workGraphIds),
    work_nodes: dedupeAndSortLex(request.workNodeIds),
    metering_accounts: dedupeAndSortLex(request.meteringAccountIds),
  };

  const plan: DeterministicLockStep[] = [];
  for (const table of DETERMINISTIC_LOCK_ORDER) {
    const ids = byTable[table];
    if (ids.length > 0) {
      plan.push({ table, ids });
    }
  }
  return plan;
}

/**
 * Acquires PostgreSQL row-level `FOR UPDATE` locks inside an active transaction
 * strictly following `DETERMINISTIC_LOCK_ORDER` (`tenants` -> `opportunities` ->
 * `work_graphs` -> `work_nodes` -> `metering_accounts`) with sorted IDs.
 * If `request.tenantId` is supplied, rejects cross-tenant lock attempts.
 */
export async function acquireDeterministicLocks(
  tx: AppTransaction,
  request: DeterministicLockRequest,
): Promise<AcquiredLocksResult> {
  const plan = buildDeterministicLockPlan(request);
  const lockedByTable: Record<LockableTable, string[]> = {
    tenants: [],
    opportunities: [],
    work_graphs: [],
    work_nodes: [],
    metering_accounts: [],
  };

  const scopedTenantId = request.tenantId
    ? assertValidTenantScope({ tenantId: request.tenantId })
    : undefined;

  for (const step of plan) {
    switch (step.table) {
      case 'tenants': {
        const rows = await tx
          .select({ id: tenants.id })
          .from(tenants)
          .where(inArray(tenants.id, step.ids))
          .orderBy(asc(tenants.id))
          .for('update');
        lockedByTable.tenants = rows.map((r) => r.id);
        break;
      }
      case 'opportunities': {
        const rows = await tx
          .select({ id: opportunities.id, tenantId: opportunities.tenantId })
          .from(opportunities)
          .where(inArray(opportunities.id, step.ids))
          .orderBy(asc(opportunities.id))
          .for('update');
        if (scopedTenantId) {
          for (const row of rows) {
            if (row.tenantId !== scopedTenantId) {
              throw new TenantScopeViolationError(
                scopedTenantId,
                row.tenantId,
                'lock:opportunities',
              );
            }
          }
        }
        lockedByTable.opportunities = rows.map((r) => r.id);
        break;
      }
      case 'work_graphs': {
        const rows = await tx
          .select({ id: workGraphs.id, tenantId: workGraphs.tenantId })
          .from(workGraphs)
          .where(inArray(workGraphs.id, step.ids))
          .orderBy(asc(workGraphs.id))
          .for('update');
        if (scopedTenantId) {
          for (const row of rows) {
            if (row.tenantId !== scopedTenantId) {
              throw new TenantScopeViolationError(
                scopedTenantId,
                row.tenantId,
                'lock:work_graphs',
              );
            }
          }
        }
        lockedByTable.work_graphs = rows.map((r) => r.id);
        break;
      }
      case 'work_nodes': {
        const rows = await tx
          .select({ id: workNodes.id, tenantId: workNodes.tenantId })
          .from(workNodes)
          .where(inArray(workNodes.id, step.ids))
          .orderBy(asc(workNodes.id))
          .for('update');
        if (scopedTenantId) {
          for (const row of rows) {
            if (row.tenantId !== scopedTenantId) {
              throw new TenantScopeViolationError(
                scopedTenantId,
                row.tenantId,
                'lock:work_nodes',
              );
            }
          }
        }
        lockedByTable.work_nodes = rows.map((r) => r.id);
        break;
      }
      case 'metering_accounts': {
        const rows = await tx
          .select({
            id: meteringAccounts.id,
            tenantId: meteringAccounts.tenantId,
          })
          .from(meteringAccounts)
          .where(inArray(meteringAccounts.id, step.ids))
          .orderBy(asc(meteringAccounts.id))
          .for('update');
        if (scopedTenantId) {
          for (const row of rows) {
            if (row.tenantId !== scopedTenantId) {
              throw new TenantScopeViolationError(
                scopedTenantId,
                row.tenantId,
                'lock:metering_accounts',
              );
            }
          }
        }
        lockedByTable.metering_accounts = rows.map((r) => r.id);
        break;
      }
    }
  }

  return { plan, lockedByTable };
}

/**
 * Executes `fn` inside a PostgreSQL transaction on the primary `opcorbit_app`
 * Drizzle client. Optionally acquires deterministic row locks before invoking `fn`
 * or runs in PostgreSQL `READ ONLY` mode (enforced at the DB engine level).
 */
export async function withAppTransaction<T>(
  db: AppDatabase,
  fn: (tx: AppTransaction, locks?: AcquiredLocksResult) => Promise<T>,
  options: AppTransactionOptions = {},
): Promise<T> {
  if (options.readOnly && options.locks) {
    throw new StorageError(
      'INVALID_TRANSACTION_OPTIONS',
      'Cannot acquire FOR UPDATE locks inside a read-only transaction',
      400,
    );
  }

  return db.transaction(
    async (tx) => {
      const locks = options.locks
        ? await acquireDeterministicLocks(tx, options.locks)
        : undefined;
      return fn(tx, locks);
    },
    {
      isolationLevel: options.isolationLevel,
      accessMode: options.readOnly ? 'read only' : 'read write',
    },
  );
}

export interface SubmissionGuardInput {
  tenantId: string;
  actorId: string;
  idempotencyKey: string;
  operationId: string;
  scope: string;
  intent: string;
  paramsHash: string;
  ifMatchVersion: number;
  responseStatus?: number;
  responseSnapshot?: Record<string, unknown>;
}

/**
 * Guards against duplicate business command submissions using the
 * `command_idempotency` unique indexes `(tenant_id, actor_id, scope, idempotency_key)`
 * and `(operation_id)`. Rejects duplicate submissions with `DuplicateSubmissionError`.
 */
export async function guardNoDuplicateSubmission(
  tx: AppDbOrTx,
  scope: TenantScope,
  input: SubmissionGuardInput,
): Promise<{ id: string; operationId: string; idempotencyKey: string }> {
  assertTenantScope(scope, input.tenantId, 'guardNoDuplicateSubmission');

  const existing = await tx
    .select({
      id: commandIdempotency.id,
      operationId: commandIdempotency.operationId,
      idempotencyKey: commandIdempotency.idempotencyKey,
      paramsHash: commandIdempotency.paramsHash,
    })
    .from(commandIdempotency)
    .where(
      or(
        and(
          eq(commandIdempotency.tenantId, input.tenantId),
          eq(commandIdempotency.actorId, input.actorId),
          eq(commandIdempotency.scope, input.scope),
          eq(commandIdempotency.idempotencyKey, input.idempotencyKey),
        ),
        eq(commandIdempotency.operationId, input.operationId),
      ),
    )
    .limit(1);

  const hit = existing[0];
  if (hit) {
    throw new DuplicateSubmissionError({
      idempotencyKey: input.idempotencyKey,
      operationId: input.operationId,
      sameParamsHash: hit.paramsHash === input.paramsHash,
    });
  }

  const recordId = `cmd_${crypto.randomUUID().replace(/-/g, '')}`;
  try {
    await tx.insert(commandIdempotency).values({
      id: recordId,
      tenantId: input.tenantId,
      actorId: input.actorId,
      idempotencyKey: input.idempotencyKey,
      operationId: input.operationId,
      scope: input.scope,
      intent: input.intent,
      paramsHash: input.paramsHash,
      ifMatchVersion: input.ifMatchVersion,
      responseStatus: input.responseStatus ?? 200,
      responseSnapshot: input.responseSnapshot ?? {},
    });
  } catch (err) {
    if (isPgErrorCode(err, '23505')) {
      throw new DuplicateSubmissionError({
        idempotencyKey: input.idempotencyKey,
        operationId: input.operationId,
        sameParamsHash: false,
      });
    }
    throw err;
  }

  return {
    id: recordId,
    operationId: input.operationId,
    idempotencyKey: input.idempotencyKey,
  };
}

export interface AppStorageClient {
  readonly pool: Pool;
  readonly db: AppDatabase;
  withTransaction<T>(
    fn: (tx: AppTransaction, locks?: AcquiredLocksResult) => Promise<T>,
    options?: AppTransactionOptions,
  ): Promise<T>;
  close(): Promise<void>;
}

export function createAppStorageFromPool(pool: Pool): AppStorageClient {
  const db = createAppDb(pool);
  return {
    pool,
    db,
    withTransaction: (fn, options) => withAppTransaction(db, fn, options),
    close: async () => {
      await pool.end();
    },
  };
}

export function createAppStorage(
  env: AppPoolEnv = process.env,
  overrides: Partial<PoolConfig> = {},
): AppStorageClient {
  const pool = createAppPool(env, overrides);
  return createAppStorageFromPool(pool);
}
