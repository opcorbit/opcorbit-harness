import crypto from 'node:crypto';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import type { PoolClient } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
import * as dbSchema from '@db/schema/index';
import {
  BackendFullInvalidationRecordSchema,
  FrontendAuthorizedProjectionSchema,
  INTERNAL_SELF_USE_NOTICE,
  L0FastPathResultSchema,
  OpportunityIdSchema,
  TenantIdSchema,
  type BackendFullInvalidationRecord,
  type ExecutionMode,
  type FrontendAuthorizedProjection,
  type L0FastPathResult,
  type UniformNotFoundError,
} from '@contracts/index';
import {
  artifacts,
  authorizationGrants,
  opportunities,
  releases,
} from '@db/schema/index';
import {
  ResourceNotFoundError,
  StorageError,
  VersionConflictError,
  buildUniformNotFoundError,
  withAppTransaction,
  type AppDatabase,
  type AppDbOrTx,
} from '@/storage/db';
import { appendAuditEvent } from '@/storage/opportunity-repo';

/** RC8 pre-registered L0 hard cap H = 40s (40,000 ms). */
export const DEFAULT_L0_HARD_CAP_MS = 40_000 as const;

/** RC8 pre-registered L0 fast-path hit cap H_hit = 1.0s (1,000 ms), strictly << H. */
export const DEFAULT_L0_HIT_CAP_MS = 1_000 as const;

export const FROZEN_L0_TRIGGER_REASONS = [
  'evidence_revised',
  'release_revoked',
  'policy_epoch_bumped',
] as const;

export type FrozenL0TriggerReason = (typeof FROZEN_L0_TRIGGER_REASONS)[number];

const ALLOWED_TRIGGER_REASON_SET = new Set<string>(FROZEN_L0_TRIGGER_REASONS);

export interface ArtifactVisibilityMeta {
  artifactId: string;
  releaseId: string;
  isHiddenFromOperator: boolean;
}

export interface FastestSqlInvalidationBaseline {
  tenantId: string;
  opportunityId: string;
  opportunityFound: boolean;
  currentEvidenceVersion: number | null;
  currentPolicyEpoch: number | null;
  candidateReleaseIds: string[];
  candidateArtifacts: ArtifactVisibilityMeta[];
  candidateGrantIds: string[];
  unaffectedOpportunityIds: string[];
  elapsedMs: number;
}

export interface ComputeInvalidationFastestSqlParams {
  tenantId: string;
  opportunityId: string;
  /** Optional clock for deterministic timing measurement in unit tests. */
  clockMs?: () => number;
}

interface BaselineQueryRow {
  opp_found: boolean;
  evidence_version: number | null;
  policy_epoch: string | number | null;
  release_ids: string[] | null;
  artifacts_meta: Array<{
    artifactId: string;
    releaseId: string;
    isHiddenFromOperator: boolean;
  }> | null;
  grant_ids: string[] | null;
  unaffected_opp_ids: string[] | null;
}

/**
 * Frozen P08 Fastest Equivalent Indexed SQL Baseline (`computeInvalidationFastestSql`).
 *
 * Uses a single strictly parameterized, read-only indexed PostgreSQL CTE query
 * over `opportunities` (`opportunities_tenant_project_idx`),
 * `releases` (`releases_tenant_opp_idx`),
 * `artifacts` (`artifacts_opp_release_idx`), and
 * `authorization_grants` (`auth_grants_scope_idx`).
 *
 * NEVER accepts or executes model-generated SQL or dynamic predicates.
 */
