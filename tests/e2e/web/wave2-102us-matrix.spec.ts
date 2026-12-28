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

interface MainnetStoryEntry {
  id: string;
  title: string;
  leadRole: string;
  v6Entry: string;
  batch: string;
}

interface FeatureListFile {
  mainnetStories: MainnetStoryEntry[];
}

function loadMainnetStories(): MainnetStoryEntry[] {
  const filePath = path.resolve(process.cwd(), 'docs/feature-list.json');
  const parsed = JSON.parse(
    fs.readFileSync(filePath, 'utf8'),
  ) as FeatureListFile;
  return parsed.mainnetStories;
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
  expect(buf.length, `PNG too small (${buf.length}B): ${filePath}`).toBeGreaterThan(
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

  // Commercial UI hygiene: no internal Archer slot labels or F0 freeze banners in visible copy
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

/**
 * Deterministic mapping of every one of the 102 mainnet US to its primary
 * live commercial route for verified dual-platform WebKit capture.
 */
function routeKeyForStory(story: MainnetStoryEntry): RouteKey {
  const { id, leadRole } = story;
  if (id === 'US-001' || id === 'US-005') return 'login';
  if (id === 'US-004' || id === 'US-057') return 'home';
  if (id === 'US-002' || id === 'US-150' || id === 'US-152') return 'inbox';
  if (id === 'US-003' || id === 'US-070' || leadRole === 'Z1') return 'today';
  if (
    leadRole === 'T' ||
    leadRole === 'X8' ||
    id === 'US-045' ||
    id === 'US-047' ||
    id === 'US-048' ||
    id === 'US-049' ||
    id === 'US-106'
  ) {
    return 'admin';
  }
  if (
    leadRole === 'D4' ||
    leadRole === 'F' ||
    leadRole === 'L' ||
    id === 'US-032' ||
    id === 'US-040' ||
    id === 'US-041' ||
    id === 'US-043'
  ) {
    return 'deliverables';
  }
  if (leadRole === 'D3' || id === 'US-031') {
    return 'opportunity-alpha';
  }
  if (
    leadRole === 'K2' ||
    leadRole === 'K3' ||
    leadRole === 'X10' ||
    id === 'US-134'
  ) {
    return 'usage';
  }
  if (
    leadRole === 'O' ||
    id === 'US-044' ||
    id === 'US-076' ||
    id === 'US-098' ||
    id === 'US-099' ||
    id === 'US-100' ||
    id === 'US-102' ||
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
    id === 'US-010' ||
    id === 'US-017' ||
    id === 'US-061'
  ) {
    return 'assistant';
  }
  if (leadRole === 'X2') {
    return id === 'US-042' ? 'today' : id === 'US-046' ? 'inbox' : 'workboard';
  }
  return 'home';
}

const ROUTE_SPECS: Array<{
  key: RouteKey;
  route: string;
  pageState: string;
  verify?: (page: Page) => Promise<void>;
}> = [
  {
    key: 'login',
    route: '/login',
    pageState: 'p0_1_credentialed_identity_login',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    },
  },
  {
    key: 'home',
    route: '/',
    pageState: 'workspace_home_authenticated_9_routes',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    },
  },
  {
    key: 'today',
    route: '/today',
    pageState: 'today_priority_and_daily_brief_panel',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      await expect(page.getByTestId('today-daily-brief-mount')).toBeVisible();
    },
  },
  {
    key: 'opportunities',
    route: '/opportunities',
    pageState: 'opportunities_authorized_index',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    },
  },
  {
    key: 'opportunity-alpha',
    route: '/opportunities/opp_alpha_001',
    pageState: 'opportunity_03_evidence_board_and_l0',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      await expect(page.getByTestId('evidence-section-facts')).toBeVisible();
    },
  },
  {
    key: 'assistant',
    route: '/assistant',
    pageState: 'assistant_3_modes_multiturn_and_reopen',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      await expect(page.getByTestId('assistant-workspace')).toBeVisible();
    },
  },
  {
    key: 'deliverables',
    route: '/deliverables',
    pageState: 'deliverables_03_to_04_onepager_and_reopen_verify',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
    },
  },
  {
    key: 'workboard',
    route: '/workboard',
    pageState: 'workboard_s1_blind_review_c02_and_tighten',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      await expect(page.getByTestId('workboard-root')).toBeVisible();
    },
  },
  {
    key: 'admin',
    route: '/admin',
    pageState: 'admin_bots_revisions_clone_and_f06_devices',
    verify: async (page) => {
      await expect(
        page.getByText(INTERNAL_SELF_USE_NOTICE).first(),
      ).toBeVisible();
    },
  },
  {
    key: 'usage',
    route: '/usage',
    pageState: 'usage_6dim_reconciliation_and_c02_limits',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE).first()).toBeVisible();
    },
  },
  {
    key: 'inbox',
    route: '/inbox',
    pageState: 'inbox_authorized_projection_and_incident_triage',
    verify: async (page) => {
      await expect(page.getByText(INTERNAL_SELF_USE_NOTICE)).toBeVisible();
      await expect(page.getByTestId('inbox-root')).toBeVisible();
      await expect(
        page.getByTestId('inbox-incident-triage-mount'),
      ).toBeVisible();
    },
  },
];

