import {
  DEFAULT_SERIAL_BUCKET_KEY,
  SerialBucketMutex,
  type SerialAcquireMode,
  type SerialBucketLease,
  type SerialBucketLockState,
} from './serial-bucket-mutex.ts';
import {
  createGuardAuditEvent,
  emitGuardAudit,
  type GuardAuditSink,
  type QuotaBucketId,
  type QuotaBucketReading,
  type QuotaCollectOptions,
  type QuotaCollectionResult,
  type QuotaCollector,
  type QuotaCollectorStatus,
  type QuotaProviderFamily,
  type QuotaSourceCli,
  type TrafficLightState,
} from './types.ts';

export const DEFAULT_HARD_CAP_PERCENT = 90 as const;
export const DEFAULT_YELLOW_WARN_PERCENT = 75 as const;
export const DEFAULT_VELOCITY_RED_PP = 15 as const;
export const DEFAULT_VELOCITY_YELLOW_PP = 10 as const;
export const DEFAULT_HISTORY_RETENTION_MS = 60 * 60 * 1000;

export interface QuotaOverflowSuggestion {
  readonly fromFamily: QuotaProviderFamily;
  readonly suggestedFamily: QuotaProviderFamily;
  readonly candidateBuckets: readonly QuotaBucketId[];
  readonly humanReason: string;
  /** Silent downgrade is strictly prohibited by R1-04. */
  readonly silentDowngradePermitted: false;
  readonly requiresExplicitConfirmation: true;
}

export interface QuotaBucketStatusSnapshot {
  readonly bucketId: QuotaBucketId;
  readonly providerFamily: QuotaProviderFamily;
  readonly sourceCli: QuotaSourceCli;
  readonly window: QuotaBucketReading['window'];
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly expectedPercent: number | null;
  /**
   * Percentage-point excess above expected linear window pace or recent sample slope.
   * Values >= +15pp trigger the velocity red line.
   */
  readonly velocityExcessPp: number;
  readonly paceExcessPp: number | null;
  readonly sampleBurstExcessPp: number | null;
  readonly light: TrafficLightState;
  readonly hardCapBreached: boolean;
  readonly velocityBreached: boolean;
  readonly resetAt: string | null;
  readonly collectedAt: string;
}

export interface QuotaAlertSummary {
  readonly severity: 'warn' | 'critical';
  readonly code:
    | 'HARD_CAP_90_BREACHED'
    | 'VELOCITY_15PP_BREACHED'
    | 'WATER_LEVEL_ELEVATED'
    | 'VELOCITY_ELEVATED'
    | 'COLLECTOR_DEGRADED'
    | 'SERIAL_3P_LOCKED';
  readonly bucketId?: QuotaBucketId;
  readonly providerFamily?: QuotaProviderFamily;
  readonly message: string;
  readonly overflowSuggestion?: QuotaOverflowSuggestion;
}

export interface CollectorHealthSnapshot {
  readonly sourceCli: QuotaSourceCli;
  readonly status: QuotaCollectorStatus;
  readonly degradedReason: string | null;
  readonly collectedAt: string;
  readonly latencyMs: number;
}

/**
 * Snapshot consumed directly by the cockpit left-sidebar bottom traffic-light bar.
 */
export interface QuotaTrafficLightSnapshot {
  readonly overallLight: TrafficLightState;
  readonly generatedAt: string;
  readonly hardCapPercent: number;
  readonly velocityRedPp: number;
  readonly buckets: readonly QuotaBucketStatusSnapshot[];
  readonly collectors: readonly CollectorHealthSnapshot[];
  readonly serialLocks: Readonly<Record<string, SerialBucketLockState>>;
  readonly alerts: readonly QuotaAlertSummary[];
  readonly summaryText: string;
}

export interface DispatchGuardRequest {
  readonly requestId: string;
  readonly providerFamily: QuotaProviderFamily;
  readonly targetBucketIds?: readonly QuotaBucketId[];
  /**
   * How to behave when the `3p` serial bucket mutex is currently held.
   * Defaults to `'reject'`.
   */
  readonly serialMode?: SerialAcquireMode;
  readonly serialWaitTimeoutMs?: number;
  readonly signal?: AbortSignal;
  /**
   * Optional explicit timestamp override (useful for deterministic testing).
   */
  readonly nowMs?: number;
}

