import {
  OperatorClusterReportSchema,
  P08SqlNetGainReportSchema,
  QualityPassSplitReportSchema,
  RC8_DEFAULT_ALPHA,
  RC8_MIN_OPERATOR_CLUSTERS_K,
  RC8_PATCH2_CLUSTER_REFERENCE,
  RC8_SAMPLE_SIZE_BENCHMARKS,
  RC8_SINGLE_STRATUM_M,
  allQualifiedBinomialLowerBound,
  clopperPearsonUpperBound,
  computeRc8ZeroMissSpeedupLowerBound,
  empiricalBernsteinRadius,
  zeroMissBinomialUpperBound,
  type OperatorClusterReport,
  type P08SqlNetGainReport,
  type QualityPassSplitReport,
  type RC8SampleSizeBenchmarkRow,
} from '@contracts/eval-rc8';

/**
 * Role E2 · Full RC8 Statistical Gate Engine (`P0-10`, `P01..P08`, `Q01..Q07`, Round 2 Patch-2):
 * - Separate `L0_50x` and `L1_5x_to_15x` tracks (strictly forbids mixing L1 into 50x)
 * - `H_hit << H` overflow forced to mismatch & capped at `H` (at most once per item per clock)
 * - Non-negative truncation `B_s = max(0, L_EB(T_ctrl)) / U_bin(q_ctrl)`
 * - Maurer-Pontil (2009) Empirical Bernstein + exact one-sided Clopper-Pearson binomial bounds
 * - Asymmetric `(n_ctrl, n_cand)` support
 * - `K >= 10` operator cluster inference (one-sided Student-t + exact paired Wilcoxon signed-rank test)
 *   with 3-column human clock (reading/action, approver calendar wait, mismatch rework)
 * - Frozen `w_s` (target qualified delivery share) vs `a_s` (natural arrival mix) cross-layer weighting
 * - `First-Try Pass` vs `First-Delivery Pass` split + separate 3/4-run stability table
 * - `P08` net-gain over fastest equivalent SQL with replaced-baseline recalculation
 */

export type EvalTrack = 'L0_50x' | 'L1_5x_to_15x';

export class TrackMixingViolationError extends Error {
  readonly code = 'TRACK_MIXING_FORBIDDEN' as const;

  constructor(expectedTrack: EvalTrack, offendingTrack: EvalTrack, stratumId: string) {
    super(
      `RC8 track separation violation: stratum "${stratumId}" belongs to "${offendingTrack}" and cannot be mixed into "${expectedTrack}"`,
    );
    this.name = 'TrackMixingViolationError';
  }
}

export class InvalidWeightingError extends Error {
  readonly code = 'MISSING_OR_INVALID_STRATUM_WEIGHTS' as const;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidWeightingError';
  }
}

export class OperatorClusterViolationError extends Error {
  readonly code = 'OPERATOR_CLUSTER_REQUIREMENT_VIOLATED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'OperatorClusterViolationError';
  }
}

/**
 * Asserts strict separation between L0 (50x) and L1 (5x-15x) tracks.
 */
export function assertTrackSeparation(
  expectedTrack: EvalTrack,
  strata: ReadonlyArray<{ stratumId: string; track: EvalTrack }>,
): void {
  for (const s of strata) {
    if (s.track !== expectedTrack) {
      throw new TrackMixingViolationError(expectedTrack, s.track, s.stratumId);
    }
  }
}

/**
 * Exact one-sided Clopper-Pearson lower confidence bound L_bin(q) at error delta
 * for `successes` qualified observations out of `trials`:
 * L_bin(k, n, delta) = 1 - U_bin(n - k, n, delta).
 */
export function clopperPearsonLowerBound(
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
  if (successes === 0) {
    return 0;
  }
  if (successes === trials) {
    return allQualifiedBinomialLowerBound(trials, delta);
  }
  return Math.max(0, 1 - clopperPearsonUpperBound(trials - successes, trials, delta));
}

export interface RawCandidateTimingSample {
  sampleId: string;
  elapsedSec: number;
  hitPathUsed: boolean;
  qualified: boolean;
}

export interface ClassifiedCandidateSample extends RawCandidateTimingSample {
  classification: 'hit' | 'mismatch_overflow_or_miss';
  overflowForcedToMismatch: boolean;
  cappedElapsedSec: number;
}

export interface CandidateClassificationSummary {
  hitCapHHitSec: number;
  hardCapHSec: number;
  totalSamples: number;
  hitCount: number;
  missCount: number;
  overflowForcedToMismatchCount: number;
  qualifiedCount: number;
  meanHitSec: number;
  stdHitSec: number;
  samples: ClassifiedCandidateSample[];
}

