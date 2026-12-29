import type { NeedsYouActionKind } from './types';

/**
 * F07 Hard Requirement — Offline & Post-Reconnect Target Re-Read Approval Guard
 * Aligned 1:1 with `apps/mobile/src/runtime/offline-guard.ts` for Wave 2 drop-in mounting.
 */
export const OFFLINE_APPROVAL_BANNER_TEXT =
  '离线状态禁止审批，恢复网络后按服务端当前版本重读' as const;

export const RECONNECT_RESYNC_BANNER_TEXT =
  '网络已恢复，正在按服务端当前版本与控制纪元重读，重读完成前继续锁定审批操作' as const;

export const TARGET_REREAD_REQUIRED_BANNER_TEXT =
  '重连后尚未完成当前目标记录的服务端权威重读，继续锁定审批提交' as const;

export const F07_OFFLINE_APPROVAL_REJECTED_TEXT =
  'F07 离线禁止审批（无服务端权威回执，拒绝本地假通过）' as const;

export type GuardedActionKind = NeedsYouActionKind;

export type NetworkPhase =
  | 'online_verified'
  | 'offline'
  | 'reconnecting_resync_required';

export type VersionSyncState =
  | 'authoritative'
  | 'stale_offline'
  | 'rehydrate_required';

export interface CommuteOfflineGuardState {
  isConnected: boolean;
  isInternetReachable: boolean;
  simulatedOffline: boolean;
  phase: NetworkPhase;
  versionSyncState: VersionSyncState;
  requiresServerRehydrate: boolean;
  lastServerVersion: number;
  lastControlEpoch: number;
  lastSyncedAt: string | null;
  /**
   * Map of `cardId -> serverVersion` confirmed by the most recent authoritative server re-read.
   * Cleared immediately on offline drop, stale version mark, or C01 revocation.
   */
  rehydratedTargetVersions: Readonly<Record<string, number>>;
}

export type CommuteGateReasonCode =
  | 'ALLOWED'
  | 'OFFLINE_HARD_BLOCKED'
  | 'STALE_OFFLINE_VERSION_LOCKED'
  | 'RECONNECT_REHYDRATE_REQUIRED'
  | 'TARGET_REREAD_REQUIRED';

export interface CommuteActionGateDecision {
  allowed: boolean;
  disabled: boolean;
  reasonCode: CommuteGateReasonCode;
  bannerMessage: string | null;
  fakeLocalReceiptForbidden: true;
}

export function createInitialCommuteOfflineGuardState(
  initialVersion = 1,
  initialControlEpoch = 1,
  versionSyncState: VersionSyncState = 'stale_offline',
): CommuteOfflineGuardState {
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
    rehydratedTargetVersions: {},
  };
}

export function isCommuteEffectivelyOffline(
  state: CommuteOfflineGuardState,
): boolean {
  return (
    state.simulatedOffline || !state.isConnected || !state.isInternetReachable
  );
}

export function markCommuteVersionSyncStaleOffline(
  prev: CommuteOfflineGuardState,
): CommuteOfflineGuardState {
  return {
    ...prev,
    phase: isCommuteEffectivelyOffline(prev)
      ? 'offline'
      : 'reconnecting_resync_required',
    versionSyncState: 'stale_offline',
    requiresServerRehydrate: true,
    rehydratedTargetVersions: {},
  };
}

export function applyCommuteConnectivityChange(
  prev: CommuteOfflineGuardState,
  next: {
    isConnected?: boolean;
    isInternetReachable?: boolean;
    simulatedOffline?: boolean;
  },
): CommuteOfflineGuardState {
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
      rehydratedTargetVersions: {},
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
    rehydratedTargetVersions: wasOfflineOrStale
      ? {}
      : prev.rehydratedTargetVersions,
  };
}

function isValidVersion(version: number): boolean {
  return Number.isSafeInteger(version) && version > 0;
}

function isValidTargetId(targetId: string): boolean {
  return typeof targetId === 'string' && targetId.trim().length > 0;
}

export function completeCommuteServerRehydrate(
  prev: CommuteOfflineGuardState,
  serverTruth: {
    version: number;
    controlEpoch: number;
    syncedAt?: string;
    rehydratedTargets: Readonly<Record<string, number>>;
  },
): CommuteOfflineGuardState {
  if (isCommuteEffectivelyOffline(prev)) {
    return markCommuteVersionSyncStaleOffline(prev);
  }

  const { version, controlEpoch, rehydratedTargets } = serverTruth;
  // An advance in one counter cannot compensate for rollback in the other.
  if (
    !isValidVersion(version) ||
    !Number.isSafeInteger(controlEpoch) ||
    controlEpoch < 0 ||
    version < prev.lastServerVersion ||
    controlEpoch < prev.lastControlEpoch
  ) {
    return markCommuteVersionSyncStaleOffline(prev);
  }

  if (rehydratedTargets === null || typeof rehydratedTargets !== 'object') {
    return markCommuteVersionSyncStaleOffline(prev);
  }
  const targetPrototype = Object.getPrototypeOf(rehydratedTargets);
  if (targetPrototype !== Object.prototype && targetPrototype !== null) {
    return markCommuteVersionSyncStaleOffline(prev);
  }
  const targets = Object.entries(rehydratedTargets);
  if (
    targets.some(([targetId, targetVersion]) =>
      !isValidTargetId(targetId) || !isValidVersion(targetVersion),
    )
  ) {
    return markCommuteVersionSyncStaleOffline(prev);
  }

  return {
    ...prev,
    phase: 'online_verified',
    versionSyncState: 'authoritative',
    requiresServerRehydrate: false,
    lastServerVersion: version,
    lastControlEpoch: controlEpoch,
    lastSyncedAt: serverTruth.syncedAt ?? new Date().toISOString(),
    rehydratedTargetVersions: Object.fromEntries(targets),
  };
}

/**
 * Pure F07 gate evaluator enforcing:
 * 1. Offline hard block
 * 2. Stale offline version lock
 * 3. Post-reconnect authoritative rehydrate lock
 * 4. Per-target server re-read verification before one-handed approval submit
 */
export function evaluateCommuteApprovalGate(
  state: CommuteOfflineGuardState,
  _actionKind: GuardedActionKind,
  target?: { targetId: string; expectedVersion: number },
): CommuteActionGateDecision {
  if (isCommuteEffectivelyOffline(state) || state.phase === 'offline') {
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
  if (target) {
    const { targetId, expectedVersion } = target;
    if (
      !isValidTargetId(targetId) ||
      !isValidVersion(expectedVersion) ||
      !Object.hasOwn(state.rehydratedTargetVersions, targetId) ||
      state.rehydratedTargetVersions[targetId] !== expectedVersion
    ) {
      return {
        allowed: false,
        disabled: true,
        reasonCode: 'TARGET_REREAD_REQUIRED',
        bannerMessage: TARGET_REREAD_REQUIRED_BANNER_TEXT,
        fakeLocalReceiptForbidden: true,
      };
    }
  }
  return {
    allowed: true,
    disabled: false,
    reasonCode: 'ALLOWED',
    bannerMessage: null,
    fakeLocalReceiptForbidden: true,
  };
}
