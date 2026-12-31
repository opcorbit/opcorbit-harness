import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BYOS_INTERNAL_SELF_USE_NOTICE } from '../constants';
import {
  NeedsYouDecisionCard,
  clearAllPendingDecisionOperationHandles,
  type DecisionOperationReconcileResult,
  type DecisionReconcileRequest,
  type Wb30DecisionSubmitPayload,
} from '../components/NeedsYouDecisionCard';
import type {
  DecisionDoubleConfirmChallenge,
  DecisionSubmitResult,
  NeedsYouDecisionItem,
} from '../types';

function buildHighRiskDecision(
  overrides: Partial<NeedsYouDecisionItem> = {},
): NeedsYouDecisionItem {
  return {
    id: 'dec-wb30-409',
    botId: 'bot-ops',
    botName: '运营助理',
    title: '本周先邀请 6 家客户试用吗？',
    summary: '仅记录试用名额，邀请须另行确认发送。',
    mode: 'single',
    riskLevel: 'high',
    state: 'read',
    isRead: true,
    version: 1,
    policyEpoch: 7,
    requiresDoubleConfirm: true,
    options: [
      { id: 'six', label: '首批安排 6 家', recommended: true, destructive: true },
      { id: 'adjust', label: '调整名额' },
    ],
    createdAt: '2026-12-30T08:50:00Z',
    ...overrides,
  };
}

function buildChallenge(
  overrides: Partial<DecisionDoubleConfirmChallenge> = {},
): DecisionDoubleConfirmChallenge {
  return {
    cardId: 'dec-wb30-409',
    requiresDoubleConfirm: true,
    challengeToken: 'tok_challenge_v1_001',
    expectedConfirmPhrase: '确认首批6家',
    firstConfirmedAt: '2026-12-30T09:00:00.000Z',
    version: 1,
    policyEpoch: 7,
    ...overrides,
  };
}

async function performHighRiskTwoStageSubmit(
  decisionId: string,
  optionLabel: RegExp,
  confirmPhrase: string,
) {
  fireEvent.click(screen.getByLabelText(optionLabel));
  await act(async () => {
    fireEvent.click(screen.getByTestId(`decision-stage1-btn-${decisionId}`));
  });
  const phraseInput = await screen.findByTestId(
    `decision-confirm-phrase-input-${decisionId}`,
  );
  fireEvent.change(phraseInput, { target: { value: confirmPhrase } });
  await act(async () => {
    fireEvent.click(screen.getByTestId(`decision-stage2-submit-${decisionId}`));
  });
}

afterEach(() => {
  clearAllPendingDecisionOperationHandles();
});

