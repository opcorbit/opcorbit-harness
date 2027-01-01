import type {
  BotCapabilities,
  BotLifecycleState,
  BotRuntimeState,
  GetDecisionSourceResult,
  Plane1CockpitClientState,
  Wb30BotSummary,
  WorkspaceIndex,
} from '@opcorbit/plane1-cockpit-runtime/client-types';
import type { ChatGlyph, ChatMessageRef, ChatSuggestion, ChatTone } from '@features/assignment/wb30/chat/types';
import type { BotDirectoryIcon } from '@features/administration/wb30/directory/types';
import type { ProfileBotIcon, ProfileBotTone } from '@features/administration/wb30/profile/types';
import type { NavBot } from '@features/shell/wb30/types';
import type { HomeVerifiedOriginalSource } from '@features/today/wb30/types';
import type { NavConversationRunIndicator } from './host-contract';

export type Thread = WorkspaceIndex['threads'][number];
type Bot = Plane1CockpitClientState['bots'][number];

const KNOWN_LIFECYCLES = new Set<BotLifecycleState>([
  'active',
  'draft',
  'paused',
  'deactivated',
  'unknown',
]);
const KNOWN_RUNTIMES = new Set<BotRuntimeState>([
  'idle',
  'running',
  'waiting_human',
  'offline',
  'error',
  'blocked',
  'unknown',
]);
const STARTABLE_RUNTIMES = new Set<BotRuntimeState>(['idle', 'running', 'waiting_human']);

/**
 * F4: Normalizes raw lifecycle strictly. Unrecognized values normalize to `unknown`
 * (fail-closed) rather than silently falling back to `active`.
 */
export function normalizeBotLifecycle(raw: unknown): BotLifecycleState {
  if (raw === undefined) return 'active';
  if (typeof raw !== 'string') return 'unknown';
  if (raw === 'disabled' || raw === 'archived') return 'deactivated';
  return KNOWN_LIFECYCLES.has(raw as BotLifecycleState)
    ? (raw as BotLifecycleState)
    : 'unknown';
}

/**
 * F4: Normalizes raw runtime strictly. Unrecognized values normalize to `unknown`.
 */
export function normalizeBotRuntime(raw: unknown): BotRuntimeState {
  if (typeof raw !== 'string') return 'unknown';
  return KNOWN_RUNTIMES.has(raw as BotRuntimeState)
    ? (raw as BotRuntimeState)
    : 'unknown';
}

/**
 * F4: Evaluates separated lifecycle, runtime, and explicit capabilities.
 * Prefers server-authoritative `Wb30BotSummary` when available.
 */
export function evaluateScopeBotState(
  bot?: Bot,
  wb30Bot?: Wb30BotSummary,
  readOnly = false,
): {
  readonly lifecycle: BotLifecycleState;
  readonly runtime: BotRuntimeState;
  readonly capabilities: BotCapabilities;
} {
  if (wb30Bot) {
    const canStart = !readOnly && wb30Bot.capabilities.canStart;
    return {
      lifecycle: wb30Bot.lifecycle,
      runtime: wb30Bot.runtime,
      capabilities: {
        canStart,
        canEdit: !readOnly && wb30Bot.capabilities.canEdit,
        canPause: !readOnly && wb30Bot.capabilities.canPause,
        canResume: !readOnly && wb30Bot.capabilities.canResume,
        canCopy: !readOnly && wb30Bot.capabilities.canCopy,
        unavailableReason: readOnly
          ? '当前角色只读'
          : wb30Bot.capabilities.unavailableReason ?? null,
      },
    };
  }
  if (!bot) {
    return {
      lifecycle: 'unknown',
      runtime: 'unknown',
      capabilities: {
        canStart: false,
        canEdit: false,
        canPause: false,
        canResume: false,
        canCopy: false,
        unavailableReason: '未找到目标 Bot。',
      },
    };
  }
  const rawLifecycle = 'lifecycleStatus' in bot ? (bot as { lifecycleStatus?: unknown }).lifecycleStatus : undefined;
  const lifecycle = normalizeBotLifecycle(rawLifecycle);
  const runtime = normalizeBotRuntime(bot.status);
  const canStart = !readOnly && lifecycle === 'active' && STARTABLE_RUNTIMES.has(runtime);
  let unavailableReason: string | null = null;
  if (readOnly) {
    unavailableReason = '当前角色只读';
  } else if (lifecycle === 'unknown') {
    unavailableReason = 'Bot 生命周期状态待核实，暂不可发起工作。';
  } else if (lifecycle !== 'active') {
    unavailableReason =
      lifecycle === 'paused'
        ? '当前 Bot 已暂停。'
        : lifecycle === 'draft'
          ? '草稿态 Bot 尚未启用。'
          : '当前 Bot 已停用。';
  } else if (!STARTABLE_RUNTIMES.has(runtime)) {
    unavailableReason =
      runtime === 'offline'
        ? '已启用，但运行状态离线暂不可用。'
        : runtime === 'blocked'
          ? '已启用，但运行受阻暂不可用。'
          : runtime === 'error'
            ? '已启用，但运行异常暂不可用。'
            : '运行状态待核实，暂不可发起工作。';
  }

  return {
    lifecycle,
    runtime,
    capabilities: {
      canStart,
      canEdit: !readOnly && lifecycle !== 'deactivated' && lifecycle !== 'unknown',
      canPause: !readOnly && lifecycle === 'active',
      canResume: !readOnly && lifecycle === 'paused',
      canCopy: !readOnly && lifecycle !== 'unknown',
      unavailableReason,
    },
  };
}

