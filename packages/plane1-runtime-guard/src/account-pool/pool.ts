import { DEFAULT_SERIAL_BUCKET_KEY, SerialBucketContentionError, SerialBucketMutex, type SerialBucketLease } from '../serial-bucket-mutex.ts';
import type { QuotaCollectionResult } from '../types.ts';
import { Telemetry } from './telemetry.ts';
import { AccountPoolError, type AccountLease, type AccountRoute, type AccountScope, type PoolAccount, type PoolTarget,
  type PoolTrigger, type PoolTurn, type TurnBoundary, type TurnPin } from './types.ts';
import { check, legalRoute, scopeKey, validBuckets, validId } from './validation.ts';

interface Route {
  identity: AccountRoute;
  active: string;
  accounts: Map<string, Telemetry>;
  ids: Set<string>;
  runs: Set<string>;
  trigger?: PoolTrigger;
  blockedAtEpoch?: number;
}
type Options = Readonly<{ serialMutex: SerialBucketMutex; clock?: () => number; maxTelemetryAgeMs?: number }>;

export class AccountPool {
  readonly #scopes = new Map<string, Map<string, Route>>();
  readonly #owners = new Map<string, string>();
  readonly #options: Required<Options>;

  constructor(options: Options) {
    const { serialMutex, clock = Date.now, maxTelemetryAgeMs = 60_000 } = options ?? {};
    check(serialMutex instanceof SerialBucketMutex && typeof serialMutex.acquire === 'function');
    check(typeof clock === 'function' && Number.isFinite(maxTelemetryAgeMs) && maxTelemetryAgeMs > 0);
    this.#options = Object.freeze({ serialMutex, clock, maxTelemetryAgeMs });
  }

