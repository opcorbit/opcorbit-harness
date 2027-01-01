import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { isPidAlive, ProcessGroupKillSlaError } from '../../plane1-runtime-guard/src/process-group-supervisor';
import { FileBackedSessionFenceStore, SessionFenceRegistry } from '../../plane1-runtime-guard/src/session-fence';
import type { SessionFenceRecord } from '../../plane1-runtime-guard/src/session-fence';
import type { QuotaBucketReading } from '../../plane1-runtime-guard/src/types';
import { computeBusinessBatchCardDigest, createBusinessBatchTaskAdapter, createDefaultMipRuntime, PlanCycleError, sha256 } from '../src';
import type { BusinessBatchDecisionCard, BusinessBatchItemExecutor, BusinessBatchTaskItem, DefaultMipRuntime,
  DefaultMipRuntimeOptions, ParallelPool, WorkerCommand } from '../src';
import { poll } from './helpers/local-git-harness';

function reading(now: number, usedPercent = 40, minutesLeft = 50): QuotaBucketReading {
  return { providerFamily: 'gemini', sourceCli: 'agy', bucketId: 'gemini-5h', window: '5h',
    usedPercent, remainingPercent: 100 - usedPercent, windowDurationMs: 100 * 60_000,
    resetAt: new Date(now + minutesLeft * 60_000).toISOString(), collectedAt: new Date(now).toISOString() };
}
const runtimes: DefaultMipRuntime[] = [];
function runtime(options: DefaultMipRuntimeOptions = {}) {
  const rt = createDefaultMipRuntime({ pollIntervalMs: 25, ...options });
  runtimes.push(rt);
  rt.recordQuotaReadings([reading(options.clock?.() ?? Date.now())]);
  return rt;
}
afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.dispose();
});

