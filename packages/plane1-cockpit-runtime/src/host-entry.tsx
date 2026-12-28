/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Browser mount entrypoint bundled by esbuild for the Plane 1 Thin Host Verification Page.
 * Reads `sessionToken` strictly from the out-of-band host bridge (Tauri IPC / test harness
 * preload), NEVER from `GET /` HTML.
 */

import { createRoot } from 'react-dom/client';
import { Plane1ThinHostApp } from './host-app.tsx';
import type {
  Plane1HostBootstrapConfig,
  Plane1HostBridge,
} from './types.ts';

declare global {
  interface Window {
    __OPCORBIT_PLANE1_HOST_BRIDGE__?: Plane1HostBridge;
  }
}

function readBootstrapConfig(): Plane1HostBootstrapConfig {
  const scriptEl = document.getElementById('opcorbit-plane1-bootstrap');
  if (!scriptEl?.textContent) {
    return {
      apiBaseUrl: window.location.origin,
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
  const bridge = window.__OPCORBIT_PLANE1_HOST_BRIDGE__;
  const sessionToken = bridge?.getSessionToken?.() ?? '';
  const humanConfirmToken = bridge?.getHumanConfirmToken?.() ?? null;
  createRoot(rootEl).render(
    <Plane1ThinHostApp
      config={config}
      sessionToken={sessionToken}
      humanConfirmToken={humanConfirmToken}
    />,
  );
}
