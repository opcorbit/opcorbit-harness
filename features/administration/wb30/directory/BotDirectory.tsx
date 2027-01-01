'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Ellipsis, MessageCirclePlus, PanelsTopLeft, Plus, Search, Settings } from 'lucide-react';
import { BotIcon, CollectionState, Dialog, Tabs } from './controls';
import { CreateBotDialog } from './CreateBotDialog';
import {
  botObjectKey,
  botRef,
  computeDirectoryCounts,
  failureText,
  formatBotStatusBadge,
  formatUnavailableReason,
  matchesReadback,
  nameExists,
  normalizeSearch,
  resolveBotDirectoryState,
} from './directory-utils';
import { useDirectoryMutation } from './useDirectoryMutation';
import type { BotDirectoryBot, BotDirectoryProps } from './types';
import styles from './directory.module.css';

const actionLabels = { copy: '复制 Bot', pause: '停用 Bot', resume: '恢复 Bot' };
type BotAction = { readonly kind: keyof typeof actionLabels; readonly bot: BotDirectoryBot };

function BotCard({
  bot, open, chat, settings, action, canCopy, canPause, canResume, locked,
}: {
  bot: BotDirectoryBot;
  open: () => void;
  chat?: () => void;
  settings?: () => void;
  action: (action: BotAction) => void;
  canCopy: boolean;
  canPause: boolean;
  canResume: boolean;
  locked: boolean;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const resolved = resolveBotDirectoryState(bot);
  const statusBadge = formatBotStatusBadge(resolved.lifecycle, resolved.runtime);
  const canChat = Boolean(chat && !locked);
  const showChatButton =
    resolved.lifecycle === 'active' ||
    resolved.lifecycle === 'paused' ||
    resolved.lifecycle === 'deactivated';
  const unavailableTitle = canChat
    ? undefined
    : locked
      ? '当前 Bot 操作正在核对结果，请稍候'
      : formatUnavailableReason(resolved.unavailableReason);
  const showUnavailableReason = Boolean(
    !canChat && !locked && unavailableTitle && (resolved.lifecycle === 'paused' || resolved.lifecycle === 'deactivated' || resolved.unavailableReason),
  );

  function select(kind: BotAction['kind']) {
    if (locked) return;
    trigger.current?.focus();
    if (menu.current) menu.current.open = false;
    action({ kind, bot });
  }

  return (
    <article
      className={styles.card}
      aria-label={bot.name}
      data-lifecycle={resolved.lifecycle}
      data-runtime={resolved.runtime ?? ''}
      data-can-start={String(canChat)}
    >
      <button className={styles.cardBody} type="button" aria-label={`查看 ${bot.name} 概览`} onClick={open}>
        <div className={styles.identity}>
          <BotIcon icon={bot.icon} />
          <span className={styles.identityText}>
            <strong>{bot.name}</strong>
            {(bot.scopeLabel || statusBadge) &&
              <span className={styles.scope}>{[bot.scopeLabel, statusBadge].filter(Boolean).join(' · ')}</span>}
          </span>
        </div>
        {bot.responsibility && <span className={styles.responsibility}>{bot.responsibility}</span>}
      </button>
      {(canCopy || canPause || canResume) &&
        <details ref={menu} className={styles.actions}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && event.currentTarget.open) {
              event.currentTarget.open = false;
              trigger.current?.focus();
            }
          }}>
          <summary ref={trigger} className={styles.iconButton} aria-label={`${bot.name}的更多操作`}>
            <Ellipsis size={18} aria-hidden />
          </summary>
          <div className={styles.actionList}>
            {canCopy && <button type="button" disabled={locked} onClick={() => select('copy')}>复制 Bot</button>}
            {canPause && <button type="button" disabled={locked} onClick={() => select('pause')}>停用</button>}
            {canResume && <button type="button" disabled={locked} onClick={() => select('resume')}>恢复</button>}
          </div>
        </details>}
      {showUnavailableReason && (
        <p className={styles.unavailableReason} data-unavailable-reason={resolved.unavailableReason ?? ''}>
          {unavailableTitle}
        </p>
      )}
      <div className={styles.cardFooter}>
        {showChatButton && <button className={styles.secondary} type="button"
          aria-label={`与 ${bot.name} 新建对话`} title={unavailableTitle}
          onClick={canChat ? chat : undefined} disabled={!canChat}><MessageCirclePlus size={15} aria-hidden />新建对话</button>}
        {settings && <button className={styles.textButton} type="button" aria-label={`${bot.name} 设置`}
          disabled={locked} onClick={settings}><Settings size={14} aria-hidden />设置</button>}
      </div>
    </article>
  );
}

