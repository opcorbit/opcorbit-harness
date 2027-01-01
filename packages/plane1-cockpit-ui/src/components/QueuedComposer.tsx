'use client';

import { OpcOrbitLoader } from './OpcOrbitBrandCore';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  Image as ImageIcon,
  ListOrdered,
  Send,
  Square,
  X,
} from 'lucide-react';
import {
  cancelQueuedTurnItem,
  dequeueTurnItem,
  enqueueTurnItem,
} from '../adapters/stateGuards';
import type {
  ComposerAttachment,
  ComposerSubmitPayload,
  MentionFileItem,
  QueuedTurnItem,
  SlashCommandItem,
} from '../types';

export interface QueuedComposerProps {
  isTurnRunning: boolean;
  escAbortArmed?: boolean;
  disabled?: boolean;
  placeholder?: string;
  mentionFiles?: readonly MentionFileItem[];
  slashCommands?: readonly SlashCommandItem[];
  /** Optional controlled queue; if omitted, composer manages FIFO queue locally. */
  queuedTurns?: readonly QueuedTurnItem[];
  onQueueChange?: (nextQueue: QueuedTurnItem[]) => void;
  /** Optional initial unsent draft (e.g. restored in-memory after same-identity IP01 reconnect). */
  initialDraft?: string;
  /** Monotonic revocation/reset epoch; incrementing clears mounted local draft state immediately. */
  resetEpoch?: number;
  /** Optional observer notified whenever the unsent composer draft text changes. */
  onDraftChange?: (text: string) => void;
  onSendMessage: (payload: ComposerSubmitPayload) => void | Promise<void>;
  /** Private text-only persistence. Bind the callback to the active draft scope. */
  onSaveDraft?: (draft: { text: string }) => void | Promise<void>;
  onAbortActiveTurn?: () => void | Promise<void>;
}

interface TriggerMatch {
  kind: 'mention' | 'slash';
  query: string;
  startIndex: number;
  endIndex: number;
}

function detectTrigger(text: string, cursorPos: number): TriggerMatch | null {
  const before = text.slice(0, cursorPos);
  const mentionMatch = before.match(/(?:^|\s)@([^\s]*)$/);
  if (mentionMatch) {
    const query = mentionMatch[1] ?? '';
    const startIndex = cursorPos - query.length - 1;
    return { kind: 'mention', query, startIndex, endIndex: cursorPos };
  }

  const slashMatch = before.match(/(?:^|\s)\/([^\s]*)$/);
  if (slashMatch) {
    const query = slashMatch[1] ?? '';
    const startIndex = cursorPos - query.length - 1;
    return { kind: 'slash', query, startIndex, endIndex: cursorPos };
  }

  return null;
}

function extractMentionsFromText(text: string): string[] {
  const matches = text.matchAll(/(?:^|\s)@([^\s@]+)/g);
  const seen = new Set<string>();
  for (const m of matches) {
    if (m[1]) seen.add(m[1]);
  }
  return Array.from(seen);
}

