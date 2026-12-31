#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Persistent Phase-2 Live Preview Launcher & Headless Chromium Smoke Verifier.
 *
 * Dedicated Isolated Ports (zero overlap with protected 3030/3039/3049 or 54330/54339):
 * - Web UI:       http://127.0.0.1:3041/cockpit
 * - Runtime API:  http://127.0.0.1:19549  (persistent `wb30StateFile` on disk)
 * - PostgreSQL18: 127.0.0.1:54341         (Stage 01 + `wb30/migrations.sql`)
 *
 * Usage:
 *   pnpm exec tsx tests/support/wb30-fixtures/preview-3041.ts --start [--state-dir <dir>] [--pids-file <path>]
 *   pnpm exec tsx tests/support/wb30-fixtures/preview-3041.ts --smoke [--pids-file <path>]
 *   pnpm exec tsx tests/support/wb30-fixtures/preview-3041.ts --status [--pids-file <path>]
 *   pnpm exec tsx tests/support/wb30-fixtures/preview-3041.ts --stop [--pids-file <path>]
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { Pool } from 'pg';
import { IP01_INTERNAL_NOTICE } from '../../../packages/plane1-cockpit-runtime/src/client-types.ts';
import { prepareIp01Host, readIp01Config } from '../../../packages/plane1-cockpit-runtime/src/ip01-isolation.ts';
import { createWb30Runtime } from '../../../packages/plane1-cockpit-runtime/src/wb30/index.ts';
import { loadPlane1RuntimeServerCtor } from './runtime-loader.ts';
import {
  WB30_FIXTURE_TIMEZONE,
  WB30_PREVIEW_PG_PORT,
  WB30_PREVIEW_RUNTIME_PORT,
  WB30_PREVIEW_WEB_PORT,
  WB30_PROJECT_BUYCN,
  WB30_PROJECT_OPCORBIT,
  assertPortNotProtected,
} from './catalog.ts';
import {
  REPO_ROOT,
  applyAllMigrationsToDatabase,
  buildDbUrl,
  ensurePg18ClusterStarted,
  readPgClusterPid,
  seedIp01PgRecords,
  stopPg18Cluster,
} from './pg18-cluster.ts';
import { seedPreview3041Workspace } from './seeder.ts';

const __filename = fileURLToPath(import.meta.url);

const PREVIEW_TENANT_ID = 'wb30-preview-tenant';
const PREVIEW_OWNER_ID = 'wb30-preview-owner';
const PREVIEW_DB_NAME = 'opcorbit_wb30_preview';
const PREVIEW_DEPLOYMENT_ID = 'wb30-preview-3041';
const PREVIEW_NODE_ID = 'wb30-preview-node-3041';

export interface Preview3041Paths {
  readonly stateDir: string;
  readonly pidsFile: string;
  readonly pgDataDir: string;
  readonly runtimeDataDir: string;
  readonly wb30StateFile: string;
  readonly tokenFile: string;
  readonly pgLogFile: string;
  readonly runtimeLogFile: string;
  readonly webLogFile: string;
}

export interface Preview3041Manifest {
  readonly startedAt: string;
  readonly buildId: string;
  readonly webUrl: string;
  readonly webPort: number;
  readonly webPid: number;
  readonly runtimeUrl: string;
  readonly runtimePort: number;
  readonly runtimePid: number;
  readonly pgPort: number;
  readonly pgPid: number | null;
  readonly pgDatabase: string;
  readonly pgDataDir: string;
  readonly runtimeDataDir: string;
  readonly wb30StateFile: string;
  readonly logs: {
    readonly pg: string;
    readonly runtime: string;
    readonly web: string;
  };
}

