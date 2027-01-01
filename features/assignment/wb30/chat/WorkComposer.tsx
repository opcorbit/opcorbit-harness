'use client';

import { OpcOrbitLoader } from '../../../../src/ui/harness/OpcOrbitBrand';
import {
  ArrowUp, AtSign, ChevronDown, Folder, Layers, Paperclip, Plus, Quote, ShieldCheck, Slash, UserRound, X,
} from 'lucide-react';
import { useId, useRef, useSyncExternalStore, type KeyboardEvent } from 'react';
import { chatDestinationKey, describeExecutionChannel } from './submission';
import type { WorkComposerProps } from './types';
import { BotBadge, themeProps, Tool } from './visuals';
import styles from './chat.module.css';

export function WorkComposer({
  access, bot, destination, draft, gate, modelLabel, executionChannel, theme, inputRef, placeholder,
  maxLength = 3500, quotesSupported = false, suppressPartialNotices = false, onDraftTextChange, onSubmit, onChooseBot,
  onChooseSpace, onChooseModel, onOpenContext, onOpenCommands, onPickAttachments,
  onEditSelection, onRemoveAttachment, onRemoveQuote, onCheckSubmission,
}: WorkComposerProps & { readonly suppressPartialNotices?: boolean }) {
  const noticeId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const botButton = useRef<HTMLButtonElement>(null);
  const commandsButton = useRef<HTMLButtonElement>(null);
  const scope = chatDestinationKey(destination);
  const composing = useRef<string | null>(null);
  const state = useSyncExternalStore(gate.subscribe, () => gate.snapshot(destination), () => gate.snapshot(destination));
  const sending = state.status === 'pending';
  const isCurrent = state.status !== 'idle' && state.draftRevision === draft.revision;
  const unavailable = !onPickAttachments;
  const invalidAttachments = draft.attachments.some((item) => item.status !== 'ready');
  const unsupportedQuote = !quotesSupported && draft.quotes.length > 0;
  const canSend = access.canWrite && bot.id === destination.botId && !!onSubmit && !!draft.text.trim() &&
    draft.text.length <= maxLength && !sending && state.status !== 'unconfirmed' &&
    !(state.status === 'confirmed' && isCurrent) && !invalidAttachments &&
    !(unavailable && draft.attachments.length) && !unsupportedQuote;
  const channelPresentation = executionChannel
    ? describeExecutionChannel(executionChannel, modelLabel)
    : undefined;
  const effectivePickerLabel = channelPresentation ? channelPresentation.pickerLabel : modelLabel;
  const effectivePickerAriaLabel = channelPresentation
    ? channelPresentation.pickerAriaLabel
    : `模型 ${modelLabel}`;

  function submit() {
    if (canSend && composing.current !== scope && onSubmit) void gate.submit(destination, draft, onSubmit);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (composing.current === scope || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      if (!event.repeat) submit();
      return;
    }
    if (!draft.text && event.key === '@' && onChooseBot && botButton.current) {
      event.preventDefault();
      onChooseBot(destination, botButton.current);
    }
    if (!draft.text && event.key === '/' && onOpenCommands && commandsButton.current) {
      event.preventDefault();
      onOpenCommands(destination, commandsButton.current);
    }
  }

  const SpaceIcon = destination.space.kind === 'project' ? Folder : UserRound;
  return (
    <div className={styles.composerRoot} {...themeProps(theme)}>
      <form
        className={styles.composer} aria-label="消息输入"
        onSubmit={(event) => { event.preventDefault(); submit(); }}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          if (access.canWrite) onPickAttachments?.(destination, Array.from(event.dataTransfer.files));
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault();
        }}
      >
        {(draft.attachments.length > 0 || draft.quotes.length > 0) && (
          <ul className={styles.draftItems} aria-label="草稿引用和附件">
            {draft.quotes.map((quote) => (
              <li key={JSON.stringify(quote.source)} className={styles.chip}>
                <Quote size={14} aria-hidden="true" />
                <span className={styles.chipText}>引用 · {quote.excerpt}</span>
                {access.canWrite && onRemoveQuote && (
                  <Tool icon={X} label={`移除引用 ${quote.excerpt}`} onClick={() => onRemoveQuote(destination, quote.source)} />
                )}
              </li>
            ))}
            {draft.attachments.map((item) => (
              <li key={item.id} className={styles.chip}>
                <Paperclip size={14} aria-hidden="true" />
                <span className={styles.chipText}>
                  {item.name}{item.selection && ` · ${item.selection.label}`}
                  {item.status === 'pending' && ' · 附件准备中'}
                  {item.status === 'failed' && ` · ${item.error ?? '附件不可用'}`}
                </span>
                {access.canWrite && onEditSelection && (
                  <button type="button" className={styles.textButton} aria-label={`编辑 ${item.name} 的选区`}
                    onClick={(event) => onEditSelection(destination, item, event.currentTarget)}>选区</button>
                )}
                {access.canWrite && onRemoveAttachment && (
                  <Tool icon={X} label={`移除附件 ${item.name}`} onClick={() => onRemoveAttachment(destination, item.id)} />
                )}
              </li>
            ))}
          </ul>
        )}
        <textarea
          key={scope}
          ref={inputRef}
          className={styles.input}
          aria-label="消息"
          aria-describedby={noticeId}
          placeholder={placeholder ?? `给${bot.label}发消息，或输入 / 选择指令…`}
          rows={1}
          maxLength={maxLength}
          value={draft.text}
          readOnly={!access.canWrite}
          onChange={(event) => onDraftTextChange(destination, event.target.value)}
          onCompositionStart={() => { composing.current = scope; }}
          onCompositionEnd={() => { composing.current = null; }}
          onBlur={() => { composing.current = null; }}
          onKeyDown={handleKeyDown}
        />
        <div className={styles.composerTools}>
          <div className={styles.inputTools}>
            <input
              key={scope} ref={fileInput} type="file" multiple hidden
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = '';
                if (files.length && access.canWrite) onPickAttachments?.(destination, files);
              }}
            />
            <button type="button" className={styles.tool} disabled={unavailable || !access.canWrite}
              aria-label="添加附件" title={unavailable ? (suppressPartialNotices ? '当前通道暂不支持附件' : '当前通道不支持传输附件') : '添加附件'}
              onClick={() => fileInput.current?.click()}><Plus size={17} aria-hidden="true" /></button>
            {onChooseBot && <Tool icon={AtSign} label="选择收件人" onClick={(trigger) => onChooseBot(destination, trigger)} />}
            {onOpenCommands && (
              <button type="button" ref={commandsButton} className={styles.tool} aria-label="快捷指令" title="快捷指令"
                onClick={(event) => onOpenCommands(destination, event.currentTarget)}><Slash size={16} aria-hidden="true" /></button>
            )}
            <span className={styles.separator} aria-hidden="true" />
          </div>
          <div className={styles.routeTools}>
            {onChooseBot ? (
              <button type="button" ref={botButton} className={`${styles.picker} ${styles.recipientPicker}`}
                aria-label={`收件人 ${bot.label}`} title={bot.label}
                onClick={(event) => onChooseBot(destination, event.currentTarget)}>
                <BotBadge bot={bot} size="small" /><span>{bot.label}</span><ChevronDown size={12} aria-hidden="true" />
              </button>
            ) : <span className={`${styles.picker} ${styles.recipientPicker}`} title={bot.label}><BotBadge bot={bot} size="small" /><span>{bot.label}</span></span>}
            {onChooseSpace ? (
              <button type="button" className={`${styles.picker} ${styles.spacePicker}`}
                aria-label={`空间 ${destination.space.label}`} title={destination.space.label}
                onClick={(event) => onChooseSpace(destination, event.currentTarget)}>
                <SpaceIcon size={14} aria-hidden="true" /><span>{destination.space.label}</span><ChevronDown size={12} aria-hidden="true" />
              </button>
            ) : <span className={`${styles.picker} ${styles.spacePicker}`} title={destination.space.label}><SpaceIcon size={14} aria-hidden="true" /><span>{destination.space.label}</span></span>}
          </div>
          <div className={styles.deliveryTools}>
            {onOpenContext && (
              <button type="button" className={`${styles.picker} ${styles.contextPicker}`} title="本轮上下文"
                onClick={(event) => onOpenContext(destination, draft, event.currentTarget)}>
                <Layers size={15} aria-hidden="true" /><span>上下文</span><ChevronDown size={12} aria-hidden="true" />
              </button>
            )}
            <span className={styles.separator} aria-hidden="true" />
            {onChooseModel ? (
              <button
                type="button"
                className={styles.picker}
                aria-label={effectivePickerAriaLabel}
                title={channelPresentation ? channelPresentation.summaryText : modelLabel}
                data-actual-channel={channelPresentation?.actualChannel}
                onClick={(event) => onChooseModel(destination, event.currentTarget)}
              >
                <span>{effectivePickerLabel}</span><ChevronDown size={12} aria-hidden="true" />
              </button>
            ) : (
              <span
                className={styles.picker}
                title={channelPresentation ? channelPresentation.summaryText : modelLabel}
                data-actual-channel={channelPresentation?.actualChannel}
              >
                <span>{effectivePickerLabel}</span>
              </span>
            )}
            <button type="submit" className={styles.send} disabled={!canSend} aria-label={sending ? '发送中' : '发送'}
              title={sending ? '发送中' : '发送'}>
              {sending && access.canWrite && !invalidAttachments
                ? <OpcOrbitLoader size={16} decorative className="e4Loader" />
                : <ArrowUp size={19} aria-hidden="true" />}
            </button>
          </div>
        </div>
      </form>
      <div className={styles.composerNotices} id={noticeId}>
        {channelPresentation && (!suppressPartialNotices || channelPresentation.isSimulated) && (
          <div
            className={`${styles.notice} ${styles.channelSummary}`}
            data-testid="composer-execution-channel"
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
        {access.internalNotice && (
          <div className={styles.notice} data-execution-mode="byos_internal_self_use">
            <ShieldCheck size={14} aria-hidden="true" />
            <span data-testid="byos-boundary-notice-text">{access.internalNotice}</span>
          </div>
        )}
        {!access.canWrite && <div className={styles.notice}>{access.reason ?? '当前角色仅可查看对话。'}</div>}
        {access.canWrite && !onSubmit && (
          <div className={styles.notice}>
            {suppressPartialNotices ? '当前通道暂未开通消息发送。' : '部分接入 · 当前通道未接入消息发送。'}
          </div>
        )}
        {access.canWrite && unavailable && !suppressPartialNotices && (
          <div className={styles.notice}>部分接入 · 当前通道不支持传输附件。</div>
        )}
        {unsupportedQuote && <div className={styles.notice}>当前通道无法传送结构化引用。移除引用后可发送文字。</div>}
        {sending && (
          <div role="status" className={styles.notice} data-operation-id={state.operationId}>
            正在等候原对话的发送结果…
          </div>
        )}
        {((isCurrent && (state.status === 'rejected' || state.status === 'cancelled')) || state.status === 'unconfirmed') && (
          <div className={styles.notice} data-operation-id={state.operationId}>
            <span
              role={state.status === 'rejected' || state.status === 'unconfirmed' ? 'alert' : 'status'}
              aria-label={state.status === 'rejected' || state.status === 'unconfirmed' ? state.message : undefined}
            >{state.message}</span>
            {state.status === 'unconfirmed' && onCheckSubmission && (
              <button
                type="button"
                className={styles.textButton}
                onClick={() =>
                  onCheckSubmission(destination, {
                    operationId: state.operationId,
                    draftRevision: state.draftRevision,
                  })
                }
              >
                检查对话记录
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
