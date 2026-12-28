export interface CacheScope {
  tenantId: string;
  opportunityId: string;
}

type RevocationListener = () => void;

/**
 * Tenant- and opportunity-scoped client cache (X2 · US-001, US-003, US-045, F02, F06).
 * Prevents cross-tenant / cross-opportunity cache reuse and wipes completely on
 * session expiry, device unbind, or control-plane revocation.
 */
export class ScopedCacheStore {
  private readonly entries = new Map<string, unknown>();
  private readonly listeners = new Set<RevocationListener>();
  private revocationGeneration = 0;

  private makeKey(scope: CacheScope, key: string): string {
    if (!scope.tenantId || !scope.opportunityId || !key) {
      throw new Error(
        'ScopedCacheStore requires non-empty tenantId, opportunityId, and key',
      );
    }
    return `${scope.tenantId}::${scope.opportunityId}::${key}`;
  }

  get<T>(scope: CacheScope, key: string): T | undefined {
    return this.entries.get(this.makeKey(scope, key)) as T | undefined;
  }

  set<T>(scope: CacheScope, key: string, value: T): void {
    this.entries.set(this.makeKey(scope, key), value);
  }

  invalidateOpportunity(tenantId: string, opportunityId: string): number {
    const prefix = `${tenantId}::${opportunityId}::`;
    let removed = 0;
    for (const k of Array.from(this.entries.keys())) {
      if (k.startsWith(prefix)) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  clearAllOnRevocation(): void {
    this.entries.clear();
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
    return this.entries.size;
  }

  get generation(): number {
    return this.revocationGeneration;
  }
}

export const defaultScopedCache = new ScopedCacheStore();