export async function computeInvalidationFastestSql(
  db: AppDbOrTx,
  params: ComputeInvalidationFastestSqlParams,
): Promise<FastestSqlInvalidationBaseline> {
  const tenantId = TenantIdSchema.parse(params.tenantId);
  const opportunityId = OpportunityIdSchema.parse(params.opportunityId);
  const clock = params.clockMs ?? (() => performance.now());

  const startMs = clock();

  const result = await db.execute(sql`
    WITH target_opp AS (
      SELECT id, tenant_id, evidence_version, policy_epoch
      FROM opportunities
      WHERE tenant_id = ${tenantId}
        AND id = ${opportunityId}
      LIMIT 1
    ),
    stale_releases AS (
      SELECT r.id
      FROM releases r
      INNER JOIN target_opp o
        ON o.tenant_id = r.tenant_id
       AND o.id = r.opportunity_id
      WHERE r.tenant_id = ${tenantId}
        AND r.opportunity_id = ${opportunityId}
        AND r.status = 'active'
      ORDER BY r.id ASC
    ),
    stale_artifacts AS (
      SELECT a.id, a.release_id, a.is_hidden_from_operator
      FROM artifacts a
      INNER JOIN target_opp o
        ON o.tenant_id = a.tenant_id
       AND o.id = a.opportunity_id
      WHERE a.tenant_id = ${tenantId}
        AND a.opportunity_id = ${opportunityId}
        AND a.approval_status <> 'invalidated'
      ORDER BY a.id ASC
    ),
    stale_grants AS (
      SELECT g.id
      FROM authorization_grants g
      INNER JOIN target_opp o
        ON o.tenant_id = g.tenant_id
       AND o.id = g.opportunity_id
      WHERE g.tenant_id = ${tenantId}
        AND g.opportunity_id = ${opportunityId}
        AND g.revoked_at IS NULL
      ORDER BY g.id ASC
    ),
    other_opps AS (
      SELECT id
      FROM opportunities
      WHERE tenant_id = ${tenantId}
        AND id <> ${opportunityId}
      ORDER BY id ASC
    )
    SELECT
      EXISTS(SELECT 1 FROM target_opp) AS opp_found,
      (SELECT evidence_version FROM target_opp LIMIT 1) AS evidence_version,
      (SELECT policy_epoch FROM target_opp LIMIT 1) AS policy_epoch,
      COALESCE(
        (SELECT json_agg(id ORDER BY id ASC) FROM stale_releases),
        '[]'::json
      ) AS release_ids,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'artifactId', id,
              'releaseId', release_id,
              'isHiddenFromOperator', is_hidden_from_operator
            )
            ORDER BY id ASC
          )
          FROM stale_artifacts
        ),
        '[]'::json
      ) AS artifacts_meta,
      COALESCE(
        (SELECT json_agg(id ORDER BY id ASC) FROM stale_grants),
        '[]'::json
      ) AS grant_ids,
      COALESCE(
        (SELECT json_agg(id ORDER BY id ASC) FROM other_opps),
        '[]'::json
      ) AS unaffected_opp_ids
  `);

  const rawElapsed = Math.max(0.001, clock() - startMs);
  const row = (result.rows[0] ?? null) as BaselineQueryRow | null;

  if (!row || !row.opp_found) {
    return {
      tenantId,
      opportunityId,
      opportunityFound: false,
      currentEvidenceVersion: null,
      currentPolicyEpoch: null,
      candidateReleaseIds: [],
      candidateArtifacts: [],
      candidateGrantIds: [],
      unaffectedOpportunityIds: [],
      elapsedMs: rawElapsed,
    };
  }

  return {
    tenantId,
    opportunityId,
    opportunityFound: true,
    currentEvidenceVersion:
      row.evidence_version !== null ? Number(row.evidence_version) : null,
    currentPolicyEpoch:
      row.policy_epoch !== null ? Number(row.policy_epoch) : null,
    candidateReleaseIds: Array.isArray(row.release_ids) ? row.release_ids : [],
    candidateArtifacts: Array.isArray(row.artifacts_meta)
      ? row.artifacts_meta
      : [],
    candidateGrantIds: Array.isArray(row.grant_ids) ? row.grant_ids : [],
    unaffectedOpportunityIds: Array.isArray(row.unaffected_opp_ids)
      ? row.unaffected_opp_ids
      : [],
    elapsedMs: rawElapsed,
  };
}

export interface CallerProjectionContext {
  viewerActorId: string;
  tenantId: string;
  requestId: string;
  authorizedOpportunityIds: readonly string[];
  /** Explicit release IDs this caller is permitted to observe. */
  authorizedReleaseIds?: readonly string[];
  /** Only privileged auditors/owners explicitly cleared for hidden dependents may set true. */
  canViewHiddenDependents?: boolean;
}

export type AuthorizedProjectionResult =
  | {
      authorized: true;
      projection: FrontendAuthorizedProjection;
      notFound: null;
    }
  | {
      authorized: false;
      projection: null;
      notFound: UniformNotFoundError;
    };

