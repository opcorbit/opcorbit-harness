import {
  computeDirectoryCounts,
  normalizeDirectoryLifecycle,
  normalizeDirectoryRuntime,
} from './directory-utils';
import type {
  BotDirectoryBot,
  BotDirectoryCapabilities,
  BotDirectoryCollection,
  BotDirectoryCounts,
  BotDirectoryDraft,
  BotDirectoryIcon,
  BotDirectoryLifecycle,
  BotDirectoryRuntime,
  BotDirectorySpace,
  BotDirectoryStatus,
  BotDirectoryTemplate,
} from './types';

interface AdminBotRow {
  readonly bot: {
    readonly botId: string;
    readonly projectId: string;
    readonly displayName: string;
    readonly lifecycleStatus: BotDirectoryStatus | string;
    readonly activeVersionNumber: number;
    readonly policyEpoch: number;
  };
  readonly stateSeparation: {
    readonly authorizationStatus: string;
    readonly executionReadiness: string;
  };
}

interface AdminTemplateRow {
  readonly templateId: string;
  readonly templateVersion: number;
  readonly name: string;
  readonly summary: string;
  readonly defaultSystemPrompt: string;
  readonly defaultOutputFormat: string;
}

/**
 * Pure structural mirror of WB30 BE A4 DTOs (no cross-plane import from packages/plane1-*).
 */
export interface Wb30DirectoryBotDto {
  readonly botId: string;
  readonly space: BotDirectorySpace;
  readonly name: string;
  readonly responsibility: string;
  readonly botRevision: string;
  readonly policyEpoch: number;
  readonly lifecycle: BotDirectoryLifecycle | string;
  readonly runtime: BotDirectoryRuntime | string;
  readonly capabilities: BotDirectoryCapabilities;
  readonly updatedAt: string;
}

export interface Wb30DirectoryTemplateDto {
  readonly templateId: string;
  readonly templateRevision: string;
  readonly name: string;
  readonly summary: string;
  readonly systemPrompt: string;
  readonly outputFormat: string;
}

export interface Wb30DirectoryPreviewDto {
  readonly previewId: string;
  readonly mode: 'description' | 'template' | 'blank';
  readonly config: {
    readonly name: string;
    readonly responsibility: string;
    readonly systemPrompt: string;
    readonly outputFormat: string;
  };
  readonly configGenerationRequested: boolean;
  readonly configGenerationRequestId: string | null;
}

/** Supply an already-authorized admin projection and per-object capabilities from the host. */
export function mapAdminDirectory(
  payload: { readonly bots: readonly AdminBotRow[]; readonly templates: readonly AdminTemplateRow[] },
  presentation: (ref: { readonly botId: string; readonly projectId: string }) => {
    readonly responsibility?: string;
    readonly scopeLabel?: string;
    readonly icon?: BotDirectoryIcon;
    readonly canChat?: boolean;
    readonly canEdit?: boolean;
    readonly canCopy?: boolean;
    readonly canPause?: boolean;
    readonly canResume?: boolean;
  },
): {
  bots: Extract<BotDirectoryCollection<BotDirectoryBot>, { state: 'ready' }>;
  templates: Extract<BotDirectoryCollection<BotDirectoryTemplate>, { state: 'ready' }>;
} {
  return {
    bots: {
      state: 'ready',
      items: payload.bots.map(({ bot, stateSeparation }) => {
        const ref = { botId: bot.botId, projectId: bot.projectId };
        const card = presentation(ref);
        const { authorizationStatus, executionReadiness } = stateSeparation;
        const lifecycle = normalizeDirectoryLifecycle(bot.lifecycleStatus);
        const isReady = ['ready_internal_only', 'ready_controlled_production'].includes(executionReadiness);
        const canChat = Boolean(
          card.canChat &&
            lifecycle === 'active' &&
            authorizationStatus === 'authorized' &&
            isReady,
        );
        const canEdit = Boolean(card.canEdit && lifecycle !== 'deactivated' && lifecycle !== 'unknown');
        const canCopy = Boolean(card.canCopy && lifecycle !== 'unknown');
        const canPause = Boolean(card.canPause && lifecycle === 'active');
        const canResume = Boolean(card.canResume && lifecycle === 'paused');

        return {
          ...ref,
          name: bot.displayName,
          responsibility: card.responsibility ?? '',
          scopeLabel: card.scopeLabel,
          icon: card.icon,
          status: lifecycle,
          lifecycle,
          revision: bot.activeVersionNumber,
          policyEpoch: bot.policyEpoch,
          capabilities: {
            canStart: canChat,
            canEdit,
            canCopy,
            canPause,
            canResume,
            unavailableReason:
              lifecycle === 'unknown'
                ? 'lifecycle_unknown_pending_verification'
                : lifecycle === 'active' && !isReady
                  ? 'runtime_blocked'
                  : null,
          },
          canChat,
          canEdit: card.canEdit,
          canCopy: card.canCopy,
          canPause: card.canPause && lifecycle === 'active',
          canResume: card.canResume && lifecycle === 'paused',
        };
      }),
    },
    templates: {
      state: 'ready',
      items: payload.templates.map((item) => ({
        id: item.templateId,
        revision: item.templateVersion,
        name: item.name,
        summary: item.summary,
        systemPrompt: item.defaultSystemPrompt,
        outputFormat: item.defaultOutputFormat,
      })),
    },
  };
}

/**
 * Maps a single WB30 BE A4 `Wb30BotSummary` into `BotDirectoryBot` with strict F4 fidelity.
 */
