/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { AiOsProtoWorkbench } from '@features/ai-os-proto/AiOsProtoWorkbench';
import './proto-ai-os.css';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '0→1 Throwaway Prototype · AI 原生工作流沙箱预演',
  description:
    'OpcOrbit 0→1 Throwaway Prototype sandbox preview (zero backend writes, zero external calls).',
};

export default function ProtoAiOsPage() {
  if (process.env.OPCORBIT_BUILD_PROFILE === 'commercial') {
    notFound();
  }

  return <AiOsProtoWorkbench />;
}
