import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { Plane1ThinHostApp } from '../src/host-app';
import { HttpCockpitAdapter, type Plane1HostAccess } from '../src/http-cockpit-adapter';
import { Plane1RuntimeServer } from '../src/server';

it('serves the actual single-JS host and external orbit styles without opening anonymous health', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'orbit-host-'));
  const server = new Plane1RuntimeServer({ dataDir, port: 0, serveHostApp: true, quotaCollectors: [] });
  try {
    const { url } = await server.start();
    expect(new URL(url).hostname).toBe('127.0.0.1');
    const js = await fetch(url + '/assets/host-app.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toMatch(/^application\/javascript\b/);
    expect(await js.text()).toContain('e4-cometHead');
    const css = await fetch(url + '/assets/plane1-cockpit.css');
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toMatch(/^text\/css\b/);
    const sheet = await css.text();
    for (const selector of ['.e4-root', '.e4-cometHead', 'prefers-reduced-motion']) {
      expect(sheet).toContain(selector);
    }
    expect((await fetch(url + '/api/plane1/health')).status).toBe(401);
  } finally {
    try { await server.stop(); } finally { await rm(dataDir, { recursive: true, force: true }); }
  }
});

const outcomes: Plane1HostAccess[] = [
  { kind: 'readonly', status: null },
  { kind: 'error', message: '连接失败', ip01: true },
  { kind: 'ordinary' },
];

it.each(outcomes)('controlled access: waiting → $kind clears the host loader', async outcome => {
  const { JSDOM } = createRequire(new URL('../../plane1-cockpit-ui/package.json', import.meta.url))('jsdom');
  const dom = new JSDOM('<div id="host"></div>', { url: 'http://localhost/' });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.getElementById('host')!;
  const root = createRoot(host);
  try {
    let finish!: (value: Plane1HostAccess) => void;
    const access = new Promise<Plane1HostAccess>(resolve => { finish = resolve; });
    const adapter = new HttpCockpitAdapter({ baseUrl: '', sessionToken: '' });
    vi.spyOn(adapter, 'checkAccess').mockReturnValue(access);
    vi.spyOn(adapter, 'hydrateAll').mockResolvedValue(adapter.getState());
    await act(async () => root.render(createElement(Plane1ThinHostApp, {
      config: {
        apiBaseUrl: '', ip01Preview: outcome.kind !== 'ordinary', executionMode: 'byos_internal_self_use',
        initialBotId: null, initialWorktreeId: null, initialBrowserSessionId: 'browser', initialBrowserTargetUrl: null,
      },
      sessionToken: '', adapter,
    })));
    expect(host.querySelectorAll('[role="status"] svg.e4-root[width="48"][aria-hidden="true"]')).toHaveLength(1);
    expect(host.querySelector('.p1-root')).toBeNull();
    if (outcome.kind !== 'ordinary') expect(host.querySelector('[data-testid="ip01-gate-notice"]')).toBeTruthy();
    await act(async () => finish(outcome));
    expect(host.querySelector('clipPath')).toBeNull();
    if (outcome.kind === 'ordinary') expect(host.querySelector('.p1-root')).toBeTruthy();
    else expect(host.textContent).toContain(outcome.kind === 'error' ? outcome.message : '只读待核');
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    dom.window.close();
  }
});
