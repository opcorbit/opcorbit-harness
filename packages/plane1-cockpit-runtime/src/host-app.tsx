/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Thin, zero-friction React Host App mounting `<Plane1CockpitShell adapter={adapter} />`.
 * Neutral gray/white default with instant light/dark toggle; reusable verbatim in Web (`app/`)
 * and OpcOrbit Desktop (`apps/desktop/`).
 */

'use client';

import { useEffect, useState } from 'react';
import {
  Plane1CockpitShell,
  type CockpitThemeMode,
} from '../../plane1-cockpit-ui/src/index';
import { HttpCockpitAdapter } from './http-cockpit-adapter.ts';
import type {
  Plane1CockpitClientState,
  Plane1HostBootstrapConfig,
} from './types.ts';

export interface Plane1ThinHostAppProps {
  readonly config: Plane1HostBootstrapConfig;
  /** Out-of-band session token injected by trusted host (Tauri IPC / Web BFF / test harness). */
  readonly sessionToken: string;
  /** Optional out-of-band independent human confirmation credential. */
  readonly humanConfirmToken?: string | null;
  readonly adapter?: HttpCockpitAdapter;
  readonly initialTheme?: CockpitThemeMode;
}

export function Plane1ThinHostApp({
  config,
  sessionToken,
  humanConfirmToken,
  adapter: externalAdapter,
  initialTheme = 'light',
}: Plane1ThinHostAppProps) {
  const [adapter] = useState(
    () =>
      externalAdapter ??
      new HttpCockpitAdapter({
        baseUrl: config.apiBaseUrl,
        sessionToken,
        humanConfirmToken,
        initialExecutionMode: config.executionMode,
        initialBotId: config.initialBotId,
        initialWorktreeId: config.initialWorktreeId,
        browserSessionId: config.initialBrowserSessionId,
        defaultBrowserTargetUrl: config.initialBrowserTargetUrl,
      }),
  );
  const [state, setState] = useState<Plane1CockpitClientState>(() =>
    adapter.getState(),
  );
  const [theme, setTheme] = useState<CockpitThemeMode>(initialTheme);

  useEffect(() => {
    const unsubscribe = adapter.subscribe((next) => {
      setState(next);
    });
    void adapter.hydrateAll();
    return unsubscribe;
  }, [adapter]);

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  };

  return (
    <Plane1CockpitShell
      adapter={adapter}
      executionMode={state.executionMode}
      theme={theme}
      topBannerExtraSlot={
        <button
          type="button"
          className="p1-btn"
          onClick={toggleTheme}
          data-testid="theme-toggle-btn"
        >
          {theme === 'dark' ? '浅色' : '暗色'}
        </button>
      }
      bots={state.bots}
      activeBotId={state.activeBotId}
      worktrees={state.worktrees}
      activeWorktreeId={state.activeWorktreeId}
      sessions={state.sessions}
      quotas={state.quotas}
      singleActiveOwnership={state.singleActiveOwnership}
      engines={state.engines}
      engineSelection={state.engineSelection}
      messages={state.messages}
      decisions={state.decisions}
      isTurnRunning={state.isTurnRunning}
      diffFiles={state.diffFiles}
      diffAnnotations={state.diffAnnotations}
      browserOps={state.browserOps}
    />
  );
}
