import { z } from 'zod';
import {
  F07_OFFLINE_APPROVAL_REJECTED_TEXT,
  OFFLINE_APPROVAL_BANNER_TEXT,
  TARGET_REHYDRATE_REQUIRED_BANNER_TEXT,
  completeServerRehydrate,
  evaluateOfflineGuard,
  isValidSha256Hex,
  markVersionSyncStaleOffline,
  recordSessionEpochOnly,
  type GuardedActionKind,
  type OfflineGuardState,
  type TargetRehydrateRequirement,
  type VerifiedTargetSnapshot,
} from './offline-guard';
import { defaultScopedCache, type ScopedCacheStore } from './scoped-cache';

export type MobileAuthStatus =
  | 'AUTHENTICATED'
  | 'UNAUTHENTICATED'
  | 'OFFLINE_UNAUTHENTICATED';

/**
 * Mandatory verbatim BYOS Internal Self-Use notice (mirrors contracts/identity.ts).
 */
export const INTERNAL_SELF_USE_NOTICE =
  '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）' as const;

export const DEFAULT_BACKEND_URL = 'http://127.0.0.1:3000' as const;
export const LOCAL_BACKEND_URL = 'http://127.0.0.1:3000' as const;
export const LAN_DEV_HOST = '127.0.0.1' as const;

export function resolveInitialBackendUrl(): string {
  const envUrl =
    typeof process !== 'undefined'
      ? process.env.EXPO_PUBLIC_BACKEND_URL?.trim()
      : undefined;
  if (envUrl) {
    try {
      return normalizeBaseUrl(envUrl);
    } catch {
      return DEFAULT_BACKEND_URL;
    }
  }
  return DEFAULT_BACKEND_URL;
}

export const ExecutionModeSchema = z.enum([
  'byos_internal_self_use',
  'byok',
  'n1x_vllm',
]);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const ActorRoleSchema = z.enum([
  'sme_owner',
  'opportunity_approver',
  'deliverable_reviewer',
  'operator',
  'auditor_readonly',
]);
export type ActorRole = z.infer<typeof ActorRoleSchema>;

export const ApiHttpStatusSchema = z.union([
  z.literal(200),
  z.literal(201),
  z.literal(202),
  z.literal(401),
  z.literal(403),
  z.literal(404),
  z.literal(409),
  z.literal(412),
  z.literal(422),
  z.literal(429),
  z.literal(503),
]);

export const ApiErrorCodeSchema = z.enum([
  'UNAUTHENTICATED_CLEAR_SCREEN',
  'FORBIDDEN_ACTION',
  'RESOURCE_NOT_FOUND',
  'CONFLICT_PARAMS_OR_INVALIDATED',
  'PRECONDITION_VERSION_MISMATCH',
  'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
  'QUOTA_OR_BUDGET_EXCEEDED',
  'CHANNEL_UNAVAILABLE_NO_FALLBACK',
  'CONTROL_EPOCH_STALE',
  'OFFLINE_APPROVAL_BLOCKED',
]);

export const ApiErrorEnvelopeSchema = z.object({
  ok: z.literal(false),
  status: ApiHttpStatusSchema,
  code: ApiErrorCodeSchema,
  message: z.string().min(1).max(300),
  requestId: z.string().min(6).max(128),
  operationId: z.string().min(6).max(128).nullable(),
  clearClientCache: z.boolean(),
});
export type ApiErrorEnvelope = z.infer<typeof ApiErrorEnvelopeSchema>;

export const ApiMetaStateSchema = z.object({
  workRev: z.number().int().nonnegative(),
  planRev: z.number().int().nonnegative(),
  graphRev: z.number().int().nonnegative(),
  nodeRev: z.number().int().nonnegative(),
  policyEpoch: z.number().int().nonnegative(),
  controlEpoch: z.number().int().nonnegative(),
  allowedActions: z.array(z.string().min(1).max(64)),
  blockingReasons: z.array(z.string().min(1).max(200)),
});
export type ApiMetaState = z.infer<typeof ApiMetaStateSchema>;

export const ServerVersionTruthSchema = z.object({
  version: z.number().int().positive(),
  policyEpoch: z.number().int().nonnegative(),
  controlEpoch: z.number().int().nonnegative(),
  revoked: z.boolean().default(false),
  syncedAt: z.string().min(8),
});
export type ServerVersionTruth = z.infer<typeof ServerVersionTruthSchema>;

export interface MobileFetchOptions<TBody = unknown> {
  baseUrl?: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: TBody;
  ifMatchVersion?: number;
  idempotencyKey?: string;
  operationId?: string;
  guardedAction?: GuardedActionKind;
  offlineGuardState?: OfflineGuardState;
  targetRequirement?: TargetRehydrateRequirement;
  sessionToken?: string | null;
  signal?: AbortSignal;
  cacheStore?: ScopedCacheStore;
  fetchImpl?: typeof fetch;
}

export type MobileFetchResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: ApiErrorEnvelope };

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[A-Za-z0-9._:-]+$/.test(trimmed)) {
    throw new Error(
      `Invalid backend URL "${rawUrl}". Only http:// or https:// host origins are allowed.`,
    );
  }
  return trimmed;
}

export function buildUniformNotFoundError(
  requestId = 'mobile_uniform_404',
  operationId: string | null = null,
): ApiErrorEnvelope {
  return {
    ok: false,
    status: 404,
    code: 'RESOURCE_NOT_FOUND',
    message: 'Resource not found',
    requestId,
    operationId,
    clearClientCache: false,
  };
}

