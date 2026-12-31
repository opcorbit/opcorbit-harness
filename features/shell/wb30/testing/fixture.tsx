// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { mapHomeCounts, mapWorkspaceThreads, WorkbenchNav } from '../index';
import type {
  NavChatData, NavConversation, NavData, NavItem, NavSection, WorkbenchNavProps,
  WorkbenchNavSelection, WorkbenchNavTarget,
} from '../index';

const ready = <T,>(value: T): NavData<T> => ({ status: 'ready', value });
const conversation = (id: string, label: string, projectId?: string, description?: string): NavConversation => ({
  id, label, description,
  scope: { botId: 'b-research', projectId, conversationId: id },
});

const first = {
  ...conversation('c-trial', '首批试用方案'),
  scope: { botId: 'b-research', conversationId: 'c-trial', messageId: 'm-1', runId: 'r-1', revision: 3 },
};

const chat: NavChatData = {
  bots: ready([
    { id: 'b-chief', label: '幕僚长', icon: 'sparkles' },
    { id: 'b-research', label: '研究员', icon: 'book' },
    { id: 'b-product', label: '产品经理', icon: 'panel', unread: true },
    { id: 'b-engineer', label: '工程师', icon: 'code' },
  ]),
  pinned: ready([conversation('c-week', '每周工作复盘'), conversation('c-strategy', '产品战略讨论')]),
  recent: ready([
    { id: 'day-30', label: '今天', items: [first, conversation('c-channel', '渠道调研报告', 'p-buy', 'BuyCN')] },
    { id: 'day-29', label: '昨天', items: [
      conversation('c-quote', '供应商报价对比', 'p-buy', 'BuyCN'),
      conversation('c-review', '首页交互评审', 'p-orbit', 'OpcOrbit'),
    ] },
  ]),
};

const iconComparisonChat: NavChatData = {
  ...chat,
  bots: ready([
    { id: 'b-release', label: '发布专员', icon: 'megaphone' },
    { id: 'b-intake', label: '需求专员', icon: 'panel' },
  ]),
};

const search = {
  types: ready<readonly NavItem[]>([{ id: 'all', label: '全部' }, { id: 'thread', label: '对话' }]),
  filters: ready<readonly NavItem[]>([{ id: 'star', label: '只看收藏' }, { id: 'team', label: '团队范围', unavailable: '当前角色无权查看' }]),
  selectedTypeId: 'all',
  selectedFilterIds: [],
};

const projects: WorkbenchNavProps['projects'] = {
  groups: {
    pinned: ready([{ id: 'p-pin', label: '置顶测试项目' }]),
    mine: ready([{ id: 'p-own', label: 'A 项目' }]),
    shared: ready([{ id: 'p-shared', label: 'A 项目' }]),
  },
};

const apps: WorkbenchNavProps['apps'] = {
  pinned: ready([{ id: 'a-1', label: '测试应用' }]),
  categories: ready([{ id: 'cat-1', label: '团队协作' }]),
};

type Scenario = 'H01' | 'H02' | 'C01' | 'C02' | 'C03' | 'C04' | 'C05' | 'B06' | 'B07' |
  'B08' | 'B09' | 'B10' | 'B11' | 'B12' | 'C13';

interface FixtureConfig {
  readonly scene?: Scenario;
  readonly faults?: boolean;
  readonly ignore?: boolean;
  readonly theme?: WorkbenchNavProps['theme'];
  readonly compareBotIcons?: boolean;
}

type AppConfig = FixtureConfig & { key: number };

declare global {
  interface Window {
    navFixture: {
      render: (config: FixtureConfig) => void;
      targets: WorkbenchNavTarget[];
      retries: string[];
      shortcuts: number;
      mapHomeCounts: typeof mapHomeCounts;
      mapWorkspaceThreads: typeof mapWorkspaceThreads;
    };
  }
}

