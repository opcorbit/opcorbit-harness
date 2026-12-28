#!/usr/bin/env node
/**
 * OpcOrbit Unified Production Serving Entry (P0-A):
 * 1. Generates server-only CSPRNG `OPCORBIT_CONTROL_TOKEN` & `OPCORBIT_AUTH_SECRET`
 *    if unset (NEVER exposed to `NEXT_PUBLIC_*`).
 * 2. Boots Next.js on an internal loopback port whose `instrumentation.ts` starts
 *    the dedicated `worker_threads` out-of-event-loop revocation control plane on
 *    an isolated loopback port / Unix socket sharing `SharedArrayBuffer` epochs.
 * 3. Runs `createRevocationSplitProxy` on public `PORT || 3000`:
 *    - `/control/v1/*` is verified at the edge via signed HttpOnly cookie OR
 *      `Authorization: Bearer <HMAC-signed-session-token>` for `opportunity_approver`
 *      or `sme_owner`, strips any untrusted client token header, injects the
 *      server-only `x-opcorbit-control-token`, and routes DIRECTLY to the
 *      out-of-event-loop control plane (completely bypassing Next.js's event loop!).
 *    - All other paths (`/api/v1/*`, UI pages) route to the internal Next.js server
 *      with `x-opcorbit-control-token` stripped.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const requireFromHere = createRequire(import.meta.url);

function loadReverseProxyModule() {
  const { register } = requireFromHere('tsx/cjs/api');
  register();
  return requireFromHere(path.join(ROOT_DIR, 'src/http/reverse-proxy.ts'));
}

function allocateFreeLoopbackPort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function probeHttpOk(target, reqPath) {
  return new Promise((resolve) => {
    const reqOpts = target.socketPath
      ? { socketPath: target.socketPath, path: reqPath, method: 'GET', timeout: 1500 }
      : { hostname: target.host, port: target.port, path: reqPath, method: 'GET', timeout: 1500 };

    const req = http.request(reqOpts, (res) => {
      res.resume();
      resolve(res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 400);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

async function waitForReady(
  target,
  reqPath,
  label,
  timeoutMs = 30_000,
  abortSignal = null,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (abortSignal?.aborted) {
      throw new Error(`Startup aborted while waiting for ${label} readiness`);
    }
    if (await probeHttpOk(target, reqPath)) {
      return;
    }
    await new Promise((r) => {
      if (abortSignal?.aborted) {
        r();
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        r();
      };
      const timer = setTimeout(() => {
        abortSignal?.removeEventListener('abort', onAbort);
        r();
      }, 150);
      abortSignal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  throw new Error(`Timed out waiting for ${label} readiness at ${reqPath}`);
}

/**
 * P1-5 Shared BYOS Loopback Guard:
 * Whenever `OPCORBIT_BYOS_LOCAL_CLI=1` is enabled (whether via `start-byos-local.mjs`
 * or generic `start-serving.mjs`), strictly refuse any non-loopback `publicHost`!
 * When BYOS is disabled, enterprise non-loopback `HOST` bindings remain completely intact.
 */
export function assertByosLoopbackHost(publicHost, byosLocalCliEnabled) {
  const normalized = (publicHost ?? '127.0.0.1').trim();
  if (byosLocalCliEnabled && normalized !== '127.0.0.1') {
    throw new Error(
      `REFUSED_NON_LOOPBACK_BIND: OPCORBIT_BYOS_LOCAL_CLI=1 strictly requires HOST=127.0.0.1 (got "${normalized}"). BYOS internal self-use mode MUST NEVER bind to 0.0.0.0 or LAN interfaces.`,
    );
  }
  return normalized;
}

