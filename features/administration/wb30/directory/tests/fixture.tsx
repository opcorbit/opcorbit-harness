import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Blocks, ChevronDown, ChevronRight, Folder, House, LayoutGrid, MessageCircle, Orbit, PanelLeftClose,
  Pin, Plus, Search, Settings,
} from 'lucide-react';
import { BotDirectory } from '../index';
import type {
  BotDirectoryBot, BotDirectoryConfig, BotDirectoryCreateIntent, BotDirectoryCreateRequest, BotDirectoryDraft,
  BotDirectoryProps, BotDirectoryResult, BotDirectorySaveInput, BotDirectoryTemplate, BotDirectoryView,
} from '../index';
import './fixture.css';

const projectId = 'test-project';
const byosNotice = '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';
const seed: readonly BotDirectoryBot[] = [
  { botId: 'chief', name: '幕僚长', icon: 'sparkles', scopeLabel: '个人空间 · 3 个项目',
    responsibility: '梳理优先级，跟进决定与工作进度。', status: 'active' },
  { botId: 'research', name: '研究员', icon: 'book', scopeLabel: '个人空间 · 2 个项目',
    responsibility: '核查资料，比较证据，整理调研报告。', status: 'active' },
  { botId: 'pm', name: '产品经理', icon: 'panel', scopeLabel: '1 项工作进行中',
    responsibility: '梳理用户需求，编写方案和验收标准。', status: 'active' },
  { botId: 'eng', name: '工程师', icon: 'code', scopeLabel: 'OpcOrbit',
    responsibility: '分析代码变更，检查实现与测试结果。', status: 'active' },
  { botId: 'ops', name: '运营助理', icon: 'megaphone', scopeLabel: '个人空间 · 2 个项目',
    responsibility: '整理客户反馈，准备活动和运营素材。', status: 'active' },
  { botId: 'archive', name: '历史留档', responsibility: '', status: 'deactivated' },
  { botId: 'hidden', name: '授权外对象', responsibility: '', status: 'active', projectId: 'unauthorized' },
].map((item): BotDirectoryBot => {
  const bot = item as BotDirectoryBot;
  return {
    ...bot, projectId: bot.projectId ?? projectId, revision: 1, policyEpoch: 1,
    canChat: true, canEdit: true, canCopy: true, canPause: true, canResume: true,
  };
});

const templates: readonly BotDirectoryTemplate[] = [{
  id: 'test-template', revision: 4, name: '纪要助手', summary: '整理会议纪要与待办。',
  systemPrompt: '仅整理用户提供的资料。', outputFormat: '事项、负责人、日期', icon: 'book',
}];

type TestEvent = { action: string; payload?: unknown };
type TestControl = {
  audit: TestEvent[];
  configs: Record<string, Omit<BotDirectoryConfig, 'responsibility'>>;
  failNext?: 'failed' | 'forbidden' | 'duplicate_name' | 'bad_receipt';
  deferred?: boolean;
  release?: () => void;
  generationDelay?: boolean;
  releaseGeneration?: () => void;
  viewState?: (state: 'loading' | 'error' | 'forbidden' | 'empty' | 'ready') => void;
};
const control: TestControl = { audit: [], configs: JSON.parse(localStorage.getItem('configs') ?? '{}') };
Object.assign(window, { testControl: control });
const record = (action: string, payload?: unknown) => control.audit.push({ action, payload });

