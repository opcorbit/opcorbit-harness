/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-C4 · P1-1 & P1-2 Security Gate, IP01 Reviewer 404 Isolation,
 * and Static Egress-Freedom Verification.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { IP01_INTERNAL_NOTICE, PLANE1_SESSION_TOKEN_HEADER } from '../../src/client-types.ts';
import { prepareIp01Host, readIp01Config, type Ip01Host } from '../../src/ip01-isolation.ts';
import { Plane1RuntimeServer } from '../../src/server.ts';
import { SystemClock } from '../../src/wb30/core/system-clock.ts';
import { createInMemoryWb30CoreHost, FixedClock, InMemoryOfflineExecutor } from '../../src/wb30/core/test-harness.ts';

const pgUrl = process.env.IP01_TEST_DATABASE_URL;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WB30_SRC_ROOT = path.resolve(__dirname, '../../src/wb30');

const FORBIDDEN_EGRESS_MODULES = new Set([
  'http',
  'node:http',
  'https',
  'node:https',
  'net',
  'node:net',
  'child_process',
  'node:child_process',
  'undici',
  'axios',
]);

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(full)));
    } else if (entry.isFile() && /\.(?:ts|tsx|mts|cts)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

describe('P1-1 & P1-2 · WB30 Opt-In Backend Gate & Anti-Egress Invariants', () => {
  const servers: Plane1RuntimeServer[] = [];
  const tempDirs: string[] = [];
  const originalUnifiedFlag = process.env.OPCORBIT_UNIFIED_WORKSPACE;

  afterEach(async () => {
    if (originalUnifiedFlag === undefined) {
      delete process.env.OPCORBIT_UNIFIED_WORKSPACE;
    } else {
      process.env.OPCORBIT_UNIFIED_WORKSPACE = originalUnifiedFlag;
    }
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await srv.stop().catch(() => {});
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('Flag OFF (default): returns 404 on /api/plane1/ip01/wb30/** and never creates wb30-state.json', async () => {
    delete process.env.OPCORBIT_UNIFIED_WORKSPACE;
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-wb30-off-'));
    tempDirs.push(dataDir);
    const token = `tok_${randomUUID()}`;

    const server = new Plane1RuntimeServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      sessionToken: token,
      serveHostApp: false,
    });
    servers.push(server);
    const addr = await server.start();
    expect(addr).toBeTruthy();

    expect(server.getWb30Runtime()).toBeUndefined();
    const stateFile = path.join(dataDir, 'wb30-state.json');
    expect(fs.existsSync(stateFile)).toBe(false);

    const headers = {
      [PLANE1_SESSION_TOKEN_HEADER]: token,
      origin: addr!.url,
      'content-type': 'application/json',
    };
    for (const [method, route] of [
      ['GET', '/api/plane1/ip01/wb30/home'],
      ['POST', '/api/plane1/ip01/wb30/home'],
      ['GET', '/api/plane1/ip01/wb30/bots'],
      ['POST', '/api/plane1/ip01/wb30/bots'],
      ['PATCH', '/api/plane1/ip01/wb30/bots/bot_cos/role'],
      ['DELETE', '/api/plane1/ip01/wb30/bookmarks/bm_1'],
    ] as const) {
      const res = await fetch(`${addr!.url}${route}`, {
        method,
        headers,
        body: method === 'GET' ? undefined : JSON.stringify({}),
      });
      expect(res.status, `${method} ${route} must 404 when flag OFF`).toBe(404);
    }

    // Legacy decision submit bridge remains a safe no-op when WB30 is disabled.
    const cardRes = await fetch(`${addr!.url}/api/plane1/decisions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'dec-flag-off-1',
        botId: 'bot_cos',
        runId: 'run-flag-off-1',
        taskId: 'task-flag-off-1',
        title: 'Flag OFF Decision',
        summary: 'Must commit without WB30 runtime',
      }),
    });
    expect(cardRes.status).toBe(201);
    const readRes = await fetch(`${addr!.url}/api/plane1/decisions/dec-flag-off-1/read`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(readRes.status).toBe(200);
    const submitRes = await fetch(`${addr!.url}/api/plane1/decisions/dec-flag-off-1/submit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: 'op-flag-off-bridge-noop',
        action: 'approve',
        expectedVersion: 1,
        expectedPolicyEpoch: 1,
        confirmedStage1At: '2026-12-31T01:00:00.000Z',
        confirmedStage2At: '2026-12-31T01:00:02.000Z',
        displayedNotice: IP01_INTERNAL_NOTICE,
      }),
    });
    expect(submitRes.status).toBe(200);

    // Zero wb30-state.json written anywhere in dataDir.
    expect(fs.existsSync(stateFile)).toBe(false);
  });

  it('P1-2 static egress scan: src/wb30/** has 0 network/process module imports or fetch() calls and counter-driven realModelCalls', async () => {
    const files = await collectTsFiles(WB30_SRC_ROOT);
    expect(files.length).toBeGreaterThanOrEqual(20);
    const violations: string[] = [];

    for (const filePath of files) {
      const content = await readFile(filePath, 'utf8');
      const rel = path.relative(WB30_SRC_ROOT, filePath);
      const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          if (FORBIDDEN_EGRESS_MODULES.has(node.moduleSpecifier.text)) {
            violations.push(`${rel}: forbidden import "${node.moduleSpecifier.text}"`);
          }
        } else if (
          ts.isCallExpression(node) &&
          node.arguments.length >= 1 &&
          ts.isStringLiteral(node.arguments[0]!) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
        ) {
          const spec = node.arguments[0]!.text;
          if (FORBIDDEN_EGRESS_MODULES.has(spec)) {
            violations.push(`${rel}: forbidden dynamic import/require "${spec}"`);
          }
        } else if (ts.isCallExpression(node)) {
          if (ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
            violations.push(`${rel}: forbidden fetch() call`);
          } else if (
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'fetch' &&
            ts.isIdentifier(node.expression.expression) &&
            (node.expression.expression.text === 'globalThis' ||
              node.expression.expression.text === 'window')
          ) {
            violations.push(`${rel}: forbidden ${node.expression.expression.text}.fetch() call`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(violations).toEqual([]);

    // Verify InMemoryOfflineExecutor uses a real counter field that round-trips via snapshots.
    const clock = new FixedClock('2026-12-31T01:00:00.000Z');
    const executor = new InMemoryOfflineExecutor(clock);
    expect(executor.realModelCalls).toBe(0);
    const snap = executor.captureSnapshot();
    expect(snap.realModelCalls).toBe(0);
    const restored = new InMemoryOfflineExecutor(clock, { ...snap, realModelCalls: 3 });
    expect(restored.realModelCalls).toBe(3);

    const host = createInMemoryWb30CoreHost();
    expect(host.listAllOutboxEvents()).toEqual([]);
  });

  it('P1-A SystemClock default & anti-rewind: default Plane1RuntimeServer({ enableWb30: true }) tracks live Date.now() (+400d safe) and never rewinds on snapshot reload', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-wb30-sysclock-'));
    tempDirs.push(dataDir);
    const token = `tok_${randomUUID()}`;
    const expectedTodayShanghai = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(Date.now()));
    const expectedYear = new Date(Date.now()).getUTCFullYear();

    // Boot 1: strictly NO `wb30` and NO `initialIso` passed.
    const server1 = new Plane1RuntimeServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      sessionToken: token,
      serveHostApp: false,
      enableWb30: true,
    });
    servers.push(server1);
    const addr1 = await server1.start();
    expect(addr1).toBeTruthy();

    const runtime1 = server1.getWb30Runtime()!;
    expect(runtime1).toBeDefined();
    expect(runtime1.host.clock).toBeInstanceOf(SystemClock);
    expect(runtime1.host.clock.timezone).toBe('Asia/Shanghai');
    expect(runtime1.host.clock.todayDateString()).toBe(expectedTodayShanghai);

    // Under +400d time-travel gate, prove we moved well past the legacy 2026-12-31 freeze.
    const shiftedDays = Number(process.env.OPCORBIT_TIME_TRAVEL_DAYS ?? '0');
    if (shiftedDays >= 399) {
      expect(expectedTodayShanghai).not.toBe('2026-12-31');
      expect(runtime1.host.clock.todayDateString()).not.toBe('2026-12-31');
      expect(new Date(runtime1.host.clock.nowMs()).getUTCFullYear()).toBe(expectedYear);
    }

    const headers = {
      [PLANE1_SESSION_TOKEN_HEADER]: token,
      origin: addr1!.url,
      'content-type': 'application/json',
    };

    // Verify seeded bots carry live SystemClock timestamps (P1-B live call sites).
    const botsRes = await fetch(
      `${addr1!.url}/api/plane1/ip01/wb30/bots?space=project&projectId=proj_default`,
      { headers },
    );
    expect(botsRes.status).toBe(200);
    const botsJson = (await botsRes.json()) as {
      data: { items: Array<{ botId: string; updatedAt: string }> };
    };
    expect(botsJson.data.items.length).toBeGreaterThan(0);
    const firstBot = botsJson.data.items[0]!;
    expect(Math.abs(Date.parse(firstBot.updatedAt) - Date.now())).toBeLessThan(60_000);
    const seededBotRecord = await runtime1.directoryStore.getBot('tenant_plane1_local', firstBot.botId);
    expect(seededBotRecord).not.toBeNull();
    expect(Math.abs(Date.parse(seededBotRecord!.createdAt) - Date.now())).toBeLessThan(60_000);
    const seededRole = await runtime1.roleStore.getRole('tenant_plane1_local', firstBot.botId);
    const seededAccess = await runtime1.accessStore.getBotAccess('tenant_plane1_local', firstBot.botId);
    const seededModel = await runtime1.modelStore.getBotModel('tenant_plane1_local', firstBot.botId);
    const seededKnowledge = await runtime1.knowledgeStore.getBot('tenant_plane1_local', firstBot.botId);
    expect(seededRole && Math.abs(Date.parse(seededRole.createdAt) - Date.now())).toBeLessThan(60_000);
    expect(seededAccess && Math.abs(Date.parse(seededAccess.createdAt) - Date.now())).toBeLessThan(60_000);
    expect(seededModel && Math.abs(Date.parse(seededModel.createdAt) - Date.now())).toBeLessThan(60_000);
    expect(seededKnowledge && Math.abs(Date.parse(seededKnowledge.updatedAt) - Date.now())).toBeLessThan(60_000);

    // Verify GET /wb30/home day & asOf follow live Asia/Shanghai todayDateString().
    const homeRes = await fetch(`${addr1!.url}/api/plane1/ip01/wb30/home`, { headers });
    expect(homeRes.status).toBe(200);
    const homeJson = (await homeRes.json()) as { data: { day: string; asOf: string } };
    expect(homeJson.data.day).toBe(expectedTodayShanghai);
    expect(Math.abs(Date.parse(homeJson.data.asOf) - Date.now())).toBeLessThan(60_000);

    // Verify newly created conversation & decision timestamps track live Date.now().
    const conv1Res = await fetch(`${addr1!.url}/api/plane1/ip01/wb30/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: `op-sysclock-conv1-${randomUUID().slice(0, 8)}`,
        space: { kind: 'project', projectId: 'proj_default' },
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: firstBot.botId,
        draftId: 'draft-sysclock-1',
        modelRevision: seededBotRecord!.modelRevision,
        firstMessage: {
          text: 'Verify live SystemClock conversation creation timestamp',
          attachmentIds: [],
          contextRevision: null,
          quoteRefs: [],
        },
      }),
    });
    expect(conv1Res.status).toBe(201);
    const conv1Json = (await conv1Res.json()) as {
      data: { conversationId: string; receipt: { committedAt: string } };
    };
    const conv1Read = await fetch(
      `${addr1!.url}/api/plane1/ip01/wb30/conversations/${encodeURIComponent(conv1Json.data.conversationId)}?spaceKind=project&projectId=proj_default&botId=${encodeURIComponent(firstBot.botId)}`,
      { headers },
    );
    expect(conv1Read.status).toBe(200);
    const conv1ReadJson = (await conv1Read.json()) as {
      data: { messages: Array<{ createdAt: string }> };
    };
    const msg1CreatedAt = conv1ReadJson.data.messages[0]!.createdAt;
    expect(Math.abs(Date.parse(msg1CreatedAt) - Date.now())).toBeLessThan(60_000);
    expect(new Date(msg1CreatedAt).getUTCFullYear()).toBe(expectedYear);

    const decRes = await fetch(`${addr1!.url}/api/plane1/decisions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: `dec-sysclock-${randomUUID().slice(0, 8)}`,
        botId: firstBot.botId,
        runId: 'run-sysclock-1',
        taskId: 'task-sysclock-1',
        title: 'Live Clock Decision',
        summary: 'Must use live clock timestamp',
      }),
    });
    expect(decRes.status).toBe(201);
    const decJson = (await decRes.json()) as { card: { createdAt: string } };
    expect(Math.abs(Date.parse(decJson.card.createdAt) - Date.now())).toBeLessThan(60_000);
    expect(new Date(decJson.card.createdAt).getUTCFullYear()).toBe(expectedYear);

    // Stop boot 1, inject a historical `clockIso` into persisted `wb30-state.json`,
    // and verify boot 2 restores state WITHOUT rewinding live SystemClock.
    await server1.stop();
    servers.pop();

    const stateFile = path.join(dataDir, 'wb30-state.json');
    expect(fs.existsSync(stateFile)).toBe(true);
    const rawSnapshot = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
      clockIso: string;
      [key: string]: unknown;
    };
    const historicalIso = '2026-12-31T01:00:00.000Z';
    rawSnapshot.clockIso = historicalIso;
    fs.writeFileSync(stateFile, JSON.stringify(rawSnapshot), 'utf8');

    const server2 = new Plane1RuntimeServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      sessionToken: token,
      serveHostApp: false,
      enableWb30: true,
    });
    servers.push(server2);
    const addr2 = await server2.start();
    expect(addr2).toBeTruthy();

    const runtime2 = server2.getWb30Runtime()!;
    expect(runtime2.restoredFromSnapshot).toBe(true);
    expect(runtime2.host.clock).toBeInstanceOf(SystemClock);
    expect(runtime2.host.clock.todayDateString()).toBe(expectedTodayShanghai);

    const headers2 = {
      [PLANE1_SESSION_TOKEN_HEADER]: token,
      origin: addr2!.url,
      'content-type': 'application/json',
    };
    // Prior conversation survives restart.
    const restoredRead = await fetch(
      `${addr2!.url}/api/plane1/ip01/wb30/conversations/${encodeURIComponent(conv1Json.data.conversationId)}?spaceKind=project&projectId=proj_default&botId=${encodeURIComponent(firstBot.botId)}`,
      { headers: headers2 },
    );
    expect(restoredRead.status).toBe(200);

    // New conversation after restart MUST use live SystemClock, NEVER historicalIso.
    const conv2Res = await fetch(`${addr2!.url}/api/plane1/ip01/wb30/conversations`, {
      method: 'POST',
      headers: headers2,
      body: JSON.stringify({
        operationId: `op-sysclock-conv2-${randomUUID().slice(0, 8)}`,
        space: { kind: 'project', projectId: 'proj_default' },
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: firstBot.botId,
        draftId: 'draft-sysclock-2',
        modelRevision: seededBotRecord!.modelRevision,
        firstMessage: {
          text: 'Verify restart recovery never rewinds live SystemClock',
          attachmentIds: [],
          contextRevision: null,
          quoteRefs: [],
        },
      }),
    });
    expect(conv2Res.status).toBe(201);
    const conv2Json = (await conv2Res.json()) as {
      data: { conversationId: string };
    };
    const conv2Read = await fetch(
      `${addr2!.url}/api/plane1/ip01/wb30/conversations/${encodeURIComponent(conv2Json.data.conversationId)}?spaceKind=project&projectId=proj_default&botId=${encodeURIComponent(firstBot.botId)}`,
      { headers: headers2 },
    );
    expect(conv2Read.status).toBe(200);
    const conv2ReadJson = (await conv2Read.json()) as {
      data: { messages: Array<{ createdAt: string }> };
    };
    const msg2CreatedAt = conv2ReadJson.data.messages[0]!.createdAt;
    expect(msg2CreatedAt).not.toBe(historicalIso);
    expect(Math.abs(Date.parse(msg2CreatedAt) - Date.now())).toBeLessThan(60_000);
    expect(new Date(msg2CreatedAt).getUTCFullYear()).toBe(expectedYear);
  });
});

