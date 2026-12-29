'use client';

import { AlertTriangle, CheckCircle2, Scale, ShieldAlert } from 'lucide-react';
import type { BlindReviewComparison, BlindReviewFinding, BlindReviewSeat, BlindReviewVerdict } from '../types';

type CompareSeat = Omit<BlindReviewSeat, 'findings'> & {
  sha256?: string | null;
  usageTokens?: number | null;
  usageCostCents?: number | null;
  findings: Array<BlindReviewFinding & { evidenceRef?: string | null }>;
};

export interface BlindReviewCompareViewProps {
  review: Omit<BlindReviewComparison, 'seats'> & {
    mode?: 'ip01_two_seat';
    dossierSha256?: string | null;
    peerVerdictsHidden?: boolean;
    seats: CompareSeat[];
  };
}

const VERDICT_META: Record<
  BlindReviewVerdict,
  { label: string; className: string }
> = {
  pass: { label: '通过', className: 'p1-badge p1-badge-ok' },
  conditional: { label: '条件通过', className: 'p1-badge p1-badge-warn' },
  block: { label: '阻断', className: 'p1-badge p1-badge-danger' },
  abstain: { label: '弃权', className: 'p1-badge' },
};

const SEVERITY_CLASS: Record<'P0' | 'P1' | 'P2' | 'note', string> = {
  P0: 'p1-badge p1-badge-danger',
  P1: 'p1-badge p1-badge-warn',
  P2: 'p1-badge',
  note: 'p1-badge',
};

const SHA256_HEX = /^[0-9a-f]{64}$/i;

