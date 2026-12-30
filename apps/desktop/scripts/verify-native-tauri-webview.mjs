#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Reproducible Native macOS Tauri 2 WebView End-to-End Verification Script (Ref #10 Part 2).
 *
 * Validates:
 *   1. Desktop production dist (`apps/desktop/dist`) build & zero-secret/CSP hygiene
 *   2. Rust host (`apps/desktop/src-tauri`) `cargo test` + release binary build
 *   3. Native macOS Tauri 2 WKWebView smoke checks against isolated loopback mock servers
 *      strictly on ports 19630-19639 inside an isolated `mktemp` temp directory:
 *      - Scenario A (Fail-Closed): HTTP 503 on `/api/plane1/health` -> Rust host rejects
 *        bootstrap and native WKWebView makes 0 cockpit hydration requests.
 *      - Scenario B (Ready): HTTP 200 valid health -> Rust host returns out-of-band
 *        `Plane1BootstrapPayload` (without HMAC secret) over native IPC and native macOS
 *        WKWebView hydrates `/api/plane1/bots` & `/api/plane1/quota` with `Origin: tauri://localhost`
 *        and exact `x-opcorbit-session-token`.
 *
 * Usage:
 *   node apps/desktop/scripts/verify-native-tauri-webview.mjs [--skip-build]
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, '..');
const TAURI_DIR = path.join(DESKTOP_DIR, 'src-tauri');
const DIST_DIR = path.join(DESKTOP_DIR, 'dist');
const CARGO_MANIFEST = path.join(TAURI_DIR, 'Cargo.toml');
const RELEASE_BIN = path.join(TAURI_DIR, 'target', 'release', 'opcorbit-desktop');

const LOOPBACK_HOST = '127.0.0.1';
const PORT_MIN = 19630;
const PORT_MAX = 19639;
const TRUSTED_TAURI_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

const SKIP_BUILD = process.argv.includes('--skip-build');
const activeChildren = new Set();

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

