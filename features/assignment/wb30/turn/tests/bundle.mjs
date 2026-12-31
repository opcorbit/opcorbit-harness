import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const tools = createRequire(require.resolve('tsx'));
const { build } = tools('esbuild');

if (!process.env.TURN_TEST_BUNDLE) throw new Error('Set TURN_TEST_BUNDLE to an absolute output directory.');

await build({
  entryPoints: [fileURLToPath(new URL('./fixture.tsx', import.meta.url))],
  outdir: process.env.TURN_TEST_BUNDLE,
  bundle: true,
  jsx: 'automatic',
  loader: { '.module.css': 'local-css' },
});
