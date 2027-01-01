import { CheckCircle2, Columns2, FileSearch, Folder, Layers, Library, ListChecks, MessageCircle, ShieldCheck, UserRound } from 'lucide-react';
import {
  deduplicateProfileLocations,
  groupProfileConversationsBySpace,
  groupProfileWorkBySpace,
  profileScopeKey,
} from './mapping';
import type { BotProfileProps, BotProfileTab, ProfileBot, ProfileLeaveGuard, ProfileOverview } from './types';
import { List, Row, Section } from './ui';
import styles from './profile.module.css';

const suggestionIcons = { source: FileSearch, compare: Columns2, checklist: ListChecks };

export function Overview({ bot, data, host, go, leave }: {
  bot: ProfileBot;
  data: ProfileOverview;
  host: BotProfileProps & { readonly desktopCopyMode?: boolean };
  go: (tab: BotProfileTab) => void;
  leave: ProfileLeaveGuard;
}) {
  const desktopCopy = Boolean(host.desktopCopyMode);
  const locationLabel = desktopCopy ? '适用项目' : '可用位置';
  const emptyLocationLabel = desktopCopy ? '暂无适用项目' : '暂无可用位置';
  const authorizedLocations = deduplicateProfileLocations(data.locations);
  const conversationsBySpace = groupProfileConversationsBySpace(
    authorizedLocations,
    data.conversations,
    bot.botId,
  );
  const workBySpace = groupProfileWorkBySpace(
    authorizedLocations,
    data.work,
    bot.botId,
  );
  const canFill = bot.status === 'enabled' && host.onFillComposer;
  const openLocation = host.onOpenLocation;

  return (
    <div className={styles.columns}>
      <div>
        <Section title="最近对话">
          <List empty="暂无最近对话">
            {conversationsBySpace.length > 0 && conversationsBySpace.map((group) => (
              <div
                key={group.key}
                className={styles.locationGroup}
                data-space-kind={group.location.scope.kind}
                data-space-key={group.key}
              >
                <h4>{group.location.label}</h4>
                <ul>
                  {group.conversations.map((thread) => (
                    <li key={JSON.stringify([thread.scope, thread.conversationId])}>
                      <Row
                        icon={<MessageCircle size={17} />}
                        title={thread.title}
                        detail={thread.description ?? group.location.label}
                        end={thread.updatedLabel}
                        onClick={host.onOpenConversation && (() => host.onOpenConversation?.(thread))}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </List>
        </Section>
        <Section title="常用工作">
          <List empty="暂无快捷建议">
            {data.suggestions.length > 0 && data.suggestions.map((suggestion) => {
              const Icon = suggestionIcons[suggestion.icon ?? 'source'];
              return <Row key={suggestion.id} compact icon={<Icon size={17} />} title={suggestion.title}
                end={canFill ? '填入指令' : undefined} onClick={canFill ? () =>
                  canFill({ botId: bot.botId, suggestionId: suggestion.id, text: suggestion.text }) : undefined} />;
            })}
          </List>
        </Section>
      </div>
      <div>
        <Section title="工作范围">
          <List>
            {openLocation && authorizedLocations.length > 0 ? (
              <div className={styles.locationGroup}>
                <h4>{locationLabel}</h4>
                <ul>
                  {authorizedLocations.map((location) => (
                    <li key={profileScopeKey(location.scope)}>
                      <Row icon={location.scope.kind === 'project' ? <Folder size={16} /> : <UserRound size={16} />}
                        title={location.label} onClick={() => leave(() => openLocation({ botId: bot.botId, scope: location.scope }))} />
                    </li>
                  ))}
                </ul>
              </div>
            ) : <Row icon={<UserRound size={17} />} title={locationLabel}
              detail={authorizedLocations.map((location) => location.label).join('、') || emptyLocationLabel} onClick={() => go('access')} />}
            <Row icon={<Layers size={17} />} title="默认模型" detail={data.defaultModel ?? (desktopCopy ? '未单独指定（随工作区默认）' : '部分接入 · 待宿主提供')}
              onClick={() => go('model')} />
            <Row icon={<Library size={17} />} title="可用知识" detail={data.knowledge ?? (desktopCopy ? '在知识页查看' : '部分接入 · 待宿主提供')}
              onClick={() => go('knowledge')} />
            <Row icon={<ShieldCheck size={17} />} title="工具权限" detail={data.permissions ?? (desktopCopy ? '在权限页查看' : '部分接入 · 待宿主提供')} end="查看全部权限"
              onClick={() => go('access')} />
          </List>
        </Section>
        <Section title="当前工作">
          <List empty="暂无当前工作">
            {workBySpace.length > 0 && workBySpace.map((group) => (
              <div
                key={group.key}
                className={styles.locationGroup}
                data-space-kind={group.location.scope.kind}
                data-space-key={group.key}
              >
                <h4>{group.location.label}</h4>
                <ul>
                  {group.items.map((item) => (
                    <li key={JSON.stringify([item.scope, item.workItemId])}>
                      <Row
                        icon={<CheckCircle2 size={17} />}
                        title={item.title}
                        detail={item.description ?? group.location.label}
                        onClick={host.onOpenWork && (() => host.onOpenWork?.(item))}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </List>
        </Section>
      </div>
    </div>
  );
}
