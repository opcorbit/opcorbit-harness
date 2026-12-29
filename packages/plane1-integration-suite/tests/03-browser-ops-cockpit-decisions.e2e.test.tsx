/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { issueHumanConfirmationReceipt } from '../../plane1-browser-ops/src/index.ts';
import {
  BrowserOpsDrawerTab,
  NeedsYouDecisionCard,
  evaluateDecisionSubmitResult,
} from '../../plane1-cockpit-ui/src/index';
import {
  DecisionCardService,
  DoubleConfirmRequiredError,
} from '../../plane1-isolation-and-bots/src/index.js';
import {
  createGuardedBrowserOpsEngine,
  mapDecisionCardToNeedsYouItem,
  mapPreviewStateToBrowserOpsState,
  mapSubmitDecisionResultToUiResult,
} from '../src/bridges.ts';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface TestServerHandle {
  url: string;
  getSubmittedCount: () => number;
  close: () => Promise<void>;
}

async function startLocalCheckoutServer(): Promise<TestServerHandle> {
  let submittedCount = 0;

  const server = http.createServer((req, res) => {
    if (req.url === '/api/pay' && req.method === 'POST') {
      submittedCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, orderNumber: submittedCount }));
      return;
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>OpcOrbit Checkout Integration Page</title>
  <style>
    body { font-family: sans-serif; padding: 32px; background: #ffffff; color: #111; }
    #preview-banner { margin-top: 16px; padding: 16px; border: 2px solid #222; font-size: 20px; }
    .updated { background: #111; color: #fff; }
  </style>
</head>
<body>
  <h1>受控网页结账集成页</h1>
  <form id="order-form" onsubmit="return false;">
    <input id="memo-input" type="text" placeholder="订单备注" />
    <button id="preview-btn" type="button">刷新预览</button>
    <button id="pay-submit-btn" type="submit">Submit Payment / 确认支付</button>
  </form>
  <div id="preview-banner">等待操作</div>
  <div id="pay-result">未提交</div>
  <script>
    document.getElementById('preview-btn').addEventListener('click', () => {
      const val = document.getElementById('memo-input').value;
      const banner = document.getElementById('preview-banner');
      banner.textContent = '已更新预览: ' + val;
      banner.classList.add('updated');
    });
    document.getElementById('pay-submit-btn').addEventListener('click', async () => {
      const r = await fetch('/api/pay', { method: 'POST' });
      const data = await r.json();
      document.getElementById('pay-result').textContent = '订单已支付 #' + data.orderNumber;
    });
  </script>
</body>
</html>`);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local HTTP server');
  }

  return {
    url: `http://127.0.0.1:${addr.port}/checkout`,
    getSubmittedCount: () => submittedCount,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const cleanupFns: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn();
  }
});

