// SPDX-License-Identifier: Apache-2.0
// Isolated Vite bundler for Chromium full-stack UnifiedWorkbench E2E (reuses vitest's vite@8.4.6, 0 Role I config edits).

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '../../../..');
const outputDir = resolve(process.env.WB30_MAC_OUTPUT_DIR ?? resolve(tmpdir(), 'opcorbit-wb30-mac-embed'));
const bundleDir = resolve(outputDir, 'bundle');

const require = createRequire(import.meta.url);
const vitestRequire = createRequire(require.resolve('vitest/package.json'));
const { build } = await import(pathToFileURL(vitestRequire.resolve('vite')).href);

await build({
  configFile: false,
  logLevel: 'silent',
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  root: repoRoot,
  resolve: {
    alias: [
      { find: '@contracts', replacement: resolve(repoRoot, 'contracts') },
      { find: '@features', replacement: resolve(repoRoot, 'features') },
      { find: '@/', replacement: `${resolve(repoRoot, 'src')}/` },
      {
        find: '@opcorbit/plane1-cockpit-ui/styles.css',
        replacement: resolve(repoRoot, 'packages/plane1-cockpit-ui/src/styles/plane1-cockpit.css'),
      },
      {
        find: '@opcorbit/plane1-cockpit-ui',
        replacement: resolve(repoRoot, 'packages/plane1-cockpit-ui/src/index.ts'),
      },
      {
        find: '@opcorbit/plane1-cockpit-runtime/host',
        replacement: resolve(repoRoot, 'packages/plane1-cockpit-runtime/src/host-app.tsx'),
      },
      {
        find: '@opcorbit/plane1-cockpit-runtime/adapter',
        replacement: resolve(repoRoot, 'packages/plane1-cockpit-runtime/src/http-cockpit-adapter.ts'),
      },
      {
        find: '@opcorbit/plane1-cockpit-runtime/client-types',
        replacement: resolve(repoRoot, 'packages/plane1-cockpit-runtime/src/client-types.ts'),
      },
    ],
  },
  build: {
    lib: {
      entry: resolve(scriptDir, 'mac-embed-harness.tsx'),
      name: 'Wb30MacEmbedHarness',
      formats: ['iife'],
      fileName: () => 'harness.js',
      cssFileName: 'harness',
    },
    outDir: bundleDir,
    emptyOutDir: true,
  },
});

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpcOrbit WB30 Mac Embed Harness</title>
  <link rel="stylesheet" href="./harness.css" />
  <style>html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; }</style>
</head>
<body>
  <div id="root"></div>
  <script src="./harness.js"></script>
</body>
</html>
`;
fs.writeFileSync(resolve(bundleDir, 'index.html'), html, 'utf8');
