import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SCREENSHOT_PLATFORMS,
  loadScreenshotManifest,
  mergeScreenshotRecords,
  normalizeRelativeImagePath,
  recordScreenshot,
  renderScreenshotGalleryHtml,
  type ScreenshotRecord,
} from '../e2e/helpers/screenshot-gallery';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-gallery-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Screenshot Manifest & HTML Gallery Helper', () => {
  it('merges records across all 4 platforms, upserts by id, and renders grouped gallery.html', () => {
    const dir = makeTempDir();

    const firstBatch: ScreenshotRecord[] = [
      {
        id: 'mac-web:us-001:home',
        platform: 'mac-web',
        usIds: ['US-001', 'US-002'],
        title: 'Today Workspace — Alpha Member',
        pageState: 'authenticated_alpha',
        viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
        relativeImagePath: 'mac-web/us-001-home.png',
        passed: true,
        assertions: [
          { name: 'Only Alpha items visible', passed: true },
          { name: 'BYOS banner present', passed: true },
        ],
        capturedAt: '2026-12-27T15:30:00.000Z',
        route: '/',
      },
      {
        id: 'ios-web:us-001:mobile-home',
        platform: 'ios-web',
        usIds: ['US-001'],
        title: 'Mobile Safari — Today Shell',
        pageState: 'authenticated_alpha_mobile',
        viewport: { width: 390, height: 844, deviceScaleFactor: 3 },
        relativeImagePath: 'ios-web/us-001-mobile.png',
        passed: false,
        assertions: [
          {
            name: 'No horizontal overflow',
            passed: false,
            detail: 'scrollWidth 398 > 390',
          },
        ],
        capturedAt: '2026-12-27T15:31:00.000Z',
        route: '/',
      },
    ];

    const m1 = mergeScreenshotRecords(
      firstBatch,
      dir,
      '2026-12-27T15:31:00.000Z',
    );
    expect(m1.totalRecords).toBe(2);
    expect(m1.summaryByPlatform['mac-web']).toEqual({
      total: 1,
      passed: 1,
      failed: 0,
    });
    expect(m1.summaryByPlatform['ios-web']).toEqual({
      total: 1,
      passed: 0,
      failed: 1,
    });
    expect(m1.coveredUsIds).toEqual(['US-001', 'US-002']);

    // Upsert ios-web record to passed + add mac-tauri and ios-sim records
    recordScreenshot(
      {
        id: 'ios-web:us-001:mobile-home',
        platform: 'ios-web',
        usIds: ['US-001'],
        title: 'Mobile Safari — Today Shell (Fixed)',
        pageState: 'authenticated_alpha_mobile',
        viewport: { width: 390, height: 844, deviceScaleFactor: 3 },
        relativeImagePath: 'ios-web/us-001-mobile.png',
        passed: true,
        capturedAt: '2026-12-27T15:35:00.000Z',
      },
      dir,
      '2026-12-27T15:35:00.000Z',
    );

    const m2 = mergeScreenshotRecords(
      [
        {
          id: 'mac-tauri:us-010:shell',
          platform: 'mac-tauri',
          usIds: ['US-010'],
          title: 'Tauri 2 Mac Window <script>alert(1)</script>',
          pageState: 'native_shell_ready',
          viewport: { width: 1280, height: 800 },
          relativeImagePath: 'mac-tauri/us-010-shell.png',
          passed: true,
          capturedAt: '2026-12-27T15:36:00.000Z',
        },
        {
          id: 'ios-sim:us-010:sim',
          platform: 'ios-sim',
          usIds: ['US-010'],
          title: 'iOS Simulator — Expo Router Shell',
          pageState: 'sim_ready',
          viewport: { width: 393, height: 852 },
          relativeImagePath: 'ios-sim/us-010-sim.png',
          passed: true,
          capturedAt: '2026-12-27T15:37:00.000Z',
        },
      ],
      dir,
      '2026-12-27T15:37:00.000Z',
    );

    expect(m2.totalRecords).toBe(4);
    expect(m2.coveredUsIds).toEqual(['US-001', 'US-002', 'US-010']);
    for (const platform of SCREENSHOT_PLATFORMS) {
      expect(m2.summaryByPlatform[platform]).toEqual({
        total: 1,
        passed: 1,
        failed: 0,
      });
    }

    const loaded = loadScreenshotManifest(dir);
    expect(loaded).toEqual(m2);

    const html = fs.readFileSync(path.join(dir, 'gallery.html'), 'utf8');
    expect(html).toBe(renderScreenshotGalleryHtml(m2));
    expect(html).toContain('id="platform-mac-web"');
    expect(html).toContain('id="platform-ios-web"');
    expect(html).toContain('id="platform-mac-tauri"');
    expect(html).toContain('id="platform-ios-sim"');
    expect(html).toContain('id="us-US-001"');
    expect(html).toContain('id="us-US-010"');
    expect(html).toContain('src="mac-web/us-001-home.png"');
    expect(html).toContain('1440x900 @2x');
    expect(html).toContain('authenticated_alpha');
    // Verify XSS escaping
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('normalizes relative paths and rejects directory traversal outside screenshotsDir', () => {
    const dir = makeTempDir();
    expect(normalizeRelativeImagePath('./mac-web/home.png', dir)).toBe(
      'mac-web/home.png',
    );
    expect(
      normalizeRelativeImagePath(path.join(dir, 'ios-sim/a.png'), dir),
    ).toBe('ios-sim/a.png');

    expect(() => normalizeRelativeImagePath('../secret.png', dir)).toThrow(
      /inside screenshotsDir/,
    );
    expect(() =>
      normalizeRelativeImagePath('/etc/passwd', dir),
    ).toThrow(/inside screenshotsDir/);
  });
});
