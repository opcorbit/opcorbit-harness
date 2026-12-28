import {
  LEFT_SIDEBAR_MAX_WIDTH_PX,
  LEFT_SIDEBAR_MIN_WIDTH_PX,
  QUOTA_AMBER_THRESHOLD_PCT,
  QUOTA_RED_THRESHOLD_PCT,
  QUOTA_VELOCITY_AMBER_PP,
  QUOTA_VELOCITY_RED_PP,
} from '../constants';
import type {
  DecisionApprovalState,
  DecisionPersistenceReceipt,
  DecisionRiskLevel,
  DecisionSubmitResult,
  QuotaBucketItem,
  QueuedTurnItem,
  TrafficLightLevel,
} from '../types';

/**
 * Validates that a server persistence receipt is authentic and complete before
 * any UI badge may display `approved_persisted` (green).
 */
export function isValidPersistenceReceipt(
  receipt: DecisionPersistenceReceipt | null | undefined,
): receipt is DecisionPersistenceReceipt {
  if (!receipt || typeof receipt !== 'object') return false;
  if (receipt.serverVerified !== true) return false;
  if (
    typeof receipt.receiptId !== 'string' ||
    receipt.receiptId.trim().length < 3
  ) {
    return false;
  }
  if (
    typeof receipt.persistedAt !== 'string' ||
    Number.isNaN(Date.parse(receipt.persistedAt))
  ) {
    return false;
  }
  if (
    typeof receipt.httpStatus === 'number' &&
    (receipt.httpStatus < 200 || receipt.httpStatus >= 300)
  ) {
    return false;
  }
  return true;
}

/**
 * Enforces the anti-fake-green invariant:
 * - `revoked` always dominates and disables submission.
 * - `approved_persisted` is ONLY allowed when backed by a valid server receipt;
 *   if a caller supplies `approved_persisted` without a valid receipt, downgrade to
 *   `pending_verify` so green can never appear without verified persistence.
 */
export function resolveDecisionVisualState(
  state: DecisionApprovalState,
  receipt: DecisionPersistenceReceipt | null | undefined,
): DecisionApprovalState {
  if (state === 'revoked') return 'revoked';
  if (state === 'approved_persisted') {
    return isValidPersistenceReceipt(receipt)
      ? 'approved_persisted'
      : 'pending_verify';
  }
  return state;
}

export interface EvaluatedDecisionSubmission {
  nextState: DecisionApprovalState;
  receipt: DecisionPersistenceReceipt | null;
  errorMessage: string | null;
  revokedReason: string | null;
  shouldNotifyRevocation: boolean;
}

/**
 * Deterministically evaluates a server response from `adapter.submitDecision`.
 * Never turns green on HTTP 401/409/4xx/5xx, rejected promises, or missing receipt.
 */
export function evaluateDecisionSubmitResult(
  result: DecisionSubmitResult | null | undefined,
): EvaluatedDecisionSubmission {
  if (!result || typeof result !== 'object') {
    return {
      nextState: 'read',
      receipt: null,
      errorMessage: '服务端未返回有效响应，审批未落库（禁止标记为已批准）。',
      revokedReason: null,
      shouldNotifyRevocation: false,
    };
  }

  if (!result.ok) {
    const isRevoked =
      result.revoked === true ||
      result.httpStatus === 401 ||
      result.code === 'UNAUTHENTICATED_CLEAR_SCREEN' ||
      result.code === 'CONTROL_EPOCH_STALE' ||
      result.code === 'REVOKED';

    if (isRevoked) {
      const reason =
        result.revokedReason ||
        result.message ||
        '会话或授权已撤权失效（HTTP 401 / 控制纪元变更）。';
      return {
        nextState: 'revoked',
        receipt: null,
        errorMessage: reason,
        revokedReason: reason,
        shouldNotifyRevocation: true,
      };
    }

    if (result.httpStatus === 409) {
      return {
        nextState: 'read',
        receipt: null,
        errorMessage:
          result.message ||
          '审批版本冲突或状态已变更（HTTP 409），服务端未落库，请刷新后重核。',
        revokedReason: null,
        shouldNotifyRevocation: false,
      };
    }

    return {
      nextState: 'read',
      receipt: null,
      errorMessage:
        result.message || '服务端拒绝或未能持久化审批，状态保持未批准。',
      revokedReason: null,
      shouldNotifyRevocation: false,
    };
  }

  if (
    result.state !== 'approved_persisted' ||
    !isValidPersistenceReceipt(result.receipt)
  ) {
    return {
      nextState: 'read',
      receipt: null,
      errorMessage:
        '服务端响应缺少合法持久化回执（receiptId / persistedAt / serverVerified），严禁标记为已落库批准。',
      revokedReason: null,
      shouldNotifyRevocation: false,
    };
  }

  return {
    nextState: 'approved_persisted',
    receipt: result.receipt,
    errorMessage: null,
    revokedReason: null,
    shouldNotifyRevocation: false,
  };
}