export function createOperationId(prefix = 'op_mob'): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${ts}_${rand}`;
}

/**
 * Typed OpcOrbit Mobile API Client mirroring contracts/ & src/client-runtime/:
 * - Connects to configurable backend URL (http://127.0.0.1:3000 or EXPO_PUBLIC_BACKEND_URL)
 * - Enforces F07 offline guard on guarded mutations (approve/release/submit) with ZERO fake local receipts
 * - Sends If-Match, Idempotency-Key, and X-Operation-Id headers on writes
 * - Enforces G05 uniform 404 handling (never reveals existence of hidden resources)
 * - Clears the active cache on HTTP 401 or an authoritative revocation envelope
 * - Discards responses after abort or a change in cache generation
 */
export async function opcorbitMobileFetch<TData>(
  path: string,
  responseSchema: z.ZodType<TData>,
  options: MobileFetchOptions = {},
): Promise<MobileFetchResult<TData>> {
  if (!path.startsWith('/')) {
    throw new Error(
      `API path must be relative and start with "/", received "${path}"`,
    );
  }

  const baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BACKEND_URL);
  const cache = options.cacheStore ?? defaultScopedCache;
  const { signal } = options;
  let generation = cache.generation;
  const isStale = () => signal?.aborted || cache.generation !== generation;

  // F07 Hard Guard: block approval/release/submit before any network call when offline or un-rehydrated
  if (options.guardedAction && options.offlineGuardState) {
    const decision = evaluateOfflineGuard(
      options.offlineGuardState,
      options.guardedAction,
      options.targetRequirement,
    );
    if (!decision.allowed) {
      return {
        ok: false,
        status: 503,
        error: {
          ok: false,
          status: 503,
          code: 'OFFLINE_APPROVAL_BLOCKED',
          message: decision.bannerMessage ?? OFFLINE_APPROVAL_BANNER_TEXT,
          requestId: 'mobile_offline_guard',
          operationId: options.operationId ?? null,
          clearClientCache: false,
        },
      };
    }
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Requested-With': 'OpcOrbit-Mobile-RN',
    'X-Client-Device-Type': 'mobile_rn',
  };

  if (options.sessionToken) {
    headers.Authorization = `Bearer ${options.sessionToken}`;
  }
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

  const abortedResult = (): MobileFetchResult<TData> => ({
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
  });
  if (isStale()) return abortedResult();

  const clearForResponse = (reason: string) => {
    // Account for this response's clear; listeners may advance the cache again.
    generation += 1;
    cache.clearAllOnRevocation(reason);
  };

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchFn(`${baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body:
        options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal,
    });
  } catch {
    if (isStale()) return abortedResult();
    return {
      ok: false,
      status: 503,
      error: {
        ok: false,
        status: 503,
        code: options.guardedAction
          ? 'OFFLINE_APPROVAL_BLOCKED'
          : 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
        message: options.guardedAction
          ? OFFLINE_APPROVAL_BANNER_TEXT
          : '服务端暂不可达，已阻止静默降级或本地虚假回执',
        requestId: 'mobile_network_unreachable',
        operationId: options.operationId ?? null,
        clearClientCache: false,
      },
    };
  }

  if (isStale()) return abortedResult();

  if (response.status === 401) {
    clearForResponse('http_401_unauthenticated');
    if (isStale()) return abortedResult();
  }

  let payload: unknown = null;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    payload = null;
  }

  if (isStale()) return abortedResult();

  // G05 Uniform 404 normalization: unauthorized and nonexistent IDs look identical
  if (response.status === 404) {
    const parsedErr = ApiErrorEnvelopeSchema.safeParse(payload);
    const reqId = parsedErr.success
      ? parsedErr.data.requestId
      : 'mobile_uniform_404';
    return {
      ok: false,
      status: 404,
      error: buildUniformNotFoundError(reqId, options.operationId ?? null),
    };
  }

  if (!response.ok) {
    const parsedErr = ApiErrorEnvelopeSchema.safeParse(payload);
    if (parsedErr.success) {
      if (
        response.status !== 401 &&
        (parsedErr.data.clearClientCache ||
          parsedErr.data.code === 'UNAUTHENTICATED_CLEAR_SCREEN' ||
          parsedErr.data.code === 'CONTROL_EPOCH_STALE')
      ) {
        clearForResponse(parsedErr.data.code);
        if (isStale()) return abortedResult();
      }
      return { ok: false, status: response.status, error: parsedErr.data };
    }

    const mappedStatus = (
      response.status === 401 ||
      response.status === 403 ||
      response.status === 409 ||
      response.status === 412 ||
      response.status === 422 ||
      response.status === 429 ||
      response.status === 503
        ? response.status
        : 503
    ) as ApiErrorEnvelope['status'];

    return {
      ok: false,
      status: response.status,
      error: {
        ok: false,
        status: mappedStatus,
        code:
          response.status === 401
            ? 'UNAUTHENTICATED_CLEAR_SCREEN'
            : response.status === 412
              ? 'PRECONDITION_VERSION_MISMATCH'
              : 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
        message: response.statusText || 'Request failed',
        requestId: 'mobile_client_fallback',
        operationId: options.operationId ?? null,
        clearClientCache: response.status === 401,
      },
    };
  }

  const parsedData = responseSchema.parse(payload);
  return { ok: true, status: response.status, data: parsedData };
}

/**
 * Extracts a server-issued HMAC-signed sessionToken from POST /api/v1/session.
 * Returns null if absent; NEVER generates or fabricates a local token.
 */