export function BlindReviewCompareView({
  review,
}: BlindReviewCompareViewProps) {
  const isTwoSeat = review.mode === 'ip01_two_seat';
  const compareFullDigest = isTwoSeat || review.dossierSha256 !== undefined;
  const digestLabel = compareFullDigest ? 'SHA-256' : 'sha8';
  const dossierDigest = compareFullDigest ? review.dossierSha256 : review.dossierSha8;
  const showReceipts = isTwoSeat
    ? review.peerVerdictsHidden === false &&
      review.seats.length === 2 &&
      ['RV1', 'RV2'].every((seatId) => review.seats.some((seat) => seat.seatId === seatId))
    : review.peerVerdictsHidden !== true;
  const seats = showReceipts ? review.seats.map((seat) => {
    const digest = compareFullDigest ? seat.sha256 : seat.sha8;
    const digestMissing = compareFullDigest && (
      !digest || !dossierDigest || !SHA256_HEX.test(digest) || !SHA256_HEX.test(dossierDigest)
    );
    return {
      seat,
      digest,
      digestMissing,
      shaMatches: !digestMissing && digest?.toLowerCase() === dossierDigest?.toLowerCase(),
    };
  }) : [];
  const mismatchedCount = seats.filter(({ shaMatches }) => !shaMatches).length;
  const divergencePoints = showReceipts ? review.divergencePoints : [];
  const verdictsDiffer = isTwoSeat && new Set(seats.map(({ seat }) => seat.verdict)).size > 1;
  const displayedDivergences = verdictsDiffer && divergencePoints.length === 0
    ? ['两席结论不同']
    : divergencePoints;

  return (
    <section
      className="p1-blind-review"
      aria-label={`多模型盲审对照：${review.title}`}
      data-testid={`blind-review-${review.reviewId}`}
    >
      <div className="p1-between" style={{ flexWrap: 'wrap' }}>
        <div className="p1-row">
          <Scale size={14} aria-hidden="true" />
          <strong>{review.title}</strong>
          <span className="p1-badge">{isTwoSeat ? 2 : review.seats.length} 席并排盲审</span>
        </div>
        <span
          className={
            mismatchedCount > 0
              ? 'p1-badge p1-badge-danger p1-mono'
              : 'p1-badge p1-mono'
          }
          data-testid={`blind-review-dossier-sha8-${review.reviewId}`}
        >
          {digestLabel} 原件摘要 {dossierDigest || '缺失'}
          {mismatchedCount > 0
            ? ` · ${mismatchedCount} 席校对不一致`
            : seats.length > 0 && ' · 全席一致'}
        </span>
      </div>

      {!showReceipts ? (
        <div className="p1-muted">评审意见仍封存，齐备揭示后可查看。</div>
      ) : seats.length === 0 ? (
        <div className="p1-muted">暂无盲审席位返回结论。</div>
      ) : (
        <div className="p1-blind-grid" data-testid="blind-review-seats-grid">
          {seats.map(({ seat, digest, digestMissing, shaMatches }) => {
            const verdictMeta = VERDICT_META[seat.verdict];

            return (
              <article
                key={seat.seatId}
                className="p1-blind-seat"
                data-testid={`blind-review-seat-${seat.seatId}`}
                data-sha-match={shaMatches ? 'true' : 'false'}
              >
                <div className="p1-between">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }} className="p1-truncate">
                      {seat.label}
                    </div>
                    <div className="p1-muted p1-truncate">{seat.engineLabel}</div>
                  </div>
                  <span className={verdictMeta.className}>
                    {verdictMeta.label}
                  </span>
                </div>

                <p style={{ margin: 0, fontSize: 12, color: 'var(--p1-sub-fg)' }}>
                  {seat.summary}
                </p>

                {seat.findings.length > 0 && (
                  <ul
                    style={{
                      margin: 0,
                      paddingLeft: 16,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      fontSize: 12,
                    }}
                  >
                    {seat.findings.map((finding, idx) => (
                      <li key={`${seat.seatId}-f-${idx}`}>
                        <span
                          className={SEVERITY_CLASS[finding.severity]}
                          style={{ marginRight: 5 }}
                        >
                          {finding.severity}
                        </span>
                        <span>{finding.text}</span>
                        {isTwoSeat && !finding.evidenceRef?.trim() && (
                          <span className="p1-badge p1-badge-warn" style={{ marginLeft: 5 }}>缺证</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}

                <footer
                  className="p1-between p1-mono"
                  style={{
                    marginTop: 'auto',
                    paddingTop: 6,
                    borderTop: '1px solid var(--p1-border)',
                    fontSize: 11,
                  }}
                >
                  <span
                    data-testid={`seat-sha8-${seat.seatId}`}
                    style={{
                      color: shaMatches ? 'var(--p1-muted-fg)' : 'var(--p1-red)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      overflowWrap: 'anywhere',
                      minWidth: 0,
                    }}
                  >
                    {shaMatches ? (
                      <CheckCircle2 size={11} aria-hidden="true" />
                    ) : (
                      <ShieldAlert size={11} aria-hidden="true" />
                    )}
                    <span>
                      {digestLabel} {digestMissing ? '缺失或无效' : digest}
                      {!digestMissing && !shaMatches && ' (失配)'}
                    </span>
                  </span>
                  {typeof seat.latencyMs === 'number' && (
                    <span className="p1-muted">{seat.latencyMs}ms</span>
                  )}
                </footer>
                {isTwoSeat && (
                  <div className="p1-muted">
                    {seat.usageTokens == null ? '用量未知' : `${seat.usageTokens} tokens`}
                    {' · '}
                    {seat.usageCostCents == null ? '费用未知' : `${seat.usageCostCents} 分`}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {displayedDivergences.length > 0 && (
        <div
          data-testid={`blind-review-divergences-${review.reviewId}`}
          style={{
            padding: '8px 10px',
            borderRadius: 5,
            border: '1px solid var(--p1-pending-border)',
            background: 'var(--p1-pending-bg)',
            color: 'var(--p1-pending-fg)',
            fontSize: 12,
          }}
        >
          <div className="p1-row" style={{ fontWeight: 600, marginBottom: 4 }}>
            <AlertTriangle size={13} aria-hidden="true" />
            <span>分歧点 ({displayedDivergences.length})</span>
          </div>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {displayedDivergences.map((point, index) => (
              <li key={`div-${index}`}>{point}</li>
            ))}
          </ul>
        </div>
      )}

      <div
        className="p1-between p1-muted"
        style={{ fontSize: 11, paddingTop: 2 }}
        data-testid={`blind-review-footnote-${review.reviewId}`}
      >
        <span>
          {digestLabel} 校对注脚：基准 <code className="p1-mono" style={{ overflowWrap: 'anywhere' }}>{dossierDigest || '缺失'}</code> · 校验时间 {review.createdAt}
        </span>
        {showReceipts && review.conclusion && <span>裁决摘要：{review.conclusion}</span>}
      </div>
    </section>
  );
}
