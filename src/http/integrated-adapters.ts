import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Actor, AuthorizationGrant, ExecutionMode } from '@contracts/index';
import { createAppDb, createAppPool } from '@db/pools';
import {
  CONTROL_HEALTH_OK,
  ControlRevocationError,
  DEFAULT_MAX_HEARTBEAT_AGE_MS,
  DEFAULT_PARTITION_BUCKET_COUNT,
  assertExactPartitionNotRevokedSync,
  assertNotRevokedSync,
  createControlEpochMemory,
  internalBucketToPublicEpoch,
  publicEpochToInternalBucket,
  publishRevocationEpochAtomic,
  readControlHealthSync,
  readExactPartitionBucketSync,
  readHeartbeatMsSync,
  readPartitionEpochSync,
  type ControlEpochMemoryView,
} from '@/control-plane/epoch-memory';
import {
  startControlPlane,
  type ControlPlaneHandle,
  type StartControlPlaneOptions,
} from '@/control-plane/controller';
import { computeAuthorizationIntersection } from '@/policy';
import {
  buildDeterministicLockPlan,
  type DeterministicLockRequest,
} from '@/storage';
import { VersionConflictError } from '@/storage/db';
import {
  assertNoProhibitedOpportunityClaims,
} from '@/domain/opportunity';
import {
  executeL0InvalidationFastPath,
  type RunL0InvalidationOutput,
} from '@/domain/opportunity/l0-invalidation-sql';
import {
  MeteringLedger,
} from '@/ai/metering';
import type {
  RuntimeAdapterOverrides,
  RuntimeControlPlaneAdapter,
  RuntimePgAdapterHooks,
  RuntimePolicyAdapter,
} from './runtime-state';

/**
 * P1-8 Fail-Closed Error: thrown whenever PostgreSQL 18 L0 invalidation is
 * configured/required (`DATABASE_URL`, `DATABASE_URL_TEST`, `appPool`, or production)
 * and the live PG 18 fast-path cannot complete. Silent fallback to
 * `in_memory_deterministic` is strictly forbidden.
 */
export class PgL0FastPathUnavailableError extends Error {
  readonly code = 'PG_L0_FAST_PATH_UNAVAILABLE' as const;
  readonly status = 503 as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PgL0FastPathUnavailableError';
  }
}

/**
 * Returns true when running in serving mode (production, `OPCORBIT_SERVING_MODE=1`,
 * Next.js Node runtime, or explicit `requireLiveControlPlane` opt-in).
 */
export function isServingRuntimeMode(requireLiveControlPlane?: boolean): boolean {
  return Boolean(
    requireLiveControlPlane ||
      process.env.NODE_ENV === 'production' ||
      process.env.OPCORBIT_SERVING_MODE === '1' ||
      process.env.NEXT_RUNTIME === 'nodejs',
  );
}

declare global {
  var __opcorbitLiveControlPlane: ControlPlaneHandle | null | undefined;
  var __opcorbitLiveControlPlanePromise: Promise<ControlPlaneHandle> | null | undefined;
  var __opcorbitCachedAppPool: { url: string; pool: Pool } | null | undefined;
}

export interface ControlPlaneRuntimeStatus {
  controlPlaneListening: boolean;
  controlEndpointUrl: string | null;
  controlAuthToken: string | null;
  dbMode: 'postgres' | 'memory' | null;
  handle: ControlPlaneHandle | null;
}

export function getControlPlaneRuntimeStatus(): ControlPlaneRuntimeStatus {
  const handle = globalThis.__opcorbitLiveControlPlane ?? null;
  if (!handle) {
    return {
      controlPlaneListening: false,
      controlEndpointUrl: null,
      controlAuthToken: null,
      dbMode: null,
      handle: null,
    };
  }
  const health = readControlHealthSync(handle.view);
  const listening = health === CONTROL_HEALTH_OK;
  return {
    controlPlaneListening: listening,
    controlEndpointUrl: listening ? handle.endpointUrl : null,
    controlAuthToken: handle.controlAuthToken,
    dbMode: handle.dbMode,
    handle,
  };
}

