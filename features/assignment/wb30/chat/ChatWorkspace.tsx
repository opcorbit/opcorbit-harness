'use client';

import { OpcOrbitLoader } from '../../../../src/ui/harness/OpcOrbitBrand';
import {
  Activity, BookOpen, ChevronDown, ChevronRight, Columns2, Copy, Ellipsis, FileSearch, FileText,
  GitBranch, ListChecks, PanelRight, Quote, Search, ShieldCheck, Star, Table2, type LucideIcon,
} from 'lucide-react';
import { useId, useState, type ReactElement } from 'react';
import {
  chatDestinationKey,
  describeExecutionChannel,
  matchesConversation,
  messageAccessibleName,
  needsSuggestionOverwriteConfirmation,
} from './submission';
import type {
  ChatBranchById,
  ChatBranchFromSource,
  ChatMessage,
  ChatResult,
  ChatResultRef,
  ChatResultSave,
  ChatSuggestion,
  ChatWorkspaceProps,
} from './types';
import { BotBadge, themeProps, Tool } from './visuals';
import styles from './chat.module.css';

const suggestionIcons = { document: FileSearch, compare: Columns2, checklist: ListChecks };

function inlineBotName(label: string): string {
  const before = /^[A-Za-z0-9]/.test(label) ? ' ' : '';
  const after = /[A-Za-z0-9]$/.test(label) ? ' ' : '';
  return before + label + after;
}

function textOf(message: ChatMessage): string {
  return message.blocks.map((block) =>
    block.map((part) => part.kind === 'text' ? part.text : '').join(''),
  ).join('\n');
}

function sameResult(a: ChatResultRef, b: ChatResultRef): boolean {
  return a.resultId === b.resultId && a.revision === b.revision &&
    a.source.conversationId === b.source.conversationId && a.source.botId === b.source.botId &&
    a.source.projectId === b.source.projectId && a.source.messageId === b.source.messageId &&
    a.source.turnId === b.source.turnId && a.source.runId === b.source.runId;
}

function SaveForm({ intent, props }: { intent: ChatResultSave; props: ChatWorkspaceProps }) {
  const id = useId();
  const { projects, visibilities, projectId, visibilityId, status } = intent;
  const locked = status === 'saving' || status === 'unconfirmed';
  const disabled = locked || !props.access.canWrite || !props.onResultSaveChange;
  const project = projects.find((item) => item.id === projectId && !item.disabled);
  const visibility = visibilities.find((item) => item.id === visibilityId && !item.disabled);
  if (status === 'saved') return <p className={styles.status} role="status">{intent.message ?? '已从项目回读成果。'}</p>;

  return (
    <form className={styles.saveForm} aria-labelledby={id} onSubmit={(event) => {
      event.preventDefault();
      if (!disabled && project && visibility) props.onConfirmSaveResult?.({
        intentId: intent.intentId, result: intent.result, projectId: project.id, visibilityId: visibility.id,
      });
    }}>
      <strong id={id}>收为项目成果</strong>
      <div className={styles.saveFields}>
        <label>项目
          <select value={project?.id ?? ''} disabled={disabled} required
            onChange={(event) => props.onResultSaveChange?.(intent.intentId, { projectId: event.target.value || undefined })}>
            <option value="">选择项目</option>
            {projects.map((item) => <option key={item.id} value={item.id} disabled={item.disabled}>{item.label}</option>)}
          </select>
        </label>
        <label>可见范围
          <select value={visibility?.id ?? ''} disabled={disabled} required
            onChange={(event) => props.onResultSaveChange?.(intent.intentId, { visibilityId: event.target.value || undefined })}>
            <option value="">选择可见范围</option>
            {visibilities.map((item) => <option key={item.id} value={item.id} disabled={item.disabled}>{item.label}</option>)}
          </select>
        </label>
      </div>
      {intent.message && <div role="status" className={styles.status}>{intent.message}</div>}
      <div className={styles.cardActions}>
        {props.onCancelSaveResult && (
          <button type="button" className={styles.outline} disabled={status === 'saving'}
            onClick={() => props.onCancelSaveResult?.(intent.intentId)}>
            {status === 'unconfirmed' ? '关闭' : '取消'}
          </button>
        )}
        {status === 'unconfirmed' && props.onCheckSaveResult && (
          <button type="button" className={styles.outline} onClick={() => props.onCheckSaveResult?.(intent.intentId)}>检查项目成果</button>
        )}
        {status !== 'unconfirmed' && (
          <button type="submit" className={styles.primary}
            disabled={disabled || !project || !visibility || !props.onConfirmSaveResult}>
            {status === 'saving' ? '保存中…' : '确认收为成果'}
          </button>
        )}
      </div>
    </form>
  );
}

