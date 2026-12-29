'use client';

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  Bot,
  Command as CommandIcon,
  GitBranch,
  History,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import {
  formatBotSlotShortcut,
  formatShortcutLabel,
} from '../shortcuts/shortcutEngine';
import type {
  CommandPaletteActionItem,
  PersistentBotItem,
  SessionSummaryItem,
  ShortcutPlatform,
  WorktreeItem,
} from '../types';

export interface CommandPaletteProps {
  open: boolean;
  platform: ShortcutPlatform;
  bots: readonly PersistentBotItem[];
  worktrees: readonly WorktreeItem[];
  sessions: readonly SessionSummaryItem[];
  commands: readonly CommandPaletteActionItem[];
  onSelectBot: (botId: string) => void;
  onSelectWorktree: (worktreeId: string) => void;
  onSelectSession?: (sessionId: string) => void;
  onClose: () => void;
}

type PaletteEntryKind = 'bot' | 'worktree' | 'session' | 'command';

interface PaletteEntry {
  key: string;
  kind: PaletteEntryKind;
  label: string;
  subtitle?: string;
  shortcut?: string;
  searchHaystack: string;
  onSelect: () => void;
}

const KIND_LABELS: Record<PaletteEntryKind, string> = {
  bot: '持久 Bot',
  worktree: '隔离 Worktree',
  session: '历史会话',
  command: '快捷命令',
};

