export interface CacheScope {
  tenantId: string;
  opportunityId: string;
}

type RevocationListener = () => void;

function encodeScope(tenantId: string, opportunityId: string): string {
  return JSON.stringify([tenantId, opportunityId]);
}

/**
 * Tenant- and opportunity-scoped client cache (X2 · US-001, US-003, US-045, F02, F06).
 * Prevents cross-tenant / cross-opportunity cache reuse and wipes completely on
 * session expiry, device unbind, or control-plane revocation.
 */
export class ScopedCacheStore {
  private readonly entriesByScope = new Map<string, Map<string, unknown>>();
  private readonly listeners = new Set<RevocationListener>();
  private entryCount = 0;
  private revocationGeneration = 0;

  private entryScopeKey(scope: CacheScope, key: string): string {
    if (!scope.tenantId || !scope.opportunityId || !key) {
      throw new Error(
        'ScopedCacheStore requires non-empty tenantId, opportunityId, and key',
      );
    }
    return encodeScope(scope.tenantId, scope.opportunityId);
  }

  get<T>(scope: CacheScope, key: string): T | undefined {
    return this.entriesByScope.get(this.entryScopeKey(scope, key))?.get(key) as T | undefined;
  }

  set<T>(scope: CacheScope, key: string, value: T): void {
    const scopeKey = this.entryScopeKey(scope, key);
    let entries = this.entriesByScope.get(scopeKey);
    if (!entries) {
      entries = new Map();
      this.entriesByScope.set(scopeKey, entries);
    }
    if (!entries.has(key)) this.entryCount += 1;
    entries.set(key, value);
  }

  invalidateOpportunity(tenantId: string, opportunityId: string): number {
    const scopeKey = encodeScope(tenantId, opportunityId);
    const entries = this.entriesByScope.get(scopeKey);
    if (!entries) return 0;
    this.entriesByScope.delete(scopeKey);
    this.entryCount -= entries.size;
    return entries.size;
  }

  clearAllOnRevocation(): void {
    this.entriesByScope.clear();
    this.entryCount = 0;
    this.revocationGeneration += 1;
    for (const listener of this.listeners) {
      listener();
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
}

export const defaultScopedCache = new ScopedCacheStore();
