import { randomBytes } from 'node:crypto';
import { parseCommuteDeepLink, type ParsedCommuteDeepLink } from './deep-link';
import {
  F07_OFFLINE_APPROVAL_REJECTED_TEXT,
  applyCommuteConnectivityChange,
  completeCommuteServerRehydrate,
  createInitialCommuteOfflineGuardState,
  evaluateCommuteApprovalGate,
  isCommuteEffectivelyOffline,
  markCommuteVersionSyncStaleOffline,
  type CommuteActionGateDecision,
  type CommuteOfflineGuardState,
} from './f07-offline-guard';
import type { MobilePushDispatcher } from './push-dispatcher';
import {
  COMMUTE_TABS,
  ERR_DEEP_LINK_REVOKED,
  MIN_BODY_FONT_PT,
  MIN_TOUCH_TARGET_PT,
  type CommuteAuthStatus,
  type CommuteBackendAdapter,
  type CommuteChatMessage,
  type CommuteRunSummary,
  type CommuteTabDescriptor,
  type CommuteTabId,
  type NeedsYouCard,
  type PersistedDecisionReceipt,
  type PushProviderKind,
  type PushTokenRevocationReceipt,
} from './types';

export interface CommuteRemoteSnapshot {
  readonly tabs: readonly [
    CommuteTabDescriptor,
    CommuteTabDescriptor,
    CommuteTabDescriptor,
  ];
  readonly activeTab: CommuteTabId;
  readonly accessibility: {
    readonly minTouchTargetPt: typeof MIN_TOUCH_TARGET_PT;
    readonly minBodyFontPt: typeof MIN_BODY_FONT_PT;
  };
  readonly authStatus: CommuteAuthStatus;
  readonly actorId: string | null;
  readonly tenantId: string | null;
  readonly deviceId: string | null;
  readonly controlEpoch: number;
  readonly revoked: boolean;
  readonly revocationReason: string | null;
  readonly revocationGeneration: number;
  readonly offlineGuard: CommuteOfflineGuardState;
  readonly needsYouCards: readonly NeedsYouCard[];
  readonly needsYouBadgeCount: number;
  readonly unreadCount: number;
  readonly selectedCardId: string | null;
  readonly chatDraft: string;
  readonly chatMessages: readonly CommuteChatMessage[];
  readonly selectedSessionId: string | null;
  readonly activeRuns: readonly CommuteRunSummary[];
  readonly runningCount: number;
  readonly selectedDispatchId: string | null;
  readonly lastActionFeedback: string | null;
  readonly lastPushRevocation: PushTokenRevocationReceipt | null;
}

export interface CommuteRemoteStoreOptions {
  backend: CommuteBackendAdapter;
  auditCompetingAnswers?: boolean;
  pushDispatcher?: MobilePushDispatcher;
  onRevokePushTokens?: (scope: {
    tenantId?: string;
    actorId?: string;
    deviceId?: string;
    newControlEpoch: number;
    reason: string;
  }) => PushTokenRevocationReceipt | void;
  initialTab?: CommuteTabId;
  now?: () => number;
}

export interface CommuteAuthenticateParams {
  actorId: string;
  tenantId: string;
  deviceId: string;
  sessionToken: string;
  controlEpoch: number;
  serverVersion?: number;
  pushRegistration?: {
    provider: PushProviderKind;
    deviceToken: string;
    appBundleId?: string;
  };
}

export interface CommuteRehydrateOutcome {
  ok: boolean;
  revoked: boolean;
  serverVersion: number;
  controlEpoch: number;
  rehydratedCardCount: number;
  message: string;
}

export interface CommuteDecisionOutcome {
  ok: boolean;
  approved: boolean;
  decision: 'approve' | 'reject';
  httpStatus: number;
  blockedByF07: boolean;
  revoked: boolean;
  localReceiptGenerated: false;
  operationId: string | null;
  serverReceipt: PersistedDecisionReceipt | null;
  gateDecision?: CommuteActionGateDecision;
  message: string;
}

interface CommuteDecisionParams {
  cardId: string;
  decision: 'approve' | 'reject';
  note?: string;
  displayedNotice?: string;
  expectedVersion?: number;
  expectedPolicyEpoch?: number;
}