describe('Scenario 3 · W1-D × W1-E × W1-F: Real Playwright Browser Ops + Drawer Preview + DecisionCardService Anti-Fake-Green Two-Stage Approval', () => {
  it('captures distinct real PNG screenshots, renders BrowserOpsDrawerTab, blocks Submit/Pay until markRead -> two-stage DecisionCardService receipt -> single-use HMAC release', async () => {
    const server = await startLocalCheckoutServer();
    cleanupFns.push(() => server.close());

    const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-w1d-e-f-'));
    cleanupFns.push(async () => {
      fs.rmSync(artifactDir, { recursive: true, force: true });
    });

    const confirmationSecret = 'opcorbit_integration_test_hmac_secret_v1';
    const receiptStorePath = path.join(artifactDir, 'consumed-receipts.json');
    const { engine, receiptStorePath: resolvedStorePath } =
      createGuardedBrowserOpsEngine({
        artifactDir,
        receiptStorePath,
        headless: true,
        policy: {
          allowLocalhost: true,
          confirmationSecret,
        },
      });
    expect(resolvedStorePath).toBe(path.resolve(receiptStorePath));
    const sessionId = 'sess_browser_int_01';
    cleanupFns.push(async () => {
      await engine.closeSession({ sessionId, purgeArtifacts: true });
    });

    // 1. Open local HTTP page & take before screenshot
    const openRes = await engine.openUrl({ sessionId, url: server.url });
    expect(openRes.ok).toBe(true);

    const shotBefore = await engine.screenshotViewport({
      sessionId,
      label: 'before',
      includeInlineDataUri: true,
    });
    expect(shotBefore.ok).toBe(true);
    if (!shotBefore.ok) throw new Error('expected before screenshot');

    // Mutate page via fill + safe click, then take after screenshot
    const fillRes = await engine.fill({
      sessionId,
      selector: '#memo-input',
      value: '季度采购单-2026Q4',
    });
    expect(fillRes.ok).toBe(true);

    const previewClickRes = await engine.click({
      sessionId,
      selector: '#preview-btn',
    });
    expect(previewClickRes.ok).toBe(true);

    const shotAfter = await engine.screenshotViewport({
      sessionId,
      label: 'after',
      includeInlineDataUri: true,
    });
    expect(shotAfter.ok).toBe(true);
    if (!shotAfter.ok) throw new Error('expected after screenshot');

    // Verify real PNG magic header & distinct SHA-256 digests
    const bufBefore = fs.readFileSync(shotBefore.screenshot.path);
    const bufAfter = fs.readFileSync(shotAfter.screenshot.path);
    expect(bufBefore.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(bufAfter.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(shotBefore.screenshot.sha256).not.toBe(shotAfter.screenshot.sha256);

    // 2. Feed previewState into BrowserOpsDrawerTab contract
    const preview1 = await engine.previewState({ sessionId });
    expect(preview1.ok).toBe(true);
    if (!preview1.ok) throw new Error('expected previewState');

    const drawerState1 = mapPreviewStateToBrowserOpsState(preview1);
    const drawerHtml1 = renderToStaticMarkup(
      <BrowserOpsDrawerTab browserOps={drawerState1} />,
    );
    expect(drawerHtml1).toContain('data-testid="browser-ops-drawer-tab"');
    expect(drawerHtml1).toContain(server.url);
    expect(drawerHtml1).toContain('data:image/png;base64,');
    expect(drawerHtml1).toContain('data-testid="browser-action-trace"');

    // 3. Trigger irreversible Submit/Pay click WITHOUT confirmation -> MUST block!
    const blockedPay = await engine.click({
      sessionId,
      selector: '#pay-submit-btn',
      requireHumanConfirm: true,
    });
    expect(blockedPay.ok).toBe(false);
    if (blockedPay.ok || blockedPay.code !== 'NEEDS_HUMAN_CONFIRMATION') {
      throw new Error(`Expected NEEDS_HUMAN_CONFIRMATION, got ${JSON.stringify(blockedPay)}`);
    }
    expect(server.getSubmittedCount()).toBe(0);

    // Preview state now surfaces irreversible gate in BrowserOpsDrawerTab
    const previewBlocked = await engine.previewState({ sessionId });
    expect(previewBlocked.ok).toBe(true);
    if (!previewBlocked.ok) throw new Error('expected blocked previewState');

    const drawerBlockedState = mapPreviewStateToBrowserOpsState(
      previewBlocked,
      blockedPay,
    );
    const drawerBlockedHtml = renderToStaticMarkup(
      <BrowserOpsDrawerTab
        browserOps={drawerBlockedState}
        onConfirmIrreversible={() => {}}
      />,
    );
    expect(drawerBlockedHtml).toContain('data-testid="browser-irreversible-gate"');
    expect(drawerBlockedHtml).toContain('#pay-submit-btn');

    // 4. Route through W1-F DecisionCardService (anti-fake-green + two-stage confirmation)
    const decisionService = new DecisionCardService(3, 7);
    const createdCard = decisionService.createCard({
      botId: 'bot_ops_01',
      title: '人工放行不可逆网页支付提交',
      summary: `目标：${blockedPay.targetUrl} (${blockedPay.selector})`,
      riskLevel: 'high_irreversible',
      confirmPhrase: 'CONFIRM:PAY_SUBMIT',
    });

    // 4a. markRead MUST NEVER turn green or mint a serverReceiptId
    const readCard = decisionService.markRead({
      cardId: createdCard.id,
      actorId: 'human_approver_01',
    });
    expect(readCard.status).toBe('read');
    expect(readCard.isRead).toBe(true);
    expect(readCard.serverReceiptId).toBeNull();

    const readUiItem = mapDecisionCardToNeedsYouItem(readCard, {
      botName: '网页运维 Bot',
      targetLabel: blockedPay.selector,
    });
    const readCardHtml = renderToStaticMarkup(
      <NeedsYouDecisionCard
        decision={readUiItem}
        onSubmitDecision={async () => ({ ok: false, message: 'noop' })}
      />,
    );
    expect(readCardHtml).toContain('data-decision-state="read"');
    expect(readCardHtml).not.toContain('data-decision-state="approved_persisted"');
    expect(readCardHtml).toContain(`data-testid="high-risk-notice-${createdCard.id}"`);

    // 4b. Single-step approve without double confirm MUST be rejected
    expect(() =>
      decisionService.submitDecision({
        cardId: createdCard.id,
        action: 'approve',
        actorId: 'human_approver_01',
        expectedVersion: readCard.version,
        expectedPolicyEpoch: decisionService.getCurrentPolicyEpoch(),
      }),
    ).toThrow(DoubleConfirmRequiredError);

    // 4c. Two-stage confirm yields authoritative serverReceiptId
    const challenge = decisionService.initiateDoubleConfirm(createdCard.id);
    const settled = decisionService.submitDecision({
      cardId: createdCard.id,
      action: 'approve',
      actorId: 'human_approver_01',
      expectedVersion: readCard.version,
      expectedPolicyEpoch: decisionService.getCurrentPolicyEpoch(),
      doubleConfirm: {
        firstConfirmToken: challenge.firstConfirmToken,
        secondConfirmPhrase: challenge.expectedConfirmPhrase,
      },
    });
    expect(settled.card.status).toBe('approved_persisted');
    expect(settled.serverReceiptId).toMatch(/^rcpt_e3_/);

    // The decision is durable while execution evidence is still pending.
    const uiSubmitResult = mapSubmitDecisionResultToUiResult(settled);
    const evaluated = evaluateDecisionSubmitResult(uiSubmitResult);
    expect(evaluated.nextState).toBe('recorded_execution_pending');
    expect(evaluated.receipt?.receiptId).toBe(settled.serverReceiptId);

    const approvedUiItem = mapDecisionCardToNeedsYouItem(settled.card, {
      botName: '网页运维 Bot',
      targetLabel: blockedPay.selector,
    });
    const approvedHtml = renderToStaticMarkup(
      <NeedsYouDecisionCard
        decision={approvedUiItem}
        onSubmitDecision={async () => uiSubmitResult}
      />,
    );
    expect(approvedHtml).toContain('data-decision-state="recorded_execution_pending"');
    expect(approvedHtml).toContain(settled.serverReceiptId);

    // 5. Issue single-use HMAC HumanConfirmationReceipt bound to serverReceiptId & release action
    const receipt = issueHumanConfirmationReceipt(confirmationSecret, {
      receiptId: settled.serverReceiptId,
      sessionId: blockedPay.requiredConfirmationPayload.sessionId,
      action: blockedPay.requiredConfirmationPayload.action,
      targetUrl: blockedPay.requiredConfirmationPayload.targetUrl,
      selector: blockedPay.requiredConfirmationPayload.selector,
      approvedBy: 'human_approver_01',
    });

    const releasedPay = await engine.click({
      sessionId,
      selector: '#pay-submit-btn',
      requireHumanConfirm: true,
      humanConfirmationReceipt: receipt,
    });
    expect(releasedPay.ok).toBe(true);
    if (!releasedPay.ok) throw new Error('expected released click to succeed');
    expect(releasedPay.confirmedByReceiptId).toBe(settled.serverReceiptId);

    // Wait briefly for browser fetch('/api/pay') to complete
    const waitRes = await engine.waitFor({
      sessionId,
      selector: 'text=订单已支付 #1',
      timeoutMs: 5_000,
    });
    expect(waitRes.ok).toBe(true);
    expect(server.getSubmittedCount()).toBe(1);

    // 6. Replaying the same single-use receipt MUST fail closed (both in-memory AND across restarted engine via FileBackedConsumedReceiptStore)
    const replayedPay = await engine.click({
      sessionId,
      selector: '#pay-submit-btn',
      requireHumanConfirm: true,
      humanConfirmationReceipt: receipt,
    });
    expect(replayedPay.ok).toBe(false);
    if (!replayedPay.ok) {
      expect(replayedPay.code).toBe('INVALID_CONFIRMATION_RECEIPT');
    }
    expect(server.getSubmittedCount()).toBe(1);

    const closed = await engine.closeSession({ sessionId, purgeArtifacts: false });
    expect(closed.ok).toBe(true);

    // Restarted BrowserOpsEngine constructed via bridges.ts default FileBackedConsumedReceiptStore MUST also block replay
    const { engine: restartedEngine } = createGuardedBrowserOpsEngine({
      artifactDir,
      headless: true,
      policy: {
        allowLocalhost: true,
        confirmationSecret,
      },
    });
    expect(fs.existsSync(resolvedStorePath)).toBe(true);
    cleanupFns.push(async () => {
      await restartedEngine.closeAllSessions({ purgeArtifacts: true });
    });

    const reopened = await restartedEngine.openUrl({ sessionId, url: server.url });
    expect(reopened.ok).toBe(true);
    const crossRestartReplay = await restartedEngine.click({
      sessionId,
      selector: '#pay-submit-btn',
      requireHumanConfirm: true,
      humanConfirmationReceipt: receipt,
    });
    expect(crossRestartReplay.ok).toBe(false);
    if (!crossRestartReplay.ok) {
      expect(crossRestartReplay.code).toBe('INVALID_CONFIRMATION_RECEIPT');
    }
    expect(server.getSubmittedCount()).toBe(1);
  });
});