function ResultCard({ result, message, props }: {
  result: ChatResult;
  message: ChatMessage;
  props: ChatWorkspaceProps;
}) {
  const ref: ChatResultRef = { source: message.source, resultId: result.id, revision: result.revision };
  const intent = props.resultSave && sameResult(props.resultSave.result, ref) ? props.resultSave : undefined;
  return (
    <>
      <div className={styles.resultCard} role="region" aria-label={result.title}>
        <span className={styles.resultIcon}><FileText size={21} aria-hidden="true" /></span>
        <div className={styles.resultIdentity}>
          <strong>{result.title}</strong>
          {result.subtitle && <small>{result.subtitle}</small>}
          {result.saved && <small>已收为成果 · {result.saved.label}</small>}
        </div>
        <div className={styles.cardActions}>
          {props.onOpenDetail && (
            <button type="button" className={styles.outline}
              onClick={(event) => props.onOpenDetail?.({ kind: 'preview-result', result: ref }, event.currentTarget)}>预览</button>
          )}
          {props.access.canWrite && props.onBeginSaveResult && !result.saved && (
            <button type="button" className={styles.primary} disabled={!!intent}
              onClick={() => props.onBeginSaveResult?.(ref)}>收为成果</button>
          )}
          {props.onSplitTasks && (
            <details className={styles.messageMenu} onKeyDown={(event) => {
              if (event.key !== 'Escape' || !event.currentTarget.open) return;
              event.stopPropagation();
              event.currentTarget.open = false;
              event.currentTarget.querySelector('summary')?.focus();
            }}>
              <summary className={styles.tool} role="button" aria-label="更多" title="更多"><Ellipsis size={16} aria-hidden="true" /></summary>
              <div className={styles.popover}>
                <button type="button" onClick={(event) => {
                  const details = event.currentTarget.closest('details');
                  if (details) details.open = false;
                  props.onSplitTasks?.(ref, event.currentTarget);
                }}>
                  <ListChecks size={15} aria-hidden="true" /> 拆分任务
                </button>
              </div>
            </details>
          )}
        </div>
        {!!result.versions?.length && props.onSelectVersion && (
          <label className={styles.version}>版本
            <select value={result.revision} aria-label={`成果版本 ${result.title}`}
              onChange={(event) => props.onSelectVersion?.(ref, event.target.value)}>
              {result.versions.map((item) => <option key={item.id} value={item.id} disabled={item.disabled}>{item.label}</option>)}
            </select>
          </label>
        )}
      </div>
      {intent && <SaveForm key={intent.intentId} intent={intent} props={props} />}
    </>
  );
}

function usesBranchSource(
  callback: ChatBranchById | ChatBranchFromSource,
  mode: ChatWorkspaceProps['branchCallbackMode'],
): callback is ChatBranchFromSource {
  return mode === 'source' || (mode === undefined && callback.length >= 2);
}

export { messageAccessibleName };

