import type { ExecutionMode } from '../data/syntheticFixtures';
import {
  computeSha256Hex,
  normalizeSecurityError,
  reopenAndVerifyArtifact,
  validateBackendUrl,
  type VerifiedReopenReceipt,
} from './tauriBridge';

/**
 * Exact fail-closed error alert surfaced when POST /control/v1/revoke
 * cannot reach the control plane or returns non-2xx (P0-A).
 */
export const DESKTOP_REVOKE_ERROR_ALERT =
  '撤权控制面不可达或拒绝 — 未生效' as const;

export type DesktopAuthStatus =
  | 'AUTHENTICATED'
  | 'UNAUTHENTICATED'
  | 'OFFLINE_UNAUTHENTICATED';

export interface DesktopAuthenticatedActor {
  actorId: string;
  tenantId: string;
  displayName?: string;
  role?: string;
  allowedProjectIds?: string[];
}

export interface DesktopSessionState {
  status: DesktopAuthStatus;
  /** Strictly in-memory HMAC-signed session token; NEVER persisted to storage/disk. */
  sessionToken: string | null;
  /** P0-5: Exact normalized backend origin that issued sessionToken. */
  origin: string | null;
  sessionId: string | null;
  actor: DesktopAuthenticatedActor | null;
  policyEpoch: number;
  controlEpoch: number;
  executionMode: ExecutionMode;
  authenticatedAt: string | null;
  errorMessage: string | null;
}

export function createInitialDesktopSessionState(
  executionMode: ExecutionMode = 'byos_internal_self_use',
  policyEpoch = 2,
  controlEpoch = 2,
): DesktopSessionState {
  return {
    status: 'UNAUTHENTICATED',
    sessionToken: null,
    origin: null,
    sessionId: null,
    actor: null,
    policyEpoch,
    controlEpoch,
    executionMode,
    authenticatedAt: null,
    errorMessage: null,
  };
}

export function createDesktopCommandId(prefix = 'cmd_desk'): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 12);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

/**
 * Extracts a server-issued HMAC-signed session token from a POST /api/v1/session response.
 * Returns null if missing; NEVER fabricates a local token.
 */
export function extractSignedSessionToken(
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

function readErrorMessage(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null) {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.message === 'string' && obj.message.trim().length > 0) {
      return obj.message.trim();
    }
    if (
      typeof obj.error === 'object' &&
      obj.error !== null &&
      typeof (obj.error as Record<string, unknown>).message === 'string'
    ) {
      return String((obj.error as Record<string, unknown>).message).trim();
    }
  }
  return fallback;
}

