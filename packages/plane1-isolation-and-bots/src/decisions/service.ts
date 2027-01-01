import crypto from 'node:crypto';
import type {
  CreateDecisionCardInput,
  DecisionCard,
  DoubleConfirmChallenge,
  MarkReadInput,
  RevokeDecisionCardInput,
  SubmitDecisionInput,
  SubmitDecisionResult,
} from './types.js';

export class DecisionCardError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DecisionCardError';
    this.code = code;
  }
}

export class OptimisticLockError extends DecisionCardError {
  constructor(cardId: string, expectedVersion: number, actualVersion: number) {
    super(
      'OPTIMISTIC_LOCK_CONFLICT',
      `Version conflict on decision card ${cardId}: expected v${expectedVersion}, actual v${actualVersion}.`,
    );
    this.name = 'OptimisticLockError';
  }
}

export class StalePolicyEpochError extends DecisionCardError {
  constructor(cardId: string, providedEpoch: number, cardEpoch: number, currentEpoch: number) {
    super(
      'STALE_POLICY_EPOCH',
      `Stale policy epoch on decision card ${cardId}: provided=${providedEpoch}, card=${cardEpoch}, current=${currentEpoch}.`,
    );
    this.name = 'StalePolicyEpochError';
  }
}

export class StaleControlEpochError extends DecisionCardError {
  constructor(cardId: string, providedEpoch: number, cardEpoch: number, currentEpoch: number) {
    super(
      'STALE_CONTROL_EPOCH',
      `Stale control epoch on decision card ${cardId}: provided=${providedEpoch}, card=${cardEpoch}, current=${currentEpoch}.`,
    );
    this.name = 'StaleControlEpochError';
  }
}

export class DecisionRevokedError extends DecisionCardError {
  constructor(cardId: string, reason: string | null) {
    super(
      'DECISION_REVOKED',
      `Decision card ${cardId} has been revoked${reason ? `: ${reason}` : ''} and rejects further mutations.`,
    );
    this.name = 'DecisionRevokedError';
  }
}

export class DoubleConfirmRequiredError extends DecisionCardError {
  constructor(cardId: string, detail: string) {
    super('DOUBLE_CONFIRM_REQUIRED', `Double confirmation required on ${cardId}: ${detail}`);
    this.name = 'DoubleConfirmRequiredError';
  }
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export type DecisionIntent = 'approve' | 'reject' | 'review_report' | 'adopt_report' | 'defer';

export function newDecisionAttemptId(): string {
  return `attempt_${crypto.randomUUID()}`;
}

export class DecisionCardService {
  private readonly cards = new Map<string, DecisionCard>();
  private currentPolicyEpoch: number;
  private currentControlEpoch: number;

  constructor(initialPolicyEpoch = 1, initialControlEpoch = 1) {
    if (!Number.isInteger(initialPolicyEpoch) || initialPolicyEpoch < 1) {
      throw new DecisionCardError('INVALID_EPOCH', 'initialPolicyEpoch must be an integer >= 1');
    }
    if (!Number.isInteger(initialControlEpoch) || initialControlEpoch < 1) {
      throw new DecisionCardError('INVALID_EPOCH', 'initialControlEpoch must be an integer >= 1');
    }
    this.currentPolicyEpoch = initialPolicyEpoch;
    this.currentControlEpoch = initialControlEpoch;
  }

  getCurrentPolicyEpoch(): number {
    return this.currentPolicyEpoch;
  }

  getCurrentControlEpoch(): number {
    return this.currentControlEpoch;
  }

  advancePolicyEpoch(nextEpoch: number, _reason: string): number {
    if (!Number.isInteger(nextEpoch) || nextEpoch <= this.currentPolicyEpoch) {
      throw new DecisionCardError(
        'NON_MONOTONIC_EPOCH',
        `nextEpoch (${nextEpoch}) must be strictly greater than currentPolicyEpoch (${this.currentPolicyEpoch}).`,
      );
    }
    this.currentPolicyEpoch = nextEpoch;
    return this.currentPolicyEpoch;
  }

  advanceControlEpoch(nextControlEpoch: number): number {
    if (!Number.isInteger(nextControlEpoch) || nextControlEpoch <= this.currentControlEpoch) {
      throw new DecisionCardError(
        'NON_MONOTONIC_EPOCH',
        `nextControlEpoch (${nextControlEpoch}) must be strictly greater than currentControlEpoch (${this.currentControlEpoch}).`,
      );
    }
    this.currentControlEpoch = nextControlEpoch;
    return this.currentControlEpoch;
  }

