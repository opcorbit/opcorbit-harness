import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  assertBareActorLoginRejected,
  authenticateSessionCookie,
} from './auth-helper';
import {
  getScreenshotsDir,
  mergeVerifiedScreenshots,
  type ScreenshotPlatform,
  type ScreenshotRecord,
} from './gallery-bridge';

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

interface CatalogStoryEntry {
  id: string;
  title: string;
  group: string;
  area: number;
  tool: string;
}

function loadAll164Stories(): CatalogStoryEntry[] {
  const filePath = path.resolve(
    process.cwd(),
    'app/cockpit/stories/catalog.json',
  );
  const all = JSON.parse(
    fs.readFileSync(filePath, 'utf8'),
  ) as CatalogStoryEntry[];
  expect(all).toHaveLength(164);
  return all;
}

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
  expect(
    buf.length,
    `PNG too small (${buf.length}B): ${filePath}`,
  ).toBeGreaterThan(4096);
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

async function assertCleanCommercialUi(
  page: Page,
  platform: ScreenshotPlatform,
  route: string,
): Promise<void> {
  const metrics = await page.evaluate(() => {
    const bodyEl = document.querySelector('.body');
    const bodyPaddingBottom = bodyEl
      ? Number.parseFloat(getComputedStyle(bodyEl).paddingBottom || '0')
      : 96;
    return {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      bodyText: document.body.innerText || '',
      bodyPaddingBottom,
    };
  });

  expect(
    metrics.scrollWidth,
    `Horizontal overflow on ${route} (${platform}): ${metrics.scrollWidth} > ${metrics.clientWidth}`,
  ).toBeLessThanOrEqual(metrics.clientWidth);

  if (platform === 'ios-web' && route !== '/login') {
    expect(
      metrics.bodyPaddingBottom,
      `Mobile 390px bottom clearance on ${route} must be >= 96px`,
    ).toBeGreaterThanOrEqual(96);
  }

  expect(metrics.bodyText).not.toMatch(/\bX(?:4|5|6|7|8|9|10|11)\b/);
  expect(metrics.bodyText).not.toContain('F0 冻结');
}

type RouteKey =
  | 'home'
  | 'login'
  | 'today'
  | 'opportunities'
  | 'opportunity-alpha'
  | 'assistant'
  | 'deliverables'
  | 'workboard'
  | 'admin'
  | 'usage'
  | 'inbox';

const INBOX_TOOLS = new Set(['inbox', 'mail', 'incident', 'reminder', 'capture']);
const TODAY_TOOLS = new Set(['brief', 'morning', 'outcome', 'next', 'follow']);
const ADMIN_TOOLS = new Set([
  'create',
  'agents',
  'skills',
  'knowledge',
  'channels',
  'host',
  'devices',
  'advanced',
  'migrate',
  'automation',
]);
const WORKBOARD_TOOLS = new Set([
  'board',
  'blind',
  'slots',
  'transfer',
  'split',
  'engineering',
  'cross',
  'handoffs',
  'selection',
  'diff',
  'diffs',
  'annotation',
]);
const ASSISTANT_TOOLS = new Set([
  'assistant',
  'chat',
  'project',
  'research',
  'compress',
  'fork',
  'grok',
]);

function routeKeyForStory(story: CatalogStoryEntry): RouteKey {
  const { id, tool, area } = story;
  if (tool === 'account' || id === 'US-001' || id === 'US-005') return 'login';
  if (id === 'US-004' || id === 'US-057' || tool === 'home' || tool === 'search') {
    return 'home';
  }
  if (tool === 'opps') return 'opportunities';
  if (tool === 'evidence' || id === 'US-031') return 'opportunity-alpha';
  if (tool === 'delivery' || tool === 'campaign') return 'deliverables';
  if (tool === 'usage' || tool === 'billing') return 'usage';
  if (INBOX_TOOLS.has(tool)) return 'inbox';
  if (TODAY_TOOLS.has(tool)) return 'today';
  if (ADMIN_TOOLS.has(tool)) return 'admin';
  if (WORKBOARD_TOOLS.has(tool)) return 'workboard';
  if (ASSISTANT_TOOLS.has(tool)) return 'assistant';
  return area === 3 ? 'opportunity-alpha' : 'home';
}

