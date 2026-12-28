import { afterEach, describe, expect, it } from 'vitest';
import {
  ERR_RUNNER_AUTH_INVALID_SIGNATURE,
  ERR_RUNNER_AUTH_MISSING_HEADERS,
  ERR_RUNNER_AUTH_NONCE_REPLAY,
  ERR_RUNNER_AUTH_TIMESTAMP_SKEW,
  ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
  ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
  ERR_RUNNER_STALE_CONTROL_EPOCH,
  RUNNER_HEADER_NONCE,
  RUNNER_HEADER_SIGNATURE,
  RUNNER_HEADER_TIMESTAMP,
  RemoteRunnerCoordinator,
  RemoteRunnerServer,
  RunnerConservativeRecoveryError,
  RunnerError,
  RunnerPlaneIsolationError,
  isPidAlive,
  isProcessGroupSignallable,
  signRunnerRequest,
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
});
