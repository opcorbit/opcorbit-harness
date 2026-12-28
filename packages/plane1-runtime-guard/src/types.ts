import { randomUUID } from 'node:crypto';

export type GuardAuditCategory =
  | 'quota_guard'
  | 'serial_bucket_mutex'
  | 'permission_single_track'
  | 'process_group_kill'
  | 'session_fence'
  | 'stall_reap';

export type GuardAuditSeverity = 'info' | 'warn' | 'critical';

export interface GuardAuditEvent {
  readonly eventId: string;
  readonly timestamp: string;
  readonly category: GuardAuditCategory;
  readonly action: string;
  readonly severity: GuardAuditSeverity;
  readonly reason: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly policyEpoch?: number;
  readonly controlEpoch?: number;
  readonly providerFamily?: QuotaProviderFamily;
  readonly bucketId?: QuotaBucketId;
  readonly details: Readonly<Record<string, unknown>>;
}

export type GuardAuditSink = (event: GuardAuditEvent) => void | Promise<void>;

export function createGuardAuditEvent(
  input: Omit<GuardAuditEvent, 'eventId' | 'timestamp'> & {
    eventId?: string;
    timestamp?: string;
  },
): GuardAuditEvent {
  return {
    eventId: input.eventId ?? `evt_${randomUUID()}`,
    timestamp: input.timestamp ?? new Date().toISOString(),
    category: input.category,
    action: input.action,
    severity: input.severity,
    reason: input.reason,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    ...(input.policyEpoch !== undefined
      ? { policyEpoch: input.policyEpoch }
      : {}),
    ...(input.controlEpoch !== undefined
      ? { controlEpoch: input.controlEpoch }
      : {}),
    ...(input.providerFamily !== undefined
      ? { providerFamily: input.providerFamily }
      : {}),
    ...(input.bucketId !== undefined ? { bucketId: input.bucketId } : {}),
    details: input.details,
  };
}

export function emitGuardAudit(
  sink: GuardAuditSink | undefined,
  event: GuardAuditEvent,
): void {
  if (!sink) return;
  try {
    const res = sink(event);
    if (res && typeof (res as Promise<void>).catch === 'function') {
      void (res as Promise<void>).catch(() => {
        // Audit sink failures must never disrupt runtime guard enforcement.
      });
    }
  } catch {
    // Audit sink failures must never disrupt runtime guard enforcement.
  }
}

export type QuotaSourceCli = 'agy' | 'grok' | 'codex';

export type QuotaProviderFamily = 'gemini' | '3p' | 'codex' | 'grok';

export type KnownQuotaBucketId =
  | 'gemini-5h'
  | 'gemini-weekly'
  | '3p-5h'
  | '3p-weekly'
  | 'codex-5h'
  | 'codex-weekly'
  | 'grok-5h'
  | 'grok-weekly';

export type QuotaBucketId = KnownQuotaBucketId | (string & {});

export type QuotaWindowKind = '5h' | 'weekly' | 'daily' | 'custom';

export type TrafficLightState = 'green' | 'yellow' | 'red';

export type QuotaCollectorStatus =
  | 'ok'
  | 'degraded'
  | 'unavailable'
  | 'timeout';

export interface QuotaBucketReading {
  readonly bucketId: QuotaBucketId;
  readonly providerFamily: QuotaProviderFamily;
  readonly sourceCli: QuotaSourceCli;
  readonly window: QuotaWindowKind;
  /** Percentage of quota already consumed, normalized to [0, 100]. */
  readonly usedPercent: number;
  /** Percentage of quota remaining, normalized to [0, 100]. */
  readonly remainingPercent: number;
  /** ISO-8601 UTC timestamp when the bucket resets, or null if unreported. */
  readonly resetAt: string | null;
  /** Full window duration in milliseconds (e.g., 5h = 18_000_000, weekly = 604_800_000). */
  readonly windowDurationMs: number;
  readonly label?: string;
  readonly collectedAt: string;
}

export interface QuotaCollectionResult {
  readonly sourceCli: QuotaSourceCli;
  readonly status: QuotaCollectorStatus;
  readonly buckets: readonly QuotaBucketReading[];
  readonly collectedAt: string;
  readonly latencyMs: number;
  readonly degradedReason: string | null;
  readonly rawSummary?: string;
}

export interface QuotaCollectOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface QuotaCollector {
  readonly sourceCli: QuotaSourceCli;
  collect(options?: QuotaCollectOptions): Promise<QuotaCollectionResult>;
}
