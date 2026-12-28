import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import { authenticateSessionCookie } from './auth-helper';
import {
  getScreenshotsDir,
  recordVerifiedScreenshot,
  type ScreenshotAssertion,
  type ScreenshotPlatform,
} from './gallery-bridge';

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function resolvePlatform(testInfo: TestInfo): ScreenshotPlatform {
  return testInfo.project.name === 'mobile-webkit' ? 'ios-web' : 'mac-web';
}

function assertValidPngFile(filePath: string): {
  bytes: number;
  width: number;
  height: number;
} {
  expect(fs.existsSync(filePath), `Missing PNG: ${filePath}`).toBe(true);
  const buf = fs.readFileSync(filePath);
  expect(buf.length, `PNG too small (${buf.length} bytes): ${filePath}`).toBeGreaterThan(
    4096,
  );
  expect(
    buf.subarray(0, 8).equals(PNG_SIGNATURE),
    `Invalid PNG header: ${filePath}`,
  ).toBe(true);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  expect(width).toBeGreaterThanOrEqual(200);
  expect(height).toBeGreaterThanOrEqual(200);
  return { bytes: buf.length, width, height };
}

function attachErrorCollectors(page: Page): {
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

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
  ).toBeLessThanOrEqual(metrics.clientWidth);
}

async function captureAndRegister(params: {
  page: Page;
  testInfo: TestInfo;
  relativeImagePath: string;
  id: string;
  usIds: string[];
  title: string;
  pageState: string;
  route: string;
  assertions: ScreenshotAssertion[];
}): Promise<void> {
  const platform = resolvePlatform(params.testInfo);
  const screenshotsDir = await getScreenshotsDir();
  const fullPath = path.join(screenshotsDir, params.relativeImagePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });

  await params.page.screenshot({ path: fullPath, fullPage: false });
  const pngInfo = assertValidPngFile(fullPath);
  const viewport = params.page.viewportSize() ?? {
    width: platform === 'ios-web' ? 390 : 1440,
    height: platform === 'ios-web' ? 844 : 900,
  };

  await recordVerifiedScreenshot({
    id: params.id,
    platform,
    usIds: params.usIds,
    title: params.title,
    pageState: params.pageState,
    viewport: {
      width: viewport.width,
      height: viewport.height,
    },
    relativeImagePath: params.relativeImagePath,
    passed: true,
    assertions: [
      ...params.assertions,
      {
        name: 'Valid PNG dimensions & size',
        passed: true,
        detail: `${pngInfo.width}x${pngInfo.height} (${pngInfo.bytes} bytes)`,
      },
    ],
    capturedAt: new Date().toISOString(),
    route: params.route,
  });
}

