import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TurnDrawer } from '..';
import type {
  ContextRequest, EvidenceLocationRequest, EvidenceQuoteRequest, RetainedTaskDrafts, RunRef, RunStatus, RunUsage,
  StopRequestResult, TaskBatchRequest, TaskOutcome, TurnDetailTab, TurnDrawerProps,
} from '..';
import { context, evidence, plan, run, turn } from './data';

const records = {
  locations: [] as EvidenceLocationRequest[], quotes: [] as EvidenceQuoteRequest[],
  stopReadback: undefined as { status: RunStatus; usage: RunUsage } | undefined,
  stops: [] as RunRef[], reads: [] as RunRef[], inputs: [] as RunRef[],
  batches: [] as TaskBatchRequest[], drafts: [] as RetainedTaskDrafts[], applications: [] as ContextRequest[],
  sends: [] as ContextRequest[], closes: 0,
};
const created = new Map<string, string>();
let resolveStop: ((result: StopRequestResult) => void) | undefined;
let staged: ContextRequest | undefined;
let location: EvidenceLocationRequest | undefined;

const fixtureState = () => ({
  ...records, created: [...created.values()], staged, location,
});

declare global {
  interface Window {
    fixtureState: typeof fixtureState;
  }
}
window.fixtureState = fixtureState;

const params = new URLSearchParams(window.location.search);
if (params.get('theme')) document.documentElement.dataset.theme = params.get('theme') ?? '';

const contextBotNames: Readonly<Record<string, string>> = {
  'mixed-bot-name': 'Technical & Market Researcher',
  'english-bot-name': 'Researcher',
  'leading-ascii-bot-name': '4号研究员',
  'trailing-ascii-bot-name': '研究员4',
};