const node = (code: string): WorkerCommand => ({ command: process.execPath, args: ['-e', code] });
const shortCommand: BusinessBatchItemExecutor = {
  kind: 'command', command: node('setTimeout(() => console.log(JSON.stringify({ total: 123 })), 120)'),
};
function task(taskId: string, conflictDomains = [taskId], executor: BusinessBatchItemExecutor = shortCommand, dependsOnTaskIds?: string[]): BusinessBatchTaskItem {
  return { taskId, title: 'Check ' + taskId, conflictDomains, executor, dependsOnTaskIds };
}
const title = 'Reconcile invoices';
const humanOnly = { requiresHumanDecision: true, autoMergeAllowed: false, autoDispatchExternalAllowed: false };
function assertDigest(card: BusinessBatchDecisionCard) {
  const { cardDigestSha256, ...rest } = card;
  expect(cardDigestSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(computeBusinessBatchCardDigest(rest)).toBe(cardDigestSha256);
  expect(computeBusinessBatchCardDigest(card)).toBe(cardDigestSha256);
  const sorted = JSON.stringify(rest, (_, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  expect(cardDigestSha256).toBe(createHash('sha256').update(sorted).digest('hex'));
  const { total, succeeded, failed, frozen, aborted } = card.summary;
  expect(succeeded + failed + frozen + aborted).toBe(total);
}
async function assertFenced(rt: DefaultMipRuntime, runId: string) {
  await expect(rt.sessionFenceRegistry.assertResumeAllowed(runId)).rejects.toMatchObject({ code: 'ERR_SESSION_FENCED' });
  const disk = new FileBackedSessionFenceStore(join(rt.stateDirectory, 'session-fences.json'));
  expect(await disk.get(runId)).toMatchObject({ sessionId: runId, runId, policyEpoch: 1 });
}

describe('SME business batch adapter', () => {
  it.each([
    { left: ['Ledger/AP'], right: 'ledger/ap', normalized: 'ledger/ap' },
    { left: ['invoices'], right: 'invoices/2026-12', normalized: 'invoices' },
    ...[[], [''], ['   '], ['ledger/ap '], [' ledger/ap'], ['ledger/ap', '../x'], ['*', 'ledger/ap'], ['/root']]
      .map(left => ({ left, right: 'ledger/ar', normalized: '*' })),
  ])('E3: serializes $left before $right with domain $normalized', async ({ left, right, normalized }) => {
    const card = await runtime().batchAdapter.executeBatch({ title, maxConcurrency: 3, items: [task('A', left), task('B', [right])] });
    expect(card.waves).toEqual([['A'], ['B']]);
    expect(card.summary).toMatchObject({ peakActiveWorkers: 1, succeeded: 2 });
    expect(card.items[0]?.conflictDomains).toEqual([normalized]);
    expect(card.items[1]?.startedAtMs).toBeGreaterThanOrEqual(card.items[0]!.finishedAtMs!);
  });

  it('E3: orders reverse dependencies before adding conflicts, keeps sibling directories parallel', async () => {
    const { batchAdapter } = runtime();
    const siblings = await batchAdapter.executeBatch({ title, items: [task('A', ['ledger/ap']), task('B', ['ledger/ar'])] });
    expect(siblings.waves).toEqual([['A', 'B']]);
    expect(siblings.summary).toMatchObject({ peakActiveWorkers: 2, succeeded: 2 });
    const card = await batchAdapter.executeBatch({ title, items: [
      task('A', ['ledger/ap'], shortCommand, ['B', 'B']), task('B', ['Ledger/AP', 'ledger/./ap']), task('C', ['ledger/ar']),
    ] });
    expect(card.waves).toEqual([['B', 'C'], ['A']]);
    expect(card.summary).toMatchObject({ peakActiveWorkers: 2, succeeded: 3 });
    expect(card.items[1]?.conflictDomains).toEqual(['ledger/ap']);
    expect(card.items[0]?.startedAtMs).toBeGreaterThanOrEqual(card.items[1]!.finishedAtMs!);
  });

  it('E3: rejects invalid defaults, requests, dependency cycles and self-dependencies before pre-abort', async () => {
    const rt = runtime(), { executeBatch } = rt.batchAdapter;
    const request = { title, items: [task('A')], signal: AbortSignal.abort() };
    for (const maxConcurrency of [0, 6, 1.5, NaN]) {
      expect(() => createBusinessBatchTaskAdapter({ ...rt, defaultMaxConcurrency: maxConcurrency })).toThrow(RangeError);
      await expect(executeBatch({ ...request, maxConcurrency })).rejects.toThrow(RangeError);
    }
    for (const workerTimeoutMs of [0, 2_147_483_648, 0.5, Infinity]) {
      expect(() => createBusinessBatchTaskAdapter({ ...rt, defaultWorkerTimeoutMs: workerTimeoutMs })).toThrow(RangeError);
      await expect(executeBatch({ ...request, workerTimeoutMs })).rejects.toThrow(RangeError);
    }
    for (const invalid of [{ batchId: '  ' }, { title: '' }, { items: [] }, { items: [task(' ')] }, { items: [task('A'), task('A')] }])
      await expect(executeBatch({ ...request, ...invalid })).rejects.toThrow(RangeError);
    const depends = (id: string, on: string) => ({ ...task(id), dependsOnTaskIds: [on] });
    await expect(executeBatch({ ...request, items: [depends('A', 'B')] })).rejects.toThrow(/Unknown dependency/);
    await expect(executeBatch({ ...request, items: [depends('A', 'A')] })).rejects.toThrow(PlanCycleError);
    await expect(executeBatch({ ...request, items: [depends('A', 'B'), depends('B', 'A')] })).rejects.toThrow(PlanCycleError);
    await expect(executeBatch({ ...request, scopeSlug: 'bad scope/name' })).rejects.toThrow(/slug/);
    expect(await rt.sessionFenceRegistry.listFencedSessions()).toEqual([]);
  });

  it('E4: honors request concurrency, normalizes scope, preserves metadata and hashes one human-only card', async () => {
    const rt = runtime({ maxConcurrency: 3 });
    const pools: ParallelPool[] = [];
    const adapter = createBusinessBatchTaskAdapter({ ...rt, createUnitPool: opts => {
      const pool = rt.createUnitPool(opts);
      pools.push(pool);
      return pool;
    } });
    const items = ['ap', 'ar', 'tax'].map(id => ({
      ...task(id, ['ledger/' + id], { ...shortCommand, parseOutput: stdout => ({ ...JSON.parse(stdout),
        rows: [undefined, { z: true, a: null, ignored: undefined }] }) }),
      documentMeta: { source: id, page: 1 },
    }));
    const card = await adapter.executeBatch({ title, scopeSlug: 'Acme/Batch-01', maxConcurrency: 2, items });
    expect(pools[0]?.getRun(card.runId)?.repoSlug).toBe('acme/batch-01');
    expect(card).toMatchObject({ ...humanOnly, status: 'ready_for_human_decision', waves: [['ap', 'ar', 'tax']],
      exceptions: [], frozenTaskIds: [], summary: { peakActiveWorkers: 2, total: 3, succeeded: 3, failed: 0, frozen: 0, aborted: 0, waveCount: 1 } });
    expect(card).not.toHaveProperty('abortReceipt');
    expect(card.items.map(o => o.documentMeta)).toEqual(items.map(i => i.documentMeta));
    expect(card.items.map(o => o.output?.total)).toEqual([123, 123, 123]);
    assertDigest(card);
    const batchId = 'Sales / 业务 42';
    const other = await adapter.executeBatch({ title, batchId, items: [task('A')] });
    expect(pools[1]?.getRun(other.runId)?.repoSlug).toBe('sme-batch/sales-42-' + sha256(batchId).slice(0, 8));
    expect(other.items[0]?.output).toMatchObject({ exitCode: 0, stderr: '', stdoutTruncated: false, stderrTruncated: false });
  });

  it('E4: inherits runtime limits and passes a slot copy with supervised command access to handlers', async () => {
    const rt = runtime({ maxConcurrency: 1 });
    const check: BusinessBatchItemExecutor = { kind: 'handler', run: async ctx => {
      const result = await ctx.runCommand(node('console.log(process.cwd())'));
      return { keys: Object.keys(ctx.slot).sort(), cwd: result.stdout.trim(), tmpDir: ctx.slot.tmpDir, id: ctx.taskId };
    } };
    const card = await rt.batchAdapter.executeBatch({ title, items: [task('A', ['a'], check), task('B')] });
    expect(card.waves).toEqual([['A', 'B']]);
    expect(card.summary).toMatchObject({ peakActiveWorkers: 1, succeeded: 2 });
    const out = card.items[0]!.output!;
    expect(out).toMatchObject({ id: 'A', keys: ['port', 'slotIndex', 'tmpDir'] });
    expect(String(out.cwd).replace(/^\/private\//, '/')).toBe(String(out.tmpDir).replace(/^\/private\//, '/'));
    const timed = await runtime({ workerTimeoutMs: 50 }).batchAdapter.executeBatch({
      title, items: [task('timeout', ['a'], { kind: 'command', command: node('setTimeout(() => {}, 1500)') })],
    });
    expect(timed.items[0]?.error).toMatch(/timed out after 50ms/);
    expect(timed).not.toHaveProperty('abortReceipt');
  });

  it('E5: pre-abort fences a fresh ID before returning, starts nothing and rejects in-flight reuse', async () => {
    const rt = runtime();
    let calls = 0;
    const item = task('T1', ['a'], { kind: 'handler', run: async () => ({ calls: ++calls }) });
    const request = { title, batchId: 'pre', signal: AbortSignal.abort('before dispatch'), items: [item, task('T2')] };
    const pending = rt.batchAdapter.executeBatch(request);
    await expect(rt.batchAdapter.executeBatch(request)).rejects.toThrow(/already active/);
    const card = await pending;
    expect(card.runId).toMatch(/^run-.+/);
    expect(card).toMatchObject({ ...humanOnly, status: 'aborted_by_human', frozenTaskIds: ['T1', 'T2'],
      summary: { peakActiveWorkers: 0, total: 2, aborted: 2 }, abortReceipt: {
        triggerKind: 'human_abort', reason: 'before dispatch', runId: card.runId, fencedRunId: card.runId,
        terminatedProcessGroups: [], zeroOrphansConfirmed: true, terminationDurationMs: 0, frozenTaskIds: ['T1', 'T2'],
      } });
    expect(calls).toBe(0);
    expect(card.items.every(i => i.startedAtMs === undefined)).toBe(true);
    await assertFenced(rt, card.runId);
    assertDigest(card);
    const next = await rt.batchAdapter.executeBatch(request);
    expect(next.runId).not.toBe(card.runId);
  });

  it('E5: propagates a real pre-abort persistence failure and waits for a delayed disk fence during dispose', async () => {
    const rt = runtime();
    const file = join(rt.stateDirectory, 'not-a-directory');
    await writeFile(file, 'occupied');
    const invalid = new SessionFenceRegistry({ store: new FileBackedSessionFenceStore(join(file, 'fences.json')) });
    const request = { title, signal: AbortSignal.abort(), items: [task('A')] };
    await expect(createBusinessBatchTaskAdapter({ ...rt, sessionFenceRegistry: invalid }).executeBatch(request))
      .rejects.toMatchObject({ code: expect.stringMatching(/EEXIST|ENOTDIR/) });

    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    class SlowStore extends FileBackedSessionFenceStore {
      override async putAtomic(record: SessionFenceRecord) {
        entered.resolve();
        await release.promise;
        return super.putAtomic(record);
      }
    }
    const store = new SlowStore(join(rt.stateDirectory, 'slow.json'));
    const delayed = runtime({ sessionFenceRegistry: new SessionFenceRegistry({ store }) });
    const pending = delayed.batchAdapter.executeBatch(request);
    const disposing = delayed.dispose();
    try {
      await entered.promise;
      expect(await Promise.race([disposing.then(() => 'disposed'), delay(40, 'pending')])).toBe('pending');
      expect(existsSync(delayed.stateDirectory)).toBe(true);
    } finally { release.resolve(); }
    const [card] = await Promise.all([pending, disposing]);
    expect(await store.has(card.runId)).toBe(true);
    expect(existsSync(delayed.stateDirectory)).toBe(false);
    await expect(delayed.batchAdapter.executeBatch(request)).rejects.toThrow(/disposed/);
    await expect(delayed.batchAdapter.executeBatch({ title, items: [task('T1')] })).rejects.toThrow(/disposed/);
    expect(existsSync(delayed.stateDirectory)).toBe(false);
  });

  it('E5: never issues a quota abort receipt on a failed run fence write', async () => {
    const owner = runtime(), file = join(owner.stateDirectory, 'occupied');
    await writeFile(file, 'occupied');
    const store = new FileBackedSessionFenceStore(join(file, 'session-fences.json'));
    const rt = createDefaultMipRuntime({ sessionFenceRegistry: new SessionFenceRegistry({ store }) });
    runtimes.push(rt);
    await expect(rt.batchAdapter.executeBatch({ title, items: [task('A')] }))
      .rejects.toMatchObject({ code: expect.stringMatching(/EEXIST|ENOTDIR/) });
  });

  it.each(['external then abortBatch', 'external then signal', 'abortBatch alone'])(
    'R2 fence: %s cannot certify an uncommitted run', async mode => {
      const owner = runtime(), file = join(owner.stateDirectory, 'occupied');
      await writeFile(file, 'not a directory');
      const reopen = () => new SessionFenceRegistry({ store: new FileBackedSessionFenceStore(join(file, 'fences.json')) });
      const rt = runtime({ sessionFenceRegistry: reopen() });
      let pool: ParallelPool;
      const adapter = createBusinessBatchTaskAdapter({ ...rt, createUnitPool: opts => (pool = rt.createUnitPool(opts)) });
      const entered = Promise.withResolvers<string>(), controller = new AbortController();
      const pending = adapter.executeBatch({ title, batchId: 'broken', signal: controller.signal,
        items: [task('A', ['a'], { kind: 'handler', run: async ctx => {
          entered.resolve(ctx.runId);
          await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
          return {};
        } })] });
      const runId = await entered.promise;
      const external = mode.startsWith('external') ? pool!.abortRun(runId, 'external') : undefined;
      if (mode.endsWith('signal')) controller.abort('operator');
      const [execution, cancellation, first] = await Promise.allSettled([pending, adapter.abortBatch('broken'), external]);
      const diskFailure = { status: 'rejected', reason: { code: expect.stringMatching(/EEXIST|ENOTDIR/) } };
      if (external) expect(first).toMatchObject(diskFailure);
      expect(pool!.getRun(runId)?.status).toBe('aborted');
      expect(rt.sessionFenceRegistry.isFencedSync(runId)).toBe(true);
      await expect(reopen().assertResumeAllowed(runId)).resolves.toBeUndefined();
      expect(execution).toMatchObject(diskFailure);
      expect(cancellation).toEqual({ status: 'fulfilled', value: false });
    },
  );

  it('R2 dispose: signals every active batch before yielding to listRuns', async () => {
    const rt = runtime(), controller = new AbortController();
    const entered = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()];
    const batches = entered.map(ready => rt.batchAdapter.executeBatch({ title, signal: controller.signal,
      items: [task('A', ['a'], { kind: 'handler', run: async ctx => {
        ready.resolve(ctx.signal);
        await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
        return {};
      } })] }));
    const signals = await Promise.all(entered.map(e => e.promise));
    const disposing = rt.dispose();
    const immediatelyAborted = signals.map(s => s.aborted);
    controller.abort('late abort');
    await disposing;
    expect(immediatelyAborted).toEqual([true, true]);
    for (const card of await Promise.all(batches)) {
      expect(card.abortReceipt).toMatchObject({ reason: 'runtime_disposed', zeroOrphansConfirmed: true });
    }
  });

  it('R2 dispose: rejects re-entry from synchronous abort listeners', async () => {
    const rt = runtime(), entered = Promise.withResolvers<void>();
    const reentry = Promise.withResolvers<BusinessBatchDecisionCard>();
    const outcome = Promise.allSettled([reentry.promise]);
    const pending = rt.batchAdapter.executeBatch({ title, items: [task('A', ['a'], { kind: 'handler', run: async ctx => {
      entered.resolve();
      await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => {
        reentry.resolve(rt.batchAdapter.executeBatch({ title, items: [task('B')], signal: AbortSignal.abort() }));
        resolve();
      }, { once: true }));
      return {};
    } })] });
    await entered.promise;
    await Promise.all([rt.dispose(), pending]);
    expect(await outcome).toMatchObject([{ status: 'rejected', reason: { message: 'MIP runtime disposed' } }]);
    expect(existsSync(rt.stateDirectory)).toBe(false);
  });

  it.each(['command', 'handler', 'negative report'] as const)(
    'R2 termination: %s without positive kill evidence cannot confirm zero orphans', async mode => {
      const rt = runtime(), entered = Promise.withResolvers<void>();
      const adapter = createBusinessBatchTaskAdapter({ ...rt, createUnitPool: opts => rt.createUnitPool({
        ...opts, unitExecutor: ctx => opts.unitExecutor({ ...ctx, runSupervisedCommand: async () => {
          entered.resolve();
          await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
          if (mode !== 'negative report') throw new ProcessGroupKillSlaError(12345, 4001, 4000);
          return { exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
            terminationReport: { runId: ctx.runId, sessionId: ctx.runId, pgid: 12345, reason: 'operator',
              sigtermSentAtMs: Date.now(), sigkillSentAtMs: Date.now(), escalatedToSigkill: true,
              confirmedZeroOrphans: false, durationMs: 4001, withinSla: false, fencedRecord: null } };
        } }),
      }) });
      const executor: BusinessBatchItemExecutor = mode === 'handler' ? { kind: 'handler', run: async ctx => {
        await ctx.runCommand(node('process.exit(0)'));
        return {};
      } } : shortCommand;
      const pending = adapter.executeBatch({ title, batchId: 'unconfirmed', items: [task('A', ['a'], executor)] });
      await entered.promise;
      expect(await adapter.abortBatch('unconfirmed', 'operator')).toBe(true);
      const card = await pending;
      expect(card.status).toBe('aborted_by_human');
      expect(card.abortReceipt).toMatchObject({ zeroOrphansConfirmed: false, terminatedProcessGroups: [] });
      await assertFenced(rt, card.runId);
      assertDigest(card);
    },
  );

  it('R2 termination: a real kill report cannot cover a sibling command with a missing report', async () => {
    const rt = runtime(), marker = join(rt.stateDirectory, 'live.pid');
    const reported = Promise.withResolvers<void>();
    const adapter = createBusinessBatchTaskAdapter({ ...rt, createUnitPool: opts => rt.createUnitPool({
      ...opts, onTerminationReport: report => {
        opts.onTerminationReport?.(report);
        reported.resolve();
      },
      unitExecutor: ctx => opts.unitExecutor({ ...ctx, runSupervisedCommand: async (command, cwd) => {
        if (command.command !== 'fault') return ctx.runSupervisedCommand(command, cwd);
        await reported.promise;
        throw new ProcessGroupKillSlaError(12345, 4001, 4000);
      } }),
    }) });
    const pending = adapter.executeBatch({ title, batchId: 'mixed', items: [task('A', ['a'], {
      kind: 'handler', run: async ctx => {
        const live = node(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`);
        await Promise.allSettled([ctx.runCommand({ command: 'fault' }), ctx.runCommand(live)]);
        return {};
      },
    })] });
    const pid = await poll(async () => Number(await readFile(marker, 'utf8').catch(() => '')), n => n > 1);
    expect(isPidAlive(pid)).toBe(true);
    expect(await adapter.abortBatch('mixed')).toBe(true);
    const card = await pending;
    expect(isPidAlive(pid)).toBe(false);
    expect(card.abortReceipt).toMatchObject({ terminatedProcessGroups: [pid], zeroOrphansConfirmed: false });
  });

  it('E5: records early cancellation for every starting batch and rejects active ID reuse', async () => {
    const rt = runtime();
    const request = { title, batchId: 'first', items: [task('A')] };
    const first = rt.batchAdapter.executeBatch(request);
    const duplicate = rt.batchAdapter.executeBatch(request);
    const second = rt.batchAdapter.executeBatch({ ...request, batchId: 'second' });
    const cancelled = rt.batchAdapter.abortBatch('first', 'first reason');
    const stopping = rt.batchAdapter.abortAllBatches('shutdown');
    await expect(duplicate).rejects.toThrow(/already active/);
    await stopping;
    expect(await cancelled).toBe(true);
    const cards = await Promise.all([first, second]);
    expect(cards.map(c => c.abortReceipt?.reason)).toEqual(['first reason', 'shutdown']);
    for (const card of cards) {
      expect(card.status).toBe('aborted_by_human');
      expect(card.frozenTaskIds).toEqual(['A']);
      await assertFenced(rt, card.runId);
    }
  });

  it.each(['completed', 'failed'])('E5: ignores an abort after the pool is %s but before executeBatch returns', async status => {
    const rt = runtime();
    let late: Promise<boolean> | undefined;
    const adapter = createBusinessBatchTaskAdapter({ ...rt, createUnitPool: opts => {
      const pool = rt.createUnitPool(opts);
      const wait = pool.waitForRun.bind(pool);
      pool.waitForRun = async id => {
        const snapshot = await wait(id);
        expect(snapshot.status).toBe(status);
        late = adapter.abortBatch('late');
        return snapshot;
      };
      return pool;
    } });
    const command = node(status === 'failed' ? 'process.exit(1)' : 'process.exit(0)');
    const card = await adapter.executeBatch({ title, batchId: 'late', items: [task('A', ['a'], { kind: 'command', command })] });
    expect(await late).toBe(false);
    expect(await adapter.abortBatch('late')).toBe(false);
    expect(card.status).toBe(status === 'failed' ? 'frozen_on_failure' : 'ready_for_human_decision');
    expect(card).not.toHaveProperty('abortReceipt');
    await expect(rt.sessionFenceRegistry.assertResumeAllowed(card.runId)).resolves.toBeUndefined();
  });

  it('E5: classifies an external pool abort with no registered trigger as human', async () => {
    const rt = runtime();
    let pool: ParallelPool;
    const adapter = createBusinessBatchTaskAdapter({ ...rt, createUnitPool: opts => (pool = rt.createUnitPool(opts)) });
    const entered = Promise.withResolvers<string>();
    const run = adapter.executeBatch({ title, items: [task('A', ['a'], { kind: 'handler', run: async ctx => {
      entered.resolve(ctx.runId);
      await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
      return {};
    } })] });
    const runId = await entered.promise;
    await pool!.abortRun(runId, 'external');
    expect(await run).toMatchObject({ status: 'aborted_by_human', abortReceipt: { triggerKind: 'human_abort', reason: 'external' } });
    await assertFenced(rt, runId);
  });

  it.each([
    ['E5', 'signal', 'human_abort'], ['E5', 'abortBatch', 'human_abort'], ['E5', 'dispose', 'human_abort'],
    ['E6', '91%', 'quota_hard_cap'], ['E6', '+16pp', 'quota_velocity_valve'],
  ] as const)('%s: %s kills both SIGTERM-resistant PIDs in <5s and freezes Wave 1', async (_, mode, triggerKind) => {
    const t0 = Date.now();
    let now = t0;
    const rt = runtime({ clock: () => now });
    const marker = join(rt.stateDirectory, 'tree.json');
    // The descendant publishes both PIDs only after both SIGTERM handlers are installed.
    const descendant = `
      process.on('SIGTERM', () => {});
      require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.ppid, process.pid]));
      setInterval(() => {}, 1000);
    `;
    const command = node(`
      process.on('SIGTERM', () => {});
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}, ${JSON.stringify(marker)}],
        { stdio: 'ignore' });
      setInterval(() => {}, 1000);
    `);
    const controller = new AbortController();
    let sideEffects = 0;
    const queued = task('T2', ['b'], { kind: 'handler', run: async () => ({ sideEffects: ++sideEffects }) }, ['T1']);
    const pending = rt.batchAdapter.executeBatch({ title, batchId: 'invoices', signal: controller.signal,
      items: [task('T1', ['a'], { kind: 'command', command }), queued] });
    const pair = await poll(async () => {
      try { return JSON.parse(await readFile(marker, 'utf8')) as [number, number]; } catch { return null; }
    }, pids => pids !== null && pids.length === 2 && pids.every(n => Number.isInteger(n) && n > 1));
    const [parent, grandchild] = pair!;
    expect(isPidAlive(parent)).toBe(true);
    expect(isPidAlive(grandchild)).toBe(true);
    const start = performance.now();
    if (mode === 'signal') controller.abort('operator');
    else if (mode === 'abortBatch') expect(await rt.batchAdapter.abortBatch('invoices', 'operator')).toBe(true);
    else if (mode === 'dispose') await rt.dispose();
    else {
      const t1 = Math.max(Date.now(), t0) + 1_000;
      now = t1;
      rt.recordQuotaReadings([mode === '91%' ? reading(t1, 91) : reading(t1, 80, 36)]);
      const decision = rt.quotaGuard.evaluateDispatch({ requestId: 'running', providerFamily: 'gemini' });
      expect(decision.allowed).toBe(false);
      if (mode === '+16pp') expect(decision.evaluatedBuckets[0]).toMatchObject({ expectedPercent: 64, velocityExcessPp: 16 });
    }
    const card = await pending;
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(isPidAlive(parent)).toBe(false);
    expect(isPidAlive(grandchild)).toBe(false);
    expect(sideEffects).toBe(0);
    const human = triggerKind === 'human_abort';
    expect(card).toMatchObject({ ...humanOnly, status: human ? 'aborted_by_human' : 'aborted_quota_guard',
      waves: [['T1'], ['T2']], frozenTaskIds: ['T2'], summary: { total: 2, aborted: human ? 2 : 0, frozen: human ? 0 : 2 },
      abortReceipt: { triggerKind, fencedRunId: card.runId, terminatedProcessGroups: [parent], zeroOrphansConfirmed: true,
        frozenTaskIds: ['T2'] } });
    expect(card.items.map(i => i.status)).toEqual(Array(2).fill(human ? 'aborted_by_human' : 'frozen_quota_breach'));
    expect(card.abortReceipt!.terminationDurationMs).toBeGreaterThan(0);
    expect(card.abortReceipt!.terminationDurationMs).toBeLessThan(5_000);
    if (mode === 'dispose') {
      expect(card.abortReceipt?.reason).toBe('runtime_disposed');
      expect(existsSync(rt.stateDirectory)).toBe(false);
    } else await assertFenced(rt, card.runId);
    assertDigest(card);
  });

  it('E5: keeps prior successes and excludes natural exits and worker timeouts from the abort receipt', async () => {
    const rt = runtime();
    const controller = new AbortController();
    const items = [task('A', ['a'], { kind: 'command', command: node('process.exit(0)') }),
      task('B', ['b'], { kind: 'handler', run: async ctx => {
        const failure = await ctx.runCommand(node('setTimeout(() => {}, 4000)')).catch((e: Error) => e.message);
        if (typeof failure === 'string' && failure.includes('timed out')) controller.abort('after timeout');
        return {};
      } }, ['A'])];
    const card = await rt.batchAdapter.executeBatch({ title, items, signal: controller.signal, workerTimeoutMs: 800 });
    expect(card.items.map(i => i.status)).toEqual(['succeeded', 'aborted_by_human']);
    expect(card.summary).toMatchObject({ succeeded: 1, aborted: 1, total: 2 });
    expect(card.abortReceipt?.terminatedProcessGroups).toEqual([]);
    expect(card.frozenTaskIds).toEqual([]);
  });

  it.each(['command', 'handler'] as const)('E7: %s failure freezes pending and dependent work in one decision card', async kind => {
    let sideEffects = 0;
    const fail: BusinessBatchItemExecutor = kind === 'command' ? { kind, command: node('process.exit(1)') }
      : { kind, run: async () => { throw new Error('invoice-mismatch'); } };
    const effect: BusinessBatchItemExecutor = { kind: 'handler', run: async () => ({ sideEffects: ++sideEffects }) };
    const card = await runtime().batchAdapter.executeBatch({ title, maxConcurrency: 1, items: [
      task('T1', ['a'], fail), task('T2', ['b'], effect), task('T3', ['c'], effect, ['T1']),
    ] });
    expect(sideEffects).toBe(0);
    expect(card).toMatchObject({ ...humanOnly, status: 'frozen_on_failure', frozenTaskIds: ['T2', 'T3'],
      summary: { total: 3, succeeded: 0, failed: 1, frozen: 2, aborted: 0 } });
    expect(card).not.toHaveProperty('abortReceipt');
    expect(card.items.map(i => i.status)).toEqual(['failed', 'frozen_after_failure', 'frozen_after_failure']);
    expect(card.items[0]?.error).toMatch(kind === 'command' ? /exit code 1/ : /invoice-mismatch/);
    expect(card.exceptions).toEqual(card.items.map(({ taskId, title, status, error }) => ({ taskId, title, status, reason: error })));
    expect(card.exceptions.every(e => e.reason.length > 0)).toBe(true);
    assertDigest(card);
  });
});
