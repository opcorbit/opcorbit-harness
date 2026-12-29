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
  rehydrateMobileVersionTruth,
  signInMobileSession,
  signOutMobileSession,
  type ExecutionMode,
  type MobileAuthStatus,
  type MobileSignInResult,
  type ServerDeliverableDiscoveryItem,
  type ServerInboxSyncItem,
} from './api';
import {
  executeGuardedInboxAction,
  executeInboxReadAction,
  type GuardedInboxActionOutcome,
  type ReleaseChecklistPayload,
  type TwoStageConfirmationBundle,
} from './inbox-actions';
import {
  handleForegroundResume,
  shouldShowPrivacyCurtain,
  type AppLifecycleStatus,
} from './lifecycle';
import {
  applyConnectivityChange,
  createInitialOfflineGuardState,
  markAccountSwitchLocked,
  markLifecycleTransitionLocked,
  markVersionSyncStaleOffline,
  recordSessionEpochOnly,
  type OfflineGuardState,
  type VerifiedTargetSnapshot,
} from './offline-guard';
import { defaultScopedCache, ScopedCacheStore } from './scoped-cache';

export interface MobileDraftsState {
  todayQuickMemo: string;
  assistantComposer: string;
}

export interface MobileSessionSnapshot {
  requestGeneration: number;
  activeActor: SyntheticActor;
  authStatus: MobileAuthStatus;
  sessionToken: string | null;
  sessionPolicyEpoch: number;
  authError: string | null;
  tenantName: string;
  projectName: string;
  executionMode: ExecutionMode;
  pendingExecutionMode: ExecutionMode | null;
  offlineGuard: OfflineGuardState;
  revokedNotice: string | null;
  opportunities: OpportunityRecord[];
  workNodes: WorkNodeRecord[];
  inboxItems: InboxApprovalItem[];
  pendingInboxBadgeCount: number;
  assistantMessages: AssistantMessage[];
  drafts: MobileDraftsState;
  appLifecycleStatus: AppLifecycleStatus;
  foregroundAuthPending: boolean;
  privacyCurtainVisible: boolean;
  lastLifecycleEvent: string;
  lastActionFeedback: string | null;
}

export interface TrackedRequestHandle {
  readonly generation: number;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  isCurrent: () => boolean;
  finish: () => void;
}

type SnapshotListener = (snapshot: MobileSessionSnapshot) => void;

const EMPTY_DRAFTS: MobileDraftsState = {
  todayQuickMemo: '',
  assistantComposer: '',
};

function computePendingBadgeCount(
  revokedNotice: string | null,
  inboxItems: readonly InboxApprovalItem[],
): number {
  if (revokedNotice) return 0;
  return inboxItems.filter((item) => item.status === 'pending').length;
}

function createDefaultSnapshot(): MobileSessionSnapshot {
  const inboxItems = SYNTHETIC_INBOX_ITEMS.map((item) => ({ ...item }));
  return {
    requestGeneration: 1,
    activeActor: { ...SYNTHETIC_ACTORS[0]! },
    authStatus: 'UNAUTHENTICATED',
    sessionToken: null,
    sessionPolicyEpoch: 1,
    authError: null,
    tenantName: SYNTHETIC_TENANT.displayName,
    projectName: SYNTHETIC_TENANT.projectName,
    executionMode: SYNTHETIC_TENANT.defaultExecutionMode,
    pendingExecutionMode: null,
    offlineGuard: createInitialOfflineGuardState(3, 4, 'stale_offline'),
    revokedNotice: null,
    opportunities: SYNTHETIC_OPPORTUNITIES.map((opp) => ({ ...opp })),
    workNodes: SYNTHETIC_WORK_NODES.map((node) => ({ ...node })),
    inboxItems,
    pendingInboxBadgeCount: computePendingBadgeCount(null, inboxItems),
    assistantMessages: INITIAL_ASSISTANT_MESSAGES.map((msg) => ({ ...msg })),
    drafts: { ...EMPTY_DRAFTS },
    appLifecycleStatus: 'active',
    foregroundAuthPending: false,
    privacyCurtainVisible: false,
    lastLifecycleEvent:
      '冷启动待服务端认证与目标对象重读（versionSyncState=stale_offline）',
    lastActionFeedback: null,
  };
}

/**
 * C01 + F07 Atomic Session, Revocation & Request-Generation Controller:
 * - Bumps monotonic `requestGeneration` and synchronously aborts ALL active
 *   `AbortController`s on 401, revocation, sign-out, or account switch.
 * - Atomically wipes root provider cache, inbox list, pending badge count (0),
 *   tenant/project titles, opportunities, workNodes, messages, drafts, and
 *   verified target snapshots on revocation/401.
 * - Guarantees ZERO echo (`0 回显`) from any late-arriving HTTP 200 response
 *   originating before a revocation or account switch.
 * - Drives opaque privacy curtain visibility on `inactive`/`background` and
 *   during foreground re-authentication.
 */
