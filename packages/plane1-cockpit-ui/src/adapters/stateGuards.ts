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
const recordedDecisionStates: readonly DecisionApprovalState[] = [
  'approved_persisted', 'recorded_execution_pending', 'rejected', 'report_adopted', 'report_review_authorized', 'deferred',
];

export function resolveDecisionVisualState(
  state: DecisionApprovalState,
  receipt: DecisionPersistenceReceipt | null | undefined,
): DecisionApprovalState {
  if (recordedDecisionStates.includes(state) && !isValidPersistenceReceipt(receipt)) return 'answer_pending';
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
  if (result?.ok && recordedDecisionStates.includes(result.state) && isValidPersistenceReceipt(result.receipt) &&
      (result.httpStatus === undefined || (result.httpStatus >= 200 && result.httpStatus < 300))) {
    return { nextState: result.state, receipt: result.receipt, errorMessage: null, revokedReason: null, shouldNotifyRevocation: false };
  }
  if (result && !result.ok) {
    if (result.httpStatus === 401 || result.code === 'ACCESS_LOST' || result.code === 'UNAUTHENTICATED_CLEAR_SCREEN') {
      return { nextState: 'access_lost', receipt: null, errorMessage: '查看权限已失效。', revokedReason: null, shouldNotifyRevocation: true };
    }
    if (result.revoked || result.code === 'DECISION_REVOKED' || result.code === 'REVOKED' ||
        result.code === 'CONTROL_EPOCH_STALE' || result.code === 'STALE_CONTROL_EPOCH') {
      const reason = result.revokedReason ?? result.message;
      return { nextState: 'revoked', receipt: null, errorMessage: reason, revokedReason: reason, shouldNotifyRevocation: false };
    }
    if (result.code === 'DECISION_PERMISSION_DENIED' || result.code === 'DOUBLE_CONFIRM_REQUIRED' ||
        result.code === 'CONFLICT_PARAMS_OR_INVALIDATED') {
      return { nextState: 'read', receipt: null, errorMessage: result.message, revokedReason: null, shouldNotifyRevocation: false };
    }
  }
  return {
    nextState: 'answer_pending', receipt: null, errorMessage: '暂未取得可核对的答复，请查询原决定。',
    revokedReason: null, shouldNotifyRevocation: false,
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