/**
 * Enforces RC8 `H_hit << H` overflow rule (`Q05` / `Q07`):
 * Any candidate observation exceeding `hitCapHHitSec` is FORCIBLY classified as a
 * mismatch/miss and capped at `hardCapHSec` (`H`), capped at most once per item.
 */
export function classifyCandidateSamples(params: {
  samples: readonly RawCandidateTimingSample[];
  hitCapHHitSec: number;
  hardCapHSec: number;
}): CandidateClassificationSummary {
  if (!(params.hitCapHHitSec > 0 && params.hitCapHHitSec < params.hardCapHSec)) {
    throw new Error(
      `H_hit (${params.hitCapHHitSec}) must satisfy 0 < H_hit < H (${params.hardCapHSec})`,
    );
  }
  if (params.samples.length === 0) {
    throw new Error('At least one candidate sample is required');
  }

  const classified: ClassifiedCandidateSample[] = [];
  const hitLatencies: number[] = [];
  let missCount = 0;
  let overflowForcedToMismatchCount = 0;
  let qualifiedCount = 0;

  for (const sample of params.samples) {
    const clamped = Math.min(params.hardCapHSec, Math.max(0, sample.elapsedSec));
    const overflowed = sample.hitPathUsed && sample.elapsedSec > params.hitCapHHitSec;
    const isHit = sample.hitPathUsed && !overflowed;

    if (isHit) {
      hitLatencies.push(clamped);
    } else {
      missCount += 1;
      if (overflowed) {
        overflowForcedToMismatchCount += 1;
      }
    }

    // Qualified within hard cap H
    if (sample.qualified && sample.elapsedSec <= params.hardCapHSec) {
      qualifiedCount += 1;
    }

    classified.push({
      ...sample,
      classification: isHit ? 'hit' : 'mismatch_overflow_or_miss',
      overflowForcedToMismatch: overflowed,
      cappedElapsedSec: isHit ? clamped : params.hardCapHSec,
    });
  }

  const meanHitSec =
    hitLatencies.length > 0
      ? hitLatencies.reduce((acc, v) => acc + v, 0) / hitLatencies.length
      : params.hitCapHHitSec;

  let stdHitSec = 0;
  if (hitLatencies.length >= 2) {
    const variance =
      hitLatencies.reduce((acc, v) => acc + (v - meanHitSec) ** 2, 0) /
      (hitLatencies.length - 1);
    stdHitSec = Math.sqrt(variance);
  }

  return {
    hitCapHHitSec: params.hitCapHHitSec,
    hardCapHSec: params.hardCapHSec,
    totalSamples: params.samples.length,
    hitCount: hitLatencies.length,
    missCount,
    overflowForcedToMismatchCount,
    qualifiedCount,
    meanHitSec,
    stdHitSec,
    samples: classified,
  };
}

export interface StratumSystemClockInput {
  stratumId: string;
  track: EvalTrack;
  nCtrl: number;
  ctrlQualifiedCount: number;
  meanCtrlSec: number;
  stdCtrlSec: number;
  hardCapHSec: number;
  nCand: number;
  candQualifiedCount: number;
  candMissCount: number;
  meanCandHitSec: number;
  stdCandHitSec: number;
  hitCapHHitSec: number;
  bonferroniM?: number;
  alpha?: number;
}

export interface StratumSystemClockResult {
  stratumId: string;
  track: EvalTrack;
  delta: number;
  nCtrl: number;
  nCand: number;
  asymmetricSamples: boolean;
  lEbCtrlNumeratorSec: number;
  uBinCtrlQualifiedRate: number;
  bCtrlLowerSec: number;
  uEbHitSec: number;
  uBinMissRate: number;
  cCandNumeratorSec: number;
  lBinCandQualifiedRate: number;
  cCandUpperSec: number;
  speedupLowerBoundX: number;
  aggregationHalted: boolean;
  haltReason: string | null;
}

/**
 * Evaluates a single stratum's RC8 system-clock conservative speedup lower bound:
 * - B_s = max(0, L_EB(T_ctrl)) / U_bin(q_ctrl)
 * - C_s = min(H_s, U_EB(Y_cand_hit) + H_s * U_bin(p_miss)) / L_bin(q_cand)
 * Supports general `candMissCount >= 0`, arbitrary qualification counts, and
 * asymmetric `(n_ctrl, n_cand)`. Halts aggregation if `L_bin(q_cand) === 0` (Q07).
 */
