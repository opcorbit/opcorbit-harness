'use client';

import { Maximize, Minimize, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { KeyboardEvent } from 'react';
import { ContextPanel } from './ContextPanel';
import { Body, LoadState, Paragraph } from './DrawerParts';
import { conversationKey, hasExplicitConversationTarget, hasExplicitTurnTarget, turnKey } from './scope';
import { TaskPlanPanel } from './TaskPlanPanel';
import { TurnDetailsPanel } from './TurnDetailsPanel';
import type { TurnDrawerProps } from './types';
import styles from './TurnDrawer.module.css';

const narrowQuery = '(max-width: 600px)';

function onViewportChange(listener: () => void) {
  const media = window.matchMedia(narrowQuery);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}

function isNarrow() {
  return window.matchMedia(narrowQuery).matches;
}

export function TurnDrawer(props: TurnDrawerProps) {
  const id = useId();
  const closeButton = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const narrow = useSyncExternalStore(onViewportChange, isNarrow, () => false);
  const overlay = props.overlayMode === true;
  const modal = overlay || narrow;
  const detail = props.mode === 'source' || props.mode === 'run';
  const title = props.mode === 'plan' ? '拆分任务' : props.mode === 'context' ? '本轮上下文' : '本轮详情';
  const hasExplicitTarget = props.mode === 'context'
    ? hasExplicitConversationTarget(props.conversation)
    : hasExplicitTurnTarget(props.turn);
  const targetKey = !hasExplicitTarget
    ? `${props.mode}:missing`
    : props.mode === 'context'
      ? `context:${conversationKey(props.conversation)}`
      : `${props.mode}:${turnKey(props.turn)}:${props.sourceLinkKey ?? ''}`;

  useEffect(() => {
    setBusy(false);
  }, [targetKey]);

  useEffect(() => {
    closeButton.current?.focus();
  }, [title]);

  function close() {
    if (busy) return;
    props.onClose();
    if (props.returnFocusRef) {
      requestAnimationFrame(() => {
        const target = props.returnFocusRef?.current;
        if (target?.isConnected) target.focus();
      });
    }
  }

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab' || !modal) return;
    const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>(
      'button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex]',
    )].filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0);
    const first = focusable[0], last = focusable.at(-1);
    if (!first || !last) { event.preventDefault(); return; }
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === event.currentTarget || !event.currentTarget.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !event.currentTarget.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  }

  const drawerEl = (
    <aside className={styles.drawer} aria-labelledby={id} onKeyDown={handleKeys}
      role={modal ? 'dialog' : undefined} aria-modal={modal || undefined}
      data-overlay={overlay ? 'true' : undefined} data-expanded={expanded} aria-busy={busy || undefined}>
      <header className={styles.header}>
        <h2 id={id}>{title}</h2>
        <div className={styles.headerActions}>
          <button type="button" className={`${styles.iconButton} ${styles.expandButton}`}
            onClick={() => setExpanded((value) => !value)} aria-label={expanded ? '退出展开' : `展开${title}`}
            aria-pressed={expanded}>{expanded ? <Minimize size={16} aria-hidden /> : <Maximize size={16} aria-hidden />}</button>
          <button ref={closeButton} type="button" className={styles.iconButton} aria-label={`关闭${title}`}
            disabled={busy} onClick={close}><X size={17} aria-hidden /></button>
        </div>
      </header>
      {props.internalNotice && <Paragraph tone="copy" className={styles.internalNotice}>{props.internalNotice}</Paragraph>}
      {!hasExplicitTarget ? (
        <Body>
          <LoadState
            value={{
              state: 'empty',
              reason: props.mode === 'context'
                ? '未定位到目标对话，已清空相关操作。'
                : '未定位到目标消息，已清空相关操作。',
            }}
            empty="未定位到目标消息，已清空相关操作。"
          />
        </Body>
      ) : (
        <>
          {detail && <TurnDetailsPanel key={targetKey} id={id} props={props} tab={props.tab ?? (props.mode === 'run' ? 'run' : 'evidence')} />}
          {props.mode === 'plan' && <TaskPlanPanel key={targetKey} props={props} close={close} setBusy={setBusy} />}
          {props.mode === 'context' && <ContextPanel key={targetKey} props={props} close={close} />}
        </>
      )}
    </aside>
  );

  if (!overlay) return drawerEl;
  return (
    <div className={styles.overlayHost} data-drawer-mode="overlay">
      <div className={styles.backdrop} data-testid="turn-drawer-backdrop" aria-hidden="true" onClick={close} />
      {drawerEl}
    </div>
  );
}
