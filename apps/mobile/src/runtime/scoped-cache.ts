export interface CacheScope {
  tenantId: string;
  opportunityId: string;
}

type RevocationListener = (reason: string) => void;

function scopeKey(tenantId: string, opportunityId: string): string {
  // Array encoding preserves the boundary between arbitrary string IDs.
  return JSON.stringify([tenantId, opportunityId]);
}

/**
 * Tenant- and opportunity-scoped client cache (X2 / F02 / F06 / F07).
 * Prevents cross-tenant / cross-opportunity cache reuse and wipes completely on
 * 401, session expiry, device unbind, or control-plane revocation.
 */
export class ScopedCacheStore {
  private readonly entriesByScope = new Map<string, Map<string, unknown>>();
  private entryCount = 0;
  private readonly listeners = new Set<RevocationListener>();
  private revocationGeneration = 0;
  private lastRevocationReason: string | null = null;

  private requireScopeKey(scope: CacheScope, key: string): string {
    if (!scope.tenantId || !scope.opportunityId || !key) {
      throw new Error(
        'ScopedCacheStore requires non-empty tenantId, opportunityId, and key',
      );
    }
    return scopeKey(scope.tenantId, scope.opportunityId);
  }

  get<T>(scope: CacheScope, key: string): T | undefined {
    const id = this.requireScopeKey(scope, key);
    return this.entriesByScope.get(id)?.get(key) as T | undefined;
  }

  set<T>(scope: CacheScope, key: string, value: T): void {
    const id = this.requireScopeKey(scope, key);
    let entries = this.entriesByScope.get(id);
    if (!entries) {
      entries = new Map<string, unknown>();
      this.entriesByScope.set(id, entries);
    }
    if (!entries.has(key)) {
      this.entryCount += 1;
    }
    entries.set(key, value);
  }

  invalidateOpportunity(tenantId: string, opportunityId: string): number {
    const id = scopeKey(tenantId, opportunityId);
    const removed = this.entriesByScope.get(id)?.size ?? 0;
    this.entriesByScope.delete(id);
    this.entryCount -= removed;
    return removed;
  }

  clearAllOnRevocation(reason = 'session_revoked'): void {
    this.entriesByScope.clear();
    this.entryCount = 0;
    this.revocationGeneration += 1;
    this.lastRevocationReason = reason;
    for (const listener of this.listeners) {
      listener(reason);
    }
  }

  subscribeRevocation(listener: RevocationListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get size(): number {
    return this.entryCount;
  }

  get generation(): number {
    return this.revocationGeneration;
  }

  get revocationReason(): string | null {
    return this.lastRevocationReason;
  }
}

export const defaultScopedCache = new ScopedCacheStore();
