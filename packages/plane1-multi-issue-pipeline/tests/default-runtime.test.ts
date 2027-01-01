import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPidAlive, type ProcessGroupTerminationReport }
  from '../../plane1-runtime-guard/src/process-group-supervisor';
import { QuotaVelocityGuard } from '../../plane1-runtime-guard/src/quota-velocity-guard';
import { FileBackedSessionFenceStore, SessionFenceRegistry, type SessionFenceRecord, type SessionFenceStore }
  from '../../plane1-runtime-guard/src/session-fence';
import type { QuotaBucketReading, QuotaProviderFamily } from '../../plane1-runtime-guard/src/types';
import {
  ApprovalRequiredError, sha256, signHumanApprovalReceipt, type HumanApprovalReceipt,
  buildBatchExecutionPlan, createDefaultMipRuntime, INTERNAL_SELF_USE_NOTICE_54_CHARS,
  NoConflictInvariantError, triageBacklog, type BatchAbortTriggerKind, type BatchExecutionPlan,
  type ExecutionUnit, type WorkerCommand,
} from '../src';
import { runMipCli } from '../src/cli/mip-cli.js';
import { fileWorker, localGitHarness, poll, tsGate, waitRun } from './helpers/local-git-harness';

function makeReading(
  nowMs: number,
  overrides: Partial<QuotaBucketReading> & { providerFamily?: QuotaProviderFamily } = {},
): QuotaBucketReading {
  const family = overrides.providerFamily ?? 'gemini';
  const usedPercent = overrides.usedPercent ?? 40;
  const windowDurationMs = overrides.windowDurationMs ?? 18_000_000;
  return {
    bucketId: `${family}-5h`,
    providerFamily: family,
    sourceCli: family === 'codex' ? 'codex' : family === 'grok' ? 'grok' : 'agy',
    window: '5h',
    usedPercent,
    remainingPercent: overrides.remainingPercent ?? Math.max(0, 100 - usedPercent),
    windowDurationMs,
    resetAt: overrides.resetAt !== undefined ? overrides.resetAt : new Date(nowMs + windowDurationMs / 2).toISOString(),
    collectedAt: overrides.collectedAt ?? new Date(nowMs).toISOString(),
    ...overrides,
  };
}

function makePlan(nowMs: number, count: number, repoSlug = 'fixtures/default-runtime'): BatchExecutionPlan {
  const nowIso = new Date(nowMs).toISOString();
  const issues = Array.from({ length: count }, (_, idx) => ({
    number: idx + 1,
    title: `Task ${idx + 1}`,
    labels: [],
    updatedAt: nowIso,
    paths: [`features/unit-${idx + 1}/item.ts`],
  }));
  return buildBatchExecutionPlan(triageBacklog({ repoSlug, issues }, {}, nowIso));
}

function stubbornProcessTreeCommand(markerPath: string): WorkerCommand {
  return {
    command: process.execPath,
    args: ['-e', `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const child = spawn(process.execPath, ['-e',
        'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
      child.unref();
      process.on('SIGTERM', () => {});
      fs.writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));
      setInterval(() => {}, 1000);
    `, markerPath],
  };
}

async function waitPids(markerPath: string): Promise<[number, number]> {
  const pids = await poll(async (): Promise<number[] | null> => {
    try { return JSON.parse(await readFile(markerPath, 'utf8')) as number[]; } catch { return null; }
  }, (v) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n > 1));
  return [pids![0]!, pids![1]!];
}

