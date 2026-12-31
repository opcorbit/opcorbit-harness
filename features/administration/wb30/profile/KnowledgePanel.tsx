import { BookOpen, BookmarkCheck, FolderLock, History, Library, Lightbulb, Plus, UserRoundCheck } from 'lucide-react';
import { useState } from 'react';
import type { WriteControls } from './state';
import type { BotProfileProps, ProfileKnowledge, ProfileKnowledgeSource, ProfileMemory, ProfileReference } from './types';
import { Badge, Choices, HistoryList, Info, List, Modal, Row, sameScope, scopeName, Section, SubmitForm } from './ui';
import styles from './profile.module.css';

type Dialog =
  | { kind: 'memory' | 'withdraw'; id: string }
  | { kind: 'candidate'; selected: string; text: string }
  | { kind: 'link'; selected: string }
  | { kind: 'rules' };

const memoryStatuses = {
  candidate: { label: '待确认', tone: 'amber' },
  confirmed: { label: '已确认', tone: 'green' },
  withdrawn: { label: '已撤回', tone: 'muted' },
} as const;

function referenceKey(source: ProfileReference) {
  return JSON.stringify([source.scope, source.conversationId, source.messageId, source.revision]);
}

function sourceKey(source: Pick<ProfileKnowledgeSource, 'id' | 'scope'>) {
  return JSON.stringify([source.id, source.scope]);
}

function deduplicateSources(sources: readonly ProfileKnowledgeSource[]): readonly ProfileKnowledgeSource[] {
  const seen = new Set<string>();
  const unique: ProfileKnowledgeSource[] = [];
  for (const source of sources) {
    const key = sourceKey(source);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(source);
    }
  }
  return unique;
}

function memoryRowDetail(item: ProfileMemory, spaceText: string | undefined): string {
  const scopeText = spaceText ?? '当前空间';
  if (item.state === 'candidate') {
    return `来自「${item.source.title}」（${item.source.revision}） · 尚未生效 · 待确认仅在 ${scopeText} 使用`;
  }
  if (item.state === 'withdrawn') {
    return `来自「${item.source.title}」（${item.source.revision}） · 已撤回停用 · 来源审计保留`;
  }
  return `来自「${item.source.title}」（${item.source.revision}） · 仅在 ${scopeText} 生效`;
}