function allocateLoopbackPortInRange(excludePorts = new Set()) {
  return new Promise((resolve, reject) => {
    const candidates = [];
    for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
      if (!excludePorts.has(p)) candidates.push(p);
    }
    const tryNext = (idx) => {
      if (idx >= candidates.length) {
        reject(
          new Error(
            `No free loopback port available in isolated range ${PORT_MIN}-${PORT_MAX}`,
          ),
        );
        return;
      }
      const port = candidates[idx];
      const probe = net.createServer();
      probe.unref();
      probe.once('error', () => tryNext(idx + 1));
      probe.listen(port, LOOPBACK_HOST, () => {
        probe.close(() => resolve(port));
      });
    };
    tryNext(0);
  });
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createIsolatedMockRuntime({
  port,
  mode,
  expectedToken,
  forbiddenHmacSecret,
}) {
  const observed = [];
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

      observed.push({
        timestamp: new Date().toISOString(),
        method,
        url,
        origin,
        userAgent,
        tokenMatched: tokenHeader === expectedToken,
        leakedSecret,
      });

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
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      const sendJson = (status, payload) => {
        const body = JSON.stringify(payload);
        res.writeHead(status, {
          ...corsHeaders,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
      };

      const pathname = new URL(url, `http://${LOOPBACK_HOST}:${port}`).pathname;

      if (pathname === '/api/plane1/health') {
        if (mode === 'fail_closed_503') {
          sendJson(503, {
            ok: false,
            code: 'RUNTIME_DEGRADED_503',
            message: 'Simulated 503 for native Tauri WebView fail-closed gate verification',
          });
          return;
        }
        if (mode === 'fail_closed_malformed_200') {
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
          port,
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

      if (pathname.includes('/browser-ops/')) {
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

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, LOOPBACK_HOST, () => {
      resolve({
        server,
        observed,
        close: () =>
          new Promise((resClose) => {
            server.close(() => resClose());
          }),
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

async function runNativeWebviewScenario({
  name,
  port,
  mode,
  tempDir,
  waitTimeoutMs,
}) {
  const sessionToken = `p1tok_test_${port}_aaaaaaaaaaaaaaaaaaaa`;
  const hmacSecret = `p1hcsec_test_${port}_1111111111111111111111111111`;
  const mock = await createIsolatedMockRuntime({
    port,
    mode,
    expectedToken: sessionToken,
    forbiddenHmacSecret: hmacSecret,
  });

  const stderrChunks = [];
  const stdoutChunks = [];
  const child = spawn(RELEASE_BIN, [], {
    cwd: tempDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      OPCORBIT_PLANE1_EXTERNAL_URL: `http://${LOOPBACK_HOST}:${port}`,
      OPCORBIT_PLANE1_EXTERNAL_SESSION_TOKEN: sessionToken,
      OPCORBIT_PLANE1_EXTERNAL_HUMAN_CONFIRM_HMAC_SECRET: hmacSecret,
      OPCORBIT_START_VIEW: 'cockpit',
    },
  });
  activeChildren.add(child);
  child.stdout?.on('data', (d) => stdoutChunks.push(d.toString('utf8')));
  child.stderr?.on('data', (d) => stderrChunks.push(d.toString('utf8')));

  let earlyExit = null;
  child.once('exit', (code, signal) => {
    earlyExit = { code, signal };
  });

  try {
    const deadline = Date.now() + waitTimeoutMs;
    if (mode === 'fail_closed_503' || mode === 'fail_closed_malformed_200') {
      while (Date.now() < deadline) {
        if (earlyExit) break;
        const sawHealthProbe = mock.observed.some(
          (r) => r.method === 'GET' && r.url === '/api/plane1/health' && r.tokenMatched,
        );
        if (sawHealthProbe) {
          // Hold 1.5s after fail-closed health rejection to verify WKWebView issues 0 hydration requests.
          await sleep(1500);
          break;
        }
        await sleep(100);
      }
    } else {
      while (Date.now() < deadline) {
        if (earlyExit) break;
        const sawRustHealth = mock.observed.some(
          (r) => r.method === 'GET' && r.url === '/api/plane1/health' && r.tokenMatched,
        );
        const sawWebviewHydration = mock.observed.some(
          (r) =>
            r.method === 'GET' &&
            (r.url.startsWith('/api/plane1/bots') ||
              r.url.startsWith('/api/plane1/quota') ||
              r.url.startsWith('/api/plane1/worktrees') ||
              r.url.startsWith('/api/plane1/messages')) &&
            r.tokenMatched,
        );
        if (sawRustHealth && sawWebviewHydration) {
          await sleep(300);
          break;
        }
        await sleep(100);
      }
    }

    const stderrText = stderrChunks.join('').trim();
    const stdoutText = stdoutChunks.join('').trim();

    if (earlyExit) {
      return {
        name,
        passed: false,
        reason: `Native Tauri binary exited unexpectedly (code=${earlyExit.code}, signal=${earlyExit.signal})`,
        port,
        observedCount: mock.observed.length,
        observed: mock.observed,
        stdout: stdoutText,
        stderr: stderrText,
      };
    }

    const leakedCount = mock.observed.filter((r) => r.leakedSecret).length;
    const healthProbes = mock.observed.filter(
      (r) => r.method === 'GET' && r.url === '/api/plane1/health' && r.tokenMatched,
    );
    const hydrationRequests = mock.observed.filter(
      (r) =>
        r.method === 'GET' &&
        (r.url.startsWith('/api/plane1/bots') ||
          r.url.startsWith('/api/plane1/quota') ||
          r.url.startsWith('/api/plane1/worktrees') ||
          r.url.startsWith('/api/plane1/decisions') ||
          r.url.startsWith('/api/plane1/messages')),
    );

    if (mode === 'fail_closed_503' || mode === 'fail_closed_malformed_200') {
      const passed =
        healthProbes.length >= 1 &&
        hydrationRequests.length === 0 &&
        leakedCount === 0;
      const failKind =
        mode === 'fail_closed_503' ? 'HTTP 503' : 'malformed HTTP 200 payload';
      return {
        name,
        passed,
        reason: passed
          ? `Native macOS Tauri 2 WebView invoked get_plane1_bootstrap, Rust health gate rejected ${failKind} fail-closed, and WKWebView issued 0 cockpit hydration requests with 0 secret leaks`
          : `Fail-closed check (${failKind}) failed: healthProbes=${healthProbes.length}, hydrationRequests=${hydrationRequests.length}, leakedCount=${leakedCount}`,
        port,
        healthProbeCount: healthProbes.length,
        hydrationRequestCount: hydrationRequests.length,
        leakedSecretCount: leakedCount,
        observedPaths: mock.observed.map((r) => `${r.method} ${r.url} (origin=${r.origin ?? 'none'})`),
        stderr: stderrText,
      };
    }

    const webviewTrustedOrigins = hydrationRequests
      .map((r) => r.origin)
      .filter((o) => o !== null);
    const allTokensMatched = hydrationRequests.every((r) => r.tokenMatched);
    const allOriginsTrusted =
      webviewTrustedOrigins.length > 0 &&
      webviewTrustedOrigins.every((o) => TRUSTED_TAURI_ORIGINS.has(o));

    const passed =
      healthProbes.length >= 1 &&
      hydrationRequests.length >= 1 &&
      allTokensMatched &&
      allOriginsTrusted &&
      leakedCount === 0;

    return {
      name,
      passed,
      reason: passed
        ? 'Native macOS Tauri 2 WKWebView completed end-to-end IPC bootstrap and hydrated Cockpit endpoints with trusted tauri://localhost origin, valid session token, and 0 HMAC secret leaks'
        : `Ready check failed: healthProbes=${healthProbes.length}, hydrationRequests=${hydrationRequests.length}, allTokensMatched=${allTokensMatched}, allOriginsTrusted=${allOriginsTrusted}, origins=${JSON.stringify(webviewTrustedOrigins)}, leakedCount=${leakedCount}`,
      port,
      healthProbeCount: healthProbes.length,
      hydrationRequestCount: hydrationRequests.length,
      webviewOrigins: [...new Set(webviewTrustedOrigins)],
      webviewUserAgents: [
        ...new Set(hydrationRequests.map((r) => r.userAgent).filter(Boolean)),
      ],
      leakedSecretCount: leakedCount,
      observedPaths: mock.observed.map((r) => `${r.method} ${r.url} (origin=${r.origin ?? 'none'})`),
      stderr: stderrText,
    };
  } finally {
    await terminateChildCleanly(child);
    await mock.close();
  }
}

async function main() {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'opcorbit-tauri-webview-'),
  );
  const cleanupSignals = async () => {
    for (const child of [...activeChildren]) {
      await terminateChildCleanly(child);
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
    process.exit(130);
  };
  process.once('SIGINT', () => void cleanupSignals());
  process.once('SIGTERM', () => void cleanupSignals());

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
    if (!fs.existsSync(RELEASE_BIN)) {
      throw new Error(`Expected Tauri release binary not found at ${RELEASE_BIN}`);
    }

    if (process.platform !== 'darwin') {
      throw new Error(
        `Native macOS Tauri 2 WebView smoke test requires macOS (darwin), got ${process.platform}`,
      );
    }

    const usedPorts = new Set();
    const failClosed503Port = await allocateLoopbackPortInRange(usedPorts);
    usedPorts.add(failClosed503Port);
    const failClosedMalformedPort = await allocateLoopbackPortInRange(usedPorts);
    usedPorts.add(failClosedMalformedPort);
    const readyPort = await allocateLoopbackPortInRange(usedPorts);
    usedPorts.add(readyPort);

    console.log(
      `\n==> Scenario A: Native WKWebView Fail-Closed HTTP 503 Gate (127.0.0.1:${failClosed503Port})`,
    );
    const scenarioA = await runNativeWebviewScenario({
      name: 'native_webview_fail_closed_503',
      port: failClosed503Port,
      mode: 'fail_closed_503',
      tempDir,
      waitTimeoutMs: 12_000,
    });

    console.log(
      `\n==> Scenario B: Native WKWebView Fail-Closed Malformed 200 Payload Gate (127.0.0.1:${failClosedMalformedPort})`,
    );
    const scenarioB = await runNativeWebviewScenario({
      name: 'native_webview_fail_closed_malformed_200',
      port: failClosedMalformedPort,
      mode: 'fail_closed_malformed_200',
      tempDir,
      waitTimeoutMs: 12_000,
    });

    console.log(
      `\n==> Scenario C: Native WKWebView Ready IPC -> Hydration (127.0.0.1:${readyPort})`,
    );
    const scenarioC = await runNativeWebviewScenario({
      name: 'native_webview_ready_ipc_hydration',
      port: readyPort,
      mode: 'ready_200',
      tempDir,
      waitTimeoutMs: 12_000,
    });

    const scenarios = [scenarioA, scenarioB, scenarioC];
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
    for (const child of [...activeChildren]) {
      await terminateChildCleanly(child);
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(
    'Native Tauri 2 WebView verification failed:',
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
});
