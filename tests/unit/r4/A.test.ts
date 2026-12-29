import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultScopedCache } from '@/client-runtime/scoped-cache';
import { UsageRollupStore, type UsagePeriodPreset } from '@/ai/metering/usage-rollup';
import { UsageWorkspace } from '@features/usage/UsageWorkspace';
import type { UsageWorkspaceInitialData } from '@features/usage/model';

type Dependencies = readonly unknown[];
type Effect = () => void | (() => void);

const rendering = vi.hoisted(() => ({
  driver: undefined as ReturnType<typeof createHookDriver> | undefined,
}));

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>();
  function driver() {
    if (!rendering.driver) throw new Error('Hook called outside the usage test render');
    return rendering.driver;
  }
  return {
    ...react,
    useState: <T,>(initial: T | (() => T)) => driver().useState(initial),
    useRef: <T,>(initial: T) => driver().useRef(initial),
    useMemo: <T,>(compute: () => T, deps: Dependencies) => driver().useMemo(compute, deps),
    useEffect: (setup: Effect, deps: Dependencies) => driver().useEffect(setup, deps, 'passive'),
    useLayoutEffect: (setup: Effect, deps: Dependencies) => driver().useEffect(setup, deps, 'layout'),
  };
});

function sameDeps(previous: Dependencies | undefined, next: Dependencies) {
  return previous !== undefined && previous.length === next.length &&
    next.every((value, index) => Object.is(previous[index], value));
}

// Execute the component and its handlers with persistent hook slots.
// The separate DOM suite covers React reconciliation and browser events.
function createHookDriver(component: () => ReactNode) {
  const slots: Array<{ value: unknown }> = [];
  const cleanups = new Set<() => void>();
  const pending = { layout: [] as Array<() => void>, passive: [] as Array<() => void> };
  let cursor = 0;
  let mounted = true;

  function slot<T>(initial: () => T) {
    const index = cursor++;
    return (slots[index] ??= { value: initial() }) as { value: T };
  }

  const driver = {
    useState<T>(initial: T | (() => T)) {
      const state = slot(() => typeof initial === 'function' ? (initial as () => T)() : initial);
      return [state.value, (next: T | ((previous: T) => T)) => {
        if (mounted) state.value = typeof next === 'function'
          ? (next as (previous: T) => T)(state.value)
          : next;
      }] as const;
    },
    useRef<T>(initial: T) {
      return slot(() => ({ current: initial })).value;
    },
    useMemo<T>(compute: () => T, deps: Dependencies) {
      const memo = slot<{ deps: Dependencies; result: T } | undefined>(() => undefined);
      if (!memo.value || !sameDeps(memo.value.deps, deps)) {
        memo.value = { deps, result: compute() };
      }
      return memo.value.result;
    },
    useEffect(setup: Effect, deps: Dependencies, phase: 'layout' | 'passive') {
      const effect = slot<{ deps?: Dependencies; cleanup?: () => void }>(() => ({})).value;
      if (sameDeps(effect.deps, deps)) return;
      pending[phase].push(() => {
        if (effect.cleanup) {
          cleanups.delete(effect.cleanup);
          effect.cleanup();
        }
        effect.deps = deps;
        effect.cleanup = setup() || undefined;
        if (effect.cleanup) cleanups.add(effect.cleanup);
      });
    },
    render(): ReactNode {
      if (!mounted) return null;
      cursor = 0;
      rendering.driver = driver;
      let view: ReactNode;
      try {
        view = component();
      } finally {
        rendering.driver = undefined;
      }
      for (const commit of pending.layout.splice(0)) commit();
      for (const commit of pending.passive.splice(0)) commit();
      return view;
    },
    unmount() {
      mounted = false;
      for (const cleanup of cleanups) cleanup();
      cleanups.clear();
    },
  };
  return driver;
}

type ViewProps = {
  children?: ReactNode;
  'data-testid'?: string;
  'aria-label'?: string;
  'aria-pressed'?: boolean;
  disabled?: boolean;
  value?: string;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
};

