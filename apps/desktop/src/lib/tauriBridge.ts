import { Channel, invoke } from '@tauri-apps/api/core';

export interface SavedArtifactReceipt {
  filename: string;
  absolute_path: string;
  sandbox_dir: string;
  binding_path: string;
  artifact_id: string;
  release_id: string;
  original_release_epoch: number;
  server_release_receipt_id: string;
  bound_origin: string | null;
  sha256: string;
  byte_length: number;
  byte_exact_write_verified: boolean;
}

export interface VerifiedReopenReceipt {
  filename: string;
  absolute_path: string;
  artifact_id: string;
  release_id: string;
  original_release_epoch: number;
  current_release_epoch: number;
  server_release_receipt_id: string;
  bound_origin: string | null;
  content: string;
  sha256: string;
  expected_sha256: string;
  byte_length: number;
  byte_exact_match: boolean;
}

export interface SaveVerifiedArtifactInput {
  filename: string;
  content: string;
  expectedSha256: string;
  artifactId: string;
  releaseId: string;
  originalReleaseEpoch: number;
  serverReleaseReceiptId: string;
  boundOrigin?: string | null;
}

export interface ReopenLocalArtifactInput {
  filename: string;
  currentReleaseEpoch: number;
  expectedArtifactId?: string | null;
  expectedSha256?: string | null;
}

export interface BlockedCapabilityItem {
  capability: string;
  status: string;
  rationale: string;
}

export interface WindowCommandMatrixEntry {
  window: string;
  capability_id: string;
  allowed_commands: string[];
}

export interface CapabilityAuditReport {
  app_identifier: string;
  capability_id: string;
  capability_ids?: string[];
  caller_window: string;
  caller_origin: string;
  allowed_windows: string[];
  allowed_commands: string[];
  window_command_matrix?: WindowCommandMatrixEntry[];
  blocked_capabilities: BlockedCapabilityItem[];
  sandbox_exports_dir: string;
  csp_policy: string;
  symlink_protection: boolean;
  path_traversal_protection: boolean;
  stale_draft_epoch_gate: boolean;
  arbitrary_shell_blocked: boolean;
  unrestricted_fs_blocked: boolean;
}

export interface SecurityCommandError {
  code: string;
  message: string;
}

/**
 * C3 Zero-Credential Sanitized Session View returned by `get_desktop_session_state`.
 * Strictly NEVER contains plaintext `session_token`, Cookie secret, HMAC secret, or loopback proxy handle.
 */
export interface SanitizedSessionView {
  connected: boolean;
  runtime_connected: boolean;
  authenticated: boolean;
  locked: boolean;
  lock_reason: string | null;
  session_generation: number;
  issuer_fingerprint: string | null;
  principal_summary: string | null;
  execution_mode: string;
  transport_mode: string;
  api_base_url: string | null;
  browser_target_url: string | null;
  runtime_pid: number | null;
  allowed_origins: string[];
  clean_exit_state: string;
  pending_revoke_locked: boolean;
}

export interface DesktopApiFetchRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string | null;
  body_base64?: string | null;
  client_request_id?: string | null;
  timeout_ms?: number;
}

export interface DesktopApiFetchResponse {
  status: number;
  status_text: string;
  headers: Record<string, string>;
  body_base64: string;
}

export interface DesktopApiSseOpenRequest {
  method: 'GET' | 'POST';
  path: string;
  headers: Record<string, string>;
  body?: string | null;
  body_base64?: string | null;
  client_stream_id?: string | null;
  timeout_ms?: number;
}

export interface DesktopApiSseOpenResponse {
  stream_id: string;
  status: number;
  headers: Record<string, string>;
}

export interface DesktopApiSseCloseReceipt {
  stream_id: string;
  closed: boolean;
  already_closed: boolean;
}

export type DesktopSseChannelEvent =
  | { kind: 'chunk'; stream_id: string; data_base64: string }
  | { kind: 'end'; stream_id: string; reason: string }
  | { kind: 'error'; stream_id: string; code: string; message: string };

export interface NativeAuthSheetRequest {
  issuerFingerprint: string;
  mode?: 'sign_in' | 'reauth_for_revoke' | 'unlock_check' | 'revoke';
  tenantId?: string;
  actorId?: string;
  targetControlEpoch?: number;
  reasonCode?: string;
}

export interface NativeAuthSheetReceipt {
  sheet_state: string;
  issuer_fingerprint: string;
  authenticated: boolean;
  locked: boolean;
  pending_revoke_locked: boolean;
  lock_reason: string | null;
  revoke_operation_id: string | null;
  disconnected_sse_count: number;
  cancelled_fetch_count: number;
  credentials_exposed_to_webview: boolean;
  message: string;
}

export interface QuickDraftSubmissionRequest {
  draftClientId: string;
  bodyText: string;
  issuerFingerprint?: string | null;
}

export interface QuickDraftReceipt {
  draft_client_id: string;
  accepted: boolean;
  duplicate: boolean;
  byte_length: number;
  sha256: string;
  tasks_delta: number;
}

export interface HideWindowReceipt {
  window: string;
  hidden: boolean;
}

export interface HumanConfirmActionInput {
  action: 'browser_irreversible' | 'pr_merge';
  actionId: string;
  summary: string;
  target: string;
}

export interface HumanConfirmTicketReceipt {
  approved: boolean;
  action: string;
  action_id: string;
  target: string;
  human_confirm_ticket: string;
  issued_at_ms: number;
  expires_at_ms: number;
}

export type RuntimeHygieneAction =
  | { action: 'inspect' }
  | { action: 'run_cache_cleanup' }
  | { action: 'wake_managed_runtime' };

export type RuntimeLifecyclePhase =
  | 'stopped'
  | 'running_managed'
  | 'running_external'
  | 'hibernating'
  | 'hibernated'
  | 'waking'
  | 'locked';

export interface CacheCleanupReport {
  cache_scope: string;
  deleted_files: number;
  deleted_bytes: number;
  deleted_empty_dirs: number;
  remaining_files: number;
  remaining_bytes: number;
  skipped_symlinks: number;
  skipped_protected: number;
  failed_entries: number;
  ttl_secs: number;
  max_bytes: number;
  ran_at_ms: number;
}

export interface RuntimeHygieneSnapshot {
  lifecycle_phase: RuntimeLifecyclePhase;
  runtime_ownership: string;
  accept_first_mouse_enabled: boolean;
  idle_timeout_secs: number;
  idle_elapsed_secs: number;
  hibernation_count: number;
  wake_count: number;
  last_hibernated_at_ms: number | null;
  last_woke_at_ms: number | null;
  active_fetch_count: number;
  active_sse_count: number;
  in_flight_human_confirms: number;
  host_pid: number;
  managed_runtime_pid: number | null;
  host_rss_bytes: number | null;
  host_phys_footprint_bytes: number | null;
  managed_rss_bytes: number | null;
  managed_phys_footprint_bytes: number | null;
  cache_scope: string;
  cache_bytes: number;
  cache_files: number;
  cache_max_bytes: number;
  cache_ttl_secs: number;
  last_cleanup: CacheCleanupReport | null;
  refreshed_session_view: SanitizedSessionView | null;
}

export type UpdaterAction =
  | { action: 'get_status' }
  | { action: 'check' }
  | { action: 'confirm_install_and_relaunch'; pending_token: string };

export type UpdaterStateKind =
  | 'not_configured'
  | 'idle'
  | 'up_to_date'
  | 'update_available'
  | 'installing'
  | 'relaunching';

export interface PendingUpdateSummary {
  channel: string;
  version: string;
  pub_date: string;
  min_os_version: string;
  arch: string;
  artifact_sha256_prefix: string;
  artifact_sha256: string;
  artifact_size_bytes: number;
  release_notes: string;
  pending_token: string;
}

export interface UpdaterStatusSnapshot {
  configured: boolean;
  state: UpdaterStateKind;
  current_version: string;
  update_available: boolean;
  reason_code: string | null;
  message: string;
  pending_update: PendingUpdateSummary | null;
  checked_at_ms: number | null;
  cleaned_stale_staging_dirs: number;
}

export const CONVERGED_DESKTOP_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; font-src 'self'; connect-src 'self' http://127.0.0.1:* http://localhost:*; object-src 'none'; media-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'" as const;

export const ALLOWED_BACKEND_PRESETS = [
  { label: '本机 127.0.0.1:3000', url: 'http://127.0.0.1:3000' },
  { label: '本机 127.0.0.1:3195', url: 'http://127.0.0.1:3195' },
] as const;

export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  const internals = (
    window as unknown as {
      __TAURI_INTERNALS__?: { invoke?: unknown } | null;
    }
  ).__TAURI_INTERNALS__;
  return Boolean(internals && typeof internals.invoke === 'function');
}

/**
 * F05 backend endpoint allowlist check: strictly aligned with converged loopback-only CSP
 * (`connect-src 'self' http://127.0.0.1:* http://localhost:*`).
 */
export function validateBackendUrl(
  rawUrl: string,
): { ok: true; normalized: string } | { ok: false; reason: string } {
  try {
    const trimmed = rawUrl.trim();
    const withoutSlash = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
    if (withoutSlash.endsWith(':')) {
      return {
        ok: false,
        reason:
          '后端 URL 端口不能为空，请填写合法的本机回环 http://127.0.0.1[:<port>] 或 http://localhost[:<port>] 地址',
      };
    }
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost';
    const hasEmbeddedCredentials =
      parsed.username.length > 0 || parsed.password.length > 0;
    const hasInvalidPort = parsed.port === '0';
    const hasExtraParts =
      parsed.pathname !== '/' || parsed.search.length > 0 || parsed.hash.length > 0;
    if (
      parsed.protocol === 'http:' &&
      isLoopback &&
      !hasEmbeddedCredentials &&
      !hasInvalidPort &&
      !hasExtraParts
    ) {
      return { ok: true, normalized: parsed.origin };
    }
    return {
      ok: false,
      reason: `F05 拒绝未授权后端来源：${parsed.origin}（原生 CSP 仅允许本机回环 http://127.0.0.1:<port> 或 http://localhost:<port>）`,
    };
  } catch {
    return { ok: false, reason: '后端 URL 格式无效，请填写合法的本机回环 http://127.0.0.1:<port> 或 http://localhost:<port> 地址' };
  }
}

async function computeSha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function computeSha256Hex(content: string): Promise<string> {
  return computeSha256HexBytes(new TextEncoder().encode(content));
}

function sanitizeDiagnosticText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:p1tok|p1hcsec|sess)_[A-Za-z0-9._-]+/g, '[REDACTED_SECRET]')
    .replace(/[\r\n\0]+/g, ' ')
    .slice(0, 512);
}