export function evaluateStratumSystemClock(
  input: StratumSystemClockInput,
): StratumSystemClockResult {
  if (!(input.hitCapHHitSec > 0 && input.hitCapHHitSec < input.hardCapHSec)) {
    throw new Error('H_hit must be strictly smaller than H');
  }
  const m = input.bonferroniM ?? RC8_SINGLE_STRATUM_M;
  const alpha = input.alpha ?? RC8_DEFAULT_ALPHA;
  const delta = alpha / m;

  const epsCtrl = empiricalBernsteinRadius(
    input.stdCtrlSec,
    input.hardCapHSec,
    input.nCtrl,
    delta,
  );
  const lEbCtrlNumeratorSec = Math.max(0, input.meanCtrlSec - epsCtrl);
  const uBinCtrlQualifiedRate = clopperPearsonUpperBound(
    input.ctrlQualifiedCount,
    input.nCtrl,
    delta,
  );
  const bCtrlLowerSec = lEbCtrlNumeratorSec / uBinCtrlQualifiedRate;

  const nCandHits = input.nCand - input.candMissCount;
  const uBinMissRate =
    input.candMissCount === 0
      ? zeroMissBinomialUpperBound(input.nCand, delta)
      : clopperPearsonUpperBound(input.candMissCount, input.nCand, delta);

  const lBinCandQualifiedRate = clopperPearsonLowerBound(
    input.candQualifiedCount,
    input.nCand,
    delta,
  );

  const uEbHitSec =
    nCandHits >= 2
      ? input.meanCandHitSec +
        empiricalBernsteinRadius(
          input.stdCandHitSec,
          input.hitCapHHitSec,
          nCandHits,
          delta,
        )
      : input.hitCapHHitSec;

  const cCandNumeratorSec = Math.min(
    input.hardCapHSec,
    uEbHitSec + input.hardCapHSec * uBinMissRate,
  );

  if (
    input.ctrlQualifiedCount === 0 ||
    input.candQualifiedCount === 0 ||
    lBinCandQualifiedRate === 0
  ) {
    return {
      stratumId: input.stratumId,
      track: input.track,
      delta,
      nCtrl: input.nCtrl,
      nCand: input.nCand,
      asymmetricSamples: input.nCtrl !== input.nCand,
      lEbCtrlNumeratorSec,
      uBinCtrlQualifiedRate,
      bCtrlLowerSec,
      uEbHitSec,
      uBinMissRate,
      cCandNumeratorSec,
      lBinCandQualifiedRate,
      cCandUpperSec: Number.POSITIVE_INFINITY,
      speedupLowerBoundX: 0,
      aggregationHalted: true,
      haltReason:
        'Q07 halt: zero qualified items or L_bin(q_cand) = 0 on positive-weight stratum',
    };
  }

  const cCandUpperSec = cCandNumeratorSec / lBinCandQualifiedRate;
  const speedupLowerBoundX =
    cCandUpperSec > 0 ? bCtrlLowerSec / cCandUpperSec : 0;

  return {
    stratumId: input.stratumId,
    track: input.track,
    delta,
    nCtrl: input.nCtrl,
    nCand: input.nCand,
    asymmetricSamples: input.nCtrl !== input.nCand,
    lEbCtrlNumeratorSec,
    uBinCtrlQualifiedRate,
    bCtrlLowerSec,
    uEbHitSec,
    uBinMissRate,
    cCandNumeratorSec,
    lBinCandQualifiedRate,
    cCandUpperSec,
    speedupLowerBoundX,
    aggregationHalted: false,
    haltReason: null,
  };
}

/**
 * Verifies all 8 frozen RC8 benchmark rows (including Round 2 Patch-2 constants:
 * L1 10x s_Y=1.2s / RC7=11,022 -> 10.01x; L1 5x s_Y=2.0s / RC7=1,974 -> 5.00x;
 * L0 asymmetric n_ctrl=300, n_cand=1,373 -> 50.01x).
 */
export function verifyAllRc8BenchmarkRows(): Array<{
  row: RC8SampleSizeBenchmarkRow;
  computedLowerBoundX: number;
  matchesExpectedWithinTolerance: boolean;
  meetsTarget: boolean;
}> {
  return RC8_SAMPLE_SIZE_BENCHMARKS.map((row) => {
    const computed = computeRc8ZeroMissSpeedupLowerBound({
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
    const rounded = Number(computed.speedupLowerBoundX.toFixed(2));
    return {
      row,
      computedLowerBoundX: rounded,
      matchesExpectedWithinTolerance:
        Math.abs(rounded - row.expectedRc8LowerBoundX) <= 0.05,
      meetsTarget: computed.speedupLowerBoundX >= row.targetLowerBoundX - 0.01,
    };
  });
}

// ---------- Exact Numerical Student-t Quantile & Exact Wilcoxon Signed-Rank Test ----------

function logGamma(z: number): number {
  // Lanczos approximation (g = 7, n = 9) accurate to ~15 digits
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return (
      Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z)
    );
  }
  const zm1 = z - 1;
  let x = p[0]!;
  for (let i = 1; i < p.length; i += 1) {
    x += p[i]! / (zm1 + i);
  }
  const t = zm1 + 7.5;
  return (
    0.5 * Math.log(2 * Math.PI) +
    (zm1 + 0.5) * Math.log(t) -
    t +
    Math.log(x)
  );
}

