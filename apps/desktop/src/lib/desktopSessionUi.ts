import type { SanitizedSessionView, SecurityCommandError } from './tauriBridge';

export const AUTHENTICATING_POLL_DELAY_MS = 120;
/**
 * Bugbot #5109642356: 55 × 120ms = 6600ms (>= 6000ms > 2 × HEALTH_PROBE_TIMEOUT_MS=3000ms),
 * avoiding premature timeouts during legitimate slow startup or re-login handshakes.
 */
export const AUTHENTICATING_MAX_POLLS = 55;
/**
 * PR-1b (S2-03 + S2-R2-04①): Cold-start managed Plane 1 daemon spawn polling budget:
 * 170 × 120ms = 20400ms (> STARTUP_TIMEOUT_SECS(15s) + HEALTH_PROBE_TIMEOUT_MS(3s) = 18s),
 * covering React dev StrictMode double-mount slow managed boot without premature timeout.
 */
export const MANAGED_BOOT_AUTHENTICATING_MAX_POLLS = 170;

export function resolveAuthenticatingMaxPolls(options?: {
  managedBoot?: boolean;
  maxPolls?: number;
}): number {
  if (typeof options?.maxPolls === 'number' && Number.isInteger(options.maxPolls) && options.maxPolls > 0) {
    return options.maxPolls;
  }
  return options?.managedBoot ? MANAGED_BOOT_AUTHENTICATING_MAX_POLLS : AUTHENTICATING_MAX_POLLS;
}

export interface RuntimeBootstrapRetryGuardState {
  plane1Loading: boolean;
  revokePending: boolean;
}

/**
 * R5-04: Pure guard preventing manual runtime bootstrap retries while a boot/poll is already
 * in progress OR while native C01 revoke is pending.
 */
export function canTriggerRuntimeBootstrapRetry(
  state: RuntimeBootstrapRetryGuardState,
): boolean {
  return !state.plane1Loading && !state.revokePending;
}

export type DesktopSessionViewDecision =
  | { kind: 'authenticated'; view: SanitizedSessionView }
  | { kind: 'authenticating_retry'; delayMs: number; nextAttempt: number }
  | { kind: 'terminal_locked'; message: string }
  | { kind: 'terminal_unauthenticated'; message: string };

/**
 * P2-A + Bugbot #5109416163: Classifies `get_desktop_session_state` responses so in-progress
 * `clean_exit_state === 'authenticating'` views stay in bounded loading/polling state instead of
 * prematurely terminating at `UNAUTHENTICATED`.
 */
export function classifyDesktopSessionView(
  view: SanitizedSessionView,
  pollAttempt: number,
  maxPolls = AUTHENTICATING_MAX_POLLS,
  pollDelayMs = AUTHENTICATING_POLL_DELAY_MS,
): DesktopSessionViewDecision {
  if (view.authenticated && !view.locked) {
    return { kind: 'authenticated', view };
  }
  if (!view.authenticated && !view.locked && view.clean_exit_state === 'authenticating') {
    if (pollAttempt < maxPolls) {
      return {
        kind: 'authenticating_retry',
        delayMs: pollDelayMs,
        nextAttempt: pollAttempt + 1,
      };
    }
    return {
      kind: 'terminal_unauthenticated',
      message:
        'UNAUTHENTICATED: 原生会话认证握手超时，请点击重试或通过原生认证单完成认证（clean_exit=authenticating，业务组件 0 挂载）',
    };
  }
  if (view.locked) {
    return {
      kind: 'terminal_locked',
      message: `SESSION_LOCKED: ${view.lock_reason ?? '桌面会话已按 Fail-Closed 锁定'}（clean_exit=${view.clean_exit_state}）`,
    };
  }
  return {
    kind: 'terminal_unauthenticated',
    message: `UNAUTHENTICATED: 请先通过 macOS 原生认证单完成身份认证（clean_exit=${view.clean_exit_state}，业务组件 0 挂载）`,
  };
}

export interface NativeRevokeErrorPlan {
  bannerMessage: string;
  panelError: string;
  refreshAuthoritativeState: boolean;
}

/**
 * P2-B + P0-02: Maps native revoke rejection codes to explicit UI state transitions.
 * Admission/validation rejections (`INVALID_TARGET_CONTROL_EPOCH`, `REVOKE_SCOPE_MISMATCH`,
 * `REVOKE_TARGET_MISMATCH`, `REVOKE_LOCK_CONFLICT`, `UNAUTHENTICATED`) clear the in-progress
 * "正在执行原生撤权…" panel copy and trigger an authoritative `getDesktopSessionState()` refresh
 * instead of restoring stale frontend cache or leaving the main panel stuck in-progress!
 */
