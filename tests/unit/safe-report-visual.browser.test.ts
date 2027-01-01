// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as tcpServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { createElement as h } from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { DARK_CSS_VARIABLES, LIGHT_CSS_VARIABLES, type ThemeMode } from '@contracts/design-tokens';
import { SafeReportVisualFrame } from '@features/visual/wb30/SafeReportVisualFrame';

const reportHtml = `<h2>月度收款对账</h2><p>本期汇总 · 人民币元</p>
<section><p>应收合计<strong>¥348,000.00</strong></p><p>银行实收<strong>¥347,280.00</strong></p>
<p>待核对差额<strong>¥720.00</strong></p></section>
<table><caption>收款渠道明细</caption><thead><tr><th>收款渠道</th><th>应收金额</th><th>实收金额</th><th>差额</th></tr></thead>
<tbody><tr><td>对公转账</td><td>168,420.00</td><td>168,420.00</td><td>0.00</td></tr>
<tr><td>线上收款</td><td>95,680.00</td><td>94,960.00</td><td><strong>720.00</strong></td></tr>
<tr><td>门店收款</td><td>54,900.00</td><td>54,900.00</td><td>0.00</td></tr>
<tr><td>票据结算</td><td>29,000.00</td><td>29,000.00</td><td>0.00</td></tr></tbody></table>
<details><summary>差额核对说明</summary><p>线上收款有一笔 720.00 元的款项尚未到账，请核对下一期银行流水。</p></details>`;
const require = createRequire(import.meta.url);
const { buildSync } = createRequire(require.resolve('tsx/package.json'))('esbuild');
const retained = process.env.SAFE_REPORT_VISUAL_SCREENSHOT_DIR;
const evidence = retained || mkdtempSync(join(tmpdir(), 'safe-report-visual-'));
const css = readFileSync('src/ui/theme/tokens.css', 'utf8') + `
  body{margin:0;background:var(--wb30-panel);font:15px/1.6 system-ui,sans-serif}
  main{margin:48px auto;max-width:1100px}`;
