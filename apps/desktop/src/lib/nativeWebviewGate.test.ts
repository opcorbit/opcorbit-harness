import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPreviewArtifactVaultForTest,
  computeSha256Hex,
  confirmHumanAction,
  desktopRuntimeHygiene,
  desktopUpdaterAction,
  getDesktopSessionState,
  inspectCapabilities,
  isTauriRuntime,
  normalizeSecurityError,
  openNativeAuthSheet,
  probeBackendHealth,
  reopenAndVerifyArtifact,
  revokeDesktopSessionNative,
  saveVerifiedArtifact,
  submitQuickDraft,
  validateBackendUrl,
  type CapabilityAuditReport,
  type HumanConfirmTicketReceipt,
  type RuntimeHygieneSnapshot,
  type SanitizedSessionView,
  type UpdaterStatusSnapshot,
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

  it('validates native getDesktopSessionState IPC response and fails closed on unreachable, 503, malformed, non-loopback, or credential-leaking payloads', async () => {
    const validView: SanitizedSessionView = {
      connected: true,
      runtime_connected: true,
      authenticated: true,
      locked: false,
      lock_reason: null,
      session_generation: 2,
      issuer_fingerprint: 'a'.repeat(64),
      principal_summary: 'owner@local',
      execution_mode: 'byos_internal_self_use',
      transport_mode: 'tauri_ipc_zero_credential',
      api_base_url: 'http://LOCALHOST:19632/',
      browser_target_url: 'http://localhost:19632/__local-browser-target?tag=desktop-live',
      runtime_pid: 4242,
      allowed_origins: [
        'tauri://localhost',
        'http://tauri.localhost',
        'http://127.0.0.1:*',
        'http://localhost:*',
      ],
      clean_exit_state: 'dirty',
      pending_revoke_locked: false,
    };

    let mode:
      | 'valid'
      | 'unreachable'
      | 'http503'
      | 'malformed_null'
      | 'non_loopback'
      | 'bad_mode'
      | 'leaked_session_token'
      | 'leaked_hmac'
      | 'leaked_proxy_handle'
      | 'cross_origin_browser_target' = 'valid';

    const mock = installMockTauriWindow(async (cmd) => {
      expect(cmd).toBe('get_desktop_session_state');
      switch (mode) {
        case 'valid':
          return validView;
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
          return { ...validView, api_base_url: 'https://evil-marker-xyz.example.com' };
        case 'bad_mode':
          return { ...validView, execution_mode: 'untrusted_mode' };
        case 'leaked_session_token':
          return {
            ...validView,
            session_token: 'p1tok_should_never_cross_ipc_000000000000',
          };
        case 'leaked_hmac':
          return {
            ...validView,
            human_confirm_hmac_secret: 'p1hcsec_test_111111111111111111111111',
          };
        case 'leaked_proxy_handle':
          return {
            ...validView,
            proxy_handle: 'loopback_handle_forbidden_by_c3',
          };
        case 'cross_origin_browser_target':
          return {
            ...validView,
            browser_target_url: 'https://evil.example.com/phish',
          };
      }
    });
    restoreWindow = mock.restore;

    const ok = await getDesktopSessionState();
    expect(ok.api_base_url).toBe('http://localhost:19632');
    expect(ok.transport_mode).toBe('tauri_ipc_zero_credential');
    expect('session_token' in ok).toBe(false);
    expect(mock.invokeMock).toHaveBeenCalledTimes(1);

    // Native Rust fail-closed errors propagate with normalized codes
    mode = 'unreachable';
    await expect(getDesktopSessionState()).rejects.toMatchObject({
      code: 'RUNTIME_UNREACHABLE',
    });

    mode = 'http503';
    await expect(getDesktopSessionState()).rejects.toMatchObject({
      code: 'RUNTIME_UNHEALTHY',
    });

    // Malformed / non-loopback / credential-leaking IPC responses fail closed in bridge
    mode = 'malformed_null';
    await expect(getDesktopSessionState()).rejects.toMatchObject({
      code: 'INVALID_SESSION_VIEW',
    });

    mode = 'non_loopback';
    // P2-D: Both the directly thrown INVALID_RUNTIME_ORIGIN error AND normalizeSecurityError(err)
    // MUST use a static sanitized message and NEVER echo the raw or normalized origin!
    let nonLoopbackErr: unknown = null;
    try {
      await getDesktopSessionState();
    } catch (err) {
      nonLoopbackErr = err;
    }
    expect(nonLoopbackErr).toMatchObject({
      code: 'INVALID_RUNTIME_ORIGIN',
      message: 'INVALID_RUNTIME_ORIGIN',
    });
    expect(String((nonLoopbackErr as { message?: unknown })?.message ?? '')).not.toContain(
      'evil-marker-xyz',
    );
    expect(normalizeSecurityError(nonLoopbackErr)).toEqual({
      code: 'INVALID_RUNTIME_ORIGIN',
      message: 'INVALID_RUNTIME_ORIGIN',
    });
    expect(normalizeSecurityError(nonLoopbackErr).message).not.toContain('evil-marker-xyz');

    mode = 'bad_mode';
    await expect(getDesktopSessionState()).rejects.toMatchObject({
      code: 'INVALID_SESSION_VIEW',
    });

    mode = 'leaked_session_token';
    await expect(getDesktopSessionState()).rejects.toMatchObject({
      code: 'CREDENTIAL_LEAK_BLOCKED',
    });

    mode = 'leaked_hmac';
    await expect(getDesktopSessionState()).rejects.toMatchObject({
      code: 'CREDENTIAL_LEAK_BLOCKED',
    });

    mode = 'leaked_proxy_handle';
    await expect(getDesktopSessionState()).rejects.toMatchObject({
      code: 'CREDENTIAL_LEAK_BLOCKED',
    });

    mode = 'cross_origin_browser_target';
    await expect(getDesktopSessionState()).rejects.toMatchObject({
      code: 'INVALID_SESSION_VIEW',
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
      capability_ids: ['opcorbit-minimal-main', 'opcorbit-quick-capture'],
      caller_window: 'main',
      caller_origin: 'tauri://localhost/',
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
        'desktop_runtime_hygiene',
        'desktop_updater_action',
        'desktop_speech_action',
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
      if (cmd === 'open_native_auth_sheet') {
        const req = args?.request as { mode?: string; issuer_fingerprint?: string };
        if (req?.mode === 'revoke') {
          return {
            sheet_state: 'native_sheet_locked_pending_revoke',
            issuer_fingerprint: req.issuer_fingerprint ?? 'b'.repeat(64),
            authenticated: false,
            locked: true,
            pending_revoke_locked: true,
            lock_reason: 'PENDING_REVOKE_LOCK_ACTIVE',
            revoke_operation_id: 'revop_test_001',
            disconnected_sse_count: 2,
            cancelled_fetch_count: 1,
            credentials_exposed_to_webview: false,
            message: 'revoked',
          };
        }
        return {
          sheet_state: 'native_sheet_pending_operator',
          issuer_fingerprint: req?.issuer_fingerprint ?? 'b'.repeat(64),
          authenticated: false,
          locked: false,
          pending_revoke_locked: false,
          lock_reason: null,
          revoke_operation_id: null,
          disconnected_sse_count: 0,
          cancelled_fetch_count: 0,
          credentials_exposed_to_webview: false,
          message: 'ok',
        };
      }
      if (cmd === 'submit_quick_draft') {
        throw {
          code: 'UNAUTHORIZED_WINDOW_COMMAND',
          message: 'main window cannot invoke quick-capture command',
        };
      }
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
      if (cmd === 'desktop_runtime_hygiene') {
        const req = args?.request as { action?: string };
        return {
          lifecycle_phase: 'running_managed',
          runtime_ownership: 'managed',
          accept_first_mouse_enabled: true,
          idle_timeout_secs: 1800,
          idle_elapsed_secs: 15,
          hibernation_count: 0,
          wake_count: 0,
          last_hibernated_at_ms: null,
          last_woke_at_ms: null,
          active_fetch_count: 0,
          active_sse_count: 0,
          in_flight_human_confirms: 0,
          host_pid: 1234,
          managed_runtime_pid: 5678,
          host_rss_bytes: 64 * 1024 * 1024,
          host_phys_footprint_bytes: 48 * 1024 * 1024,
          managed_rss_bytes: 32 * 1024 * 1024,
          managed_phys_footprint_bytes: 24 * 1024 * 1024,
          cache_scope: 'app_cache/opcorbit-cache',
          cache_bytes: 1024,
          cache_files: 1,
          cache_max_bytes: 256 * 1024 * 1024,
          cache_ttl_secs: 604800,
          last_cleanup:
            req?.action === 'run_cache_cleanup'
              ? {
                  cache_scope: 'app_cache/opcorbit-cache',
                  deleted_files: 1,
                  deleted_bytes: 1024,
                  deleted_empty_dirs: 0,
                  remaining_files: 0,
                  remaining_bytes: 0,
                  skipped_symlinks: 0,
                  skipped_protected: 0,
                  failed_entries: 0,
                  ttl_secs: 604800,
                  max_bytes: 256 * 1024 * 1024,
                  ran_at_ms: 1700000000000,
                }
              : null,
          refreshed_session_view: null,
        } satisfies RuntimeHygieneSnapshot;
      }
      if (cmd === 'desktop_updater_action') {
        const req = args?.request as { action?: string };
        if (req?.action === 'confirm_install_and_relaunch') {
          throw {
            code: 'UPDATER_NOT_CONFIGURED',
            message: '未配置发布公钥（Fail-Closed 默认关闭）',
          };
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
        } satisfies UpdaterStatusSnapshot;
      }
      throw new Error(`Unexpected command ${cmd}`);
    });
    restoreWindow = mock.restore;

    const inspected = await inspectCapabilities();
    expect(inspected.caller_window).toBe('main');
    expect(inspected.caller_origin).toBe('tauri://localhost/');
    expect(inspected.allowed_commands).toHaveLength(12);
    expect(inspected.allowed_commands).toContain('desktop_speech_action');
    expect(inspected.allowed_commands).toContain('desktop_runtime_hygiene');
    expect(inspected.allowed_commands).toContain('desktop_updater_action');
    expect(inspected.allowed_commands).not.toContain('get_plane1_bootstrap');

    const updaterStatus = await desktopUpdaterAction({ action: 'get_status' });
    expect(updaterStatus.configured).toBe(false);
    expect(updaterStatus.update_available).toBe(false);
    expect(updaterStatus.reason_code).toBe('UPDATER_NOT_CONFIGURED');
    await expect(
      desktopUpdaterAction({
        action: 'confirm_install_and_relaunch',
        pending_token: 'upd_tok_fake',
      }),
    ).rejects.toMatchObject({ code: 'UPDATER_NOT_CONFIGURED' });

    const hygieneSnap = await desktopRuntimeHygiene({ action: 'inspect' });
    expect(hygieneSnap.accept_first_mouse_enabled).toBe(true);
    expect(hygieneSnap.cache_scope).toBe('app_cache/opcorbit-cache');
    const cleanedSnap = await desktopRuntimeHygiene({ action: 'run_cache_cleanup' });
    expect(cleanedSnap.last_cleanup?.deleted_files).toBe(1);

    const sheet = await openNativeAuthSheet({ issuerFingerprint: 'b'.repeat(64) });
    expect(sheet.credentials_exposed_to_webview).toBe(false);
    expect(sheet.locked).toBe(false);

    const revoked = await revokeDesktopSessionNative({
      issuerFingerprint: 'b'.repeat(64),
      tenantId: 'tenant_synth_001',
      actorId: 'owner_a',
      targetControlEpoch: 4,
    });
    expect(revoked.locked).toBe(true);
    expect(revoked.pending_revoke_locked).toBe(true);
    expect(revoked.disconnected_sse_count).toBe(2);
    expect(revoked.cancelled_fetch_count).toBe(1);
    expect(revoked.credentials_exposed_to_webview).toBe(false);

    // P1-01: In Tauri runtime, probeBackendHealth never leaks JS Bearer over loopback fetch
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const tauriProbe = await probeBackendHealth('http://127.0.0.1:3000', 'sess_secret_bearer', {
      sessionOrigin: 'http://127.0.0.1:3000',
    });
    expect(tauriProbe.reachable).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // P2-04: normalizeSecurityError maps ONLY known allowlisted codes to fixed static messages,
    // and converges unknown structured codes + raw Errors to UNEXPECTED_RUNTIME_ERROR (0 dynamic reflection!)
    const knownSanitized = normalizeSecurityError({
      code: 'INVALID_SESSION_VIEW',
      message: 'Failed with Bearer secret_jwt_123 and MARKER_DYNAMIC_EXEC_MODE',
    });
    expect(knownSanitized.code).toBe('INVALID_SESSION_VIEW');
    expect(knownSanitized.message).toBe('INVALID_SESSION_VIEW');
    expect(knownSanitized.message).not.toContain('secret_jwt_123');
    expect(knownSanitized.message).not.toContain('MARKER_DYNAMIC_EXEC_MODE');

    const unknownCodeSanitized = normalizeSecurityError({
      code: 'NOT_IN_REGISTRY',
      message: 'RAW_STRUCTURED_MARKER_ABC',
    });
    expect(unknownCodeSanitized.code).toBe('UNEXPECTED_RUNTIME_ERROR');
    expect(unknownCodeSanitized.message).toBe('UNEXPECTED_RUNTIME_ERROR');
    expect(unknownCodeSanitized.message).not.toContain('RAW_STRUCTURED_MARKER_ABC');

    const unknownNormalized = normalizeSecurityError(
      new Error('RAW_UNTRUSTED_STACK_DETAIL_XYZ'),
    );
    expect(unknownNormalized.code).toBe('UNEXPECTED_RUNTIME_ERROR');
    expect(unknownNormalized.message).toBe('UNEXPECTED_RUNTIME_ERROR');
    expect(unknownNormalized.message).not.toContain('RAW_UNTRUSTED_STACK_DETAIL_XYZ');

    await expect(
      submitQuickDraft({ draftClientId: 'draft_001', bodyText: 'cross-window test' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED_WINDOW_COMMAND' });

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
