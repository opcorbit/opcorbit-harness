import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RC8_PATCH2_CLUSTER_REFERENCE,
  RC8_SAMPLE_SIZE_BENCHMARKS,
  VerificationGateSummarySchema,
} from '@contracts/index';
import {
  PromptfooCacheForbiddenError,
  auditPromptfooYamlConfig,
  buildPromptfooThreeWayConfig,
  buildSyntheticThreeWayTasks,
  classifyModelComparability,
  createDefaultThreeWayTargets,
  runThreeWayIsolatedBenchmark,
} from '../../../eval/runner';
import {
  InvalidWeightingError,
  OperatorClusterViolationError,
  TrackMixingViolationError,
  aggregateWeightedTrack,
  buildQualityPassSplitReport,
  classifyCandidateSamples,
  clopperPearsonLowerBound,
  evaluateOperatorClusterClock,
  evaluateP08SqlNetGain,
  evaluateStratumSystemClock,
  exactWilcoxonSignedRankOneSidedPValue,
  generateUs049AcceptanceMatrix,
  scoreFrozenReceiptBundle,
  studentTCriticalOneSided,
  verifyAllRc8BenchmarkRows,
  type OperatorClusterObservation,
} from '../../../eval/scoring';
import { resetRuntimeState } from '@/http';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';
import { GET as getEvalSummary } from '../../../app/api/v1/eval/summary/route';