function* elements(view: ReactNode): Generator<ReactElement<ViewProps>> {
  for (const child of Children.toArray(view)) {
    if (isValidElement<ViewProps>(child)) {
      yield child;
      yield* elements(child.props.children);
    }
  }
}

function visibleText(view: ReactNode): string {
  return Children.toArray(view)
    .map((child) => isValidElement<ViewProps>(child) ? visibleText(child.props.children) : String(child))
    .join('');
}

function content(element: ReactElement<ViewProps> | undefined) {
  return element ? visibleText(element.props.children) : undefined;
}

const tenantId = 'r4a-synthetic-tenant';
const createdAt = '2026-12-29T01:00:00.000Z';
const nowMs = Date.parse('2026-12-29T03:00:00.000Z');
const model = 'synthetic-model';

function snapshot(
  label: string,
  period: UsagePeriodPreset,
  yuan: number | null,
): UsageWorkspaceInitialData {
  const store = new UsageRollupStore();
  if (yuan !== null) {
    store.recordLeafEvent({
      tenantId,
      projectId: 'synthetic-project',
      workItemId: 'shared-work-item',
      workItemTitle: label,
      conversationId: 'synthetic-conversation',
      answerId: 'synthetic-answer',
      turnIndex: 1,
      botId: 'synthetic-bot',
      botName: 'Synthetic Bot',
      runId: 'synthetic-run',
      actorId: 'synthetic-actor',
      connectionId: 'synthetic-connection',
      leafRequestId: `leaf-${label}`,
      operationId: `operation-${label}`,
      executionPath: 'byok',
      channelSource: 'byok_api',
      accountId: 'synthetic-account',
      accountKind: 'byok_enterprise',
      requestedModel: model,
      actualModel: model,
      approvedModelBinding: model,
      stopReason: 'end_turn',
      outcomeStatus: 'completed',
      billingBasis: 'currency_api',
      currency: 'CNY',
      costStatus: 'settled',
      settledCostMicros: yuan * 1_000_000,
      heldReservationMicros: 0,
      unknownCostUpperBoundMicros: 0,
      inputTokens: 20,
      outputTokens: 10,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      toolCallCount: 0,
      durationMs: 100,
      createdAt,
      updatedAt: createdAt,
    });
  }
  return {
    summary: store.summarize({ tenantId, period, nowMs, timezone: 'UTC' }),
    scopeVisibility: {
      actorId: 'synthetic-actor',
      actorRole: 'sme_owner',
      isOrgWide: true,
      visibilityLabel: label,
    },
    accounts: [],
    limits: [],
    reservations: [],
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function success(label: string, period: UsagePeriodPreset, yuan: number | null) {
  const { summary, ...extras } = snapshot(label, period, yuan);
  return jsonResponse({ ok: true, data: { ...summary, ...extras } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type Request = {
  url: URL;
  signal: AbortSignal | null | undefined;
  response: ReturnType<typeof deferred<Response>>;
};

describe('R4A US-066 latest usage filters', () => {
  let workspace: ReturnType<typeof createHookDriver> | undefined;
  let view: ReactNode;
  let requests: Request[];

  beforeEach(() => {
    view = null;
    requests = [];
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
      const url = new URL(input, 'https://r4a.invalid');
      if (
        url.origin !== 'https://r4a.invalid' ||
        !['/api/v1/usage/summary', '/api/v1/metering/limits'].includes(url.pathname)
      ) {
        throw new Error(`Unexpected synthetic request: ${input}`);
      }
      const response = deferred<Response>();
      requests.push({ url, signal: init?.signal, response });
      // Deliver out-of-order responses even when their signals were aborted.
      return response.promise;
    });
  });

  afterEach(() => {
    unmount();
    defaultScopedCache.clearAllOnRevocation();
    vi.unstubAllGlobals();
  });

  function render() {
    view = workspace?.render() ?? null;
  }

  function mount(initialData = snapshot('initial', 'all', 1)) {
    workspace = createHookDriver(() => UsageWorkspace({ initialData }));
    render();
  }

  function unmount() {
    workspace?.unmount();
    workspace = undefined;
    render();
  }

  function find(testId: string) {
    return Array.from(elements(view)).find((element) => element.props['data-testid'] === testId);
  }

  function refreshButton() {
    const button = Array.from(elements(view)).find((element) => element.props['aria-label'] === '刷新用量汇总');
    if (!button) throw new Error('Missing usage refresh button');
    return button;
  }

  function click(element: ReactElement<ViewProps> | undefined) {
    if (!element) throw new Error('Missing click target');
    if (!element.props.disabled) element.props.onClick?.();
    render();
  }

  function clickPeriod(period: 'today' | 'last_7d') {
    click(find(`usage-period-${period}`));
  }

  async function settle(action: () => void) {
    action();
    // Drain the fetch and response-body promises before reading the next render.
    await new Promise<void>((resolve) => setImmediate(resolve));
    render();
  }

  function latest(path: string, period?: UsagePeriodPreset, modelFilter: string | null = null) {
    const request = requests.at(-1);
    expect(request?.url.pathname).toBe(path);
    if (period) {
      expect(request?.url.searchParams.get('period')).toBe(period);
      expect(request?.url.searchParams.get('model')).toBe(modelFilter);
    }
    return request!;
  }

  function summaryRequest(period: UsagePeriodPreset, modelFilter?: string) {
    return latest('/api/v1/usage/summary', period, modelFilter);
  }

  async function deliver(request: Request, response: Response) {
    await settle(() => request.response.resolve(response));
  }

  function expectCost(yuan: number) {
    expect(content(find('kpi-settled-cost'))).toBe(`¥${yuan.toFixed(2)}`);
  }

  it('keeps the latest success when the old response body finishes last', async () => {
    mount();
    clickPeriod('today');
    const body = deferred<unknown>();
    const oldResponse = jsonResponse(null);
    vi.spyOn(oldResponse, 'json').mockImplementation(() => body.promise);
    await deliver(summaryRequest('today'), oldResponse);
    expect(oldResponse.json).toHaveBeenCalledOnce();

    clickPeriod('last_7d');
    await deliver(summaryRequest('last_7d'), success('latest-week', 'last_7d', 7));
    const oldBody: unknown = await success('stale-today', 'today', 2).json();
    await settle(() => body.resolve(oldBody));

    expect(find('usage-period-last_7d')?.props['aria-pressed']).toBe(true);
    expectCost(7);
    expect(content(find('usage-rollup-table'))).toContain('latest-week');
    expect(visibleText(view)).not.toContain('stale-today');
  });

  it('ignores a superseded API failure while the current filter is loading', async () => {
    mount();
    clickPeriod('today');
    const old = summaryRequest('today');
    clickPeriod('last_7d');
    const current = summaryRequest('last_7d');

    await deliver(old, jsonResponse({ ok: false, message: 'stale API failure' }, 500));
    expect(find('usage-status-banner')).toBeUndefined();
    expect(refreshButton().props.disabled).toBe(true);
    await deliver(current, success('latest-week', 'last_7d', 7));
    expectCost(7);
  });

  it('ignores a superseded network rejection after the latest API failure', async () => {
    mount();
    clickPeriod('today');
    const old = summaryRequest('today');
    clickPeriod('last_7d');
    await deliver(summaryRequest('last_7d'), jsonResponse({ ok: false, message: 'latest API failure' }, 500));
    await settle(() => old.response.reject(new Error('stale network failure')));

    expect(content(find('usage-status-banner'))).toContain('latest API failure');
    expectCost(1);
    expect(refreshButton().props.disabled).toBe(false);
  });

  it('does not apply an old success or finish loading from its finally', async () => {
    mount();
    clickPeriod('today');
    const old = summaryRequest('today');
    clickPeriod('last_7d');
    const current = summaryRequest('last_7d');

    await deliver(old, success('stale-today', 'today', 2));
    expect(refreshButton().props.disabled).toBe(true);
    expectCost(1);
    await deliver(current, success('latest-week', 'last_7d', 7));
    expect(refreshButton().props.disabled).toBe(false);
    expectCost(7);
  });

  it('distinguishes the first and last today requests in today → week → today', async () => {
    mount();
    clickPeriod('today');
    const firstToday = summaryRequest('today');
    clickPeriod('last_7d');
    const week = summaryRequest('last_7d');
    clickPeriod('today');
    const lastToday = summaryRequest('today');

    expect(firstToday).not.toBe(lastToday);
    await deliver(lastToday, success('latest-today', 'today', 3));
    await deliver(week, success('stale-week', 'last_7d', 7));
    await deliver(firstToday, success('stale-first-today', 'today', 2));
    expect(find('usage-period-today')?.props['aria-pressed']).toBe(true);
    expectCost(3);
    expect(content(find('usage-rollup-table'))).toContain('latest-today');
  });

  it('keeps the latest empty snapshot when an old nonempty response arrives', async () => {
    mount();
    clickPeriod('today');
    const old = summaryRequest('today');
    clickPeriod('last_7d');
    await deliver(summaryRequest('last_7d'), success('latest-empty', 'last_7d', null));
    expect(content(find('usage-rollup-table'))).toContain('暂无授权范围内的用量记录');
    await deliver(old, success('stale-today', 'today', 2));

    expect(content(find('kpi-settled-cost'))).toBe('—');
    expect(content(find('usage-rollup-table'))).toContain('暂无授权范围内的用量记录');
    expect(find('usage-leaf-drilldown')).toBeUndefined();
  });

  it('closes old drilldown and requires a fresh click even when the bucket key is shared', async () => {
    mount();
    click(find('usage-row-shared-work-item'));
    expect(content(find('usage-leaf-drilldown'))).toContain('leaf-initial');

    clickPeriod('today');
    expect(find('usage-leaf-drilldown')).toBeUndefined();
    const old = summaryRequest('today');
    clickPeriod('last_7d');
    click(find('usage-row-shared-work-item'));
    expect(find('usage-leaf-drilldown')).toBeUndefined();

    await deliver(summaryRequest('last_7d'), success('latest-week', 'last_7d', 7));
    expect(find('usage-leaf-drilldown')).toBeUndefined();
    click(find('usage-row-shared-work-item'));
    expect(content(find('usage-leaf-drilldown'))).toContain('leaf-latest-week');

    await deliver(old, success('stale-today', 'today', 2));
    expect(content(find('usage-leaf-drilldown'))).toContain('leaf-latest-week');
    expect(content(find('usage-leaf-drilldown'))).not.toContain('leaf-stale-today');
  });

  it('keeps an old drilldown inaccessible when a different filter fails', async () => {
    mount();
    clickPeriod('last_7d');
    await deliver(summaryRequest('last_7d'), jsonResponse({ ok: false, message: 'latest filter failed' }, 500));
    expectCost(1);
    expect(content(find('usage-status-banner'))).toContain('latest filter failed');

    click(find('usage-row-shared-work-item'));
    expect(find('usage-leaf-drilldown')).toBeUndefined();
  });

  it('aborts on unmount and ignores a late unauthorized response without clearing cache', async () => {
    mount();
    clickPeriod('today');
    const request = summaryRequest('today');
    const generation = defaultScopedCache.generation;
    unmount();
    await deliver(request, jsonResponse(null, 401));

    expect(defaultScopedCache.generation).toBe(generation);
    expect(request.signal?.aborted).toBe(true);
    expect(view).toBeNull();
  });

  it('ignores buffered response-body completion after unmount', async () => {
    mount();
    clickPeriod('today');
    const request = summaryRequest('today');
    const body = deferred<unknown>();
    const response = jsonResponse(null);
    vi.spyOn(response, 'json').mockImplementation(() => body.promise);
    await deliver(request, response);
    expect(response.json).toHaveBeenCalledOnce();

    unmount();
    const payload = await success('after-unmount', 'today', 2).json();
    await settle(() => body.resolve(payload));

    expect(request.signal?.aborted).toBe(true);
    expect(view).toBeNull();
  });

  it('ignores a stale 401 and still clears the workspace on an active 401', async () => {
    mount();
    clickPeriod('today');
    const old = summaryRequest('today');
    clickPeriod('last_7d');
    const current = summaryRequest('last_7d');

    await deliver(old, jsonResponse(null, 401));
    expect(find('usage-workspace-root')).not.toBeUndefined();
    expect(refreshButton().props.disabled).toBe(true);
    await deliver(current, jsonResponse(null, 401));
    expect(visibleText(view)).toContain('检测到会话撤销或权限收紧');
    expect(find('usage-workspace-root')).toBeUndefined();
  });

  it('uses the active model and period for its request and keeps the model selected when empty', async () => {
    mount();
    clickPeriod('today');
    const old = summaryRequest('today');
    const select = find('usage-model-filter');
    expect(select?.props.onChange).toBeTypeOf('function');
    select?.props.onChange?.({ target: { value: model } });
    render();
    const current = summaryRequest('today', model);
    expect(current).not.toBe(old);

    await deliver(current, success('model-empty', 'today', null));
    const filteredSelect = find('usage-model-filter');
    expect(filteredSelect?.props.value).toBe(model);
    expect(
      Array.from(elements(filteredSelect?.props.children)).some(
        (option) => option.type === 'option' && option.props.value === model,
      ),
    ).toBe(true);
    await deliver(old, success('stale-unfiltered', 'today', 2));
    expect(content(find('usage-rollup-table'))).toContain('暂无授权范围内的用量记录');
    expect(find('usage-period-today')?.props['aria-pressed']).toBe(true);
  });

  it('refreshes the active period after a budget save begun under an older period', async () => {
    const initialData = snapshot('initial', 'all', 1);
    initialData.limits.push({
      limitId: 'synthetic-limit',
      tenantId,
      projectId: 'synthetic-project',
      accountId: 'synthetic-account',
      accountKind: 'byok_enterprise',
      currency: 'CNY',
      version: 1,
      hardBudgetCapMicros: 10_000_000,
      perTurnMaxCostMicros: 2_000_000,
      maxToolCallsPerTurn: 3,
      maxModelRequestsPerTurn: 3,
      maxOutputTokensPerRequest: 100,
      allowSilentAccountFallback: false,
      allowSilentPathFallback: false,
      updatedBy: 'synthetic-actor',
      updatedAt: createdAt,
    });
    mount(initialData);
    function budgetButton(label: string) {
      return Array.from(elements(find('budget-limits-grid')?.props.children)).find(
        (button) => button.props.onClick && content(button)?.includes(label),
      );
    }
    click(budgetButton('调整单轮限额'));
    click(budgetButton('保存限额'));
    const save = latest('/api/v1/metering/limits');

    clickPeriod('last_7d');
    const firstWeek = summaryRequest('last_7d');
    await deliver(save, jsonResponse({ ok: true }));
    const lastWeek = summaryRequest('last_7d');
    expect(lastWeek).not.toBe(firstWeek);
    await deliver(lastWeek, success('latest-week-after-save', 'last_7d', 7));
    await deliver(firstWeek, success('stale-week-before-save', 'last_7d', 2));

    expectCost(7);
    expect(content(find('usage-status-banner'))).toContain('已更新项目预算限额');
  });

  it('shows the active network warning, then allows a successful retry', async () => {
    mount();
    clickPeriod('last_7d');
    await settle(() => summaryRequest('last_7d').response.reject(new Error('network unavailable')));
    expect(content(find('usage-status-banner'))).toContain('继续保留上次已核验快照');
    expectCost(1);
    expect(refreshButton().props.disabled).toBe(false);

    click(refreshButton());
    await deliver(summaryRequest('last_7d'), success('retried-week', 'last_7d', 7));
    expectCost(7);
    expect(find('usage-status-banner')).toBeUndefined();
  });

  it('allows an uncontested positive control to load and drill down', async () => {
    mount();
    clickPeriod('today');
    expect(refreshButton().props.disabled).toBe(true);
    await deliver(summaryRequest('today'), success('today-control', 'today', 4));
    expect(refreshButton().props.disabled).toBe(false);
    expectCost(4);
    click(find('usage-row-shared-work-item'));
    expect(content(find('usage-leaf-drilldown'))).toContain('leaf-today-control');
  });
});