  createCard(input: CreateDecisionCardInput): DecisionCard {
    const id = input.id ?? `card_${crypto.randomBytes(6).toString('hex')}`;
    if (this.cards.has(id)) {
      throw new DecisionCardError('DUPLICATE_CARD', `Decision card already exists: ${id}`);
    }

    const riskLevel = input.riskLevel ?? 'standard';
    const unresolvedP0Count = input.unresolvedP0Count ?? 0;
    if (!Number.isSafeInteger(unresolvedP0Count) || unresolvedP0Count < 0) {
      throw new DecisionCardError('INVALID_P0_COUNT', 'unresolvedP0Count must be a non-negative safe integer.');
    }
    const requiresDoubleConfirm =
      riskLevel === 'high_irreversible' ? true : (input.requiresDoubleConfirm ?? false);
    const expectedConfirmPhrase = requiresDoubleConfirm
      ? (input.confirmPhrase?.trim() || `CONFIRM:${id}`)
      : null;
    const now = new Date().toISOString();

    const card: DecisionCard = {
      id,
      runId: input.runId ?? null,
      taskId: input.taskId ?? null,
      botId: input.botId,
      title: input.title,
      summary: input.summary,
      riskLevel,
      ...(unresolvedP0Count > 0 ? { unresolvedP0Count } : {}),
      requiresDoubleConfirm,
      expectedConfirmPhrase,
      status: 'pending_verify',
      isRead: false,
      readAt: null,
      readBy: null,
      version: 1,
      policyEpoch: this.currentPolicyEpoch,
      controlEpoch: this.currentControlEpoch,
      serverReceiptId: null,
      decidedBy: null,
      decidedAt: null,
      firstConfirmTokenSha256: null,
      firstConfirmedAt: null,
      secondConfirmPhrase: null,
      secondConfirmedAt: null,
      revokedAt: null,
      revocationReason: null,
      createdAt: now,
      updatedAt: now,
    };

    this.cards.set(id, card);
    return { ...card };
  }

  getCard(cardId: string): DecisionCard {
    const card = this.cards.get(cardId);
    if (!card) {
      throw new DecisionCardError('CARD_NOT_FOUND', `Decision card not found: ${cardId}`);
    }
    return { ...card };
  }

  /**
   * Marks a decision card as read ONLY.
   * Hard invariant: NEVER approves, NEVER rejects, NEVER issues a serverReceiptId,
   * and NEVER overwrites settled or revoked states.
   */
  markRead(input: MarkReadInput): DecisionCard {
    const card = this.cards.get(input.cardId);
    if (!card) {
      throw new DecisionCardError('CARD_NOT_FOUND', `Decision card not found: ${input.cardId}`);
    }

    const now = new Date().toISOString();
    if (!card.isRead) {
      card.isRead = true;
      card.readAt = now;
      card.readBy = input.actorId;
    }

    if (card.status === 'pending_verify') {
      card.status = 'read';
    }
    card.updatedAt = now;

    return { ...card };
  }

  /**
   * Step 1 of irreversible double confirmation: issues a one-time confirmation token
   * and records its SHA-256 digest and timestamp on the server.
   */
  initiateDoubleConfirm(cardId: string): DoubleConfirmChallenge {
    const card = this.cards.get(cardId);
    if (!card) {
      throw new DecisionCardError('CARD_NOT_FOUND', `Decision card not found: ${cardId}`);
    }
    if (card.status === 'revoked' || card.revokedAt) {
      throw new DecisionRevokedError(card.id, card.revocationReason);
    }
    if (card.status === 'approved_persisted' || card.status === 'rejected') {
      throw new DecisionCardError(
        'CARD_ALREADY_DECIDED',
        `Decision card ${card.id} is already settled (${card.status}).`,
      );
    }
    if (card.policyEpoch !== this.currentPolicyEpoch) {
      throw new StalePolicyEpochError(
        card.id,
        card.policyEpoch,
        card.policyEpoch,
        this.currentPolicyEpoch,
      );
    }
    this.assertControlEpoch(card, card.controlEpoch);
    if (!card.requiresDoubleConfirm || !card.expectedConfirmPhrase) {
      throw new DecisionCardError(
        'DOUBLE_CONFIRM_NOT_REQUIRED',
        `Decision card ${card.id} does not require double confirmation.`,
      );
    }

    const firstConfirmToken = `dcfm_${crypto.randomBytes(16).toString('hex')}`;
    const now = new Date().toISOString();
    card.firstConfirmTokenSha256 = sha256Hex(firstConfirmToken);
    card.firstConfirmedAt = now;
    card.updatedAt = now;

    return {
      cardId: card.id,
      firstConfirmToken,
      expectedConfirmPhrase: card.expectedConfirmPhrase,
      firstConfirmedAt: now,
    };
  }