function betacf(a: number, b: number, x: number): number {
  const maxIter = 200;
  const eps = 3e-12;
  const fpmin = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpmin) d = fpmin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

function regularizedIncompleteBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) -
      logGamma(a) -
      logGamma(b) +
      a * Math.log(x) +
      b * Math.log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/**
 * Computes the upper-tail probability P(T_df >= t) for t >= 0.
 */
export function studentTUpperTailProb(t: number, df: number): number {
  if (t <= 0) return 0.5;
  const x = df / (df + t * t);
  return 0.5 * regularizedIncompleteBeta(df / 2, 0.5, x);
}

/**
 * Computes exact one-sided Student-t critical value t_{1 - delta, df}.
 * Example (Patch-2): df = 11, delta = 0.05/6 -> 2.8199... (~2.82).
 */
export function studentTCriticalOneSided(df: number, delta: number): number {
  if (!Number.isInteger(df) || df < 1) {
    throw new Error('df must be a positive integer');
  }
  if (!(delta > 0 && delta < 0.5)) {
    throw new Error('delta must be in (0, 0.5)');
  }
  let lo = 0;
  let hi = 1;
  while (studentTUpperTailProb(hi, df) > delta && hi < 1e6) {
    hi *= 2;
  }
  for (let i = 0; i < 80; i += 1) {
    const mid = (lo + hi) / 2;
    if (studentTUpperTailProb(mid, df) > delta) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return hi;
}

/**
 * Exact one-sided paired Wilcoxon signed-rank test p-value for H1: median(diffs) > 0.
 * Uses exact subset-sum dynamic programming over all 2^m sign assignments for m <= 30.
 */
export function exactWilcoxonSignedRankOneSidedPValue(
  pairedDifferences: readonly number[],
): {
  nonzeroCount: number;
  wPlus: number;
  maxRankSum: number;
  pValueOneSided: number;
} {
  const nonZero = pairedDifferences
    .filter((d) => Math.abs(d) > 1e-12)
    .map((d) => ({ value: d, abs: Math.abs(d) }))
    .sort((a, b) => a.abs - b.abs);

  const m = nonZero.length;
  if (m === 0) {
    return { nonzeroCount: 0, wPlus: 0, maxRankSum: 0, pValueOneSided: 1 };
  }

  // Assign average ranks for ties (scaled by 2 to keep exact integer DP sums)
  const doubledRanks: number[] = new Array<number>(m);
  let i = 0;
  while (i < m) {
    let j = i;
    while (j + 1 < m && Math.abs(nonZero[j + 1]!.abs - nonZero[i]!.abs) < 1e-12) {
      j += 1;
    }
    const avgRankDoubled = i + 1 + (j + 1); // 2 * ((i+1 + j+1)/2)
    for (let k = i; k <= j; k += 1) {
      doubledRanks[k] = avgRankDoubled;
    }
    i = j + 1;
  }

  let wPlusDoubled = 0;
  let maxRankSumDoubled = 0;
  for (let k = 0; k < m; k += 1) {
    const r2 = doubledRanks[k]!;
    maxRankSumDoubled += r2;
    if (nonZero[k]!.value > 0) {
      wPlusDoubled += r2;
    }
  }

  const wPlus = wPlusDoubled / 2;
  const maxRankSum = maxRankSumDoubled / 2;

  if (m <= 30) {
    const dp = new Float64Array(maxRankSumDoubled + 1);
    dp[0] = 1;
    let currentMax = 0;
    for (let k = 0; k < m; k += 1) {
      const r2 = doubledRanks[k]!;
      for (let s = currentMax; s >= 0; s -= 1) {
        dp[s + r2] = (dp[s + r2] ?? 0) + (dp[s] ?? 0);
      }
      currentMax += r2;
    }

    let tailWays = 0;
    for (let s = wPlusDoubled; s <= maxRankSumDoubled; s += 1) {
      tailWays += dp[s] ?? 0;
    }
    const totalWays = Math.pow(2, m);
    return {
      nonzeroCount: m,
      wPlus,
      maxRankSum,
      pValueOneSided: Math.min(1, tailWays / totalWays),
    };
  }

  // Large-sample normal approximation with continuity correction for m > 30
  const meanW = (m * (m + 1)) / 4;
  const sdW = Math.sqrt((m * (m + 1) * (2 * m + 1)) / 24);
  const z = (wPlus - 0.5 - meanW) / sdW;
  const erfApprox = (x: number): number => {
    const sign = x < 0 ? -1 : 1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * ax);
    const y =
      1 -
      (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t -
        0.284496736) *
        t +
        0.254829592) *
        t) *
        Math.exp(-ax * ax);
    return sign * y;
  };
  const pValueOneSided = 0.5 * (1 - erfApprox(z / Math.SQRT2));
  return {
    nonzeroCount: m,
    wPlus,
    maxRankSum,
    pValueOneSided: Math.max(0, Math.min(1, pValueOneSided)),
  };
}

