/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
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
  redactSensitiveText,
  redactSensitiveUrl,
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
});
