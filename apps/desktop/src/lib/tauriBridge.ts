import { invoke } from '@tauri-apps/api/core';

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

export interface CapabilityAuditReport {
  app_identifier: string;
  capability_id: string;
  caller_window: string;
  caller_origin: string;
  allowed_windows: string[];
  allowed_commands: string[];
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

export interface Plane1BootstrapPayload {
  api_base_url: string;
  session_token: string;
  execution_mode: string;
  browser_target_url: string;
  runtime_pid: number | null;
  allowed_origins: string[];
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
    caller_window: 'main',
    caller_origin: typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:1420',
    allowed_windows: ['main'],
    allowed_commands: [
      'save_verified_artifact',
      'reopen_and_verify_artifact',
      'inspect_capabilities',
      'get_plane1_bootstrap',
      'confirm_human_action',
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

function validateNativeBootstrapPayload(raw: unknown): Plane1BootstrapPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw {
      code: 'INVALID_BOOTSTRAP_PAYLOAD',
      message: 'Native get_plane1_bootstrap returned an empty or non-object payload',
    } satisfies SecurityCommandError;
  }
  const rec = raw as Record<string, unknown>;
  if (
    'human_confirm_hmac_secret' in rec ||
    'human_confirm_token' in rec ||
    'humanConfirmHmacSecret' in rec
  ) {
    throw {
      code: 'BOOTSTRAP_SECRET_LEAK_BLOCKED',
      message:
        'Native get_plane1_bootstrap payload unexpectedly contained human confirmation secret material',
    } satisfies SecurityCommandError;
  }

  const rawApiBase = typeof rec.api_base_url === 'string' ? rec.api_base_url : '';
  const urlCheck = validateBackendUrl(rawApiBase);
  if (!urlCheck.ok) {
    throw {
      code: 'INVALID_RUNTIME_ORIGIN',
      message: urlCheck.reason,
    } satisfies SecurityCommandError;
  }

  const sessionToken =
    typeof rec.session_token === 'string' ? rec.session_token.trim() : '';
  if (sessionToken.length === 0) {
    throw {
      code: 'INVALID_BOOTSTRAP_PAYLOAD',
      message: 'Native get_plane1_bootstrap returned an empty session_token',
    } satisfies SecurityCommandError;
  }

  const executionMode =
    typeof rec.execution_mode === 'string' ? rec.execution_mode.trim() : '';
  if (!ALLOWED_BOOTSTRAP_EXECUTION_MODES.has(executionMode)) {
    throw {
      code: 'INVALID_BOOTSTRAP_PAYLOAD',
      message: `Native get_plane1_bootstrap returned unsupported execution_mode '${executionMode}'`,
    } satisfies SecurityCommandError;
  }

  const rawBrowserTarget =
    typeof rec.browser_target_url === 'string' ? rec.browser_target_url.trim() : '';
  if (rawBrowserTarget.length === 0) {
    throw {
      code: 'INVALID_BOOTSTRAP_PAYLOAD',
      message: 'Native get_plane1_bootstrap returned an empty browser_target_url',
    } satisfies SecurityCommandError;
  }
  let browserTargetOrigin = '';
  try {
    browserTargetOrigin = new URL(rawBrowserTarget).origin;
  } catch {
    throw {
      code: 'INVALID_BOOTSTRAP_PAYLOAD',
      message: 'Native get_plane1_bootstrap returned an invalid browser_target_url',
    } satisfies SecurityCommandError;
  }
  if (browserTargetOrigin !== urlCheck.normalized) {
    throw {
      code: 'INVALID_BOOTSTRAP_PAYLOAD',
      message: `Native browser_target_url origin '${browserTargetOrigin}' does not match loopback runtime '${urlCheck.normalized}'`,
    } satisfies SecurityCommandError;
  }

  const allowedOrigins = Array.isArray(rec.allowed_origins)
    ? rec.allowed_origins.filter((item): item is string => typeof item === 'string')
    : [];
  const runtimePid =
    typeof rec.runtime_pid === 'number' && Number.isInteger(rec.runtime_pid)
      ? rec.runtime_pid
      : null;

  return {
    api_base_url: urlCheck.normalized,
    session_token: sessionToken,
    execution_mode: executionMode,
    browser_target_url: rawBrowserTarget,
    runtime_pid: runtimePid,
    allowed_origins: allowedOrigins,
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
 * Fetches out-of-band Plane 1 loopback bootstrap (`api_base_url` + `session_token` ONLY).
 * Strictly NEVER returns `human_confirm_token` and NEVER reads secrets from URL or static HTML.
 */
export async function getPlane1Bootstrap(): Promise<Plane1BootstrapPayload> {
  if (isTauriRuntime()) {
    const raw = await invoke<unknown>('get_plane1_bootstrap');
    return validateNativeBootstrapPayload(raw);
  }

  if (typeof window !== 'undefined') {
    const w = window as unknown as DesktopPreviewWindowBridges;
    const cfg = w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__;
    const token = w.__OPCORBIT_PLANE1_HOST_BRIDGE__?.getSessionToken?.()?.trim() ?? '';
    if (cfg?.apiBaseUrl && token.length > 0) {
      const check = validateBackendUrl(cfg.apiBaseUrl);
      if (!check.ok) {
        throw {
          code: 'INVALID_RUNTIME_ORIGIN',
          message: check.reason,
        } satisfies SecurityCommandError;
      }
      return {
        api_base_url: check.normalized,
        session_token: token,
        execution_mode: cfg.executionMode ?? 'byos_internal_self_use',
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
      };
    }
  }

  throw {
    code: 'PLANE1_RUNTIME_UNAVAILABLE',
    message:
      '未检测到 Tauri 托管的本地 Plane 1 运行时或带外主机桥接（拒绝回退至样例数据）。',
  } satisfies SecurityCommandError;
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