export function KnowledgePanel({ botId, data, host, write }: {
  botId: string; data: ProfileKnowledge; host: BotProfileProps; write: WriteControls;
}) {
  const [dialog, setDialog] = useState<Dialog>();
  const [confirmedScope, setConfirmedScope] = useState(false);
  const scopeLabel = (scope: Parameters<typeof scopeName>[1]) => scopeName(data.locations, scope);
  const available = deduplicateSources(data.sources.filter((source) => scopeLabel(source.scope) !== undefined));
  const linkable = deduplicateSources((data.linkableSources ?? []).filter((source) => scopeLabel(source.scope) !== undefined &&
    !available.some((linked) => linked.id === source.id && sameScope(linked.scope, source.scope))));
  const references = (data.references ?? []).filter((source) =>
    source.botId === botId && scopeLabel(source.scope) !== undefined);
  const memories = data.memories.filter((memory) => memory.source.botId === botId &&
    sameScope(memory.scope, memory.source.scope) && scopeLabel(memory.scope) !== undefined);
  const effectiveMemories = memories.filter((item) => item.state === 'confirmed');
  const pendingCount = memories.filter((item) => item.state === 'candidate').length;
  const withdrawnCount = memories.filter((item) => item.state === 'withdrawn').length;
  const memory = dialog?.kind === 'memory' || dialog?.kind === 'withdraw'
    ? memories.find((item) => item.memoryId === dialog.id) : undefined;
  const canLink = !host.readOnly && !!host.onLinkKnowledge;
  const canCreate = !host.readOnly && !!host.onCreateMemoryCandidate;
  const canConfirm = !host.readOnly && !!host.onConfirmMemory;
  const canWithdraw = !host.readOnly && !!host.onWithdrawMemory;

  function open(next: Dialog) {
    write.clear();
    setConfirmedScope(false);
    setDialog(next);
  }

  function close() {
    write.clear();
    setDialog(undefined);
  }

  function mutateMemory(item: ProfileMemory, action: 'confirm' | 'withdraw') {
    const callback = action === 'confirm' ? host.onConfirmMemory : host.onWithdrawMemory;
    if (!callback || host.readOnly) return;
    if (action === 'confirm' && (item.state !== 'candidate' || !confirmedScope)) return;
    if (action === 'withdraw' && item.state === 'withdrawn') return;
    write.run(() => callback({ botId, memoryId: item.memoryId, expectedRevision: item.revision, scope: item.scope }),
      () => setDialog(undefined));
  }

  const selectedReference = dialog?.kind === 'candidate'
    ? references.find((reference) => referenceKey(reference) === dialog.selected) : undefined;
  const linkedSource = dialog?.kind === 'link'
    ? linkable.find((source) => sourceKey(source) === dialog.selected) : undefined;

  return (
    <div className={styles.columns}>
      <div>
        <Section title="可用知识" action={canLink && <button className={styles.linkButton} disabled={linkable.length === 0}
          onClick={() => open({ kind: 'link', selected: '' })}><Plus size={16} />关联知识库</button>}>
          <List empty="暂无已关联知识">
            {available.length > 0 && available.map((source, index) => {
              const Icon = index === 0 ? Library : BookOpen;
              const spaceText = scopeLabel(source.scope);
              const detail = source.description
                ? `${source.description} · 所属空间：${spaceText} · 版本 ${source.revision}`
                : `所属空间：${spaceText} · 版本 ${source.revision}`;
              return <Row key={sourceKey(source)} icon={<Icon size={17} />}
                title={source.label} detail={detail} end={spaceText} />;
            })}
          </List>
          <p className={styles.helper}>关联知识库仅引用已获授权空间中的资料，不会扩展原知识库的访问权限。</p>
        </Section>
        <Section title="工作习惯" action={canCreate && references.length > 0 &&
          <button className={styles.linkButton} onClick={() => open({ kind: 'candidate', selected: '', text: '' })}>
            <Plus size={16} />从引用创建候选
          </button>}>
          <List empty="暂无工作习惯">
            {memories.length > 0 && memories.map((item) => {
              const status = memoryStatuses[item.state];
              return <Row key={item.memoryId} icon={<BookmarkCheck size={17} />} title={item.text}
                detail={memoryRowDetail(item, scopeLabel(item.scope))}
                end={<Badge tone={status.tone}>{status.label}</Badge>}
                onClick={() => open({ kind: 'memory', id: item.memoryId })} />;
            })}
          </List>
          {memories.length > 0 && effectiveMemories.length === 0 && withdrawnCount > 0 && pendingCount === 0 &&
            <p className={styles.helper} data-effective-count="0">当前有效工作习惯为空：已撤回的偏好已停用，原来源与版本审计永久保留。</p>}
          {memories.length > 0 && effectiveMemories.length === 0 && pendingCount > 0 &&
            <p className={styles.helper} data-effective-count="0">当前有效工作习惯为空：{pendingCount} 条待确认候选尚未生效，需明确确认适用范围后才进入后续上下文。</p>}
          {effectiveMemories.length > 0 &&
            <p className={styles.helper} data-effective-count={String(effectiveMemories.length)}>
              当前已生效 {effectiveMemories.length} 条
              {pendingCount > 0 ? ` · ${pendingCount} 条待确认（尚未生效）` : ''}
              {withdrawnCount > 0 ? ` · ${withdrawnCount} 条已撤回（保留来源）` : ''}
              ；各偏好仅在已确认范围与当前 Bot 内生效。
            </p>}
          <p className={styles.helper}>点击工作习惯可查看来源、适用范围和变更历史，确认启用或随时撤回。</p>
          {!host.readOnly && (!canCreate || !canConfirm || !canWithdraw) &&
            <p className={styles.helper}>部分接入 · 当前可查看工作习惯，部分变更操作尚未接入。</p>}
        </Section>
      </div>
      <div>
        <Section title="记忆设置">
          <List>
            <Row icon={<UserRoundCheck size={17} />} title="新增偏好" detail="先生成待确认候选，确认适用范围前不生效。" end="逐条确认"
              onClick={() => open({ kind: 'rules' })} />
            <Row icon={<FolderLock size={17} />} title="项目范围" detail="各项目与个人空间独立隔离，不跨项目与其他 Bot 共享。" end="严格隔离" />
            <Row icon={<History size={17} />} title="撤回与审计" detail="撤回后立即停用生效集合，来源与版本记录永久保留。" end="保留来源" />
          </List>
        </Section>
        <Info icon={<Lightbulb size={17} />} title="记住这条偏好">
          在回答的更多菜单里选「记住工作习惯」，再明确确认适用范围。确认前不会生效，撤回后立即停用并保留来源审计。
        </Info>
      </div>
      {dialog?.kind === 'rules' && <Modal title="记忆设置" onClose={close}>
        <p>工作习惯需先从可读引用创建待确认候选，确认前严格不生效。明确确认适用范围后，仅在当前 Bot 与该空间内生效；撤回后立即停用并永久保留来源与版本审计。</p>
      </Modal>}
      {dialog?.kind === 'memory' && memory && <Modal title="工作习惯" onClose={close} busy={write.busy}>
        <div className={styles.memoryDetail}>
          <p>{memory.text}</p>
          <Badge tone={memoryStatuses[memory.state].tone}>{memoryStatuses[memory.state].label}</Badge>
          <p>适用范围：{scopeLabel(memory.scope)} · 版本 {memory.revision}</p>
          <p>来源：{memory.source.title} · {memory.source.revision}</p>
          <p className={styles.helper}>来源记录：{memory.source.conversationId} / {memory.source.messageId}</p>
          {memory.state === 'candidate' &&
            <p className={styles.note}>尚未生效：待确认候选不会进入后续上下文或影响回答。勾选适用范围并确认后，才仅在 {scopeLabel(memory.scope)} 与当前 Bot 内生效。</p>}
          {memory.state === 'confirmed' &&
            <p className={styles.helper}>当前已生效：仅在 {scopeLabel(memory.scope)} 与当前 Bot 内生效，不向其他项目或其他 Bot 泄露。</p>}
          {memory.state === 'withdrawn' &&
            <p className={styles.note}>已撤回：当前有效偏好已停用归空，后续检索与上下文不再消费；原来源（{memory.source.title} · {memory.source.revision}）与变更审计永久保留。</p>}
          <blockquote>{memory.source.excerpt}</blockquote>
          {host.onOpenReference && <button className={styles.textButton} onClick={() => host.onOpenReference?.(memory.source)}>
            查看来源
          </button>}
          <h4>变更历史</h4>
          <HistoryList data={{ status: 'ready', value: memory.history }} />
          {canConfirm && memory.state === 'candidate' &&
            <label className={styles.check}><input type="checkbox" checked={confirmedScope} disabled={write.busy}
              onChange={(event) => setConfirmedScope(event.target.checked)} />仅在 {scopeLabel(memory.scope)} 使用</label>}
        </div>
        <WriteNotice write={write} />
        <div className={styles.actions}>
          {canWithdraw && memory.state !== 'withdrawn' && <button className={styles.button} disabled={write.busy}
            onClick={() => open({ kind: 'withdraw', id: memory.memoryId })}>撤回</button>}
          {canConfirm && memory.state === 'candidate' && <button className={styles.primary} disabled={!confirmedScope || write.busy}
            onClick={() => mutateMemory(memory, 'confirm')}>确认并启用</button>}
        </div>
      </Modal>}
      {dialog?.kind === 'withdraw' && memory && <Modal title="撤回这条工作习惯？" onClose={close} busy={write.busy}>
        <p>撤回后，{scopeLabel(memory.scope)} 的后续工作与上下文检索将立即停用这条偏好，同时永久保留来源「{memory.source.title}」（{memory.source.revision}）与变更审计。</p>
        <WriteNotice write={write} />
        <div className={styles.actions}>
          <button className={styles.button} disabled={write.busy} onClick={() => open({ kind: 'memory', id: memory.memoryId })}>取消</button>
          <button className={styles.primary} disabled={write.busy} onClick={() => mutateMemory(memory, 'withdraw')}>确认撤回</button>
        </div>
      </Modal>}
      {dialog?.kind === 'candidate' && <Modal title="从引用创建候选" onClose={close} busy={write.busy}>
        <SubmitForm submit={() => {
          if (!canCreate || !host.onCreateMemoryCandidate || !selectedReference || !dialog.text.trim()) return;
          const create = host.onCreateMemoryCandidate;
          const text = dialog.text.trim();
          write.run(() => create({ botId, source: selectedReference, text }), () => setDialog(undefined));
        }}>
          <fieldset className={styles.fieldset} disabled={write.busy}>
            <legend>选择来源</legend>
            <Choices options={references.map((source) => ({
              id: referenceKey(source), label: source.title,
              description: `${scopeLabel(source.scope)} · ${source.revision}`,
            }))} selected={dialog.selected} onChange={(selected) => setDialog({
              kind: 'candidate', selected, text: references.find((source) => referenceKey(source) === selected)?.excerpt ?? '',
            })} />
            {selectedReference && <label className={styles.memoryInput}>候选内容
              <textarea rows={3} value={dialog.text} onChange={(event) => setDialog({ ...dialog, text: event.target.value })} />
            </label>}
          </fieldset>
          <p className={styles.helper}>创建后进入「待确认」且尚未生效。明确确认适用范围后，才仅在当前 Bot 与该空间内生效。</p>
          <WriteNotice write={write} />
          <div className={styles.actions}>
            <button className={styles.primary} disabled={write.busy || !selectedReference || !dialog.text.trim()}>创建待确认候选</button>
          </div>
        </SubmitForm>
      </Modal>}
      {dialog?.kind === 'link' && <Modal title="关联知识库" onClose={close} busy={write.busy}>
        <SubmitForm submit={() => {
          if (!canLink || !host.onLinkKnowledge || !linkedSource) return;
          const link = host.onLinkKnowledge;
          write.run(() => link({ botId, knowledgeId: linkedSource.id, scope: linkedSource.scope,
            expectedRevision: linkedSource.revision }), () => setDialog(undefined));
        }}>
          <fieldset className={styles.fieldset} disabled={write.busy}>
            <legend>选择已获授权的知识库</legend>
            <Choices selected={dialog.selected} options={linkable.map((source) => ({
              id: sourceKey(source), label: source.label,
              description: `${scopeLabel(source.scope)} · 版本 ${source.revision}`,
            }))} onChange={(selected) => setDialog({ kind: 'link', selected })} />
          </fieldset>
          <p className={styles.helper}>仅可关联当前主体已具读取权的知识库；关联不会扩展原知识库的访问权限。</p>
          <WriteNotice write={write} />
          <div className={styles.actions}>
            <button className={styles.primary} disabled={write.busy || !linkedSource}>确认关联</button>
          </div>
        </SubmitForm>
      </Modal>}
    </div>
  );
}

function WriteNotice({ write }: { write: WriteControls }) {
  return write.message?.error ? <p role="alert" className={styles.error}>{write.message.text}</p> : null;
}