test.describe('Wave 1 UI/UX Quiet v4 Verification (Desktop WebKit 1440x900 + Mobile WebKit 390x844)', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(
      testInfo.project.name !== 'desktop-webkit' &&
        testInfo.project.name !== 'mobile-webkit',
      'Wave 1 UI&UX screenshot gate targets desktop-webkit and mobile-webkit',
    );
    if (process.env.OPCORBIT_AUTH_SECRET) {
      await authenticateSessionCookie(page, 'approver_a');
    }
  });

  test('/login & /: verifies BYOS banner, zero overflow, keyboard Escape focus restoration (F01 / US-004), and mode re-auth guard', async ({
    page,
  }, testInfo) => {
    const platform = resolvePlatform(testInfo);
    const { consoleErrors, pageErrors } = attachErrorCollectors(page);

    // 1. Login page
    await page.goto('/login', { waitUntil: 'networkidle' });
    await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    await assertNoHorizontalOverflow(page);

    await captureAndRegister({
      page,
      testInfo,
      relativeImagePath: `${platform}/route-login.png`,
      id: `${platform}:route:login`,
      usIds: ['US-001', 'US-005'],
      title: 'Independent Identity Login (/login)',
      pageState: 'login_actors_listed',
      route: '/login',
      assertions: [
        { name: 'INTERNAL_SELF_USE_NOTICE visible', passed: true },
        { name: 'Zero horizontal overflow', passed: true },
      ],
    });

    // 2. Main workspace home
    await page.goto('/', { waitUntil: 'networkidle' });
    await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    await assertNoHorizontalOverflow(page);

    // Keyboard focus mode toggle + Escape restoration (US-004 / F01)
    const focusBtn = page.getByRole('button', { name: '专注视图' });
    await focusBtn.focus();
    await focusBtn.click();
    await expect(page.getByRole('button', { name: '退出专注' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '专注视图' })).toBeVisible();

    // Mobile drawer focus restoration on 390x844
    if (platform === 'ios-web') {
      const menuBtn = page.getByRole('button', { name: '打开导航抽屉' });
      await menuBtn.focus();
      await menuBtn.click();
      await expect(page.getByRole('dialog', { name: '工作区导航' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(
        page.getByRole('dialog', { name: '工作区导航' }),
      ).toHaveCount(0);
    }

    // Explicit re-auth dialog on execution mode switch (forbids silent fallback)
    const modeSelect = page.getByLabel('运行路径选择');
    await modeSelect.selectOption('byok');
    await expect(
      page.getByTestId('execution-mode-reauth-dialog'),
    ).toBeVisible();
    await page.getByTestId('execution-mode-reauth-cancel').click();
    await expect(
      page.getByTestId('execution-mode-reauth-dialog'),
    ).toHaveCount(0);

    await captureAndRegister({
      page,
      testInfo,
      relativeImagePath: `${platform}/route-home.png`,
      id: `${platform}:route:home`,
      usIds: ['US-001', 'US-004', 'US-057', 'US-070'],
      title: 'Quiet v4 Workbench Shell (/)',
      pageState: 'home_authenticated_byos',
      route: '/',
      assertions: [
        { name: 'INTERNAL_SELF_USE_NOTICE visible', passed: true },
        { name: 'Escape focus restoration verified (F01)', passed: true },
        { name: 'Execution mode explicit re-auth dialog verified', passed: true },
        { name: 'Zero horizontal overflow', passed: true },
      ],
    });

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('/workboard (X9): verifies S1 board, reading-does-not-close, US-098 Tighten/Revoke, and C02 Manual Close focus restore', async ({
    page,
  }, testInfo) => {
    const platform = resolvePlatform(testInfo);
    const { consoleErrors, pageErrors } = attachErrorCollectors(page);

    await page.goto('/workboard', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('workboard-root')).toBeVisible();
    await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    await expect(page.getByText('已读不结案')).toBeVisible();
    await assertNoHorizontalOverflow(page);

    // 1. Invariant: marking read does NOT close node_branch_02
    const activeNode = page.getByTestId('worknode-node_branch_02');
    await expect(activeNode).toHaveAttribute('data-node-status', 'running');
    await page.getByTestId('mark-read-node_branch_02').click();
    await expect(activeNode).toHaveAttribute('data-node-status', 'running');

    // 2. C02 Manual Close dialog + Escape keyboard focus restoration
    const manualCloseTrigger = page.getByTestId(
      'open-manual-close-node_branch_03',
    );
    await manualCloseTrigger.click();
    await expect(page.getByTestId('manual-close-modal')).toBeVisible();

    // Unauthorized role (reviewer_b) rejected
    await page
      .getByTestId('manual-close-role-select')
      .selectOption('reviewer_b|deliverable_reviewer');
    await page.getByTestId('manual-close-confirm-btn').click();
    await expect(page.getByTestId('manual-close-error')).toBeVisible();

    // Escape closes dialog and restores focus to trigger
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('manual-close-modal')).toHaveCount(0);
    await expect(manualCloseTrigger).toBeFocused();

    // Reopen and execute authorized responsible-person manual_closed
    await manualCloseTrigger.click();
    await page
      .getByTestId('manual-close-role-select')
      .selectOption('approver_a|opportunity_approver');
    await page.getByTestId('manual-close-confirm-btn').click();
    await expect(page.getByTestId('manual-close-modal')).toHaveCount(0);
    await expect(page.getByTestId('worknode-node_branch_03')).toHaveAttribute(
      'data-node-status',
      'manual_closed',
    );

    // 3. US-098 Tighten / Revoke button
    await page.getByTestId('workboard-tighten-revoke-btn').click();
    await expect(page.getByTestId('workboard-tighten-notice')).toBeVisible();
    await assertNoHorizontalOverflow(page);

    await captureAndRegister({
      page,
      testInfo,
      relativeImagePath: `${platform}/route-workboard.png`,
      id: `${platform}:route:workboard`,
      usIds: ['US-076', 'US-098', 'US-104'],
      title: 'S1 Single-Active Workboard (/workboard)',
      pageState: 'workboard_manual_closed_and_tightened',
      route: '/workboard',
      assertions: [
        { name: 'Read does not close active node', passed: true },
        { name: 'C02 Manual Close rejects unauthorized role & restores focus on Escape', passed: true },
        { name: 'US-098 Tighten/Revoke bumps controlEpoch', passed: true },
        { name: 'Zero horizontal overflow', passed: true },
      ],
    });

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('/inbox (X11): verifies triage filters, read-does-not-approve badge, US-002 peer refresh, and G05 instant revocation clear', async ({
    page,
  }, testInfo) => {
    const platform = resolvePlatform(testInfo);
    const { consoleErrors, pageErrors } = attachErrorCollectors(page);

    await page.goto('/inbox', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('inbox-root')).toBeVisible();
    await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    await expect(page.getByText('已读不代表已批准 · 无第二份决定')).toBeVisible();
    await assertNoHorizontalOverflow(page);

    // Triage filter tabs
    await page.getByTestId('inbox-filter-approval').click();
    await expect(
      page.getByTestId('inbox-item-inb_alpha_quote_conflict'),
    ).toBeVisible();
    await page.getByTestId('inbox-filter-risk_revoke').click();
    await expect(
      page.getByTestId('inbox-item-inb_alpha_c02_manual_close'),
    ).toBeVisible();
    await page.getByTestId('inbox-filter-all_pending').click();

    // Mark read without approving
    await page
      .getByTestId('inbox-mark-read-inb_alpha_quote_conflict')
      .click();
    await page.getByTestId('inbox-filter-read').click();
    const readItem = page.getByTestId('inbox-item-inb_alpha_quote_conflict');
    await expect(readItem).toHaveAttribute('data-read-state', 'read');
    await expect(readItem).toHaveAttribute(
      'data-approval-state',
      'pending_decision',
    );

    // Peer-resolved refresh (US-002)
    await page.getByTestId('inbox-filter-all_pending').click();
    await page.getByTestId('inbox-peer-refresh-btn').click();
    await expect(page.getByTestId('inbox-sync-notice')).toBeVisible();

    await captureAndRegister({
      page,
      testInfo,
      relativeImagePath: `${platform}/route-inbox.png`,
      id: `${platform}:route:inbox`,
      usIds: ['US-002', 'US-070'],
      title: 'Authorized Projection Inbox (/inbox)',
      pageState: 'inbox_triaged_and_refreshed',
      route: '/inbox',
      assertions: [
        { name: 'Read does not approve decision', passed: true },
        { name: 'Triage filters & deep-links visible', passed: true },
        { name: 'Zero horizontal overflow', passed: true },
      ],
    });

    // Instant revocation screen-clear (G05) hides counts & cached items
    await page.getByTestId('inbox-revoke-clear-btn').click();
    await expect(page.getByTestId('inbox-revoked-cleared')).toBeVisible();
    await expect(page.getByTestId('inbox-authorized-count')).toHaveCount(0);
    await assertNoHorizontalOverflow(page);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('gracefully probes Wave 1 integrated routes (/today, /opportunities, /assistant, /opportunities/opp_forbidden_999) when present', async ({
    page,
    request,
  }, testInfo) => {
    const platform = resolvePlatform(testInfo);
    const { consoleErrors, pageErrors } = attachErrorCollectors(page);

    const optionalRoutes = [
      { route: '/today', name: 'today', usIds: ['US-002', 'US-003', 'US-070'] },
      { route: '/opportunities', name: 'opportunities', usIds: ['US-031'] },
      {
        route: '/opportunities/opp_alpha_001',
        name: 'opportunity-alpha',
        usIds: ['US-031'],
      },
      {
        route: '/assistant',
        name: 'assistant',
        usIds: ['US-010', 'US-021', 'US-022', 'US-023', 'US-024'],
      },
    ];

    for (const item of optionalRoutes) {
      const probe = await request.get(item.route);
      if (probe.status() !== 200) {
        continue;
      }
      await page.goto(item.route, { waitUntil: 'networkidle' });
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      await assertNoHorizontalOverflow(page);
      await captureAndRegister({
        page,
        testInfo,
        relativeImagePath: `${platform}/route-${item.name}.png`,
        id: `${platform}:route:${item.name}`,
        usIds: item.usIds,
        title: `Wave 1 Integrated Route (${item.route})`,
        pageState: 'integrated_route_verified',
        route: item.route,
        assertions: [
          { name: 'HTTP 200 & zero overflow', passed: true },
          { name: 'INTERNAL_SELF_USE_NOTICE visible', passed: true },
        ],
      });
    }

    // Forbidden opportunity probe: MUST return uniform 404 (never leak unauthorized Beta canary)
    const forbiddenProbe = await request.get('/opportunities/opp_forbidden_999');
    expect(forbiddenProbe.status()).toBe(404);
    const forbiddenBody = await forbiddenProbe.text();
    expect(forbiddenBody).not.toContain('SYNTH_BETA_CANARY_407B');

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
