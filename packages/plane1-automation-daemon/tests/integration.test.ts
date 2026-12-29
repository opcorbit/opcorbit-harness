import { afterEach, describe, expect, it } from 'vitest';
import {
  PLANE1,
  Plane1AutomationRuntime,
  SingleActiveLeaseCoordinator,
  VirtualClock,
  createSignedCutoverReceipt,
  signGitHubPayload,
  type AcquireAndRunResult,
} from '../src/index.js';

const WEBHOOK_SECRET = 'integration-test-github-secret-placeholder';
const CUTOVER_SIGNING_KEY = 'integration-test-cutover-signing-key-placeholder';
const runtimes: Plane1AutomationRuntime[] = [];

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop()!;
    await rt.stop();
  }
});

describe('Plane1AutomationRuntime End-to-End (R3-01 + R3-02 + R3-03)', () => {
  it('enforces one-by-one signed cutover across scheduled crons and real signed HTTP webhooks with HMAC-bound dedup and zero cross-plane ACK', async () => {
    const startMs = Date.parse('2026-12-28T08:29:00+08:00');
    const clock = new VirtualClock(startMs);
    const coordinator = new SingleActiveLeaseCoordinator({
      clock,
      cutoverReceiptSigningSecret: CUTOVER_SIGNING_KEY,
    });

    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'job-alpha-daily',
      displayName: 'Alpha Cutover Job',
      scheduleKind: 'cron',
      cronExpression: '30 8 * * *',
      timezone: 'Asia/Shanghai',
    });
    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'job-beta-legacy',
      displayName: 'Beta Still Legacy Orca Job',
      scheduleKind: 'cron',
      cronExpression: '30 8 * * *',
      timezone: 'Asia/Shanghai',
    });
    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'webhook:github.pr_merged',
      displayName: 'PR Merged Automation',
      scheduleKind: 'webhook',
    });

    // Cut over ONLY job-alpha-daily and webhook:github.pr_merged with HMAC-signed receipts;
    // leave job-beta-legacy on legacy_orca
    await coordinator.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'job-alpha-daily',
      cutoverApprovalReceipt: createSignedCutoverReceipt(CUTOVER_SIGNING_KEY, {
        jobId: 'job-alpha-daily',
        approvedBy: 'maintainer-ops',
        nowMs: startMs,
      }),
      reason: 'progressive cutover slot 1',
    });
    await coordinator.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'webhook:github.pr_merged',
      cutoverApprovalReceipt: createSignedCutoverReceipt(CUTOVER_SIGNING_KEY, {
        jobId: 'webhook:github.pr_merged',
        approvedBy: 'maintainer-ops',
        nowMs: startMs,
      }),
      reason: 'progressive cutover webhook handler',
    });

    const executedScheduled: string[] = [];
    const executedWebhooks: string[] = [];
    const leaseOutcomes: Array<{ jobId: string; outcome: AcquireAndRunResult<void> }> = [];

    const runtime = new Plane1AutomationRuntime({
      holderId: 'plane1-daemon-primary',
      leaseCoordinator: coordinator,
      schedulerOptions: {
        clock,
        tickIntervalMs: 60_000,
      },
      gatewayOptions: {
        host: '127.0.0.1',
        port: 0,
        clock,
        githubWebhookSecret: WEBHOOK_SECRET,
      },
      onExecuteScheduled: (inv) => {
        executedScheduled.push(inv.jobId);
      },
      onExecuteWebhook: (evt) => {
        executedWebhooks.push(evt.idempotencyKey);
      },
      onLeaseOutcome: (jobId, outcome) => {
        leaseOutcomes.push({ jobId, outcome });
      },
    });
    runtimes.push(runtime);

    runtime.scheduler.registerJob({
      jobId: 'job-alpha-daily',
      plane: PLANE1,
      schedule: { kind: 'cron', expression: '30 8 * * *', timezone: 'Asia/Shanghai' },
    });
    runtime.scheduler.registerJob({
      jobId: 'job-beta-legacy',
      plane: PLANE1,
      schedule: { kind: 'cron', expression: '30 8 * * *', timezone: 'Asia/Shanghai' },
    });

    await runtime.start();
    const addr = runtime.gateway!.getAddress()!;

    // Advance to 08:30 Asia/Shanghai: alpha executes, beta is silently suppressed by legacy_orca owner
    clock.advanceBy(60_000);
    await runtime.scheduler.tick();

    expect(executedScheduled).toEqual(['job-alpha-daily']);
    expect(
      leaseOutcomes.find((entry) => entry.jobId === 'job-beta-legacy')?.outcome,
    ).toMatchObject({
      executed: false,
      outcome: 'skipped_legacy_owner',
      ownerPlane: 'legacy_orca',
    });

    // Send signed GitHub pr_merged webhook over real loopback HTTP -> executes once
    const body = JSON.stringify({
      action: 'closed',
      repository: { full_name: 'opcorbit/example-repo' },
      pull_request: {
        number: 7,
        merged: true,
        merged_at: new Date(clock.now()).toISOString(),
      },
    });
    const sig = signGitHubPayload(WEBHOOK_SECRET, body);

    const res1 = await fetch(`${addr.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'int-pr-7',
        'x-hub-signature-256': sig,
      },
      body,
    });
    expect(res1.status).toBe(202);

    // Replay same deliveryId -> 409 Conflict
    const res2 = await fetch(`${addr.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'int-pr-7',
        'x-hub-signature-256': sig,
      },
      body,
    });
    expect(res2.status).toBe(409);

    // [P0-1] Replay exact same signed body with TAMPERED unsigned X-GitHub-Delivery -> 409 Conflict, 0 double execution!
    const res2TamperedDelivery = await fetch(`${addr.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'int-pr-7-forged-delivery',
        'x-hub-signature-256': sig,
      },
      body,
    });
    expect(res2TamperedDelivery.status).toBe(409);

    // Plane 2 cross-plane event -> 403 Forbidden, zero execution & zero cross-plane ACK
    const crossPlaneBody = JSON.stringify({
      plane: 'plane2',
      action: 'closed',
      repository: { full_name: 'opcorbit/example-repo' },
      pull_request: {
        number: 8,
        merged: true,
        merged_at: new Date(clock.now()).toISOString(),
      },
    });
    const res3 = await fetch(`${addr.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'int-pr-8-plane2',
        'x-hub-signature-256': signGitHubPayload(WEBHOOK_SECRET, crossPlaneBody),
      },
      body: crossPlaneBody,
    });
    expect(res3.status).toBe(403);

    expect(executedWebhooks).toHaveLength(1);
    expect(executedWebhooks[0]).toMatch(/^plane1:github:github\.pr_merged:[0-9a-f]{64}$/);
  });
});
