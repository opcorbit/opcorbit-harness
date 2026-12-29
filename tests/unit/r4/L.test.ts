import {
  act,
  Children,
  createElement,
  isValidElement,
  type DependencyList,
  type EffectCallback,
  type ReactElement,
  type ReactNode,
} from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decisionStatusLabel,
  type PendingDecisionItem,
  type TodayPayload,
} from '../../../features/today/model';

const renderHooks = vi.hoisted(() => ({
  state: null as null | {
    useState(initial: unknown): [unknown, (next: unknown) => void];
  },
}));

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>();
  return {
    ...react,
    useState: (initial?: unknown) =>
      renderHooks.state ? renderHooks.state.useState(initial) : react.useState(initial),
    useMemo: (factory: () => unknown, deps: DependencyList) =>
      renderHooks.state ? factory() : react.useMemo(factory, deps),
    useRef: (initial: unknown) =>
      renderHooks.state ? { current: initial } : react.useRef(initial),
    useEffect: (effect: EffectCallback, deps?: DependencyList) => {
      if (!renderHooks.state) react.useEffect(effect, deps);
    },
  };
});

function decision(
  id: string,
  opportunityId: PendingDecisionItem['opportunityId'],
  status: PendingDecisionItem['status'],
  botTag: string,
  tags: string[] = [],
): PendingDecisionItem {
  return {
    id,
    opportunityId,
    codeName: id,
    title: `合成待办 ${id}`,
    summary: '合成摘要',
    status,
    statusLabel: decisionStatusLabel(status),
    evidenceVersion: 1,
    policyEpoch: 1,
    ownerRole: '合成负责人',
    botTag,
    pendingDays: 0,
    updatedAt: '2026-12-27T00:00:00Z',
    deepLinkOpportunity: `/opportunities/${opportunityId}`,
    deepLinkWorkboard: '/workboard',
    handledByPeer: false,
    tags,
  };
}

const brief = {
  title: '合成简报',
  manualOnly: true,
  autoDispatchEnabled: false,
  manualLabel: '手动查看',
  capturedAt: '2026-12-27T00:00:00Z',
} as const;

const initialData: TodayPayload = {
  tenantId: 'r4l_synthetic_tenant',
  tenantName: '合成企业',
  actorId: 'r4l_synthetic_actor',
  actorDisplayName: '合成操作者',
  actorRole: '合成负责人',
  controlEpoch: 1,
  authorizedOpportunityIds: ['opp_alpha_001', 'opp_beta_002'],
  decisions: [
    decision('alpha-first', 'opp_alpha_001', 'pending_decision', 'Bot A', ['报价冲突']),
    decision('alpha-second', 'opp_alpha_001', 'needs_evidence', 'Bot B'),
    decision('beta-first', 'opp_beta_002', 'pending_decision', 'Bot A'),
    decision('beta-last', 'opp_beta_002', 'tightened', 'Bot B'),
  ],
  briefs: {
    morning: { ...brief, period: 'morning', highlights: [] },
    evening: { ...brief, period: 'evening', highlights: [] },
  },
  dataSource: 'offline_fixture_fallback',
};

type Workspace = typeof import('../../../features/today/TodayWorkspace').TodayWorkspace;

type RenderedProps = {
  children?: ReactNode;
  'data-testid'?: string;
  role?: string;
  'aria-label'?: string;
  tabIndex?: number;
  className?: string;
  value?: string;
  href?: string;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
  onKeyDown?: (event: { key: string; preventDefault: () => void }) => void;
};

function* renderedElements(node: ReactNode): Generator<ReactElement<RenderedProps>> {
  for (const child of Children.toArray(node)) {
    if (isValidElement<RenderedProps>(child)) {
      yield child;
      yield* renderedElements(child.props.children);
    }
  }
}

