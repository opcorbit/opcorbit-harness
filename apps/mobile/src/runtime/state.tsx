import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState, useColorScheme, type AppStateStatus } from 'react-native';
import * as Network from 'expo-network';
import {
  INITIAL_ASSISTANT_MESSAGES,
  SYNTHETIC_ACTORS,
  SYNTHETIC_INBOX_ITEMS,
  SYNTHETIC_OPPORTUNITIES,
  SYNTHETIC_TENANT,
  SYNTHETIC_WORK_NODES,
  type AssistantMessage,
  type InboxApprovalItem,
  type OpportunityRecord,
  type SyntheticActor,
  type WorkNodeRecord,
} from '../data/synthetic-fixtures';
import {
  DEFAULT_BACKEND_URL,
  createOperationId,
  normalizeBaseUrl,
  rehydrateMobileVersionTruth,
  resolveInitialBackendUrl,
  signInMobileSession,
  signOutMobileSession,
  type ExecutionMode,
  type MobileAuthStatus,
  type MobileSignInResult,
} from './api';
import { executeGuardedInboxAction } from './inbox-actions';
import { handleForegroundResume, type AppLifecycleStatus } from './lifecycle';
import {
  applyConnectivityChange,
  completeServerRehydrate,
  createInitialOfflineGuardState,
  evaluateOfflineGuard,
  executeGuardedAction,
  markVersionSyncStaleOffline,
  type ActionGateDecision,
  type GuardedActionKind,
  type OfflineGuardState,
} from './offline-guard';
import {
  requestOptionalPermissionSafely,
  type MobilePermissionKind,
  type PermissionCheckResult,
} from './permissions';
import { defaultScopedCache } from './scoped-cache';
import { getQuietV4Palette, type QuietV4Palette } from '../theme/quiet-v4';

export interface MobileAppContextValue {
  palette: QuietV4Palette;
  themePreference: 'system' | 'light' | 'dark';
  setThemePreference: (pref: 'system' | 'light' | 'dark') => void;
  backendUrl: string;
  setBackendUrl: (url: string) => { ok: boolean; error?: string };
  activeActor: SyntheticActor;
  authStatus: MobileAuthStatus;
  sessionToken: string | null;
  sessionPolicyEpoch: number;
  authError: string | null;
  signInWithCredentials: (params: {
    actorId: string;
    passcode?: string;
    authToken?: string;
  }) => Promise<MobileSignInResult>;
  signOut: () => Promise<void>;
  tenantName: string;
  projectName: string;
  executionMode: ExecutionMode;
  pendingExecutionMode: ExecutionMode | null;
  requestExecutionModeSwitch: (nextMode: ExecutionMode) => void;
  confirmExecutionModeSwitch: () => void;
  cancelExecutionModeSwitch: () => void;
  offlineGuard: OfflineGuardState;
  setSimulatedOffline: (offline: boolean) => void;
  rehydrateFromServer: () => Promise<void>;
  getActionGate: (kind: GuardedActionKind) => ActionGateDecision;
  revokedNotice: string | null;
  triggerRevocationClearScreen: (reason?: string) => void;
  opportunities: OpportunityRecord[];
  visibleOpportunities: OpportunityRecord[];
  getOpportunityById: (id: string) => OpportunityRecord | null;
  workNodes: WorkNodeRecord[];
  inboxItems: InboxApprovalItem[];
  runGuardedInboxAction: (
    itemId: string,
  ) => Promise<{ ok: boolean; approved: boolean; message: string }>;
  assistantMessages: AssistantMessage[];
  sendAssistantPrompt: (
    text: string,
  ) => Promise<{ ok: boolean; message: string }>;
  lastPermissionCheck: PermissionCheckResult | null;
  checkOptionalPermission: (
    kind: MobilePermissionKind,
    simulatedStatus?: 'granted' | 'denied',
  ) => Promise<PermissionCheckResult>;
  lastLifecycleEvent: string;
  lastActionFeedback: string | null;
  clearActionFeedback: () => void;
}

