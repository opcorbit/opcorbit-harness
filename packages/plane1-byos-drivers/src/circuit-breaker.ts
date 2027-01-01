import { randomUUID } from 'node:crypto';
import {
  ByosDriverError,
  isByosDriverError,
  redactDriverDiagnostic,
  type ByosDriverErrorCode,
} from './errors';
import type {
  ByosDriverId,
  CircuitBreakerAlert,
  CircuitBreakerFallbackDecision,
  CircuitBreakerState,
  ContractFailureKind,
  DriverCircuitSnapshot,
  FallbackTargetDescriptor,
} from './types';

export const DEFAULT_FALLBACK_TARGETS: Readonly<
  Record<ByosDriverId, FallbackTargetDescriptor>
> = Object.freeze({
  agy: Object.freeze({
    channel: 'byos',
    driverId: 'codex',
    label: 'Codex BYOS 通道或企业 BYOK / N1X（需显式确认再授权）',
  }),
  codex: Object.freeze({
    channel: 'byok',
    label: '企业 BYOK 或 N1X 私有 vLLM 通道（需显式确认再授权）',
  }),
  grok: Object.freeze({
    channel: 'manual_handoff',
    label: '人工确认后切换其他已授权引擎（严禁静默降档或代扣第三方模型）',
  }),
});

export interface ClassifiedContractFailure {
  readonly isContractFailure: boolean;
  readonly failureKind?: ContractFailureKind;
  readonly errorCode?: ByosDriverErrorCode;
}

/**
 * Classifies errors into upstream CLI protocol contract failures vs caller/policy rejections.
 * Policy/auth/whitelist denials (`ERR_GROK_MODEL_FORBIDDEN`, `ERR_CHANNEL_AUTH_REQUIRED`,
 * `ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN`) MUST NOT trip the circuit breaker.
 */
export function classifyContractFailure(error: unknown): ClassifiedContractFailure {
  if (!isByosDriverError(error)) {
    return { isContractFailure: false };
  }

  switch (error.code) {
    case 'ERR_PROTOCOL_MALFORMED_JSON':
      return {
        isContractFailure: true,
        failureKind: 'malformed_json',
        errorCode: error.code,
      };
    case 'ERR_PROTOCOL_UNKNOWN_EVENT':
      return {
        isContractFailure: true,
        failureKind: 'unknown_event_schema',
        errorCode: error.code,
      };
    case 'ERR_PROTOCOL_VERSION_DRIFT':
      return {
        isContractFailure: true,
        failureKind: 'protocol_version_drift',
        errorCode: error.code,
      };
    case 'ERR_PROTOCOL_INCOMPLETE_STREAM':
      return {
        isContractFailure: true,
        failureKind: 'incomplete_stream',
        errorCode: error.code,
      };
    case 'ERR_PROTOCOL_CONTRADICTORY_TERMINAL':
      return {
        isContractFailure: true,
        failureKind: 'contradictory_terminal',
        errorCode: error.code,
      };
    case 'ERR_PROTOCOL_LINE_LIMIT_EXCEEDED':
      return {
        isContractFailure: true,
        failureKind: 'line_limit_exceeded',
        errorCode: error.code,
      };
    case 'ERR_PROCESS_NON_ZERO_EXIT':
      return {
        isContractFailure: true,
        failureKind: 'non_zero_exit',
        errorCode: error.code,
      };
    case 'ERR_PROCESS_TIMEOUT':
      return {
        isContractFailure: true,
        failureKind: 'timeout',
        errorCode: error.code,
      };
    case 'ERR_CLI_VERSION_UNSUPPORTED':
      return {
        isContractFailure: true,
        failureKind: 'unsupported_cli_version',
        errorCode: error.code,
      };
    default:
      return { isContractFailure: false };
  }
}

/**
 * Hard anti-silent-downgrade invariant check: every fallback decision MUST carry
 * non-empty `fallbackReason`, non-empty `explicitDowngradeNotice`, and
 * `silentDowngradeForbidden === true`.
 */