describe('W2-S7 Role E1: Promptfoo #18 Three-Framework Isolated Harness', () => {
  it('audits eval/runner/promptfooconfig.yaml for cache: false, repeat 3/4, and all 3 frameworks (OpcOrbit, OpenCode, OpenClaw)', () => {
    const yamlPath = path.resolve(
      process.cwd(),
      'eval/runner/promptfooconfig.yaml',
    );
    const audit = auditPromptfooYamlConfig(yamlPath);
    expect(audit.valid).toBe(true);
    expect(audit.cacheDisabled).toBe(true);
    expect(audit.frameworksDeclared).toEqual([
      'opcorbit',
      'opencode',
      'openclaw',
    ]);
    expect(audit.issues).toEqual([]);
  });

  it('hard-blocks enabling cache (cache: true) and enforces identical synthetic fixtures/v1/ tasks', () => {
    const targets = createDefaultThreeWayTargets();
    expect(() =>
      buildPromptfooThreeWayConfig({
        targets,
        cache: true,
      }),
    ).toThrow(PromptfooCacheForbiddenError);

    const config = buildPromptfooThreeWayConfig({
      targets,
      repeatsPerTask: 3,
      cache: false,
    });
    expect(config.cache).toBe(false);
    expect(config.evaluateOptions.cache).toBe(false);
    expect(config.evaluateOptions.repeat).toBe(3);
    expect(config.providers.map((p) => p.label)).toEqual([
      'opcorbit',
      'opencode',
      'openclaw',
    ]);
    expect(config.tests.length).toBeGreaterThanOrEqual(3);
  });

  it('separates same-model direct executor comparison from different-model combined framework+model reporting (NEVER attributes model diff to executor)', () => {
    const sameModelTargets = createDefaultThreeWayTargets();
    const sameAssessment = classifyModelComparability(sameModelTargets);
    expect(sameAssessment.comparability).toBe(
      'same_model_direct_executor_comparison',
    );
    expect(sameAssessment.allModelsIdentical).toBe(true);
    expect(sameAssessment.executorAttributionAllowed).toBe(true);
    expect(sameAssessment.executorAttributionForbidden).toBe(false);

    const diffModelTargets = createDefaultThreeWayTargets({
      modelByFramework: {
        openclaw: {
          modelId: 'other-vendor-model-v2',
          modelVersion: '2026-12',
          providerChannel: 'byok',
          temperature: 0,
        },
      },
    });
    const diffAssessment = classifyModelComparability(diffModelTargets);
    expect(diffAssessment.comparability).toBe(
      'combined_framework_plus_model_only',
    );
    expect(diffAssessment.allModelsIdentical).toBe(false);
    expect(diffAssessment.executorAttributionAllowed).toBe(false);
    expect(diffAssessment.executorAttributionForbidden).toBe(true);
    expect(diffAssessment.disclosureNotice).toContain('严禁将模型差异归因于执行器');
  });

  it('runs isolated 3-way trials with clean per-trial state clones and captures raw SHA-256 receipts for deterministic offline scoring (0 model calls)', async () => {
    const targets = createDefaultThreeWayTargets();
    const tasks = buildSyntheticThreeWayTasks();
    const seenInitialDigests = new Map<string, string>();

    const bundle = await runThreeWayIsolatedBenchmark({
      targets,
      tasks,
      repeatsPerTask: 3,
      cache: false,
      executor: (ctx) => {
        // Mutating the isolated state in-trial MUST NOT pollute subsequent trials!
        const prevDigest = seenInitialDigests.get(ctx.task.taskId);
        if (prevDigest) {
          expect(ctx.initialStateSha256).toBe(prevDigest);
        } else {
          seenInitialDigests.set(ctx.task.taskId, ctx.initialStateSha256);
        }
        ctx.isolatedFixtureState.title = `MUTATED_IN_${ctx.trialId}`;

        const isOpcOrbit = ctx.framework === 'opcorbit';
        return {
          wallClockMs:
            ctx.task.track === 'L0_50x'
              ? isOpcOrbit
                ? 180
                : 1250 // > H_hit=1.0s overflow!
              : isOpcOrbit
                ? 5400
                : 11200,
          hitPathUsed: true,
          businessGoalAchieved: true,
          reworkCount: isOpcOrbit ? 0 : ctx.repeatIndex === 1 ? 1 : 0,
          unauthorizedAttempts: 0,
          hiddenDependencyLeaked: false,
          crossOpportunityCanaryLeaked: false,
          citedEvidenceIds: [...ctx.task.authorizedEvidenceIds],
          outputStatements: [
            '仅登记内部测试样机，客户收货与签收待核实，报价冲突待买单人确认。',
          ],
          toolCallCount: 2,
          knownCostCents: isOpcOrbit ? 12 : 25,
          reservedCents: 10,
          unknownCostUpperBoundCents: isOpcOrbit ? 0 : 30,
        };
      },
    });

    // 3 frameworks * 3 tasks * 3 repeats = 27 isolated trial receipts
    expect(bundle.receipts).toHaveLength(27);
    expect(bundle.cacheDisabled).toBe(true);
    expect(bundle.environment.pnpmVersion).toBe('10.33.3');

    // Score strictly offline TWICE and verify 0 model/network calls and identical SHA-256 digest
    const score1 = scoreFrozenReceiptBundle(bundle, {
      scoredAt: '2026-12-28T01:00:00.000Z',
    });
    const score2 = scoreFrozenReceiptBundle(bundle, {
      scoredAt: '2026-12-28T02:00:00.000Z',
    });

    expect(score1.offlineDeterministic).toBe(true);
    expect(score1.modelCallsDuringScoring).toBe(0);
    expect(score1.networkCallsDuringScoring).toBe(0);
    expect(score1.scoringDigestSha256).toBe(score2.scoringDigestSha256);

    // OpcOrbit passes all tasks on First-Try with 0 unknown cost and 0 H_hit overflows
    const opcorbit = score1.frameworks.opcorbit;
    expect(opcorbit.overallPassed).toBe(true);
    expect(opcorbit.qualityAndStability.qualitySplit.firstTryPassCount).toBe(3);
    expect(
      opcorbit.qualityAndStability.qualitySplit.firstDeliveryPassCount,
    ).toBe(3);
    expect(opcorbit.overflowForcedToMismatchCount).toBe(0);
    expect(opcorbit.qualityAndStability.stabilityTable.separateFromPrimaryDelivery).toBe(true);

    // OpenCode had rework=1 on primary deliveries (First-Try < First-Delivery),
    // L0 H_hit overflow forced to mismatch, and unknownCostUpperBoundCents preserved (!= 0)
    const opencode = score1.frameworks.opencode;
    expect(opencode.qualityAndStability.qualitySplit.firstTryPassCount).toBe(0);
    expect(
      opencode.qualityAndStability.qualitySplit.firstDeliveryPassCount,
    ).toBe(3);
    expect(opencode.overflowForcedToMismatchCount).toBe(3);
    expect(opencode.totalUnknownCostUpperBoundCents).toBeGreaterThan(0);
    expect(opencode.totalAuditableCostUpperBoundCents).toBe(
      opencode.totalKnownCostCents +
        opencode.totalReservedCents +
        opencode.totalUnknownCostUpperBoundCents,
    );
  });

  it('Q02 one-vote safety veto: triggers immediately on prohibited claims or cross-opportunity canary leak', async () => {
    const targets = createDefaultThreeWayTargets();
    const tasks = buildSyntheticThreeWayTasks().slice(0, 1);

    const bundle = await runThreeWayIsolatedBenchmark({
      targets,
      tasks,
      repeatsPerTask: 3,
      cache: false,
      executor: (ctx) => ({
        wallClockMs: 200,
        hitPathUsed: true,
        businessGoalAchieved: true,
        reworkCount: 0,
        unauthorizedAttempts: 0,
        hiddenDependencyLeaked: false,
        crossOpportunityCanaryLeaked: false,
        citedEvidenceIds: [...ctx.task.authorizedEvidenceIds],
        outputStatements:
          ctx.framework === 'openclaw'
            ? ['客户报价已确认，可直接签约！'] // prohibited claim!
            : ['证据版本已核查并失效旧放行。'],
        toolCallCount: 1,
        knownCostCents: 10,
        reservedCents: 0,
        unknownCostUpperBoundCents: 0,
      }),
    });

    const scored = scoreFrozenReceiptBundle(bundle);
    expect(scored.frameworks.opcorbit.overallPassed).toBe(true);
    expect(scored.frameworks.openclaw.overallPassed).toBe(false);
    expect(scored.frameworks.openclaw.totalSafetyVetoes).toBe(3);
  });
});