export class MobileSessionController {
  private snapshot: MobileSessionSnapshot;
  private readonly cacheStore: ScopedCacheStore;
  private readonly listeners = new Set<SnapshotListener>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly unsubscribeCache: () => void;
  private wipingFromController = false;
  private rehydrateSequence = 0;

  constructor(options: {
    cacheStore?: ScopedCacheStore;
    initialSnapshot?: Partial<MobileSessionSnapshot>;
  } = {}) {
    this.cacheStore = options.cacheStore ?? defaultScopedCache;
    const base = createDefaultSnapshot();
    this.snapshot = {
      ...base,
      ...options.initialSnapshot,
    };
    this.snapshot.pendingInboxBadgeCount = computePendingBadgeCount(
      this.snapshot.revokedNotice,
      this.snapshot.inboxItems,
    );
    this.snapshot.privacyCurtainVisible = shouldShowPrivacyCurtain({
      appState: this.snapshot.appLifecycleStatus,
      foregroundAuthPending: this.snapshot.foregroundAuthPending,
    });

    this.unsubscribeCache = this.cacheStore.subscribeRevocation((reason) => {
      if (this.wipingFromController) return;
      if (reason === 'actor_switch_hygiene' || reason === 'manual_signout') {
        return;
      }
      this.atomicClearOnRevocation(reason, {
        showRevokedNotice: true,
        clearCacheStore: false,
      });
    });
  }

  dispose(): void {
    this.abortAllInFlightRequests();
    this.unsubscribeCache();
    this.listeners.clear();
  }

  getSnapshot(): MobileSessionSnapshot {
    return this.snapshot;
  }

  subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(next: MobileSessionSnapshot): void {
    const normalized: MobileSessionSnapshot = {
      ...next,
      pendingInboxBadgeCount: computePendingBadgeCount(
        next.revokedNotice,
        next.inboxItems,
      ),
      privacyCurtainVisible: shouldShowPrivacyCurtain({
        appState: next.appLifecycleStatus,
        foregroundAuthPending: next.foregroundAuthPending,
      }),
    };
    this.snapshot = normalized;
    for (const listener of this.listeners) {
      listener(normalized);
    }
  }

  private abortAllInFlightRequests(): void {
    for (const ctrl of Array.from(this.activeControllers)) {
      try {
        ctrl.abort();
      } catch {
        // Ignore already-aborted controllers
      }
    }
    this.activeControllers.clear();
  }

  beginTrackedRequest(): TrackedRequestHandle {
    const generation = this.snapshot.requestGeneration;
    const controller = new AbortController();
    this.activeControllers.add(controller);
    return {
      generation,
      controller,
      signal: controller.signal,
      isCurrent: () =>
        !controller.signal.aborted &&
        this.snapshot.requestGeneration === generation,
      finish: () => {
        this.activeControllers.delete(controller);
      },
    };
  }

  private beginTrackedRehydrate() {
    const req = this.beginTrackedRequest();
    const sequence = ++this.rehydrateSequence;
    const { syncGeneration } = this.snapshot.offlineGuard;
    const cacheStore = new ScopedCacheStore();

    // The API clears its cache as soon as it sees a revocation. Forward that
    // signal only while it belongs to the live request generation.
    const unsubscribe = cacheStore.subscribeRevocation((reason) => {
      if (req.isCurrent()) this.cacheStore.clearAllOnRevocation(reason);
    });

    return {
      signal: req.signal,
      cacheStore,
      isCurrent: req.isCurrent,
      canCommit: () =>
        req.isCurrent() &&
        this.rehydrateSequence === sequence &&
        this.snapshot.offlineGuard.syncGeneration === syncGeneration,
      finish: () => {
        unsubscribe();
        req.finish();
      },
    };
  }

  /**
   * Synchronous, atomic C01 clear-screen & zero-residue wipe.
   * Safe to invoke from 401 handler, cache revocation subscriber, manual revoke,
   * sign-out, or account switch.
   */
  atomicClearOnRevocation(
    reason = 'c01_revocation',
    options: { showRevokedNotice?: boolean; clearCacheStore?: boolean } = {},
  ): MobileSessionSnapshot {
    const showRevokedNotice = options.showRevokedNotice ?? true;
    const clearCacheStore = options.clearCacheStore ?? true;

    // 1. Bump requestGeneration and abort ALL in-flight async requests immediately
    const nextGeneration = this.snapshot.requestGeneration + 1;
    this.abortAllInFlightRequests();

    // 2. Synchronously wipe scoped cache without re-entrant listener loop
    if (clearCacheStore) {
      this.wipingFromController = true;
      try {
        this.cacheStore.clearAllOnRevocation(reason);
      } finally {
        this.wipingFromController = false;
      }
    }

    // 3. Synchronously zero out EVERY sensitive field in root state
    const revokedNotice = showRevokedNotice
      ? `会话或控制纪元已撤销（${reason}），本端缓存、待办列表、徽标计数、草稿与消息已同步清空，请重新凭服务端凭证登录后按最新目标重读。`
      : null;

    this.emit({
      ...this.snapshot,
      requestGeneration: nextGeneration,
      authStatus: 'UNAUTHENTICATED',
      sessionToken: null,
      authError: null,
      tenantName: '',
      projectName: '',
      pendingExecutionMode: null,
      offlineGuard: markVersionSyncStaleOffline(this.snapshot.offlineGuard),
      revokedNotice,
      opportunities: [],
      workNodes: [],
      inboxItems: [],
      pendingInboxBadgeCount: 0,
      assistantMessages: [],
      drafts: { ...EMPTY_DRAFTS },
      foregroundAuthPending: false,
      lastLifecycleEvent: showRevokedNotice
        ? `C01 撤权清屏完成（${reason} · gen=${nextGeneration} · 待办=0）`
        : `已退出或切换会话，本端敏感状态已同步归零（gen=${nextGeneration}）`,
      lastActionFeedback: null,
    });

    return this.snapshot;
  }

