#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Deterministic 29-Sample Isolated Acceptance Cluster Manager (`45101`-`45129`).
 *
 * Usage:
 *   pnpm exec tsx tests/support/wb30-fixtures/cluster-manager.ts --start [--targets-file <path>] [--state-dir <path>]
 *   pnpm exec tsx tests/support/wb30-fixtures/cluster-manager.ts --reset [--targets-file <path>] [--state-dir <path>]
 *   pnpm exec tsx tests/support/wb30-fixtures/cluster-manager.ts --stop [--state-dir <path>]
 *   pnpm exec tsx tests/support/wb30-fixtures/cluster-manager.ts --status [--state-dir <path>]
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { prepareIp01Host, readIp01Config } from '../../../packages/plane1-cockpit-runtime/src/ip01-isolation.ts';
import {
  loadPlane1RuntimeServerCtor,
  type Wb30FixtureRuntimeServer,
} from './runtime-loader.ts';
import {
  WB30_CLUSTER_NEXT_PORT,
  WB30_CLUSTER_PG_PORT,
  WB30_FIXTURE_SEED_VERSION,
  WB30_MANAGER_ACTOR_ID,
  WB30_OWNER_ACTOR_ID,
  WB30_PROJECT_BUYCN,
  WB30_PROJECT_OPCORBIT,
  WB30_READBACK_PATH,
  WB30_SAMPLE_CATALOG,
  WB30_TENANT_ID,
  assertPortNotProtected,
  buildWb30TargetsJson,
  type Wb30SampleSpec,
} from './catalog.ts';
import {
  REPO_ROOT,
  ensurePg18ClusterStarted,
  ensureTemplateDatabase,
  recreateDatabaseFromTemplate,
  seedIp01PgRecords,
  stopPg18Cluster,
} from './pg18-cluster.ts';
import {
  createSeededSampleRuntime,
  seedLegacyDecisionCardsOnServer,
} from './seeder.ts';
import {
  startSampleAcceptanceProxy,
  type SampleAcceptanceProxyHandle,
} from './acceptance-proxy.ts';

const __filename = fileURLToPath(import.meta.url);

export interface ClusterPaths {
  readonly stateDir: string;
  readonly targetsFile: string;
  readonly manifestFile: string;
  readonly pgDataDir: string;
  readonly pgLogFile: string;
  readonly nextLogFile: string;
  readonly supervisorLogFile: string;
  readonly samplesDir: string;
}

export interface ClusterStateManifest {
  readonly status: 'running' | 'stopped';
  readonly seedVersion: string;
  readonly startedAt: string;
  readonly supervisorPid: number;
  readonly nextPid: number | null;
  readonly nextPort: number;
  readonly pgPid: number | null;
  readonly pgPort: number;
  readonly pgDataDir: string;
  readonly targetsFile: string;
  readonly sampleCount: number;
  readonly originRange: string;
}

interface ActiveSampleInstance {
  readonly sample: Wb30SampleSpec;
  readonly proxy: SampleAcceptanceProxyHandle;
  readonly runtimeServer: Wb30FixtureRuntimeServer;
  readonly pool: Pool;
  readonly ip01Host: Awaited<ReturnType<typeof prepareIp01Host>>;
  readonly cleanupFaults: () => void;
}

export function resolveDefaultLabBase(): string {
  return path.join(os.homedir(), 'workspace', '_lab', 'wb1230-be');
}

export function resolveClusterPaths(args?: Readonly<{
  stateDir?: string;
  targetsFile?: string;
}>): ClusterPaths {
  const labBase = resolveDefaultLabBase();
  const stateDir = path.resolve(
    args?.stateDir ?? path.join(labBase, 'acceptance-c2', 'cluster-runtime'),
  );
  const targetsFile = path.resolve(
    args?.targetsFile ?? path.join(labBase, 'acceptance-c2', 'wb30-targets.json'),
  );
  return {
    stateDir,
    targetsFile,
    manifestFile: path.join(stateDir, 'cluster-state.json'),
    pgDataDir: path.join(stateDir, 'pgdata'),
    pgLogFile: path.join(stateDir, 'logs', 'pg18.log'),
    nextLogFile: path.join(stateDir, 'logs', 'next-45100.log'),
    supervisorLogFile: path.join(stateDir, 'logs', 'supervisor.log'),
    samplesDir: path.join(stateDir, 'samples'),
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

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o644 });
  fs.renameSync(tmp, filePath);
}

