import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import '@/ui/theme/tokens.css';
import '@/ui/theme/globals.css';

export const metadata: Metadata = {
  title: 'OpcOrbit Harness · SME AI 工作台',
  description:
    'OpcOrbit Domestic China SME AI Harness — v0.11 x v1.10 RC8 Quiet v4 Workbench',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