function MessageRow({
  message,
  accessibleName,
  props,
}: {
  message: ChatMessage;
  accessibleName: string;
  props: ChatWorkspaceProps;
}) {
  const { source, role, result, citations = [], attachments = [] } = message;
  const {
    access,
    bot,
    branchCallbackMode,
    desktopCompactActions = false,
    onAskEvidence,
    onCreateBranch,
    onOpenDetail,
    onOpenExecutionLog,
    onSplitMessageTask,
  } = props;
  const legacyBranch = onCreateBranch && usesBranchSource(onCreateBranch, branchCallbackMode) ? onCreateBranch : undefined;
  const text = textOf(message);
  const assistant = role === 'assistant';
  const safeActions = !message.streaming;
  const isClientDraft = source.messageId.startsWith('client_');
  const persistedAssistant = assistant && !isClientDraft;
  const quote = text.length > 240 ? `${text.slice(0, 239)}…` : text;
  return (
    <article className={styles.message} data-role={role} aria-label={accessibleName}>
      {assistant && <BotBadge bot={bot} />}
      <div className={styles.messageMain}>
        {assistant && (
          <div className={styles.author}>
            <strong>{message.senderName ?? bot.label}</strong>
            {message.time && <time dateTime={message.time.iso}>{message.time.label}</time>}
          </div>
        )}
        {!!attachments.length && (
          <ul className={styles.files} aria-label="本条消息的附件">
            {attachments.map((attachment) => {
              const FileIcon = attachment.kind === 'table' ? Table2 : FileText;
              const content = <><FileIcon size={15} aria-hidden="true" /><span>{attachment.name}
                {attachment.selection && ` · ${attachment.selection.label}`}
                {attachment.availability === 'unavailable' && ' · 无法读取'}</span></>;
              return (
                <li key={attachment.id}>
                  {onOpenDetail && attachment.availability === 'available' ? (
                    <button type="button" className={styles.file} onClick={(event) =>
                      onOpenDetail({ kind: 'attachment', source, attachment }, event.currentTarget)}>{content}</button>
                  ) : <span className={styles.file}>{content}</span>}
                </li>
              );
            })}
          </ul>
        )}
        {(message.blocks.length > 0 || message.streaming) && (
          <div className={styles.messageText}>
            {message.blocks.map((block, index) => (
              <p key={index}>
                {block.map((part, partIndex) => {
                  if (part.kind === 'text') return part.emphasis
                    ? <strong key={partIndex}>{part.text}</strong>
                    : <span key={partIndex}>{part.text}</span>;
                  const citation = citations.find((item) => item.id === part.citationId);
                  if (!citation) return <span key={partIndex} className={styles.status}> 〔依据不可用〕</span>;
                  return onOpenDetail ? (
                    <button type="button" className={styles.citation} key={partIndex}
                      aria-label={`依据 ${citation.number} · ${citation.label}`}
                      onClick={(event) => onOpenDetail({ kind: 'citation', source, citation }, event.currentTarget)}>
                      {citation.number}
                    </button>
                  ) : <span className={styles.citation} key={partIndex} title={citation.label}>{citation.number}</span>;
                })}
              </p>
            ))}
            {message.streaming && <span className={styles.status} role="status">
              <OpcOrbitLoader size={18} decorative className="e4Loader" />正在回复…
            </span>}
          </div>
        )}
        {result && <ResultCard result={result} message={message} props={props} />}
        {safeActions && role !== 'system' && (
          <div className={styles.messageTools} aria-label="消息操作">
            {props.onCopy && text && <Tool icon={Copy} label="复制消息" onClick={() => props.onCopy?.(source, text)} />}
            {props.onToggleBookmark && (!desktopCompactActions || !isClientDraft) && (
              <Tool icon={Star} label={message.bookmarked ? '取消个人收藏' : '个人收藏'} pressed={!!message.bookmarked}
                onClick={() => props.onToggleBookmark?.(source, !message.bookmarked)} />
            )}
            {access.canWrite && props.onQuote && text && (
              <Tool icon={Quote} label="引用到输入框" onClick={() => props.onQuote?.(props.destination, { source, excerpt: quote })} />
            )}
            {access.canWrite && assistant && onAskEvidence && (
              <button type="button" className={styles.sourceLink} onClick={() => onAskEvidence(source.messageId)}>
                追问依据
              </button>
            )}
            {access.canWrite && assistant && onCreateBranch && (
              <button type="button" className={styles.sourceLink} onClick={(event) => {
                if (usesBranchSource(onCreateBranch, branchCallbackMode)) onCreateBranch(source, event.currentTarget);
                else onCreateBranch(source.messageId);
              }}>
                <GitBranch size={15} aria-hidden="true" /> 从此处分支
              </button>
            )}
            {access.canWrite && legacyBranch && (
              <details className={styles.messageMenu} onKeyDown={(event) => {
                if (event.key !== 'Escape' || !event.currentTarget.open) return;
                event.stopPropagation();
                event.currentTarget.open = false;
                event.currentTarget.querySelector('summary')?.focus();
              }}>
                <summary className={styles.tool} aria-label="更多消息操作" title="更多消息操作"><Ellipsis size={16} aria-hidden="true" /></summary>
                <div className={styles.popover}>
                  <button type="button" onClick={(event) => legacyBranch(source, event.currentTarget)}>
                    <GitBranch size={15} aria-hidden="true" /> 从这里创建分支
                  </button>
                </div>
              </details>
            )}
            {desktopCompactActions ? (
              persistedAssistant && (onOpenDetail || onOpenExecutionLog || onSplitMessageTask) && (
                <>
                  <span className={styles.separator} aria-hidden="true" />
                  {onOpenDetail && (
                    citations.length > 0 ? (
                      <button type="button" className={styles.sourceLink} onClick={(event) =>
                        onOpenDetail({ kind: 'sources', source }, event.currentTarget)}>
                        <BookOpen size={15} aria-hidden="true" /> {citations.length} 处依据 <ChevronRight size={12} aria-hidden="true" />
                      </button>
                    ) : (
                      <button type="button" className={styles.turnLink} onClick={(event) =>
                        onOpenDetail({ kind: 'sources', source }, event.currentTarget)}>
                        <BookOpen size={15} aria-hidden="true" /> 本轮详情 <ChevronRight size={12} aria-hidden="true" />
                      </button>
                    )
                  )}
                  {(onOpenExecutionLog || onOpenDetail) && (
                    <button type="button" className={styles.turnLink} onClick={(event) => {
                      if (onOpenExecutionLog) onOpenExecutionLog(message, event.currentTarget);
                      else onOpenDetail?.({ kind: 'turn', source }, event.currentTarget);
                    }}>
                      <Activity size={15} aria-hidden="true" /> 执行记录
                    </button>
                  )}
                  {onSplitMessageTask && (
                    <button type="button" className={styles.turnLink} onClick={(event) =>
                      onSplitMessageTask(message, event.currentTarget)}>
                      <ListChecks size={15} aria-hidden="true" /> 拆分任务
                    </button>
                  )}
                </>
              )
            ) : (
              assistant && onOpenDetail && (citations.length > 0 || source.runId || source.turnId) && (
                <>
                  <span className={styles.separator} aria-hidden="true" />
                  {citations.length > 0 ? (
                    <button type="button" className={styles.sourceLink} onClick={(event) =>
                      onOpenDetail({ kind: 'sources', source }, event.currentTarget)}>
                      <BookOpen size={15} aria-hidden="true" /> {citations.length} 处依据 <ChevronRight size={12} aria-hidden="true" />
                    </button>
                  ) : (
                    <button type="button" className={styles.turnLink} onClick={(event) =>
                      onOpenDetail({ kind: 'turn', source }, event.currentTarget)}>
                      <Activity size={15} aria-hidden="true" /> 本轮详情 <ChevronRight size={12} aria-hidden="true" />
                    </button>
                  )}
                </>
              )
            )}
          </div>
        )}
      </div>
    </article>
  );
}

