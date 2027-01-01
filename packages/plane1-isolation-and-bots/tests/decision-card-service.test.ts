import { describe, expect, it } from 'vitest';
import {
  DecisionCardService,
  DecisionRevokedError,
  DoubleConfirmRequiredError,
  OptimisticLockError,
  StalePolicyEpochError,
} from '../src/decisions/service.js';

describe('DecisionCardService (Needs-You State Machine & Revocation Guards)', () => {
  it('strictly separates markRead from approval and never transitions to approved_persisted', () => {
    const service = new DecisionCardService(3, 1);
    const card = service.createCard({
      botId: 'bot_release',
      title: 'Approve staging deployment',
      summary: 'Deploy verified artifact to isolated sandbox.',
    });

    expect(card.status).toBe('pending_verify');
    expect(card.isRead).toBe(false);
    expect(card.serverReceiptId).toBeNull();
    expect(card.version).toBe(1);

    // Calling markRead repeatedly MUST only mark read and NEVER approve or issue receipt
    const afterRead1 = service.markRead({ cardId: card.id, actorId: 'owner_demo' });
    const afterRead2 = service.markRead({ cardId: card.id, actorId: 'owner_demo' });

    expect(afterRead1.isRead).toBe(true);
    expect(afterRead1.status).toBe('read');
    expect(afterRead1.status).not.toBe('approved_persisted');
    expect(afterRead1.serverReceiptId).toBeNull();
    expect(afterRead1.decidedAt).toBeNull();
    expect(afterRead1.version).toBe(1);
    expect(afterRead2.status).toBe('read');

    // Explicit submitDecision persists approval with real serverReceiptId
    const approved = service.submitDecision({
      cardId: card.id,
      action: 'approve',
      actorId: 'owner_demo',
      expectedVersion: 1,
      expectedPolicyEpoch: 3,
    });
    expect(approved.card.status).toBe('approved_persisted');
    expect(approved.serverReceiptId).toMatch(/^rcpt_e3_[0-9a-f]{16}$/);
    expect(approved.card.version).toBe(2);

    // Calling markRead after approval must not revert status
    const afterPostRead = service.markRead({ cardId: card.id, actorId: 'auditor_demo' });
    expect(afterPostRead.status).toBe('approved_persisted');
    expect(afterPostRead.serverReceiptId).toBe(approved.serverReceiptId);
  });

  it('enforces optimistic lock version checks and rejects stale versions', () => {
    const service = new DecisionCardService(1, 1);
    const card = service.createCard({
      botId: 'bot_cos',
      title: 'Approve config sync',
      summary: 'Update bot schedule.',
    });

    expect(() =>
      service.submitDecision({
        cardId: card.id,
        action: 'approve',
        actorId: 'owner_demo',
        expectedVersion: 99,
        expectedPolicyEpoch: 1,
      }),
    ).toThrowError(OptimisticLockError);
  });

  it('enforces two-step double confirmation on high-risk irreversible cards', () => {
    const service = new DecisionCardService(2, 1);
    const card = service.createCard({
      botId: 'bot_release',
      title: 'Publish public tag v1.0.0',
      summary: 'Irreversible public release operation.',
      riskLevel: 'high_irreversible',
      confirmPhrase: 'CONFIRM:RELEASE-V1',
    });

    expect(card.requiresDoubleConfirm).toBe(true);

    // Attempt approval without double confirm -> blocked
    expect(() =>
      service.submitDecision({
        cardId: card.id,
        action: 'approve',
        actorId: 'owner_demo',
        expectedVersion: 1,
        expectedPolicyEpoch: 2,
      }),
    ).toThrowError(DoubleConfirmRequiredError);

    // Initiate step 1 challenge
    const challenge = service.initiateDoubleConfirm(card.id);
    expect(challenge.expectedConfirmPhrase).toBe('CONFIRM:RELEASE-V1');

    // Wrong confirmation phrase -> blocked
    expect(() =>
      service.submitDecision({
        cardId: card.id,
        action: 'approve',
        actorId: 'owner_demo',
        expectedVersion: 1,
        expectedPolicyEpoch: 2,
        doubleConfirm: {
          firstConfirmToken: challenge.firstConfirmToken,
          secondConfirmPhrase: 'WRONG-PHRASE',
        },
      }),
    ).toThrowError(DoubleConfirmRequiredError);

    // Valid token + exact phrase -> succeeds with full audit trail
    const result = service.submitDecision({
      cardId: card.id,
      action: 'approve',
      actorId: 'owner_demo',
      expectedVersion: 1,
      expectedPolicyEpoch: 2,
      doubleConfirm: {
        firstConfirmToken: challenge.firstConfirmToken,
        secondConfirmPhrase: 'CONFIRM:RELEASE-V1',
      },
    });
    expect(result.card.status).toBe('approved_persisted');
    expect(result.card.firstConfirmedAt).not.toBeNull();
    expect(result.card.secondConfirmedAt).not.toBeNull();
    expect(result.card.secondConfirmPhrase).toBe('CONFIRM:RELEASE-V1');
    expect(result.serverReceiptId).toMatch(/^rcpt_e2_/);
  });

  it('100% blocks persistence after card revocation or policyEpoch advancement', () => {
    const service = new DecisionCardService(5, 1);

    // Case A: Direct card revocation
    const revokedCard = service.createCard({
      botId: 'bot_engineer',
      title: 'Run migration script',
      summary: 'Execute schema update.',
    });
    const afterRevoke = service.revokeCard({
      cardId: revokedCard.id,
      actorId: 'security_operator',
      reason: 'Kill-switch triggered',
    });
    expect(afterRevoke.status).toBe('revoked');
    expect(afterRevoke.revokedAt).not.toBeNull();

    expect(() =>
      service.submitDecision({
        cardId: revokedCard.id,
        action: 'approve',
        actorId: 'owner_demo',
        expectedVersion: afterRevoke.version,
        expectedPolicyEpoch: 5,
      }),
    ).toThrowError(DecisionRevokedError);

    // Case B: Global policyEpoch advancement invalidates older pending cards
    const epochCard = service.createCard({
      botId: 'bot_cos',
      title: 'Approve outbound summary',
      summary: 'Bound to epoch 5.',
    });
    service.advancePolicyEpoch(6, 'Emergency policy revocation');

    // Submitting with old epoch 5 -> blocked
    expect(() =>
      service.submitDecision({
        cardId: epochCard.id,
        action: 'approve',
        actorId: 'owner_demo',
        expectedVersion: 1,
        expectedPolicyEpoch: 5,
      }),
    ).toThrowError(StalePolicyEpochError);

    // Even spoofing new epoch 6 against a card bound to epoch 5 -> blocked!
    expect(() =>
      service.submitDecision({
        cardId: epochCard.id,
        action: 'approve',
        actorId: 'owner_demo',
        expectedVersion: 1,
        expectedPolicyEpoch: 6,
      }),
    ).toThrowError(StalePolicyEpochError);
  });
});

