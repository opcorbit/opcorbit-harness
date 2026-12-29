import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  DstSafeMissedRunCheckpointSchema,
  DstTransitionKindSchema,
  type DstSafeMissedRunCheckpoint,
} from '@contracts/specialized-w4';
import {
  ActorIdSchema,
  IsoTimestampSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from '@contracts/identity';

export type DstTransitionKind = z.infer<typeof DstTransitionKindSchema>;
import {
  HOST_OFFLINE_UNAVAILABLE,
  type HostContinuityRecord,
} from './host-continuity-d1a';

/**
 * Wave 4 · Slot 3 · D4a (`US-160`):
 * DST-Safe & Deduplicated Missed-Run Recovery Engine (RC3 Strict).
 *
 * Non-negotiable invariants:
 * 1. Spring-forward DST gap: Non-existent local wall-clock time leaves slot empty in UTC
 *    (`utcExecutionTimestamp: null`, `executionCount: 0`, `skipped_dst_gap_empty_utc`) —
 *    NEVER silently shifts to another hour!
 * 2. Fall-back DST repeated hour: Executes strictly ONCE (`firstOccurrenceOnly: true`,
 *    selecting the earliest UTC instant; second occurrence is deduplicated with 0 extra runs).
 * 3. Timezone change: NEVER re-opens already-closed historical batches.
 * 4. Dual-device concurrent recovery race: Mac & iPhone triggering missed-run recovery
 *    simultaneously share an atomic synchronous checkpoint reservation guaranteeing
 *    AT MOST ONCE execution across concurrent callers.
 * 5. Unknown / Already-generated safety:
 *    - Prior status `unknown`: ONLY queries original run ID (`original_run_id_only`), ZERO new dispatch!
 *    - Prior status `already_generated` (or artifact already present): returns original artifact
 *      with ZERO new inference calls (optional notification redelivery deduplicated separately).
 */

export const RecoveryTriggerDeviceKindSchema = z.enum([
  'mac_web',
  'desktop_tauri',
  'iphone_safari',
  'mobile_ios',
  'cli',
]);

export type RecoveryTriggerDeviceKind = z.infer<
  typeof RecoveryTriggerDeviceKindSchema
>;

export const PriorRunStatusSchema = z.enum([
  'confirmed_missed',
  'unknown',
  'already_generated',
]);

export type PriorRunStatus = z.infer<typeof PriorRunStatusSchema>;

export const RecoveryDecisionSchema = z.enum([
  'reauthorize_run_once',
  'skip',
  'query_only',
  'retrieve_existing',
]);

export type RecoveryDecision = z.infer<typeof RecoveryDecisionSchema>;

export const ExistingArtifactReferenceSchema = z.object({
  artifactId: z.string().min(4).max(128),
  artifactDigestSha256: Sha256HexSchema,
  generatedAt: IsoTimestampSchema,
  summary: z.string().min(1).max(1000).optional(),
});

export type ExistingArtifactReference = z.infer<
  typeof ExistingArtifactReferenceSchema
>;

export const RecoveryReauthorizationSchema = z.object({
  actorId: ActorIdSchema,
  authorizedAt: IsoTimestampSchema,
  reason: z.string().min(1).max(300).optional(),
});

export type RecoveryReauthorization = z.infer<
  typeof RecoveryReauthorizationSchema
>;

export const MissedRunRecoveryInputSchema = z.object({
  checkpointId: z.string().min(4).max(128).optional(),
  tenantId: TenantIdSchema,
  jobId: z.string().min(3).max(128),
  originalRunId: z.string().min(4).max(128),
  batchKey: z.string().min(3).max(128).optional(),
  timezone: z.string().min(3).max(64),
  scheduledLocalWallClock: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/),
  priorStatus: PriorRunStatusSchema,
  decision: RecoveryDecisionSchema.default('reauthorize_run_once'),
  triggerDeviceId: z.string().min(2).max(128),
  triggerDeviceKind: RecoveryTriggerDeviceKindSchema,
  reauthorization: RecoveryReauthorizationSchema.optional(),
  existingArtifact: ExistingArtifactReferenceSchema.optional(),
  /**
   * Optional fall-back occurrence indicator (1 = first occurrence, 2 = repeated second occurrence).
   * With `firstOccurrenceOnly: true`, occurrence 2 is ALWAYS deduplicated and never triggers a 2nd run.
   */
  fallBackOccurrenceIndex: z.union([z.literal(1), z.literal(2)]).optional(),
  redeliverNotification: z.boolean().optional(),
  notificationDedupKey: z.string().min(3).max(128).optional(),
  nowIso: IsoTimestampSchema.optional(),
});

export type MissedRunRecoveryInput = z.infer<
  typeof MissedRunRecoveryInputSchema
>;

export interface DstWallClockResolution {
  timezone: string;
  scheduledLocalWallClock: string;
  dstTransitionKind: DstTransitionKind;
  utcExecutionTimestamp: string | null;
  candidateUtcTimestamps: string[];
  firstOccurrenceOnly: true;
  gapSkipped: boolean;
  shiftedSilently: false;
}

export interface OriginalRunQueryResult {
  originalRunId: string;
  observedStatus: 'unknown' | 'pending' | 'already_generated' | 'confirmed_missed';
  artifact?: ExistingArtifactReference;
  checkedAt: string;
}

export interface RecoveryExecutionHooks {
  /**
   * Called ONLY when prior status is confirmed_missed, DST slot is valid,
   * host is online, reauthorization is present, and atomic claim succeeds.
   */
  executeRecoveryRun?: (params: {
    tenantId: string;
    jobId: string;
    originalRunId: string;
    utcExecutionTimestamp: string;
    triggerDeviceId: string;
    triggerDeviceKind: RecoveryTriggerDeviceKind;
  }) => Promise<{
    runId: string;
    artifact?: ExistingArtifactReference;
    inferenceCallsMade?: number;
  }>;

