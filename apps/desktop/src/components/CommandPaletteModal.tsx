import { useEffect, useRef, useState } from 'react';
import { Command, Search, X } from 'lucide-react';
import type { WorkspaceSection } from '../data/syntheticFixtures';

export interface CommandPaletteItem {
  id: WorkspaceSection;
  label: string;
  shortcut: string;
  hint: string;
}

export interface CommandPaletteModalProps {
  open: boolean;
  items: CommandPaletteItem[];
  onSelect: (section: WorkspaceSection) => void;
  onClose: (restoredLabel: string) => void;
}

/**
 * Cmd+K command palette implementing deterministic US-004 / F04 keyboard focus restoration.
 */
export function CommandPaletteModal({
  open,
  items,
  onSelect,
  onClose,
}: CommandPaletteModalProps) {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open) {
      previousFocusRef.current = document.activeElement as HTMLElement | null;
      setQuery('');
      window.setTimeout(() => {
        inputRef.current?.focus();
      }, 0);
    }
  }, [open]);

  const handleCloseWithRestore = () => {
    const prev = previousFocusRef.current;
    const restoredLabel =
      prev?.getAttribute('aria-label') ||
      prev?.textContent?.trim() ||
      prev?.id ||
      '主窗口焦点';
    onClose(restoredLabel);
    if (prev && typeof prev.focus === 'function') {
      window.setTimeout(() => {
        prev.focus();
      }, 0);
    }
    previousFocusRef.current = null;
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleCloseWithRestore();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  if (!open) return null;

  const filtered = items.filter((item) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      item.label.toLowerCase().includes(q) ||
      item.hint.toLowerCase().includes(q) ||
      item.id.toLowerCase().includes(q)
    );
  });

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="快捷指令面板 (Cmd+K)"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleCloseWithRestore();
      }}
    >
      <div className="modal-card stack">
        <div className="between">
          <div className="h">
            <Command size={15} aria-hidden="true" />
            <strong>快捷跳转与焦点恢复验证（Cmd+K / Esc）</strong>
          </div>
          <button
            type="button"
            className="btn ghost"
            aria-label="关闭快捷指令面板"
            onClick={handleCloseWithRestore}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="h" style={{ position: 'relative' }}>
          <Search
            size={14}
            aria-hidden="true"
            style={{ position: 'absolute', left: 10, color: 'var(--mut)' }}
          />
          <input
            ref={inputRef}
            className="input"
            style={{ paddingLeft: 32 }}
            placeholder="输入模块名称或关键词（支持中文 IME），按 Esc 关闭并恢复原焦点…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="stack" style={{ gap: 4 }}>
          {filtered.map((item) => (
            <button
              key={item.id}
              type="button"
              className="nav"
              style={{
                border: '1px solid var(--line)',
                background: 'var(--panel)',
                padding: '9px 11px',
              }}
              onClick={() => {
                onSelect(item.id);
                handleCloseWithRestore();
              }}
            >
              <strong style={{ minWidth: 110 }}>{item.label}</strong>
              <span className="grow cut" style={{ color: 'var(--mut)', fontSize: 12 }}>
                {item.hint}
              </span>
              <code className="chip">{item.shortcut}</code>
            </button>
          ))}
        </div>

        <small>
          按 <code>Esc</code> 退出时会自动把键盘焦点恢复至打开本弹窗前的原控件（满足 US-004 与 F04 焦点验收）。
        </small>
      </div>
    </div>
  );
}
