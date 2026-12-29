/**
 * F07 Hard Requirement — Offline Approval Guard (`offlineGuard`)
 *
 * Acceptance rules (F07 + R0-03a + P1-4):
 * - When offline, network unreachable, app in background/inactive, switching accounts,
 *   or backend version sync is `stale_offline` / `rehydrate_required`, ALL approval,
 *   release, and review submission actions MUST be hard-disabled.
 * - ZERO fake local receipts or optimistic local `approved` state transitions are permitted.
 * - After reconnect, foreground resume, or login/account switch, actions remain hard-locked
 *   until an authoritative server re-read confirms BOTH session/epoch truth AND the target
 *   approval object's latest version, SHA-256 digest (`renderedSha256`), permissions
 *   (`allowedActions`), `policyEpoch`, and `controlEpoch`.
 * - Session-only `workRev + 1` MUST NEVER unlock approval actions!
 */
export const OFFLINE_APPROVAL_BANNER_TEXT =
  '离线状态禁止审批，恢复网络后按服务端当前版本重读' as const;

export const RECONNECT_RESYNC_BANNER_TEXT =
  '网络已恢复，正在按服务端当前版本、摘要、权限与控制纪元重读，重读完成前继续锁定审批操作' as const;

export const TARGET_REHYDRATE_REQUIRED_BANNER_TEXT =
  '尚未完成目标草稿版本、哈希、权限与控制纪元的服务端重读，审批闸口保持硬锁定' as const;

export const LIFECYCLE_LOCKED_BANNER_TEXT =
  '应用切入后台或尚未完成前台重读鉴权，审批闸口保持硬锁定' as const;

export const F07_OFFLINE_APPROVAL_REJECTED_TEXT =
  'F07 离线禁止审批（无服务端权威回执，拒绝本地假通过）' as const;

export type GuardedActionKind =
  | 'approve'
  | 'release'
  | 'submit'
  | 'submit_review';

export type NetworkPhase =
  | 'online_verified'
  | 'offline'
  | 'reconnecting_resync_required';

export type VersionSyncState =
  | 'authoritative'
  | 'stale_offline'
  | 'rehydrate_required';

export type VerifiedTargetKind =
  | 'deliverable_draft'
  | 'opportunity'
  | 'release'
  | 'work_item';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const targetVersionHistory = Symbol('targetVersionHistory');

interface TargetVersionHistory {
  syncGeneration: number;
  versions: ReadonlyMap<string, number>;
  lastScope: ReadonlySet<string>;
}

export interface VerifiedTargetSnapshot {
  targetId: string;
  targetKind: VerifiedTargetKind;
  projectId: string;
  version: number;
  /** Mandatory 64-char lowercase hex SHA-256 for deliverable_draft targets */
  renderedSha256: string | null;
  policyEpoch: number;
  controlEpoch: number;
  allowedActions: string[];
  status: string;
  /** Authoritative server approval receipt ID preserved across GET re-read & re-login (Codex P1-05) */
  approvalReceiptId?: string | null;
  /** Real server inboxId/sourceVersion when backed by an actual server inbox_items row (Codex P1-06) */
  inboxId?: string | null;
  inboxSourceVersion?: number | null;
  verifiedAt: string;
  syncGeneration: number;
}

export interface TargetRehydrateRequirement {
  targetId: string;
  targetKind?: VerifiedTargetKind;
  projectId?: string;
  expectedVersion?: number;
  expectedRenderedSha256?: string | null;
  expectedPolicyEpoch?: number;
  expectedControlEpoch?: number;
  requiredAction?: string;
}

export interface OfflineGuardState {
  isConnected: boolean;
  isInternetReachable: boolean;
  simulatedOffline: boolean;
  phase: NetworkPhase;
  versionSyncState: VersionSyncState;
  requiresServerRehydrate: boolean;
  /** True only after authoritative GET /api/v1/session verified actor/epochs */
  sessionEpochVerified: boolean;
  /** True only after authoritative target draft/opportunity version, hash, permissions & epochs were re-read */
  targetSnapshotVerified: boolean;
  /** True while app is inactive/background or waiting for foreground auth re-read */
  appLifecycleLocked: boolean;
  /** Monotonic barrier incremented on offline, background, account switch, and revocation */
  syncGeneration: number;
  /** Response version for the last verified target scope */
  lastServerVersion: number;
  lastPolicyEpoch: number;
  lastControlEpoch: number;
  lastSyncedAt: string | null;
  /** Authoritative target snapshots re-read from server, keyed by targetId */
  verifiedTargets: Record<string, VerifiedTargetSnapshot>;
  /** Same-generation comparison data survives session-only locks and changes in target scope. */
  [targetVersionHistory]?: TargetVersionHistory | null;
}

