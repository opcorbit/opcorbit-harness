import { OpcOrbitLoader, OpcOrbitMark } from '../../../../src/ui/harness/OpcOrbitBrand';
import { ArrowUpRight, Circle, CircleCheck, CircleX, Square } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { KeyboardEvent } from 'react';
import { Body, Footer, Identity, LoadState, Paragraph } from './DrawerParts';
import { attachmentRef, hasExplicitTurnTarget, matchesExplicitTurnTarget, resolveExplicitTarget, turnKey, turnRef } from './scope';
import type { RunRecord, RunRef, RunStatus, TurnDetails, TurnDetailTab } from './types';
import styles from './TurnDrawer.module.css';

const tabs: readonly { id: TurnDetailTab; label: string }[] = [
  { id: 'evidence', label: '回答依据' },
  { id: 'run', label: '执行记录' },
  { id: 'usage', label: '模型与用量' },
];

export function TurnDetailsPanel({ props, tab, id }: {
  readonly props: TurnDetails;
  readonly tab: TurnDetailTab;
  readonly id: string;
}) {
  const tabRefs = useRef(new Map<TurnDetailTab, HTMLButtonElement>());
  function moveTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const movement = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    const next = tabs[event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
      : movement ? (index + movement + tabs.length) % tabs.length : -1];
    if (!next) return;
    event.preventDefault();
    tabRefs.current.get(next.id)?.focus();
    props.onTabChange(next.id);
  }

  const runTab = tab === 'usage' ? 'usage' : 'run';
  const inactiveRunTab = runTab === 'usage' ? 'run' : 'usage';

  return (
    <>
      <div role="tablist" aria-label="本轮详情" className={styles.tabs}>
        {tabs.map(({ id: name, label }, index) => (
          <button type="button" key={name} role="tab"
            ref={(node) => { if (node) tabRefs.current.set(name, node); else tabRefs.current.delete(name); }}
            id={`${id}-tab-${name}`} aria-controls={`${id}-pane-${name}`}
            aria-selected={name === tab} tabIndex={name === tab ? 0 : -1}
            onKeyDown={(event) => moveTab(event, index)} onClick={() => props.onTabChange(name)}>
            {label}
          </button>
        ))}
      </div>
      <div id={`${id}-pane-evidence`} role="tabpanel" aria-labelledby={`${id}-tab-evidence`}
        hidden={tab !== 'evidence'} tabIndex={tab === 'evidence' ? 0 : -1} className={styles.tabPanel}>
        {tab === 'evidence' && <EvidencePanel props={props} />}
      </div>
      <div id={`${id}-pane-${runTab}`} role="tabpanel" aria-labelledby={`${id}-tab-${runTab}`}
        hidden={tab === 'evidence'} tabIndex={tab === 'evidence' ? -1 : 0} className={styles.tabPanel}>
        <RunPanel key={JSON.stringify([turnKey(props.turn), props.runId])}
          props={props} visible={tab !== 'evidence'} usageOnly={runTab === 'usage'} />
      </div>
      <div id={`${id}-pane-${inactiveRunTab}`} role="tabpanel" aria-labelledby={`${id}-tab-${inactiveRunTab}`} hidden />
    </>
  );
}

