import { expect, it, vi } from 'vitest';
import {
  FencingTokenLostError,
  InMemoryLeaseStore,
  PLANE1,
  PostgresLeaseStore,
  SingleActiveLeaseCoordinator,
  VirtualClock,
  createSignedCutoverReceipt,
  type LeaseExecutionContext,
  type LeaseStore,
  type PgLeaseExecutor,
  type PgTransactionClient,
  type RunStatus,
} from '../src/index.js';

const epoch = Date.parse('2026-12-28T00:00:00.000Z');
const jobId = 'synthetic-job';
const firstKey = 'first-slot';
const firstHolder = 'executor-a';
const secondHolder = 'executor-b';
const syntheticSigningInput = 'r7k-offline-fixture-only';

type StoreKind = 'pg-date' | 'pg-text' | 'memory';
type Timestamp = Date | string;
type Row = Record<string, unknown>;
type SyntheticRun = Row & { status: RunStatus; run_id: string };

function sqlText(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Expected SQL text argument');
  return value;
}

// Models driver row shapes and the store's query protocol with local state.
// No SQL engine, locking, or database constraint behavior is claimed.
class SyntheticPg implements PgLeaseExecutor {
  private readonly lease: Row = {
    job_id: jobId,
    owner_plane: 'ooh_plane1',
    holder_id: null,
    active_run_id: null,
    fencing_token: 0,
    lease_acquired_at: null,
    lease_expires_at: null,
    last_heartbeat_at: null,
    last_idempotency_key: null,
    cutover_approval_receipt: 'synthetic-approval',
  };

  private readonly runs = new Map<string, SyntheticRun>();

  constructor(private readonly mode: 'pg-date' | 'pg-text') {}

  private timestamp(value: unknown): Timestamp {
    const iso = sqlText(value);
    return this.mode === 'pg-date' ? new Date(iso) : iso;
  }

  async withTransaction<T>(fn: (tx: PgTransactionClient) => Promise<T>): Promise<T> {
    return fn(this);
  }

  async query<TResult extends Row>(
    statement: string,
    args: readonly unknown[] = [],
  ): Promise<{ rows: TResult[] }> {
    return { rows: this.dispatch(statement.replace(/\s+/g, ' ').trim(), args) as TResult[] };
  }

