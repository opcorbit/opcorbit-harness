/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * F8 Mode 2 (`OPCORBIT_UNIFIED_WORKSPACE=1`) · Real PostgreSQL 18 Unified Workbench E2E Closure.
 *
 * Verifies:
 * - Handshake ordering (`health:200 < handshake:200 < first business/wb30 call`)
 * - 54-char BYOS internal self-use notice verbatim visibility
 * - Today cold open zero `/api/plane1/messages` prefetch
 * - Reviewer isolation, role-lock against escalation, and 404/403 block on `/api/plane1/ip01/wb30/**`
 * - Invalid credentials (401) & revoked owner (403) fail-closed recovery
 * - Wrong PG identity readonly (423), unreachable runtime, opt-out / commercial / non-loopback guards
 * - Offline immediate unmount (<500ms) + PG18 lease termination (<400ms readonly UI + 423 write block)
 * - Live WB30 read/write through Mode 2 proxy + full server cold restart persistence readback
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { hostname } from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { Pool } from 'pg';
import {
  IP01_AUDIT_FILE,
  reconcileIp01HostAudit,
  type Ip01AuditEvent,
  type Ip01HostAuditExpectation,
  type Ip01IndependentCallTrace,
} from '../../../packages/plane1-cockpit-runtime/src/ip01-host-audit';

const dbUrl = process.env.OPCORBIT_WEB01_TEST_DATABASE_URL;
const repo = path.resolve(__dirname, '../../..');
const notice = '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';
const api = '/api/plane1/';
const businessOrWb30 = /\/api\/plane1\/(bots|worktrees|messages|decisions|quota|ip01\/wb30\/)(?:[/?]|$)/;
const owner = 'mode2-owner';
const reviewer = 'mode2-reviewer';
const secondReviewer = 'mode2-reviewer-two';
const otherReviewer = 'mode2-other';
const project = 'mode2-project';
const tenant = 'mode2-tenant';
const deployment = 'mode2-test-deployment';

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const address = socket.address();
  await new Promise<void>((resolve, reject) => socket.close((error) => (error ? reject(error) : resolve())));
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
  const bytes = Buffer.from('Synthetic Mode2 browser fixture');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const session = `session-${id}`;
  const opportunity = `opp-${id}`;
  const release = `release-${id}`;
  const original = `original-${id}`;
  await pool.query(
    `INSERT INTO sessions (id, tenant_id, user_id, device_id, device_type, expires_at)
     VALUES ($1,$2,$3,'mode2-device','mac_web',now()+interval '1 hour')`,
    [session, tenant, owner],
  );
  await pool.query(
    `INSERT INTO opportunities (id, tenant_id, project_id, code_name, title)
     VALUES ($1,$2,$3,$1,'Synthetic')`,
    [opportunity, tenant, project],
  );
  await pool.query(
    `INSERT INTO releases (id, tenant_id, project_id, opportunity_id, service_name, required_inputs,
     deliverable_scope, three_field_value_digest, approver_user_id, reviewer_user_id, purpose, evidence_version, policy_epoch, expires_at)
     VALUES ($1,$2,$3,$4,'test','[]','internal',$5,$6,$7,'review',1,1,now()+interval '1 hour')`,
    [release, tenant, project, opportunity, digest, owner, assignee],
  );
  await pool.query(
    `INSERT INTO artifacts (id, tenant_id, project_id, opportunity_id, release_id, artifact_kind,
     sha256_digest, byte_length, evidence_version, policy_epoch, session_id, content_base64)
     VALUES ($1,$2,$3,$4,$5,'internal',$6,$7,1,1,$8,$9)`,
    [original, tenant, project, opportunity, release, digest, bytes.length, session, bytes.toString('base64')],
  );
  await pool.query(
    `INSERT INTO ip01_internal_report_versions
     (tenant_id, project_id, report_id, version, original_ref, sha256, t4_decision_id, author_actor_id, rv1_actor_id, rv2_actor_id)
     VALUES ($1,$2,$3,1,$4,$5,$3,$6,$7,$8)`,
    [tenant, project, id, original, digest, owner, assignee, secondReviewer],
  );
  await pool.query(
    `INSERT INTO ip01_report_origins
     (tenant_id, project_id, report_id, version, card_id, original_ref, sha256, author_actor_id, bot_id, conversation_id, message_id)
     VALUES ($1,$2,$3,1,$3,$4,$5,$6,'bot_cos','synthetic-conversation','synthetic-message')`,
    [tenant, project, id, original, digest, owner],
  );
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

