import {
  Children,
  createElement,
  isValidElement,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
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
type Props = { runs: Run[]; conflicts: string[] };

type OptionalModuleImport = {
  glob<Module>(path: string, options: { eager: true }): Record<string, Module>;
};
const modules = (import.meta as ImportMeta & OptionalModuleImport).glob<
  typeof import('../../../features/usage/cross/RunDetails')
>(
  '../../../features/usage/cross/RunDetails.tsx',
  { eager: true },
);
const RunDetails = Object.values(modules)[0]?.RunDetails;

const codex: Run = {
  callId: 'CALL-CODEX-71',
  taskId: 'TASK-ALPHA-71',
  executor: 'Codex',
  sources: ['Orca', 'AIG', 'Codex'],
  model: 'Synthetic-Atlas',
  input: 345,
  cached: 17,
  output: 69,
  costMicros: 1987654,
  currency: 'CNY',
  durationMs: 273,
  stage: 'dev',
  outcome: 'accepted',
};
const orca: Run = {
  ...codex,
  callId: 'CALL-ORCA-82',
  taskId: 'TASK-BETA-82',
  executor: 'Orca',
  sources: ['Codex'],
  model: 'Synthetic-Boreal',
  currency: 'USD',
  stage: 'review',
  outcome: 'failed',
};
const aig: Run = {
  ...codex,
  callId: 'CALL-AIG-93',
  taskId: 'TASK-GAMMA-93',
  executor: 'AIG',
  sources: [],
  model: null,
  input: null,
  cached: null,
  output: null,
  costMicros: null,
  currency: null,
  durationMs: null,
  stage: 'rework',
  outcome: 'pending',
};
const conflicts = ['CONFLICT-X-123', 'CONFLICT-Y-456'];
const props: Props = { runs: [codex, orca, aig], conflicts };

type ControlProps = {
  children?: ReactNode;
  onChange?: (event: { currentTarget: { value: string }; target: { value: string } }) => void;
  onClick?: () => void;
};
type Action = (tree: ReactNode) => void;
type Frame = { props?: Props; act?: Action };
type View = (props: Props) => ReactNode;

function findControl(
  tree: ReactNode,
  tag: 'select' | 'input' | 'button',
): ReactElement<ControlProps> | undefined {
  for (const node of Children.toArray(tree)) {
    if (!isValidElement<ControlProps>(node)) continue;
    if (node.type === tag) return node;
    const nested = findControl(node.props.children, tag);
    if (nested) return nested;
  }
  return undefined;
}

function change(tag: 'select' | 'input', value: string): Action {
  return tree => {
    const target = { value };
    findControl(tree, tag)?.props.onChange?.({ currentTarget: target, target });
  };
}

const reset: Action = tree => findControl(tree, 'button')?.props.onClick?.();

function renderFrames(view: View | undefined, initial: Props, frames: Frame[]) {
  function Harness() {
    // React's server renderer re-renders this host after each scripted action.
    // Calling the view here uses the real dispatcher and keeps its hooks across frames.
    const [index, setIndex] = useState(0);
    const frame = frames[index];
    const tree = view?.(frame?.props ?? initial);
    if (frame && index < frames.length - 1) {
      frame.act?.(tree);
      setIndex(index + 1);
    }
    return createElement('main', null, createElement('p', null, '上层总计 9000'), tree);
  }

  return renderToStaticMarkup(createElement(Harness));
}

function renderDetails(initial: Props, ...frames: Frame[]) {
  return renderFrames(RunDetails, initial, frames);
}

function fields(html: string) {
  return Object.fromEntries(
    Array.from(html.matchAll(/<dt(?: [^>]*)?>([^<]*)<\/dt><dd(?: [^>]*)?>([^<]*)<\/dd>/g),
      ([, label, value]) => [label, value]),
  );
}

function expectRuns(html: string, expected: Run[]) {
  for (const run of props.runs) {
    if (expected.includes(run)) expect(html).toContain(run.callId);
    else expect(html).not.toContain(run.callId);
  }
}

describe('R5H 对账明细', () => {
  it('正常对照：真实 React 按事件更新状态，并保留外层总计', () => {
    function Control() {
      const [value, setValue] = useState('初始');
      return createElement('div', null,
        createElement('input', {
          value,
          onChange: event => setValue(event.currentTarget.value),
        }),
        createElement('p', null, '对照结果：' + value),
      );
    }

    expect(renderFrames(Control, props, [])).toContain('对照结果：初始');
    const html = renderFrames(Control, props, [{ act: change('input', '已更新') }, {}]);
    expect(html).toContain('对照结果：已更新');
    expect(html).toContain('上层总计 9000');
  });

  it('呈现执行工具、顺序来源链与每个对账字段，金额保留原始微元', () => {
    expectTypeOf<Parameters<NonNullable<typeof RunDetails>>[0]>().branded.toEqualTypeOf<Props>();
    expect(fields(renderDetails({ runs: [codex], conflicts: [] }))).toEqual({
      实际执行工具: 'Codex',
      上报来源链: 'Orca → AIG → Codex',
      模型: 'Synthetic-Atlas',
      '调用 ID': 'CALL-CODEX-71',
      '任务 ID': 'TASK-ALPHA-71',
      阶段: '开发',
      结果: '已验收',
      '输入 Token': '345',
      '缓存 Token': '17',
      '输出 Token': '69',
      耗时: '273 ms',
      '费用（微元）': '1987654',
      币种: 'CNY',
    });
    expect(fields(renderDetails({ runs: [orca], conflicts: [] }))).toMatchObject({
      实际执行工具: 'Orca', 上报来源链: 'Codex', 阶段: '评审', 结果: '失败', 币种: 'USD',
    });
  });

  it('区分未知与真零，并保留返工和待定状态', () => {
    expect(fields(renderDetails({ runs: [aig], conflicts: [] }))).toMatchObject({
      实际执行工具: 'AIG', 上报来源链: '未知', 模型: '未知', 阶段: '返工', 结果: '待定',
      '输入 Token': '未知', '缓存 Token': '未知', '输出 Token': '未知',
      耗时: '未知', '费用（微元）': '未知', 币种: '未知',
    });
    const zero = { ...aig, input: 0, cached: 0, output: 0, durationMs: 0, costMicros: 0, currency: 'USD' } satisfies Run;
    expect(fields(renderDetails({ runs: [zero], conflicts: [] }))).toMatchObject({
      '输入 Token': '0', '缓存 Token': '0', '输出 Token': '0',
      耗时: '0 ms', '费用（微元）': '0', 币种: 'USD',
    });
  });

  it('按实际执行工具筛选，即使同名工具也出现在别条的来源链', () => {
    const initial = renderDetails(props);
    expect(initial).toContain('全部执行工具');
    expectRuns(initial, [codex, orca, aig]);
    expectRuns(renderDetails(props, { act: change('select', 'Orca') }, {}), [orca]);
    expectRuns(renderDetails(props, { act: change('select', 'AIG') }, {}), [aig]);
  });

  it.each([
    ['任务 ID', '  tAsk-alPHa  ', codex],
    ['调用 ID', 'cALL-orcA', orca],
    ['模型', '  bOReAL ', orca],
  ] as const)('按%s进行不区分大小写的片段匹配', (_field, query, run) => {
    expectRuns(renderDetails(props, { act: change('input', query) }, {}), [run]);
  });

  it('组合筛选、区分空数据和无匹配、始终展示冲突，并可重置', () => {
    const frames = [{ act: change('select', 'Codex') }, { act: change('input', 'boreal') }];
    const empty = renderDetails(props, ...frames, {});
    expectRuns(empty, []);
    expect(empty).toContain('没有符合筛选条件的执行明细');
    expect(empty).toContain('上层总计 9000');
    expect(empty).toContain('重置筛选');
    expect(empty).toContain('未计入上层总计');
    for (const key of conflicts) expect(empty).toContain(key);

    const restored = renderDetails(props, ...frames, { act: reset }, {});
    expectRuns(restored, [codex, orca, aig]);
    expect(restored).not.toContain('没有符合筛选条件的执行明细');
    expect(restored).toContain('上层总计 9000');
    for (const key of conflicts) expect(restored).toContain(key);

    const noData = renderDetails({ runs: [], conflicts });
    expect(noData).toContain('暂无执行明细');
    expect(noData).not.toContain('没有符合筛选条件的执行明细');
    for (const key of conflicts) expect(noData).toContain(key);
    expect(renderDetails({ runs: [], conflicts: [] })).not.toContain('未计入上层总计');
  });

  it('同一挂载换入新数据或清空时，旧明细与旧冲突立即消失', () => {
    const old = renderDetails(props);
    expect(old).toContain(codex.callId);
    expect(old).toContain(conflicts[0]);
    const newer = { ...orca, callId: 'NEW-CALL-17', taskId: 'NEW-TASK-18' };
    const current = renderDetails(props, { act: change('input', 'synthetic') },
      { props: { runs: [newer], conflicts: ['NEW-CONFLICT-183'] } });
    expectRuns(current, []);
    expect(current).toContain(newer.callId);
    expect(current).toContain(newer.taskId);
    expect(current).toContain('NEW-CONFLICT-183');
    for (const key of conflicts) expect(current).not.toContain(key);

    const cleared = renderDetails(props, { act: change('input', 'synthetic') },
      { props: { runs: [], conflicts: [] } });
    expectRuns(cleared, []);
    expect(cleared).toContain('暂无执行明细');
    expect(cleared).not.toContain(codex.model);
    for (const key of conflicts) expect(cleared).not.toContain(key);
  });

  it('长 ID、模型与冲突键完整呈现，并把文本当作文本', () => {
    const callId = 'call-' + 'c'.repeat(512);
    const taskId = 'task-' + 't'.repeat(512);
    const model = 'model-' + 'm'.repeat(512);
    const conflict = 'conflict-' + 'k'.repeat(512);
    const html = renderDetails({ runs: [{ ...codex, callId, taskId, model }],
      conflicts: [conflict, '<synthetic-tag>'] });
    for (const value of [callId, taskId, model, conflict]) expect(html).toContain(value);
    expect(html).toContain('&lt;synthetic-tag&gt;');
    expect(html).not.toContain('<synthetic-tag>');
  });

  it('筛选和重置在渲染与事件路径内只访问内存', () => {
    const forbidden = vi.fn(() => { throw new Error('禁止访问网络或持久化'); });
    const storage = { getItem: forbidden, setItem: forbidden, removeItem: forbidden };
    vi.stubGlobal('fetch', forbidden);
    vi.stubGlobal('XMLHttpRequest', forbidden);
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal('indexedDB', { open: forbidden });
    try {
      const html = renderDetails(props, { act: change('input', 'boreal') }, { act: reset }, {});
      expectRuns(html, [codex, orca, aig]);
      expect(forbidden).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
