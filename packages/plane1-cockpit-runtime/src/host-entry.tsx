/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Browser mount entrypoint bundled by esbuild for the Plane 1 Thin Host Verification Page.
 */

import { createRoot } from 'react-dom/client';
import { Plane1ThinHostApp } from './host-app.tsx';
import type { Plane1HostBootstrapConfig } from './types.ts';

function readBootstrapConfig(): Plane1HostBootstrapConfig {
  const scriptEl = document.getElementById('opcorbit-plane1-bootstrap');
  if (!scriptEl?.textContent) {
    return {
      apiBaseUrl: window.location.origin,
      sessionToken: '',
      executionMode: 'byos_internal_self_use',
      initialBotId: null,
      initialWorktreeId: null,
      initialBrowserSessionId: 'cockpit-browser-main',
      initialBrowserTargetUrl: `${window.location.origin}/__local-browser-target?tag=cockpit-live`,
    };
  }
  return JSON.parse(scriptEl.textContent) as Plane1HostBootstrapConfig;
}

const rootEl = document.getElementById('root');
if (rootEl) {
  const config = readBootstrapConfig();
  createRoot(rootEl).render(<Plane1ThinHostApp config={config} />);
}
