import type { ReactNode } from 'react';

export type HomeResource<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message?: string }
  | { readonly status: 'ready'; readonly data: T };

export type HomePage = 'overview' | 'inbox' | 'tasks' | 'calendar' | 'favorites' | 'recent';
export type HomeInboxFilter = 'all' | 'unread' | 'pending' | 'deferred';
export type HomeTaskFilter = 'all' | 'today';
export type HomeSection = 'inbox' | 'agenda' | 'activeTasks' | 'continuations' | 'favorites' | 'recent' | 'brief' | 'decision';

export type HomeReference = {
  readonly id: string;
  readonly botId?: string;
  readonly projectId?: string;
  readonly conversationId?: string;
  readonly messageId?: string;
  readonly runId?: string;
  readonly revision?: number;
};

export type HomeDecisionReference = HomeReference & {
  readonly botId: string;
  readonly policyEpoch?: number;
};

export type HomeDecisionSummary = HomeDecisionReference & {
  readonly kind: 'decision';
  readonly title: string;
  readonly summary: string;
  readonly projectLabel?: string;
  readonly dueLabel?: string;
  readonly unread?: boolean;
  readonly state: 'pending' | 'needs_evidence' | 'deferred' | 'verifying' | 'resolved';
  readonly statusLabel?: string;
  readonly canDefer?: boolean;
  readonly canResume?: boolean;
};

export type HomeInboxItem = HomeDecisionSummary | (HomeReference & {
  readonly kind: 'update';
  readonly title: string;
  readonly summary?: string;
  readonly unread?: boolean;
});

export type HomeAgendaItem = HomeReference & {
  readonly title: string;
  readonly day: string;
  readonly time?: string;
  readonly meta?: string;
  readonly source?: HomeReference;
} & ({ readonly kind: 'event' } | { readonly kind: 'task'; readonly done: boolean });

export type HomeWorkItem = HomeReference & {
  readonly kind: 'conversation' | 'result' | 'run' | 'work' | 'decision';
  readonly title: string;
  readonly meta?: string;
  readonly botName?: string;
  readonly spaceLabel?: string;
  readonly status?: { readonly label: string; readonly tone?: 'neutral' | 'positive' | 'warm' };
};
export type HomeActiveTask = HomeWorkItem;

export type HomeDecisionOption = {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly confirmLabel?: string;
};

export type HomeVerifiedOriginalSource = HomeReference & {
  readonly botId: string;
  readonly conversationId: string;
  readonly messageId: string;
};

export type HomeDecisionOriginal = {
  readonly byline: string;
  readonly timeLabel?: string;
  readonly text: string;
  /**
   * Must be explicitly `true` (verified by the server for the current decision version)
   * together with a complete source pointer before rendering as 「原始请求」.
   * When absent or false, the UI strictly displays 「决定摘要」 and hides source navigation.
   */
  readonly verified?: boolean;
  readonly decisionVersion?: number;
  readonly originalSource?: HomeVerifiedOriginalSource;
  readonly source?: HomeReference;
};

export type HomeDecisionDetail = {
  readonly description?: string;
  readonly original?: HomeDecisionOriginal;
  readonly evidence: readonly (HomeReference & { readonly kind: 'table' | 'calendar' | 'file'; readonly label: string })[];
  readonly missingEvidence?: string;
  readonly options: readonly HomeDecisionOption[];
  readonly impact?: string;
  readonly followUpLabel?: string;
};

export type HomeConfirmationRequest = {
  readonly decision: HomeDecisionReference;
  readonly optionId: string;
};

export type HomePanel =
  | { readonly kind: 'brief'; readonly content: HomeResource<ReactNode>; readonly expanded?: boolean }
  | {
      readonly kind: 'decision';
      readonly decision: HomeDecisionReference;
      readonly content: HomeResource<HomeDecisionDetail>;
      readonly expanded?: boolean;
      readonly expired?: boolean;
      readonly limitation?: string;
      readonly confirmation?: ReactNode;
      readonly detailSlot?: ReactNode;
    };

export type HomeWorkspaceProps = {
  readonly theme?: 'light' | 'dark';
  readonly page: HomePage;
  readonly inboxFilter?: HomeInboxFilter;
  readonly taskFilter?: HomeTaskFilter;
  readonly onNavigate: (page: HomePage, filter?: HomeInboxFilter | HomeTaskFilter) => void;
  readonly displayName: string;
  readonly localHour: number;
  readonly today: string;
  readonly dateLabel?: string;
  readonly briefByline?: string;
  readonly briefUpdatedLabel?: string;
  readonly inbox: HomeResource<readonly HomeInboxItem[]>;
  readonly agenda: HomeResource<readonly HomeAgendaItem[]>;
  readonly activeTasks?: HomeResource<readonly HomeWorkItem[]>;
  readonly activeTasksLoading?: boolean;
  readonly activeTasksError?: string;
  readonly continuations: HomeResource<readonly HomeWorkItem[]>;
  readonly favorites: HomeResource<readonly HomeWorkItem[]>;
  readonly recent: HomeResource<readonly HomeWorkItem[]>;
  readonly panel?: HomePanel;
  readonly drawerOverlay?: boolean;
  readonly suppressPartialNotices?: boolean;
  readonly headerActions?: ReactNode;
  readonly composer?: ReactNode;
  readonly onOpenBrief?: (trigger?: HTMLElement) => void;
  readonly onOpenDecision: (decision: HomeDecisionReference, trigger?: HTMLElement) => void;
  readonly onOpenItem: (item: HomeReference) => void;
  readonly deferLabel?: string;
  readonly onSetDeferred?: (decision: HomeDecisionReference, deferred: boolean) => void | Promise<void>;
  readonly onSetTaskDone?: (task: HomeReference, done: boolean) => void | Promise<void>;
  readonly onRequestConfirmation?: (request: HomeConfirmationRequest) => void | Promise<void>;
  readonly onAskAboutDecision?: (decision: HomeDecisionReference) => void;
  readonly onClosePanel: () => void;
  readonly onTogglePanelExpanded?: () => void;
  readonly onRetry?: (section: HomeSection) => void;
};
