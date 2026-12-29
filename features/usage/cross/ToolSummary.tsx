'use client';

import type { CSSProperties } from 'react';
import styles from '../usage.module.css';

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
type ToolSummaryProps = {
  runs: Run[];
  totals: (runs: Run[]) => Stats;
  efficiency: (runs: Run[]) => Delivery;
};

const cardGrid: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 15rem), 1fr))',
  alignItems: 'start',
  gap: 12,
};
const metricGrid: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr)',
  alignItems: 'baseline',
  gap: '6px 8px',
  margin: 0,
};
const metricValue: CSSProperties = {
  margin: 0,
  textAlign: 'end',
  fontSize: 13,
  fontVariantNumeric: 'tabular-nums',
};

function formatMeasure({ sum, unknown }: M, unit = '') {
  if (sum === null) return unknown > 0 ? `未知（${unknown} 笔）` : '未知';
  const value = `${sum}${unit}`;
  return unknown > 0 ? `已知小计 ${value}（未知 ${unknown} 笔）` : value;
}

function formatMoney(micros: string | null, unknown: number) {
  if (micros === null) return '未知';
  const amount = BigInt(micros);
  const negative = amount < 0n;
  const absolute = negative ? -amount : amount;
  const major = absolute / 1_000_000n;
  const minor = (absolute % 1_000_000n).toString().padStart(6, '0');
  const value = `${negative ? '-' : ''}${major}.${minor}`;
  return unknown > 0 ? `已知小计 ${value}` : value;
}

function Metric({ label, value }: { label: string; value: string | number }) {
  return (
    <>
      <dt className={styles.kpiLabel}>{label}</dt>
      <dd style={metricValue}>{value}</dd>
    </>
  );
}

function SummaryGroup({ label, stats, delivery }: { label: string; stats: Stats; delivery?: Delivery }) {
  const { USD, CNY, unknown } = stats.costMicros;
  return (
    <section aria-label={label} className={styles.kpiCard} style={{ minWidth: 0 }}>
      <h3 style={{ margin: 0, fontSize: 14 }}>{label}</h3>
      <dl style={metricGrid}>
        <Metric label="调用次数" value={stats.count} />
        <Metric label="输入 token" value={formatMeasure(stats.input)} />
        <Metric label="缓存 token" value={formatMeasure(stats.cached)} />
        <Metric label="输出 token" value={formatMeasure(stats.output)} />
        <Metric label="总 token" value={formatMeasure(stats.total)} />
        <Metric label="未缓存 token" value={formatMeasure(stats.uncached)} />
        <Metric label="时长" value={formatMeasure(stats.durationMs, ' ms')} />
        <Metric label="USD" value={formatMoney(USD, unknown)} />
        <Metric label="CNY" value={formatMoney(CNY, unknown)} />
        <Metric label="未知费用" value={`${unknown} 笔`} />
        {delivery && (
          <>
            <Metric label="唯一任务" value={delivery.tasks} />
            <Metric label="通过" value={delivery.accepted} />
            <Metric label="待验" value={delivery.pending} />
            <Metric label="失败" value={delivery.failed} />
            <Metric label="返工调用" value={delivery.reworkCalls} />
            <Metric label="每通过任务 token" value={delivery.tokensPerAccepted ?? '未知'} />
          </>
        )}
      </dl>
    </section>
  );
}

export function ToolSummary({ runs, totals, efficiency }: ToolSummaryProps) {
  const groupedRuns: Record<Tool, Run[]> = { Codex: [], Orca: [], AIG: [] };
  for (const run of runs) groupedRuns[run.executor].push(run);

  return (
    <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <h2 style={{ margin: '0 0 12px', fontSize: 16 }}>跨工具用量台账</h2>
      <div style={cardGrid}>
        <SummaryGroup label="Codex" stats={totals(groupedRuns.Codex)} />
        <SummaryGroup label="Orca" stats={totals(groupedRuns.Orca)} />
        <SummaryGroup label="仝人编程(AIG)" stats={totals(groupedRuns.AIG)} />
        <SummaryGroup label="全批" stats={totals(runs)} delivery={efficiency(runs)} />
      </div>
    </div>
  );
}