function App() {
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<TurnDrawerProps['mode']>();
  const [tab, setTab] = useState<TurnDetailTab>('evidence');
  const [variant, setVariant] = useState('normal');
  const [runRead, setRunRead] = useState('normal');
  const [runStatus, setRunStatus] = useState<RunStatus>(run.status);
  const [usage, setUsage] = useState<RunUsage>(run.usage);
  const [selectedEvidenceId, setEvidenceId] = useState<string>();
  const [focusQuote, setFocusQuote] = useState('');
  const [renderedLocation, setRenderedLocation] = useState('');
  const [batchMode, setBatchMode] = useState('partial');

  function openDrawer(mode: TurnDrawerProps['mode'], button: HTMLButtonElement) {
    opener.current = button;
    setTab(mode === 'run' ? 'run' : 'evidence');
    setOpen(mode);
  }

  async function submit(request: TaskBatchRequest): Promise<readonly TaskOutcome[]> {
    records.batches.push(request);
    if (batchMode === 'missing-receipt' && records.batches.length === 1) {
      const first = request.tasks[0];
      if (first) created.set(first.idempotencyKey, `synthetic-work-${first.id}`);
      throw new Error('offline fixture loses receipt');
    }
    return request.tasks.map((task) => {
      if (batchMode === 'partial' && records.batches.length === 1 && task.id === 'task-list') {
        return { taskId: task.id, state: 'failed', reason: '合成冲突' };
      }
      const workItemId = created.get(task.idempotencyKey) ?? `synthetic-work-${task.id}`;
      created.set(task.idempotencyKey, workItemId);
      return { taskId: task.id, state: 'created', workItemId };
    });
  }

  function props(): TurnDrawerProps | null {
    const common = {
      returnFocusRef: opener,
      onClose: () => { records.closes += 1; setOpen(undefined); },
      ...(variant === 'internal' ? { internalNotice: '内部自用模式（合成夹具）' } : {}),
    };
    if (open === 'plan') return {
      ...common, mode: 'plan',
      turn: variant === 'missing-target' ? { ...plan.turn, messageId: '' } : plan.turn,
      sourceLinkKey: variant === 'link-mismatch' ? 'link:reply-2:user-2' : 'link:reply-1:user-1',
      data: { state: 'ready', value: {
        ...plan,
        targetMessageId: plan.turn.messageId,
        sourceLinkKey: 'link:reply-1:user-1',
        capability: variant === 'prototype'
          ? { state: 'prototype', reason: '合成逐项回执，仅供演练。' } : plan.capability,
      } },
      onSubmitTasks: submit, onRetainDrafts: (drafts) => { records.drafts.push(drafts); },
    };
    if (open === 'context') return {
      ...common, mode: 'context',
      conversation: variant === 'missing-target' ? { ...context.conversation, conversationId: '' } : context.conversation,
      data: { state: 'ready', value: {
        ...context,
        identity: { ...context.identity, botName: contextBotNames[variant] ?? context.identity.botName },
        excludedLabel: variant === 'custom-excluded-label'
          ? '自定义范围：仅使用本项目附件。' : context.excludedLabel,
        attachmentCapability: variant === 'no-attachments'
          ? { state: 'unavailable', reason: '附件内容与文件选区未接入请求传输。' } : context.attachmentCapability,
        ...(variant === 'no-transfer' ? { noTransfer: true } : {}),
      } },
      onApplyContext: (request) => { records.applications.push(request); staged = request; },
    };
    if (open !== 'source' && open !== 'run') return null;
    const activeTurn = open === 'run' ? run.run : turn;
    return {
      ...common, mode: open,
      turn: variant === 'missing-target' ? { ...activeTurn, messageId: '' } : activeTurn,
      sourceLinkKey: variant === 'link-mismatch' ? 'link:reply-2:user-2' : 'link:reply-1:user-1',
      identity: { botName: '研究员', timeLabel: open === 'run' ? '09:14' : '09:13' },
      tab, onTabChange: setTab, selectedEvidenceId, runId: run.run.runId,
      evidence: variant === 'loading' ? { state: 'loading' }
        : variant === 'error' ? { state: 'error', reason: '合成来源读取失败' }
          : { state: 'ready', value: { ...evidence,
            targetMessageId: turn.messageId,
            sourceLinkKey: 'link:reply-1:user-1',
            turn: variant === 'other-turn' ? { ...turn, revision: 8 } : turn,
            items: variant === 'missing' ? evidence.items.map((item) => item.ordinal === 1
              ? { ...item, state: 'missing', reason: '找不到附件' } : item) : evidence.items } },
      run: runRead === 'error' ? { state: 'error', reason: '合成运行读取失败' }
        : { state: 'ready', value: { ...run, run: runRead === 'other-run' ? { ...run.run, runId: 'unrelated-run' } : run.run,
          status: runStatus, usage } },
      onLocateEvidence: (request) => {
        records.locations.push(request); location = request; setEvidenceId(request.evidenceId);
        setRenderedLocation(request.target.range.kind === 'rows'
          ? `${request.target.sheetId} ${request.target.range.from}–${request.target.range.to}` : request.target.range.a1);
      },
      onQuoteEvidence: (request) => { records.quotes.push(request); setFocusQuote(request.turn.messageId); },
      onRequestStop: (reference) => {
        records.stops.push(reference);
        return new Promise((resolve) => { resolveStop = resolve; });
      },
      onRefreshRun: (reference) => { records.reads.push(reference); setRunRead('normal'); },
      onOpenRunInput: (reference) => { records.inputs.push(reference); },
    };
  }

  const drawer = props();
  return <>
    <main>
      <h1>TURN 合成验收</h1>
      <label>验收情况<select onChange={(event) => setVariant(event.target.value)}>
        {['normal', 'missing', 'other-turn', 'missing-target', 'link-mismatch', 'no-transfer', 'loading', 'error', 'no-attachments', 'prototype', 'internal',
          ...Object.keys(contextBotNames), 'custom-excluded-label'].map((name) =>
          <option key={name}>{name}</option>)}
      </select></label>
      <label>模拟拆单回执<select onChange={(event) => setBatchMode(event.target.value)}>
        <option>partial</option><option>missing-receipt</option>
      </select></label>
      <label>模拟运行读取<select onChange={(event) => setRunRead(event.target.value)}>
        <option>normal</option><option>error</option><option>other-run</option>
      </select></label>
      <div>
        <button onClick={(event) => openDrawer('source', event.currentTarget)}>原消息的 2 处依据</button>
        <button onClick={(event) => openDrawer('run', event.currentTarget)}>查看进度</button>
        <button onClick={(event) => openDrawer('plan', event.currentTarget)}>打开拆单</button>
        <button onClick={(event) => openDrawer('context', event.currentTarget)}>打开上下文</button>
      </div>
      <div>
        <button onClick={() => resolveStop?.({ state: 'accepted', runId: run.run.runId })}>模拟停止受理</button>
        <button onClick={() => resolveStop?.({ state: 'rejected', reason: '合成拒绝' })}>模拟停止拒绝</button>
        <button onClick={() => setRunStatus({ state: 'waiting-input' })}>模拟等待补充</button>
        <button onClick={() => setRunStatus({ state: 'stopped', receipt: { receiptId: 'unrelated-receipt', runId: 'unrelated-run' } })}>模拟异轮回执</button>
        <button onClick={() => {
          const status = { state: 'stopped', receipt: { receiptId: 'synthetic-stop-01', runId: run.run.runId } } as const;
          const confirmedUsage = {
            state: 'confirmed', receiptId: 'synthetic-ledger-01', requestId: 'synthetic-request-01', inputTokens: 120, outputTokens: 0,
          } as const;
          records.stopReadback = { status, usage: confirmedUsage };
          setRunStatus(status);
          setUsage(confirmedUsage);
        }}>模拟收到本轮回执</button>
        <button onClick={() => { if (staged) records.sends.push(staged); }}>模拟发送下一轮</button>
      </div>
      <label>本地引用草稿<input value={focusQuote} readOnly /></label>
      <p aria-label="附件预览定位">{renderedLocation}</p>
    </main>
    {drawer && <TurnDrawer {...drawer} />}
  </>;
}

const node = document.getElementById('root');
if (node) createRoot(node).render(<App />);
