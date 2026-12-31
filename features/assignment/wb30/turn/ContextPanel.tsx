import { Pencil } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { Body, CapabilityNote, Footer, Identity, LoadState, Paragraph } from './DrawerParts';
import { attachmentRef, conversationKey, conversationRef, resolveExplicitConversationTarget } from './scope';
import type { ContextItem, ContextRecord, ContextRequest, ContextSelection, TurnContext } from './types';
import styles from './TurnDrawer.module.css';

export function ContextPanel({ props, close }: { readonly props: TurnContext; readonly close: () => void }) {
  const data = resolveExplicitConversationTarget(
    props.conversation,
    props.data,
    (record, target) => conversationKey(record.conversation) === conversationKey(target),
  );
  if (data.state !== 'ready') return <Body><LoadState value={data} empty="本对话暂无可选的上下文。" /></Body>;
  const key = JSON.stringify([conversationKey(props.conversation), data.value.revision]);
  return <ContextEditor key={key} record={data.value} props={props} close={close} />;
}

function itemLimit(item: ContextItem, record: ContextRecord) {
  if (item.unavailableReason) return item.unavailableReason;
  if (item.kind === 'attachment') {
    if (record.noTransfer) {
      return '当前为纯文本模式（不传输附件），仅应用文本上下文。';
    }
    if (record.attachmentCapability.state === 'unavailable'
      || (record.attachmentCapability.state === 'prototype' && record.applyCapability.state === 'connected')) {
      return '当前无法传输附件选区。';
    }
    if (!item.selections.length) return '暂无可用的文件选区。';
  }
  if (item.kind === 'conversation' && !item.messages.length) return '暂无可带入的消息。';
  return undefined;
}

