/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Thin, zero-friction React Host App mounting `<Plane1CockpitShell adapter={adapter} />`.
 * Neutral gray/white default with instant light/dark toggle; reusable verbatim in Web (`app/cockpit`)
 * and OpcOrbit Desktop (`apps/desktop/`). Strictly pure HTTP/SSE client (zero CLI driver imports).
 */

'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Plane1CockpitShell,
  type CockpitThemeMode,
  type CommandPaletteActionItem,
  type ExecutionMode,
} from '../../plane1-cockpit-ui/src/index';
import { Ip01ReportPanel } from '../../plane1-cockpit-ui/src/components/Ip01ReportPanel';
import { HttpCockpitAdapter } from './http-cockpit-adapter.ts';
import type {
  Plane1CockpitClientState,
  Plane1HostBootstrapConfig,
  Plane1HumanConfirmProvider,
} from './client-types.ts';

export interface Plane1ThinHostAppProps {
  readonly config: Plane1HostBootstrapConfig;
  /** Out-of-band session token injected by trusted host (Tauri IPC / Web BFF / test harness). */
  readonly sessionToken: string;
  /**
   * Independent high-risk human confirmation provider (kept strictly separate from `sessionToken`).
   * In Tauri Desktop this invokes `confirm_human_action` IPC only when an operator confirms an
   * irreversible action.
   */
  readonly requestHumanConfirmToken?: Plane1HumanConfirmProvider;
  readonly adapter?: HttpCockpitAdapter;
  readonly initialTheme?: CockpitThemeMode;
  /** Optional controlled theme override (e.g. Desktop OS theme synchronization). */
  readonly theme?: CockpitThemeMode;
  readonly onThemeChange?: (next: CockpitThemeMode) => void;
  /** Set false when outer host (e.g. Desktop) already renders the independent pinned 54-char BYOS top bar. */
  readonly showTopBanner?: boolean;
  readonly topBannerExtraSlot?: ReactNode;
  readonly extraPaletteCommands?: readonly CommandPaletteActionItem[];
  /** Hard-freezes message sending across QueuedComposer & HttpCockpitAdapter (e.g. during channel switch / split-brain lock). */
  readonly composerDisabled?: boolean;
  readonly composerBlockedReason?: string | null;
  /** Optional controlled authoritative executionMode synced from outer host into HttpCockpitAdapter. */
  readonly executionMode?: ExecutionMode;
  readonly onExecutionModeObserved?: (mode: ExecutionMode) => void;
  readonly onHydrationError?: (message: string | null) => void;
}

