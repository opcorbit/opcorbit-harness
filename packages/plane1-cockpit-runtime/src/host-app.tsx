/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Thin, zero-friction React Host App mounting `<Plane1CockpitShell adapter={adapter} />`.
 * Neutral gray/white default with instant light/dark toggle; reusable verbatim in Web (`app/cockpit`)
 * and OpcOrbit Desktop (`apps/desktop/`). Strictly pure HTTP/SSE client (zero CLI driver imports).
 */

'use client';

import { OpcOrbitLoader } from '../../../src/ui/harness/OpcOrbitBrandCore';
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  Plane1CockpitShell,
  type CockpitThemeMode,
  type CommandPaletteActionItem,
  type ExecutionMode,
} from '../../plane1-cockpit-ui/src/index';
import { Ip01ReportPanel } from '../../plane1-cockpit-ui/src/components/Ip01ReportPanel';
import { HttpCockpitAdapter, type Plane1HostAccess } from './http-cockpit-adapter.ts';
import {
  IP01_INTERNAL_NOTICE,
  type Ip01Role,
  type Ip01View,
  type Plane1CockpitClientState,
  type Plane1HostBootstrapConfig,
  type Plane1HumanConfirmProvider,
} from './client-types.ts';

type HostAccess = Plane1HostAccess | { kind: 'waiting'; ip01: boolean };

/**
 * Role-lock lifecycle boundary (Issue #10 Part 3):
 * - Scope: strictly bound to the current mounted `Plane1ThinHostApp` document instance
 *   (in-memory `useRef` + `HttpCockpitAdapter` instance state); never persisted to Web Storage.
 * - In-page reconnects (`online` / retry button): once verified, the session role (`owner` or
 *   `reviewer`) is immutable for the lifetime of the mounted document — both `reviewer -> owner`
 *   escalation and `owner -> reviewer` mid-session drift fail closed.
 * - Full hard page reload: destroys JS memory and starts a fresh cold-open handshake
 *   (`reconnect = false`) where the runtime `/api/plane1/ip01/handshake` + BFF/host bridge
 *   credential is the authoritative boundary. Persisting `lockedRole` in `sessionStorage` would
 *   not add a trusted security boundary (same-origin mutable) and would break legitimate
 *   cross-reload owner/reviewer switching in single-tab testing and multi-entry workbenches.
 */
export const IP01_ROLE_LOCK_LIFECYCLE = Object.freeze({
  scope: 'in_memory_document_session',
  persistsAcrossHardReload: false,
  immutableAcrossInPageReconnects: true,
  storagePersistence: 'none',
} as const);

export type Ip01RoleLockEvaluation =
  | { readonly ok: true; readonly nextLockedRole: Ip01Role }
  | {
      readonly ok: false;
      readonly lockedRole: Ip01Role;
      readonly observedRole: Ip01Role;
      readonly reason: 'role_changed_during_session';
    };

export function evaluateIp01RoleLock(
  currentLockedRole: Ip01Role | null,
  observedRole: Ip01Role,
): Ip01RoleLockEvaluation {
  if (currentLockedRole !== null && currentLockedRole !== observedRole) {
    return {
      ok: false,
      lockedRole: currentLockedRole,
      observedRole,
      reason: 'role_changed_during_session',
    };
  }
  return {
    ok: true,
    nextLockedRole: currentLockedRole ?? observedRole,
  };
}

export interface Ip01ReconnectDraftScope {
  readonly deploymentId: string;
  readonly bootGeneration: number;
  readonly role: Ip01Role;
  readonly actorId: string | null;
  readonly projectId: string | null;
  readonly botId: string | null;
  readonly conversationId: string | null;
}

export interface Ip01ReconnectDraftSnapshot {
  readonly scope: Ip01ReconnectDraftScope;
  readonly text: string;
  readonly revocationEpoch?: number;
}

