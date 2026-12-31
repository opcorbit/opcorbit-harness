import http from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  ControlHeartbeatSchema,
  ControlRevocationCommandSchema,
} from '@contracts/authorization';
import {
  CONTROL_REVOKE_PATH,
  ControlRevokeRequestSchema,
  ControlRevokeResponseSchema,
} from '@contracts/http-sse';
import {
  CONTROL_AUTH_TOKEN_HEADER,
  ControlRevocationError,
  assertNotRevokedSync,
  isEgressAllowedSync,
  readHeartbeatMsSync,
  startControlPlane,
} from '@/control-plane';

const AUX_CALLER_WORKER_CODE = `
const http = require('node:http');
const { parentPort, workerData } = require('node:worker_threads');

const { port, controlAuthToken, commandPayload, delayBeforeSendMs } = workerData;

setTimeout(() => {
  const body = JSON.stringify(commandPayload);
  const clientT0 = process.hrtime.bigint();
  const req = http.request(
    {
      hostname: '127.0.0.1',
      port,
      path: '/control/v1/revoke',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'x-opcorbit-control-token': controlAuthToken,
      },
    },
    (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        const clientT1 = process.hrtime.bigint();
        const clientRttMs = Number(clientT1 - clientT0) / 1e6;
        let parsed = null;
        try {
          parsed = JSON.parse(data);
        } catch {
          parsed = { raw: data };
        }
        parentPort.postMessage({
          statusCode: res.statusCode,
          response: parsed,
          clientRttMs,
        });
      });
    },
  );
  req.on('error', (err) => {
    parentPort.postMessage({ error: String(err) });
  });
  req.write(body);
  req.end();
}, delayBeforeSendMs);
`;

function postRawControlRevoke(params: {
  port: number;
  token?: string;
  payload: unknown;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const body = JSON.stringify(params.payload);
  const headers: http.OutgoingHttpHeaders = {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  };
  if (params.token !== undefined) {
    headers[CONTROL_AUTH_TOKEN_HEADER] = params.token;
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: params.port,
        path: CONTROL_REVOKE_PATH,
        method: 'POST',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
              string,
              unknown
            >,
          });
        });
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx] ?? 0;
}

