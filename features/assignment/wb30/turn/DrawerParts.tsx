import { BookOpen } from 'lucide-react';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import type { Capability, Loadable, TurnIdentity } from './types';
import styles from './TurnDrawer.module.css';

export function Body({ children }: { readonly children: ReactNode }) {
  return <div className={styles.body}>{children}</div>;
}

export function Footer({ children }: { readonly children: ReactNode }) {
  return <footer className={styles.footer}>{children}</footer>;
}

export function Paragraph({ tone, children, ...props }: ComponentPropsWithoutRef<'p'> & {
  readonly tone: 'copy' | 'muted' | 'warning';
}) {
  return <p {...props}><span className={styles[`text-${tone}`]}>{children}</span></p>;
}

export function Identity({ identity, children }: {
  readonly identity: TurnIdentity;
  readonly children?: ReactNode;
}) {
  const parts = [identity.botName, identity.timeLabel, identity.spaceLabel].filter(Boolean);
  return (
    <div className={styles.identityRow}>
      <div className={styles.identity}>
        <span className={styles.botIcon}><BookOpen size={14} aria-hidden /></span>
        <span>{parts.join(' · ')}</span>
      </div>
      {children}
    </div>
  );
}

export function LoadState({ value, empty, action }: {
  readonly value: Exclude<Loadable<unknown>, { state: 'ready' }>;
  readonly empty: string;
  readonly action?: ReactNode;
}) {
  if (value.state === 'error') {
    return <div className={styles.notice} role="alert"><p>{value.reason}</p>{action}</div>;
  }
  return <Paragraph tone="copy" className={styles.notice} role="status">
    {value.state === 'loading' ? '正在读取…' : value.reason ?? empty}
  </Paragraph>;
}

export function CapabilityNote({ capability }: { readonly capability: Capability }) {
  if (capability.state === 'connected') return null;
  return (
    <Paragraph tone="copy" className={styles.notice} role="status">
      <strong>{capability.state === 'prototype' ? '原型' : '部分接入'}</strong> · {capability.reason}
    </Paragraph>
  );
}