  /**
   * Persists a verified approval or rejection.
   * Enforces: not revoked -> not already decided -> fresh policyEpoch ->
   * exact optimistic lock version -> high-risk double confirm -> real serverReceiptId.
   */
  submitDecision(input: SubmitDecisionInput & {
    expectedControlEpoch?: number;
    intent?: DecisionIntent;
  }): SubmitDecisionResult {
    const card = this.cards.get(input.cardId);
    if (!card) {
      throw new DecisionCardError('CARD_NOT_FOUND', `Decision card not found: ${input.cardId}`);
    }

    if (card.status === 'revoked' || card.revokedAt) {
      throw new DecisionRevokedError(card.id, card.revocationReason);
    }

    if (card.status === 'approved_persisted' || card.status === 'rejected') {
      throw new DecisionCardError(
        'CARD_ALREADY_DECIDED',
        `Decision card ${card.id} is already in terminal state "${card.status}".`,
      );
    }

    if (
      input.expectedPolicyEpoch !== this.currentPolicyEpoch ||
      card.policyEpoch !== this.currentPolicyEpoch
    ) {
      throw new StalePolicyEpochError(
        card.id,
        input.expectedPolicyEpoch,
        card.policyEpoch,
        this.currentPolicyEpoch,
      );
    }

    this.assertControlEpoch(card, input.expectedControlEpoch ?? card.controlEpoch);

    if (input.expectedVersion !== card.version) {
      throw new OptimisticLockError(card.id, input.expectedVersion, card.version);
    }

    const intent = input.intent === undefined ? input.action : input.intent;
    if (
      (input.action !== 'approve' && input.action !== 'reject') ||
      (intent !== 'approve' && intent !== 'reject' && intent !== 'review_report' && intent !== 'adopt_report' && intent !== 'defer') ||
      (intent === 'reject') !== (input.action === 'reject')
    ) {
      throw new DecisionCardError('INVALID_DECISION_ACTION', 'Invalid decision action or intent.');
    }
    if (input.action === 'approve' && (card.unresolvedP0Count ?? 0) > 0) {
      throw new DecisionCardError('UNRESOLVED_P0', `Decision card ${card.id} has unresolved P0 findings.`);
    }

    const now = new Date().toISOString();

    if (intent === 'approve' && card.requiresDoubleConfirm) {
      if (!input.doubleConfirm) {
        throw new DoubleConfirmRequiredError(
          card.id,
          'Missing firstConfirmToken and secondConfirmPhrase for high-risk irreversible action.',
        );
      }
      if (!card.firstConfirmTokenSha256 || !card.firstConfirmedAt) {
        throw new DoubleConfirmRequiredError(
          card.id,
          'First confirmation challenge was never initiated on server.',
        );
      }
      const submittedTokenHash = sha256Hex(input.doubleConfirm.firstConfirmToken);
      if (!constantTimeHexEqual(submittedTokenHash, card.firstConfirmTokenSha256)) {
        throw new DoubleConfirmRequiredError(card.id, 'Invalid first confirmation token.');
      }
      if (input.doubleConfirm.secondConfirmPhrase !== card.expectedConfirmPhrase) {
        throw new DoubleConfirmRequiredError(
          card.id,
          `Second confirmation phrase mismatch (expected "${card.expectedConfirmPhrase}").`,
        );
      }
      card.secondConfirmPhrase = input.doubleConfirm.secondConfirmPhrase;
      card.secondConfirmedAt = now;
    }

    const suffix = input.intent === undefined ? crypto.randomBytes(8).toString('hex') : crypto.randomUUID();
    const serverReceiptId = `rcpt_e${this.currentPolicyEpoch}_${suffix}`;

    card.status = input.action === 'approve' ? 'approved_persisted' : 'rejected';
    card.serverReceiptId = serverReceiptId;
    card.decidedBy = input.actorId;
    card.decidedAt = now;
    card.version += 1;
    card.updatedAt = now;

    return {
      card: { ...card },
      serverReceiptId,
    };
  }

  private assertControlEpoch(card: DecisionCard, expectedEpoch: number): void {
    if (expectedEpoch !== this.currentControlEpoch || card.controlEpoch !== this.currentControlEpoch) {
      throw new StaleControlEpochError(card.id, expectedEpoch, card.controlEpoch, this.currentControlEpoch);
    }
  }

  /**
   * Immediately revokes a decision card and blocks any subsequent approval persistence.
   */
  revokeCard(input: RevokeDecisionCardInput): DecisionCard {
    const card = this.cards.get(input.cardId);
    if (!card) {
      throw new DecisionCardError('CARD_NOT_FOUND', `Decision card not found: ${input.cardId}`);
    }

    if (card.status === 'revoked' || card.revokedAt) return { ...card };

    const now = new Date().toISOString();
    if (card.status !== 'rejected') card.status = 'revoked';
    card.revokedAt = now;
    card.revocationReason = `[${input.actorId}] ${input.reason}`;
    card.version += 1;
    card.updatedAt = now;

    return { ...card };
  }
}