  /**
   * Called ONLY when prior status is `unknown` (`unknownStateCheckMode: 'original_run_id_only'`).
   * MUST be read-only and never dispatch a new execution.
   */
  queryOriginalRun?: (params: {
    tenantId: string;
    jobId: string;
    originalRunId: string;
  }) => Promise<OriginalRunQueryResult>;

  /**
   * Optional independent notification delivery hook (deduplicated separately from execution).
   */
  deliverNotification?: (params: {
    tenantId: string;
    originalRunId: string;
    notificationDedupKey: string;
    artifactId: string | null;
  }) => Promise<void>;

  /**
   * Optional D1a host continuity record dependency check (`US-160`: continuity depends on US-107).
   */
  hostContinuity?: HostContinuityRecord;
}

export type RecoveryActionOutcome =
  | 'executed_once'
  | 'deduped_concurrent_or_replay'
  | 'skipped_dst_gap_empty_utc'
  | 'deduped_fall_back_once'
  | 'checked_original_id_pending'
  | 'returned_original_artifact_zero_inference'
  | 'skipped_by_user'
  | 'historical_batch_closed_no_reopen'
  | typeof HOST_OFFLINE_UNAVAILABLE;

export interface MissedRunRecoveryResult {
  checkpoint: DstSafeMissedRunCheckpoint;
  dstResolution: DstWallClockResolution;
  actionOutcome: RecoveryActionOutcome;
  firstOccurrenceOnly: true;
  executedByThisCall: boolean;
  deduplicated: boolean;
  winnerDeviceId: string | null;
  dispatchedNewRun: boolean;
  inferenceCallsMade: number;
  queriedOriginalRunId: string | null;
  returnedOriginalArtifact: boolean;
  artifact: ExistingArtifactReference | null;
  notificationRedelivered: boolean;
  notificationDeduplicated: boolean;
  reopenedHistoricalBatch: false;
  errorCode: typeof HOST_OFFLINE_UNAVAILABLE | null;
}

export interface ClosedHistoricalBatch {
  tenantId: string;
  jobId: string;
  batchKey: string;
  originalRunId: string;
  closedUnderTimezone: string;
  scheduledLocalWallClock: string;
  closedAt: string;
  finalStatus: 'closed_executed' | 'closed_skipped';
}

export interface JobTimezonePolicy {
  tenantId: string;
  jobId: string;
  activeTimezone: string;
  previousTimezone: string | null;
  effectiveFromUtc: string;
  updatedByActorId: string;
  version: number;
}

export interface TimezoneChangeResult {
  policy: JobTimezonePolicy;
  preservedClosedBatchKeys: string[];
  preservedClosedBatchCount: number;
  reopenedBatchIds: [];
  reopenedCount: 0;
}

export class MissedRunRecoveryError extends Error {
  readonly code:
    | 'INVALID_TIMEZONE'
    | 'INVALID_LOCAL_WALL_CLOCK'
    | 'REAUTHORIZATION_REQUIRED'
    | 'PRECONDITION_VERSION_MISMATCH'
    | typeof HOST_OFFLINE_UNAVAILABLE;
  readonly httpStatus: 400 | 409 | 412 | 422 | 503;

  constructor(params: {
    code:
      | 'INVALID_TIMEZONE'
      | 'INVALID_LOCAL_WALL_CLOCK'
      | 'REAUTHORIZATION_REQUIRED'
      | 'PRECONDITION_VERSION_MISMATCH'
      | typeof HOST_OFFLINE_UNAVAILABLE;
    httpStatus: 400 | 409 | 412 | 422 | 503;
    message: string;
  }) {
    super(params.message);
    this.name = 'MissedRunRecoveryError';
    this.code = params.code;
    this.httpStatus = params.httpStatus;
  }
}

interface WallClockParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function assertValidIanaTimezone(timezone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    throw new MissedRunRecoveryError({
      code: 'INVALID_TIMEZONE',
      httpStatus: 422,
      message: `Invalid IANA timezone: "${timezone}"`,
    });
  }
}

function parseLocalWallClock(localWallClock: string): WallClockParts {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(localWallClock);
  if (!match) {
    throw new MissedRunRecoveryError({
      code: 'INVALID_LOCAL_WALL_CLOCK',
      httpStatus: 422,
      message: `Invalid local wall-clock format "${localWallClock}" (expected YYYY-MM-DDTHH:mm:ss)`,
    });
  }
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const hour = Number.parseInt(match[4]!, 10);
  const minute = Number.parseInt(match[5]!, 10);
  const second = Number.parseInt(match[6]!, 10);

  // Strict calendar validation (rejects e.g. 2026-02-30 or month 13)
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute ||
    probe.getUTCSeconds() !== second
  ) {
    throw new MissedRunRecoveryError({
      code: 'INVALID_LOCAL_WALL_CLOCK',
      httpStatus: 422,
      message: `Non-existent calendar date/time: "${localWallClock}"`,
    });
  }

  return { year, month, day, hour, minute, second };
}

function extractParts(
  formatter: Intl.DateTimeFormat,
  utcMs: number,
): WallClockParts {
  const formatted = formatter.formatToParts(new Date(utcMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of formatted) {
    switch (part.type) {
      case 'year':
        year = Number.parseInt(part.value, 10);
        break;
      case 'month':
        month = Number.parseInt(part.value, 10);
        break;
      case 'day':
        day = Number.parseInt(part.value, 10);
        break;
      case 'hour':
        // Normalize rare '24' representation to 0 just in case
        hour = Number.parseInt(part.value, 10) % 24;
        break;
      case 'minute':
        minute = Number.parseInt(part.value, 10);
        break;
      case 'second':
        second = Number.parseInt(part.value, 10);
        break;
    }
  }
  return { year, month, day, hour, minute, second };
}

function partsEqual(a: WallClockParts, b: WallClockParts): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.second === b.second
  );
}

