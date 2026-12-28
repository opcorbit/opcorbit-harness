import { z } from 'zod';

/**
 * RC8 Statistical Engine & Round 2 Patch-2 Frozen Constants & Pure Evaluators.
 * Implements Maurer-Pontil (2009) Empirical Bernstein + exact one-sided binomial
 * bounds + max(0, L) non-negative truncation + H_hit << H + asymmetric (n_ctrl, n_cand)
 * + operator cluster inference (K >= 10) + w_s / a_s weighting + First-Try / First-Delivery.
 */
export const EvalTrackSchema = z.enum(['L0_50x', 'L1_5x_to_15x']);

export const RC8_DEFAULT_ALPHA = 0.05 as const;
export const RC8_SINGLE_STRATUM_M = 6 as const;
export const RC8_MIN_OPERATOR_CLUSTERS_K = 10 as const;

export const RC8SampleSizeBenchmarkRowSchema = z.object({
  id: z.string().min(2).max(64),
  track: EvalTrackSchema,
  label: z.string().min(2).max(160),
  meanCtrlSec: z.number().positive(),
  stdCtrlSec: z.number().nonnegative(),
  hardCapHSec: z.number().positive(),
  meanCandHitSec: z.number().positive(),
  stdCandHitSec: z.number().nonnegative(),
  hitCapHHitSec: z.number().positive(),
  bonferroniM: z.number().int().positive(),
  nCtrl: z.number().int().positive(),
  nCand: z.number().int().positive(),
  targetLowerBoundX: z.number().positive(),
  expectedRc8LowerBoundX: z.number().positive(),
  /** Historical RC7 rough [0,H] Hoeffding n (Patch-2 corrected for L1: 11022 / 1974). */
  historicalRc7HoeffdingN: z.number().int().positive(),
  patch2Note: z.string().optional(),
});

export type RC8SampleSizeBenchmarkRow = z.infer<
  typeof RC8SampleSizeBenchmarkRowSchema
>;

/**
 * All 8 verified RC8 sample-size table rows with Round 2 Patch-2 errata folded in:
 * - L1 10x: s_Y = 1.2 s, historical RC7 = 11,022 (point estimate 15x, not >300,000)
 * - L1 5x:  s_Y = 2.0 s, historical RC7 = 1,974  (point estimate 9x, not >300,000)
 */