function Navigation({ openCreate, directory }: { openCreate: () => void; directory: () => void }) {
  return (
    <>
      <div className="fixture-rail" aria-hidden>
        <Orbit /><House /><MessageCircle className="fixture-rail-selected" /><Search /><Folder /><Blocks />
        <div className="fixture-rail-spacer" /><Settings /><span className="fixture-avatar">A</span>
      </div>
      <aside className="fixture-tree" aria-label="合成工作台导航">
        <div className="fixture-tree-title">对话 <PanelLeftClose size={16} /></div>
        <span className="fixture-new-chat"><Plus size={15} />新建对话</span>
        <div className="fixture-tree-heading">我的 Bot<button aria-label="导航新建 Bot" onClick={openCreate}><Plus size={16} /></button><span>···</span></div>
        {seed.slice(0, 4).map(({ botId, name }, index) => (
          <div className="fixture-navrow" key={botId}><span className="fixture-swatch" data-color={index}>{['✧', '◫', '◧', '‹/›'][index]}</span>{name}</div>
        ))}
        <button className="fixture-directory" onClick={directory}><LayoutGrid size={15} /> 查看全部 Bot <ChevronRight size={13} /></button>
        <div className="fixture-tree-heading">置顶对话<ChevronDown size={14} /></div>
        {['每周工作复盘', '产品战略讨论'].map((title) => <div className="fixture-navrow" key={title}><Pin size={15} />{title}</div>)}
        <div className="fixture-tree-heading">最近对话<ChevronDown size={14} /></div>
        <small>今天</small>
        <div className="fixture-navrow"><MessageCircle size={15} />首批试用方案</div>
        <div className="fixture-navrow"><MessageCircle size={15} />渠道调研报告<small>BuyCN</small></div>
        <small>昨天</small>
        <div className="fixture-navrow"><MessageCircle size={15} />供应商报价对比<small>BuyCN</small></div>
        <div className="fixture-navrow"><MessageCircle size={15} />首页交互评审<small>OpcOrbit</small></div>
      </aside>
    </>
  );
}

