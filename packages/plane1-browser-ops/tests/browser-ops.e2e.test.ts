/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type BrowserOpsDrawerEvent,
  BrowserOpsEngine,
  BrowserOpsEventEmitter,
  createBrowserOpsToolExecutor,
  issueHumanConfirmationReceipt,
  REDACTED_VALUE,
} from '../src/index.ts';

const PNG_MAGIC_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function buildTestServer(): http.Server {
  return http.createServer((req, res) => {
    const reqUrl = req.url ?? '/';

    if (reqUrl.startsWith('/api/missing')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    if (reqUrl.startsWith('/checkout')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>External Checkout Sandbox</title>
  <style>
    body { font-family: sans-serif; padding: 32px; background: #fafaf9; color: #1c1917; }
    .card { max-width: 560px; border: 1px solid #d6d3d1; padding: 24px; border-radius: 12px; background: #fff; }
    button { padding: 12px 20px; background: #b91c1c; color: #fff; border: 0; border-radius: 8px; font-size: 16px; cursor: pointer; }
    #order-state { margin-top: 16px; padding: 12px; background: #f5f5f4; font-weight: 700; }
  </style>
</head>
<body>
  <div class="card">
    <h1>External Order Checkout</h1>
    <p>Order #ORD-9001 — Amount: CNY 1,280.00</p>
    <form id="checkout-form">
      <button id="pay-submit-btn" type="submit">Pay &amp; Submit 确认下单</button>
    </form>
    <div id="order-state" role="status">UNPAID</div>
  </div>
  <script>
    document.getElementById('checkout-form').addEventListener('submit', function (e) {
      e.preventDefault();
      const state = document.getElementById('order-state');
      state.textContent = 'PAID_CONFIRMED';
      state.style.background = '#dcfce7';
      state.style.color = '#14532d';
    });
  </script>
</body>
</html>`);
      return;
    }

    if (reqUrl.startsWith('/captcha')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Human Verification Required</title>
</head>
<body>
  <main>
    <h1>请完成安全验证</h1>
    <p>Verify you are human before continuing.</p>
    <div class="g-recaptcha" data-sitekey="demo-captcha-key"></div>
    <button id="continue-btn" type="button">Continue</button>
  </main>
</body>
</html>`);
      return;
    }

    // Default interactive local app page with tall layout for full-page screenshot verification
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>OpcOrbit Browser Ops Interactive Fixture</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #f8fafc; color: #0f172a; }
    header { background: #0f172a; color: #f8fafc; padding: 20px 32px; }
    main { padding: 28px 32px; max-width: 760px; }
    .field { margin-bottom: 16px; display: flex; flex-direction: column; gap: 6px; }
    input, textarea { padding: 10px 12px; font-size: 15px; border: 1px solid #cbd5e1; border-radius: 8px; }
    button { padding: 10px 18px; background: #2563eb; color: #ffffff; border: 0; border-radius: 8px; font-size: 15px; cursor: pointer; }
    #result-card { display: none; margin-top: 24px; padding: 20px; border-radius: 12px; background: #065f46; color: #ecfdf5; font-size: 18px; font-weight: 600; }
    .tall-audit-log { margin-top: 40px; height: 1100px; background: linear-gradient(180deg, #e2e8f0 0%, #cbd5e1 100%); border-radius: 12px; padding: 24px; display: flex; flex-direction: column; justify-content: space-between; }
  </style>
</head>
<body>
  <header>
    <h1>OpcOrbit Local Control Form</h1>
  </header>
  <main>
    <form id="workspace-form">
      <div class="field">
        <label for="project-name">Project Name</label>
        <input id="project-name" name="projectName" type="text" placeholder="Enter project name" />
      </div>
      <div class="field">
        <label for="operator-password">Operator Password</label>
        <input id="operator-password" name="password" type="password" placeholder="Enter secret password" />
      </div>
      <div class="field">
        <label for="deploy-notes">Deploy Notes</label>
        <input id="deploy-notes" name="notes" type="text" placeholder="Type rollout note" />
      </div>
      <button id="apply-btn" type="button">Apply Workspace Config</button>
    </form>

    <section id="result-card" role="status" aria-live="polite"></section>

    <section class="tall-audit-log">
      <div>Top of extended scroll container</div>
      <div>Bottom of extended scroll container (below fold)</div>
    </section>
  </main>
  <script>
    document.getElementById('apply-btn').addEventListener('click', async function () {
      const name = document.getElementById('project-name').value;
      const pwdLen = document.getElementById('operator-password').value.length;
      const notes = document.getElementById('deploy-notes').value;
      const card = document.getElementById('result-card');
      card.textContent = 'APPLIED: ' + name + ' | notes=' + notes + ' | pwdLen=' + pwdLen;
      card.style.display = 'block';
      console.error('synthetic-drawer-check-console-error');
      fetch('/api/missing').catch(() => {});
    });
  </script>
</body>
</html>`);
  });
}

async function verifyRealPngAndHash(filePath: string, reportedSha256: string): Promise<Buffer> {
  const diskBytes = await fs.readFile(filePath);
  expect(diskBytes.subarray(0, 8).equals(PNG_MAGIC_BYTES)).toBe(true);
  const recomputed = crypto.createHash('sha256').update(diskBytes).digest('hex');
  expect(recomputed).toBe(reportedSha256);
  return diskBytes;
}

describe('BrowserOpsEngine — Real Playwright E2E Verification (Zero Mocks)', () => {
  let server: http.Server;
  let baseUrl = '';
  let port = 0;
  let tempArtifactDir = '';
  let engine: BrowserOpsEngine;
  let events: BrowserOpsEventEmitter;
  const confirmationSecret = 'opcorbit-e2e-signing-secret-2026-test';

  beforeAll(async () => {
    server = buildTestServer();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind local test HTTP server');
    }
    port = addr.port;
    baseUrl = `http://127.0.0.1:${port}`;
    tempArtifactDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opcorbit-browser-ops-e2e-'));
    events = new BrowserOpsEventEmitter();
    engine = new BrowserOpsEngine(
      {
        artifactDir: tempArtifactDir,
        headless: true,
        viewport: { width: 1280, height: 800 },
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
  });

  afterAll(async () => {
    await engine.closeAllSessions({ purgeArtifacts: true });
    await fs.rm(tempArtifactDir, { recursive: true, force: true }).catch(() => undefined);
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('executes full 10-primitive flow with real Chromium, 3 distinct PNG SHA-256 digests, and 100% password redaction', async () => {
    const sessionId = 'e2e-primary-session';
    const capturedEvents: BrowserOpsDrawerEvent[] = [];
    const unsubscribe = events.onSession(sessionId, (ev) => capturedEvents.push(ev));
    const secretPassword = 'UltraSecretPassword#9876';

    try {
      // 1. openUrl
      const opened = await engine.openUrl({
        sessionId,
        url: `${baseUrl}/app`,
        waitUntil: 'domcontentloaded',
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error('openUrl failed');
      expect(opened.title).toBe('OpcOrbit Browser Ops Interactive Fixture');
      expect(opened.httpStatus).toBe(200);

      // 2. snapshot (read interactive elements)
      const snapBefore = await engine.snapshot({ sessionId });
      expect(snapBefore.ok).toBe(true);
      if (!snapBefore.ok) throw new Error('snapshot failed');
      expect(snapBefore.elements.some((e) => e.selector === '#project-name')).toBe(true);
      expect(snapBefore.elements.some((e) => e.selector === '#operator-password')).toBe(true);
      expect(snapBefore.elements.some((e) => e.selector === '#apply-btn')).toBe(true);

      // 3. screenshotViewport #1 (before interaction)
      const shot1 = await engine.screenshotViewport({
        sessionId,
        label: 'before-form',
        includeInlineDataUri: true,
      });
      expect(shot1.ok).toBe(true);
      if (!shot1.ok) throw new Error('screenshot #1 failed');
      await verifyRealPngAndHash(shot1.screenshot.path, shot1.screenshot.sha256);
      expect(shot1.screenshot.width).toBe(1280);
      expect(shot1.screenshot.height).toBe(800);
      expect(shot1.screenshot.inlinePreview.dataUri?.startsWith('data:image/png;base64,')).toBe(true);

      // 4. fill text + fill password (must redact) + type notes
      const fillName = await engine.fill({
        sessionId,
        selector: '#project-name',
        value: 'OpcOrbit-Alpha',
      });
      expect(fillName.ok).toBe(true);
      if (fillName.ok) {
        expect(fillName.redacted).toBe(false);
        expect(fillName.loggedValue).toBe('OpcOrbit-Alpha');
      }

      const fillPwd = await engine.fill({
        sessionId,
        selector: '#operator-password',
        value: secretPassword,
      });
      expect(fillPwd.ok).toBe(true);
      if (!fillPwd.ok) throw new Error('password fill failed');
      expect(fillPwd.redacted).toBe(true);
      expect(fillPwd.loggedValue).toBe(REDACTED_VALUE);

      const typedNotes = await engine.type({
        sessionId,
        selector: '#deploy-notes',
        text: 'wave1-verified',
        delayMs: 5,
      });
      expect(typedNotes.ok).toBe(true);
      if (typedNotes.ok) {
        expect(typedNotes.redacted).toBe(false);
        expect(typedNotes.loggedText).toBe('wave1-verified');
      }

      // 5. click button & 6. waitFor DOM state update
      const clicked = await engine.click({
        sessionId,
        selector: '#apply-btn',
      });
      expect(clicked.ok).toBe(true);

      const waited = await engine.waitFor({
        sessionId,
        selector: '#result-card',
        state: 'visible',
        timeoutMs: 5000,
      });
      expect(waited.ok).toBe(true);

      // Verify snapshot after fill/click: DOM updated AND password remains redacted
      const snapAfter = await engine.snapshot({ sessionId });
      expect(snapAfter.ok).toBe(true);
      if (!snapAfter.ok) throw new Error('snapshot after failed');
      expect(snapAfter.textExcerpt).toContain('APPLIED: OpcOrbit-Alpha | notes=wave1-verified | pwdLen=24');
      const pwdElement = snapAfter.elements.find((e) => e.selector === '#operator-password');
      expect(pwdElement?.value).toBe(REDACTED_VALUE);
      expect(JSON.stringify(snapAfter)).not.toContain(secretPassword);

      // 7. screenshotViewport #2 (after interaction)
      const shot2 = await engine.screenshotViewport({
        sessionId,
        label: 'after-form',
      });
      expect(shot2.ok).toBe(true);
      if (!shot2.ok) throw new Error('screenshot #2 failed');
      await verifyRealPngAndHash(shot2.screenshot.path, shot2.screenshot.sha256);

      // 8. screenshotFullPage #3 (full tall page)
      const shot3 = await engine.screenshotFullPage({
        sessionId,
        label: 'full-page-after',
      });
      expect(shot3.ok).toBe(true);
      if (!shot3.ok) throw new Error('screenshot #3 failed');
      await verifyRealPngAndHash(shot3.screenshot.path, shot3.screenshot.sha256);
      expect(shot3.screenshot.height).toBeGreaterThan(shot2.screenshot.height);

      // Hard assertion: all three SHA-256 digests are strictly pairwise distinct
      expect(shot1.screenshot.sha256).not.toBe(shot2.screenshot.sha256);
      expect(shot2.screenshot.sha256).not.toBe(shot3.screenshot.sha256);
      expect(shot1.screenshot.sha256).not.toBe(shot3.screenshot.sha256);

      // Allow async /api/missing 404 fetch to settle for telemetry verification
      await engine.waitFor({ sessionId, loadState: 'networkidle', timeoutMs: 3000 });

      // 9. previewState
      const preview = await engine.previewState({ sessionId });
      expect(preview.ok).toBe(true);
      if (!preview.ok) throw new Error('previewState failed');
      expect(preview.status).toBe('active');
      expect(preview.url).toBe(`${baseUrl}/app`);
      expect(preview.title).toBe('OpcOrbit Browser Ops Interactive Fixture');
      expect(preview.latestScreenshot?.sha256).toBe(shot3.screenshot.sha256);
      expect(preview.consoleErrorCount).toBeGreaterThanOrEqual(1);
      expect(preview.pendingNetworkFailureCount).toBeGreaterThanOrEqual(1);
      expect(preview.recentActions.length).toBeLessThanOrEqual(20);
      expect(preview.recentActions.length).toBeGreaterThanOrEqual(8);

      // Hard assertion: 100% password redaction across previewState trace and event bus
      const serializedPreview = JSON.stringify(preview);
      const serializedEvents = JSON.stringify(capturedEvents);
      expect(serializedPreview).not.toContain(secretPassword);
      expect(serializedEvents).not.toContain(secretPassword);
      expect(serializedPreview).toContain(REDACTED_VALUE);
      expect(serializedEvents).toContain(REDACTED_VALUE);

      // Emit diagnostic line with real SHA-256 values for verification output
      console.info(
        JSON.stringify({
          e2eVerification: 'real-playwright-3-screenshots',
          sha256_viewport_before: shot1.screenshot.sha256,
          sha256_viewport_after: shot2.screenshot.sha256,
          sha256_fullpage_after: shot3.screenshot.sha256,
          fullPageHeight: shot3.screenshot.height,
          viewportHeight: shot2.screenshot.height,
          consoleErrorCount: preview.consoleErrorCount,
          pendingNetworkFailureCount: preview.pendingNetworkFailureCount,
        }),
      );

      // 10. closeSession
      const closed = await engine.closeSession({ sessionId });
      expect(closed.ok).toBe(true);
      expect(closed.alreadyClosed).toBe(false);
      expect(closed.browserDisconnected).toBe(true);
      expect(closed.activeSessionsRemaining).toBe(0);
      expect(engine.getActiveSessionCount()).toBe(0);

      const afterClose = await engine.previewState({ sessionId });
      expect(afterClose.ok).toBe(false);
      if (!afterClose.ok) {
        expect(afterClose.code).toBe('SESSION_NOT_FOUND');
      }
    } finally {
      unsubscribe();
      await engine.closeSession({ sessionId });
    }
  });

  it('blocks file://, cloud metadata 169.254.169.254, and unauthorized external Submit/Pay without humanConfirmationReceipt', async () => {
    const sessionId = 'e2e-negative-guard';
    const executeTool = createBrowserOpsToolExecutor(engine);

    try {
      // Negative URL policy checks via tool executor
      const blockedFile = await executeTool('browser_open_url', {
        sessionId,
        url: 'file:///etc/passwd',
      });
      expect(blockedFile.ok).toBe(false);
      if (!blockedFile.ok) {
        expect(blockedFile.code).toBe('POLICY_URL_BLOCKED');
      }

      const blockedMetadata = await executeTool('browser_open_url', {
        sessionId,
        url: 'http://169.254.169.254/latest/meta-data/',
      });
      expect(blockedMetadata.ok).toBe(false);
      if (!blockedMetadata.ok) {
        expect(blockedMetadata.code).toBe('POLICY_URL_BLOCKED');
      }

      const blockedJs = await engine.openUrl({
        sessionId,
        url: 'javascript:alert(1)',
      });
      expect(blockedJs.ok).toBe(false);
      if (!blockedJs.ok) {
        expect(blockedJs.code).toBe('POLICY_URL_BLOCKED');
      }

      // Open real non-localhost allowlisted checkout page via Chromium host-resolver-rules
      const externalUrl = `http://checkout.opcorbit.test:${port}/checkout`;
      const openedExternal = await engine.openUrl({
        sessionId,
        url: externalUrl,
        waitUntil: 'domcontentloaded',
      });
      expect(openedExternal.ok).toBe(true);

      // Attempt external Pay/Submit click WITHOUT humanConfirmationReceipt -> MUST return NEEDS_HUMAN_CONFIRMATION
      const blockedClick = await engine.click({
        sessionId,
        selector: '#pay-submit-btn',
      });
      expect(blockedClick.ok).toBe(false);
      if (blockedClick.ok || blockedClick.code !== 'NEEDS_HUMAN_CONFIRMATION') {
        throw new Error(`Expected NEEDS_HUMAN_CONFIRMATION, got: ${JSON.stringify(blockedClick)}`);
      }
      expect(blockedClick.targetUrl).toBe(externalUrl);
      expect(blockedClick.elementSemantics.tagName).toBe('button');
      expect(blockedClick.elementSemantics.type).toBe('submit');
      expect(blockedClick.matchedSignals.length).toBeGreaterThan(0);
      await verifyRealPngAndHash(
        blockedClick.preActionScreenshot.path,
        blockedClick.preActionScreenshot.sha256,
      );

      // Confirm DOM order state did NOT change when blocked
      const snapWhileBlocked = await engine.snapshot({ sessionId });
      expect(snapWhileBlocked.ok).toBe(true);
      if (snapWhileBlocked.ok) {
        expect(snapWhileBlocked.textExcerpt).toContain('UNPAID');
        expect(snapWhileBlocked.textExcerpt).not.toContain('PAID_CONFIRMED');
      }

      // Now issue a valid server-signed receipt and retry click -> MUST succeed
      const receipt = issueHumanConfirmationReceipt(confirmationSecret, {
        sessionId,
        action: 'click',
        targetUrl: externalUrl,
        selector: '#pay-submit-btn',
        approvedBy: 'owner-approver',
      });

      const confirmedClick = await engine.click({
        sessionId,
        selector: '#pay-submit-btn',
        humanConfirmationReceipt: receipt,
      });
      expect(confirmedClick.ok).toBe(true);
      if (confirmedClick.ok) {
        expect(confirmedClick.confirmedByReceiptId).toBe(receipt.receiptId);
      }

      const snapAfterConfirm = await engine.snapshot({ sessionId });
      expect(snapAfterConfirm.ok).toBe(true);
      if (snapAfterConfirm.ok) {
        expect(snapAfterConfirm.textExcerpt).toContain('PAID_CONFIRMED');
      }
    } finally {
      const closed = await engine.closeSession({ sessionId });
      expect(closed.browserDisconnected).toBe(true);
      expect(engine.getActiveSessionCount()).toBe(0);
    }
  });

  it('immediately pauses and requests human takeover when CAPTCHA is detected (no bypass)', async () => {
    const sessionId = 'e2e-captcha-guard';
    try {
      const result = await engine.openUrl({
        sessionId,
        url: `${baseUrl}/captcha`,
        waitUntil: 'domcontentloaded',
      });
      expect(result.ok).toBe(false);
      if (result.ok || result.code !== 'CAPTCHA_HUMAN_TAKEOVER_REQUIRED') {
        throw new Error(`Expected CAPTCHA_HUMAN_TAKEOVER_REQUIRED, got: ${JSON.stringify(result)}`);
      }
      expect(result.indicators.length).toBeGreaterThan(0);
      expect(result.preActionScreenshot).not.toBeNull();
      if (result.preActionScreenshot) {
        await verifyRealPngAndHash(
          result.preActionScreenshot.path,
          result.preActionScreenshot.sha256,
        );
      }

      const preview = await engine.previewState({ sessionId });
      expect(preview.ok).toBe(true);
      if (preview.ok) {
        expect(preview.status).toBe('paused_captcha');
        expect(preview.captchaPaused).toBe(true);
      }
    } finally {
      const closed = await engine.closeSession({ sessionId });
      expect(closed.browserDisconnected).toBe(true);
      expect(engine.getActiveSessionCount()).toBe(0);
    }
  });

  it('P1-4 E2E regression: blocks CR/LF Enter-key submit bypass on single-line input and blocks DNS rebinding before navigation', async () => {
    const sessionId = 'e2e-p1-4-guard';
    const rebindEngine = new BrowserOpsEngine({
      artifactDir: tempArtifactDir,
      headless: true,
      policy: {
        allowLocalhost: true,
        allowedDomains: ['rebind.opcorbit.test'],
        dnsLookup: async () => [{ address: '10.0.0.8', family: 4 }],
      },
    });

    try {
      // 1. DNS rebinding blocked BEFORE launching navigation
      const blockedRebind = await rebindEngine.openUrl({
        sessionId,
        url: 'http://rebind.opcorbit.test/internal',
      });
      expect(blockedRebind.ok).toBe(false);
      if (!blockedRebind.ok && blockedRebind.code === 'POLICY_URL_BLOCKED') {
        expect(blockedRebind.reason).toContain('DNS rebinding blocked');
      } else {
        throw new Error(`Expected POLICY_URL_BLOCKED, got ${JSON.stringify(blockedRebind)}`);
      }

      // 2. Single-line <input> rejects \n and \r in type() and fill()
      const opened = await engine.openUrl({
        sessionId,
        url: `${baseUrl}/`,
        waitUntil: 'domcontentloaded',
      });
      expect(opened.ok).toBe(true);

      const typeBlocked = await engine.type({
        sessionId,
        selector: '#project-name',
        text: 'hello\n',
      });
      expect(typeBlocked.ok).toBe(false);
      if (!typeBlocked.ok) {
        expect(typeBlocked.code).toBe('POLICY_INPUT_BLOCKED');
      }

      const fillBlocked = await engine.fill({
        sessionId,
        selector: '#project-name',
        value: 'hello\r\nworld',
      });
      expect(fillBlocked.ok).toBe(false);
      if (!fillBlocked.ok) {
        expect(fillBlocked.code).toBe('POLICY_INPUT_BLOCKED');
      }
    } finally {
      await engine.closeSession({ sessionId });
      await rebindEngine.closeAllSessions();
    }
  });
});
