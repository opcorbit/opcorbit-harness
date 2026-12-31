import { expect, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from '@playwright/test';
import { readFile } from 'node:fs/promises';

type Name = string | RegExp;
type Fields = Record<string, unknown>;
type Scope = Page | Locator;
type Evidence = { path: string; fields: Record<string, string> };
type Target = { origin: string; readback?: Evidence };
type EvidenceEvent = { at: string; action: string; details?: unknown };

export class Blocked extends Error {
  constructor(message: string) {
    super(`BLOCKED · ${message}`);
  }
}

function record(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Blocked(context);
  return value as Record<string, unknown>;
}

export function validateEnvironment(): string {
  const filename = process.env.WB30_TARGETS;
  if (!filename) throw new Blocked('缺少 WB30_TARGETS。工具链底座和静态 PNG 均无法充当候选。');
  if (process.env.WB30_OFFLINE_SYNTHETIC !== '1') {
    throw new Blocked('候选须使用隔离合成数据、零真实外发和零真实计费。');
  }
  return filename;
}

export async function loadTargets(filename: string): Promise<Record<string, unknown>> {
  try {
    return record(JSON.parse(await readFile(filename, 'utf8')), 'WB30_TARGETS 必须是 JSON 对象。');
  } catch (error) {
    if (error instanceof Blocked) throw error;
    throw new Blocked(`无法读取 WB30_TARGETS（${error instanceof Error ? error.name : 'unknown'}）。`);
  }
}

function parseTarget(value: unknown, name: string): Target {
  const target = record(value, `缺少独立样本 ${name}。`);
  if (typeof target.origin !== 'string' || !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(target.origin)) {
    throw new Blocked(`${name} 必须提供本地 HTTP 回环 origin。`);
  }
  const origin = new URL(target.origin).origin;
  if (target.readback === undefined) return { origin };
  const readback = record(target.readback, `${name} 的回读配置无效。`);
  const path = readback.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')
    || new URL(path, origin).origin !== origin || new URL(path, origin).hash) {
    throw new Blocked(`${name} 的回读地址必须是同源路径。`);
  }
  const fields = record(readback.fields, `${name} 缺少回读字段映射。`);
  if (Object.values(fields).some(pointer => typeof pointer !== 'string' || !pointer.startsWith('/'))) {
    throw new Blocked(`${name} 的字段值必须使用 JSON Pointer。`);
  }
  return { origin, readback: { path, fields: fields as Record<string, string> } };
}

