import {
  allQualifiedBinomialLowerBound,
  clopperPearsonUpperBound,
  computeRc8ZeroMissSpeedupLowerBound,
  empiricalBernsteinRadius,
  OperatorClusterReportSchema,
  P08SqlNetGainReportSchema,
  QualityPassSplitReportSchema,
  RC8_DEFAULT_ALPHA,
  RC8_MIN_OPERATOR_CLUSTERS_K,
  RC8_PATCH2_CLUSTER_REFERENCE,
  RC8_SAMPLE_SIZE_BENCHMARKS,
  RC8_SINGLE_STRATUM_M,
  zeroMissBinomialUpperBound,
  type OperatorClusterReport,
  type P08SqlNetGainReport,
  type QualityPassSplitReport,
} from '@contracts/eval-rc8';

/**
 * Deterministic RC8 Large-Sample Statistical Gate Batch Runner (`P0-10` + Round 2 Patch-2 · $0 Cloud Cost).
 * Runnable both inside Vitest (`tests/device/rc8-large-sample-stats.test.ts`) and standalone via:
 *   `npx tsx tests/device/rc8-batch-runner.ts`
 */

/** Deterministic Mulberry32 PRNG for reproducible zero-cloud-cost Monte Carlo verification. */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleStandardNormal(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

export interface SampleSummary {
  n: number;
  mean: number;
  stdDev: number;
  missCount: number;
  qualifiedCount: number;
}

export function summarizeSamples(
  samples: readonly number[],
  hardCapSec: number,
  hitCapSec?: number,
): SampleSummary {
  const n = samples.length;
  if (n < 2) {
    throw new Error('summarizeSamples requires n >= 2');
  }
  let missCount = 0;
  const hitValues: number[] = [];
  for (const raw of samples) {
    if (hitCapSec !== undefined && raw > hitCapSec) {
      // RC8 P0-10 hard rule: any candidate run exceeding H_hit is forcibly classified as a miss & capped at H
      missCount += 1;
    } else {
      hitValues.push(Math.min(hardCapSec, Math.max(0, raw)));
    }
  }
  const effective = hitCapSec !== undefined ? hitValues : samples.map((v) => Math.min(hardCapSec, Math.max(0, v)));
  if (effective.length < 2) {
    return {
      n,
      mean: hardCapSec,
      stdDev: 0,
      missCount,
      qualifiedCount: n - missCount,
    };
  }
  const mean = effective.reduce((a, b) => a + b, 0) / effective.length;
  const variance =
    effective.reduce((acc, x) => acc + (x - mean) ** 2, 0) /
    (effective.length - 1);
  return {
    n,
    mean,
    stdDev: Math.sqrt(variance),
    missCount,
    qualifiedCount: n - missCount,
  };
}

/**
 * Computes conservative RC8 speedup lower bound from raw simulated/measured control & candidate timings,
 * enforcing:
 * - `H_hit << H` miss reclassification (any candidate sample > H_hit counts as a miss capped at H)
 * - `B_s = max(0, L_EB(T_ctrl)) / U_bin(q_ctrl)`
 * - `C_s = min(H, U_EB(Y_cand) + H * U_bin(p_miss)) / L_bin(q_cand)`
 */
export function evaluateRawSamplePairRc8(params: {
  ctrlSamplesSec: readonly number[];
  candSamplesSec: readonly number[];
  ctrlQualifiedCount?: number;
  candQualifiedCount?: number;
  hardCapHSec: number;
  hitCapHHitSec: number;
  bonferroniM?: number;
  alpha?: number;
}): {
  delta: number;
  ctrlSummary: SampleSummary;
  candHitSummary: SampleSummary;
  bCtrlLowerSec: number;
  cCandUpperSec: number;
  speedupLowerBoundX: number;
} {
  const m = params.bonferroniM ?? RC8_SINGLE_STRATUM_M;
  const alpha = params.alpha ?? RC8_DEFAULT_ALPHA;
  const delta = alpha / m;

  const ctrlSummary = summarizeSamples(
    params.ctrlSamplesSec,
    params.hardCapHSec,
  );
  const candHitSummary = summarizeSamples(
    params.candSamplesSec,
    params.hardCapHSec,
    params.hitCapHHitSec,
  );

  const nCtrl = ctrlSummary.n;
  const nCand = candHitSummary.n;
  const ctrlQual = params.ctrlQualifiedCount ?? nCtrl;
  const candQual =
    params.candQualifiedCount ?? Math.max(0, nCand - candHitSummary.missCount);

  const epsCtrl = empiricalBernsteinRadius(
    ctrlSummary.stdDev,
    params.hardCapHSec,
    nCtrl,
    delta,
  );
  const uBinCtrlQ = clopperPearsonUpperBound(ctrlQual, nCtrl, delta);
  const bCtrlLowerSec = Math.max(0, ctrlSummary.mean - epsCtrl) / uBinCtrlQ;

  const uBinMiss = clopperPearsonUpperBound(
    candHitSummary.missCount,
    nCand,
    delta,
  );
  const lBinCandQ =
    candQual === nCand
      ? allQualifiedBinomialLowerBound(nCand, delta)
      : 1 - clopperPearsonUpperBound(nCand - candQual, nCand, delta);

  const nHits = nCand - candHitSummary.missCount;
  const epsCandHit =
    nHits >= 2
      ? empiricalBernsteinRadius(
          candHitSummary.stdDev,
          params.hitCapHHitSec,
          nHits,
          delta,
        )
      : params.hitCapHHitSec;

  const uEbHit = Math.min(params.hitCapHHitSec, candHitSummary.mean + epsCandHit);
  const cCandUpperSec =
    lBinCandQ > 0
      ? Math.min(params.hardCapHSec, uEbHit + params.hardCapHSec * uBinMiss) /
        lBinCandQ
      : params.hardCapHSec;

  return {
    delta,
    ctrlSummary,
    candHitSummary,
    bCtrlLowerSec,
    cCandUpperSec,
    speedupLowerBoundX: cCandUpperSec > 0 ? bCtrlLowerSec / cCandUpperSec : 0,
  };
}

/**
 * Exact one-sided paired Wilcoxon signed-rank test p-value via exact 2^K sign-flip enumeration
 * (practical & exact for K = 10..20 operators in RC8 cluster-level user-clock inference).
 */
export function exactOneSidedWilcoxonSignedRankPValue(
  pairedDiffs: readonly number[],
): { statisticWPlus: number; pValue: number; nonZeroPairs: number } {
  const nonZero = pairedDiffs.filter((d) => Math.abs(d) > 1e-12);
  const k = nonZero.length;
  if (k === 0) {
    return { statisticWPlus: 0, pValue: 1, nonZeroPairs: 0 };
  }
  if (k > 20) {
    throw new Error('Exact 2^K Wilcoxon enumeration supports K <= 20');
  }

  const indexed = nonZero
    .map((d) => ({ diff: d, abs: Math.abs(d) }))
    .sort((a, b) => a.abs - b.abs);

  const ranks = new Array<number>(k).fill(0);
  let i = 0;
  while (i < k) {
    let j = i;
    while (j + 1 < k && Math.abs(indexed[j + 1]!.abs - indexed[i]!.abs) < 1e-12) {
      j += 1;
    }
    const avgRank = (i + 1 + (j + 1)) / 2;
    for (let t = i; t <= j; t += 1) {
      ranks[t] = avgRank;
    }
    i = j + 1;
  }

  let observedWPlus = 0;
  for (let idx = 0; idx < k; idx += 1) {
    if (indexed[idx]!.diff > 0) {
      observedWPlus += ranks[idx]!;
    }
  }

  const totalCombos = 1 << k;
  let extremeCount = 0;
  for (let mask = 0; mask < totalCombos; mask += 1) {
    let w = 0;
    for (let bit = 0; bit < k; bit += 1) {
      if ((mask & (1 << bit)) !== 0) {
        w += ranks[bit]!;
      }
    }
    if (w >= observedWPlus - 1e-12) {
      extremeCount += 1;
    }
  }

  return {
    statisticWPlus: observedWPlus,
    pValue: extremeCount / totalCombos,
    nonZeroPairs: k,
  };
}

/**
 * Operator cluster-level Student-t + exact Wilcoxon signed-rank evaluator (K >= 10, Patch-2 divided by L(q)).
 */
export function evaluateOperatorClusterCrossover(params: {
  track: 'L0_50x' | 'L1_5x_to_15x';
  operatorCtrlSec: readonly number[];
  operatorCandSec: readonly number[];
  tCriticalOneSided: number;
  qualifiedLowerBoundL: number;
  humanReadingAndActionSec: number;
  approverCalendarWaitSec: number;
  mismatchReworkDeltaSec: number;
}): {
  report: OperatorClusterReport;
  meanDiffSec: number;
  stdDiffSec: number;
  pairedRatioPointEstimateX: number;
} {
  const k = params.operatorCtrlSec.length;
  if (k < RC8_MIN_OPERATOR_CLUSTERS_K || k !== params.operatorCandSec.length) {
    throw new Error(
      `Operator cluster crossover requires K >= ${RC8_MIN_OPERATOR_CLUSTERS_K} matched pairs`,
    );
  }
  const diffs = params.operatorCtrlSec.map(
    (c, idx) => c - params.operatorCandSec[idx]!,
  );
  const meanCtrl =
    params.operatorCtrlSec.reduce((a, b) => a + b, 0) / k;
  const meanCand =
    params.operatorCandSec.reduce((a, b) => a + b, 0) / k;
  const meanDiffSec = diffs.reduce((a, b) => a + b, 0) / k;
  const stdDiffSec = Math.sqrt(
    diffs.reduce((acc, d) => acc + (d - meanDiffSec) ** 2, 0) / (k - 1),
  );
  const stdCtrl = Math.sqrt(
    params.operatorCtrlSec.reduce((acc, v) => acc + (v - meanCtrl) ** 2, 0) /
      (k - 1),
  );
  const stdCand = Math.sqrt(
    params.operatorCandSec.reduce((acc, v) => acc + (v - meanCand) ** 2, 0) /
      (k - 1),
  );

  const ctrlLower = Math.max(
    0,
    meanCtrl - params.tCriticalOneSided * (stdCtrl / Math.sqrt(k)),
  );
  const candUpper =
    (meanCand + params.tCriticalOneSided * (stdCand / Math.sqrt(k))) /
    params.qualifiedLowerBoundL;
  const studentTConservativeLowerBoundX =
    candUpper > 0 ? Number((ctrlLower / candUpper).toFixed(2)) : 0;

  const wilcoxon = exactOneSidedWilcoxonSignedRankPValue(diffs);
  const totalUserEndToEndSec = Number(
    (
      params.humanReadingAndActionSec +
      params.approverCalendarWaitSec +
      params.mismatchReworkDeltaSec
    ).toFixed(4),
  );

  const report = OperatorClusterReportSchema.parse({
    track: params.track,
    operatorCountK: k,
    crossoverDesign: 'AB_BA_independent_synthetic_opportunities',
    humanReadingAndActionSec: params.humanReadingAndActionSec,
    approverCalendarWaitSec: params.approverCalendarWaitSec,
    mismatchReworkDeltaSec: params.mismatchReworkDeltaSec,
    totalUserEndToEndSec,
    studentTConservativeLowerBoundX,
    wilcoxonExactOneSidedPValue: wilcoxon.pValue,
    dividedByQualifiedLowerBoundL: true,
  });

  return {
    report,
    meanDiffSec,
    stdDiffSec,
    pairedRatioPointEstimateX: Number((meanCtrl / meanCand).toFixed(2)),
  };
}

/**
 * Multi-stratum weighting (`w_s` target qualified delivery share vs `a_s` natural arrival mix).
 * Computes separate weighted numerator / weighted denominator to avoid naive ratio-averaging bias.
 */
export function computeWeightedMultiStratumSpeedup(
  strata: ReadonlyArray<{
    id: string;
    arrivalWeightA: number;
    targetDeliveryWeightW: number;
    ctrlCostPerQualifiedSec: number;
    candCostPerQualifiedSec: number;
  }>,
): {
  weightedRatioSeparateNumDenomX: number;
  naiveArrivalWeightedRatioAvgX: number;
  relativeBiasPercent: number;
} {
  const wSum = strata.reduce((a, s) => a + s.targetDeliveryWeightW, 0);
  const aSum = strata.reduce((a, s) => a + s.arrivalWeightA, 0);
  if (Math.abs(wSum - 1) > 1e-6 || Math.abs(aSum - 1) > 1e-6) {
    throw new Error('Strata weights w_s and a_s must each sum to 1.0');
  }
  const num = strata.reduce(
    (acc, s) => acc + s.targetDeliveryWeightW * s.ctrlCostPerQualifiedSec,
    0,
  );
  const den = strata.reduce(
    (acc, s) => acc + s.targetDeliveryWeightW * s.candCostPerQualifiedSec,
    0,
  );
  const weightedRatioSeparateNumDenomX = num / den;
  const naiveArrivalWeightedRatioAvgX = strata.reduce(
    (acc, s) =>
      acc +
      s.arrivalWeightA *
        (s.ctrlCostPerQualifiedSec / s.candCostPerQualifiedSec),
    0,
  );
  const relativeBiasPercent = Number(
    (
      ((naiveArrivalWeightedRatioAvgX - weightedRatioSeparateNumDenomX) /
        weightedRatioSeparateNumDenomX) *
      100
    ).toFixed(2),
  );
  return {
    weightedRatioSeparateNumDenomX: Number(
      weightedRatioSeparateNumDenomX.toFixed(2),
    ),
    naiveArrivalWeightedRatioAvgX: Number(
      naiveArrivalWeightedRatioAvgX.toFixed(2),
    ),
    relativeBiasPercent,
  };
}

export function buildQualityPassSplitReport(input: {
  totalTasks: number;
  firstTryPassCount: number;
  firstDeliveryPassCount: number;
  stabilityRepeatsCount: 3 | 4;
}): QualityPassSplitReport {
  return QualityPassSplitReportSchema.parse({
    ...input,
    stabilityRepeatTableSeparate: true,
  });
}

export function buildP08SqlNetGainReport(input: {
  stratumId: string;
  fastestEquivalentSqlMs: number;
  candidateSystemMs: number;
}): P08SqlNetGainReport {
  return P08SqlNetGainReportSchema.parse({
    stratumId: input.stratumId,
    identicalPermissionsAndIndexes: true,
    fastestEquivalentSqlMs: input.fastestEquivalentSqlMs,
    candidateSystemMs: input.candidateSystemMs,
    netGainMultipleVsFastestSql: Number(
      (input.fastestEquivalentSqlMs / input.candidateSystemMs).toFixed(2),
    ),
    replacedBaselineOverallRecalculated: true,
  });
}

export interface MonteCarloTrackResult {
  trackId: string;
  trials: number;
  nCtrl: number;
  nCand: number;
  passRate: number;
  p05LowerBoundX: number;
  p50LowerBoundX: number;
  p95LowerBoundX: number;
}

export function runDeterministicRc8LargeSampleBatch(options?: {
  seed?: number;
  trialsPerTrack?: number;
}): {
  cloudTokensUsed: 0;
  benchmarkRows: ReadonlyArray<{
    id: string;
    nCtrl: number;
    nCand: number;
    speedupLowerBoundX: number;
    expectedRc8LowerBoundX: number;
    historicalRc7HoeffdingN: number;
    passed: boolean;
  }>;
  patch2ClusterRef: typeof RC8_PATCH2_CLUSTER_REFERENCE;
  monteCarlo: readonly MonteCarloTrackResult[];
} {
  const rng = createSeededRng(options?.seed ?? 20261227);
  const trialsPerTrack = options?.trialsPerTrack ?? 40;

  const benchmarkRows = RC8_SAMPLE_SIZE_BENCHMARKS.map((row) => {
    const res = computeRc8ZeroMissSpeedupLowerBound({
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
    return {
      id: row.id,
      nCtrl: row.nCtrl,
      nCand: row.nCand,
      speedupLowerBoundX: Number(res.speedupLowerBoundX.toFixed(2)),
      expectedRc8LowerBoundX: row.expectedRc8LowerBoundX,
      historicalRc7HoeffdingN: row.historicalRc7HoeffdingN,
      passed: res.speedupLowerBoundX >= row.targetLowerBoundX,
    };
  });

  const mcConfigs = [
    {
      trackId: 'l0_equal_n1142',
      meanCtrl: 20.5,
      stdCtrl: 2.8,
      hardCapHSec: 40.0,
      meanCand: 0.19,
      stdCand: 0.045,
      hitCapHHitSec: 1.0,
      nCtrl: 1142,
      nCand: 1142,
      targetX: 50.0,
    },
    {
      trackId: 'l0_asymmetric_300_1373',
      meanCtrl: 20.5,
      stdCtrl: 2.8,
      hardCapHSec: 40.0,
      meanCand: 0.19,
      stdCand: 0.045,
      hitCapHHitSec: 1.0,
      nCtrl: 300,
      nCand: 1373,
      targetX: 50.0,
    },
    {
      trackId: 'l1_10x_n531',
      meanCtrl: 92.0,
      stdCtrl: 14.0,
      hardCapHSec: 180.0,
      meanCand: 5.8,
      stdCand: 1.15,
      hitCapHHitSec: 20.0,
      nCtrl: 531,
      nCand: 531,
      targetX: 10.0,
    },
    {
      trackId: 'l1_5x_n238',
      meanCtrl: 92.0,
      stdCtrl: 14.0,
      hardCapHSec: 180.0,
      meanCand: 9.8,
      stdCand: 1.9,
      hitCapHHitSec: 20.0,
      nCtrl: 238,
      nCand: 238,
      targetX: 5.0,
    },
  ] as const;

  const monteCarlo: MonteCarloTrackResult[] = [];
  for (const cfg of mcConfigs) {
    const lbs: number[] = [];
    let passes = 0;
    for (let t = 0; t < trialsPerTrack; t += 1) {
      const ctrlSamples: number[] = [];
      for (let i = 0; i < cfg.nCtrl; i += 1) {
        const v = cfg.meanCtrl + cfg.stdCtrl * sampleStandardNormal(rng);
        ctrlSamples.push(Math.min(cfg.hardCapHSec, Math.max(0.1, v)));
      }
      const candSamples: number[] = [];
      for (let i = 0; i < cfg.nCand; i += 1) {
        const v = cfg.meanCand + cfg.stdCand * sampleStandardNormal(rng);
        candSamples.push(Math.min(cfg.hitCapHHitSec, Math.max(0.01, v)));
      }
      const evalRes = evaluateRawSamplePairRc8({
        ctrlSamplesSec: ctrlSamples,
        candSamplesSec: candSamples,
        hardCapHSec: cfg.hardCapHSec,
        hitCapHHitSec: cfg.hitCapHHitSec,
      });
      lbs.push(Number(evalRes.speedupLowerBoundX.toFixed(2)));
      if (evalRes.speedupLowerBoundX >= cfg.targetX) {
        passes += 1;
      }
    }
    lbs.sort((a, b) => a - b);
    monteCarlo.push({
      trackId: cfg.trackId,
      trials: trialsPerTrack,
      nCtrl: cfg.nCtrl,
      nCand: cfg.nCand,
      passRate: Number((passes / trialsPerTrack).toFixed(4)),
      p05LowerBoundX: lbs[Math.floor(0.05 * (lbs.length - 1))]!,
      p50LowerBoundX: lbs[Math.floor(0.5 * (lbs.length - 1))]!,
      p95LowerBoundX: lbs[Math.floor(0.95 * (lbs.length - 1))]!,
    });
  }

  return {
    cloudTokensUsed: 0,
    benchmarkRows,
    patch2ClusterRef: RC8_PATCH2_CLUSTER_REFERENCE,
    monteCarlo,
  };
}

/**
 * Live N1X CPU batch run capture (`linux-gpu-host` WSL2 Ubuntu-24.04 aarch64 20-core CPU, 200 trials/track, $0 cloud tokens).
 */
export const CAPTURED_N1X_CPU_RC8_BATCH_EVIDENCE = {
  hostAlias: 'linux-gpu-host',
  runtime: 'WSL2 Ubuntu-24.04 aarch64 20-core CPU',
  cloudTokensUsed: 0 as const,
  elapsedMs: 269.49,
  trialsPerTrack: 200,
  monteCarlo200Trials: {
    l0_n1142: { passRate: 1.0, p05LowerBoundX: 52.34, p50LowerBoundX: 52.83, p95LowerBoundX: 53.29 },
    l0_asym_300_1373: { passRate: 1.0, p05LowerBoundX: 52.31, p50LowerBoundX: 53.08, p95LowerBoundX: 53.83 },
    l1_10x_n531: { passRate: 1.0, p05LowerBoundX: 10.37, p50LowerBoundX: 10.53, p95LowerBoundX: 10.68 },
    l1_5x_n238: { passRate: 1.0, p05LowerBoundX: 5.11, p50LowerBoundX: 5.22, p95LowerBoundX: 5.37 },
  },
} as const;

// Direct CLI execution support (`npx tsx tests/device/rc8-batch-runner.ts`)
const isMainModule =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith('rc8-batch-runner.ts');

if (isMainModule) {
  const started = performance.now();
  const batch = runDeterministicRc8LargeSampleBatch({
    seed: 20261227,
    trialsPerTrack: 100,
  });
  const elapsedMs = Number((performance.now() - started).toFixed(2));
  process.stdout.write(
    `${JSON.stringify({ elapsedMs, ...batch }, null, 2)}\n`,
  );
}

export { zeroMissBinomialUpperBound, RC8_DEFAULT_ALPHA };
