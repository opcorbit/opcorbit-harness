/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import type { NextRequest } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DEFAULT_UPSTREAM = 'http://127.0.0.1:4312';
const MAX_BODY_BYTES = 1024 * 1024;
const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/;
const SAFE_SEGMENT = /^[A-Za-z0-9._:-]{1,128}$/;

type RouteContext = { params: Promise<{ path: string[] }> };

function failure(status: number, code: string): Response {
  return Response.json({ ok: false, code }, { status, headers: { 'cache-control': 'no-store' } });
}

function validSessionToken(value: string | undefined): value is string {
  return value !== undefined && value.length >= 16 && value.trim() === value &&
    /^[A-Za-z0-9._~+/-]+=*$/.test(value);
}

function parseHost(value: string | null): string | null {
  const host = value?.trim().toLowerCase();
  const match = host && LOOPBACK_HOST.exec(host);
  return match && Number(match[1] ?? 80) <= 65535 ? host : null;
}

function requestGate(request: NextRequest): Response | null {
  const host = parseHost(request.headers.get('host'));
  const forwardedHost = request.headers.get('x-forwarded-host');
  if (!host || (forwardedHost !== null && parseHost(forwardedHost) !== host)) {
    return failure(403, 'MIP_HOST_FORBIDDEN');
  }

  const site = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    return failure(403, 'MIP_CROSS_SITE_FORBIDDEN');
  }

  const origin = request.headers.get('origin');
  if (origin === null) {
    return WRITES.has(request.method) ? failure(403, 'MIP_ORIGIN_REQUIRED') : null;
  }

  const originHost = /^http:\/\/[^\s]+$/i.test(origin) ? parseHost(origin.slice(7)) : null;
  return originHost && new URL(`http://${originHost}`).host === new URL(`http://${host}`).host
    ? null : failure(403, 'MIP_ORIGIN_FORBIDDEN');
}

function loopbackUpstream(): URL | null {
  const raw = (process.env.PLANE1_MIP_RUNTIME_URL ?? DEFAULT_UPSTREAM).trim();
  const match = /^http:\/\/([^\s/]+)\/?$/i.exec(raw);
  const host = match?.[1] ? parseHost(match[1]) : null;
  if (!host) return null;

  const upstream = new URL(`http://${host}`);
  // Resolve the reserved localhost name to a loopback literal without a DNS lookup.
  if (upstream.hostname === 'localhost') upstream.hostname = '127.0.0.1';
  return upstream;
}

async function boundedBody(request: NextRequest): Promise<ArrayBuffer | undefined> {
  const reader = request.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        throw new RangeError('MIP body too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) return undefined;
  const buffer = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer.buffer;
}

async function proxy(request: NextRequest, context: RouteContext): Promise<Response> {
  if (process.env.OPCORBIT_BUILD_PROFILE === 'commercial' ||
      process.env.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT !== '1') {
    return failure(404, 'MIP_DISABLED');
  }
  const denied = requestGate(request);
  if (denied) return denied;

  const upstream = loopbackUpstream();
  if (!upstream) return failure(403, 'MIP_UPSTREAM_FORBIDDEN');

  const { path } = await context.params;
  if (!Array.isArray(path) || path.length < 1 || path.length > 3 ||
      path.some((part) => !SAFE_SEGMENT.test(part) || part === '.' || part === '..')) {
    return failure(400, 'MIP_INVALID_PATH');
  }
  const [resource, id, operation] = path;
  const recognized = (path.length === 1 && ['health', 'triage', 'plan', 'runs', 'merge-queue'].some((name) => name === resource)) ||
    (resource === 'triage' && id === 'apply' && operation === undefined) ||
    (resource === 'runs' && id !== undefined && (operation === undefined || operation === 'abort')) ||
    (resource === 'merge-queue' && id !== undefined &&
      (operation === 'approve' || operation === 'reject' ||
        (operation === undefined && (id === 'enqueue' || id === 'process-next'))));
  if (!recognized) return failure(404, 'MIP_NOT_FOUND');
  upstream.pathname = `/${path.map(encodeURIComponent).join('/')}`;
  upstream.search = request.nextUrl.search;

  const suppliedAuthorization = request.headers.get('authorization');
  const suppliedToken = /^Bearer (\S+)$/i.exec(suppliedAuthorization ?? '')?.[1];
  if (suppliedAuthorization !== null && !validSessionToken(suppliedToken)) {
    return failure(401, 'MIP_UNAUTHORIZED');
  }
  const sessionToken = suppliedToken ?? process.env.PLANE1_MIP_SESSION_TOKEN;
  if (!validSessionToken(sessionToken)) {
    return failure(503, 'MIP_SESSION_TOKEN_UNAVAILABLE');
  }

  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) {
    return failure(413, 'MIP_BODY_TOO_LARGE');
  }
  let body: ArrayBuffer | undefined;
  if (WRITES.has(request.method)) {
    try {
      body = await boundedBody(request);
    } catch (error) {
      return error instanceof RangeError
        ? failure(413, 'MIP_BODY_TOO_LARGE') : failure(400, 'MIP_INVALID_BODY');
    }
  }

  const headers = new Headers({
    accept: 'application/json', origin: upstream.origin, authorization: `Bearer ${sessionToken}`,
  });
  const contentType = request.headers.get('content-type');
  if (contentType) headers.set('content-type', contentType);

  try {
    const response = await fetch(upstream, {
      method: request.method, body, headers, signal: request.signal,
      cache: 'no-store', redirect: 'manual',
    });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      return failure(502, 'MIP_UPSTREAM_REDIRECT');
    }
    const responseType = response.headers.get('content-type');
    if (response.body && !/^application\/json(?:\s*;|$)/i.test(responseType ?? '')) {
      void response.body.cancel().catch(() => {});
      return failure(502, 'MIP_UPSTREAM_INVALID_RESPONSE');
    }
    return new Response(response.body, {
      status: response.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
  } catch {
    return failure(503, 'MIP_UPSTREAM_UNREACHABLE');
  }
}

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
export const OPTIONS = proxy;