function resolvePreviewPaths(args?: Readonly<{
  stateDir?: string;
  pidsFile?: string;
}>): Preview3041Paths {
  const labBase = path.join(os.homedir(), 'workspace', '_lab', 'wb1230-be');
  const stateDir = path.resolve(args?.stateDir ?? path.join(labBase, 'preview-3041'));
  const pidsFile = path.resolve(args?.pidsFile ?? path.join(labBase, 'preview-3041-pids.json'));
  return {
    stateDir,
    pidsFile,
    pgDataDir: path.join(stateDir, 'pgdata'),
    runtimeDataDir: path.join(stateDir, 'runtime-data'),
    wb30StateFile: path.join(stateDir, 'runtime-data', 'wb30-state.json'),
    tokenFile: path.join(stateDir, 'runtime-data', '.session-token'),
    pgLogFile: path.join(stateDir, 'logs', 'pg18-54341.log'),
    runtimeLogFile: path.join(stateDir, 'logs', 'runtime-19549.log'),
    webLogFile: path.join(stateDir, 'logs', 'web-3041.log'),
  };
}

function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForHttpStatus(url: string, expectedStatus: number, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2_500) });
      void res.body?.cancel();
      if (res.status === expectedStatus) return true;
    } catch {
      // Keep polling
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function readOrCreateSessionToken(tokenFile: string): string {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  if (fs.existsSync(tokenFile)) {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing.length >= 24) return existing;
  }
  const fresh = randomBytes(24).toString('hex');
  fs.writeFileSync(tokenFile, fresh + '\n', { mode: 0o600 });
  return fresh;
}

async function ensurePreviewDatabase(paths: Preview3041Paths): Promise<{
  pgUrl: string;
  pgIdentity: string;
  wb30TableCount: number;
}> {
  assertPortNotProtected(WB30_PREVIEW_PG_PORT, 'pg');
  ensurePg18ClusterStarted({
    port: WB30_PREVIEW_PG_PORT,
    pgDataDir: paths.pgDataDir,
    logFile: paths.pgLogFile,
  });

  const admin = new Pool({ connectionString: buildDbUrl(WB30_PREVIEW_PG_PORT, 'postgres') });
  let createdFresh = false;
  try {
    const exists = await admin.query<{ exists: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = $1) AS exists',
      [PREVIEW_DB_NAME],
    );
    if (!exists.rows[0]?.exists) {
      await admin.query(`CREATE DATABASE "${PREVIEW_DB_NAME}"`);
      createdFresh = true;
    }
  } finally {
    await admin.end();
  }

  const pgUrl = buildDbUrl(WB30_PREVIEW_PG_PORT, PREVIEW_DB_NAME);
  let wb30TableCount = 33;
  if (createdFresh) {
    const mig = await applyAllMigrationsToDatabase(pgUrl);
    wb30TableCount = mig.wb30TableCount;
  }

  fs.mkdirSync(paths.runtimeDataDir, { recursive: true });
  const runtimeUrl = `http://127.0.0.1:${WB30_PREVIEW_RUNTIME_PORT}`;
  const pgIdentity = await seedIp01PgRecords({
    pgUrl,
    tenantId: PREVIEW_TENANT_ID,
    ownerActorId: PREVIEW_OWNER_ID,
    allowedProjectIds: [WB30_PROJECT_OPCORBIT, WB30_PROJECT_BUYCN],
    deploymentId: PREVIEW_DEPLOYMENT_ID,
    nodeId: PREVIEW_NODE_ID,
    rootPath: paths.runtimeDataDir,
    runtimeUrl,
    conversations: [
      {
        conversationId: 'wb30-trial-chat',
        projectId: WB30_PROJECT_OPCORBIT,
        botId: 'bot_researcher',
        title: '首批试用方案',
        updatedAt: '2026-12-31T00:16:00.000Z',
        messages: [
          {
            messageId: 'wb30-message-1',
            role: 'user',
            content: '根据《试用报名表.xlsx》和《支持排班.xlsx》，20 家客户已经报名，首批怎么选？',
            createdAt: '2026-12-31T00:10:00.000Z',
          },
          {
            messageId: 'wb30-answer-1',
            role: 'assistant',
            content: '建议选 4 家老客户和 2 家新客户，首批共 6 家开展试用（基于报名汇总 2–21 行与本周排班 B2:C3）。',
            createdAt: '2026-12-31T00:11:00.000Z',
          },
          {
            messageId: 'wb30-message-2',
            role: 'user',
            content: '把首批试用建议整理成可执行任务清单，邀请邮件先留草稿。',
            createdAt: '2026-12-31T00:15:00.000Z',
          },
          {
            messageId: 'wb30-answer-2',
            role: 'assistant',
            content: '已生成《首批试用建议》（草稿 v1），建议先创建前 2 项任务，客户邀请邮件保留在私聊草稿不外发。',
            createdAt: '2026-12-31T00:16:00.000Z',
          },
        ],
      },
    ],
  });

  return { pgUrl, pgIdentity, wb30TableCount };
}