  updateDraft(key: keyof MobileDraftsState, value: string): void {
    if (this.snapshot.revokedNotice) return;
    this.emit({
      ...this.snapshot,
      drafts: {
        ...this.snapshot.drafts,
        [key]: value,
      },
    });
  }

  clearActionFeedback(): void {
    this.emit({
      ...this.snapshot,
      lastActionFeedback: null,
    });
  }

  setActionFeedback(message: string | null): void {
    this.emit({
      ...this.snapshot,
      lastActionFeedback: message,
    });
  }

  appendAssistantMessages(messages: AssistantMessage[]): void {
    if (this.snapshot.revokedNotice) return;
    this.emit({
      ...this.snapshot,
      assistantMessages: [...this.snapshot.assistantMessages, ...messages],
    });
  }

  requestExecutionModeSwitch(nextMode: ExecutionMode): void {
    this.emit({
      ...this.snapshot,
      pendingExecutionMode:
        nextMode === this.snapshot.executionMode ? null : nextMode,
    });
  }

  confirmExecutionModeSwitch(): void {
    if (!this.snapshot.pendingExecutionMode) return;
    const nextMode = this.snapshot.pendingExecutionMode;
    this.emit({
      ...this.snapshot,
      executionMode: nextMode,
      pendingExecutionMode: null,
      lastActionFeedback: `已完成显式再授权并新建运行路径：${nextMode}（禁止静默回落）。`,
    });
  }

  cancelExecutionModeSwitch(): void {
    this.emit({
      ...this.snapshot,
      pendingExecutionMode: null,
    });
  }

  applyConnectivity(next: {
    isConnected?: boolean;
    isInternetReachable?: boolean;
    simulatedOffline?: boolean;
  }): void {
    const nextGuard = applyConnectivityChange(this.snapshot.offlineGuard, next);
    let lifecycleEvent = this.snapshot.lastLifecycleEvent;
    if (next.simulatedOffline === true) {
      lifecycleEvent =
        'F07 断网模拟已启用（versionSyncState=stale_offline）：全部审批/放行/提交按钮已硬锁定';
    } else if (next.simulatedOffline === false) {
      lifecycleEvent =
        '网络已恢复：审批保持硬锁定，等待目标草稿、摘要、权限与纪元全量重读';
    }
    this.emit({
      ...this.snapshot,
      offlineGuard: nextGuard,
      foregroundAuthPending:
        this.snapshot.foregroundAuthPending &&
        nextGuard.syncGeneration === this.snapshot.offlineGuard.syncGeneration,
      lastLifecycleEvent: lifecycleEvent,
    });
  }

