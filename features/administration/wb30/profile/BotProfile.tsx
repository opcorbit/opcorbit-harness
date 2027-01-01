'use client';

import {
  ArrowLeft, BookOpen, Bot, ChevronRight, CodeXml, Megaphone, MessageCirclePlus, PanelsTopLeft, Sparkles, Wrench, type LucideIcon,
} from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { AccessPanel } from './AccessPanel';
import { KnowledgePanel } from './KnowledgePanel';
import { ModelPanel } from './ModelPanel';
import { Overview } from './Overview';
import { RolePanel } from './RolePanel';
import { useProfileWrite, type SettingsDrafts, type SettingsEditor } from './state';
import type { BotProfileProps, BotProfileTab, ProfileBot, ProfileBotIcon, ProfileLeaveGuard, ProfileSave, ProfileWriteResult } from './types';
import { Badge, Modal, partialAccessDetail, Read } from './ui';
import styles from './profile.module.css';

const tabs: readonly { id: BotProfileTab; label: string }[] = [
  { id: 'overview', label: '概览' },
  { id: 'role', label: '角色与指令' },
  { id: 'model', label: '模型与用量' },
  { id: 'knowledge', label: '知识与记忆' },
  { id: 'access', label: '技能与权限' },
];

const botIcons = {
  researcher: BookOpen, book: BookOpen,
  engineer: CodeXml, code: CodeXml,
  chief: Sparkles, sparkles: Sparkles,
  assistant: Bot, bot: Bot,
  panel: PanelsTopLeft,
  megaphone: Megaphone, release: Megaphone,
  wrench: Wrench,
} satisfies Record<ProfileBotIcon, LucideIcon>;

type DraftState = { [Key in keyof SettingsDrafts]?: { value: SettingsDrafts[Key]; revision: string } };

type BotProfileHostProps = BotProfileProps & {
  readonly desktopCopyMode?: boolean;
  readonly overlayTitleBar?: boolean;
};

export function BotProfile(props: BotProfileHostProps) {
  if (props.bot.status === 'ready' && props.bot.value) {
    const bot = props.bot.value;
    return <ProfilePage key={JSON.stringify([props.contextId, bot.botId])} host={props} bot={bot} />;
  }
  return (
    <div className={styles.root}>
      <Read data={props.bot} retry={props.onRetry && (() => props.onRetry?.({ tab: props.tab }))}
        render={() => <p className={styles.state}>暂无可查看的 Bot。</p>} />
    </div>
  );
}