function readManifest(manifestFile: string): ClusterStateManifest | null {
  if (!fs.existsSync(manifestFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as ClusterStateManifest;
  } catch {
    return null;
  }
}

async function waitForHttpStatus(
  url: string,
  expectedStatus: number,
  timeoutMs = 25_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2_000) });
      void res.body?.cancel();
      if (res.status === expectedStatus) {
        return true;
      }
    } catch {
      // Retry until deadline
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function waitForPidExit(pid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already exited
  }
}

export function writeTargetsFile(targetsFile: string): Record<string, unknown> {
  const targets = buildWb30TargetsJson();
  atomicWriteJson(targetsFile, targets);
  return targets;
}

async function startStatelessNextAssetServer(
  port: number,
  logFile: string,
): Promise<ChildProcess> {
  assertPortNotProtected(port, 'web');
  const buildIdPath = path.join(REPO_ROOT, '.next', 'BUILD_ID');
  if (!fs.existsSync(buildIdPath)) {
    throw new Error(
      'Missing .next/BUILD_ID. Run `OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT=1 pnpm run build` first.',
    );
  }
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const logFd = fs.openSync(logFile, 'a');
  const nextBin = path.join(REPO_ROOT, 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(
    process.execPath,
    [nextBin, 'start', '-H', '127.0.0.1', '-p', String(port)],
    {
      cwd: REPO_ROOT,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
        OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT: '1',
        OPCORBIT_UNIFIED_WORKSPACE: '1',
        OPCORBIT_IP01_PREVIEW: '1',
        OPCORBIT_WORKBENCH_NAME: '我',
        OPCORBIT_WORKBENCH_PROJECT: 'OpcOrbit',
        PLANE1_RUNTIME_URL: `http://127.0.0.1:${WB30_SAMPLE_CATALOG[0]!.runtimePort}`,
        PLANE1_SESSION_TOKEN: randomBytes(24).toString('hex'),
      },
    },
  );
  fs.closeSync(logFd);

  const ok = await waitForHttpStatus(`http://127.0.0.1:${port}/cockpit`, 200, 30_000);
  if (!ok) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore
    }
    throw new Error(`Stateless Next.js server failed to start on 127.0.0.1:${port}`);
  }
  return child;
}

