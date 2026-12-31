import { ChevronDown, ChevronRight, FileText, Folder, Pencil, Quote } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Body, CapabilityNote, Footer, LoadState, Paragraph } from './DrawerParts';
import { matchesExplicitTurnTarget, resolveExplicitTarget, turnKey, turnRef } from './scope';
import type { PlanRecord, TaskIntent, TaskOutcome, TaskPreview, TurnPlan } from './types';
import styles from './TurnDrawer.module.css';

const noCallbacks = {
  state: 'unavailable',
  reason: '宿主尚未接入逐项创建和保留草稿。当前可编辑预览。',
} as const;

type TaskResult = TaskOutcome | { readonly taskId: string; readonly state: 'unknown' };

export function TaskPlanPanel({ props, close, setBusy }: {
  readonly props: TurnPlan;
  readonly close: () => void;
  readonly setBusy: (busy: boolean) => void;
}) {
  const data = resolveExplicitTarget(
    props.turn,
    props.data,
    (record, target) => matchesExplicitTurnTarget(target, record.turn, {
      expectedSourceLinkKey: props.sourceLinkKey,
      actualSourceLinkKey: record.sourceLinkKey,
      actualTargetMessageId: record.targetMessageId,
    }),
  );
  if (data.state !== 'ready') return <Body><LoadState value={data} empty="暂无可拆分的任务。" /></Body>;
  const key = JSON.stringify([turnKey(props.turn), data.value.id, data.value.revision]);
  return <PlanEditor key={key} plan={data.value} props={props} close={close} setBusy={setBusy} />;
}

