import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit, type Page } from '@playwright/test';
import { renderToStaticMarkup } from 'react-dom/server';
import { DesktopRetryBootstrapButton } from '../App';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { build } from 'vite';

const desktop = fileURLToPath(new URL('../../', import.meta.url));
const outDir = mkdtempSync(path.join(tmpdir(), 'e4-desktop-'));
const entry = path.join(desktop, 'src/e4-entry.tsx');
// The normal desktop Vite config compiles the real components and their styles.
// Only component inputs and transport outcomes are controlled in this renderer.
const fixture = `
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import '@opcorbit/plane1-cockpit-ui/styles.css';
import './styles/tokens.css';
import './styles/globals.css';
import { App } from './App';
import { TurnDetailsPanel } from '@features/assignment/wb30/turn/TurnDetailsPanel';
import drawer from '@features/assignment/wb30/turn/TurnDrawer.module.css';
import { WorkComposer } from '@features/assignment/wb30/chat/WorkComposer';
import { createChatSubmissionGate } from '@features/assignment/wb30/chat/submission';

const root = createRoot(document.getElementById('root'));
const turn = { botId: 'bot', projectId: null, conversationId: 'thread', messageId: 'reply', revision: 1 };
const gate = createChatSubmissionGate(() => 'request');
const destination = { botId: 'bot', draftId: 'draft', space: { kind: 'personal', label: '个人' } };
const draft = { revision: '1', text: '核对本轮执行记录', attachments: [], quotes: [] };
const pending = () => new Promise(() => {});
gate.submit(destination, draft, pending);
window.renderRun = (state, theme, botName = '助手') => flushSync(() => root.render(
  <div className="wb30-workbench" data-theme={theme}>
    <section className="wb30-left"><div className="wb30-composer"><WorkComposer bot={{ id: 'bot', label: '助手' }} access={{ canWrite: true }}
      gate={gate} destination={destination} draft={draft} modelLabel="本地模型" theme={theme}
      onDraftTextChange={() => {}} onSubmit={pending} suppressPartialNotices /></div></section>
    <aside className={drawer.drawer}>
      <TurnDetailsPanel id="detail" tab="run" props={{
        turn, runId: 'run', identity: { botName }, onTabChange() {}, evidence: { state: 'empty' },
        run: { state: 'ready', value: { run: { ...turn, runId: 'run' }, status: { state },
          title: '核对执行记录', scopeLabel: '本轮对话', usage: { state: 'pending' },
          steps: [{ id: 'step', title: '核对依据', status: state === 'running' ? 'running' : 'done' }] } }
      }} />
    </aside>
  </div>
));
if (location.pathname === '/turn') window.renderRun('running', 'light');
else root.render(<App />);
`;

beforeAll(async () => {
  await build({
    root: desktop, logLevel: 'error',
    plugins: [{ name: 'e4-renderer', resolveId: id => id === entry ? id : null,
      load: id => id === entry ? fixture : null }],
    build: { outDir, emptyOutDir: true, copyPublicDir: false, cssCodeSplit: false,
      rollupOptions: { input: entry, output: { inlineDynamicImports: true, entryFileNames: 'entry.js' } } },
  });
}, 60_000);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

async function mount(page: Page, scenario: 'boot' | 'gate' | 'turn') {
  const css = readdirSync(path.join(outDir, 'assets')).find(name => name.endsWith('.css'));
  expect(css).toBeTruthy();
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/' + scenario) return route.fulfill({ contentType: 'text/html',
      body: '<!DOCTYPE html><meta charset="utf-8"><link rel="stylesheet" href="/assets/' + css +
        '"><div id="root"></div><script type="module" src="/entry.js"></script>' });
    if (url.pathname === '/entry.js' || url.pathname === '/assets/' + css) {
      return route.fulfill({ path: path.join(outDir, url.pathname) });
    }
    // Hold the preview host at its access check and the switch at its transport boundary.
    if (['/api/plane1/health', '/api/plane1/execution-mode'].includes(url.pathname)) return;
    return route.abort();
  });
  await page.addInitScript(mode => {
    if (mode === 'gate') Object.assign(window, {
      __OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__: { apiBaseUrl: location.origin, executionMode: 'byok' },
    });
    if (mode === 'boot') Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: { transformCallback: () => 1, invoke(command: string) {
        if (command === 'get_desktop_session_state') {
          return new Promise((_, reject) => Object.assign(window, { failBoot: () => reject(Error('offline')) }));
        }
        return Promise.resolve(1);
      } },
    });
  }, scenario);
  page.setDefaultTimeout(6500);
  await page.goto('http://127.0.0.1:4311/' + scenario);
}

