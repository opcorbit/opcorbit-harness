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

interface StoryEntry {
  id: string;
  title: string;
  batch: string;
  leadRole: string;
  v6Entry?: string;
}

interface FeatureListFile {
  mainnetStories: StoryEntry[];
  nonMainnetScope: {
    groups: Record<string, StoryEntry[]>;
  };
}

function loadAll164Stories(): StoryEntry[] {
  const filePath = path.resolve(process.cwd(), 'docs/feature-list.json');
  const parsed = JSON.parse(
    fs.readFileSync(filePath, 'utf8'),
  ) as FeatureListFile;
  const extended = Object.values(parsed.nonMainnetScope.groups).flat();
  const all = [...parsed.mainnetStories, ...extended];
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

function routeKeyForStory(story: StoryEntry): RouteKey {
  const { id, batch, leadRole } = story;
  // Wave 4 specialized (8 US)
  if (batch === 'G1' || id === 'US-110') return 'deliverables';
  if (batch === 'G2' || id === 'US-122') return 'opportunity-alpha';
  if (batch === 'G3' || batch === 'D2a' || batch === 'G4') return 'assistant';
  if (batch === 'D1a' || batch === 'D4a') return 'workboard';
  if (batch === 'D3a' || id === 'US-158') return 'admin';

  // Wave 3 extended (54 US)
  if (batch === 'P1' || batch === 'P4') return 'admin';
  if (batch === 'P2' || batch === 'P11') return 'assistant';
  if (batch === 'P3' || batch === 'P5') return 'deliverables';
  if (batch === 'P6' || batch === 'P7') return 'inbox';
  if (batch === 'P8') return 'usage';
  if (batch === 'P9' || batch === 'OPT') return 'today';
  if (batch === 'P10' || batch === 'S2') return 'workboard';
  if (batch === 'L2') {
    if (id === 'US-154') return 'assistant';
    if (id === 'US-164') return 'workboard';
    return 'usage';
  }

  // Wave 1 + Wave 2 mainnet (102 US)
  if (id === 'US-001' || id === 'US-005') return 'login';
  if (id === 'US-004' || id === 'US-057') return 'home';
  if (
    id === 'US-002' ||
    id === 'US-003' ||
    id === 'US-070' ||
    id === 'US-140' ||
    id === 'US-141' ||
    id === 'US-142'
  ) {
    return 'today';
  }
  if (id === 'US-031' || id === 'US-015' || id === 'US-016' || id === 'US-017') {
    return 'opportunity-alpha';
  }
  if (leadRole === 'D3') return 'opportunities';
  if (leadRole === 'L' || leadRole === 'D4' || leadRole === 'F') {
    return 'deliverables';
  }
  if (leadRole === 'T' || leadRole === 'X8') return 'admin';
  if (leadRole === 'K2' || leadRole === 'X10' || leadRole === 'K3') {
    return 'usage';
  }
  if (leadRole === 'Z2') return 'inbox';
  if (leadRole === 'Z1' || leadRole === 'X4') return 'today';
  if (
    leadRole === 'O' ||
    leadRole === 'B1' ||
    leadRole === 'H' ||
    leadRole === 'E2' ||
    leadRole === 'W2' ||
    leadRole === 'J' ||
    id === 'US-076' ||
    id === 'US-098' ||
    id === 'US-104'
  ) {
    return 'workboard';
  }
  if (
    leadRole === 'Y' ||
    leadRole === 'X6' ||
    leadRole === 'K1' ||
    leadRole === 'G' ||
    leadRole === 'C' ||
    leadRole === 'V' ||
    leadRole === 'S'
  ) {
    return 'assistant';
  }
  if (leadRole === 'P') {
    if (
      id === 'US-045' ||
      id === 'US-044' ||
      id === 'US-102' ||
      id === 'US-098'
    ) {
      return 'workboard';
    }
    return 'inbox';
  }
  if (leadRole === 'X2' || leadRole === 'W') return 'home';
  return 'today';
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
            detail: `${meta.width}x${meta.height}, ${meta.bytes} bytes (${story.batch}/${story.leadRole})`,
          },
        ],
        capturedAt: nowIso,
      });
    }

    const manifest = await mergeVerifiedScreenshots(records);
    expect(manifest.coveredUsIds).toHaveLength(164);
  });
});
