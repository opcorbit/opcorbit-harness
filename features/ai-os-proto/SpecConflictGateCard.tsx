'use client';

import { useEffect, useEffectEvent, useId, useState, type CSSProperties } from 'react';
import {
  DEFAULT_POLICY_CONFLICTS,
  canUnlockPlanBuild,
  getConflictEvalsSummary,
  resolvePolicyConflict,
  type ConflictOptionId,
  type PolicyConflictState,
} from './lane-router-logic';

type SpecConflictGateCardProps = {
  onGateChange?: (unlocked: boolean) => void;
};

const CHOICES: readonly ConflictOptionId[] = ['A', 'B'];

const CARD: CSSProperties = {
  background: '#fff',
  border: '1px solid #dce1e6',
  borderRadius: 16,
  boxSizing: 'border-box',
  color: '#17242f',
  colorScheme: 'light',
  display: 'grid',
  fontSize: '0.9375rem',
  gap: '1rem',
  lineHeight: 1.55,
  minWidth: 0,
  overflowWrap: 'anywhere',
  padding: 'clamp(1rem, 2.5vw, 2rem)',
};

const MUTED: CSSProperties = { color: '#4b5c6c', fontSize: '0.8125rem' };
const HEADING: CSSProperties = { fontSize: '1rem', lineHeight: 1.4, margin: 0 };
const STACK: CSSProperties = { display: 'grid', gap: '0.65rem', minWidth: 0 };

export function SpecConflictGateCard({ onGateChange }: SpecConflictGateCardProps = {}) {
  const headingId = useId();
  const statusId = useId();
  const handoffId = useId();
  const [conflicts, setConflicts] = useState<readonly PolicyConflictState[]>(DEFAULT_POLICY_CONFLICTS);
  const [showHandoff, setShowHandoff] = useState(false);

  const remaining = conflicts.filter(({ choice }) => choice === null).length;
  const unlocked = canUnlockPlanBuild(conflicts);
  const evals = getConflictEvalsSummary(conflicts);
  const handoffOpen = unlocked && showHandoff;
  const notifyGateChange = useEffectEvent((isUnlocked: boolean) => onGateChange?.(isUnlocked));

  useEffect(() => {
    notifyGateChange(unlocked);
  }, [unlocked]);

  return (
    <section aria-labelledby={headingId} style={CARD}>
      <header style={STACK}>
        <h2 id={headingId} style={{ fontSize: 'clamp(1.25rem, 2.2vw, 1.6rem)', lineHeight: 1.25, margin: 0 }}>
          Spec 冲突裁决门禁
        </h2>
        <p id={statusId} role="status" style={{
          background: unlocked ? '#edf7f1' : '#fff2f0',
          border: `2px solid ${unlocked ? '#277052' : '#b4372d'}`,
          borderRadius: 10,
          color: unlocked ? '#17563b' : '#872822',
          margin: 0,
          padding: '0.55rem 0.75rem',
        }}>
          <strong>{unlocked ? 'Plan / Build 已解锁' : 'Plan / Build 已锁定'}</strong>
          {unlocked ? ' · 冲突已全部裁决' : ` · 剩余 ${remaining} 条未裁决冲突`}
        </p>
      </header>

      {conflicts.map((conflict) => (
        <fieldset key={conflict.id} style={{ border: 0, margin: 0, minWidth: 0, padding: 0 }}>
          <legend style={{ ...HEADING, fontWeight: 700, marginBottom: '0.45rem', padding: 0 }}>
            {conflict.title}
          </legend>
          <div style={{
            display: 'grid',
            gap: '0.55rem',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 15rem), 1fr))',
          }}>
            {CHOICES.map((choice) => {
              const option = conflict.options[choice];
              const selected = conflict.choice === choice;
              const isExample = option.sourcePath.startsWith('demo/');

              return (
                <label key={choice} style={{
                  alignItems: 'start',
                  background: selected ? '#edf7f1' : '#fff',
                  border: `1px solid ${selected ? '#277052' : '#82909d'}`,
                  borderRadius: 9,
                  cursor: 'pointer',
                  display: 'grid',
                  gap: '0.55rem',
                  gridTemplateColumns: 'auto minmax(0, 1fr)',
                  minWidth: 0,
                  padding: '0.65rem',
                }}>
                  <input
                    type="radio"
                    name={`${headingId}-${conflict.id}`}
                    value={choice}
                    checked={selected}
                    onChange={() => setConflicts((current) => resolvePolicyConflict(current, conflict.id, choice))}
                    style={{ accentColor: '#17563b', height: '1rem', margin: '0.23rem 0 0', width: '1rem' }}
                  />
                  <span style={{ ...STACK, gap: '0.2rem' }}>
                    <strong>{choice} · {option.title}</strong>
                    <span style={MUTED}>{isExample && '示例 · '}<code>{option.sourcePath}</code></span>
                    <span lang={isExample ? undefined : 'en'}>{option.clause}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
      ))}

      <div style={{ ...STACK, alignItems: 'start' }}>
        <button
          type="button"
          disabled={!unlocked}
          aria-describedby={statusId}
          aria-controls={handoffId}
          aria-expanded={handoffOpen}
          onClick={() => setShowHandoff((current) => !current)}
          style={{
            alignSelf: 'start',
            background: unlocked ? '#164b42' : '#e9edf0',
            border: `1px solid ${unlocked ? '#164b42' : '#82909d'}`,
            borderRadius: 8,
            color: unlocked ? '#fff' : '#46535e',
            cursor: unlocked ? 'pointer' : 'not-allowed',
            font: 'inherit',
            fontWeight: 650,
            justifySelf: 'start',
            maxWidth: '100%',
            minHeight: 44,
            padding: '0.55rem 0.8rem',
            whiteSpace: 'normal',
          }}
        >
          {handoffOpen ? '收起 Plan / Build 交接' : <>进入 <code>plan.md</code> 与并行 Build</>}
          {!unlocked && `（剩余 ${remaining} 条）`}
        </button>

        {evals && (
          <section aria-label="Evals 断言预览" style={{ ...STACK, background: '#f5f7f9', borderRadius: 10, padding: '0.75rem' }}>
            <h3 style={HEADING}>可执行 Evals 断言</h3>
            <p style={{ ...MUTED, margin: 0 }}>将 <code>observed</code> 接到测试观察结果，用 <code>node:assert/strict</code> 验证。</p>
            {evals.map(({ conflictId, choice, assertions }, index) => (
              <div key={conflictId}>
                <strong>{conflicts[index]?.title} · 方案 {choice}</strong>
                <pre style={{ fontSize: '0.8125rem', margin: '0.25rem 0 0', whiteSpace: 'pre-wrap' }}>
                  <code>{assertions.join('\n')}</code>
                </pre>
              </div>
            ))}
          </section>
        )}

        <section id={handoffId} aria-label="Plan 与 Build 交接预览" hidden={!handoffOpen}>
          {handoffOpen && (
            <div style={{ ...STACK, border: '1px solid #b8cfc3', borderRadius: 10, padding: '0.75rem' }}>
              <h3 style={HEADING}><code>plan.md</code> · 并行 Build 交接预览</h3>
              <ul style={{ margin: 0, paddingInlineStart: '1.25rem' }}>
                {conflicts.map(({ id, title, choice }) => <li key={id}>{title} · 方案 {choice}</li>)}
              </ul>
              <p style={{ ...MUTED, margin: 0 }}>各 Build 任务使用本次裁决对应的 Evals 作为验收条件。</p>
            </div>
          )}
        </section>
      </div>
    </section>
  );
}