/**
 * In ordinary (non-IP01) mode, keep the mounted `<Plane1CockpitShell>` alive across
 * transient offline/online re-checks so unsent composer input is never wiped.
 * Only fail closed when health actually fails or transitions into IP01/readonly.
 */
export function shouldPreserveOrdinaryShellOnReconnect(
  previous: HostAccess,
  ip01Expected: boolean,
): boolean {
  return previous.kind === 'ordinary' && !ip01Expected;
}

/**
 * In IP01 mode, going offline must immediately fail closed and unmount the cockpit shell
 * so the composer is non-editable while network/session continuity cannot be verified.
 * Ordinary (non-IP01) workspaces stay mounted across transient offline flaps.
 */
export function shouldFailClosedOnOffline(isIp01Mode: boolean): boolean {
  return isIp01Mode;
}

/**
 * Any in-session Bot or Conversation switch while mounted must immediately clear the
 * in-memory IP01 reconnect draft snapshot so switching `A -> B -> A` never resurrects
 * a ghost draft from an earlier scope.
 */
export function shouldResetIp01DraftOnScopeChange(
  previousKey: string | null,
  nextKey: string | null,
): boolean {
  return previousKey !== null && nextKey !== previousKey;
}

/**
 * Strictly scopes in-memory IP01 draft restoration to the exact same verified
 * deployment, boot generation, role, non-empty verified actorId, project, bot,
 * and conversation. Returns empty string if actorId is missing/empty or on any
 * mismatch so drafts never leak across roles, identities, scopes, revocations,
 * or hard page reloads.
 */
export function resolveIp01ReconnectDraft(
  snapshot: Ip01ReconnectDraftSnapshot | null,
  nextScope: Ip01ReconnectDraftScope | null,
  currentRevocationEpoch?: number,
): string {
  if (!snapshot || !nextScope || snapshot.text.length === 0) return '';
  if (
    currentRevocationEpoch !== undefined &&
    snapshot.revocationEpoch !== undefined &&
    snapshot.revocationEpoch !== currentRevocationEpoch
  ) {
    return '';
  }
  const savedActorId = snapshot.scope.actorId?.trim() ?? '';
  const nextActorId = nextScope.actorId?.trim() ?? '';
  if (!savedActorId || !nextActorId || savedActorId !== nextActorId) {
    return '';
  }
  if (
    snapshot.scope.deploymentId !== nextScope.deploymentId ||
    snapshot.scope.bootGeneration !== nextScope.bootGeneration ||
    snapshot.scope.role !== nextScope.role ||
    snapshot.scope.projectId !== nextScope.projectId ||
    snapshot.scope.botId !== nextScope.botId ||
    snapshot.scope.conversationId !== nextScope.conversationId
  ) {
    return '';
  }
  return snapshot.text;
}

function ownerScopeKeyFromState(clientState: Plane1CockpitClientState): string {
  return JSON.stringify([
    clientState.activeSourceScope?.projectId ?? null,
    clientState.activeBotId,
    clientState.activeSourceScope?.conversationId ?? null,
  ]);
}

function buildIp01DraftScope(
  role: Ip01Role,
  actorId: string | null,
  clientState: Plane1CockpitClientState,
): Ip01ReconnectDraftScope | null {
  const ip01 = clientState.ip01;
  const normalizedActorId = actorId?.trim() ?? '';
  if (!ip01 || ip01.state !== 'ready' || !normalizedActorId) return null;
  return {
    deploymentId: ip01.deploymentId,
    bootGeneration: ip01.bootGeneration,
    role,
    actorId: normalizedActorId,
    projectId: clientState.activeSourceScope?.projectId ?? null,
    botId: clientState.activeBotId,
    conversationId: clientState.activeSourceScope?.conversationId ?? null,
  };
}