// Exercise text wrapping and notices on the real stage. The sibling stays in
// place while the different host roots exercise the CSS visibility contract.
async function geometry(page: Page, notice: boolean, lines: number) {
  return page.evaluate(({ notice, lines }) => {
    const stage = document.querySelector<HTMLElement>('.desktop-cockpit-stage')!;
    const status = stage.querySelector<HTMLElement>('[role="status"]')!;
    const gate = stage.querySelector<HTMLElement>(':scope > .e4Gate')!;
    document.querySelector('#stress')?.remove();
    if (notice) {
      const banner = document.createElement('div');
      banner.id = 'stress';
      banner.className = 'notice info';
      banner.setAttribute('role', 'status');
      banner.textContent = '连接状态已更新';
      stage.parentElement!.before(banner);
    }
    const text = document.createElement('span');
    for (let i = 0; i < lines; i++) {
      if (i) text.append(document.createElement('br'));
      text.append('正在核验本地运行时与访问权限…');
    }
    status.replaceChildren(text);
    const range = document.createRange();
    range.selectNodeContents(text);
    const stageBox = stage.getBoundingClientRect();
    const slot = gate.getBoundingClientRect();
    const measure = () => [status.getBoundingClientRect().height, range.getBoundingClientRect().top,
      range.getBoundingClientRect().bottom];
    const visible = measure();
    const gap = range.getBoundingClientRect().top - slot.bottom;
    const rows = new Set(Array.from(range.getClientRects()).filter(r => r.width > 0).map(r => r.top)).size;
    gate.hidden = true;
    gate.style.display = 'none';
    const control = measure();
    gate.removeAttribute('style');
    gate.hidden = false;
    return { visible, control, gap, rows, height: stageBox.height, width: slot.width, size: slot.height,
      top: slot.top - stageBox.top, scroll: stage.scrollHeight - stage.clientHeight,
      dx: Math.abs(slot.left + slot.width / 2 - stageBox.left - stageBox.width / 2) };
  }, { notice, lines });
}

async function hiddenGate(page: Page) {
  expect(await page.locator('.e4Gate').evaluate(gate => [
    getComputedStyle(gate).display, gate.getBoundingClientRect().height, gate.getAnimations({ subtree: true }).length,
  ])).toEqual(['none', 0, 0]);
}

