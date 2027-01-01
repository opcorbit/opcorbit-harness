'use client';
import { journeys, destination as legacyDestination, type ActiveFlow, type Flow, type Launch } from './stories/workflows';
import type {
  DesktopChromeConfig, StoryOverlaySlotProps, WorkbenchChromeVariant, WorkbenchPlatformCapabilities, WorkbenchRuntimeHealth,
} from './wb30/host-contract';
import {
  formatActorDisplayName,
  formatBotDisplayMeta,
  formatSpaceDisplayName,
} from './wb30/display-hygiene';
import { projectWorkbenchRuntime } from './wb30/runtime-projection';
import { useAgenda, AgendaRows, NoteEditor, type Note } from './stories/Agenda';
import { useEffect, useId, useRef, useState, useLayoutEffect, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Bot,
  Check,
  ChevronRight,
  Clock,
  FilePenLine,
  FileText,
  Ellipsis,
  Folder,
  GitBranch,
  CalendarDays,
  Inbox,
  ListChecks,
  SlidersHorizontal,
  Receipt,
  Route,
  NotebookPen,
  FileCheck2,
  ClipboardCheck,
  Code2,
  Waypoints,
  LucideBookOpen,
  History,
  MessageCircle,
  MonitorCheck,
  PanelRight,
  PanelsTopLeft,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Star,
  Sun,
  UserRound,
  X,
  type LucideIcon,
} from 'lucide-react';
import { WorkbenchNav } from '@features/shell/wb30/WorkbenchNav';
import type { WorkbenchNavTarget, WorkbenchNavProps } from '@features/shell/wb30/types';
import { ChatWorkspace } from '@features/assignment/wb30/chat/ChatWorkspace';
import { WorkComposer } from '@features/assignment/wb30/chat/WorkComposer';
import {
  applySuggestionToDraftText,
  createChatSubmissionGate,
  describeExecutionChannel,
  needsSuggestionOverwriteConfirmation,
} from '@features/assignment/wb30/chat/submission';
import type {
  ChatAttachment,
  ChatCitation,
  ChatDestination,
  ChatExecutionChannelInfo,
  ChatMessageRef,
  ChatResult,
  ChatResultRef,
  ChatResultSave,
  ChatSubmitRequest,
  ChatSubmitResult,
  ChatSuggestionApplyMode,
  ChatThread,
} from '@features/assignment/wb30/chat/types';
import { BotDirectory } from '@features/administration/wb30/directory/BotDirectory';
import { formatUnavailableReason } from '@features/administration/wb30/directory/directory-utils';
import {
  mapWb30BotPreview,
  mapWb30BotSummary,
  mapWb30Directory,
} from '@features/administration/wb30/directory/mapping';
import type {
  BotDirectoryBot,
  BotDirectoryCreateIntent,
  BotDirectoryCreateRequest,
  BotDirectoryResult,
  BotDirectoryView,
} from '@features/administration/wb30/directory/types';
import { BotProfile } from '@features/administration/wb30/profile/BotProfile';
import {
  buildWb30PatchAccessChanges,
  mapWb30AccessToProfileAccess,
} from '@features/administration/wb30/profile/AccessPanel';
import {
  mapWb30ModelToProfile,
  type ModelConnectionWithStatus,
  type ProfileModelWithRuntime,
} from '@features/administration/wb30/profile/ModelPanel';
import { mapProfileProjectActivity, mapWb30BotOverview } from '@features/administration/wb30/profile/mapping';
import type {
  BotProfileTab,
  ProfileAccess,
  ProfileKnowledge,
  ProfileLeaveGuard,
  ProfileOption,
  ProfileRead,
  ProfileReference,
  ProfileRole,
  ProfileScope,
  ProfileWriteResult,
} from '@features/administration/wb30/profile/types';
import { HomeWorkspace } from '@features/today/wb30/HomeWorkspace';
import type {
  HomePage, HomeInboxFilter, HomeTaskFilter, HomePanel, HomeReference, HomeDecisionReference, HomeDecisionSummary, HomeWorkItem,
} from '@features/today/wb30/types';
import { TurnDrawer } from '@features/assignment/wb30/turn/TurnDrawer';
import type {
  ContextItem,
  EvidenceRecord,
  RunRecord,
  RunStatus,
  TaskOutcome,
  TaskPreview,
  TurnDetailTab,
  TurnRef,
  ConversationRef,
  TurnDrawerProps,
} from '@features/assignment/wb30/turn/types';
import {
  botAppearance,
  chatSuggestions,
  directoryStatus,
  evaluateScopeBotState,
  isAvailableBot,
  isDispatchableBot,
  matchesThread,
  messageBookmark,
  recentConversations,
  resolveCurrentTurnMessage,
  toWb30DraftId,
  verifiedDecisionOriginalSource,
  type Thread,
} from './wb30/scope';
import { saveLocalBookmark, useAgendaReadStatus } from './wb30/agenda';
import { NeedsYouDecisionCard, type NeedsYouDecisionCardProps } from '@opcorbit/plane1-cockpit-ui';
import { Ip01ReportPanel } from '../../packages/plane1-cockpit-ui/src/components/Ip01ReportPanel';
import { Ip01PreviewPanel } from '../../packages/plane1-cockpit-ui/src/components/Ip01PreviewPanel';
import {
  IP01_INTERNAL_NOTICE,
  type AccessAuditResult,
  type AccessViewResult,
  type BotUsageResult,
  type GetArtifactPlanResult,
  type GetBotKnowledgeProjectionResult,
  type GetBotOverviewResult,
  type GetBotPreferenceAuditResult,
  type GetBotRoleViewResult,
  type GetBotsResult,
  type GetBotTemplatesResult,
  type GetDecisionSourceResult,
  type GetHomeResult,
  type GetMessageEvidenceResult,
  type GetRunResult,
  type ModelConfigResult,
  type Plane1CockpitClientState as State,
  type Plane1HostBootstrapConfig,
  type Wb30ArtifactVisibility,
  type Wb30AttachmentRange,
  type Wb30BotLibraryRef,
  type Wb30BotSummary,
  type Wb30ClientResponse,
  type Wb30Space,
  type Wb30ThreadConversationResult,
  type WorkspaceIndex,
} from '@opcorbit/plane1-cockpit-runtime/client-types';
import type { HttpCockpitAdapter } from '@opcorbit/plane1-cockpit-runtime/adapter';

export type UnifiedWorkbenchProps = {
  adapter: HttpCockpitAdapter;
  state: State;
  profile: NonNullable<Plane1HostBootstrapConfig['webWorkspace']>;
  readOnly?: boolean;
  chromeVariant?: WorkbenchChromeVariant;
  platformCapabilities?: WorkbenchPlatformCapabilities & { readonly overlayTitleBar?: boolean };
  desktopChrome?: DesktopChromeConfig;
  runtimeHealth?: WorkbenchRuntimeHealth;
  theme?: 'light' | 'dark';
  onThemeChange?: (theme: 'light' | 'dark') => void;
  composerBlockedReason?: string | null;
  statusSlot?: (className: string) => ReactNode;
  onRetryRuntime?: () => void | Promise<void>;
  storyOverlaySlot?: (props: StoryOverlaySlotProps) => ReactNode;
  disableUrlSync?: boolean;
};
type Draft = Awaited<ReturnType<HttpCockpitAdapter['ip01Actions']['listDrafts']>>[number];
type Report = Awaited<ReturnType<HttpCockpitAdapter['ip01Actions']['listReports']>>['reports'][number];
type Message = State['messages'][number];
type Entry = {
  key: string;
  title: string;
  botId: string;
  note: string;
  date?: string;
  thread?: Thread;
  message?: Pick<Message, 'id' | 'content' | 'timestamp'>;
  work?: WorkspaceIndex['work'][number];
  card?: State['decisions'][number];
  report?: Report;
};
const pages = {
  today: '今日',
  chat: '对话',
  projects: '项目',
  stars: '收藏',
  ideas: '留存',
  bots: '全部 Bot',
  profile: 'Bot 档案',
};
type Page = keyof typeof pages;
const views = {
  today: 'today',
  chat: 'bot_chat',
  projects: 'project',
  stars: 'favorites',
  ideas: 'drafts',
  bots: 'workspace',
  profile: 'workspace',
};
const tabs = ['近期工作', '对话记录', '成果', '跟进'];
const panels = {
  search: '搜索对话和资料',
  history: '工作动态',
  bots: '选择收件人',
  actions: '输入工具',
  quick: '快捷提问',
  help: '内部预览',
  detail: '查看详情',
  advanced: '事项与交付',
  reports: '报告与复核',
  draft: '编辑草稿',
  assign: '转为项目工作',
  space: '当前空间',
  model: '当前模型',
  conversation: '对话操作',
  bookmark: '个人成果书签',
  branch: '从此处分支',
  resultPreview: '成果预览',
};
type Panel = keyof typeof panels;
const searchTypes = [
  { id: 'all', label: '全部' },
  { id: 'conversations', label: '对话' },
  { id: 'messages', label: '原话' },
  { id: 'work', label: '工作项' },
  { id: 'reports', label: '成果' },
  { id: 'decisions', label: '决定' },
] as const;
type SearchType = (typeof searchTypes)[number]['id'];
const homeWorkflows = [
  ['brief', Sun, '晨晚报'],
  ['inbox', Inbox, '收件箱流程'],
  ['capture', NotebookPen, '记录与分类'],
  ['schedule', Clock, '提醒与日程'],
] as const;
const profileSuggestionIcons = { document: 'source', compare: 'compare', checklist: 'checklist' } as const;
const narrowWorkbenchQuery = '(max-width: 767px)', drawerOverlayQuery = '(max-width: 1120px)';
const mediaSub = (q: string) => (l: () => void) => { const m = matchMedia(q); m.addEventListener('change', l); return () => m.removeEventListener('change', l); };
const subNarrow = mediaSub(narrowWorkbenchQuery), subDrawerOverlay = mediaSub(drawerOverlayQuery);
const useMediaMatch = (q: string, sub: (l: () => void) => () => void) => useSyncExternalStore(sub, () => matchMedia(q).matches, () => false);

function entrySearchType(entry: Entry): SearchType {
  if (entry.message) return 'messages';
  if (entry.work) return 'work';
  if (entry.report) return 'reports';
  if (entry.card) return 'decisions';
  return 'conversations';
}
const labels: Record<string, [string, string]> = {
  bot_cos: ['幕僚长', '统筹进度与决定'],
  bot_researcher: ['研究员', '核对交付与证据'],
  bot_intake: ['需求专员', '整理需求与反馈'],
  bot_engineer: ['工程师', '开发与验证'],
  bot_release: ['发布专员', '检查交付与发布'],
};
const clock = (stamp?: string) =>
  stamp
    ? new Date(stamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : '';
const dateTime = (stamp: string) =>
  new Date(stamp).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
const isPending = (card: State['decisions'][number]) =>
  card.state === 'read' || card.state === 'answer_pending';
function Icon({ icon: Glyph, size = 16 }: { icon: LucideIcon; size?: number }) {
  return (
    <span className="ico" aria-hidden>
      <Glyph size={size} strokeWidth={1.7} />
    </span>
  );
}
function Tool({
  title,
  icon,
  click,
  extra = '',
  size = 17,
  overlayTitleBar,
  disabled = false,
}: {
  title: string;
  icon: LucideIcon;
  click: () => void;
  extra?: string;
  size?: number;
  overlayTitleBar?: boolean;
  disabled?: boolean;
}) {
  return (
    <button className={'ib ' + extra} title={title} aria-label={title} disabled={disabled} onClick={click}
      data-tauri-drag-region={overlayTitleBar ? 'false' : undefined}>
      <Icon icon={icon} size={size} />
    </button>
  );
}
function Avatar({ id }: { id: string }) {
  return (
    <span aria-hidden className={'avatar ' + (id === 'bot_cos' ? 'cos' : 'res')}>
      <Icon icon={id === 'bot_cos' ? Sparkles : id === 'bot_researcher' ? BookOpen : Bot} />
    </span>
  );
}
const resolveModelDtoChannel = (dto: ModelConfigResult) =>
  dto.connectionId === 'conn-offline-stub' || dto.executionChannel == null ? 'offline-stub' : dto.executionChannel;
const version = (s?: string | null) => Number(s?.match(/^(?:run-)?rev-(\d+)$/)?.[1]);
const terminal = (run?: GetRunResult) => !!run && ['completed', 'failed', 'stopped', 'stop_failed'].includes(run.state);
const projectOf = (space?: Wb30Space) => space?.kind === 'project' ? space.projectId : undefined;

function rejection({ status, code, error }: Extract<Wb30ClientResponse<unknown>, { ok: false }>) {
  const d = error.details;
  const machine = [d?.upstreamCode, code].find((value): value is string =>
    typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(value));
  const id = machine ?? 'HTTP_ERROR';
  const reason = status === 429 ? (d?.decision as { humanReason?: unknown })?.humanReason
    : status === 503 ? d?.explicitDowngradeNotice : undefined;
  const safe = typeof reason === 'string' && reason.length <= 240 &&
    !/[{}\x00-\x1f]|token|secret|password|Bearer|sk-|p1tok_|密钥|凭据|[\w-]{24}/i.test(reason)
    ? reason.replaceAll(id, '').trim() : '';
  const fallback = status === 403 ? '权限不足' : status === 409 ? '版本冲突，请重新读取'
    : d?.reason === 'serial_3p_bucket_busy' ? '3p 正忙，请稍后重试'
    : status === 429 ? '配额受限，请稍后重试' : '当前连接或模型不可用，请检查配置';
  return ['发送失败', 'HTTP ' + status, id, safe || fallback].join(' · ');
}
const liveBuckets = new Map([
  ['conn-byos-agy/gemini-4-neon', 'agy/gemini'],
  ['conn-byos-agy/claude-opus-5-5', 'agy/3p'],
  ['conn-byos-grok/grok-4.7', 'grok/grok'],
]);
const maxVer = (a?: number, b?: number) => (a !== undefined && b !== undefined ? Math.max(a, b) : (a ?? b));
function isNetworkFailureError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown; status?: unknown; httpStatus?: unknown; message?: unknown; revoked?: unknown };
  const st = typeof e.status === 'number' ? e.status : typeof e.httpStatus === 'number' ? e.httpStatus : undefined;
  if (e.name === 'AbortError' || e.revoked === true || (st !== undefined && st >= 400)) return false;
  if (e.code === 'NETWORK_ERROR' || st === 0) return true;
  if (err instanceof TypeError || e.name === 'NetworkError' || e.name === 'TimeoutError') return true;
  return typeof e.message === 'string' && !/HTTP\s*[45]\d\d/i.test(e.message) &&
    /network|failed to fetch|load failed|econnrefused|econnreset|err_connection|offline|socket/i.test(e.message);
}