function computeZoneOffsetMs(
  formatter: Intl.DateTimeFormat,
  utcMs: number,
): number {
  const p = extractParts(formatter, utcMs);
  const asUtcMs = Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second,
  );
  return asUtcMs - utcMs;
}

/**
 * Exact, ICU-backed DST-safe local wall-clock to UTC resolver (RC3 Strict):
 * - Spring-forward DST gap (0 UTC matches): returns `utcExecutionTimestamp: null`
 *   and `dstTransitionKind: 'spring_forward_gap'` — NEVER silently shifts!
 * - Fall-back DST repeat (>= 2 UTC matches): returns `dstTransitionKind: 'fall_back_repeat'`
 *   with `firstOccurrenceOnly: true` and `utcExecutionTimestamp = candidateUtcTimestamps[0]`.
 * - Normal unambiguous local wall-clock (1 UTC match): returns `dstTransitionKind: 'none'`.
 */
export function resolveDstSafeLocalWallClock(
  scheduledLocalWallClock: string,
  timezone: string,
): DstWallClockResolution {
  const formatter = assertValidIanaTimezone(timezone);
  const target = parseLocalWallClock(scheduledLocalWallClock);
  const naiveUtcMs = Date.UTC(
    target.year,
    target.month - 1,
    target.day,
    target.hour,
    target.minute,
    target.second,
  );

  // Probe UTC offsets across ±24h window to capture all active/adjacent DST offsets
  // (including 30m Lord Howe, 1h US/EU, 2h Troll, and UTC±14 offsets).
  const probeDeltasHours = [-24, -14, -6, -3, -1, 0, 1, 3, 6, 14, 24];
  const candidateOffsets = new Set<number>();
  for (const h of probeDeltasHours) {
    const sampleUtc = naiveUtcMs + h * 3_600_000;
    const off = computeZoneOffsetMs(formatter, sampleUtc);
    candidateOffsets.add(off);
    // Second-pass probe around the implied UTC timestamp to catch exact transition edges
    const impliedUtc = naiveUtcMs - off;
    candidateOffsets.add(computeZoneOffsetMs(formatter, impliedUtc - 3_600_000));
    candidateOffsets.add(computeZoneOffsetMs(formatter, impliedUtc));
    candidateOffsets.add(computeZoneOffsetMs(formatter, impliedUtc + 3_600_000));
  }

  const matchedUtcMs = new Set<number>();
  for (const off of candidateOffsets) {
    const candidateUtc = naiveUtcMs - off;
    const roundTripped = extractParts(formatter, candidateUtc);
    if (partsEqual(roundTripped, target)) {
      matchedUtcMs.add(candidateUtc);
    }
  }

  const sortedUtcMs = Array.from(matchedUtcMs).sort((a, b) => a - b);
  const candidateUtcTimestamps = sortedUtcMs.map((ms) =>
    new Date(ms).toISOString(),
  );

  if (candidateUtcTimestamps.length === 0) {
    return {
      timezone,
      scheduledLocalWallClock,
      dstTransitionKind: DstTransitionKindSchema.parse('spring_forward_gap'),
      utcExecutionTimestamp: null,
      candidateUtcTimestamps: [],
      firstOccurrenceOnly: true,
      gapSkipped: true,
      shiftedSilently: false,
    };
  }

  if (candidateUtcTimestamps.length >= 2) {
    return {
      timezone,
      scheduledLocalWallClock,
      dstTransitionKind: DstTransitionKindSchema.parse('fall_back_repeat'),
      utcExecutionTimestamp: candidateUtcTimestamps[0]!,
      candidateUtcTimestamps,
      firstOccurrenceOnly: true,
      gapSkipped: false,
      shiftedSilently: false,
    };
  }

  return {
    timezone,
    scheduledLocalWallClock,
    dstTransitionKind: DstTransitionKindSchema.parse('none'),
    utcExecutionTimestamp: candidateUtcTimestamps[0]!,
    candidateUtcTimestamps,
    firstOccurrenceOnly: true,
    gapSkipped: false,
    shiftedSilently: false,
  };
}

interface StoredCheckpointState {
  checkpoint: DstSafeMissedRunCheckpoint;
  dstResolution: DstWallClockResolution;
  winnerDeviceId: string | null;
  artifact: ExistingArtifactReference | null;
  batchKey: string;
  closed: boolean;
}

interface InFlightClaim {
  claimerDeviceId: string;
  promise: Promise<MissedRunRecoveryResult>;
}

/**
 * Atomic, tenant-isolated, DST-safe missed-run recovery engine (`US-160` / `D4a`).
 */
export class MissedRunRecoveryEngine {
  private readonly checkpoints = new Map<string, StoredCheckpointState>();
  private readonly slotToOriginalRunId = new Map<string, string>();
  private readonly inFlightClaims = new Map<string, InFlightClaim>();
  private readonly closedBatches = new Map<string, ClosedHistoricalBatch>();
  private readonly timezonePolicies = new Map<string, JobTimezonePolicy>();
  private readonly deliveredNotifications = new Set<string>();
  private readonly tenantVersions = new Map<string, number>();

  private runKey(tenantId: string, originalRunId: string): string {
    return `${tenantId}::run::${originalRunId}`;
  }

  private slotKey(
    tenantId: string,
    jobId: string,
    scheduledLocalWallClock: string,
    timezone: string,
  ): string {
    return `${tenantId}::slot::${jobId}::${scheduledLocalWallClock}::${timezone}`;
  }

  private batchMapKey(
    tenantId: string,
    jobId: string,
    batchKey: string,
  ): string {
    return `${tenantId}::batch::${jobId}::${batchKey}`;
  }

  private jobPolicyKey(tenantId: string, jobId: string): string {
    return `${tenantId}::tz::${jobId}`;
  }

