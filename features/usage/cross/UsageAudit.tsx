'use client';

import { useMemo, useRef, useState, type CSSProperties } from 'react';
import { fromCodex } from './codex';
import { efficiency } from './efficiency';
import { ReceiptForm } from './ReceiptForm';
import { parseReceipts } from './receipts';
import { reconcile } from './reconcile';
import { RunDetails } from './RunDetails';
import { ToolSummary } from './ToolSummary';
import { totals } from './totals';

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
type M = { sum: string | null; unknown: number };
type Stats = {
  count: number;
  input: M;
  cached: M;
  output: M;
  total: M;
  uncached: M;
  durationMs: M;
  costMicros: { USD: string | null; CNY: string | null; unknown: number };
};
type Delivery = {
  tasks: number;
  accepted: number;
  failed: number;
  pending: number;
  reworkCalls: number;
  tokensPerAccepted: string | null;
};

const MAX_RECEIPTS = 500;
const metrics: {
  totals: (runs: Run[]) => Stats;
  efficiency: (runs: Run[]) => Delivery;
} = { totals, efficiency };

const exampleReceipt: Receipt = {
  callId: 'example-call',
  taskId: 'example-task',
  source: 'Orca',
  executor: 'Codex',
  model: null,
  input: 12,
  cached: 3,
  output: 5,
  costMicros: null,
  currency: null,
  durationMs: null,
  stage: 'dev',
  outcome: 'pending',
};
const codexExample = JSON.stringify({
  callId: 'example-codex',
  taskId: 'example-task',
  model: null,
  stage: 'dev',
  outcome: 'pending',
  before: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
  after: { input_tokens: 12, cached_input_tokens: 3, output_tokens: 5 },
}, null, 2);

const importGrid: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 18rem), 1fr))',
  gap: 12,
};
const stack: CSSProperties = { display: 'grid', gap: 12, minWidth: 0 };
const actionRow: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 8 };

function ReceiptImport({
  label,
  example,
  buttonLabel,
  onAdd,
}: {
  label: string;
  example: string;
  buttonLabel: string;
  onAdd: (text: string) => string | null;
}) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="tile" style={{ ...stack, padding: 12, alignContent: 'start' }}>
      <label style={{ display: 'grid', gap: 6, fontWeight: 600 }}>
        {label}
        <textarea
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(null);
          }}
          rows={5}
          spellCheck={false}
          autoComplete="off"
          style={{ boxSizing: 'border-box', minWidth: 0, width: '100%', resize: 'vertical' }}
        />
      </label>
      <details>
        <summary style={{ cursor: 'pointer' }}>查看格式示例（仅供参考）</summary>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{example}</pre>
      </details>
      <div style={actionRow}>
        <button
          className="btn"
          type="button"
          disabled={draft.trim().length === 0}
          onClick={() => {
            const result = onAdd(draft);
            setError(result);
            if (result === null) setDraft('');
          }}
        >
          {buttonLabel}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

function downloadReceipts(rows: Receipt[]) {
  const blob = new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'cross-tool-usage-receipts.json';
  try {
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}

function AuditLedger() {
  const [rows, setRows] = useState<Receipt[]>([]);
  // onAdd returns its result synchronously, including when two calls share a render.
  const latestRows = useRef(rows);
  const { runs, conflicts } = useMemo(() => reconcile(rows), [rows]);

  function append(read: () => Receipt[]): string | null {
    let batch: Receipt[];
    try {
      batch = read();
    } catch {
      return '导入失败。请检查格式、字段和值，并确认内容已脱敏。';
    }

    if (latestRows.current.length + batch.length > MAX_RECEIPTS) {
      return `导入失败。累计最多保留 ${MAX_RECEIPTS} 条原始回执，请缩小本次批次或先导出再清空。`;
    }

    const next = [...latestRows.current, ...batch];
    latestRows.current = next;
    setRows(next);
    return null;
  }

  const addStandard = (json: string) => append(() => parseReceipts(json));
  const addCodex = (json: string) =>
    append(() => parseReceipts(JSON.stringify([fromCodex(json)])));

  return (
    <div style={stack}>
      <div style={importGrid}>
        <ReceiptImport
          label="标准回执 JSON 数组"
          example={JSON.stringify([exampleReceipt], null, 2)}
          buttonLabel="导入标准回执"
          onAdd={addStandard}
        />
        <ReceiptImport
          label="Codex 脱敏快照"
          example={codexExample}
          buttonLabel="导入 Codex 快照"
          onAdd={addCodex}
        />
      </div>

      <ReceiptForm onAdd={addStandard} />

      <div style={stack} role="status">
        <div style={actionRow}>
          <span>原始回执 {rows.length} 条</span>
          <span>已计调用 {runs.length} 次</span>
          <span>冲突 {conflicts.length} 个</span>
        </div>
        {conflicts.length > 0 && (
          <div className="notice warn">冲突调用已隔离，汇总仅统计无冲突的调用。</div>
        )}
      </div>

      <ToolSummary runs={runs} {...metrics} />
      <RunDetails runs={runs} conflicts={conflicts} />
      <div style={actionRow}>
        <button
          className="btn"
          type="button"
          disabled={rows.length === 0}
          onClick={() => downloadReceipts(rows)}
        >
          导出回执 JSON
        </button>
      </div>
    </div>
  );
}

export function UsageAudit() {
  const [generation, setGeneration] = useState(0);

  return (
    <details
      className="tile"
      data-testid="cross-tool-usage"
      style={{ marginTop: 18, padding: '16px 18px', minWidth: 0 }}
    >
      <summary style={{ fontSize: '1.1rem', fontWeight: 600, cursor: 'pointer' }}>跨工具用量</summary>
      <div style={{ ...stack, marginTop: 12 }}>
        <div>
          <p>本页仅在内存中保留当前台账，刷新即清空。最多累计 {MAX_RECEIPTS} 条原始回执，非实时账单。</p>
          <p>同一执行方 + callId 唯一。上报方和执行方可能不同。勿粘贴原始日志，区间不可与明细重叠。</p>
        </div>
        <AuditLedger key={generation} />
        <div style={actionRow}>
          <button className="btn" type="button" onClick={() => setGeneration((value) => value + 1)}>
            清空全部
          </button>
        </div>
      </div>
    </details>
  );
}
