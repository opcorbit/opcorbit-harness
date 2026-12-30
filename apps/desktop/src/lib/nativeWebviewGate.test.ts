import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPreviewArtifactVaultForTest,
  computeSha256Hex,
  confirmHumanAction,
  getPlane1Bootstrap,
  inspectCapabilities,
  isTauriRuntime,
  normalizeSecurityError,
  probeBackendHealth,
  reopenAndVerifyArtifact,
  saveVerifiedArtifact,
  validateBackendUrl,
  type CapabilityAuditReport,
  type HumanConfirmTicketReceipt,
  type Plane1BootstrapPayload,
} from './tauriBridge';

type MockInvokeFn = (
  cmd: string,
  args?: Record<string, unknown>,
  options?: unknown,
) => Promise<unknown>;

function installMockTauriWindow(invokeImpl: MockInvokeFn): {
  restore: () => void;
  invokeMock: ReturnType<typeof vi.fn<MockInvokeFn>>;
} {
  const previousWindow = (globalThis as Record<string, unknown>).window;
  const invokeMock = vi.fn<MockInvokeFn>(invokeImpl);
  (globalThis as Record<string, unknown>).window = {
    location: { origin: 'tauri://localhost' },
    __TAURI_INTERNALS__: {
      invoke: invokeMock,
    },
  };
  return {
    invokeMock,
    restore: () => {
      if (previousWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = previousWindow;
      }
    },
  };
}

