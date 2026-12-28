import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { Plane1HostBootstrapConfig } from '@opcorbit/plane1-cockpit-runtime/client-types';
import { CockpitClientHost } from './CockpitClientHost';

export const dynamic = 'force-dynamic';

const LOOPBACK_HOST_PATTERNS: readonly RegExp[] = [
  /^127\.0\.0\.1(?::(\d{1,5}))?$/,
  /^localhost(?::(\d{1,5}))?$/i,
  /^\[::1\](?::(\d{1,5}))?$/,
];

function isExactLoopbackHost(raw: string | null): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || /\s|,/.test(trimmed)) return false;
  for (const pat of LOOPBACK_HOST_PATTERNS) {
    const m = pat.exec(trimmed);
    if (m) {
      if (m[1] === undefined) return true;
      const port = Number(m[1]);
      return Number.isInteger(port) && port >= 1 && port <= 65535;
    }
  }
  return false;
}

export default async function CockpitPage() {
  // P0-1 & P1-2 Hard Gate: disabled in commercial builds AND whenever opt-in flag is not '1'
  if (
    process.env.OPCORBIT_BUILD_PROFILE === 'commercial' ||
    process.env.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT !== '1'
  ) {
    notFound();
  }

  // Anti-DNS-rebinding & anti-LAN guard on SSR cockpit page
  const reqHeaders = await headers();
  const host = reqHeaders.get('host');
  const forwardedHost = reqHeaders.get('x-forwarded-host');
  if (!isExactLoopbackHost(host)) {
    notFound();
  }
  if (forwardedHost && !isExactLoopbackHost(forwardedHost)) {
    notFound();
  }

  const runtimeOrigin = (
    process.env.PLANE1_RUNTIME_URL ?? 'http://127.0.0.1:4310'
  ).replace(/\/+$/, '');

  // Public non-secret bootstrap config ONLY (ZERO sessionToken / humanConfirmToken in HTML/RSC).
  const bootstrapConfig: Plane1HostBootstrapConfig = {
    apiBaseUrl: '',
    executionMode: 'byos_internal_self_use',
    initialBotId: null,
    initialWorktreeId: null,
    initialBrowserSessionId: 'cockpit-browser-main',
    initialBrowserTargetUrl: `${runtimeOrigin}/__local-browser-target?tag=web-cockpit-live`,
  };

  return <CockpitClientHost config={bootstrapConfig} />;
}