type WorkspaceWithoutBranch = Omit<ChatWorkspaceProps, 'branchCallbackMode' | 'onCreateBranch'>;

interface PendingSuggestionPrompt {
  readonly scope: string;
  readonly suggestion: ChatSuggestion;
  readonly trigger: HTMLButtonElement | null;
}

export function ChatWorkspace(props: WorkspaceWithoutBranch & {
  readonly overlayTitleBar?: boolean;
  readonly branchCallbackMode?: 'source';
  readonly onCreateBranch?: ChatBranchFromSource;
}): ReactElement;
export function ChatWorkspace(props: ChatWorkspaceProps & { readonly overlayTitleBar?: boolean }): ReactElement;
export function ChatWorkspace(props: ChatWorkspaceProps & { readonly overlayTitleBar?: boolean }): ReactElement {
  const { access, bot, destination, thread, overlayTitleBar } = props;
  const scopeKey = chatDestinationKey(destination);
  const [pendingSuggestion, setPendingSuggestion] = useState<PendingSuggestionPrompt | null>(null);
  const activeGuard =
    pendingSuggestion && pendingSuggestion.scope === scopeKey && needsSuggestionOverwriteConfirmation(props.draftText)
      ? pendingSuggestion
      : null;

  const active = thread.status === 'ready' && bot.id === destination.botId &&
    matchesConversation(thread.ref, destination) ? thread : undefined;
  const messages = active ? [...new Map(active.messages.filter((message) =>
    matchesConversation(message.source, destination),
  ).map((message) => [message.source.messageId, message])).values()] : [];
  const newView = thread.status === 'new' && !destination.conversationId && bot.id === destination.botId;
  const channelPresentation = props.executionChannel
    ? describeExecutionChannel(props.executionChannel)
    : undefined;
  const hideTopChannelBanner = Boolean(
    props.suppressTopChannelBanner || (props.desktopCompactActions && props.composer),
  );

  function handleSuggestionClick(suggestion: ChatSuggestion, trigger: HTMLButtonElement) {
    if (!needsSuggestionOverwriteConfirmation(props.draftText)) {
      setPendingSuggestion(null);
      props.onFillSuggestion(destination, suggestion, 'replace');
      return;
    }
    setPendingSuggestion({ scope: scopeKey, suggestion, trigger });
  }

  function dismissSuggestionGuard() {
    const trigger = activeGuard?.trigger ?? null;
    setPendingSuggestion(null);
    trigger?.focus();
  }

  // The shared message Tool does not forward DOM attributes to its button.
  function headerTool(Icon: LucideIcon, label: string, action: ChatWorkspaceProps['onSearch']) {
    return action && (
      <button type="button" className={styles.tool} title={label} aria-label={label}
        data-tauri-drag-region={overlayTitleBar ? 'false' : undefined}
        onClick={(event) => action(destination, event.currentTarget)}>
        <Icon size={16} aria-hidden="true" />
      </button>
    );
  }

  return (
    <section className={styles.workspace} {...themeProps(props.theme)} aria-label="对话工作区">
      <header className={styles.header} data-tauri-drag-region={overlayTitleBar ? 'deep' : undefined}>
        <div className={styles.headerIdentity}>
          <h1 title={props.title}>{props.title}</h1>
          <span className={styles.separator} aria-hidden="true" />
          {props.onChooseBot ? (
            <button type="button" className={styles.picker} aria-label={`收件人 ${bot.label}`}
              data-tauri-drag-region={overlayTitleBar ? 'false' : undefined}
              onClick={(event) => props.onChooseBot?.(destination, event.currentTarget)}>
              <BotBadge bot={bot} size="small" /><span>{bot.label}</span><ChevronDown size={12} aria-hidden="true" />
            </button>
          ) : <span className={styles.picker}><BotBadge bot={bot} size="small" /><span>{bot.label}</span></span>}
          <span className={styles.space} title={destination.space.label}>{destination.space.label}</span>
        </div>
        <div className={styles.headerTools}>
          {props.sampleLabel && <span className={styles.sample}>{props.sampleLabel}</span>}
          {headerTool(Search, '搜索对话', props.onSearch)}
          {headerTool(PanelRight, '对话详情', props.onToggleDetails)}
          {headerTool(Ellipsis, '更多对话操作', props.onOpenConversationActions)}
        </div>
      </header>
      {props.capabilityNote && <p className={styles.boundary}>{props.capabilityNote}</p>}
      {channelPresentation && !hideTopChannelBanner && (
        <div
          className={`${styles.boundary} ${styles.channelSummary}`}
          data-testid="workspace-execution-channel"
          data-actual-channel={channelPresentation.actualChannel}
          data-configured-model={channelPresentation.configuredLabel}
        >
          <span
            className={
              channelPresentation.isSimulated
                ? `${styles.channelBadge} ${styles.channelBadgeSimulated}`
                : styles.channelBadge
            }
          >
            {channelPresentation.channelBadge}
          </span>
          <span>{channelPresentation.summaryText}</span>
        </div>
      )}
      {!props.composer && access.internalNotice && (
        <p className={styles.boundary} data-execution-mode="byos_internal_self_use">
          <ShieldCheck size={14} aria-hidden="true" />
          <span data-testid="byos-boundary-notice-text">{access.internalNotice}</span>
        </p>
      )}
      <div className={styles.stream} aria-busy={thread.status === 'loading' || undefined}>
        {newView ? (
          <div className={styles.welcome}>
            <BotBadge bot={bot} size="large" />
            <h2>{thread.heading ?? `想和${inlineBotName(bot.label)}一起查清什么？`}</h2>
            {thread.description && <p>{thread.description}</p>}
            <div className={styles.suggestions}>
              {thread.suggestions.map((suggestion) => {
                const Icon = suggestionIcons[suggestion.icon ?? 'document'];
                return (
                  <button
                    type="button"
                    className={styles.suggestion}
                    key={suggestion.id}
                    disabled={!access.canWrite}
                    onClick={(event) => handleSuggestionClick(suggestion, event.currentTarget)}
                  >
                    <Icon size={17} aria-hidden="true" /> {suggestion.label}
                  </button>
                );
              })}
            </div>
            {activeGuard && (
              <div
                className={styles.suggestionGuard}
                role="region"
                aria-label="快捷建议写入方式"
                data-testid="suggestion-draft-guard"
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    dismissSuggestionGuard();
                  }
                }}
              >
                <p>
                  当前输入区已有未发送草稿，选择如何处理快捷建议「{activeGuard.suggestion.label}」：
                </p>
                <div className={styles.suggestionGuardActions}>
                  <button
                    type="button"
                    className={styles.primary}
                    onClick={() => {
                      const chosen = activeGuard.suggestion;
                      setPendingSuggestion(null);
                      props.onFillSuggestion(destination, chosen, 'append');
                    }}
                  >
                    追加到草稿末尾
                  </button>
                  <button
                    type="button"
                    className={styles.outline}
                    onClick={() => {
                      const chosen = activeGuard.suggestion;
                      setPendingSuggestion(null);
                      props.onFillSuggestion(destination, chosen, 'replace');
                    }}
                  >
                    替换当前草稿
                  </button>
                  <button
                    type="button"
                    className={styles.outline}
                    onClick={dismissSuggestionGuard}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : active ? (
          <div className={styles.transcript}>
            {!!active.branches?.length && props.onSelectBranch && (
              <label className={styles.branches}><GitBranch size={15} aria-hidden="true" /> 分支
                <select value={active.selectedBranchId ?? ''} aria-label="对话分支"
                  onChange={(event) => {
                    const branch = active.branches?.find((item) => item.id === event.target.value && !item.disabled);
                    if (branch) props.onSelectBranch?.(active.ref, branch);
                  }}>
                  {!active.selectedBranchId && <option value="" disabled>选择分支</option>}
                  {active.branches.map((branch) => <option key={branch.id} value={branch.id} disabled={branch.disabled}>{branch.label}</option>)}
                </select>
              </label>
            )}
            {!messages.length && <p className={styles.empty} role="status">此对话暂无消息。</p>}
            {(() => {
              let userOrdinal = 0;
              let assistantOrdinal = 0;
              return messages.map((message, index) => {
                const turnIndex =
                  message.role === 'user'
                    ? (userOrdinal += 1)
                    : message.role === 'assistant'
                      ? (assistantOrdinal += 1)
                      : 0;
                const speaker =
                  message.role === 'assistant'
                    ? (message.senderName ?? bot.label)
                    : message.role === 'user'
                      ? (message.senderName ?? '你')
                      : (message.senderName ?? '系统');
                const accessibleName = messageAccessibleName(message.role, turnIndex, speaker);
                return (
                  <div className={styles.messageGroup} key={message.source.messageId}>
                    {message.day && message.day !== messages[index - 1]?.day && <div className={styles.day}>{message.day}</div>}
                    <MessageRow message={message} accessibleName={accessibleName} props={props} />
                  </div>
                );
              });
            })()}
          </div>
        ) : (
          <div className={styles.empty}>
            <p role="status">{thread.status === 'loading' ? '正在读取对话…' : thread.status === 'failed' ? thread.message : '当前对话不可读取。'}</p>
            {thread.status !== 'loading' && props.onRetryThread && (
              <button type="button" className={styles.outline} onClick={() => props.onRetryThread?.(destination)}>重新读取</button>
            )}
          </div>
        )}
      </div>
      {props.composer && <footer className={styles.footer}>{props.composer}</footer>}
    </section>
  );
}