  private notifKey(
    tenantId: string,
    originalRunId: string,
    dedupKey: string,
  ): string {
    return `${tenantId}::notif::${originalRunId}::${dedupKey}`;
  }

  getTenantVersion(tenantId: string): number {
    return this.tenantVersions.get(tenantId) ?? 0;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.tenantVersions.set(tenantId, next);
    return next;
  }

  /**
   * Registers an already-closed historical batch (e.g. from prior completed cycles).
   */
  recordClosedHistoricalBatch(
    batch: ClosedHistoricalBatch,
  ): ClosedHistoricalBatch {
    assertValidIanaTimezone(batch.closedUnderTimezone);
    parseLocalWallClock(batch.scheduledLocalWallClock);
    const key = this.batchMapKey(batch.tenantId, batch.jobId, batch.batchKey);
    this.closedBatches.set(key, batch);
    this.bumpTenantVersion(batch.tenantId);
    return batch;
  }

  listClosedHistoricalBatches(
    tenantId: string,
    jobId?: string,
  ): ClosedHistoricalBatch[] {
    const out: ClosedHistoricalBatch[] = [];
    for (const batch of this.closedBatches.values()) {
      if (batch.tenantId !== tenantId) continue;
      if (jobId && batch.jobId !== jobId) continue;
      out.push(batch);
    }
    return out.sort((a, b) => a.batchKey.localeCompare(b.batchKey));
  }

  getJobTimezonePolicy(
    tenantId: string,
    jobId: string,
  ): JobTimezonePolicy | null {
    return this.timezonePolicies.get(this.jobPolicyKey(tenantId, jobId)) ?? null;
  }

  /**
   * Updates a job's timezone strictly for future runs.
   * NEVER re-opens already-closed historical batches (`reopenedBatchIds: []`, `reopenedCount: 0`).
   */
  changeJobTimezone(params: {
    tenantId: string;
    jobId: string;
    newTimezone: string;
    actorId: string;
    effectiveFromUtc?: string;
    expectedVersion?: number;
  }): TimezoneChangeResult {
    assertValidIanaTimezone(params.newTimezone);

    if (
      params.expectedVersion !== undefined &&
      params.expectedVersion !== this.getTenantVersion(params.tenantId)
    ) {
      throw new MissedRunRecoveryError({
        code: 'PRECONDITION_VERSION_MISMATCH',
        httpStatus: 412,
        message: `If-Match version mismatch: expected "v${this.getTenantVersion(params.tenantId)}", received "v${params.expectedVersion}"`,
      });
    }

    const key = this.jobPolicyKey(params.tenantId, params.jobId);
    const existing = this.timezonePolicies.get(key);
    const effectiveFromUtc =
      params.effectiveFromUtc ?? new Date().toISOString();

    const updatedPolicy: JobTimezonePolicy = {
      tenantId: params.tenantId,
      jobId: params.jobId,
      activeTimezone: params.newTimezone,
      previousTimezone: existing?.activeTimezone ?? null,
      effectiveFromUtc,
      updatedByActorId: params.actorId,
      version: (existing?.version ?? 0) + 1,
    };

    this.timezonePolicies.set(key, updatedPolicy);
    this.bumpTenantVersion(params.tenantId);

    const closed = this.listClosedHistoricalBatches(
      params.tenantId,
      params.jobId,
    );

    return {
      policy: updatedPolicy,
      preservedClosedBatchKeys: closed.map((b) => b.batchKey),
      preservedClosedBatchCount: closed.length,
      reopenedBatchIds: [],
      reopenedCount: 0,
    };
  }

  listCheckpoints(
    tenantId: string,
    filters?: { jobId?: string; originalRunId?: string },
  ): DstSafeMissedRunCheckpoint[] {
    const out: DstSafeMissedRunCheckpoint[] = [];
    for (const stored of this.checkpoints.values()) {
      if (stored.checkpoint.tenantId !== tenantId) continue;
      if (filters?.jobId && stored.checkpoint.jobId !== filters.jobId) continue;
      if (
        filters?.originalRunId &&
        stored.checkpoint.originalRunId !== filters.originalRunId
      ) {
        continue;
      }
      out.push(stored.checkpoint);
    }
    return out.sort((a, b) => a.checkpointId.localeCompare(b.checkpointId));
  }

  getCheckpoint(
    tenantId: string,
    originalRunId: string,
  ): DstSafeMissedRunCheckpoint | null {
    return (
      this.checkpoints.get(this.runKey(tenantId, originalRunId))?.checkpoint ??
      null
    );
  }

  private async maybeRedeliverNotification(params: {
    tenantId: string;
    originalRunId: string;
    redeliverNotification?: boolean;
    notificationDedupKey?: string;
    artifactId: string | null;
    hooks?: RecoveryExecutionHooks;
  }): Promise<{ redelivered: boolean; deduplicated: boolean }> {
    if (!params.redeliverNotification) {
      return { redelivered: false, deduplicated: false };
    }
    const dedupKey =
      params.notificationDedupKey ?? `notify:${params.originalRunId}`;
    const fullKey = this.notifKey(
      params.tenantId,
      params.originalRunId,
      dedupKey,
    );
    if (this.deliveredNotifications.has(fullKey)) {
      return { redelivered: false, deduplicated: true };
    }
    this.deliveredNotifications.add(fullKey);
    if (params.hooks?.deliverNotification) {
      await params.hooks.deliverNotification({
        tenantId: params.tenantId,
        originalRunId: params.originalRunId,
        notificationDedupKey: dedupKey,
        artifactId: params.artifactId,
      });
    }
    return { redelivered: true, deduplicated: false };
  }

