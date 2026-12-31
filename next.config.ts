import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const CONFIG_DIR = path.dirname(fileURLToPath(import.meta.url));
const isCommercialProfile = process.env.OPCORBIT_BUILD_PROFILE === 'commercial';

const commercialTracingExcludeGlobs = [
  './packages/plane1-*/**',
  'packages/plane1-*/**',
  './packages/**',
  'packages/**',
  './app/cockpit/**',
  'app/cockpit/**',
  './app/api/plane1/**',
  'app/api/plane1/**',
  './apps/**',
  'apps/**',
  './tests/**',
  'tests/**',
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  pageExtensions: isCommercialProfile
    ? ['tsx', 'ts', 'jsx', 'js']
    : ['plane1.tsx', 'plane1.ts', 'tsx', 'ts', 'jsx', 'js'],
  ...(isCommercialProfile
    ? {
        typescript: {
          tsconfigPath: 'tsconfig.commercial.json',
        },
        adapterPath: path.resolve(
          CONFIG_DIR,
          'scripts/commercial-nft-adapter.mjs',
        ),
        outputFileTracingExcludes: {
          '*': commercialTracingExcludeGlobs,
          '**': commercialTracingExcludeGlobs,
          '/**/*': commercialTracingExcludeGlobs,
        },
      }
    : {
        experimental: {
          externalDir: true,
        },
        transpilePackages: [
          '@opcorbit/plane1-cockpit-ui',
          '@opcorbit/plane1-cockpit-runtime',
        ],
      }),
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(self), geolocation=()',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
