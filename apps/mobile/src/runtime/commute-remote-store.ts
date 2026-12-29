import {
  evaluateOfflineGuard,
  isEffectivelyOffline,
  type ActionGateDecision,
  type OfflineGuardState,
} from './offline-guard';
import { buildTargetRehydrateRequirement } from './inbox-actions';
import type { MobileSessionSnapshot } from './session-controller';
import type { InboxApprovalItem, WorkNodeRecord } from '../data/synthetic-fixtures';

/**
 * R2-04 Mandatory Accessibility & 30-Second One-Handed Commute Remote Constants
 */
export const MIN_TOUCH_TARGET_PT = 44 as const;
export const MIN_BODY_FONT_PT = 16 as const;

export type CommuteTabId = 'needs_you' | 'chat' | 'runs';

export interface CommuteTabDescriptor {
  readonly id: CommuteTabId;
  readonly routeName: 'inbox' | 'assistant' | 'workboard';
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly minTouchTargetPt: typeof MIN_TOUCH_TARGET_PT;
  readonly minBodyFontPt: typeof MIN_BODY_FONT_PT;
}

/**
 * Strictly 3 solid bottom tabs for the 30-second iOS commute remote:
 * 1. needs_you (待拍板 -> inbox)
 * 2. chat (主力对话 -> assistant)
 * 3. runs (跑着的任务 -> workboard)
 */
export const COMMUTE_TABS: readonly [
  CommuteTabDescriptor,
  CommuteTabDescriptor,
  CommuteTabDescriptor,
] = [
  {
    id: 'needs_you',
    routeName: 'inbox',
    label: '待拍板',
    accessibilityLabel: '待拍板审批列表',
    minTouchTargetPt: MIN_TOUCH_TARGET_PT,
    minBodyFontPt: MIN_BODY_FONT_PT,
  },
  {
    id: 'chat',
    routeName: 'assistant',
    label: '主力对话',
    accessibilityLabel: '主力对话与受控指令',
    minTouchTargetPt: MIN_TOUCH_TARGET_PT,
    minBodyFontPt: MIN_BODY_FONT_PT,
  },
  {
    id: 'runs',
    routeName: 'workboard',
    label: '跑着的任务',
    accessibilityLabel: '跑着的任务（静态演示工作节点，尚未接入实时任务流）',
    minTouchTargetPt: MIN_TOUCH_TARGET_PT,
    minBodyFontPt: MIN_BODY_FONT_PT,
  },
] as const;

export type CommuteRunStatus =
  | 'running'
  | 'queued'
  | 'waiting_human'
  | 'completed'
  | 'failed'
  | 'invalidated';

export interface CommuteRunItem {
  readonly dispatchId: string;
  readonly title: string;
  readonly status: CommuteRunStatus;
  readonly controlEpoch: number;
  readonly budgetCapCents: number;
}

export interface CommuteNeedsYouCard {
  readonly cardId: string;
  readonly title: string;
  readonly summary: string;
  readonly actionKind: InboxApprovalItem['actionKind'];
  readonly status: InboxApprovalItem['status'];
  readonly isRead: boolean;
  readonly version: number;
  readonly policyEpoch: number;
  readonly controlEpoch: number;
}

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
  readonly authStatus: MobileSessionSnapshot['authStatus'];
  readonly controlEpoch: number;
  readonly revoked: boolean;
  readonly revocationReason: string | null;
  readonly offlineGuard: OfflineGuardState;
  readonly effectivelyOffline: boolean;
  readonly needsYouCards: readonly CommuteNeedsYouCard[];
  readonly needsYouBadgeCount: number;
  readonly selectedCardId: string | null;
  readonly chatDraft: string;
  readonly chatMessageCount: number;
  readonly selectedSessionId: string | null;
  readonly activeRuns: readonly CommuteRunItem[];
  readonly runningCount: number;
  readonly selectedDispatchId: string | null;
  readonly lastActionFeedback: string | null;
}

export type ParsedCommuteDeepLink =
  | {
      readonly ok: true;
      readonly targetTab: CommuteTabId;
      readonly routePath: '/(tabs)/inbox' | '/(tabs)/assistant' | '/(tabs)/workboard';
      readonly cardId?: string;
      readonly sessionId?: string;
      readonly dispatchId?: string;
    }
  | {
      readonly ok: false;
      readonly code: 'ERR_DEEP_LINK_INVALID' | 'ERR_DEEP_LINK_REVOKED';
      readonly message: string;
    };

