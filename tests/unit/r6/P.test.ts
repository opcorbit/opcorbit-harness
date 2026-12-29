import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  opcorbitMobileFetch,
  type ApiErrorEnvelope,
  type MobileFetchOptions,
  type MobileFetchResult,
} from '../../../apps/mobile/src/runtime/api';
import {
  defaultScopedCache,
  ScopedCacheStore,
} from '../../../apps/mobile/src/runtime/scoped-cache';

const ORIGIN = 'https://r6p.invalid';
const SCOPE = { tenantId: 'synthetic-tenant', opportunityId: 'synthetic-opp' };
const KEY = 'projection';
const SWITCH = 'actor_switch_hygiene';
const HTTP_401 = 'http_401_unauthenticated';
const SCHEMA = z.object({ value: z.string() });
type Result = MobileFetchResult<z.infer<typeof SCHEMA>>;

function deferred<T>() {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve, reject };
}

function aborted(options: Pick<MobileFetchOptions, 'guardedAction' | 'operationId'> = {}): Result {
  return {
    ok: false,
    status: 503,
    error: {
      ok: false,
      status: 503,
      code: options.guardedAction
        ? 'OFFLINE_APPROVAL_BLOCKED'
        : 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message: '请求已因会话切换或撤权中止',
      requestId: 'mobile_request_aborted',
      operationId: options.operationId ?? null,
      clearClientCache: false,
    },
  };
}

function envelope(
  status: ApiErrorEnvelope['status'],
  code: ApiErrorEnvelope['code'],
  clearClientCache = false,
): ApiErrorEnvelope {
  return {
    ok: false,
    status,
    code,
    message: 'synthetic server detail',
    requestId: 'synthetic-server',
    operationId: null,
    clearClientCache,
  };
}

function failure(status: number, error: ApiErrorEnvelope): Result {
  return { ok: false, status, error };
}

function request(options: MobileFetchOptions & { fetchImpl: typeof fetch }) {
  return opcorbitMobileFetch('/api/v1/session', SCHEMA, { baseUrl: ORIGIN, ...options });
}

function seed(cache: ScopedCacheStore, value: string) {
  cache.set(SCOPE, KEY, value);
}

function switchAccount(cache: ScopedCacheStore) {
  cache.clearAllOnRevocation(SWITCH);
  seed(cache, 'new account');
}

function observe(cache: ScopedCacheStore) {
  const reasons: string[] = [];
  const unsubscribe = cache.subscribeRevocation((reason) => reasons.push(reason));
  return { reasons, unsubscribe };
}

function jsonResponse(status: number, payload: unknown) {
  return new Response(JSON.stringify(payload), { status });
}

function controlledResponse(status: number) {
  const body = deferred<unknown>();
  const bodyStarted = deferred<void>();
  const response = new Response(null, { status, statusText: 'Synthetic status' });
  const json = vi.spyOn(response, 'json').mockImplementation(() => {
    bodyStarted.resolve();
    return body.promise;
  });
  return { body, bodyStarted, response, json };
}