export function extractMobileSignedSessionToken(
  payload: unknown,
  headers?: Headers | null,
): string | null {
  const headerToken = headers?.get('x-opcorbit-session-token')?.trim();
  if (headerToken && headerToken.length > 0) {
    return headerToken;
  }
  if (typeof payload !== 'object' || payload === null) {
    return null;
  }
  const root = payload as Record<string, unknown>;
  const data =
    typeof root.data === 'object' && root.data !== null
      ? (root.data as Record<string, unknown>)
      : null;
  const sessionObj =
    data && typeof data.session === 'object' && data.session !== null
      ? (data.session as Record<string, unknown>)
      : typeof root.session === 'object' && root.session !== null
        ? (root.session as Record<string, unknown>)
        : null;

  const candidates = [
    data?.sessionToken,
    data?.signedSessionToken,
    data?.bearerToken,
    data?.token,
    sessionObj?.sessionToken,
    sessionObj?.signedSessionToken,
    root.sessionToken,
    root.signedSessionToken,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

export interface MobileSignInParams {
  baseUrl?: string;
  actorId: string;
  tenantId?: string;
  passcode?: string;
  authToken?: string;
  executionMode?: ExecutionMode;
  deviceId?: string;
  cacheStore?: ScopedCacheStore;
  fetchImpl?: typeof fetch;
}

export type MobileSignInResult =
  | {
      ok: true;
      status: number;
      authStatus: 'AUTHENTICATED';
      sessionToken: string;
      sessionId: string | null;
      actor: {
        actorId: string;
        tenantId: string;
        displayName?: string;
        role?: ActorRole;
        allowedProjectIds?: string[];
      };
      policyEpoch: number;
      controlEpoch: number;
      executionMode: ExecutionMode;
    }
  | {
      ok: false;
      status: number;
      authStatus: 'UNAUTHENTICATED' | 'OFFLINE_UNAUTHENTICATED';
      sessionToken: null;
      errorMessage: string;
    };

/**
 * P1-3: Real credential sign-in calling POST <serverUrl>/api/v1/session.
 * - Never sends x-opcorbit-actor header
 * - Stores signed sessionToken strictly in memory (returned to caller)
 * - Clears scoped cache before signing in to prevent cross-actor residue
 * - Marks session as OFFLINE_UNAUTHENTICATED whenever server is unreachable
 */
export async function signInMobileSession(
  params: MobileSignInParams,
): Promise<MobileSignInResult> {
  const actorId = params.actorId.trim();
  const passcode = params.passcode?.trim();
  const authToken = params.authToken?.trim();
  const cache = params.cacheStore ?? defaultScopedCache;

  if (actorId.length < 3) {
    return {
      ok: false,
      status: 422,
      authStatus: 'UNAUTHENTICATED',
      sessionToken: null,
      errorMessage: '请输入有效的身份 ID（至少 3 个字符）',
    };
  }
  if (!passcode && !authToken) {
    return {
      ok: false,
      status: 401,
      authStatus: 'UNAUTHENTICATED',
      sessionToken: null,
      errorMessage:
        '必须输入服务端凭证（口令或签名认证令牌），严禁仅凭身份 ID 本地假登录',
    };
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(params.baseUrl ?? DEFAULT_BACKEND_URL);
  } catch (err) {
    return {
      ok: false,
      status: 422,
      authStatus: 'UNAUTHENTICATED',
      sessionToken: null,
      errorMessage: err instanceof Error ? err.message : '后端地址无效',
    };
  }

  // Always wipe previous actor's scoped cache before authenticating a new session
  cache.clearAllOnRevocation('actor_switch_hygiene');

  const body: Record<string, unknown> = {
    action: 'login',
    actorId,
    deviceType: 'mobile_rn',
  };
  if (params.tenantId) body.tenantId = params.tenantId;
  if (passcode) body.passcode = passcode;
  if (authToken) body.authToken = authToken;
  if (params.deviceId) body.deviceId = params.deviceId;
  if (params.executionMode) body.executionMode = params.executionMode;

  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchFn(`${baseUrl}/api/v1/session`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Requested-With': 'OpcOrbit-Mobile-RN',
        'X-Client-Device-Type': 'mobile_rn',
      },
      body: JSON.stringify(body),
    });
  } catch {
    return {
      ok: false,
      status: 503,
      authStatus: 'OFFLINE_UNAUTHENTICATED',
      sessionToken: null,
      errorMessage: `OFFLINE_UNAUTHENTICATED：无法连接认证服务 ${baseUrl}/api/v1/session，禁止本地假登录`,
    };
  }

  let payload: unknown = null;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const unreachable = response.status >= 502 && response.status <= 504;
    const msg =
      typeof payload === 'object' &&
      payload !== null &&
      typeof (payload as Record<string, unknown>).message === 'string'
        ? String((payload as Record<string, unknown>).message)
        : `HTTP ${response.status}`;
    return {
      ok: false,
      status: response.status,
      authStatus: unreachable ? 'OFFLINE_UNAUTHENTICATED' : 'UNAUTHENTICATED',
      sessionToken: null,
      errorMessage: unreachable
        ? `OFFLINE_UNAUTHENTICATED：认证服务暂不可用（${msg}）`
        : `服务端拒绝登录（HTTP ${response.status}）：${msg}`,
    };
  }

  const sessionToken = extractMobileSignedSessionToken(
    payload,
    response.headers,
  );
  if (!sessionToken) {
    return {
      ok: false,
      status: response.status,
      authStatus: 'UNAUTHENTICATED',
      sessionToken: null,
      errorMessage:
        '服务端未返回 HMAC 签名 sessionToken，按 fail-closed 原则拒绝进入已认证状态',
    };
  }

  const root =
    typeof payload === 'object' && payload !== null
      ? (payload as Record<string, unknown>)
      : {};
  const data =
    typeof root.data === 'object' && root.data !== null
      ? (root.data as Record<string, unknown>)
      : root;
  const meta =
    typeof root.meta === 'object' && root.meta !== null
      ? (root.meta as Record<string, unknown>)
      : {};
  const sessionObj =
    typeof data.session === 'object' && data.session !== null
      ? (data.session as Record<string, unknown>)
      : null;
  const actorObj =
    typeof data.actor === 'object' && data.actor !== null
      ? (data.actor as Record<string, unknown>)
      : null;

  const parsedRole = ActorRoleSchema.safeParse(actorObj?.role);
  const parsedMode = ExecutionModeSchema.safeParse(
    data.executionMode ?? sessionObj?.executionMode,
  );

  return {
    ok: true,
    status: response.status,
    authStatus: 'AUTHENTICATED',
    sessionToken,
    sessionId:
      typeof sessionObj?.sessionId === 'string' ? sessionObj.sessionId : null,
    actor: {
      actorId:
        typeof actorObj?.actorId === 'string' ? actorObj.actorId : actorId,
      tenantId:
        typeof actorObj?.tenantId === 'string'
          ? actorObj.tenantId
          : (params.tenantId ?? 'tenant_synth_001'),
      displayName:
        typeof actorObj?.displayName === 'string'
          ? actorObj.displayName
          : undefined,
      role: parsedRole.success ? parsedRole.data : undefined,
      allowedProjectIds: Array.isArray(actorObj?.allowedProjectIds)
        ? actorObj.allowedProjectIds.filter(
            (item): item is string => typeof item === 'string',
          )
        : undefined,
    },
    policyEpoch:
      typeof sessionObj?.policyEpoch === 'number'
        ? sessionObj.policyEpoch
        : typeof meta.policyEpoch === 'number'
          ? meta.policyEpoch
          : 1,
    controlEpoch:
      typeof meta.controlEpoch === 'number'
        ? meta.controlEpoch
        : typeof sessionObj?.controlEpoch === 'number'
          ? sessionObj.controlEpoch
          : 4,
    executionMode: parsedMode.success
      ? parsedMode.data
      : (params.executionMode ?? 'byos_internal_self_use'),
  };
}