export const RC8_SAMPLE_SIZE_BENCHMARKS: readonly RC8SampleSizeBenchmarkRow[] =
  [
    {
      id: 'l0_equal_std',
      track: 'L0_50x',
      label: 'L0 equal-n standard (H=40s, H_hit=1.0s, m=6)',
      meanCtrlSec: 20.0,
      stdCtrlSec: 3.0,
      hardCapHSec: 40.0,
      meanCandHitSec: 0.2,
      stdCandHitSec: 0.05,
      hitCapHHitSec: 1.0,
      bonferroniM: 6,
      nCtrl: 1142,
      nCand: 1142,
      targetLowerBoundX: 50.0,
      expectedRc8LowerBoundX: 50.01,
      historicalRc7HoeffdingN: 101543,
    },
    {
      id: 'l0_equal_m10',
      track: 'L0_50x',
      label: 'L0 equal-n multi-bound (H=40s, H_hit=1.0s, m=10)',
      meanCtrlSec: 20.0,
      stdCtrlSec: 3.0,
      hardCapHSec: 40.0,
      meanCandHitSec: 0.2,
      stdCandHitSec: 0.05,
      hitCapHHitSec: 1.0,
      bonferroniM: 10,
      nCtrl: 1262,
      nCand: 1262,
      targetLowerBoundX: 50.0,
      expectedRc8LowerBoundX: 50.02,
      historicalRc7HoeffdingN: 112378,
    },
    {
      id: 'l0_tight_hit',
      track: 'L0_50x',
      label: 'L0 tight hit (Y=0.15s, s_Y=0.04s, H=40s, m=6)',
      meanCtrlSec: 20.0,
      stdCtrlSec: 3.0,
      hardCapHSec: 40.0,
      meanCandHitSec: 0.15,
      stdCandHitSec: 0.04,
      hitCapHHitSec: 1.0,
      bonferroniM: 6,
      nCtrl: 904,
      nCand: 904,
      targetLowerBoundX: 50.0,
      expectedRc8LowerBoundX: 50.03,
      historicalRc7HoeffdingN: 65294,
    },
    {
      id: 'l0_fast_hit',
      track: 'L0_50x',
      label: 'L0 ultra-fast hit (Y=0.10s, s_Y=0.03s, H=40s, m=6)',
      meanCtrlSec: 20.0,
      stdCtrlSec: 3.0,
      hardCapHSec: 40.0,
      meanCandHitSec: 0.1,
      stdCandHitSec: 0.03,
      hitCapHHitSec: 1.0,
      bonferroniM: 6,
      nCtrl: 747,
      nCand: 747,
      targetLowerBoundX: 50.0,
      expectedRc8LowerBoundX: 50.04,
      historicalRc7HoeffdingN: 45555,
    },
    {
      id: 'l0_asymmetric_recommended',
      track: 'L0_50x',
      label: 'L0 asymmetric recommended (n_ctrl=300, n_cand=1373, H=40s, m=6)',
      meanCtrlSec: 20.0,
      stdCtrlSec: 3.0,
      hardCapHSec: 40.0,
      meanCandHitSec: 0.2,
      stdCandHitSec: 0.05,
      hitCapHHitSec: 1.0,
      bonferroniM: 6,
      nCtrl: 300,
      nCand: 1373,
      targetLowerBoundX: 50.0,
      expectedRc8LowerBoundX: 50.01,
      historicalRc7HoeffdingN: 234802,
    },
    {
      id: 'l0_wide_cap',
      track: 'L0_50x',
      label: 'L0 wide cap equal-n (H=60s, Y=0.20s, m=6)',
      meanCtrlSec: 20.0,
      stdCtrlSec: 3.0,
      hardCapHSec: 60.0,
      meanCandHitSec: 0.2,
      stdCandHitSec: 0.05,
      hitCapHHitSec: 1.0,
      bonferroniM: 6,
      nCtrl: 1659,
      nCand: 1659,
      targetLowerBoundX: 50.0,
      expectedRc8LowerBoundX: 50.01,
      historicalRc7HoeffdingN: 227024,
    },
    {
      id: 'l1_10x_track',
      track: 'L1_5x_to_15x',
      label: 'L1 system 10x track (s_Y=1.2s, H=180s, H_hit=20s, m=6)',
      meanCtrlSec: 90.0,
      stdCtrlSec: 15.0,
      hardCapHSec: 180.0,
      meanCandHitSec: 6.0,
      stdCandHitSec: 1.2,
      hitCapHHitSec: 20.0,
      bonferroniM: 6,
      nCtrl: 531,
      nCand: 531,
      targetLowerBoundX: 10.0,
      expectedRc8LowerBoundX: 10.01,
      historicalRc7HoeffdingN: 11022,
      patch2Note:
        'Round 2 Patch-2: s_Y=1.2s printed explicitly; RC7 Hoeffding n=11,022 (point estimate 15x).',
    },
    {
      id: 'l1_5x_track',
      track: 'L1_5x_to_15x',
      label: 'L1 system 5x track (s_Y=2.0s, H=180s, H_hit=20s, m=6)',
      meanCtrlSec: 90.0,
      stdCtrlSec: 15.0,
      hardCapHSec: 180.0,
      meanCandHitSec: 10.0,
      stdCandHitSec: 2.0,
      hitCapHHitSec: 20.0,
      bonferroniM: 6,
      nCtrl: 238,
      nCand: 238,
      targetLowerBoundX: 5.0,
      expectedRc8LowerBoundX: 5.0,
      historicalRc7HoeffdingN: 1974,
      patch2Note:
        'Round 2 Patch-2: s_Y=2.0s printed explicitly; RC7 Hoeffding n=1,974 (point estimate 9x).',
    },
  ] as const;

/**
 * Round 2 Patch-2 corrected cluster-level inference reference values (divided by L(q)).
 */
export const RC8_PATCH2_CLUSTER_REFERENCE = {
  operatorCountK: 12,
  df: 11,
  tCriticalM6: 2.82,
  lowerBoundWithRework180SecX: 69.54,
  lowerBoundWithStrictCap600SecX: 59.07,
} as const;

/**
 * Maurer-Pontil (2009) one-sided Empirical Bernstein error radius:
 * eps_EB(s, R, n, delta) = s * sqrt(2*ln(2/delta)/n) + 7*R*ln(2/delta)/(3*(n - 1))
 */
