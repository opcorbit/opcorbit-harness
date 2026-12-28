import { z } from 'zod';
import {
  F07_OFFLINE_APPROVAL_REJECTED_TEXT,
  OFFLINE_APPROVAL_BANNER_TEXT,
  completeServerRehydrate,
  evaluateOfflineGuard,
  markVersionSyncStaleOffline,
  type GuardedActionKind,
  type OfflineGuardState,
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
 * - Immediately calls cache.clearAllOnRevocation() on 401, clearClientCache=true, or CONTROL_EPOCH_STALE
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

  // F07 Hard Guard: block approval/release/submit before any network call when offline or un-rehydrated
  if (options.guardedAction && options.offlineGuardState) {
    const decision = evaluateOfflineGuard(
      options.offlineGuardState,
      options.guardedAction,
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

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchFn(`${baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body:
        options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch {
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

  if (response.status === 401) {
    cache.clearAllOnRevocation('http_401_unauthenticated');
  }

  let payload: unknown = null;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    payload = null;
  }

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
        parsedErr.data.clearClientCache ||
        parsedErr.data.code === 'UNAUTHENTICATED_CLEAR_SCREEN' ||
        parsedErr.data.code === 'CONTROL_EPOCH_STALE'
      ) {
        cache.clearAllOnRevocation(parsedErr.data.code);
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

const SessionEnvelopeFallbackSchema = z.object({
  ok: z.literal(true),
  meta: z.object({
    workRev: z.number().int().nonnegative().optional(),
    policyEpoch: z.number().int().nonnegative(),
    controlEpoch: z.number().int().nonnegative(),
  }),
  data: z
    .object({
      session: z
        .object({
          policyEpoch: z.number().int().nonnegative().optional(),
        })
        .optional(),
    })
    .optional(),
});

export interface MobileRehydrateResult {
  ok: boolean;
  revoked: boolean;
  nextGuardState: OfflineGuardState;
  sessionPolicyEpoch?: number;
  lifecycleMessage: string;
  feedbackMessage: string;
}

/**
 * P1-4: Authoritative server version & controlEpoch re-read.
 * - Attaches Authorization: Bearer <sessionToken>
 * - When backend refresh fails, explicitly marks `versionSyncState: 'stale_offline'`
 *   and keeps ALL approval actions hard-locked (NEVER fabricates authoritative version!).
 */
export async function rehydrateMobileVersionTruth(params: {
  baseUrl?: string;
  guardState: OfflineGuardState;
  sessionToken: string | null;
  cacheStore?: ScopedCacheStore;
  fetchImpl?: typeof fetch;
}): Promise<MobileRehydrateResult> {
  const cache = params.cacheStore ?? defaultScopedCache;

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
      lifecycleMessage: '离线状态无法重读服务端版本，维持 versionSyncState=stale_offline 硬锁定',
      feedbackMessage: F07_OFFLINE_APPROVAL_REJECTED_TEXT,
    };
  }

  const epochRes = await opcorbitMobileFetch(
    '/api/v1/session/epoch',
    ServerVersionTruthSchema,
    {
      baseUrl: params.baseUrl,
      sessionToken: params.sessionToken,
      cacheStore: cache,
      fetchImpl: params.fetchImpl,
    },
  );

  if (epochRes.ok) {
    if (epochRes.data.revoked) {
      cache.clearAllOnRevocation('server_epoch_revoked');
      return {
        ok: false,
        revoked: true,
        nextGuardState: markVersionSyncStaleOffline(params.guardState),
        lifecycleMessage: '服务端返回撤权标志，已清空缓存并锁定审批',
        feedbackMessage: '会话或控制纪元已撤销，请重新登录验证。',
      };
    }
    const synced = completeServerRehydrate(params.guardState, {
      version: epochRes.data.version,
      controlEpoch: epochRes.data.controlEpoch,
      syncedAt: epochRes.data.syncedAt,
    });
    return {
      ok: true,
      revoked: false,
      nextGuardState: synced,
      lifecycleMessage: `已重读服务端权威版本 v${epochRes.data.version} · controlEpoch=${epochRes.data.controlEpoch}`,
      feedbackMessage: `已按服务端当前版本 v${epochRes.data.version} 重读，审批闸口已恢复可用。`,
    };
  }

  if (
    epochRes.status === 401 ||
    epochRes.error.clearClientCache ||
    epochRes.error.code === 'UNAUTHENTICATED_CLEAR_SCREEN' ||
    epochRes.error.code === 'CONTROL_EPOCH_STALE'
  ) {
    return {
      ok: false,
      revoked: true,
      nextGuardState: markVersionSyncStaleOffline(params.guardState),
      lifecycleMessage: '服务端认证失效或纪元过期，已清屏并锁定审批',
      feedbackMessage: '服务端认证已失效，请重新凭服务端凭证登录。',
    };
  }

  // Fallback to GET /api/v1/session if /api/v1/session/epoch returns 404 on backend
  if (epochRes.status === 404) {
    const sessionRes = await opcorbitMobileFetch(
      '/api/v1/session',
      SessionEnvelopeFallbackSchema,
      {
        baseUrl: params.baseUrl,
        sessionToken: params.sessionToken,
        cacheStore: cache,
        fetchImpl: params.fetchImpl,
      },
    );
    if (sessionRes.ok) {
      const nextVersion = Math.max(
        params.guardState.lastServerVersion,
        (sessionRes.data.meta.workRev ?? 0) + 1,
      );
      const synced = completeServerRehydrate(params.guardState, {
        version: nextVersion,
        controlEpoch: sessionRes.data.meta.controlEpoch,
        syncedAt: new Date().toISOString(),
      });
      const resolvedSessionPolicyEpoch =
        typeof sessionRes.data.data?.session?.policyEpoch === 'number'
          ? sessionRes.data.data.session.policyEpoch
          : sessionRes.data.meta.policyEpoch;
      return {
        ok: true,
        revoked: false,
        nextGuardState: synced,
        sessionPolicyEpoch: resolvedSessionPolicyEpoch,
        lifecycleMessage: `已通过 GET /api/v1/session 重读权威版本 v${synced.lastServerVersion} · controlEpoch=${synced.lastControlEpoch}`,
        feedbackMessage: `已按服务端当前版本 v${synced.lastServerVersion} 重读，审批闸口已恢复可用。`,
      };
    }
    if (sessionRes.status === 401 || sessionRes.error.clearClientCache) {
      return {
        ok: false,
        revoked: true,
        nextGuardState: markVersionSyncStaleOffline(params.guardState),
        lifecycleMessage: '服务端认证失效，已清屏并锁定审批',
        feedbackMessage: '服务端认证已失效，请重新凭服务端凭证登录。',
      };
    }
  }

  // P1-4 Fail-closed: NEVER treat local synthetic cached version as authoritative!
  const stale = markVersionSyncStaleOffline(params.guardState);
  return {
    ok: false,
    revoked: false,
    nextGuardState: stale,
    lifecycleMessage: `远端版本重读失败（HTTP ${epochRes.status}），已标记 versionSyncState=stale_offline 并保持审批硬锁定`,
    feedbackMessage: `${F07_OFFLINE_APPROVAL_REJECTED_TEXT}（服务端重读失败，已标记 stale_offline）`,
  };
}
