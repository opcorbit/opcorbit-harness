import { createRoot } from 'react-dom/client';
import { useState, type ReactNode } from 'react';
import { BookOpen, Briefcase, ChevronDown, ChevronRight, CodeXml, Folder, Home, LayoutGrid, MessageCircle, PanelLeftClose, Pin, Plus, Search, Settings, Sparkles } from 'lucide-react';
import { BotProfile, mapProfileCatalog } from '../index';
import type {
  BotProfileProps, BotProfileTab, ProfileAccess, ProfileBot, ProfileKnowledge, ProfileLeaveGuard, ProfileLocation,
  ProfileMemory, ProfileModel, ProfileOverview, ProfileRead, ProfileReference, ProfileRevision, ProfileRole, ProfileScope, ProfileUsageRequest,
} from '../index';

const personal = { kind: 'personal' } as const;
const orbit = { kind: 'project', projectId: 'orbit' } as const;
const buy = { kind: 'project', projectId: 'buy' } as const;
const hidden = { kind: 'project', projectId: 'ungranted' } as const;
const locations: readonly ProfileLocation[] = [
  { scope: personal, label: '个人空间', description: '仅本人可使用。' },
  { scope: orbit, label: 'OpcOrbit', description: '遵循项目授权范围。' },
  { scope: buy, label: 'BuyCN', description: '遵循项目授权范围。' },
];
const researcher: ProfileBot = { botId: 'research', name: '研究员', description: '核查资料，比较证据，整理调研报告。', status: 'enabled' };
const alternate: ProfileBot = { botId: 'alternate', name: '产品经理', description: '整理产品需求。', status: 'enabled' };
const ready = <T,>(value: T): ProfileRead<T> => ({ status: 'ready', value });
const date = '12 月 30 日 09:15';
const change = (revision: string, label: string): ProfileRevision => ({ revision, label, date });
const buyChannel = { botId: 'research', conversationId: 'research-report', scope: buy, title: '渠道调研报告', description: 'BuyCN · 2 处新资料', updatedLabel: '今天' };
const conversations = [
  { botId: 'research', conversationId: 'trial-plan', scope: personal, title: '首批试用方案', description: '个人空间 · 建议稿 v1', updatedLabel: '09:15' },
  buyChannel,
  { botId: 'research', conversationId: 'compare-prices', scope: buy, title: '供应商报价对比', description: 'BuyCN', updatedLabel: '昨天' },
  { botId: 'alternate', conversationId: 'alt-chat', scope: orbit, title: '产品经理私有材料' },
  { botId: 'research', conversationId: 'hidden-chat', scope: hidden, title: '无权限项目对话' },
];
const overview: ProfileOverview = {
  conversations, locations,
  suggestions: [
    { id: 'check', title: '核查一份资料', text: '请核查这份资料的证据。', icon: 'source' },
    { id: 'compare', title: '对比两种方案', text: '请对比两种方案。', icon: 'compare' },
    { id: 'draft', title: '拟一份调研提纲', text: '请拟一份调研提纲。', icon: 'checklist' },
  ],
  work: [{ ...buyChannel, title: '首批试用建议', description: '已生成草稿 · 等待你查看', workItemId: 'trial-work', revision: 1, messageId: 'work-message' }],
  defaultModel: '自动选择 · 团队 API', knowledge: '调研方法库、产品术语表', permissions: '允许读取所选材料，禁止对外发送',
};
const role: ProfileRole = {
  revision: 'v1',
  value: { name: researcher.name, description: researcher.description, instructions: '先给出简短结论，再解释依据。引用材料时标明文件和位置，方便我回到原文。\n\n区分事实、判断和缺少的信息。遇到证据冲突时列出差异，有关键缺口时先向我确认。' },
  history: ready([change('v1', '初始角色')]),
  trial: {
    disclosure: '仅使用本次试聊材料。本地合成演练，费用 ¥0。',
    example: { input: '有两位同事，每人最多支持三家。首轮能接待多少家？',
      reply: '首轮最多接待 6 家。\n计算依据为 2 人 × 每人 3 家。\n\n还需确认两位同事当周是否都能参与。' },
  },
};
const firstRequest: ProfileUsageRequest = {
  botId: 'research',
  requestId: 'req-1', conversationId: 'conversation-1', runId: 'run-1',
  model: '合成旧模型', modelRevision: '模型-v1', connection: '团队 API', meteringOwner: '团队账户',
  inputTokens: 32500, outputTokens: 9300,
  cost: { kind: 'verified', amountMinor: 320, currency: 'CNY' },
};
const requests: readonly ProfileUsageRequest[] = Array.from({ length: 24 }, (_, index): ProfileUsageRequest => index === 0 ? firstRequest : ({
  ...firstRequest,
  requestId: `req-${index + 1}`,
  conversationId: `conversation-${(index % 8) + 1}`,
  runId: `run-${index + 1}`,
  inputTokens: null, outputTokens: null,
  cost: index < 22 ? { kind: 'verified', amountMinor: 0, currency: 'CNY' } : { kind: 'pending' },
}));
const model: ProfileModel = {
  revision: 'model-v1',
  value: { modelId: 'auto', connectionId: 'team', meteringOwnerId: 'team-owner', budgetId: 'team', unavailablePolicyId: 'ask' },
  connections: [
    { id: 'team', label: '团队 API', description: '在团队额度内计量。',
      models: [{ id: 'auto', label: '自动选择' }, { id: 'manual', label: '指定团队模型' }],
      meteringOwners: [{ id: 'team-owner', label: '团队账户' }] },
    { id: 'sandbox', label: '本地原型', description: '仅演练，额度和费用均为合成数据。',
      models: [{ id: 'sandbox-model', label: '合成模型' }], meteringOwners: [{ id: 'sandbox-owner', label: '演练账户' }] },
  ],
  budgets: [{ id: 'team', label: '按团队设置' }, { id: 'small', label: '单轮低预算' }],
  unavailablePolicies: [{ id: 'ask', label: '询问我' }, { id: 'stop', label: '停止此轮' }],
  usage: ready({ periodLabel: '近 7 天用量', requests: [...requests, firstRequest, { ...firstRequest, botId: 'alternate', requestId: 'other' }] }),
};
const access: ProfileAccess = {
  revision: 'access-v1',
  skills: [
    { id: 'verify', label: '资料核查', description: '核对选定资料，附上出处。', editable: true, enabled: true },
    { id: 'compare', label: '方案对比', description: '整理差异、风险和待确认项。', editable: true, enabled: true },
  ],
  tools: [
    { id: 'attachment', label: '读取附件', description: '只读取当前会话中选择的材料。', permission: 'allow', allowedChoices: ['allow', 'confirm', 'deny'] },
    { id: 'web', label: '联网查证', description: '使用获准的搜索工具。', permission: 'confirm', allowedChoices: ['allow', 'confirm', 'deny'] },
    { id: 'write', label: '写入项目文件', description: '仅限已加入的项目。', permission: 'confirm', allowedChoices: ['confirm', 'deny'] },
    { id: 'send', label: '对外发送', description: '包括邮件和邀请。', permission: 'deny', allowedChoices: ['deny'] },
  ],
  locations, history: ready([change('access-v1', '初始权限')]),
};
function reference(botId: string, scope: ProfileScope, conversationId: string, title: string, excerpt: string): ProfileReference {
  return { botId, scope, conversationId, title, excerpt, messageId: `message-${conversationId}`, revision: 'source-v1' };
}
const channel = reference('research', buy, 'research-report', '渠道调研报告', '先讲结论，再给依据');
const price = reference('research', buy, 'compare-prices', '供应商报价对比', '对比方案时增加适用条件');
const fresh = reference('research', orbit, 'review', '首页交互评审', '标明页面范围');
const foreign = reference('alternate', buy, 'other-thread', '其他 Bot 的引用', '他人的偏好');
const inaccessible = reference('research', hidden, 'hidden-thread', '无权限引用', '敏感合成材料');
const memory = (memoryId: string, source: ProfileReference, state: ProfileMemory['state']): ProfileMemory =>
  ({ memoryId, source, state, revision: 'memory-v1', scope: source.scope, text: source.excerpt, history: [change('memory-v1', '创建记录')] });
