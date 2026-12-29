/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * P0-1 & P1-2 Security Regression Tests for Web `/api/plane1/[...path]` BFF Proxy:
 * - Default opt-out -> 404
 * - Commercial profile (`OPCORBIT_BUILD_PROFILE=commercial`) -> 404 even if opt-in set
 * - DNS rebinding (`Host: evil.example:3000` + matching `Origin`) -> 403 (GET & POST)
 * - LAN IP (`Host: 192.168.1.50:3000`) -> 403 (GET & POST)
 * - Spoofed `x-forwarded-host` -> 403
 * - Write request (`POST`) missing `Origin` -> 403
 * - Write request with mismatched loopback `Origin` -> 403
 * - `GET` with `Sec-Fetch-Site: cross-site` or cross-origin `Origin` -> 403
 * - Valid exact loopback `Host` + matching `Origin` -> proxies cleanly to 127.0.0.1 upstream
 */

import http from 'node:http';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET, POST } from '../../../app/api/plane1/[...path]/route.plane1';

const ORIG_ENV = { ...process.env };
let mockUpstream: http.Server | null = null;
let mockUpstreamUrl = '';
let lastUpstreamSessionHeader: string | null = null;

async function startLoopbackUpstream(): Promise<string> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      lastUpstreamSessionHeader =
        typeof req.headers['x-opcorbit-session-token'] === 'string'
          ? req.headers['x-opcorbit-session-token']
          : null;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          ok: true,
          method: req.method,
          url: req.url,
          authed: Boolean(lastUpstreamSessionHeader),
        }),
      );
    });
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind mock loopback upstream'));
        return;
      }
      mockUpstream = srv;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function makeReq(
  url: string,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body?: string,
): NextRequest {
  return new NextRequest(url, {
    method,
    headers,
    body: method === 'POST' ? (body ?? '{}') : undefined,
  });
}

beforeEach(async () => {
  lastUpstreamSessionHeader = null;
  mockUpstreamUrl = await startLoopbackUpstream();
  process.env.OPCORBIT_BUILD_PROFILE = '';
  process.env.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT = '1';
  process.env.PLANE1_RUNTIME_URL = mockUpstreamUrl;
  process.env.PLANE1_SESSION_TOKEN = 'p1tok_test_loopback_bff_secret_123456';
});

afterEach(async () => {
  process.env = { ...ORIG_ENV };
  if (mockUpstream) {
    await new Promise<void>((resolve) => mockUpstream!.close(() => resolve()));
    mockUpstream = null;
  }
});

