'use client';
import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Check, CalendarDays, FileCheck2, X } from 'lucide-react';
import type { ActiveFlow } from './workflows';

export type Link = { entryKey?: string; messageId?: string; flow?: ActiveFlow['flow']; step?: number };
export type Note = {
  id: string;
  title: string;
  kind: 'plan' | 'result';
  day: string;
  done: boolean;
  link: Link;
};
export type NoteDraft = Omit<Note, 'day' | 'id' | 'done'> & { id?: string; day?: string };
export function localDay(date = new Date()) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}
export function useAgenda(scope: string, notify: (s: string) => void) {
  const key = scope + ':agenda:1';
  const [cache, set] = useState<{ key: string; notes: Note[] }>();
  const [draft, edit] = useState<NoteDraft>();
  const [today, day] = useState(localDay);
  const notes = cache?.key === key ? cache.notes : [];
  useEffect(() => {
    const load = () => {
      try {
        const v: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
        if (
          !Array.isArray(v) ||
          !v.every(
            (n) =>
              n &&
              typeof n.id === 'string' &&
              typeof n.title === 'string' &&
              typeof n.day === 'string' &&
              n.link &&
              typeof n.link === 'object' &&
              typeof n.done === 'boolean' &&
              ['plan', 'result'].includes(n.kind),
          )
        )
          throw Error();
        set({ key, notes: v });
      } catch {
        set(undefined);
        notify('无法读取本机跟进，请检查浏览器存储。');
      }
    };
    const sync = (e: StorageEvent) => {
      if (!e.key || e.key === key) load();
    };
    edit(undefined);
    load();
    window.addEventListener('storage', sync);
    const timer = setInterval(() => day(localDay()), 30000);
    return () => {
      clearInterval(timer);
      window.removeEventListener('storage', sync);
    };
  }, [key, notify]);
  function write(next: Note[]) {
    if (cache?.key !== key) return false;
    try {
      localStorage.setItem(key, JSON.stringify(next));
      set({ key, notes: next });
      return true;
    } catch {
      notify('浏览器未能保存，原内容已保留。');
      return false;
    }
  }
  function save(title: string, when: string) {
    if (!draft || !title.trim()) return false;
    const item: Note = {
      ...draft,
      id: draft.id ?? crypto.randomUUID(),
      title: title.trim(),
      day: when,
      done: notes.find((n) => n.id === draft.id)?.done ?? false,
    };
    if (!write([item, ...notes.filter((n) => n.id !== item.id)])) return false;
    edit(undefined);
    notify(
      item.kind === 'result'
        ? '已保存到项目成果，保留原话链接。'
        : when > today
          ? '已加入项目跟进，到期会在今日显示。'
          : '已加入今日跟进。',
    );
    return true;
  }
  function toggle(item: Note) {
    write(notes.map((n) => (n.id === item.id ? { ...n, done: !n.done } : n)));
  }
  return { notes, today, draft, edit, save, toggle };
}

export function NoteEditor({
  draft,
  save,
  close,
}: {
  draft: NoteDraft;
  save: (title: string, day: string) => boolean;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [text, change] = useState(draft.title.slice(0, 180));
  const [day, when] = useState(draft.day ?? localDay());
  const [error, fail] = useState(false);
  const result = draft.kind === 'result';
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    el.querySelector('textarea')?.select();
    return () => el.close();
  }, []);
  return createPortal(
    <dialog
      className="story-window note-editor"
      ref={ref}
      aria-label={result ? '收为成果' : '安排跟进'}
      onCancel={close}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          fail(!save(text, day));
        }}
      >
        <div className="sw-title">
          <div>
            <b>{result ? '收为项目成果' : '安排跟进'}</b>
          </div>
          <button type="button" onClick={close} aria-label="取消编辑">
            <X size={17} />
          </button>
        </div>
        <div className="note-body">
          <label>
            {result ? '成果标题' : '下一步'}
            <textarea
              aria-label={result ? '成果标题' : '下一步'}
              rows={3}
              maxLength={180}
              required
              value={text}
              onChange={(e) => change(e.target.value)}
              placeholder={result ? '用一句话概括结论' : '要跟进什么？'}
            />
          </label>
          {!result && (
            <label>
              跟进日期
              <input required type="date" value={day} onChange={(e) => when(e.target.value)} />
            </label>
          )}
          <p>
            仅在此浏览器保存{draft.link.entryKey ? '，保留原记录链接' : ''}。
            {result ? '不会提交审批。' : '到期显示在「今日」，不推送外部通知。'}
          </p>
          {error && <p role="alert">本机保存失败，请检查存储。</p>}
          <button className="btn primary" disabled={!text.trim()}>
            {result ? '保存成果' : '保存跟进'}
          </button>
        </div>
      </form>
    </dialog>,
    document.body,
  );
}

export function AgendaRows({
  notes,
  open,
  toggle,
  edit,
  today,
}: {
  notes: Note[];
  open: (note: Note) => void;
  toggle: (note: Note) => void;
  edit: (d: NoteDraft) => void;
  today: string;
}) {
  return (
    <div className="agenda-rows">
      {notes.map((n) => (
        <div key={n.id} className={'agenda-row' + (n.done ? ' finished' : '')}>
          {n.kind === 'plan' ? (
            <button
              className="agenda-check"
              aria-label={(n.done ? '重新打开' : '标记完成') + n.title}
              aria-pressed={n.done}
              onClick={() => toggle(n)}
            >
              {n.done && <Check size={14} />}
            </button>
          ) : (
            <FileCheck2 size={17} />
          )}
          <button className="agenda-title" onClick={() => edit(n)}>
            <b>{n.title}</b>
            <small>
              {n.done
                ? '已完成'
                : n.kind === 'result'
                  ? '本机成果'
                  : n.day === today
                    ? '今天'
                    : (n.day < today ? '已过期 · ' : '') + n.day}
            </small>
          </button>
          {(n.link.flow || n.link.entryKey) && (
            <button onClick={() => open(n)} className="agenda-jump">
              {n.link.flow ? '继续' : '来源'} <ArrowUpRight size={13} />
            </button>
          )}
          {n.kind === 'result' && (
            <button
              className="agenda-jump"
              onClick={() => edit({ kind: 'plan', title: '跟进 · ' + n.title, link: n.link })}
            >
              <CalendarDays size={14} />
              跟进
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
