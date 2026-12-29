#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Local launcher for Plane 1 Runtime Server (`127.0.0.1`), usable standalone
 * or spawned by Tauri 2 Desktop (`PLANE1_PORT=0`, `PLANE1_BOOTSTRAP_JSON_STDOUT=1`).
 * Never prints `sessionToken` or `humanConfirmToken` to stdout/stderr or HTML.
 */

import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import type { Plane1RuntimeServer } from '../src/server.ts';
import type { Ip01Runner } from '../src/ip01-formal-dispatch.ts';
import { IP01_INTERNAL_MODE, IP01_INTERNAL_NOTICE } from '../src/ip01-host-audit.ts';
import { isIp01HostRequested, prepareIp01Host, readIp01Config, type Ip01PgVerifier } from '../src/ip01-isolation.ts';

function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw) {
    return [
      'tauri://localhost',
      'http://tauri.localhost',
      'http://127.0.0.1:*',
      'http://localhost:*',
    ];
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export async function startIp01Host(env: NodeJS.ProcessEnv, verify?: Ip01PgVerifier) {
  if (env.OPCORBIT_BUILD_PROFILE === 'commercial') {
    throw new Error('The IP01 internal host is unavailable in the commercial profile');
  }
  const config = readIp01Config(env);
  const host = await prepareIp01Host(config, verify);
  const createDiagnostics = () => createServer((req, res) => {
    const status = host.status();
    const validHost = req.headers.host === new URL(config.identity.runtimeUrl).host;
    const health = validHost && req.method === 'GET' && req.url === '/api/plane1/health';
    const code = !validHost ? 400 : health ? 200 : req.method === 'GET' ? 404
      : status.state === 'readonly_pending_verification' ? 423 : 405;
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(JSON.stringify(health ? {
      ...status,
      mode: IP01_INTERNAL_MODE,
      notice: IP01_INTERNAL_NOTICE,
      retryInterceptionSupported: false,
      externalCustomerDeliveryBlocked: true,
    } : { ok: false }));
  });
  let server: Server | undefined;
  let runtime: Plane1RuntimeServer | undefined;
  let pool: Pool | undefined;
  let listening = false;
  try {
    if (host.status().state === 'ready' && env.PLANE1_SESSION_TOKEN) {
      const tenantId = env.IP01_TENANT_ID?.trim();
      const projectId = env.IP01_PROJECT_ID?.trim();
      const actorId = env.IP01_OWNER_ACTOR_ID?.trim();
      if (!tenantId || !projectId || !actorId) throw new Error('IP01 authenticated preview requires tenant, project and owner IDs');
      const options = host.construct(() => ({ tenantId, projectId, actorId }));
      if (!options) throw new Error('IP01 host is no longer ready');
      const { createAppPool } = await import('../../../db/pools.ts');
      const { Plane1RuntimeServer } = await import('../src/server.ts');
      const appUrl = new URL(env.IP01_APP_PG_URL ?? config.pgUrl);
      const verifiedUrl = new URL(config.pgUrl);
      if (appUrl.protocol !== verifiedUrl.protocol || appUrl.hostname !== verifiedUrl.hostname ||
          (appUrl.port || '5432') !== (verifiedUrl.port || '5432') || appUrl.pathname !== verifiedUrl.pathname ||
          appUrl.search || appUrl.hash) throw new Error('IP01 application pool must use the verified deployment database');
      pool = createAppPool({ DATABASE_URL: appUrl.href });
      const reviewerTokens = parseReviewerTokens(env.IP01_REVIEWER_TOKENS, actorId, env.PLANE1_SESSION_TOKEN);
      const runner = await configureIp01Runner(env, options.projectId, config.identity.root);
      await pool.query('SELECT 1 FROM ip01_drafts LIMIT 0');
      await pool.query('SELECT 1 FROM ip01_internal_report_versions LIMIT 0');
      runtime = new Plane1RuntimeServer({
        host: '127.0.0.1', port: config.port, dataDir: config.identity.root,
        tenantId, defaultActorId: actorId, sessionToken: env.PLANE1_SESSION_TOKEN,
        allowedOrigins: parseAllowedOrigins(env.PLANE1_ALLOWED_ORIGINS),
        runnerCoordinator: runner?.coordinator,
        ip01: { host, pool, projectId, reviewerTokens, runner },
      });
      await runtime.start();
      runner?.coordinator.startHeartbeatMonitor(1000);
      listening = true;
    } else if (host.status().reason !== 'second_host') {
      const listener = host.construct(createDiagnostics) ?? createDiagnostics();
      server = listener;
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        listener.once('error', onError);
        listener.listen(config.port, '127.0.0.1', () => {
          listener.off('error', onError);
          resolve();
        });
      });
      listening = true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' ||
      host.status().state !== 'readonly_pending_verification') {
      try {
        await runtime?.stop();
      } finally {
        await pool?.end();
        await host.stop();
      }
      throw error;
    }
  }
  return Object.freeze({
    url: config.identity.runtimeUrl,
    listening,
    status: host.status,
    async stop() {
      try {
        await runtime?.stop();
        const listener = server;
        if (listening && listener) {
          await new Promise<void>((resolve) => {
            listener.close(() => resolve());
            listener.closeAllConnections();
          });
        }
      } finally {
        try { await pool?.end(); } finally { await host.stop(); }
      }
    },
  });
}