export interface DesktopAuthorizedFetchOptions {
  serverUrl: string;
  path: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  sessionToken?: string | null;
  /** P0-5: If supplied alongside sessionToken, must match normalized serverUrl origin or request fails closed before fetch. */
  sessionOrigin?: string | null;
  body?: unknown;
  idempotencyKey?: string;
  ifMatchVersion?: number;
  operationId?: string;
  /** P0-1: Read-only idempotency replay guard (0 new execution when server has no cached record). */
  replayOnly?: boolean;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export type DesktopAuthorizedFetchResult =
  | { ok: true; status: number; payload: unknown; headers: Headers }
  | {
      ok: false;
      status: number;
      unreachable: boolean;
      message: string;
      payload: unknown;
      clearClientCache: boolean;
      errorReasonHeader?: string | null;
      executionOutcome?: 'not_executed' | 'failed' | 'unknown' | null;
    };

/**
 * Authorized Desktop HTTP client:
 * - Validates serverUrl against F05 loopback/LAN allowlist
 * - Sends Authorization: Bearer <sessionToken> when authenticated
 * - Strictly NEVER sends x-opcorbit-actor header
 */
export async function desktopAuthorizedFetch(
  options: DesktopAuthorizedFetchOptions,
): Promise<DesktopAuthorizedFetchResult> {
  if (!options.path.startsWith('/')) {
    return {
      ok: false,
      status: 0,
      unreachable: true,
      message: `API 路径必须以 / 开头：${options.path}`,
      payload: null,
      clearClientCache: false,
    };
  }

  const validation = validateBackendUrl(options.serverUrl);
  if (!validation.ok) {
    return {
      ok: false,
      status: 0,
      unreachable: true,
      message: validation.reason,
      payload: null,
      clearClientCache: false,
    };
  }

  // P0-5 + E04: Inseparable (sessionToken, sessionOrigin) binding — NEVER send Bearer when sessionOrigin is missing or mismatched!
  if (options.sessionToken && options.sessionToken.trim().length > 0) {
    const originCheck = options.sessionOrigin
      ? validateBackendUrl(options.sessionOrigin)
      : null;
    if (
      !originCheck ||
      !originCheck.ok ||
      originCheck.normalized !== validation.normalized
    ) {
      return {
        ok: false,
        status: 401,
        unreachable: false,
        message:
          '缺少或跨源的会话签发源（sessionOrigin），已按 Fail-Closed 拦截携带 Bearer 令牌',
        payload: null,
        clearClientCache: true,
      };
    }
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Requested-With': 'OpcOrbit-Desktop-Tauri',
    'X-Client-Device-Type': 'desktop_tauri',
  };

  if (options.sessionToken && options.sessionToken.trim().length > 0) {
    headers.Authorization = `Bearer ${options.sessionToken.trim()}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }
  if (options.ifMatchVersion !== undefined) {
    headers['If-Match'] = `"v${options.ifMatchVersion}"`;
  }
  if (options.operationId) {
    headers['X-Operation-Id'] = options.operationId;
  }
  if (options.replayOnly) {
    headers['X-Idempotency-Replay-Only'] = '1';
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 5000;
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (options.abortSignal) {
    if (options.abortSignal.aborted) {
      controller.abort();
    } else {
      options.abortSignal.addEventListener('abort', onExternalAbort, {
        once: true,
      });
    }
  }

  let response: Response;
  let payload: unknown = null;
  let rawBodyText = '';
  try {
    response = await fetchFn(`${validation.normalized}${options.path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    globalThis.clearTimeout(timer);
    options.abortSignal?.removeEventListener('abort', onExternalAbort);
    return {
      ok: false,
      status: 503,
      unreachable: true,
      message:
        err instanceof Error && err.name === 'AbortError'
          ? timedOut
            ? `请求超时（${timeoutMs}ms）：${validation.normalized}${options.path}`
            : `请求已中止：${validation.normalized}${options.path}`
          : `服务端或控制面不可达：${validation.normalized}${options.path}`,
      payload: null,
      clearClientCache: false,
      executionOutcome: 'unknown',
    };
  }

  const errorReasonHeader = response.headers.get('x-opcorbit-error-reason');
  const outcomeHeaderRaw = response.headers
    .get('x-opcorbit-execution-outcome')
    ?.trim();
  const outcomeFromHeader =
    outcomeHeaderRaw === 'not_executed' ||
    outcomeHeaderRaw === 'failed' ||
    outcomeHeaderRaw === 'unknown'
      ? outcomeHeaderRaw
      : null;

  try {
    // P2-6 + P1-4: Keep timeout + abortSignal active through FULL response body read,
    // while preserving already-received HTTP 401/404 status headers even if body stream breaks!
    rawBodyText = await response.text();
  } catch (err) {
    if (response.status === 401) {
      return {
        ok: false,
        status: 401,
        unreachable: false,
        message: '会话认证已失效（HTTP 401，响应体读取中断），已强制清屏并退出认证态',
        payload: null,
        clearClientCache: true,
        errorReasonHeader,
        executionOutcome: 'not_executed',
      };
    }
    if (response.status === 404) {
      return {
        ok: false,
        status: 404,
        unreachable: false,
        message: '绑定资源无权访问或不存在（HTTP 404，响应体读取中断），已强制清屏',
        payload: null,
        clearClientCache: false,
        errorReasonHeader,
        executionOutcome: 'not_executed',
      };
    }
    if (response.status >= 200 && response.status < 300) {
      return {
        ok: false,
        status: 503,
        unreachable: true,
        message:
          err instanceof Error && err.name === 'AbortError'
            ? timedOut
              ? `响应体读取超时（${timeoutMs}ms，结果未知）：${validation.normalized}${options.path}`
              : `响应体读取中止（结果未知）：${validation.normalized}${options.path}`
            : `已收到成功响应头但响应体断流（结果未知）：${validation.normalized}${options.path}`,
        payload: null,
        clearClientCache: false,
        errorReasonHeader,
        executionOutcome: 'unknown',
      };
    }
    return {
      ok: false,
      status: response.status,
      unreachable: response.status >= 500,
      message: `服务端返回 HTTP ${response.status}（响应体读取中断）`,
      payload: null,
      clearClientCache: false,
      errorReasonHeader,
      executionOutcome:
        outcomeFromHeader ?? (response.status >= 500 ? 'unknown' : null),
    };
  } finally {
    globalThis.clearTimeout(timer);
    options.abortSignal?.removeEventListener('abort', onExternalAbort);
  }

  if (rawBodyText.trim().length > 0) {
    try {
      payload = JSON.parse(rawBodyText) as unknown;
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const payloadObj =
      typeof payload === 'object' && payload !== null
        ? (payload as Record<string, unknown>)
        : null;
    const clearClientCache =
      response.status === 401 || payloadObj?.clearClientCache === true;
    const payloadOutcomeRaw = payloadObj?.executionOutcome;
    const executionOutcome: 'not_executed' | 'failed' | 'unknown' | null =
      payloadOutcomeRaw === 'not_executed' ||
      payloadOutcomeRaw === 'failed' ||
      payloadOutcomeRaw === 'unknown'
        ? payloadOutcomeRaw
        : outcomeFromHeader;

    // P1-5: NEVER treat an arbitrary JSON 503 (e.g. BYOS_EXECUTION_TIMEOUT or post-exec audit failure)
    // as a known zero-execution rejection! Only proven pre-execution admission blocks count as not_executed.
    const KNOWN_PRE_EXECUTION_503_REASONS = new Set([
      'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
      'AGY_STRICT_SANDBOX_DISABLED',
      'LOOPBACK_BIND_PROOF_REQUIRED',
      'AUDIT_PERSISTENCE_UNAVAILABLE',
    ]);
    const isExplicitPreExec503 =
      response.status === 503 &&
      (executionOutcome === 'not_executed' ||
        (executionOutcome === null &&
          errorReasonHeader !== null &&
          KNOWN_PRE_EXECUTION_503_REASONS.has(errorReasonHeader)));
    const unreachable =
      response.status === 502 ||
      response.status === 504 ||
      (response.status === 503 && !isExplicitPreExec503);

    return {
      ok: false,
      status: response.status,
      unreachable,
      message: readErrorMessage(
        payload,
        `服务端返回 HTTP ${response.status}`,
      ),
      payload,
      clearClientCache,
      errorReasonHeader,
      executionOutcome:
        executionOutcome ??
        (isExplicitPreExec503
          ? 'not_executed'
          : response.status >= 500
            ? 'unknown'
            : null),
    };
  }

  return {
    ok: true,
    status: response.status,
    payload,
    headers: response.headers,
  };
}

export interface DesktopSignInParams {
  serverUrl: string;
  actorId: string;
  tenantId?: string;
  passcode?: string;
  authToken?: string;
  executionMode?: ExecutionMode;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export type DesktopSignInResult =
  | {
      ok: true;
      status: number;
      session: DesktopSessionState;
      /** Authoritative executionMode explicitly returned by server; null if omitted/invalid (never client-defaulted). */
      serverReturnedExecutionMode: ExecutionMode | null;
    }
  | {
      ok: false;
      status: number;
      authStatus: 'UNAUTHENTICATED' | 'OFFLINE_UNAUTHENTICATED';
      errorMessage: string;
    };

/**
 * P1-2: Real credential sign-in calling POST <serverUrl>/api/v1/session.
 * Stores returned HMAC-signed sessionToken in memory ONLY.
 * Never fabricates a local authenticated session when server is unreachable or rejects credentials.
 */
export async function signInDesktopSession(
  params: DesktopSignInParams,
): Promise<DesktopSignInResult> {
  const actorId = params.actorId.trim();
  const passcode = params.passcode?.trim();
  const authToken = params.authToken?.trim();

  if (actorId.length < 3) {
    return {
      ok: false,
      status: 422,
      authStatus: 'UNAUTHENTICATED',
      errorMessage: '请输入有效的身份 ID（至少 3 个字符）',
    };
  }
  if (!passcode && !authToken) {
    return {
      ok: false,
      status: 401,
      authStatus: 'UNAUTHENTICATED',
      errorMessage: '必须提供服务端可验证凭证（口令或签名认证令牌），禁止仅凭身份 ID 登录',
    };
  }

  const body: Record<string, unknown> = {
    action: 'login',
    actorId,
    deviceType: 'desktop_tauri',
  };
  if (params.tenantId) body.tenantId = params.tenantId;
  if (passcode) body.passcode = passcode;
  if (authToken) body.authToken = authToken;
  if (params.executionMode) body.executionMode = params.executionMode;

  const urlCheck = validateBackendUrl(params.serverUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      status: 0,
      authStatus: 'OFFLINE_UNAUTHENTICATED',
      errorMessage: urlCheck.reason,
    };
  }

  const res = await desktopAuthorizedFetch({
    serverUrl: urlCheck.normalized,
    path: '/api/v1/session',
    method: 'POST',
    body,
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });

  if (!res.ok) {
    const authStatus = res.unreachable
      ? 'OFFLINE_UNAUTHENTICATED'
      : 'UNAUTHENTICATED';
    return {
      ok: false,
      status: res.status,
      authStatus,
      errorMessage: res.unreachable
        ? `OFFLINE_UNAUTHENTICATED：无法连接服务端认证接口（${res.message}）`
        : `服务端认证被拒绝（HTTP ${res.status}）：${res.message}`,
    };
  }

  const signedToken = extractSignedSessionToken(res.payload, res.headers);
  if (!signedToken) {
    return {
      ok: false,
      status: res.status,
      authStatus: 'UNAUTHENTICATED',
      errorMessage:
        '服务端未返回 HMAC 签名 sessionToken，按 fail-closed 原则拒绝进入已认证状态',
    };
  }

  const root =
    typeof res.payload === 'object' && res.payload !== null
      ? (res.payload as Record<string, unknown>)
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

  const policyEpoch =
    typeof meta.policyEpoch === 'number'
      ? meta.policyEpoch
      : typeof sessionObj?.policyEpoch === 'number'
        ? sessionObj.policyEpoch
        : 2;
  const controlEpoch =
    typeof meta.controlEpoch === 'number'
      ? meta.controlEpoch
      : typeof sessionObj?.controlEpoch === 'number'
        ? sessionObj.controlEpoch
        : 2;

  const executionModeRaw = data.executionMode ?? sessionObj?.executionMode;
  const serverReturnedExecutionMode: ExecutionMode | null =
    executionModeRaw === 'byok' ||
    executionModeRaw === 'n1x_vllm' ||
    executionModeRaw === 'byos_internal_self_use'
      ? executionModeRaw
      : null;
  // P1-02b: NEVER silently fall back to caller-requested params.executionMode when server omits/corrupts executionMode!
  const executionMode: ExecutionMode =
    serverReturnedExecutionMode ?? 'byos_internal_self_use';

  return {
    ok: true,
    status: res.status,
    serverReturnedExecutionMode,
    session: {
      status: 'AUTHENTICATED',
      sessionToken: signedToken,
      origin: urlCheck.normalized,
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
        role: typeof actorObj?.role === 'string' ? actorObj.role : undefined,
        allowedProjectIds: Array.isArray(actorObj?.allowedProjectIds)
          ? actorObj.allowedProjectIds.filter(
              (v): v is string => typeof v === 'string',
            )
          : undefined,
      },
      policyEpoch,
      controlEpoch,
      executionMode,
      authenticatedAt: new Date().toISOString(),
      errorMessage: null,
    },
  };
}

export async function signOutDesktopSession(params: {
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  policyEpoch?: number;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  if (!params.sessionToken) return;
  await desktopAuthorizedFetch({
    serverUrl: params.serverUrl,
    path: '/api/v1/session',
    method: 'DELETE',
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    idempotencyKey: createDesktopCommandId('idem_logout'),
    ifMatchVersion: params.policyEpoch ?? 1,
    fetchImpl: params.fetchImpl,
  });
}

export async function switchDesktopExecutionMode(params: {
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  executionMode: ExecutionMode;
  policyEpoch?: number;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DesktopAuthorizedFetchResult> {
  if (!params.sessionToken) {
    return {
      ok: false,
      status: 401,
      unreachable: false,
      message: '未完成服务端认证，无法提交运行路径再授权切换',
      payload: null,
      clearClientCache: true,
    };
  }
  return desktopAuthorizedFetch({
    serverUrl: params.serverUrl,
    path: '/api/v1/session',
    method: 'POST',
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    idempotencyKey: createDesktopCommandId('idem_mode_switch'),
    ifMatchVersion: params.policyEpoch ?? 1,
    body: {
      action: 'switch_execution_mode',
      executionMode: params.executionMode,
      reauthConfirmed: true,
    },
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });
}

export type DesktopSessionSnapshotResult =
  | {
      ok: true;
      status: number;
      executionMode: ExecutionMode;
      policyEpoch: number;
      controlEpoch: number;
      sessionId: string | null;
    }
  | {
      ok: false;
      status: number;
      clearClientCache: boolean;
      message: string;
    };

/**
 * Authoritative read-only session readback (`GET /api/v1/session`) used to adjudicate
 * split-brain risk whenever a channel switch POST outcome is unknown or requires verification.
 */
export async function fetchDesktopSessionSnapshot(params: {
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<DesktopSessionSnapshotResult> {
  if (!params.sessionToken) {
    return {
      ok: false,
      status: 401,
      clearClientCache: true,
      message: '缺少有效会话令牌，无法回读控制面会话状态',
    };
  }
  const res = await desktopAuthorizedFetch({
    serverUrl: params.serverUrl,
    path: '/api/v1/session',
    method: 'GET',
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    abortSignal: params.abortSignal,
    timeoutMs: params.timeoutMs ?? 5000,
    fetchImpl: params.fetchImpl,
  });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      clearClientCache: res.clearClientCache,
      message: res.message,
    };
  }
  const root =
    typeof res.payload === 'object' && res.payload !== null
      ? (res.payload as Record<string, unknown>)
      : null;
  const data =
    root?.ok === true && typeof root.data === 'object' && root.data !== null
      ? (root.data as Record<string, unknown>)
      : null;
  const meta =
    root?.ok === true && typeof root.meta === 'object' && root.meta !== null
      ? (root.meta as Record<string, unknown>)
      : null;
  const sessionObj =
    data && typeof data.session === 'object' && data.session !== null
      ? (data.session as Record<string, unknown>)
      : null;
  const rawMode = data?.executionMode ?? sessionObj?.executionMode;
  if (
    rawMode !== 'byos_internal_self_use' &&
    rawMode !== 'byok' &&
    rawMode !== 'n1x_vllm'
  ) {
    return {
      ok: false,
      status: 502,
      clearClientCache: false,
      message: '控制面会话回读缺少权威 executionMode 字段（Fail-Closed）',
    };
  }
  // Prefer session-level policyEpoch when present so If-Match matches session precondition cleanly.
  const policyEpoch =
    readPositiveInt(sessionObj?.policyEpoch) ??
    readPositiveInt(meta?.policyEpoch) ??
    1;
  const controlEpoch =
    readPositiveInt(meta?.controlEpoch) ??
    readPositiveInt(sessionObj?.controlEpoch) ??
    1;
  const sessionId =
    typeof sessionObj?.sessionId === 'string' ? sessionObj.sessionId : null;
  return {
    ok: true,
    status: res.status,
    executionMode: rawMode,
    policyEpoch,
    controlEpoch,
    sessionId,
  };
}

export type ControlRevocationReason =
  | 'user_stop_or_plan_only'
  | 'evidence_revised_invalidation'
  | 'device_unbound_or_lost'
  | 'grant_revoked'
  | 'bot_paused'
  | 'control_heartbeat_expired';

export interface DesktopRevokeParams {
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  tenantId: string;
  actorId: string;
  opportunityId?: string | null;
  policyEpoch: number;
  releaseEpoch: number;
  reason?: ControlRevocationReason;
  idempotencyKey?: string;
  commandId?: string;
  fetchImpl?: typeof fetch;
}

export type DesktopRevokeResult =
  | {
      ok: true;
      status: number;
      commandId: string;
      idempotencyKey: string;
      partitionKey: string;
      newControlEpoch: number;
      nextPolicyEpoch: number;
      nextReleaseEpoch: number;
      t0AcceptedAtNs: string | null;
      t1EpochPublishedAtNs: string | null;
      localEffectLatencyMs: number | null;
    }
  | {
      ok: false;
      status: number;
      errorAlert: typeof DESKTOP_REVOKE_ERROR_ALERT;
      detail: string;
      clearClientCache: boolean;
    };

/**
 * P0-A: Real C01 control-plane revocation via POST <serverUrl>/control/v1/revoke.
 * - Requires a real signed Bearer sessionToken in memory
 * - Sends Authorization: Bearer <signedSessionToken>, Idempotency-Key, and If-Match
 * - NEVER fabricates a local revoke success when unreachable or non-2xx!
 */
export async function executeControlPlaneRevoke(
  params: DesktopRevokeParams,
): Promise<DesktopRevokeResult> {
  const token = params.sessionToken?.trim();
  if (!token) {
    return {
      ok: false,
      status: 401,
      errorAlert: DESKTOP_REVOKE_ERROR_ALERT,
      detail: '尚未完成服务端凭证登录（缺少签名 Bearer sessionToken），禁止本地假撤权',
      clearClientCache: false,
    };
  }

  const commandId = params.commandId ?? createDesktopCommandId('cmd_rev');
  const idempotencyKey = params.idempotencyKey ?? `idem_${commandId}`;
  const opportunityId = params.opportunityId ?? null;
  const partitionKey = `${params.tenantId}:${opportunityId ?? '*'}`;

  const res = await desktopAuthorizedFetch({
    serverUrl: params.serverUrl,
    path: '/control/v1/revoke',
    method: 'POST',
    sessionToken: token,
    sessionOrigin: params.sessionOrigin,
    idempotencyKey,
    ifMatchVersion: params.releaseEpoch,
    operationId: commandId,
    body: {
      commandId,
      tenantId: params.tenantId,
      opportunityId,
      partitionKey,
      actorId: params.actorId,
      reason: params.reason ?? 'user_stop_or_plan_only',
      tightenOnly: true,
      requestedAt: new Date().toISOString(),
    },
    fetchImpl: params.fetchImpl,
  });

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      errorAlert: DESKTOP_REVOKE_ERROR_ALERT,
      detail: `HTTP ${res.status} — ${res.message}`,
      clearClientCache: res.clearClientCache,
    };
  }

  const root =
    typeof res.payload === 'object' && res.payload !== null
      ? (res.payload as Record<string, unknown>)
      : null;

  if (!root || root.ok !== true) {
    return {
      ok: false,
      status: res.status,
      errorAlert: DESKTOP_REVOKE_ERROR_ALERT,
      detail: '控制面返回体缺少 ok: true 权威回执，按 fail-closed 视为未生效',
      clearClientCache: false,
    };
  }

  const serverControlEpoch =
    typeof root.newControlEpoch === 'number' &&
    Number.isInteger(root.newControlEpoch) &&
    root.newControlEpoch > 0
      ? root.newControlEpoch
      : Math.max(params.policyEpoch, params.releaseEpoch) + 1;

  const nextPolicyEpoch =
    typeof root.newPolicyEpoch === 'number' &&
    Number.isInteger(root.newPolicyEpoch) &&
    root.newPolicyEpoch > 0
      ? root.newPolicyEpoch
      : Math.max(params.policyEpoch + 1, serverControlEpoch);

  const nextReleaseEpoch =
    typeof root.newReleaseEpoch === 'number' &&
    Number.isInteger(root.newReleaseEpoch) &&
    root.newReleaseEpoch > 0
      ? root.newReleaseEpoch
      : Math.max(params.releaseEpoch + 1, serverControlEpoch);

  return {
    ok: true,
    status: res.status,
    commandId,
    idempotencyKey,
    partitionKey,
    newControlEpoch: serverControlEpoch,
    nextPolicyEpoch,
    nextReleaseEpoch,
    t0AcceptedAtNs:
      typeof root.t0AcceptedAtNs === 'string' ? root.t0AcceptedAtNs : null,
    t1EpochPublishedAtNs:
      typeof root.t1EpochPublishedAtNs === 'string'
        ? root.t1EpochPublishedAtNs
        : null,
    localEffectLatencyMs:
      typeof root.localEffectLatencyMs === 'number'
        ? root.localEffectLatencyMs
        : null,
  };
}

export interface DesktopByosCliInfo {
  client: 'agy' | 'codex';
  installed: boolean;
  binaryResolved?: boolean;
  publisherVerified?: boolean;
  versionVerified?: boolean;
  binaryPath: string | null;
  version: string | null;
  authState?: string;
  executionEnabled?: boolean;
  sandboxCompatFlags?: string[];
  lowPrivUserActive?: boolean;
  errorCode?: string | null;
  ready: boolean;
  loginReadinessHint: string;
}

export interface DesktopByosStatusSnapshot {
  enabled: boolean;
  executionEnabled?: boolean;
  loopbackBindProven?: boolean;
  lowPrivUserActive?: boolean;
  sandboxProfile: string;
  sandboxSupported: boolean;
  internalSelfUseNotice: string;
  clients: {
    agy: DesktopByosCliInfo;
    codex: DesktopByosCliInfo;
  };
  checkedAt: string;
}

export type DesktopByosStatusResult =
  | { ok: true; status: number; data: DesktopByosStatusSnapshot }
  | {
      ok: false;
      status: number;
      message: string;
      clearClientCache: boolean;
    };

/**
 * Fetches GET /api/v1/byos/status using the desktop's in-memory Bearer token.
 * Non-intrusive readiness probe (zero LLM calls, zero token/secret exposure).
 */
export async function fetchDesktopByosStatus(params: {
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DesktopByosStatusResult> {
  if (!params.sessionToken) {
    return {
      ok: false,
      status: 401,
      message:
        '请先在左侧完成服务端凭证登录（GET /api/v1/byos/status 需 Bearer 认证）',
      clearClientCache: true,
    };
  }
  const res = await desktopAuthorizedFetch({
    serverUrl: params.serverUrl,
    path: '/api/v1/byos/status',
    method: 'GET',
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      message: res.message,
      clearClientCache: res.clearClientCache,
    };
  }
  const root =
    typeof res.payload === 'object' && res.payload !== null
      ? (res.payload as Record<string, unknown>)
      : null;
  const data =
    root && root.ok === true && typeof root.data === 'object' && root.data !== null
      ? (root.data as DesktopByosStatusSnapshot)
      : null;
  if (!data || !data.clients?.agy || !data.clients?.codex) {
    return {
      ok: false,
      status: res.status,
      message: '服务端返回的 BYOS 状态结构无效',
      clearClientCache: false,
    };
  }
  return {
    ok: true,
    status: res.status,
    data,
  };
}

const DESKTOP_OPPORTUNITY_PROJECT_MAP: Record<string, string> = {
  opp_alpha_001: 'proj_synth_pilot_a',
  opp_beta_002: 'proj_synth_pilot_b',
};

export interface DesktopConfirmedThreadBinding {
  conversationId: string;
  version: number;
  projectId: string;
  opportunityId: string;
  executionMode: ExecutionMode;
  byosClient: 'agy' | 'codex' | null;
  selectedModelId: string;
}

/**
 * P2-3: Frozen recovery identity preserved when a message send drops with an unknown outcome.
 * Recovery MUST replay with the EXACT originalVersion + idempotencyKey + operationId first
 * so the server returns the cached 201 (`X-Idempotency-Replayed: true`) instead of 412 or double-exec!
 */
export interface DesktopPendingRecoveryState {
  conversationId: string;
  originalVersion: number;
  content: string;
  operationId: string;
  idempotencyKey: string;
  projectId: string;
  opportunityId: string;
  executionMode: ExecutionMode;
  byosClient: 'agy' | 'codex' | null;
  selectedModelId: string;
}

export interface DesktopLiveTurnReceipt {
  runId: string;
  replyText: string;
  cliProvider: 'agy' | 'codex' | null;
  selectedModelId: string;
  reportedModelId?: string | null;
  durationMs: number | null;
  exitCode: number | null;
  sandboxProfileName: string | null;
  sandboxCompatFlags?: string[];
  lowPrivUserActive?: boolean;
  executionMode: ExecutionMode;
  retryInterceptionSupported: boolean;
  retryInterceptionGuaranteed: boolean;
  externalCustomerDeliveryBlocked: boolean;
  recordedAt: string | null;
  conversationId: string;
  version: number;
  replayed?: boolean;
}

export type DesktopLiveTurnResult =
  | {
      ok: true;
      receipt: DesktopLiveTurnReceipt;
      /** P2-7: Full authoritative latest server binding merged after recovery GET (not just version number!). */
      latestBinding?: DesktopConfirmedThreadBinding;
    }
  | {
      ok: false;
      status: number;
      message: string;
      clearClientCache: boolean;
      /** P1-6 + P1-4: True when a bound thread returned 404 — caller MUST wipe stale messages & binding (no auto-create!). */
      threadNotFound?: boolean;
      /** P0-1: True when replay-only probe found no completed/in-flight cache record (does NOT prove 0 prior execution). */
      replayRecordNotFound?: boolean;
      /** P1-6: True when server reports IDEMPOTENCY_IN_FLIGHT or IDEMPOTENCY_OUTCOME_UNKNOWN — keep recovery frozen! */
      replayInFlightOrUnknown?: boolean;
      /** P0-1: True when channel switched mid-flight and aborted the stale request chain. */
      channelAborted?: boolean;
      /** P0-2: True when cross-mode preselect requires explicit user re-authorization confirmation. */
      reauthRequired?: boolean;
      /** E03 + P2-3 + P1-5: True when transport/timeout/body-read/unknown-503 leaves outcome unknown — MUST retain pendingRecovery! */
      outcomeUnknown?: boolean;
      idempotencyKey?: string;
      operationId?: string;
      pendingRecovery?: DesktopPendingRecoveryState;
      /** P2-8: Preserves server-confirmed create/preselect binding if message send fails later. */
      confirmedBinding?: DesktopConfirmedThreadBinding;
    };

/**
 * E03: Queries authoritative server conversation version & message count before
 * retrying after a network drop / unknown outcome.
 */
export async function fetchDesktopConversationState(params: {
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  conversationId: string;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<
  | {
      ok: true;
      binding: DesktopConfirmedThreadBinding;
      messageCount: number;
    }
  | { ok: false; status: number; message: string; clearClientCache: boolean }
> {
  if (!params.sessionToken) {
    return {
      ok: false,
      status: 401,
      message: '未完成服务端凭证登录',
      clearClientCache: true,
    };
  }
  const res = await desktopAuthorizedFetch({
    serverUrl: params.serverUrl,
    path: `/api/v1/conversations/${encodeURIComponent(params.conversationId)}/messages`,
    method: 'GET',
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      message: res.message,
      clearClientCache: res.clearClientCache,
    };
  }
  const root =
    typeof res.payload === 'object' && res.payload !== null
      ? (res.payload as Record<string, unknown>)
      : null;
  const data =
    root?.ok === true && typeof root.data === 'object' && root.data !== null
      ? (root.data as Record<string, unknown>)
      : null;
  const conv =
    data &&
    typeof data.conversation === 'object' &&
    data.conversation !== null
      ? (data.conversation as Record<string, unknown>)
      : null;
  const convId =
    typeof conv?.conversationId === 'string' ? conv.conversationId : null;
  const version =
    typeof conv?.version === 'number' && Number.isInteger(conv.version)
      ? conv.version
      : null;
  const projectId =
    typeof conv?.projectId === 'string' && conv.projectId.length > 0
      ? conv.projectId
      : null;
  const opportunityId =
    typeof conv?.opportunityId === 'string' && conv.opportunityId.length > 0
      ? conv.opportunityId
      : null;
  const mode = conv?.executionMode;
  const validMode =
    mode === 'byok' || mode === 'n1x_vllm' || mode === 'byos_internal_self_use';
  const byosClient =
    conv?.byosClient === 'agy' || conv?.byosClient === 'codex'
      ? conv.byosClient
      : null;
  const selectedModelId =
    typeof conv?.selectedModelId === 'string' && conv.selectedModelId.length > 0
      ? conv.selectedModelId
      : null;
  if (
    !convId ||
    convId !== params.conversationId ||
    version === null ||
    !projectId ||
    !opportunityId ||
    !validMode ||
    !selectedModelId
  ) {
    return {
      ok: false,
      status: 502,
      message: '服务端返回的会话状态快照不完整',
      clearClientCache: false,
    };
  }
  const messages = Array.isArray(data?.messages) ? data.messages : [];
  return {
    ok: true,
    binding: {
      conversationId: convId,
      version,
      projectId,
      opportunityId,
      executionMode: mode,
      byosClient,
      selectedModelId,
    },
    messageCount: messages.length,
  };
}

/**
 * P0-3 + P0-5 + P1-13 + D09 + D10 + E03 + E04:
 * - Requires inseparable (sessionToken, sessionOrigin) match before sending Bearer.
 * - Verifies ALL returned scope/channel/client/model fields on create & preselect_mode BEFORE sending content (D10).
 * - Triggers preselect_mode whenever executionMode, byosClient, OR selectedModelId changes (D10).
 * - Strictly validates final turn receipt: terminalStatus === 'completed', non-empty runId,
 *   matching conversationId, monotonic version, matching executionMode/model, consistent
 *   cliProvider & byosClient (rejects conflicts!), and explicit BYOS policy booleans with ZERO client fallback (D09).
 * - Preserves idempotencyKey and marks outcomeUnknown on transport/timeout drops (E03).
 */
export async function sendDesktopAssistantTurn(params: {
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  executionMode: ExecutionMode;
  byosClient?: 'agy' | 'codex';
  selectedModelId?: string;
  projectId?: string;
  opportunityId?: string;
  content: string;
  conversationId?: string | null;
  conversationVersion?: number;
  boundProjectId?: string | null;
  boundOpportunityId?: string | null;
  boundExecutionMode?: ExecutionMode | null;
  boundByosClient?: 'agy' | 'codex' | null;
  boundSelectedModelId?: string | null;
  idempotencyKey?: string;
  operationId?: string;
  replayOnly?: boolean;
  /** P0-2: Explicit user-confirmed re-authorization for cross-mode preselect (NEVER hardcoded true!). */
  preselectReauthConfirmed?: boolean;
  /** P0-1: Synchronous channel-generation fence checked after every await and before POST /messages! */
  assertChannelUnchanged?: () => boolean;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DesktopLiveTurnResult> {
  if (!params.sessionToken) {
    return {
      ok: false,
      status: 401,
      message: '未完成服务端凭证登录，无法调用真实主助手接口',
      clearClientCache: true,
    };
  }

  const isChannelStale = (): boolean =>
    Boolean(
      params.abortSignal?.aborted ||
        (params.assertChannelUnchanged && !params.assertChannelUnchanged()),
    );

  if (isChannelStale()) {
    return {
      ok: false,
      status: 499,
      message: '运行路径已切换或请求已取消，已中止旧发送链路',
      clearClientCache: false,
      channelAborted: true,
    };
  }

  let convId = params.conversationId ?? null;
  let version = params.conversationVersion ?? 1;
  const targetOpportunityId = params.opportunityId ?? 'opp_alpha_001';
  const expectedProjectId =
    params.projectId ??
    DESKTOP_OPPORTUNITY_PROJECT_MAP[targetOpportunityId] ??
    'proj_synth_pilot_a';
  const desiredClient: 'agy' | 'codex' | null =
    params.executionMode === 'byos_internal_self_use'
      ? (params.byosClient ?? 'codex')
      : null;
  const desiredModelId =
    params.selectedModelId ??
    (params.executionMode === 'byos_internal_self_use'
      ? desiredClient === 'agy'
        ? 'agy-local-subscription'
        : 'codex-local-subscription'
      : params.executionMode === 'n1x_vllm'
        ? 'n1x-private-vllm-qwen3-coder'
        : 'byok-enterprise-model');
  let boundModelId = params.boundSelectedModelId ?? desiredModelId;
  let confirmedBinding: DesktopConfirmedThreadBinding | undefined;

  // D10: If target project/opportunity changed, start a fresh conversation rather than reusing old scope!
  if (
    convId &&
    ((params.boundOpportunityId &&
      params.boundOpportunityId !== targetOpportunityId) ||
      (params.boundProjectId && params.boundProjectId !== expectedProjectId))
  ) {
    convId = null;
    version = 1;
  }

  if (!convId) {
    const createRes = await desktopAuthorizedFetch({
      serverUrl: params.serverUrl,
      path: '/api/v1/conversations',
      method: 'POST',
      sessionToken: params.sessionToken,
      sessionOrigin: params.sessionOrigin,
      idempotencyKey: createDesktopCommandId('idem_desk_conv'),
      body: {
        projectId: expectedProjectId,
        opportunityId: targetOpportunityId,
        executionMode: params.executionMode,
        byosClient: desiredClient ?? undefined,
        selectedModelId: desiredModelId,
        title: 'Desktop 主助手实跑会话',
      },
      abortSignal: params.abortSignal,
      fetchImpl: params.fetchImpl,
    });
    if (!createRes.ok) {
      return {
        ok: false,
        status: createRes.status,
        message: createRes.message,
        clearClientCache: createRes.clearClientCache,
      };
    }
    const root =
      typeof createRes.payload === 'object' && createRes.payload !== null
        ? (createRes.payload as Record<string, unknown>)
        : null;
    const data =
      root?.ok === true && typeof root.data === 'object' && root.data !== null
        ? (root.data as Record<string, unknown>)
        : null;
    const conv =
      data &&
      typeof data.conversation === 'object' &&
      data.conversation !== null
        ? (data.conversation as Record<string, unknown>)
        : null;
    const createdId =
      typeof conv?.conversationId === 'string' && conv.conversationId.trim().length > 0
        ? conv.conversationId
        : null;
    const createdVersion =
      typeof conv?.version === 'number' &&
      Number.isInteger(conv.version) &&
      conv.version >= 1
        ? conv.version
        : null;
    const createdMode = conv?.executionMode;
    const createdClient =
      conv?.byosClient === 'agy' || conv?.byosClient === 'codex'
        ? conv.byosClient
        : conv?.byosClient === null
          ? null
          : undefined;
    const createdProjectId =
      typeof conv?.projectId === 'string' && conv.projectId.length > 0
        ? conv.projectId
        : null;
    const createdOppId =
      typeof conv?.opportunityId === 'string' && conv.opportunityId.length > 0
        ? conv.opportunityId
        : null;
    const createdModelId =
      typeof conv?.selectedModelId === 'string' && conv.selectedModelId.length > 0
        ? conv.selectedModelId
        : null;

    // D10: Strict full-field verification (projectId, opportunityId, executionMode, byosClient, selectedModelId)!
    if (
      !createdId ||
      createdVersion === null ||
      createdProjectId !== expectedProjectId ||
      createdOppId !== targetOpportunityId ||
      createdMode !== params.executionMode ||
      (params.executionMode === 'byos_internal_self_use'
        ? createdClient !== desiredClient
        : createdClient !== null) ||
      createdModelId !== desiredModelId
    ) {
      return {
        ok: false,
        status: 502,
        message:
          '创建会话回执缺少关键绑定字段或与目标项目/商机/路径/客户端/模型不匹配（Fail-Closed，已阻止发送正文）',
        clearClientCache: false,
      };
    }

    convId = createdId;
    version = createdVersion;
    boundModelId = createdModelId;
    confirmedBinding = {
      conversationId: convId,
      version,
      projectId: createdProjectId,
      opportunityId: createdOppId,
      executionMode: params.executionMode,
      byosClient: desiredClient,
      selectedModelId: createdModelId,
    };

    // P0-1: Re-check channel generation IMMEDIATELY after create 201 resolves!
    // If user switched to N1X while create was in flight, abort before sending old POST /messages!
    if (isChannelStale()) {
      return {
        ok: false,
        status: 499,
        message: '运行路径已在创建会话期间切换，已中止旧通道正文发送',
        clearClientCache: false,
        channelAborted: true,
        confirmedBinding,
      };
    }
  } else if (
    // D10: Mode, BYOS client, OR selectedModelId changed -> MUST preselect_mode BEFORE sending content!
    (params.boundExecutionMode &&
      params.boundExecutionMode !== params.executionMode) ||
    (params.executionMode === 'byos_internal_self_use' &&
      params.boundByosClient &&
      params.boundByosClient !== desiredClient) ||
    (params.boundSelectedModelId &&
      params.boundSelectedModelId !== desiredModelId)
  ) {
    const modeChanged =
      Boolean(params.boundExecutionMode) &&
      params.boundExecutionMode !== params.executionMode;
    // P0-2: ZERO hardcoded reauthConfirmed: true! Refuse cross-mode preselect without explicit user confirmation!
    if (modeChanged && !params.preselectReauthConfirmed) {
      return {
        ok: false,
        status: 409,
        message:
          '服务端当前线程通道与本地所选通道不一致，须由用户显式确认再授权切换（已禁止自动回切）',
        clearClientCache: false,
        reauthRequired: true,
      };
    }

    const preRes = await desktopAuthorizedFetch({
      serverUrl: params.serverUrl,
      path: `/api/v1/conversations/${encodeURIComponent(convId)}/messages`,
      method: 'POST',
      sessionToken: params.sessionToken,
      sessionOrigin: params.sessionOrigin,
      idempotencyKey: createDesktopCommandId('idem_desk_pre'),
      ifMatchVersion: version,
      body: {
        action: 'preselect_mode',
        executionMode: params.executionMode,
        byosClient: desiredClient ?? undefined,
        selectedModelId: desiredModelId,
        reauthConfirmed: modeChanged ? Boolean(params.preselectReauthConfirmed) : false,
      },
      abortSignal: params.abortSignal,
      fetchImpl: params.fetchImpl,
    });
    if (isChannelStale()) {
      return {
        ok: false,
        status: 499,
        message: '运行路径已在预选期间切换，已中止旧通道正文发送',
        clearClientCache: false,
        channelAborted: true,
      };
    }
    if (!preRes.ok) {
      return {
        ok: false,
        status: preRes.status,
        message: `运行路径再授权切换失败（已阻止向旧通道发送）：${preRes.message}`,
        clearClientCache: preRes.clearClientCache,
        threadNotFound: preRes.status === 404,
      };
    }
    const preRoot =
      typeof preRes.payload === 'object' && preRes.payload !== null
        ? (preRes.payload as Record<string, unknown>)
        : null;
    const preData =
      preRoot?.ok === true &&
      typeof preRoot.data === 'object' &&
      preRoot.data !== null
        ? (preRoot.data as Record<string, unknown>)
        : null;
    const preConv =
      preData &&
      typeof preData.conversation === 'object' &&
      preData.conversation !== null
        ? (preData.conversation as Record<string, unknown>)
        : null;
    const preConvId =
      typeof preConv?.conversationId === 'string' ? preConv.conversationId : null;
    const preVersion =
      typeof preConv?.version === 'number' && Number.isInteger(preConv.version)
        ? preConv.version
        : null;
    const preProjectId =
      typeof preConv?.projectId === 'string' && preConv.projectId.length > 0
        ? preConv.projectId
        : null;
    const preOppId =
      typeof preConv?.opportunityId === 'string' && preConv.opportunityId.length > 0
        ? preConv.opportunityId
        : null;
    const preClient =
      preConv?.byosClient === 'agy' || preConv?.byosClient === 'codex'
        ? preConv.byosClient
        : preConv?.byosClient === null
          ? null
          : undefined;
    const preModelId =
      typeof preConv?.selectedModelId === 'string' &&
      preConv.selectedModelId.length > 0
        ? preConv.selectedModelId
        : null;

    if (
      !preConv ||
      preConvId !== convId ||
      preProjectId !== expectedProjectId ||
      preOppId !== targetOpportunityId ||
      preConv.executionMode !== params.executionMode ||
      (params.executionMode === 'byos_internal_self_use'
        ? preClient !== desiredClient
        : preClient !== null) ||
      preVersion === null ||
      preVersion <= version ||
      preModelId !== desiredModelId
    ) {
      return {
        ok: false,
        status: 502,
        message: '通道切换回执不完整或项目/商机/模型/策略/版本不匹配，已阻止发送正文',
        clearClientCache: false,
      };
    }
    version = preVersion;
    boundModelId = preModelId;
    confirmedBinding = {
      conversationId: convId,
      version,
      projectId: preProjectId,
      opportunityId: preOppId,
      executionMode: params.executionMode,
      byosClient: desiredClient,
      selectedModelId: preModelId,
    };
  }

  // P0-1: Final synchronous channel-generation check immediately BEFORE issuing POST /messages!
  if (isChannelStale()) {
    return {
      ok: false,
      status: 499,
      message: '运行路径已切换，已阻止向旧通道发出正文请求',
      clearClientCache: false,
      channelAborted: true,
      confirmedBinding,
    };
  }

  const msgIdempotencyKey =
    params.idempotencyKey ?? createDesktopCommandId('idem_desk_msg');
  const msgOperationId =
    params.operationId ?? createDesktopCommandId('op_desk_msg');
  const msgRes = await desktopAuthorizedFetch({
    serverUrl: params.serverUrl,
    path: `/api/v1/conversations/${encodeURIComponent(convId)}/messages`,
    method: 'POST',
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    idempotencyKey: msgIdempotencyKey,
    operationId: msgOperationId,
    ifMatchVersion: version,
    replayOnly: params.replayOnly,
    timeoutMs: 95_000,
    body: {
      content: params.content,
      expectedProjectId,
      expectedOpportunityId: targetOpportunityId,
      expectedExecutionMode: params.executionMode,
      expectedByosClient: desiredClient ?? undefined,
      expectedSelectedModelId: boundModelId,
    },
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });

  if (!msgRes.ok) {
    if (isChannelStale()) {
      return {
        ok: false,
        status: 499,
        message: '运行路径已切换，已忽略旧通道错误返回',
        clearClientCache: false,
        channelAborted: true,
        confirmedBinding,
      };
    }
    if (
      msgRes.status === 404 &&
      params.replayOnly &&
      msgRes.errorReasonHeader === 'IDEMPOTENCY_RECORD_NOT_FOUND'
    ) {
      // P1-6: Honest message — absence of cache does NOT prove zero prior execution!
      return {
        ok: false,
        status: 404,
        message:
          '服务端未查到已完成或进行中的幂等记录（仅代表无重放缓存，不代表历史零执行）；请先刷新会话核对后再决定是否手动重新发送',
        clearClientCache: false,
        replayRecordNotFound: true,
        confirmedBinding,
      };
    }
    if (msgRes.status === 404) {
      // P1-6 + P1-4: Bound thread returned 404 -> signal immediate wipe of stale messages & binding (NO auto-create!)
      return {
        ok: false,
        status: 404,
        message: msgRes.message,
        clearClientCache: msgRes.clearClientCache,
        threadNotFound: true,
      };
    }
    const frozenIdentity: DesktopPendingRecoveryState = {
      conversationId: convId,
      originalVersion: version,
      content: params.content,
      operationId: msgOperationId,
      idempotencyKey: msgIdempotencyKey,
      projectId: expectedProjectId,
      opportunityId: targetOpportunityId,
      executionMode: params.executionMode,
      byosClient: desiredClient,
      selectedModelId: boundModelId,
    };
    // P1-6: Server reports in-flight or outcome-unknown 409 -> keep pendingRecovery frozen!
    if (
      msgRes.status === 409 &&
      (msgRes.errorReasonHeader === 'IDEMPOTENCY_IN_FLIGHT' ||
        msgRes.errorReasonHeader === 'IDEMPOTENCY_OUTCOME_UNKNOWN' ||
        msgRes.executionOutcome === 'unknown')
    ) {
      return {
        ok: false,
        status: 409,
        message: msgRes.message,
        clearClientCache: false,
        replayInFlightOrUnknown: true,
        outcomeUnknown: true,
        idempotencyKey: msgIdempotencyKey,
        operationId: msgOperationId,
        pendingRecovery: frozenIdentity,
        confirmedBinding,
      };
    }
    // P1-5 + P2-6: Only clear identity on PROVEN pre-execution rejection (`not_executed` or 4xx pre-exec);
    // timeout 503 (`BYOS_EXECUTION_TIMEOUT`), unknown-outcome 503, and transport/body drops freeze pendingRecovery!
    const explicitlyNotExecuted =
      msgRes.executionOutcome === 'not_executed' ||
      ((msgRes.status === 400 ||
        msgRes.status === 401 ||
        msgRes.status === 403 ||
        msgRes.status === 404 ||
        msgRes.status === 412 ||
        msgRes.status === 422) &&
        msgRes.executionOutcome !== 'unknown');
    const outcomeUnknown =
      !explicitlyNotExecuted &&
      (msgRes.unreachable ||
        msgRes.status === 502 ||
        msgRes.status === 503 ||
        msgRes.status === 504 ||
        msgRes.executionOutcome === 'unknown' ||
        msgRes.errorReasonHeader === 'BYOS_EXECUTION_TIMEOUT');
    const pendingRecovery: DesktopPendingRecoveryState | undefined =
      outcomeUnknown ? frozenIdentity : undefined;
    return {
      ok: false,
      status: msgRes.status,
      message: msgRes.message,
      clearClientCache: msgRes.clearClientCache,
      outcomeUnknown,
      idempotencyKey: outcomeUnknown ? msgIdempotencyKey : undefined,
      operationId: outcomeUnknown ? msgOperationId : undefined,
      pendingRecovery,
      confirmedBinding,
    };
  }

  // D09: Strict validation of complete server envelope & receipt — ZERO client fallback or default policy booleans!
  const msgRoot =
    typeof msgRes.payload === 'object' && msgRes.payload !== null
      ? (msgRes.payload as Record<string, unknown>)
      : null;
  const msgData =
    msgRoot?.ok === true &&
    typeof msgRoot.data === 'object' &&
    msgRoot.data !== null
      ? (msgRoot.data as Record<string, unknown>)
      : null;
  const convObj =
    msgData &&
    typeof msgData.conversation === 'object' &&
    msgData.conversation !== null
      ? (msgData.conversation as Record<string, unknown>)
      : null;
  const asstObj =
    msgData &&
    typeof msgData.assistantMessage === 'object' &&
    msgData.assistantMessage !== null
      ? (msgData.assistantMessage as Record<string, unknown>)
      : null;
  const receiptObj =
    msgData && typeof msgData.receipt === 'object' && msgData.receipt !== null
      ? (msgData.receipt as Record<string, unknown>)
      : null;

  const replyText =
    typeof asstObj?.content === 'string' ? asstObj.content.trim() : '';
  const serverConvId =
    typeof convObj?.conversationId === 'string' ? convObj.conversationId : null;
  const receiptConvId =
    typeof receiptObj?.conversationId === 'string'
      ? receiptObj.conversationId
      : null;
  const runId =
    typeof receiptObj?.runId === 'string' && receiptObj.runId.trim().length > 0
      ? receiptObj.runId.trim()
      : null;
  const serverMode = receiptObj?.executionMode;
  const validMode =
    serverMode === 'byok' ||
    serverMode === 'n1x_vllm' ||
    serverMode === 'byos_internal_self_use';
  const serverVersion =
    typeof convObj?.version === 'number' && Number.isInteger(convObj.version)
      ? convObj.version
      : null;
  const receiptCliProvider =
    receiptObj?.cliProvider === 'agy' || receiptObj?.cliProvider === 'codex'
      ? receiptObj.cliProvider
      : receiptObj?.cliProvider === null
        ? null
        : undefined;
  const receiptByosClient =
    receiptObj?.byosClient === 'agy' || receiptObj?.byosClient === 'codex'
      ? receiptObj.byosClient
      : receiptObj?.byosClient === null
        ? null
        : undefined;
  const receiptSelectedModel =
    typeof receiptObj?.selectedModelId === 'string' &&
    receiptObj.selectedModelId.length > 0
      ? receiptObj.selectedModelId
      : null;
  const hasRequestedModelField =
    receiptObj?.requestedModelId !== undefined &&
    receiptObj?.requestedModelId !== null;
  const receiptRequestedModel =
    typeof receiptObj?.requestedModelId === 'string' &&
    receiptObj.requestedModelId.length > 0
      ? receiptObj.requestedModelId
      : null;
  const receiptReportedModel =
    typeof receiptObj?.reportedModelId === 'string' &&
    receiptObj.reportedModelId.length > 0
      ? receiptObj.reportedModelId
      : null;
  const terminalStatus =
    typeof receiptObj?.terminalStatus === 'string'
      ? receiptObj.terminalStatus
      : null;
  const retrySupported =
    typeof receiptObj?.retryInterceptionSupported === 'boolean'
      ? receiptObj.retryInterceptionSupported
      : null;
  const retryGuaranteed =
    typeof receiptObj?.retryInterceptionGuaranteed === 'boolean'
      ? receiptObj.retryInterceptionGuaranteed
      : null;
  const externalDeliveryBlocked =
    typeof receiptObj?.externalCustomerDeliveryBlocked === 'boolean'
      ? receiptObj.externalCustomerDeliveryBlocked
      : null;

  const isByos = params.executionMode === 'byos_internal_self_use';
  const byosClientMatch = isByos
    ? receiptCliProvider === desiredClient &&
      receiptByosClient === desiredClient &&
      externalDeliveryBlocked === true &&
      retrySupported === false &&
      retryGuaranteed === false
    : receiptCliProvider === null && receiptByosClient === null;
  // P1-7: Strictly require selectedModelId === boundModelId AND if requestedModelId is present
  // it MUST ALSO match boundModelId (ZERO selected || requested fallback!).
  const modelMatches =
    receiptSelectedModel === boundModelId &&
    (!hasRequestedModelField || receiptRequestedModel === boundModelId);

  if (
    !replyText ||
    !runId ||
    !validMode ||
    serverConvId !== convId ||
    receiptConvId !== convId ||
    serverVersion === null ||
    serverVersion <= version ||
    serverMode !== params.executionMode ||
    !byosClientMatch ||
    !modelMatches ||
    terminalStatus !== 'completed' ||
    retrySupported === null ||
    retryGuaranteed === null ||
    externalDeliveryBlocked === null
  ) {
    return {
      ok: false,
      status: 502,
      message:
        '服务端返回回执缺少必需策略/身份字段（runId/conversationId/terminalStatus/BYOS 策略）、或与目标线程/客户端/模型冲突，按 Fail-Closed 拒绝显示成功回执',
      clearClientCache: false,
      confirmedBinding,
    };
  }

  return {
    ok: true,
    receipt: {
      runId,
      replyText,
      cliProvider: receiptCliProvider ?? null,
      selectedModelId: receiptSelectedModel,
      reportedModelId: receiptReportedModel,
      durationMs:
        typeof receiptObj?.durationMs === 'number'
          ? receiptObj.durationMs
          : null,
      exitCode:
        typeof receiptObj?.exitCode === 'number' ? receiptObj.exitCode : null,
      sandboxProfileName:
        typeof receiptObj?.sandboxProfileName === 'string'
          ? receiptObj.sandboxProfileName
          : null,
      sandboxCompatFlags: Array.isArray(receiptObj?.sandboxCompatFlags)
        ? receiptObj.sandboxCompatFlags.filter(
            (v): v is string => typeof v === 'string',
          )
        : undefined,
      lowPrivUserActive:
        typeof receiptObj?.lowPrivUserActive === 'boolean'
          ? receiptObj.lowPrivUserActive
          : undefined,
      executionMode: serverMode,
      retryInterceptionSupported: retrySupported,
      retryInterceptionGuaranteed: retryGuaranteed,
      externalCustomerDeliveryBlocked: externalDeliveryBlocked,
      recordedAt:
        typeof receiptObj?.recordedAt === 'string'
          ? receiptObj.recordedAt
          : null,
      conversationId: serverConvId,
      version: serverVersion,
      replayed:
        msgRes.headers.get('x-idempotency-replayed')?.toLowerCase() === 'true',
    },
  };
}

/**
 * P0-1 + P1-4 + P2-3 + P2-7:
 * - Sends `X-Idempotency-Replay-Only: 1` with FROZEN originalVersion + idempotencyKey + operationId
 *   so missing server records NEVER trigger a fresh old-mode execution (returns 404 replayRecordNotFound)!
 * - After cached 201 replay succeeds, verifies authoritative state via GET:
 *   - If GET returns 404, 401, or clearClientCache: true -> IMMEDIATELY DISCARDS replayed reply and fails closed (P1-4)!
 *   - If GET succeeds -> preserves original replayed receipt AND returns full `latestBinding` (version, mode, client, model) (P2-7)!
 */
export async function recoverDesktopUnknownOutcomeTurn(params: {
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  recovery: DesktopPendingRecoveryState;
  assertChannelUnchanged?: () => boolean;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DesktopLiveTurnResult> {
  const { recovery } = params;
  const replayRes = await sendDesktopAssistantTurn({
    serverUrl: params.serverUrl,
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    executionMode: recovery.executionMode,
    byosClient: recovery.byosClient ?? undefined,
    selectedModelId: recovery.selectedModelId,
    projectId: recovery.projectId,
    opportunityId: recovery.opportunityId,
    content: recovery.content,
    conversationId: recovery.conversationId,
    conversationVersion: recovery.originalVersion,
    boundProjectId: recovery.projectId,
    boundOpportunityId: recovery.opportunityId,
    boundExecutionMode: recovery.executionMode,
    boundByosClient: recovery.byosClient,
    boundSelectedModelId: recovery.selectedModelId,
    idempotencyKey: recovery.idempotencyKey,
    operationId: recovery.operationId,
    replayOnly: true,
    assertChannelUnchanged: params.assertChannelUnchanged,
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });

  if (!replayRes.ok) {
    if (replayRes.replayInFlightOrUnknown) {
      return {
        ...replayRes,
        pendingRecovery: replayRes.pendingRecovery ?? recovery,
      };
    }
    return replayRes;
  }

  // P1-4 + P2-7: Verify current authorization & authoritative full binding via GET BEFORE revealing replayed reply!
  const latestState = await fetchDesktopConversationState({
    serverUrl: params.serverUrl,
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    conversationId: recovery.conversationId,
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });
  if (!latestState.ok) {
    if (
      latestState.status === 404 ||
      latestState.status === 401 ||
      latestState.clearClientCache
    ) {
      return {
        ok: false,
        status: latestState.status,
        message: latestState.message,
        clearClientCache: latestState.clearClientCache,
        threadNotFound: latestState.status === 404,
      };
    }
    return {
      ok: false,
      status: latestState.status,
      message: `重放结果核验失败（已阻止显示未核验正文）：${latestState.message}`,
      clearClientCache: false,
      outcomeUnknown: true,
      pendingRecovery: recovery,
    };
  }

  return {
    ok: true,
    receipt: replayRes.receipt,
    latestBinding: latestState.binding,
  };
}

// ============================================================================
// R0-04a: F04 Immutable Artifact Export & Dual-Verification Reopen Contract
// ============================================================================

export interface DesktopAuthorizedArtifactSummary {
  artifactId: string;
  releaseId: string;
  opportunityId: string;
  projectId: string;
  version: number;
  sha256Digest: string;
  byteLength: number;
  evidenceVersion: number;
  policyEpoch: number;
  approvalStatus: string;
  createdAt: string;
}

export type DesktopArtifactListResult =
  | {
      ok: true;
      status: number;
      artifacts: DesktopAuthorizedArtifactSummary[];
      policyEpoch: number;
      controlEpoch: number;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      clearClientCache: boolean;
    };

export interface DesktopExportedServerArtifact {
  artifactId: string;
  releaseId: string;
  opportunityId: string;
  projectId: string;
  version: number;
  sha256Digest: string;
  byteLength: number;
  evidenceVersion: number;
  originalPolicyEpoch: number;
  originalControlEpoch: number;
  originalReleaseEpoch: number;
  serverReleaseReceiptId: string;
  boundOrigin: string;
  contentUtf8: string;
  issuedAt: string;
}

export type DesktopExportArtifactResult =
  | {
      ok: true;
      status: number;
      exported: DesktopExportedServerArtifact;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      clearClientCache: boolean;
    };

export interface DesktopServerReopenVerification {
  artifactId: string;
  releaseId: string;
  serverReleaseReceiptId: string;
  serverReleasedSha256: string;
  reopenedLocalSha256: string;
  reopenedByteLength: number;
  verified: true;
  verifiedAt: string;
  serverPolicyEpoch: number;
  serverControlEpoch: number;
  authoritativeServerEpoch: number;
}

export type DesktopServerReopenVerifyResult =
  | {
      ok: true;
      status: number;
      verification: DesktopServerReopenVerification;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      clearClientCache: boolean;
      authoritativeServerEpoch?: number;
    };

export type DesktopBoundReopenResult =
  | {
      ok: true;
      localReceipt: VerifiedReopenReceipt;
      serverVerification: DesktopServerReopenVerification;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      clearClientCache: boolean;
      authoritativeServerEpoch?: number;
    };

function readPositiveInt(val: unknown): number | null {
  return typeof val === 'number' && Number.isInteger(val) && val >= 1 ? val : null;
}

function readServerErrorCode(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const obj = payload as Record<string, unknown>;
  if (typeof obj.code === 'string' && obj.code.trim().length > 0) {
    return obj.code.trim();
  }
  if (
    typeof obj.error === 'object' &&
    obj.error !== null &&
    typeof (obj.error as Record<string, unknown>).code === 'string'
  ) {
    return String((obj.error as Record<string, unknown>).code).trim();
  }
  return null;
}

/**
 * Lists authorized immutable artifacts from `GET /api/v1/artifacts`.
 */
export async function fetchDesktopAuthorizedArtifacts(params: {
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DesktopArtifactListResult> {
  if (!params.sessionToken) {
    return {
      ok: false,
      status: 401,
      code: 'SERVER_AUTH_REQUIRED',
      message: '未完成服务端凭证登录（缺少 Bearer 会话令牌），无法拉取授权交付件列表',
      clearClientCache: true,
    };
  }
  const res = await desktopAuthorizedFetch({
    serverUrl: params.serverUrl,
    path: '/api/v1/artifacts',
    method: 'GET',
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      code: res.unreachable
        ? 'SERVER_UNREACHABLE_FAIL_CLOSED'
        : readServerErrorCode(res.payload) ?? `HTTP_${res.status}`,
      message: res.message,
      clearClientCache: res.clearClientCache,
    };
  }
  const root =
    typeof res.payload === 'object' && res.payload !== null
      ? (res.payload as Record<string, unknown>)
      : null;
  const data =
    root?.ok === true && typeof root.data === 'object' && root.data !== null
      ? (root.data as Record<string, unknown>)
      : null;
  const meta =
    root?.ok === true && typeof root.meta === 'object' && root.meta !== null
      ? (root.meta as Record<string, unknown>)
      : null;
  const rawList = Array.isArray(data?.artifacts) ? data.artifacts : null;
  if (!rawList) {
    return {
      ok: false,
      status: 502,
      code: 'INVALID_SERVER_PAYLOAD',
      message: '服务端返回的授权交付件列表结构无效',
      clearClientCache: false,
    };
  }
  const artifacts: DesktopAuthorizedArtifactSummary[] = [];
  for (const item of rawList) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.artifactId === 'string' &&
      typeof rec.releaseId === 'string' &&
      typeof rec.sha256Digest === 'string' &&
      typeof rec.policyEpoch === 'number' &&
      typeof rec.evidenceVersion === 'number'
    ) {
      artifacts.push({
        artifactId: rec.artifactId,
        releaseId: rec.releaseId,
        opportunityId: typeof rec.opportunityId === 'string' ? rec.opportunityId : '',
        projectId: typeof rec.projectId === 'string' ? rec.projectId : '',
        version: typeof rec.version === 'number' ? rec.version : 1,
        sha256Digest: rec.sha256Digest,
        byteLength: typeof rec.byteLength === 'number' ? rec.byteLength : 0,
        evidenceVersion: rec.evidenceVersion,
        policyEpoch: rec.policyEpoch,
        approvalStatus:
          typeof rec.approvalStatus === 'string' ? rec.approvalStatus : 'unknown',
        createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : '',
      });
    }
  }
  return {
    ok: true,
    status: res.status,
    artifacts,
    policyEpoch: readPositiveInt(meta?.policyEpoch) ?? 1,
    controlEpoch: readPositiveInt(meta?.controlEpoch) ?? 1,
  };
}

/**
 * R0-04a Step 1: Downloads an approved immutable artifact from
 * `GET /api/v1/artifacts/<artifactId>?mode=download` and cryptographically
 * verifies its bytes, SHA-256, release receipt, and original release epoch
 * BEFORE persisting locally.
 */
export async function fetchDesktopServerArtifactForExport(params: {
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  artifactId: string;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DesktopExportArtifactResult> {
  if (!params.sessionToken) {
    return {
      ok: false,
      status: 401,
      code: 'SERVER_AUTH_REQUIRED',
      message: '导出前必须完成服务端真实凭证登录（Fail-Closed，禁止无认证自造工件）',
      clearClientCache: true,
    };
  }
  const urlCheck = validateBackendUrl(params.serverUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      status: 0,
      code: 'INVALID_SERVER_ORIGIN',
      message: urlCheck.reason,
      clearClientCache: false,
    };
  }
  const artifactId = params.artifactId.trim();
  if (!/^art_[a-z0-9_-]{2,124}$/.test(artifactId)) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_ARTIFACT_ID',
      message: `非法 artifactId 格式：${artifactId}`,
      clearClientCache: false,
    };
  }

  const res = await desktopAuthorizedFetch({
    serverUrl: urlCheck.normalized,
    path: `/api/v1/artifacts/${encodeURIComponent(artifactId)}?mode=download`,
    method: 'GET',
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });

  if (!res.ok) {
    const serverCode = readServerErrorCode(res.payload);
    return {
      ok: false,
      status: res.status,
      code: res.unreachable
        ? 'SERVER_UNREACHABLE_FAIL_CLOSED'
        : res.status === 410
          ? serverCode ?? 'ARTIFACT_REVOKED_OR_EPOCH_STALE'
          : res.status === 401
            ? 'SESSION_REVOKED_OR_UNAUTHORIZED'
            : serverCode ?? `HTTP_${res.status}`,
      message: res.message,
      clearClientCache: res.clearClientCache,
    };
  }

  const root =
    typeof res.payload === 'object' && res.payload !== null
      ? (res.payload as Record<string, unknown>)
      : null;
  const meta =
    root?.ok === true && typeof root.meta === 'object' && root.meta !== null
      ? (root.meta as Record<string, unknown>)
      : null;
  const data =
    root?.ok === true && typeof root.data === 'object' && root.data !== null
      ? (root.data as Record<string, unknown>)
      : null;
  const art =
    data && typeof data.artifact === 'object' && data.artifact !== null
      ? (data.artifact as Record<string, unknown>)
      : null;
  const receipt =
    data && typeof data.receipt === 'object' && data.receipt !== null
      ? (data.receipt as Record<string, unknown>)
      : null;

  const returnedArtifactId =
    typeof art?.artifactId === 'string' ? art.artifactId.trim() : null;
  const releaseId =
    typeof art?.releaseId === 'string' ? art.releaseId.trim() : null;
  const sha256Digest =
    typeof art?.sha256Digest === 'string' ? art.sha256Digest.trim() : null;
  const receiptId =
    typeof receipt?.serverReleaseReceiptId === 'string'
      ? receipt.serverReleaseReceiptId.trim()
      : null;
  const receiptSha =
    typeof receipt?.serverReleasedSha256 === 'string'
      ? receipt.serverReleasedSha256.trim()
      : null;
  const contentUtf8 =
    typeof data?.contentUtf8 === 'string' ? data.contentUtf8 : null;
  const approvalStatus =
    typeof art?.approvalStatus === 'string' ? art.approvalStatus : null;
  const originalPolicyEpoch = readPositiveInt(art?.policyEpoch);
  const metaPolicyEpoch = readPositiveInt(meta?.policyEpoch);
  const originalControlEpoch = readPositiveInt(meta?.controlEpoch);
  const receiptOriginalReleaseEpoch = readPositiveInt(
    receipt?.originalReleaseEpoch,
  );
  const explicitReleaseEpoch =
    receiptOriginalReleaseEpoch ??
    readPositiveInt(art?.releaseEpoch) ??
    readPositiveInt(meta?.releaseEpoch);

  if (
    !returnedArtifactId ||
    returnedArtifactId !== artifactId ||
    !releaseId ||
    !/^rel_[a-z0-9_-]{2,124}$/.test(releaseId) ||
    !sha256Digest ||
    !/^[0-9a-f]{64}$/.test(sha256Digest) ||
    !receiptId ||
    !receiptSha ||
    receiptSha !== sha256Digest ||
    !contentUtf8 ||
    contentUtf8.length === 0 ||
    approvalStatus !== 'approved_internal_only' ||
    originalPolicyEpoch === null ||
    originalControlEpoch === null
  ) {
    return {
      ok: false,
      status: 502,
      code: 'INVALID_SERVER_ARTIFACT_RECEIPT',
      message:
        '服务端导出回执缺少不可变 artifactId / releaseId / serverReleaseReceiptId / SHA-256 或未处于 approved_internal_only 状态（Fail-Closed）',
      clearClientCache: false,
    };
  }

  // Verify X-Content-SHA256 header if sent by server.
  const headerSha = res.headers.get('x-content-sha256')?.trim().toLowerCase();
  if (headerSha && headerSha !== sha256Digest) {
    return {
      ok: false,
      status: 409,
      code: 'DIGEST_MISMATCH',
      message: '服务端响应头 X-Content-SHA256 与工件元数据摘要不一致（Fail-Closed）',
      clearClientCache: false,
    };
  }

  // Cryptographically hash actual downloaded bytes BEFORE writing to local sandbox.
  const actualDigest = await computeSha256Hex(contentUtf8);
  const actualByteLength = new TextEncoder().encode(contentUtf8).byteLength;
  if (actualDigest !== sha256Digest) {
    return {
      ok: false,
      status: 409,
      code: 'DIGEST_MISMATCH',
      message: `下载内容实算 SHA-256 (${actualDigest}) 与服务端签发摘要 (${sha256Digest}) 不一致`,
      clearClientCache: false,
    };
  }

  // P1-3: Preserve authoritative `receipt.originalReleaseEpoch` (or `meta.controlEpoch`),
  // NEVER inflate it with `meta.policyEpoch`!
  const originalReleaseEpoch =
    explicitReleaseEpoch ?? originalControlEpoch;
  void metaPolicyEpoch;

  return {
    ok: true,
    status: res.status,
    exported: {
      artifactId: returnedArtifactId,
      releaseId,
      opportunityId:
        typeof art?.opportunityId === 'string' ? art.opportunityId : 'opp_alpha_001',
      projectId:
        typeof art?.projectId === 'string' ? art.projectId : 'proj_synth_pilot_a',
      version: readPositiveInt(art?.version) ?? 1,
      sha256Digest,
      byteLength: actualByteLength,
      evidenceVersion: readPositiveInt(art?.evidenceVersion) ?? 1,
      originalPolicyEpoch,
      originalControlEpoch,
      originalReleaseEpoch,
      serverReleaseReceiptId: receiptId,
      boundOrigin: urlCheck.normalized,
      contentUtf8,
      issuedAt:
        typeof receipt?.issuedAt === 'string'
          ? receipt.issuedAt
          : new Date().toISOString(),
    },
  };
}

/**
 * R0-04a Step 2: Independent server verification for a locally reopened artifact.
 * 1) Calls `POST /api/v1/artifacts/<artifactId>/verify-reopen` with Bearer auth,
 *    Idempotency-Key, releaseId, serverReleaseReceiptId, and reopenedContentUtf8.
 * 2) Calls `GET /api/v1/artifacts/<artifactId>?mode=preview` to verify active release
 *    validity, non-expiry, and opportunity-partition C01 controlEpoch.
 * 100% Fail-Closed on revocation (410), C01 epoch advance, forged future epoch,
 * digest mismatch, unauthorized (401/404), or unreachable server.
 */
export async function verifyDesktopArtifactReopenWithServer(params: {
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  artifactId: string;
  releaseId: string;
  originalReleaseEpoch: number;
  serverReleaseReceiptId: string;
  localSha256: string;
  reopenedContentUtf8: string;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DesktopServerReopenVerifyResult> {
  if (!params.sessionToken) {
    return {
      ok: false,
      status: 401,
      code: 'SERVER_AUTH_REQUIRED',
      message: '未完成服务端凭证登录（缺少 Bearer 令牌），按 Fail-Closed 拒绝放行本地重开工件',
      clearClientCache: true,
    };
  }
  const urlCheck = validateBackendUrl(params.serverUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      status: 0,
      code: 'INVALID_SERVER_ORIGIN',
      message: urlCheck.reason,
      clearClientCache: false,
    };
  }
  if (!Number.isInteger(params.originalReleaseEpoch) || params.originalReleaseEpoch < 1) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_EPOCH',
      message: '本地绑定缺少合法的 originalReleaseEpoch（Fail-Closed）',
      clearClientCache: false,
    };
  }

  const operationId = createDesktopCommandId('op_f04_reopen');
  const idempotencyKey = `idem_${operationId}`;

  // 1) Canonical F04 server reopen verification endpoint
  const verifyRes = await desktopAuthorizedFetch({
    serverUrl: urlCheck.normalized,
    path: `/api/v1/artifacts/${encodeURIComponent(params.artifactId)}/verify-reopen`,
    method: 'POST',
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    idempotencyKey,
    operationId,
    body: {
      operationId,
      releaseId: params.releaseId,
      serverReleaseReceiptId: params.serverReleaseReceiptId,
      reopenedContentUtf8: params.reopenedContentUtf8,
    },
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });

  if (!verifyRes.ok) {
    const serverCode = readServerErrorCode(verifyRes.payload);
    if (verifyRes.unreachable) {
      return {
        ok: false,
        status: verifyRes.status,
        code: 'SERVER_UNREACHABLE_FAIL_CLOSED',
        message: `服务端重开核验接口不可达（Fail-Closed 拒绝打开）：${verifyRes.message}`,
        clearClientCache: false,
      };
    }
    if (verifyRes.status === 401) {
      return {
        ok: false,
        status: 401,
        code: 'SESSION_REVOKED_OR_UNAUTHORIZED',
        message: `会话已失权或未认证（HTTP 401）：${verifyRes.message}`,
        clearClientCache: true,
      };
    }
    if (verifyRes.status === 410) {
      return {
        ok: false,
        status: 410,
        code: serverCode ?? 'ARTIFACT_REVOKED_OR_EPOCH_STALE',
        message: `服务端确认该工件或放行纪元已撤权/失效（HTTP 410）：${verifyRes.message}`,
        clearClientCache: false,
      };
    }
    if (verifyRes.status === 404) {
      return {
        ok: false,
        status: 404,
        code: 'ARTIFACT_UNAUTHORIZED_OR_NOT_FOUND',
        message: `服务端拒绝访问该工件（HTTP 404 均一未找到/无权）：${verifyRes.message}`,
        clearClientCache: false,
      };
    }
    return {
      ok: false,
      status: verifyRes.status,
      code: serverCode ?? 'SERVER_REOPEN_REJECTED',
      message: `服务端重开核验拒绝（HTTP ${verifyRes.status}）：${verifyRes.message}`,
      clearClientCache: verifyRes.clearClientCache,
    };
  }

  const root =
    typeof verifyRes.payload === 'object' && verifyRes.payload !== null
      ? (verifyRes.payload as Record<string, unknown>)
      : null;
  const meta =
    root?.ok === true && typeof root.meta === 'object' && root.meta !== null
      ? (root.meta as Record<string, unknown>)
      : null;
  const data =
    root?.ok === true && typeof root.data === 'object' && root.data !== null
      ? (root.data as Record<string, unknown>)
      : null;
  const verification =
    data &&
    typeof data.verification === 'object' &&
    data.verification !== null
      ? (data.verification as Record<string, unknown>)
      : null;

  if (!verification) {
    return {
      ok: false,
      status: 502,
      code: 'INVALID_SERVER_VERIFICATION',
      message: '服务端 verify-reopen 返回缺少 verification 结构体（Fail-Closed）',
      clearClientCache: false,
    };
  }

  const serverVerified = verification.verified === true;
  const serverRevokedFlag =
    verification.revoked === true ||
    verification.status === 'revoked' ||
    verification.status === 'invalidated' ||
    verification.status === 'expired';
  if (serverRevokedFlag) {
    return {
      ok: false,
      status: 410,
      code: 'ARTIFACT_REVOKED_OR_EPOCH_STALE',
      message: '服务端核验回执标记该工件已撤权或失效（Fail-Closed 拒绝打开）',
      clearClientCache: false,
    };
  }

  if (!serverVerified) {
    return {
      ok: false,
      status: 409,
      code: 'DIGEST_MISMATCH',
      message: '服务端重开核验返回 verified=false（本地重开字节与服务端放行摘要不匹配）',
      clearClientCache: false,
    };
  }

  const verArtifactId =
    typeof verification.artifactId === 'string' ? verification.artifactId : null;
  const verReleaseId =
    typeof verification.releaseId === 'string' ? verification.releaseId : null;
  const verReceiptId =
    typeof verification.serverReleaseReceiptId === 'string'
      ? verification.serverReleaseReceiptId
      : null;
  const serverReleasedSha256 =
    typeof verification.serverReleasedSha256 === 'string'
      ? verification.serverReleasedSha256
      : null;
  const reopenedLocalSha256 =
    typeof verification.reopenedLocalSha256 === 'string'
      ? verification.reopenedLocalSha256
      : null;

  if (
    verArtifactId !== params.artifactId ||
    verReleaseId !== params.releaseId ||
    verReceiptId !== params.serverReleaseReceiptId
  ) {
    return {
      ok: false,
      status: 409,
      code: 'BINDING_MISMATCH',
      message: '服务端核验回执的 artifactId / releaseId / serverReleaseReceiptId 与本地持久化绑定不匹配',
      clearClientCache: false,
    };
  }

  if (
    serverReleasedSha256 !== params.localSha256 ||
    reopenedLocalSha256 !== params.localSha256
  ) {
    return {
      ok: false,
      status: 409,
      code: 'DIGEST_MISMATCH',
      message: '服务端核验回执的 SHA-256 与本地磁盘实算摘要不一致（Fail-Closed）',
      clearClientCache: false,
    };
  }

  const verifyPolicyEpoch = readPositiveInt(meta?.policyEpoch);
  const verifyControlEpoch = readPositiveInt(meta?.controlEpoch);
  const verifyExplicitReleaseEpoch =
    readPositiveInt(verification.currentReleaseEpoch) ??
    readPositiveInt(meta?.releaseEpoch);

  if (verifyPolicyEpoch === null || verifyControlEpoch === null) {
    return {
      ok: false,
      status: 502,
      code: 'SERVER_EPOCH_MISSING',
      message: '服务端核验响应缺少权威 policyEpoch / controlEpoch 元数据（Fail-Closed）',
      clearClientCache: false,
    };
  }

  const verifyAuthoritativeEpoch = Math.max(
    verifyControlEpoch,
    verifyExplicitReleaseEpoch ?? 0,
  );
  if (params.originalReleaseEpoch < verifyAuthoritativeEpoch) {
    return {
      ok: false,
      status: 410,
      code: 'STALE_DRAFT_REJECTED',
      message: `原导出纪元 originalReleaseEpoch (${params.originalReleaseEpoch}) 已落后于服务端当前权威纪元 (${verifyAuthoritativeEpoch}) 或已被 C01 撤权，即使本地文件字节未改动也禁止打开`,
      clearClientCache: false,
      authoritativeServerEpoch: verifyAuthoritativeEpoch,
    };
  }
  if (params.originalReleaseEpoch > verifyAuthoritativeEpoch) {
    return {
      ok: false,
      status: 409,
      code: 'BINDING_MISMATCH',
      message: `本地绑定 originalReleaseEpoch (${params.originalReleaseEpoch}) 超出服务端权威纪元 (${verifyAuthoritativeEpoch})，疑似本地绑定被篡改（Fail-Closed）`,
      clearClientCache: false,
      authoritativeServerEpoch: verifyAuthoritativeEpoch,
    };
  }

  // 2) Active release & opportunity-partition C01 epoch check via GET /api/v1/artifacts/<id>?mode=preview
  const previewRes = await desktopAuthorizedFetch({
    serverUrl: urlCheck.normalized,
    path: `/api/v1/artifacts/${encodeURIComponent(params.artifactId)}?mode=preview`,
    method: 'GET',
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });

  if (!previewRes.ok) {
    const serverCode = readServerErrorCode(previewRes.payload);
    if (previewRes.unreachable) {
      return {
        ok: false,
        status: previewRes.status,
        code: 'SERVER_UNREACHABLE_FAIL_CLOSED',
        message: `服务端工件权威状态核查不可达（Fail-Closed 拒绝打开）：${previewRes.message}`,
        clearClientCache: false,
      };
    }
    if (previewRes.status === 401) {
      return {
        ok: false,
        status: 401,
        code: 'SESSION_REVOKED_OR_UNAUTHORIZED',
        message: `会话已失权或未认证（HTTP 401）：${previewRes.message}`,
        clearClientCache: true,
      };
    }
    if (previewRes.status === 410) {
      return {
        ok: false,
        status: 410,
        code: serverCode ?? 'ARTIFACT_REVOKED_OR_EPOCH_STALE',
        message: `服务端放行许可已撤销、过期或纪元陈旧（HTTP 410）：${previewRes.message}`,
        clearClientCache: false,
      };
    }
    return {
      ok: false,
      status: previewRes.status,
      code: serverCode ?? 'SERVER_REOPEN_REJECTED',
      message: `服务端工件状态核查拒绝（HTTP ${previewRes.status}）：${previewRes.message}`,
      clearClientCache: previewRes.clearClientCache,
    };
  }

  const pRoot =
    typeof previewRes.payload === 'object' && previewRes.payload !== null
      ? (previewRes.payload as Record<string, unknown>)
      : null;
  const pMeta =
    pRoot?.ok === true && typeof pRoot.meta === 'object' && pRoot.meta !== null
      ? (pRoot.meta as Record<string, unknown>)
      : null;
  const pData =
    pRoot?.ok === true && typeof pRoot.data === 'object' && pRoot.data !== null
      ? (pRoot.data as Record<string, unknown>)
      : null;
  const pArt =
    pData && typeof pData.artifact === 'object' && pData.artifact !== null
      ? (pData.artifact as Record<string, unknown>)
      : null;

  const pPolicyEpoch = readPositiveInt(pMeta?.policyEpoch);
  const pControlEpoch = readPositiveInt(pMeta?.controlEpoch);
  const pExplicitReleaseEpoch =
    readPositiveInt(pArt?.releaseEpoch) ?? readPositiveInt(pMeta?.releaseEpoch);

  if (
    !pArt ||
    pArt.artifactId !== params.artifactId ||
    pArt.releaseId !== params.releaseId ||
    pArt.sha256Digest !== params.localSha256 ||
    pArt.approvalStatus !== 'approved_internal_only' ||
    pPolicyEpoch === null ||
    pControlEpoch === null
  ) {
    return {
      ok: false,
      status: 409,
      code: 'ARTIFACT_REVOKED_OR_EPOCH_STALE',
      message: '服务端最新工件状态与本地绑定不匹配或已非 approved_internal_only（Fail-Closed）',
      clearClientCache: false,
    };
  }

  const finalAuthoritativeEpoch = Math.max(
    verifyAuthoritativeEpoch,
    pControlEpoch,
    pExplicitReleaseEpoch ?? 0,
  );
  if (params.originalReleaseEpoch < finalAuthoritativeEpoch) {
    return {
      ok: false,
      status: 410,
      code: 'STALE_DRAFT_REJECTED',
      message: `原导出纪元 originalReleaseEpoch (${params.originalReleaseEpoch}) 已落后于商机/租户 C01 当前权威纪元 (${finalAuthoritativeEpoch})，已 100% 拒绝重开`,
      clearClientCache: false,
      authoritativeServerEpoch: finalAuthoritativeEpoch,
    };
  }
  if (params.originalReleaseEpoch > finalAuthoritativeEpoch) {
    return {
      ok: false,
      status: 409,
      code: 'BINDING_MISMATCH',
      message: `本地绑定 originalReleaseEpoch (${params.originalReleaseEpoch}) 超过服务端权威纪元 (${finalAuthoritativeEpoch})，拒绝放行`,
      clearClientCache: false,
      authoritativeServerEpoch: finalAuthoritativeEpoch,
    };
  }

  return {
    ok: true,
    status: 200,
    verification: {
      artifactId: params.artifactId,
      releaseId: params.releaseId,
      serverReleaseReceiptId: params.serverReleaseReceiptId,
      serverReleasedSha256,
      reopenedLocalSha256,
      reopenedByteLength:
        readPositiveInt(verification.reopenedByteLength) ??
        new TextEncoder().encode(params.reopenedContentUtf8).byteLength,
      verified: true,
      verifiedAt:
        typeof verification.verifiedAt === 'string'
          ? verification.verifiedAt
          : new Date().toISOString(),
      serverPolicyEpoch: Math.max(verifyPolicyEpoch, pPolicyEpoch),
      serverControlEpoch: Math.max(verifyControlEpoch, pControlEpoch),
      authoritativeServerEpoch: finalAuthoritativeEpoch,
    },
  };
}

/**
 * R0-04a Full Fail-Closed Dual-Gate Reopen Orchestrator:
 * Gate 1: Local disk real SHA-256 & persisted immutable binding check (Rust / sandbox vault).
 * Gate 2: Independent server verification (`POST /api/v1/artifacts/<id>/verify-reopen`
 *         + `GET /api/v1/artifacts/<id>?mode=preview`) confirming unrevoked C01/release epoch.
 * NEVER releases disk content unless BOTH Gate 1 AND Gate 2 succeed!
 */
export async function reopenAndVerifyBoundArtifact(params: {
  filename: string;
  currentReleaseEpoch: number;
  expectedArtifactId?: string | null;
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin?: string | null;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DesktopBoundReopenResult> {
  // Gate 0: Fail closed before touching or revealing any file content if unauthenticated or invalid origin.
  const urlCheck = validateBackendUrl(params.serverUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      status: 0,
      code: 'INVALID_SERVER_ORIGIN',
      message: urlCheck.reason,
      clearClientCache: false,
    };
  }
  if (!params.sessionToken || params.sessionOrigin !== urlCheck.normalized) {
    return {
      ok: false,
      status: 401,
      code: 'SERVER_AUTH_REQUIRED',
      message: '必须凭当前源的有效服务端 Bearer 会话令牌执行重开核验（Fail-Closed，禁止离线自比放行）',
      clearClientCache: true,
    };
  }

  // Gate 1: Local persisted binding + byte-exact disk SHA-256 verification.
  let localReceipt: VerifiedReopenReceipt;
  try {
    localReceipt = await reopenAndVerifyArtifact({
      filename: params.filename,
      currentReleaseEpoch: params.currentReleaseEpoch,
      expectedArtifactId: params.expectedArtifactId ?? null,
    });
  } catch (err) {
    const normalized = normalizeSecurityError(err);
    return {
      ok: false,
      status:
        normalized.code === 'STALE_DRAFT_REJECTED'
          ? 410
          : normalized.code === 'DIGEST_MISMATCH'
            ? 409
            : 400,
      code: normalized.code,
      message: normalized.message,
      clearClientCache: false,
    };
  }

  // Ensure artifact was exported from this exact backend origin if boundOrigin was recorded.
  if (
    localReceipt.bound_origin &&
    localReceipt.bound_origin !== urlCheck.normalized
  ) {
    return {
      ok: false,
      status: 409,
      code: 'ORIGIN_MISMATCH',
      message: `工件原始签发源 (${localReceipt.bound_origin}) 与当前主服务 (${urlCheck.normalized}) 不一致，禁止跨源重开`,
      clearClientCache: false,
    };
  }

  // Gate 2: Independent server revocation & epoch check (content held back until server returns 200 verified).
  const serverRes = await verifyDesktopArtifactReopenWithServer({
    serverUrl: urlCheck.normalized,
    sessionToken: params.sessionToken,
    sessionOrigin: params.sessionOrigin,
    artifactId: localReceipt.artifact_id,
    releaseId: localReceipt.release_id,
    originalReleaseEpoch: localReceipt.original_release_epoch,
    serverReleaseReceiptId: localReceipt.server_release_receipt_id,
    localSha256: localReceipt.sha256,
    reopenedContentUtf8: localReceipt.content,
    abortSignal: params.abortSignal,
    fetchImpl: params.fetchImpl,
  });

  if (!serverRes.ok) {
    return {
      ok: false,
      status: serverRes.status,
      code: serverRes.code,
      message: serverRes.message,
      clearClientCache: serverRes.clearClientCache,
      authoritativeServerEpoch: serverRes.authoritativeServerEpoch,
    };
  }

  return {
    ok: true,
    localReceipt,
    serverVerification: serverRes.verification,
  };
}