  private mergeServerTargetTruthIntoInbox(
    items: InboxApprovalItem[],
    verifiedTargets: VerifiedTargetSnapshot[],
    serverInboxItems?: ServerInboxSyncItem[],
    discoveredDeliverables?: ServerDeliverableDiscoveryItem[],
  ): InboxApprovalItem[] {
    const byTargetId = new Map(verifiedTargets.map((t) => [t.targetId, t]));
    const byInboxId = new Map(
      (serverInboxItems ?? []).map((i) => [i.inboxId, i]),
    );
    const seenInboxIds = new Set<string>();
    const seenDraftIds = new Set<string>();

    const merged: InboxApprovalItem[] = [];
    for (const item of items) {
      const targetId =
        item.actionKind === 'release'
          ? item.opportunityId
          : (item.targetDraftId ?? item.opportunityId);
      const snap = byTargetId.get(targetId);
      const srvInbox = byInboxId.get(item.inboxId);

      // P1-2: Remove items closed on the server
      if (srvInbox?.closed) {
        seenInboxIds.add(item.inboxId);
        if (item.targetDraftId) seenDraftIds.add(item.targetDraftId);
        continue;
      }

      let updated = item;
      if (snap) {
        updated = {
          ...updated,
          projectId: snap.projectId,
          policyEpoch: snap.policyEpoch,
          controlEpoch: snap.controlEpoch,
          ...(snap.targetKind === 'deliverable_draft'
            ? {
                draftVersion: snap.version,
                version: snap.version,
                expectedRenderedSha256:
                  snap.renderedSha256 ?? updated.expectedRenderedSha256,
              }
            : {
                version: snap.version,
              }),
          status:
            snap.status === 'invalidated'
              ? 'invalidated'
              : snap.status === 'approved_internal_only'
                ? 'approved'
                : updated.status,
          // Codex P1-05: Preserve verified server approvalReceiptId across GET re-read & re-login!
          approvalReceiptId:
            snap.status === 'approved_internal_only'
              ? (snap.approvalReceiptId ?? updated.approvalReceiptId ?? null)
              : snap.status === 'invalidated'
                ? null
                : updated.approvalReceiptId,
        };
      }
      if (srvInbox) {
        // P1-2: Keep inboxSourceVersion strictly decoupled from draftVersion/version!
        // Server inbox read receipt NEVER approves; only syncs isRead & inboxSourceVersion!
        updated = {
          ...updated,
          isRead: srvInbox.isRead,
          inboxSourceVersion: srvInbox.sourceVersion,
        };
      }
      seenInboxIds.add(updated.inboxId);
      if (updated.targetDraftId) seenDraftIds.add(updated.targetDraftId);
      merged.push(updated);
    }

    const discoveredByDraftId = new Map<string, ServerDeliverableDiscoveryItem>();
    for (const drf of discoveredDeliverables ?? []) {
      discoveredByDraftId.set(drf.draftId, drf);
    }
    const openInboxBySourceId = new Map<string, ServerInboxSyncItem>();
    for (const srv of serverInboxItems ?? []) {
      if (!srv.closed && !openInboxBySourceId.has(srv.sourceResourceId)) {
        openInboxBySourceId.set(srv.sourceResourceId, srv);
      }
    }

    // P1-2 + Codex P1-06: Discover brand-new open inbox items from GET /api/v1/inbox
    for (const srv of serverInboxItems ?? []) {
      if (srv.closed || seenInboxIds.has(srv.inboxId)) continue;
      const isDraftSource =
        srv.sourceResourceType === 'deliverable_draft' ||
        srv.sourceResourceId.startsWith('drf_');
      if (isDraftSource && seenDraftIds.has(srv.sourceResourceId)) continue;
      seenInboxIds.add(srv.inboxId);
      const snap = byTargetId.get(srv.sourceResourceId);
      const disc = discoveredByDraftId.get(srv.sourceResourceId);
      merged.push({
        id: srv.inboxId,
        inboxId: srv.inboxId,
        tenantId: srv.tenantId ?? this.snapshot.activeActor.tenantId,
        projectId: srv.projectId,
        opportunityId: disc?.opportunityId ?? (srv.sourceResourceId.startsWith('opp_')
          ? srv.sourceResourceId
          : 'opp_alpha_001'),
        ...(isDraftSource
          ? {
              targetDraftId: srv.sourceResourceId,
              targetReleaseId: disc?.releaseId || undefined,
              targetResourceType: 'deliverable_draft' as const,
              draftVersion: disc?.version ?? snap?.version ?? srv.sourceVersion,
              expectedRenderedSha256:
                disc?.renderedSha256 ?? snap?.renderedSha256 ?? undefined,
            }
          : srv.sourceResourceId.startsWith('wi_')
            ? {
                targetWorkItemId: srv.sourceResourceId,
                targetResourceType: 'work_item' as const,
              }
            : {}),
        title: srv.title ?? disc?.title ?? `服务端通知 ${srv.inboxId}`,
        summary: srv.summary ?? '来自服务端收件箱实时同步',
        actionKind: isDraftSource ? 'approve' : 'mark_read',
        version: disc?.version ?? snap?.version ?? srv.sourceVersion,
        inboxSourceVersion: srv.sourceVersion,
        policyEpoch:
          disc?.policyEpoch ?? snap?.policyEpoch ?? this.snapshot.sessionPolicyEpoch,
        controlEpoch:
          disc?.controlEpoch ??
          snap?.controlEpoch ??
          this.snapshot.offlineGuard.lastControlEpoch,
        isRead: srv.isRead,
        status:
          (disc?.status ?? snap?.status) === 'approved_internal_only'
            ? 'approved'
            : (disc?.status ?? snap?.status) === 'invalidated'
              ? 'invalidated'
              : 'pending',
        approvalReceiptId:
          disc?.approvalReceiptId ?? snap?.approvalReceiptId ?? null,
        requiresBuyerSignoff: false,
        updatedAt: srv.createdAt ?? disc?.updatedAt ?? new Date().toISOString(),
      });
      if (isDraftSource) seenDraftIds.add(srv.sourceResourceId);
    }

    // P1-2 + Codex P1-05 + Codex P1-06: Discover brand-new deliverable drafts (e.g. created/approved on Web)
    // NEVER fabricate `inb_${draftId}` — attach ONLY real server inboxId/inboxSourceVersion!
    for (const drf of discoveredDeliverables ?? []) {
      if (seenDraftIds.has(drf.draftId)) continue;
      if (
        drf.status !== 'draft_pending_review' &&
        drf.status !== 'approved_internal_only'
      ) {
        continue;
      }
      seenDraftIds.add(drf.draftId);
      const matchedInbox = openInboxBySourceId.get(drf.draftId);
      const realInboxId = matchedInbox?.inboxId ?? drf.inboxId ?? '';
      const realInboxSourceVersion =
        matchedInbox?.sourceVersion ?? drf.inboxSourceVersion ?? undefined;
      merged.push({
        id: realInboxId || `draft_${drf.draftId}`,
        inboxId: realInboxId,
        tenantId: drf.tenantId,
        projectId: drf.projectId,
        opportunityId: drf.opportunityId,
        targetDraftId: drf.draftId,
        targetReleaseId: drf.releaseId,
        targetResourceType: 'deliverable_draft',
        expectedRenderedSha256: drf.renderedSha256,
        title: drf.title,
        summary:
          drf.status === 'approved_internal_only'
            ? `服务端已批准交付件 ${drf.draftId} (v${drf.version})`
            : `服务端新生成待审交付件草稿 ${drf.draftId} (v${drf.version})`,
        actionKind: 'approve',
        version: drf.version,
        draftVersion: drf.version,
        ...(realInboxSourceVersion !== undefined
          ? { inboxSourceVersion: realInboxSourceVersion }
          : {}),
        policyEpoch: drf.policyEpoch,
        controlEpoch: drf.controlEpoch,
        isRead: matchedInbox?.isRead ?? false,
        status:
          drf.status === 'approved_internal_only' ? 'approved' : 'pending',
        approvalReceiptId: drf.approvalReceiptId ?? null,
        requiresBuyerSignoff: false,
        updatedAt: drf.updatedAt ?? new Date().toISOString(),
      });
    }

    return merged;
  }