/**
 * G05 Dual Standard Answer #2 (`FrontendAuthorizedProjection`).
 *
 * Strictly filters backend invalidation outputs by caller's `authorizedOpportunityIds`
 * and `authorizedReleaseIds`:
 * - ZERO hidden dependent IDs;
 * - ZERO hidden dependent counts;
 * - Uniform `null` + `404 Resource not found` when caller lacks opportunity access.
 */
export function buildFrontendAuthorizedProjection(params: {
  backendFullInvalidation: BackendFullInvalidationRecord;
  artifactVisibility: readonly ArtifactVisibilityMeta[];
  caller: CallerProjectionContext;
  blockedActions?: readonly string[];
  nextRecommendedAction?: string;
}): AuthorizedProjectionResult {
  const { backendFullInvalidation, artifactVisibility, caller } = params;

  if (
    caller.tenantId !== backendFullInvalidation.tenantId ||
    !caller.authorizedOpportunityIds.includes(
      backendFullInvalidation.opportunityId,
    )
  ) {
    return {
      authorized: false,
      projection: null,
      notFound: buildUniformNotFoundError(caller.requestId),
    };
  }

  const invalidatedReleaseSet = new Set(
    backendFullInvalidation.allInvalidatedReleaseIds,
  );
  const invalidatedArtifactSet = new Set(
    backendFullInvalidation.allInvalidatedArtifactIds,
  );

  // Determine releases visible to this caller
  const hiddenOnlyReleaseIds = new Set<string>();
  const visibleReleaseIdsFromArtifacts = new Set<string>();
  for (const art of artifactVisibility) {
    if (art.isHiddenFromOperator) {
      hiddenOnlyReleaseIds.add(art.releaseId);
    } else {
      visibleReleaseIdsFromArtifacts.add(art.releaseId);
    }
  }
  for (const relId of visibleReleaseIdsFromArtifacts) {
    hiddenOnlyReleaseIds.delete(relId);
  }

  let authorizedReleaseIds: string[];
  if (caller.authorizedReleaseIds !== undefined) {
    const allowedRelSet = new Set(caller.authorizedReleaseIds);
    authorizedReleaseIds =
      backendFullInvalidation.allInvalidatedReleaseIds.filter((relId) =>
        allowedRelSet.has(relId),
      );
  } else if (caller.canViewHiddenDependents) {
    authorizedReleaseIds = [...backendFullInvalidation.allInvalidatedReleaseIds];
  } else {
    authorizedReleaseIds =
      backendFullInvalidation.allInvalidatedReleaseIds.filter(
        (relId) => !hiddenOnlyReleaseIds.has(relId),
      );
  }

  const authorizedReleaseSet = new Set(authorizedReleaseIds);

  const authorizedArtifactIds = artifactVisibility
    .filter((art) => {
      if (!invalidatedArtifactSet.has(art.artifactId)) return false;
      if (!invalidatedReleaseSet.has(art.releaseId)) return false;
      if (!authorizedReleaseSet.has(art.releaseId)) return false;
      if (!caller.canViewHiddenDependents && art.isHiddenFromOperator) {
        return false;
      }
      return true;
    })
    .map((art) => art.artifactId)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const sortedAuthorizedReleaseIds = [...authorizedReleaseIds].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const projection = FrontendAuthorizedProjectionSchema.parse({
    viewerActorId: caller.viewerActorId,
    tenantId: backendFullInvalidation.tenantId,
    opportunityId: backendFullInvalidation.opportunityId,
    evidenceVersion: backendFullInvalidation.newEvidenceVersion,
    policyEpoch: backendFullInvalidation.newPolicyEpoch,
    authorizedInvalidatedReleaseIds: sortedAuthorizedReleaseIds,
    authorizedInvalidatedArtifactIds: authorizedArtifactIds,
    authorizedVisibleInvalidatedCount:
      sortedAuthorizedReleaseIds.length + authorizedArtifactIds.length,
    blockedActions:
      params.blockedActions && params.blockedActions.length > 0
        ? [...params.blockedActions]
        : ['download_artifact', 'stage_04_export'],
    nextRecommendedAction:
      params.nextRecommendedAction ??
      '原始商机证据版本已更新，请先完成 03 重新核对并由负责人重新签发 03->04 放行凭证。',
    hiddenDependencyMetadataPresent: false,
  });

  return {
    authorized: true,
    projection,
    notFound: null,
  };
}

