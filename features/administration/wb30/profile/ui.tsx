import { ChevronRight, History, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, type FormEvent, type ReactNode } from 'react';
import type { ProfileLocation, ProfileOption, ProfileRead, ProfileRevision, ProfileScope } from './types';
import styles from './profile.module.css';

export function sameScope(first: ProfileScope, second: ProfileScope): boolean {
  return first.kind === 'personal'
    ? second.kind === 'personal'
    : second.kind === 'project' && first.projectId === second.projectId;
}

export function scopeName(locations: readonly ProfileLocation[], scope: ProfileScope): string | undefined {
  return locations.find((location) => sameScope(location.scope, scope))?.label;
}

export function partialAccessDetail(message?: string): string | undefined {
  const detail = message?.trim().replace(/^(?:部分接入\s*[·•・]\s*)+/u, '');
  return detail && detail !== '部分接入' ? detail : undefined;
}

export function Read<T>({ data, render, retry, unavailableTitle, limitation }: {
  data?: ProfileRead<T>;
  render: (value: T) => ReactNode;
  retry?: () => void;
  unavailableTitle?: string;
  limitation?: string;
}) {
  const headingId = useId();
  if (data?.status === 'ready') return render(data.value);
  if (data?.status === 'loading') return <p className={styles.state} role="status">正在读取…</p>;
  if (data?.status === 'error') return (
    <div className={styles.state}>
      <p role="alert">{data.message}</p>
      {retry && <button className={styles.button} onClick={retry}>重试</button>}
    </div>
  );
  const detail = partialAccessDetail(data?.message);
  const scope = partialAccessDetail(limitation);
  const description = detail ?? scope ?? '宿主尚未提供此项数据。';
  if (unavailableTitle) {
    return (
      <section className={styles.unavailableCard} aria-labelledby={headingId}>
        <div className={styles.unavailableHeader}>
          <h3 id={headingId}>{unavailableTitle}</h3>
          <Badge tone="amber">部分接入</Badge>
        </div>
        <p>{description}</p>
        {detail && scope && detail !== scope && <p>{scope}</p>}
      </section>
    );
  }
  return <p className={styles.state}>部分接入 · {description}</p>;
}

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className={styles.section}>
      <div className={styles.sectionHeading}><h3>{title}</h3>{action}</div>
      {children}
    </section>
  );
}

export function List({ children, empty = '暂无记录' }: { children: ReactNode; empty?: string }) {
  return <div className={styles.list}>{children || <p className={styles.empty}>{empty}</p>}</div>;
}

export function Row({ icon, title, detail, end, onClick, compact }: {
  icon?: ReactNode;
  title: string;
  detail?: ReactNode;
  end?: ReactNode;
  onClick?: () => void;
  compact?: boolean;
}) {
  const contents = (
    <>
      {icon && <span className={styles.rowIcon} aria-hidden="true">{icon}</span>}
      <span className={styles.rowBody}>
        <strong>{title}</strong>
        {detail && <span className={styles.detail}>{detail}</span>}
      </span>
      {end != null && <span className={styles.rowEnd}>{end}</span>}
      {onClick && <ChevronRight className={styles.chevron} size={15} aria-hidden="true" />}
    </>
  );
  const className = compact ? `${styles.row} ${styles.compact}` : styles.row;
  return onClick
    ? <button className={className} onClick={onClick}>{contents}</button>
    : <div className={className}>{contents}</div>;
}

export function Badge({ children, tone = 'muted' }: {
  children: ReactNode;
  tone?: 'muted' | 'green' | 'amber' | 'purple';
}) {
  return <span className={`${styles.badge} ${styles[tone]}`}>{children}</span>;
}

export function Info({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <aside className={styles.info}>
      <h4>{icon}{title}</h4>
      <div>{children}</div>
    </aside>
  );
}

export function Modal({ title, onClose, children, busy = false }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  busy?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const opener = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    <dialog ref={ref} aria-labelledby={id} className={styles.dialog} onCancel={(event) => {
      event.preventDefault();
      if (!busy) onClose();
    }}>
      <div className={styles.dialogHeader}>
        <h3 id={id}>{title}</h3>
        <button className={styles.iconButton} type="button" aria-label="关闭" disabled={busy} onClick={onClose}><X size={18} /></button>
      </div>
      {children}
    </dialog>
  );
}

export function Choices({ options, selected, onChange }: {
  options: readonly ProfileOption[];
  selected: string;
  onChange: (id: string) => void;
}) {
  const name = useId();
  return (
    <div className={styles.choices}>
      {options.map((option) => (
        <label key={option.id} className={styles.choice}>
          <input type="radio" name={name} value={option.id} checked={option.id === selected} onChange={() => onChange(option.id)} />
          <span><strong>{option.label}</strong>{option.description && <small>{option.description}</small>}</span>
        </label>
      ))}
    </div>
  );
}

export function SubmitForm({ children, submit }: { children: ReactNode; submit: () => void }) {
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submit();
  }
  return <form onSubmit={onSubmit}>{children}</form>;
}

export function HistoryList({ data }: { data: ProfileRead<readonly ProfileRevision[]> }) {
  return (
    <Read data={data} render={(records) => (
      <List empty="暂无变更记录">
        {records.length > 0 && records.map((record) => (
          <Row key={record.revision} icon={<History size={17} />} title={record.label} detail={record.date} end={record.revision} />
        ))}
      </List>
    )} />
  );
}

export function SaveBar({ dirty, busy, valid = true, cancel, save, extra }: {
  dirty: boolean; busy: boolean; valid?: boolean; cancel: () => void; save: () => void; extra?: ReactNode;
}) {
  return (
    <div className={styles.saveBar}>
      {extra}
      <div className={styles.actions}>
        <button className={styles.button} disabled={!dirty || busy} onClick={cancel}>取消</button>
        <button className={styles.primary} disabled={!dirty || busy || !valid} onClick={save}>{busy ? '保存中…' : '保存更改'}</button>
      </div>
    </div>
  );
}
