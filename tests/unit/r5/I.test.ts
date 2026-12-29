import { existsSync } from 'node:fs';
import {
  cloneElement,
  createElement,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useState,
  type DependencyList,
  type ReactElement,
  type ReactNode,
} from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsageRollupStore } from '@/ai/metering/usage-rollup';
import { defaultScopedCache } from '@/client-runtime';

const neighbors = vi.hoisted(() => ({
  parseReceipts: vi.fn(),
  fromCodex: vi.fn(),
  reconcile: vi.fn(),
  totals: vi.fn(),
  efficiency: vi.fn(),
  summary: vi.fn(),
  details: vi.fn(),
  manual: vi.fn(),
}));

const crossDirectory = '../../../features/usage/cross/';
function mockNeighbor(filename: string, factory: () => object) {
  const path = crossDirectory + filename;
  // Vitest keys unresolved modules by the requesting import's raw specifier.
  // Use the real path when the public neighbor has been applied.
  const resolved = existsSync(new URL(path, import.meta.url));
  vi.doMock(resolved ? path : './' + filename.replace(/\.tsx?$/, ''), factory);
}

mockNeighbor('receipts.ts', () => ({ parseReceipts: neighbors.parseReceipts }));
mockNeighbor('codex.ts', () => ({ fromCodex: neighbors.fromCodex }));
mockNeighbor('reconcile.ts', () => ({ reconcile: neighbors.reconcile }));
mockNeighbor('totals.ts', () => ({ totals: neighbors.totals }));
mockNeighbor('efficiency.ts', () => ({ efficiency: neighbors.efficiency }));
mockNeighbor('ToolSummary.tsx', () => ({
  ToolSummary: (props: { runs: unknown[]; totals: (runs: unknown[]) => unknown; efficiency: (runs: unknown[]) => unknown }) => {
    neighbors.summary(props);
    props.totals(props.runs);
    props.efficiency(props.runs);
    return null;
  },
}));
mockNeighbor('ReceiptForm.tsx', () => ({
  ReceiptForm: ({ onAdd }: { onAdd: (json: string) => string | null }) => {
    const [draft, setDraft] = useState('');
    neighbors.manual(onAdd);
    return createElement('input', {
      'data-testid': 'manual-draft',
      value: draft,
      onChange: (event: { target: { value: string } }) => setDraft(event.target.value),
    });
  },
}));
mockNeighbor('RunDetails.tsx', () => ({
  RunDetails: (props: { runs: unknown[]; conflicts: string[] }) => {
    const [filter, setFilter] = useState('');
    neighbors.details(props);
    return createElement('input', {
      'data-testid': 'details-filter',
      value: filter,
      onChange: (event: { target: { value: string } }) => setFilter(event.target.value),
    });
  },
}));
vi.mock('../../../features/usage/BillingReconcilePanel', () => ({
  BillingReconcilePanel: () => createElement('span', null, '对账面板对照'),
}));
vi.mock('@/client-runtime', () => vi.importActual('@/client-runtime/scoped-cache'));

type Effect = () => void | (() => void);
const effectPhases = ['layout', 'passive'] as const;
type EffectPhase = typeof effectPhases[number];
type ByPhase<T> = Record<EffectPhase, T[]>;
type EffectSlot = { dependencies?: DependencyList; cleanup?: () => void };
type PendingEffect = { entry: EffectSlot; setup: Effect; dependencies?: DependencyList };
type Frame = {
  component: ReactElement['type'];
  slots: unknown[];
  effects: ByPhase<EffectSlot>;
  cursor: number;
};
let rendering: { owner: Frame; pending: ByPhase<PendingEffect> } | undefined;

function slot<T>(initialize: () => T): T {
  if (!rendering) throw new Error('Missing test render frame');
  const { owner } = rendering;
  const index = owner.cursor++;
  if (!(index in owner.slots)) owner.slots[index] = initialize();
  return owner.slots[index] as T;
}

function scheduleEffect(phase: EffectPhase, setup: Effect, dependencies?: DependencyList) {
  if (!rendering) throw new Error('Missing test render frame');
  const { owner, pending } = rendering;
  const entry = slot<EffectSlot>(() => {
    const effect = {};
    owner.effects[phase].push(effect);
    return effect;
  });
  const previous = entry.dependencies;
  if (dependencies && previous && dependencies.length === previous.length
    && dependencies.every((value, index) => Object.is(value, previous[index]))) {
    return;
  }
  pending[phase].push({ entry, setup, dependencies });
}