async function runPreviewRuntimeForeground(paths: Preview3041Paths): Promise<void> {
  assertPortNotProtected(WB30_PREVIEW_RUNTIME_PORT, 'web');
  assertPortNotProtected(WB30_PREVIEW_PG_PORT, 'pg');

  const { pgUrl, pgIdentity } = await ensurePreviewDatabase(paths);
  const sessionToken = readOrCreateSessionToken(paths.tokenFile);
  const runtimeUrl = `http://127.0.0.1:${WB30_PREVIEW_RUNTIME_PORT}`;

  const wb30Runtime = createWb30Runtime({
    timezone: WB30_FIXTURE_TIMEZONE,
    stateFile: paths.wb30StateFile,
    defaultEstimatedRunCostCents: 10,
  });
  await seedPreview3041Workspace(
    wb30Runtime,
    PREVIEW_TENANT_ID,
    PREVIEW_OWNER_ID,
    WB30_PROJECT_OPCORBIT,
  );

  const ip01Config = readIp01Config({
    NODE_ENV: 'production',
    IP01_ROOT: paths.runtimeDataDir,
    IP01_PG_URL: pgUrl,
    IP01_PG: pgIdentity,
    IP01_NODE: PREVIEW_NODE_ID,
    IP01_DEPLOYMENT_ID: PREVIEW_DEPLOYMENT_ID,
    IP01_CHANNELS: 'offline-stub',
    PLANE1_PORT: String(WB30_PREVIEW_RUNTIME_PORT),
    PLANE1_RUNTIME_URL: runtimeUrl,
  });
  const ip01Host = await prepareIp01Host(ip01Config);
  if (ip01Host.status().state !== 'ready') {
    await ip01Host.stop();
    throw new Error(`Preview IP01 host not ready: ${ip01Host.status().reason}`);
  }

  const pool = new Pool({ connectionString: pgUrl, max: 10 });
  const Plane1RuntimeServer = await loadPlane1RuntimeServerCtor();
  const server = new Plane1RuntimeServer({
    host: '127.0.0.1',
    port: WB30_PREVIEW_RUNTIME_PORT,
    dataDir: paths.runtimeDataDir,
    tenantId: PREVIEW_TENANT_ID,
    defaultActorId: PREVIEW_OWNER_ID,
    sessionToken,
    allowedOrigins: [
      `http://127.0.0.1:${WB30_PREVIEW_WEB_PORT}`,
      `http://localhost:${WB30_PREVIEW_WEB_PORT}`,
      runtimeUrl,
    ],
    serveHostApp: false,
    enableWb30: true,
    wb30: wb30Runtime,
    wb30StateFile: paths.wb30StateFile,
    wb30ProjectId: WB30_PROJECT_OPCORBIT,
    ip01: {
      host: ip01Host,
      pool,
      projectId: WB30_PROJECT_OPCORBIT,
    },
  });

  if (!server.decisionStore.hasCard('wb30-trial-decision')) {
    server.decisionStore.createCard({
      id: 'wb30-trial-decision',
      botId: 'bot_researcher',
      runId: 'run-preview-3041-decision',
      taskId: 'task-preview-3041-decision',
      title: '本周先邀请 6 家客户试用吗？',
      summary: '建议优先邀请 4 家老客户和 2 家新客户开展首批试用；确认后邀请须另行确认发送。',
      targetLabel: 'OpcOrbit · 首批试用方案',
      requiresDoubleConfirm: false,
      options: [
        { id: 'opt-6', label: '首批安排 6 家', description: '4 家老客户 + 2 家新客户，不自动发送邀请' },
        { id: 'opt-adjust', label: '调整名额', description: '返回修改试用名额' },
        { id: 'opt-no', label: '暂不开展试用', description: '推迟本周试用安排' },
      ],
    });
    server.decisionStore.markRead({ cardId: 'wb30-trial-decision', actorId: PREVIEW_OWNER_ID });
  }

  const addr = await server.start();
  if (!addr) {
    await pool.end();
    await ip01Host.stop();
    throw new Error('Failed to start preview 3041 Plane1RuntimeServer');
  }
  console.log(
    `[preview-3041-runtime] Ready at ${addr.url} (restoredFromSnapshot=${wb30Runtime.restoredFromSnapshot}, stateFile=${paths.wb30StateFile})`,
  );

  const shutdown = async () => {
    await server.stop().catch(() => {});
    await pool.end().catch(() => {});
    await ip01Host.stop().catch(() => {});
    process.exit(0);
  };
  process.once('SIGTERM', () => {
    void shutdown();
  });
  process.once('SIGINT', () => {
    void shutdown();
  });
}

