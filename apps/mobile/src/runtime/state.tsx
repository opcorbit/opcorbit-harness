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
  type AssistantMessage,
  type InboxApprovalItem,
  type OpportunityRecord,
  type SyntheticActor,
  type WorkNodeRecord,
} from '../data/synthetic-fixtures';
import {
  createOperationId,
  normalizeBaseUrl,
  resolveInitialBackendUrl,
  type ExecutionMode,
  type MobileAuthStatus,
  type MobileSignInResult,
} from './api';
import {
  buildTargetRehydrateRequirement,
  type ReleaseChecklistPayload,
  type TwoStageConfirmationBundle,
} from './inbox-actions';
import { type AppLifecycleStatus } from './lifecycle';
import {
  evaluateOfflineGuard,
  executeGuardedAction,
  type ActionGateDecision,
  type GuardedActionKind,
  type OfflineGuardState,
  type TargetRehydrateRequirement,
} from './offline-guard';
import {
  requestOptionalPermissionSafely,
  type MobilePermissionKind,
  type PermissionCheckResult,
} from './permissions';
import { defaultScopedCache } from './scoped-cache';
import {
  MobileSessionController,
  type MobileDraftsState,
  type MobileSessionSnapshot,
} from './session-controller';
import {
  CommuteRemoteStore,
  type CommuteRemoteSnapshot,
  type CommuteTabId,
  type ParsedCommuteDeepLink,
} from './commute-remote-store';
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
  getActionGate: (
    kind: GuardedActionKind,
    targetRequirement?: TargetRehydrateRequirement,
  ) => ActionGateDecision;
  getInboxItemActionGate: (item: InboxApprovalItem) => ActionGateDecision;
  revokedNotice: string | null;
  triggerRevocationClearScreen: (reason?: string) => void;
  appLifecycleStatus: AppLifecycleStatus;
  foregroundAuthPending: boolean;
  privacyCurtainVisible: boolean;
  opportunities: OpportunityRecord[];
  visibleOpportunities: OpportunityRecord[];
  getOpportunityById: (id: string) => OpportunityRecord | null;
  workNodes: WorkNodeRecord[];
  inboxItems: InboxApprovalItem[];
  pendingInboxBadgeCount: number;
  runGuardedInboxAction: (
    itemId: string,
    options?: {
      confirmation?: TwoStageConfirmationBundle;
      releaseChecklist?: ReleaseChecklistPayload;
    },
  ) => Promise<{ ok: boolean; approved: boolean; message: string }>;
  markInboxItemRead: (
    itemId: string,
  ) => Promise<{ ok: boolean; readMarked: boolean; approved: false; message: string }>;
  assistantMessages: AssistantMessage[];
  drafts: MobileDraftsState;
  updateDraft: (key: keyof MobileDraftsState, value: string) => void;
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
  /** R2-04 3-Tab iOS Commute Remote ViewModel snapshot & controls */
  commuteSnapshot: CommuteRemoteSnapshot;
  setCommuteActiveTab: (tab: CommuteTabId) => void;
  applyCommuteDeepLink: (rawUrl: string) => ParsedCommuteDeepLink;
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
  const backendUrlRef = useRef(backendUrl);
  backendUrlRef.current = backendUrl;

  const controllerRef = useRef<MobileSessionController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new MobileSessionController({
      cacheStore: defaultScopedCache,
    });
  }
  const controller = controllerRef.current;

  const [sessionSnap, setSessionSnap] = useState<MobileSessionSnapshot>(() =>
    controller.getSnapshot(),
  );
  const commuteStoreRef = useRef<CommuteRemoteStore | null>(null);
  if (!commuteStoreRef.current) {
    commuteStoreRef.current = new CommuteRemoteStore(controller.getSnapshot());
  }
  const commuteStore = commuteStoreRef.current;
  const [commuteSnapshot, setCommuteSnapshot] =
    useState<CommuteRemoteSnapshot>(() => commuteStore.getSnapshot());
  const [lastPermissionCheck, setLastPermissionCheck] =
    useState<PermissionCheckResult | null>(null);

  // Keep React state & R2-04 CommuteRemoteStore strictly synchronized with atomic session controller
  useEffect(() => {
    const initial = controller.getSnapshot();
    setSessionSnap(initial);
    setCommuteSnapshot(commuteStore.syncFromSession(initial));
    const unsubSession = controller.subscribe((next) => {
      setSessionSnap(next);
      commuteStore.syncFromSession(next);
    });
    const unsubCommute = commuteStore.subscribe(() => {
      setCommuteSnapshot(commuteStore.getSnapshot());
    });
    return () => {
      unsubSession();
      unsubCommute();
    };
  }, [controller, commuteStore]);

  // Seed scoped cache for active tenant/opportunity when not revoked
  useEffect(() => {
    if (sessionSnap.revokedNotice) return;
    for (const opp of sessionSnap.opportunities) {
      defaultScopedCache.set(
        { tenantId: opp.tenantId, opportunityId: opp.opportunityId },
        'summary',
        opp,
      );
    }
  }, [sessionSnap.opportunities, sessionSnap.revokedNotice]);

  // Observe OS network state via expo-network cleanly
  useEffect(() => {
    let active = true;
    const syncNetwork = async () => {
      try {
        const net = await Network.getNetworkStateAsync();
        if (!active) return;
        const isConnected = net.isConnected ?? true;
        const isInternetReachable = net.isInternetReachable ?? isConnected;
        controller.applyConnectivity({ isConnected, isInternetReachable });
      } catch {
        // Keep current guard state if platform API unavailable
      }
    };
    void syncNetwork();
    const sub = Network.addNetworkStateListener((net) => {
      const isConnected = net.isConnected ?? true;
      const isInternetReachable = net.isInternetReachable ?? isConnected;
      controller.applyConnectivity({ isConnected, isInternetReachable });
    });
    return () => {
      active = false;
      sub.remove();
    };
  }, [controller]);

  // C01 + F07 AppState listener: immediately show opaque privacy curtain on background/inactive
  // and require authoritative target re-read before unlocking on foreground resume
  useEffect(() => {
    const subscription = AppState.addEventListener(
      'change',
      (nextState: AppStateStatus) => {
        void controller.handleAppStateChange({
          nextAppState: nextState as AppLifecycleStatus,
          baseUrl: backendUrlRef.current,
        });
      },
    );
    return () => subscription.remove();
  }, [controller]);

  // Preserve sessionPolicyEpochRef pattern for audit clarity on signOut
  const sessionPolicyEpochRef = useRef(sessionSnap.sessionPolicyEpoch);
  sessionPolicyEpochRef.current = sessionSnap.sessionPolicyEpoch;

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

  const signInWithCredentials = useCallback(
    async (params: {
      actorId: string;
      passcode?: string;
      authToken?: string;
    }): Promise<MobileSignInResult> => {
      return controller.signInWithCredentials({
        baseUrl: backendUrlRef.current,
        actorId: params.actorId,
        passcode: params.passcode,
        authToken: params.authToken,
      });
    },
    [controller],
  );

  const signOut = useCallback(async () => {
    // Uses sessionPolicyEpochRef.current via controller snapshot (NEVER offlineGuard.lastServerVersion)
    void sessionPolicyEpochRef.current;
    await controller.signOut({ baseUrl: backendUrlRef.current });
  }, [controller]);

  const rehydrateFromServer = useCallback(async () => {
    await controller.rehydrateFromServer({ baseUrl: backendUrlRef.current });
  }, [controller]);

  const requestExecutionModeSwitch = useCallback(
    (nextMode: ExecutionMode) => {
      controller.requestExecutionModeSwitch(nextMode);
    },
    [controller],
  );

  const confirmExecutionModeSwitch = useCallback(() => {
    controller.confirmExecutionModeSwitch();
  }, [controller]);

  const cancelExecutionModeSwitch = useCallback(() => {
    controller.cancelExecutionModeSwitch();
  }, [controller]);

  const setSimulatedOffline = useCallback(
    (offline: boolean) => {
      controller.applyConnectivity({ simulatedOffline: offline });
    },
    [controller],
  );

  const getActionGate = useCallback(
    (kind: GuardedActionKind, targetRequirement?: TargetRehydrateRequirement) =>
      evaluateOfflineGuard(sessionSnap.offlineGuard, kind, targetRequirement),
    [sessionSnap.offlineGuard],
  );

  const getInboxItemActionGate = useCallback(
    (item: InboxApprovalItem): ActionGateDecision => {
      if (item.actionKind === 'mark_read') {
        return {
          allowed: sessionSnap.authStatus === 'AUTHENTICATED',
          disabled: sessionSnap.authStatus !== 'AUTHENTICATED',
          reasonCode:
            sessionSnap.authStatus === 'AUTHENTICATED'
              ? 'ALLOWED'
              : 'OFFLINE_HARD_BLOCKED',
          bannerMessage: null,
          fakeLocalReceiptForbidden: true,
        };
      }
      const req = buildTargetRehydrateRequirement(item, item.actionKind);
      return evaluateOfflineGuard(
        sessionSnap.offlineGuard,
        item.actionKind,
        req ?? undefined,
      );
    },
    [sessionSnap.authStatus, sessionSnap.offlineGuard],
  );

  const triggerRevocationClearScreen = useCallback(
    (reason = 'manual_revoke_c01') => {
      controller.atomicClearOnRevocation(reason, {
        showRevokedNotice: true,
        clearCacheStore: true,
      });
    },
    [controller],
  );

  // G05 Authorized projection: strictly empty when revoked; otherwise filtered by allowedProjectIds
  const visibleOpportunities = useMemo(() => {
    if (sessionSnap.revokedNotice) return [];
    return sessionSnap.opportunities.filter((opp) =>
      sessionSnap.activeActor.allowedProjectIds.includes(opp.projectId),
    );
  }, [
    sessionSnap.opportunities,
    sessionSnap.activeActor.allowedProjectIds,
    sessionSnap.revokedNotice,
  ]);

  const getOpportunityById = useCallback(
    (id: string): OpportunityRecord | null => {
      if (sessionSnap.revokedNotice) return null;
      const found = visibleOpportunities.find((o) => o.opportunityId === id);
      return found ?? null;
    },
    [visibleOpportunities, sessionSnap.revokedNotice],
  );

  const runGuardedInboxAction = useCallback(
    async (
      itemId: string,
      options?: {
        confirmation?: TwoStageConfirmationBundle;
        releaseChecklist?: ReleaseChecklistPayload;
      },
    ): Promise<{ ok: boolean; approved: boolean; message: string }> => {
      const outcome = await controller.runGuardedInboxAction({
        itemId,
        baseUrl: backendUrlRef.current,
        confirmation: options?.confirmation,
        releaseChecklist: options?.releaseChecklist,
      });
      return {
        ok: outcome.ok,
        approved: outcome.approved,
        message: outcome.message,
      };
    },
    [controller],
  );

  const markInboxItemRead = useCallback(
    async (
      itemId: string,
    ): Promise<{
      ok: boolean;
      readMarked: boolean;
      approved: false;
      message: string;
    }> => {
      const outcome = await controller.markInboxItemRead({
        itemId,
        baseUrl: backendUrlRef.current,
      });
      return {
        ok: outcome.ok,
        readMarked: outcome.readMarked,
        approved: false,
        message: outcome.message,
      };
    },
    [controller],
  );

  const updateDraft = useCallback(
    (key: keyof MobileDraftsState, value: string) => {
      controller.updateDraft(key, value);
    },
    [controller],
  );

  const sendAssistantPrompt = useCallback(
    async (text: string): Promise<{ ok: boolean; message: string }> => {
      const clean = text.trim();
      if (!clean) return { ok: false, message: '请输入追问或核查指令。' };

      const snap = controller.getSnapshot();
      const guarded = await executeGuardedAction(
        snap.offlineGuard,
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
            executionMode: snap.executionMode,
            timestamp: hhmm,
          };
          const replyMsg: AssistantMessage = {
            id: createOperationId('msg_a'),
            role: 'assistant',
            content:
              snap.executionMode === 'byos_internal_self_use'
                ? `已记录受控查询「${clean}」（路径：内部自用模式 · If-Match="v${snap.offlineGuard.lastServerVersion}"）。仅引用已核验合成证据，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X。`
                : `已通过正式受控通道（${snap.executionMode}）提交查询「${clean}」，保留完整原始供应商采集（G02）与逐次撤权闸口（C01）。`,
            executionMode: snap.executionMode,
            citations: ['ev_alpha_quote_1', 'ev_alpha_quote_2'],
            timestamp: hhmm,
          };
          controller.appendAssistantMessages([userMsg, replyMsg]);
          return replyMsg.id;
        },
      );

      if (!guarded.executed) {
        controller.setActionFeedback(guarded.blockedReason);
        return { ok: false, message: guarded.blockedReason };
      }
      return { ok: true, message: '已发送' };
    },
    [controller],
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
      controller.setActionFeedback(result.fallbackMessage);
      return result;
    },
    [controller],
  );

  const clearActionFeedback = useCallback(() => {
    controller.clearActionFeedback();
  }, [controller]);

  const setCommuteActiveTab = useCallback(
    (tab: CommuteTabId) => {
      commuteStore.setActiveTab(tab);
    },
    [commuteStore],
  );

  const applyCommuteDeepLink = useCallback(
    (rawUrl: string): ParsedCommuteDeepLink => {
      return commuteStore.handleDeepLink(rawUrl);
    },
    [commuteStore],
  );

  const value = useMemo<MobileAppContextValue>(
    () => ({
      palette,
      themePreference,
      setThemePreference,
      backendUrl,
      setBackendUrl,
      activeActor: sessionSnap.activeActor,
      authStatus: sessionSnap.authStatus,
      sessionToken: sessionSnap.sessionToken,
      sessionPolicyEpoch: sessionSnap.sessionPolicyEpoch,
      authError: sessionSnap.authError,
      signInWithCredentials,
      signOut,
      tenantName: sessionSnap.tenantName,
      projectName: sessionSnap.projectName,
      executionMode: sessionSnap.executionMode,
      pendingExecutionMode: sessionSnap.pendingExecutionMode,
      requestExecutionModeSwitch,
      confirmExecutionModeSwitch,
      cancelExecutionModeSwitch,
      offlineGuard: sessionSnap.offlineGuard,
      setSimulatedOffline,
      rehydrateFromServer,
      getActionGate,
      getInboxItemActionGate,
      revokedNotice: sessionSnap.revokedNotice,
      triggerRevocationClearScreen,
      appLifecycleStatus: sessionSnap.appLifecycleStatus,
      foregroundAuthPending: sessionSnap.foregroundAuthPending,
      privacyCurtainVisible: sessionSnap.privacyCurtainVisible,
      opportunities: sessionSnap.opportunities,
      visibleOpportunities,
      getOpportunityById,
      workNodes: sessionSnap.workNodes,
      inboxItems: sessionSnap.inboxItems,
      pendingInboxBadgeCount: sessionSnap.pendingInboxBadgeCount,
      runGuardedInboxAction,
      markInboxItemRead,
      assistantMessages: sessionSnap.assistantMessages,
      drafts: sessionSnap.drafts,
      updateDraft,
      sendAssistantPrompt,
      lastPermissionCheck,
      checkOptionalPermission,
      lastLifecycleEvent: sessionSnap.lastLifecycleEvent,
      lastActionFeedback: sessionSnap.lastActionFeedback,
      clearActionFeedback,
      commuteSnapshot,
      setCommuteActiveTab,
      applyCommuteDeepLink,
    }),
    [
      palette,
      themePreference,
      backendUrl,
      setBackendUrl,
      sessionSnap,
      signInWithCredentials,
      signOut,
      requestExecutionModeSwitch,
      confirmExecutionModeSwitch,
      cancelExecutionModeSwitch,
      setSimulatedOffline,
      rehydrateFromServer,
      getActionGate,
      getInboxItemActionGate,
      triggerRevocationClearScreen,
      visibleOpportunities,
      getOpportunityById,
      runGuardedInboxAction,
      markInboxItemRead,
      updateDraft,
      sendAssistantPrompt,
      lastPermissionCheck,
      checkOptionalPermission,
      clearActionFeedback,
      commuteSnapshot,
      setCommuteActiveTab,
      applyCommuteDeepLink,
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
