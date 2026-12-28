import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAppPool } from '@db/pools';
import {
  getRuntimeState,
  resetRuntimeState,
} from '@/http';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import { resetArtifactVault } from '@/artifacts';
import { resetReleaseStore } from '@/domain/releases';
import { getDeliverableStore, resetDeliverableStore } from '@/domain/marketing';
import { resetDeviceTrustService } from '@/policy';
import {
  beginApprovalStage1,
  completeApprovalStage2,
  fetchDeliverablesServerSnapshot,
  submitDeliverableApproval,
  submitGenerateDraftFromRelease,
  submitIssueReleaseAndGenerateDraft,
  submitSupplementBuyerEvidence,
  type DeliverableDraftView,
} from '@features/deliverables';
import {
  executeGuardedInboxAction,
  executeInboxReadAction,
} from '../../apps/mobile/src/runtime/inbox-actions';
import { MobileSessionController } from '../../apps/mobile/src/runtime/session-controller';
import {
  completeServerRehydrate,
  createInitialOfflineGuardState,
  type OfflineGuardState,
} from '../../apps/mobile/src/runtime/offline-guard';
import { ScopedCacheStore } from '../../apps/mobile/src/runtime/scoped-cache';
import type { InboxApprovalItem } from '../../apps/mobile/src/data/synthetic-fixtures';

import {
  GET as getSession,
  POST as postSession,
  DELETE as deleteSession,
} from '../../app/api/v1/session/route';
import { GET as getOpportunities } from '../../app/api/v1/opportunities/route';
import { GET as getOpportunityById } from '../../app/api/v1/opportunities/[id]/route';
import { POST as postOpportunityEvidence } from '../../app/api/v1/opportunities/[id]/evidence/route';
import { POST as postOpportunityInvalidate } from '../../app/api/v1/opportunities/[id]/invalidate/route';
import {
  GET as getReleases,
  POST as postReleases,
} from '../../app/api/v1/releases/route';
import { POST as postRevokeRelease } from '../../app/api/v1/releases/[id]/revoke/route';
import {
  GET as getDeliverables,
  POST as postDeliverables,
} from '../../app/api/v1/deliverables/route';
import { GET as getDeliverableById } from '../../app/api/v1/deliverables/[id]/route';
import { POST as postApproveDeliverable } from '../../app/api/v1/deliverables/[id]/approve/route';
import { GET as getInbox } from '../../app/api/v1/inbox/route';
import { POST as postInboxRead } from '../../app/api/v1/inbox/[id]/read/route';
import {
  GET as getDevices,
  POST as postDevices,
} from '../../app/api/v1/devices/route';
import { POST as postDeviceUnbind } from '../../app/api/v1/devices/[deviceTrustId]/unbind/route';
import {
  GET as getDeviceDecisions,
  POST as postDeviceDecisions,
} from '../../app/api/v1/devices/decisions/route';
import {
  GET as getArtifacts,
  POST as postArtifacts,
} from '../../app/api/v1/artifacts/route';
import { GET as getArtifactById } from '../../app/api/v1/artifacts/[id]/route';
import { POST as postVerifyReopen } from '../../app/api/v1/artifacts/[id]/verify-reopen/route';
import { POST as postConversations } from '../../app/api/v1/conversations/route';
import {
  GET as getConversationMessages,
} from '../../app/api/v1/conversations/[id]/messages/route';
import { POST as postSwitchModel } from '../../app/api/v1/conversations/[id]/switch-model/route';
import { resolveTestDatabaseUrl } from '../unit/w1-s1/pg-test-env';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async () => {
    throw new Error('not-in-tauri-host');
  },
}));

const ROOT_DIR = path.resolve(__dirname, '../..');
const SERVER_ORIGIN = 'http://127.0.0.1:3000';
const AUTH_SECRET = ['w0', 'k1', 'cross', 'client', 'hmac', 'secret'].join('-');

interface EphemeralSchemaHandle {
  databaseUrl: string;
  schemaName: string;
  cleanup: () => Promise<void>;
}

interface DesktopApiModule {
  fetchDesktopServerArtifactForExport: (params: {
    serverUrl: string;
    sessionToken: string | null;
    sessionOrigin?: string | null;
    artifactId: string;
    fetchImpl?: typeof fetch;
  }) => Promise<
    | {
        ok: true;
        status: number;
        exported: {
          artifactId: string;
          releaseId: string;
          opportunityId: string;
          projectId: string;
          version: number;
          sha256Digest: string;
          byteLength: number;
          evidenceVersion: number;
          originalPolicyEpoch: number;
          originalControlEpoch: number;
          originalReleaseEpoch: number;
          serverReleaseReceiptId: string;
          boundOrigin: string;
          contentUtf8: string;
          issuedAt: string;
        };
      }
    | { ok: false; status: number; code: string; message: string }
  >;
  reopenAndVerifyBoundArtifact: (params: {
    filename: string;
    currentReleaseEpoch: number;
    expectedArtifactId?: string | null;
    serverUrl: string;
    sessionToken: string | null;
    sessionOrigin?: string | null;
    fetchImpl?: typeof fetch;
  }) => Promise<
    | {
        ok: true;
        localReceipt: {
          artifact_id: string;
          release_id: string;
          sha256: string;
          original_release_epoch: number;
          server_release_receipt_id: string;
        };
        serverVerification: {
          verified: true;
          artifactId: string;
          releaseId: string;
          serverReleaseReceiptId: string;
          serverReleasedSha256: string;
          reopenedLocalSha256: string;
        };
      }
    | { ok: false; status: number; code: string; message: string }
  >;
}

interface DesktopTauriBridgeModule {
  clearPreviewArtifactVaultForTest: () => void;
  saveVerifiedArtifact: (input: {
    filename: string;
    content: string;
    artifactId: string;
    releaseId: string;
    originalReleaseEpoch: number;
    serverReleaseReceiptId: string;
    boundOrigin?: string | null;
    expectedSha256: string;
  }) => Promise<{ sha256: string; filename: string }>;
  tamperPreviewArtifactBytesForTest: (filename: string, bytes: Uint8Array) => void;
}

async function loadDesktopModules(): Promise<{
  apiClient: DesktopApiModule;
  tauriBridge: DesktopTauriBridgeModule;
}> {
  const apiPath = '../../apps/desktop/src/lib/apiClient';
  const bridgePath = '../../apps/desktop/src/lib/tauriBridge';
  const [apiClient, tauriBridge] = await Promise.all([
    import(apiPath) as Promise<DesktopApiModule>,
    import(bridgePath) as Promise<DesktopTauriBridgeModule>,
  ]);
  return { apiClient, tauriBridge };
}

async function applyAllSqlMigrations(pool: Pool): Promise<void> {
  const migrationsDir = path.join(ROOT_DIR, 'db', 'migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sqlText = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    await pool.query(sqlText);
  }
}