function EvidencePanel({ props }: { readonly props: TurnDetails }) {
  const evidence = resolveExplicitTarget(
    props.turn,
    props.evidence,
    (record, target) => matchesExplicitTurnTarget(target, record.turn, {
      expectedSourceLinkKey: props.sourceLinkKey,
      actualSourceLinkKey: record.sourceLinkKey,
      actualTargetMessageId: record.targetMessageId,
    }),
  );
  if (evidence.state !== 'ready') return (
    <Body><Identity identity={props.identity} /><LoadState value={evidence} empty="本轮暂无可查的回答依据。" /></Body>
  );
  const { answerComplete, items, judgment, gaps } = evidence.value;
  const readableIds = items.flatMap(({ state, id }) => state === 'readable' ? [id] : []);
  const quote = props.onQuoteEvidence;
  const locate = props.onLocateEvidence;
  return (
    <>
      <Body>
        <Identity identity={props.identity}>
          {answerComplete && <span className={styles.badge} data-tone="success">已完成</span>}
        </Identity>
        <section className={styles.section}>
          <h3>可以核对的事实</h3>
          {items.length === 0 && <Paragraph tone="muted" className={styles.muted}>本轮暂无可查的文件依据。</Paragraph>}
          <ol className={styles.cards}>
            {items.map((item) => (
              <li key={item.id} className={styles.card} data-selected={props.selectedEvidenceId === item.id}>
                {item.state === 'readable' && locate ? (
                  <button type="button" className={styles.sourceButton}
                    aria-label={`定位依据 ${item.ordinal}，${item.name}，${item.locationLabel}`}
                    onClick={() => locate({ turn: turnRef(props.turn), evidenceId: item.id, target: attachmentRef(item.target) })}>
                    <span className={styles.sourceTitle}>
                      <span className={styles.ordinal}>{item.ordinal}</span>{item.name}
                    </span>
                    <ArrowUpRight size={14} aria-hidden />
                  </button>
                ) : <div className={styles.sourceTitle}><span className={styles.ordinal}>{item.ordinal}</span>{item.name}</div>}
                {item.state === 'readable' ? <>
                  <Paragraph tone="copy" className={styles.cardText}>{item.fact}</Paragraph>
                  <Paragraph tone="muted" className={styles.caption}>{item.locationLabel}{!locate && ' · 部分接入，尚不能定位'}</Paragraph>
                </> : <Paragraph tone="warning" className={styles.warning}>
                  {item.state === 'missing' ? '文件缺失' : '文件不可读'} · {item.reason}
                </Paragraph>}
              </li>
            ))}
          </ol>
        </section>
        {judgment && readableIds.length === items.length && <section className={styles.section}>
          <h3>{props.identity.botName}的建议</h3>
          <Paragraph tone="copy" className={styles.soft}>{judgment}</Paragraph>
        </section>}
        {gaps && <section className={styles.section}><h3>还缺什么信息</h3><Paragraph tone="copy">{gaps}</Paragraph></section>}
      </Body>
      <Footer>
        <p>{quote ? '追问时将引用这条回答，发送前可以修改。' : '部分接入 · 输入框尚未接入引用。'}</p>
        <button type="button" className={styles.primary} disabled={!quote || readableIds.length === 0}
          onClick={() => quote?.({ turn: turnRef(props.turn), evidenceIds: readableIds })}>追问依据</button>
      </Footer>
    </>
  );
}

const runLabels: Record<RunStatus['state'], string> = {
  running: '进行中', 'waiting-input': '等待补充', stopping: '停止中', completed: '已完成',
  failed: '执行失败', 'stop-failed': '停止待核', stopped: '已停止',
};

const stepIcons = { done: CircleCheck, pending: Circle, failed: CircleX };
const stepLabels = { done: '已完成', running: '进行中', pending: '等待', failed: '失败' };

