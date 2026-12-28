import {
  ServerVersionTruthSchema,
  opcorbitMobileFetch,
  type ServerVersionTruth,
} from './api';
import {
  completeServerRehydrate,
  isEffectivelyOffline,
  markVersionSyncStaleOffline,
  type OfflineGuardState,
} from './offline-guard';
import type { ScopedCacheStore } from './scoped-cache';

export type AppLifecycleStatus = 'active' | 'background' | 'inactive' | 'unknown';

export interface ResumeRehydrateResult {
  action: 'refreshed' | 'revoked_cleared' | 'deferred_offline' | 'noop';
  nextGuardState: OfflineGuardState;
  serverTruth?: ServerVersionTruth;
  revocationReason?: string;
}

/**
 * F07 Background -> Foreground Lifecycle Resume Controller:
 * - Detects background/inactive -> active transitions
 * - Immediately re-fetches authoritative `version` & `controlEpoch`
 * - Clears all tenant/opportunity views & scoped cache on revocation (`401` or `revoked: true`)
 * - Keeps approvals locked if device resumed while still offline
 */
export async function handleForegroundResume(params: {
  prevAppState: AppLifecycleStatus;
  nextAppState: AppLifecycleStatus;
  guardState: OfflineGuardState;
  cacheStore: ScopedCacheStore;
  baseUrl: string;
  sessionToken?: string | null;
  fetchImpl?: typeof fetch;
  fallbackTruthProvider?: () => Promise<ServerVersionTruth>;
}): Promise<ResumeRehydrateResult> {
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

  if (isEffectivelyOffline(params.guardState)) {
    return {
      action: 'deferred_offline',
      nextGuardState: markVersionSyncStaleOffline(params.guardState),
    };
  }

  const res = await opcorbitMobileFetch(
    '/api/v1/session/epoch',
    ServerVersionTruthSchema,
    {
      baseUrl: params.baseUrl,
      sessionToken: params.sessionToken,
      cacheStore: params.cacheStore,
      fetchImpl: params.fetchImpl,
    },
  );

  if (res.ok) {
    if (res.data.revoked) {
      params.cacheStore.clearAllOnRevocation('control_epoch_revoked_on_resume');
      return {
        action: 'revoked_cleared',
        nextGuardState: {
          ...params.guardState,
          requiresServerRehydrate: true,
        },
        serverTruth: res.data,
        revocationReason: 'control_epoch_revoked_on_resume',
      };
    }

    const nextGuardState = completeServerRehydrate(params.guardState, {
      version: res.data.version,
      controlEpoch: res.data.controlEpoch,
      syncedAt: res.data.syncedAt,
    });
    return {
      action: 'refreshed',
      nextGuardState,
      serverTruth: res.data,
    };
  }

  // Revocation or epoch staleness from server -> clear screen immediately
  if (
    res.status === 401 ||
    res.error.clearClientCache ||
    res.error.code === 'UNAUTHENTICATED_CLEAR_SCREEN' ||
    res.error.code === 'CONTROL_EPOCH_STALE'
  ) {
    params.cacheStore.clearAllOnRevocation(res.error.code);
    return {
      action: 'revoked_cleared',
      nextGuardState: {
        ...params.guardState,
        requiresServerRehydrate: true,
      },
      revocationReason: res.error.code,
    };
  }

  // Optional synthetic demo fallback only when explicitly provided (never fabricates revocation clearance)
  if (params.fallbackTruthProvider) {
    const truth = await params.fallbackTruthProvider();
    if (truth.revoked) {
      params.cacheStore.clearAllOnRevocation('fallback_revoked');
      return {
        action: 'revoked_cleared',
        nextGuardState: {
          ...params.guardState,
          requiresServerRehydrate: true,
        },
        serverTruth: truth,
        revocationReason: 'fallback_revoked',
      };
    }
    return {
      action: 'refreshed',
      nextGuardState: completeServerRehydrate(params.guardState, truth),
      serverTruth: truth,
    };
  }

  // Fail-closed (P1-4): mark versionSyncState='stale_offline' and keep approvals hard-locked
  return {
    action: 'deferred_offline',
    nextGuardState: markVersionSyncStaleOffline(params.guardState),
  };
}
