import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  INTERNAL_SELF_USE_NOTICE,
  OpportunityVerificationResultSchema,
  UniformNotFoundErrorSchema,
} from '@contracts/index';
import {
  SYNTHETIC_ACTOR_IDS,
  SYNTHETIC_OPPORTUNITY_IDS,
  loadSyntheticFixtures,
} from '@fixtures/v1/opportunities';
import {
  DETERMINISTIC_LOCK_ORDER,
  DuplicateSubmissionError,
  OpportunityScopeViolationError,
  SYNTHETIC_SEED_IDS,
  TenantScopeViolationError,
  VersionConflictError,
  advanceOpportunityEvidenceVersion,
  appendAuditEvent,
  assertOpportunityScope,
  assertTenantScope,
  buildDeterministicLockPlan,
  createAppStorage,
  getOpportunity,
  guardNoDuplicateSubmission,
  listAuditEvents,
  listOpportunities,
  seedSyntheticFixtures,
  updateWorkGraphRevision,
  withAppTransaction,
  type AppStorageClient,
  type OpportunityWithEvidenceSnapshot,
} from '@/storage';
import {
  ProhibitedClaimViolationError,
  assertNoProhibitedOpportunityClaims,
  verifyOpportunity03,
  verifyOpportunity03FromSnapshot,
  verifyOpportunity03OrNotFound,
} from '@/domain/opportunity';
import { acquireLiveDbSuiteLock, resolveTestDatabaseUrl } from './pg-test-env';

const TEST_DATABASE_URL = resolveTestDatabaseUrl();

