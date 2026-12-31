import type {
  ProfileBot,
  ProfileConversation,
  ProfileLocation,
  ProfileOverview,
  ProfileScope,
  ProfileSuggestion,
  ProfileWork,
} from './types';

export function formatProfileUnavailableReason(
  reason: string | null | undefined,
  lifecycle?: string,
  runtime?: string,
): string | null {
  switch (reason) {
    case 'lifecycle_paused':
      return '该 Bot 已停用，需恢复启用后才能发起对话';
    case 'lifecycle_deactivated':
      return '该 Bot 已停用留档，不可发起新对话';
    case 'lifecycle_draft_requires_authorization':
      return '配置草稿需显式授权启用后才可发起对话';
    case 'lifecycle_unknown_pending_verification':
      return 'Bot 状态待核，请核验后再操作';
    case 'runtime_offline':
      return '已启用但运行态离线，暂不可发起新对话';
    case 'runtime_blocked':
      return '已启用但运行态受阻，暂不可发起新对话';
    case 'runtime_error':
      return '已启用但运行态异常，暂不可发起新对话';
    case 'runtime_unknown_pending_verification':
      return '已启用但运行态待核，暂不可发起新对话';
    case 'read_only_role':
      return '当前为只读权限，不可发起新对话';
    case 'actor_not_authorized':
      return '授权不足，不可发起新对话';
    default:
      if (typeof reason === 'string' && reason.trim().length > 0) {
        return reason.trim();
      }
      if (lifecycle === 'paused') return '该 Bot 已停用，需恢复启用后才能发起对话';
      if (lifecycle === 'deactivated') return '该 Bot 已停用留档，不可发起新对话';
      if (lifecycle === 'draft') return '配置草稿需显式授权启用后才可发起对话';
      if (runtime === 'offline') return '已启用但运行态离线，暂不可发起新对话';
      return null;
  }
}

export function mapProfileCatalog(item: {
  readonly id: string;
  readonly name: string;
  readonly roleLabel?: string;
}, details?: Partial<Pick<ProfileBot, 'description' | 'status' | 'unavailableReason' | 'icon' | 'tone'>>): ProfileBot {
  return {
    botId: item.id,
    name: item.name,
    description: details?.description ?? item.roleLabel ?? '',
    status: details?.status,
    unavailableReason: details?.unavailableReason,
    icon: details?.icon,
    tone: details?.tone,
  };
}

interface ProjectThread {
  readonly botId: string;
  readonly conversationId: string;
  readonly title: string;
  readonly updatedAt: string;
}

interface ProjectWork extends ProjectThread {
  readonly workItemId: string;
  readonly revision: number;
  readonly currentMessageId: string;
}

export function mapProfileProjectActivity(
  index: { readonly projectId: string; readonly threads: readonly ProjectThread[]; readonly work: readonly ProjectWork[] },
  botId: string,
  location: ProfileLocation,
  formatUpdated: (value: string) => string,
): { readonly conversations: readonly ProfileConversation[]; readonly work: readonly ProfileWork[] } {
  if (location.scope.kind !== 'project' || location.scope.projectId !== index.projectId) {
    return { conversations: [], work: [] };
  }
  const scope = location.scope;
  const map = (thread: ProjectThread): ProfileConversation => ({
    botId: thread.botId,
    conversationId: thread.conversationId,
    scope,
    title: thread.title,
    description: location.label,
    updatedLabel: formatUpdated(thread.updatedAt),
  });
  return {
    conversations: index.threads.filter((thread) => thread.botId === botId).map(map),
    work: index.work.filter((work) => work.botId === botId).map((work) => ({
      ...map(work),
      workItemId: work.workItemId,
      revision: work.revision,
      messageId: work.currentMessageId,
    })),
  };
}

export function profileScopeKey(scope: ProfileScope): string {
  return scope.kind === 'personal' ? 'personal' : `project:${scope.projectId}`;
}