const MobileAppContext = createContext<MobileAppContextValue | null>(null);

export function MobileAppProvider({ children }: { children: ReactNode }) {
  const systemScheme = useColorScheme();
  const [themePreference, setThemePreference] = useState<
    'system' | 'light' | 'dark'
  >('light');
  const effectiveScheme: 'light' | 'dark' =
    themePreference === 'system'
      ? systemScheme === 'dark'
        ? 'dark'
        : 'light'
      : themePreference;
  const palette = useMemo(
    () => getQuietV4Palette(effectiveScheme),
    [effectiveScheme],
  );

  const [backendUrl, setBackendUrlState] = useState<string>(() =>
    resolveInitialBackendUrl(),
  );
  const [activeActor, setActiveActor] = useState<SyntheticActor>(
    SYNTHETIC_ACTORS[0]!,
  );
  // P1-3: Real server-backed Bearer session state (in memory ONLY; never fake authenticated)
  const [authStatus, setAuthStatus] = useState<MobileAuthStatus>('UNAUTHENTICATED');
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  const authStatusRef = useRef(authStatus);
  authStatusRef.current = authStatus;
  const sessionTokenRef = useRef(sessionToken);
  sessionTokenRef.current = sessionToken;

  const [sessionPolicyEpoch, setSessionPolicyEpoch] = useState<number>(1);
  const sessionPolicyEpochRef = useRef(sessionPolicyEpoch);
  sessionPolicyEpochRef.current = sessionPolicyEpoch;

  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    SYNTHETIC_TENANT.defaultExecutionMode,
  );
  const [pendingExecutionMode, setPendingExecutionMode] =
    useState<ExecutionMode | null>(null);

  // Start fail-closed (`stale_offline`) until authoritative server sign-in or rehydrate confirms version/epoch
  const [offlineGuard, setOfflineGuard] = useState<OfflineGuardState>(() =>
    createInitialOfflineGuardState(3, 4, 'stale_offline'),
  );
  const offlineGuardRef = useRef(offlineGuard);
  offlineGuardRef.current = offlineGuard;

  const [revokedNotice, setRevokedNotice] = useState<string | null>(null);
  const [opportunities, setOpportunities] = useState<OpportunityRecord[]>(
    SYNTHETIC_OPPORTUNITIES,
  );
  const [workNodes] = useState<WorkNodeRecord[]>(SYNTHETIC_WORK_NODES);
  const [inboxItems, setInboxItems] = useState<InboxApprovalItem[]>(
    SYNTHETIC_INBOX_ITEMS,
  );
  const inboxItemsRef = useRef(inboxItems);
  inboxItemsRef.current = inboxItems;

  const [assistantMessages, setAssistantMessages] = useState<
    AssistantMessage[]
  >(INITIAL_ASSISTANT_MESSAGES);
  const [lastPermissionCheck, setLastPermissionCheck] =
    useState<PermissionCheckResult | null>(null);
  const [lastLifecycleEvent, setLastLifecycleEvent] = useState<string>(
    '冷启动待服务端认证与版本重读（versionSyncState=stale_offline）',
  );
  const [lastActionFeedback, setLastActionFeedback] = useState<string | null>(
    null,
  );

  // Seed scoped cache for active tenant/opportunity
  useEffect(() => {
    for (const opp of opportunities) {
      defaultScopedCache.set(
        { tenantId: opp.tenantId, opportunityId: opp.opportunityId },
        'summary',
        opp,
      );
    }
  }, [opportunities]);

  // Subscribe to revocation cache wipes
  useEffect(() => {
    return defaultScopedCache.subscribeRevocation((reason) => {
      if (reason === 'actor_switch_hygiene' || reason === 'manual_signout') {
        return;
      }
      setSessionToken(null);
      setAuthStatus('UNAUTHENTICATED');
      setOfflineGuard((prev) => markVersionSyncStaleOffline(prev));
      setRevokedNotice(
        `会话或控制纪元已撤销（${reason}），本机租户/商机缓存已立即清空，请重新凭服务端凭证登录后按服务端当前版本重读。`,
      );
    });
  }, []);

  // Poll/observe OS network state via expo-network cleanly (degrades gracefully in web/sim)
  useEffect(() => {
    let active = true;
    const syncNetwork = async () => {
      try {
        const net = await Network.getNetworkStateAsync();
        if (!active) return;
        const isConnected = net.isConnected ?? true;
        const isInternetReachable = net.isInternetReachable ?? isConnected;
        setOfflineGuard((prev) =>
          applyConnectivityChange(prev, {
            isConnected,
            isInternetReachable,
          }),
        );
      } catch {
        // Keep current guard state if platform API unavailable
      }
    };
    void syncNetwork();
    const sub = Network.addNetworkStateListener((net) => {
      const isConnected = net.isConnected ?? true;
      const isInternetReachable = net.isInternetReachable ?? isConnected;
      setOfflineGuard((prev) =>
        applyConnectivityChange(prev, {
          isConnected,
          isInternetReachable,
        }),
      );
    });
    return () => {
      active = false;
      sub.remove();
    };
  }, []);

  // P1-4: Real server rehydrate — NEVER treats local cached version as authoritative when backend fails!
  const rehydrateFromServer = useCallback(async () => {
    const result = await rehydrateMobileVersionTruth({
      baseUrl: backendUrl,
      guardState: offlineGuardRef.current,
      sessionToken: sessionTokenRef.current,
      cacheStore: defaultScopedCache,
    });

    setOfflineGuard(result.nextGuardState);
    if (typeof result.sessionPolicyEpoch === 'number') {
      sessionPolicyEpochRef.current = result.sessionPolicyEpoch;
      setSessionPolicyEpoch(result.sessionPolicyEpoch);
    }
    setLastLifecycleEvent(result.lifecycleMessage);
    setLastActionFeedback(result.feedbackMessage);

    if (result.revoked) {
      setSessionToken(null);
      setAuthStatus('UNAUTHENTICATED');
    } else if (!result.ok && authStatusRef.current !== 'AUTHENTICATED') {
      setAuthStatus('OFFLINE_UNAUTHENTICATED');
    }
  }, [backendUrl]);

  // F07 Background -> Foreground resume re-fetch (zero synthetic fallback!)
  const prevAppStateRef = useRef<AppLifecycleStatus>(
    (AppState.currentState as AppLifecycleStatus) || 'active',
  );
  useEffect(() => {
    const subscription = AppState.addEventListener(
      'change',
      async (nextState: AppStateStatus) => {
        const prev = prevAppStateRef.current;
        prevAppStateRef.current = nextState as AppLifecycleStatus;
        const result = await handleForegroundResume({
          prevAppState: prev,
          nextAppState: nextState as AppLifecycleStatus,
          guardState: offlineGuardRef.current,
          cacheStore: defaultScopedCache,
          baseUrl: backendUrl,
          sessionToken: sessionTokenRef.current,
        });
        if (result.action === 'refreshed') {
          setOfflineGuard(result.nextGuardState);
          setLastLifecycleEvent(
            `切回前台已重读 v${result.nextGuardState.lastServerVersion} · controlEpoch=${result.nextGuardState.lastControlEpoch}`,
          );
        } else if (result.action === 'revoked_cleared') {
          setSessionToken(null);
          setAuthStatus('UNAUTHENTICATED');
          setOfflineGuard(result.nextGuardState);
          setLastLifecycleEvent('切回前台检测到撤权，已清屏并锁定操作');
        } else if (result.action === 'deferred_offline') {
          setOfflineGuard(result.nextGuardState);
          setLastLifecycleEvent(
            '切回前台未能获得服务端权威回执，维持 versionSyncState=stale_offline 硬锁定',
          );
        }
      },
    );
    return () => subscription.remove();
  }, [backendUrl]);

  const setBackendUrl = useCallback((url: string) => {
    try {
      const normalized = normalizeBaseUrl(url);
      setBackendUrlState(normalized);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '无效服务端地址',
      };
    }
  }, []);

  // P1-3: Real POST <serverUrl>/api/v1/session credential sign-in
  const signInWithCredentials = useCallback(
    async (params: {
      actorId: string;
      passcode?: string;
      authToken?: string;
    }): Promise<MobileSignInResult> => {
      const matchedFixture = SYNTHETIC_ACTORS.find(
        (a) => a.actorId === params.actorId.trim(),
      );

      const res = await signInMobileSession({
        baseUrl: backendUrl,
        actorId: params.actorId,
        tenantId: matchedFixture?.tenantId ?? SYNTHETIC_TENANT.tenantId,
        passcode: params.passcode,
        authToken: params.authToken,
        executionMode,
        cacheStore: defaultScopedCache,
      });

      if (!res.ok) {
        setSessionToken(null);
        setAuthStatus(res.authStatus);
        setAuthError(res.errorMessage);
        setOfflineGuard((prev) => markVersionSyncStaleOffline(prev));
        setLastLifecycleEvent(
          res.authStatus === 'OFFLINE_UNAUTHENTICATED'
            ? 'OFFLINE_UNAUTHENTICATED：认证服务不可达，维持审批硬锁定'
            : `服务端认证被拒绝（HTTP ${res.status}）`,
        );
        setLastActionFeedback(res.errorMessage);
        return res;
      }

      const resolvedActor: SyntheticActor = {
        actorId: res.actor.actorId,
        tenantId: res.actor.tenantId,
        displayName:
          res.actor.displayName ??
          matchedFixture?.displayName ??
          res.actor.actorId,
        role: res.actor.role ?? matchedFixture?.role ?? 'operator',
        allowedProjectIds:
          res.actor.allowedProjectIds ??
          matchedFixture?.allowedProjectIds ??
          [],
        active: true,
      };

      setActiveActor(resolvedActor);
      setSessionToken(res.sessionToken);
      sessionPolicyEpochRef.current = res.policyEpoch;
      setSessionPolicyEpoch(res.policyEpoch);
      setAuthStatus('AUTHENTICATED');
      setAuthError(null);
      setRevokedNotice(null);
      setExecutionMode(res.executionMode);
      setOpportunities([...SYNTHETIC_OPPORTUNITIES]);
      setOfflineGuard((prev) =>
        completeServerRehydrate(prev, {
          version: Math.max(prev.lastServerVersion, 3),
          controlEpoch: res.controlEpoch,
          syncedAt: new Date().toISOString(),
        }),
      );
      setLastLifecycleEvent(
        `服务端认证成功（${resolvedActor.actorId} · Bearer 仅驻留内存 · controlEpoch=${res.controlEpoch}）`,
      );
      setLastActionFeedback(
        `已完成服务端签名认证：${resolvedActor.displayName}（${resolvedActor.role}）。`,
      );
      return res;
    },
    [backendUrl, executionMode],
  );

  const signOut = useCallback(async () => {
    const token = sessionTokenRef.current;
    const currentSessionPolicyEpoch = sessionPolicyEpochRef.current;
    setSessionToken(null);
    setAuthStatus('UNAUTHENTICATED');
    setAuthError(null);
    setOfflineGuard((prev) => markVersionSyncStaleOffline(prev));
    setLastLifecycleEvent('已退出登录并清除内存 Bearer 令牌');
    setLastActionFeedback('已清除当前会话令牌，审批操作已重新锁定。');
    await signOutMobileSession({
      baseUrl: backendUrl,
      sessionToken: token,
      policyEpoch: currentSessionPolicyEpoch,
      cacheStore: defaultScopedCache,
    });
  }, [backendUrl]);

  const requestExecutionModeSwitch = useCallback(
    (nextMode: ExecutionMode) => {
      if (nextMode === executionMode) {
        setPendingExecutionMode(null);
        return;
      }
      setPendingExecutionMode(nextMode);
    },
    [executionMode],
  );

  const confirmExecutionModeSwitch = useCallback(() => {
    if (!pendingExecutionMode) return;
    setExecutionMode(pendingExecutionMode);
    setPendingExecutionMode(null);
    setLastActionFeedback(
      `已完成显式再授权并新建运行路径：${pendingExecutionMode}（禁止静默回落）。`,
    );
  }, [pendingExecutionMode]);

  const cancelExecutionModeSwitch = useCallback(() => {
    setPendingExecutionMode(null);
  }, []);

  const setSimulatedOffline = useCallback((offline: boolean) => {
    setOfflineGuard((prev) =>
      applyConnectivityChange(prev, { simulatedOffline: offline }),
    );
    if (offline) {
      setLastLifecycleEvent(
        'F07 断网模拟已启用（versionSyncState=stale_offline）：全部审批/放行/提交按钮已硬锁定',
      );
    } else {
      setLastLifecycleEvent('网络已恢复：等待按服务端当前版本重读后解锁');
    }
  }, []);

  const getActionGate = useCallback(
    (kind: GuardedActionKind) => evaluateOfflineGuard(offlineGuard, kind),
    [offlineGuard],
  );

  const triggerRevocationClearScreen = useCallback(
    (reason = 'manual_revoke_c01') => {
      defaultScopedCache.clearAllOnRevocation(reason);
    },
    [],
  );

  // G05 Authorized projection: only expose opportunities belonging to actor's allowedProjectIds
  const visibleOpportunities = useMemo(() => {
    if (revokedNotice) return [];
    return opportunities.filter((opp) =>
      activeActor.allowedProjectIds.includes(opp.projectId),
    );
  }, [opportunities, activeActor, revokedNotice]);

  const getOpportunityById = useCallback(
    (id: string): OpportunityRecord | null => {
      if (revokedNotice) return null;
      const found = visibleOpportunities.find((o) => o.opportunityId === id);
      // G05 Uniform 404: unauthorized and nonexistent IDs both return null
      return found ?? null;
    },
    [visibleOpportunities, revokedNotice],
  );

  // P1-4: Strictly requires actual HTTP 200/201 server receipt before marking any item approved!
  const runGuardedInboxAction = useCallback(
    async (
      itemId: string,
    ): Promise<{ ok: boolean; approved: boolean; message: string }> => {
      const outcome = await executeGuardedInboxAction({
        itemId,
        items: inboxItemsRef.current,
        guardState: offlineGuardRef.current,
        authStatus: authStatusRef.current,
        sessionToken: sessionTokenRef.current,
        baseUrl: backendUrl,
        actorId: activeActor.actorId,
        cacheStore: defaultScopedCache,
      });

      setOfflineGuard(outcome.nextGuardState);
      if (outcome.approved) {
        setInboxItems(outcome.items);
      }
      if (outcome.revoked) {
        setSessionToken(null);
        setAuthStatus('UNAUTHENTICATED');
      }
      setLastActionFeedback(outcome.message);
      return {
        ok: outcome.ok,
        approved: outcome.approved,
        message: outcome.message,
      };
    },
    [activeActor.actorId, backendUrl],
  );

  const sendAssistantPrompt = useCallback(
    async (text: string): Promise<{ ok: boolean; message: string }> => {
      const clean = text.trim();
      if (!clean) return { ok: false, message: '请输入追问或核查指令。' };

      const guarded = await executeGuardedAction(
        offlineGuardRef.current,
        'submit',
        async () => {
          const now = new Date();
          const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(
            now.getMinutes(),
          ).padStart(2, '0')}`;
          const userMsg: AssistantMessage = {
            id: createOperationId('msg_u'),
            role: 'user',
            content: clean,
            executionMode,
            timestamp: hhmm,
          };
          const replyMsg: AssistantMessage = {
            id: createOperationId('msg_a'),
            role: 'assistant',
            content:
              executionMode === 'byos_internal_self_use'
                ? `已记录受控查询「${clean}」（路径：内部自用模式 · If-Match="v${offlineGuardRef.current.lastServerVersion}"）。仅引用已核验合成证据，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X。`
                : `已通过正式受控通道（${executionMode}）提交查询「${clean}」，保留完整原始供应商采集（G02）与逐次撤权闸口（C01）。`,
            executionMode,
            citations: ['ev_alpha_quote_1', 'ev_alpha_quote_2'],
            timestamp: hhmm,
          };
          setAssistantMessages((prev) => [...prev, userMsg, replyMsg]);
          return replyMsg.id;
        },
      );

      if (!guarded.executed) {
        setLastActionFeedback(guarded.blockedReason);
        return { ok: false, message: guarded.blockedReason };
      }
      return { ok: true, message: '已发送' };
    },
    [executionMode],
  );

  const checkOptionalPermission = useCallback(
    async (
      kind: MobilePermissionKind,
      simulatedStatus: 'granted' | 'denied' = 'denied',
    ) => {
      const result = await requestOptionalPermissionSafely(
        kind,
        async () => simulatedStatus,
      );
      setLastPermissionCheck(result);
      setLastActionFeedback(result.fallbackMessage);
      return result;
    },
    [],
  );

  const clearActionFeedback = useCallback(() => {
    setLastActionFeedback(null);
  }, []);

  const value = useMemo<MobileAppContextValue>(
    () => ({
      palette,
      themePreference,
      setThemePreference,
      backendUrl,
      setBackendUrl,
      activeActor,
      authStatus,
      sessionToken,
      sessionPolicyEpoch,
      authError,
      signInWithCredentials,
      signOut,
      tenantName: SYNTHETIC_TENANT.displayName,
      projectName: SYNTHETIC_TENANT.projectName,
      executionMode,
      pendingExecutionMode,
      requestExecutionModeSwitch,
      confirmExecutionModeSwitch,
      cancelExecutionModeSwitch,
      offlineGuard,
      setSimulatedOffline,
      rehydrateFromServer,
      getActionGate,
      revokedNotice,
      triggerRevocationClearScreen,
      opportunities,
      visibleOpportunities,
      getOpportunityById,
      workNodes,
      inboxItems,
      runGuardedInboxAction,
      assistantMessages,
      sendAssistantPrompt,
      lastPermissionCheck,
      checkOptionalPermission,
      lastLifecycleEvent,
      lastActionFeedback,
      clearActionFeedback,
    }),
    [
      palette,
      themePreference,
      backendUrl,
      setBackendUrl,
      activeActor,
      authStatus,
      sessionToken,
      sessionPolicyEpoch,
      authError,
      signInWithCredentials,
      signOut,
      executionMode,
      pendingExecutionMode,
      requestExecutionModeSwitch,
      confirmExecutionModeSwitch,
      cancelExecutionModeSwitch,
      offlineGuard,
      setSimulatedOffline,
      rehydrateFromServer,
      getActionGate,
      revokedNotice,
      triggerRevocationClearScreen,
      opportunities,
      visibleOpportunities,
      getOpportunityById,
      workNodes,
      inboxItems,
      runGuardedInboxAction,
      assistantMessages,
      sendAssistantPrompt,
      lastPermissionCheck,
      checkOptionalPermission,
      lastLifecycleEvent,
      lastActionFeedback,
      clearActionFeedback,
    ],
  );

  return (
    <MobileAppContext.Provider value={value}>
      {children}
    </MobileAppContext.Provider>
  );
}

export function useMobileApp(): MobileAppContextValue {
  const ctx = useContext(MobileAppContext);
  if (!ctx) {
    throw new Error('useMobileApp must be used inside MobileAppProvider');
  }
  return ctx;
}