export function UnifiedWorkbench({
  desktopChrome, platformCapabilities, theme: hostTheme, onThemeChange, statusSlot, composerBlockedReason,
  adapter, state, profile, readOnly: hostReadOnly, chromeVariant = 'web', runtimeHealth = 'connected', onRetryRuntime, storyOverlaySlot, disableUrlSync = false,
}: UnifiedWorkbenchProps) {
  const isDesktop = chromeVariant === 'desktop';
  const overlayTitleBar = isDesktop && (desktopChrome?.overlayTitleBar ?? platformCapabilities?.overlayTitleBar ?? true);
  const trafficLightInsets = overlayTitleBar && desktopChrome ? {
    '--wb30-traffic-light-left': desktopChrome.trafficLightInsetLeftPx > 84 ? desktopChrome.trafficLightInsetLeftPx + 'px' : undefined,
    '--wb30-traffic-light-top': desktopChrome.trafficLightTopPx > 44 ? desktopChrome.trafficLightTopPx + 'px' : undefined,
  } as CSSProperties : undefined;
  const isDrawerOverlay = useMediaMatch(drawerOverlayQuery, subDrawerOverlay) && isDesktop;
  const hasStoryOverlay = Boolean(storyOverlaySlot);
  const [cacheAdapter, setCacheAdapter] = useState(adapter);
  const [adapterEpoch, setAdapterEpoch] = useState(0);
  const activeAdapterRef = useRef(adapter);
  const adapterEpochRef = useRef(0);
  const runtimeHealthRef = useRef<WorkbenchRuntimeHealth>(runtimeHealth);
  const committedHealthRef = useRef<WorkbenchRuntimeHealth>(runtimeHealth);
  const networkTripSeqRef = useRef(0);
  const transportTripSeqRef = useRef(0);
  const homeReqSeqRef = useRef(0);
  const committedHomeSeqRef = useRef(0);
  const runtimeRetryInFlightRef = useRef(false);
  const autoRetryQueuedRef = useRef(false);
  const retryQueuedHostRetryRef = useRef(false);
  const [wb30NetworkDisconnected, setWb30NetworkDisconnected] = useState(false);
  const [verifiedConnected, setVerifiedConnected] = useState(() => !isDesktop || runtimeHealth === 'connected');
  const [autoReadbackPending, setAutoReadbackPending] = useState(false);
  const [prevRuntimeHealth, setPrevRuntimeHealth] = useState<WorkbenchRuntimeHealth>(runtimeHealth);
  const [inFlightRunFetches, setInFlightRunFetches] = useState(0);
  const [failedRunSync, setFailedRunSync] = useState<ReadonlySet<string>>(() => new Set());
  const [failedDecisionSync, setFailedDecisionSync] = useState<Readonly<Record<string, string>>>({});
  const isCurrentEpoch = (reqAdapter: HttpCockpitAdapter, reqEpoch: number) =>
    activeAdapterRef.current === reqAdapter && adapterEpochRef.current === reqEpoch;
  const tripNetworkDisconnect = () => {
    if (!isDesktop) return;
    networkTripSeqRef.current += 1;
    transportTripSeqRef.current += 1;
    setWb30NetworkDisconnected(true);
    setVerifiedConnected(false);
    setAutoReadbackPending(false);
  };
  function observeWb30<T>(res: Wb30ClientResponse<T>, reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current, signal?: AbortSignal): Wb30ClientResponse<T> {
    if (isDesktop && !signal?.aborted && isCurrentEpoch(reqAdapter, reqEpoch) && !res.ok && res.status === 0) {
      tripNetworkDisconnect();
    }
    return res;
  }
  async function runWb30<T>(
    reqAdapter: HttpCockpitAdapter, reqEpoch: number, call: () => Promise<Wb30ClientResponse<T>>, signal?: AbortSignal,
  ): Promise<Wb30ClientResponse<T> | undefined> {
    const reqSeq = networkTripSeqRef.current;
    try {
      const res = await call();
      if (!isCurrentEpoch(reqAdapter, reqEpoch)) return undefined;
      if (networkTripSeqRef.current === reqSeq) observeWb30(res, reqAdapter, reqEpoch, signal);
      return res;
    } catch (err) {
      if (!signal?.aborted && isCurrentEpoch(reqAdapter, reqEpoch) && networkTripSeqRef.current === reqSeq && isNetworkFailureError(err)) {
        tripNetworkDisconnect();
      }
      return undefined;
    }
  }
  const runCurrentWb30 = <T,>(call: (a: HttpCockpitAdapter) => Promise<Wb30ClientResponse<T>>, signal?: AbortSignal) => {
    const a = activeAdapterRef.current, e = adapterEpochRef.current;
    return runWb30(a, e, () => call(a), signal);
  };
  const [quickSwitchOpen, setQuickSwitchOpen] = useState(false);
  const [quickQuery, setQuickQuery] = useState('');
  const [quickIndex, setQuickIndex] = useState(0);
  const quickSwitchReturnFocus = useRef<HTMLElement | null>(null);
  const quickSwitchInputRef = useRef<HTMLInputElement>(null);
  const quickSwitchOpenRef = useRef(false);
  quickSwitchOpenRef.current = quickSwitchOpen;
  const composingRef = useRef(false);
  const actions = adapter.ip01Actions;
  const accessBinding = JSON.stringify([state.ip01?.deploymentId, state.ip01?.bootGeneration,
    state.ip01?.state, state.lastRevocationReason, hostReadOnly]);
  const [workspaceRead, setWorkspaceRead] = useState<{
    adapter: HttpCockpitAdapter;
    binding: string;
    index: WorkspaceIndex;
    reports: Report[];
  }>();
  const [threadRead, setThreadRead] = useState<{
    key: string;
    adapter: HttpCockpitAdapter;
    binding: string;
    data: Awaited<ReturnType<HttpCockpitAdapter['readThread']>>;
  }>();
  const visibleWorkspace = workspaceRead?.adapter === adapter && workspaceRead.binding === accessBinding
    ? workspaceRead : undefined;
  const index = visibleWorkspace?.index;
  const reports = visibleWorkspace?.reports ?? [];
  const [failed, setFailed] = useState(false);
  const [revision, reload] = useState(0);
  const [page, setPage] = useState<Page>('today');
  const [panel, setPanel] = useState<Panel>();
  const [homePanel, setHomePanel] = useState<'brief' | HomeDecisionReference>();
  const [homeExpanded, setHomeExpanded] = useState(false);
  const [decisionIntent, setDecisionIntent] = useState<{ decision: HomeDecisionReference; optionId: string }>();
  const [turnPanel, setTurnPanel] = useState<{ mode: 'source' | 'run' | 'plan' | 'context'; source?: ChatMessageRef }>();
  const [turnTab, setTurnTab] = useState<TurnDetailTab>('evidence');
  const returnFocus = useRef<HTMLElement | null>(null);
  const homeMenu = useRef<HTMLDivElement>(null);
  const homeMenuId = useId();
  function show(next?: Panel, trigger?: HTMLElement) {
    if (trigger) returnFocus.current = trigger;
    setPanel(next);
    setHomePanel(undefined);
    setDecisionIntent(undefined);
    setTurnPanel(undefined);
  }
  function closePanel() {
    show();
    requestAnimationFrame(() => returnFocus.current?.isConnected && returnFocus.current.focus());
  }
  const [homePage, setHomePage] = useState<HomePage>('overview');
  const [inboxFilter, setInboxFilter] = useState<HomeInboxFilter>('all');
  const [taskFilter, setTaskFilter] = useState<HomeTaskFilter>('all');
  const [directoryView, setDirectoryView] = useState<BotDirectoryView>({ tab: 'enabled', query: '' });
  const [createRequest, setCreateRequest] = useState<BotDirectoryCreateRequest | null>(null);
  const [profileBotId, setProfileBotId] = useState<string>();
  const [profileTab, setProfileTab] = useState<BotProfileTab>('overview');
  const [threadFailed, setThreadFailed] = useState(false);
  const [messageTarget, setMessageTarget] = useState<string>();
  const [newChatSpace, setNewChatSpace] = useState<Wb30Space>({ kind: 'personal' });
  const [returnDecisionRef, setReturnDecisionRef] = useState<{
    readonly decision: HomeDecisionReference;
    readonly title?: string;
    readonly conversationId: string;
  }>();
  const [bookmarkTitle, setBookmarkTitle] = useState('');
  const [wb30Home, setWb30Home] = useState<GetHomeResult>();
  const [wb30HomeError, setWb30HomeError] = useState(false);
  const [wb30Directory, setWb30Directory] = useState<{
    bots: GetBotsResult;
    templates: GetBotTemplatesResult;
  }>();
  const [wb30BotOverviews, setWb30BotOverviews] = useState<Record<string, GetBotOverviewResult>>({});
  const [wb30BotRoles, setWb30BotRoles] = useState<Record<string, ProfileRead<GetBotRoleViewResult>>>({});
  const [wb30BotAccess, setWb30BotAccess] = useState<Record<string, ProfileRead<AccessViewResult>>>({});
  const [wb30BotAccessAudits, setWb30BotAccessAudits] = useState<Record<string, ProfileRead<AccessAuditResult>>>({});
  const [wb30BotModels, setWb30BotModels] = useState<Record<string, ProfileRead<ModelConfigResult>>>({});
  const [wb30BotUsages, setWb30BotUsages] = useState<Record<string, ProfileRead<BotUsageResult>>>({});
  const [wb30BotKnowledge, setWb30BotKnowledge] = useState<Record<string, ProfileRead<GetBotKnowledgeProjectionResult>>>({});
  const [wb30BotKnowledgeAudits, setWb30BotKnowledgeAudits] = useState<Record<string, ProfileRead<GetBotPreferenceAuditResult>>>({});
  const [wb30ContextKnowledge, setWb30ContextKnowledge] = useState<Record<string, readonly Wb30BotLibraryRef[]>>({});
  const [profileReloadVersion, setProfileReloadVersion] = useState(0);
  const profileLeaveGuardRef = useRef<ProfileLeaveGuard | null>(null);
  const [wb30Conversations, setWb30Conversations] = useState<Record<string, Wb30ThreadConversationResult>>({});
  const [wb30DecisionSources, setWb30DecisionSources] = useState<Record<string, GetDecisionSourceResult>>({});
  const [wb30Runs, setWb30Runs] = useState<Record<string, GetRunResult>>({});
  const [wb30Evidence, setWb30Evidence] = useState<Record<string, GetMessageEvidenceResult>>({});
  const [wb30Plans, setWb30Plans] = useState<Record<string, GetArtifactPlanResult>>({});
  const latestPlanRevisionRef = useRef<Record<string, string>>({});
  const [retainedPlanDraftsByConv, setRetainedPlanDraftsByConv] = useState<Record<string, readonly TaskPreview[]>>({});
  const [resultSave, setResultSave] = useState<ChatResultSave>();
  const [savedResultsByKey, setSavedResultsByKey] = useState<
    Record<string, { readonly artifactId: string; readonly projectId: string; readonly label: string }>
  >({});
  const [previewResult, setPreviewResult] = useState<{
    readonly title: string;
    readonly revision: string;
    readonly excerpt: string;
  }>();
  const [resultSaveErrorAlert, setResultSaveErrorAlert] = useState('');
  const [stagedContextRevisions, setStagedContextRevisions] = useState<Record<string, string>>({});
  type Accepted = Extract<Awaited<ReturnType<typeof adapter.wb30.createTurn>>, { ok: true }>['data'] & {
    space: Wb30Space;
    botId: string;
  };
  const [accepted, setAccepted] = useState<Record<string, Accepted>>({});
  const reads = useRef(new Map<string, number>());
  const [terminalReads, setTerminalReads] = useState<Record<string, 'reading' | 'checked' | 'failed'>>({});
  type Recovery = { dest: ChatDestination; id: string; revision: string; reading?: boolean };
  const [recoveries, setRecoveries] = useState<Record<string, Recovery | undefined>>({});
  const minRevision = useRef(new Map<string, string>());
  const latestConversations = useRef(new Map<string, Wb30ThreadConversationResult>());
  const justRecovered = useRef<Wb30ThreadConversationResult | undefined>(undefined);
  const [partial, setPartial] = useState<{ key: string; text: string }>();
  const [gate] = useState(() =>
    createChatSubmissionGate({
      onClearCommittedDraft: ({ destination: dest, draftRevision }) => {
        setInputs((old) => {
          const draft = old[dest.draftId];
          return String(draft?.revision ?? 0) === draftRevision
            ? { ...old, [dest.draftId]: { revision: (draft?.revision ?? 0) + 1, text: '' } }
            : old;
        });
      },
    }),
  );
  const dispatchTarget = useRef<string>(undefined);
  const [threadReadVersion, rerenderThread] = useState(0);

  const [flow, display] = useState<ActiveFlow>();
  const [source, setSource] = useState<Message>();
  const [sourceKey, setSourceKey] = useState<string>();
  const [workTitle, rename] = useState('');
  const [spotlight, highlight] = useState<string>();
  const [selected, select] = useState<Entry>();
  const [threadMsgs, setThreadMsgs] = useState<readonly Message[]>();
  const [tab, setTab] = useState(0);
  const [filter, setFilter] = useState('');
  const [find, setFind] = useState('');
  const [searchType, setSearchType] = useState<SearchType>('all');
  const [searchBotIds, setSearchBotIds] = useState<string[]>([]);
  const [matches, setMatches] = useState<Entry[]>([]);
  const [looking, setLooking] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [expanded, expand] = useState(true);
  const handledLegacyHash = useRef('');
  const [localDark, setDark] = useState(false);
  const dark = hostTheme ? hostTheme === 'dark' : localDark;
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [drafts, setDrafts] = useState<Array<Draft & { botId: string }>>();
  const [editing, edit] = useState<Draft & { botId: string }>();
  const [draftText, writeDraft] = useState('');
  const [stars, setStars] = useState<string[]>([]);
  const [later, setLater] = useState<string[]>([]);
  const [inputs, setInputs] = useState<Record<string, { text: string; revision: number }>>({});
  const [target, choose] = useState(
    state.bots.find((b) => b.id === 'bot_cos' && isAvailableBot(b))?.id ??
      state.bots.find((b) => isAvailableBot(b))?.id ??
      '',
  );
  const [selectedThreadId, setThreadId] = useState<string>();
  const stream = useRef<HTMLDivElement>(null);
  const chatRegion = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const lock = useRef(false);
  const positions = useRef<Partial<Record<Page, number>>>({});
  const stamp = useRef(new Date());
  const legacyBots = state.bots;
  const wb30BotMap = new Map<string, Wb30BotSummary>(
    (wb30Directory?.bots.items ?? []).map((item) => [item.botId, item]),
  );
  const wb30BotFor = (id: string) => wb30BotMap.get(id);
  const resolveCanonicalBotId = (rawBotId: string): string => {
    if (wb30BotMap.has(rawBotId) || wb30BotMap.size === 0) return rawBotId;
    const legacyName = labels[rawBotId]?.[0] ?? legacyBots.find((b) => b.id === rawBotId)?.name;
    if (legacyName) {
      const matched = (wb30Directory?.bots.items ?? []).find(
        (b) => b.name === legacyName || formatBotDisplayMeta(b.botId, b.name, b.responsibility).name === legacyName,
      );
      if (matched) return matched.botId;
    }
    return rawBotId;
  };
  const bots =
    wb30Directory && wb30Directory.bots.items.length > 0
      ? wb30Directory.bots.items.map((item) => {
          const existing = legacyBots.find((b) => b.id === item.botId);
          if (existing) return existing;
          const mappedStatus: State['bots'][number]['status'] =
            item.runtime === 'running' || item.runtime === 'waiting_human' || item.runtime === 'offline'
              ? item.runtime
              : 'idle';
          return {
            id: item.botId,
            name: item.name,
            roleLabel: item.responsibility || '项目成员',
            status: mappedStatus,
            pendingNeedsYouCount: 0,
            activeSessionId: `wb30_${item.botId}`,
            ownsSingleActiveSlot: false,
          };
        })
      : legacyBots;
  const botDisplayMeta = (id: string, rawName?: string | null, rawResp?: string | null) => {
    const wb30Bot = wb30BotFor(id);
    const matchedBot = bots.find((b) => b.id === id) ?? legacyBots.find((b) => b.id === id);
    const candidateName = rawName ?? wb30Bot?.name ?? matchedBot?.name ?? labels[id]?.[0];
    const candidateResp = rawResp ?? (wb30Bot?.responsibility || matchedBot?.roleLabel);
    const meta = formatBotDisplayMeta(id, candidateName, candidateResp);
    return {
      name: meta.name || labels[id]?.[0] || id,
      responsibility: meta.responsibility || labels[id]?.[1] || '项目成员',
    };
  };
  const normalizeBotSummary = (dto: Wb30BotSummary): Wb30BotSummary => {
    const meta = formatBotDisplayMeta(dto.botId, dto.name, dto.responsibility);
    return { ...dto, name: meta.name, responsibility: meta.responsibility };
  };
  const name = (id: string) => botDisplayMeta(id).name;
  const role = (id: string) => botDisplayMeta(id).responsibility;
  const project = index?.projectId
    ? formatSpaceDisplayName({ kind: 'project', projectId: index.projectId }, index.projectId, profile.projectName)
    : profile.projectName
      ? formatSpaceDisplayName({ kind: 'project', projectId: profile.projectName })
      : '当前项目';
  const spaceLabelOf = (s: Wb30Space): string =>
    formatSpaceDisplayName(s, index?.projectId, project);
  const actorDisplayName = (authorId: string): string => {
    const normalized = formatActorDisplayName(authorId, profile.displayName, index?.preferenceScope);
    return normalized && normalized !== authorId.trim() ? normalized : name(authorId);
  };
  const formatAttachmentRange = (sheet: string, range: Wb30AttachmentRange): string =>
    range.kind === 'rows' ? `${sheet} ${range.from}–${range.to}` : `${sheet} ${range.a1}`;
  const recipient = bots.find((b) => b.id === target);
  const wb30Recipient = wb30BotFor(target);
  const selectedScope = selectedThreadId ? (wb30Conversations[selectedThreadId] ?? accepted[selectedThreadId])?.space : undefined;
  const threadId = page !== 'projects' || (index?.projectId && projectOf(selectedScope) === index.projectId)
    ? selectedThreadId : undefined;
  const activeWb30Conversation = threadId ? wb30Conversations[threadId] : undefined;
  const wb30ThreadSummaries = Object.values(wb30Conversations).map(
    ({ conversationId, botId, title, updatedAt, space }) => ({ conversationId, botId, title, updatedAt, space }),
  );
  const mergedThreadMap = new Map<string, Thread & { space?: Wb30Space }>();
  for (const item of index?.threads ?? []) {
    if (reads.current.has('denied:' + item.conversationId)) continue;
    mergedThreadMap.set(item.conversationId, {
      ...item,
      botId: resolveCanonicalBotId(item.botId),
    });
  }
  for (const item of wb30ThreadSummaries) mergedThreadMap.set(item.conversationId, item);
  const threads = Array.from(mergedThreadMap.values());
  function findThread(id: string | undefined, botId: string) {
    return threads.find(t => t.conversationId === id &&
      (t.botId === botId || resolveCanonicalBotId(t.botId) === botId));
  }
  const targetThread = findThread(threadId, target);
  const activeSpace: Wb30Space =
    activeWb30Conversation?.space ??
    (threadId ? accepted[threadId]?.space : undefined) ??
    targetThread?.space ??
    (index?.projectId && (threadId || page === 'projects')
      ? { kind: 'project', projectId: index.projectId }
      : newChatSpace);
  const activeSpaceKey =
    activeSpace.kind === 'project' ? `project:${activeSpace.projectId}` : 'personal';
  const scope = 'opcorbit:' + state.ip01?.deploymentId + ':' + index?.preferenceScope;
  const agendaScope = scope + ':' + index?.projectId;
  const draftKeyFor = (botId: string, convId?: string | null, spaceKey = activeSpaceKey) =>
    toWb30DraftId(
      convId
        ? JSON.stringify([agendaScope, botId, convId])
        : JSON.stringify([agendaScope, spaceKey, botId, null]),
    );
  const inputKey = draftKeyFor(target, threadId ?? null);
  const typed = inputs[inputKey]?.text ?? '';
  const text = (value: string) => updateDraft(inputKey, value);
  function updateDraft(key: string, value: string) {
    setInputs((old) => ({
      ...old,
      [key]: { text: value, revision: (old[key]?.revision ?? 0) + 1 },
    }));
  }
  const [agendaNotice] = useState(() => (message: string) => setNotice(
    message === '已保存到项目成果，保留原话链接。' ? '个人成果书签已保存在此浏览器，保留原话链接。' : message,
  ));
  const agenda = useAgenda(agendaScope, agendaNotice);
  const plans = agenda.notes.filter((n) => n.kind === 'plan');
  const saved = agenda.notes.filter((n) => n.kind === 'result');
  const readOnly = Boolean(hostReadOnly) || state.ip01?.state === 'readonly_pending_verification' || Boolean(state.lastRevocationReason);
  const runtimeWriteLocked = isDesktop && (runtimeHealth === 'disconnected' || runtimeHealth === 'reconnecting' || wb30NetworkDisconnected || !verifiedConnected);
  // A temporary channel lock must not change accessBinding or the draft key.
  const writeLocked = readOnly || runtimeWriteLocked || Boolean(composerBlockedReason);
  const canEditDraft = Boolean(!writeLocked && index && !failed && isAvailableBot(recipient, wb30Recipient));
  useLayoutEffect(() => {
    if (isDesktop) return adapter.subscribeDraftRevocation?.(() => setInputs({}));
  }, [adapter, isDesktop]);
  const readyToSend = isDispatchableBot(recipient, wb30Recipient) && canEditDraft && (page !== 'projects' || !!index?.projectId);
  const currentPolicyEpoch = state.decisions[0]?.policyEpoch ?? wb30Recipient?.policyEpoch ?? 1;
  const makeWb30OperationId = (prefix: string) =>
    `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const prefetchedModelsRef = useRef<{ adapter: HttpCockpitAdapter; keys: Set<string> }>({ adapter, keys: new Set() });
  const prefetchedRunsRef = useRef<{ adapter: HttpCockpitAdapter; keys: Set<string> }>({ adapter, keys: new Set() });
  const prefetchedDecisionSourcesRef = useRef<{ adapter: HttpCockpitAdapter; keys: Set<string> }>({ adapter, keys: new Set() });
  const wasLockedOrUnverified = isDesktop && (prevRuntimeHealth !== 'connected' || runtimeHealth !== 'connected' || wb30NetworkDisconnected || !verifiedConnected);
  if (prevRuntimeHealth !== runtimeHealth) {
    setPrevRuntimeHealth(runtimeHealth);
    if (isDesktop) { setVerifiedConnected(false); setAutoReadbackPending(runtimeHealth === 'connected'); }
  }
  if (cacheAdapter !== adapter) {
    setCacheAdapter(adapter); setAdapterEpoch((e) => e + 1);
    setWorkspaceRead(undefined); setThreadRead(undefined); setFailed(false); setThreadFailed(false);
    setWb30Home(undefined); setWb30HomeError(false); setWb30Directory(undefined); setWb30Conversations({});
    setWb30DecisionSources({}); setWb30Runs({}); setWb30Evidence({}); setWb30Plans({});
    setWb30ContextKnowledge({}); setAccepted({}); setPartial(undefined);
    setWb30BotModels({}); setWb30BotOverviews({}); setWb30BotRoles({}); setWb30BotAccess({});
    setWb30BotAccessAudits({}); setWb30BotUsages({}); setWb30BotKnowledge({}); setWb30BotKnowledgeAudits({});
    setRetainedPlanDraftsByConv({}); setResultSave(undefined); setSavedResultsByKey({});
    setPreviewResult(undefined); setResultSaveErrorAlert(''); setStagedContextRevisions({});
    setDrafts(undefined); setThreadMsgs(undefined); setMatches([]); setCreateRequest(null);
    setInFlightRunFetches(0); setFailedRunSync(new Set()); setFailedDecisionSync({});
    setWb30NetworkDisconnected(false);
    setVerifiedConnected(!wasLockedOrUnverified); setAutoReadbackPending(wasLockedOrUnverified && runtimeHealth === 'connected');
  }
  useLayoutEffect(() => {
    runtimeHealthRef.current = runtimeHealth;
    if (isDesktop && committedHealthRef.current !== runtimeHealth && runtimeHealth !== 'connected') {
      networkTripSeqRef.current += 1;
      // Only a fresh disconnect can queue another generation after a failed read.
      if (runtimeHealth === 'disconnected' && runtimeRetryInFlightRef.current) autoRetryQueuedRef.current = true;
    }
    committedHealthRef.current = runtimeHealth;
  }, [isDesktop, runtimeHealth]);
  useLayoutEffect(() => {
    if (activeAdapterRef.current === adapter && adapterEpochRef.current === adapterEpoch) return;
    activeAdapterRef.current = adapter; adapterEpochRef.current = adapterEpoch;
    networkTripSeqRef.current += 1; committedHomeSeqRef.current = 0;
    runtimeRetryInFlightRef.current = false; autoRetryQueuedRef.current = false; retryQueuedHostRetryRef.current = false;
    prefetchedModelsRef.current = { adapter, keys: new Set() };
    prefetchedRunsRef.current = { adapter, keys: new Set() };
    prefetchedDecisionSourcesRef.current = { adapter, keys: new Set() };
    latestPlanRevisionRef.current = {}; agenda.edit(undefined);
  }, [adapter, adapterEpoch]);
  useEffect(() => { if (runtimeWriteLocked) { agenda.edit(undefined); setCreateRequest(null); } }, [runtimeWriteLocked]);
  const latestRunIdByConv: Record<string, string> = {};
  for (const data of Object.values(accepted)) latestRunIdByConv[data.conversationId] = data.runId;
  for (const conv of Object.values(wb30Conversations)) {
    const latest = conv.messages.findLast(m => m.role === 'user' && m.runId)?.runId;
    if (latest && !(version(conv.revision) < version(accepted[conv.conversationId]?.receipt.revision))) {
      latestRunIdByConv[conv.conversationId] = latest;
    }
  }
  const latestThreadRunId = threadId ? latestRunIdByConv[threadId] : undefined;
  const latestThreadRun = latestThreadRunId ? wb30Runs[latestThreadRunId] : undefined;
  const receipt = threadId ? accepted[threadId] : undefined;
  const activeChannelMeta = latestThreadRun ?? (receipt?.runId === latestThreadRunId ? receipt : undefined);
  const targetBotModelRead = target ? wb30BotModels[target] : undefined;
  const targetBotModelChannel =
    targetBotModelRead?.status === 'ready' ? resolveModelDtoChannel(targetBotModelRead.value) : undefined;
  const ip01OfflineOnly = Boolean(
    state.ip01 && (!state.ip01.channels?.length || state.ip01.channels.every((ch) => ch === 'offline-stub')),
  );
  const actualExecutionChannel =
    activeChannelMeta?.actualExecutionChannel ??
    targetBotModelChannel ??
    (ip01OfflineOnly ? 'offline-stub' : state.executionMode);
  const isOfflineStubChannel = actualExecutionChannel === 'offline-stub';
  const executionChannel: ChatExecutionChannelInfo = {
    configuredModelId: activeChannelMeta?.configuredModelId ?? state.engineSelection.model,
    actualChannel: actualExecutionChannel,
    actualModelVersion:
      activeChannelMeta?.actualModelVersion ?? (isOfflineStubChannel ? 'offline-stub-v1' : undefined),
  };
  useEffect(() => {
    if (!isDesktop || runtimeWriteLocked || state.ip01 || !index || !target || wb30BotModels[target]) return;
    const projectId = index.projectId;
    const key = `${projectId ?? ''}:${target}:${revision}`;
    if (prefetchedModelsRef.current.keys.has(key)) return;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    prefetchedModelsRef.current.keys.add(key);
    let live = true, settled = false;
    void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getBotModel(target, projectId ? { kind: 'project', projectId } : undefined)).then((res) => {
      settled = true;
      if (live && res && isCurrentEpoch(reqAdapter, reqEpoch)) {
        setWb30BotModels((prev) => ({ ...prev, [target]: res.ok ? { status: 'ready', value: res.data } : { status: 'error', message: res.message } }));
      }
    });
    return () => { live = false; if (!settled && prefetchedModelsRef.current.adapter === reqAdapter) prefetchedModelsRef.current.keys.delete(key); };
  }, [adapter, isDesktop, runtimeWriteLocked, state.ip01, index, target, revision, wb30BotModels]);
  function mergeRuns(updates: ReadonlyArray<readonly [string, GetRunResult]>) {
    setWb30Runs(prev => {
      const next = { ...prev };
      let changed = false;
      for (const [id, run] of updates) {
        const old = next[id];
        if (id !== run.runId || (terminal(old) && !terminal(run)) || version(old?.revision) > version(run.revision)
          || JSON.stringify(old) === JSON.stringify(run)) continue;
        next[id] = run;
        changed = true;
      }
      return changed ? next : prev;
    });
  }
  const users = activeWb30Conversation?.messages.filter(m => m.role === 'user').map(m => m.runId) ?? [];
  const answered = new Set(activeWb30Conversation?.messages.filter(m => m.role === 'assistant').map(m => m.runId));
  const trackedRunIds = Array.from(new Set([latestThreadRunId,
    ...(isDesktop ? [state.activeRunId, ...Object.values(latestRunIdByConv), ...users.filter(id => !answered.has(id))] : []),
  ].filter((id): id is string => Boolean(id?.trim())))).sort();
  const trackedRunIdsSig = trackedRunIds.join('|');
  useEffect(() => {
    if (runtimeWriteLocked) return;
    const missing = trackedRunIds.filter((id) => !wb30Runs[id] && !prefetchedRunsRef.current.keys.has(`${id}:${revision}`));
    if (missing.length === 0) return;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    for (const id of missing) prefetchedRunsRef.current.keys.add(`${id}:${revision}`);
    let active = true;
    const appliedIds = new Set<string>();
    const finishFlight = () => {
      if (!active) return;
      active = false;
      if (isCurrentEpoch(reqAdapter, reqEpoch)) setInFlightRunFetches((n) => Math.max(0, n - 1));
    };
    setInFlightRunFetches((n) => n + 1);
    void Promise.all(missing.map(async (runId) => {
      const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getRun(runId));
      return res?.ok ? ([runId, res.data] as const) : ([runId, null] as const);
    })).then((results) => {
      if (!active || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
      finishFlight();
      const updates: Array<readonly [string, GetRunResult]> = [], failedIds: string[] = [];
      for (const [runId, data] of results) {
        if (data) { updates.push([runId, data]); appliedIds.add(runId); }
        else failedIds.push(runId);
      }
      if (updates.length) mergeRuns(updates);
      if (failedIds.length > 0 || updates.length > 0) {
        setFailedRunSync((prev) => {
          const next = new Set(prev);
          for (const id of failedIds) next.add(`${id}:${revision}`);
          for (const [id] of updates) next.delete(`${id}:${revision}`);
          return next;
        });
      }
    });
    return () => {
      finishFlight();
      if (prefetchedRunsRef.current.adapter === reqAdapter) {
        for (const id of missing) if (!appliedIds.has(id)) prefetchedRunsRef.current.keys.delete(`${id}:${revision}`);
      }
    };
  }, [adapter, trackedRunIdsSig, revision, runtimeWriteLocked]);
  const activeRunIdsToPoll = isDesktop && !runtimeWriteLocked
    ? Object.values(wb30Runs).filter(run => !terminal(run)).map(r => r.runId).sort()
    : [];
  const activeRunPollSig = activeRunIdsToPoll.join('|');
  useEffect(() => {
    if (!isDesktop || runtimeWriteLocked || activeRunIdsToPoll.length === 0) return;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    let live = true, inFlight = false;
    const timer = window.setInterval(() => {
      if (!live || inFlight || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
      inFlight = true;
      void Promise.all(activeRunIdsToPoll.map(async (runId) => {
        const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getRun(runId));
        return res?.ok ? ([runId, res.data] as const) : null;
      })).then((results) => {
        if (!live || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
        mergeRuns(results.filter(e => e !== null));
      }).finally(() => { inFlight = false; });
    }, 4000);
    return () => { live = false; window.clearInterval(timer); };
  }, [adapter, isDesktop, runtimeWriteLocked, activeRunPollSig]);
  const pendingDecisionPrefetchList: ReadonlyArray<{ readonly id: string; readonly expectedVersion: number | undefined; readonly key: string }> = isDesktop
    ? (() => {
        const list: Array<{ id: string; expectedVersion: number | undefined; key: string }> = [], seen = new Set<string>();
        const homeItems = wb30Home?.decisions ?? [], homeById = new Map(homeItems.map((i) => [i.decisionId, i]));
        for (const item of homeItems) {
          if (item.deferred || (item.state !== 'pending' && item.state !== 'needs_evidence') || !item.hasVerifiedOriginalSource) continue;
          const legacy = state.decisions.find((d) => d.id === item.decisionId);
          if (legacy && legacy.state !== 'read' && legacy.state !== 'answer_pending') continue;
          const expectedVersion = maxVer(item.decisionVersion, legacy?.version);
          seen.add(item.decisionId);
          list.push({ id: item.decisionId, expectedVersion, key: `${item.decisionId}:v${expectedVersion ?? 0}:${revision}` });
        }
        for (const card of state.decisions) {
          if (seen.has(card.id) || homeById.has(card.id) || (card.state !== 'read' && card.state !== 'answer_pending')) continue;
          seen.add(card.id);
          list.push({ id: card.id, expectedVersion: card.version, key: `${card.id}:v${card.version ?? 0}:${revision}` });
        }
        return list;
      })()
    : [];
  const pendingDecisionPrefetchSig = pendingDecisionPrefetchList.map((item) => item.key).join('|');
  useEffect(() => {
    if (!isDesktop || runtimeWriteLocked || pendingDecisionPrefetchList.length === 0) return;
    const toFetch = pendingDecisionPrefetchList.filter((item) => !prefetchedDecisionSourcesRef.current.keys.has(item.key));
    if (toFetch.length === 0) return;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    for (const item of toFetch) prefetchedDecisionSourcesRef.current.keys.add(item.key);
    let cancelled = false;
    const appliedKeys = new Set<string>();
    void Promise.all(toFetch.map(async (item) => {
      const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getDecisionSource(item.id));
      return { item, data: res?.ok ? res.data : null };
    })).then((results) => {
      if (cancelled || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
      const updates: Array<{ item: (typeof toFetch)[number]; data: GetDecisionSourceResult }> = [];
      const failedItems: Array<(typeof toFetch)[number]> = [];
      for (const entry of results) {
        if (entry.data) { updates.push({ item: entry.item, data: entry.data }); appliedKeys.add(entry.item.key); }
        else failedItems.push(entry.item);
      }
      if (updates.length > 0) setWb30DecisionSources((prev) => ({ ...prev, ...Object.fromEntries(updates.map((u) => [u.item.id, u.data])) }));
      if (updates.length > 0 || failedItems.length > 0) {
        setFailedDecisionSync((prev) => {
          const next = { ...prev };
          for (const u of updates) delete next[u.item.id];
          for (const f of failedItems) next[f.id] = f.key;
          return next;
        });
      }
    });
    return () => {
      cancelled = true;
      if (prefetchedDecisionSourcesRef.current.adapter === reqAdapter) {
        for (const item of toFetch) if (!appliedKeys.has(item.key)) prefetchedDecisionSourcesRef.current.keys.delete(item.key);
      }
    };
  }, [adapter, isDesktop, pendingDecisionPrefetchSig, runtimeWriteLocked]);
  useEffect(() => {
    if (target && bots.some((b) => b.id === target)) return;
    if (target) {
      const canonical = resolveCanonicalBotId(target);
      if (canonical !== target && bots.some((b) => b.id === canonical)) {
        choose(canonical);
        return;
      }
    }
    const firstAvailable = bots.find((b) => isAvailableBot(b, wb30BotFor(b.id)));
    if (firstAvailable) choose(firstAvailable.id);
  }, [target, bots, wb30Directory]);
  const launch: Launch = (flow, step = 0, context) => {
    if (!hasStoryOverlay) return;
    show();
    display({
      flow,
      step,
      context: context ?? {
        label:
          page === 'chat'
            ? name(target) + ' · ' + (targetThread?.title ?? '新会话原型')
            : page === 'projects'
              ? project
              : '今日 · ' + project,
      },
    });
  };
  useEffect(() => {
    if (disableUrlSync || !index) return;
    function route() {
      const hash = location.hash.slice(1);
      if (!hash) { handledLegacyHash.current = ''; return; }
      if (!/^(US-\d{3}|stories)$/.test(hash) || handledLegacyHash.current === hash) return;
      handledLegacyHash.current = hash;
      const id = Number(hash.slice(3)),
        dest = legacyDestination(id);
      if (dest) {
        go(dest.surface);
        launch(dest.flow, dest.step, { label: dest.surface === 'chat' ? name(target) : project });
      } else if (id === 3) show('search');
      else if (id === 46) show('advanced');
      else if (id === 15 || id === 48) {
        go('projects');
        setTab(1);
      } else if ([13, 14, 71, 86, 124].includes(id)) chat(target, targetThread);
      else go('today');
    }
    route();
    window.addEventListener('hashchange', route);
    return () => window.removeEventListener('hashchange', route);
  }, [disableUrlSync, index, target, targetThread]);
  const query = (panel === 'search' ? find : page === 'projects' ? filter : '').trim().toLowerCase();
  const canSearchMessages = panel !== 'search' || searchType === 'all' || searchType === 'messages';
  const current = Boolean(index && targetThread && state.activeBotId === target &&
    matchesThread(state.activeSourceScope, index.projectId, targetThread));
  const messages = current ? state.messages : [];
  const showError = () => setNotice('未能核实操作结果，请检查连接并刷新记录。');
  const savePref = (key: string, items: string[]) => {
    try {
      localStorage.setItem(scope + key, JSON.stringify(items));
      return true;
    } catch {
      setNotice('浏览器无法保存偏好设置。');
      return false;
    }
  };
  function toggle(key: string, kind: 'stars' | 'later') {
    if (writeLocked) return false;
    const list = kind === 'stars' ? stars : later;
    const next = list.includes(key) ? list.filter((x) => x !== key) : [...list, key];
    if (!savePref(kind, next)) return false;
    (kind === 'stars' ? setStars : setLater)(next);
    return true;
  }
  const commitWb30Home = (reqAdapter: HttpCockpitAdapter, reqEpoch: number, hSeq: number, tSeq: number, home: GetHomeResult) => {
    if (isCurrentEpoch(reqAdapter, reqEpoch) && tSeq === networkTripSeqRef.current && hSeq >= committedHomeSeqRef.current) {
      committedHomeSeqRef.current = hSeq;
      setWb30Home(home); setWb30HomeError(false);
    }
  };
  async function verifyRuntimeConnection(invokeHostRetry: boolean): Promise<void> {
    if (!isDesktop) return;
    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
    const manualRetryQueuedRef = retryQueuedHostRetryRef;
    if (runtimeRetryInFlightRef.current) {
      if (invokeHostRetry) manualRetryQueuedRef.current = true;
      return;
    }
    runtimeRetryInFlightRef.current = true;
    try {
      if (invokeHostRetry) await onRetryRuntime?.();
      if (!isCurrentEpoch(reqAdapter, reqEpoch)) return;
      const seq = networkTripSeqRef.current, tTripSeq = transportTripSeqRef.current;
      autoRetryQueuedRef.current = false; // This read covers the host transition up to this sample.
      const idxData = await reqAdapter.workspaceIndex();
      if (!isCurrentEpoch(reqAdapter, reqEpoch)) return;
      const hSeq = ++homeReqSeqRef.current;
      const homeRes = await reqAdapter.wb30.getHome({ day: agenda.today, tz: 'Asia/Shanghai' });
      if (!isCurrentEpoch(reqAdapter, reqEpoch)) return;
      observeWb30(homeRes, reqAdapter, reqEpoch);
      if (idxData && homeRes.ok && networkTripSeqRef.current === seq && runtimeHealthRef.current === 'connected' && !manualRetryQueuedRef.current) {
        commitWb30Home(reqAdapter, reqEpoch, hSeq, seq, homeRes.data);
        setWb30NetworkDisconnected(false);
        setVerifiedConnected(true);
        setAutoReadbackPending(false);
        reload((r) => r + 1);
      } else if (idxData && homeRes.ok && runtimeHealthRef.current === 'connected' && networkTripSeqRef.current !== seq && transportTripSeqRef.current === tTripSeq) {
        autoRetryQueuedRef.current = true;
      } else if (!manualRetryQueuedRef.current) {
        setAutoReadbackPending(false);
      }
    } catch (err) {
      if (isCurrentEpoch(reqAdapter, reqEpoch)) {
        if (isNetworkFailureError(err)) tripNetworkDisconnect();
        else if (!manualRetryQueuedRef.current) setAutoReadbackPending(false);
      }
    } finally {
      if (isCurrentEpoch(reqAdapter, reqEpoch)) {
        runtimeRetryInFlightRef.current = false;
        const manual = manualRetryQueuedRef.current;
        const auto = autoRetryQueuedRef.current && runtimeHealthRef.current === 'connected';
        manualRetryQueuedRef.current = false;
        autoRetryQueuedRef.current = false;
        if (manual || auto) void verifyRuntimeConnection(manual);
      }
    }
  }
  useEffect(() => {
    if (isDesktop && autoReadbackPending && runtimeHealth === 'connected' && !verifiedConnected) {
      void verifyRuntimeConnection(false);
    }
  }, [isDesktop, autoReadbackPending, runtimeHealth, verifiedConnected, adapter, adapterEpoch]);
  useEffect(() => {
    let live = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    const skipPassiveHome = isDesktop && (runtimeHealthRef.current !== 'connected' || autoReadbackPending);
    void Promise.all([
      reqAdapter.workspaceIndex(),
      actions.listReports(),
      revision ? reqAdapter.hydrateWorkspace() : null,
    ])
      .then(([data, result]) => {
        if (!live || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
        setWorkspaceRead({ adapter: reqAdapter, binding: accessBinding, index: data, reports: result.reports });
        setFailed(false);
        if (isDesktop && runtimeHealthRef.current !== 'connected') return;
        const space: Wb30Space = { kind: 'project', projectId: data.projectId };
        const hSeq = ++homeReqSeqRef.current, tSeq = networkTripSeqRef.current;
        void Promise.all([
          skipPassiveHome ? Promise.resolve(undefined) : runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getHome({ day: agenda.today, tz: 'Asia/Shanghai' })),
          runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.listBots({ space })),
          runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.listBotTemplates()),
        ]).then(([homeRes, botsRes, tplRes]) => {
          if (!live || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
          if (homeRes) {
            if (homeRes.ok) commitWb30Home(reqAdapter, reqEpoch, hSeq, tSeq, homeRes.data);
            else if (tSeq === networkTripSeqRef.current && hSeq >= committedHomeSeqRef.current) setWb30HomeError(true);
          }
          if (botsRes?.ok && tplRes?.ok) setWb30Directory({ bots: botsRes.data, templates: tplRes.data });
        });
      })
      .catch((err: unknown) => {
        if (!live || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
        setFailed(true);
        setWorkspaceRead(undefined);
        show(undefined);
        if (isDesktop && isNetworkFailureError(err)) tripNetworkDisconnect();
      });
    return () => {
      live = false;
    };
  }, [adapter, actions, revision, accessBinding, agenda.today]);
  useEffect(() => {
    if (!index) return;
    try {
      const read = (key: string) => {
        const data = JSON.parse(localStorage.getItem(scope + key) ?? '[]');
        return Array.isArray(data) ? data.filter((x) => typeof x === 'string') : [];
      };
      setStars(read('stars'));
      setLater(read('later'));
      if (!hostTheme) setDark(localStorage.getItem('orbit-theme') === 'dark');
    } catch {
      setNotice('浏览器偏好读取失败');
    }
  }, [scope, index, hostTheme]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 4800);
    return () => clearTimeout(timer);
  }, [notice]);
  const openQuickSwitcher = () => { quickSwitchReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; setQuickQuery(''); setQuickIndex(0); setQuickSwitchOpen(true); };
  const closeQuickSwitcher = (restoreFocus: boolean) => {
    setQuickSwitchOpen(false);
    if (restoreFocus) { const prev = quickSwitchReturnFocus.current; requestAnimationFrame(() => prev?.isConnected && prev.focus()); }
  };
  useLayoutEffect(() => { if (quickSwitchOpen) quickSwitchInputRef.current?.focus(); }, [quickSwitchOpen]);
  useEffect(() => {
    const onCompStart = () => { composingRef.current = true; }, onCompEnd = () => { composingRef.current = false; };
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || composingRef.current || document.querySelector('dialog[open]')) return;
      const workflowMenu = homeMenu.current?.matches(':popover-open') ? homeMenu.current : null;
      const mod = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
      if (isDesktop && quickSwitchOpenRef.current) {
        if (e.key === 'Escape' || (mod && e.key.toLowerCase() === 'k')) { e.preventDefault(); closeQuickSwitcher(true); }
        return;
      }
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (isDesktop) {
        if (mod && (e.code === 'Backslash' || e.key === '\\')) { e.preventDefault(); expand((v) => !v); return; }
        if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); workflowMenu?.hidePopover(); openQuickSwitcher(); return; }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault(); workflowMenu?.hidePopover();
        show('search', document.activeElement instanceof HTMLElement ? document.activeElement : undefined);
        return;
      }
      if (e.key === 'Escape' && !workflowMenu) closePanel();
    };
    window.addEventListener('compositionstart', onCompStart, true); window.addEventListener('compositionend', onCompEnd, true);
    window.addEventListener('blur', onCompEnd, true); window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('compositionstart', onCompStart, true); window.removeEventListener('compositionend', onCompEnd, true);
      window.removeEventListener('blur', onCompEnd, true); window.removeEventListener('keydown', key);
    };
  }, [isDesktop]);
  useEffect(() => {
    if (page !== 'ideas' || !index) return;
    let live = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    setDrafts(undefined);
    void Promise.all(
      bots.map(async (b) =>
        (await actions.listDrafts(b.id)).filter((d) => !d.workItemId).map((d) => ({ ...d, botId: b.id })),
      ),
    )
      .then((rows) => {
        if (live && isCurrentEpoch(reqAdapter, reqEpoch)) setDrafts(rows.flat());
      })
      .catch(() => {
        if (live && isCurrentEpoch(reqAdapter, reqEpoch)) {
          setFailed(true);
          setDrafts(undefined);
        }
      });
    return () => {
      live = false;
    };
  }, [page, index, bots, actions]);
  useEffect(() => {
    if (!index || (query ? !canSearchMessages : page !== 'stars' || panel === 'search')) {
      setMatches([]);
      setLooking(false);
      setSearchError(false);
      return;
    }
    let live = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    setLooking(true);
    setMatches([]);
    setSearchError(false);
    const timer = setTimeout(async () => {
      try {
        const rows: Entry[] = [];
        if (query) {
          const hits = await reqAdapter.searchWorkspace(query);
          for (const hit of hits) {
            const thread = index.threads.find(
              (t) => t.conversationId === hit.conversationId && t.botId === hit.botId,
            );
            if (thread)
              rows.push({
                thread,
                message: hit,
                key: 'message:' + thread.conversationId + ':' + hit.id,
                title: thread.title,
                note: hit.content,
                botId: thread.botId,
                date: hit.timestamp,
              });
          }
        } else
          for (const thread of index.threads) {
            if (!live || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
            if (!stars.some((k) => k.startsWith('message:' + thread.conversationId + ':'))) continue;
            const data = await reqAdapter.readThread(thread.botId, thread.conversationId);
            if (!matchesThread(data.sourceScope, index.projectId, thread)) continue;
            for (const message of data.messages) {
              if (!stars.includes('message:' + thread.conversationId + ':' + message.id)) continue;
              rows.push({
                thread,
                message,
                key: 'message:' + thread.conversationId + ':' + message.id,
                title: thread.title,
                note: message.content,
                botId: thread.botId,
                date: message.timestamp,
              });
            }
          }
        if (live && isCurrentEpoch(reqAdapter, reqEpoch)) setMatches(rows);
      } catch {
        if (live && isCurrentEpoch(reqAdapter, reqEpoch)) {
          setMatches([]);
          setSearchError(true);
        }
      } finally {
        if (live && isCurrentEpoch(reqAdapter, reqEpoch)) setLooking(false);
      }
    }, 240);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, canSearchMessages, panel, page, index, adapter, stars]);
  useLayoutEffect(() => {
    const el = stream.current;
    if (el) el.scrollTop = page === 'chat' ? el.scrollHeight : (positions.current[page] ?? 0);
  }, [page, target, threadId]);
  useEffect(() => {
    if (panel !== 'detail' || !selected?.thread) return;
    let live = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    const { thread } = selected;
    setThreadMsgs(undefined);
    void reqAdapter
      .readThread(thread.botId, thread.conversationId)
      .then((data) => {
        if (!index || !matchesThread(data.sourceScope, index.projectId, thread)) throw Error();
        if (live && isCurrentEpoch(reqAdapter, reqEpoch)) setThreadMsgs(data.messages);
      })
      .catch(() => {
        if (live && isCurrentEpoch(reqAdapter, reqEpoch)) {
          show(undefined);
          setMatches([]);
          setSearchError(true);
          setNotice('无法读取原话，权限或记录可能已变化。');
        }
      });
    return () => {
      live = false;
    };
  }, [panel, selected, adapter, index?.projectId]);
  useEffect(() => {
    if (panel === 'detail' && threadMsgs)
      document.getElementById('matched-line')?.scrollIntoView({ block: 'center' });
  }, [threadMsgs, panel]);
  const matchingNotes = agenda.notes.filter((n) => n.title.toLowerCase().includes(query));
  const cards: Entry[] = state.decisions.map((card) => ({
    key: 'card:' + card.id + ':' + card.version,
    title: card.title,
    note: card.summary,
    botId: card.botId,
    date: card.createdAt,
    card,
  }));
  const work: Entry[] = (index?.work ?? []).map((w) => ({
    key: 'work:' + w.workItemId,
    title: w.title,
    botId: w.botId,
    date: w.updatedAt,
    work: w,
    thread: threads.find((t) => t.botId === w.botId && t.conversationId === w.conversationId),
    note: '第 ' + w.revision + ' 版 · 查看原话与最新进展',
  }));
  const projectThreads = threads.filter(t => !t.space || (t.space.kind === 'project' && projectOf(t.space) === index?.projectId));
  const chats: Entry[] = threads.map((t) => ({
    key: 'thread:' + t.conversationId,
    title: t.title,
    note: dateTime(t.updatedAt) + ' · ' + (t.space ? spaceLabelOf(t.space) : project),
    botId: t.botId,
    date: t.updatedAt,
    thread: t,
  }));
  const inProject = new Set(projectThreads.map(t => t.conversationId));
  const projectChats = chats.filter(e => e.thread && inProject.has(e.thread.conversationId));
  const results: Entry[] = reports.map((report) => ({
    key: 'report:' + report.reportId + ':' + report.version,
    title: report.reportId,
    note: '报告 · v' + report.version,
    report,
    botId: report.botId,
  }));
  const recent = [...cards, ...work].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
  const all = [...recent, ...chats, ...results];
  const projectAll = [...recent, ...projectChats, ...results];
  const found = [
    ...projectAll.filter((e) =>
      [e.title, e.note, name(e.botId), role(e.botId), bots.find((bot) => bot.id === e.botId)?.name]
        .join(' ').toLowerCase().includes(query)),
    ...matches,
  ];
  const authorizedFilters = searchBotIds.filter((id) => bots.some((bot) => bot.id === id));
  const searchResults = (query ? found : searchType === 'all' ? projectChats : projectAll).filter((entry) =>
    (searchType === 'all' || entrySearchType(entry) === searchType) &&
    (!authorizedFilters.length || authorizedFilters.includes(entry.botId)),
  );
  const list = query ? found : ([recent, projectChats, results][tab] ?? []);

  function go(next: Page) {
    display(undefined);
    if (stream.current) positions.current[page] = stream.current.scrollTop;
    if (next === 'today' && page === 'today' && stream.current) stream.current.scrollTop = 0;
    setPage(next);
    if (next !== 'bots') setCreateRequest(null);
    if (next !== 'chat') setReturnDecisionRef(undefined);
    show(undefined);
  }
  function open(entry: Entry, messageId?: string) {
    highlight(messageId);
    select(entry);
    setThreadMsgs(undefined);
    if (document.activeElement instanceof HTMLElement) returnFocus.current = document.activeElement;
    show('detail');
  }
  async function guarded(task: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await task();
    } catch {
      showError();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function save() {
    if (!typed.trim() || !recipient || !canEditDraft) return;
    void guarded(async () => {
      await actions.onSaveDraft(target, typed.trim());
      text('');
      show(undefined);
      reload((r) => r + 1);
      setNotice('已留存为草稿，未发送。');
    });
  }
  function insert(value: string) {
    if (writeLocked || !canEditDraft) return;
    text((typed ? typed + '\n' : '') + value);
    show(undefined);
    requestAnimationFrame(() => input.current?.focus());
  }
  function theme() {
    if (writeLocked) return;
    if (hostTheme) return onThemeChange?.(dark ? 'light' : 'dark');
    setDark(!dark);
    try {
      localStorage.setItem('orbit-theme', dark ? 'light' : 'dark');
    } catch {
      setNotice('主题仅本次生效');
    }
  }
  const star = (key: string) => (
    <Tool
      title={stars.includes(key) ? '取消收藏' : '收藏'}
      extra={stars.includes(key) ? 'gold' : ''}
      icon={Star}
      disabled={writeLocked}
      click={() => { if (!writeLocked) toggle(key, 'stars'); }}
    />
  );
  function row(e: Entry) {
    const { card, report, work } = e;
    const detail = card
      ? card.state === 'deferred' || later.includes(e.key)
        ? '已暂缓'
        : isPending(card)
          ? '待决定'
          : card.state === 'pending_verify'
            ? '待核实'
            : '查看记录'
      : report
        ? '查看成果'
        : work
          ? '查看进展'
          : '查看原话';
    return (
      <div key={e.key} className="flex wline">
        <button className="work flex min" onClick={() => open(e)}>
          <span
            className={
              'lbox ' + (card ? 'orange' : report ? 'purple' : e.botId === 'bot_researcher' ? 'green' : '')
            }
          >
            <Icon
              icon={
                card
                  ? GitBranch
                  : report
                    ? FileText
                    : work
                      ? e.botId === 'bot_researcher'
                        ? MonitorCheck
                        : PanelsTopLeft
                      : MessageCircle
              }
              size={18}
            />
          </span>
          <span className="min">
            <span className="flex">
              <strong className="cut">{e.title}</strong>
            </span>
            <small className="cut">
              {name(e.botId)} · {e.message && e.date ? dateTime(e.date) + ' · ' : ''}
              {e.note}
            </small>
          </span>
          <span className="when" title={e.date && dateTime(e.date)}>
            {clock(e.date)}
          </span>
          <span className="flex aside">
            <span>{detail}</span>
            <Icon icon={ChevronRight} size={14} />
          </span>
        </button>
        {star(e.key)}
      </div>
    );
  }
  const pick = (id: string, member = false) => (
    <button
      key={id}
      className={member ? 'member flex' : 'slink flex ' + (page === 'chat' && target === id ? 'active' : '')}
      onClick={() =>
        continueWithBot(
          id,
          member && index?.projectId ? { kind: 'project', projectId: index.projectId } : undefined,
        )
      }
    >
      <Avatar id={id} />
      <span className="min">
        <strong className="cut">{name(id)}</strong>
        <small className="cut">{role(id)}</small>
      </span>
      {member && <Icon icon={ChevronRight} />}
    </button>
  );
  const featured = bots.slice(0, 2);
  const empty = (line: string) => <p className="workspace-intro empty-line">{line}</p>;

  function tool(
    flow: Flow,
    icon: LucideIcon,
    label = journeys[flow].title,
    step = 0,
    context?: ActiveFlow['context'],
  ) {
    if (!hasStoryOverlay) return null;
    return (
      <button className="flow-button" data-flow={flow} onClick={() => launch(flow, step, context)}>
        <Icon icon={icon} size={15} />
        {label}
      </button>
    );
  }
  function follow(e?: Entry) {
    if (writeLocked) return;
    agenda.edit({ kind: 'plan', title: e ? '跟进 · ' + e.title : '', link: { entryKey: e?.key } });
  }
  function locate(n: Note) {
    if (n.link.flow && Object.hasOwn(journeys, n.link.flow)) {
      if (!hasStoryOverlay) {
        setNotice('当前客户端未启用旧版演练工作流。');
        return;
      }
      const step = n.link.step ?? 0;
      launch(n.link.flow, journeys[n.link.flow].steps[step] ? step : 0, { label: n.title, text: n.title });
      return;
    }
    const entry = all.find((e) => e.key === n.link.entryKey);
    if (entry?.thread && !entry.work) chat(entry.botId, entry.thread, true, n.link.messageId);
    else if (entry) open(entry, n.link.messageId);
    else setNotice('来源已经变化或暂不可见。');
  }
  function notes(items: Note[]) {
    return (
      <AgendaRows
        notes={items}
        today={agenda.today}
        open={locate}
        toggle={(item) => { if (!writeLocked) agenda.toggle(item); }}
        edit={(draft) => { if (!writeLocked) agenda.edit(draft); }}
      />
    );
  }
  function assign(m: Message) {
    setSourceKey(inputKey);
    setSource(m);
    rename(m.content.trim().split('\n')[0]!.slice(0, 100));
    show('assign');
  }
  function record() {
    const scope = loadedThread?.sourceScope;
    if (
      writeLocked || sourceKey !== inputKey || !loadedThread ||
      !scope ||
      !source ||
      source.role !== 'user' ||
      !scopedMessages.some((m) => m.id === source.id) ||
      !workTitle.trim()
    )
      return;
    void guarded(async () => {
      const item = await actions.recordWork({ ...scope, messageId: source.id }, workTitle.trim());
      reload((r) => r + 1);
      show(undefined);
      setSource(undefined);
      setNotice('已加入项目 · ' + item.title + '，尚未派发。');
    });
  }
  const messageLink = (m: Message) => ({
    entryKey: 'thread:' + targetThread?.conversationId,
    messageId: m.id,
  });
  const searchBox = (global = false) => (
    <div className="query flex">
      <Icon icon={Search} size={15} />
      <input
        aria-label="搜索事项、原话和成果"
        autoFocus={global}
        placeholder="搜索事项、原话和成果"
        maxLength={256}
        value={global ? find : filter}
        onChange={(e) => (global ? setFind : setFilter)(e.target.value)}
      />
      {(global ? find : filter) && (
        <Tool title="清除" icon={X} click={() => (global ? setFind : setFilter)('')} />
      )}
    </div>
  );
  const rows = (entries: Entry[], hint: string) =>
    searchError && (query || page === 'stars')
      ? empty('无法读取完整记录，请检查权限后重试。')
      : looking
        ? empty('正在搜索…')
        : entries.length
          ? entries.map(row)
          : empty(hint);
  const projects = (
    <div className="frame projects" data-testid="workspace-project">
      <div className="flex projTitle">
        <span className="lbox">
          <Icon icon={Folder} size={21} />
        </span>
        <h1>{project}</h1>
      </div>
      <p className="workspace-intro">
        {work.length} 项工作　·　{plans.filter((n) => !n.done).length} 项待跟进　·　
        {results.length} 份报告　·　{saved.length} 个个人成果书签
      </p>
      {hasStoryOverlay && <div className="flow-actions">
        {tool('team', Waypoints)}
        {tool('opportunity', Search)}
        {tool('engineering', Code2)}
        {tool('delivery', ClipboardCheck)}
        {tool('handoff', Route, '交接')}
        {tool('costs', Receipt, '用量')}
      </div>}
      <h3>找谁聊？</h3>
      <div className="flow-actions">
        <button className="flow-button" onClick={() => navigateProject(1)}>项目对话记录</button>
        {!writeLocked && index?.projectId && (
          <button
            className="flow-button"
            onClick={() => startNew(undefined, true, { kind: 'project', projectId: index.projectId })}
          >
            在「{project}」新建对话
          </button>
        )}
      </div>
      <div className="members">{featured.map((b) => pick(b.id, true))}</div>
      <div className="spread tabhead">
        <div className="tabs">
          {tabs.map((label, i) => (
            <button
              key={label}
              className={'tab ' + (tab === i ? 'current' : '')}
              aria-pressed={tab === i}
              onClick={() => {
                navigateProject(i);
              }}
            >
              {label}
              {i === 2 ? '　' + (results.length + saved.length) : ''}
            </button>
          ))}
        </div>
        {searchBox()}
      </div>
      <div id="list">
        {!query && tab === 3 && (
          <>
            <div className="flow-actions">
              {tool('track', ListChecks, '业务跟进')}
              <button className="flow-button" disabled={writeLocked} onClick={() => follow()}>
                <Plus size={14} />
                添加跟进
              </button>
            </div>
            {plans.length ? notes(plans) : empty('暂无跟进。打开工作、成果或对话，安排下一步。')}
          </>
        )}
        {!query && tab === 2 && saved.length > 0 && (
          <>
            <h3>个人成果书签 · 本机</h3>
            <div className="agenda-rows">
              {saved.map((note) => <div className="agenda-row" key={note.id}>
                <FileCheck2 size={17} aria-hidden />
                <button className="agenda-title" onClick={() => locate(note)} disabled={!note.link.entryKey}>
                  <b>{note.title}</b><small>本机书签</small>
                </button>
                {!writeLocked && <button className="agenda-jump" onClick={() =>
                  agenda.edit({ kind: 'plan', title: '跟进 · ' + note.title, link: note.link })}>
                  <CalendarDays size={14} aria-hidden /> 跟进
                </button>}
              </div>)}
            </div>
          </>
        )}
        {(query && matchingNotes.length && !list.length && !looking && !searchError) ||
        (!query && (tab === 3 || (tab === 2 && saved.length && !results.length)))
          ? null
          : rows(
              list,
              query
                ? '没有找到匹配的记录。'
                : (['暂无工作，选择上方同事开始。', '暂无对话记录。', '还没有归档的报告。'][tab] ??
                    '暂无记录。'),
            )}
        {query &&
          !looking &&
          !searchError &&
          matchingNotes.map((note) => (
            <button
              key={note.id}
              className="work flex full"
              onClick={() => (note.link.flow || note.link.entryKey ? locate(note) : !writeLocked && agenda.edit(note))}
            >
              <Icon icon={note.kind === 'plan' ? CalendarDays : FileCheck2} />
              <span className="min">
                <b>{note.title}</b>
                <small>
                  {note.kind === 'plan' ? '个人跟进' : '本机成果'} · {note.day}
                </small>
              </span>
              <Icon icon={ChevronRight} />
            </button>
          ))}
      </div>
      {hasStoryOverlay && <div className="flow-actions quiet">
        {tool('migration', Route)}
        {tool('track', ListChecks, '成果跟进')}
      </div>}
    </div>
  );

  const ideas = (
    <div className="frame projects">
      <h1>留存</h1>
      <p className="workspace-intro">只存草稿，未经确认不会发送或执行。</p>
      {!drafts
        ? empty('正在读取草稿…')
        : drafts.length
          ? drafts.map((d) => (
              <button
                key={d.draftId}
                className="work flex full"
                onClick={() => {
                  edit(d);
                  writeDraft(d.body);
                  show('draft');
                }}
              >
                <Avatar id={d.botId} />
                <span className="min">
                  <b>
                    {name(d.botId)} · v{d.version}
                  </b>
                  <small className="cut">{d.body}</small>
                </span>
                <Icon icon={FilePenLine} />
              </button>
            ))
          : empty('输入想法后点击 ＋，选择「仅存草稿」。')}
    </div>
  );
  const suggestions = ['总结目前进展', '哪些结论还缺证据？', '下一步建议做什么？'];
  const quick = (
    <div className="quickbox">
      {suggestions.map((s) => (
        <button className="pill" key={s} onClick={() => insert(s)}>
          {s}
        </button>
      ))}
    </div>
  );
  const card = state.decisions.find((d) => d.id === selected?.card?.id &&
    d.botId === selected?.card?.botId && d.version === selected?.card?.version &&
    d.policyEpoch === selected?.card?.policyEpoch);
  const classic = (children: ReactNode) => (
    <div className="p1-root embedded" data-p1-theme={dark ? 'dark' : 'light'}>
      {children}
    </div>
  );
  const detail = selected && (
    <>
      <div className="spread">
        <small>
          {name(selected.botId)} · {selected.date && dateTime(selected.date)}
        </small>
        {star(selected.key)}
      </div>
      <div className="flow-actions detail-actions">
        <button className="flow-button" disabled={writeLocked} onClick={() => follow(selected)}>
          <CalendarDays size={15} />
          安排跟进
        </button>
        {selected.card
          ? tool('decide', ClipboardCheck, '独立复核', 0, { label: selected.title })
          : selected.report
            ? tool('delivery', FileCheck2, '交付核验', 3, { label: selected.title })
            : tool('handoff', Route, '交接工作', 0, { label: selected.title, text: selected.title })}
        {selected.work && tool('team', Waypoints, '查看分工', 0, { label: selected.title })}
      </div>
      {selected.card ? (
        card && (
          <>
            {later.includes(selected.key) && isPending(card) && (
              <button className="ghost" disabled={writeLocked} onClick={() => toggle(selected.key, 'later')}>
                恢复到今日
              </button>
            )}
            {classic(
              <NeedsYouDecisionCard
                key={card.id}
                actorId={index?.preferenceScope ?? state.ip01?.deploymentId ?? 'anonymous'}
                decision={{
                  ...card,
                  botName: name(card.botId),
                  ...(card.targetLabel
                    ? { targetLabel: formatSpaceDisplayName({ kind: 'project', projectId: card.targetLabel }, index?.projectId, project) }
                    : {}),
                }}
                readOnly={writeLocked}
                displayedNotice={IP01_INTERNAL_NOTICE}
                onMarkDecisionRead={writeLocked ? undefined : adapter.onMarkDecisionRead}
                onInitiateDecisionConfirm={adapter.onInitiateDecisionConfirm}
                onSubmitDecision={(payload) => {
                  if (writeLocked) return Promise.reject(new Error('当前写入已暂停。'));
                  return adapter.onSubmitDecision({
                    ...payload,
                    displayedNotice:
                      document.querySelector('[data-testid="byos-boundary-notice-text"]')?.textContent ??
                      IP01_INTERNAL_NOTICE,
                  });
                }}
                onLookupDecision={adapter.onLookupDecision}
                onReconcileDecisionOperation={(req) => reconcileDecisionOp(req)}
                onRefreshDecision={() => adapter.refreshDecisions()}
              />,
            )}
          </>
        )
      ) : (
        <h2>{selected.title}</h2>
      )}
      {selected.report &&
        classic(
          <Ip01ReportPanel
            key={selected.key}
            {...{ actions, readOnly: writeLocked, initialSelection: selected.report.reportId + ':' + selected.report.version }}
          />,
        )}
      {selected.thread && (
        <>
          {!threadMsgs
            ? empty('正在核对原话…')
            : threadMsgs.map((m) => {
                const hit = m.id === (spotlight ?? selected.message?.id ?? selected.work?.currentMessageId);
                return (
                  <div
                    key={m.id}
                    id={hit ? 'matched-line' : undefined}
                    className={'excerpt ' + (hit ? 'chosen' : '')}
                  >
                    <small>
                      {m.role === 'user' ? profile.displayName : name(selected.botId)} ·{' '}
                      {dateTime(m.timestamp)}
                    </small>
                    {m.id === selected.work?.originalMessageId && <b>　原话</b>}
                    {m.id === selected.work?.currentMessageId && <b>　当前版</b>}
                    <p>{m.content}</p>
                  </div>
                );
              })}
        </>
      )}
    </>
  );
  const currentProject = index?.projectId;
  const appearance = dark ? 'dark' : 'light';
  useEffect(() => {
    if (homePanel && !isDrawerOverlay) document.querySelector<HTMLElement>('[data-home-panel-title]')?.focus();
    if (panel) {
      const selector = panel === 'search' ? '.wb30-legacy-panel input' : '.wb30-legacy-panel header button';
      document.querySelector<HTMLElement>(selector)?.focus();
    }
  }, [homePanel, panel, isDrawerOverlay]);
  const activeProjectId = activeSpace.kind === 'project' ? activeSpace.projectId : undefined;
  const activeSpaceLabel = spaceLabelOf(activeSpace);
  const destination: ChatDestination = {
    botId: target,
    draftId: inputKey,
    conversationId: threadId,
    space:
      activeSpace.kind === 'project'
        ? { kind: 'project', projectId: activeSpace.projectId, label: activeSpaceLabel }
        : { kind: 'personal', label: '个人空间' },
    modelId: state.engineSelection.model,
  };
  const chatBot = {
    id: target,
    label: recipient ? name(recipient.id) : '选择 Bot',
    glyph: botAppearance(target).chat,
    tone: botAppearance(target).chatTone,
  };
  const access = {
    canWrite: canEditDraft,
    reason: runtimeWriteLocked
      ? (runtimeHealth === 'reconnecting' || autoReadbackPending
          ? '正在重新连接本地运行时，恢复核验前暂停发送，草稿已保留。'
          : '本地运行时已断开，发送已暂停，草稿已保留。')
      : composerBlockedReason || (readOnly ? '当前工作区为只读。' : recipient && !isAvailableBot(recipient, wb30Recipient)
        ? '当前 Bot 不可发起工作。' : '请先选择可用的 Bot 与项目。'),
  };
  const model = targetBotModelRead?.status === 'ready' ? targetBotModelRead.value : undefined;
  const viewKey = JSON.stringify([page, target, inputKey, activeSpaceKey, accessBinding, profileBotId, profileTab]);
  const checkKey = JSON.stringify([viewKey, readyToSend, inputs[inputKey]?.revision, model?.modelRevision, model?.connectionStatus,
    currentPolicyEpoch, activeWb30Conversation?.revision, stagedContextRevisions[threadId ?? inputKey]]);
  const projection = useRef({ index, scope, adapter, readOnly, writeLocked, viewKey, checkKey });
  const preflight = useRef<AbortController | null>(null);
  useLayoutEffect(() => { projection.current = { index, scope, adapter, readOnly, writeLocked, viewKey, checkKey }; });
  useLayoutEffect(() => () => preflight.current?.abort(), [adapter, checkKey]);

  function address(values: Record<string, string | undefined>) {
    if (disableUrlSync) return;
    try {
      const url = new URL(location.href);
      for (const key of ['wb', 'bot', 'thread', 'message', 'project', 'tab', 'filter']) url.searchParams.delete(key);
      for (const [key, value] of Object.entries(values)) { if (value) url.searchParams.set(key, value); }
      url.hash = '';
      if (url.href !== location.href) history.pushState(history.state, '', url);
    } catch { /* ignore custom-protocol History API errors */ }
  }

  function startNew(id?: string, updateUrl = true, initialSpace?: Wb30Space) {
    const bot = id === undefined
      ? (isAvailableBot(recipient, wb30Recipient) ? recipient : bots.find((b) => isAvailableBot(b, wb30BotFor(b.id))))
      : bots.find((candidate) => candidate.id === id);
    if (!index || writeLocked || !bot || !isAvailableBot(bot, wb30BotFor(bot.id))) {
      setNotice(runtimeWriteLocked ? '本地运行时连接已断开，写入操作已暂停。' : readOnly ? '当前工作区为只读。' : '当前 Bot 不可发起工作。');
      return false;
    }
    const nextSpace: Wb30Space = initialSpace ?? { kind: 'personal' };
    choose(bot.id);
    setThreadId(undefined);
    setNewChatSpace(nextSpace);
    setMessageTarget(undefined);
    setReturnDecisionRef(undefined);
    setThreadFailed(false);
    go('chat');
    if (updateUrl) {
      address({
        wb: 'new',
        bot: bot.id,
        ...(nextSpace.kind === 'project' && nextSpace.projectId === currentProject
          ? { project: nextSpace.projectId }
          : {}),
      });
    }
    return true;
  }

  function continueWithBot(id: string, initialSpace?: Wb30Space) {
    const scopedThreads = initialSpace?.kind === 'project'
      ? threads.filter(
          (thread) =>
            thread.botId === id &&
            (!thread.space ||
              (thread.space.kind === 'project' && thread.space.projectId === initialSpace.projectId)),
        )
      : threads.filter((thread) => thread.botId === id);
    const latest = scopedThreads.reduce<Thread | undefined>(
      (newest, thread) => (!newest || thread.updatedAt > newest.updatedAt ? thread : newest),
      undefined,
    );
    if (latest) chat(id, latest);
    else startNew(id, true, initialSpace);
  }

  function chat(id: string, thread?: Thread & { space?: Wb30Space }, updateUrl = true, messageId?: string,
    verified?: Wb30ThreadConversationResult): void {
    if (!thread) {
      startNew(id, updateUrl);
      return;
    }
    const canonicalBotId = resolveCanonicalBotId(id);
    const knownThread = findThread(thread.conversationId, canonicalBotId);
    if (!bots.some((b) => b.id === canonicalBotId) && !wb30BotMap.has(canonicalBotId)) return;
    if (!knownThread && !wb30Conversations[thread.conversationId] && thread !== verified) return;
    if (!verified && ordinary && (thread.space || currentProject)) {
      return openConversationItem({ botId: canonicalBotId, conversationId: thread.conversationId,
        space: thread.space, projectId: thread.space ? undefined : currentProject, messageId }, undefined, updateUrl);
    }
    const convSpace = verified?.space ?? wb30Conversations[thread.conversationId]?.space ?? knownThread?.space ?? thread.space;
    choose(canonicalBotId);
    setThreadId(thread.conversationId);
    setMessageTarget(messageId);
    setReturnDecisionRef((prev) => (prev && prev.conversationId === thread.conversationId ? prev : undefined));
    setThreadFailed(false);
    setResultSave(undefined);
    setResultSaveErrorAlert('');
    go('chat');
    if (updateUrl) {
      address({
        wb: 'chat',
        bot: canonicalBotId,
        thread: thread.conversationId,
        project:
          convSpace?.kind === 'personal'
            ? undefined
            : convSpace?.kind === 'project'
              ? convSpace.projectId === currentProject
                ? convSpace.projectId
                : undefined
              : currentProject,
        message: messageId,
      });
    }
  }

  function navigateHome(next: HomePage, filter?: HomeInboxFilter | HomeTaskFilter, updateUrl = true) {
    go(next === 'favorites' ? 'stars' : 'today');
    setHomePage(next);
    if (next === 'inbox') setInboxFilter(filter === 'unread' || filter === 'pending' || filter === 'deferred' ? filter : 'all');
    if (next === 'tasks') setTaskFilter(filter === 'today' ? 'today' : 'all');
    if (updateUrl) address({ wb: next, filter });
  }

  function navigateProject(nextTab = 0, updateUrl = true) {
    go('projects');
    setTab(nextTab);
    setFilter('');
    if (updateUrl) address({ wb: 'projects', project: currentProject, tab: String(nextTab) });
  }

  function navigateProfile(id: string, next: BotProfileTab = 'overview', updateUrl = true) {
    if (!bots.some((b) => b.id === id) && !wb30BotMap.has(id)) return;
    const proceed = () => {
      go('profile');
      setProfileBotId(id);
      setProfileTab(next);
      if (updateUrl) address({ wb: 'profile', bot: id, tab: next, project: currentProject });
    };
    if (page === 'profile' && profileBotId && profileBotId !== id && profileLeaveGuardRef.current) {
      profileLeaveGuardRef.current(proceed);
      return;
    }
    proceed();
  }

  function navigateDirectory(updateUrl = true) {
    go('bots');
    if (updateUrl) address({ wb: 'bots' });
  }

  const routeReady = useRef<string>(undefined);
  useEffect(() => {
    if (disableUrlSync || !index) return;
    function restore() {
      const params = new URLSearchParams(location.search);
      const wb = params.get('wb');
      const bot = params.get('bot');
      const projectId = params.get('project');
      const routeTab = params.get('tab');
      const routeFilter = params.get('filter');
      if (!wb && location.hash) return false;
      if (bot && (wb === 'chat' || wb === 'profile' || wb === 'new') && !bots.length) return false;
      if (projectId && projectId !== currentProject) {
        navigateHome('overview', undefined, false);
        setNotice('无法读取此项目入口。');
      } else if (wb === 'chat' && bot) {
        const thread = threads.find((item) => item.botId === bot && item.conversationId === params.get('thread'));
        if (thread && projectId) openConversationItem({ botId: bot, conversationId: thread.conversationId,
          projectId, messageId: params.get('message') || undefined }, undefined, false);
        else if (thread) chat(bot, thread, false, params.get('message') || undefined);
        else {
          navigateHome('overview', undefined, false);
          setNotice('此对话不在当前项目授权索引中。');
        }
      } else if (wb === 'new') {
        const urlSpace: Wb30Space = projectId ? { kind: 'project', projectId } : { kind: 'personal' };
        if (!startNew(bot ?? undefined, false, urlSpace)) navigateHome('overview', undefined, false);
      } else if (wb === 'projects') {
        navigateProject(['1', '2', '3'].includes(routeTab ?? '') ? Number(routeTab) : 0, false);
      } else if (wb === 'bots') {
        navigateDirectory(false);
      } else if (wb === 'profile' && bot && bots.some((item) => item.id === bot)) {
        const next = (['role', 'access', 'model', 'knowledge'] as const).find((value) => value === routeTab);
        navigateProfile(bot, next, false);
      } else if (wb === 'ideas') {
        go('ideas');
      } else {
        const next = (['inbox', 'tasks', 'calendar', 'favorites', 'recent'] as const).find((value) => value === wb);
        const selectedFilter = (['pending', 'deferred', 'unread', 'today'] as const).find((value) => value === routeFilter);
        navigateHome(next ?? 'overview', selectedFilter, false);
      }
      return true;
    }
    if (routeReady.current !== scope && restore()) routeReady.current = scope;
    const onPopState = () => { restore(); };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [disableUrlSync, scope, index, bots, target]);

  const loadedThread = currentProject && targetThread && threadRead?.key === inputKey &&
    threadRead.adapter === adapter && threadRead.binding === accessBinding && matchesThread(threadRead.data.sourceScope, currentProject, targetThread) ? threadRead.data : undefined;
  async function readConversation(id: string, botId: string, space?: Wb30Space, valid = () => true,
    entry?: BotUsageResult['entries'][number], committedRevision?: string) {
    const generation = reads.current;
    const seq = (generation.get(id) ?? 0) + 1;
    generation.set(id, seq);
    let res = await runWb30(adapter, adapterEpoch, () => adapter.wb30.getConversation(id,
      { botId, spaceKind: space?.kind, projectId: projectOf(space) }));
    if (!ordinary && !space && res && !res.ok && [403, 404].includes(res.status) && valid() &&
      !adapter.getState().lastRevocationReason && generation === reads.current) {
      res = await runWb30(adapter, adapterEpoch, () => adapter.wb30.getConversation(id));
    }
    if (adapter.getState().lastRevocationReason || reads.current !== generation ||
      seq <= (generation.get('denied:' + id) ?? 0)) return;
    if (!res?.ok) {
      if (space && res && [403, 404].includes(res.status) && generation.get(id) === seq) {
        generation.set('denied:' + id, seq);
        latestConversations.current.delete(id);
        setWb30Conversations(({ [id]: removed, ...rest }) => rest);
        setAccepted(({ [id]: removed, ...rest }) => rest);
        if (valid() && threadId === id) setThreadFailed(true);
      }
      return;
    }
    const matchesScope = (c: Wb30ThreadConversationResult) => c.conversationId === id && (!space ||
      (c.botId === botId && c.space.kind === space.kind && projectOf(c.space) === projectOf(space)));
    if (!valid() || !matchesScope(res.data)) return;
    const floor = minRevision.current.get(id);
    const superseded = generation.get(id) !== seq && (!Number.isFinite(version(res.data.revision)) ||
      (floor && !(version(res.data.revision) > version(floor))));
    const conv = superseded ? latestConversations.current.get(id) : res.data;
    if (!conv || !matchesScope(conv) || (floor && version(conv.revision) < version(floor))) return;
    if (entry && !conv.messages.some(m => m.requestId === entry.requestId && m.runId === entry.runId)) return;
    if (committedRevision && (!(version(conv.revision) >= version(committedRevision)) ||
      !conv.messages.some(m => m.role === 'user' && m.ref.revision === committedRevision))) return;
    if (superseded) return conv;
    latestConversations.current.set(id, conv);
    minRevision.current.set(id, conv.revision);
    setWb30Conversations(prev => ({ ...prev, [id]: conv }));
    return conv;
  }

  const ordinary = isDesktop && !state.ip01 && !state.lastRevocationReason;
  const watchTerminal = ordinary && !writeLocked && !!activeWb30Conversation && (page === 'chat' || page === 'projects');
  const streamId = watchTerminal && page === 'chat' && latestThreadRunId
    && activeChannelMeta?.actualExecutionChannel === 'byos_internal_self_use'
    && !terminal(latestThreadRun) && !answered.has(latestThreadRunId) ? latestThreadRunId : undefined;
  const streamKey = JSON.stringify([adapterEpoch, accessBinding, activeSpaceKey, target, threadId, streamId]);
  useLayoutEffect(() => {
    if (!streamId) return;
    const controller = new AbortController(), { signal } = controller;
    const current = () => !signal.aborted && !adapter.getState().lastRevocationReason && isCurrentEpoch(adapter, adapterEpoch);
    void adapter.watchWb30Run(streamId, signal, text => {
      if (current()) setPartial({ key: streamKey, text });
    }).catch(() => {
      if (current()) setNotice('运行流中断，正在核实状态。');
    }).then(async () => {
      if (!current()) return;
      setPartial(undefined);
      const res = await runWb30(adapter, adapterEpoch, () => adapter.wb30.getRun(streamId), signal);
      if (!current()) return;
      if (res?.ok) mergeRuns([[streamId, res.data]]);
      else setNotice('运行状态待核实，请重新读取。');
    });
    return () => {
      controller.abort();
      setPartial(undefined);
    };
  }, [adapter, streamKey]);
  const finished = [...users, latestThreadRunId].filter(id => id && terminal(wb30Runs[id]) &&
    wb30Runs[id]?.actualExecutionChannel === 'byos_internal_self_use').join('|');
  const finishedIds = finished ? [...new Set(finished.split('|'))] : [];
  const pending = finishedIds.filter(id => !answered.has(id) && (terminalReads[id] === 'failed' ||
    (terminalReads[id] === 'checked' && wb30Runs[id]?.state === 'completed')));
  // Lost POST responses suspend polling. Keep a scoped read available until the reply arrives.
  if (ordinary && wb30NetworkDisconnected && activeWb30Conversation && latestThreadRunId &&
    !answered.has(latestThreadRunId) && !terminal(latestThreadRun)) pending.push(latestThreadRunId);
  async function verifyReplies(ids: string[]) {
    if (!threadId) return;
    const generation = reads.current;
    const mark = (value: 'reading' | 'checked' | 'failed') =>
      setTerminalReads(prev => ({ ...prev, ...Object.fromEntries(ids.map(id => [id, value])) }));
    mark('reading');
    const conv = await readConversation(threadId, target, activeSpace);
    if (generation !== reads.current || !isCurrentEpoch(adapter, adapterEpoch)) return;
    mark(conv ? 'checked' : 'failed');
    if (!conv || projection.current.viewKey !== viewKey) return;
    if (ids.some(id => ['failed', 'stop_failed'].includes(wb30Runs[id]?.state ?? ''))) setNotice('运行失败，请查看运行记录。');
    else if (ids.some(id => wb30Runs[id]?.state === 'stopped')) setNotice('运行已停止。');
  }
  useEffect(() => {
    if (!watchTerminal || !finished || !threadId) return;
    const fresh = finishedIds.filter(id => !terminalReads[id]);
    if (!fresh.length) return;
    void readUsage(target, activeSpace);
    void verifyReplies(fresh);
  }, [adapter, watchTerminal, threadId, finished]);

  const seen = new Set<string>();
  const wb30MappedMessages: Message[] = [];
  for (const m of activeWb30Conversation?.messages ?? []) {
    if (m.role === 'assistant' && m.runId) {
      if (seen.has(m.runId)) continue;
      seen.add(m.runId);
    }
    wb30MappedMessages.push({ id: m.ref.messageId, role: m.role, timestamp: m.createdAt,
      senderName: m.role === 'user' ? profile.displayName : name(target), content: m.text });
  }
  if (streamId && partial?.key === streamKey && partial.text) {
    wb30MappedMessages.push({ id: 'client_' + streamId, role: 'assistant', senderName: name(target),
      content: partial.text, timestamp: latestThreadRun?.startedAt ?? activeWb30Conversation!.updatedAt, streaming: true });
  }
  const liveThread = current && state.isTurnRunning && dispatchTarget.current === inputKey;
  const scopedMessages = activeWb30Conversation
    ? wb30MappedMessages
    : liveThread
      ? messages
      : loadedThread?.messages ?? [];
  const sourceLinks = liveThread ? state.sourceLinksByMessageId : loadedThread?.sourceLinksByMessageId;
  useEffect(() => {
    // Reopening after a committed retry already verified this exact snapshot.
    const recovered = justRecovered.current;
    justRecovered.current = undefined;
    if (recovered && recovered === activeWb30Conversation) return;
    if (!threadId || (!targetThread && !wb30Conversations[threadId] && !receipt)) return;
    let active = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    setThreadFailed(false);
    const convId = targetThread?.conversationId ?? threadId;
    const knownConv = wb30Conversations[convId] ?? receipt;
    const hintBotId = knownConv?.botId ?? targetThread?.botId ?? target;
    void (async () => {
      const space = knownConv?.space ?? (ordinary && currentProject ? { kind: 'project', projectId: currentProject } : undefined);
      const conv = await readConversation(convId, hintBotId, space, () => active);
      if (!active || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
      if (conv) {
        if (conv.botId !== target && (wb30BotMap.has(conv.botId) || bots.some((b) => b.id === conv.botId))) {
          choose(conv.botId);
        }
        return;
      }
      if (knownConv || ordinary || !currentProject || !targetThread) return setThreadFailed(true);
      try {
        const legacyBotId = legacyBots.some((b) => b.id === targetThread.botId)
          ? targetThread.botId
          : legacyBots.find((b) => name(b.id) === name(targetThread.botId))?.id ?? targetThread.botId;
        const data = await reqAdapter.readThread(legacyBotId, targetThread.conversationId);
        if (!matchesThread(data.sourceScope, currentProject, { ...targetThread, botId: legacyBotId })) throw Error();
        if (active && isCurrentEpoch(reqAdapter, reqEpoch)) setThreadRead({ key: inputKey, adapter: reqAdapter, binding: accessBinding, data });
      } catch {
        if (active && isCurrentEpoch(reqAdapter, reqEpoch)) {
          setThreadRead(undefined);
          setThreadFailed(true);
        }
      }
    })();
    return () => { active = false; };
  }, [adapter, threadId, targetThread?.conversationId, targetThread?.botId, currentProject, inputKey, threadReadVersion, accessBinding]);
  const prevThreadLockRef = useRef(runtimeWriteLocked);
  useEffect(() => {
    if (prevThreadLockRef.current && !runtimeWriteLocked && (threadFailed || (threadId && !wb30Conversations[threadId] && !loadedThread))) {
      rerenderThread((v) => v + 1);
    }
    prevThreadLockRef.current = runtimeWriteLocked;
  }, [runtimeWriteLocked, threadFailed, threadId]);

  // Preload message evidence citations for assistant replies in the active WB30 conversation
  useEffect(() => {
    if (!activeWb30Conversation) return;
    const conv = activeWb30Conversation;
    const replyIds = new Set(conv.sourceLinks.map((link) => link.replyMessageId));
    const candidates = conv.messages.filter(
      (m) => m.role === 'assistant' && replyIds.has(m.ref.messageId),
    );
    if (candidates.length === 0) return;
    let live = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    void Promise.all(
      candidates.map(async (m) => {
        const key = `${conv.conversationId}:${m.ref.messageId}`;
        const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getMessageEvidence(m.ref.messageId, {
          space: conv.space,
          botId: conv.botId,
          conversationId: conv.conversationId,
          revision: m.ref.revision,
        }));
        return { key, res };
      }),
    ).then((results) => {
      if (!live || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
      setWb30Evidence((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const { key, res } of results) {
          if (res?.ok) {
            next[key] = res.data;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });
    return () => { live = false; };
  }, [adapter, activeWb30Conversation?.conversationId, activeWb30Conversation?.revision]);

  // Preload bot knowledge libraries for C13 ContextPanel (pure read, zero attachmentReads)
  useEffect(() => {
    const convBotId = activeWb30Conversation?.botId ?? target;
    if (page !== 'chat' || !convBotId) return;
    let live = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getBotKnowledge(convBotId)).then((res) => {
      if (live && res?.ok && isCurrentEpoch(reqAdapter, reqEpoch)) {
        setWb30ContextKnowledge((prev) => ({ ...prev, [convBotId]: res.data.libraries }));
      }
    });
    return () => { live = false; };
  }, [adapter, page, activeWb30Conversation?.botId, target, revision]);

  useEffect(() => {
    if (!messageTarget || (!loadedThread && !activeWb30Conversation)) return;
    const position = scopedMessages.findIndex((message) => message.id === messageTarget);
    if (position < 0) {
      setNotice('未能在当前会话中定位原话。');
      return;
    }
    const marker = chatRegion.current?.querySelectorAll<HTMLElement>('article[data-role]')[position];
    marker?.scrollIntoView({ block: 'center' });
    if (marker) {
      marker.tabIndex = -1;
      marker.focus({ preventScroll: true });
    }
  }, [messageTarget, loadedThread, activeWb30Conversation, scopedMessages]);

  async function submit(request: ChatSubmitRequest): Promise<ChatSubmitResult> {
    const original = targetThread;
    const wb30Conv = original ? wb30Conversations[original.conversationId] : undefined;
    const projectId = currentProject;
    const submitSpace = wb30Conv?.space ?? activeSpace;
    const submitProjectId = projectOf(submitSpace);
    const { operationId, requestId } = request;
    const reject = (message: string): ChatSubmitResult => ({ status: 'rejected', operationId, message });
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    const stillAuthorized = () => {
      const latest = reqAdapter.getState();
      return !projection.current.writeLocked && isCurrentEpoch(reqAdapter, reqEpoch) && projection.current.adapter === reqAdapter && projection.current.scope === scope &&
        projection.current.index?.projectId === projectId &&
        (!original ||
          projection.current.index?.threads.some(
            (t) =>
              t.conversationId === original.conversationId &&
              (t.botId === original.botId || resolveCanonicalBotId(t.botId) === original.botId),
          ) ||
          Boolean(wb30Conversations[original.conversationId])) &&
        latest.ip01?.state !== 'readonly_pending_verification' && !latest.lastRevocationReason &&
        latest.ip01?.deploymentId === state.ip01?.deploymentId &&
        latest.ip01?.bootGeneration === state.ip01?.bootGeneration &&
        isDispatchableBot(
          bots.find((b) => b.id === request.destination.botId) ??
            latest.bots.find((b) => b.id === request.destination.botId),
          wb30BotFor(request.destination.botId),
        );
    };
    const spaceMatches =
      request.destination.space.kind === activeSpace.kind &&
      (request.destination.space.kind === 'personal' ||
        (activeSpace.kind === 'project' && request.destination.space.projectId === activeSpace.projectId));
    if ((threadId && !original) || !spaceMatches || request.destination.botId !== target ||
      request.destination.draftId !== inputKey ||
      request.attachments.length || request.quotes.length || !readyToSend || lock.current ||
      adapter.getState().isTurnRunning || !stillAuthorized()) {
      return { status: 'rejected', operationId: request.operationId, message: '发送失败：当前目标不可发送，草稿已保留。' };
    }
    const prompt = request.text.trim();
    if (!prompt) return { status: 'rejected', operationId: request.operationId, message: '发送失败：请先输入正文。' };
    const submittedDraftText = typed;
    const clearCommittedDraft = () => setInputs((old) => {
      const draft = old[inputKey];
      return draft && String(draft.revision) === request.draftRevision && draft.text === submittedDraftText
        ? { ...old, [inputKey]: { revision: draft.revision + 1, text: '' } }
        : old;
    });

    const epoch = adapter.getDraftRevocationEpoch?.();
    lock.current = true;
    setBusy(true);
    let attempted = false;
    const writeReqSeq = networkTripSeqRef.current;
    dispatchTarget.current = inputKey;
    try {
      if (!original || wb30Conv) {
        let binding = model;
        const controller = new AbortController();
        preflight.current = controller;
        const { signal } = controller;
        const valid = () => !signal.aborted && projection.current.checkKey === checkKey && stillAuthorized()
          && writeReqSeq === networkTripSeqRef.current && epoch === adapter.getDraftRevocationEpoch?.();
        const changed = '发送失败：目标或版本已变化，草稿已保留。';
        if (isDesktop && !state.ip01 && state.wb30LiveByosEnabled !== false && !binding) {
          const result = await adapter.wb30.getBotModel(target, submitSpace, signal);
          if (!valid() || !result.ok || result.data.botId !== target) return reject(changed);
          binding = result.data;
        }
        if (binding && (binding.botId !== target || !binding.modelRevision)) return reject(changed);
        if (isDesktop && !state.ip01 && binding && binding.connectionId !== 'conn-offline-stub' &&
          (!binding.executionChannel || (binding.connectionId.startsWith('conn-byos-') && binding.executionChannel !== 'byos_internal_self_use'))) {
          return reject('发送失败：无法确认模型通道，草稿已保留。');
        }
        if (isDesktop && !state.ip01 && binding && resolveModelDtoChannel(binding) === 'byos_internal_self_use') {
          const { connectionId, defaultModelId } = binding;
          const bucket = liveBuckets.get(connectionId + '/' + defaultModelId);
          if (!bucket || binding.connectionStatus !== 'available') return reject('发送失败：当前连接或模型不可用，草稿已保留。');
          const source = bucket === 'grok/grok' ? 'grok' : 'agy';
          const timer = setTimeout(() => controller.abort(), 1000);
          const quota = await adapter.probeQuota(signal).catch(() => null).finally(() => clearTimeout(timer));
          const refresh = quota?.quotaRefresh;
          if (!refresh?.collectorErrors || Object.hasOwn(refresh.collectorErrors, source) ||
            !quota?.snapshot?.buckets.some(b => b.sourceCli + '/' + b.providerFamily === bucket && Number.isFinite(b.usedPercent))) {
            const reason = refresh?.refreshing && !Object.hasOwn(refresh.collectorErrors ?? {}, source) ? '采集中' : '待核实';
            return reject((source === 'grok' ? 'Grok' : 'Agy') + ' 配额' + reason + '，草稿已保留，请稍后重试。');
          }
        }
        if (!valid()) return reject(changed);
        const common = {
          operationId, space: submitSpace, botId: target, draftId: inputKey, expectedPolicyEpoch: currentPolicyEpoch,
          modelRevision: binding?.modelRevision ?? wb30BotOverviews[target]?.modelRevision ?? 'modelrev-1',
        };
        const message = { text: prompt, attachmentIds: [], quoteRefs: [],
          contextRevision: stagedContextRevisions[wb30Conv?.conversationId ?? inputKey] ?? null };
        attempted = true;
        const result = wb30Conv
          ? await adapter.wb30.createTurn(wb30Conv.conversationId, { ...common, message,
              conversationId: wb30Conv.conversationId, expectedRevision: wb30Conv.revision })
          : await adapter.wb30.createConversation({ ...common, firstMessage: message, expectedRevision: null });
        if (writeReqSeq === networkTripSeqRef.current) observeWb30(result, adapter, reqEpoch);
        if (!result.ok) {
          if (!isCurrentEpoch(adapter, reqEpoch) || result.status < 300 ||
            ['NETWORK_ERROR', 'OPERATION_PENDING'].includes(result.code)) {
            return { status: 'unconfirmed', operationId, message: '未取得可核对的消息回执。草稿已保留并锁定，请点击「检查对话记录」核实。' };
          }
          return reject(rejection(result));
        }
        const { conversationId, messageId, runId, receipt } = result.data;
        const confirmed: ChatSubmitResult = {
          status: 'confirmed', requestId, operationId, revision: receipt.revision,
          resourceId: original ? messageId : conversationId,
          userMessage: { ...(submitProjectId && { projectId: submitProjectId }), botId: target, conversationId, messageId, runId },
        };
        const sameEpoch = isCurrentEpoch(adapter, reqEpoch);
        if (!sameEpoch) { clearCommittedDraft(); return confirmed; }
        if (!adapter.getState().lastRevocationReason) {
          const acceptedTurn = { ...result.data, botId: target, space: submitSpace };
          if (!(version(minRevision.current.get(conversationId)) > version(receipt.revision))) {
            minRevision.current.set(conversationId, receipt.revision);
          }
          setAccepted(prev => version(prev[conversationId]?.receipt.revision) > version(receipt.revision)
            ? prev : { ...prev, [conversationId]: acceptedTurn });
          await readConversation(conversationId, target, submitSpace);
          if (!original && projection.current.viewKey === viewKey && stillAuthorized()) {
            setThreadId(conversationId);
            address({ wb: 'chat', bot: target, thread: conversationId, project: submitProjectId === currentProject ? submitProjectId : undefined });
          }
        }
        clearCommittedDraft();
        return confirmed;
      }

      // Legacy IP01 existing conversation path (retained for backward compatibility)
      if (!projectId || !original.conversationId || request.destination.conversationId !== original.conversationId) {
        return { status: 'rejected', operationId: request.operationId, message: '发送失败：缺少已核对的会话 ID。' };
      }
      await adapter.selectThread(original.botId, original.conversationId);
      const before = adapter.getState();
      if (!stillAuthorized() || before.activeBotId !== original.botId ||
        !matchesThread(before.activeSourceScope, projectId, original) ||
        before.engineSelection.model !== request.destination.modelId) {
        return { status: 'rejected', operationId: request.operationId, message: '发送失败：发送前复核发现目标或模型发生变化。' };
      }
      const priorIds = new Set(before.messages.map((m) => m.id));
      attempted = true;
      await adapter.onSendMessage({ text: prompt, mentions: [], attachments: [] });
      const after = adapter.getState();
      const replay = await adapter.readThread(original.botId, original.conversationId);
      if (!stillAuthorized() || !matchesThread(replay.sourceScope, projectId, original)) throw Error();
      const added = replay.messages.filter((m) =>
        m.role === 'user' && !m.id.startsWith('client_') && !priorIds.has(m.id));
      const userMessage = added.length === 1 ? added[0] : undefined;
      rerenderThread((value) => value + 1);
      if (userMessage?.content === prompt && !after.errorMessage &&
        matchesThread(after.activeSourceScope, projectId, original) &&
        after.messages.some((m) => m.id === userMessage.id && m.content === prompt)) {
        reload((value) => value + 1);
        setInputs((old) => {
          const draft = old[inputKey];
          return String(draft?.revision ?? 0) === request.draftRevision
            ? { ...old, [inputKey]: { revision: (draft?.revision ?? 0) + 1, text: '' } } : old;
        });
        return { status: 'confirmed', requestId: request.requestId, operationId: request.operationId, userMessage: {
          projectId, botId: original.botId, conversationId: original.conversationId, messageId: userMessage.id,
        } };
      }
    } catch (err) {
      if (isCurrentEpoch(reqAdapter, reqEpoch) && networkTripSeqRef.current === writeReqSeq && isNetworkFailureError(err)) {
        tripNetworkDisconnect();
      }
      if (!attempted) return { status: 'rejected', operationId: request.operationId, message: '发送失败：未能复核这个会话，草稿已保留。' };
    } finally {
      preflight.current = null;
      dispatchTarget.current = undefined;
      lock.current = false;
      setBusy(false);
    }
    return { status: 'unconfirmed', operationId: request.operationId, message: '未取得可核对的消息回执。请先复查该对话，草稿已保留。' };
  }

  function sameMessage(ref: ChatMessageRef) {
    return Boolean(
      ref.projectId === activeProjectId &&
      ref.botId === target &&
      ref.conversationId === threadId &&
      scopedMessages.some((m) => m.id === ref.messageId),
    );
  }

  function openTurn(mode: NonNullable<typeof turnPanel>['mode'], ref?: ChatMessageRef, trigger?: HTMLElement) {
    if (ref && !sameMessage(ref)) return;
    returnFocus.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    show();
    setTurnTab(mode === 'run' ? 'run' : 'evidence');
    setTurnPanel({ mode, source: ref });
  }

  function openConversationItem(ref: { botId: string; conversationId: string; projectId?: string; messageId?: string; space?: Wb30Space },
    entry?: BotUsageResult['entries'][number], updateUrl = true): void {
    if (ref.projectId && ref.space && projectOf(ref.space) !== ref.projectId) {
      return setNotice('对话不可用，请核实权限和空间。');
    }
    const canonicalBotId = resolveCanonicalBotId(ref.botId);
    const thread = findThread(ref.conversationId, canonicalBotId);
    const space = ref.space ?? (ref.projectId ? { kind: 'project', projectId: ref.projectId } :
      thread?.space ?? (ordinary && thread && currentProject ? { kind: 'project', projectId: currentProject } : undefined));
    if (!space && thread && !entry) return chat(canonicalBotId, thread, updateUrl, ref.messageId);
    const selection = ++selectionSeq.current;
    const valid = () => selectionSeq.current === selection && projection.current.viewKey === viewKey;
    void readConversation(ref.conversationId, canonicalBotId, space, valid, entry).then(conv => {
      if (!valid()) return;
      if (!conv) return setNotice('对话不可用，请核实权限和空间。');
      chat(conv.botId, conv, updateUrl, ref.messageId, conv);
    });
  }

  function requestCreate(intent: BotDirectoryCreateIntent) {
    if (writeLocked || !currentProject) return;
    navigateDirectory();
    setCreateRequest({ ...intent, id: crypto.randomUUID(), scope: { projectId: currentProject } });
  }

  function navTarget(nav: WorkbenchNavTarget) {
    const run = () => {
      switch (nav.kind) {
        case 'section':
          if (nav.section === 'home') navigateHome('overview');
          if (nav.section === 'chat') {
            if (targetThread) chat(target, targetThread);
            else if (runtimeWriteLocked) {
              const fb = threads.find((t) => bots.some((b) => b.id === t.botId));
              if (fb) chat(fb.botId, fb); else navigateDirectory();
            } else startNew();
          }
          if (nav.section === 'projects') navigateProject();
          if (nav.section === 'search') show('search');
          break;
        case 'home': navigateHome(nav.page === 'schedule' ? 'calendar' : nav.page); break;
        case 'new-chat': startNew(nav.botId); break;
        case 'bot': startNew(nav.botId); break;
        case 'search-type': {
          const type = searchTypes.find((item) => item.id === nav.typeId);
          if (type) setSearchType(type.id);
          break;
        }
        case 'search-filter':
          if (bots.some((bot) => bot.id === nav.filterId)) setSearchBotIds((ids) =>
            nav.selected ? [...new Set([...ids, nav.filterId])] : ids.filter((id) => id !== nav.filterId));
          break;
        case 'bots': case 'bot-menu': navigateDirectory(); break;
        case 'create-bot': requestCreate({ mode: 'description' }); break;
        case 'conversation': openConversationItem(nav.scope); break;
        case 'conversation-menu':
          if (nav.scope.projectId === currentProject && threads.some((t) =>
            t.botId === nav.scope.botId && t.conversationId === nav.scope.conversationId)) {
            const entry = chats.find((item) => item.botId === nav.scope.botId && item.thread?.conversationId === nav.scope.conversationId);
            if (entry) open(entry, nav.scope.messageId);
          }
          break;
        case 'project': if (nav.projectId === currentProject) navigateProject(); break;
        case 'quick-record':
          if (!writeLocked && index) agenda.edit({ kind: 'plan', title: '', link: {} });
          break;
        case 'settings': case 'account': show('help'); break;
      }
    };
    if (page === 'profile' && profileLeaveGuardRef.current) {
      profileLeaveGuardRef.current(run);
      return;
    }
    run();
  }

  function resolveDecision(ref: HomeDecisionReference) {
    return cards.find((entry) => entry.card?.id === ref.id && entry.botId === ref.botId &&
      entry.card?.version === ref.revision && entry.card?.policyEpoch === ref.policyEpoch &&
      entry.card.state !== 'access_lost' && entry.card.state !== 'revoked' && ref.projectId === currentProject);
  }

  const reconcileDecisionOp: NonNullable<NeedsYouDecisionCardProps['onReconcileDecisionOperation']> = async (
    req,
  ) => {
    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
    const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.reconcileDecisionOperation(req.decisionId, req.operationId, {
      expectedVersion: req.expectedVersion ?? 1,
      selectedOptionIds: req.selectedOptionIds,
    }));
    if (!res) {
      return { status: 'unknown', operationId: req.operationId, decisionId: req.decisionId, keepLocked: true, reason: '工作区已切换，操作已取消。' };
    }
    if (!res.ok) {
      if (res.code === 'ACTOR_REVOKED' || res.code === 'UNAUTHENTICATED') {
        return {
          status: 'revoked',
          operationId: req.operationId,
          decisionId: req.decisionId,
          reason: res.message,
        };
      }
      if (res.code === 'FORBIDDEN' || res.code === 'NOT_FOUND') {
        return {
          status: 'access_lost',
          operationId: req.operationId,
          decisionId: req.decisionId,
          reason: res.message,
        };
      }
      return {
        status: 'unknown',
        operationId: req.operationId,
        decisionId: req.decisionId,
        keepLocked: true,
        reason: res.message,
      };
    }
    const data = res.data;
    if (data.status === 'committed') {
      return {
        status: 'committed',
        operationId: data.operationId,
        decisionId: data.decisionId,
        decisionVersion: data.decisionVersion,
        selectedOptionIds: data.selectedOptionIds,
        receipt: {
          receiptId: data.receipt.receiptId,
          persistedAt: data.receipt.persistedAt,
          policyEpoch: req.expectedPolicyEpoch ?? currentPolicyEpoch,
          controlEpoch: 1,
          serverVerified: true,
        },
      };
    }
    if (data.status === 'rejected') {
      return {
        status: 'rejected',
        operationId: data.operationId,
        decisionId: data.decisionId,
        decisionVersion: data.decisionVersion,
        currentDecisionVersion: data.currentDecisionVersion,
        decisionStillAnswerable: data.decisionStillAnswerable,
        versionChanged: data.versionChanged,
        canResetChallengeAndReconfirm: data.canResetChallengeAndReconfirm,
        reason: data.reason,
        retryable: data.retryable,
      };
    }
    return {
      status: data.status,
      operationId: data.operationId,
      decisionId: data.decisionId,
      currentDecisionVersion: data.currentDecisionVersion,
      versionChanged: data.versionChanged,
      keepLocked: true,
      reason: data.reason,
    };
  };

  function openHomePanel(value: 'brief' | HomeDecisionReference, trigger?: HTMLElement) {
    returnFocus.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    display(undefined);
    show();
    setHomeExpanded(false);
    setHomePanel(value);
  }

  const homeDecision = homePanel && homePanel !== 'brief' ? resolveDecision(homePanel)?.card : undefined;
  useEffect(() => {
    if (!homeDecision) return;
    let live = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getDecisionSource(homeDecision.id)).then((res) => {
      if (!live || !res?.ok || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
      setWb30DecisionSources((prev) => ({ ...prev, [homeDecision.id]: res.data }));
    });
    return () => { live = false; };
  }, [adapter, homeDecision?.id, homeDecision?.version]);

  const verifiedOriginal = homeDecision
    ? verifiedDecisionOriginalSource(
        wb30DecisionSources[homeDecision.id],
        homeDecision.version,
        currentProject,
      )
    : undefined;
  const agendaLoad = useAgendaReadStatus(agendaScope);
  const allowHomeChoice = Boolean(homeDecision?.mode === 'single' && homeDecision.version !== undefined &&
    homeDecision.policyEpoch !== undefined && homeDecision.state === 'read' && !writeLocked);
  const confirmedOption = decisionIntent && resolveDecision(decisionIntent.decision)?.card === homeDecision
    ? decisionIntent.optionId : undefined;
  const homeDecisionCard = homeDecision && classic(<NeedsYouDecisionCard
    key={JSON.stringify([homeDecision.id, homeDecision.version, homeDecision.policyEpoch, confirmedOption])}
    actorId={index?.preferenceScope ?? state.ip01?.deploymentId ?? 'anonymous'}
    decision={{
      ...homeDecision,
      botName: name(homeDecision.botId),
      ...(homeDecision.targetLabel
        ? { targetLabel: formatSpaceDisplayName({ kind: 'project', projectId: homeDecision.targetLabel }, currentProject, project) }
        : {}),
      selectedOptionIds: confirmedOption ? [confirmedOption] : homeDecision.selectedOptionIds,
    }}
    readOnly={writeLocked}
    displayedNotice={IP01_INTERNAL_NOTICE}
    onMarkDecisionRead={writeLocked ? undefined : adapter.onMarkDecisionRead}
    onInitiateDecisionConfirm={adapter.onInitiateDecisionConfirm}
    onSubmitDecision={(payload) => {
      if (writeLocked) return Promise.reject(new Error('当前写入已暂停。'));
      return adapter.onSubmitDecision({ ...payload, displayedNotice: IP01_INTERNAL_NOTICE });
    }}
    onLookupDecision={adapter.onLookupDecision}
    onReconcileDecisionOperation={reconcileDecisionOp}
    onRefreshDecision={() => adapter.refreshDecisions()}
  />);
  const homeDrawer: HomePanel | undefined = homePanel === 'brief' ? {
    kind: 'brief',
    expanded: homeExpanded,
    content: { status: 'ready', data: <div className="wb30-actions">
      {wb30Home?.brief ? (
        <p>
          {wb30Home.brief.title ?? '今日晨报'} · {wb30Home.brief.revision} · 更新于 {dateTime(wb30Home.brief.updatedAt)}
        </p>
      ) : (
        <p>{!isDesktop && hasStoryOverlay ? '部分接入 · 暂无可回读的项目晨报。可打开旧版独立演练。' : '暂无可回读的项目晨报。'}</p>
      )}
      {hasStoryOverlay && <button onClick={() => launch('brief')}>打开晨晚报演练</button>}
    </div> },
  } : homePanel ? {
    kind: 'decision', decision: homePanel, expanded: homeExpanded, expired: !homeDecision,
    content: homeDecision ? { status: 'ready', data: {
      original: verifiedOriginal
        ? {
            verified: true,
            decisionVersion: verifiedOriginal.decisionVersion,
            byline: actorDisplayName(verifiedOriginal.authorId),
            timeLabel: clock(verifiedOriginal.createdAt),
            text: verifiedOriginal.text,
            originalSource: verifiedOriginal.originalSource,
            source: verifiedOriginal.originalSource,
          }
        : {
            verified: false,
            byline: name(homeDecision.botId),
            timeLabel: clock(homeDecision.createdAt),
            text: homeDecision.summary,
          },
      options: allowHomeChoice ? homeDecision.options.map(({ id, label, description }) => ({ id, label, detail: description })) : [],
      evidence: [],
      missingEvidence: '当前决定投影未提供可核对的附件依据。',
    } } : { status: 'error', message: '此版本已不可读取。' },
    limitation: !allowHomeChoice ? (isDesktop ? '请在原决定中核对该版本。' : '部分接入 · 请在原决定中核对该版本。') : undefined,
    detailSlot: homeDecision && <div className="orbit wb30-legacy-slot" data-theme={appearance}>
      {!verifiedOriginal && <p>当前决定暂无服务端核实的原始请求来源，仅展示决定摘要。</p>}
      {tool('decide', ClipboardCheck, '独立复核', 0, { label: homeDecision.title })}
      {!allowHomeChoice && homeDecisionCard}
    </div>,
    confirmation: allowHomeChoice && confirmedOption ? <div className="orbit wb30-legacy-slot" data-theme={appearance}>
      {homeDecisionCard}
      <button className="flow-button" onClick={() => setDecisionIntent(undefined)}>取消确认</button>
    </div> : undefined,
  } : undefined;

  const wb30HomeDecisionMap = new Map(
    (wb30Home?.decisions ?? []).map((item) => [item.decisionId, item]),
  );
  const cardDecisionIds = new Set<string>();
  const homeDecisions: HomeDecisionSummary[] = [
    ...cards.flatMap((entry) => {
      const d = entry.card;
      if (!d || d.state === 'revoked' || d.state === 'access_lost') return [];
      cardDecisionIds.add(d.id);
      const wb30Dec = wb30HomeDecisionMap.get(d.id);
      const deferred = wb30Dec ? wb30Dec.deferred : later.includes(entry.key);
      return [{
        kind: 'decision' as const, id: d.id, botId: d.botId, projectId: currentProject, revision: d.version,
        policyEpoch: d.policyEpoch, title: d.title, summary: d.summary,
        projectLabel: d.targetLabel
          ? formatSpaceDisplayName({ kind: 'project', projectId: d.targetLabel }, currentProject, project)
          : undefined,
        unread: wb30Dec ? wb30Dec.unread : d.isRead === undefined ? undefined : !d.isRead,
        state: deferred || d.state === 'deferred' ? ('deferred' as const) :
          d.state === 'read' ? ('pending' as const) : d.receipt?.serverVerified ? ('resolved' as const) : ('verifying' as const),
        canDefer: d.state === 'read' && !deferred, canResume: d.state === 'read' && deferred,
      }];
    }),
    ...(wb30Home?.decisions ?? [])
      .filter((item) => !cardDecisionIds.has(item.decisionId))
      .map((item): HomeDecisionSummary => ({
        kind: 'decision',
        id: item.decisionId,
        botId: item.botId,
        projectId: item.space.kind === 'project' ? item.space.projectId : currentProject,
        revision: item.decisionVersion,
        policyEpoch: item.policyEpoch,
        title: item.title,
        summary: item.summary,
        projectLabel: spaceLabelOf(item.space),
        unread: item.unread,
        state: item.deferred ? 'deferred' : item.state,
        canDefer: item.state === 'pending' && !item.deferred,
        canResume: item.deferred,
      })),
  ];

  function returnToDecision() {
    if (!returnDecisionRef) return;
    const targetDecision = returnDecisionRef.decision;
    setReturnDecisionRef(undefined);
    setDecisionIntent(undefined);
    navigateHome('overview');
    openHomePanel(targetDecision);
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('[data-home-panel-title]')?.focus();
    });
  }

  function homeItem(ref: HomeReference) {
    if (ref.id.startsWith('active:')) {
      const rawBotId = ref.botId || (ref.conversationId
        ? (threads.find((t) => t.conversationId === ref.conversationId)?.botId ?? wb30Conversations[ref.conversationId]?.botId)
        : undefined);
      const canonicalBotId = rawBotId ? resolveCanonicalBotId(rawBotId) : undefined;
      if (ref.conversationId && canonicalBotId) {
        const targetSpace = (ref.runId ? wb30Runs[ref.runId]?.ref.space : undefined)
          ?? wb30Conversations[ref.conversationId]?.space ?? threads.find((t) => t.conversationId === ref.conversationId)?.space;
        openConversationItem({
          botId: canonicalBotId, conversationId: ref.conversationId,
          ...(ref.projectId ? { projectId: ref.projectId } : {}), ...(targetSpace ? { space: targetSpace } : {}),
          ...(ref.messageId ? { messageId: ref.messageId } : {}),
        });
      } else if (canonicalBotId) {
        const task = runtimeProjection.activeTasks.find((t) => `active:${t.id}` === ref.id);
        const botPendingDecs = task?.status === 'waiting_human'
          ? homeDecisions.filter((d) => (d.state === 'pending' || d.state === 'needs_evidence') && resolveCanonicalBotId(d.botId) === canonicalBotId)
          : [];
        const pendingDec = botPendingDecs.find((d) => Boolean(decisionConversationMap[d.id])) ?? botPendingDecs.find((d) => Boolean(resolveDecision(d)));
        const verifiedConvId = pendingDec ? decisionConversationMap[pendingDec.id] : undefined;
        const verifiedSrc = pendingDec ? wb30DecisionSources[pendingDec.id] : undefined;
        if (verifiedConvId) {
          openConversationItem({ botId: canonicalBotId, conversationId: verifiedConvId, ...(verifiedSrc?.status === 'verified' ? { space: verifiedSrc.originalSource.space } : {}) });
        } else if (pendingDec) openHomePanel(pendingDec);
        else navigateProfile(canonicalBotId);
      }
      return;
    }
    const activeDecision = homePanel && homePanel !== 'brief' ? homePanel : undefined;
    const activeDecisionTitle = activeDecision
      ? (resolveDecision(activeDecision)?.title ?? homeDecision?.title)
      : undefined;
    if (!ref.id.startsWith('work:') && ref.messageId && ref.conversationId && ref.botId && ref.projectId === currentProject) {
      if (activeDecision) {
        setReturnDecisionRef({
          decision: activeDecision,
          title: activeDecisionTitle,
          conversationId: ref.conversationId,
        });
      }
      openConversationItem({ ...ref, botId: ref.botId, conversationId: ref.conversationId });
      return;
    }
    const note = agenda.notes.find((value) => 'note:' + value.id === ref.id);
    if (note) {
      if (note.link.entryKey || note.link.flow) locate(note);
      else if (!writeLocked) agenda.edit(note);
      return;
    }
    const entry = [...all, ...matches].find((value) => value.key === ref.id);
    if (!entry) return;
    if (entry.thread && !entry.work) {
      if (activeDecision) {
        setReturnDecisionRef({
          decision: activeDecision,
          title: activeDecisionTitle,
          conversationId: entry.thread.conversationId,
        });
      }
      chat(entry.botId, entry.thread, true, ref.messageId);
    } else {
      open(entry, ref.messageId);
    }
  }

  const homeProjection = <T,>(items: readonly T[]) => failed
    ? { status: 'error' as const, message: '工作区读取失败。' }
    : !index ? { status: 'loading' as const } : { status: 'ready' as const, data: items };
  const homeWork = [...work, ...chats, ...results].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')).map((entry) => ({
    kind: entry.work ? 'work' as const : entry.report ? 'result' as const : 'conversation' as const,
    id: entry.key, projectId: currentProject, botId: entry.botId, title: entry.title, meta: entry.note,
    conversationId: entry.thread?.conversationId, messageId: entry.work?.currentMessageId, revision: entry.work?.revision,
  }));
  const localFavorites = saved.map((note) => ({
    kind: 'result' as const, id: 'note:' + note.id, title: note.title, meta: '个人成果书签 · 本机',
  }));
  const wb30HomeTasks = (wb30Home?.tasks ?? []).map((task) => ({
    kind: 'task' as const,
    id: 'wb30task:' + task.taskId,
    title: task.title,
    day: task.dueDay ?? agenda.today,
    time: task.dueTime ?? undefined,
    done: task.done,
    meta: spaceLabelOf(task.space),
    source: task.sourceRef
      ? {
          id: task.sourceRef.messageId,
          botId: task.sourceRef.botId,
          conversationId: task.sourceRef.conversationId,
          messageId: task.sourceRef.messageId,
          ...(task.sourceRef.space.kind === 'project' ? { projectId: task.sourceRef.space.projectId } : {}),
        }
      : undefined,
  }));
  const homeAgenda = [
    ...wb30HomeTasks,
    ...plans.map((note) => ({
      kind: 'task' as const, id: 'note:' + note.id, title: note.title, day: note.day, done: note.done,
      meta: '个人跟进 · 本机', source: note.link.entryKey ? { id: note.link.entryKey, messageId: note.link.messageId } : undefined,
    })),
  ];
  const decisionConversationMap: Record<string, string> = {};
  for (const [decisionId, source] of Object.entries(wb30DecisionSources)) {
    const expectedVersion = maxVer(wb30HomeDecisionMap.get(decisionId)?.decisionVersion, state.decisions.find((d) => d.id === decisionId)?.version);
    const verified = verifiedDecisionOriginalSource(source, expectedVersion, currentProject);
    if (verified) decisionConversationMap[decisionId] = verified.originalSource.conversationId;
  }
  const runtimeProjection = projectWorkbenchRuntime({
    state: { ...state, bots }, threads, wb30Home, wb30Runs, latestRunIdByConv, decisionConversationMap, resolveBotName: name,
  });
  const hasUnresolvedRunSync = !runtimeWriteLocked && trackedRunIds.some((id) => !wb30Runs[id] && !failedRunSync.has(`${id}:${revision}`));
  const hasRunSyncError = trackedRunIds.some((id) => !wb30Runs[id] && failedRunSync.has(`${id}:${revision}`));
  const hasDecisionSyncError = pendingDecisionPrefetchList.some((item) =>
    failedDecisionSync[item.id] === item.key &&
    !verifiedDecisionOriginalSource(wb30DecisionSources[item.id], item.expectedVersion, currentProject),
  );
  const activeTasksLoading = isDesktop && (inFlightRunFetches > 0 || hasUnresolvedRunSync);
  const activeTasksError = isDesktop && (hasRunSyncError || hasDecisionSyncError) ? '后台任务状态同步失败，请重试。' : undefined;
  const projectedActiveTasks: readonly HomeWorkItem[] = runtimeProjection.activeTasks.map((task) => {
    const taskSpace: Wb30Space | undefined =
      (task.runId ? wb30Runs[task.runId]?.ref.space : undefined) ??
      (task.conversationId ? wb30Conversations[task.conversationId]?.space ?? threads.find((t) => t.conversationId === task.conversationId)?.space : undefined);
    const spaceLabel = taskSpace ? spaceLabelOf(taskSpace) : undefined;
    const projectId = taskSpace?.kind === 'project' ? taskSpace.projectId : undefined;
    const statusTone: NonNullable<HomeWorkItem['status']>['tone'] =
      task.status === 'running' ? 'positive' : task.status === 'waiting_input' || task.status === 'waiting_human' ? 'warm' : 'neutral';
    return {
      kind: 'run', id: `active:${task.id}`, title: task.title,
      botName: task.botName, ...(spaceLabel ? { spaceLabel } : {}),
      status: { label: task.statusLabel, tone: statusTone },
      ...(projectId ? { projectId } : {}), ...(task.botId ? { botId: task.botId } : {}),
      ...(task.conversationId ? { conversationId: task.conversationId } : {}), ...(task.runId ? { runId: task.runId } : {}),
    };
  });

  const contextScope: ConversationRef = {
    projectId: activeProjectId ?? null,
    botId: target,
    conversationId: threadId ?? '',
  };
  // F3: When an explicit target messageId is requested and missing, clear turn actions (never fall back to last message).
  const currentMessage = resolveCurrentTurnMessage(scopedMessages, messageTarget, liveThread);
  const turnMessage = turnPanel?.source && sameMessage(turnPanel.source) ?
    scopedMessages.find((m) => m.id === turnPanel.source?.messageId) : undefined;
  const wb30TurnMessage = turnMessage && activeWb30Conversation
    ? activeWb30Conversation.messages.find((m) => m.ref.messageId === turnMessage.id)
    : undefined;
  const turn: TurnRef | undefined = turnMessage ? {
    ...contextScope,
    messageId: turnMessage.id,
    revision: wb30TurnMessage?.ref.revision ?? ('message:' + turnMessage.id),
  } : undefined;
  const turnRunId = wb30TurnMessage
    ? (turnPanel?.source?.runId ?? wb30TurnMessage.runId ?? undefined)
    : (turnPanel?.source?.runId
      ?? (liveThread && turnMessage?.streaming ? state.activeRunId ?? undefined : undefined)
      ?? (turnMessage?.id === currentMessage?.id && threadId ? latestRunIdByConv[threadId] : undefined));
  const turnEvidenceKey = turn ? `${turn.conversationId}:${turn.messageId}` : undefined;
  const turnArtifactRef = turn && activeWb30Conversation
    ? activeWb30Conversation.artifactRefs.find((a) => a.sourceMessageId === turn.messageId)
    : undefined;

  useEffect(() => {
    if (!turn || !turnEvidenceKey) return;
    if (turnPanel?.mode !== 'source' && turnPanel?.mode !== 'run') return;
    let live = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    const evSpace: Wb30Space = activeWb30Conversation?.space ?? activeSpace;
    void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getMessageEvidence(turn.messageId, {
      space: evSpace,
      botId: activeWb30Conversation?.botId ?? turn.botId,
      conversationId: turn.conversationId,
      revision: String(turn.revision),
    })).then((res) => {
      if (live && res?.ok && isCurrentEpoch(reqAdapter, reqEpoch)) {
        setWb30Evidence((prev) => ({ ...prev, [turnEvidenceKey]: res.data }));
      }
    });
    return () => { live = false; };
  }, [adapter, turn?.conversationId, turn?.messageId, turn?.botId, turn?.revision, activeSpaceKey, turnEvidenceKey, turnPanel?.mode]);

  useEffect(() => {
    if (!turnRunId || (turnPanel?.mode !== 'run' && turnPanel?.mode !== 'source')) return;
    let live = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getRun(turnRunId)).then((res) => {
      if (live && res?.ok && isCurrentEpoch(reqAdapter, reqEpoch)) {
        mergeRuns([[turnRunId, res.data]]);
      }
    });
    return () => { live = false; };
  }, [adapter, turnRunId, turnPanel?.mode]);

  useEffect(() => {
    if (turnPanel?.mode !== 'plan' || !turnArtifactRef) return;
    let live = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getArtifactPlan(turnArtifactRef.artifactId, turnArtifactRef.revision)).then((res) => {
      if (live && res?.ok && isCurrentEpoch(reqAdapter, reqEpoch)) {
        latestPlanRevisionRef.current[res.data.planId] = res.data.planRevision;
        setWb30Plans((prev) => ({ ...prev, [turnArtifactRef.artifactId]: res.data }));
        void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getPlan(res.data.planId)).then((planRes) => {
          if (live && planRes?.ok && isCurrentEpoch(reqAdapter, reqEpoch)) {
            latestPlanRevisionRef.current[planRes.data.planId] = planRes.data.planRevision;
          }
        });
      }
    });
    return () => { live = false; };
  }, [adapter, turnPanel?.mode, turnArtifactRef?.artifactId, turnArtifactRef?.revision]);

  const profileUsageWindow = (() => {
    const endDate = new Date(`${agenda.today}T23:59:59.999Z`);
    const endMs = Number.isFinite(endDate.getTime()) ? endDate.getTime() + 86_400_000 : Date.now() + 86_400_000;
    const startMs = endMs - 31 * 86_400_000;
    return {
      from: new Date(startMs).toISOString(),
      to: new Date(endMs).toISOString(),
    };
  })();

  const [usageProject, setUsageProject] = useState(false);
  const selectionSeq = useRef(0);
  const usageSpace: Wb30Space = currentProject && (usageProject || !ordinary)
    ? { kind: 'project', projectId: currentProject } : { kind: 'personal' };
  const usageKey = (id: string, space: Wb30Space) =>
    JSON.stringify([adapterEpoch, accessBinding, scope, id, space.kind, projectOf(space)]);
  useLayoutEffect(() => { setUsageProject(false); }, [profileBotId, currentProject]);
  useLayoutEffect(() => () => { selectionSeq.current++; }, [adapter, viewKey, usageProject]);
  useLayoutEffect(() => {
    reads.current = new Map();
    setTerminalReads({});
    setRecoveries({});
    minRevision.current.clear();
    latestConversations.current.clear();
    setWb30BotUsages({});
  }, [adapter, accessBinding, scope]);
  async function readUsage(id: string, space: Wb30Space) {
    const generation = reads.current;
    const key = usageKey(id, space), seq = (generation.get(key) ?? 0) + 1;
    generation.set(key, seq);
    const res = await runWb30(adapter, adapterEpoch, () => adapter.wb30.getBotUsage(id, { ...profileUsageWindow, space }));
    if (generation !== reads.current || generation.get(key) !== seq || adapter.getState().lastRevocationReason) return;
    const data: ProfileRead<BotUsageResult> = res?.ok && res.data.botId === id
      ? { status: 'ready', value: res.data } : { status: 'error', message: '用量待核实，请重新读取。' };
    setWb30BotUsages(prev => ({ ...prev, [key]: data }));
  }
  useEffect(() => {
    if (page === 'profile' && profileBotId && !state.lastRevocationReason) void readUsage(profileBotId, usageSpace);
  }, [adapter, accessBinding, scope, page, profileBotId, currentProject, usageProject, revision, profileReloadVersion, agenda.today]);

  useEffect(() => {
    if (page !== 'profile' || !profileBotId || state.lastRevocationReason) return;
    let live = true;
    const id = profileBotId, api = adapter.wb30;
    const space = currentProject ? { kind: 'project' as const, projectId: currentProject } : undefined;
    function load<T>(call: () => Promise<Wb30ClientResponse<T>>,
      update: React.Dispatch<React.SetStateAction<Record<string, ProfileRead<T>>>>) {
      update(prev => prev[id] ? prev : { ...prev, [id]: { status: 'loading' } });
      void runWb30(adapter, adapterEpoch, call).then(res => {
        if (!live || !res) return;
        const data: ProfileRead<T> = res.ok ? { status: 'ready', value: res.data } : { status: 'error', message: res.message };
        update(prev => ({ ...prev, [id]: data }));
      });
    }
    void runWb30(adapter, adapterEpoch, () => api.getBotOverview(id, space)).then(res => {
      if (live && res?.ok) setWb30BotOverviews(prev => ({ ...prev, [id]: res.data }));
    });
    load(() => api.getBotRole(id, space), setWb30BotRoles);
    load(() => api.getBotAccess(id, space), setWb30BotAccess);
    load(() => api.getBotAccessAudit(id, space), setWb30BotAccessAudits);
    load(() => api.getBotModel(id, space), setWb30BotModels);
    load(() => api.getBotKnowledge(id, space), setWb30BotKnowledge);
    load(() => api.getBotKnowledgeAudit(id, { space }), setWb30BotKnowledgeAudits);
    return () => { live = false; };
  }, [adapter, accessBinding, page, profileBotId, currentProject, revision, profileReloadVersion, agenda.today]);

  function mapWb30RunToTurnRecord(runDto: GetRunResult, ref: TurnRef): RunRecord {
    let status: RunStatus;
    if (runDto.state === 'stopped' && runDto.stopReceiptId) {
      status = { state: 'stopped', receipt: { runId: runDto.runId, receiptId: runDto.stopReceiptId } };
    } else if (runDto.state === 'stop_failed') {
      status = { state: 'stop-failed', reason: runDto.failureReason ?? '停止执行失败，请重试。' };
    } else if (runDto.state === 'failed') {
      status = { state: 'failed', reason: runDto.failureReason ?? '执行失败。' };
    } else if (runDto.state === 'waiting_input') {
      status = { state: 'waiting-input' };
    } else if (runDto.state === 'stopping' || runDto.state === 'completed') {
      status = { state: runDto.state };
    } else {
      status = { state: 'running' };
    }
    const channelInfo = describeExecutionChannel({
      configuredModelId: runDto.configuredModelId,
      actualChannel: runDto.actualExecutionChannel,
      actualModelVersion: runDto.actualModelVersion,
    });
    const canStop =
      !writeLocked &&
      (runDto.state === 'running' ||
        runDto.state === 'waiting_input' ||
        runDto.state === 'stop_failed');
    return {
      run: { ...ref, runId: runDto.runId },
      title: runDto.state === 'completed' ? '执行完成' : runDto.state === 'stopped' ? '已停止执行' : '正在生成回复',
      status,
      scopeLabel: activeSpaceLabel,
      steps: runDto.steps.map((s) => ({
        id: s.id,
        title: s.title,
        detail: s.detail,
        status: s.status,
      })),
      connectionLabel: channelInfo.channelBadge,
      modelLabel: `${channelInfo.configuredLabel} (${channelInfo.channelBadge})`,
      usage:
        runDto.usage.state === 'confirmed'
          ? {
              state: 'confirmed',
              receiptId: runDto.usage.receiptId,
              requestId: runDto.usage.requestId,
              inputTokens: runDto.usage.inputTokens,
              outputTokens: runDto.usage.outputTokens,
              ...(runDto.usage.costCents !== null && runDto.usage.currency
                ? {
                    charge: {
                      amountLabel: (runDto.usage.costCents / 100).toFixed(2),
                      currency: runDto.usage.currency,
                    },
                  }
                : {}),
            }
          : { state: runDto.usage.state, reason: runDto.usage.reason },
      canStop,
      stopUnavailableReason: canStop ? undefined : writeLocked ? (runtimeWriteLocked ? '本地运行时连接已断开，写入操作已暂停。' : '当前角色只读') : '当前运行已进入终态或正在停止。',
      continuityNote: '停止需以服务端持久化回执为准；离开页面后可重新查询该运行状态。',
    };
  }

  function mapWb30EvidenceToTurnRecord(dto: GetMessageEvidenceResult, ref: TurnRef): EvidenceRecord {
    return {
      turn: ref,
      targetMessageId: dto.targetMessageId,
      sourceLinkKey: dto.sourceLinkKey,
      answerComplete: dto.answerComplete,
      judgment: dto.judgments.length > 0 ? dto.judgments.join('；') : undefined,
      gaps: dto.gaps.length > 0 ? dto.gaps.join('；') : undefined,
      items: dto.citations.map((c) =>
        c.available
          ? {
              id: c.id,
              ordinal: c.ordinal,
              name: c.locationLabel ?? `${c.sheet}`,
              state: 'readable' as const,
              target: {
                attachmentId: c.attachmentId,
                messageId: c.targetMessageId,
                revision: c.fileRevision,
                sheetId: c.sheet,
                selectionId: c.id,
                range: c.range,
              },
              locationLabel: c.locationLabel ?? c.sheet,
              fact: c.fact ?? dto.facts[c.ordinal - 1] ?? '',
            }
          : {
              id: c.id,
              ordinal: c.ordinal,
              name: c.locationLabel ?? c.attachmentId,
              state: 'unreadable' as const,
              reason: c.unavailableReason ?? '附件或版本暂不可读取。',
            },
      ),
    };
  }

  const turnControls = { onClose: closePanel, returnFocusRef: returnFocus, overlayMode: isDrawerOverlay };
  const wb30RunRecord = turnRunId ? wb30Runs[turnRunId] : undefined;
  const wb30EvidenceRecord = turnEvidenceKey ? wb30Evidence[turnEvidenceKey] : undefined;
  const wb30PlanRecord = turnArtifactRef ? wb30Plans[turnArtifactRef.artifactId] : undefined;

  // C13 · Real context items (conversation messages, attachments with sheet/range selections, knowledge libraries) + dynamic noTransfer capability (closes C2-A-03)
  const convBotIdForContext = activeWb30Conversation?.botId ?? target;
  const contextLibraries = wb30ContextKnowledge[convBotIdForContext] ?? [];
  const convAttachments = activeWb30Conversation?.attachments ?? [];
  const convAttachmentTransferAllowed = activeWb30Conversation?.attachmentTransferAllowed ?? true;
  const contextNoTransfer = !convAttachmentTransferAllowed;
  const contextRealMessages = scopedMessages.filter((m) => !m.id.startsWith('client_'));
  const contextItems: ContextItem[] = threadId
    ? [
        {
          kind: 'conversation',
          id: threadId,
          label: '当前对话',
          detail: contextRealMessages.length ? `已包含 ${contextRealMessages.length} 条消息` : undefined,
          messages: contextRealMessages.map((m) => ({ id: m.id, label: m.content.slice(0, 65) })),
          initialMessageIds: contextRealMessages.map((m) => m.id),
        },
        ...convAttachments.map((att): ContextItem => {
          const sourceMsgId =
            activeWb30Conversation?.messages.find((m) => m.attachmentIds.includes(att.attachmentId))?.ref.messageId ??
            contextRealMessages[0]?.id ??
            att.attachmentId;
          const mappedSelections = att.availableSelections.map((sel, idx) => ({
            attachmentId: sel.attachmentId,
            messageId: sourceMsgId,
            revision: sel.fileRevision,
            sheetId: sel.sheet,
            selectionId: `${sel.attachmentId}:${sel.sheet}:${idx}`,
            range: sel.range,
            label: formatAttachmentRange(sel.sheet, sel.range),
          }));
          return {
            kind: 'attachment',
            id: att.attachmentId,
            label: att.name,
            selections: mappedSelections,
            initialSelectionId: mappedSelections[0]?.selectionId ?? null,
            ...(att.status !== 'ready'
              ? { unavailableReason: att.unavailableReason ?? '附件暂不可读取。' }
              : {}),
          };
        }),
        ...contextLibraries.map((lib): ContextItem => ({
          kind: 'knowledge',
          id: `knowledge:${lib.libraryId}`,
          label: lib.label,
          knowledgeId: lib.libraryId,
          revision: lib.revision,
          detail: `${spaceLabelOf(lib.scope)} · 版本 ${lib.revision}`,
        })),
      ]
    : [];
  const contextInitialSelectedIds: string[] = threadId
    ? [
        ...(contextRealMessages.length > 0 ? [threadId] : []),
        ...(!contextNoTransfer
          ? convAttachments
              .filter((att) => att.status === 'ready' && att.availableSelections.length > 0)
              .map((att) => att.attachmentId)
          : []),
      ]
    : [];

  // C05 · Project assignees from active workspace bots + any plan task owners (closes C2-A-01)
  const planAssignees = (() => {
    const map = new Map<string, { readonly id: string; readonly label: string }>();
    for (const bot of bots) {
      if (isAvailableBot(bot, wb30BotFor(bot.id))) {
        map.set(bot.id, { id: bot.id, label: name(bot.id) });
      }
    }
    for (const task of wb30PlanRecord?.tasks ?? []) {
      if (task.ownerId && !map.has(task.ownerId)) {
        map.set(task.ownerId, { id: task.ownerId, label: actorDisplayName(task.ownerId) });
      }
    }
    return Array.from(map.values());
  })();
  const planProjects = (() => {
    const list: Array<{ readonly id: string; readonly label: string; readonly assignees: typeof planAssignees }> = [];
    if (currentProject) {
      list.push({ id: currentProject, label: project, assignees: planAssignees });
    }
    const initPid = wb30PlanRecord?.initialProjectId;
    if (initPid && !list.some((p) => p.id === initPid)) {
      list.push({
        id: initPid,
        label: spaceLabelOf({ kind: 'project', projectId: initPid }),
        assignees: planAssignees,
      });
    }
    return list;
  })();

  const turnProps: TurnDrawerProps | undefined = turnPanel?.mode === 'context' ? {
    ...turnControls,
    mode: 'context',
    conversation: contextScope,
    onApplyContext:
      !writeLocked && threadId
        ? async (req) => {
            const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
            const messageIds = req.selections
              .filter((s): s is Extract<typeof s, { kind: 'conversation' }> => s.kind === 'conversation')
              .flatMap((s) => s.messageIds);
            const selections = contextNoTransfer
              ? []
              : req.selections
                  .filter((s): s is Extract<typeof s, { kind: 'attachment' }> => s.kind === 'attachment')
                  .map((s) => ({
                    attachmentId: s.target.attachmentId,
                    fileRevision: String(s.target.revision),
                    sheet: s.target.sheetId,
                    range: s.target.range,
                  }));
            const knowledgeRefs = req.selections
              .filter((s): s is Extract<typeof s, { kind: 'knowledge' }> => s.kind === 'knowledge')
              .map((s) => {
                const matchedLib = contextLibraries.find((lib) => lib.libraryId === s.knowledgeId);
                return {
                  knowledgeId: s.knowledgeId,
                  revision: String(s.revision),
                  scope: matchedLib?.scope ?? activeSpace,
                };
              });
            const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.stageContext({
              operationId: makeWb30OperationId('ctx'),
              space: activeSpace,
              expectedRevision: null,
              expectedPolicyEpoch: currentPolicyEpoch,
              conversationId: threadId,
              botId: convBotIdForContext,
              messageIds,
              selections,
              knowledgeRefs,
              noTransfer: contextNoTransfer || Boolean(req.noTransfer),
            }));
            if (!res) return { ok: false, reason: '工作区已切换，操作已取消。' };
            if (!res.ok) {
              return { ok: false, reason: res.message };
            }
            setStagedContextRevisions((prev) => ({
              ...prev,
              [threadId]: res.data.contextRevision,
            }));
            setNotice(
              res.data.noTransfer
                ? '已保存纯文本下轮上下文（不传输附件，附件读取为 0）。'
                : '已保存下轮上下文选区，将在下一条消息发送时生效。',
            );
            return {
              ok: true,
              contextRevision: res.data.contextRevision,
              receiptId: res.data.receipt.receiptId,
            };
          }
        : undefined,
    data: {
      state: 'ready', value: {
        conversation: contextScope,
        revision:
          stagedContextRevisions[threadId ?? ''] ??
          JSON.stringify([
            scopedMessages.map((m) => m.id),
            convAttachments.map((a) => `${a.attachmentId}:${a.fileRevision}:${a.status}`),
            contextLibraries.map((l) => `${l.libraryId}:${l.revision}`),
            contextNoTransfer,
          ]),
        identity: { botName: chatBot.label, spaceLabel: activeSpaceLabel },
        items: contextItems,
        initiallySelectedIds: contextInitialSelectedIds,
        applyCapability: !writeLocked && threadId
          ? { state: 'connected' }
          : { state: 'unavailable', reason: writeLocked ? '当前写入已暂停。' : '请先打开具体对话后再应用上下文选区。' },
        attachmentCapability: contextNoTransfer
          ? {
              state: 'unavailable',
              reason: '当前通道不支持传输附件（附件未传输，仅保留元数据），可仅基于会话文本继续。',
            }
          : { state: 'connected' },
        noTransfer: contextNoTransfer,
        excludedLabel: '其他 Bot 的会话、未发送的草稿与未选中的文件。',
      },
    },
  } : turnPanel?.mode === 'plan' && turn && currentProject ? {
    ...turnControls,
    mode: 'plan',
    turn,
    onRetainDrafts: !writeLocked
      ? (retained) => {
          const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
          if (threadId) {
            setRetainedPlanDraftsByConv((prev) => ({
              ...prev,
              [threadId]: retained.tasks,
            }));
          }
          void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getPlan(retained.planId)).then((planRes) => {
            if (planRes?.ok && isCurrentEpoch(reqAdapter, reqEpoch)) {
              latestPlanRevisionRef.current[planRes.data.planId] = planRes.data.planRevision;
              if (threadId) {
                setRetainedPlanDraftsByConv((prev) => ({
                  ...prev,
                  [threadId]: planRes.data.retainedDrafts.map((t) => ({
                    id: t.taskId,
                    title: t.title,
                    ownerId: t.ownerId,
                    dueDate: t.dueDate,
                    scope: t.scope,
                  })),
                }));
              }
            }
          });
          setNotice(`已保留 ${retained.tasks.length} 项未提交草稿在本对话中。`);
        }
      : undefined,
    onSubmitTasks:
      !writeLocked && wb30PlanRecord
        ? async (req): Promise<readonly TaskOutcome[]> => {
            const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
            const currentPlanRev =
              latestPlanRevisionRef.current[wb30PlanRecord.planId] ?? wb30PlanRecord.planRevision;
            const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.createPlanTasks(wb30PlanRecord.planId, {
              operationId: makeWb30OperationId('plan'),
              space: wb30PlanRecord.sourceRef.space,
              expectedRevision: currentPlanRev,
              expectedPolicyEpoch: currentPolicyEpoch,
              planId: wb30PlanRecord.planId,
              planRevision: currentPlanRev,
              sourceRef: wb30PlanRecord.sourceRef,
              targetProjectId: req.projectId,
              tasks: req.tasks.map((t) => ({
                taskId: t.id,
                title: t.title,
                ownerId: t.ownerId,
                dueDate: t.dueDate,
                scope: t.scope,
                idempotencyKey: t.idempotencyKey,
              })),
              carryIds: req.carryIds,
            }));
            if (!res) return req.tasks.map((t) => ({ taskId: t.id, state: 'failed' as const, reason: '工作区已切换，操作已取消。' }));
            if (!res.ok) {
              return req.tasks.map((t) => ({
                taskId: t.id,
                state: 'failed' as const,
                reason: res.message,
              }));
            }
            latestPlanRevisionRef.current[wb30PlanRecord.planId] = res.data.planRevision;
            return res.data.items.flatMap((item): TaskOutcome[] => {
              if (item.status === 'created' && item.workItemId) {
                return [{
                  taskId: item.taskId,
                  state: 'created',
                  workItemId: item.workItemId,
                  receiptId: item.receiptId ?? undefined,
                  attemptCount: item.attemptCount,
                }];
              }
              if (item.status === 'failed') {
                return [{
                  taskId: item.taskId,
                  state: 'failed',
                  reason: item.reason ?? '任务创建失败',
                  attemptCount: item.attemptCount,
                }];
              }
              return [];
            });
          }
        : undefined,
    data: wb30PlanRecord
      ? {
          state: 'ready',
          value: {
            turn,
            targetMessageId: wb30PlanRecord.sourceRef.messageId,
            id: wb30PlanRecord.planId,
            revision: wb30PlanRecord.planRevision,
            artifactTitle: turnArtifactRef?.title ?? targetThread?.title ?? '当前回复',
            artifactRevisionLabel: wb30PlanRecord.artifactRevision,
            projects: planProjects,
            initialProjectId: wb30PlanRecord.initialProjectId ?? currentProject,
            initiallySelectedIds: wb30PlanRecord.initiallySelectedIds,
            tasks: wb30PlanRecord.tasks.map((t) => ({
              id: t.taskId,
              title: t.title,
              ownerId: t.ownerId,
              dueDate: t.dueDate,
              scope: t.scope,
            })),
            carry: [],
            capability: writeLocked
              ? { state: 'unavailable', reason: '当前写入已暂停。' }
              : { state: 'connected' },
          },
        }
      : { state: 'ready', value: {
          turn, id: turn.messageId, revision: turn.revision, artifactTitle: targetThread?.title ?? '当前回复',
          artifactRevisionLabel: '原消息', projects: planProjects,
          initialProjectId: currentProject, initiallySelectedIds: [], tasks: [], carry: [],
          capability: { state: 'unavailable', reason: '当前消息尚未关联可拆分的项目成果。可先从原话登记工作项。' },
        } },
  } : turn && (turnPanel?.mode === 'run' || turnPanel?.mode === 'source') ? {
    ...turnControls,
    mode: turnPanel.mode,
    turn,
    tab: turnTab,
    onTabChange: setTurnTab,
    identity: { botName: chatBot.label, spaceLabel: activeSpaceLabel },
    evidence: wb30EvidenceRecord
      ? { state: 'ready', value: mapWb30EvidenceToTurnRecord(wb30EvidenceRecord, turn) }
      : { state: 'empty', reason: '当前消息没有可核实的附件、版本及选区。' },
    onQuoteEvidence: canEditDraft
      ? (req) => {
          const msg = scopedMessages.find((m) => m.id === req.turn.messageId);
          const citedLabels = wb30EvidenceRecord?.citations
            .filter((c) => req.evidenceIds.includes(c.id))
            .map((c) => c.locationLabel ?? c.sheet)
            .filter(Boolean);
          const citeSuffix =
            citedLabels && citedLabels.length > 0
              ? `（引用依据：${citedLabels.join('、')}）`
              : '（引用依据）';
          const excerpt = msg ? `\n「${msg.content.slice(0, 240)}」` : '';
          text((typed ? typed + '\n' : '') + `请解释这段回答的依据${citeSuffix}。${excerpt}`);
          requestAnimationFrame(() => input.current?.focus());
        }
      : undefined,
    onLocateEvidence: async (req) => {
      const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
      const sel = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getAttachmentSelection(req.target.attachmentId, {
        fileRevision: String(req.target.revision),
        sheet: req.target.sheetId,
        range: req.target.range,
        space: activeSpace,
      }));
      if (!sel || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
      if (!sel.ok) {
        setNotice(sel.message);
      } else if (!sel.data.available) {
        setNotice(`附件选区不可用：${sel.data.reason}`);
      } else {
        setNotice(`已核对附件选区 ${sel.data.sheet}（共 ${sel.data.rows.length} 行）。`);
      }
    },
    runId: turnRunId,
    run: wb30RunRecord
      ? { state: 'ready', value: mapWb30RunToTurnRecord(wb30RunRecord, turn) }
      : liveThread && turnMessage?.streaming && state.activeRunId
        ? {
            state: 'ready', value: {
              run: { ...turn, runId: state.activeRunId }, title: '正在生成回复', status: { state: 'running' },
              scopeLabel: activeSpaceLabel, steps: [], usage: { state: 'unavailable', reason: '暂无可回读的请求用量。' },
              canStop: false, stopUnavailableReason: '当前通道无法核实停止回执。',
              continuityNote: '离开后可查看已有对话。',
            },
          }
        : { state: 'empty', reason: '暂无该轮可核实的运行历史、停止回执和用量。' },
    onRefreshRun: async (runRef) => {
      const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
      const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getRun(runRef.runId));
      if (res?.ok && isCurrentEpoch(reqAdapter, reqEpoch)) {
        mergeRuns([[runRef.runId, res.data]]);
      }
    },
    onRequestStop:
      !writeLocked
        ? async (runRef) => {
            const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
            const latestRun = wb30Runs[runRef.runId];
            const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.stopRun(runRef.runId, {
              operationId: makeWb30OperationId('stop'),
              space: activeSpace,
              expectedRevision: latestRun?.revision ?? null,
              expectedPolicyEpoch: currentPolicyEpoch,
              runId: runRef.runId,
              reason: 'operator_requested_stop',
            }));
            if (!res) return { state: 'rejected', reason: '工作区已切换，操作已取消。' };
            if (!res.ok) return { state: 'rejected', reason: res.message };
            const refreshed = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getRun(runRef.runId));
            if (refreshed?.ok && isCurrentEpoch(reqAdapter, reqEpoch)) {
              mergeRuns([[runRef.runId, refreshed.data]]);
            }
            return { state: 'accepted', runId: runRef.runId };
          }
        : undefined,
  } : undefined;

  const chatThread: ChatThread = !threadId ? {
    status: 'new',
    suggestions: chatSuggestions,
    description: '发送后将创建独立的新会话，绝不投递到既有会话。',
  } : activeWb30Conversation || loadedThread || liveThread ? {
    status: 'ready', ref: { botId: target, ...(activeProjectId ? { projectId: activeProjectId } : {}), conversationId: threadId },
    messages: scopedMessages.map((m) => {
      const wb30Msg = activeWb30Conversation?.messages.find((item) => item.ref.messageId === m.id);
      const ref: ChatMessageRef = {
        botId: target,
        ...(activeProjectId ? { projectId: activeProjectId } : {}),
        conversationId: threadId,
        messageId: m.id,
        runId: wb30Msg?.runId ?? (m.streaming ? streamId ?? state.activeRunId ?? undefined : undefined),
      };
      // F3: Separate replyMessageId from sourceMessageId (never require both sides to equal m.id)
      const wb30Link = activeWb30Conversation?.sourceLinks.find(
        (link) => link.replyMessageId === m.id && link.targetRef.botId === target && link.targetRef.conversationId === threadId,
      );
      const legacyPointer = !wb30Link
        ? sourceLinks?.find(
            ([id, link]) =>
              id === m.id &&
              link.botId === target &&
              link.projectId === currentProject &&
              link.conversationId === threadId,
          )
        : undefined;
      const preloadedEvidence = wb30Evidence[`${threadId}:${m.id}`];
      const mappedCitations: ChatCitation[] =
        preloadedEvidence && preloadedEvidence.citations.length > 0
          ? preloadedEvidence.citations.map((c) => ({
              id: c.id,
              number: c.ordinal,
              label: c.locationLabel ?? c.sheet,
              attachmentId: c.attachmentId,
            }))
          : wb30Link
            ? [{ id: wb30Link.linkKey, number: 1, label: '关联原话来源' }]
            : legacyPointer
              ? [{ id: legacyPointer[1].messageId, number: 1, label: '本项目原话来源' }]
              : [];
      const mappedAttachments: ChatAttachment[] = (wb30Msg?.attachmentIds ?? []).map((attId) => {
        const meta = activeWb30Conversation?.attachments?.find((a) => a.attachmentId === attId);
        const firstSel = meta?.availableSelections[0];
        const attName = meta?.name ?? attId;
        return {
          id: attId,
          name: attName,
          kind: /\.(xlsx?|csv)$/i.test(attName) ? 'table' : 'document',
          availability: meta && meta.status !== 'ready' ? 'unavailable' : 'available',
          ...(firstSel
            ? {
                selection: {
                  label: formatAttachmentRange(firstSel.sheet, firstSel.range),
                  startLine: firstSel.range.kind === 'rows' ? firstSel.range.from : 1,
                  endLine: firstSel.range.kind === 'rows' ? firstSel.range.to : 1,
                },
              }
            : {}),
        };
      });
      const msgArtRef = activeWb30Conversation?.artifactRefs.find((a) => a.sourceMessageId === m.id);
      const savedArtifact = msgArtRef
        ? savedResultsByKey[`${msgArtRef.artifactId}:${msgArtRef.revision}`]
        : undefined;
      const mappedResult: ChatResult | undefined = msgArtRef
        ? {
            id: msgArtRef.artifactId,
            title: msgArtRef.title,
            revision: msgArtRef.revision,
            subtitle: `草稿 ${msgArtRef.revision === 'rev-1' ? 'v1' : msgArtRef.revision}`,
            ...(savedArtifact ? { saved: savedArtifact } : {}),
          }
        : undefined;
      return {
        source: ref, role: m.role, senderName: m.role === 'assistant' ? name(target) : m.senderName, streaming: m.streaming,
        time: { iso: m.timestamp, label: clock(m.timestamp) },
        day: new Date(m.timestamp).toLocaleDateString('zh-CN'),
        blocks: [[{ kind: 'text', text: m.content }]],
        ...(mappedAttachments.length > 0 ? { attachments: mappedAttachments } : {}),
        citations: mappedCitations,
        ...(mappedResult ? { result: mappedResult } : {}),
        bookmarked: Boolean(wb30Msg?.bookmarked) || stars.includes(messageBookmark(ref)),
      };
    }),
  } : failed || threadFailed || !targetThread ? { status: 'failed', message: '无法读取此会话。请复核项目范围后重试。' } :
    { status: 'loading' };

  function completedAssistantMessage(messageId: string) {
    if (!canEditDraft || !threadId || messageId.startsWith('client_')) return;
    return scopedMessages.find((message) => message.id === messageId && message.role === 'assistant' && !message.streaming);
  }

  const messageRef: ChatMessageRef | undefined = currentMessage && threadId ? {
    messageId: currentMessage.id,
    ...(activeProjectId ? { projectId: activeProjectId } : {}),
    botId: target,
    conversationId: threadId,
    runId: activeWb30Conversation?.messages.find((m) => m.ref.messageId === currentMessage.id)?.runId ?? undefined,
  } : undefined;
  const authorizedBot = bots.find((b) => b.id === profileBotId);
  const wb30ProfileOverview = profileBotId ? wb30BotOverviews[profileBotId] : undefined;
  const profileLocation = currentProject ? {
    scope: { kind: 'project' as const, projectId: currentProject }, label: project, description: '此授权项目的会话与工作记录',
  } : undefined;
  const profileActivity = authorizedBot && profileLocation && index ?
    mapProfileProjectActivity(index, authorizedBot.id, profileLocation, dateTime) : undefined;
  const rawOverviewKnowledge = profileBotId ? wb30BotKnowledge[profileBotId] : undefined;
  const rawOverviewAccess = profileBotId ? wb30BotAccess[profileBotId] : undefined;
  const desktopOverviewKnowledge = isDesktop
    ? rawOverviewKnowledge?.status === 'ready'
      ? rawOverviewKnowledge.value.libraries.length > 0
        ? `已关联 ${rawOverviewKnowledge.value.libraries.length} 个知识库`
        : '暂未关联知识库（可在知识页配置）'
      : '在知识页查看配置'
    : undefined;
  const desktopOverviewPermissions = isDesktop
    ? rawOverviewAccess?.status === 'ready'
      ? `已配置 ${rawOverviewAccess.value.skills.length} 项技能、${rawOverviewAccess.value.tools.length} 项工具权限`
      : '按授权项目范围生效'
    : undefined;
  const mappedProfileOverview = wb30ProfileOverview
    ? (() => {
        const meta = formatBotDisplayMeta(
          wb30ProfileOverview.bot.botId,
          wb30ProfileOverview.bot.name,
          wb30ProfileOverview.bot.responsibility,
        );
        return mapWb30BotOverview(
          {
            ...wb30ProfileOverview,
            bot: {
              ...wb30ProfileOverview.bot,
              name: meta.name,
              responsibility: meta.responsibility,
            },
          },
          {
            resolveLocationLabel: spaceLabelOf,
            formatUpdated: dateTime,
            suggestions: wb30ProfileOverview.bot.capabilities.canStart
              ? chatSuggestions.map((item) => ({
                  id: item.id,
                  title: item.label,
                  text: item.text,
                  icon: item.icon && profileSuggestionIcons[item.icon],
                }))
              : [],
            ...(isDesktop ? { knowledge: desktopOverviewKnowledge, permissions: desktopOverviewPermissions } : {}),
            icon: botAppearance(wb30ProfileOverview.bot.botId).profile,
            tone: botAppearance(wb30ProfileOverview.bot.botId).profileTone,
          },
        );
      })()
    : undefined;

  const activeSection: WorkbenchNavProps['activeSection'] =
    panel === 'search' ? 'search' : page === 'chat' || page === 'bots' || page === 'profile' ? 'chat' :
      page === 'projects' ? 'projects' : 'home';
  const navHomePage = homePage === 'calendar' ? 'schedule' : homePage;
  const navSelection: WorkbenchNavProps['selection'] =
    page === 'chat' ? threadId ? {
      kind: 'conversation',
      scope: {
        botId: target,
        conversationId: threadId,
        ...(activeProjectId ? { projectId: activeProjectId } : {}),
      },
    } : { kind: 'new-chat', botId: target } :
    page === 'bots' || page === 'profile' ? { kind: 'bots' } :
    page === 'projects' && currentProject ? { kind: 'project', projectId: currentProject } :
    { kind: 'home', page: navHomePage };

  // Lazy-fetch bot overview authorized spaces when on C01 new chat or when opening the space picker (0 extra calls on Today cold open)
  useEffect(() => {
    if (!index || !target || wb30BotOverviews[target]) return;
    if (panel !== 'space' && !(page === 'chat' && !threadId)) return;
    let live = true;
    const reqAdapter = adapter, reqEpoch = adapterEpochRef.current;
    void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getBotOverview(target)).then((res) => {
      if (!live || !res?.ok || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
      setWb30BotOverviews((prev) => ({ ...prev, [target]: res.data }));
    });
    return () => {
      live = false;
    };
  }, [adapter, index, target, page, threadId, panel, wb30BotOverviews]);

  const availableNewChatSpaces: readonly Wb30Space[] = (() => {
    const list: Wb30Space[] = [{ kind: 'personal' }];
    const seenProjects = new Set<string>();
    const addProject = (pid: string | undefined) => {
      if (!pid || seenProjects.has(pid)) return;
      seenProjects.add(pid);
      list.push({ kind: 'project', projectId: pid });
    };
    addProject(currentProject);
    for (const spaceItem of wb30BotOverviews[target]?.spaces ?? []) {
      if (spaceItem.kind === 'project') addProject(spaceItem.projectId);
    }
    for (const overview of Object.values(wb30BotOverviews)) {
      for (const spaceItem of overview.spaces) {
        if (spaceItem.kind === 'project') addProject(spaceItem.projectId);
      }
    }
    for (const conv of Object.values(wb30Conversations)) {
      if (conv.space.kind === 'project') addProject(conv.space.projectId);
    }
    for (const dec of wb30Home?.decisions ?? []) {
      if (dec.space.kind === 'project') addProject(dec.space.projectId);
    }
    for (const t of wb30Home?.tasks ?? []) {
      if (t.space.kind === 'project') addProject(t.space.projectId);
    }
    return list;
  })();
  const unavailableSetting = (message: string) => ({ status: 'unavailable' as const, message });
  const profileSpaceLabel = (s: ProfileScope): string => spaceLabelOf(s);
  const profileActiveSpace: Wb30Space = currentProject
    ? { kind: 'project', projectId: currentProject }
    : { kind: 'personal' };

  function mapWb30ProfileWriteError<T>(
    res: Extract<Wb30ClientResponse<T>, { ok: false }>,
  ): ProfileWriteResult {
    if (res.status === 409 || res.code === 'REVISION_CONFLICT') {
      return {
        status: 'conflict',
        currentRevision: res.error.currentRevision ?? undefined,
        message: res.message,
      };
    }
    if (
      res.status === 403 ||
      res.status === 401 ||
      res.code === 'FORBIDDEN' ||
      res.code === 'READ_ONLY_ROLE' ||
      res.code === 'ACTOR_REVOKED' ||
      res.code === 'UNAUTHENTICATED'
    ) {
      return { status: 'denied', message: res.message };
    }
    return { status: 'failed', message: res.message };
  }

  function parseProfileBudgetId(budgetId: string): number | null {
    if (budgetId === 'unlimited') return null;
    const match = /^budget-[a-z]+-(\d+)$/i.exec(budgetId);
    if (match && match[1]) {
      return Number(match[1]);
    }
    return null;
  }

  // B09 · Role projection
  const rawProfileRoleRead = profileBotId ? wb30BotRoles[profileBotId] : undefined;
  const profileRoleRead: ProfileRead<ProfileRole> = !rawProfileRoleRead
    ? { status: 'loading' }
    : rawProfileRoleRead.status !== 'ready'
      ? rawProfileRoleRead
      : (() => {
          const meta = formatBotDisplayMeta(
            rawProfileRoleRead.value.botId,
            rawProfileRoleRead.value.name,
            rawProfileRoleRead.value.description,
          );
          return {
            status: 'ready' as const,
            value: {
              revision: rawProfileRoleRead.value.botRevision,
              value: {
                name: meta.name,
                description: meta.responsibility,
                instructions: rawProfileRoleRead.value.instruction,
              },
              history: {
                status: 'ready' as const,
                value: rawProfileRoleRead.value.history.map((entry) => ({
                  revision: entry.botRevision,
                  date: dateTime(entry.createdAt),
                  label: entry.label,
                })),
              },
              trial: rawProfileRoleRead.value.trialAvailable
                ? { disclosure: rawProfileRoleRead.value.trialDisclosure }
                : undefined,
            },
          };
        })();

  // B10 · Access projection
  const rawProfileAccessRead = profileBotId ? wb30BotAccess[profileBotId] : undefined;
  const rawProfileAccessAuditRead = profileBotId ? wb30BotAccessAudits[profileBotId] : undefined;
  const profileAccessRead: ProfileRead<ProfileAccess> = !rawProfileAccessRead
    ? { status: 'loading' }
    : rawProfileAccessRead.status !== 'ready'
      ? rawProfileAccessRead
      : {
          status: 'ready',
          value: mapWb30AccessToProfileAccess(
            rawProfileAccessRead.value,
            rawProfileAccessAuditRead ?? { status: 'loading' },
            {
              resolveLocationLabel: profileSpaceLabel,
              formatAuditDate: dateTime,
            },
          ),
        };

  // B11 · Model & Usage projection
  const rawProfileModelRead = profileBotId ? wb30BotModels[profileBotId] : undefined;
  const rawProfileUsageRead = profileBotId ? wb30BotUsages[usageKey(profileBotId, usageSpace)] : undefined;
  const entries = rawProfileUsageRead?.status === 'ready' ? rawProfileUsageRead.value.entries : [];
  const recentById = new Map<string, BotUsageResult['entries'][number]>();
  for (const entry of [...entries].sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))) {
    if (entry.conversationId?.trim() && !recentById.has(entry.conversationId)) recentById.set(entry.conversationId, entry);
  }
  const profileDto = rawProfileModelRead?.status === 'ready' ? rawProfileModelRead.value : undefined;
  const confirmedStub = profileDto?.connectionId === 'conn-offline-stub' || profileDto?.executionChannel === 'offline-stub';
  const limitation = confirmedStub
    ? '当前运行通道为离线模拟（offline-stub · 0 真实模型调用），配置默认值仅作用于保存后的新对话。'
    : profileDto?.connectionStatus === 'unavailable' ? '当前连接不可用，请重新选择。' : undefined;
  const profileModelRead: ProfileRead<ProfileModelWithRuntime> = !rawProfileModelRead
    ? { status: 'loading' }
    : rawProfileModelRead.status !== 'ready'
      ? rawProfileModelRead
      : (() => {
          const dto = rawProfileModelRead.value;
          const dtoActualChannel = resolveModelDtoChannel(dto);
          const dtoIsOfflineStub = dtoActualChannel === 'offline-stub' && confirmedStub;
          const labels: Record<string, string> = {
            'gemini-4-neon': 'Gemini 4 Neon', 'gpt-6.3-astra': 'GPT-6.3 Astra', 'grok-4.7': 'Grok 4.7',
            'claude-opus-5-5': 'Claude Opus 5.5', 'claude-opus-5.5': 'Claude Opus 5.5',
            'offline-stub-default': '离线模拟默认', owner_personal: '个人订阅', team_project: '团队账户',
          };
          const options = (ids: readonly string[]) => [...new Set(ids)].map(id => ({ id, label: labels[id] ?? id }));
          const connections: ModelConnectionWithStatus[] = [];
          const descriptors = dto.availableConnections;
          for (const c of descriptors ?? []) {
            if (connections.some(item => item.id === c.connectionId)) continue;
            const blocked = !c.supportedCurrencies.includes(dto.currency) ||
              (c.executionChannel === 'byos_internal_self_use' && c.status !== 'available');
            connections.push({
              id: c.connectionId, label: c.label, description: c.connectionId,
              status: blocked ? 'unavailable' : c.status, unavailableReason: c.unavailableReason,
              executionChannel: c.executionChannel, models: options(c.supportedModelIds),
              meteringOwners: options(c.allowedBillingOwners),
            });
          }
          const models = dtoActualChannel === 'byos_internal_self_use'
            ? [...liveBuckets.keys()].filter(key => key.startsWith(dto.connectionId + '/')).map(key => key.split('/')[1]!)
            : ['gemini-4-neon', 'gpt-6.3-astra', 'claude-opus-5.5'];
          const owners = ['owner_personal', 'team_project'];
          if (!isDesktop || dtoIsOfflineStub) models.push('offline-stub-default');
          if (!connections.some(c => c.id === dto.connectionId)) {
            connections.push({
              id: dto.connectionId, label: dtoIsOfflineStub ? '本地离线模拟连接' : dto.connectionId,
              status: descriptors || (!dto.executionChannel && !dtoIsOfflineStub) ? 'unavailable' : dto.connectionStatus,
              unavailableReason: dto.connectionStatusReason,
              executionChannel: dtoActualChannel, models: options([dto.defaultModelId, ...models]),
              meteringOwners: options([dto.billingOwner, ...owners]),
            });
          }
          if (!descriptors) {
            if ((!isDesktop || dtoIsOfflineStub) && dto.connectionId !== 'conn-offline-stub') {
              connections.push({
                id: 'conn-offline-stub', label: '本地离线模拟连接', status: 'available',
                executionChannel: 'offline-stub', models: options(models), meteringOwners: options(owners),
              });
            }
          }
          const ccyLower = dto.currency.toLowerCase();
          const standardBudgets: ProfileOption[] = [
            { id: `budget-${ccyLower}-1000`, label: `${dto.currency} 10.00 / 轮` },
            { id: `budget-${ccyLower}-5000`, label: `${dto.currency} 50.00 / 轮` },
            { id: `budget-${ccyLower}-20000`, label: `${dto.currency} 200.00 / 轮` },
            { id: 'unlimited', label: '不设单轮上限（受账户总额度保护）' },
          ];
          const currentBudgetId =
            dto.budgetCents === null ? 'unlimited' : `budget-${ccyLower}-${dto.budgetCents}`;
          if (!standardBudgets.some((b) => b.id === currentBudgetId)) {
            standardBudgets.unshift({
              id: currentBudgetId,
              label: `${dto.currency} ${((dto.budgetCents ?? 0) / 100).toFixed(2)} / 轮`,
            });
          }
          const unavailablePolicies: readonly ProfileOption[] = [
            { id: 'ask', label: '询问我', description: '连接不可用时暂停并询问，严禁静默改路。' },
            { id: 'stop', label: '停止此轮', description: '连接不可用时立即停止并保留草稿。' },
            { id: 'fail_closed', label: '失败阻断', description: '连接不可用时返回错误并记录审计。' },
          ];
          const mapped = mapWb30ModelToProfile(dto, {
            connections, budgets: standardBudgets, unavailablePolicies,
            usage: rawProfileUsageRead ?? { status: 'loading' },
            periodLabel: spaceLabelOf(usageSpace) + ' · 近 30 天用量与费用',
            executionSnapshot: { configuredModelId: dto.defaultModelId, actualExecutionChannel: dtoActualChannel,
              actualModelVersion: dtoIsOfflineStub ? 'offline-stub-v1' : undefined },
          });
          if (mapped.usage.status !== 'ready') return { status: 'ready', value: mapped };
          const hits = new Map(entries.map(entry => [entry.requestId, entry.cachedInputTokens]));
          const requests = mapped.usage.value.requests.map(request => {
            const count = hits.get(request.requestId);
            const suffix = count == null ? '待核实' : count + ' Tokens';
            return { ...request, connection: request.connection + ' · 缓存命中 ' + suffix };
          });
          const usage = { status: 'ready' as const, value: { ...mapped.usage.value, requests } };
          return { status: 'ready', value: { ...mapped, usage } };
        })();

  // B12 · Knowledge & Preferences projection
  const rawProfileKnowledgeRead = profileBotId ? wb30BotKnowledge[profileBotId] : undefined;
  const rawProfileKnowledgeAuditRead = profileBotId ? wb30BotKnowledgeAudits[profileBotId] : undefined;
  const profileKnowledgeRead: ProfileRead<ProfileKnowledge> = !rawProfileKnowledgeRead
    ? { status: 'loading' }
    : rawProfileKnowledgeRead.status !== 'ready'
      ? rawProfileKnowledgeRead
      : (() => {
          const knDto = rawProfileKnowledgeRead.value;
          const auditEntries =
            rawProfileKnowledgeAuditRead?.status === 'ready'
              ? rawProfileKnowledgeAuditRead.value.entries
              : [];
          const locations = mappedProfileOverview?.overview.locations.length
            ? mappedProfileOverview.overview.locations
            : [
                ...(profileLocation ? [profileLocation] : []),
                {
                  scope: { kind: 'personal' as const },
                  label: '个人空间',
                  description: '仅本人可使用。',
                },
              ];
          const references: ProfileReference[] = Object.values(wb30Conversations)
            .filter((conv) => conv.botId === knDto.botId)
            .flatMap((conv) =>
              conv.messages.map((msg) => ({
                botId: msg.ref.botId,
                conversationId: msg.ref.conversationId,
                messageId: msg.ref.messageId,
                revision: msg.ref.revision,
                scope: msg.ref.space,
                title: conv.title,
                excerpt: msg.text.slice(0, 200),
              })),
            );
          return {
            status: 'ready' as const,
            value: {
              locations,
              sources: knDto.libraries.map((lib) => ({
                id: lib.libraryId,
                label: lib.label,
                scope: lib.scope,
                revision: lib.revision,
              })),
              references,
              memories: knDto.preferences.map((pref) => {
                const prefHistory = auditEntries
                  .filter((e) => e.preferenceId === pref.preferenceId)
                  .map((e) => ({
                    revision: e.preferenceRevision,
                    date: dateTime(e.createdAt),
                    label:
                      e.action === 'created'
                        ? '创建待确认候选'
                        : e.action === 'confirmed'
                          ? '确认生效'
                          : '撤回并停用（保留来源）',
                  }));
                return {
                  memoryId: pref.preferenceId,
                  revision: pref.revision,
                  source: {
                    botId: pref.sourceRef.botId,
                    conversationId: pref.sourceRef.conversationId,
                    messageId: pref.sourceRef.messageId,
                    revision: pref.sourceRef.revision,
                    scope: pref.sourceRef.space,
                    title: `${pref.sourceRef.conversationId} · ${pref.sourceVersion}`,
                    excerpt: pref.excerpt,
                  },
                  scope: pref.scope,
                  text: pref.excerpt,
                  state:
                    pref.state === 'pending'
                      ? 'candidate'
                      : pref.state === 'confirmed'
                        ? 'confirmed'
                        : 'withdrawn',
                  history: prefHistory.length > 0
                    ? prefHistory
                    : [{ revision: pref.revision, date: dateTime(pref.updatedAt), label: pref.state }],
                };
              }),
            },
          };
        })();

  const body: Record<Panel, ReactNode> = {
    detail,
    branch: sourceKey === inputKey && source && <>
      <p>原型 · 当前服务没有独立分支创建接口。此操作不会创建会话或投递消息。</p>
      <blockquote>{source.content.slice(0, 240)}</blockquote>
      {tool('conversation', History, '查看旧版分支演练', 3, { label: targetThread?.title ?? '会话' })}
    </>,
    space: (
      <div className="wb30-space-list" role="group" aria-label="选择工作空间">
        {threadId ? (
          <>
            <p>
              当前对话属于「<strong>{activeSpaceLabel}</strong>」。已有对话所属空间固定，不会跨空间混入记录。
            </p>
            {!writeLocked && (
              <>
                <p className="tone">如需在其他空间发起新对话，可选择目标空间新建：</p>
                {availableNewChatSpaces
                  .filter(
                    (option) =>
                      option.kind !== activeSpace.kind ||
                      (option.kind === 'project' &&
                        activeSpace.kind === 'project' &&
                        option.projectId !== activeSpace.projectId),
                  )
                  .map((option) => {
                    const key = option.kind === 'personal' ? 'personal' : `project:${option.projectId}`;
                    const label = spaceLabelOf(option);
                    return (
                      <button
                        key={key}
                        type="button"
                        className="slink flex"
                        onClick={() => {
                          startNew(target, true, option);
                          requestAnimationFrame(() => input.current?.focus());
                        }}
                      >
                        <Icon icon={option.kind === 'personal' ? UserRound : Folder} size={16} />
                        <span className="min">
                          在「{label}」新建对话
                          <small className="cut">
                            {option.kind === 'personal' ? '仅自己可见，绝不混入项目记录' : '已授权项目空间'}
                          </small>
                        </span>
                      </button>
                    );
                  })}
              </>
            )}
          </>
        ) : (
          <>
            <p>选择新对话所属空间。个人空间会话严格隔离，绝不混入项目记录。</p>
            {availableNewChatSpaces.map((option) => {
              const key = option.kind === 'personal' ? 'personal' : `project:${option.projectId}`;
              const label = spaceLabelOf(option);
              const selectedSpace =
                option.kind === activeSpace.kind &&
                (option.kind === 'personal' ||
                  (activeSpace.kind === 'project' && option.projectId === activeSpace.projectId));
              return (
                <button
                  key={key}
                  type="button"
                  className={'slink flex ' + (selectedSpace ? 'active' : '')}
                  aria-pressed={selectedSpace}
                  onClick={() => {
                    setNewChatSpace(option);
                    if (page === 'projects') {
                      startNew(target, true, option);
                    } else {
                      closePanel();
                    }
                    requestAnimationFrame(() => input.current?.focus());
                  }}
                >
                  <Icon icon={option.kind === 'personal' ? UserRound : Folder} size={16} />
                  <span className="min">
                    {label}
                    <small className="cut">
                      {option.kind === 'personal' ? '仅自己可见，绝不混入项目记录' : '已授权项目空间'}
                    </small>
                  </span>
                  {selectedSpace && <Icon icon={Check} />}
                </button>
              );
            })}
          </>
        )}
      </div>
    ),
    model: <><p>{describeExecutionChannel(executionChannel).summaryText}</p>
      <p>{isDesktop ? '通道由当前工作区配置。' : '部分接入 · 通道由当前工作区配置，不能在此切换。'}</p>{tool('model', SlidersHorizontal)}</>,
    conversation: <div className="flow-actions">
      <button className="flow-button" onClick={() => navigateProject(1)}>项目对话记录</button>
      <button className="flow-button" onClick={() => startNew()}>新建对话</button>
      {tool('conversation', History)}
      {tool('research', Search, '资料核查')}
      {tool('reuse', LucideBookOpen)}
      {tool('turn', Activity, '执行核对')}
      {tool('plan', ListChecks, '拆分演练')}
      {scopedMessages.filter((item) => item.role === 'user' && !item.id.startsWith('client_')).map((item) =>
        <button className="flow-button" key={item.id} disabled={writeLocked} onClick={() => {
          const entry = work.find((e) => e.botId === target && e.thread?.conversationId === threadId &&
            [e.work?.originalMessageId, e.work?.currentMessageId].includes(item.id));
          if (entry) open(entry, item.id);
          else assign(item);
        }}>转为工作项 · {item.content.slice(0, 32)}</button>
      )}
    </div>,
    bookmark: source && <form className="work-form" onSubmit={(event) => {
      event.preventDefault();
      if (writeLocked || sourceKey !== inputKey || !targetThread || !bookmarkTitle.trim() || !scopedMessages.some((m) => m.id === source.id)) return;
      if (saveLocalBookmark(agendaScope, bookmarkTitle.trim(), agenda.today, messageLink(source))) {
        setNotice('已保存个人成果书签，仅存于此浏览器。');
        closePanel();
      } else showError();
    }}>
      <p>个人成果书签仅存于此浏览器，可从项目成果或首页收藏返回原话。</p>
      <label>书签标题<input value={bookmarkTitle} maxLength={180} onChange={(event) => setBookmarkTitle(event.target.value)} /></label>
      <button className="action" disabled={writeLocked || !bookmarkTitle.trim()}>保存个人书签</button>
    </form>,
    resultPreview: previewResult && (
      <div className="work-form">
        <h3>{previewResult.title}</h3>
        <p>版本：{previewResult.revision === 'rev-1' ? 'v1' : previewResult.revision} · 仅只读预览，未写入项目成果。</p>
        <blockquote>{previewResult.excerpt}</blockquote>
      </div>
    ),
    assign: source && (
      <form
        className="work-form"
        onSubmit={(e) => {
          e.preventDefault();
          record();
        }}
      >
        <h3>{project}</h3>
        <p>
          {name(target)} · {targetThread?.title}
        </p>
        <blockquote>{source.content}</blockquote>
        <label>
          工作标题
          <input required maxLength={100} value={workTitle} onChange={(e) => rename(e.target.value)} />
        </label>
        <p>保存原话和当前版本，稍后可在项目中跟进。此操作不会派发任务。</p>
        <button className="action" disabled={writeLocked || sourceKey !== inputKey || !loadedThread || busy || !workTitle.trim()}>
          加入项目
        </button>
      </form>
    ),
    search: (
      <>
        {searchBox(true)}
        {rows(searchResults, !query && searchType === 'messages' ? '输入关键词搜索原话。' : '没有找到匹配的记录。')}
      </>
    ),
    history: <>{rows([...recent, ...results, ...(page === 'projects' ? projectChats : chats)], '暂无工作动态。')}</>,
    bots: (
      <>
        <div className="flow-actions">
          <button className="flow-button" onClick={() => navigateDirectory()}>查看全部 Bot</button>
          <button className="flow-button" disabled={writeLocked} onClick={() => requestCreate({ mode: 'description' })}>新建 Bot</button>
        </div>
        {bots.filter((b) => isAvailableBot(b, wb30BotFor(b.id))).map((b) => (
          <button
            key={b.id}
            className="slink flex"
            onClick={() => startNew(b.id, true, page === 'chat' && !threadId ? newChatSpace : undefined)}
          >
            <Avatar id={b.id} />
            <span className="min">
              {name(b.id)}
              <small className="cut">{role(b.id)}</small>
            </span>
            {target === b.id && <Icon icon={Check} />}
          </button>
        ))}
      </>
    ),
    quick,
    help: (
      <>
        <h2>本地离线演练</h2>
        <p>消息和草稿保存在本机服务中。模拟回复不代表真实 Bot 接手。收藏与稍后处理只保存在此浏览器。</p>
        <p>按 ⌘ / Ctrl + K 搜索，Enter 发送，Shift + Enter 换行。</p>
        {hasStoryOverlay && <div className="flow-actions">
          {tool('identity', ShieldCheck)}
          {tool('billing', Receipt)}
          {tool('manage', SlidersHorizontal, '旧版 Bot 配置 · 独立演练')}
        </div>}
        <button className="ghost" disabled={writeLocked} onClick={theme}>
          切换{dark ? '浅色' : '深色'}主题
        </button>
      </>
    ),
    actions: (
      <>
        <button className="slink flex" disabled={writeLocked || !typed.trim() || busy} onClick={save}>
          <Icon icon={FilePenLine} />
          仅存草稿
        </button>
        {hasStoryOverlay && <div className="flow-actions">
          {tool('plan', ListChecks, '拆分任务', 0, { label: name(target) })}
          {tool('research', Search, '核查资料', 0, { label: name(target) })}
          {tool('conversation', History, '手机接续 · 原型', 4, {
            label: targetThread?.title ?? name(target),
          })}
          {tool('model', SlidersHorizontal)}
          {tool('schedule', Clock, '设提醒', 0, { label: name(target) })}
        </div>}
        <button className="slink flex" onClick={() => { go('ideas'); address({ wb: 'ideas' }); }}>
          查看留存
        </button>
        <button className="slink flex" onClick={() => show('advanced')}>
          事项与交付
        </button>
        <button className="slink flex" onClick={() => show('reports')}>
          报告与复核
        </button>
      </>
    ),
    reports: classic(<Ip01ReportPanel actions={actions} readOnly={writeLocked} />),
    advanced: classic(
      <Ip01PreviewPanel
        key={target}
        actions={actions}
        botId={target}
        messages={scopedMessages}
        scope={loadedThread?.sourceScope ?? null}
        readOnly={writeLocked}
        displayedNotice={() =>
          document.querySelector('[data-testid="byos-boundary-notice-text"]')?.textContent ?? IP01_INTERNAL_NOTICE
        }
        draftVersion={revision}
      />,
    ),
    draft: editing && (
      <>
        <p>{name(editing.botId)} · 仅保存，不发送</p>
        <textarea
          rows={8}
          value={draftText}
          onChange={(e) => writeDraft(e.target.value)}
          aria-label="草稿正文"
        />
        <button
          disabled={writeLocked || busy || !draftText.trim()}
          className="action"
          onClick={() =>
            void guarded(async () => {
              await actions.editDraft(editing.botId, editing, draftText.trim());
              reload((r) => r + 1);
              show(undefined);
            })
          }
        >
          保存更改
        </button>
      </>
    ),
  };
  const wb30DirectoryView = wb30Directory
    ? mapWb30Directory(
        {
          bots: wb30Directory.bots.items.map(normalizeBotSummary),
          templates: wb30Directory.templates.items,
          counts: wb30Directory.bots.counts,
        },
        (bot) => ({
          scopeLabel: spaceLabelOf(bot.space),
          icon: botAppearance(bot.botId).directory,
        }),
      )
    : undefined;

  function mapWb30DirFailure<T>(res: Extract<Wb30ClientResponse<T>, { ok: false }>): BotDirectoryResult<never> {
    if (res.code === 'FORBIDDEN' || res.code === 'READ_ONLY_ROLE' || res.code === 'ACTOR_REVOKED' || res.code === 'UNAUTHENTICATED') {
      return { ok: false, code: 'forbidden' };
    }
    if (res.code === 'REVISION_CONFLICT' || res.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH') {
      if (res.message.includes('duplicate') || res.message.includes('already exists') || res.message.includes('同名')) {
        return { ok: false, code: 'duplicate_name' };
      }
      return { ok: false, code: 'conflict' };
    }
    if (res.code === 'CAPABILITY_UNSUPPORTED' || res.code === 'LOCKED_PENDING_REVIEW') {
      return { ok: false, code: 'unavailable' };
    }
    if (res.code === 'OPERATION_PENDING' || res.code === 'NETWORK_ERROR') {
      return { ok: false, code: 'unverified' };
    }
    return { ok: false, code: 'failed' };
  }

  async function refreshWb30Directory(): Promise<void> {
    if (!currentProject) return;
    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
    const space: Wb30Space = { kind: 'project', projectId: currentProject };
    const [botsRes, tplRes] = await Promise.all([
      runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.listBots({ space })),
      runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.listBotTemplates()),
    ]);
    if (botsRes?.ok && tplRes?.ok && isCurrentEpoch(reqAdapter, reqEpoch)) {
      setWb30Directory({ bots: botsRes.data, templates: tplRes.data });
    }
  }

  function toDirectoryBot(dto: Wb30BotSummary): BotDirectoryBot {
    return mapWb30BotSummary(normalizeBotSummary(dto), {
      scopeLabel: spaceLabelOf(dto.space),
      icon: botAppearance(dto.botId).directory,
    });
  }

  const retained = selectedThreadId ? recoveries[draftKeyFor(target, selectedThreadId)] : undefined;
  const recovery = recoveries[inputKey] ?? (page === 'projects' && currentProject && !threadId &&
    retained && retained.id === selectedThreadId && retained.dest.botId === target &&
    projectOf(retained.dest.space) === currentProject ? retained : undefined);
  const awaitingBody = !!recovery || pending.length > 0 ||
    finishedIds.some(id => !answered.has(id) && terminalReads[id] === 'reading');
  async function recoverCommitted(item: Recovery) {
    const { dest, id, revision } = item;
    const generation = reads.current;
    const attempt = { ...item, reading: true };
    setRecoveries(prev => ({ ...prev, [dest.draftId]: attempt }));
    const conv = await readConversation(id, dest.botId, dest.space, undefined, undefined, revision);
    if (generation !== reads.current || adapter.getState().lastRevocationReason) return;
    setRecoveries(prev => prev[dest.draftId] !== attempt ? prev :
      { ...prev, [dest.draftId]: conv ? undefined : { ...item, reading: false } });
    if (conv && projection.current.viewKey === viewKey) {
      if (threadId !== id) justRecovered.current = conv;
      chat(conv.botId, conv, true, undefined, conv);
      setNotice('服务端已核实该请求落库，已同步对话记录。');
    }
  }
  const composer = (
    <WorkComposer
    bot={chatBot} destination={destination} theme={appearance} inputRef={input}
    access={awaitingBody && access.canWrite
      ? { ...access, canWrite: false, reason: '请先重新读取对话，再继续发送。' } : access}
    draft={{ text: typed, revision: String(inputs[inputKey]?.revision ?? 0), attachments: [], quotes: [] }}
    gate={gate} modelLabel={state.engineSelection.model} executionChannel={executionChannel}
    suppressPartialNotices={isDesktop}
    onDraftTextChange={(_, value) => text(value)}
    onSubmit={readyToSend && !awaitingBody && (!threadId || loadedThread || activeWb30Conversation) ? submit : undefined}
    onChooseBot={(_, trigger) => show('bots', trigger)}
    onChooseSpace={(_, trigger) => show('space', trigger)}
    onChooseModel={(_, trigger) => show('model', trigger)}
    onOpenCommands={(_, trigger) => show('actions', trigger)}
    onOpenContext={(_, __, trigger) => openTurn('context', undefined, trigger)}
    onCheckSubmission={(dest, ctx) => {
      if (!ctx?.operationId) {
        rerenderThread((value) => value + 1);
        setNotice('正在重读原会话。未核实的发送仍保持锁定。');
        return;
      }
      const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
      void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getOperation(ctx.operationId)).then(async (res) => {
        if (!res || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
        if (!res.ok) {
          setNotice('未能核实该请求状态，草稿仍保持锁定。');
          return;
        }
        const op = res.data;
        if (op.operationId !== ctx.operationId) return;
        if (op.state === 'committed') {
          gate.resolveUnconfirmed(dest, {
            operationId: op.operationId,
            state: 'committed',
            resourceId: op.resourceId,
            revision: op.revision,
          });
          await recoverCommitted({ dest, id: dest.conversationId ?? op.resourceId, revision: op.revision });
        } else if (op.state === 'rejected') {
          gate.resolveUnconfirmed(dest, {
            operationId: op.operationId,
            state: 'rejected',
            message: op.reason,
          });
          setNotice('服务端确认该请求未被受理，已解锁可重试，原草稿保留。');
        } else {
          gate.resolveUnconfirmed(dest, {
            operationId: op.operationId,
            state: op.state,
          });
          setNotice('服务端暂未返回终态回执，草稿继续保持锁定。');
        }
      });
    }}
  />
  );
  const homeSurface = page === 'today' || page === 'stars';
  const narrowPanel = useMediaMatch(narrowWorkbenchQuery, subNarrow);
  const view =
    panel === 'history' || panel === 'search' || (panel === 'detail' && selected?.thread)
      ? 'history'
      : panel === 'advanced'
        ? 'preview_details'
        : panel === 'reports' || (panel === 'detail' && selected?.report)
          ? 'review_reports'
          : panel === 'detail' && card
            ? 'needs_you'
            : views[page];
  const guardProfileLeave = (run: () => void) => {
    if (page === 'profile' && profileLeaveGuardRef.current) { profileLeaveGuardRef.current(run); return; }
    run();
  };
  const quickItems = isDesktop && quickSwitchOpen ? (() => {
    const q = quickQuery.trim().toLowerCase();
    const list: Array<{ id: string; group: string; label: string; meta?: string; run: () => void }> = [
      ...threads.filter((t) => bots.some((b) => b.id === t.botId)).map((t) => ({
        id: `conv:${t.conversationId}`, group: '对话', label: t.title,
        meta: `${name(t.botId)} · ${t.space ? spaceLabelOf(t.space) : project}`,
        run: () => guardProfileLeave(() => openConversationItem({ botId: t.botId, conversationId: t.conversationId, ...(t.space ? { space: t.space } : currentProject ? { projectId: currentProject } : {}) })),
      })),
      ...bots.map((b) => ({ id: `bot:${b.id}`, group: 'Bot', label: name(b.id), meta: role(b.id), run: () => navigateProfile(b.id) })),
      { id: 'view:home', group: '视图', label: '工作概览', run: () => guardProfileLeave(() => navigateHome('overview')) },
      { id: 'view:inbox', group: '视图', label: '收件箱', run: () => guardProfileLeave(() => navigateHome('inbox')) },
      { id: 'view:tasks', group: '视图', label: '我的待办', run: () => guardProfileLeave(() => navigateHome('tasks')) },
      { id: 'view:bots', group: '视图', label: '全部 Bot', run: () => guardProfileLeave(() => navigateDirectory()) },
      ...(currentProject ? [{ id: 'view:project', group: '视图', label: `项目 · ${project}`, run: () => guardProfileLeave(() => navigateProject()) }] : []),
    ];
    return q ? list.filter((i) => `${i.label} ${i.meta ?? ''} ${i.group}`.toLowerCase().includes(q)) : list;
  })() : [];
  const activeQuickIndex = quickItems.length ? Math.min(quickIndex, quickItems.length - 1) : 0;
  useEffect(() => {
    if (quickSwitchOpen && quickItems.length) {
      document.getElementById(`wb30-cmdk-opt-${activeQuickIndex}`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [quickSwitchOpen, activeQuickIndex, quickItems.length]);
  return (
    <div className="wb30-workbench" data-theme={appearance} data-chrome={chromeVariant}
      data-overlay-titlebar={overlayTitleBar ? 'true' : undefined} style={trafficLightInsets}
      data-nav-collapsed={isDesktop && !expanded ? 'true' : undefined} data-workspace-view={view}>
      <WorkbenchNav
        overlayTitleBar={overlayTitleBar}
        activeSection={activeSection} selection={navSelection} theme={appearance}
        collapsed={!expanded} onCollapsedChange={(value) => expand(!value)}
        onNavigate={navTarget} onRetry={() => { if (runtimeWriteLocked) void verifyRuntimeConnection(true); else reload((value) => value + 1); }}
        home={{
          inbox: wb30HomeError
            ? { status: 'error', message: '无法读取未读数' }
            : wb30Home
              ? { status: 'ready', value: { value: wb30Home.unreadCount, label: '未读数' } }
              : undefined,
          tasks: failed || (agendaLoad === 'error' && !wb30Home)
            ? { status: 'error', message: '无法读取今日到期数' }
            : wb30Home
              ? {
                  status: 'ready',
                  value: {
                    value: wb30Home.todayDue + plans.filter((n) => n.day === agenda.today && !n.done).length,
                    label: '今日到期',
                  },
                }
              : agendaLoad === 'ready' && index
                ? { status: 'ready', value: { value: plans.filter((n) => n.day === agenda.today && !n.done).length, label: '今日到期' } }
                : { status: 'loading' },
        }}
        chat={{
          bots: failed ? { status: 'error' } : !index ? { status: 'loading' } : { status: 'ready',
            value: bots
              .filter((b) => {
                const lc = directoryStatus(b, wb30BotFor(b.id));
                return lc !== 'paused' && lc !== 'deactivated';
              })
              .map((b) => {
                const botState = evaluateScopeBotState(b, wb30BotFor(b.id), writeLocked);
                return {
                  id: b.id, label: name(b.id), description: role(b.id), icon: botAppearance(b.id).nav,
                  unavailable: botState.capabilities.canStart
                    ? undefined
                    : formatUnavailableReason(botState.capabilities.unavailableReason),
                };
              }),
          },
          pinned: { status: 'ready', value: [] },
          recent: failed ? { status: 'error' } : currentProject ? { status: 'ready',
            value: recentConversations(
              currentProject,
              projectThreads.filter((t) => bots.some((b) => b.id === t.botId)),
              isDesktop ? runtimeProjection.indicatorByConversationId : undefined,
            ),
          } : { status: 'loading' },
        }}
        search={{
          types: { status: 'ready', value: searchTypes },
          filters: failed ? { status: 'error', message: '工作区读取失败。' } : !index ? { status: 'loading' } : {
            status: 'ready', value: bots.map((bot) => ({ id: bot.id, label: name(bot.id) })),
          },
          selectedTypeId: searchType,
          selectedFilterIds: authorizedFilters,
        }}
        projects={{ groups: {
          pinned: { status: 'ready', value: [] },
          mine: currentProject ? { status: 'ready', value: [{ id: currentProject, label: project }] } :
            { status: failed ? 'error' : 'loading' },
          shared: { status: 'ready', value: [] },
        } }}
        unavailable={{
          apps: isDesktop ? '暂无应用目录。' : '部分接入 · 暂无应用目录。',
          ...(writeLocked ? { 'create-bot': runtimeWriteLocked ? '运行时连接已断开' : '当前角色只读',
            'quick-record': runtimeWriteLocked ? '运行时连接已断开' : '当前角色只读',
            'new-chat': runtimeWriteLocked ? '运行时连接已断开' : '当前角色只读',
            bot: runtimeWriteLocked ? '运行时连接已断开' : '当前角色只读' } : {}),
        }}
        notices={isDesktop ? undefined : {
          chat: '部分接入 · 当前项目；置顶与其他空间待接入。',
          projects: '部分接入 · 仅当前授权项目。',
          search: '按文字搜索当前项目。',
        }}
        suppressPartialNotices={isDesktop}
        statusSlot={statusSlot}
        byosNoticeCapsule={isDesktop ? {
          label: '内部自用模式',
          fullNotice: IP01_INTERNAL_NOTICE,
          testId: 'byos-status-capsule',
        } : undefined}
      />
      {/* A closing drawer may still try to restore focus on the next frame. */}
      <main className="wb30-main" aria-label={pages[page]} inert={isDesktop && quickSwitchOpen}>
        {runtimeWriteLocked && (() => {
          const isReconnecting = runtimeHealth === 'reconnecting' || autoReadbackPending;
          const bannerStyle = dark
            ? { background: '#3b2314', color: '#fde68a', borderBottom: '1px solid #b45309' }
            : { background: '#fff3cd', color: '#663c00', borderBottom: '1px solid #d97706' };
          const btnStyle = dark
            ? { background: '#fef3c7', color: '#291507', border: '1px solid #fde68a' }
            : { background: '#7c2d12', color: '#ffffff', border: '1px solid #7c2d12' };
          return (
            <div
              role="alert"
              data-testid="runtime-health-banner"
              data-runtime-health={isReconnecting ? 'reconnecting' : 'disconnected'}
              style={{ ...bannerStyle, marginInlineStart: overlayTitleBar && !expanded ? 'var(--wb30-header-inset)' : undefined, flex: '0 0 auto', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', padding: '8px 16px', fontSize: '13px', lineHeight: 1.4 }}
            >
              <span>{isReconnecting ? '正在重新连接本地运行时，恢复核验前写入保持锁定。' : '本地运行时连接已断开，写入操作已暂停，未发送草稿已保留。'}</span>
              <button type="button" onClick={() => void verifyRuntimeConnection(true)}
                style={{ ...btnStyle, flex: '0 0 auto', borderRadius: '6px', padding: '4px 12px', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}>
                重试连接
              </button>
            </div>
          );
        })()}
        <div className="wb30-content">
          <div className="wb30-left" inert={Boolean(turnProps || panel) && narrowPanel}>
            <div className="wb30-primary">
              {homeSurface ? (
                <HomeWorkspace
                  overlayTitleBar={overlayTitleBar}
                  theme={appearance} page={homePage} inboxFilter={inboxFilter} taskFilter={taskFilter}
                  onNavigate={navigateHome} displayName={profile.displayName} today={agenda.today}
                  localHour={stamp.current.getHours()} dateLabel={stamp.current.toLocaleDateString('zh-CN', {
                    month: 'long', day: 'numeric', weekday: 'short',
                  })}
                  briefByline={wb30Home?.brief?.authorId ? actorDisplayName(wb30Home.brief.authorId) : undefined}
                  briefUpdatedLabel={wb30Home?.brief?.updatedAt ? dateTime(wb30Home.brief.updatedAt) : undefined}
                  inbox={wb30HomeError
                    ? { status: 'error', message: '加载失败，暂时无法读取待决定与收件箱，请重试。' }
                    : homeProjection(homeDecisions)}
                  agenda={failed
                    ? { status: 'error', message: '加载失败，暂时无法读取今日待办，请重试。' }
                    : wb30HomeError
                      ? { status: 'loading' }
                      : agendaLoad === 'error'
                        ? { status: 'error', message: '无法读取本机跟进。' }
                      : !index || agendaLoad === 'loading'
                        ? { status: 'loading' }
                        : { status: 'ready', data: homeAgenda }}
                  activeTasks={isDesktop ? homeProjection(projectedActiveTasks) : undefined}
                  activeTasksLoading={isDesktop ? activeTasksLoading : undefined}
                  activeTasksError={isDesktop ? activeTasksError : undefined}
                  continuations={homeProjection(homeWork)} recent={homeProjection(homeWork)}
                  favorites={homeProjection([...homeWork.filter((entry) => stars.includes(entry.id)),
                    ...matches.filter((entry) => stars.includes(entry.key)).map((entry) => ({
                      kind: 'conversation' as const, id: entry.key, title: entry.title, meta: '个人消息书签 · 本机',
                      messageId: entry.message?.id, botId: entry.botId, conversationId: entry.thread?.conversationId,
                    })), ...localFavorites])}
                  composer={composer}
                  headerActions={<div className="wb30-header-actions">
                    {hasStoryOverlay && <button popoverTarget={homeMenuId} aria-label="更多工作流" title="更多工作流" onClick={(event) => {
                      const bounds = event.currentTarget.getBoundingClientRect();
                      homeMenu.current?.style.setProperty('--menu-top', bounds.bottom + 4 + 'px');
                      homeMenu.current?.style.setProperty('--menu-right', Math.max(8, innerWidth - bounds.right) + 'px');
                    }}><Ellipsis size={18} aria-hidden /></button>}
                    <button aria-label="事项与交付" title="事项与交付" onClick={() => show('advanced')}>
                      <PanelRight size={16} aria-hidden />
                    </button>
                    <button aria-label="设置与主题" title="设置与主题" onClick={() => show('help')}>
                      <SlidersHorizontal size={16} aria-hidden />
                    </button>
                  </div>}
                  panel={homeDrawer} drawerOverlay={isDrawerOverlay} suppressPartialNotices={isDesktop}
                  onOpenBrief={(trigger) => openHomePanel('brief', trigger)}
                  onOpenDecision={openHomePanel}
                  onOpenItem={homeItem}
                  onRequestConfirmation={allowHomeChoice ? ({ decision, optionId }) => {
                    const latest = resolveDecision(decision)?.card;
                    if (latest !== homeDecision || !latest?.options.some((option) => option.id === optionId)) throw Error();
                    setDecisionIntent({ decision, optionId });
                  } : undefined}
                  onSetDeferred={writeLocked ? undefined : async (ref, deferred) => {
                    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                    const entry = resolveDecision(ref);
                    if (!entry || entry.card?.state !== 'read') throw Error();
                    const wb30Dec = wb30HomeDecisionMap.get(ref.id);
                    if (wb30Dec) {
                      const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.setDecisionDeferral(ref.id, {
                        operationId: makeWb30OperationId('defer'),
                        space: wb30Dec.space,
                        expectedRevision: wb30Dec.revision,
                        expectedPolicyEpoch: wb30Dec.policyEpoch,
                        decisionId: ref.id,
                        deferred,
                      }));
                      if (!res || !res.ok) throw new Error(res?.message ?? '工作区已切换');
                      const hSeq = ++homeReqSeqRef.current, tSeq = networkTripSeqRef.current;
                      const refreshed = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getHome({ day: agenda.today, tz: 'Asia/Shanghai' }));
                      if (refreshed?.ok) commitWb30Home(reqAdapter, reqEpoch, hSeq, tSeq, refreshed.data);
                      return;
                    }
                    if (later.includes(entry.key) !== deferred && !toggle(entry.key, 'later')) throw Error();
                  }}
                  onSetTaskDone={writeLocked || (agendaLoad !== 'ready' && !wb30Home) ? undefined : async (ref, done) => {
                    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                    if (ref.id.startsWith('wb30task:')) {
                      const taskId = ref.id.slice('wb30task:'.length);
                      const task = wb30Home?.tasks.find((item) => item.taskId === taskId);
                      if (!task) throw Error();
                      const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.setTaskCompletion(taskId, {
                        operationId: makeWb30OperationId('task'),
                        space: task.space,
                        expectedRevision: task.revision,
                        expectedPolicyEpoch: currentPolicyEpoch,
                        taskId,
                        done,
                      }));
                      if (!res || !res.ok) throw new Error(res?.message ?? '工作区已切换');
                      const hSeq = ++homeReqSeqRef.current, tSeq = networkTripSeqRef.current;
                      const refreshed = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.getHome({ day: agenda.today, tz: 'Asia/Shanghai' }));
                      if (refreshed?.ok) commitWb30Home(reqAdapter, reqEpoch, hSeq, tSeq, refreshed.data);
                      return;
                    }
                    const note = plans.find((item) => 'note:' + item.id === ref.id);
                    if (!note) throw Error();
                    if (note.done !== done) {
                      agenda.toggle(note);
                      const stored: unknown = JSON.parse(localStorage.getItem(agendaScope + ':agenda:1') ?? 'null');
                      if (!Array.isArray(stored) || !stored.some((item) => item?.id === note.id && item.done === done)) throw Error();
                    }
                  }}
                  onClosePanel={closePanel} onTogglePanelExpanded={() => setHomeExpanded(!homeExpanded)}
                  onRetry={() => { if (runtimeWriteLocked) void verifyRuntimeConnection(true); else reload((value) => value + 1); }}
                />
              ) : page === 'chat' ? (
                <>
                  {returnDecisionRef && threadId === returnDecisionRef.conversationId && (
                    <div className="wb30-decision-return-banner" role="region" aria-label="来自决定抽屉">
                      <span className="wb30-decision-return-text">
                        已定位到项目原话{returnDecisionRef.title ? ` · ${returnDecisionRef.title}` : ''}
                      </span>
                      <button
                        type="button"
                        className="wb30-decision-return-btn"
                        onClick={returnToDecision}
                      >
                        <ArrowLeft size={14} aria-hidden="true" />
                        返回决定
                      </button>
                    </div>
                  )}
                  <div ref={chatRegion} className="wb30-chat-region" data-testid="workspace-chat">
                    <ChatWorkspace
                      overlayTitleBar={overlayTitleBar}
                      title={threadId ? targetThread?.title ?? activeWb30Conversation?.title ?? '对话' : '新建对话'}
                      bot={chatBot} destination={destination} thread={chatThread} access={access} theme={appearance}
                      draftText={typed}
                      executionChannel={executionChannel}
                      desktopCompactActions={isDesktop}
                      suppressTopChannelBanner={isDesktop}
                      onOpenExecutionLog={isDesktop ? (msg, trigger) => openTurn('run', msg.source, trigger) : undefined}
                      onSplitMessageTask={isDesktop ? (msg, trigger) => openTurn('plan', msg.source, trigger) : undefined}
                      resultSave={resultSave}
                      sampleLabel={undefined}
                      capabilityNote={isDesktop
                        ? (threadId && !readyToSend
                            ? '可查看项目会话；当前 Bot 不可发起工作或处于只读状态，发送已关闭。'
                            : undefined)
                        : threadId ? (readyToSend
                            ? '已接入独立会话、依据追溯、停止回执与上下文选区；执行通道为离线模拟。'
                            : '可查看项目会话；当前 Bot 不可发起工作或处于只读状态，发送已关闭。') :
                            '已接入独立新会话创建（离线模拟通道）；发送后将生成独立会话，绝不投递到既有会话。'}
                      onFillSuggestion={(dest, suggestion, mode?: ChatSuggestionApplyMode) => {
                        if (writeLocked || !canEditDraft || dest.draftId !== inputKey) return;
                        text(applySuggestionToDraftText(typed, suggestion.text, mode ?? 'replace'));
                        input.current?.focus();
                      }}
                      onChooseBot={(_, trigger) => show('bots', trigger)}
                      onSearch={(_, trigger) => show('search', trigger)}
                      onToggleDetails={(_, trigger) => messageRef ? openTurn('source', messageRef, trigger) : openTurn('context', undefined, trigger)}
                      onOpenConversationActions={(_, trigger) => show('conversation', trigger)}
                      onRetryThread={() => rerenderThread((value) => value + 1)}
                      onOpenDetail={(item, trigger) => {
                        if (item.kind === 'preview-result') {
                          const msg = scopedMessages.find((m) => m.id === item.result.source.messageId);
                          const art = activeWb30Conversation?.artifactRefs.find(
                            (a) => a.artifactId === item.result.resultId && a.revision === item.result.revision,
                          );
                          setPreviewResult({
                            title: art?.title ?? '成果预览',
                            revision: item.result.revision,
                            excerpt: msg?.content ?? '',
                          });
                          show('resultPreview', trigger);
                          return;
                        }
                        if ('source' in item) openTurn(item.kind === 'turn' ? 'run' : 'source', item.source, trigger);
                      }}
                      onBeginSaveResult={(ref: ChatResultRef) => {
                        if (writeLocked) return;
                        setResultSaveErrorAlert('');
                        const projectChoices = [
                          ...(currentProject ? [{ id: currentProject, label: project }] : []),
                          ...(currentProject !== 'wb30-buycn' ? [{ id: 'wb30-buycn', label: 'BuyCN' }] : []),
                        ];
                        setResultSave({
                          intentId: makeWb30OperationId('artint'),
                          result: ref,
                          projects: projectChoices,
                          visibilities: [
                            { id: 'project_members', label: '仅项目成员' },
                            { id: 'project_admins', label: '仅项目管理员' },
                          ],
                          status: 'editing',
                        });
                      }}
                      onResultSaveChange={(intentId, choice) => {
                        setResultSave((prev) =>
                          prev && prev.intentId === intentId
                            ? {
                                ...prev,
                                ...(choice.projectId !== undefined ? { projectId: choice.projectId } : {}),
                                ...(choice.visibilityId !== undefined ? { visibilityId: choice.visibilityId } : {}),
                              }
                            : prev,
                        );
                      }}
                      onCancelSaveResult={(intentId) => {
                        setResultSave((prev) => (prev?.intentId === intentId ? undefined : prev));
                        setResultSaveErrorAlert('');
                      }}
                      onConfirmSaveResult={(req) => {
                        if (!activeWb30Conversation || writeLocked) return;
                        const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                        const wb30Msg = activeWb30Conversation.messages.find(
                          (m) => m.ref.messageId === req.result.source.messageId,
                        );
                        const artRef = activeWb30Conversation.artifactRefs.find(
                          (a) => a.artifactId === req.result.resultId && a.revision === req.result.revision,
                        );
                        if (!wb30Msg) return;
                        setResultSave((prev) => (prev ? { ...prev, status: 'saving', message: undefined } : prev));
                        setResultSaveErrorAlert('');
                        void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30
                          .createArtifact({
                            operationId: makeWb30OperationId('art'),
                            space: wb30Msg.ref.space,
                            expectedRevision: null,
                            expectedPolicyEpoch: currentPolicyEpoch,
                            source: wb30Msg.ref,
                            sourceVersion: wb30Msg.ref.revision,
                            targetProjectId: req.projectId,
                            visibility: req.visibilityId as Wb30ArtifactVisibility,
                            title: artRef?.title ?? activeWb30Conversation.title,
                            selectedExcerpt: wb30Msg.text.slice(0, 500),
                          }))
                          .then((res) => {
                            if (!res || !isCurrentEpoch(reqAdapter, reqEpoch)) return;
                            if (!res.ok) {
                              const deniedMsg =
                                res.status === 403 || res.status === 404
                                  ? `权限不足：${res.message}`
                                  : res.message;
                              setResultSave((prev) =>
                                prev && prev.intentId === req.intentId
                                  ? { ...prev, status: 'failed', message: deniedMsg }
                                  : prev,
                              );
                              setResultSaveErrorAlert(deniedMsg);
                              return;
                            }
                            const targetLabel = spaceLabelOf({ kind: 'project', projectId: req.projectId });
                            setSavedResultsByKey((prev) => ({
                              ...prev,
                              [`${req.result.resultId}:${req.result.revision}`]: {
                                artifactId: res.data.artifactId,
                                projectId: req.projectId,
                                label: targetLabel,
                              },
                            }));
                            setResultSave((prev) =>
                              prev && prev.intentId === req.intentId
                                ? { ...prev, status: 'saved', message: `已从 ${targetLabel} 回读成果。` }
                                : prev,
                            );
                            setNotice(`已保存为 ${targetLabel} 项目成果。`);
                          });
                      }}
                      onSplitTasks={(ref: ChatResultRef, trigger: HTMLElement) => {
                        openTurn('plan', ref.source, trigger);
                      }}
                      onQuote={(_, quote) => { if (sameMessage(quote.source)) insert('「' + quote.excerpt + '」'); }}
                      onAskEvidence={(messageId) => {
                        const message = completedAssistantMessage(messageId);
                        if (message) insert('请解释这段回答的依据。\n「' + message.content.slice(0, 240) + '」');
                      }}
                      branchCallbackMode="source"
                      onCreateBranch={(ref, trigger) => {
                        const message = completedAssistantMessage(ref.messageId);
                        if (sameMessage(ref) && message) {
                          setSourceKey(inputKey);
                          setSource(message);
                          show('branch', trigger);
                        }
                      }}
                      onCopy={(ref, value) => {
                        if (sameMessage(ref)) void navigator.clipboard.writeText(value).then(() => setNotice('已复制')).catch(showError);
                      }}
                      onToggleBookmark={writeLocked ? undefined : (ref, bookmarked) => {
                        if (!sameMessage(ref) || ref.messageId.startsWith('client_')) return;
                        const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                        const wb30Msg = activeWb30Conversation?.messages.find((m) => m.ref.messageId === ref.messageId);
                        if (bookmarked && wb30Msg) {
                          void runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.createBookmark({
                            operationId: makeWb30OperationId('bmk'),
                            space: { kind: 'personal' },
                            expectedRevision: null,
                            expectedPolicyEpoch: currentPolicyEpoch,
                            source: wb30Msg.ref,
                            targetMessageId: wb30Msg.ref.messageId,
                          })).then((res) => {
                            if (res?.ok && isCurrentEpoch(reqAdapter, reqEpoch)) {
                              setNotice('已保存个人私有书签（服务端持久）。');
                            }
                          });
                        }
                        const key = messageBookmark(ref);
                        if (stars.includes(key) !== bookmarked && toggle(key, 'stars')) {
                          setNotice(bookmarked ? '已添加个人书签。' : '已移除个人书签。');
                        }
                      }}
                    />
                  </div>
                  {resultSaveErrorAlert && (
                    <div className="wb30-actions" role="alert">{resultSaveErrorAlert}</div>
                  )}
                  {threadId && (retainedPlanDraftsByConv[threadId]?.length ?? 0) > 0 && (
                    <section className="wb30-actions" aria-label="未提交草稿">
                      <strong>未提交草稿：</strong>
                      {retainedPlanDraftsByConv[threadId]!.map((draft) => (
                        <span key={draft.id}>{draft.title}</span>
                      ))}
                    </section>
                  )}
                  {!isDesktop && currentMessage && messageRef && <div className="wb30-actions wb30-turn-actions" aria-label="当前消息操作">
                    <button aria-pressed={turnPanel?.mode === 'source'} onClick={(e) => openTurn('source', messageRef, e.currentTarget)}>依据追溯</button>
                    <button aria-pressed={turnPanel?.mode === 'run'} onClick={(e) => openTurn('run', messageRef, e.currentTarget)}>执行记录</button>
                    <button aria-pressed={turnPanel?.mode === 'plan'} onClick={(e) => openTurn('plan', messageRef, e.currentTarget)}>拆分任务</button>
                    {currentMessage.role === 'assistant' && !writeLocked && !currentMessage.id.startsWith('client_') && <button onClick={(e) => {
                      setSourceKey(inputKey);
                      setSource(currentMessage);
                      setBookmarkTitle(currentMessage.content.slice(0, 100));
                      show('bookmark', e.currentTarget);
                    }}>保存个人成果书签</button>}
                  </div>}
                </>
              ) : page === 'bots' ? (
                <BotDirectory
                  overlayTitleBar={overlayTitleBar}
                  accessKey={agendaScope} access={writeLocked ? 'read-only' : 'manage'} availability="connected"
                  catalogNotice={isDesktop ? undefined : '当前项目 Bot · 已接入目录创建、启停与结构复制'}
                  internalSelfUseNotice={isDesktop ? undefined : IP01_INTERNAL_NOTICE}
                  bots={failed ? { state: 'error' } : !index ? { state: 'loading' } : wb30DirectoryView ? wb30DirectoryView.bots : {
                    state: 'ready',
                    items: bots.map((b) => {
                      const evaluated = evaluateScopeBotState(b, wb30BotFor(b.id), writeLocked);
                      const meta = botDisplayMeta(b.id, b.name, b.roleLabel);
                      return {
                        botId: b.id,
                        projectId: currentProject,
                        space: currentProject ? { kind: 'project' as const, projectId: currentProject } : { kind: 'personal' as const },
                        name: meta.name,
                        responsibility: meta.responsibility,
                        scopeLabel: evaluated.capabilities.canStart ? project : project + ' · ' + (evaluated.capabilities.unavailableReason ?? '不可发起工作'),
                        status: evaluated.lifecycle,
                        lifecycle: evaluated.lifecycle,
                        runtime: evaluated.runtime,
                        capabilities: evaluated.capabilities,
                        unavailableReason: evaluated.capabilities.unavailableReason,
                        icon: botAppearance(b.id).directory,
                        canChat: evaluated.capabilities.canStart,
                        canEdit: evaluated.capabilities.canEdit,
                        canPause: evaluated.capabilities.canPause,
                        canResume: evaluated.capabilities.canResume,
                        canCopy: evaluated.capabilities.canCopy,
                      };
                    }),
                  }}
                  counts={wb30DirectoryView?.counts}
                  templates={wb30DirectoryView ? wb30DirectoryView.templates : { state: 'loading' }}
                  view={directoryView} onViewChange={setDirectoryView} createRequest={createRequest}
                  onRequestCreate={requestCreate}
                  onDismissCreate={(id) => setCreateRequest((prior) => prior?.id === id ? null : prior)}
                  onOpenBot={(bot) => navigateProfile(bot.botId)}
                  onOpenSettings={(bot) => navigateProfile(bot.botId, 'role')}
                  onStartConversation={(bot) => {
                    if (!writeLocked && isAvailableBot(bots.find((b) => b.id === bot.botId), wb30BotFor(bot.botId))) {
                      startNew(bot.botId);
                    }
                  }}
                  onRetryBots={() => {
                    void refreshWb30Directory();
                    reload((value) => value + 1);
                  }}
                  onRetryTemplates={() => { void refreshWb30Directory(); }}
    onSave={writeLocked || !currentProject ? undefined : async (saveInput) => {
                    const space: Wb30Space = saveInput.space ?? { kind: 'project', projectId: saveInput.projectId ?? currentProject };
                    const res = await runCurrentWb30((a) => a.wb30.createBot({
                      operationId: saveInput.operationId, space, expectedRevision: null, expectedPolicyEpoch: currentPolicyEpoch,
                      mode: saveInput.source, previewId: saveInput.source === 'description' ? saveInput.draftId : null,
                      templateId: saveInput.source === 'template' ? saveInput.templateId : null,
                      templateRevision: saveInput.source === 'template' ? String(saveInput.templateRevision) : null,
                      config: {
                        name: saveInput.config.name,
                        responsibility: 'responsibility' in saveInput.config ? saveInput.config.responsibility : '',
                        systemPrompt: saveInput.config.systemPrompt, outputFormat: saveInput.config.outputFormat,
                      },
                    }));
                    if (!res) return { ok: false, code: 'failed' };
                    if (!res.ok) return mapWb30DirFailure(res);
                    await refreshWb30Directory();
                    return { ok: true, value: toDirectoryBot(res.data.bot) };
                  }}
                  onPause={writeLocked || !currentProject ? undefined : async (act) => {
                    const space: Wb30Space = act.space ?? { kind: 'project', projectId: act.projectId ?? currentProject };
                    const wb30Bot = wb30BotFor(act.botId);
                    const res = await runCurrentWb30((a) => a.wb30.pauseBot(act.botId, {
                      operationId: act.operationId, space,
                      expectedRevision: String(act.botRevision ?? act.revision ?? wb30Bot?.botRevision ?? 'botrev-1'),
                      expectedPolicyEpoch: act.policyEpoch ?? wb30Bot?.policyEpoch ?? currentPolicyEpoch,
                      botId: act.botId, reason: 'operator_paused_from_directory',
                    }));
                    if (!res) return { ok: false, code: 'failed' };
                    if (!res.ok) return mapWb30DirFailure(res);
                    await refreshWb30Directory();
                    return { ok: true, value: toDirectoryBot(res.data.bot) };
                  }}
                  onResume={writeLocked || !currentProject ? undefined : async (act) => {
                    const space: Wb30Space = act.space ?? { kind: 'project', projectId: act.projectId ?? currentProject };
                    const wb30Bot = wb30BotFor(act.botId);
                    const res = await runCurrentWb30((a) => a.wb30.resumeBot(act.botId, {
                      operationId: act.operationId, space,
                      expectedRevision: String(act.botRevision ?? act.revision ?? wb30Bot?.botRevision ?? 'botrev-1'),
                      expectedPolicyEpoch: act.policyEpoch ?? wb30Bot?.policyEpoch ?? currentPolicyEpoch,
                      botId: act.botId, authorizationConfirmed: act.authorizationConfirmed,
                    }));
                    if (!res) return { ok: false, code: 'failed' };
                    if (!res.ok) return mapWb30DirFailure(res);
                    await refreshWb30Directory();
                    return { ok: true, value: toDirectoryBot(res.data.bot) };
                  }}
                  onCopy={writeLocked || !currentProject ? undefined : async (act) => {
                    const space: Wb30Space = act.space ?? { kind: 'project', projectId: act.projectId ?? currentProject };
                    const targetSpace: Wb30Space = act.targetProjectId ? { kind: 'project', projectId: act.targetProjectId } : space;
                    const wb30Bot = wb30BotFor(act.botId);
                    const res = await runCurrentWb30((a) => a.wb30.copyBot(act.botId, {
                      operationId: act.operationId, space,
                      expectedRevision: String(act.botRevision ?? act.revision ?? wb30Bot?.botRevision ?? 'botrev-1'),
                      expectedPolicyEpoch: act.policyEpoch ?? wb30Bot?.policyEpoch ?? currentPolicyEpoch,
                      sourceBotId: act.botId, targetSpace, name: act.name, inheritance: act.inheritance,
                    }));
                    if (!res) return { ok: false, code: 'failed' };
                    if (!res.ok) return mapWb30DirFailure(res);
                    await refreshWb30Directory();
                    return { ok: true, value: toDirectoryBot(res.data.bot) };
                  }}
                  drafting={{
                    label: isDesktop
                      ? '本地合成配置草稿（不消耗模型额度）'
                      : '离线合成草稿 · 记 1 笔合成用量（0 真实模型调用）',
                    billing: { kind: 'local' },
                    onGenerate: async ({ operationId, description, projectId: reqProjectId, space: reqSpace, signal }) => {
                      if (writeLocked) return { ok: false, code: 'forbidden' };
                      if (!currentProject && !reqSpace) return { ok: false, code: 'unavailable' };
                      const space: Wb30Space = reqSpace ?? { kind: 'project', projectId: reqProjectId ?? currentProject! };
                      const res = await runCurrentWb30((a) => a.wb30.createBotPreview({
                        operationId, space, expectedRevision: null, expectedPolicyEpoch: currentPolicyEpoch,
                        mode: 'description', description, requestOfflineConfigGeneration: true,
                      }, signal), signal);
                      if (!res) return { ok: false, code: 'failed' };
                      if (!res.ok) return mapWb30DirFailure(res);
                      return { ok: true, value: mapWb30BotPreview(res.data) };
                    },
                  }}
                />
              ) : page === 'profile' ? (
                <BotProfile
                  overlayTitleBar={overlayTitleBar}
                  contextId={agendaScope} mode="connected" readOnly={writeLocked} desktopCopyMode={isDesktop}
                  registerLeaveGuard={(guard) => {
                    profileLeaveGuardRef.current = guard;
                    return () => {
                      if (profileLeaveGuardRef.current === guard) {
                        profileLeaveGuardRef.current = null;
                      }
                    };
                  }}
                  bot={mappedProfileOverview
                    ? { status: 'ready', value: mappedProfileOverview.bot }
                    : index
                      ? { status: 'ready', value: authorizedBot ? (() => {
                          const evaluated = evaluateScopeBotState(authorizedBot, wb30BotFor(authorizedBot.id), readOnly);
                          return {
                            botId: authorizedBot.id,
                            name: name(authorizedBot.id),
                            description: role(authorizedBot.id),
                            status:
                              evaluated.lifecycle === 'active'
                                ? ('enabled' as const)
                                : evaluated.lifecycle === 'paused' || evaluated.lifecycle === 'deactivated'
                                  ? ('disabled' as const)
                                  : undefined,
                            unavailableReason: evaluated.capabilities.canStart
                              ? null
                              : formatUnavailableReason(evaluated.capabilities.unavailableReason),
                            icon: botAppearance(authorizedBot.id).profile,
                            tone: botAppearance(authorizedBot.id).profileTone,
                          };
                        })() : null }
                      : { status: failed ? 'error' : 'loading', message: '档案读取失败。' }}
                  tab={profileTab} onTabChange={(next) => { if (profileBotId) navigateProfile(profileBotId, next); }}
                  overview={mappedProfileOverview
                    ? { status: 'ready', value: mappedProfileOverview.overview }
                    : profileActivity && profileLocation
                      ? { status: 'ready', value: {
                          ...profileActivity, locations: [profileLocation], suggestions: isAvailableBot(authorizedBot, authorizedBot ? wb30BotFor(authorizedBot.id) : undefined) ?
                            chatSuggestions.map((item) => ({
                              id: item.id, title: item.label, text: item.text,
                              icon: item.icon && profileSuggestionIcons[item.icon],
                            })) : [],
                          ...(isDesktop ? {
                            knowledge: desktopOverviewKnowledge,
                            permissions: desktopOverviewPermissions,
                          } : {}),
                        } }
                      : isDesktop
                        ? { status: failed ? 'error' : 'loading', message: '当前项目活动暂不可读取。' }
                        : unavailableSetting('当前项目活动暂不可读取。')}
                  role={profileRoleRead}
                  access={profileAccessRead}
                  model={profileModelRead}
                  knowledge={profileKnowledgeRead}
                  limitations={{ model: limitation, overview: isDesktop ? undefined : '按已授权空间（个人 / 项目）严格分区展示对话与工作。' }}
                  onRetry={() => setProfileReloadVersion((v) => v + 1)}
                  onBack={() => navigateDirectory()}
                  onSaveRole={writeLocked ? undefined : async (saveInput) => {
                    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                    const currentRole = rawProfileRoleRead?.status === 'ready' ? rawProfileRoleRead.value : undefined;
                    const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.patchBotRole(saveInput.botId, {
                      operationId: makeWb30OperationId('role'),
                      space: currentRole?.space ?? profileActiveSpace,
                      expectedRevision: saveInput.expectedRevision,
                      expectedBotRevision: saveInput.expectedRevision,
                      expectedPolicyEpoch: currentPolicyEpoch,
                      botId: saveInput.botId,
                      draft: {
                        name: saveInput.draft.name,
                        description: saveInput.draft.description,
                        instruction: saveInput.draft.instructions,
                        roleLabel: currentRole?.roleLabel || saveInput.draft.description || saveInput.draft.name,
                      },
                    }));
                    if (!res) return { status: 'failed', message: '工作区已切换，操作已取消。' };
                    if (!res.ok) {
                      if (res.status === 409) {
                        setProfileReloadVersion((v) => v + 1);
                      }
                      return mapWb30ProfileWriteError(res);
                    }
                    setProfileReloadVersion((v) => v + 1);
                    void refreshWb30Directory();
                    return { status: 'saved', revision: res.data.botRevision };
                  }}
                  onTrial={writeLocked ? undefined : async (trialInput) => {
                    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                    const currentRole = rawProfileRoleRead?.status === 'ready' ? rawProfileRoleRead.value : undefined;
                    const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.createBotTrial(
                      trialInput.botId,
                      {
                        operationId: makeWb30OperationId('trial'),
                        space: currentRole?.space ?? profileActiveSpace,
                        expectedRevision: trialInput.expectedRevision,
                        expectedBotRevision: trialInput.expectedRevision,
                        expectedPolicyEpoch: currentPolicyEpoch,
                        botId: trialInput.botId,
                        draft: {
                          name: trialInput.draft.name,
                          description: trialInput.draft.description,
                          instruction: trialInput.draft.instructions,
                          roleLabel: currentRole?.roleLabel || trialInput.draft.description || trialInput.draft.name,
                        },
                        input: trialInput.input,
                        isolation: 'profile-trial-only',
                      },
                      trialInput.signal,
                    ), trialInput.signal);
                    if (!res) return { status: 'failed', message: '工作区已切换，操作已取消。' };
                    if (!res.ok) {
                      return {
                        status: res.status === 403 || res.status === 401 ? 'denied' : 'failed',
                        message: res.message,
                      };
                    }
                    return { status: 'completed', reply: res.data.reply };
                  }}
                  onSaveAccess={writeLocked ? undefined : async (saveInput) => {
                    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                    const currentAcc = rawProfileAccessRead?.status === 'ready' ? rawProfileAccessRead.value : undefined;
                    const changes = buildWb30PatchAccessChanges(saveInput.draft);
                    const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.patchBotAccess(saveInput.botId, {
                      operationId: makeWb30OperationId('acc'),
                      space: profileActiveSpace,
                      expectedRevision: saveInput.expectedRevision,
                      expectedPermissionRevision: saveInput.expectedRevision,
                      expectedPolicyEpoch: currentPolicyEpoch,
                      botId: saveInput.botId,
                      skillChanges: changes.skillChanges,
                      toolChanges: changes.toolChanges,
                      locationSpaces: currentAcc?.locations ?? [profileActiveSpace],
                    }));
                    if (!res) return { status: 'failed', message: '工作区已切换，操作已取消。' };
                    if (!res.ok) {
                      if (res.status === 409) {
                        setProfileReloadVersion((v) => v + 1);
                      }
                      return mapWb30ProfileWriteError(res);
                    }
                    setProfileReloadVersion((v) => v + 1);
                    return { status: 'saved', revision: res.data.permissionRevision };
                  }}
                  onSaveModel={writeLocked ? undefined : async (saveInput) => {
                    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                    const currentMod = rawProfileModelRead?.status === 'ready' ? rawProfileModelRead.value : undefined;
                    const connection = profileModelRead.status === 'ready'
                      ? profileModelRead.value.connections.find(c => c.id === saveInput.draft.connectionId) : undefined;
                    if (!connection || connection.status === 'unavailable' || connection.status === 'offline' ||
                      currentMod?.modelRevision !== saveInput.expectedRevision ||
                      !connection.models.some(m => m.id === saveInput.draft.modelId) ||
                      !connection.meteringOwners.some(o => o.id === saveInput.draft.meteringOwnerId)) {
                      return { status: 'failed', message: '连接或模型不可用，请重新读取。' };
                    }
                    const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.patchBotModel(saveInput.botId, {
                      operationId: makeWb30OperationId('mod'),
                      space: profileActiveSpace,
                      expectedRevision: saveInput.expectedRevision,
                      expectedModelRevision: saveInput.expectedRevision,
                      expectedPolicyEpoch: currentPolicyEpoch,
                      botId: saveInput.botId,
                      defaultModelId: saveInput.draft.modelId,
                      connectionId: saveInput.draft.connectionId,
                      budgetCents: parseProfileBudgetId(saveInput.draft.budgetId),
                      currency: currentMod?.currency ?? 'CNY',
                      billingOwner: saveInput.draft.meteringOwnerId,
                      unavailablePolicyId: saveInput.draft.unavailablePolicyId,
                    }));
                    if (!res) return { status: 'failed', message: '工作区已切换，操作已取消。' };
                    if (!res.ok) {
                      if (res.status === 409) {
                        setProfileReloadVersion((v) => v + 1);
                      }
                      return mapWb30ProfileWriteError(res);
                    }
                    setWb30BotModels(prev => ({ ...prev, [saveInput.botId]: { status: 'loading' } }));
                    setWb30BotOverviews(prev => prev[saveInput.botId] ? {
                      ...prev, [saveInput.botId]: { ...prev[saveInput.botId]!, modelRevision: res.data.modelRevision },
                    } : prev);
                    setProfileReloadVersion((v) => v + 1);
                    return { status: 'saved', revision: res.data.modelRevision };
                  }}
                  onCreateMemoryCandidate={writeLocked ? undefined : async (input) => {
                    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                    const currentKn = rawProfileKnowledgeRead?.status === 'ready' ? rawProfileKnowledgeRead.value : undefined;
                    if (!currentKn) {
                      return { status: 'failed', message: '知识配置尚未就绪，请重试。' };
                    }
                    const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.createBotPreference(input.botId, {
                      operationId: makeWb30OperationId('pref'),
                      space: input.source.scope,
                      expectedRevision: currentKn.knowledgeRevision,
                      expectedKnowledgeRevision: currentKn.knowledgeRevision,
                      expectedPolicyEpoch: currentPolicyEpoch,
                      botId: input.botId,
                      sourceRef: {
                        space: input.source.scope,
                        botId: input.source.botId,
                        conversationId: input.source.conversationId,
                        messageId: input.source.messageId,
                        revision: input.source.revision,
                      },
                      sourceVersion: input.source.revision,
                      excerpt: input.text,
                    }));
                    if (!res) return { status: 'failed', message: '工作区已切换，操作已取消。' };
                    if (!res.ok) {
                      if (res.status === 409) setProfileReloadVersion((v) => v + 1);
                      return mapWb30ProfileWriteError(res);
                    }
                    setProfileReloadVersion((v) => v + 1);
                    return { status: 'saved', revision: res.data.knowledgeRevision };
                  }}
                  onConfirmMemory={writeLocked ? undefined : async (input) => {
                    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                    const currentKn = rawProfileKnowledgeRead?.status === 'ready' ? rawProfileKnowledgeRead.value : undefined;
                    if (!currentKn) {
                      return { status: 'failed', message: '知识配置尚未就绪，请重试。' };
                    }
                    const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.confirmBotPreference(input.botId, input.memoryId, {
                      operationId: makeWb30OperationId('prefc'),
                      space: input.scope,
                      expectedRevision: currentKn.knowledgeRevision,
                      expectedKnowledgeRevision: currentKn.knowledgeRevision,
                      expectedPolicyEpoch: currentPolicyEpoch,
                      botId: input.botId,
                      preferenceId: input.memoryId,
                      scope: input.scope,
                    }));
                    if (!res) return { status: 'failed', message: '工作区已切换，操作已取消。' };
                    if (!res.ok) {
                      if (res.status === 409) setProfileReloadVersion((v) => v + 1);
                      return mapWb30ProfileWriteError(res);
                    }
                    setProfileReloadVersion((v) => v + 1);
                    return { status: 'saved', revision: res.data.knowledgeRevision };
                  }}
                  onWithdrawMemory={writeLocked ? undefined : async (input) => {
                    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                    const currentKn = rawProfileKnowledgeRead?.status === 'ready' ? rawProfileKnowledgeRead.value : undefined;
                    if (!currentKn) {
                      return { status: 'failed', message: '知识配置尚未就绪，请重试。' };
                    }
                    const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.revokeBotPreference(input.botId, input.memoryId, {
                      operationId: makeWb30OperationId('prefr'),
                      space: input.scope,
                      expectedRevision: currentKn.knowledgeRevision,
                      expectedKnowledgeRevision: currentKn.knowledgeRevision,
                      expectedPolicyEpoch: currentPolicyEpoch,
                      botId: input.botId,
                      preferenceId: input.memoryId,
                      scope: input.scope,
                    }));
                    if (!res) return { status: 'failed', message: '工作区已切换，操作已取消。' };
                    if (!res.ok) {
                      if (res.status === 409) setProfileReloadVersion((v) => v + 1);
                      return mapWb30ProfileWriteError(res);
                    }
                    setProfileReloadVersion((v) => v + 1);
                    return { status: 'saved', revision: res.data.knowledgeRevision };
                  }}
                  onLinkKnowledge={writeLocked ? undefined : async (input) => {
                    const reqAdapter = activeAdapterRef.current, reqEpoch = adapterEpochRef.current;
                    const currentKn = rawProfileKnowledgeRead?.status === 'ready' ? rawProfileKnowledgeRead.value : undefined;
                    if (!currentKn) {
                      return { status: 'failed', message: '知识配置尚未就绪，请重试。' };
                    }
                    const existingInScope: Wb30BotLibraryRef[] = currentKn.libraries.filter((lib) =>
                      input.scope.kind === 'personal'
                        ? lib.scope.kind === 'personal'
                        : lib.scope.kind === 'project' && lib.scope.projectId === input.scope.projectId,
                    );
                    const nextRefs: Wb30BotLibraryRef[] = [
                      ...existingInScope,
                      {
                        libraryId: input.knowledgeId,
                        revision: input.expectedRevision,
                        scope: input.scope,
                        label: input.knowledgeId,
                      },
                    ];
                    const res = await runWb30(reqAdapter, reqEpoch, () => reqAdapter.wb30.patchBotKnowledge(input.botId, {
                      operationId: makeWb30OperationId('knlink'),
                      space: input.scope,
                      expectedRevision: currentKn.knowledgeRevision,
                      expectedKnowledgeRevision: currentKn.knowledgeRevision,
                      expectedPolicyEpoch: currentPolicyEpoch,
                      botId: input.botId,
                      libraryRefs: nextRefs,
                    }));
                    if (!res) return { status: 'failed', message: '工作区已切换，操作已取消。' };
                    if (!res.ok) {
                      if (res.status === 409) setProfileReloadVersion((v) => v + 1);
                      return mapWb30ProfileWriteError(res);
                    }
                    setProfileReloadVersion((v) => v + 1);
                    return { status: 'saved', revision: res.data.knowledgeRevision };
                  }}
                  onOpenReference={(ref) => {
                    openConversationItem({
                      botId: ref.botId,
                      conversationId: ref.conversationId,
                      space: ref.scope,
                      ...(ref.scope.kind === 'project' ? { projectId: ref.scope.projectId } : {}),
                      messageId: ref.messageId,
                    });
                  }}
                  onNewConversation={({ botId }) => {
                    if (isAvailableBot(bots.find((b) => b.id === botId), wb30BotFor(botId))) startNew(botId);
                  }}
                  onFillComposer={({ botId, text: value }) => {
                    if (!startNew(botId)) return;
                    const draftKey = draftKeyFor(botId, null, 'personal');
                    const existing = inputs[draftKey]?.text ?? '';
                    const nextText = needsSuggestionOverwriteConfirmation(existing)
                      ? applySuggestionToDraftText(existing, value, 'append')
                      : value;
                    updateDraft(draftKey, nextText);
                    requestAnimationFrame(() => input.current?.focus());
                  }}
                  onOpenConversation={(ref) => {
                    openConversationItem({
                      ...ref,
                      space: ref.scope,
                      ...(ref.scope.kind === 'project' ? { projectId: ref.scope.projectId } : {}),
                    });
                  }}
                  onOpenWork={(ref) => {
                    const entry = work.find((e) => e.botId === ref.botId && e.work?.workItemId === ref.workItemId &&
                      e.work.revision === ref.revision);
                    if (entry && ref.scope.kind === 'project' && ref.scope.projectId === currentProject) open(entry, ref.messageId);
                  }}
                  onOpenLocation={(ref) => { if (ref.scope.kind === 'project' && ref.scope.projectId === currentProject) navigateProject(); }}
                />
              ) : (
                <div className="orbit wb30-legacy-main" data-theme={appearance}>
                  <header className="top spread wb30-bar" data-tauri-drag-region={overlayTitleBar ? 'deep' : undefined}>
                    <b>{pages[page]}</b>
                    <div className="flex">
                      <Tool overlayTitleBar={overlayTitleBar} title="搜索记录" icon={Search} click={() => show('search')} />
                      <Tool overlayTitleBar={overlayTitleBar} title="工作动态" icon={History} click={() => show('history')} />
                      <Tool overlayTitleBar={overlayTitleBar} title="事项与交付" icon={PanelRight} click={() => show('advanced')} />
                    </div>
                  </header>
                  <div id="stream" ref={stream}>
                    {failed ? <div className="frame" role="alert">读取失败。 <button onClick={() => { if (runtimeWriteLocked) void verifyRuntimeConnection(true); else reload((r) => r + 1); }}>重新读取</button></div> :
                      !index ? empty('正在读取工作区…') : page === 'projects' ? projects : ideas}
                  </div>
                </div>
              )}
            </div>
            {ordinary && page === 'profile' && profileTab === 'model' && profileBotId && index && (
              <div className="wb30-catalog-tools">
                <button aria-pressed={!usageProject} onClick={() => setUsageProject(false)}>个人用量</button>
                {currentProject && <button aria-pressed={usageProject} onClick={() => setUsageProject(true)}>当前项目用量</button>}
                <select aria-label="近期对话" value="" onChange={event => {
                  const conversationId = event.target.value;
                  const entry = recentById.get(conversationId);
                  if (entry) guardProfileLeave(() => openConversationItem({
                    botId: profileBotId, conversationId, space: usageSpace,
                  }, entry));
                }}>
                  <option value="">近期对话</option>
                  {[...recentById].map(([id, e]) => <option key={id} value={id}>
                    {dateTime(e.recordedAt)} · {e.actualModelVersion} · {e.requestId.slice(-6)}
                  </option>)}
                </select>
              </div>
            )}
            {hasStoryOverlay && (page === 'bots' || page === 'profile') && !writeLocked && index && (
              <div className="wb30-catalog-tools">
                <button onClick={() => launch('manage')}>旧版 Bot 配置 · 独立演练</button>
              </div>
            )}
            {!homeSurface && (page === 'chat' || (page === 'projects' && currentProject)) && <div className="wb30-composer">
              {(recovery || pending.length > 0) && <div role="status">
                {recovery ? '已提交，对话待读取' : wb30NetworkDisconnected || pending.some(id => terminalReads[id] === 'failed')
                  ? '回复待核实' : '尚未取得回复正文'}
                <button disabled={recovery?.reading || !!state.lastRevocationReason} onClick={() => recovery ? recoverCommitted(recovery) : verifyReplies(pending)}>重新读取</button>
              </div>}
              {composer}
            </div>}
          </div>
          {turnProps && <div className="wb30-drawer" data-overlay={isDrawerOverlay ? 'true' : undefined}><TurnDrawer {...turnProps} /></div>}
          {panel && <div className="orbit wb30-legacy-panel" data-theme={appearance}>
            <aside id="detail" aria-label={panels[panel]}>
              <header className="top spread wb30-bar" data-tauri-drag-region={overlayTitleBar ? 'deep' : undefined}>
                <b>{panels[panel]}</b>
                <Tool overlayTitleBar={overlayTitleBar} title="关闭" icon={X} click={closePanel} />
              </header>
              <div className="read" key={panel + (selected?.key ?? '')}>{body[panel]}</div>
              {panel === 'detail' && selected?.thread && threadMsgs && (
                <div className="sticky"><button className="action" onClick={() => chat(selected.botId, selected.thread, true,
                  spotlight ?? selected.message?.id ?? selected.work?.currentMessageId)}>
                  继续对话 · {name(selected.botId)} <Icon icon={ArrowRight} />
                </button></div>
              )}
            </aside>
          </div>}
        </div>
        {hasStoryOverlay && homeSurface && <div id={homeMenuId} className="wb30-workflow-menu" popover="auto" ref={homeMenu}>
          {homeWorkflows.map(([key, Glyph, label]) => <button key={key} data-flow={key} onClick={() => {
            homeMenu.current?.hidePopover();
            launch(key);
          }}><Glyph size={16} aria-hidden />{label}</button>)}
        </div>}
        {!isDesktop && <p className="wb30-notice" data-testid="byos-boundary-notice-text">{IP01_INTERNAL_NOTICE}</p>}
      </main>
      {index && !failed && flow && storyOverlaySlot?.({
        active: flow,
        change: display,
        close: () => display(undefined),
        plan: () => {
          const { context, flow: key, step } = flow;
          display(undefined);
          if (!writeLocked) agenda.edit({
            kind: 'plan', title: journeys[key].steps[step]![0] + ' · ' + context.label, link: { flow: key, step },
          });
        },
      })}
      {index && !failed && agenda.draft && agenda.draft.kind === 'plan' && !writeLocked && (
        <NoteEditor draft={agenda.draft} save={agenda.save} close={() => agenda.edit(undefined)} />
      )}
      {isDesktop && quickSwitchOpen && (
        <div className="wb30-cmdk-backdrop" data-testid="wb30-quick-switcher-backdrop"
          onClick={(e) => e.target === e.currentTarget && closeQuickSwitcher(true)}>
          <div className="wb30-cmdk-dialog" role="dialog" aria-modal="true" aria-label="快速切换" data-testid="wb30-quick-switcher"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeQuickSwitcher(true); }
              else if (e.key === 'ArrowDown' && quickItems.length) { e.preventDefault(); setQuickIndex((i) => (i + 1) % quickItems.length); if (document.activeElement !== quickSwitchInputRef.current) quickSwitchInputRef.current?.focus(); }
              else if (e.key === 'ArrowUp' && quickItems.length) { e.preventDefault(); setQuickIndex((i) => (i - 1 + quickItems.length) % quickItems.length); if (document.activeElement !== quickSwitchInputRef.current) quickSwitchInputRef.current?.focus(); }
              else if (e.key === 'Enter' && !(e.target instanceof HTMLElement && e.target.closest('button')) && quickItems[activeQuickIndex]) { e.preventDefault(); const chosen = quickItems[activeQuickIndex]!; closeQuickSwitcher(false); chosen.run(); }
              else if (e.key === 'Tab') {
                const els = [...e.currentTarget.querySelectorAll<HTMLElement>('input, button:not(:disabled)')];
                const first = els[0], last = els.at(-1);
                if (first && last && e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
                else if (first && last && !e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
              }
            }}>
            <div className="wb30-cmdk-head">
              <Search size={16} aria-hidden />
              <input ref={quickSwitchInputRef} className="wb30-cmdk-input" type="search" role="combobox"
                aria-expanded="true" aria-controls="wb30-cmdk-listbox"
                aria-activedescendant={quickItems.length ? `wb30-cmdk-opt-${activeQuickIndex}` : undefined}
                aria-label="搜索会话、Bot 或视图" placeholder="搜索会话、Bot 或视图…"
                value={quickQuery} onChange={(e) => { setQuickQuery(e.target.value); setQuickIndex(0); }} />
              <button type="button" className="ib" aria-label="关闭快速切换" onClick={() => closeQuickSwitcher(true)}><X size={16} aria-hidden /></button>
            </div>
            <div id="wb30-cmdk-listbox" className="wb30-cmdk-list" role="listbox" aria-label="快速切换选项">
              {quickItems.length ? quickItems.map((item, idx) => (
                <button key={item.id} id={`wb30-cmdk-opt-${idx}`} type="button" role="option" className="wb30-cmdk-item" aria-selected={idx === activeQuickIndex}
                  onFocus={() => setQuickIndex(idx)} onMouseEnter={() => setQuickIndex(idx)} onClick={() => { closeQuickSwitcher(false); item.run(); }}>
                  <span>{item.label}</span>
                  <span className="wb30-cmdk-meta">{item.meta ? `${item.group} · ${item.meta}` : item.group}</span>
                </button>
              )) : <p className="workspace-intro empty-line">没有匹配的会话、Bot 或视图。</p>}
            </div>
            <div className="wb30-cmdk-foot">↑↓ 选择 · Enter 跳转 · Esc 关闭</div>
          </div>
        </div>
      )}
      {(notice || state.errorMessage) && <div className="wb30-toast" role="status">{notice || state.errorMessage}</div>}
    </div>
  );

}
