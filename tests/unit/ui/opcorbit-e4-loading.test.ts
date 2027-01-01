import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { act, createElement as h, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { AssignmentWorkspace } from '@features/assignment/AssignmentWorkspace';
import { ChatWorkspace } from '@features/assignment/wb30/chat/ChatWorkspace';
import { WorkComposer } from '@features/assignment/wb30/chat/WorkComposer';
import { createChatSubmissionGate } from '@features/assignment/wb30/chat/submission';
import { TurnDetailsPanel } from '@features/assignment/wb30/turn/TurnDetailsPanel';
import type { RunStatus, TurnDetailTab, TurnDetails } from '@features/assignment/wb30/turn/types';

const { JSDOM } = createRequire(resolve('packages/plane1-cockpit-ui/package.json'))('jsdom');
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let reduce: boolean;
const listeners = new Set<() => void>();
beforeEach(() => {
  const dom = new JSDOM('<main></main>', { url: 'http://localhost/' });
  vi.stubGlobal('self', dom.window);
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  reduce = false;
  dom.window.matchMedia = (query: string) => ({
    matches: reduce && query === '(prefers-reduced-motion: reduce)',
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  });
  host = document.querySelector('main')!;
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  window.close();
  vi.unstubAllGlobals();
  expect(listeners.size).toBe(0);
});
const show = (element: ReactElement) => act(async () => root.render(element));
const sizes = () => Array.from(host.querySelectorAll('svg:has(clipPath)'), svg => Number(svg.getAttribute('width')));
const bot = { id: 'bot', label: '助手' };
const destination = { draftId: 'draft', botId: bot.id, conversationId: 'chat',
  space: { kind: 'personal' as const, label: '个人' } };
const source = { botId: bot.id, conversationId: 'chat', messageId: 'reply', runId: 'run' };
const access = { canWrite: true };

it('N4 only the streaming flag adds a reply indicator, even with a run and a pending save', async () => {
  const base = { bot, destination, title: '会话', access, onFillSuggestion: vi.fn() };
  await show(h(ChatWorkspace, { ...base, thread: { status: 'loading' } }));
  expect(sizes()).toEqual([]);
  for (const streaming of [undefined, true, false]) {
    await show(h(ChatWorkspace, {
      ...base, thread: { status: 'ready', ref: source, messages: [{
        source, role: 'assistant', streaming, blocks: [[{ kind: 'text', text: '回复' }]],
        result: { id: 'report', title: '报告', revision: '1' },
      }] },
      resultSave: { status: 'saving', intentId: 'save', projects: [], visibilities: [],
        result: { source, resultId: 'report', revision: '1' } },
    }));
    expect(host.textContent).toContain('回复');
    expect(host.textContent?.includes('正在回复…')).toBe(!!streaming);
    expect(sizes()).toEqual(streaming ? [18] : []);
    if (streaming) expect(host.querySelector('[role="status"] svg.e4Loader[aria-hidden="true"]')).toBeTruthy();
  }
});

it.each(['confirmed', 'unconfirmed', 'rejected'] as const)('N4 scopes pending to its destination until %s', async status => {
  const gate = createChatSubmissionGate(() => 'req');
  const draft = { revision: '1', text: '核对', quotes: [], attachments: [] };
  const result = Promise.withResolvers<void>();
  const props = { bot, access, destination, draft, gate, modelLabel: '模型', onDraftTextChange: vi.fn(),
    onSubmit: async () => {
      await result.promise;
      return { status, requestId: 'req', userMessage: source, message: '待复核' };
    } };
  const button = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  await show(h(WorkComposer, props));
  expect(button().disabled).toBe(false);
  await act(async () => button().click());
  expect(gate.snapshot(destination).status).toBe('pending');
  expect(button().disabled).toBe(true);
  expect(button().querySelector('svg.e4Loader[width="16"]')).toBeTruthy();
  for (const change of [
    { destination: { ...destination, conversationId: 'other' } },
    { access: { canWrite: false } },
    { draft: { ...draft, attachments: [{ id: 'f', name: '附件', status: 'pending' as const }] } },
  ]) {
    await show(h(WorkComposer, { ...props, ...change }));
    expect(sizes()).toEqual([]);
    expect(button().querySelector('.lucide-arrow-up')).toBeTruthy();
    if (!change.destination) expect(button().disabled).toBe(true);
  }
  await show(h(WorkComposer, props));
  expect(sizes()).toEqual([16]);
  await act(async () => result.resolve());
  expect(gate.snapshot(destination).status).toBe(status);
  expect(sizes()).toEqual([]);
  expect(button().querySelector('.lucide-arrow-up')).toBeTruthy();
});

function panel(status: RunStatus, tab: TurnDetailTab = 'run', empty = false, stop?: TurnDetails['onRequestStop']) {
  const turn = { ...source, projectId: null, revision: 1 };
  return h(TurnDetailsPanel, { tab, id: 'test', props: {
    turn, runId: source.runId, identity: { botName: bot.label }, onTabChange: vi.fn(), onRequestStop: stop,
    evidence: { state: 'empty' }, run: { state: 'ready', value: {
      run: turn, title: '执行', scopeLabel: '个人', status, canStop: true,
      usage: { state: 'pending', reason: '待回执' },
      steps: empty ? [] : [{ id: 's', title: '核对', status: 'running' }],
    } },
  } });
}
const running = panel({ state: 'running' });
const done = panel({ state: 'completed' });
function settled() {
  expect(host.querySelector('.e4RunSlot > svg[role="img"]')).toBeTruthy();
  expect(host.querySelector('.e4Orbit, .e4Settle, clipPath, .e4RunSlot [role="status"]')).toBeNull();
}
function end(target: Element, animationName = 'e4RunOut') {
  const event = Object.assign(new window.Event('animationend', { bubbles: true }), { animationName });
  act(() => { target.dispatchEvent(event); });
}

it('PR2B-G02 keeps the orbit and status together in the trailing identity row group', async () => {
  await show(running);
  const identity = Array.from(host.querySelectorAll('span')).find(node => node.textContent === bot.label)!.parentElement!;
  const row = identity.parentElement!;
  const slot = host.querySelector('.e4RunSlot')!;
  const badge = host.querySelector('[role="status"]')!;
  expect(row.children).toHaveLength(2);
  expect(row.firstElementChild).toBe(identity);
  const group = row.lastElementChild!;
  expect(group.children).toHaveLength(2);
  expect(group.firstElementChild).toBe(slot);
  expect(slot.nextElementSibling).toBe(badge);
});

it('N5 restores semantics immediately and retires only the original orbit on its own animationend', async () => {
  expect(renderToStaticMarkup(done)).not.toContain('clipPath');
  await show(done);
  settled();
  await show(running);
  const slot = host.querySelector('.e4RunSlot')!;
  const orbit = slot.querySelector('.e4Orbit')!;
  const svg = orbit.querySelector('svg')!;
  expect(sizes()).toEqual([18, 16]);
  expect(host.querySelector('[data-step="running"] svg.e4Step[width="16"]')).toBeTruthy();
  await show(done);
  expect(host.querySelector('.e4RunSlot')).toBe(slot);
  expect(slot.querySelector('.e4Exit[aria-hidden="true"] svg')).toBe(svg);
  expect(slot.querySelector('.e4Settle[role="img"]')).toBeTruthy();
  expect(slot.nextElementSibling?.textContent).toContain('已完成');
  expect(host.querySelectorAll('[role="status"]')).toHaveLength(1);
  end(svg);
  end(orbit, 'e4RunIn');
  expect(slot.querySelector('.e4Exit')).toBe(orbit);
  await show(running);
  end(orbit);
  expect(slot.querySelector('.e4Orbit svg')).toBe(svg);
  expect(slot.querySelector('.e4Exit, [role="img"]')).toBeNull();
  await show(done);
  end(orbit);
  settled();
});

it('N6 clears exit on a motion change or a hidden tab without waiting for animationend', async () => {
  await show(running);
  await show(done);
  expect(host.querySelector('.e4Exit')).toBeTruthy();
  function change(value: boolean) {
    reduce = value;
    act(() => listeners.forEach(cb => cb()));
  }
  change(true);
  settled();
  await show(running);
  await show(done);
  settled();
  change(false);
  settled();
  await show(running);
  await show(panel({ state: 'running' }, 'evidence'));
  settled();
  await show(panel({ state: 'running' }, 'usage'));
  expect(sizes()).toEqual([18]);
  await show(done);
  await show(panel({ state: 'completed' }, 'evidence'));
  await show(done);
  settled();
});

it('N4 preserves empty summaries and stops stale steps on request, invalid receipt or terminal status', async () => {
  await show(panel({ state: 'running' }, 'run', true));
  expect(sizes()).toEqual([18]);
  expect(host.textContent).toContain('暂无步骤记录');
  const stop = Promise.withResolvers<{ state: 'accepted'; runId: string }>();
  await show(panel({ state: 'running' }, 'run', false, () => stop.promise));
  await act(async () => host.querySelector<HTMLButtonElement>('footer button')!.click());
  expect(host.querySelector('[data-step] .lucide-circle')).toBeTruthy();
  expect(host.querySelector('.e4Exit')).toBeTruthy();
  end(host.querySelector('.e4Exit')!);
  await act(async () => stop.resolve({ state: 'accepted', runId: source.runId }));
  settled();
  for (const status of [{ state: 'stopping' },
    { state: 'stopped', receipt: { runId: 'other', receiptId: 'wrong' } }, { state: 'completed' }] as const) {
    await show(panel(status));
    settled();
    expect(host.querySelector('[data-step] .lucide-circle')).toBeTruthy();
    if (status.state !== 'completed') expect(host.textContent).toContain('停止中');
  }
});

it('N4 Assignment uses the real send and SSE body reader with controlled transport, then clears on revocation', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(value) { stream = value; } });
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/v1/conversations') return Response.json({
      ok: true, requestId: 'create-id', data: { conversation: {
        ...JSON.parse(String(init.body)), conversationId: 'thread', version: 1,
      } },
    });
    if (path.endsWith('/messages?stream=1')) return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
    return Response.json({}, { status: 503 });
  });
  await show(h(AssignmentWorkspace, { fixtures: loadSyntheticFixtures() }));
  const send = host.querySelector<HTMLButtonElement>('[data-testid="assistant-send-btn"]')!;
  expect(send.disabled).toBe(true);
  expect(sizes()).toEqual([]);
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="assistant-composer"] button')!.click());
  expect(send.disabled).toBe(false);
  await act(async () => send.click());
  expect(send.disabled).toBe(true);
  expect(sizes()).toEqual([16]);
  const frame = (event: string, data: object) => act(async () => {
    stream.enqueue(new TextEncoder().encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
  });
  await frame('delta', { delta: '正在核对' });
  expect(sizes()).toEqual([18, 16]);
  expect(host.querySelector('[data-testid="assistant-streaming-turn"]')?.textContent).toContain('正在核对');
  await frame('error', { status: 401, clearClientCache: true });
  expect(host.querySelector('[data-testid="revoked-banner"]')).toBeTruthy();
  expect(host.querySelector('[data-testid="assistant-streaming-turn"]')).toBeNull();
  expect(send.disabled).toBe(true);
  expect(send.querySelector('.lucide-send')).toBeTruthy();
  expect(sizes()).toEqual([]);
});

