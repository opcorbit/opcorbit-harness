import { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowUp, AtSign, CalendarDays, ChevronDown, CircleCheckBig, Ellipsis, Folder, History, House,
  Inbox, LayoutDashboard, MessageCircle, PanelLeftClose, Plus, RefreshCw, Search, Settings, Slash, Sparkles, Star,
} from 'lucide-react';
import { HomeWorkspace } from '..';
import type {
  HomeAgendaItem, HomeConfirmationRequest, HomeDecisionDetail, HomeDecisionReference, HomeInboxFilter,
  HomeInboxItem, HomePage, HomePanel, HomeReference, HomeResource, HomeTaskFilter, HomeWorkItem,
} from '../types';
import './fixture.css';

const today = '2026-12-30';
const trial = {
  kind: 'decision', id: 'decision-trial', botId: 'bot-ops', projectId: 'project-orbit',
  conversationId: 'conversation-trial', messageId: 'message-original', revision: 1, policyEpoch: 7,
  state: 'pending', unread: false, dueLabel: '今天 11:00 前', projectLabel: 'OpcOrbit',
  title: '本周先邀请 6 家客户试用吗？',
  summary: '已有 20 家客户报名。团队本周最多能跟进 6 家，剩余 14 家可安排在下周。',
} as const;
const messages: readonly HomeInboxItem[] = [
  trial,
  { kind: 'decision', id: 'decision-review', botId: 'bot-ops', state: 'needs_evidence', unread: true, revision: 1,
    title: '下周试用排期需要补证', summary: '待核对支持排班。' },
  { kind: 'update', id: 'update-only', title: '周报有新留言', unread: true },
];
const schedule: readonly HomeAgendaItem[] = [
  { id: 'event-prep', kind: 'event', day: today, title: '试用准备会', time: '10:00', meta: 'OpcOrbit · 30 分钟' },
  { id: 'task-prices', kind: 'task', day: today, title: '核对供应商报价', time: '13:00', meta: 'BuyCN', done: false,
    source: { id: 'message-prices', projectId: 'project-buy', messageId: 'message-prices', conversationId: 'conversation-prices' } },
  { id: 'task-content', kind: 'task', day: today, title: '确认下周内容排期', time: '16:00', meta: '内容运营', done: false },
  { id: 'task-tomorrow', kind: 'task', day: '2026-12-31', title: '复核次日汇总', done: false },
];
const work: readonly HomeWorkItem[] = [
  { id: 'work-chat', kind: 'conversation', title: '首页交互评审', meta: 'OpcOrbit · 产品经理', botId: 'bot-product',
    conversationId: 'chat-review', status: { label: '继续对话' } },
  { id: 'work-result', kind: 'result', title: '渠道调研报告', meta: 'BuyCN · 研究员', revision: 2,
    status: { label: '新成果', tone: 'positive' } },
  { id: 'work-run', kind: 'run', title: '整理客户反馈', meta: 'OpcOrbit · 运营助理', runId: 'run-feedback',
    status: { label: '进行中', tone: 'warm' } },
];
const verifiedTrialSource = {
  id: 'message-original',
  botId: 'bot-ops',
  projectId: 'project-orbit',
  conversationId: 'conversation-trial',
  messageId: 'message-original',
} as const;
const trialDetail: HomeDecisionDetail = {
  description: '这次需要确定首批试用名额，方便团队准备名单。',
  original: {
    byline: '运营助理', timeLabel: '今天 08:50',
    text: '“20 家客户已经报名。每位同事这周能跟进 3 家，目前有 2 位同事。首批先排 6 家，可以吗？”',
    verified: true,
    originalSource: verifiedTrialSource,
    source: verifiedTrialSource,
  },
  evidence: [
    { kind: 'table', id: 'evidence-signup', label: '试用报名表 · 20 家', projectId: 'project-orbit' },
    { kind: 'calendar', id: 'evidence-roster', label: '本周支持排班 · 2 人', projectId: 'project-orbit' },
  ],
  options: [
    { id: 'six', label: '首批安排 6 家', confirmLabel: '确认首批 6 家' },
    { id: 'adjust', label: '调整名额' },
    { id: 'pause', label: '暂不开展试用' },
  ],
  impact: '只记录试用名额，邀请须另行确认发送。',
  followUpLabel: '先向运营助理追问',
};

