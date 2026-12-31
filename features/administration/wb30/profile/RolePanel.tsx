import { ArrowUp, BookOpen, History, MessagesSquare } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { SettingsEditor } from './state';
import type { BotProfileProps, ProfileBot, ProfileRole, ProfileRoleDraft } from './types';
import { Badge, HistoryList, Modal, SaveBar } from './ui';
import styles from './profile.module.css';

interface TrialTurn {
  readonly id: number;
  readonly input: string;
  readonly reply: string;
}

function formatTrialDisclosure(disclosure: string | undefined, formalRevision: string): string {
  const base = disclosure?.trim();
  const isolationNote = `不写入正式对话历史，不修改正式版本 ${formalRevision}。`;
  if (!base) return `仅使用当前草稿在隔离命名空间试运行，${isolationNote}`;
  return base.includes('正式版本') ? base : `${base} ${isolationNote}`;
}

export function RolePanel({ bot, data, editor, editable, onTrial }: {
  bot: ProfileBot;
  data: ProfileRole;
  editor: SettingsEditor<ProfileRoleDraft>;
  editable: boolean;
  onTrial: BotProfileProps['onTrial'];
}) {
  const [history, setHistory] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [trial, setTrial] = useState<readonly TrialTurn[]>([]);
  const [trialPending, setTrialPending] = useState(false);
  const [trialError, setTrialError] = useState('');
  const [confirmTrial, setConfirmTrial] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const turnId = useRef(0);
  const composing = useRef(false);
  const value = editor.value ?? data.value;
  const valid = value.name.trim().length > 0;
  const dirty = editable && !!editor.value;
  const hasRevisionConflict = Boolean(
    editor.value && editor.expectedRevision && editor.expectedRevision !== data.revision,
  );
  const canTrial = !!onTrial && !!data.trial;
  const trialEnabled = canTrial && valid && !trialPending && !editor.busy;
  const trialDisclosure = formatTrialDisclosure(data.trial?.disclosure, data.revision);

  useLayoutEffect(() => () => controllerRef.current?.abort(), []);
  useLayoutEffect(() => {
    if (editor.busy) setConfirmTrial(false);
  }, [editor.busy]);

  function stage(change: Partial<ProfileRoleDraft>) {
    if (!editable || editor.busy) return;
    const next: ProfileRoleDraft = { ...value, ...change };
    if (next.name === data.value.name && next.description === data.value.description &&
      next.instructions === data.value.instructions && (!editor.expectedRevision || editor.expectedRevision === data.revision)) {
      editor.cancel();
    } else {
      editor.stage(next, data.revision);
    }
  }

  function stopTrial() {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setTrialPending(false);
  }

  function reset() {
    stopTrial();
    setConfirmTrial(false);
    setTrial([]);
    setPrompt('');
    setTrialError('');
    editor.cancel();
  }

  function reviewTrial(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (trialEnabled && !composing.current && prompt.trim()) setConfirmTrial(true);
  }

  async function sendTrial() {
    if (!onTrial || !trialEnabled || controllerRef.current || !prompt.trim()) return;
    const input = prompt.trim();
    const draftSnapshot: ProfileRoleDraft = {
      name: value.name,
      description: value.description,
      instructions: value.instructions,
    };
    const expectedRevision = editor.expectedRevision ?? data.revision;
    const controller = new AbortController();
    controllerRef.current = controller;
    setConfirmTrial(false);
    setTrialError('');
    setTrialPending(true);
    try {
      const result = await onTrial({
        botId: bot.botId,
        expectedRevision,
        draft: draftSnapshot,
        input,
        isolation: 'profile-trial-only',
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (result.status === 'completed') {
        const id = ++turnId.current;
        setTrial((current) => [...current, { id, input, reply: result.reply }]);
        setPrompt('');
      } else {
        setTrialError(result.message);
      }
    } catch {
      if (!controller.signal.aborted) setTrialError('试聊未完成，可保留输入后重试。');
    } finally {
      if (!controller.signal.aborted) {
        controllerRef.current = null;
        setTrialPending(false);
      }
    }
  }

  const example = data.trial?.example;
  return (
    <div className={styles.columns}>
      <div className={styles.editor}>
        {hasRevisionConflict && (
          <p className={styles.note} role="status" data-revision-conflict="true">
            检测到版本冲突：当前草稿基于版本 {editor.expectedRevision}，服务端最新版本为 {data.revision}。本地草稿已完整保留，未覆盖已存版本；可先查看版本历史，或点击“取消”恢复已存版本 {data.revision}。
          </p>
        )}
        <label>名称
          <input value={value.name} onChange={(event) => stage({ name: event.target.value })}
            readOnly={!editable || editor.busy} required />
        </label>
        <label>一句话介绍
          <input value={value.description} onChange={(event) => stage({ description: event.target.value })}
            readOnly={!editable || editor.busy} />
        </label>
        <label>工作指令
          <textarea rows={6} value={value.instructions} onChange={(event) => stage({ instructions: event.target.value })}
            readOnly={!editable || editor.busy} />
        </label>
        <p className={styles.helper}>{!editable
          ? '当前为只读，无法保存角色与指令。'
          : !valid
            ? '请填写 Bot 名称后再保存更改或发起试聊。'
            : dirty
              ? `当前编辑的是草稿（基于版本 ${editor.expectedRevision ?? data.revision}），当前正式版本仍为 ${data.revision}。保存后从下一轮对话开始生效。`
              : `当前编辑的是草稿（正式版本 ${data.revision}）。保存后从下一轮对话开始生效。`}</p>
        <SaveBar dirty={dirty} busy={editor.busy} valid={valid} cancel={reset} save={editor.save}
          extra={<button className={styles.textButton} onClick={() => setHistory(true)}>
            <History size={16} />版本历史<span className={styles.version}>{data.revision}</span>
          </button>} />
      </div>
      <section className={styles.trial} aria-label="隔离试聊" data-trial-isolation="profile-trial-only">
        <div className={styles.trialHeader}><h3><MessagesSquare size={17} />试聊</h3><Badge tone="purple">草稿试聊 · 隔离</Badge></div>
        <div className={styles.trialLog} role="log" aria-label="试聊消息" tabIndex={0}>
          {example && trial.length === 0 && <TrialMessages name={value.name} input={example.input} reply={example.reply} />}
          {trial.map(({ id, input, reply }) => <TrialMessages key={id} name={value.name} input={input} reply={reply} />)}
          {trial.length === 0 && !example && <p className={styles.helper}>输入一条消息，试用当前草稿。</p>}
          {trialError && <p className={styles.error} role="alert">{trialError}</p>}
        </div>
        <div className={styles.trialFooter}>
          <p className={styles.helper}>{canTrial ? trialDisclosure : '部分接入 · 隔离试聊尚未接入，只能查看草稿。'}</p>
          <form className={styles.trialInput} onSubmit={reviewTrial}>
            <input aria-label="试聊消息" placeholder={`试试修改后的${value.name || 'Bot'}…`}
              value={prompt} disabled={!canTrial || trialPending}
              onChange={(event) => setPrompt(event.target.value)}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (composing.current || event.nativeEvent.isComposing)) event.preventDefault();
              }} />
            {trialPending
              ? <button key="stop-trial" type="button" className={styles.textButton} onClick={stopTrial}>取消等待</button>
              : <button key="submit-trial" className={styles.send} type="submit" aria-label="预览试聊确认" disabled={!trialEnabled || !prompt.trim()}><ArrowUp size={17} /></button>}
          </form>
        </div>
      </section>
      {history && <Modal title="版本历史" onClose={() => setHistory(false)}>
        <p className={styles.helper}>当前正式版本 {data.revision}</p>
        <HistoryList data={data.history} />
      </Modal>}
      {confirmTrial && <Modal title="开始隔离试聊？" onClose={() => setConfirmTrial(false)}>
        <p>{trialDisclosure}</p>
        <p>仅使用当前草稿与本条消息，不会修改正式版本 {data.revision}。</p>
        <div className={styles.actions}>
          <button className={styles.button} onClick={() => setConfirmTrial(false)}>取消</button>
          <button className={styles.primary} disabled={!trialEnabled} onClick={() => { void sendTrial(); }}>开始试聊</button>
        </div>
      </Modal>}
    </div>
  );
}

function TrialMessages({ name, input, reply }: { name: string; input: string; reply: string }) {
  return (
    <>
      <p className={styles.prompt}>{input}</p>
      <div className={styles.reply}>
        <span className={styles.miniAvatar}><BookOpen size={14} aria-hidden="true" /></span>
        <div><strong>{name}</strong><p>{reply}</p></div>
      </div>
    </>
  );
}
