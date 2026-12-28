import type { NextConfig } from 'next';

const isCommercialProfile = process.env.OPCORBIT_BUILD_PROFILE === 'commercial';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  experimental: {
    externalDir: true,
  },
  ...(isCommercialProfile
    ? {}
    : {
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
