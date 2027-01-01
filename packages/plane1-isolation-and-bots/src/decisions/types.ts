export type DecisionCardStatus =
  | 'read'
  | 'pending_verify'
  | 'approved_persisted'
  | 'rejected'
  | 'revoked';

export type DecisionRiskLevel = 'standard' | 'high_irreversible';

export interface DecisionCard {
  id: string;
  runId: string | null;
  taskId: string | null;
  botId: string;
  title: string;
  summary: string;
  riskLevel: DecisionRiskLevel;
  unresolvedP0Count?: number;
  requiresDoubleConfirm: boolean;
  expectedConfirmPhrase: string | null;
  status: DecisionCardStatus;
  isRead: boolean;
  readAt: string | null;
  readBy: string | null;
  version: number;
  policyEpoch: number;
  controlEpoch: number;
  serverReceiptId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  firstConfirmTokenSha256: string | null;
  firstConfirmedAt: string | null;
  secondConfirmPhrase: string | null;
  secondConfirmedAt: string | null;
  revokedAt: string | null;
  revocationReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDecisionCardInput {
  id?: string;
  runId?: string | null;
  taskId?: string | null;
  botId: string;
  title: string;
  summary: string;
  riskLevel?: DecisionRiskLevel;
  /** Outstanding P0 findings recorded by the review that created this card. */
  unresolvedP0Count?: number;
  requiresDoubleConfirm?: boolean;
  confirmPhrase?: string;
}

export interface MarkReadInput {
  cardId: string;
  actorId: string;
}

export interface DoubleConfirmChallenge {
  cardId: string;
  firstConfirmToken: string;
  expectedConfirmPhrase: string;
  firstConfirmedAt: string;
}

export interface SubmitDecisionInput {
  cardId: string;
  action: 'approve' | 'reject';
  actorId: string;
  expectedVersion: number;
  expectedPolicyEpoch: number;
  doubleConfirm?: {
    firstConfirmToken: string;
    secondConfirmPhrase: string;
  };
}

export interface SubmitDecisionResult {
  card: DecisionCard;
  serverReceiptId: string;
}

export interface RevokeDecisionCardInput {
  cardId: string;
  actorId: string;
  reason: string;
}
