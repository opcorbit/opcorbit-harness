'use client';

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Eraser, Send, Terminal as TerminalIcon } from 'lucide-react';
import type { TerminalMountAdapter, TerminalMountHandle } from '../adapters';
import type { TerminalChunk } from '../types';

export interface TerminalDrawerTabProps {
  chunks: readonly TerminalChunk[];
  cwdLabel?: string | null;
  statusLabel?: string;
  onTerminalInput?: (input: string) => void | Promise<void>;
  onTerminalClear?: () => void;
  /** Optional `@xterm/xterm` mount adapter injected by Web/Desktop hosts in Wave 1 integration. */
  xtermAdapter?: TerminalMountAdapter;
}

export function TerminalDrawerTab({
  chunks,
  cwdLabel,
  statusLabel = '流式会话就绪',
  onTerminalInput,
  onTerminalClear,
  xtermAdapter,
}: TerminalDrawerTabProps) {
  const [command, setCommand] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);

  const xtermHostRef = useRef<HTMLDivElement | null>(null);
  const xtermHandleRef = useRef<TerminalMountHandle | null>(null);
  const writtenCountRef = useRef<number>(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // Mount optional @xterm/xterm adapter cleanly
  useEffect(() => {
    if (!xtermAdapter || !xtermHostRef.current) return;
    writtenCountRef.current = 0;
    const handle = xtermAdapter.mount(xtermHostRef.current, {
      onData: (data) => {
        void onTerminalInput?.(data);
      },
    });
    xtermHandleRef.current = handle;
    return () => {
      handle.dispose();
      xtermHandleRef.current = null;
      writtenCountRef.current = 0;
    };
  }, [xtermAdapter, onTerminalInput]);

  // Forward incremental streaming chunks to mounted @xterm/xterm instance
  useEffect(() => {
    const handle = xtermHandleRef.current;
    if (!handle) return;
    if (chunks.length < writtenCountRef.current) {
      handle.clear();
      writtenCountRef.current = 0;
    }
    for (let i = writtenCountRef.current; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      if (chunk) handle.write(chunk.text);
    }
    writtenCountRef.current = chunks.length;
  }, [chunks]);

  // Auto-scroll built-in fallback view
  useEffect(() => {
    if (!xtermAdapter && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [chunks, xtermAdapter]);

  const submitCommand = () => {
    const trimmed = command.trim();
    if (!trimmed || !onTerminalInput) return;
    setHistory((prev) => [trimmed, ...prev.slice(0, 49)]);
    setHistoryIdx(-1);
    setCommand('');
    void onTerminalInput(`${trimmed}\n`);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      submitCommand();
    } else if (event.key === 'ArrowUp' && history.length > 0) {
      event.preventDefault();
      const nextIdx = Math.min(historyIdx + 1, history.length - 1);
      setHistoryIdx(nextIdx);
      setCommand(history[nextIdx] ?? '');
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (historyIdx <= 0) {
        setHistoryIdx(-1);
        setCommand('');
      } else {
        const nextIdx = historyIdx - 1;
        setHistoryIdx(nextIdx);
        setCommand(history[nextIdx] ?? '');
      }
    }
  };

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 8, height: '100%' }}
      data-testid="terminal-drawer-tab"
    >
      <div className="p1-between">
        <div className="p1-row" style={{ minWidth: 0 }}>
          <TerminalIcon size={13} aria-hidden="true" />
          <strong style={{ fontSize: 12 }}>嵌入式终端</strong>
          <span className="p1-badge">
            {xtermAdapter ? '@xterm/xterm 已挂载' : statusLabel}
          </span>
        </div>
        {onTerminalClear && (
          <button
            type="button"
            className="p1-btn p1-btn-ghost"
            style={{ padding: '2px 6px', fontSize: 11 }}
            onClick={() => {
              xtermHandleRef.current?.clear();
              writtenCountRef.current = 0;
              onTerminalClear();
            }}
            data-testid="terminal-clear-btn"
          >
            <Eraser size={12} aria-hidden="true" />
            <span>清空</span>
          </button>
        )}
      </div>

      {cwdLabel && (
        <div className="p1-muted p1-mono p1-truncate" title={cwdLabel}>
          cwd: {cwdLabel}
        </div>
      )}

      {xtermAdapter ? (
        <div
          ref={xtermHostRef}
          className="p1-terminal-screen"
          data-testid="terminal-xterm-container"
        />
      ) : (
        <div
          ref={scrollRef}
          className="p1-terminal-screen"
          role="log"
          aria-live="polite"
          aria-label="终端流式输出"
          data-testid="terminal-output-log"
        >
          {chunks.length === 0 ? (
            <span style={{ opacity: 0.6 }}>
              等待 Worktree 终端流式输出…
            </span>
          ) : (
            chunks.map((chunk) => (
              <div
                key={chunk.id}
                style={{
                  color:
                    chunk.stream === 'stderr'
                      ? '#fca5a5'
                      : chunk.stream === 'system'
                        ? '#a1a1aa'
                        : '#e4e4e7',
                }}
              >
                {chunk.text}
              </div>
            ))
          )}
        </div>
      )}

      <div className="p1-row">
        <input
          type="text"
          className="p1-input p1-mono"
          style={{ flex: 1 }}
          aria-label="终端命令输入"
          data-testid="terminal-command-input"
          disabled={!onTerminalInput}
          placeholder={
            onTerminalInput
              ? '输入命令后按 Enter 发送至当前 Worktree 终端…'
              : '只读终端流（未注入写入回调）'
          }
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={handleKeyDown}
        />
        <button
          type="button"
          className="p1-btn p1-btn-primary"
          disabled={!onTerminalInput || !command.trim()}
          onClick={submitCommand}
          data-testid="terminal-send-btn"
        >
          <Send size={12} aria-hidden="true" />
          <span>执行</span>
        </button>
      </div>
    </div>
  );
}