async function allocateLoopbackPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const addr = srv.address();
  await new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())));
  if (!addr || typeof addr === 'string') throw new Error('Failed to allocate loopback port');
  return addr.port;
}

describe.skipIf(!pgUrl)('P1-1 · IP01 Real PG18 Flag OFF & Reviewer 404 Isolation', () => {
  const tenantId = `tenant_wb30_gate_${randomUUID().slice(0, 8)}`;
  const projectId = `proj_wb30_gate_${randomUUID().slice(0, 8)}`;
  const ownerId = 'actor_wb30_gate_owner';
  const reviewerId = 'actor_wb30_gate_reviewer';
  const ownerToken = randomUUID();
  const reviewerToken = randomUUID();

  let admin: Pool;
  let pool: Pool;
  let database: string;
  let rootOff: string;
  let rootOn: string;
  let hostOff: Ip01Host | undefined;
  let hostOn: Ip01Host | undefined;
  let serverOff: Plane1RuntimeServer | undefined;
  let serverOn: Plane1RuntimeServer | undefined;

  afterEach(async () => {
    await serverOff?.stop().catch(() => {});
    await serverOn?.stop().catch(() => {});
    await hostOff?.stop().catch(() => {});
    await hostOn?.stop().catch(() => {});
    serverOff = undefined;
    serverOn = undefined;
    hostOff = undefined;
    hostOn = undefined;
    await pool?.end().catch(() => {});
    if (admin && database) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => {});
      await admin.end().catch(() => {});
    }
    if (rootOff) await rm(rootOff, { recursive: true, force: true }).catch(() => {});
    if (rootOn) await rm(rootOn, { recursive: true, force: true }).catch(() => {});
  });

  async function setupIp01Db(): Promise<{ dbUrl: string; pgIdentity: string }> {
    const parsed = new URL(pgUrl!);
    admin = new Pool({ connectionString: parsed.href });
    database = `ip01_wb30_gate_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    await admin.query(`CREATE DATABASE "${database}"`);
    parsed.pathname = `/${database}`;
    const dbUrl = parsed.href;
    pool = new Pool({ connectionString: dbUrl });

    const migrationsDir = path.resolve(__dirname, '../../../../db/migrations');
    for (const file of (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort()) {
      await pool.query(await readFile(path.join(migrationsDir, file), 'utf8'));
    }
    await pool.query('INSERT INTO tenants (id, display_name) VALUES ($1, $1)', [tenantId]);
    for (const actor of [ownerId, reviewerId]) {
      await pool.query(
        `INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids)
         VALUES ($1, $2, $1, 'sme_owner', $3)`,
        [actor, tenantId, JSON.stringify([projectId])],
      );
    }
    const { rows } = await pool.query<{ identity: string }>(
      "SELECT system_identifier::text || ':' || current_database() AS identity FROM pg_catalog.pg_control_system()",
    );
    const pgIdentity = rows[0]?.identity;
    if (!pgIdentity) throw new Error('Missing pg identity');
    await pool.query(
      `CREATE TABLE public.ip01_deployment_nodes
       (deployment_id text, node_id text, host_id text, root_path text, runtime_url text)`,
    );
    return { dbUrl, pgIdentity };
  }

  it('enforces Flag OFF 404 + zero wb30-state.json AND Flag ON reviewer 404 / owner 200 across all WB30 routes', async () => {
    const { dbUrl, pgIdentity } = await setupIp01Db();
    rootOff = await mkdtemp(path.join(process.cwd(), '.ip01-wb30-gate-off-'));
    rootOn = await mkdtemp(path.join(process.cwd(), '.ip01-wb30-gate-on-'));
    const depOff = `dep-off-${randomUUID().slice(0, 6)}`;
    const depOn = `dep-on-${randomUUID().slice(0, 6)}`;

    // 1. Flag OFF in IP01 mode: both owner and reviewer get 404, 0 wb30-state.json created
    const portOff = await allocateLoopbackPort();
    const urlOff = `http://127.0.0.1:${portOff}`;
    await pool.query('INSERT INTO public.ip01_deployment_nodes VALUES ($1,$2,$3,$4,$5)', [
      depOff,
      'node-off',
      os.hostname(),
      rootOff,
      urlOff,
    ]);
    hostOff = await prepareIp01Host(
      readIp01Config({
        NODE_ENV: 'test',
        IP01_ROOT: rootOff,
        IP01_PG_URL: dbUrl,
        IP01_PG: pgIdentity,
        IP01_NODE: 'node-off',
        IP01_DEPLOYMENT_ID: depOff,
        IP01_CHANNELS: 'offline-stub',
        PLANE1_PORT: String(portOff),
        PLANE1_RUNTIME_URL: urlOff,
      }),
    );
    expect(hostOff.status().state).toBe('ready');

    const prevFlag = process.env.OPCORBIT_UNIFIED_WORKSPACE;
    delete process.env.OPCORBIT_UNIFIED_WORKSPACE;
    try {
      serverOff = new Plane1RuntimeServer({
        host: '127.0.0.1',
        port: portOff,
        dataDir: rootOff,
        tenantId,
        defaultActorId: ownerId,
        sessionToken: ownerToken,
        serveHostApp: false,
        ip01: {
          host: hostOff,
          pool,
          projectId,
          reviewerTokens: { [reviewerId]: reviewerToken },
        },
      });
    } finally {
      if (prevFlag !== undefined) process.env.OPCORBIT_UNIFIED_WORKSPACE = prevFlag;
    }

    const addrOff = await serverOff.start();
    expect(addrOff).toBeTruthy();
    expect(serverOff.getWb30Runtime()).toBeUndefined();
    expect(fs.existsSync(path.join(rootOff, 'wb30-state.json'))).toBe(false);

    for (const tok of [ownerToken, reviewerToken]) {
      for (const method of ['GET', 'POST'] as const) {
        const res = await fetch(`${addrOff!.url}/api/plane1/ip01/wb30/home`, {
          method,
          headers: {
            [PLANE1_SESSION_TOKEN_HEADER]: tok,
            origin: addrOff!.url,
            'content-type': 'application/json',
          },
          body: method === 'GET' ? undefined : JSON.stringify({}),
        });
        expect(res.status, `Flag OFF ${method} /wb30/home`).toBe(404);
      }
    }
    expect(fs.existsSync(path.join(rootOff, 'wb30-state.json'))).toBe(false);
    await serverOff.stop();
    serverOff = undefined;
    await hostOff.stop();
    hostOff = undefined;

    // 2. Flag ON in IP01 mode: owner gets 200, reviewer gets 404 (0 owner data leaked, 0 grantActor!)
    await pool.query('DELETE FROM public.ip01_deployment_nodes');
    const portOn = await allocateLoopbackPort();
    const urlOn = `http://127.0.0.1:${portOn}`;
    await pool.query('INSERT INTO public.ip01_deployment_nodes VALUES ($1,$2,$3,$4,$5)', [
      depOn,
      'node-on',
      os.hostname(),
      rootOn,
      urlOn,
    ]);
    hostOn = await prepareIp01Host(
      readIp01Config({
        NODE_ENV: 'test',
        IP01_ROOT: rootOn,
        IP01_PG_URL: dbUrl,
        IP01_PG: pgIdentity,
        IP01_NODE: 'node-on',
        IP01_DEPLOYMENT_ID: depOn,
        IP01_CHANNELS: 'offline-stub',
        PLANE1_PORT: String(portOn),
        PLANE1_RUNTIME_URL: urlOn,
      }),
    );
    expect(hostOn.status().state).toBe('ready');

    serverOn = new Plane1RuntimeServer({
      host: '127.0.0.1',
      port: portOn,
      dataDir: rootOn,
      tenantId,
      defaultActorId: ownerId,
      sessionToken: ownerToken,
      serveHostApp: false,
      enableWb30: true,
      ip01: {
        host: hostOn,
        pool,
        projectId,
        reviewerTokens: { [reviewerId]: reviewerToken },
      },
    });
    const addrOn = await serverOn.start();
    expect(addrOn).toBeTruthy();

    const wb30 = serverOn.getWb30Runtime()!;
    expect(wb30).toBeDefined();

    // Seed an owner project-space conversation + decision source so reviewer leakage would be unmistakable.
    const ownerSecretMarker = `OWNER_PRIVATE_PROJECT_MARKER_${randomUUID()}`;
    const seededConv = await fetch(`${addrOn!.url}/api/plane1/ip01/wb30/conversations`, {
      method: 'POST',
      headers: {
        [PLANE1_SESSION_TOKEN_HEADER]: ownerToken,
        origin: addrOn!.url,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        operationId: `op-gate-conv-${randomUUID().slice(0, 8)}`,
        space: { kind: 'project', projectId },
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot_cos',
        draftId: 'draft_gate_owner_1',
        modelRevision: 'modelrev-1',
        firstMessage: {
          text: ownerSecretMarker,
          attachmentIds: [],
          contextRevision: null,
          quoteRefs: [],
        },
      }),
    });
    expect(seededConv.status).toBe(201);
    const seededConvBody = (await seededConv.json()) as {
      data: { conversationId: string; userMessageId: string };
    };
    const cid = seededConvBody.data.conversationId;
    const decId = 'dec-gate-owner-1';
    wb30.homeStore.seedDecision({
      tenantId,
      decisionId: decId,
      botId: 'bot_cos',
      space: { kind: 'project', projectId },
      ownerActorId: ownerId,
      decisionVersion: 1,
      revision: 'dec-rev-1',
      policyEpoch: 1,
      title: 'Owner Decision Secret',
      summary: ownerSecretMarker,
      serverState: 'pending',
      unreadByActorIds: [ownerId],
      dueDay: '2026-12-31',
      updatedAt: '2026-12-31T01:00:00.000Z',
    });
    wb30.homeStore.seedDecisionSource({
      tenantId,
      decisionId: decId,
      decisionVersion: 1,
      verified: true,
      verifiedAt: '2026-12-31T01:00:00.000Z',
      originalSource: {
        space: { kind: 'project', projectId },
        botId: 'bot_cos',
        conversationId: cid,
        messageId: seededConvBody.data.userMessageId,
        revision: 'msg-rev-1',
      },
      authorId: ownerId,
      createdAt: '2026-12-31T01:00:00.000Z',
      text: ownerSecretMarker,
    });

    const targetRoutes = [
      `/api/plane1/ip01/wb30/home?day=2026-12-31&tz=Asia%2FShanghai`,
      `/api/plane1/ip01/wb30/conversations/${encodeURIComponent(cid)}?spaceKind=project&projectId=${encodeURIComponent(projectId)}&botId=bot_cos`,
      `/api/plane1/ip01/wb30/decisions/${encodeURIComponent(decId)}/source`,
      `/api/plane1/ip01/wb30/bots?space=project&projectId=${encodeURIComponent(projectId)}`,
      `/api/plane1/ip01/wb30/bots/bot_cos/overview?space=project&projectId=${encodeURIComponent(projectId)}`,
      `/api/plane1/ip01/wb30/bots/bot_cos/role?space=project&projectId=${encodeURIComponent(projectId)}`,
      `/api/plane1/ip01/wb30/bots/bot_cos/access/audit?space=project&projectId=${encodeURIComponent(projectId)}`,
      `/api/plane1/ip01/wb30/bots/bot_cos/model?space=project&projectId=${encodeURIComponent(projectId)}`,
      `/api/plane1/ip01/wb30/bots/bot_cos/usage?from=2026-12-01&to=2026-12-31&space=project&projectId=${encodeURIComponent(projectId)}`,
      `/api/plane1/ip01/wb30/bots/bot_cos/knowledge?space=project&projectId=${encodeURIComponent(projectId)}`,
    ];

    // Reviewer MUST get 404 (or 403) on BOTH GET and POST across all Wave A + Wave B1-B4 endpoints with ZERO owner data leaked.
    for (const route of targetRoutes) {
      for (const method of ['GET', 'POST'] as const) {
        const res = await fetch(`${addrOn!.url}${route}`, {
          method,
          headers: {
            [PLANE1_SESSION_TOKEN_HEADER]: reviewerToken,
            origin: addrOn!.url,
            'content-type': 'application/json',
          },
          body: method === 'GET' ? undefined : JSON.stringify({}),
        });
        const text = await res.text();
        expect([403, 404], `Reviewer ${method} ${route} returned ${res.status}: ${text}`).toContain(
          res.status,
        );
        expect(text).not.toContain(ownerSecretMarker);
        expect(text).not.toContain(cid);
      }
    }

    // Reviewer must NEVER have been auto-granted into wb30Runtime.host.
    const reviewerAuth = await wb30.host.authorizeActor(
      {
        tenantId,
        actorId: reviewerId,
        role: 'reviewer',
        deploymentId: depOn,
        bootGeneration: 1,
        policyEpoch: 1,
        controlEpoch: 1,
      },
      { kind: 'project', projectId },
    );
    expect(reviewerAuth.ok).toBe(false);

    // Owner MUST still receive 200 across all 10 Wave A + Wave B1-B4 endpoints.
    for (const route of targetRoutes) {
      const res = await fetch(`${addrOn!.url}${route}`, {
        method: 'GET',
        headers: {
          [PLANE1_SESSION_TOKEN_HEADER]: ownerToken,
          origin: addrOn!.url,
        },
      });
      expect(res.status, `Owner GET ${route} expected 200`).toBe(200);
    }
  });
});
