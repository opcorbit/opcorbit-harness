/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
'use client';

import { useCallback, useState, type CSSProperties } from 'react';
import { BetsLaneRouterCard } from './BetsLaneRouterCard';
import { ReviewBar } from './ReviewBar';
import { SevenPrinciplesBoardCard } from './SevenPrinciplesBoardCard';
import { SpecConflictGateCard } from './SpecConflictGateCard';
import type { LaneId } from './lane-router-logic';
import type { CardReview, CardVerdict } from './principles-logic';

type CardId = 'card-1-bets-lane' | 'card-2-spec-gate' | 'card-3-seven-principles';

interface CardMeta {
  readonly id: CardId;
  readonly step: string;
  readonly shortTitle: string;
  readonly reviewTitle: string;
}

const PROTOTYPE_CARDS: readonly CardMeta[] = [
  {
    id: 'card-1-bets-lane',
    step: '卡 1 / 3',
    shortTitle: '90-Day Bets 三通道建单',
    reviewTitle: '卡 1 · 90-Day Bets 三通道建单',
  },
  {
    id: 'card-2-spec-gate',
    step: '卡 2 / 3',
    shortTitle: 'Spec 冲突裁决门禁',
    reviewTitle: '卡 2 · Spec 冲突裁决门禁',
  },
  {
    id: 'card-3-seven-principles',
    step: '卡 3 / 3',
    shortTitle: '内外双循环 7/7 验收证据',
    reviewTitle: '卡 3 · 内外双循环 7/7 验收证据',
  },
];

const LANE_LABELS: Readonly<Record<LaneId, string>> = {
  fast: '通道 0 · 快车道',
  prototype: '通道 1 · 原型优先',
  hardened: '通道 2 · 强化交付',
};

const VERDICT_META: Readonly<
  Record<CardVerdict, { label: string; color: string; bg: string; border: string }>
> = {
  undecided: {
    label: '未表态',
    color: '#4b5c6c',
    bg: '#f1f4f7',
    border: '#d6dbe1',
  },
  approve: {
    label: '同意',
    color: '#155b3b',
    bg: '#eaf5ee',
    border: '#b7dec7',
  },
  reject: {
    label: '拒绝',
    color: '#922c24',
    bg: '#faedeb',
    border: '#efc4be',
  },
  revise: {
    label: '补充建议改思路',
    color: '#704800',
    bg: '#fff4dc',
    border: '#ebd09a',
  },
};

const INITIAL_REVIEWS: Readonly<Record<CardId, CardReview>> = {
  'card-1-bets-lane': { verdict: 'undecided', note: '' },
  'card-2-spec-gate': { verdict: 'undecided', note: '' },
  'card-3-seven-principles': { verdict: 'undecided', note: '' },
};

const PILL_BASE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  padding: '4px 10px',
  borderRadius: 999,
  fontSize: 12.5,
  fontWeight: 600,
  lineHeight: 1.4,
  maxWidth: '100%',
  overflowWrap: 'anywhere',
};

const CARD_GROUP_STYLE: CSSProperties = {
  display: 'grid',
  gap: '0.65rem',
  minWidth: 0,
};

const STEP_LABEL_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  flexWrap: 'wrap',
  gap: 8,
  fontSize: 12.5,
  fontWeight: 650,
  color: '#4b5c6c',
  paddingInline: 2,
};

function isKnownCardId(value: string): value is CardId {
  return (
    value === 'card-1-bets-lane' ||
    value === 'card-2-spec-gate' ||
    value === 'card-3-seven-principles'
  );
}

