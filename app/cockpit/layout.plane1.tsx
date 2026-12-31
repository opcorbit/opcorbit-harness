import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import '@opcorbit/plane1-cockpit-ui/styles.css';
import './workbench.css';
import './stories/stories.css';

export const metadata: Metadata = {
  title: 'OpcOrbit Plane 1 驾驶舱 · 三区单焦点工作台',
  description:
    'OpcOrbit Plane 1 Three-Zone Single-Focus Cockpit mounted via loopback HTTP/SSE proxy.',
};

export default function CockpitLayout({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        height: '100vh',
        width: '100vw',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
      }}
      data-testid="web-cockpit-root-frame"
    >
      {children}
    </div>
  );
}