export type CommuteDeepLinkNavigationResult =
  | {
      ok: true;
      parsed: Extract<ParsedCommuteDeepLink, { ok: true }>;
      activeTab: CommuteTabId;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

function createOperationId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

function isValidPersistedReceipt(
  receipt: Partial<PersistedDecisionReceipt> | null | undefined,
  expected: { cardId: string; operationId: string; decision: 'approve' | 'reject' },
): receipt is PersistedDecisionReceipt {
  if (!receipt || receipt.persisted !== true) return false;
  if (typeof receipt.receiptId !== 'string' || receipt.receiptId.trim().length < 4) {
    return false;
  }
  if (receipt.cardId !== expected.cardId) return false;
  if (receipt.operationId !== expected.operationId) return false;
  if (receipt.decision !== expected.decision) return false;
  if (
    typeof receipt.serverVersion !== 'number' ||
    !Number.isInteger(receipt.serverVersion) ||
    receipt.serverVersion < 1
  ) {
    return false;
  }
  if (
    typeof receipt.controlEpoch !== 'number' ||
    !Number.isInteger(receipt.controlEpoch) ||
    receipt.controlEpoch < 1
  ) {
    return false;
  }
  if (typeof receipt.persistedAt !== 'string' || receipt.persistedAt.length < 8) {
    return false;
  }
  return true;
}

/**
 * R2-04 3-Tab iOS 30-Second Commute Remote ViewModel (`CommuteRemoteStore`):
 * - Framework-agnostic observable store (compatible with React 19 `useSyncExternalStore`)
 * - Strictly 3 solid tabs: `needs_you` (待拍板) / `chat` (主力对话) / `runs` (跑着的任务)
 * - Enforces F07 offline & post-reconnect target re-read hard lock
 * - Strictly forbids setting `approved` without a persisted HTTP 200/201 server receipt
 * - Atomic C01 revocation clear-screen: zeroes badges, cards, drafts, chats, runs & revokes push tokens immediately
 */
export class CommuteRemoteStore {
  private readonly backend: CommuteBackendAdapter;
  private readonly auditCompetingAnswers: boolean;
  private readonly pushDispatcher?: MobilePushDispatcher;
  private readonly onRevokePushTokens?: CommuteRemoteStoreOptions['onRevokePushTokens'];
  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();

  private sessionToken: string | null = null;
  private sessionEpoch = 0;
  private rehydrateSequence = 0;
  private pendingDecisionCards = new Set<string>();
  private readonly authoritativeCards = new Map<string, NeedsYouCard>();
  private snapshot: CommuteRemoteSnapshot;

  constructor(options: CommuteRemoteStoreOptions) {
    this.backend = options.backend;
    this.auditCompetingAnswers = options.auditCompetingAnswers === true;
    this.pushDispatcher = options.pushDispatcher;
    this.onRevokePushTokens = options.onRevokePushTokens;
    this.now = options.now ?? (() => Date.now());

    this.snapshot = {
      tabs: COMMUTE_TABS,
      activeTab: options.initialTab ?? 'needs_you',
      accessibility: {
        minTouchTargetPt: MIN_TOUCH_TARGET_PT,
        minBodyFontPt: MIN_BODY_FONT_PT,
      },
      authStatus: 'UNAUTHENTICATED',
      actorId: null,
      tenantId: null,
      deviceId: null,
      controlEpoch: 1,
      revoked: false,
      revocationReason: null,
      revocationGeneration: 0,
      offlineGuard: createInitialCommuteOfflineGuardState(1, 1, 'stale_offline'),
      needsYouCards: [],
      needsYouBadgeCount: 0,
      unreadCount: 0,
      selectedCardId: null,
      chatDraft: '',
      chatMessages: [],
      selectedSessionId: null,
      activeRuns: [],
      runningCount: 0,
      selectedDispatchId: null,
      lastActionFeedback: null,
      lastPushRevocation: null,
    };
  }

  getSnapshot = (): CommuteRemoteSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private commit(patch: Partial<CommuteRemoteSnapshot>): void {
    const nextCards = patch.needsYouCards ?? this.snapshot.needsYouCards;
    const nextRuns = patch.activeRuns ?? this.snapshot.activeRuns;
    const nextRevoked = patch.revoked ?? this.snapshot.revoked;

    const needsYouBadgeCount = nextRevoked
      ? 0
      : nextCards.filter((card) => card.status === 'pending').length;
    const runningCount = nextRevoked
      ? 0
      : nextRuns.filter((run) => run.status === 'running').length;

    this.snapshot = {
      ...this.snapshot,
      ...patch,
      needsYouCards: nextCards,
      activeRuns: nextRuns,
      needsYouBadgeCount,
      unreadCount: needsYouBadgeCount,
      runningCount,
    };

    for (const listener of this.listeners) {
      listener();
    }
  }

  /**
   * Guard against late async responses overwriting a C01 revocation clear-screen or
   * a subsequent session re-authentication (P0-4).
   */
  private isAsyncWriteStale(
    capturedRevocationGeneration: number,
    capturedSessionEpoch: number,
  ): boolean {
    return (
      this.snapshot.revoked ||
      this.snapshot.revocationGeneration !== capturedRevocationGeneration ||
      this.sessionEpoch !== capturedSessionEpoch
    );
  }

  private discardedRehydrate(message: string): CommuteRehydrateOutcome {
    return {
      ok: false,
      revoked: this.snapshot.revoked,
      serverVersion: this.snapshot.offlineGuard.lastServerVersion,
      controlEpoch: this.snapshot.controlEpoch,
      rehydratedCardCount: 0,
      message,
    };
  }

  private decisionConflict(
    decision: CommuteDecisionParams['decision'],
    operationId: string | null,
    message: string,
  ): CommuteDecisionOutcome {
    return {
      ok: false,
      approved: false,
      decision,
      httpStatus: 409,
      blockedByF07: false,
      revoked: false,
      localReceiptGenerated: false,
      operationId,
      serverReceipt: null,
      message,
    };
  }

  /**
   * Authenticates an active mobile session (in-memory Bearer token only).
   * Starts fail-closed (`stale_offline`) until `rehydrateFromServer()` confirms authoritative targets.
   */
  authenticateSession(params: CommuteAuthenticateParams): void {
    const token = params.sessionToken.trim();
    if (!token) {
      throw new Error('authenticateSession requires a non-empty server-signed sessionToken');
    }

    if (params.pushRegistration && this.pushDispatcher) {
      this.pushDispatcher.registerDeviceToken({
        deviceId: params.deviceId,
        actorId: params.actorId,
        tenantId: params.tenantId,
        provider: params.pushRegistration.provider,
        deviceToken: params.pushRegistration.deviceToken,
        controlEpoch: params.controlEpoch,
        appBundleId: params.pushRegistration.appBundleId,
      });
    }

    this.sessionEpoch += 1;
    this.sessionToken = token;
    this.pendingDecisionCards = new Set();
    this.authoritativeCards.clear();
    const scopeChanged =
      this.snapshot.actorId !== params.actorId ||
      this.snapshot.tenantId !== params.tenantId ||
      this.snapshot.deviceId !== params.deviceId;

    const baseGuard = createInitialCommuteOfflineGuardState(
      params.serverVersion ?? 1,
      params.controlEpoch,
      'stale_offline',
    );
    const guardWithCurrentConnectivity = applyCommuteConnectivityChange(
      baseGuard,
      {
        isConnected: this.snapshot.offlineGuard.isConnected,
        isInternetReachable: this.snapshot.offlineGuard.isInternetReachable,
        simulatedOffline: this.snapshot.offlineGuard.simulatedOffline,
      },
    );

    this.commit({
      authStatus: 'AUTHENTICATED',
      actorId: params.actorId,
      tenantId: params.tenantId,
      deviceId: params.deviceId,
      controlEpoch: params.controlEpoch,
      revoked: false,
      revocationReason: null,
      offlineGuard: guardWithCurrentConnectivity,
      ...(scopeChanged ? {
        needsYouCards: [],
        selectedCardId: null,
        chatDraft: '',
        chatMessages: [],
        selectedSessionId: null,
        activeRuns: [],
        selectedDispatchId: null,
        lastPushRevocation: null,
      } : {}),
      lastActionFeedback:
        '已完成服务端会话绑定，待按服务端当前版本重读目标记录后开放审批。',
    });
  }

  setActiveTab(tab: CommuteTabId): void {
    if (this.snapshot.activeTab === tab) return;
    this.commit({ activeTab: tab });
  }

  setChatDraft(draft: string): void {
    if (this.snapshot.revoked || this.snapshot.authStatus !== 'AUTHENTICATED') {
      return;
    }
    this.commit({ chatDraft: draft });
  }

  seedLocalPreviewData(params: {
    cards?: readonly NeedsYouCard[];
    runs?: readonly CommuteRunSummary[];
    messages?: readonly CommuteChatMessage[];
  }): void {
    if (this.snapshot.revoked || this.snapshot.authStatus !== 'AUTHENTICATED') {
      return;
    }
    this.commit({
      ...(params.cards ? { needsYouCards: [...params.cards] } : {}),
      ...(params.runs ? { activeRuns: [...params.runs] } : {}),
      ...(params.messages ? { chatMessages: [...params.messages] } : {}),
    });
  }

  setConnectivity(next: {
    isConnected?: boolean;
    isInternetReachable?: boolean;
    simulatedOffline?: boolean;
  }): CommuteOfflineGuardState {
    const nextGuard = applyCommuteConnectivityChange(
      this.snapshot.offlineGuard,
      next,
    );
    const offlineNow = isCommuteEffectivelyOffline(nextGuard);
    if (offlineNow) this.rehydrateSequence += 1;
    this.commit({
      offlineGuard: nextGuard,
      lastActionFeedback: offlineNow
        ? 'F07 断网硬锁已生效：所有待拍板审批已禁止提交。'
        : nextGuard.requiresServerRehydrate
          ? '网络已恢复：在完成服务端目标重读前继续锁定审批操作。'
          : this.snapshot.lastActionFeedback,
    });
    return nextGuard;
  }

  getCardApprovalGate(cardId: string): CommuteActionGateDecision {
    const card = this.snapshot.needsYouCards.find((c) => c.cardId === cardId);
    return evaluateCommuteApprovalGate(
      this.snapshot.offlineGuard,
      card?.actionKind ?? 'approve',
      card
        ? { targetId: card.cardId, expectedVersion: card.version }
        : { targetId: cardId, expectedVersion: -1 },
    );
  }

  /**
   * Re-reads authoritative server version, controlEpoch, and target cards after cold start or reconnect.
   * Unlocks one-handed approval ONLY for targets confirmed by this authoritative HTTP 200 response.
   */
  async rehydrateFromServer(
    targetCardIds?: readonly string[],
  ): Promise<CommuteRehydrateOutcome> {
    if (this.snapshot.revoked) {
      return {
        ok: false,
        revoked: true,
        serverVersion: this.snapshot.offlineGuard.lastServerVersion,
        controlEpoch: this.snapshot.controlEpoch,
        rehydratedCardCount: 0,
        message: '会话已撤权，拒绝重读并保持空屏。',
      };
    }

    if (isCommuteEffectivelyOffline(this.snapshot.offlineGuard)) {
      const staleGuard = markCommuteVersionSyncStaleOffline(
        this.snapshot.offlineGuard,
      );
      this.commit({
        offlineGuard: staleGuard,
        lastActionFeedback: F07_OFFLINE_APPROVAL_REJECTED_TEXT,
      });
      return {
        ok: false,
        revoked: false,
        serverVersion: staleGuard.lastServerVersion,
        controlEpoch: staleGuard.lastControlEpoch,
        rehydratedCardCount: 0,
        message: F07_OFFLINE_APPROVAL_REJECTED_TEXT,
      };
    }

    const startRevocationGeneration = this.snapshot.revocationGeneration;
    const startSessionEpoch = this.sessionEpoch;
    const requestSequence = ++this.rehydrateSequence;
    const superseded = '在途重读已被后续重读或连接变化取代。';

    let res;
    try {
      res = await this.backend.fetchAuthoritativeState({
        sessionToken: this.sessionToken,
        deviceId: this.snapshot.deviceId,
        actorId: this.snapshot.actorId,
        targetCardIds,
      });
    } catch {
      if (this.isAsyncWriteStale(startRevocationGeneration, startSessionEpoch)) {
        return this.discardedRehydrate('在途重读因撤权或会话切换已作废。');
      }
      if (requestSequence !== this.rehydrateSequence) {
        return this.discardedRehydrate(superseded);
      }
      const staleGuard = markCommuteVersionSyncStaleOffline(
        this.snapshot.offlineGuard,
      );
      this.commit({
        offlineGuard: staleGuard,
        lastActionFeedback: F07_OFFLINE_APPROVAL_REJECTED_TEXT,
      });
      return {
        ok: false,
        revoked: false,
        serverVersion: staleGuard.lastServerVersion,
        controlEpoch: staleGuard.lastControlEpoch,
        rehydratedCardCount: 0,
        message: '服务端不可达，维持 stale_offline 硬锁定。',
      };
    }

    // P0-4 Hard Fencing: if C01 revocation or session switch happened while await was in flight,
    // 100% silently discard the late HTTP response so cleared screen/badges/cards NEVER resurrect!
    if (this.isAsyncWriteStale(startRevocationGeneration, startSessionEpoch)) {
      return this.discardedRehydrate('在途重读因撤权或会话切换已作废。');
    }

    if (!res.ok) {
      const isRevoked =
        res.httpStatus === 401 ||
        Boolean(res.revoked) ||
        Boolean(res.clearClientCache) ||
        res.errorCode === 'UNAUTHENTICATED_CLEAR_SCREEN' ||
        res.errorCode === 'CONTROL_EPOCH_STALE';

      if (isRevoked) {
        this.revokeAndClearScreen(
          res.errorCode ?? `http_${res.httpStatus}_revoked`,
        );
        return this.discardedRehydrate(res.message);
      }
      if (requestSequence !== this.rehydrateSequence) {
        return this.discardedRehydrate(superseded);
      }

      const staleGuard = markCommuteVersionSyncStaleOffline(
        this.snapshot.offlineGuard,
      );
      this.commit({
        offlineGuard: staleGuard,
        lastActionFeedback: `${F07_OFFLINE_APPROVAL_REJECTED_TEXT}（${res.message}）`,
      });
      return {
        ok: false,
        revoked: false,
        serverVersion: staleGuard.lastServerVersion,
        controlEpoch: staleGuard.lastControlEpoch,
        rehydratedCardCount: 0,
        message: res.message,
      };
    }

    if (requestSequence !== this.rehydrateSequence) {
      return this.discardedRehydrate(superseded);
    }
    if (
      res.serverVersion < this.snapshot.offlineGuard.lastServerVersion ||
      res.controlEpoch < this.snapshot.controlEpoch
    ) {
      return this.discardedRehydrate('服务端重读的版本或控制纪元已过期。');
    }

    const rehydratedTargets: Record<string, number> = {};
    const visibleCardIds = new Set(this.snapshot.needsYouCards.map(({ cardId }) => cardId));
    const nextCards: NeedsYouCard[] = [];
    for (const card of res.cards) {
      // A newer projection can still carry a stale version of an individual card.
      const known = this.authoritativeCards.get(card.cardId);
      if (known && (
        card.version < known.version ||
        (card.version === known.version && known.status !== 'pending' && card.status === 'pending')
      )) {
        if (visibleCardIds.has(card.cardId)) nextCards.push(known);
        continue;
      }
      this.authoritativeCards.set(card.cardId, card);
      rehydratedTargets[card.cardId] = card.version;
      nextCards.push(card);
    }

    const nextGuard = completeCommuteServerRehydrate(
      this.snapshot.offlineGuard,
      {
        version: res.serverVersion,
        controlEpoch: res.controlEpoch,
        syncedAt: res.syncedAt,
        rehydratedTargets,
      },
    );

    this.commit({
      controlEpoch: res.controlEpoch,
      offlineGuard: nextGuard,
      needsYouCards: nextCards,
      ...(res.runs ? { activeRuns: [...res.runs] } : {}),
      ...(res.messages ? { chatMessages: [...res.messages] } : {}),
      lastActionFeedback: `已完成服务端权威重读（v${res.serverVersion} · controlEpoch=${res.controlEpoch} · ${res.cards.length} 条目标记录）。`,
    });

    return {
      ok: true,
      revoked: false,
      serverVersion: res.serverVersion,
      controlEpoch: res.controlEpoch,
      rehydratedCardCount: res.cards.length,
      message: '服务端权威重读成功。',
    };
  }

  /**
   * One-handed approval / rejection submitter with double hard gates:
   * 1. F07 pre-flight gate: offline / stale_offline / un-rehydrated target -> 100% blocked BEFORE network
   * 2. Persistent Server Receipt gate: card NEVER transitions to `approved` without HTTP 200/201 + `persisted: true` + `receiptId`
   */
  async submitNeedsYouDecision(params: CommuteDecisionParams): Promise<CommuteDecisionOutcome> {
    const sessionToken = this.sessionToken;
    if (this.snapshot.revoked || this.snapshot.authStatus !== 'AUTHENTICATED' || !sessionToken) {
      const msg = `${F07_OFFLINE_APPROVAL_REJECTED_TEXT}（当前未认证或已撤权）`;
      this.commit({ lastActionFeedback: msg });
      return {
        ok: false,
        approved: false,
        decision: params.decision,
        httpStatus: 401,
        blockedByF07: false,
        revoked: this.snapshot.revoked,
        localReceiptGenerated: false,
        operationId: null,
        serverReceipt: null,
        message: msg,
      };
    }

    const target = this.snapshot.needsYouCards.find(
      (c) => c.cardId === params.cardId,
    );
    if (!target) {
      return {
        ok: false,
        approved: false,
        decision: params.decision,
        httpStatus: 404,
        blockedByF07: false,
        revoked: false,
        localReceiptGenerated: false,
        operationId: null,
        serverReceipt: null,
        message: 'Resource not found (404)',
      };
    }

    const competingSettledAnswer = this.auditCompetingAnswers && ['approved', 'rejected'].includes(target.status)
      && params.expectedVersion === target.version - 1;
    if (target.status !== 'pending' && !competingSettledAnswer) {
      return this.decisionConflict(params.decision, null, '请查询当前的原决定。');
    }

    if (target.requiresBuyerSignoff && params.decision === 'approve') {
      return {
        ok: false,
        approved: false,
        decision: params.decision,
        httpStatus: 422,
        blockedByF07: false,
        revoked: false,
        localReceiptGenerated: false,
        operationId: null,
        serverReceipt: null,
        message: '缺少实际买单人预算签字，禁止审批放行（HTTP 422）。',
      };
    }

    // Gate 1: F07 offline + post-reconnect target re-read hard lock
    const gate = evaluateCommuteApprovalGate(
      this.snapshot.offlineGuard,
      target.actionKind,
      { targetId: target.cardId, expectedVersion: competingSettledAnswer &&
        this.snapshot.offlineGuard.rehydratedTargetVersions[target.cardId] === params.expectedVersion
        ? params.expectedVersion! : target.version },
    );

    if (!gate.allowed) {
      const msg = gate.bannerMessage ?? F07_OFFLINE_APPROVAL_REJECTED_TEXT;
      this.commit({ lastActionFeedback: msg });
      return {
        ok: false,
        approved: false,
        decision: params.decision,
        httpStatus: 503,
        blockedByF07: true,
        revoked: false,
        localReceiptGenerated: false,
        operationId: null,
        serverReceipt: null,
        gateDecision: gate,
        message: msg,
      };
    }

    // Capture the session's set so an old request can only release its own slot.
    const pendingCards = this.pendingDecisionCards;
    const { cardId } = target;
    const authoritativeTarget = this.authoritativeCards.get(cardId);
    if (authoritativeTarget?.version !== target.version || authoritativeTarget.status !== target.status) {
      return this.decisionConflict(params.decision, null, '审批目标已变更，请查看当前记录。');
    }
    if (this.auditCompetingAnswers) return this.sendNeedsYouDecision(params, target, gate, sessionToken);
    if (pendingCards.has(cardId)) {
      return this.decisionConflict(params.decision, null, '该记录已有审批提交正在处理。');
    }
    pendingCards.add(cardId);
    try {
      return await this.sendNeedsYouDecision(params, target, gate, sessionToken);
    } finally {
      pendingCards.delete(cardId);
    }
  }

  private async sendNeedsYouDecision(
    params: CommuteDecisionParams,
    target: NeedsYouCard,
    gate: CommuteActionGateDecision,
    sessionToken: string,
  ): Promise<CommuteDecisionOutcome> {
    const { cardId, version } = target;
    const operationId = createOperationId('op_commute');
    const idempotencyKey = `idem_${operationId}`;
    const startRevocationGeneration = this.snapshot.revocationGeneration;
    const startSessionEpoch = this.sessionEpoch;
    const getCurrentCard = () => this.snapshot.needsYouCards.find((card) => card.cardId === cardId);
    const isSubmittedTarget = (card: NeedsYouCard | undefined) => {
      const authoritative = this.authoritativeCards.get(cardId);
      return card?.version === version && card.status === 'pending' &&
        authoritative?.version === version && authoritative.status === 'pending';
    };
    const targetChanged = () => this.decisionConflict(
      params.decision, operationId, '审批目标已变更，请查看当前记录。',
    );

    let response;
    try {
      response = await this.backend.submitNeedsYouDecision({
        cardId,
        decision: params.decision,
        note: params.note,
        ifMatchVersion: params.expectedVersion ?? version,
        expectedPolicyEpoch: params.expectedPolicyEpoch,
        displayedNotice: params.displayedNotice,
        controlEpoch: this.snapshot.controlEpoch,
        operationId,
        idempotencyKey,
        sessionToken,
        actorId: this.snapshot.actorId ?? '',
        deviceId: this.snapshot.deviceId ?? '',
      });
    } catch {
      if (this.isAsyncWriteStale(startRevocationGeneration, startSessionEpoch)) {
        return {
          ok: false,
          approved: false,
          decision: params.decision,
          httpStatus: 401,
          blockedByF07: false,
          revoked: this.snapshot.revoked,
          localReceiptGenerated: false,
          operationId,
          serverReceipt: null,
          message: '在途审批请求因撤权或会话变更已作废，已静默丢弃。',
        };
      }
      if (!isSubmittedTarget(getCurrentCard())) return targetChanged();
      const staleGuard = markCommuteVersionSyncStaleOffline(
        this.snapshot.offlineGuard,
      );
      this.commit({
        offlineGuard: staleGuard,
        lastActionFeedback: F07_OFFLINE_APPROVAL_REJECTED_TEXT,
      });
      return {
        ok: false,
        approved: false,
        decision: params.decision,
        httpStatus: 503,
        blockedByF07: true,
        revoked: false,
        localReceiptGenerated: false,
        operationId,
        serverReceipt: null,
        message: F07_OFFLINE_APPROVAL_REJECTED_TEXT,
      };
    }

    // P0-4 Hard Fencing: silently discard late approval response if C01 revocation or session switch happened in flight!
    if (this.isAsyncWriteStale(startRevocationGeneration, startSessionEpoch)) {
      return {
        ok: false,
        approved: false,
        decision: params.decision,
        httpStatus: 401,
        blockedByF07: false,
        revoked: this.snapshot.revoked,
        localReceiptGenerated: false,
        operationId,
        serverReceipt: null,
        message: '在途审批响应因撤权或会话世代变更已作废，已静默丢弃。',
      };
    }

    if (!response.ok) {
      const isRevoked =
        response.httpStatus === 401 ||
        Boolean(response.revoked) ||
        Boolean(response.clearClientCache) ||
        response.errorCode === 'UNAUTHENTICATED_CLEAR_SCREEN' ||
        response.errorCode === 'CONTROL_EPOCH_STALE';

      if (isRevoked) {
        this.revokeAndClearScreen(
          response.errorCode ?? `submit_http_${response.httpStatus}_revoked`,
        );
        return {
          ok: false,
          approved: false,
          decision: params.decision,
          httpStatus: response.httpStatus,
          blockedByF07: false,
          revoked: true,
          localReceiptGenerated: false,
          operationId,
          serverReceipt: null,
          message: response.message,
        };
      }
      if (!isSubmittedTarget(getCurrentCard())) return targetChanged();

      const nextGuard =
        response.httpStatus >= 500 || response.httpStatus === 503
          ? markCommuteVersionSyncStaleOffline(this.snapshot.offlineGuard)
          : this.snapshot.offlineGuard;

      const msg = `${F07_OFFLINE_APPROVAL_REJECTED_TEXT}（${response.message}）`;
      this.commit({
        offlineGuard: nextGuard,
        lastActionFeedback: msg,
      });
      return {
        ok: false,
        approved: false,
        decision: params.decision,
        httpStatus: response.httpStatus,
        blockedByF07: response.httpStatus >= 500 || response.httpStatus === 503,
        revoked: false,
        localReceiptGenerated: false,
        operationId,
        serverReceipt: null,
        message: msg,
      };
    }

    const currentCard = getCurrentCard();
    const isStillPending = isSubmittedTarget(currentCard);

    // Gate 2: Strictly forbid setting `approved` unless HTTP 200/201 carries a persisted server receipt!
    const statusAuthoritative =
      response.httpStatus === 200 || response.httpStatus === 201;
    if (
      !statusAuthoritative ||
      !isValidPersistedReceipt(response.receipt, {
        cardId,
        operationId,
        decision: params.decision,
      })
    ) {
      if (!isStillPending) return targetChanged();
      const staleGuard = markCommuteVersionSyncStaleOffline(
        this.snapshot.offlineGuard,
      );
      const msg = `${F07_OFFLINE_APPROVAL_REJECTED_TEXT}（服务端未返回持久化 receipt，严禁本地置批准）`;
      this.commit({
        offlineGuard: staleGuard,
        lastActionFeedback: msg,
      });
      return {
        ok: false,
        approved: false,
        decision: params.decision,
        httpStatus: response.httpStatus,
        blockedByF07: false,
        revoked: false,
        localReceiptGenerated: false,
        operationId,
        serverReceipt: null,
        message: msg,
      };
    }

    const persistedReceipt = response.receipt;
    if (
      persistedReceipt.serverVersion < version ||
      persistedReceipt.controlEpoch < this.snapshot.controlEpoch
    ) {
      return this.decisionConflict(params.decision, operationId, '服务端审批回执的版本或控制纪元已过期。');
    }

    const nextStatus = params.decision === 'approve' ? 'approved' : 'rejected';
    if (!currentCard) return targetChanged();
    const confirmedByRefresh =
      currentCard.status === nextStatus &&
      currentCard.version === persistedReceipt.serverVersion &&
      currentCard.serverReceiptId === persistedReceipt.receiptId &&
      this.authoritativeCards.get(cardId) === currentCard;
    if (!isStillPending && !confirmedByRefresh) return targetChanged();

    const decidedCard: NeedsYouCard = confirmedByRefresh ? currentCard : {
      ...currentCard,
      status: nextStatus,
      version: persistedReceipt.serverVersion,
      serverReceiptId: persistedReceipt.receiptId,
      updatedAt: persistedReceipt.persistedAt,
    };
    this.authoritativeCards.set(cardId, decidedCard);

    this.commit({
      controlEpoch: Math.max(
        this.snapshot.controlEpoch,
        persistedReceipt.controlEpoch,
      ),
      needsYouCards: this.snapshot.needsYouCards.map((card) => card.cardId === cardId ? decidedCard : card),
      lastActionFeedback: `服务端持久化回执确认（receipt=${persistedReceipt.receiptId} · HTTP ${response.httpStatus}）。`,
    });

    return {
      ok: true,
      approved: params.decision === 'approve',
      decision: params.decision,
      httpStatus: response.httpStatus,
      blockedByF07: false,
      revoked: false,
      localReceiptGenerated: false,
      operationId,
      serverReceipt: persistedReceipt,
      gateDecision: gate,
      message: `服务端持久化回执已确认（${persistedReceipt.receiptId}）。`,
    };
  }

  /**
   * C01 Atomic Revocation Screen Clear + Immediate Push Token Unregistration:
   * - Zeroes pending badges, cards, chat draft, chat messages, active runs, and selections
   * - Clears in-memory Bearer token and locks F07 guard to `stale_offline`
   * - Immediately revokes & unregisters push tokens so zero lock-screen previews can leak
   */
  revokeAndClearScreen(
    reason = 'c01_revoked',
    newControlEpoch?: number,
  ): PushTokenRevocationReceipt | null {
    const prevTenantId = this.snapshot.tenantId ?? undefined;
    const prevActorId = this.snapshot.actorId ?? undefined;
    const prevDeviceId = this.snapshot.deviceId ?? undefined;
    const bumpedEpoch = Math.max(
      this.snapshot.controlEpoch + 1,
      newControlEpoch ?? this.snapshot.controlEpoch + 1,
    );
    const revokedControlEpoch = Math.max(1, bumpedEpoch - 1);

    // Clear Bearer session token and advance session epoch immediately
    this.sessionToken = null;
    this.sessionEpoch += 1;
    this.pendingDecisionCards = new Set();
    this.authoritativeCards.clear();

    // Immediately trigger push token revocation on bound dispatcher and/or custom callback
    // Revoke strictly through `revokedControlEpoch` (bumpedEpoch - 1) so stale epoch tokens
    // are purged & blocked while re-authentication at the new server epoch `bumpedEpoch` succeeds.
    let revocationReceipt: PushTokenRevocationReceipt | null = null;
    const scope = {
      tenantId: prevTenantId,
      actorId: prevActorId,
      deviceId: prevDeviceId,
      newControlEpoch: revokedControlEpoch,
      reason,
    };

    if (this.pushDispatcher && (prevDeviceId || prevActorId || prevTenantId)) {
      revocationReceipt =
        this.pushDispatcher.revokeDeviceTokensByControlEpoch(scope);
    }
    if (this.onRevokePushTokens) {
      const hookReceipt = this.onRevokePushTokens(scope);
      if (hookReceipt) {
        revocationReceipt = hookReceipt;
      }
    }

    const lockedGuard = markCommuteVersionSyncStaleOffline({
      ...this.snapshot.offlineGuard,
      lastControlEpoch: bumpedEpoch,
    });

    this.commit({
      authStatus: 'UNAUTHENTICATED',
      actorId: null,
      tenantId: null,
      deviceId: null,
      controlEpoch: bumpedEpoch,
      revoked: true,
      revocationReason: reason,
      revocationGeneration: this.snapshot.revocationGeneration + 1,
      offlineGuard: lockedGuard,
      needsYouCards: [],
      selectedCardId: null,
      chatDraft: '',
      chatMessages: [],
      selectedSessionId: null,
      activeRuns: [],
      selectedDispatchId: null,
      lastPushRevocation: revocationReceipt,
      lastActionFeedback: `C01 撤权原子清屏完成（${reason}）：待办徽章、草稿、会话缓存已清零并已注销推送令牌。`,
    });

    return revocationReceipt;
  }

  /**
   * Opens a commute deep link (`opcorbit://needs-you/:cardId`, `session/:sessionId`, `run/:dispatchId`).
   * Rejects deep links whenever the session is revoked or unauthenticated (F06/C01).
   */
  openDeepLink(rawUrl: string): CommuteDeepLinkNavigationResult {
    if (this.snapshot.revoked || this.snapshot.authStatus !== 'AUTHENTICATED') {
      return {
        ok: false,
        code: ERR_DEEP_LINK_REVOKED,
        message: '会话已撤权或未认证，拒绝打开深链以防止泄露缓存页面。',
      };
    }

    const parsed = parseCommuteDeepLink(rawUrl);
    if (!parsed.ok) {
      return {
        ok: false,
        code: parsed.code,
        message: parsed.message,
      };
    }

    switch (parsed.route) {
      case 'needs_you':
        this.commit({
          activeTab: 'needs_you',
          selectedCardId: parsed.cardId,
        });
        break;
      case 'session':
        this.commit({
          activeTab: 'chat',
          selectedSessionId: parsed.sessionId,
        });
        break;
      case 'run':
        this.commit({
          activeTab: 'runs',
          selectedDispatchId: parsed.dispatchId,
        });
        break;
    }

    return {
      ok: true,
      parsed,
      activeTab: parsed.tab,
    };
  }
}