  private dispatch(sql: string, args: readonly unknown[]): Row[] {
    const [a, b, c, d, e, f, g, h, i, j] = args;

    if (sql.startsWith('SELECT') && sql.includes('FROM plane1.automation_leases')) {
      if (a !== this.lease.job_id) return [];
      if (sql.startsWith('SELECT job_id FROM')) {
        const holder = sql.includes('holder_id = $3') ? c : this.lease.holder_id;
        return this.matchesLease(a, holder, b, sql, args) ? [{ job_id: a }] : [];
      }
      return [{ ...this.lease }];
    }

    if (sql.startsWith('SELECT') && sql.includes('FROM plane1.automation_runs')) {
      const runs = [...this.runs.values()].filter((run) => run.job_id === a);
      if (sql.startsWith('SELECT *')) return runs.map((run) => ({ ...run }));
      return runs.filter((run) =>
        run.idempotency_key === b && (run.status === 'running' || run.status === 'succeeded'),
      ).slice(0, 1);
    }

    if (sql.startsWith('UPDATE plane1.automation_leases SET holder_id = $2')) {
      Object.assign(this.lease, {
        holder_id: b,
        active_run_id: c,
        fencing_token: d,
        lease_acquired_at: this.timestamp(e),
        lease_expires_at: this.timestamp(f),
        last_heartbeat_at: this.timestamp(e),
        last_idempotency_key: g,
      });
      return [];
    }

    if (sql.startsWith('UPDATE plane1.automation_leases SET lease_expires_at = $4')) {
      if (!this.matchesLease(a, b, c, sql, args)) return [];
      this.lease.lease_expires_at = this.timestamp(d);
      this.lease.last_heartbeat_at = this.timestamp(e);
      return [{ job_id: a }];
    }

    if (sql.startsWith('UPDATE plane1.automation_leases SET holder_id = NULL')) {
      if (!this.matchesLease(a, b, c, sql, args)) return [];
      Object.assign(this.lease, {
        holder_id: null,
        active_run_id: null,
        lease_acquired_at: null,
        lease_expires_at: null,
        last_heartbeat_at: null,
      });
      return [{ job_id: a }];
    }

    if (sql.startsWith('UPDATE plane1.automation_runs')) {
      const run = this.runs.get(sqlText(a));
      if (run?.status !== 'running') return [];
      if (sql.includes("SET status = 'failed_expired'")) {
        run.status = 'failed_expired';
        run.finished_at = this.timestamp(b);
        run.error_message = 'lease_expired_holder_inactive';
        return sql.includes('RETURNING') ? [{ ...run }] : [];
      }
      run.status = sqlText(b) as RunStatus;
      run.finished_at = this.timestamp(c);
      run.error_message = d;
      return [];
    }

    if (sql.startsWith('INSERT INTO plane1.automation_runs')) {
      const status = sql.match(/\$6, '([a-z_]+)'/)?.[1] as RunStatus | undefined;
      if (!status) throw new Error('Missing synthetic run status');
      const running = status === 'running';
      if (running && [...this.runs.values()].some((run) =>
        run.job_id === b && run.idempotency_key === c &&
        (run.status === 'running' || run.status === 'succeeded'),
      )) {
        throw new Error('Synthetic duplicate active or succeeded run');
      }
      this.runs.set(sqlText(a), {
        run_id: sqlText(a),
        job_id: b,
        plane: PLANE1,
        owner_plane: this.lease.owner_plane,
        idempotency_key: c,
        fencing_token: d,
        holder_id: e,
        trigger_source: f,
        status,
        scheduled_slot: g === null ? null : this.timestamp(g),
        started_at: this.timestamp(h),
        finished_at: running ? null : this.timestamp(h),
        error_message: running ? null : i,
        metadata: JSON.parse(sqlText(running ? i : j)) as unknown,
      });
      return [];
    }

    throw new Error(`Unsupported synthetic query: ${sql}`);
  }

  private matchesLease(
    job: unknown,
    holder: unknown,
    token: unknown,
    sql: string,
    args: readonly unknown[],
  ): boolean {
    if (job !== this.lease.job_id || holder === null || holder !== this.lease.holder_id ||
      token !== this.lease.fencing_token || this.lease.owner_plane !== 'ooh_plane1') {
      return false;
    }

    const cutoff = sql.match(/lease_expires_at > \$(\d+)/)?.[1];
    if (cutoff === undefined) return true;

    const expires = this.lease.lease_expires_at;
    const expiryMs = expires instanceof Date ? expires.valueOf() : Date.parse(sqlText(expires));
    return expiryMs > Date.parse(sqlText(args[Number(cutoff) - 1]));
  }
}

async function fixture(kind: StoreKind, start: number, oldHolderAlive = false) {
  const store: LeaseStore = kind === 'memory'
    ? new InMemoryLeaseStore()
    : new PostgresLeaseStore(new SyntheticPg(kind));
  const clock = new VirtualClock(start);
  const first = new SingleActiveLeaseCoordinator({
    store, clock, cutoverReceiptSigningSecret: syntheticSigningInput,
  });
  const probes: string[] = [];
  const second = new SingleActiveLeaseCoordinator({
    store,
    clock,
    isHolderAlive: (holder) => {
      probes.push(holder.holderId);
      return oldHolderAlive;
    },
  });
  if (kind === 'memory') {
    await first.registerJob({
      plane: PLANE1,
      jobId,
      displayName: 'Synthetic job',
      scheduleKind: 'webhook',
      initialOwnerPlane: 'ooh_plane1',
      cutoverApprovalReceipt: createSignedCutoverReceipt(syntheticSigningInput, {
        jobId,
        approvedBy: 'synthetic-approver',
        nowMs: start,
        receiptId: 'r7k-fixture-receipt',
        nonce: 'r7k-fixture-nonce',
      }),
    });
  }
  return { store, clock, first, second, probes };
}

