'use client';

import { useId, useState } from 'react';
import type { CSSProperties } from 'react';
import { applyCardVerdict } from './principles-logic';
import type { CardReview, CardVerdict } from './principles-logic';

interface ReviewBarProps {
  cardId: string;
  cardTitle: string;
  onVerdictChange?: (cardId: string, verdict: CardVerdict, note: string) => void;
}

const VERDICT_LABELS: Readonly<Record<CardVerdict, string>> = {
  undecided: '未表态',
  approve: '同意',
  reject: '拒绝',
  revise: '补充建议改思路',
};

const REVIEW_OPTIONS = ['approve', 'reject', 'revise'] as const;

const buttonStyle: CSSProperties = {
  boxSizing: 'border-box',
  maxWidth: '100%',
  minHeight: 44,
  padding: '6px 12px',
  border: '1px solid #a8b0ba',
  borderRadius: 8,
  background: '#fff',
  color: '#17202a',
  font: 'inherit',
  fontWeight: 600,
};

export function ReviewBar(props: ReviewBarProps) {
  return <CardReviewControls key={props.cardId} {...props} />;
}

function CardReviewControls({ cardId, cardTitle, onVerdictChange }: ReviewBarProps) {
  const headingId = useId();
  const noteId = useId();
  const [review, setReview] = useState<CardReview>({ verdict: 'undecided', note: '' });
  const [draftNote, setDraftNote] = useState<string | null>(null);

  function saveVerdict(verdict: CardVerdict, note?: string) {
    const nextReview = applyCardVerdict(review, verdict, note);
    setDraftNote(null);
    if (nextReview !== review) {
      setReview(nextReview);
      onVerdictChange?.(cardId, nextReview.verdict, nextReview.note);
    }
  }

  return (
    <section
      aria-labelledby={headingId}
      style={{
        boxSizing: 'border-box',
        minWidth: 0,
        width: '100%',
        padding: '12px 14px',
        border: '1px solid #d6dbe1',
        borderRadius: 12,
        background: '#fff',
        color: '#17202a',
        fontSize: 14,
        lineHeight: 1.5,
        overflowWrap: 'anywhere',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <h3 id={headingId} style={{ margin: 0, fontSize: 14 }}>审阅 · {cardTitle}</h3>
        <span
          role="status"
          style={{
            padding: '2px 8px',
            borderRadius: 999,
            background: '#eef1f4',
            color: '#303b49',
            fontSize: 12,
            fontWeight: 650,
          }}
        >
          {review.verdict === 'undecided' ? '未表态' : `本地已保存 · ${VERDICT_LABELS[review.verdict]}`}
        </span>
      </div>

      <div role="group" aria-label="审阅表态" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
        {REVIEW_OPTIONS.map((verdict) => {
          const selected = review.verdict === verdict && draftNote === null;
          return (
            <button
              key={verdict}
              type="button"
              aria-pressed={selected}
              aria-expanded={verdict === 'revise' ? draftNote !== null : undefined}
              onClick={() => {
                if (verdict === 'revise') {
                  setDraftNote(draftNote === null ? review.note : null);
                } else {
                  saveVerdict(verdict);
                }
              }}
              style={{
                ...buttonStyle,
                cursor: 'pointer',
                ...(selected ? { background: '#17202a', border: '1px solid #17202a', color: '#fff' } : {}),
              }}
            >
              {VERDICT_LABELS[verdict]}
            </button>
          );
        })}
      </div>

      {draftNote !== null && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (draftNote.trim()) saveVerdict('revise', draftNote);
          }}
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: 8, marginTop: 10 }}
        >
          <label htmlFor={noteId} style={{ flex: '1 1 180px', minWidth: 0, fontWeight: 600 }}>
            补充建议
            <input
              id={noteId}
              type="text"
              value={draftNote}
              onChange={(event) => setDraftNote(event.currentTarget.value)}
              style={{
                ...buttonStyle,
                display: 'block',
                width: '100%',
                minWidth: 0,
                marginTop: 4,
                fontWeight: 400,
              }}
            />
          </label>
          <button type="submit" disabled={!draftNote.trim()} style={buttonStyle}>保存</button>
        </form>
      )}

      {review.note && (
        <p style={{ margin: '8px 0 0', color: '#4b5563' }}>已保存建议 · {review.note}</p>
      )}
    </section>
  );
}