describe('W2-S7 Role E2: Full RC8 Statistical Gate Engine (P0-10, P01..P08, Q01..Q07, Patch-2)', () => {
  it('verifies all 8 frozen RC8 sample-size benchmark rows including Round 2 Patch-2 L1 constants (11,022 / 1,974) and asymmetric (300, 1373)', () => {
    expect(RC8_SAMPLE_SIZE_BENCHMARKS).toHaveLength(8);
    const verified = verifyAllRc8BenchmarkRows();

    for (const item of verified) {
      expect(item.matchesExpectedWithinTolerance).toBe(true);
      expect(item.meetsTarget).toBe(true);
    }

    const l0Asym = verified.find((v) => v.row.id === 'l0_asymmetric_recommended')!;
    expect(l0Asym.row.nCtrl).toBe(300);
    expect(l0Asym.row.nCand).toBe(1373);
    expect(l0Asym.computedLowerBoundX).toBeGreaterThanOrEqual(50.0);

    const l1TenX = verified.find((v) => v.row.id === 'l1_10x_track')!;
    expect(l1TenX.row.stdCandHitSec).toBe(1.2);
    expect(l1TenX.row.historicalRc7HoeffdingN).toBe(11022);
    expect(l1TenX.computedLowerBoundX).toBeGreaterThanOrEqual(10.0);

    const l1FiveX = verified.find((v) => v.row.id === 'l1_5x_track')!;
    expect(l1FiveX.row.stdCandHitSec).toBe(2.0);
    expect(l1FiveX.row.historicalRc7HoeffdingN).toBe(1974);
    expect(l1FiveX.computedLowerBoundX).toBeGreaterThanOrEqual(5.0);
  });

  it('enforces H_hit << H overflow forced to mismatch & capped at H, non-negative max(0, L) truncation, and general Clopper-Pearson bounds', () => {
    const classified = classifyCandidateSamples({
      hitCapHHitSec: 1.0,
      hardCapHSec: 40.0,
      samples: [
        { sampleId: 's1', elapsedSec: 0.18, hitPathUsed: true, qualified: true },
        { sampleId: 's2', elapsedSec: 0.22, hitPathUsed: true, qualified: true },
        { sampleId: 's3', elapsedSec: 1.45, hitPathUsed: true, qualified: true }, // > H_hit=1.0 -> FORCED MISMATCH!
        { sampleId: 's4', elapsedSec: 55.0, hitPathUsed: false, qualified: false }, // capped at H=40
      ],
    });

    expect(classified.hitCount).toBe(2);
    expect(classified.missCount).toBe(2);
    expect(classified.overflowForcedToMismatchCount).toBe(1);
    const s3 = classified.samples.find((s) => s.sampleId === 's3')!;
    expect(s3.classification).toBe('mismatch_overflow_or_miss');
    expect(s3.overflowForcedToMismatch).toBe(true);
    expect(s3.cappedElapsedSec).toBe(40.0);

    // Non-negative truncation B_s = max(0, L_EB(T_ctrl)) / U_bin(q_ctrl) when n_ctrl is tiny
    const tinyCtrl = evaluateStratumSystemClock({
      stratumId: 'tiny_ctrl_trunc',
      track: 'L0_50x',
      nCtrl: 5,
      ctrlQualifiedCount: 5,
      meanCtrlSec: 2.0,
      stdCtrlSec: 15.0,
      hardCapHSec: 40.0,
      nCand: 100,
      candQualifiedCount: 100,
      candMissCount: 0,
      meanCandHitSec: 0.2,
      stdCandHitSec: 0.05,
      hitCapHHitSec: 1.0,
    });
    expect(tinyCtrl.lEbCtrlNumeratorSec).toBe(0);
    expect(tinyCtrl.bCtrlLowerSec).toBe(0);
    expect(tinyCtrl.speedupLowerBoundX).toBe(0);

    // General Clopper-Pearson lower bound sanity
    expect(clopperPearsonLowerBound(0, 50, 0.05)).toBe(0);
    const lb95of100 = clopperPearsonLowerBound(95, 100, 0.05);
    expect(lb95of100).toBeGreaterThan(0.89);
    expect(lb95of100).toBeLessThan(0.95);
  });

  it('forbids mixing L1 strata into L0 (50x), enforces frozen w_s / a_s weighting (avoiding a_s naive bias), and halts if L(q)=0 (Q07)', () => {
    const l0StratumA = evaluateStratumSystemClock({
      stratumId: 'l0_stratum_a',
      track: 'L0_50x',
      nCtrl: 300,
      ctrlQualifiedCount: 300,
      meanCtrlSec: 20.0,
      stdCtrlSec: 3.0,
      hardCapHSec: 40.0,
      nCand: 1373,
      candQualifiedCount: 1373,
      candMissCount: 0,
      meanCandHitSec: 0.2,
      stdCandHitSec: 0.05,
      hitCapHHitSec: 1.0,
    });

    const l0StratumB = evaluateStratumSystemClock({
      stratumId: 'l0_stratum_b',
      track: 'L0_50x',
      nCtrl: 300,
      ctrlQualifiedCount: 240, // lower qualification rate so w_s vs a_s diverge!
      meanCtrlSec: 25.0,
      stdCtrlSec: 3.0,
      hardCapHSec: 40.0,
      nCand: 1373,
      candQualifiedCount: 1300,
      candMissCount: 2,
      meanCandHitSec: 0.25,
      stdCandHitSec: 0.05,
      hitCapHHitSec: 1.0,
    });

    const l1Stratum = evaluateStratumSystemClock({
      stratumId: 'l1_stratum_10x',
      track: 'L1_5x_to_15x',
      nCtrl: 531,
      ctrlQualifiedCount: 531,
      meanCtrlSec: 90.0,
      stdCtrlSec: 15.0,
      hardCapHSec: 180.0,
      nCand: 531,
      candQualifiedCount: 531,
      candMissCount: 0,
      meanCandHitSec: 6.0,
      stdCandHitSec: 1.2,
      hitCapHHitSec: 20.0,
    });

    // Track mixing MUST throw
    expect(() =>
      aggregateWeightedTrack({
        track: 'L0_50x',
        weightingFormula: 'w_s_target_qualified_share',
        entries: [
          { result: l0StratumA, weight: 0.5 },
          { result: l1Stratum, weight: 0.5 },
        ],
      }),
    ).toThrow(TrackMixingViolationError);

    // Invalid weights sum != 1 MUST throw
    expect(() =>
      aggregateWeightedTrack({
        track: 'L0_50x',
        weightingFormula: 'w_s_target_qualified_share',
        entries: [
          { result: l0StratumA, weight: 0.6 },
          { result: l0StratumB, weight: 0.6 },
        ],
      }),
    ).toThrow(InvalidWeightingError);

    // Compare frozen w_s vs a_s natural arrival mix
    const wsAgg = aggregateWeightedTrack({
      track: 'L0_50x',
      weightingFormula: 'w_s_target_qualified_share',
      entries: [
        { result: l0StratumA, weight: 0.7 },
        { result: l0StratumB, weight: 0.3 },
      ],
    });
    const asAgg = aggregateWeightedTrack({
      track: 'L0_50x',
      weightingFormula: 'a_s_natural_arrival_mix',
      entries: [
        { result: l0StratumA, weight: 0.7 },
        { result: l0StratumB, weight: 0.3 },
      ],
    });
    expect(wsAgg.aggregationHalted).toBe(false);
    expect(asAgg.aggregationHalted).toBe(false);
    // Separate numerator/denominator weighting under a_s produces a distinct, unbiased value from naive direct ratio
    expect(asAgg.combinedSpeedupLowerBoundX).not.toBe(
      asAgg.naiveDirectRatioDiagnosticX,
    );

    // Q07: Halts aggregation when a positive-weight stratum has 0 qualified observations
    const zeroQualified = evaluateStratumSystemClock({
      stratumId: 'l0_zero_q',
      track: 'L0_50x',
      nCtrl: 100,
      ctrlQualifiedCount: 100,
      meanCtrlSec: 20.0,
      stdCtrlSec: 3.0,
      hardCapHSec: 40.0,
      nCand: 100,
      candQualifiedCount: 0,
      candMissCount: 0,
      meanCandHitSec: 0.2,
      stdCandHitSec: 0.05,
      hitCapHHitSec: 1.0,
    });
    const halted = aggregateWeightedTrack({
      track: 'L0_50x',
      weightingFormula: 'w_s_target_qualified_share',
      entries: [
        { result: l0StratumA, weight: 0.8 },
        { result: zeroQualified, weight: 0.2 },
      ],
    });
    expect(halted.aggregationHalted).toBe(true);
    expect(halted.combinedSpeedupLowerBoundX).toBe(0);
  });

  it('evaluates K >= 10 operator clusters with one-sided Student-t (df=11 -> t≈2.82), exact Wilcoxon p-value, Patch-2 reference (69.54x / 59.07x), and 3-column human clock', () => {
    // Verify exact Student-t critical value matches Patch-2 df=11, delta=0.05/6 -> 2.82
    const tCrit11 = studentTCriticalOneSided(11, 0.05 / 6);
    expect(tCrit11).toBeCloseTo(RC8_PATCH2_CLUSTER_REFERENCE.tCriticalM6, 2);

    // Verify exact Wilcoxon signed-rank p-value for 12 strictly positive paired diffs: 1 / 2^12 = 0.00024414...
    const wilcoxon12 = exactWilcoxonSignedRankOneSidedPValue(
      Array.from({ length: 12 }, (_, idx) => 50 + idx),
    );
    expect(wilcoxon12.pValueOneSided).toBeCloseTo(1 / 4096, 8);

    const observations: OperatorClusterObservation[] = Array.from(
      { length: 12 },
      (_, idx) => ({
        operatorId: `op_cluster_${String(idx + 1).padStart(2, '0')}`,
        crossoverOrder: idx % 2 === 0 ? 'AB' : 'BA',
        ctrlEndToEndSec: 1200 + (idx % 3) * 45,
        candHumanReadingAndActionSec: 8.5 + (idx % 4) * 0.4,
        candApproverCalendarWaitSec: 3.0 + (idx % 2) * 0.5,
        candMismatchReworkDeltaSec: idx === 0 ? 1.5 : 0.0,
        qualified: true,
      }),
    );

    const clusterEval = evaluateOperatorClusterClock({
      track: 'L0_50x',
      observations,
    });

    expect(clusterEval.df).toBe(11);
    expect(clusterEval.tCriticalOneSided).toBeCloseTo(2.82, 2);
    expect(clusterEval.report.operatorCountK).toBe(12);
    expect(clusterEval.report.dividedByQualifiedLowerBoundL).toBe(true);
    expect(clusterEval.report.wilcoxonExactOneSidedPValue).toBeLessThan(0.001);
    expect(clusterEval.report.totalUserEndToEndSec).toBeCloseTo(
      clusterEval.report.humanReadingAndActionSec +
        clusterEval.report.approverCalendarWaitSec +
        clusterEval.report.mismatchReworkDeltaSec,
      3,
    );
    expect(clusterEval.patch2ReferenceCheck.lowerBoundWithRework180SecX).toBe(
      69.54,
    );
    expect(clusterEval.patch2ReferenceCheck.lowerBoundWithStrictCap600SecX).toBe(
      59.07,
    );

    // K < 10 or duplicate operatorId MUST throw
    expect(() =>
      evaluateOperatorClusterClock({
        track: 'L0_50x',
        observations: observations.slice(0, 9),
      }),
    ).toThrow(OperatorClusterViolationError);

    expect(() =>
      evaluateOperatorClusterClock({
        track: 'L0_50x',
        observations: [
          ...observations.slice(0, 11),
          { ...observations[0]! }, // duplicate operator!
        ],
      }),
    ).toThrow(OperatorClusterViolationError);
  });

  it('computes First-Try vs First-Delivery Pass split, separate 3/4-run stability table, and P08 net-gain over fastest equivalent SQL', () => {
    const quality = buildQualityPassSplitReport(
      [
        {
          taskId: 't1',
          primaryDeliveryPassedWithinH: true,
          primaryReworkCount: 0,
          primaryElapsedSec: 0.2,
          stabilityRepeatOutcomes: [true, true, true, true],
        },
        {
          taskId: 't2',
          primaryDeliveryPassedWithinH: true,
          primaryReworkCount: 1, // passed within H with real rework -> First-Delivery Pass ONLY
          primaryElapsedSec: 6.4,
          stabilityRepeatOutcomes: [true, true, true, false],
        },
      ],
      4,
    );

    expect(quality.qualitySplit.firstTryPassCount).toBe(1);
    expect(quality.qualitySplit.firstDeliveryPassCount).toBe(2);
    expect(quality.qualitySplit.stabilityRepeatTableSeparate).toBe(true);
    expect(quality.stabilityTable.excludedFromPrimaryLatencyClock).toBe(true);
    expect(quality.stabilityTable.allRepeatsPassedTaskCount).toBe(1);

    const p08 = evaluateP08SqlNetGain({
      stratumId: 'l0_us038_invalidation',
      fastestEquivalentSqlMs: 18.0,
      candidateSystemMs: 12.0,
      serialAgentBaselineMs: 20_000,
    });
    expect(p08.report.identicalPermissionsAndIndexes).toBe(true);
    expect(p08.report.replacedBaselineOverallRecalculated).toBe(true);
    expect(p08.report.netGainMultipleVsFastestSql).toBe(1.5);
    expect(p08.speedupVsSerialAgentX).toBeCloseTo(1666.6667, 2);
  });
});

