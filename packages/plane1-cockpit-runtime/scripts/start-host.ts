#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Local launcher for Plane 1 Runtime Server (`127.0.0.1`), usable standalone
 * or spawned by Tauri 2 Desktop (`PLANE1_PORT=0`, `PLANE1_BOOTSTRAP_JSON_STDOUT=1`).
 * Never prints `sessionToken` or `humanConfirmToken` to stdout/stderr or HTML.
 */

import { AsyncLocalStorage, createHook } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import { createServer, type ClientRequest, type Server } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import type { Plane1RuntimeServer } from '../src/server.ts';
import type { Ip01Runner } from '../src/ip01-formal-dispatch.ts';
import { IP01_INTERNAL_MODE } from '../src/client-types.ts';
import type { Ip01AuditEvent, Ip01AuditObserver, Ip01IndependentCallTrace, Ip01ObservedCall } from '../src/ip01-host-audit.ts';
import {
  checkIp01HostAccess, ip01HealthStatus, ip01ReadonlyBody, isIp01HostRequested,
  prepareIp01Host, readIp01Config, recordIp01DiagnosticProbe, type Ip01Config, type Ip01PgVerifier,
} from '../src/ip01-isolation.ts';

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

export type SyncProcessProbeFailureReason =
  | 'process_binding_missing'
  | 'spawn_sync_binding_threw'
  | 'spawn_sync_descriptor_missing'
  | 'spawn_sync_not_writable_or_configurable';

export interface SyncProcessObserverCapability {
  readonly supported: boolean;
  readonly mechanism: 'process_binding_spawn_sync' | 'unavailable';
  readonly nodeVersion: string;
  readonly reason: SyncProcessProbeFailureReason | null;
  readonly detail: string;
}

export function probeSyncProcessObserverCapability(
  proc: { binding?: (name: string) => unknown; version?: string } = process as NodeJS.Process & {
    binding?: (name: string) => unknown;
  },
): SyncProcessObserverCapability {
  const nodeVersion = proc.version ?? process.version;
  if (typeof proc.binding !== 'function') {
    return {
      supported: false,
      mechanism: 'unavailable',
      nodeVersion,
      reason: 'process_binding_missing',
      detail: `Node ${nodeVersion} does not expose process.binding('spawn_sync'); cold-start guard fails closed to prevent unobservable sync spawns.`,
    };
  }
  let binding: unknown;
  try {
    binding = proc.binding('spawn_sync');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      supported: false,
      mechanism: 'unavailable',
      nodeVersion,
      reason: 'spawn_sync_binding_threw',
      detail: `process.binding('spawn_sync') failed on Node ${nodeVersion} (${message}); cold-start guard fails closed.`,
    };
  }
  if (!binding || typeof binding !== 'object') {
    return {
      supported: false,
      mechanism: 'unavailable',
      nodeVersion,
      reason: 'spawn_sync_descriptor_missing',
      detail: `process.binding('spawn_sync') returned a non-object on Node ${nodeVersion}; cold-start guard fails closed.`,
    };
  }
  const descriptor = Object.getOwnPropertyDescriptor(binding, 'spawn');
  if (!descriptor || typeof descriptor.value !== 'function') {
    return {
      supported: false,
      mechanism: 'unavailable',
      nodeVersion,
      reason: 'spawn_sync_descriptor_missing',
      detail: `process.binding('spawn_sync').spawn is missing or not a function on Node ${nodeVersion}; cold-start guard fails closed.`,
    };
  }
  if (descriptor.configurable === false && descriptor.writable === false) {
    return {
      supported: false,
      mechanism: 'unavailable',
      nodeVersion,
      reason: 'spawn_sync_not_writable_or_configurable',
      detail: `process.binding('spawn_sync').spawn is neither configurable nor writable on Node ${nodeVersion}; cold-start guard fails closed.`,
    };
  }
  return {
    supported: true,
    mechanism: 'process_binding_spawn_sync',
    nodeVersion,
    reason: null,
    detail: `process.binding('spawn_sync').spawn is interceptable on Node ${nodeVersion}.`,
  };
}

const syncProcessObservers = new Set<(channel: 'process-sync' | 'process-sync-fallback') => void>();
let restoreSyncSpawn: (() => void) | undefined;
let syncProcessHookComplete = false;