async function stopPreview3041(paths: Preview3041Paths): Promise<void> {
  if (fs.existsSync(paths.pidsFile)) {
    try {
      const m = JSON.parse(fs.readFileSync(paths.pidsFile, 'utf8')) as Partial<Preview3041Manifest>;
      for (const pid of [m.webPid, m.runtimePid]) {
        if (pid && isPidAlive(pid)) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch {
            // Ignore
          }
          const deadline = Date.now() + 8_000;
          while (Date.now() < deadline && isPidAlive(pid)) {
            await new Promise((r) => setTimeout(r, 100));
          }
        }
      }
    } catch {
      // Ignore corrupt manifest
    }
  }
  stopPg18Cluster(paths.pgDataDir, WB30_PREVIEW_PG_PORT);
}

async function startPreview3041(paths: Preview3041Paths): Promise<Preview3041Manifest> {
  assertPortNotProtected(WB30_PREVIEW_WEB_PORT, 'web');
  assertPortNotProtected(WB30_PREVIEW_RUNTIME_PORT, 'web');
  assertPortNotProtected(WB30_PREVIEW_PG_PORT, 'pg');

  const buildIdFile = path.join(REPO_ROOT, '.next', 'BUILD_ID');
  if (!fs.existsSync(buildIdFile)) {
    throw new Error('Missing .next/BUILD_ID. Run `OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT=1 pnpm run build` first.');
  }
  const buildId = fs.readFileSync(buildIdFile, 'utf8').trim();

  await stopPreview3041(paths);
  await ensurePreviewDatabase(paths);
  const sessionToken = readOrCreateSessionToken(paths.tokenFile);

  fs.mkdirSync(path.dirname(paths.runtimeLogFile), { recursive: true });

  // 1. Launch persistent detached runtime server on 127.0.0.1:19549
  const runtimeLogFd = fs.openSync(paths.runtimeLogFile, 'a');
  const runtimeChild = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      __filename,
      '--runtime-foreground',
      '--state-dir',
      paths.stateDir,
      '--pids-file',
      paths.pidsFile,
    ],
    {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ['ignore', runtimeLogFd, runtimeLogFd],
      env: process.env,
    },
  );
  fs.closeSync(runtimeLogFd);
  runtimeChild.unref();

  const runtimeUrl = `http://127.0.0.1:${WB30_PREVIEW_RUNTIME_PORT}`;
  const runtimeOk = await waitForHttpStatus(`${runtimeUrl}/api/plane1/health`, 200, 30_000);
  if (!runtimeOk) {
    throw new Error(`Preview runtime on ${runtimeUrl} failed to become healthy`);
  }

  // 2. Launch persistent detached Next.js server on 127.0.0.1:3041
  const webLogFd = fs.openSync(paths.webLogFile, 'a');
  const nextBin = path.join(REPO_ROOT, 'node_modules', 'next', 'dist', 'bin', 'next');
  const webChild = spawn(
    process.execPath,
    [nextBin, 'start', '-H', '127.0.0.1', '-p', String(WB30_PREVIEW_WEB_PORT)],
    {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ['ignore', webLogFd, webLogFd],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
        OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT: '1',
        OPCORBIT_UNIFIED_WORKSPACE: '1',
        OPCORBIT_IP01_PREVIEW: '1',
        OPCORBIT_WORKBENCH_NAME: 'Zane',
        OPCORBIT_WORKBENCH_PROJECT: 'OpcOrbit',
        PLANE1_RUNTIME_URL: runtimeUrl,
        PLANE1_SESSION_TOKEN: sessionToken,
      },
    },
  );
  fs.closeSync(webLogFd);
  webChild.unref();

  const webUrl = `http://127.0.0.1:${WB30_PREVIEW_WEB_PORT}/cockpit`;
  const webOk = await waitForHttpStatus(webUrl, 200, 30_000);
  if (!webOk) {
    throw new Error(`Preview Next.js server on ${webUrl} failed to return HTTP 200`);
  }

  const manifest: Preview3041Manifest = {
    startedAt: new Date().toISOString(),
    buildId,
    webUrl,
    webPort: WB30_PREVIEW_WEB_PORT,
    webPid: webChild.pid!,
    runtimeUrl,
    runtimePort: WB30_PREVIEW_RUNTIME_PORT,
    runtimePid: runtimeChild.pid!,
    pgPort: WB30_PREVIEW_PG_PORT,
    pgPid: readPgClusterPid(paths.pgDataDir),
    pgDatabase: PREVIEW_DB_NAME,
    pgDataDir: paths.pgDataDir,
    runtimeDataDir: paths.runtimeDataDir,
    wb30StateFile: paths.wb30StateFile,
    logs: {
      pg: paths.pgLogFile,
      runtime: paths.runtimeLogFile,
      web: paths.webLogFile,
    },
  };
  fs.mkdirSync(path.dirname(paths.pidsFile), { recursive: true });
  fs.writeFileSync(paths.pidsFile, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 });
  return manifest;
}

