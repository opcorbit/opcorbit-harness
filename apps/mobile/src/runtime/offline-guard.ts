/**
 * F07 Hard Requirement — Offline Approval Guard (`offlineGuard`)
 *
 * Acceptance rules (F07 + P1-4):
 * - When offline, network unreachable, or backend version sync is `stale_offline`,
 *   ALL approval, release, and submit actions MUST be hard-disabled.
 * - ZERO fake local receipts or optimistic local `approved` state transitions are permitted.
 * - After reconnect, actions remain blocked until an authoritative HTTP 200/201 server
 *   re-read confirms current `version` and `controlEpoch`.
 */
export const OFFLINE_APPROVAL_BANNER_TEXT =
  '离线状态禁止审批，恢复网络后按服务端当前版本重读' as const;

export const RECONNECT_RESYNC_BANNER_TEXT =
  '网络已恢复，正在按服务端当前版本与控制纪元重读，重读完成前继续锁定审批操作' as const;

export const F07_OFFLINE_APPROVAL_REJECTED_TEXT =
  'F07 离线禁止审批（无服务端权威回执，拒绝本地假通过）' as const;

export type GuardedActionKind = 'approve' | 'release' | 'submit';

export type NetworkPhase =
  | 'online_verified'
  | 'offline'
  | 'reconnecting_resync_required';

export type VersionSyncState =
  | 'authoritative'
  | 'stale_offline'
  | 'rehydrate_required';

export interface OfflineGuardState {
  isConnected: boolean;
  isInternetReachable: boolean;
  simulatedOffline: boolean;
  phase: NetworkPhase;
  versionSyncState: VersionSyncState;
  requiresServerRehydrate: boolean;
  lastServerVersion: number;
  lastControlEpoch: number;
  lastSyncedAt: string | null;
}

export interface ActionGateDecision {
  allowed: boolean;
  disabled: boolean;
  reasonCode:
    | 'ALLOWED'
    | 'OFFLINE_HARD_BLOCKED'
    | 'STALE_OFFLINE_VERSION_LOCKED'
    | 'RECONNECT_REHYDRATE_REQUIRED';
  bannerMessage: string | null;
  fakeLocalReceiptForbidden: true;
}

export function createInitialOfflineGuardState(
  initialVersion = 1,
  initialControlEpoch = 1,
  versionSyncState: VersionSyncState = 'authoritative',
): OfflineGuardState {
  const authoritative = versionSyncState === 'authoritative';
  return {
    isConnected: true,
    isInternetReachable: true,
    simulatedOffline: false,
    phase: authoritative ? 'online_verified' : 'reconnecting_resync_required',
    versionSyncState,
    requiresServerRehydrate: !authoritative,
    lastServerVersion: initialVersion,
    lastControlEpoch: initialControlEpoch,
    lastSyncedAt: authoritative ? new Date().toISOString() : null,
  };
}

export function isEffectivelyOffline(state: OfflineGuardState): boolean {
  return (
    state.simulatedOffline || !state.isConnected || !state.isInternetReachable
  );
}

/**
 * Explicitly marks local version cache as `stale_offline` when backend refresh
 * or receipt verification fails, keeping all approval actions hard-locked.
 */
export function markVersionSyncStaleOffline(
  prev: OfflineGuardState,
): OfflineGuardState {
  return {
    ...prev,
    phase: isEffectivelyOffline(prev)
      ? 'offline'
      : 'reconnecting_resync_required',
    versionSyncState: 'stale_offline',
    requiresServerRehydrate: true,
  };
}

/**
 * Transitions the guard when OS connectivity or F07 offline simulation changes.
 * Going offline immediately marks `versionSyncState = 'stale_offline'` and
 * `requiresServerRehydrate = true`.
 * Coming back online transitions into `reconnecting_resync_required` rather than
 * blindly re-enabling approvals on stale versions.
 */
