import { OpcOrbitLoader } from '../../../src/ui/harness/OpcOrbitBrand';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  FileCheck2,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  Power,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  Wifi,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import type { CommandPaletteActionItem } from '@opcorbit/plane1-cockpit-ui';
import { Plane1ThinHostApp } from '@opcorbit/plane1-cockpit-runtime/host';
import { DesktopAdapter, DesktopWorkbenchHost } from './wb30/DesktopWorkbenchHost';
import type {
  Plane1HostBootstrapConfig,
  Plane1HumanConfirmContext,
} from '@opcorbit/plane1-cockpit-runtime/client-types';
import {
  SYNTHETIC_TENANT,
  type ExecutionMode,
} from './data/syntheticFixtures';
import {
  createInitialDesktopSessionState,
  executeControlPlaneRevoke,
  fetchDesktopSessionSnapshot,
  signInDesktopSession,
  signOutDesktopSession,
  switchDesktopExecutionMode,
  type DesktopSessionState,
} from './lib/apiClient';
import {
  ALLOWED_BACKEND_PRESETS,
  confirmHumanAction,
  createDesktopIpcFetchImpl,
  desktopRuntimeHygiene,
  getDesktopSessionState,
  isTauriRuntime,
  normalizeSecurityError,
  openNativeAuthSheet,
  probeBackendHealth,
  revokeDesktopSessionNative,
  validateBackendUrl,
  type NativeAuthSheetReceipt,
  type RuntimeHygieneAction,
  type RuntimeHygieneSnapshot,
  type RuntimeLifecyclePhase,
  type SanitizedSessionView,
} from './lib/tauriBridge';
import {
  canTriggerRuntimeBootstrapRetry,
  classifyNativeRevokeError,
  startDesktopSessionBootPoll,
} from './lib/desktopSessionUi';
import {
  applyThemePreferenceToDocument,
  cycleThemePreference,
  detectSystemDarkMode,
  resolveEffectiveTheme,
  shouldUseReloginModalForFocus,
  subscribeSystemColorScheme,
  type ThemePreference,
} from './lib/themeMode';
import { F04ArtifactPanel } from './components/F04ArtifactPanel';
import { F05CapabilitiesPanel } from './components/F05CapabilitiesPanel';
import { InternalSelfUseBanner } from './components/InternalSelfUseBanner';
import { SpeechDictationBridge } from './components/SpeechDictationBridge';
import { UpdaterStatusModal } from './components/UpdaterStatusModal';

const LOCAL_PLANE1_FETCH_TIMEOUT_MS = 5000;
export const MANAGED_RUNTIME_WAKE_GRACE_MS = 21_000;

/**
 * W4 PR-a (`P1-03` + Bugbot #5114470336): For `tauri_ipc_zero_credential` paths, include the 21s
 * managed cold-wake grace window (5000 + 21000 = 26000ms > 20500ms worst-case Rust wake:
 * 2500ms reap + 15000ms startup + 3000ms health probe) so JS timers do not prematurely cancel
 * a cold wake before Rust completes startup + health verification.
 */
export function resolveLocalPlane1FetchTimeoutMs(
  transportMode: string | null | undefined,
): number {
  return transportMode === 'tauri_ipc_zero_credential'
    ? LOCAL_PLANE1_FETCH_TIMEOUT_MS + MANAGED_RUNTIME_WAKE_GRACE_MS
    : LOCAL_PLANE1_FETCH_TIMEOUT_MS;
}

/**
 * W4 PR-a (`P2-01`): Keeps `<Plane1ThinHostApp>` mount key stable across managed hibernation
 * wakes onto new ephemeral loopback ports within the same authenticated session generation.
 */
export function computePlane1HostMountKey(
  session: Pick<
    SanitizedSessionView,
    'transport_mode' | 'api_base_url' | 'session_generation'
  >,
  retryNonce: number,
): string {
  if (session.transport_mode === 'tauri_ipc_zero_credential') {
    return `ipc-gen-${session.session_generation}:${retryNonce}`;
  }
  return `${session.api_base_url ?? 'ipc'}:${retryNonce}`;
}

/**
 * W4 PR-a (`P2-01` + `PR-A-P1-01` Fail-Closed): Refreshes display metadata (`api_base_url`,
 * `runtime_pid`, `execution_mode`) after a managed wake/inspect ONLY when both `prev` and
 * `refreshed` are authenticated, unlocked, and match `transport_mode` + `session_generation`.
 * In ALL other cases (including `prev === null` after C01 revoke, `prev.locked`, or mismatched
 * generation), returns `prev` unchanged so stale wake responses can NEVER resurrect a session.
 */
export function mergeRefreshedSessionMetadata(
  prev: SanitizedSessionView | null,
  refreshed: SanitizedSessionView | null,
): SanitizedSessionView | null {
  if (
    !prev ||
    !prev.authenticated ||
    prev.locked ||
    !refreshed ||
    !refreshed.authenticated ||
    refreshed.locked ||
    prev.transport_mode !== refreshed.transport_mode ||
    prev.session_generation !== refreshed.session_generation
  ) {
    return prev;
  }
  return {
    ...prev,
    runtime_connected: refreshed.runtime_connected,
    api_base_url: refreshed.api_base_url,
    browser_target_url: refreshed.browser_target_url,
    runtime_pid: refreshed.runtime_pid,
    execution_mode: refreshed.execution_mode,
  };
}

/**
 * W4 PR-a (`PR-A-P1-01`): Serializes hygiene/wake state updates against `sessionViewGenerationRef`
 * so a C01 revoke occurring mid-await discards all late snapshot, session, error, and loading
 * mutations across `try`, `catch`, and `finally`.
 */
export async function runGuardedHygieneAction(params: {
  action: RuntimeHygieneAction;
  expectedViewGen: number;
  getCurrentViewGen: () => number;
  runHygiene: (action: RuntimeHygieneAction) => Promise<RuntimeHygieneSnapshot>;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
  setSnapshot: (snap: RuntimeHygieneSnapshot) => void;
  onRefreshedSessionView: (view: SanitizedSessionView) => void;
}): Promise<void> {
  params.setLoading(true);
  params.setError(null);
  try {
    const snap = await params.runHygiene(params.action);
    if (params.getCurrentViewGen() !== params.expectedViewGen) {
      return;
    }
    params.setSnapshot(snap);
    if (snap.refreshed_session_view) {
      params.onRefreshedSessionView(snap.refreshed_session_view);
    }
  } catch (err) {
    if (params.getCurrentViewGen() !== params.expectedViewGen) {
      return;
    }
    const normalized = normalizeSecurityError(err);
    params.setError(`${normalized.code}: ${normalized.message}`);
  } finally {
    if (params.getCurrentViewGen() !== params.expectedViewGen) {
      return;
    }
    params.setLoading(false);
  }
}

function formatMemoryBytesCompact(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '--';
  }
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

function formatLifecyclePhaseLabel(phase: RuntimeLifecyclePhase | undefined): string {
  switch (phase) {
    case 'running_managed':
      return '运行中（受管）';
    case 'running_external':
      return '运行中（外部）';
    case 'hibernating':
      return '休眠回收中';
    case 'hibernated':
      return '已休眠';
    case 'waking':
      return '唤醒中';
    case 'locked':
      return '已锁定';
    case 'stopped':
      return '已停止';
    default:
      return '体检就绪';
  }
}

export function DesktopRuntimeHygienePopover({
  snapshot,
  loading,
  error,
  onRunAction,
  onClose,
}: {
  snapshot: RuntimeHygieneSnapshot | null;
  loading: boolean;
  error: string | null;
  onRunAction: (action: RuntimeHygieneAction) => void;
  onClose: () => void;
}) {
  const phase = snapshot?.lifecycle_phase;
  const isHibernated = phase === 'hibernated' || phase === 'stopped';
  return (
    <div
      className="tile"
      role="dialog"
      aria-label="桌面运行时体检与缓存卫生面板"
      data-testid="desktop-hygiene-popover" data-desktop-blocking-overlay="true"
      style={{
        position: 'absolute',
        top: 46,
        right: 12,
        zIndex: 45,
        width: 396,
        maxWidth: 'calc(100% - 24px)',
        boxShadow: '0 14px 36px rgba(15, 23, 42, 0.2)',
      }}
    >
      <div className="between" style={{ marginBottom: 8 }}>
        <div className="h" style={{ gap: 6 }}>
          <Activity size={14} aria-hidden="true" />
          <strong>运行时体检与缓存卫生</strong>
        </div>
        <button
          type="button"
          className="btn ghost"
          style={{ padding: '2px 6px' }}
          aria-label="关闭运行时体检面板"
          onClick={onClose}
          data-testid="desktop-hygiene-close-btn"
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>

      {error && (
        <div
          className="notice warn"
          style={{ padding: '6px 10px', marginBottom: 8, fontSize: 12 }}
          data-testid="desktop-hygiene-error"
        >
          {error}
        </div>
      )}

      <div className="stack" style={{ gap: 7, fontSize: 12 }}>
        <div className="between">
          <span style={{ color: 'var(--sub)' }}>生命周期状态</span>
          <span
            className={`chip ${phase === 'hibernated' ? 'tone-warn' : phase === 'locked' ? 'tone-bad' : 'tone-good'}`}
            data-testid="desktop-hygiene-phase-chip"
          >
            {formatLifecyclePhaseLabel(phase)}
          </span>
        </div>
        <div className="between">
          <span style={{ color: 'var(--sub)' }}>非聚焦一击直达（acceptFirstMouse）</span>
          <span className="mono" style={{ color: 'var(--fg)', whiteSpace: 'nowrap' }}>
            {snapshot ? (snapshot.accept_first_mouse_enabled ? '已开启' : '未开启') : '--'}
          </span>
        </div>
        <div className="between">
          <span style={{ color: 'var(--sub)' }}>空闲休眠（30m） / 唤醒</span>
          <span className="mono" style={{ color: 'var(--fg)', whiteSpace: 'nowrap' }}>
            {snapshot
              ? `${snapshot.idle_elapsed_secs}s / ${snapshot.idle_timeout_secs}s · 休眠 ${snapshot.hibernation_count} / 唤醒 ${snapshot.wake_count}`
              : '--'}
          </span>
        </div>
        <div className="between">
          <span style={{ color: 'var(--sub)' }}>在途流量（REST / SSE / 人工确认）</span>
          <span className="mono" style={{ color: 'var(--fg)', whiteSpace: 'nowrap' }}>
            {snapshot
              ? `${snapshot.active_fetch_count} / ${snapshot.active_sse_count} / ${snapshot.in_flight_human_confirms}`
              : '--'}
          </span>
        </div>
        <div className="between">
          <span style={{ color: 'var(--sub)' }}>宿主内存（RSS / 物理占用）</span>
          <span className="mono" style={{ color: 'var(--fg)', whiteSpace: 'nowrap' }}>
            {snapshot
              ? `${formatMemoryBytesCompact(snapshot.host_rss_bytes)} / ${formatMemoryBytesCompact(snapshot.host_phys_footprint_bytes)}`
              : '--'}
          </span>
        </div>
        <div className="between">
          <span style={{ color: 'var(--sub)' }}>受管运行时内存（RSS）</span>
          <span className="mono" style={{ color: 'var(--fg)', whiteSpace: 'nowrap' }}>
            {snapshot?.managed_runtime_pid
              ? `${formatMemoryBytesCompact(snapshot.managed_rss_bytes)} (PID ${snapshot.managed_runtime_pid})`
              : snapshot?.runtime_ownership === 'external'
                ? '外部运行时（不休眠）'
                : '--'}
          </span>
        </div>
        <div className="between">
          <span style={{ color: 'var(--sub)' }}>受控缓存（app_cache/opcorbit-cache）</span>
          <span className="mono" style={{ color: 'var(--fg)', whiteSpace: 'nowrap' }}>
            {snapshot
              ? `${formatMemoryBytesCompact(snapshot.cache_bytes)} · ${snapshot.cache_files} 文件`
              : '--'}
          </span>
        </div>
        {snapshot?.last_cleanup && (
          <div
            className="notice soft"
            style={{ padding: '6px 9px', fontSize: 11.5 }}
            data-testid="desktop-hygiene-cleanup-summary"
          >
            上次清理：删除 {snapshot.last_cleanup.deleted_files} 文件（
            {formatMemoryBytesCompact(snapshot.last_cleanup.deleted_bytes)}），跳过符号链接{' '}
            {snapshot.last_cleanup.skipped_symlinks}，保留受保护项{' '}
            {snapshot.last_cleanup.skipped_protected}。
          </div>
        )}
      </div>

      <div className="rule" />

      <div className="h wrap" style={{ gap: 6, justifyContent: 'flex-end' }}>
        <button
          type="button"
          className="btn"
          disabled={loading}
          onClick={() => onRunAction({ action: 'inspect' })}
          data-testid="desktop-hygiene-inspect-btn"
        >
          <RefreshCw size={12} aria-hidden="true" />
          <span>刷新体检</span>
        </button>
        <button
          type="button"
          className="btn"
          disabled={loading}
          onClick={() => onRunAction({ action: 'run_cache_cleanup' })}
          data-testid="desktop-hygiene-cleanup-btn"
        >
          <Trash2 size={12} aria-hidden="true" />
          <span>清理缓存</span>
        </button>
        <button
          type="button"
          className={`btn${isHibernated ? ' primary' : ''}`}
          disabled={loading}
          onClick={() => onRunAction({ action: 'wake_managed_runtime' })}
          data-testid="desktop-hygiene-wake-btn"
        >
          <Power size={12} aria-hidden="true" />
          <span>{isHibernated ? '唤醒运行时' : '校验唤醒'}</span>
        </button>
      </div>
    </div>
  );
}

