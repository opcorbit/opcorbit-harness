import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';

const output = resolve(process.env.WB30_OUTPUT_DIR ?? resolve(tmpdir(), 'wb30-evidence'));

// The repository's existing Playwright invocation keeps its original test set.
process.env.WB30_SUITE = '1';

export default defineConfig({
  testDir: '.',
  testMatch: 'wb30.spec.ts',
  outputDir: resolve(output, 'artifacts'),
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 240_000,
  expect: { timeout: 5_000 },
  reporter: [['list'], ['json', { outputFile: resolve(output, 'report.json') }]],
  use: {
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    colorScheme: 'light',
    serviceWorkers: 'block',
    // Chromium also blocks non-loopback redirects and requests outside the page router.
    proxy: { server: 'http://127.0.0.1:1', bypass: '127.0.0.1' },
  },
});