export function sameProfileScope(a: ProfileScope, b: ProfileScope): boolean {
  return a.kind === 'personal'
    ? b.kind === 'personal'
    : b.kind === 'project' && a.projectId === b.projectId;
}

export function deduplicateProfileLocations(
  locations: readonly ProfileLocation[],
): readonly ProfileLocation[] {
  const seen = new Set<string>();
  const unique: ProfileLocation[] = [];
  for (const location of locations) {
    const key = profileScopeKey(location.scope);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(location);
    }
  }
  return unique;
}

export interface ProfileSpaceConversationGroup {
  readonly key: string;
  readonly location: ProfileLocation;
  readonly conversations: readonly ProfileConversation[];
}

export interface ProfileSpaceWorkGroup {
  readonly key: string;
  readonly location: ProfileLocation;
  readonly items: readonly ProfileWork[];
}

/**
 * Strictly partitions a bot's conversations by authorized Space (personal vs each project).
 * Drops any conversation belonging to a different bot or an unauthorized/unlisted space.
 */
export function groupProfileConversationsBySpace(
  locations: readonly ProfileLocation[],
  conversations: readonly ProfileConversation[],
  botId: string,
): readonly ProfileSpaceConversationGroup[] {
  const authorizedLocations = deduplicateProfileLocations(locations);
  const groups: ProfileSpaceConversationGroup[] = [];

  for (const location of authorizedLocations) {
    const matched = conversations.filter(
      (thread) => thread.botId === botId && sameProfileScope(thread.scope, location.scope),
    );
    if (matched.length > 0) {
      groups.push({
        key: profileScopeKey(location.scope),
        location,
        conversations: matched,
      });
    }
  }
  return groups;
}

/**
 * Strictly partitions a bot's work items by authorized Space (personal vs each project).
 * Drops any work item belonging to a different bot or an unauthorized/unlisted space.
 */
export function groupProfileWorkBySpace(
  locations: readonly ProfileLocation[],
  work: readonly ProfileWork[],
  botId: string,
): readonly ProfileSpaceWorkGroup[] {
  const authorizedLocations = deduplicateProfileLocations(locations);
  const groups: ProfileSpaceWorkGroup[] = [];

  for (const location of authorizedLocations) {
    const matched = work.filter(
      (item) => item.botId === botId && sameProfileScope(item.scope, location.scope),
    );
    if (matched.length > 0) {
      groups.push({
        key: profileScopeKey(location.scope),
        location,
        items: matched,
      });
    }
  }
  return groups;
}

/**
 * Pure structural mirror of WB30 BE A4 `GetBotOverviewResult` (no imports from packages/plane1-*).
 */
export interface Wb30BotOverviewDto {
  readonly bot: {
    readonly botId: string;
    readonly name: string;
    readonly responsibility: string;
    readonly lifecycle: 'active' | 'draft' | 'paused' | 'deactivated' | 'unknown' | string;
    readonly runtime: string;
    readonly capabilities: {
      readonly canStart: boolean;
      readonly unavailableReason?: string | null;
    };
  };
  readonly spaces: readonly ProfileScope[];
  readonly conversationsBySpace: readonly {
    readonly space: ProfileScope;
    readonly conversations: readonly {
      readonly conversationId: string;
      readonly botId: string;
      readonly space: ProfileScope;
      readonly title: string;
      readonly updatedAt: string;
    }[];
  }[];
  readonly workBySpace: readonly {
    readonly space: ProfileScope;
    readonly items: readonly {
      readonly workItemId: string;
      readonly conversationId: string;
      readonly messageId: string | null;
      readonly botId: string;
      readonly space: ProfileScope;
      readonly title: string;
      readonly revision: string;
      readonly updatedAt: string;
    }[];
  }[];
  readonly defaultModelId?: string | null;
}

function parseNumericRevision(revision: string): number {
  const digits = /(\d+)$/.exec(revision);
  return digits && digits[1] ? Number(digits[1]) : 1;
}

/**
 * Maps WB30 BE A4 `GET /bots/:id/overview` into `ProfileBot` + `ProfileOverview`
 * while preserving strict per-Space isolation and F4 lifecycle honesty.
 */