export interface ActionGateDecision {
  allowed: boolean;
  disabled: boolean;
  reasonCode:
    | 'ALLOWED'
    | 'OFFLINE_HARD_BLOCKED'
    | 'LIFECYCLE_BACKGROUND_LOCKED'
    | 'STALE_OFFLINE_VERSION_LOCKED'
    | 'RECONNECT_REHYDRATE_REQUIRED'
    | 'TARGET_REHYDRATE_REQUIRED'
    | 'TARGET_DIGEST_OR_VERSION_MISMATCH'
    | 'TARGET_PERMISSION_DENIED';
  bannerMessage: string | null;
  fakeLocalReceiptForbidden: true;
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

function isValidTargetSnapshot(
  snap: VerifiedTargetSnapshot,
  expectedSyncGeneration: number,
): boolean {
  if (!snap.targetId || snap.targetId.trim().length < 3) return false;
  if (!snap.projectId || snap.projectId.trim().length < 3) return false;
  if (!Number.isInteger(snap.version) || snap.version < 1) return false;
  if (!Number.isInteger(snap.policyEpoch) || snap.policyEpoch < 0) return false;
  if (!Number.isInteger(snap.controlEpoch) || snap.controlEpoch < 0) {
    return false;
  }
  if (!Array.isArray(snap.allowedActions)) return false;
  if (snap.syncGeneration !== expectedSyncGeneration) return false;
  if (
    snap.targetKind === 'deliverable_draft' &&
    !isValidSha256Hex(snap.renderedSha256)
  ) {
    return false;
  }
  return true;
}

function areEquivalentTargetSnapshots(
  left: VerifiedTargetSnapshot,
  right: VerifiedTargetSnapshot,
): boolean {
  if (
    left.targetKind !== right.targetKind ||
    left.projectId !== right.projectId ||
    left.version !== right.version ||
    left.renderedSha256 !== right.renderedSha256 ||
    left.policyEpoch !== right.policyEpoch ||
    left.controlEpoch !== right.controlEpoch ||
    left.status !== right.status ||
    (left.approvalReceiptId ?? null) !== (right.approvalReceiptId ?? null) ||
    (left.inboxId ?? null) !== (right.inboxId ?? null) ||
    (left.inboxSourceVersion ?? null) !== (right.inboxSourceVersion ?? null) ||
    !Array.isArray(left.allowedActions) ||
    !Array.isArray(right.allowedActions)
  ) {
    return false;
  }

  const leftActions = new Set(left.allowedActions);
  const rightActions = new Set(right.allowedActions);
  return (
    leftActions.size === rightActions.size &&
    [...leftActions].every((action) => rightActions.has(action))
  );
}

function collectVerifiedTargets(
  snapshots: VerifiedTargetSnapshot[],
  syncGeneration: number,
): Record<string, VerifiedTargetSnapshot> | null {
  const seen = new Map<string, VerifiedTargetSnapshot>();
  const verified: [string, VerifiedTargetSnapshot][] = [];
  for (const snap of snapshots) {
    const duplicate = seen.get(snap.targetId);
    if (duplicate) {
      if (!areEquivalentTargetSnapshots(duplicate, snap)) return null;
      continue;
    }
    seen.set(snap.targetId, snap);

    const bound = { ...snap, syncGeneration };
    if (isValidTargetSnapshot(bound, syncGeneration)) {
      bound.allowedActions = [...bound.allowedActions];
      verified.push([bound.targetId, bound]);
    }
  }
  return Object.fromEntries(verified);
}

function targetIdentity(snap: VerifiedTargetSnapshot): string {
  return JSON.stringify([snap.projectId, snap.targetKind, snap.targetId]);
}

function getTargetVersionHistory(state: OfflineGuardState): TargetVersionHistory {
  const history = state[targetVersionHistory];
  if (history?.syncGeneration === state.syncGeneration) return history;

  const versions = new Map<string, number>();
  if (state.targetSnapshotVerified) {
    for (const snap of Object.values(state.verifiedTargets)) {
      if (snap.syncGeneration === state.syncGeneration) {
        versions.set(targetIdentity(snap), snap.version);
      }
    }
  }
  return {
    syncGeneration: state.syncGeneration,
    versions,
    lastScope: new Set(versions.keys()),
  };
}

function advanceTargetVersionHistory(
  prev: OfflineGuardState,
  nextTargets: Record<string, VerifiedTargetSnapshot>,
  nextServerVersion: number,
): TargetVersionHistory | null {
  const history = getTargetVersionHistory(prev);
  const versions = new Map(history.versions);
  const scope = new Set<string>();
  for (const snap of Object.values(nextTargets)) {
    const identity = targetIdentity(snap);
    const priorVersion = versions.get(identity);
    if (priorVersion !== undefined && snap.version < priorVersion) return null;
    scope.add(identity);
    versions.set(identity, snap.version);
  }

  // The response version summarizes the target scope, which can change between reads.
  if (
    nextServerVersion < prev.lastServerVersion &&
    scope.size === history.lastScope.size &&
    [...scope].every((identity) => history.lastScope.has(identity))
  ) {
    return null;
  }
  return { syncGeneration: prev.syncGeneration, versions, lastScope: scope };
}

export function createInitialOfflineGuardState(
  initialVersion = 1,
  initialControlEpoch = 1,
  versionSyncState: VersionSyncState = 'stale_offline',
  initialTargets: VerifiedTargetSnapshot[] = [],
  initialPolicyEpoch = 1,
): OfflineGuardState {
  const syncGeneration = 1;
  const verifiedTargets = collectVerifiedTargets(initialTargets, syncGeneration) ?? {};
  const hasVerifiedTargets = Object.keys(verifiedTargets).length > 0;
  const authoritative =
    versionSyncState === 'authoritative' && hasVerifiedTargets;

  return {
    isConnected: true,
    isInternetReachable: true,
    simulatedOffline: false,
    phase: authoritative ? 'online_verified' : 'reconnecting_resync_required',
    versionSyncState: authoritative
      ? 'authoritative'
      : versionSyncState === 'stale_offline'
        ? 'stale_offline'
        : 'rehydrate_required',
    requiresServerRehydrate: !authoritative,
    sessionEpochVerified: authoritative,
    targetSnapshotVerified: authoritative,
    appLifecycleLocked: false,
    syncGeneration,
    lastServerVersion: initialVersion,
    lastPolicyEpoch: initialPolicyEpoch,
    lastControlEpoch: initialControlEpoch,
    lastSyncedAt: authoritative ? new Date().toISOString() : null,
    verifiedTargets,
  };
}

export function isEffectivelyOffline(state: OfflineGuardState): boolean {
  return (
    state.simulatedOffline || !state.isConnected || !state.isInternetReachable
  );
}

/**
 * Explicitly marks local version cache as `stale_offline` when backend refresh
 * or receipt verification fails, wiping target snapshots and keeping ALL
 * approval actions hard-locked.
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
    sessionEpochVerified: false,
    targetSnapshotVerified: false,
    syncGeneration: prev.syncGeneration + 1,
    verifiedTargets: {},
    [targetVersionHistory]: null,
  };
}

/**
 * Locks approvals immediately when switching accounts or signing in/out so
 * in-flight re-reads from the prior session can NEVER unlock the new session.
 */
export function markAccountSwitchLocked(
  prev: OfflineGuardState,
): OfflineGuardState {
  return {
    ...prev,
    phase: isEffectivelyOffline(prev)
      ? 'offline'
      : 'reconnecting_resync_required',
    versionSyncState: isEffectivelyOffline(prev)
      ? 'stale_offline'
      : 'rehydrate_required',
    requiresServerRehydrate: true,
    sessionEpochVerified: false,
    targetSnapshotVerified: false,
    syncGeneration: prev.syncGeneration + 1,
    verifiedTargets: {},
    [targetVersionHistory]: null,
  };
}

/**
 * Locks approvals on background/inactive transitions and keeps them locked on
 * foreground return until full target re-read completes.
 */
export function markLifecycleTransitionLocked(
  prev: OfflineGuardState,
  backgroundOrInactive: boolean,
): OfflineGuardState {
  if (backgroundOrInactive) {
    return {
      ...prev,
      appLifecycleLocked: true,
      phase: isEffectivelyOffline(prev)
        ? 'offline'
        : 'reconnecting_resync_required',
      versionSyncState: isEffectivelyOffline(prev)
        ? 'stale_offline'
        : 'rehydrate_required',
      requiresServerRehydrate: true,
      sessionEpochVerified: false,
      targetSnapshotVerified: false,
      syncGeneration: prev.syncGeneration + 1,
      verifiedTargets: {},
      [targetVersionHistory]: null,
    };
  }
  // Returning to active foreground: lift lifecycle flag only, keep rehydrate lock until server re-read!
  return {
    ...prev,
    appLifecycleLocked: false,
    phase: isEffectivelyOffline(prev)
      ? 'offline'
      : 'reconnecting_resync_required',
    versionSyncState: isEffectivelyOffline(prev)
      ? 'stale_offline'
      : 'rehydrate_required',
    requiresServerRehydrate: true,
    sessionEpochVerified: false,
    targetSnapshotVerified: false,
    verifiedTargets: {},
  };
}

/**
 * Records session/epoch verification ONLY (e.g. GET /api/v1/session).
 * F07 HARD INVARIANT: Session `workRev` / `controlEpoch` alone NEVER unlocks
 * approvals — `targetSnapshotVerified` stays `false` and `requiresServerRehydrate`
 * stays `true` until target drafts/opportunities, hashes, permissions, and epochs
 * are re-read from the server.
 */
export function recordSessionEpochOnly(
  prev: OfflineGuardState,
  sessionTruth: {
    policyEpoch: number;
    controlEpoch: number;
    expectedSyncGeneration?: number;
  },
): OfflineGuardState {
  if (
    isEffectivelyOffline(prev) ||
    prev.appLifecycleLocked ||
    (sessionTruth.expectedSyncGeneration !== undefined &&
      sessionTruth.expectedSyncGeneration !== prev.syncGeneration)
  ) {
    return prev;
  }
  return {
    ...prev,
    phase: 'reconnecting_resync_required',
    versionSyncState: 'rehydrate_required',
    requiresServerRehydrate: true,
    sessionEpochVerified: true,
    targetSnapshotVerified: false,
    lastPolicyEpoch: sessionTruth.policyEpoch,
    lastControlEpoch: sessionTruth.controlEpoch,
    verifiedTargets: {},
    [targetVersionHistory]: getTargetVersionHistory(prev),
  };
}

/**
 * Transitions the guard when OS connectivity or F07 offline simulation changes.
 * Going offline immediately wipes verified target snapshots, marks
 * `versionSyncState = 'stale_offline'`, bumps `syncGeneration`, and sets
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
      sessionEpochVerified: false,
      targetSnapshotVerified: false,
      syncGeneration: prev.syncGeneration + 1,
      verifiedTargets: {},
      [targetVersionHistory]: null,
    };
  }

  const wasOfflineOrStale =
    prev.phase !== 'online_verified' ||
    prev.requiresServerRehydrate ||
    prev.versionSyncState !== 'authoritative' ||
    !prev.targetSnapshotVerified ||
    !prev.sessionEpochVerified ||
    Object.keys(prev.verifiedTargets).length === 0;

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
    sessionEpochVerified: wasOfflineOrStale ? false : prev.sessionEpochVerified,
    targetSnapshotVerified: wasOfflineOrStale
      ? false
      : prev.targetSnapshotVerified,
    verifiedTargets: wasOfflineOrStale ? {} : prev.verifiedTargets,
  };
}

/**
 * Unlocks approval/release/submit actions ONLY after an authoritative server truth
 * re-read confirms BOTH current session epochs AND the target approval objects'
 * latest versions, SHA-256 digests, permissions, and epochs while online and in
 * the same `syncGeneration`.
 *
 * Calling this without valid `verifiedTargets` (e.g. session-only `workRev+1`)
 * strictly keeps approvals HARD-LOCKED.
 */
export function completeServerRehydrate(
  prev: OfflineGuardState,
  serverTruth: {
    version: number;
    controlEpoch: number;
    policyEpoch?: number;
    syncedAt?: string;
    expectedSyncGeneration?: number;
    verifiedTargets?: VerifiedTargetSnapshot[];
  },
): OfflineGuardState {
  if (isEffectivelyOffline(prev)) {
    return {
      ...prev,
      phase: 'offline',
      versionSyncState: 'stale_offline',
      requiresServerRehydrate: true,
      sessionEpochVerified: false,
      targetSnapshotVerified: false,
      verifiedTargets: {},
      [targetVersionHistory]: null,
    };
  }

  if (prev.appLifecycleLocked) {
    return {
      ...prev,
      phase: 'reconnecting_resync_required',
      versionSyncState: 'rehydrate_required',
      requiresServerRehydrate: true,
      sessionEpochVerified: false,
      targetSnapshotVerified: false,
      verifiedTargets: {},
      [targetVersionHistory]: null,
    };
  }

  // Reject stale/interleaved rehydrate results from an earlier generation
  if (
    serverTruth.expectedSyncGeneration !== undefined &&
    serverTruth.expectedSyncGeneration !== prev.syncGeneration
  ) {
    return prev;
  }

  const nextTargets = collectVerifiedTargets(
    serverTruth.verifiedTargets ?? [],
    prev.syncGeneration,
  );
  if (nextTargets === null) return prev;

  // R0-03a Hard Invariant: NEVER unlock without verified target snapshots!
  if (Object.keys(nextTargets).length === 0) {
    return {
      ...prev,
      phase: 'reconnecting_resync_required',
      versionSyncState: 'rehydrate_required',
      requiresServerRehydrate: true,
      sessionEpochVerified: true,
      targetSnapshotVerified: false,
      lastPolicyEpoch: serverTruth.policyEpoch ?? prev.lastPolicyEpoch,
      lastControlEpoch: serverTruth.controlEpoch,
      verifiedTargets: {},
      [targetVersionHistory]: getTargetVersionHistory(prev),
    };
  }

  const history = advanceTargetVersionHistory(prev, nextTargets, serverTruth.version);
  if (history === null) return prev;

  return {
    ...prev,
    phase: 'online_verified',
    versionSyncState: 'authoritative',
    requiresServerRehydrate: false,
    sessionEpochVerified: true,
    targetSnapshotVerified: true,
    lastServerVersion: serverTruth.version,
    lastPolicyEpoch: serverTruth.policyEpoch ?? prev.lastPolicyEpoch,
    lastControlEpoch: serverTruth.controlEpoch,
    lastSyncedAt: serverTruth.syncedAt ?? new Date().toISOString(),
    verifiedTargets: nextTargets,
    [targetVersionHistory]: history,
  };
}

/**
 * Pure F07 gate evaluator for all approval, release, and submit controls.
 * Optionally enforces exact target-object version, SHA-256 digest, epoch, and
 * permission parity against the server-rehydrated `verifiedTargets` map.
 */
export function evaluateOfflineGuard(
  state: OfflineGuardState,
  _actionKind: GuardedActionKind,
  targetRequirement?: TargetRehydrateRequirement,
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
  if (state.appLifecycleLocked) {
    return {
      allowed: false,
      disabled: true,
      reasonCode: 'LIFECYCLE_BACKGROUND_LOCKED',
      bannerMessage: LIFECYCLE_LOCKED_BANNER_TEXT,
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
  if (
    !state.sessionEpochVerified ||
    !state.targetSnapshotVerified ||
    Object.keys(state.verifiedTargets).length === 0
  ) {
    return {
      allowed: false,
      disabled: true,
      reasonCode: 'TARGET_REHYDRATE_REQUIRED',
      bannerMessage: TARGET_REHYDRATE_REQUIRED_BANNER_TEXT,
      fakeLocalReceiptForbidden: true,
    };
  }

  if (targetRequirement) {
    const snap = state.verifiedTargets[targetRequirement.targetId];
    if (!snap || snap.syncGeneration !== state.syncGeneration) {
      return {
        allowed: false,
        disabled: true,
        reasonCode: 'TARGET_REHYDRATE_REQUIRED',
        bannerMessage: TARGET_REHYDRATE_REQUIRED_BANNER_TEXT,
        fakeLocalReceiptForbidden: true,
      };
    }
    if (snap.status === 'invalidated') {
      return {
        allowed: false,
        disabled: true,
        reasonCode: 'TARGET_DIGEST_OR_VERSION_MISMATCH',
        bannerMessage: '目标审批对象已在服务端失效，必须按最新版本重新查证',
        fakeLocalReceiptForbidden: true,
      };
    }
    if (
      targetRequirement.projectId &&
      snap.projectId !== targetRequirement.projectId
    ) {
      return {
        allowed: false,
        disabled: true,
        reasonCode: 'TARGET_DIGEST_OR_VERSION_MISMATCH',
        bannerMessage: '目标审批对象所属项目与服务端重读不一致，已阻断审批',
        fakeLocalReceiptForbidden: true,
      };
    }
    if (
      targetRequirement.expectedVersion !== undefined &&
      snap.version !== targetRequirement.expectedVersion
    ) {
      return {
        allowed: false,
        disabled: true,
        reasonCode: 'TARGET_DIGEST_OR_VERSION_MISMATCH',
        bannerMessage: `目标对象版本已变更（本地 v${targetRequirement.expectedVersion} ≠ 服务端 v${snap.version}），请重新核对后审批`,
        fakeLocalReceiptForbidden: true,
      };
    }
    if (
      targetRequirement.targetKind === 'deliverable_draft' &&
      (!isValidSha256Hex(snap.renderedSha256) ||
        (targetRequirement.expectedRenderedSha256 &&
          snap.renderedSha256 !== targetRequirement.expectedRenderedSha256))
    ) {
      return {
        allowed: false,
        disabled: true,
        reasonCode: 'TARGET_DIGEST_OR_VERSION_MISMATCH',
        bannerMessage: '目标草稿内容摘要（SHA-256）与服务端重读不一致，已阻断审批',
        fakeLocalReceiptForbidden: true,
      };
    }
    if (
      targetRequirement.expectedControlEpoch !== undefined &&
      snap.controlEpoch !== targetRequirement.expectedControlEpoch
    ) {
      return {
        allowed: false,
        disabled: true,
        reasonCode: 'TARGET_DIGEST_OR_VERSION_MISMATCH',
        bannerMessage: `目标对象控制纪元不一致（本地 E${targetRequirement.expectedControlEpoch} ≠ 服务端 E${snap.controlEpoch}），已阻断审批`,
        fakeLocalReceiptForbidden: true,
      };
    }
    if (
      targetRequirement.expectedPolicyEpoch !== undefined &&
      snap.policyEpoch !== targetRequirement.expectedPolicyEpoch
    ) {
      return {
        allowed: false,
        disabled: true,
        reasonCode: 'TARGET_DIGEST_OR_VERSION_MISMATCH',
        bannerMessage: `目标对象策略纪元不一致（本地 P${targetRequirement.expectedPolicyEpoch} ≠ 服务端 P${snap.policyEpoch}），已阻断审批`,
        fakeLocalReceiptForbidden: true,
      };
    }
    if (
      targetRequirement.requiredAction &&
      !snap.allowedActions.includes(targetRequirement.requiredAction)
    ) {
      return {
        allowed: false,
        disabled: true,
        reasonCode: 'TARGET_PERMISSION_DENIED',
        bannerMessage: `服务端权限重读未授予动作 ${targetRequirement.requiredAction}，审批已锁定`,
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

/**
 * Guarded action executor: guarantees zero fake local receipts are ever returned
 * when offline or waiting for post-reconnect server target re-read.
 */
export async function executeGuardedAction<TResult>(
  state: OfflineGuardState,
  actionKind: GuardedActionKind,
  executor: () => Promise<TResult>,
  targetRequirement?: TargetRehydrateRequirement,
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
  const decision = evaluateOfflineGuard(state, actionKind, targetRequirement);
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