export interface OperatorClusterObservation {
  operatorId: string;
  crossoverOrder: 'AB' | 'BA';
  ctrlEndToEndSec: number;
  candHumanReadingAndActionSec: number;
  candApproverCalendarWaitSec: number;
  candMismatchReworkDeltaSec: number;
  qualified: boolean;
}

export interface OperatorClusterEvaluationResult {
  report: OperatorClusterReport;
  df: number;
  tCriticalOneSided: number;
  meanPairedSpeedupRatioX: number;
  stdPairedSpeedupRatioX: number;
  lBinQualifiedRate: number;
  rawStudentTLowerBoundBeforeLDivX: number;
  wilcoxonWPlus: number;
  patch2ReferenceCheck: typeof RC8_PATCH2_CLUSTER_REFERENCE;
}

/**
 * Evaluates user-clock operator cluster inference (`P02`, `P04`, `P06`, `Q06`, Patch-2):
 * - Enforces K >= 10 DISTINCT independent operators (forbids treating multiple
 *   records from the same operator as independent samples).
 * - Computes one-sided Student-t lower bound (df = K - 1, delta = alpha / m)
 *   AND exact one-sided paired Wilcoxon signed-rank p-value.
 * - Divides by L_bin(q) (`dividedByQualifiedLowerBoundL: true`).
 * - Explicitly splits user clock into 3 mandatory columns:
 *   (1) humanReadingAndActionSec, (2) approverCalendarWaitSec, (3) mismatchReworkDeltaSec.
 */
