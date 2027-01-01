import { DEFAULT_HARD_CAP_PERCENT, DEFAULT_VELOCITY_RED_PP, QuotaVelocityGuard } from '../quota-velocity-guard.ts';
import type { QuotaCollectionResult } from '../types.ts';
import { AccountPoolError, type AccountPoolCode, type PoolTrigger } from './types.ts';
import { check, isoMs, requiredReadings, validReset } from './validation.ts';

// One instance per physical account AND route. The guard never acquires the shared 3p lock.
export class Telemetry {
  readonly #guard = new QuotaVelocityGuard({ failClosedOnMissingTelemetry: true });
  #watermarks = new Map<string, number>();
  #quarantinedAt = -Infinity;
  #fault: AccountPoolCode | null = 'ERR_POOL_MISSING';
  // Strictly increasing batch times also identify the accepted epoch for blocked-route recovery.
  acceptedAt = -Infinity;
  healthyOnArrival = false;

  ingest(result: QuotaCollectionResult, driver: string, ids: Set<string>, now: number, ttl: number) {
    let batch = NaN;
    try {
      const snapshot = { ...result };
      batch = isoMs(snapshot.collectedAt);
      check(batch <= now);
      const { required, allResetsValidAtNow } = requiredReadings(snapshot, driver, ids, now);
      const times = new Map(required.map(b => [b.bucketId, Date.parse(b.collectedAt)]));
      const newer = [...times].filter(([id, ts]) => ts > (this.#watermarks.get(id) ?? -Infinity));
      const complete = snapshot.status === 'ok' && required.length === ids.size;
      const latest = Math.max(this.acceptedAt, this.#quarantinedAt);
      // Polls are dated at start. Order valid replays before judging availability at completion.
      if (!newer.length && batch <= (complete ? this.acceptedAt : latest)) return;
      check(complete, 'ERR_POOL_MISSING');
      // recordReadings skips old buckets individually. Commit only after the entire projection passes.
      check(allResetsValidAtNow && newer.length === ids.size && batch > latest);
      check(newer.every(([, ts]) => ts > this.#quarantinedAt));
      this.#guard.recordReadings(required);
      this.acceptedAt = batch;
      this.#watermarks = times;
      this.#fault = null;
    } catch (err) {
      if (Number.isFinite(now)) this.#quarantinedAt = Math.max(this.#quarantinedAt, batch <= now ? batch : now);
      this.#fault = err instanceof AccountPoolError ? err.code : 'ERR_POOL_INVALID';
      return;
    }
    const verdict = this.health(now, ttl);
    this.healthyOnArrival = verdict === null;
    if (typeof verdict === 'string') return verdict;
  }

  health(now: number, ttl: number): PoolTrigger | AccountPoolError | null {
    if (this.#fault) return new AccountPoolError(this.#fault);
    for (const ts of [this.acceptedAt, ...this.#watermarks.values()]) {
      if (ts > now) return new AccountPoolError('ERR_POOL_INVALID');
      if (now - ts >= ttl) return new AccountPoolError('ERR_POOL_STALE');
    }
    const { buckets } = this.#guard.getTrafficLightSnapshot(now);
    for (const b of buckets) {
      const values = [b.usedPercent, b.velocityExcessPp, b.paceExcessPp, b.sampleBurstExcessPp];
      if (!validReset(b.resetAt === null ? null : Date.parse(b.resetAt), b.window, now) ||
        values.some(v => v !== null && !Number.isFinite(v))) return new AccountPoolError('ERR_POOL_INVALID');
    }
    if (buckets.some(b => b.usedPercent >= DEFAULT_HARD_CAP_PERCENT)) return 'block_hard_cap';
    if (buckets.some(b => b.velocityExcessPp >= DEFAULT_VELOCITY_RED_PP)) return 'block_velocity_valve';
    // Without pace or burst evidence, usage itself bounds the maximum possible excess.
    if (buckets.some(b => b.paceExcessPp === null && b.sampleBurstExcessPp === null &&
      b.usedPercent >= DEFAULT_VELOCITY_RED_PP)) return new AccountPoolError('ERR_POOL_MISSING');
    return null;
  }
}
