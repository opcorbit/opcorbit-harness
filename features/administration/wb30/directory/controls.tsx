import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { BookOpen, Bot, CodeXml, Megaphone, PanelsTopLeft, Sparkles, X } from 'lucide-react';
import type { BotDirectoryCollection, BotDirectoryIcon } from './types';
import styles from './directory.module.css';

const icons = { sparkles: Sparkles, book: BookOpen, panel: PanelsTopLeft, code: CodeXml, megaphone: Megaphone, bot: Bot };

export function BotIcon({ icon = 'bot' }: { icon?: BotDirectoryIcon }) {
  const Icon = icons[icon];
  return <span className={styles.avatar} data-icon={icon}><Icon size={25} aria-hidden /></span>;
}

export function Tabs<T extends string>({
  id, label, value, tabs, change,
}: {
  id: string;
  label: string;
  value: T;
  tabs: readonly { id: T; label: string; count?: number }[];
  change: (tab: T) => void;
}) {
  return (
    <div role="tablist" aria-label={label} className={styles.tabs}>
      {tabs.map((tab, index) => (
        <button
          key={tab.id} id={`${id}-${tab.id}`} type="button" role="tab" aria-selected={value === tab.id}
          aria-label={tab.label} aria-controls={`${id}-panel`} tabIndex={value === tab.id ? 0 : -1}
          onClick={() => change(tab.id)}
          onKeyDown={(event) => {
            const last = tabs.length - 1;
            const targets: Record<string, number> = {
              ArrowLeft: (index + last) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: last,
            };
            const next = targets[event.key];
            if (next === undefined) return;
            event.preventDefault();
            const button = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next];
            button?.focus();
            const nextTab = tabs[next];
            if (nextTab) change(nextTab.id);
          }}
        >
          {tab.label}{tab.count !== undefined && <span className={styles.count} aria-hidden="true">{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Dialog({
  title, close, busy, children,
}: { title: string; close: () => void; busy?: boolean; children: ReactNode }) {
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => { dialog?.close(); };
  }, []);

  return (
    <dialog ref={ref} className={styles.dialog} aria-labelledby={titleId} onCancel={(event) => {
      event.preventDefault();
      close();
    }}>
      <div className={styles.dialogHeader}>
        <h2 id={titleId}>{title}</h2>
        <button type="button" className={styles.iconButton} aria-label="关闭" disabled={busy} onClick={close}>
          <X size={18} aria-hidden />
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function CollectionState({
  collection, retry,
}: { collection: Exclude<BotDirectoryCollection<never>, { state: 'ready' }>; retry?: () => void }) {
  if (collection.state === 'loading') return <p className={styles.empty} role="status">正在加载…</p>;
  if (collection.state === 'forbidden') return <p className={styles.empty} role="alert">授权不足，无法查看此列表。</p>;
  return (
    <div className={styles.empty}>
      <p role="alert">{collection.message || '列表加载失败。'}</p>
      {retry && <button className={styles.secondary} type="button" onClick={retry}>重试</button>}
    </div>
  );
}