const SAFE_DEEP_LINK_ID = /^[A-Za-z0-9._:-]{2,128}$/;

export function parseCommuteDeepLink(rawUrl: string): ParsedCommuteDeepLink {
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('opcorbit://')) {
    return {
      ok: false,
      code: 'ERR_DEEP_LINK_INVALID',
      message: '仅接受 opcorbit:// 协议的安全深链',
    };
  }
  const rest = trimmed.slice('opcorbit://'.length).split('?')[0] ?? '';
  const parts = rest.split('/').filter((p) => p.length > 0);
  if (parts.length !== 2) {
    return {
      ok: false,
      code: 'ERR_DEEP_LINK_INVALID',
      message: '深链路径格式无效',
    };
  }
  const [kind, rawId] = parts;
  if (!rawId || !SAFE_DEEP_LINK_ID.test(rawId)) {
    return {
      ok: false,
      code: 'ERR_DEEP_LINK_INVALID',
      message: '深链目标标识符包含非法字符',
    };
  }
  if (kind === 'needs-you') {
    return {
      ok: true,
      targetTab: 'needs_you',
      routePath: '/(tabs)/inbox',
      cardId: rawId,
    };
  }
  if (kind === 'sessions') {
    return {
      ok: true,
      targetTab: 'chat',
      routePath: '/(tabs)/assistant',
      sessionId: rawId,
    };
  }
  if (kind === 'runs') {
    return {
      ok: true,
      targetTab: 'runs',
      routePath: '/(tabs)/workboard',
      dispatchId: rawId,
    };
  }
  return {
    ok: false,
    code: 'ERR_DEEP_LINK_INVALID',
    message: `不支持的深链目标类型: ${kind}`,
  };
}

export function validateCommuteAccessibilityMetrics(metrics: {
  touchTargetPt: number;
  bodyFontPt: number;
}): { valid: boolean; violations: string[] } {
  const violations: string[] = [];
  if (!Number.isFinite(metrics.touchTargetPt) || metrics.touchTargetPt < MIN_TOUCH_TARGET_PT) {
    violations.push(
      `Touch target ${metrics.touchTargetPt}pt < MIN_TOUCH_TARGET_PT (${MIN_TOUCH_TARGET_PT}pt)`,
    );
  }
  if (!Number.isFinite(metrics.bodyFontPt) || metrics.bodyFontPt < MIN_BODY_FONT_PT) {
    violations.push(
      `Body font ${metrics.bodyFontPt}pt < MIN_BODY_FONT_PT (${MIN_BODY_FONT_PT}pt)`,
    );
  }
  return { valid: violations.length === 0, violations };
}

function mapWorkNodeStatus(status: WorkNodeRecord['status']): CommuteRunStatus {
  if (status === 'running') return 'running';
  if (status === 'waiting_human') return 'waiting_human';
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'invalidated') return 'invalidated';
  return 'queued';
}

function projectSessionToCommuteSnapshot(
  session: MobileSessionSnapshot,
  prev: {
    activeTab: CommuteTabId;
    selectedCardId: string | null;
    selectedSessionId: string | null;
    selectedDispatchId: string | null;
  },
): CommuteRemoteSnapshot {
  const revoked = Boolean(session.revokedNotice);
  const needsYouCards: CommuteNeedsYouCard[] = revoked
    ? []
    : session.inboxItems.map((item) => ({
        cardId: item.id,
        title: item.title,
        summary: item.summary,
        actionKind: item.actionKind,
        status: item.status,
        isRead: item.isRead,
        version:
          item.actionKind === 'release'
            ? item.version
            : (item.draftVersion ?? item.version),
        policyEpoch: item.policyEpoch,
        controlEpoch: item.controlEpoch,
      }));

  const activeRuns: CommuteRunItem[] = revoked
    ? []
    : session.workNodes.map((node) => ({
        dispatchId: node.nodeId,
        title: node.title,
        status: mapWorkNodeStatus(node.status),
        controlEpoch: session.offlineGuard.lastControlEpoch,
        budgetCapCents: node.budgetCapCents,
      }));

  const needsYouBadgeCount = revoked
    ? 0
    : needsYouCards.filter((c) => c.status === 'pending').length;
  const runningCount = revoked
    ? 0
    : activeRuns.filter(
        (r) => r.status === 'running' || r.status === 'waiting_human',
      ).length;

  return {
    tabs: COMMUTE_TABS,
    activeTab: prev.activeTab,
    accessibility: {
      minTouchTargetPt: MIN_TOUCH_TARGET_PT,
      minBodyFontPt: MIN_BODY_FONT_PT,
    },
    authStatus: session.authStatus,
    controlEpoch: session.offlineGuard.lastControlEpoch,
    revoked,
    revocationReason: session.revokedNotice,
    offlineGuard: session.offlineGuard,
    effectivelyOffline: isEffectivelyOffline(session.offlineGuard),
    needsYouCards,
    needsYouBadgeCount,
    selectedCardId: revoked ? null : prev.selectedCardId,
    chatDraft: revoked ? '' : session.drafts.assistantComposer,
    chatMessageCount: revoked ? 0 : session.assistantMessages.length,
    selectedSessionId: revoked ? null : prev.selectedSessionId,
    activeRuns,
    runningCount,
    selectedDispatchId: revoked ? null : prev.selectedDispatchId,
    lastActionFeedback: revoked ? null : session.lastActionFeedback,
  };
}