export function isAvailableBot(bot?: Bot, wb30Bot?: Wb30BotSummary): boolean {
  return evaluateScopeBotState(bot, wb30Bot, false).capabilities.canStart;
}

export { isAvailableBot as isDispatchableBot };

type BotAppearance = {
  nav: NonNullable<NavBot['icon']>;
  chat: ChatGlyph;
  chatTone: ChatTone;
  directory: BotDirectoryIcon;
  profile: ProfileBotIcon;
  profileTone: ProfileBotTone;
};

const appearanceByBot: Record<string, BotAppearance> = {
  bot_cos: { nav: 'sparkles', chat: 'sparkles', chatTone: 'violet', directory: 'sparkles', profile: 'chief', profileTone: 'purple' },
  bot_researcher: { nav: 'book', chat: 'book', chatTone: 'blue', directory: 'book', profile: 'researcher', profileTone: 'blue' },
  bot_intake: { nav: 'panel', chat: 'layout', chatTone: 'green', directory: 'panel', profile: 'panel', profileTone: 'teal' },
  bot_engineer: { nav: 'code', chat: 'code', chatTone: 'orange', directory: 'code', profile: 'engineer', profileTone: 'orange' },
  bot_release: { nav: 'megaphone', chat: 'megaphone', chatTone: 'pink', directory: 'megaphone', profile: 'megaphone', profileTone: 'pink' },
  'wb30-cos': { nav: 'sparkles', chat: 'sparkles', chatTone: 'violet', directory: 'sparkles', profile: 'chief', profileTone: 'purple' },
  'wb30-researcher': { nav: 'book', chat: 'book', chatTone: 'blue', directory: 'book', profile: 'researcher', profileTone: 'blue' },
  'wb30-pm': { nav: 'panel', chat: 'layout', chatTone: 'green', directory: 'panel', profile: 'panel', profileTone: 'teal' },
  'wb30-engineer': { nav: 'code', chat: 'code', chatTone: 'orange', directory: 'code', profile: 'engineer', profileTone: 'orange' },
};
const defaultAppearance: BotAppearance = {
  nav: 'sparkles', chat: 'sparkles', chatTone: 'violet', directory: 'bot', profile: 'assistant', profileTone: 'neutral',
};

export function botAppearance(botId: string): BotAppearance {
  return Object.hasOwn(appearanceByBot, botId) ? appearanceByBot[botId]! : defaultAppearance;
}

export function matchesThread(
  scope: Plane1CockpitClientState['activeSourceScope'],
  projectId: string,
  thread: Thread,
): boolean {
  return Boolean(
    scope &&
      scope.projectId === projectId &&
      scope.botId === thread.botId &&
      scope.conversationId === thread.conversationId,
  );
}

/**
 * Generates a deterministic, WB30-compliant draft identifier matching `/^[A-Za-z0-9._:-]+$/`
 * from an arbitrary composite draft scope key (closes C2-A-05).
 */
