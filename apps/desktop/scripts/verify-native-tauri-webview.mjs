#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Reproducible Native macOS Tauri 2 WebView End-to-End Verification Script (Ref #10 Part 2).
 *
 * Validates:
 *   1. Desktop production dist (`apps/desktop/dist`) build & zero-secret/CSP hygiene
 *   2. Rust host (`apps/desktop/src-tauri`) `cargo test` + release binary build (`tauri/custom-protocol`)
 *   3. Native macOS Tauri 2 WKWebView end-to-end smoke checks against isolated loopback mock
 *      servers bound directly to OS-assigned ephemeral port 0 inside an isolated `mktemp` dir:
 *      - Scenario A (Fail-Closed 503): HTTP 503 on `/api/plane1/health` -> Rust host probes with
 *        exact session token, rejects bootstrap fail-closed, and WKWebView issues 0 hydration
 *        requests throughout the post-probe observation window.
 *      - Scenario B (Fail-Closed Malformed 200): Non-JSON HTTP 200 on `/api/plane1/health` ->
 *        Rust host probes with exact session token, rejects bootstrap fail-closed, and WKWebView
 *        issues 0 hydration requests throughout the post-probe observation window.
 *      - Scenario C (Ready Full `hydrateAll`): HTTP 200 valid health -> Rust host delivers
 *        out-of-band `Plane1BootstrapPayload` (without HMAC secret) over native IPC and native
 *        macOS WKWebView completes ALL required `hydrateAll` endpoints (`health`, `bots`,
 *        `worktrees`, `quota`, `decisions`, `messages`, `browser-ops preview`) with exact
 *        `Origin: tauri://localhost`, exact `x-opcorbit-session-token`, HTTP 200 responses,
 *        0 error/rejected hydration requests, and 0 HMAC secret leaks.
 *
 * Usage:
 *   node apps/desktop/scripts/verify-native-tauri-webview.mjs [--skip-build]
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, '..');
const TAURI_DIR = path.join(DESKTOP_DIR, 'src-tauri');
const DIST_DIR = path.join(DESKTOP_DIR, 'dist');
const CARGO_MANIFEST = path.join(TAURI_DIR, 'Cargo.toml');
const RELEASE_BIN = path.join(TAURI_DIR, 'target', 'release', 'opcorbit-desktop');
const DEBUG_BIN = path.join(TAURI_DIR, 'target', 'debug', 'opcorbit-desktop');

const LOOPBACK_HOST = '127.0.0.1';
const TRUSTED_TAURI_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

/**
 * Complete set of `hydrateAll()` projection endpoints in `Plane1HttpCockpitAdapter`
 * (`packages/plane1-cockpit-runtime/src/http-cockpit-adapter.ts`).
 */
const REQUIRED_HYDRATE_ALL_ENDPOINTS = [
  { key: 'health', match: (pathname) => pathname === '/api/plane1/health' },
  { key: 'bots', match: (pathname) => pathname === '/api/plane1/bots' },
  { key: 'worktrees', match: (pathname) => pathname === '/api/plane1/worktrees' },
  { key: 'quota', match: (pathname) => pathname === '/api/plane1/quota' },
  { key: 'decisions', match: (pathname) => pathname === '/api/plane1/decisions' },
  { key: 'messages', match: (pathname) => pathname === '/api/plane1/messages' },
  {
    key: 'browserPreview',
    match: (pathname) => /^\/api\/plane1\/browser-ops\/[^/]+\/preview$/.test(pathname),
  },
];

const FAIL_CLOSED_POST_PROBE_WINDOW_MS = 2_000;
const SKIP_BUILD = process.argv.includes('--skip-build');
const activeChildren = new Set();
const activeServers = new Set();

export { FAIL_CLOSED_POST_PROBE_WINDOW_MS };