export interface RunL0InvalidationInput {
  taskId: string;
  tenantId: string;
  opportunityId: string;
  actorId: string;
  /** Must be one of the frozen L0 trigger reasons; any out-of-scope value routes to mismatch_fallback. */
  triggerReason: string;
  /** Optional raw/dynamic predicate string; if present, deterministically rejected into mismatch_fallback (NEVER executed). */
  customPredicateSql?: string;
  ifMatchEvidenceVersion?: number;
  executionMode?: ExecutionMode;
  controlEpoch?: number;
  /** Caller authorization context for G05 Standard Answer #2 projection. */
  caller: CallerProjectionContext;
  /** Codex P0-05: Optional active PG transaction client so L0 SQL commits inside caller's single TX. */
  existingClient?: PoolClient;
  /** Pre-registered RC8 hard cap H in ms (default 40,000 ms). */
  hardCapMs?: number;
  /** Pre-registered RC8 hit cap H_hit in ms (default 1,000 ms; MUST satisfy H_hit < H). */
  hHitCapMs?: number;
  /** Optional monotonic clock hook for deterministic cap-overflow tests. */
  clockMs?: () => number;
}

export type L0InvalidationRoute = 'l0_sql_fast_path' | 'mismatch_fallback';

export type L0FallbackReason =
  | 'h_hit_cap_exceeded'
  | 'out_of_scope_predicate'
  | 'dynamic_sql_forbidden'
  | null;

export interface RunL0InvalidationOutput {
  route: L0InvalidationRoute;
  fallbackReason: L0FallbackReason;
  backendFullInvalidation: BackendFullInvalidationRecord | null;
  frontendAuthorizedProjection: AuthorizedProjectionResult | null;
  l0Metrics: L0FastPathResult;
  p08Baseline: FastestSqlInvalidationBaseline | null;
}

function measureP99Ms(
  histogram: ReturnType<typeof monitorEventLoopDelay>,
): number {
  const rawNs = histogram.percentile(99);
  if (!Number.isFinite(rawNs) || rawNs <= 0) {
    return 0;
  }
  return Number((rawNs / 1_000_000).toFixed(3));
}

/**
 * L0 Deterministic SQL Fast-Path (`US-038` + `P08` + `G05` + RC8 `H_hit << H`).
 *
 * 1. Validates pre-registered bounds (`0 < hHitCapMs < hardCapMs`) and frozen predicate scope.
 *    Out-of-scope predicates or dynamic/model-generated SQL NEVER execute and deterministically
 *    route to `route: 'mismatch_fallback'` capped at `H`.
 * 2. Executes P08 fastest equivalent indexed SQL baseline (`computeInvalidationFastestSql`).
 * 3. Inside one atomic transaction with deterministic lock order (`tenants` -> `opportunities`),
 *    advances Opportunity A `evidence_version` + `policy_epoch` and invalidates ALL dependent
 *    releases, artifacts (including hidden G05 dependents!), and active authorization grants /
 *    pending delegations for Opportunity A while leaving Opportunity B (`opp_beta_002`) untouched.
 * 4. Produces G05 Dual Standard Answers:
 *    - `backendFullInvalidation` (`BackendFullInvalidationRecordSchema`)
 *    - `frontendAuthorizedProjection` (`FrontendAuthorizedProjectionSchema` or uniform 404)
 * 5. Enforces RC8 `H_hit << H`: any elapsedMs > hHitCapMs deterministically routes to
 *    `route: 'mismatch_fallback'` with `classification: 'miss_capped_to_H'` and
 *    `effectiveElapsedMs === hardCapMs`.
 */
