import {
  rehydrateMobileVersionTruth,
  type ServerDeliverableDiscoveryItem,
  type ServerInboxSyncItem,
} from './api';
import {
  isEffectivelyOffline,
  markLifecycleTransitionLocked,
  markVersionSyncStaleOffline,
  type OfflineGuardState,
  type VerifiedTargetSnapshot,
} from './offline-guard';
import type { ScopedCacheStore } from './scoped-cache';

export type AppLifecycleStatus = 'active' | 'background' | 'inactive' | 'unknown';

export interface ResumeRehydrateResult {
  action:
    | 'background_locked'
    | 'refreshed'
    | 'revoked_cleared'
    | 'deferred_offline'
    | 'noop';
  nextGuardState: OfflineGuardState;
  verifiedTargets?: VerifiedTargetSnapshot[];
  serverInboxItems?: ServerInboxSyncItem[];
  discoveredDeliverables?: ServerDeliverableDiscoveryItem[];
  sessionPolicyEpoch?: number;
  revocationReason?: string;
}

/**
 * Pure C01 / US-045 Privacy Curtain visibility predicate:
 * Renders an opaque privacy veil whenever the app is `inactive` or `background`,
 * OR while returning to foreground prior to authoritative auth/epoch verification.
 */
export function shouldShowPrivacyCurtain(params: {
  appState: AppLifecycleStatus;
  foregroundAuthPending: boolean;
}): boolean {
  if (params.appState === 'inactive' || params.appState === 'background') {
    return true;
  }
  return params.foregroundAuthPending;
}

/**
 * F07 + C01 Background <-> Foreground Lifecycle Controller:
 * - Immediately locks approvals & wipes verified target snapshots when moving to `inactive`/`background`
 * - On `background`/`inactive` -> `active` resume, performs FULL authoritative re-read
 *   (session + target drafts/opportunities + SHA-256 digests + permissions + epochs)
 *   via `rehydrateMobileVersionTruth` (NEVER unlocks on session `workRev+1` alone!)
 * - Clears all tenant/opportunity views & scoped cache on revocation (`401` or `CONTROL_EPOCH_STALE`)
 * - Keeps approvals hard-locked if device resumed while offline or target re-read fails
 */
export async function handleForegroundResume(params: {
  prevAppState: AppLifecycleStatus;
  nextAppState: AppLifecycleStatus;
  guardState: OfflineGuardState;
  cacheStore: ScopedCacheStore;
  baseUrl: string;
  sessionToken?: string | null;
  targetDraftIds?: string[];
  targetOpportunityIds?: string[];
  expectedSyncGeneration?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<ResumeRehydrateResult> {
  // Entering inactive or background: immediately lock approvals and invalidate target snapshots
  if (
    params.nextAppState === 'background' ||
    params.nextAppState === 'inactive'
  ) {
    return {
      action: 'background_locked',
      nextGuardState: markLifecycleTransitionLocked(params.guardState, true),
    };
  }

  const resumedFromBackground =
    (params.prevAppState === 'background' ||
      params.prevAppState === 'inactive') &&
    params.nextAppState === 'active';

  if (!resumedFromBackground) {
    return {
      action: 'noop',
      nextGuardState: params.guardState,
    };
  }

  // Lift background flag while keeping rehydrate hard-lock active until target re-read finishes
  const foregroundLocked = markLifecycleTransitionLocked(
    params.guardState,
    false,
  );

  if (isEffectivelyOffline(foregroundLocked)) {
    return {
      action: 'deferred_offline',
      nextGuardState: markVersionSyncStaleOffline(foregroundLocked),
    };
  }

  const rehydrated = await rehydrateMobileVersionTruth({
    baseUrl: params.baseUrl,
    guardState: foregroundLocked,
    sessionToken: params.sessionToken ?? null,
    targetDraftIds: params.targetDraftIds,
    targetOpportunityIds: params.targetOpportunityIds,
    expectedSyncGeneration:
      params.expectedSyncGeneration ?? foregroundLocked.syncGeneration,
    signal: params.signal,
    cacheStore: params.cacheStore,
    fetchImpl: params.fetchImpl,
  });

  if (rehydrated.revoked) {
    return {
      action: 'revoked_cleared',
      nextGuardState: rehydrated.nextGuardState,
      revocationReason: 'UNAUTHENTICATED_CLEAR_SCREEN',
    };
  }

  if (rehydrated.ok) {
    return {
      action: 'refreshed',
      nextGuardState: rehydrated.nextGuardState,
      verifiedTargets: rehydrated.verifiedTargets,
      serverInboxItems: rehydrated.serverInboxItems,
      discoveredDeliverables: rehydrated.discoveredDeliverables,
      sessionPolicyEpoch: rehydrated.sessionPolicyEpoch,
    };
  }

  return {
    action: 'deferred_offline',
    nextGuardState: rehydrated.nextGuardState,
  };
}
