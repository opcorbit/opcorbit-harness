/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Controlled loopback-only BFF proxy from Web `/api/plane1/*` to local `127.0.0.1`
 * `Plane1RuntimeServer`. Strictly ZERO imports of any `packages/plane1-*` local CLI
 * drivers; fails closed in commercial builds (`OPCORBIT_BUILD_PROFILE=commercial`)
 * and rejects any non-loopback upstream target.
 */

import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DEFAULT_RUNTIME_URL = 'http://127.0.0.1:4310';
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SESSION_TOKEN_HEADER = 'x-opcorbit-session-token';
const HUMAN_CONFIRM_HEADER = 'x-opcorbit-human-confirm-token';

function isPlane1WebProxyEnabled(): { ok: true } | { ok: false; status: number; code: string; message: string } {
  if (process.env.OPCORBIT_BUILD_PROFILE === 'commercial') {
    return {
      ok: false,
      status: 404,
      code: 'PLANE1_DISABLED_IN_COMMERCIAL_BUILD',
      message: 'Plane 1 cockpit proxy is physically disabled in commercial builds.',
    };
  }
  const isDev = process.env.NODE_ENV !== 'production';
  const selfUseEnabled = process.env.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT === '1';
  if (!isDev && !selfUseEnabled) {
    return {
      ok: false,
      status: 403,
      code: 'PLANE1_SELF_USE_MODE_REQUIRED',
      message:
        'Web /api/plane1 proxy is restricted to development or explicit local self-use mode (OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT=1).',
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
      parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (parsed.protocol !== 'http:' || !isLoopback) {
      return {
        ok: false,
        message: `Refused non-loopback PLANE1_RUNTIME_URL "${parsed.origin}" (only http://127.0.0.1 or http://localhost allowed).`,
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

function verifyIncomingSameOriginWrite(req: NextRequest): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }
  const secFetchSite = req.headers.get('sec-fetch-site');
  if (
    secFetchSite &&
    secFetchSite !== 'same-origin' &&
    secFetchSite !== 'none'
  ) {
    return false;
  }
  const origin = req.headers.get('origin');
  if (!origin) return true;
  try {
    const parsedOrigin = new URL(origin);
    const reqHost = req.headers.get('host')?.toLowerCase();
    if (reqHost && parsedOrigin.host.toLowerCase() === reqHost) {
      return true;
    }
    return (
      parsedOrigin.protocol === 'http:' &&
      (parsedOrigin.hostname === '127.0.0.1' ||
        parsedOrigin.hostname === 'localhost')
    );
  } catch {
    return false;
  }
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

  if (!verifyIncomingSameOriginWrite(req)) {
    return NextResponse.json(
      {
        ok: false,
        code: 'ERR_PLANE1_PROXY_CSRF_REJECTED',
        message: 'Cross-site write request rejected by Plane 1 loopback proxy.',
      },
      { status: 403 },
    );
  }

  const upstream = resolveLoopbackUpstreamBase();
  if (!upstream.ok) {
    return NextResponse.json(
      { ok: false, code: 'ERR_PLANE1_UPSTREAM_FORBIDDEN', message: upstream.message },
      { status: 403 },
    );
  }

  const { path: rawSegments } = await context.params;
  if (
    !Array.isArray(rawSegments) ||
    rawSegments.length === 0 ||
    rawSegments.some(
      (seg) =>
        seg === '.' ||
        seg === '..' ||
        !SAFE_SEGMENT_PATTERN.test(seg),
    )
  ) {
    return NextResponse.json(
      { ok: false, code: 'ERR_INVALID_PLANE1_PATH', message: 'Invalid Plane 1 API path.' },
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

  // Inject out-of-band server-side session token if client did not provide one.
  // NEVER auto-inject humanConfirmToken: high-risk human confirmations must come explicitly from operator bridge!
  const clientSessionToken = req.headers.get(SESSION_TOKEN_HEADER)?.trim();
  const envSessionToken = process.env.PLANE1_SESSION_TOKEN?.trim();
  const effectiveSessionToken =
    clientSessionToken && clientSessionToken.length > 0
      ? clientSessionToken
      : envSessionToken;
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
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const bodyBuffer = hasBody ? await req.arrayBuffer() : undefined;

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(targetUrl, {
      method,
      headers: forwardHeaders,
      body: hasBody && bodyBuffer && bodyBuffer.byteLength > 0 ? bodyBuffer : undefined,
      signal: req.signal,
      cache: 'no-store',
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        code: 'PLANE1_RUNTIME_UNREACHABLE',
        message: `无法连接本地 Plane 1 运行时 (${upstream.origin})：${
          err instanceof Error ? err.message : String(err)
        }`,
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
