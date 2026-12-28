import { createHash, randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import {
  ApiErrorEnvelopeSchema,
  ApiMetaStateSchema,
  UniformNotFoundErrorSchema,
  type ApiErrorEnvelope,
  type ApiMetaState,
  type UniformNotFoundError,
} from '@contracts/http-sse';

export type ApiErrorCode = ApiErrorEnvelope['code'];
export type ApiErrorStatus = ApiErrorEnvelope['status'];

export function createRequestId(request?: Request): string {
  const incoming = request?.headers.get('x-request-id')?.trim();
  if (incoming && incoming.length >= 6 && incoming.length <= 128) {
    return incoming;
  }
  return `req_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function extractOperationId(
  request: Request,
  bodyOperationId?: unknown,
): string | null {
  const fromHeader = request.headers.get('x-operation-id')?.trim();
  if (fromHeader && fromHeader.length >= 6 && fromHeader.length <= 128) {
    return fromHeader;
  }
  if (
    typeof bodyOperationId === 'string' &&
    bodyOperationId.trim().length >= 6 &&
    bodyOperationId.trim().length <= 128
  ) {
    return bodyOperationId.trim();
  }
  return null;
}

export function extractIdempotencyKey(request: Request): string | null {
  const key = request.headers.get('idempotency-key')?.trim();
  if (!key || key.length === 0) {
    return null;
  }
  return key;
}

export type ParsedIfMatch =
  | { state: 'missing' }
  | { state: 'invalid'; raw: string }
  | { state: 'valid'; version: number };

/**
 * D04: Strictly parses strong HTTP If-Match version headers in exact `"v<N>"` format.
 * Rejects malformed/unbalanced quotes (`"v1`, `v1"`), weak ETags (`W/"v1"`), and bare tokens.
 */
export function parseIfMatchVersion(headerValue: string | null): ParsedIfMatch {
  if (headerValue === null || headerValue.trim().length === 0) {
    return { state: 'missing' };
  }
  const trimmed = headerValue.trim();
  const match = /^"v(\d+)"$/.exec(trimmed);
  if (!match || !match[1]) {
    return { state: 'invalid', raw: trimmed };
  }
  const version = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(version) || version < 0) {
    return { state: 'invalid', raw: trimmed };
  }
  return { state: 'valid', version };
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort((a, b) => a.localeCompare(b))) {
    const val = obj[key];
    if (val !== undefined) {
      sorted[key] = canonicalizeValue(val);
    }
  }
  return sorted;
}

/**
 * Computes a deterministic SHA-256 hex digest over canonicalized request parameters
 * for Idempotency-Key / operationId conflict detection (409 on altered params).
 */
export function computeCanonicalParamsHash(payload: unknown): string {
  const canonicalJson = JSON.stringify(canonicalizeValue(payload));
  return createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
}

/**
 * G05 Uniform 404 Formatter:
 * Unauthorized resource IDs and nonexistent resource IDs MUST return 100%
 * byte-identical 404 response bodies (`{"code":"NOT_FOUND","message":"Resource not found"}`)
 * with `requestId` placed strictly in the `x-request-id` response header so the
 * body bytes NEVER vary between unauthorized and nonexistent probes.
 */
export const UNIFORM_NOT_FOUND_BODY =
  '{"code":"NOT_FOUND","message":"Resource not found"}' as const;

export function buildUniformNotFoundPayload(requestId: string): UniformNotFoundError {
  return UniformNotFoundErrorSchema.parse({
    ok: false,
    status: 404,
    code: 'RESOURCE_NOT_FOUND',
    message: 'Resource not found',
    requestId,
  });
}

export function uniformNotFoundResponse(requestId: string): NextResponse {
  return new NextResponse(UNIFORM_NOT_FOUND_BODY, {
    status: 404,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'x-request-id': requestId,
    },
  });
}

export function preconditionRequiredResponse(
  requestId: string,
  message = 'If-Match header is required for mutation requests',
  operationId: string | null = null,
): NextResponse {
  return NextResponse.json(
    {
      ok: false as const,
      status: 412 as const,
      code: 'PRECONDITION_REQUIRED' as const,
      message,
      requestId,
      operationId,
      clearClientCache: false,
    },
    {
      status: 412,
      headers: {
        'Cache-Control': 'no-store',
        'x-request-id': requestId,
      },
    },
  );
}

export function idempotencyKeyRequiredResponse(
  requestId: string,
  message = 'Idempotency-Key header is required for mutation requests',
  operationId: string | null = null,
): NextResponse {
  return NextResponse.json(
    {
      ok: false as const,
      status: 400 as const,
      code: 'IDEMPOTENCY_KEY_REQUIRED' as const,
      message,
      requestId,
      operationId,
      clearClientCache: false,
    },
    {
      status: 400,
      headers: {
        'Cache-Control': 'no-store',
        'x-request-id': requestId,
      },
    },
  );
}

export type ApiExecutionOutcome = 'not_executed' | 'failed' | 'unknown';

export function apiErrorResponse(params: {
  status: ApiErrorStatus;
  code: ApiErrorCode;
  message: string;
  requestId: string;
  operationId?: string | null;
  clearClientCache?: boolean;
  executionOutcome?: ApiExecutionOutcome;
  headers?: Record<string, string>;
}): NextResponse {
  if (params.status === 404 && params.code === 'RESOURCE_NOT_FOUND') {
    return uniformNotFoundResponse(params.requestId);
  }

  const envelope = ApiErrorEnvelopeSchema.parse({
    ok: false,
    status: params.status,
    code: params.code,
    message: params.message,
    requestId: params.requestId,
    operationId: params.operationId ?? null,
    clearClientCache: params.clearClientCache ?? params.status === 401,
  });

  const body = params.executionOutcome
    ? { ...envelope, executionOutcome: params.executionOutcome }
    : envelope;

  return NextResponse.json(body, {
    status: params.status,
    headers: {
      'Cache-Control': 'no-store',
      'x-request-id': params.requestId,
      ...(params.executionOutcome
        ? { 'x-opcorbit-execution-outcome': params.executionOutcome }
        : {}),
      ...(params.headers ?? {}),
    },
  });
}

export function apiSuccessResponse<TData>(params: {
  status?: 200 | 201 | 202;
  requestId: string;
  operationId?: string | null;
  meta: ApiMetaState;
  data: TData;
  etagVersion?: number;
  headers?: Record<string, string>;
}): NextResponse {
  const status = params.status ?? 200;
  const validatedMeta = ApiMetaStateSchema.parse(params.meta);
  const body = {
    ok: true as const,
    status,
    requestId: params.requestId,
    operationId: params.operationId ?? null,
    meta: validatedMeta,
    data: params.data,
  };

  const responseHeaders: Record<string, string> = {
    'Cache-Control': 'no-store',
    'x-request-id': params.requestId,
    ...(params.headers ?? {}),
  };

  if (params.etagVersion !== undefined) {
    responseHeaders['ETag'] = `"v${params.etagVersion}"`;
  }

  return NextResponse.json(body, {
    status,
    headers: responseHeaders,
  });
}

export function buildDefaultMeta(overrides: Partial<ApiMetaState> = {}): ApiMetaState {
  return ApiMetaStateSchema.parse({
    workRev: overrides.workRev ?? 1,
    planRev: overrides.planRev ?? 1,
    graphRev: overrides.graphRev ?? 1,
    nodeRev: overrides.nodeRev ?? 1,
    policyEpoch: overrides.policyEpoch ?? 1,
    controlEpoch: overrides.controlEpoch ?? 1,
    allowedActions: overrides.allowedActions ?? [],
    blockingReasons: overrides.blockingReasons ?? [],
  });
}