const desktopCsp: string = JSON.parse(readFileSync('apps/desktop/src-tauri/tauri.conf.json', 'utf8')).app.security.csp;
const counts = { http: 0, ws: 0, tcp: 0 };
const tcp = tcpServer(socket => { counts.tcp++; socket.destroy(); });
const peer = createServer((_, res) => res.end('<!doctype html><title>Peer</title>'));
let browser: Browser;
let origin: string;
let httpsTarget: string;
let peerOrigin: string;
let bundle: string;
const server = createServer((req, res) => {
  if (req.url === '/probe') { counts.http++; res.end(); return; }
  if (req.url === '/bundle.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle); return; }
  if (req.url === '/tokens.css') { res.setHeader('Content-Type', 'text/css'); res.end(css); return; }
  if (req.url === '/sibling') { res.end('<!doctype html><title>Sibling</title>'); return; }
  if (!req.url?.startsWith('/?')) { res.writeHead(204).end(); return; }
  const theme = req.url.includes('dark') ? 'dark' : 'light';
  const hostMode = req.url.includes('desktop') ? 'desktop' : undefined;
  if (hostMode) res.setHeader('Content-Security-Policy', desktopCsp);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><html lang="zh-CN"><head><link rel="stylesheet" href="/tokens.css"></head>
    <body><main>${renderToString(h(SafeReportVisualFrame, { theme, reportHtml, hostMode }))}</main>
    <script src="/bundle.js"></script></body></html>`);
});
server.on('upgrade', (req, socket) => {
  counts.ws++;
  const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.end(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
});

async function listen(listener: Server) {
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  if (!address || typeof address === 'string') throw Error('Expected a bound loopback port');
  return address.port;
}

beforeAll(async () => {
  mkdirSync(evidence, { recursive: true });
  expect((realpathSync(evidence) + sep).startsWith(realpathSync('.') + sep)).toBe(false);
  expect(renderToStaticMarkup(h(SafeReportVisualFrame, { theme: 'light', reportHtml }))).not.toContain('iframe');
  bundle = buildSync({ bundle: true, write: false, jsx: 'automatic', stdin: {
    resolveDir: process.cwd(), loader: 'tsx', contents: `
      import {StrictMode} from 'react';
      import {hydrateRoot} from 'react-dom/client';
      import {flushSync} from 'react-dom';
      import {SafeReportVisualFrame} from './features/visual/wb30/SafeReportVisualFrame';
      const main = document.querySelector('main');
      let loads = 0;
      main.addEventListener('load', e => {
        if (e.target instanceof HTMLIFrameElement) main.dataset.loads = String(++loads);
      }, true);
      const hostMode = location.search.includes('desktop') ? 'desktop' : undefined;
      const view = props => <StrictMode><SafeReportVisualFrame hostMode={hostMode} reportHtml={${JSON.stringify(reportHtml)}} {...props}/></StrictMode>;
      const root = hydrateRoot(main, view({theme:location.search.includes('dark') ? 'dark' : 'light'}));
      addEventListener('report', e => flushSync(() => root.render(view(e.detail))));
      if (location.search.includes('toggle')) {
        const observer = new MutationObserver(() => {
          if (!document.querySelector('iframe')) return;
          observer.disconnect();
          main.dataset.before = String(loads);
          flushSync(() => root.render(view({theme:'dark'})));
        });
        observer.observe(main, {childList:true, subtree:true});
      }
    `,
  }}).outputFiles[0].text;
  origin = 'http://127.0.0.1:' + await listen(server);
  httpsTarget = 'https://127.0.0.1:' + await listen(tcp);
  peerOrigin = 'http://127.0.0.1:' + await listen(peer);
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    for (const listener of [server, tcp, peer]) {
      if (listener.listening) await new Promise<void>(resolve => listener.close(() => resolve()));
    }
    if (!retained) rmSync(evidence, { recursive: true });
  }
});

const update = (page: Page, theme: ThemeMode, html?: string) => page.evaluate(detail => {
  window.dispatchEvent(new CustomEvent('report', { detail }));
}, { theme, ...(html === undefined ? {} : { reportHtml: html }) });

async function open(query: string) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (['warning', 'error'].includes(m.type())) errors.push(m.text()); });
  await page.goto(origin + '/?' + query);
  await page.locator('main[data-loads="1"]').waitFor({ timeout: 8000 });
  expect(errors).toEqual([]);
  const frame = page.frames().find(f => f.parentFrame() === page.mainFrame())!;
  expect(frame.url()).toBe('about:srcdoc');
  return { page, frame };
}

it('hydrates once, keeps the disclosure open across themes and fails closed on replacement', async () => {
  const { page, frame } = await open('light');
  const iframe = page.locator('iframe');
  const original = await iframe.elementHandle();
  const srcDoc = await iframe.getAttribute('srcdoc');
  expect(await iframe.getAttribute('sandbox')).toBe('allow-scripts');
  expect(await iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
  for (const attr of ['src', 'loading']) expect(await iframe.getAttribute(attr)).toBeNull();
  expect(await frame.evaluate(() => document.documentElement.dataset.hostOrigin)).toBe(origin);
  await frame.locator('summary').click();
  const root = await frame.locator('html').elementHandle();
  for (const theme of ['light', 'dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: theme === 'dark' ? 'light' : 'dark' });
    await update(page, theme);
    const vars = theme === 'dark' ? DARK_CSS_VARIABLES : LIGHT_CSS_VARIABLES;
    await frame.locator('html[data-theme=' + theme + ']').waitFor();
    for (const element of [frame.locator('html'), page.locator('section')]) {
      expect(await element.evaluate(el => getComputedStyle(el).getPropertyValue('--wb30-text').trim())).toBe(vars['--wb30-text']);
    }
    expect(await frame.evaluate(node => node === document.documentElement, root)).toBe(true);
    expect(await page.evaluate(el => el === document.querySelector('iframe'), original)).toBe(true);
    expect(await iframe.getAttribute('srcdoc')).toBe(srcDoc);
    expect(await frame.locator('details').evaluate(el => el.hasAttribute('open'))).toBe(true);
    expect(await page.locator('main').getAttribute('data-loads')).toBe('1');
    expect(await page.getByRole('button').isDisabled()).toBe(true);
    expect((await page.getByRole('button').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.emulateMedia({ colorScheme: theme });
    await page.screenshot({ path: join(evidence, theme + '.png'), animations: 'disabled' });
  }
  await page.evaluate(() => {
    const target = document.querySelector('iframe')!.contentWindow!;
    target.postMessage({ theme: 'dark' }, '*');
    target.postMessage('orca-visual:theme:v1:dark:extra', '*');
  });
  await frame.evaluate(() => {
    window.postMessage('orca-visual:theme:v1:dark', '*');
    parent.postMessage({ type: 'share', height: 999999 }, '*');
  });
  await page.waitForFunction(() => document.readyState === 'complete');
  expect(await frame.locator('html').getAttribute('data-theme')).toBe('light');
  expect((await iframe.boundingBox())!.height).toBe(720);
  expect(await page.getByRole('button').isDisabled()).toBe(true);

  for (const theme of ['dark', 'light'] as const) {
    await update(page, theme, '<meta http-equiv="refresh"><p>PRIVATE_MARKER</p>');
    const alert = page.getByRole('alert');
    const vars = theme === 'dark' ? DARK_CSS_VARIABLES : LIGHT_CSS_VARIABLES;
    expect(await alert.evaluate(el => getComputedStyle(el).getPropertyValue('--badBg').trim())).toBe(vars['--badBg']);
    expect(await page.locator('iframe,button').count()).toBe(0);
    expect(await page.locator('main').innerHTML()).not.toContain('PRIVATE_MARKER');
  }
  await page.screenshot({ path: join(evidence, 'escape-blocked.png') });
  await page.close();
}, 60_000);

it('delivers a pre-load change with one navigation', async () => {
  const { page, frame } = await open('light-toggle');
  expect(await page.locator('main').getAttribute('data-before')).toBe('0');
  await frame.locator('html[data-theme=dark]').waitFor();
  expect(await page.locator('main').getAttribute('data-loads')).toBe('1');
  await page.close();
}, 60_000);

it('independently rejects a same-origin sibling and a parent with the wrong origin', async () => {
  const { page, frame } = await open('light');
  const doc = await page.locator('iframe').getAttribute('srcdoc');
  await page.evaluate(() => new Promise<void>(resolve => {
    const sibling = document.createElement('iframe');
    sibling.onload = () => resolve();
    sibling.src = '/sibling';
    document.body.append(sibling);
  }));
  await page.frames().find(f => f.url().endsWith('/sibling'))!.evaluate(() => {
    parent.frames[0]!.postMessage('orca-visual:theme:v1:dark', '*');
  });
  const readTheme = (target: typeof frame) => target.evaluate(() =>
    new Promise(resolve => requestAnimationFrame(() => resolve(document.documentElement.dataset.theme))));
  expect(await readTheme(frame)).toBe('light');
  await page.goto(peerOrigin);
  await page.evaluate(src => new Promise<void>(resolve => {
    const child = document.createElement('iframe');
    child.sandbox.add('allow-scripts');
    child.srcdoc = src;
    child.onload = () => { child.contentWindow!.postMessage('orca-visual:theme:v1:dark', '*'); resolve(); };
    document.body.append(child);
  }), doc!);
  expect(await readTheme(page.frames()[1]!)).toBe('light');
  await page.close();
}, 60_000);

it('renders desktop without any subframes or active content under the actual Tauri CSP header', async () => {
  expect(readFileSync('apps/desktop/src-tauri/src/security.rs', 'utf8')).toContain(`DECLARED_CSP: &str = "${desktopCsp}"`);
  expect(desktopCsp).toContain("frame-src 'none'; child-src 'none'");
  const page = await browser.newPage();
  const errors: string[] = [];
  const loads: string[] = [];
  const before = { ...counts };
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (['warning', 'error'].includes(m.type())) errors.push(m.text()); });
  page.on('frameattached', () => errors.push('Unexpected frame'));
  page.on('request', req => loads.push(req.url()));
  const response = await page.goto(origin + '/?desktop');
  expect(response?.headers()['content-security-policy']).toBe(desktopCsp);
  expect(await response!.text()).not.toMatch(/<iframe|<style| style=|<script>/);
  await page.getByRole('button').waitFor();
  expect(await page.getByRole('button').isDisabled()).toBe(true);
  expect(await page.locator('article table').count()).toBe(1);
  expect(await page.locator('article [style], article [class], main script, main style, iframe').count()).toBe(0);
  await page.locator('summary').click();
  const wrapper = page.locator('main > section');
  for (const theme of ['dark', 'light'] as const) {
    await update(page, theme);
    expect(await wrapper.getAttribute('data-theme')).toBe(theme);
    const tokens = theme === 'dark' ? DARK_CSS_VARIABLES : LIGHT_CSS_VARIABLES;
    expect(await wrapper.evaluate(el => getComputedStyle(el).getPropertyValue('--wb30-text').trim())).toBe(tokens['--wb30-text']);
    expect(await page.locator('details[open]').count()).toBe(1);
  }
  for (const report of [`<a href="${httpsTarget}">link</a>`, `<script src="${origin}/probe"></script>`,
    `<img src="${origin}/probe">`, `<iframe src="${origin}/probe"></iframe>`, '财'.repeat(174763)]) {
    await update(page, 'dark', report);
    expect(await page.getByRole('alert').isVisible()).toBe(true);
    expect(await page.locator('main :is(a,img,iframe,script,style,article,button)').count()).toBe(0);
  }
  await update(page, 'light');
  expect(await page.locator('article table').count()).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('report', { detail: { theme: 'light', hostMode: 'forged' } })));
  expect(await page.getByRole('alert').isVisible()).toBe(true);
  expect(await page.locator('iframe,article,button').count()).toBe(0);
  await page.close();
  expect(errors).toEqual([]);
  expect(counts).toEqual(before);
  expect(loads.sort()).toEqual(['/?desktop', '/bundle.js', '/tokens.css'].map(path => origin + path).sort());
}, 60_000);

it('enforces opaque origin and CSP with reachable loopback controls', async () => {
  const { page, frame } = await open('dark');
  expect(await frame.evaluate(() => self.origin)).toBe('null');
  expect(await frame.locator('html').getAttribute('data-theme')).toBe('dark');
  expect(await frame.evaluate(() => [
    () => parent.document, () => top!.location.href, () => localStorage, () => document.cookie,
  ].map(read => {
    try { read(); return 'allowed'; } catch (err) { return (err as DOMException).name; }
  }))).toEqual(Array(4).fill('SecurityError'));

  const hostUrl = page.url();
  const denied = await frame.evaluate(async url => {
    function navigate() {
      try { top!.location.href = url + '#denied'; return 'allowed'; }
      catch (err) { return (err as DOMException).name; }
    }
    const activated = navigator.userActivation.isActive;
    const first = navigate();
    while (navigator.userActivation.isActive) await new Promise(resolve => setTimeout(resolve, 100));
    return [activated, first, navigate()];
  }, hostUrl);
  expect(denied).toEqual([true, 'SecurityError', 'SecurityError']);
  expect(page.url()).toBe(hostUrl);

  const http = origin + '/probe';
  const ws = http.replace(/^http/, 'ws');
  await page.evaluate(async ({ http, ws }) => {
    if (!(await fetch(http)).ok) throw Error('HTTP control failed');
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(ws);
      socket.onopen = () => resolve();
      socket.onerror = reject;
    });
  }, { http, ws });
  const controls = { ...counts };
  expect(controls).toEqual({ http: 1, ws: 1, tcp: 0 });
  const violations = await frame.evaluate(async ({ httpsTarget, http, ws }) => {
    const events = [];
    const attempts = [
      () => { void fetch(httpsTarget).catch(() => {}); },
      () => { const xhr = new XMLHttpRequest(); xhr.open('GET', http); xhr.send(); },
      () => navigator.sendBeacon(http),
      () => new WebSocket(ws),
      () => { const script = document.createElement('script'); script.text = 'document.title="unexpected"'; document.body.append(script); },
    ];
    for (const attempt of attempts) {
      const violation = new Promise<string>(resolve => document.addEventListener('securitypolicyviolation',
        e => resolve(e.disposition + '/' + e.effectiveDirective), { once: true }));
      attempt();
      events.push(await violation);
    }
    return events;
  }, { httpsTarget, http, ws });
  expect(violations).toEqual([...Array(4).fill('enforce/connect-src'), 'enforce/script-src-elem']);
  expect(await frame.title()).toBe('');
  await page.close();
  const hits = { http: counts.http - controls.http, ws: counts.ws - controls.ws, tcp: counts.tcp };
  expect(hits).toEqual({ http: 0, ws: 0, tcp: 0 });
  console.info('Chromium', browser.version(), { controls, violations, hits });
}, 60_000);
