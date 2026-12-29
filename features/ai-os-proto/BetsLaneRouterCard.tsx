'use client';

import { useEffect, useEffectEvent, useId, useState, type CSSProperties } from 'react';
import {
  DEFAULT_OPEN_BETS,
  classifyWorkLane,
  type LaneAssessmentInput,
  type LaneId,
} from './lane-router-logic';

type BetsLaneRouterCardProps = {
  onLaneChange?: (lane: LaneId) => void;
};

const LANES = [
  { id: 'fast', number: 0, title: '快车道' },
  { id: 'prototype', number: 1, title: '原型优先' },
  { id: 'hardened', number: 2, title: '强化交付' },
] as const satisfies readonly { id: LaneId; number: number; title: string }[];

const RISK_OPTIONS = [
  { id: 'experienceUnverified', label: '体验未验证或探索新交互' },
  { id: 'hasBusinessTradeoffs', label: '有业务取舍' },
  { id: 'changesExternalContract', label: '改外部契约' },
  {
    id: 'touchesSensitiveWork',
    label: '触碰权限、资金或迁移',
    detail: '认证、跨模块变更、已验原型晋级也选此项。',
  },
] as const;

const CARD: CSSProperties = {
  background: '#fff',
  border: '1px solid #dce1e6',
  borderRadius: 16,
  boxSizing: 'border-box',
  color: '#17242f',
  colorScheme: 'light',
  fontSize: '0.9375rem',
  lineHeight: 1.55,
  minWidth: 0,
  overflowWrap: 'anywhere',
  padding: 'clamp(1rem, 2.5vw, 2rem)',
};

const CONTROL: CSSProperties = {
  background: '#fff',
  border: '1px solid #82909d',
  borderRadius: 8,
  boxSizing: 'border-box',
  color: '#17242f',
  font: 'inherit',
  minHeight: 44,
  minWidth: 0,
  padding: '0.5rem 0.65rem',
  width: '100%',
};

const MUTED: CSSProperties = { color: '#4b5c6c', fontSize: '0.8125rem' };
const STACK: CSSProperties = { display: 'grid', gap: '0.75rem', minWidth: 0 };
const HEADING: CSSProperties = { fontSize: '1rem', lineHeight: 1.4, margin: 0 };