export type DispatchGuardDecisionKind =
  | 'allow'
  | 'block_hard_cap'
  | 'block_velocity_valve'
  | 'block_no_bucket_telemetry';

export interface DispatchGuardDecision {
  readonly allowed: boolean;
  readonly decision: DispatchGuardDecisionKind;
  readonly providerFamily: QuotaProviderFamily;
  readonly evaluatedBuckets: readonly QuotaBucketStatusSnapshot[];
  readonly breachedBuckets: readonly QuotaBucketStatusSnapshot[];
  readonly humanReason: string;
  readonly silentDowngradePermitted: false;
  readonly overflowSuggestion: QuotaOverflowSuggestion | null;
  readonly trafficLight: QuotaTrafficLightSnapshot;
}

export interface DispatchAcquireResult {
  readonly decision: DispatchGuardDecision;
  readonly serialLease: SerialBucketLease | null;
}

export interface QuotaVelocityGuardOptions {
  readonly collectors?: readonly QuotaCollector[];
  readonly serialMutex?: SerialBucketMutex;
  readonly hardCapPercent?: number;
  readonly yellowWarnPercent?: number;
  readonly velocityRedPp?: number;
  readonly velocityYellowPp?: number;
  readonly historyRetentionMs?: number;
  /**
   * When true, blocks dispatch if no telemetry exists for the requested family.
   * Defaults to false (allows dispatch while surfacing collector degraded alert).
   */
  readonly failClosedOnMissingTelemetry?: boolean;
  readonly auditSink?: GuardAuditSink;
}

interface SamplePoint {
  readonly timestampMs: number;
  readonly usedPercent: number;
}

interface BucketState {
  readonly timestampMs: number;
  readonly reading: QuotaBucketReading;
  readonly history: SamplePoint[];
}

interface CollectorState {
  readonly timestampMs: number;
  readonly health: CollectorHealthSnapshot;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const OVERFLOW_PREFERENCE: Readonly<
  Record<QuotaProviderFamily, readonly QuotaProviderFamily[]>
> = {
  gemini: ['codex', 'grok'],
  codex: ['gemini', 'grok'],
  '3p': ['gemini', 'codex'],
  grok: ['gemini', 'codex'],
};

const FAMILY_DISPLAY_NAME: Readonly<Record<QuotaProviderFamily, string>> = {
  gemini: 'Gemini',
  '3p': 'Anthropic/3p',
  codex: 'Codex',
  grok: 'Grok',
};

/**
 * R1-04 Native Quota & Velocity Valve Gatekeeper (`QuotaVelocityGuard`).
 *
 * Enforces:
 * 1. 90% hard water-level cap across all target buckets (`usedPercent >= 90` blocks dispatch).
 * 2. +15pp velocity red-line check comparing actual usage/delta against expected window slope,
 *    blocking with explicit human-readable cross-family overflow suggestion (never silent downgrade).
 * 3. Strict concurrency=1 `SerialBucketMutex` integration for `3p` buckets.
 * 4. Real-time `QuotaTrafficLightSnapshot` generation for cockpit UI consumption.
 */
export class QuotaVelocityGuard {
  private readonly collectors: readonly QuotaCollector[];
  readonly serialMutex: SerialBucketMutex;
  private readonly hardCapPercent: number;
  private readonly yellowWarnPercent: number;
  private readonly velocityRedPp: number;
  private readonly velocityYellowPp: number;
  private readonly historyRetentionMs: number;
  private readonly failClosedOnMissingTelemetry: boolean;
  private readonly auditSink?: GuardAuditSink;

  private readonly buckets = new Map<QuotaBucketId, BucketState>();
  private readonly collectorHealth = new Map<QuotaSourceCli, CollectorState>();