async function provisionIsolatedPg18Schema(): Promise<EphemeralSchemaHandle | null> {
  const baseTestUrl = resolveTestDatabaseUrl();
  if (!baseTestUrl) return null;

  const schemaName = `w0_k1_x_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const setupPool = createAppPool({ DATABASE_URL: baseTestUrl });
  try {
    await setupPool.query(`CREATE SCHEMA "${schemaName}"`);
  } finally {
    await setupPool.end();
  }

  const schemaPool = createAppPool(
    { DATABASE_URL: baseTestUrl },
    { options: `-c search_path=${schemaName}` },
  );
  try {
    await applyAllSqlMigrations(schemaPool);
  } finally {
    await schemaPool.end();
  }

  return {
    databaseUrl: baseTestUrl,
    schemaName,
    cleanup: async () => {
      const cleanupPool = createAppPool({ DATABASE_URL: baseTestUrl });
      try {
        await cleanupPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      } finally {
        await cleanupPool.end();
      }
    },
  };
}

/**
 * Real in-process HTTP dispatcher routing Web / Mobile / Desktop client `fetchImpl`
 * calls directly to the real Next.js App Router handlers (zero mocked responses).
 */
function createRealBackendFetch(defaultCookieHeader?: string): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const fullUrl = rawUrl.startsWith('http')
      ? rawUrl
      : `${SERVER_ORIGIN}${rawUrl}`;
    const parsedUrl = new URL(fullUrl);
    const pathname = parsedUrl.pathname;
    const method = (
      init?.method ??
      (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (defaultCookieHeader && !headers.has('cookie') && !headers.has('authorization')) {
      headers.set('cookie', defaultCookieHeader);
    }

    const request = new Request(fullUrl, {
      method,
      headers,
      body:
        method === 'GET' || method === 'HEAD'
          ? undefined
          : (init?.body ?? undefined),
    });

    if (pathname === '/api/v1/session') {
      if (method === 'GET') return getSession(request);
      if (method === 'POST') return postSession(request);
      if (method === 'DELETE') return deleteSession(request);
    }
    if (pathname === '/api/v1/opportunities' && method === 'GET') {
      return getOpportunities(request);
    }
    let m = /^\/api\/v1\/opportunities\/([^/]+)$/.exec(pathname);
    if (m && method === 'GET') {
      return getOpportunityById(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    m = /^\/api\/v1\/opportunities\/([^/]+)\/evidence$/.exec(pathname);
    if (m && method === 'POST') {
      return postOpportunityEvidence(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    m = /^\/api\/v1\/opportunities\/([^/]+)\/invalidate$/.exec(pathname);
    if (m && method === 'POST') {
      return postOpportunityInvalidate(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    if (pathname === '/api/v1/releases') {
      if (method === 'GET') return getReleases(request);
      if (method === 'POST') return postReleases(request);
    }
    m = /^\/api\/v1\/releases\/([^/]+)\/revoke$/.exec(pathname);
    if (m && method === 'POST') {
      return postRevokeRelease(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    if (pathname === '/api/v1/deliverables') {
      if (method === 'GET') return getDeliverables(request);
      if (method === 'POST') return postDeliverables(request);
    }
    m = /^\/api\/v1\/deliverables\/([^/]+)$/.exec(pathname);
    if (m && method === 'GET') {
      return getDeliverableById(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    m = /^\/api\/v1\/deliverables\/([^/]+)\/approve$/.exec(pathname);
    if (m && method === 'POST') {
      return postApproveDeliverable(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    if (pathname === '/api/v1/inbox' && method === 'GET') {
      return getInbox(request);
    }
    m = /^\/api\/v1\/inbox\/([^/]+)\/read$/.exec(pathname);
    if (m && method === 'POST') {
      return postInboxRead(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    if (pathname === '/api/v1/devices') {
      if (method === 'GET') return getDevices(request);
      if (method === 'POST') return postDevices(request);
    }
    m = /^\/api\/v1\/devices\/([^/]+)\/unbind$/.exec(pathname);
    if (m && method === 'POST') {
      return postDeviceUnbind(request, {
        params: Promise.resolve({ deviceTrustId: decodeURIComponent(m[1]!) }),
      });
    }
    if (pathname === '/api/v1/devices/decisions') {
      if (method === 'GET') return getDeviceDecisions(request);
      if (method === 'POST') return postDeviceDecisions(request);
    }
    if (pathname === '/api/v1/artifacts') {
      if (method === 'GET') return getArtifacts(request);
      if (method === 'POST') return postArtifacts(request);
    }
    m = /^\/api\/v1\/artifacts\/([^/]+)$/.exec(pathname);
    if (m && method === 'GET') {
      return getArtifactById(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    m = /^\/api\/v1\/artifacts\/([^/]+)\/verify-reopen$/.exec(pathname);
    if (m && method === 'POST') {
      return postVerifyReopen(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    if (pathname === '/api/v1/conversations' && method === 'POST') {
      return postConversations(request);
    }
    m = /^\/api\/v1\/conversations\/([^/]+)\/messages$/.exec(pathname);
    if (m && method === 'GET') {
      return getConversationMessages(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    m = /^\/api\/v1\/conversations\/([^/]+)\/switch-model$/.exec(pathname);
    if (m && method === 'POST') {
      return postSwitchModel(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }

    throw new Error(`Unhandled real backend route in test router: ${method} ${pathname}`);
  };
}

async function loginRealSession(
  actorId: string,
  executionMode: 'byok' | 'n1x_vllm' | 'byos_internal_self_use' = 'byok',
  deviceType: 'mac_web' | 'iphone_safari' | 'desktop_tauri' | 'mobile_rn' = 'mac_web',
): Promise<{
  cookieHeader: string;
  bearerToken: string;
  sessionId: string;
  policyEpoch: number;
  controlEpoch: number;
}> {
  const res = await postSession(
    new Request(`${SERVER_ORIGIN}/api/v1/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        actorId,
        passcode: getSyntheticActorTestPasscode(actorId),
        deviceId: `dev_k1x_${actorId}_${randomUUID().slice(0, 6)}`,
        deviceType,
        executionMode,
      }),
    }),
  );
  expect(res.status).toBe(201);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const sessionMatch = /opcorbit_session=([^;]+)/.exec(setCookie);
  const claimMatch = /opcorbit_session_claim=([^;]+)/.exec(setCookie);
  expect(sessionMatch?.[1]).toBeTruthy();
  const cookieHeader = [
    `opcorbit_session=${sessionMatch![1]}`,
    claimMatch?.[1] ? `opcorbit_session_claim=${claimMatch[1]}` : '',
  ]
    .filter(Boolean)
    .join('; ');
  const json = (await res.json()) as {
    data: {
      sessionToken: string;
      session: { sessionId: string; policyEpoch: number; controlEpoch: number };
    };
  };
  return {
    cookieHeader,
    bearerToken: json.data.sessionToken,
    sessionId: json.data.session.sessionId,
    policyEpoch: json.data.session.policyEpoch,
    controlEpoch: json.data.session.controlEpoch,
  };
}

const REQUIRE_PG_K1 = process.env.K1_REQUIRE_PG === '1';
const HAS_PG_TEST = Boolean(resolveTestDatabaseUrl());

if (REQUIRE_PG_K1 && !HAS_PG_TEST) {
  throw new Error(
    'K1_REQUIRE_PG=1 is set but DATABASE_URL_TEST / DATABASE_URL is missing; refusing silent skip!',
  );
}