export function AiOsProtoWorkbench() {
  const [activeLane, setActiveLane] = useState<LaneId>('prototype');
  const [specGateUnlocked, setSpecGateUnlocked] = useState(false);
  const [reviews, setReviews] = useState<Readonly<Record<CardId, CardReview>>>(INITIAL_REVIEWS);

  const handleVerdictChange = useCallback(
    (cardId: string, verdict: CardVerdict, note: string) => {
      if (!isKnownCardId(cardId)) return;
      setReviews((current) => ({
        ...current,
        [cardId]: { verdict, note },
      }));
    },
    [],
  );

  const reviewValues = PROTOTYPE_CARDS.map((card) => reviews[card.id]);
  const approveCount = reviewValues.filter((item) => item.verdict === 'approve').length;
  const rejectCount = reviewValues.filter((item) => item.verdict === 'reject').length;
  const reviseCount = reviewValues.filter((item) => item.verdict === 'revise').length;
  const decidedCount = approveCount + rejectCount + reviseCount;
  const totalCount = PROTOTYPE_CARDS.length;

  return (
    <div
      data-proto-ai-os-root="true"
      style={{
        boxSizing: 'border-box',
        width: '100%',
        minHeight: '100vh',
        background: '#f3f5f8',
        color: '#17242f',
        padding: 'clamp(12px, 2.5vw, 28px) clamp(12px, 2.5vw, 24px) 48px',
        overflowWrap: 'anywhere',
      }}
    >
      <main
        style={{
          maxWidth: 1040,
          width: '100%',
          margin: '0 auto',
          display: 'grid',
          gap: '1.35rem',
          minWidth: 0,
        }}
      >
        <header
          aria-label="原型沙箱横幅与表态汇总"
          style={{
            boxSizing: 'border-box',
            width: '100%',
            minWidth: 0,
            background: '#ffffff',
            border: '1px solid #d0d7de',
            borderLeft: '4px solid #164b42',
            borderRadius: 16,
            padding: 'clamp(14px, 2.5vw, 22px)',
            display: 'grid',
            gap: '0.85rem',
            boxShadow: '0 1px 2px rgba(23, 36, 47, 0.04)',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <span
              style={{
                ...PILL_BASE,
                background: '#edf7f1',
                color: '#164b42',
                border: '1px solid #b8d8c7',
              }}
            >
              SANDBOX PREVIEW
            </span>
            <span
              style={{
                ...PILL_BASE,
                background: '#f5f7f9',
                color: '#344454',
                border: '1px solid #dce1e6',
              }}
            >
              纯内存态 · 刷新即重置
            </span>
          </div>

          <h1
            style={{
              margin: 0,
              fontSize: 'clamp(1.125rem, 2.2vw, 1.45rem)',
              lineHeight: 1.35,
              fontWeight: 700,
              color: '#17242f',
              letterSpacing: '-0.01em',
            }}
          >
            0→1 Throwaway Prototype · 沙箱预演模式（零后端写入、零真实外部调用、仅用于逐卡体验与决策审阅）
          </h1>

          <div
            aria-live="polite"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px 14px',
              paddingTop: 10,
              borderTop: '1px solid #ebedf0',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <strong style={{ fontSize: 13.5, color: '#17242f' }}>
                3 卡审阅进度：{decidedCount} / {totalCount}
              </strong>
              <span
                style={{
                  ...PILL_BASE,
                  background: VERDICT_META.approve.bg,
                  color: VERDICT_META.approve.color,
                  border: `1px solid ${VERDICT_META.approve.border}`,
                }}
              >
                同意 {approveCount}
              </span>
              <span
                style={{
                  ...PILL_BASE,
                  background: VERDICT_META.reject.bg,
                  color: VERDICT_META.reject.color,
                  border: `1px solid ${VERDICT_META.reject.border}`,
                }}
              >
                拒绝 {rejectCount}
              </span>
              <span
                style={{
                  ...PILL_BASE,
                  background: VERDICT_META.revise.bg,
                  color: VERDICT_META.revise.color,
                  border: `1px solid ${VERDICT_META.revise.border}`,
                }}
              >
                补充建议 {reviseCount}
              </span>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <span
                style={{
                  ...PILL_BASE,
                  background: '#f5f7f9',
                  color: '#17242f',
                  border: '1px solid #dce1e6',
                }}
              >
                卡 1：{LANE_LABELS[activeLane]}
              </span>
              <span
                style={{
                  ...PILL_BASE,
                  background: specGateUnlocked ? '#edf7f1' : '#fff2f0',
                  color: specGateUnlocked ? '#17563b' : '#872822',
                  border: `1px solid ${specGateUnlocked ? '#b7dec7' : '#efc4be'}`,
                }}
              >
                卡 2 门禁：{specGateUnlocked ? '已解锁' : '已锁定'}
              </span>
            </div>
          </div>

          <nav
            aria-label="预演卡片导航"
            style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}
          >
            {PROTOTYPE_CARDS.map((card) => {
              const verdictStyle = VERDICT_META[reviews[card.id].verdict];
              return (
                <a
                  key={card.id}
                  href={`#${card.id}`}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '6px 10px',
                    borderRadius: 8,
                    border: '1px solid #d6dbe1',
                    background: '#fafbfc',
                    color: '#17242f',
                    fontSize: 12.5,
                    fontWeight: 550,
                    textDecoration: 'none',
                  }}
                >
                  <span>{card.step} · {card.shortTitle}</span>
                  <span
                    style={{
                      padding: '1px 7px',
                      borderRadius: 999,
                      background: verdictStyle.bg,
                      color: verdictStyle.color,
                      fontSize: 11.5,
                      fontWeight: 650,
                    }}
                  >
                    {verdictStyle.label}
                  </span>
                </a>
              );
            })}
          </nav>
        </header>

        <div id="card-1-bets-lane" style={CARD_GROUP_STYLE}>
          <div style={STEP_LABEL_STYLE}>
            <span>卡 1 / 3 · 90-Day Bets 三通道建单</span>
            <span>实时回调：{LANE_LABELS[activeLane]}</span>
          </div>
          <BetsLaneRouterCard onLaneChange={setActiveLane} />
          <ReviewBar
            cardId="card-1-bets-lane"
            cardTitle="卡 1 · 90-Day Bets 三通道建单"
            onVerdictChange={handleVerdictChange}
          />
        </div>

        <div id="card-2-spec-gate" style={CARD_GROUP_STYLE}>
          <div style={STEP_LABEL_STYLE}>
            <span>卡 2 / 3 · Spec 冲突裁决门禁</span>
            <span>门禁状态：{specGateUnlocked ? 'Plan / Build 已解锁' : 'Plan / Build 已锁定'}</span>
          </div>
          <SpecConflictGateCard onGateChange={setSpecGateUnlocked} />
          <ReviewBar
            cardId="card-2-spec-gate"
            cardTitle="卡 2 · Spec 冲突裁决门禁"
            onVerdictChange={handleVerdictChange}
          />
        </div>

        <div id="card-3-seven-principles" style={CARD_GROUP_STYLE}>
          <div style={STEP_LABEL_STYLE}>
            <span>卡 3 / 3 · 内外双循环 7/7 验收证据</span>
            <span>演示模式 · 独立外循环与环境门禁</span>
          </div>
          <SevenPrinciplesBoardCard />
          <ReviewBar
            cardId="card-3-seven-principles"
            cardTitle="卡 3 · 内外双循环 7/7 验收证据"
            onVerdictChange={handleVerdictChange}
          />
        </div>

        <footer
          aria-label="底部审阅表态汇总"
          style={{
            boxSizing: 'border-box',
            width: '100%',
            minWidth: 0,
            background: '#ffffff',
            border: '1px solid #dce1e6',
            borderRadius: 16,
            padding: 'clamp(14px, 2.5vw, 22px)',
            display: 'grid',
            gap: '0.85rem',
          }}
        >
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: '#17242f' }}>
              三卡审阅表态汇总（纯内存态）
            </h2>
            <span
              style={{
                ...PILL_BASE,
                background: decidedCount === totalCount ? '#eaf5ee' : '#f1f4f7',
                color: decidedCount === totalCount ? '#155b3b' : '#344454',
                border: `1px solid ${decidedCount === totalCount ? '#b7dec7' : '#d6dbe1'}`,
              }}
            >
              已表态 {decidedCount} / {totalCount}
            </span>
          </div>

          <ul
            style={{
              listStyle: 'none',
              margin: 0,
              padding: 0,
              display: 'grid',
              gap: 8,
            }}
          >
            {PROTOTYPE_CARDS.map((card) => {
              const review = reviews[card.id];
              const verdictStyle = VERDICT_META[review.verdict];
              return (
                <li
                  key={card.id}
                  style={{
                    display: 'grid',
                    gap: 4,
                    padding: '10px 12px',
                    borderRadius: 10,
                    border: '1px solid #e6e9ed',
                    background: '#fafbfc',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <strong style={{ fontSize: 13.5, color: '#17242f' }}>
                      {card.reviewTitle}
                    </strong>
                    <span
                      style={{
                        ...PILL_BASE,
                        background: verdictStyle.bg,
                        color: verdictStyle.color,
                        border: `1px solid ${verdictStyle.border}`,
                      }}
                    >
                      {verdictStyle.label}
                    </span>
                  </div>
                  {review.note && (
                    <p style={{ margin: 0, fontSize: 13, color: '#4b5c6c' }}>
                      补充建议：{review.note}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>

          <p style={{ margin: 0, fontSize: 12.5, color: '#4b5c6c' }}>
            0→1 Throwaway Prototype 仅运行于本地浏览器内存态，零后端写入、零真实外部调用；刷新或关闭页面即重置。
          </p>
        </footer>
      </main>
    </div>
  );
}
