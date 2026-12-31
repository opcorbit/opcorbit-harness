export type BotDirectoryTab = 'enabled' | 'templates' | 'disabled';
export type BotDirectoryLifecycle = 'active' | 'draft' | 'paused' | 'deactivated' | 'unknown';
export type BotDirectoryStatus = BotDirectoryLifecycle;
export type BotDirectoryRuntime =
  | 'idle'
  | 'running'
  | 'waiting_human'
  | 'offline'
  | 'error'
  | 'blocked'
  | 'unknown';
export type BotDirectoryIcon = 'sparkles' | 'book' | 'panel' | 'code' | 'megaphone' | 'bot';

export type BotDirectorySpace =
  | { readonly kind: 'personal' }
  | { readonly kind: 'project'; readonly projectId: string };

export interface BotDirectoryCapabilities {
  readonly canStart: boolean;
  readonly canEdit: boolean;
  readonly canPause: boolean;
  readonly canResume: boolean;
  readonly canCopy: boolean;
  readonly unavailableReason?: string | null;
}

export interface BotDirectoryCounts {
  readonly active: number;
  readonly draft: number;
  readonly paused: number;
  readonly deactivated: number;
  readonly unknown: number;
  readonly startable: number;
}

export interface BotDirectoryBotRef {
  readonly botId: string;
  readonly projectId?: string;
  readonly space?: BotDirectorySpace;
  readonly revision?: number | string;
  readonly botRevision?: string;
  readonly policyEpoch?: number;
}

export interface BotDirectoryBot extends BotDirectoryBotRef {
  readonly name: string;
  readonly responsibility: string;
  readonly scopeLabel?: string;
  readonly icon?: BotDirectoryIcon;
  readonly status: BotDirectoryStatus;
  readonly lifecycle?: BotDirectoryLifecycle;
  readonly runtime?: BotDirectoryRuntime;
  readonly capabilities?: BotDirectoryCapabilities;
  readonly unavailableReason?: string | null;
  readonly canChat?: boolean;
  readonly canEdit?: boolean;
  readonly canCopy?: boolean;
  readonly canPause?: boolean;
  readonly canResume?: boolean;
}

export interface BotDirectoryTemplate {
  readonly id: string;
  readonly revision: number | string;
  readonly name: string;
  readonly summary: string;
  readonly systemPrompt: string;
  readonly outputFormat: string;
  readonly icon?: BotDirectoryIcon;
}

export type BotDirectoryCollection<T> =
  | { readonly state: 'loading' }
  | { readonly state: 'forbidden' }
  | { readonly state: 'error'; readonly message?: string }
  | { readonly state: 'ready'; readonly items: readonly T[] };

export type BotDirectoryScope = { readonly projectId?: string; readonly space?: BotDirectorySpace };
export type BotDirectoryView = { readonly tab: BotDirectoryTab; readonly query: string };
export type BotDirectoryCreateMode = 'description' | 'template' | 'blank';

export type BotDirectoryCreateIntent =
  | { readonly mode: 'template'; readonly templateId?: string }
  | { readonly mode: 'description' | 'blank' };

export type BotDirectoryCreateRequest = BotDirectoryCreateIntent & {
  readonly id: string;
  readonly scope: BotDirectoryScope;
};

export interface BotDirectoryConfig {
  readonly name: string;
  readonly responsibility: string;
  readonly systemPrompt: string;
  readonly outputFormat: string;
}

export interface BotDirectoryDraft {
  readonly id: string;
  readonly config: BotDirectoryConfig;
  readonly outputExample?: string;
  readonly notice?: string;
  readonly estimatedCostLabel?: string;
}

export type BotDirectoryFailure = {
  readonly ok: false;
  readonly code: 'forbidden' | 'duplicate_name' | 'conflict' | 'unavailable' | 'unverified' | 'failed';
};

export type BotDirectoryResult<T> = { readonly ok: true; readonly value: T } | BotDirectoryFailure;
type Awaitable<T> = T | Promise<T>;

export interface BotDirectoryDrafting {
  readonly label: string;
  readonly billing: { readonly kind: 'local' } | { readonly kind: 'metered'; readonly notice: string };
  readonly onGenerate: (input: BotDirectoryScope & {
    readonly description: string;
    readonly operationId: string;
    readonly signal: AbortSignal;
  }) => Awaitable<BotDirectoryResult<BotDirectoryDraft>>;
}

export type BotDirectorySaveInput = BotDirectoryScope & { readonly operationId: string } & (
  | { readonly source: 'blank'; readonly config: BotDirectoryConfig }
  | { readonly source: 'template'; readonly templateId: string; readonly templateRevision: number | string;
      readonly config: Omit<BotDirectoryConfig, 'responsibility'> }
  | { readonly source: 'description'; readonly draftId: string;
      readonly config: Omit<BotDirectoryConfig, 'responsibility'> }
);

export type BotDirectoryActionInput = BotDirectoryBotRef & { readonly operationId: string };
export type BotDirectoryCopyInput = BotDirectoryActionInput & {
  readonly targetProjectId?: string;
  readonly name: string;
  readonly inheritance: 'structure_only';
};
export type BotDirectoryAvailability = 'connected' | 'prototype';

export interface BotDirectoryProps {
  /** Change this when tenant, actor, policy scope, or session changes. */
  readonly accessKey: string;
  readonly access: 'manage' | 'read-only' | 'forbidden';
  readonly availability: BotDirectoryAvailability;
  readonly catalogNotice?: string;
  readonly internalSelfUseNotice?: string;
  readonly bots: BotDirectoryCollection<BotDirectoryBot>;
  readonly counts?: BotDirectoryCounts;
  readonly templates: BotDirectoryCollection<BotDirectoryTemplate>;
  readonly view: BotDirectoryView;
  readonly createRequest: BotDirectoryCreateRequest | null;
  readonly drafting?: BotDirectoryDrafting;
  readonly onViewChange: (view: BotDirectoryView) => void;
  readonly onRequestCreate: (intent: BotDirectoryCreateIntent) => void;
  readonly onDismissCreate: (id: string) => void;
  readonly onOpenBot: (bot: BotDirectoryBotRef) => void;
  readonly onOpenSettings?: (bot: BotDirectoryBotRef) => void;
  readonly onStartConversation?: (bot: BotDirectoryBotRef) => void;
  readonly onRetryBots?: () => void;
  readonly onRetryTemplates?: () => void;
  /** Resolve success only after the authoritative projection confirms the result. */
  readonly onSave?: (input: BotDirectorySaveInput) => Awaitable<BotDirectoryResult<BotDirectoryBot>>;
  readonly onCopy?: (input: BotDirectoryCopyInput) => Awaitable<BotDirectoryResult<BotDirectoryBot>>;
  readonly onPause?: (input: BotDirectoryActionInput) => Awaitable<BotDirectoryResult<BotDirectoryBot>>;
  readonly onResume?: (input: BotDirectoryActionInput & { readonly authorizationConfirmed: true }) =>
    Awaitable<BotDirectoryResult<BotDirectoryBot>>;
}
