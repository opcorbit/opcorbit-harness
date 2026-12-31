/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Hardened loopback-only BFF proxy from Web `/api/plane1/*` to local `127.0.0.1`
 * `Plane1RuntimeServer`.
 *
 * Security Invariants (P0-1 + P1-2):
 * 1. Explicit hard opt-in: requires BOTH `OPCORBIT_BUILD_PROFILE !== 'commercial'`
 *    AND `OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT === '1'`; fails closed with HTTP 404 otherwise.
 * 2. Anti-DNS-rebinding & anti-LAN abuse across ALL methods (GET/HEAD/OPTIONS/POST/PUT/PATCH/DELETE):
 *    `Host` (and `x-forwarded-host` if present) MUST match exact loopback `127.0.0.1[:port]`,
 *    `localhost[:port]`, or `[::1][:port]`. Any domain or LAN IP is rejected with HTTP 403.
 * 3. Strict CSRF & Origin lock:
 *    - ALL write methods require a non-empty `Origin` header whose `http:` host EXACTLY
 *      equals the validated loopback `Host`, and `Sec-Fetch-Site` (if present) must be
 *      `same-origin` or `none`.
 *    - ALL read methods reject `Sec-Fetch-Site` outside `same-origin`/`none`, and if
 *      `Origin` is present it must match the exact validated loopback `Host`.
 * 4. Zero imports of any `packages/plane1-*` local CLI/server drivers (`R4-01` pure).
 */

import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DEFAULT_RUNTIME_URL = 'http://127.0.0.1:4310';
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SESSION_TOKEN_HEADER = 'x-opcorbit-session-token';
const DISABLE_DEFAULT_SESSION_HEADER = 'x-opcorbit-disable-default-session';
const HUMAN_CONFIRM_HEADER = 'x-opcorbit-human-confirm-token';

const LOOPBACK_HOST_PATTERNS: readonly RegExp[] = [
  /^127\.0\.0\.1(?::(\d{1,5}))?$/,
  /^localhost(?::(\d{1,5}))?$/i,
  /^\[::1\](?::(\d{1,5}))?$/,
];

function isValidPort(rawPort: string | undefined): boolean {
  if (rawPort === undefined) return true;
  if (!/^\d{1,5}$/.test(rawPort)) return false;
  const n = Number(rawPort);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

export function parseExactLoopbackHost(rawHost: string | null): string | null {
  if (!rawHost) return null;
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.length === 0 || /\s|,/.test(trimmed)) return null;
  for (const pattern of LOOPBACK_HOST_PATTERNS) {
    const m = pattern.exec(trimmed);
    if (m && isValidPort(m[1])) {
      return trimmed;
    }
  }
  return null;
}

export function isPlane1WebProxyEnabled():
  | { ok: true }
  | { ok: false; status: 404; code: string; message: string } {
  if (process.env.OPCORBIT_BUILD_PROFILE === 'commercial') {
    return {
      ok: false,
      status: 404,
      code: 'PLANE1_DISABLED_IN_COMMERCIAL_BUILD',
      message: 'Plane 1 cockpit proxy is physically disabled in commercial builds.',
    };
  }
  if (process.env.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT !== '1') {
    return {
      ok: false,
      status: 404,
      code: 'PLANE1_WEB_COCKPIT_NOT_ENABLED',
      message:
        'Plane 1 web cockpit proxy requires explicit local self-use opt-in (OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT=1).',
    };
  }
  return { ok: true };
}

function resolveLoopbackUpstreamBase():
  | { ok: true; origin: string }
  | { ok: false; message: string } {
  const raw = (process.env.PLANE1_RUNTIME_URL ?? DEFAULT_RUNTIME_URL).trim();
  try {
    const parsed = new URL(raw);
    const isLoopback =
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]';
    if (parsed.protocol !== 'http:' || !isLoopback) {
      return {
        ok: false,
        message: `Refused non-loopback PLANE1_RUNTIME_URL "${parsed.origin}" (only http://127.0.0.1, http://localhost, or http://[::1] allowed).`,
      };
    }
    return { ok: true, origin: parsed.origin };
  } catch {
    return {
      ok: false,
      message: 'Invalid PLANE1_RUNTIME_URL format.',
    };
  }
}

