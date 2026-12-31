'use client';
import { Component, useState, useEffect, useRef, lazy, Suspense, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw, X, ArrowRight, CalendarPlus } from 'lucide-react';
import { journeys, getStory, type ActiveFlow, type Story, type Flow } from './workflows';
const Tools = lazy(() => import('./StoryTools'));
class ModuleBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <p role="alert">模块加载失败。请返回重试，未提交的更改可能未保存。</p>
    ) : (
      this.props.children
    );
  }
}
const simulations: Record<string, string[][]> = {
  'US-041': [
    ['待复核', '待复核'],
    ['等待手机判断', '可核查 3 份依据'],
    ['保留当前进度', '已锁定 · 需验证'],
  ],
  'US-042': [
    ['对话第 12 轮', '尚未接续'],
    ['第 12 轮 · 已接续', '第 12 轮 · 阅读中'],
    ['回复附于第 12 轮', '当前焦点未变化'],
  ],
  'US-043': [
    ['正在补证', '等候交接'],
    ['只读 · 交给手机', '待补证 · 可编辑'],
    ['待补证 · 可编辑', '只读 · 已交回'],
  ],
  'US-044': [
    ['v1 · 待确认', 'v1 · 待确认'],
    ['v2 · 已确认', 'v2 · 禁止重复提交'],
    ['v2 · 需修订', 'v2 · 已退回'],
  ],
  'US-069': [
    ['A · 本轮 0 次', '已选 B · 待同步'],
    ['B · 历史仍用 A', 'B · 同步完成'],
    ['B · 共 1 次', 'B · 已去重'],
  ],
  'US-102': [
    ['v1 · 待改派', 'v1 · 待取消'],
    ['改派失败 · 已取消', 'v2 · 已取消'],
    ['v2 · 已改派', '版本过期 · 需核对'],
  ],
  'US-107': [
    ['主机已休眠', '等待主机'],
    ['休眠 · 不接受操作', '09:15 快照 · 非实时'],
    ['已唤醒 · 查询原操作', '等待回执 · 不重发'],
  ],
};
function DevicePair({ id, phone, history }: { id: string; phone: boolean; history: number[] }) {
  const locking = ['US-044', 'US-102'].includes(id);
  const step = locking ? history[0] : history.at(-1);
  const state = simulations[id]?.[step === undefined ? 0 : step + 1];
  return (
    <div className="sd-devices">
      {['Mac', 'iPhone'].map((label, i) => (
        <div key={label} aria-current={phone === !!i}>
          <small>{label}</small>
          <b>{state?.[i]}</b>
        </div>
      ))}
      {locking && history.length > 1 && <small>已有有效决定。后续请求被拦截，重置后可试另一顺序。</small>}
    </div>
  );
}
function Rehearsal({ story, source }: { story: Story; source: string }) {
  const [choice, choose] = useState<number>();
  const [history, record] = useState<number[]>([]);
  const [draft, setDraft] = useState(source || story.sample);
  const [inputs, setInputs] = useState({ mac: '', phone: '' });
  const [phone, setPhone] = useState(false);
  const [saved, save] = useState('');
  const device = story.status === 'prototype';
  const alternate = () => {
    setPhone((p) => !p);
  };
  const reset = () => {
    choose(undefined);
    record([]);
    setDraft(source || story.sample);
    setPhone(false);
    setInputs({ mac: '', phone: '' });
    save('');
  };
  return (
    <section className="sd-proto" aria-label="交互原型">
      <div className="sd-between">
        <b>交互原型</b>
        <button onClick={reset} className="sd-quiet">
          <RotateCcw size={14} />
          重置
        </button>
      </div>
      <p>仅模拟当前情境，不调用外部工具，也不改动工作记录。</p>
      {device && (
        <div className="sd-buttons">
          {['Mac', 'iPhone'].map((label, i) => (
            <button
              key={label}
              aria-pressed={phone === !!i}
              onClick={() => {
                if (phone !== !!i) alternate();
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <div className={'sd-object ' + (phone ? 'phone' : '')}>
        <label>
          {device ? (phone ? 'iPhone' : 'Mac') + ' · 当前事项' : '演练对象'}
          <input
            value={draft}
            maxLength={180}
            onChange={(e) => {
              setDraft(e.target.value);
              record([]);
              choose(undefined);
              save('');
            }}
          />
        </label>
        {device && (
          <label>
            仅本端的未发输入
            <input
              value={phone ? inputs.phone : inputs.mac}
              onChange={(e) => setInputs({ ...inputs, [phone ? 'phone' : 'mac']: e.target.value })}
              placeholder="切换设备时不带走输入"
            />
          </label>
        )}
        <div className="sd-buttons">
          {story.choices.map((c, i) => (
            <button
              data-step={i}
              key={i}
              disabled={!draft.trim()}
              aria-pressed={choice === i}
              onClick={() => {
                choose(i);
                record((h) => (h.length < 25 ? [...h, i] : [h[0]!, ...h.slice(-23), i]));
                save(draft);
              }}
            >
              {c.label}
            </button>
          ))}
        </div>
        {device && <DevicePair id={story.id} phone={phone} history={history} />}
        <div className="sd-result" role="status">
          {choice === undefined ? (
            '选择一种操作，查看结果与限制。'
          ) : (
            <>
              <small>模拟结果 · {saved}</small>
              <strong>
                {
                  story.choices[(['US-044', 'US-102'].includes(story.id) ? history[0] : choice) ?? choice]
                    ?.result
                }
              </strong>
            </>
          )}
        </div>
      </div>
      {!!history.length && (
        <div className="sd-between sd-log">
          <span>{history.map((i) => story.choices[i]?.label).join(' → ')}</span>
          <button
            className="sd-quiet"
            onClick={() => {
              choose(history.at(-2));
              record(history.slice(0, -1));
            }}
          >
            撤销上一步
          </button>
        </div>
      )}
    </section>
  );
}

export type Launch = (flow: Flow, step?: number, context?: ActiveFlow['context']) => void;
const nextAction: Partial<Record<Flow, [Flow, string]>> = {
  opportunity: ['delivery', '准备交付'],
  delivery: ['track', '安排跟进'],
  team: ['handoff', '交接工作'],
  handoff: ['migration', '评估迁移'],
  engineering: ['delivery', '审阅交付物'],
  costs: ['billing', '对账'],
  manage: ['model', '选择模型'],
  research: ['reuse', '整理知识'],
  model: ['turn', '核对执行'],
  turn: ['costs', '查看费用'],
  inbox: ['schedule', '设置提醒'],
  plan: ['team', '查看分工'],
  brief: ['inbox', '处理待办'],
  capture: ['schedule', '添加提醒'],
};
export function Workflow({
  active,
  change,
  close,
  plan,
}: {
  active: ActiveFlow;
  change: (next: ActiveFlow) => void;
  close: () => void;
  plan: () => void;
}) {
  const { flow, step, context } = active;
  const journey = journeys[flow];
  const [label, ...ids] = journey.steps[step]!;
  const story = getStory(ids[0]!);
  // Multiple steps on the same editor should focus its controls without discarding its unsaved changes.
  const editorKey = ['assistant', 'usage', 'evidence', 'delivery', 'create'].includes(story.tool)
    ? story.tool
    : story.id;
  const samples = ids.map(getStory).filter((s) => s.status === 'partial');
  const [preview, setPreview] = useState<string>();
  const selected = samples.find((s) => s.id === preview);
  const next = nextAction[flow];
  const ref = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  function move(flow: Flow, step = 0) {
    setPreview(undefined);
    change({ flow, step, context });
    body.current?.scrollTo(0, 0);
  }
  useEffect(() => {
    ref.current
      ?.querySelector<HTMLElement>('[aria-current="step"]')
      ?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [flow, step]);
  const source = context.text?.slice(0, 180) || context.label;
  return createPortal(
    <dialog
      className="story-window"
      aria-label={journey.title}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="sw-title">
        <div>
          <small title={context.label}>{context.label}</small>
          <b>{journey.title}</b>
        </div>
        <button onClick={close} aria-label="关闭工作区">
          <X size={18} />
        </button>
      </div>
      {journey.steps.length > 1 && (
        <nav className="flow-tabs" aria-label={journey.title + '操作'}>
          {journey.steps.map(([name, n], i) => (
            <button key={name} aria-current={i === step ? 'step' : undefined} onClick={() => move(flow, i)}>
              {name}
              {getStory(n!).status === 'prototype' && <em>原型</em>}
            </button>
          ))}
        </nav>
      )}
      <div className="sw-body" ref={body}>
        {story.status === 'prototype' ? (
          <Rehearsal key={story.id} story={story} source={source} />
        ) : (
          <>
            {!!samples.length && (
              <div className="flow-limit">
                <span>部分接入</span>
                <span>
                  {selected?.boundary ??
                    (samples.length === 1
                      ? samples[0]!.boundary
                      : '已接本机面板，未开放的步骤可以单独模拟。')}
                </span>
                {samples.length === 1 ? (
                  <button
                    aria-expanded={!!selected}
                    onClick={() => setPreview(selected ? undefined : samples[0]!.id)}
                  >
                    {selected ? '返回操作' : '试用原型'}
                  </button>
                ) : (
                  <select
                    aria-label="模拟其他情况"
                    value={selected?.id ?? ''}
                    onChange={(e) => setPreview(e.target.value)}
                  >
                    <option value="">实际操作</option>
                    {samples.map((s) => (
                      <option key={s.id} value={s.id}>
                        原型 · {s.title}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
            {selected && <Rehearsal key={selected.id} story={selected} source={source} />}
            <div key="active-editor" hidden={!!selected}>
              <ModuleBoundary key={editorKey}>
                <Suspense fallback={<p>正在读取{label}…</p>}>
                  <Tools
                    onOpportunity={(detail) => move('opportunity', detail ? 1 : 0)}
                    story={story}
                    context={context}
                    startNext={() => move('track')}
                  />
                </Suspense>
              </ModuleBoundary>
            </div>
          </>
        )}
      </div>
      <div className="flow-footer">
        <button onClick={close}>返回工作台</button>
        <button onClick={plan}>
          <CalendarPlus size={15} />
          安排到今日
        </button>
        {next && (
          <button className="flow-next" onClick={() => move(next[0])}>
            {next[1]}
            <ArrowRight size={15} />
          </button>
        )}
      </div>
    </dialog>,
    document.body,
  );
}