function select(document: unknown, pointer: string): unknown {
  let value = document;
  for (const part of pointer.slice(1).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function named(scope: Scope, role: Parameters<Scope['getByRole']>[0], name: Name): Locator {
  return scope.getByRole(role, { name, exact: typeof name === 'string' });
}

export class Scenario {
  readonly main: Locator;
  readonly tree: Locator;
  readonly rail: Locator;
  readonly composer: Locator;
  readonly events: EvidenceEvent[] = [];
  visual = false;

  constructor(
    readonly page: Page,
    private readonly target: Target,
    private readonly info: TestInfo,
    readonly name: string,
    readonly reference: string,
  ) {
    this.main = page.getByRole('main');
    this.tree = named(page, 'navigation', /二级导航|首页导航|对话导航|项目导航/);
    this.rail = named(page, 'navigation', /主导航|一级导航/);
    this.composer = named(page, 'form', /工作输入|消息输入|对话输入/);
  }

  log(action: string, details?: unknown): void {
    this.events.push({ at: new Date().toISOString(), action, details });
  }

  control(name: Name, scope: Scope = this.page): Locator {
    return named(scope, 'button', name).or(named(scope, 'link', name));
  }

  area(name: Name, scope: Scope = this.page): Locator {
    return named(scope, 'region', name).or(named(scope, 'group', name))
      .or(named(scope, 'article', name)).or(named(scope, 'listitem', name));
  }

  panel(name: Name): Locator {
    return named(this.page, 'complementary', name).or(named(this.page, 'dialog', name));
  }

  role(role: Parameters<Scope['getByRole']>[0], name: Name, scope: Scope = this.page): Locator {
    return named(scope, role, name);
  }

  text(name: Name, scope: Scope = this.main): Locator {
    return scope.getByText(name, { exact: typeof name === 'string' });
  }

  async click(name: Name, scope: Scope = this.page): Promise<void> {
    this.log('点击', String(name));
    await this.control(name, scope).click();
  }

  async fill(field: Locator, value: string): Promise<void> {
    const label = await field.getAttribute('aria-label') ?? await field.getAttribute('name');
    this.log('填写', { label, value });
    await field.fill(value);
  }

  async check(field: Locator, checked: boolean): Promise<void> {
    this.log(checked ? '勾选' : '取消勾选', await field.getAttribute('aria-label'));
    await field.setChecked(checked);
    await expect(field).toBeChecked({ checked });
  }

  async key(field: Locator, key: string): Promise<void> {
    this.log('按键', key);
    await field.press(key);
  }

  async open(): Promise<void> {
    this.log('新浏览器上下文普通冷开', '/cockpit');
    let response;
    try {
      response = await this.page.goto(`${this.target.origin}/cockpit`, { waitUntil: 'domcontentloaded' });
    } catch {
      throw new Blocked('无法冷开候选 /cockpit。');
    }
    if (!response?.ok()) throw new Blocked(`/cockpit 返回 ${response?.status() ?? '无响应'}。`);
    expect(this.page.url()).toBe(`${this.target.origin}/cockpit`);
    await expect(this.main).toBeVisible();
  }

  async reload(): Promise<void> {
    this.log('刷新并回读');
    await this.page.reload({ waitUntil: 'domcontentloaded' });
    await expect(this.main).toBeVisible();
  }

  async capture(name: string, panel?: Locator): Promise<void> {
    const [rail, tree, main] = await Promise.all([
      this.rail.boundingBox(), this.tree.boundingBox(), this.main.boundingBox(),
    ]);
    expect(rail, '主导航可见').not.toBeNull();
    expect(tree, '二级导航可见').not.toBeNull();
    expect(main, '单一主区可见').not.toBeNull();
    const viewport = this.page.viewportSize();
    expect(viewport).toEqual({ width: 1440, height: 900 });
    expect(Math.abs(rail!.width - 64)).toBeLessThanOrEqual(8);
    expect(Math.abs(tree!.width - 240)).toBeLessThanOrEqual(12);
    expect(Math.abs(main!.x - (tree!.x + tree!.width))).toBeLessThanOrEqual(16);
    const side = panel && await panel.boundingBox();
    if (panel) {
      expect(side, '右栏可见').toBeTruthy();
      expect(Math.abs(side!.width - 408)).toBeLessThanOrEqual(20);
      expect(Math.abs(side!.x - (main!.x + main!.width))).toBeLessThanOrEqual(16);
    }
    const filename = this.info.outputPath(`${this.name}-${name}.png`);
    await this.page.screenshot({ path: filename, animations: 'disabled' });
    await this.info.attach(`${this.name}-${name}`, { path: filename, contentType: 'image/png' });
    this.visual = true;
    this.log('视觉截图', { filename: `${this.name}-${name}.png`, reference: this.reference, rail, tree, main, side });
  }

  async read(keys: readonly string[]): Promise<Fields> {
    const config = this.target.readback;
    if (!config) throw new Blocked('缺少候选的只读业务回读接线。');
    if (keys.some(key => !Object.hasOwn(config.fields, key))) {
      throw new Blocked(`缺少字段映射 ${keys.filter(key => !Object.hasOwn(config.fields, key)).join(', ')}。`);
    }
    const result = await this.page.context().request.get(new URL(config.path, this.target.origin).href, {
      maxRedirects: 0, timeout: 3_000, headers: { 'Cache-Control': 'no-cache' },
    });
    try {
      if (!result.ok()) throw new Blocked(`业务回读 HTTP ${result.status()}。`);
      let document: unknown;
      try {
        document = await result.json();
      } catch {
        throw new Blocked('业务回读未返回 JSON。');
      }
      const fields: Fields = {};
      for (const key of keys) {
        const value = select(document, config.fields[key]!);
        if (value === undefined) throw new Blocked(`缺少真实回读字段 ${key}。`);
        fields[key] = value;
      }
      return fields;
    } finally {
      await result.dispose();
    }
  }

  async snapshot(label: string, ...keys: string[]): Promise<Fields> {
    const state = await this.read(keys);
    this.log('业务回读', { label, observed: state });
    return state;
  }

  async verify(label: string, expected: Fields): Promise<void> {
    let observed: Fields | undefined;
    try {
      await expect.poll(async () => {
        observed = await this.read(Object.keys(expected));
        return observed;
      }, { message: label, timeout: 8_000 }).toEqual(expected);
    } finally {
      this.log('业务断言', { label, expected, observed });
    }
  }

  async stable(label: string, expected: Fields, milliseconds = 700): Promise<void> {
    const until = Date.now() + milliseconds;
    let observed: Fields | undefined;
    try {
      do {
        observed = await this.read(Object.keys(expected));
        expect(observed, label).toEqual(expected);
        if (Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < until);
    } finally {
      this.log('无新增观察', { label, expected, observed, milliseconds });
    }
  }
}

export async function runScenario(
  browser: Browser, info: TestInfo, targetValue: unknown, name: string, reference: string,
  run: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  let context: BrowserContext | undefined;
  let scenario: Scenario | undefined;
  const network: EvidenceEvent[] = [];
  let status = 'passed';
  let problem: string | undefined;
  try {
    const target = parseTarget(targetValue, name);
    context = await browser.newContext({
      viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1,
      locale: 'zh-CN', timezoneId: 'Asia/Shanghai', colorScheme: 'light', serviceWorkers: 'block',
      proxy: { server: 'http://127.0.0.1:1', bypass: '127.0.0.1' },
    });
    const forbidden: string[] = [];
    const append = (action: string, details: unknown) => network.push({ at: new Date().toISOString(), action, details });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === target.origin || url.protocol === 'blob:' || url.protocol === 'data:') {
        await route.continue();
        return;
      }
      forbidden.push(url.origin);
      await route.abort('blockedbyclient');
    });
    await context.routeWebSocket(/.*/, socket => {
      const endpoint = new URL(socket.url());
      if (endpoint.protocol === 'ws:' && `http://${endpoint.host}` === target.origin) {
        socket.connectToServer();
        return;
      }
      forbidden.push(endpoint.origin);
      void socket.close({ reason: 'WB30 offline boundary' });
    });
    context.on('response', response => {
      const request = response.request();
      if (['document', 'xhr', 'fetch', 'eventsource'].includes(request.resourceType())) {
        append('浏览器响应', { method: request.method(), path: new URL(response.url()).pathname, status: response.status() });
      }
    });
    scenario = new Scenario(await context.newPage(), target, info, name, reference);
    try {
      await scenario.open();
      await run(scenario);
    } finally {
      expect(forbidden, '候选不得尝试跨源访问').toEqual([]);
    }
  } catch (error) {
    status = error instanceof Blocked ? 'blocked' : 'failed';
    problem = error instanceof Error ? error.message : String(error);
    if (scenario && !scenario.page.isClosed()) {
      try {
        const path = info.outputPath(`${name}-failure.png`);
        await scenario.page.screenshot({ path, timeout: 3_000, animations: 'disabled' });
        await info.attach(`${name}-failure`, { path, contentType: 'image/png' });
      } catch (screenshotError) {
        scenario.log('失败截图不可用', screenshotError instanceof Error ? screenshotError.message : String(screenshotError));
      }
    }
    throw error;
  } finally {
    await info.attach(`${name}-evidence`, {
      contentType: 'application/json',
      body: JSON.stringify({ name, reference, status, problem, visualCaptured: scenario?.visual ?? false,
        actions: scenario?.events ?? [], network }, null, 2),
    });
    await context?.close();
  }
}
