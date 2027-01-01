/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CDPSession } from 'playwright';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  BROWSER_OPS_TOOL_DEFINITIONS,
  type BrowserOpsDrawerEvent,
  BrowserOpsEngine,
  BrowserActionGuard,
  BrowserOpsEventEmitter,
  type BrowserOpsToolDefinition,
  FileBackedConsumedReceiptStore,
  getBrowserOpsToolDefinitions,
  isSensitiveAttributeName,
  isSensitiveFieldDescriptor,
  issueHumanConfirmationReceipt,
  normalizeUrlForConfirmation,
  REDACTED_VALUE,
  redactSelectorForAudit,
  redactSensitiveText,
  redactSensitiveUrl,
  validateBrowserOpsToolArgs,
} from '../src/index.ts';
import {
  computeInputValueSha256,
  normalizeSelectorForConfirmation,
} from '../src/guard.ts';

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

  it('exports all 15 agent tool JSON schemas and validates arguments via Ajv 8 and Zod 4', () => {
    const defs = getBrowserOpsToolDefinitions();
    expect(defs).toHaveLength(15);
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
      'grabElement',
    ]);

    // Real Ajv 8 compilation of all 15 tools
    const Ajv = loadWorkspaceAjv();
    const ajv = new Ajv({ allErrors: true, strict: false });
    const compiled = new Map(
      defs.map((d) => [d.name, ajv.compile(d.inputSchema as unknown as Record<string, unknown>)]),
    );
    expect(compiled.size).toBe(15);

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

    // NEG-G5: Ajv 8 <-> Zod 4 positive & negative mutual-exclusion isomorphism for browser_grab_element
    const validateGrabAjv = compiled.get('browser_grab_element')!;
    const validGrabInputs = [
      { sessionId: 'sess-grab-1', selector: '#save-btn' },
      {
        sessionId: 'sess-grab-1',
        point: { x: 120, y: 80 },
        includeScreenshot: true,
        includeInlineDataUri: true,
        maxTextLength: 400,
        maxAttributes: 20,
        timeoutMs: 5000,
      },
      { sessionId: 'sess-grab-1', focused: true, includeScreenshot: false },
    ];
    for (const payload of validGrabInputs) {
      expect(validateGrabAjv(payload), `Ajv should accept ${JSON.stringify(payload)}`).toBe(true);
      expect(() => validateBrowserOpsToolArgs('browser_grab_element', payload)).not.toThrow();
    }

    const invalidGrabInputs: unknown[] = [
      { sessionId: 'sess-grab-1' },
      { sessionId: 'sess-grab-1', selector: '#a', point: { x: 10, y: 20 } },
      { sessionId: 'sess-grab-1', focused: false },
      { sessionId: 'sess-grab-1', selector: '#a', focused: false },
      { sessionId: 'sess-grab-1', selector: '#a', focused: true },
      { sessionId: 'sess-grab-1', point: { x: 10, y: 20 }, focused: true },
      { sessionId: 'sess-grab-1', selector: '#ok', extraProp: 1 },
      { sessionId: 'sess-grab-1', point: { x: 10, y: 20, z: 30 } },
      { sessionId: 'sess-grab-1', point: { x: -1, y: 20 } },
      { sessionId: 'sess-grab-1', selector: '' },
    ];
    for (const payload of invalidGrabInputs) {
      expect(validateGrabAjv(payload), `Ajv must reject ${JSON.stringify(payload)}`).toBe(false);
      expect(
        () => validateBrowserOpsToolArgs('browser_grab_element', payload),
        `Zod must reject ${JSON.stringify(payload)}`,
      ).toThrow();
    }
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

  it('PR-3b-1 SSOT: classifies sensitive attributes/fields and redacts URLs, fragments, credentials, cookies, JSON secrets, and inline tokens', () => {
    const guard = new BrowserActionGuard();

    // Sensitive attribute names (positive) vs normal English words (negative false-positive guard)
    for (const attr of [
      'password',
      'data-token',
      'data-secret',
      'data-cookie',
      'x-api-key',
      'set-cookie',
      'authorization',
      'csrf_token',
      'session_id',
      'private_key',
      'otp',
      'cvv',
      'mfaCode',
      'userPin',
      '验证码',
      '动态码',
      '安全码',
      '私钥',
      '令牌',
    ]) {
      expect(isSensitiveAttributeName(attr), `expected sensitive: ${attr}`).toBe(true);
      expect(guard.isSensitiveAttributeName(attr)).toBe(true);
    }
    for (const safe of ['shipping-address', 'spinner', 'opinion', 'project-name', 'tab', 'deploy-notes']) {
      expect(isSensitiveAttributeName(safe), `expected non-sensitive: ${safe}`).toBe(false);
    }

    // Sensitive field descriptors
    expect(isSensitiveFieldDescriptor({ type: 'password' })).toBe(true);
    expect(isSensitiveFieldDescriptor({ autocomplete: 'one-time-code' })).toBe(true);
    expect(isSensitiveFieldDescriptor({ autocomplete: 'section-pay cc-number' })).toBe(true);
    expect(isSensitiveFieldDescriptor({ autocomplete: 'current-password' })).toBe(true);
    expect(isSensitiveFieldDescriptor({ name: 'sms_otp' })).toBe(true);
    expect(isSensitiveFieldDescriptor({ ariaLabel: '短信验证码' })).toBe(true);
    expect(isSensitiveFieldDescriptor({ attributes: { 'data-token': 'opaque' } })).toBe(true);
    expect(
      guard.isSensitiveFieldDescriptor({
        tagName: 'input',
        type: 'text',
        name: 'shippingAddress',
        placeholder: 'Enter street',
      }),
    ).toBe(false);

    // Dynamically assembled synthetic secrets (never literal keys -> gitleaks=0)
    const synthJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'c2lnbmF0dXJlMTIz'].join('.');
    const synthSk = ['sk', 'live', 'synthetic9999abcd'].join('-');
    const synthGhp = ['ghp', 'SyntheticTestToken1234567890'].join('_');
    const synthAkia = ['AKIA', 'SYNTHETICTEST001'].join('');
    const synthBearer = ['tok', 'bearer', 'synthetic', '998877'].join('_');

    // URL redaction: userinfo, query params, hash fragment k=v & hash-router query, non-sensitive preservation, about:blank & fallback
    expect(redactSensitiveUrl('about:blank')).toBe('about:blank');
    expect(
      redactSensitiveUrl(`https://alice:topsecret@portal.opcorbit.test/app?access_token=${synthJwt}&tab=orders`),
    ).toBe(`https://${REDACTED_VALUE}@portal.opcorbit.test/app?access_token=${REDACTED_VALUE}&tab=orders`);
    expect(
      guard.redactSensitiveUrl(`https://portal.opcorbit.test/cb#access_token=${synthJwt}&state=ok`),
    ).toBe(`https://portal.opcorbit.test/cb#access_token=${REDACTED_VALUE}&state=ok`);
    expect(
      redactSensitiveUrl(`https://portal.opcorbit.test/#/oauth?token=${synthBearer}&view=main`),
    ).toBe(`https://portal.opcorbit.test/#/oauth?token=${REDACTED_VALUE}&view=main`);
    expect(redactSensitiveUrl(`/relative/path?api_key=${synthSk}&tab=1`)).toBe(
      `/relative/path?api_key=${REDACTED_VALUE}&tab=1`,
    );

    // Text redaction: extraSecrets (longest-first), URL, Bearer, JWT, prefixes, Cookie, JSON, inline key=value
    const sampleCorpus = [
      `extra=longer-secret-token-xyz and short=longer-secret`,
      `url="https://api.opcorbit.test/v1?api_key=${synthSk}&tab=orders"`,
      `Authorization: Bearer ${synthBearer}`,
      `jwt=${synthJwt}`,
      `keys=${synthSk} ${synthGhp} ${synthAkia}`,
      `Cookie: sessionid=sess9999; access_token=${synthBearer}; theme=light`,
      `{"password": "json-pw-999", "token": "json-tok-888", "user": "alice"}`,
      `otp: 847291 验证码：654321 password=inlinePw99`,
    ].join('\n');

    const redacted = guard.redactSensitiveText(sampleCorpus, ['longer-secret', 'longer-secret-token-xyz']);
    for (const leaked of [
      'longer-secret-token-xyz',
      'longer-secret',
      synthJwt,
      synthSk,
      synthGhp,
      synthAkia,
      synthBearer,
      'sess9999',
      'json-pw-999',
      'json-tok-888',
      '847291',
      '654321',
      'inlinePw99',
    ]) {
      expect(redacted, `must redact ${leaked}`).not.toContain(leaked);
    }
    expect(redacted).toContain('tab=orders');
    expect(redacted).toContain('theme=light');
    expect(redacted).toContain('"user": "alice"');
    expect(redacted).toContain(`Bearer ${REDACTED_VALUE}`);
    expect(redacted).toContain(`"password": "${REDACTED_VALUE}"`);
    // Idempotency check (must not corrupt [REDACTED] into [REDACTED]])
    expect(redactSensitiveText(redacted)).toBe(redacted);
  });

  it('PR-3b-1 Schema: Ajv 8 compiles JsonSchemaProperty const + inputSchema oneOf mutual-exclusion contract', () => {
    const Ajv = loadWorkspaceAjv();
    const ajv = new Ajv({ allErrors: true, strict: false });

    const grabInputSchema: BrowserOpsToolDefinition['inputSchema'] = {
      type: 'object',
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 128, description: 'Session ID.' },
        selector: { type: 'string', minLength: 1, maxLength: 512, description: 'CSS selector.' },
        point: {
          type: 'object',
          description: 'Viewport CSS coordinates.',
          properties: {
            x: { type: 'number', minimum: 0, description: 'X coordinate.' },
            y: { type: 'number', minimum: 0, description: 'Y coordinate.' },
          },
          required: ['x', 'y'],
          additionalProperties: false,
        },
        focused: { type: 'boolean', const: true, description: 'Capture currently focused element.' },
      },
      required: ['sessionId'],
      additionalProperties: false,
      oneOf: [{ required: ['selector'] }, { required: ['point'] }, { required: ['focused'] }],
    };

    const validate = ajv.compile(grabInputSchema as unknown as Record<string, unknown>);
    expect(validate({ sessionId: 's1', selector: '#btn' })).toBe(true);
    expect(validate({ sessionId: 's1', point: { x: 10, y: 20 } })).toBe(true);
    expect(validate({ sessionId: 's1', focused: true })).toBe(true);

    // Must reject missing target, multiple targets, or focused=false
    expect(validate({ sessionId: 's1' })).toBe(false);
    expect(validate({ sessionId: 's1', selector: '#btn', point: { x: 10, y: 20 } })).toBe(false);
    expect(validate({ sessionId: 's1', focused: false })).toBe(false);
    expect(validate({ sessionId: 's1', selector: '#btn', focused: false })).toBe(false);
  });

  it('PR-3b-1 Real Playwright E2E: enforces 7-sink URL/log redaction, autocomplete=one-time-code OTP redaction, and probeCaptcha(captureScreenshot:false) zero-PNG branch', async () => {
    const synthJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJvcGNvcmJpdCJ9', 'c2lnbmF0dXJlNDU2'].join('.');
    const synthApiKey = ['sk', 'live', 'e2e7sink998877'].join('-');
    const synthConsoleSecret = ['ghp', 'E2eConsoleLeakToken987654321'].join('_');
    const otpCode = '847291';

    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (parsed.pathname === '/api/missing') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'missing' }));
        return;
      }
      if (parsed.pathname === '/captcha') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><title>Captcha Check</title></head>