function App() {
  const [bots, setBots] = useState<readonly BotDirectoryBot[]>(() => JSON.parse(localStorage.getItem('bots') ?? 'null') ?? seed);
  const [view, setView] = useState<BotDirectoryView>(() => JSON.parse(sessionStorage.getItem('view') ?? 'null') ?? { tab: 'enabled', query: '' });
  const [request, setRequest] = useState<BotDirectoryCreateRequest | null>(null);
  const [route, setRoute] = useState('');
  const [catalogState, setCatalogState] = useState<'loading' | 'error' | 'forbidden' | 'empty' | 'ready'>('ready');
  const [scopeKey, setScopeKey] = useState(0);
  control.viewState = (state) => {
    setCatalogState(state);
    if (state === 'forbidden') {
      setScopeKey((key) => key + 1);
      setRequest(null);
    }
  };
  const params = new URLSearchParams(location.search);
  const visible = bots.filter((bot) => bot.projectId === projectId);
  if (params.has('f4')) {
    visible.push(
      {
        botId: 'active-offline',
        projectId,
        name: '离线活跃 Bot',
        responsibility: '负责离线回放与队列核查。',
        status: 'active',
        lifecycle: 'active',
        runtime: 'offline',
        capabilities: {
          canStart: false,
          canEdit: true,
          canPause: true,
          canResume: false,
          canCopy: true,
          unavailableReason: 'runtime_offline',
        },
        revision: 1,
        policyEpoch: 1,
      },
      {
        botId: 'active-blocked',
        projectId,
        name: '受阻活跃 Bot',
        responsibility: '已启用但运行态受阻，暂不可发起新对话。',
        status: 'active',
        lifecycle: 'active',
        runtime: 'blocked',
        capabilities: {
          canStart: false,
          canEdit: true,
          canPause: true,
          canResume: false,
          canCopy: true,
          unavailableReason: 'runtime_blocked',
        },
        revision: 1,
        policyEpoch: 1,
      },
      {
        botId: 'unknown-state',
        projectId,
        name: '待核状态 Bot',
        responsibility: '未知生命周期必须单独标待核且不可操作。',
        status: 'unknown',
        lifecycle: 'unknown',
        runtime: 'unknown',
        capabilities: {
          canStart: false,
          canEdit: false,
          canPause: false,
          canResume: false,
          canCopy: false,
          unavailableReason: 'lifecycle_unknown_pending_verification',
        },
        revision: 1,
        policyEpoch: 1,
      },
    );
  }
  if (params.has('byos')) {
    for (let index = 1; index <= 18; index += 1) {
      visible.push({
        botId: `extra-${index}`, projectId, name: `合成 Bot ${index}`,
        responsibility: '用于验证目录滚动范围。', status: 'active',
      });
    }
  }

  function openCreate(intent: BotDirectoryCreateIntent = { mode: 'description' }) {
    setRoute('');
    setRequest({ ...intent, id: crypto.randomUUID(), scope: { projectId } });
  }
  function publish(bot: BotDirectoryBot): BotDirectoryResult<BotDirectoryBot> {
    const next = [...bots.filter((item) => item.botId !== bot.botId), bot];
    localStorage.setItem('bots', JSON.stringify(next));
    localStorage.setItem('configs', JSON.stringify(control.configs));
    setBots(next);
    record('readback', bot);
    return { ok: true, value: bot };
  }
  async function save(input: BotDirectorySaveInput): Promise<BotDirectoryResult<BotDirectoryBot>> {
    record('save', input);
    if (control.deferred) await new Promise<void>((done) => { control.release = done; });
    const failure = control.failNext;
    delete control.failNext;
    if (failure === 'bad_receipt') return { ok: true, value: { ...visible[0]!, status: 'active' } };
    if (failure) return { ok: false, code: failure };
    const botId = crypto.randomUUID();
    control.configs[botId] = input.config;
    return publish({ botId, projectId: input.projectId, status: 'draft', revision: 1, name: input.config.name,
      responsibility: input.source === 'blank' ? input.config.responsibility : '已回读配置草稿', canCopy: true });
  }
  const props: BotDirectoryProps = {
    accessKey: String(scopeKey), access: params.has('readonly') ? 'read-only' : 'manage',
    availability: 'prototype', catalogNotice: '示例数据', view, createRequest: request,
    bots: catalogState === 'empty' ? { state: 'ready', items: [] } :
      catalogState === 'ready' ? { state: 'ready', items: visible } : { state: catalogState },
    templates: { state: 'ready', items: templates },
    onViewChange: (next) => { setView(next); sessionStorage.setItem('view', JSON.stringify(next)); },
    onRequestCreate: openCreate,
    onDismissCreate: (id) => setRequest((current) => current?.id === id ? null : current),
    onOpenBot: (input) => { record('overview', input); setRoute(`概览 · ${input.botId}`); },
    onOpenSettings: (input) => { record('settings', input); setRoute(`编辑 · ${input.botId}`); },
    onStartConversation: (input) => { record('chat', input); setRoute(`空会话 · ${input.botId}`); },
    onRetryBots: () => setCatalogState('ready'),
    drafting: {
      label: params.has('meter') ? '计量演练' : '本地草稿 · 无模型调用',
      billing: params.has('meter') ? { kind: 'metered', notice: '生成前请确认费用预估。' } : { kind: 'local' },
      onGenerate: async (input): Promise<BotDirectoryResult<BotDirectoryDraft>> => {
        const { signal, ...details } = input;
        record('generate', details);
        signal.addEventListener('abort', () => record('abort'));
        if (control.generationDelay) await new Promise<void>((done) => { control.releaseGeneration = done; });
        return { ok: true, value: {
          id: 'fixture-draft', config: { name: '纪要草稿', responsibility: '按需求整理纪要。',
            systemPrompt: input.description, outputFormat: '事项、负责人、日期' },
        } };
      },
    },
    onSave: save,
    onCopy: (input) => {
      record('copy', input);
      return publish({ botId: crypto.randomUUID(), projectId: input.targetProjectId, name: input.name,
        responsibility: '已回读复制草稿', status: 'draft', revision: 1, canChat: false });
    },
    onPause: (input) => {
      record('pause', input);
      return publish({ ...visible.find((bot) => bot.botId === input.botId)!, status: 'paused' });
    },
    onResume: (input) => {
      record('resume', input);
      return publish({ ...visible.find((bot) => bot.botId === input.botId)!, status: 'active' });
    },
  };

  return (
    <div className="fixture-shell" data-byos={params.has('byos') || undefined}>
      <Navigation openCreate={() => openCreate()} directory={() => setRoute('')} />
      <main>
        {route ? <><h1>{route}</h1><button onClick={() => setRoute('')}>返回目录</button></> : <BotDirectory {...props} />}
        {params.has('byos') && <footer className="fixture-byos" aria-label="BYOS 提示">{byosNotice}</footer>}
      </main>
    </div>
  );
}

const root = document.querySelector('#root');
if (root) createRoot(root).render(<App />);