export async function observeFailClosedPostProbeWindow({
  getObserved,
  isAborted,
  probeTimeoutMs,
  quietWindowMs = FAIL_CLOSED_POST_PROBE_WINDOW_MS,
  pollIntervalMs = 100,
  now = () => Date.now(),
  sleepImpl = sleep,
}) {
  const findFirstHealthProbe = () =>
    getObserved().find(
      (r) =>
        r.method === 'GET' &&
        r.pathname === '/api/plane1/health' &&
        r.origin === null &&
        r.tokenMatched,
    );

  // Phase 1: Wait for the first valid Rust loopback health probe up to probeTimeoutMs.
  const probeDeadline = now() + probeTimeoutMs;
  let firstProbe = findFirstHealthProbe();
  while (!firstProbe && !isAborted() && now() < probeDeadline) {
    const remaining = probeDeadline - now();
    await sleepImpl(Math.min(pollIntervalMs, Math.max(1, remaining)));
    firstProbe = findFirstHealthProbe();
  }
  if (!firstProbe) {
    firstProbe = findFirstHealthProbe();
  }
  if (!firstProbe) {
    const aborted = isAborted();
    return {
      probeTimedOut: !aborted,
      firstProbeAtMs: null,
      observedQuietMs: 0,
      quietWindowCompleted: false,
      abortedDuringObservation: aborted,
    };
  }

  // Phase 2: Always observe a full, uninterrupted >= quietWindowMs post-probe quiet window
  // measured from firstProbeAtMs while the child process remains alive (independent of probeDeadline).
  const firstProbeAtMs =
    typeof firstProbe.observedAtMs === 'number' ? firstProbe.observedAtMs : now();
  const quietDeadline = firstProbeAtMs + quietWindowMs;
  while (!isAborted() && now() < quietDeadline) {
    const remaining = quietDeadline - now();
    await sleepImpl(Math.min(pollIntervalMs, Math.max(1, remaining)));
  }

  const observedQuietMs = Math.max(0, now() - firstProbeAtMs);
  const abortedDuringObservation = isAborted();
  const quietWindowCompleted =
    !abortedDuringObservation && observedQuietMs >= quietWindowMs;

  return {
    probeTimedOut: false,
    firstProbeAtMs,
    observedQuietMs,
    quietWindowCompleted,
    abortedDuringObservation,
  };
}

/**
 * Formats observed requests into sanitized structured summaries (P2-04: pathname only,
 * zero query/fragment strings, zero raw Origin values or raw stderr text).
 */
function formatSanitizedObservedPaths(observed) {
  return observed.map(
    (r) =>
      `${r.method} ${r.pathname} (status=${r.responseStatus}, origin=${r.origin === null ? 'none' : 'present'})`,
  );
}

/**
 * P1-09: Independent unauthenticated zero-traffic gate (release binary with empty Keychain):
 * MUST emit 0 runtime health probes, 0 business IPC requests, 0 direct WebView requests, 0 leaks.
 */
export function evaluateUnauthenticatedZeroTrafficScenario({
  name,
  port,
  observed,
  observedQuietMs,
  quietWindowMs = FAIL_CLOSED_POST_PROBE_WINDOW_MS,
  abortedDuringObservation = false,
  stderrText = '',
}) {
  const leakedCount = observed.filter((r) => r.leakedSecret).length;
  const rustHealthProbes = observed.filter(
    (r) => r.method === 'GET' && r.pathname === '/api/plane1/health' && r.origin === null,
  );
  const directWebviewRequests = observed.filter((r) => r.origin !== null);
  const quietSatisfied = !abortedDuringObservation && observedQuietMs >= quietWindowMs;
  const passed =
    quietSatisfied &&
    observed.length === 0 &&
    rustHealthProbes.length === 0 &&
    directWebviewRequests.length === 0 &&
    leakedCount === 0;

  return {
    name,
    passed,
    diagnosticCode: passed
      ? 'OK'
      : !quietSatisfied
        ? 'QUIET_WINDOW_INCOMPLETE'
        : 'UNAUTHENTICATED_TRAFFIC_VIOLATION',
    reason: passed
      ? `Unauthenticated zero-traffic check passed: 0 runtime probes, 0 business IPC requests, 0 direct WebView requests across ${observedQuietMs}ms`
      : `Unauthenticated zero-traffic check failed: totalRequests=${observed.length}, healthProbes=${rustHealthProbes.length}, directWebview=${directWebviewRequests.length}, quietMs=${observedQuietMs}`,
    port,
    rustHealthProbeCount: rustHealthProbes.length,
    nativeIpcRequestCount: observed.filter((r) => r.origin === null).length,
    directWebviewRequestCount: directWebviewRequests.length,
    observedQuietMs,
    quietWindowCompleted: quietSatisfied,
    leakedSecretCount: leakedCount,
    observedPaths: formatSanitizedObservedPaths(observed),
    hasStderr: stderrText.length > 0,
    stderrByteLength: Buffer.byteLength(stderrText, 'utf8'),
  };
}

