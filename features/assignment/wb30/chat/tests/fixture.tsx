import { createRoot } from 'react-dom/client';
import { useRef, useState } from 'react';
import { Folder, House, Layers, MessageCircle, Orbit, PanelLeftClose, Pin, Plus, Search, Settings } from 'lucide-react';
import {
  ChatWorkspace, WorkComposer, applySuggestionToDraftText, chatDestinationKey,
  createChatSubmissionGate, matchesConversation, shouldClearDraftOnCommit,
  type ChatBot, type ChatDestination, type ChatDraft, type ChatDraftAttachment,
  type ChatExecutionChannelInfo, type ChatMessage, type ChatMessageRef, type ChatResultRef,
  type ChatResultSave, type ChatResultSaveRequest, type ChatSpace, type ChatSubmitRequest,
  type ChatSubmitResult, type ChatThread, type ChatUnconfirmedResolution,
} from '../index';
import { caseMessages, engineer, otherBots, researcher, suggestions } from './samples';
import './fixture.css';

type Scene = 'new' | 'case' | 'branch' | 'home' | 'recent';
type Detail = { label: string; trigger?: HTMLElement; confirm?: () => void };
type StoredResult = ChatResultSaveRequest & { artifactId: string };
type RecordReadback = { request: ChatSubmitRequest; source: ChatMessageRef };
type Completion = 'confirmed' | 'rejected' | 'cancelled' | 'unconfirmed' | 'mismatch';

const events: { kind: string; data: unknown }[] = [];
const pending = new Map<string, (result: Completion) => void>();
let activeResolveUnconfirmed: ((resolution: ChatUnconfirmedResolution) => unknown) | null = null;
let serial = 0;
const nextId = () => `fixture-${++serial}`;
const initialDraft: ChatDraft = { text: '', revision: 'initial', attachments: [], quotes: [] };
const testUrl = new URL(location.href);
const limited = testUrl.searchParams.has('limited');
const reviewer = testUrl.searchParams.has('readonly');
const byos = testUrl.searchParams.has('byos');
const exposeVersions = testUrl.searchParams.has('versions');
const docked = testUrl.searchParams.has('docked');
const longLabels = testUrl.searchParams.has('longLabels');
const offlineMode = testUrl.searchParams.has('offline');
const branchApi = testUrl.searchParams.get('branchApi');
const executionChannel: ChatExecutionChannelInfo | undefined = offlineMode
  ? {
      configuredModelId: 'gemini-4-neon',
      configuredModelLabel: 'gemini-4-neon',
      actualChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
    }
  : undefined;
const botLabel = testUrl.searchParams.get('botLabel') ??
  (longLabels ? 'Analyst 工作台跨团队长期项目研究协调员' : researcher.label);
const initialBot: ChatBot = testUrl.searchParams.has('publisher')
  ? { ...researcher, label: '发布专员', glyph: 'megaphone', tone: 'pink' }
  : { ...researcher, label: botLabel };
const theme = testUrl.searchParams.has('dark') ? 'dark' : 'light';
const personal: ChatSpace = { kind: 'personal', label: longLabels ? '个人空间 长期项目研究与复核工作区' : '个人空间' };
const project: ChatSpace = { kind: 'project', projectId: 'proj-trial', label: '试用项目' };
const notice = '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';
const access = { canWrite: !reviewer, reason: '复核人权限 · 只读', internalNotice: byos ? notice : undefined };
const projects = [{ id: 'proj-trial', label: '试用项目' }, { id: 'proj-another', label: '另一个项目' }];
const visibilities = [{ id: 'owner', label: '仅自己' }, { id: 'members', label: '项目成员' }];
const log = (kind: string, data: unknown) => events.push({ kind, data });

function fromStorage<T>(key: string, empty: T): T {
  const raw = localStorage.getItem(key);
  return raw ? JSON.parse(raw) as T : empty;
}

const testBridge = {
  events,
  finish(result: Completion) {
    const action = pending.entries().next().value;
    if (!action) throw new Error('No synthetic request to complete');
    const [id, resolve] = action;
    pending.delete(id);
    resolve(result);
  },
  resolveUnconfirmed(resolution: ChatUnconfirmedResolution) {
    if (!activeResolveUnconfirmed) throw new Error('Fixture gate not mounted');
    return activeResolveUnconfirmed(resolution);
  },
};
Object.assign(window, { chatFixture: testBridge });

