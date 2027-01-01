/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BROWSER_OPS_TOOL_DEFINITIONS,
  BrowserActionGuard,
  BrowserOpsEventEmitter,
  FileBackedConsumedReceiptStore,
  getBrowserOpsToolDefinitions,
  issueHumanConfirmationReceipt,
  normalizeUrlForConfirmation,
  REDACTED_VALUE,
  validateBrowserOpsToolArgs,
} from '../src/index.ts';
import { computeInputValueSha256 } from '../src/guard.ts';

function loadWorkspaceAjv(): new (opts?: Record<string, unknown>) => {
  compile: (schema: Record<string, unknown>) => ((data: unknown) => boolean) & {
    errors?: Array<{ instancePath?: string; keyword?: string; message?: string }> | null;
  };
} {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pfPkg = fs.realpathSync(
    path.resolve(here, '../../../node_modules/promptfoo/package.json'),
  );
  const mod = createRequire(pfPkg)('ajv');
  return (mod.default ?? mod) as ReturnType<typeof loadWorkspaceAjv>;
}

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

  it('exports all 14 agent tool JSON schemas and validates arguments via Ajv 8 and Zod 4', () => {
    const defs = getBrowserOpsToolDefinitions();
    expect(defs).toHaveLength(14);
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
      'createProfile',
      'listProfiles',
      'deleteProfile',
      'openWithProfile',
    ]);

    // Real Ajv 8 compilation of all 14 tools
    const Ajv = loadWorkspaceAjv();
    const ajv = new Ajv({ allErrors: true, strict: false });
    const compiled = new Map(
      defs.map((d) => [d.name, ajv.compile(d.inputSchema as unknown as Record<string, unknown>)]),
    );
    expect(compiled.size).toBe(14);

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

    // Positive & negative Ajv 8 <-> Zod 4 isomorphism for the 4 profile tools
    const validCreate = { profileId: 'tenant-erp_01', label: 'Finance ERP', tenantId: 'corp-a' };
    expect(compiled.get('browser_create_profile')!(validCreate)).toBe(true);
    expect(validateBrowserOpsToolArgs('browser_create_profile', validCreate).profileId).toBe(
      'tenant-erp_01',
    );

    const validList = { tenantId: 'corp-a' };
    expect(compiled.get('browser_list_profiles')!(validList)).toBe(true);
    expect(compiled.get('browser_list_profiles')!({})).toBe(true);
    expect(validateBrowserOpsToolArgs('browser_list_profiles', validList).tenantId).toBe('corp-a');

    const validDelete = { profileId: 'tenant-erp_01' };
    expect(compiled.get('browser_delete_profile')!(validDelete)).toBe(true);
    expect(validateBrowserOpsToolArgs('browser_delete_profile', validDelete).profileId).toBe(
      'tenant-erp_01',
    );

    const validOpen = {
      sessionId: 'sess-prof-1',
      profileId: 'tenant-erp_01',
      url: 'https://portal.opcorbit.test/erp',
      createIfMissing: true,
      waitUntil: 'domcontentloaded',
      timeoutMs: 15000,
    };
    expect(compiled.get('browser_open_with_profile')!(validOpen)).toBe(true);
    expect(validateBrowserOpsToolArgs('browser_open_with_profile', validOpen).profileId).toBe(
      'tenant-erp_01',
    );

    // Invalid profile IDs & empty tenantId & extra unknown fields must be rejected by BOTH Ajv 8 and Zod 4
    for (const badId of ['../escape', 'UPPER', 'con', 'com1', '.hidden', 'a/b', '']) {
      expect(compiled.get('browser_create_profile')!({ profileId: badId })).toBe(false);
      expect(() =>
        validateBrowserOpsToolArgs('browser_create_profile', { profileId: badId }),
      ).toThrow();
      expect(compiled.get('browser_delete_profile')!({ profileId: badId })).toBe(false);
      expect(() =>
        validateBrowserOpsToolArgs('browser_delete_profile', { profileId: badId }),
      ).toThrow();
      expect(
        compiled.get('browser_open_with_profile')!({ sessionId: 'sess-1', profileId: badId }),
      ).toBe(false);
      expect(() =>
        validateBrowserOpsToolArgs('browser_open_with_profile', {
          sessionId: 'sess-1',
          profileId: badId,
        }),
      ).toThrow();
    }

    expect(compiled.get('browser_list_profiles')!({ tenantId: '' })).toBe(false);
    expect(() => validateBrowserOpsToolArgs('browser_list_profiles', { tenantId: '' })).toThrow();

    // Unknown extra properties on all 4 profile tools MUST be rejected by BOTH Ajv 8 and Zod 4 (.strict())
    const extraPropCases = [
      ['browser_create_profile', { profileId: 'tenant-ok', extraProp: true }],
      ['browser_list_profiles', { tenantId: 'corp-a', extraProp: true }],
      ['browser_delete_profile', { profileId: 'tenant-ok', extraProp: true }],
      [
        'browser_open_with_profile',
        { sessionId: 'sess-ok', profileId: 'tenant-ok', extraProp: true },
      ],
    ] as const;
    for (const [toolName, payload] of extraPropCases) {
      expect(compiled.get(toolName)!(payload), `Ajv should reject extraProp on ${toolName}`).toBe(
        false,
      );
      expect(
        () => validateBrowserOpsToolArgs(toolName, payload),
        `Zod should reject extraProp on ${toolName}`,
      ).toThrow();
    }

    expect(
      compiled.get('browser_open_with_profile')!({
        sessionId: 'bad space',
        profileId: 'tenant-ok',
      }),
    ).toBe(false);
    expect(() =>
      validateBrowserOpsToolArgs('browser_open_with_profile', {
        sessionId: 'bad space',
        profileId: 'tenant-ok',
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

  it('P1-4 regression: binds full query URL, removes public getConfirmationSecret, persists consumedReceiptStore across restarts, and blocks DNS rebinding', async () => {
    const secret = 'test-p1-4-server-confirmation-secret-32b';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-rcpt-store-'));
    const receiptFile = path.join(tmpDir, 'consumed-receipts.json');

    try {
      // 1. Public getConfirmationSecret() MUST NOT be exposed
      const guardA = new BrowserActionGuard({
        allowedDomains: ['checkout.opcorbit.test', 'rebind.opcorbit.test'],
        confirmationSecret: secret,
        consumedReceiptStore: new FileBackedConsumedReceiptStore(receiptFile),
        dnsLookup: async (hostname) => {
          if (hostname === 'rebind.opcorbit.test') {
            return [
              { address: '93.184.216.34', family: 4 },
              { address: '169.254.169.254', family: 4 },
            ];
          }
          if (hostname === 'checkout.opcorbit.test') {
            return [{ address: '93.184.216.34', family: 4 }];
          }
          return [{ address: '127.0.0.1', family: 4 }];
        },
      });
      expect('getConfirmationSecret' in guardA).toBe(false);

      // 2. Full normalized URL preserves query params (prevents cross-query replay)
      expect(
        normalizeUrlForConfirmation('https://checkout.opcorbit.test/pay?b=2&a=1#frag'),
      ).toBe('https://checkout.opcorbit.test/pay?a=1&b=2');

      const element = {
        tagName: 'button',
        role: 'button',
        type: 'submit',
        accessibleName: 'Pay Now',
        textSnippet: 'Pay Now',
        inForm: true,
        disabled: false,
        visible: true,
        isSensitiveInput: false,
      };

      const receiptForOrder1 = issueHumanConfirmationReceipt(secret, {
        sessionId: 'sess-q1',
        action: 'click',
        targetUrl: 'https://checkout.opcorbit.test/pay?order=1',
        selector: '#pay-btn',
        approvedBy: 'operator-1',
      });

      // Attempting to use ?order=1 receipt on ?order=2 MUST fail closed
      const wrongQueryEval = guardA.evaluateAction({
        sessionId: 'sess-q1',
        action: 'click',
        targetUrl: 'https://checkout.opcorbit.test/pay?order=2',
        selector: '#pay-btn',
        element,
        humanConfirmationReceipt: receiptForOrder1,
      });
      expect(wrongQueryEval.decision).toBe('invalid_receipt');
      expect(wrongQueryEval.reason).toContain('targetUrl mismatch');

      // Matching query succeeds once and persists into FileBackedConsumedReceiptStore
      const okEval = guardA.evaluateAction({
        sessionId: 'sess-q1',
        action: 'click',
        targetUrl: 'https://checkout.opcorbit.test/pay?order=1',
        selector: '#pay-btn',
        element,
        humanConfirmationReceipt: receiptForOrder1,
      });
      expect(okEval.decision).toBe('allow');

      // Brand-new guard reading the same persisted store MUST reject replay after restart
      const guardRestarted = new BrowserActionGuard({
        allowedDomains: ['checkout.opcorbit.test'],
        confirmationSecret: secret,
        consumedReceiptStore: new FileBackedConsumedReceiptStore(receiptFile),
      });
      const replayAfterRestart = guardRestarted.evaluateAction({
        sessionId: 'sess-q1',
        action: 'click',
        targetUrl: 'https://checkout.opcorbit.test/pay?order=1',
        selector: '#pay-btn',
        element,
        humanConfirmationReceipt: receiptForOrder1,
      });
      expect(replayAfterRestart.decision).toBe('invalid_receipt');
      expect(replayAfterRestart.reason).toContain('already been consumed');

      // 3. DNS rebinding check blocks external domain resolving to metadata/loopback/private IP
      const okDns = await guardA.validateUrlWithDns('https://checkout.opcorbit.test/pay');
      expect(okDns.allowed).toBe(true);

      const rebindDns = await guardA.validateUrlWithDns('https://rebind.opcorbit.test/steal');
      expect(rebindDns.allowed).toBe(false);
      expect(rebindDns.reason).toContain('DNS rebinding blocked');

      const loopbackGuard = new BrowserActionGuard({
        allowedDomains: ['loop.opcorbit.test'],
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      });
      const loopbackRebind = await loopbackGuard.validateUrlWithDns('https://loop.opcorbit.test/');
      expect(loopbackRebind.allowed).toBe(false);
      expect(loopbackRebind.reason).toContain('loopback');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P1-04 R3 regression: exported JSON Schemas (Ajv 8), Zod schemas, and BrowserActionGuard stay 100% isomorphic for click/fill/type inputSha256 receipts', () => {
    const Ajv = loadWorkspaceAjv();
    const ajv = new Ajv({ allErrors: true, strict: false });
    const defs = new Map(
      getBrowserOpsToolDefinitions().map((d) => [d.name, d.inputSchema]),
    );
    const validateClickAjv = ajv.compile(
      defs.get('browser_click') as unknown as Record<string, unknown>,
    );
    const validateFillAjv = ajv.compile(
      defs.get('browser_fill') as unknown as Record<string, unknown>,
    );
    const validateTypeAjv = ajv.compile(
      defs.get('browser_type') as unknown as Record<string, unknown>,
    );

    const secret = 'test-ajv-zod-guard-isomorphism-secret';
    const guard = new BrowserActionGuard({
      allowedDomains: ['checkout.opcorbit.test'],
      confirmationSecret: secret,
    });
    const targetUrl = 'https://checkout.opcorbit.test/form';
    const element = {
      tagName: 'button',
      role: 'button',
      type: 'submit',
      accessibleName: 'Submit',
      textSnippet: 'Submit',
      inForm: true,
      disabled: false,
      visible: true,
      isSensitiveInput: false,
    };

    // 1. browser_click WITHOUT inputSha256 passes Ajv -> Zod -> Guard
    const clickReceipt = issueHumanConfirmationReceipt(secret, {
      sessionId: 'sess-ajv-1',
      action: 'click',
      targetUrl,
      selector: '#submit-btn',
      approvedBy: 'op-1',
    });
    const clickArgs = {
      sessionId: 'sess-ajv-1',
      selector: '#submit-btn',
      requireHumanConfirm: true,
      humanConfirmationReceipt: clickReceipt,
    };
    expect(validateClickAjv(clickArgs)).toBe(true);
    expect(() => validateBrowserOpsToolArgs('browser_click', clickArgs)).not.toThrow();
    expect(
      guard.evaluateAction({
        sessionId: 'sess-ajv-1',
        action: 'click',
        targetUrl,
        selector: '#submit-btn',
        element,
        humanConfirmationReceipt: clickReceipt,
      }).decision,
    ).toBe('allow');

    // 2. browser_fill & browser_type WITH inputSha256 pass Ajv -> Zod -> Guard,
    //    while stripping inputSha256 is rejected by BOTH Ajv and Guard, and mutated v2 is rejected by Guard!
    const inputCases = [
      {
        toolName: 'browser_fill' as const,
        action: 'fill' as const,
        ajvFn: validateFillAjv,
        valueKey: 'value' as const,
        v1: '合成中文输入-fill-v1',
        v2: '合成中文输入-fill-v2',
      },
      {
        toolName: 'browser_type' as const,
        action: 'type' as const,
        ajvFn: validateTypeAjv,
        valueKey: 'text' as const,
        v1: '合成中文输入-type-v1',
        v2: '合成中文输入-type-v2',
      },
    ];

    for (const tc of inputCases) {
      const shaV1 = computeInputValueSha256(tc.v1);
      const receipt = issueHumanConfirmationReceipt(secret, {
        sessionId: 'sess-ajv-1',
        action: tc.action,
        targetUrl,
        selector: '#amount-input',
        inputSha256: shaV1,
        approvedBy: 'op-1',
      });

      // Stripping inputSha256 MUST fail Ajv AND fail Guard
      const { inputSha256: _omitted, ...receiptWithoutHash } = receipt;
      const missingHashArgs = {
        sessionId: 'sess-ajv-1',
        selector: '#amount-input',
        [tc.valueKey]: tc.v1,
        requireHumanConfirm: true,
        humanConfirmationReceipt: receiptWithoutHash,
      };
      expect(tc.ajvFn(missingHashArgs)).toBe(false);
      expect(
        guard.evaluateAction({
          sessionId: 'sess-ajv-1',
          action: tc.action,
          targetUrl,
          selector: '#amount-input',
          inputValue: tc.v1,
          requireHumanConfirm: true,
          element,
          humanConfirmationReceipt: receiptWithoutHash,
        }).decision,
      ).toBe('invalid_receipt');

      // Full receipt with inputSha256 passes Ajv + Zod
      const validArgs = {
        sessionId: 'sess-ajv-1',
        selector: '#amount-input',
        [tc.valueKey]: tc.v1,
        requireHumanConfirm: true,
        humanConfirmationReceipt: receipt,
      };
      expect(tc.ajvFn(validArgs)).toBe(true);
      expect(() => validateBrowserOpsToolArgs(tc.toolName, validArgs)).not.toThrow();

      // Mutated input v2 rejected by Guard WITHOUT consuming receipt
      expect(
        guard.evaluateAction({
          sessionId: 'sess-ajv-1',
          action: tc.action,
          targetUrl,
          selector: '#amount-input',
          inputValue: tc.v2,
          requireHumanConfirm: true,
          element,
          humanConfirmationReceipt: receipt,
        }).decision,
      ).toBe('invalid_receipt');

      // Original input v1 succeeds once
      expect(
        guard.evaluateAction({
          sessionId: 'sess-ajv-1',
          action: tc.action,
          targetUrl,
          selector: '#amount-input',
          inputValue: tc.v1,
          requireHumanConfirm: true,
          element,
          humanConfirmationReceipt: receipt,
        }).decision,
      ).toBe('allow');
    }
  });
});
