import { existsSync } from 'node:fs';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';

type Tool = 'Codex' | 'Orca' | 'AIG';
type Run = {
  callId: string;
  taskId: string;
  executor: Tool;
  sources: Tool[];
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
type SummaryProps = {
  runs: Run[];
  totals: (runs: Run[]) => Stats;
  efficiency: (runs: Run[]) => Delivery;
};

// On the original snapshot the rendering assertions receive empty markup.
const summaryPath = '../../../features/usage/cross/ToolSummary.tsx';
const summaryModule: { ToolSummary?: ComponentType<SummaryProps> } | undefined =
  existsSync(new URL(summaryPath, import.meta.url)) ? await import(summaryPath) : undefined;

function renderSummary(props: SummaryProps) {
  const Summary = summaryModule?.ToolSummary;
  return Summary ? renderToStaticMarkup(createElement(Summary, props)) : '';
}

function sectionMarkup(markup: string, name: string) {
  return Array.from(markup.matchAll(/<section\b([^>]*)>([\s\S]*?)<\/section>/g))
    .find(([, attrs]) => attrs?.includes(`aria-label="${name}"`))?.[2] ?? '';
}

function values(markup: string) {
  return Object.fromEntries(
    Array.from(markup.matchAll(/<dt\b[^>]*>([^<]+)<\/dt>\s*<dd\b[^>]*>([^<]*)<\/dd>/g),
      ([, label, value]) => [label, value]),
  );
}

function makeRun(callId: string, overrides: Partial<Run>): Run {
  return {
    callId,
    taskId: 'task-one',
    executor: 'Codex',
    sources: ['Codex'],
    model: 'synthetic',
    input: 3,
    cached: 0,
    output: 2,
    costMicros: 0,
    currency: 'USD',
    durationMs: 0,
    stage: 'dev',
    outcome: 'accepted',
    ...overrides,
  };
}

function makeStats(count: number, overrides: Partial<Stats> = {}): Stats {
  const missing = { sum: null, unknown: count };
  return {
    count,
    input: missing,
    cached: missing,
    output: missing,
    total: missing,
    uncached: missing,
    durationMs: missing,
    costMicros: { USD: null, CNY: null, unknown: count },
    ...overrides,
  };
}

function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    tasks: 0,
    accepted: 0,
    failed: 0,
    pending: 0,
    reworkCalls: 0,
    tokensPerAccepted: null,
    ...overrides,
  };
}