async function bootSingleSample(
  sample: Wb30SampleSpec,
  paths: ClusterPaths,
  nextOrigin: string,
): Promise<ActiveSampleInstance> {
  assertPortNotProtected(sample.port, 'web');
  assertPortNotProtected(sample.runtimePort, 'web');

  const sampleDir = path.join(paths.samplesDir, sample.sampleId);
  fs.rmSync(sampleDir, { recursive: true, force: true });
  fs.mkdirSync(sampleDir, { recursive: true });

  const runtimeUrl = `http://127.0.0.1:${sample.runtimePort}`;
  const deploymentId = `wb30-${sample.dbName}`;
  const nodeId = `node-${sample.dbName}`;
  const sessionToken = randomBytes(24).toString('hex');
  const stateFile = path.join(sampleDir, 'wb30-state.json');

  const { runtime, ownerActor, managerActor, baseline, faultController, pgConversations } =
    await createSeededSampleRuntime(sample, stateFile, deploymentId);

  const pgUrl = await recreateDatabaseFromTemplate(WB30_CLUSTER_PG_PORT, sample.dbName);
  const pgIdentity = await seedIp01PgRecords({
    pgUrl,
    tenantId: WB30_TENANT_ID,
    ownerActorId: WB30_OWNER_ACTOR_ID,
    extraActorIds: [WB30_MANAGER_ACTOR_ID],
    allowedProjectIds: [WB30_PROJECT_OPCORBIT, WB30_PROJECT_BUYCN],
    deploymentId,
    nodeId,
    rootPath: sampleDir,
    runtimeUrl,
    conversations: pgConversations,
  });

  const ip01Config = readIp01Config({
    NODE_ENV: 'production',
    IP01_ROOT: sampleDir,
    IP01_PG_URL: pgUrl,
    IP01_PG: pgIdentity,
    IP01_NODE: nodeId,
    IP01_DEPLOYMENT_ID: deploymentId,
    IP01_CHANNELS: 'offline-stub',
    PLANE1_PORT: String(sample.runtimePort),
    PLANE1_RUNTIME_URL: runtimeUrl,
  });
  const ip01Host = await prepareIp01Host(ip01Config);
  if (ip01Host.status().state !== 'ready') {
    await ip01Host.stop();
    throw new Error(
      `IP01 host for ${sample.sampleId} failed to reach ready state: ${ip01Host.status().reason}`,
    );
  }

  const pool = new Pool({ connectionString: pgUrl, max: 3 });

  const Plane1RuntimeServer = await loadPlane1RuntimeServerCtor();
  const runtimeServer = new Plane1RuntimeServer({
    host: '127.0.0.1',
    port: sample.runtimePort,
    dataDir: sampleDir,
    tenantId: WB30_TENANT_ID,
    defaultActorId: WB30_OWNER_ACTOR_ID,
    sessionToken,
    allowedOrigins: [
      `http://127.0.0.1:${sample.port}`,
      `http://127.0.0.1:${sample.runtimePort}`,
    ],
    serveHostApp: false,
    enableWb30: true,
    wb30: runtime,
    wb30StateFile: stateFile,
    wb30ProjectId: WB30_PROJECT_OPCORBIT,
    wb30ActorTokens: {
      [sessionToken]: {
        actor: ownerActor,
        allowedProjectIds: [WB30_PROJECT_OPCORBIT, WB30_PROJECT_BUYCN],
      },
    },
    ip01: {
      host: ip01Host,
      pool,
      projectId: WB30_PROJECT_OPCORBIT,
    },
  });

  seedLegacyDecisionCardsOnServer(runtimeServer, sample);
  // Keep managerActor referenced for competing-writer scenarios
  void managerActor;

  const addr = await runtimeServer.start();
  if (!addr) {
    await runtimeServer.stop();
    await pool.end();
    await ip01Host.stop();
    throw new Error(`Plane1RuntimeServer failed to bind for ${sample.sampleId}`);
  }

  const proxy = await startSampleAcceptanceProxy({
    port: sample.port,
    nextOrigin,
    runtimeOrigin: addr.url,
    sessionToken,
    runtime,
    server: runtimeServer,
    actor: ownerActor,
    baseline,
    faultController,
  });

  return {
    sample,
    proxy,
    runtimeServer,
    pool,
    ip01Host,
    cleanupFaults: () => faultController.cleanup(),
  };
}

