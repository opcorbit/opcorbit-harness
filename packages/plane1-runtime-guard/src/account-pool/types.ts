import type { QuotaProviderFamily as Family } from '../types.ts';

export type AccountScope = Readonly<{ projectId: string; botId?: string } | { projectId?: never; botId: string }>;
type Routes = { [F in Family]: Readonly<{
  driverId: F extends 'gemini' | '3p' ? 'agy' : F;
  providerFamily: F;
}> };
type Bucket<F extends Family> = `${F}-${'5h' | 'daily' | 'weekly'}`;
export type AccountRoute = Routes[Family];
export type PoolAccount = { [F in Family]: Routes[F] & Readonly<{
  accountId: string;
  bucketIds: readonly [Bucket<F>, ...Bucket<F>[]];
}> }[Family];
export type PoolTarget = AccountRoute & Readonly<{ scope: AccountScope }>;
export type PoolTurn = PoolTarget & Readonly<{ runId: string; signal?: AbortSignal }>;
export type TurnPin = AccountRoute & Readonly<{ accountId: string; runId: string; isHeld(): boolean }>;
export type PoolTrigger = 'block_hard_cap' | 'block_velocity_valve';
export type AccountPoolCode =
  | 'ERR_POOL_SCOPE' | 'ERR_POOL_ACCOUNT' | 'ERR_POOL_ROUTE' | 'ERR_POOL_CONFLICT'
  | 'ERR_POOL_MISSING' | 'ERR_POOL_STALE' | 'ERR_POOL_INVALID'
  | 'ERR_POOL_DRAINING' | 'ERR_POOL_NO_STANDBY' | 'ERR_POOL_ABORTED';

export class AccountPoolError extends Error {
  readonly silentDowngradePermitted = false;
  readonly code: AccountPoolCode;
  readonly trigger?: PoolTrigger;
  constructor(code: AccountPoolCode, trigger?: PoolTrigger) {
    super(code);
    this.name = 'AccountPoolError';
    this.code = code;
    this.trigger = trigger;
  }
}

export type TurnBoundary = Readonly<
  { kind: 'held' | 'kept'; accountId: string } |
  { kind: 'switched'; accountId: string; trigger: PoolTrigger } |
  { kind: 'blocked'; error: AccountPoolError }
>;
export type AccountLease = Readonly<{ pin: TurnPin; release(): TurnBoundary }>;