describe('R5-F 跨工具用量汇总', () => {
  it('正常对照：React 静态渲染保留可见的标签与零值', () => {
    const control = renderToStaticMarkup(createElement('section', { 'aria-label': '对照' },
      createElement('dl', null, createElement('dt', null, '调用次数'), createElement('dd', null, 0)),
    ));
    expect(values(sectionMarkup(control, '对照'))).toEqual({ 调用次数: '0' });
  });

  it('按 executor 分三组，向用量和效率函数传递完整批次', () => {
    type Actual = Parameters<typeof import('../../../features/usage/cross/ToolSummary').ToolSummary>[0];
    expectTypeOf<Actual>().toExtend<SummaryProps>();
    expectTypeOf<SummaryProps>().toExtend<Actual>();
    expectTypeOf<keyof Actual['runs'][number]>().toEqualTypeOf<keyof Run>();

    const codex = makeRun('codex', { sources: ['Orca', 'AIG'] });
    const aig = makeRun('aig', { executor: 'AIG', sources: ['Codex'], outcome: 'pending' });
    const orca = makeRun('orca', { executor: 'Orca', stage: 'rework', outcome: 'failed' });
    const secondCodex = makeRun('codex-review', { stage: 'review', sources: ['AIG'] });
    const runs = [codex, aig, orca, secondCodex];
    const totals = vi.fn((group: Run[]) => makeStats(group.length));
    const efficiency = vi.fn((_group: Run[]) => makeDelivery({
      tasks: 1, accepted: 1, reworkCalls: 1, tokensPerAccepted: '20',
    }));
    const markup = renderSummary({ runs, totals, efficiency });

    expect(['Codex', 'Orca', '仝人编程(AIG)', '全批'].map((name) =>
      values(sectionMarkup(markup, name))['调用次数'],
    )).toEqual(['2', '1', '1', '4']);
    expect(totals).toHaveBeenCalledTimes(4);
    expect(totals).toHaveBeenCalledWith([codex, secondCodex]);
    expect(totals).toHaveBeenCalledWith([orca]);
    expect(totals).toHaveBeenCalledWith([aig]);
    expect(totals.mock.calls.some(([group]) => group === runs)).toBe(true);
    expect(efficiency).toHaveBeenCalledExactlyOnceWith(runs);
    expect(efficiency.mock.calls[0]?.[0]).toBe(runs);
    expect(values(sectionMarkup(markup, '全批'))).toMatchObject({
      唯一任务: '1', 通过: '1', 待验: '0', 失败: '0', 返工调用: '1', '每通过任务 token': '20',
    });
    expect(values(sectionMarkup(markup, 'Codex'))).not.toHaveProperty('唯一任务');
  });

  it('区分已知小计、全未知、真实零并逐币种精确显示微元', () => {
    const runs = [makeRun('known', {}), makeRun('no-receipt', {
      sources: [], model: null, input: null, cached: null, output: null,
      costMicros: null, currency: null, durationMs: null, outcome: 'pending',
    })];
    const known = (sum: string, unknown = 0) => ({ sum, unknown });
    const markup = renderSummary({
      runs,
      totals: (group) => group.length === 0 ? makeStats(0) : makeStats(2, {
        input: known('3', 1), cached: known('0', 1), output: { sum: null, unknown: 2 },
        total: known('5', 1), uncached: known('0'), durationMs: known('0', 1),
        costMicros: { USD: '900719925474099312345678', CNY: '0', unknown: 1 },
      }),
      efficiency: () => makeDelivery({ tasks: 1, accepted: 1 }),
    });

    expect(values(sectionMarkup(markup, 'Codex'))).toEqual({
      调用次数: '2',
      '输入 token': '已知小计 3（未知 1 笔）',
      '缓存 token': '已知小计 0（未知 1 笔）',
      '输出 token': '未知（2 笔）',
      '总 token': '已知小计 5（未知 1 笔）',
      '未缓存 token': '0',
      时长: '已知小计 0 ms（未知 1 笔）',
      USD: '已知小计 900719925474099312.345678',
      CNY: '已知小计 0.000000',
      未知费用: '1 笔',
    });
    expect(values(sectionMarkup(markup, '全批'))['每通过任务 token']).toBe('未知');
  });

  it('空组保留调用零，缺报币种与已知微元分开，零通过时效率未知', () => {
    const runs = [makeRun('failed', { executor: 'Orca', stage: 'rework', outcome: 'failed' }),
      makeRun('pending', { executor: 'Orca', taskId: 'task-two', outcome: 'pending' })];
    const markup = renderSummary({
      runs,
      totals: (group) => group.length === 0 ? makeStats(0) : makeStats(2, {
        total: { sum: '10', unknown: 0 },
        costMicros: { USD: null, CNY: '-1', unknown: 0 },
      }),
      efficiency: () => makeDelivery({ tasks: 2, failed: 1, pending: 1, reworkCalls: 1 }),
    });

    const empty = {
      调用次数: '0', '输入 token': '未知', '缓存 token': '未知', '输出 token': '未知',
      '总 token': '未知', '未缓存 token': '未知', 时长: '未知', USD: '未知', CNY: '未知', 未知费用: '0 笔',
    };
    expect(values(sectionMarkup(markup, 'Codex'))).toEqual(empty);
    expect(values(sectionMarkup(markup, '仝人编程(AIG)'))).toEqual(empty);
    expect(values(sectionMarkup(markup, 'Orca'))).toMatchObject({
      USD: '未知', CNY: '-0.000001', 未知费用: '0 笔',
    });
    expect(values(sectionMarkup(markup, '全批'))).toMatchObject({
      唯一任务: '2', 通过: '0', 待验: '1', 失败: '1', 返工调用: '1', '每通过任务 token': '未知',
    });
  });

  it('空批无预估数据，已验任务适用的零 token 比率仍显示零', () => {
    const totals = (group: Run[]) => makeStats(group.length);
    const emptyMarkup = renderSummary({ runs: [], totals, efficiency: () => makeDelivery() });
    expect(values(sectionMarkup(emptyMarkup, '全批'))).toMatchObject({
      调用次数: '0', 唯一任务: '0', 通过: '0', '总 token': '未知', '每通过任务 token': '未知',
    });

    const runs = [makeRun('zero', { input: 0, output: 0 })];
    const zeroMarkup = renderSummary({
      runs,
      totals: (group) => makeStats(group.length, {
        total: group.length ? { sum: '0', unknown: 0 } : { sum: null, unknown: 0 },
      }),
      efficiency: () => makeDelivery({ tasks: 1, accepted: 1, tokensPerAccepted: '0' }),
    });
    expect(values(sectionMarkup(zeroMarkup, '全批'))).toMatchObject({
      '总 token': '0', '每通过任务 token': '0',
    });
  });
});