export function classifyNativeRevokeError(code: string): NativeRevokeErrorPlan {
  if (code === 'REVOKE_LOCK_PERSIST_FAILED') {
    const msg =
      '原生撤权锁持久化失败（REVOKE_LOCK_PERSIST_FAILED）：在途流已断开且会话已锁定，请重试撤权或检查本地磁盘权限。';
    return {
      bannerMessage: msg,
      panelError: `SESSION_LOCKED: ${msg}`,
      refreshAuthoritativeState: false,
    };
  }
  if (code === 'REVOKE_LOCK_CONFLICT') {
    const msg =
      '原生撤权被拒绝（REVOKE_LOCK_CONFLICT）：该部署分区已存在其他主体的未决撤权锁，原锁保持未改动。';
    return {
      bannerMessage: msg,
      panelError: msg,
      refreshAuthoritativeState: true,
    };
  }
  if (code === 'INVALID_TARGET_CONTROL_EPOCH') {
    const msg =
      '原生撤权参数无效（INVALID_TARGET_CONTROL_EPOCH）：目标控制代次必须为正整数，会话状态未改动。';
    return {
      bannerMessage: msg,
      panelError: msg,
      refreshAuthoritativeState: true,
    };
  }
  if (
    code === 'UNAUTHENTICATED' ||
    code === 'REVOKE_TARGET_MISMATCH' ||
    code === 'REVOKE_SCOPE_MISMATCH'
  ) {
    const msg = `原生撤权未获准入（${code}）：请先确认当前已认证桌面会话分区。`;
    return {
      bannerMessage: msg,
      panelError: msg,
      refreshAuthoritativeState: true,
    };
  }
  const msg = `原生撤权未完成（${code}）：请重试或通过原生认证单核验会话状态。`;
  return {
    bannerMessage: msg,
    panelError: `SESSION_LOCKED: ${msg}`,
    refreshAuthoritativeState: false,
  };
}

export interface DesktopSessionBootPollController {
  cancel: () => void;
}

/**
 * Shared generation-guarded boot polling loop used by `App.tsx` (P2-A + P0-02):
 * - Automatically retries bounded `authenticating` views with backoff (`120ms`);
 * - Immediately discards late responses and cancels timers if `getCurrentGeneration() !== expectedGeneration`
 *   (e.g. when a concurrent revoke fires) or `cancel()` is invoked on unmount!
 */
export function startDesktopSessionBootPoll(options: {
  expectedGeneration: number;
  getCurrentGeneration: () => number;
  fetchSessionState: () => Promise<SanitizedSessionView>;
  normalizeError: (err: unknown) => SecurityCommandError;
  onIssuerFingerprint: (fp: string) => void;
  onLoadingChange: (loading: boolean) => void;
  onAuthenticated: (view: SanitizedSessionView) => void;
  onTerminalFailure: (message: string) => void;
  managedBoot?: boolean;
  maxPolls?: number;
  pollDelayMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}): DesktopSessionBootPollController {
  const maxPolls = resolveAuthenticatingMaxPolls({
    managedBoot: options.managedBoot,
    maxPolls: options.maxPolls,
  });
  const pollDelayMs = options.pollDelayMs ?? AUTHENTICATING_POLL_DELAY_MS;
  const setTimer = options.setTimer ?? globalThis.setTimeout.bind(globalThis);
  const clearTimer = options.clearTimer ?? globalThis.clearTimeout.bind(globalThis);

  let cancelled = false;
  let timerHandle: ReturnType<typeof setTimeout> | null = null;

  const isStillCurrent = () =>
    !cancelled && options.getCurrentGeneration() === options.expectedGeneration;

  const runPoll = (attempt: number) => {
    void options
      .fetchSessionState()
      .then((view) => {
        if (!isStillCurrent()) return;
        if (view.issuer_fingerprint && !/^0{64}$/.test(view.issuer_fingerprint)) {
          options.onIssuerFingerprint(view.issuer_fingerprint);
        }
        const decision = classifyDesktopSessionView(view, attempt, maxPolls, pollDelayMs);
        if (decision.kind === 'authenticating_retry') {
          options.onLoadingChange(true);
          timerHandle = setTimer(() => {
            timerHandle = null;
            if (!isStillCurrent()) return;
            runPoll(decision.nextAttempt);
          }, decision.delayMs);
          return;
        }
        if (decision.kind === 'authenticated') {
          options.onAuthenticated(decision.view);
          options.onLoadingChange(false);
          return;
        }
        options.onTerminalFailure(decision.message);
        options.onLoadingChange(false);
      })
      .catch((err: unknown) => {
        if (!isStillCurrent()) return;
        const normalized = options.normalizeError(err);
        options.onTerminalFailure(`${normalized.code}: ${normalized.message}`);
        options.onLoadingChange(false);
      });
  };

  runPoll(0);

  return {
    cancel: () => {
      cancelled = true;
      if (timerHandle !== null) {
        clearTimer(timerHandle);
        timerHandle = null;
      }
    },
  };
}
