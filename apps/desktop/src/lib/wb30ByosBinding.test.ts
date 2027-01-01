import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page, type Locator } from '@playwright/test';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const desktop = fileURLToPath(new URL('../../', import.meta.url));
const root = path.resolve(desktop, '../..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'wb30-binding-'));
const shots = process.env.WB30_2C_SHOTS;
const viewport = { width: 1440, height: 900 };
let browser: Browser;
beforeAll(async () => {
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', out], { cwd: desktop, stdio: 'pipe' });
  browser = await chromium.launch();
}, 60000);
afterAll(async () => {
  await browser?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

async function capture(page: Page, name: string, locator?: Locator) {
  if (!shots) return;
  const dir = fs.realpathSync(shots);
  expect(path.relative(root, dir).startsWith('..' + path.sep)).toBe(true);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await (locator ?? page).screenshot({ path: path.join(dir, '2c-' + name + '.png'), animations: 'disabled',
    mask: [page.locator('[data-testid="masthead-auth-trigger"]')] });
}

async function runtimeClass() {
  const tsconfig = path.join(root, 'tsconfig.json');
  vi.stubEnv('TSX_TSCONFIG_PATH', tsconfig);
  try {
    const { tsImport } = await import('tsx/esm/api');
    return (await tsImport(path.join(root, 'packages/plane1-cockpit-runtime/src/server.ts'),
      { parentURL: import.meta.url, tsconfig })).Plane1RuntimeServer;
  } finally { vi.unstubAllEnvs(); }
}

const cli = `#!/usr/bin/env node
const fs = require('node:fs');
const file = n => require('node:path').join(__dirname, n);
const model = process.argv[process.argv.indexOf('--model') + 1];
const n = fs.readFileSync(file('spawns'), 'utf8').length + 1;
fs.appendFileSync(file('spawns'), 'x');
const emit = o => console.log(JSON.stringify(o));
const prefix = '第' + n + '轮 · 正在整理';
const end = '，核对完毕。';
const grok = model === 'grok-4.7';
function delta(text) {
  emit(grok ? { type:'text_delta', delta:text } :
    { event:'step_update', step_update:{ step_type:'agent_response', text_delta:text } });
}
emit(grok ? { type:'system', subtype:'init', model } : { event:'init', init:{model:model + '-reported'} });
delta(prefix);
const timer = setInterval(() => {
  if (!fs.existsSync(file('release-' + n))) return;
  clearInterval(timer);
  const usage = { input_tokens:19, output_tokens:4, cache_read_tokens:n === 1 ? 7 : 0 };
  delta(end);
  emit(grok ? { type:'result', result:prefix + end, model, usage } :
    { event:'result', result:{ status:'SUCCESS', response:prefix + end, usage } });
}, 20);
`;

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

type RequestLog = { url: string; method: string; body: Record<string, unknown> };
type Scenario = {
  live?: boolean;
  agy?: Promise<void>;
  grok?: Promise<void>;
  failure?: string;
  intercept?: (record: RequestLog, response: http.ServerResponse) => boolean | Promise<boolean>;
};

async function fixture(options: Scenario) {
  const Server = await runtimeClass();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb30-local-'));
  const file = (name: string) => path.join(dir, name);
  const binaryPath = file('driver.cjs');
  fs.writeFileSync(binaryPath, cli, { mode: 0o700 });
  fs.writeFileSync(file('spawns'), '');
  const collector = (sourceCli: 'agy' | 'grok') => ({ sourceCli, async collect() {
    await options[sourceCli];
    if (sourceCli === options.failure) throw Error('collector-private-sentinel');
    const collectedAt = new Date().toISOString(), usedPercent = sourceCli === 'agy' ? 25 : 0;
    const families = sourceCli === 'agy' ? ['gemini', '3p'] : ['grok'];
    return { sourceCli, collectedAt, latencyMs: 1, status: 'ok', degradedReason: null,
      buckets: families.map(providerFamily => ({ sourceCli, collectedAt, providerFamily,
        bucketId: providerFamily + '-5h', usedPercent, remainingPercent: 100 - usedPercent, window: '5h',
        windowDurationMs: 18000000, resetAt: new Date(Date.now() + 13500000).toISOString() })) };
  } });
  const server = new Server({ dataDir: dir, port: 0, serveHostApp: false, enableWb30: true,
    wb30EnableLiveByos: options.live ?? true, quotaRefreshIntervalMs: 0,
    quotaCollectors: [collector('agy'), collector('grok')],
    byosDrivers: { agy: { binaryPath, defaultProtocol: 'stream-json' }, grok: { binaryPath }, codex: { binaryPath } } });
  const { url } = await server.start();
  const log: RequestLog[] = [];
  const proxy = http.createServer(async (req, res) => {
    const pathname = req.url ?? '/';
    if (pathname === '/' || /^\/assets\/[\w.-]+$/.test(pathname)) {
      res.setHeader('content-type', pathname === '/' ? 'text/html' : pathname.endsWith('.css') ? 'text/css' : 'text/javascript');
      fs.createReadStream(path.join(out, pathname === '/' ? 'index.html' : pathname)).pipe(res);
      return;
    }
    if (!pathname.startsWith('/api/plane1/')) { res.writeHead(404).end(); return; }
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const record = { url: pathname, method: req.method!, body: JSON.parse(body || '{}') };
    log.push(record);
    if (await options.intercept?.(record, res)) return;
    if (res.destroyed) return;
    const upstream = http.request(url + pathname, { method: req.method, headers: {
      origin: url, 'x-opcorbit-session-token': server.sessionToken, 'content-type': 'application/json',
      accept: req.headers.accept ?? '*/*',
    } }, reply => {
      res.writeHead(reply.statusCode!, { 'content-type': reply.headers['content-type'] ?? 'application/json' });
      reply.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    upstream.end(body);
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + (proxy.address() as { port: number }).port;
  const pages: Page[] = [];
  async function open(dropReceipt = false) {
    const page = await browser.newPage({ viewport, colorScheme: 'light' });
    pages.push(page);
    page.setDefaultTimeout(6000);
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.addInitScript(apiBaseUrl => Object.assign(window, { __OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__: { apiBaseUrl } }), origin);
    if (dropReceipt) await page.addInitScript(() => {
      const request = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const res = await request(input, init);
        if (init?.method === 'POST' && String(init.body).includes('核实落库') && res.status === 201) {
          await res.arrayBuffer();
          throw new TypeError('Failed to fetch');
        }
        return res;
      };
    });
    await page.goto(origin);
    await page.locator('.wb30-workbench').waitFor();
    return page;
  }
  return { open, log, origin, writes: () => log.filter(isWrite),
    spawns: () => fs.readFileSync(file('spawns'), 'utf8').length,
    release: (n: number) => fs.writeFileSync(file('release-' + n), ''),
    async close() {
      for (const page of pages) await page.close();
      proxy.closeAllConnections();
      proxy.close();
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    } };
}

const isWrite = (r: RequestLog) => r.method === 'POST' && /\/(conversations|turns)$/.test(r.url);
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const area = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const replies = (page: Page) => page.locator('article[data-role="assistant"]');
const recent = (page: Page) => page.getByLabel('近期对话', { exact: true });
const send = async (page: Page, text: string) => {
  await area(page).fill(text);
  await button(page, '发送').click();
};
async function profile(page: Page) {
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话', exact: true }).click();
  await button(page, '查看全部 Bot').click();
  await page.getByRole('button', { name: /^查看 .+ 概览$/ }).first().click();
  await page.getByText('模型与用量', { exact: true }).click();
  await page.getByText('新对话默认设置', { exact: true }).waitFor();
}
async function choose(page: Page, field: string, value: string) {
  await page.getByText(field, { exact: true }).last().click();
  await page.locator('input[value="' + value + '"]').check();
  await button(page, '应用到草稿').click();
}
async function bind(page: Page, connection: string, model: string) {
  await choose(page, '连接方式', connection);
  const save = button(page, '保存更改');
  if (connection === 'conn-byos-grok') expect(await save.isDisabled()).toBe(true);
  await choose(page, '模型', model);
  const [res] = await Promise.all([page.waitForResponse(r => r.request().method() === 'PATCH' &&
    r.url().endsWith('/model')), save.click()]);
  expect(res.status()).toBe(200);
  const { data } = await res.json();
  const cmd = res.request().postDataJSON();
  expect(cmd).toMatchObject({ connectionId: connection, defaultModelId: model,
    expectedRevision: cmd.expectedModelRevision, expectedPolicyEpoch: 1 });
  await page.getByText('配置版本 ' + data.modelRevision, { exact: true }).waitFor();
  if (connection !== 'conn-offline-stub') await capture(page, connection.slice(5));
  if (connection === 'conn-byos-grok' && cmd.expectedModelRevision !== 'modelrev-1') await capture(page, 'b11');
  return data.modelRevision;
}

it('E06 switches descriptors, resets incompatible models and returns to stub', async () => {
  const f = await fixture({});
  try {
    const page = await f.open();
    await profile(page);
    const limitation = page.getByText(/当前运行通道为离线模拟/);
    await limitation.waitFor();
    await bind(page, 'conn-byos-agy', 'claude-opus-5-5');
    await limitation.waitFor({ state: 'hidden' });
    await bind(page, 'conn-byos-grok', 'grok-4.7');
    await bind(page, 'conn-offline-stub', 'gemini-4-neon');
    await limitation.waitFor();
    expect(f.spawns()).toBe(0);
  } finally { await f.close(); }
}, 45000);

it('E06a idle open governance follows both real collector completions', async () => {
  const agy = barrier(), grok = barrier();
  const f = await fixture({ agy: agy.wait, grok: grok.wait });
  const timer = setTimeout(grok.release, 9000);
  try {
    const page = await f.open();
    await page.getByTestId('byos-status-capsule').click();
    const menu = page.getByTestId('byos-status-popover');
    const status = menu.getByRole('status').filter({ hasText: 'Gemini' });
    await expect.poll(() => status.textContent()).toMatch(/Gemini 待采.*Grok 待采.*Codex 停采/);
    agy.release();
    await expect.poll(() => status.textContent()).toMatch(/Gemini 25%.*Grok 待采/);
    await expect.poll(() => status.textContent(), { timeout: 12000 }).toMatch(/Grok 0%/);
    expect(f.writes()).toEqual([]);
    expect(f.log.some(r => r.url.includes('refresh=1'))).toBe(false);
    await capture(page, 'quota', menu);
    await page.setViewportSize({ width: 980, height: 640 });
    expect(await menu.evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
  } finally {
    clearTimeout(timer);
    agy.release();
    grok.release();
    await f.close();
  }
}, 30000);

const newChat = (page: Page) => button(page, '新建对话').last().click();
const pickSpace = async (page: Page) => {
  await page.getByRole('button', { name: /^空间 / }).click();
  await page.getByText('已授权项目空间', { exact: true }).first().click();
};
const prefix = (n: number) => '第' + n + '轮 · 正在整理';
async function complete(page: Page, f: Awaited<ReturnType<typeof fixture>>, n: number) {
  const answer = replies(page).filter({ hasText: prefix(n) });
  await answer.waitFor();
  expect(await answer.textContent()).not.toContain('核对完毕');
  f.release(n);
  await answer.filter({ hasText: '核对完毕' }).locator('button').first().waitFor({ state: 'attached' });
  expect(await answer.count()).toBe(1);
}

it('E07/E07a opens both spaces from real scoped usage after reload and in a clean context', async () => {
  const f = await fixture({});
  try {
    const page = await f.open();
    await profile(page);
    await bind(page, 'conn-byos-agy', 'claude-opus-5-5');
    await newChat(page);
    await send(page, '个人记录示例');
    await replies(page).filter({ hasText: prefix(1) }).waitFor();
    await capture(page, 'stream');
    await complete(page, f, 1);
    await pickSpace(page);
    await send(page, '项目记录示例');
    await complete(page, f, 2);
    expect(f.writes().map(r => r.body.space)).toEqual([{ kind: 'personal' }, { kind: 'project', projectId: 'proj_default' }]);
    expect(f.spawns()).toBe(2);
    await page.reload();
    for (const p of [page, await f.open()]) {
      for (const project of [false, true]) {
        await profile(p);
        if (project) await button(p, '当前项目用量').click();
        const space = project ? 'project' : 'personal';
        await p.getByText('运行次数', { exact: true }).waitFor();
        await button(p, '查看调用明细').click();
        const dialog = p.getByRole('dialog');
        await dialog.getByText(new RegExp('缓存命中 ' + (project ? 0 : 7) + ' Tokens')).waitFor();
        expect(await dialog.textContent()).toContain('claude-opus-5-5-reported');
        expect(await dialog.textContent()).toContain('费用待核实');
        if (!project) await capture(p, 'usage', dialog);
        await p.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        const choices = recent(p).locator('option');
        expect(await choices.count()).toBe(2);
        const id = await choices.nth(1).getAttribute('value');
        const before = f.log.length;
        await recent(p).selectOption({ index: 1 });
        await replies(p).filter({ hasText: prefix(project ? 2 : 1) + '，核对完毕。' }).waitFor();
        expect(await replies(p).count()).toBe(1);
        expect(await p.locator('article[data-role="user"]').innerText()).toContain(project ? '项目记录示例' : '个人记录示例');
        const reads = f.log.slice(before).filter(r => r.url.includes('/conversations/' + id));
        expect(reads.length).toBeGreaterThan(0);
        for (const r of reads) {
          const params = new URL(r.url, f.origin).searchParams;
          expect(params.get('spaceKind')).toBe(space);
          expect(params.get('projectId')).toBe(project ? 'proj_default' : null);
          expect(params.get('botId')).toBe('bot_cos');
        }
        await capture(p, space + '-reload');
      }
    }
    expect(f.log.filter(r => r.url.endsWith('/events') && r.url.includes('/runs/'))).toHaveLength(2);
  } finally { await f.close(); }
}, 60000);

it.each([false, true])('E06b refusal preserves the same draft and reports exact HTTP once, turn=%s', async turn => {
  const options: Scenario = {};
  const f = await fixture(options);
  try {
    const page = await f.open();
    await profile(page);
    await bind(page, 'conn-byos-grok', 'grok-4.7');
    await newChat(page);
    if (turn) {
      await send(page, '首轮示例');
      await complete(page, f, 1);
    }
    for (const [status, code, details, hint] of [
      [429, 'ERR_QUOTA_BLOCKED', { decision: { humanReason: '本窗口配额已用尽' } }, '本窗口配额已用尽'],
      [429, 'ERR_QUOTA_BLOCKED', { reason: 'serial_3p_bucket_busy' }, '3p 正忙'],
      [503, 'ERR_CIRCUIT_BREAKER_OPEN', { explicitDowngradeNotice: '请稍后重试' }, '请稍后重试'],
      [422, 'CAPABILITY_UNSUPPORTED', null, '当前连接或模型不可用'],
      [403, 'FORBIDDEN', null, '权限不足'],
      [409, 'REVISION_CONFLICT', null, '版本冲突'],
    ] as const) {
      options.intercept = (record, response) => {
        if (!isWrite(record)) return false;
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({
          ok: false, status: 422, code, message: code,
          error: { code, message: code, httpStatus: 422, ...(details && { details: { upstreamCode: code, ...details, secret: 'private-sentinel' } }) },
        }));
        return true;
      };
      const previous = f.writes().length;
      const draft = '演示草稿 ' + previous;
      await send(page, draft);
      const alert = page.getByRole('alert').filter({ hasText: hint });
      await alert.waitFor();
      const text = await alert.innerText();
      expect(text).toContain('HTTP ' + status);
      expect(text.split(code)).toHaveLength(2);
      expect(text).not.toMatch(/[{}]|private-sentinel/);
      expect(await area(page).inputValue()).toBe(draft);
      expect(f.writes()).toHaveLength(previous + 1);
      expect(f.writes().at(-1)?.url.endsWith('/turns')).toBe(turn);
      expect(await page.locator('article[data-role="user"]').count()).toBe(Number(turn));
      if (!turn && (status === 429 || status === 503)) await capture(page, 'rejected-' + status);
      if (!turn && hint === '本窗口配额已用尽') await capture(page, 'rejected');
    }
    expect(f.spawns()).toBe(Number(turn));
  } finally { await f.close(); }
}, 50000);

async function reopen(page: Page) {
  await profile(page);
  await recent(page).locator('option').nth(1).waitFor({ state: 'attached' });
  await recent(page).selectOption({ index: 1 });
  await area(page).waitFor();
}

it.each([false, true])('E06b cold Grok waits for explicit retry, turn=%s', async turn => {
  const grok = barrier();
  const f = await fixture({ grok: grok.wait });
  const timer = setTimeout(grok.release, 9000);
  try {
    const page = await f.open();
    await profile(page);
    if (turn) {
      await bind(page, 'conn-byos-agy', 'claude-opus-5-5');
      await newChat(page);
      await send(page, '第一轮示例');
      await complete(page, f, 1);
      await profile(page);
    }
    const modelRevision = await bind(page, 'conn-byos-grok', 'grok-4.7');
    if (turn) {
      await recent(page).selectOption({ index: 1 });
      await replies(page).first().waitFor();
    } else await newChat(page);
    const before = f.writes().length;
    const draft = '检查冷启动';
    await send(page, draft);
    await page.getByRole('alert').filter({ hasText: 'Grok 配额采集中' }).waitFor();
    expect(await area(page).inputValue()).toBe(draft);
    expect(await button(page, '发送').isEnabled()).toBe(true);
    expect(f.writes()).toHaveLength(before);
    expect(f.spawns()).toBe(before);
    await grok.wait;
    await expect.poll(async () => {
      const response = await fetch(f.origin + '/api/plane1/quota');
      return (await response.json()).snapshot.buckets.some((b: { sourceCli: string }) => b.sourceCli === 'grok');
    }).toBe(true);
    expect(f.writes()).toHaveLength(before);
    await button(page, '发送').click();
    await complete(page, f, before + 1);
    expect(f.writes()).toHaveLength(before + 1);
    expect(f.writes().at(-1)?.body.modelRevision).toBe(modelRevision);
    expect(f.spawns()).toBe(before + 1);
  } finally { clearTimeout(timer); grok.release(); await f.close(); }
}, 30000);

it('E06b direct cold control aborts before commit, status is unknown for the original operation', async () => {
  const grok = barrier();
  const f = await fixture({ grok: grok.wait });
  const timer = setTimeout(grok.release, 9000);
  try {
    const page = await f.open();
    await profile(page);
    const modelRevision = await bind(page, 'conn-byos-grok', 'grok-4.7');
    const start = performance.now();
    const quota = await (await fetch(f.origin + '/api/plane1/quota')).json();
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(50);
    expect(quota.quotaRefresh.refreshing).toBe(true);
    const operationId = crypto.randomUUID();
    const base = f.origin + '/api/plane1/ip01/wb30';
    const ctrl = new AbortController();
    const deadline = setTimeout(() => ctrl.abort(), 5000);
    try {
      await expect(fetch(base + '/conversations', {
        method: 'POST', signal: ctrl.signal, body: JSON.stringify({ operationId, space: { kind: 'personal' },
          expectedRevision: null, expectedPolicyEpoch: 1, botId: 'bot_cos', modelRevision, draftId: crypto.randomUUID(),
          firstMessage: { text: '对照', attachmentIds: [], quoteRefs: [] } }),
      })).rejects.toMatchObject({ name: 'AbortError' });
    } finally { clearTimeout(deadline); }
    await grok.wait;
    const res = await fetch(base + '/operations/' + operationId);
    expect(res.status).toBe(200);
    expect((await res.json()).data.state).toBe('unknown');
    expect(f.spawns()).toBe(0);
  } finally { clearTimeout(timer); grok.release(); await f.close(); }
}, 30000);

it.each([1, 2])('E07b follows user B when assistant %i completes first', async first => {
  const f = await fixture({});
  try {
    const page = await f.open();
    await profile(page);
    await bind(page, 'conn-byos-grok', 'grok-4.7');
    await newChat(page);
    await send(page, '轮次甲');
    await replies(page).filter({ hasText: prefix(1) }).waitFor();
    await send(page, '轮次乙');
    const b = replies(page).filter({ hasText: prefix(2) });
    await b.waitFor();
    const streams = () => f.log.filter(r => r.url.includes('/runs/') && r.url.endsWith('/events'));
    expect(streams()).toHaveLength(2);
    const lastUrl = streams()[1]!.url;
    f.release(first);
    await replies(page).filter({ hasText: prefix(first) + '，核对完毕。' }).locator('button').first()
      .waitFor({ state: 'attached', timeout: 9000 });
    await reopen(page);
    await b.waitFor();
    if (first === 1) {
      await b.getByText('正在回复…').waitFor();
      expect(streams().at(-1)?.url).toBe(lastUrl);
    } else expect(streams()).toHaveLength(2);
    f.release(3 - first);
    await expect.poll(async () => replies(page).filter({ hasText: '核对完毕' }).count(), { timeout: 10000 }).toBe(2);
    await expect.poll(async () => replies(page).locator('[aria-label="消息操作"]').count()).toBe(2);
    const reads = () => f.log.filter(r => /\/(events|usage\?|conversations\/)/.test(r.url)).length;
    const before = reads();
    await page.waitForTimeout(8200);
    expect(reads()).toBe(before);
    await profile(page);
    await button(page, '查看调用明细').click();
    expect(await page.getByRole('dialog').getByText(/缓存命中/).count()).toBe(2);
    await page.keyboard.press('Escape');
    await recent(page).selectOption({ index: 1 });
    await send(page, '轮次丙');
    await complete(page, f, 3);
    expect(f.writes().map(r => r.body.expectedRevision)).toEqual([null, 'rev-1', 'rev-4']);
  } finally { await f.close(); }
}, 45000);

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  return true;
}

it('E06a shows a failed collector without leaking the raw diagnostic', async () => {
  const f = await fixture({ failure: 'grok' });
  try {
    const page = await f.open();
    await page.getByTestId('byos-status-capsule').click();
    const menu = page.getByTestId('byos-status-popover');
    expect(await menu.innerText()).toMatch(/Gemini 25%.*Grok 降级.*陈旧/);
    expect(await menu.innerText()).not.toContain('collector-private-sentinel');
  } finally { await f.close(); }
}, 20000);

it('E06b rejects placeholders, wrong Agy family, stale source, hanging probes and target switches', async () => {
  const options: Scenario = {};
  const f = await fixture(options);
  const hold = barrier();
  try {
    const page = await f.open();
    await profile(page);
    await bind(page, 'conn-byos-agy', 'claude-opus-5-5');
    await newChat(page);
    const data = await (await fetch(f.origin + '/api/plane1/quota')).json();
    const gemini = data.snapshot.buckets.filter((b: { providerFamily: string }) => b.providerFamily === 'gemini');
    expect(gemini.length).toBeGreaterThan(0);
    for (const [n, body] of [
      { ...data, snapshot: undefined },
      { ...data, snapshot: { buckets: gemini } },
      { ...data, quotaRefresh: undefined },
      { ...data, quotaRefresh: { ...data.quotaRefresh, collectorErrors: { agy: 'private' } } },
      null,
    ].entries()) {
      options.intercept = async (r, res) => {
        if (r.url !== '/api/plane1/quota') return false;
        if (!body) await hold.wait;
        return json(res, 200, body);
      };
      const draft = '检查来源 ' + n;
      await send(page, draft);
      await page.getByRole('alert').filter({ hasText: '配额待核实' }).waitFor();
      expect(await area(page).inputValue()).toBe(draft);
      expect(await button(page, '发送').isEnabled()).toBe(true);
      expect(f.writes()).toHaveLength(0);
    }
    const started = barrier();
    options.intercept = async (r, res) => {
      if (r.url !== '/api/plane1/quota') return false;
      started.release();
      await hold.wait;
      return json(res, 200, data);
    };
    await send(page, '目标变更示例');
    await started.wait;
    await button(page, '查看全部 Bot').click();
    hold.release();
    await page.getByRole('button', { name: /^查看 .+ 概览$/ }).first().waitFor();
    expect(f.writes()).toHaveLength(0);
    expect(f.spawns()).toBe(0);
  } finally { hold.release(); await f.close(); }
}, 30000);

it.each([false, true])('E06b a lost committed response stays locked until verification, turn=%s', async turn => {
  const options: Scenario = {};
  const f = await fixture(options);
  try {
    const page = await f.open(true);
    await profile(page);
    await bind(page, 'conn-byos-grok', 'grok-4.7');
    await newChat(page);
    if (turn) {
      await send(page, '首轮测试');
      await complete(page, f, 1);
    }
    await send(page, '核实落库');
    const check = button(page, '检查对话记录');
    await check.waitFor();
    const { operationId } = f.writes().at(-1)!.body;
    expect(operationId).toBeTruthy();
    f.release(Number(turn) + 1);
    const op = '/operations/' + operationId;
    for (const state of ['unknown', 'pending', 'error']) {
      options.intercept = (r, res) => r.url.endsWith(op) && (state === 'error'
        ? json(res, 503, { ok: false, code: 'HTTP_ERROR' })
        : json(res, 200, { ok: true, data: { operationId, state } }));
      await Promise.all([page.waitForResponse(r => r.url().endsWith(op)), check.click()]);
      expect(await button(page, '发送').isDisabled()).toBe(true);
      expect(await area(page).inputValue()).toBe('核实落库');
    }
    options.intercept = undefined;
    await check.click();
    await check.waitFor({ state: 'hidden' });
    await page.locator('article[data-role="user"]').filter({ hasText: '核实落库' }).waitFor();
    expect(f.writes()).toHaveLength(Number(turn) + 1);
    expect(f.spawns()).toBe(Number(turn) + 1);
  } finally { await f.close(); }
}, 30000);

it('E07a keeps missing cache distinct from zero, rejects bad scoped links and never falls back', async () => {
  const options: Scenario = {};
  const f = await fixture(options);
  try {
    const page = await f.open();
    await profile(page);
    await bind(page, 'conn-byos-grok', 'grok-4.7');
    await newChat(page);
    await send(page, '台账示例');
    await complete(page, f, 1);
    const usage = f.log.find(r => r.url.includes('/usage?') && r.url.includes('space=personal'))!;
    const ledger = await (await fetch(f.origin + usage.url)).json();
    const row = ledger.data.entries[0];
    expect(row.cachedInputTokens).toBe(7);
    const rows = [7, 0, null, undefined].map((cachedInputTokens, i) => ({
      ...row, cachedInputTokens, costCents: i === 1 ? 0 : null, currency: 'CNY',
      requestId: 'request_' + i, conversationId: i === 3 ? null : row.conversationId,
    }));
    options.intercept = (r, res) => r.url.includes('/usage?') &&
      json(res, 200, { ...ledger, data: { ...ledger.data, entries: rows } });
    await profile(page);
    await button(page, '查看调用明细').click();
    const dialog = page.getByRole('dialog');
    for (const [i, suffix] of ['7 Tokens', '0 Tokens', '待核实', '待核实'].entries()) {
      const item = dialog.getByText(new RegExp('请求 request_' + i));
      await item.waitFor();
      expect(await item.innerText()).toContain('缓存命中 ' + suffix);
    }
    expect(await dialog.innerText()).toMatch(/0\.00/);
    await page.keyboard.press('Escape');
    expect(await recent(page).locator('option').count()).toBe(2);
    const endpoint = '/conversations/' + row.conversationId;
    const original = await (await fetch(f.origin + '/api/plane1/ip01/wb30' + endpoint)).json();
    for (const fault of ['bot', 'space', 'mismatch', 'denied', 'missing']) {
      const start = f.log.length;
      options.intercept = (r, res) => {
        if (!r.url.includes(endpoint)) return false;
        if (fault === 'denied' || fault === 'missing') return json(res, fault === 'denied' ? 403 : 404, { ok: false });
        const data = { ...original.data, messages: original.data.messages.map((m: object) => ({ ...m, requestId: 'request_0' })) };
        if (fault === 'bot') data.botId = 'wrong';
        if (fault === 'space') data.space = { kind: 'project', projectId: 'proj_default' };
        return json(res, 200, fault === 'mismatch' ? original : { ...original, data });
      };
      await Promise.all([page.waitForResponse(r => r.url().includes(endpoint)), recent(page).selectOption({ index: 1 })]);
      await page.getByText('对话不可用，请核实权限和空间。', { exact: true }).waitFor();
      expect(f.log.slice(start).filter(r => r.url.includes(endpoint))).toHaveLength(1);
      expect(await recent(page).isVisible()).toBe(true);
    }
  } finally { await f.close(); }
}, 35000);

it.each(['missing', 'empty', 'unavailable', 'currency'])('E06 compatible descriptors %s never invent a route', async mode => {
  const options: Scenario = { live: mode !== 'missing' };
  const f = await fixture(options);
  try {
    const endpoint = '/api/plane1/ip01/wb30/bots/bot_cos/model?space=project&projectId=proj_default';
    const model = await (await fetch(f.origin + endpoint)).json();
    const descriptors = model.data.availableConnections;
    if (mode === 'missing') {
      expect(descriptors.map((c: { connectionId: string }) => c.connectionId)).toEqual(['conn-offline-stub']);
      delete model.data.availableConnections;
    } else if (mode === 'empty') model.data.availableConnections = [];
    else {
      const grok = descriptors.find((c: { connectionId: string }) => c.connectionId === 'conn-byos-grok');
      if (mode === 'currency') grok.supportedCurrencies = ['USD'];
      else grok.status = 'degraded';
    }
    options.intercept = (r, res) => r.url === endpoint && json(res, 200, model);
    const page = await f.open();
    await profile(page);
    await page.getByText('连接方式', { exact: true }).click();
    const grok = page.locator('input[value="conn-byos-grok"]');
    if (mode === 'empty' || mode === 'missing') {
      expect(await grok.count()).toBe(0);
      expect(await page.locator('input[value="conn-offline-stub"]').count()).toBe(1);
    } else {
      await grok.check();
      expect(await button(page, '应用到草稿').isDisabled()).toBe(true);
    }
    expect(f.log.some(r => r.method === 'PATCH')).toBe(false);
  } finally { await f.close(); }
}, 20000);

it.each(['offline', 'revoked', 'eof', 'poll'])('E07 cleans streams without stop or resubmit on %s', async mode => {
  const closed = barrier();
  const options: Scenario = {};
  const f = await fixture(options);
  try {
    const page = await f.open();
    await profile(page);
    await bind(page, 'conn-byos-grok', 'grok-4.7');
    await newChat(page);
    options.intercept = (r, res) => {
      if (!r.url.endsWith('/events') || !r.url.includes('/runs/')) return false;
      res.on('close', closed.release);
      if (mode === 'revoked') return json(res, 409, { error: { code: 'ACCESS_LOST' } });
      if (mode === 'offline') return false;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      if (mode === 'eof') res.end();
      return true;
    };
    await send(page, '流中断示例');
    if (mode === 'offline') {
      await replies(page).filter({ hasText: prefix(1) }).waitFor();
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await page.locator('[data-runtime-health="disconnected"]').waitFor();
      await closed.wait;
      expect(await replies(page).count()).toBe(0);
    } else if (mode === 'revoked') {
      await page.getByTestId('desktop-plane1-offline-state').waitFor();
      expect(await page.locator('article[data-role]').count()).toBe(0);
    } else {
      if (mode === 'eof') await page.getByText(/运行流中断/).first().waitFor();
      else await expect.poll(() => f.log.some(r => r.url.endsWith('/events'))).toBe(true);
      f.release(1);
      await replies(page).filter({ hasText: '核对完毕' }).waitFor({ timeout: 10000 });
      await closed.wait;
    }
    expect(f.writes()).toHaveLength(1);
    expect(f.log.filter(r => r.url.includes('/runs/') && r.url.endsWith('/events'))).toHaveLength(1);
    expect(f.log.some(r => r.url.endsWith('/stop'))).toBe(false);
  } finally { await f.close(); }
}, 25000);

it('E07 stub dispatch never opens a live stream', async () => {
  const f = await fixture({ live: false });
  try {
    const page = await f.open();
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话', exact: true }).click();
    await send(page, '离线示例');
    await page.locator('article[data-role="user"]').waitFor();
    expect(f.spawns()).toBe(0);
    expect(f.log.some(r => r.url.includes('/runs/') && r.url.endsWith('/events'))).toBe(false);
  } finally { await f.close(); }
}, 20000);

it('E07b every run write rejects late running responses after all four terminal states', async () => {
  // Exercise the actual update expressions without exporting private React state from the workbench.
  const { runInNewContext } = await import('node:vm');
  const ts = await import('typescript');
  const file = path.join(root, 'app/cockpit/UnifiedWorkbench.tsx');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const definitions: string[] = [], calls: string[] = [];
  function visit(node: import('typescript').Node) {
    if (ts.isVariableStatement(node) && node.declarationList.declarations.some(d =>
      ['terminal', 'version'].includes(d.name.getText(source)))) definitions.push(node.getText(source));
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'mergeRuns') definitions.push(node.getText(source));
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'mergeRuns') calls.push(node.getText(source));
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(calls).toHaveLength(6); // prefetch, polling, stream, thread, run panel, post-stop
  const runId = 'run-test';
  for (const call of calls) {
    const script = ts.transpileModule([...definitions, call].join('\n'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const apply = (prev: object, data: object) => {
      let next = prev;
      const updates = [[runId, data]];
      runInNewContext(script, {
        updates, results: [...updates, null], turnRunId: runId, streamId: runId, runRef: { runId },
        res: { data }, refreshed: { data }, setWb30Runs(update: (current: object) => object) { next = update(prev); },
      });
      return next;
    };
    const running = { runId, state: 'running', revision: 'run-rev-9' };
    const initial = apply({}, running);
    expect(initial).toEqual({ [runId]: running });
    expect(apply(initial, { ...running, runId: 'other' })).toBe(initial);
    expect(apply(initial, { ...running, revision: 'run-rev-8' })).toBe(initial);
    for (const state of ['completed', 'failed', 'stopped', 'stop_failed']) {
      const end = { runId, state, revision: 'run-rev-10' };
      const final = apply(initial, end);
      expect(final).toEqual({ [runId]: end });
      expect(apply(final, running)).toBe(final);
      expect(apply(final, { ...running, revision: 'run-rev-11' })).toBe(final);
      expect(apply(final, { ...end })).toBe(final);
    }
  }
}, 15000);

it.each(['failed', 'stop_failed', 'stopped', 'completed'])('E07 terminal replay without text shows no invented response (%s)', async state => {
  const options: Scenario = {};
  const f = await fixture(options);
  const replay = barrier();
  try {
    const page = await f.open();
    await profile(page);
    await bind(page, 'conn-byos-grok', 'grok-4.7');
    await newChat(page);
    options.intercept = async (r, res) => {
      const match = /\/runs\/([^/]+)(\/events)?$/.exec(r.url);
      if (!match) return false;
      const runId = match[1];
      if (match[2]) {
        const type = state === 'stop_failed' ? 'run_failed' : 'run_' + state;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('event: ' + type + '\ndata: ' + JSON.stringify({ type, runId, state }) + '\n\n');
        replay.release();
        return true;
      }
      await replay.wait;
      return json(res, 200, { ok: true, data: { runId, state, revision: 'run-rev-2',
        actualExecutionChannel: 'byos_internal_self_use', actualModelVersion: 'grok-4.7' } });
    };
    await send(page, '无正文回放');
    const notice = state === 'completed' ? '尚未取得回复正文' : state === 'stopped' ? '运行已停止' : '运行失败';
    await page.getByRole('status').filter({ hasText: notice }).first().waitFor();
    expect(await replies(page).count()).toBe(0);
    expect(f.writes()).toHaveLength(1);
    expect(f.log.filter(r => r.url.includes('/runs/') && r.url.endsWith('/events'))).toHaveLength(1);
  } finally { replay.release(); await f.close(); }
}, 20000);

const conversationRead = (r: RequestLog) => r.method === 'GET' && /\/conversations\/[^/?]+\?/.test(r.url);
async function quick(page: Page, title: string) {
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox', { name: '搜索会话、Bot 或视图' }).fill(title);
  await page.getByRole('option').filter({ hasText: title }).first().click();
}

it('R1-01 personal drafts and titles stay out of the project after a reload', async () => {
  const f = await fixture({});
  try {
    const page = await f.open();
    await profile(page);
    await bind(page, 'conn-byos-grok', 'grok-4.7');
    await newChat(page);
    await send(page, '个人标题哨兵');
    await complete(page, f, 1);
    await page.reload();
    await reopen(page);
    await replies(page).first().waitFor();
    await area(page).fill('个人草稿哨兵');
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '项目', exact: true }).click();
    for (const name of ['工作动态', '搜索记录']) {
      await button(page, name).click();
      await page.locator('#detail').waitFor();
      expect(await page.locator('#detail').innerText()).not.toMatch(/个人(标题|草稿)哨兵/);
      await page.keyboard.press('Escape');
      await page.locator('#detail').waitFor({ state: 'hidden' });
    }
    expect(await area(page).inputValue()).toBe('');
    await send(page, '项目新消息');
    await expect.poll(() => f.writes().length).toBe(2);
    expect(f.writes()[1]!.url).toMatch(/\/conversations$/);
    expect(f.writes()[1]!.body.space).toEqual({ kind: 'project', projectId: 'proj_default' });
    await expect.poll(() => f.spawns()).toBe(2);
    f.release(2);
    await reopen(page);
    expect(await area(page).inputValue()).toBe('个人草稿哨兵');
  } finally { await f.close(); }
}, 35000);

it.each([403, 404])('R1-02 cached personal and cold project links require exactly one scoped read on %i', async status => {
  const options: Scenario = {};
  const f = await fixture(options);
  try {
    const page = await f.open();
    await profile(page);
    await bind(page, 'conn-byos-grok', 'grok-4.7');
    await newChat(page);
    await send(page, '个人授权示例');
    await complete(page, f, 1);
    await pickSpace(page);
    await send(page, '项目授权示例');
    await complete(page, f, 2);
    await profile(page);
    for (const project of [false, true]) {
      if (project) {
        options.intercept = undefined;
        await page.reload();
        await page.locator('.wb30-workbench').waitFor();
        await profile(page);
      }
      const title = project ? '项目授权示例' : '个人授权示例';
      const start = f.log.length;
      options.intercept = (r, res) => r.url.includes('/conversations/') && json(res, status, { ok: false });
      await quick(page, title);
      await page.getByText('对话不可用，请核实权限和空间。', { exact: true }).waitFor();
      expect(await recent(page).isVisible()).toBe(true);
      const reads = f.log.slice(start).filter(r => r.url.includes('/conversations/'));
      expect(reads).toHaveLength(1);
      const params = new URL(reads[0]!.url, f.origin).searchParams;
      expect(params.get('botId')).toBe('bot_cos');
      expect(params.get('spaceKind')).toBe(project ? 'project' : 'personal');
      expect(params.get('projectId')).toBe(project ? 'proj_default' : null);
      await expectHiddenThread(page, title);
    }
  } finally { await f.close(); }
}, 40000);

it.each([[false, false], [true, false], [false, true]])(
  'R1-04 committed but unread remains recoverable without another POST, turn=%s late=%s', async (turn, late) => {
  const options: Scenario = {};
  const f = await fixture(options);
  try {
    const page = await f.open(true);
    await profile(page);
    await bind(page, 'conn-byos-grok', 'grok-4.7');
    await newChat(page);
    if (turn) {
      await send(page, '已确认首轮');
      await complete(page, f, 1);
    }
    const before = f.writes().length;
    await send(page, '核实落库');
    await button(page, '检查对话记录').waitFor();
    let rejected = false;
    options.intercept = (r, res) => conversationRead(r) && !rejected && (rejected = json(res, 503, { ok: false }));
    await button(page, '检查对话记录').click();
    await page.getByText(/已提交，对话待读取/).first().waitFor();
    expect(await page.getByText(/已同步对话记录/).count()).toBe(0);
    await expect.poll(() => rejected).toBe(true);
    const url = f.log.filter(conversationRead).at(-1)!.url;
    if (late) {
      await button(page, '重新读取').click();
      await page.locator('article[data-role="user"]').filter({ hasText: '核实落库' }).waitFor();
      await page.getByText(/回复待核实/).first().waitFor();
    }
    f.release(before + 1);
    // Wait for the isolated service to persist the assistant before testing the next UI read.
    await expect.poll(async () => {
      const result = await (await fetch(f.origin + url)).json();
      return result.data.messages.filter((m: { role: string }) => m.role === 'assistant').length;
    }).toBe(before + 1);
    const start = f.log.length;
    await button(page, '重新读取').click();
    await page.locator('article[data-role="user"]').filter({ hasText: '核实落库' }).waitFor();
    await replies(page).filter({ hasText: prefix(before + 1) + '，核对完毕。' }).waitFor();
    expect(await page.getByText(/已提交，对话待读取|回复待核实/).count()).toBe(0);
    const reads = f.log.slice(start).filter(conversationRead);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(r => r.url.includes('spaceKind=personal') && r.url.includes('botId=bot_cos'))).toBe(true);
    expect(f.writes()).toHaveLength(before + 1);
  } finally { await f.close(); }
}, 30000);

it.each(['503', 'late', 'missing'])('R1-03 terminal read recovery follows the newest applied reply (%s)', async fault => {
  const options: Scenario = {};
  const f = await fixture(options);
  const release = barrier(), started = barrier(), delivered = barrier();
  try {
    const page = await f.open();
    await profile(page);
    await bind(page, 'conn-byos-grok', 'grok-4.7');
    await newChat(page);
    await send(page, '终态重读示例');
    await replies(page).filter({ hasText: prefix(1) }).waitFor();
    const url = f.log.find(conversationRead)!.url;
    const old = await (await fetch(f.origin + url)).json();
    expect(old.data.revision).toBe('rev-1');
    options.intercept = async (r, res) => {
      if (r.url !== url) return false;
      options.intercept = undefined;
      started.release();
      if (fault === 'late') await release.wait;
      res.on('finish', delivered.release);
      return fault === '503' ? json(res, 503, { ok: false }) : json(res, 200, old);
    };
    f.release(1);
    await started.wait;
    const pending = page.getByText(/回复待核实|尚未取得回复正文/).first();
    if (fault === 'late') {
      await quick(page, '终态重读示例');
      await replies(page).filter({ hasText: '核对完毕' }).waitFor();
      release.release();
      await delivered.wait;
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    } else {
      await pending.waitFor();
      if (fault === '503') await button(page, '重新读取').click();
      else await quick(page, '终态重读示例');
    }
    await replies(page).filter({ hasText: '核对完毕' }).waitFor();
    expect(await pending.count()).toBe(0);
    expect(await replies(page).count()).toBe(1);
    expect(f.writes()).toHaveLength(1);
    expect(f.log.filter(r => r.url.includes('/runs/') && r.url.endsWith('/events'))).toHaveLength(1);
    await send(page, '第二轮');
    await complete(page, f, 2);
    expect(f.writes()[1]!.body.expectedRevision).toBe('rev-2');
  } finally { release.release(); await f.close(); }
}, 30000);

async function expectHiddenThread(page: Page, title: string) {
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox', { name: '搜索会话、Bot 或视图' }).fill(title);
  expect(await page.getByRole('option').filter({ hasText: title }).count()).toBe(0);
  await page.keyboard.press('Escape');
}

const projects = (page: Page) =>
  page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '项目', exact: true }).click();

async function boundChat(f: Awaited<ReturnType<typeof fixture>>, dropReceipt = false) {
  const page = await f.open(dropReceipt);
  await profile(page);
  await bind(page, 'conn-byos-grok', 'grok-4.7');
  await newChat(page);
  return page;
}

it.each([403, 404])('R2 F1 leaving a view cannot suppress %i or revive a denied thread', async status => {
  const options: Scenario = {};
  const f = await fixture(options);
  const delayed = barrier(), deny = barrier(), first = barrier(), second = barrier();
  try {
    const page = await boundChat(f);
    const title = '撤权竞态哨兵';
    await send(page, title);
    await replies(page).filter({ hasText: prefix(1) }).waitFor();
    const url = f.log.find(conversationRead)!.url;
    expect(url).toContain('spaceKind=personal');
    let count = 0;
    options.intercept = async (r, res) => {
      if (r.url !== url) return false;
      if (++count === 1) {
        first.release();
        await delayed.wait;
        return false;
      }
      second.release();
      await deny.wait;
      return json(res, status, { ok: false });
    };
    f.release(1);
    await first.wait;
    await quick(page, title);
    await second.wait;
    await quick(page, '工作概览');
    const overview = page.locator('[aria-current="page"][title="工作概览"]');
    await overview.waitFor();
    const awaitingReply = page.getByText('请先重新读取对话，再继续发送。', { exact: true });
    await awaitingReply.waitFor();
    const denied = page.waitForResponse(r => r.url() === f.origin + url && r.status() === status);
    deny.release();
    await (await denied).finished();
    // A surviving receipt would still pin the pending run to the composer.
    await awaitingReply.waitFor({ state: 'hidden' });
    expect(await page.getByText(title, { exact: true }).count()).toBe(0);
    await expectHiddenThread(page, title);
    const late = page.waitForResponse(r => r.url() === f.origin + url && r.status() === 200);
    delayed.release();
    expect((await (await late).json()).data.revision).toBe('rev-2');
    await expectHiddenThread(page, title);
    expect(await page.getByText(title, { exact: true }).count()).toBe(0);
    expect(count).toBe(2);
    expect(await page.getByText(/对话不可用/).count()).toBe(0);
    expect(await overview.isVisible()).toBe(true);
    expect(f.writes()).toHaveLength(1);
  } finally { delayed.release(); deny.release(); await f.close(); }
}, 25000);

it.each(['success', 'retry', 'superseded'])('R2 F2 project terminal read and concurrent open (%s)', async mode => {
  const options: Scenario = {};
  const f = await fixture(options);
  const held = barrier(), opening = barrier();
  try {
    const page = await boundChat(f);
    await projects(page);
    const title = '项目终态示例';
    let initialReads = 0;
    page.on('requestfinished', req => {
      if (/\/conversations\/[^/?]+\?/.test(req.url())) initialReads++;
    });
    await send(page, title);
    await expect.poll(() => initialReads, { timeout: 8000 }).toBe(2);
    const url = f.log.find(conversationRead)!.url;
    expect(url).toContain('spaceKind=project');
    expect(url).toContain('projectId=proj_default');
    const old = await (await fetch(f.origin + url)).json();
    expect(old.data.revision).toBe('rev-1');
    options.intercept = async (r, res) => {
      if (r.url !== url) return false;
      options.intercept = undefined;
      if (mode === 'retry') return json(res, 503, { ok: false });
      opening.release();
      await held.wait;
      return json(res, 200, old);
    };
    if (mode === 'success') options.intercept = undefined;
    if (mode === 'superseded') {
      await quick(page, title);
      await opening.wait;
    }
    if (mode === 'retry') {
      f.release(1);
      await page.getByText(/回复待核实/).first().waitFor({ timeout: 10000 });
      expect(f.writes()).toHaveLength(1);
    }
    const [fresh] = await Promise.all([
      page.waitForResponse(r => r.url() === f.origin + url && r.status() === 200, { timeout: 12000 }),
      mode === 'retry' ? button(page, '重新读取').click() : f.release(1),
    ]);
    expect((await fresh.json()).data.revision).toBe('rev-2');
    expect(f.log.filter(r => r.url.endsWith('/events'))).toHaveLength(0);
    if (mode === 'superseded') {
      held.release();
      await replies(page).filter({ hasText: '核对完毕' }).waitFor();
      expect(await page.getByText(/对话不可用/).count()).toBe(0);
    } else {
      expect(await button(page, '工作动态').isVisible()).toBe(true);
    }
    const posted = page.waitForResponse(r => r.url().endsWith('/turns') && r.request().method() === 'POST');
    await send(page, '项目续轮');
    expect((await posted).status()).toBe(201);
    expect(f.writes()).toHaveLength(2);
    expect(f.writes()[1]!.body.expectedRevision).toBe('rev-2');
    f.release(2);
  } finally { held.release(); await f.close(); }
}, 30000);

it('R2 F3 committed project turn survives a scoped 404 and retries only the original read', async () => {
  const options: Scenario = {};
  const f = await fixture(options);
  try {
    const page = await boundChat(f, true);
    await pickSpace(page);
    await send(page, '项目已确认首轮');
    await complete(page, f, 1);
    const url = f.log.find(conversationRead)!.url;
    expect(url).toContain('spaceKind=project');
    expect(url).toContain('projectId=proj_default');
    await projects(page);
    await send(page, '核实落库');
    await button(page, '检查对话记录').waitFor();
    expect(f.writes()[1]!.url).toMatch(/\/turns$/);
    f.release(2);
    await expect.poll(async () => (await (await fetch(f.origin + url)).json()).data.revision).toBe('rev-4');
    options.intercept = (r, res) => {
      if (r.url !== url) return false;
      options.intercept = undefined;
      return json(res, 404, { ok: false });
    };
    const denied = page.waitForResponse(r => r.url() === f.origin + url && r.status() === 404);
    await button(page, '检查对话记录').click();
    await (await denied).finished();
    await page.locator('.wb30-composer button:enabled').filter({ hasText: '重新读取' }).waitFor();
    expect(await page.getByText(/已提交，对话待读取/).first().isVisible()).toBe(true);
    expect(await page.getByText(/项目已确认首轮|已同步对话记录/).count()).toBe(0);
    expect(await button(page, '发送').isEnabled()).toBe(false);
    expect(f.writes()).toHaveLength(2);
    const start = f.log.length;
    await button(page, '重新读取').click();
    await replies(page).filter({ hasText: prefix(2) + '，核对完毕。' }).waitFor();
    expect(f.log.slice(start).filter(conversationRead).map(r => r.url)).toEqual([url]);
    expect(await page.getByText(/已提交，对话待读取/).count()).toBe(0);
    expect(f.writes()).toHaveLength(2);
  } finally { await f.close(); }
}, 30000);
