import type { ReactNode } from 'react';

export type BadgeTone =
  | 'neutral'
  | 'info'
  | 'good'
  | 'warn'
  | 'bad'
  | 'ai'
  | 'extra';

export interface BadgeProps {
  tone?: BadgeTone;
  children: ReactNode;
}

export function Badge({ tone = 'neutral', children }: BadgeProps) {
  const toneClass = tone === 'neutral' ? '' : ` tone-${tone}`;
  return <span className={`chip${toneClass}`}>{children}</span>;
}
