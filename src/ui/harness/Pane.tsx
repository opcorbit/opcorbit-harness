import type { ReactNode } from 'react';

export function StagePane({ children }: { children: ReactNode }) {
  return <main className="stage">{children}</main>;
}

export function InspectorPane({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <aside className="side" aria-label={title}>
      <div className="mast">{title}</div>
      <div className="pad">{children}</div>
    </aside>
  );
}
