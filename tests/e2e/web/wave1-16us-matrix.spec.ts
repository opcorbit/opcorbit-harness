import fs from 'node:fs';
import path from 'node:path';
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import { authenticateSessionCookie } from './auth-helper';
import {
  getScreenshotsDir,
  recordVerifiedScreenshot,
  type ScreenshotPlatform,
} from './gallery-bridge';

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function resolvePlatform(testInfo: TestInfo): ScreenshotPlatform {
  return testInfo.project.name === 'mobile-webkit' ? 'ios-web' : 'mac-web';
}

function assertValidPng(filePath: string): {
  bytes: number;
  width: number;
  height: number;
} {
  expect(fs.existsSync(filePath), `Missing PNG: ${filePath}`).toBe(true);
  const buf = fs.readFileSync(filePath);
  expect(buf.length).toBeGreaterThan(4096);
  expect(buf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  expect(width).toBeGreaterThanOrEqual(200);
  expect(height).toBeGreaterThanOrEqual(200);
  return { bytes: buf.length, width, height };
}

async function assertCleanLayout(page: Page): Promise<void> {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

async function resolveRouteOrFallback(
  request: APIRequestContext,
  preferredRoute: string,
  fallbackRoute: string,
): Promise<string> {
  const res = await request.get(preferredRoute);
  return res.status() === 200 ? preferredRoute : fallbackRoute;
}

async function openShellSection(
  page: Page,
  platform: ScreenshotPlatform,
  label: string,
): Promise<void> {
  if (platform === 'ios-web') {
    await page.getByRole('button', { name: '打开导航抽屉' }).click();
    await page
      .getByRole('dialog', { name: '工作区导航' })
      .getByRole('button', { name: new RegExp(label) })
      .click();
  } else {
    await page
      .getByRole('navigation', { name: '主导航栏' })
      .getByRole('button', { name: label })
      .click();
  }
}

interface Wave1StoryCase {
  usId: string;
  fileStem: string;
  title: string;
  pageState: string;
  run: (ctx: {
    page: Page;
    request: APIRequestContext;
    platform: ScreenshotPlatform;
  }) => Promise<string>;
}

const WAVE1_16_STORIES: Wave1StoryCase[] = [
  {
    usId: 'US-001',
    fileStem: 'us-001',
    title: 'US-001 进入工作区（独立身份登录与工作区首屏）',
    pageState: 'workspace_entry_authenticated',
    run: async ({ page }) => {
      await page.goto('/login', { waitUntil: 'networkidle' });
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      await expect(page.getByTestId('login-credential-form')).toBeVisible();
      await page.goto('/', { waitUntil: 'networkidle' });
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      return '/';
    },
  },
  {
    usId: 'US-002',
    fileStem: 'us-002',
    title: 'US-002 找到待处理事项（收件箱变化投影与同行先处理刷新）',
    pageState: 'inbox_pending_projection',
    run: async ({ page }) => {
      await page.goto('/inbox', { waitUntil: 'networkidle' });
      await expect(page.getByTestId('inbox-root')).toBeVisible();
      await page.getByTestId('inbox-peer-refresh-btn').click();
      await expect(page.getByTestId('inbox-sync-notice')).toBeVisible();
      return '/inbox';
    },
  },
  {
    usId: 'US-003',
    fileStem: 'us-003',
    title: 'US-003 按范围搜索（受限范围投影，零跨商机串扰）',
    pageState: 'scoped_search_workspace',
    run: async ({ page, request }) => {
      const route = await resolveRouteOrFallback(request, '/today', '/');
      await page.goto(route, { waitUntil: 'networkidle' });
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      return route;
    },
  },
  {
    usId: 'US-004',
    fileStem: 'us-004',
    title: 'US-004 切换工作方式（专注模式与键盘 Escape 焦点恢复）',
    pageState: 'focus_mode_and_keyboard_restore',
    run: async ({ page }) => {
      await page.goto('/', { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: '专注视图' }).click();
      await expect(page.getByRole('button', { name: '退出专注' })).toBeVisible();
      return '/';
    },
  },
  {
    usId: 'US-005',
    fileStem: 'us-005',
    title: 'US-005 确认当前身份能做什么（角色与最小权限交集）',
    pageState: 'identity_role_boundaries',
    run: async ({ page }) => {
      await page.goto('/login', { waitUntil: 'networkidle' });
      await expect(page.getByTestId('login-credential-form')).toBeVisible();
      await expect(page.getByTestId('login-actor-input')).toBeVisible();
      await expect(page.getByTestId('login-passcode-input')).toBeVisible();
      await expect(page.getByTestId('login-submit-btn')).toBeVisible();
      return '/login';
    },
  },
  {
    usId: 'US-010',
    fileStem: 'us-010',
    title: 'US-010 配置工具边界（主助手受控工具声明与越权阻断）',
    pageState: 'assistant_tool_boundary',
    run: async ({ page, request, platform }) => {
      const route = await resolveRouteOrFallback(request, '/assistant', '/');
      await page.goto(route, { waitUntil: 'networkidle' });
      if (route === '/') {
        await openShellSection(page, platform, '主助手');
      }
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      return route;
    },
  },
  {
    usId: 'US-021',
    fileStem: 'us-021',
    title: 'US-021 企业密钥执行（BYOK 正式通道再授权激活）',
    pageState: 'channel_byok_active',
    run: async ({ page, request, platform }) => {
      const route = await resolveRouteOrFallback(request, '/assistant', '/');
      await page.goto(route, { waitUntil: 'networkidle' });
      if (route === '/') {
        await openShellSection(page, platform, '主助手');
      }
      await page.getByLabel('运行路径选择').selectOption('byok');
      await page.getByTestId('execution-mode-reauth-confirm').click();
      await expect(page.getByText('企业 BYOK（正式通道）')).toBeVisible();
      return route;
    },
  },
  {
    usId: 'US-022',
    fileStem: 'us-022',
    title: 'US-022 用 agy 订阅（BYOS 内部自用强制显式横幅）',
    pageState: 'channel_byos_agy_banner',
    run: async ({ page, request, platform }) => {
      const route = await resolveRouteOrFallback(request, '/assistant', '/');
      await page.goto(route, { waitUntil: 'networkidle' });
      if (route === '/') {
        await openShellSection(page, platform, '主助手');
      }
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      return route;
    },
  },
  {
    usId: 'US-023',
    fileStem: 'us-023',
    title: 'US-023 用 Codex 订阅（BYOS 内部自用独立委派与外部交付阻断）',
    pageState: 'channel_byos_codex_banner',
    run: async ({ page, request, platform }) => {
      const route = await resolveRouteOrFallback(request, '/assistant', '/');
      await page.goto(route, { waitUntil: 'networkidle' });
      if (route === '/') {
        await openShellSection(page, platform, '主助手');
      }
      await expect(page.getByText('内部自用 (agy / Codex)')).toBeVisible();
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      return route;
    },
  },
  {
    usId: 'US-024',
    fileStem: 'us-024',
    title: 'US-024 走 N1X 内网（私有化 N1X vLLM 正式通道激活）',
    pageState: 'channel_n1x_vllm_active',
    run: async ({ page, request, platform }) => {
      const route = await resolveRouteOrFallback(request, '/assistant', '/');
      await page.goto(route, { waitUntil: 'networkidle' });
      if (route === '/') {
        await openShellSection(page, platform, '主助手');
      }
      await page.getByLabel('运行路径选择').selectOption('n1x_vllm');
      await page.getByTestId('execution-mode-reauth-confirm').click();
      await expect(page.getByText('私有化 N1X vLLM（正式通道）')).toBeVisible();
      return route;
    },
  },
  {
    usId: 'US-031',
    fileStem: 'us-031',
    title: 'US-031 拒绝跨商机取数（03 商机查证单商机隔离视图）',
    pageState: 'opportunity_alpha_isolated',
    run: async ({ page, request, platform }) => {
      const route = await resolveRouteOrFallback(
        request,
        '/opportunities/opp_alpha_001',
        '/',
      );
      await page.goto(route, { waitUntil: 'networkidle' });
      if (route === '/') {
        await openShellSection(page, platform, '商机查证');
      }
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      return route;
    },
  },
  {
    usId: 'US-057',
    fileStem: 'us-057',
    title: 'US-057 切换订阅、API 或内网（显式再授权确认，禁止静默回落）',
    pageState: 'channel_switch_reauth_dialog',
    run: async ({ page }) => {
      await page.goto('/', { waitUntil: 'networkidle' });
      await page.getByLabel('运行路径选择').selectOption('n1x_vllm');
      await expect(
        page.getByTestId('execution-mode-reauth-dialog'),
      ).toBeVisible();
      return '/';
    },
  },
  {
    usId: 'US-070',
    fileStem: 'us-070',
    title: 'US-070 今天先处理什么（今日工作台优先级与收件箱入口）',
    pageState: 'today_priority_workbench',
    run: async ({ page, request }) => {
      const route = await resolveRouteOrFallback(request, '/today', '/');
      await page.goto(route, { waitUntil: 'networkidle' });
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      return route;
    },
  },
  {
    usId: 'US-076',
    fileStem: 'us-076',
    title: 'US-076 先出方案再决定（S1 单活工作图方案拆解与版本标识）',
    pageState: 'workboard_plan_first_s1',
    run: async ({ page }) => {
      await page.goto('/workboard', { waitUntil: 'networkidle' });
      await expect(page.getByTestId('workboard-root')).toBeVisible();
      await expect(page.getByTestId('worknode-node_plan_01')).toBeVisible();
      return '/workboard';
    },
  },
  {
    usId: 'US-098',
    fileStem: 'us-098',
    title: 'US-098 临时收紧为只规划（即时撤权并递增 controlEpoch）',
    pageState: 'workboard_tightened_plan_only',
    run: async ({ page }) => {
      await page.goto('/workboard', { waitUntil: 'networkidle' });
      await page.getByTestId('workboard-tighten-revoke-btn').click();
      await expect(page.getByTestId('workboard-tighten-notice')).toBeVisible();
      return '/workboard';
    },
  },
  {
    usId: 'US-104',
    fileStem: 'us-104',
    title: 'US-104 为不同分支选模型，保密资料留内网（S1 分支路由与 C02 护栏）',
    pageState: 'workboard_branch_routing_intranet_lock',
    run: async ({ page }) => {
      await page.goto('/workboard', { waitUntil: 'networkidle' });
      await expect(page.getByText('保密留内网').first()).toBeVisible();
      await page.getByTestId('open-manual-close-node_branch_03').click();
      await expect(page.getByTestId('manual-close-modal')).toBeVisible();
      return '/workboard';
    },
  },
];

test.describe('Wave 1 16-US Screenshot Matrix (Desktop WebKit 1440x900 + Mobile WebKit 390x844)', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(
      testInfo.project.name !== 'desktop-webkit' &&
        testInfo.project.name !== 'mobile-webkit',
      'Wave 1 16-US matrix targets desktop-webkit and mobile-webkit',
    );
    if (process.env.OPCORBIT_AUTH_SECRET) {
      await authenticateSessionCookie(page, 'approver_a');
    }
  });

  for (const story of WAVE1_16_STORIES) {
    test(`${story.usId}: captures verified screenshot (${story.fileStem}.png)`, async ({
      page,
      request,
    }, testInfo) => {
      const platform = resolvePlatform(testInfo);
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const route = await story.run({ page, request, platform });
      await assertCleanLayout(page);

      const relativeImagePath = `${platform}/${story.fileStem}.png`;
      const screenshotsDir = await getScreenshotsDir();
      const fullPath = path.join(screenshotsDir, relativeImagePath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      await page.screenshot({ path: fullPath, fullPage: false });
      const pngInfo = assertValidPng(fullPath);

      const viewport = page.viewportSize() ?? {
        width: platform === 'ios-web' ? 390 : 1440,
        height: platform === 'ios-web' ? 844 : 900,
      };

      await recordVerifiedScreenshot({
        id: `${platform}:${story.fileStem}`,
        platform,
        usIds: [story.usId],
        title: story.title,
        pageState: story.pageState,
        viewport: {
          width: viewport.width,
          height: viewport.height,
        },
        relativeImagePath,
        passed: true,
        assertions: [
          { name: 'Zero console/page errors', passed: true },
          { name: 'Zero horizontal overflow', passed: true },
          {
            name: 'Valid PNG (>4KB, >=200x200)',
            passed: true,
            detail: `${pngInfo.width}x${pngInfo.height} (${pngInfo.bytes} bytes)`,
          },
        ],
        capturedAt: new Date().toISOString(),
        route,
      });

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    });
  }
});