  #now() {
    try {
      const now = this.#options.clock();
      return Number.isFinite(now) && Math.abs(now) <= 8.64e15 ? now : NaN;
    } catch { return NaN; }
  }

  bind(scope: AccountScope, accounts: readonly [PoolAccount, ...PoolAccount[]]): void {
    const key = scopeKey(scope);
    check(Array.isArray(accounts), 'ERR_POOL_ACCOUNT');
    const snapshot = Array.from(accounts, (account: PoolAccount) => {
      check(account, 'ERR_POOL_ACCOUNT');
      const { driverId, providerFamily, accountId, bucketIds } = account;
      check(Array.isArray(bucketIds), 'ERR_POOL_ROUTE');
      return { driverId, providerFamily, accountId, bucketIds: [...bucketIds] };
    });
    check(snapshot[0], 'ERR_POOL_ACCOUNT');
    const { driverId, providerFamily, accountId: active, bucketIds } = snapshot[0];
    const routes = this.#scopes.get(key) ?? new Map<string, Route>();
    const identity = { driverId, providerFamily };
    check(legalRoute(identity) && validBuckets(bucketIds, providerFamily), 'ERR_POOL_ROUTE');
    check(!routes.has(providerFamily), 'ERR_POOL_CONFLICT');
    const owner = JSON.stringify([key, driverId]);
    const ids = new Set<string>(bucketIds);
    const slots = new Map<string, Telemetry>();
    for (const account of snapshot) {
      const { accountId, bucketIds } = account;
      check(validId(accountId), 'ERR_POOL_ACCOUNT');
      check(account.driverId === driverId && account.providerFamily === providerFamily &&
        bucketIds.length === ids.size && [...ids].every(id => bucketIds.includes(id)),
        'ERR_POOL_ROUTE');
      check(!slots.has(accountId) && (this.#owners.get(accountId) ?? owner) === owner, 'ERR_POOL_CONFLICT');
      slots.set(accountId, new Telemetry());
    }
    for (const id of slots.keys()) this.#owners.set(id, owner);
    routes.set(providerFamily, { identity, active, accounts: slots, ids, runs: new Set() });
    this.#scopes.set(key, routes);
  }

  #route(target: PoolTarget) {
    const routes = this.#scopes.get(scopeKey(target?.scope));
    check(routes, 'ERR_POOL_SCOPE');
    const route = routes.get(target.providerFamily);
    check(route && route.identity.driverId === target.driverId, 'ERR_POOL_ROUTE');
    return route;
  }

  ingest(target: PoolTarget, accountId: string, result: QuotaCollectionResult): void {
    const route = this.#route(target);
    const slot = route.accounts.get(accountId);
    check(slot, 'ERR_POOL_ACCOUNT');
    const trigger = slot.ingest(result, route.identity.driverId, route.ids, this.#now(), this.#options.maxTelemetryAgeMs);
    if (trigger && route.active === accountId && route.runs.size && route.trigger !== 'block_hard_cap') route.trigger = trigger;
  }

  // A trigger drains existing pins. Once blocked, only a newer healthy primary or a healthy spare can recover.
  #boundary(route: Route, now: number): TurnBoundary {
    if (!Number.isFinite(now)) return { kind: 'blocked', error: new AccountPoolError('ERR_POOL_INVALID') };
    const ttl = this.#options.maxTelemetryAgeMs;
    const primary = route.accounts.get(route.active)!;
    const trigger = route.trigger ?? primary.health(now, ttl);
    if (trigger instanceof AccountPoolError) return { kind: 'blocked', error: trigger };
    if (!trigger) return { kind: 'kept', accountId: route.active };
    route.trigger = trigger;
    if (route.runs.size) return { kind: 'blocked', error: new AccountPoolError('ERR_POOL_DRAINING') };
    const spare = [...route.accounts].find(([id, slot]) => id !== route.active && !slot.health(now, ttl));
    if (!spare) {
      route.blockedAtEpoch ??= primary.acceptedAt;
      if (primary.acceptedAt <= route.blockedAtEpoch || !primary.healthyOnArrival || primary.health(now, ttl)) {
        return { kind: 'blocked', error: new AccountPoolError('ERR_POOL_NO_STANDBY', trigger) };
      }
    }
    route.trigger = undefined;
    route.blockedAtEpoch = undefined;
    if (!spare) return { kind: 'kept', accountId: route.active };
    route.active = spare[0];
    return { kind: 'switched', accountId: route.active, trigger };
  }

  async acquireTurn(turn: PoolTurn): Promise<AccountLease> {
    const route = this.#route(turn);
    const { runId, signal } = turn;
    check(typeof runId === 'string' && /^[A-Za-z0-9._:-]{3,128}$/.test(runId));
    check(signal === undefined || signal instanceof AbortSignal);
    const admissible = () => {
      check(!signal?.aborted, 'ERR_POOL_ABORTED');
      check(!route.runs.has(runId), 'ERR_POOL_CONFLICT');
      check(!route.runs.size || !route.trigger, 'ERR_POOL_DRAINING');
    };
    let lock: SerialBucketLease | undefined;
    try {
      if (route.identity.providerFamily === '3p') {
        admissible();
        // Keep rejection evidence across retries. A switch still requires the shared lock.
        const copy = { ...route };
        const preview = this.#boundary(copy, this.#now());
        if (preview.kind === 'blocked') {
          route.trigger = copy.trigger;
          route.blockedAtEpoch = copy.blockedAtEpoch;
          throw preview.error;
        }
        lock = await this.#options.serialMutex.acquire({
          bucketKey: DEFAULT_SERIAL_BUCKET_KEY, holderId: runId, mode: 'reject', signal,
        });
      }
      const now = this.#now();
      admissible();
      check(!lock?.isReleased());
      const decision = this.#boundary(route, now);
      if (decision.kind === 'blocked') throw decision.error;
      const accountId = route.active;
      route.runs.add(runId);
      let result: TurnBoundary | undefined;
      const pin = Object.freeze({ ...route.identity, accountId, runId,
        isHeld: () => !result && !lock?.isReleased() });
      const release = () => {
        if (result) return result;
        route.runs.delete(runId);
        try {
          result = Object.freeze(route.runs.size ? { kind: 'held', accountId } : this.#boundary(route, this.#now()));
          return result;
        } finally { lock?.release(); }
      };
      return Object.freeze({ pin, release });
    } catch (err) {
      lock?.release();
      if (err instanceof SerialBucketContentionError && err.reason === 'queue_aborted') throw new AccountPoolError('ERR_POOL_ABORTED');
      throw err;
    }
  }

  async withTurn<T>(turn: PoolTurn, run: (pin: TurnPin) => Promise<T>): Promise<Readonly<{ value: T; boundary: TurnBoundary }>> {
    check(typeof run === 'function');
    check(turn, 'ERR_POOL_SCOPE');
    const { scope, driverId, providerFamily, runId, signal } = turn;
    const request = { scope, driverId, providerFamily, runId, signal };
    check(legalRoute(request), 'ERR_POOL_ROUTE');
    const lease = await this.acquireTurn(request);
    let value: T, boundary: TurnBoundary;
    try {
      check(!signal?.aborted, 'ERR_POOL_ABORTED');
      check(lease.pin.isHeld());
      value = await run(lease.pin);
    } finally { boundary = lease.release(); }
    return { value, boundary };
  }
}
