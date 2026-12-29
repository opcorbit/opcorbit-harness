import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ERR_RUNNER_AUTH_INVALID_SIGNATURE,
  ERR_RUNNER_AUTH_MISSING_HEADERS,
  ERR_RUNNER_AUTH_NONCE_REPLAY,
  ERR_RUNNER_AUTH_TIMESTAMP_SKEW,
  ERR_RUNNER_COMMAND_FORBIDDEN,
  ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
  ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION,
  ERR_RUNNER_INVALID_PGID,
  ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
  ERR_RUNNER_STALE_CONTROL_EPOCH,
  RUNNER_HEADER_NONCE,
  RUNNER_HEADER_SIGNATURE,
  RUNNER_HEADER_TIMESTAMP,
  RemoteRunnerCoordinator,
  RemoteRunnerServer,
  RunnerConservativeRecoveryError,
  RunnerContainmentPolicyError,
  RunnerError,
  RunnerPlaneIsolationError,
  assertValidProcessGroupId,
  isPidAlive,
  isProcessGroupSignallable,
  meetsContainmentPolicy,
  signalProcessGroup,
  signRunnerRequest,
  terminateProcessGroup,
  verifyProcessGroupOrphans,
  type RunnerEvent,
} from '../src/runner/index';

const TEST_HMAC_MATERIAL = 'opcorbit-loopback-test-signing-key-v1';

const activeServers: RemoteRunnerServer[] = [];

async function startTestServer(
  options: ConstructorParameters<typeof RemoteRunnerServer>[0],
): Promise<{ server: RemoteRunnerServer; url: string }> {
  const server = new RemoteRunnerServer(options);
  activeServers.push(server);
  const addr = await server.start();
  return { server, url: addr.url };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await srv.close();
    }
  }
});

