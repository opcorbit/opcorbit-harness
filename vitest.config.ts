import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@contracts': path.resolve(rootDir, 'contracts'),
      '@db': path.resolve(rootDir, 'db'),
      '@fixtures': path.resolve(rootDir, 'fixtures'),
      '@features': path.resolve(rootDir, 'features'),
      '@': path.resolve(rootDir, 'src'),
    },
  },
  test: {
    environment: 'node',
    fileParallelism: false,
    testTimeout: 30_000,
    include: ['tests/**/*.test.ts'],
    exclude: [
      'tests/e2e/**',
      'apps/desktop/**',
      'apps/mobile/**',
      'node_modules/**',
      '.next/**',
    ],
    reporters: ['default'],
  },
});
