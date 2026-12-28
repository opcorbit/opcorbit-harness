import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NeedsYouDecisionCard } from '../components/NeedsYouDecisionCard';
import type {
  DecisionSubmitPayload,
  DecisionSubmitResult,
  NeedsYouDecisionItem,
} from '../types';

function buildDecision(
  overrides: Partial<NeedsYouDecisionItem> = {},
): NeedsYouDecisionItem {
  return {
    id: 'dec-001',
    botId: 'bot-ops',
    botName: 'Ops Bot',
    title: '确认对外发布变更单',
    summary: '核对版本号与回滚方案后，决定是否放行变更。',
    targetLabel: 'release/v1.2',
    mode: 'single',
    riskLevel: 'low',
    state: 'read',
    options: [
      {
        id: 'opt-approve',
        label: '放行并记录审计',
        recommended: true,
      },
      {
        id: 'opt-hold',
        label: '暂缓并退回补充材料',
      },
    ],
    createdAt: '2026-12-28T12:00:00Z',
    ...overrides,
  };
}

describe('NeedsYouDecisionCard — strict 4-state anti-fake-green guarantees', () => {
  it('never displays read state as approved, transitions pending_verify -> approved_persisted ONLY with valid server receipt', async () => {
    let resolveRequest!: (value: DecisionSubmitResult) => void;
    const submitSpy = vi.fn(
      (_payload: DecisionSubmitPayload) =>
        new Promise<DecisionSubmitResult>((resolve) => {
          resolveRequest = resolve;
        }),
    );

    render(
      <NeedsYouDecisionCard
        decision={buildDecision()}
        onSubmitDecision={submitSpy}
      />,
    );

    // 1. Initial `read` state is NEVER green/approved
    const badge = screen.getByTestId('decision-state-badge-dec-001');
    expect(badge).toHaveAttribute('data-decision-state', 'read');
    expect(badge).toHaveTextContent('已读');
    expect(badge).not.toHaveTextContent('服务端已落库批准');
    expect(screen.queryByTestId('decision-receipt-dec-001')).not.toBeInTheDocument();

    // Low-risk card may show default recommendation tag
    expect(screen.getByTestId('option-recommended-opt-approve')).toBeInTheDocument();

    // Stage 1 requires selecting an option first
    const stage1Btn = screen.getByTestId('decision-stage1-btn-dec-001');
    expect(stage1Btn).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/放行并记录审计/));
    expect(stage1Btn).toBeEnabled();
    fireEvent.click(stage1Btn);

    // Stage 2 confirmation panel appears
    expect(screen.getByTestId('decision-stage2-panel-dec-001')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-001'));

    // 2. While awaiting server response, state is strictly `pending_verify` (NOT green)
    expect(badge).toHaveAttribute('data-decision-state', 'pending_verify');
    expect(badge).toHaveTextContent('提交待核');
    expect(submitSpy).toHaveBeenCalledTimes(1);
    const submittedPayload = submitSpy.mock.calls[0]?.[0];
    expect(submittedPayload?.selectedOptionIds).toEqual(['opt-approve']);
    expect(
      Date.parse(submittedPayload!.confirmedStage2At) >
        Date.parse(submittedPayload!.confirmedStage1At),
    ).toBe(true);

    // 3. Server responds with verified persistence receipt -> NOW becomes `approved_persisted`
    resolveRequest({
      ok: true,
      httpStatus: 200,
      state: 'approved_persisted',
      receipt: {
        receiptId: 'rcpt_srv_987654',
        persistedAt: '2026-12-28T12:00:05Z',
        serverVerified: true,
        httpStatus: 200,
        controlEpoch: 42,
      },
    });

    await waitFor(() => {
      expect(badge).toHaveAttribute('data-decision-state', 'approved_persisted');
    });
    expect(badge).toHaveTextContent('服务端已落库批准');
    expect(screen.getByTestId('decision-receipt-dec-001')).toHaveTextContent(
      'rcpt_srv_987654',
    );
  });

  it('hides default recommendation badge for high/critical risk actions and supports multi-select', async () => {
    const submitSpy = vi.fn(
      async (_payload: DecisionSubmitPayload): Promise<DecisionSubmitResult> => ({
        ok: true,
        state: 'approved_persisted',
        receipt: {
          receiptId: 'rcpt_multi_001',
          persistedAt: '2026-12-28T12:01:00Z',
          serverVerified: true,
        },
      }),
    );

    render(
      <NeedsYouDecisionCard
        decision={buildDecision({
          id: 'dec-high',
          mode: 'multi',
          riskLevel: 'high',
          options: [
            { id: 'a', label: '清理生产缓存', recommended: true, destructive: true },
            { id: 'b', label: '同步重建索引' },
          ],
        })}
        onSubmitDecision={submitSpy}
      />,
    );

    expect(screen.getByTestId('high-risk-notice-dec-high')).toBeInTheDocument();
    expect(screen.queryByTestId('option-recommended-a')).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/清理生产缓存/));
    fireEvent.click(screen.getByLabelText(/同步重建索引/));
    fireEvent.click(screen.getByTestId('decision-stage1-btn-dec-high'));
    fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-high'));

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1);
    });
    expect(submitSpy.mock.calls[0]?.[0]?.selectedOptionIds).toEqual(['a', 'b']);
  });

  it('refuses to turn green when server omits receipt, returns HTTP 409, or network throws', async () => {
    // Case A: Server returns ok:true but missing valid receiptId
    const missingReceiptSubmit = vi.fn(async () => ({
      ok: true as const,
      state: 'approved_persisted' as const,
      receipt: {
        receiptId: '',
        persistedAt: '2026-12-28T12:02:00Z',
        serverVerified: true as const,
      },
    }));

    const { unmount } = render(
      <NeedsYouDecisionCard
        decision={buildDecision({ id: 'dec-no-rcpt' })}
        onSubmitDecision={missingReceiptSubmit}
      />,
    );

    fireEvent.click(screen.getByLabelText(/放行并记录审计/));
    fireEvent.click(screen.getByTestId('decision-stage1-btn-dec-no-rcpt'));
    fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-no-rcpt'));

    await waitFor(() => {
      expect(screen.getByTestId('decision-error-alert-dec-no-rcpt')).toBeInTheDocument();
    });
    expect(screen.getByTestId('decision-state-badge-dec-no-rcpt')).toHaveAttribute(
      'data-decision-state',
      'read',
    );
    expect(screen.queryByTestId('decision-receipt-dec-no-rcpt')).not.toBeInTheDocument();
    unmount();

    // Case B: HTTP 409 conflict
    const conflictSubmit = vi.fn(async (): Promise<DecisionSubmitResult> => ({
      ok: false,
      httpStatus: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: '审批已被其他操作员更新（409）',
    }));

    const res409 = render(
      <NeedsYouDecisionCard
        decision={buildDecision({ id: 'dec-409' })}
        onSubmitDecision={conflictSubmit}
      />,
    );
    fireEvent.click(screen.getByLabelText(/放行并记录审计/));
    fireEvent.click(screen.getByTestId('decision-stage1-btn-dec-409'));
    fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-409'));

    await waitFor(() => {
      expect(screen.getByTestId('decision-error-alert-dec-409')).toHaveTextContent('409');
    });
    expect(screen.getByTestId('decision-state-badge-dec-409')).toHaveAttribute(
      'data-decision-state',
      'read',
    );
    res409.unmount();

    // Case C: Network offline rejection
    const offlineSubmit = vi.fn(async () => {
      throw new Error('Failed to fetch');
    });

    render(
      <NeedsYouDecisionCard
        decision={buildDecision({ id: 'dec-offline' })}
        onSubmitDecision={offlineSubmit}
      />,
    );
    fireEvent.click(screen.getByLabelText(/放行并记录审计/));
    fireEvent.click(screen.getByTestId('decision-stage1-btn-dec-offline'));
    fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-offline'));

    await waitFor(() => {
      expect(screen.getByTestId('decision-error-alert-dec-offline')).toHaveTextContent(
        'Failed to fetch',
      );
    });
    expect(screen.getByTestId('decision-state-badge-dec-offline')).toHaveAttribute(
      'data-decision-state',
      'read',
    );
  });

  it('transitions to revoked and disables controls on HTTP 401 or pre-revoked state, and blocks unverified approved_persisted props', async () => {
    const onSessionRevoked = vi.fn();
    const unauthorizedSubmit = vi.fn(async (): Promise<DecisionSubmitResult> => ({
      ok: false,
      httpStatus: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message: '会话已撤权失效',
      revoked: true,
    }));

    const { unmount } = render(
      <NeedsYouDecisionCard
        decision={buildDecision({ id: 'dec-401' })}
        onSubmitDecision={unauthorizedSubmit}
        onSessionRevoked={onSessionRevoked}
      />,
    );

    fireEvent.click(screen.getByLabelText(/放行并记录审计/));
    fireEvent.click(screen.getByTestId('decision-stage1-btn-dec-401'));
    fireEvent.click(screen.getByTestId('decision-stage2-submit-dec-401'));

    await waitFor(() => {
      expect(screen.getByTestId('decision-state-badge-dec-401')).toHaveAttribute(
        'data-decision-state',
        'revoked',
      );
    });
    expect(onSessionRevoked).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText(/放行并记录审计/)).toBeDisabled();
    expect(screen.queryByTestId('decision-stage1-btn-dec-401')).not.toBeInTheDocument();
    unmount();

    // Defensive check: caller passes approved_persisted WITHOUT valid receipt -> downgraded to pending_verify!
    render(
      <NeedsYouDecisionCard
        decision={buildDecision({
          id: 'dec-fake-prop',
          state: 'approved_persisted',
          receipt: null,
        })}
        onSubmitDecision={vi.fn()}
      />,
    );
    expect(screen.getByTestId('decision-state-badge-dec-fake-prop')).toHaveAttribute(
      'data-decision-state',
      'pending_verify',
    );
  });
});
