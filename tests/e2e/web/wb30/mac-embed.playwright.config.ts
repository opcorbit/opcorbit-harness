// SPDX-License-Identifier: Apache-2.0

import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';

const outputDir = resolve(
  process.env.WB30_MAC_OUTPUT_DIR ?? resolve(tmpdir(), 'opcorbit-wb30-mac-embed'),
);

export default defineConfig({
  testDir: '.',
  testMatch: 'mac-embed.spec.ts',
  outputDir: resolve(outputDir, 'playwright'),
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 8_000 },
  reporter: [['list']],
  use: {
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    colorScheme: 'light',
    serviceWorkers: 'block',
  },
});
