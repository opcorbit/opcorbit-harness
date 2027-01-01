import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const desktopRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(desktopRoot, '../..');

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  define: { __WB30_WEB_PREVIEW__: 'false' },
  resolve: {
    dedupe: ['react', 'react-dom', 'lucide-react'],
    alias: [
      { find: '@features', replacement: path.resolve(repoRoot, 'features') },
      {
        find: 'react',
        replacement: path.resolve(desktopRoot, 'node_modules/react'),
      },
      {
        find: 'react-dom',
        replacement: path.resolve(desktopRoot, 'node_modules/react-dom'),
      },
      {
        find: 'lucide-react',
        replacement: path.resolve(desktopRoot, 'node_modules/lucide-react'),
      },
      {
        find: '@opcorbit/plane1-cockpit-ui/styles.css',
        replacement: path.resolve(
          repoRoot,
          'packages/plane1-cockpit-ui/src/styles/plane1-cockpit.css',
        ),
      },
      {
        find: '@opcorbit/plane1-cockpit-ui',
        replacement: path.resolve(
          repoRoot,
          'packages/plane1-cockpit-ui/src/index.ts',
        ),
      },
      {
        find: '@opcorbit/plane1-cockpit-runtime/host',
        replacement: path.resolve(
          repoRoot,
          'packages/plane1-cockpit-runtime/src/host-app.tsx',
        ),
      },
      {
        find: '@opcorbit/plane1-cockpit-runtime/adapter',
        replacement: path.resolve(
          repoRoot,
          'packages/plane1-cockpit-runtime/src/http-cockpit-adapter.ts',
        ),
      },
      {
        find: '@opcorbit/plane1-cockpit-runtime/client-types',
        replacement: path.resolve(
          repoRoot,
          'packages/plane1-cockpit-runtime/src/client-types.ts',
        ),
      },
    ],
  },
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    fs: {
      allow: [repoRoot],
    },
  },
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  build: {
    target: 'safari17',
    minify: 'esbuild',
    sourcemap: false,
    outDir: 'dist',
    emptyOutDir: true,
  },
});
