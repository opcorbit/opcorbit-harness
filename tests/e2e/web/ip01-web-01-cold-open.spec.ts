/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { hostname } from 'node:os';
import path from 'node:path';
import { expect, test, type Page, type Request } from '@playwright/test';
import { Pool } from 'pg';
import {
  IP01_AUDIT_FILE, reconcileIp01HostAudit, type Ip01AuditEvent,
  type Ip01HostAuditExpectation, type Ip01IndependentCallTrace,
} from '../../../packages/plane1-cockpit-runtime/src/ip01-host-audit';
import { ConversationService } from '../../../src/domain/conversations/service';
import { pgUpsertConversation } from '../../../src/storage/core-state-pg';

const dbUrl = process.env.OPCORBIT_WEB01_TEST_DATABASE_URL;
const repo = path.resolve(__dirname, '../../..');
const notice = '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';
const api = '/api/plane1/';
const business = /\/api\/plane1\/(bots|worktrees|messages|decisions|quota)(?:[/?]|$)/;
const owner = 'web01-owner';
const reviewer = 'web01-reviewer';
const secondReviewer = 'web01-reviewer-two';
const otherReviewer = 'web01-other';
const project = 'web01-project';
const tenant = 'web01-tenant';
const deployment = 'web01-test-deployment';

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const address = socket.address();
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  if (!address || typeof address === 'string') throw new Error('Missing loopback port');
  return address.port;
}

function rawGet(port: string, route: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path: route, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject).end();
  });
}

async function configureReport(pool: Pool, id: string, assignee: string) {
  const bytes = Buffer.from('Synthetic IP01 browser fixture');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const session = `session-${id}`;
  const opportunity = `opp-${id}`;
  const release = `release-${id}`;
  const original = `original-${id}`;
  await pool.query(`INSERT INTO sessions (id, tenant_id, user_id, device_id, device_type, expires_at)
    VALUES ($1,$2,$3,'web01-device','mac_web',now()+interval '1 hour')`, [session, tenant, owner]);
  await pool.query(`INSERT INTO opportunities (id, tenant_id, project_id, code_name, title)
    VALUES ($1,$2,$3,$1,'Synthetic')`, [opportunity, tenant, project]);
  await pool.query(`INSERT INTO releases (id, tenant_id, project_id, opportunity_id, service_name, required_inputs,
    deliverable_scope, three_field_value_digest, approver_user_id, reviewer_user_id, purpose, evidence_version, policy_epoch, expires_at)
    VALUES ($1,$2,$3,$4,'test','[]','internal',$5,$6,$7,'review',1,1,now()+interval '1 hour')`,
  [release, tenant, project, opportunity, digest, owner, assignee]);
  await pool.query(`INSERT INTO artifacts (id, tenant_id, project_id, opportunity_id, release_id, artifact_kind,
    sha256_digest, byte_length, evidence_version, policy_epoch, session_id, content_base64)
    VALUES ($1,$2,$3,$4,$5,'internal',$6,$7,1,1,$8,$9)`,
  [original, tenant, project, opportunity, release, digest, bytes.length, session, bytes.toString('base64')]);
  await pool.query(`INSERT INTO ip01_internal_report_versions
    (tenant_id, project_id, report_id, version, original_ref, sha256, t4_decision_id, author_actor_id, rv1_actor_id, rv2_actor_id)
    VALUES ($1,$2,$3,1,$4,$5,$3,$6,$7,$8)`, [tenant, project, id, original, digest, owner, assignee, secondReviewer]);
  await pool.query(`INSERT INTO ip01_report_origins
    (tenant_id, project_id, report_id, version, card_id, original_ref, sha256, author_actor_id, bot_id, conversation_id, message_id)
    VALUES ($1,$2,$3,1,$3,$4,$5,$6,'bot_cos','synthetic-conversation','synthetic-message')`,
  [tenant, project, id, original, digest, owner]);
}

function watch(page: Page) {
  const requests: string[] = [];
  const timeline: string[] = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith(api)) {
      requests.push(url.pathname);
      timeline.push(`request:${url.pathname}`);
    }
  });
  page.on('response', (res) => {
    const url = new URL(res.url());
    if (url.pathname.startsWith(api)) timeline.push(`response:${url.pathname}:${res.status()}`);
  });
  return { requests, timeline };
}

