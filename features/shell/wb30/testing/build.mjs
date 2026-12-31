// SPDX-License-Identifier: Apache-2.0

import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testingDir = dirname(fileURLToPath(import.meta.url));
const output = process.env.WB30_TEST_OUTPUT;
if (!output) throw new Error('Set WB30_TEST_OUTPUT to an isolated test output directory.');
const require = createRequire(import.meta.url);
const vitestRequire = createRequire(require.resolve('vitest/package.json'));
const { build } = await import(pathToFileURL(vitestRequire.resolve('vite')).href);
await build({
  configFile: false,
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  root: resolve(testingDir, '../../../..'),
  build: {
    lib: {
      entry: resolve(testingDir, 'fixture.tsx'),
      name: 'WorkbenchNavFixture',
      formats: ['iife'],
      fileName: () => 'fixture.js',
      cssFileName: 'fixture',
    },
    outDir: resolve(output, 'fixture'),
    emptyOutDir: true,
  },
});