export function verifyIncomingLoopbackHostAndOrigin(
  req: NextRequest,
):
  | { ok: true; validatedHost: string }
  | { ok: false; status: 403; code: string; message: string } {
  // 1. Strict exact loopback Host allowlist on EVERY method (anti-DNS-rebinding & anti-LAN)
  const rawHost = req.headers.get('host');
  const validatedHost = parseExactLoopbackHost(rawHost);
  if (!validatedHost) {
    return {
      ok: false,
      status: 403,
      code: 'ERR_PLANE1_PROXY_HOST_FORBIDDEN',
      message: `Rejected non-loopback or missing Host header "${rawHost ?? ''}".`,
    };
  }

  // Also reject spoofed or non-loopback x-forwarded-host headers
  const rawForwardedHost = req.headers.get('x-forwarded-host');
  if (rawForwardedHost !== null && rawForwardedHost.trim().length > 0) {
    const segments = rawForwardedHost.split(',').map((s) => s.trim());
    for (const seg of segments) {
      const parsedFwd = parseExactLoopbackHost(seg);
      if (!parsedFwd || parsedFwd !== validatedHost) {
        return {
          ok: false,
          status: 403,
          code: 'ERR_PLANE1_PROXY_FORWARDED_HOST_FORBIDDEN',
          message: `Rejected untrusted or mismatched x-forwarded-host "${rawForwardedHost}".`,
        };
      }
    }
  }

  // 2. Strict Sec-Fetch-Site check on ALL methods (GET + writes)
  const rawSecFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (
    rawSecFetchSite &&
    rawSecFetchSite !== 'same-origin' &&
    rawSecFetchSite !== 'none'
  ) {
    return {
      ok: false,
      status: 403,
      code: 'ERR_PLANE1_PROXY_CROSS_SITE_FORBIDDEN',
      message: `Rejected cross-site request (Sec-Fetch-Site=${rawSecFetchSite}).`,
    };
  }

  const method = req.method.toUpperCase();
  const isWrite =
    method === 'POST' ||
    method === 'PUT' ||
    method === 'PATCH' ||
    method === 'DELETE';

  const rawOrigin = req.headers.get('origin')?.trim() ?? '';

  // 3. ALL write methods strictly require an explicit Origin matching exact loopback Host
  if (isWrite && rawOrigin.length === 0) {
    return {
      ok: false,
      status: 403,
      code: 'ERR_PLANE1_PROXY_ORIGIN_REQUIRED',
      message:
        'Write requests to /api/plane1/* require an explicit loopback Origin header matching Host.',
    };
  }

  // 4. Whenever Origin is present (required on writes, validated if present on GET/HEAD/OPTIONS),
  // it MUST be loopback http: and match the exact validatedHost!
  if (rawOrigin.length > 0) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(rawOrigin);
    } catch {
      return {
        ok: false,
        status: 403,
        code: 'ERR_PLANE1_PROXY_ORIGIN_INVALID',
        message: `Rejected malformed Origin header "${rawOrigin}".`,
      };
    }
    const normalizedOriginHost = parseExactLoopbackHost(parsedOrigin.host);
    if (
      parsedOrigin.protocol !== 'http:' ||
      !normalizedOriginHost ||
      normalizedOriginHost !== validatedHost
    ) {
      return {
        ok: false,
        status: 403,
        code: 'ERR_PLANE1_PROXY_ORIGIN_MISMATCH',
        message: `Rejected Origin "${rawOrigin}" (must match exact loopback Host "${validatedHost}").`,
      };
    }
  }

  return { ok: true, validatedHost };
}