export function evaluateFailClosedScenario({
  name,
  mode,
  port,
  observed,
  observation,
  probeTimeoutMs = 12_000,
  quietWindowMs = FAIL_CLOSED_POST_PROBE_WINDOW_MS,
  stderrText = '',
}) {
  const leakedCount = observed.filter((r) => r.leakedSecret).length;
  const expectedHealthStatus = mode === 'fail_closed_503' ? 503 : 200;
  // P2-C: ONLY the single first matching startup probe is exempt; ANY other request (duplicate health,
  // unmatched token GET /api/plane1/health, any other path/method, or any WebView request) fails closed!
  const firstValidStartupProbeIdx = observed.findIndex(
    (r) =>
      r.method === 'GET' &&
      r.pathname === '/api/plane1/health' &&
      r.origin === null &&
      r.tokenMatched === true &&
      (r.requestRole === undefined || r.requestRole === 'startup_probe') &&
      r.responseStatus === expectedHealthStatus,
  );
  const rustHealthProbes = observed.filter(
    (r) =>
      r.method === 'GET' &&
      r.pathname === '/api/plane1/health' &&
      r.origin === null &&
      r.tokenMatched === true &&
      (r.requestRole === undefined || r.requestRole === 'startup_probe'),
  );
  const webviewRequests = observed.filter((r) => r.origin !== null);
  const extraRequests =
    firstValidStartupProbeIdx >= 0
      ? observed.filter((_, idx) => idx !== firstValidStartupProbeIdx)
      : observed;
  const cockpitHydrationRequests = extraRequests;
  const probeStatusMatched = firstValidStartupProbeIdx >= 0;
  const quietSatisfied =
    !observation.probeTimedOut &&
    !observation.abortedDuringObservation &&
    observation.quietWindowCompleted === true &&
    observation.observedQuietMs >= quietWindowMs;

  const passed =
    quietSatisfied &&
    probeStatusMatched &&
    webviewRequests.length === 0 &&
    extraRequests.length === 0 &&
    leakedCount === 0;
  const failKind =
    mode === 'fail_closed_503' ? 'HTTP 503' : 'malformed HTTP 200 payload';

  let diagnosticCode = 'OK';
  let reason;
  if (passed) {
    reason = `Native macOS Tauri 2 host rejected ${failKind} fail-closed, and WKWebView remained settled for ${observation.observedQuietMs}ms (>= ${quietWindowMs}ms) with 0 WebView requests, 0 cockpit hydration requests, and 0 secret leaks`;
  } else if (observation.probeTimedOut) {
    diagnosticCode = 'PROBE_TIMEOUT';
    reason = `Timeout waiting ${probeTimeoutMs}ms for Rust health probe (${failKind}): rustHealthProbes=${rustHealthProbes.length}`;
  } else if (!quietSatisfied) {
    diagnosticCode = 'QUIET_WINDOW_INCOMPLETE';
    reason = `Post-probe quiet window incomplete (${failKind}): observedQuietMs=${observation.observedQuietMs}ms < required ${quietWindowMs}ms (aborted=${Boolean(observation.abortedDuringObservation)})`;
  } else {
    diagnosticCode = 'FAIL_CLOSED_VIOLATION';
    reason = `Fail-closed check (${failKind}) failed: rustHealthProbes=${rustHealthProbes.length}, probeStatusMatched=${probeStatusMatched}, webviewRequests=${webviewRequests.length}, cockpitHydrationRequests=${cockpitHydrationRequests.length}, observedQuietMs=${observation.observedQuietMs}ms, leakedCount=${leakedCount}`;
  }

  return {
    name,
    passed,
    diagnosticCode,
    reason,
    port,
    rustHealthProbeCount: rustHealthProbes.length,
    webviewRequestCount: webviewRequests.length,
    hydrationRequestCount: cockpitHydrationRequests.length,
    observedQuietMs: observation.observedQuietMs,
    quietWindowCompleted: observation.quietWindowCompleted,
    probeTimedOut: observation.probeTimedOut,
    postProbeSettleWindowMs: quietWindowMs,
    leakedSecretCount: leakedCount,
    observedPaths: formatSanitizedObservedPaths(observed),
    hasStderr: stderrText.length > 0,
    stderrByteLength: Buffer.byteLength(stderrText, 'utf8'),
  };
}

function runSyncOrThrow(cmd, args, options = {}) {
  console.log(`\n==> Running: ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    env: process.env,
    ...options,
  });
  if (res.error) {
    throw new Error(`Failed to execute '${cmd}': ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `Command '${cmd} ${args.join(' ')}' exited with code ${res.status ?? 'null'} (signal: ${res.signal ?? 'none'})`,
    );
  }
}

async function terminateChildCleanly(child, graceMs = 2000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    activeChildren.delete(child);
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      resolve();
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const timer = setTimeout(() => {
      if (!settled) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        setTimeout(finish, 300);
      }
    }, graceMs);
    timer.unref();
  });
}