export async function executeL0InvalidationFastPath(
  db: AppDatabase,
  input: RunL0InvalidationInput,
): Promise<RunL0InvalidationOutput> {
  const tenantId = TenantIdSchema.parse(input.tenantId);
  const opportunityId = OpportunityIdSchema.parse(input.opportunityId);
  const hardCapMs = input.hardCapMs ?? DEFAULT_L0_HARD_CAP_MS;
  const hitCapMs = input.hHitCapMs ?? DEFAULT_L0_HIT_CAP_MS;

  if (!(hitCapMs > 0 && hardCapMs > 0 && hitCapMs < hardCapMs)) {
    throw new StorageError(
      'INVALID_L0_CAP_BOUNDS',
      `Invalid RC8 cap bounds: require 0 < hHitCapMs (${hitCapMs}) < hardCapMs (${hardCapMs})`,
      400,
    );
  }

  const clock = input.clockMs ?? (() => performance.now());
  const loopMonitor = monitorEventLoopDelay({ resolution: 10 });
  loopMonitor.enable();

  const totalStartMs = clock();

  try {
    // Hard security gate: NEVER execute model-generated SQL or out-of-scope predicates
    if (
      input.customPredicateSql !== undefined &&
      input.customPredicateSql.trim().length > 0
    ) {
      const rawElapsedMs = Math.max(0, clock() - totalStartMs);
      const eventLoopDelayP99Ms = measureP99Ms(loopMonitor);
      const l0Metrics = L0FastPathResultSchema.parse({
        taskId: input.taskId,
        opportunityId,
        hardCapMs,
        hitCapMs,
        rawElapsedMs,
        p08FastestEquivalentSqlMs: 0.001,
        classification: 'miss_capped_to_H',
        effectiveElapsedMs: hardCapMs,
        workerStreamSerialized: true,
        eventLoopDelayP99Ms,
      });
      return {
        route: 'mismatch_fallback',
        fallbackReason: 'dynamic_sql_forbidden',
        backendFullInvalidation: null,
        frontendAuthorizedProjection: null,
        l0Metrics,
        p08Baseline: null,
      };
    }

    if (!ALLOWED_TRIGGER_REASON_SET.has(input.triggerReason)) {
      const rawElapsedMs = Math.max(0, clock() - totalStartMs);
      const eventLoopDelayP99Ms = measureP99Ms(loopMonitor);
      const l0Metrics = L0FastPathResultSchema.parse({
        taskId: input.taskId,
        opportunityId,
        hardCapMs,
        hitCapMs,
        rawElapsedMs,
        p08FastestEquivalentSqlMs: 0.001,
        classification: 'miss_capped_to_H',
        effectiveElapsedMs: hardCapMs,
        workerStreamSerialized: true,
        eventLoopDelayP99Ms,
      });
      return {
        route: 'mismatch_fallback',
        fallbackReason: 'out_of_scope_predicate',
        backendFullInvalidation: null,
        frontendAuthorizedProjection: null,
        l0Metrics,
        p08Baseline: null,
      };
    }

    const triggerReason = input.triggerReason as FrozenL0TriggerReason;

    const existingTxDb: AppDbOrTx | null = input.existingClient
      ? (drizzle(input.existingClient, { schema: dbSchema }) as unknown as AppDbOrTx)
      : null;

    // 1. P08 Fastest Equivalent Indexed SQL Baseline measurement
    const p08Baseline = await computeInvalidationFastestSql(
      existingTxDb ?? db,
      {
        tenantId,
        opportunityId,
        clockMs: clock,
      },
    );

    const runInvalidationBody = async (tx: AppDbOrTx) => {
      const oppRows = await tx
        .select()
        .from(opportunities)
        .where(
          and(
            eq(opportunities.id, opportunityId),
            eq(opportunities.tenantId, tenantId),
          ),
        )
        .for('update')
        .limit(1);

        const currentOpp = oppRows[0];
        if (!currentOpp) {
          throw new ResourceNotFoundError();
        }

        if (
          input.ifMatchEvidenceVersion !== undefined &&
          currentOpp.evidenceVersion !== input.ifMatchEvidenceVersion
        ) {
          throw new VersionConflictError({
            resourceType: 'opportunity',
            resourceId: opportunityId,
            expectedVersion: input.ifMatchEvidenceVersion,
            actualVersion: currentOpp.evidenceVersion,
          });
        }

        const previousEvidenceVersion = currentOpp.evidenceVersion;
        const newEvidenceVersion = previousEvidenceVersion + 1;
        const newPolicyEpoch = currentOpp.policyEpoch + 1;
        const now = new Date();

        await tx
          .update(opportunities)
          .set({
            evidenceVersion: newEvidenceVersion,
            policyEpoch: newPolicyEpoch,
            status: 'needs_verification',
            updatedAt: now,
          })
          .where(
            and(
              eq(opportunities.id, opportunityId),
              eq(opportunities.tenantId, tenantId),
              eq(opportunities.evidenceVersion, previousEvidenceVersion),
            ),
          );

        // Invalidate ALL dependent releases for Opportunity A (visible + hidden)
        const invalidatedReleases = await tx
          .update(releases)
          .set({
            status: 'invalidated',
            invalidatedAt: now,
          })
          .where(
            and(
              eq(releases.tenantId, tenantId),
              eq(releases.opportunityId, opportunityId),
              eq(releases.status, 'active'),
            ),
          )
          .returning({ id: releases.id });

        // Invalidate ALL dependent artifacts for Opportunity A (visible + hidden)
        const invalidatedArtifacts = await tx
          .update(artifacts)
          .set({
            approvalStatus: 'invalidated',
          })
          .where(
            and(
              eq(artifacts.tenantId, tenantId),
              eq(artifacts.opportunityId, opportunityId),
              ne(artifacts.approvalStatus, 'invalidated'),
            ),
          )
          .returning({
            id: artifacts.id,
            releaseId: artifacts.releaseId,
            isHiddenFromOperator: artifacts.isHiddenFromOperator,
          });

        // Revoke ALL active authorization grants / pending delegations for Opportunity A
        const revokedGrants = await tx
          .update(authorizationGrants)
          .set({
            revokedAt: now,
          })
          .where(
            and(
              eq(authorizationGrants.tenantId, tenantId),
              eq(authorizationGrants.opportunityId, opportunityId),
              isNull(authorizationGrants.revokedAt),
            ),
          )
          .returning({ id: authorizationGrants.id });

        // Fetch unaffected sibling opportunities in same tenant (e.g. opp_beta_002)
        const siblingOpps = await tx
          .select({ id: opportunities.id })
          .from(opportunities)
          .where(
            and(
              eq(opportunities.tenantId, tenantId),
              ne(opportunities.id, opportunityId),
            ),
          )
          .orderBy(asc(opportunities.id));

        const sortedReleaseIds = invalidatedReleases
          .map((r) => r.id)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const sortedArtifactIds = invalidatedArtifacts
          .map((a) => a.id)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const sortedGrantIds = revokedGrants
          .map((g) => g.id)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const unaffectedOpportunityIds = siblingOpps.map((o) => o.id);

        const artifactVisibility: ArtifactVisibilityMeta[] =
          invalidatedArtifacts.map((a) => ({
            artifactId: a.id,
            releaseId: a.releaseId,
            isHiddenFromOperator: a.isHiddenFromOperator,
          }));

        const invalidationId = `inv_${crypto.randomUUID().replace(/-/g, '')}`;
        const backendFullInvalidation =
          BackendFullInvalidationRecordSchema.parse({
            invalidationId,
            tenantId,
            opportunityId,
            triggerReason,
            previousEvidenceVersion,
            newEvidenceVersion,
            newPolicyEpoch,
            allInvalidatedReleaseIds: sortedReleaseIds,
            allInvalidatedArtifactIds: sortedArtifactIds,
            allInvalidatedApprovalIds: sortedGrantIds,
            unaffectedOpportunityIds,
            committedAt: now.toISOString(),
          });

        const executionMode: ExecutionMode =
          input.executionMode ?? 'byos_internal_self_use';
        await appendAuditEvent(
          tx,
          { tenantId, actorId: input.actorId },
          {
            id: `aud_${crypto.randomUUID().replace(/-/g, '')}`,
            tenantId,
            actorId: input.actorId,
            eventType: 'opportunity.l0_invalidation_committed',
            resourceType: 'opportunity',
            resourceId: opportunityId,
            executionMode,
            internalSelfUseNotice:
              executionMode === 'byos_internal_self_use'
                ? INTERNAL_SELF_USE_NOTICE
                : null,
            policyEpoch: newPolicyEpoch,
            controlEpoch: input.controlEpoch ?? 1,
            payload: {
              invalidationId,
              triggerReason,
              previousEvidenceVersion,
              newEvidenceVersion,
              invalidatedReleaseCount: sortedReleaseIds.length,
              invalidatedArtifactCount: sortedArtifactIds.length,
              revokedGrantCount: sortedGrantIds.length,
            },
          },
        );

        return {
          backendFullInvalidation,
          artifactVisibility,
        };
      };

    // 2. Atomic full invalidation transaction: reuse caller's active PoolClient when provided (Codex P0-05)
    const txResult = existingTxDb
      ? await runInvalidationBody(existingTxDb)
      : await withAppTransaction(db, runInvalidationBody, {
          locks: {
            tenantId,
            opportunityIds: [opportunityId],
          },
        });

    // 3. Build G05 Standard Answer #2 (Frontend Authorized Projection)
    const frontendAuthorizedProjection = buildFrontendAuthorizedProjection({
      backendFullInvalidation: txResult.backendFullInvalidation,
      artifactVisibility: txResult.artifactVisibility,
      caller: input.caller,
    });

    // 4. Enforce RC8 H_hit << H hard cap
    const rawElapsedMs = Math.max(0, clock() - totalStartMs);
    const exceededHitCap = rawElapsedMs > hitCapMs;
    const eventLoopDelayP99Ms = measureP99Ms(loopMonitor);

    const l0Metrics = L0FastPathResultSchema.parse({
      taskId: input.taskId,
      opportunityId,
      hardCapMs,
      hitCapMs,
      rawElapsedMs,
      p08FastestEquivalentSqlMs: p08Baseline.elapsedMs,
      classification: exceededHitCap ? 'miss_capped_to_H' : 'hit',
      effectiveElapsedMs: exceededHitCap ? hardCapMs : rawElapsedMs,
      workerStreamSerialized: true,
      eventLoopDelayP99Ms,
    });

    return {
      route: exceededHitCap ? 'mismatch_fallback' : 'l0_sql_fast_path',
      fallbackReason: exceededHitCap ? 'h_hit_cap_exceeded' : null,
      backendFullInvalidation: txResult.backendFullInvalidation,
      frontendAuthorizedProjection,
      l0Metrics,
      p08Baseline,
    };
  } finally {
    loopMonitor.disable();
  }
}