export function assertExplicitFallbackNotice(
  decision: Partial<CircuitBreakerFallbackDecision> | null | undefined,
): asserts decision is CircuitBreakerFallbackDecision {
  if (
    !decision ||
    decision.silentDowngradeForbidden !== true ||
    decision.requiresExplicitConfirmation !== true ||
    typeof decision.fallbackReason !== 'string' ||
    decision.fallbackReason.trim().length === 0 ||
    typeof decision.explicitDowngradeNotice !== 'string' ||
    decision.explicitDowngradeNotice.trim().length === 0
  ) {
    throw new ByosDriverError(
      'ERR_SILENT_DOWNGRADE_FORBIDDEN',
      'Silent downgrade is strictly forbidden: fallback decision MUST include explicit fallbackReason and explicitDowngradeNotice',
      {
        driverId: decision?.driverId,
        httpStatus: 403,
      },
    );
  }
}

export interface DriverCircuitBreakerOptions {
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  readonly tripImmediatelyOnVersionDrift?: boolean;
  readonly fallbackTargets?: Partial<
    Record<ByosDriverId, FallbackTargetDescriptor>
  >;
  readonly now?: () => number;
  readonly onAlert?: (alert: CircuitBreakerAlert) => void;
  readonly maxAlertHistory?: number;
}

interface MutableDriverState {
  generation: symbol;
  state: CircuitBreakerState;
  consecutiveFailures: number;
  totalFailures: number;
  totalTrips: number;
  lastFailureAtMs: number | null;
  lastFailureKind: ContractFailureKind | null;
  lastErrorCode: ByosDriverErrorCode | null;
  openedAtMs: number | null;
  cooldownUntilMs: number | null;
  lastFallbackDecision: CircuitBreakerFallbackDecision | null;
}

const ALL_DRIVER_IDS: readonly ByosDriverId[] = ['agy', 'codex', 'grok'];

/**
 * R1-07: Upstream CLI Protocol Contract Circuit Breaker.
 *
 * Automatically opens on consecutive protocol contract violations (or immediately on
 * unsupported CLI version / protocol version drift), emits a structured critical alert,
 * and produces an explicit non-silent fallback decision carrying mandatory
 * `fallbackReason` and `explicitDowngradeNotice`.
 */