export function Plane1ThinHostApp({
  config,
  sessionToken,
  requestHumanConfirmToken,
  adapter: externalAdapter,
  initialTheme = 'light',
  theme: controlledTheme,
  onThemeChange,
  showTopBanner = true,
  topBannerExtraSlot,
  extraPaletteCommands,
  composerDisabled = false,
  composerBlockedReason = null,
  executionMode: controlledExecutionMode,
  onExecutionModeObserved,
  onHydrationError,
}: Plane1ThinHostAppProps) {
  const [adapter] = useState(
    () =>
      externalAdapter ??
      new HttpCockpitAdapter({
        baseUrl: config.apiBaseUrl,
        sessionToken,
        requestHumanConfirmToken,
        initialExecutionMode: config.executionMode,
        initialBotId: config.initialBotId,
        initialWorktreeId: config.initialWorktreeId,
        browserSessionId: config.initialBrowserSessionId,
        defaultBrowserTargetUrl: config.initialBrowserTargetUrl,
      }),
  );
  const [reportOnly, setReportOnly] = useState<boolean | null>(config.ip01Reports ? null : false);
  const [state, setState] = useState<Plane1CockpitClientState>(() =>
    adapter.getState(),
  );
  const [internalTheme, setInternalTheme] =
    useState<CockpitThemeMode>(initialTheme);

  const activeTheme = controlledTheme ?? internalTheme;
  const onExecutionModeObservedRef = useRef(onExecutionModeObserved);
  onExecutionModeObservedRef.current = onExecutionModeObserved;
  const onHydrationErrorRef = useRef(onHydrationError);
  onHydrationErrorRef.current = onHydrationError;
  const lastObservedExecutionModeRef = useRef<ExecutionMode>(
    controlledExecutionMode ?? adapter.getState().executionMode,
  );

  useEffect(() => {
    if (controlledExecutionMode !== undefined) {
      lastObservedExecutionModeRef.current = controlledExecutionMode;
      adapter.syncExecutionMode(controlledExecutionMode);
    }
  }, [adapter, controlledExecutionMode]);

  useEffect(() => {
    const blockedReason = composerDisabled
      ? (composerBlockedReason ?? '正在核验运行路径切换授权，已暂时冻结消息发送。')
      : composerBlockedReason;
    adapter.setSendingBlocked(blockedReason);
  }, [adapter, composerDisabled, composerBlockedReason]);

  useEffect(() => {
    if (!config.ip01Reports) return;
    let active = true;
    void adapter.ip01Actions.listReports().then(({ canManage }) => {
      if (active) setReportOnly(!canManage);
    }).catch(() => { if (active) setReportOnly(false); });
    return () => { active = false; };
  }, [adapter, config.ip01Reports]);

  useEffect(() => {
    if (reportOnly === null) return;
    if (reportOnly) return adapter.subscribe(setState);
    const notifyExecutionModeIfChanged = (mode: ExecutionMode) => {
      if (mode !== lastObservedExecutionModeRef.current) {
        lastObservedExecutionModeRef.current = mode;
        onExecutionModeObservedRef.current?.(mode);
      }
    };
    const unsubscribe = adapter.subscribe((next) => {
      setState(next);
      // Grok P2-1 / Codex P1-02c: Share one mode deduplication gate across subscription & hydrateAll promise
      notifyExecutionModeIfChanged(next.executionMode);
    });
    void adapter
      .hydrateAll()
      .then((hydrated) => {
        onHydrationErrorRef.current?.(null);
        notifyExecutionModeIfChanged(hydrated.executionMode);
      })
      .catch((err: unknown) => {
        const msg =
          err instanceof Error ? err.message : '无法连接 Plane 1 本地运行时';
        onHydrationErrorRef.current?.(msg);
      });
    return unsubscribe;
  }, [adapter, reportOnly]);

  const toggleTheme = () => {
    const next: CockpitThemeMode = activeTheme === 'dark' ? 'light' : 'dark';
    if (controlledTheme === undefined) {
      setInternalTheme(next);
    }
    onThemeChange?.(next);
  };

  if (reportOnly === null) return <p role="status">正在核验访问权限。</p>;
  if (reportOnly) return <main>{state.lastRevocationReason
    ? <p role="alert">{state.lastRevocationReason}</p> : <Ip01ReportPanel actions={adapter.ip01Actions} />}</main>;

  return (
    <Plane1CockpitShell
      adapter={adapter}
      executionMode={state.executionMode}
      ip01={state.ip01}
      activeSourceScope={state.activeSourceScope}
      sourceTarget={state.sourceTarget}
      sourceLinksByMessageId={state.sourceLinksByMessageId}
      theme={activeTheme}
      showTopBanner={showTopBanner}
      topBannerExtraSlot={
        <>
          {topBannerExtraSlot}
          <button
            type="button"
            className="p1-btn"
            onClick={toggleTheme}
            data-testid="theme-toggle-btn"
          >
            {activeTheme === 'dark' ? '浅色' : '暗色'}
          </button>
        </>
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
      composerDisabled={composerDisabled || Boolean(composerBlockedReason)}
      composerPlaceholder={
        composerDisabled || composerBlockedReason
          ? (composerBlockedReason ?? '运行路径核验中，消息发送已冻结…')
          : undefined
      }
      errorMessage={state.errorMessage}
      onDismissError={() => adapter.clearError()}
      diffFiles={state.diffFiles}
      diffAnnotations={state.diffAnnotations}
      browserOps={state.browserOps}
      extraPaletteCommands={extraPaletteCommands}
    />
  );
}