async function proxyPlane1Request(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const gate = isPlane1WebProxyEnabled();
  if (!gate.ok) {
    return NextResponse.json(
      { ok: false, code: gate.code, message: gate.message },
      { status: gate.status },
    );
  }

  const hostAndOrigin = verifyIncomingLoopbackHostAndOrigin(req);
  if (!hostAndOrigin.ok) {
    return NextResponse.json(
      { ok: false, code: hostAndOrigin.code, message: hostAndOrigin.message },
      { status: hostAndOrigin.status },
    );
  }

  const upstream = resolveLoopbackUpstreamBase();
  if (!upstream.ok) {
    return NextResponse.json(
      {
        ok: false,
        code: 'ERR_PLANE1_UPSTREAM_FORBIDDEN',
        message: upstream.message,
      },
      { status: 403 },
    );
  }

  const { path: rawSegments } = await context.params;
  if (
    !Array.isArray(rawSegments) ||
    rawSegments.length === 0 ||
    rawSegments.some(
      (seg) => seg === '.' || seg === '..' || !SAFE_SEGMENT_PATTERN.test(seg),
    )
  ) {
    return NextResponse.json(
      {
        ok: false,
        code: 'ERR_INVALID_PLANE1_PATH',
        message: 'Invalid Plane 1 API path.',
      },
      { status: 400 },
    );
  }

  const targetUrl = new URL(
    `/api/plane1/${rawSegments.map(encodeURIComponent).join('/')}`,
    upstream.origin,
  );
  targetUrl.search = req.nextUrl.search;

  const forwardHeaders = new Headers();
  const accept = req.headers.get('accept');
  if (accept) forwardHeaders.set('accept', accept);
  const contentType = req.headers.get('content-type');
  if (contentType) forwardHeaders.set('content-type', contentType);

  // Inject out-of-band server-side session token ONLY after Host + Origin + opt-in checks passed.
  // NEVER auto-inject humanConfirmToken: high-risk human confirmations must come explicitly from operator bridge!
  const clientSessionToken = req.headers.get(SESSION_TOKEN_HEADER);
  const defaultAllowed = clientSessionToken === null && !req.headers.has(DISABLE_DEFAULT_SESSION_HEADER);
  const effectiveSessionToken = defaultAllowed
    ? process.env.PLANE1_SESSION_TOKEN?.trim()
    : clientSessionToken?.trim();
  if (effectiveSessionToken) {
    forwardHeaders.set(SESSION_TOKEN_HEADER, effectiveSessionToken);
  }

  const humanConfirmToken = req.headers.get(HUMAN_CONFIRM_HEADER)?.trim();
  if (humanConfirmToken) {
    forwardHeaders.set(HUMAN_CONFIRM_HEADER, humanConfirmToken);
  }

  // Server-to-server loopback call uses exact upstream loopback origin
  forwardHeaders.set('origin', upstream.origin);

  const method = req.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  const bodyBuffer = hasBody ? await req.arrayBuffer() : undefined;

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(targetUrl, {
      method,
      headers: forwardHeaders,
      body:
        hasBody && bodyBuffer && bodyBuffer.byteLength > 0
          ? bodyBuffer
          : undefined,
      signal: req.signal,
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        code: 'PLANE1_RUNTIME_UNREACHABLE',
        message: '无法连接本地 Plane 1 运行时。',
      },
      { status: 503 },
    );
  }

  const responseHeaders = new Headers();
  const upstreamContentType = upstreamRes.headers.get('content-type');
  if (upstreamContentType) {
    responseHeaders.set('content-type', upstreamContentType);
  }
  const screenshotSha = upstreamRes.headers.get('x-opcorbit-screenshot-sha256');
  if (screenshotSha) {
    responseHeaders.set('x-opcorbit-screenshot-sha256', screenshotSha);
  }
  responseHeaders.set('cache-control', 'no-store, no-transform');
  if (upstreamContentType?.includes('text/event-stream')) {
    responseHeaders.set('x-accel-buffering', 'no');
  }

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    headers: responseHeaders,
  });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyPlane1Request(req, context);
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyPlane1Request(req, context);
}

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyPlane1Request(req, context);
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyPlane1Request(req, context);
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyPlane1Request(req, context);
}

export async function OPTIONS(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return proxyPlane1Request(req, context);
}