function cleanupEffect(entry: EffectSlot) {
  const cleanup = entry.cleanup;
  entry.cleanup = undefined;
  cleanup?.();
}

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState<T>(initial: T | (() => T)) {
    const state = slot(() => ({
      value: typeof initial === 'function' ? (initial as () => T)() : initial,
    }));
    return [state.value, (next: T | ((previous: T) => T)) => {
      state.value = typeof next === 'function' ? (next as (previous: T) => T)(state.value) : next;
    }];
  },
  useRef<T>(initial: T) {
    return slot(() => ({ current: initial }));
  },
  useMemo<T>(derive: () => T) {
    return derive();
  },
  useLayoutEffect(setup: Effect, dependencies?: DependencyList) {
    scheduleEffect('layout', setup, dependencies);
  },
  useEffect(setup: Effect, dependencies?: DependencyList) {
    scheduleEffect('passive', setup, dependencies);
  },
}));

type ElementProps = {
  children?: ReactNode;
  'data-testid'?: string;
  role?: string;
  type?: string;
  value?: string;
  disabled?: boolean;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
};

function element(node: ReactNode): node is ReactElement<ElementProps> {
  return isValidElement<ElementProps>(node);
}

// Resolve React elements and attach test-only hook state to keyed component instances.
// This exercises event callbacks under Vitest's locked Node environment.
function view(root: ReactNode) {
  let active = new Map<string, Frame>();
  const render = () => {
    const rendered = new Map<string, Frame>();
    const pending: ByPhase<PendingEffect> = { layout: [], passive: [] };
    function visit(node: ReactNode, path: string): ReactNode {
      if (Array.isArray(node)) {
        return node.map((child: ReactNode, index) => visit(child, `${path}/${index}`));
      }
      if (!element(node)) return node;
      const key = `${path}:${node.key ?? ''}`;
      if (typeof node.type === 'function') {
        const previous = active.get(key);
        const owner: Frame = previous?.component === node.type
          ? previous
          : { component: node.type, slots: [], effects: { layout: [], passive: [] }, cursor: 0 };
        const componentEffects: ByPhase<PendingEffect> = { layout: [], passive: [] };
        owner.cursor = 0;
        rendered.set(key, owner);
        rendering = { owner, pending: componentEffects };
        let output: ReactNode;
        try {
          output = (node.type as (props: ElementProps) => ReactNode)(node.props);
        } finally {
          rendering = undefined;
        }
        const subtree = visit(output, `${key}/render`);
        for (const phase of effectPhases) pending[phase].push(...componentEffects[phase]);
        return subtree;
      }
      const children = visit(node.props.children, `${key}/children`);
      return typeof node.type === 'string' ? cloneElement(node, {}, children) : children;
    }

    const tree = visit(root, 'root');
    const removed = [...active].filter(([key, owner]) => rendered.get(key) !== owner);
    active = rendered;
    for (const phase of effectPhases) {
      for (const [, owner] of removed) owner.effects[phase].forEach(cleanupEffect);
      for (const { entry } of pending[phase]) cleanupEffect(entry);
      for (const { entry, setup, dependencies } of pending[phase]) {
        entry.dependencies = dependencies;
        entry.cleanup = setup() || undefined;
      }
    }
    return tree;
  };
  disposers.push(() => {
    for (const phase of effectPhases) {
      active.forEach((owner) => owner.effects[phase].forEach(cleanupEffect));
    }
    active.clear();
  });
  return render;
}

function find(node: ReactNode, match: (candidate: ReactElement<ElementProps>) => boolean): ReactElement<ElementProps> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, match);
      if (found) return found;
    }
  } else if (element(node)) {
    return match(node) ? node : find(node.props.children, match);
  }
  return undefined;
}

function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('');
  if (element(node)) return text(node.props.children);
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}

function byId(tree: ReactNode, id: string) {
  return find(tree, (node) => node.props['data-testid'] === id);
}

function button(tree: ReactNode, name: string) {
  const target = find(tree, (node) => node.type === 'button' && text(node) === name);
  expect(target?.props.type, name).toBe('button');
  return target!.props;
}

function inputFor(tree: ReactNode, field: string) {
  const label = find(tree, (node) => node.type === 'label' && text(node) === field);
  const input = find(label, (node) => node.type === 'textarea');
  expect(input?.props.onChange, field).toBeTypeOf('function');
  return input!.props;
}