describe('Decision approval and settlement boundaries', () => {
  it('blocks approval with unresolved P0 findings even after a valid challenge', () => {
    const service = new DecisionCardService();
    const input = { id: 'p0-card', botId: 'engineer', title: 'Review', summary: 'Open P0', riskLevel: 'high_irreversible' as const, unresolvedP0Count: 1 };
    const card = service.createCard(input);
    const challenge = service.initiateDoubleConfirm(card.id);
    const attempt = {
      cardId: card.id, actorId: 'reviewer', expectedVersion: card.version, expectedPolicyEpoch: card.policyEpoch,
      doubleConfirm: {
        firstConfirmToken: challenge.firstConfirmToken,
        secondConfirmPhrase: challenge.expectedConfirmPhrase,
      },
    };
    const before = service.getCard(card.id);
    for (const intent of ['approve', 'adopt_report', 'review_report', 'defer'] as const) {
      expect(() => service.submitDecision({ ...attempt, action: 'approve', intent })).toThrowError(
        expect.objectContaining({ code: 'UNRESOLVED_P0' }),
      );
      expect(service.getCard(card.id)).toEqual(before);
    }
    expect(service.submitDecision({ ...attempt, action: 'reject' }).card.status).toBe('rejected');
  });

  it('preserves the settled decision receipt on revocation and rejects any second decision', () => {
    const service = new DecisionCardService();
    const card = service.createCard({ botId: 'engineer', title: 'Review', summary: 'Clean review' });
    const attempt = { cardId: card.id, actorId: 'reviewer', expectedPolicyEpoch: card.policyEpoch };
    const approved = service.submitDecision({ ...attempt, action: 'approve', expectedVersion: card.version });
    for (const expectedVersion of [card.version, approved.card.version]) {
      expect(() => service.submitDecision({ ...attempt, expectedVersion, action: 'reject' })).toThrowError(
        expect.objectContaining({ code: 'CARD_ALREADY_DECIDED' }),
      );
    }
    const revocation = { cardId: card.id, actorId: 'owner', reason: 'Authorization withdrawn' };
    const revoked = service.revokeCard(revocation);
    expect(revoked).toMatchObject({
      status: 'revoked', serverReceiptId: approved.serverReceiptId,
      decidedBy: approved.card.decidedBy, decidedAt: approved.card.decidedAt, revokedAt: expect.any(String),
    });
    expect(service.revokeCard({ ...revocation, reason: 'Duplicate request' })).toEqual(revoked);
    expect(() => service.submitDecision({ ...attempt, action: 'approve', expectedVersion: revoked.version })).toThrowError(DecisionRevokedError);
    expect(service.getCard(card.id)).toEqual(revoked);
  });

  it('requires explicit approval and a current challenge for an irreversible card', () => {
    const service = new DecisionCardService();
    const input = { botId: 'engineer', title: 'Review', summary: 'Clean review', riskLevel: 'high_irreversible' as const, requiresDoubleConfirm: false, recommended: true };
    const card = service.createCard(input);
    expect(card).toMatchObject({ status: 'pending_verify', requiresDoubleConfirm: true, serverReceiptId: null, decidedAt: null });
    expect(card).not.toHaveProperty('recommended');
    const first = service.initiateDoubleConfirm(card.id);
    const latest = service.initiateDoubleConfirm(card.id);
    const approval = {
      cardId: card.id, actorId: 'reviewer', action: 'approve' as const,
      expectedPolicyEpoch: card.policyEpoch, expectedVersion: card.version,
    };
    expect(() => service.submitDecision({ ...approval, doubleConfirm: {
      firstConfirmToken: first.firstConfirmToken, secondConfirmPhrase: first.expectedConfirmPhrase,
    } })).toThrowError(DoubleConfirmRequiredError);
    expect(() => service.submitDecision({ ...approval, expectedVersion: Number.NaN })).toThrowError(OptimisticLockError);
    expect(service.submitDecision({ ...approval, doubleConfirm: {
      firstConfirmToken: latest.firstConfirmToken, secondConfirmPhrase: latest.expectedConfirmPhrase,
    } }).card.status).toBe('approved_persisted');
  });
});