function attempt(
  coordinator: SingleActiveLeaseCoordinator,
  holderId: string,
  idempotencyKey: string,
  leaseTtlMs: number,
  handler: (ctx: LeaseExecutionContext) => Promise<string> | string = () => holderId,
  autoRenew = false,
) {
  return coordinator.tryAcquireAndRun({
    plane: PLANE1,
    jobId,
    holderId,
    idempotencyKey,
    triggerSource: 'manual_replay',
    leaseTtlMs,
    autoRenew,
    handler,
  });
}

type AttemptResult = Awaited<ReturnType<typeof attempt>>;

function hold(
  coordinator: SingleActiveLeaseCoordinator,
  holder: string,
  key: string,
  ttl: number,
  autoRenew = false,
) {
  const entered = Promise.withResolvers<LeaseExecutionContext>();
  const release = Promise.withResolvers<void>();
  const result = attempt(coordinator, holder, key, ttl, async (ctx) => {
    entered.resolve(ctx);
    await release.promise;
    return holder;
  }, autoRenew);
  return { arrival: Promise.race([entered.promise, result]), result, finish: release.resolve };
}

function requireContext(arrival: LeaseExecutionContext | AttemptResult): LeaseExecutionContext {
  if ('outcome' in arrival) throw new Error(`Expected an active handler, got ${arrival.outcome}`);
  return arrival;
}

function renew(coordinator: SingleActiveLeaseCoordinator, ctx: LeaseExecutionContext, ttl: number) {
  return coordinator.renewLease({
    plane: PLANE1, jobId, holderId: ctx.holderId, fencingToken: ctx.fencingToken, leaseTtlMs: ttl,
  });
}

it.each([
  { startMs: 0, remainingMs: 1 },
  { startMs: 675, remainingMs: 676 },
])('original control: blocks takeover with $remainingMs ms remaining from .$startMs', async ({
  startMs, remainingMs,
}) => {
  const { first, second, clock, probes } = await fixture('pg-date', epoch + startMs);
  const old = hold(first, firstHolder, firstKey, 60_000);
  try {
    await old.arrival.then(requireContext);
    clock.advanceBy(60_000 - remainingMs);
    const result = await attempt(second, secondHolder, 'other-slot', 60_000);
    expect(result).toMatchObject({ executed: false, outcome: 'rejected_lease_conflict' });
    expect(probes).toEqual([]);
  } finally {
    old.finish();
    await old.result;
  }
});

it.each([675, 1])('keeps the second executor out with %i ms remaining on a .675 start', async (remainingMs) => {
  const start = epoch + 675;
  const { first, second, clock, store, probes } = await fixture('pg-date', start);
  const old = hold(first, firstHolder, firstKey, 60_000);
  const effects: string[] = [];
  try {
    const ctx = await old.arrival.then(requireContext);
    clock.advanceBy(60_000 - remainingMs);
    const result = await attempt(second, secondHolder, 'other-slot', 60_000, async (other) =>
      other.commitSideEffect(() => {
        effects.push(other.holderId);
        return other.holderId;
      }),
    );
    expect(result).toMatchObject({
      executed: false, outcome: 'rejected_lease_conflict', currentHolderId: firstHolder,
      leaseExpiresAtMs: start + 60_000,
    });
    expect(effects).toEqual([]);
    expect(probes).toEqual([]);
    expect(await ctx.isFencingTokenCurrent()).toBe(true);
    expect(await store.getLease(jobId)).toMatchObject({
      holderId: firstHolder, activeRunId: ctx.runId, fencingToken: ctx.fencingToken,
      leaseAcquiredAtMs: start, lastHeartbeatAtMs: start, leaseExpiresAtMs: start + 60_000,
    });
    expect((await store.listRuns(jobId)).find((run) => run.runId === ctx.runId)).toMatchObject({
      status: 'running', startedAtMs: start,
    });
  } finally {
    old.finish();
    await old.result;
  }
  expect(await old.result).toMatchObject({ executed: true, outcome: 'succeeded' });
});