function closeServerCleanly(server) {
  return new Promise((resolve) => {
    activeServers.delete(server);
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createIsolatedMockRuntime({
  mode,
  expectedToken,
  forbiddenHmacSecret,
}) {
  const observed = [];
  let boundPort = 0;

  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    const method = req.method ?? 'GET';
    const origin =
      typeof req.headers.origin === 'string' ? req.headers.origin : null;
    const userAgent =
      typeof req.headers['user-agent'] === 'string'
        ? req.headers['user-agent']
        : null;
    const tokenHeader =
      typeof req.headers['x-opcorbit-session-token'] === 'string'
        ? req.headers['x-opcorbit-session-token']
        : null;

    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const rawHeadersText = JSON.stringify(req.headers);
      const leakedSecret =
        url.includes(forbiddenHmacSecret) ||
        rawHeadersText.includes(forbiddenHmacSecret) ||
        bodyStr.includes(forbiddenHmacSecret);

      const pathname = new URL(url, `http://${LOOPBACK_HOST}:${boundPort || 1}`).pathname;

      const hasBusinessIpcAssertion =
        req.headers['x-opcorbit-ipc-channel'] === 'business_ipc' ||
        (typeof req.headers.authorization === 'string' &&
          req.headers.authorization.startsWith('Bearer '));
      // P1-09b: Record ONLY the safe boolean-derived role string (NEVER record any credential value!)
      const requestRole =
        origin !== null
          ? 'direct_webview'
          : hasBusinessIpcAssertion
            ? 'business_ipc'
            : 'startup_probe';

      const record = {
        timestamp: new Date().toISOString(),
        observedAtMs: Date.now(),
        method,
        url,
        pathname,
        origin,
        userAgent,
        requestRole,
        tokenMatched: tokenHeader === expectedToken,
        leakedSecret,
        responseStatus: 0,
      };
      observed.push(record);

      const corsHeaders = {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers':
          'content-type, accept, x-opcorbit-session-token, x-requested-with, x-client-device-type',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (origin && TRUSTED_TAURI_ORIGINS.has(origin)) {
        corsHeaders['Access-Control-Allow-Origin'] = origin;
        corsHeaders.Vary = 'Origin';
      }

      if (method === 'OPTIONS') {
        record.responseStatus = 204;
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      const sendJson = (status, payload) => {
        record.responseStatus = status;
        const body = JSON.stringify(payload);
        res.writeHead(status, {
          ...corsHeaders,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
      };

      if (pathname === '/api/plane1/health') {
        if (mode === 'fail_closed_503') {
          sendJson(503, {
            ok: false,
            code: 'RUNTIME_DEGRADED_503',
            message:
              'Simulated 503 for native Tauri WebView fail-closed gate verification',
          });
          return;
        }
        if (mode === 'fail_closed_malformed_200') {
          record.responseStatus = 200;
          const brokenBody = '<html>not-json-health-payload</html>';
          res.writeHead(200, {
            ...corsHeaders,
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': Buffer.byteLength(brokenBody),
          });
          res.end(brokenBody);
          return;
        }
        sendJson(200, {
          ok: true,
          plane: 'plane1',
          executionMode: 'byos_internal_self_use',
          formalExecutorReady: { byok: false, n1x_vllm: false },
          host: LOOPBACK_HOST,
          port: boundPort,
          policyEpoch: 2,
          controlEpoch: 2,
          activeRunCount: 0,
          uptimeMs: 100,
          serverTime: new Date().toISOString(),
          packagesWired: [],
        });
        return;
      }

      if (tokenHeader !== expectedToken) {
        sendJson(401, { ok: false, code: 'UNAUTHORIZED' });
        return;
      }

      if (pathname === '/api/plane1/bots') {
        sendJson(200, {
          ok: true,
          bots: [
            {
              id: 'bot_cos',
              name: 'CoS',
              role: 'Chief of Staff',
              pendingDecisionCount: 0,
            },
          ],
          engines: [],
          defaultEngineSelection: {
            engine: 'agy',
            model: 'gemini-4-neon',
            effort: 'high',
          },
        });
        return;
      }

      if (pathname === '/api/plane1/quota') {
        sendJson(200, {
          ok: true,
          buckets: [],
          singleActiveOwnership: {
            active: false,
            ownerBotId: null,
            ownerBotName: null,
            runId: null,
          },
        });
        return;
      }

      if (pathname === '/api/plane1/worktrees') {
        sendJson(200, { ok: true, worktrees: [] });
        return;
      }

      if (pathname === '/api/plane1/decisions') {
        sendJson(200, { ok: true, decisions: [] });
        return;
      }

      if (pathname === '/api/plane1/messages') {
        sendJson(200, { ok: true, botId: 'bot_cos', messages: [], sessions: [] });
        return;
      }

      if (pathname === '/api/plane1/execution-mode') {
        sendJson(200, {
          ok: true,
          executionMode: 'byos_internal_self_use',
          formalExecutorReady: { byok: false, n1x_vllm: false },
        });
        return;
      }

      if (/^\/api\/plane1\/browser-ops\/[^/]+\/preview$/.test(pathname)) {
        sendJson(200, {
          ok: true,
          sessionId: 'cockpit-browser-main',
          browserOps: {
            currentUrl: null,
            pageTitle: 'idle',
            status: 'idle',
            screenshotUrl: null,
            screenshotCapturedAt: null,
            actionTrace: [],
            pendingIrreversibleAction: null,
          },
        });
        return;
      }

      sendJson(404, { ok: false, code: 'NOT_FOUND', pathname });
    });
  });

  // Bind directly to OS-assigned ephemeral port 0 (no release-rebind TOCTOU or fixed-pool contention).
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK_HOST, () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string' || addr.port <= 0) {
        server.close(() =>
          reject(new Error('Failed to resolve OS-assigned ephemeral loopback port')),
        );
        return;
      }
      boundPort = addr.port;
      activeServers.add(server);
      resolve({
        port: boundPort,
        server,
        observed,
        close: () => closeServerCleanly(server),
      });
    });
  });
}

