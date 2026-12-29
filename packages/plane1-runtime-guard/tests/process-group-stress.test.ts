import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DoubleEscDetector,
  FileBackedSessionFenceStore,
  ProcessGroupSupervisor,
  SerialBucketMutex,
  SessionFenceRegistry,
  SessionFencedError,
  StallReaper,
  isPidAlive,
  isProcessGroupAlive,
  terminateProcessGroup,
  type StallReapEvent,
} from '../src/index.ts';

function assertPidEsrch(pid: number): void {
  let code: string | undefined;
  try {
    process.kill(pid, 0);
  } catch (err) {
    code = (err as NodeJS.ErrnoException)?.code;
  }
  expect(code).toBe('ESRCH');
}

function assertProcessGroupEsrch(pgid: number): void {
  let code: string | undefined;
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    code = (err as NodeJS.ErrnoException)?.code;
  }
  expect(code).toBe('ESRCH');
}

/**
 * Builds a real 3-level OS process tree script (parent -> child -> grandchild)
 * simulating hung or SIGTERM-ignoring BYOS CLI subtrees (`agy`/`codex`/`grok`).
 */
function buildThreeLevelTreeScript(ignoreSigterm: boolean): string {
  const trapLine = ignoreSigterm
    ? "process.on('SIGTERM', () => {});"
    : '';

  const grandchildCode = [
    trapLine,
    "process.stdout.write('GRANDCHILD_PID=' + process.pid + '\\n');",
    'setInterval(() => {}, 60000);',
  ].join(' ');

  const childCode = [
    "const { spawn } = require('node:child_process');",
    trapLine,
    "process.stdout.write('CHILD_PID=' + process.pid + '\\n');",
    `const gc = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}], { stdio: ['ignore', 'pipe', 'inherit'] });`,
    'gc.stdout.pipe(process.stdout);',
    'setInterval(() => {}, 60000);',
  ].join(' ');

  const parentCode = [
    "const { spawn } = require('node:child_process');",
    trapLine,
    "process.stdout.write('PARENT_PID=' + process.pid + '\\n');",
    `const ch = spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: ['ignore', 'pipe', 'inherit'] });`,
    'ch.stdout.pipe(process.stdout);',
    'setInterval(() => {}, 60000);',
  ].join(' ');

  return parentCode;
}

