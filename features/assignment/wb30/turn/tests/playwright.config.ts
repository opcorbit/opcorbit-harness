import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'turn.spec.ts',
  outputDir: process.env.TURN_TEST_OUTPUT,
  workers: 1,
  reporter: 'list',
  use: {
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    launchOptions: { executablePath: process.env.TURN_CHROMIUM },
  },
});
