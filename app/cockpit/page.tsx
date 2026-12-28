import { notFound } from 'next/navigation';
import type { Plane1HostBootstrapConfig } from '@opcorbit/plane1-cockpit-runtime/client-types';
import { CockpitClientHost } from './CockpitClientHost';

export const dynamic = 'force-dynamic';

export default function CockpitPage() {
  // Physical commercial build guard: Plane 1 self-use cockpit is 404 in commercial builds.
  if (process.env.OPCORBIT_BUILD_PROFILE === 'commercial') {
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