// Drive the real component's handlers and re-render with their state updates.
// The optional DOM tests below use React's normal hooks and commit effects.
function renderWorkspace(WorkspaceComponent: Workspace) {
  const state: unknown[] = [];
  let nextSlot = 0;
  let dirty = false;
  const hooks = {
    useState(initial: unknown): [unknown, (next: unknown) => void] {
      const slot = nextSlot++;
      if (slot === state.length) {
        state.push(typeof initial === 'function' ? initial() : initial);
      }
      return [state[slot], (next) => {
        const previous = state[slot];
        const value = typeof next === 'function' ? next(previous) : next;
        if (!Object.is(previous, value)) {
          state[slot] = value;
          dirty = true;
        }
      }];
    },
  };

  function render() {
    renderHooks.state = hooks;
    try {
      for (let attempt = 0; attempt < 10; attempt++) {
        nextSlot = 0;
        dirty = false;
        const nextTree = WorkspaceComponent({ initialData });
        if (!dirty) return nextTree;
      }
    } finally {
      renderHooks.state = null;
    }
    throw new Error('Today workspace did not settle after state updates');
  }

  let tree = render();
  function find(predicate: (node: ReactElement<RenderedProps>) => boolean) {
    for (const node of renderedElements(tree)) {
      if (predicate(node)) return node.props;
    }
    throw new Error('Expected Today workspace control was absent');
  }
  const byId = (id: string) => find((node) => node.props['data-testid'] === id);

  return {
    byId,
    rows: () => Array.from(renderedElements(byId('today-decisions-queue').children))
      .filter(({ props }) => props.role === 'listitem')
      .map(({ props }) => props),
    click(props: RenderedProps) {
      if (!props.onClick) throw new Error('Missing click handler');
      props.onClick();
      tree = render();
    },
    recent(term: string) {
      return find((node) => node.type === 'button' && node.props.children === term);
    },
    change(id: string, value: string) {
      const handler = byId(id).onChange;
      if (!handler) throw new Error(`Missing change handler: ${id}`);
      handler({ target: { value } });
      tree = render();
    },
    press(key: string) {
      const handler = byId('today-decisions-queue').onKeyDown;
      if (!handler) throw new Error('Missing queue keyboard handler');
      const preventDefault = vi.fn();
      handler({ key, preventDefault });
      tree = render();
      return preventDefault.mock.calls.length > 0;
    },
  };
}

describe('Today queue keyboard focus in Node (US-003 / US-070)', () => {
  let TodayWorkspace: Workspace;
  let focusedClass: string;
  let view: ReturnType<typeof renderWorkspace>;
  const allRows = ['alpha-first', 'alpha-second', 'beta-first', 'beta-last'];

  beforeAll(async () => {
    ({ TodayWorkspace } = await import('../../../features/today/TodayWorkspace'));
    const { default: styles } = await vi.importActual<{
      default: { decisionRowFocused: string };
    }>('../../../features/today/today.module.css');
    focusedClass = styles.decisionRowFocused;
  });

  beforeEach(() => {
    view = renderWorkspace(TodayWorkspace);
  });

  function expectQueue(visible: string[], focused: string | null) {
    const rows = view.rows();
    const id = (props: RenderedProps) => props['data-testid'];
    expect(rows.map(id)).toEqual(visible.map((row) => `decision-row-${row}`));
    expect(rows.filter((row) => row.className?.split(' ').includes(focusedClass)).map(id))
      .toEqual(focused === null ? [] : [`decision-row-${focused}`]);
  }

  function moveToLastRow() {
    for (let index = 1; index < allRows.length; index++) {
      expect(view.press('ArrowDown')).toBe(true);
    }
    expectQueue(allRows, 'beta-last');
  }

  it('keeps one visible highlight after a status card shrinks the queue', () => {
    moveToLastRow();
    view.click(view.byId('priority-card-pending_decision'));
    expectQueue(['alpha-first', 'beta-first'], 'beta-first');
    view.press('ArrowUp');
    view.press('ArrowUp');
    expectQueue(['alpha-first', 'beta-first'], 'alpha-first');
    view.press('ArrowDown');
    view.press('ArrowDown');
    expectQueue(['alpha-first', 'beta-first'], 'beta-first');
    view.click(view.byId('priority-card-pending_decision'));
    expectQueue(allRows, 'alpha-second');
  });

  it('keeps navigation aligned with the highlight when recent searches change the queue', () => {
    moveToLastRow();
    view.click(view.recent('opp_alpha_001'));
    expect(view.byId('today-search-input').value).toBe('opp_alpha_001');
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-second');
    view.click(view.recent('报价冲突'));
    expectQueue(['alpha-first'], 'alpha-first');
    view.click(view.recent('opp_alpha_001'));
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-first');
    view.press('ArrowDown');
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-second');
  });

  it('ignores arrows when empty and recovers the first visible highlight', () => {
    view.click(view.recent('opp_alpha_001'));
    view.press('ArrowDown');
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-second');
    view.click(view.byId('priority-card-tightened'));
    expectQueue([], null);
    expect(view.byId('today-queue-empty')).toBeTruthy();
    expect(view.press('ArrowUp')).toBe(false);
    expect(view.press('ArrowDown')).toBe(false);
    view.click(view.byId('priority-card-tightened'));
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-first');
    view.press('ArrowDown');
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-second');
  });

  it('preserves filter resets, row clicks, list semantics and unrelated keys', () => {
    expect(view.byId('today-decisions-queue')).toMatchObject({
      role: 'list',
      'aria-label': '待处理决策列表',
      tabIndex: 0,
    });
    expectQueue(allRows, 'alpha-first');
    view.click(view.byId('decision-row-beta-first'));
    expect(view.press('Enter')).toBe(false);
    expectQueue(allRows, 'beta-first');

    view.change('today-search-input', 'opp_alpha_001');
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-first');
    view.press('ArrowDown');
    view.change('today-scope-select', 'opp_alpha_001');
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-first');
    view.press('ArrowDown');
    view.change('today-bot-select', 'Bot A');
    expectQueue(['alpha-first'], 'alpha-first');
    expect(view.byId('decision-open-opp-alpha-first').href).toBe('/opportunities/opp_alpha_001');
  });
});