  constructor(options: QuotaVelocityGuardOptions = {}) {
    this.collectors = options.collectors ?? [];
    this.serialMutex =
      options.serialMutex ??
      new SerialBucketMutex({ auditSink: options.auditSink });
    this.hardCapPercent = options.hardCapPercent ?? DEFAULT_HARD_CAP_PERCENT;
    this.yellowWarnPercent =
      options.yellowWarnPercent ?? DEFAULT_YELLOW_WARN_PERCENT;
    this.velocityRedPp = options.velocityRedPp ?? DEFAULT_VELOCITY_RED_PP;
    this.velocityYellowPp =
      options.velocityYellowPp ?? DEFAULT_VELOCITY_YELLOW_PP;
    this.historyRetentionMs =
      options.historyRetentionMs ?? DEFAULT_HISTORY_RETENTION_MS;
    this.failClosedOnMissingTelemetry =
      options.failClosedOnMissingTelemetry ?? false;
    this.auditSink = options.auditSink;
  }

  /**
   * Collects fresh readings from all configured native CLI collectors in parallel.
   * Individual collector failures degrade cleanly without crashing the guard.
   */
  async refresh(
    options: QuotaCollectOptions = {},
  ): Promise<QuotaTrafficLightSnapshot> {
    const results = await Promise.all(
      this.collectors.map(async (collector): Promise<QuotaCollectionResult> => {
        const startedAt = Date.now();
        try {
          return await collector.collect(options);
        } catch (err) {
          return {
            sourceCli: collector.sourceCli,
            status: 'degraded',
            buckets: [],
            collectedAt: new Date(startedAt).toISOString(),
            latencyMs: Math.max(0, Date.now() - startedAt),
            degradedReason: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    for (const result of results) {
      this.ingestCollectionResult(result);
    }

    return this.getTrafficLightSnapshot();
  }

  /**
   * Ingests a collector result (or synthetic test snapshot) and appends rolling samples
   * for velocity delta calculation.
   */
  ingestCollectionResult(result: QuotaCollectionResult): void {
    // Bucket readings have their own observation times, independent of collector health.
    this.recordReadings(result.buckets);

    const { sourceCli, status, degradedReason, collectedAt, latencyMs } = result;
    const timestampMs = Date.parse(collectedAt);
    const previous = this.collectorHealth.get(sourceCli);
    if (Number.isNaN(timestampMs) || (previous && timestampMs <= previous.timestampMs)) {
      return;
    }
    this.collectorHealth.set(sourceCli, {
      timestampMs,
      health: { sourceCli, status, degradedReason, collectedAt, latencyMs },
    });

    if (status !== 'ok' && degradedReason) {
      emitGuardAudit(
        this.auditSink,
        createGuardAuditEvent({
          category: 'quota_guard',
          action: 'collector_degraded',
          severity: 'warn',
          reason: `${sourceCli} quota collector ${status}: ${degradedReason}`,
          details: { sourceCli, status, latencyMs, degradedReason },
        }),
      );
    }
  }

  /**
   * Directly records bucket readings (useful for pushing readings from external pollers or tests).
   */
  recordReadings(readings: readonly QuotaBucketReading[]): void {
    for (const input of readings) {
      const { bucketId, collectedAt } = input;
      const timestampMs = Date.parse(collectedAt);
      const previous = this.buckets.get(bucketId);
      // Only newer observations can replace the reading or change the burst baseline.
      if (Number.isNaN(timestampMs) || (previous && timestampMs <= previous.timestampMs)) {
        continue;
      }

      const reading: QuotaBucketReading = {
        bucketId,
        collectedAt,
        providerFamily: input.providerFamily,
        sourceCli: input.sourceCli,
        window: input.window,
        usedPercent: input.usedPercent,
        remainingPercent: input.remainingPercent,
        resetAt: input.resetAt,
        windowDurationMs: input.windowDurationMs,
        label: input.label,
      };
      const { usedPercent, resetAt } = reading;
      const history = previous?.history ?? [];
      const last = previous?.reading;
      if (
        last &&
        ((last.resetAt && resetAt && last.resetAt !== resetAt) ||
          usedPercent + 10 < last.usedPercent)
      ) {
        history.length = 0;
      }

      history.push({ timestampMs, usedPercent });
      const cutoff = timestampMs - this.historyRetentionMs;
      while (history.length > 2 && (history[0]?.timestampMs ?? timestampMs) < cutoff) {
        history.shift();
      }
      this.buckets.set(bucketId, { timestampMs, reading, history });
    }
  }

  private evaluateBucket(
    { reading, history }: BucketState,
    nowMs: number,
  ): QuotaBucketStatusSnapshot {
    // 1. Pace excess relative to linear window progress (if resetAt is known)
    let expectedPercent: number | null = null;
    let paceExcessPp: number | null = null;
    if (reading.resetAt && reading.windowDurationMs > 0) {
      const resetMs = Date.parse(reading.resetAt);
      if (!Number.isNaN(resetMs)) {
        const windowStartMs = resetMs - reading.windowDurationMs;
        const elapsedMs = Math.max(
          0,
          Math.min(reading.windowDurationMs, nowMs - windowStartMs),
        );
        expectedPercent = round2((elapsedMs / reading.windowDurationMs) * 100);
        paceExcessPp = round2(reading.usedPercent - expectedPercent);
      }
    }

    // 2. Sample burst excess relative to expected slope across observed history samples
    let sampleBurstExcessPp: number | null = null;
    if (history.length >= 2 && reading.windowDurationMs > 0) {
      const latest = history[history.length - 1]!;
      let maxBurst = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < history.length - 1; i++) {
        const earlier = history[i]!;
        const dtMs = Math.max(0, latest.timestampMs - earlier.timestampMs);
        const actualDeltaPp = latest.usedPercent - earlier.usedPercent;
        const expectedDeltaPp = (dtMs / reading.windowDurationMs) * 100;
        const excess = round2(actualDeltaPp - expectedDeltaPp);
        if (excess > maxBurst) {
          maxBurst = excess;
        }
      }
      if (Number.isFinite(maxBurst)) {
        sampleBurstExcessPp = maxBurst;
      }
    }

    const velocityCandidates = [paceExcessPp, sampleBurstExcessPp].filter(
      (v): v is number => v !== null,
    );
    const velocityExcessPp =
      velocityCandidates.length > 0 ? Math.max(...velocityCandidates) : 0;

    const hardCapBreached = reading.usedPercent >= this.hardCapPercent;
    const velocityBreached = velocityExcessPp >= this.velocityRedPp;

    let light: TrafficLightState = 'green';
    if (hardCapBreached || velocityBreached) {
      light = 'red';
    } else if (
      reading.usedPercent >= this.yellowWarnPercent ||
      velocityExcessPp >= this.velocityYellowPp
    ) {
      light = 'yellow';
    }

    return {
      bucketId: reading.bucketId,
      providerFamily: reading.providerFamily,
      sourceCli: reading.sourceCli,
      window: reading.window,
      usedPercent: reading.usedPercent,
      remainingPercent: reading.remainingPercent,
      expectedPercent,
      velocityExcessPp,
      paceExcessPp,
      sampleBurstExcessPp,
      light,
      hardCapBreached,
      velocityBreached,
      resetAt: reading.resetAt,
      collectedAt: reading.collectedAt,
    };
  }

  private buildOverflowSuggestion(
    fromFamily: QuotaProviderFamily,
    allBucketSnapshots: readonly QuotaBucketStatusSnapshot[],
    triggerSummary: string,
  ): QuotaOverflowSuggestion | null {
    const candidates = OVERFLOW_PREFERENCE[fromFamily] ?? [];
    for (const candidateFamily of candidates) {
      const famBuckets = allBucketSnapshots.filter(
        (b) => b.providerFamily === candidateFamily,
      );
      const anyRed = famBuckets.some((b) => b.light === 'red');
      if (!anyRed) {
        const candidateIds = famBuckets.map((b) => b.bucketId);
        const maxUsed =
          famBuckets.length > 0
            ? Math.max(...famBuckets.map((b) => b.usedPercent))
            : null;
        const targetLabel = FAMILY_DISPLAY_NAME[candidateFamily];
        const fromLabel = FAMILY_DISPLAY_NAME[fromFamily];
        const telemetryHint =
          maxUsed !== null
            ? `（当前最高水位 ${maxUsed.toFixed(1)}%）`
            : '（当前无超限告警）';
        return {
          fromFamily,
          suggestedFamily: candidateFamily,
          candidateBuckets: candidateIds,
          humanReason: `${fromLabel} ${triggerSummary}，建议显式跨族溢出至 ${targetLabel}${telemetryHint}；严禁静默降档，须经调用方或用户显式确认。`,
          silentDowngradePermitted: false,
          requiresExplicitConfirmation: true,
        };
      }
    }
    return null;
  }

  getTrafficLightSnapshot(nowMs: number = Date.now()): QuotaTrafficLightSnapshot {
    const buckets: QuotaBucketStatusSnapshot[] = [];
    for (const state of this.buckets.values()) {
      buckets.push(this.evaluateBucket(state, nowMs));
    }
    buckets.sort((a, b) => a.bucketId.localeCompare(b.bucketId));

    const collectors = Array.from(this.collectorHealth.values(), ({ health }) => ({ ...health }))
      .sort((a, b) => a.sourceCli.localeCompare(b.sourceCli));
    const serialLocks = this.serialMutex.getAllStates();
    const alerts: QuotaAlertSummary[] = [];

    for (const b of buckets) {
      if (b.hardCapBreached) {
        const overflow = this.buildOverflowSuggestion(
          b.providerFamily,
          buckets,
          `桶 ${b.bucketId} 已达 ${b.usedPercent.toFixed(1)}%（>= ${this.hardCapPercent}% 硬顶阀）`,
        );
        alerts.push({
          severity: 'critical',
          code: 'HARD_CAP_90_BREACHED',
          bucketId: b.bucketId,
          providerFamily: b.providerFamily,
          message: `桶 ${b.bucketId} 水位 ${b.usedPercent.toFixed(1)}% 触发 ${this.hardCapPercent}% 硬顶拦截`,
          ...(overflow ? { overflowSuggestion: overflow } : {}),
        });
      } else if (b.velocityBreached) {
        const overflow = this.buildOverflowSuggestion(
          b.providerFamily,
          buckets,
          `桶 ${b.bucketId} 流速超标 +${b.velocityExcessPp.toFixed(1)}pp（>= +${this.velocityRedPp}pp 红线）`,
        );
        alerts.push({
          severity: 'critical',
          code: 'VELOCITY_15PP_BREACHED',
          bucketId: b.bucketId,
          providerFamily: b.providerFamily,
          message: `桶 ${b.bucketId} 流速超标 +${b.velocityExcessPp.toFixed(1)}pp 触发 +${this.velocityRedPp}pp 流速阀`,
          ...(overflow ? { overflowSuggestion: overflow } : {}),
        });
      } else if (b.usedPercent >= this.yellowWarnPercent) {
        alerts.push({
          severity: 'warn',
          code: 'WATER_LEVEL_ELEVATED',
          bucketId: b.bucketId,
          providerFamily: b.providerFamily,
          message: `桶 ${b.bucketId} 水位偏高（${b.usedPercent.toFixed(1)}%）`,
        });
      } else if (b.velocityExcessPp >= this.velocityYellowPp) {
        alerts.push({
          severity: 'warn',
          code: 'VELOCITY_ELEVATED',
          bucketId: b.bucketId,
          providerFamily: b.providerFamily,
          message: `桶 ${b.bucketId} 流速偏快（+${b.velocityExcessPp.toFixed(1)}pp）`,
        });
      }
    }

    for (const c of collectors) {
      if (c.status !== 'ok') {
        alerts.push({
          severity: 'warn',
          code: 'COLLECTOR_DEGRADED',
          message: `${c.sourceCli} 配额采集降级（${c.status}）：${c.degradedReason ?? '无可用详情'}`,
        });
      }
    }

    const lock3p = serialLocks[DEFAULT_SERIAL_BUCKET_KEY];
    if (lock3p?.locked) {
      alerts.push({
        severity: 'warn',
        code: 'SERIAL_3P_LOCKED',
        providerFamily: '3p',
        message: `3p 串行锁占用中（holder=${lock3p.holderId}，排队=${lock3p.queueDepth}）`,
      });
    }

    let overallLight: TrafficLightState = 'green';
    if (buckets.some((b) => b.light === 'red')) {
      overallLight = 'red';
    } else if (
      buckets.some((b) => b.light === 'yellow') ||
      collectors.some((c) => c.status !== 'ok')
    ) {
      overallLight = 'yellow';
    }

    const summaryText =
      overallLight === 'red'
        ? `红灯拦截：${alerts.find((a) => a.severity === 'critical')?.message ?? '配额或流速触阀'}`
        : overallLight === 'yellow'
          ? `黄灯预警：${alerts[0]?.message ?? '部分配额水位偏高或采集降级'}`
          : `绿灯正常：共监控 ${buckets.length} 个配额桶，无超限告警`;

    return {
      overallLight,
      generatedAt: new Date(nowMs).toISOString(),
      hardCapPercent: this.hardCapPercent,
      velocityRedPp: this.velocityRedPp,
      buckets,
      collectors,
      serialLocks,
      alerts,
      summaryText,
    };
  }

  /**
   * Pure gate evaluation against the 90% hard cap and +15pp velocity red line.
   * Never silently downgrades; always returns an explicit human-readable reason.
   */
  evaluateDispatch(request: DispatchGuardRequest): DispatchGuardDecision {
    const nowMs = request.nowMs ?? Date.now();
    const snapshot = this.getTrafficLightSnapshot(nowMs);

    const targetBuckets =
      request.targetBucketIds && request.targetBucketIds.length > 0
        ? snapshot.buckets.filter((b) =>
            request.targetBucketIds!.includes(b.bucketId),
          )
        : snapshot.buckets.filter(
            (b) => b.providerFamily === request.providerFamily,
          );

    if (targetBuckets.length === 0 && this.failClosedOnMissingTelemetry) {
      const humanReason = `${FAMILY_DISPLAY_NAME[request.providerFamily]} 缺少实时配额遥测，按 fail-closed 策略拦截派单（严禁静默降档）。`;
      emitGuardAudit(
        this.auditSink,
        createGuardAuditEvent({
          category: 'quota_guard',
          action: 'blocked_missing_telemetry',
          severity: 'warn',
          reason: humanReason,
          runId: request.requestId,
          providerFamily: request.providerFamily,
          details: { targetBucketIds: request.targetBucketIds ?? [] },
        }),
      );
      return {
        allowed: false,
        decision: 'block_no_bucket_telemetry',
        providerFamily: request.providerFamily,
        evaluatedBuckets: [],
        breachedBuckets: [],
        humanReason,
        silentDowngradePermitted: false,
        overflowSuggestion: this.buildOverflowSuggestion(
          request.providerFamily,
          snapshot.buckets,
          '缺少可用配额遥测',
        ),
        trafficLight: snapshot,
      };
    }

    const hardCapBreaches = targetBuckets.filter((b) => b.hardCapBreached);
    if (hardCapBreaches.length > 0) {
      const worst = hardCapBreaches.reduce((acc, b) =>
        b.usedPercent > acc.usedPercent ? b : acc,
      );
      const triggerSummary = `桶 ${worst.bucketId} 已用 ${worst.usedPercent.toFixed(1)}%（触发 >= ${this.hardCapPercent}% 水位硬顶阀）`;
      const overflow = this.buildOverflowSuggestion(
        request.providerFamily,
        snapshot.buckets,
        triggerSummary,
      );
      const humanReason = overflow
        ? `拦截新派单：${FAMILY_DISPLAY_NAME[request.providerFamily]} ${triggerSummary}。${overflow.humanReason}`
        : `拦截新派单：${FAMILY_DISPLAY_NAME[request.providerFamily]} ${triggerSummary}，且暂无可安全溢出的其他模型族，请等待配额重置（resetAt=${worst.resetAt ?? '未知'}）；严禁静默降档。`;

      emitGuardAudit(
        this.auditSink,
        createGuardAuditEvent({
          category: 'quota_guard',
          action: 'blocked_hard_cap',
          severity: 'critical',
          reason: humanReason,
          runId: request.requestId,
          providerFamily: request.providerFamily,
          bucketId: worst.bucketId,
          details: {
            usedPercent: worst.usedPercent,
            hardCapPercent: this.hardCapPercent,
            resetAt: worst.resetAt,
            suggestedFamily: overflow?.suggestedFamily ?? null,
            silentDowngradePermitted: false,
          },
        }),
      );

      return {
        allowed: false,
        decision: 'block_hard_cap',
        providerFamily: request.providerFamily,
        evaluatedBuckets: targetBuckets,
        breachedBuckets: hardCapBreaches,
        humanReason,
        silentDowngradePermitted: false,
        overflowSuggestion: overflow,
        trafficLight: snapshot,
      };
    }

    const velocityBreaches = targetBuckets.filter((b) => b.velocityBreached);
    if (velocityBreaches.length > 0) {
      const worst = velocityBreaches.reduce((acc, b) =>
        b.velocityExcessPp > acc.velocityExcessPp ? b : acc,
      );
      const expectedStr =
        worst.expectedPercent !== null
          ? ` / 预期 ${worst.expectedPercent.toFixed(1)}%`
          : '';
      const triggerSummary = `桶 ${worst.bucketId} 流速超标 +${worst.velocityExcessPp.toFixed(1)}pp（已用 ${worst.usedPercent.toFixed(1)}%${expectedStr}，触发 >= +${this.velocityRedPp}pp 流速红线）`;
      const overflow = this.buildOverflowSuggestion(
        request.providerFamily,
        snapshot.buckets,
        triggerSummary,
      );
      const humanReason = overflow
        ? `拦截新派单：${FAMILY_DISPLAY_NAME[request.providerFamily]} ${triggerSummary}。${overflow.humanReason}`
        : `拦截新派单：${FAMILY_DISPLAY_NAME[request.providerFamily]} ${triggerSummary}，且暂无健康跨族可溢出；严禁静默降档。`;

      emitGuardAudit(
        this.auditSink,
        createGuardAuditEvent({
          category: 'quota_guard',
          action: 'blocked_velocity_valve',
          severity: 'critical',
          reason: humanReason,
          runId: request.requestId,
          providerFamily: request.providerFamily,
          bucketId: worst.bucketId,
          details: {
            usedPercent: worst.usedPercent,
            expectedPercent: worst.expectedPercent,
            velocityExcessPp: worst.velocityExcessPp,
            velocityRedPp: this.velocityRedPp,
            suggestedFamily: overflow?.suggestedFamily ?? null,
            silentDowngradePermitted: false,
          },
        }),
      );

      return {
        allowed: false,
        decision: 'block_velocity_valve',
        providerFamily: request.providerFamily,
        evaluatedBuckets: targetBuckets,
        breachedBuckets: velocityBreaches,
        humanReason,
        silentDowngradePermitted: false,
        overflowSuggestion: overflow,
        trafficLight: snapshot,
      };
    }

    const maxUsed =
      targetBuckets.length > 0
        ? Math.max(...targetBuckets.map((b) => b.usedPercent))
        : 0;
    const humanReason =
      targetBuckets.length > 0
        ? `允许派单：${FAMILY_DISPLAY_NAME[request.providerFamily]} 水位最高 ${maxUsed.toFixed(1)}%（< ${this.hardCapPercent}%）且流速未触及 +${this.velocityRedPp}pp 红线。`
        : `允许派单：${FAMILY_DISPLAY_NAME[request.providerFamily]} 当前无超限桶（遥测待采集）。`;

    return {
      allowed: true,
      decision: 'allow',
      providerFamily: request.providerFamily,
      evaluatedBuckets: targetBuckets,
      breachedBuckets: [],
      humanReason,
      silentDowngradePermitted: false,
      overflowSuggestion: null,
      trafficLight: snapshot,
    };
  }

  /**
   * Evaluates quota/velocity valves AND, when allowed and targeting the `3p` family,
   * acquires the strict concurrency=1 `SerialBucketMutex` lease.
   */
  async evaluateAndAcquireDispatch(
    request: DispatchGuardRequest,
  ): Promise<DispatchAcquireResult> {
    const decision = this.evaluateDispatch(request);
    if (!decision.allowed) {
      return { decision, serialLease: null };
    }

    const requires3pSerialLock =
      request.providerFamily === '3p' ||
      (request.targetBucketIds?.some((id) => id.startsWith('3p')) ?? false);

    if (!requires3pSerialLock) {
      return { decision, serialLease: null };
    }

    const serialLease = await this.serialMutex.acquire({
      bucketKey: DEFAULT_SERIAL_BUCKET_KEY,
      holderId: request.requestId,
      mode: request.serialMode ?? 'reject',
      waitTimeoutMs: request.serialWaitTimeoutMs,
      signal: request.signal,
      metadata: {
        providerFamily: request.providerFamily,
      },
    });

    return {
      decision: {
        ...decision,
        trafficLight: this.getTrafficLightSnapshot(request.nowMs ?? Date.now()),
      },
      serialLease,
    };
  }
}