async function runForegroundSupervisor(paths: ClusterPaths): Promise<void> {
  assertPortNotProtected(WB30_CLUSTER_NEXT_PORT, 'web');
  assertPortNotProtected(WB30_CLUSTER_PG_PORT, 'pg');
  fs.mkdirSync(paths.stateDir, { recursive: true });
  fs.mkdirSync(paths.samplesDir, { recursive: true });

  const pgInfo = ensurePg18ClusterStarted({
    port: WB30_CLUSTER_PG_PORT,
    pgDataDir: paths.pgDataDir,
    logFile: paths.pgLogFile,
  });
  await ensureTemplateDatabase(WB30_CLUSTER_PG_PORT);

  const nextChild = await startStatelessNextAssetServer(
    WB30_CLUSTER_NEXT_PORT,
    paths.nextLogFile,
  );
  const nextOrigin = `http://127.0.0.1:${WB30_CLUSTER_NEXT_PORT}`;

  const activeInstances: ActiveSampleInstance[] = [];
  let shuttingDown = false;

  const shutdownAll = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await Promise.all(
      activeInstances.map(async (inst) => {
        inst.cleanupFaults();
        await inst.proxy.close().catch(() => {});
        await inst.runtimeServer.stop().catch(() => {});
        await inst.pool.end().catch(() => {});
        await inst.ip01Host.stop().catch(() => {});
      }),
    );
    if (nextChild.pid && nextChild.exitCode === null) {
      try {
        nextChild.kill('SIGTERM');
      } catch {
        // Ignore
      }
      await waitForPidExit(nextChild.pid, 5_000);
    }
    stopPg18Cluster(paths.pgDataDir, WB30_CLUSTER_PG_PORT);
    atomicWriteJson(paths.manifestFile, {
      status: 'stopped',
      seedVersion: WB30_FIXTURE_SEED_VERSION,
      startedAt: new Date().toISOString(),
      supervisorPid: process.pid,
      nextPid: null,
      nextPort: WB30_CLUSTER_NEXT_PORT,
      pgPid: null,
      pgPort: WB30_CLUSTER_PG_PORT,
      pgDataDir: paths.pgDataDir,
      targetsFile: paths.targetsFile,
      sampleCount: WB30_SAMPLE_CATALOG.length,
      originRange: `http://127.0.0.1:${WB30_SAMPLE_CATALOG[0]!.port}-${WB30_SAMPLE_CATALOG.at(-1)!.port}`,
    } satisfies ClusterStateManifest);
  };

  process.once('SIGTERM', () => {
    void shutdownAll().finally(() => process.exit(0));
  });
  process.once('SIGINT', () => {
    void shutdownAll().finally(() => process.exit(0));
  });

  try {
    // Boot all 29 isolated instances in bounded batches to keep PG18 connection pressure low
    const batchSize = 5;
    for (let i = 0; i < WB30_SAMPLE_CATALOG.length; i += batchSize) {
      const batch = WB30_SAMPLE_CATALOG.slice(i, i + batchSize);
      const booted = await Promise.all(
        batch.map((sample) => bootSingleSample(sample, paths, nextOrigin)),
      );
      activeInstances.push(...booted);
    }

    writeTargetsFile(paths.targetsFile);
    atomicWriteJson(paths.manifestFile, {
      status: 'running',
      seedVersion: WB30_FIXTURE_SEED_VERSION,
      startedAt: new Date().toISOString(),
      supervisorPid: process.pid,
      nextPid: nextChild.pid ?? null,
      nextPort: WB30_CLUSTER_NEXT_PORT,
      pgPid: pgInfo.pid,
      pgPort: WB30_CLUSTER_PG_PORT,
      pgDataDir: paths.pgDataDir,
      targetsFile: paths.targetsFile,
      sampleCount: activeInstances.length,
      originRange: `http://127.0.0.1:${WB30_SAMPLE_CATALOG[0]!.port}-${WB30_SAMPLE_CATALOG.at(-1)!.port}`,
    } satisfies ClusterStateManifest);

    console.log(
      `[wb30-fixtures] 29 isolated samples READY (45101-45129), targets=${paths.targetsFile}`,
    );
  } catch (err) {
    console.error('[wb30-fixtures] Startup failed:', err);
    await shutdownAll();
    process.exit(1);
  }

  // Keep event loop alive until SIGTERM/SIGINT
  const keepAlive = setInterval(() => {}, 60_000);
  process.once('exit', () => clearInterval(keepAlive));
}

export async function stopCluster(paths: ClusterPaths): Promise<void> {
  const manifest = readManifest(paths.manifestFile);
  if (manifest?.supervisorPid && isPidAlive(manifest.supervisorPid)) {
    try {
      process.kill(manifest.supervisorPid, 'SIGTERM');
    } catch {
      // Ignore
    }
    await waitForPidExit(manifest.supervisorPid, 15_000);
  }
  if (manifest?.nextPid && isPidAlive(manifest.nextPid)) {
    try {
      process.kill(manifest.nextPid, 'SIGTERM');
    } catch {
      // Ignore
    }
    await waitForPidExit(manifest.nextPid, 5_000);
  }
  stopPg18Cluster(paths.pgDataDir, WB30_CLUSTER_PG_PORT);
  if (manifest) {
    atomicWriteJson(paths.manifestFile, {
      ...manifest,
      status: 'stopped',
      nextPid: null,
      pgPid: null,
    });
  }
}