const knowledge: ProfileKnowledge = {
  locations,
  sources: [
    { id: 'method', label: '调研方法库', description: '只使用获准的资料和已确认版本。', scope: personal, revision: 'kb-v1' },
    { id: 'terms', label: '产品术语表', description: '在对应项目中使用。', scope: orbit, revision: 'kb-v1' },
  ],
  linkableSources: [
    { id: 'manual', label: '合成项目手册', scope: orbit, revision: 'kb-v1' },
    { id: 'private', label: '未授权知识库', scope: hidden, revision: 'kb-v1' },
  ],
  references: [fresh, foreign, inaccessible],
  memories: [memory('habit-1', channel, 'confirmed'), memory('habit-2', price, 'candidate'),
    memory('other-bot', foreign, 'confirmed'), memory('hidden-project', inaccessible, 'confirmed')],
};

type Control = 'normal' | 'conflict' | 'deny' | 'throw' | 'hold' | 'loading' | 'error' | 'readonly' | 'disabled'
  | 'unavailable' | 'prefixed' | 'no-location';
type Avatar = Pick<ProfileBot, 'icon' | 'tone'>;
const control = {
  mode: 'normal' as Control,
  events: [] as Array<{ name: string; payload: unknown }>,
  selectedTab: 'overview' as BotProfileTab,
  navigate: (_tab: BotProfileTab) => {},
  setMode: (_mode: Control) => {},
  setAvatar: (_avatar: Avatar) => {},
  forceBot: () => {},
  switchBot: () => {},
  release: () => {},
};
Object.assign(window, { profileFixture: control });