test.describe('IP01 Step 01 · formal Web /cockpit', () => {
  test.skip(!dbUrl, 'OPCORBIT_WEB01_TEST_DATABASE_URL must point to a disposable loopback PostgreSQL 18 test server');
  test.setTimeout(90_000);
  const children: ChildProcess[] = [];
  let scratch: string;
  let database: string;
  let admin: Pool;
  let app: Pool;
  let root: string;
  let launchEnv: NodeJS.ProcessEnv;
  let web: string;
  let ownerSession: string;
  let reviewerSession: string;
  let previousPath: string | undefined;
  let trapLog: string;
  const outbound: string[] = [];
  let observerLog: string;
  let runtimeNetworkLog: string;
  let moduleLog: string;
  let inFlightLog: string;
  let primaryRuntime: ChildProcess;
  const readEmissions = async () => (await readFile(observerLog, 'utf8')).trimEnd().split('\n')
    .map((line): Ip01AuditEvent => JSON.parse(line));
  const netEvents = channel('undici:request:create');
  const observeNetwork = (data: unknown) => {
    const origin = (data as { request?: { origin?: string } }).request?.origin;
    if (origin && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname)) outbound.push(origin);
  };

  async function openObservation() {
    const [cli, network] = await Promise.all([readFile(trapLog, 'utf8'), readFile(runtimeNetworkLog, 'utf8')]);
    return { cli, network };
  }

  async function sealObservation(
    opened: Awaited<ReturnType<typeof openObservation>>,
    attemptId: string,
  ): Promise<Ip01IndependentCallTrace> {
    const closed = await openObservation();
    const complete = closed.cli.startsWith(opened.cli) && closed.network.startsWith(opened.network);
    const changes = (before: string, after: string) => after.slice(before.length).split('\n').filter(Boolean);
    const cli = changes(opened.cli, closed.cli);
    const network = changes(opened.network, closed.network);
    return { attemptId, complete, calls: [
      ...cli.map((channel, index) => ({ channel, callId: `cli-${index + 1}` })),
      ...network.map((_, index) => ({ channel: 'undici', callId: `network-${index + 1}` })),
    ] };
  }

  async function stopChild(child: ChildProcess) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill();
    await exited;
  }

  async function startNext(env: Record<string, string>) {
    const port = await freePort();
    const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
      cwd: repo, stdio: 'ignore',
      env: { PATH: process.env.PATH, NEXT_TELEMETRY_DISABLED: '1', NODE_ENV: 'production',
        OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT: '1', OPCORBIT_IP01_PREVIEW: '1',
        PLANE1_RUNTIME_URL: launchEnv.PLANE1_RUNTIME_URL, PLANE1_SESSION_TOKEN: ownerSession, ...env },
    });
    children.push(server);
    const url = `http://127.0.0.1:${port}`;
    await expect.poll(async () => {
      if (server.exitCode !== null) throw new Error(`Next exited with ${server.exitCode}`);
      return fetch(`${url}/cockpit`).then((res) => { void res.body?.cancel(); return res.status; }).catch(() => 0);
    }, { timeout: 20_000 }).toBe(
      env.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT === '0' || env.OPCORBIT_BUILD_PROFILE === 'commercial' ? 404 : 200,
    );
    return url;
  }

  async function startRuntime(env: NodeJS.ProcessEnv, state: string, observe = false) {
    const upstream = env.PLANE1_RUNTIME_URL;
    const entry = path.join(scratch, 'launch.mjs');
    const launcher = path.join(repo, 'packages/plane1-cockpit-runtime/scripts/start-host.ts');
    const proc = spawn(process.execPath, ['--import', 'tsx', entry, launcher], {
      cwd: repo, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LD_PRELOAD: process.env.LD_PRELOAD,
        WEB01_CLI_TRACE: trapLog, WEB01_NETWORK_TRACE: runtimeNetworkLog,
        WEB01_EVENT_TRACE: observe ? observerLog : '', WEB01_MODULE_TRACE: observe ? moduleLog : '',
        WEB01_IN_FLIGHT_TRACE: inFlightLog, ...env },
    });
    children.push(proc);
    await expect.poll(async () => {
      if (proc.exitCode !== null) throw new Error(`IP01 runtime exited with ${proc.exitCode}`);
      try {
        const response = await fetch(`${upstream}${api}health`);
        return (await response.json()).ip01?.state;
      } catch {
        return undefined;
      }
    }, { timeout: 20_000 }).toBe(state);
    return proc;
  }

  test.beforeAll(async () => {
    const url = new URL(dbUrl!);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' || url.search || url.hash) {
      throw new Error('The IP01 test database must be loopback PostgreSQL without URL options');
    }
    scratch = await mkdtemp(path.join(repo, '.ip01-web01-e2e-'));
    root = path.join(scratch, 'runtime');
    const trapDir = path.join(scratch, 'cli-traps');
    await mkdir(root);
    await mkdir(trapDir);
    trapLog = path.join(scratch, 'cli-calls');
    observerLog = path.join(scratch, 'emitted.jsonl');
    runtimeNetworkLog = path.join(scratch, 'runtime-network');
    moduleLog = path.join(scratch, 'modules.log');
    inFlightLog = path.join(scratch, 'body-read.log');
    await writeFile(inFlightLog, '');
    await writeFile(trapLog, '');
    await writeFile(runtimeNetworkLog, '');
    await writeFile(path.join(scratch, 'launch.mjs'), `
import { appendFileSync } from 'node:fs';
import { channel } from 'node:diagnostics_channel';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { IncomingMessage } from 'node:http';
const bodyReader = IncomingMessage.prototype[Symbol.asyncIterator];
IncomingMessage.prototype[Symbol.asyncIterator] = function () {
  if (this.headers['x-web01-await-test-body'] === '1') {
    appendFileSync(process.env.WEB01_IN_FLIGHT_TRACE, 'reading\\n');
  }
  return bodyReader.call(this);
};
const moduleTrace = process.env.WEB01_MODULE_TRACE;
if (moduleTrace) registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved.url.includes('/packages/')) appendFileSync(moduleTrace, resolved.url.split('?')[0] + '\\n');
    return resolved;
  },
});
const { startIp01Host } = await import(pathToFileURL(process.argv[2]).href);
const { WEB01_EVENT_TRACE, WEB01_NETWORK_TRACE } = process.env;
channel('undici:request:create').subscribe(({ request }) => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(request.origin).hostname)) {
    appendFileSync(WEB01_NETWORK_TRACE, 'external request\\n');
  }
});
const observe = WEB01_EVENT_TRACE
  ? (event) => appendFileSync(WEB01_EVENT_TRACE, JSON.stringify(event) + '\\n') : undefined;
const runtime = await startIp01Host(process.env, undefined, observe);
process.on('message', ({ expected, trace, emitted, durableStart }) => {
  const errors = runtime.audit.verifyReconciliation(expected, trace, emitted, durableStart);
  process.send({ errors, status: runtime.status() });
});
process.once('SIGTERM', () => {
  void runtime.stop().finally(() => process.disconnect());
});
`);
    previousPath = process.env.PATH;
    for (const binary of ['agy', 'codex', 'grok', 'claude', 'gemini']) {
      await writeFile(path.join(trapDir, binary), '#!/bin/sh\nprintf "%s\\n" "${0##*/}" >> "$WEB01_CLI_TRACE"\nexit 1\n', { mode: 0o700 });
    }
    process.env.PATH = [trapDir, previousPath].filter(Boolean).join(path.delimiter);
    process.env.WEB01_CLI_TRACE = trapLog;
    expect(() => execFileSync(path.join(trapDir, 'codex'))).toThrow();
    expect((await readFile(trapLog, 'utf8')).trim()).toBe('codex');
    await writeFile(trapLog, '');
    netEvents.subscribe(observeNetwork);

    admin = new Pool({ connectionString: url.href });
    expect(Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num)).toBeGreaterThanOrEqual(180000);
    database = `ip01_web01_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE DATABASE "${database}"`);
    url.pathname = `/${database}`;
    app = new Pool({ connectionString: url.href });
    const migrations = path.join(repo, 'db/migrations');
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
      await app.query(await readFile(path.join(migrations, file), 'utf8'));
    }
    await app.query('INSERT INTO tenants (id, display_name) VALUES ($1,$1)', [tenant]);
    for (const actor of [owner, reviewer, secondReviewer, otherReviewer]) {
      await app.query(`INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids)
        VALUES ($1,$2,$1,'sme_owner',$3)`, [actor, tenant, JSON.stringify([project])]);
    }
    await configureReport(app, 'assigned-browser-fixture', reviewer);
    await configureReport(app, 'unassigned-browser-fixture', otherReviewer);
    const { rows: [pg] } = await app.query<{ identity: string }>(
      "SELECT system_identifier::text || ':' || current_database() AS identity FROM pg_catalog.pg_control_system()",
    );
    if (!pg?.identity) throw new Error('Missing test deployment database identity');
    const port = await freePort();
    const runtimeUrl = `http://127.0.0.1:${port}`;
    await app.query(`CREATE TABLE public.ip01_deployment_nodes
      (deployment_id text, node_id text, host_id text, root_path text, runtime_url text)`);
    await app.query('INSERT INTO public.ip01_deployment_nodes VALUES ($1,$2,$3,$4,$5)',
      [deployment, 'web01-node', hostname(), root, runtimeUrl]);
    ownerSession = randomUUID();
    reviewerSession = randomUUID();
    launchEnv = {
      NODE_ENV: 'test', IP01_ROOT: root, IP01_PG_URL: url.href, IP01_PG: pg.identity, IP01_NODE: 'web01-node',
      IP01_DEPLOYMENT_ID: deployment, IP01_CHANNELS: 'offline-stub', IP01_TENANT_ID: tenant,
      IP01_PROJECT_ID: project, IP01_OWNER_ACTOR_ID: owner, IP01_REVIEWER_TOKENS: JSON.stringify({ [reviewer]: reviewerSession }),
      PLANE1_PORT: String(port), PLANE1_RUNTIME_URL: runtimeUrl, PLANE1_SESSION_TOKEN: ownerSession,
    };
    primaryRuntime = await startRuntime(launchEnv, 'ready', true);
    web = await startNext({});
  });

  test.afterAll(async () => {
    netEvents.unsubscribe(observeNetwork);
    if (previousPath !== undefined) process.env.PATH = previousPath;
    delete process.env.WEB01_CLI_TRACE;
    try {
      await Promise.all(children.map(stopChild));
    } finally {
      await app?.end();
      if (database) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin?.end();
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  });

  test('P1-07 authenticated IP01 subprocess loads no automation daemon modules', async ({ request }) => {
    const response = await request.get(`${web}${api}ip01/handshake`);
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ role: 'owner' });
    const loaded = (await readFile(moduleLog, 'utf8')).trimEnd().split('\n');
    expect(loaded.some((url) => url.endsWith('/plane1-cockpit-runtime/src/server.ts'))).toBe(true);
    expect(loaded.some((url) => url.endsWith('/plane1-cockpit-runtime/src/ip01-preview.ts'))).toBe(true);
    expect(loaded.filter((url) => url.includes('/packages/plane1-automation-daemon/'))).toEqual([]);
    console.log(`[WEB01-ESM] ${new Set(loaded).size} package modules, 0 automation daemon modules`);
  });

  test('P1-01 and P2-01 show M0 while waiting without SSR hints and keep health failures closed', async ({ page }) => {
    const noHint = await startNext({ OPCORBIT_IP01_PREVIEW: '0' });
    const failures = [401, 403, 500, 'malformed', 'disconnect', 'timeout'] as const;
    for (const fault of failures) {
      const { requests } = watch(page);
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      await page.route(`**${api}health`, async (route) => {
        await hold;
        if (fault === 'timeout') return route.abort().catch(() => {});
        if (fault === 'disconnect') return route.abort();
        return route.fulfill({ status: fault === 'malformed' ? 200 : fault, contentType: 'application/json',
          body: fault === 'malformed' ? '{unfinished' : '{"ok":false}' });
      });
      try {
        await page.goto(`${noHint}/cockpit`);
        if (fault === 'timeout') {
          const start = Date.now();
          await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toBeVisible({ timeout: 10000 });
          expect(Date.now() - start).toBeGreaterThan(7000);
        } else {
          await expect(page.getByRole('status')).toContainText('正在核验');
          await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
          release();
          await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toBeVisible();
        }
        await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
        await expect(page.getByRole('button', { name: '重试连接' })).toBeEnabled();
        await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
        expect(requests.filter((url) => business.test(url))).toEqual([]);
      } finally {
        release();
        await page.unroute(`**${api}health`);
      }
    }
  });

  test('P1-01 an incomplete health 200 without an SSR hint keeps the workbench closed', async ({ page }) => {
    const noHint = await startNext({ OPCORBIT_IP01_PREVIEW: '0' });
    const { requests } = watch(page);
    await page.route(`**${api}health`, (route) => route.fulfill({ json: { ok: true, plane: 'plane1' } }));
    await page.goto(`${noHint}/cockpit`);
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toBeVisible();
    await expect(page.getByRole('button', { name: '重试连接' })).toBeEnabled();
    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
    expect(requests).toEqual([`${api}health`]);
  });

  for (const surface of ['Web', 'Desktop'] as const) {
    test(`P1-RI-01 ${surface} only accepts the three frozen health modes`, async ({ page }) => {
      const desktop = surface === 'Desktop';
      let entry: string;
      let runtime: string;
      if (desktop) {
        const port = await freePort();
        const preview = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview',
          '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
          cwd: path.join(repo, 'apps/desktop'), stdio: 'ignore',
        });
        children.push(preview);
        entry = `http://127.0.0.1:${port}`;
        await expect.poll(async () => fetch(entry).then((response) => {
          void response.body?.cancel();
          return response.status;
        }).catch(() => 0), { timeout: 15_000 }).toBe(200);
        runtime = `http://127.0.0.1:${await freePort()}`;
        await page.addInitScript(({ runtime, session }) => {
          const w = window as unknown as Record<string, unknown>;
          w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__ = {
            apiBaseUrl: runtime, executionMode: 'byos_internal_self_use',
          };
          w.__OPCORBIT_PLANE1_HOST_BRIDGE__ = { getSessionToken: () => session };
        }, { runtime, session: ownerSession });
      } else {
        runtime = await startNext({ OPCORBIT_IP01_PREVIEW: '0' });
        entry = `${runtime}/cockpit`;
      }

      const contract = ['byok', 'n1x_vllm', 'byos_internal_self_use'];
      const checked = watch(page);
      const projections = {
        bots: {
          bots: [], engines: [], defaultEngineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
        },
        worktrees: { worktrees: [], repos: [] },
        decisions: { decisions: [] },
        quota: { buckets: [], singleActiveOwnership: { active: false, ownerBotId: null, ownerBotName: null, runId: null } },
        'browser-ops/cockpit-browser-main/preview': {
          sessionId: 'cockpit-browser-main', browserOps: {
            currentUrl: null, pageTitle: 'idle', status: 'idle', screenshotUrl: null, screenshotCapturedAt: null,
            actionTrace: [], pendingIrreversibleAction: null,
          },
        },
      } as const;
      let executionMode: unknown;
      await page.route(`${runtime}${api}**`, (route) => {
        const resource = new URL(route.request().url()).pathname.slice(api.length);
        if (resource !== 'health') {
          const body = projections[resource as keyof typeof projections];
          return body ? route.fulfill({ json: { ok: true, ...body } }) : route.fulfill({ status: 404 });
        }
        return route.fulfill({ json: desktop
          ? { ok: true, executionMode, wiredPackages: [] }
          : { ok: true, plane: 'plane1', executionMode, packagesWired: ['runtime'],
              formalExecutorReady: { byok: false, n1x_vllm: false }, host: '127.0.0.1', port: 4310,
              policyEpoch: 1, controlEpoch: 1, activeRunCount: 0, uptimeMs: 1, serverTime: new Date().toISOString() },
        });
      });

      for (const mode of ['formal_byok', 'formal_n1x_vllm', 'unknown_fixture_mode', '', 42, undefined, ...contract]) {
        await test.step(`health mode ${String(mode)}`, async () => {
          executionMode = mode;
          const before = checked.requests.length;
          await page.goto(entry);
          const shell = page.getByTestId('plane1-cockpit-shell');
          if (typeof mode === 'string' && contract.includes(mode)) {
            await expect(shell).toBeVisible();
            await expect.poll(() => checked.requests.slice(before).some((url) => business.test(url))).toBe(true);
          } else {
            await expect(page.getByRole('button', { name: '重试连接' })).toBeEnabled();
            await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
            await expect(shell).toHaveCount(0);
            expect(checked.requests.slice(before)).toEqual([`${api}health`]);
          }
        });
      }
    });
  }

  test('P1-01 an explicit preview cannot downgrade on an ordinary health 200', async ({ page }) => {
    const { requests } = watch(page);
    await page.route(`**${api}health`, (route) => route.fulfill({ json: {
      ok: true, plane: 'plane1', executionMode: 'byos_internal_self_use',
    } }));
    await page.goto(`${web}/cockpit`);
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toContainText('内部预览状态待核');
    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
    expect(requests).toEqual([`${api}health`]);
  });

  test('P1-02 a reviewer bridge cannot fall back to the proxy owner session on retry', async ({ page }) => {
    const { requests } = watch(page);
    await page.addInitScript((token) => {
      window.__OPCORBIT_PLANE1_HOST_BRIDGE__ = { getSessionToken: () => token };
    }, reviewerSession);
    await page.goto(`${web}/cockpit`);
    await expect(page.getByRole('heading', { name: '内部报告审阅' })).toBeVisible();
    const denied = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
    await page.evaluate(() => {
      window.__OPCORBIT_PLANE1_HOST_BRIDGE__ = { getSessionToken: () => '' };
      window.dispatchEvent(new Event('online'));
    });
    expect((await denied).status()).toBe(401);
    expect((await page.request.get(`${web}${api}ip01/handshake`, {
      headers: { 'x-opcorbit-session-token': '' },
    })).status()).toBe(401);
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toBeVisible();
    const unexpectedOwner = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
    await page.evaluate((ownerToken) => {
      window.__OPCORBIT_PLANE1_HOST_BRIDGE__ = { getSessionToken: () => ownerToken };
    }, ownerSession);
    await page.getByRole('button', { name: '重试连接' }).click();
    expect((await unexpectedOwner).status()).toBe(200);
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toContainText('角色');
    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
    expect(requests.filter((url) => business.test(url))).toEqual([]);
  });

  test('owner waits for both proofs, keeps the notice across views and proves the old default Today is absent', async ({ page }) => {
    const { requests, timeline } = watch(page);
    const start = (await readEmissions()).length;
    const defaultViews: Ip01IndependentCallTrace[] = [];
    const workspaceWindows = new Map<Request, Awaited<ReturnType<typeof openObservation>>>();
    await page.route(`**${api}ip01/view`, async (route) => {
      const request = route.request();
      if (request.postDataJSON()?.view === 'workspace') workspaceWindows.set(request, await openObservation());
      await route.continue();
    });
    page.on('response', async (response) => {
      const opened = workspaceWindows.get(response.request());
      if (!opened || !response.ok()) return;
      const { attemptId } = await response.json();
      defaultViews.push(await sealObservation(opened, attemptId));
    });
    const initialWindow = await openObservation();
    let approveRole!: () => void;
    const releaseRole = new Promise<void>((resolve) => { approveRole = resolve; });
    await page.route(`**${api}ip01/handshake*`, async (route) => {
      await releaseRole;
      await route.continue();
    });
    const handshake = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake`));
    const document = await page.goto(`${web}/cockpit`);
    expect(document?.status()).toBe(200);
    expect((await document!.text()).includes(ownerSession)).toBe(false);
    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    await expect(page.getByRole('status')).toContainText('正在核验');
    await expect.poll(() => requests).toEqual([`${api}health`, `${api}ip01/handshake`]);
    await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
    approveRole();
    const role = await (await handshake).json();
    expect(role).toMatchObject({ role: 'owner', canManage: true, ip01: { deploymentId: deployment, bootGeneration: 1 } });
    const independent: Ip01IndependentCallTrace[] = [await sealObservation(initialWindow, role.attemptId)];
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
    await expect(page.getByTestId('center-stage')).toBeVisible();
    await expect(page.getByText(notice, { exact: true })).toBeVisible();
    for (const pathName of ['bots', 'worktrees', 'messages', 'decisions', 'quota']) expect(requests).toContain(api + pathName);
    const firstBusiness = timeline.findIndex((entry) => entry.startsWith('request:') && business.test(entry));
    const hostVerified = timeline.indexOf(`response:${api}health:200`);
    const roleVerified = timeline.indexOf(`response:${api}ip01/handshake:200`);
    expect(hostVerified).toBeGreaterThanOrEqual(0);
    expect(roleVerified).toBeGreaterThan(hostVerified);
    expect(firstBusiness).toBeGreaterThan(roleVerified);

    // The existing Today subsection is folded under a disclosure, not the default entry.
    await expect(page.getByRole('heading', { name: '今日', exact: true })).toHaveCount(0);
    const todayReport = page.getByRole('heading', { name: '今日只读报告', includeHidden: true });
    await expect(todayReport).toHaveCount(1);
    await expect(todayReport).toBeHidden();

    const plan: Ip01HostAuditExpectation[] = [
      { attemptId: role.attemptId, calls: [], events: [
        { type: 'cold_open_handshake', bootGeneration: 1 }, { type: 'role_verified', role: 'owner', bootGeneration: 1 },
      ] },
    ];
    await expect.poll(() => defaultViews).toHaveLength(1);
    const coldWorkspace = defaultViews[0]!;
    independent.push(coldWorkspace);
    plan.push({ attemptId: coldWorkspace.attemptId, calls: [], events: [{ type: 'view_switched', view: 'workspace' }] });
    let expectedWorkspaceViews = 2;
    const narrowViewport = (page.viewportSize()?.width ?? 1440) < 1024;
    for (const [button, view] of [
      [page.getByTestId('header-toggle-diff-btn'), 'diff'],
      [page.getByTestId('right-drawer-tab-browser'), 'browser'],
      [page.getByTestId('right-drawer-tab-needs_you'), 'needs_you'],
    ] as const) {
      const opened = await openObservation();
      const audited = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/view`) &&
        res.request().postDataJSON()?.view === view);
      await button.click();
      await expect(page.getByText(notice, { exact: true })).toBeVisible();
      const response = await audited;
      expect(response.status()).toBe(200);
      const { attemptId } = await response.json();
      independent.push(await sealObservation(opened, attemptId));
      plan.push({ attemptId, calls: [], events: [{ type: 'view_switched', view }] });
    }
    if (narrowViewport) {
      // On 390px viewports, the open drawer overlays center stage; close it cleanly
      // and reconcile the resulting `view_switched: workspace` audit event before clicking center stage.
      const beforeCloseCount = defaultViews.length;
      await page.getByTestId('right-drawer-close-btn').click();
      await expect.poll(() => defaultViews).toHaveLength(beforeCloseCount + 1);
      const closedDrawerWorkspace = defaultViews[beforeCloseCount]!;
      independent.push(closedDrawerWorkspace);
      plan.push({ attemptId: closedDrawerWorkspace.attemptId, calls: [], events: [{ type: 'view_switched', view: 'workspace' }] });
      expectedWorkspaceViews += 1;
    }
    {
      const opened = await openObservation();
      const audited = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/view`) &&
        res.request().postDataJSON()?.view === 'preview_details');
      await page.getByText('草稿、交办与今日核对', { exact: true }).click();
      await expect(page.getByText(notice, { exact: true })).toBeVisible();
      const response = await audited;
      expect(response.status()).toBe(200);
      const { attemptId } = await response.json();
      independent.push(await sealObservation(opened, attemptId));
      plan.push({ attemptId, calls: [], events: [{ type: 'view_switched', view: 'preview_details' }] });
    }

    const quotaWindow = await openObservation();
    const quota = await page.evaluate(async (prefix) => {
      const res = await fetch(`${prefix}quota?refresh=1`);
      return { status: res.status, data: await res.json() };
    }, api);
    expect(quota).toMatchObject({ status: 200, data: { buckets: [] } });
    independent.push(await sealObservation(quotaWindow, quota.data.attemptId));
    plan.push({ attemptId: quota.data.attemptId, calls: [], events: [{ type: 'refresh_suppressed', phase: 'explicit' }] });

    const rejectedWindow = await openObservation();
    const channelStart = (await readEmissions()).length;
    const rejection = await page.evaluate(async (prefix) => {
      const res = await fetch(`${prefix}turns`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ botId: 'bot_cos', driverId: 'agy', prompt: 'Synthetic refusal control' }),
      });
      return res.status;
    }, api);
    expect(rejection).toBe(422);
    const [group] = (await readEmissions()).slice(channelStart);
    expect(group).toMatchObject({ type: 'group_open', expectedCalls: [], expectedRejections: ['P1_CHANNEL_REJECTED'] });
    independent.push(await sealObservation(rejectedWindow, group!.attemptId));
    plan.push({ attemptId: group!.attemptId, calls: [], events: [
      'group_open', 'rejection_recorded', { type: 'channel_rejected', reason: 'P1_CHANNEL_REJECTED' },
      'observation_closed', 'group_verified',
    ] });

    const ip01OwnerDraft = 'IP01 owner unsent draft across same-role reconnect';
    await page.getByTestId('composer-textarea').fill(ip01OwnerDraft);
    await expect(page.getByTestId('composer-textarea')).toHaveValue(ip01OwnerDraft);

    const reconnectWindow = await openObservation();
    const reconnect = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const reconnected = await (await reconnect).json();
    expect(reconnected).toMatchObject({ role: 'owner' });
    independent.push(await sealObservation(reconnectWindow, reconnected.attemptId));
    plan.push({ attemptId: reconnected.attemptId, calls: [], events: ['reconnect_checked', { type: 'role_verified', role: 'owner' }] });
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
    await expect(page.getByTestId('composer-textarea')).toHaveValue(ip01OwnerDraft);
    await expect(page.getByText(notice, { exact: true })).toBeVisible();

    const raw = await readFile(path.join(root, IP01_AUDIT_FILE), 'utf8');
    const disk = raw.trimEnd().split('\n').map((line): Ip01AuditEvent => JSON.parse(line));
    const emitted = await readEmissions();
    expect(emitted.filter(({ type }) => type === 'refresh_suppressed')).toEqual(
      expect.arrayContaining([expect.objectContaining({ phase: 'startup' }), expect.objectContaining({ phase: 'explicit' })]));
    expect(emitted.slice(start).filter((entry) => entry.type === 'view_switched' && entry.view === 'workspace')).toHaveLength(expectedWorkspaceViews);
    expect(outbound).toEqual([]);
    expect(await readFile(trapLog, 'utf8')).toBe('');
    expect(await readFile(runtimeNetworkLog, 'utf8')).toBe('');
    await expect.poll(() => defaultViews).toHaveLength(expectedWorkspaceViews);
    const reconnectedWorkspace = defaultViews[expectedWorkspaceViews - 1]!;
    independent.push(reconnectedWorkspace);
    plan.push({ attemptId: reconnectedWorkspace.attemptId, calls: [],
      events: [{ type: 'view_switched', view: 'workspace' }] });
    expect(reconcileIp01HostAudit(plan, independent, emitted.slice(start),
      { complete: raw.endsWith('\n'), records: disk.slice(start) })).toEqual([]);
    console.log(`[WEB01-AUDIT] ${independent.length} sealed attempts, ${disk.length - start} durable events, 0 mismatches`);
  });

  test('IP01 auto-detection restricts the reviewer to their own assigned reports', async ({ page }) => {
    const auto = await startNext({ OPCORBIT_IP01_PREVIEW: '0' });
    await page.addInitScript((token) => {
      window.__OPCORBIT_PLANE1_HOST_BRIDGE__ = { getSessionToken: () => token };
    }, reviewerSession);
    const { requests } = watch(page);
    await page.goto(`${auto}/cockpit`);
    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    await expect(page.getByRole('heading', { name: '内部报告审阅' })).toBeVisible();
    const versions = page.getByLabel('报告版本');
    await expect(versions.locator('option', { hasText: 'assigned-browser-fixture v1 · RV1' })
      .filter({ hasNotText: 'unassigned' })).toHaveCount(1);
    await expect(versions.locator('option', { hasText: 'unassigned-browser-fixture' })).toHaveCount(0);
    await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
    expect(requests.filter((url) => business.test(url))).toEqual([]);
  });

  test('invalid credentials and revoked owner fail closed and offer a working retry', async ({ page }) => {
    const { requests } = watch(page);
    const bad = randomUUID();
    let useBadToken = true;
    await page.route(`**${api}ip01/handshake*`, (route) => route.continue(useBadToken
      ? { headers: { ...route.request().headers(), 'x-opcorbit-session-token': bad } } : {}));
    const invalid = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake`));
    await page.goto(`${web}/cockpit`);
    expect((await invalid).status()).toBe(401);
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toContainText('身份或角色核验失败');
    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    expect(requests.filter((url) => business.test(url))).toEqual([]);

    useBadToken = false;
    await app.query('UPDATE users SET active = false WHERE id = $1 AND tenant_id = $2', [owner, tenant]);
    try {
      const revoked = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
      await page.getByRole('button', { name: '重试连接' }).click();
      expect((await revoked).status()).toBe(403);
      await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toContainText('身份或角色核验失败');
      await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
      await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
      expect(requests.filter((url) => business.test(url))).toEqual([]);
    } finally {
      await app.query('UPDATE users SET active = true WHERE id = $1 AND tenant_id = $2', [owner, tenant]);
    }
    await page.getByRole('button', { name: '重试连接' }).click();
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
    await expect(page.getByText(notice, { exact: true })).toBeVisible();
  });

  test('wrong PostgreSQL identity yields read-only diagnosis and proxy 423 with no business reads', async ({ page }) => {
    const wrongRoot = path.join(scratch, 'wrong-db');
    await mkdir(wrongRoot);
    const port = await freePort();
    const upstream = `http://127.0.0.1:${port}`;
    await startRuntime({
      ...launchEnv, IP01_ROOT: wrongRoot, IP01_PG: '1:wrong_db', PLANE1_RUNTIME_URL: upstream, PLANE1_PORT: String(port),
    }, 'readonly_pending_verification');
    const pending = await startNext({ PLANE1_RUNTIME_URL: upstream });
    const { requests } = watch(page);
    await page.goto(`${pending}/cockpit`);
    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    await expect(page.getByRole('heading', { name: '只读待核' })).toBeVisible();
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toContainText('wrong_pg_identity');
    await expect(page.getByRole('link', { name: '打开只读健康诊断' })).toBeVisible();
    await expect(page.getByText('POST /control/v1/ip01/detached-stop', { exact: true })).toBeVisible();
    await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
    expect(requests.filter((url) => business.test(url))).toEqual([]);
    const response = await page.request.get(`${pending}${api}ip01/handshake`);
    expect(response.status()).toBe(423);
    expect(await response.json()).toMatchObject({ ip01: { deploymentId: deployment, state: 'readonly_pending_verification',
      reason: 'wrong_pg_identity', notice, channels: ['offline-stub'], retryInterceptionSupported: false,
      externalCustomerDeliveryBlocked: true } });
  });

  test('unreachable runtime keeps the gate and sends no business requests', async ({ page }) => {
    const offline = await startNext({ PLANE1_RUNTIME_URL: `http://127.0.0.1:${await freePort()}` });
    const { requests } = watch(page);
    await page.goto(`${offline}/cockpit`);
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toContainText('无法核验本地运行时');
    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    await expect(page.getByRole('button', { name: '重试连接' })).toBeEnabled();
    await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
    expect(requests.filter((url) => business.test(url))).toEqual([]);
  });

  test('opt-out, non-loopback Host and commercial profile deny the formal page and proxy', async ({ request }) => {
    const off = await startNext({ OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT: '0' });
    const commercial = await startNext({ OPCORBIT_BUILD_PROFILE: 'commercial' });
    for (const url of [off, commercial]) {
      expect((await request.get(`${url}/cockpit`)).status()).toBe(404);
      expect((await request.get(`${url}${api}health`)).status()).toBe(404);
    }
    const port = new URL(web).port;
    expect(await rawGet(port, '/cockpit', { host: `non-loopback.invalid:${port}` })).toBe(404);
    expect(await rawGet(port, '/cockpit', { 'x-forwarded-host': `non-loopback.invalid:${port}` })).toBe(404);
    expect(await rawGet(port, `${api}health`, { host: `non-loopback.invalid:${port}` })).toBe(403);
    expect(await rawGet(port, `${api}health`, { 'sec-fetch-site': 'cross-site' })).toBe(403);
  });

  test('PR #16 R2 P1-1..P1-4: IP01 offline fail-closed, actorId binding, A->B->A zero ghost draft, 401/403 wipe, and historical conversation preservation', async ({ page }) => {
    const convService = new ConversationService();
    const convA = convService.createConversation({
      tenantId: tenant, actorId: owner, projectId: project, botId: 'bot_cos',
      title: 'Historical Conversation A', selectedModelId: 'offline-stub',
      policyEpoch: 1, controlEpoch: 1,
    }).thread;
    const convB = convService.createConversation({
      tenantId: tenant, actorId: owner, projectId: project, botId: 'bot_cos',
      title: 'Latest Conversation B', selectedModelId: 'offline-stub',
      policyEpoch: 1, controlEpoch: 1,
    }).thread;
    const msgAId = `msg-a-${randomUUID()}`;
    const msgBId = `msg-b-${randomUUID()}`;
    const threadA = {
      ...convA,
      createdAt: '2026-12-30T01:00:00.000Z',
      updatedAt: '2026-12-30T01:00:00.000Z',
      messages: [{
        messageId: msgAId, role: 'user' as const,
        content: 'Historical Marker Alpha', modelId: 'offline-stub',
        createdAt: '2026-12-30T01:00:00.000Z', receipt: null,
      }],
    };
    const threadB = {
      ...convB,
      createdAt: '2026-12-30T02:00:00.000Z',
      updatedAt: '2026-12-30T02:00:00.000Z',
      messages: [{
        messageId: msgBId, role: 'user' as const,
        content: 'Latest Marker Beta', modelId: 'offline-stub',
        createdAt: '2026-12-30T02:00:00.000Z', receipt: null,
      }],
    };
    await pgUpsertConversation(app, { thread: threadA, switchHistory: [], leafReceipts: [] }, { isCreate: true });
    await pgUpsertConversation(app, { thread: threadB, switchHistory: [], leafReceipts: [] }, { isCreate: true });

    const selectSessionViaPalette = async (title: string) => {
      await page.getByTestId('open-command-palette-btn').click();
      const palette = page.getByTestId('command-palette');
      await expect(palette).toBeVisible();
      await palette.getByText(title, { exact: true }).click();
      await expect(palette).toHaveCount(0);
    };

    // Verify handshake returns real verified actorId (P1-2).
    const initialHandshake = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake`));
    await page.goto(`${web}/cockpit`);
    expect(await (await initialHandshake).json()).toMatchObject({ role: 'owner', actorId: owner });
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
    await expect(page.getByTestId(`message-${msgBId}`)).toContainText('Latest Marker Beta');

    // Select historical conversation A and enter draft text (P1-4).
    await selectSessionViaPalette('Historical Conversation A');
    await expect(page.getByTestId(`message-${msgAId}`)).toContainText('Historical Marker Alpha');
    const composer = page.getByTestId('composer-textarea');
    await composer.fill('historical conv A unsent draft');
    await expect(composer).toHaveValue('historical conv A unsent draft');

    // P1-1: Going offline must IMMEDIATELY unmount cockpit & composer within 500ms!
    const offlineStart = Date.now();
    await page.context().setOffline(true);
    try {
      await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0, { timeout: 500 });
      await expect(page.getByTestId('composer-textarea')).toHaveCount(0, { timeout: 500 });
      expect(Date.now() - offlineStart).toBeLessThan(500);
    } finally {
      await page.context().setOffline(false);
    }

    // P1-1 + P1-4: Coming back online reconnects, stays on historical conversation A (NOT B), and restores A's draft!
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
    await expect(page.getByTestId(`message-${msgAId}`)).toContainText('Historical Marker Alpha');
    await expect(page.getByTestId('composer-textarea')).toHaveValue('historical conv A unsent draft');

    // P1-2: Switching A -> B -> A must NEVER resurrect a ghost draft from A!
    await selectSessionViaPalette('Latest Conversation B');
    await expect(page.getByTestId(`message-${msgBId}`)).toContainText('Latest Marker Beta');
    await expect(page.getByTestId('composer-textarea')).toHaveValue('');
    await selectSessionViaPalette('Historical Conversation A');
    await expect(page.getByTestId(`message-${msgAId}`)).toContainText('Historical Marker Alpha');
    await expect(page.getByTestId('composer-textarea')).toHaveValue('');

    // P1-2: Sending/clearing a message clears the snapshot so subsequent reconnect never resurrects sent text.
    await page.getByTestId('composer-textarea').fill('sent text must not resurrect');
    await page.getByTestId('composer-textarea').press('Enter');
    await expect(page.getByTestId('composer-textarea')).toHaveValue('');
    const afterSendReconnect = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    expect((await afterSendReconnect).status()).toBe(200);
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
    await expect(page.getByTestId('composer-textarea')).toHaveValue('');

    // P1-3: Unconditional 401/403 draft wipe across health, empty-body handshake 403, and status-events 403!
    for (const [faultName, routePattern] of [
      ['health-403', `**${api}health*`],
      ['handshake-empty-403', `**${api}ip01/handshake*`],
      ['status-events-403', `**${api}ip01/status-events*`],
    ] as const) {
      await page.getByTestId('composer-textarea').fill(`draft-before-${faultName}`);
      await expect(page.getByTestId('composer-textarea')).toHaveValue(`draft-before-${faultName}`);
      await page.route(routePattern, (route) => route.fulfill({ status: 403, body: '' }));
      try {
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
        await expect(page.getByRole('button', { name: '重试连接' })).toBeEnabled();
      } finally {
        await page.unroute(routePattern);
      }
      await page.getByRole('button', { name: '重试连接' }).click();
      await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
      await expect(page.getByTestId('composer-textarea')).toHaveValue('');
    }
  });

  test('PR #16 R3: stale in-flight ip01/view 401/403 wipes draft across consecutive reconnects, and messages 403 / decisions 401 exit verifying < 2s with Retry', async ({ page }) => {
    await page.goto(`${web}/cockpit`);
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();

    // Part A (P1-3 concurrency race): Hold reconnect health in flight while a prior
    // in-flight POST /api/plane1/ip01/view returns 401 ACCESS_LOST (and separately 403).
    // Assert old draft is permanently wiped ('') across BOTH reconnect #1 and reconnect #2!
    for (const staleStatus of [401, 403] as const) {
      await page.getByTestId('composer-textarea').fill(`stale-view-${staleStatus}-secret`);
      await expect(page.getByTestId('composer-textarea')).toHaveValue(`stale-view-${staleStatus}-secret`);

      let releaseStaleView!: () => void;
      let staleViewArrived!: () => void;
      const staleViewReady = new Promise<void>((resolve) => { staleViewArrived = resolve; });
      const staleViewGate = new Promise<void>((resolve) => { releaseStaleView = resolve; });
      let heldView = false;

      let releaseReconnectHealth!: () => void;
      let reconnectHealthArrived!: () => void;
      const reconnectHealthReady = new Promise<void>((resolve) => { reconnectHealthArrived = resolve; });
      const reconnectHealthGate = new Promise<void>((resolve) => { releaseReconnectHealth = resolve; });
      let heldHealth = false;

      const viewPattern = `**${api}ip01/view*`;
      const healthPattern = `**${api}health?reconnect=1*`;
      await page.route(viewPattern, async (route) => {
        if (!heldView && route.request().method() === 'POST') {
          heldView = true;
          staleViewArrived();
          await staleViewGate;
          await route.fulfill({
            status: staleStatus,
            contentType: 'application/json',
            body: JSON.stringify({ ok: false, code: staleStatus === 401 ? 'ACCESS_LOST' : 'FORBIDDEN' }),
          });
          return;
        }
        await route.continue();
      });
      await page.route(healthPattern, async (route) => {
        if (!heldHealth) {
          heldHealth = true;
          reconnectHealthArrived();
          await reconnectHealthGate;
        }
        await route.continue();
      });

      try {
        // Trigger a view mutation so POST /api/plane1/ip01/view is actively in flight.
        await page.getByTestId('header-toggle-diff-btn').click();
        await staleViewReady;

        // Trigger reconnect #1 and wait until health?reconnect=1 is actively in flight (new accessGeneration).
        const reconnect1Handshake = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await reconnectHealthReady;

        // Now resolve the older superseded ip01/view with 401 / 403 while reconnect health is still in flight!
        releaseStaleView();
        // Give the browser microtask/fetch pipeline a moment to process the stale 401/403 before health resolves.
        await page.waitForTimeout(80);
        releaseReconnectHealth();

        expect((await reconnect1Handshake).status()).toBe(200);
        await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
        // Reconnect #1 MUST NOT restore the revoked draft!
        await expect(page.getByTestId('composer-textarea')).toHaveValue('');
      } finally {
        releaseStaleView();
        releaseReconnectHealth();
        await page.unroute(viewPattern);
        await page.unroute(healthPattern);
      }

      // Trigger reconnect #2 — old draft MUST STILL remain wiped ('')!
      const reconnect2Handshake = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      expect((await reconnect2Handshake).status()).toBe(200);
      await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
      await expect(page.getByTestId('composer-textarea')).toHaveValue('');
    }

    // Part B (New P2): messages 403 and decisions 401 must exit verifying within < 2s,
    // render retryable error gate with visible Retry button, wipe draft, and recover cleanly on 200!
    for (const [label, pattern, status] of [
      ['messages-403', `**${api}messages*`, 403],
      ['decisions-401', `**${api}decisions*`, 401],
    ] as const) {
      await page.getByTestId('composer-textarea').fill(`draft-before-${label}`);
      await expect(page.getByTestId('composer-textarea')).toHaveValue(`draft-before-${label}`);
      await page.route(pattern, (route) => route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: status === 401 ? 'ACCESS_LOST' : 'FORBIDDEN' }),
      }));
      try {
        const startedAt = Date.now();
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect(page.getByRole('button', { name: '重试连接' })).toBeVisible({ timeout: 2000 });
        await expect(page.getByText('正在核验本地运行时与访问权限。')).toHaveCount(0);
        await expect(page.locator('main [role="alert"]')).toContainText('查看权限已失效。');
        await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
        expect(Date.now() - startedAt).toBeLessThan(2000);
      } finally {
        await page.unroute(pattern);
      }
      // Clicking Retry recovers cleanly when backend returns 200, with wiped draft empty!
      await page.getByRole('button', { name: '重试连接' }).click();
      await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
      await expect(page.getByTestId('composer-textarea')).toHaveValue('');
    }
  });

  test('PR #16 R4: post-mount stale ip01/view 401/403 immediately clears live composer (never old+x), and 3050ms slow-body 403/401 exits verifying < 1s', async ({ page }) => {
    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window);
      const w = window as unknown as {
        __r4SlowFault?: { targetPath: string; status: number } | null;
      };
      w.__r4SlowFault = null;
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const fault = w.__r4SlowFault;
        if (fault) {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url.includes(fault.targetPath)) {
            let timer: number | undefined;
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                timer = window.setTimeout(() => {
                  try {
                    controller.enqueue(new TextEncoder().encode(JSON.stringify({ ok: false, code: 'ACCESS_LOST' })));
                    controller.close();
                  } catch {
                    // Already canceled by fail-closed header handler.
                  }
                }, 3050);
              },
              cancel() {
                if (timer !== undefined) window.clearTimeout(timer);
              },
            });
            return Promise.resolve(new Response(stream, {
              status: fault.status,
              headers: { 'content-type': 'application/json' },
            }));
          }
        }
        return origFetch(input, init);
      };
    });

    await page.goto(`${web}/cockpit`);
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();

    // Part A (Narrow-Race P1): Reconnect #1 remounts composer with 'old', THEN late stale
    // POST /api/plane1/ip01/view returns 401/403 while composer is already mounted.
    // Assert live textarea immediately clears to '' (< 500ms) and typing 'x' + Reconnect #2 restores ONLY 'x'!
    for (const staleStatus of [401, 403] as const) {
      await page.getByTestId('composer-textarea').fill('old');
      await expect(page.getByTestId('composer-textarea')).toHaveValue('old');

      let releaseStaleView!: () => void;
      let staleViewArrived!: () => void;
      const staleViewReady = new Promise<void>((resolve) => { staleViewArrived = resolve; });
      const staleViewGate = new Promise<void>((resolve) => { releaseStaleView = resolve; });
      let heldView = false;

      const viewPattern = `**${api}ip01/view*`;
      await page.route(viewPattern, async (route) => {
        if (!heldView && route.request().method() === 'POST') {
          heldView = true;
          staleViewArrived();
          await staleViewGate;
          await route.fulfill({
            status: staleStatus,
            contentType: 'application/json',
            body: JSON.stringify({ ok: false, code: staleStatus === 401 ? 'ACCESS_LOST' : 'FORBIDDEN' }),
          });
          return;
        }
        await route.continue();
      });

      try {
        // Trigger an in-flight ip01/view from generation 1.
        await page.getByTestId('header-toggle-diff-btn').click();
        await staleViewReady;

        // Complete Reconnect #1 while the stale view request is STILL held in flight!
        const reconnect1Handshake = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        expect((await reconnect1Handshake).status()).toBe(200);
        await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
        await expect(page.getByTestId('composer-textarea')).toHaveValue('old');

        // NOW resolve the late stale ip01/view with 401/403 AFTER composer has mounted with 'old'!
        const wipeStart = Date.now();
        releaseStaleView();
        await expect(page.getByTestId('composer-textarea')).toHaveValue('', { timeout: 500 });
        expect(Date.now() - wipeStart).toBeLessThan(500);
      } finally {
        releaseStaleView();
        await page.unroute(viewPattern);
      }

      // Typing 'x' afterward and reconnecting MUST restore ONLY 'x' (NEVER 'oldx')!
      await page.getByTestId('composer-textarea').type('x');
      await expect(page.getByTestId('composer-textarea')).toHaveValue('x');
      const reconnect2Handshake = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      expect((await reconnect2Handshake).status()).toBe(200);
      await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
      await expect(page.getByTestId('composer-textarea')).toHaveValue('x');
      await page.getByTestId('composer-textarea').fill('');
    }

    // Part B (Slow-Body P2): HTTP 403 on messages & HTTP 401 on decisions with immediate headers
    // and 3050ms-stalled body MUST show retryable error gate + Retry button in < 1000ms!
    for (const [faultPath, faultStatus] of [
      [`${api}messages`, 403],
      [`${api}decisions`, 401],
    ] as const) {
      await page.getByTestId('composer-textarea').fill(`draft-before-slow-${faultStatus}`);
      await expect(page.getByTestId('composer-textarea')).toHaveValue(`draft-before-slow-${faultStatus}`);

      await page.evaluate(({ targetPath, status }) => {
        (window as unknown as { __r4SlowFault?: { targetPath: string; status: number } | null }).__r4SlowFault = {
          targetPath,
          status,
        };
      }, { targetPath: faultPath, status: faultStatus });

      try {
        const startedAt = Date.now();
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect(page.getByRole('button', { name: '重试连接' })).toBeVisible({ timeout: 1000 });
        await expect(page.getByText('正在核验本地运行时与访问权限。')).toHaveCount(0);
        await expect(page.locator('main [role="alert"]')).toContainText('查看权限已失效。');
        await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
        expect(Date.now() - startedAt).toBeLessThan(1000);
      } finally {
        await page.evaluate(() => {
          (window as unknown as { __r4SlowFault?: null }).__r4SlowFault = null;
        });
      }

      // Clicking Retry recovers cleanly on 200 with wiped draft empty!
      await page.getByRole('button', { name: '重试连接' }).click();
      await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
      await expect(page.getByTestId('composer-textarea')).toHaveValue('');
    }
  });

  test('P1-03 live PostgreSQL lease loss immediately removes the writable cockpit', async ({ page }) => {
    await page.goto(`${web}/cockpit`);
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
    const runtime = new URL(launchEnv.PLANE1_RUNTIME_URL!);
    const inFlight = httpRequest(new URL(`${api}ip01/report-origin`, runtime), {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-opcorbit-session-token': ownerSession,
        origin: runtime.origin, 'x-web01-await-test-body': '1' },
    });
    const received = new Promise<number>((resolve, reject) => {
      inFlight.on('response', (response) => { response.resume(); resolve(response.statusCode ?? 0); });
      inFlight.on('error', reject);
    });
    inFlight.write('{');
    try {
      await expect.poll(() => readFile(inFlightLog, 'utf8')).toContain('reading');
      const start = Date.now();
      const terminated = await app.query("SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity WHERE application_name = 'opcorbit-ip01-host' AND datname = current_database()");
      expect(terminated.rows).toEqual([{ stopped: true }]);
      await page.getByRole('heading', { name: '只读待核' }).waitFor({ timeout: 1000 });
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(400);
      console.log(`[WEB01-PG-LEASE] readonly UI after ${elapsed} ms`);
      inFlight.end('}');
      expect(await received).toBe(423);
      await expect(page.getByText('POST /control/v1/ip01/detached-stop', { exact: true })).toBeVisible();
      await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
      const status = await page.evaluate(async (prefix) => (await fetch(`${prefix}ip01/report-origin`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })).status, api);
      expect(status).toBe(423);
    } finally {
      if (!inFlight.writableEnded) inFlight.end('}');
      await received.catch(() => {});
    }
    await stopChild(primaryRuntime);
    primaryRuntime = await startRuntime(launchEnv, 'ready', true);
  });

  test('P2-02 omitting a real observation seal freezes the live host and survives restart', async ({ request }) => {
    const start = (await readEmissions()).length;
    await openObservation();
    const response = await request.get(`${web}${api}ip01/handshake`);
    expect(response.status()).toBe(200);
    const { attemptId, ip01 } = await response.json();
    const emitted = (await readEmissions()).slice(start);
    const trace: Ip01IndependentCallTrace[] = [];
    const check = new Promise<unknown>((resolve, reject) => {
      primaryRuntime.once('message', resolve);
      primaryRuntime.once('error', reject);
    });
    primaryRuntime.send({ expected: [{ attemptId, calls: [], events: [
      { type: 'cold_open_handshake', bootGeneration: ip01.bootGeneration }, { type: 'role_verified', role: 'owner' },
    ] }], trace, emitted, durableStart: start });
    expect(await check).toMatchObject({ errors: [`${attemptId}:trace_incomplete`],
      status: { state: 'readonly_pending_verification', reason: 'audit_integrity_unverified' } });
    expect((await request.get(`${web}${api}ip01/handshake`)).status()).toBe(423);
    await stopChild(primaryRuntime);
    await startRuntime(launchEnv, 'readonly_pending_verification');
    expect(await (await request.get(`${web}${api}health`)).json()).toMatchObject({
      ip01: { state: 'readonly_pending_verification', reason: 'audit_integrity_unverified',
        bootGeneration: ip01.bootGeneration },
    });
  });
});