export async function startClusterDetached(paths: ClusterPaths): Promise<ClusterStateManifest> {
  const existing = readManifest(paths.manifestFile);
  if (existing?.status === 'running' && isPidAlive(existing.supervisorPid)) {
    writeTargetsFile(paths.targetsFile);
    return existing;
  }

  fs.mkdirSync(path.dirname(paths.supervisorLogFile), { recursive: true });
  const logFd = fs.openSync(paths.supervisorLogFile, 'a');
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      __filename,
      '--foreground',
      '--state-dir',
      paths.stateDir,
      '--targets-file',
      paths.targetsFile,
    ],
    {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env,
    },
  );
  fs.closeSync(logFd);
  child.unref();

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const m = readManifest(paths.manifestFile);
    if (m?.status === 'running' && m.supervisorPid === child.pid && isPidAlive(child.pid)) {
      const firstReady = await waitForHttpStatus(
        `http://127.0.0.1:${WB30_SAMPLE_CATALOG[0]!.port}${WB30_READBACK_PATH}`,
        200,
        3_000,
      );
      const lastReady = await waitForHttpStatus(
        `http://127.0.0.1:${WB30_SAMPLE_CATALOG.at(-1)!.port}${WB30_READBACK_PATH}`,
        200,
        3_000,
      );
      if (firstReady && lastReady) {
        return m;
      }
    }
    if (!isPidAlive(child.pid)) {
      const tail = fs.existsSync(paths.supervisorLogFile)
        ? fs.readFileSync(paths.supervisorLogFile, 'utf8').slice(-2000)
        : '(no supervisor log)';
      throw new Error(`Cluster supervisor exited prematurely:\n${tail}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timed out waiting for 29-sample cluster startup');
}

export async function resetCluster(paths: ClusterPaths): Promise<ClusterStateManifest> {
  await stopCluster(paths);
  fs.rmSync(paths.samplesDir, { recursive: true, force: true });
  return startClusterDetached(paths);
}

async function printStatus(paths: ClusterPaths): Promise<void> {
  const manifest = readManifest(paths.manifestFile);
  let healthyCount = 0;
  for (const sample of WB30_SAMPLE_CATALOG) {
    try {
      const res = await fetch(`http://127.0.0.1:${sample.port}${WB30_READBACK_PATH}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(1_500),
      });
      void res.body?.cancel();
      if (res.status === 200) healthyCount += 1;
    } catch {
      // Offline
    }
  }
  console.log(
    JSON.stringify(
      {
        manifest,
        supervisorAlive: isPidAlive(manifest?.supervisorPid),
        healthyOrigins: `${healthyCount}/${WB30_SAMPLE_CATALOG.length}`,
      },
      null,
      2,
    ),
  );
}

function parseCliArgs(argv: readonly string[]): {
  mode: 'start' | 'stop' | 'reset' | 'status' | 'foreground';
  stateDir?: string;
  targetsFile?: string;
} {
  let mode: 'start' | 'stop' | 'reset' | 'status' | 'foreground' = 'status';
  let stateDir: string | undefined;
  let targetsFile: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--start') mode = 'start';
    else if (arg === '--stop') mode = 'stop';
    else if (arg === '--reset') mode = 'reset';
    else if (arg === '--status') mode = 'status';
    else if (arg === '--foreground') mode = 'foreground';
    else if (arg === '--state-dir' && argv[i + 1]) {
      stateDir = argv[i + 1];
      i += 1;
    } else if (arg === '--targets-file' && argv[i + 1]) {
      targetsFile = argv[i + 1];
      i += 1;
    }
  }
  return { mode, stateDir, targetsFile };
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  const paths = resolveClusterPaths({
    stateDir: parsed.stateDir,
    targetsFile: parsed.targetsFile,
  });

  if (parsed.mode === 'foreground') {
    await runForegroundSupervisor(paths);
    return;
  }
  if (parsed.mode === 'start') {
    const m = await startClusterDetached(paths);
    console.log(JSON.stringify({ ok: true, action: 'start', ...m }, null, 2));
    return;
  }
  if (parsed.mode === 'reset') {
    const m = await resetCluster(paths);
    console.log(JSON.stringify({ ok: true, action: 'reset', ...m }, null, 2));
    return;
  }
  if (parsed.mode === 'stop') {
    await stopCluster(paths);
    console.log(JSON.stringify({ ok: true, action: 'stop', stateDir: paths.stateDir }, null, 2));
    return;
  }
  await printStatus(paths);
}

const isDirectEntry =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === __filename;
if (isDirectEntry) {
  void main().catch((err: unknown) => {
    console.error('[wb30-fixtures] Fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
