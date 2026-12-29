import rootConfig from '../../vitest.config.ts';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: rootConfig.resolve,
  test: {
    environment: 'node',
    include: ['tests/**/*.test.{ts,tsx}'],
    testTimeout: 60_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
