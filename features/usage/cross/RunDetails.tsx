'use client';

import { useId, useState, type CSSProperties } from 'react';

type Tool = 'Codex' | 'Orca' | 'AIG';

type Receipt = {
  callId: string;
  taskId: string;
  source: Tool;
  executor: Tool;
  model: string | null;
  input: number | null;
  cached: number | null;
  output: number | null;
  costMicros: number | null;
  currency: 'CNY' | 'USD' | null;
  durationMs: number | null;
  stage: 'dev' | 'review' | 'rework';
  outcome: 'accepted' | 'failed' | 'pending';
};

type Run = Omit<Receipt, 'source'> & { sources: Tool[] };

const tools: readonly Tool[] = ['Codex', 'Orca', 'AIG'];
const stages: Record<Run['stage'], string> = { dev: '开发', review: '评审', rework: '返工' };
const outcomes: Record<Run['outcome'], string> = {
  accepted: '已验收',
  failed: '失败',
  pending: '待定',
};
const unknown = '未知';

const panel: CSSProperties = {
  minWidth: 0,
  border: '1px solid var(--line, #d8dee5)',
  borderRadius: 12,
  padding: 12,
  background: 'var(--bg, #fff)',
};
const control: CSSProperties = {
  boxSizing: 'border-box',
  maxWidth: '100%',
  minWidth: 0,
  minHeight: 36,
  border: '1px solid var(--stroke, #bec7d0)',
  borderRadius: 8,
  padding: '6px 10px',
  background: 'var(--bg, #fff)',
  color: 'var(--fg, #20262e)',
  font: 'inherit',
};
const list: CSSProperties = { margin: 0, padding: 0, listStyle: 'none' };
const filterLabel: CSSProperties = {
  display: 'grid',
  minWidth: 0,
  gap: 4,
  color: 'var(--sub, #505a66)',
};
const statusText: CSSProperties = { margin: 0, color: 'var(--sub, #505a66)' };

function displayText(value: string | null) {
  return value?.trim() ? value : unknown;
}

export function RunDetails({ runs, conflicts }: { runs: Run[]; conflicts: string[] }) {
  const headingId = useId();
  const [executor, setExecutor] = useState<Tool | ''>('');
  const [keyword, setKeyword] = useState('');

  const query = keyword.trim().toLowerCase();
  const visibleRuns = runs.filter(run =>
    (!executor || run.executor === executor) &&
    (!query || [run.taskId, run.callId, run.model].some(value => value?.toLowerCase().includes(query))),
  );
  const status = runs.length === 0
    ? '暂无执行明细'
    : visibleRuns.length === 0
      ? '没有符合筛选条件的执行明细'
      : `显示 ${visibleRuns.length} 条执行明细`;

  return (
    <section
      aria-labelledby={headingId}
      style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        minWidth: 0,
        maxWidth: '100%',
        gap: 12,
        overflowWrap: 'anywhere',
        color: 'var(--fg, #20262e)',
        fontSize: 13,
      }}
    >
      <h2 id={headingId} style={{ margin: 0, fontSize: 16 }}>对账明细</h2>

      {conflicts.length > 0 && (
        <div style={{
          ...panel,
          borderColor: 'var(--warnLine, #e5c483)',
          background: 'var(--warnBg, #fff8e7)',
          color: 'var(--warn, #714b0b)',
        }}>
          <h3 style={{ margin: 0, fontSize: 14 }}>对账冲突</h3>
          <p style={{ margin: '4px 0 8px' }}>下列冲突未计入上层总计。</p>
          <ul role="list" style={{ ...list, display: 'grid', gap: 4 }}>
            {conflicts.map((key, index) => (
              <li key={index} style={{ minWidth: 0, whiteSpace: 'pre-wrap' }}>
                {displayText(key)}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div style={{
        ...panel,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'end',
        gap: 8,
        background: 'var(--panel, #f6f8fa)',
      }}>
        <label style={{ ...filterLabel, flex: '1 1 9rem' }}>
          实际执行工具
          <select
            value={executor}
            onChange={event => setExecutor(tools.find(tool => tool === event.currentTarget.value) ?? '')}
            style={control}
          >
            <option value="">全部执行工具</option>
            {tools.map(tool => <option key={tool} value={tool}>{tool}</option>)}
          </select>
        </label>

        <label style={{ ...filterLabel, flex: '2 1 14rem' }}>
          任务 ID、调用 ID 或模型
          <input
            type="search"
            value={keyword}
            onChange={event => setKeyword(event.currentTarget.value)}
            autoComplete="off"
            spellCheck={false}
            style={{ ...control, width: '100%' }}
          />
        </label>
        <button
          type="button"
          onClick={() => {
            setExecutor('');
            setKeyword('');
          }}
          style={control}
        >
          重置筛选
        </button>
      </div>

      <p role="status" style={statusText}>{status}</p>

      {visibleRuns.length > 0 && (
        <ul role="list" style={{ ...list, display: 'grid', gap: 8 }}>
          {visibleRuns.map((run, index) => {
            const fields = [
              ['实际执行工具', run.executor],
              ['上报来源链', run.sources.length ? run.sources.join(' → ') : unknown],
              ['模型', displayText(run.model)],
              ['调用 ID', displayText(run.callId)],
              ['任务 ID', displayText(run.taskId)],
              ['阶段', stages[run.stage]],
              ['结果', outcomes[run.outcome]],
              ['输入 Token', run.input ?? unknown],
              ['缓存 Token', run.cached ?? unknown],
              ['输出 Token', run.output ?? unknown],
              ['耗时', run.durationMs == null ? unknown : `${run.durationMs} ms`],
              ['费用（微元）', run.costMicros ?? unknown],
              ['币种', run.currency ?? unknown],
            ] as const;

            return (
              <li key={index} style={panel}>
                <dl style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9rem), 1fr))',
                  gap: 8,
                  margin: 0,
                }}>
                  {fields.map(([label, value]) => (
                    <div key={label} style={{ minWidth: 0 }}>
                      <dt style={{ color: 'var(--mut, #59636e)', fontSize: 12 }}>{label}</dt>
                      <dd style={{ margin: 0, whiteSpace: 'pre-wrap', fontVariantNumeric: 'tabular-nums' }}>
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