export class DriverCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly tripImmediatelyOnVersionDrift: boolean;
  private readonly fallbackTargets: Record<ByosDriverId, FallbackTargetDescriptor>;
  private readonly now: () => number;
  private readonly onAlert?: (alert: CircuitBreakerAlert) => void;
  private readonly maxAlertHistory: number;
  private readonly states = new Map<ByosDriverId, MutableDriverState>();
  private readonly alerts: CircuitBreakerAlert[] = [];

  constructor(options?: DriverCircuitBreakerOptions) {
    this.failureThreshold = Math.max(1, options?.failureThreshold ?? 3);
    this.cooldownMs = Math.max(100, options?.cooldownMs ?? 60_000);
    this.tripImmediatelyOnVersionDrift =
      options?.tripImmediatelyOnVersionDrift ?? true;
    this.fallbackTargets = {
      agy: options?.fallbackTargets?.agy ?? DEFAULT_FALLBACK_TARGETS.agy,
      codex: options?.fallbackTargets?.codex ?? DEFAULT_FALLBACK_TARGETS.codex,
      grok: options?.fallbackTargets?.grok ?? DEFAULT_FALLBACK_TARGETS.grok,
    };
    this.now = options?.now ?? (() => Date.now());
    this.onAlert = options?.onAlert;
    this.maxAlertHistory = options?.maxAlertHistory ?? 200;

    for (const id of ALL_DRIVER_IDS) {
      this.states.set(id, this.createInitialState());
    }
  }

  private createInitialState(): MutableDriverState {
    return {
      generation: Symbol(),
      state: 'closed',
      consecutiveFailures: 0,
      totalFailures: 0,
      totalTrips: 0,
      lastFailureAtMs: null,
      lastFailureKind: null,
      lastErrorCode: null,
      openedAtMs: null,
      cooldownUntilMs: null,
      lastFallbackDecision: null,
    };
  }

  private getMutable(driverId: ByosDriverId): MutableDriverState {
    let entry = this.states.get(driverId);
    if (!entry) {
      entry = this.createInitialState();
      this.states.set(driverId, entry);
    }
    return entry;
  }

  canExecute(
    driverId: ByosDriverId,
    generation?: symbol,
  ):
    | { readonly allowed: true; readonly state: 'closed' | 'half_open'; readonly generation: symbol }
    | {
        readonly allowed: false;
        readonly state: 'open';
        readonly decision: CircuitBreakerFallbackDecision;
      } {
    const entry = this.getMutable(driverId);
    const nowMs = this.now();

    if (entry.state === 'closed' && (generation === undefined || generation === entry.generation)) {
      return { allowed: true, state: 'closed', generation: entry.generation };
    }
    if (entry.state === 'half_open' && generation === entry.generation) {
      return { allowed: true, state: 'half_open', generation };
    }
    if (
      generation === undefined && entry.state === 'open' &&
      entry.cooldownUntilMs !== null && nowMs >= entry.cooldownUntilMs
    ) {
      entry.state = 'half_open';
      return { allowed: true, state: 'half_open', generation: entry.generation };
    }

    const decision = entry.lastFallbackDecision ?? this.buildFallbackDecision(
      driverId,
      entry,
      entry.lastFailureKind ?? 'malformed_json',
      entry.lastErrorCode ?? 'ERR_CIRCUIT_BREAKER_OPEN',
      'Driver circuit breaker is open',
      nowMs,
    );
    assertExplicitFallbackNotice(decision);
    return { allowed: false, state: 'open', decision };
  }

  isCurrentExecution(driverId: ByosDriverId, generation: symbol): boolean {
    return this.getMutable(driverId).generation === generation;
  }

  releaseHalfOpenProbe(driverId: ByosDriverId, generation: symbol): void {
    const entry = this.getMutable(driverId);
    if (entry.state === 'half_open' && entry.generation === generation) {
      entry.state = 'open';
      entry.generation = Symbol();
    }
  }

  recordSuccess(driverId: ByosDriverId): void {
    const entry = this.getMutable(driverId);
    entry.state = 'closed';
    entry.consecutiveFailures = 0;
    entry.openedAtMs = null;
    entry.cooldownUntilMs = null;
  }

  recordFailure(
    driverId: ByosDriverId,
    params: {
      readonly failureKind: ContractFailureKind;
      readonly errorCode: ByosDriverErrorCode;
      readonly detail?: string;
    },
  ): {
    readonly tripped: boolean;
    readonly state: CircuitBreakerState;
    readonly fallbackDecision: CircuitBreakerFallbackDecision | null;
  } {
    const entry = this.getMutable(driverId);
    const nowMs = this.now();

    entry.consecutiveFailures += 1;
    entry.totalFailures += 1;
    entry.lastFailureAtMs = nowMs;
    entry.lastFailureKind = params.failureKind;
    entry.lastErrorCode = params.errorCode;

    const immediateFatalDrift =
      this.tripImmediatelyOnVersionDrift &&
      (params.failureKind === 'protocol_version_drift' ||
        params.failureKind === 'unsupported_cli_version');

    const shouldTrip =
      entry.state === 'half_open' ||
      immediateFatalDrift ||
      entry.consecutiveFailures >= this.failureThreshold;

    if (!shouldTrip) {
      return {
        tripped: false,
        state: entry.state,
        fallbackDecision: null,
      };
    }

    entry.state = 'open';
    entry.generation = Symbol();
    entry.totalTrips += 1;
    entry.openedAtMs = nowMs;
    entry.cooldownUntilMs = nowMs + this.cooldownMs;

    const decision = this.buildFallbackDecision(
      driverId,
      entry,
      params.failureKind,
      params.errorCode,
      params.detail === undefined ? undefined : redactDriverDiagnostic(params.detail),
      nowMs,
    );
    assertExplicitFallbackNotice(decision);
    entry.lastFallbackDecision = decision;

    this.alerts.push(decision.alert);
    if (this.alerts.length > this.maxAlertHistory) {
      this.alerts.shift();
    }
    try {
      void Promise.resolve(this.onAlert?.(decision.alert)).catch(() => {});
    } catch {
      // Alert delivery is best-effort. The committed trip still requires explicit fallback.
    }

    return {
      tripped: true,
      state: 'open',
      fallbackDecision: decision,
    };
  }

  getSnapshot(driverId: ByosDriverId): DriverCircuitSnapshot {
    const entry = this.getMutable(driverId);
    const nowMs = this.now();
    const effectiveState: CircuitBreakerState =
      entry.state === 'open' &&
      entry.cooldownUntilMs !== null &&
      nowMs >= entry.cooldownUntilMs
        ? 'half_open'
        : entry.state;

    return {
      driverId,
      state: effectiveState,
      consecutiveFailures: entry.consecutiveFailures,
      totalFailures: entry.totalFailures,
      totalTrips: entry.totalTrips,
      lastFailureAt:
        entry.lastFailureAtMs !== null
          ? new Date(entry.lastFailureAtMs).toISOString()
          : null,
      lastFailureKind: entry.lastFailureKind,
      lastErrorCode: entry.lastErrorCode,
      openedAt:
        entry.openedAtMs !== null
          ? new Date(entry.openedAtMs).toISOString()
          : null,
      cooldownUntil:
        entry.cooldownUntilMs !== null
          ? new Date(entry.cooldownUntilMs).toISOString()
          : null,
      lastFallbackDecision: entry.lastFallbackDecision,
    };
  }

  getAllSnapshots(): Record<ByosDriverId, DriverCircuitSnapshot> {
    return {
      agy: this.getSnapshot('agy'),
      codex: this.getSnapshot('codex'),
      grok: this.getSnapshot('grok'),
    };
  }

  getAlerts(): readonly CircuitBreakerAlert[] {
    return [...this.alerts];
  }

  reset(driverId?: ByosDriverId): void {
    if (driverId) {
      this.states.set(driverId, this.createInitialState());
      return;
    }
    for (const id of ALL_DRIVER_IDS) {
      this.states.set(id, this.createInitialState());
    }
  }

  private buildFallbackDecision(
    driverId: ByosDriverId,
    entry: MutableDriverState,
    failureKind: ContractFailureKind,
    errorCode: ByosDriverErrorCode,
    detail: string | undefined,
    nowMs: number,
  ): CircuitBreakerFallbackDecision {
    const target = this.fallbackTargets[driverId];
    const trippedAt = new Date(nowMs).toISOString();
    const cooldownUntil = new Date(
      entry.cooldownUntilMs ?? nowMs + this.cooldownMs,
    ).toISOString();

    const fallbackReason = `upstream_cli_contract_break:${driverId}:${failureKind}:${errorCode} (consecutiveFailures=${entry.consecutiveFailures}${detail ? `; ${detail}` : ''})`;
    const explicitDowngradeNotice = `显式熔断回切通知：上游 "${driverId}" CLI 连续触发契约异常（${failureKind} / ${errorCode}，连续 ${entry.consecutiveFailures} 次），已自动熔断并禁止静默降档；请用户显式确认后再回切至 [${target.label}]。`;

    const alert: CircuitBreakerAlert = {
      alertId: `cb_alert_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      severity: 'critical',
      driverId,
      failureKind,
      errorCode,
      consecutiveFailures: entry.consecutiveFailures,
      fallbackTarget: target,
      fallbackReason,
      explicitDowngradeNotice,
      emittedAt: trippedAt,
    };

    return {
      driverId,
      state: 'open',
      trippedAt,
      cooldownUntil,
      consecutiveFailures: entry.consecutiveFailures,
      lastFailureKind: failureKind,
      lastErrorCode: errorCode,
      fallbackTarget: target,
      fallbackReason,
      explicitDowngradeNotice,
      silentDowngradeForbidden: true,
      requiresExplicitConfirmation: true,
      alert,
    };
  }
}