describe('C01 Out-of-Event-Loop Revocation Control Plane & Heartbeat Fail-Closed Suite (Q2 — Production Code)', () => {
  it('rejects unauthorized POST /control/v1/revoke without valid x-opcorbit-control-token (401) and preserves epoch (P1-4)', async () => {
    const ctrl = await startControlPlane({
      bindHost: '127.0.0.1',
      bindPort: 0,
      controlAuthToken: 'c01-q2-strict-token-0123456789abcdef',
      heartbeatIntervalMs: 30,
      defaultMaxHeartbeatAgeMs: 400,
      registerAsActive: false,
    });

    try {
      const partitionKey = 'tenant_synth_001:opp_unauth_probe';
      const beforeEpoch = ctrl.getPartitionEpoch(partitionKey);

      const payload = ControlRevokeRequestSchema.parse({
        commandId: 'cmd_c01_unauth_001',
        tenantId: 'tenant_synth_001',
        opportunityId: 'opp_unauth_probe',
        partitionKey,
        actorId: 'approver_a',
        reason: 'user_stop_or_plan_only',
        tightenOnly: true,
        requestedAt: new Date().toISOString(),
      });

      // Missing x-opcorbit-control-token -> 401
      const missingRes = await postRawControlRevoke({
        port: ctrl.port!,
        payload,
      });
      expect(missingRes.statusCode).toBe(401);
      expect(missingRes.body.code).toBe('CONTROL_UNAUTHORIZED');

      // Wrong x-opcorbit-control-token -> 401
      const wrongRes = await postRawControlRevoke({
        port: ctrl.port!,
        token: 'wrong-token-000000000000000000000000',
        payload,
      });
      expect(wrongRes.statusCode).toBe(401);
      expect(wrongRes.body.code).toBe('CONTROL_UNAUTHORIZED');

      // Epoch must NOT have moved on rejected calls
      expect(ctrl.getPartitionEpoch(partitionKey)).toBe(beforeEpoch);
      expect(() =>
        assertNotRevokedSync(ctrl.view, partitionKey, beforeEpoch, 400),
      ).not.toThrow();
    } finally {
      await ctrl.stop();
    }
  });

  it.skipIf(process.env.OPCORBIT_TIME_TRAVEL_NO_PG === '1')(
    'drives REAL production startControlPlane + assertNotRevokedSync: T0->T1 P95 <= 100ms under randomized 500ms main-event-loop busy-waits with 0 post-revocation unauthorized actions and fail-closed heartbeat',
    async () => {
      const ctrl = await startControlPlane({
        bindHost: '127.0.0.1',
        bindPort: 0,
        controlAuthToken: 'c01-q2-stress-token-fedcba9876543210',
        heartbeatIntervalMs: 25,
        defaultMaxHeartbeatAgeMs: 400,
        registerAsActive: false,
      });

      const eldMonitor = monitorEventLoopDelay({ resolution: 10 });
      eldMonitor.enable();

      const partitionKey = 'tenant_synth_001:opp_alpha_001';
      const trials = 10;
      const clientRttLatenciesMs: number[] = [];
      const controlPublishLatenciesMs: number[] = [];
      let totalUnauthorizedAfterRevoke = 0;

      try {
        for (let trial = 0; trial < trials; trial += 1) {
          const expectedPreEpoch = ctrl.getPartitionEpoch(partitionKey);

          // Pre-revocation production assertNotRevokedSync MUST allow current epoch
          expect(() =>
            assertNotRevokedSync(ctrl.view, partitionKey, expectedPreEpoch, 500),
          ).not.toThrow();

          const commandPayload = ControlRevokeRequestSchema.parse({
            commandId: `cmd_c01_prod_trial_${trial}_${Date.now()}`,
            tenantId: 'tenant_synth_001',
            opportunityId: 'opp_alpha_001',
            partitionKey,
            actorId: 'approver_a',
            reason: 'user_stop_or_plan_only',
            tightenOnly: true,
            requestedAt: new Date().toISOString(),
          });
          ControlRevocationCommandSchema.parse(commandPayload);

          // Randomized offset inside the 500ms synchronous main-loop busy-wait so T0 lands mid-stall
          const delayBeforeSendMs = 40 + ((trial * 37) % 260);

          const callerWorker = new Worker(AUX_CALLER_WORKER_CODE, {
            eval: true,
            workerData: {
              port: ctrl.port!,
              controlAuthToken: ctrl.controlAuthToken,
              commandPayload,
              delayBeforeSendMs,
            },
          });

          const resultPromise = new Promise<{
            statusCode: number;
            response: unknown;
            clientRttMs: number;
            error?: string;
          }>((resolve, reject) => {
            callerWorker.once('message', resolve);
            callerWorker.once('error', reject);
          });

          // Inject REAL 500ms synchronous main-event-loop busy-wait covering T0!
          const blockUntil = performance.now() + 500;
          let observedRevokedMidStall = false;
          while (performance.now() < blockUntil) {
            const allowedNow = isEgressAllowedSync(
              ctrl.view,
              partitionKey,
              expectedPreEpoch,
              500,
            );
            if (!allowedNow) {
              observedRevokedMidStall = true;
            } else if (observedRevokedMidStall) {
              totalUnauthorizedAfterRevoke += 1;
            }
          }

          const outcome = await resultPromise;
          await callerWorker.terminate();

          expect(outcome.error).toBeUndefined();
          expect(outcome.statusCode).toBe(200);
          expect(observedRevokedMidStall).toBe(true);

          const validatedResp = ControlRevokeResponseSchema.parse(
            outcome.response,
          );
          expect(validatedResp.endpoint).toBe(CONTROL_REVOKE_PATH);
          expect(validatedResp.controlIngressBypassedMainLoop).toBe(true);
          expect(validatedResp.newControlEpoch).toBe(expectedPreEpoch + 1);

          clientRttLatenciesMs.push(outcome.clientRttMs);
          controlPublishLatenciesMs.push(validatedResp.localEffectLatencyMs);

          // Production assertNotRevokedSync MUST reject stale epoch synchronously
          try {
            assertNotRevokedSync(ctrl.view, partitionKey, expectedPreEpoch, 500);
            expect.unreachable('Expected ControlRevocationError(REVOKED)');
          } catch (err) {
            expect(err).toBeInstanceOf(ControlRevocationError);
            expect((err as ControlRevocationError).code).toBe('REVOKED');
          }

          // Brief yield so monitorEventLoopDelay records the 500ms stall sample
          await new Promise((r) => setTimeout(r, 15));
        }

        // Verify Heartbeat Expiry Fail-Closed via production pauseHeartbeat + assertNotRevokedSync
        ctrl.pauseHeartbeat();

        const maxHeartbeatAgeMs = 150;
        const hbContract = ControlHeartbeatSchema.parse({
          controlWorkerPid: process.pid,
          lastHeartbeatAtMs: readHeartbeatMsSync(ctrl.view),
          maxHeartbeatAgeMs,
          failClosedOnExpiry: true,
        });
        expect(hbContract.failClosedOnExpiry).toBe(true);

        await new Promise((r) => setTimeout(r, maxHeartbeatAgeMs + 60));
        const currentEpoch = ctrl.getPartitionEpoch(partitionKey);
        try {
          assertNotRevokedSync(
            ctrl.view,
            partitionKey,
            currentEpoch,
            maxHeartbeatAgeMs,
          );
          expect.unreachable('Expected HEARTBEAT_EXPIRED_FAIL_CLOSED');
        } catch (err) {
          expect(err).toBeInstanceOf(ControlRevocationError);
          expect((err as ControlRevocationError).code).toBe(
            'HEARTBEAT_EXPIRED_FAIL_CLOSED',
          );
        }

        eldMonitor.disable();
        const eventLoopDelayP99Ms = Number(
          (eldMonitor.percentile(99) / 1e6).toFixed(2),
        );
        const t0ToT1P95Ms = Number(percentile(clientRttLatenciesMs, 95).toFixed(2));
        const publishP95Ms = Number(
          percentile(controlPublishLatenciesMs, 95).toFixed(3),
        );

        console.log(
          `[C01-METRIC] prod_startControlPlane trials=${trials} t0_to_t1_p95_ms=${t0ToT1P95Ms} publish_p95_ms=${publishP95Ms} eventLoopDelayP99Ms=${eventLoopDelayP99Ms} post_revocation_unauthorized=${totalUnauthorizedAfterRevoke} heartbeat_fail_closed=true`,
        );

        expect(eventLoopDelayP99Ms).toBeGreaterThanOrEqual(400);
        expect(t0ToT1P95Ms).toBeLessThanOrEqual(100);
        expect(totalUnauthorizedAfterRevoke).toBe(0);
      } finally {
        eldMonitor.disable();
        await ctrl.stop();
      }
    },
    30_000,
  );
});