function ProfilePage({ host, bot }: { host: BotProfileHostProps; bot: ProfileBot }) {
  const [drafts, setDrafts] = useState<DraftState>({});
  const [leave, setLeave] = useState<{ proceed: () => void }>();
  const [leaveBlocked, setLeaveBlocked] = useState(false);
  const dirty = !!(drafts.role || drafts.model || drafts.access);
  const write = useProfileWrite(host.mode);
  const id = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const leaveGuard = useRef<ProfileLeaveGuard>(() => {});
  const tab = host.tab;

  function requestLeave(proceed: () => void) {
    if (write.locked()) {
      setLeaveBlocked(true);
    } else if (dirty) {
      setLeave({ proceed });
    } else {
      write.clear();
      proceed();
    }
  }

  useLayoutEffect(() => { leaveGuard.current = requestLeave; });
  useLayoutEffect(() => {
    if (!write.busy) setLeaveBlocked(false);
  }, [write.busy]);
  useLayoutEffect(() => host.registerLeaveGuard?.((proceed) => leaveGuard.current(proceed)), [host.registerLeaveGuard]);
  useLayoutEffect(() => {
    if (!dirty && !write.busy) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, write.busy]);

  function go(next: BotProfileTab) {
    if (tab !== next) requestLeave(() => host.onTabChange(next));
  }

  function onTabKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const last = tabs.length - 1;
    let next: number;
    switch (event.key) {
      case 'ArrowRight': next = index === last ? 0 : index + 1; break;
      case 'ArrowLeft': next = index === 0 ? last : index - 1; break;
      case 'Home': next = 0; break;
      case 'End': next = last; break;
      default: return;
    }
    event.preventDefault();
    tabRefs.current[next]?.focus();
  }

  function editor<Key extends keyof SettingsDrafts>(
    key: Key,
    save: ((data: ProfileSave<SettingsDrafts[Key]>) => Promise<ProfileWriteResult>) | undefined,
  ): SettingsEditor<SettingsDrafts[Key]> {
    const draft = drafts[key];
    const clear = () => setDrafts((current) => ({ ...current, [key]: undefined }));
    return {
      value: draft?.value,
      expectedRevision: draft?.revision,
      busy: write.busy,
      stage: (value, revision) => {
        if (host.readOnly || !save || write.locked()) return;
        setDrafts((current) => ({ ...current, [key]: { value, revision: current[key]?.revision ?? revision } }));
      },
      cancel: () => {
        if (write.locked()) return;
        clear();
        write.clear();
      },
      save: () => {
        if (host.readOnly || !save || !draft) return;
        write.run(() => save({ botId: bot.botId, expectedRevision: draft.revision, draft: draft.value }), clear);
      },
    };
  }

  const back = host.onBack;
  const retry = host.onRetry ? () => host.onRetry?.({ botId: bot.botId, tab }) : undefined;
  const limitation = partialAccessDetail(host.limitations?.[tab]);
  const projection = { role: host.role, model: host.model, access: host.access, knowledge: host.knowledge };
  const data = tab === 'overview' ? undefined : projection[tab];
  const hasUnavailableCard = tab !== 'overview' && (!data || data.status === 'unavailable');
  const settingsRead = { retry, limitation, unavailableTitle: tabs.find(({ id: key }) => key === tab)?.label };
  const AvatarIcon = bot.icon && Object.hasOwn(botIcons, bot.icon) ? botIcons[bot.icon] : BookOpen;
  const canStartConversation = bot.status === 'enabled' && !host.readOnly && !bot.unavailableReason;
  const startDisabledReason = canStartConversation
    ? undefined
    : host.readOnly
      ? '当前为只读权限，不可发起新对话'
      : bot.unavailableReason ||
        (bot.status === 'disabled'
          ? '该 Bot 已停用，需恢复启用后才能发起对话'
          : '当前 Bot 暂不可发起新对话');
  return (
    <div className={styles.root}>
      <header className={styles.topbar} data-tauri-drag-region={host.overlayTitleBar ? 'deep' : undefined}>
        <div className={styles.breadcrumb}>
          {back
            ? <button className={styles.textButton} data-tauri-drag-region={host.overlayTitleBar ? 'false' : undefined}
                onClick={() => requestLeave(back)}><ArrowLeft size={16} />全部 Bot</button>
            : <span>全部 Bot</span>}
          <ChevronRight size={14} aria-hidden="true" />
          <strong>{bot.name}</strong>
        </div>
        {host.mode === 'prototype' && <Badge>原型 · 示例数据</Badge>}
        {host.readOnly && <Badge>只读</Badge>}
      </header>
      <div className={styles.content}>
        <div className={styles.identity}>
          <span className={styles.avatar} data-tone={bot.tone} aria-hidden="true"><AvatarIcon size={36} /></span>
          <div className={styles.identityText}>
            <div className={styles.title}>
              <h2>{bot.name}</h2>
              {bot.status && <Badge tone={bot.status === 'enabled' ? 'green' : 'muted'}>
                {bot.status === 'enabled' ? '已启用' : '已停用'}
              </Badge>}
            </div>
            {bot.description && <p>{bot.description}</p>}
          </div>
          {host.onNewConversation && (
            <div className={styles.identityAction}>
              <button
                type="button"
                className={styles.primary}
                disabled={!canStartConversation}
                title={startDisabledReason}
                aria-describedby={startDisabledReason ? `${id}-start-reason` : undefined}
                onClick={canStartConversation ? () => requestLeave(() => host.onNewConversation?.({ botId: bot.botId })) : undefined}
              >
                <MessageCirclePlus size={16} aria-hidden="true" />新建对话
              </button>
              {startDisabledReason && (
                <p id={`${id}-start-reason`} className={styles.unavailableReason} data-unavailable-reason="true">
                  {startDisabledReason}
                </p>
              )}
            </div>
          )}
        </div>
        <div className={styles.tabs} role="tablist" aria-label="Bot 资料与设置">
          {tabs.map(({ id: key, label }, index) => (
            <button key={key} role="tab" id={`${id}-tab-${key}`} aria-controls={`${id}-panel`}
              aria-selected={key === tab} tabIndex={key === tab ? 0 : -1}
              ref={(element) => { tabRefs.current[index] = element; }}
              onKeyDown={(event) => onTabKey(event, index)} onClick={() => go(key)}>{label}</button>
          ))}
        </div>
        <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${tab}`} tabIndex={0} className={styles.panel}>
          {limitation && !hasUnavailableCard && (
            <p className={styles.note}>{host.desktopCopyMode ? limitation : `部分接入 · ${limitation}`}</p>
          )}
          {leaveBlocked && write.busy && <p className={styles.note} role="status">正在确认保存结果，请稍后切换。</p>}
          {write.message && <p className={write.message.error ? styles.error : styles.note}
            role={write.message.error ? 'alert' : 'status'}>{write.message.text}</p>}
          {tab === 'overview' && <Read data={host.overview} retry={retry} render={(data) =>
            <Overview bot={bot} data={data} host={host} go={go} leave={requestLeave} />} />}
          {tab === 'role' && <Read data={host.role} {...settingsRead} render={(data) =>
            <RolePanel bot={bot} data={data} editor={editor('role', host.onSaveRole)}
              editable={!host.readOnly && !!host.onSaveRole} onTrial={host.readOnly ? undefined : host.onTrial} />} />}
          {tab === 'model' && <Read data={host.model} {...settingsRead} render={(data) =>
            <ModelPanel botId={bot.botId} data={data} editor={editor('model', host.onSaveModel)}
              editable={!host.readOnly && !!host.onSaveModel} />} />}
          {tab === 'access' && <Read data={host.access} {...settingsRead} render={(data) =>
            <AccessPanel botId={bot.botId} data={data} host={host} leave={requestLeave} editor={editor('access', host.onSaveAccess)}
              editable={!host.readOnly && !!host.onSaveAccess} />} />}
          {tab === 'knowledge' && <Read data={host.knowledge} {...settingsRead} render={(data) =>
            <KnowledgePanel botId={bot.botId} data={data} host={host} write={write} />} />}
        </div>
      </div>
      {leave && <Modal title="放弃未保存的修改？" onClose={() => setLeave(undefined)}>
        <p>继续离开将清空当前草稿。</p>
        <div className={styles.actions}>
          <button className={styles.button} onClick={() => setLeave(undefined)}>继续编辑</button>
          <button className={styles.primary} onClick={() => {
            setDrafts({});
            write.clear();
            setLeave(undefined);
            leave.proceed();
          }}>放弃并离开</button>
        </div>
      </Modal>}
    </div>
  );
}