  /**
   * Executes or evaluates a missed-run recovery with strict RC3 DST safety,
   * synchronous atomic dual-device deduplication, zero-dispatch unknown check,
   * and zero-inference artifact retrieval.
   */
  async recoverMissedRun(
    rawInput: MissedRunRecoveryInput,
    hooks?: RecoveryExecutionHooks,
  ): Promise<MissedRunRecoveryResult> {
    const input = MissedRunRecoveryInputSchema.parse(rawInput);
    const nowIso = input.nowIso ?? new Date().toISOString();
    const batchKey =
      input.batchKey ?? `${input.jobId}:${input.originalRunId}`;
    const checkpointId =
      input.checkpointId ??
      `chk_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    // Step 1: Resolve DST wall-clock strictly BEFORE any execution or side effect.
    const dstResolution = resolveDstSafeLocalWallClock(
      input.scheduledLocalWallClock,
      input.timezone,
    );

    const runMapKey = this.runKey(input.tenantId, input.originalRunId);
    const slotMapKey = this.slotKey(
      input.tenantId,
      input.jobId,
      input.scheduledLocalWallClock,
      input.timezone,
    );

    // Step 2: Timezone-change historical batch protection — NEVER re-open closed batches!
    const existingClosedBatch =
      this.closedBatches.get(
        this.batchMapKey(input.tenantId, input.jobId, batchKey),
      ) ??
      Array.from(this.closedBatches.values()).find(
        (b) =>
          b.tenantId === input.tenantId &&
          b.jobId === input.jobId &&
          b.originalRunId === input.originalRunId,
      );

    const existingCheckpointForRun = this.checkpoints.get(runMapKey);
    const isHistoricalBatchClosedGuard =
      existingClosedBatch !== undefined &&
      (!existingCheckpointForRun ||
        existingClosedBatch.closedUnderTimezone !== input.timezone);

    if (existingClosedBatch && isHistoricalBatchClosedGuard) {
      const existingStored = existingCheckpointForRun;
      const checkpoint =
        existingStored?.checkpoint ??
        DstSafeMissedRunCheckpointSchema.parse({
          checkpointId,
          tenantId: input.tenantId,
          jobId: input.jobId,
          originalRunId: input.originalRunId,
          timezone: existingClosedBatch.closedUnderTimezone,
          scheduledLocalWallClock: existingClosedBatch.scheduledLocalWallClock,
          dstTransitionKind: dstResolution.dstTransitionKind,
          utcExecutionTimestamp: dstResolution.utcExecutionTimestamp,
          singleRunOnly: true,
          executionCount:
            dstResolution.dstTransitionKind === 'spring_forward_gap'
              ? 0
              : existingClosedBatch.finalStatus === 'closed_executed'
                ? 1
                : 0,
          unknownStateCheckMode: 'original_run_id_only',
          recoveryOutcome:
            dstResolution.dstTransitionKind === 'spring_forward_gap'
              ? 'skipped_dst_gap_empty_utc'
              : existingClosedBatch.finalStatus === 'closed_executed'
                ? 'executed_once'
                : 'checked_original_id_pending',
          updatedAt: nowIso,
        });

      return {
        checkpoint,
        dstResolution,
        actionOutcome: 'historical_batch_closed_no_reopen',
        firstOccurrenceOnly: true,
        executedByThisCall: false,
        deduplicated: true,
        winnerDeviceId: existingStored?.winnerDeviceId ?? null,
        dispatchedNewRun: false,
        inferenceCallsMade: 0,
        queriedOriginalRunId: null,
        returnedOriginalArtifact:
          existingStored?.artifact !== null &&
          existingStored?.artifact !== undefined,
        artifact: existingStored?.artifact ?? null,
        notificationRedelivered: false,
        notificationDeduplicated: false,
        reopenedHistoricalBatch: false,
        errorCode: null,
      };
    }

    // Step 3: Spring-forward DST gap -> NEVER execute, NEVER shift to another hour!
    if (dstResolution.dstTransitionKind === 'spring_forward_gap') {
      const checkpoint = DstSafeMissedRunCheckpointSchema.parse({
        checkpointId,
        tenantId: input.tenantId,
        jobId: input.jobId,
        originalRunId: input.originalRunId,
        timezone: input.timezone,
        scheduledLocalWallClock: input.scheduledLocalWallClock,
        dstTransitionKind: 'spring_forward_gap',
        utcExecutionTimestamp: null,
        singleRunOnly: true,
        executionCount: 0,
        unknownStateCheckMode: 'original_run_id_only',
        recoveryOutcome: 'skipped_dst_gap_empty_utc',
        updatedAt: nowIso,
      });

      this.checkpoints.set(runMapKey, {
        checkpoint,
        dstResolution,
        winnerDeviceId: null,
        artifact: null,
        batchKey,
        closed: true,
      });
      this.slotToOriginalRunId.set(slotMapKey, input.originalRunId);
      this.bumpTenantVersion(input.tenantId);

      return {
        checkpoint,
        dstResolution,
        actionOutcome: 'skipped_dst_gap_empty_utc',
        firstOccurrenceOnly: true,
        executedByThisCall: false,
        deduplicated: false,
        winnerDeviceId: null,
        dispatchedNewRun: false,
        inferenceCallsMade: 0,
        queriedOriginalRunId: null,
        returnedOriginalArtifact: false,
        artifact: null,
        notificationRedelivered: false,
        notificationDeduplicated: false,
        reopenedHistoricalBatch: false,
        errorCode: null,
      };
    }

    // Step 4: Prior status `already_generated` -> return original artifact with ZERO inference calls!
    if (input.priorStatus === 'already_generated') {
      const artifact = input.existingArtifact ?? null;
      const notif = await this.maybeRedeliverNotification({
        tenantId: input.tenantId,
        originalRunId: input.originalRunId,
        redeliverNotification: input.redeliverNotification,
        notificationDedupKey: input.notificationDedupKey,
        artifactId: artifact?.artifactId ?? null,
        hooks,
      });

      const checkpoint = DstSafeMissedRunCheckpointSchema.parse({
        checkpointId,
        tenantId: input.tenantId,
        jobId: input.jobId,
        originalRunId: input.originalRunId,
        timezone: input.timezone,
        scheduledLocalWallClock: input.scheduledLocalWallClock,
        dstTransitionKind: dstResolution.dstTransitionKind,
        utcExecutionTimestamp: dstResolution.utcExecutionTimestamp,
        singleRunOnly: true,
        executionCount: 1,
        unknownStateCheckMode: 'original_run_id_only',
        recoveryOutcome:
          dstResolution.dstTransitionKind === 'fall_back_repeat'
            ? 'deduped_fall_back_once'
            : 'executed_once',
        updatedAt: nowIso,
      });

      this.checkpoints.set(runMapKey, {
        checkpoint,
        dstResolution,
        winnerDeviceId: null,
        artifact,
        batchKey,
        closed: true,
      });
      this.slotToOriginalRunId.set(slotMapKey, input.originalRunId);
      this.bumpTenantVersion(input.tenantId);

      return {
        checkpoint,
        dstResolution,
        actionOutcome: 'returned_original_artifact_zero_inference',
        firstOccurrenceOnly: true,
        executedByThisCall: false,
        deduplicated: true,
        winnerDeviceId: null,
        dispatchedNewRun: false,
        inferenceCallsMade: 0,
        queriedOriginalRunId: input.originalRunId,
        returnedOriginalArtifact: true,
        artifact,
        notificationRedelivered: notif.redelivered,
        notificationDeduplicated: notif.deduplicated,
        reopenedHistoricalBatch: false,
        errorCode: null,
      };
    }

    // Step 5: Prior status `unknown` -> ONLY query original run ID, ZERO new dispatch!
    if (input.priorStatus === 'unknown') {
      const queryResult: OriginalRunQueryResult = hooks?.queryOriginalRun
        ? await hooks.queryOriginalRun({
            tenantId: input.tenantId,
            jobId: input.jobId,
            originalRunId: input.originalRunId,
          })
        : {
            originalRunId: input.originalRunId,
            observedStatus: 'unknown',
            checkedAt: nowIso,
          };

      if (
        queryResult.observedStatus === 'already_generated' &&
        queryResult.artifact
      ) {
        const notif = await this.maybeRedeliverNotification({
          tenantId: input.tenantId,
          originalRunId: input.originalRunId,
          redeliverNotification: input.redeliverNotification,
          notificationDedupKey: input.notificationDedupKey,
          artifactId: queryResult.artifact.artifactId,
          hooks,
        });

        const checkpoint = DstSafeMissedRunCheckpointSchema.parse({
          checkpointId,
          tenantId: input.tenantId,
          jobId: input.jobId,
          originalRunId: input.originalRunId,
          timezone: input.timezone,
          scheduledLocalWallClock: input.scheduledLocalWallClock,
          dstTransitionKind: dstResolution.dstTransitionKind,
          utcExecutionTimestamp: dstResolution.utcExecutionTimestamp,
          singleRunOnly: true,
          executionCount: 1,
          unknownStateCheckMode: 'original_run_id_only',
          recoveryOutcome:
            dstResolution.dstTransitionKind === 'fall_back_repeat'
              ? 'deduped_fall_back_once'
              : 'executed_once',
          updatedAt: nowIso,
        });

        this.checkpoints.set(runMapKey, {
          checkpoint,
          dstResolution,
          winnerDeviceId: null,
          artifact: queryResult.artifact,
          batchKey,
          closed: true,
        });
        this.bumpTenantVersion(input.tenantId);

        return {
          checkpoint,
          dstResolution,
          actionOutcome: 'returned_original_artifact_zero_inference',
          firstOccurrenceOnly: true,
          executedByThisCall: false,
          deduplicated: true,
          winnerDeviceId: null,
          dispatchedNewRun: false,
          inferenceCallsMade: 0,
          queriedOriginalRunId: input.originalRunId,
          returnedOriginalArtifact: true,
          artifact: queryResult.artifact,
          notificationRedelivered: notif.redelivered,
          notificationDeduplicated: notif.deduplicated,
          reopenedHistoricalBatch: false,
          errorCode: null,
        };
      }

      const checkpoint = DstSafeMissedRunCheckpointSchema.parse({
        checkpointId,
        tenantId: input.tenantId,
        jobId: input.jobId,
        originalRunId: input.originalRunId,
        timezone: input.timezone,
        scheduledLocalWallClock: input.scheduledLocalWallClock,
        dstTransitionKind: dstResolution.dstTransitionKind,
        utcExecutionTimestamp: dstResolution.utcExecutionTimestamp,
        singleRunOnly: true,
        executionCount: 0,
        unknownStateCheckMode: 'original_run_id_only',
        recoveryOutcome: 'checked_original_id_pending',
        updatedAt: nowIso,
      });

      this.checkpoints.set(runMapKey, {
        checkpoint,
        dstResolution,
        winnerDeviceId: null,
        artifact: null,
        batchKey,
        closed: false,
      });
      this.bumpTenantVersion(input.tenantId);

      return {
        checkpoint,
        dstResolution,
        actionOutcome: 'checked_original_id_pending',
        firstOccurrenceOnly: true,
        executedByThisCall: false,
        deduplicated: false,
        winnerDeviceId: null,
        dispatchedNewRun: false,
        inferenceCallsMade: 0,
        queriedOriginalRunId: input.originalRunId,
        returnedOriginalArtifact: false,
        artifact: null,
        notificationRedelivered: false,
        notificationDeduplicated: false,
        reopenedHistoricalBatch: false,
        errorCode: null,
      };
    }

    // Step 6: Confirmed missed run with user choosing to skip
    if (input.decision === 'skip') {
      const checkpoint = DstSafeMissedRunCheckpointSchema.parse({
        checkpointId,
        tenantId: input.tenantId,
        jobId: input.jobId,
        originalRunId: input.originalRunId,
        timezone: input.timezone,
        scheduledLocalWallClock: input.scheduledLocalWallClock,
        dstTransitionKind: dstResolution.dstTransitionKind,
        utcExecutionTimestamp: dstResolution.utcExecutionTimestamp,
        singleRunOnly: true,
        executionCount: 0,
        unknownStateCheckMode: 'original_run_id_only',
        recoveryOutcome: 'checked_original_id_pending',
        updatedAt: nowIso,
      });

      this.checkpoints.set(runMapKey, {
        checkpoint,
        dstResolution,
        winnerDeviceId: null,
        artifact: null,
        batchKey,
        closed: true,
      });
      this.closedBatches.set(
        this.batchMapKey(input.tenantId, input.jobId, batchKey),
        {
          tenantId: input.tenantId,
          jobId: input.jobId,
          batchKey,
          originalRunId: input.originalRunId,
          closedUnderTimezone: input.timezone,
          scheduledLocalWallClock: input.scheduledLocalWallClock,
          closedAt: nowIso,
          finalStatus: 'closed_skipped',
        },
      );
      this.bumpTenantVersion(input.tenantId);

      return {
        checkpoint,
        dstResolution,
        actionOutcome: 'skipped_by_user',
        firstOccurrenceOnly: true,
        executedByThisCall: false,
        deduplicated: false,
        winnerDeviceId: null,
        dispatchedNewRun: false,
        inferenceCallsMade: 0,
        queriedOriginalRunId: null,
        returnedOriginalArtifact: false,
        artifact: null,
        notificationRedelivered: false,
        notificationDeduplicated: false,
        reopenedHistoricalBatch: false,
        errorCode: null,
      };
    }

    // Step 7: D1a Host Continuity dependency check — honest offline if sole host offline
    if (
      hooks?.hostContinuity &&
      (hooks.hostContinuity.status === HOST_OFFLINE_UNAVAILABLE ||
        !hooks.hostContinuity.continuityVerified)
    ) {
      const checkpoint = DstSafeMissedRunCheckpointSchema.parse({
        checkpointId,
        tenantId: input.tenantId,
        jobId: input.jobId,
        originalRunId: input.originalRunId,
        timezone: input.timezone,
        scheduledLocalWallClock: input.scheduledLocalWallClock,
        dstTransitionKind: dstResolution.dstTransitionKind,
        utcExecutionTimestamp: dstResolution.utcExecutionTimestamp,
        singleRunOnly: true,
        executionCount: 0,
        unknownStateCheckMode: 'original_run_id_only',
        recoveryOutcome: 'checked_original_id_pending',
        updatedAt: nowIso,
      });

      return {
        checkpoint,
        dstResolution,
        actionOutcome: HOST_OFFLINE_UNAVAILABLE,
        firstOccurrenceOnly: true,
        executedByThisCall: false,
        deduplicated: false,
        winnerDeviceId: null,
        dispatchedNewRun: false,
        inferenceCallsMade: 0,
        queriedOriginalRunId: null,
        returnedOriginalArtifact: false,
        artifact: null,
        notificationRedelivered: false,
        notificationDeduplicated: false,
        reopenedHistoricalBatch: false,
        errorCode: HOST_OFFLINE_UNAVAILABLE,
      };
    }

    // Step 8: Explicit re-authorization required before executing a confirmed missed run once
    if (!input.reauthorization) {
      throw new MissedRunRecoveryError({
        code: 'REAUTHORIZATION_REQUIRED',
        httpStatus: 409,
        message:
          'Confirmed missed-run recovery requires explicit reauthorization (actorId + authorizedAt)',
      });
    }

    // Step 9: SYNCHRONOUS ATOMIC CHECKPOINT DEDUP (Dual-Device Race & Fall-Back Repeat)
    // All map reads & reservation writes happen synchronously BEFORE any `await`.
    const existingBySlotRunId = this.slotToOriginalRunId.get(slotMapKey);
    const existingStored =
      this.checkpoints.get(runMapKey) ??
      (existingBySlotRunId
        ? this.checkpoints.get(this.runKey(input.tenantId, existingBySlotRunId))
        : undefined);

    if (existingStored && existingStored.checkpoint.executionCount >= 1) {
      const notif = await this.maybeRedeliverNotification({
        tenantId: input.tenantId,
        originalRunId: existingStored.checkpoint.originalRunId,
        redeliverNotification: input.redeliverNotification,
        notificationDedupKey: input.notificationDedupKey,
        artifactId: existingStored.artifact?.artifactId ?? null,
        hooks,
      });

      return {
        checkpoint: existingStored.checkpoint,
        dstResolution: existingStored.dstResolution,
        actionOutcome:
          dstResolution.dstTransitionKind === 'fall_back_repeat'
            ? 'deduped_fall_back_once'
            : 'deduped_concurrent_or_replay',
        firstOccurrenceOnly: true,
        executedByThisCall: false,
        deduplicated: true,
        winnerDeviceId: existingStored.winnerDeviceId,
        dispatchedNewRun: false,
        inferenceCallsMade: 0,
        queriedOriginalRunId: existingStored.checkpoint.originalRunId,
        returnedOriginalArtifact: existingStored.artifact !== null,
        artifact: existingStored.artifact,
        notificationRedelivered: notif.redelivered,
        notificationDeduplicated: notif.deduplicated,
        reopenedHistoricalBatch: false,
        errorCode: null,
      };
    }

    // Check synchronous in-flight lock (keyed by both runKey and slotMapKey)
    const activeInFlight =
      this.inFlightClaims.get(runMapKey) ??
      this.inFlightClaims.get(slotMapKey);
    if (activeInFlight) {
      const winnerResult = await activeInFlight.promise;
      const notif = await this.maybeRedeliverNotification({
        tenantId: input.tenantId,
        originalRunId: winnerResult.checkpoint.originalRunId,
        redeliverNotification: input.redeliverNotification,
        notificationDedupKey: input.notificationDedupKey,
        artifactId: winnerResult.artifact?.artifactId ?? null,
        hooks,
      });

      return {
        ...winnerResult,
        actionOutcome:
          dstResolution.dstTransitionKind === 'fall_back_repeat'
            ? 'deduped_fall_back_once'
            : 'deduped_concurrent_or_replay',
        executedByThisCall: false,
        deduplicated: true,
        winnerDeviceId: activeInFlight.claimerDeviceId,
        dispatchedNewRun: false,
        inferenceCallsMade: 0,
        notificationRedelivered: notif.redelivered,
        notificationDeduplicated: notif.deduplicated,
        reopenedHistoricalBatch: false,
      };
    }

    // Explicit fall-back second occurrence probe (`fallBackOccurrenceIndex === 2`)
    // without prior execution still enforces firstOccurrenceOnly=true by anchoring to
    // candidateUtcTimestamps[0] and recording deduped_fall_back_once with executionCount=1
    // (or if already executed on occurrence 1, it was caught above with 0 new runs).
    const winnerDeviceId = input.triggerDeviceId;

    // The hook can reenter or throw before returning its promise.
    const { promise, resolve, reject } = Promise.withResolvers<MissedRunRecoveryResult>();
    const claim: InFlightClaim = { claimerDeviceId: winnerDeviceId, promise };
    this.inFlightClaims.set(runMapKey, claim);
    this.inFlightClaims.set(slotMapKey, claim);

    void (async (): Promise<MissedRunRecoveryResult> => {
      try {
        const utcExecutionTimestamp = dstResolution.utcExecutionTimestamp!;
        let artifact: ExistingArtifactReference | null = null;
        let inferenceCallsMade = 1;

        if (hooks?.executeRecoveryRun) {
          const execOut = await hooks.executeRecoveryRun({
            tenantId: input.tenantId,
            jobId: input.jobId,
            originalRunId: input.originalRunId,
            utcExecutionTimestamp,
            triggerDeviceId: input.triggerDeviceId,
            triggerDeviceKind: input.triggerDeviceKind,
          });
          artifact = execOut.artifact ?? null;
          inferenceCallsMade = execOut.inferenceCallsMade ?? 1;
        }

        const recoveryOutcome =
          dstResolution.dstTransitionKind === 'fall_back_repeat'
            ? 'deduped_fall_back_once'
            : 'executed_once';

        const checkpoint = DstSafeMissedRunCheckpointSchema.parse({
          checkpointId,
          tenantId: input.tenantId,
          jobId: input.jobId,
          originalRunId: input.originalRunId,
          timezone: input.timezone,
          scheduledLocalWallClock: input.scheduledLocalWallClock,
          dstTransitionKind: dstResolution.dstTransitionKind,
          utcExecutionTimestamp,
          singleRunOnly: true,
          executionCount: 1,
          unknownStateCheckMode: 'original_run_id_only',
          recoveryOutcome,
          updatedAt: nowIso,
        });

        this.checkpoints.set(runMapKey, {
          checkpoint,
          dstResolution,
          winnerDeviceId,
          artifact,
          batchKey,
          closed: true,
        });
        this.slotToOriginalRunId.set(slotMapKey, input.originalRunId);
        this.closedBatches.set(
          this.batchMapKey(input.tenantId, input.jobId, batchKey),
          {
            tenantId: input.tenantId,
            jobId: input.jobId,
            batchKey,
            originalRunId: input.originalRunId,
            closedUnderTimezone: input.timezone,
            scheduledLocalWallClock: input.scheduledLocalWallClock,
            closedAt: nowIso,
            finalStatus: 'closed_executed',
          },
        );
        this.bumpTenantVersion(input.tenantId);

        const notif = await this.maybeRedeliverNotification({
          tenantId: input.tenantId,
          originalRunId: input.originalRunId,
          redeliverNotification: input.redeliverNotification,
          notificationDedupKey: input.notificationDedupKey,
          artifactId: artifact?.artifactId ?? null,
          hooks,
        });

        return {
          checkpoint,
          dstResolution,
          actionOutcome: recoveryOutcome,
          firstOccurrenceOnly: true,
          executedByThisCall: true,
          deduplicated: false,
          winnerDeviceId,
          dispatchedNewRun: true,
          inferenceCallsMade,
          queriedOriginalRunId: null,
          returnedOriginalArtifact: false,
          artifact,
          notificationRedelivered: notif.redelivered,
          notificationDeduplicated: notif.deduplicated,
          reopenedHistoricalBatch: false,
          errorCode: null,
        };
      } finally {
        if (this.inFlightClaims.get(runMapKey) === claim) {
          this.inFlightClaims.delete(runMapKey);
        }
        if (this.inFlightClaims.get(slotMapKey) === claim) {
          this.inFlightClaims.delete(slotMapKey);
        }
      }
    })().then(resolve, reject);

    return promise;
  }

  reset(): void {
    this.checkpoints.clear();
    this.slotToOriginalRunId.clear();
    this.inFlightClaims.clear();
    this.closedBatches.clear();
    this.timezonePolicies.clear();
    this.deliveredNotifications.clear();
    this.tenantVersions.clear();
  }
}

declare global {
  var __opcorbitMissedRunRecoveryEngine: MissedRunRecoveryEngine | undefined;
}

export function getMissedRunRecoveryEngine(): MissedRunRecoveryEngine {
  if (!globalThis.__opcorbitMissedRunRecoveryEngine) {
    globalThis.__opcorbitMissedRunRecoveryEngine =
      new MissedRunRecoveryEngine();
  }
  return globalThis.__opcorbitMissedRunRecoveryEngine;
}

export function resetMissedRunRecoveryEngine(): MissedRunRecoveryEngine {
  const engine = new MissedRunRecoveryEngine();
  globalThis.__opcorbitMissedRunRecoveryEngine = engine;
  return engine;
}
