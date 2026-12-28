import type { z } from 'zod';
import {
  ApiErrorEnvelopeSchema,
  type ApiErrorEnvelope,
} from '@contracts/http-sse';
import { defaultScopedCache, type ScopedCacheStore } from './scoped-cache';

export interface SameOriginFetchOptions<TBody = unknown> {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: TBody;
  ifMatchVersion?: number;
  idempotencyKey?: string;
  operationId?: string;
  signal?: AbortSignal;
  cacheStore?: ScopedCacheStore;
  fetchImpl?: typeof fetch;
}

export type FetchResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: ApiErrorEnvelope };

/**
 * Same-origin typed API client (X2):
 * - Enforces relative same-origin paths only (rejects absolute cross-origin URLs)
 * - Sends If-Match, Idempotency-Key, and X-Operation-Id headers on mutations
 * - Immediately calls clearAllOnRevocation() on 401 or server clearClientCache=true
 */
export async function opcorbitFetch<TData>(
  path: string,
  responseSchema: z.ZodType<TData>,
  options: SameOriginFetchOptions = {},
): Promise<FetchResult<TData>> {
  if (!path.startsWith('/')) {
    throw new Error(
      `Same-origin policy violation: relative path required, received "${path}"`,
    );
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Requested-With': 'OpcOrbit-SameOrigin',
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.ifMatchVersion !== undefined) {
    headers['If-Match'] = `"v${options.ifMatchVersion}"`;
  }
  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }
  if (options.operationId) {
    headers['X-Operation-Id'] = options.operationId;
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const cache = options.cacheStore ?? defaultScopedCache;

  const response = await fetchFn(path, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });

  const payload = (await response.json()) as unknown;

  if (response.status === 401) {
    cache.clearAllOnRevocation();
  }

  if (!response.ok) {
    const parsedErr = ApiErrorEnvelopeSchema.safeParse(payload);
    if (parsedErr.success) {
      if (parsedErr.data.clearClientCache) {
        cache.clearAllOnRevocation();
      }
      return { ok: false, status: response.status, error: parsedErr.data };
    }
    return {
      ok: false,
      status: response.status,
      error: {
        ok: false,
        status: (response.status === 401 ||
        response.status === 403 ||
        response.status === 404 ||
        response.status === 409 ||
        response.status === 412 ||
        response.status === 422 ||
        response.status === 429 ||
        response.status === 503
          ? response.status
          : 503) as ApiErrorEnvelope['status'],
        code:
          response.status === 401
            ? 'UNAUTHENTICATED_CLEAR_SCREEN'
            : response.status === 404
              ? 'RESOURCE_NOT_FOUND'
              : 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
        message: response.statusText || 'Request failed',
        requestId: 'client_fallback',
        operationId: options.operationId ?? null,
        clearClientCache: response.status === 401,
      },
    };
  }

  const parsedData = responseSchema.parse(payload);
  return { ok: true, status: response.status, data: parsedData };
}