async function fetchJsonHttp(target, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...(target.socketPath
          ? { socketPath: target.socketPath }
          : { host: target.host, port: target.port }),
        path: urlPath,
        method: 'GET',
        timeout: 3000,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => {
          data += c.toString('utf8');
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: null });
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.end();
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function stopChildProcessGracefully(
  child,
  timeoutMs = 4000,
  killConfirmTimeoutMs = 1500,
  maxSuperviseMs = 30000,
) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    if (!isPidAlive(child.pid)) return;
  }
  await new Promise((resolve, reject) => {
    let settled = false;
    let killConfirmTimer = null;
    let superviseInterval = null;
    let superviseDeadlineTimer = null;
    let unconfirmedReason = null;

    const cleanupTimersAndListeners = () => {
      clearTimeout(graceTimer);
      if (killConfirmTimer) clearTimeout(killConfirmTimer);
      if (superviseInterval) clearInterval(superviseInterval);
      if (superviseDeadlineTimer) clearTimeout(superviseDeadlineTimer);
      child.off('exit', onChildExited);
      child.off('close', onChildExited);
    };

    const finishWithError = (reason) => {
      if (settled) return;
      settled = true;
      cleanupTimersAndListeners();
      const err = new Error(
        `CHILD_EXIT_UNCONFIRMED_AFTER_SIGKILL: pid=${String(child.pid)} (${reason})`,
      );
      reject(err);
    };

    const onChildExited = () => {
      if (settled) return;
      if (unconfirmedReason !== null) {
        // Child eventually vanished during supervision after initial SIGKILL failure -> still propagate error!
        finishWithError(`${unconfirmedReason}; child vanished during supervision`);
        return;
      }
      settled = true;
      cleanupTimersAndListeners();
      resolve();
    };

    const enterSupervisionOnUnconfirmed = (reason) => {
      if (settled || unconfirmedReason !== null) return;
      if (!isPidAlive(child.pid)) {
        onChildExited();
        return;
      }
      unconfirmedReason = reason;
      console.error(
        `[opcorbit-serving] CHILD_EXIT_UNCONFIRMED_AFTER_SIGKILL: pid=${String(child.pid)} (${reason}); continuing supervision until exit/ESRCH`,
      );
      let ticks = 0;
      superviseInterval = setInterval(() => {
        ticks += 1;
        if (
          child.exitCode !== null ||
          child.signalCode !== null ||
          !isPidAlive(child.pid)
        ) {
          finishWithError(`${reason}; confirmed ESRCH/exit after supervision`);
          return;
        }
        // Periodically retry SIGKILL while supervising so un-exited children cannot linger
        if (ticks % 5 === 0) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Keep supervising until ESRCH or maxSuperviseMs
          }
        }
      }, 100);
      superviseDeadlineTimer = setTimeout(() => {
        finishWithError(`${reason}; still alive after ${maxSuperviseMs}ms supervision`);
      }, maxSuperviseMs);
    };

    const graceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        let killSent = false;
        try {
          killSent = Boolean(child.kill('SIGKILL'));
        } catch (err) {
          if (!isPidAlive(child.pid)) {
            onChildExited();
            return;
          }
          enterSupervisionOnUnconfirmed(
            err instanceof Error ? err.message : String(err),
          );
          return;
        }
        // P2-4: If SIGKILL returned false while child PID is still alive, log and supervise until exit/ESRCH!
        if (!killSent && isPidAlive(child.pid)) {
          enterSupervisionOnUnconfirmed(
            'SIGKILL returned false while child PID still alive',
          );
          return;
        }
        // P1-5 + P2-4: Wait for OS exit/close confirmation AFTER SIGKILL; if still alive, enter supervision!
        killConfirmTimer = setTimeout(() => {
          enterSupervisionOnUnconfirmed(
            `exit confirmation timed out after ${killConfirmTimeoutMs}ms`,
          );
        }, killConfirmTimeoutMs);
      } else {
        onChildExited();
      }
    }, timeoutMs);
    graceTimer.unref();
    child.once('exit', onChildExited);
    child.once('close', onChildExited);
    if (child.exitCode !== null || child.signalCode !== null) {
      onChildExited();
    }
  });
}