// Supply the absolute happy-dom entry path from a temporary install outside the checkout.
const domEntry = process.env.R4L_HAPPY_DOM;

describe.skipIf(!domEntry)('Today queue keyboard focus (US-003 / US-070)', () => {
  let browser: Window & typeof globalThis & { happyDOM: { close(): Promise<void> } };
  let createRoot: typeof import('react-dom/client').createRoot;
  let TodayWorkspace: typeof import('../../../features/today/TodayWorkspace').TodayWorkspace;
  let focusedClass: string;
  let root: Root;

  beforeAll(async () => {
    const { Window: TestWindow } = await import(/* @vite-ignore */ domEntry!);
    browser = new TestWindow({
      settings: { disableJavaScriptEvaluation: true, disableCSSFileLoading: true },
    });
    vi.stubGlobal('window', browser);
    vi.stubGlobal('self', browser);
    vi.stubGlobal('document', browser.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network call'); }));
    ({ createRoot } = await import('react-dom/client'));
    ({ TodayWorkspace } = await import('../../../features/today/TodayWorkspace'));
    const { default: styles } = await vi.importActual<{
      default: { decisionRowFocused: string };
    }>('../../../features/today/today.module.css');
    focusedClass = styles.decisionRowFocused;
  });

  afterAll(async () => {
    await browser?.happyDOM.close();
    vi.unstubAllGlobals();
  });

  beforeEach(async () => {
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () => root.render(createElement(TodayWorkspace, { initialData })));
  });

  afterEach(async () => {
    if (root) await act(async () => root.unmount());
    document.body.replaceChildren();
    document.documentElement.removeAttribute('data-theme');
  });

  function byTestId<T extends HTMLElement = HTMLElement>(id: string): T {
    const element = document.querySelector<T>(`[data-testid="${id}"]`);
    if (!element) throw new Error(`Missing element: ${id}`);
    return element;
  }

  function queue() {
    return byTestId('today-decisions-queue');
  }

  function expectQueue(visible: string[], focused: string | null) {
    const rows = Array.from(queue().querySelectorAll('[role="listitem"]'));
    const testIds = (elements: Element[]) =>
      elements.map((element) => element.getAttribute('data-testid'));
    expect(testIds(rows)).toEqual(visible.map((id) => `decision-row-${id}`));
    expect(testIds(rows.filter((row) => row.classList.contains(focusedClass))))
      .toEqual(focused === null ? [] : [`decision-row-${focused}`]);
  }

  async function press(target: EventTarget, key: string) {
    const event = new browser.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    await act(async () => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  }

  async function click(button: HTMLElement) {
    await act(async () => button.click());
  }

  function recentSearch(term: string) {
    const button = Array.from(
      byTestId('today-scoped-search').querySelectorAll('button'),
    ).find((candidate) => candidate.textContent === term);
    if (!button) throw new Error(`Missing recent search: ${term}`);
    return button;
  }

  const allRows = ['alpha-first', 'alpha-second', 'beta-first', 'beta-last'];

  async function moveToLastRow() {
    queue().focus();
    for (let index = 1; index < allRows.length; index++) {
      expect(await press(queue(), 'ArrowDown')).toBe(true);
    }
    expectQueue(allRows, 'beta-last');
  }

  it('clamps the last row when a status card narrows the queue and keeps arrows in range', async () => {
    await moveToLastRow();
    const status = byTestId('priority-card-pending_decision');
    status.focus();
    await click(status);

    expectQueue(['alpha-first', 'beta-first'], 'beta-first');
    expect(document.activeElement).toBe(status);

    queue().focus();
    await press(queue(), 'ArrowUp');
    expectQueue(['alpha-first', 'beta-first'], 'alpha-first');
    await press(queue(), 'ArrowUp');
    expectQueue(['alpha-first', 'beta-first'], 'alpha-first');
    await press(queue(), 'ArrowDown');
    await press(queue(), 'ArrowDown');
    expectQueue(['alpha-first', 'beta-first'], 'beta-first');

    await click(status);
    expectQueue(allRows, 'alpha-second');
  });

  it('keeps a single highlight when recent searches shrink and expand the queue', async () => {
    await moveToLastRow();
    const search = byTestId<HTMLInputElement>('today-search-input');
    const alphaSearch = recentSearch('opp_alpha_001');
    alphaSearch.focus();
    await click(alphaSearch);

    expect(search.value).toBe('opp_alpha_001');
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-second');
    expect(document.activeElement).toBe(alphaSearch);

    await click(recentSearch('报价冲突'));
    expectQueue(['alpha-first'], 'alpha-first');
    await click(alphaSearch);
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-first');
    queue().focus();
    await press(queue(), 'ArrowDown');
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-second');
  });

  it('clears the highlight while filters match nothing and starts at the first recovered row', async () => {
    await click(recentSearch('opp_alpha_001'));
    queue().focus();
    await press(queue(), 'ArrowDown');
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-second');

    const status = byTestId('priority-card-tightened');
    await click(status);
    expectQueue([], null);
    expect(byTestId('today-queue-empty')).toBeTruthy();
    expect(await press(queue(), 'ArrowDown')).toBe(false);
    expect(await press(queue(), 'ArrowUp')).toBe(false);

    await click(status);
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-first');
    await press(queue(), 'ArrowDown');
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-second');
  });

  it('preserves list semantics, row clicks, search shortcut, existing filter resets and revocation', async () => {
    expect(queue().getAttribute('role')).toBe('list');
    expect(queue().getAttribute('aria-label')).toBe('待处理决策列表');
    expect(queue().tabIndex).toBe(0);
    expectQueue(allRows, 'alpha-first');
    await click(byTestId('decision-row-beta-first'));
    expectQueue(allRows, 'beta-first');
    queue().focus();
    expect(await press(queue(), 'Enter')).toBe(false);
    expectQueue(allRows, 'beta-first');

    const search = byTestId<HTMLInputElement>('today-search-input');
    expect(await press(queue(), '/')).toBe(true);
    expect(document.activeElement).toBe(search);
    await act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!
        .set!.call(search, 'opp_alpha_001');
      search.dispatchEvent(new browser.Event('input', { bubbles: true }));
    });
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-first');
    await press(queue(), 'ArrowDown');

    const scope = byTestId<HTMLSelectElement>('today-scope-select');
    await act(async () => {
      scope.value = 'opp_alpha_001';
      scope.dispatchEvent(new browser.Event('change', { bubbles: true }));
    });
    expectQueue(['alpha-first', 'alpha-second'], 'alpha-first');
    await press(queue(), 'ArrowDown');

    const bot = byTestId<HTMLSelectElement>('today-bot-select');
    await act(async () => {
      bot.value = 'Bot A';
      bot.dispatchEvent(new browser.Event('change', { bubbles: true }));
    });
    expectQueue(['alpha-first'], 'alpha-first');
    expect(byTestId('decision-open-opp-alpha-first').getAttribute('href'))
      .toBe('/opportunities/opp_alpha_001');

    await click(byTestId('today-simulate-revoke-btn'));
    expectQueue([], null);
    expect(byTestId('today-queue-revoked-empty')).toBeTruthy();
    expect(search.disabled).toBe(true);
    expect(await press(queue(), 'ArrowDown')).toBe(false);
  });
});
