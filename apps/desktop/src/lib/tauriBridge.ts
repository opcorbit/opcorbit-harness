import { invoke } from '@tauri-apps/api/core';

export interface SavedArtifactReceipt {
  filename: string;
  absolute_path: string;
  sandbox_dir: string;
  sha256: string;
  byte_length: number;
  byte_exact_write_verified: boolean;
}

export interface VerifiedReopenReceipt {
  filename: string;
  absolute_path: string;
  content: string;
  sha256: string;
  expected_sha256: string;
  byte_length: number;
  byte_exact_match: boolean;
  artifact_epoch: number;
  current_release_epoch: number;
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

export const CONVERGED_DESKTOP_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self' http://127.0.0.1:3000 http://127.0.0.1:3195 http://localhost:3000 http://localhost:3195 https:; object-src 'none'; media-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'" as const;

export const ALLOWED_BACKEND_PRESETS = [
  { label: '本机 127.0.0.1:3000', url: 'http://127.0.0.1:3000' },
  { label: '本机 127.0.0.1:3195', url: 'http://127.0.0.1:3195' },
] as const;

export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    '__TAURI_INTERNALS__' in window
  );
}

function getApprovedLanHosts(): string[] {
  const metaEnv =
    typeof import.meta !== 'undefined'
      ? (import.meta as { env?: Record<string, string | undefined> }).env
      : undefined;
  const raw =
    metaEnv?.VITE_APPROVED_LAN_HOSTS ??
    (typeof process !== 'undefined' ? process.env.VITE_APPROVED_LAN_HOSTS : undefined);
  if (!raw) return [];
  return raw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0);
}

/**
 * F05 backend endpoint allowlist check: only permit loopback or explicit private LAN/HTTPS targets.
 */
export function validateBackendUrl(
  rawUrl: string,
  approvedLanHosts?: string[],
): { ok: true; normalized: string } | { ok: false; reason: string } {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost';
    const configuredHosts = (approvedLanHosts ?? getApprovedLanHosts()).map((h) =>
      h.trim().toLowerCase(),
    );
    const isApprovedLan =
      configuredHosts.includes(host) || host.endsWith('.lan.internal');
    if (parsed.protocol === 'http:' && isLoopback) {
      return { ok: true, normalized: parsed.origin };
    }
    if (parsed.protocol === 'https:' && (isLoopback || isApprovedLan)) {
      return { ok: true, normalized: parsed.origin };
    }
    return {
      ok: false,
      reason: `F05 拒绝未授权后端来源：${parsed.origin}（仅允许本机回环 http(s)://127.0.0.1|localhost 或受控 HTTPS 来源）`,
    };
  } catch {
    return { ok: false, reason: '后端 URL 格式无效，请填写合法的 http(s):// 地址' };
  }
}

export async function computeSha256Hex(content: string): Promise<string> {
  const bytes = new TextEncoder().encode(content);
  const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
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

// Ephemeral in-memory fallback ONLY when opened in a pure browser Vite preview without Tauri host.
const previewMemoryVault = new Map<string, string>();

export async function saveVerifiedArtifact(
  filename: string,
  content: string,
  expectedSha256: string,
): Promise<SavedArtifactReceipt> {
  if (isTauriRuntime()) {
    return invoke<SavedArtifactReceipt>('save_verified_artifact', {
      filename,
      content,
      expected_sha256: expectedSha256,
    });
  }

  if (filename.includes('..') || filename.includes('/') || filename.includes('\\') || filename.startsWith('.')) {
    throw {
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Path traversal rejected in preview guard: '${filename}'`,
    } satisfies SecurityCommandError;
  }
  const actual = await computeSha256Hex(content);
  if (actual !== expectedSha256) {
    throw {
      code: 'DIGEST_MISMATCH',
      message: `Pre-save SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`,
    } satisfies SecurityCommandError;
  }
  previewMemoryVault.set(filename, content);
  return {
    filename,
    absolute_path: `/preview-sandbox/exports/${filename}`,
    sandbox_dir: '/preview-sandbox/exports',
    sha256: actual,
    byte_length: new TextEncoder().encode(content).byteLength,
    byte_exact_write_verified: true,
  };
}

export async function reopenAndVerifyArtifact(
  filename: string,
  expectedSha256: string,
  currentReleaseEpoch: number,
  artifactEpoch: number,
): Promise<VerifiedReopenReceipt> {
  if (isTauriRuntime()) {
    return invoke<VerifiedReopenReceipt>('reopen_and_verify_artifact', {
      filename,
      expected_sha256: expectedSha256,
      current_release_epoch: currentReleaseEpoch,
      artifact_epoch: artifactEpoch,
    });
  }

  if (artifactEpoch < currentReleaseEpoch) {
    throw {
      code: 'STALE_DRAFT_REJECTED',
      message: `Stale or revoked draft rejected: artifact_epoch (${artifactEpoch}) < current_release_epoch (${currentReleaseEpoch})`,
    } satisfies SecurityCommandError;
  }
  if (filename.includes('..') || filename.includes('/') || filename.includes('\\') || filename.startsWith('.')) {
    throw {
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Path traversal rejected: '${filename}'`,
    } satisfies SecurityCommandError;
  }
  const stored = previewMemoryVault.get(filename);
  if (stored === undefined) {
    throw {
      code: 'ARTIFACT_NOT_FOUND',
      message: `Artifact '${filename}' not found in preview vault`,
    } satisfies SecurityCommandError;
  }
  const actual = await computeSha256Hex(stored);
  if (actual !== expectedSha256) {
    throw {
      code: 'DIGEST_MISMATCH',
      message: `Expected ${expectedSha256}, got ${actual}`,
    } satisfies SecurityCommandError;
  }
  return {
    filename,
    absolute_path: `/preview-sandbox/exports/${filename}`,
    content: stored,
    sha256: actual,
    expected_sha256: expectedSha256,
    byte_length: new TextEncoder().encode(stored).byteLength,
    byte_exact_match: true,
    artifact_epoch: artifactEpoch,
    current_release_epoch: currentReleaseEpoch,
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