it.each(['pg-date', 'memory'] as const)('accepts an automatic heartbeat before expiry and rejects a delayed one at equality (%s)', async (kind) => {
  const start = epoch + 675;
  const { first, second, clock, store } = await fixture(kind, start);
  const old = hold(first, firstHolder, firstKey, 60_000, true);
  try {
    const ctx = await old.arrival.then(requireContext);
    clock.advanceBy(20_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(ctx.getRenewalCount()).toBe(1);
    expect(ctx.getLeaseExpiresAtMs()).toBe(start + 80_000);
    expect(await store.getLease(jobId)).toMatchObject({
      lastHeartbeatAtMs: start + 20_000, leaseExpiresAtMs: start + 80_000,
    });

    clock.simulateSleep(40_000);
    expect(await attempt(second, secondHolder, 'other-slot', 60_000)).toMatchObject({
      executed: false, outcome: 'rejected_lease_conflict', leaseExpiresAtMs: start + 80_000,
    });
    clock.simulateSleep(20_000);
    clock.flushDueTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(ctx.getRenewalCount()).toBe(1);
    expect(ctx.signal.aborted).toBe(true);
    expect(ctx.signal.reason).toBeInstanceOf(FencingTokenLostError);
    expect(await store.getLease(jobId)).toMatchObject({ leaseExpiresAtMs: start + 80_000 });
  } finally {
    old.finish();
    await old.result;
  }
  expect(await old.result).toMatchObject({ executed: true, outcome: 'failed' });
});

it.each(['pg-date', 'memory'] as const)('refuses a success commit when a valid probe becomes stale at equality (%s)', async (kind) => {
  const start = epoch + 675;
  const { first, second, clock, store } = await fixture(kind, start);
  const old = hold(first, firstHolder, firstKey, 60_000);
  const originalProbe = store.isFencingTokenCurrent.bind(store);
  const probe = vi.spyOn(store, 'isFencingTokenCurrent').mockImplementation(async (...args) => {
    const current = await originalProbe(...args);
    // Advance after the real check returns, before the coordinator commits.
    clock.advanceBy(1);
    return current;
  });
  try {
    const ctx = await old.arrival.then(requireContext);
    clock.advanceBy(59_999);
    old.finish();
    expect(await old.result).toMatchObject({
      executed: true, outcome: 'failed', error: expect.any(FencingTokenLostError),
    });
    expect(clock.now()).toBe(start + 60_000);
    expect(ctx.signal.reason).toBeInstanceOf(FencingTokenLostError);
    expect((await store.listRuns(jobId)).find((run) => run.runId === ctx.runId)).toMatchObject({
      status: 'failed', finishedAtMs: start + 60_000,
    });
  } finally {
    old.finish();
    await old.result;
    probe.mockRestore();
  }
  expect(await attempt(second, secondHolder, firstKey, 60_000)).toMatchObject({
    executed: true, outcome: 'succeeded',
  });
});

interface Scenario {
  readonly startMs: number;
  readonly ttl: number;
  readonly delta: number;
  readonly sameKey: boolean;
  readonly renewBeforeExpiry: boolean;
  readonly oldHolderAlive: boolean;
}

async function checkScenario(kind: StoreKind, scenario: Scenario, signature: string) {
  const { startMs, ttl, delta, sameKey, renewBeforeExpiry, oldHolderAlive } = scenario;
  const start = epoch + startMs;
  const { first, second, clock, store, probes } = await fixture(kind, start, oldHolderAlive);
  const key = sameKey ? firstKey : 'other-slot';
  const liveAtAttempt = delta < 0;
  const expectedTakeover = !liveAtAttempt && !oldHolderAlive;
  const renewedTtl = ttl + 117;
  const deadline = renewBeforeExpiry ? start + ttl - 1 + renewedTtl : start + ttl;
  const old = hold(first, firstHolder, firstKey, ttl);
  let contender: ReturnType<typeof hold> | undefined;

  try {
    const ctx = await old.arrival.then(requireContext);
    if (renewBeforeExpiry) {
      clock.advanceBy(ttl - 1);
      expect(await renew(first, ctx, renewedTtl), signature).toEqual({
        renewed: true, leaseExpiresAtMs: deadline,
      });
    }
    clock.advanceBy(deadline + delta - clock.now());
    contender = hold(second, secondHolder, key, ttl);
    const arrival = await contender.arrival;

    expect(probes, signature).toEqual(liveAtAttempt ? [] : [firstHolder]);
    expect(await ctx.isFencingTokenCurrent(), signature).toBe(liveAtAttempt);
    if (expectedTakeover) {
      const successor = requireContext(arrival);
      expect(successor.fencingToken, signature).toBe(ctx.fencingToken + 1);
      expect(successor.leaseExpiresAtMs, signature).toBe(deadline + delta + ttl);
      expect(await successor.commitSideEffect(() => secondHolder), signature).toBe(secondHolder);
    } else if (liveAtAttempt && sameKey) {
      expect(arrival, signature).toMatchObject({
        executed: false, outcome: 'rejected_duplicate', existingRunId: ctx.runId, existingStatus: 'running',
      });
    } else {
      expect(arrival, signature).toMatchObject({
        executed: false, outcome: 'rejected_lease_conflict', leaseExpiresAtMs: deadline,
        currentHolderId: firstHolder,
        ...(!liveAtAttempt ? { reason: 'previous_holder_still_alive' } : {}),
      });
    }

    let effects = 0;
    const effect = () => ++effects;
    if (liveAtAttempt) {
      expect(await ctx.commitSideEffect(effect), signature).toBe(1);
    } else {
      expect(await renew(first, ctx, ttl), signature).toEqual({ renewed: false, leaseExpiresAtMs: null });
      await expect(ctx.commitSideEffect(effect), signature).rejects.toBeInstanceOf(FencingTokenLostError);
      expect(effects, signature).toBe(0);
      expect(ctx.signal.aborted, signature).toBe(true);
    }

    old.finish();
    expect(await old.result, signature).toMatchObject({
      executed: true, outcome: liveAtAttempt ? 'succeeded' : 'failed',
    });
    if (expectedTakeover) {
      const successor = requireContext(arrival);
      expect(await store.getLease(jobId), signature).toMatchObject({
        holderId: secondHolder, activeRunId: successor.runId, fencingToken: successor.fencingToken,
      });
      expect((await store.listRuns(jobId)).find((run) => run.runId === ctx.runId), signature)
        .toMatchObject({ status: 'failed_expired', finishedAtMs: deadline + delta });
      contender.finish();
      expect(await contender.result, signature).toMatchObject({
        outcome: 'succeeded', recoveredFromRunId: sameKey ? ctx.runId : null,
      });
    }

    if (liveAtAttempt || expectedTakeover) {
      const successfulKey = expectedTakeover ? key : firstKey;
      const successfulRunId = expectedTakeover ? requireContext(arrival).runId : ctx.runId;
      expect(await attempt(second, secondHolder, successfulKey, ttl), signature).toMatchObject({
        executed: false, outcome: 'rejected_duplicate',
        existingRunId: successfulRunId, existingStatus: 'succeeded',
      });
    }
  } finally {
    old.finish();
    contender?.finish();
    await Promise.all([old.result, contender?.result]);
  }
}

function* businessScenarios(): Generator<Scenario> {
  for (const startMs of [0, 231, 675, 999])
    for (const ttl of [120, 1_000, 10_501, 30_000, 60_000])
      for (const delta of [-75, -5, -1, 0, 1, 5, 74, 675, 1_000, 60_000])
        for (const sameKey of [false, true])
          for (const renewBeforeExpiry of [false, true])
            for (const oldHolderAlive of delta < 0 ? [false] : [false, true]) {
              yield { startMs, ttl, delta, sameKey, renewBeforeExpiry, oldHolderAlive };
            }
}

it('checks unique deterministic business combinations against the deadline and ownership contract', async () => {
  const seen = new Set<string>();
  for (const scenario of businessScenarios()) {
    const signature = JSON.stringify(scenario);
    expect(seen.has(signature)).toBe(false);
    for (const kind of ['pg-date', 'pg-text', 'memory'] as const) {
      await checkScenario(kind, scenario, `${kind} ${signature}`);
    }
    seen.add(signature);
  }
  expect(seen.size).toBe(1_360);
  console.log(`R7K_CASES=${seen.size}`);
}, 30_000);
