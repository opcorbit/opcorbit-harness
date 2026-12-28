'use client';

import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  Bot,
  FileDiff,
  FolderGit2,
  GitBranch,
  Plus,
  Terminal,
  Trash2,
} from 'lucide-react';
import { clampLeftSidebarWidth } from '../adapters/stateGuards';
import {
  LEFT_SIDEBAR_MAX_WIDTH_PX,
  LEFT_SIDEBAR_MIN_WIDTH_PX,
} from '../constants';
import { formatBotSlotShortcut, formatShortcutLabel } from '../shortcuts/shortcutEngine';
import type {
  BotRunStatus,
  PersistentBotItem,
  QuotaBucketItem,
  ShortcutPlatform,
  SingleActiveOwnership,
  WorktreeItem,
} from '../types';
import { QuotaTrafficLightBar } from './QuotaTrafficLightBar';

export interface LeftRailSidebarProps {
  widthPx: number;
  onWidthChange: (nextWidthPx: number) => void;
  platform: ShortcutPlatform;
  bots: readonly PersistentBotItem[];
  activeBotId: string | null;
  onSelectBot: (botId: string) => void;
  worktrees: readonly WorktreeItem[];
  activeWorktreeId: string | null;
  onSelectWorktree: (worktreeId: string) => void;
  onCreateWorktreeSession: (repoId?: string) => void;
  onWorktreeAction?: (
    action: 'diff' | 'terminal' | 'archive',
    worktreeId: string,
  ) => void;
  quotas: readonly QuotaBucketItem[];
  singleActiveOwnership?: SingleActiveOwnership | null;
}

const BOT_STATUS_LABELS: Record<BotRunStatus, string> = {
  idle: '空闲',
  running: '运行中',
  waiting_human: '待你拍板',
  blocked: '阻塞',
  error: '异常',
  offline: '离线',
};