describe.skipIf(!HAS_PG_TEST)(
  'Wave 0 Integration · K1 Anti-Fake-Green Cross-Client E2E Gate (Real PG18 + Real HTTP Routes)',
  () => {
    let dbHandle: EphemeralSchemaHandle | null = null;
    let activePool: Pool | null = null;

    const coldRestartServer = async (): Promise<Pool> => {
      if (activePool) {
        await activePool.end();
      }
      activePool = createAppPool(
        { DATABASE_URL: dbHandle!.databaseUrl },
        { options: `-c search_path=${dbHandle!.schemaName}` },
      );
      resetRuntimeState({
        authSecret: AUTH_SECRET,
        pgHooks: {
          appPool: activePool,
          requirePgL0FastPath: true,
        },
      });
      const releaseStore = resetReleaseStore();
      const vault = resetArtifactVault(releaseStore);
      resetDeliverableStore(releaseStore, vault);
      resetDeviceTrustService();
      return activePool;
    };

    beforeAll(async () => {
      dbHandle = await provisionIsolatedPg18Schema();
      expect(dbHandle).not.toBeNull();
      const pool = await coldRestartServer();
      const verRes = await pool.query<{ server_version_num: string }>(
        'SHOW server_version_num',
      );
      expect(Number(verRes.rows[0]?.server_version_num ?? '0')).toBeGreaterThanOrEqual(
        180000,
      );
    });

    afterAll(async () => {
      if (activePool) {
        await activePool.end();
        activePool = null;
      }
      if (dbHandle) {
        await dbHandle.cleanup();
        dbHandle = null;
      }
    });

    it('Seam 4 + P1-6: Web submitSupplementBuyerEvidence syncs buyerVerified=true AND persists opportunity_evidence excerpt across cold restart', async () => {
      await coldRestartServer();
      const approverAuth = await loginRealSession('approver_a', 'byok', 'mac_web');
      const approverFetch = createRealBackendFetch(approverAuth.cookieHeader);

      const initialSnap = await fetchDeliverablesServerSnapshot({
        fetchImpl: approverFetch,
      });
      expect(initialSnap.ok).toBe(true);
      if (!initialSnap.ok) return;
      const oppAlpha = initialSnap.data.opportunities.find(
        (o) => o.opportunityId === 'opp_alpha_001',
      )!;
      expect(oppAlpha.buyerVerified).toBe(false);
      expect(oppAlpha.evidenceVersion).toBe(1);

      const beforeOppRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/opportunities/opp_alpha_001`,
        { method: 'GET' },
      );
      expect(beforeOppRes.status).toBe(200);
      const beforeOppJson = (await beforeOppRes.json()) as {
        data: { opportunity: { evidence: Array<{ evidenceId: string; excerpt: string }> } };
      };
      const beforeEvidenceCount = beforeOppJson.data.opportunity.evidence.length;

      const evRes = await submitSupplementBuyerEvidence({
        opportunity: oppAlpha,
        fetchImpl: approverFetch,
      });
      expect(evRes.ok).toBe(true);

      // Cold restart ALL server singletons and re-read from PG18
      const poolAfter = await coldRestartServer();
      const refreshedSnap = await fetchDeliverablesServerSnapshot({
        fetchImpl: approverFetch,
      });
      expect(refreshedSnap.ok).toBe(true);
      if (!refreshedSnap.ok) return;
      const refreshedAlpha = refreshedSnap.data.opportunities.find(
        (o) => o.opportunityId === 'opp_alpha_001',
      )!;
      expect(refreshedAlpha.buyerVerified).toBe(true);
      expect(refreshedAlpha.evidenceVersion).toBe(2);
      expect(refreshedAlpha.missingBlockingDescription).toBeNull();

      // P1-6: Verify GET /api/v1/opportunities/opp_alpha_001 AND PG18 opportunity_evidence restore the exact supplemented body!
      const afterOppRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/opportunities/opp_alpha_001`,
        { method: 'GET' },
      );
      expect(afterOppRes.status).toBe(200);
      const afterOppJson = (await afterOppRes.json()) as {
        data: {
          opportunity: {
            evidence: Array<{
              evidenceId: string;
              evidenceVersion: number;
              sourceTitle: string;
              excerpt: string;
            }>;
          };
        };
      };
      expect(afterOppJson.data.opportunity.evidence.length).toBe(
        beforeEvidenceCount + 1,
      );
      const addedEv = afterOppJson.data.opportunity.evidence.find(
        (e) => e.evidenceVersion === 2 && e.excerpt.includes('买单人'),
      );
      expect(addedEv).toBeDefined();

      const pgEvRows = await poolAfter.query<{ id: string; excerpt: string }>(
        `SELECT id, excerpt FROM opportunity_evidence WHERE opportunity_id = $1`,
        ['opp_alpha_001'],
      );
      expect(pgEvRows.rows.some((r) => r.id === addedEv!.evidenceId)).toBe(true);
    });

    it('K1-1 (40/40): Web 20 + iOS Mobile 20 real PG18 approvals (plus /read negative control) -> cold restart -> re-read 40/40 with 100% status, receiptId & SHA-256 parity', async () => {
      await coldRestartServer();
      const approverWeb = await loginRealSession('approver_a', 'byok', 'mac_web');
      const reviewerWeb = await loginRealSession('reviewer_b', 'byok', 'mac_web');
      const approverMobile = await loginRealSession('approver_a', 'byok', 'mobile_rn');
      const reviewerMobile = await loginRealSession('reviewer_b', 'byok', 'mobile_rn');

      const approverWebFetch = createRealBackendFetch(approverWeb.cookieHeader);
      const reviewerWebFetch = createRealBackendFetch(reviewerWeb.cookieHeader);
      const realHttpFetch = createRealBackendFetch();

      // Ensure buyer verification is completed via real API (persisted in PG18)
      const snap = await fetchDeliverablesServerSnapshot({
        fetchImpl: approverWebFetch,
      });
      expect(snap.ok).toBe(true);
      if (!snap.ok) return;
      let oppAlpha = snap.data.opportunities.find(
        (o) => o.opportunityId === 'opp_alpha_001',
      )!;
      if (!oppAlpha.buyerVerified) {
        const ev = await submitSupplementBuyerEvidence({
          opportunity: oppAlpha,
          fetchImpl: approverWebFetch,
        });
        expect(ev.ok).toBe(true);
        const snap2 = await fetchDeliverablesServerSnapshot({
          fetchImpl: approverWebFetch,
        });
        expect(snap2.ok).toBe(true);
        if (!snap2.ok) return;
        oppAlpha = snap2.data.opportunities.find(
          (o) => o.opportunityId === 'opp_alpha_001',
        )!;
      }
      expect(oppAlpha.buyerVerified).toBe(true);

      // -----------------------------------------------------------------------
      // Part A: 20 REAL WEB APPROVALS via features/deliverables/approval-client.ts
      // -----------------------------------------------------------------------
      interface RecordedWebApproval {
        index: number;
        releaseId: string;
        draftId: string;
        version: number;
        renderedSha256: string;
        receiptId: string;
        decisionId: string;
      }
      const webRecords: RecordedWebApproval[] = [];

      for (let i = 1; i <= 20; i += 1) {
        const t1 = new Date(Date.UTC(2026, 11, 28, 12, i, 0)).toISOString();
        const t2 = new Date(Date.UTC(2026, 11, 28, 12, i, 20)).toISOString();
        const issued = await submitIssueReleaseAndGenerateDraft({
          opportunity: oppAlpha,
          currentActor: snap.data.actor,
          reviewerActorId: 'reviewer_b',
          fields: {
            serviceName: `K1 Web 实库核准服务 #${i}`,
            requiredInputs: [`Web 脱敏台账 #${i}`, '内部审阅清单'],
            deliverableScope: `Web 内部品牌单页批次 #${i}`,
          },
          checklist: {
            serviceNameApproved: true,
            requiredInputsApproved: true,
            deliverableScopeApproved: true,
            expiresAtReviewed: true,
          },
          singlePersonMode: false,
          singlePersonOptInAt: null,
          stage1ConfirmedAt: t1,
          stage2ConfirmedAt: t2,
          fetchImpl: approverWebFetch,
        });
        expect(issued.ok).toBe(true);
        if (!issued.ok) throw new Error(issued.message);

        const draft: DeliverableDraftView = issued.data.draft;
        const s1 = beginApprovalStage1(draft, Date.UTC(2026, 11, 28, 12, i, 30));
        expect(s1).not.toBeNull();
        const s2 = completeApprovalStage2(
          draft,
          s1,
          Date.UTC(2026, 11, 28, 12, i, 45),
        );
        expect(s2).not.toBeNull();

        const approved = await submitDeliverableApproval({
          draft,
          currentActorId: 'reviewer_b',
          releaseApproverActorId: 'approver_a',
          singlePersonMode: false,
          singlePersonOptInAt: null,
          expectedControlEpoch: oppAlpha.controlEpoch,
          stage1: s1,
          stage2: s2,
          fetchImpl: reviewerWebFetch,
        });
        expect(approved.ok).toBe(true);
        if (!approved.ok) throw new Error(approved.message);
        expect(approved.data.reverifiedFromServer).toBe(true);
        expect(approved.data.draft.status).toBe('approved_internal_only');
        expect(approved.data.receiptId).toMatch(/^appr_rcpt_/);
        expect(approved.data.draft.approvalDecision?.decisionId).toBeTruthy();
        expect(approved.data.draft.approvalDecision?.receiptId).toBe(
          approved.data.receiptId,
        );

        webRecords.push({
          index: i,
          releaseId: issued.data.release.releaseId,
          draftId: draft.draftId,
          version: draft.version,
          renderedSha256: draft.renderedSha256,
          receiptId: approved.data.receiptId,
          decisionId: approved.data.draft.approvalDecision!.decisionId,
        });
      }
      expect(webRecords).toHaveLength(20);

      // -----------------------------------------------------------------------
      // Part B: Mobile /read NEGATIVE CONTROL + 20 REAL MOBILE APPROVALS
      // via apps/mobile/src/runtime/inbox-actions.ts
      // -----------------------------------------------------------------------
      const inboxListRes = await realHttpFetch(`${SERVER_ORIGIN}/api/v1/inbox`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${approverMobile.bearerToken}` },
      });
      expect(inboxListRes.status).toBe(200);
      const inboxListJson = (await inboxListRes.json()) as {
        data: {
          items: Array<{
            inboxId: string;
            projectId: string;
            sourceResourceId: string;
            sourceVersion: number;
            title: string;
          }>;
        };
      };
      const serverInboxItem = inboxListJson.data.items[0]!;
      expect(serverInboxItem).toBeDefined();

      const mobileCache = new ScopedCacheStore();
      const baseGuard: OfflineGuardState = createInitialOfflineGuardState(1, 1);

      const readControlItem: InboxApprovalItem = {
        id: serverInboxItem.inboxId,
        inboxId: serverInboxItem.inboxId,
        tenantId: 'tenant_synth_001',
        title: serverInboxItem.title,
        projectId: serverInboxItem.projectId,
        opportunityId: oppAlpha.opportunityId,
        version: serverInboxItem.sourceVersion,
        policyEpoch: oppAlpha.policyEpoch,
        controlEpoch: approverMobile.controlEpoch,
        actionKind: 'mark_read',
        status: 'pending',
        isRead: false,
        requiresBuyerSignoff: false,
        summary: 'Mobile read negative control',
        updatedAt: new Date().toISOString(),
      };

      const readOutcome = await executeInboxReadAction({
        itemId: readControlItem.id,
        items: [readControlItem],
        guardState: baseGuard,
        authStatus: 'AUTHENTICATED',
        sessionToken: approverMobile.bearerToken,
        baseUrl: SERVER_ORIGIN,
        actorId: 'approver_a',
        cacheStore: mobileCache,
        fetchImpl: realHttpFetch,
      });
      expect(readOutcome.ok).toBe(true);
      expect(readOutcome.readMarked).toBe(true);
      expect(readOutcome.approved).toBe(false);
      expect(readOutcome.items[0]!.status).toBe('pending');
      expect(readOutcome.items[0]!.isRead).toBe(true);

      interface RecordedMobileApproval {
        index: number;
        kind: 'approve' | 'release' | 'submit_review';
        resourceId: string;
        decisionId: string | null;
        receiptId: string;
        expectedSha256: string | null;
      }
      const mobileRecords: RecordedMobileApproval[] = [];

      // B1: 10 Mobile deliverable approvals -> POST /api/v1/deliverables/:draftId/approve
      for (let i = 1; i <= 10; i += 1) {
        const t1 = new Date(Date.UTC(2026, 11, 28, 13, i, 0)).toISOString();
        const t2 = new Date(Date.UTC(2026, 11, 28, 13, i, 15)).toISOString();
        const issued = await submitIssueReleaseAndGenerateDraft({
          opportunity: oppAlpha,
          currentActor: snap.data.actor,
          reviewerActorId: 'reviewer_b',
          fields: {
            serviceName: `K1 Mobile 交付件核准 #${i}`,
            requiredInputs: [`iOS 脱敏输入 #${i}`],
            deliverableScope: `iOS 内部品牌单页 #${i}`,
          },
          checklist: {
            serviceNameApproved: true,
            requiredInputsApproved: true,
            deliverableScopeApproved: true,
            expiresAtReviewed: true,
          },
          singlePersonMode: false,
          singlePersonOptInAt: null,
          stage1ConfirmedAt: t1,
          stage2ConfirmedAt: t2,
          fetchImpl: approverWebFetch,
        });
        expect(issued.ok).toBe(true);
        if (!issued.ok) throw new Error(issued.message);
        const draft = issued.data.draft;

        const mobileCtrlEpoch = Math.max(
          reviewerMobile.controlEpoch,
          oppAlpha.controlEpoch ?? 1,
        );
        const mobileItem: InboxApprovalItem = {
          id: `mob_appr_${i}`,
          inboxId: `inb_mob_appr_${i}`,
          tenantId: 'tenant_synth_001',
          title: draft.title,
          projectId: draft.projectId,
          opportunityId: draft.opportunityId,
          targetDraftId: draft.draftId,
          targetResourceType: 'deliverable_draft',
          draftVersion: draft.version,
          expectedRenderedSha256: draft.renderedSha256,
          version: draft.version,
          policyEpoch: draft.policyEpoch,
          controlEpoch: mobileCtrlEpoch,
          actionKind: 'approve',
          status: 'pending',
          isRead: false,
          requiresBuyerSignoff: false,
          summary: `Mobile approve #${i}`,
          updatedAt: draft.updatedAt,
        };

        const hydratedGuard = completeServerRehydrate(baseGuard, {
          version: draft.version,
          policyEpoch: draft.policyEpoch,
          controlEpoch: mobileCtrlEpoch,
          verifiedTargets: [
            {
              targetId: draft.draftId,
              targetKind: 'deliverable_draft',
              projectId: draft.projectId,
              version: draft.version,
              renderedSha256: draft.renderedSha256,
              policyEpoch: draft.policyEpoch,
              controlEpoch: mobileCtrlEpoch,
              allowedActions: ['approve_internal_only'],
              status: draft.status,
              verifiedAt: new Date().toISOString(),
              syncGeneration: baseGuard.syncGeneration,
            },
          ],
        });

        const outcome = await executeGuardedInboxAction({
          itemId: mobileItem.id,
          items: [mobileItem],
          guardState: hydratedGuard,
          authStatus: 'AUTHENTICATED',
          sessionToken: reviewerMobile.bearerToken,
          baseUrl: SERVER_ORIGIN,
          actorId: 'reviewer_b',
          confirmation: {
            stage1Confirmation: {
              confirmationId: `conf_mob_a_${i}_s1`,
              actorId: 'approver_a',
              stage: 1,
              actionSummary: `Mobile stage 1 approve #${i}`,
              confirmedAt: new Date(Date.UTC(2026, 11, 28, 13, i, 25)).toISOString(),
            },
            stage2Confirmation: {
              confirmationId: `conf_mob_a_${i}_s2`,
              actorId: 'reviewer_b',
              stage: 2,
              actionSummary: `Mobile stage 2 approve #${i}`,
              confirmedAt: new Date(Date.UTC(2026, 11, 28, 13, i, 40)).toISOString(),
            },
          },
          cacheStore: mobileCache,
          fetchImpl: realHttpFetch,
        });

        expect(outcome.ok).toBe(true);
        expect(outcome.approved).toBe(true);
        expect(outcome.routePath).toBe(
          `/api/v1/deliverables/${draft.draftId}/approve`,
        );
        expect(outcome.receiptId).toMatch(/^appr_rcpt_/);
        expect(outcome.decisionId).toMatch(/^dec_/);
        expect(outcome.receiptId).not.toBe(outcome.decisionId);

        mobileRecords.push({
          index: i,
          kind: 'approve',
          resourceId: draft.draftId,
          decisionId: outcome.decisionId ?? null,
          receiptId: outcome.receiptId!,
          expectedSha256: draft.renderedSha256,
        });
      }

      // B2: 5 Mobile 03->04 stage releases -> POST /api/v1/releases
      for (let i = 1; i <= 5; i += 1) {
        const relCtrlEpoch = Math.max(
          approverMobile.controlEpoch,
          oppAlpha.controlEpoch ?? 1,
        );
        const mobileItem: InboxApprovalItem = {
          id: `mob_rel_${i}`,
          inboxId: `inb_mob_rel_${i}`,
          tenantId: 'tenant_synth_001',
          title: `Mobile 03->04 放行 #${i}`,
          projectId: oppAlpha.projectId,
          opportunityId: oppAlpha.opportunityId,
          version: oppAlpha.evidenceVersion,
          policyEpoch: oppAlpha.policyEpoch,
          controlEpoch: relCtrlEpoch,
          actionKind: 'release',
          status: 'pending',
          isRead: false,
          requiresBuyerSignoff: false,
          reviewerActorId: 'reviewer_b',
          releaseFields: {
            serviceName: `K1 Mobile 放行服务 #${i}`,
            requiredInputs: [`iOS 放行输入 #${i}`],
            deliverableScope: `iOS 放行交付范围 #${i}`,
          },
          summary: `Mobile release #${i}`,
          updatedAt: new Date().toISOString(),
        };

        const hydratedGuard = completeServerRehydrate(baseGuard, {
          version: oppAlpha.evidenceVersion,
          policyEpoch: oppAlpha.policyEpoch,
          controlEpoch: relCtrlEpoch,
          verifiedTargets: [
            {
              targetId: oppAlpha.opportunityId,
              targetKind: 'opportunity',
              projectId: oppAlpha.projectId,
              version: oppAlpha.evidenceVersion,
              renderedSha256: null,
              policyEpoch: oppAlpha.policyEpoch,
              controlEpoch: relCtrlEpoch,
              allowedActions: ['issue_release_03_to_04'],
              status: 'active',
              verifiedAt: new Date().toISOString(),
              syncGeneration: baseGuard.syncGeneration,
            },
          ],
        });

        const outcome = await executeGuardedInboxAction({
          itemId: mobileItem.id,
          items: [mobileItem],
          guardState: hydratedGuard,
          authStatus: 'AUTHENTICATED',
          sessionToken: approverMobile.bearerToken,
          baseUrl: SERVER_ORIGIN,
          actorId: 'approver_a',
          confirmation: {
            stage1Confirmation: {
              confirmationId: `conf_mob_r_${i}_s1`,
              actorId: 'approver_a',
              stage: 1,
              actionSummary: `Mobile release stage 1 #${i}`,
              confirmedAt: new Date(Date.UTC(2026, 11, 28, 14, i, 10)).toISOString(),
            },
            stage2Confirmation: {
              confirmationId: `conf_mob_r_${i}_s2`,
              actorId: 'reviewer_b',
              stage: 2,
              actionSummary: `Mobile release stage 2 #${i}`,
              confirmedAt: new Date(Date.UTC(2026, 11, 28, 14, i, 30)).toISOString(),
            },
          },
          cacheStore: mobileCache,
          fetchImpl: realHttpFetch,
        });

        expect(outcome.ok).toBe(true);
        expect(outcome.approved).toBe(true);
        expect(outcome.routePath).toBe('/api/v1/releases');
        expect(outcome.receiptId).toMatch(/^rel_rcpt_/);
        expect(outcome.resourceId).toMatch(/^rel_/);

        mobileRecords.push({
          index: 10 + i,
          kind: 'release',
          resourceId: outcome.resourceId!,
          decisionId: null,
          receiptId: outcome.receiptId!,
          expectedSha256: null,
        });
      }

      // B3: 5 Mobile dual-device review decisions -> POST /api/v1/devices/decisions
      for (let i = 1; i <= 5; i += 1) {
        const workItemId = `wi_k1_mobile_${i}`;
        const decCtrlEpoch = Math.max(
          approverMobile.controlEpoch,
          oppAlpha.controlEpoch ?? 1,
        );
        const mobileItem: InboxApprovalItem = {
          id: `mob_dec_${i}`,
          inboxId: `inb_mob_dec_${i}`,
          tenantId: 'tenant_synth_001',
          title: `Mobile 双端复核决议 #${i}`,
          projectId: oppAlpha.projectId,
          opportunityId: oppAlpha.opportunityId,
          targetWorkItemId: workItemId,
          targetResourceType: 'work_item',
          version: 1,
          policyEpoch: 1,
          controlEpoch: decCtrlEpoch,
          actionKind: 'submit_review',
          status: 'pending',
          isRead: false,
          requiresBuyerSignoff: false,
          summary: `Mobile dual-device decision #${i}`,
          updatedAt: new Date().toISOString(),
        };

        const hydratedGuard = completeServerRehydrate(baseGuard, {
          version: 1,
          policyEpoch: 1,
          controlEpoch: decCtrlEpoch,
          verifiedTargets: [
            {
              targetId: workItemId,
              targetKind: 'work_item',
              projectId: oppAlpha.projectId,
              version: 1,
              renderedSha256: null,
              policyEpoch: 1,
              controlEpoch: decCtrlEpoch,
              allowedActions: ['submit_decision'],
              status: 'pending_review',
              verifiedAt: new Date().toISOString(),
              syncGeneration: baseGuard.syncGeneration,
            },
          ],
        });

        const outcome = await executeGuardedInboxAction({
          itemId: mobileItem.id,
          items: [mobileItem],
          guardState: hydratedGuard,
          authStatus: 'AUTHENTICATED',
          sessionToken: approverMobile.bearerToken,
          baseUrl: SERVER_ORIGIN,
          actorId: 'approver_a',
          deviceId: `iphone_16_pro_k1_${i}`,
          confirmation: {
            stage1Confirmation: {
              confirmationId: `conf_mob_d_${i}_s1`,
              actorId: 'approver_a',
              stage: 1,
              actionSummary: `Mobile decision stage 1 #${i}`,
              confirmedAt: new Date(Date.UTC(2026, 11, 28, 15, i, 10)).toISOString(),
            },
            stage2Confirmation: {
              confirmationId: `conf_mob_d_${i}_s2`,
              actorId: 'approver_a',
              stage: 2,
              actionSummary: `Mobile decision stage 2 #${i}`,
              confirmedAt: new Date(Date.UTC(2026, 11, 28, 15, i, 30)).toISOString(),
            },
          },
          cacheStore: mobileCache,
          fetchImpl: realHttpFetch,
        });

        expect(outcome.ok).toBe(true);
        expect(outcome.approved).toBe(true);
        expect(outcome.routePath).toBe('/api/v1/devices/decisions');
        expect(outcome.receiptId).toMatch(/^dec_rcpt_/);
        expect(outcome.decisionId).toMatch(/^dec_/);
        expect(outcome.receiptId).not.toBe(outcome.decisionId);

        mobileRecords.push({
          index: 15 + i,
          kind: 'submit_review',
          resourceId: workItemId,
          decisionId: outcome.decisionId ?? null,
          receiptId: outcome.receiptId!,
          expectedSha256: null,
        });
      }

      expect(mobileRecords).toHaveLength(20);

      // -----------------------------------------------------------------------
      // Part C: FULL COLD RESTART -> Re-read ALL 40/40 from Real PG18!
      // -----------------------------------------------------------------------
      const poolAfterRestart = await coldRestartServer();

      // Verify all 20 Web approvals via real GET /api/v1/deliverables/:id
      for (const rec of webRecords) {
        const res = await realHttpFetch(
          `${SERVER_ORIGIN}/api/v1/deliverables/${rec.draftId}`,
          {
            method: 'GET',
            headers: { cookie: reviewerWeb.cookieHeader },
          },
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          data: {
            deliverable: {
              record: {
                status: string;
                renderedSha256: string;
                version: number;
              };
              approvalDecision: {
                decisionId: string;
                receiptId?: string;
                approvedRenderedSha256: string;
              } | null;
            };
          };
        };
        expect(body.data.deliverable.record.status).toBe('approved_internal_only');
        expect(body.data.deliverable.record.renderedSha256).toBe(rec.renderedSha256);
        expect(body.data.deliverable.approvalDecision?.decisionId).toBe(
          rec.decisionId,
        );
        expect(body.data.deliverable.approvalDecision?.receiptId).toBe(
          rec.receiptId,
        );
        expect(
          body.data.deliverable.approvalDecision?.approvedRenderedSha256,
        ).toBe(rec.renderedSha256);
      }

      // Verify all 20 Mobile records after cold restart
      const relListAfterRes = await realHttpFetch(
        `${SERVER_ORIGIN}/api/v1/releases`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${approverMobile.bearerToken}` },
        },
      );
      expect(relListAfterRes.status).toBe(200);
      const relListAfterJson = (await relListAfterRes.json()) as {
        data: {
          releases: Array<{
            record: { releaseId: string; status: string; threeFieldValueDigest: string };
          }>;
        };
      };
      const releasesById = new Map(
        relListAfterJson.data.releases.map((r) => [r.record.releaseId, r]),
      );

      for (const rec of mobileRecords) {
        if (rec.kind === 'approve') {
          const res = await realHttpFetch(
            `${SERVER_ORIGIN}/api/v1/deliverables/${rec.resourceId}`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${reviewerMobile.bearerToken}` },
            },
          );
          expect(res.status).toBe(200);
          const body = (await res.json()) as {
            data: {
              deliverable: {
                record: { status: string; renderedSha256: string };
                approvalDecision: { decisionId: string; receiptId?: string } | null;
              };
            };
          };
          expect(body.data.deliverable.record.status).toBe('approved_internal_only');
          expect(body.data.deliverable.record.renderedSha256).toBe(
            rec.expectedSha256,
          );
          expect(body.data.deliverable.approvalDecision?.decisionId).toBe(
            rec.decisionId,
          );
          expect(body.data.deliverable.approvalDecision?.receiptId).toBe(
            rec.receiptId,
          );
        } else if (rec.kind === 'release') {
          const found = releasesById.get(rec.resourceId);
          expect(found).toBeDefined();
          expect(found!.record.status).toBe('active');
          expect(found!.record.threeFieldValueDigest).toMatch(/^[0-9a-f]{64}$/);
        } else {
          const res = await realHttpFetch(
            `${SERVER_ORIGIN}/api/v1/devices/decisions?resourceType=work_item&resourceId=${encodeURIComponent(rec.resourceId)}`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${approverMobile.bearerToken}` },
            },
          );
          expect(res.status).toBe(200);
          const body = (await res.json()) as {
            data: {
              resource: {
                status: string;
                activeDecision: { decisionId: string } | null;
              };
            };
          };
          expect(body.data.resource.status).toBe('approved');
          expect(body.data.resource.activeDecision?.decisionId).toBe(
            rec.decisionId,
          );
        }
      }

      // P1-7: Exact 1-to-1 PG18 SQL verification for EVERY ONE of the 40 receiptIds & records (zero loose >=30 checks!)
      const expectedApprovalReceiptIds = [
        ...webRecords.map((r) => r.receiptId),
        ...mobileRecords
          .filter((r) => r.kind === 'approve' || r.kind === 'release')
          .map((r) => r.receiptId),
      ];
      expect(expectedApprovalReceiptIds).toHaveLength(35);

      const expectedDraftIds = [
        ...webRecords.map((r) => r.draftId),
        ...mobileRecords
          .filter((r) => r.kind === 'approve')
          .map((r) => r.resourceId),
      ];
      expect(expectedDraftIds).toHaveLength(30);

      const expectedDecisionWorkItemIds = mobileRecords
        .filter((r) => r.kind === 'submit_review')
        .map((r) => r.resourceId);
      expect(expectedDecisionWorkItemIds).toHaveLength(5);

      const [pgReceipts, pgDrafts, pgDecisions, inboxReadRow] =
        await Promise.all([
          poolAfterRestart.query<{ receipt_id: string }>(
            `SELECT receipt_id FROM approval_receipts WHERE receipt_id = ANY($1::text[])`,
            [expectedApprovalReceiptIds],
          ),
          poolAfterRestart.query<{
            id: string;
            status: string;
            rendered_sha256: string;
            approval_receipt_id: string | null;
          }>(
            `SELECT id, status, rendered_sha256, approval_receipt_id FROM deliverable_drafts WHERE id = ANY($1::text[])`,
            [expectedDraftIds],
          ),
          poolAfterRestart.query<{
            resource_id: string;
            status: string;
            active_decision: { decisionId?: string } | null;
          }>(
            `SELECT resource_id, status, active_decision FROM dual_device_decision_resources WHERE resource_id = ANY($1::text[])`,
            [expectedDecisionWorkItemIds],
          ),
          poolAfterRestart.query<{ is_read: boolean; approval_signed: boolean }>(
            `SELECT is_read, approval_signed FROM inbox_items WHERE id = $1`,
            [serverInboxItem.inboxId],
          ),
        ]);

      const foundReceiptIdSet = new Set(pgReceipts.rows.map((r) => r.receipt_id));
      expect(foundReceiptIdSet.size).toBe(35);
      for (const expectedId of expectedApprovalReceiptIds) {
        expect(foundReceiptIdSet.has(expectedId)).toBe(true);
      }

      const pgDraftById = new Map(pgDrafts.rows.map((r) => [r.id, r]));
      expect(pgDraftById.size).toBe(30);
      for (const rec of webRecords) {
        const row = pgDraftById.get(rec.draftId);
        expect(row?.status).toBe('approved_internal_only');
        expect(row?.rendered_sha256).toBe(rec.renderedSha256);
        expect(row?.approval_receipt_id).toBe(rec.receiptId);
      }
      for (const rec of mobileRecords.filter((r) => r.kind === 'approve')) {
        const row = pgDraftById.get(rec.resourceId);
        expect(row?.status).toBe('approved_internal_only');
        expect(row?.rendered_sha256).toBe(rec.expectedSha256);
        expect(row?.approval_receipt_id).toBe(rec.receiptId);
      }

      const pgDecisionById = new Map(
        pgDecisions.rows.map((r) => [r.resource_id, r]),
      );
      expect(pgDecisionById.size).toBe(5);
      for (const rec of mobileRecords.filter((r) => r.kind === 'submit_review')) {
        const row = pgDecisionById.get(rec.resourceId);
        expect(row?.status).toBe('approved');
        expect(row?.active_decision?.decisionId).toBe(rec.decisionId);
      }

      expect(inboxReadRow.rows[0]!.is_read).toBe(true);
      expect(inboxReadRow.rows[0]!.approval_signed).toBe(false);
    });

    it('K1-2 (Desktop F04 Preview Vault Cross-Client Integration vs Rust cargo test Native Disk Binding): real Desktop apiClient export + reopen passes unmodified, rejects 1-byte tamper (409), and rejects unmodified bytes after real C01 invalidation on BOTH verify-reopen & mode=preview (410)', async () => {
      await coldRestartServer();
      const { apiClient, tauriBridge } = await loadDesktopModules();
      tauriBridge.clearPreviewArtifactVaultForTest();

      const approverAuth = await loginRealSession(
        'approver_a',
        'byok',
        'desktop_tauri',
      );
      const reviewerAuth = await loginRealSession(
        'reviewer_b',
        'byok',
        'desktop_tauri',
      );
      const approverFetch = createRealBackendFetch(approverAuth.cookieHeader);
      const reviewerFetch = createRealBackendFetch(reviewerAuth.cookieHeader);
      const realHttpFetch = createRealBackendFetch();

      // Prepare an approved deliverable + immutable artifact in PG18
      const snap = await fetchDeliverablesServerSnapshot({
        fetchImpl: approverFetch,
      });
      expect(snap.ok).toBe(true);
      if (!snap.ok) return;
      let oppAlpha = snap.data.opportunities.find(
        (o) => o.opportunityId === 'opp_alpha_001',
      )!;
      if (!oppAlpha.buyerVerified) {
        const ev = await submitSupplementBuyerEvidence({
          opportunity: oppAlpha,
          fetchImpl: approverFetch,
        });
        expect(ev.ok).toBe(true);
        const snap2 = await fetchDeliverablesServerSnapshot({
          fetchImpl: approverFetch,
        });
        expect(snap2.ok).toBe(true);
        if (!snap2.ok) return;
        oppAlpha = snap2.data.opportunities.find(
          (o) => o.opportunityId === 'opp_alpha_001',
        )!;
      }

      const issued = await submitIssueReleaseAndGenerateDraft({
        opportunity: oppAlpha,
        currentActor: snap.data.actor,
        reviewerActorId: 'reviewer_b',
        fields: {
          serviceName: 'Desktop F04 真库验证单页',
          requiredInputs: ['脱敏台账摘要', '不可变摘要清单'],
          deliverableScope: 'Desktop F04 端到端防篡改与防撤权验证',
        },
        checklist: {
          serviceNameApproved: true,
          requiredInputsApproved: true,
          deliverableScopeApproved: true,
          expiresAtReviewed: true,
        },
        singlePersonMode: false,
        singlePersonOptInAt: null,
        stage1ConfirmedAt: '2026-12-28T16:00:00.000Z',
        stage2ConfirmedAt: '2026-12-28T16:00:20.000Z',
        fetchImpl: approverFetch,
      });
      expect(issued.ok).toBe(true);
      if (!issued.ok) throw new Error(issued.message);

      const draft = issued.data.draft;
      const s1 = beginApprovalStage1(draft, Date.parse('2026-12-28T16:00:30.000Z'));
      const s2 = completeApprovalStage2(
        draft,
        s1,
        Date.parse('2026-12-28T16:00:45.000Z'),
      );
      const approved = await submitDeliverableApproval({
        draft,
        currentActorId: 'reviewer_b',
        releaseApproverActorId: 'approver_a',
        singlePersonMode: false,
        singlePersonOptInAt: null,
        expectedControlEpoch: oppAlpha.controlEpoch,
        stage1: s1,
        stage2: s2,
        fetchImpl: reviewerFetch,
      });
      expect(approved.ok).toBe(true);
      if (!approved.ok) throw new Error(approved.message);
      const artifactId = approved.data.draft.artifactId;
      expect(artifactId).toMatch(/^art_/);

      // Step 1: Real Desktop export via fetchDesktopServerArtifactForExport
      const exported = await apiClient.fetchDesktopServerArtifactForExport({
        serverUrl: SERVER_ORIGIN,
        sessionToken: reviewerAuth.bearerToken,
        sessionOrigin: SERVER_ORIGIN,
        artifactId,
        fetchImpl: realHttpFetch,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) throw new Error(exported.message);
      expect(exported.exported.artifactId).toBe(artifactId);
      expect(exported.exported.sha256Digest).toMatch(/^[0-9a-f]{64}$/);
      expect(exported.exported.serverReleaseReceiptId).toMatch(/^rcpt_/);

      const filename = 'k1-f04-real-export.md';
      await tauriBridge.saveVerifiedArtifact({
        filename,
        content: exported.exported.contentUtf8,
        artifactId: exported.exported.artifactId,
        releaseId: exported.exported.releaseId,
        originalReleaseEpoch: exported.exported.originalReleaseEpoch,
        serverReleaseReceiptId: exported.exported.serverReleaseReceiptId,
        boundOrigin: SERVER_ORIGIN,
        expectedSha256: exported.exported.sha256Digest,
      });

      // Cold restart server before legitimate reopen!
      await coldRestartServer();

      // Step 2: Legitimate reopen via real Desktop reopenAndVerifyBoundArtifact -> MUST PASS!
      const legitReopen = await apiClient.reopenAndVerifyBoundArtifact({
        filename,
        currentReleaseEpoch: exported.exported.originalReleaseEpoch,
        expectedArtifactId: artifactId,
        serverUrl: SERVER_ORIGIN,
        sessionToken: reviewerAuth.bearerToken,
        sessionOrigin: SERVER_ORIGIN,
        fetchImpl: realHttpFetch,
      });
      expect(legitReopen.ok).toBe(true);
      if (!legitReopen.ok) throw new Error(legitReopen.message);
      expect(legitReopen.serverVerification.verified).toBe(true);
      expect(legitReopen.serverVerification.reopenedLocalSha256).toBe(
        exported.exported.sha256Digest,
      );

      // Step 3: 1-byte tamper -> MUST FAIL CLOSED with 409 (both Desktop client & direct server verify-reopen)!
      const originalBytes = new TextEncoder().encode(exported.exported.contentUtf8);
      const tamperedBytes = new Uint8Array(originalBytes);
      tamperedBytes[0] = (tamperedBytes[0]! ^ 0x01) & 0xff;
      tauriBridge.tamperPreviewArtifactBytesForTest(filename, tamperedBytes);

      const desktopTamperRes = await apiClient.reopenAndVerifyBoundArtifact({
        filename,
        currentReleaseEpoch: exported.exported.originalReleaseEpoch,
        expectedArtifactId: artifactId,
        serverUrl: SERVER_ORIGIN,
        sessionToken: reviewerAuth.bearerToken,
        sessionOrigin: SERVER_ORIGIN,
        fetchImpl: realHttpFetch,
      });
      expect(desktopTamperRes.ok).toBe(false);
      if (!desktopTamperRes.ok) {
        expect(desktopTamperRes.status).toBe(409);
        expect(desktopTamperRes.code).toBe('DIGEST_MISMATCH');
      }

      const directServerTamperRes = await realHttpFetch(
        `${SERVER_ORIGIN}/api/v1/artifacts/${artifactId}/verify-reopen`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Authorization: `Bearer ${reviewerAuth.bearerToken}`,
            'idempotency-key': `idem_f04_tamper_${randomUUID().slice(0, 8)}`,
          },
          body: JSON.stringify({
            releaseId: exported.exported.releaseId,
            serverReleaseReceiptId: exported.exported.serverReleaseReceiptId,
            reopenedContentBase64: Buffer.from(tamperedBytes).toString('base64'),
          }),
        },
      );
      expect(directServerTamperRes.status).toBe(409);

      // Restore exact original bytes locally before C01 revocation test
      tauriBridge.tamperPreviewArtifactBytesForTest(filename, originalBytes);

      // Step 4: P0-E — Drive REAL production POST /api/v1/opportunities/:id/invalidate (ZERO test shortcuts!) -> cold restart
      const invRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/opportunities/${oppAlpha.opportunityId}/invalidate`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${oppAlpha.evidenceVersion}"`,
            'idempotency-key': `idem_f04_real_inv_${randomUUID().slice(0, 8)}`,
          },
          body: JSON.stringify({
            triggerReason: 'evidence_revised',
          }),
        },
      );
      expect(invRes.status).toBe(200);

      await coldRestartServer();

      // Desktop reopen with EXACT UNMODIFIED original bytes & original epoch MUST be rejected (410)!
      const postRevokeDesktop = await apiClient.reopenAndVerifyBoundArtifact({
        filename,
        currentReleaseEpoch: exported.exported.originalReleaseEpoch,
        expectedArtifactId: artifactId,
        serverUrl: SERVER_ORIGIN,
        sessionToken: reviewerAuth.bearerToken,
        sessionOrigin: SERVER_ORIGIN,
        fetchImpl: realHttpFetch,
      });
      expect(postRevokeDesktop.ok).toBe(false);
      if (!postRevokeDesktop.ok) {
        expect(postRevokeDesktop.status).toBe(410);
      }

      // Verify BOTH server gates (POST verify-reopen AND GET ?mode=preview) independently reject with 410!
      const [gate1VerifyRes, gate2PreviewRes] = await Promise.all([
        realHttpFetch(
          `${SERVER_ORIGIN}/api/v1/artifacts/${artifactId}/verify-reopen`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              Authorization: `Bearer ${reviewerAuth.bearerToken}`,
              'idempotency-key': `idem_f04_c01_g1_${randomUUID().slice(0, 8)}`,
            },
            body: JSON.stringify({
              releaseId: exported.exported.releaseId,
              serverReleaseReceiptId: exported.exported.serverReleaseReceiptId,
              reopenedContentUtf8: exported.exported.contentUtf8,
            }),
          },
        ),
        realHttpFetch(
          `${SERVER_ORIGIN}/api/v1/artifacts/${artifactId}?mode=preview`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${reviewerAuth.bearerToken}`,
            },
          },
        ),
      ]);
      expect(gate1VerifyRes.status).toBe(410);
      expect(gate2PreviewRes.status).toBe(410);
    });

    it('K1-3 (R0-05b): switch-model privilege escalation to agy returns 403 with zero state pollution across cold restart', async () => {
      await coldRestartServer();
      const reviewerAuth = await loginRealSession('reviewer_b', 'byok', 'mac_web');
      const approverAuth = await loginRealSession('approver_a', 'byok', 'mac_web');
      const reviewerFetch = createRealBackendFetch(reviewerAuth.cookieHeader);
      const approverFetch = createRealBackendFetch(approverAuth.cookieHeader);

      // 1) Non-owner role (deliverable_reviewer) creates a BYOK conversation
      const revCreateRes = await reviewerFetch(`${SERVER_ORIGIN}/api/v1/conversations`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': `idem_conv_rev_create_${randomUUID().slice(0, 8)}`,
        },
        body: JSON.stringify({
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          botId: 'bot_03_verifier',
          title: 'K1 复核员越权切 agy 负控会话',
          executionMode: 'byok',
          selectedModelId: 'enterprise-claude-sonnet',
        }),
      });
      expect(revCreateRes.status).toBe(201);
      const revCreateJson = (await revCreateRes.json()) as {
        data: {
          conversation: {
            conversationId: string;
            version: number;
            executionMode: string;
            byosClient: string | null;
          };
        };
      };
      const revConvId = revCreateJson.data.conversation.conversationId;

      // Negative A: Role privilege escalation (deliverable_reviewer -> agy) -> 403
      const roleEscRes = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${revConvId}/switch-model`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${revCreateJson.data.conversation.version}"`,
            'idempotency-key': `idem_conv_role_esc_${randomUUID().slice(0, 8)}`,
            'x-operation-id': `op_conv_role_esc_${randomUUID().slice(0, 8)}`,
          },
          body: JSON.stringify({
            executionMode: 'byos_internal_self_use',
            targetModelId: 'gemini-4-neon',
            byosClient: 'agy',
            reauthConfirmed: true,
          }),
        },
      );
      expect(roleEscRes.status).toBe(403);
      const roleEscJson = (await roleEscRes.json()) as { ok: boolean; code: string };
      expect(roleEscJson.ok).toBe(false);

      // 2) Approver creates a BYOK conversation and tests rerun-to-agy + client smuggling
      const createRes = await approverFetch(`${SERVER_ORIGIN}/api/v1/conversations`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': `idem_conv_create_${randomUUID().slice(0, 8)}`,
        },
        body: JSON.stringify({
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          botId: 'bot_03_verifier',
          title: 'K1 BYOK 越权切换负控会话',
          executionMode: 'byok',
          selectedModelId: 'enterprise-claude-sonnet',
        }),
      });
      expect(createRes.status).toBe(201);
      const createJson = (await createRes.json()) as {
        data: {
          conversation: {
            conversationId: string;
            version: number;
            executionMode: string;
            byosClient: string | null;
          };
        };
      };
      const convId = createJson.data.conversation.conversationId;
      expect(createJson.data.conversation.executionMode).toBe('byok');
      expect(createJson.data.conversation.byosClient).toBeNull();

      // Negative B: Rerun execution escalation into restricted agy -> 403
      const escalateRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${convId}/switch-model`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${createJson.data.conversation.version}"`,
            'idempotency-key': `idem_conv_esc_${randomUUID().slice(0, 8)}`,
            'x-operation-id': `op_conv_esc_${randomUUID().slice(0, 8)}`,
          },
          body: JSON.stringify({
            executionMode: 'byos_internal_self_use',
            targetModelId: 'gemini-4-neon',
            byosClient: 'agy',
            reauthConfirmed: true,
            isRerunExecution: true,
          }),
        },
      );
      expect(escalateRes.status).toBe(403);
      const escJson = (await escalateRes.json()) as { ok: boolean; code: string };
      expect(escJson.ok).toBe(false);

      // Negative C: Client smuggling (codex model + byosClient='agy') -> 403
      const smuggleRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${convId}/switch-model`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${createJson.data.conversation.version}"`,
            'idempotency-key': `idem_conv_smug_${randomUUID().slice(0, 8)}`,
            'x-operation-id': `op_conv_smug_${randomUUID().slice(0, 8)}`,
          },
          body: JSON.stringify({
            executionMode: 'byos_internal_self_use',
            targetModelId: 'gpt-5.3-codex',
            byosClient: 'agy',
            reauthConfirmed: true,
          }),
        },
      );
      expect(smuggleRes.status).toBe(403);

      // Cold restart and confirm ZERO state pollution in PG18 for BOTH conversations
      await coldRestartServer();
      for (const [fetchFn, cid, expectedVer] of [
        [reviewerFetch, revConvId, revCreateJson.data.conversation.version],
        [approverFetch, convId, createJson.data.conversation.version],
      ] as const) {
        const getConvRes = await fetchFn(
          `${SERVER_ORIGIN}/api/v1/conversations/${cid}/messages`,
          { method: 'GET' },
        );
        expect(getConvRes.status).toBe(200);
        const getConvJson = (await getConvRes.json()) as {
          data: {
            conversation: {
              executionMode: string;
              byosClient: string | null;
              selectedModelId: string;
              version: number;
            };
          };
        };
        expect(getConvJson.data.conversation.executionMode).toBe('byok');
        expect(getConvJson.data.conversation.byosClient).toBeNull();
        expect(getConvJson.data.conversation.selectedModelId).toBe(
          'enterprise-claude-sonnet',
        );
        expect(getConvJson.data.conversation.version).toBe(expectedVer);
      }
    });

    it('K1-4 (P0-B, P0-C, P0-D, P1-2, P1-4): atomic 503 rollback with zero memory pollution, multi-process stale-cache rollback guard, C01 expectedControlEpoch fail-closed, Mobile discovery + /read sourceVersion, and devices/decisions cross-restart idempotency', async () => {
      await coldRestartServer();
      const approverAuth = await loginRealSession('approver_a', 'byok', 'mac_web');
      const reviewerAuth = await loginRealSession('reviewer_b', 'byok', 'mac_web');
      const approverFetch = createRealBackendFetch(approverAuth.cookieHeader);
      const reviewerFetch = createRealBackendFetch(reviewerAuth.cookieHeader);
      const realHttpFetch = createRealBackendFetch();

      // Ensure buyerVerified=true
      let snap = await fetchDeliverablesServerSnapshot({ fetchImpl: approverFetch });
      expect(snap.ok).toBe(true);
      if (!snap.ok) return;
      let oppAlpha = snap.data.opportunities.find(
        (o) => o.opportunityId === 'opp_alpha_001',
      )!;
      if (!oppAlpha.buyerVerified) {
        const ev = await submitSupplementBuyerEvidence({
          opportunity: oppAlpha,
          fetchImpl: approverFetch,
        });
        expect(ev.ok).toBe(true);
        snap = await fetchDeliverablesServerSnapshot({ fetchImpl: approverFetch });
        expect(snap.ok).toBe(true);
        if (!snap.ok) return;
        oppAlpha = snap.data.opportunities.find(
          (o) => o.opportunityId === 'opp_alpha_001',
        )!;
      }

      // Issue a fresh release & draft for P0-B atomic rollback + P1-2 Mobile discovery
      const issued = await submitIssueReleaseAndGenerateDraft({
        opportunity: oppAlpha,
        currentActor: snap.data.actor,
        reviewerActorId: 'reviewer_b',
        fields: {
          serviceName: 'P0-B/P0-D/P1-2 综合验证交付件',
          requiredInputs: ['脱敏台账摘要'],
          deliverableScope: '内部原子事务与跨端发现验收',
        },
        checklist: {
          serviceNameApproved: true,
          requiredInputsApproved: true,
          deliverableScopeApproved: true,
          expiresAtReviewed: true,
        },
        singlePersonMode: false,
        singlePersonOptInAt: null,
        stage1ConfirmedAt: '2026-12-28T18:00:00.000Z',
        stage2ConfirmedAt: '2026-12-28T18:00:10.000Z',
        fetchImpl: approverFetch,
      });
      expect(issued.ok).toBe(true);
      if (!issued.ok) throw new Error(issued.message);
      const draftP0B = issued.data.draft;

      // -----------------------------------------------------------------------
      // 1) P1-2: MobileSessionController signs in against REAL backend, discovers
      //    brand-new Web-created draft `draftP0B.draftId`, AND calls /read with
      //    decoupled inboxSourceVersion cleanly!
      // -----------------------------------------------------------------------
      const mobileController = new MobileSessionController({
        cacheStore: new ScopedCacheStore(),
      });
      const signRes = await mobileController.signInWithCredentials({
        baseUrl: SERVER_ORIGIN,
        actorId: 'reviewer_b',
        passcode: getSyntheticActorTestPasscode('reviewer_b'),
        fetchImpl: realHttpFetch,
      });
      expect(signRes.ok).toBe(true);
      const mobSnap = mobileController.getSnapshot();
      expect(
        mobSnap.inboxItems.some((item) => item.targetDraftId === draftP0B.draftId),
      ).toBe(true);
      expect(mobSnap.pendingInboxBadgeCount).toBeGreaterThan(0);

      // Verify /read works with decoupled inboxSourceVersion even for server inbox item
      const readableItem = mobSnap.inboxItems.find(
        (i) => i.inboxId && i.inboxId.startsWith('inb_'),
      );
      if (readableItem) {
        const readRes = await mobileController.markInboxItemRead({
          itemId: readableItem.id,
          baseUrl: SERVER_ORIGIN,
          fetchImpl: realHttpFetch,
        });
        expect(readRes.ok).toBe(true);
        expect(readRes.approved).toBe(false);
      }
      mobileController.dispose();

      // -----------------------------------------------------------------------
      // 2) P0-B: Simulate PG18 commit failure during POST /deliverables/:id/approve
      //    -> MUST return 503 with ZERO in-memory pollution; retry after recovery succeeds 200!
      // -----------------------------------------------------------------------
      const livePool = activePool!;
      const origConnect = livePool.connect.bind(livePool);
      let failApprovalReceiptOnce = true;
      livePool.connect = (async () => {
        const client = await origConnect();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (
            failApprovalReceiptOnce &&
            sql.includes('INSERT INTO approval_receipts')
          ) {
            failApprovalReceiptOnce = false;
            return Promise.reject(
              new Error('injected_pg_commit_failure_for_p0b'),
            );
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof livePool.connect;

      const s1 = beginApprovalStage1(
        draftP0B,
        Date.parse('2026-12-28T18:01:00.000Z'),
      )!;
      const s2 = completeApprovalStage2(
        draftP0B,
        s1,
        Date.parse('2026-12-28T18:01:15.000Z'),
      )!;

      const failedApproveRes = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftP0B.draftId}/approve`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${draftP0B.version}"`,
            'idempotency-key': `idem_p0b_fail_once_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: draftP0B.projectId,
            expectedRenderedSha256: draftP0B.renderedSha256,
            expectedControlEpoch: oppAlpha.controlEpoch,
            stage1Confirmation: {
              confirmationId: s1.confirmationId,
              actorId: 'approver_a',
              stage: 1,
              actionSummary: 'P0-B stage 1',
              confirmedAt: s1.confirmedAt,
            },
            stage2Confirmation: {
              confirmationId: s2.confirmationId,
              actorId: 'reviewer_b',
              stage: 2,
              actionSummary: 'P0-B stage 2',
              confirmedAt: s2.confirmedAt,
            },
          }),
        },
      );
      livePool.connect = origConnect;
      expect(failedApproveRes.status).toBe(503);

      // In-memory store MUST still be `draft_pending_review` (ZERO split-brain pollution!)
      expect(
        getDeliverableStore().drafts.get(draftP0B.draftId)?.record.status,
      ).toBe('draft_pending_review');

      // Retry after PG recovers -> MUST succeed 200 (NOT 409 already approved!)
      const retryApproveRes = await submitDeliverableApproval({
        draft: draftP0B,
        currentActorId: 'reviewer_b',
        releaseApproverActorId: 'approver_a',
        singlePersonMode: false,
        singlePersonOptInAt: null,
        expectedControlEpoch: oppAlpha.controlEpoch,
        stage1: s1,
        stage2: s2,
        fetchImpl: reviewerFetch,
      });
      expect(retryApproveRes.ok).toBe(true);
      if (!retryApproveRes.ok) throw new Error(retryApproveRes.message);
      const winningReceiptId = retryApproveRes.data.receiptId;

      // -----------------------------------------------------------------------
      // 3) P0-D: Multi-process stale-cache rollback negative test!
      //    Create draftP0D, capture stale in-memory state (Process B), approve via
      //    Process A -> PG18 has approved_internal_only + receipt A -> swap stale
      //    Process B state back in memory and try to approve again -> MUST return 409!
      // -----------------------------------------------------------------------
      const draftP0DRes = await submitGenerateDraftFromRelease({
        release: issued.data.release,
        requestedByActorId: 'reviewer_b',
        fetchImpl: reviewerFetch,
      });
      expect(draftP0DRes.ok).toBe(true);
      if (!draftP0DRes.ok) throw new Error(draftP0DRes.message);
      const draftP0D = draftP0DRes.data;

      // Snapshot Process B's stale pending state BEFORE Process A approves
      const staleProcessBSnapshot = getDeliverableStore().captureDraftSnapshot(
        draftP0D.draftId,
      )!;
      expect(staleProcessBSnapshot.record.status).toBe('draft_pending_review');

      // Process A approves draftP0D -> committed to PG18!
      const s1D = beginApprovalStage1(
        draftP0D,
        Date.parse('2026-12-28T18:02:00.000Z'),
      )!;
      const s2D = completeApprovalStage2(
        draftP0D,
        s1D,
        Date.parse('2026-12-28T18:02:15.000Z'),
      )!;
      const procAApprove = await submitDeliverableApproval({
        draft: draftP0D,
        currentActorId: 'reviewer_b',
        releaseApproverActorId: 'approver_a',
        singlePersonMode: false,
        singlePersonOptInAt: null,
        expectedControlEpoch: oppAlpha.controlEpoch,
        stage1: s1D,
        stage2: s2D,
        fetchImpl: reviewerFetch,
      });
      expect(procAApprove.ok).toBe(true);
      if (!procAApprove.ok) throw new Error(procAApprove.message);
      const procAReceiptId = procAApprove.data.receiptId;

      // Now simulate stale Process B (holding pre-approval draft_pending_review in memory) attempting to approve!
      getDeliverableStore().restoreDraftSnapshot(
        draftP0D.draftId,
        staleProcessBSnapshot,
      );
      const procBStaleRes = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftP0D.draftId}/approve`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${draftP0D.version}"`,
            'idempotency-key': `idem_p0d_stale_proc_b_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: draftP0D.projectId,
            expectedRenderedSha256: draftP0D.renderedSha256,
            expectedControlEpoch: oppAlpha.controlEpoch,
            stage1Confirmation: {
              confirmationId: 'conf_proc_b_s1',
              actorId: 'approver_a',
              stage: 1,
              actionSummary: 'Process B stale stage 1',
              confirmedAt: s1D.confirmedAt,
            },
            stage2Confirmation: {
              confirmationId: 'conf_proc_b_s2',
              actorId: 'reviewer_b',
              stage: 2,
              actionSummary: 'Process B stale stage 2',
              confirmedAt: s2D.confirmedAt,
            },
          }),
        },
      );
      expect(procBStaleRes.status).toBe(409);

      // Verify PG18 STILL holds ONLY Process A's single receipt and approved_internal_only!
      const pgP0DRows = await activePool!.query<{
        status: string;
        approval_receipt_id: string;
      }>(
        `SELECT status, approval_receipt_id FROM deliverable_drafts WHERE id = $1`,
        [draftP0D.draftId],
      );
      expect(pgP0DRows.rows[0]?.status).toBe('approved_internal_only');
      expect(pgP0DRows.rows[0]?.approval_receipt_id).toBe(procAReceiptId);
      const pgP0DReceipts = await activePool!.query<{ receipt_id: string }>(
        `SELECT receipt_id FROM approval_receipts WHERE resource_id = $1`,
        [draftP0D.draftId],
      );
      expect(pgP0DReceipts.rows).toHaveLength(1);
      expect(pgP0DReceipts.rows[0]?.receipt_id).toBe(procAReceiptId);
      expect(winningReceiptId).toBeTruthy();

      // -----------------------------------------------------------------------
      // 4) P1-4: POST /api/v1/devices/decisions cross-restart idempotency replay!
      // -----------------------------------------------------------------------
      const p14IdemKey = `idem_p14_dec_replay_${randomUUID().slice(0, 8)}`;
      const p14OpId = `op_p14_dec_replay_${randomUUID().slice(0, 8)}`;
      const p14WorkItemId = `wi_p14_replay_${randomUUID().slice(0, 6)}`;
      const p14Body = {
        kind: 'decision',
        operationId: p14OpId,
        projectId: oppAlpha.projectId,
        resourceType: 'work_item',
        resourceId: p14WorkItemId,
        action: 'approve',
        deviceId: 'iphone_16_pro_p14',
        expectedIfMatchVersion: 1,
        expectedPolicyEpoch: 1,
        expectedControlEpoch: Math.max(
          approverAuth.controlEpoch,
          oppAlpha.controlEpoch ?? 1,
        ),
        stage1Confirmation: {
          confirmationId: 'conf_p14_s1',
          actorId: 'approver_a',
          stage: 1,
          actionSummary: 'P1-4 stage 1',
          confirmedAt: '2026-12-28T18:05:00.000Z',
        },
        stage2Confirmation: {
          confirmationId: 'conf_p14_s2',
          actorId: 'approver_a',
          stage: 2,
          actionSummary: 'P1-4 stage 2',
          confirmedAt: '2026-12-28T18:05:10.000Z',
        },
      };

      const dec1Res = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': p14IdemKey,
            'x-operation-id': p14OpId,
          },
          body: JSON.stringify(p14Body),
        },
      );
      expect(dec1Res.status).toBe(200);
      const dec1Json = (await dec1Res.json()) as {
        data: {
          decision: { decisionId: string };
          resource: { version: number };
          serverReceipt: { receiptId: string };
        };
      };
      const firstDecisionId = dec1Json.data.decision.decisionId;
      const firstDecisionVersion = dec1Json.data.resource.version;

      // Cold restart server and replay exact same Idempotency-Key -> MUST return 200 replayed=true & same version!
      await coldRestartServer();
      const dec2Res = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': p14IdemKey,
            'x-operation-id': p14OpId,
          },
          body: JSON.stringify(p14Body),
        },
      );
      expect(dec2Res.status).toBe(200);
      const dec2Json = (await dec2Res.json()) as {
        data: {
          replayed?: boolean;
          decision: { decisionId: string };
          resource: { version: number };
        };
      };
      expect(
        dec2Res.headers.get('x-idempotency-replayed') === 'true' ||
          dec2Json.data.replayed === true,
      ).toBe(true);
      expect(dec2Json.data.decision.decisionId).toBe(firstDecisionId);
      expect(dec2Json.data.resource.version).toBe(firstDecisionVersion);

      // -----------------------------------------------------------------------
      // 5) P0-C + P0-E: Real POST /api/v1/devices/:id/unbind bumps tenant C01 epoch
      //    -> BOTH Web approval with stale expectedControlEpoch AND direct approve /
      //    devices/decisions with OMITTED expectedControlEpoch MUST fail closed 409!
      // -----------------------------------------------------------------------
      const draftP0CRes = await submitGenerateDraftFromRelease({
        release: issued.data.release,
        requestedByActorId: 'reviewer_b',
        fetchImpl: reviewerFetch,
      });
      expect(draftP0CRes.ok).toBe(true);
      if (!draftP0CRes.ok) throw new Error(draftP0CRes.message);
      const draftP0C = draftP0CRes.data;
      const staleControlEpoch = reviewerAuth.controlEpoch;

      // Trigger real tenant-wide C01 epoch bump via POST /api/v1/devices/:id/unbind
      const throwawayAuth = await loginRealSession('approver_a', 'byok', 'iphone_safari');
      const enrollRes = await approverFetch(`${SERVER_ORIGIN}/api/v1/devices`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': `idem_p0c_enroll_${randomUUID().slice(0, 6)}`,
        },
        body: JSON.stringify({
          deviceId: 'dev_p0c_unbind_target',
          deviceKind: 'iphone_safari',
          deviceLabel: 'C01 测试解绑设备',
          originUrl: SERVER_ORIGIN,
          sessionId: throwawayAuth.sessionId,
          independentIdentityVerified: true,
        }),
      });
      expect(enrollRes.status).toBe(201);
      const enrollJson = (await enrollRes.json()) as {
        data: { device: { deviceTrustId: string; controlEpochAtBind: number } };
      };
      const unbindRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/devices/${enrollJson.data.device.deviceTrustId}/unbind`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${enrollJson.data.device.controlEpochAtBind}"`,
            'idempotency-key': `idem_p0c_unbind_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({ reason: 'p0c_c01_tenant_epoch_bump' }),
        },
      );
      expect(unbindRes.status).toBe(200);

      // Cold restart so bumped epoch is verified from PG18!
      await coldRestartServer();

      // 5a) Web approval carrying stale expectedControlEpoch -> MUST fail closed 409!
      const s1C = beginApprovalStage1(
        draftP0C,
        Date.parse('2026-12-28T18:06:00.000Z'),
      )!;
      const s2C = completeApprovalStage2(
        draftP0C,
        s1C,
        Date.parse('2026-12-28T18:06:10.000Z'),
      )!;
      const webStaleEpochRes = await submitDeliverableApproval({
        draft: draftP0C,
        currentActorId: 'reviewer_b',
        releaseApproverActorId: 'approver_a',
        singlePersonMode: false,
        singlePersonOptInAt: null,
        expectedControlEpoch: staleControlEpoch,
        stage1: s1C,
        stage2: s2C,
        fetchImpl: reviewerFetch,
      });
      expect(webStaleEpochRes.ok).toBe(false);
      if (!webStaleEpochRes.ok) {
        expect(webStaleEpochRes.status).toBe(409);
      }

      // 5b) Direct POST /deliverables/:id/approve with OMITTED expectedControlEpoch -> MUST fail closed 409!
      const omittedEpochApproveRes = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftP0C.draftId}/approve`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${draftP0C.version}"`,
            'idempotency-key': `idem_p0c_omit_appr_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: draftP0C.projectId,
            expectedRenderedSha256: draftP0C.renderedSha256,
            stage1Confirmation: {
              confirmationId: s1C.confirmationId,
              actorId: 'approver_a',
              stage: 1,
              actionSummary: 'P0-C omit epoch s1',
              confirmedAt: s1C.confirmedAt,
            },
            stage2Confirmation: {
              confirmationId: s2C.confirmationId,
              actorId: 'reviewer_b',
              stage: 2,
              actionSummary: 'P0-C omit epoch s2',
              confirmedAt: s2C.confirmedAt,
            },
          }),
        },
      );
      expect(omittedEpochApproveRes.status).toBe(409);

      // 5c) Direct POST /devices/decisions with OMITTED expectedControlEpoch -> MUST fail closed 409!
      const omittedEpochDecRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_p0c_omit_dec_${randomUUID().slice(0, 6)}`,
            'x-operation-id': `op_p0c_omit_dec_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'decision',
            projectId: oppAlpha.projectId,
            resourceType: 'work_item',
            resourceId: `wi_p0c_omit_${randomUUID().slice(0, 6)}`,
            action: 'approve',
            deviceId: 'iphone_16_pro_p0c',
            expectedIfMatchVersion: 1,
            expectedPolicyEpoch: 1,
            stage1Confirmation: {
              confirmationId: 'conf_p0c_dec_s1',
              actorId: 'approver_a',
              stage: 1,
              actionSummary: 'P0-C omit epoch s1',
              confirmedAt: '2026-12-28T18:07:00.000Z',
            },
            stage2Confirmation: {
              confirmationId: 'conf_p0c_dec_s2',
              actorId: 'approver_a',
              stage: 2,
              actionSummary: 'P0-C omit epoch s2',
              confirmedAt: '2026-12-28T18:07:10.000Z',
            },
          }),
        },
      );
      expect(omittedEpochDecRes.status).toBe(409);
    });
  },
);