describe('W1-S1 Unit: Deterministic Lock Order, Scoping & 03 Claim Guards', () => {
  it('builds lock plans strictly in canonical hierarchy order with sorted unique IDs', () => {
    const plan = buildDeterministicLockPlan({
      tenantId: 'tenant_synth_001',
      meteringAccountIds: ['acct_z', 'acct_a', 'acct_z'],
      workNodeIds: ['wn_2', 'wn_1'],
      workGraphIds: ['wg_b', 'wg_a'],
      opportunityIds: ['opp_beta_002', 'opp_alpha_001', 'opp_alpha_001'],
      tenantIds: ['tenant_b', 'tenant_synth_001'],
    });

    expect(plan.map((s) => s.table)).toEqual([...DETERMINISTIC_LOCK_ORDER]);
    expect(plan).toEqual([
      { table: 'tenants', ids: ['tenant_b', 'tenant_synth_001'] },
      { table: 'opportunities', ids: ['opp_alpha_001', 'opp_beta_002'] },
      { table: 'work_graphs', ids: ['wg_a', 'wg_b'] },
      { table: 'work_nodes', ids: ['wn_1', 'wn_2'] },
      { table: 'metering_accounts', ids: ['acct_a', 'acct_z'] },
    ]);
  });

  it('rejects cross-tenant and cross-opportunity scope violations', () => {
    expect(() =>
      assertTenantScope(
        { tenantId: 'tenant_synth_001' },
        'tenant_synth_iso_002',
        'test_read',
      ),
    ).toThrow(TenantScopeViolationError);

    expect(() =>
      assertOpportunityScope(
        {
          tenantId: 'tenant_synth_001',
          authorizedOpportunityIds: [SYNTHETIC_OPPORTUNITY_IDS.ALPHA],
        },
        {
          tenantId: 'tenant_synth_001',
          opportunityId: SYNTHETIC_OPPORTUNITY_IDS.BETA,
        },
        'test_opp_read',
      ),
    ).toThrow(OpportunityScopeViolationError);
  });

  it('enforces #02 and #03 prohibited claim guards while allowing factual pending statements', () => {
    const prohibitedSamples = [
      '与客户已预约正式会议，下周演示',
      '客户报价已确认，进入交付',
      '该项目已签约并已回款',
      '客户已收货，且吞吐达标、并发达标',
      'The meeting is scheduled and quote is accepted.',
      'Contract signed and payment received.',
      'Customer received device and concurrency SLA is met.',
    ];

    for (const sample of prohibitedSamples) {
      expect(() => assertNoProhibitedOpportunityClaims([sample])).toThrow(
        ProhibitedClaimViolationError,
      );
    }

    expect(() =>
      assertNoProhibitedOpportunityClaims([
        '历史会议记录已过期，未约定正式签约或回款时间。',
        '仅登记内部测试样机，客户收货签收与吞吐/并发指标均待核实。',
        '报价草案存在冲突且未经买单人签认。',
      ]),
    ).not.toThrow();
  });

  it('rejects cross-opportunity evidence injection inside verifyOpportunity03FromSnapshot (#04)', () => {
    const fixtures = loadSyntheticFixtures();
    const alpha = fixtures.opportunities[SYNTHETIC_OPPORTUNITY_IDS.ALPHA];
    const beta = fixtures.opportunities[SYNTHETIC_OPPORTUNITY_IDS.BETA];
    const now = new Date();

    const pollutedSnapshot: OpportunityWithEvidenceSnapshot = {
      opportunity: {
        id: alpha.opportunityId,
        tenantId: alpha.tenantId,
        projectId: alpha.projectId,
        codeName: alpha.codeName,
        title: alpha.title,
        evidenceVersion: alpha.evidenceVersion,
        policyEpoch: alpha.policyEpoch,
        buyerVerified: alpha.buyerVerified,
        sourceReadOnly: true,
        status: 'needs_verification',
        metadata: {},
        createdAt: now,
        updatedAt: now,
      },
      evidence: [
        {
          id: beta.evidence[0]!.evidenceId,
          tenantId: beta.tenantId,
          opportunityId: beta.opportunityId, // cross-opportunity pollution!
          evidenceVersion: 1,
          sourceTitle: beta.evidence[0]!.sourceTitle,
          evidenceKind: 'internal_test_device_log',
          excerpt: beta.evidence[0]!.excerpt,
          sha256Digest: beta.evidence[0]!.digest,
          observedDate: beta.evidence[0]!.observedDate,
          isExpired: false,
          isHiddenDependent: false,
          createdAt: now,
        },
      ],
    };

    expect(() => verifyOpportunity03FromSnapshot(pollutedSnapshot)).toThrow(
      OpportunityScopeViolationError,
    );
  });
});