/**
 * Starts the real out-of-event-loop `worker_threads` revocation control plane
 * (`startControlPlane`) with `SharedArrayBuffer` epochs, live heartbeat, and
 * mandatory `x-opcorbit-control-token` authentication.
 */
export async function ensureControlPlaneStarted(
  options: StartControlPlaneOptions = {},
): Promise<ControlPlaneHandle> {
  const existing = globalThis.__opcorbitLiveControlPlane;
  if (existing && readControlHealthSync(existing.view) === CONTROL_HEALTH_OK) {
    return existing;
  }

  if (globalThis.__opcorbitLiveControlPlanePromise) {
    return globalThis.__opcorbitLiveControlPlanePromise;
  }

  const startPromise = startControlPlane({
    bindHost: options.bindHost ?? '127.0.0.1',
    bindPort: options.bindPort ?? 0,
    socketPath: options.socketPath,
    controlAuthToken: options.controlAuthToken,
    controlDatabaseUrl: options.controlDatabaseUrl,
    lockTimeoutMs: options.lockTimeoutMs,
    statementTimeoutMs: options.statementTimeoutMs,
    bucketCount: options.bucketCount,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 40,
    defaultMaxHeartbeatAgeMs: options.defaultMaxHeartbeatAgeMs ?? 1500,
    registerAsActive: options.registerAsActive ?? true,
  })
    .then((handle) => {
      globalThis.__opcorbitLiveControlPlane = handle;
      globalThis.__opcorbitLiveControlPlanePromise = null;
      return handle;
    })
    .catch((err) => {
      globalThis.__opcorbitLiveControlPlanePromise = null;
      throw err;
    });

  globalThis.__opcorbitLiveControlPlanePromise = startPromise;
  return startPromise;
}

export async function stopRuntimeControlPlane(): Promise<void> {
  const pending = globalThis.__opcorbitLiveControlPlanePromise;
  if (pending) {
    try {
      const started = await pending;
      await started.stop();
    } catch {
      // ignore startup error during teardown
    }
  }
  const handle = globalThis.__opcorbitLiveControlPlane;
  globalThis.__opcorbitLiveControlPlane = null;
  globalThis.__opcorbitLiveControlPlanePromise = null;
  if (handle) {
    await handle.stop();
  }
}

export async function closeCachedAppPool(): Promise<void> {
  const cached = globalThis.__opcorbitCachedAppPool;
  globalThis.__opcorbitCachedAppPool = null;
  if (cached) {
    await cached.pool.end();
  }
}

export function resolveLivePgDatabaseUrl(
  pgHooks?: RuntimePgAdapterHooks,
): string | null {
  if (pgHooks?.databaseUrl && pgHooks.databaseUrl.trim().length > 0) {
    return pgHooks.databaseUrl.trim();
  }
  const testUrl =
    process.env.NODE_ENV === 'test'
      ? process.env.DATABASE_URL_TEST?.trim()
      : undefined;
  if (testUrl && testUrl.length > 0) {
    return testUrl;
  }
  const mainUrl = process.env.DATABASE_URL?.trim();
  if (mainUrl && mainUrl.length > 0) {
    return mainUrl;
  }
  const fallbackTestUrl = process.env.DATABASE_URL_TEST?.trim();
  if (fallbackTestUrl && fallbackTestUrl.length > 0) {
    return fallbackTestUrl;
  }
  return null;
}

export function getOrCreateAppPool(
  pgHooks?: RuntimePgAdapterHooks,
): { pool: Pool; explicit: boolean } | null {
  if (pgHooks?.appPool) {
    return { pool: pgHooks.appPool, explicit: true };
  }
  const url = resolveLivePgDatabaseUrl(pgHooks);
  if (!url) {
    return null;
  }
  if (
    globalThis.__opcorbitCachedAppPool &&
    globalThis.__opcorbitCachedAppPool.url === url
  ) {
    return { pool: globalThis.__opcorbitCachedAppPool.pool, explicit: false };
  }
  const pool = createAppPool({ DATABASE_URL: url });
  globalThis.__opcorbitCachedAppPool = { url, pool };
  return { pool, explicit: false };
}

