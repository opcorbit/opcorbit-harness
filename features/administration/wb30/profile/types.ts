export type BotProfileTab = 'overview' | 'role' | 'model' | 'knowledge' | 'access';

export type ProfileScope =
  | { readonly kind: 'personal' }
  | { readonly kind: 'project'; readonly projectId: string };

export interface ProfileLocation {
  readonly scope: ProfileScope;
  readonly label: string;
  readonly description: string;
}

export type ProfileBotIcon = 'researcher' | 'book' | 'engineer' | 'wrench' | 'chief' | 'sparkles' | 'assistant' | 'bot'
  | 'code' | 'panel' | 'megaphone' | 'release';
export type ProfileBotTone = 'blue' | 'teal' | 'green' | 'purple' | 'amber' | 'orange' | 'neutral' | 'pink';

export interface ProfileBot {
  readonly botId: string;
  readonly name: string;
  readonly description: string;
  readonly status?: 'enabled' | 'disabled';
  readonly unavailableReason?: string | null;
  readonly icon?: ProfileBotIcon;
  readonly tone?: ProfileBotTone;
}

export interface ProfileConversation {
  readonly botId: string;
  readonly conversationId: string;
  readonly scope: ProfileScope;
  readonly title: string;
  readonly description?: string;
  readonly updatedLabel?: string;
}

export interface ProfileWork extends ProfileConversation {
  readonly workItemId: string;
  readonly revision: number;
  readonly messageId?: string;
}

export interface ProfileSuggestion {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly icon?: 'source' | 'compare' | 'checklist';
}

export interface ProfileOverview {
  readonly conversations: readonly ProfileConversation[];
  readonly suggestions: readonly ProfileSuggestion[];
  readonly locations: readonly ProfileLocation[];
  readonly work: readonly ProfileWork[];
  readonly defaultModel?: string;
  readonly knowledge?: string;
  readonly permissions?: string;
}

export interface ProfileRoleDraft {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
}

export interface ProfileRevision {
  readonly revision: string;
  readonly date: string;
  readonly label: string;
}

export interface ProfileRole {
  readonly revision: string;
  readonly value: ProfileRoleDraft;
  readonly history: ProfileRead<readonly ProfileRevision[]>;
  readonly trial?: {
    readonly disclosure: string;
    readonly example?: { readonly input: string; readonly reply: string };
  };
}

export interface ProfileOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface ProfileConnection extends ProfileOption {
  readonly models: readonly ProfileOption[];
  readonly meteringOwners: readonly ProfileOption[];
}

export interface ProfileModelDraft {
  readonly connectionId: string;
  readonly modelId: string;
  readonly meteringOwnerId: string;
  readonly budgetId: string;
  readonly unavailablePolicyId: string;
}

export interface ProfileUsageRequest {
  readonly botId: string;
  readonly requestId: string;
  readonly conversationId: string;
  readonly runId: string;
  readonly model: string;
  readonly modelRevision: string;
  readonly connection: string;
  readonly meteringOwner: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cost: { readonly kind: 'verified'; readonly amountMinor: number; readonly currency: string }
    | { readonly kind: 'pending' };
}

export interface ProfileUsage {
  readonly periodLabel: string;
  readonly requests: readonly ProfileUsageRequest[];
}

export interface ProfileModel {
  readonly revision: string;
  readonly value: ProfileModelDraft;
  readonly connections: readonly ProfileConnection[];
  readonly budgets: readonly ProfileOption[];
  readonly unavailablePolicies: readonly ProfileOption[];
  readonly usage: ProfileRead<ProfileUsage>;
}

export type ProfilePermission = 'allow' | 'confirm' | 'deny';

export interface ProfileTool extends ProfileOption {
  readonly permission: ProfilePermission;
  readonly allowedChoices: readonly ProfilePermission[];
}

export interface ProfileSkill extends ProfileOption {
  readonly enabled: boolean;
  readonly editable: boolean;
}

export interface ProfileAccess {
  readonly revision: string;
  readonly skills: readonly ProfileSkill[];
  readonly tools: readonly ProfileTool[];
  readonly locations: readonly ProfileLocation[];
  readonly history: ProfileRead<readonly ProfileRevision[]>;
}

export interface ProfileAccessDraft {
  readonly tools: readonly { readonly toolId: string; readonly permission: ProfilePermission }[];
  readonly skills: readonly { readonly skillId: string; readonly enabled: boolean }[];
}

export interface ProfileReference {
  readonly botId: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly revision: string;
  readonly scope: ProfileScope;
  readonly title: string;
  readonly excerpt: string;
}

