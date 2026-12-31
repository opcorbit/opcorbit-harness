'use client';

import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Command,
  FileDiff,
  Globe,
  Inbox,
  Maximize2,
  Minimize2,
  Terminal,
} from 'lucide-react';
import type { CockpitIntegrationAdapters } from '../adapters';
import {
  clampLeftSidebarWidth,
  resolveDecisionVisualState,
} from '../adapters/stateGuards';
import { LEFT_SIDEBAR_DEFAULT_WIDTH_PX } from '../constants';
import {
  detectShortcutPlatform,
  formatShortcutLabel,
} from '../shortcuts/shortcutEngine';
import { useCockpitShortcuts } from '../shortcuts/useCockpitShortcuts';
import type {
  BrowserOpsState,
  CockpitAdapter,
  CockpitEngineId,
  CockpitMessage,
  CockpitThemeMode,
  CommandPaletteActionItem,
  DiffFileItem,
  DiffLineAnnotation,
  EngineEffortLevel,
  EngineOption,
  EngineSelection,
  ExecutionMode,
  Ip01CockpitStatus,
  Ip01MessageScope,
  Ip01SourcePointer,
  MentionFileItem,
  NeedsYouDecisionItem,
  PersistentBotItem,
  QuotaBucketItem,
  QueuedTurnItem,
  RightDrawerTab,
  SessionSummaryItem,
  ShortcutPlatform,
  SingleActiveOwnership,
  SlashCommandItem,
  TerminalChunk,
  WorktreeItem,
} from '../types';
import { ByosBoundaryBanner } from './ByosBoundaryBanner';
import { CommandPalette } from './CommandPalette';
import { LeftRailSidebar } from './LeftRailSidebar';
import { Ip01PreviewPanel } from './Ip01PreviewPanel';
import { MessageStreamView } from './MessageStreamView';
import { NeedsYouDecisionCard } from './NeedsYouDecisionCard';
import { QueuedComposer } from './QueuedComposer';
import { RightContextDrawer } from './RightContextDrawer';

export interface Plane1CockpitShellProps {
  adapter: CockpitAdapter;
  executionMode: ExecutionMode;
  ip01?: Ip01CockpitStatus;
  activeSourceScope?: Ip01MessageScope | null;
  sourceLinksByMessageId?: readonly [string, Ip01SourcePointer][];
  sourceTarget?: Ip01SourcePointer | null;
  theme?: CockpitThemeMode;
  platform?: ShortcutPlatform;
  /** Whether to render the built-in top BYOS banner (default true; hosts that render their own outer pinned 54-char bar may pass false). */
  showTopBanner?: boolean;
  topBannerExtraSlot?: ReactNode;
  focusMode?: boolean;
  defaultFocusMode?: boolean;
  onFocusModeChange?: (focusMode: boolean) => void;
  defaultLeftWidthPx?: number;
  bots: readonly PersistentBotItem[];
  activeBotId: string | null;
  worktrees: readonly WorktreeItem[];
  activeWorktreeId: string | null;
  sessions?: readonly SessionSummaryItem[];
  activeSessionTitle?: string | null;
  quotas: readonly QuotaBucketItem[];
  singleActiveOwnership?: SingleActiveOwnership | null;
  engines?: readonly EngineOption[];
  engineSelection?: EngineSelection | null;
  messages: readonly CockpitMessage[];
  decisions: readonly NeedsYouDecisionItem[];
  isTurnRunning: boolean;
  /** Hard-disables composer textarea, keyboard submit, queue flush, and submit button (e.g. during channel re-auth switch). */
  composerDisabled?: boolean;
  composerPlaceholder?: string;
  initialComposerDraft?: string;
  composerResetEpoch?: number;
  onComposerDraftChange?: (text: string) => void;
  /** Visible error alert rendered in the cockpit center stage with role="alert" (e.g. 404/409 server rejections). */
  errorMessage?: string | null;
  onDismissError?: () => void;
  mentionFiles?: readonly MentionFileItem[];
  slashCommands?: readonly SlashCommandItem[];
  queuedTurns?: readonly QueuedTurnItem[];
  onQueueChange?: (nextQueue: QueuedTurnItem[]) => void;
  diffFiles?: readonly DiffFileItem[];
  diffAnnotations?: readonly DiffLineAnnotation[];
  terminalChunks?: readonly TerminalChunk[];
  browserOps?: BrowserOpsState | null;
  defaultRightDrawerOpen?: boolean;
  defaultRightDrawerTab?: RightDrawerTab;
  extraPaletteCommands?: readonly CommandPaletteActionItem[];
  integrations?: CockpitIntegrationAdapters;
  /** Optional clock override for deterministic double-Esc tests. */
  now?: () => number;
}