export function evaluateOperatorClusterClock(params: {
  track: EvalTrack;
  observations: readonly OperatorClusterObservation[];
  bonferroniM?: number;
  alpha?: number;
}): OperatorClusterEvaluationResult {
  const uniqueOperators = new Set(params.observations.map((o) => o.operatorId));
  if (uniqueOperators.size !== params.observations.length) {
    throw new OperatorClusterViolationError(
      'Duplicate operatorId detected: multiple records from the same operator MUST be aggregated per operator cluster before inference',
    );
  }
  const k = params.observations.length;
  if (k < RC8_MIN_OPERATOR_CLUSTERS_K) {
    throw new OperatorClusterViolationError(
      `Operator cluster inference requires K >= ${RC8_MIN_OPERATOR_CLUSTERS_K} independent operators, received K = ${k}`,
    );
  }

  const m = params.bonferroniM ?? RC8_SINGLE_STRATUM_M;
  const alpha = params.alpha ?? RC8_DEFAULT_ALPHA;
  const delta = alpha / m;
  const df = k - 1;
  const tCritical = studentTCriticalOneSided(df, delta);

  const ratios: number[] = [];
  const diffs: number[] = [];
  let sumReading = 0;
  let sumWait = 0;
  let sumRework = 0;
  let qualifiedCount = 0;

  for (const obs of params.observations) {
    const totalCand =
      obs.candHumanReadingAndActionSec +
      obs.candApproverCalendarWaitSec +
      obs.candMismatchReworkDeltaSec;
    if (totalCand <= 0) {
      throw new Error(
        `Operator "${obs.operatorId}" candidate total time must be positive`,
      );
    }
    ratios.push(obs.ctrlEndToEndSec / totalCand);
    diffs.push(obs.ctrlEndToEndSec - totalCand);
    sumReading += obs.candHumanReadingAndActionSec;
    sumWait += obs.candApproverCalendarWaitSec;
    sumRework += obs.candMismatchReworkDeltaSec;
    if (obs.qualified) qualifiedCount += 1;
  }

  const meanRatio = ratios.reduce((a, b) => a + b, 0) / k;
  const varRatio =
    ratios.reduce((acc, r) => acc + (r - meanRatio) ** 2, 0) / df;
  const stdRatio = Math.sqrt(varRatio);
  const rawLower = Math.max(0, meanRatio - tCritical * (stdRatio / Math.sqrt(k)));

  const lBinQ = clopperPearsonLowerBound(qualifiedCount, k, delta);
  // Conservative user-clock bound multiplied by L_bin(q) (equivalently dividing cand cost by L_bin(q))
  const studentTConservativeLowerBoundX = rawLower * lBinQ;

  const wilcoxon = exactWilcoxonSignedRankOneSidedPValue(diffs);

  const meanReading = Number((sumReading / k).toFixed(4));
  const meanWait = Number((sumWait / k).toFixed(4));
  const meanRework = Number((sumRework / k).toFixed(4));
  const totalUserEndToEndSec = Number(
    (meanReading + meanWait + meanRework).toFixed(4),
  );

  const report = OperatorClusterReportSchema.parse({
    track: params.track,
    operatorCountK: k,
    crossoverDesign: 'AB_BA_independent_synthetic_opportunities',
    humanReadingAndActionSec: meanReading,
    approverCalendarWaitSec: meanWait,
    mismatchReworkDeltaSec: meanRework,
    totalUserEndToEndSec,
    studentTConservativeLowerBoundX: Number(
      studentTConservativeLowerBoundX.toFixed(4),
    ),
    wilcoxonExactOneSidedPValue: Number(wilcoxon.pValueOneSided.toFixed(6)),
    dividedByQualifiedLowerBoundL: true,
  });

  return {
    report,
    df,
    tCriticalOneSided: Number(tCritical.toFixed(4)),
    meanPairedSpeedupRatioX: Number(meanRatio.toFixed(4)),
    stdPairedSpeedupRatioX: Number(stdRatio.toFixed(4)),
    lBinQualifiedRate: Number(lBinQ.toFixed(6)),
    rawStudentTLowerBoundBeforeLDivX: Number(rawLower.toFixed(4)),
    wilcoxonWPlus: wilcoxon.wPlus,
    patch2ReferenceCheck: RC8_PATCH2_CLUSTER_REFERENCE,
  };
}

// ---------- Cross-Layer Frozen Weighting (w_s vs a_s) ----------

export interface WeightedStratumEntry {
  result: StratumSystemClockResult;
  weight: number;
}

export interface CrossLayerWeightedSummary {
  track: EvalTrack;
  weightingFormula: 'w_s_target_qualified_share' | 'a_s_natural_arrival_mix';
  weightsFrozen: true;
  weightSum: number;
  aggregationHalted: boolean;
  haltReason: string | null;
  weightedCtrlLowerSec: number;
  weightedCandUpperSec: number;
  combinedSpeedupLowerBoundX: number;
  /** Diagnostic comparison showing naive ratio sum(a_s * B_s) / sum(a_s * C_s) when using a_s */
  naiveDirectRatioDiagnosticX: number;
}

/**
 * Aggregates multiple strata within the SAME track using frozen cross-layer weights:
 * - `w_s_target_qualified_share`: B_total = sum(w_s * B_s), C_total = sum(w_s * C_s)
 * - `a_s_natural_arrival_mix`: separates numerator & denominator weighting:
 *   B_arrival = sum(a_s * L_EB(T_ctrl,s)) / sum(a_s * U_bin(q_ctrl,s))
 *   C_arrival = sum(a_s * C_num,s) / sum(a_s * L_bin(q_cand,s))
 *   preventing the naive ratio bias (+44.0% documented in RC8).
 *
 * Strictly enforces track separation (never mixes L1 into L0 50x) and halts
 * immediately if any positive-weight stratum has L_bin(q) = 0 (Q07).
 */
