'use client';

import { AlertTriangle, CheckCircle2, Scale, ShieldAlert } from 'lucide-react';
import type { BlindReviewComparison, BlindReviewVerdict } from '../types';

export interface BlindReviewCompareViewProps {
  review: BlindReviewComparison;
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

/**
 * Inline side-by-side multi-model blind review comparison view.
 * Highlights verdicts, divergence points, and verifies each seat's `sha8` against dossierSha8.
 */
export function BlindReviewCompareView({
  review,
}: BlindReviewCompareViewProps) {
  const mismatchedSeats = review.seats.filter(
    (seat) => seat.sha8.toLowerCase() !== review.dossierSha8.toLowerCase(),
  );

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
          <span className="p1-badge">{review.seats.length} 席并排盲审</span>
        </div>
        <span
          className={
            mismatchedSeats.length > 0
              ? 'p1-badge p1-badge-danger p1-mono'
              : 'p1-badge p1-mono'
          }
          data-testid={`blind-review-dossier-sha8-${review.reviewId}`}
        >
          Dossier sha8: {review.dossierSha8}
          {mismatchedSeats.length > 0
            ? ` · ${mismatchedSeats.length} 席校对不一致`
            : ' · 全席一致'}
        </span>
      </div>

      {review.seats.length === 0 ? (
        <div className="p1-muted">暂无盲审席位返回结论。</div>
      ) : (
        <div className="p1-blind-grid" data-testid="blind-review-seats-grid">
          {review.seats.map((seat) => {
            const verdictMeta = VERDICT_META[seat.verdict];
            const shaMatches =
              seat.sha8.toLowerCase() === review.dossierSha8.toLowerCase();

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
                    }}
                  >
                    {shaMatches ? (
                      <CheckCircle2 size={11} aria-hidden="true" />
                    ) : (
                      <ShieldAlert size={11} aria-hidden="true" />
                    )}
                    sha8: {seat.sha8}
                    {!shaMatches ? ' (失配)' : ''}
                  </span>
                  {typeof seat.latencyMs === 'number' && (
                    <span className="p1-muted">{seat.latencyMs}ms</span>
                  )}
                </footer>
              </article>
            );
          })}
        </div>
      )}

      {review.divergencePoints.length > 0 && (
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
            <span>分歧点 ({review.divergencePoints.length})</span>
          </div>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {review.divergencePoints.map((point, index) => (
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
          sha8 校对注脚：基准 <code className="p1-mono">{review.dossierSha8}</code> · 校验时间 {review.createdAt}
        </span>
        {review.conclusion && <span>裁决摘要：{review.conclusion}</span>}
      </div>
    </section>
  );
}
