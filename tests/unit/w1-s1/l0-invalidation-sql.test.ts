import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  BackendFullInvalidationRecordSchema,
  FrontendAuthorizedProjectionSchema,
  L0FastPathResultSchema,
  UniformNotFoundErrorSchema,
} from '@contracts/index';
import {
  artifacts,
  authorizationGrants,
  opportunities,
  releases,
} from '@db/schema/index';
import {
  SYNTHETIC_ACTOR_IDS,
  SYNTHETIC_OPPORTUNITY_IDS,
} from '@fixtures/v1/opportunities';
import {
  SYNTHETIC_SEED_IDS,
  StorageError,
  createAppStorage,
  seedSyntheticFixtures,
  type AppStorageClient,
} from '@/storage';
import {
  DEFAULT_L0_HARD_CAP_MS,
  DEFAULT_L0_HIT_CAP_MS,
  buildFrontendAuthorizedProjection,
  computeInvalidationFastestSql,
  createInvalidationNdjsonReadable,
  executeL0InvalidationFastPath,
  parseInvalidationNdjsonStream,
  streamInvalidationProjection,
} from '@/domain/opportunity';
import { acquireLiveDbSuiteLock, resolveTestDatabaseUrl } from './pg-test-env';

const TEST_DATABASE_URL = resolveTestDatabaseUrl();

describe('W1-S1 Unit: Streaming NDJSON Projection Serialization', () => {
  it('streams large authorized projections as NDJSON chunks with cooperative event-loop yields and zero hidden metadata', async () => {
    const releaseIds = Array.from(
      { length: 250 },
      (_, i) => `rel_stream_${String(i).padStart(4, '0')}`,
    );
    const artifactIds = Array.from(
      { length: 250 },
      (_, i) => `art_stream_${String(i).padStart(4, '0')}`,
    );

    const projection = FrontendAuthorizedProjectionSchema.parse({
      viewerActorId: SYNTHETIC_ACTOR_IDS.REVIEWER_B,
      tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
      opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      evidenceVersion: 2,
      policyEpoch: 2,
      authorizedInvalidatedReleaseIds: releaseIds,
      authorizedInvalidatedArtifactIds: artifactIds,
      authorizedVisibleInvalidatedCount: 500,
      blockedActions: ['download_artifact'],
      nextRecommendedAction: '重新核对并签发 03->04 放行凭证',
      hiddenDependencyMetadataPresent: false,
    });

    // Verify cooperative event-loop yields allow timers to interleave during serialization
    let interleavedImmediateTicks = 0;
    let streamingDone = false;
    const tickLoop = () => {
      if (streamingDone) return;
      interleavedImmediateTicks += 1;
      setImmediate(tickLoop);
    };
    setImmediate(tickLoop);

    const readable = createInvalidationNdjsonReadable(projection, {
      chunkSize: 50,
    });
    const parsed = await parseInvalidationNdjsonStream(
      readable as AsyncIterable<string>,
    );
    streamingDone = true;

    expect(interleavedImmediateTicks).toBeGreaterThanOrEqual(2);
    // 1 header + 5 release chunks + 5 artifact chunks + 1 footer = 12 frames
    expect(parsed.frameCount).toBe(12);
    expect(parsed.projection).toEqual(projection);
    expect(parsed.projection.hiddenDependencyMetadataPresent).toBe(false);
    expect(parsed.projection.authorizedVisibleInvalidatedCount).toBe(500);
  });
});