/**
 * P2-04: Explicit allowlist of known security/runtime error codes mapped to static sanitized messages.
 * Any code NOT in this registry (and any dynamic `message` fragment) is converged to fixed
 * `UNEXPECTED_RUNTIME_ERROR` so untrusted strings are NEVER echoed to the UI!
 */
const KNOWN_SECURITY_ERROR_MESSAGES: Record<string, string> = {
  PATH_TRAVERSAL_REJECTED: 'PATH_TRAVERSAL_REJECTED',
  STALE_DRAFT_REJECTED: 'STALE_DRAFT_REJECTED',
  DIGEST_MISMATCH: 'DIGEST_MISMATCH',
  BINDING_METADATA_MISSING: 'BINDING_METADATA_MISSING',
  BINDING_MISMATCH: 'BINDING_MISMATCH',
  ARTIFACT_NOT_FOUND: 'ARTIFACT_NOT_FOUND',
  INVALID_FILENAME: 'INVALID_FILENAME',
  INVALID_ARTIFACT_ID: 'INVALID_ARTIFACT_ID',
  INVALID_RELEASE_ID: 'INVALID_RELEASE_ID',
  INVALID_EPOCH: 'INVALID_EPOCH',
  INVALID_RECEIPT_ID: 'INVALID_RECEIPT_ID',
  INVALID_DIGEST_FORMAT: 'INVALID_DIGEST_FORMAT',
  INVALID_BOUND_ORIGIN: 'INVALID_BOUND_ORIGIN',
  EMPTY_ARTIFACT: 'EMPTY_ARTIFACT',
  UNAUTHORIZED_WINDOW: 'UNAUTHORIZED_WINDOW',
  UNAUTHORIZED_ORIGIN: 'UNAUTHORIZED_ORIGIN',
  UNAUTHORIZED_COMMAND: 'UNAUTHORIZED_COMMAND',
  UNAUTHORIZED_WINDOW_COMMAND: 'UNAUTHORIZED_WINDOW_COMMAND',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  SESSION_REVOKED_OR_LOCKED: 'SESSION_REVOKED_OR_LOCKED',
  SESSION_CREDENTIALS_MISSING: 'SESSION_CREDENTIALS_MISSING',
  PENDING_REVOKE_LOCK_ACTIVE: 'PENDING_REVOKE_LOCK_ACTIVE',
  REVOKE_LOCK_CONFLICT: 'REVOKE_LOCK_CONFLICT',
  REVOKE_LOCK_PERSIST_FAILED: 'REVOKE_LOCK_PERSIST_FAILED',
  REVOKE_TARGET_MISMATCH: 'REVOKE_TARGET_MISMATCH',
  REVOKE_SCOPE_MISMATCH: 'REVOKE_SCOPE_MISMATCH',
  INVALID_TARGET_CONTROL_EPOCH: 'INVALID_TARGET_CONTROL_EPOCH',
  INVALID_ISSUER_FINGERPRINT: 'INVALID_ISSUER_FINGERPRINT',
  INVALID_SESSION_VIEW: 'INVALID_SESSION_VIEW',
  CREDENTIAL_LEAK_BLOCKED: 'CREDENTIAL_LEAK_BLOCKED',
  INVALID_RUNTIME_ORIGIN: 'INVALID_RUNTIME_ORIGIN',
  RUNTIME_INVALID_LOOPBACK_URL: 'RUNTIME_INVALID_LOOPBACK_URL',
  RUNTIME_UNREACHABLE: 'RUNTIME_UNREACHABLE',
  RUNTIME_UNHEALTHY: 'RUNTIME_UNHEALTHY',
  RUNTIME_MALFORMED_HEALTH_PAYLOAD: 'RUNTIME_MALFORMED_HEALTH_PAYLOAD',
  PLANE1_RUNTIME_UNAVAILABLE: 'PLANE1_RUNTIME_UNAVAILABLE',
  HUMAN_CONFIRMATION_DECLINED: 'HUMAN_CONFIRMATION_DECLINED',
  INVALID_HUMAN_CONFIRM_RECEIPT: 'INVALID_HUMAN_CONFIRM_RECEIPT',
  IPC_FETCH_TIMEOUT: 'IPC_FETCH_TIMEOUT',
  IPC_REQUEST_CANCELLED: 'IPC_REQUEST_CANCELLED',
  IPC_SSE_CANCELLED: 'IPC_SSE_CANCELLED',
  IPC_SSE_OPEN_TIMEOUT: 'IPC_SSE_OPEN_TIMEOUT',
  IPC_BODY_TOO_LARGE: 'IPC_BODY_TOO_LARGE',
  INVALID_IPC_PATH: 'INVALID_IPC_PATH',
  RESPONSE_TRUNCATED: 'RESPONSE_TRUNCATED',
  STREAM_TRUNCATED: 'STREAM_TRUNCATED',
  SSE_EARLY_BUFFER_LIMIT_EXCEEDED: 'SSE_EARLY_BUFFER_LIMIT_EXCEEDED',
  NATIVE_AUTH_SHEET_UNAVAILABLE: 'NATIVE_AUTH_SHEET_UNAVAILABLE',
  QUICK_CAPTURE_UNAVAILABLE: 'QUICK_CAPTURE_UNAVAILABLE',
  RUNTIME_REAP_TIMEOUT: 'RUNTIME_REAP_TIMEOUT',
  RUNTIME_INSTANCE_CHANGED: 'RUNTIME_INSTANCE_CHANGED',
  RUNTIME_NOT_STARTED: 'RUNTIME_NOT_STARTED',
  CACHE_ROOT_SYMLINK_REJECTED: 'CACHE_ROOT_SYMLINK_REJECTED',
  CACHE_ROOT_OVERLAP_FORBIDDEN: 'CACHE_ROOT_OVERLAP_FORBIDDEN',
  CACHE_ROOT_INVALID: 'CACHE_ROOT_INVALID',
  HYGIENE_UNAVAILABLE: 'HYGIENE_UNAVAILABLE',
  HYGIENE_TASK_JOIN_ERROR: 'HYGIENE_TASK_JOIN_ERROR',
  UPDATER_NOT_CONFIGURED: '未配置发布公钥（Fail-Closed 默认关闭）',
  UPDATER_PUBKEY_INVALID: 'UPDATER_PUBKEY_INVALID',
  UPDATER_ENTROPY_FAILED: 'UPDATER_ENTROPY_FAILED',
  UPDATER_LOCK_POISONED: 'UPDATER_LOCK_POISONED',
  UPDATER_PLATFORM_UNSUPPORTED: 'UPDATER_PLATFORM_UNSUPPORTED',
  UPDATER_TASK_JOIN_ERROR: 'UPDATER_TASK_JOIN_ERROR',
  UPDATER_REQUIRES_APP_BUNDLE: 'UPDATER_REQUIRES_APP_BUNDLE',
  UPDATER_APP_TRANSLOCATED: 'UPDATER_APP_TRANSLOCATED',
  UPDATER_INSTALL_DIR_NOT_WRITABLE: 'UPDATER_INSTALL_DIR_NOT_WRITABLE',
  UPDATER_STAGING_CREATE_FAILED: 'UPDATER_STAGING_CREATE_FAILED',
  UPDATER_WORKSPACE_INVALID: 'UPDATER_WORKSPACE_INVALID',
  UPDATE_WORKSPACE_PERMISSIONS_INVALID: 'UPDATE_WORKSPACE_PERMISSIONS_INVALID',
  UPDATER_LOCK_FAILED: 'UPDATER_LOCK_FAILED',
  UPDATE_URL_NOT_ALLOWLISTED: 'UPDATE_URL_NOT_ALLOWLISTED',
  UPDATE_REDIRECT_REJECTED: 'UPDATE_REDIRECT_REJECTED',
  UPDATE_MANIFEST_INVALID: 'UPDATE_MANIFEST_INVALID',
  UPDATE_MANIFEST_TOO_LARGE: 'UPDATE_MANIFEST_TOO_LARGE',
  UPDATE_ARCH_MISMATCH: 'UPDATE_ARCH_MISMATCH',
  UPDATE_SIGNATURE_INVALID: 'UPDATE_SIGNATURE_INVALID',
  UPDATE_CURRENT_VERSION_INVALID: 'UPDATE_CURRENT_VERSION_INVALID',
  UPDATE_DOWNGRADE_REJECTED: 'UPDATE_DOWNGRADE_REJECTED',
  UPDATE_OS_VERSION_UNSUPPORTED: 'UPDATE_OS_VERSION_UNSUPPORTED',
  UPDATE_HTTP_STATUS_INVALID: 'UPDATE_HTTP_STATUS_INVALID',
  UPDATE_NETWORK_ERROR: 'UPDATE_NETWORK_ERROR',
  UPDATE_NETWORK_TIMEOUT: 'UPDATE_NETWORK_TIMEOUT',
  UPDATE_IO_ERROR: 'UPDATE_IO_ERROR',
  UPDATE_ARTIFACT_TOO_LARGE: 'UPDATE_ARTIFACT_TOO_LARGE',
  UPDATE_SHA256_MISMATCH: 'UPDATE_SHA256_MISMATCH',
  UPDATE_ARCHIVE_SYMLINK_ESCAPE: 'UPDATE_ARCHIVE_SYMLINK_ESCAPE',
  UPDATE_ARCHIVE_TOO_LARGE: 'UPDATE_ARCHIVE_TOO_LARGE',
  UPDATE_ARCHIVE_SIZE_MISMATCH: 'UPDATE_ARCHIVE_SIZE_MISMATCH',
  UPDATE_ARCHIVE_UNSUPPORTED_METHOD: 'UPDATE_ARCHIVE_UNSUPPORTED_METHOD',
  UPDATE_ARCHIVE_BOMB_OR_INVALID: 'UPDATE_ARCHIVE_BOMB_OR_INVALID',
  UPDATE_ARCHIVE_HARDLINK_REJECTED: 'UPDATE_ARCHIVE_HARDLINK_REJECTED',
  UPDATE_EXTRACT_FAILED: 'UPDATE_EXTRACT_FAILED',
  UPDATE_INFO_PLIST_INVALID: 'UPDATE_INFO_PLIST_INVALID',
  UPDATE_CODESIGN_ANCHOR_UNAVAILABLE: 'UPDATE_CODESIGN_ANCHOR_UNAVAILABLE',
  UPDATE_CODESIGN_DOWNGRADE_REJECTED: 'UPDATE_CODESIGN_DOWNGRADE_REJECTED',
  UPDATE_CODESIGN_INVALID: 'UPDATE_CODESIGN_INVALID',
  UPDATE_TOKEN_INVALID: 'UPDATE_TOKEN_INVALID',
  UPDATE_ALREADY_IN_PROGRESS: 'UPDATE_ALREADY_IN_PROGRESS',
  UPDATE_USER_CANCELLED: 'UPDATE_USER_CANCELLED',
  UPDATE_OS_CONFIRM_FAILED: 'UPDATE_OS_CONFIRM_FAILED',
  UPDATE_OS_CONFIRM_UNSUPPORTED: 'UPDATE_OS_CONFIRM_UNSUPPORTED',
  UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP:
    '应用所在磁盘卷不支持原子替换（请移至本机 APFS/HFS+ 应用程序卷后重试）',
  UPDATE_SWAP_FAILED: 'UPDATE_SWAP_FAILED',
  UPDATE_RELAUNCH_SPAWN_FAILED: 'UPDATE_RELAUNCH_SPAWN_FAILED',
  UPDATE_RELAUNCH_NONZERO_EXIT: 'UPDATE_RELAUNCH_NONZERO_EXIT',
  INVALID_UPDATER_SNAPSHOT: 'INVALID_UPDATER_SNAPSHOT',
  PATH_LEAK_BLOCKED: 'PATH_LEAK_BLOCKED',
  REQUEST_ABORTED: 'REQUEST_ABORTED',
  IO_ERROR: 'IO_ERROR',
};