export function empiricalBernsteinRadius(
  sampleStdDev: number,
  rangeR: number,
  n: number,
  delta: number,
): number {
  if (n < 2) {
    throw new Error('Empirical Bernstein requires n >= 2');
  }
  if (!(delta > 0 && delta < 1)) {
    throw new Error('delta must be in (0, 1)');
  }
  const logTerm = Math.log(2 / delta);
  return (
    sampleStdDev * Math.sqrt((2 * logTerm) / n) +
    (7 * rangeR * logTerm) / (3 * (n - 1))
  );
}

/** Exact one-sided Clopper-Pearson upper bound when 0 misses observed. */
export function zeroMissBinomialUpperBound(n: number, delta: number): number {
  return 1 - Math.pow(delta, 1 / n);
}

/** Exact one-sided Clopper-Pearson lower bound when 100% qualified observed. */
export function allQualifiedBinomialLowerBound(
  n: number,
  delta: number,
): number {
  return Math.pow(delta, 1 / n);
}

function logFactorial(n: number): number {
  let acc = 0;
  for (let i = 2; i <= n; i += 1) {
    acc += Math.log(i);
  }
  return acc;
}

function binomialCdfUpperTailCheck(
  k: number,
  n: number,
  p: number,
): number {
  if (p <= 0) return 1;
  if (p >= 1) return k >= n ? 1 : 0;
  const logN = logFactorial(n);
  const logP = Math.log(p);
  const log1mP = Math.log(1 - p);
  let sum = 0;
  let logFactI = 0;
  let logFactNMinusI = logN;
  for (let i = 0; i <= k; i += 1) {
    if (i > 0) {
      logFactI += Math.log(i);
      logFactNMinusI -= Math.log(n - i + 1);
    }
    const logProb =
      logN - logFactI - logFactNMinusI + i * logP + (n - i) * log1mP;
    sum += Math.exp(logProb);
  }
  return sum;
}

/**
 * Exact one-sided Clopper-Pearson upper confidence bound U_bin(q) at error delta
 * for `successes` qualified observations out of `trials`.
 * - When successes === trials (100% qualified), U_bin = 1.0.
 * - When successes === 0, U_bin = 1 - delta^(1/n).
 */
