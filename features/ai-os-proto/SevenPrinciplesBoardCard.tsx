'use client';

import { useId, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  CHECK_STATUS_LABELS,
  DEFAULT_SEVEN_PRINCIPLES,
  evaluateSevenPrinciplesGate,
} from './principles-logic';
import type { CheckStatus, EvidenceEnv, PrincipleEvidenceRow, PrincipleId } from './principles-logic';

const OUTER_OPTIONS: readonly CheckStatus[] = ['pass', 'pending', 'fail', 'skipped'];

const ALIGNMENT_COLUMNS = [
  {
    title: 'Design Principles',
    text: '倒金字塔，先呈现门禁与阻断原因，再展开逐条证据。',
  },
  {
    title: 'Project Goals',
    text: '实现方与独立复验方均达 7/7，且证据来自真实运行环境，才允许切换。',
  },
  {
    title: 'Empirical Research',
    text: '对同一证据面板，在目标环境将一项独立复验切为跳过，再改用替身证据，分别记录提示、计数与门禁变化。',
  },
];

const labelStyle: CSSProperties = {
  display: 'grid',
  gap: 4,
  flex: '1 1 130px',
  minWidth: 0,
  fontSize: 13,
  fontWeight: 600,
};

const selectStyle: CSSProperties = {
  boxSizing: 'border-box',
  minWidth: 0,
  width: '100%',
  minHeight: 44,
  padding: '6px 8px',
  border: '1px solid #a8b0ba',
  borderRadius: 8,
  background: '#fff',
  color: '#17202a',
  font: 'inherit',
  cursor: 'pointer',
};

export function SevenPrinciplesBoardCard() {
  const headingId = useId();
  const [rows, setRows] = useState<readonly PrincipleEvidenceRow[]>(DEFAULT_SEVEN_PRINCIPLES);
  const gate = evaluateSevenPrinciplesGate(rows);
  const principleCount = DEFAULT_SEVEN_PRINCIPLES.length;
  const gateLabel = gate.eligibleForSwitch
    ? '允许切换'
    : gate.componentOnly
      ? '组件通过（缺真机）'
      : '阻断切换';
  const gateColor = gate.eligibleForSwitch ? '#155b3b' : gate.componentOnly ? '#704800' : '#922c24';
  const gateBackground = gate.eligibleForSwitch ? '#eaf5ee' : gate.componentOnly ? '#fff2d8' : '#faedeb';

  function updateRow(
    id: PrincipleId,
    change: Partial<Pick<PrincipleEvidenceRow, 'outerLoopStatus' | 'envType'>>,
  ) {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...change } : row)));
  }

  return (
    <section
      aria-labelledby={headingId}
      style={{
        boxSizing: 'border-box',
        width: '100%',
        minWidth: 0,
        padding: 'clamp(14px, 3vw, 28px)',
        border: '1px solid #d6dbe1',
        borderRadius: 16,
        color: '#17202a',
        background: '#fff',
        overflowWrap: 'anywhere',
        lineHeight: 1.5,
        fontSize: 14,
      }}
    >
      <header>
        <h2 id={headingId} style={{ margin: 0, fontSize: 'clamp(20px, 3vw, 24px)', lineHeight: 1.25 }}>
          内外双循环 7/7 验收证据
        </h2>
        <p style={{ margin: '8px 0 16px', color: '#4b5563' }}>
          演示数据 · 未执行真实验收。切换任一项的独立外循环状态或证据环境，查看门禁变化。
        </p>
      </header>

      <div
        aria-live="polite"
        aria-atomic="true"
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '8px 16px',
          padding: '10px 12px',
          border: '1px solid #e2e5e9',
          borderRadius: 10,
          background: '#f7f8fa',
        }}
      >
        <strong>内循环 {gate.innerPassCount}/{principleCount}</strong>
        <strong>独立外循环 {gate.outerPassCount}/{principleCount}</strong>
        <span>环境：真实 {principleCount - gate.mockOnlyCount} · 替身 {gate.mockOnlyCount}</span>
        <strong
          style={{
            display: 'inline-block',
            padding: '3px 10px',
            borderRadius: 999,
            color: gateColor,
            background: gateBackground,
          }}
        >
          {gateLabel}
        </strong>
        {gate.componentOnly && <span style={{ color: gateColor }}>切换仍受阻</span>}
      </div>

      {gate.blockers.length > 0 && (
        <ul
          aria-label="切换阻断原因"
          style={{ margin: '12px 0 0', paddingInlineStart: 24, color: gateColor, fontSize: 13 }}
        >
          {gate.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}
        </ul>
      )}

      <ol style={{ listStyle: 'none', padding: 0, margin: '16px 0 0' }}>
        {rows.map((row) => (
          <li key={row.id} style={{ paddingBlock: 14, borderTop: '1px solid #e6e9ed' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px 20px' }}>
              <div style={{ flex: '1 1 330px', minWidth: 0 }}>
                <h3 style={{ margin: 0, fontSize: 16 }}>
                  {row.id}. {row.title}{' '}
                  <span lang="en" style={{ fontWeight: 500, color: '#4b5563' }}>{row.name}</span>
                </h3>
                <p style={{ margin: '4px 0', color: '#4b5563', fontSize: 13 }}>
                  红灯 → 绿灯 · {row.redToGreenSummary}
                </p>
                <span style={{ fontSize: 13, fontWeight: 600 }}>
                  内循环自测 · {CHECK_STATUS_LABELS[row.innerLoopStatus]}
                </span>
              </div>

              <div style={{ display: 'flex', flex: '1 1 285px', flexWrap: 'wrap', gap: 8, minWidth: 0 }}>
                <label style={labelStyle}>
                  独立外循环
                  <select
                    aria-label={`${row.title}的独立外循环`}
                    style={selectStyle}
                    value={row.outerLoopStatus}
                    onChange={(event) => updateRow(row.id, {
                      outerLoopStatus: event.currentTarget.value as CheckStatus,
                    })}
                  >
                    {OUTER_OPTIONS.map((status) => (
                      <option key={status} value={status}>{CHECK_STATUS_LABELS[status]}</option>
                    ))}
                  </select>
                </label>
                <label style={labelStyle}>
                  证据环境
                  <select
                    aria-label={`${row.title}的证据环境`}
                    style={selectStyle}
                    value={row.envType}
                    onChange={(event) => updateRow(row.id, {
                      envType: event.currentTarget.value as EvidenceEnv,
                    })}
                  >
                    <option value="real_runtime">真实运行</option>
                    <option value="synthetic_mock">合成替身</option>
                  </select>
                </label>
              </div>
            </div>

            {row.id === 7 && (
              <details style={{ marginTop: 10 }}>
                <summary style={{ cursor: 'pointer', width: 'fit-content', fontWeight: 600 }}>
                  查看三栏对齐
                </summary>
                <dl style={{ display: 'flex', flexWrap: 'wrap', gap: 8, margin: '8px 0 0' }}>
                  {ALIGNMENT_COLUMNS.map((column) => (
                    <div
                      key={column.title}
                      style={{
                        boxSizing: 'border-box',
                        flex: '1 1 180px',
                        minWidth: 0,
                        padding: 10,
                        border: '1px solid #e2e5e9',
                        borderRadius: 8,
                        fontSize: 13,
                      }}
                    >
                      <dt lang="en" style={{ fontWeight: 650 }}>{column.title}</dt>
                      <dd style={{ margin: '4px 0 0', color: '#4b5563' }}>{column.text}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