/**
 * Plane 1 Three-Zone Single-Focus Cockpit Shell shared 100% by Web (Next.js)
 * and OpcOrbit Desktop (Tauri 2).
 */
export function Plane1CockpitShell({
  adapter,
  executionMode,
  ip01,
  activeSourceScope,
  sourceTarget,
  sourceLinksByMessageId,
  theme = 'system',
  platform: explicitPlatform,
  showTopBanner = true,
  topBannerExtraSlot,
  focusMode: controlledFocusMode,
  defaultFocusMode = false,
  onFocusModeChange,
  defaultLeftWidthPx = LEFT_SIDEBAR_DEFAULT_WIDTH_PX,
  bots,
  activeBotId,
  worktrees,
  activeWorktreeId,
  sessions = [],
  activeSessionTitle,
  quotas,
  singleActiveOwnership,
  engines = [],
  engineSelection,
  messages,
  decisions,
  isTurnRunning,
  composerDisabled = false,
  composerPlaceholder,
  initialComposerDraft,
  composerResetEpoch,
  onComposerDraftChange,
  errorMessage = null,
  onDismissError,
  mentionFiles = [],
  slashCommands = [],
  queuedTurns,
  onQueueChange,
  diffFiles = [],
  diffAnnotations = [],
  terminalChunks = [],
  browserOps = null,
  defaultRightDrawerOpen = false,
  defaultRightDrawerTab = 'diff',
  extraPaletteCommands = [],
  integrations,
  now,
}: Plane1CockpitShellProps) {
  const platform = explicitPlatform ?? detectShortcutPlatform();
  const [leftWidthPx, setLeftWidthPx] = useState(() =>
    clampLeftSidebarWidth(defaultLeftWidthPx),
  );
  const [internalFocusMode, setInternalFocusMode] = useState(defaultFocusMode);
  const [rightDrawer, setRightDrawer] = useState<{
    open: boolean;
    tab: RightDrawerTab;
  }>({
    open: defaultRightDrawerOpen,
    tab: defaultRightDrawerTab,
  });
  const [paletteOpen, setPaletteOpen] = useState(false);

  const centerScrollRef = useRef<HTMLDivElement | null>(null);

  const focusMode = controlledFocusMode ?? internalFocusMode;
  const setFocusMode = useCallback(
    (next: boolean) => {
      if (controlledFocusMode === undefined) {
        setInternalFocusMode(next);
      }
      onFocusModeChange?.(next);
    },
    [controlledFocusMode, onFocusModeChange],
  );

  const toggleRightDrawerTab = useCallback((targetTab: RightDrawerTab) => {
    setRightDrawer((prev) =>
      prev.open && prev.tab === targetTab
        ? { open: false, tab: prev.tab }
        : { open: true, tab: targetTab },
    );
  }, []);

  const handleSwitchBotSlot = useCallback(
    (slotIndex: 1 | 2 | 3 | 4 | 5) => {
      const target =
        bots.find((b) => b.slotIndex === slotIndex) ?? bots[slotIndex - 1];
      if (target) {
        void adapter.onSelectBot(target.id);
      }
    },
    [bots, adapter],
  );

  const { escAbortArmed } = useCockpitShortcuts({
    platform,
    paletteOpen,
    drawerOpen: !focusMode && rightDrawer.open,
    isTurnRunning,
    now,
    onToggleCommandPalette: () => setPaletteOpen((prev) => !prev),
    onCloseCommandPalette: () => setPaletteOpen(false),
    onCloseRightDrawer: () =>
      setRightDrawer((prev) => ({ ...prev, open: false })),
    onSwitchBotSlot: handleSwitchBotSlot,
    onCreateWorktreeSession: () => {
      void adapter.onCreateWorktreeSession();
    },
    onToggleDiffDrawer: () => toggleRightDrawerTab('diff'),
    onToggleTerminalDrawer: () => toggleRightDrawerTab('terminal'),
    onToggleNeedsYouDrawer: () => toggleRightDrawerTab('needs_you'),
    onAbortActiveTurn: () => {
      void adapter.onAbortActiveTurn();
    },
  });

  const activeWorktree = useMemo(
    () => worktrees.find((wt) => wt.id === activeWorktreeId) ?? null,
    [worktrees, activeWorktreeId],
  );

  const activeBot = useMemo(
    () => bots.find((b) => b.id === activeBotId) ?? null,
    [bots, activeBotId],
  );

  const decisionsById = useMemo(() => {
    const map = new Map<string, NeedsYouDecisionItem>();
    for (const d of decisions) {
      map.set(d.id, d);
    }
    return map;
  }, [decisions]);

  const linkedDecisionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const msg of messages) {
      if (msg.decisionId) ids.add(msg.decisionId);
    }
    return ids;
  }, [messages]);

  const unlinkedActiveBotDecisions = useMemo(() => {
    return decisions.filter((d) => {
      if (linkedDecisionIds.has(d.id)) return false;
      if (activeBotId && d.botId !== activeBotId) return false;
      return true;
    });
  }, [decisions, linkedDecisionIds, activeBotId]);

  const totalPendingNeedsYouCount = useMemo(() => {
    return decisions.filter((d) => {
      const state = resolveDecisionVisualState(d.state, d.receipt);
      return state === 'read' || state === 'pending_verify';
    }).length;
  }, [decisions]);

  const currentEngineOption = useMemo(() => {
    if (!engineSelection) return engines[0] ?? null;
    return (
      engines.find((e) => e.id === engineSelection.engine) ??
      engines[0] ??
      null
    );
  }, [engines, engineSelection]);

  const currentModelOption = useMemo(() => {
    if (!currentEngineOption) return null;
    if (!engineSelection) return currentEngineOption.models[0] ?? null;
    return (
      currentEngineOption.models.find((m) => m.id === engineSelection.model) ??
      currentEngineOption.models[0] ??
      null
    );
  }, [currentEngineOption, engineSelection]);

  const handleEngineChange = (nextEngineId: CockpitEngineId) => {
    const nextEngine = engines.find((e) => e.id === nextEngineId);
    const nextModel = nextEngine?.models[0];
    const nextEffort = nextModel?.efforts[0] ?? 'high';
    if (!nextEngine || !nextModel) return;
    void adapter.onSwitchEngineSelection?.({
      engine: nextEngine.id,
      model: nextModel.id,
      effort: nextEffort,
    });
  };

  const handleModelChange = (nextModelId: string) => {
    if (!currentEngineOption) return;
    const nextModel = currentEngineOption.models.find(
      (m) => m.id === nextModelId,
    );
    if (!nextModel) return;
    const currentEffort = engineSelection?.effort;
    const nextEffort =
      currentEffort && nextModel.efforts.includes(currentEffort)
        ? currentEffort
        : (nextModel.efforts[0] ?? 'high');
    void adapter.onSwitchEngineSelection?.({
      engine: currentEngineOption.id,
      model: nextModel.id,
      effort: nextEffort,
    });
  };

  const handleEffortChange = (nextEffort: EngineEffortLevel) => {
    if (!currentEngineOption || !currentModelOption) return;
    void adapter.onSwitchEngineSelection?.({
      engine: currentEngineOption.id,
      model: currentModelOption.id,
      effort: nextEffort,
    });
  };

  const builtInCommands = useMemo<CommandPaletteActionItem[]>(() => {
    return [
      {
        id: 'new-worktree',
        label: '新建隔离 Worktree 与会话',
        description: '为当前仓或默认仓创建隔离工作树',
        shortcutHint: formatShortcutLabel('new_worktree', platform),
        onRun: () => {
          void adapter.onCreateWorktreeSession();
        },
      },
      {
        id: 'toggle-diff',
        label: '切换右侧 Diff 审阅抽屉',
        description: '查看行级改动并发送批注回 Worker 返修',
        shortcutHint: formatShortcutLabel('toggle_diff', platform),
        onRun: () => toggleRightDrawerTab('diff'),
      },
      {
        id: 'toggle-terminal',
        label: '切换右侧嵌入式终端',
        description: '查看流式终端输出并输入命令',
        shortcutHint: formatShortcutLabel('toggle_terminal', platform),
        onRun: () => toggleRightDrawerTab('terminal'),
      },
      {
        id: 'open-browser-ops',
        label: '打开右侧受控网页实拍面板',
        description: '查看受控网页 URL、实拍截图与不可逆确认门禁',
        onRun: () => toggleRightDrawerTab('browser'),
      },
      {
        id: 'toggle-needs-you',
        label: '直达全局 Needs you 待拍板队列',
        description: '跨 5 Bot 一口气集中审批',
        shortcutHint: formatShortcutLabel('toggle_needs_you', platform),
        onRun: () => toggleRightDrawerTab('needs_you'),
      },
      {
        id: 'toggle-focus-mode',
        label: focusMode ? '退出单焦点模式' : '进入单焦点模式',
        description: '收起左右边栏（顶部 BYOS 边界横幅保持常驻可见）',
        onRun: () => setFocusMode(!focusMode),
      },
      ...extraPaletteCommands,
    ];
  }, [
    platform,
    adapter,
    toggleRightDrawerTab,
    focusMode,
    setFocusMode,
    extraPaletteCommands,
  ]);

  const themeAttr = theme === 'system' ? undefined : theme;

  const shellRef = useRef<HTMLDivElement>(null);
  const [draftVersion, setDraftVersion] = useState(0);
  const previewActions = ip01 ? adapter.ip01Actions : undefined;
  const readOnlyPreview = ip01?.state === 'readonly_pending_verification';
  const previewScopeKey = JSON.stringify([
    ip01?.bootGeneration, activeSourceScope?.projectId, activeBotId, activeSourceScope?.conversationId,
  ]);
  const displayedNotice = () => shellRef.current
    ?.querySelector('[data-execution-mode="byos_internal_self_use"] [data-testid="byos-boundary-notice-text"]')
    ?.textContent ?? undefined;
  const submitDecision: typeof adapter.onSubmitDecision = (payload) => {
    if (readOnlyPreview) return Promise.resolve({ ok: false, httpStatus: 423, message: '宿主待核。' });
    return adapter.onSubmitDecision({ ...payload, displayedNotice: displayedNotice() });
  };

  return (
    <div
      ref={shellRef}
      className="p1-root"
      data-p1-theme={themeAttr}
      data-focus-mode={focusMode ? 'true' : 'false'}
      data-testid="plane1-cockpit-shell"
    >
      {/* Independent Non-Scrolling Top BYOS Boundary Banner Slot (Always Visible when enabled) */}
      {(showTopBanner || ip01) && (
        <ByosBoundaryBanner
          executionMode={executionMode}
          onRequestModeChange={ip01 ? undefined : adapter.onRequestExecutionModeChange}
          extraSlot={topBannerExtraSlot}
        />
      )}

      {/* Three-Zone Workspace */}
      <div className="p1-workspace">
        {/* Zone 1: Left Single Column (205–260px resizable) */}
        {!focusMode && (
          <LeftRailSidebar
            widthPx={leftWidthPx}
            onWidthChange={setLeftWidthPx}
            platform={platform}
            bots={bots}
            activeBotId={activeBotId}
            onSelectBot={(botId) => {
              void adapter.onSelectBot(botId);
            }}
            worktrees={worktrees}
            activeWorktreeId={activeWorktreeId}
            onSelectWorktree={(worktreeId) => {
              void adapter.onSelectWorktree(worktreeId);
            }}
            onCreateWorktreeSession={(repoId) => {
              void adapter.onCreateWorktreeSession(repoId);
            }}
            onWorktreeAction={
              adapter.onWorktreeAction
                ? (action, worktreeId) => {
                    if (action === 'diff') {
                      setRightDrawer({ open: true, tab: 'diff' });
                    } else if (action === 'terminal') {
                      setRightDrawer({ open: true, tab: 'terminal' });
                    }
                    void adapter.onWorktreeAction?.(action, worktreeId);
                  }
                : undefined
            }
            quotas={quotas}
            singleActiveOwnership={singleActiveOwnership}
          />
        )}

        {/* Zone 2: Center Single-Focus Stage (never remounts when toggling right drawer) */}
        <main
          className="p1-center-stage"
          aria-label="主工作区"
          data-testid="center-stage"
        >
          {/* Ultra-Thin Center Header */}
          <div className="p1-center-header" data-testid="center-header-bar">
            <div className="p1-row" style={{ flexWrap: 'wrap', minWidth: 0 }}>
              {/* Live Engine / Model / Effort Switcher */}
              {engines.length > 0 && currentEngineOption && (
                <div className="p1-row" data-testid="engine-switcher">
                  <select
                    aria-label="选择执行引擎"
                    className="p1-select"
                    value={currentEngineOption.id}
                    onChange={(e) =>
                      handleEngineChange(e.target.value as CockpitEngineId)
                    }
                  >
                    {engines.map((eng) => (
                      <option
                        key={eng.id}
                        value={eng.id}
                        disabled={!eng.available}
                      >
                        {eng.label}
                        {!eng.available ? ' (不可用)' : ''}
                      </option>
                    ))}
                  </select>

                  {currentModelOption && (
                    <select
                      aria-label="选择模型"
                      className="p1-select"
                      value={currentModelOption.id}
                      onChange={(e) => handleModelChange(e.target.value)}
                    >
                      {currentEngineOption.models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  )}

                  {currentModelOption &&
                    currentModelOption.efforts.length > 0 && (
                      <select
                        aria-label="选择思考档位"
                        className="p1-select"
                        value={
                          engineSelection?.effort ??
                          currentModelOption.efforts[0]
                        }
                        onChange={(e) =>
                          handleEffortChange(
                            e.target.value as EngineEffortLevel,
                          )
                        }
                      >
                        {currentModelOption.efforts.map((eff) => (
                          <option key={eff} value={eff}>
                            {eff}
                          </option>
                        ))}
                      </select>
                    )}
                </div>
              )}

              {/* Single-Active Badge */}
              <span
                className={
                  singleActiveOwnership?.active
                    ? 'p1-badge p1-badge-warn'
                    : 'p1-badge'
                }
                data-testid="center-single-active-badge"
              >
                {singleActiveOwnership?.active
                  ? `单活: ${singleActiveOwnership.ownerBotName ?? '运行中'}`
                  : 'S1 单活待命'}
              </span>

              {/* Active Session / Workspace Label */}
              <span
                className="p1-muted p1-truncate"
                style={{ maxWidth: 260 }}
                data-testid="active-workspace-label"
              >
                {activeBot ? `${activeBot.name}` : '未选 Bot'}
                {activeWorktree
                  ? ` · ${activeWorktree.repoName}/${activeWorktree.branch}`
                  : ''}
                {activeSessionTitle ? ` · ${activeSessionTitle}` : ''}
              </span>
            </div>

            {/* Right Quick Controls */}
            <div className="p1-row">
              <button
                type="button"
                className="p1-btn"
                onClick={() => setPaletteOpen(true)}
                data-testid="open-command-palette-btn"
              >
                <Command size={12} aria-hidden="true" />
                <span>命令</span>
                <span className="p1-kbd">
                  {formatShortcutLabel('command_palette', platform)}
                </span>
              </button>

              <button
                type="button"
                className={
                  rightDrawer.open && rightDrawer.tab === 'diff'
                    ? 'p1-btn p1-btn-primary'
                    : 'p1-btn'
                }
                onClick={() => toggleRightDrawerTab('diff')}
                data-testid="header-toggle-diff-btn"
              >
                <FileDiff size={12} aria-hidden="true" />
                <span>Diff</span>
                <span className="p1-kbd">
                  {formatShortcutLabel('toggle_diff', platform)}
                </span>
              </button>

              <button
                type="button"
                className={
                  rightDrawer.open && rightDrawer.tab === 'terminal'
                    ? 'p1-btn p1-btn-primary'
                    : 'p1-btn'
                }
                onClick={() => toggleRightDrawerTab('terminal')}
                data-testid="header-toggle-terminal-btn"
              >
                <Terminal size={12} aria-hidden="true" />
                <span>终端</span>
                <span className="p1-kbd">
                  {formatShortcutLabel('toggle_terminal', platform)}
                </span>
              </button>

              <button
                type="button"
                className={
                  rightDrawer.open && rightDrawer.tab === 'browser'
                    ? 'p1-btn p1-btn-primary'
                    : 'p1-btn'
                }
                onClick={() => toggleRightDrawerTab('browser')}
                data-testid="header-toggle-browser-btn"
              >
                <Globe size={12} aria-hidden="true" />
                <span>网页实拍</span>
              </button>

              <button
                type="button"
                className={
                  rightDrawer.open && rightDrawer.tab === 'needs_you'
                    ? 'p1-btn p1-btn-primary'
                    : 'p1-btn'
                }
                onClick={() => toggleRightDrawerTab('needs_you')}
                data-testid="header-toggle-needs-you-btn"
              >
                <Inbox size={12} aria-hidden="true" />
                <span>待拍板</span>
                {totalPendingNeedsYouCount > 0 && (
                  <span className="p1-badge p1-badge-warn">
                    {totalPendingNeedsYouCount}
                  </span>
                )}
                <span className="p1-kbd">
                  {formatShortcutLabel('toggle_needs_you', platform)}
                </span>
              </button>

              <button
                type="button"
                className="p1-btn p1-btn-ghost"
                aria-label={focusMode ? '退出单焦点模式' : '切换单焦点模式'}
                onClick={() => setFocusMode(!focusMode)}
                data-testid="toggle-focus-mode-btn"
              >
                {focusMode ? (
                  <Minimize2 size={13} aria-hidden="true" />
                ) : (
                  <Maximize2 size={13} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          {/* Visible Cockpit Error Alert (P1-04 / Grok P2-4) */}
          {errorMessage && (
            <div
              role="alert"
              data-testid="cockpit-error-alert"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                padding: '7px 12px',
                borderBottom: '1px solid var(--p1-danger, #b91c1c)',
                background: 'var(--p1-danger-bg, #fef2f2)',
                color: 'var(--p1-danger, #b91c1c)',
                fontSize: 12.5,
                flexShrink: 0,
              }}
            >
              <span>{errorMessage}</span>
              {onDismissError && (
                <button
                  type="button"
                  className="p1-btn p1-btn-ghost"
                  aria-label="关闭错误提示"
                  data-testid="cockpit-error-dismiss-btn"
                  onClick={onDismissError}
                >
                  关闭
                </button>
              )}
            </div>
          )}

          {readOnlyPreview && <p role="status" className="p1-muted">宿主待核，新增操作已暂停。</p>}
          {previewActions && activeBotId && (
            <Ip01PreviewPanel key={`ip01-panel:${previewScopeKey}`} actions={previewActions} botId={activeBotId}
              scope={activeSourceScope} messages={messages} readOnly={readOnlyPreview}
              displayedNotice={displayedNotice} draftVersion={draftVersion} />
          )}
          {/* Scrollable Message Stream + Inline Unlinked Decisions */}
          <div
            ref={centerScrollRef}
            className="p1-center-scroll"
            data-testid="center-scroll-container"
          >
            <MessageStreamView
              messages={messages}
              activeSourceScope={activeSourceScope ?? undefined}
              sourceTarget={sourceTarget}
              sourceLinksByMessageId={sourceLinksByMessageId && new Map(sourceLinksByMessageId)}
              onOpenSource={previewActions?.openSource}
              decisionsById={decisionsById}
              onMarkDecisionRead={adapter.onMarkDecisionRead}
              onInitiateDecisionConfirm={adapter.onInitiateDecisionConfirm}
              onSubmitDecision={submitDecision}
              onLookupDecision={adapter.onLookupDecision}
              readOnly={readOnlyPreview}
              onSessionRevoked={adapter.onSessionRevoked}
              onCopyText={adapter.onCopyText}
              syntaxHighlighter={integrations?.syntaxHighlighter}
            />

            {unlinkedActiveBotDecisions.length > 0 && (
              <div
                style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
                data-testid="inline-decisions-stack"
              >
                {unlinkedActiveBotDecisions.map((decision) => (
                  <NeedsYouDecisionCard
                    key={decision.id}
                    decision={decision}
                    onMarkDecisionRead={adapter.onMarkDecisionRead}
                    onInitiateDecisionConfirm={adapter.onInitiateDecisionConfirm}
                    onSubmitDecision={submitDecision}
                    onLookupDecision={adapter.onLookupDecision}
                    readOnly={readOnlyPreview}
                    onSessionRevoked={adapter.onSessionRevoked}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Native <textarea> Queued Composer */}
          <QueuedComposer
            key={ip01 ? `ip01-composer:${previewScopeKey}` : undefined}
            isTurnRunning={isTurnRunning}
            escAbortArmed={escAbortArmed}
            disabled={composerDisabled || readOnlyPreview}
            placeholder={composerPlaceholder}
            initialDraft={initialComposerDraft}
            resetEpoch={composerResetEpoch}
            onDraftChange={onComposerDraftChange}
            mentionFiles={mentionFiles}
            slashCommands={slashCommands}
            queuedTurns={ip01 ? undefined : queuedTurns}
            onQueueChange={ip01 ? undefined : onQueueChange}
            onSaveDraft={previewActions && activeBotId ? async ({ text }) => {
              await previewActions.onSaveDraft(activeBotId, text);
              setDraftVersion((version) => version + 1);
            } : undefined}
            onSendMessage={adapter.onSendMessage}
            onAbortActiveTurn={adapter.onAbortActiveTurn}
          />
        </main>

        {/* Zone 3: Right On-Demand Context Drawer (4 Tabs) */}
        {!focusMode && (
          <RightContextDrawer
            open={rightDrawer.open}
            activeTab={rightDrawer.tab}
            platform={platform}
            onSelectTab={(tab) => setRightDrawer({ open: true, tab })}
            onClose={() => setRightDrawer((prev) => ({ ...prev, open: false }))}
            diffFiles={diffFiles}
            diffAnnotations={diffAnnotations}
            onSendDiffAnnotations={adapter.onSendDiffAnnotations}
            terminalChunks={terminalChunks}
            terminalCwdLabel={activeWorktree?.pathLabel ?? null}
            onTerminalInput={adapter.onTerminalInput}
            onTerminalClear={adapter.onTerminalClear}
            xtermAdapter={integrations?.terminal}
            browserOps={browserOps}
            onBrowserConfirmIrreversible={adapter.onBrowserConfirmIrreversible}
            onBrowserCaptureScreenshot={adapter.onBrowserCaptureScreenshot}
            bots={bots}
            decisions={decisions}
            pendingNeedsYouCount={totalPendingNeedsYouCount}
            onMarkDecisionRead={adapter.onMarkDecisionRead}
            onInitiateDecisionConfirm={adapter.onInitiateDecisionConfirm}
            onSubmitDecision={submitDecision}
            onLookupDecision={adapter.onLookupDecision}
            readOnly={readOnlyPreview}
            onSessionRevoked={adapter.onSessionRevoked}
          />
        )}
      </div>

      {/* Cmd/Ctrl+K Command Palette */}
      <CommandPalette
        open={paletteOpen}
        platform={platform}
        bots={bots}
        worktrees={worktrees}
        sessions={sessions}
        commands={builtInCommands}
        onSelectBot={(botId) => {
          void adapter.onSelectBot(botId);
        }}
        onSelectWorktree={(worktreeId) => {
          void adapter.onSelectWorktree(worktreeId);
        }}
        onSelectSession={
          adapter.onSelectSession
            ? (sessionId) => {
                void adapter.onSelectSession?.(sessionId);
              }
            : undefined
        }
        onClose={() => setPaletteOpen(false)}
      />
    </div>
  );
}