function compositeContrast(fg: number[], bg: number[], surface: number[], opacity: number) {
  const luminance = (rgb: number[]) => rgb.reduce((sum, channel, index) => {
    const c = (channel * opacity + surface[index]! * (1 - opacity)) / 255;
    const linear = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
  }, 0);
  const a = luminance(fg), b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

it('keeps the disabled retry icon static during revocation', () => {
  const html = renderToStaticMarkup(<DesktopRetryBootstrapButton plane1Loading={false} revokePending onRetry={() => {}} />);
  expect(html).toContain('disabled');
  expect(html).toContain('lucide-refresh-cw');
  expect(html).not.toContain('clipPath');
});

type FixtureWindow = Window & { renderRun: (state: 'running' | 'completed', theme: string, botName?: string) => void };

for (const engine of [chromium, webkit]) {
  it(engine.name() + ' · boots, restores retry icons, centers the host gate and freezes switches', async () => {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage();
      await mount(page, 'boot');
      const id = (name: string) => page.getByTestId(name);
      const chip = id('desktop-runtime-status-chip');
      const card = id('desktop-plane1-offline-state');
      const retry = id('desktop-retry-bootstrap-btn');
      await chip.locator('svg.e4Loader[width="16"]').waitFor();
      expect(await card.locator('svg.e4Loader[width="48"]').count()).toBe(1);
      expect(await retry.locator('svg.e4Loader[width="16"]').count()).toBe(1);
      expect(await retry.isDisabled()).toBe(true);
      expect(await page.locator('.e4Gate').count()).toBe(0);
      expect(await page.locator('.desktop-plane1-empty-state[role="status"]').count()).toBe(0);
      await page.evaluate('window.failBoot()');
      await chip.locator('.lucide-wifi-off').waitFor();
      expect(await card.locator('.lucide-shield-alert').count()).toBe(1);
      expect(await retry.locator('.lucide-refresh-cw').count()).toBe(1);
      expect(await retry.isEnabled()).toBe(true);
      expect(await page.locator('clipPath, .e4Gate').count()).toBe(0);
      await page.close();

      const gatePage = await browser.newPage();
      await mount(gatePage, 'gate');
      const slot = gatePage.locator('.desktop-cockpit-stage > [role="status"] + .e4Gate');
      await slot.locator('svg[width="48"]').waitFor();
      expect(await slot.getAttribute('aria-hidden')).toBe('true');
      for (const [width, height] of [[1380, 880], [980, 640]] as const) {
        await gatePage.setViewportSize({ width, height });
        for (const notice of [false, true]) for (const lines of [1, 2, 3]) {
          const box = await geometry(gatePage, notice, lines);
          expect(box.rows).toBe(lines);
          expect(box.height).toBeGreaterThanOrEqual(192);
          expect([box.width, box.size]).toEqual([48, 48]);
          expect(box.top).toBeGreaterThanOrEqual(0);
          expect(box.dx).toBeLessThanOrEqual(1);
          expect(box.gap).toBeGreaterThan(0);
          expect(box.scroll).toBe(0);
          expect(box.visible).toEqual(box.control);
        }
      }
      await gatePage.evaluate(() => window.dispatchEvent(new Event('offline')));
      const retryHost = gatePage.getByRole('button', { name: /未连通，重试连接/ });
      await retryHost.waitFor();
      await hiddenGate(gatePage);
      await retryHost.click();
      await slot.waitFor();
      // Structural controls for the frozen Host's alternative roots, without a live session.
      for (const kind of ['unsupported', 'ready', 'ip01']) {
        await gatePage.locator('.e4Gate').evaluate((gate, kind) => {
          const node = document.createElement(kind === 'ip01' ? 'main' : 'div');
          if (kind === 'unsupported') {
            node.className = 'desktop-plane1-empty-state';
            node.setAttribute('role', 'status');
            node.append(document.createElement('button'));
          } else if (kind === 'ready') node.className = 'wb30-workbench';
          gate.previousElementSibling!.replaceWith(node);
        }, kind);
        await hiddenGate(gatePage);
      }
      await gatePage.close();

      const switching = await browser.newPage();
      await mount(switching, 'gate');
      const select = switching.getByLabel('运行路径选择');
      await switching.locator('.e4Gate').waitFor();
      await select.selectOption('byos_internal_self_use');
      await switching.getByRole('button', { name: '确认再授权并切换' }).click();
      const overlay = switching.getByTestId('channel-switch-freeze-overlay');
      await overlay.locator('svg.e4Loader[width="48"]').waitFor();
      expect(await overlay.getAttribute('aria-live')).toBe('assertive');
      expect(await select.isDisabled()).toBe(true);
      expect(await switching.getByTestId('desktop-governance-topbar').isVisible()).toBe(true);
    } finally {
      await browser.close();
    }
  }, 45_000);

  it(engine.name() + ' · checks composited send contrast, real 160ms end events and reduced motion', async () => {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ reducedMotion: 'no-preference' });
      await mount(page, 'turn');
      const slot = page.locator('.e4RunSlot');
      await slot.locator('svg[width="18"]').waitFor();
      for (const theme of ['light', 'dark']) {
        await page.evaluate(theme => (window as unknown as FixtureWindow).renderRun('running', theme), theme);
        const layout = await page.locator('aside').getByText('助手', { exact: true }).evaluate(label => {
          const identity = label.parentElement!;
          const slot = identity.parentElement!.querySelector('.e4RunSlot')!;
          const slotRect = slot.getBoundingClientRect();
          const badgeRect = slot.parentElement!.querySelector('[role="status"]')!.getBoundingClientRect();
          const identityRect = identity.getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(label);
          return {
            width: label.closest('aside')!.getBoundingClientRect().width,
            lines: new Set(Array.from(text.getClientRects(), rect => rect.top)).size,
            gap: badgeRect.left - slotRect.right,
            dy: Math.abs(slotRect.top + slotRect.height / 2 - (badgeRect.top + badgeRect.height / 2)),
            clearance: slotRect.left - Math.max(identityRect.right, text.getBoundingClientRect().right),
          };
        });
        expect(layout.width).toBe(408);
        expect(layout.lines).toBe(1);
        expect(layout.gap).toBeGreaterThanOrEqual(0);
        expect(layout.gap).toBeLessThanOrEqual(16);
        expect(layout.dy).toBeLessThanOrEqual(2);
        expect(layout.clearance).toBeGreaterThan(0);
        const colors = await page.locator('button:disabled[aria-label="发送中"] svg.e4Loader[width="16"]').evaluate(svg => {
          const button = getComputedStyle(svg.parentElement!);
          const rgb = (color: string) => color.match(/\d+/g)!.map(Number);
          return { fg: rgb(getComputedStyle(svg).color), bg: rgb(button.backgroundColor),
            surface: rgb(getComputedStyle(svg.closest('form')!).backgroundColor), opacity: Number(button.opacity),
            step: rgb(getComputedStyle(document.querySelector('svg.e4Step')!).color) };
        });
        const dark = theme === 'dark';
        expect(colors.fg).toEqual(dark ? [255, 255, 255] : [9, 9, 11]);
        expect(colors.step).toEqual(colors.fg);
        expect(colors.bg).toEqual(dark ? [38, 51, 83] : [230, 237, 255]);
        expect(colors.surface).toEqual(dark ? [27, 32, 44] : [255, 255, 255]);
        expect(colors.opacity).toBe(0.75);
        expect(compositeContrast(colors.fg, colors.bg, colors.surface, colors.opacity)).toBeGreaterThan(4.5);
      }
      expect(await page.locator('svg.e4Loader').isVisible()).toBe(true);
      const result = await slot.evaluate(async node => {
        const events: Record<string, number> = {};
        const end = new Promise<void>(resolve => {
          node.addEventListener('animationend', event => {
            const { animationName, elapsedTime } = event as AnimationEvent;
            events[animationName] = elapsedTime;
            if (events.e4RunIn && events.e4RunOut) resolve();
          }, true);
        });
        (window as unknown as FixtureWindow).renderRun('completed', 'dark');
        const exit = node.querySelector('.e4Exit')!;
        const mark = node.querySelector('.e4Settle[role="img"]')!;
        const same = JSON.stringify(exit.getBoundingClientRect()) === JSON.stringify(mark.getBoundingClientRect());
        await end;
        return { events, same };
      });
      expect(result.same).toBe(true);
      expect(result.events).toEqual({ e4RunIn: 0.16, e4RunOut: 0.16 });
      await slot.locator('.e4Orbit').waitFor({ state: 'detached' });
      expect(await slot.locator('clipPath, [role="status"]').count()).toBe(0);
      await page.evaluate(() => (window as unknown as FixtureWindow).renderRun('completed', 'dark', '长名称助手'.repeat(8)));
      expect(await page.locator('aside [role="status"]').evaluate(badge =>
        badge.getBoundingClientRect().right <= badge.closest('aside')!.getBoundingClientRect().right)).toBe(true);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.evaluate("window.renderRun('running','light')");
      expect(await slot.evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0);
      const frame = await slot.screenshot();
      for (const delay of [450, 450]) {
        await page.waitForTimeout(delay);
        expect((await slot.screenshot()).equals(frame)).toBe(true);
      }
      expect(await slot.evaluate(el => {
        (window as unknown as FixtureWindow).renderRun('completed', 'light');
        return [el.querySelectorAll('.e4Orbit, .e4Settle, clipPath').length, el.getAnimations({ subtree: true }).length];
      })).toEqual([0, 0]);
    } finally {
      await browser.close();
    }
  }, 30_000);
}