function runRestoresSafely(restores: ReadonlyArray<() => void>): void {
  for (let i = restores.length - 1; i >= 0; i -= 1) {
    try {
      restores[i]!();
    } catch {
      // Isolate per-step teardown errors so remaining wrappers and subscriptions always clean up.
    }
  }
}

export function installChildProcessSyncFallback(
  target?: Record<string, unknown>,
  notify: (channel: 'process-sync-fallback') => void = (channelName) => {
    for (const observe of syncProcessObservers) observe(channelName);
  },
): (() => void) | undefined {
  const restores: Array<() => void> = [];
  try {
    const childProcess = target ?? (createRequire(import.meta.url)('node:child_process') as Record<string, unknown>);
    for (const method of ['spawnSync', 'execFileSync', 'execSync'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(childProcess, method);
      if (!descriptor || typeof descriptor.value !== 'function') continue;
      if (descriptor.configurable === false && descriptor.writable === false) continue;
      const original = descriptor.value as (...args: unknown[]) => unknown;
      Object.defineProperty(childProcess, method, {
        ...descriptor,
        value(this: unknown, ...args: unknown[]) {
          notify('process-sync-fallback');
          return Reflect.apply(original, this, args);
        },
      });
      restores.push(() => { Object.defineProperty(childProcess, method, descriptor); });
    }
    if (restores.length === 0) return undefined;
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      runRestoresSafely(restores);
    };
  } catch {
    // Roll back any wrappers installed before the failure so no partial mutation leaks.
    runRestoresSafely(restores);
    return undefined;
  }
}