export function LeftRailSidebar({
  widthPx,
  onWidthChange,
  platform,
  bots,
  activeBotId,
  onSelectBot,
  worktrees,
  activeWorktreeId,
  onSelectWorktree,
  onCreateWorktreeSession,
  onWorktreeAction,
  quotas,
  singleActiveOwnership,
}: LeftRailSidebarProps) {
  const clampedWidth = clampLeftSidebarWidth(widthPx);

  const groupedWorktrees = new Map<
    string,
    { repoId: string; repoName: string; items: WorktreeItem[] }
  >();
  for (const wt of worktrees) {
    const existing = groupedWorktrees.get(wt.repoId);
    if (existing) {
      existing.items.push(wt);
    } else {
      groupedWorktrees.set(wt.repoId, {
        repoId: wt.repoId,
        repoName: wt.repoName,
        items: [wt],
      });
    }
  }

  const handleResizePointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = clampedWidth;

    const handleMove = (moveEvent: PointerEvent) => {
      onWidthChange(clampLeftSidebarWidth(startWidth + (moveEvent.clientX - startX)));
    };
    const handleUp = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      onWidthChange(clampLeftSidebarWidth(clampedWidth - 8));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      onWidthChange(clampLeftSidebarWidth(clampedWidth + 8));
    }
  };

  return (
    <>
      <aside
        className="p1-left-rail"
        style={{ width: clampedWidth }}
        aria-label="左侧导航：持久 Bot 与隔离 Worktree"
        data-testid="left-rail-sidebar"
      >
        <div className="p1-left-scroll">
          {/* Section 1: 5 Persistent Bots */}
          <div>
            <div className="p1-section-header">
              <span className="p1-row">
                <Bot size={12} aria-hidden="true" />
                <span>持久 Bot ({bots.length})</span>
              </span>
              <span className="p1-kbd">
                {platform === 'mac' ? '⌘1–5' : 'Ctrl+1–5'}
              </span>
            </div>

            {bots.length === 0 ? (
              <div className="p1-muted" style={{ padding: '6px 4px' }}>
                暂无已注册 Bot，等待服务端同步。
              </div>
            ) : (
              <div className="p1-list" role="list" aria-label="持久 Bot 列表">
                {bots.map((bot, idx) => {
                  const slot = (bot.slotIndex ??
                    (idx < 5 ? idx + 1 : undefined)) as
                    | 1
                    | 2
                    | 3
                    | 4
                    | 5
                    | undefined;
                  const isActive = bot.id === activeBotId;

                  return (
                    <button
                      key={bot.id}
                      type="button"
                      role="listitem"
                      className="p1-bot-row"
                      data-active={isActive ? 'true' : 'false'}
                      data-bot-id={bot.id}
                      aria-current={isActive ? 'true' : undefined}
                      onClick={() => onSelectBot(bot.id)}
                    >
                      <span
                        className="p1-dot"
                        data-status={bot.status}
                        aria-label={`状态: ${BOT_STATUS_LABELS[bot.status]}`}
                        title={BOT_STATUS_LABELS[bot.status]}
                      />
                      <span className="p1-truncate" style={{ flex: 1 }}>
                        {bot.name}
                      </span>
                      {bot.pendingNeedsYouCount > 0 && (
                        <span
                          className="p1-badge p1-badge-warn"
                          data-testid={`bot-needs-you-badge-${bot.id}`}
                          aria-label={`${bot.pendingNeedsYouCount} 项待拍板`}
                        >
                          {bot.pendingNeedsYouCount}
                        </span>
                      )}
                      {slot && (
                        <span className="p1-kbd">
                          {formatBotSlotShortcut(slot, platform)}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Section 2: Isolated Worktrees grouped by Repo */}
          <div>
            <div className="p1-section-header">
              <span className="p1-row">
                <FolderGit2 size={12} aria-hidden="true" />
                <span>隔离 Worktree</span>
              </span>
              <button
                type="button"
                className="p1-btn p1-btn-ghost"
                style={{ padding: '2px 5px', fontSize: 11 }}
                onClick={() => onCreateWorktreeSession()}
                title={`新建隔离 Worktree (${formatShortcutLabel('new_worktree', platform)})`}
                data-testid="new-worktree-btn"
              >
                <Plus size={12} aria-hidden="true" />
                <span>新建 Worktree</span>
              </button>
            </div>

            {groupedWorktrees.size === 0 ? (
              <div className="p1-muted" style={{ padding: '6px 4px' }}>
                暂无隔离 Worktree，可按{' '}
                <span className="p1-kbd">
                  {formatShortcutLabel('new_worktree', platform)}
                </span>{' '}
                创建。
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {Array.from(groupedWorktrees.values()).map((group) => (
                  <div
                    key={group.repoId}
                    data-repo-group={group.repoId}
                    style={{ display: 'flex', flexDirection: 'column', gap: 2 }}
                  >
                    <div
                      className="p1-between"
                      style={{ padding: '2px 4px', fontSize: 11 }}
                    >
                      <span
                        className="p1-truncate p1-muted"
                        style={{ fontWeight: 600 }}
                      >
                        {group.repoName}
                      </span>
                      <button
                        type="button"
                        className="p1-btn p1-btn-ghost"
                        style={{ padding: '1px 4px', fontSize: 11 }}
                        aria-label={`在 ${group.repoName} 新建 Worktree`}
                        onClick={() => onCreateWorktreeSession(group.repoId)}
                      >
                        <Plus size={11} aria-hidden="true" />
                      </button>
                    </div>

                    {group.items.map((wt) => {
                      const isActive = wt.id === activeWorktreeId;
                      return (
                        <div
                          key={wt.id}
                          className="p1-wt-row"
                          data-active={isActive ? 'true' : 'false'}
                          data-worktree-id={wt.id}
                        >
                          <button
                            type="button"
                            className="p1-row"
                            style={{
                              flex: 1,
                              minWidth: 0,
                              border: 0,
                              padding: 0,
                              background: 'transparent',
                              color: 'inherit',
                              font: 'inherit',
                              textAlign: 'left',
                              cursor: 'pointer',
                            }}
                            onClick={() => onSelectWorktree(wt.id)}
                          >
                            <GitBranch
                              size={12}
                              aria-hidden="true"
                              style={{ flexShrink: 0 }}
                            />
                            <span className="p1-truncate" title={wt.pathLabel}>
                              {wt.branch}
                            </span>
                          </button>

                          {wt.dirtyFilesCount > 0 && (
                            <span
                              className="p1-badge p1-badge-warn"
                              title={`${wt.dirtyFilesCount} 个未提交变更文件`}
                              data-testid={`worktree-dirty-${wt.id}`}
                            >
                              {wt.dirtyFilesCount}M
                            </span>
                          )}

                          {onWorktreeAction && (
                            <div
                              className="p1-wt-actions"
                              data-testid={`worktree-actions-${wt.id}`}
                            >
                              <button
                                type="button"
                                className="p1-btn p1-btn-ghost"
                                style={{ padding: 2 }}
                                aria-label={`查看 ${wt.branch} Diff`}
                                onClick={() => onWorktreeAction('diff', wt.id)}
                              >
                                <FileDiff size={12} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className="p1-btn p1-btn-ghost"
                                style={{ padding: 2 }}
                                aria-label={`打开 ${wt.branch} 终端`}
                                onClick={() =>
                                  onWorktreeAction('terminal', wt.id)
                                }
                              >
                                <Terminal size={12} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className="p1-btn p1-btn-ghost"
                                style={{ padding: 2 }}
                                aria-label={`清理 ${wt.branch}`}
                                onClick={() =>
                                  onWorktreeAction('archive', wt.id)
                                }
                              >
                                <Trash2 size={12} aria-hidden="true" />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <QuotaTrafficLightBar
          quotas={quotas}
          singleActiveOwnership={singleActiveOwnership}
        />
      </aside>

      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="调整左侧栏宽度"
        aria-valuemin={LEFT_SIDEBAR_MIN_WIDTH_PX}
        aria-valuemax={LEFT_SIDEBAR_MAX_WIDTH_PX}
        aria-valuenow={clampedWidth}
        className="p1-resize-handle"
        data-testid="left-sidebar-resizer"
        onPointerDown={handleResizePointerDown}
        onKeyDown={handleResizeKeyDown}
      />
    </>
  );
}
