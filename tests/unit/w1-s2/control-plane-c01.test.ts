import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { createAppPool, createControlPool } from '@db/pools';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CONTROL_HEALTH_OK,
  ControlRevocationError,
  assertNotRevokedSync,
  createControlEpochMemory,
  fetchControlHealth,
  isEgressAllowedSync,
  publishRevocationEpochAtomic,
  sendControlRevokeRequest,
  setControlHealthSync,
  startControlPlane,
  writeHeartbeatSync,
  type ControlRevocationSignal,
} from '@/control-plane';
import { loadPgTestEnv } from './pg-env';

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return sorted[Math.max(0, idx)]!;
}

const hasLivePg = (() => {
  try {
    const env = loadPgTestEnv();
    return Boolean(env.DATABASE_URL_TEST && env.CONTROL_DATABASE_URL_TEST);
  } catch {
    return false;
  }
})();

describe.skipIf(!hasLivePg)('Role P-ctrl — Out-of-Loop Revocation Control Plane (C01 + Patch-1 + Live PG 18)', () => {
  const runSuffix = crypto.randomBytes(4).toString('hex');
  const tenantId = `tenant_c01_${runSuffix}`;
  const actorId = `actor_c01_${runSuffix}`;
  let pgEnv: ReturnType<typeof loadPgTestEnv>;
  let appPool: Pool;
  let ctrlPool: Pool;

  beforeAll(async () => {
    pgEnv = loadPgTestEnv();
    appPool = createAppPool({ DATABASE_URL: pgEnv.DATABASE_URL_TEST });
    ctrlPool = createControlPool({
      CONTROL_DATABASE_URL: pgEnv.CONTROL_DATABASE_URL_TEST,
      OPCORBIT_CTRL_LOCK_TIMEOUT_MS: '150',
      OPCORBIT_CTRL_STATEMENT_TIMEOUT_MS: '500',
    });

    await appPool.query(
      `INSERT INTO tenants (id, display_name, default_execution_mode)
       VALUES ($1, $2, 'byok')
       ON CONFLICT (id) DO NOTHING`,
      [tenantId, `C01 Test Tenant ${runSuffix}`],
    );
    await appPool.query(
      `INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids, active)
       VALUES ($1, $2, 'C01 Operator', 'sme_owner', '["proj_c01"]'::jsonb, true)
       ON CONFLICT (id) DO NOTHING`,
      [actorId, tenantId],
    );
  });

  afterAll(async () => {
    await ctrlPool?.end();
    await appPool?.end();
  });

  it('enforces partitioned SharedArrayBuffer Atomics revocation, wildcard tenant revocation, and heartbeat fail-closed', () => {
    const view = createControlEpochMemory(256, 1);
    const now = Date.now();

    // Uninitialized control plane fails closed immediately
    expect(() =>
      assertNotRevokedSync(view, `${tenantId}:opp_a`, 0, 500, now),
    ).toThrowError(ControlRevocationError);

    setControlHealthSync(view, CONTROL_HEALTH_OK);
    writeHeartbeatSync(view, now);

    // Healthy & fresh heartbeat -> allowed
    expect(() =>
      assertNotRevokedSync(view, `${tenantId}:opp_a`, 0, 500, now + 50),
    ).not.toThrow();
    expect(isEgressAllowedSync(view, `${tenantId}:opp_a`, 0, 500, now + 50)).toBe(
      true,
    );

    // Revoking opp_a blocks opp_a immediately without affecting unrelated tenant
    const pub = publishRevocationEpochAtomic(view, `${tenantId}:opp_a`, 1);
    expect(pub.bucketEpoch).toBeGreaterThanOrEqual(1);
    expect(() =>
      assertNotRevokedSync(view, `${tenantId}:opp_a`, 0, 500, now + 60),
    ).toThrowError(/REVOKED|revoked/i);
    expect(() =>
      assertNotRevokedSync(view, `tenant_unrelated_${runSuffix}:opp_b`, 0, 500, now + 60),
    ).not.toThrow();

    // Wildcard tenant revocation ("tenant:*") immediately blocks every opportunity under tenant
    publishRevocationEpochAtomic(view, `${tenantId}:*`, 1);
    expect(() =>
      assertNotRevokedSync(view, `${tenantId}:opp_other`, 0, 500, now + 70),
    ).toThrowError(ControlRevocationError);

    // Stale heartbeat triggers immediate HEARTBEAT_EXPIRED_FAIL_CLOSED
    try {
      assertNotRevokedSync(
        view,
        `tenant_unrelated_${runSuffix}:opp_b`,
        0,
        500,
        now + 501,
      );
      expect.unreachable('Expected HEARTBEAT_EXPIRED_FAIL_CLOSED');
    } catch (err) {
      expect(err).toBeInstanceOf(ControlRevocationError);
      expect((err as ControlRevocationError).code).toBe(
        'HEARTBEAT_EXPIRED_FAIL_CLOSED',
      );
    }
  });

  it('supports isolated Unix domain socket ingress, heartbeat expiry fail-closed, and independent controlPort signals', async () => {
    const socketPath = path.join(
      os.tmpdir(),
      `opcorbit-ctrl-${runSuffix}.sock`,
    );
    const ctrl = await startControlPlane({
      socketPath,
      heartbeatIntervalMs: 30,
      defaultMaxHeartbeatAgeMs: 120,
      registerAsActive: false,
    });

    try {
      const health = await fetchControlHealth({ socketPath });
      expect(health.ok).toBe(true);
      expect(health.dbMode).toBe('memory');

      const receivedSignals: ControlRevocationSignal[] = [];
      const unsubscribe = ctrl.registerControlFdListener((sig) => {
        receivedSignals.push(sig);
      });

      const partKey = `${tenantId}:opp_unix_01`;
      expect(() => ctrl.assertEgressAllowedSync(partKey, 0)).not.toThrow();

      const resp = await sendControlRevokeRequest(
        { socketPath, controlAuthToken: ctrl.controlAuthToken },
        {
          commandId: `cmd_unix_${runSuffix}_1`,
          tenantId,
          opportunityId: 'opp_unix_01',
          partitionKey: partKey,
          actorId,
          reason: 'user_stop_or_plan_only',
          tightenOnly: true,
          requestedAt: new Date().toISOString(),
        },
      );

      expect(resp.ok).toBe(true);
      expect(resp.controlIngressBypassedMainLoop).toBe(true);
      expect(resp.atomicsPublished).toBe(true);
      expect(resp.newControlEpoch).toBeGreaterThanOrEqual(1);

      // Immediately rejected via Atomics
      expect(() => ctrl.assertEgressAllowedSync(partKey, 0)).toThrowError(
        ControlRevocationError,
      );

      // Wait briefly for independent controlPort signal delivery
      await new Promise((r) => setTimeout(r, 25));
      expect(receivedSignals.length).toBe(1);
      expect(receivedSignals[0]?.frame.frameType).toBe('control.revoke_now');
      expect(receivedSignals[0]?.frame.channel).toBe('control_fd');
      unsubscribe();

      // Pause heartbeat -> triggers fail-closed on expiry
      ctrl.pauseHeartbeat();
      await new Promise((r) => setTimeout(r, 170));
      try {
        ctrl.assertEgressAllowedSync(`${tenantId}:opp_fresh_02`, 0, 120);
        expect.unreachable('Expected HEARTBEAT_EXPIRED_FAIL_CLOSED');
      } catch (err) {
        expect(err).toBeInstanceOf(ControlRevocationError);
        expect((err as ControlRevocationError).code).toBe(
          'HEARTBEAT_EXPIRED_FAIL_CLOSED',
        );
      }

      // Resume heartbeat -> healthy again
      ctrl.resumeHeartbeat();
      await new Promise((r) => setTimeout(r, 60));
      expect(() =>
        ctrl.assertEgressAllowedSync(`${tenantId}:opp_fresh_02`, 0, 120),
      ).not.toThrow();
    } finally {
      await ctrl.stop();
    }
  });

  it(
    'C01 + Patch-1 Live PG 18 Stress Proof: T0->T1 P95 <= 100ms & 0 unauthorized egress during randomized 500ms main-loop blocks',
    async () => {
      const ctrl = await startControlPlane({
        bindHost: '127.0.0.1',
        bindPort: 0,
        controlDatabaseUrl: pgEnv.CONTROL_DATABASE_URL_TEST,
        lockTimeoutMs: 150,
        statementTimeoutMs: 500,
        heartbeatIntervalMs: 30,
        defaultMaxHeartbeatAgeMs: 400,
        registerAsActive: false,
      });

      const mainLoopMonitor = monitorEventLoopDelay({ resolution: 10 });
      mainLoopMonitor.enable();

      // Dedicated external-ingress client thread (simulates reverse proxy
      // routing POST /control/v1/revoke directly to control worker while main
      // app thread is synchronously frozen for 500ms covering T0).
      const syncBuf = new SharedArrayBuffer(16);
      const syncArr = new Int32Array(syncBuf);
      // syncArr[0]: trial index requested by main thread (1..N)
      // syncArr[1]: caller completion ack (1..N)

      const TRIALS = 12;
      const callerWorkerCode = `
        const http = require('node:http');
        const { parentPort, workerData } = require('node:worker_threads');
        const syncArr = new Int32Array(workerData.syncBuf);
        const { port, controlAuthToken, tenantId, actorId, runSuffix, trials } = workerData;

        function postRevoke(payload) {
          return new Promise((resolve, reject) => {
            const body = JSON.stringify(payload);
            const tStart = process.hrtime.bigint();
            const req = http.request({
              hostname: '127.0.0.1',
              port,
              path: '/control/v1/revoke',
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body),
                'x-opcorbit-control-token': controlAuthToken,
              },
            }, (res) => {
              const chunks = [];
              res.on('data', (c) => chunks.push(c));
              res.on('end', () => {
                const tEnd = process.hrtime.bigint();
                const raw = Buffer.concat(chunks).toString('utf8');
                if (res.statusCode !== 200) {
                  reject(new Error('HTTP ' + res.statusCode + ': ' + raw));
                  return;
                }
                const json = JSON.parse(raw);
                resolve({
                  ...json,
                  httpRoundTripMs: Number((Number(tEnd - tStart) / 1e6).toFixed(3)),
                });
              });
            });
            req.on('error', reject);
            req.write(body);
            req.end();
          });
        }

        (async () => {
          const results = [];
          for (let i = 1; i <= trials; i++) {
            // Wait until main thread enters its 500ms synchronous busy-wait
            while (Atomics.load(syncArr, 0) < i) {
              Atomics.wait(syncArr, 0, i - 1, 5);
            }
            // Randomized offset within [40ms, 220ms] so T0 lands strictly inside the 500ms block
            const offsetMs = 40 + ((i * 53) % 180);
            await new Promise((r) => setTimeout(r, offsetMs));

            const oppId = 'opp_c01_' + runSuffix + '_' + i;
            const partitionKey = tenantId + ':' + oppId;
            const resp = await postRevoke({
              commandId: 'cmd_c01_' + runSuffix + '_' + i,
              tenantId,
              opportunityId: oppId,
              partitionKey,
              actorId,
              reason: 'user_stop_or_plan_only',
              tightenOnly: true,
              requestedAt: new Date().toISOString(),
            });
            results.push({ trial: i, partitionKey, offsetMs, ...resp });
            Atomics.store(syncArr, 1, i);
          }
          parentPort.postMessage({ ok: true, results });
        })().catch((err) => {
          parentPort.postMessage({ ok: false, error: err.message });
        });
      `;

      try {
        expect(ctrl.dbMode).toBe('postgres');
        expect(ctrl.port).toBeGreaterThan(0);

        const callerWorker = new Worker(callerWorkerCode, {
          eval: true,
          workerData: {
            syncBuf,
            port: ctrl.port,
            controlAuthToken: ctrl.controlAuthToken,
            tenantId,
            actorId,
            runSuffix,
            trials: TRIALS,
          },
        });

        const callerPromise = new Promise<{
          ok: boolean;
          results?: Array<{
            trial: number;
            partitionKey: string;
            offsetMs: number;
            newControlEpoch: number;
            localEffectLatencyMs: number;
            httpRoundTripMs: number;
            eventLoopDelayP99Ms: number;
          }>;
          error?: string;
        }>((resolve, reject) => {
          callerWorker.once('message', resolve);
          callerWorker.once('error', reject);
        });

        let postRevocationUnauthorizedApprovals = 0;

        for (let i = 1; i <= TRIALS; i++) {
          const oppId = `opp_c01_${runSuffix}_${i}`;
          const partitionKey = `${tenantId}:${oppId}`;

          // Confirm allowed prior to revocation
          expect(isEgressAllowedSync(ctrl.view, partitionKey, 0, 400)).toBe(
            true,
          );

          // Signal caller thread and immediately freeze main thread for 500ms!
          const blockStart = performance.now();
          Atomics.store(syncArr, 0, i);
          Atomics.notify(syncArr, 0, 1);

          let observedRevokedDuringFreeze = false;
          while (performance.now() - blockStart < 500) {
            // Even while main event loop is 100% blocked, synchronous Atomics.load
            // immediately detects T1 and blocks every subsequent egress attempt!
            const allowedNow = isEgressAllowedSync(
              ctrl.view,
              partitionKey,
              0,
              400,
            );
            if (!allowedNow) {
              observedRevokedDuringFreeze = true;
            } else if (observedRevokedDuringFreeze) {
              postRevocationUnauthorizedApprovals++;
            }
          }

          // Verify zero unauthorized egress post-revocation
          expect(observedRevokedDuringFreeze).toBe(true);
          expect(() =>
            ctrl.assertEgressAllowedSync(partitionKey, 0, 400),
          ).toThrowError(ControlRevocationError);

          // Yield briefly between 500ms blocks so monitorEventLoopDelay samples the stall
          await new Promise((r) => setTimeout(r, 15));
        }

        const callerOutcome = await callerPromise;
        await callerWorker.terminate();
        expect(callerOutcome.ok, callerOutcome.error).toBe(true);
        const results = callerOutcome.results ?? [];
        expect(results).toHaveLength(TRIALS);

        const t0ToT1Latencies = results.map((r) => r.localEffectLatencyMs);
        const httpRoundTrips = results.map((r) => r.httpRoundTripMs);
        const t0ToT1P50 = percentile(t0ToT1Latencies, 50);
        const t0ToT1P95 = percentile(t0ToT1Latencies, 95);
        const httpP95 = percentile(httpRoundTrips, 95);
        const mainEventLoopDelayP99Ms = Number(
          (mainLoopMonitor.percentile(99) / 1_000_000).toFixed(3),
        );
        const workerEventLoopDelayP99Ms =
          results[results.length - 1]?.eventLoopDelayP99Ms ?? 0;

        console.log(
          `[C01_METRICS] trials=${TRIALS} T0->T1_P50_ms=${t0ToT1P50} T0->T1_P95_ms=${t0ToT1P95} http_P95_ms=${httpP95} main_eventLoopDelayP99Ms=${mainEventLoopDelayP99Ms} worker_eventLoopDelayP99Ms=${workerEventLoopDelayP99Ms} postRevocationUnauthorizedApprovals=${postRevocationUnauthorizedApprovals}`,
        );

        // RC8 C01 Acceptance Gates:
        expect(postRevocationUnauthorizedApprovals).toBe(0);
        expect(t0ToT1P95).toBeLessThanOrEqual(100);
        expect(httpP95).toBeLessThanOrEqual(100);
        // Confirm main event loop was genuinely frozen (~500ms) while worker stayed fast
        expect(mainEventLoopDelayP99Ms).toBeGreaterThanOrEqual(450);

        // Confirm all rows persisted to live PG 18 append-only control_epochs
        const persisted = await ctrlPool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM control_epochs WHERE tenant_id = $1`,
          [tenantId],
        );
        expect(Number.parseInt(persisted.rows[0]?.cnt ?? '0', 10)).toBe(TRIALS);

        // Confirm append-only trigger blocks UPDATE/DELETE on control_epochs
        await expect(
          appPool.query(
            `DELETE FROM control_epochs WHERE tenant_id = $1`,
            [tenantId],
          ),
        ).rejects.toThrow();
      } finally {
        mainLoopMonitor.disable();
        await ctrl.stop();
      }
    },
    30_000,
  );
});