// Direction 3: parse the desktop source as data. Never load its renderer in the root suite.
const app = 'apps/desktop/src/App.tsx';
const read = (path: string) => readFileSync(path, 'utf8');
const parse = (path: string) => ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
function visit(node: ts.Node, check: (node: ts.Node) => void) {
  check(node);
  ts.forEachChild(node, child => visit(child, check));
}

it('N4 places one decorative gate directly after the keyed host on the true arm only', () => {
  const file = parse(app);
  expect(file.text.match(/e4Gate/g)).toHaveLength(1);
  const fragments: ts.JsxFragment[] = [];
  visit(file, node => {
    if (ts.isJsxFragment(node) && node.getText().includes('className="e4Gate"')) fragments.push(node);
  });
  expect(fragments).toHaveLength(1);
  const fragment = fragments[0]!;
  const children = fragment.children.filter(node => !ts.isJsxText(node) || node.text.trim());
  expect(children.map(n => n.getText().split(/\s/)[0])).toEqual(['<DesktopWorkbenchHost', '<span']);
  expect(children[0]!.getText()).toContain('key={plane1HostMountKey}');
  expect(children[1]!.getText()).toMatch(/className="e4Gate" aria-hidden="true">\s*<OpcOrbitLoader size=\{48\} decorative \/>/);
  const branch = fragment.parent.parent;
  if (!ts.isConditionalExpression(branch)) throw Error('missing host condition');
  expect(branch.condition.getText()).toBe('bootstrapConfig && plane1Session && client && plane1HostMountKey');
  expect(branch.whenTrue.getText()).toContain('e4Gate');
  expect(branch.whenFalse.getText()).toContain('desktop-plane1-offline-state');
  expect(branch.whenFalse.getText()).not.toContain('e4Gate');
});