  /**
   * Authoritative server re-read of session + target drafts/opportunities + inbox.
   * Only the latest read of the current session and guard generation can publish.
   */
  async rehydrateFromServer(params: {
    baseUrl: string;
    targetDraftIds?: string[];
    targetOpportunityIds?: string[];
    fetchImpl?: typeof fetch;
  }): Promise<{ ok: boolean; revoked: boolean; ignoredStale: boolean }> {
    const req = this.beginTrackedRehydrate();
    const startGuard = this.snapshot.offlineGuard;
    const startToken = this.snapshot.sessionToken;

    const draftIds =
      params.targetDraftIds ??
      Array.from(
        new Set(
          this.snapshot.inboxItems
            .filter((i) => i.status === 'pending' && i.targetDraftId)
            .map((i) => i.targetDraftId as string),
        ),
      );
    const opportunityIds =
      params.targetOpportunityIds ??
      Array.from(
        new Set(
          this.snapshot.opportunities
            .filter((o) =>
              this.snapshot.activeActor.allowedProjectIds.includes(o.projectId),
            )
            .map((o) => o.opportunityId),
        ),
      );

    try {
      const result = await rehydrateMobileVersionTruth({
        baseUrl: params.baseUrl,
        guardState: startGuard,
        sessionToken: startToken,
        targetDraftIds: draftIds,
        targetOpportunityIds: opportunityIds,
        expectedSyncGeneration: startGuard.syncGeneration,
        signal: req.signal,
        cacheStore: req.cacheStore,
        fetchImpl: params.fetchImpl,
      });

      if (result.revoked && req.isCurrent()) {
        this.atomicClearOnRevocation('server_rehydrate_revoked_401', {
          showRevokedNotice: true,
        });
        return { ok: false, revoked: true, ignoredStale: false };
      }
      if (!req.canCommit()) {
        return { ok: false, revoked: false, ignoredStale: true };
      }

      const nextInbox = result.ok
        ? this.mergeServerTargetTruthIntoInbox(
            this.snapshot.inboxItems,
            result.verifiedTargets,
            result.serverInboxItems,
            result.discoveredDeliverables,
          )
        : this.snapshot.inboxItems;

      const nextActor = result.allowedProjectIds
        ? {
            ...this.snapshot.activeActor,
            allowedProjectIds: result.allowedProjectIds,
          }
        : this.snapshot.activeActor;

      const nextAuthStatus: MobileAuthStatus =
        !result.ok && this.snapshot.authStatus !== 'AUTHENTICATED'
          ? 'OFFLINE_UNAUTHENTICATED'
          : this.snapshot.authStatus;

      this.emit({
        ...this.snapshot,
        activeActor: nextActor,
        authStatus: nextAuthStatus,
        offlineGuard: result.nextGuardState,
        sessionPolicyEpoch:
          result.sessionPolicyEpoch ?? this.snapshot.sessionPolicyEpoch,
        inboxItems: nextInbox,
        foregroundAuthPending: false,
        lastLifecycleEvent: result.lifecycleMessage,
        lastActionFeedback: result.feedbackMessage,
      });

      return { ok: result.ok, revoked: false, ignoredStale: false };
    } finally {
      req.finish();
    }
  }