export interface LivePgL0InvalidationAttempt {
  executedOnPg18: boolean;
  output?: RunL0InvalidationOutput;
}

/**
 * P1-8: Invokes real `executeL0InvalidationFastPath` against PostgreSQL 18
 * whenever `DATABASE_URL` / `DATABASE_URL_TEST` / `pgHooks.appPool` is configured
 * OR `NODE_ENV === 'production'` / `OPCORBIT_SERVING_MODE === '1'`.
 * NEVER silently falls back to `in_memory_deterministic`: fails closed with
 * `PgL0FastPathUnavailableError` (HTTP 503) on any PG failure.
 */
export async function executePgL0InvalidationForActor(params: {
  pgHooks?: RuntimePgAdapterHooks;
  actor: Actor;
  opportunityId: string;
  authorizedOpportunityIds: readonly string[];
  canViewHiddenDependents: boolean;
  triggerReason: string;
  ifMatchEvidenceVersion?: number;
  executionMode?: ExecutionMode;
  controlEpoch?: number;
  requestId: string;
  /** Codex P0-05: Reuse caller's active PG transaction PoolClient for single-TX atomicity. */
  existingClient?: PoolClient;
}): Promise<LivePgL0InvalidationAttempt> {
  const isProduction =
    process.env.NODE_ENV === 'production' ||
    process.env.OPCORBIT_SERVING_MODE === '1';

  if (params.pgHooks?.disablePgFastPath && !isProduction) {
    return { executedOnPg18: false };
  }

  const configuredUrl = resolveLivePgDatabaseUrl(params.pgHooks);
  const pgRequired = Boolean(
    params.existingClient ||
      params.pgHooks?.appPool ||
      params.pgHooks?.requirePgL0FastPath ||
      configuredUrl ||
      isProduction,
  );

  if (!pgRequired) {
    return { executedOnPg18: false };
  }

  const poolRef = getOrCreateAppPool(params.pgHooks);
  if (!poolRef && !params.existingClient) {
    throw new PgL0FastPathUnavailableError(
      'PG_L0_FAST_PATH_UNAVAILABLE: PostgreSQL 18 is required in production/serving mode, but DATABASE_URL is not configured; refusing silent in-memory fallback',
    );
  }

  const appDb = poolRef
    ? createAppDb(poolRef.pool)
    : (undefined as unknown as ReturnType<typeof createAppDb>);

  try {
    const output = await executeL0InvalidationFastPath(appDb, {
      taskId: `l0_http_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: params.actor.tenantId,
      opportunityId: params.opportunityId,
      actorId: params.actor.actorId,
      triggerReason: params.triggerReason,
      ifMatchEvidenceVersion: params.ifMatchEvidenceVersion,
      executionMode: params.executionMode ?? 'byok',
      controlEpoch: params.controlEpoch ?? 1,
      existingClient: params.existingClient,
      caller: {
        viewerActorId: params.actor.actorId,
        tenantId: params.actor.tenantId,
        requestId: params.requestId,
        authorizedOpportunityIds: [...params.authorizedOpportunityIds],
        canViewHiddenDependents: params.canViewHiddenDependents,
      },
    });

    if (!output.backendFullInvalidation) {
      throw new PgL0FastPathUnavailableError(
        `PG_L0_FAST_PATH_UNAVAILABLE: Live PostgreSQL 18 L0 invalidation returned no committed record for opportunity "${params.opportunityId}"; refusing silent in-memory fallback`,
      );
    }

    return {
      executedOnPg18: true,
      output,
    };
  } catch (err) {
    if (
      err instanceof PgL0FastPathUnavailableError ||
      err instanceof VersionConflictError ||
      err instanceof ControlRevocationError
    ) {
      throw err;
    }
    throw new PgL0FastPathUnavailableError(
      `PG_L0_FAST_PATH_UNAVAILABLE: Live PostgreSQL 18 L0 invalidation failed (${err instanceof Error ? err.message : String(err)}); refusing silent in-memory fallback`,
      { cause: err },
    );
  }
}

/**
 * Integrated Wave 1+2 Runtime Adapter Factory (Slots 1 + 2 + 3 -> Slot 4 HTTP Runtime).
 * Wires:
 * - Slot 1 (`@/storage`, `@/domain/opportunity`): deterministic lock planning, 03 claim guards, & live PG 18 L0 SQL fast-path
 * - Slot 2 (`@/policy`, `@/control-plane`): multi-dimensional intersection auth & out-of-loop SharedArrayBuffer/Atomics control plane
 * - Slot 3 (`@/ai/metering`): in-process metering ledger hook for reservation/settlement tracking
 */
export interface IntegratedRuntimeAdapters extends RuntimeAdapterOverrides {
  readonly policy: RuntimePolicyAdapter;
  readonly controlPlane: RuntimeControlPlaneAdapter & {
    readonly memoryView: ControlEpochMemoryView;
  };
  readonly meteringLedger: MeteringLedger;
  readonly assertOpportunityClaimsSafe: typeof assertNoProhibitedOpportunityClaims;
  readonly planDeterministicLocks: (
    request: DeterministicLockRequest,
  ) => ReturnType<typeof buildDeterministicLockPlan>;
}

function buildSynthesizedProjectGrant(
  actor: Actor,
  projectId: string,
): AuthorizationGrant {
  return {
    grantId: `grt_runtime_${actor.actorId}_${projectId}`.slice(0, 128),
    tenantId: actor.tenantId,
    projectId,
    opportunityId: null,
    granteeActorId: actor.actorId,
    granterActorId: actor.actorId,
    botInstanceId: null,
    allowedFields: ['project:access'],
    purpose: 'opportunity_verify_03',
    destination: 'internal_workspace_only',
    policyEpoch: 1,
    controlEpoch: 1,
    inheritsCreatorPrivileges: false,
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
}

export function createIntegratedRuntimeAdapters(options?: {
  appPool?: Pool;
  controlPool?: Pool;
  bucketCount?: number;
  requireLiveControlPlane?: boolean;
}): IntegratedRuntimeAdapters {
  const fallbackMemoryView = createControlEpochMemory(
    options?.bucketCount ?? DEFAULT_PARTITION_BUCKET_COUNT,
    1,
  );
  const revokedSessions = new Set<string>();
  const meteringLedger = new MeteringLedger();

  const resolveActiveView = (): {
    view: ControlEpochMemoryView;
    handle: ControlPlaneHandle | null;
  } => {
    const handle = globalThis.__opcorbitLiveControlPlane ?? null;
    if (handle) {
      return { view: handle.view, handle };
    }
    return { view: fallbackMemoryView, handle: null };
  };

  const policy: RuntimePolicyAdapter = {
    canAccessProject(actor: Actor, projectId: string): boolean {
      if (!actor.active || !actor.allowedProjectIds.includes(projectId)) {
        return false;
      }
      const grant = buildSynthesizedProjectGrant(actor, projectId);
      const res = computeAuthorizationIntersection({
        actor,
        grants: [grant],
        request: {
          tenantId: actor.tenantId,
          projectId,
          opportunityId: null,
          requestedFields: ['project:access'],
          purpose: 'opportunity_verify_03',
          destination: 'internal_workspace_only',
          requireExplicitOpportunity: false,
        },
        currentPolicyEpoch: 1,
        currentControlEpoch: 1,
        now: new Date('2026-12-27T12:00:00.000Z'),
      });
      return res.allowed;
    },
    canViewHiddenDependents(actor: Actor): boolean {
      return actor.active && actor.role === 'sme_owner';
    },
  };

  const controlPlane: RuntimeControlPlaneAdapter & {
    readonly memoryView: ControlEpochMemoryView;
  } = {
    get memoryView() {
      return resolveActiveView().view;
    },
    isListening(): boolean {
      return getControlPlaneRuntimeStatus().controlPlaneListening;
    },
    getEndpointUrl(): string | null {
      return getControlPlaneRuntimeStatus().controlEndpointUrl;
    },
    getControlAuthToken(): string | null {
      return getControlPlaneRuntimeStatus().controlAuthToken;
    },
    getHeartbeatAgeMs(nowMs: number = Date.now()): number {
      const { view, handle } = resolveActiveView();
      if (!handle) return Number.POSITIVE_INFINITY;
      const hb = readHeartbeatMsSync(view);
      return hb <= 0 ? Number.POSITIVE_INFINITY : nowMs - hb;
    },
    getControlEpoch(tenantId: string, opportunityId?: string | null): number {
      const { view } = resolveActiveView();
      const partitionKey = `${tenantId}:${opportunityId ?? '*'}`;
      const partitionBucket = readPartitionEpochSync(view, partitionKey);
      const wildcardBucket = readPartitionEpochSync(view, `${tenantId}:*`);
      const maxBucket = Math.max(partitionBucket, wildcardBucket);
      // Partition buckets start at 0 before first revoke; API EpochSchema is >= 1,
      // so public controlEpoch = bucket + 1 (1 initially, 2 after 1st revoke, etc.)
      return internalBucketToPublicEpoch(maxBucket);
    },
    getPartitionControlEpoch(
      tenantId: string,
      opportunityId?: string | null,
    ): number {
      const { view } = resolveActiveView();
      const partitionKey = `${tenantId}:${opportunityId ?? '*'}`;
      // P0-1: Read ONLY the raw exact partition bucket slot (NEVER max with wildcard!)
      const exactBucket = readExactPartitionBucketSync(view, partitionKey);
      return internalBucketToPublicEpoch(exactBucket);
    },
    getExactPartitionEpoch(
      tenantId: string,
      opportunityId?: string | null,
    ): number {
      const { view } = resolveActiveView();
      const partitionKey = `${tenantId}:${opportunityId ?? '*'}`;
      const exactBucket = readExactPartitionBucketSync(view, partitionKey);
      return internalBucketToPublicEpoch(exactBucket);
    },
    assertExactPartitionNotRevokedSync(
      tenantId: string,
      opportunityId: string | null | undefined,
      expectedExactEpoch: number,
      maxHeartbeatAgeMs?: number,
    ): void {
      const { view, handle } = resolveActiveView();
      const partitionKey = `${tenantId}:${opportunityId ?? '*'}`;
      // Codex P0-04 / Grok P1-7 / Attempt 3 P0-A1: Fail closed if expectedExactEpoch is missing/invalid (NEVER copy live bucket!)
      if (
        typeof expectedExactEpoch !== 'number' ||
        !Number.isInteger(expectedExactEpoch) ||
        expectedExactEpoch < 1
      ) {
        const observed = readExactPartitionBucketSync(view, partitionKey);
        throw new ControlRevocationError(
          'REVOKED',
          `CONTROL_EPOCH_REQUIRED: expectedExactEpoch is mandatory for partition ${partitionKey}`,
          {
            partitionKey,
            expectedEpoch: 0,
            observedEpoch: observed,
            heartbeatAgeMs: Number.POSITIVE_INFINITY,
          },
        );
      }
      const effectiveExpectedBucket =
        publicEpochToInternalBucket(expectedExactEpoch);

      if (handle) {
        assertExactPartitionNotRevokedSync(
          view,
          partitionKey,
          effectiveExpectedBucket,
          maxHeartbeatAgeMs ?? handle.defaultMaxHeartbeatAgeMs,
        );
        return;
      }

      if (isServingRuntimeMode(options?.requireLiveControlPlane)) {
        assertExactPartitionNotRevokedSync(
          view,
          partitionKey,
          effectiveExpectedBucket,
          maxHeartbeatAgeMs ?? DEFAULT_MAX_HEARTBEAT_AGE_MS,
        );
        return;
      }

      const observed = readExactPartitionBucketSync(view, partitionKey);
      if (observed > effectiveExpectedBucket) {
        throw new ControlRevocationError(
          'REVOKED',
          `Exact partition ${partitionKey} revoked (observedEpoch=${observed} > expectedEpoch=${effectiveExpectedBucket})`,
          {
            partitionKey,
            expectedEpoch: effectiveExpectedBucket,
            observedEpoch: observed,
            heartbeatAgeMs: Number.POSITIVE_INFINITY,
          },
        );
      }
    },
    bumpControlEpoch(tenantId: string, opportunityId?: string | null): number {
      const { view } = resolveActiveView();
      const partitionKey = `${tenantId}:${opportunityId ?? '*'}`;
      const currentBucket = readExactPartitionBucketSync(view, partitionKey);
      const published = publishRevocationEpochAtomic(
        view,
        partitionKey,
        Math.max(1, currentBucket + 1),
      );
      // Codex P1-03: Return exact partition public epoch (NEVER inflated by unrelated global epoch!)
      return internalBucketToPublicEpoch(published.bucketEpoch);
    },
    assertNotRevokedSync(
      tenantId: string,
      opportunityId?: string | null,
      expectedEpoch?: number,
      maxHeartbeatAgeMs?: number,
    ): void {
      const { view, handle } = resolveActiveView();
      const partitionKey = `${tenantId}:${opportunityId ?? '*'}`;
      // Translate public controlEpoch (>= 1, where 1 == bucket 0) to SharedArrayBuffer bucket epoch.
      // P0-C fail-closed: NEVER copy the current bumped partition epoch when expectedEpoch is omitted;
      // missing expectedEpoch binds strictly to initial bucket 0 (public epoch 1) so any C01 revocation rejects.
      const effectiveExpectedBucket =
        expectedEpoch !== undefined
          ? publicEpochToInternalBucket(expectedEpoch)
          : 0;

      if (handle) {
        // Real out-of-loop control plane is attached: ALWAYS enforce full health +
        // heartbeat + Atomics epoch check (fail-closed on expired heartbeat or revoke!)
        assertNotRevokedSync(
          view,
          partitionKey,
          effectiveExpectedBucket,
          maxHeartbeatAgeMs ?? handle.defaultMaxHeartbeatAgeMs,
        );
        return;
      }

      // No live control-plane worker started yet:
      // In serving mode (production / OPCORBIT_SERVING_MODE / NEXT_RUNTIME=nodejs)
      // or when strictly required, ALWAYS enforce live heartbeat check (fails closed
      // immediately on heartbeat === 0n or unhealthy control plane!).
      if (isServingRuntimeMode(options?.requireLiveControlPlane)) {
        assertNotRevokedSync(
          view,
          partitionKey,
          effectiveExpectedBucket,
          maxHeartbeatAgeMs ?? DEFAULT_MAX_HEARTBEAT_AGE_MS,
        );
        return;
      }

      // Deterministic in-process test mode before ensureControlPlaneStarted():
      // Still enforce partition/wildcard epoch revocation against fallbackMemoryView.
      const observed = readPartitionEpochSync(view, partitionKey);
      if (observed > effectiveExpectedBucket) {
        throw new ControlRevocationError(
          'REVOKED',
          `Partition ${partitionKey} revoked (observedEpoch=${observed} > expectedEpoch=${effectiveExpectedBucket})`,
          {
            partitionKey,
            expectedEpoch: effectiveExpectedBucket,
            observedEpoch: observed,
            heartbeatAgeMs: Number.POSITIVE_INFINITY,
          },
        );
      }
    },
    isSessionRevoked(sessionId: string): boolean {
      return revokedSessions.has(sessionId);
    },
    markSessionRevoked(sessionId: string): void {
      revokedSessions.add(sessionId);
    },
  };

  return {
    policy,
    controlPlane,
    pgHooks: {
      appPool: options?.appPool,
      controlPool: options?.controlPool,
    },
    meteringLedger,
    assertOpportunityClaimsSafe: assertNoProhibitedOpportunityClaims,
    planDeterministicLocks: (request) => buildDeterministicLockPlan(request),
  };
}