describe('R3-04 RemoteRunnerServer & RemoteRunnerCoordinator (real loopback + real process group)', () => {
  it('completes health check, dispatches real child process, and streams stdout/stderr/exit over SSE', async () => {
    const { url } = await startTestServer({
      nodeId: 'mac-node-a',
      sharedSecret: TEST_HMAC_MATERIAL,
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      host: '127.0.0.1',
      port: 0,
      initialControlEpoch: 3,
    });

    const coordinator = new RemoteRunnerCoordinator({
      sharedSecret: TEST_HMAC_MATERIAL,
    });
    coordinator.registerNode({
      nodeId: 'mac-node-a',
      label: 'Plane 1 Mac Node A',
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      endpointUrl: url,
    });

    // 1. Real signed health check
    const health = await coordinator.checkNodeHealth('mac-node-a');
    expect(health.ok).toBe(true);
    expect(health.nodeId).toBe('mac-node-a');
    expect(health.role).toBe('plane1_mac_runner');
    expect(health.plane).toBe('plane1');
    expect(health.minControlEpoch).toBe(3);

    // 2. Real child process dispatch
    const dispatchRes = await coordinator.dispatch('mac-node-a', {
      dispatchId: 'disp_echo_001',
      plane: 'plane1',
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write("line-one\\n"); process.stderr.write("warn-two\\n"); setTimeout(() => { process.stdout.write("line-done\\n"); process.exit(0); }, 40);',
      ],
      controlEpoch: 3,
    });

    expect(dispatchRes.ok).toBe(true);
    expect(dispatchRes.pid).toBeGreaterThan(0);
    expect(dispatchRes.pgid).toBe(dispatchRes.pid);

    // 3. Collect real SSE events
    const events: RunnerEvent[] = [];
    for await (const ev of coordinator.streamEvents('mac-node-a', 'disp_echo_001')) {
      events.push(ev);
    }

    const stdoutText = events
      .filter((e): e is Extract<RunnerEvent, { type: 'stdout' }> => e.type === 'stdout')
      .map((e) => e.chunk)
      .join('');
    const stderrText = events
      .filter((e): e is Extract<RunnerEvent, { type: 'stderr' }> => e.type === 'stderr')
      .map((e) => e.chunk)
      .join('');
    const exitEvent = events.find(
      (e): e is Extract<RunnerEvent, { type: 'exited' }> => e.type === 'exited',
    );

    expect(stdoutText).toContain('line-one');
    expect(stdoutText).toContain('line-done');
    expect(stderrText).toContain('warn-two');
    expect(exitEvent).toBeDefined();
    expect(exitEvent?.status).toBe('completed');
    expect(exitEvent?.exitCode).toBe(0);
    expect(exitEvent?.orphanProof?.verifiedZeroOrphans).toBe(true);
    expect(coordinator.getTrackedDispatch('disp_echo_001')?.status).toBe('completed');
  });

  it('aborts a SIGTERM-ignoring stubborn child process tree in <5s with 0 surviving orphans', async () => {
    const { url } = await startTestServer({
      nodeId: 'mac-node-a',
      sharedSecret: TEST_HMAC_MATERIAL,
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      host: '127.0.0.1',
      port: 0,
    });

    const coordinator = new RemoteRunnerCoordinator({
      sharedSecret: TEST_HMAC_MATERIAL,
    });
    coordinator.registerNode({
      nodeId: 'mac-node-a',
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      endpointUrl: url,
    });

    // Spawn a real detached parent + grandchild tree where BOTH trap and ignore SIGTERM
    const stubbornTreeScript = `
      const { spawn } = require('node:child_process');
      process.on('SIGTERM', () => {});
      const child = spawn(process.execPath, [
        '-e',
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"
      ], { stdio: 'ignore' });
      process.stdout.write('READY:' + process.pid + ':' + child.pid + '\\n');
      setInterval(() => {}, 1000);
    `;

    const dispatchRes = await coordinator.dispatch('mac-node-a', {
      dispatchId: 'disp_stubborn_tree_001',
      plane: 'plane1',
      command: process.execPath,
      args: ['-e', stubbornTreeScript],
      controlEpoch: 2,
      gracePeriodMs: 250,
    });

    // Read real parentPid & grandchildPid from live SSE stdout
    let parentPid = 0;
    let grandchildPid = 0;
    const sseAbort = new AbortController();
    let stdoutAcc = '';

    try {
      for await (const ev of coordinator.streamEvents(
        'mac-node-a',
        'disp_stubborn_tree_001',
        { signal: sseAbort.signal },
      )) {
        if (ev.type === 'stdout') {
          stdoutAcc += ev.chunk;
          const match = /READY:(\d+):(\d+)/.exec(stdoutAcc);
          if (match?.[1] && match[2]) {
            parentPid = Number(match[1]);
            grandchildPid = Number(match[2]);
            sseAbort.abort();
            break;
          }
        }
      }
    } catch {
      // Expected abort after READY line received
    }

    expect(parentPid).toBe(dispatchRes.pid);
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isPidAlive(parentPid)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    // Trigger remote /abort and measure real wall-clock kill duration
    const t0 = performance.now();
    const abortReceipt = await coordinator.abort(
      'mac-node-a',
      'disp_stubborn_tree_001',
      {
        reason: 'c01_remote_kill_switch',
        controlEpoch: 3,
        gracePeriodMs: 250,
      },
    );
    const wallElapsedMs = Math.round(performance.now() - t0);

    expect(abortReceipt.ok).toBe(true);
    expect(abortReceipt.status).toBe('aborted');
    expect(abortReceipt.signalsSent).toEqual(['SIGTERM', 'SIGKILL']);
    expect(abortReceipt.killDurationMs).toBeLessThan(5_000);
    expect(wallElapsedMs).toBeLessThan(5_000);
    expect(abortReceipt.survivingOrphanCount).toBe(0);
    expect(abortReceipt.survivingPids).toEqual([]);
    expect(abortReceipt.verifiedZeroOrphans).toBe(true);

    // Direct OS-level proof: neither parent nor grandchild nor pgid survives
    expect(isPidAlive(parentPid)).toBe(false);
    expect(isPidAlive(grandchildPid)).toBe(false);
    expect(isProcessGroupSignallable(dispatchRes.pgid)).toBe(false);

    // Confirm replay of SSE stream now terminates with exited(aborted)
    const replayed: RunnerEvent[] = [];
    for await (const ev of coordinator.streamEvents(
      'mac-node-a',
      'disp_stubborn_tree_001',
    )) {
      replayed.push(ev);
    }
    const finalEvent = replayed.at(-1);
    expect(finalEvent?.type).toBe('exited');
    if (finalEvent?.type === 'exited') {
      expect(finalEvent.status).toBe('aborted');
      expect(finalEvent.orphanProof?.verifiedZeroOrphans).toBe(true);
    }
  });

  it('propagates C01 controlEpoch revocation across active workers and rejects stale-epoch dispatches', async () => {
    const { url } = await startTestServer({
      nodeId: 'mac-node-a',
      sharedSecret: TEST_HMAC_MATERIAL,
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      initialControlEpoch: 4,
    });

    const coordinator = new RemoteRunnerCoordinator({
      sharedSecret: TEST_HMAC_MATERIAL,
    });
    coordinator.registerNode({
      nodeId: 'mac-node-a',
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      endpointUrl: url,
    });

    const run = await coordinator.dispatch('mac-node-a', {
      dispatchId: 'disp_epoch4_worker',
      plane: 'plane1',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      controlEpoch: 4,
      gracePeriodMs: 150,
    });
    expect(isPidAlive(run.pid)).toBe(true);

    const revokeReceipt = await coordinator.revokeNodeByControlEpoch(
      'mac-node-a',
      {
        controlEpoch: 5,
        reason: 'c01_session_revoked',
        gracePeriodMs: 150,
      },
    );

    expect(revokeReceipt.ok).toBe(true);
    expect(revokeReceipt.minControlEpoch).toBe(5);
    expect(revokeReceipt.abortedDispatches).toHaveLength(1);
    expect(revokeReceipt.totalSurvivingOrphans).toBe(0);
    expect(revokeReceipt.verifiedZeroOrphans).toBe(true);
    expect(isPidAlive(run.pid)).toBe(false);

    await expect(
      coordinator.dispatch('mac-node-a', {
        dispatchId: 'disp_stale_epoch4_retry',
        plane: 'plane1',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        controlEpoch: 4,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RunnerError && err.code === ERR_RUNNER_STALE_CONTROL_EPOCH,
    );
  });

  it('100% rejects dispatch to plane2_inference nodes on both coordinator and server', async () => {
    const { url: p2Url } = await startTestServer({
      nodeId: 'inference-node-p2',
      sharedSecret: TEST_HMAC_MATERIAL,
      role: 'plane2_inference',
      plane: 'plane2',
      platform: 'linux',
    });

    const coordinator = new RemoteRunnerCoordinator({
      sharedSecret: TEST_HMAC_MATERIAL,
    });
    coordinator.registerNode({
      nodeId: 'inference-node-p2',
      role: 'plane2_inference',
      plane: 'plane2',
      platform: 'linux',
      endpointUrl: p2Url,
    });
    coordinator.registerNode({
      nodeId: 'misconfigured-p2-in-p1',
      role: 'plane2_inference',
      plane: 'plane1',
      platform: 'linux',
      endpointUrl: p2Url,
    });

    expect(coordinator.listEligiblePlane1Nodes()).toEqual([]);

    // 1. Coordinator client-side hard lock
    await expect(
      coordinator.dispatch('inference-node-p2', {
        dispatchId: 'disp_forbidden_p2_1',
        plane: 'plane1',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        controlEpoch: 1,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RunnerPlaneIsolationError &&
        err.code === ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
    );

    await expect(
      coordinator.dispatch('misconfigured-p2-in-p1', {
        dispatchId: 'disp_forbidden_p2_2',
        plane: 'plane1',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        controlEpoch: 1,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RunnerPlaneIsolationError &&
        err.code === ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
    );

    // 2. Server-side defense-in-depth hard lock (bypassing coordinator with valid HMAC)
    const rawBody = JSON.stringify({
      dispatchId: 'disp_direct_to_p2',
      plane: 'plane1',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      controlEpoch: 1,
    });
    const signedHeaders = signRunnerRequest({
      secret: TEST_HMAC_MATERIAL,
      method: 'POST',
      pathWithQuery: '/v1/runner/dispatch',
      rawBody,
    });
    const rawRes = await fetch(`${p2Url}/v1/runner/dispatch`, {
      method: 'POST',
      headers: {
        ...signedHeaders,
        'Content-Type': 'application/json',
      },
      body: rawBody,
    });
    expect(rawRes.status).toBe(403);
    const body = (await rawRes.json()) as { code: string };
    expect(body.code).toBe(ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN);

    // 3. Spoofed registration detected at health check -> quarantined & blocked
    coordinator.registerNode({
      nodeId: 'spoofed-mac-node',
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      endpointUrl: p2Url,
    });
    await expect(
      coordinator.checkNodeHealth('spoofed-mac-node'),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RunnerPlaneIsolationError &&
        err.code === ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
    );
    expect(coordinator.getNode('spoofed-mac-node')?.status).toBe('quarantined');
  });

  it('100% rejects forged HMAC signatures, tampered bodies, stale timestamps, and replayed nonces with 401', async () => {
    const { url } = await startTestServer({
      nodeId: 'mac-node-a',
      sharedSecret: TEST_HMAC_MATERIAL,
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      maxSkewMs: 30_000,
    });

    // 1. Missing headers -> 401
    const missingRes = await fetch(`${url}/v1/runner/health`);
    expect(missingRes.status).toBe(401);
    expect(((await missingRes.json()) as { code: string }).code).toBe(
      ERR_RUNNER_AUTH_MISSING_HEADERS,
    );

    // 2. Forged signature (wrong secret) -> 401
    const forgedHeaders = signRunnerRequest({
      secret: 'wrong-secret-material-for-forgery-test',
      method: 'GET',
      pathWithQuery: '/v1/runner/health',
    });
    const forgedRes = await fetch(`${url}/v1/runner/health`, {
      headers: forgedHeaders,
    });
    expect(forgedRes.status).toBe(401);
    expect(((await forgedRes.json()) as { code: string }).code).toBe(
      ERR_RUNNER_AUTH_INVALID_SIGNATURE,
    );

    // 3. Tampered body after signing -> 401
    const origBody = JSON.stringify({
      dispatchId: 'disp_tamper',
      plane: 'plane1',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      controlEpoch: 1,
    });
    const tamperHeaders = signRunnerRequest({
      secret: TEST_HMAC_MATERIAL,
      method: 'POST',
      pathWithQuery: '/v1/runner/dispatch',
      rawBody: origBody,
    });
    const tamperedRes = await fetch(`${url}/v1/runner/dispatch`, {
      method: 'POST',
      headers: {
        ...tamperHeaders,
        'Content-Type': 'application/json',
      },
      body: origBody.replace('process.exit(0)', 'process.exit(9)'),
    });
    expect(tamperedRes.status).toBe(401);
    expect(((await tamperedRes.json()) as { code: string }).code).toBe(
      ERR_RUNNER_AUTH_INVALID_SIGNATURE,
    );

    // 4. Stale timestamp (>30s skew) -> 401
    const staleHeaders = signRunnerRequest({
      secret: TEST_HMAC_MATERIAL,
      method: 'GET',
      pathWithQuery: '/v1/runner/health',
      timestampMs: Date.now() - 60_000,
    });
    const staleRes = await fetch(`${url}/v1/runner/health`, {
      headers: staleHeaders,
    });
    expect(staleRes.status).toBe(401);
    expect(((await staleRes.json()) as { code: string }).code).toBe(
      ERR_RUNNER_AUTH_TIMESTAMP_SKEW,
    );

    // 5. Nonce replay: 1st request succeeds (200), identical 2nd request returns 401
    const replayHeaders = signRunnerRequest({
      secret: TEST_HMAC_MATERIAL,
      method: 'GET',
      pathWithQuery: '/v1/runner/health',
    });
    expect(replayHeaders[RUNNER_HEADER_NONCE]).toBeTruthy();
    expect(replayHeaders[RUNNER_HEADER_SIGNATURE]).toBeTruthy();
    expect(replayHeaders[RUNNER_HEADER_TIMESTAMP]).toBeTruthy();

    const firstRes = await fetch(`${url}/v1/runner/health`, {
      headers: replayHeaders,
    });
    expect(firstRes.status).toBe(200);

    const replayRes = await fetch(`${url}/v1/runner/health`, {
      headers: replayHeaders,
    });
    expect(replayRes.status).toBe(401);
    expect(((await replayRes.json()) as { code: string }).code).toBe(
      ERR_RUNNER_AUTH_NONCE_REPLAY,
    );

    // 6. Verify /v1/runner/events/:id and /v1/runner/abort/:id ALSO reject forged signatures & replays with 401
    const forgedEventsHeaders = signRunnerRequest({
      secret: 'wrong-secret-material-for-events-test',
      method: 'GET',
      pathWithQuery: '/v1/runner/events/disp_any',
    });
    const forgedEventsRes = await fetch(`${url}/v1/runner/events/disp_any`, {
      headers: forgedEventsHeaders,
    });
    expect(forgedEventsRes.status).toBe(401);
    expect(((await forgedEventsRes.json()) as { code: string }).code).toBe(
      ERR_RUNNER_AUTH_INVALID_SIGNATURE,
    );

    const abortBody = JSON.stringify({ reason: 'forged_abort' });
    const forgedAbortHeaders = signRunnerRequest({
      secret: 'wrong-secret-material-for-abort-test',
      method: 'POST',
      pathWithQuery: '/v1/runner/abort/disp_any',
      rawBody: abortBody,
    });
    const forgedAbortRes = await fetch(`${url}/v1/runner/abort/disp_any`, {
      method: 'POST',
      headers: {
        ...forgedAbortHeaders,
        'Content-Type': 'application/json',
      },
      body: abortBody,
    });
    expect(forgedAbortRes.status).toBe(401);
    expect(((await forgedAbortRes.json()) as { code: string }).code).toBe(
      ERR_RUNNER_AUTH_INVALID_SIGNATURE,
    );
  });

  it('marks dispatch unverifiable with zero retries when node disappears mid-flight', async () => {
    const { server, url } = await startTestServer({
      nodeId: 'mac-node-b',
      sharedSecret: TEST_HMAC_MATERIAL,
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
    });

    const coordinator = new RemoteRunnerCoordinator({
      sharedSecret: TEST_HMAC_MATERIAL,
      maxMissedHeartbeats: 1,
    });
    coordinator.registerNode({
      nodeId: 'mac-node-b',
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      endpointUrl: url,
    });

    await coordinator.checkNodeHealth('mac-node-b');
    await coordinator.dispatch('mac-node-b', {
      dispatchId: 'disp_drop_001',
      plane: 'plane1',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      controlEpoch: 1,
    });

    // Simulate node disconnect / power loss
    await server.close();

    await expect(coordinator.checkNodeHealth('mac-node-b')).rejects.toThrow();
    expect(coordinator.getNode('mac-node-b')?.status).toBe('unverifiable');
    expect(coordinator.getTrackedDispatch('disp_drop_001')?.status).toBe(
      'unverifiable',
    );
    expect(
      coordinator.getTrackedDispatch('disp_drop_001')?.autoRedispatchForbidden,
    ).toBe(true);

    // Second failed probe transitions node & run to lost
    await expect(coordinator.checkNodeHealth('mac-node-b')).rejects.toThrow();
    expect(coordinator.getNode('mac-node-b')?.status).toBe('lost');
    expect(coordinator.getTrackedDispatch('disp_drop_001')?.status).toBe('lost');
  });

  it('[P0-3] kills a detached/setsid escaped grandchild process in its own process group with 0 surviving orphans', async () => {
    const { url } = await startTestServer({
      nodeId: 'mac-node-a',
      sharedSecret: TEST_HMAC_MATERIAL,
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      host: '127.0.0.1',
      port: 0,
    });

    const coordinator = new RemoteRunnerCoordinator({
      sharedSecret: TEST_HMAC_MATERIAL,
    });
    coordinator.registerNode({
      nodeId: 'mac-node-a',
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      endpointUrl: url,
    });

    // Worker spawns a `detached: true` (setsid / new pgid!) grandchild that ALSO traps SIGTERM!
    const detachedEscapeScript = `
      const { spawn } = require('node:child_process');
      process.on('SIGTERM', () => {});
      const escaped = spawn(process.execPath, [
        '-e',
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"
      ], { detached: true, stdio: 'ignore' });
      escaped.unref();
      process.stdout.write('ESCAPED:' + process.pid + ':' + escaped.pid + '\\n');
      setInterval(() => {}, 1000);
    `;

    const dispatchRes = await coordinator.dispatch('mac-node-a', {
      dispatchId: 'disp_detached_escape_p03',
      plane: 'plane1',
      command: process.execPath,
      args: ['-e', detachedEscapeScript],
      controlEpoch: 2,
      gracePeriodMs: 250,
    });

    let parentPid = 0;
    let escapedPid = 0;
    const sseAbort = new AbortController();
    let stdoutAcc = '';

    try {
      for await (const ev of coordinator.streamEvents(
        'mac-node-a',
        'disp_detached_escape_p03',
        { signal: sseAbort.signal },
      )) {
        if (ev.type === 'stdout') {
          stdoutAcc += ev.chunk;
          const match = /ESCAPED:(\d+):(\d+)/.exec(stdoutAcc);
          if (match?.[1] && match[2]) {
            parentPid = Number(match[1]);
            escapedPid = Number(match[2]);
            sseAbort.abort();
            break;
          }
        }
      }
    } catch {
      // Expected after reading ESCAPED line
    }

    expect(parentPid).toBe(dispatchRes.pid);
    expect(escapedPid).toBeGreaterThan(1);
    expect(escapedPid).not.toBe(dispatchRes.pgid);
    expect(isPidAlive(parentPid)).toBe(true);
    expect(isPidAlive(escapedPid)).toBe(true);
    // Confirm the grandchild really formed its own detached process group
    expect(isProcessGroupSignallable(escapedPid)).toBe(true);

    const abortReceipt = await coordinator.abort(
      'mac-node-a',
      'disp_detached_escape_p03',
      {
        reason: 'c01_p0_3_detached_escape_kill',
        controlEpoch: 3,
        gracePeriodMs: 250,
      },
    );

    expect(abortReceipt.ok).toBe(true);
    expect(abortReceipt.status).toBe('aborted');
    expect(abortReceipt.killDurationMs).toBeLessThan(5_000);
    expect(abortReceipt.survivingOrphanCount).toBe(0);
    expect(abortReceipt.survivingPids).toEqual([]);
    expect(abortReceipt.verifiedZeroOrphans).toBe(true);

    // Direct OS-level verification: escaped detached grandchild is dead!
    expect(isPidAlive(parentPid)).toBe(false);
    expect(isPidAlive(escapedPid)).toBe(false);
    expect(isProcessGroupSignallable(dispatchRes.pgid)).toBe(false);
    expect(isProcessGroupSignallable(escapedPid)).toBe(false);
  });

  it('[P0-3] honestly reports verifiedZeroOrphans=false and survivingPids when an identified descendant cannot be killed or scan fails', async () => {
    const fakeChild = {
      kill: () => false,
    } as unknown as ChildProcess;

    // Case 1: unkillable survivor (e.g. EPERM) remains alive after SIGKILL deadline
    const unkillableResult = await terminateProcessGroup({
      child: fakeChild,
      pgid: 42_000,
      isChildClosed: () => true,
      gracePeriodMs: 60,
      hardDeadlineMs: 180,
      signalPidImpl: () => {
        // Simulate EPERM no-op
      },
      discoverOverride: async () => ({
        scanComplete: true,
        pgidSignallable: false,
        sentinelPipeClosed: false,
        liveEntries: [{ pid: 99_991, ppid: 1, pgid: 99_991, stat: 'S' }],
        survivingPids: [99_991],
      }),
    });

    expect(unkillableResult.orphanProof.verifiedZeroOrphans).toBe(false);
    expect(unkillableResult.orphanProof.sentinelPipeClosed).toBe(false);
    expect(unkillableResult.orphanProof.containmentLevel).toBe(
      'posix_pgid_fd_fence',
    );
    expect(unkillableResult.orphanProof.survivingPids).toEqual([99_991]);
    expect(unkillableResult.orphanProof.survivingOrphanCount).toBe(1);

    // Case 2: incomplete process/fence scan MUST NEVER claim verifiedZeroOrphans=true
    const incompleteScanProof = await verifyProcessGroupOrphans(42_000, {
      discoverOverride: async () => ({
        scanComplete: false,
        pgidSignallable: false,
        sentinelPipeClosed: true,
        liveEntries: [],
        survivingPids: [],
      }),
    });
    expect(incompleteScanProof.verifiedZeroOrphans).toBe(false);

    // Case 3: sentinel pipe NOT at EOF MUST force verifiedZeroOrphans=false even when ps returns 0 PIDs!
    const openSentinelProof = await verifyProcessGroupOrphans(42_000, {
      discoverOverride: async () => ({
        scanComplete: true,
        pgidSignallable: false,
        sentinelPipeClosed: false,
        liveEntries: [],
        survivingPids: [],
      }),
    });
    expect(openSentinelProof.sentinelPipeClosed).toBe(false);
    expect(openSentinelProof.verifiedZeroOrphans).toBe(false);
    expect(meetsContainmentPolicy(openSentinelProof, 'posix_pgid_fd_fence')).toBe(
      false,
    );
  });

  it('[P0-3 Scenario A] hunts down <20ms fast-exit parent + detached/env-scrubbed grandchild via inherited sentinel FD 3', async () => {
    const { url } = await startTestServer({
      nodeId: 'mac-node-a',
      sharedSecret: TEST_HMAC_MATERIAL,
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      host: '127.0.0.1',
      port: 0,
    });

    const coordinator = new RemoteRunnerCoordinator({
      sharedSecret: TEST_HMAC_MATERIAL,
    });
    coordinator.registerNode({
      nodeId: 'mac-node-a',
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      endpointUrl: url,
    });

    // Subcase A1: Node parent spawns detached:true grandchild with env:{} (OPCORBIT_RUNNER_FENCE deleted!)
    // keeping inherited sentinel fd 3 open, and parent exits immediately (<20ms) reparenting grandchild to PID 1!
    const fastNodeEscapeScript = `
      const { spawn } = require('node:child_process');
      const escaped = spawn(process.execPath, [
        '-e',
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"
      ], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 3], env: {} });
      escaped.unref();
      process.stdout.write('FAST_NODE:' + escaped.pid + '\\n');
      process.exit(0);
    `;

    await coordinator.dispatch('mac-node-a', {
      dispatchId: 'disp_p03_fast_node_fd3',
      plane: 'plane1',
      command: process.execPath,
      args: ['-e', fastNodeEscapeScript],
      controlEpoch: 2,
      gracePeriodMs: 250,
    });

    let escapedNodePid = 0;
    const nodeEvents: RunnerEvent[] = [];
    for await (const ev of coordinator.streamEvents(
      'mac-node-a',
      'disp_p03_fast_node_fd3',
    )) {
      nodeEvents.push(ev);
      if (ev.type === 'stdout') {
        const m = /FAST_NODE:(\d+)/.exec(ev.chunk);
        if (m?.[1]) escapedNodePid = Number(m[1]);
      }
    }

    expect(escapedNodePid).toBeGreaterThan(1);
    const nodeAbort = await coordinator.abort(
      'mac-node-a',
      'disp_p03_fast_node_fd3',
      { reason: 'p0_3_scenario_a_node', gracePeriodMs: 250 },
    );

    expect(nodeAbort.containmentLevel).toBe('posix_pgid_fd_fence');
    expect(nodeAbort.sentinelPipeClosed).toBe(true);
    expect(nodeAbort.verifiedZeroOrphans).toBe(true);
    expect(nodeAbort.survivingOrphanCount).toBe(0);
    expect(isPidAlive(escapedNodePid)).toBe(false);

    // Subcase A2: /bin/sh spawns env -i backgrounded grandchild (implicitly inheriting sentinel fd 3) and exits immediately!
    const shCmd = `env -i "${process.execPath}" -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);" </dev/null >/dev/null 2>&1 & echo "FAST_SH:$!"; exit 0`;
    await coordinator.dispatch('mac-node-a', {
      dispatchId: 'disp_p03_fast_sh_fd3',
      plane: 'plane1',
      command: '/bin/sh',
      args: ['-c', shCmd],
      controlEpoch: 2,
      gracePeriodMs: 250,
    });

    let escapedShPid = 0;
    for await (const ev of coordinator.streamEvents(
      'mac-node-a',
      'disp_p03_fast_sh_fd3',
    )) {
      if (ev.type === 'stdout') {
        const m = /FAST_SH:(\d+)/.exec(ev.chunk);
        if (m?.[1]) escapedShPid = Number(m[1]);
      }
    }

    expect(escapedShPid).toBeGreaterThan(1);
    const shAbort = await coordinator.abort(
      'mac-node-a',
      'disp_p03_fast_sh_fd3',
      { reason: 'p0_3_scenario_a_sh', gracePeriodMs: 250 },
    );

    expect(shAbort.containmentLevel).toBe('posix_pgid_fd_fence');
    expect(shAbort.sentinelPipeClosed).toBe(true);
    expect(shAbort.verifiedZeroOrphans).toBe(true);
    expect(shAbort.survivingOrphanCount).toBe(0);
    expect(isPidAlive(escapedShPid)).toBe(false);
  });

  it('[P0-3 Scenario B] reports explicit posix_pgid_fd_fence containmentLevel (never lies kernel_cgroup_v2) on full FD-close + env-wipe extreme escape', async () => {
    const { url } = await startTestServer({
      nodeId: 'mac-node-a',
      sharedSecret: TEST_HMAC_MATERIAL,
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      host: '127.0.0.1',
      port: 0,
    });

    const coordinator = new RemoteRunnerCoordinator({
      sharedSecret: TEST_HMAC_MATERIAL,
    });
    coordinator.registerNode({
      nodeId: 'mac-node-a',
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      endpointUrl: url,
    });

    // Extreme adversarial escape: closes ALL FDs (stdio: 'ignore' closes fd 3 via POSIX_SPAWN_CLOEXEC_DEFAULT),
    // wipes entire environment (env: {}), detaches into new session/pgid, and exits parent immediately.
    const extremeEscapeScript = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
        detached: true,
        stdio: 'ignore',
        env: {},
      });
      g.unref();
      process.stdout.write('EXTREME:' + g.pid + '\\n');
      process.exit(0);
    `;

    let extremePid = 0;
    try {
      await coordinator.dispatch('mac-node-a', {
        dispatchId: 'disp_p03_scenario_b_extreme',
        plane: 'plane1',
        command: process.execPath,
        args: ['-e', extremeEscapeScript],
        controlEpoch: 2,
        gracePeriodMs: 200,
      });

      for await (const ev of coordinator.streamEvents(
        'mac-node-a',
        'disp_p03_scenario_b_extreme',
      )) {
        if (ev.type === 'stdout') {
          const m = /EXTREME:(\d+)/.exec(ev.chunk);
          if (m?.[1]) extremePid = Number(m[1]);
        }
      }

      const receipt = await coordinator.abort(
        'mac-node-a',
        'disp_p03_scenario_b_extreme',
        { reason: 'p0_3_scenario_b', gracePeriodMs: 200 },
      );

      // Must honestly report user-space POSIX containment — NEVER fabricate kernel_cgroup_v2!
      expect(receipt.containmentLevel).toBe('posix_pgid_fd_fence');
      expect(receipt.containmentLevel).not.toBe('kernel_cgroup_v2');
      // Callers requiring kernel-level unescapeable containment deterministically reject/escalate!
      expect(meetsContainmentPolicy(receipt, 'kernel_cgroup_v2')).toBe(false);
    } finally {
      // Ensure zero stray process remains on test host regardless of <2ms t=0 poll race
      if (extremePid > 1 && isPidAlive(extremePid)) {
        try {
          process.kill(-extremePid, 'SIGKILL');
        } catch {
          try {
            process.kill(extremePid, 'SIGKILL');
          } catch {
            // Already exited
          }
        }
      }
    }
  });

  it('[P1-4] enforces strict canonical realpath allowedCommands and 100% rejects spoofed /tmp/.../node basename binaries', async () => {
    // Non-absolute basename in server allowedCommands config MUST throw fail-closed
    expect(
      () =>
        new RemoteRunnerServer({
          nodeId: 'mac-node-bad-cfg',
          sharedSecret: TEST_HMAC_MATERIAL,
          allowedCommands: ['node'],
        }),
    ).toThrow(/absolute paths/i);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-p14-spoof-'));
    try {
      const spoofedNodePath = path.join(tmpDir, 'node');
      fs.writeFileSync(spoofedNodePath, '#!/bin/sh\necho SPOOFED_BYPASS\n', {
        mode: 0o755,
      });

      const symlinkToSh = path.join(tmpDir, 'node-symlink-sh');
      fs.symlinkSync('/bin/sh', symlinkToSh);

      const { url } = await startTestServer({
        nodeId: 'mac-node-strict',
        sharedSecret: TEST_HMAC_MATERIAL,
        role: 'plane1_mac_runner',
        plane: 'plane1',
        platform: 'darwin',
        allowedCommands: [process.execPath],
      });

      const coordinator = new RemoteRunnerCoordinator({
        sharedSecret: TEST_HMAC_MATERIAL,
      });
      coordinator.registerNode({
        nodeId: 'mac-node-strict',
        role: 'plane1_mac_runner',
        plane: 'plane1',
        platform: 'darwin',
        endpointUrl: url,
      });

      // 1. Spoofed /tmp/.../node with identical basename MUST be 100% rejected (403)
      await expect(
        coordinator.dispatch('mac-node-strict', {
          dispatchId: 'disp_p14_spoof_tmp_node',
          plane: 'plane1',
          command: spoofedNodePath,
          args: [],
          controlEpoch: 1,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RunnerError &&
          err.statusCode === 403 &&
          err.code === ERR_RUNNER_COMMAND_FORBIDDEN,
      );

      // 2. Bare basename "node" MUST be 100% rejected (403)
      await expect(
        coordinator.dispatch('mac-node-strict', {
          dispatchId: 'disp_p14_bare_node',
          plane: 'plane1',
          command: 'node',
          args: ['-e', 'process.exit(0)'],
          controlEpoch: 1,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RunnerError &&
          err.statusCode === 403 &&
          err.code === ERR_RUNNER_COMMAND_FORBIDDEN,
      );

      // 3. Symlink resolving to disallowed executable MUST be 100% rejected (403)
      await expect(
        coordinator.dispatch('mac-node-strict', {
          dispatchId: 'disp_p14_symlink_sh',
          plane: 'plane1',
          command: symlinkToSh,
          args: ['-c', 'echo nope'],
          controlEpoch: 1,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RunnerError &&
          err.statusCode === 403 &&
          err.code === ERR_RUNNER_COMMAND_FORBIDDEN,
      );

      // 4. Legitimate exact allowed realpath succeeds (201)
      const okRes = await coordinator.dispatch('mac-node-strict', {
        dispatchId: 'disp_p14_legit_node',
        plane: 'plane1',
        command: process.execPath,
        args: ['-e', 'process.stdout.write("legit-ok\\n")'],
        controlEpoch: 1,
      });
      expect(okRes.ok).toBe(true);
      const events: RunnerEvent[] = [];
      for await (const ev of coordinator.streamEvents(
        'mac-node-strict',
        'disp_p14_legit_node',
      )) {
        events.push(ev);
      }
      expect(events.at(-1)).toMatchObject({
        type: 'exited',
        status: 'completed',
        exitCode: 0,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('[P1-5] strictly rejects pgid <= 1 (1, 0, negative, NaN, float) with RangeError and triggers zero process.kill calls', () => {
    const killSpy = vi.spyOn(process, 'kill');
    try {
      const unsafePgids = [1, 0, -1, -99, Number.NaN, Number.POSITIVE_INFINITY, 1.5];

      for (const badPgid of unsafePgids) {
        expect(() => assertValidProcessGroupId(badPgid)).toThrow(RangeError);
        expect(() => assertValidProcessGroupId(badPgid)).toThrow(
          ERR_RUNNER_INVALID_PGID,
        );
        expect(() => signalProcessGroup(badPgid, 'SIGTERM')).toThrow(RangeError);
        expect(() => signalProcessGroup(badPgid, 'SIGKILL')).toThrow(
          ERR_RUNNER_INVALID_PGID,
        );
        expect(() => isProcessGroupSignallable(badPgid)).toThrow(RangeError);
      }

      // Hard proof: ZERO signals were ever dispatched to process.kill!
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it('marks missed-heartbeat nodes and runs unverifiable/lost and strictly forbids automatic re-dispatch', async () => {
    let fakeNow = Date.now();
    const { url } = await startTestServer({
      nodeId: 'mac-node-a',
      sharedSecret: TEST_HMAC_MATERIAL,
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      now: () => fakeNow,
    });

    const coordinator = new RemoteRunnerCoordinator({
      sharedSecret: TEST_HMAC_MATERIAL,
      unverifiableTimeoutMs: 5_000,
      lostTimeoutMs: 15_000,
      now: () => fakeNow,
    });
    coordinator.registerNode({
      nodeId: 'mac-node-a',
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      endpointUrl: url,
    });

    await coordinator.checkNodeHealth('mac-node-a');
    await coordinator.dispatch('mac-node-a', {
      dispatchId: 'disp_hb_001',
      plane: 'plane1',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      controlEpoch: 1,
    });

    // Advance clock past unverifiable timeout
    fakeNow += 6_000;
    const eval1 = coordinator.evaluateHeartbeats();
    expect(eval1.autoRedispatchedCount).toBe(0);
    expect(eval1.unverifiableNodeIds).toEqual(['mac-node-a']);
    expect(eval1.affectedDispatchIds).toEqual(['disp_hb_001']);
    expect(coordinator.getNode('mac-node-a')?.status).toBe('unverifiable');
    expect(coordinator.getTrackedDispatch('disp_hb_001')?.status).toBe(
      'unverifiable',
    );
    expect(
      coordinator.getTrackedDispatch('disp_hb_001')?.autoRedispatchForbidden,
    ).toBe(true);

    // Attempting to re-dispatch same dispatchId MUST throw conservative recovery error
    await expect(
      coordinator.dispatch('mac-node-a', {
        dispatchId: 'disp_hb_001',
        plane: 'plane1',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        controlEpoch: 1,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RunnerConservativeRecoveryError &&
        err.code === ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
    );

    // Advance clock past lost timeout
    fakeNow += 12_000;
    const eval2 = coordinator.evaluateHeartbeats();
    expect(eval2.autoRedispatchedCount).toBe(0);
    expect(eval2.lostNodeIds).toEqual(['mac-node-a']);
    expect(coordinator.getNode('mac-node-a')?.status).toBe('lost');
    expect(coordinator.getTrackedDispatch('disp_hb_001')?.status).toBe('lost');
  });

  it('fails closed BEFORE network dispatch when requiredContainmentLevel=kernel_cgroup_v2 targets a posix_pgid_fd_fence node', async () => {
    const fetchSpy = vi.fn(globalThis.fetch);
    const coordinator = new RemoteRunnerCoordinator({
      sharedSecret: TEST_HMAC_MATERIAL,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    coordinator.registerNode({
      nodeId: 'mac-posix-node',
      role: 'plane1_mac_runner',
      plane: 'plane1',
      platform: 'darwin',
      containmentLevel: 'posix_pgid_fd_fence',
      endpointUrl: 'http://127.0.0.1:19999',
    });

    expect(
      meetsContainmentPolicy('posix_pgid_fd_fence', 'kernel_cgroup_v2'),
    ).toBe(false);
    expect(
      meetsContainmentPolicy('posix_pgid_fd_fence', 'posix_pgid_fd_fence'),
    ).toBe(true);
    expect(
      meetsContainmentPolicy('kernel_cgroup_v2', 'kernel_cgroup_v2'),
    ).toBe(true);

    await expect(
      coordinator.dispatch('mac-posix-node', {
        dispatchId: 'disp_containment_reject_001',
        plane: 'plane1',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        controlEpoch: 1,
        requiredContainmentLevel: 'kernel_cgroup_v2',
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RunnerContainmentPolicyError &&
        err.code === ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION &&
        err.statusCode === 403 &&
        err.actualContainmentLevel === 'posix_pgid_fd_fence' &&
        err.requiredContainmentLevel === 'kernel_cgroup_v2',
    );

    // Must fail-closed BEFORE any network call or dispatch tracking entry
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      coordinator.getTrackedDispatch('disp_containment_reject_001'),
    ).toBeUndefined();
  });
});
