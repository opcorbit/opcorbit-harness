import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'home.spec.ts',
  workers: 1,
  reporter: 'list',
  timeout: 20000,
  use: {
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    launchOptions: { executablePath: process.env.HOME_WB30_CHROMIUM || undefined },
  },
});
