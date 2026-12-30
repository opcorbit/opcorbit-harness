/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { BatchIssuesClientView } from './BatchIssuesClientView';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '多 Issue 批处理 · OpcOrbit' };

const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/;

export default async function BatchIssuesPage() {
  if (process.env.OPCORBIT_BUILD_PROFILE === 'commercial' ||
      process.env.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT !== '1') {
    notFound();
  }

  const incoming = await headers();
  const host = incoming.get('host')?.trim().toLowerCase();
  const forwardedHost = incoming.get('x-forwarded-host')?.trim().toLowerCase();
  const match = host && LOOPBACK_HOST.exec(host);
  if (!match || Number(match[1] ?? 80) > 65535 ||
      (forwardedHost !== undefined && forwardedHost !== host)) {
    notFound();
  }

  return <BatchIssuesClientView />;
}
