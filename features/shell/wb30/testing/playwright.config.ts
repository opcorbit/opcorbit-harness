// SPDX-License-Identifier: Apache-2.0

import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';

const output = process.env.WB30_TEST_OUTPUT;
if (!output) throw new Error('Set WB30_TEST_OUTPUT to an isolated test output directory.');

export default defineConfig({
  testDir: '.',
  outputDir: resolve(output, 'playwright'),
  workers: 2,
  reporter: 'list',
  use: {
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        launchOptions: { executablePath: process.env.WB30_CHROMIUM_EXECUTABLE },
      },
    },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
});