function ContextEditor({ record, props, close }: {
  readonly record: ContextRecord;
  readonly props: TurnContext;
  readonly close: () => void;
}) {
  const prefix = useId();
  const { botName } = record.identity;
  const spaceBeforeName = /^[A-Za-z0-9]/.test(botName) ? ' ' : '';
  const spaceAfterName = /[A-Za-z0-9]$/.test(botName) ? ' ' : '';
  const apply = props.onApplyContext;
  const editButton = useRef<HTMLButtonElement | null>(null);
  const applying = useRef(false);
  const [startSelection, setStartSelection] = useState(() => new Set(record.initiallySelectedIds));
  const [messageChoices, setMessageChoices] = useState<ReadonlyMap<string, readonly string[]>>(() => new Map());
  const [attachmentChoices, setAttachmentChoices] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [editingId, setEditingId] = useState<string>();
  const [error, setError] = useState(false);
  const capability = !apply && record.applyCapability.state !== 'unavailable'
    ? { state: 'unavailable', reason: '输入框尚未接入下一轮的上下文设置。' } as const
    : record.applyCapability;

  function toggleItem(id: string, checked: boolean) {
    setStartSelection((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function selectedMessages(item: Extract<ContextItem, { kind: 'conversation' }>) {
    const choices = messageChoices.get(item.id) ?? item.initialMessageIds;
    return item.messages.filter(({ id }) => choices.includes(id)).map(({ id }) => id);
  }

  function selectedRange(item: Extract<ContextItem, { kind: 'attachment' }>) {
    const choice = attachmentChoices.get(item.id) ?? item.initialSelectionId;
    return item.selections.find(({ selectionId }) => selectionId === choice);
  }

  const selections: ContextSelection[] = [];
  let incomplete = false;
  for (const item of record.items) {
    if (!startSelection.has(item.id) || itemLimit(item, record)) continue;
    if (item.kind === 'conversation') {
      const messageIds = selectedMessages(item);
      if (messageIds.length) selections.push({ kind: 'conversation', messageIds });
      else incomplete = true;
    } else if (item.kind === 'attachment') {
      const target = selectedRange(item);
      if (target) selections.push({ kind: 'attachment', target: attachmentRef(target) });
      else incomplete = true;
    } else {
      selections.push({ kind: 'knowledge', knowledgeId: item.knowledgeId, revision: item.revision });
    }
  }

  function stageContext() {
    if (!apply || incomplete || applying.current || capability.state === 'unavailable') return;
    applying.current = true;
    setError(false);
    const request: ContextRequest = record.noTransfer
      ? {
          conversation: conversationRef(record.conversation),
          revision: record.revision,
          selections: selections.filter((selection) => selection.kind !== 'attachment'),
          noTransfer: true,
        }
      : {
          conversation: conversationRef(record.conversation),
          revision: record.revision,
          selections,
        };
    try {
      const outcome = apply(request);
      if (outcome && typeof (outcome as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(outcome).then(
          (resolved) => {
            if (resolved && typeof resolved === 'object' && 'ok' in resolved && resolved.ok === false) {
              applying.current = false;
              setError(true);
              return;
            }
            applying.current = false;
            close();
          },
          () => {
            applying.current = false;
            setError(true);
          },
        );
        return;
      }
      if (outcome && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false) {
        applying.current = false;
        setError(true);
        return;
      }
      applying.current = false;
      close();
    } catch {
      applying.current = false;
      setError(true);
    }
  }

  return (
    <>
      <Body>
        <Identity identity={record.identity} />
        <section className={styles.section}>
          <h3>将带入下一轮</h3>
          <Paragraph tone="copy">{`确认${spaceBeforeName}${botName}${spaceAfterName}可以使用哪些内容。`}</Paragraph>
          <CapabilityNote capability={capability} />
          <CapabilityNote capability={record.attachmentCapability} />
          {record.noTransfer && record.attachmentCapability.state === 'connected' && (
            <Paragraph tone="copy" className={styles.notice} role="status">
              <strong>纯文本模式</strong> · 当前仅应用文本消息与已确认知识，附件读取次数为 0。
            </Paragraph>
          )}
          {record.items.length === 0 && <Paragraph tone="muted" className={styles.caption}>本对话没有可带入的内容。</Paragraph>}
          <ul className={styles.cards}>
            {record.items.map((item) => {
              const limit = itemLimit(item, record);
              const open = editingId === item.id;
              const editorId = `${prefix}-editor-${item.id}`;
              const range = item.kind === 'attachment' ? selectedRange(item) : undefined;
              const changedMessages = item.kind === 'conversation' && messageChoices.has(item.id);
              const summary = limit ?? (item.kind === 'attachment' ? range?.label ?? '请指定选区'
                : changedMessages ? `已选 ${selectedMessages(item).length} 条消息` : item.detail);
              return <li key={item.id} className={styles.card}>
                <div className={styles.optionRow}>
                  <label className={styles.optionTitle}>
                    <input type="checkbox" checked={!limit && startSelection.has(item.id)} disabled={!!limit}
                      onChange={(event) => toggleItem(item.id, event.target.checked)} />
                    <strong>{item.label}</strong>
                  </label>
                  <button type="button" className={styles.iconButton}
                    aria-label={`调整${item.label}`} aria-expanded={open} aria-controls={editorId} disabled={!!limit}
                    onClick={(event) => { editButton.current = event.currentTarget; setEditingId(open ? undefined : item.id); }}>
                    <Pencil size={14} aria-hidden />
                  </button>
                </div>
                {summary && <Paragraph tone="muted" className={styles.optionDetail}>{summary}</Paragraph>}
                {open && !limit && <div className={styles.editor} id={editorId}>
                  {item.kind === 'conversation' ? (
                    <fieldset>
                      <legend>选择消息</legend>
                      {item.messages.map(({ id, label }) => {
                        const ids = selectedMessages(item);
                        return <label key={id} className={styles.messageChoice}>
                          <input type="checkbox" checked={ids.includes(id)} onChange={(event) => {
                            const next = event.target.checked ? [...ids, id] : ids.filter((choice) => choice !== id);
                            setMessageChoices((current) => new Map(current).set(item.id, next));
                          }} />{label}
                        </label>;
                      })}
                    </fieldset>
                  ) : item.kind === 'knowledge' ? <label className={styles.messageChoice}>
                    <input type="checkbox" checked={startSelection.has(item.id)}
                      onChange={(event) => toggleItem(item.id, event.target.checked)} />用于下一轮 · 版本 {item.revision}
                  </label> : <label>文件选区<select value={range?.selectionId ?? ''}
                    onChange={(event) => {
                      const selectionId = event.target.value;
                      setAttachmentChoices((current) => new Map(current).set(item.id, selectionId));
                    }}>
                    <option value="" disabled>请选择文件选区</option>
                    {item.selections.map(({ selectionId, label }) => <option key={selectionId} value={selectionId}>{label}</option>)}
                  </select></label>}
                  <button type="button" className={styles.secondary}
                    onClick={() => { setEditingId(undefined); editButton.current?.focus(); }}>完成调整</button>
                </div>}
              </li>;
            })}
          </ul>
        </section>
        <section className={styles.section}>
          <h3>不包含的内容</h3>
          <Paragraph tone="copy" className={styles.soft}>{record.excludedLabel ?? '其他 Bot 的会话、未发送的草稿与未选中的文件。'}</Paragraph>
        </section>
      </Body>
      <Footer>
        {error && <Paragraph tone="warning" className={styles.warning} role="alert">上下文设置未完成，可以重试。</Paragraph>}
        {incomplete && <Paragraph tone="warning" className={styles.warning} role="alert">请为勾选项指定要带入的消息或文件选区。</Paragraph>}
        <p>只调整下次发送的内容，已发送的消息保持原样。</p>
        <div className={styles.footerActions}>
          <button type="button" className={styles.secondary} onClick={close}>取消</button>
          <button type="button" className={styles.primary} disabled={incomplete || capability.state === 'unavailable'}
            onClick={stageContext}>{capability.state === 'prototype' ? '演练应用' : '应用到下一轮'}</button>
        </div>
      </Footer>
    </>
  );
}