let guard: ProfileLeaveGuard | undefined;
function subscribe(next: ProfileLeaveGuard) {
  guard = next;
  return () => { if (guard === next) guard = undefined; };
}
function event(name: string, payload: unknown) {
  control.events.push({ name, payload });
}
function pause() {
  return new Promise<void>((resolve) => { control.release = resolve; });
}

function Fixture() {
  const [bot, setBot] = useState(researcher);
  const [avatar, setAvatar] = useState<Avatar>({});
  const [tab, navigate] = useState<BotProfileTab>('overview');
  const [mode, setMode] = useState<Control>('normal');
  const [savedRole, setRole] = useState(role);
  const [savedModel, setModel] = useState(model);
  const [savedAccess, setAccess] = useState(access);
  const [savedKnowledge, setKnowledge] = useState(knowledge);
  const [destination, setDestination] = useState('');

  function switchBot() {
    setBot((current) => current.botId === researcher.botId ? alternate : researcher);
  }

  control.navigate = navigate;
  control.setMode = setMode;
  control.setAvatar = setAvatar;
  control.mode = mode;
  control.selectedTab = tab;
  control.forceBot = switchBot;
  control.switchBot = () => guard?.(switchBot);

  const result = { status: 'failed', message: '模拟回读失败' } as const;
  const unavailable = mode === 'unavailable';
  const prefixed = mode === 'prefixed';
  const props: BotProfileProps = {
    bot: ready(mapProfileCatalog({ id: bot.botId, name: bot.name }, {
      ...avatar, description: bot.description, status: mode === 'disabled' ? 'disabled' : bot.status,
    })),
    tab, mode: 'prototype', contextId: 'fixture', readOnly: mode === 'readonly', onTabChange: navigate, registerLeaveGuard: subscribe,
    role: unavailable ? { status: 'unavailable', message: '部分接入 · 读取已公开角色，保存尚未接通。' }
      : ready(bot.botId === researcher.botId ? savedRole : { ...role, revision: 'alt-v1', value: { ...role.value, name: alternate.name, description: alternate.description, instructions: '整理需求。' } }),
    overview: mode === 'loading' ? { status: 'loading' } : mode === 'error' ? { status: 'error', message: '模拟读取失败' }
      : prefixed ? { status: 'unavailable', message: '部分接入 · 部分接入 · 概览仍待接通。' }
      : ready(bot.botId === researcher.botId ? overview : { ...overview, conversations: [], work: [], suggestions: [] }),
    model: unavailable ? { status: 'unavailable', message: '尚无逐请求台账。' } : ready(savedModel),
    access: unavailable ? { status: 'unavailable', message: '部分接入 · 部分接入 · 当前仅有授权概要。' } : ready(savedAccess),
    knowledge: unavailable ? undefined : ready(savedKnowledge),
    limitations: unavailable ? {
      role: '部分接入 · 读取已公开角色，保存尚未接通。',
      model: '当前仅可查看连接说明。',
    } : prefixed ? { role: '  部分接入 · 部分接入 · 试聊仍待接通。' } : undefined,
    onRetry: (payload) => { event('retry', payload); setMode('normal'); },
    onBack: () => setDestination('全部 Bot'),
    onNewConversation: (payload) => {
      event('new', payload);
      event('new-defaults', { roleRevision: savedRole.revision, modelRevision: savedModel.revision, model: savedModel.value });
      setDestination('空白对话');
    },
    onOpenConversation: (payload) => {
      event('open', payload);
      setDestination(payload.scope.kind === 'personal' ? '个人对话' : `项目 ${payload.scope.projectId} 对话`);
    },
    onFillComposer: (payload) => { event('fill', payload); setDestination(payload.text); },
    onOpenWork: (payload) => event('work', payload),
    onOpenLocation: mode === 'no-location' ? undefined : (payload) => {
      event('location', payload);
      setDestination(payload.scope.kind === 'project' ? `项目 ${payload.scope.projectId} 位置` : '个人空间位置');
    },
    onTrial: prefixed ? undefined : async ({ signal, ...payload }) => {
      event('trial', payload);
      if (mode === 'hold') await pause();
      if (signal.aborted) { event('trial-aborted', payload.botId); return result; }
      if (mode === 'throw') throw new Error('模拟隔离服务失败');
      return { status: 'completed', reply: '隔离回复：只使用当前草稿。' };
    },
    onSaveRole: async (payload) => {
      event('role', payload);
      if (mode === 'hold') await pause();
      if (mode === 'throw') throw new Error('模拟保存失败');
      if (mode === 'conflict' || payload.expectedRevision !== savedRole.revision) {
        return { status: 'conflict', currentRevision: 'v9' };
      }
      const revision = 'v2';
      setRole({ ...savedRole, revision, value: payload.draft, history: ready([change(revision, '修改工作指令')]) });
      setBot((current) => current.botId === payload.botId
        ? { ...current, name: payload.draft.name, description: payload.draft.description } : current);
      event('role-readback', { revision });
      return { status: 'saved', revision };
    },
    onSaveModel: async (payload) => {
      event('model', payload);
      if (mode === 'throw') return result;
      if (payload.expectedRevision !== savedModel.revision) return { status: 'conflict' };
      const revision = 'model-v2';
      setModel({ ...savedModel, revision, value: payload.draft });
      event('model-readback', { revision });
      return { status: 'saved', revision };
    },
    onSaveAccess: async (payload) => {
      event('access', payload);
      if (mode === 'deny') return { status: 'denied', message: '模拟服务端拒绝：授权不足。' };
      if (payload.expectedRevision !== savedAccess.revision) return { status: 'conflict' };
      const revision = 'access-v2';
      setAccess({
        ...savedAccess, revision,
        skills: savedAccess.skills.map((skill) => ({
          ...skill, enabled: payload.draft.skills.find((entry) => entry.skillId === skill.id)?.enabled ?? skill.enabled,
        })),
        tools: savedAccess.tools.map((tool) => ({
          ...tool, permission: payload.draft.tools.find((entry) => entry.toolId === tool.id)?.permission ?? tool.permission,
        })),
        history: ready([change(revision, '更新工具权限')]),
      });
      event('access-readback', { revision });
      return { status: 'saved', revision };
    },
    onOpenReference: (payload) => event('reference', payload),
    onCreateMemoryCandidate: async (payload) => {
      event('candidate', payload);
      if (mode === 'deny') return { status: 'denied', message: '模拟服务端拒绝：范围无授权。' };
      const item = { ...memory('fresh-memory', payload.source, 'candidate'), text: payload.text };
      setKnowledge({ ...savedKnowledge, memories: [...savedKnowledge.memories, item] });
      event('memory-readback', { state: item.state, scope: item.scope });
      return { status: 'saved', revision: item.revision };
    },
    onConfirmMemory: async (payload) => {
      event('confirm', payload);
      const revision = 'memory-v2';
      setKnowledge({ ...savedKnowledge, memories: savedKnowledge.memories.map((item) => item.memoryId === payload.memoryId
        ? { ...item, revision, state: 'confirmed', history: [change(revision, '确认使用'), ...item.history] } : item) });
      event('memory-readback', { state: 'confirmed', scope: payload.scope });
      return { status: 'saved', revision };
    },
    onWithdrawMemory: async (payload) => {
      event('withdraw', payload);
      const revision = 'memory-v3';
      setKnowledge({ ...savedKnowledge, memories: savedKnowledge.memories.map((item) => item.memoryId === payload.memoryId
        ? { ...item, revision, state: 'withdrawn', history: [change(revision, '撤回偏好'), ...item.history] } : item) });
      event('memory-readback', { state: 'withdrawn', scope: payload.scope });
      return { status: 'saved', revision };
    },
    onLinkKnowledge: async (payload) => {
      event('link', payload);
      const source = savedKnowledge.linkableSources?.find((item) => item.id === payload.knowledgeId);
      if (!source) return result;
      setKnowledge({ ...savedKnowledge, sources: [...savedKnowledge.sources, source] });
      return { status: 'saved', revision: source.revision };
    },
  };
  return (
    <div className="fixture">
      <aside className="rail" aria-hidden="true">
        <BookOpen size={24} /><Home /><MessageCircle /><Search /><Folder /><LayoutGrid />
        <div className="bottom"><Settings /><b>A</b></div>
      </aside>
      <aside className="tree" aria-label="合成导航">
        <div className="tree-title">对话 <PanelLeftClose size={15} /></div>
        <div className="tree-new"><Plus size={15} /> 新建对话</div>
        <div className="tree-heading">我的 Bot <span>＋ ···</span></div>
        <TreeRow name="幕僚长" icon={<Sparkles />} />
        <TreeRow name="研究员" icon={<BookOpen />} />
        <TreeRow name="产品经理" icon={<Briefcase />} />
        <TreeRow name="工程师" icon={<CodeXml />} />
        <div className="tree-active"><LayoutGrid size={15} /> 查看全部 Bot <ChevronRight size={14} /></div>
        <div className="tree-heading spaced">置顶对话 <ChevronDown size={14} /></div>
        <TreeRow name="每周工作复盘" icon={<Pin />} />
        <TreeRow name="产品战略讨论" icon={<Pin />} />
        <div className="tree-heading spaced">最近对话 <ChevronDown size={14} /></div>
        <small>今天</small>
        <TreeRow name="首批试用方案" /><TreeRow name="渠道调研报告" label="BuyCN" />
        <small>昨天</small>
        <TreeRow name="供应商报价对比" label="BuyCN" /><TreeRow name="首页交互评审" label="OpcOrbit" />
      </aside>
      <main>
        <div className="fixture-profile"><BotProfile {...props} /></div>
        {destination && <output aria-label="宿主路由或草稿">{destination}</output>}
        <footer className="fixture-byos" role="contentinfo" aria-label="BYOS 内部自用提示">
          内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）
        </footer>
      </main>
    </div>
  );
}

function TreeRow({ name, label, icon = <MessageCircle /> }: { name: string; label?: string; icon?: ReactNode }) {
  return <div className="tree-row">{icon}<span>{name}</span>{label && <small>{label}</small>}</div>;
}

const root = document.getElementById('app');
if (!root) throw new Error('Missing fixture mount');
createRoot(root).render(<Fixture />);