function verifyProductionDist() {
  const indexHtmlPath = path.join(DIST_DIR, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(`Missing production dist index.html at ${indexHtmlPath}`);
  }
  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  if (!indexHtml.includes('<div id="root">')) {
    throw new Error('Production dist index.html missing #root mount element');
  }
  if (indexHtml.includes('p1hcsec_') || indexHtml.includes('p1tok_')) {
    throw new Error('Production dist index.html must never embed runtime tokens/secrets');
  }
  const assetsDir = path.join(DIST_DIR, 'assets');
  const assetFiles = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : [];
  const jsFiles = assetFiles.filter((f) => f.endsWith('.js'));
  const cssFiles = assetFiles.filter((f) => f.endsWith('.css'));
  if (jsFiles.length === 0 || cssFiles.length === 0) {
    throw new Error('Production dist/assets missing bundled JS or CSS files');
  }
  return {
    indexHtmlBytes: Buffer.byteLength(indexHtml, 'utf8'),
    jsBundleCount: jsFiles.length,
    cssBundleCount: cssFiles.length,
  };
}

/**
 * P1-09b: Strictly separates `startup_probe` from `business_ipc` by request role AND arrival order:
 * 1. Requires >= 1 `startup_probe` `GET /api/plane1/health` (`origin === null`, `tokenMatched`, HTTP 200);
 * 2. Requires ALL `business_ipc` requests to arrive STRICTLY AFTER the first startup health probe;
 * 3. Requires `business_ipc` GET requests (`origin === null`, `tokenMatched`, HTTP 200) to independently
 *    cover ALL 7 required `hydrateAll()` endpoints (including `business_ipc` `/api/plane1/health`) —
 *    repeated `startup_probe` `/health` calls can NEVER substitute for business `/health`!
 */
export function evaluateHydrateAllProgress(observed) {
  const startupProbeIdx = observed.findIndex(
    (r) =>
      r.method === 'GET' &&
      r.pathname === '/api/plane1/health' &&
      r.origin === null &&
      r.tokenMatched &&
      r.responseStatus === 200 &&
      r.requestRole === 'startup_probe',
  );
  const startupHealthProbeSeen = startupProbeIdx >= 0;
  const startupProbeAtMs =
    startupHealthProbeSeen && typeof observed[startupProbeIdx]?.observedAtMs === 'number'
      ? observed[startupProbeIdx].observedAtMs
      : null;

  const firstBusinessIdx = observed.findIndex((r) => r.requestRole === 'business_ipc');
  const firstBusinessAtMs =
    firstBusinessIdx >= 0 && typeof observed[firstBusinessIdx]?.observedAtMs === 'number'
      ? observed[firstBusinessIdx].observedAtMs
      : null;

  const businessBeforeStartupProbe =
    firstBusinessIdx >= 0 &&
    (!startupHealthProbeSeen ||
      firstBusinessIdx < startupProbeIdx ||
      (startupProbeAtMs !== null &&
        firstBusinessAtMs !== null &&
        firstBusinessAtMs < startupProbeAtMs));

  const businessIpcGets = observed.filter(
    (r, idx) =>
      startupHealthProbeSeen &&
      idx > startupProbeIdx &&
      r.method === 'GET' &&
      r.origin === null &&
      r.tokenMatched &&
      r.responseStatus === 200 &&
      r.requestRole === 'business_ipc',
  );

  const completed = {};
  for (const ep of REQUIRED_HYDRATE_ALL_ENDPOINTS) {
    completed[ep.key] = businessIpcGets.some((r) => ep.match(r.pathname));
  }
  const missing = REQUIRED_HYDRATE_ALL_ENDPOINTS.filter(
    (ep) => !completed[ep.key],
  ).map((ep) => ep.key);
  const unmatchedTokenCount = observed.filter((r) => !r.tokenMatched).length;
  const directWebviewCount = observed.filter((r) => r.origin !== null).length;
  return {
    startupHealthProbeSeen,
    businessBeforeStartupProbe,
    businessIpcRequestCount: businessIpcGets.length,
    unmatchedTokenCount,
    directWebviewCount,
    completed,
    missing,
    allCompleted:
      startupHealthProbeSeen &&
      !businessBeforeStartupProbe &&
      unmatchedTokenCount === 0 &&
      directWebviewCount === 0 &&
      missing.length === 0,
  };
}