function formatElapsed(elapsedMs: number | undefined) {
  if (elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs < 0) return undefined;
  const seconds = Math.floor(elapsedMs / 1000);
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

const motionQuery = '(prefers-reduced-motion: reduce)';

function subscribeMotion(notify: () => void) {
  const media = window.matchMedia?.(motionQuery);
  media?.addEventListener?.('change', notify);
  return () => media?.removeEventListener?.('change', notify);
}

function RunBrandSlot({ active, visible }: { active: boolean; visible: boolean }) {
  const reduce = useSyncExternalStore(subscribeMotion,
    () => window.matchMedia?.(motionQuery).matches ?? true, () => true);
  const [retain, setRetain] = useState(active);
  useLayoutEffect(() => {
    if (active) setRetain(true);
    else if (reduce || !visible) setRetain(false);
  }, [active, reduce, visible]);

  const exiting = !active && retain && !reduce && visible;
  return (
    <span className="e4RunSlot">
      {!active && <OpcOrbitMark key="rest" size={18} className={exiting ? 'e4Settle' : undefined} />}
      {(active || exiting) && (
        <span key="orbit" aria-hidden="true" className={exiting ? 'e4Orbit e4Exit' : 'e4Orbit'}
          onAnimationEnd={(event) => {
            if (exiting && event.target === event.currentTarget && event.animationName === 'e4RunOut') {
              setRetain(false);
            }
          }}>
          <OpcOrbitLoader size={18} decorative />
        </span>
      )}
    </span>
  );
}

function RunPanel({ props, usageOnly, visible }: {
  readonly visible: boolean;
  readonly props: TurnDetails;
  readonly usageOnly: boolean;
}) {
  const hasTarget = hasExplicitTurnTarget(props.turn);
  const runRef: RunRef | undefined = hasTarget && props.runId?.trim()
    ? { ...turnRef(props.turn), runId: props.runId }
    : undefined;
  const run = resolveExplicitTarget(
    props.turn,
    props.run,
    (record, target) => !!runRef && record.run.runId === runRef.runId
      && matchesExplicitTurnTarget(target, record.run),
  );
  if (run.state !== 'ready' || !runRef) {
    return <Body>
      <Identity identity={props.identity} />
      <LoadState value={run.state === 'ready' ? { state: 'empty' } : run} empty="本轮暂无执行记录。"
        action={hasTarget && runRef && props.onRefreshRun && (
          <button type="button" className={styles.secondary} onClick={() => props.onRefreshRun?.(runRef)}>
            重新读取本轮
          </button>
        )} />
    </Body>;
  }
  return <RunRecordPanel props={props} run={run.value} runRef={runRef} usageOnly={usageOnly} visible={visible} />;
}

function RunRecordPanel({ props, run, runRef, usageOnly, visible }: {
  readonly visible: boolean;
  readonly props: TurnDetails;
  readonly run: RunRecord;
  readonly runRef: RunRef;
  readonly usageOnly: boolean;
}) {
  const [stopProgress, setStopProgress] = useState<'submitting' | 'accepted' | 'idle'>('idle');
  const [stopError, setStopError] = useState<string>();
  const inFlight = useRef(false);
  const runState = run.status.state;
  useEffect(() => {
    if (runState === 'stop-failed' || runState === 'completed' || runState === 'failed' || runState === 'stopped') {
      setStopProgress('idle');
    }
  }, [runState]);

  const unconfirmedStop = run.status.state === 'stopped'
    && (run.status.receipt.runId !== runRef.runId || !run.status.receipt.receiptId.trim());
  const state = unconfirmedStop ? 'stopping' : runState;
  const actionable = state === 'running' || state === 'waiting-input' || state === 'stop-failed';
  const pending = state === 'stopping' || (actionable && stopProgress !== 'idle');
  const active = visible && state === 'running' && !pending;
  // WebKit can under-size the icon's flex basis and split even a short bot name.
  // Keep longer names and multi-part labels wrappable so the badge stays in view.
  const { botName, timeLabel, spaceLabel } = props.identity;
  const shortNameOnly = !timeLabel && !spaceLabel && botName.length <= 8;
  const elapsed = formatElapsed(run.elapsedMs);
  const stop = props.onRequestStop;

  async function requestStop() {
    if (!stop || !run.canStop || !actionable || pending || inFlight.current) return;
    inFlight.current = true;
    setStopProgress('submitting');
    setStopError(undefined);
    try {
      const result = await stop(runRef);
      if (result.state === 'accepted' && result.runId === runRef.runId) {
        setStopProgress('accepted');
      } else {
        setStopProgress('idle');
        setStopError(result.state === 'rejected' ? result.reason : '停止回执与本轮不匹配。');
      }
    } catch {
      setStopProgress('idle');
      setStopError('暂未取得停止回执，请重新读取本轮后再试。');
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <>
      <Body>
        <div className={shortNameOnly ? 'cut' : undefined}>
          <Identity identity={props.identity}>
            <span className={styles.headerActions}>
              <RunBrandSlot active={active} visible={visible} />
              <span className={styles.badge} role="status"
                data-tone={state === 'completed' || state === 'stopped' ? 'success' : 'active'}>
                {pending ? '停止中' : runLabels[state]}{elapsed && ` · ${elapsed}`}
              </span>
            </span>
          </Identity>
        </div>
        {!usageOnly && <section className={styles.section}>
          <h3>{run.title}</h3>
          <Paragraph tone="muted" className={styles.caption}>{run.scopeLabel}</Paragraph>
          {run.steps.length ? <ol className={styles.steps}>
            {run.steps.map((step) => {
              const Icon = step.status === 'running' ? Circle : stepIcons[step.status];
              return <li key={step.id} data-step={step.status}>
                {active && step.status === 'running'
                  ? <OpcOrbitLoader size={16} decorative className="e4Step" />
                  : <Icon size={17} aria-hidden />}
                <div>
                  <strong><span className={styles.srOnly}>{stepLabels[step.status]} · </span>{step.title}</strong>
                  {step.detail && <Paragraph tone="muted" className={styles.caption}>{step.detail}</Paragraph>}
                </div>
              </li>;
            })}
          </ol> : <Paragraph tone="muted" className={styles.muted}>暂无步骤记录。</Paragraph>}
          {(run.status.state === 'failed' || run.status.state === 'stop-failed') && (
            <Paragraph tone="warning" role="alert" className={styles.warning}>{run.status.reason}</Paragraph>
          )}
          {state === 'waiting-input' && !pending && props.onOpenRunInput && (
            <button type="button" className={styles.secondary}
              onClick={() => props.onOpenRunInput?.(runRef)}>返回输入框补充</button>
          )}
          {(state === 'failed' || state === 'stop-failed' || pending) && props.onRefreshRun && (
            <button type="button" className={styles.secondary}
              onClick={() => props.onRefreshRun?.(runRef)}>重新读取本轮</button>
          )}
        </section>}
        <section className={styles.section}>
          <h3>{usageOnly ? '本轮模型与用量' : '本轮使用'}</h3>
          <dl className={`${styles.soft} ${styles.metrics}`}>
            <div><dt>连接</dt><dd>{run.connectionLabel ?? '待回执核对'}</dd></div>
            <div><dt>模型</dt><dd>{run.modelLabel ?? '待回执核对'}</dd></div>
            {usageOnly && <>
              <div><dt>用量</dt><dd>{run.usage.state === 'confirmed' ? '已核对' : run.usage.reason}</dd></div>
              {run.usage.state === 'confirmed' && <>
                <div><dt>请求编号</dt><dd>{run.usage.requestId}</dd></div>
                <div><dt>计量回执</dt><dd>{run.usage.receiptId}</dd></div>
                <div><dt>输入 token</dt><dd>{run.usage.inputTokens ?? '暂无记录'}</dd></div>
                <div><dt>输出 token</dt><dd>{run.usage.outputTokens ?? '暂无记录'}</dd></div>
                <div><dt>费用</dt><dd>{run.usage.charge
                  ? `${run.usage.charge.amountLabel} ${run.usage.charge.currency}` : '费用待核'}</dd></div>
              </>}
            </>}
          </dl>
        </section>
        {!usageOnly && run.continuityNote && <section className={styles.section}>
          <h3>可以离开本页</h3><Paragraph tone="copy">{run.continuityNote}</Paragraph>
        </section>}
      </Body>
      {!usageOnly && (actionable || pending || state === 'stopped') && <Footer>
        {stopError && actionable && <Paragraph tone="warning" className={styles.warning} role="alert">{stopError}</Paragraph>}
        {state === 'stopped' ? (
          <p>停止回执 · {run.status.state === 'stopped' && run.status.receipt.receiptId}</p>
        ) : <>
          <p>{pending ? '正在等待本轮的停止回执。'
            : run.canStop && stop ? '停止后保留已有记录，已产生的用量仍会计入。'
              : run.stopUnavailableReason ?? '部分接入 · 当前无法请求停止本轮。'}</p>
          <button type="button" className={styles.secondary} disabled={!actionable || pending || !run.canStop || !stop}
            onClick={() => void requestStop()}><Square size={14} aria-hidden />{pending ? '停止中' : '停止本轮'}</button>
        </>}
      </Footer>}
    </>
  );
}