export function applyConnectivityChange(
  prev: OfflineGuardState,
  next: {
    isConnected?: boolean;
    isInternetReachable?: boolean;
    simulatedOffline?: boolean;
  },
): OfflineGuardState {
  const isConnected = next.isConnected ?? prev.isConnected;
  const isInternetReachable =
    next.isInternetReachable ?? prev.isInternetReachable;
  const simulatedOffline = next.simulatedOffline ?? prev.simulatedOffline;

  const offlineNow = simulatedOffline || !isConnected || !isInternetReachable;
  if (offlineNow) {
    return {
      ...prev,
      isConnected,
      isInternetReachable,
      simulatedOffline,
      phase: 'offline',
      versionSyncState: 'stale_offline',
      requiresServerRehydrate: true,
    };
  }

  const wasOfflineOrStale =
    prev.phase !== 'online_verified' ||
    prev.requiresServerRehydrate ||
    prev.versionSyncState !== 'authoritative';
  return {
    ...prev,
    isConnected,
    isInternetReachable,
    simulatedOffline,
    phase: wasOfflineOrStale
      ? 'reconnecting_resync_required'
      : 'online_verified',
    versionSyncState: wasOfflineOrStale
      ? 'rehydrate_required'
      : 'authoritative',
    requiresServerRehydrate: wasOfflineOrStale,
  };
}

/**
 * Unlocks approval/release/submit actions ONLY after an authoritative server truth
 * re-read confirms current `version` and `controlEpoch` while online.
 */
export function completeServerRehydrate(
  prev: OfflineGuardState,
  serverTruth: { version: number; controlEpoch: number; syncedAt?: string },
): OfflineGuardState {
  if (isEffectivelyOffline(prev)) {
    return {
      ...prev,
      phase: 'offline',
      versionSyncState: 'stale_offline',
      requiresServerRehydrate: true,
    };
  }
  return {
    ...prev,
    phase: 'online_verified',
    versionSyncState: 'authoritative',
    requiresServerRehydrate: false,
    lastServerVersion: serverTruth.version,
    lastControlEpoch: serverTruth.controlEpoch,
    lastSyncedAt: serverTruth.syncedAt ?? new Date().toISOString(),
  };
}

/**
 * Pure F07 gate evaluator for all approval, release, and submit controls.
 */
export function evaluateOfflineGuard(
  state: OfflineGuardState,
  _actionKind: GuardedActionKind,
): ActionGateDecision {
  if (isEffectivelyOffline(state) || state.phase === 'offline') {
    return {
      allowed: false,
      disabled: true,
      reasonCode: 'OFFLINE_HARD_BLOCKED',
      bannerMessage: OFFLINE_APPROVAL_BANNER_TEXT,
      fakeLocalReceiptForbidden: true,
    };
  }
  if (state.versionSyncState === 'stale_offline') {
    return {
      allowed: false,
      disabled: true,
      reasonCode: 'STALE_OFFLINE_VERSION_LOCKED',
      bannerMessage: F07_OFFLINE_APPROVAL_REJECTED_TEXT,
      fakeLocalReceiptForbidden: true,
    };
  }
  if (
    state.requiresServerRehydrate ||
    state.phase === 'reconnecting_resync_required' ||
    state.versionSyncState === 'rehydrate_required'
  ) {
    return {
      allowed: false,
      disabled: true,
      reasonCode: 'RECONNECT_REHYDRATE_REQUIRED',
      bannerMessage: RECONNECT_RESYNC_BANNER_TEXT,
      fakeLocalReceiptForbidden: true,
    };
  }
  return {
    allowed: true,
    disabled: false,
    reasonCode: 'ALLOWED',
    bannerMessage: null,
    fakeLocalReceiptForbidden: true,
  };
}

/**
 * Guarded action executor: guarantees zero fake local receipts are ever returned
 * when offline or waiting for post-reconnect server version re-read.
 */
export async function executeGuardedAction<TResult>(
  state: OfflineGuardState,
  actionKind: GuardedActionKind,
  executor: () => Promise<TResult>,
): Promise<
  | {
      executed: true;
      decision: ActionGateDecision;
      result: TResult;
      localReceiptGenerated: false;
    }
  | {
      executed: false;
      decision: ActionGateDecision;
      blockedReason: string;
      localReceiptGenerated: false;
    }
> {
  const decision = evaluateOfflineGuard(state, actionKind);
  if (!decision.allowed) {
    return {
      executed: false,
      decision,
      blockedReason: decision.bannerMessage ?? F07_OFFLINE_APPROVAL_REJECTED_TEXT,
      localReceiptGenerated: false,
    };
  }
  const result = await executor();
  return {
    executed: true,
    decision,
    result,
    localReceiptGenerated: false,
  };
}