function ActionDialog({ action, bots, handlers, close, confirmed, onPendingChange }: {
  action: BotAction;
  bots: readonly BotDirectoryBot[];
  handlers: Pick<BotDirectoryProps, 'onCopy' | 'onPause' | 'onResume'>;
  close: () => void;
  confirmed: (message: string) => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const { kind, bot } = action;
  const [name, setName] = useState('');
  const mutation = useDirectoryMutation<BotDirectoryBot>();
  const duplicate = kind === 'copy' && nameExists(bots, name);
  const actionLabel = actionLabels[kind];
  const dismiss = () => { if (!mutation.isPending()) close(); };

  useEffect(() => {
    onPendingChange(mutation.pending);
    return () => onPendingChange(false);
  }, [mutation.pending, onPendingChange]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const reference = botRef(bot);
    if (kind === 'copy' && handlers.onCopy && name.trim() && !duplicate) {
      const perform = handlers.onCopy;
      const input = { ...reference, targetProjectId: bot.projectId, name: name.trim(), inheritance: 'structure_only' } as const;
      void mutation.submit(input, actionLabel, (operationId) => perform({ ...input, operationId }),
        (value) => value.botId !== bot.botId && matchesReadback(value, bot.projectId, input.name),
        (value) => confirmed(`已复制为「${value.name}」的配置草稿。`));
    }
    if (kind === 'pause' && handlers.onPause) {
      const perform = handlers.onPause;
      void mutation.submit(reference, actionLabel, (operationId) => perform({ ...reference, operationId }),
        (value) => value.botId === bot.botId && value.projectId === bot.projectId &&
          resolveBotDirectoryState(value).lifecycle === 'paused',
        (value) => confirmed(`「${value.name}」已停用，可在已停用列表中恢复。`));
    }
    if (kind === 'resume' && handlers.onResume) {
      const perform = handlers.onResume;
      const input = { ...reference, authorizationConfirmed: true } as const;
      void mutation.submit(input, actionLabel, (operationId) => perform({ ...input, operationId }),
        (value) => value.botId === bot.botId && value.projectId === bot.projectId &&
          resolveBotDirectoryState(value).lifecycle === 'active',
        (value) => confirmed(`「${value.name}」已恢复。`));
    }
  }

  const notes = {
    copy: '仅复制配置结构。新 Bot 需要重新授权，凭据、委派、历史和访问许可均不会复制。',
    pause: '停用将撤销当前委派，并阻止此 Bot 发起新工作。你可以之后显式恢复。',
    resume: '确认恢复后可发起新工作。旧委派不会继续运行。',
  };
  return (
    <Dialog title={actionLabel} close={dismiss} busy={mutation.pending}>
      <form onSubmit={submit}>
        <p className={styles.note}>「{bot.name}」 · {notes[kind]}</p>
        {kind === 'copy' && <div className={styles.fields}><label>新 Bot 名称
          <input required maxLength={120} value={name} disabled={mutation.pending || mutation.uncertain}
            onChange={(event) => {
              setName(event.currentTarget.value);
              mutation.clearError();
            }} />
        </label></div>}
        {duplicate && <p role="alert" className={styles.error}>{failureText('duplicate_name', actionLabel)}</p>}
        {mutation.error && <p role="alert" className={styles.error}>{mutation.error}</p>}
        <div className={styles.dialogFooter}>
          <div className={styles.footerButtons}>
            <button className={styles.secondary} type="button" onClick={dismiss} disabled={mutation.pending}>取消</button>
            <button className={styles.primary} type="submit" disabled={mutation.pending || mutation.uncertain ||
              (kind === 'copy' && (!name.trim() || duplicate))}>
              {mutation.pending ? '正在核对结果…' : kind === 'copy' ? '复制为草稿' : `确认${kind === 'pause' ? '停用' : '恢复'}`}
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

export function BotDirectory(props: BotDirectoryProps & { readonly overlayTitleBar?: boolean }) {
  return <Directory key={props.accessKey} {...props} />;
}

function Directory(props: Parameters<typeof BotDirectory>[0]) {
  const id = useId();
  const search = useRef<HTMLInputElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const [action, setAction] = useState<BotAction>();
  const [pendingBotKey, setPendingBotKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const { access, availability, bots, templates, view, createRequest, onViewChange, onRequestCreate } = props;
  const botItems = access !== 'forbidden' && bots.state === 'ready' ? bots.items : [];
  const canManage = access === 'manage' && bots.state === 'ready';
  const canCreate = canManage && Boolean(props.onSave);
  const query = normalizeSearch(view.query);
  const matches = (name: string, description: string) =>
    normalizeSearch(name).includes(query) || normalizeSearch(description).includes(query);
  const disabledTab = view.tab === 'disabled';
  const templatesTab = view.tab === 'templates';
  const counts = props.counts ?? computeDirectoryCounts(botItems);
  const enabledCount = counts.active;
  const unavailableActiveCount = Math.max(0, counts.active - counts.startable);
  const unknownCount = counts.unknown;
  const visibleBots = botItems.filter((bot) => {
    const lifecycle = resolveBotDirectoryState(bot).lifecycle;
    const inTab = disabledTab
      ? lifecycle === 'paused' || lifecycle === 'deactivated'
      : lifecycle === 'active' || lifecycle === 'draft' || lifecycle === 'unknown';
    return inTab && matches(bot.name, bot.responsibility);
  });
  const visibleTemplates = templates.state === 'ready' ? templates.items.filter((item) => matches(item.name, item.summary)) : [];
  const tabs = [
    { id: 'enabled', label: '已启用', count: bots.state === 'ready' ? enabledCount : undefined },
    { id: 'templates', label: '模板库' }, { id: 'disabled', label: '已停用' },
  ] as const;
  const currentActionBot = action && botItems.find((bot) => bot.botId === action.bot.botId && bot.projectId === action.bot.projectId);
  const currentActionState = currentActionBot ? resolveBotDirectoryState(currentActionBot) : undefined;
  const showAction = action && canManage && currentActionBot && currentActionState && (
    action.kind === 'copy' ? currentActionState.canCopy && props.onCopy :
    action.kind === 'pause' ? currentActionState.canPause && currentActionState.lifecycle === 'active' && props.onPause :
    currentActionState.canResume && currentActionState.lifecycle === 'paused' && props.onResume
  );

  function closeAction(message?: string) {
    setPendingBotKey(null);
    setAction(undefined);
    if (message) {
      setFeedback(message);
      requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body) search.current?.focus();
      });
    }
  }

  const f4SummaryParts: string[] = [];
  if (!disabledTab && !templatesTab && bots.state === 'ready') {
    if (unavailableActiveCount > 0 && access === 'manage') {
      f4SummaryParts.push(`可发起 ${counts.startable} · 运行态暂不可用 ${unavailableActiveCount}`);
    }
    if (unknownCount > 0) {
      f4SummaryParts.push(`状态待核 ${unknownCount}`);
    }
  }

  const filteredEmpty = query ? '没有符合当前搜索的结果。' : undefined;
  return (
    <section className={styles.root} aria-label="全部 Bot">
      <header className={styles.pageHeader} data-tauri-drag-region={props.overlayTitleBar ? 'deep' : undefined}>
        <span>全部 Bot</span>
        {(props.catalogNotice || availability === 'prototype') && <span className={styles.badge}>
          {availability === 'prototype' ? `原型 · ${props.catalogNotice ?? '模拟回读'}` : props.catalogNotice}
        </span>}
      </header>
      {props.internalSelfUseNotice && <p className={styles.notice}>{props.internalSelfUseNotice}</p>}
      <div className={styles.main}>
        <div className={styles.toolbar}>
          <h1>我的 Bot</h1>
          {access !== 'forbidden' && <div className={styles.toolbarControls}>
            <label className={styles.search}>
              <Search size={16} aria-hidden />
              <input ref={search} type="search" aria-label="搜索名称或职责" placeholder="搜索名称或职责"
                data-tauri-drag-region={props.overlayTitleBar ? 'false' : undefined}
                value={view.query} onChange={(event) => onViewChange({ ...view, query: event.currentTarget.value })} />
            </label>
            <button ref={createButton} className={styles.primary} type="button" disabled={!canCreate}
              data-tauri-drag-region={props.overlayTitleBar ? 'false' : undefined}
              onClick={() => onRequestCreate({ mode: 'description' })}><Plus size={16} aria-hidden />新建 Bot</button>
          </div>}
        </div>
        {access === 'forbidden' ? <p className={styles.empty} role="alert">授权不足，无法查看 Bot 目录。</p> : (
          <>
            {(access === 'read-only' || !props.onSave) && <p className={styles.note}>
              {access === 'read-only' ? '当前为只读权限。' : '部分接入 · 新建暂不可用。'}
            </p>}
            <Tabs id={id} label="Bot 目录" value={view.tab} tabs={tabs} change={(tab) => onViewChange({ ...view, tab })} />
            <div className={styles.results} id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${view.tab}`}>
              {feedback && <p className={styles.feedback} role="status">{feedback}</p>}
              {f4SummaryParts.length > 0 && (
                <p className={styles.note} data-f4-summary="true">{f4SummaryParts.join(' · ')}</p>
              )}
              {templatesTab ? (
                templates.state !== 'ready' ? <CollectionState collection={templates} retry={props.onRetryTemplates} /> :
                visibleTemplates.length === 0 ? <p className={styles.empty}>{filteredEmpty ?? '暂无可用模板。'}</p> : (
                  <div className={styles.grid}>
                    {visibleTemplates.map((item) => <article className={styles.card} key={item.id}>
                      <div className={styles.templateBody}>
                        <div className={styles.identity}><BotIcon icon={item.icon} /><strong>{item.name}</strong></div>
                        <p className={styles.responsibility}>{item.summary}</p>
                      </div>
                      <div className={styles.cardFooter}>
                        <button className={styles.secondary} type="button" disabled={!canCreate}
                          onClick={() => onRequestCreate({ mode: 'template', templateId: item.id })}>从此模板创建</button>
                      </div>
                    </article>)}
                  </div>
                )
              ) : bots.state !== 'ready' ? <CollectionState collection={bots} retry={props.onRetryBots} /> : (
                <>
                  {visibleBots.length === 0 && <p className={styles.empty}>{filteredEmpty ??
                    (disabledTab ? '暂无已停用的 Bot。' : '暂无 Bot，可以新建或从模板添加。')}</p>}
                  <div className={styles.grid}>
                    {visibleBots.map((bot) => {
                      const resolved = resolveBotDirectoryState(bot);
                      const key = botObjectKey(bot);
                      const locked = pendingBotKey !== null && pendingBotKey === key;
                      return (
                        <BotCard
                          key={key}
                          bot={bot}
                          locked={locked}
                          open={() => props.onOpenBot(botRef(bot))}
                          chat={access === 'manage' && resolved.canStart && props.onStartConversation
                            ? () => props.onStartConversation?.(botRef(bot))
                            : undefined}
                          settings={canManage && resolved.canEdit && props.onOpenSettings
                            ? () => props.onOpenSettings?.(botRef(bot))
                            : undefined}
                          action={(value) => {
                            if (pendingBotKey !== null) return;
                            setFeedback('');
                            setAction(value);
                          }}
                          canCopy={Boolean(canManage && resolved.canCopy && props.onCopy)}
                          canPause={Boolean(canManage && resolved.canPause && resolved.lifecycle === 'active' && props.onPause)}
                          canResume={Boolean(canManage && resolved.canResume && resolved.lifecycle === 'paused' && props.onResume)}
                        />
                      );
                    })}
                    {!disabledTab && !query && <button type="button" className={styles.templateShortcut}
                      onClick={() => onViewChange({ ...view, tab: 'templates' })}>
                      <span className={styles.shortcutIcon}><PanelsTopLeft size={22} aria-hidden /></span>
                      <strong>从模板添加</strong><span>浏览适合你工作的 Bot 模板</span>
                    </button>}
                  </div>
                </>
              )}
            </div>
          </>
        )}
      </div>
      {canCreate && createRequest && props.onSave && (
        <CreateBotDialog key={createRequest.id} request={createRequest} bots={botItems} templates={templates}
          drafting={props.drafting} onSave={props.onSave} retryTemplates={props.onRetryTemplates}
          close={() => props.onDismissCreate(createRequest.id)}
          saved={(bot) => {
            setFeedback(`「${bot.name}」的配置草稿已保存。`);
            onViewChange({ ...view, tab: 'enabled', query: '' });
            props.onDismissCreate(createRequest.id);
            requestAnimationFrame(() => {
              if (document.activeElement === document.body) createButton.current?.focus();
            });
          }} />
      )}
      {showAction && action && (
        <ActionDialog
          action={action}
          bots={botItems}
          handlers={props}
          close={() => closeAction()}
          confirmed={closeAction}
          onPendingChange={(pending) => setPendingBotKey(pending ? botObjectKey(action.bot) : null)}
        />
      )}
    </section>
  );
}
