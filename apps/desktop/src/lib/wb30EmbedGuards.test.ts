import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { build } from 'vite';
import { PLANE1_SESSION_TOKEN_HEADER } from '@opcorbit/plane1-cockpit-runtime/client-types';
import { App } from '../App';
import type { DesktopApiFetchRequest } from './tauriBridge';
import { INTERNAL_SELF_USE_NOTICE } from '../data/syntheticFixtures';

const desktop = fileURLToPath(new URL('../../', import.meta.url));
const dist = path.join(desktop, 'dist');
const runtimeModule = path.resolve(desktop, '../../packages/plane1-cockpit-runtime/src/server.ts');

async function loadRuntimeServer() {
  // The Node runtime (including its CommonJS dependencies) uses root paths.
  // Keep those aliases entirely outside the renderer's module graph.
  const tsconfig = path.resolve(desktop, '../../tsconfig.json');
  vi.stubEnv('TSX_TSCONFIG_PATH', tsconfig);
  try {
    const { tsImport } = await import('tsx/esm/api');
    return await tsImport(runtimeModule, { parentURL: import.meta.url, tsconfig });
  } finally {
    vi.unstubAllEnvs();
  }
}

describe('E-EMB-01 · desktop production entry', () => {
  beforeAll(() => {
    // A clean checkout has no dist. Always inspect a fresh production build.
    execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], { cwd: desktop, stdio: 'pipe' });
  }, 60_000);

  it('ships the workbench without Web stories, preview owners or Next routing', () => {
    const assets = path.join(dist, 'assets');
    const files = fs.readdirSync(assets).filter((name) => name.endsWith('.js'));
    expect(files.length).toBeGreaterThan(0);
    const js = files.map((name) => fs.readFileSync(path.join(assets, name), 'utf8')).join('\n');
    expect(js).toContain('wb30-workbench');
    for (const marker of ['loadSyntheticFixtures', 'wb30-preview-owner', '@fixtures/', 'next/', 'StoryTools']) {
      expect(js.includes(marker), marker).toBe(false);
    }
  });

  it('keeps the cold-start notice and sign-in controls outside the locked stage', () => {
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toMatch(/top-governance-bar[\s\S]*desktop-cockpit-topbar[\s\S]*desktop-stage-scroll/);
    expect(html).toContain(INTERNAL_SELF_USE_NOTICE);
    expect(html).toContain('masthead-auth-trigger');
    expect(html).not.toMatch(/wb30-workbench|speech-dictation|desktop-updater-pill|desktop-hygiene-pill/);
  });

  it.each([
    { enableWb30: false, scenario: 'does not query an unsupported workspace' },
    { enableWb30: true, scenario: 'preserves governance, locks offline and clears a revoked session' },
  ])('real loopback HTTP · $scenario', async ({ enableWb30 }) => {
    // Browser preview transport only. The isolated server issues and checks its own
    // ephemeral credential. The renderer never sees it, and no model CLI is launched.
    const { Plane1RuntimeServer } = await loadRuntimeServer();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-wb30-'));
    const server = new Plane1RuntimeServer({ dataDir, port: 0, quotaCollectors: [], enableWb30, serveHostApp: false });
    const browser = await chromium.launch();
    try {
      const { url } = await server.start();
      const page = await browser.newPage({ viewport: { width: 980, height: 640 }, colorScheme: 'light' });
      page.setDefaultTimeout(6000);
      const writes: string[] = [];
      const workspaceRequests: string[] = [];
      let authorized = true;
      await page.route('**/*', async (route) => {
        const req = route.request();
        const { pathname, origin } = new URL(req.url());
        if (origin !== url) return route.abort();
        if (pathname.startsWith('/api/plane1/')) {
          if (pathname.startsWith('/api/plane1/ip01/')) workspaceRequests.push(pathname);
          if (req.method() !== 'GET') writes.push(pathname);
          const headers = req.headers();
          if (authorized) headers[PLANE1_SESSION_TOKEN_HEADER] = server.sessionToken;
          return route.fulfill({ response: await route.fetch({ headers, maxRedirects: 0 }) });
        }
        if (pathname === '/') return route.fulfill({ path: path.join(dist, 'index.html') });
        if (/^\/assets\/[\w.-]+$/.test(pathname)) return route.fulfill({ path: path.join(dist, pathname) });
        return route.abort();
      });
      await page.addInitScript((apiBaseUrl) => Object.assign(window, {
        __OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__: { apiBaseUrl },
      }), url);
      await page.goto(url);
      const id = (name: string) => page.getByTestId(name);
      const shell = page.locator('.wb30-workbench[data-chrome="desktop"][data-overlay-titlebar="true"]');
      if (!enableWb30) {
        await page.getByRole('button', { name: /当前运行时未启用统一工作台/ }).waitFor();
        expect(await shell.count()).toBe(0);
        expect(await id('byos-persistent-top-bar').isVisible()).toBe(true);
        expect(await id('desktop-governance-topbar').isVisible()).toBe(true);
        expect(workspaceRequests).toEqual([]);
        return;
      }
      await shell.waitFor();
      expect(await page.locator('.top-governance-bar,.desktop-cockpit-topbar').count()).toBe(0);
      const capsule = id('byos-status-capsule');
      const bounds = await capsule.boundingBox();
      expect(bounds!.x).toBeLessThan(64);
      expect(bounds!.y).toBeGreaterThan(550);
      await capsule.click();
      const menu = id('byos-status-popover');
      await id('speech-dictation').waitFor({ state: 'hidden' });
      expect(await menu.getByTestId('byos-verbatim-notice').textContent()).toBe(INTERNAL_SELF_USE_NOTICE);
      expect(Array.from(INTERNAL_SELF_USE_NOTICE)).toHaveLength(54);
      expect(await menu.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
      for (const control of ['desktop-c01-revoke-btn', 'desktop-open-f04-btn', 'desktop-open-f05-btn',
        'desktop-signout-btn', 'masthead-auth-trigger', 'desktop-hygiene-pill', 'desktop-updater-pill']) {
        await menu.getByTestId(control).click({ trial: true });
      }
      const select = menu.getByLabel('运行路径选择');
      expect(await select.locator('option').evaluateAll((options) => options.map((o) => o.getAttribute('value'))))
        .toEqual(['byos_internal_self_use', 'byok', 'n1x_vllm']);
      await select.selectOption('byok');
      await id('execution-mode-reauth-dialog').waitFor();
      await menu.getByText('取消并保留原路径').click();
      await id('desktop-updater-pill').click();
      await id('desktop-updater-unconfigured-notice').waitFor();
      await id('desktop-updater-modal').click({ position: { x: 5, y: 5 } });
      await id('desktop-hygiene-pill').click();
      await id('desktop-hygiene-cleanup-btn').waitFor();
      await id('desktop-hygiene-close-btn').click();
      await capsule.click();
      await id('masthead-auth-trigger').click();
      const relogin = id('desktop-relogin-modal');
      await relogin.waitFor();
      await relogin.getByRole('button', { name: '取消', exact: true }).click();
      for (const kind of ['f04', 'f05']) {
        await capsule.click();
        await id('desktop-open-' + kind + '-btn').click();
        await id('desktop-drawer-' + kind).waitFor();
        await id('desktop-close-governance-drawer-btn').click();
      }
      await capsule.click();
      await id('desktop-theme-cycle-btn').click();
      expect(await shell.getAttribute('data-theme')).toBe('dark');
      await page.keyboard.press('Escape');
      const area = shell.getByRole('textbox', { name: '消息', exact: true });
      await area.fill('核对');
      const speech = id('speech-dictation');
      await speech.waitFor();
      expect((await speech.boundingBox())!.y + (await speech.boundingBox())!.height).toBeLessThan((await area.boundingBox())!.y);
      await page.keyboard.press('Meta+k');
      await id('wb30-quick-switcher').waitFor();
      await speech.waitFor({ state: 'hidden' });
      await page.keyboard.press('Escape');
      await speech.waitFor();
      const entry = path.join(desktop, 'src/components/SpeechDictationBridge.tsx');
      const bundle = await build({ configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
        define: { 'process.env.NODE_ENV': '"production"' }, build: { write: false,
          lib: { entry, formats: ['iife'], name: 'speech' }, rollupOptions: { output: { inlineDynamicImports: true } } } });
      const result = Array.isArray(bundle) ? bundle[0] : bundle;
      if (!result || !('output' in result)) throw Error('Missing speech module');
      await page.addScriptTag({ content: result.output[0].code });
      const before = writes.length;
      expect(await page.evaluate("speech.injectTranscriptIntoComposer(document, '交付清单')")).toBe(true);
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await page.locator('[data-runtime-health="disconnected"]').waitFor();
      expect(await area.isEditable()).toBe(false);
      expect(await page.evaluate("speech.injectTranscriptIntoComposer(document, '不能写入')")).toBe(false);
      await id('runtime-health-banner').getByRole('button').click();
      await id('runtime-health-banner').waitFor({ state: 'detached' });
      expect(await area.isEditable()).toBe(true);
      expect(await area.inputValue()).toBe('核对 交付清单');
      expect(writes.slice(before)).toEqual([]);
      expect(workspaceRequests).toContain('/api/plane1/ip01/workspace');
      expect(workspaceRequests).toContain('/api/plane1/ip01/wb30/home');
      authorized = false;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await id('desktop-plane1-offline-state').waitFor();
      expect(await shell.count()).toBe(0);
      expect(await speech.count()).toBe(0);
      expect(await id('byos-persistent-top-bar').isVisible()).toBe(true);
      authorized = true;
      await id('desktop-retry-bootstrap-btn').click();
      await capsule.click();
      await id('desktop-signout-btn').click();
      await id('desktop-plane1-offline-state').waitFor();
      expect(await shell.count()).toBe(0);
      expect(await speech.count()).toBe(0);
    } finally {
      await browser.close();
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }, 45_000);

  type Scenario = {
    mode?: 'ip01' | 'native';
    capability?: boolean | 'missing';
    deploymentId?: string;
    generation?: number;
    actor?: string;
    reviewer?: boolean;
    thread?: 'available' | 'removed' | 'other-bot';
    preference?: string;
    project?: string;
    pending?: boolean;
    failure?: [string, number, string?];
  };

  // Real renderer and loopback runtime. Control only the IP01 transport, fault
  // responses and Tauri events so the production role and draft gates actually run.
  async function exercise(scenario: Scenario, run: (
    page: import('@playwright/test').Page, requests: string[], revokeActor: () => void,
  ) => Promise<void>) {
    const { Plane1RuntimeServer } = await loadRuntimeServer();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb30-reconnect-'));
    const server = new Plane1RuntimeServer({ dataDir, port: 0, quotaCollectors: [], enableWb30: true, serveHostApp: false });
    const browser = await chromium.launch();
    try {
      const { url } = await server.start();
      const page = await browser.newPage({ viewport: { width: 980, height: 640 } });
      if (scenario.thread) {
        const created = await fetch(url + '/api/plane1/ip01/wb30/conversations', {
          method: 'POST', headers: { [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken, 'content-type': 'application/json' },
          body: JSON.stringify({ operationId: 'reconnect_thread_01', space: { kind: 'project', projectId: 'proj_default' },
            expectedRevision: null, expectedPolicyEpoch: 1, botId: 'bot_cos', draftId: 'thread_draft_01',
            firstMessage: { text: '讨论进展', attachmentIds: [], quoteRefs: [] }, modelRevision: 'modelrev-1' }),
        });
        expect(created.status).toBe(201);
        expect((await created.json()).data.actualExecutionChannel).toBe('offline-stub');
      }
      const requests: string[] = [];
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));
      page.setDefaultTimeout(5000);
      await page.route('**/*', async route => {
        const req = route.request();
        const { pathname, origin } = new URL(req.url());
        if (origin !== url) return route.abort();
        if (pathname === '/') return route.fulfill({ path: path.join(dist, 'index.html') });
        if (/^\/assets\/[\w.-]+$/.test(pathname)) return route.fulfill({ path: path.join(dist, pathname) });
        if (!pathname.startsWith('/api/plane1/')) return route.abort();
        const name = pathname.slice('/api/plane1/'.length);
        requests.push(req.method() + ' ' + name);
        const ip01 = { deploymentId: scenario.deploymentId ?? 'test-desktop', bootGeneration: scenario.generation ?? 1,
          state: scenario.pending ? 'readonly_pending_verification' : 'ready',
          reason: scenario.pending ? 'node_identity_unverified' : null, channels: ['offline-stub'],
          mode: 'byos_internal_self_use', notice: INTERNAL_SELF_USE_NOTICE,
          retryInterceptionSupported: false, externalCustomerDeliveryBlocked: true };
        if (scenario.failure?.[0] === name) {
          const status = scenario.failure[1];
          const code = scenario.failure[2] ?? (status === 423 ? 'LOCKED_PENDING_REVIEW' : 'FORBIDDEN');
          return route.fulfill({ status, json: { ok: false, code, ip01: scenario.mode === 'ip01' ? ip01 : undefined } });
        }
        if (scenario.mode === 'ip01') {
          if (name === 'health') return route.fulfill({ json: { ok: true, plane: 'plane1', ip01,
            wb30Enabled: scenario.capability === 'missing' ? undefined : scenario.capability } });
          if (name === 'ip01/handshake') return route.fulfill({ json: { ok: true, ip01, actorId: scenario.actor ?? 'owner-one',
            role: scenario.reviewer ? 'reviewer' : 'owner', canManage: !scenario.reviewer } });
          if (name === 'ip01/status-events') return route.fulfill({ contentType: 'text/event-stream',
            body: 'event: ip01_status\ndata: ' + JSON.stringify(ip01) + '\n\n' });
          if (name === 'ip01/view') return route.fulfill({ json: { ok: true } });
        }
        const response = await route.fetch({ headers: { ...req.headers(), [PLANE1_SESSION_TOKEN_HEADER]: server.sessionToken }, maxRedirects: 0 });
        if (name === 'ip01/workspace' && (scenario.preference || scenario.project || scenario.thread)) {
          const index = await response.json();
          if (scenario.thread === 'removed') index.threads = [];
          if (scenario.thread === 'other-bot') index.threads[0].botId = 'bot_engineer';
          return route.fulfill({ response, json: { ...index, preferenceScope: scenario.preference ?? index.preferenceScope,
            projectId: scenario.project ?? index.projectId } });
        }
        return route.fulfill({ response });
      });
      await page.addInitScript(({ url, mode }) => {
        if (mode === 'native') {
          let callback: (event: unknown) => void;
          let id = 0;
          const actions: string[] = [];
          Object.assign(window, {
            actions,
            emitFinal: () => callback({ payload: { session_id: id, kind: 'final', text: '迟到文本' } }),
            __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
            __TAURI_INTERNALS__: {
              transformCallback(fn: typeof callback) { callback = fn; return 1; },
              async invoke(command: string, args: { request: DesktopApiFetchRequest; action: { action: string } }) {
                if (command === 'get_desktop_session_state') return { authenticated: true, connected: true, locked: false,
                  session_generation: 1, execution_mode: 'byos_internal_self_use' };
                if (command === 'desktop_api_fetch') {
                  const { path, method, body, headers } = args.request;
                  const res = await fetch(path, { method, body, headers });
                  return { status: res.status, headers: {}, body_base64: btoa(String.fromCharCode(...new Uint8Array(await res.arrayBuffer()))) };
                }
                if (command === 'plugin:event|listen') return 1;
                if (command === 'desktop_speech_action') {
                  const action = args.action.action;
                  actions.push(action);
                  if (action === 'start') {
                    id++;
                    if ('deferStart' in window) await new Promise(resolve => Object.assign(window, { finishStart: resolve }));
                    return { state: 'listening', session_id: id };
                  }
                  if (action === 'stop') return { state: 'stopping', session_id: id };
                  return id ? { state: 'listening', session_id: id } : { state: 'idle' };
                }
                throw Error('Unexpected IPC ' + command);
              },
            },
          });
        } else {
          Object.assign(window, { __OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__: { apiBaseUrl: url } });
          const fetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const response = await fetch(input, init);
            if (!String(input).endsWith('/ip01/status-events') || !response.ok) return response;
            const bytes = await response.arrayBuffer();
            return new Response(new ReadableStream({ start(controller) {
              controller.enqueue(new Uint8Array(bytes));
              init?.signal?.addEventListener('abort', () => controller.close(), { once: true });
            } }), { headers: response.headers });
          };
        }
      }, { url, mode: scenario.mode });
      await page.goto(url);
      await run(page, requests, () => server.getWb30Runtime().host.revokeActor('tenant_plane1_local', 'operator_local'));
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }

  const input = '.wb30-workbench textarea[aria-label="消息"]';
  const online = (page: import('@playwright/test').Page) => page.evaluate(() => window.dispatchEvent(new Event('online')));
  async function reconnect(page: import('@playwright/test').Page) {
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await page.locator(input).waitFor({ state: 'detached' });
    await online(page);
  }
  async function assertGovernance(page: import('@playwright/test').Page) {
    expect(await page.getByTestId('desktop-governance-topbar').isVisible()).toBe(true);
    expect(await page.getByTestId('desktop-c01-revoke-btn').isEnabled()).toBe(true);
    expect(await page.getByTestId('desktop-hygiene-pill').isVisible()).toBe(true);
    expect(await page.getByTestId('desktop-plane1-offline-state').count()).toBe(0);
    expect(await page.getByTestId('speech-dictation').count()).toBe(0);
  }

  it.each([false, 'missing'] as const)('gates Owner on verified WB30 capability (%s), including reconnects', async capability => {
    const s: Scenario = { mode: 'ip01', capability };
    await exercise(s, async (page, requests) => {
      const disabled = page.getByText('当前运行时未启用统一工作台', { exact: true }).first();
      await disabled.waitFor();
      await assertGovernance(page);
      expect(requests.some(path => path.includes('/wb30/'))).toBe(false);
      s.capability = true;
      await page.getByRole('button', { name: '重试连接' }).click();
      await page.locator(input + ':read-write').waitFor();
      await page.waitForFunction(() => performance.getEntriesByType('resource').some(r => r.name.includes('/wb30/home')));
      s.capability = capability;
      await reconnect(page);
      await disabled.waitFor();
      await assertGovernance(page);
      requests.length = 0;
      await Promise.all([page.waitForResponse(res => res.url().includes('/handshake')),
        page.getByRole('button', { name: '重试连接' }).click()]);
      await disabled.waitFor();
      expect(requests.some(path => path.includes('/wb30/'))).toBe(false);
    });
  }, 30_000);

  it.each(['http', 'native'] as const)('clears visible messages on real workspace ACTOR_REVOKED (%s)', async transport => {
    await exercise({ mode: transport === 'native' ? 'native' : undefined }, async (page, _requests, revokeActor) => {
      const area = page.locator(input);
      const speech = page.getByTestId('speech-dictation');
      const marker = '仅限已授权用户阅读的正文尾标';
      const article = page.locator('article[data-role]').filter({ hasText: marker });
      await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话', exact: true }).click();
      await area.fill('隔离测试会话。'.repeat(12) + marker);
      const [receipt] = await Promise.all([
        page.waitForResponse(res => res.url().endsWith('/wb30/conversations') && res.request().method() === 'POST'),
        page.getByRole('button', { name: '发送', exact: true }).click(),
      ]);
      expect(receipt.status()).toBe(201);
      expect((await receipt.json()).data.actualExecutionChannel).toBe('offline-stub');
      await article.first().waitFor();
      await area.fill('撤权前的草稿');
      await speech.waitFor();
      revokeActor();
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await page.locator('[data-runtime-health="disconnected"]').waitFor();
      const [denied] = await Promise.all([
        page.waitForResponse(res => new URL(res.url()).pathname === '/api/plane1/ip01/workspace' && res.request().method() === 'GET'),
        online(page),
      ]);
      expect(denied.status()).toBe(403);
      expect(await denied.json()).toMatchObject({ ok: false, code: 'ACTOR_REVOKED' });
      await expect.poll(() => article.count(), { timeout: 3000 }).toBe(0);
      await page.getByTestId('desktop-plane1-offline-state').waitFor();
      expect(await page.locator('.wb30-workbench').count()).toBe(0);
      expect(await page.locator('article[data-role]').count()).toBe(0);
      expect(await area.count()).toBe(0);
      expect(await speech.count()).toBe(0);
    });
  }, 25_000);

  it.each(['ip01/reports', 'ip01/wb30/home'])('clears ordinary sessions on explicit ACCESS_LOST from %s', async endpoint => {
    await exercise({ failure: [endpoint, 403, 'ACCESS_LOST'] }, async (page, requests) => {
      await page.getByTestId('desktop-plane1-offline-state').getByText(/访问权限已变化/).waitFor();
      expect(requests).toContain('GET ' + endpoint);
      expect(await page.locator('.wb30-workbench').count()).toBe(0);
      expect(await page.getByTestId('speech-dictation').count()).toBe(0);
    });
  }, 20_000);

  it.each(['ordinary', 'ip01'] as const)('keeps an unsent draft throughout a temporary channel lock (%s)', async mode => {
    await exercise({ mode: mode === 'ip01' ? mode : undefined, capability: true }, async page => {
      const area = page.locator(input);
      const draft = '  切换前未发送\n保留原文  ';
      const capsule = page.getByTestId('byos-status-capsule');
      await page.locator(input + ':read-write').waitFor();
      await area.fill(draft);
      // Simulate Wave 0 login. A failed local pre-login read locks writes until both sides agree.
      await page.route('**/api/plane1/execution-mode', route =>
        route.fulfill({ status: 503, json: { ok: false } }), { times: 1 });
      await page.route('**/api/v1/session', route => route.fulfill({ status: 201, json: {
        sessionToken: 'test-only.local-response', executionMode: 'byos_internal_self_use',
      } }));
      await capsule.click();
      await page.getByTestId('masthead-auth-trigger').click();
      const modal = page.getByTestId('desktop-relogin-modal');
      await modal.getByLabel(/控制面后端地址/).fill(new URL(page.url()).origin);
      await modal.getByLabel(/认证口令/).fill('local-test-only');
      const login = modal.getByRole('button', { name: '签名认证' });
      await login.click();
      await page.locator(input + '[readonly]').waitFor();
      expect(await area.inputValue()).toBe(draft);
      await login.click();
      await modal.waitFor({ state: 'detached' });
      await page.locator(input + ':read-write').waitFor();
      expect(await area.inputValue()).toBe(draft);
      // Hold the channel switch at its readiness probe, then reject it before any commit.
      let release!: () => void;
      const probe = new Promise<void>(resolve => { release = resolve; });
      await page.route('**/api/plane1/execution-mode', async route => {
        await probe;
        await route.fulfill({ status: 503, json: { ok: false } });
      });
      await capsule.click();
      await page.getByLabel('运行路径选择').selectOption('byok');
      expect(await area.inputValue()).toBe(draft);
      await page.getByRole('button', { name: '确认再授权并切换' }).click();
      try {
        await page.getByText('切换中…', { exact: true }).waitFor();
        await page.locator(input + '[readonly]').waitFor();
        expect(await area.inputValue()).toBe(draft);
      } finally {
        release();
      }
      await page.getByTestId('execution-mode-reauth-dialog').waitFor({ state: 'detached' });
      await page.keyboard.press('Escape');
      await page.locator(input + ':read-write').waitFor();
      expect(await area.inputValue()).toBe(draft);
    });
  }, 25_000);

  it('never persists an IP01 draft or carries it across identity or scope changes', async () => {
    const s: Scenario = { mode: 'ip01', capability: true };
    await exercise(s, async (page, requests) => {
      const area = page.locator(input + ':read-write');
      await area.fill('仅重验');
      const previous = await area.elementHandle();
      await online(page);
      await page.waitForFunction(el => !el.isConnected, previous);
      await area.waitFor();
      expect(await page.evaluate(() => JSON.stringify(localStorage) + JSON.stringify(sessionStorage))).not.toContain('仅重验');
      for (const change of [{ actor: 'owner-two' }, { generation: 2 }, { deploymentId: 'another-deployment' },
        { preference: 'different-tenant' }]) {
        await area.fill('此稿不可跨域');
        Object.assign(s, change);
        await reconnect(page);
        await area.waitFor();
        expect(await area.inputValue(), JSON.stringify(change)).toBe('');
      }
      await area.fill('不得跨项目回填');
      s.project = 'unauthorized-project';
      await reconnect(page);
      await page.getByText('查看权限已失效。', { exact: true }).first().waitFor();
      await assertGovernance(page);
      s.project = undefined;
      await page.getByRole('button', { name: '重试连接' }).click();
      await area.waitFor();
      expect(await area.inputValue()).toBe('');
      expect(requests.filter(req => req.startsWith('POST') && req !== 'POST ip01/view')).toEqual([]);
    });
  }, 45_000);

  it.each(['removed', 'other-bot'] as const)('does not transfer an IP01 draft to an invalid conversation or Bot (%s)', async change => {
    const s: Scenario = { mode: 'ip01', capability: true, thread: 'available' };
    await exercise(s, async page => {
      const area = page.locator(input + ':read-write');
      await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话', exact: true }).click();
      await page.getByRole('button', { name: '讨论进展', exact: true }).click();
      await page.getByRole('heading', { name: '讨论进展' }).waitFor();
      await area.fill('这条草稿只属于原对话');
      s.thread = change;
      await reconnect(page);
      await area.waitFor();
      expect(await area.inputValue()).toBe('');
      s.thread = 'available';
      await reconnect(page);
      await area.waitFor();
      expect(await area.inputValue()).toBe('');
    });
  }, 25_000);

  it('keeps IP01 pending diagnostics on first health and on a later 423, purging drafts without logging out', async () => {
    const s: Scenario = { mode: 'ip01', capability: true, pending: true };
    await exercise(s, async page => {
      const area = page.locator(input + ':read-write');
      for (const first of [true, false]) {
        if (!first) {
          await area.fill('待核前');
          s.pending = true;
          s.failure = ['health', 423];
          await reconnect(page);
        }
        await page.getByRole('heading', { name: '只读待核' }).waitFor();
        await page.getByText(/核验原因：node_identity_unverified/).waitFor();
        await page.getByRole('link', { name: '打开只读健康诊断' }).waitFor();
        await page.getByText('POST /control/v1/ip01/detached-stop').waitFor();
        await assertGovernance(page);
        s.pending = false;
        s.failure = undefined;
        await page.getByRole('button', { name: '重试连接' }).click();
        await area.waitFor();
        expect(await area.inputValue()).toBe('');
      }
      await area.fill('运行时转只读');
      s.failure = ['ip01/wb30/home', 423];
      await reconnect(page);
      await page.getByRole('heading', { name: '只读待核' }).waitFor();
      await page.getByText(/核验原因：runtime_reported_readonly/).waitFor();
      await assertGovernance(page);
      s.failure = undefined;
      await page.getByRole('button', { name: '重试连接' }).click();
      await area.waitFor();
      expect(await area.inputValue()).toBe('');
      for (const code of [401, 403]) {
        await area.fill('权限失效前');
        s.failure = ['ip01/handshake', code];
        await reconnect(page);
        await page.getByText(/身份或角色核验失败/).first().waitFor();
        await assertGovernance(page);
        s.failure = undefined;
        await page.getByRole('button', { name: '重试连接' }).click();
        await area.waitFor();
        expect(await area.inputValue()).toBe('');
      }
    });
  }, 35_000);

  it('retains IP01 Reviewer isolation and refuses a role change', async () => {
    const s: Scenario = { mode: 'ip01', capability: true, reviewer: true };
    await exercise(s, async (page, requests) => {
      await page.getByRole('heading', { name: '内部报告审阅' }).waitFor();
      s.reviewer = false;
      await online(page);
      await page.getByText(/会话角色已变化/).first().waitFor();
      await assertGovernance(page);
      expect(requests.some(path => path.includes('/wb30/'))).toBe(false);
    });
  }, 20_000);

  it('separates ordinary hydration errors, directory 403, WB30 423 and actual 401', async () => {
    const s: Scenario = { failure: ['health', 503] };
    await exercise(s, async page => {
      const area = page.locator(input);
      const chip = page.getByTestId('desktop-runtime-status-chip');
      await page.getByTestId('desktop-status-banner').getByText(/本地运行时未连通/).waitFor();
      expect(await chip.getAttribute('class')).toContain('tone-warn');
      s.failure = undefined;
      await page.getByRole('button', { name: /重试连接/ }).click();
      await page.locator(input + ':read-write').waitFor();
      expect(await page.getByTestId('desktop-status-banner').count()).toBe(0);
      for (const fault of [['bots', 403], ['ip01/wb30/home', 423]] as [string, number][]) {
        await area.fill('清除此稿');
        s.failure = fault;
        await online(page);
        await page.locator('[data-runtime-health="disconnected"]').waitFor();
        expect(await area.isEditable()).toBe(false);
        expect(await area.inputValue()).toBe('');
        await page.getByTestId('byos-status-capsule').click();
        expect(await page.getByTestId('desktop-c01-revoke-btn').isEnabled()).toBe(true);
        expect(await page.getByTestId('desktop-hygiene-pill').isVisible()).toBe(true);
        await page.keyboard.press('Escape');
        s.failure = undefined;
        await page.getByTestId('runtime-health-banner').getByRole('button').click();
        await page.locator(input + ':read-write').waitFor();
        expect(await area.inputValue()).toBe('');
      }
      s.failure = ['ip01/wb30/home', 401];
      await online(page);
      await page.getByTestId('desktop-plane1-offline-state').waitFor();
      expect(await area.count()).toBe(0);
    });
  }, 30_000);

  it('traps keyboard focus on the top dialog, restores the opener and discards unconfirmed changes', async () => {
    await exercise({}, async page => {
      const id = (name: string) => page.getByTestId(name);
      const focused = (name: string) => id(name).evaluate(node => node === document.activeElement);
      const capsule = id('byos-status-capsule');
      const menu = id('byos-status-popover');
      await capsule.click();
      const notice = id('byos-boundary-notice-text');
      expect(await notice.textContent()).toBe(INTERNAL_SELF_USE_NOTICE);
      expect(await notice.evaluate(el => Boolean(el.closest('[data-testid="byos-verbatim-notice"]')))).toBe(true);
      for (const key of ['Shift+Tab', 'Tab']) {
        for (let i = 0; i < 18; i++) {
          await page.keyboard.press(key);
          expect(await menu.evaluate(el => el.contains(document.activeElement))).toBe(true);
        }
      }
      await menu.getByLabel('运行路径选择').selectOption('byok');
      await id('execution-mode-reauth-dialog').waitFor();
      await page.mouse.click(10, 10);
      await page.locator('[data-testid="byos-status-capsule"]:focus').waitFor();
      await capsule.click();
      expect(await menu.getByLabel('运行路径选择').inputValue()).toBe('byos_internal_self_use');
      expect(await id('execution-mode-reauth-dialog').count()).toBe(0);
      await id('desktop-updater-pill').click();
      await id('desktop-updater-unconfigured-notice').waitFor();
      expect(await focused('desktop-updater-close-btn')).toBe(true);
      for (const name of ['desktop-signout-btn', 'desktop-c01-revoke-btn', 'desktop-open-f04-btn', 'desktop-open-f05-btn']) {
        expect(await id(name).evaluate(el => { (el as HTMLElement).focus(); return !!el.closest('[inert]') && document.activeElement !== el; })).toBe(true);
      }
      for (const key of ['Tab', 'Shift+Tab']) {
        for (let i = 0; i < 18; i++) {
          await page.keyboard.press(key);
          expect(await id('desktop-updater-modal').evaluate(el => el.contains(document.activeElement))).toBe(true);
        }
      }
      await page.keyboard.press('Escape');
      await id('desktop-updater-modal').waitFor({ state: 'detached' });
      expect(await focused('desktop-updater-pill')).toBe(true);
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="byos-status-capsule"]:focus').waitFor();
      expect(await menu.count()).toBe(0);
    });
  }, 25_000);

  it('stops dictation for wide drawers, both recipient panels, hygiene and a delayed Start receipt', async () => {
    await exercise({ mode: 'native' }, async (page, requests) => {
      const id = (name: string) => page.getByTestId(name);
      const panel = id('speech-dictation');
      const active = page.locator(input + ':read-write');
      const start = panel.getByRole('button', { name: '听写', exact: true });
      await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话', exact: true }).click();
      await active.fill('保持原文');
      for (const [width, target] of [[1440, '上下文'], [1440, '选择收件人'], [980, '选择收件人']] as const) {
        await page.setViewportSize({ width, height: width === 1440 ? 900 : 640 });
        await start.click();
        await panel.getByText('停止听写').waitFor();
        await page.getByRole('button', { name: target, exact: true }).click();
        const overlay = page.locator(target === '上下文' ? '.wb30-drawer' : '.wb30-legacy-panel');
        await overlay.waitFor();
        await panel.waitFor({ state: 'hidden' });
        expect(await page.evaluate('actions.at(-1)')).toBe('stop');
        await page.evaluate('emitFinal()');
        expect(await page.locator(input).inputValue()).toBe('保持原文');
        await page.keyboard.press('Escape');
        await overlay.waitFor({ state: 'detached' });
      }
      await start.click();
      await panel.getByText('停止听写').waitFor();
      await id('byos-status-capsule').click();
      await id('desktop-hygiene-pill').click();
      await id('desktop-hygiene-popover').waitFor();
      await panel.waitFor({ state: 'hidden' });
      expect(await page.evaluate('actions.at(-1)')).toBe('stop');
      await page.evaluate('emitFinal()');
      expect(await page.locator(input).inputValue()).toBe('保持原文');
      await id('desktop-hygiene-close-btn').click();
      await page.evaluate('window.deferStart = true');
      await start.click();
      await page.waitForFunction('!!window.finishStart');
      await page.getByRole('button', { name: '选择收件人', exact: true }).click();
      await panel.waitFor({ state: 'hidden' });
      expect(await page.evaluate('actions.at(-1)')).toBe('stop');
      await page.evaluate('emitFinal()');
      await page.keyboard.press('Escape');
      await page.evaluate('finishStart()');
      await page.waitForFunction("actions.slice(-2).join(',') === 'check_status,stop'");
      await page.evaluate('emitFinal()');
      expect(await active.inputValue()).toBe('保持原文');
      expect(requests.filter(req => !req.startsWith('GET'))).toEqual([]);
    });
  }, 35_000);
});