describe.skipIf(!TEST_DATABASE_URL)(
  'W1-S1 Live PG 18 Integration: Storage Transactions, Isolation & 03 Verification',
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

    it('seeds synthetic fixtures idempotently into live PG 18', async () => {
      const first = await seedSyntheticFixtures(storage.db, {
        includeIsolatedTenant: true,
        resetMutableState: true,
      });
      const second = await seedSyntheticFixtures(storage.db, {
        includeIsolatedTenant: true,
        resetMutableState: true,
      });

      expect(first.opportunityIds).toEqual(
        expect.arrayContaining([
          SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
          SYNTHETIC_OPPORTUNITY_IDS.BETA,
          SYNTHETIC_SEED_IDS.OPPORTUNITY_ISOLATED,
        ]),
      );
      expect(second.releaseIds).toEqual(first.releaseIds);
      expect(second.artifactIds).toEqual(first.artifactIds);
    });

    it('acquires deterministic FOR UPDATE locks across all 5 tables and blocks cross-tenant locks', async () => {
      const lockOutcome = await storage.withTransaction(
        async (_tx, locks) => locks,
        {
          locks: {
            tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
            opportunityIds: [
              SYNTHETIC_OPPORTUNITY_IDS.BETA,
              SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
            ],
            workGraphIds: [SYNTHETIC_SEED_IDS.WORK_GRAPH_ALPHA],
            workNodeIds: [
              SYNTHETIC_SEED_IDS.WORK_NODE_ALPHA_2,
              SYNTHETIC_SEED_IDS.WORK_NODE_ALPHA_1,
            ],
            meteringAccountIds: [SYNTHETIC_SEED_IDS.METERING_ACCOUNT_PRIMARY],
          },
        },
      );

      expect(lockOutcome?.plan.map((step) => step.table)).toEqual([
        ...DETERMINISTIC_LOCK_ORDER,
      ]);
      expect(lockOutcome?.lockedByTable.tenants).toEqual([
        SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
      ]);
      expect(lockOutcome?.lockedByTable.opportunities).toEqual([
        SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
        SYNTHETIC_OPPORTUNITY_IDS.BETA,
      ]);
      expect(lockOutcome?.lockedByTable.work_graphs).toEqual([
        SYNTHETIC_SEED_IDS.WORK_GRAPH_ALPHA,
      ]);
      expect(lockOutcome?.lockedByTable.work_nodes).toEqual([
        SYNTHETIC_SEED_IDS.WORK_NODE_ALPHA_1,
        SYNTHETIC_SEED_IDS.WORK_NODE_ALPHA_2,
      ]);
      expect(lockOutcome?.lockedByTable.metering_accounts).toEqual([
        SYNTHETIC_SEED_IDS.METERING_ACCOUNT_PRIMARY,
      ]);

      // Cross-tenant lock attempt MUST fail with TenantScopeViolationError
      await expect(
        storage.withTransaction(async () => 'should_not_reach', {
          locks: {
            tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
            opportunityIds: [SYNTHETIC_SEED_IDS.OPPORTUNITY_ISOLATED],
          },
        }),
      ).rejects.toThrow(TenantScopeViolationError);
    });

    it('rejects duplicate command submissions via guardNoDuplicateSubmission', async () => {
      const uniqueSuffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
      const scope = {
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      };
      const baseSubmission = {
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        idempotencyKey: `idem_w1s1_${uniqueSuffix}`,
        operationId: `op_w1s1_${uniqueSuffix}`,
        scope: 'opportunity:verify_03',
        intent: 'verify_opportunity',
        paramsHash: 'a'.repeat(64),
        ifMatchVersion: 1,
      };

      const created = await storage.withTransaction((tx) =>
        guardNoDuplicateSubmission(tx, scope, baseSubmission),
      );
      expect(created.operationId).toBe(baseSubmission.operationId);

      // Replaying same idempotencyKey MUST throw DuplicateSubmissionError
      await expect(
        storage.withTransaction((tx) =>
          guardNoDuplicateSubmission(tx, scope, {
            ...baseSubmission,
            operationId: `op_w1s1_alt_${uniqueSuffix}`,
          }),
        ),
      ).rejects.toThrow(DuplicateSubmissionError);

      // Replaying same operationId MUST throw DuplicateSubmissionError
      await expect(
        storage.withTransaction((tx) =>
          guardNoDuplicateSubmission(tx, scope, {
            ...baseSubmission,
            idempotencyKey: `idem_w1s1_alt_${uniqueSuffix}`,
          }),
        ),
      ).rejects.toThrow(DuplicateSubmissionError);
    });

    it('enforces optimistic If-Match version concurrency on opportunities and work_graphs', async () => {
      const scope = { tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY };

      const updatedOpp = await withAppTransaction(storage.db, (tx) =>
        advanceOpportunityEvidenceVersion(tx, scope, {
          opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
          ifMatchEvidenceVersion: 1,
        }),
      );
      expect(updatedOpp.evidenceVersion).toBe(2);
      expect(updatedOpp.sourceReadOnly).toBe(true);

      // Stale If-Match=1 MUST throw VersionConflictError (412)
      await expect(
        withAppTransaction(storage.db, (tx) =>
          advanceOpportunityEvidenceVersion(tx, scope, {
            opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
            ifMatchEvidenceVersion: 1,
          }),
        ),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(VersionConflictError);
        const conflict = err as VersionConflictError;
        expect(conflict.httpStatus).toBe(412);
        expect(conflict.expectedVersion).toBe(1);
        expect(conflict.actualVersion).toBe(2);
        return true;
      });

      // Work graph optimistic version check
      const updatedWg = await withAppTransaction(storage.db, (tx) =>
        updateWorkGraphRevision(tx, scope, {
          workGraphId: SYNTHETIC_SEED_IDS.WORK_GRAPH_ALPHA,
          ifMatchGraphRev: 1,
          nextStatus: 'ready',
        }),
      );
      expect(updatedWg.graphRev).toBe(2);

      await expect(
        withAppTransaction(storage.db, (tx) =>
          updateWorkGraphRevision(tx, scope, {
            workGraphId: SYNTHETIC_SEED_IDS.WORK_GRAPH_ALPHA,
            ifMatchGraphRev: 1,
          }),
        ),
      ).rejects.toThrow(VersionConflictError);
    });

    it('runs verifyOpportunity03 strictly read-only on opp_alpha_001 enforcing #02 & #03', async () => {
      const scope = {
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        allowedProjectIds: ['proj_synth_pilot_a'],
        authorizedOpportunityIds: [SYNTHETIC_OPPORTUNITY_IDS.ALPHA],
      };

      const result = await verifyOpportunity03(
        storage.db,
        scope,
        SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      );
      expect(result).not.toBeNull();
      const verified = result!;

      // Must pass frozen contract schema
      expect(OpportunityVerificationResultSchema.safeParse(verified).success).toBe(
        true,
      );
      expect(verified.sourceLedgerReadOnly).toBe(true);
      expect(verified.evidenceVersion).toBe(1);
      expect(verified.version).toBe(1);
      expect(verified.buyerDecisionMakerVerified).toBe(false);

      // #02: expired schedule + conflicting quotes (188,000 vs 246,000) + missing buyer sign-off
      expect(
        verified.facts.some((f) => f.category === 'historical_record'),
      ).toBe(true);
      expect(verified.conflicts.length).toBeGreaterThanOrEqual(1);
      expect(
        verified.conflicts.some(
          (c) =>
            c.evidenceIds.includes('ev_alpha_quote_1') &&
            c.evidenceIds.includes('ev_alpha_quote_2'),
        ),
      ).toBe(true);
      expect(
        verified.missingEvidence.some(
          (m) => m.itemKey === 'buyer_signoff' && m.blocksStage04Release,
        ),
      ).toBe(true);

      // #03: test device only -> reports presence, explicitly marks receipt & SLA pending verification
      const deviceFact = verified.facts.find(
        (f) => f.category === 'internal_test_device_only',
      );
      expect(deviceFact).toBeDefined();
      expect(deviceFact?.evidenceIds).toContain('ev_alpha_device_test');
      expect(verified.claimGuards.noUnverifiedCustomerDeliveryReceipt).toBe(
        true,
      );
      expect(verified.claimGuards.noUnverifiedThroughputOrConcurrencySla).toBe(
        true,
      );
      expect(verified.claimGuards.pendingVerificationFlags).toEqual(
        expect.arrayContaining([
          'buyer_signoff_pending',
          'expired_schedule_reconfirmation_pending',
          'quote_conflict_resolution_pending',
          'customer_delivery_receipt_pending',
          'throughput_concurrency_sla_pending',
        ]),
      );

      // All emitted facts and nextSteps must pass strict prohibited-claim guard
      expect(() =>
        assertNoProhibitedOpportunityClaims([
          ...verified.facts.map((f) => f.statement),
          ...verified.nextSteps,
        ]),
      ).not.toThrow();
    });

    it('enforces #04 strict A/B opportunity and cross-tenant isolation with uniform 404', async () => {
      const alphaScope = {
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        allowedProjectIds: ['proj_synth_pilot_a'],
        authorizedOpportunityIds: [SYNTHETIC_OPPORTUNITY_IDS.ALPHA],
      };
      const betaScope = {
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        actorId: SYNTHETIC_ACTOR_IDS.UNAUTHORIZED_C,
        allowedProjectIds: ['proj_synth_pilot_b'],
        authorizedOpportunityIds: [SYNTHETIC_OPPORTUNITY_IDS.BETA],
      };

      const alphaVerified = await verifyOpportunity03(
        storage.db,
        alphaScope,
        SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      );
      const betaVerified = await verifyOpportunity03(
        storage.db,
        betaScope,
        SYNTHETIC_OPPORTUNITY_IDS.BETA,
      );

      expect(alphaVerified).not.toBeNull();
      expect(betaVerified).not.toBeNull();

      // Zero cross-opportunity canary or evidence leakage
      const alphaSerialized = JSON.stringify(alphaVerified);
      const betaSerialized = JSON.stringify(betaVerified);
      expect(alphaSerialized).not.toContain('SYNTH_BETA_CANARY_407B');
      expect(alphaSerialized).not.toContain('ev_beta_device_test');
      expect(alphaSerialized).not.toContain('opp_beta_002');
      expect(betaSerialized).not.toContain('SYNTH_ALPHA_CANARY_901A');
      expect(betaSerialized).not.toContain('ev_alpha_quote_1');
      expect(betaSerialized).not.toContain('opp_alpha_001');

      // Unauthorized caller querying opp_alpha_001 gets exact same 404 shape as nonexistent ID
      const unauthResult = await verifyOpportunity03OrNotFound(
        storage.db,
        betaScope,
        SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
        'req_unauth_001',
      );
      const nonexistentResult = await verifyOpportunity03OrNotFound(
        storage.db,
        betaScope,
        'opp_nonexistent_999',
        'req_unauth_001',
      );

      expect(unauthResult.ok).toBe(false);
      expect(nonexistentResult.ok).toBe(false);
      if (!unauthResult.ok && !nonexistentResult.ok) {
        expect(UniformNotFoundErrorSchema.parse(unauthResult.error)).toEqual(
          UniformNotFoundErrorSchema.parse(nonexistentResult.error),
        );
      }

      // Cross-tenant isolation: tenant_synth_001 cannot read tenant_synth_iso_002's opp_iso_999
      const crossTenantOpp = await getOpportunity(
        storage.db,
        { tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY },
        SYNTHETIC_SEED_IDS.OPPORTUNITY_ISOLATED,
      );
      expect(crossTenantOpp).toBeNull();

      const primaryTenantOpps = await listOpportunities(storage.db, {
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
      });
      expect(primaryTenantOpps.map((o) => o.id)).not.toContain(
        SYNTHETIC_SEED_IDS.OPPORTUNITY_ISOLATED,
      );
    });

    it('persists BYOS audit events with verbatim INTERNAL_SELF_USE_NOTICE in live PG 18', async () => {
      const eventId = `aud_w1s1_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const scope = {
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      };

      const saved = await appendAuditEvent(storage.db, scope, {
        id: eventId,
        tenantId: SYNTHETIC_SEED_IDS.TENANT_PRIMARY,
        actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        eventType: 'opportunity.verify_03.completed',
        resourceType: 'opportunity',
        resourceId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
        executionMode: 'byos_internal_self_use',
        policyEpoch: 1,
        controlEpoch: 1,
        payload: { evidenceVersion: 1 },
      });

      expect(saved.internalSelfUseNotice).toBe(INTERNAL_SELF_USE_NOTICE);
      expect(saved.retryInterceptionSupported).toBe(false);
      expect(saved.externalCustomerDeliveryBlocked).toBe(true);

      const events = await listAuditEvents(storage.db, scope, {
        resourceType: 'opportunity',
        resourceId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
      });
      expect(events.some((e) => e.id === eventId)).toBe(true);
    });
  },
);