async function smokeTestPreview3041(): Promise<void> {
  const origin = `http://127.0.0.1:${WB30_PREVIEW_WEB_PORT}`;

  // 1. Verify protected 3030 & 3039 remain HTTP 200 untouched
  const protectedStatuses: Record<string, number> = {};
  for (const port of [3030, 3039]) {
    const r = await fetch(`http://127.0.0.1:${port}/cockpit`, { redirect: 'manual' });
    void r.body?.cancel();
    protectedStatuses[String(port)] = r.status;
    if (r.status !== 200) {
      throw new Error(`Protected preview http://127.0.0.1:${port}/cockpit returned HTTP ${r.status}`);
    }
  }

  // 2. Verify live backend API routes through same-origin 3041 BFF proxy (all must be HTTP 200)
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: WB30_FIXTURE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  // Discover real seeded artifactRef from C02 conversation so C05 plan smoke check hits real backing artifact
  const convRes = await fetch(
    `${origin}/api/plane1/ip01/wb30/conversations/wb30-trial-chat?spaceKind=project&projectId=${WB30_PROJECT_OPCORBIT}&botId=bot_researcher`,
    { redirect: 'manual' },
  );
  if (convRes.status !== 200) {
    throw new Error(`API smoke check "C02 conversation" returned HTTP ${convRes.status}`);
  }
  const convJson = (await convRes.json()) as {
    data?: { artifactRefs?: readonly { artifactId: string; revision: string }[] };
  };
  const primaryArtRef = convJson.data?.artifactRefs?.[0];
  if (!primaryArtRef) {
    throw new Error('Preview conversation wb30-trial-chat is missing linked artifactRef for C05 plan');
  }

  const apiChecks: readonly [string, string][] = [
    ['H01 home', `/api/plane1/ip01/wb30/home?day=${today}&tz=Asia%2FShanghai`],
    ['C02 conversation', `/api/plane1/ip01/wb30/conversations/wb30-trial-chat?spaceKind=project&projectId=${WB30_PROJECT_OPCORBIT}&botId=bot_researcher`],
    ['C03 evidence', `/api/plane1/ip01/wb30/messages/wb30-answer-1/evidence?spaceKind=project&projectId=${WB30_PROJECT_OPCORBIT}&botId=bot_researcher&conversationId=wb30-trial-chat&revision=msg-rev-1`],
    ['C04 run-1', '/api/plane1/ip01/wb30/runs/run-preview-3041-1'],
    ['C04 run-2', '/api/plane1/ip01/wb30/runs/run-preview-3041-2'],
    ['C05 artifact-plan', `/api/plane1/ip01/wb30/artifacts/${encodeURIComponent(primaryArtRef.artifactId)}/plan?revision=${encodeURIComponent(primaryArtRef.revision)}`],
    ['C05 plan', '/api/plane1/ip01/wb30/plans/wb30-plan-trial'],
    ['B06 bots', `/api/plane1/ip01/wb30/bots?space=project&projectId=${WB30_PROJECT_OPCORBIT}`],
    ['B08 overview', `/api/plane1/ip01/wb30/bots/bot_researcher/overview?space=project&projectId=${WB30_PROJECT_OPCORBIT}`],
    ['B09 role', `/api/plane1/ip01/wb30/bots/bot_researcher/role?space=project&projectId=${WB30_PROJECT_OPCORBIT}`],
    ['B10 access', `/api/plane1/ip01/wb30/bots/bot_researcher/access?space=project&projectId=${WB30_PROJECT_OPCORBIT}`],
    ['B11 model', `/api/plane1/ip01/wb30/bots/bot_researcher/model?space=project&projectId=${WB30_PROJECT_OPCORBIT}`],
    ['B11 usage', '/api/plane1/ip01/wb30/bots/bot_researcher/usage?from=2026-01-01T00:00:00.000Z&to=2027-12-31T23:59:59.999Z'],
    ['B12 knowledge', `/api/plane1/ip01/wb30/bots/bot_researcher/knowledge?space=project&projectId=${WB30_PROJECT_OPCORBIT}`],
  ];

  const apiResults: Record<string, number> = {};
  for (const [label, route] of apiChecks) {
    const res = await fetch(`${origin}${route}`, { redirect: 'manual' });
    void res.body?.cancel();
    apiResults[label] = res.status;
    if (res.status !== 200) {
      throw new Error(`API smoke check "${label}" (${route}) returned HTTP ${res.status}`);
    }
  }

  // 3. Headless Chromium smoke check: HTTP 200, 0 console/page errors, BYOS notice, B09-B12 live forms (0 unavailable)
  const browser = await chromium.launch({ headless: true });
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const tabResults: Record<string, { ok: boolean; unavailableFound: boolean }> = {};
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: 'zh-CN',
      timezoneId: WB30_FIXTURE_TIMEZONE,
    });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    const response = await page.goto(`${origin}/cockpit`, { waitUntil: 'domcontentloaded' });
    if (!response || response.status() !== 200) {
      throw new Error(`/cockpit returned HTTP ${response?.status() ?? 0}`);
    }
    await page.getByTestId('byos-boundary-notice-text').waitFor({ state: 'visible', timeout: 15_000 });
    const noticeText = (await page.getByTestId('byos-boundary-notice-text').textContent())?.trim() ?? '';
    if (noticeText !== IP01_INTERNAL_NOTICE) {
      throw new Error(`54-char BYOS notice mismatch: got "${noticeText}"`);
    }

    // Visit B09-B12 live profile tabs on bot_researcher and verify live forms with zero unavailable placeholders
    const profileTabs: readonly [string, string, RegExp][] = [
      ['B09-role', 'role', /工作指令|角色与指令/],
      ['B10-access', 'access', /可用技能|工具与操作|写入项目文件/],
      ['B11-model', 'model', /离线模拟|offline-stub|单轮预算/],
      ['B12-knowledge', 'knowledge', /调研方法库|产品术语表|工作习惯/],
    ];
    for (const [label, tabKey, expectedPattern] of profileTabs) {
      await page.goto(
        `${origin}/cockpit?wb=profile&bot=bot_researcher&tab=${tabKey}&project=${WB30_PROJECT_OPCORBIT}`,
        { waitUntil: 'domcontentloaded' },
      );
      await page.getByTestId('byos-boundary-notice-text').waitFor({ state: 'visible', timeout: 15_000 });
      await page.waitForFunction(
        (patternSrc: string) => {
          const text = document.querySelector('main')?.textContent ?? '';
          return new RegExp(patternSrc).test(text);
        },
        expectedPattern.source,
        { timeout: 10_000 },
      );
      const mainText = (await page.locator('main').textContent()) ?? '';
      const hasExpected = expectedPattern.test(mainText);
      const hasUnavailable = /暂不可用|尚未接入此设置|status:\s*unavailable/i.test(mainText);
      tabResults[label] = { ok: hasExpected && !hasUnavailable, unavailableFound: hasUnavailable };
      if (!hasExpected || hasUnavailable) {
        throw new Error(
          `Profile tab ${label} failed check (hasExpected=${hasExpected}, hasUnavailable=${hasUnavailable})`,
        );
      }
    }

    await context.close();
  } finally {
    await browser.close();
  }

  if (consoleErrors.length > 0 || pageErrors.length > 0) {
    throw new Error(
      `Browser errors detected: consoleErrors=${JSON.stringify(consoleErrors)}, pageErrors=${JSON.stringify(pageErrors)}`,
    );
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        webUrl: `${origin}/cockpit`,
        consoleErrors: consoleErrors.length,
        pageErrors: pageErrors.length,
        byosNoticeVerified: true,
        apiResults,
        tabResults,
        protectedStatuses,
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let mode: 'start' | 'stop' | 'status' | 'smoke' | 'runtime-foreground' = 'status';
  let stateDir: string | undefined;
  let pidsFile: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--start') mode = 'start';
    else if (arg === '--stop') mode = 'stop';
    else if (arg === '--status') mode = 'status';
    else if (arg === '--smoke') mode = 'smoke';
    else if (arg === '--runtime-foreground') mode = 'runtime-foreground';
    else if (arg === '--state-dir' && argv[i + 1]) {
      stateDir = argv[i + 1];
      i += 1;
    } else if (arg === '--pids-file' && argv[i + 1]) {
      pidsFile = argv[i + 1];
      i += 1;
    }
  }

  const paths = resolvePreviewPaths({ stateDir, pidsFile });
  if (mode === 'runtime-foreground') {
    await runPreviewRuntimeForeground(paths);
    return;
  }
  if (mode === 'start') {
    const manifest = await startPreview3041(paths);
    console.log(JSON.stringify({ ok: true, action: 'start', ...manifest }, null, 2));
    return;
  }
  if (mode === 'stop') {
    await stopPreview3041(paths);
    console.log(JSON.stringify({ ok: true, action: 'stop' }, null, 2));
    return;
  }
  if (mode === 'smoke') {
    await smokeTestPreview3041();
    return;
  }
  const manifest = fs.existsSync(paths.pidsFile)
    ? (JSON.parse(fs.readFileSync(paths.pidsFile, 'utf8')) as Preview3041Manifest)
    : null;
  console.log(
    JSON.stringify(
      {
        manifest,
        webAlive: isPidAlive(manifest?.webPid),
        runtimeAlive: isPidAlive(manifest?.runtimePid),
        pgAlive: isPidAlive(manifest?.pgPid),
      },
      null,
      2,
    ),
  );
}

const isDirectEntry =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === __filename;
if (isDirectEntry) {
  void main().catch((err: unknown) => {
    console.error('[preview-3041] Fatal:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