export function mapWb30BotSummary(
  dto: Wb30DirectoryBotDto,
  presentation?: {
    readonly scopeLabel?: string;
    readonly icon?: BotDirectoryIcon;
  },
): BotDirectoryBot {
  const lifecycle = normalizeDirectoryLifecycle(dto.lifecycle);
  const runtime = normalizeDirectoryRuntime(dto.runtime) ?? 'unknown';
  const runtimeStartable =
    runtime === 'idle' || runtime === 'running' || runtime === 'waiting_human';
  const canStart = lifecycle === 'active' && runtimeStartable && Boolean(dto.capabilities.canStart);
  const canEdit = lifecycle !== 'deactivated' && lifecycle !== 'unknown' && Boolean(dto.capabilities.canEdit);
  const canPause = lifecycle === 'active' && Boolean(dto.capabilities.canPause);
  const canResume = lifecycle === 'paused' && Boolean(dto.capabilities.canResume);
  const canCopy = lifecycle !== 'unknown' && Boolean(dto.capabilities.canCopy);
  const unavailableReason = dto.capabilities.unavailableReason ?? null;

  const projectId = dto.space.kind === 'project' ? dto.space.projectId : undefined;
  const scopeLabel =
    presentation?.scopeLabel ?? (dto.space.kind === 'personal' ? '个人空间' : dto.space.projectId);

  return {
    botId: dto.botId,
    ...(projectId !== undefined ? { projectId } : {}),
    space: dto.space,
    revision: dto.botRevision,
    botRevision: dto.botRevision,
    policyEpoch: dto.policyEpoch,
    name: dto.name,
    responsibility: dto.responsibility,
    scopeLabel,
    icon: presentation?.icon,
    status: lifecycle,
    lifecycle,
    runtime,
    unavailableReason,
    capabilities: {
      canStart,
      canEdit,
      canPause,
      canResume,
      canCopy,
      unavailableReason,
    },
    canChat: canStart,
    canEdit,
    canCopy,
    canPause,
    canResume,
  };
}

/**
 * Maps WB30 BE A4 `GET /bots` and `GET /bot-templates` payloads into ready directory collections and F4 counts.
 */
export function mapWb30Directory(
  payload: {
    readonly bots: readonly Wb30DirectoryBotDto[];
    readonly templates?: readonly Wb30DirectoryTemplateDto[];
    readonly counts?: BotDirectoryCounts;
  },
  presentation?: (bot: Wb30DirectoryBotDto) => {
    readonly scopeLabel?: string;
    readonly icon?: BotDirectoryIcon;
  },
): {
  bots: Extract<BotDirectoryCollection<BotDirectoryBot>, { state: 'ready' }>;
  templates: Extract<BotDirectoryCollection<BotDirectoryTemplate>, { state: 'ready' }>;
  counts: BotDirectoryCounts;
} {
  const items = payload.bots.map((bot) => mapWb30BotSummary(bot, presentation?.(bot)));
  const seenTemplateIds = new Set<string>();
  const seenTemplateNames = new Set<string>();
  const dedupedTemplates: BotDirectoryTemplate[] = [];
  for (const tpl of payload.templates ?? []) {
    const normalizedName = tpl.name.trim().toLowerCase();
    if (seenTemplateIds.has(tpl.templateId) || (normalizedName && seenTemplateNames.has(normalizedName))) {
      continue;
    }
    seenTemplateIds.add(tpl.templateId);
    if (normalizedName) seenTemplateNames.add(normalizedName);
    dedupedTemplates.push({
      id: tpl.templateId,
      revision: tpl.templateRevision,
      name: tpl.name,
      summary: tpl.summary,
      systemPrompt: tpl.systemPrompt,
      outputFormat: tpl.outputFormat,
    });
  }
  return {
    bots: { state: 'ready', items },
    templates: {
      state: 'ready',
      items: dedupedTemplates,
    },
    counts: payload.counts ?? computeDirectoryCounts(items),
  };
}

/**
 * Maps a WB30 BE A4 `POST /bot-previews` result into `BotDirectoryDraft`.
 */
export function mapWb30BotPreview(
  preview: Wb30DirectoryPreviewDto,
  notice?: string,
): BotDirectoryDraft {
  return {
    id: preview.previewId,
    config: {
      name: preview.config.name,
      responsibility: preview.config.responsibility,
      systemPrompt: preview.config.systemPrompt,
      outputFormat: preview.config.outputFormat,
    },
    notice:
      notice ??
      (preview.configGenerationRequested
        ? '离线合成草稿已生成（独立记录配置生成请求，取消创建不持久化 Bot）。'
        : undefined),
  };
}

/** The host retains the original draft for confirmation, scoped to its request and actor. */
export function mapAdminDraft(draft: {
  readonly draftId: string;
  readonly suggestedDisplayName: string;
  readonly suggestedSystemPrompt: string;
  readonly suggestedOutputFormat: string;
  readonly suggestedOutputExample: string;
  readonly estimatedConfigCostCents: number;
  readonly internalSelfUseNotice: string | null;
}): BotDirectoryDraft {
  return {
    id: draft.draftId,
    config: {
      name: draft.suggestedDisplayName,
      responsibility: '',
      systemPrompt: draft.suggestedSystemPrompt,
      outputFormat: draft.suggestedOutputFormat,
    },
    outputExample: draft.suggestedOutputExample,
    estimatedCostLabel: `配置生成费用预估 ¥${(draft.estimatedConfigCostCents / 100).toFixed(2)}`,
    notice: draft.internalSelfUseNotice ?? undefined,
  };
}