describe('Native Tauri 2 __TAURI_INTERNALS__ WebView bridge & fail-closed gate transitions', () => {
  let restoreWindow: (() => void) | null = null;

  beforeEach(() => {
    restoreWindow = null;
    clearPreviewArtifactVaultForTest();
  });

  afterEach(() => {
    restoreWindow?.();
    restoreWindow = null;
    clearPreviewArtifactVaultForTest();
    vi.restoreAllMocks();
  });

  it('detects native Tauri runtime strictly when __TAURI_INTERNALS__.invoke is callable', () => {
    const previousWindow = (globalThis as Record<string, unknown>).window;
    try {
      delete (globalThis as Record<string, unknown>).window;
      expect(isTauriRuntime()).toBe(false);

      // Present key with undefined/null/non-callable value MUST fail closed (not treated as native Tauri)
      (globalThis as Record<string, unknown>).window = {
        __TAURI_INTERNALS__: undefined,
      };
      expect(isTauriRuntime()).toBe(false);

      (globalThis as Record<string, unknown>).window = {
        __TAURI_INTERNALS__: null,
      };
      expect(isTauriRuntime()).toBe(false);

      (globalThis as Record<string, unknown>).window = {
        __TAURI_INTERNALS__: {},
      };
      expect(isTauriRuntime()).toBe(false);

      (globalThis as Record<string, unknown>).window = {
        __TAURI_INTERNALS__: { invoke: async () => null },
      };
      expect(isTauriRuntime()).toBe(true);
    } finally {
      if (previousWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = previousWindow;
      }
    }
  });

  it('normalizes mixed-case LOCALHOST and HTTP default port :80 identically to Rust while rejecting credentials, port 0, empty port, non-root paths, IPv6, and non-loopback hosts', async () => {
    expect(validateBackendUrl('http://127.0.0.1')).toEqual({
      ok: true,
      normalized: 'http://127.0.0.1',
    });
    expect(validateBackendUrl('http://127.0.0.1:80')).toEqual({
      ok: true,
      normalized: 'http://127.0.0.1',
    });
    expect(validateBackendUrl('http://LOCALHOST:80/')).toEqual({
      ok: true,
      normalized: 'http://localhost',
    });
    expect(validateBackendUrl('http://127.0.0.1:4312/')).toEqual({
      ok: true,
      normalized: 'http://127.0.0.1:4312',
    });
    expect(validateBackendUrl('http://LOCALHOST:19630/')).toEqual({
      ok: true,
      normalized: 'http://localhost:19630',
    });
    expect(validateBackendUrl('HTTP://127.0.0.1:19631')).toEqual({
      ok: true,
      normalized: 'http://127.0.0.1:19631',
    });

    // F04 preview save/reopen parity: boundOrigin normalizes :80 identically to canonical RFC/WHATWG origin
    const body = 'f04 default port 80 canonical origin parity payload';
    const digest = await computeSha256Hex(body);
    const savedDefaultPort = await saveVerifiedArtifact({
      filename: 'f04-port80-parity.md',
      content: body,
      expectedSha256: digest,
      artifactId: 'art_port80_parity_001',
      releaseId: 'rel_port80_parity_001',
      originalReleaseEpoch: 1,
      serverReleaseReceiptId: 'rcpt_port80_parity_001',
      boundOrigin: 'http://LOCALHOST:80/',
    });
    expect(savedDefaultPort.bound_origin).toBe('http://localhost');
    const reopenedDefaultPort = await reopenAndVerifyArtifact({
      filename: 'f04-port80-parity.md',
      currentReleaseEpoch: 1,
      expectedArtifactId: 'art_port80_parity_001',
      expectedSha256: digest,
    });
    expect(reopenedDefaultPort.bound_origin).toBe('http://localhost');

    const rejected = [
      'http://user:pass@127.0.0.1:19630',
      'http://user@localhost:19630',
      'http://127.0.0.1:0',
      'http://localhost:0/',
      'http://127.0.0.1:',
      'http://localhost:/',
      'http://127.0.0.1:19630/evil',
      'http://127.0.0.1:19630/?x=1',
      'http://127.0.0.1:19630/#frag',
      'http://127.0.0.1.evil.com:19630',
      'http://localhost.evil.com:19630',
      'https://127.0.0.1:19630',
      'https://localhost:19630',
      'http://[::1]:19630',
      'http://0.0.0.0:19630',
      'tauri://localhost',
      'file:///etc/passwd',
    ];
    for (const candidate of rejected) {
      expect(validateBackendUrl(candidate).ok, `expected rejection for ${candidate}`).toBe(
        false,
      );
    }
  });

  it('validates native getPlane1Bootstrap IPC response and fails closed on unreachable, 503, malformed, non-loopback, or secret-leaking payloads', async () => {
    const validPayload: Plane1BootstrapPayload = {
      api_base_url: 'http://LOCALHOST:19632/',
      session_token: 'p1tok_test_aaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      execution_mode: 'byos_internal_self_use',
      browser_target_url: 'http://localhost:19632/__local-browser-target?tag=desktop-live',
      runtime_pid: 4242,
      allowed_origins: [
        'tauri://localhost',
        'http://tauri.localhost',
        'http://127.0.0.1:*',
        'http://localhost:*',
      ],
    };

    // 1. Valid native IPC bootstrap normalizes loopback URL cleanly
    let mode:
      | 'valid'
      | 'unreachable'
      | 'http503'
      | 'malformed_null'
      | 'non_loopback'
      | 'empty_token'
      | 'bad_mode'
      | 'leaked_hmac'
      | 'cross_origin_browser_target' = 'valid';

    const mock = installMockTauriWindow(async (cmd) => {
      expect(cmd).toBe('get_plane1_bootstrap');
      switch (mode) {
        case 'valid':
          return validPayload;
        case 'unreachable':
          throw {
            code: 'RUNTIME_UNREACHABLE',
            message: 'Plane 1 runtime at http://127.0.0.1:19632 refused connection',
          };
        case 'http503':
          throw {
            code: 'RUNTIME_UNHEALTHY',
            message: 'Plane 1 runtime health endpoint returned HTTP 503',
          };
        case 'malformed_null':
          return null;
        case 'non_loopback':
          return { ...validPayload, api_base_url: 'https://evil.example.com' };
        case 'empty_token':
          return { ...validPayload, session_token: '   ' };
        case 'bad_mode':
          return { ...validPayload, execution_mode: 'untrusted_mode' };
        case 'leaked_hmac':
          return {
            ...validPayload,
            human_confirm_hmac_secret: 'p1hcsec_test_111111111111111111111111',
          };
        case 'cross_origin_browser_target':
          return {
            ...validPayload,
            browser_target_url: 'https://evil.example.com/phish',
          };
      }
    });
    restoreWindow = mock.restore;

    const ok = await getPlane1Bootstrap();
    expect(ok.api_base_url).toBe('http://localhost:19632');
    expect(ok.session_token).toBe(validPayload.session_token);
    expect(mock.invokeMock).toHaveBeenCalledTimes(1);

    // 2. Native Rust fail-closed errors propagate with normalized codes
    mode = 'unreachable';
    await expect(getPlane1Bootstrap()).rejects.toMatchObject({
      code: 'RUNTIME_UNREACHABLE',
    });

    mode = 'http503';
    await expect(getPlane1Bootstrap()).rejects.toMatchObject({
      code: 'RUNTIME_UNHEALTHY',
    });

    // 3. Malformed / non-loopback / secret-leaking IPC responses fail closed in bridge
    mode = 'malformed_null';
    await expect(getPlane1Bootstrap()).rejects.toMatchObject({
      code: 'INVALID_BOOTSTRAP_PAYLOAD',
    });

    mode = 'non_loopback';
    await expect(getPlane1Bootstrap()).rejects.toMatchObject({
      code: 'INVALID_RUNTIME_ORIGIN',
    });

    mode = 'empty_token';
    await expect(getPlane1Bootstrap()).rejects.toMatchObject({
      code: 'INVALID_BOOTSTRAP_PAYLOAD',
    });

    mode = 'bad_mode';
    await expect(getPlane1Bootstrap()).rejects.toMatchObject({
      code: 'INVALID_BOOTSTRAP_PAYLOAD',
    });

    mode = 'leaked_hmac';
    await expect(getPlane1Bootstrap()).rejects.toMatchObject({
      code: 'BOOTSTRAP_SECRET_LEAK_BLOCKED',
    });

    mode = 'cross_origin_browser_target';
    await expect(getPlane1Bootstrap()).rejects.toMatchObject({
      code: 'INVALID_BOOTSTRAP_PAYLOAD',
    });
  });

  it('validates native confirmHumanAction IPC receipts and fails closed on decline, mismatch, or invalid ticket', async () => {
    const baseReceipt: HumanConfirmTicketReceipt = {
      approved: true,
      action: 'browser_irreversible',
      action_id: 'act_native_gate_001',
      target: 'http://127.0.0.1:19633/checkout',
      human_confirm_ticket: 'p1tkt.v1.eyJ2IjoxfQ.0123456789abcdef',
      issued_at_ms: 1_700_000_000_000,
      expires_at_ms: 1_700_000_060_000,
    };

    let scenario:
      | 'approved'
      | 'declined_err'
      | 'approved_false'
      | 'action_mismatch'
      | 'id_mismatch'
      | 'target_mismatch'
      | 'bad_ticket_prefix'
      | 'expired_window' = 'approved';

    const mock = installMockTauriWindow(async (cmd, args) => {
      expect(cmd).toBe('confirm_human_action');
      expect(args).toEqual({
        action: 'browser_irreversible',
        action_id: 'act_native_gate_001',
        summary: 'Confirm staging submit',
        target: 'http://127.0.0.1:19633/checkout',
      });
      switch (scenario) {
        case 'approved':
          return baseReceipt;
        case 'declined_err':
          throw {
            code: 'HUMAN_CONFIRMATION_DECLINED',
            message: 'Operator cancelled native OS confirmation dialog',
          };
        case 'approved_false':
          return { ...baseReceipt, approved: false };
        case 'action_mismatch':
          return { ...baseReceipt, action: 'pr_merge' };
        case 'id_mismatch':
          return { ...baseReceipt, action_id: 'act_other_999' };
        case 'target_mismatch':
          return { ...baseReceipt, target: 'https://evil.example.com' };
        case 'bad_ticket_prefix':
          return { ...baseReceipt, human_confirm_ticket: 'forged_ticket' };
        case 'expired_window':
          return { ...baseReceipt, expires_at_ms: baseReceipt.issued_at_ms };
      }
    });
    restoreWindow = mock.restore;

    const input = {
      action: 'browser_irreversible' as const,
      actionId: 'act_native_gate_001',
      summary: 'Confirm staging submit',
      target: 'http://127.0.0.1:19633/checkout',
    };

    const receipt = await confirmHumanAction(input);
    expect(receipt.approved).toBe(true);
    expect(receipt.human_confirm_ticket).toBe(baseReceipt.human_confirm_ticket);

    scenario = 'declined_err';
    await expect(confirmHumanAction(input)).rejects.toMatchObject({
      code: 'HUMAN_CONFIRMATION_DECLINED',
    });

    for (const badScenario of [
      'approved_false',
      'action_mismatch',
      'id_mismatch',
      'target_mismatch',
      'bad_ticket_prefix',
      'expired_window',
    ] as const) {
      scenario = badScenario;
      await expect(
        confirmHumanAction(input),
        `expected fail-closed rejection for ${badScenario}`,
      ).rejects.toMatchObject({
        code: 'INVALID_HUMAN_CONFIRM_RECEIPT',
      });
    }
  });

  it('routes inspectCapabilities, saveVerifiedArtifact, and reopenAndVerifyArtifact through native __TAURI_INTERNALS__ and preserves Rust security errors', async () => {
    const auditReport: CapabilityAuditReport = {
      app_identifier: 'com.opcorbit.harness.desktop',
      capability_id: 'opcorbit-minimal-main',
      caller_window: 'main',
      caller_origin: 'tauri://localhost/',
      allowed_windows: ['main'],
      allowed_commands: [
        'save_verified_artifact',
        'reopen_and_verify_artifact',
        'inspect_capabilities',
        'get_plane1_bootstrap',
        'confirm_human_action',
      ],
      blocked_capabilities: [],
      sandbox_exports_dir: '/sandbox/exports',
      csp_policy: "default-src 'self'",
      symlink_protection: true,
      path_traversal_protection: true,
      stale_draft_epoch_gate: true,
      arbitrary_shell_blocked: true,
      unrestricted_fs_blocked: true,
    };

    const mock = installMockTauriWindow(async (cmd, args) => {
      if (cmd === 'inspect_capabilities') return auditReport;
      if (cmd === 'save_verified_artifact') {
        expect(args?.filename).toBe('../escape.md');
        throw {
          code: 'PATH_TRAVERSAL_REJECTED',
          message: 'Path traversal rejected by Rust host',
        };
      }
      if (cmd === 'reopen_and_verify_artifact') {
        throw {
          code: 'STALE_DRAFT_REJECTED',
          message: 'Persisted original_release_epoch (1) < current_release_epoch (2)',
        };
      }
      throw new Error(`Unexpected command ${cmd}`);
    });
    restoreWindow = mock.restore;

    const inspected = await inspectCapabilities();
    expect(inspected.caller_window).toBe('main');
    expect(inspected.caller_origin).toBe('tauri://localhost/');

    try {
      await saveVerifiedArtifact({
        filename: '../escape.md',
        content: 'blocked',
        expectedSha256: 'a'.repeat(64),
        artifactId: 'art_native_001',
        releaseId: 'rel_native_001',
        originalReleaseEpoch: 1,
        serverReleaseReceiptId: 'rcpt_native_001',
      });
      throw new Error('Expected saveVerifiedArtifact to reject');
    } catch (err) {
      expect(normalizeSecurityError(err).code).toBe('PATH_TRAVERSAL_REJECTED');
    }

    try {
      await reopenAndVerifyArtifact({
        filename: 'approved.md',
        currentReleaseEpoch: 2,
        expectedArtifactId: 'art_native_001',
      });
      throw new Error('Expected reopenAndVerifyArtifact to reject');
    } catch (err) {
      expect(normalizeSecurityError(err).code).toBe('STALE_DRAFT_REJECTED');
    }
  });

  it('probeBackendHealth fails closed on non-loopback origin, HTTP 503, and unreachable loopback without leaking Bearer across origins', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBeUndefined();
      return new Response(JSON.stringify({ ok: false }), { status: 503 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Non-loopback rejected before fetch
    const blocked = await probeBackendHealth('https://evil.example.com', 'tok_secret', {
      sessionOrigin: 'https://evil.example.com',
    });
    expect(blocked.reachable).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // Cross-origin Bearer stripped & HTTP 503 fails closed
    const degraded = await probeBackendHealth('http://LOCALHOST:19634/', 'tok_secret', {
      sessionOrigin: 'http://127.0.0.1:19634',
    });
    expect(degraded.reachable).toBe(false);
    expect(degraded.statusText).toContain('HTTP 503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
