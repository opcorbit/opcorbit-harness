'use client';

import { OpcOrbitLoader } from './OpcOrbitBrandCore';
import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Wrench,
} from 'lucide-react';
import type { SyntaxHighlighterAdapter } from '../adapters';
import type {
  CockpitMessage,
  DecisionDoubleConfirmChallenge,
  DecisionSubmitPayload,
  DecisionSubmitResult,
  NeedsYouDecisionItem,
  ToolCallBlock,
} from '../types';
import { BlindReviewCompareView } from './BlindReviewCompareView';
import { NeedsYouDecisionCard } from './NeedsYouDecisionCard';

export interface Ip01MessageSourceScope {
  projectId: string;
  botId: string;
  conversationId: string;
}

export interface Ip01MessageSource extends Ip01MessageSourceScope {
  messageId: string;
}

export interface MessageStreamViewProps {
  messages: readonly CockpitMessage[];
  activeSourceScope?: Ip01MessageSourceScope;
  sourceLinksByMessageId?: ReadonlyMap<string, Ip01MessageSource>;
  sourceTarget?: (Ip01MessageSource & { requestId?: string }) | null;
  onOpenSource?: (source: Ip01MessageSource) => void;
  decisionsById?: ReadonlyMap<string, NeedsYouDecisionItem>;
  onMarkDecisionRead?: (decisionId: string) => void | Promise<void>;
  onInitiateDecisionConfirm?: (
    decisionId: string,
  ) => Promise<DecisionDoubleConfirmChallenge>;
  readOnly?: boolean;
  onLookupDecision?: (decisionId: string) => Promise<DecisionSubmitResult>;
  onSubmitDecision?: (
    payload: DecisionSubmitPayload,
  ) => Promise<DecisionSubmitResult>;
  onSessionRevoked?: (reason: string) => void;
  onCopyText?: (text: string) => void | Promise<void>;
  syntaxHighlighter?: SyntaxHighlighterAdapter;
  emptyHint?: string;
}

function isSameSourceScope(
  active: Ip01MessageSourceScope | undefined,
  source: Ip01MessageSource,
) {
  return active?.projectId === source.projectId &&
    active.botId === source.botId &&
    active.conversationId === source.conversationId;
}

function focusSourceMessage(message: HTMLElement) {
  message.scrollIntoView?.({ block: 'center' });
  message.focus({ preventScroll: true });
}

const TOOL_STATUS_LABELS: Record<ToolCallBlock['status'], string> = {
  running: '执行中',
  succeeded: '成功',
  failed: '失败',
  aborted: '已中止',
};