export function aggregateWeightedTrack(params: {
  track: EvalTrack;
  weightingFormula: 'w_s_target_qualified_share' | 'a_s_natural_arrival_mix';
  entries: readonly WeightedStratumEntry[];
}): CrossLayerWeightedSummary {
  if (params.entries.length === 0) {
    throw new InvalidWeightingError(
      'Cannot aggregate track without frozen stratum weights',
    );
  }

  assertTrackSeparation(
    params.track,
    params.entries.map((e) => ({
      stratumId: e.result.stratumId,
      track: e.result.track,
    })),
  );

  let weightSum = 0;
  for (const entry of params.entries) {
    if (!Number.isFinite(entry.weight) || entry.weight < 0) {
      throw new InvalidWeightingError(
        `Stratum "${entry.result.stratumId}" has invalid negative or NaN weight`,
      );
    }
    weightSum += entry.weight;
  }

  if (Math.abs(weightSum - 1) > 1e-6) {
    throw new InvalidWeightingError(
      `Frozen stratum weights must sum to 1.0 (got ${weightSum.toFixed(6)})`,
    );
  }

  // Q07: Stop aggregation if any positive-weight stratum is halted or has L(q) = 0
  for (const entry of params.entries) {
    if (
      entry.weight > 0 &&
      (entry.result.aggregationHalted || entry.result.lBinCandQualifiedRate === 0)
    ) {
      return {
        track: params.track,
        weightingFormula: params.weightingFormula,
        weightsFrozen: true,
        weightSum: Number(weightSum.toFixed(6)),
        aggregationHalted: true,
        haltReason:
          entry.result.haltReason ??
          `Q07 halt: positive-weight stratum "${entry.result.stratumId}" has L_bin(q_cand) = 0`,
        weightedCtrlLowerSec: 0,
        weightedCandUpperSec: Number.POSITIVE_INFINITY,
        combinedSpeedupLowerBoundX: 0,
        naiveDirectRatioDiagnosticX: 0,
      };
    }
  }

  const naiveCtrl = params.entries.reduce(
    (acc, e) => acc + e.weight * e.result.bCtrlLowerSec,
    0,
  );
  const naiveCand = params.entries.reduce(
    (acc, e) => acc + e.weight * e.result.cCandUpperSec,
    0,
  );
  const naiveDirectRatioDiagnosticX = naiveCand > 0 ? naiveCtrl / naiveCand : 0;

  if (params.weightingFormula === 'w_s_target_qualified_share') {
    return {
      track: params.track,
      weightingFormula: params.weightingFormula,
      weightsFrozen: true,
      weightSum: Number(weightSum.toFixed(6)),
      aggregationHalted: false,
      haltReason: null,
      weightedCtrlLowerSec: Number(naiveCtrl.toFixed(6)),
      weightedCandUpperSec: Number(naiveCand.toFixed(6)),
      combinedSpeedupLowerBoundX: Number(naiveDirectRatioDiagnosticX.toFixed(4)),
      naiveDirectRatioDiagnosticX: Number(naiveDirectRatioDiagnosticX.toFixed(4)),
    };
  }

  // a_s natural arrival mix: separate numerator & denominator weighting
  const ctrlNum = params.entries.reduce(
    (acc, e) => acc + e.weight * e.result.lEbCtrlNumeratorSec,
    0,
  );
  const ctrlDen = params.entries.reduce(
    (acc, e) => acc + e.weight * e.result.uBinCtrlQualifiedRate,
    0,
  );
  const candNum = params.entries.reduce(
    (acc, e) => acc + e.weight * e.result.cCandNumeratorSec,
    0,
  );
  const candDen = params.entries.reduce(
    (acc, e) => acc + e.weight * e.result.lBinCandQualifiedRate,
    0,
  );

  const weightedCtrlLowerSec = ctrlDen > 0 ? ctrlNum / ctrlDen : 0;
  const weightedCandUpperSec =
    candDen > 0 ? candNum / candDen : Number.POSITIVE_INFINITY;
  const combinedSpeedupLowerBoundX =
    weightedCandUpperSec > 0 && Number.isFinite(weightedCandUpperSec)
      ? weightedCtrlLowerSec / weightedCandUpperSec
      : 0;

  return {
    track: params.track,
    weightingFormula: params.weightingFormula,
    weightsFrozen: true,
    weightSum: Number(weightSum.toFixed(6)),
    aggregationHalted: false,
    haltReason: null,
    weightedCtrlLowerSec: Number(weightedCtrlLowerSec.toFixed(6)),
    weightedCandUpperSec: Number(weightedCandUpperSec.toFixed(6)),
    combinedSpeedupLowerBoundX: Number(combinedSpeedupLowerBoundX.toFixed(4)),
    naiveDirectRatioDiagnosticX: Number(naiveDirectRatioDiagnosticX.toFixed(4)),
  };
}

// ---------- Q01 First-Try Pass vs First-Delivery Pass + Separate 3/4-Run Stability Table ----------

export interface TaskQualityTrialRecord {
  taskId: string;
  primaryDeliveryPassedWithinH: boolean;
  primaryReworkCount: number;
  primaryElapsedSec: number;
  stabilityRepeatOutcomes: boolean[];
}