test.describe('F8 Mode 2 (OPCORBIT_UNIFIED_WORKSPACE=1) · Real PG18 Unified Workbench Closure', () => {
  test.skip(!dbUrl, 'OPCORBIT_WEB01_TEST_DATABASE_URL is required');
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
  let inFlightLog: string;
  let primaryRuntime: ChildProcess;

  const readEmissions = async () =>
    (await readFile(observerLog, 'utf8'))
      .trimEnd()
      .split('\n')
      .filter(Boolean)
      .map((line): Ip01AuditEvent => JSON.parse(line));
  const netEvents = channel('undici:request:create');
  const observeNetwork = (data: unknown) => {
    const origin = (data as { request?: { origin?: string } }).request?.origin;
    if (origin && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname)) {
      outbound.push(origin);
    }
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
    return {
      attemptId,
      complete,
      calls: [
        ...cli.map((ch, i) => ({ channel: ch, callId: `cli-${i + 1}` })),
        ...network.map((_, i) => ({ channel: 'undici', callId: `network-${i + 1}` })),
      ],
    };
  }

  async function stopChild(child: ChildProcess) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGTERM');
    await exited;
  }

  async function startNext(env: Record<string, string>) {
    const port = await freePort();
    const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
      cwd: repo,
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH,
        NEXT_TELEMETRY_DISABLED: '1',
        NODE_ENV: 'production',
        OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT: '1',
        OPCORBIT_IP01_PREVIEW: '1',
        OPCORBIT_UNIFIED_WORKSPACE: '1',
        PLANE1_RUNTIME_URL: launchEnv.PLANE1_RUNTIME_URL,
        PLANE1_SESSION_TOKEN: ownerSession,
        ...env,
      },
    });
    children.push(server);
    const url = `http://127.0.0.1:${port}`;
    await expect.poll(
      async () => {
        if (server.exitCode !== null) throw new Error(`Next exited with ${server.exitCode}`);
        return fetch(`${url}/cockpit`)
          .then((res) => {
            void res.body?.cancel();
            return res.status;
          })
          .catch(() => 0);
      },
      { timeout: 20_000 },
    ).toBe(
      env.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT === '0' || env.OPCORBIT_BUILD_PROFILE === 'commercial' ? 404 : 200,
    );
    return url;
  }

  async function startRuntime(env: NodeJS.ProcessEnv, state: string, observe = false) {
    const upstream = env.PLANE1_RUNTIME_URL;
    const entry = path.join(scratch, 'launch.mjs');
    const launcher = path.join(repo, 'packages/plane1-cockpit-runtime/scripts/start-host.ts');
    const proc = spawn(process.execPath, ['--import', 'tsx', entry, launcher], {
      cwd: repo,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: {
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        LD_PRELOAD: process.env.LD_PRELOAD,
        WEB01_CLI_TRACE: trapLog,
        WEB01_NETWORK_TRACE: runtimeNetworkLog,
        WEB01_EVENT_TRACE: observe ? observerLog : '',
        WEB01_IN_FLIGHT_TRACE: inFlightLog,
        ...env,
      },
    });
    children.push(proc);
    await expect.poll(
      async () => {
        if (proc.exitCode !== null) throw new Error(`IP01 runtime exited with ${proc.exitCode}`);
        try {
          const response = await fetch(`${upstream}${api}health`);
          return (await response.json()).ip01?.state;
        } catch {
          return undefined;
        }
      },
      { timeout: 20_000 },
    ).toBe(state);
    return proc;
  }

  test.beforeAll(async () => {
    const url = new URL(dbUrl!);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' || url.search || url.hash) {
      throw new Error('Test database must be loopback PostgreSQL without URL options');
    }
    scratch = await mkdtemp(path.join(repo, '.ip01-mode2-e2e-'));
    root = path.join(scratch, 'runtime');
    const trapDir = path.join(scratch, 'cli-traps');
    await mkdir(root);
    await mkdir(trapDir);
    trapLog = path.join(scratch, 'cli-calls');
    observerLog = path.join(scratch, 'emitted.jsonl');
    runtimeNetworkLog = path.join(scratch, 'runtime-network');
    inFlightLog = path.join(scratch, 'body-read.log');
    await writeFile(inFlightLog, '');
    await writeFile(trapLog, '');
    await writeFile(runtimeNetworkLog, '');
    await writeFile(observerLog, '');
    await writeFile(
      path.join(scratch, 'launch.mjs'),
      `
import { appendFileSync } from 'node:fs';
import { channel } from 'node:diagnostics_channel';
import { pathToFileURL } from 'node:url';
import { IncomingMessage } from 'node:http';
const bodyReader = IncomingMessage.prototype[Symbol.asyncIterator];
IncomingMessage.prototype[Symbol.asyncIterator] = function () {
  if (this.headers['x-web01-await-test-body'] === '1') {
    appendFileSync(process.env.WEB01_IN_FLIGHT_TRACE, 'reading\\n');
  }
  return bodyReader.call(this);
};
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
process.once('SIGTERM', () => {
  void runtime.stop().finally(() => {
    try { process.disconnect(); } catch {}
    process.exit(0);
  });
});
`,
    );
    previousPath = process.env.PATH;
    for (const binary of ['agy', 'codex', 'grok', 'claude', 'gemini']) {
      await writeFile(
        path.join(trapDir, binary),
        '#!/bin/sh\nprintf "%s\\n" "${0##*/}" >> "$WEB01_CLI_TRACE"\nexit 1\n',
        { mode: 0o700 },
      );
    }
    process.env.PATH = [trapDir, previousPath].filter(Boolean).join(path.delimiter);
    process.env.WEB01_CLI_TRACE = trapLog;
    expect(() => execFileSync(path.join(trapDir, 'codex'))).toThrow();
    await writeFile(trapLog, '');
    netEvents.subscribe(observeNetwork);

    admin = new Pool({ connectionString: url.href });
    expect(Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num)).toBeGreaterThanOrEqual(
      180000,
    );
    database = `ip01_mode2_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE DATABASE "${database}"`);
    url.pathname = `/${database}`;
    app = new Pool({ connectionString: url.href });
    const migrations = path.join(repo, 'db/migrations');
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
      await app.query(await readFile(path.join(migrations, file), 'utf8'));
    }
    await app.query(await readFile(path.join(repo, 'packages/plane1-cockpit-runtime/src/wb30/migrations.sql'), 'utf8'));

    await app.query('INSERT INTO tenants (id, display_name) VALUES ($1,$1)', [tenant]);
    for (const actor of [owner, reviewer, secondReviewer, otherReviewer]) {
      await app.query(
        `INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids)
         VALUES ($1,$2,$1,'sme_owner',$3)`,
        [actor, tenant, JSON.stringify([project])],
      );
    }
    await configureReport(app, 'assigned-browser-fixture', reviewer);
    await configureReport(app, 'unassigned-browser-fixture', otherReviewer);
    const {
      rows: [pg],
    } = await app.query<{ identity: string }>(
      "SELECT system_identifier::text || ':' || current_database() AS identity FROM pg_catalog.pg_control_system()",
    );
    if (!pg?.identity) throw new Error('Missing test deployment database identity');
    const port = await freePort();
    const runtimeUrl = `http://127.0.0.1:${port}`;
    await app.query(
      `CREATE TABLE public.ip01_deployment_nodes
       (deployment_id text, node_id text, host_id text, root_path text, runtime_url text)`,
    );
    await app.query('INSERT INTO public.ip01_deployment_nodes VALUES ($1,$2,$3,$4,$5)', [
      deployment,
      'mode2-node',
      hostname(),
      root,
      runtimeUrl,
    ]);
    ownerSession = randomUUID();
    reviewerSession = randomUUID();
    launchEnv = {
      NODE_ENV: 'test',
      OPCORBIT_UNIFIED_WORKSPACE: '1',
      IP01_ROOT: root,
      IP01_PG_URL: url.href,
      IP01_PG: pg.identity,
      IP01_NODE: 'mode2-node',
      IP01_DEPLOYMENT_ID: deployment,
      IP01_CHANNELS: 'offline-stub',
      IP01_TENANT_ID: tenant,
      IP01_PROJECT_ID: project,
      IP01_OWNER_ACTOR_ID: owner,
      IP01_REVIEWER_TOKENS: JSON.stringify({ [reviewer]: reviewerSession }),
      PLANE1_PORT: String(port),
      PLANE1_RUNTIME_URL: runtimeUrl,
      PLANE1_SESSION_TOKEN: ownerSession,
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

  test('M2-01 handshake ordering, Today cold open 0 /messages prefetch, 54-char BYOS banner, and durable audit reconciliation', async ({
    page,
  }) => {
    const { requests, timeline } = watch(page);
    const start = (await readEmissions()).length;

    const initialWindow = await openObservation();
    let approveRole!: () => void;
    const releaseRole = new Promise<void>((resolve) => {
      approveRole = resolve;
    });
    await page.route(`**${api}ip01/handshake*`, async (route) => {
      await releaseRole;
      await route.continue();
    });

    const handshake = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake`));
    const todayView = page.waitForResponse(
      (res) => res.url().endsWith(`${api}ip01/view`) && res.request().postDataJSON()?.view === 'today',
    );
    const wb30HomeResp = page.waitForResponse((res) => res.url().includes(`${api}ip01/wb30/home`));
    const doc = await page.goto(`${web}/cockpit`);
    expect(doc?.status()).toBe(200);
    expect((await doc!.text()).includes(ownerSession)).toBe(false);

    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    await expect(page.getByRole('status')).toContainText('正在核验');
    await expect.poll(() => requests).toEqual([`${api}health`, `${api}ip01/handshake`]);
    await expect(page.locator('.wb30-workbench')).toHaveCount(0);
    await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);

    approveRole();
    const role = await (await handshake).json();
    expect(role).toMatchObject({
      role: 'owner',
      actorId: owner,
      canManage: true,
      ip01: { deploymentId: deployment, bootGeneration: 1 },
    });
    const independent: Ip01IndependentCallTrace[] = [await sealObservation(initialWindow, role.attemptId)];

    const todayViewData = await (await todayView).json();
    expect((await wb30HomeResp).status()).toBe(200);

    await expect(page.locator('.wb30-workbench[data-workspace-view="today"]')).toBeVisible();
    await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
    await expect(page.getByTestId('byos-boundary-notice-text')).toHaveText(notice);

    const hostVerified = timeline.indexOf(`response:${api}health:200`);
    const roleVerified = timeline.indexOf(`response:${api}ip01/handshake:200`);
    const firstBusiness = timeline.findIndex((entry) => entry.startsWith('request:') && businessOrWb30.test(entry));
    expect(hostVerified).toBeGreaterThanOrEqual(0);
    expect(roleVerified).toBeGreaterThan(hostVerified);
    expect(firstBusiness).toBeGreaterThan(roleVerified);

    await page.waitForTimeout(300);
    expect(requests.filter((p) => p.startsWith(`${api}messages`))).toEqual([]);
    expect(requests.some((p) => p === `${api}ip01/wb30/home`)).toBe(true);
    expect(requests.some((p) => p === `${api}ip01/wb30/bots`)).toBe(true);

    const raw = await readFile(path.join(root, IP01_AUDIT_FILE), 'utf8');
    const disk = raw
      .trimEnd()
      .split('\n')
      .map((line): Ip01AuditEvent => JSON.parse(line));
    const emitted = await readEmissions();
    independent.push({ attemptId: todayViewData.attemptId, complete: true, calls: [] });
    const plan: Ip01HostAuditExpectation[] = [
      {
        attemptId: role.attemptId,
        calls: [],
        events: [
          { type: 'cold_open_handshake', bootGeneration: 1 },
          { type: 'role_verified', role: 'owner', bootGeneration: 1 },
        ],
      },
      {
        attemptId: todayViewData.attemptId,
        calls: [],
        events: [{ type: 'view_switched', view: 'today' }],
      },
    ];
    expect(
      reconcileIp01HostAudit(plan, independent, emitted.slice(start), {
        complete: raw.endsWith('\n'),
        records: disk.slice(start),
      }),
    ).toEqual([]);
    expect(outbound).toEqual([]);
    expect(await readFile(trapLog, 'utf8')).toBe('');
    expect(await readFile(runtimeNetworkLog, 'utf8')).toBe('');
  });

  test('M2-02 reviewer isolation, role lock, and server-side 404/403 block on /api/plane1/ip01/wb30/**', async ({
    page,
    request,
  }) => {
    const { requests } = watch(page);
    await page.addInitScript((token) => {
      window.__OPCORBIT_PLANE1_HOST_BRIDGE__ = { getSessionToken: () => token };
    }, reviewerSession);
    await page.goto(`${web}/cockpit`);
    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    await expect(page.getByRole('heading', { name: '内部报告审阅' })).toBeVisible();
    await expect(page.locator('.wb30-workbench')).toHaveCount(0);
    const versions = page.getByLabel('报告版本');
    await expect(
      versions
        .locator('option', { hasText: 'assigned-browser-fixture v1 · RV1' })
        .filter({ hasNotText: 'unassigned' }),
    ).toHaveCount(1);
    await expect(versions.locator('option', { hasText: 'unassigned-browser-fixture' })).toHaveCount(0);
    expect(requests.filter((url) => businessOrWb30.test(url))).toEqual([]);

    // P1-1 direct API check: reviewer token MUST be rejected (404/403) on WB30 endpoints even when flag is ON.
    const runtimeOrigin = launchEnv.PLANE1_RUNTIME_URL!;
    for (const route of [
      `${api}ip01/wb30/home?day=2026-12-31&tz=Asia%2FShanghai`,
      `${api}ip01/wb30/bots?space=project&projectId=${encodeURIComponent(project)}`,
      `${api}ip01/wb30/bots/bot_cos/usage?space=project&projectId=${encodeURIComponent(project)}`,
      `${api}ip01/wb30/bots/bot_cos/access/audit?space=project&projectId=${encodeURIComponent(project)}`,
    ]) {
      const getRes = await request.get(`${runtimeOrigin}${route}`, {
        headers: { 'x-opcorbit-session-token': reviewerSession, origin: runtimeOrigin },
      });
      expect([403, 404], `Reviewer GET ${route}`).toContain(getRes.status());
      const postRes = await request.post(`${runtimeOrigin}${route}`, {
        headers: { 'x-opcorbit-session-token': reviewerSession, origin: runtimeOrigin },
        data: {},
      });
      expect([403, 404], `Reviewer POST ${route}`).toContain(postRes.status());
    }

    const denied = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
    await page.evaluate(() => {
      window.__OPCORBIT_PLANE1_HOST_BRIDGE__ = { getSessionToken: () => '' };
      window.dispatchEvent(new Event('online'));
    });
    expect((await denied).status()).toBe(401);
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toBeVisible();

    const escalated = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
    await page.evaluate((ownerTok) => {
      window.__OPCORBIT_PLANE1_HOST_BRIDGE__ = { getSessionToken: () => ownerTok };
    }, ownerSession);
    await page.getByRole('button', { name: '重试连接' }).click();
    expect((await escalated).status()).toBe(200);
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toContainText('角色');
    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    await expect(page.locator('.wb30-workbench')).toHaveCount(0);
    expect(requests.filter((url) => businessOrWb30.test(url))).toEqual([]);
  });

  test('M2-03 invalid credentials (401) and revoked owner (403) fail closed and recover cleanly on retry', async ({
    page,
  }) => {
    const { requests } = watch(page);
    const bad = randomUUID();
    let useBad = true;
    await page.route(`**${api}ip01/handshake*`, (route) =>
      route.continue(
        useBad ? { headers: { ...route.request().headers(), 'x-opcorbit-session-token': bad } } : {},
      ),
    );
    const invalid = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake`));
    await page.goto(`${web}/cockpit`);
    expect((await invalid).status()).toBe(401);
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toContainText('身份或角色核验失败');
    await expect(page.locator('.wb30-workbench')).toHaveCount(0);
    expect(requests.filter((url) => businessOrWb30.test(url))).toEqual([]);

    useBad = false;
    await app.query('UPDATE users SET active = false WHERE id = $1 AND tenant_id = $2', [owner, tenant]);
    try {
      const revoked = page.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake?reconnect=1`));
      await page.getByRole('button', { name: '重试连接' }).click();
      expect((await revoked).status()).toBe(403);
      await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toContainText('身份或角色核验失败');
      await expect(page.locator('.wb30-workbench')).toHaveCount(0);
      expect(requests.filter((url) => businessOrWb30.test(url))).toEqual([]);
    } finally {
      await app.query('UPDATE users SET active = true WHERE id = $1 AND tenant_id = $2', [owner, tenant]);
    }

    await page.getByRole('button', { name: '重试连接' }).click();
    await expect(page.locator('.wb30-workbench[data-workspace-view="today"]')).toBeVisible();
    await expect(page.getByTestId('byos-boundary-notice-text')).toHaveText(notice);
    expect(requests.filter((p) => p.startsWith(`${api}messages`))).toEqual([]);
  });

  test('M2-04 wrong PG identity readonly 423, unreachable runtime, and opt-out/commercial/non-loopback guards', async ({
    page,
    request,
  }) => {
    const wrongRoot = path.join(scratch, 'wrong-db');
    await mkdir(wrongRoot);
    const wrongPort = await freePort();
    const wrongUpstream = `http://127.0.0.1:${wrongPort}`;
    await startRuntime(
      {
        ...launchEnv,
        IP01_ROOT: wrongRoot,
        IP01_PG: '1:wrong_db',
        PLANE1_RUNTIME_URL: wrongUpstream,
        PLANE1_PORT: String(wrongPort),
      },
      'readonly_pending_verification',
    );
    const pendingWeb = await startNext({ PLANE1_RUNTIME_URL: wrongUpstream });
    const { requests } = watch(page);
    await page.goto(`${pendingWeb}/cockpit`);
    await expect(page.getByTestId('ip01-gate-notice')).toHaveText(notice);
    await expect(page.getByRole('heading', { name: '只读待核' })).toBeVisible();
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toContainText('wrong_pg_identity');
    await expect(page.getByText('POST /control/v1/ip01/detached-stop', { exact: true })).toBeVisible();
    await expect(page.locator('.wb30-workbench')).toHaveCount(0);
    expect(requests.filter((url) => businessOrWb30.test(url))).toEqual([]);
    expect((await page.request.get(`${pendingWeb}${api}ip01/handshake`)).status()).toBe(423);

    const offlineWeb = await startNext({ PLANE1_RUNTIME_URL: `http://127.0.0.1:${await freePort()}` });
    const offlineWatch = watch(page);
    await page.goto(`${offlineWeb}/cockpit`);
    await expect(page.getByTestId('web-cockpit-host').getByRole('alert')).toContainText('无法核验本地运行时');
    await expect(page.locator('.wb30-workbench')).toHaveCount(0);
    expect(offlineWatch.requests.filter((url) => businessOrWb30.test(url))).toEqual([]);

    const offWeb = await startNext({ OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT: '0' });
    const commercialWeb = await startNext({ OPCORBIT_BUILD_PROFILE: 'commercial' });
    for (const url of [offWeb, commercialWeb]) {
      expect((await request.get(`${url}/cockpit`)).status()).toBe(404);
      expect((await request.get(`${url}${api}health`)).status()).toBe(404);
    }
    const port = new URL(web).port;
    expect(await rawGet(port, '/cockpit', { host: `non-loopback.invalid:${port}` })).toBe(404);
    expect(await rawGet(port, `${api}health`, { host: `non-loopback.invalid:${port}` })).toBe(403);
    expect(await rawGet(port, `${api}health`, { 'sec-fetch-site': 'cross-site' })).toBe(403);
  });

  test('M2-05 offline immediate unmount (<500ms) + reconnect and live PG18 lease loss (<400ms readonly + 423)', async ({
    page,
  }) => {
    await page.goto(`${web}/cockpit`);
    await expect(page.locator('.wb30-workbench[data-workspace-view="today"]')).toBeVisible();

    const offlineStart = Date.now();
    await page.context().setOffline(true);
    try {
      await expect(page.locator('.wb30-workbench')).toHaveCount(0, { timeout: 500 });
      expect(Date.now() - offlineStart).toBeLessThan(500);
    } finally {
      await page.context().setOffline(false);
    }
    await expect(page.locator('.wb30-workbench[data-workspace-view="today"]')).toBeVisible();

    const runtime = new URL(launchEnv.PLANE1_RUNTIME_URL!);
    const inFlight = httpRequest(new URL(`${api}ip01/report-origin`, runtime), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-opcorbit-session-token': ownerSession,
        origin: runtime.origin,
        'x-web01-await-test-body': '1',
      },
    });
    const received = new Promise<number>((resolve, reject) => {
      inFlight.on('response', (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      inFlight.on('error', reject);
    });
    inFlight.write('{');
    try {
      await expect.poll(() => readFile(inFlightLog, 'utf8')).toContain('reading');
      const start = Date.now();
      const terminated = await app.query(
        "SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity WHERE application_name = 'opcorbit-ip01-host' AND datname = current_database()",
      );
      expect(terminated.rows).toEqual([{ stopped: true }]);
      await page.getByRole('heading', { name: '只读待核' }).waitFor({ timeout: 1000 });
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(400);
      inFlight.end('}');
      expect(await received).toBe(423);
      await expect(page.locator('.wb30-workbench')).toHaveCount(0);
    } finally {
      if (!inFlight.writableEnded) inFlight.end('}');
      await received.catch(() => {});
    }
    await stopChild(primaryRuntime);
    primaryRuntime = await startRuntime(launchEnv, 'ready', true);
  });

  test('M2-06 WB30 live read/write via Mode 2 proxy + full server cold restart persistence readback', async ({
    page,
    context,
  }) => {
    await page.goto(`${web}/cockpit`);
    await expect(page.locator('.wb30-workbench[data-workspace-view="today"]')).toBeVisible();

    const uniqueBotName = `C4冷启验证助手-${randomUUID().slice(0, 6)}`;
    const createBotOpId = `op-c4-bot-${randomUUID().slice(0, 8)}`;

    const createdBot = await page.evaluate(
      async ({ prefix, projectId, name, opId }) => {
        const res = await fetch(`${prefix}ip01/wb30/bots`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            operationId: opId,
            space: { kind: 'project', projectId },
            expectedRevision: null,
            expectedPolicyEpoch: 1,
            mode: 'blank',
            previewId: null,
            templateId: null,
            templateRevision: null,
            config: {
              name,
              responsibility: '负责核对真 PG18 双模式冷开与重启回读',
              systemPrompt: '仅使用离线合成通道输出结构化核验结论。',
              outputFormat: '结构化核验清单',
            },
          }),
        });
        return { status: res.status, body: await res.json() };
      },
      { prefix: api, projectId: project, name: uniqueBotName, opId: createBotOpId },
    );
    expect([200, 201]).toContain(createdBot.status);
    expect(createdBot.body.ok).toBe(true);
    const botId: string = createdBot.body.data.bot.botId;
    const botRev1: string = createdBot.body.data.bot.botRevision;
    expect(botId).toBeTruthy();

    const patchedRole = await page.evaluate(
      async ({ prefix, projectId, id, rev, opId }) => {
        const res = await fetch(`${prefix}ip01/wb30/bots/${encodeURIComponent(id)}/role`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            operationId: opId,
            space: { kind: 'project', projectId },
            expectedRevision: rev,
            expectedBotRevision: rev,
            expectedPolicyEpoch: 1,
            botId: id,
            draft: {
              name: 'C4角色已升级v2',
              description: '重启持久化核验说明 v2',
              instruction: '始终保持离线回执与严格权限边界 v2',
              roleLabel: '验收核查官',
            },
          }),
        });
        return { status: res.status, body: await res.json() };
      },
      { prefix: api, projectId: project, id: botId, rev: botRev1, opId: `op-c4-role-${randomUUID().slice(0, 8)}` },
    );
    expect(patchedRole.status, JSON.stringify(patchedRole.body)).toBe(200);
    expect(patchedRole.body.ok).toBe(true);
    const botRev2: string = patchedRole.body.data.botRevision;
    expect(botRev2).not.toBe(botRev1);

    const botModel = await page.evaluate(
      async ({ prefix, projectId, id }) => {
        const res = await fetch(
          `${prefix}ip01/wb30/bots/${encodeURIComponent(id)}/model?space=project&projectId=${encodeURIComponent(projectId)}`,
        );
        return { status: res.status, body: await res.json() };
      },
      { prefix: api, projectId: project, id: botId },
    );
    expect(botModel.status, JSON.stringify(botModel.body)).toBe(200);
    const modelRevision: string = botModel.body.data.modelRevision;
    expect(modelRevision).toBeTruthy();

    const blockedDraftConv = await page.evaluate(
      async ({ prefix, projectId, id, opId, modRev }) => {
        const res = await fetch(`${prefix}ip01/wb30/conversations`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            operationId: opId,
            space: { kind: 'project', projectId },
            expectedRevision: null,
            expectedPolicyEpoch: 1,
            botId: id,
            draftId: `draft-${opId}`,
            modelRevision: modRev,
            firstMessage: {
              text: 'Draft bot must be rejected before authorization',
              attachmentIds: [],
              contextRevision: null,
              quoteRefs: [],
            },
          }),
        });
        return { status: res.status, body: await res.json() };
      },
      {
        prefix: api,
        projectId: project,
        id: botId,
        opId: `op-c4-draft-block-${randomUUID().slice(0, 8)}`,
        modRev: modelRevision,
      },
    );
    expect(blockedDraftConv.status).toBe(403);
    expect(blockedDraftConv.body.code).toBe('FORBIDDEN');

    const activeBotInfo = await page.evaluate(
      async ({ prefix, projectId }) => {
        const listRes = await fetch(
          `${prefix}ip01/wb30/bots?space=project&projectId=${encodeURIComponent(projectId)}`,
        );
        const listBody = await listRes.json();
        const active = (listBody.data?.items ?? []).find((b: { lifecycle: string }) => b.lifecycle === 'active');
        if (!active) return { found: false, listBody };
        const modRes = await fetch(
          `${prefix}ip01/wb30/bots/${encodeURIComponent(active.botId)}/model?space=project&projectId=${encodeURIComponent(projectId)}`,
        );
        const modBody = await modRes.json();
        return { found: true, botId: active.botId as string, modelRevision: modBody.data?.modelRevision as string };
      },
      { prefix: api, projectId: project },
    );
    expect(activeBotInfo.found, JSON.stringify(activeBotInfo)).toBe(true);
    const activeBotId = activeBotInfo.botId!;
    const activeModelRev = activeBotInfo.modelRevision!;

    const createdConv = await page.evaluate(
      async ({ prefix, projectId, id, opId, modRev }) => {
        const res = await fetch(`${prefix}ip01/wb30/conversations`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            operationId: opId,
            space: { kind: 'project', projectId },
            expectedRevision: null,
            expectedPolicyEpoch: 1,
            botId: id,
            draftId: `draft-${opId}`,
            modelRevision: modRev,
            firstMessage: {
              text: '请生成 Mode 2 重启持久化验证回执',
              attachmentIds: [],
              contextRevision: null,
              quoteRefs: [],
            },
          }),
        });
        return { status: res.status, body: await res.json() };
      },
      {
        prefix: api,
        projectId: project,
        id: activeBotId,
        opId: `op-c4-conv-${randomUUID().slice(0, 8)}`,
        modRev: activeModelRev,
      },
    );
    expect([200, 201], JSON.stringify(createdConv.body)).toContain(createdConv.status);
    expect(createdConv.body.ok).toBe(true);
    expect(createdConv.body.data.actualExecutionChannel).toBe('offline-stub');
    const conversationId: string = createdConv.body.data.conversationId;
    expect(conversationId).toBeTruthy();

    const stateFileStats = await stat(path.join(root, 'wb30-state.json'));
    expect(stateFileStats.size).toBeGreaterThan(100);

    await stopChild(primaryRuntime);
    primaryRuntime = await startRuntime(launchEnv, 'ready', true);

    const freshPage = await context.newPage();
    try {
      const { requests } = watch(freshPage);
      const handshakeAfterRestart = freshPage.waitForResponse((res) => res.url().endsWith(`${api}ip01/handshake`));
      await freshPage.goto(`${web}/cockpit`);
      const hsBody = await (await handshakeAfterRestart).json();
      expect(hsBody).toMatchObject({ role: 'owner', actorId: owner });
      expect(hsBody.ip01.bootGeneration).toBeGreaterThanOrEqual(2);

      await expect(freshPage.locator('.wb30-workbench[data-workspace-view="today"]')).toBeVisible();
      await expect(freshPage.getByTestId('byos-boundary-notice-text')).toHaveText(notice);
      await freshPage.waitForTimeout(300);
      expect(requests.filter((p) => p.startsWith(`${api}messages`))).toEqual([]);

      const readback = await freshPage.evaluate(
        async ({ prefix, projectId, id, convBotId, convId }) => {
          const botsRes = await fetch(
            `${prefix}ip01/wb30/bots?space=project&projectId=${encodeURIComponent(projectId)}`,
          );
          const roleRes = await fetch(
            `${prefix}ip01/wb30/bots/${encodeURIComponent(id)}/role?space=project&projectId=${encodeURIComponent(projectId)}`,
          );
          const convRes = await fetch(
            `${prefix}ip01/wb30/conversations/${encodeURIComponent(convId)}?space=project&projectId=${encodeURIComponent(projectId)}&botId=${encodeURIComponent(convBotId)}`,
          );
          return {
            botsStatus: botsRes.status,
            bots: await botsRes.json(),
            roleStatus: roleRes.status,
            role: await roleRes.json(),
            convStatus: convRes.status,
            conv: await convRes.json(),
          };
        },
        { prefix: api, projectId: project, id: botId, convBotId: activeBotId, convId: conversationId },
      );

      expect(readback.botsStatus).toBe(200);
      expect(
        readback.bots.data.items.some((b: { botId: string; name: string }) => b.botId === botId && b.name === 'C4角色已升级v2'),
      ).toBe(true);
      expect(readback.roleStatus).toBe(200);
      expect(readback.role.data.botRevision).toBe(botRev2);
      expect(readback.role.data.roleLabel).toBe('验收核查官');
      expect(readback.convStatus).toBe(200);
      expect(readback.conv.data.conversationId).toBe(conversationId);
      expect(
        readback.conv.data.messages.some((m: { text: string }) => m.text.includes('Mode 2 重启持久化验证回执')),
      ).toBe(true);

      await freshPage.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
      await freshPage.getByRole('button', { name: '查看全部 Bot' }).click();
      await expect(freshPage.getByText('C4角色已升级v2').first()).toBeVisible();
    } finally {
      await freshPage.close();
    }
  });
});