export function CommandPalette({
  open,
  platform,
  bots,
  worktrees,
  sessions,
  commands,
  onSelectBot,
  onSelectWorktree,
  onSelectSession,
  onClose,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open) {
      previousFocusRef.current = document.activeElement as HTMLElement | null;
      setQuery('');
      setActiveIndex(0);
      setTimeout(() => {
        inputRef.current?.focus();
      }, 0);
    }
  }, [open]);

  const closeAndRestoreFocus = () => {
    const prev = previousFocusRef.current;
    previousFocusRef.current = null;
    onClose();
    if (prev && typeof prev.focus === 'function') {
      setTimeout(() => {
        prev.focus();
      }, 0);
    }
  };

  const allEntries = useMemo<PaletteEntry[]>(() => {
    const entries: PaletteEntry[] = [];

    bots.forEach((bot, idx) => {
      const slot = (bot.slotIndex ?? (idx < 5 ? idx + 1 : undefined)) as
        | 1
        | 2
        | 3
        | 4
        | 5
        | undefined;
      entries.push({
        key: `bot:${bot.id}`,
        kind: 'bot',
        label: bot.name,
        subtitle: bot.roleLabel || `状态: ${bot.status}`,
        shortcut: slot ? formatBotSlotShortcut(slot, platform) : undefined,
        searchHaystack: `${bot.name} ${bot.id} ${bot.roleLabel ?? ''} bot`.toLowerCase(),
        onSelect: () => {
          onSelectBot(bot.id);
          closeAndRestoreFocus();
        },
      });
    });

    worktrees.forEach((wt) => {
      entries.push({
        key: `wt:${wt.id}`,
        kind: 'worktree',
        label: `${wt.repoName} · ${wt.branch}`,
        subtitle: wt.pathLabel,
        searchHaystack: `${wt.repoName} ${wt.branch} ${wt.pathLabel} worktree`.toLowerCase(),
        onSelect: () => {
          onSelectWorktree(wt.id);
          closeAndRestoreFocus();
        },
      });
    });

    sessions.forEach((session) => {
      entries.push({
        key: `session:${session.id}`,
        kind: 'session',
        label: session.title,
        subtitle: `更新于 ${session.updatedAt}`,
        searchHaystack: `${session.title} ${session.id} session 会话`.toLowerCase(),
        onSelect: () => {
          onSelectSession?.(session.id);
          closeAndRestoreFocus();
        },
      });
    });

    commands.forEach((cmd) => {
      entries.push({
        key: `cmd:${cmd.id}`,
        kind: 'command',
        label: cmd.label,
        subtitle: cmd.description,
        shortcut: cmd.shortcutHint,
        searchHaystack: `${cmd.label} ${cmd.id} ${cmd.description ?? ''} command 命令`.toLowerCase(),
        onSelect: () => {
          cmd.onRun();
          closeAndRestoreFocus();
        },
      });
    });

    return entries;
  }, [
    bots,
    worktrees,
    sessions,
    commands,
    platform,
    onSelectBot,
    onSelectWorktree,
    onSelectSession,
  ]);

  const filteredEntries = useMemo(() => {
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) return allEntries;
    return allEntries.filter((entry) =>
      tokens.every((token) => entry.searchHaystack.includes(token)),
    );
  }, [allEntries, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, filteredEntries.length]);

  if (!open) return null;

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
      return;
    }

    if (filteredEntries.length === 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((idx) => (idx + 1) % filteredEntries.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(
        (idx) => (idx - 1 + filteredEntries.length) % filteredEntries.length,
      );
    } else if (event.key === 'Enter') {
      event.preventDefault();
      filteredEntries[activeIndex]?.onSelect();
    }
  };

  const renderIcon = (kind: PaletteEntryKind) => {
    switch (kind) {
      case 'bot':
        return <Bot size={13} aria-hidden="true" />;
      case 'worktree':
        return <GitBranch size={13} aria-hidden="true" />;
      case 'session':
        return <History size={13} aria-hidden="true" />;
      case 'command':
        return <Terminal size={13} aria-hidden="true" />;
    }
  };

  return (
    <div
      className="p1-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`全局命令面板 (${formatShortcutLabel('command_palette', platform)})`}
      data-testid="command-palette"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeAndRestoreFocus();
      }}
    >
      <div className="p1-modal-card">
        <div
          className="p1-row"
          style={{
            padding: '10px 12px',
            borderBottom: '1px solid var(--p1-border)',
          }}
        >
          <Search size={14} aria-hidden="true" style={{ color: 'var(--p1-muted-fg)' }} />
          <input
            ref={inputRef}
            type="text"
            className="p1-input"
            style={{
              flex: 1,
              border: 0,
              padding: '2px 4px',
              background: 'transparent',
            }}
            aria-label="搜索 Bot、Worktree、历史会话或命令"
            data-testid="command-palette-input"
            placeholder="搜索 Bot / Worktree / 历史会话 / 命令…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <button
            type="button"
            className="p1-btn p1-btn-ghost"
            style={{ padding: 4 }}
            aria-label="关闭命令面板"
            onClick={closeAndRestoreFocus}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div
          role="listbox"
          aria-label="命令面板结果"
          data-testid="command-palette-results"
          style={{
            overflowY: 'auto',
            padding: 8,
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
          }}
        >
          {filteredEntries.length === 0 ? (
            <div
              className="p1-muted"
              style={{ padding: '16px 8px', textAlign: 'center' }}
              data-testid="command-palette-empty"
            >
              未匹配到任何 Bot、Worktree、历史会话或命令。
            </div>
          ) : (
            filteredEntries.map((entry, idx) => (
              <button
                key={entry.key}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className="p1-wt-row"
                data-active={idx === activeIndex ? 'true' : 'false'}
                data-testid={`palette-item-${entry.key}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={entry.onSelect}
              >
                {renderIcon(entry.kind)}
                <span className="p1-badge">{KIND_LABELS[entry.kind]}</span>
                <span style={{ fontWeight: 500 }}>{entry.label}</span>
                {entry.subtitle && (
                  <span className="p1-muted p1-truncate" style={{ flex: 1 }}>
                    {entry.subtitle}
                  </span>
                )}
                {entry.shortcut && (
                  <span className="p1-kbd">{entry.shortcut}</span>
                )}
              </button>
            ))
          )}
        </div>

        <div
          className="p1-between p1-muted"
          style={{
            padding: '6px 12px',
            borderTop: '1px solid var(--p1-border)',
            fontSize: 11,
          }}
        >
          <span className="p1-row">
            <CommandIcon size={11} aria-hidden="true" />
            <span>↑↓ 选择 · Enter 执行 · Esc 关闭并恢复原焦点</span>
          </span>
          <span>{filteredEntries.length} 项</span>
        </div>
      </div>
    </div>
  );
}