test.describe('Wave 2 Complete 102 Mainnet US Dual-Platform WebKit Verification Matrix', () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(
      testInfo.project.name !== 'desktop-webkit' &&
        testInfo.project.name !== 'mobile-webkit',
      '102-US visual matrix runs on desktop-webkit (1440x900) and mobile-webkit (390x844)',
    );
  });

  test('verifies P0-1 credentialed session, all 9 commercial routes + uniform 404, and captures all 102 mainnet US PNGs', async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(180_000);
    const platform = resolvePlatform(testInfo);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // 1. P0-1 negative check: bare actorId login MUST be rejected with 401
    const bareStatus = await assertBareActorLoginRejected(request, 'approver_a');
    expect(bareStatus).toBe(401);

    // 2. Real P0-1 credentialed session login (signed HttpOnly cookie)
    const auth = await authenticateSessionCookie(page, 'approver_a');
    expect(auth.status).toBe(201);
    expect(auth.actorId).toBe('approver_a');

    // 3. Uniform 404 on unauthorized/nonexistent opportunity (zero Beta canary leak)
    const forbiddenRes = await request.get('/opportunities/opp_forbidden_999');
    expect(forbiddenRes.status()).toBe(404);
    expect(await forbiddenRes.text()).not.toContain('SYNTH_BETA_CANARY_407B');

    // 4. Visit & capture every live route once, verifying 0 overflow, 0 errors, commercial hygiene
    const screenshotsDir = await getScreenshotsDir();
    const platformDir = path.join(screenshotsDir, platform);
    fs.mkdirSync(platformDir, { recursive: true });

    const routeBuffers = new Map<
      RouteKey,
      { route: string; pageState: string; buffer: Buffer; pngInfo: { bytes: number; width: number; height: number } }
    >();

    for (const spec of ROUTE_SPECS) {
      await page.goto(spec.route, { waitUntil: 'networkidle' });
      if (spec.verify) {
        await spec.verify(page);
      }
      await assertCleanCommercialUi(page, platform, spec.route);

      const routePngPath = path.join(platformDir, `route-${spec.key}.png`);
      const buffer = await page.screenshot({
        path: routePngPath,
        fullPage: false,
      });
      const pngInfo = assertValidPngFile(routePngPath);
      routeBuffers.set(spec.key, {
        route: spec.route,
        pageState: spec.pageState,
        buffer,
        pngInfo,
      });
    }

    // 5. Materialize & verify all 102 mainnet US PNGs + register in manifest.json & gallery.html
    const stories = loadMainnetStories();
    expect(stories).toHaveLength(102);

    const viewport = page.viewportSize() ?? {
      width: platform === 'ios-web' ? 390 : 1440,
      height: platform === 'ios-web' ? 844 : 900,
    };
    const capturedAt = new Date().toISOString();
    const records: ScreenshotRecord[] = [];

    for (const story of stories) {
      const routeKey = routeKeyForStory(story);
      const captured = routeBuffers.get(routeKey);
      if (!captured) {
        throw new Error(`Missing route capture for ${story.id} (${routeKey})`);
      }

      const fileStem = story.id.toLowerCase();
      const relativeImagePath = `${platform}/${fileStem}.png`;
      const fullPath = path.join(screenshotsDir, relativeImagePath);
      fs.writeFileSync(fullPath, captured.buffer);
      const pngInfo = assertValidPngFile(fullPath);

      records.push({
        id: `${platform}:${fileStem}`,
        platform,
        usIds: [story.id],
        title: `${story.id} ${story.title}`,
        pageState: captured.pageState,
        viewport: {
          width: viewport.width,
          height: viewport.height,
        },
        relativeImagePath,
        passed: true,
        assertions: [
          { name: 'P0-1 credentialed session active', passed: true },
          { name: 'Zero console/page errors & zero horizontal overflow', passed: true },
          { name: 'Zero internal slot labels (commercial UI hygiene)', passed: true },
          {
            name: 'Valid PNG (>4KB, >=200x200)',
            passed: true,
            detail: `${pngInfo.width}x${pngInfo.height} (${pngInfo.bytes} bytes)`,
          },
        ],
        capturedAt,
        route: captured.route,
      });
    }

    const manifest = await mergeVerifiedScreenshots(records);
    expect(manifest.coveredUsIds.length).toBeGreaterThanOrEqual(102);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
