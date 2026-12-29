/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Browser mount entrypoint bundled by esbuild for the Plane 1 Thin Host Verification Page.
 * Reads `sessionToken` strictly from the out-of-band host bridge (Tauri IPC / test harness
 * preload), NEVER from `GET /` HTML. High-risk human confirmation tokens are strictly
 * separated into an independent confirmation bridge (`__OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__`).
 */

import { createRoot } from 'react-dom/client';
import { Plane1ThinHostApp } from './host-app.tsx';
import type {
  Plane1HostBootstrapConfig,
  Plane1HostBridge,
  Plane1HumanConfirmBridge,
} from './client-types.ts';

declare global {
  interface Window {
    __OPCORBIT_PLANE1_HOST_BRIDGE__?: Plane1HostBridge;
    __OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__?: Plane1HumanConfirmBridge;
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
  const confirmBridge = window.__OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__;
  createRoot(rootEl).render(
    <Plane1ThinHostApp
      config={config}
      sessionToken={sessionToken}
      requestHumanConfirmToken={
        confirmBridge
          ? (ctx) => confirmBridge.requestHumanConfirmToken(ctx)
          : undefined
      }
    />,
  );
}
