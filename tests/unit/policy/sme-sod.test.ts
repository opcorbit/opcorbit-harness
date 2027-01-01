import { evaluateSmeSeparationOfDuties, type EvaluateSmeSodInput } from '@/policy';
import { describe, expect, it } from 'vitest';

const NOW = '2026-12-28T12:02:00.000Z';

function approval(): EvaluateSmeSodInput {
  return {
    approverActorId: 'actor_approver',
    reviewerActorId: 'actor_reviewer',
    smeSinglePersonModeEnabled: false,
    singlePersonModeOptInAt: null,
    stage1Confirmation: {
      confirmationId: 'confirm_1',
      actorId: 'actor_approver',
      stage: 1,
      actionSummary: 'Approve the release',
      confirmedAt: '2026-12-28T12:00:00.000Z',
    },
    stage2Confirmation: {
      confirmationId: 'confirm_2',
      actorId: 'actor_reviewer',
      stage: 2,
      actionSummary: 'Review the release',
      confirmedAt: '2026-12-28T12:01:00.000Z',
    },
  };
}

describe('SME separation of duties', () => {
  it('denies missing or malformed approvals without throwing', () => {
    const missing = undefined as unknown as EvaluateSmeSodInput['stage2Confirmation'];
    expect(evaluateSmeSeparationOfDuties({ ...approval(), stage2Confirmation: missing }))
      .toMatchObject({ allowed: false, code: 'INVALID_CONFIRMATION_STAGES' });
    expect(evaluateSmeSeparationOfDuties({ ...approval(), approverActorId: '' }))
      .toMatchObject({ allowed: false });
    const input = approval();
    input.stage1Confirmation.actionSummary = null as unknown as string;
    expect(evaluateSmeSeparationOfDuties(input))
      .toMatchObject({ allowed: false, code: 'INVALID_CONFIRMATION_STAGES' });
  });

  it('denies duplicate confirmation identities and invalid separation limits', () => {
    const input = approval();
    input.stage2Confirmation.confirmationId = ' confirm_1 ';
    expect(evaluateSmeSeparationOfDuties(input))
      .toMatchObject({ allowed: false, code: 'CONFIRMATIONS_NOT_INDEPENDENT' });
    expect(evaluateSmeSeparationOfDuties({ ...approval(), minConfirmationSeparationMs: Number.NaN }))
      .toMatchObject({ allowed: false, code: 'CONFIRMATIONS_NOT_SEQUENTIAL' });
  });

  it('checks canonical subjects and the exclusive expiry of trusted approval context', () => {
    const approvalContext = {
      approverPrincipalId: 'principal_a',
      reviewerPrincipalId: 'principal_b',
      expiresAt: new Date(Date.parse(NOW) + 60_000).toISOString(),
      now: NOW,
    };
    const input = { ...approval(), approvalContext };
    expect(evaluateSmeSeparationOfDuties(input)).toMatchObject({ allowed: true, mode: 'two_person' });
    expect(evaluateSmeSeparationOfDuties({
      ...input,
      approvalContext: { ...approvalContext, reviewerPrincipalId: 'principal_a' },
    })).toMatchObject({ allowed: false, code: 'SEPARATION_OF_DUTIES_VIOLATION' });
    for (const overrides of [
      { expiresAt: NOW },
      { expiresAt: 'invalid' },
      { reviewerPrincipalId: '' },
      { now: '2026-12-28T12:00:30.000Z' },
    ]) {
      expect(evaluateSmeSeparationOfDuties({ ...input, approvalContext: { ...approvalContext, ...overrides } }))
        .toMatchObject({ allowed: false, code: 'INVALID_APPROVAL_CONTEXT' });
    }
  });
});