export interface ProfileMemory {
  readonly memoryId: string;
  readonly revision: string;
  readonly source: ProfileReference;
  readonly scope: ProfileScope;
  readonly text: string;
  readonly state: 'candidate' | 'confirmed' | 'withdrawn';
  readonly history: readonly ProfileRevision[];
}

export interface ProfileKnowledgeSource extends ProfileOption {
  readonly scope: ProfileScope;
  readonly revision: string;
}

export interface ProfileKnowledge {
  readonly locations: readonly ProfileLocation[];
  readonly sources: readonly ProfileKnowledgeSource[];
  readonly linkableSources?: readonly ProfileKnowledgeSource[];
  readonly references?: readonly ProfileReference[];
  readonly memories: readonly ProfileMemory[];
}

export type ProfileRead<T> =
  | { readonly status: 'ready'; readonly value: T }
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message: string }
  | { readonly status: 'unavailable'; readonly message: string };

export type ProfileWriteResult =
  | { readonly status: 'saved'; readonly revision: string }
  | { readonly status: 'conflict'; readonly currentRevision?: string; readonly message?: string }
  | { readonly status: 'denied' | 'failed'; readonly message: string };

export interface ProfileSave<Draft> {
  readonly botId: string;
  readonly expectedRevision: string;
  readonly draft: Draft;
}

export interface ProfileTrialRequest extends ProfileSave<ProfileRoleDraft> {
  readonly input: string;
  readonly isolation: 'profile-trial-only';
  readonly signal: AbortSignal;
}

export interface ProfileMemoryAction {
  readonly botId: string;
  readonly memoryId: string;
  readonly expectedRevision: string;
  readonly scope: ProfileScope;
}

export type ProfileLeaveGuard = (proceed: () => void) => void;

export interface BotProfileProps {
  readonly bot: ProfileRead<ProfileBot | null>;
  readonly tab: BotProfileTab;
  readonly onTabChange: (tab: BotProfileTab) => void;
  readonly mode: 'prototype' | 'connected';
  readonly readOnly?: boolean;
  /** Changes when the caller's authorization workspace or session changes. */
  readonly contextId: string;
  readonly overview?: ProfileRead<ProfileOverview>;
  readonly role?: ProfileRead<ProfileRole>;
  readonly model?: ProfileRead<ProfileModel>;
  readonly access?: ProfileRead<ProfileAccess>;
  readonly knowledge?: ProfileRead<ProfileKnowledge>;
  readonly limitations?: Readonly<Partial<Record<BotProfileTab, string>>>;
  readonly onBack?: () => void;
  readonly onNewConversation?: (input: { readonly botId: string }) => void;
  readonly onOpenConversation?: (input: ProfileConversation) => void;
  readonly onOpenWork?: (input: ProfileWork) => void;
  readonly onFillComposer?: (input: { readonly botId: string; readonly suggestionId: string; readonly text: string }) => void;
  readonly onOpenLocation?: (input: { readonly botId: string; readonly scope: ProfileScope }) => void;
  readonly onRetry?: (input: { readonly botId?: string; readonly tab: BotProfileTab }) => void;
  /** Register before routing away or choosing a different Bot. Return an unsubscribe function. */
  readonly registerLeaveGuard?: (guard: ProfileLeaveGuard) => () => void;
  readonly onSaveRole?: (input: ProfileSave<ProfileRoleDraft>) => Promise<ProfileWriteResult>;
  readonly onSaveModel?: (input: ProfileSave<ProfileModelDraft>) => Promise<ProfileWriteResult>;
  readonly onSaveAccess?: (input: ProfileSave<ProfileAccessDraft>) => Promise<ProfileWriteResult>;
  readonly onTrial?: (input: ProfileTrialRequest) => Promise<
    { readonly status: 'completed'; readonly reply: string } | { readonly status: 'failed' | 'denied'; readonly message: string }
  >;
  readonly onOpenReference?: (source: ProfileReference) => void;
  readonly onCreateMemoryCandidate?: (input: {
    readonly botId: string;
    readonly source: ProfileReference;
    readonly text: string;
  }) => Promise<ProfileWriteResult>;
  readonly onConfirmMemory?: (input: ProfileMemoryAction) => Promise<ProfileWriteResult>;
  readonly onWithdrawMemory?: (input: ProfileMemoryAction) => Promise<ProfileWriteResult>;
  readonly onLinkKnowledge?: (input: {
    readonly botId: string;
    readonly knowledgeId: string;
    readonly expectedRevision: string;
    readonly scope: ProfileScope;
  }) => Promise<ProfileWriteResult>;
}
