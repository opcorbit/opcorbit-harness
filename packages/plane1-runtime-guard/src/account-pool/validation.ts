import { FIVE_HOURS_MS, ONE_DAY_MS, ONE_WEEK_MS } from '../quota-collectors.ts';
import type { QuotaBucketReading, QuotaCollectionResult } from '../types.ts';
import { AccountPoolError, type AccountPoolCode, type AccountRoute, type AccountScope } from './types.ts';

export function check(condition: unknown, code: AccountPoolCode = 'ERR_POOL_INVALID'): asserts condition {
  if (!condition) throw new AccountPoolError(code);
}

export const validId = (id: unknown) => typeof id === 'string' && !!id && id.trim() === id && !/\p{Cc}/u.test(id);

export function scopeKey(scope: AccountScope): string {
  const { projectId, botId } = scope ?? {};
  check((projectId !== undefined || botId !== undefined) && [projectId, botId].every(
    id => id === undefined || validId(id)), 'ERR_POOL_SCOPE');
  return JSON.stringify([projectId, botId]);
}

export function legalRoute(route: { driverId: string; providerFamily: string }): route is AccountRoute {
  const { driverId: driver, providerFamily: family } = route;
  return driver === 'agy' ? family === 'gemini' || family === '3p'
    : (driver === 'codex' || driver === 'grok') && family === driver;
}

const windows = new Map([['5h', FIVE_HOURS_MS], ['daily', ONE_DAY_MS], ['weekly', ONE_WEEK_MS]]);
export const validReset = (reset: number | null, window: string, now: number) =>
  reset === null || (now < reset && reset - now <= (windows.get(window) ?? 0));

export function validBuckets(ids: readonly string[], family: string) {
  return Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length &&
    [...ids].every(id => [...windows.keys()].some(window => id === family + '-' + window));
}

// Date.parse alone also accepts local times and rolls impossible days into the next month.
export function isoMs(value: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(value.slice(0, 10)).toISOString().startsWith(value.slice(0, 10)) ? ms : NaN;
}

export function requiredReadings(result: QuotaCollectionResult, driver: string, ids: Set<string>, now: number) {
  check(result.sourceCli === driver && Number.isFinite(result.latencyMs) && result.latencyMs >= 0);
  check(Array.isArray(result.buckets) && ['ok', 'degraded', 'timeout', 'unavailable'].includes(result.status));
  check((result.degradedReason === null || typeof result.degradedReason === 'string') &&
    (result.rawSummary === undefined || typeof result.rawSummary === 'string'));
  const seen = new Set<string>();
  const required: QuotaBucketReading[] = [];
  let allResetsValidAtNow = true;
  for (const input of result.buckets) {
    const b: QuotaBucketReading = { ...input };
    const { bucketId, sourceCli, providerFamily, window, usedPercent, remainingPercent, resetAt } = b;
    check(!seen.has(bucketId) && sourceCli === driver && legalRoute({ driverId: sourceCli, providerFamily }));
    seen.add(bucketId);
    check(windows.has(window) && windows.get(window) === b.windowDurationMs && bucketId === providerFamily + '-' + window);
    check([usedPercent, remainingPercent].every(p => Number.isFinite(p) && p >= 0 && p <= 100));
    check(Math.abs(usedPercent + remainingPercent - 100) <= 0.02);
    const observed = isoMs(b.collectedAt);
    check(observed <= now && (b.label === undefined || typeof b.label === 'string'));
    const reset = resetAt === null ? null : isoMs(resetAt);
    check(validReset(reset, window, observed));
    if (!ids.has(bucketId)) continue;
    allResetsValidAtNow &&= validReset(reset, window, now);
    required.push({ ...b, resetAt: reset === null ? null : new Date(reset).toISOString() });
  }
  return { required, allResetsValidAtNow };
}
