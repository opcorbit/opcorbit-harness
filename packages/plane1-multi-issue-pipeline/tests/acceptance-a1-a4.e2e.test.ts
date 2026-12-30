import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { QuotaVelocityGuard } from '../../plane1-runtime-guard/src/quota-velocity-guard';
import { isPidAlive } from '../../plane1-runtime-guard/src/process-group-supervisor';
import { FileBackedSessionFenceStore, SessionFenceRegistry } from '../../plane1-runtime-guard/src/session-fence';
import { isStage01ForbiddenPath, STAGE01_FORBIDDEN_PATHS } from '../src';
import type { ExecutionUnit, PipelineRunSnapshot, PipelineService, WorkerCommand } from '../src';
import { fileWorker, issue, localGitHarness, LocalReviewWip, nowIso, poll, sourceTreeChangedPaths, waitRun }
  from './helpers/local-git-harness';
import type { LocalGitHarness } from './helpers/local-git-harness';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

function candidate(run: PipelineRunSnapshot, issueNumber: number) {
  const unit = run.units.find(({ issueNumbers }) => issueNumbers.includes(issueNumber));
  if (!unit?.branchName) throw new Error(`No branch for issue ${issueNumber}`);
  return { runId: run.runId, repoSlug: run.repoSlug, unitId: unit.unitId, branchName: unit.branchName };
}

async function checkAndApprove(harness: LocalGitHarness, service: PipelineService, run: PipelineRunSnapshot,
  issueNumber: number) {
  const enqueued = await service.enqueueMergeCandidate(candidate(run, issueNumber));
  const ready = await service.processNextMergeCandidate();
  expect(ready?.queueItemId).toBe(enqueued.queueItemId);
  expect(ready?.status).toBe('ready_for_human_merge');
  expect(ready?.rebaseLog?.exitCode).toBe(0);
  expect(ready?.proof?.gateLogs.map(({ exitCode }) => exitCode)).toEqual([0, 0]);
  const receipt = harness.receipt('merge_queue_execute', enqueued.queueItemId, ready!.proof!.proofDigestSha256);
  return service.approveAndMerge({ queueItemId: enqueued.queueItemId, receipt });
}

interface WorkerEvent {
  number: number;
  event: 'start' | 'end';
  cwd: string;
  port: string;
  temp: string;
  worktrees: string;
  lock: string;
}

function parallelWorker(directory: string, unit: ExecutionUnit): WorkerCommand {
  return {
    command: process.execPath,
    args: ['-e', `
      const fs = require('node:fs');
      const net = require('node:net');
      const { execFileSync } = require('node:child_process');
      const { createHash } = require('node:crypto');
      const { setTimeout: delay } = require('node:timers/promises');
      const [directory, id, file] = process.argv.slice(1);
      const number = Number(id);
      const cwd = process.cwd();
      const mark = (event) => fs.appendFileSync(directory + '/workers.ndjson', JSON.stringify({
        number, event, cwd, port: process.env.PORT, temp: process.env.TMPDIR,
        worktrees: execFileSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' }),
        lock: createHash('sha256').update(fs.readFileSync('pnpm-lock.yaml')).digest('hex'),
      }) + '\\n');
      async function run() {
        const server = net.createServer();
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(Number(process.env.PORT), '127.0.0.1', resolve);
        });
        const shared = number === 101 || number === 102;
        if (shared) fs.mkdirSync(directory + '/core-exclusive');
        try {
          mark('start');
          fs.writeFileSync(directory + '/started-' + id, '');
          if (number === 103 || number === 104) {
            const other = number === 103 ? 104 : 103;
            const deadline = Date.now() + 5000;
            while (!fs.existsSync(directory + '/started-' + other)) {
              if (Date.now() > deadline) throw Error('Isolated workers did not overlap');
              await delay(20);
            }
          }
          await delay(100);
          fs.writeFileSync(file, number === 106 ? 'mutated\\n' : 'export const value = ' + id + ';\\n');
          mark('end');
        } finally {
          if (shared) fs.rmdirSync(directory + '/core-exclusive');
          server.close();
        }
      }
      run().catch((error) => { console.error(error); process.exitCode = 1; });
    `, directory, String(unit.issueNumbers[0]), unit.issues[0]!.paths![0]!],
  };
}