beforeEach(() => {
  vi.stubGlobal('fetch', () => {
    throw new Error('R6P forbids ambient network access');
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('mobile fetch request isolation', () => {
  it('current non-revoking success, uniform 404 and transport failure preserve cache', async () => {
    const cache = new ScopedCacheStore();
    seed(cache, 'current');
    const options = { cacheStore: cache };
    const data = { value: 'current data' };
    expect(await request({ ...options, fetchImpl: async () => jsonResponse(200, data) }))
      .toStrictEqual({ ok: true, status: 200, data });
    const hidden = envelope(404, 'CONTROL_EPOCH_STALE', true);
    expect(await request({
      ...options,
      operationId: 'synthetic-operation',
      fetchImpl: async () => jsonResponse(404, hidden),
    })).toStrictEqual(failure(404, {
      ...hidden,
      code: 'RESOURCE_NOT_FOUND',
      message: 'Resource not found',
      operationId: 'synthetic-operation',
      clearClientCache: false,
    }));
    expect(await request({
      ...options,
      fetchImpl: async () => { throw new TypeError('synthetic transport failure'); },
    })).toMatchObject({ ok: false, status: 503, error: {
      requestId: 'mobile_network_unreachable', clearClientCache: false,
    } });
    expect(cache.get(SCOPE, KEY)).toBe('current');
    expect(cache.generation).toBe(0);
  });

  it('current raw 401 clears before body completes, and current envelope revocation clears', async () => {
    const cache = new ScopedCacheStore();
    const { reasons } = observe(cache);
    seed(cache, 'current');
    const response = controlledResponse(401);
    const pending = request({ cacheStore: cache, fetchImpl: async () => response.response });
    await response.bodyStarted.promise;
    expect(cache.size).toBe(0);
    expect(reasons).toStrictEqual([HTTP_401]);
    response.body.reject(new SyntaxError('synthetic malformed JSON'));
    expect(await pending).toStrictEqual(failure(401, {
      ...envelope(401, 'UNAUTHENTICATED_CLEAR_SCREEN', true),
      message: 'Synthetic status',
      requestId: 'mobile_client_fallback',
    }));

    const epoch = envelope(409, 'CONTROL_EPOCH_STALE');
    seed(cache, 'reauthenticated');
    expect(await request({ cacheStore: cache, fetchImpl: async () => jsonResponse(409, epoch) }))
      .toStrictEqual(failure(409, epoch));
    expect(cache.size).toBe(0);
    expect(reasons).toStrictEqual([HTTP_401, 'CONTROL_EPOCH_STALE']);
  });

  it('current pre-aborted signal never calls the transport', async () => {
    const cache = new ScopedCacheStore();
    seed(cache, 'current');
    const fetchImpl = vi.fn(async () => jsonResponse(401, null));
    const options = { guardedAction: 'approve', operationId: 'synthetic-operation' } as const;
    const result = await request({
      ...options, cacheStore: cache, signal: AbortSignal.abort(), fetchImpl,
    });
    expect(result).toStrictEqual(aborted(options));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(cache.get(SCOPE, KEY)).toBe('current');
  });

  it.each(['switch', 'abort'] as const)('discards late 401 headers on %s', async (event) => {
    const cache = new ScopedCacheStore();
    const { reasons } = observe(cache);
    seed(cache, 'old account');
    const controller = new AbortController();
    const headers = deferred<Response>();
    const response = jsonResponse(401, envelope(401, 'UNAUTHENTICATED_CLEAR_SCREEN', true));
    const json = vi.spyOn(response, 'json');
    const pending = request({
      cacheStore: cache,
      signal: controller.signal,
      fetchImpl: () => headers.promise,
    });
    if (event === 'switch') switchAccount(cache);
    else controller.abort();
    headers.resolve(response);

    const result = await pending;
    expect(cache.get(SCOPE, KEY)).toBe(event === 'switch' ? 'new account' : 'old account');
    expect(reasons).toStrictEqual(event === 'switch' ? [SWITCH] : []);
    expect(json).not.toHaveBeenCalled();
    expect(result).toStrictEqual(aborted());
  });

  it('discards revocation signalled in a body that finishes after account switch', async () => {
    const cache = new ScopedCacheStore();
    const { reasons } = observe(cache);
    const response = controlledResponse(409);
    const pending = request({ cacheStore: cache, fetchImpl: async () => response.response });
    await response.bodyStarted.promise;
    switchAccount(cache);
    response.body.resolve(envelope(409, 'CONTROL_EPOCH_STALE'));

    const result = await pending;
    expect(cache.get(SCOPE, KEY)).toBe('new account');
    expect(reasons).toStrictEqual([SWITCH]);
    expect(result).toStrictEqual(aborted());
  });

  it('a current structured 401 clears once and invalidates an older peer', async () => {
    const cache = new ScopedCacheStore();
    const { reasons } = observe(cache);
    seed(cache, 'old account');
    const peerHeaders = deferred<Response>();
    const peer = request({ cacheStore: cache, fetchImpl: () => peerHeaders.promise });
    const unauthorized = envelope(401, 'UNAUTHENTICATED_CLEAR_SCREEN', true);
    expect(await request({
      cacheStore: cache, fetchImpl: async () => jsonResponse(401, unauthorized),
    })).toStrictEqual(failure(401, unauthorized));
    expect(reasons).toStrictEqual([HTTP_401]);
    expect(cache.generation).toBe(1);
    expect(cache.size).toBe(0);

    seed(cache, 'new account');
    peerHeaders.resolve(jsonResponse(401, unauthorized));
    expect(await peer).toStrictEqual(aborted());
    expect(cache.get(SCOPE, KEY)).toBe('new account');
    expect(reasons).toStrictEqual([HTTP_401]);
  });

  it('detects further invalidation from a synchronous 401 revocation listener', async () => {
    const cache = new ScopedCacheStore();
    const { reasons } = observe(cache);
    cache.subscribeRevocation((reason) => {
      if (reason === HTTP_401) switchAccount(cache);
    });
    const response = jsonResponse(401, envelope(401, 'UNAUTHENTICATED_CLEAR_SCREEN', true));
    const json = vi.spyOn(response, 'json');
    const result = await request({ cacheStore: cache, fetchImpl: async () => response });

    expect(cache.get(SCOPE, KEY)).toBe('new account');
    expect(reasons).toStrictEqual([HTTP_401, SWITCH]);
    expect(json).not.toHaveBeenCalled();
    expect(result).toStrictEqual(aborted());
  });

  it('classifies a late fetch rejection as cancellation after abort or generation change', async () => {
    for (const event of ['switch', 'abort'] as const) {
      const cache = new ScopedCacheStore();
      seed(cache, 'old account');
      const controller = new AbortController();
      const headers = deferred<Response>();
      const pending = request({
        cacheStore: cache, signal: controller.signal, fetchImpl: () => headers.promise,
      });
      if (event === 'switch') switchAccount(cache);
      else controller.abort();
      headers.reject(new TypeError('synthetic late transport failure'));
      expect(await pending).toStrictEqual(aborted());
      expect(cache.get(SCOPE, KEY)).toBe(event === 'switch' ? 'new account' : 'old account');
    }
  });
});

type WireCase = {
  name: string;
  status: number;
  body: { payload: unknown } | { malformed: true };
  current: Result | 'schema-error';
  revocation?: { phase: 'headers' | 'body'; reason: string };
};

function validSuccess(status: number, value: string): WireCase {
  const data = { value };
  return { name: value, status, body: { payload: data }, current: { ok: true, status, data } };
}

function serverError(
  name: string,
  payload: ApiErrorEnvelope,
  revocation?: WireCase['revocation'],
): WireCase {
  return {
    name, status: payload.status, body: { payload },
    current: failure(payload.status, payload), revocation,
  };
}

const WIRES: readonly WireCase[] = [
  validSuccess(200, 'read projection'),
  validSuccess(201, 'created receipt'),
  validSuccess(202, 'accepted operation'),
  { name: 'invalid success shape', status: 200, body: { payload: { value: 7 } }, current: 'schema-error' },
  serverError('401 envelope', envelope(401, 'UNAUTHENTICATED_CLEAR_SCREEN', true),
    { phase: 'headers', reason: HTTP_401 }),
  {
    name: '401 malformed JSON', status: 401, body: { malformed: true },
    current: failure(401, {
      ...envelope(401, 'UNAUTHENTICATED_CLEAR_SCREEN', true),
      message: 'Synthetic status', requestId: 'mobile_client_fallback',
    }),
    revocation: { phase: 'headers', reason: HTTP_401 },
  },
  serverError('403 clear flag', envelope(403, 'FORBIDDEN_ACTION', true),
    { phase: 'body', reason: 'FORBIDDEN_ACTION' }),
  serverError('403 ordinary denial', envelope(403, 'FORBIDDEN_ACTION')),
  serverError('403 unauthenticated code', envelope(403, 'UNAUTHENTICATED_CLEAR_SCREEN'),
    { phase: 'body', reason: 'UNAUTHENTICATED_CLEAR_SCREEN' }),
  serverError('409 stale epoch', envelope(409, 'CONTROL_EPOCH_STALE'),
    { phase: 'body', reason: 'CONTROL_EPOCH_STALE' }),
  {
    name: '404 hides a revocation-shaped body', status: 404,
    body: { payload: envelope(404, 'CONTROL_EPOCH_STALE', true) },
    current: failure(404, {
      ...envelope(404, 'RESOURCE_NOT_FOUND'), message: 'Resource not found',
    }),
  },
  {
    name: '404 hides unusable body', status: 404, body: { malformed: true },
    current: failure(404, {
      ...envelope(404, 'RESOURCE_NOT_FOUND'),
      message: 'Resource not found', requestId: 'mobile_uniform_404',
    }),
  },
  {
    name: '412 plain fallback', status: 412, body: { payload: { detail: 'synthetic conflict' } },
    current: failure(412, {
      ...envelope(412, 'PRECONDITION_VERSION_MISMATCH'),
      message: 'Synthetic status', requestId: 'mobile_client_fallback',
    }),
  },
  serverError('422 missing evidence', envelope(422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH')),
  serverError('429 quota denial', envelope(429, 'QUOTA_OR_BUDGET_EXCEEDED')),
  {
    name: '503 malformed JSON', status: 503, body: { malformed: true },
    current: failure(503, {
      ...envelope(503, 'CHANNEL_UNAVAILABLE_NO_FALLBACK'),
      message: 'Synthetic status', requestId: 'mobile_client_fallback',
    }),
  },
];

const REQUESTS = [
  { method: 'GET' },
  {
    method: 'POST', guardedAction: 'approve', body: { decision: 'approve' },
    ifMatchVersion: 3, idempotencyKey: 'synthetic-approval', operationId: 'synthetic-approve',
  },
  {
    method: 'PATCH', body: { title: 'synthetic title' },
    ifMatchVersion: 5, operationId: 'synthetic-edit',
  },
  { method: 'DELETE', ifMatchVersion: 8, operationId: 'synthetic-delete' },
] as const satisfies readonly MobileFetchOptions[];

const LIFECYCLES = [
  { name: 'steady', switch: false, abort: false },
  { name: 'switch', switch: true, abort: false },
  { name: 'abort', switch: false, abort: true },
  { name: 'switch and abort', switch: true, abort: true },
] as const;

function expectedCurrent(wire: WireCase, operationId: string | null) {
  const current = wire.current;
  if (current === 'schema-error' || current.ok) return current;
  if (current.status !== 404 && current.error.requestId !== 'mobile_client_fallback') return current;
  return failure(current.status, { ...current.error, operationId });
}

type MatrixCase = {
  boundary: 'headers' | 'body';
  lifecycle: typeof LIFECYCLES[number];
  wire: WireCase;
  shape: MobileFetchOptions;
  ownership: 'injected' | 'default';
};

async function checkScenario({ boundary, lifecycle, wire, shape, ownership }: MatrixCase, label: string) {
  const injected = new ScopedCacheStore();
  const cache = ownership === 'default' ? defaultScopedCache : injected;
  const unrelated = ownership === 'default' ? injected : defaultScopedCache;
  seed(cache, 'old account');
  seed(unrelated, 'unrelated cache');
  const startGeneration = cache.generation;
  const unrelatedGeneration = unrelated.generation;
  const { reasons, unsubscribe } = observe(cache);
  const controller = new AbortController();
  const headers = deferred<Response>();
  const response = controlledResponse(wire.status);
  const fetchImpl = vi.fn<typeof fetch>(() => headers.promise);
  const options = {
    ...shape,
    cacheStore: ownership === 'injected' ? injected : undefined,
    signal: controller.signal,
    fetchImpl,
  };

  try {
    const pending = request(options).catch((error: unknown) => error);
    if (boundary === 'body') {
      headers.resolve(response.response);
      await response.bodyStarted.promise;
    }
    if (lifecycle.switch) switchAccount(cache);
    if (lifecycle.abort) controller.abort();
    if (boundary === 'headers') headers.resolve(response.response);
    if ('malformed' in wire.body) {
      // Attach a handler even when stale headers cause json() to be skipped.
      void response.body.promise.catch(() => undefined);
      response.body.reject(new SyntaxError('synthetic malformed JSON'));
    } else {
      response.body.resolve(wire.body.payload);
    }
    const outcome = await pending;

    const stale = lifecycle.switch || lifecycle.abort;
    const beforeEvent = boundary === 'body' && wire.revocation?.phase === 'headers';
    const revokeAfterEvent = !stale && wire.revocation && !beforeEvent;
    const expectedReasons = [
      ...(beforeEvent ? [wire.revocation?.reason] : []),
      ...(lifecycle.switch ? [SWITCH] : []),
      ...(revokeAfterEvent ? [wire.revocation?.reason] : []),
    ];
    const cachedValue = lifecycle.switch
      ? 'new account'
      : beforeEvent || revokeAfterEvent ? undefined : 'old account';
    const expected = stale ? aborted(shape) : expectedCurrent(wire, shape.operationId ?? null);

    expect(cache.get(SCOPE, KEY), label).toBe(cachedValue);
    expect(cache.generation, label).toBe(startGeneration + expectedReasons.length);
    expect(reasons, label).toStrictEqual(expectedReasons);
    expect(unrelated.get(SCOPE, KEY), label).toBe('unrelated cache');
    expect(unrelated.generation, label).toBe(unrelatedGeneration);
    expect(response.json, label).toHaveBeenCalledTimes(boundary === 'headers' && stale ? 0 : 1);
    if (expected === 'schema-error') expect(outcome, label).toBeInstanceOf(z.ZodError);
    else expect(outcome, label).toStrictEqual(expected);

    expect(fetchImpl, label).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/api/v1/session`, {
      method: shape.method,
      signal: controller.signal,
      body: shape.body === undefined ? undefined : JSON.stringify(shape.body),
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'OpcOrbit-Mobile-RN',
        'X-Client-Device-Type': 'mobile_rn',
        ...(shape.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(shape.ifMatchVersion !== undefined ? { 'If-Match': `"v${shape.ifMatchVersion}"` } : {}),
        ...(shape.idempotencyKey ? { 'Idempotency-Key': shape.idempotencyKey } : {}),
        ...(shape.operationId ? { 'X-Operation-Id': shape.operationId } : {}),
      },
    });
  } finally {
    unsubscribe();
    defaultScopedCache.invalidateOpportunity(SCOPE.tenantId, SCOPE.opportunityId);
  }
}

it('checks a deterministic semantic matrix of 1024 distinct request lifecycles', async () => {
  const seen = new Set<string>();
  for (const boundary of ['headers', 'body'] as const) {
    for (const lifecycle of LIFECYCLES) {
      for (const wire of WIRES) {
        for (const shape of REQUESTS) {
          for (const ownership of ['injected', 'default'] as const) {
            const key = JSON.stringify([
              boundary, lifecycle.switch, lifecycle.abort,
              wire.status, wire.body, shape.method, ownership,
            ]);
            const label = [boundary, lifecycle.name, wire.name, shape.method, ownership].join(' / ');
            expect(seen.has(key), label).toBe(false);
            seen.add(key);
            await checkScenario({ boundary, lifecycle, wire, shape, ownership }, label);
          }
        }
      }
    }
  }
  expect(seen.size).toBe(1024);
  console.log(`R6P_CASES=${seen.size}`);
});
