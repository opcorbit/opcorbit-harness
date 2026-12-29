import type { NextConfig } from 'next';

const isCommercialProfile = process.env.OPCORBIT_BUILD_PROFILE === 'commercial';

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
            value: 'camera=(), microphone=(), geolocation=()',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