const pages = [
  ['overview', '工作概览', LayoutDashboard],
  ['inbox', '收件箱', Inbox],
  ['tasks', '我的待办', CircleCheckBig],
  ['calendar', '日程', CalendarDays],
  ['favorites', '收藏', Star],
  ['recent', '最近访问', History],
] as const;
const ready = <T,>(data: T): HomeResource<T> => ({ status: 'ready', data });
const byosNotice = '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';

type Scenario = 'normal' | 'failure' | 'loading' | 'empty' | 'taskFailure' | 'confirmFailure' | 'prototype' |
  'crowdedHeader' | 'tallConfirmation' | 'multilineComposer' | 'duplicateDescription' | 'duplicateSummary' |
  'unverifiedOriginal' | 'missingSourceOriginal' | 'incompleteSourceOriginal' | 'staleVersionOriginal';
declare global {
  interface Window {
    homeEvidence: {
      opens: HomeReference[];
      confirmations: HomeConfirmationRequest[];
      records: Array<{ id: string; revision: number; optionId: string }>;
      deferrals: Array<{ id: string; deferred: boolean }>;
      tasks: Array<{ id: string; done: boolean }>;
      retries: string[];
      followUps: string[];
      invites: number;
    };
    homeScenario?: Scenario;
    homeDark?: boolean;
  }
}

window.homeEvidence = { opens: [], confirmations: [], records: [], deferrals: [], tasks: [], retries: [], followUps: [], invites: 0 };

