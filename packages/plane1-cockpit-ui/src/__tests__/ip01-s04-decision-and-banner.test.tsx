import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ByosBoundaryBanner } from '../components/ByosBoundaryBanner';
import { NeedsYouDecisionCard } from '../components/NeedsYouDecisionCard';
import type { NeedsYouDecisionItem } from '../types';

const base: NeedsYouDecisionItem = {
  id: 'sample', botId: 'bot', botName: 'Bot', title: '受限标题', summary: '受限概要',
  mode: 'single', riskLevel: 'low', state: 'read', isRead: true,
  options: [{ id: 'reject', label: '拒绝执行' }], createdAt: '2025-01-01T00:00:00.000Z',
};
const receipt = {
  receiptId: 'rcpt_sample', persistedAt: '2025-01-01T00:00:00.000Z', serverVerified: true as const,
};
const rejected = { ok: true as const, state: 'rejected' as const, receipt };

function submitRefusal() {
  fireEvent.click(screen.getByRole('radio', { name: '拒绝执行' }));
  fireEvent.click(screen.getByTestId('decision-stage1-btn-sample'));
  fireEvent.click(screen.getByTestId('decision-stage2-submit-sample'));
}

describe('IP01 S04 decision states', () => {
  it('shows successful rejection and its receipt without session revocation', async () => {
    const onSessionRevoked = vi.fn();
    render(<NeedsYouDecisionCard decision={base} onSubmitDecision={async () => rejected}
      onSessionRevoked={onSessionRevoked} />);
    submitRefusal();
    expect(await screen.findByTestId('decision-receipt-sample')).toHaveTextContent('rcpt_sample');
    expect(screen.getByRole('status')).toHaveTextContent('已记录拒绝');
    expect(onSessionRevoked).not.toHaveBeenCalled();
  });

  it('only looks up the original decision after losing the response', async () => {
    const onSubmitDecision = vi.fn().mockRejectedValue(new Error('synthetic lost response'));
    const onLookupDecision = vi.fn().mockResolvedValue(rejected);
    render(<NeedsYouDecisionCard decision={base} onSubmitDecision={onSubmitDecision}
      onLookupDecision={onLookupDecision} />);
    submitRefusal();
    expect(await screen.findByText('答复待核')).toBeVisible();
    const lookup = await screen.findByRole('button', { name: '查询原决定' });
    fireEvent.click(lookup);
    expect(await screen.findByText('已记录拒绝')).toBeVisible();
    expect(onLookupDecision).toHaveBeenCalledWith('sample');
    expect(onSubmitDecision).toHaveBeenCalledTimes(1);
  });

  it('reconciles a reopened rejection whose initial projection lacked a verified receipt', async () => {
    const onLookupDecision = vi.fn().mockResolvedValue(rejected);
    render(<NeedsYouDecisionCard decision={{ ...base, state: 'rejected', receipt: null }}
      onSubmitDecision={vi.fn()} onLookupDecision={onLookupDecision} />);
    fireEvent.click(screen.getByRole('button', { name: '查询原决定' }));
    expect(await screen.findByText('已记录拒绝')).toBeVisible();
    expect(screen.getByTestId('decision-receipt-sample')).toHaveTextContent('rcpt_sample');
  });

  it('keeps visible details for a stale submitted policy version while the original decision is pending', async () => {
    render(<NeedsYouDecisionCard decision={base}
      onSubmitDecision={async () => ({
        ok: false, httpStatus: 409, code: 'STALE_POLICY_EPOCH', message: 'fixture stale',
      })} />);
    submitRefusal();
    expect(await screen.findByText('答复待核')).toBeVisible();
    expect(screen.getByText('受限概要')).toBeVisible();
  });

  it('renders a reopened refusal separately from revoked execution, then removes all restricted content on access loss', () => {
    const onSubmitDecision = vi.fn();
    const { rerender } = render(<NeedsYouDecisionCard
      decision={{ ...base, state: 'rejected', receipt, executionPermission: 'revoked' }}
      onSubmitDecision={onSubmitDecision} />);
    expect(screen.getByText('已记录拒绝')).toBeVisible();
    expect(screen.getByText('执行许可已收回')).toBeVisible();
    rerender(<NeedsYouDecisionCard decision={{ ...base, state: 'access_lost', receipt }}
      onSubmitDecision={onSubmitDecision} />);
    expect(screen.getByText('查看权限已失效')).toBeVisible();
    expect(screen.queryByText('受限概要')).not.toBeInTheDocument();
    expect(screen.queryByText('受限标题')).not.toBeInTheDocument();
    expect(screen.queryByText('rcpt_sample')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });

  it('withholds approved execution visuals for a known decision with pending execution', () => {
    render(<NeedsYouDecisionCard decision={{ ...base, state: 'recorded_execution_pending', receipt }}
      onSubmitDecision={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('决定已记录，执行待核');
    expect(screen.getByRole('status')).not.toHaveAttribute('data-decision-state', 'approved_persisted');
    expect(screen.getByTestId('decision-receipt-sample')).toHaveTextContent('rcpt_sample');
  });
});

describe('IP01 S04 B5 banner', () => {
  it('matches the authoritative copy byte for byte and exposes both BYOS audit flags', () => {
    const identityContract = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../../../contracts/identity.ts'),
      'utf8',
    );
    const notice = identityContract.match(
      /INTERNAL_SELF_USE_NOTICE\s*=\s*\n?\s*'(内部自用模式[^']+)'/,
    )?.[1];
    expect(notice).toBeTruthy();
    const { rerender } = render(<ByosBoundaryBanner executionMode="byos_internal_self_use" />);
    const banner = screen.getByRole('banner');
    expect(screen.getByTestId('byos-boundary-notice-text').textContent).toBe(notice);
    expect(banner).toHaveAttribute('data-retry-interception-supported', 'false');
    expect(banner).toHaveAttribute('data-external-customer-delivery-blocked', 'true');
    rerender(<ByosBoundaryBanner executionMode="byok" />);
    expect(banner).not.toHaveAttribute('data-external-customer-delivery-blocked');
    expect(screen.getByTestId('byos-boundary-notice-text').textContent).not.toBe(notice);
  });

  it('allows the disclosure and controls to wrap independently without clipping the notice', () => {
    render(<ByosBoundaryBanner executionMode="byos_internal_self_use" onRequestModeChange={vi.fn()} />);
    const notice = screen.getByTestId('byos-boundary-notice-text');
    expect(notice).toHaveStyle({ overflowWrap: 'anywhere', whiteSpace: 'normal', minWidth: '0' });
    expect(notice.parentElement).toHaveStyle({ flexWrap: 'wrap' });
    expect(screen.getByRole('combobox', { name: '运行通道切换' })).toHaveStyle({ maxWidth: '100%' });
  });
});