export function evaluateReadyIpcScenario({
  name,
  port,
  observed,
  stderrText = '',
}) {
  const leakedCount = observed.filter((r) => r.leakedSecret).length;
  const rustHealthProbes = observed.filter(
    (r) =>
      r.method === 'GET' &&
      r.pathname === '/api/plane1/health' &&
      r.origin === null &&
      r.tokenMatched &&
      r.requestRole === 'startup_probe',
  );
  const hydrateAll = evaluateHydrateAllProgress(observed);
  // C3 zero-direct-WebView invariant: WebView MUST NOT issue direct loopback HTTP calls with browser Origin!
  const directWebviewRequests = observed.filter((r) => r.origin !== null);
  const nativeIpcRequests = observed.filter((r) => r.origin === null);
  const allNativeTokensMatched =
    nativeIpcRequests.length > 0 &&
    nativeIpcRequests.every((r) => r.tokenMatched);
  const failedResponses = observed.filter(
    (r) => r.responseStatus !== 200 && r.responseStatus !== 204,
  );

  const passed =
    rustHealthProbes.length >= 1 &&
    rustHealthProbes.every((r) => r.responseStatus === 200) &&
    hydrateAll.allCompleted &&
    !hydrateAll.businessBeforeStartupProbe &&
    directWebviewRequests.length === 0 &&
    allNativeTokensMatched &&
    failedResponses.length === 0 &&
    leakedCount === 0;

  let diagnosticCode = 'OK';
  if (!passed) {
    if (directWebviewRequests.length > 0) {
      diagnosticCode = 'DIRECT_WEBVIEW_VIOLATION';
    } else if (hydrateAll.businessBeforeStartupProbe) {
      diagnosticCode = 'BUSINESS_BEFORE_STARTUP_PROBE';
    } else if (!hydrateAll.allCompleted) {
      diagnosticCode = 'HYDRATION_INCOMPLETE';
    } else {
      diagnosticCode = 'READY_IPC_VIOLATION';
    }
  }

  return {
    name,
    passed,
    diagnosticCode,
    reason: passed
      ? 'Native macOS Tauri 2 host completed startup probe followed by C3 zero-credential business IPC hydration across ALL 7 endpoints with 0 direct WebView HTTP requests, exact Rust-injected session token, 0 failed responses, and 0 secret leaks'
      : `Ready IPC check failed: rustHealthProbes=${rustHealthProbes.length}, businessBeforeStartupProbe=${hydrateAll.businessBeforeStartupProbe}, missingHydrateAll=${JSON.stringify(hydrateAll.missing)}, directWebviewRequests=${directWebviewRequests.length}, allNativeTokensMatched=${allNativeTokensMatched}, failedResponses=${failedResponses.length}, leakedCount=${leakedCount}`,
    port,
    rustHealthProbeCount: rustHealthProbes.length,
    businessBeforeStartupProbe: hydrateAll.businessBeforeStartupProbe,
    businessIpcRequestCount: hydrateAll.businessIpcRequestCount,
    hydrateAllCompleted: hydrateAll.completed,
    missingHydrateAllEndpoints: hydrateAll.missing,
    nativeIpcRequestCount: nativeIpcRequests.length,
    directWebviewRequestCount: directWebviewRequests.length,
    failedResponseCount: failedResponses.length,
    leakedSecretCount: leakedCount,
    observedPaths: formatSanitizedObservedPaths(observed),
    hasStderr: stderrText.length > 0,
    stderrByteLength: Buffer.byteLength(stderrText, 'utf8'),
  };
}