export async function signOutMobileSession(params: {
  baseUrl?: string;
  sessionToken: string | null;
  policyEpoch?: number;
  cacheStore?: ScopedCacheStore;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const cache = params.cacheStore ?? defaultScopedCache;
  cache.clearAllOnRevocation('manual_signout');
  if (!params.sessionToken) return;
  await opcorbitMobileFetch('/api/v1/session', z.unknown(), {
    baseUrl: params.baseUrl,
    method: 'DELETE',
    sessionToken: params.sessionToken,
    idempotencyKey: createOperationId('idem_logout'),
    ifMatchVersion: params.policyEpoch ?? 1,
    cacheStore: cache,
    fetchImpl: params.fetchImpl,
  });
}

const SessionTruthEnvelopeSchema = z.object({
  ok: z.literal(true),
  meta: z.object({
    workRev: z.number().int().nonnegative().optional(),
    policyEpoch: z.number().int().nonnegative(),
    controlEpoch: z.number().int().nonnegative(),
    allowedActions: z.array(z.string()).optional(),
  }),
  data: z
    .object({
      actor: z
        .object({
          actorId: z.string().min(1),
          tenantId: z.string().min(1),
          displayName: z.string().optional(),
          role: z.string().optional(),
          allowedProjectIds: z.array(z.string()).optional(),
          active: z.boolean().optional(),
        })
        .optional(),
      session: z
        .object({
          sessionId: z.string().optional(),
          policyEpoch: z.number().int().nonnegative().optional(),
          controlEpoch: z.number().int().nonnegative().optional(),
          executionMode: ExecutionModeSchema.optional(),
        })
        .optional(),
      executionMode: ExecutionModeSchema.optional(),
    })
    .optional(),
});

const DeliverableRecordEnvelopeSchema = z.object({
  record: z.object({
    draftId: z.string().min(3),
    tenantId: z.string().min(1).optional(),
    projectId: z.string().min(3),
    opportunityId: z.string().min(3),
    releaseId: z.string().min(3).optional(),
    version: z.number().int().positive(),
    status: z.string().min(1),
    renderedSha256: z.string().regex(/^[a-f0-9]{64}$/),
    evidenceVersion: z.number().int().positive().optional(),
    policyEpoch: z.number().int().nonnegative(),
    title: z.string().optional(),
  }),
  approvalDecision: z
    .object({
      decisionId: z.string().min(1),
      receiptId: z.string().min(1).nullable().optional(),
    })
    .nullable()
    .optional(),
  controlEpoch: z.number().int().positive().optional(),
  inboxId: z.string().min(1).nullable().optional(),
  inboxSourceVersion: z.number().int().positive().nullable().optional(),
});

const DeliverableSingleResponseSchema = z.object({
  ok: z.literal(true),
  meta: z.object({
    workRev: z.number().int().nonnegative().optional(),
    policyEpoch: z.number().int().nonnegative(),
    controlEpoch: z.number().int().nonnegative(),
    allowedActions: z.array(z.string()).default([]),
  }),
  data: z.object({
    deliverable: DeliverableRecordEnvelopeSchema,
  }),
});

const DeliverablesListResponseSchema = z.object({
  ok: z.literal(true),
  meta: z.object({
    workRev: z.number().int().nonnegative().optional(),
    policyEpoch: z.number().int().nonnegative(),
    controlEpoch: z.number().int().nonnegative(),
    allowedActions: z.array(z.string()).default([]),
  }),
  data: z.object({
    deliverables: z.array(DeliverableRecordEnvelopeSchema),
    authorizedVisibleCount: z.number().int().nonnegative().optional(),
  }),
});

const OpportunitySummarySchema = z.object({
  opportunityId: z.string().min(3),
  tenantId: z.string().min(1).optional(),
  projectId: z.string().min(3),
  evidenceVersion: z.number().int().positive(),
  policyEpoch: z.number().int().nonnegative(),
  controlEpoch: z.number().int().nonnegative().optional(),
  buyerVerified: z.boolean().optional(),
});

const OpportunitySingleResponseSchema = z.object({
  ok: z.literal(true),
  meta: z.object({
    workRev: z.number().int().nonnegative().optional(),
    policyEpoch: z.number().int().nonnegative(),
    controlEpoch: z.number().int().nonnegative(),
    allowedActions: z.array(z.string()).default([]),
  }),
  data: z.object({
    opportunity: OpportunitySummarySchema,
  }),
});

const OpportunitiesListResponseSchema = z.object({
  ok: z.literal(true),
  meta: z.object({
    workRev: z.number().int().nonnegative().optional(),
    policyEpoch: z.number().int().nonnegative(),
    controlEpoch: z.number().int().nonnegative(),
    allowedActions: z.array(z.string()).default([]),
  }),
  data: z.object({
    opportunities: z.array(OpportunitySummarySchema),
    authorizedTotalCount: z.number().int().nonnegative().optional(),
  }),
});

const InboxListResponseSchema = z.object({
  ok: z.literal(true),
  meta: z.object({
    policyEpoch: z.number().int().nonnegative(),
    controlEpoch: z.number().int().nonnegative(),
  }),
  data: z.object({
    items: z.array(
      z.object({
        inboxId: z.string().min(1),
        tenantId: z.string().min(1).optional(),
        projectId: z.string().min(1),
        sourceResourceType: z
          .enum(['opportunity', 'work_item', 'handoff', 'deliverable_draft'])
          .optional(),
        sourceResourceId: z.string().min(1),
        sourceVersion: z.number().int().positive(),
        category: z
          .enum(['approval_required', 'evidence_invalidated', 'handoff_reply'])
          .optional(),
        title: z.string().optional(),
        summary: z.string().optional(),
        isRead: z.boolean(),
        closed: z.boolean(),
        approvalSigned: z.boolean(),
        createdAt: z.string().optional(),
      }),
    ),
    authorizedTotalCount: z.number().int().nonnegative().optional(),
    unreadCount: z.number().int().nonnegative().optional(),
    openCount: z.number().int().nonnegative().optional(),
  }),
});

export interface ServerInboxSyncItem {
  inboxId: string;
  tenantId?: string;
  projectId: string;
  sourceResourceType?: 'opportunity' | 'work_item' | 'handoff' | 'deliverable_draft';
  sourceResourceId: string;
  sourceVersion: number;
  category?: 'approval_required' | 'evidence_invalidated' | 'handoff_reply';
  title?: string;
  summary?: string;
  isRead: boolean;
  closed: boolean;
  approvalSigned: boolean;
  createdAt?: string;
}

export interface ServerDeliverableDiscoveryItem {
  draftId: string;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  releaseId: string;
  version: number;
  status: string;
  title: string;
  renderedSha256: string;
  policyEpoch: number;
  controlEpoch: number;
  approvalReceiptId?: string | null;
  inboxId?: string | null;
  inboxSourceVersion?: number | null;
  updatedAt?: string;
}

export interface MobileRehydrateResult {
  ok: boolean;
  revoked: boolean;
  nextGuardState: OfflineGuardState;
  sessionPolicyEpoch?: number;
  verifiedTargets: VerifiedTargetSnapshot[];
  serverInboxItems?: ServerInboxSyncItem[];
  discoveredDeliverables?: ServerDeliverableDiscoveryItem[];
  allowedProjectIds?: string[];
  lifecycleMessage: string;
  feedbackMessage: string;
}

function isRevocationFetchFailure<T>(res: MobileFetchResult<T>): boolean {
  if (res.ok) return false;
  return (
    res.status === 401 ||
    res.error.clearClientCache ||
    res.error.code === 'UNAUTHENTICATED_CLEAR_SCREEN' ||
    res.error.code === 'CONTROL_EPOCH_STALE'
  );
}

/**
 * R0-03a + P1-4: Authoritative server session + target object re-read.
 * - Attaches Authorization: Bearer <sessionToken>
 * - Step 1: Calls GET /api/v1/session to verify session auth, actor permissions,
 *   policyEpoch, and controlEpoch. NEVER unlocks approvals on session `workRev+1` alone!
 * - Step 2: Re-reads target approval objects (GET /api/v1/deliverables/:id or
 *   GET /api/v1/deliverables, GET /api/v1/opportunities/:id or GET /api/v1/opportunities,
 *   and GET /api/v1/inbox) to verify latest target version, 64-hex renderedSha256,
 *   authorized project scope, allowedActions, policyEpoch, and controlEpoch.
 * - Fails CLOSED whenever any target re-read fails, returns missing/mismatched
 *   digest/epoch/permission, or yields zero verified targets.
 */
export async function rehydrateMobileVersionTruth(params: {
  baseUrl?: string;
  guardState: OfflineGuardState;
  sessionToken: string | null;
  targetDraftIds?: string[];
  targetOpportunityIds?: string[];
  expectedSyncGeneration?: number;
  signal?: AbortSignal;
  cacheStore?: ScopedCacheStore;
  fetchImpl?: typeof fetch;
}): Promise<MobileRehydrateResult> {
  const cache = params.cacheStore ?? defaultScopedCache;
  const syncGeneration =
    params.expectedSyncGeneration ?? params.guardState.syncGeneration;

  if (
    params.guardState.simulatedOffline ||
    !params.guardState.isConnected ||
    !params.guardState.isInternetReachable
  ) {
    const stale = markVersionSyncStaleOffline(params.guardState);
    return {
      ok: false,
      revoked: false,
      nextGuardState: stale,
      verifiedTargets: [],
      lifecycleMessage:
        '离线状态无法重读服务端版本，维持 versionSyncState=stale_offline 硬锁定',
      feedbackMessage: F07_OFFLINE_APPROVAL_REJECTED_TEXT,
    };
  }

  const token = params.sessionToken?.trim();
  if (!token) {
    const stale = markVersionSyncStaleOffline(params.guardState);
    return {
      ok: false,
      revoked: false,
      nextGuardState: stale,
      verifiedTargets: [],
      lifecycleMessage: '缺少有效服务端 Bearer 令牌，保持审批硬锁定',
      feedbackMessage: `${F07_OFFLINE_APPROVAL_REJECTED_TEXT}（未登录认证）`,
    };
  }

  // Step 1: Authoritative session & epoch check (NEVER unlocks approvals by itself!)
  const sessionRes = await opcorbitMobileFetch(
    '/api/v1/session',
    SessionTruthEnvelopeSchema,
    {
      baseUrl: params.baseUrl,
      sessionToken: token,
      signal: params.signal,
      cacheStore: cache,
      fetchImpl: params.fetchImpl,
    },
  );

  if (isRevocationFetchFailure(sessionRes)) {
    return {
      ok: false,
      revoked: true,
      nextGuardState: markVersionSyncStaleOffline(params.guardState),
      verifiedTargets: [],
      lifecycleMessage: '服务端认证失效或纪元过期，已清屏并锁定审批',
      feedbackMessage: '服务端认证已失效，请重新凭服务端凭证登录。',
    };
  }

  if (!sessionRes.ok) {
    const stale = markVersionSyncStaleOffline(params.guardState);
    return {
      ok: false,
      revoked: false,
      nextGuardState: stale,
      verifiedTargets: [],
      lifecycleMessage: `会话纪元重读失败（HTTP ${sessionRes.status}），维持 versionSyncState=stale_offline 硬锁定`,
      feedbackMessage: `${F07_OFFLINE_APPROVAL_REJECTED_TEXT}（会话重读失败）`,
    };
  }

  const sessionPolicyEpoch =
    typeof sessionRes.data.data?.session?.policyEpoch === 'number'
      ? sessionRes.data.data.session.policyEpoch
      : sessionRes.data.meta.policyEpoch;
  const sessionControlEpoch = Math.max(
    sessionRes.data.meta.controlEpoch,
    sessionRes.data.data?.session?.controlEpoch ?? 0,
  );
  const allowedProjectIds = sessionRes.data.data?.actor?.allowedProjectIds;

  // Record session epoch ONLY — approvals MUST stay locked until target objects are re-read!
  const sessionLockedGuard = recordSessionEpochOnly(params.guardState, {
    policyEpoch: sessionPolicyEpoch,
    controlEpoch: sessionControlEpoch,
    expectedSyncGeneration: syncGeneration,
  });

  const verifiedTargets: VerifiedTargetSnapshot[] = [];
  const discoveredDeliverables: ServerDeliverableDiscoveryItem[] = [];
  const seenTargetIds = new Set<string>();
  const nowIso = new Date().toISOString();
  const isProjectAuthorized = (projectId: string): boolean => {
    if (!allowedProjectIds) return true;
    return allowedProjectIds.includes(projectId);
  };

  // Step 2a: Re-read target deliverable drafts (version + renderedSha256 + permissions + epochs)
  const targetDraftIds = (params.targetDraftIds ?? []).filter(
    (id) => id.trim().length >= 3,
  );
  if (targetDraftIds.length > 0) {
    for (const draftId of targetDraftIds) {
      const draftRes = await opcorbitMobileFetch(
        `/api/v1/deliverables/${encodeURIComponent(draftId)}`,
        DeliverableSingleResponseSchema,
        {
          baseUrl: params.baseUrl,
          sessionToken: token,
          signal: params.signal,
          cacheStore: cache,
          fetchImpl: params.fetchImpl,
        },
      );
      if (isRevocationFetchFailure(draftRes)) {
        return {
          ok: false,
          revoked: true,
          nextGuardState: markVersionSyncStaleOffline(sessionLockedGuard),
          sessionPolicyEpoch,
          verifiedTargets: [],
          lifecycleMessage: '重读目标草稿时检测到撤权，已清屏并锁定审批',
          feedbackMessage: '服务端认证或控制纪元已撤销，请重新登录。',
        };
      }
      if (!draftRes.ok) {
        return {
          ok: false,
          revoked: false,
          nextGuardState: sessionLockedGuard,
          sessionPolicyEpoch,
          verifiedTargets: [],
          allowedProjectIds,
          lifecycleMessage: `目标草稿 ${draftId} 重读失败（HTTP ${draftRes.status}），禁止仅凭会话 workRev 解锁审批`,
          feedbackMessage: `${TARGET_REHYDRATE_REQUIRED_BANNER_TEXT}（草稿 ${draftId} HTTP ${draftRes.status}）`,
        };
      }

      const deliv = draftRes.data.data.deliverable;
      const rec = deliv.record;
      if (
        !isProjectAuthorized(rec.projectId) ||
        !isValidSha256Hex(rec.renderedSha256)
      ) {
        return {
          ok: false,
          revoked: false,
          nextGuardState: sessionLockedGuard,
          sessionPolicyEpoch,
          verifiedTargets: [],
          allowedProjectIds,
          lifecycleMessage: `目标草稿 ${draftId} 项目权限或内容哈希校验未通过，保持审批硬锁定`,
          feedbackMessage: TARGET_REHYDRATE_REQUIRED_BANNER_TEXT,
        };
      }

      const effectiveCtrlEpoch = Math.max(
        sessionControlEpoch,
        deliv.controlEpoch ?? draftRes.data.meta.controlEpoch,
      );
      const approvalReceiptId =
        deliv.approvalDecision?.receiptId?.trim() || null;
      seenTargetIds.add(rec.draftId);
      verifiedTargets.push({
        targetId: rec.draftId,
        targetKind: 'deliverable_draft',
        projectId: rec.projectId,
        version: rec.version,
        renderedSha256: rec.renderedSha256,
        policyEpoch: rec.policyEpoch,
        controlEpoch: effectiveCtrlEpoch,
        allowedActions: draftRes.data.meta.allowedActions,
        status: rec.status,
        approvalReceiptId,
        inboxId: deliv.inboxId ?? null,
        inboxSourceVersion: deliv.inboxSourceVersion ?? null,
        verifiedAt: nowIso,
        syncGeneration,
      });
      discoveredDeliverables.push({
        draftId: rec.draftId,
        tenantId: rec.tenantId ?? 'tenant_synth_001',
        projectId: rec.projectId,
        opportunityId: rec.opportunityId,
        releaseId: rec.releaseId ?? '',
        version: rec.version,
        status: rec.status,
        title: `交付件草稿 ${rec.draftId} (v${rec.version})`,
        renderedSha256: rec.renderedSha256,
        policyEpoch: rec.policyEpoch,
        controlEpoch: effectiveCtrlEpoch,
        approvalReceiptId,
        inboxId: deliv.inboxId ?? null,
        inboxSourceVersion: deliv.inboxSourceVersion ?? null,
        updatedAt: nowIso,
      });
    }
  }

  // P1-2: Discover any brand-new deliverable drafts (e.g. newly created from Web) via GET /api/v1/deliverables
  const listRes = await opcorbitMobileFetch(
    '/api/v1/deliverables',
    DeliverablesListResponseSchema,
    {
      baseUrl: params.baseUrl,
      sessionToken: token,
      signal: params.signal,
      cacheStore: cache,
      fetchImpl: params.fetchImpl,
    },
  );
  if (isRevocationFetchFailure(listRes)) {
    return {
      ok: false,
      revoked: true,
      nextGuardState: markVersionSyncStaleOffline(sessionLockedGuard),
      sessionPolicyEpoch,
      verifiedTargets: [],
      lifecycleMessage: '重读交付件列表时检测到撤权，已清屏并锁定审批',
      feedbackMessage: '服务端认证或控制纪元已撤销，请重新登录。',
    };
  }
  if (listRes.ok) {
    for (const item of listRes.data.data.deliverables) {
      const rec = item.record;
      if (
        !isProjectAuthorized(rec.projectId) ||
        !isValidSha256Hex(rec.renderedSha256)
      ) {
        continue;
      }
      // Codex P1-06: Use per-draft exact opportunity partition controlEpoch (NOT just tenant wildcard!)
      const effectiveCtrlEpoch = Math.max(
        sessionControlEpoch,
        item.controlEpoch ?? listRes.data.meta.controlEpoch,
      );
      const approvalReceiptId =
        item.approvalDecision?.receiptId?.trim() || null;
      if (!seenTargetIds.has(rec.draftId)) {
        seenTargetIds.add(rec.draftId);
        const derivedActions =
          rec.status === 'draft_pending_review'
            ? ['return_for_revision', 'approve_internal_only']
            : rec.status === 'returned_for_revision'
              ? ['redraft_deliverable_version']
              : rec.status === 'approved_internal_only'
                ? ['download_artifact', 'verify_reopen']
                : ['reverify_opportunity_03'];
        verifiedTargets.push({
          targetId: rec.draftId,
          targetKind: 'deliverable_draft',
          projectId: rec.projectId,
          version: rec.version,
          renderedSha256: rec.renderedSha256,
          policyEpoch: rec.policyEpoch,
          controlEpoch: effectiveCtrlEpoch,
          allowedActions: derivedActions,
          status: rec.status,
          approvalReceiptId,
          inboxId: item.inboxId ?? null,
          inboxSourceVersion: item.inboxSourceVersion ?? null,
          verifiedAt: nowIso,
          syncGeneration,
        });
        discoveredDeliverables.push({
          draftId: rec.draftId,
          tenantId: rec.tenantId ?? 'tenant_synth_001',
          projectId: rec.projectId,
          opportunityId: rec.opportunityId,
          releaseId: rec.releaseId ?? '',
          version: rec.version,
          status: rec.status,
          title: `交付件草稿 ${rec.draftId} (v${rec.version})`,
          renderedSha256: rec.renderedSha256,
          policyEpoch: rec.policyEpoch,
          controlEpoch: effectiveCtrlEpoch,
          approvalReceiptId,
          inboxId: item.inboxId ?? null,
          inboxSourceVersion: item.inboxSourceVersion ?? null,
          updatedAt: nowIso,
        });
      }
    }
  }

  // Step 2b: Re-read target opportunities (version + permissions + epochs)
  const targetOpportunityIds = (params.targetOpportunityIds ?? []).filter(
    (id) => id.trim().length >= 3,
  );
  if (targetOpportunityIds.length > 0) {
    for (const oppId of targetOpportunityIds) {
      const oppRes = await opcorbitMobileFetch(
        `/api/v1/opportunities/${encodeURIComponent(oppId)}`,
        OpportunitySingleResponseSchema,
        {
          baseUrl: params.baseUrl,
          sessionToken: token,
          signal: params.signal,
          cacheStore: cache,
          fetchImpl: params.fetchImpl,
        },
      );
      if (isRevocationFetchFailure(oppRes)) {
        return {
          ok: false,
          revoked: true,
          nextGuardState: markVersionSyncStaleOffline(sessionLockedGuard),
          sessionPolicyEpoch,
          verifiedTargets: [],
          lifecycleMessage: '重读商机对象时检测到撤权，已清屏并锁定审批',
          feedbackMessage: '服务端认证或控制纪元已撤销，请重新登录。',
        };
      }
      if (!oppRes.ok) {
        return {
          ok: false,
          revoked: false,
          nextGuardState: sessionLockedGuard,
          sessionPolicyEpoch,
          verifiedTargets: [],
          allowedProjectIds,
          lifecycleMessage: `目标商机 ${oppId} 重读失败（HTTP ${oppRes.status}），保持审批硬锁定`,
          feedbackMessage: `${TARGET_REHYDRATE_REQUIRED_BANNER_TEXT}（商机 ${oppId} HTTP ${oppRes.status}）`,
        };
      }
      const opp = oppRes.data.data.opportunity;
      if (!isProjectAuthorized(opp.projectId)) {
        return {
          ok: false,
          revoked: false,
          nextGuardState: sessionLockedGuard,
          sessionPolicyEpoch,
          verifiedTargets: [],
          allowedProjectIds,
          lifecycleMessage: `目标商机 ${oppId} 不在当前账号授权项目内，保持审批硬锁定`,
          feedbackMessage: TARGET_REHYDRATE_REQUIRED_BANNER_TEXT,
        };
      }
      verifiedTargets.push({
        targetId: opp.opportunityId,
        targetKind: 'opportunity',
        projectId: opp.projectId,
        version: opp.evidenceVersion,
        renderedSha256: null,
        policyEpoch: opp.policyEpoch,
        controlEpoch: Math.max(
          sessionControlEpoch,
          oppRes.data.meta.controlEpoch,
          opp.controlEpoch ?? 0,
        ),
        allowedActions: oppRes.data.meta.allowedActions,
        status: opp.buyerVerified ? 'buyer_verified' : 'pending_buyer_signoff',
        verifiedAt: nowIso,
        syncGeneration,
      });
    }
  } else if (verifiedTargets.length === 0) {
    const oppListRes = await opcorbitMobileFetch(
      '/api/v1/opportunities',
      OpportunitiesListResponseSchema,
      {
        baseUrl: params.baseUrl,
        sessionToken: token,
        signal: params.signal,
        cacheStore: cache,
        fetchImpl: params.fetchImpl,
      },
    );
    if (isRevocationFetchFailure(oppListRes)) {
      return {
        ok: false,
        revoked: true,
        nextGuardState: markVersionSyncStaleOffline(sessionLockedGuard),
        sessionPolicyEpoch,
        verifiedTargets: [],
        lifecycleMessage: '重读商机列表时检测到撤权，已清屏并锁定审批',
        feedbackMessage: '服务端认证或控制纪元已撤销，请重新登录。',
      };
    }
    if (oppListRes.ok) {
      for (const opp of oppListRes.data.data.opportunities) {
        if (!isProjectAuthorized(opp.projectId)) continue;
        verifiedTargets.push({
          targetId: opp.opportunityId,
          targetKind: 'opportunity',
          projectId: opp.projectId,
          version: opp.evidenceVersion,
          renderedSha256: null,
          policyEpoch: opp.policyEpoch,
          controlEpoch: Math.max(
            sessionControlEpoch,
            oppListRes.data.meta.controlEpoch,
            opp.controlEpoch ?? 0,
          ),
          allowedActions: oppListRes.data.meta.allowedActions,
          status: opp.buyerVerified ? 'buyer_verified' : 'pending_buyer_signoff',
          verifiedAt: nowIso,
          syncGeneration,
        });
      }
    }
  }

  // Step 2c: Re-read authorized inbox projection (optional, fail-closed on 401)
  let serverInboxItems: ServerInboxSyncItem[] | undefined;
  const inboxRes = await opcorbitMobileFetch(
    '/api/v1/inbox',
    InboxListResponseSchema,
    {
      baseUrl: params.baseUrl,
      sessionToken: token,
      signal: params.signal,
      cacheStore: cache,
      fetchImpl: params.fetchImpl,
    },
  );
  if (isRevocationFetchFailure(inboxRes)) {
    return {
      ok: false,
      revoked: true,
      nextGuardState: markVersionSyncStaleOffline(sessionLockedGuard),
      sessionPolicyEpoch,
      verifiedTargets: [],
      lifecycleMessage: '重读收件箱时检测到撤权，已清屏并锁定审批',
      feedbackMessage: '服务端认证或控制纪元已撤销，请重新登录。',
    };
  }
  if (inboxRes.ok) {
    serverInboxItems = inboxRes.data.data.items;
  }

  // R0-03a Fail-Closed Invariant: NEVER unlock without at least one verified target object!
  if (verifiedTargets.length === 0) {
    return {
      ok: false,
      revoked: false,
      nextGuardState: sessionLockedGuard,
      sessionPolicyEpoch,
      verifiedTargets: [],
      serverInboxItems,
      allowedProjectIds,
      lifecycleMessage:
        '仅完成会话重读，未获取目标草稿/商机的版本、哈希与权限快照，审批保持硬锁定',
      feedbackMessage: TARGET_REHYDRATE_REQUIRED_BANNER_TEXT,
    };
  }

  const maxTargetVersion = verifiedTargets.reduce(
    (max, item) => Math.max(max, item.version),
    1,
  );
  const maxControlEpoch = verifiedTargets.reduce(
    (max, item) => Math.max(max, item.controlEpoch),
    sessionControlEpoch,
  );
  const maxPolicyEpoch = verifiedTargets.reduce(
    (max, item) => Math.max(max, item.policyEpoch),
    sessionPolicyEpoch,
  );

  const synced = completeServerRehydrate(sessionLockedGuard, {
    version: maxTargetVersion,
    policyEpoch: maxPolicyEpoch,
    controlEpoch: maxControlEpoch,
    syncedAt: nowIso,
    expectedSyncGeneration: syncGeneration,
    verifiedTargets,
  });

  if (synced.requiresServerRehydrate || !synced.targetSnapshotVerified) {
    return {
      ok: false,
      revoked: false,
      nextGuardState: synced,
      sessionPolicyEpoch,
      verifiedTargets: [],
      serverInboxItems,
      allowedProjectIds,
      lifecycleMessage:
        '重读期间状态已变更（断网/切后台/切账号），丢弃过时结果并保持审批硬锁定',
      feedbackMessage: TARGET_REHYDRATE_REQUIRED_BANNER_TEXT,
    };
  }

  return {
    ok: true,
    revoked: false,
    nextGuardState: synced,
    sessionPolicyEpoch,
    verifiedTargets,
    serverInboxItems,
    discoveredDeliverables,
    allowedProjectIds,
    lifecycleMessage: `已完成目标重读（${verifiedTargets.length} 项 · v${synced.lastServerVersion} · policyEpoch=${synced.lastPolicyEpoch} · controlEpoch=${synced.lastControlEpoch}）`,
    feedbackMessage: `已从服务端重读目标版本 v${synced.lastServerVersion}、摘要与权限，审批闸口已解锁。`,
  };
}
