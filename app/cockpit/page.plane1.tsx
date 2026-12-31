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
  if (forwardedHost !== null && (!isExactLoopbackHost(forwardedHost) ||
      forwardedHost.trim().toLowerCase() !== host?.trim().toLowerCase())) {
    notFound();
  }

  let targetUrl: string | null = null;
  try {
    const runtime = new URL(process.env.PLANE1_RUNTIME_URL ?? 'http://127.0.0.1:4310');
    if (runtime.protocol === 'http:' && isExactLoopbackHost(runtime.host)) {
      targetUrl = `${runtime.origin}/__local-browser-target?tag=web-cockpit-live`;
    }
  } catch {
    // An invalid upstream is diagnosed by the same-origin health probe.
  }

  // Public non-secret bootstrap config ONLY (ZERO sessionToken / humanConfirmToken in HTML/RSC).
  // Unified WB30 workspace is strictly opt-in (default OFF) so #16 legacy shell stays default.
  const bootstrapConfig: Plane1HostBootstrapConfig = {
    apiBaseUrl: '',
    webWorkspace: process.env.OPCORBIT_UNIFIED_WORKSPACE === '1' ? {
      displayName: process.env.OPCORBIT_WORKBENCH_NAME?.trim() || '我',
      projectName: process.env.OPCORBIT_WORKBENCH_PROJECT?.trim() || undefined,
    } : undefined,
    ip01Preview: process.env.OPCORBIT_IP01_PREVIEW === '1' || Boolean(process.env.IP01_DEPLOYMENT_ID?.trim()),
    executionMode: 'byos_internal_self_use',
    initialBotId: null,
    initialWorktreeId: null,
    initialBrowserSessionId: 'cockpit-browser-main',
    initialBrowserTargetUrl: targetUrl,
  };

  return <CockpitClientHost config={bootstrapConfig} />;
}
