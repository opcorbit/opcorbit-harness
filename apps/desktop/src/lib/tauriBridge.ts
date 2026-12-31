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
  authenticated: boolean;
  locked: boolean;
  lock_reason: string | null;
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
  mode?: 'sign_in' | 'reauth_for_revoke' | 'unlock_check';
}

export interface NativeAuthSheetReceipt {
  sheet_state: string;
  issuer_fingerprint: string;
  authenticated: boolean;
  locked: boolean;
  lock_reason: string | null;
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

export async function computeSha256HexBytes(bytes: Uint8Array): Promise<string> {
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

export function normalizeSecurityError(err: unknown): SecurityCommandError {
  if (err && typeof err === 'object' && 'code' in err && 'message' in err) {
    return {
      code: String((err as { code: unknown }).code),
      message: String((err as { message: unknown }).message),
    };
  }
  return {
    code: 'COMMAND_ERROR',
    message: err instanceof Error ? err.message : String(err),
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
      throw {
        code: 'INVALID_RUNTIME_ORIGIN',
        message: urlCheck.reason,
      } satisfies SecurityCommandError;
    }
    normalizedApiBase = urlCheck.normalized;
  }

  const executionMode =
    typeof rec.execution_mode === 'string' ? rec.execution_mode.trim() : '';
  if (!ALLOWED_BOOTSTRAP_EXECUTION_MODES.has(executionMode)) {
    throw {
      code: 'INVALID_SESSION_VIEW',
      message: `Native get_desktop_session_state returned unsupported execution_mode '${executionMode}'`,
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
        message: `Native browser_target_url origin '${parsedOrigin}' does not match loopback runtime '${normalizedApiBase}'`,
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
    authenticated: rec.authenticated === true,
    locked: rec.locked === true,
    lock_reason: typeof rec.lock_reason === 'string' ? rec.lock_reason : null,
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
        throw {
          code: 'INVALID_RUNTIME_ORIGIN',
          message: check.reason,
        } satisfies SecurityCommandError;
      }
      return {
        connected: true,
        authenticated: true,
        locked: false,
        lock_reason: null,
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
        message: `Invalid URL '${trimmed}' passed to desktop IPC fetch`,
      } satisfies SecurityCommandError;
    }
    const originCheck = validateBackendUrl(parsed.origin);
    if (!originCheck.ok) {
      throw {
        code: 'INVALID_IPC_PATH',
        message: `Desktop IPC fetch rejected non-loopback origin '${parsed.origin}'`,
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
      message: `Desktop IPC fetch rejected unsafe path '${relativePath}'`,
    } satisfies SecurityCommandError;
  }
  return relativePath;
}

function sanitizeClientIpcHeaders(
  input: RequestInfo | URL,
  init?: RequestInit,
): Record<string, string> {
  const merged = new Headers(
    typeof input === 'object' && !(input instanceof URL) ? input.headers : undefined,
  );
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
): Promise<{ body?: string; body_base64?: string }> {
  if (body == null) return {};
  if (typeof body === 'string') {
    return { body };
  }
  if (body instanceof URLSearchParams) {
    return { body: body.toString() };
  }
  if (body instanceof Uint8Array) {
    return { body_base64: encodeBytesToBase64(body) };
  }
  if (body instanceof ArrayBuffer) {
    return { body_base64: encodeBytesToBase64(new Uint8Array(body)) };
  }
  if (ArrayBuffer.isView(body)) {
    return {
      body_base64: encodeBytesToBase64(
        new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      ),
    };
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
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

/**
 * C3 Zero-Credential `fetchImpl` adapter for `HttpCockpitAdapter` & Desktop clients (ADR-2 / R2 P1-2):
 * - REST calls route through `desktop_api_fetch` (supports `.json()`, `.text()`, and binary `.blob()`)
 * - SSE calls (`Accept: text/event-stream`, both `GET` and `POST` with JSON `body`) route through
 *   `desktop_api_sse_open` + `tauri::ipc::Channel` -> `ReadableStream` for `response.body.getReader()`,
 *   binding `init.signal` (`AbortSignal`) and stream cancel to `desktop_api_sse_close`.
 * - Strictly strips all credential headers in JS; Rust memory injects outbound auth.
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

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal;
    if (signal?.aborted) {
      throw createAbortError();
    }

    const requestObj =
      typeof input === 'object' && !(input instanceof URL) ? input : null;
    const method = (init?.method ?? requestObj?.method ?? 'GET').toUpperCase();
    const path = normalizeIpcPathFromFetchInput(input);
    const headers = sanitizeClientIpcHeaders(input, init);
    const serializedBody = await serializeFetchBody(init?.body);
    const acceptHeader = headers.accept ?? '';
    const isSse = acceptHeader.toLowerCase().includes('text/event-stream');

    if (isSse) {
      const sseMethod: 'GET' | 'POST' = method === 'POST' ? 'POST' : 'GET';
      const channel = createChannel();
      let streamId: string | null = null;
      let closedOnRust = false;
      let streamSettled = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      const earlyQueue: DesktopSseChannelEvent[] = [];

      const closeRustStreamOnce = () => {
        if (closedOnRust || !streamId) return;
        closedOnRust = true;
        const targetStreamId = streamId;
        void runInvoke<DesktopApiSseCloseReceipt>('desktop_api_sse_close', {
          stream_id: targetStreamId,
        }).catch(() => {
          // Best-effort idempotent cleanup
        });
      };

      const dispatchEvent = (event: DesktopSseChannelEvent) => {
        if (streamSettled) return;
        if (!streamController) {
          earlyQueue.push(event);
          return;
        }
        if (event.kind === 'chunk') {
          const bytes = decodeBase64ToBytes(event.data_base64);
          if (bytes.byteLength > 0) {
            streamController.enqueue(bytes);
          }
        } else if (event.kind === 'end') {
          streamSettled = true;
          try {
            streamController.close();
          } catch {
            // Stream already closed
          }
        } else if (event.kind === 'error') {
          streamSettled = true;
          try {
            streamController.error(
              new Error(`${event.code}: ${event.message}`),
            );
          } catch {
            // Stream already errored/closed
          }
        }
      };

      channel.onmessage = (event) => {
        dispatchEvent(event);
      };

      let abortedDuringOpen = false;
      const onAbort = () => {
        abortedDuringOpen = true;
        closeRustStreamOnce();
        if (!streamSettled && streamController) {
          streamSettled = true;
          try {
            streamController.error(createAbortError());
          } catch {
            // ignore
          }
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const opened = await runInvoke<DesktopApiSseOpenResponse>('desktop_api_sse_open', {
        request: {
          method: sseMethod,
          path,
          headers,
          ...serializedBody,
        },
        on_event: channel,
      });

      streamId = opened.stream_id;
      if (abortedDuringOpen || signal?.aborted) {
        signal?.removeEventListener('abort', onAbort);
        closeRustStreamOnce();
        throw createAbortError();
      }

      const bodyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          while (earlyQueue.length > 0 && !streamSettled) {
            const next = earlyQueue.shift();
            if (next) dispatchEvent(next);
          }
        },
        cancel() {
          signal?.removeEventListener('abort', onAbort);
          streamSettled = true;
          closeRustStreamOnce();
        },
      });

      const responseHeaders = new Headers(opened.headers);
      return new Response(bodyStream, {
        status: opened.status,
        headers: responseHeaders,
      });
    }

    const res = await runInvoke<DesktopApiFetchResponse>('desktop_api_fetch', {
      request: {
        method,
        path,
        headers,
        ...serializedBody,
      },
    });
    if (signal?.aborted) {
      throw createAbortError();
    }
    const responseHeaders = new Headers(res.headers);
    const bytes = decodeBase64ToBytes(res.body_base64);
    const noBodyStatus = res.status === 204 || res.status === 304 || method === 'HEAD';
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
      },
    });
  }
  throw {
    code: 'NATIVE_AUTH_SHEET_UNAVAILABLE',
    message: '原生认证单仅在 Tauri 桌面宿主中可用。',
  } satisfies SecurityCommandError;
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