export interface QualityAndStabilityReport {
  qualitySplit: QualityPassSplitReport;
  firstTryPassRate: number;
  firstDeliveryPassRate: number;
  primaryDeliveryMeanElapsedSec: number;
  stabilityTable: {
    separateFromPrimaryDelivery: true;
    excludedFromPrimaryLatencyClock: true;
    repeatsCount: 3 | 4;
    allRepeatsPassedTaskCount: number;
    allRepeatsPassRate: number;
    perTask: Array<{
      taskId: string;
      repeatsObserved: number;
      repeatsPassed: number;
      allPassed: boolean;
    }>;
  };
}

export function buildQualityPassSplitReport(
  records: readonly TaskQualityTrialRecord[],
  stabilityRepeatsCount: 3 | 4 = 3,
): QualityAndStabilityReport {
  if (records.length === 0) {
    throw new Error('At least one task record is required for quality split');
  }

  let firstTryPassCount = 0;
  let firstDeliveryPassCount = 0;
  let primaryLatencySum = 0;
  let allRepeatsPassedTaskCount = 0;

  const perTask = records.map((rec) => {
    primaryLatencySum += rec.primaryElapsedSec;
    if (rec.primaryDeliveryPassedWithinH) {
      firstDeliveryPassCount += 1;
      if (rec.primaryReworkCount === 0) {
        firstTryPassCount += 1;
      }
    }

    const repeatsPassed = rec.stabilityRepeatOutcomes.filter(Boolean).length;
    const allPassed =
      rec.stabilityRepeatOutcomes.length >= stabilityRepeatsCount &&
      repeatsPassed === rec.stabilityRepeatOutcomes.length;
    if (allPassed) {
      allRepeatsPassedTaskCount += 1;
    }

    return {
      taskId: rec.taskId,
      repeatsObserved: rec.stabilityRepeatOutcomes.length,
      repeatsPassed,
      allPassed,
    };
  });

  const qualitySplit = QualityPassSplitReportSchema.parse({
    totalTasks: records.length,
    firstTryPassCount,
    firstDeliveryPassCount,
    stabilityRepeatTableSeparate: true,
    stabilityRepeatsCount,
  });

  return {
    qualitySplit,
    firstTryPassRate: Number((firstTryPassCount / records.length).toFixed(4)),
    firstDeliveryPassRate: Number(
      (firstDeliveryPassCount / records.length).toFixed(4),
    ),
    primaryDeliveryMeanElapsedSec: Number(
      (primaryLatencySum / records.length).toFixed(4),
    ),
    stabilityTable: {
      separateFromPrimaryDelivery: true,
      excludedFromPrimaryLatencyClock: true,
      repeatsCount: stabilityRepeatsCount,
      allRepeatsPassedTaskCount,
      allRepeatsPassRate: Number(
        (allRepeatsPassedTaskCount / records.length).toFixed(4),
      ),
      perTask,
    },
  };
}

// ---------- P08 Net-Gain over Fastest Equivalent SQL ----------

export interface EvaluateP08SqlNetGainInput {
  stratumId: string;
  fastestEquivalentSqlMs: number;
  candidateSystemMs: number;
  serialAgentBaselineMs: number;
}

export interface EvaluateP08SqlNetGainOutput {
  report: P08SqlNetGainReport;
  speedupVsSerialAgentX: number;
  replacedBaselineSpeedupVsFastestSqlX: number;
}

/**
 * Computes `P08` net speedup multiple relative to the fastest equivalent SQL
 * baseline under identical permissions and indexes, and recalculates the
 * overall comparison with the SQL baseline replacing serial Agent (`P08`).
 */
export function evaluateP08SqlNetGain(
  input: EvaluateP08SqlNetGainInput,
): EvaluateP08SqlNetGainOutput {
  if (
    !(input.fastestEquivalentSqlMs > 0) ||
    !(input.candidateSystemMs > 0) ||
    !(input.serialAgentBaselineMs > 0)
  ) {
    throw new Error('P08 latencies must be strictly positive');
  }

  const netGain = input.fastestEquivalentSqlMs / input.candidateSystemMs;
  const report = P08SqlNetGainReportSchema.parse({
    stratumId: input.stratumId,
    identicalPermissionsAndIndexes: true,
    fastestEquivalentSqlMs: input.fastestEquivalentSqlMs,
    candidateSystemMs: input.candidateSystemMs,
    netGainMultipleVsFastestSql: Number(netGain.toFixed(4)),
    replacedBaselineOverallRecalculated: true,
  });

  return {
    report,
    speedupVsSerialAgentX: Number(
      (input.serialAgentBaselineMs / input.candidateSystemMs).toFixed(4),
    ),
    replacedBaselineSpeedupVsFastestSqlX: report.netGainMultipleVsFastestSql,
  };
}