function visibleOwnerViews(host: HTMLElement): readonly [Ip01View, Ip01View | null, Ip01View | null, Ip01View | null] {
  const tab = host.querySelector('[data-testid="right-context-drawer"] [role="tab"][aria-selected="true"]');
  let drawer: Ip01View | null = null;
  switch (tab?.getAttribute('data-testid')) {
    case 'right-drawer-tab-diff': drawer = 'diff'; break;
    case 'right-drawer-tab-terminal': drawer = 'terminal'; break;
    case 'right-drawer-tab-browser': drawer = 'browser'; break;
    case 'right-drawer-tab-needs_you': drawer = 'needs_you'; break;
  }
  return [
    (host.querySelector<HTMLElement>('[data-workspace-view]')?.dataset.workspaceView as Ip01View | undefined) ??
      (host.querySelector('[data-focus-mode="true"]') ? 'focus' : 'workspace'),
    host.querySelector('[data-testid="center-stage"] > details[open]') ? 'preview_details' : null,
    drawer,
    host.querySelector('[data-testid="command-palette"]') ? 'command_palette' : null,
  ];
}

function Ip01Gate({ children, ip01 }: { children: ReactNode; ip01: boolean }) {
  return (
    <main style={{ width: '100%', minHeight: 0, overflowY: 'auto' }}>
      {ip01 && (
        <div data-testid="ip01-gate-notice" style={{
          position: 'sticky', top: 0, background: '#fef3c7', color: '#78350f', padding: '8px 14px', zIndex: 1,
        }}>
          {IP01_INTERNAL_NOTICE}
        </div>
      )}
      <div style={{ padding: '0 14px' }}>{children}</div>
    </main>
  );
}

export interface Plane1ThinHostAppProps {
  readonly config: Plane1HostBootstrapConfig;
  readonly ownerWorkspace?: ComponentType<{
    adapter: HttpCockpitAdapter;
    state: Plane1CockpitClientState;
    profile: NonNullable<Plane1HostBootstrapConfig['webWorkspace']>;
    readOnly?: boolean;
  }>;
  /** Out-of-band session token injected by trusted host (Tauri IPC / Web BFF / test harness). */
  readonly sessionToken: string;
  readonly readSessionToken?: () => string | null;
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
  ownerWorkspace: Workspace,
  sessionToken,
  readSessionToken,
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
  const ip01Expected = Boolean(config.ip01Preview || config.ip01Reports);
  const [access, setAccess] = useState<HostAccess>({ kind: 'waiting', ip01: ip01Expected });
  const [retry, setRetry] = useState(0);
  const [draftResetEpoch, setDraftResetEpoch] = useState(() => adapter.getDraftRevocationEpoch());
  const ownerHost = useRef<HTMLDivElement>(null);
  const lockedRole = useRef<Ip01Role | null>(null);
  const verifiedActorIdRef = useRef<string | null>(null);
  const ip01ReconnectDraftRef = useRef<Ip01ReconnectDraftSnapshot | null>(null);
  const pendingReconnectRestoreRef = useRef<string>('');
  const lastOwnerScopeKeyRef = useRef<string | null>(null);
  const activeAccessAbortRef = useRef<AbortController | null>(null);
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

  useEffect(() => adapter.subscribe((next) => {
    setState(next);
    if (next.executionMode !== lastObservedExecutionModeRef.current) {
      lastObservedExecutionModeRef.current = next.executionMode;
      onExecutionModeObservedRef.current?.(next.executionMode);
    }
  }), [adapter]);

  // Synchronously wipe saved IP01 draft on ANY HTTP 401/403 or revocation signal,
  // even from a superseded in-flight request while reconnect health/handshake is pending
  // or after the composer has already mounted.
  useEffect(() => adapter.subscribeDraftRevocation((epoch) => {
    ip01ReconnectDraftRef.current = null;
    pendingReconnectRestoreRef.current = '';
    setDraftResetEpoch(epoch);
  }), [adapter]);