function enter(tree: ReactNode, field: string, value: string) {
  inputFor(tree, field).onChange!({ target: { value } });
}

const auditPath = crossDirectory + 'UsageAudit.tsx';
const auditModule = existsSync(new URL(auditPath, import.meta.url))
  ? await import(/* @vite-ignore */ auditPath) as { UsageAudit?: () => ReactNode }
  : undefined;
const { UsageWorkspace } = await import('../../../features/usage/UsageWorkspace');

const receipt = {
  callId: 'call.synthetic',
  taskId: 'task.synthetic',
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
  outcome: 'accepted',
} as const;
const pack = (rows: unknown[]) => JSON.stringify(rows);
const disposers: Array<() => void> = [];
const standard = '标准回执 JSON 数组';
const snapshot = 'Codex 脱敏快照';

function openAudit() {
  const render = view(createElement(auditModule?.UsageAudit ?? (() => null)));
  expect(byId(render(), 'cross-tool-usage'), '跨工具用量可见').toBeDefined();
  return render;
}

function openWorkspace() {
  return view(createElement(UsageWorkspace, {
    initialData: {
      summary: new UsageRollupStore().summarize({ tenantId: 'synthetic-tenant', nowMs: 0 }),
      scopeVisibility: {
        actorId: 'synthetic-actor', actorRole: 'reviewer', isOrgWide: false, visibilityLabel: '合成可见范围',
      },
      accounts: [], limits: [], reservations: [],
    },
  }));
}

async function revokeWith401(render: ReturnType<typeof view>) {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
  vi.stubGlobal('fetch', fetchMock);
  byId(render(), 'usage-period-today')!.props.onClick!();
  await vi.waitFor(() => expect(text(render())).toContain('用量台账已清屏'));
  const signal = fetchMock.mock.calls[0]?.[1]?.signal;
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/v1/usage/summary?period=today', {
    method: 'GET', credentials: 'include', headers: { Accept: 'application/json' },
    ...(signal === undefined ? {} : { signal }),
  });
  if (signal !== undefined) {
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(true);
  }
}

beforeEach(() => {
  vi.resetAllMocks();
  neighbors.parseReceipts.mockImplementation((input: string) => JSON.parse(input));
  neighbors.reconcile.mockImplementation((rows: unknown[]) => ({ runs: rows, conflicts: [] }));
});

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  defaultScopedCache.clearAllOnRevocation();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('原版行为对照', () => {
  it('正常分支挂载账单对账，既有 401 撤权会移除正常分支', async () => {
    const render = openWorkspace();
    const scope = { tenantId: 'synthetic-tenant', opportunityId: 'usage_ledger' };
    expect(text(byId(render(), 'usage-billing-reconcile-mount'))).toBe('对账面板对照');
    expect(defaultScopedCache.get(scope, 'usage_summary_generated_at')).toBeDefined();
    await revokeWith401(render);
    expect(byId(render(), 'usage-workspace-root')).toBeUndefined();
    expect(byId(render(), 'usage-billing-reconcile-mount')).toBeUndefined();
    expect(defaultScopedCache.get(scope, 'usage_summary_generated_at')).toBeUndefined();
  });

  it('提交后先运行布局副作用，依赖变化和卸载会执行对应的清理', () => {
    const events: string[] = [];

    function Child({ value }: { value: number }) {
      events.push(`child:${value}`);
      return createElement('span', null, value);
    }

    function Probe({ value }: { value: number }) {
      events.push(`render:${value}`);
      useEffect(() => {
        events.push(`passive:${value}`);
        return () => { events.push(`passive cleanup:${value}`); };
      }, [value]);
      useLayoutEffect(() => {
        events.push(`layout:${value}`);
        return () => { events.push(`layout cleanup:${value}`); };
      }, [value]);
      return createElement(Child, { value });
    }

    function Parent() {
      const [value, setValue] = useState<number | null>(1);
      return createElement('div', null,
        createElement('button', { type: 'button', onClick: () => setValue(2) }, '更新'),
        createElement('button', { type: 'button', onClick: () => setValue(null) }, '卸载'),
        value === null ? null : createElement(Probe, { value }),
      );
    }

    const render = view(createElement(Parent));
    function expectCommit(...expected: string[]) {
      const tree = render();
      expect(events.splice(0)).toEqual(expected);
      return tree;
    }

    expectCommit('render:1', 'child:1', 'layout:1', 'passive:1');
    const unchanged = expectCommit('render:1', 'child:1');
    button(unchanged, '更新').onClick!();
    const updated = expectCommit(
      'render:2', 'child:2', 'layout cleanup:1', 'layout:2', 'passive cleanup:1', 'passive:2',
    );
    button(updated, '卸载').onClick!();
    expectCommit('layout cleanup:2', 'passive cleanup:2');
    expectCommit();
  });
});

