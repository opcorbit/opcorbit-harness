import { randomBytes } from 'node:crypto';
import { access, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPidAlive, type ProcessGroupTerminationReport }
  from '../../plane1-runtime-guard/src/process-group-supervisor';
import { QuotaVelocityGuard } from '../../plane1-runtime-guard/src/quota-velocity-guard';
import type { QuotaBucketReading, QuotaProviderFamily } from '../../plane1-runtime-guard/src/types';
import {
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
});