describe.skipIf(!TEST_DATABASE_URL)(
  'W1-S1 Live PG 18 Integration: US-038 + P08 + G05 L0 Deterministic SQL Fast-Path',
  () => {
    let storage: AppStorageClient;
    let releaseSuiteLock: (() => Promise<void>) | null = null;

    beforeAll(async () => {
      releaseSuiteLock = await acquireLiveDbSuiteLock(TEST_DATABASE_URL!);
      storage = createAppStorage({ DATABASE_URL: TEST_DATABASE_URL! });
      await seedSyntheticFixtures(storage.db, {
        includeIsolatedTenant: true,
        resetMutableState: true,
      });
    });

    beforeEach(async () => {
      await seedSyntheticFixtures(storage.db, {
        includeIsolatedTenant: true,
        resetMutableState: true,
      });
    });

    afterAll(async () => {
      await storage.close();
      if (releaseSuiteLock) {
        await releaseSuiteLock();
      }
    });

    it('computes frozen P08 fastest equivalent indexed SQL baseline against live PG 18', async () => {
      const baseline = await computeInvalidationFastestSql(storage.db, {
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      });

      expect(baseline.opportunityFound).toBe(true);
      expect(baseline.currentEvidenceVersion).toBe(1);
      expect(baseline.currentPolicyEpoch).toBe(1);
      expect(baseline.elapsedMs).toBeGreaterThan(0);

      // Includes BOTH visible and hidden G05 dependent items for Opp A
      expect(baseline.candidateReleaseIds).toEqual([
        'rel_alpha_hidden_002',
        'rel_alpha_visible_001',
      ]);
      expect(baseline.candidateArtifacts.map((a) => a.artifactId)).toEqual([
        'art_alpha_hidden_002',
        'art_alpha_visible_001',
      ]);
      expect(
        baseline.candidateArtifacts.find(
          (a) => a.artifactId === 'art_alpha_hidden_002',
        )?.isHiddenFromOperator,
      ).toBe(true);
      expect(baseline.candidateGrantIds).toEqual(
        expect.arrayContaining([
          SYNTHETIC_SEED_IDS.GRANT_ALPHA_APPROVER,
          SYNTHETIC_SEED_IDS.GRANT_ALPHA_PENDING_DELEGATION_VISIBLE,
          SYNTHETIC_SEED_IDS.GRANT_ALPHA_PENDING_DELEGATION_HIDDEN,
        ]),
      );

      // Opp B is cleanly reported as unaffected sibling
      expect(baseline.unaffectedOpportunityIds).toContain(
        SYNTHETIC_OPPORTUNITY_IDS.BETA,
      );
      expect(baseline.unaffectedOpportunityIds).not.toContain(
        SYNTHETIC_SEED_IDS.OPPORTUNITY_ISOLATED,
      );
    });

    it('invalidates Opp A full backend set (incl. hidden G05 dependents), filters caller projection, leaves Opp B untouched, and streams NDJSON', async () => {
      const outcome = await executeL0InvalidationFastPath(storage.db, {
        taskId: 'l0_live_us038_001',
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
        actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        triggerReason: 'evidence_revised',
        ifMatchEvidenceVersion: 1,
        hardCapMs: DEFAULT_L0_HARD_CAP_MS,
        hHitCapMs: DEFAULT_L0_HIT_CAP_MS,
        caller: {
          viewerActorId: SYNTHETIC_ACTOR_IDS.REVIEWER_B,
          tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
          requestId: 'req_g05_operator_001',
          authorizedOpportunityIds: [SYNTHETIC_OPPORTUNITY_IDS.ALPHA],
          authorizedReleaseIds: ['rel_alpha_visible_001'],
          canViewHiddenDependents: false,
        },
      });

      // 1. L0 hit metrics & P08 baseline
      expect(outcome.route).toBe('l0_sql_fast_path');
      expect(outcome.fallbackReason).toBeNull();
      expect(L0FastPathResultSchema.parse(outcome.l0Metrics).classification).toBe(
        'hit',
      );
      expect(outcome.l0Metrics.effectiveElapsedMs).toBe(
        outcome.l0Metrics.rawElapsedMs,
      );
      expect(outcome.l0Metrics.rawElapsedMs).toBeLessThanOrEqual(
        DEFAULT_L0_HIT_CAP_MS,
      );
      expect(outcome.l0Metrics.p08FastestEquivalentSqlMs).toBeGreaterThan(0);

      // 2. G05 Standard Answer #1: Backend Full Invalidation (ALL Opp A dependents incl. hidden!)
      const backend = BackendFullInvalidationRecordSchema.parse(
        outcome.backendFullInvalidation,
      );
      expect(backend.previousEvidenceVersion).toBe(1);
      expect(backend.newEvidenceVersion).toBe(2);
      expect(backend.newPolicyEpoch).toBe(2);
      expect(backend.allInvalidatedReleaseIds).toEqual([
        'rel_alpha_hidden_002',
        'rel_alpha_visible_001',
      ]);
      expect(backend.allInvalidatedArtifactIds).toEqual([
        'art_alpha_hidden_002',
        'art_alpha_visible_001',
      ]);
      expect(backend.allInvalidatedApprovalIds).toEqual(
        expect.arrayContaining([
          SYNTHETIC_SEED_IDS.GRANT_ALPHA_APPROVER,
          SYNTHETIC_SEED_IDS.GRANT_ALPHA_PENDING_DELEGATION_VISIBLE,
          SYNTHETIC_SEED_IDS.GRANT_ALPHA_PENDING_DELEGATION_HIDDEN,
        ]),
      );
      expect(backend.unaffectedOpportunityIds).toEqual([
        SYNTHETIC_OPPORTUNITY_IDS.BETA,
      ]);

      // 3. Direct PG 18 readback proving Opp A rows are invalidated AND Opp B is 100% untouched
      const alphaReleasesDb = await storage.db
        .select()
        .from(releases)
        .where(eq(releases.opportunityId, SYNTHETIC_OPPORTUNITY_IDS.ALPHA));
      expect(alphaReleasesDb).toHaveLength(2);
      for (const r of alphaReleasesDb) {
        expect(r.status).toBe('invalidated');
        expect(r.invalidatedAt).not.toBeNull();
      }

      const alphaArtifactsDb = await storage.db
        .select()
        .from(artifacts)
        .where(eq(artifacts.opportunityId, SYNTHETIC_OPPORTUNITY_IDS.ALPHA));
      expect(alphaArtifactsDb).toHaveLength(2);
      for (const a of alphaArtifactsDb) {
        expect(a.approvalStatus).toBe('invalidated');
      }

      const alphaGrantsDb = await storage.db
        .select()
        .from(authorizationGrants)
        .where(
          eq(
            authorizationGrants.opportunityId,
            SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
          ),
        );
      expect(alphaGrantsDb.length).toBeGreaterThanOrEqual(3);
      for (const g of alphaGrantsDb) {
        expect(g.revokedAt).not.toBeNull();
      }

      // Opportunity B MUST remain 100% untouched in live PG 18
      const [betaOppDb] = await storage.db
        .select()
        .from(opportunities)
        .where(eq(opportunities.id, SYNTHETIC_OPPORTUNITY_IDS.BETA));
      expect(betaOppDb?.evidenceVersion).toBe(1);
      expect(betaOppDb?.policyEpoch).toBe(1);

      const betaReleasesDb = await storage.db
        .select()
        .from(releases)
        .where(eq(releases.opportunityId, SYNTHETIC_OPPORTUNITY_IDS.BETA));
      expect(betaReleasesDb).toHaveLength(1);
      expect(betaReleasesDb[0]?.status).toBe('active');
      expect(betaReleasesDb[0]?.invalidatedAt).toBeNull();

      const betaArtifactsDb = await storage.db
        .select()
        .from(artifacts)
        .where(eq(artifacts.opportunityId, SYNTHETIC_OPPORTUNITY_IDS.BETA));
      expect(betaArtifactsDb).toHaveLength(1);
      expect(betaArtifactsDb[0]?.approvalStatus).toBe('approved_internal_only');

      const betaGrantsDb = await storage.db
        .select()
        .from(authorizationGrants)
        .where(
          eq(authorizationGrants.opportunityId, SYNTHETIC_OPPORTUNITY_IDS.BETA),
        );
      expect(betaGrantsDb.length).toBeGreaterThanOrEqual(2);
      for (const g of betaGrantsDb) {
        expect(g.revokedAt).toBeNull();
      }

      // 4. G05 Standard Answer #2: Frontend Authorized Projection (ZERO hidden IDs, ZERO hidden counts!)
      expect(outcome.frontendAuthorizedProjection?.authorized).toBe(true);
      const projection = FrontendAuthorizedProjectionSchema.parse(
        outcome.frontendAuthorizedProjection?.projection,
      );
      expect(projection.authorizedInvalidatedReleaseIds).toEqual([
        'rel_alpha_visible_001',
      ]);
      expect(projection.authorizedInvalidatedArtifactIds).toEqual([
        'art_alpha_visible_001',
      ]);
      expect(projection.authorizedVisibleInvalidatedCount).toBe(2);
      expect(projection.hiddenDependencyMetadataPresent).toBe(false);

      const serializedProjection = JSON.stringify(projection);
      expect(serializedProjection).not.toContain('rel_alpha_hidden_002');
      expect(serializedProjection).not.toContain('art_alpha_hidden_002');

      // 5. Stream the live PG authorized projection as NDJSON and verify zero hidden leakage
      const streamedLines: string[] = [];
      for await (const line of streamInvalidationProjection(projection, {
        chunkSize: 1,
      })) {
        streamedLines.push(line);
      }
      const ndjsonPayload = streamedLines.join('');
      expect(ndjsonPayload).not.toContain('rel_alpha_hidden_002');
      expect(ndjsonPayload).not.toContain('art_alpha_hidden_002');

      const roundTripped = await parseInvalidationNdjsonStream(
        (async function* () {
          for (const line of streamedLines) yield line;
        })(),
      );
      expect(roundTripped.projection).toEqual(projection);

      // 6. Unauthorized caller (unauthorized_c) & cross-tenant caller receive uniform 404 (null projection)
      const unauthProjection = buildFrontendAuthorizedProjection({
        backendFullInvalidation: backend,
        artifactVisibility: outcome.p08Baseline!.candidateArtifacts,
        caller: {
          viewerActorId: SYNTHETIC_ACTOR_IDS.UNAUTHORIZED_C,
          tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
          requestId: 'req_g05_unauth_404',
          authorizedOpportunityIds: [SYNTHETIC_OPPORTUNITY_IDS.BETA],
        },
      });
      expect(unauthProjection.authorized).toBe(false);
      expect(unauthProjection.projection).toBeNull();
      expect(UniformNotFoundErrorSchema.parse(unauthProjection.notFound)).toEqual({
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
        requestId: 'req_g05_unauth_404',
      });

      const crossTenantProjection = buildFrontendAuthorizedProjection({
        backendFullInvalidation: backend,
        artifactVisibility: outcome.p08Baseline!.candidateArtifacts,
        caller: {
          viewerActorId: SYNTHETIC_SEED_IDS.ACTOR_ISOLATED,
          tenantId: SYNTHETIC_SEED_IDS.TENANT_ISOLATED,
          requestId: 'req_g05_unauth_404',
          authorizedOpportunityIds: [SYNTHETIC_OPPORTUNITY_IDS.ALPHA],
        },
      });
      expect(crossTenantProjection.authorized).toBe(false);
      expect(crossTenantProjection.projection).toBeNull();
      expect(crossTenantProjection.notFound).toEqual(unauthProjection.notFound);
    });

    it('forces RC8 H_hit cap overflow cleanly into mismatch_fallback capped at H', async () => {
      // Deterministic monotonic clock: 0ms -> 25ms (P08 baseline) -> 1,350ms (exceeds H_hit=1,000ms)
      const ticks = [0, 5, 30, 1_350];
      let idx = 0;
      const syntheticClock = () => {
        const val = ticks[Math.min(idx, ticks.length - 1)]!;
        idx += 1;
        return val;
      };

      const overflowResult = await executeL0InvalidationFastPath(storage.db, {
        taskId: 'l0_overflow_cap_001',
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
        actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        triggerReason: 'evidence_revised',
        hardCapMs: 40_000,
        hHitCapMs: 1_000,
        clockMs: syntheticClock,
        caller: {
          viewerActorId: SYNTHETIC_ACTOR_IDS.REVIEWER_B,
          tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
          requestId: 'req_overflow_001',
          authorizedOpportunityIds: [SYNTHETIC_OPPORTUNITY_IDS.ALPHA],
          authorizedReleaseIds: ['rel_alpha_visible_001'],
        },
      });

      expect(overflowResult.route).toBe('mismatch_fallback');
      expect(overflowResult.fallbackReason).toBe('h_hit_cap_exceeded');
      expect(overflowResult.l0Metrics.rawElapsedMs).toBeGreaterThan(1_000);
      expect(overflowResult.l0Metrics.classification).toBe('miss_capped_to_H');
      expect(overflowResult.l0Metrics.effectiveElapsedMs).toBe(40_000);
      expect(
        L0FastPathResultSchema.safeParse(overflowResult.l0Metrics).success,
      ).toBe(true);
    });

    it('deterministically routes out-of-scope predicates and dynamic SQL attempts to mismatch_fallback without executing SQL', async () => {
      const outOfScope = await executeL0InvalidationFastPath(storage.db, {
        taskId: 'l0_out_of_scope_001',
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
        actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        triggerReason: 'freeform_llm_predicate',
        hardCapMs: 40_000,
        hHitCapMs: 1_000,
        caller: {
          viewerActorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
          tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
          requestId: 'req_oos_001',
          authorizedOpportunityIds: [SYNTHETIC_OPPORTUNITY_IDS.ALPHA],
        },
      });

      expect(outOfScope.route).toBe('mismatch_fallback');
      expect(outOfScope.fallbackReason).toBe('out_of_scope_predicate');
      expect(outOfScope.backendFullInvalidation).toBeNull();
      expect(outOfScope.l0Metrics.classification).toBe('miss_capped_to_H');
      expect(outOfScope.l0Metrics.effectiveElapsedMs).toBe(40_000);

      const dynamicSqlAttempt = await executeL0InvalidationFastPath(storage.db, {
        taskId: 'l0_dynamic_sql_block_001',
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
        actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        triggerReason: 'evidence_revised',
        customPredicateSql: 'DELETE FROM opportunities; --',
        hardCapMs: 40_000,
        hHitCapMs: 1_000,
        caller: {
          viewerActorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
          tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
          requestId: 'req_dyn_001',
          authorizedOpportunityIds: [SYNTHETIC_OPPORTUNITY_IDS.ALPHA],
        },
      });

      expect(dynamicSqlAttempt.route).toBe('mismatch_fallback');
      expect(dynamicSqlAttempt.fallbackReason).toBe('dynamic_sql_forbidden');
      expect(dynamicSqlAttempt.backendFullInvalidation).toBeNull();
      expect(dynamicSqlAttempt.l0Metrics.classification).toBe('miss_capped_to_H');
      expect(dynamicSqlAttempt.l0Metrics.effectiveElapsedMs).toBe(40_000);

      // Verify Opp A remained completely untouched in live PG 18
      const [alphaOpp] = await storage.db
        .select()
        .from(opportunities)
        .where(eq(opportunities.id, SYNTHETIC_OPPORTUNITY_IDS.ALPHA));
      expect(alphaOpp?.evidenceVersion).toBe(1);

      // Invalid cap bounds (H_hit >= H) must be rejected synchronously
      await expect(
        executeL0InvalidationFastPath(storage.db, {
          taskId: 'l0_bad_caps_001',
          tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
          opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
          actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
          triggerReason: 'evidence_revised',
          hardCapMs: 1_000,
          hHitCapMs: 1_000,
          caller: {
            viewerActorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
            tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
            requestId: 'req_badcap_001',
            authorizedOpportunityIds: [SYNTHETIC_OPPORTUNITY_IDS.ALPHA],
          },
        }),
      ).rejects.toThrow(StorageError);
    });
  },
);