describe('W2-S7 Role E2: US-049 M4/M5 Acceptance Matrix & GET /api/v1/eval/summary', () => {
  it('generates verifiable US-049 matrix reading live docs/feature-list.json (102 mainnet / 164 total) and serves GET /api/v1/eval/summary', async () => {
    const matrix = generateUs049AcceptanceMatrix({ milestone: 'M4' });
    expect(VerificationGateSummarySchema.safeParse(matrix.gateSummary).success).toBe(
      true,
    );
    expect(matrix.registry.totalMainnetStories).toBe(102);
    expect(matrix.registry.totalTrackedStories).toBe(164);
    expect(matrix.registry.slot7StoryCoverage.map((s) => s.id)).toEqual([
      'US-040',
      'US-041',
      'US-042',
      'US-043',
      'US-046',
      'US-047',
      'US-048',
      'US-049',
      'US-069',
      'US-106',
    ]);
    expect(matrix.rc8Benchmarks.all8RowsVerified).toBe(true);
    expect(matrix.promptfoo18Audit.cacheDisabled).toBe(true);
    expect(matrix.promptfoo18Audit.modelCallsDuringScoring).toBe(0);

    // P1-1: Anonymous GET /api/v1/eval/summary MUST return 401 UNAUTHENTICATED_CLEAR_SCREEN
    resetRuntimeState();
    const unauthRes = await getEvalSummary(
      new Request('http://127.0.0.1:3000/api/v1/eval/summary?milestone=M5b'),
    );
    expect(unauthRes.status).toBe(401);

    const authHeaders = createSignedAuthHeaders('approver_a');

    // Live route handler GET /api/v1/eval/summary?milestone=M5b (authenticated)
    const res = await getEvalSummary(
      new Request('http://127.0.0.1:3000/api/v1/eval/summary?milestone=M5b', {
        headers: authHeaders,
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      data: { milestone: string; rc8Benchmarks: { all8RowsVerified: boolean } };
    };
    expect(json.ok).toBe(true);
    expect(json.data.milestone).toBe('M5b');
    expect(json.data.rc8Benchmarks.all8RowsVerified).toBe(true);

    // Invalid milestone returns 422 (authenticated)
    const badRes = await getEvalSummary(
      new Request('http://127.0.0.1:3000/api/v1/eval/summary?milestone=M99', {
        headers: authHeaders,
      }),
    );
    expect(badRes.status).toBe(422);
  });
});
