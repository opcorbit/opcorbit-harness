'use client';

import { useEffect, useRef, type ReactNode } from 'react';

export interface FocusGuardProps {
  active: boolean;
  onEscape?: () => void;
  children: ReactNode;
}

/**
 * Keyboard focus restoration guard (US-004):
 * Restores keyboard focus to the element active prior to entering focus/modal mode
 * and handles Escape cleanly without producing accidental mutations.
 */
export function FocusGuard({ active, onEscape, children }: FocusGuardProps) {
  const restoreTargetRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (active) {
      restoreTargetRef.current = document.activeElement as HTMLElement | null;
    } else if (restoreTargetRef.current) {
      restoreTargetRef.current.focus();
      restoreTargetRef.current = null;
    }
  }, [active]);

  useEffect(() => {
    if (!active || !onEscape) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onEscape();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [active, onEscape]);

  return <>{children}</>;
}