describe('跨工具用量的装配', () => {
  it('正常分支紧邻对账入口，401 后卸载，重新挂载没有旧账', async () => {
    const render = openWorkspace();
    const root = byId(render(), 'usage-workspace-root');
    const siblings = root?.props.children as ReactNode[];
    const billing = siblings.findIndex((child) => element(child) && child.props['data-testid'] === 'usage-billing-reconcile-mount');
    expect(billing).toBeGreaterThan(0);
    expect(byId(siblings[billing - 1], 'cross-tool-usage')).toBeDefined();

    expect(neighbors.manual.mock.lastCall?.[0](pack([receipt]))).toBeNull();
    expect(text(byId(render(), 'cross-tool-usage'))).toContain('原始回执 1 条');
    await revokeWith401(render);
    expect(byId(render(), 'cross-tool-usage')).toBeUndefined();
    expect(text(byId(openWorkspace()(), 'cross-tool-usage'))).toContain('原始回执 0 条');
  });

  it('空账可折叠，示例仅是提示，按钮不会提交表单', () => {
    const tree = openAudit()();
    expect(byId(tree, 'cross-tool-usage')?.type).toBe('details');
    expect(text(find(tree, (node) => node.type === 'summary'))).toBe('跨工具用量');
    expect(text(tree)).toContain('原始回执 0 条');
    expect(text(tree)).toContain('执行方 + callId');
    expect(text(tree)).toContain('上报方');
    expect(text(tree)).toContain('勿粘贴原始日志');
    expect(text(tree)).toContain('区间不可与明细重叠');
    expect(text(tree)).toContain('非实时账单');
    expect(text(tree)).toContain('cached_input_tokens');
    expect(neighbors.reconcile).toHaveBeenCalledWith([]);
    expect(neighbors.parseReceipts).not.toHaveBeenCalled();
    expect(neighbors.fromCodex).not.toHaveBeenCalled();
    expect(button(tree, '导出回执 JSON').disabled).toBe(true);
  });

  it('三路验证后追加，原始条数与去重或冲突结果独立，邻居收到无冲突范围', () => {
    const converted = { ...receipt, callId: 'call.codex', source: 'Codex' };
    const conflicting = { ...receipt, input: 42 };
    neighbors.fromCodex.mockReturnValue(converted);
    const { source, ...runFields } = converted;
    const runs = [{ ...runFields, sources: [source] }];
    const conflicts = ['Codex/call.synthetic'];
    const render = openAudit();
    enter(render(), standard, pack([receipt, receipt]));
    button(render(), '导入标准回执').onClick!();
    expect(text(render())).toContain('原始回执 2 条');
    expect(inputFor(render(), standard).value).toBe('');

    const counters = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
    const codexDraft = JSON.stringify({
      callId: 'call.codex', taskId: 'task.synthetic', model: null, stage: 'dev',
      outcome: 'accepted', before: counters, after: counters,
    });
    enter(render(), snapshot, codexDraft);
    button(render(), '导入 Codex 快照').onClick!();
    expect(neighbors.fromCodex).toHaveBeenCalledWith(codexDraft);
    expect(neighbors.parseReceipts).toHaveBeenLastCalledWith(pack([converted]));
    expect(inputFor(render(), snapshot).value).toBe('');
    expect(neighbors.manual.mock.lastCall?.[0](pack([conflicting]))).toBeNull();

    neighbors.reconcile.mockReturnValue({ runs, conflicts });
    const tree = render();
    expect(neighbors.reconcile).toHaveBeenLastCalledWith([receipt, receipt, converted, conflicting]);
    expect(neighbors.summary).toHaveBeenLastCalledWith({
      runs, totals: neighbors.totals, efficiency: neighbors.efficiency,
    });
    expect(neighbors.totals).toHaveBeenLastCalledWith(runs);
    expect(neighbors.efficiency).toHaveBeenLastCalledWith(runs);
    expect(neighbors.details).toHaveBeenLastCalledWith({ runs, conflicts });
    expect(text(tree)).toContain('原始回执 4 条');
    expect(text(tree)).toContain('已计调用 1 次');
    expect(text(tree)).toContain('冲突 1 个');
    expect(text(tree)).toContain('仅统计无冲突的调用');
  });

  it('各入口失败保留旧账和输入，错误不回显解析器带出的内容', () => {
    const render = openAudit();
    expect(neighbors.manual.mock.lastCall?.[0](pack([receipt]))).toBeNull();
    const draft = 'synthetic-private-draft';
    const error = new Error(draft);
    neighbors.parseReceipts.mockImplementationOnce(() => { throw error; });
    neighbors.fromCodex.mockImplementationOnce(() => { throw error; });

    const mixedDraft = pack([receipt, { ...receipt, callId: draft, input: -1 }]);
    enter(render(), standard, mixedDraft);
    button(render(), '导入标准回执').onClick!();
    enter(render(), snapshot, draft);
    button(render(), '导入 Codex 快照').onClick!();
    const tree = render();
    expect(text(tree)).toMatch(/导入失败/);
    expect(text(tree)).not.toContain(draft);
    expect(inputFor(tree, standard).value).toBe(mixedDraft);
    expect(inputFor(tree, snapshot).value).toBe(draft);
    neighbors.parseReceipts.mockImplementationOnce(() => { throw error; });
    const message = neighbors.manual.mock.lastCall?.[0](draft);
    expect(message).toMatch(/导入失败/);
    expect(message).not.toContain(draft);
    expect(text(tree)).toContain('原始回执 1 条');
  });

  it('累计上限 500 按原始条数，同一次渲染的后续批次也不会部分入账', () => {
    const render = openAudit();
    const add = neighbors.manual.mock.lastCall?.[0] as (json: string) => string | null;
    expect(add(pack(Array.from({ length: 499 }, () => receipt)))).toBeNull();
    expect(add(pack([receipt, receipt]))).toContain('500');
    expect(add(pack([receipt]))).toBeNull();
    expect(add(pack([receipt]))).toContain('500');
    expect(text(render())).toContain('原始回执 500 条');
    expect(neighbors.reconcile.mock.lastCall?.[0]).toHaveLength(500);
  });

  it('下载可复导的全部已验证回执，清空同时重置两种草稿、手填和筛选', async () => {
    const render = openAudit();
    const other = { ...receipt, outcome: 'failed' };
    const raw = [receipt, receipt, other];
    expect(neighbors.manual.mock.lastCall?.[0](pack(raw))).toBeNull();
    neighbors.reconcile.mockReturnValue({ runs: [], conflicts: ['Codex/call.synthetic'] });
    enter(render(), standard, 'unvalidated-standard');
    enter(render(), snapshot, 'unvalidated-codex');
    byId(render(), 'manual-draft')!.props.onChange!({ target: { value: 'manual-state' } });
    byId(render(), 'details-filter')!.props.onChange!({ target: { value: 'filter-state' } });

    const download = { href: '', download: '', click: vi.fn(), remove: vi.fn() };
    vi.stubGlobal('document', {
      createElement: vi.fn().mockReturnValue(download),
      body: { appendChild: vi.fn() },
    });
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:synthetic');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const fetchMock = vi.fn();
    const writeStorage = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('localStorage', { setItem: writeStorage });
    vi.stubGlobal('sessionStorage', { setItem: writeStorage });
    button(render(), '导出回执 JSON').onClick!();
    const blob = createUrl.mock.lastCall?.[0] as Blob;
    const exported = await blob.text();
    expect(blob.type).toBe('application/json');
    expect(JSON.parse(exported)).toEqual(raw);
    expect(download.download).toMatch(/\.json$/);
    expect(download.click).toHaveBeenCalledOnce();
    expect(revokeUrl).toHaveBeenCalledWith('blob:synthetic');

    button(render(), '清空全部').onClick!();
    neighbors.reconcile.mockReturnValue({ runs: [], conflicts: [] });
    const cleared = render();
    expect(text(cleared)).toContain('原始回执 0 条');
    expect(byId(cleared, 'manual-draft')?.props.value).toBe('');
    expect(byId(cleared, 'details-filter')?.props.value).toBe('');
    for (const name of [standard, snapshot]) {
      expect(inputFor(cleared, name).value).toBe('');
    }
    expect(button(cleared, '导出回执 JSON').disabled).toBe(true);
    expect(neighbors.manual.mock.lastCall?.[0](exported)).toBeNull();
    expect(text(render())).toContain('原始回执 3 条');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(writeStorage).not.toHaveBeenCalled();
  });
});