describe('P0-1 & P1-2 Web /api/plane1 BFF Proxy Anti-DNS-Rebinding & Commercial 404 Gate', () => {
  it('returns 404 fail-closed when OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT is unset (default off)', async () => {
    delete process.env.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT;
    const req = makeReq('http://127.0.0.1:3000/api/plane1/health', 'GET', {
      host: '127.0.0.1:3000',
    });
    const res = await GET(req, { params: Promise.resolve({ path: ['health'] }) });
    expect(res.status).toBe(404);
    expect(lastUpstreamSessionHeader).toBeNull();
  });

  it('returns 404 fail-closed under OPCORBIT_BUILD_PROFILE=commercial even if opt-in is set', async () => {
    process.env.OPCORBIT_BUILD_PROFILE = 'commercial';
    process.env.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT = '1';
    const req = makeReq('http://127.0.0.1:3000/api/plane1/health', 'GET', {
      host: '127.0.0.1:3000',
    });
    const res = await GET(req, { params: Promise.resolve({ path: ['health'] }) });
    expect(res.status).toBe(404);
    expect(lastUpstreamSessionHeader).toBeNull();
  });

  it('blocks DNS rebinding (Host: evil.example:3000 + Origin: http://evil.example:3000) with 403 on BOTH GET and POST', async () => {
    const getReq = makeReq('http://evil.example:3000/api/plane1/messages', 'GET', {
      host: 'evil.example:3000',
      origin: 'http://evil.example:3000',
    });
    const getRes = await GET(getReq, {
      params: Promise.resolve({ path: ['messages'] }),
    });
    expect(getRes.status).toBe(403);

    const postReq = makeReq('http://evil.example:3000/api/plane1/turns', 'POST', {
      host: 'evil.example:3000',
      origin: 'http://evil.example:3000',
      'content-type': 'application/json',
    });
    const postRes = await POST(postReq, {
      params: Promise.resolve({ path: ['turns'] }),
    });
    expect(postRes.status).toBe(403);
    expect(lastUpstreamSessionHeader).toBeNull();
  });

  it('blocks LAN IP Host (192.168.1.50:3000) and spoofed x-forwarded-host with 403', async () => {
    const lanGet = makeReq('http://192.168.1.50:3000/api/plane1/worktrees', 'GET', {
      host: '192.168.1.50:3000',
    });
    expect(
      (await GET(lanGet, { params: Promise.resolve({ path: ['worktrees'] }) })).status,
    ).toBe(403);

    const lanPost = makeReq('http://192.168.1.50:3000/api/plane1/turns', 'POST', {
      host: '192.168.1.50:3000',
      origin: 'http://192.168.1.50:3000',
    });
    expect(
      (await POST(lanPost, { params: Promise.resolve({ path: ['turns'] }) })).status,
    ).toBe(403);

    const fwdSpoof = makeReq('http://127.0.0.1:3000/api/plane1/health', 'GET', {
      host: '127.0.0.1:3000',
      'x-forwarded-host': 'evil.example:3000',
    });
    expect(
      (await GET(fwdSpoof, { params: Promise.resolve({ path: ['health'] }) })).status,
    ).toBe(403);
    expect(lastUpstreamSessionHeader).toBeNull();
  });

  it('blocks POST without Origin, POST with mismatched loopback port Origin, and cross-site GET with 403', async () => {
    const noOriginPost = makeReq('http://127.0.0.1:3000/api/plane1/turns', 'POST', {
      host: '127.0.0.1:3000',
      'content-type': 'application/json',
    });
    expect(
      (await POST(noOriginPost, { params: Promise.resolve({ path: ['turns'] }) })).status,
    ).toBe(403);

    const mismatchPortPost = makeReq(
      'http://127.0.0.1:3000/api/plane1/turns',
      'POST',
      {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:9999',
        'content-type': 'application/json',
      },
    );
    expect(
      (await POST(mismatchPortPost, { params: Promise.resolve({ path: ['turns'] }) }))
        .status,
    ).toBe(403);

    const crossSiteGet = makeReq(
      'http://127.0.0.1:3000/api/plane1/messages',
      'GET',
      {
        host: '127.0.0.1:3000',
        'sec-fetch-site': 'cross-site',
      },
    );
    expect(
      (await GET(crossSiteGet, { params: Promise.resolve({ path: ['messages'] }) }))
        .status,
    ).toBe(403);

    const crossOriginGet = makeReq(
      'http://127.0.0.1:3000/api/plane1/messages',
      'GET',
      {
        host: '127.0.0.1:3000',
        origin: 'http://evil.example:3000',
      },
    );
    expect(
      (await GET(crossOriginGet, { params: Promise.resolve({ path: ['messages'] }) }))
        .status,
    ).toBe(403);
    expect(lastUpstreamSessionHeader).toBeNull();
  });

  it('allows exact loopback Host + matching Origin on GET and POST and injects session token cleanly', async () => {
    const okGet = makeReq('http://127.0.0.1:3000/api/plane1/health', 'GET', {
      host: '127.0.0.1:3000',
      'sec-fetch-site': 'same-origin',
    });
    const getRes = await GET(okGet, {
      params: Promise.resolve({ path: ['health'] }),
    });
    expect(getRes.status).toBe(200);
    expect(lastUpstreamSessionHeader).toBe(process.env.PLANE1_SESSION_TOKEN);

    const okPost = makeReq('http://localhost:3000/api/plane1/turns', 'POST', {
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
    });
    const postRes = await POST(okPost, {
      params: Promise.resolve({ path: ['turns'] }),
    });
    expect(postRes.status).toBe(200);
    const json = (await postRes.json()) as { ok: boolean; authed: boolean };
    expect(json.ok).toBe(true);
    expect(json.authed).toBe(true);
  });
});
