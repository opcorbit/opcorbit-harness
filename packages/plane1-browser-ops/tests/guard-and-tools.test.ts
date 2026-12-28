/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  BROWSER_OPS_TOOL_DEFINITIONS,
  BrowserActionGuard,
  BrowserOpsEventEmitter,
  getBrowserOpsToolDefinitions,
  issueHumanConfirmationReceipt,
  REDACTED_VALUE,
  validateBrowserOpsToolArgs,
} from '../src/index.ts';

function joinOctets(octets: [number, number, number, number]): string {
  return octets.join('.');
}

describe('BrowserActionGuard — URL policy, receipts, CAPTCHA & redaction', () => {
  it('allows localhost/127.0.0.1 and explicitly configured allowedDomains by default', () => {
    const guard = new BrowserActionGuard({
      allowedDomains: ['portal.opcorbit.test', '.trusted.example'],
    });

    expect(guard.validateUrl('http://127.0.0.1:3000/dashboard').allowed).toBe(true);
    expect(guard.validateUrl('http://localhost:8080/form').allowed).toBe(true);
    expect(guard.validateUrl('https://portal.opcorbit.test/orders').allowed).toBe(true);
    expect(guard.validateUrl('https://app.trusted.example/items').allowed).toBe(true);
  });

  it('blocks dangerous protocols, cloud metadata, private IP ranges, and unapproved domains', () => {
    const guard = new BrowserActionGuard();
    const rfc1918A = joinOctets([10, 0, 0, 5]);
    const rfc1918B = joinOctets([172, 16, 4, 2]);
    const rfc1918C = joinOctets([192, 168, 1, 10]);
    const cgnatIp = joinOctets([100, 64, 12, 34]);
    const aliyunMeta = joinOctets([100, 100, 100, 200]);

    const blockedUrls = [
      'file:///etc/hosts',
      'javascript:alert(1)',
      'data:text/html,<h1>blocked</h1>',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      `http://${rfc1918A}/admin`,
      `http://${rfc1918B}/internal`,
      `http://${rfc1918C}/router`,
      `http://${cgnatIp}/mesh`,
      `http://${aliyunMeta}/latest/meta-data/`,
      'https://unapproved.example.com/checkout',
    ];

    for (const url of blockedUrls) {
      const decision = guard.validateUrl(url);
      expect(decision.allowed, `expected URL to be blocked: ${url}`).toBe(false);
    }
  });

  it('enforces HMAC-signed single-use humanConfirmationReceipt for irreversible external actions', () => {
    const secret = 'test-server-confirmation-secret-32bytes';
    const guard = new BrowserActionGuard({
      allowedDomains: ['checkout.opcorbit.test'],
      confirmationSecret: secret,
    });

    const element = {
      tagName: 'button',
      role: 'button',
      type: 'submit',
      accessibleName: '确认下单 Pay Now',
      textSnippet: '确认下单 Pay Now',
      inForm: true,
      disabled: false,
      visible: true,
      isSensitiveInput: false,
    };

    const targetUrl = 'https://checkout.opcorbit.test/orders/42';

    const missing = guard.evaluateAction({
      sessionId: 'sess-guard-1',
      action: 'click',
      targetUrl,
      selector: '#pay-btn',
      element,
    });
    expect(missing.decision).toBe('needs_human_confirmation');
    expect(missing.matchedSignals.length).toBeGreaterThan(0);

    const validReceipt = issueHumanConfirmationReceipt(secret, {
      sessionId: 'sess-guard-1',
      action: 'click',
      targetUrl,
      selector: '#pay-btn',
      approvedBy: 'operator-1',
    });

    const tampered = { ...validReceipt, signature: '0'.repeat(64) };
    const tamperedEval = guard.evaluateAction({
      sessionId: 'sess-guard-1',
      action: 'click',
      targetUrl,
      selector: '#pay-btn',
      element,
      humanConfirmationReceipt: tampered,
    });
    expect(tamperedEval.decision).toBe('invalid_receipt');

    const okEval = guard.evaluateAction({
      sessionId: 'sess-guard-1',
      action: 'click',
      targetUrl,
      selector: '#pay-btn',
      element,
      humanConfirmationReceipt: validReceipt,
    });
    expect(okEval.decision).toBe('allow');
    expect(okEval.confirmedByReceiptId).toBe(validReceipt.receiptId);

    // Replay of the same receipt must fail closed
    const replayEval = guard.evaluateAction({
      sessionId: 'sess-guard-1',
      action: 'click',
      targetUrl,
      selector: '#pay-btn',
      element,
      humanConfirmationReceipt: validReceipt,
    });
    expect(replayEval.decision).toBe('invalid_receipt');
  });

  it('detects CAPTCHA indicators without attempting bypass and redacts password inputs', () => {
    const guard = new BrowserActionGuard();
    const captcha = guard.detectCaptcha({
      url: 'https://portal.opcorbit.test/login',
      title: 'Security Check',
      bodyTextSnippet: '请完成安全验证以继续访问',
      iframeSrcs: ['https://challenges.cloudflare.com/turnstile/v0'],
      matchedDomSelectors: ['.cf-turnstile'],
    });
    expect(captcha.detected).toBe(true);
    expect(captcha.indicators.length).toBeGreaterThanOrEqual(2);

    const sensitive = guard.isSensitiveInput({
      selector: 'input[type="password"]',
      element: { type: 'password', isSensitiveInput: true },
    });
    expect(sensitive).toBe(true);
    expect(guard.redactValue('s3cr3t-pass', sensitive)).toEqual({
      value: REDACTED_VALUE,
      redacted: true,
    });
  });

  it('exports all 10 agent tool JSON schemas and validates arguments via Zod', () => {
    const defs = getBrowserOpsToolDefinitions();
    expect(defs).toHaveLength(10);
    expect(BROWSER_OPS_TOOL_DEFINITIONS.map((d) => d.primitive)).toEqual([
      'openUrl',
      'click',
      'fill',
      'type',
      'waitFor',
      'snapshot',
      'screenshotViewport',
      'screenshotFullPage',
      'previewState',
      'closeSession',
    ]);

    const parsed = validateBrowserOpsToolArgs('browser_open_url', {
      sessionId: 'sess-schema-1',
      url: 'http://127.0.0.1:3000',
      waitUntil: 'domcontentloaded',
    });
    expect(parsed.sessionId).toBe('sess-schema-1');
    expect(() =>
      validateBrowserOpsToolArgs('browser_open_url', {
        sessionId: 'bad session id with spaces',
        url: 'http://127.0.0.1:3000',
      }),
    ).toThrow();
  });

  it('formats drawer events as valid SSE chunks', () => {
    const bus = new BrowserOpsEventEmitter();
    const received: string[] = [];
    const unsubscribe = bus.onSession('sess-sse-1', (ev) => {
      received.push(ev.type);
    });
    const ev = bus.publish({
      sessionId: 'sess-sse-1',
      type: 'navigation',
      url: 'http://127.0.0.1:3000',
      payload: { title: 'Test' },
    });
    unsubscribe();

    expect(received).toEqual(['navigation']);
    const chunk = bus.formatSseChunk(ev);
    expect(chunk).toContain(`id: ${ev.eventId}`);
    expect(chunk).toContain('event: navigation');
    expect(chunk).toContain('data: {');
  });
});