export function toWb30DraftId(rawScopeKey: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < rawScopeKey.length; i += 1) {
    const ch = rawScopeKey.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b);
  }
  return `draft_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function messageBookmark(source: ChatMessageRef): string {
  return 'message:' + source.conversationId + ':' + source.messageId;
}

export const chatSuggestions: readonly ChatSuggestion[] = [
  { id: 'check', label: '核查一份资料', text: '请帮我核查这份资料，标出已有依据和需要补充的信息。', icon: 'document' },
  { id: 'compare', label: '对比两种方案', text: '请对比这两个方案的取舍，并写清各自的适用条件。', icon: 'compare' },
  { id: 'draft', label: '拟一份调研提纲', text: '请拟一份调研提纲，列明要验证的问题和下一步。', icon: 'checklist' },
];

/**
 * F4: Returns pure lifecycle status without conflating runtime offline/blocked with `paused`
 * and without defaulting unknown lifecycles to `active`.
 */
export function directoryStatus(bot: Bot, wb30Bot?: Wb30BotSummary): BotLifecycleState {
  return evaluateScopeBotState(bot, wb30Bot, false).lifecycle;
}

/**
 * F2: Converts ONLY a server-verified `GetDecisionSourceResult` (`status === 'verified'`)
 * bound to the exact `expectedDecisionVersion` into a verified original source pointer.
 * Summaries and isolated sessionIds NEVER qualify as verified original requests.
 */
export function verifiedDecisionOriginalSource(
  sourceResult: GetDecisionSourceResult | undefined,
  expectedDecisionVersion: number | undefined,
  authorizedProjectId: string | undefined,
):
  | {
      readonly verified: true;
      readonly decisionVersion: number;
      readonly authorId: string;
      readonly createdAt: string;
      readonly text: string;
      readonly originalSource: HomeVerifiedOriginalSource;
    }
  | undefined {
  if (!sourceResult || sourceResult.status !== 'verified') return undefined;
  if (
    expectedDecisionVersion !== undefined &&
    sourceResult.decisionVersion !== expectedDecisionVersion
  ) {
    return undefined;
  }
  const ref = sourceResult.originalSource;
  if (!ref.botId || !ref.conversationId || !ref.messageId || ref.messageId.startsWith('client_')) {
    return undefined;
  }
  if (
    ref.space.kind === 'project' &&
    authorizedProjectId &&
    ref.space.projectId !== authorizedProjectId
  ) {
    return undefined;
  }
  return {
    verified: true,
    decisionVersion: sourceResult.decisionVersion,
    authorId: sourceResult.authorId,
    createdAt: sourceResult.createdAt,
    text: sourceResult.text,
    originalSource: {
      id: ref.messageId,
      botId: ref.botId,
      conversationId: ref.conversationId,
      messageId: ref.messageId,
      ...(ref.space.kind === 'project' ? { projectId: ref.space.projectId } : {}),
    },
  };
}

/**
 * F3: Strictly resolves the active turn target message.
 * When `explicitTargetMessageId` is supplied and missing from `messages`, returns `undefined`
 * (CLEARING turn actions — NEVER falling back to the last assistant message).
 * Ordinary browsing without an explicit target may default to the streaming or last assistant reply.
 */
export function resolveCurrentTurnMessage<
  T extends { readonly id: string; readonly role: string; readonly streaming?: boolean },
>(
  messages: readonly T[],
  explicitTargetMessageId: string | undefined,
  liveStreaming: boolean,
): T | undefined {
  if (explicitTargetMessageId !== undefined && explicitTargetMessageId.length > 0) {
    return messages.find((m) => m.id === explicitTargetMessageId);
  }
  if (liveStreaming) {
    const streaming = messages.findLast((m) => m.streaming);
    if (streaming) return streaming;
  }
  return messages.findLast((m) => m.role === 'assistant' && !m.id.startsWith('client_'));
}

export function recentConversations(
  projectId: string,
  threads: readonly (Thread & {
    readonly space?: { readonly kind: 'personal' } | { readonly kind: 'project'; readonly projectId: string };
  })[],
  indicatorByConversationId?:
    | Readonly<Record<string, NavConversationRunIndicator>>
    | ((conversationId: string) => NavConversationRunIndicator | undefined),
) {
  const groups = new Map<
    string,
    Array<{
      id: string;
      label: string;
      runIndicator?: NavConversationRunIndicator;
      scope: { projectId?: string; botId: string; conversationId: string };
    }>
  >();
  for (const thread of [...threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const day = new Date(thread.updatedAt).toLocaleDateString('zh-CN');
    const items = groups.get(day) ?? [];
    const scopeProjectId =
      thread.space?.kind === 'personal'
        ? undefined
        : thread.space?.kind === 'project'
          ? thread.space.projectId
          : projectId;
    const runIndicator =
      typeof indicatorByConversationId === 'function'
        ? indicatorByConversationId(thread.conversationId)
        : indicatorByConversationId
          ? (Object.hasOwn(indicatorByConversationId, thread.conversationId)
              ? indicatorByConversationId[thread.conversationId]
              : 'idle')
          : undefined;
    items.push({
      id: thread.conversationId,
      label: thread.title,
      ...(runIndicator ? { runIndicator } : {}),
      scope: {
        ...(scopeProjectId ? { projectId: scopeProjectId } : {}),
        botId: thread.botId,
        conversationId: thread.conversationId,
      },
    });
    groups.set(day, items);
  }
  return Array.from(groups, ([label, items]) => ({ id: label, label, items }));
}