function Fixture() {
  const [scene, setScene] = useState<Scene>(testUrl.searchParams.get('scene') === 'case' ? 'case' : 'new');
  const [bot, selectBot] = useState<ChatBot>(initialBot);
  const [space, setSpace] = useState<ChatSpace>(personal);
  const [model, setModel] = useState({
    id: offlineMode ? 'gemini-4-neon' : 'auto',
    label: offlineMode
      ? 'gemini-4-neon'
      : longLabels
        ? '自动 · 团队 API 研究测试环境长连接名称'
        : '自动 · 团队 API',
  });
  const [detail, setDetail] = useState<Detail>();
  const [menu, setMenu] = useState<'bot' | 'space' | 'model'>();
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({});
  const [messages, setMessages] = useState<readonly RecordReadback[]>(() => fromStorage('fixture-messages', []));
  const [bookmarks, setBookmarks] = useState<readonly string[]>(() => fromStorage('fixture-bookmarks', []));
  const [artifacts, setArtifacts] = useState<readonly StoredResult[]>(() => fromStorage('fixture-artifacts', []));
  const [save, setSave] = useState<ChatResultSave>();
  const [revision, setRevision] = useState('v1');
  const [hasBranch, setHasBranch] = useState(false);
  const gate = useRef(
    createChatSubmissionGate({
      makeRequestId: nextId,
      onClearCommittedDraft: (target) => {
        setDrafts((current) =>
          current[target.destinationKey]?.revision === target.draftRevision
            ? { ...current, [target.destinationKey]: { ...initialDraft, revision: nextId() } }
            : current,
        );
      },
    }),
  ).current;
  activeResolveUnconfirmed = (resolution: ChatUnconfirmedResolution) => {
    const outcome = gate.resolveUnconfirmed(resolution);
    if (outcome.destinationKey) {
      setDrafts((current) => {
        const cur = current[outcome.destinationKey!];
        if (cur && shouldClearDraftOnCommit(cur, outcome)) {
          return { ...current, [outcome.destinationKey!]: { ...initialDraft, revision: nextId() } };
        }
        return current;
      });
    }
    return outcome;
  };
  const input = useRef<HTMLTextAreaElement>(null);
  const destination: ChatDestination = {
    draftId: `slot-${scene}`, botId: bot.id, space, modelId: model.id,
    conversationId: scene === 'case' ? 'trial' : scene === 'branch' ? 'branch-trial' :
      scene === 'recent' ? messages.find((readback) => readback.source.botId === bot.id &&
        readback.source.projectId === (space.kind === 'project' ? space.projectId : undefined))?.source.conversationId : undefined,
  };
  const draftsKey = chatDestinationKey(destination);
  const draft = drafts[draftsKey] ?? initialDraft;
  const caseScene = scene === 'case' || scene === 'branch';

  function updateDraft(origin: ChatDestination, change: (value: ChatDraft) => Partial<ChatDraft>) {
    const key = chatDestinationKey(origin);
    setDrafts((current) => ({
      ...current, [key]: { ...(current[key] ?? initialDraft), ...change(current[key] ?? initialDraft), revision: nextId() },
    }));
  }

  function navigate(next: Scene, nextBot: ChatBot = researcher, nextSpace: ChatSpace = personal) {
    setSave(undefined);
    setMenu(undefined);
    setDetail(undefined);
    setScene(next);
    selectBot(nextBot);
    setSpace(nextSpace);
  }

  function showDetail(label: string, trigger?: HTMLElement, confirm?: () => void) {
    setSave(undefined);
    setMenu(undefined);
    setDetail({ label, trigger, confirm });
  }

  async function dispatch(request: ChatSubmitRequest): Promise<ChatSubmitResult> {
    log('submit', request);
    const outcome = await new Promise<Completion>((resolve) => { pending.set(request.requestId, resolve); });
    if (outcome === 'rejected') return { status: 'rejected', message: '请求被拒绝，草稿已保留。' };
    if (outcome === 'cancelled') return { status: 'cancelled', message: '已取消，草稿已保留。' };
    if (outcome === 'unconfirmed') return { status: 'unconfirmed', message: '发送结果待核实。' };
    const origin = request.destination;
    const source: ChatMessageRef = {
      botId: origin.botId,
      projectId: origin.space.kind === 'project' ? origin.space.projectId : undefined,
      conversationId: origin.conversationId ?? `recent-${origin.space.kind}-${origin.botId}`,
      messageId: nextId(), turnId: nextId(), runId: nextId(),
    };
    if (outcome === 'mismatch') return { status: 'confirmed', requestId: request.requestId, userMessage: { ...source, botId: 'foreign' } };
    const readback = [...fromStorage<RecordReadback[]>('fixture-messages', []), { request, source }];
    localStorage.setItem('fixture-messages', JSON.stringify(readback));
    setMessages(fromStorage('fixture-messages', []));
    const key = chatDestinationKey(origin);
    setDrafts((current) => current[key]?.revision === request.draftRevision
      ? { ...current, [key]: { ...initialDraft, revision: nextId() } } : current);
    return { status: 'confirmed', requestId: request.requestId, userMessage: source };
  }

  function toggleBookmark(source: ChatMessageRef, marked: boolean) {
    const next = marked ? [...bookmarks, source.messageId] : bookmarks.filter((id) => id !== source.messageId);
    localStorage.setItem('fixture-bookmarks', JSON.stringify(next));
    setBookmarks(fromStorage('fixture-bookmarks', []));
    log('bookmark', { source, marked });
  }

  function beginSave(result: ChatResultRef) {
    setDetail(undefined);
    setMenu(undefined);
    setSave({ intentId: nextId(), result, status: 'editing', projects, visibilities });
  }

  function confirmSave(request: ChatResultSaveRequest) {
    if (fromStorage<StoredResult[]>('fixture-artifacts', []).some((item) => item.intentId === request.intentId)) return;
    log('save', request);
    if (request.projectId === 'proj-another') {
      setSave((value) => value && { ...value, status: 'failed', message: '合成宿主拒绝了此项目，请修改后重试。' });
      return;
    }
    const next = [...artifacts, { ...request, artifactId: nextId() }];
    localStorage.setItem('fixture-artifacts', JSON.stringify(next));
    setArtifacts(fromStorage('fixture-artifacts', []));
    setSave((value) => value && { ...value, status: 'saved' });
  }

  const conversationId = destination.conversationId;
  const conversationRef = conversationId && {
    conversationId, botId: destination.botId, projectId: space.kind === 'project' ? space.projectId : undefined,
  };
  const mappedMessages: ChatMessage[] = [];
  if (scene === 'case') {
    mappedMessages.push(...caseMessages.map((message) => {
      if (!message.result) return { ...message, bookmarked: bookmarks.includes(message.source.messageId) };
      const artifact = artifacts.find((item) => item.result.resultId === message.result?.id && item.result.revision === revision);
      return {
        ...message, bookmarked: bookmarks.includes(message.source.messageId),
        result: {
          ...message.result, revision, subtitle: `草稿 ${revision} · 1 页`,
          versions: exposeVersions ? [{ id: 'v1', label: 'v1' }, { id: 'v2', label: 'v2' }] : undefined,
          saved: artifact && { artifactId: artifact.artifactId, projectId: artifact.projectId, label: '试用项目' },
        },
      };
    }));
    if (exposeVersions) mappedMessages.push(caseMessages[0]!, {
      ...caseMessages[0]!, source: { ...caseMessages[0]!.source, botId: 'foreign' },
      blocks: [[{ kind: 'text', text: '异 Bot 消息禁止显示' }]],
    });
  }
  if (scene === 'branch' && conversationRef) {
    mappedMessages.push({
      source: { ...conversationRef, messageId: 'branch-start' }, role: 'assistant',
      blocks: [[{ kind: 'text', text: '由原消息创建的合成分支。' }]],
    });
  }
  for (const { request, source } of messages) {
    if (!matchesConversation(source, destination)) continue;
    mappedMessages.push(
      { source, role: 'user', blocks: [[{ kind: 'text', text: request.text }]] },
      { source: { ...source, messageId: `${source.messageId}-reply` }, role: 'assistant',
        blocks: [[{ kind: 'text', text: `合成回复 · ${request.text}` }]] },
    );
  }
  const normalThread: ChatThread = conversationRef ? {
    status: 'ready', ref: conversationRef, messages: mappedMessages,
    branches: hasBranch && caseScene ? [
      { id: 'main', conversationId: 'trial', label: '主对话' },
      { id: 'branch', conversationId: 'branch-trial', label: '合成分支' },
    ] : undefined,
    selectedBranchId: scene === 'branch' ? 'branch' : 'main',
  } : {
    status: 'new', suggestions,
    description: limited ? undefined : '可以上传资料，或只引用文件中选定的段落。',
  };
  const threadState = testUrl.searchParams.get('threadState');
  let thread: ChatThread = normalThread;
  if (threadState === 'loading') thread = { status: 'loading' };
  if (threadState === 'failed') thread = { status: 'failed', message: '合成宿主无法读取原对话。' };
  if (threadState === 'empty' && normalThread.status === 'ready') thread = { ...normalThread, messages: [] };
  if (threadState === 'wrong' && normalThread.status === 'ready') {
    thread = { ...normalThread, ref: { ...normalThread.ref, conversationId: 'stale-thread' } };
  }
  const composer = (
    <WorkComposer
      bot={bot} destination={destination} draft={draft} gate={gate} access={access}
      modelLabel={model.label} executionChannel={executionChannel} inputRef={input} theme={theme} quotesSupported={!limited}
      onDraftTextChange={(origin, text) => updateDraft(origin, () => ({ text }))}
      onSubmit={dispatch}
      onChooseBot={() => { setDetail(undefined); setMenu('bot'); }}
      onChooseSpace={() => { setDetail(undefined); setMenu('space'); }}
      onChooseModel={() => { setDetail(undefined); setMenu('model'); }}
      onOpenCommands={(_, trigger) => showDetail('快捷指令', trigger)}
      onOpenContext={(origin, snapshot, trigger) => {
        log('context', { origin, snapshot });
        showDetail('本轮上下文', trigger);
      }}
      onPickAttachments={limited ? undefined : (origin, files) => {
        const newFiles: ChatDraftAttachment[] = files.map((file) => ({ id: nextId(), name: file.name, status: 'ready' }));
        updateDraft(origin, (old) => ({ attachments: [...old.attachments, ...newFiles] }));
      }}
      onEditSelection={(origin, item, trigger) => showDetail('合成附件选区', trigger, () => {
        updateDraft(origin, (old) => ({ attachments: old.attachments.map((attachment) => attachment.id === item.id
          ? { ...attachment, selection: { label: '第 3–5 行', startLine: 3, endLine: 5 } } : attachment) }));
      })}
      onRemoveAttachment={(origin, id) => updateDraft(origin, (old) => ({ attachments: old.attachments.filter((item) => item.id !== id) }))}
      onRemoveQuote={(origin, source) => updateDraft(origin, (old) => ({ quotes: old.quotes.filter((quote) => quote.source.messageId !== source.messageId) }))}
      onCheckSubmission={(origin, context) => {
        log('reconcile', { origin, context });
        if (testUrl.searchParams.has('manualReconcile')) return;
        if (context) {
          gate.resolveUnconfirmed(origin, {
            operationId: context.operationId,
            state: 'rejected',
          });
        } else {
          gate.resolveUnconfirmed(origin, 'absent');
        }
      }}
    />
  );
  const branchProps = branchApi === 'id' ? {
    onCreateBranch: (messageId: string) => log('inline-branch', messageId),
    onAskEvidence: (messageId: string) => {
      log('ask-evidence', messageId);
      updateDraft(destination, () => ({ text: `请解释 ${messageId} 的依据。` }));
      input.current?.focus();
    },
  } : branchApi === 'source' ? {
    branchCallbackMode: 'source' as const,
    onCreateBranch: (source: ChatMessageRef) => log('source-branch', source),
  } : branchApi === 'none' ? {} : {
    onCreateBranch: (source: ChatMessageRef, trigger: HTMLElement) => showDetail('确认创建分支', trigger, () => {
      log('branch', source);
      setHasBranch(true);
    }),
  };
  return (
    <div className="fixture" data-theme={theme} data-docked={docked && !!(detail || menu)}>
      <nav className="rail" aria-label="合成导航">
        <Orbit size={27} /><button type="button" aria-label="首页" onClick={() => navigate('home')}><House size={19} /></button>
        <button type="button" aria-label="返回对话" onClick={() => navigate('new')} className={scene !== 'home' ? 'active' : ''}><MessageCircle size={20} /></button>
        <span><Search size={19} /></span><span><Folder size={19} /></span><span><Layers size={19} /></span>
        <div className="rail-bottom"><Settings size={18} /><small>A</small></div>
      </nav>
      <aside className="tree" aria-label="合成会话树">
        <strong>对话 <PanelLeftClose size={15} /></strong>
        <button type="button" className="new" onClick={() => navigate('new')}><Plus size={15} /> 新建对话</button>
        <h2>我的 Bot</h2>
        {otherBots.map((item) => <button type="button" key={item.id} aria-label={item.label}
          className={scene === 'new' && item.id === bot.id ? 'active' : ''}
          onClick={() => navigate('new', item)}><span className={`tree-icon ${item.tone ?? 'blue'}`}>◇</span>{item.label}</button>)}
        <div className="tree-item">⊞　查看全部 Bot</div>
        <h2>置顶对话</h2>
        <div className="tree-item"><Pin size={14} /> 每周工作复盘</div>
        <div className="tree-item"><Pin size={14} /> 产品战略讨论</div>
        <h2>最近对话</h2>
        <small>今天</small>
        <button type="button" className={scene === 'case' ? 'active' : ''}
          onClick={() => navigate('case')}><MessageCircle size={15} /> 首批试用方案</button>
        {[...new Map(messages.filter((item) => item.source.conversationId !== 'trial')
          .map((item) => [item.source.conversationId, item])).values()].map(({ source }) => (
          <button type="button" key={source.conversationId} onClick={() =>
            navigate('recent', source.botId === engineer.id ? engineer : researcher, source.projectId ? project : personal)}>
            合成最近对话 · {source.botId === engineer.id ? engineer.label : researcher.label}
          </button>
        ))}
        <div className="tree-item"><MessageCircle size={15} /> 渠道调研报告 <small>BuyCN</small></div>
        <small>昨天</small>
        <div className="tree-item"><MessageCircle size={15} /> 供应商报价对比 <small>BuyCN</small></div>
        <div className="tree-item"><MessageCircle size={15} /> 首页交互评审 <small>OpcOrbit</small></div>
      </aside>
      <main className="main">
        {scene === 'home' ? (
          <section className="home"><h1>合成首页</h1>{composer}</section>
        ) : (
          <ChatWorkspace
            title={scene === 'case' ? '首批试用方案' : scene === 'branch' ? '合成分支' : conversationId ? '合成最近对话' : '新建对话'}
            destination={destination} bot={bot} thread={thread} access={access} theme={theme} composer={composer}
            draftText={draft.text} executionChannel={executionChannel}
            sampleLabel="示例数据" resultSave={save}
            onFillSuggestion={(origin, suggestion, mode = 'replace') => {
              updateDraft(origin, (old) => ({
                text: applySuggestionToDraftText(old.text, suggestion.text, mode),
              }));
              input.current?.focus();
            }}
            onChooseBot={() => { setDetail(undefined); setMenu('bot'); }}
            onSearch={(_, trigger) => showDetail('搜索对话', trigger)}
            onToggleDetails={(_, trigger) => showDetail('对话详情', trigger)}
            onRetryThread={(origin) => log('retry-read', origin)}
            onOpenConversationActions={(_, trigger) => showDetail('更多对话操作', trigger)}
            onOpenDetail={(target, trigger) => {
              log('detail', target);
              showDetail(target.kind === 'preview-result' ? '预览成果' : '查看原始记录', trigger);
            }}
            onQuote={(origin, quote) => {
              updateDraft(origin, (old) => ({ quotes: [...old.quotes.filter((existing) => existing.source.messageId !== quote.source.messageId), quote] }));
              input.current?.focus();
            }}
            onCopy={(source, text) => log('copy', { source, text })}
            onToggleBookmark={toggleBookmark}
            {...branchProps}
            onSelectBranch={(origin, branch) => {
              log('switch-branch', { origin, branch });
              navigate(branch.id === 'main' ? 'case' : 'branch');
            }}
            onSelectVersion={(origin, version) => {
              log('version', { origin, version });
              setRevision(version);
              setSave(undefined);
            }}
            onBeginSaveResult={beginSave}
            onResultSaveChange={(id, choice) => setSave((value) => value?.intentId === id
              ? { ...value, ...choice, status: 'editing', message: undefined } : value)}
            onConfirmSaveResult={confirmSave}
            onCancelSaveResult={() => setSave(undefined)}
          />
        )}
      </main>
      {(detail || menu) && (
        <aside className="detail" aria-label="合成详情">
          <h2>{detail?.label ?? (menu === 'bot' ? '选择 Bot' : menu === 'space' ? '选择空间' : '选择模型')}</h2>
          {detail?.confirm && <button type="button" onClick={() => {
            detail.confirm?.(); setDetail(undefined); detail.trigger?.focus();
          }}>确认</button>}
          {menu === 'bot' && [researcher, engineer].map((item) => <button key={item.id} type="button" onClick={() =>
            navigate('new', item, space)}>{item.label} Bot</button>)}
          {menu === 'space' && [personal, project].map((item) => <button key={item.kind} type="button"
            onClick={() => { setSpace(item); setMenu(undefined); }}>{item.label}</button>)}
          {menu === 'model' && <button type="button" onClick={() => {
            setModel({ id: 'fixture-model', label: '合成模型' }); setMenu(undefined);
          }}>合成模型</button>}
          <button type="button" onClick={() => { setDetail(undefined); setMenu(undefined); detail?.trigger?.focus(); }}>关闭详情</button>
        </aside>
      )}
    </div>
  );
}

createRoot(document.getElementById('fixture')!).render(<Fixture />);