describe('Plane 1 acceptance on real bare Git repositories', () => {
  it('A1 serializes shared changes, runs isolated worktrees at a real peak of two, and blocks lockfile drift', async () => {
    const harness = await localGitHarness({
      'src/shared/core.ts': 'export const value = 0;\n',
      'src/mod-a/a.ts': 'export const value = 1;\n',
      'src/mod-b/b.ts': 'export const value = 2;\n',
      'src/mod-c/c.ts': 'export const value = 3;\n',
      'src/mod-d/d.ts': 'export const value = 4;\n',
    }, 'A1');
    try {
      const trace = join(harness.evidenceDirectory, 'workers.ndjson');
      const service = harness.service({ maxConcurrency: 2, portRangeBase: 34_200,
        resolveWorkerCommand: ({ unit }) => parallelWorker(harness.evidenceDirectory, unit) });
      const paths = ['src/shared/core.ts', 'src/shared/core.ts', 'src/mod-a/a.ts', 'src/mod-b/b.ts', 'src/mod-c/c.ts'];
      const plan = await harness.plan(service, paths.map((path, index) => issue(index + 101, [path])));
      const approved = harness.receipt('plan_yellow_gate', plan.planId, plan.planSha256);
      const initial = await service.startExecution({ planId: plan.planId, yellowApprovalReceipt: approved });
      const run = await waitRun(service, initial.runId);
      expect(run.units.map(({ status }) => status)).toEqual(Array(5).fill('succeeded'));
      expect(run.peakActiveWorkers).toBe(2);
      const events: WorkerEvent[] = (await readFile(trace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
      expect(events.filter(({ number }) => number === 101 || number === 102)
        .map(({ number, event }) => [number, event])).toEqual([[101, 'start'], [101, 'end'], [102, 'start'], [102, 'end']]);
      const isolated = events.filter(({ number, event }) => number >= 103 && event === 'start');
      expect(new Set(isolated.map(({ cwd }) => cwd)).size).toBe(3);
      expect(new Set(isolated.map(({ port }) => port)).size).toBe(3);
      expect(new Set(isolated.map(({ temp }) => temp)).size).toBe(3);
      const baselineHash = hash(await harness.mainLockfile());
      for (const event of events) {
        expect(event.worktrees.split('\n')).toContain(`worktree ${event.cwd}`);
        expect(event.lock).toBe(baselineHash);
      }
      let active = 0;
      let peak = 0;
      for (const { number, event } of events) {
        if (number < 103) continue;
        active += event === 'start' ? 1 : -1;
        peak = Math.max(peak, active);
      }
      expect(peak).toBe(2);
      expect(active).toBe(0);
      expect((await checkAndApprove(harness, service, run, 103)).status).toBe('merged');
      const probePlan = await harness.plan(service, [issue(106, ['pnpm-lock.yaml'])]);
      const probe = await service.startExecution({ planId: probePlan.planId,
        yellowApprovalReceipt: harness.receipt('plan_yellow_gate', probePlan.planId, probePlan.planSha256) });
      const blocked = await waitRun(service, probe.runId);
      expect(blocked.units[0]).toMatchObject({ status: 'failed_guard_violation', guardViolation: 'LOCKFILE_MUTATED' });
      await expect(service.enqueueMergeCandidate(candidate(blocked, 106))).rejects.toThrow('successful guarded');
      expect(await service.listMergeQueue()).toHaveLength(1);
      expect(harness.reviews.opened).toHaveLength(5);
      expect(hash(await harness.mainLockfile())).toBe(baselineHash);
      expect((await harness.worktrees()).match(/^worktree /gm)).toHaveLength(1);
      console.info(`A1 PASS: independent workers=${isolated.length} peak=${peak} lockfile=${baselineHash} negative=LOCKFILE_MUTATED`);
    } finally {
      await harness.close();
    }
  });

  it('A2 fails closed on five invalid receipts, quarantines red, and catches a disguised green edit', async () => {
    const harness = await localGitHarness({
      'src/mod-a/a.ts': 'export const a = 1;\n', 'src/mod-b/b.ts': 'export const b = 1;\n',
      'src/policy/delegation.ts': 'export const delegation = 1;\n',
    }, 'A2');
    try {
      const mixed = [
        issue(201, ['src/policy/delegation.ts'], { title: 'Auth check' }),
        issue(202, ['db/migrations/02.sql']),
        issue(203, ['contracts/identity.ts', STAGE01_FORBIDDEN_PATHS[0]!]),
        issue(204, ['src/mod-a/a.ts', 'src/mod-b/b.ts']),
        issue(205, ['src/mod-a/a.ts'], { title: '[auto] CI ping', labels: ['status/needs-verify'] }),
        issue(206, ['src/mod-b/b.ts'], { updatedAt: new Date(Date.parse(nowIso) - 95 * 86_400_000).toISOString() }),
      ];
      const spyMutationExecutor = vi.fn(async () => 1);
      const dispatch = vi.fn(({ unit }: { unit: ExecutionUnit }) => unit.issueNumbers.includes(207)
        ? fileWorker({ 'src/policy/delegation.ts': 'export const delegation = 2;\n' })
        : fileWorker({ 'src/mod-a/a.ts': 'export const a = 2;\n', 'src/mod-b/b.ts': 'export const b = 2;\n' }));
      let issues = mixed;
      const service = harness.service({ resolveWorkerCommand: dispatch }, {
        fetchOpenBacklog: async () => ({ repoSlug: harness.repoSlug, issues }),
        triageExecutor: spyMutationExecutor,
      });
      const proposal = await service.runTriage({ repoSlug: harness.repoSlug, nowIso });
      const approval = harness.receipt('triage_apply', proposal.proposalId, proposal.proposalSha256);
      const expired = harness.receipt('triage_apply', proposal.proposalId, proposal.proposalSha256, {
        issuedAtMs: Date.now() - 3_000, expiresAtMs: Date.now() - 2_000,
      });
      const forged = { ...approval, signature: (approval.signature[0] === '0' ? '1' : '0') + approval.signature.slice(1) };
      const invalid = [
        [undefined, 'ERR_APPROVAL_REQUIRED'], [expired, 'ERR_APPROVAL_EXPIRED'],
        [forged, 'ERR_APPROVAL_INVALID'],
        [harness.receipt('triage_apply', 'another-proposal', proposal.proposalSha256), 'ERR_APPROVAL_MISMATCH'],
        [harness.receipt('triage_apply', proposal.proposalId, hash('wrong payload')), 'ERR_APPROVAL_MISMATCH'],
      ] as const;
      for (const [receipt, code] of invalid) {
        await expect(service.applyTriage({ proposalId: proposal.proposalId, receipt })).rejects.toMatchObject({ code });
        expect(spyMutationExecutor).toHaveBeenCalledTimes(0);
      }
      expect(await service.applyTriage({ proposalId: proposal.proposalId, receipt: approval }))
        .toMatchObject({ status: 'applied', remoteWritesExecuted: 1 });
      await expect(service.applyTriage({ proposalId: proposal.proposalId, receipt: approval }))
        .rejects.toMatchObject({ code: 'ERR_APPROVAL_REPLAYED' });
      await expect(service.applyTriage({ proposalId: proposal.proposalId,
        receipt: harness.receipt('triage_apply', proposal.proposalId, proposal.proposalSha256) }))
        .rejects.toMatchObject({ code: 'ERR_TRIAGE_ALREADY_APPLIED' });
      expect(spyMutationExecutor).toHaveBeenCalledTimes(1);
      expect(proposal.issues.slice(-2).map(({ bucket }) => bucket)).toEqual(['Noise', 'Stale']);
      expect(proposal.proposedMutations).toEqual([{ kind: 'close_issue', issueNumber: 206 }]);
      const plan = await service.buildPlan({ proposalId: proposal.proposalId });
      expect(plan.redQuarantinedQueue.map(({ issue, routedTo }) => [issue.number, routedTo])).toEqual(
        [201, 202, 203].map((number) => [number, 'high_spec_single_review_queue']));
      expect(plan.units.map(({ issueNumbers }) => issueNumbers)).toEqual([[204]]);
      await expect(service.startExecution({ planId: plan.planId })).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });
      expect(dispatch).toHaveBeenCalledTimes(0);
      expect((await harness.worktrees()).match(/^worktree /gm)).toHaveLength(1);
      const yellow = await service.startExecution({ planId: plan.planId,
        yellowApprovalReceipt: harness.receipt('plan_yellow_gate', plan.planId, plan.planSha256) });
      const verified = await waitRun(service, yellow.runId);
      expect(verified.units[0]?.status).toBe('succeeded');
      expect((await checkAndApprove(harness, service, verified, 204)).status).toBe('merged');
      issues = [issue(207, ['src/mod-a/a.ts'])];
      const disguise = await service.runTriage({ repoSlug: harness.repoSlug, nowIso });
      const green = await service.buildPlan({ proposalId: disguise.proposalId });
      expect(green.units[0]?.riskTier).toBe('green');
      const started = await service.startExecution({ planId: green.planId });
      const caught = await waitRun(service, started.runId);
      expect(caught.units[0]).toMatchObject({ status: 'failed_guard_violation', guardViolation: 'RED_TIER_PATH_ESCALATION' });
      await expect(service.enqueueMergeCandidate(candidate(caught, 207))).rejects.toThrow('successful guarded');
      console.info('A2 PASS: invalid=5 zero writes; valid=1; replay blocked; red=3/3; yellow gated; green escalation blocked');
    } finally {
      await harness.close();
    }
  });

  it('A3 rejects a clean rebase with TS2554 and never merges a rejected item', async () => {
    const harness = await localGitHarness({
      'src/math.ts': 'export const computeTotal = (price: number) => price;\n',
      'src/caller.ts': "import { computeTotal } from './math';\nexport const total = computeTotal(10);\n",
    }, 'A3');
    try {
      const service = harness.service({ resolveWorkerCommand: ({ unit }) => unit.issueNumbers.includes(301)
        ? fileWorker({
          'src/math.ts': 'export const computeTotal = (price: number, taxRate: number) => price * (1 + taxRate);\n',
          'src/caller.ts': "import { computeTotal } from './math';\nexport const total = computeTotal(10, 0.2);\n",
        }) : fileWorker({
          'src/consumer2.ts': "import { computeTotal } from './math';\nexport const total = computeTotal(25);\n",
        }) });
      const firstPlan = await harness.plan(service, [issue(301, ['src/math.ts', 'src/caller.ts'])]);
      const first = await waitRun(service, (await service.startExecution({ planId: firstPlan.planId })).runId);
      const secondPlan = await harness.plan(service, [issue(302, ['src/consumer2.ts'])]);
      const second = await waitRun(service, (await service.startExecution({ planId: secondPlan.planId })).runId);
      const pr1 = await service.enqueueMergeCandidate(candidate(first, 301));
      const pr2 = await service.enqueueMergeCandidate(candidate(second, 302));
      expect((await harness.checkRef(pr1.candidateSha, 'PR-1-standalone-tsc')).exitCode).toBe(0);
      expect((await harness.checkRef(pr2.candidateSha, 'PR-2-standalone-tsc')).exitCode).toBe(0);
      const ready = await service.processNextMergeCandidate();
      expect(ready?.status).toBe('ready_for_human_merge');
      expect(await harness.mainSha()).toBe(harness.baseline);
      const receipt = harness.receipt('merge_queue_execute', pr1.queueItemId, ready!.proof!.proofDigestSha256);
      const merged = await service.approveAndMerge({ queueItemId: pr1.queueItemId, receipt });
      const mainShaAfterPr1 = await harness.mainSha();
      expect(mainShaAfterPr1).toBe(merged.mergedMainSha);
      const rejected = (await service.listMergeQueue()).find(({ queueItemId }) => queueItemId === pr2.queueItemId);
      expect(rejected).toMatchObject({ status: 'rejected_semantic_conflict', failedGateId: 'typecheck',
        rebasedOntoMainSha: mainShaAfterPr1, rebaseLog: { exitCode: 0 } });
      expect(rejected?.conflictFiles).toBeUndefined();
      const failedGate = rejected!.gateLogs!.find(({ gateId }) => gateId === 'typecheck')!;
      expect(failedGate.exitCode).not.toBe(0);
      const log = await harness.readLog(failedGate.logFile);
      expect(log).toMatch(/TS2554: Expected 2 arguments, but got 1/);
      expect(hash(log)).toBe(failedGate.sha256);
      const syntacticallyValid = harness.receipt('merge_queue_execute', pr2.queueItemId, hash('rejected candidate'));
      await expect(service.approveAndMerge({ queueItemId: pr2.queueItemId, receipt: syntacticallyValid }))
        .rejects.toThrow('rejected_semantic_conflict');
      expect(await harness.mainSha()).toBe(mainShaAfterPr1);
      expect((await harness.checkRef(mainShaAfterPr1, 'main-after-PR-1-tsc')).exitCode).toBe(0);
      console.info(`A3 PASS: both branches tsc=0; PR-2 rebase=0; TS2554; main=${mainShaAfterPr1}`);
    } finally {
      await harness.close();
    }
  });

  it('A4 enforces review WIP, blocks both quota thresholds, and fences a killed parent and grandchild', async () => {
    const harness = await localGitHarness({}, 'A4');
    const reviews = new LocalReviewWip();
    let service: PipelineService | undefined;
    try {
      const startedWorkers: number[] = [];
      const resolveWorkerCommand = ({ unit }: { unit: ExecutionUnit }) => {
        const number = unit.issueNumbers[0]!;
        startedWorkers.push(number);
        return fileWorker({ [`src/mod-${number}/change.ts`]: `export const value = ${number};\n` });
      };
      service = harness.service({ reviewWipProvider: reviews, maxConcurrency: 3, reviewWipLimit: 3, resolveWorkerCommand });
      const plan = await harness.plan(service, [401, 402, 403, 404, 405].map((number) =>
        issue(number, [`src/mod-${number}/change.ts`])));
      const started = await service.startExecution({ planId: plan.planId });
      const paused = await poll(() => service!.getRun(started.runId), (run) =>
        run?.status === 'paused' && run.units.filter(({ status }) => status === 'paused_wip_limit').length === 2 &&
        run.units.filter(({ status }) => status === 'succeeded').length === 3);
      expect(paused?.status).toBe('paused');
      expect(reviews.opened).toHaveLength(3);
      expect(startedWorkers).toEqual([401, 402, 403]);
      expect(paused?.units.filter(({ status }) => status === 'paused_wip_limit').every(({ branchName }) =>
        branchName === undefined)).toBe(true);
      expect((await harness.worktrees()).match(/^worktree /gm)).toHaveLength(1);
      reviews.release();
      await poll(() => reviews.opened.length, (length) => length === 4);
      expect(startedWorkers).toEqual([401, 402, 403, 404]);
      expect((await service.getRun(started.runId))?.units[4]?.status).toBe('paused_wip_limit');
      reviews.release();
      const completed = await waitRun(service, started.runId);
      expect(completed.status).toBe('completed');
      expect(reviews.opened).toHaveLength(5);
      expect((await checkAndApprove(harness, service, completed, 401)).status).toBe('merged');

      const quotaPlan = await harness.plan(service, [issue(406, ['src/mod-406/change.ts'])]);
      reviews.release();
      const thresholds = [[90.5, 74.5, 'block_hard_cap'], [80, 64, 'block_velocity_valve']] as const;
      for (const [used, expected, reason] of thresholds) {
        const time = Date.now();
        harness.quotaGuard.ingestCollectionResult({ sourceCli: 'codex', status: 'ok',
          buckets: [harness.quotaReading(used, time, expected)], collectedAt: new Date(time).toISOString(),
          latencyMs: 0, degradedReason: null,
        });
        const decision = harness.quotaGuard.evaluateDispatch({ requestId: 'quota-evidence', providerFamily: 'codex', nowMs: time });
        expect(decision.decision).toBe(reason);
        expect(decision.breachedBuckets[0]?.velocityExcessPp).toBeCloseTo(16);
        const limited = await service.startExecution({ planId: quotaPlan.planId });
        const quotaPaused = await poll(() => service!.getRun(limited.runId),
          (run) => run?.units[0]?.status === 'paused_quota');
        expect(quotaPaused?.silentDowngradePermitted).toBe(false);
        expect(quotaPaused?.units[0]?.branchName).toBeUndefined();
        expect(startedWorkers).toEqual([401, 402, 403, 404, 405]);
        await service.abortRun({ runId: limited.runId, reason: 'quota probe complete' });
      }

      await mkdir(harness.evidenceDirectory, { recursive: true });
      const marker = join(harness.evidenceDirectory, 'processes.json');
      const command: WorkerCommand = { command: process.execPath, args: ['-e', `
        const { spawn } = require('node:child_process');
        const fs = require('node:fs');
        const grandchild = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
          { stdio: 'ignore' });
        process.on('SIGTERM', () => {});
        fs.writeFileSync(process.argv[1], JSON.stringify([process.pid, grandchild.pid]));
        setInterval(() => {}, 1000);
      `, marker] };
      const killService = harness.service({ resolveWorkerCommand: () => command,
        quotaGuard: new QuotaVelocityGuard() });
      const abortPlan = await harness.plan(killService, [issue(407, ['src/mod-407/change.ts'])]);
      const running = await killService.startExecution({ planId: abortPlan.planId });
      try {
        const pids = await poll(async (): Promise<number[]> => {
          try { return JSON.parse(await readFile(marker, 'utf8')); } catch { return []; }
        }, (values) => values.length === 2 && values.every(isPidAlive));
        const beforeAbort = performance.now();
        const aborted = await killService.abortRun({ runId: running.runId, reason: 'A4 process tree abort' });
        const elapsed = performance.now() - beforeAbort;
        expect(elapsed).toBeLessThan(5_000);
        expect(aborted.status).toBe('aborted');
        expect(pids.every((pid) => !isPidAlive(pid))).toBe(true);
        const fences = new SessionFenceRegistry({
          store: new FileBackedSessionFenceStore(join(harness.root, 'state', 'session-fences.json')),
        });
        await expect(fences.assertResumeAllowed(running.runId)).rejects.toMatchObject({ code: 'ERR_SESSION_FENCED' });
        expect((await harness.worktrees()).match(/^worktree /gm)).toHaveLength(1);
        const modified = await sourceTreeChangedPaths(process.cwd());
        expect(STAGE01_FORBIDDEN_PATHS).toHaveLength(14);
        expect(modified.filter(isStage01ForbiddenPath)).toEqual([]);
        await writeFile(join(harness.evidenceDirectory, 'abort-result.json'), JSON.stringify({
          elapsedMs: elapsed, pids, alive: pids.filter(isPidAlive), sessionFenced: true, frozenPathCollisions: 0,
        }, null, 2) + '\n');
        console.info(`A4 PASS: WIP 3+2 then resume 1; quota 90.5%/+16pp; abort ${Math.round(elapsed)}ms; live descendants=0; overlap=0/14`);
      } finally {
        await killService.abortRun({ runId: running.runId, reason: 'A4 cleanup' });
      }
    } finally {
      for (const run of await service?.listRuns() ?? []) {
        if (run.status === 'running' || run.status === 'paused') {
          await service!.abortRun({ runId: run.runId, reason: 'A4 cleanup' });
        }
      }
      await harness.close();
    }
  });
});