function Fixture({ scene = 'H01', faults, ignore, theme, compareBotIcons }: FixtureConfig) {
  const homeScene = scene.startsWith('H');
  const [activeSection, setSection] = useState<NavSection>(homeScene ? 'home' : 'chat');
  const [selection, setSelection] = useState<WorkbenchNavSelection>(
    homeScene ? { kind: 'home', page: 'overview' }
      : scene === 'C01' ? { kind: 'new-chat', botId: 'b-research' }
      : scene.startsWith('B') ? { kind: 'bots' }
      : { kind: 'conversation', scope: first.scope },
  );
  const [collapsed, setCollapsed] = useState(false);
  const [typeId, setType] = useState(search.selectedTypeId);
  const [filterIds, setFilters] = useState<readonly string[]>([]);
  const [creating, setCreating] = useState(scene === 'B07');
  const [decision, setDecision] = useState(scene === 'H02');

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (document.querySelector('dialog[open]')) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        window.navFixture.shortcuts += 1;
        setSection('search');
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  function onNavigate(target: WorkbenchNavTarget) {
    window.navFixture.targets.push(target);
    if (ignore) return;
    switch (target.kind) {
      case 'section':
        setSection(target.section);
        if (target.section === 'home') setSelection({ kind: 'home', page: 'overview' });
        break;
      case 'quick-record':
      case 'bot-menu':
      case 'conversation-menu':
        break;
      case 'create-bot':
        setCreating(true);
        break;
      case 'search-type':
        setType(target.typeId);
        break;
      case 'search-filter':
        setFilters((previous) => target.selected
          ? [...previous, target.filterId] : previous.filter((id) => id !== target.filterId));
        break;
      default:
        setSelection(target);
        setDecision(false);
    }
  }

  return (
    <>
      <div style={{ display: 'flex', height: '100dvh', minWidth: 0 }}>
        <WorkbenchNav activeSection={activeSection} selection={selection} collapsed={collapsed}
          theme={theme ?? 'light'} account={{ id: 'person-1', label: 'Albert', initials: 'A' }}
          home={faults ? {
            inbox: { status: 'error', message: '未读数读取失败' }, tasks: { status: 'loading' },
          } : mapHomeCounts(ready(6), ready(2))}
          chat={faults ? {
            bots: { status: 'error' }, pinned: ready([]), recent: { status: 'loading' },
          } : compareBotIcons ? iconComparisonChat : chat}
          search={{ ...search, selectedTypeId: typeId, selectedFilterIds: filterIds }}
          projects={projects} apps={apps}
          unavailable={faults ? { 'create-bot': '当前角色只读', 'quick-record': '当前角色只读' } : undefined}
          onNavigate={onNavigate} onCollapsedChange={setCollapsed}
          onRetry={(source) => window.navFixture.retries.push(source)} />
        <main aria-label="宿主测试区" style={{ flex: 1, minWidth: 0 }}>
          <button id="main-action" onClick={() => setDecision(!decision)}>宿主面板</button>
          {decision && <div role="region" aria-label="决定详情">宿主决定详情</div>}
          <textarea aria-label="宿主草稿" defaultValue="独立草稿" />
        </main>
      </div>
      {creating && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgb(40 49 73 / 24%)' }}>
          <section role="dialog" aria-modal="true" aria-label="新建 Bot 原型" style={{
            margin: '20vh auto', width: 'min(400px, 90vw)', padding: 20, background: 'white',
          }}>
            <button onClick={() => setCreating(false)}>取消新建</button>
          </section>
        </div>
      )}
    </>
  );
}

const container = document.getElementById('fixture');
if (!container) throw new Error('Missing fixture container');
const root = createRoot(container);
let key = 0;
window.navFixture = {
  render(config) {
    window.navFixture.targets.length = 0;
    window.navFixture.retries.length = 0;
    window.navFixture.shortcuts = 0;
    const props: AppConfig = { ...config, key: ++key };
    root.render(<Fixture {...props} />);
  },
  targets: [], retries: [], shortcuts: 0,
  mapHomeCounts, mapWorkspaceThreads,
};
