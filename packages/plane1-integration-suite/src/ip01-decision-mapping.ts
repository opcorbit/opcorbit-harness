import type {
  DecisionCard,
  DecisionIntent,
  SubmitDecisionResult,
} from '../../plane1-isolation-and-bots/src/decisions/index.js';
import type { DecisionPersistenceReceipt } from '../../plane1-cockpit-ui/src/types.js';

type VisibleDecisionState =
  | 'read'
  | 'pending_verify'
  | 'approved_persisted'
  | 'rejected'
  | 'revoked'
  | 'report_adopted'
  | 'report_review_authorized'
  | 'deferred'
  | 'recorded_execution_pending';

type RecordedDecisionState = Exclude<VisibleDecisionState, 'read' | 'pending_verify' | 'revoked'>;

export interface Ip01DecisionProjectionOptions {
  readonly canView?: boolean;
  readonly intent?: DecisionIntent;
  readonly executionRevoked?: boolean;
  /** True only with independently verified evidence of execution for this decision. */
  readonly executionVerified?: boolean;
  readonly adoptionVerified?: boolean;
}

export type Ip01DecisionProjection =
  | {
      readonly state: 'access_lost';
      readonly receipt: null;
      readonly executionPermission: 'hidden';
    }
  | {
      readonly state: VisibleDecisionState;
      readonly receipt: DecisionPersistenceReceipt | null;
      readonly executionPermission: 'none' | 'pending' | 'granted' | 'revoked';
    };

function receiptFor(card: DecisionCard): DecisionPersistenceReceipt | null {
  if (!card.serverReceiptId || card.serverReceiptId.trim().length < 3 ||
      !card.decidedAt || !Number.isFinite(Date.parse(card.decidedAt))) return null;
  return {
    receiptId: card.serverReceiptId,
    persistedAt: card.decidedAt,
    serverVerified: true,
    httpStatus: 200,
    policyEpoch: card.policyEpoch,
    controlEpoch: card.controlEpoch,
    actorId: card.decidedBy ?? undefined,
  };
}

/** The same projection serves submission reconciliation and reopened cards. */
export function projectIp01Decision(
  card: DecisionCard,
  options: Ip01DecisionProjectionOptions = {},
): Ip01DecisionProjection {
  if (options.canView === false) {
    return { state: 'access_lost', receipt: null, executionPermission: 'hidden' };
  }
  const revoked = options.executionRevoked === true || card.status === 'revoked' || Boolean(card.revokedAt);
  const receipt = receiptFor(card);
  if (card.status === 'rejected' || (card.status === 'revoked' && options.intent === 'reject')) {
    return {
      state: receipt ? 'rejected' : 'pending_verify',
      receipt,
      executionPermission: revoked ? 'revoked' : 'none',
    };
  }
  if (receipt && (card.status === 'approved_persisted' || card.status === 'revoked')) {
    if (options.intent === 'adopt_report' && options.adoptionVerified === false) {
      return { state: 'recorded_execution_pending', receipt, executionPermission: 'pending' };
    }
    const finalized = { adopt_report: 'report_adopted', review_report: 'report_review_authorized', defer: 'deferred' } as const;
    if (options.intent === 'adopt_report' || options.intent === 'review_report' || options.intent === 'defer') {
      return {
        state: finalized[options.intent],
        receipt,
        executionPermission: revoked ? 'revoked' : 'none',
      };
    }
  }
  if (revoked) return { state: 'revoked', receipt, executionPermission: 'revoked' };
  if (card.status !== 'approved_persisted') {
    return { state: 'read', receipt: null, executionPermission: 'none' };
  }
  if (!receipt) return { state: 'pending_verify', receipt: null, executionPermission: 'none' };
  return options.executionVerified
    ? { state: 'approved_persisted', receipt, executionPermission: 'granted' }
    : { state: 'recorded_execution_pending', receipt, executionPermission: 'pending' };
}

export type Ip01DecisionSubmitResult =
  | {
      readonly ok: true;
      readonly httpStatus: 200;
      readonly state: RecordedDecisionState;
      readonly receipt: DecisionPersistenceReceipt;
      readonly executionPermission: 'none' | 'pending' | 'granted' | 'revoked';
    }
  | {
      readonly ok: false;
      readonly httpStatus: 403 | 409;
      readonly code: 'ACCESS_LOST' | 'DECISION_REVOKED' | 'DECISION_RECEIPT_UNVERIFIED';
      readonly message: string;
    };

export function mapIp01DecisionSubmit(
  result: SubmitDecisionResult,
  options: Ip01DecisionProjectionOptions = {},
): Ip01DecisionSubmitResult {
  const projection = projectIp01Decision(result.card, options);
  if (projection.state === 'access_lost') {
    return { ok: false, httpStatus: 403, code: 'ACCESS_LOST', message: '查看权限已失效。' };
  }
  if (projection.state === 'revoked') {
    return { ok: false, httpStatus: 409, code: 'DECISION_REVOKED', message: '执行许可已收回。' };
  }
  if (projection.state === 'read' || projection.state === 'pending_verify' ||
      !projection.receipt || projection.receipt.receiptId !== result.serverReceiptId) {
    return { ok: false, httpStatus: 409, code: 'DECISION_RECEIPT_UNVERIFIED', message: '原决定回执待核。' };
  }
  return {
    ok: true,
    httpStatus: 200,
    state: projection.state,
    receipt: projection.receipt,
    executionPermission: projection.executionPermission,
  };
}