function parseReviewerTokens(raw: string | undefined, ownerId: string, ownerToken: string) {
  if (!raw) return {};
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid IP01 reviewer token configuration');
  const tokens = new Set([ownerToken]);
  const entries = Object.entries(value).map(([actorId, token]) => {
    if (!actorId || actorId === ownerId || typeof token !== 'string' || token.length < 24 || tokens.has(token)) {
      throw new Error('IP01 reviewers require distinct, non-owner session credentials');
    }
    tokens.add(token);
    return [actorId, token] as const;
  });
  return Object.fromEntries(entries);
}

async function configureIp01Runner(env: NodeJS.ProcessEnv, projectId: string, root: string): Promise<Ip01Runner | undefined> {
  if (!env.IP01_RUNNER_URL) return undefined;
  const { IP01_RUNNER_NODE_ID: nodeId, IP01_RUNNER_SECRET: sharedSecret, IP01_STOP_CONTROL_URL, IP01_STOP_CONTROL_TOKEN } = env;
  const offlineNodeExecutable = env.IP01_RUNNER_NODE_EXECUTABLE ?? process.execPath;
  if (!path.isAbsolute(offlineNodeExecutable)) throw new Error('IP01 runner Node executable must be an absolute path');
  if (!nodeId || !sharedSecret || !IP01_STOP_CONTROL_URL || !IP01_STOP_CONTROL_TOKEN) {
    throw new Error('IP01 runner requires an original node and independent stop control ingress');
  }
  const controlUrl = new URL(IP01_STOP_CONTROL_URL);
  if (controlUrl.protocol !== 'http:' || controlUrl.hostname !== '127.0.0.1' || !controlUrl.port ||
      controlUrl.username || controlUrl.password || controlUrl.pathname !== '/control/v1/ip01/detached-stop') {
    throw new Error('IP01 stop control requires a separate loopback ingress');
  }
  const { RemoteRunnerCoordinator } = await import('../../plane1-remote-and-push/src/runner/coordinator.js');
  const coordinator = new RemoteRunnerCoordinator({ sharedSecret, dispatchLedgerDir: path.join(root, 'runner-dispatch-ledger') });
  coordinator.registerNode({ nodeId, endpointUrl: env.IP01_RUNNER_URL, plane: 'plane1', role: 'plane1_mac_runner',
    platform: env.IP01_RUNNER_PLATFORM === 'darwin' ? 'darwin' : 'linux' });

  return {
    coordinator, nodeId, offlineNodeExecutable,
    async stopThroughControl(request) {
      const response = await fetch(controlUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-opcorbit-control-token': IP01_STOP_CONTROL_TOKEN },
        body: JSON.stringify({ ...request, projectId }), redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      return response.ok ? response.json() : null;
    },
  };
}

async function startLegacyHost(): Promise<void> {
  const { Plane1RuntimeServer } = await import('../src/server.ts');
  const rawPort = process.env.PLANE1_PORT;
  const parsedPort = rawPort !== undefined ? Number(rawPort) : 4310;
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 ? parsedPort : 4310;
  const dataDir = process.env.PLANE1_DATA_DIR;
  const repoRoot = process.env.PLANE1_REPO_ROOT;
  const allowedOrigins = parseAllowedOrigins(process.env.PLANE1_ALLOWED_ORIGINS);
  const serveHostApp = process.env.PLANE1_SERVE_HOST_APP !== '0';
  const emitJsonLine = process.env.PLANE1_BOOTSTRAP_JSON_STDOUT === '1';

  const gitAllowedBaseDirs: string[] = [];
  if (repoRoot && fs.existsSync(repoRoot)) {
    gitAllowedBaseDirs.push(path.dirname(path.resolve(repoRoot)));
    gitAllowedBaseDirs.push(path.resolve(repoRoot));
  }
  if (dataDir) {
    gitAllowedBaseDirs.push(path.resolve(dataDir));
  }

  const rawParentPid = process.env.OPCORBIT_PARENT_PID;
  const parsedParentPid =
    rawParentPid && /^\d+$/.test(rawParentPid.trim())
      ? Number(rawParentPid.trim())
      : undefined;
  const parentPid =
    parsedParentPid && Number.isInteger(parsedParentPid) && parsedParentPid > 1
      ? parsedParentPid
      : undefined;

  const server = new Plane1RuntimeServer({
    host: '127.0.0.1',
    port,
    dataDir,
    sessionToken: process.env.PLANE1_SESSION_TOKEN || undefined,
    humanConfirmToken: process.env.PLANE1_HUMAN_CONFIRM_TOKEN || undefined,
    humanConfirmHmacSecret:
      process.env.PLANE1_HUMAN_CONFIRM_HMAC_SECRET || undefined,
    requireSignedHumanTicket:
      process.env.PLANE1_REQUIRE_SIGNED_HUMAN_TICKET === '1',
    parentPid,
    onParentDead: () => {
      process.exit(0);
    },
    allowedOrigins,
    gitAllowedBaseDirs:
      gitAllowedBaseDirs.length > 0 ? gitAllowedBaseDirs : undefined,
    serveHostApp,
  });

  if (repoRoot && fs.existsSync(path.join(repoRoot, '.git'))) {
    try {
      const resolvedRoot = path.resolve(repoRoot);
      const repo = await server.repoRegistry.registerRepo({
        tenantId: server.tenantId,
        name: path.basename(resolvedRoot),
        rootPath: resolvedRoot,
        worktreeBaseDir: path.join(server.dataDir, 'worktrees'),
      });
      await server.gitRepository.createWorktree({
        tenantId: server.tenantId,
        repoId: repo.id,
        worktreePath: resolvedRoot,
        branchName: 'current',
        baseRef: 'HEAD',
        headSha: null,
        isMainWorktree: true,
      });
    } catch {
      // Non-fatal if repo registration fails (e.g. non-git data dir)
    }
  }

  const addr = await server.start();

  if (emitJsonLine) {
    // Strictly non-secret readiness signal for Tauri Rust parent process
    process.stdout.write(
      JSON.stringify({
        ready: true,
        host: addr.host,
        port: addr.port,
        url: addr.url,
        pid: process.pid,
      }) + '\n',
    );
  } else {
    console.log(`[plane1-cockpit-runtime] Listening on ${addr.url}`);
    console.log(
      `[plane1-cockpit-runtime] Health (authenticated): ${addr.url}/api/plane1/health`,
    );
    console.log(
      `[plane1-cockpit-runtime] Out-of-band session token issued (never embedded in GET / HTML).`,
    );
  }

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });
}

async function main(): Promise<void> {
  if (!isIp01HostRequested(process.env)) {
    await startLegacyHost();
    return;
  }

  const server = await startIp01Host(process.env);
  const status = server.status();
  if (process.env.PLANE1_BOOTSTRAP_JSON_STDOUT === '1') {
    const { hostname, port } = new URL(server.url);
    process.stdout.write(JSON.stringify({
      ready: status.state === 'ready',
      listening: server.listening,
      host: hostname,
      port: Number(port || 80),
      url: server.url,
      pid: process.pid,
      ...status,
    }) + '\n');
  } else {
    console.log(`[IP01] ${status.state}${status.reason ? ` (${status.reason})` : ''}${server.listening ? ` at ${server.url}` : ''}`);
  }
  if (!server.listening) {
    await server.stop();
    return;
  }
  const shutdown = () => {
    void server.stop().catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Plane 1 host startup failed');
    process.exitCode = 1;
  });
}
