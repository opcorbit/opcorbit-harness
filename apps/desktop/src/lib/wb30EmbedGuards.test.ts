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
});