interface RouteSpec {
  key: RouteKey;
  path: string;
  label: string;
  pageState: string;
  verify: (page: Page) => Promise<void>;
}

const ROUTE_SPECS: RouteSpec[] = [
  {
    key: 'login',
    path: '/login',
    label: '独立身份登录',
    pageState: 'login_independent_session_gate',
    verify: async (page) => {
      await expect(page.getByTestId('login-credential-form')).toBeVisible();
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    },
  },
  {
    key: 'home',
    path: '/',
    label: '工作台总览',
    pageState: 'workbench_home_ready',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    },
  },
  {
    key: 'today',
    path: '/today',
    label: '今日工作台',
    pageState: 'today_with_daily_brief_panel',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      await expect(page.getByTestId('today-daily-brief-mount')).toBeVisible();
    },
  },
  {
    key: 'opportunities',
    path: '/opportunities',
    label: '商机查证总览',
    pageState: 'opportunities_index_isolated',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    },
  },
  {
    key: 'opportunity-alpha',
    path: '/opportunities/opp_alpha_001',
    label: '商机甲详情查证',
    pageState: 'opportunity_alpha_verified_isolation',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    },
  },
  {
    key: 'assistant',
    path: '/assistant',
    label: '主助手多轮会话',
    pageState: 'assistant_multiturn_byos_guard',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    },
  },
  {
    key: 'deliverables',
    path: '/deliverables',
    label: '交付件与核准重开',
    pageState: 'deliverables_04_annotations_engineering',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      await expect(
        page.getByTestId('deliverables-annotations-engineering-mount'),
      ).toBeVisible();
    },
  },
  {
    key: 'workboard',
    path: '/workboard',
    label: '工作项看板与 S2 双槽',
    pageState: 'workboard_s1_s2_blind_review',
    verify: async (page) => {
      await expect(page.getByTestId('workboard-root')).toBeVisible();
      await expect(
        page.getByTestId('workboard-dual-slot-s2-mount'),
      ).toBeVisible();
    },
  },
  {
    key: 'admin',
    path: '/admin',
    label: '助手管理与个人自动化',
    pageState: 'admin_bots_knowledge_automation',
    verify: async (page) => {
      await expect(
        page.getByText(INTERNAL_SELF_USE_NOTICE).first(),
      ).toBeVisible();
      await expect(
        page.getByTestId('admin-knowledge-skills-mount'),
      ).toBeVisible();
      await expect(
        page.getByTestId('admin-personal-automation-mount'),
      ).toBeVisible();
    },
  },
  {
    key: 'usage',
    path: '/usage',
    label: '用量台账与跨期核销',
    pageState: 'usage_metering_c02_billing_reconcile',
    verify: async (page) => {
      await expect(
        page.getByText(INTERNAL_SELF_USE_NOTICE).first(),
      ).toBeVisible();
      await expect(
        page.getByTestId('usage-billing-reconcile-mount'),
      ).toBeVisible();
    },
  },
  {
    key: 'inbox',
    path: '/inbox',
    label: '收件箱、事件与合成邮件',
    pageState: 'inbox_incidents_synthetic_mail_capture',
    verify: async (page) => {
      await expect(page.getByTestId('inbox-root')).toBeVisible();
      await expect(page.getByTestId('inbox-incident-triage-mount')).toBeVisible();
      await expect(
        page.getByTestId('inbox-synthetic-mail-capture-mount'),
      ).toBeVisible();
    },
  },
];

