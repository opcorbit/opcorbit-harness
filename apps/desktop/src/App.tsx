import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bot,
  Command,
  FileCheck2,
  FileSearch,
  FolderKanban,
  Home,
  Inbox,
  KeyRound,
  LogOut,
  Maximize2,
  Minimize2,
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
import {
  INITIAL_INBOX_ITEMS,
  INITIAL_WORKBOARD_RUNS,
  SYNTHETIC_TENANT,
  type ExecutionMode,
  type WorkboardRunItem,
  type WorkspaceSection,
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
  isTauriRuntime,
  probeBackendHealth,
  validateBackendUrl,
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
import { AssistantPane } from './components/AssistantPane';
import { CommandPaletteModal, type CommandPaletteItem } from './components/CommandPaletteModal';
import { F04ArtifactPanel } from './components/F04ArtifactPanel';
import { F05CapabilitiesPanel } from './components/F05CapabilitiesPanel';
import { InboxPane } from './components/InboxPane';
import { InternalSelfUseBanner } from './components/InternalSelfUseBanner';
import { OpportunityPane } from './components/OpportunityPane';
import { TodayPane } from './components/TodayPane';
import { WorkboardPane } from './components/WorkboardPane';

const NAV_ITEMS: Array<{
  id: WorkspaceSection;
  railLabel: string;
  label: string;
  tag: string;
  shortcut: string;
  hint: string;
  icon: typeof Home;
}> = [
  {
    id: 'today',
    railLabel: '今日',
    label: '今日工作台',
    tag: 'US-002/003/070',
    shortcut: '⌘1',
    hint: '授权范围搜索与待处理事项',
    icon: Home,
  },
  {
    id: 'opportunity',
    railLabel: '03商机',
    label: '03 商机查证',
    tag: 'opp_alpha_001',
    shortcut: '⌘2',
    hint: '事实、冲突、缺口、下一步与 03→04 许可',
    icon: FileSearch,
  },
  {
    id: 'assignment',
    railLabel: '主助手',
    label: '主助手对话',
    tag: 'R0 Chat',
    shortcut: '⌘3',
    hint: '中文多轮对话与证据引用交接',
    icon: Bot,
  },
  {
    id: 'workboard',
    railLabel: '工作项',
    label: '工作项 S1',
    tag: 'S1 + C01',
    shortcut: '⌘4',
    hint: '单活跃工作图与独立控制面撤权',
    icon: FolderKanban,
  },
  {
    id: 'inbox',
    railLabel: '收件箱',
    label: '收件箱',
    tag: 'G05 投影',
    shortcut: '⌘5',
    hint: '仅授权可见投影（零隐藏依赖泄漏）',
    icon: Inbox,
  },
  {
    id: 'f04',
    railLabel: 'F04核验',
    label: 'F04 交付核验',
    tag: 'SHA-256',
    shortcut: '⌘6',
    hint: '中文 IME、文件预览、受控保存、关闭重开与旧稿拒绝',
    icon: FileCheck2,
  },
  {
    id: 'f05',
    railLabel: 'F05权限',
    label: 'F05 能力审计',
    tag: '最小权限',
    shortcut: '⌘7',
    hint: 'Tauri 2 最小窗口/命令白名单、CSP 与负向安全探针',
    icon: ShieldCheck,
  },
];

const PALETTE_ITEMS: CommandPaletteItem[] = NAV_ITEMS.map((item) => ({
  id: item.id,
  label: item.label,
  shortcut: item.shortcut,
  hint: item.hint,
}));

function parseHashRoute(): {
  section: WorkspaceSection;
  autoRunF04: boolean;
  autoRunF05: boolean;
} {
  if (typeof window === 'undefined') {
    return { section: 'today', autoRunF04: false, autoRunF05: false };
  }
  const hash = window.location.hash.replace(/^#/, '');
  if (hash === 'f04-verify') {
    return { section: 'f04', autoRunF04: true, autoRunF05: false };
  }
  if (hash === 'f05-audit') {
    return { section: 'f05', autoRunF04: false, autoRunF05: true };
  }
  if (
    hash === 'today' ||
    hash === 'opportunity' ||
    hash === 'assignment' ||
    hash === 'workboard' ||
    hash === 'inbox' ||
    hash === 'f04' ||
    hash === 'f05'
  ) {
    return { section: hash, autoRunF04: false, autoRunF05: false };
  }
  return { section: 'today', autoRunF04: false, autoRunF05: false };
}

export function App() {
  const initialRoute = parseHashRoute();
  const [activeSection, setActiveSection] = useState<WorkspaceSection>(initialRoute.section);
  const [autoRunF04, setAutoRunF04] = useState(initialRoute.autoRunF04);
  const [autoRunF05, setAutoRunF05] = useState(initialRoute.autoRunF05);
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('byos_internal_self_use');
  const [pendingMode, setPendingMode] = useState<ExecutionMode | null>(null);
  const [switchingChannel, setSwitchingChannel] = useState<boolean>(false);
  const [channelGen, setChannelGen] = useState<number>(1);
  const [confirmedModeSwitch, setConfirmedModeSwitch] = useState<{
    mode: ExecutionMode;
    seq: number;
  } | null>(null);
  const [themePreference, setThemePreference] = useState<ThemePreference>('system');
  const [systemDark, setSystemDark] = useState<boolean>(() => detectSystemDarkMode());
  const resolvedTheme = resolveEffectiveTheme(themePreference, systemDark);
  const [focusMode, setFocusMode] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [reloginModalOpen, setReloginModalOpen] = useState(false);
  const [lastFocusRestored, setLastFocusRestored] = useState<string | null>(null);

  const [backendUrl, setBackendUrl] = useState<string>(ALLOWED_BACKEND_PRESETS[0].url);
  const [backendStatus, setBackendStatus] = useState<{
    reachable: boolean;
    statusText: string;
    checkedAt: string;
  }>({
    reachable: false,
    statusText: '正在探测主应用健康状态…',
    checkedAt: '--:--:--',
  });
  const [backendError, setBackendError] = useState<string | null>(null);

  const [policyEpoch, setPolicyEpoch] = useState(2);
  const [sessionPolicyEpoch, setSessionPolicyEpoch] = useState(1);
  const [releaseEpoch, setReleaseEpoch] = useState(2);
  const [revokedCleared, setRevokedCleared] = useState(false);
  const [workboardRuns, setWorkboardRuns] = useState<WorkboardRunItem[]>(INITIAL_WORKBOARD_RUNS);
  const [revocationLog, setRevocationLog] = useState<string[]>([]);
  const [revokePending, setRevokePending] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [f04StatusSummary, setF04StatusSummary] = useState('待执行磁盘保存与 SHA-256 核验');

  // P1-2 + P1-13: In-memory only signed session state + monotonic sessionGen for origin/actor isolation
  const [sessionState, setSessionState] = useState<DesktopSessionState>(() =>
    createInitialDesktopSessionState('byos_internal_self_use', 2, 2),
  );
  const [sessionGen, setSessionGen] = useState<number>(1);
  const [loginActorId, setLoginActorId] = useState<string>(SYNTHETIC_TENANT.actorId);
  const [loginPasscode, setLoginPasscode] = useState<string>('');
  const [loginPending, setLoginPending] = useState(false);
  const [authBanner, setAuthBanner] = useState<string | null>(null);

  const focusRestoreRef = useRef<HTMLElement | null>(null);
  const reloginReturnFocusRef = useRef<HTMLElement | null>(null);
  const loginPasscodeInputRef = useRef<HTMLInputElement | null>(null);
  const modalPasscodeInputRef = useRef<HTMLInputElement | null>(null);
  // P0-5 + D12: Synchronous origin/generation fence, independent revokeOpRef & AbortControllers
  const originGenRef = useRef<number>(1);
  const currentOriginRef = useRef<string>(ALLOWED_BACKEND_PRESETS[0].url);
  const channelGenRef = useRef<number>(1);
  const switchSeqRef = useRef<number>(0);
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

  const openReloginModal = useCallback(() => {
    if (typeof document !== 'undefined') {
      reloginReturnFocusRef.current = document.activeElement as HTMLElement | null;
    }
    setReloginModalOpen(true);
    window.setTimeout(() => {
      modalPasscodeInputRef.current?.focus();
    }, 0);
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

  useEffect(() => {
    const onHashChange = () => {
      const next = parseHashRoute();
      setActiveSection(next.section);
      if (next.autoRunF04) setAutoRunF04(true);
      if (next.autoRunF05) setAutoRunF05(true);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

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
      // P0-5: Only pass Bearer token if it was issued for this exact origin!
      const safeToken =
        token && tokenOrigin === probeOrigin ? token : null;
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
    void checkBackend(backendUrl, sessionState.sessionToken, sessionState.origin);
  }, [backendUrl, checkBackend, sessionState.sessionToken, sessionState.origin]);

  const toggleFocusMode = useCallback(() => {
    setFocusMode((prev) => {
      if (!prev) {
        focusRestoreRef.current = document.activeElement as HTMLElement | null;
        return true;
      }
      const target = focusRestoreRef.current;
      if (target && typeof target.focus === 'function') {
        const label =
          target.getAttribute('aria-label') || target.textContent?.trim() || '专注视图按钮';
        setLastFocusRestored(`退出专注模式 -> 恢复至「${label}」`);
        window.setTimeout(() => target.focus(), 0);
      }
      focusRestoreRef.current = null;
      return false;
    });
  }, []);

  // Global keyboard shortcuts (Cmd+K, Esc, Cmd+1..7)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && /^[1-7]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        const nav = NAV_ITEMS[idx];
        if (nav) {
          e.preventDefault();
          setActiveSection(nav.id);
        }
        return;
      }
      if (e.key === 'Escape' && focusMode && !paletteOpen && !reloginModalOpen) {
        e.preventDefault();
        toggleFocusMode();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [focusMode, paletteOpen, reloginModalOpen, toggleFocusMode]);

  // P1-2 + P0-5: Real credential sign-in calling POST <serverUrl>/api/v1/session bound to currentOrigin + originGenRef
  const handleDesktopSignIn = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const targetUrlCheck = validateBackendUrl(backendUrl);
    if (!targetUrlCheck.ok) {
      setAuthBanner(targetUrlCheck.reason);
      return;
    }
    const targetOrigin = targetUrlCheck.normalized;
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

      // P0-5: Discard late login response if user switched backend origin or invalidated session mid-flight!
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
      setSessionGen((g) => g + 1);
      setPolicyEpoch(result.session.policyEpoch);
      setSessionPolicyEpoch(result.session.policyEpoch);
      setReleaseEpoch(result.session.controlEpoch);
      setExecutionMode(result.session.executionMode);
      setRevokedCleared(false);
      setWorkboardRuns(
        INITIAL_WORKBOARD_RUNS.map((r) => ({
          ...r,
          policyEpoch: result.session.policyEpoch,
        })),
      );
      setLoginPasscode('');
      setReloginModalOpen(false);
      setAuthBanner(
        `已通过 POST /api/v1/session 完成服务端签名认证（${result.session.actor?.actorId ?? loginActorId}），Bearer 会话令牌仅驻留内存且严格绑定源 ${result.session.origin}。`,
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
    originGenRef.current += 1;
    revokeOpRef.current += 1;
    loginAbortRef.current?.abort();
    loginAbortRef.current = null;
    setLoginPending(false);
    setRevokePending(false);
    setSessionState(
      createInitialDesktopSessionState(
        executionMode,
        currentSessionPolicyEpoch,
        releaseEpoch,
      ),
    );
    setSessionGen((g) => g + 1);
    setRevokeError(null);
    setAuthBanner('已清除内存 Bearer 会话令牌，当前状态：UNAUTHENTICATED。');
    if (token && tokenOrigin === backendUrl) {
      await signOutDesktopSession({
        serverUrl: backendUrl,
        sessionToken: token,
        sessionOrigin: tokenOrigin,
        policyEpoch: currentSessionPolicyEpoch,
      });
    }
  };

  // P0-A + D12: Real POST <serverUrl>/control/v1/revoke with independent revokeOpRef so revokePending ALWAYS resets!
  const handleRevokeClearAll = async () => {
    const revokeGen = originGenRef.current;
    const revokeOrigin = currentOriginRef.current;
    const revokeOpId = ++revokeOpRef.current;
    setRevokePending(true);
    setRevokeError(null);

    try {
      const result = await executeControlPlaneRevoke({
        serverUrl: backendUrl,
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
        // Fail-closed: surface honest alert and NEVER log a fake local revoke success!
        setRevokeError(`${result.errorAlert}（${result.detail}）`);
        if (result.clearClientCache) {
          originGenRef.current += 1;
          setSessionState((prev) => ({
            ...prev,
            status: 'UNAUTHENTICATED',
            sessionToken: null,
            origin: null,
            sessionId: null,
            errorMessage: result.detail,
          }));
          setSessionGen((g) => g + 1);
        }
        return;
      }

      const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      setPolicyEpoch(result.nextPolicyEpoch);
      setReleaseEpoch(result.nextReleaseEpoch);
      setRevokedCleared(true);
      setWorkboardRuns((prev) =>
        prev.map((r) =>
          r.status === 'running'
            ? { ...r, status: 'revoked', policyEpoch: result.nextPolicyEpoch }
            : r,
        ),
      );
      setRevocationLog((prev) => [
        `[${ts}] HTTP ${result.status} C01 POST /control/v1/revoke 权威受理 (cmd=${result.commandId}) -> controlEpoch=${result.newControlEpoch}, policyEpoch=${result.nextPolicyEpoch}, releaseEpoch=${result.nextReleaseEpoch}${
          result.localEffectLatencyMs !== null
            ? `, latency=${result.localEffectLatencyMs}ms`
            : ''
        }`,
        ...prev,
      ]);
      // Wipe in-memory token after revocation so re-entry requires real re-authentication.
      originGenRef.current += 1;
      setSessionState((prev) => ({
        ...prev,
        status: 'UNAUTHENTICATED',
        sessionToken: null,
        origin: null,
        sessionId: null,
        policyEpoch: sessionPolicyEpoch,
        controlEpoch: result.newControlEpoch,
        errorMessage: '会话已由控制面撤权，请重新凭服务端凭证登录。',
      }));
      setSessionGen((g) => g + 1);
    } finally {
      // D12: Always clear revokePending for the active revoke operation (even though originGenRef bumped on success!)
      if (revokeOpRef.current === revokeOpId) {
        setRevokePending(false);
      }
    }
  };

  const handleBackendUrlChange = (nextUrl: string) => {
    // P0-5 + P1-13 + D12 + E04: Synchronously bump originGenRef/revokeOpRef, abort any in-flight login/probe, wipe old origin Bearer token AND passcode input!
    originGenRef.current += 1;
    revokeOpRef.current += 1;
    currentOriginRef.current = nextUrl;
    loginAbortRef.current?.abort();
    loginAbortRef.current = null;
    healthAbortRef.current?.abort();
    healthAbortRef.current = null;
    setLoginPending(false);
    setRevokePending(false);
    setLoginPasscode('');
    setBackendUrl(nextUrl);
    setSessionState(
      createInitialDesktopSessionState(
        executionMode,
        sessionPolicyEpoch,
        releaseEpoch,
      ),
    );
    setSessionGen((g) => g + 1);
    setRevokeError(null);
    setAuthBanner('已切换主服务地址，旧服务令牌、在途登录与会话缓存已清除；请在新服务完成凭证登录。');
  };

  const isSidebarLoginVisible = (): boolean => {
    const input = loginPasscodeInputRef.current;
    if (!input || !input.isConnected || typeof window === 'undefined') {
      return false;
    }
    let node: HTMLElement | null = input;
    while (node) {
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
      }
      node = node.parentElement;
    }
    return true;
  };

  const focusReloginEntry = () => {
    const viewportWidth =
      typeof window !== 'undefined' ? window.innerWidth : 1280;
    const useModal = shouldUseReloginModalForFocus({
      viewportWidth,
      focusMode,
      sidebarInputVisible: isSidebarLoginVisible(),
    });
    if (useModal) {
      openReloginModal();
      return;
    }
    loginPasscodeInputRef.current?.focus();
  };

  const handleRestoreSession = () => {
    setRevokeError(null);
    if (sessionState.status !== 'AUTHENTICATED' || !sessionState.sessionToken) {
      setAuthBanner('撤权后须通过「服务端真实登录」重新验证口令获取新签名 Bearer 令牌。');
      focusReloginEntry();
      return;
    }
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    setRevokedCleared(false);
    setWorkboardRuns(
      INITIAL_WORKBOARD_RUNS.map((r) => ({ ...r, policyEpoch })),
    );
    setRevocationLog((prev) => [
      `[${ts}] 已凭新签名会话令牌按权威纪元 policyEpoch=${policyEpoch} / releaseEpoch=${releaseEpoch} 恢复受控视图`,
      ...prev,
    ]);
  };

  const handleAuthInvalidated = useCallback(
    (reason: string) => {
      originGenRef.current += 1;
      channelGenRef.current += 1;
      setChannelGen(channelGenRef.current);
      setPendingMode(null);
      setSwitchingChannel(false);
      setConfirmedModeSwitch(null);
      setSessionState(
        createInitialDesktopSessionState(
          executionMode,
          sessionPolicyEpoch,
          releaseEpoch,
        ),
      );
      setSessionGen((g) => g + 1);
      setAuthBanner(`会话认证已失效，已清空旧身份缓存：${reason}`);
    },
    [executionMode, sessionPolicyEpoch, releaseEpoch],
  );

  const currentMeta = NAV_ITEMS.find((i) => i.id === activeSection) ?? NAV_ITEMS[0]!;
  const themeButtonLabel =
    themePreference === 'system'
      ? `外观跟随系统（当前${resolvedTheme === 'dark' ? '深色' : '浅色'}），点击切换手动外观`
      : themePreference === 'dark'
        ? '当前深色外观，点击切换浅色外观'
        : '当前浅色外观，点击恢复跟随系统';

  return (
    <div className="desktop-app-frame" data-testid="desktop-app-frame">
      {/* R0-04b: Independent outer non-scrolling, non-collapsible top governance bar */}
      <div
        className="top-governance-bar"
        data-testid="byos-persistent-top-bar"
        role="region"
        aria-label="运行路径与内部自用模式常驻顶栏"
      >
        <InternalSelfUseBanner
          executionMode={executionMode}
          pendingMode={pendingMode}
          switching={switchingChannel}
          onRequestModeChange={(nextMode) => {
            if (switchingChannel) return;
            if (nextMode === executionMode) {
              setPendingMode(null);
              return;
            }
            setPendingMode(nextMode);
          }}
          onCancelModeChange={() => {
            if (switchingChannel) return;
            setPendingMode(null);
          }}
          onConfirmModeChange={() => {
            if (!pendingMode || switchingChannel) return;
            const targetMode = pendingMode;
            setPendingMode(null);
            // P0-1: Immediately increment channelGen synchronously BEFORE calling switch API
            // so any in-flight AssistantPane create/preselect/send chain is aborted immediately!
            channelGenRef.current += 1;
            const nextChannelGen = channelGenRef.current;
            setChannelGen(nextChannelGen);
            setConfirmedModeSwitch(null);

            if (
              sessionState.status === 'AUTHENTICATED' &&
              sessionState.sessionToken &&
              sessionState.origin === backendUrl
            ) {
              const switchGen = originGenRef.current;
              const switchOrigin = currentOriginRef.current;
              modeSwitchAbortRef.current?.abort();
              const switchCtrl = new AbortController();
              modeSwitchAbortRef.current = switchCtrl;
              setSwitchingChannel(true);
              void switchDesktopExecutionMode({
                serverUrl: backendUrl,
                sessionToken: sessionState.sessionToken,
                sessionOrigin: sessionState.origin,
                executionMode: targetMode,
                policyEpoch: sessionPolicyEpoch,
                abortSignal: switchCtrl.signal,
              })
                .then((res) => {
                  if (
                    originGenRef.current !== switchGen ||
                    currentOriginRef.current !== switchOrigin ||
                    channelGenRef.current !== nextChannelGen
                  ) {
                    return;
                  }
                  if (res.ok) {
                    switchSeqRef.current += 1;
                    setConfirmedModeSwitch({
                      mode: targetMode,
                      seq: switchSeqRef.current,
                    });
                    setExecutionMode(targetMode);
                    setAuthBanner(`已通过服务端 Bearer 再授权切换至运行路径：${targetMode}`);
                  } else {
                    setAuthBanner(`运行路径再授权切换被服务端拒绝（HTTP ${res.status}）：${res.message}`);
                    if (res.clearClientCache) {
                      originGenRef.current += 1;
                      setSessionState((prev) => ({
                        ...prev,
                        status: 'UNAUTHENTICATED',
                        sessionToken: null,
                        origin: null,
                        sessionId: null,
                      }));
                      setSessionGen((g) => g + 1);
                    }
                  }
                })
                .finally(() => {
                  if (channelGenRef.current === nextChannelGen) {
                    setSwitchingChannel(false);
                  }
                });
              return;
            }
            setAuthBanner('未完成服务端凭证登录（缺少签名 Bearer 令牌），仅记录本地视图预览路径，服务端受控写操作保持阻断。');
            setExecutionMode(targetMode);
          }}
        />
      </div>

      <div className={`orbit-shell${focusMode ? ' focus-mode' : ''}`}>
        {/* Pane 1: Left Icon Rail (64px) */}
        <nav className="rail" aria-label="主导航栏">
          <img src="/mark.svg" alt="OpcOrbit" className="logo" style={{ marginBottom: 4 }} />
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = item.id === activeSection;
            return (
              <button
                key={item.id}
                type="button"
                className={`rail-item${active ? ' on' : ''}`}
                aria-current={active ? 'page' : undefined}
                aria-label={item.label}
                onClick={() => setActiveSection(item.id)}
              >
                <Icon size={17} aria-hidden="true" />
                <span>{item.railLabel}</span>
              </button>
            );
          })}

          {/* Item 102 C5: Always-visible auth/re-login entry in rail (remains visible at <= 1120px) */}
          <div className="rail-auth-footer">
            <button
              type="button"
              className={`rail-item${reloginModalOpen ? ' on' : ''}`}
              data-testid="rail-auth-trigger"
              aria-label={
                sessionState.status === 'AUTHENTICATED'
                  ? '查看或切换服务端登录会话'
                  : '打开服务端重新登录弹窗'
              }
              onClick={openReloginModal}
            >
              <KeyRound size={16} aria-hidden="true" />
              <span>{sessionState.status === 'AUTHENTICATED' ? '已登录' : '重登'}</span>
            </button>
          </div>
        </nav>

        {/* Pane 2: Secondary Navigation Tree (208px) */}
        <aside className="tree" aria-label="工作区导航树">
          <div className="brand">
            <span>OpcOrbit Desktop</span>
          </div>

          <small className="section-label">当前企业与授权项目</small>
          <div className="notice soft" style={{ padding: '9px 10px' }}>
            <div style={{ minWidth: 0 }}>
              <strong style={{ display: 'block', fontSize: 12.5 }}>
                {SYNTHETIC_TENANT.displayName}
              </strong>
              <small>{SYNTHETIC_TENANT.activeProjectLabel}</small>
            </div>
          </div>

          <small className="section-label">V6 工作台模块</small>
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = item.id === activeSection;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav${active ? ' on' : ''}`}
                onClick={() => setActiveSection(item.id)}
              >
                <Icon size={14} aria-hidden="true" />
                <span className="cut grow">{item.label}</span>
                <small className="mono" style={{ fontSize: 10.5 }}>
                  {item.shortcut}
                </small>
              </button>
            );
          })}

          <div className="rule" />
          <small className="section-label">主服务连接配置</small>
          <div className="stack" style={{ gap: 6, padding: '0 4px' }}>
            <select
              aria-label="主服务地址预设"
              className="select"
              style={{ fontSize: 11.5, padding: '6px 7px' }}
              value={backendUrl}
              onChange={(e) => handleBackendUrlChange(e.target.value)}
            >
              {ALLOWED_BACKEND_PRESETS.map((preset) => (
                <option key={preset.url} value={preset.url}>
                  {preset.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn"
              style={{ width: '100%', padding: '5px 8px', fontSize: 11.5 }}
              onClick={() =>
                void checkBackend(
                  backendUrl,
                  sessionState.sessionToken,
                  sessionState.origin,
                )
              }
            >
              <RefreshCw size={12} aria-hidden="true" />
              <span>重新探测主服务</span>
            </button>
          </div>

          <div className="rule" />
          <small className="section-label">服务端真实登录 (Bearer)</small>
          <form
            className="stack"
            style={{ gap: 6, padding: '0 4px' }}
            onSubmit={(e) => void handleDesktopSignIn(e)}
          >
            <div className="between" style={{ gap: 4 }}>
              <span
                className={`chip ${
                  sessionState.status === 'AUTHENTICATED'
                    ? 'tone-good'
                    : sessionState.status === 'OFFLINE_UNAUTHENTICATED'
                      ? 'tone-bad'
                      : 'tone-warn'
                }`}
                style={{ fontSize: 10.5, padding: '2px 6px' }}
                data-testid="desktop-auth-status"
              >
                {sessionState.status === 'AUTHENTICATED'
                  ? `已认证 · ${sessionState.actor?.actorId ?? loginActorId}`
                  : sessionState.status}
              </span>
            </div>
            <select
              aria-label="登录身份"
              className="select"
              style={{ fontSize: 11.5, padding: '5px 7px' }}
              value={loginActorId}
              onChange={(e) => setLoginActorId(e.target.value)}
              disabled={loginPending}
            >
              <option value="approver_a">approver_a · 负责人甲</option>
              <option value="reviewer_b">reviewer_b · 复核人乙</option>
              <option value="single_sme_owner">single_sme_owner · 单人老板丁</option>
            </select>
            <input
              ref={loginPasscodeInputRef}
              type="password"
              aria-label="服务端登录口令"
              className="input"
              style={{ fontSize: 11.5, padding: '5px 7px' }}
              placeholder="输入服务端凭证口令…"
              value={loginPasscode}
              onChange={(e) => setLoginPasscode(e.target.value)}
              disabled={loginPending}
              autoComplete="off"
            />
            <div className="h" style={{ gap: 4 }}>
              <button
                type="submit"
                className="btn primary"
                style={{ flex: 1, padding: '5px 8px', fontSize: 11.5 }}
                disabled={loginPending}
              >
                <KeyRound size={12} aria-hidden="true" />
                <span>{loginPending ? '认证中…' : '凭证登录'}</span>
              </button>
              {sessionState.status === 'AUTHENTICATED' && (
                <button
                  type="button"
                  className="btn"
                  style={{ padding: '5px 7px', fontSize: 11.5 }}
                  aria-label="退出登录并清除内存令牌"
                  onClick={() => void handleDesktopSignOut()}
                >
                  <LogOut size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          </form>

          <div style={{ marginTop: 'auto', paddingTop: 12 }}>
            <div className="rule" />
            <small style={{ display: 'block', padding: '0 6px' }}>
              Tauri 2 Native · macOS
              <br />
              <code>{isTauriRuntime() ? 'Native WKWebView + Rust' : 'Vite Web Preview'}</code>
            </small>
          </div>
        </aside>

        {/* Pane 3: Primary Stage */}
        <main className="stage">
          <header className="mast">
            <div className="grow cut">
              <strong>{currentMeta.label}</strong>
              <span style={{ color: 'var(--mut)', marginLeft: 8, fontSize: 12.5 }}>
                {SYNTHETIC_TENANT.activeProjectLabel} · {currentMeta.tag}
              </span>
            </div>

            <div className="h" style={{ gap: 6, flex: 'none' }}>
              {/* Item 102 C5: Always-visible & focusable re-login entry across ALL widths (including <= 1120px & focus-mode) */}
              <button
                type="button"
                className={`btn${sessionState.status !== 'AUTHENTICATED' ? ' primary' : ''}`}
                data-testid="masthead-auth-trigger"
                aria-label={
                  sessionState.status === 'AUTHENTICATED'
                    ? `会话已认证（${sessionState.actor?.actorId ?? loginActorId}），点击管理或重新登录`
                    : '服务端重新登录入口'
                }
                onClick={openReloginModal}
              >
                <KeyRound size={13} aria-hidden="true" />
                <span>
                  {sessionState.status === 'AUTHENTICATED'
                    ? `${sessionState.actor?.actorId ?? loginActorId}`
                    : '服务端重登'}
                </span>
              </button>

              <button
                type="button"
                className="btn"
                aria-label="打开快捷指令面板 Cmd+K"
                onClick={() => setPaletteOpen(true)}
              >
                <Command size={13} aria-hidden="true" />
                <span>快捷跳转</span>
                <code style={{ fontSize: 11 }}>⌘K</code>
              </button>

              {/* Item 102 C6: System dark-mode following (prefers-color-scheme) + manual toggle */}
              <button
                type="button"
                className="btn ghost"
                data-testid="theme-toggle-btn"
                data-theme-preference={themePreference}
                data-resolved-theme={resolvedTheme}
                aria-label={themeButtonLabel}
                title={themeButtonLabel}
                onClick={() =>
                  setThemePreference((prev) =>
                    cycleThemePreference(prev, resolvedTheme),
                  )
                }
              >
                {themePreference === 'system' ? (
                  <Monitor size={15} aria-hidden="true" />
                ) : resolvedTheme === 'dark' ? (
                  <Sun size={15} aria-hidden="true" />
                ) : (
                  <Moon size={15} aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                className="btn ghost"
                aria-pressed={focusMode}
                aria-label={focusMode ? '退出专注视图' : '进入专注视图'}
                onClick={toggleFocusMode}
              >
                {focusMode ? (
                  <>
                    <Minimize2 size={14} aria-hidden="true" />
                    <span>退出专注</span>
                  </>
                ) : (
                  <>
                    <Maximize2 size={14} aria-hidden="true" />
                    <span>专注视图</span>
                  </>
                )}
              </button>
            </div>
          </header>

          {/* Backend Connectivity / Auth / Revoke Fail-Closed Strip */}
          <div className="offline-strip" role="status">
            <div className="h wrap" style={{ gap: 6 }}>
              {backendStatus.reachable ? (
                <Wifi size={13} aria-hidden="true" />
              ) : (
                <WifiOff size={13} aria-hidden="true" />
              )}
              <strong>
                {backendStatus.reachable ? '在线主服务模式' : '主服务离线 · OFFLINE_UNAUTHENTICATED'}
              </strong>
              <span>{backendError ?? backendStatus.statusText}</span>
            </div>
            <div className="h" style={{ gap: 8, flex: 'none' }}>
              <small style={{ color: 'inherit', whiteSpace: 'nowrap' }}>
                认证：{sessionState.status} · 探测 {backendStatus.checkedAt}
              </small>
              {sessionState.status !== 'AUTHENTICATED' && (
                <button
                  type="button"
                  className="btn"
                  data-testid="strip-relogin-trigger"
                  style={{ padding: '2px 8px', fontSize: 11 }}
                  onClick={focusReloginEntry}
                >
                  立即重登
                </button>
              )}
            </div>
          </div>

          {/* Independent scrollable workspace body (strictly inside stage, BELOW outer BYOS top bar) */}
          <div className="stage-scroll" data-testid="desktop-stage-scroll">
            {revokeError && (
              <div
                className="notice bad"
                role="alert"
                data-testid="revoke-error-alert"
                style={{ margin: '10px 24px 0' }}
              >
                <ShieldAlert size={16} aria-hidden="true" style={{ flex: 'none', marginTop: 2 }} />
                <div className="grow">
                  <strong>{revokeError}</strong>
                </div>
                <button
                  type="button"
                  className="btn"
                  style={{ padding: '3px 8px', fontSize: 11.5 }}
                  onClick={() => setRevokeError(null)}
                >
                  关闭
                </button>
              </div>
            )}

            {authBanner && (
              <div
                className={`notice ${
                  sessionState.status === 'AUTHENTICATED' ? 'good' : 'warn'
                }`}
                role="status"
                data-testid="desktop-auth-banner"
                style={{ margin: '10px 24px 0' }}
              >
                <div className="grow">{authBanner}</div>
                <button
                  type="button"
                  className="btn"
                  style={{ padding: '3px 8px', fontSize: 11.5 }}
                  onClick={() => setAuthBanner(null)}
                >
                  知道了
                </button>
              </div>
            )}

            {/* Main Workspace Content */}
            <div className="body">
              <div className="between wrap" style={{ marginBottom: 10 }}>
                <span className="caps">
                  OpcOrbit Native Mac · V6 Quiet v4 · {currentMeta.tag}
                </span>
                <div className="h">
                  <span className="chip tone-info">policyEpoch {policyEpoch}</span>
                  <span className="chip tone-good">releaseEpoch {releaseEpoch}</span>
                </div>
              </div>

              <h1 style={{ marginBottom: 14 }}>{currentMeta.label}</h1>

              {activeSection === 'today' && (
                <TodayPane onNavigate={setActiveSection} revokedCleared={revokedCleared} />
              )}

              {activeSection === 'opportunity' && (
                <OpportunityPane
                  releaseEpoch={releaseEpoch}
                  revokedCleared={revokedCleared}
                  onNavigate={setActiveSection}
                />
              )}

              {activeSection === 'assignment' && (
                <AssistantPane
                  key={`${backendUrl}::${sessionState.actor?.actorId ?? 'anon'}::${sessionGen}`}
                  executionMode={executionMode}
                  channelGen={channelGen}
                  channelSwitchBlocked={pendingMode !== null || switchingChannel}
                  confirmedModeSwitch={confirmedModeSwitch}
                  onConsumeConfirmedModeSwitch={(seq) => {
                    setConfirmedModeSwitch((cur) =>
                      cur && cur.seq === seq ? null : cur,
                    );
                  }}
                  onSyncServerBinding={(binding) => {
                    // P0-2: Sync authoritative server channel (e.g. N1X v3 from recovery GET)
                    // directly into App state WITHOUT fabricating a user reauth confirmation!
                    setPendingMode(null);
                    setConfirmedModeSwitch(null);
                    setExecutionMode(binding.executionMode);
                  }}
                  onRequestModeReauth={(targetMode) => {
                    if (!switchingChannel) {
                      setPendingMode(targetMode);
                    }
                  }}
                  backendReachable={backendStatus.reachable}
                  serverUrl={backendUrl}
                  sessionToken={
                    sessionState.origin === backendUrl
                      ? sessionState.sessionToken
                      : null
                  }
                  sessionOrigin={sessionState.origin}
                  authStatus={
                    sessionState.origin === backendUrl
                      ? sessionState.status
                      : 'UNAUTHENTICATED'
                  }
                  actorId={sessionState.actor?.actorId ?? null}
                  onAuthInvalidated={handleAuthInvalidated}
                />
              )}

              {activeSection === 'workboard' && (
                <WorkboardPane
                  runs={workboardRuns}
                  policyEpoch={policyEpoch}
                  releaseEpoch={releaseEpoch}
                  revocationLog={revocationLog}
                  authStatus={sessionState.status}
                  revokePending={revokePending}
                  revokeError={revokeError}
                  onRevokeActive={handleRevokeClearAll}
                  onRestoreSession={handleRestoreSession}
                />
              )}

              {activeSection === 'inbox' && (
                <InboxPane
                  items={INITIAL_INBOX_ITEMS}
                  revokedCleared={revokedCleared}
                  onNavigate={setActiveSection}
                />
              )}

              {activeSection === 'f04' && (
                <F04ArtifactPanel
                  currentReleaseEpoch={releaseEpoch}
                  policyEpoch={policyEpoch}
                  serverUrl={backendUrl}
                  sessionToken={
                    sessionState.origin === backendUrl
                      ? sessionState.sessionToken
                      : null
                  }
                  sessionOrigin={sessionState.origin}
                  authStatus={
                    sessionState.origin === backendUrl
                      ? sessionState.status
                      : 'UNAUTHENTICATED'
                  }
                  backendReachable={backendStatus.reachable}
                  revokedCleared={revokedCleared}
                  lastFocusRestored={lastFocusRestored}
                  autoRunVerify={autoRunF04}
                  onOpenCommandPalette={() => setPaletteOpen(true)}
                  onVerificationUpdate={setF04StatusSummary}
                  onAuthInvalidated={handleAuthInvalidated}
                  onServerEpochAdvance={(nextEpoch) => {
                    setReleaseEpoch((prev) => Math.max(prev, nextEpoch));
                  }}
                />
              )}

              {activeSection === 'f05' && (
                <F05CapabilitiesPanel
                  currentReleaseEpoch={releaseEpoch}
                  autoRunProbes={autoRunF05}
                />
              )}
            </div>
          </div>

          {/* Sticky Action Dock */}
          <footer className="dock">
            <div className="h wrap">
              {revokedCleared ? (
                <button
                  type="button"
                  className="btn primary"
                  data-testid="dock-restore-session-btn"
                  onClick={handleRestoreSession}
                >
                  重新登录验证并恢复视图
                </button>
              ) : (
                <button
                  type="button"
                  className="btn danger"
                  disabled={revokePending}
                  onClick={() => void handleRevokeClearAll()}
                >
                  {revokePending
                    ? '正在调用 /control/v1/revoke…'
                    : '执行 C01 撤权 (/control/v1/revoke)'}
                </button>
              )}
              <button
                type="button"
                className="btn"
                onClick={() => setActiveSection('f05')}
              >
                <ShieldCheck size={14} aria-hidden="true" />
                <span>F05 能力审计</span>
              </button>
            </div>
            <button
              type="button"
              className="btn primary"
              onClick={() => setActiveSection('f04')}
            >
              <Zap size={14} aria-hidden="true" />
              <span>进入 F04 文件保存与重开核验</span>
            </button>
          </footer>
        </main>

        {/* Pane 4: Right Inspector Pane */}
        <aside className="side" aria-label="运行与安全护栏">
          <div className="mast">运行与安全护栏</div>
          <div className="pad stack" style={{ gap: 10 }}>
            <div>
              <div className="caps" style={{ marginBottom: 6 }}>
                运行时与通道状态
              </div>
              <div className="detail">
                <i>运行路径</i>
                <code className="mono">{executionMode}</code>
              </div>
              <div className="detail">
                <i>主服务</i>
                <span className="cut">{backendUrl}</span>
              </div>
              <div className="detail">
                <i>会话认证</i>
                <span
                  className={`chip ${
                    sessionState.status === 'AUTHENTICATED'
                      ? 'tone-good'
                      : sessionState.status === 'OFFLINE_UNAUTHENTICATED'
                        ? 'tone-bad'
                        : 'tone-warn'
                  }`}
                >
                  {sessionState.status === 'AUTHENTICATED'
                    ? 'Bearer 已签名 (内存)'
                    : sessionState.status}
                </span>
              </div>
              <div className="detail">
                <i>连接状态</i>
                <span className={`chip ${backendStatus.reachable ? 'tone-good' : 'tone-warn'}`}>
                  {backendStatus.reachable ? '在线已连通' : '主服务不可达'}
                </span>
              </div>
              <div className="detail">
                <i>权威纪元</i>
                <code className="mono">
                  policy={policyEpoch} / release={releaseEpoch}
                </code>
              </div>
            </div>

            <div className="rule" />

            <div>
              <div className="caps" style={{ marginBottom: 6 }}>
                F04 / F05 桌面安全状态
              </div>
              <div className="detail">
                <i>F04 核验</i>
                <span>{f04StatusSummary}</span>
              </div>
              <div className="detail">
                <i>F05 权限</i>
                <span className="chip tone-good">0 Shell / 0 无限制 FS</span>
              </div>
              <div className="detail">
                <i>控制面</i>
                <span>/control/v1/revoke (独立端口)</span>
              </div>
              <div className="detail">
                <i>外发拦截</i>
                <span className="chip tone-warn">内部自用禁止对外客户交付</span>
              </div>
            </div>

            <div className="rule" />

            <div className="notice soft" style={{ flexDirection: 'column', gap: 5 }}>
              <strong>快捷键与焦点恢复（US-004）</strong>
              <small>
                • <code>⌘K</code> 打开快捷跳转，<code>Esc</code> 关闭并恢复原控件焦点
              </small>
              <small>
                • <code>⌘1–⌘7</code> 快速切换 7 个核心工作区视图
              </small>
              <small>
                • 切换运行路径必须通过显式再授权对话框确认，严禁静默切换
              </small>
            </div>
          </div>
        </aside>
      </div>

      {/* Item 102 C5: Accessible Re-Login Modal for <= 1120px narrow windows & focus-mode */}
      {reloginModalOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="服务端真实凭证登录 (Bearer)"
          data-testid="relogin-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeReloginModal();
          }}
        >
          <div className="modal-card stack">
            <div className="between">
              <div className="h">
                <KeyRound size={15} aria-hidden="true" />
                <strong>服务端真实登录 / 重新验证会话 (Bearer)</strong>
              </div>
              <button
                type="button"
                className="btn ghost"
                aria-label="关闭服务端登录弹窗"
                onClick={closeReloginModal}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>

            <form
              className="stack"
              style={{ gap: 10 }}
              onSubmit={(e) => void handleDesktopSignIn(e)}
            >
              <div className="stack" style={{ gap: 4 }}>
                <label htmlFor="relogin-modal-backend" style={{ fontSize: 12, fontWeight: 560 }}>
                  主服务地址（切换将立即清空旧源 Bearer 令牌）
                </label>
                <select
                  id="relogin-modal-backend"
                  aria-label="弹窗主服务地址预设"
                  className="select"
                  value={backendUrl}
                  onChange={(e) => handleBackendUrlChange(e.target.value)}
                >
                  {ALLOWED_BACKEND_PRESETS.map((preset) => (
                    <option key={preset.url} value={preset.url}>
                      {preset.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="stack" style={{ gap: 4 }}>
                <label htmlFor="relogin-modal-actor" style={{ fontSize: 12, fontWeight: 560 }}>
                  登录身份
                </label>
                <select
                  id="relogin-modal-actor"
                  aria-label="弹窗登录身份"
                  className="select"
                  value={loginActorId}
                  onChange={(e) => setLoginActorId(e.target.value)}
                  disabled={loginPending}
                >
                  <option value="approver_a">approver_a · 负责人甲</option>
                  <option value="reviewer_b">reviewer_b · 复核人乙</option>
                  <option value="single_sme_owner">single_sme_owner · 单人老板丁</option>
                </select>
              </div>

              <div className="stack" style={{ gap: 4 }}>
                <label htmlFor="relogin-modal-passcode" style={{ fontSize: 12, fontWeight: 560 }}>
                  服务端凭证口令
                </label>
                <input
                  id="relogin-modal-passcode"
                  ref={modalPasscodeInputRef}
                  data-testid="relogin-modal-passcode-input"
                  type="password"
                  aria-label="弹窗服务端登录口令"
                  className="input"
                  placeholder="输入服务端凭证口令…"
                  value={loginPasscode}
                  onChange={(e) => setLoginPasscode(e.target.value)}
                  disabled={loginPending}
                  autoComplete="off"
                />
              </div>

              <div className="between wrap" style={{ gap: 8 }}>
                <span
                  className={`chip ${
                    sessionState.status === 'AUTHENTICATED'
                      ? 'tone-good'
                      : sessionState.status === 'OFFLINE_UNAUTHENTICATED'
                        ? 'tone-bad'
                        : 'tone-warn'
                  }`}
                >
                  当前状态：{sessionState.status}
                </span>
                <div className="h" style={{ gap: 6 }}>
                  {sessionState.status === 'AUTHENTICATED' && (
                    <button
                      type="button"
                      className="btn danger"
                      onClick={() => void handleDesktopSignOut()}
                    >
                      <LogOut size={13} aria-hidden="true" />
                      <span>退出并清除令牌</span>
                    </button>
                  )}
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
                    data-testid="relogin-modal-submit"
                    disabled={loginPending}
                  >
                    <KeyRound size={13} aria-hidden="true" />
                    <span>{loginPending ? '认证中…' : '凭证登录'}</span>
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Cmd+K Command Palette with Focus Restoration */}
      <CommandPaletteModal
        open={paletteOpen}
        items={PALETTE_ITEMS}
        onSelect={(sec) => setActiveSection(sec)}
        onClose={(restored) => {
          setPaletteOpen(false);
          setLastFocusRestored(`关闭 Cmd+K -> 恢复至「${restored}」`);
        }}
      />
    </div>
  );
}