  useEffect(() => {
    const controller = new AbortController();
    activeAccessAbortRef.current = controller;
    let ip01 = ip01Expected;
    let streamFailed = false;
    const clearSavedDraft = () => {
      ip01ReconnectDraftRef.current = null;
      pendingReconnectRestoreRef.current = '';
    };
    setAccess((previous) =>
      shouldPreserveOrdinaryShellOnReconnect(previous, ip01Expected)
        ? previous
        : {
            kind: 'waiting',
            ip01: ip01 || ('ip01' in previous ? previous.ip01 : previous.kind !== 'ordinary'),
          },
    );
    void (async () => {
      const next = await adapter.checkAccess({
        ip01Expected, reconnect: retry > 0, signal: controller.signal,
        sessionToken: readSessionToken?.(), lockedRole: lockedRole.current,
        legacyDesktopBridge: !showTopBanner && !readSessionToken,
        onIp01Detected: () => {
          ip01 = true;
          setAccess({ kind: 'waiting', ip01: true });
        },
      });
      if (controller.signal.aborted) return;
      if (next.kind === 'error') {
        if (next.clearDraft) clearSavedDraft();
        onHydrationErrorRef.current?.(next.message);
        setAccess(next);
        return;
      }
      if (next.kind === 'readonly') {
        clearSavedDraft();
        onHydrationErrorRef.current?.(null);
        setAccess(next);
        return;
      }
      if (next.kind === 'ordinary') {
        clearSavedDraft();
        verifiedActorIdRef.current = null;
        setAccess((previous) => (previous.kind === 'ordinary' ? previous : next));
        await adapter.hydrateAll({ healthChecked: true });
      } else if (next.kind === 'owner' || next.kind === 'reviewer') {
        const roleLock = evaluateIp01RoleLock(lockedRole.current, next.kind);
        if (!roleLock.ok) {
          clearSavedDraft();
          const message = '会话角色已变化，请核对本机授权。';
          onHydrationErrorRef.current?.(message);
          setAccess({ kind: 'error', ip01: true, message, clearDraft: true });
          return;
        }
        lockedRole.current = roleLock.nextLockedRole;
        verifiedActorIdRef.current = next.actorId ?? null;
        if (next.kind === 'reviewer') clearSavedDraft();
        await adapter.watchIp01Status(controller.signal, () => {
          streamFailed = true;
          if (adapter.getState().lastRevocationReason) clearSavedDraft();
          setAccess({ kind: 'error', ip01: true, message: '宿主状态流已断开，请重试连接。' });
        });
        if (controller.signal.aborted || streamFailed) return;
        if (adapter.getState().ip01?.state === 'readonly_pending_verification') {
          clearSavedDraft();
          setAccess(next);
          return;
        }
        if (next.kind === 'owner') {
          if (Workspace && config.webWorkspace) await adapter.hydrateWorkspace();
          else await adapter.hydrateAll({ healthChecked: true });
        }
        if (controller.signal.aborted || streamFailed) return;
        const hydrationRevocation = adapter.getState().lastRevocationReason;
        if (hydrationRevocation) {
          clearSavedDraft();
          onHydrationErrorRef.current?.(hydrationRevocation);
          setAccess({ kind: 'error', ip01: true, message: hydrationRevocation, clearDraft: true });
          return;
        }
        if (adapter.getState().ip01?.state === 'ready') {
          await adapter.recordIp01View(
            next.kind === 'owner'
              ? (Workspace && config.webWorkspace ? 'today' : 'workspace')
              : 'review_reports',
          );
        }
        if (controller.signal.aborted || streamFailed) return;
        const postViewRevocation = adapter.getState().lastRevocationReason;
        if (postViewRevocation) {
          clearSavedDraft();
          onHydrationErrorRef.current?.(postViewRevocation);
          setAccess({ kind: 'error', ip01: true, message: postViewRevocation, clearDraft: true });
          return;
        }
        if (next.kind === 'owner') {
          const latestState = adapter.getState();
          const nextScope = buildIp01DraftScope('owner', verifiedActorIdRef.current, latestState);
          const restored = resolveIp01ReconnectDraft(
            ip01ReconnectDraftRef.current,
            nextScope,
            adapter.getDraftRevocationEpoch(),
          );
          if (!restored) ip01ReconnectDraftRef.current = null;
          pendingReconnectRestoreRef.current = restored;
          lastOwnerScopeKeyRef.current = ownerScopeKeyFromState(latestState);
        }
      }
      if (controller.signal.aborted || streamFailed) return;
      onHydrationErrorRef.current?.(null);
      setAccess((previous) => (previous.kind === 'ordinary' && next.kind === 'ordinary' ? previous : next));
    })().catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const revocation = adapter.getState().lastRevocationReason;
      const clearDraft = Boolean((error as { clearDraft?: boolean } | null)?.clearDraft)
        || Boolean(revocation);
      if (clearDraft) clearSavedDraft();
      const message = revocation ?? (error instanceof Error ? error.message : '无法连接本地运行时。');
      setAccess({ kind: 'error', ip01, message, ...(clearDraft ? { clearDraft: true } : {}) });
      onHydrationErrorRef.current?.(message);
    });
    return () => {
      controller.abort();
      if (activeAccessAbortRef.current === controller) {
        activeAccessAbortRef.current = null;
      }
    };
  }, [Workspace, config.webWorkspace, adapter, ip01Expected, readSessionToken, retry, showTopBanner]);

  const isIp01Mode = ip01Expected || access.kind === 'owner' || access.kind === 'reviewer' ||
    access.kind === 'readonly' || ('ip01' in access && access.ip01) || Boolean(state.ip01);
  const needsNotice = config.executionMode === 'byos_internal_self_use' || isIp01Mode ||
    access.kind === 'error';
  useEffect(() => {
    if (!needsNotice) return;
    const reconnect = () => setRetry((value) => value + 1);
    window.addEventListener('online', reconnect);
    return () => window.removeEventListener('online', reconnect);
  }, [needsNotice]);

  useEffect(() => {
    if (!shouldFailClosedOnOffline(isIp01Mode)) return;
    const handleOffline = () => {
      activeAccessAbortRef.current?.abort();
      activeAccessAbortRef.current = null;
      pendingReconnectRestoreRef.current = '';
      setAccess({ kind: 'error', ip01: true, message: '网络连接已断开，待恢复后重新核验。' });
    };
    window.addEventListener('offline', handleOffline);
    return () => window.removeEventListener('offline', handleOffline);
  }, [isIp01Mode]);

  const readonly = access.kind === 'readonly' || state.ip01?.state === 'readonly_pending_verification';
  const lostAccess = needsNotice && Boolean(state.lastRevocationReason);
  useEffect(() => {
    if (readonly || lostAccess) {
      ip01ReconnectDraftRef.current = null;
      pendingReconnectRestoreRef.current = '';
    }
  }, [readonly, lostAccess]);

  const currentOwnerScopeKey = access.kind === 'owner' ? ownerScopeKeyFromState(state) : null;
  if (access.kind === 'owner' && shouldResetIp01DraftOnScopeChange(lastOwnerScopeKeyRef.current, currentOwnerScopeKey)) {
    ip01ReconnectDraftRef.current = null;
    pendingReconnectRestoreRef.current = '';
    lastOwnerScopeKeyRef.current = currentOwnerScopeKey;
  }

  // Consume one-shot reconnect restoration right after the owner shell mounts so
  // subsequent normal Bot/Conversation switches (A -> B -> A) never resurrect old drafts.
  useEffect(() => {
    if (access.kind === 'owner') {
      pendingReconnectRestoreRef.current = '';
    }
  }, [access.kind, currentOwnerScopeKey]);
  useEffect(() => {
    const host = ownerHost.current;
    if (access.kind !== 'owner' || readonly || lostAccess || !host) return;
    let current = visibleOwnerViews(host);
    let active = true;
    let writing = Promise.resolve();
    const observer = new MutationObserver(() => {
      const next = visibleOwnerViews(host);
      const changes = new Set(next.flatMap((view, index) => view === current[index] ? [] : [view ?? next[0]]));
      current = next;
      for (const view of changes) {
        writing = writing.then(() => adapter.recordIp01View(view)).catch(() => {
          if (!active) return;
          active = false;
          const revocation = adapter.getState().lastRevocationReason;
          if (revocation) {
            ip01ReconnectDraftRef.current = null;
            pendingReconnectRestoreRef.current = '';
          }
          setAccess({
            kind: 'error',
            ip01: true,
            message: revocation ?? '视图审计待核，请重试连接。',
            ...(revocation ? { clearDraft: true } : {}),
          });
        });
      }
    });
    observer.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-selected', 'data-focus-mode', 'data-workspace-view', 'open'] });
    return () => { active = false; observer.disconnect(); };
  }, [access.kind, adapter, lostAccess, readonly]);

  const toggleTheme = () => {
    const next: CockpitThemeMode = activeTheme === 'dark' ? 'light' : 'dark';
    if (controlledTheme === undefined) {
      setInternalTheme(next);
    }
    onThemeChange?.(next);
  };

  const reconnect = <button type="button" className="p1-btn"
    onClick={() => setRetry((value) => value + 1)}>重试连接</button>;
  if (readonly) {
    const status = access.kind === 'readonly' ? access.status : state.ip01;
    return (
      <Ip01Gate ip01>
        <h2>只读待核</h2>
        <p role="alert">核验原因：{status?.reason ?? 'runtime_reported_readonly'}</p>
        {status && <p>部署：{status.deploymentId} · 启动代次：{status.bootGeneration} · {status.channels.join(', ')}</p>}
        <p><a href={`${config.apiBaseUrl}/api/plane1/health`} target="_blank" rel="noreferrer">打开只读健康诊断</a></p>
        <p>如需停止已运行的工作，请使用独立的本机停止控制路径 <code>POST /control/v1/ip01/detached-stop</code>。</p>
        {reconnect}
      </Ip01Gate>
    );
  }
  if (access.kind === 'error' || (lostAccess && access.kind !== 'waiting')) {
    return <Ip01Gate ip01={needsNotice}>
      <p role="alert">{lostAccess ? state.lastRevocationReason : access.kind === 'error' ? access.message : null}</p>
      {reconnect}
    </Ip01Gate>;
  }
  if (access.kind === 'waiting') {
    return (
      <Ip01Gate ip01={needsNotice}>
        <p role="status"><OpcOrbitLoader size={48} decorative />正在核验本地运行时与访问权限。</p>
      </Ip01Gate>
    );
  }
  if (access.kind === 'reviewer') return <Ip01Gate ip01><Ip01ReportPanel actions={adapter.ip01Actions} /></Ip01Gate>;

  const shell = access.kind === 'owner' && Workspace && config.webWorkspace
    ? <Workspace adapter={adapter} state={state} profile={config.webWorkspace} readOnly={readonly || lostAccess} />
    : (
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
      initialComposerDraft={
        access.kind === 'owner' ? pendingReconnectRestoreRef.current : undefined
      }
      composerResetEpoch={access.kind === 'owner' ? draftResetEpoch : undefined}
      onComposerDraftChange={
        access.kind === 'owner'
          ? (text) => {
              pendingReconnectRestoreRef.current = '';
              if (readonly || lostAccess || text.length === 0) {
                ip01ReconnectDraftRef.current = null;
                return;
              }
              const latestState = adapter.getState();
              const scope = buildIp01DraftScope('owner', verifiedActorIdRef.current, latestState);
              ip01ReconnectDraftRef.current = scope
                ? { scope, text, revocationEpoch: adapter.getDraftRevocationEpoch() }
                : null;
            }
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
  return access.kind === 'owner'
    ? <div ref={ownerHost} style={{ display: 'flex', flex: 1, minWidth: 0, minHeight: 0 }}>{shell}</div>
    : shell;
}
