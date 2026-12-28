import type { ReactNode } from 'react';

export function BottomBar({ children }: { children: ReactNode }) {
  return (
    <footer className="dock" role="region" aria-label="主要操作栏">
      {children}
    </footer>
  );
}