function isValidExecutionMode(value: unknown): value is ExecutionMode {
  return (
    value === 'byos_internal_self_use' ||
    value === 'byok' ||
    value === 'n1x_vllm'
  );
}

type LocalPlane1JsonResult =
  | {
      ok: true;
      status: number;
      data: Record<string, unknown>;
    }
  | {
      ok: false;
      outcome: 'rejected' | 'unknown';
      status: number;
      data: Record<string, unknown>;
      message: string;
    };

async function fetchLocalPlane1JsonWithTimeout(
  url: string,
  init: RequestInit,
  parentSignal: AbortSignal,
  fetchImpl: typeof fetch,
  timeoutMs = LOCAL_PLANE1_FETCH_TIMEOUT_MS,
): Promise<LocalPlane1JsonResult> {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const onParentAbort = () => ctrl.abort();
  if (parentSignal.aborted) {
    ctrl.abort();
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  try {
    const res = await fetchImpl(url, { ...init, signal: ctrl.signal });
    const rawText = await res.text();
    let data: Record<string, unknown> = {};
    let parsedOk = false;
    if (rawText.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (parsed && typeof parsed === 'object') {
          data = parsed as Record<string, unknown>;
          parsedOk = true;
        }
      } catch {
        parsedOk = false;
      }
    }
    if (res.ok) {
      if (!parsedOk) {
        return {
          ok: false,
          outcome: 'unknown',
          status: res.status,
          data: {},
          message: `本地运行时返回了无法解析的成功响应（HTTP ${res.status}，结果未知）`,
        };
      }
      return { ok: true, status: res.status, data };
    }
    const msg =
      typeof data.message === 'string' && data.message.trim().length > 0
        ? data.message
        : `本地运行时返回 HTTP ${res.status}`;
    return {
      ok: false,
      // 4xx with parsed response is an explicit server refusal; 5xx or unreadable error is unknown.
      outcome: res.status >= 400 && res.status < 500 ? 'rejected' : 'unknown',
      status: res.status,
      data,
      message: msg,
    };
  } catch (err) {
    return {
      ok: false,
      outcome: 'unknown',
      status: 503,
      data: {},
      message:
        err instanceof Error && err.name === 'AbortError'
          ? timedOut
            ? `本地运行时请求超时（${timeoutMs}ms，结果未知）`
            : '本地运行时请求已中止（结果未知）'
          : '本地运行时响应断流或网络中断（结果未知）',
    };
  } finally {
    window.clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

type LocalPlane1ModeProbeResult =
  | {
      ok: true;
      executionMode: ExecutionMode;
      formalExecutorReady: { byok: boolean; n1x_vllm: boolean };
    }
  | {
      ok: false;
      status: number;
      message: string;
    };

async function readLocalPlane1ExecutionMode(
  session: SanitizedSessionView,
  fetchImpl: typeof fetch,
  parentSignal: AbortSignal,
): Promise<LocalPlane1ModeProbeResult> {
  const basePrefix =
    session.transport_mode === 'tauri_ipc_zero_credential'
      ? ''
      : (session.api_base_url ?? '');
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  const localTimeoutMs = resolveLocalPlane1FetchTimeoutMs(session.transport_mode);
  let probeRes = await fetchLocalPlane1JsonWithTimeout(
    `${basePrefix}/api/plane1/execution-mode`,
    { method: 'GET', headers },
    parentSignal,
    fetchImpl,
    localTimeoutMs,
  );
  if (!probeRes.ok && probeRes.status === 404) {
    probeRes = await fetchLocalPlane1JsonWithTimeout(
      `${basePrefix}/api/plane1/health`,
      { method: 'GET', headers },
      parentSignal,
      fetchImpl,
      localTimeoutMs,
    );
  }
  if (!probeRes.ok) {
    return {
      ok: false,
      status: probeRes.status,
      message: probeRes.message,
    };
  }
  if (!isValidExecutionMode(probeRes.data.executionMode)) {
    return {
      ok: false,
      status: 502,
      message: '本地运行时回读缺少权威 executionMode 字段（Fail-Closed）',
    };
  }
  const readinessRaw =
    probeRes.data.formalExecutorReady &&
    typeof probeRes.data.formalExecutorReady === 'object'
      ? (probeRes.data.formalExecutorReady as Record<string, unknown>)
      : null;
  return {
    ok: true,
    executionMode: probeRes.data.executionMode,
    formalExecutorReady: {
      byok: readinessRaw?.byok === true,
      n1x_vllm: readinessRaw?.n1x_vllm === true,
    },
  };
}

type GovernanceDrawerKind = 'none' | 'f04' | 'f05';

function parseInitialDrawer(): {
  drawer: GovernanceDrawerKind;
  autoRunF04: boolean;
  autoRunF05: boolean;
} {
  if (typeof window === 'undefined') {
    return { drawer: 'none', autoRunF04: false, autoRunF05: false };
  }
  const hash = window.location.hash.replace(/^#/, '');
  if (hash === 'f04-verify' || hash === 'f04') {
    return { drawer: 'f04', autoRunF04: hash === 'f04-verify', autoRunF05: false };
  }
  if (hash === 'f05-audit' || hash === 'f05') {
    return { drawer: 'f05', autoRunF04: false, autoRunF05: hash === 'f05-audit' };
  }
  return { drawer: 'none', autoRunF04: false, autoRunF05: false };
}

export function DesktopRetryBootstrapButton({
  plane1Loading,
  revokePending,
  onRetry,
}: {
  plane1Loading: boolean;
  revokePending: boolean;
  onRetry: () => void;
}) {
  return (
    <button
      type="button"
      className="btn primary"
      disabled={!canTriggerRuntimeBootstrapRetry({ plane1Loading, revokePending })}
      onClick={onRetry}
      data-testid="desktop-retry-bootstrap-btn"
    >
      {plane1Loading ? <OpcOrbitLoader size={16} decorative className="e4Loader" /> : <RefreshCw size={13} aria-hidden="true" />}
      <span>重新拉起本地运行时</span>
    </button>
  );
}

export function App() {
  const initialDrawer = parseInitialDrawer();
  const [activeDrawer, setActiveDrawer] = useState<GovernanceDrawerKind>(
    initialDrawer.drawer,
  );
  const [autoRunF04, setAutoRunF04] = useState(initialDrawer.autoRunF04);
  const [autoRunF05, setAutoRunF05] = useState(initialDrawer.autoRunF05);

  // Plane 1 Managed Loopback Runtime C3 Zero-Credential Session View (Zero Synthetic Fallback)
  const [plane1Session, setPlane1Session] =
    useState<SanitizedSessionView | null>(null);
  const [lastKnownIssuerFingerprint, setLastKnownIssuerFingerprint] =
    useState<string | null>(null);
  const [nativeAuthReceipt, setNativeAuthReceipt] =
    useState<NativeAuthSheetReceipt | null>(null);
  const [plane1Loading, setPlane1Loading] = useState<boolean>(true);
  const [plane1Error, setPlane1Error] = useState<string | null>(null);
  const [cockpitHydrationError, setCockpitHydrationError] = useState<
    string | null
  >(null);
  const [plane1RetryNonce, setPlane1RetryNonce] = useState<number>(0);

  const tauriNativeMode = isTauriRuntime();
  // P0-01: In Tauri Desktop runtime, business panels (including #f04-verify) require authenticated & unlocked session!
  const isTauriAuthenticated =
    !tauriNativeMode ||
    Boolean(
      plane1Session && plane1Session.authenticated && !plane1Session.locked,
    );

  const plane1FetchImpl = useMemo<typeof fetch>(() => {
    if (
      tauriNativeMode ||
      plane1Session?.transport_mode === 'tauri_ipc_zero_credential'
    ) {
      // P1-03 + G-PRA-P1-01 + Bugbot #5114470336: Keep Rust hot-path timeout_ms <= 5000ms while
      // giving JS a 21s cold-wake grace window (total 26s > 20.5s Rust worst-case wake) and
      // deferring `checkAccess` GET /api/plane1/health 8s TimeoutError probes during wake!
      return createDesktopIpcFetchImpl({
        defaultTimeoutMs: LOCAL_PLANE1_FETCH_TIMEOUT_MS,
        wakeGraceMs: MANAGED_RUNTIME_WAKE_GRACE_MS,
        deferHealthTimeoutSignalDuringWake: true,
      });
    }
    return globalThis.fetch.bind(globalThis);
  }, [tauriNativeMode, plane1Session?.transport_mode]);

  /** Monotonic desktop session view generation; bumped immediately on revoke to discard late startup/hygiene responses (P0-02 + PR-A-P1-01). */
  const sessionViewGenerationRef = useRef<number>(1);

  // W4 PR-a: Runtime Hygiene & Diagnostics Popover state (strictly unmounted when unauthenticated)
  const [hygienePopoverOpen, setHygienePopoverOpen] = useState<boolean>(false);
  const [hygieneSnapshot, setHygieneSnapshot] =
    useState<RuntimeHygieneSnapshot | null>(null);
  const [hygieneLoading, setHygieneLoading] = useState<boolean>(false);
  const [hygieneError, setHygieneError] = useState<string | null>(null);
  const isRuntimeSessionAuthenticated = Boolean(
    plane1Session && plane1Session.authenticated && !plane1Session.locked,
  );

  useEffect(() => {
    if (!isRuntimeSessionAuthenticated) {
      setHygienePopoverOpen(false);
      setHygieneSnapshot(null);
      setHygieneLoading(false);
      setHygieneError(null);
    }
  }, [isRuntimeSessionAuthenticated]);

  const handleRunHygieneAction = useCallback(
    async (action: RuntimeHygieneAction) => {
      if (!isRuntimeSessionAuthenticated) {
        return;
      }
      const expectedViewGen = sessionViewGenerationRef.current;
      await runGuardedHygieneAction({
        action,
        expectedViewGen,
        getCurrentViewGen: () => sessionViewGenerationRef.current,
        runHygiene: desktopRuntimeHygiene,
        setLoading: setHygieneLoading,
        setError: setHygieneError,
        setSnapshot: setHygieneSnapshot,
        onRefreshedSessionView: (refreshedView) => {
          // P2-01 + PR-A-P1-01: Update topbar display metadata after wake/inspect WITHOUT
          // remounting or rebuilding adapter, and strictly Fail-Closed against C01 revoke!
          setPlane1Session((prev) =>
            mergeRefreshedSessionMetadata(prev, refreshedView),
          );
        },
      });
    },
    [isRuntimeSessionAuthenticated],
  );

  // Wave 0 Governance, BYOS Mode, Theme & F04/F05/C01 Session Guards
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    'byos_internal_self_use',
  );
  const observeExecutionMode = useCallback((mode: ExecutionMode) => {
    if (isValidExecutionMode(mode)) setExecutionMode(mode);
  }, []);
  const [pendingMode, setPendingMode] = useState<ExecutionMode | null>(null);
  const [switchingChannel, setSwitchingChannel] = useState<boolean>(false);
  const [channelSplitLockReason, setChannelSplitLockReason] = useState<
    string | null
  >(null);
  const [commandPaletteFilter, setCommandPaletteFilter] = useState<string>('');
  const [themePreference, setThemePreference] =
    useState<ThemePreference>('system');
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    detectSystemDarkMode(),
  );
  const resolvedTheme = resolveEffectiveTheme(themePreference, systemDark);
  const [reloginModalOpen, setReloginModalOpen] = useState<boolean>(false);

  const [backendUrlDraft, setBackendUrlDraft] = useState<string>(
    ALLOWED_BACKEND_PRESETS[0].url,
  );
  const [activeOrigin, setActiveOrigin] = useState<string>(
    ALLOWED_BACKEND_PRESETS[0].url,
  );
  const [backendStatus, setBackendStatus] = useState<{
    reachable: boolean;
    statusText: string;
    checkedAt: string;
  }>({
    reachable: false,
    statusText: '正在探测控制面与工件核验服务…',
    checkedAt: '--:--:--',
  });
  const [backendError, setBackendError] = useState<string | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [lastFocusRestored, setLastFocusRestored] = useState<string | null>(
    null,
  );

  const [policyEpoch, setPolicyEpoch] = useState(2);
  const [sessionPolicyEpoch, setSessionPolicyEpoch] = useState(1);
  const [releaseEpoch, setReleaseEpoch] = useState(2);
  const [revokedCleared, setRevokedCleared] = useState(false);
  const [revokePending, setRevokePending] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [f04StatusSummary, setF04StatusSummary] = useState(
    '待执行 F04 不可变工件纪元核验',
  );

  // In-memory signed session state for Wave 0 F04/C01 server endpoints
  const [sessionState, setSessionState] = useState<DesktopSessionState>(() =>
    createInitialDesktopSessionState('byos_internal_self_use', 2, 2),
  );
  const [loginActorId, setLoginActorId] = useState<string>(
    SYNTHETIC_TENANT.actorId,
  );
  const [loginPasscode, setLoginPasscode] = useState<string>('');
  const [loginPending, setLoginPending] = useState(false);
  const [authBanner, setAuthBanner] = useState<string | null>(null);

  const [workbenchMounted, setWorkbenchMounted] = useState(false);
  const [governanceOpen, setGovernanceOpen] = useState(false);
  const embedded = workbenchMounted && isRuntimeSessionAuthenticated;
  const reloginReturnFocusRef = useRef<HTMLElement | null>(null);
  const modalPasscodeInputRef = useRef<HTMLInputElement | null>(null);
  const commandPaletteReturnFocusRef = useRef<HTMLElement | null>(null);
  const commandPaletteInputRef = useRef<HTMLInputElement | null>(null);
  const commandPaletteCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const originGenRef = useRef<number>(1);
  const currentOriginRef = useRef<string>(ALLOWED_BACKEND_PRESETS[0].url);
  const channelGenRef = useRef<number>(1);
  /** Shared monotonic generation serializing login, modal-cancel, channel switch, revoke & signout (P1-02b). */
  const authChannelGenRef = useRef<number>(1);
  const loginPendingRef = useRef<boolean>(false);
  const switchingChannelRef = useRef<boolean>(false);
  const revokePendingRef = useRef<boolean>(false);
  /** Authoritative ref mirror of abnormal split-brain lock reason (P1-02a). */
  const channelSplitLockRef = useRef<string | null>(null);
  const revokeOpRef = useRef<number>(0);
  const loginAbortRef = useRef<AbortController | null>(null);
  const healthAbortRef = useRef<AbortController | null>(null);
  const modeSwitchAbortRef = useRef<AbortController | null>(null);
  const diagAbortRef = useRef<AbortController | null>(null);

  const updateChannelSplitLock = useCallback((reason: string | null) => {
    channelSplitLockRef.current = reason;
    setChannelSplitLockReason(reason);
  }, []);

  /**
   * Shared fail-closed split-lock guard invoked BEFORE resetting `switchingChannelRef`
   * across EVERY session invalidation / sign-out / C01 revoke interrupt path (P1-02 R6).
   * - Explicit `explicitSplitLockReason` (string or null) always wins.
   * - Otherwise preserves any active `channelSplitLockRef.current`, OR sets a split-brain
   *   lock whenever `switchingChannelRef.current` was true at interrupt time.
   * - Preserves normal non-switching sign-out / C01 revoke (returns null when neither applies).
   */
  const applyInterruptSplitLock = useCallback(
    (interruptReason: string, explicitSplitLockReason?: string | null): string | null => {
      const wasSwitching = switchingChannelRef.current;
      const effectiveSplitLock =
        explicitSplitLockReason !== undefined
          ? explicitSplitLockReason
          : (channelSplitLockRef.current ??
            (wasSwitching
              ? `运行路径切换被中断（${interruptReason}），两端状态未决；已锁定消息发送，请重新登录核验两端运行路径。`
              : null));
      if (effectiveSplitLock !== channelSplitLockRef.current) {
        updateChannelSplitLock(effectiveSplitLock);
      }
      return effectiveSplitLock;
    },
    [updateChannelSplitLock],
  );

  useEffect(() => {
    return () => {
      originGenRef.current += 1;
      channelGenRef.current += 1;
      authChannelGenRef.current += 1;
      loginPendingRef.current = false;
      switchingChannelRef.current = false;
      revokePendingRef.current = false;
      loginAbortRef.current?.abort();
      healthAbortRef.current?.abort();
      modeSwitchAbortRef.current?.abort();
      diagAbortRef.current?.abort();
    };
  }, []);

  const handleAccessLost = useCallback(() => {
    sessionViewGenerationRef.current += 1;
    setPlane1Session(null);
    setPlane1Error('本地运行时访问权限已变化，请重新认证。');
    setActiveDrawer('none');
    setPendingMode(null);
  }, []);

  const toggleGovernance = useCallback((open: boolean) => {
    if (!open && !switchingChannelRef.current) setPendingMode(null);
    setGovernanceOpen(open);
  }, []);
  useEffect(() => {
    if (governanceOpen && (!embedded || activeDrawer !== 'none' || reloginModalOpen || hygienePopoverOpen)) toggleGovernance(false);
  }, [governanceOpen, embedded, activeDrawer, reloginModalOpen, hygienePopoverOpen, toggleGovernance]);

  // Reactive OS dark mode synchronization (Item 102 C6)
  useEffect(() => {
    setSystemDark(detectSystemDarkMode());
    return subscribeSystemColorScheme((isDark) => {
      setSystemDark(isDark);
    });
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      applyThemePreferenceToDocument(
        document.documentElement,
        themePreference,
        resolvedTheme,
      );
    }
  }, [themePreference, resolvedTheme]);

  // Hash navigation for deterministic F04/F05/cockpit launches
  useEffect(() => {
    const onHashChange = () => {
      const next = parseInitialDrawer();
      setActiveDrawer(next.drawer);
      if (next.autoRunF04) setAutoRunF04(true);
      if (next.autoRunF05) setAutoRunF05(true);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Out-of-band Plane 1 sanitized session state via C3 zero-credential IPC;
  // P0-01 Hard Gate: ONLY mount business cockpit when `authenticated === true && !locked`!
  // P0-02 + P2-A + Bugbot #5109416163: Handles `authenticating` loading state with bounded backoff
  // polling while discarding late responses whenever `sessionViewGenerationRef` advances on revoke!
  useEffect(() => {
    // R5-04: Never launch a desktop session boot/poll while native C01 revoke is in progress.
    if (revokePendingRef.current) {
      return;
    }
    const reqGen = ++sessionViewGenerationRef.current;
    setPlane1Loading(true);
    setPlane1Error(null);
    setCockpitHydrationError(null);

    const controller = startDesktopSessionBootPoll({
      expectedGeneration: reqGen,
      getCurrentGeneration: () => sessionViewGenerationRef.current,
      fetchSessionState: getDesktopSessionState,
      normalizeError: normalizeSecurityError,
      managedBoot: true,
      onIssuerFingerprint: (fp) => setLastKnownIssuerFingerprint(fp),
      onLoadingChange: (loading) => setPlane1Loading(loading),
      onAuthenticated: (view) => {
        setPlane1Session(view);
        if (
          view.execution_mode === 'byos_internal_self_use' ||
          view.execution_mode === 'byok' ||
          view.execution_mode === 'n1x_vllm'
        ) {
          setExecutionMode(view.execution_mode);
        }
      },
      onTerminalFailure: (message) => {
        setPlane1Session(null);
        setPlane1Error(message);
      },
    });

    return () => {
      controller.cancel();
    };
  }, [plane1RetryNonce]);

  const checkBackend = useCallback(
    async (
      urlToProbe: string,
      token?: string | null,
      tokenOrigin?: string | null,
    ) => {
      const check = validateBackendUrl(urlToProbe);
      if (!check.ok) {
        setBackendError(check.reason);
        setBackendStatus({
          reachable: false,
          statusText: check.reason,
          checkedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        });
        return;
      }
      const probeOrigin = check.normalized;
      const probeGen = originGenRef.current;
      healthAbortRef.current?.abort();
      const abortCtrl = new AbortController();
      healthAbortRef.current = abortCtrl;
      setBackendError(null);
      const safeToken = token && tokenOrigin === probeOrigin ? token : null;
      const result = await probeBackendHealth(probeOrigin, safeToken, {
        sessionOrigin: safeToken ? tokenOrigin : undefined,
        abortSignal: abortCtrl.signal,
      });
      if (
        originGenRef.current !== probeGen ||
        currentOriginRef.current !== probeOrigin
      ) {
        return;
      }
      setBackendStatus(result);
    },
    [],
  );

  useEffect(() => {
    // P1-01: In Tauri Desktop runtime, WebView JS NEVER runs direct loopback Bearer health probes.
    if (tauriNativeMode) {
      return;
    }
    void checkBackend(
      activeOrigin,
      sessionState.sessionToken,
      sessionState.origin,
    );
  }, [
    tauriNativeMode,
    activeOrigin,
    checkBackend,
    sessionState.sessionToken,
    sessionState.origin,
  ]);

  const openCommandPaletteModal = useCallback(() => {
    if (typeof document !== 'undefined') {
      commandPaletteReturnFocusRef.current =
        document.activeElement as HTMLElement | null;
    }
    setCommandPaletteFilter('');
    setCommandPaletteOpen(true);
    window.setTimeout(() => {
      (commandPaletteInputRef.current ?? commandPaletteCloseBtnRef.current)?.focus();
    }, 0);
  }, []);

  const closeCommandPaletteModal = useCallback(() => {
    setCommandPaletteOpen(false);
    setCommandPaletteFilter('');
    const prev = commandPaletteReturnFocusRef.current;
    commandPaletteReturnFocusRef.current = null;
    if (prev && prev.isConnected && typeof prev.focus === 'function') {
      const label =
        prev.getAttribute('aria-label') ??
        prev.textContent?.trim() ??
        prev.tagName.toLowerCase();
      window.setTimeout(() => {
        prev.focus();
      }, 0);
      setLastFocusRestored(`Esc 已恢复焦点至：${label}`);
    }
  }, []);

  // Codex P2-04: Capture-phase Meta+K / Ctrl+K handler when F04/F05 drawer is open so lower z-index
  // Cockpit shortcutEngine never hijacks keyboard shortcut behind the drawer.
  useEffect(() => {
    if (activeDrawer === 'none' && !commandPaletteOpen) return;
    const onCaptureKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (commandPaletteOpen) {
          closeCommandPaletteModal();
        } else {
          openCommandPaletteModal();
        }
        return;
      }
      if (commandPaletteOpen && e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeCommandPaletteModal();
      }
    };
    window.addEventListener('keydown', onCaptureKeyDown, { capture: true });
    return () =>
      window.removeEventListener('keydown', onCaptureKeyDown, { capture: true });
  }, [
    activeDrawer,
    commandPaletteOpen,
    openCommandPaletteModal,
    closeCommandPaletteModal,
  ]);

  const invalidateControlPlaneSession = useCallback(
    (reason: string, preserveSplitLockReason?: string | null) => {
      // P1-02 (R6 consensus): Evaluate & apply split-lock BEFORE clearing switchingChannelRef!
      applyInterruptSplitLock(`会话失效：${reason}`, preserveSplitLockReason);
      originGenRef.current += 1;
      channelGenRef.current += 1;
      authChannelGenRef.current += 1;
      revokeOpRef.current += 1;
      loginPendingRef.current = false;
      switchingChannelRef.current = false;
      revokePendingRef.current = false;
      loginAbortRef.current?.abort();
      loginAbortRef.current = null;
      modeSwitchAbortRef.current?.abort();
      modeSwitchAbortRef.current = null;
      healthAbortRef.current?.abort();
      healthAbortRef.current = null;
      setLoginPending(false);
      setRevokePending(false);
      setSwitchingChannel(false);
      setPendingMode(null);
      setLoginPasscode('');
      setSessionState((prev) => ({
        ...prev,
        status: 'UNAUTHENTICATED',
        sessionToken: null,
        origin: null,
        sessionId: null,
        actor: null,
        errorMessage: reason,
      }));
      setRevokedCleared(true);
    },
    [applyInterruptSplitLock],
  );

  const openReloginModal = useCallback(() => {
    // P1-02b: Never open re-login / origin-editor modal while a channel switch is in flight.
    if (switchingChannelRef.current) {
      return;
    }
    if (typeof document !== 'undefined') {
      reloginReturnFocusRef.current =
        document.activeElement as HTMLElement | null;
    }
    const width =
      typeof window !== 'undefined' ? window.innerWidth : 1024;
    const useModal = shouldUseReloginModalForFocus({
      viewportWidth: width,
      focusMode: false,
      sidebarInputVisible: false,
    });
    if (useModal || true) {
      setReloginModalOpen(true);
      window.setTimeout(() => {
        modalPasscodeInputRef.current?.focus();
      }, 0);
    }
  }, []);

  const closeReloginModal = useCallback(() => {
    // P1-02b: Closing the login modal (close button or Esc) while login is in flight MUST
    // immediately abort the pending request, advance authChannelGenRef, and reset loginPending
    // so any late 201 response is unconditionally discarded.
    if (loginPendingRef.current || loginAbortRef.current !== null) {
      authChannelGenRef.current += 1;
      loginAbortRef.current?.abort();
      loginAbortRef.current = null;
      loginPendingRef.current = false;
      setLoginPending(false);
    }
    setReloginModalOpen(false);
    const prev = reloginReturnFocusRef.current;
    reloginReturnFocusRef.current = null;
    if (prev && prev.isConnected && typeof prev.focus === 'function') {
      window.setTimeout(() => {
        prev.focus();
      }, 0);
    }
  }, []);

  useEffect(() => {
    if (!reloginModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeReloginModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [reloginModalOpen, closeReloginModal]);

  const handleBackendUrlChange = (nextRaw: string) => {
    // P1-02b: Refuse origin switches while a channel switch is in flight so an already-committed
    // local/Wave 0 switch cannot be orphaned; preserve origin-change abort of in-flight login.
    if (switchingChannelRef.current) {
      setBackendError('运行路径切换进行中，请等待切换完成后再修改控制面来源。');
      return;
    }
    setBackendUrlDraft(nextRaw);
    const check = validateBackendUrl(nextRaw);
    if (!check.ok) {
      setBackendError(check.reason);
      return;
    }
    setBackendError(null);
    if (check.normalized !== currentOriginRef.current) {
      originGenRef.current += 1;
      channelGenRef.current += 1;
      authChannelGenRef.current += 1;
      revokeOpRef.current += 1;
      loginPendingRef.current = false;
      switchingChannelRef.current = false;
      revokePendingRef.current = false;
      currentOriginRef.current = check.normalized;
      setActiveOrigin(check.normalized);
      loginAbortRef.current?.abort();
      loginAbortRef.current = null;
      modeSwitchAbortRef.current?.abort();
      modeSwitchAbortRef.current = null;
      healthAbortRef.current?.abort();
      healthAbortRef.current = null;
      diagAbortRef.current?.abort();
      diagAbortRef.current = null;
      setLoginPending(false);
      setRevokePending(false);
      setSwitchingChannel(false);
      setPendingMode(null);
      setLoginPasscode('');
      setSessionState(
        createInitialDesktopSessionState(
          executionMode,
          policyEpoch,
          releaseEpoch,
        ),
      );
      setAuthBanner(
        `已切换控制面来源至 ${check.normalized}，旧来源会话已清零，请重新认证。`,
      );
    }
  };

  const handleNativeAuthSheetTrigger = useCallback(
    async (mode: 'sign_in' | 'reauth_for_revoke' | 'unlock_check') => {
      const targetFp =
        plane1Session?.issuer_fingerprint ?? lastKnownIssuerFingerprint;
      if (!targetFp || /^0{64}$/.test(targetFp)) {
        setAuthBanner(
          'UNAUTHENTICATED: 缺少有效部署分区 issuerFingerprint，请先刷新会话状态。',
        );
        return;
      }
      setLoginPending(true);
      setAuthBanner(null);
      try {
        const receipt = await openNativeAuthSheet({
          issuerFingerprint: targetFp,
          mode,
        });
        setNativeAuthReceipt(receipt);
        setAuthBanner(
          `原生认证单状态：${receipt.sheet_state}（locked=${String(receipt.locked)}，WebView 零凭据暴露）。`,
        );
      } catch (err) {
        const normalized = normalizeSecurityError(err);
        setAuthBanner(`原生认证单受阻（${normalized.code}）：${normalized.message}`);
      } finally {
        setLoginPending(false);
      }
    },
    [plane1Session?.issuer_fingerprint, lastKnownIssuerFingerprint],
  );

  const handleDesktopSignIn = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    // P1-01: In Tauri Desktop runtime, block WebView plaintext passcode / JS Bearer login completely!
    if (isTauriRuntime()) {
      await handleNativeAuthSheetTrigger(
        revokedCleared ? 'reauth_for_revoke' : 'sign_in',
      );
      return;
    }
    // P1-02b: Strict mutual exclusion with in-flight channel switch, C01 revoke, or duplicate login
    if (
      switchingChannelRef.current ||
      loginPendingRef.current ||
      revokePendingRef.current
    ) {
      return;
    }
    const targetUrlCheck = validateBackendUrl(backendUrlDraft);
    if (!targetUrlCheck.ok) {
      setAuthBanner(targetUrlCheck.reason);
      return;
    }
    const targetOrigin = targetUrlCheck.normalized;
    setActiveOrigin(targetOrigin);
    currentOriginRef.current = targetOrigin;
    const loginOriginGen = originGenRef.current;
    const opGen = ++authChannelGenRef.current;
    diagAbortRef.current?.abort();
    diagAbortRef.current = null;
    loginAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    loginAbortRef.current = abortCtrl;

    loginPendingRef.current = true;
    setLoginPending(true);
    setPendingMode(null);
    setAuthBanner(null);
    setRevokeError(null);

    const isLoginStillCurrent = () =>
      authChannelGenRef.current === opGen &&
      originGenRef.current === loginOriginGen &&
      currentOriginRef.current === targetOrigin &&
      !abortCtrl.signal.aborted;

    try {
      // P1-02b Re-login Dual-Side Consistency Gate:
      // 1) Read authoritative local executionMode BEFORE calling Wave 0 POST /api/v1/session.
      // 2) Require explicit server-returned executionMode (never fall back to requested mode);
      //    if 201 omits it, verify via GET /api/v1/session with the new token or fail closed.
      // 3) Re-read local executionMode AFTER login returns and verify postLocalMode === serverMode
      //    under the same unbroken authChannelGenRef before unlocking!
      let authoritativeLoginMode: ExecutionMode = executionMode;
      if (plane1Session) {
        const localProbe = await readLocalPlane1ExecutionMode(
          plane1Session,
          plane1FetchImpl,
          abortCtrl.signal,
        );
        if (!isLoginStillCurrent()) {
          return;
        }
        if (!localProbe.ok) {
          const lockMsg = `登录核验失败：无法读取本地 Plane 1 运行路径（${localProbe.message}），已拒绝解锁消息发送，请确认本地运行时状态后重试。`;
          updateChannelSplitLock(lockMsg);
          setAuthBanner(lockMsg);
          setRevokeError(lockMsg);
          return;
        }
        authoritativeLoginMode = localProbe.executionMode;
      }

      const result = await signInDesktopSession({
        serverUrl: targetOrigin,
        actorId: loginActorId,
        tenantId: SYNTHETIC_TENANT.tenantId,
        passcode: loginPasscode,
        executionMode: authoritativeLoginMode,
        abortSignal: abortCtrl.signal,
      });

      if (!isLoginStillCurrent()) {
        return;
      }

      if (!result.ok) {
        setSessionState((prev) => ({
          ...prev,
          status: result.authStatus,
          sessionToken: null,
          origin: null,
          sessionId: null,
          actor: null,
          errorMessage: result.errorMessage,
        }));
        setAuthBanner(result.errorMessage);
        return;
      }

      // P1-02b: Never accept missing/corrupted server executionMode via client fallback!
      let verifiedServerMode = result.serverReturnedExecutionMode;
      if (verifiedServerMode === null) {
        const snap = await fetchDesktopSessionSnapshot({
          serverUrl: targetOrigin,
          sessionToken: result.session.sessionToken,
          sessionOrigin: result.session.origin,
          abortSignal: abortCtrl.signal,
          timeoutMs: LOCAL_PLANE1_FETCH_TIMEOUT_MS,
        });
        if (!isLoginStillCurrent()) {
          return;
        }
        if (!snap.ok) {
          const missingMsg = `登录回执缺少权威 executionMode 且二次会话回读失败（${snap.message}），已按 Fail-Closed 清空会话并保持锁定。`;
          invalidateControlPlaneSession(missingMsg, missingMsg);
          setAuthBanner(missingMsg);
          setRevokeError(missingMsg);
          return;
        }
        verifiedServerMode = snap.executionMode;
      }

      // Post-login local mode re-verification when local runtime session is connected
      if (plane1Session) {
        const postLocalProbe = await readLocalPlane1ExecutionMode(
          plane1Session,
          plane1FetchImpl,
          abortCtrl.signal,
        );
        if (!isLoginStillCurrent()) {
          return;
        }
        if (!postLocalProbe.ok) {
          const postErrMsg = `登录后复核本地 Plane 1 运行路径失败（${postLocalProbe.message}），已按 Fail-Closed 清空会话并保持锁定。`;
          invalidateControlPlaneSession(postErrMsg, postErrMsg);
          setAuthBanner(postErrMsg);
          setRevokeError(postErrMsg);
          return;
        }
        if (postLocalProbe.executionMode !== verifiedServerMode) {
          const mismatchMsg = `重登双端一致性核验失败：控制面返回 ${verifiedServerMode}，但本地运行时当前为 ${postLocalProbe.executionMode}；已拒绝解锁发送，请核验两端配置后重试。`;
          invalidateControlPlaneSession(mismatchMsg, mismatchMsg);
          setAuthBanner(mismatchMsg);
          setRevokeError(mismatchMsg);
          return;
        }
      }

      const verifiedSession: DesktopSessionState = {
        ...result.session,
        executionMode: verifiedServerMode,
      };
      setSessionState(verifiedSession);
      setPolicyEpoch(result.session.policyEpoch);
      setSessionPolicyEpoch(result.session.policyEpoch);
      setReleaseEpoch(result.session.controlEpoch);
      setExecutionMode(verifiedServerMode);
      updateChannelSplitLock(null);
      setRevokedCleared(false);
      setLoginPasscode('');
      setReloginModalOpen(false);
      setAuthBanner(
        `已完成服务端签名认证（${verifiedSession.actor?.actorId ?? loginActorId}），Bearer 会话严格绑定源 ${verifiedSession.origin}（双端模式：${verifiedServerMode}）。`,
      );
    } finally {
      if (loginAbortRef.current === abortCtrl) {
        loginAbortRef.current = null;
      }
      if (authChannelGenRef.current === opGen) {
        loginPendingRef.current = false;
        setLoginPending(false);
      }
    }
  };

  const handleDesktopSignOut = async () => {
    if (tauriNativeMode) return revokeActiveSession('operator_sign_out');
    if (isRuntimeSessionAuthenticated) {
      sessionViewGenerationRef.current += 1;
      setPlane1Session(null);
      setPlane1Error('已退出桌面工作台。');
    }
    const token = sessionState.sessionToken;
    const tokenOrigin = sessionState.origin;
    const currentSessionPolicyEpoch = sessionPolicyEpoch;
    const targetOrigin = currentOriginRef.current;
    // P1-02 (R6 consensus): Even if sign-out is invoked programmatically during a channel switch,
    // apply fail-closed split-lock BEFORE clearing switchingChannelRef; preserve normal unlocked sign-out.
    const activeLockAfterSignOut = applyInterruptSplitLock('登出中断在途运行路径切换');
    originGenRef.current += 1;
    channelGenRef.current += 1;
    authChannelGenRef.current += 1;
    revokeOpRef.current += 1;
    loginPendingRef.current = false;
    switchingChannelRef.current = false;
    revokePendingRef.current = false;
    loginAbortRef.current?.abort();
    loginAbortRef.current = null;
    modeSwitchAbortRef.current?.abort();
    modeSwitchAbortRef.current = null;
    diagAbortRef.current?.abort();
    diagAbortRef.current = null;
    setLoginPending(false);
    setRevokePending(false);
    setSwitchingChannel(false);
    setPendingMode(null);
    setSessionState(
      createInitialDesktopSessionState(
        executionMode,
        currentSessionPolicyEpoch,
        releaseEpoch,
      ),
    );
    setRevokeError(activeLockAfterSignOut);
    setAuthBanner(
      activeLockAfterSignOut ??
        '已清除内存 Bearer 会话令牌，当前状态：UNAUTHENTICATED。',
    );
    if (token && tokenOrigin === targetOrigin) {
      await signOutDesktopSession({
        serverUrl: targetOrigin,
        sessionToken: token,
        sessionOrigin: tokenOrigin,
        policyEpoch: currentSessionPolicyEpoch,
      });
    }
  };

  const handleRevokeClearAll = async () => {
    await revokeActiveSession('user_stop_or_plan_only');
  };
  const revokeActiveSession = async (reasonCode: 'operator_sign_out' | 'user_stop_or_plan_only') => {
    if (revokePendingRef.current) {
      return;
    }
    // P1-02 (R6 consensus): Emergency C01 kill-switch stays clickable during a channel switch,
    // but MUST synchronously lock fail-closed and abort the in-flight switch BEFORE awaiting revoke!
    const interruptedSwitch = switchingChannelRef.current;
    const entryLockReason = interruptedSwitch
      ? applyInterruptSplitLock('C01 撤权清屏中断在途运行路径切换')
      : channelSplitLockRef.current;
    if (interruptedSwitch) {
      channelGenRef.current += 1;
      authChannelGenRef.current += 1;
      switchingChannelRef.current = false;
      modeSwitchAbortRef.current?.abort();
      modeSwitchAbortRef.current = null;
      setSwitchingChannel(false);
    }
    setPendingMode(null);

    const revokeGen = originGenRef.current;
    const revokeOrigin = currentOriginRef.current;
    const revokeOpId = ++revokeOpRef.current;
    revokePendingRef.current = true;
    setRevokePending(true);
    setRevokeError(entryLockReason);

    try {
      // P0-02 + Bugbot #5108749371: In Tauri runtime, ALWAYS drive ordered native revoke FIRST
      // using the active authenticated partition ONLY (NEVER send all-zero placeholder or Wave 0 synthetic actor/tenant).
      // Bump sessionViewGenerationRef synchronously so any late startup getDesktopSessionState response is discarded!
      if (isTauriRuntime()) {
        const targetFp =
          plane1Session?.issuer_fingerprint ?? lastKnownIssuerFingerprint;
        if (
          !targetFp ||
          /^0{64}$/.test(targetFp) ||
          (!plane1Session?.authenticated && !revokedCleared)
        ) {
          setRevokeError(
            'UNAUTHENTICATED: 当前无已认证的桌面会话分区，已拒绝发起原生撤权。',
          );
          return;
        }
        // Synchronously invalidate any in-flight startup getDesktopSessionState() response & unmount cockpit!
        sessionViewGenerationRef.current += 1;
        setPlane1Loading(false);
        setPlane1Session(null);
        setPlane1Error('SESSION_LOCKED: 正在执行原生撤权并落盘分区写锁…');
        setRevokedCleared(true);
        setLoginPasscode('');

        try {
          const nativeReceipt = await revokeDesktopSessionNative({
            issuerFingerprint: targetFp,
            targetControlEpoch: releaseEpoch + 1,
            reasonCode,
          });
          // R5-04: Invalidate any late session-state read after revoke finishes and settle loading.
          sessionViewGenerationRef.current += 1;
          setPlane1Loading(false);
          setNativeAuthReceipt(nativeReceipt);
          setPlane1Session(null);
          setPlane1Error(
            `SESSION_LOCKED: 原生撤权已落盘分区锁（op=${nativeReceipt.revoke_operation_id ?? 'active'}，已断开 ${nativeReceipt.disconnected_sse_count} 条 SSE 流与 ${nativeReceipt.cancelled_fetch_count} 个在途请求）。`,
          );
          setSessionState(
            createInitialDesktopSessionState(
              executionMode,
              policyEpoch,
              releaseEpoch + 1,
            ),
          );
          setAuthBanner(
            `原生撤权已完成（locked=true，SSE 全断=${nativeReceipt.disconnected_sse_count}，旧凭据已销毁，需经原生认证单补推核验后方可解锁）。`,
          );
        } catch (err) {
          const normalized = normalizeSecurityError(err);
          // P0-02 + P2-B: Distinguish persistence failure from admission/validation rejections!
          // Admission rejections clear the in-progress "正在执行原生撤权…" copy and re-query
          // authoritative desktop session state rather than staying stuck or restoring stale cache.
          const plan = classifyNativeRevokeError(normalized.code);
          setRevokeError(plan.bannerMessage);
          setPlane1Error(plan.panelError);
          if (plan.refreshAuthoritativeState) {
            setRevokedCleared(false);
            setPlane1RetryNonce((n) => n + 1);
          } else {
            sessionViewGenerationRef.current += 1;
            setPlane1Loading(false);
            setPlane1Session(null);
            setRevokedCleared(true);
          }
        }
        return;
      }

      const result = await executeControlPlaneRevoke({
        serverUrl: revokeOrigin,
        sessionToken: sessionState.sessionToken,
        sessionOrigin: sessionState.origin,
        tenantId: sessionState.actor?.tenantId ?? SYNTHETIC_TENANT.tenantId,
        actorId: sessionState.actor?.actorId ?? loginActorId,
        opportunityId: null,
        policyEpoch,
        releaseEpoch,
        reason: 'user_stop_or_plan_only',
      });

      if (
        originGenRef.current !== revokeGen ||
        currentOriginRef.current !== revokeOrigin
      ) {
        return;
      }

      if (!result.ok) {
        setRevokeError(`${result.errorAlert}（${result.detail}）`);
        if (result.clearClientCache) {
          handleAccessLost();
          applyInterruptSplitLock('C01 撤权响应要求清缓存');
          originGenRef.current += 1;
          channelGenRef.current += 1;
          authChannelGenRef.current += 1;
          loginPendingRef.current = false;
          switchingChannelRef.current = false;
          loginAbortRef.current?.abort();
          loginAbortRef.current = null;
          modeSwitchAbortRef.current?.abort();
          modeSwitchAbortRef.current = null;
          setLoginPending(false);
          setSwitchingChannel(false);
          setPendingMode(null);
          setLoginPasscode('');
          setSessionState((prev) => ({
            ...prev,
            status: 'UNAUTHENTICATED',
            sessionToken: null,
            origin: null,
            sessionId: null,
            actor: null,
            errorMessage: result.detail,
          }));
          setRevokedCleared(true);
        }
        return;
      }

      // P1-01 + P1-02 (R6 consensus): Synchronously preserve/apply interrupt split-lock
      // BEFORE clearing switchingChannelRef; immediately wipe Bearer token & session state.
      const finalLockReason = applyInterruptSplitLock('C01 撤权清屏中断在途运行路径切换');
      originGenRef.current += 1;
      channelGenRef.current += 1;
      authChannelGenRef.current += 1;
      loginPendingRef.current = false;
      switchingChannelRef.current = false;
      loginAbortRef.current?.abort();
      loginAbortRef.current = null;
      modeSwitchAbortRef.current?.abort();
      modeSwitchAbortRef.current = null;
      setLoginPending(false);
      setSwitchingChannel(false);
      setPendingMode(null);
      setLoginPasscode('');
      handleAccessLost();
      setPolicyEpoch(result.nextPolicyEpoch);
      setReleaseEpoch(result.nextReleaseEpoch);
      setSessionState(
        createInitialDesktopSessionState(
          executionMode,
          result.nextPolicyEpoch,
          result.nextReleaseEpoch,
        ),
      );
      setRevokedCleared(true);
      setRevokeError(finalLockReason);
      setAuthBanner(
        `控制面撤权已落盘（P${result.nextPolicyEpoch} / E${result.newControlEpoch}，command=${result.commandId}），旧会话与内存 Bearer 令牌已清零，请重新认证。`,
      );
    } finally {
      // S2-14: MUST stay strictly synchronous (zero `await`) so `revokePendingRef.current`
      // clears before React commits `setPlane1RetryNonce((n) => n + 1)` and runs the boot effect.
      if (revokeOpRef.current === revokeOpId) {
        revokePendingRef.current = false;
        setRevokePending(false);
      }
    }
  };

  const handleConfirmExecutionMode = async () => {
    // P1-02b + R6 consensus: Strict mutual exclusion with in-flight login, C01 revoke, or concurrent switch
    if (
      !pendingMode ||
      loginPendingRef.current ||
      switchingChannelRef.current ||
      revokePendingRef.current
    ) {
      return;
    }
    // P1-02a: While holding an abnormal split-brain lock, reject EVERY unilateral channel switch
    // (including switching back to BYOS) until a verified re-login confirms both sides match.
    if (channelSplitLockRef.current !== null) {
      setRevokeError(
        '当前处于双端分脑锁定状态，严禁在未重新登录完成双端核验前单边切换运行路径（含切回 BYOS）；请先重新认证。',
      );
      setPendingMode(null);
      return;
    }
    const previousMode = executionMode;
    const targetMode = pendingMode;
    const targetOrigin = currentOriginRef.current;
    const switchGen = ++channelGenRef.current;
    const opGen = ++authChannelGenRef.current;
    diagAbortRef.current?.abort();
    diagAbortRef.current = null;
    modeSwitchAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    modeSwitchAbortRef.current = abortCtrl;
    switchingChannelRef.current = true;
    setSwitchingChannel(true);
    // P1-02b: Synchronously close any open re-login modal when starting a channel switch
    // so origin edits inside the modal cannot interrupt or orphan an in-flight switch.
    reloginReturnFocusRef.current = null;
    setReloginModalOpen(false);
    setRevokeError(null);

    const isSwitchStillCurrent = () =>
      channelGenRef.current === switchGen &&
      authChannelGenRef.current === opGen &&
      !abortCtrl.signal.aborted;

    try {
      const isControlPlaneAuthenticated =
        sessionState.status === 'AUTHENTICATED' &&
        Boolean(sessionState.sessionToken) &&
        sessionState.origin === targetOrigin;
      const activeSessionToken = sessionState.sessionToken;
      const activeSessionOrigin = sessionState.origin;

      const failClosedSplitLock = (detail: string): string => {
        const lockReason = `${detail} 已清空会话并锁定消息发送，请重新登录核验两端运行路径。`;
        updateChannelSplitLock(lockReason);
        invalidateControlPlaneSession(lockReason, lockReason);
        setRevokeError(lockReason);
        setPendingMode(null);
        return lockReason;
      };

      // Non-blocking diagnostic local readback launched strictly AFTER synchronous fail-closed
      // lock & session wipe. Never delays locking, never transmits a wiped Wave 0 Bearer token,
      // and never alters lock/session state — only appends local diagnostic context to revokeError.
      const launchNonBlockingLocalDiagnostic = (lockedReason: string) => {
        if (!plane1Session) return;
        const diagGen = authChannelGenRef.current;
        diagAbortRef.current?.abort();
        const diagCtrl = new AbortController();
        diagAbortRef.current = diagCtrl;
        void readLocalPlane1ExecutionMode(plane1Session, plane1FetchImpl, diagCtrl.signal)
          .then((localDiag) => {
            if (
              diagCtrl.signal.aborted ||
              authChannelGenRef.current !== diagGen ||
              channelSplitLockRef.current !== lockedReason
            ) {
              return;
            }
            const diagSuffix = `（诊断快照：本地=${localDiag.ok ? localDiag.executionMode : 'unknown'}）`;
            setRevokeError(`${lockedReason}${diagSuffix}`);
          })
          .finally(() => {
            if (diagAbortRef.current === diagCtrl) {
              diagAbortRef.current = null;
            }
          });
      };

      const readBothSidesAuthoritative = async () => {
        const [wave0Snap, localSnap] = await Promise.all([
          isControlPlaneAuthenticated && activeSessionToken
            ? fetchDesktopSessionSnapshot({
                serverUrl: targetOrigin,
                sessionToken: activeSessionToken,
                sessionOrigin: activeSessionOrigin,
                abortSignal: abortCtrl.signal,
                timeoutMs: LOCAL_PLANE1_FETCH_TIMEOUT_MS,
              })
            : Promise.resolve(null),
          plane1Session
            ? readLocalPlane1ExecutionMode(plane1Session, plane1FetchImpl, abortCtrl.signal)
            : Promise.resolve(null),
        ]);
        return { wave0Snap, localSnap };
      };

      const compensateWave0AndVerify = async (
        rollbackToMode: ExecutionMode,
        epochForIfMatch: number,
        reasonPrefix: string,
      ): Promise<boolean> => {
        if (!isControlPlaneAuthenticated || !activeSessionToken) {
          return false;
        }
        updateChannelSplitLock(
          '两端运行路径状态存在分歧，已冻结消息发送并尝试补偿回滚控制面会话…',
        );
        let rollbackCommittedExplicitly = false;
        let rollbackFailureDetail = '控制面补偿回滚响应结果未知（超时或断流）';
        try {
          const rollbackRes = await switchDesktopExecutionMode({
            serverUrl: targetOrigin,
            sessionToken: activeSessionToken,
            sessionOrigin: activeSessionOrigin,
            executionMode: rollbackToMode,
            policyEpoch: epochForIfMatch,
            abortSignal: abortCtrl.signal,
          });
          if (!isSwitchStillCurrent()) return false;
          if (rollbackRes.ok) {
            rollbackCommittedExplicitly = true;
          } else {
            rollbackFailureDetail =
              rollbackRes.executionOutcome === 'unknown' || rollbackRes.unreachable
                ? `控制面补偿回滚结果未知（${rollbackRes.message}，按 Fail-Closed 禁止凭瞬时回读解锁）`
                : `控制面补偿回滚被拒绝（${rollbackRes.message}）`;
          }
        } catch {
          if (!isSwitchStillCurrent()) return false;
          rollbackFailureDetail =
            '控制面补偿回滚异常中断（结果未知，按 Fail-Closed 禁止凭瞬时回读解锁）';
        }

        // P1-02a: If compensation did NOT return an explicit 2xx commit receipt (401/500/unknown/error),
        // SYNCHRONOUSLY lock + wipe session BEFORE any diagnostic GET so no interleaved invalidation
        // callback (e.g. F04 401) can ever race or unlock the composer.
        if (!rollbackCommittedExplicitly) {
          const lockedReason = failClosedSplitLock(
            `${reasonPrefix} ${rollbackFailureDetail}。`,
          );
          launchNonBlockingLocalDiagnostic(lockedReason);
          return false;
        }

        // Explicit 2xx compensation receipt received -> confirm dual-side consistency before unlocking.
        const postCheck = await readBothSidesAuthoritative();
        if (!isSwitchStillCurrent()) return false;
        const wave0Matches =
          postCheck.wave0Snap?.ok === true &&
          postCheck.wave0Snap.executionMode === rollbackToMode;
        const localMatches =
          !plane1Session ||
          (postCheck.localSnap?.ok === true &&
            postCheck.localSnap.executionMode === rollbackToMode);
        if (wave0Matches && localMatches) {
          updateChannelSplitLock(null);
          setExecutionMode(rollbackToMode);
          setRevokeError(
            `${reasonPrefix} 已同步将控制面会话回滚并经双端回读确认均为 ${rollbackToMode}，保持两端一致。`,
          );
          setPendingMode(null);
          return true;
        }
        failClosedSplitLock(
          `${reasonPrefix} 控制面补偿回滚后双端回读未能确认一致（Wave 0=${postCheck.wave0Snap?.ok ? postCheck.wave0Snap.executionMode : 'unknown'}，本地=${postCheck.localSnap?.ok ? postCheck.localSnap.executionMode : 'unknown'}）。`,
        );
        return false;
      };

      // P1-02: Zero-Split-Brain Gate — BEFORE touching Wave 0 authoritative session,
      // require BOTH local Plane 1 runtime connectivity AND side-effect-free formal executor readiness!
      if (targetMode !== 'byos_internal_self_use') {
        if (!plane1Session) {
          if (isSwitchStillCurrent()) {
            setRevokeError(
              `拒绝切换至 ${targetMode}：本地 Plane 1 运行时未连通，无法核验正式执行器就绪态；未改动控制面会话，继续保持 54 字 BYOS 自用模式。`,
            );
            setPendingMode(null);
          }
          return;
        }

        if (!isControlPlaneAuthenticated) {
          if (isSwitchStillCurrent()) {
            setRevokeError(
              `拒绝切换至 ${targetMode}：须先完成控制面认证并确认正式执行器就绪，当前保持 ${previousMode}（54 字 BYOS 自用提示不变）。`,
            );
            setPendingMode(null);
          }
          return;
        }

        // Side-effect-free read-only readiness probe (5s timeout) BEFORE mutating Wave 0!
        const probe = await readLocalPlane1ExecutionMode(
          plane1Session,
          plane1FetchImpl,
          abortCtrl.signal,
        );
        if (!isSwitchStillCurrent()) return;
        if (!probe.ok) {
          setRevokeError(
            `无法核验本地运行时就绪状态（${probe.message}），已拒绝切换且未改动控制面会话，当前保持 ${previousMode}。`,
          );
          setPendingMode(null);
          return;
        }
        if (probe.formalExecutorReady[targetMode] !== true) {
          setRevokeError(
            `本地运行时正式执行器（${targetMode}）尚未就绪，已拒绝切换且未改动控制面会话，当前保持 ${previousMode}。`,
          );
          setPendingMode(null);
          return;
        }
      }

      // Step 1: Authoritative Wave 0 control plane channel switch (when authenticated)
      let wave0Switched = false;
      let latestWave0PolicyEpoch = sessionPolicyEpoch;
      if (isControlPlaneAuthenticated && activeSessionToken) {
        const result = await switchDesktopExecutionMode({
          serverUrl: targetOrigin,
          sessionToken: activeSessionToken,
          sessionOrigin: activeSessionOrigin,
          executionMode: targetMode,
          policyEpoch: sessionPolicyEpoch,
          abortSignal: abortCtrl.signal,
        });
        if (!isSwitchStillCurrent()) return;
        if (!result.ok) {
          if (result.clearClientCache || result.status === 401) {
            // Explicit pre-mutation Wave 0 auth rejection (neither side switched mode): wipe session cleanly.
            invalidateControlPlaneSession(result.message, null);
            setRevokeError(
              `切换运行路径被控制面拒绝（保持 ${previousMode}）：${result.message}`,
            );
            setPendingMode(null);
            return;
          }
          // P1-02a: Unknown Step 1 outcome (timeout / dropped stream / 5xx) MUST fail-closed synchronously
          // BEFORE any diagnostic GET — wipe session and hold split-brain lock until verified re-login.
          if (result.executionOutcome === 'unknown' || result.unreachable) {
            const lockedReason = failClosedSplitLock(
              `控制面切换结果未知（${result.message}），在途写入状态未决，禁止凭瞬时回读解锁。`,
            );
            launchNonBlockingLocalDiagnostic(lockedReason);
            return;
          }

          setRevokeError(
            `切换运行路径被控制面拒绝（保持 ${previousMode}）：${result.message}`,
          );
          setPendingMode(null);
          return;
        }
        wave0Switched = true;
      }

      // Step 2: Local Plane 1 runtime commit (5s timeout).
      // - Explicit 4xx refusal -> compensate Wave 0 back to previousMode (only unlock on explicit 2xx + dual readback).
      // - Unknown outcome -> read back both sides:
      //   * Case A (both == targetMode): 0 rollbacks, adopt targetMode & unlock;
      //   * Case B (local == previousMode): compensate Wave 0 (unlock ONLY on explicit 2xx + dual readback; unknown fails closed);
      //   * Case C (readback failed or modes diverge): fail-closed wipe & lock!
      if (plane1Session) {
        const localBasePrefix =
          plane1Session.transport_mode === 'tauri_ipc_zero_credential'
            ? ''
            : (plane1Session.api_base_url ?? '');
        const localRes = await fetchLocalPlane1JsonWithTimeout(
          `${localBasePrefix}/api/plane1/execution-mode`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ executionMode: targetMode }),
          },
          abortCtrl.signal,
          plane1FetchImpl,
          resolveLocalPlane1FetchTimeoutMs(plane1Session.transport_mode),
        );
        if (!isSwitchStillCurrent()) return;

        const localExplicitlyCommitted =
          localRes.ok && localRes.data.executionMode === targetMode;

        if (!localExplicitlyCommitted) {
          const isUnknownOutcome =
            localRes.ok || localRes.outcome === 'unknown';

          if (isUnknownOutcome) {
            updateChannelSplitLock(
              '本地运行时切换响应中断或超时，已冻结消息发送并回读双端实际运行路径…',
            );
            const { wave0Snap, localSnap } = await readBothSidesAuthoritative();
            if (!isSwitchStillCurrent()) return;

            if (
              !localSnap?.ok ||
              (isControlPlaneAuthenticated && !wave0Snap?.ok)
            ) {
              failClosedSplitLock(
                `本地运行时切换 ${targetMode} 响应结果未知，且双端回读失败。`,
              );
              return;
            }

            const actualLocalMode = localSnap.executionMode;
            const actualWave0Mode = wave0Snap?.ok
              ? wave0Snap.executionMode
              : actualLocalMode;
            if (wave0Snap?.ok) {
              latestWave0PolicyEpoch = wave0Snap.policyEpoch;
            }

            // Case A: Local actually committed targetMode AND Wave 0 is also targetMode -> 0 rollbacks!
            if (
              actualLocalMode === targetMode &&
              actualWave0Mode === targetMode
            ) {
              updateChannelSplitLock(null);
              setExecutionMode(targetMode);
              setPendingMode(null);
              setAuthBanner(
                `本地切换响应中断，经双端回读确认均已同步为 ${targetMode}（0 次多余回滚）。`,
              );
              return;
            }

            // Case B: Local confirmed still at previousMode -> compensate Wave 0 (unlocks ONLY on explicit 2xx + dual readback)
            if (actualLocalMode === previousMode) {
              if (wave0Switched && actualWave0Mode !== previousMode) {
                await compensateWave0AndVerify(
                  previousMode,
                  latestWave0PolicyEpoch,
                  `本地运行时切换 ${targetMode} 中断且回读确认为 ${previousMode}。`,
                );
                return;
              }
              if (actualWave0Mode === previousMode) {
                updateChannelSplitLock(null);
                setExecutionMode(previousMode);
                setRevokeError(
                  `本地运行时切换 ${targetMode} 未生效，双端回读均保持 ${previousMode}。`,
                );
                setPendingMode(null);
                return;
              }
            }

            // Case C: Modes still diverge or unexpected state -> NEVER blind rollback, fail closed!
            failClosedSplitLock(
              `本地切换结果未知且双端回读不一致（Wave 0=${actualWave0Mode}，本地=${actualLocalMode}）。`,
            );
            return;
          }

          // Explicit 4xx business refusal from local runtime
          const localErrorMsg =
            localRes.message ||
            `本地运行时拒绝切换至 ${targetMode}（HTTP ${localRes.status}），当前保持 ${previousMode}。`;
          if (wave0Switched && activeSessionToken) {
            await compensateWave0AndVerify(
              previousMode,
              latestWave0PolicyEpoch,
              localErrorMsg,
            );
            return;
          }
          setRevokeError(localErrorMsg);
          setPendingMode(null);
          return;
        }
      } else if (!isControlPlaneAuthenticated) {
        if (isSwitchStillCurrent()) {
          setRevokeError(
            '切换运行路径失败：本地运行时与控制面均未连通，保持原路径不变。',
          );
          setPendingMode(null);
        }
        return;
      }

      if (isSwitchStillCurrent()) {
        updateChannelSplitLock(null);
        setExecutionMode(targetMode);
        setPendingMode(null);
        setAuthBanner(`运行路径已切换并完成权威核验：${targetMode}。`);
      }
    } catch {
      if (isSwitchStillCurrent()) {
        setRevokeError('切换运行路径请求中断，保持原路径不变。');
        setPendingMode(null);
      }
    } finally {
      if (modeSwitchAbortRef.current === abortCtrl) {
        modeSwitchAbortRef.current = null;
      }
      if (
        channelGenRef.current === switchGen &&
        authChannelGenRef.current === opGen
      ) {
        switchingChannelRef.current = false;
        setSwitchingChannel(false);
      }
    }
  };

  // P1-1: Independent high-risk human confirmation delegated strictly to native OS dialog IPC
  // (zero renderer boolean trust; returns single-use 60s action-bound HMAC-SHA256 ticket).
  const requestHumanConfirmToken = useCallback(
    async (context: Plane1HumanConfirmContext): Promise<string | null> => {
      try {
        const receipt = await confirmHumanAction({
          action: context.action,
          actionId: context.actionId,
          summary: context.summary ?? context.actionId,
          target: context.target ?? context.sessionId,
        });
        return receipt.approved ? receipt.human_confirm_ticket : null;
      } catch (err) {
        const normalized = normalizeSecurityError(err);
        setAuthBanner(
          `高危人工确认未通过（${normalized.code}）：${normalized.message}`,
        );
        return null;
      }
    },
    [],
  );

  // P2-01: Derive stable host mount key & adapter identity independent of ephemeral loopback port
  // rotations on same-generation IPC wakes, so refreshing `plane1Session` display metadata NEVER
  // unmounts `<DesktopWorkbenchHost>` or recreates its HTTP adapter.
  const plane1HostMountKey =
    plane1Session && plane1Session.authenticated && !plane1Session.locked
      ? computePlane1HostMountKey(plane1Session, plane1RetryNonce)
      : null;
  const stableApiBaseUrl =
    plane1Session?.transport_mode === 'tauri_ipc_zero_credential'
      ? ''
      : (plane1Session?.api_base_url ?? '');
  const stableBootstrapSeedRef = useRef<{
    mountKey: string;
    executionMode: ExecutionMode;
    browserTargetUrl: string;
  } | null>(null);
  if (plane1HostMountKey && plane1Session) {
    if (stableBootstrapSeedRef.current?.mountKey !== plane1HostMountKey) {
      const initialMode: ExecutionMode =
        plane1Session.execution_mode === 'byok' ||
        plane1Session.execution_mode === 'n1x_vllm'
          ? plane1Session.execution_mode
          : 'byos_internal_self_use';
      stableBootstrapSeedRef.current = {
        mountKey: plane1HostMountKey,
        executionMode: initialMode,
        browserTargetUrl: plane1Session.browser_target_url ?? '',
      };
    }
  } else {
    stableBootstrapSeedRef.current = null;
  }

  const bootstrapConfig = useMemo<Plane1HostBootstrapConfig | null>(() => {
    // P0-01 Hard Gate: strictly require authenticated === true && !locked!
    if (!plane1HostMountKey || !stableBootstrapSeedRef.current) {
      return null;
    }
    return {
      apiBaseUrl: stableApiBaseUrl,
      executionMode: stableBootstrapSeedRef.current.executionMode,
      initialBotId: null,
      initialWorktreeId: null,
      initialBrowserSessionId: 'cockpit-browser-main',
      initialBrowserTargetUrl: stableBootstrapSeedRef.current.browserTargetUrl,
    };
  }, [plane1HostMountKey, stableApiBaseUrl]);

  const client = useMemo(() => {
    if (!bootstrapConfig) return null;
    let probe = 0;
    const adapter: DesktopAdapter = new DesktopAdapter({
      baseUrl: bootstrapConfig.apiBaseUrl, sessionToken: '', // Credentials remain in the Rust IPC gateway.
      fetchImpl: async (input, init) => {
        const path = typeof input === 'string' ? input.split('?')[0]?.slice(bootstrapConfig.apiBaseUrl.length) : '';
        const current = path === '/api/plane1/health' ? ++probe : 0;
        const response = await plane1FetchImpl(input, init);
        if (current && response.ok) {
          const health = await response.clone().json().catch(() => null);
          if (current === probe) adapter.enabled = health?.wb30Enabled === true;
        }
        if (!adapter.preview && response.status === 401) adapter.onSessionRevoked('本地会话失效');
        else if (!response.ok && (path?.startsWith('/api/plane1/ip01/wb30/') ||
          (!adapter.preview && (path === '/api/plane1/ip01/workspace' || path === '/api/plane1/ip01/reports')))) {
          const failure = await response.clone().json().catch(() => null);
          const code = failure?.code ?? failure?.error?.code;
          if (code === 'ACTOR_REVOKED' || code === 'ACCESS_LOST' || (adapter.preview && response.status === 403))
            adapter.onSessionRevoked('查看权限已失效。');
        }
        return response;
      },
      requestHumanConfirmToken,
      initialExecutionMode: bootstrapConfig.executionMode,
      initialBotId: bootstrapConfig.initialBotId,
      initialWorktreeId: bootstrapConfig.initialWorktreeId,
      browserSessionId: bootstrapConfig.initialBrowserSessionId,
      defaultBrowserTargetUrl: bootstrapConfig.initialBrowserTargetUrl,
    });
    return { adapter, PreviewHost: Plane1ThinHostApp };
  }, [bootstrapConfig, plane1FetchImpl, requestHumanConfirmToken]);

  const extraPaletteCommands = useMemo<CommandPaletteActionItem[]>(
    () => [
      {
        id: 'desktop-open-f04',
        label: '打开 F04 不可变工件纪元校验抽屉',
        description: 'SHA-256 逐字节重开验证、旧稿纪元拦截与服务端双核验',
        onRun: () => setActiveDrawer('f04'),
      },
      {
        id: 'desktop-open-f05',
        label: '打开 F05 Tauri 最小能力与 CSP 审计抽屉',
        description: '检查最小命令白名单、严格 CSP 与负向安全探针',
        onRun: () => setActiveDrawer('f05'),
      },
      {
        id: 'desktop-open-relogin',
        label: '打开控制面会话认证 / 重新登录窗口',
        description: '绑定 F04/C01 控制面会话令牌与运行来源',
        onRun: () => openReloginModal(),
      },
    ],
    [openReloginModal],
  );

  const cycleTheme = () => setThemePreference(prev => cycleThemePreference(prev, resolvedTheme));
  const ThemeIcon = themePreference === 'system' ? Monitor : resolvedTheme === 'dark' ? Moon : Sun;
  const modeControls = (
    <InternalSelfUseBanner
      executionMode={executionMode}
      pendingMode={pendingMode}
      switching={switchingChannel}
      disabled={loginPending || revokePending || Boolean(channelSplitLockReason)}
      onRequestModeChange={(next) => {
        if (loginPendingRef.current || switchingChannelRef.current || revokePendingRef.current || channelSplitLockRef.current !== null) return;
        setPendingMode(next === executionMode ? null : next);
      }}
      onConfirmModeChange={() => void handleConfirmExecutionMode()}
      onCancelModeChange={() => setPendingMode(null)}
    />
  );

  function renderGovernanceControls() {
    const canSignOut = embedded || sessionState.status === 'AUTHENTICATED';
    const runtimeReady = plane1Session && !cockpitHydrationError;
    const ConnectionIcon = runtimeReady ? Wifi : WifiOff;
    return (
      <>
        <div className="h wrap" style={{ gap: 8 }}>
          {!embedded && <>
            <span className="brand" style={{ fontSize: 13 }}>
              OpcOrbit Desktop · Plane 1
            </span>
            <span
              className={`chip ${runtimeReady ? 'tone-good' : 'tone-warn'}`}
              data-testid="desktop-runtime-status-chip"
            >
              {!plane1Session && plane1Loading
                ? <OpcOrbitLoader size={16} decorative className="e4Loader" />
                : <ConnectionIcon size={12} aria-hidden="true" />}
              <span>
                {plane1Session
                  ? `本地运行时 ${plane1Session.api_base_url ?? 'IPC 零凭据网关'}`
                  : plane1Loading
                    ? '正在拉起 127.0.0.1:0 运行时…'
                    : '本地运行时未连通'}
              </span>
            </span>
            <span className="chip" data-testid="desktop-host-mode-chip">
              {isTauriRuntime() ? 'Tauri 2 原生宿主' : '浏览器预览宿主'}
            </span>
          </>}
          {isRuntimeSessionAuthenticated && (
            <button
              type="button"
              className={`chip ${hygieneSnapshot?.lifecycle_phase === 'hibernated' ? 'tone-warn' : 'tone-info'}`}
              style={{
                border: '1px solid var(--stroke)',
                cursor: 'pointer',
              }}
              aria-expanded={hygienePopoverOpen}
              onClick={() => {
                const nextOpen = !hygienePopoverOpen;
                setHygienePopoverOpen(nextOpen);
                if (nextOpen && isTauriRuntime()) {
                  void handleRunHygieneAction({ action: 'inspect' });
                }
              }}
              data-testid="desktop-hygiene-pill"
            >
              <Activity size={12} aria-hidden="true" />
              <span>
                {hygieneSnapshot
                  ? `体检 · ${formatLifecyclePhaseLabel(hygieneSnapshot.lifecycle_phase)}${
                      hygieneSnapshot.host_rss_bytes
                        ? ` · ${formatMemoryBytesCompact(hygieneSnapshot.host_rss_bytes)}`
                        : ''
                    }`
                  : '运行时体检 / 缓存清理'}
              </span>
            </button>
          )}
          <UpdaterStatusModal
            isAuthenticated={isTauriAuthenticated && isRuntimeSessionAuthenticated}
            sessionViewGenerationRef={sessionViewGenerationRef}
          />
        </div>

        <div className="h wrap" style={{ gap: 6 }}>
          <button
            type="button"
            className={`btn${activeDrawer === 'f04' ? ' primary' : ''}`}
            onClick={() =>
              setActiveDrawer((prev) => (prev === 'f04' ? 'none' : 'f04'))
            }
            data-testid="desktop-open-f04-btn"
          >
            <FileCheck2 size={13} aria-hidden="true" />
            <span>F04 工件核验</span>
          </button>

          <button
            type="button"
            className={`btn${activeDrawer === 'f05' ? ' primary' : ''}`}
            onClick={() =>
              setActiveDrawer((prev) => (prev === 'f05' ? 'none' : 'f05'))
            }
            data-testid="desktop-open-f05-btn"
          >
            <ShieldCheck size={13} aria-hidden="true" />
            <span>F05 能力审计</span>
          </button>

          <button
            type="button"
            className="btn"
            disabled={switchingChannel}
            onClick={openReloginModal}
            data-testid="masthead-auth-trigger"
          >
            <KeyRound size={13} aria-hidden="true" />
            <span>
              {sessionState.status === 'AUTHENTICATED'
                ? `已认证 ${sessionState.actor?.actorId ?? ''}`
                : '会话认证 / 重新登录'}
            </span>
          </button>

          {!embedded && <button
            type="button"
            className="btn ghost"
            aria-label="快捷会话认证入口"
            disabled={switchingChannel}
            onClick={openReloginModal}
            data-testid="rail-auth-trigger"
            style={{ padding: '5px 8px' }}
          >
            <KeyRound size={12} aria-hidden="true" />
          </button>}

          <button type="button" className="btn" disabled={switchingChannel}
            onClick={canSignOut ? () => void handleDesktopSignOut() : openReloginModal}
            data-testid={canSignOut ? 'desktop-signout-btn' : 'strip-relogin-trigger'}>
            {canSignOut && <LogOut size={13} aria-hidden="true" />}
            <span>{canSignOut ? '登出' : '重新认证'}</span>
          </button>

          <button
            type="button"
            className="btn danger"
            disabled={
              revokePending ||
              (tauriNativeMode && !plane1Session?.authenticated && !revokedCleared)
            }
            onClick={() => void handleRevokeClearAll()}
            data-testid="desktop-c01-revoke-btn"
          >
            <Zap size={13} aria-hidden="true" />
            <span>{revokePending ? '撤权中…' : 'C01 撤权清屏'}</span>
          </button>

          <button
            type="button"
            className="btn"
            onClick={cycleTheme}
            data-testid="desktop-theme-cycle-btn"
            title="切换外观主题（跟随系统 / 浅色 / 暗色）"
          >
            <ThemeIcon size={13} aria-hidden="true" />
            <span>
              {themePreference === 'system'
                ? '跟随系统'
                : resolvedTheme === 'dark'
                  ? '暗色'
                  : '浅色'}
            </span>
          </button>
        </div>
      </>
    );
  }

  return (
    <div
      className="desktop-app-frame"
      data-testid="desktop-app-frame" inert={embedded && governanceOpen}
      data-theme-resolved={resolvedTheme}
    >
      {!embedded && (
        <div className="top-governance-bar" data-testid="byos-persistent-top-bar">
          {modeControls}
        </div>
      )}
      <div
        className="desktop-workspace-area"
        data-testid="desktop-workspace-area"
      >
        {isTauriAuthenticated && isRuntimeSessionAuthenticated && (
          <SpeechDictationBridge key={sessionViewGenerationRef.current} isAuthenticated={embedded}
            sessionViewGenerationRef={sessionViewGenerationRef} />
        )}

        {!embedded && <header className="desktop-cockpit-topbar" data-testid="desktop-governance-topbar">
          {renderGovernanceControls()}
        </header>}

      {(revokeError || authBanner || cockpitHydrationError) && (
        <div
          className={`notice ${revokeError || cockpitHydrationError ? 'bad' : 'info'}`}
          style={{ borderRadius: 0, padding: '6px 14px', flexShrink: 0 }}
          role="status"
          data-testid="desktop-status-banner"
        >
          <span className="grow">
            {revokeError ?? cockpitHydrationError ?? authBanner}
          </span>
          <button
            type="button"
            className="btn ghost"
            style={{ padding: '2px 6px' }}
            onClick={() => {
              setRevokeError(null);
              setAuthBanner(null);
              setCockpitHydrationError(null);
            }}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Main Workspace Shell (Zero static synthetic fallback panes) */}
      <div className="orbit-shell">
        <div
          className="stage-scroll desktop-cockpit-stage"
          data-testid="desktop-stage-scroll"
        >
          {bootstrapConfig && plane1Session && client && plane1HostMountKey ? (
            <>
              <DesktopWorkbenchHost
                key={plane1HostMountKey}
                config={bootstrapConfig}
                {...client}
                theme={resolvedTheme}
                onThemeChange={setThemePreference}
                onAccessLost={handleAccessLost}
                onMounted={setWorkbenchMounted}
                expanded={governanceOpen}
                onToggle={toggleGovernance}
                switchingChannel={switchingChannel}
                governance={<>{modeControls}{renderGovernanceControls()}</>}
                composerBlockedReason={
                  channelSplitLockReason ??
                  (switchingChannel
                    ? '正在核验运行路径切换授权，已暂时冻结消息发送。'
                    : null)
                }
                executionMode={executionMode}
                onExecutionModeObserved={observeExecutionMode}
                onHydrationError={setCockpitHydrationError}
              />
              <span className="e4Gate" aria-hidden="true"><OpcOrbitLoader size={48} decorative /></span>
            </>
          ) : (
            <div
              className="desktop-plane1-empty-state"
              data-testid="desktop-plane1-offline-state"
            >
              <div className="tile" style={{ maxWidth: 560, width: '100%' }}>
                <div className="h" style={{ marginBottom: 8 }}>
                  {plane1Loading
                    ? <OpcOrbitLoader size={48} decorative className="e4Loader" />
                    : <ShieldAlert size={18} aria-hidden="true" />}
                  <h2>
                    {plane1Loading
                      ? '正在安全拉起本地 Plane 1 运行时（127.0.0.1:0）…'
                      : '本地 Plane 1 运行时未连通（零样例回退）'}
                  </h2>
                </div>
                <p style={{ marginBottom: 12 }}>
                  {plane1Loading
                    ? 'Tauri Rust 后端正在通过带外 IPC 启动受控本机服务端并生成独立会话凭据，绝不向静态页面或 URL 注入令牌。'
                    : (plane1Error ??
                      '未能获取本地 Plane 1 运行时引导信息；桌面壳严格禁止回退至离线样例卡片或断线合成助手对话。')}
                </p>
                <div className="h wrap" style={{ gap: 8 }}>
                  <DesktopRetryBootstrapButton
                    plane1Loading={plane1Loading}
                    revokePending={revokePending}
                    onRetry={() => {
                      if (
                        !revokePendingRef.current &&
                        canTriggerRuntimeBootstrapRetry({ plane1Loading, revokePending })
                      ) {
                        setPlane1RetryNonce((n) => n + 1);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setActiveDrawer('f04')}
                  >
                    <FileCheck2 size={13} aria-hidden="true" />
                    <span>打开 F04 交付核验</span>
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setActiveDrawer('f05')}
                  >
                    <ShieldCheck size={13} aria-hidden="true" />
                    <span>打开 F05 能力审计</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

        {isRuntimeSessionAuthenticated && hygienePopoverOpen && (
          <DesktopRuntimeHygienePopover
            snapshot={hygieneSnapshot}
            loading={hygieneLoading}
            error={hygieneError}
            onRunAction={(action) => void handleRunHygieneAction(action)}
            onClose={() => setHygienePopoverOpen(false)}
          />
        )}

        {switchingChannel && (
          <div
            className="desktop-freeze-overlay"
            role="status"
            aria-live="assertive"
            data-testid="channel-switch-freeze-overlay"
          >
            <div className="tile" style={{ padding: '12px 18px' }}>
              <OpcOrbitLoader size={48} decorative className="e4Loader" />
              正在核验运行路径切换授权，已暂时冻结消息发送…
            </div>
          </div>
        )}

        {/* Wave 0 F04 / F05 Slide-Over Governance Drawer (strictly confined below top-governance-bar) */}
        {activeDrawer !== 'none' && (
          <div
            className="desktop-overlay-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={
              activeDrawer === 'f04'
                ? 'F04 不可变工件纪元校验抽屉'
                : 'F05 Tauri 最小能力审计抽屉'
            }
            data-testid={`desktop-drawer-${activeDrawer}`}
          >
            <div className="desktop-overlay-drawer">
              <div className="desktop-overlay-header">
                <div>
                  <strong>
                    {activeDrawer === 'f04'
                      ? 'F04 不可变工件纪元校验（Wave 0 验真保留）'
                      : 'F05 Tauri 2 最小能力与 CSP 审计'}
                  </strong>
                  <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
                    {activeDrawer === 'f04'
                      ? f04StatusSummary
                      : '零 shell/fs 插件 · 最小窗口与命令白名单'}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn"
                  onClick={() => setActiveDrawer('none')}
                  data-testid="desktop-close-governance-drawer-btn"
                >
                  <X size={13} aria-hidden="true" />
                  <span>关闭</span>
                </button>
              </div>
              <div className="desktop-overlay-body">
                {activeDrawer === 'f04' ? (
                  isTauriAuthenticated ? (
                    <F04ArtifactPanel
                      currentReleaseEpoch={releaseEpoch}
                      policyEpoch={policyEpoch}
                      serverUrl={activeOrigin}
                      sessionToken={sessionState.sessionToken}
                      sessionOrigin={sessionState.origin}
                      authStatus={sessionState.status}
                      backendReachable={backendStatus.reachable}
                      revokedCleared={revokedCleared}
                      lastFocusRestored={lastFocusRestored}
                      autoRunVerify={autoRunF04}
                      onOpenCommandPalette={openCommandPaletteModal}
                      onVerificationUpdate={setF04StatusSummary}
                      onAuthInvalidated={(reason) => {
                        invalidateControlPlaneSession(reason);
                      }}
                      onServerEpochAdvance={(nextEpoch) => {
                        setReleaseEpoch((prev) => Math.max(prev, nextEpoch));
                      }}
                    />
                  ) : (
                    <div
                      className="tile"
                      data-testid="desktop-f04-auth-locked-gate"
                      style={{ padding: 16 }}
                    >
                      <h3 style={{ marginTop: 0 }}>
                        F04 工件核验已锁定（未通过原生会话认证）
                      </h3>
                      <p>
                        Tauri 桌面模式下，空 Keychain、异常重启（dirty）或撤权锁定状态严禁挂载 F04 工件面板或调用工件读写 IPC。请先通过原生认证单完成认证。
                      </p>
                      <button
                        type="button"
                        className="btn primary"
                        onClick={openReloginModal}
                      >
                        打开原生认证单
                      </button>
                    </div>
                  )
                ) : (
                  <F05CapabilitiesPanel
                    currentReleaseEpoch={releaseEpoch}
                    autoRunProbes={autoRunF05}
                  />
                )}
              </div>
            </div>
          </div>
        )}

        {/* P2-04: Accessible Desktop Quick Command Palette Modal (preserves mounted F04 drawer & restores focus on Esc) */}
        {commandPaletteOpen && (
          <div
            className="desktop-overlay-backdrop desktop-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="桌面快捷命令面板（Cmd+K）"
            data-testid="desktop-command-palette-modal"
          >
            <div className="desktop-modal-card">
              <div className="desktop-overlay-header">
                <strong>快捷命令面板（按 Esc 恢复原焦点）</strong>
                <button
                  ref={commandPaletteCloseBtnRef}
                  type="button"
                  className="btn ghost"
                  onClick={closeCommandPaletteModal}
                  data-testid="desktop-command-palette-close-btn"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              <div className="stack" style={{ padding: 14, gap: 8 }}>
                <input
                  ref={commandPaletteInputRef}
                  type="text"
                  className="input"
                  aria-label="搜索桌面快捷命令"
                  placeholder="筛选桌面治理与快捷命令…（按 Esc 关闭并恢复焦点）"
                  value={commandPaletteFilter}
                  onChange={(e) => setCommandPaletteFilter(e.target.value)}
                  data-testid="desktop-command-palette-input"
                />
                {extraPaletteCommands
                  .filter(
                    (cmd) =>
                      !commandPaletteFilter.trim() ||
                      cmd.label
                        .toLowerCase()
                        .includes(commandPaletteFilter.trim().toLowerCase()),
                  )
                  .map((cmd) => (
                    <button
                      key={cmd.id}
                      type="button"
                      className="btn"
                      style={{ justifyContent: 'space-between', width: '100%' }}
                      onClick={() => {
                        closeCommandPaletteModal();
                        cmd.onRun();
                      }}
                    >
                      <span>{cmd.label}</span>
                      {cmd.description && (
                        <small style={{ color: 'var(--mut)' }}>
                          {cmd.description}
                        </small>
                      )}
                    </button>
                  ))}
              </div>
            </div>
          </div>
        )}

        {/* Narrow-Window Safe Re-Login Modal (Item 102 C5) */}
        {reloginModalOpen && (
          <div
            className="desktop-overlay-backdrop desktop-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="控制面会话重新认证"
            data-testid="desktop-relogin-modal"
          >
            <div className="desktop-modal-card">
              <div className="desktop-overlay-header">
                <strong>控制面会话认证 / F04 工件核验绑定</strong>
                <button
                  type="button"
                  className="btn ghost"
                  onClick={closeReloginModal}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              {tauriNativeMode ? (
                <div
                  className="stack"
                  style={{ padding: 16, gap: 10 }}
                  data-testid="desktop-native-auth-sheet-panel"
                >
                  <p style={{ margin: 0 }}>
                    Tauri 桌面端遵循 C3 零凭据隔离：WebView 严禁输入明文口令或持有 Bearer 令牌，所有登录与撤权补推均通过 Rust 原生认证单在宿主机内存完成。
                  </p>
                  {nativeAuthReceipt && (
                    <div className="code-block" style={{ fontSize: 11.5 }}>
                      sheet_state: {nativeAuthReceipt.sheet_state} · locked:{' '}
                      {String(nativeAuthReceipt.locked)} · pending_revoke:{' '}
                      {String(nativeAuthReceipt.pending_revoke_locked)}
                    </div>
                  )}
                  <div className="h" style={{ justifyContent: 'flex-end', gap: 8 }}>
                    <button
                      type="button"
                      className="btn"
                      onClick={closeReloginModal}
                    >
                      关闭
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={loginPending || revokePending}
                      onClick={() =>
                        void handleNativeAuthSheetTrigger(
                          revokedCleared ? 'reauth_for_revoke' : 'sign_in',
                        )
                      }
                      data-testid="desktop-trigger-native-auth-btn"
                    >
                      {loginPending ? '呼起原生认证单…' : '呼起 Rust 原生认证单'}
                    </button>
                  </div>
                </div>
              ) : (
                <form
                  className="stack"
                  style={{ padding: 16 }}
                  onSubmit={(e) => void handleDesktopSignIn(e)}
                >
                  <label className="stack" style={{ gap: 4 }}>
                    <span className="caps">
                      控制面后端地址（原生 CSP 仅允许本机回环 http://127.0.0.1 / http://localhost）
                    </span>
                    <input
                      className="input"
                      disabled={switchingChannel}
                      value={backendUrlDraft}
                      onChange={(e) => handleBackendUrlChange(e.target.value)}
                    />
                    {backendError && (
                      <small style={{ color: 'var(--bad)' }}>{backendError}</small>
                    )}
                    <small>{backendStatus.statusText}</small>
                  </label>

                  <label className="stack" style={{ gap: 4 }}>
                    <span className="caps">操作员 ID</span>
                    <input
                      className="input"
                      value={loginActorId}
                      onChange={(e) => setLoginActorId(e.target.value)}
                    />
                  </label>

                  <label className="stack" style={{ gap: 4 }}>
                    <span className="caps">认证口令（仅内存使用，切源自动清空）</span>
                    <input
                      ref={modalPasscodeInputRef}
                      type="password"
                      className="input"
                      value={loginPasscode}
                      onChange={(e) => setLoginPasscode(e.target.value)}
                      placeholder="输入控制面认证口令"
                    />
                  </label>

                  <div className="h" style={{ justifyContent: 'flex-end', gap: 8 }}>
                    <button
                      type="button"
                      className="btn"
                      onClick={closeReloginModal}
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      className="btn primary"
                      disabled={loginPending || switchingChannel || revokePending}
                    >
                      {loginPending ? '认证中…' : '签名认证'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