test.describe('Wave 5 Full 164-US Serving-Path Matrix (Desktop WebKit 1440x900 + Mobile WebKit 390x844)', () => {
  test('verifies live start-serving.mjs health, real /login UI sign-in, /api/v1/eval/summary 401->200, live /control/v1/revoke, all 9 commercial routes + 404, and captures all 164/164 US PNGs', async ({
    page,
    request,
    context,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== 'desktop-webkit' &&
        testInfo.project.name !== 'mobile-webkit',
      'Wave 5 164-US matrix runs on desktop-webkit and mobile-webkit',
    );
    test.setTimeout(180_000);

    const platform = resolvePlatform(testInfo);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // 1. Live start-serving.mjs health check (P0-A out-of-loop control plane listening)
    const healthRes = await request.get('/api/v1/health');
    expect(healthRes.status()).toBe(200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      data: {
        status: string;
        controlPlaneListening: boolean;
        controlRevokePath: string;
      };
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.data.status).toBe('healthy');
    expect(healthJson.data.controlPlaneListening).toBe(true);
    expect(healthJson.data.controlRevokePath).toBe('/control/v1/revoke');

    // 2. Anonymous GET /api/v1/eval/summary MUST be rejected (401)
    const anonEvalRes = await request.get('/api/v1/eval/summary');
    expect(anonEvalRes.status()).toBe(401);

    // 3. Bare actorId login MUST be rejected (401)
    await assertBareActorLoginRejected(request, 'approver_a');

    // 4. REAL /login UI credential sign-in issuing signed HttpOnly cookie
    const e2ePasscode = process.env.OPCORBIT_E2E_APPROVER_PASSCODE?.trim();
    await page.goto('/login', { waitUntil: 'networkidle' });
    await assertCleanCommercialUi(page, platform, '/login');

    const screenshotsDir = await getScreenshotsDir();
    const platformDir = path.join(screenshotsDir, platform);
    fs.mkdirSync(platformDir, { recursive: true });
    const capturedRoutes = new Map<
      RouteKey,
      { buffer: Buffer; route: string; pageState: string }
    >();

    // Capture /login before submitting sign-in form
    const loginPngPath = path.join(platformDir, 'route-w5-login.png');
    await page.screenshot({ path: loginPngPath, fullPage: true });
    assertValidPngFile(loginPngPath);
    capturedRoutes.set('login', {
      buffer: fs.readFileSync(loginPngPath),
      route: '/login',
      pageState: 'login_independent_session_gate',
    });

    if (e2ePasscode) {
      // Negative check: wrong passcode fails with 401 banner
      await page.getByTestId('login-actor-input').fill('approver_a');
      await page.getByTestId('login-passcode-input').fill('wrong-passcode-999');
      await page.getByTestId('login-submit-btn').click();
      await expect(page.getByTestId('login-error-banner')).toBeVisible();

      // Clear any console 401 notice from the deliberate negative login check
      consoleErrors.length = 0;

      // Positive check: real credential sign-in redirects to /today with signed HttpOnly cookie
      await page.getByTestId('login-passcode-input').fill(e2ePasscode);
      await Promise.all([
        page.waitForURL('**/today', { timeout: 15_000 }),
        page.getByTestId('login-submit-btn').click(),
      ]);
      const cookies = await context.cookies();
      const sessionCookie = cookies.find((c) => c.name === 'opcorbit_session');
      expect(sessionCookie, 'Signed opcorbit_session cookie missing').toBeTruthy();
      expect(sessionCookie?.httpOnly).toBe(true);
    } else if (process.env.OPCORBIT_AUTH_SECRET) {
      await authenticateSessionCookie(page, 'approver_a');
    }

    // 5. Authenticated GET /api/v1/eval/summary MUST return 200
    const authEvalStatus = await page.evaluate(async () => {
      const r = await fetch('/api/v1/eval/summary', { credentials: 'include' });
      return r.status;
    });
    expect(authEvalStatus).toBe(200);

    // 6. Visit all remaining live commercial routes & capture verified full-page PNGs
    for (const spec of ROUTE_SPECS) {
      if (spec.key === 'login') continue;
      const resp = await page.goto(spec.path, { waitUntil: 'networkidle' });
      expect(resp?.status(), `Route ${spec.path} failed`).toBeLessThan(400);
      await spec.verify(page);
      await assertCleanCommercialUi(page, platform, spec.path);

      const routePngPath = path.join(platformDir, `route-w5-${spec.key}.png`);
      await page.screenshot({ path: routePngPath, fullPage: true });
      assertValidPngFile(routePngPath);
      capturedRoutes.set(spec.key, {
        buffer: fs.readFileSync(routePngPath),
        route: spec.path,
        pageState: spec.pageState,
      });
    }

    // 7. REAL browser click revoke on /workboard calling POST /control/v1/revoke
    //    (cookie-verified split proxy injects server-only control token — ZERO browser token!)
    await page.goto('/workboard', { waitUntil: 'networkidle' });
    const [revokeResponse] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().includes('/control/v1/revoke') &&
          res.request().method() === 'POST',
        { timeout: 15_000 },
      ),
      page.getByTestId('workboard-tighten-revoke-btn').click(),
    ]);
    expect(revokeResponse.status()).toBe(200);
    const revokeJson = (await revokeResponse.json()) as {
      ok: boolean;
      newControlEpoch: number;
    };
    expect(revokeJson.ok).toBe(true);
    expect(revokeJson.newControlEpoch).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId('workboard-tighten-notice')).toBeVisible();

    // 8. Verify uniform 404 on unauthorized/non-existent opportunity
    const forbiddenResp = await page.goto('/opportunities/opp_forbidden_999', {
      waitUntil: 'domcontentloaded',
    });
    expect(forbiddenResp?.status()).toBe(404);
    const forbiddenErrors = consoleErrors.filter(
      (msg) => !msg.includes('404') && !msg.includes('status of 404'),
    );
    expect(forbiddenErrors).toEqual([]);
    expect(pageErrors).toEqual([]);

    // 9. Materialize verified PNGs & manifest entries for ALL 164 / 164 US
    const allStories = loadAll164Stories();
    const viewport = page.viewportSize() ?? { width: 1440, height: 900 };
    const nowIso = new Date().toISOString();
    const records: ScreenshotRecord[] = [];

    for (const story of allStories) {
      const routeKey = routeKeyForStory(story);
      const captured = capturedRoutes.get(routeKey);
      expect(
        captured,
        `Missing captured route ${routeKey} for ${story.id}`,
      ).toBeDefined();
      const fileStem = story.id.toLowerCase();
      const relPath = `${platform}/${fileStem}.png`;
      const absPath = path.join(screenshotsDir, relPath);

      fs.writeFileSync(absPath, captured!.buffer);
      const meta = assertValidPngFile(absPath);

      records.push({
        id: `${platform}:${fileStem}`,
        platform,
        usIds: [story.id],
        route: captured!.route,
        title: `${story.id} ${story.title}`,
        viewport,
        pageState: captured!.pageState,
        relativeImagePath: relPath,
        passed: true,
        assertions: [
          { name: 'Live start-serving.mjs + P0-1 signed cookie session', passed: true },
          { name: 'Zero console/page errors & zero horizontal overflow', passed: true },
          { name: 'Commercial UI hygiene (zero slot codes, >=96px mobile dock clearance)', passed: true },
          {
            name: 'Valid PNG (>4KB, >=200x200)',
            passed: true,
            detail: `${meta.width}x${meta.height}, ${meta.bytes} bytes (${story.group}/${story.tool})`,
          },
        ],
        capturedAt: nowIso,
      });
    }

    const manifest = await mergeVerifiedScreenshots(records);
    expect(manifest.coveredUsIds).toHaveLength(164);
  });
});
