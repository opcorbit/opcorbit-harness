import { describe, expect, it } from 'vitest';
import {
  clopperPearsonUpperBound,
  computeRc8ZeroMissSpeedupLowerBound,
  empiricalBernsteinRadius,
  OperatorClusterReportSchema,
  QualityPassSplitReportSchema,
  RC8_PATCH2_CLUSTER_REFERENCE,
  RC8_SAMPLE_SIZE_BENCHMARKS,
} from '@contracts/eval-rc8';
import {
  buildP08SqlNetGainReport,
  buildQualityPassSplitReport,
  CAPTURED_N1X_CPU_RC8_BATCH_EVIDENCE,
  computeWeightedMultiStratumSpeedup,
  evaluateOperatorClusterCrossover,
  evaluateRawSamplePairRc8,
  exactOneSidedWilcoxonSignedRankPValue,
  runDeterministicRc8LargeSampleBatch,
} from './rc8-batch-runner';

describe('P0-10 + Round 2 Patch-2 — RC8 Large-Sample Statistical Gate Suite ($0 Cloud Quota)', () => {
  it('reproduces all 8 RC8 sample-size rows (1,142 / 1,262 / 904 / 747 / 300+1,373 / 1,659 / 531 / 238) and Patch-2 errata (11,022 / 1,974, 69.54x / 59.07x)', () => {
    expect(RC8_SAMPLE_SIZE_BENCHMARKS).toHaveLength(8);

    const expectedTable: Record<
      string,
      { nCtrl: number; nCand: number; lbX: number; rc7N: number; sY: number }
    > = {
      l0_equal_std: { nCtrl: 1142, nCand: 1142, lbX: 50.01, rc7N: 101543, sY: 0.05 },
      l0_equal_m10: { nCtrl: 1262, nCand: 1262, lbX: 50.02, rc7N: 112378, sY: 0.05 },
      l0_tight_hit: { nCtrl: 904, nCand: 904, lbX: 50.03, rc7N: 65294, sY: 0.04 },
      l0_fast_hit: { nCtrl: 747, nCand: 747, lbX: 50.04, rc7N: 45555, sY: 0.03 },
      l0_asymmetric_recommended: { nCtrl: 300, nCand: 1373, lbX: 50.01, rc7N: 234802, sY: 0.05 },
      l0_wide_cap: { nCtrl: 1659, nCand: 1659, lbX: 50.01, rc7N: 227024, sY: 0.05 },
      l1_10x_track: { nCtrl: 531, nCand: 531, lbX: 10.01, rc7N: 11022, sY: 1.2 },
      l1_5x_track: { nCtrl: 238, nCand: 238, lbX: 5.0, rc7N: 1974, sY: 2.0 },
    };

    for (const row of RC8_SAMPLE_SIZE_BENCHMARKS) {
      const pin = expectedTable[row.id];
      expect(pin).toBeDefined();
      expect(row.nCtrl).toBe(pin!.nCtrl);
      expect(row.nCand).toBe(pin!.nCand);
      expect(row.stdCandHitSec).toBe(pin!.sY);
      expect(row.historicalRc7HoeffdingN).toBe(pin!.rc7N);

      const calc = computeRc8ZeroMissSpeedupLowerBound({
        meanCtrlSec: row.meanCtrlSec,
        stdCtrlSec: row.stdCtrlSec,
        hardCapHSec: row.hardCapHSec,
        meanCandHitSec: row.meanCandHitSec,
        stdCandHitSec: row.stdCandHitSec,
        hitCapHHitSec: row.hitCapHHitSec,
        nCtrl: row.nCtrl,
        nCand: row.nCand,
        bonferroniM: row.bonferroniM,
      });
      expect(calc.speedupLowerBoundX).toBeGreaterThanOrEqual(
        row.targetLowerBoundX,
      );
      expect(Number(calc.speedupLowerBoundX.toFixed(2))).toBe(pin!.lbX);
    }

    // Round 2 Patch-2 cluster reference (K=12, df=11, divided by L(q))
    expect(RC8_PATCH2_CLUSTER_REFERENCE.operatorCountK).toBe(12);
    expect(RC8_PATCH2_CLUSTER_REFERENCE.df).toBe(11);
    expect(RC8_PATCH2_CLUSTER_REFERENCE.lowerBoundWithRework180SecX).toBe(69.54);
    expect(RC8_PATCH2_CLUSTER_REFERENCE.lowerBoundWithStrictCap600SecX).toBe(59.07);
  });

  it('enforces Maurer-Pontil Empirical Bernstein, exact Clopper-Pearson U_bin(q_ctrl), max(0, L) truncation, and H_hit << H miss reclassification', () => {
    // 1. Maurer-Pontil formula check
    const delta = 0.05 / 6;
    const expectedEps =
      3.0 * Math.sqrt((2 * Math.log(2 / delta)) / 1142) +
      (7 * 40.0 * Math.log(2 / delta)) / (3 * 1141);
    expect(empiricalBernsteinRadius(3.0, 40.0, 1142, delta)).toBeCloseTo(
      expectedEps,
      12,
    );

    // 2. B_s = max(0, L_EB(T_ctrl)) / U_bin(q_ctrl) with partial control qualification
    const fullCtrl = computeRc8ZeroMissSpeedupLowerBound({
      meanCtrlSec: 20,
      stdCtrlSec: 3,
      hardCapHSec: 40,
      meanCandHitSec: 0.2,
      stdCandHitSec: 0.05,
      hitCapHHitSec: 1.0,
      nCtrl: 1142,
      nCand: 1142,
      ctrlQualifiedCount: 1142,
    });
    const partialCtrl = computeRc8ZeroMissSpeedupLowerBound({
      meanCtrlSec: 20,
      stdCtrlSec: 3,
      hardCapHSec: 40,
      meanCandHitSec: 0.2,
      stdCandHitSec: 0.05,
      hitCapHHitSec: 1.0,
      nCtrl: 1142,
      nCand: 1142,
      ctrlQualifiedCount: 950,
    });
    const uBin = clopperPearsonUpperBound(950, 1142, delta);
    expect(partialCtrl.uBinCtrlQualifiedRate).toBeCloseTo(uBin, 10);
    expect(partialCtrl.bCtrlLowerSec).toBeGreaterThan(fullCtrl.bCtrlLowerSec);

    // 3. Small-n non-negative truncation: max(0, L_EB) prevents negative lower bounds
    const smallN = computeRc8ZeroMissSpeedupLowerBound({
      meanCtrlSec: 20,
      stdCtrlSec: 3,
      hardCapHSec: 40,
      meanCandHitSec: 0.2,
      stdCandHitSec: 0.05,
      hitCapHHitSec: 1.0,
      nCtrl: 8,
      nCand: 8,
    });
    expect(smallN.bCtrlLowerSec).toBe(0);
    expect(smallN.speedupLowerBoundX).toBe(0);

    // 4. H_hit << H miss reclassification: candidate runs exceeding H_hit (1.0s) are forced to misses capped at H (40s)
    const ctrlSamples = Array.from({ length: 300 }, () => 20.0);
    const cleanCand = Array.from({ length: 1373 }, () => 0.19);
    const pollutedCand = [...cleanCand.slice(0, 1368), 1.4, 2.2, 3.0, 1.8, 2.5];
    const cleanEval = evaluateRawSamplePairRc8({
      ctrlSamplesSec: ctrlSamples,
      candSamplesSec: cleanCand,
      hardCapHSec: 40.0,
      hitCapHHitSec: 1.0,
    });
    const pollutedEval = evaluateRawSamplePairRc8({
      ctrlSamplesSec: ctrlSamples,
      candSamplesSec: pollutedCand,
      hardCapHSec: 40.0,
      hitCapHHitSec: 1.0,
    });
    expect(cleanEval.candHitSummary.missCount).toBe(0);
    expect(pollutedEval.candHitSummary.missCount).toBe(5);
    expect(pollutedEval.cCandUpperSec).toBeGreaterThan(cleanEval.cCandUpperSec);
    expect(pollutedEval.speedupLowerBoundX).toBeLessThan(
      cleanEval.speedupLowerBoundX,
    );
  });

  it('executes deterministic large-sample Monte Carlo workloads (L0 n=1,142, asymmetric 300/1,373, L1 n=531 & n=238) and validates N1X CPU batch capture ($0 cloud cost)', () => {
    const batch = runDeterministicRc8LargeSampleBatch({
      seed: 20261227,
      trialsPerTrack: 30,
    });
    expect(batch.cloudTokensUsed).toBe(0);
    expect(batch.benchmarkRows).toHaveLength(8);
    expect(batch.benchmarkRows.every((r) => r.passed)).toBe(true);

    expect(batch.monteCarlo).toHaveLength(4);
    for (const track of batch.monteCarlo) {
      expect(track.passRate).toBe(1.0);
      expect(track.p05LowerBoundX).toBeLessThanOrEqual(track.p50LowerBoundX);
      expect(track.p50LowerBoundX).toBeLessThanOrEqual(track.p95LowerBoundX);
    }

    // Validate live N1X 20-core CPU 200-trial capture (0 cloud tokens)
    expect(CAPTURED_N1X_CPU_RC8_BATCH_EVIDENCE.cloudTokensUsed).toBe(0);
    expect(CAPTURED_N1X_CPU_RC8_BATCH_EVIDENCE.trialsPerTrack).toBe(200);
    expect(CAPTURED_N1X_CPU_RC8_BATCH_EVIDENCE.monteCarlo200Trials.l0_n1142.passRate).toBe(1.0);
    expect(CAPTURED_N1X_CPU_RC8_BATCH_EVIDENCE.monteCarlo200Trials.l0_asym_300_1373.passRate).toBe(1.0);
    expect(CAPTURED_N1X_CPU_RC8_BATCH_EVIDENCE.monteCarlo200Trials.l1_10x_n531.passRate).toBe(1.0);
    expect(CAPTURED_N1X_CPU_RC8_BATCH_EVIDENCE.monteCarlo200Trials.l1_5x_n238.passRate).toBe(1.0);
  });

  it('validates K >= 10 operator cluster Student-t & exact Wilcoxon signed-rank inference, w_s/a_s weighting, First-Try vs First-Delivery split, and P08 SQL net gain', () => {
    // 1. K = 12 operators AB/BA crossover (matches Patch-2 K=12 df=11)
    const ctrlSec = [610, 590, 625, 605, 580, 615, 600, 630, 595, 605, 620, 608];
    const candSec = [6.2, 6.0, 6.5, 6.1, 5.9, 6.3, 6.0, 6.4, 6.1, 6.2, 6.3, 6.1];

    const exactWilcoxon = exactOneSidedWilcoxonSignedRankPValue(
      ctrlSec.map((c, i) => c - candSec[i]!),
    );
    // All 12 pairs strictly positive -> exact one-sided p = 1 / 2^12 = 1 / 4096
    expect(exactWilcoxon.nonZeroPairs).toBe(12);
    expect(exactWilcoxon.pValue).toBeCloseTo(1 / 4096, 10);

    const cluster = evaluateOperatorClusterCrossover({
      track: 'L0_50x',
      operatorCtrlSec: ctrlSec,
      operatorCandSec: candSec,
      tCriticalOneSided: RC8_PATCH2_CLUSTER_REFERENCE.tCriticalM6,
      qualifiedLowerBoundL: 0.99,
      humanReadingAndActionSec: 4.1,
      approverCalendarWaitSec: 1.5,
      mismatchReworkDeltaSec: 0.55,
    });
    expect(cluster.report.operatorCountK).toBe(12);
    expect(cluster.report.dividedByQualifiedLowerBoundL).toBe(true);
    expect(cluster.report.studentTConservativeLowerBoundX).toBeGreaterThan(69.54);
    expect(cluster.report.wilcoxonExactOneSidedPValue).toBeCloseTo(1 / 4096, 10);

    // Reject K < 10 operator clusters
    expect(
      OperatorClusterReportSchema.safeParse({
        ...cluster.report,
        operatorCountK: 9,
      }).success,
    ).toBe(false);

    // 2. w_s vs a_s multi-stratum weighting avoids naive ratio-averaging inflation
    const weighted = computeWeightedMultiStratumSpeedup([
      {
        id: 'L0_fast_sql',
        arrivalWeightA: 0.7,
        targetDeliveryWeightW: 0.5,
        ctrlCostPerQualifiedSec: 20,
        candCostPerQualifiedSec: 0.2, // 100x
      },
      {
        id: 'L1_full_loop',
        arrivalWeightA: 0.3,
        targetDeliveryWeightW: 0.5,
        ctrlCostPerQualifiedSec: 90,
        candCostPerQualifiedSec: 6.0, // 15x
      },
    ]);
    // Separate num/den: (0.5*20 + 0.5*90) / (0.5*0.2 + 0.5*6.0) = 55 / 3.1 = 17.74x
    // Naive arrival-weighted ratio average: 0.7*100 + 0.3*15 = 74.5x (massive upward distortion!)
    expect(weighted.weightedRatioSeparateNumDenomX).toBe(17.74);
    expect(weighted.naiveArrivalWeightedRatioAvgX).toBe(74.5);
    expect(weighted.relativeBiasPercent).toBeGreaterThan(44.0);

    // 3. First-Try Pass vs First-Delivery Pass split (Q01)
    const quality = buildQualityPassSplitReport({
      totalTasks: 100,
      firstTryPassCount: 94,
      firstDeliveryPassCount: 99,
      stabilityRepeatsCount: 3,
    });
    expect(quality.stabilityRepeatTableSeparate).toBe(true);
    expect(
      QualityPassSplitReportSchema.safeParse({
        ...quality,
        firstTryPassCount: 100,
        firstDeliveryPassCount: 98,
      }).success,
    ).toBe(false);

    // 4. P08 fastest equivalent SQL baseline net gain under identical permissions & indexes
    const p08 = buildP08SqlNetGainReport({
      stratumId: 'L0_opportunity_invalidation',
      fastestEquivalentSqlMs: 42.0,
      candidateSystemMs: 12.6,
    });
    expect(p08.identicalPermissionsAndIndexes).toBe(true);
    expect(p08.replacedBaselineOverallRecalculated).toBe(true);
    expect(p08.netGainMultipleVsFastestSql).toBe(3.33);
  });
});
