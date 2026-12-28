import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTROL_REVOKE_PATH,
  ControlRevokeResponseSchema,
} from '@contracts/http-sse';
import {
  createRevocationSplitProxy,
  createSessionEdgeControlAuthenticator,
  INTERNAL_REVOKED_SESSION_HEADER,
} from '@/http/reverse-proxy';
import {
  SESSION_CLAIM_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  signSessionBearerToken,
  signSessionCookieValue,
} from '@/http/auth-context';

function startServer(server: http.Server): Promise<{ port: number }> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ port: addr.port });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe('Role U — Patch-1 Reverse-Proxy Revocation Bypass (/control/v1/* -> control target)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop()!;
      await fn();
    }
  });

  it('routes /control/v1/revoke directly to out-of-loop control target bypassing stalled /api/v1', async () => {
    let controlHits = 0;
    let appHits = 0;

    // Dedicated out-of-loop control-plane target
    const controlServer = http.createServer((req, res) => {
      controlHits += 1;
      const t0 = process.hrtime.bigint();
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const t1 = process.hrtime.bigint();
        const payload = ControlRevokeResponseSchema.parse({
          ok: true,
          endpoint: CONTROL_REVOKE_PATH,
          controlIngressBypassedMainLoop: true,
          partitionKey: 'tenant_synth_001:opp_alpha_001',
          newControlEpoch: 2,
          t0AcceptedAtNs: t0.toString(),
          t1EpochPublishedAtNs: t1.toString(),
          localEffectLatencyMs: Number(t1 - t0) / 1_000_000,
          eventLoopDelayP99Ms: 0.4,
          atomicsPublished: true,
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-saw-bypass-header': String(req.headers['x-opcorbit-control-bypass'] ?? ''),
        });
        res.end(JSON.stringify(payload));
      });
    });

    // Main app server (/api/v1) with simulated slow stall endpoint
    const appServer = http.createServer((req, res) => {
      appHits += 1;
      if (req.url === '/api/v1/stalled') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, stalled: true }));
        }, 300);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, target: 'main-app', path: req.url }));
    });

    const controlAddr = await startServer(controlServer);
    closers.push(() => closeServer(controlServer));
    const appAddr = await startServer(appServer);
    closers.push(() => closeServer(appServer));

    const proxy = createRevocationSplitProxy({
      controlTarget: { host: '127.0.0.1', port: controlAddr.port },
      appTarget: { host: '127.0.0.1', port: appAddr.port },
    });
    const proxyAddr = await proxy.start();
    closers.push(() => proxy.close());

    // Start a stalled main-app /api/v1 request concurrently
    const stalledReq = fetch(`${proxyAddr.baseUrl}/api/v1/stalled`);

    // Fire /control/v1/revoke immediately — must bypass /api/v1 and finish fast
    const startedAt = performance.now();
    const revokeRes = await fetch(`${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        commandId: 'cmd_revoke_001',
        tenantId: 'tenant_synth_001',
        opportunityId: 'opp_alpha_001',
        partitionKey: 'tenant_synth_001:opp_alpha_001',
        actorId: 'approver_a',
        reason: 'user_stop_or_plan_only',
        tightenOnly: true,
        requestedAt: '2026-12-27T12:00:00.000Z',
      }),
    });
    const revokeElapsedMs = performance.now() - startedAt;

    expect(revokeRes.status).toBe(200);
    expect(revokeRes.headers.get('x-opcorbit-routed-to')).toBe('control-plane');
    expect(revokeRes.headers.get('x-saw-bypass-header')).toBe('true');
    expect(revokeElapsedMs).toBeLessThan(200);

    const revokeJson = ControlRevokeResponseSchema.parse(await revokeRes.json());
    expect(revokeJson.controlIngressBypassedMainLoop).toBe(true);
    expect(controlHits).toBe(1);

    // Wait for stalled /api/v1 request and also verify normal /api/v1 routing
    const stalledRes = await stalledReq;
    expect(stalledRes.status).toBe(200);
    expect(stalledRes.headers.get('x-opcorbit-routed-to')).toBe('main-app');

    const healthRes = await fetch(`${proxyAddr.baseUrl}/api/v1/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('x-opcorbit-routed-to')).toBe('main-app');
    expect(appHits).toBe(2);

    const stats = proxy.getStats();
    expect(stats.controlRequestsRouted).toBe(1);
    expect(stats.appRequestsRouted).toBe(2);
    expect(proxy.isControlPath('/control/v1/revoke')).toBe(true);
    expect(proxy.isControlPath('/api/v1/health')).toBe(false);
  });

  it('supports Unix domain socket target for /control/v1/revoke without touching appTarget', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const socketPath = path.join(
      os.tmpdir(),
      `opcorbit-ctrl-${process.pid}-${Date.now()}.sock`,
    );

    let unixControlHits = 0;
    let appHits = 0;

    const controlUnixServer = http.createServer((req, res) => {
      unixControlHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          endpoint: req.url,
          transport: 'unix_socket',
          controlIngressBypassedMainLoop: true,
        }),
      );
    });

    await new Promise<void>((resolve, reject) => {
      controlUnixServer.once('error', reject);
      controlUnixServer.listen(socketPath, () => resolve());
    });
    closers.push(async () => {
      await closeServer(controlUnixServer);
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // already removed
      }
    });

    const appServer = http.createServer((_req, res) => {
      appHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const appAddr = await startServer(appServer);
    closers.push(() => closeServer(appServer));

    const proxy = createRevocationSplitProxy({
      controlTarget: { socketPath },
      appTarget: { host: '127.0.0.1', port: appAddr.port },
    });
    const proxyAddr = await proxy.start();
    closers.push(() => proxy.close());

    const res = await fetch(`${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tightenOnly: true }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-opcorbit-routed-to')).toBe('control-plane');
    const json = (await res.json()) as {
      transport: string;
      controlIngressBypassedMainLoop: boolean;
    };
    expect(json.transport).toBe('unix_socket');
    expect(json.controlIngressBypassedMainLoop).toBe(true);
    expect(unixControlHits).toBe(1);
    expect(appHits).toBe(0);
  });

  it('serves strict allowlisted CORS preflight and response headers only for trusted Tauri native origins', async () => {
    const controlServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const controlAddr = await startServer(controlServer);
    closers.push(() => closeServer(controlServer));

    const appServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const appAddr = await startServer(appServer);
    closers.push(() => closeServer(appServer));

    const proxy = createRevocationSplitProxy({
      controlTarget: { host: '127.0.0.1', port: controlAddr.port },
      appTarget: { host: '127.0.0.1', port: appAddr.port },
      authorizeControlRequest: () => ({
        authorized: false,
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: 'Auth required',
      }),
    });
    const proxyAddr = await proxy.start();
    closers.push(() => proxy.close());

    // Trusted Tauri origin preflight on /control/v1/revoke succeeds (204) without weakening POST auth
    const trustedPreflight = await fetch(`${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'tauri://localhost',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key,if-match',
      },
    });
    expect(trustedPreflight.status).toBe(204);
    expect(trustedPreflight.headers.get('access-control-allow-origin')).toBe('tauri://localhost');

    // Trusted origin actual GET /api/v1/health carries exact ACAO
    const trustedGet = await fetch(`${proxyAddr.baseUrl}/api/v1/health`, {
      headers: { Origin: 'tauri://localhost' },
    });
    expect(trustedGet.status).toBe(200);
    expect(trustedGet.headers.get('access-control-allow-origin')).toBe('tauri://localhost');

    // Untrusted external origin MUST NOT get ACAO and MUST be blocked on /control/v1/revoke
    const untrustedPreflight = await fetch(`${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(untrustedPreflight.status).toBe(401);
    expect(untrustedPreflight.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('P0-2: immediately blocks logged-out cookie & Bearer on /control/v1/revoke out-of-loop after DELETE /api/v1/session', async () => {
    const authSecret = 'test-edge-secret-32bytes-minimum-len';
    const controlAuthToken = 'test-ctrl-token-32bytes-minimum-len';
    const sessionId = 'sess_logout_edge_01';
    const bearer = signSessionBearerToken(
      {
        sessionId,
        actorId: 'approver_a',
        tenantId: 'tenant_synth_001',
        role: 'opportunity_approver',
        expiresAtMs: Date.now() + 60_000,
      },
      authSecret,
    );
    const cookieHeader = `${SESSION_COOKIE_NAME}=${signSessionCookieValue(sessionId, authSecret)}; ${SESSION_CLAIM_COOKIE_NAME}=${bearer}`;

    let controlRevokeHits = 0;
    const controlServer = http.createServer((req, res) => {
      if (req.url === CONTROL_REVOKE_PATH) {
        controlRevokeHits += 1;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const controlAddr = await startServer(controlServer);
    closers.push(() => closeServer(controlServer));

    const appServer = http.createServer((req, res) => {
      if (req.method === 'DELETE' && req.url === '/api/v1/session') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          [INTERNAL_REVOKED_SESSION_HEADER]: sessionId,
        });
        res.end(JSON.stringify({ ok: true, loggedOut: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const appAddr = await startServer(appServer);
    closers.push(() => closeServer(appServer));

    const revokedSessionIds = new Set<string>();
    const proxy = createRevocationSplitProxy({
      controlTarget: { host: '127.0.0.1', port: controlAddr.port },
      appTarget: { host: '127.0.0.1', port: appAddr.port },
      revokedSessionIds,
      sessionAuthSecret: authSecret,
      controlAuthToken,
      authorizeControlRequest: createSessionEdgeControlAuthenticator({
        controlAuthToken,
        authSecret,
        revokedSessionIds,
      }),
    });
    const proxyAddr = await proxy.start();
    closers.push(() => proxy.close());

    // 1. Before logout: Bearer revoke succeeds (200)
    const beforeRes = await fetch(`${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(beforeRes.status).toBe(200);
    expect(controlRevokeHits).toBe(1);

    // 2. DELETE /api/v1/session logs out and strips internal header
    const logoutRes = await fetch(`${proxyAddr.baseUrl}/api/v1/session`, {
      method: 'DELETE',
      headers: { Cookie: cookieHeader, 'Idempotency-Key': 'idem_logout_test_1' },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get(INTERNAL_REVOKED_SESSION_HEADER)).toBeNull();
    expect(proxy.isSessionRevoked(sessionId)).toBe(true);

    // 3. After logout: old cookie AND old Bearer are rejected (401 SESSION_REVOKED) out-of-loop
    const afterCookie = await fetch(`${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(afterCookie.status).toBe(401);
    const afterCookieJson = (await afterCookie.json()) as { code: string };
    expect(afterCookieJson.code).toBe('SESSION_REVOKED');

    const afterBearer = await fetch(`${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(afterBearer.status).toBe(401);
    expect(controlRevokeHits).toBe(1);
  });

  it('W5-DUAL-FINAL-6: blocks public /control/v1/sessions/* (404), binds verified tenant/actor headers, and syncs device-unbind INTERNAL_REVOKED_SESSION_HEADER', async () => {
    const authSecret = 'test-edge-secret-32bytes-minimum-len';
    const controlAuthToken = 'test-ctrl-token-32bytes-minimum-len';
    const sessionId = 'sess_device_unbind_01';
    const bearer = signSessionBearerToken(
      {
        sessionId,
        actorId: 'approver_a',
        tenantId: 'tenant_synth_001',
        role: 'opportunity_approver',
        expiresAtMs: Date.now() + 60_000,
      },
      authSecret,
    );

    let capturedVerifiedTenant: string | undefined;
    let capturedVerifiedActor: string | undefined;
    let internalLogoutHits = 0;

    const controlServer = http.createServer((req, res) => {
      if (req.url === '/control/v1/sessions/logout') {
        internalLogoutHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      capturedVerifiedTenant = req.headers['x-opcorbit-verified-tenant-id'] as string | undefined;
      capturedVerifiedActor = req.headers['x-opcorbit-verified-actor-id'] as string | undefined;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const controlAddr = await startServer(controlServer);
    closers.push(() => closeServer(controlServer));

    const appServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/v1/devices/dev_trust_01/unbind') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          [INTERNAL_REVOKED_SESSION_HEADER]: sessionId,
        });
        res.end(JSON.stringify({ ok: true, unbound: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const appAddr = await startServer(appServer);
    closers.push(() => closeServer(appServer));

    const revokedSessionIds = new Set<string>();
    const proxy = createRevocationSplitProxy({
      controlTarget: { host: '127.0.0.1', port: controlAddr.port },
      appTarget: { host: '127.0.0.1', port: appAddr.port },
      revokedSessionIds,
      sessionAuthSecret: authSecret,
      controlAuthToken,
      authorizeControlRequest: createSessionEdgeControlAuthenticator({
        controlAuthToken,
        authSecret,
        revokedSessionIds,
      }),
    });
    const proxyAddr = await proxy.start();
    closers.push(() => proxy.close());

    // Fix 1: Public /control/v1/sessions/logout MUST be rejected (404) even with valid Bearer!
    const publicLogoutAttempt = await fetch(`${proxyAddr.baseUrl}/control/v1/sessions/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'victim_session' }),
    });
    expect(publicLogoutAttempt.status).toBe(404);
    expect(internalLogoutHits).toBe(0);

    // Fix 2: Client-spoofed verified headers are stripped; edge injects authoritative tenantId & actorId
    const revokeRes = await fetch(`${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
        'x-opcorbit-verified-tenant-id': 'spoofed_tenant',
        'x-opcorbit-verified-actor-id': 'spoofed_actor',
      },
      body: JSON.stringify({}),
    });
    expect(revokeRes.status).toBe(200);
    expect(capturedVerifiedTenant).toBe('tenant_synth_001');
    expect(capturedVerifiedActor).toBe('approver_a');

    // Fix 3: Device unbind response carrying INTERNAL_REVOKED_SESSION_HEADER syncs revokedSessionIds & strips header
    const unbindRes = await fetch(`${proxyAddr.baseUrl}/api/v1/devices/dev_trust_01/unbind`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'lost_device' }),
    });
    expect(unbindRes.status).toBe(200);
    expect(unbindRes.headers.get(INTERNAL_REVOKED_SESSION_HEADER)).toBeNull();
    expect(proxy.isSessionRevoked(sessionId)).toBe(true);

    const postUnbindRevoke = await fetch(`${proxyAddr.baseUrl}${CONTROL_REVOKE_PATH}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(postUnbindRevoke.status).toBe(401);
  });
});