export interface StreamInvalidationOptions {
  /** Number of IDs per NDJSON chunk before yielding cooperatively to the event loop. */
  chunkSize?: number;
}

export type InvalidationProjectionNdjsonFrame =
  | {
      type: 'header';
      viewerActorId: string;
      tenantId: string;
      opportunityId: string;
      evidenceVersion: number;
      policyEpoch: number;
      authorizedVisibleInvalidatedCount: number;
      hiddenDependencyMetadataPresent: false;
    }
  | {
      type: 'invalidated_releases_chunk';
      chunkIndex: number;
      releaseIds: string[];
    }
  | {
      type: 'invalidated_artifacts_chunk';
      chunkIndex: number;
      artifactIds: string[];
    }
  | {
      type: 'footer';
      blockedActions: string[];
      nextRecommendedAction: string;
      totalStreamedItems: number;
      hiddenDependencyMetadataPresent: false;
    };

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Cooperative streaming NDJSON serializer for `FrontendAuthorizedProjection`.
 * Yields to the Node event loop between chunks so large invalidation projections
 * never starve concurrent requests or inflate event-loop p99 delay.
 * Strictly validates input with `FrontendAuthorizedProjectionSchema` so zero
 * hidden metadata can enter the serialized stream.
 */
export async function* streamInvalidationProjection(
  projection: FrontendAuthorizedProjection,
  options: StreamInvalidationOptions = {},
): AsyncGenerator<string, void, undefined> {
  const validated = FrontendAuthorizedProjectionSchema.parse(projection);
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 64));

  const header: InvalidationProjectionNdjsonFrame = {
    type: 'header',
    viewerActorId: validated.viewerActorId,
    tenantId: validated.tenantId,
    opportunityId: validated.opportunityId,
    evidenceVersion: validated.evidenceVersion,
    policyEpoch: validated.policyEpoch,
    authorizedVisibleInvalidatedCount:
      validated.authorizedVisibleInvalidatedCount,
    hiddenDependencyMetadataPresent: false,
  };
  yield `${JSON.stringify(header)}\n`;

  let streamedCount = 0;
  for (
    let i = 0, chunkIndex = 0;
    i < validated.authorizedInvalidatedReleaseIds.length;
    i += chunkSize, chunkIndex += 1
  ) {
    const slice = validated.authorizedInvalidatedReleaseIds.slice(
      i,
      i + chunkSize,
    );
    streamedCount += slice.length;
    const frame: InvalidationProjectionNdjsonFrame = {
      type: 'invalidated_releases_chunk',
      chunkIndex,
      releaseIds: slice,
    };
    yield `${JSON.stringify(frame)}\n`;
    await yieldToEventLoop();
  }

  for (
    let i = 0, chunkIndex = 0;
    i < validated.authorizedInvalidatedArtifactIds.length;
    i += chunkSize, chunkIndex += 1
  ) {
    const slice = validated.authorizedInvalidatedArtifactIds.slice(
      i,
      i + chunkSize,
    );
    streamedCount += slice.length;
    const frame: InvalidationProjectionNdjsonFrame = {
      type: 'invalidated_artifacts_chunk',
      chunkIndex,
      artifactIds: slice,
    };
    yield `${JSON.stringify(frame)}\n`;
    await yieldToEventLoop();
  }

  const footer: InvalidationProjectionNdjsonFrame = {
    type: 'footer',
    blockedActions: validated.blockedActions,
    nextRecommendedAction: validated.nextRecommendedAction,
    totalStreamedItems: streamedCount,
    hiddenDependencyMetadataPresent: false,
  };
  yield `${JSON.stringify(footer)}\n`;
}