function PlanEditor({ plan, props, close, setBusy }: {
  readonly plan: PlanRecord;
  readonly props: TurnPlan;
  readonly close: () => void;
  readonly setBusy: (busy: boolean) => void;
}) {
  const prefix = useId();
  const editButton = useRef<HTMLButtonElement | null>(null);
  const inFlight = useRef(false);
  useEffect(() => () => { setBusy(false); }, [setBusy]);
  const [tasks, setTasks] = useState(plan.tasks);
  const [selected, setSelected] = useState(() => new Set(plan.initiallySelectedIds));
  const [projectId, setProjectId] = useState(plan.initialProjectId ?? '');
  const [editingId, setEditingId] = useState<string>();
  const [submitted, setSubmitted] = useState<readonly TaskIntent[]>();
  const [results, setResults] = useState<ReadonlyMap<string, TaskResult>>(() => new Map());
  const [busy, setPending] = useState(false);
  const [draftWarning, setDraftWarning] = useState(false);
  const project = plan.projects.find(({ id }) => projectId === id);
  const chosen = tasks.filter(({ id }) => selected.has(id));
  const drafts = tasks.filter(({ id }) => !selected.has(id));
  const remaining = submitted?.filter(({ id }) => results.get(id)?.state !== 'created');
  const submit = props.onSubmitTasks;
  const retain = props.onRetainDrafts;
  const capability = plan.capability.state !== 'unavailable' && (!submit || !retain) ? noCallbacks : plan.capability;
  const prototype = capability.state === 'prototype';
  const locked = !!submitted;
  const created = [...results.values()].filter(({ state }) => state === 'created').length;
  const invalid = chosen.some(({ title, ownerId }) => !title.trim()
    || (ownerId !== null && !project?.assignees.some(({ id }) => ownerId === id)));

  function updateTask(id: string, fields: Partial<TaskPreview>) {
    setTasks((current) => current.map((item) => item.id === id ? { ...item, ...fields } : item));
  }

  function selectTask(id: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function selectProject(id: string) {
    setProjectId(id);
    const next = plan.projects.find((item) => item.id === id);
    setTasks((current) => current.map((task) => task.ownerId && !next?.assignees.some(({ id }) => id === task.ownerId)
      ? { ...task, ownerId: null } : task));
  }

  function preserveDrafts(intent: typeof retain) {
    try {
      if (drafts.length) intent?.({
        turn: turnRef(plan.turn), planId: plan.id, planRevision: plan.revision,
        tasks: drafts.map(({ id, title, ownerId, dueDate, scheduleLabel, scope }) => ({ id, title, ownerId, dueDate, scheduleLabel, scope })),
      });
      setDraftWarning(false);
    } catch {
      setDraftWarning(true);
    }
  }

  async function createTasks() {
    if (!submit || !retain || capability.state === 'unavailable' || inFlight.current || !project || invalid) return;
    const intents = remaining ?? chosen.map(({ id, title, ownerId, dueDate, scope }) => ({
      id, title: title.trim(), ownerId, dueDate, scope: scope.trim(),
      idempotencyKey: JSON.stringify([turnKey(plan.turn), plan.id, plan.revision, project.id, id]),
    }));
    if (!intents.length) return;
    inFlight.current = true;
    setPending(true);
    setBusy(true);
    setEditingId(undefined);
    setSubmitted(submitted ?? intents);
    let outcomes: readonly TaskOutcome[] = [];
    try {
      outcomes = await submit({
        turn: turnRef(plan.turn), planId: plan.id, planRevision: plan.revision, projectId: project.id,
        tasks: intents, carryIds: plan.carry.map(({ id }) => id),
      });
    } catch {
      // Missing acknowledgments remain unknown. Retry with the original idempotency key.
    }
    const next = new Map(results);
    const receiptGroups = new Map<string, TaskOutcome[]>();
    const workItemCounts = new Map<string, number>();
    for (const outcome of outcomes) {
      if (!intents.some(({ id }) => id === outcome.taskId)) continue;
      const group = receiptGroups.get(outcome.taskId) ?? [];
      group.push(outcome);
      receiptGroups.set(outcome.taskId, group);
      if (outcome.state === 'created') {
        workItemCounts.set(outcome.workItemId, (workItemCounts.get(outcome.workItemId) ?? 0) + 1);
      }
    }
    const existingWorkIds = new Set([...results.values()].flatMap((outcome) =>
      outcome.state === 'created' ? [outcome.workItemId] : []));
    for (const { id } of intents) {
      const group = receiptGroups.get(id);
      const outcome = group?.length === 1 ? group[0] : undefined;
      const validReceipt = outcome?.state !== 'created'
        || outcome.receiptId === undefined
        || outcome.receiptId.trim().length > 0;
      const distinct = outcome?.state === 'created' && outcome.workItemId.trim() && validReceipt
        && workItemCounts.get(outcome.workItemId) === 1 && !existingWorkIds.has(outcome.workItemId);
      next.set(id, outcome && (outcome.state === 'failed' || distinct) ? outcome : { taskId: id, state: 'unknown' });
    }
    setResults(next);
    if (!created && [...next.values()].some(({ state }) => state === 'created')) preserveDrafts(retain);
    setPending(false);
    setBusy(false);
    inFlight.current = false;
  }

  const count = remaining?.length ?? chosen.length;
  return (
    <>
      <Body>
        <Paragraph tone="muted" className={styles.reference}><Quote size={15} aria-hidden />引用「{plan.artifactTitle}」{plan.artifactRevisionLabel}</Paragraph>
        <CapabilityNote capability={capability} />
        <section className={styles.section}>
          <h3><label htmlFor={`${prefix}-project`}>保存到项目</label></h3>
          <div className={styles.selectRow}>
            <Folder size={16} aria-hidden />
            <select id={`${prefix}-project`} value={project?.id ?? ''} disabled={locked}
              onChange={(event) => selectProject(event.target.value)}>
              <option value="" disabled>请选择项目</option>
              {plan.projects.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            </select>
            <ChevronDown size={15} aria-hidden />
          </div>
        </section>
        <section className={styles.section}>
          <h3>选择要创建的任务</h3>
          <Paragraph tone="copy">可以调整负责人、范围和截止时间。</Paragraph>
          {tasks.length === 0 && <Paragraph tone="muted" className={styles.caption}>暂无任务预览。</Paragraph>}
          <ul className={styles.cards}>
            {tasks.map((task) => {
              const result = results.get(task.id);
              const owner = project?.assignees.find(({ id }) => id === task.ownerId)?.label;
              const summary = [owner, task.scheduleLabel ?? task.dueDate].filter(Boolean).join(' · ');
              const open = editingId === task.id;
              const editorId = `${prefix}-editor-${task.id}`;
              return <li key={task.id} className={styles.card}>
                <div className={styles.optionRow}>
                  <label className={styles.optionTitle}>
                    <input type="checkbox" checked={selected.has(task.id)} disabled={locked}
                      onChange={(event) => selectTask(task.id, event.target.checked)} />
                    <strong>{task.title || '未填写任务名称'}</strong>
                  </label>
                  <button type="button" className={styles.iconButton} aria-label={`编辑${task.title || '任务'}`}
                    aria-expanded={open} aria-controls={editorId} disabled={locked}
                    onClick={(event) => { editButton.current = event.currentTarget; setEditingId(open ? undefined : task.id); }}>
                    <Pencil size={14} aria-hidden />
                  </button>
                </div>
                <Paragraph tone="muted" className={styles.optionDetail}>
                  {summary || (selected.has(task.id) ? '待安排' : '暂存为草稿 · 待确认')}
                </Paragraph>
                {result && <Paragraph tone={result.state === 'created' ? 'muted' : 'warning'}
                  className={result.state === 'created' ? styles.optionDetail : styles.warning}>
                  {result.state === 'created'
                    ? `${prototype ? '模拟工作项' : '已创建'} · ${result.workItemId}${result.receiptId ? ` · 回执 ${result.receiptId}` : ''}`
                    : result.state === 'failed'
                      ? `创建失败 · ${result.reason}${result.attemptCount ? `（第 ${result.attemptCount} 次尝试）` : ''}`
                      : '结果待核 · 尚未收到有效回执'}
                </Paragraph>}
                {open && <div className={styles.editor} id={editorId}>
                  <label>任务名称<input type="text" value={task.title} onChange={(event) => updateTask(task.id, { title: event.target.value })} /></label>
                  <label><span id={`${editorId}-owner`}>负责人</span><select aria-labelledby={`${editorId}-owner`} value={task.ownerId ?? ''} onChange={(event) => updateTask(task.id, { ownerId: event.target.value || null })}>
                    <option value="">暂不指定</option>
                    {project?.assignees.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                  </select></label>
                  <label>截止日期<input type="date" value={task.dueDate ?? ''}
                    onChange={(event) => updateTask(task.id, { dueDate: event.target.value || null, scheduleLabel: undefined })} /></label>
                  <label>任务范围<textarea rows={2} value={task.scope}
                    onChange={(event) => updateTask(task.id, { scope: event.target.value })} /></label>
                  <button type="button" className={styles.secondary}
                    onClick={() => { setEditingId(undefined); editButton.current?.focus(); }}>完成编辑</button>
                </div>}
              </li>;
            })}
          </ul>
        </section>
        <section className={styles.section}>
          <h3>带入项目的内容</h3>
          {plan.carry.length ? plan.carry.map((item) => (
            <details className={styles.carry} key={item.id}>
              <summary><FileText size={16} aria-hidden /><span>{item.label}</span><ChevronRight size={15} aria-hidden /></summary>
              <p>{item.preview}</p>
            </details>
          )) : <Paragraph tone="muted" className={styles.caption}>没有额外内容会带入项目。</Paragraph>}
          <Paragraph tone="muted" className={styles.caption}>原始附件和个人对话保留在原处。</Paragraph>
        </section>
      </Body>
      <Footer>
        {invalid && <Paragraph tone="warning" role="alert" className={styles.warning}>请检查勾选任务的名称和项目负责人。</Paragraph>}
        {draftWarning && <Paragraph tone="warning" role="alert" className={styles.warning}>
          草稿尚未保留。 <button type="button" className={styles.secondary} onClick={() => preserveDrafts(retain)}>重新保留草稿</button>
        </Paragraph>}
        <p role="status">{busy ? '正在等待逐项回执…' : locked
          ? `${prototype ? '模拟创建' : '已创建'} ${created} 项任务。${count ? ` ${count} 项待核或可重试。` : ''}${created && drafts.length && !draftWarning ? ` ${drafts.length} 项留在对话草稿。` : ''}`
          : `勾选的 ${count} 项${prototype ? '用于演练创建' : '将进入项目任务列表'}，暂不启动 Bot。${drafts.length ? `其余 ${drafts.length} 项留在本对话的草稿中。` : ''}`}</p>
        <div className={styles.footerActions}>
          <button type="button" className={styles.secondary} disabled={busy} onClick={close}>{locked ? '关闭' : '取消'}</button>
          {(!locked || count > 0) && <button type="button" className={styles.primary}
            disabled={!count || busy || invalid || !project || capability.state === 'unavailable'}
            onClick={() => void createTasks()}>
            {locked ? `重试 ${count} 项` : `${prototype ? '模拟创建' : '创建'} ${count} 项任务`}
          </button>}
        </div>
      </Footer>
    </>
  );
}
