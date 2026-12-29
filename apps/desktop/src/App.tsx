import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileCheck2,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Wifi,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import type { CommandPaletteActionItem } from '@opcorbit/plane1-cockpit-ui';
import { Plane1ThinHostApp } from '@opcorbit/plane1-cockpit-runtime/host';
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
  signInDesktopSession,
  signOutDesktopSession,
  switchDesktopExecutionMode,
  type DesktopSessionState,
} from './lib/apiClient';
import {
  ALLOWED_BACKEND_PRESETS,
  confirmHumanAction,
  getPlane1Bootstrap,
  isTauriRuntime,
  normalizeSecurityError,
  probeBackendHealth,
  validateBackendUrl,
  type Plane1BootstrapPayload,
} from './lib/tauriBridge';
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

export function App() {
  const initialDrawer = parseInitialDrawer();
  const [activeDrawer, setActiveDrawer] = useState<GovernanceDrawerKind>(
    initialDrawer.drawer,
  );
  const [autoRunF04, setAutoRunF04] = useState(initialDrawer.autoRunF04);
  const [autoRunF05, setAutoRunF05] = useState(initialDrawer.autoRunF05);

  // Plane 1 Managed Loopback Runtime Bootstrap State (Zero Synthetic Fallback)
  const [plane1Bootstrap, setPlane1Bootstrap] =
    useState<Plane1BootstrapPayload | null>(null);
  const [plane1Loading, setPlane1Loading] = useState<boolean>(true);
  const [plane1Error, setPlane1Error] = useState<string | null>(null);
  const [cockpitHydrationError, setCockpitHydrationError] = useState<
    string | null
  >(null);
  const [plane1RetryNonce, setPlane1RetryNonce] = useState<number>(0);

  // Wave 0 Governance, BYOS Mode, Theme & F04/F05/C01 Session Guards
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    'byos_internal_self_use',
  );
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

  const reloginReturnFocusRef = useRef<HTMLElement | null>(null);
  const modalPasscodeInputRef = useRef<HTMLInputElement | null>(null);
  const commandPaletteReturnFocusRef = useRef<HTMLElement | null>(null);
  const commandPaletteInputRef = useRef<HTMLInputElement | null>(null);
  const commandPaletteCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const originGenRef = useRef<number>(1);
  const currentOriginRef = useRef<string>(ALLOWED_BACKEND_PRESETS[0].url);
  const channelGenRef = useRef<number>(1);
  const revokeOpRef = useRef<number>(0);
  const loginAbortRef = useRef<AbortController | null>(null);
  const healthAbortRef = useRef<AbortController | null>(null);
  const modeSwitchAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      originGenRef.current += 1;
      channelGenRef.current += 1;
      loginAbortRef.current?.abort();
      healthAbortRef.current?.abort();
      modeSwitchAbortRef.current?.abort();
    };
  }, []);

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

  // Out-of-band Plane 1 bootstrap via Tauri IPC (or test bridge); zero synthetic fallback
  useEffect(() => {
    let cancelled = false;
    setPlane1Loading(true);
    setPlane1Error(null);
    setCockpitHydrationError(null);

    void getPlane1Bootstrap()
      .then((payload) => {
        if (cancelled) return;
        setPlane1Bootstrap(payload);
        if (
          payload.execution_mode === 'byos_internal_self_use' ||
          payload.execution_mode === 'byok' ||
          payload.execution_mode === 'n1x_vllm'
        ) {
          setExecutionMode(payload.execution_mode);
        }
        setPlane1Loading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const normalized = normalizeSecurityError(err);
        setPlane1Bootstrap(null);
        setPlane1Error(`${normalized.code}: ${normalized.message}`);
        setPlane1Loading(false);
      });

    return () => {
      cancelled = true;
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
    void checkBackend(
      activeOrigin,
      sessionState.sessionToken,
      sessionState.origin,
    );
  }, [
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
    (reason: string) => {
      originGenRef.current += 1;
      channelGenRef.current += 1;
      revokeOpRef.current += 1;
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
      setChannelSplitLockReason(null);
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
    [],
  );

  const openReloginModal = useCallback(() => {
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
      revokeOpRef.current += 1;
      currentOriginRef.current = check.normalized;
      setActiveOrigin(check.normalized);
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

  const handleDesktopSignIn = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const targetUrlCheck = validateBackendUrl(backendUrlDraft);
    if (!targetUrlCheck.ok) {
      setAuthBanner(targetUrlCheck.reason);
      return;
    }
    const targetOrigin = targetUrlCheck.normalized;
    setActiveOrigin(targetOrigin);
    currentOriginRef.current = targetOrigin;
    const loginGen = originGenRef.current;
    loginAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    loginAbortRef.current = abortCtrl;

    setLoginPending(true);
    setAuthBanner(null);
    setRevokeError(null);

    try {
      const result = await signInDesktopSession({
        serverUrl: targetOrigin,
        actorId: loginActorId,
        tenantId: SYNTHETIC_TENANT.tenantId,
        passcode: loginPasscode,
        executionMode,
        abortSignal: abortCtrl.signal,
      });

      if (
        originGenRef.current !== loginGen ||
        currentOriginRef.current !== targetOrigin
      ) {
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

      setSessionState(result.session);
      setPolicyEpoch(result.session.policyEpoch);
      setSessionPolicyEpoch(result.session.policyEpoch);
      setReleaseEpoch(result.session.controlEpoch);
      setExecutionMode(result.session.executionMode);
      setChannelSplitLockReason(null);
      setRevokedCleared(false);
      setLoginPasscode('');
      setReloginModalOpen(false);
      setAuthBanner(
        `已完成服务端签名认证（${result.session.actor?.actorId ?? loginActorId}），Bearer 会话严格绑定源 ${result.session.origin}。`,
      );
    } finally {
      if (loginAbortRef.current === abortCtrl) {
        loginAbortRef.current = null;
      }
      if (originGenRef.current === loginGen) {
        setLoginPending(false);
      }
    }
  };

  const handleDesktopSignOut = async () => {
    const token = sessionState.sessionToken;
    const tokenOrigin = sessionState.origin;
    const currentSessionPolicyEpoch = sessionPolicyEpoch;
    const targetOrigin = currentOriginRef.current;
    originGenRef.current += 1;
    channelGenRef.current += 1;
    revokeOpRef.current += 1;
    loginAbortRef.current?.abort();
    loginAbortRef.current = null;
    modeSwitchAbortRef.current?.abort();
    modeSwitchAbortRef.current = null;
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
    setRevokeError(null);
    setAuthBanner('已清除内存 Bearer 会话令牌，当前状态：UNAUTHENTICATED。');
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
    const revokeGen = originGenRef.current;
    const revokeOrigin = currentOriginRef.current;
    const revokeOpId = ++revokeOpRef.current;
    setRevokePending(true);
    setRevokeError(null);

    try {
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
          originGenRef.current += 1;
          channelGenRef.current += 1;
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

      // P1-01: C01 revocation MUST immediately invalidate and wipe in-memory Bearer token,
      // sessionId, authenticated state, and any in-flight login/channel switches.
      originGenRef.current += 1;
      channelGenRef.current += 1;
      loginAbortRef.current?.abort();
      loginAbortRef.current = null;
      modeSwitchAbortRef.current?.abort();
      modeSwitchAbortRef.current = null;
      setLoginPending(false);
      setSwitchingChannel(false);
      setPendingMode(null);
      setLoginPasscode('');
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
      setAuthBanner(
        `控制面撤权已落盘（P${result.nextPolicyEpoch} / E${result.newControlEpoch}，command=${result.commandId}），旧会话与内存 Bearer 令牌已清零，请重新认证。`,
      );
    } finally {
      if (revokeOpRef.current === revokeOpId) {
        setRevokePending(false);
      }
    }
  };

  const handleConfirmExecutionMode = async () => {
    if (!pendingMode) return;
    const previousMode = executionMode;
    const targetMode = pendingMode;
    const targetOrigin = currentOriginRef.current;
    const switchGen = ++channelGenRef.current;
    modeSwitchAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    modeSwitchAbortRef.current = abortCtrl;
    setSwitchingChannel(true);
    setRevokeError(null);

    try {
      const isControlPlaneAuthenticated =
        sessionState.status === 'AUTHENTICATED' &&
        Boolean(sessionState.sessionToken) &&
        sessionState.origin === targetOrigin;

      // P1-02: Zero-Split-Brain Gate — BEFORE touching Wave 0 authoritative session,
      // require BOTH local Plane 1 runtime connectivity AND side-effect-free formal executor readiness!
      if (targetMode !== 'byos_internal_self_use') {
        if (!plane1Bootstrap) {
          if (channelGenRef.current === switchGen) {
            setRevokeError(
              `拒绝切换至 ${targetMode}：本地 Plane 1 运行时未连通，无法核验正式执行器就绪态；未改动控制面会话，继续保持 54 字 BYOS 自用模式。`,
            );
            setPendingMode(null);
          }
          return;
        }

        if (!isControlPlaneAuthenticated) {
          if (channelGenRef.current === switchGen) {
            setRevokeError(
              `拒绝切换至 ${targetMode}：须先完成控制面认证并确认正式执行器就绪，当前保持 ${previousMode}（54 字 BYOS 自用提示不变）。`,
            );
            setPendingMode(null);
          }
          return;
        }

        // Side-effect-free read-only readiness probe BEFORE mutating Wave 0!
        let readinessReady = false;
        let readinessError = `本地运行时正式执行器（${targetMode}）尚未就绪，已拒绝切换且未改动控制面会话，当前保持 ${previousMode}。`;
        try {
          let probeRes = await fetch(
            `${plane1Bootstrap.api_base_url}/api/plane1/execution-mode`,
            {
              method: 'GET',
              headers: {
                Accept: 'application/json',
                'x-opcorbit-session-token': plane1Bootstrap.session_token,
              },
              signal: abortCtrl.signal,
            },
          );
          if (probeRes.status === 404) {
            probeRes = await fetch(
              `${plane1Bootstrap.api_base_url}/api/plane1/health`,
              {
                method: 'GET',
                headers: {
                  Accept: 'application/json',
                  'x-opcorbit-session-token': plane1Bootstrap.session_token,
                },
                signal: abortCtrl.signal,
              },
            );
          }
          if (channelGenRef.current !== switchGen) return;
          if (probeRes.ok) {
            const probeJson = (await probeRes.json()) as {
              formalExecutorReady?: { byok?: boolean; n1x_vllm?: boolean };
            };
            readinessReady =
              probeJson.formalExecutorReady?.[targetMode] === true;
          } else {
            readinessError = `无法核验本地运行时就绪状态（HTTP ${probeRes.status}），已拒绝切换且未改动控制面会话，当前保持 ${previousMode}。`;
          }
        } catch {
          if (channelGenRef.current !== switchGen) return;
          readinessError = `本地运行时就绪探测中断，已拒绝切换且未改动控制面会话，当前保持 ${previousMode}。`;
        }

        if (!readinessReady) {
          if (channelGenRef.current === switchGen) {
            setRevokeError(readinessError);
            setPendingMode(null);
          }
          return;
        }
      }

      // Step 1: Authoritative Wave 0 control plane channel switch (when authenticated)
      let wave0Switched = false;
      if (isControlPlaneAuthenticated && sessionState.sessionToken) {
        const result = await switchDesktopExecutionMode({
          serverUrl: targetOrigin,
          sessionToken: sessionState.sessionToken,
          sessionOrigin: sessionState.origin,
          executionMode: targetMode,
          policyEpoch: sessionPolicyEpoch,
          abortSignal: abortCtrl.signal,
        });
        if (channelGenRef.current !== switchGen) return;
        if (!result.ok) {
          if (result.clearClientCache || result.status === 401) {
            invalidateControlPlaneSession(result.message);
          }
          setRevokeError(
            `切换运行路径被控制面拒绝（保持 ${previousMode}）：${result.message}`,
          );
          setPendingMode(null);
          return;
        }
        wave0Switched = true;
      }

      // Step 2: Local Plane 1 runtime commit — if this fails/times out after Wave 0 switched,
      // freeze sending, attempt deterministic Wave 0 compensation back to previousMode, and if
      // consistency cannot be restored, wipe session fail-closed (ZERO split-brain!).
      if (plane1Bootstrap) {
        let localCommitted = false;
        let localErrorMsg = `本地运行时拒绝切换至 ${targetMode}，当前保持 ${previousMode}。`;
        try {
          const res = await fetch(
            `${plane1Bootstrap.api_base_url}/api/plane1/execution-mode`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-opcorbit-session-token': plane1Bootstrap.session_token,
              },
              body: JSON.stringify({ executionMode: targetMode }),
              signal: abortCtrl.signal,
            },
          );
          if (channelGenRef.current !== switchGen) return;
          let data: { ok?: boolean; executionMode?: ExecutionMode; message?: string } = {};
          try {
            data = (await res.json()) as typeof data;
          } catch {
            data = {};
          }
          if (res.ok && data.executionMode === targetMode) {
            localCommitted = true;
          } else {
            localErrorMsg =
              data.message ??
              `本地运行时拒绝切换至 ${targetMode}（HTTP ${res.status}），当前保持 ${previousMode}。`;
          }
        } catch {
          if (channelGenRef.current !== switchGen) return;
          localErrorMsg = `本地运行时切换 ${targetMode} 超时或中断，正在核验两端一致性。`;
        }

        if (!localCommitted) {
          if (wave0Switched && sessionState.sessionToken) {
            setChannelSplitLockReason(
              '两端运行路径状态不一致，已冻结消息发送并尝试回滚控制面会话…',
            );
            let compensated = false;
            try {
              const rollbackRes = await switchDesktopExecutionMode({
                serverUrl: targetOrigin,
                sessionToken: sessionState.sessionToken,
                sessionOrigin: sessionState.origin,
                executionMode: previousMode,
                policyEpoch: sessionPolicyEpoch,
                abortSignal: abortCtrl.signal,
              });
              compensated = rollbackRes.ok;
            } catch {
              compensated = false;
            }
            if (channelGenRef.current !== switchGen) return;
            if (!compensated) {
              invalidateControlPlaneSession(
                `${localErrorMsg} 控制面回滚失败，已按 Fail-Closed 清空会话并要求重新认证。`,
              );
              setChannelSplitLockReason(
                '控制面与本地运行时模式不一致且回滚失败，已清空会话并锁定发送，请重新登录。',
              );
              setRevokeError(
                `${localErrorMsg} 控制面回滚失败，已清空会话并冻结发送，请重新登录。`,
              );
              setPendingMode(null);
              return;
            }
            setChannelSplitLockReason(null);
            setRevokeError(
              `${localErrorMsg} 已同步将控制面会话回滚至 ${previousMode}，保持两端一致。`,
            );
            setPendingMode(null);
            return;
          }
          setRevokeError(localErrorMsg);
          setPendingMode(null);
          return;
        }
      } else if (!isControlPlaneAuthenticated) {
        if (channelGenRef.current === switchGen) {
          setRevokeError(
            '切换运行路径失败：本地运行时与控制面均未连通，保持原路径不变。',
          );
          setPendingMode(null);
        }
        return;
      }

      if (channelGenRef.current === switchGen) {
        setChannelSplitLockReason(null);
        setExecutionMode(targetMode);
        setPendingMode(null);
        setAuthBanner(`运行路径已切换并完成权威核验：${targetMode}。`);
      }
    } catch {
      if (channelGenRef.current === switchGen) {
        setRevokeError('切换运行路径请求中断，保持原路径不变。');
        setPendingMode(null);
      }
    } finally {
      if (modeSwitchAbortRef.current === abortCtrl) {
        modeSwitchAbortRef.current = null;
      }
      if (channelGenRef.current === switchGen) {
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

  const bootstrapConfig = useMemo<Plane1HostBootstrapConfig | null>(() => {
    if (!plane1Bootstrap) return null;
    const initialMode: ExecutionMode =
      plane1Bootstrap.execution_mode === 'byok' ||
      plane1Bootstrap.execution_mode === 'n1x_vllm'
        ? plane1Bootstrap.execution_mode
        : 'byos_internal_self_use';
    return {
      apiBaseUrl: plane1Bootstrap.api_base_url,
      executionMode: initialMode,
      initialBotId: null,
      initialWorktreeId: null,
      initialBrowserSessionId: 'cockpit-browser-main',
      initialBrowserTargetUrl: plane1Bootstrap.browser_target_url,
    };
  }, [plane1Bootstrap]);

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

  const cycleTheme = () => {
    setThemePreference((prev) => cycleThemePreference(prev, resolvedTheme));
  };

  const ThemeIcon =
    themePreference === 'system'
      ? Monitor
      : resolvedTheme === 'dark'
        ? Moon
        : Sun;

  return (
    <div
      className="desktop-app-frame"
      data-testid="desktop-app-frame"
      data-theme-resolved={resolvedTheme}
    >
      {/* R0-04b: Independent Non-Scrolling Outer 54-Char BYOS Governance Top Bar */}
      <div
        className="top-governance-bar"
        data-testid="byos-persistent-top-bar"
      >
        <InternalSelfUseBanner
          executionMode={executionMode}
          pendingMode={pendingMode}
          switching={switchingChannel}
          onRequestModeChange={(next) => {
            if (next !== executionMode) {
              setPendingMode(next);
            }
          }}
          onConfirmModeChange={() => void handleConfirmExecutionMode()}
          onCancelModeChange={() => setPendingMode(null)}
        />
      </div>

      {/* P1-03: Dedicated Workspace Container strictly below top-governance-bar */}
      <div
        className="desktop-workspace-area"
        data-testid="desktop-workspace-area"
      >
        {/* Ultra-Compact Desktop Governance & Guardrail Utility Strip (always visible, outside any collapsible tree) */}
        <header
          className="desktop-cockpit-topbar"
          data-testid="desktop-governance-topbar"
        >
        <div className="h wrap" style={{ gap: 8 }}>
          <span className="brand" style={{ fontSize: 13 }}>
            OpcOrbit Desktop · Plane 1
          </span>
          <span
            className={`chip ${plane1Bootstrap && !cockpitHydrationError ? 'tone-good' : 'tone-warn'}`}
            data-testid="desktop-runtime-status-chip"
          >
            {plane1Bootstrap && !cockpitHydrationError ? (
              <Wifi size={12} aria-hidden="true" />
            ) : (
              <WifiOff size={12} aria-hidden="true" />
            )}
            <span>
              {plane1Bootstrap
                ? `本地运行时 ${plane1Bootstrap.api_base_url}`
                : plane1Loading
                  ? '正在拉起 127.0.0.1:0 运行时…'
                  : '本地运行时未连通'}
            </span>
          </span>
          <span className="chip" data-testid="desktop-host-mode-chip">
            {isTauriRuntime() ? 'Tauri 2 原生宿主' : '浏览器预览宿主'}
          </span>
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

          <button
            type="button"
            className="btn ghost"
            aria-label="快捷会话认证入口"
            onClick={openReloginModal}
            data-testid="rail-auth-trigger"
            style={{ padding: '5px 8px' }}
          >
            <KeyRound size={12} aria-hidden="true" />
          </button>

          {sessionState.status === 'AUTHENTICATED' ? (
            <button
              type="button"
              className="btn"
              onClick={() => void handleDesktopSignOut()}
              data-testid="desktop-signout-btn"
            >
              <LogOut size={13} aria-hidden="true" />
              <span>登出</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              onClick={openReloginModal}
              data-testid="strip-relogin-trigger"
            >
              <span>重新认证</span>
            </button>
          )}

          <button
            type="button"
            className="btn danger"
            disabled={revokePending}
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
      </header>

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
          {bootstrapConfig && plane1Bootstrap ? (
            <Plane1ThinHostApp
              key={`${plane1Bootstrap.api_base_url}:${plane1RetryNonce}`}
              config={bootstrapConfig}
              sessionToken={plane1Bootstrap.session_token}
              requestHumanConfirmToken={requestHumanConfirmToken}
              showTopBanner={false}
              theme={resolvedTheme}
              onThemeChange={setThemePreference}
              extraPaletteCommands={extraPaletteCommands}
              composerDisabled={
                switchingChannel || Boolean(channelSplitLockReason)
              }
              composerBlockedReason={
                channelSplitLockReason ??
                (switchingChannel
                  ? '正在核验运行路径切换授权，已暂时冻结消息发送。'
                  : null)
              }
              onExecutionModeObserved={setExecutionMode}
              onHydrationError={setCockpitHydrationError}
            />
          ) : (
            <div
              className="desktop-plane1-empty-state"
              data-testid="desktop-plane1-offline-state"
            >
              <div className="tile" style={{ maxWidth: 560, width: '100%' }}>
                <div className="h" style={{ marginBottom: 8 }}>
                  <ShieldAlert size={18} aria-hidden="true" />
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
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setPlane1RetryNonce((n) => n + 1)}
                    data-testid="desktop-retry-bootstrap-btn"
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>重新拉起本地运行时</span>
                  </button>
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

        {switchingChannel && (
          <div
            className="desktop-freeze-overlay"
            role="status"
            aria-live="assertive"
            data-testid="channel-switch-freeze-overlay"
          >
            <div className="tile" style={{ padding: '12px 18px' }}>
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
                    disabled={loginPending}
                  >
                    {loginPending ? '认证中…' : '签名认证'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
