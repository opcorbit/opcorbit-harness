import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  ScreenshotAssertion,
  ScreenshotManifest,
  ScreenshotPlatform,
  ScreenshotRecord,
} from '../helpers/screenshot-gallery';

export type {
  ScreenshotAssertion,
  ScreenshotManifest,
  ScreenshotPlatform,
  ScreenshotRecord,
};

const SCREENSHOTS_DIR = path.resolve(process.cwd(), 'tests/e2e/screenshots');
const HELPER_URL = pathToFileURL(
  path.resolve(process.cwd(), 'tests/e2e/helpers/screenshot-gallery.ts'),
).href;

/**
 * Invokes the frozen ESM helper `tests/e2e/helpers/screenshot-gallery.ts`
 * cleanly under Node 24 ESM so Playwright's CJS transform hook never conflicts
 * with `import.meta.url` inside the frozen Role I helper.
 */
export async function recordVerifiedScreenshot(
  record: ScreenshotRecord,
): Promise<ScreenshotManifest> {
  return mergeVerifiedScreenshots([record]);
}

export async function mergeVerifiedScreenshots(
  records: readonly ScreenshotRecord[],
): Promise<ScreenshotManifest> {
  const script = `
    import { mergeScreenshotRecords, DEFAULT_SCREENSHOTS_DIR } from ${JSON.stringify(HELPER_URL)};
    const payload = JSON.parse(process.env.OPCORBIT_SCREENSHOT_RECORDS_JSON || '[]');
    const manifest = mergeScreenshotRecords(payload, DEFAULT_SCREENSHOTS_DIR);
    process.stdout.write(JSON.stringify(manifest));
  `;

  const stdout = execFileSync(
    process.execPath,
    ['--no-warnings', '--input-type=module', '-e', script],
    {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        OPCORBIT_SCREENSHOT_RECORDS_JSON: JSON.stringify(records),
      },
    },
  );
  return JSON.parse(stdout) as ScreenshotManifest;
}

export async function getScreenshotsDir(): Promise<string> {
  return SCREENSHOTS_DIR;
}