async function listRuntimeTempDirs(): Promise<Set<string>> {
  const entries = await readdir(tmpdir());
  return new Set(entries.filter((name) => name.startsWith('ooh-mip-runtime-')));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('PR-7a default MIP runtime, quota clamp, non-Git pool & fail-closed gates', () => {
  it('E1: wires default runtime without PLANE1_MIP_CONFIG_MODULE and cleans owned temp dirs across CLI paths', async () => {
    vi.stubEnv('PLANE1_MIP_CONFIG_MODULE', undefined);
    const runtime = createDefaultMipRuntime();
    const health = await runtime.service.getHealth();
    expect(health).toMatchObject({
      ok: true, plane: 'plane1', executionMode: 'byos_internal_self_use',
      notice: INTERNAL_SELF_USE_NOTICE_54_CHARS, activeRunIds: [], queueLength: 0,
    });
    expect(health.notice.length).toBe(54);
    await expect(access(runtime.stateDirectory)).resolves.toBeUndefined();
    await runtime.dispose();
    await runtime.dispose();
    await expect(access(runtime.stateDirectory)).rejects.toMatchObject({ code: 'ENOENT' });

    const externalDir = await mkdtemp(join(tmpdir(), 'ooh-mip-ext-'));
    try {
      const extRuntime = createDefaultMipRuntime({ stateDirectory: externalDir });
      await extRuntime.dispose();
      await expect(access(externalDir)).resolves.toBeUndefined();
    } finally {
      await rm(externalDir, { recursive: true, force: true });
    }

    const beforeCli = await listRuntimeTempDirs();
    const stdout = vi.fn<(line: string) => void>();
    const stderr = vi.fn<(line: string) => void>();
    expect(await runMipCli(['run', 'list'], { stdout, stderr })).toBe(0);
    expect(JSON.parse(stdout.mock.lastCall?.[0] ?? 'null')).toEqual([]);
    expect(await runMipCli(['serve', '--port', 'bad'], { stdout, stderr })).toBe(2);

    const stop = new AbortController();
    const listening = Promise.withResolvers<string>();
    const token = randomBytes(32).toString('hex');
    const serving = runMipCli(['serve', '--port', '0'], {
      signal: stop.signal, sessionToken: token,
      stdout: (line) => listening.resolve((JSON.parse(line) as { url: string }).url), stderr,
    });
    try {
      const url = await listening.promise;
      const res = await fetch(`${url}/health`, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, notice: INTERNAL_SELF_USE_NOTICE_54_CHARS });
    } finally {
      stop.abort();
      expect(await serving).toBe(0);
    }

    const afterCli = await listRuntimeTempDirs();
    expect([...afterCli].filter((dir) => !beforeCli.has(dir))).toEqual([]);

    vi.stubEnv('PLANE1_MIP_CONFIG_MODULE', '   ');
    expect(await runMipCli(['run', 'list'], { stdout, stderr })).toBe(2);
  });

  it('E2: enforces fail-closed quota, relative-time velocity valve, RangeError validation, and external guard clamping', async () => {
    let nowMs = Date.now();
    const clock = () => nowMs;
    const runtime = createDefaultMipRuntime({ clock });
    try {
      expect('recordReadings' in runtime.quotaGuard).toBe(false);
      expect(runtime.quotaGuard.evaluateDispatch({ requestId: 'e2-missing', providerFamily: 'gemini' })).toMatchObject({
        allowed: false, decision: 'block_no_bucket_telemetry', silentDowngradePermitted: false,
      });

      runtime.recordQuotaReadings([makeReading(nowMs, { usedPercent: 90.5, remainingPercent: 9.5 })]);
      expect(runtime.quotaGuard.evaluateDispatch({ requestId: 'e2-cap', providerFamily: 'gemini' })).toMatchObject({
        allowed: false, decision: 'block_hard_cap', silentDowngradePermitted: false,
      });

      expect(() => createDefaultMipRuntime({ hardCapPercent: 95 })).toThrow(RangeError);
      expect(() => createDefaultMipRuntime({ hardCapPercent: Number.NaN })).toThrow(RangeError);
      expect(() => createDefaultMipRuntime({ velocityRedPp: 20 })).toThrow(RangeError);
      expect(() => runtime.recordQuotaReadings([makeReading(nowMs, { usedPercent: Number.NaN })])).toThrow(RangeError);
      expect(() => runtime.recordQuotaReadings([makeReading(nowMs, { collectedAt: 'invalid-date' })])).toThrow(RangeError);
    } finally {
      await runtime.dispose();
    }

    const velRuntime = createDefaultMipRuntime({ clock });
    try {
      const windowDurationMs = 100 * 60_000;
      velRuntime.recordQuotaReadings([makeReading(nowMs, {
        windowDurationMs,
        resetAt: new Date(nowMs + 36 * 60_000).toISOString(),
        usedPercent: 80,
        remainingPercent: 20,
      })]);
      const decision = velRuntime.quotaGuard.evaluateDispatch({ requestId: 'e2-vel', providerFamily: 'gemini' });
      expect(decision).toMatchObject({
        allowed: false, decision: 'block_velocity_valve', silentDowngradePermitted: false,
      });
      expect(decision.evaluatedBuckets[0]).toMatchObject({ expectedPercent: 64, velocityExcessPp: 16 });
    } finally {
      await velRuntime.dispose();
    }

    const relaxedGuard = new QuotaVelocityGuard({
      hardCapPercent: 99, velocityRedPp: 50, failClosedOnMissingTelemetry: false,
    });
    const clampedRuntime = createDefaultMipRuntime({ quotaGuard: relaxedGuard, clock, pollIntervalMs: 25 });
    try {
      expect(() => relaxedGuard.recordReadings([makeReading(nowMs, { usedPercent: Number.NaN })])).toThrow(RangeError);
      expect(clampedRuntime.quotaGuard.evaluateDispatch({ requestId: 'e2-ext-missing', providerFamily: 'gemini' })).toMatchObject({
        allowed: false, decision: 'block_no_bucket_telemetry', silentDowngradePermitted: false,
      });

      const breaches: BatchAbortTriggerKind[] = [];
      let executed = 0;
      const pool = clampedRuntime.createUnitPool({
        maxConcurrency: 1, pollIntervalMs: 25, abortOnQuotaBreach: true,
        onQuotaBreach: (ev) => breaches.push(ev.triggerKind),
        unitExecutor: async () => { executed += 1; },
      });
      const plan1 = makePlan(nowMs, 1, 'fixtures/e2-missing');
      const run1 = await pool.start(plan1);
      expect((await pool.waitForRun(run1.runId)).status).toBe('aborted');
      expect(executed).toBe(0);
      expect(breaches).toEqual(['quota_missing_telemetry']);
      await expect(clampedRuntime.sessionFenceRegistry.assertResumeAllowed(run1.runId))
        .rejects.toMatchObject({ code: 'ERR_SESSION_FENCED' });

      relaxedGuard.recordReadings([makeReading(nowMs, { usedPercent: 95, remainingPercent: 5 })]);
      expect(clampedRuntime.quotaGuard.evaluateDispatch({ requestId: 'e2-ext-95', providerFamily: 'gemini' })).toMatchObject({
        allowed: false, decision: 'block_hard_cap', silentDowngradePermitted: false,
      });
      const plan2 = makePlan(nowMs, 1, 'fixtures/e2-cap95');
      const run2 = await pool.start(plan2);
      expect((await pool.waitForRun(run2.runId)).status).toBe('aborted');
      expect(executed).toBe(0);
      expect(breaches).toEqual(['quota_missing_telemetry', 'quota_hard_cap']);
      await expect(clampedRuntime.sessionFenceRegistry.assertResumeAllowed(run2.runId))
        .rejects.toMatchObject({ code: 'ERR_SESSION_FENCED' });
    } finally {
      await clampedRuntime.dispose();
    }
  });

  it('E3: validates conflict-domain DAG waves and rejects same-wave exact, prefix, and wildcard collisions', async () => {
    const runtime = createDefaultMipRuntime();
    const unit = (unitId: string, conflictDomains: readonly string[]): ExecutionUnit => ({
      unitId, kind: 'IsolatedParallelUnit', riskTier: 'green', requiresPlanApproval: false,
      issueNumbers: [1], issues: [], conflictDomains, dependsOnUnitIds: [],
    });
    try {
      expect(runtime.validateConflictDomains([unit('u1', ['features/a']), unit('u2', ['features/b'])]))
        .toEqual([['u1', 'u2']]);
      expect(() => runtime.validateConflictDomains([unit('u1', ['features/a']), unit('u2', ['features/a'])]))
        .toThrow(NoConflictInvariantError);
      expect(() => runtime.validateConflictDomains([unit('u1', ['packages/a']), unit('u2', ['packages/a/sub'])]))
        .toThrow(NoConflictInvariantError);
      expect(() => runtime.validateConflictDomains([unit('u1', ['*']), unit('u2', ['src/x'])]))
        .toThrow(NoConflictInvariantError);
    } finally {
      await runtime.dispose();
    }
  });

  it('E4a: runs non-Git unitExecutor with real stdout, freezes queue on unit failure, and serializes 3p without false abort', async () => {
    const nowMs = Date.now();
    const runtime = createDefaultMipRuntime({ clock: () => nowMs, pollIntervalMs: 25 });
    try {
      runtime.recordQuotaReadings([
        makeReading(nowMs, { providerFamily: 'gemini', usedPercent: 30 }),
        makeReading(nowMs, { providerFamily: '3p', usedPercent: 30 }),
      ]);
      const outputs: string[] = [];
      const reports: ProcessGroupTerminationReport[] = [];
      const pool = runtime.createUnitPool({
        maxConcurrency: 2, pollIntervalMs: 25,
        onTerminationReport: (report) => reports.push(report),
        unitExecutor: async (ctx) => {
          const out = await ctx.runSupervisedCommand({
            command: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(`ok:${ctx.unit.unitId}`)})`],
          });
          expect(out.exitCode).toBe(0);
          outputs.push(out.stdout);
        },
      });
      const plan = makePlan(nowMs, 2, 'fixtures/e4-ok');
      const started = await pool.start(plan);
      const finished = await pool.waitForRun(started.runId);
      expect(finished.status).toBe('completed');
      expect(outputs.sort()).toEqual(plan.units.map((u) => `ok:${u.unitId}`).sort());
      expect(reports.length).toBeGreaterThanOrEqual(2);
      expect(reports.every((r) => r.confirmedZeroOrphans)).toBe(true);

      const executedFreeze: string[] = [];
      const freezePool = runtime.createUnitPool({
        maxConcurrency: 1, pollIntervalMs: 25, freezeOnUnitFailure: true,
        unitExecutor: async (ctx) => {
          executedFreeze.push(ctx.unit.unitId);
          throw new Error('unit-1-boom');
        },
      });
      const freezeRun = await freezePool.start(makePlan(nowMs, 2, 'fixtures/e4-freeze'));
      const freezeDone = await freezePool.waitForRun(freezeRun.runId);
      expect(freezeDone.status).toBe('failed');
      expect(executedFreeze).toHaveLength(1);
      expect(freezeDone.units[0]?.status).toBe('failed');
      expect(freezeDone.units[1]?.status).toBe('pending');

      let active3p = 0;
      let peak3p = 0;
      const done3p: string[] = [];
      const pool3p = runtime.createUnitPool({
        quotaFamily: '3p', maxConcurrency: 2, pollIntervalMs: 25, abortOnQuotaBreach: true,
        unitExecutor: async (ctx) => {
          active3p += 1;
          peak3p = Math.max(peak3p, active3p);
          await new Promise((r) => setTimeout(r, 40));
          done3p.push(ctx.unit.unitId);
          active3p -= 1;
        },
      });
      const run3p = await pool3p.start(makePlan(nowMs, 2, 'fixtures/e4-3p'));
      expect((await pool3p.waitForRun(run3p.runId)).status).toBe('completed');
      expect(peak3p).toBe(1);
      expect(done3p).toHaveLength(2);
    } finally {
      await runtime.dispose();
    }
  });

  it.each(['manual_abort', 'hard_cap_91', 'velocity_16pp'] as const)(
    'E4b (%s): force-kills SIGTERM-ignoring parent+grandchild < 5s, zeroes orphans, blocks queued units, and fences session',
    async (trigger) => {
      let nowMs = Date.now();
      const clock = () => nowMs;
      const runtime = createDefaultMipRuntime({ clock, pollIntervalMs: 25 });
      const marker = join(runtime.stateDirectory, `${trigger}-pids.json`);
      const executed: string[] = [];
      const reports: ProcessGroupTerminationReport[] = [];
      const breaches: BatchAbortTriggerKind[] = [];
      try {
        const windowDurationMs = 100 * 60_000;
        runtime.recordQuotaReadings([makeReading(nowMs, {
          windowDurationMs,
          resetAt: new Date(nowMs + 50 * 60_000).toISOString(),
          usedPercent: 40,
          remainingPercent: 60,
        })]);
        const pool = runtime.createUnitPool({
          maxConcurrency: 1, pollIntervalMs: 25, abortOnQuotaBreach: true,
          onTerminationReport: (r) => reports.push(r),
          onQuotaBreach: (e) => breaches.push(e.triggerKind),
          unitExecutor: async (ctx) => {
            executed.push(ctx.unit.unitId);
            await ctx.runSupervisedCommand(stubbornProcessTreeCommand(marker));
          },
        });
        const plan = makePlan(nowMs, 2, `fixtures/e4-${trigger}`);
        const run = await pool.start(plan);
        const [parentPid, grandchildPid] = await waitPids(marker);
        expect(isPidAlive(parentPid)).toBe(true);
        expect(isPidAlive(grandchildPid)).toBe(true);

        const startedKill = performance.now();
        if (trigger === 'manual_abort') {
          await pool.abortRun(run.runId, 'operator_manual_abort');
        } else if (trigger === 'hard_cap_91') {
          nowMs += 1_000;
          runtime.recordQuotaReadings([makeReading(nowMs, {
            windowDurationMs,
            resetAt: new Date(nowMs + 50 * 60_000).toISOString(),
            usedPercent: 91,
            remainingPercent: 9,
          })]);
        } else {
          nowMs += 1_000;
          runtime.recordQuotaReadings([makeReading(nowMs, {
            windowDurationMs,
            resetAt: new Date(nowMs + 36 * 60_000).toISOString(),
            usedPercent: 80,
            remainingPercent: 20,
          })]);
        }
        const finalRun = await pool.waitForRun(run.runId);
        const elapsedMs = performance.now() - startedKill;

        expect(elapsedMs).toBeLessThan(5_000);
        expect(finalRun.status).toBe('aborted');
        expect(isPidAlive(parentPid)).toBe(false);
        expect(isPidAlive(grandchildPid)).toBe(false);
        expect(executed).toHaveLength(1);
        expect(reports.some((r) => r.confirmedZeroOrphans && r.escalatedToSigkill)).toBe(true);
        if (trigger === 'hard_cap_91') expect(breaches).toEqual(['quota_hard_cap']);
        if (trigger === 'velocity_16pp') expect(breaches).toEqual(['quota_velocity_valve']);
        await expect(runtime.sessionFenceRegistry.assertResumeAllowed(run.runId))
          .rejects.toMatchObject({ code: 'ERR_SESSION_FENCED' });
      } finally {
        await runtime.dispose();
      }
    },
  );

  it('E8a: fails closed on empty default gateCommands and rejects approveAndMerge(null) with ERR_APPROVAL_REQUIRED', async () => {
    const harness = await localGitHarness();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const issue = { number: 1, title: 'Update base', labels: [], updatedAt: nowIso, paths: ['src/base.ts'] };
    const baseOpts = {
      clock: () => nowMs,
      quotaFamily: 'codex' as const,
      pollIntervalMs: 25,
      repositories: { [harness.repoSlug]: { repoPath: harness.repoPath, worktreeRoot: harness.worktreeRoot } },
      fetchOpenBacklog: async (repoSlug: string) => ({ repoSlug, issues: [issue] }),
      resolveWorkerCommand: () => fileWorker({ 'src/base.ts': 'export const base = 2;\n' }),
      reviewWipProvider: harness.reviews,
    };

    const defaultRt = createDefaultMipRuntime(baseOpts);
    try {
      defaultRt.recordQuotaReadings([makeReading(nowMs, { providerFamily: 'codex', usedPercent: 20 })]);
      const proposal = await defaultRt.service.runTriage({ repoSlug: harness.repoSlug, nowIso });
      const plan = await defaultRt.service.buildPlan({ proposalId: proposal.proposalId });
      const run = await defaultRt.service.startExecution({ planId: plan.planId });
      const done = await waitRun(defaultRt.service, run.runId);
      const unit = done.units[0]!;
      expect(unit.status).toBe('succeeded');
      await defaultRt.service.enqueueMergeCandidate({
        repoSlug: harness.repoSlug, branchName: unit.branchName!, runId: run.runId, unitId: unit.unitId,
      });
      const processed = await defaultRt.service.processNextMergeCandidate();
      expect(processed?.status).toBe('rejected_semantic_conflict');
      expect(await harness.mainSha()).toBe(harness.baseline);
    } finally {
      await defaultRt.dispose();
    }

    const gatedRt = createDefaultMipRuntime({ ...baseOpts, gateCommands: [tsGate] });
    try {
      gatedRt.recordQuotaReadings([makeReading(nowMs, { providerFamily: 'codex', usedPercent: 20 })]);
      const proposal = await gatedRt.service.runTriage({ repoSlug: harness.repoSlug, nowIso });
      const plan = await gatedRt.service.buildPlan({ proposalId: proposal.proposalId });
      const run = await gatedRt.service.startExecution({ planId: plan.planId });
      const done = await waitRun(gatedRt.service, run.runId);
      const unit = done.units[0]!;
      const queued = await gatedRt.service.enqueueMergeCandidate({
        repoSlug: harness.repoSlug, branchName: unit.branchName!, runId: run.runId, unitId: unit.unitId,
      });
      const ready = await gatedRt.service.processNextMergeCandidate();
      expect(ready?.status).toBe('ready_for_human_merge');
      await expect(gatedRt.service.approveAndMerge({ queueItemId: queued.queueItemId, receipt: null }))
        .rejects.toMatchObject({ name: 'ApprovalRequiredError', code: 'ERR_APPROVAL_REQUIRED' });
      expect(await harness.mainSha()).toBe(harness.baseline);
    } finally {
      await gatedRt.dispose();
      await harness.close();
    }
  });

  it('R2-1 (PN-R1-01/PG-R1-04): strips undefined keys and prevents child unit pools from relaxing parent quota limits', async () => {
    let nowMs = Date.now();
    const relaxedGuard = new QuotaVelocityGuard({ hardCapPercent: 99, velocityRedPp: 50, failClosedOnMissingTelemetry: false });
    const runtime = createDefaultMipRuntime({
      quotaGuard: relaxedGuard, clock: () => nowMs, pollIntervalMs: 25, hardCapPercent: 85, velocityRedPp: 12,
    });
    try {
      expect(() => runtime.createUnitPool({ hardCapPercent: 95, unitExecutor: async () => {} })).toThrow(RangeError);
      expect(() => runtime.createUnitPool({ hardCapPercent: Number.NaN, unitExecutor: async () => {} })).toThrow(RangeError);
      expect(() => runtime.createUnitPool({ velocityRedPp: 20, unitExecutor: async () => {} })).toThrow(RangeError);

      let execCount = 0;
      const poolUndef = runtime.createUnitPool({
        quotaFamily: undefined, failClosedOnMissingTelemetry: undefined, clock: undefined,
        hardCapPercent: undefined, velocityRedPp: undefined, abortOnQuotaBreach: true, maxConcurrency: 1,
        unitExecutor: async () => { execCount += 1; },
      });
      const poolRelax = runtime.createUnitPool({
        failClosedOnMissingTelemetry: false, hardCapPercent: 90, velocityRedPp: 15, abortOnQuotaBreach: true, maxConcurrency: 1,
        unitExecutor: async () => { execCount += 1; },
      });

      const rMiss1 = await poolUndef.start(makePlan(nowMs, 1, 'fixtures/r2-undef-miss'));
      const rMiss2 = await poolRelax.start(makePlan(nowMs, 1, 'fixtures/r2-relax-miss'));
      expect((await poolUndef.waitForRun(rMiss1.runId)).status).toBe('aborted');
      expect((await poolRelax.waitForRun(rMiss2.runId)).status).toBe('aborted');
      expect(execCount).toBe(0);

      relaxedGuard.recordReadings([makeReading(nowMs, { usedPercent: 86, remainingPercent: 14 })]);
      const rCap1 = await poolUndef.start(makePlan(nowMs, 1, 'fixtures/r2-undef-cap'));
      const rCap2 = await poolRelax.start(makePlan(nowMs, 1, 'fixtures/r2-relax-cap'));
      expect((await poolUndef.waitForRun(rCap1.runId)).status).toBe('aborted');
      expect((await poolRelax.waitForRun(rCap2.runId)).status).toBe('aborted');
      expect(execCount).toBe(0);

      nowMs += 1_000;
      relaxedGuard.recordReadings([makeReading(nowMs, { usedPercent: 20, remainingPercent: 80 })]);
      const rOk1 = await poolUndef.start(makePlan(nowMs, 1, 'fixtures/r2-undef-ok'));
      const rOk2 = await poolRelax.start(makePlan(nowMs, 1, 'fixtures/r2-relax-ok'));
      expect((await poolUndef.waitForRun(rOk1.runId)).status).toBe('completed');
      expect((await poolRelax.waitForRun(rOk2.runId)).status).toBe('completed');
      expect(execCount).toBe(2);
    } finally {
      await runtime.dispose();
    }
  });

  it('R2-2 (PN-R1-02/PG-R1-01/Bugbot#1): isolates throwing callbacks and fence persistence errors without crashing', async () => {
    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);
    try {
      let nowMs = Date.now();
      const rt1 = createDefaultMipRuntime({ clock: () => nowMs, pollIntervalMs: 25 });
      const marker1 = join(rt1.stateDirectory, 'r2-cb-pids.json');
      try {
        rt1.recordQuotaReadings([makeReading(nowMs, { usedPercent: 30 })]);
        const pool1 = rt1.createUnitPool({
          maxConcurrency: 1, pollIntervalMs: 25, abortOnQuotaBreach: true,
          onQuotaBreach: () => { throw new Error('observer boom'); },
          onTerminationReport: () => { throw new Error('report boom'); },
          unitExecutor: async (ctx) => { await ctx.runSupervisedCommand(stubbornProcessTreeCommand(marker1)); },
        });
        const run1 = await pool1.start(makePlan(nowMs, 1, 'fixtures/r2-cb-throw'));
        const [p1, g1] = await waitPids(marker1);
        const t0 = performance.now();
        nowMs += 1_000;
        rt1.recordQuotaReadings([makeReading(nowMs, { usedPercent: 91, remainingPercent: 9 })]);
        const done1 = await pool1.waitForRun(run1.runId);
        expect(performance.now() - t0).toBeLessThan(5_000);
        expect(done1.status).toBe('aborted');
        expect(isPidAlive(p1)).toBe(false);
        expect(isPidAlive(g1)).toBe(false);
        await expect(rt1.sessionFenceRegistry.assertResumeAllowed(run1.runId)).rejects.toMatchObject({ code: 'ERR_SESSION_FENCED' });
      } finally {
        await rt1.dispose();
      }

      const failingStore: SessionFenceStore = {
        async putAtomic(rec) {
          if (!rec.sessionId.includes(':cmd-')) throw new Error('simulated run fence disk failure');
          return rec;
        },
        async get() { return null; },
        async has() { return false; },
        async list() { return []; },
      };
      const failingFenceRegistry = new SessionFenceRegistry({ store: failingStore });
      const rt2 = createDefaultMipRuntime({ clock: () => nowMs, pollIntervalMs: 25, sessionFenceRegistry: failingFenceRegistry });
      const marker2 = join(rt2.stateDirectory, 'r2-fence-fail.json');
      try {
        rt2.recordQuotaReadings([makeReading(nowMs, { usedPercent: 30 })]);
        const pool2 = rt2.createUnitPool({
          maxConcurrency: 1, pollIntervalMs: 25, abortOnQuotaBreach: true,
          unitExecutor: async (ctx) => { await ctx.runSupervisedCommand(stubbornProcessTreeCommand(marker2)); },
        });
        const run2 = await pool2.start(makePlan(nowMs, 1, 'fixtures/r2-fence-fail'));
        const [p2, g2] = await waitPids(marker2);
        nowMs += 1_000;
        rt2.recordQuotaReadings([makeReading(nowMs, { usedPercent: 92, remainingPercent: 8 })]);
        const done2 = await pool2.waitForRun(run2.runId);
        expect(done2.status).toBe('aborted');
        expect(isPidAlive(p2)).toBe(false);
        expect(isPidAlive(g2)).toBe(false);
      } finally {
        await rt2.dispose();
      }

      const alwaysFailStore: SessionFenceStore = {
        async putAtomic() { throw new Error('unconditional fence failure'); },
        async get() { return null; },
        async has() { return false; },
        async list() { return []; },
      };
      const rt3 = createDefaultMipRuntime({
        clock: () => nowMs, pollIntervalMs: 25, sessionFenceRegistry: new SessionFenceRegistry({ store: alwaysFailStore }),
      });
      try {
        rt3.recordQuotaReadings([makeReading(nowMs, { usedPercent: 30 })]);
        const entered = Promise.withResolvers<void>();
        const pool3 = rt3.createUnitPool({
          maxConcurrency: 1, pollIntervalMs: 25, abortOnQuotaBreach: true,
          unitExecutor: async (ctx) => {
            entered.resolve();
            await new Promise<void>((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
          },
        });
        const run3 = await pool3.start(makePlan(nowMs, 1, 'fixtures/r2-fence-unconditional'));
        await entered.promise;
        nowMs += 1_000;
        rt3.recordQuotaReadings([makeReading(nowMs, { usedPercent: 93, remainingPercent: 7 })]);
        expect((await pool3.waitForRun(run3.runId)).status).toBe('aborted');
      } finally {
        await rt3.dispose();
      }
      await new Promise((r) => setTimeout(r, 30));
      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('R2-3 (PN-R1-03): waits for slow fence persistence before dispose deletes owned stateDirectory', async () => {
    const nowMs = Date.now();
    let innerStore: FileBackedSessionFenceStore | undefined;
    let stateDir = '';
    const slowStore: SessionFenceStore = {
      async putAtomic(rec: SessionFenceRecord) {
        await new Promise((r) => setTimeout(r, 60));
        innerStore ??= new FileBackedSessionFenceStore(join(stateDir, 'session-fences.json'));
        return innerStore.putAtomic(rec);
      },
      async get(id) { return innerStore ? innerStore.get(id) : null; },
      async has(id) { return innerStore ? innerStore.has(id) : false; },
      async list() { return innerStore ? innerStore.list() : []; },
    };
    const runtime = createDefaultMipRuntime({ clock: () => nowMs, pollIntervalMs: 25, sessionFenceRegistry: new SessionFenceRegistry({ store: slowStore }) });
    stateDir = runtime.stateDirectory;
    runtime.recordQuotaReadings([makeReading(nowMs, { usedPercent: 25 })]);
    const started = Promise.withResolvers<void>();
    const pool = runtime.createUnitPool({
      maxConcurrency: 1, pollIntervalMs: 25,
      unitExecutor: async (ctx) => {
        started.resolve();
        await new Promise<void>((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
      },
    });
    const run = await pool.start(makePlan(nowMs, 1, 'fixtures/r2-slow-fence'));
    await started.promise;
    const abortP = pool.abortRun(run.runId, 'slow_fence_abort');
    const disposeP = runtime.dispose();
    await Promise.all([abortP, disposeP]);
    await new Promise((r) => setTimeout(r, 90));
    await expect(access(stateDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('R2-4 (PG-R1-02): bounds abortRun and dispose for uncooperative unitExecutors and releases port slots', async () => {
    const nowMs = Date.now();
    const runtime = createDefaultMipRuntime({ clock: () => nowMs, pollIntervalMs: 25 });
    try {
      runtime.recordQuotaReadings([makeReading(nowMs, { usedPercent: 20 })]);
      const entered1 = Promise.withResolvers<void>();
      let firstRun = true;
      const pool = runtime.createUnitPool({
        maxConcurrency: 1, pollIntervalMs: 25,
        unitExecutor: async () => {
          if (firstRun) { firstRun = false; entered1.resolve(); await new Promise(() => {}); }
        },
      });
      const r1 = await pool.start(makePlan(nowMs, 1, 'fixtures/r2-hang-1'));
      await entered1.promise;
      const t0 = performance.now();
      const aborted = await pool.abortRun(r1.runId, 'uncooperative_abort');
      expect(performance.now() - t0).toBeLessThan(1_000);
      expect(aborted.status).toBe('aborted');

      const r2 = await pool.start(makePlan(nowMs, 1, 'fixtures/r2-hang-followup'));
      expect((await pool.waitForRun(r2.runId)).status).toBe('completed');

      const entered2 = Promise.withResolvers<void>();
      const hangPool = runtime.createUnitPool({
        maxConcurrency: 1, pollIntervalMs: 25,
        unitExecutor: async () => { entered2.resolve(); await new Promise(() => {}); },
      });
      await hangPool.start(makePlan(nowMs, 1, 'fixtures/r2-hang-dispose'));
      await entered2.promise;
      const t1 = performance.now();
      await runtime.dispose();
      expect(performance.now() - t1).toBeLessThan(1_000);
      await expect(access(runtime.stateDirectory)).rejects.toMatchObject({ code: 'ENOENT' });

      const require = createRequire(import.meta.url);
      const entryUrl = pathToFileURL(fileURLToPath(new URL('../src/index.ts', import.meta.url))).href;
      const script = `
        import { buildBatchExecutionPlan, createDefaultMipRuntime, triageBacklog } from ${JSON.stringify(entryUrl)};
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const rt = createDefaultMipRuntime({ clock: () => nowMs, pollIntervalMs: 25 });
        rt.recordQuotaReadings([{
          bucketId: 'gemini-5h', providerFamily: 'gemini', sourceCli: 'agy', window: '5h',
          usedPercent: 20, remainingPercent: 80, windowDurationMs: 18_000_000,
          resetAt: new Date(nowMs + 9_000_000).toISOString(), collectedAt: nowIso,
        }]);
        const entered = Promise.withResolvers();
        const pool = rt.createUnitPool({
          maxConcurrency: 1, pollIntervalMs: 25,
          unitExecutor: async () => { entered.resolve(); await new Promise(() => {}); },
        });
        const plan = buildBatchExecutionPlan(triageBacklog({
          repoSlug: 'fixtures/standalone-dispose',
          issues: [{ number: 1, title: 'Hang', labels: [], updatedAt: nowIso, paths: ['features/hang/a.ts'] }],
        }, {}, nowIso));
        (async () => {
          await pool.start(plan);
          await entered.promise;
          await rt.dispose();
          process.stdout.write(JSON.stringify({ disposed: true, stateDirectory: rt.stateDirectory }));
        })().catch((e) => { console.error(e); process.exitCode = 1; });
      `;
      const { stdout } = await promisify(execFile)(
        process.execPath, [require.resolve('tsx/cli'), '-e', script], { timeout: 10_000 },
      );
      const standalone = JSON.parse(stdout.trim()) as { disposed: boolean; stateDirectory: string };
      expect(standalone.disposed).toBe(true);
      expect(existsSync(standalone.stateDirectory)).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it('R2-5 (Bugbot#2): re-checks freezeOnUnitFailure after async dispatch awaits so queued units never start', async () => {
    const nowMs = Date.now();
    const guard = new QuotaVelocityGuard();
    const origAcquire = guard.evaluateAndAcquireDispatch.bind(guard);
    const u1Failed = Promise.withResolvers<void>();
    let u3Blocked = false;
    guard.evaluateAndAcquireDispatch = async (req) => {
      if (req.requestId.endsWith(':unit-3')) { u3Blocked = true; await u1Failed.promise; }
      return origAcquire(req);
    };
    const runtime = createDefaultMipRuntime({ quotaGuard: guard, clock: () => nowMs, pollIntervalMs: 25 });
    try {
      runtime.recordQuotaReadings([makeReading(nowMs, { usedPercent: 20 })]);
      const dispatched: string[] = [];
      const u2Started = Promise.withResolvers<void>();
      const pool = runtime.createUnitPool({
        maxConcurrency: 2, pollIntervalMs: 25, freezeOnUnitFailure: true,
        unitExecutor: async (ctx) => {
          dispatched.push(ctx.unit.unitId);
          if (ctx.unit.unitId === 'unit-1') {
            await u2Started.promise;
            await poll(() => u3Blocked, (v) => v);
            setTimeout(() => u1Failed.resolve(), 30).unref();
            throw new Error('u1 failed while u3 awaited quota');
          }
          if (ctx.unit.unitId === 'unit-2') {
            u2Started.resolve();
          }
        },
      });
      const run = await pool.start(makePlan(nowMs, 3, 'fixtures/r2-freeze-race'));
      const done = await pool.waitForRun(run.runId);
      expect(done.status).toBe('failed');
      expect(dispatched).not.toContain('unit-3');
      expect(done.units.find((u) => u.unitId === 'unit-3')?.status).toBe('pending');
    } finally {
      u1Failed.resolve();
      await runtime.dispose();
    }
  });

  it('R2-6 (Bugbot#4/PN-R1-04): isolates concurrent and sequential runSupervisedCommand calls within one unit', async () => {
    const nowMs = Date.now();
    const runtime = createDefaultMipRuntime({ clock: () => nowMs, pollIntervalMs: 25 });
    try {
      runtime.recordQuotaReadings([makeReading(nowMs, { usedPercent: 20 })]);
      const outputs: string[] = [];
      const pool = runtime.createUnitPool({
        maxConcurrency: 1, pollIntervalMs: 25,
        unitExecutor: async (ctx) => {
          const [a, b] = await Promise.all([
            ctx.runSupervisedCommand({ command: process.execPath, args: ['-e', 'setTimeout(() => process.stdout.write("cmd-a"), 40)'] }),
            ctx.runSupervisedCommand({ command: process.execPath, args: ['-e', 'setTimeout(() => process.stdout.write("cmd-b"), 20)'] }),
          ]);
          const c = await ctx.runSupervisedCommand({ command: process.execPath, args: ['-e', 'process.stdout.write("cmd-c")'] });
          expect([a.exitCode, b.exitCode, c.exitCode]).toEqual([0, 0, 0]);
          outputs.push(a.stdout, b.stdout, c.stdout);
        },
      });
      const run = await pool.start(makePlan(nowMs, 1, 'fixtures/r2-multi-cmd'));
      expect((await pool.waitForRun(run.runId)).status).toBe('completed');
      expect(outputs).toEqual(['cmd-a', 'cmd-b', 'cmd-c']);
    } finally {
      await runtime.dispose();
    }
  });

  it('E8b: consumes a triage nonce on disk, rejects five invalid merge approvals, then merges exactly the approved proof', async () => {
    const harness = await localGitHarness();
    const approvalKey = randomBytes(32);
    const nowMs = Date.now(), nowIso = new Date(nowMs).toISOString();
    const issue = { number: 1, title: 'Update base', labels: [], updatedAt: nowIso, paths: ['src/base.ts'] };
    const rt = createDefaultMipRuntime({
      approvalKey, clock: () => nowMs, quotaFamily: 'codex', pollIntervalMs: 25, gateCommands: [tsGate],
      repositories: { [harness.repoSlug]: { repoPath: harness.repoPath, worktreeRoot: harness.worktreeRoot } },
      fetchOpenBacklog: async repoSlug => ({ repoSlug, issues: repoSlug === harness.repoSlug ? [issue] : [] }),
      resolveWorkerCommand: () => fileWorker({ 'src/base.ts': 'export const base = 2;\n' }),
      reviewWipProvider: harness.reviews,
    });
    try {
      rt.recordQuotaReadings([makeReading(nowMs, { providerFamily: 'codex', usedPercent: 20 })]);
      const { service } = rt, { repoSlug, baseline } = harness;
      const proposal = await service.runTriage({ repoSlug, nowIso });
      const plan = await service.buildPlan({ proposalId: proposal.proposalId });
      const { runId } = await service.startExecution({ planId: plan.planId });
      const done = await waitRun(service, runId);
      expect(done.status).toBe('completed');
      const unit = done.units[0]!;
      expect(unit.status).toBe('succeeded');
      const { queueItemId } = await service.enqueueMergeCandidate({ repoSlug, branchName: unit.branchName!, runId, unitId: unit.unitId });
      const ready = await service.processNextMergeCandidate();
      expect(ready).toMatchObject({ status: 'ready_for_human_merge', queueItemId, proof: { autoMergeAllowed: false } });
      const proof = ready!.proof!;
      expect(proof.gateLogs).toContainEqual(expect.objectContaining({ gateId: tsGate.gateId, exitCode: 0 }));
      expect(await harness.mainSha()).toBe(baseline);

      const empty = await service.runTriage({ repoSlug: 'fixtures/e8b-empty-triage', nowIso });
      expect(empty.proposedMutations).toEqual([]);
      const nonceA = randomUUID(), nonceB = randomUUID();
      const common = { v: 1, protocol: 'mip_appr.v1', approvedBy: 'fixture-reviewer',
        issuedAtMs: nowMs, expiresAtMs: nowMs + 60_000 } as const;
      const triageReceipt = signHumanApprovalReceipt(approvalKey, {
        ...common, receiptId: randomUUID(), action: 'triage_apply', targetId: empty.proposalId,
        payloadSha256: empty.proposalSha256, nonce: nonceA,
      });
      const noncePath = (nonce: string) => join(rt.stateDirectory, 'nonces', sha256(nonce) + '.used');
      expect(existsSync(noncePath(nonceA))).toBe(false);
      const applied = await service.applyTriage({ proposalId: empty.proposalId, receipt: triageReceipt });
      expect(applied).toMatchObject({ status: 'applied', remoteWritesExecuted: 0 });
      expect(await readFile(noncePath(nonceA), 'utf8')).toBe('consumed\n');
      expect(await harness.mainSha()).toBe(baseline);

      const mergeReceipt = (overrides: Partial<Omit<HumanApprovalReceipt, 'signature'>> = {}, key = approvalKey) =>
        signHumanApprovalReceipt(key, { ...common, receiptId: randomUUID(), nonce: randomUUID(),
          action: 'merge_queue_execute', targetId: queueItemId, payloadSha256: proof.proofDigestSha256, ...overrides });
      const invalid = [
        [null, 'ERR_APPROVAL_REQUIRED'],
        [mergeReceipt({}, randomBytes(32)), 'ERR_APPROVAL_INVALID'],
        [mergeReceipt({ payloadSha256: sha256('wrong-proof-digest') }), 'ERR_APPROVAL_MISMATCH'],
        [mergeReceipt({ issuedAtMs: nowMs - 60_000, expiresAtMs: nowMs - 1 }), 'ERR_APPROVAL_EXPIRED'],
        [mergeReceipt({ nonce: nonceA }), 'ERR_APPROVAL_REPLAYED'],
      ] as const;
      for (const [receipt, code] of invalid) {
        const attempt = service.approveAndMerge({ queueItemId, receipt });
        await expect(attempt).rejects.toBeInstanceOf(ApprovalRequiredError);
        await expect(attempt).rejects.toMatchObject({ code });
        expect(await harness.mainSha()).toBe(baseline);
      }
      const merged = await service.approveAndMerge({ queueItemId, receipt: mergeReceipt({ nonce: nonceB }) });
      expect(merged).toMatchObject({ status: 'merged', mergedMainSha: proof.rebasedHeadSha });
      expect(merged.mergedMainSha).not.toBe(baseline);
      expect(await harness.mainSha()).toBe(merged.mergedMainSha);
      expect(existsSync(noncePath(nonceB))).toBe(true);
    } finally {
      await rt.dispose();
      await harness.close();
    }
  });
});