async function spawnThreeLevelRealTree(
  supervisor: ProcessGroupSupervisor,
  options: {
    sessionId: string;
    policyEpoch: number;
    ignoreSigterm: boolean;
    gracePeriodMs: number;
    serialLease?: Awaited<ReturnType<SerialBucketMutex['acquire']>> | null;
    stallIdleTimeoutMs?: number;
    tenantId?: string;
    partitionKey?: string;
  },
): Promise<{
  handle: Awaited<ReturnType<ProcessGroupSupervisor['spawnManaged']>>;
  parentPid: number;
  childPid: number;
  grandchildPid: number;
}> {
  let parentPid: number | null = null;
  let childPid: number | null = null;
  let grandchildPid: number | null = null;
  let buffer = '';

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const readyTimer = setTimeout(() => {
    rejectReady(
      new Error(
        `Timed out waiting for 3-level process tree PIDs (parent=${String(parentPid)}, child=${String(childPid)}, grandchild=${String(grandchildPid)})`,
      ),
    );
  }, 8_000);
  readyTimer.unref();

  const handle = await supervisor.spawnManaged({
    sessionId: options.sessionId,
    policyEpoch: options.policyEpoch,
    tenantId: options.tenantId,
    partitionKey: options.partitionKey,
    command: process.execPath,
    args: ['-e', buildThreeLevelTreeScript(options.ignoreSigterm)],
    gracePeriodMs: options.gracePeriodMs,
    maxTotalSlaMs: 5_000,
    serialLease: options.serialLease ?? null,
    stallIdleTimeoutMs: options.stallIdleTimeoutMs,
    onStdout: (chunk) => {
      buffer += chunk;
      for (const line of buffer.split(/\r?\n/)) {
        const p = line.match(/^PARENT_PID=(\d+)$/);
        if (p) parentPid = Number.parseInt(p[1]!, 10);
        const c = line.match(/^CHILD_PID=(\d+)$/);
        if (c) childPid = Number.parseInt(c[1]!, 10);
        const g = line.match(/^GRANDCHILD_PID=(\d+)$/);
        if (g) grandchildPid = Number.parseInt(g[1]!, 10);
      }
      if (parentPid && childPid && grandchildPid) {
        clearTimeout(readyTimer);
        resolveReady();
      }
    },
  });

  await readyPromise;
  return {
    handle,
    parentPid: parentPid!,
    childPid: childPid!,
    grandchildPid: grandchildPid!,
  };
}

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('R1-05b Real OS Process-Tree Stress Test (20x C01 Kill + 0 Orphans + Session Fence + StallReaper)', () => {
  it('kills 20/20 consecutive real 3-level OS process trees (including SIGTERM-ignoring stubborn trees) in <5s with 0 orphans and blocks 20/20 session resumes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-w1b-fence-'));
    tempDirs.push(tmpDir);
    const fenceFilePath = path.join(tmpDir, 'session-fences.json');

    const store = new FileBackedSessionFenceStore(fenceFilePath);
    const fenceRegistry = new SessionFenceRegistry({ store });
    const supervisor = new ProcessGroupSupervisor({
      sessionFenceRegistry: fenceRegistry,
      defaultPollIntervalMs: 20,
    });

    const killDurationsMs: number[] = [];
    const totalIterations = 20;

    for (let i = 1; i <= totalIterations; i++) {
      const sessionId = `sess-stress-${String(i).padStart(2, '0')}`;
      // Alternate stubborn SIGTERM-ignoring trees (14 runs) and graceful trees (6 runs),
      // including default 1000ms grace period on the first 2 stubborn runs to prove real <5s SLA under defaults.
      const ignoreSigterm = i <= 14;
      const gracePeriodMs = i <= 2 ? 1_000 : ignoreSigterm ? 120 : 250;

      const { handle, parentPid, childPid, grandchildPid } =
        await spawnThreeLevelRealTree(supervisor, {
          sessionId,
          policyEpoch: 100 + i,
          ignoreSigterm,
          gracePeriodMs,
        });

      expect(parentPid).toBe(handle.pgid);
      expect(isPidAlive(parentPid)).toBe(true);
      expect(isPidAlive(childPid)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);
      expect(isProcessGroupAlive(handle.pgid)).toBe(true);

      const report = await supervisor.revokeAndKillRun(handle.runId, {
        reason: i % 2 === 0 ? 'double_esc_abort' : 'c01_revocation',
        policyEpoch: 100 + i,
        verifyPids: [parentPid, childPid, grandchildPid],
      });

      expect(report).not.toBeNull();
      expect(report!.confirmedZeroOrphans).toBe(true);
      expect(report!.withinSla).toBe(true);
      expect(report!.durationMs).toBeLessThan(5_000);
      if (ignoreSigterm) {
        expect(report!.escalatedToSigkill).toBe(true);
      }

      killDurationsMs.push(report!.durationMs);

      // Independent OS-level verification: parent, child, grandchild, and process group MUST all report ESRCH
      assertPidEsrch(parentPid);
      assertPidEsrch(childPid);
      assertPidEsrch(grandchildPid);
      assertProcessGroupEsrch(handle.pgid);

      await handle.exitPromise;

      // 100% block subsequent resume attempts for the fenced sessionId
      let resumeErr: unknown;
      try {
        await supervisor.spawnManaged({
          sessionId,
          isResume: true,
          policyEpoch: 101 + i,
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        });
      } catch (err) {
        resumeErr = err;
      }
      expect(resumeErr).toBeInstanceOf(SessionFencedError);
      expect((resumeErr as SessionFencedError).code).toBe('ERR_SESSION_FENCED');
      expect((resumeErr as SessionFencedError).sessionId).toBe(sessionId);
    }

    // Verify durable persistence across a brand-new registry instance reading the same atomic fence file
    const restartedRegistry = new SessionFenceRegistry({
      store: new FileBackedSessionFenceStore(fenceFilePath),
    });
    for (let i = 1; i <= totalIterations; i++) {
      const sessionId = `sess-stress-${String(i).padStart(2, '0')}`;
      await expect(
        restartedRegistry.assertResumeAllowed(sessionId),
      ).rejects.toMatchObject({ code: 'ERR_SESSION_FENCED' });
    }

    const sorted = [...killDurationsMs].sort((a, b) => a - b);
    const minMs = sorted[0]!;
    const maxMs = sorted[sorted.length - 1]!;
    const avgMs =
      Math.round(
        (killDurationsMs.reduce((acc, v) => acc + v, 0) / killDurationsMs.length) *
          100,
      ) / 100;
    const p95Index = Math.min(
      sorted.length - 1,
      Math.ceil(sorted.length * 0.95) - 1,
    );
    const p95Ms = sorted[p95Index]!;

    // Real measured SLA proof
    expect(killDurationsMs).toHaveLength(20);
    expect(maxMs).toBeLessThan(5_000);
    expect(p95Ms).toBeLessThan(5_000);
    console.log(
      `[W1-B 20x Real Process-Tree Kill Metrics] runs=20 min=${minMs}ms avg=${avgMs}ms p95=${p95Ms}ms max=${maxMs}ms orphans=0`,
    );
  });

  it('reaps a stalled real OS process tree via StallReaper, fences its session, and deterministically releases the 3p SerialBucketMutex without deadlock', async () => {
    const mutex = new SerialBucketMutex();
    const supervisor = new ProcessGroupSupervisor({
      defaultGracePeriodMs: 120,
      defaultPollIntervalMs: 20,
    });
    const reapedEvents: StallReapEvent[] = [];
    const reaper = new StallReaper({
      supervisor,
      defaultIdleTimeoutMs: 250,
      checkIntervalMs: 40,
      onStallReaped: (evt) => {
        reapedEvents.push(evt);
      },
    });
    reaper.start();

    try {
      const lease1 = await mutex.acquire({
        bucketKey: '3p',
        holderId: 'run-3p-stalled-holder',
        mode: 'reject',
      });

      const { handle, parentPid, childPid, grandchildPid } =
        await spawnThreeLevelRealTree(supervisor, {
          sessionId: 'sess-3p-stalled-01',
          policyEpoch: 7,
          ignoreSigterm: true,
          gracePeriodMs: 120,
          serialLease: lease1,
          stallIdleTimeoutMs: 250,
        });

      // Second concurrent 3p caller queues behind the stalled process
      const queuedStart = performance.now();
      const queuedLeasePromise = mutex.acquire({
        bucketKey: '3p',
        holderId: 'run-3p-next-waiter',
        mode: 'queue',
        waitTimeoutMs: 5_000,
      });

      expect(mutex.getState('3p').locked).toBe(true);
      expect(mutex.getState('3p').queueDepth).toBe(1);

      // Wait for StallReaper to detect idle stall, kill tree, fence session, and release 3p lock
      const lease2 = await queuedLeasePromise;
      const unblockLatencyMs = Math.round(performance.now() - queuedStart);

      expect(lease2.holderId).toBe('run-3p-next-waiter');
      expect(lease1.isReleased()).toBe(true);
      expect(unblockLatencyMs).toBeLessThan(3_000);

      await handle.exitPromise;

      // Confirm 0 orphans across all 3 levels
      assertPidEsrch(parentPid);
      assertPidEsrch(childPid);
      assertPidEsrch(grandchildPid);
      assertProcessGroupEsrch(handle.pgid);

      // Confirm reap telemetry & session fence
      expect(reapedEvents.length).toBe(1);
      expect(reapedEvents[0]?.serialLeaseReleased).toBe(true);
      expect(reapedEvents[0]?.reapLatencyMs).toBeLessThan(5_000);
      await expect(
        supervisor.sessionFenceRegistry.assertResumeAllowed('sess-3p-stalled-01'),
      ).rejects.toThrow(SessionFencedError);

      lease2.release('completed');
      expect(mutex.getState('3p').locked).toBe(false);
    } finally {
      reaper.stop();
      expect(reaper.isRunning()).toBe(false);
    }
  });

  it('triggers full process-group kill via DoubleEscDetector and C01 revocation signal fan-out', async () => {
    const supervisor = new ProcessGroupSupervisor({
      defaultGracePeriodMs: 100,
      defaultPollIntervalMs: 20,
    });

    const treeA = await spawnThreeLevelRealTree(supervisor, {
      sessionId: 'sess-c01-tenant-a',
      policyEpoch: 10,
      ignoreSigterm: true,
      gracePeriodMs: 100,
      tenantId: 'tenant_alpha',
      partitionKey: 'tenant_alpha:opp_1',
    });

    const treeB = await spawnThreeLevelRealTree(supervisor, {
      sessionId: 'sess-c01-tenant-b',
      policyEpoch: 10,
      ignoreSigterm: false,
      gracePeriodMs: 100,
      tenantId: 'tenant_beta',
      partitionKey: 'tenant_beta:opp_2',
    });

    // 1. C01 revocation scoped to tenant_alpha:* kills ONLY treeA
    const c01Reports = await supervisor.handleC01RevocationSignal({
      partitionKey: 'tenant_alpha:*',
      controlEpoch: 42,
      policyEpoch: 11,
      reason: 'c01_revocation',
    });
    expect(c01Reports).toHaveLength(1);
    expect(c01Reports[0]?.sessionId).toBe('sess-c01-tenant-a');
    assertPidEsrch(treeA.parentPid);
    assertPidEsrch(treeA.childPid);
    assertPidEsrch(treeA.grandchildPid);
    expect(isPidAlive(treeB.parentPid)).toBe(true);

    // 2. Double-Esc aborts remaining active treeB
    let doubleEscTriggered: Promise<readonly unknown[]> | null = null;
    const escDetector = new DoubleEscDetector({
      windowMs: 500,
      onDoubleEsc: () => {
        doubleEscTriggered = supervisor.abortAll('double_esc_abort');
      },
    });
    expect(escDetector.press('Escape', 1_000)).toBe(false);
    expect(escDetector.press('Escape', 1_250)).toBe(true);
    expect(doubleEscTriggered).not.toBeNull();
    await doubleEscTriggered;

    assertPidEsrch(treeB.parentPid);
    assertPidEsrch(treeB.childPid);
    assertPidEsrch(treeB.grandchildPid);
    expect(supervisor.getActiveRuns()).toHaveLength(0);
  });

  it('P1-3 regression: rejects pgid<=1, sweeps residual orphans after natural child exit, and hunts/kills setsid-escaped grandchildren via OPCORBIT_GUARD_FENCE', async () => {
    // 1. Hard-reject pgid <= 1 (prevents kill(-1) broadcast)
    await expect(terminateProcessGroup(1)).rejects.toThrow(RangeError);
    await expect(terminateProcessGroup(0)).rejects.toThrow(RangeError);
    await expect(terminateProcessGroup(-5)).rejects.toThrow(RangeError);
    expect(isProcessGroupAlive(1)).toBe(false);

    const supervisor = new ProcessGroupSupervisor({
      defaultGracePeriodMs: 120,
      defaultPollIntervalMs: 20,
    });

    // 2. Natural exit of parent while a same-group child stays alive -> auto-swept before exitPromise resolves
    let naturalChildPid = 0;
    const naturalScript = `
      const { spawn } = require('node:child_process');
      const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000);'], { stdio: 'ignore' });
      process.stdout.write('CHILD:' + sleeper.pid + '\\n');
      setTimeout(() => process.exit(0), 60);
    `;
    const naturalHandle = await supervisor.spawnManaged({
      sessionId: 'sess-p1-3-natural-exit',
      policyEpoch: 2,
      command: process.execPath,
      args: ['-e', naturalScript],
      onStdout: (chunk) => {
        const m = /CHILD:(\d+)/.exec(chunk);
        if (m && m[1]) naturalChildPid = Number.parseInt(m[1], 10);
      },
    });
    const naturalExit = await naturalHandle.exitPromise;
    expect(naturalExit.exitCode).toBe(0);
    expect(naturalChildPid).toBeGreaterThan(1);
    expect(naturalExit.terminationReport?.confirmedZeroOrphans).toBe(true);
    assertPidEsrch(naturalChildPid);
    assertProcessGroupEsrch(naturalHandle.pgid);

    // 3. setsid / detached=true escaped grandchild (separate pgid, ignores SIGTERM) -> hunted & killed via OPCORBIT_GUARD_FENCE
    let escapedPid = 0;
    const escapedScript = `
      const { spawn } = require('node:child_process');
      const escaped = spawn(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000);'],
        { detached: true, stdio: 'ignore' }
      );
      escaped.unref();
      process.stdout.write('ESCAPED:' + escaped.pid + '\\n');
      setInterval(() => {}, 1000);
    `;
    const escapedHandle = await supervisor.spawnManaged({
      sessionId: 'sess-p1-3-setsid-escape',
      policyEpoch: 3,
      command: process.execPath,
      args: ['-e', escapedScript],
      onStdout: (chunk) => {
        const m = /ESCAPED:(\d+)/.exec(chunk);
        if (m && m[1]) escapedPid = Number.parseInt(m[1], 10);
      },
    });

    const waitDeadline = Date.now() + 3_000;
    while (escapedPid === 0 && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(escapedPid).toBeGreaterThan(1);
    expect(escapedPid).not.toBe(escapedHandle.pgid);
    expect(isPidAlive(escapedPid)).toBe(true);

    const killReport = await escapedHandle.terminate({
      reason: 'c01_revocation',
      gracePeriodMs: 120,
    });
    await escapedHandle.exitPromise;

    expect(killReport.confirmedZeroOrphans).toBe(true);
    expect(killReport.withinSla).toBe(true);
    assertPidEsrch(escapedPid);
    assertProcessGroupEsrch(escapedHandle.pgid);
  });
});