export function normalizeSecurityError(err: unknown): SecurityCommandError {
  if (err && typeof err === 'object' && 'code' in err) {
    const rawCode = String((err as { code: unknown }).code).trim();
    if (Object.prototype.hasOwnProperty.call(KNOWN_SECURITY_ERROR_MESSAGES, rawCode)) {
      return {
        code: rawCode,
        message: KNOWN_SECURITY_ERROR_MESSAGES[rawCode]!,
      };
    }
    return {
      code: 'UNEXPECTED_RUNTIME_ERROR',
      message: 'UNEXPECTED_RUNTIME_ERROR',
    };
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return {
      code: 'REQUEST_ABORTED',
      message: 'REQUEST_ABORTED',
    };
  }
  // P2-04: Never echo arbitrary raw unknown error text or dynamic fragments!
  return {
    code: 'UNEXPECTED_RUNTIME_ERROR',
    message: 'UNEXPECTED_RUNTIME_ERROR',
  };
}

export async function probeBackendHealth(
  backendUrl: string,
  sessionToken?: string | null,
  options?: { sessionOrigin?: string | null; abortSignal?: AbortSignal },
): Promise<{ reachable: boolean; statusText: string; checkedAt: string }> {
  const checkedAt = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const validation = validateBackendUrl(backendUrl);
  if (!validation.ok) {
    return {
      reachable: false,
      statusText: validation.reason,
      checkedAt,
    };
  }

  // P1-01: In Tauri Desktop runtime, WebView JS MUST NEVER attach Bearer credentials directly.
  if (isTauriRuntime()) {
    return {
      reachable: false,
      statusText: 'Tauri 桌面模式由 Rust 原生 IPC 托管认证与健康状态（WebView 零 Bearer 直连）',
      checkedAt,
    };
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Client-Device-Type': 'desktop_tauri',
  };
  // P0-5 + E04: ONLY attach Bearer token when sessionOrigin is explicitly provided AND matches target backend origin!
  const originMatches =
    Boolean(options?.sessionOrigin) &&
    (() => {
      const originCheck = validateBackendUrl(options!.sessionOrigin!);
      return originCheck.ok && originCheck.normalized === validation.normalized;
    })();
  if (sessionToken && sessionToken.trim().length > 0 && originMatches) {
    headers.Authorization = `Bearer ${sessionToken.trim()}`;
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (options?.abortSignal) {
    if (options.abortSignal.aborted) {
      controller.abort();
    } else {
      options.abortSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  const timer = globalThis.setTimeout(() => controller.abort(), 1600);
  try {
    const res = await fetch(`${validation.normalized}/api/v1/health`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (res.ok) {
      return {
        reachable: true,
        statusText: `已连通 ${validation.normalized} (HTTP ${res.status})`,
        checkedAt,
      };
    }
    return {
      reachable: false,
      statusText: `主服务返回 HTTP ${res.status}，控制面与受控写操作拒绝本地假成功`,
      checkedAt,
    };
  } catch {
    return {
      reachable: false,
      statusText: `主服务 ${validation.normalized} 暂不可达（OFFLINE_UNAUTHENTICATED：禁止本地假登录与假撤权）`,
      checkedAt,
    };
  } finally {
    globalThis.clearTimeout(timer);
    options?.abortSignal?.removeEventListener('abort', onAbort);
  }
}

interface PreviewArtifactBinding {
  filename: string;
  artifact_id: string;
  release_id: string;
  original_release_epoch: number;
  server_release_receipt_id: string;
  bound_origin: string | null;
  sha256: string;
  byte_length: number;
}

// Ephemeral in-memory fallback ONLY when opened in a pure browser Vite preview without Tauri host.
// Mirrors Rust .f04-bindings persistence strictly so preview mode cannot synthesize/self-compare epochs.
const previewMemoryVault = new Map<string, Uint8Array>();
const previewBindingVault = new Map<string, PreviewArtifactBinding>();

const ALLOWED_PREVIEW_EXTENSIONS = new Set(['md', 'txt', 'json', 'html', 'csv']);

function assertPreviewSafeFilename(filename: string): void {
  if (!filename || filename.length > 128) {
    throw {
      code: 'INVALID_FILENAME',
      message: 'Filename must be 1..=128 characters',
    } satisfies SecurityCommandError;
  }
  if (
    filename.includes('\0') ||
    filename.includes('..') ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes(':') ||
    filename.startsWith('.')
  ) {
    throw {
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Path traversal rejected in preview guard: '${filename}'`,
    } satisfies SecurityCommandError;
  }
  if (!/^[A-Za-z0-9._-]+$/.test(filename)) {
    throw {
      code: 'INVALID_FILENAME',
      message: "Filename may only contain ASCII letters, digits, '.', '_', and '-'",
    } satisfies SecurityCommandError;
  }
  const dotIdx = filename.lastIndexOf('.');
  const ext = dotIdx >= 0 ? filename.slice(dotIdx + 1).toLowerCase() : '';
  if (!ALLOWED_PREVIEW_EXTENSIONS.has(ext)) {
    throw {
      code: 'INVALID_FILENAME',
      message: `Unsupported deliverable extension '.${ext}'`,
    } satisfies SecurityCommandError;
  }
}

function assertPreviewProvenance(input: {
  artifactId: string;
  releaseId: string;
  originalReleaseEpoch: number;
  serverReleaseReceiptId: string;
  expectedSha256: string;
}): void {
  if (!/^art_[a-z0-9_-]{2,124}$/.test(input.artifactId.trim())) {
    throw {
      code: 'INVALID_ARTIFACT_ID',
      message: 'artifact_id must match ^art_[a-z0-9_-]+$ (6..=128 chars)',
    } satisfies SecurityCommandError;
  }
  if (!/^rel_[a-z0-9_-]{2,124}$/.test(input.releaseId.trim())) {
    throw {
      code: 'INVALID_RELEASE_ID',
      message: 'release_id must match ^rel_[a-z0-9_-]+$ (6..=128 chars)',
    } satisfies SecurityCommandError;
  }
  if (!Number.isInteger(input.originalReleaseEpoch) || input.originalReleaseEpoch < 1) {
    throw {
      code: 'INVALID_EPOCH',
      message: 'original_release_epoch must be a positive integer (>= 1)',
    } satisfies SecurityCommandError;
  }
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(input.serverReleaseReceiptId.trim())) {
    throw {
      code: 'INVALID_RECEIPT_ID',
      message: 'server_release_receipt_id must be 6..=128 safe ASCII characters',
    } satisfies SecurityCommandError;
  }
  if (!/^[0-9a-f]{64}$/.test(input.expectedSha256.trim())) {
    throw {
      code: 'INVALID_DIGEST_FORMAT',
      message: 'expected_sha256 must be a lowercase 64-char SHA-256 hex digest',
    } satisfies SecurityCommandError;
  }
}

export function clearPreviewArtifactVaultForTest(): void {
  previewMemoryVault.clear();
  previewBindingVault.clear();
}

export function tamperPreviewArtifactBytesForTest(
  filename: string,
  mutatedBytes: Uint8Array,
): void {
  previewMemoryVault.set(filename, new Uint8Array(mutatedBytes));
}

export function dropPreviewArtifactBindingForTest(filename: string): void {
  previewBindingVault.delete(filename);
}

export async function saveVerifiedArtifact(
  input: SaveVerifiedArtifactInput,
): Promise<SavedArtifactReceipt> {
  if (isTauriRuntime()) {
    return invoke<SavedArtifactReceipt>('save_verified_artifact', {
      filename: input.filename,
      content: input.content,
      expected_sha256: input.expectedSha256,
      artifact_id: input.artifactId,
      release_id: input.releaseId,
      original_release_epoch: input.originalReleaseEpoch,
      server_release_receipt_id: input.serverReleaseReceiptId,
      bound_origin: input.boundOrigin ?? null,
    });
  }

  assertPreviewSafeFilename(input.filename);
  assertPreviewProvenance(input);

  const rawBytes = new TextEncoder().encode(input.content);
  if (rawBytes.byteLength === 0) {
    throw {
      code: 'EMPTY_ARTIFACT',
      message: 'Artifact payload cannot be empty',
    } satisfies SecurityCommandError;
  }
  const actual = await computeSha256HexBytes(rawBytes);
  if (actual !== input.expectedSha256.trim()) {
    throw {
      code: 'DIGEST_MISMATCH',
      message: `Pre-save SHA-256 mismatch: expected ${input.expectedSha256}, got ${actual}`,
    } satisfies SecurityCommandError;
  }
  const rawOrigin = input.boundOrigin?.trim() || null;
  let canonicalOrigin: string | null = null;
  if (rawOrigin) {
    const check = validateBackendUrl(rawOrigin);
    if (!check.ok) {
      throw {
        code: 'INVALID_BOUND_ORIGIN',
        message: check.reason,
      } satisfies SecurityCommandError;
    }
    canonicalOrigin = check.normalized;
  }

  const binding: PreviewArtifactBinding = {
    filename: input.filename,
    artifact_id: input.artifactId.trim(),
    release_id: input.releaseId.trim(),
    original_release_epoch: input.originalReleaseEpoch,
    server_release_receipt_id: input.serverReleaseReceiptId.trim(),
    bound_origin: canonicalOrigin,
    sha256: actual,
    byte_length: rawBytes.byteLength,
  };
  previewMemoryVault.set(input.filename, rawBytes);
  previewBindingVault.set(input.filename, binding);

  return {
    filename: input.filename,
    absolute_path: `/preview-sandbox/exports/${input.filename}`,
    sandbox_dir: '/preview-sandbox/exports',
    binding_path: `/preview-sandbox/exports/.f04-bindings/${input.filename}.binding.json`,
    artifact_id: binding.artifact_id,
    release_id: binding.release_id,
    original_release_epoch: binding.original_release_epoch,
    server_release_receipt_id: binding.server_release_receipt_id,
    bound_origin: binding.bound_origin,
    sha256: actual,
    byte_length: rawBytes.byteLength,
    byte_exact_write_verified: true,
  };
}

/**
 * Local disk/sandbox reopen verifier:
 * Reads persisted immutable binding (`artifact_id`, `original_release_epoch`, `sha256`)
 * instead of accepting a caller-synthesized `artifactEpoch`.
 * Callers MUST pair this with independent server verification before opening/displaying content.
 */
export async function reopenAndVerifyArtifact(
  input: ReopenLocalArtifactInput,
): Promise<VerifiedReopenReceipt> {
  if (isTauriRuntime()) {
    return invoke<VerifiedReopenReceipt>('reopen_and_verify_artifact', {
      filename: input.filename,
      current_release_epoch: input.currentReleaseEpoch,
      expected_artifact_id: input.expectedArtifactId ?? null,
      expected_sha256: input.expectedSha256 ?? null,
    });
  }

  assertPreviewSafeFilename(input.filename);
  if (!Number.isInteger(input.currentReleaseEpoch) || input.currentReleaseEpoch < 1) {
    throw {
      code: 'INVALID_EPOCH',
      message: 'current_release_epoch must be a positive integer (>= 1)',
    } satisfies SecurityCommandError;
  }

  const stored = previewMemoryVault.get(input.filename);
  const binding = previewBindingVault.get(input.filename);
  if (!binding) {
    if (stored === undefined) {
      throw {
        code: 'ARTIFACT_NOT_FOUND',
        message: `Artifact '${input.filename}' not found in preview vault`,
      } satisfies SecurityCommandError;
    }
    throw {
      code: 'BINDING_METADATA_MISSING',
      message: `Immutable artifact binding metadata missing for '${input.filename}'`,
    } satisfies SecurityCommandError;
  }

  if (input.expectedArtifactId && binding.artifact_id !== input.expectedArtifactId.trim()) {
    throw {
      code: 'BINDING_MISMATCH',
      message: `Persisted artifact_id '${binding.artifact_id}' does not match expected '${input.expectedArtifactId}'`,
    } satisfies SecurityCommandError;
  }

  if (binding.original_release_epoch < input.currentReleaseEpoch) {
    throw {
      code: 'STALE_DRAFT_REJECTED',
      message: `Stale or revoked artifact rejected: persisted original_release_epoch (${binding.original_release_epoch}) < current_release_epoch (${input.currentReleaseEpoch}) for artifact '${binding.artifact_id}'`,
    } satisfies SecurityCommandError;
  }

  if (stored === undefined) {
    throw {
      code: 'ARTIFACT_NOT_FOUND',
      message: `Artifact '${input.filename}' not found in preview vault`,
    } satisfies SecurityCommandError;
  }

  const actual = await computeSha256HexBytes(stored);
  if (actual !== binding.sha256 || stored.byteLength !== binding.byte_length) {
    throw {
      code: 'DIGEST_MISMATCH',
      message: `Reopened file failed byte-for-byte SHA-256 verification against persisted binding: bound ${binding.sha256}, disk has ${actual}`,
    } satisfies SecurityCommandError;
  }

  if (input.expectedSha256 && actual !== input.expectedSha256.trim()) {
    throw {
      code: 'DIGEST_MISMATCH',
      message: `Expected ${input.expectedSha256}, got ${actual}`,
    } satisfies SecurityCommandError;
  }

  const content = new TextDecoder('utf-8', { fatal: true }).decode(stored);
  return {
    filename: input.filename,
    absolute_path: `/preview-sandbox/exports/${input.filename}`,
    artifact_id: binding.artifact_id,
    release_id: binding.release_id,
    original_release_epoch: binding.original_release_epoch,
    current_release_epoch: input.currentReleaseEpoch,
    server_release_receipt_id: binding.server_release_receipt_id,
    bound_origin: binding.bound_origin,
    content,
    sha256: actual,
    expected_sha256: binding.sha256,
    byte_length: stored.byteLength,
    byte_exact_match: true,
  };
}

export async function inspectCapabilities(): Promise<CapabilityAuditReport> {
  if (isTauriRuntime()) {
    return invoke<CapabilityAuditReport>('inspect_capabilities');
  }

  return {
    app_identifier: 'com.opcorbit.harness.desktop',
    capability_id: 'opcorbit-minimal-main (browser-preview-fallback)',
    capability_ids: ['opcorbit-minimal-main', 'opcorbit-quick-capture'],
    caller_window: 'main',
    caller_origin: typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:1420',
    allowed_windows: ['main', 'quick-capture'],
    allowed_commands: [
      'save_verified_artifact',
      'reopen_and_verify_artifact',
      'inspect_capabilities',
      'get_desktop_session_state',
      'desktop_api_fetch',
      'desktop_api_sse_open',
      'desktop_api_sse_close',
      'confirm_human_action',
      'open_native_auth_sheet',
    ],
    window_command_matrix: [
      {
        window: 'main',
        capability_id: 'opcorbit-minimal-main',
        allowed_commands: [
          'save_verified_artifact',
          'reopen_and_verify_artifact',
          'inspect_capabilities',
          'get_desktop_session_state',
          'desktop_api_fetch',
          'desktop_api_sse_open',
          'desktop_api_sse_close',
          'confirm_human_action',
          'open_native_auth_sheet',
        ],
      },
      {
        window: 'quick-capture',
        capability_id: 'opcorbit-quick-capture',
        allowed_commands: ['submit_quick_draft', 'hide_quick_capture'],
      },
    ],
    blocked_capabilities: [
      {
        capability: 'shell:allow-execute',
        status: 'DENIED',
        rationale: '未安装 tauri-plugin-shell，禁止渲染层执行任何宿主机命令或子进程',
      },
      {
        capability: 'fs:allow-read-file (unrestricted)',
        status: 'DENIED',
        rationale: '未安装 tauri-plugin-fs，仅允许通过自定义命令访问应用沙箱 exports 子目录',
      },
      {
        capability: 'fs:allow-write-file (unrestricted)',
        status: 'DENIED',
        rationale: '写盘前强校验 SHA-256、白名单文件名、禁止路径穿越与符号链接',
      },
    ],
    sandbox_exports_dir: '/preview-sandbox/exports',
    csp_policy: CONVERGED_DESKTOP_CSP,
    symlink_protection: true,
    path_traversal_protection: true,
    stale_draft_epoch_gate: true,
    arbitrary_shell_blocked: true,
    unrestricted_fs_blocked: true,
  };
}

interface DesktopPreviewWindowBridges {
  __OPCORBIT_PLANE1_HOST_BRIDGE__?: {
    getSessionToken: () => string;
  };
  __OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__?: {
    apiBaseUrl: string;
    executionMode?: string;
    browserTargetUrl?: string;
  };
  __OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__?: {
    requestHumanConfirmToken: (ctx: {
      action: 'browser_irreversible' | 'pr_merge';
      actionId: string;
      summary: string;
      target: string;
    }) => Promise<string | null> | string | null;
  };
}

const ALLOWED_BOOTSTRAP_EXECUTION_MODES = new Set([
  'byos_internal_self_use',
  'byok',
  'n1x_vllm',
]);

const FORBIDDEN_SESSION_VIEW_SECRET_KEYS = [
  'session_token',
  'sessionToken',
  'human_confirm_hmac_secret',
  'humanConfirmHmacSecret',
  'human_confirm_token',
  'humanConfirmToken',
  'cookie',
  'authorization',
  'bearer_assertion',
  'proxy_handle',
  'proxyHandle',
] as const;

const FORBIDDEN_IPC_REQUEST_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-opcorbit-session-token',
]);

function encodeBytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return globalThis.btoa(binary);
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const clean = b64.trim();
  if (!clean) return new Uint8Array(0);
  const binary = globalThis.atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function validateSanitizedSessionView(raw: unknown): SanitizedSessionView {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw {
      code: 'INVALID_SESSION_VIEW',
      message: 'Native get_desktop_session_state returned an empty or non-object payload',
    } satisfies SecurityCommandError;
  }
  const rec = raw as Record<string, unknown>;
  for (const forbidden of FORBIDDEN_SESSION_VIEW_SECRET_KEYS) {
    if (forbidden in rec && rec[forbidden] !== undefined) {
      throw {
        code: 'CREDENTIAL_LEAK_BLOCKED',
        message: `C3 violation: get_desktop_session_state unexpectedly contained secret field '${forbidden}'`,
      } satisfies SecurityCommandError;
    }
  }

  let normalizedApiBase: string | null = null;
  if (typeof rec.api_base_url === 'string' && rec.api_base_url.trim().length > 0) {
    const urlCheck = validateBackendUrl(rec.api_base_url);
    if (!urlCheck.ok) {
      // P2-D: Always emit static sanitized message without echoing input/normalized origin!
      throw {
        code: 'INVALID_RUNTIME_ORIGIN',
        message: 'INVALID_RUNTIME_ORIGIN',
      } satisfies SecurityCommandError;
    }
    normalizedApiBase = urlCheck.normalized;
  }

  const executionMode =
    typeof rec.execution_mode === 'string' ? rec.execution_mode.trim() : '';
  if (!ALLOWED_BOOTSTRAP_EXECUTION_MODES.has(executionMode)) {
    throw {
      code: 'INVALID_SESSION_VIEW',
      message: 'Native get_desktop_session_state returned unsupported execution_mode',
    } satisfies SecurityCommandError;
  }

  let browserTargetUrl: string | null = null;
  if (typeof rec.browser_target_url === 'string' && rec.browser_target_url.trim().length > 0) {
    const rawTarget = rec.browser_target_url.trim();
    let parsedOrigin = '';
    try {
      parsedOrigin = new URL(rawTarget).origin;
    } catch {
      throw {
        code: 'INVALID_SESSION_VIEW',
        message: 'Native get_desktop_session_state returned an invalid browser_target_url',
      } satisfies SecurityCommandError;
    }
    if (normalizedApiBase && parsedOrigin !== normalizedApiBase) {
      throw {
        code: 'INVALID_SESSION_VIEW',
        message: 'Native browser_target_url origin does not match loopback runtime',
      } satisfies SecurityCommandError;
    }
    browserTargetUrl = rawTarget;
  }

  const allowedOrigins = Array.isArray(rec.allowed_origins)
    ? rec.allowed_origins.filter((item): item is string => typeof item === 'string')
    : [];
  const runtimePid =
    typeof rec.runtime_pid === 'number' && Number.isInteger(rec.runtime_pid)
      ? rec.runtime_pid
      : null;

  return {
    connected: rec.connected === true,
    runtime_connected:
      typeof rec.runtime_connected === 'boolean'
        ? rec.runtime_connected
        : rec.connected === true,
    authenticated: rec.authenticated === true,
    locked: rec.locked === true,
    lock_reason: typeof rec.lock_reason === 'string' ? rec.lock_reason : null,
    session_generation:
      typeof rec.session_generation === 'number' &&
      Number.isInteger(rec.session_generation) &&
      rec.session_generation >= 0
        ? rec.session_generation
        : 0,
    issuer_fingerprint:
      typeof rec.issuer_fingerprint === 'string' ? rec.issuer_fingerprint : null,
    principal_summary:
      typeof rec.principal_summary === 'string' ? rec.principal_summary : null,
    execution_mode: executionMode,
    transport_mode:
      typeof rec.transport_mode === 'string' && rec.transport_mode.trim().length > 0
        ? rec.transport_mode.trim()
        : 'tauri_ipc_zero_credential',
    api_base_url: normalizedApiBase,
    browser_target_url: browserTargetUrl,
    runtime_pid: runtimePid,
    allowed_origins: allowedOrigins,
    clean_exit_state:
      typeof rec.clean_exit_state === 'string' ? rec.clean_exit_state : 'missing',
    pending_revoke_locked: rec.pending_revoke_locked === true,
  };
}

/**
 * Fetches C3 sanitized desktop session state (`get_desktop_session_state`).
 * Strictly NEVER exposes plaintext `session_token`, Cookie secret, or loopback proxy handle.
 */
export async function getDesktopSessionState(): Promise<SanitizedSessionView> {
  if (isTauriRuntime()) {
    const raw = await invoke<unknown>('get_desktop_session_state');
    return validateSanitizedSessionView(raw);
  }

  if (typeof window !== 'undefined') {
    const w = window as unknown as DesktopPreviewWindowBridges;
    const cfg = w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__;
    if (cfg?.apiBaseUrl) {
      const check = validateBackendUrl(cfg.apiBaseUrl);
      if (!check.ok) {
        // P2-D: Always emit static sanitized message without echoing input/normalized origin!
        throw {
          code: 'INVALID_RUNTIME_ORIGIN',
          message: 'INVALID_RUNTIME_ORIGIN',
        } satisfies SecurityCommandError;
      }
      return {
        connected: true,
        runtime_connected: true,
        authenticated: true,
        locked: false,
        lock_reason: null,
        session_generation: 1,
        issuer_fingerprint: null,
        principal_summary: 'browser-preview-session',
        execution_mode: cfg.executionMode ?? 'byos_internal_self_use',
        transport_mode: 'browser_preview_bridge',
        api_base_url: check.normalized,
        browser_target_url:
          cfg.browserTargetUrl ??
          `${check.normalized}/__local-browser-target?tag=desktop-live`,
        runtime_pid: null,
        allowed_origins: [
          'tauri://localhost',
          'http://tauri.localhost',
          'http://127.0.0.1:*',
          'http://localhost:*',
        ],
        clean_exit_state: 'clean',
        pending_revoke_locked: false,
      };
    }
  }

  throw {
    code: 'PLANE1_RUNTIME_UNAVAILABLE',
    message:
      '未检测到 Tauri 托管的本地 Plane 1 运行时或带外主机桥接（拒绝回退至样例数据）。',
  } satisfies SecurityCommandError;
}

export interface DesktopIpcChannelLike<T> {
  onmessage: ((message: T) => void) | null;
}

export interface DesktopIpcFetchOptions {
  invokeImpl?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  createChannelImpl?: () => DesktopIpcChannelLike<DesktopSseChannelEvent>;
  defaultTimeoutMs?: number;
  /**
   * W4 PR-a (`P1-03`): Additional JS-side grace window (ms, default 0) for cold-waking a
   * hibernated managed Plane 1 process. Rust `request.timeout_ms` stays bounded by
   * `defaultTimeoutMs` (hot-path I/O cap), while the JS `raceWithAbortAndDeadline` ceiling is
   * `defaultTimeoutMs + wakeGraceMs`. Explicit caller `AbortSignal` still aborts instantaneously.
   */
  wakeGraceMs?: number;
  /**
   * W4 PR-a (`G-PRA-P1-01`): When `true` and `wakeGraceMs > 0`, defers caller `TimeoutError`
   * aborts (e.g. `AbortSignal.timeout(8000)` from `checkAccess` on `GET /api/plane1/health`)
   * to the bounded `defaultTimeoutMs + wakeGraceMs` JS ceiling while preserving instantaneous
   * cancellation for explicit non-`TimeoutError` aborts (`AbortError`, unmount, custom cancel).
   * Defaults to `false`.
   */
  deferHealthTimeoutSignalDuringWake?: boolean;
}

const MAX_JS_SSE_EARLY_QUEUE_EVENTS = 256;
const MAX_JS_SSE_EARLY_QUEUE_BYTES = 2 * 1024 * 1024;
const MAX_IPC_CLIENT_BODY_BYTES = 4 * 1024 * 1024;
const NOOP_SSE_CHANNEL_HANDLER = (_event: DesktopSseChannelEvent): void => {};

/**
 * R3-P2-07: Exact decoded byte length of a Base64 string subtracting `=` / `==` padding
 * so exactly 2,097,152 bytes (2 MiB) is accepted and 2,097,153 bytes is rejected!
 */
function exactBase64DecodedByteLength(b64: string): number {
  const clean = b64.replace(/\s+/g, '');
  if (clean.length === 0) return 0;
  let padding = 0;
  if (clean.endsWith('==')) {
    padding = 2;
  } else if (clean.endsWith('=')) {
    padding = 1;
  }
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

let clientStreamSeq = 0;

function createClientHexSuffix(): string {
  clientStreamSeq += 1;
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const buf = new Uint8Array(8);
    globalThis.crypto.getRandomValues(buf);
    return Array.from(buf)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return `${Date.now().toString(16)}_${clientStreamSeq.toString(16)}`;
}

function createClientSseStreamId(): string {
  return `sse_c_${createClientHexSuffix()}`;
}

function createClientFetchRequestId(): string {
  return `req_c_${createClientHexSuffix()}`;
}

function isRequestObject(input: RequestInfo | URL): input is Request {
  return (
    typeof input === 'object' &&
    input !== null &&
    !(input instanceof URL) &&
    'url' in input &&
    typeof (input as Request).url === 'string'
  );
}

function isNullBodyHttpStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

function normalizeIpcPathFromFetchInput(input: RequestInfo | URL): string {
  const raw =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw {
      code: 'INVALID_IPC_PATH',
      message: 'IPC fetch input URL cannot be empty',
    } satisfies SecurityCommandError;
  }

  let relativePath = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw {
        code: 'INVALID_IPC_PATH',
        message: 'Invalid URL passed to desktop IPC fetch',
      } satisfies SecurityCommandError;
    }
    const originCheck = validateBackendUrl(parsed.origin);
    if (!originCheck.ok) {
      throw {
        code: 'INVALID_IPC_PATH',
        message: 'Desktop IPC fetch rejected non-loopback origin',
      } satisfies SecurityCommandError;
    }
    relativePath = `${parsed.pathname}${parsed.search}`;
  }

  if (
    !relativePath.startsWith('/') ||
    relativePath.startsWith('//') ||
    relativePath.includes('://') ||
    relativePath.includes('..') ||
    /[\r\n\0\\]/.test(relativePath)
  ) {
    throw {
      code: 'INVALID_IPC_PATH',
      message: 'Desktop IPC fetch rejected unsafe request path',
    } satisfies SecurityCommandError;
  }
  return relativePath;
}

function sanitizeClientIpcHeaders(
  input: RequestInfo | URL,
  init?: RequestInit,
): Record<string, string> {
  const merged = new Headers(isRequestObject(input) ? input.headers : undefined);
  if (init?.headers) {
    const override = new Headers(init.headers);
    override.forEach((value, key) => {
      merged.set(key, value);
    });
  }
  const clean: Record<string, string> = {};
  merged.forEach((value, key) => {
    const lower = key.toLowerCase();
    // C3 zero-credential guarantee: NEVER forward Authorization/Cookie/session tokens from WebView JS!
    if (FORBIDDEN_IPC_REQUEST_HEADERS.has(lower)) {
      return;
    }
    clean[lower] = value;
  });
  return clean;
}

async function serializeFetchBody(
  body: BodyInit | null | undefined,
  requestObj: Request | null,
): Promise<{ body?: string; body_base64?: string }> {
  // P2-03: If caller passed a `Request` without overriding `init.body`, inherit its body!
  if (body === undefined && requestObj && requestObj.body !== null) {
    const buf = await requestObj.clone().arrayBuffer();
    if (buf.byteLength > MAX_IPC_CLIENT_BODY_BYTES) {
      throw {
        code: 'IPC_BODY_TOO_LARGE',
        message: 'Request body exceeds 4 MiB safety cap',
      } satisfies SecurityCommandError;
    }
    return buf.byteLength === 0
      ? {}
      : { body_base64: encodeBytesToBase64(new Uint8Array(buf)) };
  }
  if (body == null) return {};
  if (typeof body === 'string') {
    const encodedLen = new TextEncoder().encode(body).byteLength;
    if (encodedLen > MAX_IPC_CLIENT_BODY_BYTES) {
      throw {
        code: 'IPC_BODY_TOO_LARGE',
        message: 'Request body exceeds 4 MiB safety cap',
      } satisfies SecurityCommandError;
    }
    return { body };
  }
  if (body instanceof URLSearchParams) {
    const serialized = body.toString();
    if (new TextEncoder().encode(serialized).byteLength > MAX_IPC_CLIENT_BODY_BYTES) {
      throw {
        code: 'IPC_BODY_TOO_LARGE',
        message: 'Request body exceeds 4 MiB safety cap',
      } satisfies SecurityCommandError;
    }
    return { body: serialized };
  }
  if (body instanceof Uint8Array) {
    if (body.byteLength > MAX_IPC_CLIENT_BODY_BYTES) {
      throw {
        code: 'IPC_BODY_TOO_LARGE',
        message: 'Request body exceeds 4 MiB safety cap',
      } satisfies SecurityCommandError;
    }
    return { body_base64: encodeBytesToBase64(body) };
  }
  if (body instanceof ArrayBuffer) {
    if (body.byteLength > MAX_IPC_CLIENT_BODY_BYTES) {
      throw {
        code: 'IPC_BODY_TOO_LARGE',
        message: 'Request body exceeds 4 MiB safety cap',
      } satisfies SecurityCommandError;
    }
    return { body_base64: encodeBytesToBase64(new Uint8Array(body)) };
  }
  if (ArrayBuffer.isView(body)) {
    if (body.byteLength > MAX_IPC_CLIENT_BODY_BYTES) {
      throw {
        code: 'IPC_BODY_TOO_LARGE',
        message: 'Request body exceeds 4 MiB safety cap',
      } satisfies SecurityCommandError;
    }
    return {
      body_base64: encodeBytesToBase64(
        new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      ),
    };
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    if (body.size > MAX_IPC_CLIENT_BODY_BYTES) {
      throw {
        code: 'IPC_BODY_TOO_LARGE',
        message: 'Request body exceeds 4 MiB safety cap',
      } satisfies SecurityCommandError;
    }
    const buf = await body.arrayBuffer();
    return { body_base64: encodeBytesToBase64(new Uint8Array(buf)) };
  }
  throw {
    code: 'UNSUPPORTED_IPC_BODY',
    message: 'Unsupported request body type for desktop IPC fetch',
  } satisfies SecurityCommandError;
}

function createAbortError(): Error {
  const err = new Error('The desktop IPC request was aborted');
  err.name = 'AbortError';
  return err;
}

function createTimeoutError(): SecurityCommandError {
  return {
    code: 'IPC_FETCH_TIMEOUT',
    message: 'Desktop IPC request exceeded caller deadline',
  };
}

function isPlane1HealthProbeRequest(method: string, normalizedPath: string): boolean {
  if (method !== 'GET') return false;
  const pathname = normalizedPath.split('?', 1)[0] ?? normalizedPath;
  return pathname === '/api/plane1/health';
}

function isTimeoutAbortSignal(signal: AbortSignal | null | undefined): boolean {
  if (!signal?.aborted) return false;
  const reason = signal.reason as { name?: unknown } | null | undefined;
  return typeof reason === 'object' && reason !== null && reason.name === 'TimeoutError';
}

function isEffectivelyAborted(
  signal: AbortSignal | null | undefined,
  deferTimeoutSignal: boolean,
): boolean {
  return Boolean(signal?.aborted) && !(deferTimeoutSignal && isTimeoutAbortSignal(signal));
}

/**
 * Races an async Promise against BOTH an optional `AbortSignal` and an optional absolute
 * `deadlineMs`, removing all listeners & timers immediately on settlement (P1-02 / P1-03).
 */
function raceWithAbortAndDeadline<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined,
  deadlineMs: number | null,
  onAbort?: () => void,
  onTimeout?: () => void,
  deferTimeoutSignal = false,
): Promise<T> {
  if (isEffectivelyAborted(signal, deferTimeoutSignal)) {
    onAbort?.();
    return Promise.reject(createAbortError());
  }
  if (deadlineMs !== null && Date.now() >= deadlineMs) {
    onTimeout?.();
    return Promise.reject(createTimeoutError());
  }
  const activeSignal = signal && !signal.aborted ? signal : null;
  if (!activeSignal && deadlineMs === null) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        globalThis.clearTimeout(timer);
        timer = null;
      }
      activeSignal?.removeEventListener('abort', handleAbort);
    };

    const handleAbort = () => {
      if (settled) return;
      if (deferTimeoutSignal && isTimeoutAbortSignal(activeSignal)) {
        // G-PRA-P1-01: Defer caller `TimeoutError` (e.g. checkAccess 8s health probe) to
        // `jsDeadlineMs` (`defaultTimeoutMs + wakeGraceMs`) during managed cold wake.
        return;
      }
      settled = true;
      cleanup();
      onAbort?.();
      reject(createAbortError());
    };

    activeSignal?.addEventListener('abort', handleAbort, { once: true });

    if (deadlineMs !== null) {
      const remaining = Math.max(0, deadlineMs - Date.now());
      timer = globalThis.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        onTimeout?.();
        reject(createTimeoutError());
      }, remaining);
    }

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * C3 Zero-Credential `fetchImpl` adapter for `HttpCockpitAdapter` & Desktop clients (Fix Round 2 hardened):
 * - Computes end-to-end `deadlineMs` BEFORE async body serialization (P1-03)
 * - Races slow Blob/Request serialization against BOTH `AbortSignal` & `deadlineMs` (P1-02 / P1-03)
 * - Cancels single in-flight REST requests via existing `desktop_api_sse_close({ stream_id: req_c_* })` (P1-03)
 * - Fixes R2-P1-10 early SSE overflow hang & abort listener leak via separate `earlyTerminalError`
 * - Ensures late-open SSE after abort always closes live stream handle (P1-02)
 */
export function createDesktopIpcFetchImpl(
  options?: DesktopIpcFetchOptions,
): typeof fetch {
  const runInvoke =
    options?.invokeImpl ??
    (<T>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args));
  const createChannel =
    options?.createChannelImpl ??
    (() => new Channel<DesktopSseChannelEvent>() as DesktopIpcChannelLike<DesktopSseChannelEvent>);
  const defaultTimeoutMs = options?.defaultTimeoutMs;
  const wakeGraceMs =
    typeof options?.wakeGraceMs === 'number' &&
    Number.isFinite(options.wakeGraceMs) &&
    options.wakeGraceMs > 0
      ? options.wakeGraceMs
      : 0;
  const deferHealthTimeoutSignalDuringWake =
    options?.deferHealthTimeoutSignalDuringWake === true;

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const requestObj = isRequestObject(input) ? input : null;
    const signal = init?.signal ?? requestObj?.signal ?? undefined;
    const ioDeadlineMs =
      defaultTimeoutMs !== undefined ? Date.now() + defaultTimeoutMs : null;
    const jsDeadlineMs =
      ioDeadlineMs !== null ? ioDeadlineMs + wakeGraceMs : null;

    if (signal?.aborted && !isTimeoutAbortSignal(signal)) {
      throw createAbortError();
    }
    if (ioDeadlineMs !== null && Date.now() >= ioDeadlineMs) {
      throw createTimeoutError();
    }

    const method = (init?.method ?? requestObj?.method ?? 'GET').toUpperCase();
    const path = normalizeIpcPathFromFetchInput(input);
    const headers = sanitizeClientIpcHeaders(input, init);
    const acceptHeader = headers.accept ?? '';
    const isSse = acceptHeader.toLowerCase().includes('text/event-stream');
    const shouldDeferTimeoutSignal =
      !isSse &&
      deferHealthTimeoutSignalDuringWake &&
      wakeGraceMs > 0 &&
      jsDeadlineMs !== null &&
      isPlane1HealthProbeRequest(method, path);

    if (isEffectivelyAborted(signal, shouldDeferTimeoutSignal)) {
      throw createAbortError();
    }

    // P1-02 / P1-03: Race async body serialization (e.g. slow Blob) against signal & I/O deadline!
    const serializedBody = await raceWithAbortAndDeadline(
      serializeFetchBody(init?.body, requestObj),
      signal,
      ioDeadlineMs,
      undefined,
      undefined,
      shouldDeferTimeoutSignal,
    );

    if (isEffectivelyAborted(signal, shouldDeferTimeoutSignal)) {
      throw createAbortError();
    }
    // Keep Rust hot-path `request.timeout_ms` bounded by `defaultTimeoutMs` (<= 5s);
    // Rust applies its own independent STARTUP_TIMEOUT_SECS (15s) budget if managed wake is needed.
    const remainingTimeoutMs =
      ioDeadlineMs !== null ? Math.max(0, ioDeadlineMs - Date.now()) : undefined;
    if (remainingTimeoutMs !== undefined && remainingTimeoutMs <= 0) {
      throw createTimeoutError();
    }

    if (isSse) {
      const sseMethod: 'GET' | 'POST' = method === 'POST' ? 'POST' : 'GET';
      const clientStreamId = createClientSseStreamId();
      const channel = createChannel();
      let activeStreamId = clientStreamId;
      let closedOnRust = false;
      let cleanedUp = false;
      let abortListenerAttached = false;
      let streamSettled = false;
      let earlyEnded = false;
      let earlyTerminalError: Error | null = null;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      const earlyQueue: DesktopSseChannelEvent[] = [];
      let earlyQueueBytes = 0;

      const closeRustStreamOnce = (targetId = activeStreamId) => {
        if (closedOnRust || !targetId) return;
        closedOnRust = true;
        void runInvoke<DesktopApiSseCloseReceipt>('desktop_api_sse_close', {
          stream_id: targetId,
        }).catch(() => {
          // Best-effort idempotent cleanup
        });
      };

      const onStreamAbort = () => {
        cleanupOnce();
        closeRustStreamOnce(activeStreamId);
        if (!streamSettled && streamController) {
          streamSettled = true;
          try {
            streamController.error(createAbortError());
          } catch {
            // Stream already closed/errored
          }
        }
      };

      // P2-02 + R3-P2-08: Unified one-shot cleanup across End, Error, open failure, cancel, and Response errors.
      // Assign a no-op handler instead of `null` so `@tauri-apps/api` Channel `onmessage.call(...)` never throws TypeError on late events!
      const cleanupOnce = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (abortListenerAttached) {
          abortListenerAttached = false;
          signal?.removeEventListener('abort', onStreamAbort);
        }
        channel.onmessage = NOOP_SSE_CHANNEL_HANDLER;
      };

      const dispatchEvent = (event: DesktopSseChannelEvent) => {
        if (streamSettled || earlyTerminalError !== null) return;
        if (!streamController) {
          if (event.kind === 'error') {
            // R2-P1-10: Preserve early error separately so ReadableStream.start() errors immediately!
            earlyTerminalError = new Error(
              `${event.code}: ${sanitizeDiagnosticText(event.message)}`,
            );
            earlyQueue.length = 0;
            earlyQueueBytes = 0;
            cleanupOnce();
            closeRustStreamOnce(activeStreamId);
            return;
          }
          if (event.kind === 'end') {
            earlyEnded = true;
            earlyQueue.push(event);
            cleanupOnce();
            return;
          }
          const decodedBytes = exactBase64DecodedByteLength(event.data_base64);
          if (
            earlyQueue.length >= MAX_JS_SSE_EARLY_QUEUE_EVENTS ||
            earlyQueueBytes + decodedBytes > MAX_JS_SSE_EARLY_QUEUE_BYTES
          ) {
            // R2-P1-10: Record earlyTerminalError, clean up immediately, NEVER re-attach abort listener!
            earlyTerminalError = new Error(
              'SSE_EARLY_BUFFER_LIMIT_EXCEEDED: Early SSE event buffer exceeded safety limit',
            );
            earlyQueue.length = 0;
            earlyQueueBytes = 0;
            cleanupOnce();
            closeRustStreamOnce(activeStreamId);
            return;
          }
          earlyQueue.push(event);
          earlyQueueBytes += decodedBytes;
          return;
        }
        if (event.kind === 'chunk') {
          const bytes = decodeBase64ToBytes(event.data_base64);
          if (bytes.byteLength > 0) {
            streamController.enqueue(bytes);
          }
        } else if (event.kind === 'end') {
          streamSettled = true;
          cleanupOnce();
          try {
            streamController.close();
          } catch {
            // Stream already closed
          }
        } else if (event.kind === 'error') {
          streamSettled = true;
          cleanupOnce();
          closeRustStreamOnce(activeStreamId);
          try {
            streamController.error(
              new Error(`${event.code}: ${sanitizeDiagnosticText(event.message)}`),
            );
          } catch {
            // Stream already errored/closed
          }
        }
      };

      channel.onmessage = (event) => {
        dispatchEvent(event);
      };

      const openPromise = runInvoke<DesktopApiSseOpenResponse>('desktop_api_sse_open', {
        request: {
          method: sseMethod,
          path,
          headers,
          ...serializedBody,
          client_stream_id: clientStreamId,
          ...(remainingTimeoutMs !== undefined ? { timeout_ms: remainingTimeoutMs } : {}),
        },
        on_event: channel,
      });

      const handlePreOpenCancel = () => {
        cleanupOnce();
        closeRustStreamOnce(clientStreamId);
        // P1-02: If openPromise STILL resolves later (even with the SAME streamId),
        // ALWAYS issue an idempotent close on the live opened stream handle so it can never leak!
        void openPromise.then(
          (lateOpened) => {
            const lateId = lateOpened?.stream_id || clientStreamId;
            void runInvoke<DesktopApiSseCloseReceipt>('desktop_api_sse_close', {
              stream_id: lateId,
            }).catch(() => {});
          },
          () => {},
        );
      };

      let opened: DesktopApiSseOpenResponse;
      try {
        opened = await raceWithAbortAndDeadline(
          openPromise,
          signal,
          jsDeadlineMs,
          handlePreOpenCancel,
          handlePreOpenCancel,
        );
      } catch (err) {
        cleanupOnce();
        throw err;
      }

      activeStreamId = opened.stream_id || clientStreamId;
      if (signal?.aborted) {
        cleanupOnce();
        closeRustStreamOnce(activeStreamId);
        throw createAbortError();
      }

      const responseHeaders = new Headers(opened.headers);
      if (isNullBodyHttpStatus(opened.status)) {
        cleanupOnce();
        closeRustStreamOnce(activeStreamId);
        return new Response(null, {
          status: opened.status,
          headers: responseHeaders,
        });
      }

      // R2-P1-10: NEVER attach abort listener if stream already terminated/cleaned up during open!
      if (!cleanedUp && !streamSettled && earlyTerminalError === null && !earlyEnded && signal) {
        abortListenerAttached = true;
        signal.addEventListener('abort', onStreamAbort, { once: true });
      }

      const bodyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          if (earlyTerminalError !== null) {
            streamSettled = true;
            cleanupOnce();
            controller.error(earlyTerminalError);
            return;
          }
          while (earlyQueue.length > 0 && !streamSettled) {
            const next = earlyQueue.shift();
            if (next) dispatchEvent(next);
          }
          earlyQueueBytes = 0;
        },
        cancel() {
          streamSettled = true;
          cleanupOnce();
          closeRustStreamOnce(activeStreamId);
        },
      });

      try {
        return new Response(bodyStream, {
          status: opened.status,
          headers: responseHeaders,
        });
      } catch (err) {
        streamSettled = true;
        cleanupOnce();
        closeRustStreamOnce(activeStreamId);
        throw err;
      }
    }

    // P1-03: Assign unique client_request_id, pass remaining timeout_ms, and cancel single Rust socket on abort/timeout!
    const clientRequestId = createClientFetchRequestId();
    const cancelRestOnRust = () => {
      void runInvoke<DesktopApiSseCloseReceipt>('desktop_api_sse_close', {
        stream_id: clientRequestId,
      }).catch(() => {});
    };
    const fetchPromise = runInvoke<DesktopApiFetchResponse>('desktop_api_fetch', {
      request: {
        method,
        path,
        headers,
        ...serializedBody,
        client_request_id: clientRequestId,
        ...(remainingTimeoutMs !== undefined ? { timeout_ms: remainingTimeoutMs } : {}),
      },
    });
    const res = await raceWithAbortAndDeadline(
      fetchPromise,
      signal,
      jsDeadlineMs,
      cancelRestOnRust,
      cancelRestOnRust,
      shouldDeferTimeoutSignal,
    );
    if (isEffectivelyAborted(signal, shouldDeferTimeoutSignal)) {
      cancelRestOnRust();
      throw createAbortError();
    }
    const responseHeaders = new Headers(res.headers);
    const bytes = decodeBase64ToBytes(res.body_base64);
    const noBodyStatus = isNullBodyHttpStatus(res.status) || method === 'HEAD';
    const bodyCopy = new Uint8Array(bytes.byteLength);
    bodyCopy.set(bytes);
    return new Response(noBodyStatus ? null : bodyCopy.buffer, {
      status: res.status,
      statusText: res.status_text,
      headers: responseHeaders,
    });
  }) as unknown as typeof fetch;
}

export async function closeDesktopSseStream(
  streamId: string,
): Promise<DesktopApiSseCloseReceipt> {
  if (isTauriRuntime()) {
    return invoke<DesktopApiSseCloseReceipt>('desktop_api_sse_close', {
      stream_id: streamId,
    });
  }
  return { stream_id: streamId, closed: true, already_closed: true };
}

export async function openNativeAuthSheet(
  input: NativeAuthSheetRequest,
): Promise<NativeAuthSheetReceipt> {
  if (isTauriRuntime()) {
    return invoke<NativeAuthSheetReceipt>('open_native_auth_sheet', {
      request: {
        issuer_fingerprint: input.issuerFingerprint,
        mode: input.mode ?? 'sign_in',
        ...(input.tenantId ? { tenant_id: input.tenantId } : {}),
        ...(input.actorId ? { actor_id: input.actorId } : {}),
        ...(input.targetControlEpoch !== undefined
          ? { target_control_epoch: input.targetControlEpoch }
          : {}),
        ...(input.reasonCode ? { reason_code: input.reasonCode } : {}),
      },
    });
  }
  throw {
    code: 'NATIVE_AUTH_SHEET_UNAVAILABLE',
    message: '原生认证单仅在 Tauri 桌面宿主中可用。',
  } satisfies SecurityCommandError;
}

/**
 * P0-02: Invokes native Rust revoke cascade via the existing `open_native_auth_sheet` command
 * (`mode: 'revoke'`) — preserves exact ADR-5 9+2 command matrix while persisting partition lock,
 * cancelling in-flight REST, disconnecting all SSE streams, and wiping credentials.
 */
export async function revokeDesktopSessionNative(input: {
  issuerFingerprint: string;
  tenantId?: string;
  actorId?: string;
  targetControlEpoch?: number;
  reasonCode?: string;
}): Promise<NativeAuthSheetReceipt> {
  return openNativeAuthSheet({
    issuerFingerprint: input.issuerFingerprint,
    mode: 'revoke',
    tenantId: input.tenantId,
    actorId: input.actorId,
    targetControlEpoch: input.targetControlEpoch,
    reasonCode: input.reasonCode ?? 'user_stop_or_plan_only',
  });
}

export async function submitQuickDraft(
  input: QuickDraftSubmissionRequest,
): Promise<QuickDraftReceipt> {
  if (isTauriRuntime()) {
    return invoke<QuickDraftReceipt>('submit_quick_draft', {
      request: {
        draft_client_id: input.draftClientId,
        body_text: input.bodyText,
        issuer_fingerprint: input.issuerFingerprint ?? null,
      },
    });
  }
  throw {
    code: 'QUICK_CAPTURE_UNAVAILABLE',
    message: '快记草稿命令仅在 Tauri quick-capture 窗口中可用。',
  } satisfies SecurityCommandError;
}

export async function hideQuickCapture(): Promise<HideWindowReceipt> {
  if (isTauriRuntime()) {
    return invoke<HideWindowReceipt>('hide_quick_capture');
  }
  return { window: 'quick-capture', hidden: true };
}

/**
 * W4 PR-a: Unified authenticated runtime hygiene IPC (`main` window only · 10+2 matrix).
 * - `inspect`: passive read-only diagnostics (does NOT reset idle timer).
 * - `run_cache_cleanup`: scoped `app_cache/opcorbit-cache` TTL + capacity cleanup.
 * - `wake_managed_runtime`: single-flight wake of hibernated managed Plane 1 runtime.
 */
export async function desktopRuntimeHygiene(
  action: RuntimeHygieneAction = { action: 'inspect' },
): Promise<RuntimeHygieneSnapshot> {
  if (isTauriRuntime()) {
    const snap = await invoke<RuntimeHygieneSnapshot>('desktop_runtime_hygiene', {
      request: action,
    });
    // PR-A-S2-02: Enforce symmetrical C3 secret-key & origin sanitization on refreshed session view!
    if (snap && snap.refreshed_session_view != null) {
      return {
        ...snap,
        refreshed_session_view: validateSanitizedSessionView(
          snap.refreshed_session_view,
        ),
      };
    }
    return snap;
  }
  throw {
    code: 'HYGIENE_UNAVAILABLE',
    message: '运行时体检、缓存清理与唤醒控制仅在 Tauri 桌面宿主中可用。',
  } satisfies SecurityCommandError;
}

const ALLOWED_UPDATER_STATES = new Set<UpdaterStateKind>([
  'not_configured',
  'idle',
  'up_to_date',
  'update_available',
  'installing',
  'relaunching',
]);

const RAW_LOCAL_PATH_PATTERN = /(?:\/Users\/|\/Applications\/|\/private\/var\/|[A-Za-z]:\\Users\\)/;

function assertNoLeakedSecretsOrPaths(
  record: Record<string, unknown>,
  textFields: string[],
): void {
  for (const forbidden of FORBIDDEN_SESSION_VIEW_SECRET_KEYS) {
    if (forbidden in record && record[forbidden] !== undefined) {
      throw {
        code: 'CREDENTIAL_LEAK_BLOCKED',
        message: 'CREDENTIAL_LEAK_BLOCKED',
      } satisfies SecurityCommandError;
    }
  }
  for (const text of textFields) {
    if (RAW_LOCAL_PATH_PATTERN.test(text)) {
      throw {
        code: 'PATH_LEAK_BLOCKED',
        message: 'PATH_LEAK_BLOCKED',
      } satisfies SecurityCommandError;
    }
  }
}

function validateUpdaterStatusSnapshot(raw: unknown): UpdaterStatusSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw {
      code: 'INVALID_UPDATER_SNAPSHOT',
      message: 'INVALID_UPDATER_SNAPSHOT',
    } satisfies SecurityCommandError;
  }
  const rec = raw as Record<string, unknown>;
  const state = rec.state as UpdaterStateKind;
  if (!ALLOWED_UPDATER_STATES.has(state)) {
    throw {
      code: 'INVALID_UPDATER_SNAPSHOT',
      message: 'INVALID_UPDATER_SNAPSHOT',
    } satisfies SecurityCommandError;
  }

  const currentVersion = typeof rec.current_version === 'string' ? rec.current_version.trim() : '';
  const message = typeof rec.message === 'string' ? rec.message : '';
  const reasonCode = typeof rec.reason_code === 'string' ? rec.reason_code : null;
  if (!currentVersion) {
    throw {
      code: 'INVALID_UPDATER_SNAPSHOT',
      message: 'INVALID_UPDATER_SNAPSHOT',
    } satisfies SecurityCommandError;
  }

  let pendingUpdate: PendingUpdateSummary | null = null;
  if (rec.pending_update != null) {
    if (typeof rec.pending_update !== 'object' || Array.isArray(rec.pending_update)) {
      throw {
        code: 'INVALID_UPDATER_SNAPSHOT',
        message: 'INVALID_UPDATER_SNAPSHOT',
      } satisfies SecurityCommandError;
    }
    const p = rec.pending_update as Record<string, unknown>;
    assertNoLeakedSecretsOrPaths(p, [
      typeof p.release_notes === 'string' ? p.release_notes : '',
    ]);
    if (
      typeof p.version !== 'string' ||
      typeof p.channel !== 'string' ||
      typeof p.pub_date !== 'string' ||
      typeof p.min_os_version !== 'string' ||
      typeof p.arch !== 'string' ||
      typeof p.artifact_sha256_prefix !== 'string' ||
      typeof p.artifact_sha256 !== 'string' ||
      typeof p.artifact_size_bytes !== 'number' ||
      typeof p.pending_token !== 'string'
    ) {
      throw {
        code: 'INVALID_UPDATER_SNAPSHOT',
        message: 'INVALID_UPDATER_SNAPSHOT',
      } satisfies SecurityCommandError;
    }
    pendingUpdate = {
      channel: p.channel,
      version: p.version,
      pub_date: p.pub_date,
      min_os_version: p.min_os_version,
      arch: p.arch,
      artifact_sha256_prefix: p.artifact_sha256_prefix,
      artifact_sha256: p.artifact_sha256,
      artifact_size_bytes: p.artifact_size_bytes,
      release_notes: typeof p.release_notes === 'string' ? p.release_notes : '',
      pending_token: p.pending_token,
    };
  }

  assertNoLeakedSecretsOrPaths(rec, [message, reasonCode ?? '']);

  return {
    configured: rec.configured === true,
    state,
    current_version: currentVersion,
    update_available: rec.update_available === true,
    reason_code: reasonCode,
    message,
    pending_update: pendingUpdate,
    checked_at_ms: typeof rec.checked_at_ms === 'number' ? rec.checked_at_ms : null,
    cleaned_stale_staging_dirs:
      typeof rec.cleaned_stale_staging_dirs === 'number'
        ? rec.cleaned_stale_staging_dirs
        : 0,
  };
}

/**
 * W4 PR-b: Verified auto-updater IPC (`main` window only · 11+2 matrix).
 * - Fail-Closed default-off (`UPDATER_NOT_CONFIGURED`) until compile-time release pubkey is provisioned.
 * - `confirm_install_and_relaunch` requires an explicit human-clicked `pending_token` and triggers
 *   native macOS OS confirmation before downloading or swapping the `.app` bundle.
 */
export async function desktopUpdaterAction(
  action: UpdaterAction = { action: 'get_status' },
): Promise<UpdaterStatusSnapshot> {
  if (isTauriRuntime()) {
    const raw = await invoke<unknown>('desktop_updater_action', {
      request: action,
    });
    return validateUpdaterStatusSnapshot(raw);
  }
  if (action.action === 'confirm_install_and_relaunch') {
    throw {
      code: 'UPDATER_NOT_CONFIGURED',
      message: '未配置发布公钥（Fail-Closed 默认关闭）',
    } satisfies SecurityCommandError;
  }
  return {
    configured: false,
    state: 'not_configured',
    current_version: '0.1.0',
    update_available: false,
    reason_code: 'UPDATER_NOT_CONFIGURED',
    message: '未配置发布公钥（Fail-Closed 默认关闭）',
    pending_update: null,
    checked_at_ms: null,
    cleaned_stale_staging_dirs: 0,
  };
}

function validateNativeConfirmReceipt(
  raw: unknown,
  expected: HumanConfirmActionInput,
): HumanConfirmTicketReceipt {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw {
      code: 'INVALID_HUMAN_CONFIRM_RECEIPT',
      message: 'Native confirm_human_action returned an empty or non-object receipt',
    } satisfies SecurityCommandError;
  }
  const rec = raw as Record<string, unknown>;
  const ticket =
    typeof rec.human_confirm_ticket === 'string'
      ? rec.human_confirm_ticket.trim()
      : '';
  const issuedAtMs = rec.issued_at_ms;
  const expiresAtMs = rec.expires_at_ms;
  if (
    rec.approved !== true ||
    rec.action !== expected.action ||
    rec.action_id !== expected.actionId ||
    rec.target !== expected.target ||
    !ticket.startsWith('p1tkt.v1.') ||
    ticket.length <= 'p1tkt.v1.'.length ||
    typeof issuedAtMs !== 'number' ||
    typeof expiresAtMs !== 'number' ||
    !Number.isFinite(issuedAtMs) ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= issuedAtMs
  ) {
    throw {
      code: 'INVALID_HUMAN_CONFIRM_RECEIPT',
      message:
        'Native confirm_human_action receipt failed action/target/ticket binding verification',
    } satisfies SecurityCommandError;
  }
  return {
    approved: true,
    action: expected.action,
    action_id: expected.actionId,
    target: expected.target,
    human_confirm_ticket: ticket,
    issued_at_ms: issuedAtMs,
    expires_at_ms: expiresAtMs,
  };
}

/**
 * Independent high-risk human confirmation bridge (P1-1: strictly separated from
 * `getPlane1Bootstrap` and zero renderer boolean trust).
 * In Tauri runtime, invokes native Rust `confirm_human_action` which displays a blocking
 * macOS OS confirmation dialog outside WebView JS and returns a single-use 60s HMAC ticket
 * bound to exact `(action, actionId, target)`.
 */
export async function confirmHumanAction(
  input: HumanConfirmActionInput,
): Promise<HumanConfirmTicketReceipt> {
  if (isTauriRuntime()) {
    const raw = await invoke<unknown>('confirm_human_action', {
      action: input.action,
      action_id: input.actionId,
      summary: input.summary,
      target: input.target,
    });
    return validateNativeConfirmReceipt(raw, input);
  }

  if (typeof window !== 'undefined') {
    const w = window as unknown as DesktopPreviewWindowBridges;
    const bridge = w.__OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__;
    if (bridge?.requestHumanConfirmToken) {
      const ticket = await bridge.requestHumanConfirmToken({
        action: input.action,
        actionId: input.actionId,
        summary: input.summary,
        target: input.target,
      });
      if (ticket && ticket.trim().length > 0) {
        const now = Date.now();
        return {
          approved: true,
          action: input.action,
          action_id: input.actionId,
          target: input.target,
          human_confirm_ticket: ticket.trim(),
          issued_at_ms: now,
          expires_at_ms: now + 60_000,
        };
      }
    }
  }

  throw {
    code: 'HUMAN_CONFIRM_BRIDGE_UNAVAILABLE',
    message: '未配置原生或独立高危人工确认桥接，拒绝签发单次人工确认票据。',
  } satisfies SecurityCommandError;
}

type SpeechAction =
  | { action: 'check_status' | 'stop' }
  | { action: 'start'; locale?: string; user_initiated: boolean };

type SpeechStatus =
  | { state: 'idle' }
  | { state: 'requesting_permission' | 'listening' | 'stopping'; session_id: number }
  | { state: 'degraded'; hint: string };

export type DesktopSpeechEvent = {
  session_id: number;
  kind: 'partial' | 'final' | 'discarded';
  text: string;
  hint?: string;
};

// Never render a platform exception, path or unrecognized reason supplied by IPC.
function speechHint(code: unknown): string {
  switch (code) {
    case 'SPEECH_PERMISSION_DENIED':
      return '听写权限未开启，可在系统设置中允许麦克风和语音识别。';
    case 'SPEECH_PERMISSION_RESTRICTED':
      return '系统限制了听写权限，可继续打字。';
    case 'SPEECH_REQUIRES_APP_BUNDLE_PLIST':
      return '请从应用程序打开 OpcOrbit 以使用听写。';
    case 'ON_DEVICE_SPEECH_UNAVAILABLE':
      return '当前语言暂不支持本机听写，可继续打字。';
    case 'SPEECH_RECOGNITION_FAILED':
      return '本机听写中断，请重试，可继续打字。';
    case 'SPEECH_AUDIO_INPUT_UNAVAILABLE':
      return '麦克风不可用，请检查输入设备。';
    case 'SPEECH_BACKGROUND_RECORDING_FORBIDDEN':
      return '请回到主窗口后再开始听写。';
    case 'UNAUTHENTICATED':
    case 'SESSION_REVOKED_OR_LOCKED':
      return '请重新登录后再使用听写。';
    default:
      return '本机听写暂不可用，可继续打字。';
  }
}

function speechId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

export async function desktopSpeechAction(action: SpeechAction): Promise<SpeechStatus> {
  try {
    const data = await invoke<Record<string, unknown>>('desktop_speech_action', { action });
    const { state, session_id } = data;
    if (state === 'idle') return { state };
    if ((state === 'listening' || state === 'requesting_permission' || state === 'stopping')
      && speechId(session_id)) return { state, session_id };
    return { state: 'degraded', hint: speechHint(data.reason_code) };
  } catch (error) {
    return { state: 'degraded', hint: speechHint((error as { code?: unknown } | null)?.code) };
  }
}

export async function listenDesktopSpeechEvents(accept: (event: DesktopSpeechEvent) => void) {
  // Shared bridge consumers can run without the desktop event runtime.
  const { listen } = await import('@tauri-apps/api/event');
  const off = await listen<unknown>('opcorbit://speech-event', ({ payload }) => {
    if (!payload || typeof payload !== 'object') return;
    const { session_id, kind, text, reason_code } = payload as Record<string, unknown>;
    if (!speechId(session_id)) return;
    if (kind === 'discarded') {
      accept({ session_id, kind, text: '', hint: reason_code ? speechHint(reason_code) : undefined });
    } else if ((kind === 'partial' || kind === 'final') && typeof text === 'string'
      && text.length <= 8192 && Array.from(text).length <= 4096) {
      accept({ session_id, kind, text });
    }
  }, { target: 'main' });
  return async () => {
    // Tauri's unlisten may reject if the webview has already gone away.
    try { await off(); } catch { /* disposed */ }
  };
}