/**
 * Wraps `streamInvalidationProjection` in a standard Node `Readable` NDJSON stream.
 */
export function createInvalidationNdjsonReadable(
  projection: FrontendAuthorizedProjection,
  options: StreamInvalidationOptions = {},
): Readable {
  return Readable.from(streamInvalidationProjection(projection, options), {
    encoding: 'utf8',
  });
}

/**
 * Reconstructs and re-validates a `FrontendAuthorizedProjection` from an NDJSON stream.
 */
export async function parseInvalidationNdjsonStream(
  lines: AsyncIterable<string>,
): Promise<{
  projection: FrontendAuthorizedProjection;
  frameCount: number;
  frames: InvalidationProjectionNdjsonFrame[];
}> {
  let buffer = '';
  const frames: InvalidationProjectionNdjsonFrame[] = [];

  for await (const chunk of lines) {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        frames.push(JSON.parse(line) as InvalidationProjectionNdjsonFrame);
      }
      newlineIndex = buffer.indexOf('\n');
    }
  }
  if (buffer.trim().length > 0) {
    frames.push(JSON.parse(buffer.trim()) as InvalidationProjectionNdjsonFrame);
  }

  const header = frames.find((f) => f.type === 'header');
  const footer = frames.find((f) => f.type === 'footer');
  if (!header || !footer) {
    throw new StorageError(
      'INVALID_NDJSON_PROJECTION_STREAM',
      'NDJSON projection stream missing header or footer frame',
      500,
    );
  }

  const releaseIds: string[] = [];
  const artifactIds: string[] = [];
  for (const frame of frames) {
    if (frame.type === 'invalidated_releases_chunk') {
      releaseIds.push(...frame.releaseIds);
    } else if (frame.type === 'invalidated_artifacts_chunk') {
      artifactIds.push(...frame.artifactIds);
    }
  }

  const projection = FrontendAuthorizedProjectionSchema.parse({
    viewerActorId: header.viewerActorId,
    tenantId: header.tenantId,
    opportunityId: header.opportunityId,
    evidenceVersion: header.evidenceVersion,
    policyEpoch: header.policyEpoch,
    authorizedInvalidatedReleaseIds: releaseIds,
    authorizedInvalidatedArtifactIds: artifactIds,
    authorizedVisibleInvalidatedCount:
      header.authorizedVisibleInvalidatedCount,
    blockedActions: footer.blockedActions,
    nextRecommendedAction: footer.nextRecommendedAction,
    hiddenDependencyMetadataPresent: false,
  });

  return { projection, frameCount: frames.length, frames };
}
