export const PLANE1 = 'plane1' as const;

export type AutomationPlane = typeof PLANE1;
export type OwnerPlane = 'legacy_orca' | 'ooh_plane1';
export type MisfirePolicy = 'coalesce_once' | 'skip';

export type RunTriggerSource =
  | 'cron'
  | 'one_shot'
  | 'wake_catchup'
  | 'github_webhook'
  | 'alert_webhook'
  | 'manual_replay';

export type RunStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'failed_expired'
  | 'skipped_legacy_owner'
  | 'rejected_duplicate'
  | 'rejected_lease_conflict'
  | 'rejected_cross_plane';

export class CrossPlaneViolationError extends Error {
  readonly code = 'CROSS_PLANE_FORBIDDEN' as const;
  readonly receivedPlane: unknown;

  constructor(receivedPlane: unknown, context?: string) {
    super(
      `Cross-plane access denied${context ? ` (${context})` : ''}: expected "${PLANE1}", received ${JSON.stringify(receivedPlane)}`,
    );
    this.name = 'CrossPlaneViolationError';
    this.receivedPlane = receivedPlane;
  }
}

export class CutoverApprovalRequiredError extends Error {
  readonly code = 'CUTOVER_APPROVAL_REQUIRED' as const;
  readonly jobId: string;

  constructor(jobId: string, detail: string) {
    super(`Cutover to ooh_plane1 denied for job "${jobId}": ${detail}`);
    this.name = 'CutoverApprovalRequiredError';
    this.jobId = jobId;
  }
}

export class FencingTokenLostError extends Error {
  readonly code = 'FENCING_TOKEN_LOST' as const;
  readonly jobId: string;
  readonly fencingToken: number;

  constructor(jobId: string, fencingToken: number, detail: string) {
    super(
      `Fencing token ${fencingToken} is no longer valid for job "${jobId}": ${detail}`,
    );
    this.name = 'FencingTokenLostError';
    this.jobId = jobId;
    this.fencingToken = fencingToken;
  }
}

export class CronParseError extends Error {
  readonly code = 'CRON_PARSE_ERROR' as const;

  constructor(message: string) {
    super(message);
    this.name = 'CronParseError';
  }
}

export class GatewaySecurityError extends Error {
  readonly code = 'GATEWAY_SECURITY_ERROR' as const;

  constructor(message: string) {
    super(message);
    this.name = 'GatewaySecurityError';
  }
}

export class TemplateSanitizationError extends Error {
  readonly code = 'TEMPLATE_SANITIZATION_ERROR' as const;

  constructor(message: string) {
    super(message);
    this.name = 'TemplateSanitizationError';
  }
}

export function assertPlane1(
  plane: unknown,
  context?: string,
): asserts plane is AutomationPlane {
  if (plane !== PLANE1) {
    throw new CrossPlaneViolationError(plane, context);
  }
}

export interface TimerHandle {
  unref?: () => void;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, delayMs: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, delayMs: number): TimerHandle =>
    globalThis.setTimeout(fn, delayMs),
  clearTimeout: (handle: TimerHandle): void => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

interface VirtualTimerEntry {
  readonly id: number;
  readonly fireAtMs: number;
  readonly fn: () => void;
  cancelled: boolean;
}

/**
 * Deterministic clock for multi-week scheduling simulations and sleep/wake
 * jump testing without wall-clock delays.
 */
export class VirtualClock implements Clock {
  private currentMs: number;
  private nextTimerId = 1;
  private timers: VirtualTimerEntry[] = [];

  constructor(initialTime: number | string | Date) {
    const ms =
      typeof initialTime === 'number'
        ? initialTime
        : initialTime instanceof Date
          ? initialTime.getTime()
          : Date.parse(initialTime);
    if (!Number.isFinite(ms)) {
      throw new Error(`Invalid VirtualClock initial time: ${String(initialTime)}`);
    }
    this.currentMs = ms;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, delayMs: number): TimerHandle {
    const entry: VirtualTimerEntry = {
      id: this.nextTimerId++,
      fireAtMs: this.currentMs + Math.max(0, Math.trunc(delayMs)),
      fn,
      cancelled: false,
    };
    this.timers.push(entry);
    this.timers.sort((a, b) => a.fireAtMs - b.fireAtMs || a.id - b.id);
    return entry as unknown as TimerHandle;
  }

  clearTimeout(handle: TimerHandle): void {
    const entry = handle as unknown as VirtualTimerEntry;
    if (entry && typeof entry === 'object' && 'cancelled' in entry) {
      entry.cancelled = true;
    }
  }

  /**
   * Advances time while firing any pending timers in chronological order.
   */
  advanceBy(deltaMs: number): void {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) {
      throw new Error(`advanceBy requires a non-negative delta, got ${deltaMs}`);
    }
    const targetMs = this.currentMs + deltaMs;
    while (true) {
      this.timers = this.timers.filter((entry) => !entry.cancelled);
      const next = this.timers[0];
      if (!next || next.fireAtMs > targetMs) {
        break;
      }
      this.timers.shift();
      this.currentMs = next.fireAtMs;
      if (!next.cancelled) {
        next.fn();
      }
    }
    this.currentMs = targetMs;
  }

  /**
   * Simulates host sleep/suspension: jumps wall-clock time forward immediately
   * without executing intermediate timer callbacks while asleep. Pending timers
   * whose deadline passed during sleep remain eligible once the host wakes.
   */
  simulateSleep(sleepDurationMs: number): void {
    if (!Number.isFinite(sleepDurationMs) || sleepDurationMs <= 0) {
      throw new Error(
        `simulateSleep requires a positive duration, got ${sleepDurationMs}`,
      );
    }
    this.currentMs += sleepDurationMs;
  }

  /**
   * Fires any pending timers that became overdue after sleep without advancing
   * the clock further.
   */
  flushDueTimers(): void {
    while (true) {
      this.timers = this.timers.filter((entry) => !entry.cancelled);
      const next = this.timers[0];
      if (!next || next.fireAtMs > this.currentMs) {
        break;
      }
      this.timers.shift();
      if (!next.cancelled) {
        next.fn();
      }
    }
  }
}