describe('WB30 A2 · NeedsYouDecisionCard 409 answer_pending safe terminal reconciliation', () => {
  it('attaches stable operationId + verbatim 54-char displayedNotice and stays strictly locked in answer_pending on bare 409 DECISION_RECEIPT_UNVERIFIED or unknown reconcile', async () => {
    const onInitiateConfirm = vi.fn(async () => buildChallenge());
    const onSubmit = vi.fn(
      async (_payload: Wb30DecisionSubmitPayload): Promise<DecisionSubmitResult> => {
        throw new Error('synthetic network drop after submit');
      },
    );
    const onLookup = vi.fn(
      async (): Promise<DecisionSubmitResult> => ({
        ok: false,
        httpStatus: 409,
        code: 'DECISION_RECEIPT_UNVERIFIED',
        message: '原决定回执待核。',
      }),
    );
    const onReconcile = vi.fn(
      async (
        req: DecisionReconcileRequest,
      ): Promise<DecisionOperationReconcileResult> => ({
        status: 'unknown',
        operationId: req.operationId,
        decisionId: req.decisionId,
        currentDecisionVersion: 1,
        versionChanged: false,
        keepLocked: true,
        reason: 'decision_receipt_unverified_operation_unknown',
      }),
    );

    render(
      <NeedsYouDecisionCard
        decision={buildHighRiskDecision()}
        displayedNotice={BYOS_INTERNAL_SELF_USE_NOTICE}
        onInitiateDecisionConfirm={onInitiateConfirm}
        onSubmitDecision={onSubmit}
        onLookupDecision={onLookup}
        onReconcileDecisionOperation={onReconcile}
      />,
    );

    // High-risk card MUST still hide default recommendation badge
    expect(screen.queryByTestId('option-recommended-six')).not.toBeInTheDocument();

    await performHighRiskTwoStageSubmit('dec-wb30-409', /首批安排 6 家/, '确认首批6家');

    await waitFor(() => {
      expect(
        screen.getByTestId('decision-state-badge-dec-wb30-409'),
      ).toHaveAttribute('data-decision-state', 'answer_pending');
    });

    // Verify stable operationId & exact 54-char displayedNotice were sent
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const payload = onSubmit.mock.calls[0]![0];
    expect(payload.operationId).toMatch(/^decop_dec-wb30-409_v1_e7_/);
    expect(payload.displayedNotice).toBe(BYOS_INTERNAL_SELF_USE_NOTICE);
    expect(payload.displayedNotice?.length).toBe(54);

    // Lookup returns 409 DECISION_RECEIPT_UNVERIFIED + reconcile returns unknown -> MUST remain locked!
    fireEvent.click(screen.getByTestId('decision-lookup-btn-dec-wb30-409'));

    await waitFor(() => {
      expect(onLookup).toHaveBeenCalledWith('dec-wb30-409');
      expect(onReconcile).toHaveBeenCalledTimes(1);
    });
    expect(onReconcile.mock.calls[0]![0]).toMatchObject({
      decisionId: 'dec-wb30-409',
      operationId: payload.operationId,
      expectedVersion: 1,
      expectedPolicyEpoch: 7,
      selectedOptionIds: ['six'],
    });
    expect(
      screen.getByTestId('decision-state-badge-dec-wb30-409'),
    ).toHaveAttribute('data-decision-state', 'answer_pending');
    expect(
      screen.queryByTestId('decision-stage1-btn-dec-wb30-409'),
    ).not.toBeInTheDocument();
    // ZERO automatic resubmission
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('stays locked in answer_pending on bare 409 DECISION_RECEIPT_UNVERIFIED when no reconcile callback is provided', async () => {
    const onSubmit = vi.fn(
      async (): Promise<DecisionSubmitResult> => ({
        ok: false,
        httpStatus: 409,
        code: 'DECISION_RECEIPT_UNVERIFIED',
        message: '原决定回执待核。',
      }),
    );
    const onLookup = vi.fn(
      async (): Promise<DecisionSubmitResult> => ({
        ok: false,
        httpStatus: 409,
        code: 'DECISION_RECEIPT_UNVERIFIED',
        message: '原决定回执待核。',
      }),
    );

    render(
      <NeedsYouDecisionCard
        decision={buildHighRiskDecision({ id: 'dec-bare-409', riskLevel: 'low', requiresDoubleConfirm: false })}
        onSubmitDecision={onSubmit}
        onLookupDecision={onLookup}
      />,
    );

    fireEvent.click(screen.getByLabelText(/首批安排 6 家/));
    fireEvent.click(screen.getByTestId('decision-stage1-btn-dec-bare-409'));
    fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-bare-409'));

    await waitFor(() => {
      expect(
        screen.getByTestId('decision-state-badge-dec-bare-409'),
      ).toHaveAttribute('data-decision-state', 'answer_pending');
    });

    fireEvent.click(screen.getByTestId('decision-lookup-btn-dec-bare-409'));
    await waitFor(() => {
      expect(onLookup).toHaveBeenCalledTimes(1);
    });
    expect(
      screen.getByTestId('decision-state-badge-dec-bare-409'),
    ).toHaveAttribute('data-decision-state', 'answer_pending');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('displays verified server receipt when reconcile returns terminal committed after 409 lookup', async () => {
    const onSubmit = vi.fn(async () => {
      throw new Error('timeout');
    });
    const onLookup = vi.fn(
      async (): Promise<DecisionSubmitResult> => ({
        ok: false,
        httpStatus: 409,
        code: 'DECISION_RECEIPT_UNVERIFIED',
        message: '原决定回执待核。',
      }),
    );
    const onReconcile = vi.fn(
      async (
        req: DecisionReconcileRequest,
      ): Promise<DecisionOperationReconcileResult> => ({
        status: 'committed',
        operationId: req.operationId,
        decisionId: req.decisionId,
        decisionVersion: 2,
        selectedOptionIds: ['six'],
        receipt: {
          receiptId: 'rcpt_reconciled_commit_01',
          persistedAt: '2026-12-30T09:00:08.000Z',
          serverVerified: true,
          controlEpoch: 3,
        },
      }),
    );

    render(
      <NeedsYouDecisionCard
        decision={buildHighRiskDecision({ id: 'dec-commit-rec', riskLevel: 'low', requiresDoubleConfirm: false })}
        onSubmitDecision={onSubmit}
        onLookupDecision={onLookup}
        onReconcileDecisionOperation={onReconcile}
      />,
    );

    fireEvent.click(screen.getByLabelText(/首批安排 6 家/));
    fireEvent.click(screen.getByTestId('decision-stage1-btn-dec-commit-rec'));
    fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-commit-rec'));

    await waitFor(() => {
      expect(
        screen.getByTestId('decision-state-badge-dec-commit-rec'),
      ).toHaveAttribute('data-decision-state', 'answer_pending');
    });

    fireEvent.click(screen.getByTestId('decision-lookup-btn-dec-commit-rec'));

    await waitFor(() => {
      expect(
        screen.getByTestId('decision-state-badge-dec-commit-rec'),
      ).toHaveAttribute('data-decision-state', 'approved_persisted');
    });
    expect(
      screen.getByTestId('decision-receipt-dec-commit-rec'),
    ).toHaveTextContent('rcpt_reconciled_commit_01');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('clears old challenge and unlocks back to read ONLY when reconcile returns terminal rejected on unchanged answerable card, requiring explicit fresh double confirmation', async () => {
    let challengeCount = 0;
    const onInitiateConfirm = vi.fn(async () => {
      challengeCount += 1;
      return buildChallenge({
        cardId: 'dec-term-reject',
        challengeToken: `tok_challenge_${challengeCount}`,
        expectedConfirmPhrase: challengeCount === 1 ? '确认首批6家' : '重新确认6家',
      });
    });

    let submitCount = 0;
    const onSubmit = vi.fn(
      async (_payload: Wb30DecisionSubmitPayload): Promise<DecisionSubmitResult> => {
        submitCount += 1;
        if (submitCount === 1) {
          throw new Error('dropped response before server rejected');
        }
        return {
          ok: true,
          httpStatus: 200,
          state: 'approved_persisted',
          receipt: {
            receiptId: 'rcpt_after_fresh_confirm',
            persistedAt: '2026-12-30T09:05:00.000Z',
            serverVerified: true,
          },
        };
      },
    );

    const onLookup = vi.fn(
      async (): Promise<DecisionSubmitResult> => ({
        ok: false,
        httpStatus: 409,
        code: 'DECISION_RECEIPT_UNVERIFIED',
        message: '原决定回执待核。',
      }),
    );

    const onReconcile = vi.fn(
      async (
        req: DecisionReconcileRequest,
      ): Promise<DecisionOperationReconcileResult> => ({
        status: 'rejected',
        operationId: req.operationId,
        decisionId: req.decisionId,
        decisionVersion: 1,
        currentDecisionVersion: 1,
        decisionStillAnswerable: true,
        versionChanged: false,
        canResetChallengeAndReconfirm: true,
        reason: '旧挑战超时，服务端已明确拒绝本次提交',
        retryable: true,
      }),
    );

    render(
      <NeedsYouDecisionCard
        decision={buildHighRiskDecision({ id: 'dec-term-reject' })}
        onInitiateDecisionConfirm={onInitiateConfirm}
        onSubmitDecision={onSubmit}
        onLookupDecision={onLookup}
        onReconcileDecisionOperation={onReconcile}
      />,
    );

    await performHighRiskTwoStageSubmit('dec-term-reject', /首批安排 6 家/, '确认首批6家');

    await waitFor(() => {
      expect(
        screen.getByTestId('decision-state-badge-dec-term-reject'),
      ).toHaveAttribute('data-decision-state', 'answer_pending');
    });

    // Click lookup -> 409 -> reconcile returns terminal rejected -> old challenge cleared, returns to read (NO auto-submit!)
    fireEvent.click(screen.getByTestId('decision-lookup-btn-dec-term-reject'));

    await waitFor(() => {
      expect(
        screen.getByTestId('decision-state-badge-dec-term-reject'),
      ).toHaveAttribute('data-decision-state', 'read');
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByTestId('decision-stage2-panel-dec-term-reject'),
    ).not.toBeInTheDocument();

    // Re-entering stage 2 MUST fetch a brand-new server challenge token & new phrase
    await act(async () => {
      fireEvent.click(screen.getByTestId('decision-stage1-btn-dec-term-reject'));
    });
    const freshPhraseInput = await screen.findByTestId(
      'decision-confirm-phrase-input-dec-term-reject',
    );
    expect(
      screen.getByTestId('decision-expected-phrase-dec-term-reject'),
    ).toHaveTextContent('重新确认6家');
    expect(onInitiateConfirm).toHaveBeenCalledTimes(2);

    fireEvent.change(freshPhraseInput, { target: { value: '重新确认6家' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-term-reject'));
    });

    await waitFor(() => {
      expect(
        screen.getByTestId('decision-state-badge-dec-term-reject'),
      ).toHaveAttribute('data-decision-state', 'approved_persisted');
    });
    expect(
      screen.getByTestId('decision-receipt-dec-term-reject'),
    ).toHaveTextContent('rcpt_after_fresh_confirm');
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls[1]![0].doubleConfirm?.firstConfirmToken).toBe(
      'tok_challenge_2',
    );
    expect(onSubmit.mock.calls[1]![0].operationId).not.toBe(
      onSubmit.mock.calls[0]![0].operationId,
    );
  });

  it('stays locked on pending reconcile or mismatched operationId and masks/clears handles on access_lost', async () => {
    const onSessionRevoked = vi.fn();
    const onSubmit = vi.fn(
      async (_payload: Wb30DecisionSubmitPayload): Promise<DecisionSubmitResult> => {
        throw new Error('connection reset');
      },
    );
    const onLookup = vi.fn(
      async (): Promise<DecisionSubmitResult> => ({
        ok: false,
        httpStatus: 409,
        code: 'DECISION_RECEIPT_UNVERIFIED',
        message: '原决定回执待核。',
      }),
    );

    let callIdx = 0;
    const onReconcile = vi.fn(
      async (
        req: DecisionReconcileRequest,
      ): Promise<DecisionOperationReconcileResult> => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            status: 'pending',
            operationId: req.operationId,
            decisionId: req.decisionId,
            currentDecisionVersion: 1,
            versionChanged: false,
            keepLocked: true,
            reason: 'operation_still_pending',
          };
        }
        if (callIdx === 2) {
          return {
            status: 'rejected',
            operationId: 'op-wrong-id-mismatch',
            decisionId: req.decisionId,
            decisionStillAnswerable: true,
            versionChanged: false,
            canResetChallengeAndReconfirm: true,
            reason: 'mismatched op',
          };
        }
        return {
          status: 'access_lost',
          operationId: req.operationId,
          decisionId: req.decisionId,
          reason: '会话已撤权失效',
        };
      },
    );

    render(
      <NeedsYouDecisionCard
        decision={buildHighRiskDecision({
          id: 'dec-pending-mismatch',
          riskLevel: 'low',
          requiresDoubleConfirm: false,
        })}
        onSubmitDecision={onSubmit}
        onLookupDecision={onLookup}
        onReconcileDecisionOperation={onReconcile}
        onSessionRevoked={onSessionRevoked}
      />,
    );

    fireEvent.click(screen.getByLabelText(/首批安排 6 家/));
    fireEvent.click(screen.getByTestId('decision-stage1-btn-dec-pending-mismatch'));
    fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-pending-mismatch'));

    await waitFor(() => {
      expect(
        screen.getByTestId('decision-state-badge-dec-pending-mismatch'),
      ).toHaveAttribute('data-decision-state', 'answer_pending');
    });

    // 1st reconcile: pending -> stays locked
    fireEvent.click(screen.getByTestId('decision-lookup-btn-dec-pending-mismatch'));
    await waitFor(() => {
      expect(onReconcile).toHaveBeenCalledTimes(1);
      expect(
        screen.getByTestId('decision-error-alert-dec-pending-mismatch'),
      ).toHaveTextContent('处理中');
    });
    expect(
      screen.getByTestId('decision-state-badge-dec-pending-mismatch'),
    ).toHaveAttribute('data-decision-state', 'answer_pending');

    // 2nd reconcile: mismatched operationId -> MUST NOT unlock!
    fireEvent.click(screen.getByTestId('decision-lookup-btn-dec-pending-mismatch'));
    await waitFor(() => {
      expect(onReconcile).toHaveBeenCalledTimes(2);
      expect(
        screen.getByTestId('decision-error-alert-dec-pending-mismatch'),
      ).toHaveTextContent('不匹配');
    });
    expect(
      screen.getByTestId('decision-state-badge-dec-pending-mismatch'),
    ).toHaveAttribute('data-decision-state', 'answer_pending');

    // 3rd reconcile: access_lost -> masks card and invokes onSessionRevoked
    fireEvent.click(screen.getByTestId('decision-lookup-btn-dec-pending-mismatch'));
    await waitFor(() => {
      expect(screen.getByText('查看权限已失效')).toBeInTheDocument();
    });
    expect(onSessionRevoked).toHaveBeenCalledWith('会话已撤权失效');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('clears old selection and triggers refresh when reconcile reveals card version changed', async () => {
    const onRefreshDecision = vi.fn();
    const onSubmit = vi.fn(async () => {
      throw new Error('network lost');
    });
    const onLookup = vi.fn(
      async (): Promise<DecisionSubmitResult> => ({
        ok: false,
        httpStatus: 409,
        code: 'DECISION_RECEIPT_UNVERIFIED',
        message: '原决定回执待核。',
      }),
    );
    const onReconcile = vi.fn(
      async (
        req: DecisionReconcileRequest,
      ): Promise<DecisionOperationReconcileResult> => ({
        status: 'rejected',
        operationId: req.operationId,
        decisionId: req.decisionId,
        decisionVersion: 1,
        currentDecisionVersion: 2,
        decisionStillAnswerable: true,
        versionChanged: true,
        canResetChallengeAndReconfirm: false,
        reason: '原决定已更新至版本 2',
        retryable: false,
      }),
    );

    render(
      <NeedsYouDecisionCard
        decision={buildHighRiskDecision({ id: 'dec-ver-changed', riskLevel: 'low', requiresDoubleConfirm: false })}
        onSubmitDecision={onSubmit}
        onLookupDecision={onLookup}
        onReconcileDecisionOperation={onReconcile}
        onRefreshDecision={onRefreshDecision}
      />,
    );

    const optRadio = screen.getByLabelText(/首批安排 6 家/) as HTMLInputElement;
    fireEvent.click(optRadio);
    expect(optRadio.checked).toBe(true);
    fireEvent.click(screen.getByTestId('decision-stage1-btn-dec-ver-changed'));
    fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-ver-changed'));

    await waitFor(() => {
      expect(
        screen.getByTestId('decision-state-badge-dec-ver-changed'),
      ).toHaveAttribute('data-decision-state', 'answer_pending');
    });

    fireEvent.click(screen.getByTestId('decision-lookup-btn-dec-ver-changed'));

    await waitFor(() => {
      expect(onRefreshDecision).toHaveBeenCalledWith('dec-ver-changed');
    });
    // Old option MUST be cleared and stage1 button disabled until user re-selects
    expect(
      (screen.getByLabelText(/首批安排 6 家/) as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      screen.getByTestId('decision-stage1-btn-dec-ver-changed'),
    ).toBeDisabled();
    expect(
      screen.getByTestId('decision-error-alert-dec-ver-changed'),
    ).toHaveTextContent('版本已变更');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('preserves pending operation handle across unmount/cancel and remount with ZERO automatic resubmission', async () => {
    const decision = buildHighRiskDecision({
      id: 'dec-unmount-persist',
      riskLevel: 'low',
      requiresDoubleConfirm: false,
    });
    const onSubmit = vi.fn(
      async (_payload: Wb30DecisionSubmitPayload): Promise<DecisionSubmitResult> => {
        throw new Error('offline during submit');
      },
    );
    const onLookup = vi.fn(
      async (): Promise<DecisionSubmitResult> => ({
        ok: false,
        httpStatus: 409,
        code: 'DECISION_RECEIPT_UNVERIFIED',
        message: '原决定回执待核。',
      }),
    );
    const onReconcile = vi.fn(
      async (
        req: DecisionReconcileRequest,
      ): Promise<DecisionOperationReconcileResult> => ({
        status: 'committed',
        operationId: req.operationId,
        decisionId: req.decisionId,
        decisionVersion: 2,
        selectedOptionIds: ['six'],
        receipt: {
          receiptId: 'rcpt_after_remount_reconcile',
          persistedAt: '2026-12-30T09:10:00.000Z',
          serverVerified: true,
        },
      }),
    );

    const firstRender = render(
      <NeedsYouDecisionCard
        decision={decision}
        onSubmitDecision={onSubmit}
        onLookupDecision={onLookup}
        onReconcileDecisionOperation={onReconcile}
      />,
    );

    fireEvent.click(screen.getByLabelText(/首批安排 6 家/));
    fireEvent.click(screen.getByTestId('decision-stage1-btn-dec-unmount-persist'));
    fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-unmount-persist'));

    await waitFor(() => {
      expect(
        screen.getByTestId('decision-state-badge-dec-unmount-persist'),
      ).toHaveAttribute('data-decision-state', 'answer_pending');
    });
    const originalOperationId = onSubmit.mock.calls[0]?.[0]?.operationId;
    expect(originalOperationId).toBeTruthy();

    // Simulate user closing/canceling drawer (unmount) and reopening later (remount)
    firstRender.unmount();

    render(
      <NeedsYouDecisionCard
        decision={decision}
        onSubmitDecision={onSubmit}
        onLookupDecision={onLookup}
        onReconcileDecisionOperation={onReconcile}
      />,
    );

    // Must IMMEDIATELY restore answer_pending lock with exact same operationId and ZERO auto-submit!
    expect(
      screen.getByTestId('decision-state-badge-dec-unmount-persist'),
    ).toHaveAttribute('data-decision-state', 'answer_pending');
    expect(
      screen.getByTestId('decision-card-dec-unmount-persist'),
    ).toHaveAttribute('data-pending-operation-id', originalOperationId);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // Clicking lookup after remount reconciles using the preserved original operationId
    fireEvent.click(screen.getByTestId('decision-lookup-btn-dec-unmount-persist'));

    await waitFor(() => {
      expect(onReconcile).toHaveBeenCalledTimes(1);
      expect(
        screen.getByTestId('decision-state-badge-dec-unmount-persist'),
      ).toHaveAttribute('data-decision-state', 'approved_persisted');
    });
    expect(onReconcile.mock.calls[0]![0].operationId).toBe(originalOperationId);
    expect(
      screen.getByTestId('decision-receipt-dec-unmount-persist'),
    ).toHaveTextContent('rcpt_after_remount_reconcile');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
