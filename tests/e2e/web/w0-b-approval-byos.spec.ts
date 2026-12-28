import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { Pool } from 'pg';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import { authenticateSessionCookie } from './auth-helper';

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function attachConsoleAndPageErrorCollectors(page: Page): {
  consoleErrors: string[];
  pageErrors: string[];
} {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  return { consoleErrors, pageErrors };
}

async function computeBannerContrastRatio(page: Page): Promise<number> {
  return page.evaluate(() => {
    const banner = document.querySelector<HTMLElement>(
      '[data-testid="byos-persistent-banner"]',
    );
    const notice = document.querySelector<HTMLElement>(
      '[data-testid="byos-notice-text"]',
    );
    if (!banner || !notice) return 0;

    const parseRgb = (cssColor: string): [number, number, number] => {
      const m = cssColor.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return [0, 0, 0];
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    };
    const lum = ([r, g, b]: [number, number, number]): number => {
      const channels = [r, g, b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return (
        0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
      );
    };

    const fg = parseRgb(getComputedStyle(notice).color);
    const bg = parseRgb(getComputedStyle(banner).backgroundColor);
    const l1 = lum(fg);
    const l2 = lum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  });
}

async function assertStickyByosBannerAtScroll(
  page: Page,
  targetScrollY: number,
): Promise<void> {
  // Ensure page is tall enough for genuine >= targetScrollY scrolling
  await page.evaluate((minY) => {
    const neededHeight = minY + window.innerHeight + 300;
    if (document.documentElement.scrollHeight < neededHeight) {
      let spacer = document.getElementById('w0b-scroll-test-spacer');
      if (!spacer) {
        spacer = document.createElement('div');
        spacer.id = 'w0b-scroll-test-spacer';
        spacer.setAttribute('aria-hidden', 'true');
        document.body.appendChild(spacer);
      }
      spacer.style.height = `${neededHeight - document.documentElement.scrollHeight + 120}px`;
    }
    window.scrollTo(0, minY);
  }, targetScrollY);

  await page.waitForFunction(
    (expectedY) => window.scrollY >= expectedY - 4,
    targetScrollY,
  );

  const banner = page.getByTestId('byos-persistent-banner');
  const noticeText = page.getByTestId('byos-notice-text');

  await expect(banner).toBeVisible();
  await expect(noticeText).toBeVisible();

  const text = (await noticeText.innerText()).trim();
  expect(text).toBe(INTERNAL_SELF_USE_NOTICE);
  expect(text.length).toBe(54);

  const box = await banner.boundingBox();
  expect(box).not.toBeNull();
  const viewport = page.viewportSize()!;
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeLessThanOrEqual(8);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
  expect(box!.width).toBeGreaterThanOrEqual(Math.min(viewport.width, 320));

  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

  const contrast = await computeBannerContrastRatio(page);
  expect(contrast).toBeGreaterThanOrEqual(4.5);
}

test.describe('W0-B Regression: Real Server Approval Persistence (R0-01) & Sticky BYOS 54-Char Top Banner (R0-04)', () => {
  test('R0-01 Positive: strict two-stage approval persists on server with real receipt across full reload, plus real download receipt & reopen check', async ({
    page,
  }, testInfo) => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `opcorbit-w0b-pos-${testInfo.project.name}-`),
    );
    try {
      const { consoleErrors, pageErrors } =
        attachConsoleAndPageErrorCollectors(page);

      await authenticateSessionCookie(page, 'reviewer_b');
      await page.goto('/deliverables', { waitUntil: 'networkidle' });

      await expect(page.getByText('服务端实时落库')).toBeVisible();

      // Generate a brand-new server draft (draft_pending_review) bound to the active server release
      const createDraftResponsePromise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/v1/deliverables') &&
          res.request().method() === 'POST' &&
          !res.url().includes('/approve') &&
          !res.url().includes('/return') &&
          !res.url().includes('/redraft'),
      );
      await page.getByTestId('generate-draft-from-release-btn').click();
      const createDraftRes = await createDraftResponsePromise;
      expect(createDraftRes.status()).toBe(201);
      const createdJson = (await createDraftRes.json()) as {
        data: { deliverable: { record: { draftId: string; version: number } } };
      };
      const createdDraftId = createdJson.data.deliverable.record.draftId;
      expect(createdDraftId).toMatch(/^drf_/);

      const draftCard = page.getByTestId('active-draft-card');
      await expect(draftCard).toHaveAttribute('data-draft-id', createdDraftId);
      await expect(draftCard).toHaveAttribute(
        'data-draft-status',
        'draft_pending_review',
      );

      // Strict non-skippable two-stage check: Stage 2 and Submit MUST be disabled before Stage 1
      await expect(page.getByTestId('approve-stage1-btn')).toBeEnabled();
      await expect(page.getByTestId('approve-stage2-btn')).toBeDisabled();
      await expect(page.getByTestId('approve-submit-btn')).toBeDisabled();
      await expect(page.getByTestId('approval-success-banner')).toHaveCount(0);

      const shotPendingPath = path.join(tmpDir, '01-pending-approval.png');
      await page.screenshot({ path: shotPendingPath, fullPage: false });

      // Stage 1 confirmation unlocks Stage 2, while final Submit stays disabled
      await page.getByTestId('approve-stage1-btn').click();
      await expect(page.getByTestId('approve-stage2-btn')).toBeEnabled();
      await expect(page.getByTestId('approve-submit-btn')).toBeDisabled();

      // Stage 2 confirmation unlocks Submit
      await page.getByTestId('approve-stage2-btn').click();
      await expect(page.getByTestId('approve-submit-btn')).toBeEnabled();

      // Submit real approval -> expect real POST /approve AND mandatory GET re-read
      const approvePostPromise = page.waitForResponse(
        (res) =>
          res.url().includes(`/api/v1/deliverables/${createdDraftId}/approve`) &&
          res.request().method() === 'POST',
      );
      const rereadGetPromise = page.waitForResponse(
        (res) =>
          res.url().endsWith(`/api/v1/deliverables/${createdDraftId}`) &&
          res.request().method() === 'GET',
      );

      await page.getByTestId('approve-submit-btn').click();

      const approvePostRes = await approvePostPromise;
      expect(approvePostRes.status()).toBe(200);
      const approveReqBody = JSON.parse(
        approvePostRes.request().postData() ?? '{}',
      ) as Record<string, unknown>;
      expect(approveReqBody['projectId']).toBe('proj_synth_pilot_a');
      expect(typeof approveReqBody['expectedRenderedSha256']).toBe('string');
      expect(approveReqBody['ifMatchVersion']).toBe(
        createdJson.data.deliverable.record.version,
      );
      expect(typeof approveReqBody['expectedControlEpoch']).toBe('number');
      expect(Number(approveReqBody['expectedControlEpoch'])).toBeGreaterThanOrEqual(
        1,
      );

      const approvePostJson = (await approvePostRes.json()) as {
        data: {
          approvalSigned?: boolean;
          serverReceipt?: { receiptId?: string };
          deliverable?: {
            approvalDecision?: { decisionId?: string; receiptId?: string };
          };
        };
      };
      expect(approvePostJson.data.approvalSigned).toBe(true);
      const expectedReceiptId = approvePostJson.data.serverReceipt?.receiptId;
      expect(expectedReceiptId).toBeTruthy();
      expect(expectedReceiptId).not.toBe(
        approvePostJson.data.deliverable?.approvalDecision?.decisionId,
      );
      expect(approvePostJson.data.deliverable?.approvalDecision?.receiptId).toBe(
        expectedReceiptId,
      );

      const rereadRes = await rereadGetPromise;
      expect(rereadRes.status()).toBe(200);

      await expect(draftCard).toHaveAttribute(
        'data-draft-status',
        'approved_internal_only',
      );
      await expect(page.getByTestId('approval-success-banner')).toBeVisible();
      await expect(page.getByTestId('approval-server-receipt-id')).toContainText(
        expectedReceiptId!,
      );

      // Grok P1-10: When running against live PostgreSQL 18, verify the exact displayed receiptId
      // is durably persisted in PG18 `approval_receipts` and `deliverable_drafts`!
      const pgUrl = process.env.DATABASE_URL ?? process.env.DATABASE_URL_TEST;
      if (pgUrl) {
        const pgPool = new Pool({ connectionString: pgUrl, max: 1 });
        try {
          const rcptRes = await pgPool.query<{
            receipt_id: string;
            resource_type: string;
            resource_id: string;
          }>(
            `SELECT receipt_id, resource_type, resource_id FROM approval_receipts WHERE receipt_id = $1`,
            [expectedReceiptId!],
          );
          expect(rcptRes.rows).toHaveLength(1);
          expect(rcptRes.rows[0]!.resource_type).toBe('deliverable_draft');
          expect(rcptRes.rows[0]!.resource_id).toBe(createdDraftId);

          const drfRes = await pgPool.query<{
            status: string;
            approval_receipt_id: string | null;
          }>(
            `SELECT status, approval_receipt_id FROM deliverable_drafts WHERE id = $1`,
            [createdDraftId],
          );
          expect(drfRes.rows).toHaveLength(1);
          expect(drfRes.rows[0]!.status).toBe('approved_internal_only');
          expect(drfRes.rows[0]!.approval_receipt_id).toBe(expectedReceiptId!);
        } finally {
          await pgPool.end();
        }
      }

      const shotApprovedPath = path.join(tmpDir, '02-approved-persisted.png');
      await page.screenshot({ path: shotApprovedPath, fullPage: false });
      expect(sha256File(shotApprovedPath)).not.toBe(
        sha256File(shotPendingPath),
      );

      // Full page reload MUST preserve approved status and exact server receiptId from backend
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.getByText('服务端实时落库')).toBeVisible();
      await expect(page.getByTestId('active-draft-card')).toHaveAttribute(
        'data-draft-id',
        createdDraftId,
      );
      await expect(page.getByTestId('active-draft-card')).toHaveAttribute(
        'data-draft-status',
        'approved_internal_only',
      );
      await expect(page.getByTestId('approval-success-banner')).toBeVisible();
      await expect(page.getByTestId('approval-server-receipt-id')).toContainText(
        expectedReceiptId!,
      );

      // Grok P1-10: Re-verify after full reload that PG18 still holds the exact receiptId
      if (pgUrl) {
        const pgPool = new Pool({ connectionString: pgUrl, max: 1 });
        try {
          const rcptRes = await pgPool.query<{
            receipt_id: string;
            resource_type: string;
            resource_id: string;
          }>(
            `SELECT receipt_id, resource_type, resource_id FROM approval_receipts WHERE receipt_id = $1`,
            [expectedReceiptId!],
          );
          expect(rcptRes.rows).toHaveLength(1);
          expect(rcptRes.rows[0]!.resource_type).toBe('deliverable_draft');
          expect(rcptRes.rows[0]!.resource_id).toBe(createdDraftId);

          const drfRes = await pgPool.query<{
            status: string;
            approval_receipt_id: string | null;
          }>(
            `SELECT status, approval_receipt_id FROM deliverable_drafts WHERE id = $1`,
            [createdDraftId],
          );
          expect(drfRes.rows).toHaveLength(1);
          expect(drfRes.rows[0]!.status).toBe('approved_internal_only');
          expect(drfRes.rows[0]!.approval_receipt_id).toBe(expectedReceiptId!);
        } finally {
          await pgPool.end();
        }
      }

      // Real server download receipt + real server reopen verification
      const dlPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/v1/artifacts/') &&
          res.url().includes('mode=download') &&
          res.request().method() === 'GET',
      );
      await page.getByTestId('download-artifact-btn').click();
      const dlRes = await dlPromise;
      expect(dlRes.status()).toBe(200);

      const dlReceiptText = await page
        .getByTestId('download-server-receipt-id')
        .innerText();
      expect(dlReceiptText).toMatch(/rcpt_[a-f0-9]+/i);

      await page.getByTestId('verify-reopen-match-btn').click();
      await expect(page.getByTestId('reopen-verification-result')).toContainText(
        '服务端重开校验通过',
      );

      const tamperResPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/verify-reopen') &&
          res.request().method() === 'POST',
      );
      await page.getByTestId('verify-reopen-tamper-btn').click();
      const tamperRes = await tamperResPromise;
      expect(tamperRes.status()).toBe(409);
      await expect(page.getByTestId('reopen-verification-result')).toContainText(
        '禁止标记为已安全保存',
      );

      // Filter only the intentional HTTP 409 browser resource log from the tamper negative probe
      const unexpectedConsoleErrors = consoleErrors.filter(
        (msg) => !msg.includes('status of 409'),
      );
      expect(unexpectedConsoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('R0-01 Strict Negatives: offline, 409 conflict, 403 revoked/forbidden, missing server receipt, and 401 never show success or forge receipts', async ({
    page,
  }, testInfo) => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `opcorbit-w0b-neg-${testInfo.project.name}-`),
    );
    try {
      await authenticateSessionCookie(page, 'reviewer_b');
      await page.goto('/deliverables', { waitUntil: 'networkidle' });
      await expect(page.getByText('服务端实时落库')).toBeVisible();

      // Create a fresh pending draft on the real server
      const createDraftResPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/v1/deliverables') &&
          res.request().method() === 'POST' &&
          !res.url().includes('/approve'),
      );
      await page.getByTestId('generate-draft-from-release-btn').click();
      const createRes = await createDraftResPromise;
      expect(createRes.status()).toBe(201);
      const {
        data: {
          deliverable: {
            record: { draftId, version: draftVersion, renderedSha256: draftSha256 },
          },
        },
      } = (await createRes.json()) as {
        data: {
          deliverable: {
            record: { draftId: string; version: number; renderedSha256: string };
          };
        };
      };

      const draftCard = page.getByTestId('active-draft-card');
      await expect(draftCard).toHaveAttribute('data-draft-id', draftId);
      await expect(draftCard).toHaveAttribute(
        'data-draft-status',
        'draft_pending_review',
      );

      const approvePattern = `**/api/v1/deliverables/${draftId}/approve`;

      // Complete two-stage confirmation
      await page.getByTestId('approve-stage1-btn').click();
      await page.getByTestId('approve-stage2-btn').click();

      // 1) Network offline
      await page.route(approvePattern, async (route) => {
        await route.abort('internetdisconnected');
      });
      await page.getByTestId('approve-submit-btn').click();
      await expect(page.getByTestId('approval-error-banner')).toBeVisible();
      await expect(page.getByTestId('approval-error-banner')).toContainText(
        'NETWORK_UNAVAILABLE',
      );
      await expect(page.getByTestId('approval-success-banner')).toHaveCount(0);
      await expect(page.getByTestId('approval-server-receipt-id')).toHaveCount(
        0,
      );
      await expect(draftCard).toHaveAttribute(
        'data-draft-status',
        'draft_pending_review',
      );
      const shotOfflinePath = path.join(tmpDir, '01-neg-offline.png');
      await page.screenshot({ path: shotOfflinePath, fullPage: false });
      await page.unroute(approvePattern);

      // 2) HTTP 409 Version/Invalidated Conflict
      await page.route(approvePattern, async (route) => {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: false,
            status: 409,
            code: 'CONFLICT_PARAMS_OR_INVALIDATED',
            message: '草稿版本冲突，上游依据已变更',
            requestId: 'req_neg_409',
            operationId: null,
            clearClientCache: false,
          }),
        });
      });
      await page.getByTestId('approve-submit-btn').click();
      await expect(page.getByTestId('approval-error-banner')).toBeVisible();
      await expect(page.getByTestId('approval-error-banner')).toContainText(
        'HTTP 409',
      );
      await expect(page.getByTestId('approval-success-banner')).toHaveCount(0);
      await expect(draftCard).toHaveAttribute(
        'data-draft-status',
        'draft_pending_review',
      );
      // 409 resets confirmation so stale confirmation cannot be blindly reused
      await expect(page.getByTestId('approve-submit-btn')).toBeDisabled();
      const shot409Path = path.join(tmpDir, '02-neg-409.png');
      await page.screenshot({ path: shot409Path, fullPage: false });
      expect(sha256File(shot409Path)).not.toBe(sha256File(shotOfflinePath));
      await page.unroute(approvePattern);

      // Re-confirm for next negative tests
      await page.getByTestId('approve-stage1-btn').click();
      await page.getByTestId('approve-stage2-btn').click();

      // 3) HTTP 403 Forbidden / Revoked Privilege
      await page.route(approvePattern, async (route) => {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: false,
            status: 403,
            code: 'FORBIDDEN_ACTION',
            message: '当前角色无权核准或权限已被撤回',
            requestId: 'req_neg_403',
            operationId: null,
            clearClientCache: false,
          }),
        });
      });
      await page.getByTestId('approve-submit-btn').click();
      await expect(page.getByTestId('approval-error-banner')).toBeVisible();
      await expect(page.getByTestId('approval-error-banner')).toContainText(
        'HTTP 403',
      );
      await expect(page.getByTestId('approval-success-banner')).toHaveCount(0);
      await expect(draftCard).toHaveAttribute(
        'data-draft-status',
        'draft_pending_review',
      );
      await page.unroute(approvePattern);

      // 4) HTTP 200 Missing Server Signed Receipt (approvalDecision: null)
      await page.route(approvePattern, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            requestId: 'req_neg_no_receipt',
            data: {
              deliverable: {
                record: {
                  draftId,
                  tenantId: 'tenant_synth_001',
                  projectId: 'proj_synth_pilot_a',
                  opportunityId: 'opp_alpha_001',
                  releaseId: 'rel_alpha_visible_001',
                  artifactId: 'art_alpha_visible_001',
                  version: draftVersion,
                  status: 'approved_internal_only',
                  title: '合成单页',
                  sections: [
                    {
                      sectionKey: 'service_overview',
                      heading: '服务概览',
                      bodyMarkdown: '内容',
                    },
                  ],
                  renderedSha256: draftSha256,
                  evidenceVersion: 1,
                  policyEpoch: 1,
                  returnReason: null,
                  reviewerActorId: 'reviewer_b',
                  updatedAt: new Date().toISOString(),
                },
                markdown: '# 合成单页',
                approvalDecision: null,
              },
            },
          }),
        });
      });
      await page.getByTestId('approve-submit-btn').click();
      await expect(page.getByTestId('approval-error-banner')).toBeVisible();
      await expect(page.getByTestId('approval-error-banner')).toContainText(
        'MISSING_SERVER_APPROVAL_RECEIPT',
      );
      await expect(page.getByTestId('approval-success-banner')).toHaveCount(0);
      await expect(page.getByTestId('approval-server-receipt-id')).toHaveCount(
        0,
      );
      await expect(draftCard).toHaveAttribute(
        'data-draft-status',
        'draft_pending_review',
      );
      await page.unroute(approvePattern);

      // 5) HTTP 401 Session Revoked -> immediate screen clear & zero success
      await page.route(approvePattern, async (route) => {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: false,
            status: 401,
            code: 'UNAUTHENTICATED_CLEAR_SCREEN',
            message: '会话已撤权，立即清屏',
            requestId: 'req_neg_401',
            operationId: null,
            clearClientCache: true,
          }),
        });
      });
      await page.getByTestId('approve-submit-btn').click();
      await expect(page.getByTestId('deliverables-revoked-alert')).toBeVisible();
      await expect(page.getByTestId('approval-success-banner')).toHaveCount(0);
      const shot401Path = path.join(tmpDir, '03-neg-401-cleared.png');
      await page.screenshot({ path: shot401Path, fullPage: false });
      expect(sha256File(shot401Path)).not.toBe(sha256File(shot409Path));
      await page.unroute(approvePattern);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('R0-04 Persistent BYOS 54-char top banner stays visible at viewport top across 2000px+ scroll, focus mode, and large font', async ({
    page,
  }, testInfo) => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `opcorbit-w0b-byos-${testInfo.project.name}-`),
    );
    try {
      const { consoleErrors, pageErrors } =
        attachConsoleAndPageErrorCollectors(page);

      await authenticateSessionCookie(page, 'approver_a');

      // 1) /deliverables long scroll 2000px+
      await page.goto('/deliverables', { waitUntil: 'networkidle' });
      const shotTopPath = path.join(tmpDir, '01-deliverables-top.png');
      await page.screenshot({ path: shotTopPath, fullPage: false });

      await assertStickyByosBannerAtScroll(page, 2000);
      const shotScrolledPath = path.join(
        tmpDir,
        '02-deliverables-scrolled-2000.png',
      );
      await page.screenshot({ path: shotScrolledPath, fullPage: false });
      expect(sha256File(shotScrolledPath)).not.toBe(sha256File(shotTopPath));

      // 2) Focus mode + 2000px+ scroll on /deliverables
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.getByRole('button', { name: '切换专注视图' }).click();
      await assertStickyByosBannerAtScroll(page, 2000);
      const shotFocusPath = path.join(tmpDir, '03-deliverables-focus-2000.png');
      await page.screenshot({ path: shotFocusPath, fullPage: false });
      if ((page.viewportSize()?.width ?? 0) > 980) {
        expect(sha256File(shotFocusPath)).not.toBe(sha256File(shotScrolledPath));
      }
      await page.keyboard.press('Escape');

      // 3) Large font (20px root) + 2000px+ scroll on /today
      await page.goto('/today', { waitUntil: 'networkidle' });
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '20px';
      });
      await assertStickyByosBannerAtScroll(page, 2000);
      const shotLargeFontPath = path.join(tmpDir, '04-today-largefont-2000.png');
      await page.screenshot({ path: shotLargeFontPath, fullPage: false });
      expect(sha256File(shotLargeFontPath)).not.toBe(
        sha256File(shotScrolledPath),
      );

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