export function QueuedComposer({
  isTurnRunning,
  escAbortArmed = false,
  disabled = false,
  placeholder = '输入指令，@ 引用文件，/ 触发命令，支持粘贴截图；运行中提交自动排队…',
  mentionFiles = [],
  slashCommands = [],
  queuedTurns: controlledQueue,
  onQueueChange,
  initialDraft = '',
  resetEpoch,
  onDraftChange,
  onSendMessage,
  onSaveDraft,
  onAbortActiveTurn,
}: QueuedComposerProps) {
  const [draft, setDraft] = useState(initialDraft);
  const [cursorPos, setCursorPos] = useState(initialDraft.length);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [internalQueue, setInternalQueue] = useState<QueuedTurnItem[]>([]);
  const [activeSuggestionIdx, setActiveSuggestionIdx] = useState(0);
  const [draftSaveStatus, setDraftSaveStatus] = useState<'saving' | 'saved' | 'failed' | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const savingDraftRef = useRef(false);
  const queueSeqRef = useRef(0);
  const attachmentSeqRef = useRef(0);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const prevRunningRef = useRef(isTurnRunning);
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const didMountDraftRef = useRef(false);
  const lastResetEpochRef = useRef(resetEpoch);

  useEffect(() => {
    if (
      resetEpoch !== undefined &&
      lastResetEpochRef.current !== undefined &&
      resetEpoch > lastResetEpochRef.current
    ) {
      lastResetEpochRef.current = resetEpoch;
      setDraft('');
      setCursorPos(0);
      setActiveSuggestionIdx(0);
    } else {
      lastResetEpochRef.current = resetEpoch;
    }
  }, [resetEpoch]);

  useEffect(() => {
    if (!didMountDraftRef.current) {
      didMountDraftRef.current = true;
      return;
    }
    onDraftChangeRef.current?.(draft);
  }, [draft]);

  const queue = controlledQueue ?? internalQueue;
  const inputDisabled = disabled || draftSaveStatus === 'saving';
  const queueRef = useRef(queue);
  queueRef.current = queue;

  const updateQueue = (nextQueue: QueuedTurnItem[]) => {
    if (controlledQueue === undefined) {
      setInternalQueue(nextQueue);
    }
    onQueueChange?.(nextQueue);
  };
  const updateQueueRef = useRef(updateQueue);
  updateQueueRef.current = updateQueue;
  const onSendMessageRef = useRef(onSendMessage);
  onSendMessageRef.current = onSendMessage;

  useEffect(() => {
    const urls = objectUrlsRef.current;
    return () => {
      for (const url of urls) {
        if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(url);
        }
      }
      urls.clear();
    };
  }, []);

  // Automatic FIFO dequeue when active turn transitions running -> idle (strictly blocked when disabled)
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = isTurnRunning;

    if (!disabled && wasRunning && !isTurnRunning && queueRef.current.length > 0) {
      const { next, remaining } = dequeueTurnItem(queueRef.current);
      if (next) {
        updateQueueRef.current(remaining);
        void onSendMessageRef.current({
          text: next.text,
          attachments: next.attachments,
          mentions: next.mentions,
        });
      }
    }
  }, [isTurnRunning, disabled]);

  const trigger = useMemo(
    () => detectTrigger(draft, cursorPos),
    [draft, cursorPos],
  );

  const filteredMentions = useMemo(() => {
    if (trigger?.kind !== 'mention') return [];
    const q = trigger.query.toLowerCase();
    return mentionFiles.filter(
      (item) =>
        !q ||
        item.path.toLowerCase().includes(q) ||
        (item.label && item.label.toLowerCase().includes(q)),
    );
  }, [trigger, mentionFiles]);

  const filteredCommands = useMemo(() => {
    if (trigger?.kind !== 'slash') return [];
    const q = trigger.query.toLowerCase();
    return slashCommands.filter(
      (cmd) =>
        !q ||
        cmd.command.toLowerCase().includes(q) ||
        cmd.label.toLowerCase().includes(q),
    );
  }, [trigger, slashCommands]);

  const suggestionCount =
    trigger?.kind === 'mention'
      ? filteredMentions.length
      : trigger?.kind === 'slash'
        ? filteredCommands.length
        : 0;

  useEffect(() => {
    setActiveSuggestionIdx(0);
  }, [trigger?.kind, trigger?.query]);

  const applyMention = (item: MentionFileItem) => {
    if (!trigger || savingDraftRef.current) return;
    const inserted = `@${item.path} `;
    const nextText =
      draft.slice(0, trigger.startIndex) +
      inserted +
      draft.slice(trigger.endIndex);
    const nextCursor = trigger.startIndex + inserted.length;
    setDraft(nextText);
    setCursorPos(nextCursor);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const applySlashCommand = (cmd: SlashCommandItem) => {
    if (!trigger || savingDraftRef.current) return;
    const rawInsert = cmd.insertText ?? `${cmd.command} `;
    const inserted = rawInsert.endsWith(' ') ? rawInsert : `${rawInsert} `;
    const nextText =
      draft.slice(0, trigger.startIndex) +
      inserted +
      draft.slice(trigger.endIndex);
    const nextCursor = trigger.startIndex + inserted.length;
    setDraft(nextText);
    setCursorPos(nextCursor);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (savingDraftRef.current) return;
    const clipboard = event.clipboardData;
    if (!clipboard) return;

    const imageFiles: File[] = [];
    if (clipboard.items && clipboard.items.length > 0) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
    }
    if (imageFiles.length === 0 && clipboard.files && clipboard.files.length > 0) {
      for (const file of Array.from(clipboard.files)) {
        if (file.type.startsWith('image/')) {
          imageFiles.push(file);
        }
      }
    }

    if (imageFiles.length === 0) return;

    const nextAttachments: ComposerAttachment[] = imageFiles.map((file) => {
      attachmentSeqRef.current += 1;
      let previewUrl = '';
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        previewUrl = URL.createObjectURL(file);
        objectUrlsRef.current.add(previewUrl);
      } else {
        previewUrl = `data:${file.type};base64,`;
      }
      return {
        id: `att-${attachmentSeqRef.current}`,
        kind: 'image',
        name: file.name || `screenshot-${attachmentSeqRef.current}.png`,
        mimeType: file.type,
        sizeBytes: file.size,
        previewUrl,
        file,
      };
    });

    setAttachments((prev) => [...prev, ...nextAttachments]);
  };

  const removeAttachment = (attachmentId: string) => {
    setAttachments((prev) => {
      const target = prev.find((a) => a.id === attachmentId);
      if (target && objectUrlsRef.current.has(target.previewUrl)) {
        URL.revokeObjectURL(target.previewUrl);
        objectUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((a) => a.id !== attachmentId);
    });
  };

  const submitCurrentDraft = () => {
    if (disabled || savingDraftRef.current) return;
    const trimmed = draft.trim();
    if (!trimmed && attachments.length === 0) return;

    const payload: ComposerSubmitPayload = {
      text: trimmed,
      attachments: [...attachments],
      mentions: extractMentionsFromText(trimmed),
    };

    setDraft('');
    setCursorPos(0);
    setAttachments([]);
    setDraftSaveStatus(null);

    if (isTurnRunning) {
      queueSeqRef.current += 1;
      const queued: QueuedTurnItem = {
        ...payload,
        queueId: `q-${queueSeqRef.current}`,
        createdAt: new Date().toISOString(),
      };
      updateQueue(enqueueTurnItem(queue, queued));
      return;
    }

    void onSendMessage(payload);
  };

  const savePrivateDraft = async () => {
    if (!onSaveDraft || disabled || savingDraftRef.current || composingRef.current || !draft.trim()) return;
    savingDraftRef.current = true;
    setDraftSaveStatus('saving');
    try {
      await onSaveDraft({ text: draft });
      setDraft('');
      setCursorPos(0);
      setDraftSaveStatus('saved');
    } catch {
      setDraftSaveStatus('failed');
    } finally {
      savingDraftRef.current = false;
    }
  };

  const handleCancelQueued = (queueId: string) => {
    updateQueue(cancelQueuedTurnItem(queue, queueId));
  };

  const handleFlushNextManually = () => {
    if (disabled || isTurnRunning || queue.length === 0) return;
    const { next, remaining } = dequeueTurnItem(queue);
    if (!next) return;
    updateQueue(remaining);
    void onSendMessage({
      text: next.text,
      attachments: next.attachments,
      mentions: next.mentions,
    });
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (inputDisabled || savingDraftRef.current) {
      if (event.key === 'Enter') {
        event.preventDefault();
      }
      return;
    }
    if (composingRef.current || event.nativeEvent.isComposing) {
      return;
    }

    if (trigger && suggestionCount > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveSuggestionIdx((idx) => (idx + 1) % suggestionCount);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveSuggestionIdx(
          (idx) => (idx - 1 + suggestionCount) % suggestionCount,
        );
        return;
      }
      if (event.key === 'Tab' || event.key === 'Enter') {
        event.preventDefault();
        if (trigger.kind === 'mention') {
          const item = filteredMentions[activeSuggestionIdx];
          if (item) applyMention(item);
        } else {
          const cmd = filteredCommands[activeSuggestionIdx];
          if (cmd) applySlashCommand(cmd);
        }
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submitCurrentDraft();
    }
  };

  return (
    <section
      className="p1-composer-wrap"
      aria-label="消息与排队输入区"
      data-testid="queued-composer"
    >
      {/* Queued Turns List */}
      {queue.length > 0 && (
        <div
          data-testid="queued-turns-list"
          style={{
            border: '1px solid var(--p1-border)',
            borderRadius: 5,
            background: 'var(--p1-panel)',
            padding: '6px 8px',
            display: 'flex',
            flexDirection: 'column',
            gap: 5,
          }}
        >
          <div className="p1-between">
            <span className="p1-row" style={{ fontSize: 11.5, fontWeight: 600 }}>
              <ListOrdered size={12} aria-hidden="true" />
              <span>排队待发 ({queue.length})</span>
            </span>
            {!isTurnRunning && (
              <button
                type="button"
                className="p1-btn"
                style={{ padding: '2px 7px', fontSize: 11 }}
                disabled={disabled}
                onClick={handleFlushNextManually}
                data-testid="flush-next-queued-btn"
              >
                立即发送下一条
              </button>
            )}
          </div>

          {queue.map((item, idx) => (
            <div
              key={item.queueId}
              className="p1-between"
              data-testid={`queued-turn-${item.queueId}`}
              style={{
                padding: '4px 6px',
                borderRadius: 4,
                background: 'var(--p1-surface)',
                border: '1px solid var(--p1-border)',
                fontSize: 12,
              }}
            >
              <span className="p1-truncate" style={{ flex: 1 }}>
                <span className="p1-muted p1-mono" style={{ marginRight: 6 }}>
                  #{idx + 1}
                </span>
                {item.text || `[${item.attachments.length} 张截图]`}
              </span>
              <button
                type="button"
                className="p1-btn p1-btn-ghost"
                style={{ padding: '1px 5px', fontSize: 11 }}
                onClick={() => handleCancelQueued(item.queueId)}
                data-testid={`cancel-queued-${item.queueId}`}
              >
                撤销
              </button>
            </div>
          ))}
        </div>
      )}

      {/* @file / Slash Command Popover */}
      {trigger?.kind === 'mention' && filteredMentions.length > 0 && (
        <div
          className="p1-popover"
          role="listbox"
          aria-label="引用文件建议"
          data-testid="mention-popover"
        >
          {filteredMentions.map((item, idx) => (
            <button
              key={item.path}
              type="button"
              role="option"
              aria-selected={idx === activeSuggestionIdx}
              className="p1-wt-row"
              data-active={idx === activeSuggestionIdx ? 'true' : 'false'}
              onMouseDown={(e) => {
                e.preventDefault();
                applyMention(item);
              }}
            >
              <span className="p1-mono p1-truncate" style={{ flex: 1 }}>
                @{item.path}
              </span>
              {item.detail && <span className="p1-muted">{item.detail}</span>}
            </button>
          ))}
        </div>
      )}

      {trigger?.kind === 'slash' && filteredCommands.length > 0 && (
        <div
          className="p1-popover"
          role="listbox"
          aria-label="快捷指令建议"
          data-testid="slash-popover"
        >
          {filteredCommands.map((cmd, idx) => (
            <button
              key={cmd.command}
              type="button"
              role="option"
              aria-selected={idx === activeSuggestionIdx}
              className="p1-wt-row"
              data-active={idx === activeSuggestionIdx ? 'true' : 'false'}
              onMouseDown={(e) => {
                e.preventDefault();
                applySlashCommand(cmd);
              }}
            >
              <span className="p1-mono" style={{ fontWeight: 600 }}>
                {cmd.command}
              </span>
              <span className="p1-truncate" style={{ flex: 1 }}>
                {cmd.label}
              </span>
              {cmd.description && (
                <span className="p1-muted p1-truncate">{cmd.description}</span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* Pasted Screenshot Previews */}
      {attachments.length > 0 && (
        <div
          className="p1-row"
          style={{ flexWrap: 'wrap' }}
          data-testid="composer-attachments"
        >
          {attachments.map((att) => (
            <div
              key={att.id}
              className="p1-row"
              data-testid={`attachment-preview-${att.id}`}
              style={{
                padding: '4px 6px',
                borderRadius: 5,
                border: '1px solid var(--p1-border-strong)',
                background: 'var(--p1-panel)',
                fontSize: 11.5,
              }}
            >
              {att.previewUrl ? (
                <img
                  src={att.previewUrl}
                  alt={att.name}
                  style={{
                    width: 28,
                    height: 28,
                    objectFit: 'cover',
                    borderRadius: 3,
                    border: '1px solid var(--p1-border)',
                  }}
                />
              ) : (
                <ImageIcon size={14} aria-hidden="true" />
              )}
              <span className="p1-truncate" style={{ maxWidth: 140 }}>
                {att.name}
              </span>
              <button
                type="button"
                className="p1-btn p1-btn-ghost"
                style={{ padding: 2 }}
                aria-label={`移除截图 ${att.name}`}
                onClick={() => removeAttachment(att.id)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Native <textarea> */}
      <textarea
        ref={textareaRef}
        className="p1-textarea"
        aria-label="对话输入框"
        data-testid="composer-textarea"
        disabled={inputDisabled}
        placeholder={placeholder}
        value={draft}
        onChange={(e) => {
          if (savingDraftRef.current) return;
          setDraft(e.target.value);
          setCursorPos(e.target.selectionStart ?? e.target.value.length);
          setDraftSaveStatus(null);
        }}
        onSelect={(e) => {
          setCursorPos(e.currentTarget.selectionStart ?? draft.length);
        }}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
        }}
        onPaste={handlePaste}
        onKeyDown={handleKeyDown}
      />

      {/* Footer Status & Submit Bar */}
      <div className="p1-between" style={{ flexWrap: 'wrap' }}>
        <div className="p1-row" style={{ flexWrap: 'wrap' }}>
          {isTurnRunning ? (
            <span
              className={
                escAbortArmed ? 'p1-badge p1-badge-danger' : 'p1-badge p1-badge-warn'
              }
              role="status"
              data-testid="double-esc-abort-hint"
            >
              <OpcOrbitLoader size={16} decorative />
              {escAbortArmed
                ? '再按一次 Esc 立即中止当前轮次'
                : '运行中 · 连按两次 Esc 中止（当前提交将自动排队）'}
            </span>
          ) : (
            <span className="p1-muted">
              Enter 发送 · Shift+Enter 换行 · @ 引用文件 · / 指令 · 支持粘贴截图
            </span>
          )}
          {draftSaveStatus === 'saved' && (
            <span role="status" className="p1-muted">
              {attachments.length > 0 ? '文字已另存为草稿，截图仍在输入框' : '已另存草稿'}
            </span>
          )}
          {draftSaveStatus === 'failed' && (
            <span role="alert">草稿保存失败，请重试</span>
          )}
        </div>

        <div className="p1-row">
          {isTurnRunning && onAbortActiveTurn && (
            <button
              type="button"
              className="p1-btn p1-btn-danger"
              onClick={() => {
                void onAbortActiveTurn();
              }}
              data-testid="abort-turn-btn"
            >
              <Square size={11} aria-hidden="true" />
              <span>中止轮次</span>
            </button>
          )}
          {onSaveDraft && (
            <button
              type="button"
              className="p1-btn"
              disabled={inputDisabled || !draft.trim()}
              onClick={() => { void savePrivateDraft(); }}
            >
              {draftSaveStatus === 'saving' ? <><OpcOrbitLoader size={16} decorative />正在保存草稿…</> : '另存草稿'}
            </button>
          )}
          <button
            type="button"
            className="p1-btn p1-btn-primary"
            disabled={inputDisabled || (!draft.trim() && attachments.length === 0)}
            onClick={submitCurrentDraft}
            data-testid="composer-submit-btn"
          >
            <Send size={12} aria-hidden="true" />
            <span>{isTurnRunning ? '加入排队' : '发送'}</span>
          </button>
        </div>
      </div>
    </section>
  );
}