/**
 * R2-04 3-Tab iOS 30-Second Commute Remote Store (`useSyncExternalStore` compatible).
 * Strictly projects from `MobileSessionController` with F07 offline lock, C01 atomic
 * revocation clear-screen, and zero local receipt generation.
 */
export class CommuteRemoteStore {
  private readonly listeners = new Set<() => void>();
  private lastSession: MobileSessionSnapshot;
  private snapshot: CommuteRemoteSnapshot;

  constructor(
    initialSession: MobileSessionSnapshot,
    initialTab: CommuteTabId = 'needs_you',
  ) {
    this.lastSession = initialSession;
    this.snapshot = projectSessionToCommuteSnapshot(initialSession, {
      activeTab: initialTab,
      selectedCardId: null,
      selectedSessionId: null,
      selectedDispatchId: null,
    });
  }

  getSnapshot = (): CommuteRemoteSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  syncFromSession(session: MobileSessionSnapshot): CommuteRemoteSnapshot {
    this.lastSession = session;
    this.snapshot = projectSessionToCommuteSnapshot(session, {
      activeTab: this.snapshot.activeTab,
      selectedCardId: this.snapshot.selectedCardId,
      selectedSessionId: this.snapshot.selectedSessionId,
      selectedDispatchId: this.snapshot.selectedDispatchId,
    });
    this.emit();
    return this.snapshot;
  }

  setActiveTab(tab: CommuteTabId): void {
    if (this.snapshot.activeTab === tab) return;
    this.snapshot = {
      ...this.snapshot,
      activeTab: tab,
    };
    this.emit();
  }

  getCardApprovalGate(cardId: string): ActionGateDecision {
    const item = this.lastSession.inboxItems.find(
      (i) =>
        i.id === cardId ||
        i.inboxId === cardId ||
        i.targetDraftId === cardId,
    );
    const kind =
      item?.actionKind === 'release'
        ? 'release'
        : item?.actionKind === 'submit_review'
          ? 'submit_review'
          : 'approve';
    const targetReq = item
      ? buildTargetRehydrateRequirement(item, kind)
      : null;
    if (!targetReq) {
      return evaluateOfflineGuard(this.snapshot.offlineGuard, kind, {
        targetId: cardId,
        expectedVersion: -1,
      });
    }
    return evaluateOfflineGuard(this.snapshot.offlineGuard, kind, targetReq);
  }

  handleDeepLink(rawUrl: string): ParsedCommuteDeepLink {
    if (this.snapshot.revoked) {
      return {
        ok: false,
        code: 'ERR_DEEP_LINK_REVOKED',
        message: '当前会话已撤权清屏，拒绝打开业务深链，请重新认证。',
      };
    }
    const parsed = parseCommuteDeepLink(rawUrl);
    if (!parsed.ok) {
      return parsed;
    }
    this.snapshot = {
      ...this.snapshot,
      activeTab: parsed.targetTab,
      selectedCardId: parsed.cardId ?? this.snapshot.selectedCardId,
      selectedSessionId: parsed.sessionId ?? this.snapshot.selectedSessionId,
      selectedDispatchId: parsed.dispatchId ?? this.snapshot.selectedDispatchId,
    };
    this.emit();
    return parsed;
  }
}