it('N7 permits only pre-existing non-brand inline attributes from the stacked baseline', () => {
  const baseline: Record<string, string> = {
    'features/assignment/wb30/chat/ChatWorkspace.tsx': '',
    'features/assignment/wb30/chat/WorkComposer.tsx': '',
    'features/assignment/wb30/turn/TurnDetailsPanel.tsx': '',
    'features/assignment/AssignmentWorkspace.tsx': '53f2de3f43342fec',
    'packages/plane1-cockpit-ui/src/components/MessageStreamView.tsx': '569e437eec8efa5b',
    'packages/plane1-cockpit-ui/src/components/QueuedComposer.tsx': '33a0206afe9bb71e',
    'packages/plane1-cockpit-runtime/src/host-app.tsx': 'a4811fde49857da8',
    [app]: 'eafeb24ae3da8add',
  };
  for (const [path, expected] of Object.entries(baseline)) {
    const styles: string[] = [];
    visit(parse(path), node => {
      if (ts.isJsxAttribute(node) && node.name.getText() === 'style') styles.push(node.getText());
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        expect(node.tagName.getText()).not.toBe('style');
        if (/^(OpcOrbit|RunBrandSlot)/.test(node.tagName.getText()) || /className=.*e4[A-Z]/.test(node.getText())) {
          expect(node.attributes.getText()).not.toMatch(/\bstyle\s*=/);
        }
      }
    });
    expect(styles.length ? createHash('sha256').update(styles.join('\n')).digest('hex').slice(0, 16) : '', path)
      .toBe(expected);
  }
});

it('PR2A-C01 keeps the (0,3,1) selector above the colored running step rule', () => {
  const css = read('app/cockpit/workbench.css');
  const rule = /\.wb30-workbench\[data-theme\] svg\.e4Step\s*(?:,[^{}]+)?\{\s*color:\s*var\(--e4-ink\)/;
  expect(css.replace('svg.e4Step', '.e4Step')).not.toMatch(rule);
  expect(css).toMatch(rule);
});

it('keeps the Plane 1 package-local Core byte-identical to the shared React source', () => {
  const shared = readFileSync('src/ui/harness/OpcOrbitBrandCore.tsx', 'utf8');
  const mirror = readFileSync('packages/plane1-cockpit-ui/src/components/OpcOrbitBrandCore.tsx', 'utf8');
  expect(mirror + '\n').not.toBe(shared);
  expect(mirror).toBe(shared);
});
