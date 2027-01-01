// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { act, createElement as h, StrictMode, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scanReport } from '@features/visual/wb30/report-fragment';
import { reportDocument } from '@features/visual/wb30/report-document';
import { SafeReportVisualFrame } from '@features/visual/wb30/SafeReportVisualFrame';

const reportHtml = '<details><summary>对账</summary><p>R&amp;D</p></details>';
const shareContext = { redactionConfirmed: true, redactionSummary: '已移除明细', ttlHours: 24 } as const;
type Props = ComponentProps<typeof SafeReportVisualFrame>;
const props = { reportHtml, theme: 'light', shareEnabled: true, shareContext } as const;

it('keeps the visual slice dependency-free outside its three approved imports', () => {
  const dir = 'features/visual/wb30/';
  const files = readdirSync(dir);
  expect(files).toHaveLength(4);
  for (const name of files) {
    const code = readFileSync(dir + name, 'utf8');
    if (name.endsWith('.tsx')) expect(code.startsWith("'use client'")).toBe(true);
    expect(code).not.toMatch(/#[\da-f]{3,8}\b|navigator\.platform|__TAURI__|\bisMac\b|useLayoutEffect|dangerouslySetInnerHTML/i);
    const allowed = ['react', 'zod', '@contracts/design-tokens', ...files.map(f => './' + f.replace(/\.tsx?$/, ''))];
    for (const ref of ts.preProcessFile(code, true, true).importedFiles) expect(allowed).toContain(ref.fileName);
    if (name.endsWith('.tsx')) expect(code).not.toMatch(/addEventListener\s*\(\s*['"]message/);
  }
});

it('counts input bytes and open elements exactly, including non-BMP text', () => {
  const full = '财😀'.repeat(74898) + 'AB';
  expect(new TextEncoder().encode(full)).toHaveLength(524288);
  expect(scanReport(full)).toEqual([full]);
  expect(scanReport(full + 'x')).toBeNull();
  const nested = (n: number) => '<section>'.repeat(n) + 'x' + '</section>'.repeat(n);
  expect(reportDocument(scanReport(nested(32))!, window.origin, 'dark')).toContain(nested(32));
  expect(scanReport(nested(33))).toBeNull();
  for (let n = 0; n <= 159; n++) {
    if (n >= 32 && n < 127) continue;
    const html = 'x' + String.fromCharCode(n);
    expect(scanReport(html)).toEqual([9, 10, 13].includes(n) ? [html] : null);
  }
});

it('decodes canonical entities only once, preserving inert text', () => {
  const html = '<p>R&amp;D AT&T &lt;img src=x onerror=alert(1)&gt; &quot;&apos;&#39; &amp;lt;</p>';
  const result = scanReport(html);
  expect(result).toBeTruthy();
  const parsed = new DOMParser().parseFromString(reportDocument(result!, window.origin, 'light'), 'text/html');
  expect(parsed.body.textContent).toBe(`R&D AT&T <img src=x onerror=alert(1)> "'' &lt;`);
  expect(parsed.querySelector('img')).toBeNull();
});

it('rejects noncanonical markup, controls, forbidden capabilities and parser repair cases', () => {
  for (const html of [
    '', ' \t\n', '\ud800', 'A&#60;', '&#x3c;', '&nbsp;', '&copy;', '&#39', '&_bad;', '<!--x-->', '<br/>',
    '<p/onclick=alert(1)>x</p>', '<p\nonclick=alert(1)>x</p>', '<P>x</P>', '<text>x</text>', 'x<',
    '<!doctype html>', '</head><body>', '<base href="">', '<meta http-equiv="refresh">',
    '<meta http-equiv="content-security-policy">', '<a href="javascript:">x</a>', '<svg/>', '<iframe></iframe>',
    '<form action=""></form>', '<style>@import url()</style>', '<p style="background:url()">x</p>',
    '<p><h2>x</h2></p>', '<p><strong>x</p></strong>', '<p>x', '<section></section>x', '<td>x</td>',
    '<details>no summary</details>', '<details><summary>x</summary></details>',
    '<details><summary>a</summary><summary>b</summary></details>',
    ...['<tr><td>x</td></tr>', '<tbody>x</tbody>', '<tbody><tr>x</tr></tbody>',
      '<tbody><tr><td>x</td></tr></tbody><caption>late</caption>'].map(s => '<table>' + s + '</table>'),
    ...['parent.document', 'top.location', 'localStorage', 'document.cookie', 'fetch', 'XMLHttpRequest',
      'navigator.sendBeacon', 'WebSocket'].map(s => '<script>' + s + '</script>'),
  ]) expect(scanReport(html), html).toBeNull();
});

it('pins the only script by exact bytes and isolates its data from the CSP and bridge', () => {
  const body = scanReport(reportHtml)!;
  const doc = reportDocument(body, window.origin, 'light');
  expect(doc).toMatch(/<head><meta http-equiv="Content-Security-Policy"/);
  const parsed = new DOMParser().parseFromString(doc, 'text/html');
  expect(parsed.querySelectorAll('meta')).toHaveLength(1);
  expect(parsed.scripts).toHaveLength(1);
  const script = parsed.scripts[0]!.text;
  const hash = createHash('sha256').update(script, 'utf8').digest('base64');
  expect(parsed.querySelector('meta')!.content).toBe(`default-src 'none'; script-src 'sha256-${hash}'; `
    + "style-src 'unsafe-inline'; img-src 'none'; font-src 'none'; connect-src 'none'; frame-src 'none'; "
    + "object-src 'none'; media-src 'none'; form-action 'none'; base-uri 'none'; worker-src 'none'; manifest-src 'none'");
  expect(script).not.toContain('location');
  const pin = '"><meta>&';
  const other = new DOMParser().parseFromString(reportDocument(body, pin, 'dark'), 'text/html');
  expect(other.documentElement.dataset.hostOrigin).toBe(pin);
  expect(other.querySelectorAll('meta')).toHaveLength(1);
  expect(other.scripts[0]!.text).toBe(script);
  expect(renderToStaticMarkup(h(SafeReportVisualFrame, props))).not.toMatch(/iframe|srcDoc|password|button/i);
});

describe('controlled redacted share', () => {
  let root: Root;
  let host: HTMLDivElement;
  const field = () => host.querySelector('input')!;
  const button = () => host.querySelector('button')!;
  const render = (next: Props) => act(() => root.render(h(StrictMode, null, h(SafeReportVisualFrame, next))));
  const submit = async (value: string) => {
    field().value = value;
    expect(host.outerHTML).not.toContain(value);
    await act(async () => { button().click(); button().click(); });
    expect(field().value).toBe('');
    expect(host.outerHTML).not.toContain(value);
  };
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  });

  it('renders desktop tables and disclosures from inert nodes in SSR and in the client', async () => {
    const data = '<table>\n<tbody><tr><td>&lt;img&gt;</td></tr></tbody></table>' + reportHtml;
    const desktop = { ...props, reportHtml: data, hostMode: 'desktop' } as const;
    const ssr = renderToStaticMarkup(h(SafeReportVisualFrame, desktop));
    expect(ssr).toContain('<td>&lt;img&gt;</td>');
    expect(ssr).not.toMatch(/<(iframe|img|style|script)| style=/);
    await render(desktop);
    expect(host.querySelector('td')?.textContent).toBe('<img>');
    expect(button().disabled).toBe(true);
    host.querySelector('summary')!.click();
    await render({ ...desktop, theme: 'dark' });
    expect(host.querySelector('details')?.open).toBe(true);
    expect(host.querySelector('section')?.dataset.theme).toBe('dark');
    expect(host.querySelector('iframe,img,style,script')).toBeNull();
    for (const next of [
      ...['<a href="https://github.com/zanehu-ai/opcorbit-harness">link</a>', '<img>', '<script></script>', '<iframe></iframe>', '财'.repeat(174763)]
        .map(reportHtml => ({ ...desktop, reportHtml })),
      { ...desktop, hostMode: 'forged' },
    ]) {
      expect(renderToStaticMarkup(h(SafeReportVisualFrame, next as Props))).toContain('role="alert"');
      await render(next as Props);
      expect(host.querySelector('[role="alert"]')).toBeTruthy();
      expect(host.querySelector('iframe,script,style,img,a,button,article')).toBeNull();
    }
  });

  it('requires a callable handler, explicit consent, valid TTL and a nonblank summary', async () => {
    let calls = 0;
    const active = { ...props, onCreateRedactedShare: async () => { calls++; } };
    for (const next of [props, { ...active, shareEnabled: false }, { ...active, shareEnabled: undefined },
      { ...active, shareContext: undefined },
      ...[{ redactionConfirmed: false }, { redactionSummary: '  ' }, { extra: true },
        ...[0, -1, 0.5, NaN, Infinity, -Infinity, 169, 12, '24'].map(ttlHours => ({ ttlHours }))]
        .map(change => ({ ...active, shareContext: { ...shareContext, ...change } })),
    ]) {
      await render(next as Props);
      expect(button().disabled).toBe(true);
      expect(host.querySelector('input')).toBeNull();
      button().click();
    }
    expect(calls).toBe(0);
  });

  it('counts Unicode code points without coercion and never forwards HTML', async () => {
    const hours: number[] = [];
    for (const ttlHours of [1, 24, 72, 168] as const) {
      const context = { ...shareContext, ttlHours };
      const valid = ttlHours === 1 ? 'é'.repeat(12) : 'abcde fghijk';
      await render({ ...props, hostMode: ttlHours === 1 ? 'desktop' : 'web', shareContext: context, onCreateRedactedShare: async data => {
        if (data.password === valid && Object.keys(data).length === 4 && data.redactionConfirmed &&
            data.redactionSummary === context.redactionSummary) hours.push(data.ttlHours);
      } });
      for (const value of [' '.repeat(12), 'a'.repeat(11), '😀'.repeat(6), ' ' + valid, valid + ' ']) {
        await submit(value);
        expect(host.querySelector('[aria-live]')?.textContent).toContain('未能提交');
      }
      await submit(valid);
      expect(host.textContent).toContain('已处理');
    }
    expect(hours).toEqual([1, 24, 72, 168]);
  });

  it('invalidates stale epochs, unlocks after reset and hides rejection details', async () => {
    const value = 'é'.repeat(12);
    const pending = () => Promise.withResolvers<void>();
    for (const change of ['report', 'enabled', 'handler', 'context']) {
      const requests: ReturnType<typeof pending>[] = [];
      const create = () => {
        const call = pending();
        requests.push(call);
        return call.promise;
      };
      const active = { ...props, onCreateRedactedShare: create };
      await render(active);
      await submit(value);
      expect(requests).toHaveLength(1);
      const frame = host.querySelector('iframe');
      await render({ ...active, theme: 'dark' });
      expect(button().disabled).toBe(true);
      if (change === 'enabled') await render({ ...active, shareEnabled: false });
      await render({ ...active, ...({
        report: { reportHtml: '<p>新报表</p>' }, enabled: {}, handler: { onCreateRedactedShare: () => create() },
        context: { shareContext: { ...shareContext, ttlHours: 72 as const } },
      })[change] });
      expect(host.querySelector('iframe') === frame).toBe(change !== 'report');
      await submit(value);
      expect(requests).toHaveLength(2);
      await act(async () => { requests[0]!.resolve(); });
      expect(button().disabled).toBe(true);
      await act(async () => { requests[1]!.reject(new Error(value)); });
      expect(host.textContent).toContain('未能提交');
      expect(host.outerHTML).not.toContain(value);
      await submit(value);
      expect(requests).toHaveLength(3);
      await render(active);
      field().value = value;
      const oldInput = field();
      await act(() => root.render(null));
      expect(oldInput.value).toBe('');
      await act(async () => { requests[2]!.reject(new Error(value)); });
      expect(host.textContent).toBe('');
    }
  });
});