export function mapWb30BotOverview(
  dto: Wb30BotOverviewDto,
  options?: {
    readonly resolveLocationLabel?: (scope: ProfileScope) => string;
    readonly formatUpdated?: (iso: string) => string;
    readonly suggestions?: readonly ProfileSuggestion[];
    readonly knowledge?: string;
    readonly permissions?: string;
    readonly icon?: ProfileBot['icon'];
    readonly tone?: ProfileBot['tone'];
  },
): { readonly bot: ProfileBot; readonly overview: ProfileOverview } {
  const labelFor = (scope: ProfileScope): string =>
    options?.resolveLocationLabel?.(scope) ??
    (scope.kind === 'personal' ? '个人空间' : scope.projectId);
  const formatUpdated = options?.formatUpdated ?? ((iso: string) => iso);

  const locations: ProfileLocation[] = [];
  const authorizedKeys = new Set<string>();
  for (const scope of dto.spaces) {
    const key = profileScopeKey(scope);
    if (authorizedKeys.has(key)) continue;
    authorizedKeys.add(key);
    locations.push({
      scope,
      label: labelFor(scope),
      description: scope.kind === 'personal' ? '仅本人可使用。' : '遵循项目授权范围。',
    });
  }

  const conversations: ProfileConversation[] = [];
  for (const bucket of dto.conversationsBySpace) {
    const bucketKey = profileScopeKey(bucket.space);
    if (!authorizedKeys.has(bucketKey)) continue;
    const bucketLabel = labelFor(bucket.space);
    for (const thread of bucket.conversations) {
      if (thread.botId !== dto.bot.botId) continue;
      if (!sameProfileScope(thread.space, bucket.space)) continue;
      conversations.push({
        botId: thread.botId,
        conversationId: thread.conversationId,
        scope: thread.space,
        title: thread.title,
        description: bucketLabel,
        updatedLabel: formatUpdated(thread.updatedAt),
      });
    }
  }

  const work: ProfileWork[] = [];
  for (const bucket of dto.workBySpace) {
    const bucketKey = profileScopeKey(bucket.space);
    if (!authorizedKeys.has(bucketKey)) continue;
    const bucketLabel = labelFor(bucket.space);
    for (const item of bucket.items) {
      if (item.botId !== dto.bot.botId) continue;
      if (!sameProfileScope(item.space, bucket.space)) continue;
      work.push({
        botId: item.botId,
        conversationId: item.conversationId,
        workItemId: item.workItemId,
        scope: item.space,
        title: item.title,
        description: bucketLabel,
        revision: parseNumericRevision(item.revision),
        messageId: item.messageId ?? undefined,
        updatedLabel: formatUpdated(item.updatedAt),
      });
    }
  }

  // F4 fidelity: active stays 'enabled' even if runtime is offline/blocked;
  // paused/deactivated -> 'disabled'; draft/unknown -> undefined (never mislabeled enabled).
  const profileStatus: ProfileBot['status'] =
    dto.bot.lifecycle === 'active'
      ? 'enabled'
      : dto.bot.lifecycle === 'paused' || dto.bot.lifecycle === 'deactivated'
        ? 'disabled'
        : undefined;

  const unavailableReason = dto.bot.capabilities.canStart
    ? null
    : formatProfileUnavailableReason(
        dto.bot.capabilities.unavailableReason,
        dto.bot.lifecycle,
        dto.bot.runtime,
      );

  const bot: ProfileBot = {
    botId: dto.bot.botId,
    name: dto.bot.name,
    description: dto.bot.responsibility,
    status: profileStatus,
    unavailableReason,
    icon: options?.icon,
    tone: options?.tone,
  };

  const overview: ProfileOverview = {
    conversations,
    suggestions: options?.suggestions ?? [],
    locations,
    work,
    defaultModel: dto.defaultModelId ?? undefined,
    knowledge: options?.knowledge,
    permissions: options?.permissions,
  };

  return { bot, overview };
}