async function runNativeWebviewScenario({
  name,
  mode,
  tempDir,
  waitTimeoutMs,
  binaryPath = RELEASE_BIN,
  enableDebugTestAuthFixture = false,
}) {
  const sessionToken = `p1tok_test_${mode}_aaaaaaaaaaaaaaaaaaaa`;
  const hmacSecret = `p1hcsec_test_${mode}_1111111111111111111111111111`;
  const mock = await createIsolatedMockRuntime({
    mode,
    expectedToken: sessionToken,
    forbiddenHmacSecret: hmacSecret,
  });
  const { port } = mock;

  const stderrChunks = [];
  let child = null;
  let spawnError = null;
  let earlyExit = null;

  let scenarioAuthDir = null;
  try {
    const scenarioEnv = {
      ...process.env,
      OPCORBIT_PLANE1_EXTERNAL_URL: `http://${LOOPBACK_HOST}:${port}`,
      OPCORBIT_PLANE1_EXTERNAL_SESSION_TOKEN: sessionToken,
      OPCORBIT_PLANE1_EXTERNAL_HUMAN_CONFIRM_HMAC_SECRET: hmacSecret,
      OPCORBIT_START_VIEW: 'cockpit',
    };
    if (enableDebugTestAuthFixture) {
      // P1-09a: Bind an exclusive per-scenario isolated temp auth state directory!
      scenarioAuthDir = fs.mkdtempSync(path.join(tempDir, `auth-${mode}-`));
      scenarioEnv.OPCORBIT_DESKTOP_TEST_AUTH_FIXTURE = '1';
      scenarioEnv.OPCORBIT_DESKTOP_TEST_AUTH_STATE_DIR = scenarioAuthDir;
    } else {
      delete scenarioEnv.OPCORBIT_DESKTOP_TEST_AUTH_FIXTURE;
      delete scenarioEnv.OPCORBIT_DESKTOP_TEST_AUTH_STATE_DIR;
    }

    child = spawn(binaryPath, [], {
      cwd: tempDir,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: scenarioEnv,
    });
    activeChildren.add(child);
    // Attach explicit error handler immediately so spawn failures never throw unhandled 'error' events.
    child.on('error', (err) => {
      spawnError = err;
    });
    child.once('exit', (code, signal) => {
      earlyExit = { code, signal };
    });
    child.stderr?.on('data', (d) => stderrChunks.push(d.toString('utf8')));

    let failClosedObservation = null;
    let unauthQuietMs = 0;
    if (mode === 'unauthenticated_zero_traffic') {
      const startedAt = Date.now();
      const quietDeadline = startedAt + FAIL_CLOSED_POST_PROBE_WINDOW_MS;
      while (!spawnError && !earlyExit && Date.now() < quietDeadline) {
        await sleep(Math.min(100, Math.max(1, quietDeadline - Date.now())));
      }
      unauthQuietMs = Math.max(0, Date.now() - startedAt);
    } else if (mode === 'fail_closed_503' || mode === 'fail_closed_malformed_200') {
      failClosedObservation = await observeFailClosedPostProbeWindow({
        getObserved: () => mock.observed,
        isAborted: () => Boolean(spawnError || earlyExit),
        probeTimeoutMs: waitTimeoutMs,
        quietWindowMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
      });
    } else {
      const deadline = Date.now() + waitTimeoutMs;
      while (Date.now() < deadline) {
        if (spawnError || earlyExit) break;
        const progress = evaluateHydrateAllProgress(mock.observed);
        if (progress.allCompleted) {
          // Brief settle window to ensure no delayed rejection or error request arrives.
          await sleep(300);
          break;
        }
        await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
      }
    }

    const stderrText = stderrChunks.join('').trim();

    if (spawnError) {
      return {
        name,
        passed: false,
        diagnosticCode: 'SPAWN_FAILED',
        reason: 'Failed to spawn native Tauri binary',
        port,
        observedCount: mock.observed.length,
        hasStderr: stderrText.length > 0,
        stderrByteLength: Buffer.byteLength(stderrText, 'utf8'),
      };
    }

    if (earlyExit) {
      return {
        name,
        passed: false,
        diagnosticCode: 'EARLY_EXIT',
        reason: `Native Tauri binary exited unexpectedly (code=${earlyExit.code ?? 'null'}, signal=${earlyExit.signal ?? 'none'})`,
        port,
        observedCount: mock.observed.length,
        observedPaths: formatSanitizedObservedPaths(mock.observed),
        hasStderr: stderrText.length > 0,
        stderrByteLength: Buffer.byteLength(stderrText, 'utf8'),
      };
    }

    if (mode === 'unauthenticated_zero_traffic') {
      return evaluateUnauthenticatedZeroTrafficScenario({
        name,
        port,
        observed: mock.observed,
        observedQuietMs: unauthQuietMs,
        quietWindowMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
        abortedDuringObservation: Boolean(spawnError || earlyExit),
        stderrText,
      });
    }

    if (mode === 'fail_closed_503' || mode === 'fail_closed_malformed_200') {
      return evaluateFailClosedScenario({
        name,
        mode,
        port,
        observed: mock.observed,
        observation: failClosedObservation,
        probeTimeoutMs: waitTimeoutMs,
        quietWindowMs: FAIL_CLOSED_POST_PROBE_WINDOW_MS,
        stderrText,
      });
    }

    return evaluateReadyIpcScenario({
      name,
      port,
      observed: mock.observed,
      stderrText,
    });
  } finally {
    await terminateChildCleanly(child);
    await mock.close();
    if (scenarioAuthDir) {
      try {
        fs.rmSync(scenarioAuthDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

async function main() {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'opcorbit-tauri-webview-'),
  );
  let cleaningUp = false;
  const cleanupAllResources = async () => {
    for (const child of [...activeChildren]) {
      await terminateChildCleanly(child);
    }
    for (const srv of [...activeServers]) {
      await closeServerCleanly(srv);
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on teardown
    }
  };
  const onSignal = (signalName) => {
    if (cleaningUp) return;
    cleaningUp = true;
    void cleanupAllResources().finally(() => {
      process.exit(signalName === 'SIGINT' ? 130 : 143);
    });
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));

  try {
    console.log('=== OpcOrbit Native macOS Tauri 2 WebView Verification ===');
    console.log(`Platform: ${process.platform} (${process.arch})`);
    console.log(`Isolated temp dir: ${tempDir}`);

    if (!SKIP_BUILD) {
      runSyncOrThrow('pnpm', ['--dir', DESKTOP_DIR, 'run', 'build']);
    }
    const distSummary = verifyProductionDist();
    console.log('Production dist verified:', JSON.stringify(distSummary));

    runSyncOrThrow('cargo', ['test', '--manifest-path', CARGO_MANIFEST]);

    if (!SKIP_BUILD || !fs.existsSync(RELEASE_BIN)) {
      runSyncOrThrow('cargo', [
        'build',
        '--manifest-path',
        CARGO_MANIFEST,
        '--release',
        '--features',
        'tauri/custom-protocol',
      ]);
    }
    if (!SKIP_BUILD || !fs.existsSync(DEBUG_BIN)) {
      runSyncOrThrow('cargo', [
        'build',
        '--manifest-path',
        CARGO_MANIFEST,
        '--features',
        'tauri/custom-protocol',
      ]);
    }
    if (!fs.existsSync(RELEASE_BIN) || !fs.existsSync(DEBUG_BIN)) {
      throw new Error('Expected Tauri release/debug verification binaries not found');
    }

    if (process.platform !== 'darwin') {
      throw new Error(
        `Native macOS Tauri 2 WebView smoke test requires macOS (darwin), got ${process.platform}`,
      );
    }

    console.log(
      '\n==> Scenario 0: Release Binary Unauthenticated Zero-Traffic Gate (Empty Keychain -> 0 probes, 0 IPC)',
    );
    const scenario0 = await runNativeWebviewScenario({
      name: 'native_webview_unauthenticated_zero_traffic',
      mode: 'unauthenticated_zero_traffic',
      tempDir,
      waitTimeoutMs: 4_000,
      binaryPath: RELEASE_BIN,
      enableDebugTestAuthFixture: false,
    });

    console.log(
      '\n==> Scenario A: Native WKWebView Fail-Closed HTTP 503 Gate (Debug Test Fixture · OS ephemeral port 0)',
    );
    const scenarioA = await runNativeWebviewScenario({
      name: 'native_webview_fail_closed_503',
      mode: 'fail_closed_503',
      tempDir,
      waitTimeoutMs: 12_000,
      binaryPath: DEBUG_BIN,
      enableDebugTestAuthFixture: true,
    });

    console.log(
      '\n==> Scenario B: Native WKWebView Fail-Closed Malformed 200 Payload Gate (Debug Test Fixture · OS ephemeral port 0)',
    );
    const scenarioB = await runNativeWebviewScenario({
      name: 'native_webview_fail_closed_malformed_200',
      mode: 'fail_closed_malformed_200',
      tempDir,
      waitTimeoutMs: 12_000,
      binaryPath: DEBUG_BIN,
      enableDebugTestAuthFixture: true,
    });

    console.log(
      '\n==> Scenario C: Native WKWebView Ready IPC -> Full hydrateAll() Verification (Debug Test Fixture · OS ephemeral port 0)',
    );
    const scenarioC = await runNativeWebviewScenario({
      name: 'native_webview_ready_ipc_hydration',
      mode: 'ready_200',
      tempDir,
      waitTimeoutMs: 15_000,
      binaryPath: DEBUG_BIN,
      enableDebugTestAuthFixture: true,
    });

    const scenarios = [scenario0, scenarioA, scenarioB, scenarioC];
    const summary = {
      ok: scenarios.every((s) => s.passed),
      platform: process.platform,
      arch: process.arch,
      dist: distSummary,
      releaseBinaryPresent: true,
      scenarios,
    };

    console.log('\n=== Native Tauri 2 WebView Verification Report ===');
    console.log(JSON.stringify(summary, null, 2));

    if (!summary.ok) {
      process.exitCode = 1;
    }
  } finally {
    await cleanupAllResources();
  }
}

const IS_MAIN_MODULE =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_MAIN_MODULE) {
  main().catch(() => {
    console.error('Native Tauri 2 WebView verification failed (diagnosticCode=SCRIPT_RUNTIME_ERROR)');
    process.exit(1);
  });
}