function Fixture() {
  const [scenario, setScenario] = useState(window.homeScenario ?? 'normal');
  const [page, setPage] = useState<HomePage>('overview');
  const [inboxFilter, setInbox] = useState<HomeInboxFilter>('all');
  const [taskFilter, setTasks] = useState<HomeTaskFilter>('all');
  const [agenda, setAgenda] = useState(schedule);
  const [inbox, setMessages] = useState(messages);
  const [panel, setPanel] = useState<HomePanel>();
  const [request, setRequest] = useState<HomeConfirmationRequest>();
  const [source, setSource] = useState<HomeReference>();
  const trigger = useRef<HTMLElement | null>(null);
  const needsFocus = useRef(false);
  const submitted = useRef(false);
  const panelKind = panel?.kind;

  useLayoutEffect(() => {
    if (panelKind) document.querySelector<HTMLElement>('[data-home-panel-title]')?.focus();
    else if (needsFocus.current) {
      trigger.current?.focus();
      needsFocus.current = false;
    }
  }, [panelKind]);

  function open(next: HomePanel) {
    if (!panel) trigger.current = document.activeElement as HTMLElement;
    setRequest(undefined);
    setPanel(next);
  }

  function close() {
    needsFocus.current = true;
    setPanel(undefined);
    setRequest(undefined);
  }

  function openDecision(decision: HomeDecisionReference) {
    let detail: HomeDecisionDetail = trialDetail.original
      ? { ...trialDetail, original: { ...trialDetail.original, decisionVersion: decision.revision } }
      : trialDetail;
    if (scenario === 'duplicateDescription' && detail.original) {
      detail = { ...detail, description: `  ${detail.original.text}  ` };
    }
    if (scenario === 'duplicateSummary' && detail.original) {
      detail = { ...detail, description: undefined, original: { ...detail.original, text: trial.summary } };
    }
    if (scenario === 'unverifiedOriginal' && detail.original) {
      detail = {
        ...detail,
        original: {
          byline: detail.original.byline,
          timeLabel: detail.original.timeLabel,
          text: trial.summary,
          verified: false,
          source: verifiedTrialSource,
        },
      };
    }
    if (scenario === 'missingSourceOriginal' && detail.original) {
      detail = {
        ...detail,
        original: {
          byline: detail.original.byline,
          timeLabel: detail.original.timeLabel,
          text: trial.summary,
          verified: true,
        },
      };
    }
    if (scenario === 'incompleteSourceOriginal' && detail.original) {
      detail = {
        ...detail,
        original: {
          byline: detail.original.byline,
          timeLabel: detail.original.timeLabel,
          text: trial.summary,
          verified: true,
          source: { id: 'session-only-no-message' },
        },
      };
    }
    if (scenario === 'staleVersionOriginal' && detail.original) {
      detail = {
        ...detail,
        original: {
          ...detail.original,
          verified: true,
          decisionVersion: (decision.revision ?? 1) + 99,
        },
      };
    }
    open({
      kind: 'decision', decision, content: ready(decision.id === trial.id ? detail : {
        options: [], evidence: [], missingEvidence: '请补充本周支持排班。',
      }),
    });
    setMessages(items => items.map(item => item.id === decision.id ? { ...item, unread: false } : item));
  }

  function readLatest() {
    const latest = inbox.find(item => item.id === trial.id && item.kind === 'decision');
    if (latest?.kind === 'decision') openDecision(latest);
  }

  const confirmSlot = request && (
    <section className="host-confirm" aria-label="宿主确认演示">
      <p>确认后仅更新合成项目读回。</p>
      {scenario === 'tallConfirmation' && (
        <label style={{ display: 'grid', gap: 12, paddingBlock: 36 }}>
          二次确认短语
          <input type="text" aria-label="二次确认短语" />
        </label>
      )}
      <button onClick={() => setRequest(undefined)}>取消确认</button>
      <button onClick={() => {
        if (submitted.current || request.decision.revision === undefined) return;
        submitted.current = true;
        const revision = request.decision.revision + 1;
        window.homeEvidence.records.push({ id: request.decision.id, revision, optionId: request.optionId });
        setMessages(items => items.map(item => item.kind === 'decision' && item.id === request.decision.id
          ? { ...item, state: 'resolved', statusLabel: '已记录试用名额（合成读回）', revision }
          : item));
        setPanel(current => current?.kind === 'decision'
          ? { ...current, decision: { ...current.decision, revision } } : current);
        setRequest(undefined);
      }}>仅记录试用名额</button>
    </section>
  );

  const composer = scenario === 'multilineComposer' ? (
    <div className="mock-composer mock-composer-multiline">
      <textarea aria-label="宿主草稿" defaultValue={'核对首批试用名额\n补充项目讨论的上下文\n整理后续待办'} />
      <div className="mock-compose-actions">
        <button type="button" className="mock-context" aria-label="上下文">上下文</button>
        <span>幕僚长 · 个人空间</span>
        <button type="button" aria-label="发送"><ArrowUp /></button>
      </div>
      <p className="mock-byos" data-testid="byos-boundary-notice-text">{byosNotice}</p>
    </div>
  ) : (
    <div className="mock-composer">
      <textarea aria-label="宿主草稿" placeholder="给幕僚长发消息，或输入 @ 选择 Bot…" />
      <div className="mock-compose-actions">
        <Plus /><AtSign /><Slash /><i /><span className="mock-spark"><Sparkles /></span>
        <span>幕僚长 <ChevronDown /></span><span>个人空间</span>
        <span className="mock-model">自动选择模型 <ChevronDown /></span>
        <button type="button" aria-label="演示输入框" disabled><ArrowUp /></button>
      </div>
    </div>
  );

  return (
    <div className="fixture" data-dark={window.homeDark || undefined}>
      <div className="mock-rail" aria-hidden="true">
        <span className="mock-brand">◩</span><House /><MessageCircle /><Search /><Folder /><hr /><LayoutDashboard />
        <Settings /><span className="mock-avatar">A</span>
      </div>
      <nav className="mock-nav" aria-label="宿主首页导航">
        <div><b>首页</b><PanelLeftClose /></div>
        <span className="mock-capture"><Plus />快速记录</span>
        {pages.map(([id, label, Icon]) => <button key={id} data-active={page === id} onClick={() => {
          setPage(id);
          setInbox('all');
          setTasks('all');
          close();
        }}><Icon />{label}{id === 'inbox' && <small>6</small>}{id === 'tasks' && <small>2</small>}</button>)}
      </nav>
      <HomeWorkspace
        theme={window.homeDark ? 'dark' : 'light'}
        page={page} inboxFilter={inboxFilter} taskFilter={taskFilter}
        onNavigate={(next, filter) => {
          setPage(next);
          if (next === 'inbox' && filter !== 'today') setInbox(filter ?? 'all');
          if (next === 'tasks') setTasks(filter === 'today' ? 'today' : 'all');
        }}
        displayName="Albert" localHour={9} today={today} dateLabel="12 月 30 日 · 周三"
        briefByline="幕僚长" briefUpdatedLabel="09:10 更新"
        inbox={scenario === 'failure' ? { status: 'error', message: '收件箱加载失败。' }
          : scenario === 'loading' ? { status: 'loading' } : ready(scenario === 'empty' ? [] : inbox)}
        agenda={scenario === 'failure' ? { status: 'error', message: '待办加载失败。' }
          : scenario === 'loading' ? { status: 'loading' } : ready(agenda)}
        continuations={ready(work)} recent={ready(work)} favorites={ready([work[1]!])}
        panel={panel?.kind === 'decision' ? { ...panel, confirmation: confirmSlot } : panel}
        headerActions={scenario === 'crowdedHeader'
          ? Array.from({ length: 10 }, (_, index) => (
            <button key={index} style={{ width: 128, height: 34, flex: 'none' }}>宿主控件 {index + 1}</button>
          ))
          : <><span className="mock-sample">示例数据</span><RefreshCw /><Ellipsis /></>}
        composer={composer}
        onOpenBrief={() => open({ kind: 'brief', content: ready(<p>原型 · 合成晨报</p>) })}
        onOpenDecision={openDecision}
        onOpenItem={item => { window.homeEvidence.opens.push(item); setSource(item); }}
        deferLabel="稍后提醒"
        onSetDeferred={async (decision, deferred) => {
          window.homeEvidence.deferrals.push({ id: decision.id, deferred });
          setMessages(items => items.map(item => item.kind === 'decision' && item.id === decision.id
            ? { ...item, state: deferred ? 'deferred' : 'pending', canResume: deferred } : item));
          if (deferred) close();
        }}
        onSetTaskDone={async (item, done) => {
          window.homeEvidence.tasks.push({ id: item.id, done });
          if (scenario === 'taskFailure') throw Error('synthetic storage failure');
          setAgenda(items => items.map(entry => entry.kind === 'task' && entry.id === item.id ? { ...entry, done } : entry));
        }}
        onRequestConfirmation={scenario === 'prototype' ? undefined : async selection => {
          window.homeEvidence.confirmations.push(selection);
          await new Promise(resolve => setTimeout(resolve, 160));
          if (scenario === 'confirmFailure') throw Error('synthetic confirmation failure');
          submitted.current = false;
          setRequest(selection);
        }}
        onAskAboutDecision={decision => window.homeEvidence.followUps.push(decision.id)}
        onClosePanel={close}
        onTogglePanelExpanded={() => setPanel(current => current && ({ ...current, expanded: !current.expanded }))}
        onRetry={section => { window.homeEvidence.retries.push(section); setScenario('normal'); if (section === 'decision') readLatest(); }}
      />
      {source && <div className="mock-source" role="dialog" aria-label="宿主原事项">
        <p>{source.messageId ?? source.id}</p>
        {source.messageId === trial.messageId && <p>项目决定版本 {inbox.find(item => item.id === trial.id)?.revision}</p>}
        {source.messageId === trial.messageId && <button onClick={() => {
          setMessages(items => items.map(item => item.kind === 'decision' && item.id === trial.id
            ? { ...item, revision: (item.revision ?? 1) + 1 } : item));
          setSource(undefined);
        }}>模拟原决定版本刷新</button>}
        <button onClick={() => {
          setSource(undefined);
          document.querySelector<HTMLElement>('[data-home-panel-title]')?.focus();
        }}>返回首页视图</button>
      </div>}
    </div>
  );
}

createRoot(document.getElementById('app')!).render(<Fixture />);