export function clopperPearsonUpperBound(
  successes: number,
  trials: number,
  delta: number,
): number {
  if (!Number.isInteger(trials) || trials < 1) {
    throw new Error('trials must be a positive integer');
  }
  if (!Number.isInteger(successes) || successes < 0 || successes > trials) {
    throw new Error('successes must be an integer in [0, trials]');
  }
  if (!(delta > 0 && delta < 1)) {
    throw new Error('delta must be in (0, 1)');
  }
  if (successes === trials) {
    return 1.0;
  }
  if (successes === 0) {
    return zeroMissBinomialUpperBound(trials, delta);
  }

  let lo = successes / trials;
  let hi = 1.0;
  for (let iter = 0; iter < 64; iter += 1) {
    const mid = (lo + hi) / 2;
    const cdf = binomialCdfUpperTailCheck(successes, trials, mid);
    if (cdf > delta) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return hi;
}

/**
 * Computes conservative RC8 system speedup lower bound (0-miss, 100% qualified candidate case)
 * using B_s = max(0, L_EB(T_ctrl)) / U_bin(q_ctrl), H_hit << H, Empirical Bernstein,
 * and exact one-sided Clopper-Pearson binomial bounds.
 */
export function computeRc8ZeroMissSpeedupLowerBound(params: {
  meanCtrlSec: number;
  stdCtrlSec: number;
  hardCapHSec: number;
  meanCandHitSec: number;
  stdCandHitSec: number;
  hitCapHHitSec: number;
  nCtrl: number;
  nCand: number;
  ctrlQualifiedCount?: number;
  bonferroniM?: number;
  alpha?: number;
}): {
  delta: number;
  uBinCtrlQualifiedRate: number;
  bCtrlLowerSec: number;
  uEbHitSec: number;
  uBinMissRate: number;
  lBinQualifiedRate: number;
  cCandUpperSec: number;
  speedupLowerBoundX: number;
} {
  const m = params.bonferroniM ?? RC8_SINGLE_STRATUM_M;
  const alpha = params.alpha ?? RC8_DEFAULT_ALPHA;
  const delta = alpha / m;

  const epsCtrl = empiricalBernsteinRadius(
    params.stdCtrlSec,
    params.hardCapHSec,
    params.nCtrl,
    delta,
  );
  const ctrlQualifiedCount = params.ctrlQualifiedCount ?? params.nCtrl;
  const uBinCtrlQualifiedRate = clopperPearsonUpperBound(
    ctrlQualifiedCount,
    params.nCtrl,
    delta,
  );
  const bCtrlLowerSec =
    Math.max(0, params.meanCtrlSec - epsCtrl) / uBinCtrlQualifiedRate;

  const epsCandHit = empiricalBernsteinRadius(
    params.stdCandHitSec,
    params.hitCapHHitSec,
    params.nCand,
    delta,
  );
  const uEbHitSec = params.meanCandHitSec + epsCandHit;
  const uBinMissRate = zeroMissBinomialUpperBound(params.nCand, delta);
  const lBinQualifiedRate = allQualifiedBinomialLowerBound(params.nCand, delta);

  const cCandUpperSec =
    Math.min(params.hardCapHSec, uEbHitSec + params.hardCapHSec * uBinMissRate) /
    lBinQualifiedRate;

  const speedupLowerBoundX =
    cCandUpperSec > 0 ? bCtrlLowerSec / cCandUpperSec : 0;

  return {
    delta,
    uBinCtrlQualifiedRate,
    bCtrlLowerSec,
    uEbHitSec,
    uBinMissRate,
    lBinQualifiedRate,
    cCandUpperSec,
    speedupLowerBoundX,
  };
}

export const OperatorClusterReportSchema = z
  .object({
    track: EvalTrackSchema,
    operatorCountK: z.number().int().min(RC8_MIN_OPERATOR_CLUSTERS_K),
    crossoverDesign: z.literal('AB_BA_independent_synthetic_opportunities'),
    humanReadingAndActionSec: z.number().nonnegative(),
    approverCalendarWaitSec: z.number().nonnegative(),
    mismatchReworkDeltaSec: z.number().nonnegative(),
    totalUserEndToEndSec: z.number().nonnegative(),
    studentTConservativeLowerBoundX: z.number().nonnegative(),
    wilcoxonExactOneSidedPValue: z.number().min(0).max(1),
    dividedByQualifiedLowerBoundL: z.literal(true),
  })
  .superRefine((val, ctx) => {
    const sum =
      val.humanReadingAndActionSec +
      val.approverCalendarWaitSec +
      val.mismatchReworkDeltaSec;
    if (Math.abs(val.totalUserEndToEndSec - sum) > 0.05) {
      ctx.addIssue({
        code: 'custom',
        path: ['totalUserEndToEndSec'],
        message:
          'totalUserEndToEndSec must equal sum of humanReadingAndActionSec + approverCalendarWaitSec + mismatchReworkDeltaSec',
      });
    }
  });

export const QualityPassSplitReportSchema = z
  .object({
    totalTasks: z.number().int().positive(),
    firstTryPassCount: z.number().int().nonnegative(),
    firstDeliveryPassCount: z.number().int().nonnegative(),
    stabilityRepeatTableSeparate: z.literal(true),
    stabilityRepeatsCount: z.union([z.literal(3), z.literal(4)]),
  })
  .superRefine((val, ctx) => {
    if (val.firstTryPassCount > val.firstDeliveryPassCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['firstTryPassCount'],
        message: 'First-Try Pass count cannot exceed First-Delivery Pass count',
      });
    }
    if (val.firstDeliveryPassCount > val.totalTasks) {
      ctx.addIssue({
        code: 'custom',
        path: ['firstDeliveryPassCount'],
        message: 'First-Delivery Pass count cannot exceed totalTasks',
      });
    }
  });

export const P08SqlNetGainReportSchema = z.object({
  stratumId: z.string().min(2).max(64),
  identicalPermissionsAndIndexes: z.literal(true),
  fastestEquivalentSqlMs: z.number().positive(),
  candidateSystemMs: z.number().positive(),
  netGainMultipleVsFastestSql: z.number().positive(),
  replacedBaselineOverallRecalculated: z.literal(true),
});

export type OperatorClusterReport = z.infer<typeof OperatorClusterReportSchema>;
export type QualityPassSplitReport = z.infer<
  typeof QualityPassSplitReportSchema
>;
export type P08SqlNetGainReport = z.infer<typeof P08SqlNetGainReportSchema>;
