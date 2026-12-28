import { afterEach, describe, expect, it } from 'vitest';
import {
  GatewaySecurityError,
  PLANE1,
  SignedInboundGateway,
  VirtualClock,
  signAlertPayload,
  signGitHubPayload,
  type VerifiedInboundEvent,
} from '../src/index.js';

const GITHUB_TEST_SECRET = 'unit-test-github-hmac-secret-placeholder';
const ALERT_TEST_HMAC_SECRET = 'unit-test-alert-hmac-secret-placeholder';
const ALERT_TEST_BEARER_TOKEN = 'unit-test-alert-bearer-token-placeholder';

const gateways: SignedInboundGateway[] = [];

afterEach(async () => {
  while (gateways.length > 0) {
    const gw = gateways.pop()!;
    await gw.stop();
  }
});

describe('R3-02 SignedInboundGateway (Real Local node:http on 127.0.0.1:0)', () => {
  it('refuses any non-loopback bind host (fail-closed zero public bind)', () => {
    const sampleLanHost = [192, 168, 1, 20].join('.');
    for (const forbiddenHost of ['0.0.0.0', '::', 'localhost', sampleLanHost]) {
      expect(
        () =>
          new SignedInboundGateway({
            host: forbiddenHost,
            port: 0,
            onVerifiedEvent: () => {},
          }),
      ).toThrow(GatewaySecurityError);
    }
  });

  it('accepts valid GitHub pr_merged, issues.labeled (status/orca-queue), and Flashduty HMAC/Bearer alert webhooks over real HTTP', async () => {
    const nowMs = Date.parse('2026-12-28T13:00:00.000Z');
    const clock = new VirtualClock(nowMs);
    const verified: VerifiedInboundEvent[] = [];

    const gateway = new SignedInboundGateway({
      host: '127.0.0.1',
      port: 0,
      clock,
      githubWebhookSecret: GITHUB_TEST_SECRET,
      alertWebhookHmacSecret: ALERT_TEST_HMAC_SECRET,
      alertWebhookBearerToken: ALERT_TEST_BEARER_TOKEN,
      alertAuthMode: 'hmac_or_bearer',
      onVerifiedEvent: (event) => {
        verified.push(event);
      },
    });
    gateways.push(gateway);
    const addr = await gateway.start();

    expect(addr.host).toBe('127.0.0.1');
    expect(addr.port).toBeGreaterThan(0);

    // Health endpoint
    const healthRes = await fetch(`${addr.baseUrl}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({
      ok: true,
      plane: PLANE1,
      bind: '127.0.0.1',
    });

    // 1. Valid GitHub pull_request merged
    const prMergedBody = JSON.stringify({
      action: 'closed',
      number: 42,
      repository: { full_name: 'opcorbit/example-repo' },
      pull_request: {
        number: 42,
        merged: true,
        merge_commit_sha: 'abcdef1234567890',
        title: 'feat: ship plane1 daemon',
        merged_at: new Date(nowMs - 5_000).toISOString(),
      },
    });
    const prRes = await fetch(`${addr.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'gh-delivery-pr-42',
        'x-hub-signature-256': signGitHubPayload(GITHUB_TEST_SECRET, prMergedBody),
      },
      body: prMergedBody,
    });
    expect(prRes.status).toBe(202);
    expect(await prRes.json()).toMatchObject({
      accepted: true,
      plane: PLANE1,
      eventKind: 'github.pr_merged',
      deliveryId: 'gh-delivery-pr-42',
    });

    // 2. Valid GitHub issues.labeled with status/orca-queue
    const issueLabeledBody = JSON.stringify({
      action: 'labeled',
      repository: { full_name: 'opcorbit/example-repo' },
      label: { name: 'status/orca-queue' },
      issue: {
        number: 108,
        title: 'Automate nightly check',
        updated_at: new Date(nowMs - 2_000).toISOString(),
      },
    });
    const issueRes = await fetch(`${addr.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-github-delivery': 'gh-delivery-issue-108',
        'x-hub-signature-256': signGitHubPayload(
          GITHUB_TEST_SECRET,
          issueLabeledBody,
        ),
      },
      body: issueLabeledBody,
    });
    expect(issueRes.status).toBe(202);
    expect(await issueRes.json()).toMatchObject({
      accepted: true,
      plane: PLANE1,
      eventKind: 'github.issues.labeled',
      deliveryId: 'gh-delivery-issue-108',
    });

    // 3. Valid Flashduty-style alert webhook via HMAC-SHA256 + timestamp
    const alertTsSec = String(Math.floor(nowMs / 1000) - 10);
    const alertHmacBody = JSON.stringify({
      provider: 'flashduty',
      event_id: 'fd-alert-001',
      severity: 'critical',
      title: 'Worker heartbeat delayed',
      plane: PLANE1,
    });
    const alertHmacRes = await fetch(`${addr.baseUrl}/webhooks/alerts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-alert-timestamp': alertTsSec,
        'x-alert-signature': signAlertPayload(
          ALERT_TEST_HMAC_SECRET,
          alertTsSec,
          alertHmacBody,
        ),
      },
      body: alertHmacBody,
    });
    expect(alertHmacRes.status).toBe(202);

    // 4. Valid Flashduty-style alert webhook via Bearer token + timestamp
    const alertBearerBody = JSON.stringify({
      provider: 'flashduty',
      event_id: 'fd-alert-002',
      severity: 'warning',
      title: 'Queue depth rising',
    });
    const alertBearerRes = await fetch(`${addr.baseUrl}/webhooks/alerts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-alert-timestamp': alertTsSec,
        authorization: `Bearer ${ALERT_TEST_BEARER_TOKEN}`,
      },
      body: alertBearerBody,
    });
    expect(alertBearerRes.status).toBe(202);

    expect(verified).toHaveLength(4);
    expect(verified.map((e) => e.eventKind)).toEqual([
      'github.pr_merged',
      'github.issues.labeled',
      'alert.triggered',
      'alert.triggered',
    ]);
  });

  it('rejects tampered signatures (401), expired/future timestamps (403), duplicate replays (409), cross-plane payloads (403), and >1MB bodies (413) with full audit records', async () => {
    const nowMs = Date.parse('2026-12-28T13:00:00.000Z');
    const clock = new VirtualClock(nowMs);
    const verified: VerifiedInboundEvent[] = [];

    const gateway = new SignedInboundGateway({
      host: '127.0.0.1',
      port: 0,
      clock,
      githubWebhookSecret: GITHUB_TEST_SECRET,
      alertWebhookHmacSecret: ALERT_TEST_HMAC_SECRET,
      alertWebhookBearerToken: ALERT_TEST_BEARER_TOKEN,
      alertAuthMode: 'hmac_or_bearer',
      onVerifiedEvent: (event) => {
        verified.push(event);
      },
    });
    gateways.push(gateway);
    const addr = await gateway.start();

    const validPrBody = JSON.stringify({
      action: 'closed',
      repository: { full_name: 'opcorbit/example-repo' },
      pull_request: {
        number: 99,
        merged: true,
        merged_at: new Date(nowMs).toISOString(),
      },
    });
    const validSig = signGitHubPayload(GITHUB_TEST_SECRET, validPrBody);

    // 1. Tampered signature (flip last hex nibble) -> 401
    const lastChar = validSig.slice(-1) === 'a' ? 'b' : 'a';
    const tamperedSig = `${validSig.slice(0, -1)}${lastChar}`;
    const tamperedRes = await fetch(`${addr.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'gh-tampered-1',
        'x-hub-signature-256': tamperedSig,
      },
      body: validPrBody,
    });
    expect(tamperedRes.status).toBe(401);

    // 2. Tampered Alert HMAC must NOT fall back to a valid Bearer token -> 401
    const tsNowSec = String(Math.floor(nowMs / 1000));
    const alertBody = JSON.stringify({ event_id: 'fd-tamper-fallback' });
    const badFallbackRes = await fetch(`${addr.baseUrl}/webhooks/alerts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-alert-timestamp': tsNowSec,
        'x-alert-signature': `sha256=${'0'.repeat(64)}`,
        authorization: `Bearer ${ALERT_TEST_BEARER_TOKEN}`,
      },
      body: alertBody,
    });
    expect(badFallbackRes.status).toBe(401);

    // 3. Expired timestamp (-6 minutes past ±5 min replay window) -> 403
    //    Even when an attacker injects a forged fresh X-Webhook-Timestamp header,
    //    the HMAC-signed payload timestamp still enforces 403 rejection.
    const expiredBody = JSON.stringify({
      action: 'closed',
      repository: { full_name: 'opcorbit/example-repo' },
      pull_request: {
        number: 100,
        merged: true,
        merged_at: new Date(nowMs - 6 * 60_000).toISOString(),
      },
    });
    const expiredRes = await fetch(`${addr.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'gh-expired-1',
        'x-webhook-timestamp': String(Math.floor(nowMs / 1000)),
        'x-hub-signature-256': signGitHubPayload(GITHUB_TEST_SECRET, expiredBody),
      },
      body: expiredBody,
    });
    expect(expiredRes.status).toBe(403);

    // 4. Future timestamp (+6 minutes ahead of ±5 min replay window) -> 403
    const futureTsSec = String(Math.floor((nowMs + 6 * 60_000) / 1000));
    const futureAlertRes = await fetch(`${addr.baseUrl}/webhooks/alerts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-alert-timestamp': futureTsSec,
        'x-alert-signature': signAlertPayload(
          ALERT_TEST_HMAC_SECRET,
          futureTsSec,
          alertBody,
        ),
      },
      body: alertBody,
    });
    expect(futureAlertRes.status).toBe(403);

    // 5. Duplicate deliveryId replay -> first 202, second 409 Conflict
    const firstDeliveryRes = await fetch(`${addr.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'gh-replay-delivery-1',
        'x-hub-signature-256': validSig,
      },
      body: validPrBody,
    });
    expect(firstDeliveryRes.status).toBe(202);

    const replayDeliveryRes = await fetch(`${addr.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'gh-replay-delivery-1',
        'x-hub-signature-256': validSig,
      },
      body: validPrBody,
    });
    expect(replayDeliveryRes.status).toBe(409);

    // 6. Cross-plane payload (`plane: 'plane2'`) & header (`x-opcorbit-plane: plane2`) -> 403
    const crossPlaneAlertBody = JSON.stringify({
      event_id: 'fd-cross-plane-1',
      plane: 'plane2',
      title: 'Commercial tenant event must never enter Plane 1',
    });
    const crossPlaneAlertRes = await fetch(`${addr.baseUrl}/webhooks/alerts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-alert-timestamp': tsNowSec,
        'x-alert-signature': signAlertPayload(
          ALERT_TEST_HMAC_SECRET,
          tsNowSec,
          crossPlaneAlertBody,
        ),
      },
      body: crossPlaneAlertBody,
    });
    expect(crossPlaneAlertRes.status).toBe(403);

    const crossPlaneHeaderRes = await fetch(`${addr.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-opcorbit-plane': 'plane2',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'gh-cross-plane-header-1',
        'x-hub-signature-256': validSig,
      },
      body: validPrBody,
    });
    expect(crossPlaneHeaderRes.status).toBe(403);

    // 7. Oversized body (> 1 MiB) -> 413 Payload Too Large
    const oversizedBody = JSON.stringify({
      event_id: 'fd-too-large',
      padding: 'x'.repeat(1024 * 1024 + 256),
    });
    const oversizedRes = await fetch(`${addr.baseUrl}/webhooks/alerts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-alert-timestamp': tsNowSec,
        'x-alert-signature': signAlertPayload(
          ALERT_TEST_HMAC_SECRET,
          tsNowSec,
          oversizedBody,
        ),
      },
      body: oversizedBody,
    });
    expect(oversizedRes.status).toBe(413);

    // Strictly ONLY the single valid delivery ever reached onVerifiedEvent
    expect(verified).toHaveLength(1);
    expect(verified[0]!.deliveryId).toBe('gh-replay-delivery-1');

    // Audit log recorded all 8 rejections + 1 acceptance and NEVER leaked secrets
    const audits = gateway.getAuditEvents();
    const rejectedReasons = audits
      .filter((a) => a.outcome === 'rejected')
      .map((a) => a.reason);
    expect(rejectedReasons).toContain('invalid_github_signature');
    expect(rejectedReasons).toContain('invalid_alert_hmac_signature');
    expect(rejectedReasons).toContain('timestamp_out_of_window');
    expect(rejectedReasons).toContain('duplicate_delivery_id');
    expect(rejectedReasons).toContain('cross_plane_rejected');
    expect(rejectedReasons).toContain('body_too_large');

    const serializedAudits = JSON.stringify(audits);
    expect(serializedAudits).not.toContain(GITHUB_TEST_SECRET);
    expect(serializedAudits).not.toContain(ALERT_TEST_HMAC_SECRET);
    expect(serializedAudits).not.toContain(ALERT_TEST_BEARER_TOKEN);
  });
});
