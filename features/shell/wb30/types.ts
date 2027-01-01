// SPDX-License-Identifier: Apache-2.0

export type NavSection = 'home' | 'chat' | 'search' | 'projects' | 'apps';
export type NavHomePage = 'overview' | 'inbox' | 'tasks' | 'schedule' | 'favorites' | 'recent';

export interface NavContext {
  readonly botId?: string;
  readonly projectId?: string;
  readonly conversationId?: string;
  readonly messageId?: string;
  readonly runId?: string;
  readonly revision?: number;
}

export interface NavItem {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly unavailable?: string;
}

export interface NavBot extends NavItem {
  readonly icon?: 'sparkles' | 'book' | 'panel' | 'code' | 'megaphone';
  readonly unread?: boolean;
}

export interface NavConversation extends NavItem {
  readonly scope: NavContext & { readonly botId: string; readonly conversationId: string };
  readonly unread?: boolean;
  readonly runIndicator?: 'running' | 'needs_decision' | 'idle';
}

export interface NavGroup<T> {
  readonly id: string;
  readonly label: string;
  readonly items: readonly T[];
}

export type NavData<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message?: string }
  | { readonly status: 'ready'; readonly value: T };

export interface NavCount {
  readonly value: number;
  readonly label: string;
}

export interface NavHomeData {
  readonly inbox?: NavData<NavCount>;
  readonly tasks?: NavData<NavCount>;
}

export interface NavChatData {
  readonly bots: NavData<readonly NavBot[]>;
  readonly pinned: NavData<readonly NavConversation[]>;
  readonly recent: NavData<readonly NavGroup<NavConversation>[]>;
}

export interface NavSearchData {
  readonly types: NavData<readonly NavItem[]>;
  readonly filters: NavData<readonly NavItem[]>;
  readonly selectedTypeId?: string;
  readonly selectedFilterIds: readonly string[];
}

export type NavProjectGroup = 'pinned' | 'mine' | 'shared';
export interface NavProjectsData {
  readonly groups: Readonly<Record<NavProjectGroup, NavData<readonly NavItem[]>>>;
}

export type NavAppsPage = 'discover' | 'mine';
export interface NavAppsData {
  readonly pinned: NavData<readonly NavItem[]>;
  readonly categories: NavData<readonly NavItem[]>;
}

export type WorkbenchNavSelection =
  | { readonly kind: 'home'; readonly page: NavHomePage }
  | { readonly kind: 'new-chat'; readonly botId?: string }
  | { readonly kind: 'bot'; readonly botId: string }
  | { readonly kind: 'bots' }
  | { readonly kind: 'conversation'; readonly scope: NavConversation['scope'] }
  | { readonly kind: 'project'; readonly projectId: string }
  | { readonly kind: 'apps'; readonly page: NavAppsPage }
  | { readonly kind: 'app'; readonly appId: string }
  | { readonly kind: 'app-category'; readonly categoryId: string }
  | { readonly kind: 'settings' }
  | { readonly kind: 'account' };

export type WorkbenchNavTarget =
  | WorkbenchNavSelection
  | { readonly kind: 'section'; readonly section: NavSection }
  | { readonly kind: 'quick-record' }
  | { readonly kind: 'create-bot' }
  | { readonly kind: 'bot-menu' }
  | { readonly kind: 'conversation-menu'; readonly scope: NavConversation['scope'] }
  | { readonly kind: 'search-type'; readonly typeId: string }
  | { readonly kind: 'search-filter'; readonly filterId: string; readonly selected: boolean };

export type NavDataSource =
  | 'inbox' | 'tasks' | 'bots' | 'pinned-conversations' | 'recent-conversations'
  | 'search-types' | 'search-filters'
  | 'pinned-projects' | 'mine-projects' | 'shared-projects' | 'pinned-apps' | 'app-categories';

export interface WorkbenchByosNoticeCapsule {
  readonly label: string;
  readonly fullNotice: string;
  readonly testId?: string;
}

export interface WorkbenchNavProps {
  readonly activeSection: NavSection;
  readonly selection?: WorkbenchNavSelection;
  readonly collapsed: boolean;
  readonly theme?: 'light' | 'dark' | 'system';
  readonly account?: { readonly id: string; readonly label: string; readonly initials?: string };
  readonly home?: NavHomeData;
  readonly chat?: NavChatData;
  readonly search?: NavSearchData;
  readonly projects?: NavProjectsData;
  readonly apps?: NavAppsData;
  /** Reason an action is unavailable in the current host or role. */
  readonly unavailable?: Readonly<Partial<Record<WorkbenchNavTarget['kind'] | NavSection, string>>>;
  /** Place the host's current limitation next to the relevant tree. */
  readonly notices?: Readonly<Partial<Record<NavSection, string>>>;
  /** Bottom-left compact BYOS notice capsule (desktop chrome). */
  readonly byosNoticeCapsule?: WorkbenchByosNoticeCapsule;
  /** Suppresses "部分接入 · " prefix on missing data sections (desktop chrome). */
  readonly suppressPartialNotices?: boolean;
  readonly onNavigate: (target: WorkbenchNavTarget) => void;
  readonly onCollapsedChange: (collapsed: boolean) => void;
  readonly onRetry?: (source: NavDataSource) => void;
}