export function BetsLaneRouterCard({ onLaneChange }: BetsLaneRouterCardProps = {}) {
  const headingId = useId();
  const [view, setView] = useState<'before' | 'after'>('after');
  const [betId, setBetId] = useState(DEFAULT_OPEN_BETS[0]?.id ?? '');
  const [intent, setIntent] = useState('');
  const [risks, setRisks] = useState({
    experienceUnverified: true,
    hasBusinessTradeoffs: false,
    changesExternalContract: false,
    touchesSensitiveWork: false,
  });

  const bet = DEFAULT_OPEN_BETS.find(({ id }) => id === betId);
  const assessment: LaneAssessmentInput = {
    experienceUnverified: risks.experienceUnverified,
    exploresNewInteraction: false,
    hasBusinessTradeoffs: risks.hasBusinessTradeoffs,
    changesExternalContract: risks.changesExternalContract,
    canRollBackInSeconds: true,
    highRisk: risks.touchesSensitiveWork ? ['sensitive-operation'] : [],
  };
  const decision = classifyWorkLane(assessment);
  const { lane } = decision;
  const activeLane = LANES.find(({ id }) => id === lane);
  const [reviewMin, reviewMax] = decision.reviewMinutes;
  const notifyLaneChange = useEffectEvent((currentLane: LaneId) => onLaneChange?.(currentLane));

  useEffect(() => {
    notifyLaneChange(lane);
  }, [lane]);

  return (
    <section aria-labelledby={headingId} style={{ ...CARD, display: 'grid', gap: '1rem' }}>
      <header style={{ ...STACK, gap: '0.55rem' }}>
        <h2 id={headingId} style={{ fontSize: 'clamp(1.25rem, 2.2vw, 1.6rem)', lineHeight: 1.25, margin: 0 }}>
          90-Day Bets 三通道建单
        </h2>
        <div aria-label="切换工单流程" role="group" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
          <button
            type="button"
            aria-pressed={view === 'before'}
            onClick={() => setView('before')}
            style={{
              ...CONTROL,
              background: view === 'before' ? '#17242f' : '#fff',
              color: view === 'before' ? '#fff' : '#17242f',
              cursor: 'pointer',
              width: 'auto',
            }}
          >
            旧版线性工单
          </button>
          <button
            type="button"
            aria-pressed={view === 'after'}
            onClick={() => setView('after')}
            style={{
              ...CONTROL,
              background: view === 'after' ? '#17242f' : '#fff',
              color: view === 'after' ? '#fff' : '#17242f',
              cursor: 'pointer',
              width: 'auto',
            }}
          >
            AI 原生三通道
          </button>
        </div>
      </header>

      {view === 'before' ? (
        <div style={{ ...STACK, background: '#f5f7f9', borderRadius: 10, padding: '1rem' }}>
          <h3 style={HEADING}>所有工单使用同一条流程</h3>
          <ol style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem 2rem', margin: 0, paddingInlineStart: '1.5rem' }}>
            <li>填写需求</li>
            <li>排队评审</li>
            <li>实施</li>
            <li>验收</li>
          </ol>
          <p style={{ ...MUTED, margin: 0 }}>小改动、新交互和高风险变更经过相同的评审节点。</p>
        </div>
      ) : (
        <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 20rem), 1fr))',
          alignItems: 'start',
          gap: '1rem',
          minWidth: 0,
        }}>
          <div style={STACK}>
            <label style={{ ...STACK, gap: '0.25rem' }}>
              <span style={{ fontWeight: 650 }}>关联 90-Day Bet</span>
              <select value={betId} onChange={(event) => setBetId(event.target.value)} style={CONTROL}>
                {DEFAULT_OPEN_BETS.map((option) => (
                  <option key={option.id} value={option.id}>{option.title}</option>
                ))}
              </select>
              {bet && <span style={MUTED}>{bet.outcome}</span>}
            </label>
            <label style={{ ...STACK, gap: '0.25rem' }}>
              <span style={{ fontWeight: 650 }}>一句话意图</span>
              <input
                type="text"
                value={intent}
                onChange={(event) => setIntent(event.target.value)}
                placeholder="例如，让审核者一眼找到验收证据"
                style={CONTROL}
              />
            </label>
            <fieldset style={{ border: 0, margin: 0, minWidth: 0, padding: 0 }}>
              <legend style={{ fontWeight: 650, padding: 0 }}>风险与不确定性</legend>
              {RISK_OPTIONS.map((option) => (
                <label key={option.id} style={{
                  alignItems: 'start',
                  cursor: 'pointer',
                  display: 'flex',
                  gap: '0.55rem',
                  minHeight: 32,
                  paddingBlock: '0.25rem',
                }}>
                  <input
                    type="checkbox"
                    checked={risks[option.id]}
                    onChange={(event) => {
                      const { checked } = event.target;
                      setRisks((current) => ({ ...current, [option.id]: checked }));
                    }}
                    style={{ accentColor: '#164b42', flex: '0 0 auto', height: '1rem', margin: '0.25rem 0 0', width: '1rem' }}
                  />
                  <span>
                    {option.label}
                    {'detail' in option && <span style={{ ...MUTED, display: 'block' }}>{option.detail}</span>}
                  </span>
                </label>
              ))}
            </fieldset>
            <p style={{ ...MUTED, margin: 0 }}>演示默认具备低风险秒级回滚条件。</p>
          </div>

          <div style={{ ...STACK, background: '#f5f7f9', borderRadius: 10, padding: '0.8rem' }}>
            <h3 style={HEADING}>当前通道</h3>
            <ul style={{
              display: 'grid',
              gap: '0.35rem',
              gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
              listStyle: 'none',
              margin: 0,
              padding: 0,
            }}>
              {LANES.map((option) => (
                <li
                  key={option.id}
                  aria-current={option.id === lane ? 'true' : undefined}
                  style={{
                    background: option.id === lane ? '#164b42' : '#fff',
                    border: option.id === lane ? '1px solid #164b42' : '1px solid #dce1e6',
                    borderRadius: 8,
                    color: option.id === lane ? '#fff' : '#344454',
                    fontSize: '0.8125rem',
                    padding: '0.4rem 0.25rem',
                    textAlign: 'center',
                  }}
                >
                  <span style={{ display: 'block' }}>通道 {option.number}</span>
                  <strong style={{ display: 'block' }}>{option.title}</strong>
                </li>
              ))}
            </ul>
            <div aria-live="polite" aria-atomic="true" style={STACK}>
              <p style={{ margin: 0 }}>
                <strong>{activeLane?.title}</strong>
                {' · 预计人工审核 '}
                <strong>{reviewMin}–{reviewMax} 分钟</strong>
              </p>
              <div>
                <h4 style={HEADING}>必交工件</h4>
                <ul style={{ margin: '0.2rem 0 0', paddingInlineStart: '1.25rem' }}>
                  {decision.requiredArtifacts.map((artifact) => <li key={artifact}>{artifact}</li>)}
                </ul>
              </div>
              <div>
                <h4 style={HEADING}>不可跳过的审核</h4>
                {decision.cannotSkipReasons.map((reason) => (
                  <p key={reason} style={{ ...MUTED, margin: '0.2rem 0 0' }}>{reason}</p>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