/** High/critical risk actions MUST hide default recommendations. */
export function isHighRiskDecision(riskLevel: DecisionRiskLevel): boolean {
  return riskLevel === 'high' || riskLevel === 'critical';
}

export function clampLeftSidebarWidth(widthPx: number): number {
  if (!Number.isFinite(widthPx)) return LEFT_SIDEBAR_MIN_WIDTH_PX;
  return Math.min(
    LEFT_SIDEBAR_MAX_WIDTH_PX,
    Math.max(LEFT_SIDEBAR_MIN_WIDTH_PX, Math.round(widthPx)),
  );
}

const TRAFFIC_LIGHT_SEVERITY: Record<TrafficLightLevel, number> = {
  green: 0,
  amber: 1,
  red: 2,
};

function maxTrafficLight(
  a: TrafficLightLevel,
  b: TrafficLightLevel,
): TrafficLightLevel {
  return TRAFFIC_LIGHT_SEVERITY[a] >= TRAFFIC_LIGHT_SEVERITY[b] ? a : b;
}

/**
 * Evaluates deterministic green / amber / red traffic-light state for a quota bucket.
 * Primary criteria are `usedPercent` (>=90% red, >=75% amber) and `velocityExcessPp`
 * (>=+15pp red, >=+10pp amber). `bucket.status` may ONLY escalate severity and can
 * NEVER downgrade a red/amber reading to green.
 */
export function evaluateQuotaTrafficLight(
  bucket: Pick<QuotaBucketItem, 'usedPercent' | 'velocityExcessPp' | 'status'>,
): TrafficLightLevel {
  const pct = Number.isFinite(bucket.usedPercent) ? bucket.usedPercent : 100;
  let derived: TrafficLightLevel = 'green';
  if (pct >= QUOTA_RED_THRESHOLD_PCT) {
    derived = 'red';
  } else if (pct >= QUOTA_AMBER_THRESHOLD_PCT) {
    derived = 'amber';
  }

  if (
    typeof bucket.velocityExcessPp === 'number' &&
    Number.isFinite(bucket.velocityExcessPp)
  ) {
    if (bucket.velocityExcessPp >= QUOTA_VELOCITY_RED_PP) {
      derived = maxTrafficLight(derived, 'red');
    } else if (bucket.velocityExcessPp >= QUOTA_VELOCITY_AMBER_PP) {
      derived = maxTrafficLight(derived, 'amber');
    }
  }

  if (bucket.status) {
    return maxTrafficLight(derived, bucket.status);
  }
  return derived;
}

/** Pure FIFO queue helpers for QueuedComposer. */
export function enqueueTurnItem(
  queue: readonly QueuedTurnItem[],
  item: QueuedTurnItem,
): QueuedTurnItem[] {
  return [...queue, item];
}

export function dequeueTurnItem(queue: readonly QueuedTurnItem[]): {
  next: QueuedTurnItem | null;
  remaining: QueuedTurnItem[];
} {
  if (queue.length === 0) {
    return { next: null, remaining: [] };
  }
  const [first, ...rest] = queue;
  return { next: first ?? null, remaining: rest };
}

export function cancelQueuedTurnItem(
  queue: readonly QueuedTurnItem[],
  queueId: string,
): QueuedTurnItem[] {
  return queue.filter((item) => item.queueId !== queueId);
}