function observeSyncProcesses(
  observer: (channel: 'process-sync' | 'process-sync-fallback') => void,
): { readonly unobserve: () => void; readonly complete: boolean } {
  if (syncProcessObservers.size === 0) {
    // Node 24 routes all three sync APIs through this binding, including functions
    // cached by CommonJS callers before the observation window was opened.
    const capability = probeSyncProcessObserverCapability();
    syncProcessHookComplete = false;
    if (capability.supported) {
      try {
        const node = process as NodeJS.Process & { binding(name: 'spawn_sync'): object };
        const binding = node.binding('spawn_sync');
        const descriptor = Object.getOwnPropertyDescriptor(binding, 'spawn');
        if (descriptor && typeof descriptor.value === 'function') {
          const spawn = descriptor.value;
          Object.defineProperty(binding, 'spawn', {
            ...descriptor,
            value(this: unknown, ...args: unknown[]) {
              for (const observe of syncProcessObservers) observe('process-sync');
              return Reflect.apply(spawn, this, args);
            },
          });
          restoreSyncSpawn = () => { Object.defineProperty(binding, 'spawn', descriptor); };
          syncProcessHookComplete = true;
        }
      } catch {
        syncProcessHookComplete = false;
      }
    }
    if (!syncProcessHookComplete) {
      const reason = capability.reason ?? 'spawn_sync_not_writable_or_configurable';
      // Defense-in-depth: attach public child_process sync wrappers while keeping
      // `complete: false` so pre-cached ESM/CJS references can never silently bypass
      // the cold-start guard on Node 25+ if `process.binding('spawn_sync')` is removed.
      console.warn(`[IP01] cold-start sync-process guard degraded (${reason}): ${capability.detail}`);
      restoreSyncSpawn = installChildProcessSyncFallback();
    }
  }
  syncProcessObservers.add(observer);
  const complete = syncProcessHookComplete;
  let unobserved = false;
  return {
    complete,
    unobserve: () => {
      if (unobserved) return;
      unobserved = true;
      syncProcessObservers.delete(observer);
      if (syncProcessObservers.size === 0) {
        const restore = restoreSyncSpawn;
        restoreSyncSpawn = undefined;
        syncProcessHookComplete = false;
        try {
          restore?.();
        } catch {
          // Never allow a throwing binding/fallback restore to abort outer teardown.
        }
      }
    },
  };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function isLoopbackHost(host: string | undefined): boolean {
  if (typeof host !== 'string') return false;
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export interface ObserveIp01StartupDeps {
  readonly createHookImpl?: typeof createHook;
  readonly observeSyncProcessesImpl?: typeof observeSyncProcesses;
  readonly channelImpl?: (name: string) => {
    subscribe(fn: (event: unknown) => void): void;
    unsubscribe(fn: (event: unknown) => void): void;
  };
}

export function observeIp01Startup(deps: ObserveIp01StartupDeps = {}) {
  const createHookImpl = deps.createHookImpl ?? createHook;
  const observeSyncProcessesImpl = deps.observeSyncProcessesImpl ?? observeSyncProcesses;
  const channelImpl = deps.channelImpl ?? ((name: string) => channel(name));

  const scope = new AsyncLocalStorage<boolean>();
  const calls: (Ip01ObservedCall & { target?: string })[] = [];
  let open = true;
  const observe = (channelName: string, target?: string) => {
    if (open && scope.getStore()) calls.push({ channel: channelName, callId: `startup-call-${calls.length + 1}`, target });
  };
  const httpRequests = new WeakSet<ClientRequest>();
  const onUndici = (event: unknown) => {
    if (!scope.getStore()) return;
    const origin = (event as { request?: { origin?: string } })?.request?.origin;
    try {
      const host = origin ? new URL(origin).hostname : undefined;
      if (!isLoopbackHost(host)) observe('undici', host);
    } catch {
      observe('undici');
    }
  };
  const onHttp = (event: unknown) => {
    if (!scope.getStore()) return;
    const request = (event as { request?: ClientRequest })?.request;
    if (request) {
      if (httpRequests.has(request)) return;
      httpRequests.add(request);
    }
    const host = request?.host;
    if (!isLoopbackHost(host)) observe('http', host);
  };

  const teardowns: Array<() => void> = [];
  let syncProcessObservation!: ReturnType<typeof observeSyncProcesses>;
  try {
    const processHook = createHookImpl({
      init(_id, type) {
        if (type === 'PROCESSWRAP') observe('process');
        else if (type === 'WORKER') observe('worker');
      },
    }).enable();
    teardowns.push(() => processHook.disable());

    syncProcessObservation = observeSyncProcessesImpl((channelName) => observe(channelName));
    teardowns.push(() => syncProcessObservation.unobserve());

    const undici = channelImpl('undici:request:create');
    undici.subscribe(onUndici);
    teardowns.push(() => undici.unsubscribe(onUndici));

    const httpCreated = channelImpl('http.client.request.created');
    httpCreated.subscribe(onHttp);
    teardowns.push(() => httpCreated.unsubscribe(onHttp));

    const httpStarted = channelImpl('http.client.request.start');
    httpStarted.subscribe(onHttp);
    teardowns.push(() => httpStarted.unsubscribe(onHttp));
  } catch (error) {
    open = false;
    runRestoresSafely(teardowns);
    throw error;
  }

  const close = () => {
    if (!open) return;
    open = false;
    runRestoresSafely(teardowns);
  };
  const snapshot = (attemptId: string): Ip01IndependentCallTrace => ({
    attemptId,
    complete: open && scope.getStore() === true && syncProcessObservation.complete,
    calls: [...calls],
  });
  return {
    run: <T>(callback: () => T) => scope.run(true, callback),
    snapshot,
    seal(attemptId: string): Ip01IndependentCallTrace {
      try {
        return snapshot(attemptId);
      } finally {
        close();
      }
    },
    close,
  };
}

interface PreloadedIp01RuntimeModules {
  readonly createAppPool?: (typeof import('../../../db/pools.ts'))['createAppPool'];
  readonly Plane1RuntimeServer?: (typeof import('../src/server.ts'))['Plane1RuntimeServer'];
  readonly RemoteRunnerCoordinator?: (typeof import('../../plane1-remote-and-push/src/runner/coordinator.js'))['RemoteRunnerCoordinator'];
}

async function preloadIp01RuntimeModules(
  env: NodeJS.ProcessEnv,
  verify: Ip01PgVerifier | undefined,
): Promise<PreloadedIp01RuntimeModules> {
  // Eagerly resolve/compile legitimate local runtime modules BEFORE opening the
  // cold-start observer so cold tsx/esbuild caches under empty TMPDIR/XDG_CACHE_HOME
  // never spawn compilation workers inside `observeIp01Startup()`, while preserving
  // strict inbound-daemon isolation in IP01 mode.
  if (!verify) {
    await import('pg');
  }
  if (!env.PLANE1_SESSION_TOKEN) {
    return {};
  }
  const { createAppPool } = await import('../../../db/pools.ts');
  const { Plane1RuntimeServer } = await import('../src/server.ts');
  const RemoteRunnerCoordinator = env.IP01_RUNNER_URL
    ? (await import('../../plane1-remote-and-push/src/runner/coordinator.js')).RemoteRunnerCoordinator
    : undefined;
  return { createAppPool, Plane1RuntimeServer, RemoteRunnerCoordinator };
}

export async function startIp01Host(
  env: NodeJS.ProcessEnv,
  verify?: Ip01PgVerifier,
  observeAudit?: Ip01AuditObserver,
) {
  if (env.OPCORBIT_BUILD_PROFILE === 'commercial') {
    throw new Error('The IP01 internal host is unavailable in the commercial profile');
  }
  const config = readIp01Config(env);
  const preloaded = await preloadIp01RuntimeModules(env, verify);
  const observation = observeIp01Startup();
  try {
    return await observation.run(() => launchIp01Host(env, config, verify, observeAudit, observation, preloaded));
  } finally {
    observation.close();
  }
}

async function launchIp01Host(
  env: NodeJS.ProcessEnv,
  config: Ip01Config,
  verify: Ip01PgVerifier | undefined,
  observeAudit: Ip01AuditObserver | undefined,
  observation: ReturnType<typeof observeIp01Startup>,
  preloaded: PreloadedIp01RuntimeModules,
) {
  const emitted: Ip01AuditEvent[] = [];
  let collectStartup = true;
  const host = await prepareIp01Host(config, verify, (event) => {
    if (collectStartup) emitted.push(event);
    observeAudit?.(event);
  });
  const verifyStartup = (initialize?: () => void) => {
    const { attemptId, durableStart } = host.audit.startup;
    const status = host.status();
    const expected = [{
      attemptId, calls: [], events: [
        { type: 'host_start', state: 'ready', reason: null, bootGeneration: status.bootGeneration },
        { type: 'refresh_suppressed', phase: 'startup', bootGeneration: status.bootGeneration },
      ],
    }] as const;
    const reconcile = (trace: Ip01IndependentCallTrace) =>
      host.audit.verifyReconciliation(expected, [trace], emitted, durableStart).length === 0;

    let preflightFailed = false;
    if (status.state === 'ready') {
      host.recordStartupRefreshSuppressed();
      if (initialize && host.status().state === 'ready') {
        preflightFailed = !reconcile(observation.snapshot(attemptId));
        if (!preflightFailed && host.status().state === 'ready') initialize();
      }
    }
    collectStartup = false;
    const trace = observation.seal(attemptId);
    if (preflightFailed || status.reason === 'second_host' ||
        (host.status().state !== 'ready' && trace.complete && trace.calls.length === 0)) return false;
    return reconcile(trace) && host.status().state === 'ready';
  };
  const createDiagnostics = () => createServer(async (req, res) => {
    const validHost = req.headers.host === new URL(config.identity.runtimeUrl).host;
    const send = (code: number, body: unknown) => {
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify(body));
    };
    if (!validHost) return send(400, { ok: false });
    let url: URL;
    try {
      url = new URL(req.url ?? '/', config.identity.runtimeUrl);
    } catch {
      return send(400, { ok: false });
    }
    const reconnect = url.searchParams.get('reconnect') === '1';
    if (req.method === 'GET' && url.pathname === '/api/plane1/health') {
      const attemptId = recordIp01DiagnosticProbe(host, reconnect);
      const ip01 = ip01HealthStatus(host);
      return send(200, { ok: true, plane: 'plane1', executionMode: IP01_INTERNAL_MODE, ...ip01, ip01, attemptId });
    }
    if (req.method === 'GET' && url.pathname === '/api/plane1/ip01/handshake') {
      const result = await checkIp01HostAccess(host, reconnect, async () => 'unavailable');
      return send(result.status, result.body);
    }
    if (host.status().state === 'readonly_pending_verification' && url.pathname.startsWith('/api/plane1/')) {
      return send(423, ip01ReadonlyBody(host));
    }
    return send(req.method === 'GET' ? 404 : 405, { ok: false });
  });
  let server: Server | undefined;
  let runtime: Plane1RuntimeServer | undefined;
  let pool: Pool | undefined;
  let listening = false;
  let runner: Ip01Runner | undefined;
  let releaseRunner!: (allowed: boolean) => void;
  const runnerReady = new Promise<boolean>((resolve) => { releaseRunner = resolve; });
  try {
    try {
      if (host.status().state === 'ready' && env.PLANE1_SESSION_TOKEN) {
        const tenantId = env.IP01_TENANT_ID?.trim();
        const projectId = env.IP01_PROJECT_ID?.trim();
        const actorId = env.IP01_OWNER_ACTOR_ID?.trim();
        if (!tenantId || !projectId || !actorId) throw new Error('IP01 authenticated preview requires tenant, project and owner IDs');
        const options = host.construct(() => ({ tenantId, projectId, actorId }));
        if (!options) throw new Error('IP01 host is no longer ready');
        const createAppPool = preloaded.createAppPool ?? (await import('../../../db/pools.ts')).createAppPool;
        const Plane1RuntimeServer = preloaded.Plane1RuntimeServer ?? (await import('../src/server.ts')).Plane1RuntimeServer;
        const appUrl = new URL(env.IP01_APP_PG_URL ?? config.pgUrl);
        const verifiedUrl = new URL(config.pgUrl);
        if (appUrl.protocol !== verifiedUrl.protocol || appUrl.hostname !== verifiedUrl.hostname ||
            (appUrl.port || '5432') !== (verifiedUrl.port || '5432') || appUrl.pathname !== verifiedUrl.pathname ||
            appUrl.search || appUrl.hash) throw new Error('IP01 application pool must use the verified deployment database');
        pool = createAppPool({ DATABASE_URL: appUrl.href });
        const reviewerTokens = parseReviewerTokens(env.IP01_REVIEWER_TOKENS, actorId, env.PLANE1_SESSION_TOKEN);
        runner = await configureIp01Runner(
          env,
          options.projectId,
          config.identity.root,
          runnerReady,
          preloaded.RemoteRunnerCoordinator,
        );
        await pool.query('SELECT 1 FROM ip01_drafts LIMIT 0');
        await pool.query('SELECT 1 FROM ip01_internal_report_versions LIMIT 0');
        runtime = new Plane1RuntimeServer({
          host: '127.0.0.1', port: config.port, dataDir: config.identity.root,
          tenantId, defaultActorId: actorId, sessionToken: env.PLANE1_SESSION_TOKEN,
          allowedOrigins: parseAllowedOrigins(env.PLANE1_ALLOWED_ORIGINS),
          enableWb30: env.OPCORBIT_UNIFIED_WORKSPACE === '1',
          runnerCoordinator: runner?.coordinator,
          ip01: { host, pool, projectId, reviewerTokens, runner },
        });
      }

      if (runtime && host.status().state === 'ready') {
        listening = (await runtime.start(verifyStartup)) !== null;
      } else {
        verifyStartup();
      }
    } catch (error) {
      if (collectStartup) verifyStartup();
      if (host.status().state !== 'readonly_pending_verification') throw error;
    }
    const runnerAllowed = listening && host.status().state === 'ready';
    releaseRunner(runnerAllowed);
    if (runnerAllowed) runner?.coordinator.startHeartbeatMonitor(1000);
    if (!listening && host.status().reason !== 'second_host') {
      if (runtime) {
        await runtime.stop();
        runtime = undefined;
        await pool?.end();
        pool = undefined;
      }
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
    releaseRunner(false);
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
    audit: host.audit,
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

async function configureIp01Runner(
  env: NodeJS.ProcessEnv,
  projectId: string,
  root: string,
  startupReady: Promise<boolean>,
  preloadedCoordinator?: (typeof import('../../plane1-remote-and-push/src/runner/coordinator.js'))['RemoteRunnerCoordinator'],
): Promise<Ip01Runner | undefined> {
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
  const RemoteRunnerCoordinator =
    preloadedCoordinator ?? (await import('../../plane1-remote-and-push/src/runner/coordinator.js')).RemoteRunnerCoordinator;
  const coordinator = new RemoteRunnerCoordinator({
    sharedSecret, dispatchLedgerDir: path.join(root, 'runner-dispatch-ledger'),
    async fetchImpl(input, init) {
      // Formal recovery can queue Runner reads synchronously. Release them only
      // after the startup proof and listener have both succeeded.
      if (!await startupReady) throw new Error('IP01 Runner startup verification failed');
      return fetch(input, init);
    },
  });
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
    enableWb30: process.env.OPCORBIT_UNIFIED_WORKSPACE === '1',
    wb30EnableLiveByos: process.env.OPCORBIT_WB30_ENABLE_LIVE_BYOS === '1',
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