function ToolCallItem({
  tool,
  onCopyText,
  syntaxHighlighter,
}: {
  tool: ToolCallBlock;
  onCopyText?: (text: string) => void | Promise<void>;
  syntaxHighlighter?: SyntaxHighlighterAdapter;
}) {
  const [expanded, setExpanded] = useState(
    tool.defaultExpanded ?? tool.status === 'failed',
  );
  const [errorCollapsed, setErrorCollapsed] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const copyPayload = tool.outputText || tool.errorMessage || tool.inputPreview || '';

  const handleCopy = async () => {
    if (!copyPayload) return;
    if (onCopyText) {
      await onCopyText(copyPayload);
    } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(copyPayload);
    }
    setCopied(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1200);
  };

  return (
    <div
      className="p1-tool-block"
      data-status={tool.status}
      data-testid={`tool-call-${tool.id}`}
    >
      <button
        type="button"
        className="p1-tool-summary"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="p1-row" style={{ minWidth: 0 }}>
          {expanded ? (
            <ChevronDown size={13} aria-hidden="true" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" />
          )}
          {tool.status === 'running' ? (
            <OpcOrbitLoader size={16} decorative />
          ) : tool.status === 'failed' ? (
            <AlertCircle size={12} aria-hidden="true" style={{ color: 'var(--p1-red)' }} />
          ) : (
            <Wrench size={12} aria-hidden="true" />
          )}
          <span className="p1-mono" style={{ fontWeight: 600 }}>
            {tool.toolName}
          </span>
          {tool.summary && (
            <span className="p1-muted p1-truncate">{tool.summary}</span>
          )}
        </span>

        <span className="p1-row" style={{ flexShrink: 0 }}>
          <span
            className={
              tool.status === 'failed'
                ? 'p1-badge p1-badge-danger'
                : tool.status === 'succeeded'
                  ? 'p1-badge p1-badge-ok'
                  : 'p1-badge'
            }
          >
            {TOOL_STATUS_LABELS[tool.status]}
          </span>
          {typeof tool.durationMs === 'number' && (
            <span className="p1-muted p1-mono">{tool.durationMs}ms</span>
          )}
        </span>
      </button>

      {expanded && (
        <div style={{ padding: '6px 8px 8px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {tool.inputPreview && (
            <div>
              <div className="p1-muted" style={{ marginBottom: 3 }}>
                调用参数
              </div>
              <pre className="p1-code-pre">{tool.inputPreview}</pre>
            </div>
          )}

          {tool.errorMessage && (
            <div
              style={{
                border: '1px solid var(--p1-revoked-border)',
                borderRadius: 5,
                background: 'var(--p1-revoked-bg)',
                color: 'var(--p1-revoked-fg)',
                padding: '6px 8px',
              }}
            >
              <div className="p1-between">
                <strong style={{ fontSize: 12 }}>错误输出</strong>
                <button
                  type="button"
                  className="p1-btn p1-btn-ghost"
                  style={{ padding: '1px 5px', fontSize: 11, color: 'inherit' }}
                  onClick={() => setErrorCollapsed((prev) => !prev)}
                >
                  {errorCollapsed ? '展开错误详情' : '折叠错误'}
                </button>
              </div>
              {!errorCollapsed && (
                <pre
                  className="p1-code-pre"
                  style={{
                    marginTop: 6,
                    background: 'transparent',
                    color: 'inherit',
                    borderTopColor: 'var(--p1-revoked-border)',
                  }}
                >
                  {tool.errorMessage}
                </pre>
              )}
            </div>
          )}

          {tool.outputText && (
            <div>
              <div className="p1-between" style={{ marginBottom: 3 }}>
                <span className="p1-muted">
                  输出{tool.language ? ` (${tool.language})` : ''}
                </span>
                <button
                  type="button"
                  className="p1-btn p1-btn-ghost"
                  style={{ padding: '1px 6px', fontSize: 11 }}
                  onClick={() => {
                    void handleCopy();
                  }}
                  data-testid={`tool-copy-${tool.id}`}
                >
                  {copied ? (
                    <>
                      <Check size={11} aria-hidden="true" />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy size={11} aria-hidden="true" />
                      <span>复制代码</span>
                    </>
                  )}
                </button>
              </div>
              <pre className="p1-code-pre">
                {(() => {
                  const tokens = syntaxHighlighter?.highlightToTokens?.(
                    tool.outputText,
                    tool.language,
                  );
                  if (!tokens) return tool.outputText;
                  return tokens.map((tok, i) => (
                    <span key={i} style={tok.color ? { color: tok.color } : undefined}>
                      {tok.text}
                    </span>
                  ));
                })()}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function MessageStreamView({
  messages,
  activeSourceScope,
  sourceLinksByMessageId,
  sourceTarget,
  onOpenSource,
  decisionsById,
  onMarkDecisionRead,
  onInitiateDecisionConfirm,
  onSubmitDecision,
  onLookupDecision,
  readOnly,
  onSessionRevoked,
  onCopyText,
  syntaxHighlighter,
  emptyHint = '当前会话暂无消息，请在下方输入指令或按快捷键切换工作区。',
}: MessageStreamViewProps) {
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const msgCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const messageElements = useRef(new Map<string, HTMLElement>());
  const focusedTarget = useRef<{ key: string; element: HTMLElement } | null>(null);

  useEffect(() => {
    return () => {
      if (msgCopyTimerRef.current !== null) clearTimeout(msgCopyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!sourceTarget || !isSameSourceScope(activeSourceScope, sourceTarget)) {
      focusedTarget.current = null;
      return;
    }
    const element = messageElements.current.get(sourceTarget.messageId);
    if (!element) return;
    const key = JSON.stringify([
      sourceTarget.projectId, sourceTarget.botId, sourceTarget.conversationId,
      sourceTarget.messageId, sourceTarget.requestId,
    ]);
    if (focusedTarget.current?.key === key && focusedTarget.current.element === element) return;
    focusSourceMessage(element);
    focusedTarget.current = { key, element };
  }, [activeSourceScope, messages, sourceTarget]);

  if (messages.length === 0) {
    return (
      <div
        className="p1-muted"
        style={{ padding: '24px 8px', textAlign: 'center' }}
        data-testid="message-stream-empty"
      >
        {emptyHint}
      </div>
    );
  }

  const handleCopyMessage = async (msg: CockpitMessage) => {
    if (onCopyText) {
      await onCopyText(msg.content);
    } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(msg.content);
    }
    setCopiedMsgId(msg.id);
    if (msgCopyTimerRef.current !== null) clearTimeout(msgCopyTimerRef.current);
    msgCopyTimerRef.current = setTimeout(() => {
      setCopiedMsgId(null);
      msgCopyTimerRef.current = null;
    }, 1200);
  };

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
      data-testid="message-stream"
    >
      {messages.map((msg) => {
        const linkedDecision =
          msg.decisionId && decisionsById
            ? decisionsById.get(msg.decisionId)
            : undefined;
        const sourceLink = sourceLinksByMessageId?.get(msg.id);
        const localSource = sourceLink && isSameSourceScope(activeSourceScope, sourceLink);
        const canOpenSource = sourceLink && (
          onOpenSource || (localSource && messages.some((message) => message.id === sourceLink.messageId))
        );

        return (
          <article
            key={msg.id}
            ref={(element) => {
              if (element) messageElements.current.set(msg.id, element);
              else messageElements.current.delete(msg.id);
            }}
            tabIndex={activeSourceScope ? -1 : undefined}
            className="p1-msg-card"
            data-role={msg.role}
            data-testid={`message-${msg.id}`}
          >
            <header className="p1-between">
              <div className="p1-row">
                <strong style={{ fontSize: 12.5 }}>{msg.senderName}</strong>
                {msg.streaming && (
                  <span className="p1-badge p1-badge-warn"><OpcOrbitLoader size={18} decorative />流式输出中…</span>
                )}
              </div>
              <div className="p1-row">
                <span className="p1-muted p1-mono">{msg.timestamp}</span>
                {canOpenSource && (
                  <button
                    type="button"
                    className="p1-btn p1-btn-ghost"
                    onClick={() => {
                      const element = localSource ? messageElements.current.get(sourceLink.messageId) : undefined;
                      if (element) focusSourceMessage(element);
                      else onOpenSource?.(sourceLink);
                    }}
                  >
                    定位原话
                  </button>
                )}
                {msg.content && (
                  <button
                    type="button"
                    className="p1-btn p1-btn-ghost"
                    style={{ padding: '1px 5px', fontSize: 11 }}
                    aria-label="复制消息内容"
                    onClick={() => {
                      void handleCopyMessage(msg);
                    }}
                  >
                    {copiedMsgId === msg.id ? (
                      <Check size={11} aria-hidden="true" />
                    ) : (
                      <Copy size={11} aria-hidden="true" />
                    )}
                  </button>
                )}
              </div>
            </header>

            <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {msg.content}
            </div>

            {msg.citations && msg.citations.length > 0 && (
              <div className="p1-row" style={{ flexWrap: 'wrap' }}>
                {msg.citations.map((cite) => (
                  <span key={cite} className="p1-badge p1-mono">
                    {cite}
                  </span>
                ))}
              </div>
            )}

            {msg.toolCalls && msg.toolCalls.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {msg.toolCalls.map((tool) => (
                  <ToolCallItem
                    key={tool.id}
                    tool={tool}
                    onCopyText={onCopyText}
                    syntaxHighlighter={syntaxHighlighter}
                  />
                ))}
              </div>
            )}

            {msg.blindReview && (
              <BlindReviewCompareView review={msg.blindReview} />
            )}

            {linkedDecision && onSubmitDecision && (
              <NeedsYouDecisionCard
                decision={linkedDecision}
                onMarkDecisionRead={onMarkDecisionRead}
                onInitiateDecisionConfirm={onInitiateDecisionConfirm}
                onSubmitDecision={onSubmitDecision}
                onLookupDecision={onLookupDecision}
                readOnly={readOnly}
                onSessionRevoked={onSessionRevoked}
              />
            )}
          </article>
        );
      })}
    </div>
  );
}