export async function startProductionServing(options = {}) {
  if (!process.env.NODE_ENV) {
    process.env.NODE_ENV = 'production';
  }
  const byosLocalCli =
    options.byosLocalCli !== undefined
      ? Boolean(options.byosLocalCli)
      : process.env.OPCORBIT_BYOS_LOCAL_CLI?.trim() === '1';

  // P1-5 + D02: Enforce loopback guard BEFORE allocating ports or spawning!
  const publicHost = assertByosLoopbackHost(
    options.publicHost || process.env.HOST?.trim() || '127.0.0.1',
    byosLocalCli,
  );

  const publicPort = Number(options.publicPort ?? process.env.PORT ?? 3000);
  const internalHost = '127.0.0.1';

  const appPort =
    options.appPort ??
    (process.env.OPCORBIT_APP_PORT
      ? Number(process.env.OPCORBIT_APP_PORT)
      : await allocateFreeLoopbackPort(internalHost));

  const controlSocket =
    options.controlSocket ?? process.env.OPCORBIT_CONTROL_SOCKET?.trim() ?? null;
  const controlPort = controlSocket
    ? null
    : (options.controlPort ??
      (process.env.OPCORBIT_CONTROL_PORT
        ? Number(process.env.OPCORBIT_CONTROL_PORT)
        : await allocateFreeLoopbackPort(internalHost)));

  // Server-only secrets (NEVER exposed to NEXT_PUBLIC_*)
  const controlAuthToken =
    options.controlAuthToken?.trim() ||
    process.env.OPCORBIT_CONTROL_TOKEN?.trim() ||
    randomBytes(32).toString('hex');
  const authSecret =
    options.authSecret?.trim() ||
    process.env.OPCORBIT_AUTH_SECRET?.trim() ||
    randomBytes(32).toString('hex');

  const { createRevocationSplitProxy, createSessionEdgeControlAuthenticator } =
    loadReverseProxyModule();

  // P1-5 + D02: Explicitly pin OPCORBIT_BYOS_LOCAL_CLI ('0'/'1') and OPCORBIT_PUBLIC_BIND_HOST!
  // (NEVER delete OPCORBIT_BYOS_LOCAL_CLI, preventing @next/env `.env.production` from silently flipping BYOS on!)
  const childEnv = {
    ...process.env,
    NODE_ENV: 'production',
    HOST: publicHost,
    OPCORBIT_SERVING_MODE: '1',
    OPCORBIT_CONTROL_TOKEN: controlAuthToken,
    OPCORBIT_AUTH_SECRET: authSecret,
    OPCORBIT_CONTROL_HOST: internalHost,
    OPCORBIT_PUBLIC_BIND_HOST: publicHost,
    OPCORBIT_BYOS_LOCAL_CLI: byosLocalCli ? '1' : '0',
    ...(options.byosExtraDeniedPgPorts ||
    process.env.OPCORBIT_BYOS_EXTRA_DENIED_PG_PORTS
      ? {
          OPCORBIT_BYOS_EXTRA_DENIED_PG_PORTS:
            options.byosExtraDeniedPgPorts ??
            process.env.OPCORBIT_BYOS_EXTRA_DENIED_PG_PORTS,
        }
      : {}),
    ...(options.byosCodexBin || process.env.OPCORBIT_BYOS_CODEX_BIN
      ? {
          OPCORBIT_BYOS_CODEX_BIN:
            options.byosCodexBin ?? process.env.OPCORBIT_BYOS_CODEX_BIN,
        }
      : {}),
    ...(options.byosCodexSha256 || process.env.OPCORBIT_BYOS_CODEX_SHA256
      ? {
          OPCORBIT_BYOS_CODEX_SHA256:
            options.byosCodexSha256 ?? process.env.OPCORBIT_BYOS_CODEX_SHA256,
        }
      : {}),
    ...(options.actorPasscodesJson
      ? { OPCORBIT_ACTOR_PASSCODES_JSON: options.actorPasscodesJson }
      : {}),
    ...(controlSocket
      ? { OPCORBIT_CONTROL_SOCKET: controlSocket }
      : { OPCORBIT_CONTROL_PORT: String(controlPort) }),
  };
  // Explicitly scrub any accidental browser-exposed control token env var
  delete childEnv.NEXT_PUBLIC_CONTROL_AUTH_TOKEN;
  delete childEnv.OPCORBIT_BYOS_AGY_LOCAL_COMPAT;

  if (options.abortSignal?.aborted) {
    throw new Error('Startup aborted before spawning Next.js child');
  }

  const nextBin = options.nextBin ?? path.join(ROOT_DIR, 'node_modules', '.bin', 'next');
  const nextArgs = options.nextArgs ?? ['start', '-H', internalHost, '-p', String(appPort)];
  const childGraceTimeoutMs = options.childGraceTimeoutMs ?? 4000;
  const nextChild = spawn(
    nextBin,
    nextArgs,
    {
      cwd: ROOT_DIR,
      env: childEnv,
      stdio: 'inherit',
    },
  );

  let proxy = null;
  let cleanupPromise = null;
  const cleanupAll = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (proxy) {
        await proxy.close().catch(() => {});
      }
      await stopChildProcessGracefully(nextChild, childGraceTimeoutMs);
    })();
    return cleanupPromise;
  };

  // P1-5: Immediately expose the shared single child cleanup promise to callers (e.g. start-byos-local.mjs)
  // BEFORE waitForReady begins so readiness-phase SIGTERM awaits full TERM -> KILL -> exit confirmation!
  if (typeof options.onChildCleanupRegistered === 'function') {
    options.onChildCleanupRegistered(cleanupAll);
  }

  // D13: Wire caller AbortSignal immediately after spawning nextChild so SIGTERM during startup kills nextChild cleanly!
  const onExternalAbort = () => {
    void cleanupAll();
  };
  if (options.abortSignal) {
    options.abortSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const detachExternalAbort = () => {
    options.abortSignal?.removeEventListener('abort', onExternalAbort);
  };

  // P2-9 + P2-4: Register cleanup for startup signals/errors; propagate unconfirmed SIGKILL as exit 1!
  const onEarlySignal = () => {
    void cleanupAll().then(
      () => process.exit(130),
      (err) => {
        console.error(
          `[opcorbit-serving] Startup signal cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      },
    );
  };
  if (options.registerStartupSignals !== false) {
    process.once('SIGINT', onEarlySignal);
    process.once('SIGTERM', onEarlySignal);
  }
  const detachEarlySignals = () => {
    process.off('SIGINT', onEarlySignal);
    process.off('SIGTERM', onEarlySignal);
  };

  const controlTarget = controlSocket
    ? { socketPath: controlSocket }
    : { host: internalHost, port: controlPort };
  const appTarget = { host: internalHost, port: appPort };

  const childExitPromise = new Promise((_, reject) => {
    nextChild.once('exit', (code, signal) => {
      reject(
        new Error(
          `Next.js child exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        ),
      );
    });
  });

  try {
    await Promise.race([
      Promise.all([
        waitForReady(
          controlTarget,
          '/control/v1/health',
          'control-plane',
          30_000,
          options.abortSignal ?? null,
        ),
        waitForReady(
          appTarget,
          '/api/v1/health',
          'next-app',
          30_000,
          options.abortSignal ?? null,
        ),
      ]),
      childExitPromise,
    ]);

    if (options.abortSignal?.aborted) {
      throw new Error('Startup aborted before opening public listener');
    }

    // D02: Strictly verify child /api/v1/health is HTTP 200, valid JSON, boolean byosLocalCliActive,
    // AND exact equality with parent byosLocalCli BEFORE opening public proxy!
    const healthResp = await fetchJsonHttp(appTarget, '/api/v1/health').catch(
      () => null,
    );
    const rawChildByosActive = healthResp?.json?.data?.byosLocalCliActive;
    if (
      !healthResp ||
      healthResp.status !== 200 ||
      typeof rawChildByosActive !== 'boolean'
    ) {
      throw new Error(
        `REFUSED_HEALTH_VERIFICATION_FAILED: Child /api/v1/health returned invalid status=${String(healthResp?.status ?? 0)} or non-boolean byosLocalCliActive`,
      );
    }
    if (rawChildByosActive !== byosLocalCli) {
      throw new Error(
        `REFUSED_BYOS_EFFECTIVE_STATE_MISMATCH: Child byosLocalCliActive=${String(rawChildByosActive)} disagrees with parent byosLocalCli=${String(byosLocalCli)} (publicHost="${publicHost}")`,
      );
    }
    if (rawChildByosActive && publicHost !== '127.0.0.1') {
      throw new Error(
        `REFUSED_BYOS_EFFECTIVE_HOST_MISMATCH: Child Next.js enabled BYOS local CLI while publicHost="${publicHost}" !== 127.0.0.1`,
      );
    }

    const revokedSessionIds = new Set();

    proxy = createRevocationSplitProxy({
      controlTarget,
      appTarget,
      revokedSessionIds,
      sessionAuthSecret: authSecret,
      controlAuthToken,
      authorizeControlRequest: createSessionEdgeControlAuthenticator({
        controlAuthToken,
        authSecret,
        revokedSessionIds,
      }),
    });

    // P2-9: proxy.start() is strictly INSIDE try/catch so port conflicts kill nextChild cleanly!
    const listening = await proxy.start(publicPort, publicHost);
    detachEarlySignals();
    detachExternalAbort();

    return {
      publicUrl: listening.baseUrl,
      publicPort: listening.port,
      appTarget,
      controlTarget,
      proxy,
      nextChild,
      shutdown: cleanupAll,
    };
  } catch (err) {
    detachEarlySignals();
    detachExternalAbort();
    await cleanupAll();
    throw err;
  }
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectEntry) {
  let activeHandle = null;
  let pendingSignal = false;
  let shuttingDown = false;
  const runReadyShutdown = () => {
    if (!activeHandle || shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      let exitCode = 0;
      try {
        await activeHandle.shutdown();
      } catch (err) {
        exitCode = 1;
        console.error(
          '[opcorbit-serving] Shutdown failed:',
          err instanceof Error ? err.message : err,
        );
      } finally {
        process.exit(exitCode);
      }
    })();
  };
  const onDirectSignal = () => {
    pendingSignal = true;
    if (activeHandle) {
      runReadyShutdown();
    }
  };
  process.once('SIGINT', onDirectSignal);
  process.once('SIGTERM', onDirectSignal);

  startProductionServing()
    .then((handle) => {
      activeHandle = handle;
      if (pendingSignal) {
        runReadyShutdown();
        return;
      }
      console.log(
        `[opcorbit-serving] Split proxy listening on ${handle.publicUrl} -> app=${handle.appTarget.host}:${handle.appTarget.port}, control=${handle.controlTarget.socketPath ?? `${handle.controlTarget.host}:${handle.controlTarget.port}`}`,
      );
    })
    .catch((err) => {
      console.error('[opcorbit-serving] Fatal startup error:', err);
      process.exit(1);
    });
}