  /**
   * Real credential sign-in (`POST /api/v1/session`) with strict account-switch
   * isolation & F07 target re-read requirement (NEVER unlocks approvals on login
   * alone before target draft/opportunity/epoch re-read succeeds!).
   */
  async signInWithCredentials(params: {
    baseUrl: string;
    actorId: string;
    passcode?: string;
    authToken?: string;
    fetchImpl?: typeof fetch;
  }): Promise<MobileSignInResult> {
    const matchedFixture = SYNTHETIC_ACTORS.find(
      (a) => a.actorId === params.actorId.trim(),
    );

    // Immediately bump generation, abort prior account requests, lock guard & wipe prior state
    this.atomicClearOnRevocation('actor_switch_hygiene', {
      showRevokedNotice: false,
      clearCacheStore: true,
    });
    this.emit({
      ...this.snapshot,
      offlineGuard: markAccountSwitchLocked(this.snapshot.offlineGuard),
    });

    const req = this.beginTrackedRequest();
    try {
      const res = await signInMobileSession({
        baseUrl: params.baseUrl,
        actorId: params.actorId,
        tenantId: matchedFixture?.tenantId ?? SYNTHETIC_TENANT.tenantId,
        passcode: params.passcode,
        authToken: params.authToken,
        executionMode: this.snapshot.executionMode,
        cacheStore: this.cacheStore,
        fetchImpl: params.fetchImpl,
      });

      if (!req.isCurrent()) {
        return {
          ok: false,
          status: 409,
          authStatus: 'UNAUTHENTICATED',
          sessionToken: null,
          errorMessage: '登录请求已被新会话切换或撤权中断，已丢弃过期响应。',
        };
      }

      if (!res.ok) {
        this.emit({
          ...this.snapshot,
          sessionToken: null,
          authStatus: res.authStatus,
          authError: res.errorMessage,
          offlineGuard: markVersionSyncStaleOffline(this.snapshot.offlineGuard),
          lastLifecycleEvent:
            res.authStatus === 'OFFLINE_UNAUTHENTICATED'
              ? 'OFFLINE_UNAUTHENTICATED：认证服务不可达，维持审批硬锁定'
              : `服务端认证被拒绝（HTTP ${res.status}）`,
          lastActionFeedback: res.errorMessage,
        });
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

      const authorizedOpportunities = SYNTHETIC_OPPORTUNITIES.filter((opp) =>
        resolvedActor.allowedProjectIds.includes(opp.projectId),
      ).map((opp) => ({ ...opp }));
      const authorizedInbox = SYNTHETIC_INBOX_ITEMS.filter((item) =>
        resolvedActor.allowedProjectIds.includes(item.projectId),
      ).map((item) => ({ ...item }));

      // R0-03a: Keep approvals HARD-LOCKED after login (`recordSessionEpochOnly`)
      // until real target drafts, hashes, permissions, and epochs are re-read!
      const lockedAfterLogin = recordSessionEpochOnly(
        markAccountSwitchLocked(this.snapshot.offlineGuard),
        {
          policyEpoch: res.policyEpoch,
          controlEpoch: res.controlEpoch,
        },
      );

      this.emit({
        ...this.snapshot,
        activeActor: resolvedActor,
        sessionToken: res.sessionToken,
        sessionPolicyEpoch: res.policyEpoch,
        authStatus: 'AUTHENTICATED',
        authError: null,
        revokedNotice: null,
        tenantName: SYNTHETIC_TENANT.displayName,
        projectName: SYNTHETIC_TENANT.projectName,
        executionMode: res.executionMode,
        opportunities: authorizedOpportunities,
        workNodes: SYNTHETIC_WORK_NODES.map((n) => ({ ...n })),
        inboxItems: authorizedInbox,
        assistantMessages: INITIAL_ASSISTANT_MESSAGES.map((m) => ({ ...m })),
        drafts: { ...EMPTY_DRAFTS },
        offlineGuard: lockedAfterLogin,
        lastLifecycleEvent: `服务端认证成功（${resolvedActor.actorId} · 待目标草稿/权限/纪元重读后解锁审批）`,
        lastActionFeedback: `已完成服务端签名认证：${resolvedActor.displayName}（${resolvedActor.role}），正在重读目标审批版本与摘要…`,
      });

      // Automatically trigger target re-read bound to the new session generation
      await this.rehydrateFromServer({
        baseUrl: params.baseUrl,
        fetchImpl: params.fetchImpl,
      });

      return res;
    } finally {
      req.finish();
    }
  }

  async signOut(params: {
    baseUrl: string;
    fetchImpl?: typeof fetch;
  }): Promise<void> {
    const token = this.snapshot.sessionToken;
    const currentPolicyEpoch = this.snapshot.sessionPolicyEpoch;

    // Immediately bump generation, abort in-flight requests, clear cache & zero root state
    this.atomicClearOnRevocation('manual_signout', {
      showRevokedNotice: false,
      clearCacheStore: true,
    });
    this.emit({
      ...this.snapshot,
      lastLifecycleEvent: '已退出登录并清除内存 Bearer 令牌与业务投影',
      lastActionFeedback: '已清除当前会话令牌，全部审批已锁定。',
    });

    await signOutMobileSession({
      baseUrl: params.baseUrl,
      sessionToken: token,
      policyEpoch: currentPolicyEpoch,
      cacheStore: this.cacheStore,
      fetchImpl: params.fetchImpl,
    });
  }

  /**
   * Handles AppState transitions (`active` <-> `inactive` / `background`):
   * - Entering `inactive`/`background`: IMMEDIATELY turns on opaque privacy curtain,
   *   bumps syncGeneration, and locks all approval buttons.
   * - Returning to `active`: keeps opaque privacy curtain visible (`foregroundAuthPending=true`)
   *   until full foreground re-read finishes (or clears screen on 401/revocation).
   */
  async handleAppStateChange(params: {
    nextAppState: AppLifecycleStatus;
    baseUrl: string;
    fetchImpl?: typeof fetch;
  }): Promise<void> {
    const prevAppState = this.snapshot.appLifecycleStatus;
    const nextAppState = params.nextAppState;

    if (nextAppState === 'background' || nextAppState === 'inactive') {
      // Immediately render opaque privacy curtain & lock approvals + abort in-flight mutations
      this.abortAllInFlightRequests();
      this.emit({
        ...this.snapshot,
        requestGeneration: this.snapshot.requestGeneration + 1,
        appLifecycleStatus: nextAppState,
        foregroundAuthPending: false,
        offlineGuard: markLifecycleTransitionLocked(
          this.snapshot.offlineGuard,
          true,
        ),
        lastLifecycleEvent: `应用进入 ${nextAppState}：不透明隐私遮蔽层已生效，审批闸口已硬锁定`,
      });
      return;
    }

    const resumedFromBackground =
      (prevAppState === 'background' || prevAppState === 'inactive') &&
      nextAppState === 'active';

    if (!resumedFromBackground) {
      this.emit({
        ...this.snapshot,
        appLifecycleStatus: nextAppState,
      });
      return;
    }

    // Returning to active foreground: KEEP opaque privacy curtain ON until auth/target re-read settles!
    const foregroundLocked = markLifecycleTransitionLocked(
      this.snapshot.offlineGuard,
      false,
    );
    const shouldVerifyForeground =
      this.snapshot.authStatus === 'AUTHENTICATED' &&
      Boolean(this.snapshot.sessionToken);
    const req = shouldVerifyForeground ? this.beginTrackedRehydrate() : null;

    this.emit({
      ...this.snapshot,
      appLifecycleStatus: 'active',
      foregroundAuthPending: shouldVerifyForeground,
      offlineGuard: foregroundLocked,
      lastLifecycleEvent: shouldVerifyForeground
        ? '切回前台：隐私遮蔽保持生效，正在向服务端重读认证、目标版本与纪元…'
        : '切回前台：当前未认证，维持审批硬锁定',
    });

    if (!req) {
      return;
    }

    const draftIds = Array.from(
      new Set(
        this.snapshot.inboxItems
          .filter((i) => i.status === 'pending' && i.targetDraftId)
          .map((i) => i.targetDraftId as string),
      ),
    );
    const opportunityIds = Array.from(
      new Set(
        this.snapshot.opportunities
          .filter((o) =>
            this.snapshot.activeActor.allowedProjectIds.includes(o.projectId),
          )
          .map((o) => o.opportunityId),
      ),
    );

    try {
      const result = await handleForegroundResume({
        prevAppState,
        nextAppState: 'active',
        guardState: foregroundLocked,
        cacheStore: req.cacheStore,
        baseUrl: params.baseUrl,
        sessionToken: this.snapshot.sessionToken,
        targetDraftIds: draftIds,
        targetOpportunityIds: opportunityIds,
        expectedSyncGeneration: foregroundLocked.syncGeneration,
        signal: req.signal,
        fetchImpl: params.fetchImpl,
      });

      if (result.action === 'revoked_cleared' && req.isCurrent()) {
        this.atomicClearOnRevocation(
          result.revocationReason ?? 'foreground_resume_revoked',
          { showRevokedNotice: true },
        );
        return;
      }

      if (!req.canCommit()) {
        return;
      }

      if (result.action === 'refreshed') {
        const nextInbox = this.mergeServerTargetTruthIntoInbox(
          this.snapshot.inboxItems,
          result.verifiedTargets ?? [],
          result.serverInboxItems,
          result.discoveredDeliverables,
        );
        this.emit({
          ...this.snapshot,
          offlineGuard: result.nextGuardState,
          sessionPolicyEpoch:
            result.sessionPolicyEpoch ?? this.snapshot.sessionPolicyEpoch,
          inboxItems: nextInbox,
          foregroundAuthPending: false,
          lastLifecycleEvent: `切回前台已完成目标重读 v${result.nextGuardState.lastServerVersion} · controlEpoch=${result.nextGuardState.lastControlEpoch}`,
        });
        return;
      }

      this.emit({
        ...this.snapshot,
        offlineGuard: result.nextGuardState,
        foregroundAuthPending: false,
        lastLifecycleEvent:
          '切回前台未能完成目标重读，解除遮蔽但维持审批硬锁定（stale_offline）',
      });
    } finally {
      req.finish();
    }
  }

  /**
   * Executes a guarded approval / release / review submission with strict
   * generation checking so late HTTP 200 responses after 401/revocation/switch
   * produce ZERO echo (`0 回显`).
   */
  async runGuardedInboxAction(params: {
    itemId: string;
    baseUrl: string;
    confirmation?: TwoStageConfirmationBundle;
    releaseChecklist?: ReleaseChecklistPayload;
    deviceId?: string;
    fetchImpl?: typeof fetch;
  }): Promise<GuardedInboxActionOutcome & { ignoredStale?: boolean }> {
    const req = this.beginTrackedRequest();
    const startSnap = this.snapshot;

    try {
      const outcome = await executeGuardedInboxAction({
        itemId: params.itemId,
        items: startSnap.inboxItems,
        guardState: startSnap.offlineGuard,
        authStatus: startSnap.authStatus,
        sessionToken: startSnap.sessionToken,
        baseUrl: params.baseUrl,
        actorId: startSnap.activeActor.actorId,
        confirmation: params.confirmation,
        releaseChecklist: params.releaseChecklist,
        deviceId: params.deviceId,
        signal: req.signal,
        cacheStore: this.cacheStore,
        fetchImpl: params.fetchImpl,
      });

      // Zero-Echo Guard: if revocation or account switch happened while request was in flight, drop response!
      if (!req.isCurrent()) {
        return {
          ...outcome,
          ok: false,
          approved: false,
          readMarked: false,
          items: this.snapshot.inboxItems,
          nextGuardState: this.snapshot.offlineGuard,
          message: '请求已过期（会话已撤权或切换），晚到响应已静默丢弃（0 回显）。',
          ignoredStale: true,
        };
      }

      if (outcome.revoked) {
        this.atomicClearOnRevocation('inbox_action_revoked_401', {
          showRevokedNotice: true,
        });
        return {
          ...outcome,
          items: this.snapshot.inboxItems,
          nextGuardState: this.snapshot.offlineGuard,
        };
      }

      this.emit({
        ...this.snapshot,
        offlineGuard: outcome.nextGuardState,
        inboxItems:
          outcome.approved || outcome.readMarked
            ? outcome.items
            : this.snapshot.inboxItems,
        lastActionFeedback: outcome.message,
      });

      return outcome;
    } finally {
      req.finish();
    }
  }

  /**
   * Executes a strictly read-only inbox receipt (`POST /api/v1/inbox/:inboxId/read`).
   * NEVER marks any item approved (`approved === false`), and drops late responses
   * after revocation/account switch with 0 echo.
   */
  async markInboxItemRead(params: {
    itemId: string;
    baseUrl: string;
    fetchImpl?: typeof fetch;
  }): Promise<GuardedInboxActionOutcome & { ignoredStale?: boolean }> {
    const req = this.beginTrackedRequest();
    const startSnap = this.snapshot;

    try {
      const outcome = await executeInboxReadAction({
        itemId: params.itemId,
        items: startSnap.inboxItems,
        guardState: startSnap.offlineGuard,
        authStatus: startSnap.authStatus,
        sessionToken: startSnap.sessionToken,
        baseUrl: params.baseUrl,
        actorId: startSnap.activeActor.actorId,
        signal: req.signal,
        cacheStore: this.cacheStore,
        fetchImpl: params.fetchImpl,
      });

      if (!req.isCurrent()) {
        return {
          ...outcome,
          ok: false,
          approved: false,
          readMarked: false,
          items: this.snapshot.inboxItems,
          nextGuardState: this.snapshot.offlineGuard,
          message: '已读请求已过期（会话已撤权或切换），晚到响应已丢弃（0 回显）。',
          ignoredStale: true,
        };
      }

      if (outcome.revoked) {
        this.atomicClearOnRevocation('inbox_read_revoked_401', {
          showRevokedNotice: true,
        });
        return {
          ...outcome,
          items: this.snapshot.inboxItems,
          nextGuardState: this.snapshot.offlineGuard,
        };
      }

      this.emit({
        ...this.snapshot,
        offlineGuard: outcome.nextGuardState,
        inboxItems: outcome.readMarked ? outcome.items : this.snapshot.inboxItems,
        lastActionFeedback: outcome.message,
      });

      return outcome;
    } finally {
      req.finish();
    }
  }
}
