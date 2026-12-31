/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type BrowserOpsDrawerEvent,
  BrowserOpsEngine,
  BrowserOpsEventEmitter,
  createBrowserOpsToolExecutor,
  REDACTED_VALUE,
} from '../src/index.ts';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function listPngFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const walk = (curr: string): void => {
    for (const entry of fs.readdirSync(curr, { withFileTypes: true })) {
      const full = path.join(curr, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.png')) results.push(full);
    }
  };
  walk(dir);
  return results;
}

describe('browser_grab_element — Real Playwright E2E (NEG-G1..NEG-G4, Zero Mocks)', () => {
  // Dynamically assembled synthetic secrets to maintain gitleaks=0
  const synthJwt = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiJncmFiLWUyZS10ZW5hbnQtMDAxIn0',
    'c2lnbmF0dXJlX2dyYWJfZTJlX3N5bnRoXzAwMQ',
  ].join('.');
  const synthSkLive = ['sk', 'live', 'grab', 'synthetic9988'].join('-');
  const synthPwd = ['Top', 'Secret', 'Pass', '9911!'].join('_');
  const synthDataTok = ['tok', 'attr', 'secret', '5544'].join('_');
  const synthDataSec = ['sec', 'attr', 'value', '6655'].join('_');
  const synthDataCk = ['ck', 'attr', 'value', '7766'].join('_');
  const synthRawSpanSecret = ['custom', 'erp', 'raw', 'secret', '999'].join('-');
  const synthShadowSecret = ['shadow', 'pwd', 'secret', '3344'].join('_');
  const synthSelSecret = ['sel', 'input', 'secret', '2233'].join('_');
  const synthOtp = '847291';
  const synthCaptchaOtp = '619482';

  let server: http.Server;
  let port = 0;
  let baseUrl = '';
  let tmpDir = '';

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-grab-e2e-'));
    server = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (parsed.pathname === '/grab-suite') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': 'grab_session=profile-ok; Path=/; Max-Age=86400',
        });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Grab Element Fixture</title>
  <style>
    body { margin: 0; padding: 20px; font-family: sans-serif; height: 2200px; }
    .box { margin: 12px 0; padding: 12px; border: 1px solid #cbd5e1; width: 420px; }
    #above-fold-card { position: absolute; left: 20px; top: 20px; width: 260px; height: 70px; background: #e0f2fe; }
    #below-fold-card { position: absolute; left: 20px; top: 1200px; width: 260px; height: 70px; background: #dcfce7; }
    #offscreen-neg { position: absolute; left: -5000px; top: 100px; width: 120px; height: 40px; }
    #flow-area { margin-top: 120px; }
  </style>
</head>
<body>
  <div id="above-fold-card" role="region" aria-label="Above Fold Card">
    <h3>Order Alpha</h3>
    <button id="save-action-btn" data-testid="save-action" aria-describedby="save-desc">Save Order</button>
    <span id="save-desc">Saves draft order safely</span>
  </div>

  <div id="flow-area">
    <div class="box">
      <label for="pwd-field">Account Password</label>
      <input id="pwd-field" type="password" name="password" placeholder="Enter password" aria-valuetext="pwd-val-hidden" />
      <input id="empty-pwd" type="password" name="confirm_password" />
    </div>

    <div class="box">
      <div id="attr-token-el" data-token="${synthDataTok}" data-secret="${synthDataSec}" data-cookie="${synthDataCk}">
        Token Holder
      </div>
      <input id="otp-input" type="text" autocomplete="one-time-code" aria-label="SMS OTP" />
      <a id="auth-link" href="https://portal.opcorbit.test/cb?access_token=${synthJwt}&tab=1"
         style="background-image: url('https://cdn.opcorbit.test/bg.png?token=${synthDataTok}')"
         srcset="https://cdn.opcorbit.test/a.png?api_key=${synthDataSec} 1x">
        Open Portal
      </a>
    </div>

    <div id="card-order-box" class="box">
      <p>Order Header</p>
      <span id="api-secret">${synthRawSpanSecret}</span>
    </div>

    <div id="card-login-panel" class="box">
      <p>Credential Panel</p>
      <input id="card-pwd" type="password" name="card_password" />
    </div>

    <div id="card-shadow-panel" class="box">
      <p>Shadow Container</p>
      <div id="shadow-host"></div>
    </div>

    <div id="card-shadow-safe" class="box">
      <div id="safe-shadow-host"></div>
    </div>

    <div id="card-iframe" class="box">
      <p>Embedded Frame</p>
      <iframe id="child-iframe" src="about:blank" width="100" height="40"></iframe>
    </div>

    <div id="card-canvas" class="box">
      <p>Canvas Area</p>
      <canvas id="child-canvas" width="120" height="40"></canvas>
    </div>

    <div id="card-live-val" class="box">
      <span>Live Input:</span>
      <input id="plain-live-input" type="text" name="plain_note" />
    </div>

    <div id="card-split-panel" class="box">
      <span id="split-a"></span><span id="split-b"></span>
    </div>

    <div id="echo-wrapper" class="box">
      <span>Echoed:</span>
      <span id="otp-echo"></span>
    </div>

    <div id="ce-upper" contenteditable="TRUE" aria-label="Secret Key">Z9Q</div>

    <div id="card-labelled-panel" class="box" aria-labelledby="api-secret">Safe Body</div>

    <div id="hidden-box" style="display: none;">Hidden Non-Sensitive Text</div>

    <button class="dup-item" id="dup-1">Item One</button>
    <button class="dup-item" id="dup-2">Item Two</button>
    <button id="sel-secret-btn" data-token="${synthSelSecret}">Token Button</button>
  </div>

  <div id="below-fold-card" role="region" aria-label="Below Fold Card">
    Below Fold Order #8821
  </div>

  <div id="offscreen-neg">Offscreen Left</div>

  <script>
    const sh = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
    sh.innerHTML = '<div class="sh-wrap"><input id="sh-pwd" type="password" value="${synthShadowSecret}" /><span id="sh-secret">${synthShadowSecret}</span></div>';

    const safeSh = document.getElementById('safe-shadow-host').attachShadow({ mode: 'open' });
    safeSh.innerHTML = '<button id="safe-sh-btn">Shadow Confirm</button>';

    document.getElementById('plain-live-input').value = '${synthSkLive}';
    document.getElementById('card-pwd').value = '${synthPwd}';

    // Split secret across sibling spans to verify joined-text fail-closed masking
    document.getElementById('split-a').textContent = '${synthSkLive.slice(0, 10)}';
    document.getElementById('split-b').textContent = '${synthSkLive.slice(10)}';

    document.getElementById('otp-input').addEventListener('input', (e) => {
      document.getElementById('otp-echo').textContent = 'OTP=' + e.target.value;
    });
  </script>
</body>
</html>`);
        return;
      }

      if (parsed.pathname === '/captcha') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><title>Security Check</title></head>
<body>
  <div class="cf-turnstile" data-sitekey="demo">请完成安全验证</div>
  <div id="visible-otp-echo">您的验证码为 ${synthCaptchaOtp}</div>
  <input id="cap-pwd" type="password" value="${synthPwd}" />
</body>
</html>`);
        return;
      }

      if (parsed.pathname === '/rebind-page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><button id="rebind-btn">Rebind Target</button></body></html>');
        return;
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><p>ok</p></body></html>');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind HTTP server');
    port = addr.port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('NEG-G1: redacts filled & empty password inputs across selector, point, and focused modes with zero PNG and zero plaintext', async () => {
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];
    const engine = new BrowserOpsEngine(
      { artifactDir: path.join(tmpDir, 'neg-g1'), headless: true },
      events,
    );
    const executeTool = createBrowserOpsToolExecutor(engine);
    const sessionId = 'sess-neg-g1';
    const unsub = events.onSession(sessionId, (e) => capturedEvents.push(e));

    try {
      const openRes = await engine.openUrl({ sessionId, url: `${baseUrl}/grab-suite` });
      expect(openRes.ok).toBe(true);

      const fillRes = await engine.fill({ sessionId, selector: '#pwd-field', value: synthPwd });
      expect(fillRes.ok && fillRes.redacted).toBe(true);

      const pngsBefore = listPngFiles(path.join(tmpDir, 'neg-g1')).length;

      // Mode 1: selector (filled password)
      const bySel = await executeTool('browser_grab_element', {
        sessionId,
        selector: '#pwd-field',
      });
      expect(bySel.ok).toBe(true);
      if (!bySel.ok || bySel.action !== 'grabElement') throw new Error('bySel failed');
      expect(bySel.mode).toBe('selector');
      expect(bySel.element.isSensitive).toBe(true);
      expect(bySel.element.redacted).toBe(true);
      expect(bySel.element.value).toBe(REDACTED_VALUE);
      expect(bySel.element.text).toBe(REDACTED_VALUE);
      expect(bySel.element.aria.valueText).toBe(REDACTED_VALUE);
      expect(bySel.element.selector).not.toContain('pwd-field');
      expect(bySel.element.selector).not.toContain('password');
      expect(bySel.screenshot).toBeNull();
      expect(bySel.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // Empty password input MUST still return value: '[REDACTED]' (never reveal empty vs non-empty)
      const emptyPwd = await engine.grabElement({ sessionId, selector: '#empty-pwd' });
      expect(emptyPwd.ok).toBe(true);
      if (!emptyPwd.ok) throw new Error('emptyPwd failed');
      expect(emptyPwd.element.isSensitive).toBe(true);
      expect(emptyPwd.element.value).toBe(REDACTED_VALUE);
      expect(emptyPwd.screenshot).toBeNull();
      expect(emptyPwd.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // Mode 2: viewport CSS point hit-testing #pwd-field
      const box = bySel.element.boundingBox;
      expect(box).not.toBeNull();
      const byPoint = await engine.grabElement({
        sessionId,
        point: { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 },
      });
      expect(byPoint.ok).toBe(true);
      if (!byPoint.ok) throw new Error('byPoint failed');
      expect(byPoint.mode).toBe('point');
      expect(byPoint.element.isSensitive).toBe(true);
      expect(byPoint.element.redacted).toBe(true);
      expect(byPoint.element.value).toBe(REDACTED_VALUE);
      expect(byPoint.screenshot).toBeNull();
      expect(byPoint.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // Mode 3: focused=true after clicking/focusing #pwd-field
      await engine.click({ sessionId, selector: '#pwd-field' });
      const byFocused = await engine.grabElement({ sessionId, focused: true });
      expect(byFocused.ok).toBe(true);
      if (!byFocused.ok) throw new Error('byFocused failed');
      expect(byFocused.mode).toBe('focused');
      expect(byFocused.element.isSensitive).toBe(true);
      expect(byFocused.element.redacted).toBe(true);
      expect(byFocused.element.value).toBe(REDACTED_VALUE);
      expect(byFocused.screenshot).toBeNull();
      expect(byFocused.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // Zero PNGs written and zero screenshot_captured events
      expect(listPngFiles(path.join(tmpDir, 'neg-g1')).length).toBe(pngsBefore);
      expect(capturedEvents.filter((e) => e.type === 'screenshot_captured')).toHaveLength(0);

      const preview = await engine.previewState({ sessionId });
      const serialized = JSON.stringify({ bySel, emptyPwd, byPoint, byFocused, preview, capturedEvents });
      expect(serialized).not.toContain(synthPwd);
      expect(serialized).not.toContain('pwd-val-hidden');
    } finally {
      unsub();
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('NEG-G2: enforces 6+1 plane redaction across sensitive attributes, OTP, page/href/style/srcset URLs, parent containers (span/pwd/shadow/iframe/canvas/live-.value/split-text), OTP echo, and sensitive input selector', async () => {
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];
    const artDir = path.join(tmpDir, 'neg-g2');
    const engine = new BrowserOpsEngine({ artifactDir: artDir, headless: true }, events);
    const sessionId = 'sess-neg-g2';
    const unsub = events.onSession(sessionId, (e) => capturedEvents.push(e));

    try {
      // Open fixture WITH sensitive JWT in active page URL (Plane 7 sink!)
      const openRes = await engine.openUrl({
        sessionId,
        url: `${baseUrl}/grab-suite?access_token=${synthJwt}&view=1`,
      });
      expect(openRes.ok).toBe(true);

      // Establish baseline latestScreenshot so we verify element_crop NEVER overwrites it
      const baselineShot = await engine.screenshotViewport({ sessionId, label: 'baseline' });
      expect(baselineShot.ok).toBe(true);
      if (!baselineShot.ok) throw new Error('baselineShot failed');
      const baselineSha = baselineShot.screenshot.sha256;

      // Fill OTP -> triggers echo into ordinary <span id="otp-echo"> and adds synthOtp to knownSensitiveValues
      const fillOtp = await engine.fill({ sessionId, selector: '#otp-input', value: synthOtp });
      expect(fillOtp.ok && fillOtp.redacted).toBe(true);

      // 1. data-token / data-secret / data-cookie
      const attrRes = await engine.grabElement({ sessionId, selector: '#attr-token-el' });
      expect(attrRes.ok).toBe(true);
      if (!attrRes.ok) throw new Error('attrRes failed');
      expect(attrRes.url).toBe(`${baseUrl}/grab-suite?access_token=${REDACTED_VALUE}&view=1`);
      expect(attrRes.element.isSensitive).toBe(true);
      expect(attrRes.element.attributes['data-token']).toBe(REDACTED_VALUE);
      expect(attrRes.element.attributes['data-secret']).toBe(REDACTED_VALUE);
      expect(attrRes.element.attributes['data-cookie']).toBe(REDACTED_VALUE);
      expect(attrRes.screenshot).toBeNull();
      expect(attrRes.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // 2. OTP autocomplete="one-time-code"
      const otpRes = await engine.grabElement({ sessionId, selector: '#otp-input' });
      expect(otpRes.ok).toBe(true);
      if (!otpRes.ok) throw new Error('otpRes failed');
      expect(otpRes.element.isSensitive).toBe(true);
      expect(otpRes.element.value).toBe(REDACTED_VALUE);
      expect(otpRes.screenshot).toBeNull();
      expect(otpRes.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      // 3. href / style / srcset URL redaction on non-sensitive <a>
      const linkRes = await engine.grabElement({ sessionId, selector: '#auth-link' });
      expect(linkRes.ok).toBe(true);
      if (!linkRes.ok) throw new Error('linkRes failed');
      expect(linkRes.element.redacted).toBe(true);
      expect(linkRes.element.attributes.href).toBe(
        `https://portal.opcorbit.test/cb?access_token=${REDACTED_VALUE}&tab=1`,
      );
      expect(linkRes.element.attributes.style).toContain(`token=${REDACTED_VALUE}`);
      expect(linkRes.element.attributes.srcset).toContain(`api_key=${REDACTED_VALUE}`);

      // 4. Parent container with <span id="api-secret">custom-erp-raw-secret-999</span>
      const secretChildCard = await engine.grabElement({ sessionId, selector: '#card-order-box' });
      expect(secretChildCard.ok).toBe(true);
      if (!secretChildCard.ok) throw new Error('secretChildCard failed');
      expect(secretChildCard.element.isSensitive).toBe(false);
      expect(secretChildCard.element.redacted).toBe(true);
      expect(secretChildCard.element.text).toContain('Order Header');
      expect(secretChildCard.element.text).toContain(REDACTED_VALUE);
      expect(secretChildCard.element.text).not.toContain(synthRawSpanSecret);
      expect(secretChildCard.screenshot).not.toBeNull();
      expect(secretChildCard.screenshot?.kind).toBe('element_crop');

      // 5. Parent container with <input type="password"> -> masked element_crop PNG, latestScreenshot UNCHANGED
      // Changing the password input length (4 chars -> 24 chars) MUST produce the EXACT same PNG SHA-256,
      // proving the password field is 100% occluded by Playwright's solid #111827 mask!
      const pwdCard = await engine.grabElement({ sessionId, selector: '#card-login-panel' });
      expect(pwdCard.ok).toBe(true);
      if (!pwdCard.ok) throw new Error('pwdCard failed');
      expect(pwdCard.element.isSensitive).toBe(false);
      expect(pwdCard.element.redacted).toBe(true);
      expect(pwdCard.screenshot).not.toBeNull();
      expect(pwdCard.screenshot?.kind).toBe('element_crop');
      expect(pwdCard.screenshot?.url).toBe(`${baseUrl}/grab-suite?access_token=${REDACTED_VALUE}&view=1`);
      const pwdCropBuf = fs.readFileSync(pwdCard.screenshot!.path);
      expect(pwdCropBuf.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      expect(crypto.createHash('sha256').update(pwdCropBuf).digest('hex')).toBe(
        pwdCard.screenshot!.sha256,
      );

      await engine.fill({ sessionId, selector: '#card-pwd', value: `${synthPwd}${synthPwd}` });
      const pwdCardAfterMut = await engine.grabElement({ sessionId, selector: '#card-login-panel' });
      expect(pwdCardAfterMut.ok).toBe(true);
      if (!pwdCardAfterMut.ok) throw new Error('pwdCardAfterMut failed');
      expect(pwdCardAfterMut.screenshot?.sha256).toBe(pwdCard.screenshot!.sha256);

      // 6. Parent container with open shadowRoot password input + shadow secret span
      const shadowPwdCard = await engine.grabElement({ sessionId, selector: '#card-shadow-panel' });
      expect(shadowPwdCard.ok).toBe(true);
      if (!shadowPwdCard.ok) throw new Error('shadowPwdCard failed');
      expect(shadowPwdCard.element.isSensitive).toBe(false);
      expect(shadowPwdCard.element.redacted).toBe(true);
      expect(shadowPwdCard.element.text).toContain('Shadow Container');
      expect(shadowPwdCard.element.text).toContain(REDACTED_VALUE);
      expect(shadowPwdCard.element.text).not.toContain(synthShadowSecret);

      // 7. Parent container with <iframe> and <canvas> -> Fail-Closed SENSITIVE_DESCENDANT_UNMASKABLE
      const iframeCard = await engine.grabElement({ sessionId, selector: '#card-iframe' });
      expect(iframeCard.ok).toBe(true);
      if (!iframeCard.ok) throw new Error('iframeCard failed');
      expect(iframeCard.screenshot).toBeNull();
      expect(iframeCard.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      const canvasCard = await engine.grabElement({ sessionId, selector: '#card-canvas' });
      expect(canvasCard.ok).toBe(true);
      if (!canvasCard.ok) throw new Error('canvasCard failed');
      expect(canvasCard.screenshot).toBeNull();
      expect(canvasCard.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 8. Parent container with plain <input> whose live .value contains sk-live-... secret
      const liveValCard = await engine.grabElement({ sessionId, selector: '#card-live-val' });
      expect(liveValCard.ok).toBe(true);
      if (!liveValCard.ok) throw new Error('liveValCard failed');
      expect(liveValCard.element.isSensitive).toBe(false);
      expect(liveValCard.element.redacted).toBe(true);
      expect(liveValCard.element.text).not.toContain(synthSkLive);

      // 9. Split secret across adjacent sibling <span>s -> redacted (zero tail leak!) & fail-closed screenshot
      const splitCard = await engine.grabElement({ sessionId, selector: '#card-split-panel' });
      expect(splitCard.ok).toBe(true);
      if (!splitCard.ok) throw new Error('splitCard failed');
      expect(splitCard.element.isSensitive).toBe(false);
      expect(splitCard.element.redacted).toBe(true);
      expect(splitCard.element.text).not.toContain(synthSkLive);
      expect(splitCard.element.text).not.toContain(synthSkLive.slice(10));
      expect(splitCard.screenshot).toBeNull();
      expect(splitCard.screenshotSuppressedReason).toBe('SENSITIVE_DESCENDANT_UNMASKABLE');

      // 10. Echoed OTP inside ordinary <span id="otp-echo"> & parent #echo-wrapper + uppercase contenteditable="TRUE" + aria-labelledby pointing to #api-secret
      const echoSpan = await engine.grabElement({ sessionId, selector: '#otp-echo' });
      expect(echoSpan.ok).toBe(true);
      if (!echoSpan.ok) throw new Error('echoSpan failed');
      expect(echoSpan.element.isSensitive).toBe(true);
      expect(echoSpan.element.text).toBe(REDACTED_VALUE);
      expect(echoSpan.screenshot).toBeNull();
      expect(echoSpan.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      const ceUpper = await engine.grabElement({ sessionId, selector: '#ce-upper' });
      expect(ceUpper.ok).toBe(true);
      if (!ceUpper.ok) throw new Error('ceUpper failed');
      expect(ceUpper.element.isSensitive).toBe(true);
      expect(ceUpper.element.value).toBe(REDACTED_VALUE);
      expect(ceUpper.element.text).toBe(REDACTED_VALUE);
      expect(ceUpper.screenshot).toBeNull();
      expect(ceUpper.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      const labelledSecret = await engine.grabElement({
        sessionId,
        selector: '#card-labelled-panel',
      });
      expect(labelledSecret.ok).toBe(true);
      if (!labelledSecret.ok) throw new Error('labelledSecret failed');
      expect(labelledSecret.element.aria.labelledBy).toBe(REDACTED_VALUE);
      expect(labelledSecret.element.aria.accessibleName).not.toContain(synthRawSpanSecret);

      // 11. Sensitive input selector (data-token="...") -> scrubbed across result, trace, and events
      const selSecretGrab = await engine.grabElement({
        sessionId,
        selector: `button[data-token="${synthSelSecret}"]`,
      });
      expect(selSecretGrab.ok).toBe(true);
      if (!selSecretGrab.ok) throw new Error('selSecretGrab failed');
      expect(selSecretGrab.element.isSensitive).toBe(true);
      expect(selSecretGrab.element.selector).not.toContain(synthSelSecret);
      expect(selSecretGrab.element.attributes['data-token']).toBe(REDACTED_VALUE);

      // Confirm latestScreenshot was NOT overwritten by any element_crop
      const preview = await engine.previewState({ sessionId });
      expect(preview.ok).toBe(true);
      if (!preview.ok) throw new Error('preview failed');
      expect(preview.latestScreenshot?.sha256).toBe(baselineSha);
      expect(preview.url).toBe(`${baseUrl}/grab-suite?access_token=${REDACTED_VALUE}&view=1`);

      const fullAuditBlob = JSON.stringify({
        attrRes,
        otpRes,
        linkRes,
        secretChildCard,
        pwdCard,
        shadowPwdCard,
        iframeCard,
        canvasCard,
        liveValCard,
        splitCard,
        echoSpan,
        ceUpper,
        labelledSecret,
        selSecretGrab,
        preview,
        capturedEvents,
      });

      for (const secret of [
        synthJwt,
        synthSkLive,
        synthPwd,
        synthDataTok,
        synthDataSec,
        synthDataCk,
        synthRawSpanSecret,
        synthShadowSecret,
        synthSelSecret,
        synthOtp,
        'Z9Q',
      ]) {
        expect(fullAuditBlob, `NEG-G2 must never leak ${secret}`).not.toContain(secret);
      }
    } finally {
      unsub();
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('NEG-G3: grabs non-sensitive elements via 3 modes with real PNG crops, below-fold & scrolled-above zero-scroll crops, shadow round-trip, DISABLED_BY_CALLER, ELEMENT_NOT_VISIBLE, and ELEMENT_OUT_OF_VIEWPORT', async () => {
    const artDir = path.join(tmpDir, 'neg-g3');
    const engine = new BrowserOpsEngine({ artifactDir: artDir, headless: true });
    const sessionId = 'sess-neg-g3';

    try {
      await engine.openUrl({ sessionId, url: `${baseUrl}/grab-suite` });
      const baseline = await engine.screenshotViewport({ sessionId, label: 'vp-base' });
      expect(baseline.ok).toBe(true);
      if (!baseline.ok) throw new Error('baseline failed');
      const baselineSha = baseline.screenshot.sha256;

      // 1. Selector mode on non-sensitive button (with inline dataUri)
      const btnGrab = await engine.grabElement({
        sessionId,
        selector: '#save-action-btn',
        includeInlineDataUri: true,
      });
      expect(btnGrab.ok).toBe(true);
      if (!btnGrab.ok) throw new Error('btnGrab failed');
      expect(btnGrab.mode).toBe('selector');
      expect(btnGrab.element.selector).toBe('#save-action-btn');
      expect(btnGrab.element.alternativeSelectors).toContain('[data-testid="save-action"]');
      expect(btnGrab.element.matchedCount).toBe(1);
      expect(btnGrab.element.isSensitive).toBe(false);
      expect(btnGrab.element.redacted).toBe(false);
      expect(btnGrab.element.aria.role).toBe('button');
      expect(btnGrab.element.aria.accessibleName).toBe('Save Order');
      expect(btnGrab.element.aria.describedBy).toBe('Saves draft order safely');
      expect(btnGrab.element.boundingBox).not.toBeNull();
      expect(btnGrab.screenshot).not.toBeNull();
      expect(btnGrab.screenshot?.kind).toBe('element_crop');
      expect(btnGrab.screenshot?.inlinePreview.dataUri).toMatch(/^data:image\/png;base64,/);
      const btnPng = fs.readFileSync(btnGrab.screenshot!.path);
      expect(btnPng.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      expect(crypto.createHash('sha256').update(btnPng).digest('hex')).toBe(
        btnGrab.screenshot!.sha256,
      );

      // Multi-match selector returns matchedCount > 1 and picks first element
      const dupGrab = await engine.grabElement({
        sessionId,
        selector: '.dup-item',
        includeScreenshot: false,
      });
      expect(dupGrab.ok).toBe(true);
      if (!dupGrab.ok) throw new Error('dupGrab failed');
      expect(dupGrab.element.matchedCount).toBe(2);
      expect(dupGrab.element.selector).toBe('#dup-1');
      expect(dupGrab.screenshot).toBeNull();
      expect(dupGrab.screenshotSuppressedReason).toBe('DISABLED_BY_CALLER');

      // 2. Point mode & focused mode on non-sensitive button
      const box = btnGrab.element.boundingBox!;
      const ptGrab = await engine.grabElement({
        sessionId,
        point: { x: box.x + box.width / 2, y: box.y + box.height / 2 },
      });
      expect(ptGrab.ok).toBe(true);
      if (!ptGrab.ok) throw new Error('ptGrab failed');
      expect(ptGrab.mode).toBe('point');
      expect(ptGrab.element.selector).toBe('#save-action-btn');
      expect(ptGrab.screenshot?.kind).toBe('element_crop');

      await engine.click({ sessionId, selector: '#save-action-btn' });
      const focGrab = await engine.grabElement({ sessionId, focused: true });
      expect(focGrab.ok).toBe(true);
      if (!focGrab.ok) throw new Error('focGrab failed');
      expect(focGrab.mode).toBe('focused');
      expect(focGrab.element.selector).toBe('#save-action-btn');

      // Open shadowRoot round-trip selector (host >> inner) + shadow-piercing point & focused modes
      const shGrab = await engine.grabElement({
        sessionId,
        selector: '#safe-shadow-host >> #safe-sh-btn',
      });
      expect(shGrab.ok).toBe(true);
      if (!shGrab.ok) throw new Error('shGrab failed');
      expect(shGrab.element.selector).toBe('#safe-shadow-host >> #safe-sh-btn');
      expect(shGrab.element.text).toBe('Shadow Confirm');

      const shBox = shGrab.element.boundingBox!;
      const shByPoint = await engine.grabElement({
        sessionId,
        point: { x: shBox.x + shBox.width / 2, y: shBox.y + shBox.height / 2 },
        includeScreenshot: false,
      });
      expect(shByPoint.ok).toBe(true);
      if (!shByPoint.ok) throw new Error('shByPoint failed');
      expect(shByPoint.element.selector).toBe('#safe-shadow-host >> #safe-sh-btn');

      await engine.click({ sessionId, selector: '#safe-shadow-host >> #safe-sh-btn' });
      const shByFocus = await engine.grabElement({
        sessionId,
        focused: true,
        includeScreenshot: false,
      });
      expect(shByFocus.ok).toBe(true);
      if (!shByFocus.ok) throw new Error('shByFocus failed');
      expect(shByFocus.element.selector).toBe('#safe-shadow-host >> #safe-sh-btn');

      // 3. Below-fold element (y = 1200, scrollY = 0) -> valid PNG & scrollY === 0
      const page = (
        engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> }
      ).sessions.get(sessionId)!.page;
      const scrollBeforeBelow = await page.evaluate(() => window.scrollY);
      expect(scrollBeforeBelow).toBe(0);

      const belowGrab = await engine.grabElement({ sessionId, selector: '#below-fold-card' });
      expect(belowGrab.ok).toBe(true);
      if (!belowGrab.ok) throw new Error('belowGrab failed');
      expect(belowGrab.screenshot).not.toBeNull();
      expect(fs.readFileSync(belowGrab.screenshot!.path).subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      // 4. Scrolled-above element (scrollY = 600, rect.top < 0) -> valid PNG & scrollY === 600 (zero scroll mutation)
      await page.evaluate(() => window.scrollTo(0, 600));
      const scrollBeforeAbove = await page.evaluate(() => window.scrollY);
      expect(scrollBeforeAbove).toBe(600);

      const aboveGrab = await engine.grabElement({ sessionId, selector: '#above-fold-card' });
      expect(aboveGrab.ok).toBe(true);
      if (!aboveGrab.ok) throw new Error('aboveGrab failed');
      expect(aboveGrab.element.boundingBox!.y).toBeLessThan(0);
      expect(aboveGrab.screenshot).not.toBeNull();
      expect(fs.readFileSync(aboveGrab.screenshot!.path).subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      expect(await page.evaluate(() => window.scrollY)).toBe(600);

      // 5. display:none element -> ELEMENT_NOT_VISIBLE; negative offscreen -> ELEMENT_OUT_OF_VIEWPORT
      const hiddenGrab = await engine.grabElement({ sessionId, selector: '#hidden-box' });
      expect(hiddenGrab.ok).toBe(true);
      if (!hiddenGrab.ok) throw new Error('hiddenGrab failed');
      expect(hiddenGrab.element.visible).toBe(false);
      expect(hiddenGrab.screenshot).toBeNull();
      expect(hiddenGrab.screenshotSuppressedReason).toBe('ELEMENT_NOT_VISIBLE');

      const offscreenGrab = await engine.grabElement({ sessionId, selector: '#offscreen-neg' });
      expect(offscreenGrab.ok).toBe(true);
      if (!offscreenGrab.ok) throw new Error('offscreenGrab failed');
      expect(offscreenGrab.screenshot).toBeNull();
      expect(offscreenGrab.screenshotSuppressedReason).toBe('ELEMENT_OUT_OF_VIEWPORT');

      // 6. latestScreenshot MUST remain untouched across all element crops
      const preview = await engine.previewState({ sessionId });
      expect(preview.ok && preview.latestScreenshot?.sha256 === baselineSha).toBe(true);
    } finally {
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });

  it('NEG-G4: enforces CAPTCHA zero-PNG pause, post-load DNS rebinding block, structured INVALID_SELECTOR & ELEMENT_NOT_FOUND, and persistent profile openWithProfile + grabElement integration', async () => {
    const events = new BrowserOpsEventEmitter();
    const capturedEvents: BrowserOpsDrawerEvent[] = [];
    const artDir = path.join(tmpDir, 'neg-g4-art');
    const profileDir = path.join(tmpDir, 'neg-g4-profiles');
    let rebindActive = false;

    const engine = new BrowserOpsEngine(
      {
        artifactDir: artDir,
        profileRootDir: profileDir,
        headless: true,
        launchArgs: ['--host-resolver-rules=MAP rebind.opcorbit.test 127.0.0.1'],
        policy: {
          allowLocalhost: true,
          allowedDomains: ['rebind.opcorbit.test'],
          dnsLookup: async (hostname) => {
            if (hostname === 'rebind.opcorbit.test') {
              return rebindActive
                ? [{ address: '169.254.169.254', family: 4 }]
                : [{ address: '93.184.216.34', family: 4 }];
            }
            return [{ address: '127.0.0.1', family: 4 }];
          },
        },
      },
      events,
    );

    const sessionId = 'sess-neg-g4';
    const unsub = events.onSession(sessionId, (e) => capturedEvents.push(e));

    try {
      // 1. Open safe page & capture baseline screenshot
      await engine.openUrl({ sessionId, url: `${baseUrl}/grab-suite` });
      const baseShot = await engine.screenshotViewport({ sessionId, label: 'before-captcha' });
      expect(baseShot.ok).toBe(true);
      if (!baseShot.ok) throw new Error('baseShot failed');
      const baseSha = baseShot.screenshot.sha256;

      // Invalid CSS selector -> structured INVALID_SELECTOR (never throws)
      const invalidSel = await engine.grabElement({ sessionId, selector: 'div[[[' });
      expect(invalidSel.ok).toBe(false);
      if (invalidSel.ok || invalidSel.code !== 'INVALID_SELECTOR') {
        throw new Error(`Expected INVALID_SELECTOR, got ${JSON.stringify(invalidSel)}`);
      }

      // Out-of-bounds point & unfocused document -> structured ELEMENT_NOT_FOUND
      const missedPoint = await engine.grabElement({
        sessionId,
        point: { x: 99999, y: 99999 },
      });
      expect(missedPoint.ok).toBe(false);
      if (missedPoint.ok || missedPoint.code !== 'ELEMENT_NOT_FOUND') {
        throw new Error(`Expected ELEMENT_NOT_FOUND for point, got ${JSON.stringify(missedPoint)}`);
      }

      const missedFocus = await engine.grabElement({ sessionId, focused: true });
      expect(missedFocus.ok).toBe(false);
      if (missedFocus.ok || missedFocus.code !== 'ELEMENT_NOT_FOUND') {
        throw new Error(`Expected ELEMENT_NOT_FOUND for focused, got ${JSON.stringify(missedFocus)}`);
      }

      // 2. Navigate page directly to /captcha with visible OTP & password echo, then call grabElement
      const page = (
        engine as unknown as { sessions: Map<string, { page: import('playwright').Page }> }
      ).sessions.get(sessionId)!.page;
      await page.goto(`${baseUrl}/captcha?access_token=${synthJwt}`, {
        waitUntil: 'domcontentloaded',
      });

      const pngsBeforeCaptcha = listPngFiles(artDir).length;
      const capEventsBefore = capturedEvents.filter((e) => e.type === 'screenshot_captured').length;

      const capGrab = await engine.grabElement({ sessionId, selector: '#visible-otp-echo' });
      expect(capGrab.ok).toBe(false);
      if (capGrab.ok || capGrab.code !== 'CAPTCHA_HUMAN_TAKEOVER_REQUIRED') {
        throw new Error(`Expected CAPTCHA_HUMAN_TAKEOVER_REQUIRED, got ${JSON.stringify(capGrab)}`);
      }
      expect(capGrab.preActionScreenshot).toBeNull();
      expect(capGrab.url).toBe(`${baseUrl}/captcha?access_token=${REDACTED_VALUE}`);
      expect(listPngFiles(artDir).length).toBe(pngsBeforeCaptcha);
      expect(capturedEvents.filter((e) => e.type === 'screenshot_captured').length).toBe(
        capEventsBefore,
      );

      const previewAfterCap = await engine.previewState({ sessionId });
      expect(previewAfterCap.ok && previewAfterCap.latestScreenshot?.sha256 === baseSha).toBe(true);
      const capBlob = JSON.stringify({ capGrab, previewAfterCap, capturedEvents });
      expect(capBlob).not.toContain(synthCaptchaOtp);
      expect(capBlob).not.toContain(synthJwt);
      expect(capBlob).not.toContain(synthPwd);

      // 3. DNS Rebinding after page load -> grabElement blocks with POLICY_URL_BLOCKED
      const rebindSess = 'sess-neg-g4-rebind';
      const openRebind = await engine.openUrl({
        sessionId: rebindSess,
        url: `http://rebind.opcorbit.test:${port}/rebind-page`,
      });
      expect(openRebind.ok).toBe(true);

      rebindActive = true;
      const blockedRebind = await engine.grabElement({
        sessionId: rebindSess,
        selector: '#rebind-btn',
      });
      expect(blockedRebind.ok).toBe(false);
      if (blockedRebind.ok || blockedRebind.code !== 'POLICY_URL_BLOCKED') {
        throw new Error(`Expected POLICY_URL_BLOCKED, got ${JSON.stringify(blockedRebind)}`);
      }
      await engine.closeSession({ sessionId: rebindSess, purgeArtifacts: true });

      // 4. Persistent profile (openWithProfile) + grabElement end-to-end integration
      const profSess = 'sess-neg-g4-profile';
      const openProf = await engine.openWithProfile({
        sessionId: profSess,
        profileId: 'grab-tenant-01',
        createIfMissing: true,
        url: `${baseUrl}/grab-suite`,
      });
      expect(openProf.ok).toBe(true);

      const profGrabSafe = await engine.grabElement({
        sessionId: profSess,
        selector: '#save-action-btn',
      });
      expect(profGrabSafe.ok).toBe(true);
      if (!profGrabSafe.ok) throw new Error('profGrabSafe failed');
      expect(profGrabSafe.screenshot?.kind).toBe('element_crop');

      const profGrabPwd = await engine.grabElement({
        sessionId: profSess,
        selector: '#pwd-field',
      });
      expect(profGrabPwd.ok).toBe(true);
      if (!profGrabPwd.ok) throw new Error('profGrabPwd failed');
      expect(profGrabPwd.element.isSensitive).toBe(true);
      expect(profGrabPwd.element.value).toBe(REDACTED_VALUE);
      expect(profGrabPwd.screenshot).toBeNull();
      expect(profGrabPwd.screenshotSuppressedReason).toBe('SENSITIVE_ELEMENT_REDACTED');

      await engine.closeSession({ sessionId: profSess, purgeArtifacts: true });
    } finally {
      unsub();
      await engine.closeAllSessions({ purgeArtifacts: true });
    }
  });
});