<body>
  <h1>请完成安全验证</h1>
  <div class="cf-turnstile" data-sitekey="demo"></div>
</body>
</html>`);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>7-Sink Redaction App</title></head>
<body>
  <input id="otp" autocomplete="one-time-code" type="text" placeholder="Enter code" />
  <script>
    console.error('Auth failed token=${synthConsoleSecret} at ' + window.location.href);
    fetch('/api/missing?api_key=${synthApiKey}&tab=orders').catch(() => {});
  </script>
</body>
</html>`);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-pr3b1-e2e-'));
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];

    class CaptchaNoShotTestEngine extends BrowserOpsEngine {
      async invokeProbeCaptchaNoShot(sessionId: string) {
        const map = (this as unknown as { sessions: Map<string, unknown> }).sessions;
        const sess = map.get(sessionId);
        if (!sess) throw new Error('session missing');
        return this.probeCaptcha(
          sess as Parameters<BrowserOpsEngine['probeCaptcha']>[0],
          'snapshot',
          'trc_noshot_test',
          Date.now(),
          { captureScreenshot: false },
        );
      }
    }

    const engine = new CaptchaNoShotTestEngine({ artifactDir: tmpDir, headless: true }, events);
    const sessionId = 'sess-pr3b1-sinks';
    const unsubscribe = events.onSession(sessionId, (ev) => capturedEvents.push(ev));

    try {
      // 1. Navigate with sensitive query JWT + non-sensitive tab=orders; page emits sensitive console.error & 404 fetch(?api_key=...)
      const openResult = await engine.openUrl({
        sessionId,
        url: `${baseUrl}/app?access_token=${synthJwt}&tab=orders`,
        waitUntil: 'networkidle',
      });
      expect(openResult.ok).toBe(true);
      if (!openResult.ok) throw new Error('openUrl failed');
      expect(openResult.url).toBe(`${baseUrl}/app?access_token=${REDACTED_VALUE}&tab=orders`);

      const screenshotResult = await engine.screenshotViewport({ sessionId, label: 'sink-check' });
      expect(screenshotResult.ok).toBe(true);
      if (!screenshotResult.ok) throw new Error('screenshot failed');
      expect(screenshotResult.screenshot.url).toBe(
        `${baseUrl}/app?access_token=${REDACTED_VALUE}&tab=orders`,
      );

      // 2. Fill autocomplete="one-time-code" input -> classified sensitive, redacted in fill/snapshot/preview/events
      const fillResult = await engine.fill({
        sessionId,
        selector: '#otp',
        value: otpCode,
      });
      expect(fillResult.ok).toBe(true);
      if (!fillResult.ok) throw new Error('fill failed');
      expect(fillResult.redacted).toBe(true);
      expect(fillResult.loggedValue).toBe(REDACTED_VALUE);

      const snap = await engine.snapshot({ sessionId });
      expect(snap.ok).toBe(true);
      if (!snap.ok) throw new Error('snapshot failed');
      expect(snap.url).toBe(`${baseUrl}/app?access_token=${REDACTED_VALUE}&tab=orders`);
      expect(snap.elements.find((e) => e.selector === '#otp')?.value).toBe(REDACTED_VALUE);

      const preview = await engine.previewState({ sessionId });
      expect(preview.ok).toBe(true);
      if (!preview.ok) throw new Error('preview failed');
      expect(preview.url).toBe(`${baseUrl}/app?access_token=${REDACTED_VALUE}&tab=orders`);
      expect(preview.consoleErrorCount).toBeGreaterThanOrEqual(1);
      expect(preview.pendingNetworkFailureCount).toBeGreaterThanOrEqual(1);

      const serializedAll = JSON.stringify({
        openResult,
        screenshotResult,
        fillResult,
        snap,
        preview,
        capturedEvents,
      });
      expect(serializedAll).not.toContain(synthJwt);
      expect(serializedAll).not.toContain(synthApiKey);
      expect(serializedAll).not.toContain(synthConsoleSecret);
      expect(serializedAll).not.toContain(otpCode);
      expect(serializedAll).toContain(`access_token=${REDACTED_VALUE}&tab=orders`);
      expect(serializedAll).toContain(`api_key=${REDACTED_VALUE}&tab=orders`);

      // 3. probeCaptcha(..., { captureScreenshot: false }) -> preActionScreenshot === null, 0 new PNGs, latestScreenshot untouched
      const sessionArtDir = path.join(tmpDir, sessionId);
      const pngsBefore = fs.readdirSync(sessionArtDir).filter((f) => f.endsWith('.png'));
      const latestBefore = preview.latestScreenshot?.sha256;
      const shotEventsBefore = capturedEvents.filter((e) => e.type === 'screenshot_captured').length;

      const internalSessions = (
        engine as unknown as { sessions: Map<string, { page: { goto: (u: string) => Promise<unknown> } }> }
      ).sessions;
      await internalSessions.get(sessionId)!.page.goto(
        `${baseUrl}/captcha?access_token=${synthJwt}&tab=verify`,
      );

      const captchaNoShot = await engine.invokeProbeCaptchaNoShot(sessionId);
      expect(captchaNoShot).not.toBeNull();
      expect(captchaNoShot?.code).toBe('CAPTCHA_HUMAN_TAKEOVER_REQUIRED');
      expect(captchaNoShot?.preActionScreenshot).toBeNull();
      expect(captchaNoShot?.url).toBe(`${baseUrl}/captcha?access_token=${REDACTED_VALUE}&tab=verify`);

      const pngsAfter = fs.readdirSync(sessionArtDir).filter((f) => f.endsWith('.png'));
      expect(pngsAfter).toEqual(pngsBefore);
      expect(capturedEvents.filter((e) => e.type === 'screenshot_captured').length).toBe(
        shotEventsBefore,
      );
      const captchaEv = capturedEvents.filter((e) => e.type === 'captcha_detected').at(-1);
      expect(captchaEv?.payload.screenshotPath).toBeNull();
      expect(captchaEv?.payload.screenshotSha256).toBeNull();
      expect(captchaEv?.url).toBe(`${baseUrl}/captcha?access_token=${REDACTED_VALUE}&tab=verify`);
      expect(JSON.stringify(captchaEv)).not.toContain(synthJwt);

      const previewAfterCaptcha = await engine.previewState({ sessionId });
      expect(previewAfterCaptcha.ok).toBe(true);
      if (previewAfterCaptcha.ok) {
        expect(previewAfterCaptcha.latestScreenshot?.sha256).toBe(latestBefore);
      }
    } finally {
      unsubscribe();
      await engine.closeAllSessions({ purgeArtifacts: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('PR-3b-1 R1 Regression (Unit): closes JSON escapes/numeric/single-quote, CSS quoted selectors, compound keys, Cookie/Set-Cookie, Basic auth, natural OTP, hash ?, IPv6 URL, and #loginpwd/OTPCode/SMS classification', () => {
    const guard = new BrowserActionGuard();
    const synthJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJvcGNvcmJpdCJ9', 'c2lnbmF0dXJlNzg5'].join('.');
    const synthBasic = Buffer.from(['ops-user', 'BasicPass999'].join(':')).toString('base64');

    // 1. JSON escaped quotes, single quotes, numeric OTP/code/pin (without clobbering HTTP 404 or enum code)
    const jsonEscaped = `{"password": "my\\"superSecret99", "client_secret": "oauthSec99", "id_token": "idTok99", "auth_token": "authTok99", "user": "alice"}`;
    const redEscaped = guard.redactSensitiveText(jsonEscaped);
    expect(redEscaped).toBe(
      `{"password": "${REDACTED_VALUE}", "client_secret": "${REDACTED_VALUE}", "id_token": "${REDACTED_VALUE}", "auth_token": "${REDACTED_VALUE}", "user": "alice"}`,
    );
    expect(JSON.parse(redEscaped)).toEqual({
      password: REDACTED_VALUE,
      client_secret: REDACTED_VALUE,
      id_token: REDACTED_VALUE,
      auth_token: REDACTED_VALUE,
      user: 'alice',
    });

    const singleQuotedObj = `{'password': 'my\\'SingleSecret99', 'user': 'alice'}`;
    expect(guard.redactSensitiveText(singleQuotedObj)).toBe(
      `{'password': '${REDACTED_VALUE}', 'user': 'alice'}`,
    );

    const numericJson = `{"otp": 847291, "code": 123456, "pin": 1234, "cvv": 987, "httpCode": 404, "status": "POLICY_URL_BLOCKED", "codeStr": "OK"}`;
    const redNumeric = guard.redactSensitiveText(numericJson);
    expect(redNumeric).not.toContain('847291');
    expect(redNumeric).not.toContain('123456');
    expect(redNumeric).not.toContain('1234');
    expect(redNumeric).not.toContain('987');
    expect(redNumeric).toContain('"httpCode": 404');
    expect(redNumeric).toContain('"status": "POLICY_URL_BLOCKED"');

    // 2. Quoted CSS attribute selectors, compound keys, Basic/Token auth, Cookie/Set-Cookie, natural OTP
    const synthBtnTok = ['opaque', 'btn', 'tok', '999'].join('-');
    const synthSqTok = ['single', 'quoted', 'tok', '999'].join('-');
    const synthHeaderTok = ['tok', 'header', 'val', '999'].join('_');
    const corpus = [
      `button[data-token="${synthBtnTok}"]`,
      `div[data-token='${synthSqTok}']`,
      'password="myQuotedPass999"',
      'client_secret=myOauthSecret999 db_password=myPgPass999 id_token=myIdTok999 session_id=mySess999',
      `Authorization: Basic ${synthBasic}`,
      `Authorization: Token ${synthHeaderTok}`,
      'Cookie: session=CookieSessValue99; sessionid="QuotedSess999"; theme=light',
      'Set-Cookie: session=SetCookieVal88; Path=/; HttpOnly',
      '您的验证码为 847291，Your OTP is 654321, Your one-time code is 112233',
    ].join('\n');
    const redCorpus = guard.redactSensitiveText(corpus);
    for (const leaked of [
      synthBtnTok,
      synthSqTok,
      'myQuotedPass999',
      'myOauthSecret999',
      'myPgPass999',
      'myIdTok999',
      'mySess999',
      synthBasic,
      synthHeaderTok,
      'CookieSessValue99',
      'QuotedSess999',
      'SetCookieVal88',
      '847291',
      '654321',
      '112233',
    ]) {
      expect(redCorpus, `must redact ${leaked}`).not.toContain(leaked);
    }
    expect(redCorpus).toContain(`button[data-token="${REDACTED_VALUE}"]`);
    expect(redCorpus).toContain(`div[data-token='${REDACTED_VALUE}']`);
    expect(redCorpus).toContain('theme=light');
    expect(guard.redactSensitiveText(redCorpus)).toBe(redCorpus);

    // 3. extraSecrets must NOT corrupt [REDACTED] marker when a secret is a substring of [REDACTED]
    expect(
      redactSensitiveText('password=mySecret9999 and CTED', ['mySecret9999', 'CTED']),
    ).toBe(`password=${REDACTED_VALUE} and ${REDACTED_VALUE}`);

    // 4. OAuth2 hash fragment with '?' after '=', relative/malformed URLs, and IPv6 URLs in text
    expect(
      redactSensitiveUrl(
        `https://portal.opcorbit.test/cb#access_token=${synthJwt}&next=/home?tab=1`,
      ),
    ).toBe(`https://portal.opcorbit.test/cb#access_token=${REDACTED_VALUE}&next=/home?tab=1`);
    expect(
      redactSensitiveUrl('/api/v1?x-api-key=MY_XAPI_999&auth_token=MY_AUTH_999&tab=1'),
    ).toBe(`/api/v1?x-api-key=${REDACTED_VALUE}&auth_token=${REDACTED_VALUE}&tab=1`);
    expect(
      redactSensitiveUrl('https://alice:myTopPass999@bad host/app?token=abc&tab=1'),
    ).toBe(`https://${REDACTED_VALUE}@bad host/app?token=${REDACTED_VALUE}&tab=1`);
    expect(
      redactSensitiveText('Failed at http://alice:myTopPass999@[::1]:8080/app?code=oauthCode999'),
    ).toBe(`Failed at http://${REDACTED_VALUE}@[::1]:8080/app?code=${REDACTED_VALUE}`);

    // 5. Backward-compat sensitive classification (#loginpwd, #paypwd, #cardcvv, #smsotp, all-caps acronyms, SMS input)
    for (const sensitiveName of [
      '#loginpwd',
      '#paypwd',
      '#cardcvv',
      '#smsotp',
      'OTPCode',
      'PINCode',
      'CVVField',
      'MFACode',
      'JWTAuth',
      'userOTPCode',
      'sms',
      'verification_code',
    ]) {
      expect(
        guard.isSensitiveInput({ selector: sensitiveName }),
        `expected sensitive: ${sensitiveName}`,
      ).toBe(true);
    }
    expect(
      isSensitiveFieldDescriptor({
        tagName: 'input',
        type: 'tel',
        id: 'sms',
        name: 'sms',
        placeholder: 'Enter code',
      }),
    ).toBe(true);
    for (const safeName of ['shipping-address', 'spinner', 'opinion', 'project-name', 'items']) {
      expect(isSensitiveAttributeName(safeName), `expected non-sensitive: ${safeName}`).toBe(false);
    }

    // 6. Linear-time ReDoS check on 50,000-char adversarial string
    const adversarial = 'a_'.repeat(25_000);
    const start = Date.now();
    expect(redactSensitiveText(adversarial)).toBe(adversarial);
    expect(Date.now() - start).toBeLessThan(250);
  });

  it('PR-3b-1 R1 Regression (Real Playwright E2E): hash ?, exception scrubbing, CAPTCHA indicators, receipt targetUrl, SMS OTP, knownSensitiveValues echo/FIFO/clear, and snapshot long JWT + contenteditable', async () => {
    const synthJwt = [
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'eyJzdWIiOiJvcGNvcmJpdC10ZW5hbnQtMTIzNDU2Nzg5MCIsImVtYWlsIjoib3BlcmF0b3JAb3Bjb3JiaXQudGVzdCIsInJvbGUiOiJhZG1pbiJ9',
      'c2lnbmF0dXJlLWxvbmd0ZXN0LTk4NzY1NDMyMTAxMjM0NTY3ODkw',
    ].join('.');
    expect(synthJwt.length).toBeGreaterThan(180);
    const synthSelSecret = ['tok', 'selector', 'secret', '998877'].join('_');
    const synthIframeTok = ['tok', 'iframe', 'captcha', '776655'].join('_');
    const confirmationSecret = 'e2e-pr3b1-r1-confirmation-secret-32bytes';

    // Allocate guaranteed-closed port for ERR_CONNECTION_REFUSED exception redaction test
    const eph = net.createServer();
    await new Promise<void>((resolve) => eph.listen(0, '127.0.0.1', () => resolve()));
    const ephAddr = eph.address();
    if (!ephAddr || typeof ephAddr === 'string') throw new Error('Failed to bind closed port');
    const closedPort = ephAddr.port;
    await new Promise<void>((resolve) => eph.close(() => resolve()));

    const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (parsed.pathname === '/slow') {
        const t = setTimeout(() => {
          pendingTimers.delete(t);
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<html><body>late</body></html>');
          }
        }, 3000);
        pendingTimers.add(t);
        return;
      }
      if (parsed.pathname === '/captcha-iframe') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><title>Captcha Iframe</title></head>
<body>
  <iframe src="https://challenges.cloudflare.com/turnstile/v0?token=${synthIframeTok}&sitekey=demo"></iframe>
</body>
</html>`);
        return;
      }
      if (parsed.pathname === '/checkout') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><title>Checkout</title></head>
<body>
  <form id="pay-form">
    <button id="pay-submit-btn" type="submit">Pay &amp; Submit 确认下单</button>
  </form>
  <div id="state">UNPAID</div>
  <script>
    document.getElementById('pay-form').addEventListener('submit', (e) => {
      e.preventDefault();
      document.getElementById('state').textContent = 'PAID_OK';
    });
  </script>
</body>
</html>`);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>R1 Redaction Fixture</title></head>
<body>
  <input id="sms" type="tel" name="sms" placeholder="Enter code" />
  <input id="otp" autocomplete="one-time-code" type="text" />
  <input id="notes" name="notes" type="text" />
  <textarea id="long-notes" name="longNotes"></textarea>
  <div id="secret-token" contenteditable="true">editableSecret999</div>
  <div id="echo-box"></div>
  <script>
    console.error('Cookie: session=CookieSessValue99');
    console.error('Set-Cookie: session=SetCookieVal88');
    document.getElementById('notes').addEventListener('input', (e) => {
      document.getElementById('echo-box').textContent = 'DOM_ECHO:' + e.target.value;
    });
  </script>
</body>
</html>`);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    const port = addr.port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-pr3b1-r1-e2e-'));
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];

    const engine = new BrowserOpsEngine(
      {
        artifactDir: tmpDir,
        headless: true,
        launchArgs: ['--host-resolver-rules=MAP checkout.opcorbit.test 127.0.0.1'],
        policy: {
          allowLocalhost: true,
          allowedDomains: ['checkout.opcorbit.test'],
          confirmationSecret,
          dnsLookup: async (hostname) => {
            if (hostname === 'checkout.opcorbit.test') {
              return [{ address: '93.184.216.34', family: 4 }];
            }
            return [{ address: '127.0.0.1', family: 4 }];
          },
        },
      },
      events,
    );

    const sessionId = 'sess-pr3b1-r1';
    const unsubscribe = events.onSession(sessionId, (ev) => capturedEvents.push(ev));

    try {
      // (1) Hash fragment with '?' after '=' across all sinks
      const hashOpen = await engine.openUrl({
        sessionId,
        url: `${baseUrl}/app#access_token=${synthJwt}&next=/home?tab=1`,
      });
      expect(hashOpen.ok).toBe(true);
      if (!hashOpen.ok) throw new Error('hashOpen failed');
      expect(hashOpen.url).toBe(`${baseUrl}/app#access_token=${REDACTED_VALUE}&next=/home?tab=1`);

      const hashShot = await engine.screenshotViewport({ sessionId, label: 'hash-check' });
      expect(hashShot.ok).toBe(true);
      if (hashShot.ok) {
        expect(hashShot.screenshot.url).toBe(
          `${baseUrl}/app#access_token=${REDACTED_VALUE}&next=/home?tab=1`,
        );
      }

      // (2) <input id="sms" type="tel" name="sms" placeholder="Enter code"> -> full pipeline [REDACTED]
      const smsOtp = '192837';
      const fillSms = await engine.fill({ sessionId, selector: '#sms', value: smsOtp });
      expect(fillSms.ok).toBe(true);
      if (!fillSms.ok) throw new Error('fillSms failed');
      expect(fillSms.redacted).toBe(true);
      expect(fillSms.loggedValue).toBe(REDACTED_VALUE);

      // (3) knownSensitiveValues cross-field echo into non-sensitive #notes -> scrubbed in fill result, metadata, SSE action_completed, & textExcerpt
      const otpSecret = '847291';
      const fillOtp = await engine.fill({ sessionId, selector: '#otp', value: otpSecret });
      expect(fillOtp.ok && fillOtp.redacted).toBe(true);

      const fillEcho = await engine.fill({
        sessionId,
        selector: '#notes',
        value: `echo-${otpSecret}-here`,
      });
      expect(fillEcho.ok).toBe(true);
      if (!fillEcho.ok) throw new Error('fillEcho failed');
      expect(fillEcho.loggedValue).toBe(`echo-${REDACTED_VALUE}-here`);

      // (4) snapshot long JWT (> 180 chars > maxTextLength 120) in <textarea> + sensitive contenteditable
      await engine.fill({
        sessionId,
        selector: '#long-notes',
        value: `prefix ${synthJwt} suffix`,
      });
      const snap = await engine.snapshot({ sessionId, maxTextLength: 120 });
      expect(snap.ok).toBe(true);
      if (!snap.ok) throw new Error('snapshot failed');
      const longNotesEl = snap.elements.find((e) => e.selector === '#long-notes');
      expect(longNotesEl?.value).toBe(`prefix ${REDACTED_VALUE} suffix`);
      const editableEl = snap.elements.find((e) => e.selector === '#secret-token');
      expect(editableEl?.name).toBe(REDACTED_VALUE);
      expect(JSON.stringify(snap)).not.toContain('editableSecret999');
      expect(JSON.stringify(snap)).not.toContain(synthJwt.slice(0, 32));
      expect(JSON.stringify(snap)).not.toContain(smsOtp);
      expect(JSON.stringify(snap)).not.toContain(otpSecret);

      // (5) Playwright exceptions: click sensitive selector timeout + openUrl timeout + connection refused -> preserve TimeoutError & 0 plaintext
      let caughtSelErr: Error | null = null;
      try {
        await engine.click({
          sessionId,
          selector: `div[data-token="${synthSelSecret}"]`,
          timeoutMs: 150,
        });
      } catch (err) {
        caughtSelErr = err as Error;
      }
      expect(caughtSelErr).not.toBeNull();
      expect(caughtSelErr?.name).toBe('TimeoutError');
      expect(caughtSelErr?.message).toMatch(/Timeout/i);
      expect(caughtSelErr?.message).not.toContain(synthSelSecret);
      expect(caughtSelErr?.stack ?? '').not.toContain(synthSelSecret);

      const errSessionId = 'sess-pr3b1-r1-err';
      let caughtSlowErr: Error | null = null;
      try {
        await engine.openUrl({
          sessionId: errSessionId,
          url: `${baseUrl}/slow?access_token=${synthJwt}`,
          timeoutMs: 150,
        });
      } catch (err) {
        caughtSlowErr = err as Error;
      }
      expect(caughtSlowErr).not.toBeNull();
      expect(caughtSlowErr?.name).toBe('TimeoutError');
      expect(caughtSlowErr?.message).toMatch(/Timeout/i);
      expect(caughtSlowErr?.message).not.toContain(synthJwt);
      expect(caughtSlowErr?.stack ?? '').not.toContain(synthJwt);

      let caughtRefusedErr: Error | null = null;
      try {
        await engine.openUrl({
          sessionId: errSessionId,
          url: `http://127.0.0.1:${closedPort}/fail?access_token=${synthJwt}`,
          timeoutMs: 2000,
        });
      } catch (err) {
        caughtRefusedErr = err as Error;
      }
      expect(caughtRefusedErr).not.toBeNull();
      expect(caughtRefusedErr?.message).not.toContain(synthJwt);
      await engine.closeSession({ sessionId: errSessionId, purgeArtifacts: true });

      // (6) probeCaptcha default (captureScreenshot: true) -> indicators & preActionScreenshot.url & result.url all redacted
      const captchaRes = await engine.openUrl({
        sessionId,
        url: `${baseUrl}/captcha-iframe?access_token=${synthJwt}&tab=verify`,
      });
      expect(captchaRes.ok).toBe(false);
      if (captchaRes.ok || captchaRes.code !== 'CAPTCHA_HUMAN_TAKEOVER_REQUIRED') {
        throw new Error(`Expected CAPTCHA_HUMAN_TAKEOVER_REQUIRED, got ${JSON.stringify(captchaRes)}`);
      }
      expect(captchaRes.url).toBe(`${baseUrl}/captcha-iframe?access_token=${REDACTED_VALUE}&tab=verify`);
      expect(captchaRes.preActionScreenshot).not.toBeNull();
      expect(captchaRes.preActionScreenshot?.url).toBe(
        `${baseUrl}/captcha-iframe?access_token=${REDACTED_VALUE}&tab=verify`,
      );
      expect(JSON.stringify(captchaRes.indicators)).not.toContain(synthIframeTok);
      expect(JSON.stringify(captchaRes.indicators)).toContain(`token=${REDACTED_VALUE}`);

      // (7) NEEDS_HUMAN_CONFIRMATION & INVALID_CONFIRMATION_RECEIPT redact targetUrl while keeping HMAC verification working
      const checkoutOpen = await engine.openUrl({
        sessionId,
        url: `http://checkout.opcorbit.test:${port}/checkout?access_token=${synthJwt}&order=1`,
      });
      expect(checkoutOpen.ok).toBe(true);

      const needsConfirm = await engine.click({
        sessionId,
        selector: '#pay-submit-btn',
      });
      expect(needsConfirm.ok).toBe(false);
      if (needsConfirm.ok || needsConfirm.code !== 'NEEDS_HUMAN_CONFIRMATION') {
        throw new Error(`Expected NEEDS_HUMAN_CONFIRMATION, got ${JSON.stringify(needsConfirm)}`);
      }
      expect(needsConfirm.targetUrl).toBe(
        `http://checkout.opcorbit.test:${port}/checkout?access_token=${REDACTED_VALUE}&order=1`,
      );
      expect(JSON.stringify(needsConfirm)).not.toContain(synthJwt);

      // Invalid receipt -> INVALID_CONFIRMATION_RECEIPT.targetUrl redacted
      const validReceipt = issueHumanConfirmationReceipt(confirmationSecret, {
        sessionId,
        action: 'click',
        targetUrl: needsConfirm.requiredConfirmationPayload.targetUrl,
        selector: needsConfirm.requiredConfirmationPayload.selector,
        approvedBy: 'operator-r1',
      });
      const badReceiptRes = await engine.click({
        sessionId,
        selector: '#pay-submit-btn',
        humanConfirmationReceipt: { ...validReceipt, signature: '0'.repeat(64) },
      });
      expect(badReceiptRes.ok).toBe(false);
      if (badReceiptRes.ok || badReceiptRes.code !== 'INVALID_CONFIRMATION_RECEIPT') {
        throw new Error(`Expected INVALID_CONFIRMATION_RECEIPT, got ${JSON.stringify(badReceiptRes)}`);
      }
      expect(badReceiptRes.targetUrl).not.toContain(synthJwt);
      expect(badReceiptRes.targetUrl).toContain(`access_token=${REDACTED_VALUE}&order=1`);

      // Valid receipt signed from requiredConfirmationPayload.targetUrl succeeds
      const okConfirmed = await engine.click({
        sessionId,
        selector: '#pay-submit-btn',
        humanConfirmationReceipt: validReceipt,
      });
      expect(okConfirmed.ok).toBe(true);

      // (8) Assert zero plaintext across previewState & all captured SSE events
      const preview = await engine.previewState({ sessionId });
      expect(preview.ok).toBe(true);
      const allSerialized = JSON.stringify({
        hashOpen,
        hashShot,
        fillSms,
        fillEcho,
        snap,
        captchaRes,
        needsConfirm,
        badReceiptRes,
        preview,
        capturedEvents,
      });
      for (const secret of [
        synthJwt,
        synthSelSecret,
        synthIframeTok,
        smsOtp,
        otpSecret,
        'CookieSessValue99',
        'SetCookieVal88',
        'editableSecret999',
      ]) {
        expect(allSerialized, `must never leak ${secret}`).not.toContain(secret);
      }

      // (9) Verify knownSensitiveValues FIFO-64 bound & closeSession zeroing
      const internalSess = (
        engine as unknown as {
          sessions: Map<string, { knownSensitiveValues: string[] }>;
        }
      ).sessions.get(sessionId)!;
      await engine.openUrl({ sessionId, url: `${baseUrl}/app` });
      for (let i = 0; i < 66; i += 1) {
        await engine.fill({
          sessionId,
          selector: '#otp',
          value: `fifo-secret-${String(i).padStart(3, '0')}`,
        });
      }
      expect(internalSess.knownSensitiveValues.length).toBe(64);
      expect(internalSess.knownSensitiveValues).not.toContain('fifo-secret-000');
      expect(internalSess.knownSensitiveValues).not.toContain('fifo-secret-001');
      expect(internalSess.knownSensitiveValues).toContain('fifo-secret-065');

      await engine.closeSession({ sessionId, purgeArtifacts: true });
      expect(internalSess.knownSensitiveValues.length).toBe(0);
    } finally {
      unsubscribe();
      for (const t of pendingTimers) clearTimeout(t);
      pendingTimers.clear();
      await engine.closeAllSessions({ purgeArtifacts: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('PR-3b-1 R2 Regression (Unit): keyed HMAC URL/selector confirmation binding, escaped-quote redaction, protocol-relative userinfo, and linear-time ReDoS safety', () => {
    const secret = 'unit-pr3b1-r2-confirmation-secret-32bytes';
    const guard = new BrowserActionGuard({
      allowedDomains: ['checkout.opcorbit.test'],
      confirmationSecret: secret,
    });
    const jwtA = [
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'eyJzdWIiOiJ1c2VyLWEtMDAxIn0',
      'c2lnbmF0dXJlX2FfdGVzdF8wMDE',
    ].join('.');
    const jwtB = [
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'eyJzdWIiOiJ1c2VyLWItMDAyIn0',
      'c2lnbmF0dXJlX2JfdGVzdF8wMDI',
    ].join('.');

    // 1. Keyed HMAC URL confirmation tags: zero plaintext, idempotent, anti-replay across ?code, ?access_token, userinfo, and #hash
    const urlA = `https://checkout.opcorbit.test/delete?code=ORD-100&access_token=${jwtA}&order=1`;
    const urlDiffCode = `https://checkout.opcorbit.test/delete?code=ORD-200&access_token=${jwtA}&order=1`;
    const urlDiffTok = `https://checkout.opcorbit.test/delete?code=ORD-100&access_token=${jwtB}&order=1`;

    const formattedA = guard.formatConfirmationTargetUrl(urlA);
    expect(formattedA).not.toContain('ORD-100');
    expect(formattedA).not.toContain(jwtA);
    expect(formattedA).toMatch(/access_token=\[REDACTED:[0-9a-f]{16}\]/);
    expect(formattedA).toMatch(/code=\[REDACTED:[0-9a-f]{16}\]/);
    expect(formattedA).toContain('&order=1');
    // Idempotency: re-normalizing already-tagged URL yields byte-for-byte identical output
    expect(normalizeUrlForConfirmation(formattedA, secret)).toBe(formattedA);
    expect(normalizeUrlForConfirmation(urlA, secret)).toBe(formattedA);
    expect(guard.formatConfirmationTargetUrl(urlDiffCode)).not.toBe(formattedA);
    expect(guard.formatConfirmationTargetUrl(urlDiffTok)).not.toBe(formattedA);

    // Userinfo keyed tags distinguish distinct credentials & remain idempotent
    const userUrlA = 'https://alice:passAlpha99@checkout.opcorbit.test/pay?order=1';
    const userUrlB = 'https://bob:passBeta99@checkout.opcorbit.test/pay?order=1';
    const normUserA = normalizeUrlForConfirmation(userUrlA, secret);
    const normUserB = normalizeUrlForConfirmation(userUrlB, secret);
    expect(normUserA).toMatch(/^https:\/\/\[REDACTED:[0-9a-f]{16}\]@checkout\.opcorbit\.test\/pay\?order=1$/);
    expect(normUserA).not.toBe(normUserB);
    expect(normalizeUrlForConfirmation(normUserA, secret)).toBe(normUserA);

    // Hash fragment with sensitive params binds keyed tag & stays idempotent, while plain #frag is stripped
    const hashUrlA = `https://checkout.opcorbit.test/app#access_token=${jwtA}&tab=1`;
    const hashUrlB = `https://checkout.opcorbit.test/app#access_token=${jwtB}&tab=1`;
    const normHashA = normalizeUrlForConfirmation(hashUrlA, secret);
    const normHashB = normalizeUrlForConfirmation(hashUrlB, secret);
    expect(normHashA).toMatch(/#access_token=\[REDACTED:[0-9a-f]{16}\]&tab=1$/);
    expect(normHashA).not.toBe(normHashB);
    expect(normalizeUrlForConfirmation(normHashA, secret)).toBe(normHashA);
    expect(normalizeUrlForConfirmation('https://checkout.opcorbit.test/pay?b=2&a=1#frag', secret)).toBe(
      'https://checkout.opcorbit.test/pay?a=1&b=2',
    );

    const submitElement = {
      tagName: 'button',
      role: 'button',
      type: 'submit',
      accessibleName: 'Delete',
      textSnippet: 'Delete',
      inForm: true,
      disabled: false,
      visible: true,
      isSensitiveInput: false,
    };
    const rcptFromFormatted = issueHumanConfirmationReceipt(secret, {
      sessionId: 'sess-r2-u1',
      action: 'click',
      targetUrl: formattedA,
      selector: '#del-btn',
      approvedBy: 'op-r2',
    });
    const rcptFromRaw = issueHumanConfirmationReceipt(secret, {
      sessionId: 'sess-r2-u1',
      action: 'click',
      targetUrl: urlA,
      selector: '#del-btn',
      approvedBy: 'op-r2',
    });
    expect(rcptFromFormatted.targetUrl).toBe(formattedA);
    expect(rcptFromRaw.targetUrl).toBe(formattedA);

    // Cross-query replay MUST fail closed
    expect(
      guard.evaluateAction({
        sessionId: 'sess-r2-u1',
        action: 'click',
        targetUrl: urlDiffCode,
        selector: '#del-btn',
        element: submitElement,
        humanConfirmationReceipt: rcptFromFormatted,
      }).decision,
    ).toBe('invalid_receipt');
    expect(
      guard.evaluateAction({
        sessionId: 'sess-r2-u1',
        action: 'click',
        targetUrl: urlDiffTok,
        selector: '#del-btn',
        element: submitElement,
        humanConfirmationReceipt: rcptFromFormatted,
      }).decision,
    ).toBe('invalid_receipt');
    // Unkeyed display URL receipt MUST NOT verify against real secret URL
    const unkeyedDisplayRcpt = issueHumanConfirmationReceipt(secret, {
      sessionId: 'sess-r2-u1',
      action: 'click',
      targetUrl: redactSensitiveUrl(urlA),
      selector: '#del-btn',
      approvedBy: 'op-r2',
    });
    expect(
      guard.evaluateAction({
        sessionId: 'sess-r2-u1',
        action: 'click',
        targetUrl: urlA,
        selector: '#del-btn',
        element: submitElement,
        humanConfirmationReceipt: unkeyedDisplayRcpt,
      }).decision,
    ).toBe('invalid_receipt');
    // Exact URL succeeds
    expect(
      guard.evaluateAction({
        sessionId: 'sess-r2-u1',
        action: 'click',
        targetUrl: urlA,
        selector: '#del-btn',
        element: submitElement,
        humanConfirmationReceipt: rcptFromFormatted,
      }).decision,
    ).toBe('allow');

    // 2. Keyed selector confirmation normalization: ordinary selector untouched, sensitive selector tagged & anti-collision
    expect(normalizeSelectorForConfirmation('#pay-submit-btn', secret)).toBe('#pay-submit-btn');
    const selSecA = ['btn', 'secret', 'alpha', '111'].join('_');
    const selSecB = ['btn', 'secret', 'beta', '222'].join('_');
    const selA = `button[data-token="${selSecA}"]`;
    const selB = `button[data-token="${selSecB}"]`;
    const fmtSelA = guard.formatConfirmationSelector(selA);
    const fmtSelB = guard.formatConfirmationSelector(selB);
    expect(fmtSelA).toMatch(/^button\[data-token="\[REDACTED:[0-9a-f]{16}\]"\]$/);
    expect(fmtSelA).not.toContain(selSecA);
    expect(fmtSelA).not.toBe(fmtSelB);
    expect(normalizeSelectorForConfirmation(fmtSelA, secret)).toBe(fmtSelA);

    // 3. Backslash-escaped quotes (\'...' and \"...\") in Playwright call logs, Cookie, Set-Cookie
    const sqSecret = ['single', 'quote', 'secret', '7766'].join('_');
    const dqSecret = ['double', 'quote', 'secret', '8877'].join('_');
    const pwLog = [
      `waiting for locator('div[data-token=\\'${sqSecret}\\']').first()`,
      `waiting for locator("div[data-secret=\\"${dqSecret}\\"]").first()`,
      `Cookie: session=\\'${sqSecret}\\'; theme=light`,
      `Set-Cookie: sid=\\"${dqSecret}\\"; HttpOnly`,
    ].join('\n');
    const redPwLog = redactSensitiveText(pwLog);
    expect(redPwLog).not.toContain(sqSecret);
    expect(redPwLog).not.toContain(dqSecret);
    expect(redPwLog).toContain(`data-token=\\'${REDACTED_VALUE}\\'`);
    expect(redPwLog).toContain(`data-secret=\\"${REDACTED_VALUE}\\"`);
    expect(redPwLog).toContain(`session=\\'${REDACTED_VALUE}\\'`);
    expect(redPwLog).toContain(`sid=\\"${REDACTED_VALUE}\\"`);
    expect(redPwLog).toContain('theme=light');
    expect(redactSensitiveText(redPwLog)).toBe(redPwLog);

    // 4. Protocol-relative URL userinfo redaction (PR3B1-R2-N04)
    expect(redactSensitiveUrl('//alice:topPass99@portal.opcorbit.test/app?token=abc&tab=1')).toBe(
      `//${REDACTED_VALUE}@portal.opcorbit.test/app?token=${REDACTED_VALUE}&tab=1`,
    );

    // 5. Linear-time ReDoS check on 50,000-char adversarial backslash/quote/bracket inputs
    const redosInputs = [
      `data-token=\\'${'a\\'.repeat(25_000)}`,
      `data-token=\\"${'b\\'.repeat(25_000)}`,
      `http://host/${'[0'.repeat(25_000)}`,
      `http://host/${'[REDACTED:'.repeat(5_000)}`,
    ];
    const t0 = Date.now();
    for (const adv of redosInputs) {
      redactSensitiveText(adv);
    }
    expect(Date.now() - t0).toBeLessThan(250);
  });

  it('PR-3b-1 R2 Regression (Real Playwright E2E): HMAC cross-query & cross-selector anti-replay, single-quote selector timeout, sensitive contenteditable descendants & 3-char PIN, and hostile probeCaptcha evaluate error redaction', async () => {
    const confirmationSecret = 'e2e-pr3b1-r2-confirmation-secret-32bytes';
    const jwtA = [
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'eyJzdWIiOiJyMi1lMmUtdXNlci1hIn0',
      'c2lnbmF0dXJlX3IyX2UyZV9hMDAx',
    ].join('.');
    const jwtB = [
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'eyJzdWIiOiJyMi1lMmUtdXNlci1iIn0',
      'c2lnbmF0dXJlX3IyX2UyZV9iMDAy',
    ].join('.');
    const sqSecret = ['single', 'quote', 'secret', '7766'].join('_');
    const btnSecretA = ['btn', 'secret', 'alpha', '101'].join('_');
    const btnSecretB = ['btn', 'secret', 'beta', '202'].join('_');
    const inputSelSecret = ['input', 'sel', 'secret', '303'].join('_');
    const nestedHrefTok = ['nested', 'href', 'tok', '404'].join('_');
    const longJwtBtn = [
      `eyJ${'A'.repeat(700)}`,
      'eyJzdWIiOiJsb25nLWp3dC1idG4ifQ',
      'c2lnbmF0dXJlX2xvbmdfand0X2J0bg',
    ].join('.');

    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (parsed.pathname === '/checkout') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><title>R2 Checkout</title></head>
<body>
  <form id="pay-form">
    <button id="pay-submit-btn" type="submit">Pay 确认下单</button>
    <button id="pay-tok-a" type="submit" data-token="${btnSecretA}">确认下单 A</button>
    <button id="pay-tok-b" type="submit" data-token="${btnSecretB}">确认下单 B</button>
    <input id="note-tok" type="text" data-token="${inputSelSecret}" />
  </form>
  <div id="state">UNPAID</div>
  <script>
    document.getElementById('pay-form').addEventListener('submit', (e) => {
      e.preventDefault();
      document.getElementById('state').textContent = 'PAID_CONFIRMED';
    });
  </script>
</body>
</html>`);
        return;
      }
      if (parsed.pathname === '/editable-nested') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><title>R2 Editable Nested</title></head>
<body>
  <p id="public-note">Public greeting visible</p>
  <div id="secret-token" contenteditable="true">918 <a id="nested-ce-link" href="http://127.0.0.1/x?token=${nestedHrefTok}">PIN 918</a> <button id="nested-ce-btn">Copy 918</button></div>
  <div id="public-editor" contenteditable="true">Public editor notes</div>
  <button id="long-jwt-btn">Prefix ${longJwtBtn} Suffix</button>
</body>
</html>`);
        return;
      }
      if (parsed.pathname === '/hostile-eval') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><title>Hostile Evaluate</title></head>
<body>
  <button id="go">Go</button>
  <script>
    Object.defineProperty(document.body, 'innerText', {
      configurable: true,
      get() {
        throw new Error('hostile innerText at ' + window.location.href);
      }
    });
  </script>
</body>
</html>`);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><p>ok</p></body></html>');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    const port = addr.port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const checkoutBase = `http://checkout.opcorbit.test:${port}/checkout`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-pr3b1-r2-e2e-'));

    const engine = new BrowserOpsEngine({
      artifactDir: tmpDir,
      headless: true,
      launchArgs: ['--host-resolver-rules=MAP checkout.opcorbit.test 127.0.0.1'],
      policy: {
        allowLocalhost: true,
        allowedDomains: ['checkout.opcorbit.test'],
        confirmationSecret,
        dnsLookup: async (hostname) => {
          if (hostname === 'checkout.opcorbit.test') {
            return [{ address: '93.184.216.34', family: 4 }];
          }
          return [{ address: '127.0.0.1', family: 4 }];
        },
      },
    });

    const sessionId = 'sess-pr3b1-r2';
    try {
      // 1. HMAC cross-query anti-replay on ?code=ORD-100 vs ORD-200 and ?access_token=jwtA vs jwtB
      const openOrd100 = await engine.openUrl({
        sessionId,
        url: `${checkoutBase}?code=ORD-100&access_token=${jwtA}&order=1`,
      });
      expect(openOrd100.ok).toBe(true);

      const needConfirmOrd100 = await engine.click({
        sessionId,
        selector: '#pay-submit-btn',
      });
      expect(needConfirmOrd100.ok).toBe(false);
      if (needConfirmOrd100.ok || needConfirmOrd100.code !== 'NEEDS_HUMAN_CONFIRMATION') {
        throw new Error(`Expected NEEDS_HUMAN_CONFIRMATION, got ${JSON.stringify(needConfirmOrd100)}`);
      }
      expect(needConfirmOrd100.targetUrl).toBe(
        `${checkoutBase}?code=${REDACTED_VALUE}&access_token=${REDACTED_VALUE}&order=1`,
      );
      expect(needConfirmOrd100.requiredConfirmationPayload.targetUrl).toMatch(
        /access_token=\[REDACTED:[0-9a-f]{16}\]&code=\[REDACTED:[0-9a-f]{16}\]&order=1$/,
      );
      expect(JSON.stringify(needConfirmOrd100)).not.toContain(jwtA);
      expect(JSON.stringify(needConfirmOrd100)).not.toContain('ORD-100');

      const receiptOrd100 = issueHumanConfirmationReceipt(confirmationSecret, {
        sessionId,
        action: 'click',
        targetUrl: needConfirmOrd100.requiredConfirmationPayload.targetUrl,
        selector: needConfirmOrd100.requiredConfirmationPayload.selector,
        approvedBy: 'operator-r2',
      });

      // Navigate to different ?code=ORD-200 -> receipt MUST be rejected
      await engine.openUrl({
        sessionId,
        url: `${checkoutBase}?code=ORD-200&access_token=${jwtA}&order=1`,
      });
      const replayDiffCode = await engine.click({
        sessionId,
        selector: '#pay-submit-btn',
        humanConfirmationReceipt: receiptOrd100,
      });
      expect(replayDiffCode.ok).toBe(false);
      if (replayDiffCode.ok || replayDiffCode.code !== 'INVALID_CONFIRMATION_RECEIPT') {
        throw new Error(`Expected INVALID_CONFIRMATION_RECEIPT on ORD-200, got ${JSON.stringify(replayDiffCode)}`);
      }

      // Navigate to different ?access_token=jwtB -> receipt MUST be rejected
      await engine.openUrl({
        sessionId,
        url: `${checkoutBase}?code=ORD-100&access_token=${jwtB}&order=1`,
      });
      const replayDiffTok = await engine.click({
        sessionId,
        selector: '#pay-submit-btn',
        humanConfirmationReceipt: receiptOrd100,
      });
      expect(replayDiffTok.ok).toBe(false);
      if (replayDiffTok.ok || replayDiffTok.code !== 'INVALID_CONFIRMATION_RECEIPT') {
        throw new Error(`Expected INVALID_CONFIRMATION_RECEIPT on jwtB, got ${JSON.stringify(replayDiffTok)}`);
      }

      // Navigate back to original ?code=ORD-100&access_token=jwtA -> receipt succeeds
      await engine.openUrl({
        sessionId,
        url: `${checkoutBase}?code=ORD-100&access_token=${jwtA}&order=1`,
      });
      const okOrd100 = await engine.click({
        sessionId,
        selector: '#pay-submit-btn',
        humanConfirmationReceipt: receiptOrd100,
      });
      expect(okOrd100.ok).toBe(true);

      // 2. requiredConfirmationPayload.selector keyed redaction & cross-selector anti-collision
      const selConfirmA = await engine.click({
        sessionId,
        selector: `button[data-token="${btnSecretA}"]`,
      });
      expect(selConfirmA.ok).toBe(false);
      if (selConfirmA.ok || selConfirmA.code !== 'NEEDS_HUMAN_CONFIRMATION') {
        throw new Error(`Expected NEEDS_HUMAN_CONFIRMATION for btn A, got ${JSON.stringify(selConfirmA)}`);
      }
      expect(selConfirmA.selector).toBe(`button[data-token="${REDACTED_VALUE}"]`);
      expect(selConfirmA.requiredConfirmationPayload.selector).toMatch(
        /^button\[data-token="\[REDACTED:[0-9a-f]{16}\]"\]$/,
      );
      expect(JSON.stringify(selConfirmA)).not.toContain(btnSecretA);

      const receiptSelA = issueHumanConfirmationReceipt(confirmationSecret, {
        sessionId,
        action: 'click',
        targetUrl: selConfirmA.requiredConfirmationPayload.targetUrl,
        selector: selConfirmA.requiredConfirmationPayload.selector,
        approvedBy: 'operator-r2',
      });
      // Attempting to use btnSecretA receipt on btnSecretB MUST fail closed
      const selMismatch = await engine.click({
        sessionId,
        selector: `button[data-token="${btnSecretB}"]`,
        humanConfirmationReceipt: receiptSelA,
      });
      expect(selMismatch.ok).toBe(false);
      if (selMismatch.ok || selMismatch.code !== 'INVALID_CONFIRMATION_RECEIPT') {
        throw new Error(`Expected INVALID_CONFIRMATION_RECEIPT on btn B, got ${JSON.stringify(selMismatch)}`);
      }
      // Using receipt on matching btnSecretA succeeds
      const selMatchOk = await engine.click({
        sessionId,
        selector: `button[data-token="${btnSecretA}"]`,
        humanConfirmationReceipt: receiptSelA,
      });
      expect(selMatchOk.ok).toBe(true);

      // Also verify fill & type requiredConfirmationPayload.selector redaction
      const fillConfirm = await engine.fill({
        sessionId,
        selector: `input[data-token="${inputSelSecret}"]`,
        value: 'order-note',
        requireHumanConfirm: true,
      });
      expect(fillConfirm.ok).toBe(false);
      if (fillConfirm.ok || fillConfirm.code !== 'NEEDS_HUMAN_CONFIRMATION') {
        throw new Error('Expected fill NEEDS_HUMAN_CONFIRMATION');
      }
      expect(fillConfirm.requiredConfirmationPayload.selector).toMatch(
        /^input\[data-token="\[REDACTED:[0-9a-f]{16}\]"\]$/,
      );
      expect(JSON.stringify(fillConfirm)).not.toContain(inputSelSecret);

      const typeConfirm = await engine.type({
        sessionId,
        selector: `input[data-token="${inputSelSecret}"]`,
        text: 'typed-note',
        requireHumanConfirm: true,
      });
      expect(typeConfirm.ok).toBe(false);
      if (typeConfirm.ok || typeConfirm.code !== 'NEEDS_HUMAN_CONFIRMATION') {
        throw new Error('Expected type NEEDS_HUMAN_CONFIRMATION');
      }
      expect(typeConfirm.requiredConfirmationPayload.selector).toMatch(
        /^input\[data-token="\[REDACTED:[0-9a-f]{16}\]"\]$/,
      );
      expect(JSON.stringify(typeConfirm)).not.toContain(inputSelSecret);

      // 3. Single-quote attribute selector timeout on BOTH click & waitFor -> TimeoutError with 0 plaintext
      let clickSqErr: Error | null = null;
      try {
        await engine.click({
          sessionId,
          selector: `div[data-token='${sqSecret}']`,
          timeoutMs: 120,
        });
      } catch (err) {
        clickSqErr = err as Error;
      }
      expect(clickSqErr).not.toBeNull();
      expect(clickSqErr?.name).toBe('TimeoutError');
      expect(clickSqErr?.message).not.toContain(sqSecret);
      expect(clickSqErr?.stack ?? '').not.toContain(sqSecret);

      let waitSqErr: Error | null = null;
      try {
        await engine.waitFor({
          sessionId,
          selector: `span[data-secret='${sqSecret}']`,
          timeoutMs: 120,
        });
      } catch (err) {
        waitSqErr = err as Error;
      }
      expect(waitSqErr).not.toBeNull();
      expect(waitSqErr?.name).toBe('TimeoutError');
      expect(waitSqErr?.message).not.toContain(sqSecret);
      expect(waitSqErr?.stack ?? '').not.toContain(sqSecret);

      // 4. Sensitive contenteditable with nested <a> / <button> descendants, 3-char PIN (918), & >700-char JWT button name
      const openEditable = await engine.openUrl({
        sessionId,
        url: `${baseUrl}/editable-nested`,
      });
      expect(openEditable.ok).toBe(true);

      const snapEditable = await engine.snapshot({ sessionId, maxTextLength: 120 });
      expect(snapEditable.ok).toBe(true);
      if (!snapEditable.ok) throw new Error('snapshot failed');

      const ceRoot = snapEditable.elements.find((e) => e.selector === '#secret-token');
      const ceLink = snapEditable.elements.find((e) => e.selector === '#nested-ce-link');
      const ceBtn = snapEditable.elements.find((e) => e.selector === '#nested-ce-btn');
      const pubEditor = snapEditable.elements.find((e) => e.selector === '#public-editor');
      const longJwtEl = snapEditable.elements.find((e) => e.selector === '#long-jwt-btn');

      expect(ceRoot?.name).toBe(REDACTED_VALUE);
      expect(ceRoot?.value).toBe(REDACTED_VALUE);
      expect(ceLink?.name).toBe(REDACTED_VALUE);
      expect(ceLink?.value).toBe(REDACTED_VALUE);
      expect(ceBtn?.name).toBe(REDACTED_VALUE);
      expect(ceBtn?.value).toBe(REDACTED_VALUE);
      expect(pubEditor?.name).toBe('Public editor notes');
      expect(longJwtEl?.name).toBe(`Prefix ${REDACTED_VALUE} Suffix`);
      expect(snapEditable.textExcerpt).toContain('Public greeting visible');
      expect(snapEditable.textExcerpt).toContain('Public editor notes');
      expect(snapEditable.textExcerpt).toContain(REDACTED_VALUE);

      const snapJson = JSON.stringify(snapEditable);
      expect(snapJson).not.toContain('918');
      expect(snapJson).not.toContain(nestedHrefTok);
      expect(snapJson).not.toContain(longJwtBtn.slice(0, 32));

      // 5. probeCaptcha page.evaluate exception carrying sensitive URL (openUrl, snapshot, click) -> 0 plaintext
      let openHostileErr: Error | null = null;
      try {
        await engine.openUrl({
          sessionId,
          url: `${baseUrl}/hostile-eval?access_token=${jwtA}`,
        });
      } catch (err) {
        openHostileErr = err as Error;
      }
      expect(openHostileErr).not.toBeNull();
      expect(openHostileErr?.message).toContain(`access_token=${REDACTED_VALUE}`);
      expect(openHostileErr?.message).not.toContain(jwtA);
      expect(openHostileErr?.stack ?? '').not.toContain(jwtA);

      let snapHostileErr: Error | null = null;
      try {
        await engine.snapshot({ sessionId });
      } catch (err) {
        snapHostileErr = err as Error;
      }
      expect(snapHostileErr).not.toBeNull();
      expect(snapHostileErr?.message).toContain(`access_token=${REDACTED_VALUE}`);
      expect(snapHostileErr?.message).not.toContain(jwtA);
      expect(snapHostileErr?.stack ?? '').not.toContain(jwtA);

      let clickHostileErr: Error | null = null;
      try {
        await engine.click({ sessionId, selector: '#go' });
      } catch (err) {
        clickHostileErr = err as Error;
      }
      expect(clickHostileErr).not.toBeNull();
      expect(clickHostileErr?.message).toContain(`access_token=${REDACTED_VALUE}`);
      expect(clickHostileErr?.message).not.toContain(jwtA);
      expect(clickHostileErr?.stack ?? '').not.toContain(jwtA);
    } finally {
      await engine.closeAllSessions({ purgeArtifacts: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

it('redacts relative URL and CSS-escaped values under neutral selector attributes', () => {
  const guard = new BrowserActionGuard();
  const route = '[data-route="/preview?view=1&%74oken=sample-value"]';
  const escaped = String.raw`[data-probe="\73 ample-marker"]`;
  expect(redactSelectorForAudit(route, guard)).toBe(`[data-route="${REDACTED_VALUE}"]`);
  expect(redactSelectorForAudit(escaped, guard, ['sample-marker'])).toBe(`[data-probe="${REDACTED_VALUE}"]`);
  const bare = String.raw`[data-probe=\73 ample-marker]`;
  expect(redactSelectorForAudit(bare, guard, ['sample-marker'])).toBe(`[data-probe=${REDACTED_VALUE}]`);
  expect(redactSelectorForAudit('[data-route="/preview?view=1"]', guard)).toBe('[data-route="/preview?view=1"]');
});

it('R1-F03 redacts quoted CSS continuations without leaking the trailing fragment', () => {
  const guard = new BrowserActionGuard();
  for (const quote of ['"', "'"]) {
    for (const newline of ['\n', '\r\n']) {
      const escape = '\\' + newline;
      const audit = (name: string, value: string) =>
        redactSelectorForAudit(`[data-${name}=${quote}${value}${quote}]`, guard, ['sample-marker']);
      for (const value of [`sample${escape}-marker`, ['sk', 'live', `ab${escape}cdef12`].join('-')]) {
        expect.soft(audit('probe', value)).toBe(`[data-probe=${quote}${REDACTED_VALUE}${quote}]`);
      }
      expect.soft(audit('token', `abc${escape}def`)).toBe(`[data-token=${quote}${REDACTED_VALUE}${quote}]`);
      expect(audit('probe', `safe${escape}text`)).toBe(`[data-probe=${quote}safe${escape}text${quote}]`);
    }
  }
});

it('PR3A2-R2-N01: the bundled CDP Network and Fetch command types expose no WebSocket interception command', () => {
  type Command = Parameters<CDPSession['send']>[0];
  expectTypeOf<Extract<Command, 'Fetch.enable' | 'Network.enable'>>()
    .toEqualTypeOf<'Fetch.enable' | 'Network.enable'>();
  expectTypeOf<Extract<Command, `Fetch.${string}WebSocket${string}` | `Network.${string}WebSocket${string}`>>()
    .toBeNever();
});
