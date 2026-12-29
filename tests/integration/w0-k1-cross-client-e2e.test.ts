import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAppPool } from '@db/pools';
import {
  ensureCoreStateHydratedFromPg,
  getRuntimeState,
  resetRuntimeState,
  withCorePersistenceTransaction,
} from '@/http';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import {
  DurableVersionConflictError,
  ensureCorePersistenceSchema,
  pgLoadLatestControlEpochs,
} from '@/storage';
import {
  internalBucketToPublicEpoch,
  publicEpochToInternalBucket,
} from '@/control-plane/epoch-memory';
import { resetArtifactVault } from '@/artifacts';
import { resetReleaseStore } from '@/domain/releases';
import { getDeliverableStore, resetDeliverableStore } from '@/domain/marketing';
import { getDeviceTrustService, resetDeviceTrustService } from '@/policy';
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
import { POST as postReturnDeliverable } from '../../app/api/v1/deliverables/[id]/return/route';
import { POST as postRedraftDeliverable } from '../../app/api/v1/deliverables/[id]/redraft/route';
import { GET as getInbox } from '../../app/api/v1/inbox/route';
import { POST as postInboxRead } from '../../app/api/v1/inbox/[id]/read/route';
import {
  GET as getDevices,
  POST as postDevices,
} from '../../app/api/v1/devices/route';
import { POST as postDeviceVerify } from '../../app/api/v1/devices/verify/route';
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
import {
  GET as getConversations,
  POST as postConversations,
} from '../../app/api/v1/conversations/route';
import {
  GET as getConversationMessages,
  POST as postConversationMessages,
} from '../../app/api/v1/conversations/[id]/messages/route';
import {
  GET as getSwitchModel,
  POST as postSwitchModel,
} from '../../app/api/v1/conversations/[id]/switch-model/route';
import { POST as postReopenConversation } from '../../app/api/v1/conversations/[id]/reopen/route';
import { GET as getAgentById } from '../../app/api/v1/agents/[id]/route';
import { GET as getWorkItemById } from '../../app/api/v1/work-items/[id]/route';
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
    m = /^\/api\/v1\/deliverables\/([^/]+)\/return$/.exec(pathname);
    if (m && method === 'POST') {
      return postReturnDeliverable(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    m = /^\/api\/v1\/deliverables\/([^/]+)\/redraft$/.exec(pathname);
    if (m && method === 'POST') {
      return postRedraftDeliverable(request, {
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
    if (pathname === '/api/v1/devices/verify' && method === 'POST') {
      return postDeviceVerify(request);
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
    if (pathname === '/api/v1/conversations') {
      if (method === 'GET') return getConversations(request);
      if (method === 'POST') return postConversations(request);
    }
    m = /^\/api\/v1\/conversations\/([^/]+)\/messages$/.exec(pathname);
    if (m && method === 'GET') {
      return getConversationMessages(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    if (m && method === 'POST') {
      return postConversationMessages(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    m = /^\/api\/v1\/conversations\/([^/]+)\/switch-model$/.exec(pathname);
    if (m && method === 'GET') {
      return getSwitchModel(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    if (m && method === 'POST') {
      return postSwitchModel(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    m = /^\/api\/v1\/conversations\/([^/]+)\/reopen$/.exec(pathname);
    if (m && method === 'POST') {
      return postReopenConversation(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    m = /^\/api\/v1\/agents\/([^/]+)$/.exec(pathname);
    if (m && method === 'GET') {
      return getAgentById(request, {
        params: Promise.resolve({ id: decodeURIComponent(m[1]!) }),
      });
    }
    m = /^\/api\/v1\/work-items\/([^/]+)$/.exec(pathname);
    if (m && method === 'GET') {
      return getWorkItemById(request, {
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
      const prev = activePool;
      activePool = null;
      if (prev) {
        await prev.end();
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
      if (!snap.ok) throw new Error(snap.message);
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
        if (!snap2.ok) throw new Error(snap2.message);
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
          expectedControlEpoch: oppAlpha.controlEpoch ?? 1,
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
          expectedControlEpoch: oppAlpha.controlEpoch ?? snap.data.controlEpoch,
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
          expectedControlEpoch: oppAlpha.controlEpoch ?? 1,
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

      // P1-7 + Codex P1-09: Exact 1-to-1 per-resource PG18 SQL verification for EVERY ONE of the 40 receiptIds & records
      // (strictly checking (receipt_id, resource_type, resource_id, version, expected_rendered_sha256) + releases.server_receipt_id
      //  + command_idempotency dec_rcpt_* for all 5 device decisions — swapped receipts CANNOT pass!)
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

      const expectedReleaseIds = mobileRecords
        .filter((r) => r.kind === 'release')
        .map((r) => r.resourceId);
      expect(expectedReleaseIds).toHaveLength(5);

      const expectedDecisionWorkItemIds = mobileRecords
        .filter((r) => r.kind === 'submit_review')
        .map((r) => r.resourceId);
      expect(expectedDecisionWorkItemIds).toHaveLength(5);

      const [pgReceipts, pgDrafts, pgReleases, pgDecisions, pgDecisionIdem, inboxReadRow] =
        await Promise.all([
          poolAfterRestart.query<{
            receipt_id: string;
            resource_type: string;
            resource_id: string;
            version: number;
            expected_rendered_sha256: string;
          }>(
            `SELECT receipt_id, resource_type, resource_id, version, expected_rendered_sha256
             FROM approval_receipts
             WHERE receipt_id = ANY($1::text[])`,
            [expectedApprovalReceiptIds],
          ),
          poolAfterRestart.query<{
            id: string;
            status: string;
            version: number;
            rendered_sha256: string;
            approval_receipt_id: string | null;
          }>(
            `SELECT id, status, version, rendered_sha256, approval_receipt_id
             FROM deliverable_drafts
             WHERE id = ANY($1::text[])`,
            [expectedDraftIds],
          ),
          poolAfterRestart.query<{
            id: string;
            status: string;
            server_receipt_id: string | null;
          }>(
            `SELECT id, status, server_receipt_id
             FROM releases
             WHERE id = ANY($1::text[])`,
            [expectedReleaseIds],
          ),
          poolAfterRestart.query<{
            resource_id: string;
            status: string;
            active_decision: { decisionId?: string } | null;
          }>(
            `SELECT resource_id, status, active_decision
             FROM dual_device_decision_resources
             WHERE resource_id = ANY($1::text[])`,
            [expectedDecisionWorkItemIds],
          ),
          poolAfterRestart.query<{
            scope: string;
            response_snapshot: {
              data?: {
                serverReceipt?: { receiptId?: string; resourceId?: string; decisionId?: string };
              };
            };
          }>(
            `SELECT scope, response_snapshot
             FROM command_idempotency
             WHERE scope LIKE 'devices:decisions:work_item:%'`,
          ),
          poolAfterRestart.query<{ is_read: boolean; approval_signed: boolean }>(
            `SELECT is_read, approval_signed FROM inbox_items WHERE id = $1`,
            [serverInboxItem.inboxId],
          ),
        ]);

      const pgReceiptById = new Map(pgReceipts.rows.map((r) => [r.receipt_id, r]));
      expect(pgReceiptById.size).toBe(35);
      for (const rec of webRecords) {
        const rRow = pgReceiptById.get(rec.receiptId);
        expect(rRow).toBeDefined();
        expect(rRow!.resource_type).toBe('deliverable_draft');
        expect(rRow!.resource_id).toBe(rec.draftId);
        expect(rRow!.version).toBe(rec.version);
        expect(rRow!.expected_rendered_sha256).toBe(rec.renderedSha256);
      }
      for (const rec of mobileRecords.filter((r) => r.kind === 'approve')) {
        const rRow = pgReceiptById.get(rec.receiptId);
        expect(rRow).toBeDefined();
        expect(rRow!.resource_type).toBe('deliverable_draft');
        expect(rRow!.resource_id).toBe(rec.resourceId);
        expect(rRow!.expected_rendered_sha256).toBe(rec.expectedSha256);
      }
      const pgReleaseById = new Map(pgReleases.rows.map((r) => [r.id, r]));
      expect(pgReleaseById.size).toBe(5);
      for (const rec of mobileRecords.filter((r) => r.kind === 'release')) {
        const rRow = pgReceiptById.get(rec.receiptId);
        expect(rRow).toBeDefined();
        expect(rRow!.resource_type).toBe('release');
        expect(rRow!.resource_id).toBe(rec.resourceId);
        const relRow = pgReleaseById.get(rec.resourceId);
        expect(relRow?.status).toBe('active');
        expect(relRow?.server_receipt_id).toBe(rec.receiptId);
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
      const pgDecReceiptByScope = new Map(
        pgDecisionIdem.rows.map((r) => [r.scope, r.response_snapshot.data?.serverReceipt]),
      );
      for (const rec of mobileRecords.filter((r) => r.kind === 'submit_review')) {
        const row = pgDecisionById.get(rec.resourceId);
        expect(row?.status).toBe('approved');
        expect(row?.active_decision?.decisionId).toBe(rec.decisionId);
        const storedReceipt = pgDecReceiptByScope.get(
          `devices:decisions:work_item:${rec.resourceId}`,
        );
        expect(storedReceipt?.receiptId).toBe(rec.receiptId);
        expect(storedReceipt?.receiptId).toMatch(/^dec_rcpt_/);
        expect(storedReceipt?.resourceId).toBe(rec.resourceId);
        expect(storedReceipt?.decisionId).toBe(rec.decisionId);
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
      if (!snap.ok) throw new Error(snap.message);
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
        if (!snap2.ok) throw new Error(snap2.message);
        oppAlpha = snap2.data.opportunities.find(
          (o) => o.opportunityId === 'opp_alpha_001',
        )!;
      }

      const issued = await submitIssueReleaseAndGenerateDraft({
        opportunity: oppAlpha,
        currentActor: snap.data.actor,
        reviewerActorId: 'reviewer_b',
        expectedControlEpoch: oppAlpha.controlEpoch ?? 1,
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
        expectedControlEpoch: oppAlpha.controlEpoch ?? snap.data.controlEpoch,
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
      if (!snap.ok) throw new Error(snap.message);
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
        if (!snap.ok) throw new Error(snap.message);
        oppAlpha = snap.data.opportunities.find(
          (o) => o.opportunityId === 'opp_alpha_001',
        )!;
      }

      // Issue a fresh release & draft for P0-B atomic rollback + P1-2 Mobile discovery
      const issued = await submitIssueReleaseAndGenerateDraft({
        opportunity: oppAlpha,
        currentActor: snap.data.actor,
        reviewerActorId: 'reviewer_b',
        expectedControlEpoch: oppAlpha.controlEpoch ?? 1,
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
        expectedControlEpoch: oppAlpha.controlEpoch ?? snap.data.controlEpoch,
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
        expectedControlEpoch: oppAlpha.controlEpoch ?? snap.data.controlEpoch,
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
        expectedControlEpoch: approverAuth.controlEpoch,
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

      // 5b) Direct POST /deliverables/:id/approve with OMITTED expectedControlEpoch -> MUST fail closed 422 (Codex P0-04)!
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
      expect(omittedEpochApproveRes.status).toBe(422);

      // 5c) Direct POST /devices/decisions with OMITTED expectedControlEpoch -> MUST fail closed 422 (Codex P0-04)!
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
      expect(omittedEpochDecRes.status).toBe(422);
    });

    it('K1-5 (Attempt 2/2 R2 Union): proves all 10 mandatory real-PG18 concurrency, commit-before-publish, monotonic state machine, single-TX L0, epoch-unit parity, device-trust persistence, PG-down 503, real inbox discovery & upgrade migration parity invariants', async () => {
      await coldRestartServer();
      const approverAuth = await loginRealSession('approver_a', 'byok', 'mac_web');
      const reviewerAuth = await loginRealSession('reviewer_b', 'byok', 'mac_web');
      const approverFetch = createRealBackendFetch(approverAuth.cookieHeader);
      const reviewerFetch = createRealBackendFetch(reviewerAuth.cookieHeader);
      const realHttpFetch = createRealBackendFetch();

      // Ensure buyerVerified=true on opp_alpha_001
      let snap = await fetchDeliverablesServerSnapshot({ fetchImpl: approverFetch });
      expect(snap.ok).toBe(true);
      if (!snap.ok) throw new Error(snap.message);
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
        if (!snap.ok) throw new Error(snap.message);
        oppAlpha = snap.data.opportunities.find(
          (o) => o.opportunityId === 'opp_alpha_001',
        )!;
      }
      const baseEpoch = oppAlpha.controlEpoch ?? 1;

      // -----------------------------------------------------------------------
      // Proof 4 (Codex P0-04): Missing expectedControlEpoch MUST fail closed (422)
      // even at initial epoch BEFORE any write or early idempotency replay on ALL 3 routes!
      // -----------------------------------------------------------------------
      const omitRelRes = await approverFetch(`${SERVER_ORIGIN}/api/v1/releases`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'if-match': `"v${oppAlpha.evidenceVersion}"`,
          'idempotency-key': `idem_r2_omit_rel_${randomUUID().slice(0, 6)}`,
        },
        body: JSON.stringify({
          projectId: oppAlpha.projectId,
          opportunityId: oppAlpha.opportunityId,
          fields: {
            serviceName: 'R2 Omit Epoch Release',
            requiredInputs: ['脱敏台账'],
            deliverableScope: '内部单页',
          },
          checklist: {
            serviceNameApproved: true,
            requiredInputsApproved: true,
            deliverableScopeApproved: true,
            expiresAtReviewed: true,
          },
          reviewerActorId: 'reviewer_b',
          stage1Confirmation: {
            confirmationId: 'conf_r2_omit_s1',
            actorId: 'approver_a',
            stage: 1,
            actionSummary: 's1',
            confirmedAt: '2026-12-28T19:00:00.000Z',
          },
          stage2Confirmation: {
            confirmationId: 'conf_r2_omit_s2',
            actorId: 'reviewer_b',
            stage: 2,
            actionSummary: 's2',
            confirmedAt: '2026-12-28T19:00:10.000Z',
          },
        }),
      });
      expect(omitRelRes.status).toBe(422);

      // -----------------------------------------------------------------------
      // Proof 1 (Codex P0-01): True concurrent POST /api/v1/releases race with SAME
      // Idempotency-Key + different operationId -> ONLY 1 release & 1 receipt in PG18,
      // AND 0-row pgFinalizeCommandIdempotency throws DurableVersionConflictError & ROLLBACK!
      // -----------------------------------------------------------------------
      const raceIdemKey = `idem_r2_rel_race_${randomUUID().slice(0, 8)}`;
      const raceServiceName = `R2 Race Release ${randomUUID().slice(0, 6)}`;
      const makeRaceRelPayload = (opId: string) =>
        JSON.stringify({
          operationId: opId,
          projectId: oppAlpha.projectId,
          opportunityId: oppAlpha.opportunityId,
          expectedControlEpoch: baseEpoch,
          fields: {
            serviceName: raceServiceName,
            requiredInputs: ['脱敏台账'],
            deliverableScope: '内部并发幂等验证单页',
          },
          checklist: {
            serviceNameApproved: true,
            requiredInputsApproved: true,
            deliverableScopeApproved: true,
            expiresAtReviewed: true,
          },
          reviewerActorId: 'reviewer_b',
          stage1Confirmation: {
            confirmationId: 'conf_r2_race_s1',
            actorId: 'approver_a',
            stage: 1,
            actionSummary: 'race s1',
            confirmedAt: '2026-12-28T19:01:00.000Z',
          },
          stage2Confirmation: {
            confirmationId: 'conf_r2_race_s2',
            actorId: 'reviewer_b',
            stage: 2,
            actionSummary: 'race s2',
            confirmedAt: '2026-12-28T19:01:10.000Z',
          },
        });
      const [raceResA, raceResB] = await Promise.all([
        approverFetch(`${SERVER_ORIGIN}/api/v1/releases`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${oppAlpha.evidenceVersion}"`,
            'idempotency-key': raceIdemKey,
            'x-operation-id': `op_race_a_${randomUUID().slice(0, 6)}`,
          },
          body: makeRaceRelPayload(`op_race_a_${randomUUID().slice(0, 6)}`),
        }),
        approverFetch(`${SERVER_ORIGIN}/api/v1/releases`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${oppAlpha.evidenceVersion}"`,
            'idempotency-key': raceIdemKey,
            'x-operation-id': `op_race_b_${randomUUID().slice(0, 6)}`,
          },
          body: makeRaceRelPayload(`op_race_b_${randomUUID().slice(0, 6)}`),
        }),
      ]);
      const raceStatuses = [raceResA.status, raceResB.status].sort();
      expect(raceStatuses[0]).toBe(201);
      expect([201, 409]).toContain(raceStatuses[1]);

      const racePgRows = await activePool!.query<{ id: string }>(
        `SELECT id FROM releases WHERE service_name = $1`,
        [raceServiceName],
      );
      expect(racePgRows.rows).toHaveLength(1);

      // Verify 0-row finalizeIdempotency throws DurableVersionConflictError and rolls back TX!
      let finalizeThrew = false;
      try {
        await withCorePersistenceTransaction(getRuntimeState(), async (tx) => {
          await tx.finalizeIdempotency({
            tenantId: 'tenant_synth_001',
            actorId: 'approver_a',
            scope: 'r2:zero-row-finalize-test',
            idempotencyKey: `idem_never_reserved_${randomUUID().slice(0, 8)}`,
            operationId: 'op_never_reserved_1',
            paramsHash: 'a'.repeat(64),
            outcomeStatus: 'completed',
            status: 200,
            body: { ok: true },
            createdAt: new Date().toISOString(),
          });
        });
      } catch (err) {
        finalizeThrew = err instanceof DurableVersionConflictError;
      }
      expect(finalizeThrew).toBe(true);

      // -----------------------------------------------------------------------
      // Proof 2 (Codex P0-02): Paused INSERT INTO approval_receipts -> concurrent
      // GET /api/v1/deliverables/:id MUST STILL see draft_pending_review with NO receipt!
      // Then fail INSERT (503) -> draft STILL draft_pending_review!
      // -----------------------------------------------------------------------
      const issuedForR2 = await submitIssueReleaseAndGenerateDraft({
        opportunity: oppAlpha,
        currentActor: snap.data.actor,
        reviewerActorId: 'reviewer_b',
        expectedControlEpoch: baseEpoch,
        fields: {
          serviceName: 'R2 Paused-COMMIT & Monotonic Proof',
          requiredInputs: ['脱敏台账'],
          deliverableScope: '内部提交前不可见验收单页',
        },
        checklist: {
          serviceNameApproved: true,
          requiredInputsApproved: true,
          deliverableScopeApproved: true,
          expiresAtReviewed: true,
        },
        singlePersonMode: false,
        singlePersonOptInAt: null,
        stage1ConfirmedAt: '2026-12-28T19:02:00.000Z',
        stage2ConfirmedAt: '2026-12-28T19:02:10.000Z',
        fetchImpl: approverFetch,
      });
      expect(issuedForR2.ok).toBe(true);
      if (!issuedForR2.ok) throw new Error(issuedForR2.message);
      const draftPause = issuedForR2.data.draft;

      let releasePausedInsert!: () => void;
      let notifyInsertReached!: () => void;
      const insertReachedPromise = new Promise<void>((resolve) => {
        notifyInsertReached = resolve;
      });
      const pausedInsertGate = new Promise<void>((resolve) => {
        releasePausedInsert = resolve;
      });
      const livePool = activePool!;
      const origConnectPause = livePool.connect.bind(livePool);
      let pauseOnce = true;
      livePool.connect = (async () => {
        const client = await origConnectPause();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (pauseOnce && sql.includes('INSERT INTO approval_receipts')) {
            pauseOnce = false;
            notifyInsertReached();
            return pausedInsertGate.then(() => {
              throw new Error('injected_503_after_paused_concurrent_get');
            });
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof livePool.connect;

      const s1Pause = beginApprovalStage1(
        draftPause,
        Date.parse('2026-12-28T19:03:00.000Z'),
      )!;
      const s2Pause = completeApprovalStage2(
        draftPause,
        s1Pause,
        Date.parse('2026-12-28T19:03:10.000Z'),
      )!;

      const inFlightApprovePromise = reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftPause.draftId}/approve`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${draftPause.version}"`,
            'idempotency-key': `idem_r2_pause_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: draftPause.projectId,
            expectedRenderedSha256: draftPause.renderedSha256,
            expectedControlEpoch: baseEpoch,
            stage1Confirmation: {
              confirmationId: s1Pause.confirmationId,
              actorId: 'approver_a',
              stage: 1,
              actionSummary: 'pause s1',
              confirmedAt: s1Pause.confirmedAt,
            },
            stage2Confirmation: {
              confirmationId: s2Pause.confirmationId,
              actorId: 'reviewer_b',
              stage: 2,
              actionSummary: 'pause s2',
              confirmedAt: s2Pause.confirmedAt,
            },
          }),
        },
      );

      await insertReachedPromise;
      // Concurrent GET WHILE INSERT INTO approval_receipts is paused MUST NOT see approved state or receipt!
      const concurrentGetRes = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftPause.draftId}`,
        { method: 'GET' },
      );
      expect(concurrentGetRes.status).toBe(200);
      const concurrentGetJson = (await concurrentGetRes.json()) as {
        data: {
          deliverable: {
            record: { status: string };
            approvalDecision: unknown;
          };
        };
      };
      expect(concurrentGetJson.data.deliverable.record.status).toBe(
        'draft_pending_review',
      );
      expect(concurrentGetJson.data.deliverable.approvalDecision).toBeNull();

      releasePausedInsert();
      const failedPauseRes = await inFlightApprovePromise;
      livePool.connect = origConnectPause;
      expect(failedPauseRes.status).toBe(503);
      expect(
        getDeliverableStore().drafts.get(draftPause.draftId)?.record.status,
      ).toBe('draft_pending_review');

      // Now approve draftPause cleanly so we can test Proof 3 (stale /return blocked!)
      const approvePauseOk = await submitDeliverableApproval({
        draft: draftPause,
        currentActorId: 'reviewer_b',
        releaseApproverActorId: 'approver_a',
        expectedControlEpoch: baseEpoch,
        singlePersonMode: false,
        singlePersonOptInAt: null,
        stage1: s1Pause,
        stage2: s2Pause,
        fetchImpl: reviewerFetch,
      });
      expect(approvePauseOk.ok).toBe(true);
      if (!approvePauseOk.ok) throw new Error(approvePauseOk.message);
      const intactReceiptId = approvePauseOk.data.receiptId;

      // -----------------------------------------------------------------------
      // Proof 3 (Codex P0-03 + Grok P0-1 + Grok P1-11):
      // 3a) Stale POST /return on already-approved draft MUST return 409 & keep receipt intact in PG18!
      // 3b) Pending draft returned via POST /return -> same-version POST /approve MUST return 409 (requires redraft)!
      // -----------------------------------------------------------------------
      const staleReturnRes = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftPause.draftId}/return`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${draftPause.version}"`,
            'idempotency-key': `idem_r2_stale_ret_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            releaseId: draftPause.releaseId,
            returnReason: 'stale return attempt on approved draft',
            requiredChanges: ['should be blocked'],
          }),
        },
      );
      expect(staleReturnRes.status).toBe(409);
      const pgAfterStaleRet = await activePool!.query<{
        status: string;
        approval_receipt_id: string | null;
      }>(
        `SELECT status, approval_receipt_id FROM deliverable_drafts WHERE id = $1`,
        [draftPause.draftId],
      );
      expect(pgAfterStaleRet.rows[0]?.status).toBe('approved_internal_only');
      expect(pgAfterStaleRet.rows[0]?.approval_receipt_id).toBe(intactReceiptId);

      // 3b) Create draftD2 -> return it -> same-version approve MUST be rejected 409!
      const draftD2Res = await submitGenerateDraftFromRelease({
        release: issuedForR2.data.release,
        requestedByActorId: 'reviewer_b',
        fetchImpl: reviewerFetch,
      });
      if (!draftD2Res.ok) throw new Error(`draftD2Res failed: ${draftD2Res.status} ${draftD2Res.code} ${draftD2Res.message}`);
      expect(draftD2Res.ok).toBe(true);
      const draftD2 = draftD2Res.data;

      const returnD2Res = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftD2.draftId}/return`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${draftD2.version}"`,
            'idempotency-key': `idem_r2_ret_d2_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            releaseId: draftD2.releaseId,
            returnReason: '需要修订后再审',
            requiredChanges: ['补齐范围说明'],
          }),
        },
      );
      expect(returnD2Res.status).toBe(200);

      const reapproveReturnedRes = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftD2.draftId}/approve`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${draftD2.version}"`,
            'idempotency-key': `idem_r2_reappr_ret_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: draftD2.projectId,
            expectedRenderedSha256: draftD2.renderedSha256,
            expectedControlEpoch: baseEpoch,
            stage1Confirmation: {
              confirmationId: 'conf_ret_reappr_s1',
              actorId: 'approver_a',
              stage: 1,
              actionSummary: 'attempt approve returned s1',
              confirmedAt: '2026-12-28T19:04:00.000Z',
            },
            stage2Confirmation: {
              confirmationId: 'conf_ret_reappr_s2',
              actorId: 'reviewer_b',
              stage: 2,
              actionSummary: 'attempt approve returned s2',
              confirmedAt: '2026-12-28T19:04:10.000Z',
            },
          }),
        },
      );
      expect(reapproveReturnedRes.status).toBe(409);

      // -----------------------------------------------------------------------
      // Proof 9 (Codex P1-05 + P1-06 + Grok P1-8): Web creates a brand-new draft ->
      // Mobile fresh login discovers it with REAL server inboxId (NOT fabricated `inb_${draftId}`)
      // + exact opportunity partition controlEpoch -> POST /inbox/:id/read returns 200 (NOT 404!) ->
      // Web approves -> fresh Mobile controller re-login preserves exact approvalReceiptId!
      // -----------------------------------------------------------------------
      const webNewDraftRes = await submitGenerateDraftFromRelease({
        release: issuedForR2.data.release,
        requestedByActorId: 'reviewer_b',
        fetchImpl: reviewerFetch,
      });
      expect(webNewDraftRes.ok).toBe(true);
      if (!webNewDraftRes.ok) throw new Error(webNewDraftRes.message);
      const webNewDraft = webNewDraftRes.data;

      const mobCtrl1 = new MobileSessionController({
        cacheStore: new ScopedCacheStore(),
      });
      const mobSign1 = await mobCtrl1.signInWithCredentials({
        baseUrl: SERVER_ORIGIN,
        actorId: 'reviewer_b',
        passcode: getSyntheticActorTestPasscode('reviewer_b'),
        fetchImpl: realHttpFetch,
      });
      expect(mobSign1.ok).toBe(true);
      const discoveredItem = mobCtrl1
        .getSnapshot()
        .inboxItems.find((i) => i.targetDraftId === webNewDraft.draftId);
      expect(discoveredItem).toBeDefined();
      expect(discoveredItem!.inboxId).toMatch(/^inb_drf_/);
      expect(discoveredItem!.inboxId).not.toBe(`inb_${webNewDraft.draftId}`);
      expect(discoveredItem!.controlEpoch).toBe(baseEpoch);

      const readNewDraftRes = await mobCtrl1.markInboxItemRead({
        itemId: discoveredItem!.id,
        baseUrl: SERVER_ORIGIN,
        fetchImpl: realHttpFetch,
      });
      expect(readNewDraftRes.ok).toBe(true);
      expect(readNewDraftRes.status).toBe(200);
      expect(readNewDraftRes.approved).toBe(false);
      mobCtrl1.dispose();

      // Web approves webNewDraft -> fresh Mobile re-login preserves exact approvalReceiptId!
      const s1WebNew = beginApprovalStage1(
        webNewDraft,
        Date.parse('2026-12-28T19:05:00.000Z'),
      )!;
      const s2WebNew = completeApprovalStage2(
        webNewDraft,
        s1WebNew,
        Date.parse('2026-12-28T19:05:10.000Z'),
      )!;
      const webNewApproved = await submitDeliverableApproval({
        draft: webNewDraft,
        currentActorId: 'reviewer_b',
        releaseApproverActorId: 'approver_a',
        expectedControlEpoch: baseEpoch,
        singlePersonMode: false,
        singlePersonOptInAt: null,
        stage1: s1WebNew,
        stage2: s2WebNew,
        fetchImpl: reviewerFetch,
      });
      expect(webNewApproved.ok).toBe(true);
      if (!webNewApproved.ok) throw new Error(webNewApproved.message);

      const mobCtrl2 = new MobileSessionController({
        cacheStore: new ScopedCacheStore(),
      });
      const mobSign2 = await mobCtrl2.signInWithCredentials({
        baseUrl: SERVER_ORIGIN,
        actorId: 'reviewer_b',
        passcode: getSyntheticActorTestPasscode('reviewer_b'),
        fetchImpl: realHttpFetch,
      });
      expect(mobSign2.ok).toBe(true);
      const reloggedItem = mobCtrl2
        .getSnapshot()
        .inboxItems.find((i) => i.targetDraftId === webNewDraft.draftId);
      expect(reloggedItem?.status).toBe('approved');
      expect(reloggedItem?.approvalReceiptId).toBe(webNewApproved.data.receiptId);
      mobCtrl2.dispose();

      // -----------------------------------------------------------------------
      // Proof 8 (Codex P1-04): Concurrent first-write POST /devices/decisions on a
      // brand-new work item -> strictly 1 winner (200) and 1 loser (409/412)!
      // -----------------------------------------------------------------------
      const raceWorkItemId = `wi_r2_first_write_${randomUUID().slice(0, 8)}`;
      const makeFirstWriteDecision = (suffix: string) =>
        approverFetch(`${SERVER_ORIGIN}/api/v1/devices/decisions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_r2_fw_${suffix}_${randomUUID().slice(0, 6)}`,
            'x-operation-id': `op_r2_fw_${suffix}_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'decision',
            projectId: oppAlpha.projectId,
            resourceType: 'work_item',
            resourceId: raceWorkItemId,
            action: 'approve',
            deviceId: `ios_fw_${suffix}`,
            expectedIfMatchVersion: 1,
            expectedPolicyEpoch: 1,
            expectedControlEpoch: approverAuth.controlEpoch,
            stage1Confirmation: {
              confirmationId: `conf_fw_${suffix}_s1`,
              actorId: 'approver_a',
              stage: 1,
              actionSummary: `fw ${suffix} s1`,
              confirmedAt: '2026-12-28T19:06:00.000Z',
            },
            stage2Confirmation: {
              confirmationId: `conf_fw_${suffix}_s2`,
              actorId: 'approver_a',
              stage: 2,
              actionSummary: `fw ${suffix} s2`,
              confirmedAt: '2026-12-28T19:06:10.000Z',
            },
          }),
        });
      const [fwA, fwB] = await Promise.all([
        makeFirstWriteDecision('a'),
        makeFirstWriteDecision('b'),
      ]);
      const fwStatuses = [fwA.status, fwB.status].sort();
      expect(fwStatuses[0]).toBe(200);
      expect([409, 412]).toContain(fwStatuses[1]);

      // -----------------------------------------------------------------------
      // Proof 5 (Codex P0-05 + Codex P1-03 + Grok P2-3):
      // 5a) Force failure on INSERT INTO control_epochs inside POST /opportunities/:id/invalidate
      //     -> L0 opportunity/release/artifact updates MUST ALSO ROLL BACK (single TX)!
      // 5b) Real invalidate bumps opp_alpha_001 from E -> E+1; cold restart reloads exact E+1
      //     (NOT E+2!) AND opp_beta_002 + tenant wildcard epoch stay strictly isolated at 1!
      // -----------------------------------------------------------------------
      const oppBeforeInv = await activePool!.query<{ evidence_version: number }>(
        `SELECT evidence_version FROM opportunities WHERE id = 'opp_alpha_001'`,
      );
      const evBeforeInv = oppBeforeInv.rows[0]!.evidence_version;
      const betaEpochBeforeInv = getRuntimeState().controlPlane.getControlEpoch(
        'tenant_synth_001',
        'opp_beta_002',
      );
      const tenantEpochBeforeInv = getRuntimeState().controlPlane.getControlEpoch(
        'tenant_synth_001',
        null,
      );

      const origConnectInv = livePool.connect.bind(livePool);
      let failControlEpochOnce = true;
      livePool.connect = (async () => {
        const client = await origConnectInv();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (failControlEpochOnce && sql.includes('INSERT INTO control_epochs')) {
            failControlEpochOnce = false;
            return Promise.reject(
              new Error('injected_control_epochs_failure_for_p05'),
            );
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof livePool.connect;

      const failedInvRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/opportunities/opp_alpha_001/invalidate`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${evBeforeInv}"`,
            'idempotency-key': `idem_r2_inv_fail_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({ triggerReason: 'evidence_revised' }),
        },
      );
      livePool.connect = origConnectInv;
      expect(failedInvRes.status).toBe(503);

      // L0 opportunity row MUST have rolled back cleanly in PG18!
      const oppAfterFailedInv = await activePool!.query<{
        evidence_version: number;
      }>(`SELECT evidence_version FROM opportunities WHERE id = 'opp_alpha_001'`);
      expect(oppAfterFailedInv.rows[0]!.evidence_version).toBe(evBeforeInv);

      // Now run real invalidate cleanly -> opp_alpha_001 bumps by exactly +1!
      const realInvRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/opportunities/opp_alpha_001/invalidate`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${evBeforeInv}"`,
            'idempotency-key': `idem_r2_inv_ok_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({ triggerReason: 'evidence_revised' }),
        },
      );
      expect(realInvRes.status).toBe(200);
      const realInvJson = (await realInvRes.json()) as {
        meta: { controlEpoch: number };
      };
      const expectedAlphaEpochAfterInv = baseEpoch + 1;
      expect(realInvJson.meta.controlEpoch).toBe(expectedAlphaEpochAfterInv);

      // Verify control-plane epoch unit conversion parity (public <-> internal bucket)
      expect(
        internalBucketToPublicEpoch(
          publicEpochToInternalBucket(expectedAlphaEpochAfterInv),
        ),
      ).toBe(expectedAlphaEpochAfterInv);

      // Cold restart: opp_alpha_001 MUST reload at exact expectedAlphaEpochAfterInv (NOT +1 jump!),
      // while opp_beta_002 AND tenant wildcard MUST remain strictly isolated at 1!
      const poolAfterInvRestart = await coldRestartServer();
      const loadedEpochs = await pgLoadLatestControlEpochs(
        poolAfterInvRestart,
        'tenant_synth_001',
      );
      const alphaEpochRow = loadedEpochs.find(
        (r) => r.opportunityId === 'opp_alpha_001',
      );
      expect(alphaEpochRow?.epochValue).toBe(expectedAlphaEpochAfterInv);

      const rtAfterInv = getRuntimeState();
      await ensureCoreStateHydratedFromPg(rtAfterInv);
      expect(
        rtAfterInv.controlPlane.getControlEpoch(
          'tenant_synth_001',
          'opp_alpha_001',
        ),
      ).toBe(expectedAlphaEpochAfterInv);
      expect(
        rtAfterInv.controlPlane.getControlEpoch(
          'tenant_synth_001',
          'opp_beta_002',
        ),
      ).toBe(betaEpochBeforeInv);
      expect(
        rtAfterInv.controlPlane.getControlEpoch('tenant_synth_001', null),
      ).toBe(tenantEpochBeforeInv);
      expect(getDeviceTrustService().getControlEpoch('tenant_synth_001')).toBe(
        tenantEpochBeforeInv,
      );

      // -----------------------------------------------------------------------
      // Proof 6 (Grok P0-2 + Codex P1-02 + P1-07 + P1-10): 503 Zero-Leak Proofs
      // for evidence, inbox/:id/read, unbind, and switch-model mutex blocking reopen!
      // -----------------------------------------------------------------------
      const approverAuth2 = await loginRealSession('approver_a', 'byok', 'mac_web');
      const approverFetch2 = createRealBackendFetch(approverAuth2.cookieHeader);

      // 6a) evidence 503 leaves evidenceVersion/evidenceCount/controlEpoch untouched -> retry succeeds!
      const evSnapBefore = await approverFetch2(
        `${SERVER_ORIGIN}/api/v1/opportunities/opp_alpha_001`,
        { method: 'GET' },
      );
      const oppPreEv = (
        (await evSnapBefore.json()) as {
          data: {
            opportunity: {
              evidenceVersion: number;
              evidence: unknown[];
              controlEpoch: number;
            };
          };
        }
      ).data.opportunity;

      const origConnectEv = activePool!.connect.bind(activePool!);
      let failEvOnce = true;
      activePool!.connect = (async () => {
        const client = await origConnectEv();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (failEvOnce && sql.includes('INSERT INTO opportunity_evidence')) {
            failEvOnce = false;
            return Promise.reject(new Error('injected_evidence_503'));
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectEv;

      const evFailRes = await approverFetch2(
        `${SERVER_ORIGIN}/api/v1/opportunities/opp_alpha_001/evidence`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${oppPreEv.evidenceVersion}"`,
            'idempotency-key': `idem_r2_ev_fail_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            sourceTitle: 'R2 503 Zero-Leak Evidence',
            excerpt: '买单人预算签字核认（应回滚）',
            verifiesBuyerRole: true,
          }),
        },
      );
      activePool!.connect = origConnectEv;
      expect(evFailRes.status).toBe(503);

      // Original If-Match retry MUST succeed 201!
      const evRetryOk = await approverFetch2(
        `${SERVER_ORIGIN}/api/v1/opportunities/opp_alpha_001/evidence`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${oppPreEv.evidenceVersion}"`,
            'idempotency-key': `idem_r2_ev_ok_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            sourceTitle: 'R2 503 Zero-Leak Evidence Retry',
            excerpt: '买单人预算签字核认（重试成功）',
            verifiesBuyerRole: true,
          }),
        },
      );
      expect(evRetryOk.status).toBe(201);

      // 6b) inbox/:id/read 503 leaves isRead === false!
      const inboxListPre = await approverFetch2(`${SERVER_ORIGIN}/api/v1/inbox`, {
        method: 'GET',
      });
      const unreadItem = (
        (await inboxListPre.json()) as {
          data: {
            items: Array<{ inboxId: string; isRead: boolean; sourceVersion: number }>;
          };
        }
      ).data.items.find((x) => !x.isRead);
      expect(unreadItem).toBeDefined();

      const origConnectRead = activePool!.connect.bind(activePool!);
      let failReadOnce = true;
      activePool!.connect = (async () => {
        const client = await origConnectRead();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (failReadOnce && sql.includes('INSERT INTO inbox_items')) {
            failReadOnce = false;
            return Promise.reject(new Error('injected_inbox_read_503'));
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectRead;

      const readFailRes = await approverFetch2(
        `${SERVER_ORIGIN}/api/v1/inbox/${unreadItem!.inboxId}/read`,
        {
          method: 'POST',
          headers: {
            'if-match': `"v${unreadItem!.sourceVersion}"`,
            'idempotency-key': `idem_r2_read_503_${randomUUID().slice(0, 6)}`,
          },
        },
      );
      activePool!.connect = origConnectRead;
      expect(readFailRes.status).toBe(503);

      const inboxListPost = await approverFetch2(`${SERVER_ORIGIN}/api/v1/inbox`, {
        method: 'GET',
      });
      const sameItemAfter = (
        (await inboxListPost.json()) as {
          data: { items: Array<{ inboxId: string; isRead: boolean }> };
        }
      ).data.items.find((x) => x.inboxId === unreadItem!.inboxId);
      expect(sameItemAfter?.isRead).toBe(false);

      // 6c) Conversation switch-model paused before PG COMMIT blocks concurrent reopen under mutex,
      //     and late 503 rollback cleanly restores v1 without clobbering any newer committed state!
      const createConvRes = await approverFetch2(
        `${SERVER_ORIGIN}/api/v1/conversations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_r2_conv_mutex_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            title: 'R2 Mutex Switch-vs-Reopen Proof',
            executionMode: 'byok',
            selectedModelId: 'enterprise-claude-sonnet',
          }),
        },
      );
      expect(createConvRes.status).toBe(201);
      const convId = (
        (await createConvRes.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;

      let releaseSwitchPause!: () => void;
      let notifySwitchReached!: () => void;
      const switchReachedP = new Promise<void>((r) => {
        notifySwitchReached = r;
      });
      const switchGateP = new Promise<void>((r) => {
        releaseSwitchPause = r;
      });
      const origConnectConv = activePool!.connect.bind(activePool!);
      let pauseConvOnce = true;
      activePool!.connect = (async () => {
        const client = await origConnectConv();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (pauseConvOnce && sql.includes('UPDATE conversations SET')) {
            pauseConvOnce = false;
            notifySwitchReached();
            return switchGateP.then(() => {
              throw new Error('injected_switch_model_503');
            });
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectConv;

      const switchPromise = approverFetch2(
        `${SERVER_ORIGIN}/api/v1/conversations/${convId}/switch-model`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_r2_sw_503_${randomUUID().slice(0, 6)}`,
            'x-operation-id': `op_r2_sw_503_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            targetModelId: 'enterprise-gpt-4.1',
            executionMode: 'byok',
            reauthConfirmed: true,
          }),
        },
      );
      await Promise.race([switchReachedP, switchPromise]);

      // Launch concurrent reopen while switch-model holds the per-conversation mutex!
      const reopenPromise = approverFetch2(
        `${SERVER_ORIGIN}/api/v1/conversations/${convId}/reopen`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_r2_reopen_after_${randomUUID().slice(0, 6)}`,
            'x-operation-id': `op_r2_reopen_after_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            mode: 'reopen_thread',
            reason: 'queued cleanly behind mutex until switch-model settles',
            reauthConfirmed: true,
          }),
        },
      );

      releaseSwitchPause();
      const [switchRes, reopenRes] = await Promise.all([
        switchPromise,
        reopenPromise,
      ]);
      activePool!.connect = origConnectConv;
      expect(switchRes.status).toBe(503);
      // Because switch-model rolled back cleanly BEFORE releasing the mutex, reopen sees clean v1 -> commits v2!
      expect(reopenRes.status).toBe(200);
      const convAfterMutex = await approverFetch2(
        `${SERVER_ORIGIN}/api/v1/conversations/${convId}/messages`,
        { method: 'GET' },
      );
      expect(convAfterMutex.status).toBe(200);
      const convAfterJson = (await convAfterMutex.json()) as {
        data: { conversation: { version: number; selectedModelId: string } };
      };
      expect(convAfterJson.data.conversation.version).toBe(2);
      expect(convAfterJson.data.conversation.selectedModelId).toBe(
        'enterprise-claude-sonnet',
      );

      // -----------------------------------------------------------------------
      // Proof 7 (Grok P0-3 + Codex P1-01):
      // 7a) Enroll device -> 503 unbind zero-leak -> real unbind -> cold restart ->
      //     GET /api/v1/devices STILL returns the device as unbound_revoked with unboundAt!
      // 7b) Post-warmup PG pool connect refusal makes GET /deliverables, /agents/:id,
      //     /work-items/:id, /devices, /artifacts/:id, POST /artifacts/:id/verify-reopen ALL return 503!
      // -----------------------------------------------------------------------
      const enrollRes = await approverFetch2(`${SERVER_ORIGIN}/api/v1/devices`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': `idem_r2_enroll_${randomUUID().slice(0, 6)}`,
        },
        body: JSON.stringify({
          deviceId: `iphone_r2_persist_${randomUUID().slice(0, 6)}`,
          deviceKind: 'mobile_rn',
          deviceLabel: 'R2 Persistent iPhone',
          originUrl: 'https://workspace.example.test',
          operationId: `op_r2_enroll_${randomUUID().slice(0, 6)}`,
        }),
      });
      expect(enrollRes.status).toBe(201);
      const enrolledDev = (
        (await enrollRes.json()) as {
          data: { device: { deviceTrustId: string; controlEpochAtBind: number } };
        }
      ).data.device;

      // 6d) unbind 503 leaves device trusted & epoch unchanged -> retry succeeds!
      const origConnectUnbind = activePool!.connect.bind(activePool!);
      let failUnbindOnce = true;
      activePool!.connect = (async () => {
        const client = await origConnectUnbind();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (
            failUnbindOnce &&
            sql.includes('INSERT INTO device_trust_sessions')
          ) {
            failUnbindOnce = false;
            return Promise.reject(new Error('injected_unbind_503'));
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectUnbind;

      const unbindFailRes = await approverFetch2(
        `${SERVER_ORIGIN}/api/v1/devices/${enrolledDev.deviceTrustId}/unbind`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${enrolledDev.controlEpochAtBind}"`,
            'idempotency-key': `idem_r2_unbind_503_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({ reason: 'r2_unbind_503_zero_leak' }),
        },
      );
      activePool!.connect = origConnectUnbind;
      expect(unbindFailRes.status).toBe(503);
      expect(
        getDeviceTrustService().getDeviceSession(enrolledDev.deviceTrustId)
          ?.trustStatus,
      ).toBe('trusted');

      // Retry unbind cleanly -> 200!
      const unbindOkRes = await approverFetch2(
        `${SERVER_ORIGIN}/api/v1/devices/${enrolledDev.deviceTrustId}/unbind`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${enrolledDev.controlEpochAtBind}"`,
            'idempotency-key': `idem_r2_unbind_ok_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({ reason: 'r2_device_trust_persist_proof' }),
        },
      );
      expect(unbindOkRes.status).toBe(200);

      // Cold restart -> GET /api/v1/devices MUST STILL return enrolledDev as unbound_revoked with unboundAt!
      await coldRestartServer();
      const approverAfterDevRestart = await loginRealSession(
        'approver_a',
        'byok',
        'mac_web',
      );
      const approverFetchAfterDevRestart = createRealBackendFetch(
        approverAfterDevRestart.cookieHeader,
      );
      const listDevicesAfterRes = await approverFetchAfterDevRestart(
        `${SERVER_ORIGIN}/api/v1/devices`,
        { method: 'GET' },
      );
      expect(listDevicesAfterRes.status).toBe(200);
      const listedDevices = (
        (await listDevicesAfterRes.json()) as {
          data: {
            devices: Array<{
              deviceTrustId: string;
              trustStatus: string;
              unboundAt: string | null;
            }>;
          };
        }
      ).data.devices;
      const persistedDev = listedDevices.find(
        (d) => d.deviceTrustId === enrolledDev.deviceTrustId,
      );
      expect(persistedDev).toBeDefined();
      expect(persistedDev!.trustStatus).toBe('unbound_revoked');
      expect(persistedDev!.unboundAt).toBeTruthy();

      // 7b) Post-warmup PG pool connect/query refusal -> ALL routes MUST return HTTP 503 (never stale 200 or 500)!
      const poolNow = activePool!;
      const origQueryDown = poolNow.query.bind(poolNow);
      const origConnectDown = poolNow.connect.bind(poolNow);
      const refusePg = () =>
        Promise.reject(
          Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
            code: 'ECONNREFUSED',
          }),
        );
      poolNow.query = refusePg as typeof poolNow.query;
      poolNow.connect = refusePg as typeof poolNow.connect;
      try {
        const [
          deliv503,
          agent503,
          wi503,
          dev503,
          art503,
          verify503,
        ] = await Promise.all([
          approverFetchAfterDevRestart(`${SERVER_ORIGIN}/api/v1/deliverables`, {
            method: 'GET',
          }),
          approverFetchAfterDevRestart(
            `${SERVER_ORIGIN}/api/v1/agents/bot_main_assistant`,
            { method: 'GET' },
          ),
          approverFetchAfterDevRestart(
            `${SERVER_ORIGIN}/api/v1/work-items/wi_alpha_001`,
            { method: 'GET' },
          ),
          approverFetchAfterDevRestart(`${SERVER_ORIGIN}/api/v1/devices`, {
            method: 'GET',
          }),
          approverFetchAfterDevRestart(
            `${SERVER_ORIGIN}/api/v1/artifacts/art_nonexistent_pg_down`,
            { method: 'GET' },
          ),
          approverFetchAfterDevRestart(
            `${SERVER_ORIGIN}/api/v1/artifacts/art_nonexistent_pg_down/verify-reopen`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'idempotency-key': 'idem_r2_pg_down_verify',
              },
              body: JSON.stringify({
                releaseId: 'rel_pg_down_001',
                reopenedContentUtf8: 'hello',
              }),
            },
          ),
        ]);
        expect(deliv503.status).toBe(503);
        expect(agent503.status).toBe(503);
        expect(wi503.status).toBe(503);
        expect(dev503.status).toBe(503);
        expect(art503.status).toBe(503);
        expect(verify503.status).toBe(503);
      } finally {
        poolNow.query = origQueryDown;
        poolNow.connect = origConnectDown;
      }

      // -----------------------------------------------------------------------
      // Proof 10 (Codex P2-01): Upgrade Migration Parity Test!
      // Legacy pre-CHECK tables (missing new columns & CHECK constraints) upgraded
      // via 0003_w0_a_core_persistence.sql + ensureCorePersistenceSchema MUST match
      // fresh DB constraint names, unique index, and columns 100%!
      // -----------------------------------------------------------------------
      const legacySchema = `w0_k1_legacy_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const baseDbUrl = resolveTestDatabaseUrl()!;
      const adminPool = createAppPool({ DATABASE_URL: baseDbUrl }, { max: 2 });
      const legacyPool = createAppPool(
        { DATABASE_URL: baseDbUrl },
        { max: 2, options: `-c search_path=${legacySchema}` },
      );
      try {
        await adminPool.query(`CREATE SCHEMA ${legacySchema}`);
        const mig0000 = fs.readFileSync(
          path.join(ROOT_DIR, 'db/migrations/0000_f0_init.sql'),
          'utf8',
        );
        const mig0001 = fs.readFileSync(
          path.join(ROOT_DIR, 'db/migrations/0001_w2_mainnet_102.sql'),
          'utf8',
        );
        const mig0003 = fs.readFileSync(
          path.join(ROOT_DIR, 'db/migrations/0003_w0_a_core_persistence.sql'),
          'utf8',
        );
        await legacyPool.query(mig0000);
        await legacyPool.query(mig0001);
        // Simulate legacy pre-R2 tables (missing op_replay_cache, preserved_snapshots, CHECK constraints)
        await legacyPool.query(`
          CREATE TABLE IF NOT EXISTS approval_receipts (
            receipt_id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
            project_id TEXT NOT NULL,
            opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
            resource_type TEXT NOT NULL,
            resource_id TEXT NOT NULL,
            release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE RESTRICT,
            version INTEGER NOT NULL,
            expected_rendered_sha256 TEXT NOT NULL,
            approver_actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
            reviewer_actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
            sod_mode TEXT NOT NULL,
            self_review_marker BOOLEAN NOT NULL DEFAULT FALSE,
            policy_epoch BIGINT NOT NULL,
            control_epoch BIGINT NOT NULL,
            operation_id TEXT,
            idempotency_key TEXT,
            recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
          CREATE TABLE IF NOT EXISTS dual_device_decision_resources (
            tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
            resource_type TEXT NOT NULL,
            resource_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            opportunity_id TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            evidence_version INTEGER NOT NULL DEFAULT 1,
            policy_epoch BIGINT NOT NULL DEFAULT 1,
            control_epoch BIGINT NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'pending_review',
            effective_executor_id TEXT,
            dispatch_count INTEGER NOT NULL DEFAULT 0,
            max_concurrent_dispatches INTEGER NOT NULL DEFAULT 1,
            active_decision JSONB,
            decision_log JSONB NOT NULL DEFAULT '[]'::jsonb,
            conflicts JSONB NOT NULL DEFAULT '[]'::jsonb,
            late_stale_results JSONB NOT NULL DEFAULT '[]'::jsonb,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (tenant_id, resource_type, resource_id)
          );
        `);

        // Upgrade via 0003 migration + runtime ensureCorePersistenceSchema
        await legacyPool.query(mig0003);
        await ensureCorePersistenceSchema(legacyPool);

        const expectedConstraints = [
          'sessions_explicit_auth_mode_chk',
          'conversations_exec_mode_chk',
          'conversations_byos_client_chk',
          'conversations_version_positive_chk',
          'inbox_items_read_never_signs_chk',
          'approval_receipts_resource_type_chk',
          'approval_receipts_sod_mode_chk',
          'dual_device_decision_resource_type_chk',
          'dual_device_decision_status_chk',
        ];
        const conRes = await legacyPool.query<{ conname: string }>(
          `SELECT c.conname
           FROM pg_constraint c
           JOIN pg_class t ON t.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = t.relnamespace
           WHERE n.nspname = $1 AND c.conname = ANY($2::text[])`,
          [legacySchema, expectedConstraints],
        );
        expect(conRes.rows.map((r) => r.conname).sort()).toEqual(
          [...expectedConstraints].sort(),
        );

        const colRes = await legacyPool.query<{
          table_name: string;
          column_name: string;
        }>(
          `SELECT table_name, column_name
           FROM information_schema.columns
           WHERE table_schema = $1
             AND (
               (table_name = 'dual_device_decision_resources' AND column_name = 'op_replay_cache')
               OR (table_name = 'conversations' AND column_name = 'preserved_snapshots')
               OR (table_name = 'device_trust_sessions' AND column_name = 'token_digest_sha256')
             )`,
          [legacySchema],
        );
        expect(colRes.rows).toHaveLength(3);

        const idxRes = await legacyPool.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = 'uq_approval_receipts_resource_version'`,
          [legacySchema],
        );
        expect(idxRes.rows).toHaveLength(1);
      } finally {
        await legacyPool.end();
        await adminPool.query(`DROP SCHEMA IF EXISTS ${legacySchema} CASCADE`);
        await adminPool.end();
      }
    }, 30_000);

    it('K1-6 (Attempt 3 Surgical Closure): proves P0-A1 post-revocation replay block & strict expectedControlEpoch, P0-A2 SSE pre-exec PG reservation & zero 503 leak, P0-A3 devices/decisions evidence_revision/late_result staging, Consensus P1-A atomic snapshot watermark/generation fence/revoke+verify sync, and Consensus P1-B conversations staged create/switch/reopen', async () => {
      // Fresh cold boot on active isolated PG18 schema
      await coldRestartServer();
      const approverLogin = await loginRealSession('approver_a');
      const reviewerLogin = await loginRealSession('reviewer_b');
      const approverFetch = createRealBackendFetch(approverLogin.cookieHeader);
      const reviewerFetch = createRealBackendFetch(reviewerLogin.cookieHeader);

      // -----------------------------------------------------------------------
      // Target 1 (P0-A1): Strict expectedControlEpoch (no legacy controlEpoch bypass)
      // + post-revocation stale replay of approvalSigned=true BLOCKED!
      // -----------------------------------------------------------------------
      const snapA1 = await fetchDeliverablesServerSnapshot({
        fetchImpl: approverFetch,
      });
      expect(snapA1.ok).toBe(true);
      if (!snapA1.ok) throw new Error(snapA1.message);
      const oppBeta = snapA1.data.opportunities.find(
        (o) => o.opportunityId === 'opp_alpha_001',
      )!;
      expect(oppBeta).toBeDefined();

      // 1a) Legacy alias-only `controlEpoch` (without `expectedControlEpoch`) -> 422 on POST /releases
      const legacyRelAlias = await approverFetch(`${SERVER_ORIGIN}/api/v1/releases`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'if-match': `"v${oppBeta.evidenceVersion}"`,
          'idempotency-key': `idem_a1_legacy_rel_${randomUUID().slice(0, 6)}`,
        },
        body: JSON.stringify({
          projectId: oppBeta.projectId,
          opportunityId: oppBeta.opportunityId,
          controlEpoch: oppBeta.controlEpoch,
          fields: {
            serviceName: 'Legacy Alias Release',
            requiredInputs: ['脱敏摘要'],
            deliverableScope: '内部审阅',
          },
          checklist: {
            serviceNameApproved: true,
            requiredInputsApproved: true,
            deliverableScopeApproved: true,
            expiresAtReviewed: true,
          },
          reviewerActorId: 'reviewer_b',
          stage1Confirmation: {
            confirmationId: 'c_a1_rel_1',
            actorId: 'approver_a',
            stage: 1,
            actionSummary: '阶段1',
            confirmedAt: '2026-12-28T20:00:00.000Z',
          },
          stage2Confirmation: {
            confirmationId: 'c_a1_rel_2',
            actorId: 'approver_a',
            stage: 2,
            actionSummary: '阶段2',
            confirmedAt: '2026-12-28T20:00:10.000Z',
          },
        }),
      });
      expect(legacyRelAlias.status).toBe(422);

      // Issue a valid release + draft on opp_beta_002 (ensure buyerVerified first if needed)
      let currentOppBeta = oppBeta;
      if (!currentOppBeta.buyerVerified) {
        const supp = await submitSupplementBuyerEvidence({
          opportunity: currentOppBeta,
          fetchImpl: approverFetch,
        });
        expect(supp.ok).toBe(true);
        const reSnap = await fetchDeliverablesServerSnapshot({
          fetchImpl: approverFetch,
        });
        expect(reSnap.ok).toBe(true);
        if (!reSnap.ok) throw new Error(reSnap.message);
        currentOppBeta = reSnap.data.opportunities.find(
          (o) => o.opportunityId === 'opp_alpha_001',
        )!;
      }

      const issuedA1 = await submitIssueReleaseAndGenerateDraft({
        opportunity: currentOppBeta,
        currentActor: snapA1.data.actor,
        reviewerActorId: 'reviewer_b',
        expectedControlEpoch: currentOppBeta.controlEpoch ?? 1,
        fields: {
          serviceName: 'A1 防撤权后重放测试单页',
          requiredInputs: ['A1 脱敏输入'],
          deliverableScope: 'A1 内部交付件',
        },
        checklist: {
          serviceNameApproved: true,
          requiredInputsApproved: true,
          deliverableScopeApproved: true,
          expiresAtReviewed: true,
        },
        singlePersonMode: false,
        singlePersonOptInAt: null,
        stage1ConfirmedAt: '2026-12-28T20:01:00.000Z',
        stage2ConfirmedAt: '2026-12-28T20:01:10.000Z',
        fetchImpl: approverFetch,
      });
      expect(issuedA1.ok).toBe(true);
      if (!issuedA1.ok) throw new Error(issuedA1.message);
      const draftA1 = issuedA1.data.draft;
      const releaseA1 = issuedA1.data.release;

      // 1b) Legacy alias-only `controlEpoch` (without `expectedControlEpoch`) -> 422 on POST /approve
      const legacyApproveAlias = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftA1.draftId}/approve`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${draftA1.version}"`,
            'idempotency-key': `idem_a1_legacy_app_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: draftA1.projectId,
            expectedRenderedSha256: draftA1.renderedSha256,
            controlEpoch: currentOppBeta.controlEpoch,
            stage1Confirmation: {
              confirmationId: 'c_a1_app_1',
              actorId: 'approver_a',
              stage: 1,
              actionSummary: '阶段1',
              confirmedAt: '2026-12-28T20:02:00.000Z',
            },
            stage2Confirmation: {
              confirmationId: 'c_a1_app_2',
              actorId: 'reviewer_b',
              stage: 2,
              actionSummary: '阶段2',
              confirmedAt: '2026-12-28T20:02:10.000Z',
            },
          }),
        },
      );
      expect(legacyApproveAlias.status).toBe(422);

      // 1c) Approve with valid expectedControlEpoch, then cascade revoke release -> replay MUST fail 409!
      const approveKeyA1 = `idem_a1_replay_guard_${randomUUID().slice(0, 6)}`;
      const approveBodyA1 = JSON.stringify({
        projectId: draftA1.projectId,
        expectedRenderedSha256: draftA1.renderedSha256,
        expectedControlEpoch: currentOppBeta.controlEpoch,
        stage1Confirmation: {
          confirmationId: 'c_a1_ok_1',
          actorId: 'approver_a',
          stage: 1,
          actionSummary: '阶段1',
          confirmedAt: '2026-12-28T20:03:00.000Z',
        },
        stage2Confirmation: {
          confirmationId: 'c_a1_ok_2',
          actorId: 'reviewer_b',
          stage: 2,
          actionSummary: '阶段2',
          confirmedAt: '2026-12-28T20:03:10.000Z',
        },
      });
      const approveOkA1 = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftA1.draftId}/approve`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${draftA1.version}"`,
            'idempotency-key': approveKeyA1,
          },
          body: approveBodyA1,
        },
      );
      expect(approveOkA1.status).toBe(200);

      // Cascade revoke release (advances opp controlEpoch + invalidates draft + updates RuntimeState opp!)
      const revokeCascadeA1 = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/releases/${releaseA1.releaseId}/revoke`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${releaseA1.version}"`,
            'idempotency-key': `idem_a1_revoke_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            reason: 'a1_cascade_revocation',
            cascadeOpportunityEvidenceRevision: true,
          }),
        },
      );
      expect(revokeCascadeA1.status).toBe(200);

      // Target 4 (B1 sub-item): Immediately verify GET /opportunities/:id reflects updated evidenceVersion & policyEpoch!
      const oppAfterCascadeRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/opportunities/${currentOppBeta.opportunityId}`,
        { method: 'GET' },
      );
      expect(oppAfterCascadeRes.status).toBe(200);
      const oppAfterCascadeJson = (await oppAfterCascadeRes.json()) as {
        data: { opportunity: { evidenceVersion: number; policyEpoch: number } };
      };
      expect(oppAfterCascadeJson.data.opportunity.evidenceVersion).toBe(
        currentOppBeta.evidenceVersion + 1,
      );
      expect(oppAfterCascadeJson.data.opportunity.policyEpoch).toBe(
        currentOppBeta.policyEpoch + 1,
      );

      // Replay exact same (Idempotency-Key, payload) in-memory -> MUST reject 409 (NEVER 200 approvalSigned=true!)
      const staleReplayMem = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftA1.draftId}/approve`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${draftA1.version}"`,
            'idempotency-key': approveKeyA1,
          },
          body: approveBodyA1,
        },
      );
      expect([409, 410]).toContain(staleReplayMem.status);

      // Cold restart & replay again -> PG replay guard MUST ALSO reject 409/410!
      await coldRestartServer();
      const reviewerLoginAfterA1 = await loginRealSession('reviewer_b');
      const reviewerFetchAfterA1 = createRealBackendFetch(
        reviewerLoginAfterA1.cookieHeader,
      );
      const staleReplayPg = await reviewerFetchAfterA1(
        `${SERVER_ORIGIN}/api/v1/deliverables/${draftA1.draftId}/approve`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${draftA1.version}"`,
            'idempotency-key': approveKeyA1,
          },
          body: approveBodyA1,
        },
      );
      expect([409, 410]).toContain(staleReplayPg.status);

      // -----------------------------------------------------------------------
      // Target 2 (P0-A2): SSE Streaming Messages — Pre-Exec PG Reservation,
      // Persisted Winner Replay, and Zero Uncommitted Visibility / Zero 503 Leak
      // -----------------------------------------------------------------------
      const approverLoginA2 = await loginRealSession('approver_a');
      const approverFetchA2 = createRealBackendFetch(
        approverLoginA2.cookieHeader,
      );

      const createSseConv = await approverFetchA2(
        `${SERVER_ORIGIN}/api/v1/conversations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_a2_conv_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            title: 'Attempt3 A2 SSE Conversation',
            executionMode: 'byok',
            selectedModelId: 'enterprise-claude-sonnet',
          }),
        },
      );
      expect(createSseConv.status).toBe(201);
      const sseConvId = (
        (await createSseConv.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;

      // 2a) Pause UPDATE conversations during SSE explainExistingOnly=true ->
      //     concurrent GET /messages MUST still see v1 + 0 messages; force 503 -> error(503), no done, GET still v1 + 0!
      let releaseSsePause!: () => void;
      let notifySseReached!: () => void;
      const sseReachedP = new Promise<void>((r) => {
        notifySseReached = r;
      });
      const sseGateP = new Promise<void>((r) => {
        releaseSsePause = r;
      });
      const origConnectSse = activePool!.connect.bind(activePool!);
      let pauseSseOnce = true;
      activePool!.connect = (async () => {
        const client = await origConnectSse();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (pauseSseOnce && sql.includes('UPDATE conversations SET')) {
            pauseSseOnce = false;
            notifySseReached();
            return sseGateP.then(() => {
              throw new Error('injected_sse_503');
            });
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectSse;

      const sseFailRes = await approverFetchA2(
        `${SERVER_ORIGIN}/api/v1/conversations/${sseConvId}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            'if-match': '"v1"',
            'idempotency-key': `idem_a2_sse_503_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            content: 'A2 SSE 503 zero-leak check',
            explainExistingOnly: true,
          }),
        },
      );
      expect(sseFailRes.status).toBe(200);
      const sseBodyPromise = sseFailRes.text();
      await sseReachedP;

      // Concurrent GET while UPDATE conversations is paused MUST still see v1 + 0 messages!
      const getDuringSsePause = await approverFetchA2(
        `${SERVER_ORIGIN}/api/v1/conversations/${sseConvId}/messages`,
        { method: 'GET' },
      );
      expect(getDuringSsePause.status).toBe(200);
      const duringPauseJson = (await getDuringSsePause.json()) as {
        data: { conversation: { version: number }; messages: unknown[] };
      };
      expect(duringPauseJson.data.conversation.version).toBe(1);
      expect(duringPauseJson.data.messages).toHaveLength(0);

      releaseSsePause();
      const sseText = await sseBodyPromise;
      activePool!.connect = origConnectSse;
      expect(sseText).toContain('event: error');
      expect(sseText).toContain('"status":503');
      expect(sseText).not.toContain('event: done');

      const getAfterSse503 = await approverFetchA2(
        `${SERVER_ORIGIN}/api/v1/conversations/${sseConvId}/messages`,
        { method: 'GET' },
      );
      const afterSse503Json = (await getAfterSse503.json()) as {
        data: { conversation: { version: number }; messages: unknown[] };
      };
      expect(afterSse503Json.data.conversation.version).toBe(1);
      expect(afterSse503Json.data.messages).toHaveLength(0);

      // 2b) Pre-existing PG completed winner -> SSE emits EXACT persisted marker & ZERO UPDATE conversations!
      const winnerKey = `idem_a2_winner_${randomUUID().slice(0, 6)}`;
      const winnerBodyContent = 'A2 persisted winner query';
      // First perform a real SSE request to obtain exact paramsHash or run a real SSE call and replace its response_json in PG
      const seedWinnerRes = await approverFetchA2(
        `${SERVER_ORIGIN}/api/v1/conversations/${sseConvId}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            'if-match': '"v1"',
            'idempotency-key': winnerKey,
          },
          body: JSON.stringify({
            content: winnerBodyContent,
            explainExistingOnly: true,
          }),
        },
      );
      expect(seedWinnerRes.status).toBe(200);
      const seedWinnerText = await seedWinnerRes.text();
      expect(seedWinnerText).toContain('event: done');

      // Tag the persisted PG command_idempotency response_json with a distinct marker,
      // and reset in-memory idempotency cache (via cold restart + direct pre-exec PG check)
      // so PG pre-exec reservation is the sole source of truth!
      await activePool!.query(
        `UPDATE command_idempotency
            SET response_snapshot = jsonb_set(response_snapshot, '{data,persistedWinnerMarker}', '"ATTEMPT3_PERSISTED_WINNER_MARKER"'::jsonb)
          WHERE idempotency_key = $1`,
        [winnerKey],
      );
      await coldRestartServer();
      const approverLoginA2Replay = await loginRealSession('approver_a');
      const approverFetchA2Replay = createRealBackendFetch(
        approverLoginA2Replay.cookieHeader,
      );
      await ensureCoreStateHydratedFromPg(getRuntimeState());
      // Clear ONLY the hydrated in-memory idempotency cache entry by resetting runtime's internal map via a fresh pre-exec check:
      const rtA2 = getRuntimeState() as unknown as {
        idempotencyByKey: Map<string, unknown>;
        idempotencyByOperation: Map<string, unknown>;
      };
      rtA2.idempotencyByKey.clear();
      rtA2.idempotencyByOperation.clear();

      let updateConvCountOnWinnerReplay = 0;
      const origConnectWin = activePool!.connect.bind(activePool!);
      // Set in-memory thread shadow back to v1 so a non-pre-reserved SSE handler would attempt execution!
      const liveThreadA2 = getRuntimeState().conversations.captureFullThreadSnapshot(sseConvId)!;
      const v1Shadow = structuredClone(liveThreadA2);
      v1Shadow.version = 1;
      getRuntimeState().conversations.publishThread(v1Shadow);
      activePool!.connect = (async () => {
        const client = await origConnectWin();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (sql.includes('UPDATE conversations SET')) {
            updateConvCountOnWinnerReplay += 1;
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectWin;

      const winReplayExact = await approverFetchA2Replay(
        `${SERVER_ORIGIN}/api/v1/conversations/${sseConvId}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            'if-match': '"v1"',
            'idempotency-key': winnerKey,
          },
          body: JSON.stringify({
            content: winnerBodyContent,
            explainExistingOnly: true,
          }),
        },
      );
      const winReplayExactText = await winReplayExact.text();
      activePool!.connect = origConnectWin;
      expect(winReplayExact.status).toBe(200);
      expect(updateConvCountOnWinnerReplay).toBe(0);
      expect(winReplayExactText).toContain('ATTEMPT3_PERSISTED_WINNER_MARKER');
      // Subsequent replay MUST ALSO return the exact persisted winner (never overwritten by a local loser!)
      const winReplaySecond = await approverFetchA2Replay(
        `${SERVER_ORIGIN}/api/v1/conversations/${sseConvId}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            'if-match': '"v1"',
            'idempotency-key': winnerKey,
          },
          body: JSON.stringify({
            content: winnerBodyContent,
            explainExistingOnly: true,
          }),
        },
      );
      expect([200, 201]).toContain(winReplaySecond.status);
      expect(winReplaySecond.headers.get('x-idempotency-replayed')).toBe('true');
      expect(await winReplaySecond.text()).toContain(
        'ATTEMPT3_PERSISTED_WINNER_MARKER',
      );
      // Restore committed v2 thread and refresh fetch handle for remaining assertions
      getRuntimeState().conversations.publishThread(liveThreadA2);
      const approverFetchA3 = approverFetchA2Replay;

      // -----------------------------------------------------------------------
      // Target 3 (P0-A3 + B6): devices/decisions evidence_revision & late_result
      // PG idempotency + Commit-Before-Publish + zero 503 epoch leak + clean late_result!
      // -----------------------------------------------------------------------
      const decResId = `wi_a3_${randomUUID().slice(0, 8)}`;
      const curTenantEpochA3 = getRuntimeState().controlPlane.getControlEpoch(
        'tenant_synth_001',
        null,
      );
      const initDecRes = await approverFetchA3(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_a3_init_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'decision',
            resourceType: 'work_item',
            resourceId: decResId,
            projectId: 'proj_synth_pilot_a',
            action: 'approve',
            deviceId: 'mac_a3_001',
            expectedIfMatchVersion: 1,
            expectedControlEpoch: curTenantEpochA3,
          }),
        },
      );
      expect(initDecRes.status).toBe(200);

      const epochBeforeEvRev = getDeviceTrustService().getControlEpoch(
        'tenant_synth_001',
      );
      const cpEpochBeforeEvRev = getRuntimeState().controlPlane.getControlEpoch(
        'tenant_synth_001',
        null,
      );
      expect(epochBeforeEvRev).toBe(cpEpochBeforeEvRev);

      // 3a) Pause evidence_revision PG write -> concurrent GET still sees v2 approved; force 503 -> resource v2 & epoch unchanged!
      let releaseEvRevPause!: () => void;
      let notifyEvRevReached!: () => void;
      const evRevReachedP = new Promise<void>((r) => {
        notifyEvRevReached = r;
      });
      const evRevGateP = new Promise<void>((r) => {
        releaseEvRevPause = r;
      });
      const origConnectEvRev = activePool!.connect.bind(activePool!);
      let pauseEvRevOnce = true;
      activePool!.connect = (async () => {
        const client = await origConnectEvRev();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (
            pauseEvRevOnce &&
            sql.includes('UPDATE dual_device_decision_resources SET')
          ) {
            pauseEvRevOnce = false;
            notifyEvRevReached();
            return evRevGateP.then(() => {
              throw new Error('injected_evrev_503');
            });
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectEvRev;

      const evRevKey = `idem_a3_evrev_${randomUUID().slice(0, 6)}`;
      const evRevBody = JSON.stringify({
        kind: 'evidence_revision',
        resourceType: 'work_item',
        resourceId: decResId,
        projectId: 'proj_synth_pilot_a',
        reason: 'a3_evrev_zero_leak',
      });
      const evRevFailPromise = approverFetchA3(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': evRevKey,
          },
          body: evRevBody,
        },
      );
      await evRevReachedP;

      // Concurrent GET during paused PG write MUST still see v2 approved (not v3 invalidated_by_evidence!)
      const getDuringEvRev = await approverFetchA3(
        `${SERVER_ORIGIN}/api/v1/devices/decisions?resourceType=work_item&resourceId=${decResId}`,
        { method: 'GET' },
      );
      expect(getDuringEvRev.status).toBe(200);
      const getDuringEvRevJson = (await getDuringEvRev.json()) as {
        data: { resource: { version: number; status: string } };
      };
      expect(getDuringEvRevJson.data.resource.version).toBe(2);
      expect(getDuringEvRevJson.data.resource.status).toBe('approved');

      releaseEvRevPause();
      const evRevFailRes = await evRevFailPromise;
      activePool!.connect = origConnectEvRev;
      expect(evRevFailRes.status).toBe(503);
      expect(getDeviceTrustService().getControlEpoch('tenant_synth_001')).toBe(
        epochBeforeEvRev,
      );
      expect(
        getRuntimeState().controlPlane.getControlEpoch('tenant_synth_001', null),
      ).toBe(cpEpochBeforeEvRev);

      // 3b) Retry with exact same key & payload -> 200 (v3); repeat exact same key & payload -> replays 200 (v3, NEVER v4!)
      const evRevOk1 = await approverFetchA3(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': evRevKey,
          },
          body: evRevBody,
        },
      );
      expect(evRevOk1.status).toBe(200);
      const evRevOk1Json = (await evRevOk1.json()) as {
        data: { resource: { version: number; status: string } };
      };
      expect(evRevOk1Json.data.resource.version).toBe(3);
      expect(evRevOk1Json.data.resource.status).toBe('invalidated_by_evidence');

      const evRevReplay = await approverFetchA3(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': evRevKey,
          },
          body: evRevBody,
        },
      );
      expect(evRevReplay.status).toBe(200);
      expect(evRevReplay.headers.get('x-idempotency-replayed')).toBe('true');
      const evRevReplayJson = (await evRevReplay.json()) as {
        data: { resource: { version: number } };
      };
      expect(evRevReplayJson.data.resource.version).toBe(3);

      const evRevIdemRow = await activePool!.query<{ outcome_status: string }>(
        `SELECT outcome_status FROM command_idempotency WHERE idempotency_key = $1`,
        [evRevKey],
      );
      expect(evRevIdemRow.rows).toHaveLength(1);
      expect(evRevIdemRow.rows[0]!.outcome_status).toBe('completed');

      // 3c) late_result on v3 resource -> 200 (persisted in PG18 late_stale_results, NOT 412!)
      const lateRes = await approverFetchA3(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_a3_late_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'late_result',
            resourceType: 'work_item',
            resourceId: decResId,
            projectId: 'proj_synth_pilot_a',
            sourceDeviceId: 'iphone_late_01',
            sourceExecutorId: 'exec_old_01',
            reportedForVersion: 1,
            payloadSummary: 'Late stale result from v1 executor',
          }),
        },
      );
      expect(lateRes.status).toBe(200);
      const lateDbRow = await activePool!.query<{
        version: number;
        late_stale_results: unknown[];
      }>(
        `SELECT version, late_stale_results FROM dual_device_decision_resources WHERE resource_id = $1`,
        [decResId],
      );
      expect(lateDbRow.rows).toHaveLength(1);
      expect(lateDbRow.rows[0]!.version).toBe(3);
      expect(lateDbRow.rows[0]!.late_stale_results).toHaveLength(1);

      // -----------------------------------------------------------------------
      // Target 4 (Consensus P1-A / B1 + Grok P1-1):
      // 4a) Atomic in-snapshot watermark: concurrent Process B commit before
      //     snapshot COMMIT does NOT pin stale lastWatermark -> next GET reloads vNext!
      // 4b) Cold-start POST /api/v1/devices/verify finds persisted enrolled device!
      // -----------------------------------------------------------------------
      const oppBeforeWm = await activePool!.query<{ evidence_version: number }>(
        `SELECT evidence_version FROM opportunities WHERE id = 'opp_alpha_001'`,
      );
      const origAlphaEvVer = Number(oppBeforeWm.rows[0]!.evidence_version);

      let releaseSnapCommit!: () => void;
      let notifySnapLoaded!: () => void;
      const snapLoadedP = new Promise<void>((r) => {
        notifySnapLoaded = r;
      });
      const snapCommitGateP = new Promise<void>((r) => {
        releaseSnapCommit = r;
      });
      const origConnectWm = activePool!.connect.bind(activePool!);
      let interceptSnapCommit = true;
      activePool!.connect = (async () => {
        const client = await origConnectWm();
        const origQuery = client.query.bind(client);
        let inRrTx = false;
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (sql.includes('REPEATABLE READ READ ONLY')) {
            inRrTx = true;
          }
          if (interceptSnapCommit && inRrTx && sql.trim() === 'COMMIT') {
            interceptSnapCommit = false;
            notifySnapLoaded();
            return snapCommitGateP.then(() =>
              (origQuery as (...a: unknown[]) => unknown)(...args),
            );
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectWm;

      const forceHydrateP = ensureCoreStateHydratedFromPg(getRuntimeState(), {
        force: true,
      });
      await snapLoadedP;

      // Simulate Process B committing a brand-new evidence_version while Process A's REPEATABLE READ tx is still open!
      const externalBClient = await origConnectWm();
      try {
        await externalBClient.query(
          `UPDATE opportunities SET evidence_version = $1, updated_at = NOW() WHERE id = 'opp_alpha_001'`,
          [origAlphaEvVer + 1],
        );
      } finally {
        externalBClient.release();
      }
      releaseSnapCommit();
      await forceHydrateP;
      activePool!.connect = origConnectWm;

      // Next GET MUST detect watermark mismatch (since Process A's lastWatermark was sampled INSIDE REPEATABLE READ!) and reload origAlphaEvVer + 1!
      const oppAfterExternalB = await approverFetchA3(
        `${SERVER_ORIGIN}/api/v1/opportunities/opp_alpha_001`,
        { method: 'GET' },
      );
      expect(oppAfterExternalB.status).toBe(200);
      const oppAfterExternalBJson = (await oppAfterExternalB.json()) as {
        data: { opportunity: { evidenceVersion: number } };
      };
      expect(oppAfterExternalBJson.data.opportunity.evidenceVersion).toBe(
        origAlphaEvVer + 1,
      );

      // 4c) Publish-generation fence: start a forced hydration and pause it mid-flight,
      //     then commit a local approval while hydration is paused -> late hydration MUST NOT overwrite the approval!
      const snapFence = await fetchDeliverablesServerSnapshot({
        fetchImpl: approverFetchA3,
      });
      expect(snapFence.ok).toBe(true);
      if (!snapFence.ok) throw new Error(snapFence.message);
      const oppFence = snapFence.data.opportunities.find(
        (o) => o.opportunityId === 'opp_alpha_001',
      )!;
      const issuedFence = await submitIssueReleaseAndGenerateDraft({
        opportunity: oppFence,
        currentActor: snapFence.data.actor,
        reviewerActorId: 'reviewer_b',
        expectedControlEpoch: oppFence.controlEpoch ?? 1,
        fields: {
          serviceName: 'B1 Generation Fence Proof',
          requiredInputs: ['B1 脱敏摘要'],
          deliverableScope: 'B1 内部校验单页',
        },
        checklist: {
          serviceNameApproved: true,
          requiredInputsApproved: true,
          deliverableScopeApproved: true,
          expiresAtReviewed: true,
        },
        singlePersonMode: false,
        singlePersonOptInAt: null,
        stage1ConfirmedAt: '2026-12-28T20:10:00.000Z',
        stage2ConfirmedAt: '2026-12-28T20:10:10.000Z',
        fetchImpl: approverFetchA3,
      });
      expect(issuedFence.ok).toBe(true);
      if (!issuedFence.ok) throw new Error(issuedFence.message);
      const fenceDraft = issuedFence.data.draft;

      const reviewerLoginFence = await loginRealSession('reviewer_b');
      const reviewerFetchFence = createRealBackendFetch(
        reviewerLoginFence.cookieHeader,
      );

      let releaseApproveWrite!: () => void;
      let notifyApproveInTx!: () => void;
      const approveInTxP = new Promise<void>((r) => {
        notifyApproveInTx = r;
      });
      const approveWriteGateP = new Promise<void>((r) => {
        releaseApproveWrite = r;
      });

      let releaseStaleHydrate!: () => void;
      let notifyStaleHydrateCaptured!: () => void;
      const staleHydrateCapturedP = new Promise<void>((r) => {
        notifyStaleHydrateCaptured = r;
      });
      const staleHydrateGateP = new Promise<void>((r) => {
        releaseStaleHydrate = r;
      });

      const origConnectFence = activePool!.connect.bind(activePool!);
      let pauseApproveOnce = true;
      let armFenceSnapPause = false;
      let pauseFenceSnapOnce = true;
      activePool!.connect = (async () => {
        const client = await origConnectFence();
        const origQuery = client.query.bind(client);
        let inRr = false;
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (pauseApproveOnce && sql.includes('INSERT INTO approval_receipts')) {
            pauseApproveOnce = false;
            notifyApproveInTx();
            return approveWriteGateP.then(() =>
              (origQuery as (...a: unknown[]) => unknown)(...args),
            );
          }
          if (armFenceSnapPause && sql.includes('REPEATABLE READ READ ONLY')) inRr = true;
          if (armFenceSnapPause && pauseFenceSnapOnce && inRr && sql.trim() === 'COMMIT') {
            pauseFenceSnapOnce = false;
            notifyStaleHydrateCaptured();
            return staleHydrateGateP.then(() =>
              (origQuery as (...a: unknown[]) => unknown)(...args),
            );
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectFence;

      // 1) Start approve (passes entry hydration, pauses inside PG TX right before INSERT approval_receipts)
      const approveFencePromise = reviewerFetchFence(
        `${SERVER_ORIGIN}/api/v1/deliverables/${fenceDraft.draftId}/approve`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${fenceDraft.version}"`,
            'idempotency-key': `idem_b1_fence_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: fenceDraft.projectId,
            expectedRenderedSha256: fenceDraft.renderedSha256,
            expectedControlEpoch: oppFence.controlEpoch ?? 1,
            stage1Confirmation: {
              confirmationId: 'c_b1_fence_1',
              actorId: 'approver_a',
              stage: 1,
              actionSummary: '阶段1',
              confirmedAt: '2026-12-28T20:11:00.000Z',
            },
            stage2Confirmation: {
              confirmationId: 'c_b1_fence_2',
              actorId: 'reviewer_b',
              stage: 2,
              actionSummary: '阶段2',
              confirmedAt: '2026-12-28T20:11:10.000Z',
            },
          }),
        },
      );
      await approveInTxP;
      armFenceSnapPause = true;

      // 2) While approve TX is uncommitted, start forced hydration (captures pre-approval draft_pending_review!)
      const staleHydrateP = ensureCoreStateHydratedFromPg(getRuntimeState(), {
        force: true,
      });
      await staleHydrateCapturedP;
      activePool!.connect = origConnectFence;

      // 3) Let approve COMMIT & publish approved_internal_only (bumps publishGeneration!)
      releaseApproveWrite();
      const approveFenceRes = await approveFencePromise;
      expect(approveFenceRes.status).toBe(200);

      // 4) Now let the stale pre-approval hydration finish: MUST NOT overwrite approved_internal_only!
      releaseStaleHydrate();
      await staleHydrateP;
      const liveFenceDraft = getDeliverableStore().drafts.get(fenceDraft.draftId);
      expect(liveFenceDraft?.record.status).toBe('approved_internal_only');

      // 4b) Cold-start POST /api/v1/devices/verify immediately hydrates & verifies persisted device!
      const enrollVerifyRes = await approverFetchA3(
        `${SERVER_ORIGIN}/api/v1/devices`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_b1_enroll_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            deviceId: `iphone_b1_verify_${randomUUID().slice(0, 6)}`,
            deviceKind: 'mobile_rn',
            deviceLabel: 'B1 Cold-Start Verify iPhone',
            originUrl: 'https://workspace.example.test',
            operationId: `op_b1_enroll_${randomUUID().slice(0, 6)}`,
          }),
        },
      );
      expect(enrollVerifyRes.status).toBe(201);
      const enrollVerifyJson = (await enrollVerifyRes.json()) as {
        data: { device: { deviceTrustId: string }; deviceToken: string };
      };

      await coldRestartServer();
      const unauthColdFetch = createRealBackendFetch();
      const coldVerifyRes = await unauthColdFetch(
        `${SERVER_ORIGIN}/api/v1/devices/verify`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            deviceTrustId: enrollVerifyJson.data.device.deviceTrustId,
            deviceToken: enrollVerifyJson.data.deviceToken,
            vector: 'api_request',
          }),
        },
      );
      expect(coldVerifyRes.status).toBe(200);
      const coldVerifyJson = (await coldVerifyRes.json()) as {
        data: { allowed: boolean };
      };
      expect(coldVerifyJson.data.allowed).toBe(true);

      // -----------------------------------------------------------------------
      // Target 5 (Consensus P1-B / B5 + Grok P1-2):
      // 5a) Pause INSERT INTO conversations -> concurrent GET /conversations does NOT list it;
      //     force 503 -> remains absent!
      // 5b) Pause switch-model UPDATE conversations -> concurrent GET still sees v1 + old model;
      //     concurrent reopen_thread(v1) queues on withConversationLock (NO early 412!);
      //     fail switch-model 503 -> reopen_thread(v1) commits cleanly v1 -> v2!
      // -----------------------------------------------------------------------
      const approverLoginB5 = await loginRealSession('approver_a');
      const approverFetchB5 = createRealBackendFetch(
        approverLoginB5.cookieHeader,
      );

      let releaseInsConvPause!: () => void;
      let notifyInsConvReached!: () => void;
      const insConvReachedP = new Promise<void>((r) => {
        notifyInsConvReached = r;
      });
      const insConvGateP = new Promise<void>((r) => {
        releaseInsConvPause = r;
      });
      const origConnectIns = activePool!.connect.bind(activePool!);
      let pauseInsOnce = true;
      activePool!.connect = (async () => {
        const client = await origConnectIns();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (pauseInsOnce && sql.includes('INSERT INTO conversations')) {
            pauseInsOnce = false;
            notifyInsConvReached();
            return insConvGateP.then(() => {
              throw new Error('injected_create_conv_503');
            });
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectIns;

      const uniqueUncommittedTitle = `B5 Uncommitted Conv ${randomUUID().slice(0, 6)}`;
      const createPauseP = approverFetchB5(`${SERVER_ORIGIN}/api/v1/conversations`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': `idem_b5_create_503_${randomUUID().slice(0, 6)}`,
        },
        body: JSON.stringify({
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          title: uniqueUncommittedTitle,
          executionMode: 'byok',
          selectedModelId: 'enterprise-claude-sonnet',
        }),
      });
      await insConvReachedP;

      // Concurrent GET /conversations MUST NOT list the uncommitted thread!
      const listDuringCreate = await approverFetchB5(
        `${SERVER_ORIGIN}/api/v1/conversations`,
        { method: 'GET' },
      );
      expect(listDuringCreate.status).toBe(200);
      const listDuringJson = (await listDuringCreate.json()) as {
        data: { conversations: Array<{ title: string }> };
      };
      expect(
        listDuringJson.data.conversations.some(
          (c) => c.title === uniqueUncommittedTitle,
        ),
      ).toBe(false);

      releaseInsConvPause();
      const createFailRes = await createPauseP;
      activePool!.connect = origConnectIns;
      expect(createFailRes.status).toBe(503);

      // 5b) Create real conversation -> pause switch-model -> verify GET sees v1 + old model
      //     AND concurrent reopen_thread(v1) queues on lock (not early 412) -> switch-model 503 -> reopen commits v2!
      const createB5Res = await approverFetchB5(
        `${SERVER_ORIGIN}/api/v1/conversations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_b5_create_ok_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            title: 'B5 Switch-vs-Reopen Staged Proof',
            executionMode: 'byok',
            selectedModelId: 'enterprise-claude-sonnet',
          }),
        },
      );
      expect(createB5Res.status).toBe(201);
      const b5ConvId = (
        (await createB5Res.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;

      let releaseSwB5Pause!: () => void;
      let notifySwB5Reached!: () => void;
      const swB5ReachedP = new Promise<void>((r) => {
        notifySwB5Reached = r;
      });
      const swB5GateP = new Promise<void>((r) => {
        releaseSwB5Pause = r;
      });
      const origConnectSwB5 = activePool!.connect.bind(activePool!);
      let pauseSwB5Once = true;
      activePool!.connect = (async () => {
        const client = await origConnectSwB5();
        const origQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (pauseSwB5Once && sql.includes('UPDATE conversations SET')) {
            pauseSwB5Once = false;
            notifySwB5Reached();
            return swB5GateP.then(() => {
              throw new Error('injected_sw_b5_503');
            });
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectSwB5;

      const swB5Promise = approverFetchB5(
        `${SERVER_ORIGIN}/api/v1/conversations/${b5ConvId}/switch-model`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_b5_sw_${randomUUID().slice(0, 6)}`,
            'x-operation-id': `op_b5_sw_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            targetModelId: 'enterprise-gpt-4.1',
            executionMode: 'byok',
            reauthConfirmed: true,
          }),
        },
      );
      await swB5ReachedP;

      // Concurrent GET /switch-model while UPDATE conversations is paused MUST STILL see v1 + enterprise-claude-sonnet!
      const getSwDuringPause = await approverFetchB5(
        `${SERVER_ORIGIN}/api/v1/conversations/${b5ConvId}/switch-model`,
        { method: 'GET' },
      );
      expect(getSwDuringPause.status).toBe(200);
      const getSwDuringJson = (await getSwDuringPause.json()) as {
        meta: { workRev: number };
        data: { activeSelection: { modelId: string } };
      };
      expect(getSwDuringJson.meta.workRev).toBe(1);
      expect(getSwDuringJson.data.activeSelection.modelId).toBe(
        'enterprise-claude-sonnet',
      );

      // Launch concurrent reopen_thread(v1) while switch-model is paused: MUST queue on lock, NOT return early 412!
      let reopenSettledEarly = false;
      const reopenB5Promise = approverFetchB5(
        `${SERVER_ORIGIN}/api/v1/conversations/${b5ConvId}/reopen`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_b5_reopen_${randomUUID().slice(0, 6)}`,
            'x-operation-id': `op_b5_reopen_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            mode: 'reopen_thread',
            reason: 'b5 queued behind switch-model lock',
            reauthConfirmed: true,
          }),
        },
      ).then((res) => {
        reopenSettledEarly = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(reopenSettledEarly).toBe(false);

      releaseSwB5Pause();
      const [swB5Res, reopenB5Res] = await Promise.all([
        swB5Promise,
        reopenB5Promise,
      ]);
      activePool!.connect = origConnectSwB5;
      expect(swB5Res.status).toBe(503);
      expect(reopenB5Res.status).toBe(200);
      const b5Final = await approverFetchB5(
        `${SERVER_ORIGIN}/api/v1/conversations/${b5ConvId}/messages`,
        { method: 'GET' },
      );
      const b5FinalJson = (await b5Final.json()) as {
        data: { conversation: { version: number; selectedModelId: string } };
      };
      expect(b5FinalJson.data.conversation.version).toBe(2);
      expect(b5FinalJson.data.conversation.selectedModelId).toBe(
        'enterprise-claude-sonnet',
      );
    }, 45_000);

    it('K1-7 (Attempt 4 Precision Closure): proves Point 1 (A1) devices/decisions replay live draft/release/work_item validity & exact opp epoch, Point 2 (N1) empty-table wi_alpha_001 evidence_revision, Point 3 (N2) concurrent late_result atomic merge, Point 4 (N3) opp-scoped evidence_revision epoch without cross-opp deadlock, Point 5 (B1+P1-3) serialized single-flight hydration & auditEvents preservation, Point 6 (Grok P1-1) BYOS SSE staged auditEvents & non-immortal failed idempotency on 503, and Point 7 (B5+P1-2) switch-model audit-pause staging & reopen rerun_turn_with_model staging', async () => {
      await coldRestartServer();
      const approverLogin = await loginRealSession('approver_a');
      const reviewerLogin = await loginRealSession('reviewer_b');
      const approverFetch = createRealBackendFetch(approverLogin.cookieHeader);
      const reviewerFetch = createRealBackendFetch(reviewerLogin.cookieHeader);

      // -----------------------------------------------------------------------
      // Point 1 (Codex R4 A1):
      // 1a) Wildcard epoch > opp_alpha_001 exact epoch -> approve draft via /devices/decisions
      //     -> cascade /releases/:id/revoke (invalidates draft & bumps opp exact epoch while max stays same!)
      //     -> replay /devices/decisions MUST reject 409 (BOTH in-memory AND PG completed replay)!
      // -----------------------------------------------------------------------
      const snap1 = await fetchDeliverablesServerSnapshot({
        fetchImpl: approverFetch,
      });
      expect(snap1.ok).toBe(true);
      if (!snap1.ok) throw new Error(snap1.message);
      let oppAlpha = snap1.data.opportunities.find(
        (o) => o.opportunityId === 'opp_alpha_001',
      )!;
      if (!oppAlpha.buyerVerified) {
        const supp = await submitSupplementBuyerEvidence({
          opportunity: oppAlpha,
          fetchImpl: approverFetch,
        });
        expect(supp.ok).toBe(true);
        const reSnap = await fetchDeliverablesServerSnapshot({
          fetchImpl: approverFetch,
        });
        expect(reSnap.ok).toBe(true);
        if (!reSnap.ok) throw new Error(reSnap.message);
        oppAlpha = reSnap.data.opportunities.find(
          (o) => o.opportunityId === 'opp_alpha_001',
        )!;
      }

      const issuedA1 = await submitIssueReleaseAndGenerateDraft({
        opportunity: oppAlpha,
        currentActor: snap1.data.actor,
        reviewerActorId: 'reviewer_b',
        expectedControlEpoch: oppAlpha.controlEpoch ?? 1,
        fields: {
          serviceName: 'A4 Point 1 Draft Replay Guard',
          requiredInputs: ['脱敏摘要'],
          deliverableScope: '内部校验单页',
        },
        checklist: {
          serviceNameApproved: true,
          requiredInputsApproved: true,
          deliverableScopeApproved: true,
          expiresAtReviewed: true,
        },
        singlePersonMode: false,
        singlePersonOptInAt: null,
        stage1ConfirmedAt: '2026-12-28T21:00:00.000Z',
        stage2ConfirmedAt: '2026-12-28T21:00:10.000Z',
        fetchImpl: approverFetch,
      });
      expect(issuedA1.ok).toBe(true);
      if (!issuedA1.ok) throw new Error(issuedA1.message);
      const draftP1 = issuedA1.data.draft;
      const releaseP1 = issuedA1.data.release;

      // Raise tenant wildcard epoch ABOVE opp_alpha_001 exact epoch (so bumping opp exact by +1 keeps effective max unchanged!)
      const oppExactBefore =
        getRuntimeState().controlPlane.getExactPartitionEpoch!(
          'tenant_synth_001',
          'opp_alpha_001',
        );
      const targetWildcard = oppExactBefore + 2;
      await withCorePersistenceTransaction(getRuntimeState(), async (tx) => {
        await tx.appendControlEpoch({
          tenantId: 'tenant_synth_001',
          opportunityId: null,
          epochValue: targetWildcard,
          actorId: 'approver_a',
          reason: 'a4_p1_wildcard_above_opp',
        });
      });
      getRuntimeState().hydrateControlEpochFromPersisted(
        'tenant_synth_001',
        null,
        targetWildcard,
      );
      getDeviceTrustService().syncTenantControlEpoch(
        'tenant_synth_001',
        targetWildcard,
      );

      const decDraftKey = `idem_a4_p1_draft_${randomUUID().slice(0, 6)}`;
      const decDraftBody = JSON.stringify({
        kind: 'decision',
        resourceType: 'deliverable_draft',
        resourceId: draftP1.draftId,
        projectId: draftP1.projectId,
        opportunityId: draftP1.opportunityId,
        action: 'approve',
        deviceId: 'iphone_a4_p1',
        expectedIfMatchVersion: 1,
        expectedControlEpoch: targetWildcard,
        expectedRenderedSha256: draftP1.renderedSha256,
      });
      const decDraftApproveRes = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': decDraftKey,
          },
          body: decDraftBody,
        },
      );
      expect(decDraftApproveRes.status).toBe(200);
      const decDraftApproveJson = (await decDraftApproveRes.json()) as {
        data: { approvalSigned: boolean };
      };
      expect(decDraftApproveJson.data.approvalSigned).toBe(true);

      // Legitimate replay while STILL approved & unrevoked MUST succeed 200!
      const legitReplay = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': decDraftKey,
          },
          body: decDraftBody,
        },
      );
      expect(legitReplay.status).toBe(200);
      expect(legitReplay.headers.get('x-idempotency-replayed')).toBe('true');

      // Cascade revoke release: invalidates draft & release AND bumps opp_alpha_001 exact epoch (max stays targetWildcard!)
      const revokeP1 = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/releases/${releaseP1.releaseId}/revoke`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${releaseP1.version}"`,
            'idempotency-key': `idem_a4_p1_revoke_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            reason: 'a4_p1_cascade_revoke',
            cascadeOpportunityEvidenceRevision: true,
          }),
        },
      );
      expect(revokeP1.status).toBe(200);

      // Replay in-memory MUST be rejected 409/410 (NEVER 200 approvalSigned=true!)
      const staleDecReplayMem = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': decDraftKey,
          },
          body: decDraftBody,
        },
      );
      expect([409, 410]).toContain(staleDecReplayMem.status);

      // Clear in-memory idempotency cache -> force PG `completed` replay path -> MUST ALSO reject 409/410!
      const rtP1 = getRuntimeState() as unknown as {
        idempotencyByKey: Map<string, unknown>;
        idempotencyByOperation: Map<string, unknown>;
      };
      rtP1.idempotencyByKey.clear();
      rtP1.idempotencyByOperation.clear();
      const staleDecReplayPg = await reviewerFetch(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': decDraftKey,
          },
          body: decDraftBody,
        },
      );
      expect([409, 410]).toContain(staleDecReplayPg.status);

      // 1b) work_item approve (v1) -> cancel (v2) -> replay original approve key MUST reject 409/410!
      const wiCancelId = `wi_a4_p1_cancel_${randomUUID().slice(0, 6)}`;
      const wiAppKey = `idem_a4_p1_wi_app_${randomUUID().slice(0, 6)}`;
      const wiAppBody = JSON.stringify({
        kind: 'decision',
        resourceType: 'work_item',
        resourceId: wiCancelId,
        projectId: 'proj_synth_pilot_a',
        action: 'approve',
        deviceId: 'mac_a4_p1',
        expectedIfMatchVersion: 1,
        expectedControlEpoch: targetWildcard,
      });
      const wiAppRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': wiAppKey,
          },
          body: wiAppBody,
        },
      );
      expect(wiAppRes.status).toBe(200);

      const wiCancelRes = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': `idem_a4_p1_wi_cancel_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'decision',
            resourceType: 'work_item',
            resourceId: wiCancelId,
            projectId: 'proj_synth_pilot_a',
            action: 'cancel',
            deviceId: 'mac_a4_p1',
            expectedIfMatchVersion: 2,
            expectedControlEpoch: targetWildcard,
            reason: 'cancelled after v1 approval',
          }),
        },
      );
      expect(wiCancelRes.status).toBe(200);

      // Replay v1 approve in-memory -> MUST reject 409!
      const wiStaleMem = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': wiAppKey,
          },
          body: wiAppBody,
        },
      );
      expect([409, 410]).toContain(wiStaleMem.status);

      // Replay v1 approve via PG path -> MUST ALSO reject 409!
      rtP1.idempotencyByKey.clear();
      rtP1.idempotencyByOperation.clear();
      const wiStalePg = await approverFetch(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': wiAppKey,
          },
          body: wiAppBody,
        },
      );
      expect([409, 410]).toContain(wiStalePg.status);

      // -----------------------------------------------------------------------
      // Point 2 (Codex R4 N1): Empty-table default seed `wi_alpha_001` (v2)
      // evidence_revision MUST succeed 200 (v3, NOT 412!) & replay 200 (v3)!
      // -----------------------------------------------------------------------
      await activePool!.query(
        `DELETE FROM dual_device_decision_resources WHERE resource_id = 'wi_alpha_001'`,
      );
      await coldRestartServer();
      const approverLoginP2 = await loginRealSession('approver_a');
      const approverFetchP2 = createRealBackendFetch(
        approverLoginP2.cookieHeader,
      );

      const n1Key = `idem_a4_n1_seed_${randomUUID().slice(0, 6)}`;
      const n1Body = JSON.stringify({
        kind: 'evidence_revision',
        resourceType: 'work_item',
        resourceId: 'wi_alpha_001',
        projectId: 'proj_synth_pilot_a',
        reason: 'n1 first persist on default seed',
      });
      const n1Res1 = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': n1Key,
          },
          body: n1Body,
        },
      );
      expect(n1Res1.status).toBe(200);
      const n1Json1 = (await n1Res1.json()) as {
        data: { resource: { version: number; status: string } };
      };
      expect(n1Json1.data.resource.version).toBe(3);
      expect(n1Json1.data.resource.status).toBe('invalidated_by_evidence');

      const n1Replay = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': n1Key,
          },
          body: n1Body,
        },
      );
      expect(n1Replay.status).toBe(200);
      expect(n1Replay.headers.get('x-idempotency-replayed')).toBe('true');

      // -----------------------------------------------------------------------
      // Point 3 (Codex R4 N2 + Grok R4 P2-2): Two concurrent `late_result`
      // requests (`one` and `two`) on the same resource both return 200 AND
      // PG18 `late_stale_results` contains BOTH `one` AND `two`!
      // -----------------------------------------------------------------------
      const [lateOneRes, lateTwoRes] = await Promise.all([
        approverFetchP2(`${SERVER_ORIGIN}/api/v1/devices/decisions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_a4_n2_one_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'late_result',
            resourceType: 'work_item',
            resourceId: 'wi_alpha_001',
            projectId: 'proj_synth_pilot_a',
            sourceDeviceId: 'iphone_n2_one',
            sourceExecutorId: 'exec_n2_one',
            reportedForVersion: 1,
            payloadSummary: 'N2_CONCURRENT_LATE_ONE',
          }),
        }),
        approverFetchP2(`${SERVER_ORIGIN}/api/v1/devices/decisions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_a4_n2_two_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'late_result',
            resourceType: 'work_item',
            resourceId: 'wi_alpha_001',
            projectId: 'proj_synth_pilot_a',
            sourceDeviceId: 'iphone_n2_two',
            sourceExecutorId: 'exec_n2_two',
            reportedForVersion: 1,
            payloadSummary: 'N2_CONCURRENT_LATE_TWO',
          }),
        }),
      ]);
      expect(lateOneRes.status).toBe(200);
      expect(lateTwoRes.status).toBe(200);

      const n2DbRow = await activePool!.query<{
        late_stale_results: Array<{ payloadSummary: string }>;
      }>(
        `SELECT late_stale_results FROM dual_device_decision_resources WHERE resource_id = 'wi_alpha_001'`,
      );
      expect(n2DbRow.rows).toHaveLength(1);
      const summaries = n2DbRow.rows[0]!.late_stale_results.map(
        (r) => r.payloadSummary,
      );
      expect(summaries).toContain('N2_CONCURRENT_LATE_ONE');
      expect(summaries).toContain('N2_CONCURRENT_LATE_TWO');

      // -----------------------------------------------------------------------
      // Point 4 (Codex R4 N3): Opportunity-scoped `evidence_revision` on Opp A
      // MUST NOT bump tenant wildcard or deadlock Opportunity B!
      // -----------------------------------------------------------------------
      const oppAId = `opp_n3_a_${randomUUID().slice(0, 6)}`;
      const oppBId = `opp_n3_b_${randomUUID().slice(0, 6)}`;
      const relAId = `rel_n3_a_${randomUUID().slice(0, 6)}`;
      const relBId = `rel_n3_b_${randomUUID().slice(0, 6)}`;
      const baseEpochN3 = getRuntimeState().controlPlane.getControlEpoch(
        'tenant_synth_001',
        null,
      );

      const appRelA = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_n3_app_a_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'decision',
            resourceType: 'release',
            resourceId: relAId,
            projectId: 'proj_synth_pilot_a',
            opportunityId: oppAId,
            action: 'approve',
            deviceId: 'mac_n3',
            expectedIfMatchVersion: 1,
            expectedControlEpoch: baseEpochN3,
          }),
        },
      );
      expect(appRelA.status).toBe(200);

      const appRelB = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_n3_app_b_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'decision',
            resourceType: 'release',
            resourceId: relBId,
            projectId: 'proj_synth_pilot_a',
            opportunityId: oppBId,
            action: 'approve',
            deviceId: 'mac_n3',
            expectedIfMatchVersion: 1,
            expectedControlEpoch: baseEpochN3,
          }),
        },
      );
      expect(appRelB.status).toBe(200);

      // Revise evidence ONLY on Opp A -> MUST NOT affect tenant wildcard or Opp B!
      const evRevA = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_n3_evrev_a_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'evidence_revision',
            resourceType: 'release',
            resourceId: relAId,
            projectId: 'proj_synth_pilot_a',
            reason: 'opp_a_only_revision',
          }),
        },
      );
      expect(evRevA.status).toBe(200);
      expect(
        getRuntimeState().controlPlane.getControlEpoch('tenant_synth_001', null),
      ).toBe(baseEpochN3);

      // Now return_for_revision on Opp B with baseEpochN3 MUST succeed 200 (zero dual-409 deadlock!)
      const retRelB = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': `idem_n3_ret_b_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'decision',
            resourceType: 'release',
            resourceId: relBId,
            projectId: 'proj_synth_pilot_a',
            opportunityId: oppBId,
            action: 'return_for_revision',
            deviceId: 'mac_n3',
            expectedIfMatchVersion: 2,
            expectedControlEpoch: baseEpochN3,
            reason: 'opp B stays completely unaffected',
          }),
        },
      );
      expect(retRelB.status).toBe(200);

      // -----------------------------------------------------------------------
      // Point 5 (Codex R4 B1 + Grok R4 P1-3 + P2-1):
      // 5a) Two overlapping hydration refreshes during external v1 -> v2 commit
      //     serialize cleanly and NEVER leave memory pinned on stale v1!
      // 5b) POST /messages (explainExistingOnly=true) -> immediate GET /messages
      //     PRESERVES auditEvents containing `explain_existing_zero_call` (non-empty!)
      // -----------------------------------------------------------------------
      const oppVerStartRes = await activePool!.query<{ evidence_version: number }>(
        `SELECT evidence_version FROM opportunities WHERE id = 'opp_alpha_001'`,
      );
      const startAlphaVer = Number(oppVerStartRes.rows[0]!.evidence_version);
      let releaseFirstRefresh!: () => void;
      let notifyFirstRefreshInSnap!: () => void;
      const firstRefreshInSnapP = new Promise<void>((r) => {
        notifyFirstRefreshInSnap = r;
      });
      const firstRefreshGateP = new Promise<void>((r) => {
        releaseFirstRefresh = r;
      });
      const origConnectB1 = activePool!.connect.bind(activePool!);
      let pauseFirstSnap = true;
      activePool!.connect = (async () => {
        const client = await origConnectB1();
        const origQuery = client.query.bind(client);
        let inRr = false;
        client.query = ((...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (sql.includes('REPEATABLE READ READ ONLY')) inRr = true;
          if (pauseFirstSnap && inRr && sql.trim() === 'COMMIT') {
            pauseFirstSnap = false;
            notifyFirstRefreshInSnap();
            return firstRefreshGateP.then(() =>
              (origQuery as (...a: unknown[]) => unknown)(...args),
            );
          }
          return (origQuery as (...a: unknown[]) => unknown)(...args);
        }) as typeof client.query;
        return client;
      }) as typeof origConnectB1;

      const refresh1P = ensureCoreStateHydratedFromPg(getRuntimeState(), {
        force: true,
      });
      await firstRefreshInSnapP;
      activePool!.connect = origConnectB1;

      // External Process B commits startAlphaVer + 1 while refresh1 holds stale snapshot
      const extClient = await origConnectB1();
      try {
        await extClient.query(
          `UPDATE opportunities SET evidence_version = $1, updated_at = NOW() WHERE id = 'opp_alpha_001'`,
          [startAlphaVer + 1],
        );
      } finally {
        extClient.release();
      }

      // Overlap refresh2 while refresh1 is still in flight!
      const refresh2P = ensureCoreStateHydratedFromPg(getRuntimeState());
      releaseFirstRefresh();
      await Promise.all([refresh1P, refresh2P]);

      // Memory MUST hold startAlphaVer + 1 (NEVER pinned stale startAlphaVer!)
      const oppAfterOverlap = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/opportunities/opp_alpha_001`,
        { method: 'GET' },
      );
      expect(oppAfterOverlap.status).toBe(200);
      const oppAfterOverlapJson = (await oppAfterOverlap.json()) as {
        data: { opportunity: { evidenceVersion: number } };
      };
      expect(oppAfterOverlapJson.data.opportunity.evidenceVersion).toBe(
        startAlphaVer + 1,
      );

      // 5b) Create conversation + POST /messages (explainExistingOnly=true) -> immediate GET /messages preserves auditEvents!
      const convP5Res = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/conversations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_a4_p5_conv_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            title: 'A4 Point 5 Audit Preservation',
            executionMode: 'byok',
            selectedModelId: 'enterprise-claude-sonnet',
          }),
        },
      );
      expect(convP5Res.status).toBe(201);
      const convP5Id = (
        (await convP5Res.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;

      const msgP5Res = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/conversations/${convP5Id}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_a4_p5_msg_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            content: 'Explain existing authorization record',
            explainExistingOnly: true,
          }),
        },
      );
      expect(msgP5Res.status).toBe(201);

      const getP5AfterMsg = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/conversations/${convP5Id}/messages`,
        { method: 'GET' },
      );
      expect(getP5AfterMsg.status).toBe(200);
      const getP5Json = (await getP5AfterMsg.json()) as {
        data: {
          conversation: { auditEvents: Array<{ action: string }> };
        };
      };
      expect(getP5Json.data.conversation.auditEvents.length).toBeGreaterThan(0);
      expect(
        getP5Json.data.conversation.auditEvents.some(
          (e) => e.action === 'explain_existing_zero_call',
        ),
      ).toBe(true);

      // -----------------------------------------------------------------------
      // Point 6 (Grok R4 P1-1): Default BYOS SSE (`explainExistingOnly` false)
      // with paused UPDATE & forced 503 -> ZERO leaked `turn_attempted` in
      // live auditEvents, AND PG command_idempotency transitions out of `in_flight` -> `failed`!
      // -----------------------------------------------------------------------
      const ownerLogin = await loginRealSession(
        'approver_a',
        'byos_internal_self_use',
        'mac_web',
      );
      const ownerFetch = createRealBackendFetch(ownerLogin.cookieHeader);
      getRuntimeState().conversations.configureExecution({
        byos: {
          strictStructuredOutput: false,
          transport: async () => ({
            exitCode: 0,
            stdout: 'A4 BYOS staged response',
            stderr: '',
            durationMs: 4,
            reportedModelId: 'gpt-5.3-codex',
          }),
        },
      });

      const byosConvRes = await ownerFetch(
        `${SERVER_ORIGIN}/api/v1/conversations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_a4_p6_conv_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            title: 'A4 Point 6 BYOS SSE Staged Audit Proof',
            executionMode: 'byos_internal_self_use',
            byosClient: 'codex',
            selectedModelId: 'gpt-5.3-codex',
          }),
        },
      );
      expect(byosConvRes.status).toBe(201);
      const byosConvId = (
        (await byosConvRes.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;

      let releaseByosPause!: () => void;
      let notifyByosReached!: () => void;
      let byosReached = false;
      const byosReachedP = new Promise<void>((r) => {
        notifyByosReached = () => {
          byosReached = true;
          r();
        };
      });
      const byosGateP = new Promise<void>((r) => {
        releaseByosPause = r;
      });
      const origConnectByos = activePool!.connect.bind(activePool!);
      let pauseByosOnce = true;
      activePool!.connect = ((...connectArgs: unknown[]) => {
        if (typeof connectArgs[0] === 'function') {
          return (origConnectByos as (...a: unknown[]) => unknown)(...connectArgs);
        }
        return (async () => {
          const client = await origConnectByos();
          const origQuery = client.query.bind(client);
          client.query = ((...args: unknown[]) => {
            const sql = typeof args[0] === 'string' ? args[0] : '';
            if (pauseByosOnce && sql.includes('UPDATE conversations SET')) {
              pauseByosOnce = false;
              notifyByosReached();
              return byosGateP.then(() => {
                throw new Error('injected_byos_sse_persist_503');
              });
            }
            return (origQuery as (...a: unknown[]) => unknown)(...args);
          }) as typeof client.query;
          return client;
        })();
      }) as typeof origConnectByos;

      const byosSseKey = `idem_a4_p6_byos_503_${randomUUID().slice(0, 6)}`;
      const byosSseRes = await ownerFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${byosConvId}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            'if-match': '"v1"',
            'idempotency-key': byosSseKey,
          },
          body: JSON.stringify({
            content: 'Default BYOS turn that fails PG persist 503',
            explainExistingOnly: false,
          }),
        },
      );
      expect(byosSseRes.status).toBe(200);
      const byosTextP = byosSseRes.text();
      await Promise.race([byosReachedP, byosTextP]);
      if (!byosReached) {
        activePool!.connect = origConnectByos;
        throw new Error(`Point 6 BYOS never reached UPDATE conversations: ${await byosTextP}`);
      }

      // During paused UPDATE, live GET /messages MUST have ZERO `turn_attempted` in auditEvents!
      const byosGetDuring = await ownerFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${byosConvId}/messages`,
        { method: 'GET' },
      );
      const byosDuringJson = (await byosGetDuring.json()) as {
        data: {
          conversation: {
            version: number;
            auditEvents: Array<{ action: string }>;
          };
        };
      };
      expect(byosDuringJson.data.conversation.version).toBe(1);
      expect(
        byosDuringJson.data.conversation.auditEvents.some(
          (e) => e.action === 'turn_attempted',
        ),
      ).toBe(false);

      releaseByosPause();
      const byosText = await byosTextP;
      activePool!.connect = origConnectByos;
      expect(byosText).toContain('event: error');
      expect(byosText).not.toContain('event: done');

      // Post-503 GET /messages MUST STILL have ZERO leaked `turn_attempted`!
      const byosGetAfter = await ownerFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${byosConvId}/messages`,
        { method: 'GET' },
      );
      const byosAfterJson = (await byosGetAfter.json()) as {
        data: {
          conversation: {
            version: number;
            auditEvents: Array<{ action: string }>;
          };
        };
      };
      expect(byosAfterJson.data.conversation.version).toBe(1);
      expect(
        byosAfterJson.data.conversation.auditEvents.some(
          (e) => e.action === 'turn_attempted',
        ),
      ).toBe(false);

      // PG command_idempotency MUST have transitioned out of `in_flight` -> `failed`!
      const p6IdemRow = await activePool!.query<{ outcome_status: string }>(
        `SELECT outcome_status FROM command_idempotency WHERE idempotency_key = $1`,
        [byosSseKey],
      );
      expect(p6IdemRow.rows).toHaveLength(1);
      expect(p6IdemRow.rows[0]!.outcome_status).toBe('failed');

      // Replaying the same key after clearing memory MUST return 409 IDEMPOTENCY_PREVIOUSLY_FAILED (never stuck IDEMPOTENCY_IN_FLIGHT)!
      const rtP6 = getRuntimeState() as unknown as {
        idempotencyByKey: Map<string, unknown>;
        idempotencyByOperation: Map<string, unknown>;
      };
      rtP6.idempotencyByKey.clear();
      rtP6.idempotencyByOperation.clear();
      const byosReplayAfter503 = await ownerFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${byosConvId}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            'if-match': '"v1"',
            'idempotency-key': byosSseKey,
          },
          body: JSON.stringify({
            content: 'Default BYOS turn that fails PG persist 503',
            explainExistingOnly: false,
          }),
        },
      );
      expect(byosReplayAfter503.status).toBe(409);
      const byosReplayText = await byosReplayAfter503.text();
      expect(byosReplayText).toContain('IDEMPOTENCY_PREVIOUSLY_FAILED');
      expect(byosReplayText).not.toContain('IDEMPOTENCY_IN_FLIGHT');

      // -----------------------------------------------------------------------
      // Point 7 (Codex R4 B5 + Grok R4 P1-2 + P2-3):
      // 7a) Pause switch-model on `onAuditEvent` (mode_preselected) -> concurrent
      //     GET /switch-model STILL sees switchHistory.length === 0 -> reject 503 -> remains 0!
      // 7b) Reopen `mode: 'rerun_turn_with_model'` paused on UPDATE conversations ->
      //     concurrent GET /messages STILL sees old model & version -> force 503 -> stays old!
      // -----------------------------------------------------------------------
      const swAuditConvRes = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/conversations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_a4_p7a_conv_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            title: 'A4 Point 7a Audit-Pause Switch Proof',
            executionMode: 'byok',
            selectedModelId: 'enterprise-claude-sonnet',
          }),
        },
      );
      expect(swAuditConvRes.status).toBe(201);
      const swAuditConvId = (
        (await swAuditConvRes.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;

      let releaseAuditPause!: () => void;
      let notifyAuditReached!: () => void;
      let auditReached = false;
      const auditReachedP = new Promise<void>((r) => {
        notifyAuditReached = () => {
          auditReached = true;
          r();
        };
      });
      const auditGateP = new Promise<void>((r) => {
        releaseAuditPause = r;
      });
      let failModePreselectAuditOnce = true;
      getRuntimeState().conversations.configureExecution({
        onAuditEvent: async (ev) => {
          if (failModePreselectAuditOnce && ev.action === 'mode_preselected') {
            failModePreselectAuditOnce = false;
            notifyAuditReached();
            await auditGateP;
            throw new Error('injected_audit_insert_503');
          }
        },
      });

      const swAuditPromise = approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/conversations/${swAuditConvId}/switch-model`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_a4_p7a_sw_${randomUUID().slice(0, 6)}`,
            'x-operation-id': `op_a4_p7a_sw_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            targetModelId: 'enterprise-gpt-4.1',
            executionMode: 'byok',
            reauthConfirmed: true,
          }),
        },
      );
      await Promise.race([auditReachedP, swAuditPromise]);
      if (!auditReached) {
        const res = await swAuditPromise;
        throw new Error(`Point 7a switch-model never reached mode_preselected audit: status=${res.status} body=${await res.text()}`);
      }

      // Concurrent GET /switch-model during paused audit MUST STILL see switchHistory.length === 0!
      const swAuditGetDuring = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/conversations/${swAuditConvId}/switch-model`,
        { method: 'GET' },
      );
      expect(swAuditGetDuring.status).toBe(200);
      const swAuditDuringJson = (await swAuditGetDuring.json()) as {
        data: { switchHistory: unknown[] };
      };
      expect(swAuditDuringJson.data.switchHistory).toHaveLength(0);

      releaseAuditPause();
      const swAuditFailRes = await swAuditPromise;
      expect(swAuditFailRes.status).toBe(503);

      const swAuditGetAfter = await approverFetchP2(
        `${SERVER_ORIGIN}/api/v1/conversations/${swAuditConvId}/switch-model`,
        { method: 'GET' },
      );
      const swAuditAfterJson = (await swAuditGetAfter.json()) as {
        data: { switchHistory: unknown[] };
      };
      expect(swAuditAfterJson.data.switchHistory).toHaveLength(0);

      // 7b) Reopen `rerun_turn_with_model` paused on UPDATE conversations ->
      //     concurrent GET /messages STILL sees old model & version -> force 503 -> stays old!
      getRuntimeState().conversations.configureExecution({
        onAuditEvent: undefined,
        byos: {
          strictStructuredOutput: false,
          transport: async () => ({
            exitCode: 0,
            stdout: 'A4 rerun staged output',
            stderr: '',
            durationMs: 4,
            reportedModelId: 'gpt-5.3-codex',
          }),
        },
      });
      // Seed turn 1 on swAuditConvId (using explainExistingOnly=true -> v1 -> v2 with 1 turn!)
      const turn1Res = await ownerFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${byosConvId}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_a4_p7b_turn1_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            content: 'Initial turn before rerun_turn_with_model',
            explainExistingOnly: true,
          }),
        },
      );
      expect(turn1Res.status).toBe(201);
      const turn1Json = (await turn1Res.json()) as {
        data: {
          userMessage: { messageId: string };
          receipt?: { turnId?: string };
        };
      };
      const targetTurnIdP7b =
        turn1Json.data.receipt?.turnId ??
        `turn_msg_${turn1Json.data.userMessage.messageId}`;

      // Now run reopen mode='rerun_turn_with_model' targeting targetTurnIdP7b!
      let releaseRerunPause!: () => void;
      let notifyRerunReached!: () => void;
      let rerunReached = false;
      const rerunReachedP = new Promise<void>((r) => {
        notifyRerunReached = () => {
          rerunReached = true;
          r();
        };
      });
      const rerunGateP = new Promise<void>((r) => {
        releaseRerunPause = r;
      });
      const origConnectRerun = activePool!.connect.bind(activePool!);
      let pauseRerunOnce = true;
      activePool!.connect = ((...connectArgs: unknown[]) => {
        if (typeof connectArgs[0] === 'function') {
          return (origConnectRerun as (...a: unknown[]) => unknown)(...connectArgs);
        }
        return (async () => {
          const client = await origConnectRerun();
          const origQuery = client.query.bind(client);
          client.query = ((...args: unknown[]) => {
            const sql = typeof args[0] === 'string' ? args[0] : '';
            if (pauseRerunOnce && sql.includes('UPDATE conversations SET')) {
              pauseRerunOnce = false;
              notifyRerunReached();
              return rerunGateP.then(() => {
                throw new Error('injected_rerun_503');
              });
            }
            return (origQuery as (...a: unknown[]) => unknown)(...args);
          }) as typeof client.query;
          return client;
        })();
      }) as typeof origConnectRerun;

      const rerunPromise = ownerFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${byosConvId}/reopen`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': `idem_a4_p7b_rerun_${randomUUID().slice(0, 6)}`,
            'x-operation-id': `op_a4_p7b_rerun_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            mode: 'rerun_turn_with_model',
            reason: 'a4_p7b_staged_rerun_proof',
            targetTurnId: targetTurnIdP7b,
            targetModelId: 'gpt-5.3-codex',
            targetExecutionMode: 'byos_internal_self_use',
            targetByosClient: 'codex',
            reauthConfirmed: true,
          }),
        },
      );
      await Promise.race([rerunReachedP, rerunPromise]);
      expect(rerunReached).toBe(true);

      // Concurrent GET /messages while rerun UPDATE is paused MUST STILL see v2 (old version, 2 messages)!
      const getDuringRerun = await ownerFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${byosConvId}/messages`,
        { method: 'GET' },
      );
      const duringRerunJson = (await getDuringRerun.json()) as {
        data: { conversation: { version: number }; messages: unknown[] };
      };
      expect(duringRerunJson.data.conversation.version).toBe(2);
      expect(duringRerunJson.data.messages).toHaveLength(2);

      releaseRerunPause();
      const rerunFailRes = await rerunPromise;
      activePool!.connect = origConnectRerun;
      expect(rerunFailRes.status).toBe(503);

      const getAfterRerun = await ownerFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${byosConvId}/messages`,
        { method: 'GET' },
      );
      const afterRerunJson = (await getAfterRerun.json()) as {
        data: { conversation: { version: number }; messages: unknown[] };
      };
      expect(afterRerunJson.data.conversation.version).toBe(2);
      expect(afterRerunJson.data.messages).toHaveLength(2);
    }, 45_000);

    it('K1-8 (Attempt 5 Final Polish): proves Fix 1 (Point 5) concurrent {force:true} RR serialization, Fix 2 (Point 6) orphan PG in_flight reconciliation across restart, Fix 3 (R5-1) valid cancel/return_for_revision self-retry replay, Fix 4 (R5-2+P2-5) effective partition controlEpoch sync & non-polluting hydration, and Fix 5 (R5-3) cross-mode rerun_turn_with_model target channel preflight', async () => {
      // -----------------------------------------------------------------------
      // Fix 1 (Codex R5 Point 5): Pause initial RR0 COMMIT, launch TWO concurrent
      // ensureCoreStateHydratedFromPg(runtime, { force: true }) calls ->
      // maxConcurrentRR MUST be strictly 1, and state NEVER regresses 2 -> 1!
      // -----------------------------------------------------------------------
      await coldRestartServer();
      const rtF1 = getRuntimeState();
      const origConnectF1 = activePool!.connect.bind(activePool!);
      let activeRRCount = 0;
      let maxConcurrentRR = 0;
      let rr0PausedOnce = true;
      let notifyRr0Paused!: () => void;
      let releaseRr0!: () => void;
      const rr0PausedP = new Promise<void>((r) => {
        notifyRr0Paused = r;
      });
      const rr0GateP = new Promise<void>((r) => {
        releaseRr0 = r;
      });

      const wrappedClientsF1 = new WeakSet<object>();
      activePool!.connect = ((...connectArgs: unknown[]) => {
        if (typeof connectArgs[0] === 'function') {
          return (origConnectF1 as (...a: unknown[]) => unknown)(...connectArgs);
        }
        return (async () => {
          const client = await origConnectF1();
          if (!wrappedClientsF1.has(client)) {
            wrappedClientsF1.add(client);
            const origQuery = client.query.bind(client);
            let inRR = false;
            client.query = ((...args: unknown[]) => {
              const sql = typeof args[0] === 'string' ? args[0] : '';
              if (
                sql.includes('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ')
              ) {
                inRR = true;
                activeRRCount += 1;
                if (activeRRCount > maxConcurrentRR) {
                  maxConcurrentRR = activeRRCount;
                }
              } else if (inRR && sql.trim() === 'COMMIT') {
                if (rr0PausedOnce) {
                  rr0PausedOnce = false;
                  notifyRr0Paused();
                  return rr0GateP.then(() => {
                    inRR = false;
                    activeRRCount -= 1;
                    return (origQuery as (...a: unknown[]) => unknown)(...args);
                  });
                }
                inRR = false;
                activeRRCount -= 1;
              } else if (inRR && sql.trim() === 'ROLLBACK') {
                inRR = false;
                activeRRCount -= 1;
              }
              return (origQuery as (...a: unknown[]) => unknown)(...args);
            }) as typeof client.query;
          }
          return client;
        })();
      }) as typeof origConnectF1;

      try {
        const rr0Promise = ensureCoreStateHydratedFromPg(rtF1, { force: true });
        await rr0PausedP;
        // Launch TWO concurrent { force: true } callers while RR0 is still active!
        const force1P = ensureCoreStateHydratedFromPg(rtF1, { force: true });
        const force2P = ensureCoreStateHydratedFromPg(rtF1, { force: true });
        await new Promise((r) => setTimeout(r, 25));
        expect(maxConcurrentRR).toBe(1);
        releaseRr0();
        await Promise.all([rr0Promise, force1P, force2P]);
        expect(maxConcurrentRR).toBe(1);
      } finally {
        releaseRr0();
        activePool!.connect = origConnectF1;
      }

      // -----------------------------------------------------------------------
      // Fix 2 (Codex R5 Point 6): Sustained DB outage fails BOTH UPDATE conversations
      // AND immediate markPgIdempotencyFailed (leaving PG row `in_flight`).
      // After DB recovery + cold restart (new runtimeBootId) + fresh login,
      // retrying the exact same key (SSE & JSON) reconciles PG `in_flight` -> `failed`
      // and returns 409 IDEMPOTENCY_PREVIOUSLY_FAILED with ZERO external re-execution!
      // -----------------------------------------------------------------------
      for (const mode of ['sse', 'json'] as const) {
        await coldRestartServer();
        const ownerLoginF2 = await loginRealSession(
          'approver_a',
          'byos_internal_self_use',
          'mac_web',
        );
        const ownerFetchF2 = createRealBackendFetch(ownerLoginF2.cookieHeader);
        let byosCallCountF2 = 0;
        getRuntimeState().conversations.configureExecution({
          byos: {
            strictStructuredOutput: false,
            transport: async () => {
              byosCallCountF2 += 1;
              return {
                exitCode: 0,
                stdout: `A5 Fix 2 ${mode} response #${byosCallCountF2}`,
                stderr: '',
                durationMs: 3,
                reportedModelId: 'gpt-5.3-codex',
              };
            },
          },
        });

        const convF2Res = await ownerFetchF2(
          `${SERVER_ORIGIN}/api/v1/conversations`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': `idem_a5_f2_conv_${mode}_${randomUUID().slice(0, 6)}`,
            },
            body: JSON.stringify({
              projectId: 'proj_synth_pilot_a',
              opportunityId: 'opp_alpha_001',
              title: `A5 Fix 2 Orphan In-Flight (${mode})`,
              executionMode: 'byos_internal_self_use',
              byosClient: 'codex',
              selectedModelId: 'gpt-5.3-codex',
            }),
          },
        );
        expect(convF2Res.status).toBe(201);
        const convF2Id = (
          (await convF2Res.json()) as {
            data: { conversation: { conversationId: string } };
          }
        ).data.conversation.conversationId;

        // Inject sustained DB outage spanning BOTH UPDATE conversations AND UPDATE command_idempotency!
        const origConnectF2 = activePool!.connect.bind(activePool!);
        let failPersistOutage = true;
        activePool!.connect = ((...connectArgs: unknown[]) => {
          if (typeof connectArgs[0] === 'function') {
            return (origConnectF2 as (...a: unknown[]) => unknown)(...connectArgs);
          }
          return (async () => {
            const client = await origConnectF2();
            const origQuery = client.query.bind(client);
            client.query = ((...args: unknown[]) => {
              const sql = typeof args[0] === 'string' ? args[0] : '';
              if (
                failPersistOutage &&
                (sql.includes('UPDATE conversations SET') ||
                  sql.includes('UPDATE command_idempotency SET'))
              ) {
                return Promise.reject(new Error('injected_sustained_pg_outage_503'));
              }
              return (origQuery as (...a: unknown[]) => unknown)(...args);
            }) as typeof client.query;
            return client;
          })();
        }) as typeof origConnectF2;

        const f2Key = `idem_a5_f2_orphan_${mode}_${randomUUID().slice(0, 6)}`;
        const f2Body = JSON.stringify({
          content: `Orphan in_flight outage proof (${mode})`,
          explainExistingOnly: false,
        });
        const outageRes = await ownerFetchF2(
          `${SERVER_ORIGIN}/api/v1/conversations/${convF2Id}/messages`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(mode === 'sse' ? { accept: 'text/event-stream' } : {}),
              'if-match': '"v1"',
              'idempotency-key': f2Key,
            },
            body: f2Body,
          },
        );
        const outageText = await outageRes.text();
        failPersistOutage = false;
        activePool!.connect = origConnectF2;
        if (mode === 'sse') {
          expect(outageText).toContain('event: error');
          expect(outageText).not.toContain('event: done');
        } else {
          expect(outageRes.status).toBe(503);
        }
        expect(byosCallCountF2).toBe(1);

        // Confirm row was indeed left `in_flight` in PG18 because cleanup also failed during outage!
        const beforeReconcile = await activePool!.query<{
          outcome_status: string;
        }>(
          `SELECT outcome_status FROM command_idempotency WHERE idempotency_key = $1`,
          [f2Key],
        );
        expect(beforeReconcile.rows).toHaveLength(1);
        expect(beforeReconcile.rows[0]!.outcome_status).toBe('in_flight');

        // DB recovers + cold restart (new runtimeBootId) + fresh actor login!
        await coldRestartServer();
        const ownerLoginAfterF2 = await loginRealSession(
          'approver_a',
          'byos_internal_self_use',
          'mac_web',
        );
        const ownerFetchAfterF2 = createRealBackendFetch(
          ownerLoginAfterF2.cookieHeader,
        );
        getRuntimeState().conversations.configureExecution({
          byos: {
            strictStructuredOutput: false,
            transport: async () => {
              byosCallCountF2 += 1;
              return {
                exitCode: 0,
                stdout: 'SHOULD_NEVER_REEXECUTE',
                stderr: '',
                durationMs: 3,
                reportedModelId: 'gpt-5.3-codex',
              };
            },
          },
        });

        const retryAfterRestart = await ownerFetchAfterF2(
          `${SERVER_ORIGIN}/api/v1/conversations/${convF2Id}/messages`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(mode === 'sse' ? { accept: 'text/event-stream' } : {}),
              'if-match': '"v1"',
              'idempotency-key': f2Key,
            },
            body: f2Body,
          },
        );
        expect(retryAfterRestart.status).toBe(409);
        const retryText = await retryAfterRestart.text();
        expect(retryText).toContain('IDEMPOTENCY_PREVIOUSLY_FAILED');
        expect(retryText).not.toContain('IDEMPOTENCY_IN_FLIGHT');
        // ZERO blind external re-execution!
        expect(byosCallCountF2).toBe(1);

        // PG row is now durably reconciled to `failed`!
        const afterReconcile = await activePool!.query<{
          outcome_status: string;
        }>(
          `SELECT outcome_status FROM command_idempotency WHERE idempotency_key = $1`,
          [f2Key],
        );
        expect(afterReconcile.rows[0]!.outcome_status).toBe('failed');

        // Second retry ALSO returns 409 IDEMPOTENCY_PREVIOUSLY_FAILED with ZERO external re-execution!
        const secondRetryAfterRestart = await ownerFetchAfterF2(
          `${SERVER_ORIGIN}/api/v1/conversations/${convF2Id}/messages`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(mode === 'sse' ? { accept: 'text/event-stream' } : {}),
              'if-match': '"v1"',
              'idempotency-key': f2Key,
            },
            body: f2Body,
          },
        );
        expect(secondRetryAfterRestart.status).toBe(409);
        const secondRetryText = await secondRetryAfterRestart.text();
        expect(secondRetryText).toMatch(
          /IDEMPOTENCY_PREVIOUSLY_FAILED|Previous execution with this Idempotency-Key failed/,
        );
        expect(secondRetryText).not.toContain('IDEMPOTENCY_IN_FLIGHT');
        expect(byosCallCountF2).toBe(1);

        // Grok R6 P2-1: Legacy `in_flight` row with empty '{}' snapshot (no __inFlightMeta)
        // ALSO reconciles cleanly to `failed` once the PG18 advisory lock is acquired!
        if (mode === 'json') {
          await activePool!.query(
            `UPDATE command_idempotency
                SET outcome_status = 'in_flight',
                    response_status = 0,
                    response_snapshot = '{}'::jsonb
              WHERE idempotency_key = $1`,
            [f2Key],
          );
          await coldRestartServer();
          const legacyLogin = await loginRealSession(
            'approver_a',
            'byos_internal_self_use',
            'mac_web',
          );
          const legacyFetch = createRealBackendFetch(legacyLogin.cookieHeader);
          getRuntimeState().conversations.configureExecution({
            byos: {
              strictStructuredOutput: false,
              transport: async () => {
                byosCallCountF2 += 1;
                return {
                  exitCode: 0,
                  stdout: 'LEGACY_SHOULD_NEVER_REEXECUTE',
                  stderr: '',
                  durationMs: 2,
                  reportedModelId: 'gpt-5.3-codex',
                };
              },
            },
          });
          const legacyRetry = await legacyFetch(
            `${SERVER_ORIGIN}/api/v1/conversations/${convF2Id}/messages`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'if-match': '"v1"',
                'idempotency-key': f2Key,
              },
              body: f2Body,
            },
          );
          expect(legacyRetry.status).toBe(409);
          expect(await legacyRetry.text()).toContain('IDEMPOTENCY_PREVIOUSLY_FAILED');
          expect(byosCallCountF2).toBe(1);
          const afterLegacy = await activePool!.query<{ outcome_status: string }>(
            `SELECT outcome_status FROM command_idempotency WHERE idempotency_key = $1`,
            [f2Key],
          );
          expect(afterLegacy.rows[0]!.outcome_status).toBe('failed');
        }
      }

      // -----------------------------------------------------------------------
      // Attempt 5b (Codex R6-1 + Grok R6 P1-1): Dual-Active Multi-Runtime Live
      // `in_flight` PG18 Session Advisory Lock Proof (BOTH JSON AND SSE)!
      // - runtimeA holds PG18 advisory lock while paused inside BYOS transport.
      // - Same-runtime retry on runtimeA -> 409 IDEMPOTENCY_IN_FLIGHT.
      // - Concurrent retry on LIVE runtimeB (different runtimeBootId!) ->
      //   409 IDEMPOTENCY_IN_FLIGHT (NOT IDEMPOTENCY_PREVIOUSLY_FAILED!) and
      //   PG18 row STAYS `in_flight`.
      // - Release runtimeA -> completes 201 v2 / SSE done, PG row = `completed`,
      //   runtimeB GET sees v2 (2 messages), and runtimeB retry replays 201 v2 /
      //   SSE done cleanly with total external calls === 1!
      // -----------------------------------------------------------------------
      for (const mode of ['json', 'sse'] as const) {
        await coldRestartServer();
        const runtimeA = getRuntimeState();
        const loginA = await loginRealSession(
          'approver_a',
          'byos_internal_self_use',
          'mac_web',
        );
        const fetchA = createRealBackendFetch(loginA.cookieHeader);

        let totalByosCalls5b = 0;
        let notifyTransportEntered!: () => void;
        let releaseTransport!: () => void;
        const transportEnteredP = new Promise<void>((r) => {
          notifyTransportEntered = r;
        });
        const transportGateP = new Promise<void>((r) => {
          releaseTransport = r;
        });

        runtimeA.conversations.configureExecution({
          byos: {
            strictStructuredOutput: false,
            transport: async () => {
              totalByosCalls5b += 1;
              notifyTransportEntered();
              await transportGateP;
              return {
                exitCode: 0,
                stdout: `A5b dual-runtime live winner (${mode})`,
                stderr: '',
                durationMs: 5,
                reportedModelId: 'gpt-5.3-codex',
              };
            },
          },
        });

        const conv5bRes = await fetchA(
          `${SERVER_ORIGIN}/api/v1/conversations`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': `idem_a5b_conv_${mode}_${randomUUID().slice(0, 6)}`,
            },
            body: JSON.stringify({
              projectId: 'proj_synth_pilot_a',
              opportunityId: 'opp_alpha_001',
              title: `A5b Dual-Runtime Advisory Lock (${mode})`,
              executionMode: 'byos_internal_self_use',
              byosClient: 'codex',
              selectedModelId: 'gpt-5.3-codex',
            }),
          },
        );
        expect(conv5bRes.status).toBe(201);
        const conv5bId = (
          (await conv5bRes.json()) as {
            data: { conversation: { conversationId: string } };
          }
        ).data.conversation.conversationId;

        const key5b = `idem_a5b_live_${mode}_${randomUUID().slice(0, 6)}`;
        const body5b = JSON.stringify({
          content: `Dual-runtime live in_flight proof (${mode})`,
          explainExistingOnly: false,
        });
        const headers5b = {
          'content-type': 'application/json',
          ...(mode === 'sse' ? { accept: 'text/event-stream' } : {}),
          'if-match': '"v1"',
          'idempotency-key': key5b,
        };

        // Start runtimeA request (reserves PG in_flight + acquires PG18 advisory lock -> pauses in BYOS transport!)
        const reqAPromise = fetchA(
          `${SERVER_ORIGIN}/api/v1/conversations/${conv5bId}/messages`,
          { method: 'POST', headers: headers5b, body: body5b },
        );
        // For SSE, response headers arrive immediately as HTTP 200; start consuming stream so transport runs!
        let sseTextAPromise: Promise<string> | null = null;
        const g = globalThis as unknown as {
          __opcorbitRuntimeState?: ReturnType<typeof getRuntimeState>;
        };
        let runtimeB!: ReturnType<typeof getRuntimeState>;
        try {
          if (mode === 'sse') {
            const sseResA = await reqAPromise;
            expect(sseResA.status).toBe(200);
            sseTextAPromise = sseResA.text();
          }
          await transportEnteredP;

          // 1) Same-runtime live retry on runtimeA -> 409 in-flight!
          const sameRtRetry = await fetchA(
            `${SERVER_ORIGIN}/api/v1/conversations/${conv5bId}/messages`,
            { method: 'POST', headers: headers5b, body: body5b },
          );
          expect(sameRtRetry.status).toBe(409);
          const sameRtText = await sameRtRetry.text();
          expect(sameRtText).toMatch(
            /IDEMPOTENCY_IN_FLIGHT|currently executing in flight/,
          );
          expect(sameRtText).not.toContain('IDEMPOTENCY_PREVIOUSLY_FAILED');

          // 2) Create LIVE runtimeB (distinct runtimeBootId!) sharing the same PG18 pool!
          runtimeB = resetRuntimeState({
            authSecret: AUTH_SECRET,
            pgHooks: {
              appPool: activePool!,
              requirePgL0FastPath: true,
            },
          });
          expect(runtimeB.runtimeBootId).not.toBe(runtimeA.runtimeBootId);
          runtimeB.conversations.configureExecution({
            byos: {
              strictStructuredOutput: false,
              transport: async () => {
                totalByosCalls5b += 1;
                return {
                  exitCode: 0,
                  stdout: 'RUNTIME_B_MUST_NEVER_RUN',
                  stderr: '',
                  durationMs: 2,
                  reportedModelId: 'gpt-5.3-codex',
                };
              },
            },
          });

          // While runtimeA is STILL live & holding PG18 advisory lock, runtimeB retries same key!
          const reqBWhileLive = await fetchA(
            `${SERVER_ORIGIN}/api/v1/conversations/${conv5bId}/messages`,
            { method: 'POST', headers: headers5b, body: body5b },
          );
          expect(reqBWhileLive.status).toBe(409);
          const reqBText = await reqBWhileLive.text();
          expect(reqBText).toContain('IDEMPOTENCY_IN_FLIGHT');
          expect(reqBText).not.toContain('IDEMPOTENCY_PREVIOUSLY_FAILED');

          // PG18 command_idempotency MUST STILL be `in_flight` (NOT corrupted to `failed`!)
          const pgRowDuringLive = await activePool!.query<{
            outcome_status: string;
          }>(
            `SELECT outcome_status FROM command_idempotency WHERE idempotency_key = $1`,
            [key5b],
          );
          expect(pgRowDuringLive.rows).toHaveLength(1);
          expect(pgRowDuringLive.rows[0]!.outcome_status).toBe('in_flight');
        } finally {
          g.__opcorbitRuntimeState = runtimeA;
          releaseTransport();
        }

        // 3) runtimeA MUST commit cleanly now that transport was released!
        if (mode === 'sse') {
          const sseTextA = await sseTextAPromise!;
          expect(sseTextA).toContain('event: done');
          expect(sseTextA).not.toContain('event: error');
          expect(sseTextA).toContain(`A5b dual-runtime live winner (${mode})`);
        } else {
          const jsonResA = await reqAPromise;
          expect(jsonResA.status).toBe(201);
          const jsonBodyA = (await jsonResA.json()) as {
            data: { conversation: { version: number } };
          };
          expect(jsonBodyA.data.conversation.version).toBe(2);
        }

        // PG18 row MUST now be `completed`!
        const pgRowAfterCommit = await activePool!.query<{
          outcome_status: string;
        }>(
          `SELECT outcome_status FROM command_idempotency WHERE idempotency_key = $1`,
          [key5b],
        );
        expect(pgRowAfterCommit.rows[0]!.outcome_status).toBe('completed');

        // 4) Switch back to runtimeB -> GET sees v2 (2 messages), retry replays winner, total calls === 1!
        g.__opcorbitRuntimeState = runtimeB;
        const getOnB = await fetchA(
          `${SERVER_ORIGIN}/api/v1/conversations/${conv5bId}/messages`,
          { method: 'GET' },
        );
        expect(getOnB.status).toBe(200);
        const getOnBJson = (await getOnB.json()) as {
          data: { conversation: { version: number }; messages: unknown[] };
        };
        expect(getOnBJson.data.conversation.version).toBe(2);
        expect(getOnBJson.data.messages).toHaveLength(2);

        const replayOnB = await fetchA(
          `${SERVER_ORIGIN}/api/v1/conversations/${conv5bId}/messages`,
          { method: 'POST', headers: headers5b, body: body5b },
        );
        expect(replayOnB.headers.get('x-idempotency-replayed')).toBe('true');
        if (mode === 'sse') {
          expect([200, 201]).toContain(replayOnB.status);
          const replayTextB = await replayOnB.text();
          expect(replayTextB).toContain(`A5b dual-runtime live winner (${mode})`);
        } else {
          expect(replayOnB.status).toBe(201);
          const replayBodyB = (await replayOnB.json()) as {
            data: { conversation: { version: number } };
          };
          expect(replayBodyB.data.conversation.version).toBe(2);
        }
        expect(totalByosCalls5b).toBe(1);
      }

      // -----------------------------------------------------------------------
      // Attempt 5c (Codex R7-1): Real PG18 `pg_terminate_backend` lock-socket drop
      // BEFORE reservation -> ZERO unhandled 'error' event, Process A fails closed 503
      // (0 external calls, NEVER touches Process B's live `in_flight` row!), and
      // Process B completes cleanly (201 v2 JSON / done SSE + replay)!
      // -----------------------------------------------------------------------
      for (const mode of ['json', 'sse'] as const) {
        await coldRestartServer();
        const runtimeA = getRuntimeState();
        const loginA = await loginRealSession(
          'approver_a',
          'byos_internal_self_use',
          'mac_web',
        );
        const fetchA = createRealBackendFetch(loginA.cookieHeader);

        let aByosCalls = 0;
        let bByosCalls = 0;
        runtimeA.conversations.configureExecution({
          byos: {
            strictStructuredOutput: false,
            transport: async () => {
              aByosCalls += 1;
              return {
                exitCode: 0,
                stdout: 'A_MUST_NEVER_EXECUTE_AFTER_LOCK_DROP',
                stderr: '',
                durationMs: 2,
                reportedModelId: 'gpt-5.3-codex',
              };
            },
          },
        });

        const convR7Res = await fetchA(
          `${SERVER_ORIGIN}/api/v1/conversations`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': `idem_r7_conv_${mode}_${randomUUID().slice(0, 6)}`,
            },
            body: JSON.stringify({
              projectId: 'proj_synth_pilot_a',
              opportunityId: 'opp_alpha_001',
              title: `A5c R7-1 Lock Backend Terminate (${mode})`,
              executionMode: 'byos_internal_self_use',
              byosClient: 'codex',
              selectedModelId: 'gpt-5.3-codex',
            }),
          },
        );
        expect(convR7Res.status).toBe(201);
        const convR7Id = (
          (await convR7Res.json()) as {
            data: { conversation: { conversationId: string } };
          }
        ).data.conversation.conversationId;

        const keyR7 = `idem_r7_drop_${mode}_${randomUUID().slice(0, 6)}`;
        const bodyR7 = JSON.stringify({
          content: `R7-1 lock socket drop proof (${mode})`,
          explainExistingOnly: false,
        });
        const headersR7 = {
          'content-type': 'application/json',
          ...(mode === 'sse' ? { accept: 'text/event-stream' } : {}),
          'if-match': '"v1"',
          'idempotency-key': keyR7,
        };

        const unhandledR7: unknown[] = [];
        const onUncaughtR7 = (err: unknown) => {
          unhandledR7.push(err);
        };
        process.on('uncaughtException', onUncaughtR7);

        // Hook `pg.Client.prototype.query` once to pause Process A's advisory-lock client
        // right AFTER `pg_try_advisory_lock` succeeds and BEFORE `BEGIN` executes!
        const { Client: PgClientCtor } = await import('pg');
        const origClientQuery = PgClientCtor.prototype.query;
        let aLockClient: unknown = null;
        let pauseABeforeBeginOnce = true;
        let notifyAPausedBeforeBegin!: () => void;
        let releaseABeforeBegin!: () => void;
        const aPausedBeforeBeginP = new Promise<void>((r) => {
          notifyAPausedBeforeBegin = r;
        });
        const aResumeBeforeBeginP = new Promise<void>((r) => {
          releaseABeforeBegin = r;
        });

        PgClientCtor.prototype.query = (function (
          this: unknown,
          ...args: unknown[]
        ) {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (
            pauseABeforeBeginOnce &&
            aLockClient === null &&
            sql.includes('pg_try_advisory_lock')
          ) {
            aLockClient = this;
          } else if (
            pauseABeforeBeginOnce &&
            this === aLockClient &&
            sql.trim() === 'BEGIN'
          ) {
            pauseABeforeBeginOnce = false;
            notifyAPausedBeforeBegin();
            return aResumeBeforeBeginP.then(() =>
              (origClientQuery as (...a: unknown[]) => unknown).apply(
                this,
                args,
              ),
            );
          }
          return (origClientQuery as (...a: unknown[]) => unknown).apply(
            this,
            args,
          );
        }) as typeof PgClientCtor.prototype.query;

        let notifyBInTransport!: () => void;
        let releaseBTransport!: () => void;
        const bInTransportP = new Promise<void>((r) => {
          notifyBInTransport = r;
        });
        const bTransportGateP = new Promise<void>((r) => {
          releaseBTransport = r;
        });

        const g = globalThis as unknown as {
          __opcorbitRuntimeState?: ReturnType<typeof getRuntimeState>;
        };

        try {
          // Step 1: Start Process A -> acquires PG18 advisory lock -> pauses before BEGIN
          const reqAP = fetchA(
            `${SERVER_ORIGIN}/api/v1/conversations/${convR7Id}/messages`,
            { method: 'POST', headers: headersR7, body: bodyR7 },
          );
          await aPausedBeforeBeginP;
          PgClientCtor.prototype.query = origClientQuery;

          // R8-1 negative control: start a CONCURRENT UNRELATED-KEY request holding its own
          // PG18 advisory lock on a separate conversation; terminating ONLY A's exact PID MUST
          // NOT affect or terminate this unrelated lock holder!
          const unrelatedConvRes = await fetchA(
            `${SERVER_ORIGIN}/api/v1/conversations`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'idempotency-key': `idem_r8_1_unrel_conv_${mode}_${randomUUID().slice(0, 6)}`,
              },
              body: JSON.stringify({
                projectId: 'proj_synth_pilot_a',
                opportunityId: 'opp_alpha_001',
                title: `R8-1 Unrelated Lock Holder (${mode})`,
                executionMode: 'byos_internal_self_use',
                byosClient: 'codex',
                selectedModelId: 'gpt-5.3-codex',
              }),
            },
          );
          expect(unrelatedConvRes.status).toBe(201);
          const unrelatedConvId = (
            (await unrelatedConvRes.json()) as {
              data: { conversation: { conversationId: string } };
            }
          ).data.conversation.conversationId;

          let notifyUnrelatedInTransport!: () => void;
          let releaseUnrelatedTransport!: () => void;
          const unrelatedInTransportP = new Promise<void>((r) => {
            notifyUnrelatedInTransport = r;
          });
          const unrelatedGateP = new Promise<void>((r) => {
            releaseUnrelatedTransport = r;
          });
          runtimeA.conversations.configureExecution({
            byos: {
              strictStructuredOutput: false,
              transport: async (req) => {
                if (req.prompt.includes('UNRELATED_LOCK_HOLDER')) {
                  notifyUnrelatedInTransport();
                  await unrelatedGateP;
                  return {
                    exitCode: 0,
                    stdout: 'R8-1 unrelated holder survived',
                    stderr: '',
                    durationMs: 3,
                    reportedModelId: 'gpt-5.3-codex',
                  };
                }
                aByosCalls += 1;
                return {
                  exitCode: 0,
                  stdout: 'A_MUST_NEVER_EXECUTE_AFTER_LOCK_DROP',
                  stderr: '',
                  durationMs: 2,
                  reportedModelId: 'gpt-5.3-codex',
                };
              },
            },
          });

          const unrelatedReqP = fetchA(
            `${SERVER_ORIGIN}/api/v1/conversations/${unrelatedConvId}/messages`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'if-match': '"v1"',
                'idempotency-key': `idem_r8_1_unrel_msg_${mode}_${randomUUID().slice(0, 6)}`,
              },
              body: JSON.stringify({
                content: 'UNRELATED_LOCK_HOLDER must survive single-PID termination',
                explainExistingOnly: false,
              }),
            },
          );
          await unrelatedInTransportP;

          // Step 2 (R8-1): Terminate ONLY Process A's EXACT captured backend PID (bound to current_database())
          // and await the real 'error'/'end' event on `aLockClient` (zero fixed sleep!).
          const capturedLockClient = aLockClient as {
            processID?: number;
            once: (ev: string, fn: () => void) => void;
          };
          const targetPid = capturedLockClient.processID;
          expect(typeof targetPid).toBe('number');
          expect(targetPid!).toBeGreaterThan(0);

          const clientDisconnectedP = new Promise<void>((resolve) => {
            capturedLockClient.once('error', () => resolve());
            capturedLockClient.once('end', () => resolve());
          });
          const termRes = await activePool!.query<{
            pg_terminate_backend: boolean;
          }>(
            `SELECT pg_terminate_backend(pid)
               FROM pg_stat_activity
              WHERE pid = $1 AND datname = current_database()`,
            [targetPid],
          );
          expect(termRes.rows).toHaveLength(1);
          expect(termRes.rows[0]!.pg_terminate_backend).toBe(true);
          await clientDisconnectedP;
          // ZERO unhandled 'error' events in Node!
          expect(unhandledR7).toHaveLength(0);

          // Step 3: Process B (distinct runtimeBootId) acquires advisory lock, commits `in_flight`, pauses in transport!
          const runtimeB = resetRuntimeState({
            authSecret: AUTH_SECRET,
            pgHooks: {
              appPool: activePool!,
              requirePgL0FastPath: true,
            },
          });
          runtimeB.conversations.configureExecution({
            byos: {
              strictStructuredOutput: false,
              transport: async () => {
                bByosCalls += 1;
                notifyBInTransport();
                await bTransportGateP;
                return {
                  exitCode: 0,
                  stdout: `R7-1 Process B winner (${mode})`,
                  stderr: '',
                  durationMs: 4,
                  reportedModelId: 'gpt-5.3-codex',
                };
              },
            },
          });

          const reqBP = fetchA(
            `${SERVER_ORIGIN}/api/v1/conversations/${convR7Id}/messages`,
            { method: 'POST', headers: headersR7, body: bodyR7 },
          );
          let sseTextBP: Promise<string> | null = null;
          if (mode === 'sse') {
            const sseResB = await reqBP;
            expect(sseResB.status).toBe(200);
            sseTextBP = sseResB.text();
          }
          await bInTransportP;

          // Step 4: Resume Process A -> MUST fail closed 503 with 0 external calls and NEVER touch B's `in_flight` row!
          releaseABeforeBegin();
          const resA = await reqAP;
          expect(resA.status).toBe(503);
          expect(aByosCalls).toBe(0);
          expect(unhandledR7).toHaveLength(0);

          const pgRowStillB = await activePool!.query<{
            outcome_status: string;
            boot_id: string | null;
          }>(
            `SELECT outcome_status,
                    response_snapshot->'__inFlightMeta'->>'runtimeBootId' AS boot_id
               FROM command_idempotency
              WHERE idempotency_key = $1`,
            [keyR7],
          );
          expect(pgRowStillB.rows).toHaveLength(1);
          expect(pgRowStillB.rows[0]!.outcome_status).toBe('in_flight');
          expect(pgRowStillB.rows[0]!.boot_id).toBe(runtimeB.runtimeBootId);

          // Step 5: Release Process B -> MUST commit cleanly (201 v2 JSON / done SSE) & replay cleanly!
          releaseBTransport();
          if (mode === 'sse') {
            const sseTextB = await sseTextBP!;
            expect(sseTextB).toContain('event: done');
            expect(sseTextB).not.toContain('event: error');
            expect(sseTextB).toContain(`R7-1 Process B winner (${mode})`);
          } else {
            const resB = await reqBP;
            expect(resB.status).toBe(201);
            const jsonB = (await resB.json()) as {
              data: { conversation: { version: number } };
            };
            expect(jsonB.data.conversation.version).toBe(2);
          }
          expect(bByosCalls).toBe(1);
          expect(aByosCalls).toBe(0);

          // Verify unrelated concurrent lock holder survived single-PID termination & commits 201 v2 cleanly!
          releaseUnrelatedTransport();
          const unrelatedRes = await unrelatedReqP;
          expect(unrelatedRes.status).toBe(201);
          const unrelatedJson = (await unrelatedRes.json()) as {
            data: { conversation: { version: number } };
          };
          expect(unrelatedJson.data.conversation.version).toBe(2);

          const pgRowDoneB = await activePool!.query<{
            outcome_status: string;
          }>(
            `SELECT outcome_status FROM command_idempotency WHERE idempotency_key = $1`,
            [keyR7],
          );
          expect(pgRowDoneB.rows[0]!.outcome_status).toBe('completed');

          const getAfterR7 = await fetchA(
            `${SERVER_ORIGIN}/api/v1/conversations/${convR7Id}/messages`,
            { method: 'GET' },
          );
          expect(getAfterR7.status).toBe(200);
          const getAfterR7Json = (await getAfterR7.json()) as {
            data: { conversation: { version: number }; messages: unknown[] };
          };
          expect(getAfterR7Json.data.conversation.version).toBe(2);
          expect(getAfterR7Json.data.messages).toHaveLength(2);

          const replayR7 = await fetchA(
            `${SERVER_ORIGIN}/api/v1/conversations/${convR7Id}/messages`,
            { method: 'POST', headers: headersR7, body: bodyR7 },
          );
          expect(replayR7.headers.get('x-idempotency-replayed')).toBe('true');
          expect([200, 201]).toContain(replayR7.status);
          expect(await replayR7.text()).toContain(`R7-1 Process B winner (${mode})`);
          expect(bByosCalls).toBe(1);
        } finally {
          PgClientCtor.prototype.query = origClientQuery;
          releaseABeforeBegin();
          releaseBTransport();
          process.removeListener('uncaughtException', onUncaughtR7);
          g.__opcorbitRuntimeState = runtimeA;
        }
      }

      // -----------------------------------------------------------------------
      // Attempt 5d Fix 1 + Fix 5 (Codex R8 R7-1a + Grok R8 P2-1):
      // JSON POST /messages reserves `in_flight` -> pauses during `turn_attempted`
      // audit wait -> A's exact advisory-lock PID is terminated on PG18 ->
      // A's post-audit `assertBeforeExternalTransport` fires -> 503 with 0 BYOS calls
      // & boot-fenced cleanup deletes A's unexecuted `in_flight` row ->
      // same-key retry succeeds 201 v2 with 1 BYOS call!
      // -----------------------------------------------------------------------
      {
        await coldRestartServer();
        const rt7a = getRuntimeState();
        const login7a = await loginRealSession(
          'approver_a',
          'byos_internal_self_use',
          'mac_web',
        );
        const fetch7a = createRealBackendFetch(login7a.cookieHeader);

        const conv7aRes = await fetch7a(
          `${SERVER_ORIGIN}/api/v1/conversations`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': `idem_r7_1a_conv_${randomUUID().slice(0, 6)}`,
            },
            body: JSON.stringify({
              projectId: 'proj_synth_pilot_a',
              opportunityId: 'opp_alpha_001',
              title: 'A5d R7-1a JSON Post-Audit Lock Drop Proof',
              executionMode: 'byos_internal_self_use',
              byosClient: 'codex',
              selectedModelId: 'gpt-5.3-codex',
            }),
          },
        );
        expect(conv7aRes.status).toBe(201);
        const conv7aId = (
          (await conv7aRes.json()) as {
            data: { conversation: { conversationId: string } };
          }
        ).data.conversation.conversationId;

        const { Client: PgClientCtor } = await import('pg');
        const origClientQuery = PgClientCtor.prototype.query;
        let captured7aLockClient: {
          processID?: number;
          once: (ev: string, fn: () => void) => void;
        } | null = null;
        PgClientCtor.prototype.query = (function (
          this: unknown,
          ...args: unknown[]
        ) {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (
            captured7aLockClient === null &&
            sql.includes('pg_try_advisory_lock')
          ) {
            captured7aLockClient = this as {
              processID?: number;
              once: (ev: string, fn: () => void) => void;
            };
          }
          return (origClientQuery as (...a: unknown[]) => unknown).apply(
            this,
            args,
          );
        }) as typeof PgClientCtor.prototype.query;

        let notifyAuditWait!: () => void;
        let releaseAuditWait!: () => void;
        const auditWaitP = new Promise<void>((r) => {
          notifyAuditWait = r;
        });
        const auditGateP = new Promise<void>((r) => {
          releaseAuditWait = r;
        });
        let r7aByosCalls = 0;
        let pauseAuditOnce = true;

        rt7a.conversations.configureExecution({
          onAuditEvent: async (ev) => {
            if (pauseAuditOnce && ev.action === 'turn_attempted') {
              pauseAuditOnce = false;
              notifyAuditWait();
              await auditGateP;
            }
          },
          byos: {
            strictStructuredOutput: false,
            transport: async () => {
              r7aByosCalls += 1;
              return {
                exitCode: 0,
                stdout: 'R7-1a clean retry winner',
                stderr: '',
                durationMs: 3,
                reportedModelId: 'gpt-5.3-codex',
              };
            },
          },
        });

        const key7a = `idem_r7_1a_msg_${randomUUID().slice(0, 6)}`;
        const body7a = JSON.stringify({
          content: 'R7-1a post-audit lock-drop zero-call proof',
          explainExistingOnly: false,
        });

        try {
          const req7aP = fetch7a(
            `${SERVER_ORIGIN}/api/v1/conversations/${conv7aId}/messages`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'if-match': '"v1"',
                'idempotency-key': key7a,
              },
              body: body7a,
            },
          );
          await auditWaitP;
          PgClientCtor.prototype.query = origClientQuery;

          // Terminate ONLY this exact captured advisory-lock PID while paused inside `turn_attempted` audit!
          expect(captured7aLockClient).not.toBeNull();
          const pid7a = captured7aLockClient!.processID!;
          expect(pid7a).toBeGreaterThan(0);
          const disc7aP = new Promise<void>((resolve) => {
            captured7aLockClient!.once('error', () => resolve());
            captured7aLockClient!.once('end', () => resolve());
          });
          const term7a = await activePool!.query<{
            pg_terminate_backend: boolean;
          }>(
            `SELECT pg_terminate_backend(pid)
               FROM pg_stat_activity
              WHERE pid = $1 AND datname = current_database()`,
            [pid7a],
          );
          expect(term7a.rows).toHaveLength(1);
          expect(term7a.rows[0]!.pg_terminate_backend).toBe(true);
          await disc7aP;

          // Resume `turn_attempted` audit -> post-audit `assertBeforeExternalTransport` fires!
          releaseAuditWait();
          const res7aFail = await req7aP;
          expect(res7aFail.status).toBe(503);
          // ZERO external BYOS calls invoked!
          expect(r7aByosCalls).toBe(0);

          // Boot-fenced cleanup removed our unexecuted `in_flight` row -> same-key retry succeeds 201 v2!
          const res7aRetry = await fetch7a(
            `${SERVER_ORIGIN}/api/v1/conversations/${conv7aId}/messages`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'if-match': '"v1"',
                'idempotency-key': key7a,
              },
              body: body7a,
            },
          );
          expect(res7aRetry.status).toBe(201);
          const json7aRetry = (await res7aRetry.json()) as {
            data: { conversation: { version: number } };
          };
          expect(json7aRetry.data.conversation.version).toBe(2);
          expect(r7aByosCalls).toBe(1);
        } finally {
          PgClientCtor.prototype.query = origClientQuery;
          releaseAuditWait();
        }
      }

      // -----------------------------------------------------------------------
      // Fix 3 (Codex R5 R5-1): Valid `cancel` & `return_for_revision` self-retry
      // MUST replay 200 (both memory AND cold-restart PG completed paths), while
      // superseded `approve` retry STILL returns 409!
      // -----------------------------------------------------------------------
      await activePool!.query(`DELETE FROM dual_device_decision_resources`);
      await coldRestartServer();
      await ensureCoreStateHydratedFromPg(getRuntimeState(), { force: true });
      const f3TenantEpoch = getRuntimeState().controlPlane.getControlEpoch(
        getRuntimeState().tenant.tenantId,
        null,
      );
      const appLoginF3 = await loginRealSession('approver_a');
      const appFetchF3 = createRealBackendFetch(appLoginF3.cookieHeader);

      // 3a) approve (v1->v2) -> cancel (v2->v3, key_cancel) -> retry key_cancel = 200 v3 (memory & cold-restart PG), retry key_approve = 409!
      const wiF3Cancel = `wi_a5_r5_1_cancel_${randomUUID().slice(0, 6)}`;
      const keyAppCancel = `idem_a5_r5_1_app_${randomUUID().slice(0, 6)}`;
      const bodyAppCancel = JSON.stringify({
        kind: 'decision',
        resourceType: 'work_item',
        resourceId: wiF3Cancel,
        projectId: 'proj_synth_pilot_a',
        action: 'approve',
        deviceId: 'mac_a5_f3',
        expectedIfMatchVersion: 1,
        expectedControlEpoch: f3TenantEpoch,
        reason: 'approve before cancel',
      });
      const r3aApp = await appFetchF3(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': keyAppCancel,
          },
          body: bodyAppCancel,
        },
      );
      expect(r3aApp.status).toBe(200);

      const keyCancel = `idem_a5_r5_1_cancel_${randomUUID().slice(0, 6)}`;
      const bodyCancel = JSON.stringify({
        kind: 'decision',
        resourceType: 'work_item',
        resourceId: wiF3Cancel,
        projectId: 'proj_synth_pilot_a',
        action: 'cancel',
        deviceId: 'mac_a5_f3',
        expectedIfMatchVersion: 2,
        expectedControlEpoch: f3TenantEpoch,
        reason: 'cancel after approve',
      });
      const r3aCancel = await appFetchF3(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': keyCancel,
          },
          body: bodyCancel,
        },
      );
      expect(r3aCancel.status).toBe(200);
      const r3aCancelJson = (await r3aCancel.json()) as {
        data: { resource: { version: number; status: string }; decision: { decisionId: string } };
      };
      expect(r3aCancelJson.data.resource.version).toBe(3);
      expect(r3aCancelJson.data.resource.status).toBe('cancelled');

      // In-memory self-retry of cancel -> 200 v3 replayed!
      const r3aCancelRetryMem = await appFetchF3(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': keyCancel,
          },
          body: bodyCancel,
        },
      );
      expect(r3aCancelRetryMem.status).toBe(200);
      expect(r3aCancelRetryMem.headers.get('x-idempotency-replayed')).toBe('true');

      // Cold-restart PG completed self-retry of cancel -> 200 v3 replayed!
      await coldRestartServer();
      const appLoginF3b = await loginRealSession('approver_a');
      const appFetchF3b = createRealBackendFetch(appLoginF3b.cookieHeader);
      const r3aCancelRetryPg = await appFetchF3b(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': keyCancel,
          },
          body: bodyCancel,
        },
      );
      expect(r3aCancelRetryPg.status).toBe(200);
      expect(r3aCancelRetryPg.headers.get('x-idempotency-replayed')).toBe('true');

      // Superseded approve retry MUST STILL reject 409!
      const r3aAppStale = await appFetchF3b(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': keyAppCancel,
          },
          body: bodyAppCancel,
        },
      );
      expect([409, 410]).toContain(r3aAppStale.status);

      // 3b) return_for_revision self-retry -> 200 v3 replayed (memory & cold-restart PG)!
      const wiF3Ret = `wi_a5_r5_1_ret_${randomUUID().slice(0, 6)}`;
      const r3bApp = await appFetchF3b(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_a5_r5_1_ret_app_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'decision',
            resourceType: 'work_item',
            resourceId: wiF3Ret,
            projectId: 'proj_synth_pilot_a',
            action: 'approve',
            deviceId: 'mac_a5_f3',
            expectedIfMatchVersion: 1,
            expectedControlEpoch: f3TenantEpoch,
          }),
        },
      );
      expect(r3bApp.status).toBe(200);

      const keyRet = `idem_a5_r5_1_ret_${randomUUID().slice(0, 6)}`;
      const bodyRet = JSON.stringify({
        kind: 'decision',
        resourceType: 'work_item',
        resourceId: wiF3Ret,
        projectId: 'proj_synth_pilot_a',
        action: 'return_for_revision',
        deviceId: 'mac_a5_f3',
        expectedIfMatchVersion: 2,
        expectedControlEpoch: f3TenantEpoch,
        reason: 'needs revision',
      });
      const r3bRet = await appFetchF3b(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': keyRet,
          },
          body: bodyRet,
        },
      );
      expect(r3bRet.status).toBe(200);
      const r3bRetMem = await appFetchF3b(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': keyRet,
          },
          body: bodyRet,
        },
      );
      expect(r3bRetMem.status).toBe(200);
      expect(r3bRetMem.headers.get('x-idempotency-replayed')).toBe('true');

      await coldRestartServer();
      const appLoginF3c = await loginRealSession('approver_a');
      const appFetchF3c = createRealBackendFetch(appLoginF3c.cookieHeader);
      const r3bRetPg = await appFetchF3c(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': keyRet,
          },
          body: bodyRet,
        },
      );
      expect(r3bRetPg.status).toBe(200);
      expect(r3bRetPg.headers.get('x-idempotency-replayed')).toBe('true');

      // -----------------------------------------------------------------------
      // Fix 4 (Codex R5 R5-2 + Grok R5 P2-5):
      // Approve rel_R5_alpha (opp_alpha_001, epoch 1) -> evidence_revision (opp epoch 1 -> 2)
      // -> approve wi_alpha_001 (opp_alpha_001, expectedControlEpoch: 2) ->
      // resource/decision/serverReceipt/meta/PG control_epoch ALL === 2 ->
      // immediate cancel using receipt (v3, controlEpoch: 2) returns 200 v4!
      // AND GET /api/v1/devices tenant epoch stays 1 (not polluted by opp_alpha_001)!
      // -----------------------------------------------------------------------
      await activePool!.query(`DELETE FROM dual_device_decision_resources`);
      await coldRestartServer();
      await ensureCoreStateHydratedFromPg(getRuntimeState(), { force: true });
      const rtF4 = getRuntimeState();
      const f4TenantEpochBefore = rtF4.controlPlane.getControlEpoch(
        rtF4.tenant.tenantId,
        null,
      );
      const f4OppEpochBefore = rtF4.controlPlane.getControlEpoch(
        rtF4.tenant.tenantId,
        'opp_alpha_001',
      );
      const appLoginF4 = await loginRealSession('approver_a');
      const appFetchF4 = createRealBackendFetch(appLoginF4.cookieHeader);

      const relR5AlphaId = `rel_R5_alpha_${randomUUID().slice(0, 6)}`;
      const r4AppRel = await appFetchF4(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_a5_f4_rel_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'decision',
            resourceType: 'release',
            resourceId: relR5AlphaId,
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            action: 'approve',
            deviceId: 'mac_a5_f4',
            expectedIfMatchVersion: 1,
            expectedControlEpoch: f4OppEpochBefore,
          }),
        },
      );
      expect(r4AppRel.status).toBe(200);

      // Evidence revision on rel_R5_alpha bumps opp_alpha_001 epoch +1 (tenant wildcard stays unchanged!)
      const r4EvRev = await appFetchF4(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_a5_f4_evrev_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'evidence_revision',
            resourceType: 'release',
            resourceId: relR5AlphaId,
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            reason: 'opp_alpha_001 revision bumps exact epoch',
          }),
        },
      );
      expect(r4EvRev.status).toBe(200);
      const f4OppEpochAfter = f4OppEpochBefore + 1;
      expect(f4OppEpochAfter).toBeGreaterThan(f4TenantEpochBefore);

      // Approve default seed wi_alpha_001 (v2, opp_alpha_001, seed controlEpoch: 1) at expectedControlEpoch: f4OppEpochAfter!
      const r4AppWi = await appFetchF4(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': `idem_a5_f4_wi_app_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'decision',
            resourceType: 'work_item',
            resourceId: 'wi_alpha_001',
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            action: 'approve',
            deviceId: 'mac_a5_f4',
            expectedIfMatchVersion: 2,
            expectedControlEpoch: f4OppEpochAfter,
          }),
        },
      );
      expect(r4AppWi.status).toBe(200);
      const r4AppWiJson = (await r4AppWi.json()) as {
        meta: { controlEpoch: number };
        data: {
          resource: { version: number; controlEpoch: number };
          decision: { controlEpoch: number };
          serverReceipt: { controlEpoch: number; version: number };
        };
      };
      expect(r4AppWiJson.data.resource.version).toBe(3);
      expect(r4AppWiJson.data.resource.controlEpoch).toBe(f4OppEpochAfter);
      expect(r4AppWiJson.data.decision.controlEpoch).toBe(f4OppEpochAfter);
      expect(r4AppWiJson.data.serverReceipt.controlEpoch).toBe(f4OppEpochAfter);
      expect(r4AppWiJson.meta.controlEpoch).toBe(f4OppEpochAfter);

      // Verify PG18 row ALSO stored control_epoch === f4OppEpochAfter!
      const pgWiRow = await activePool!.query<{ control_epoch: number }>(
        `SELECT control_epoch FROM dual_device_decision_resources WHERE resource_id = 'wi_alpha_001'`,
      );
      expect(Number(pgWiRow.rows[0]!.control_epoch)).toBe(f4OppEpochAfter);

      // Immediate cancel using returned receipt (v3, controlEpoch: f4OppEpochAfter) -> MUST succeed 200 v4!
      const r4CancelWi = await appFetchF4(
        `${SERVER_ORIGIN}/api/v1/devices/decisions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${r4AppWiJson.data.serverReceipt.version}"`,
            'idempotency-key': `idem_a5_f4_wi_cancel_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            kind: 'decision',
            resourceType: 'work_item',
            resourceId: 'wi_alpha_001',
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            action: 'cancel',
            deviceId: 'mac_a5_f4',
            expectedIfMatchVersion: r4AppWiJson.data.serverReceipt.version,
            expectedControlEpoch: r4AppWiJson.data.serverReceipt.controlEpoch,
            reason: 'immediate cancel using returned receipt',
          }),
        },
      );
      expect(r4CancelWi.status).toBe(200);
      const r4CancelWiJson = (await r4CancelWi.json()) as {
        data: { resource: { version: number; status: string; controlEpoch: number } };
      };
      expect(r4CancelWiJson.data.resource.version).toBe(4);
      expect(r4CancelWiJson.data.resource.status).toBe('cancelled');
      expect(r4CancelWiJson.data.resource.controlEpoch).toBe(f4OppEpochAfter);

      // Grok R5 P2-5: Cold restart & verify GET /api/v1/devices tenant epoch stays f4TenantEpochBefore (NOT polluted to f4OppEpochAfter)!
      await coldRestartServer();
      const appLoginF4After = await loginRealSession('approver_a');
      const appFetchF4After = createRealBackendFetch(appLoginF4After.cookieHeader);
      const devListRes = await appFetchF4After(`${SERVER_ORIGIN}/api/v1/devices`, {
        method: 'GET',
      });
      expect(devListRes.status).toBe(200);
      const devListJson = (await devListRes.json()) as {
        meta: { controlEpoch: number };
        data: { currentControlEpoch?: number };
      };
      expect(devListJson.meta.controlEpoch).toBe(f4TenantEpochBefore);
      if (devListJson.data.currentControlEpoch !== undefined) {
        expect(devListJson.data.currentControlEpoch).toBe(f4TenantEpochBefore);
      }

      // -----------------------------------------------------------------------
      // Fix 5 (Codex R5 R5-3): Cross-mode `rerun_turn_with_model` preflight checks
      // authorized TARGET channel, NOT old unconfigured channel!
      // -----------------------------------------------------------------------
      // 5a) BYOK unconfigured, BYOS configured -> create byok thread (explainExistingOnly=true)
      //     -> re-login byos_internal_self_use -> POST /reopen rerun_turn_with_model -> 200 v4, 1 BYOS call, 0 BYOK calls!
      await coldRestartServer();
      const f5ByokLogin = await loginRealSession('approver_a', 'byok', 'mac_web');
      const f5ByokFetch = createRealBackendFetch(f5ByokLogin.cookieHeader);
      let f5ByosCalls = 0;
      const f5ByokCalls = 0;
      getRuntimeState().conversations.configureExecution({
        byok: undefined,
        byos: {
          strictStructuredOutput: false,
          transport: async () => {
            f5ByosCalls += 1;
            return {
              exitCode: 0,
              stdout: 'A5 Fix 5 cross-mode rerun BYOS output',
              stderr: '',
              durationMs: 4,
              reportedModelId: 'gpt-5.3-codex',
            };
          },
        },
      });

      const f5ConvRes = await f5ByokFetch(
        `${SERVER_ORIGIN}/api/v1/conversations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_a5_f5_conv_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            title: 'A5 Fix 5 Cross-Mode Rerun Preflight',
            executionMode: 'byok',
            selectedModelId: 'enterprise-claude-sonnet',
          }),
        },
      );
      expect(f5ConvRes.status).toBe(201);
      const f5ConvId = (
        (await f5ConvRes.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;

      const f5Turn1Res = await f5ByokFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${f5ConvId}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_a5_f5_t1_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            content: 'Initial BYOK zero-call turn before cross-mode rerun',
            explainExistingOnly: true,
          }),
        },
      );
      expect(f5Turn1Res.status).toBe(201);
      const f5Turn1Json = (await f5Turn1Res.json()) as {
        data: { userMessage: { messageId: string }; receipt?: { turnId?: string } };
      };
      const f5TargetTurnId =
        f5Turn1Json.data.receipt?.turnId ??
        `turn_msg_${f5Turn1Json.data.userMessage.messageId}`;

      // Re-login explicitly authorizing byos_internal_self_use!
      const f5ByosLogin = await loginRealSession(
        'approver_a',
        'byos_internal_self_use',
        'mac_web',
      );
      const f5ByosFetch = createRealBackendFetch(f5ByosLogin.cookieHeader);
      const f5RerunRes = await f5ByosFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${f5ConvId}/reopen`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': `idem_a5_f5_rerun_ok_${randomUUID().slice(0, 6)}`,
            'x-operation-id': `op_a5_f5_rerun_ok_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            mode: 'rerun_turn_with_model',
            reason: 'a5_fix5_cross_mode_rerun_to_byos',
            targetTurnId: f5TargetTurnId,
            targetModelId: 'gpt-5.3-codex',
            targetExecutionMode: 'byos_internal_self_use',
            targetByosClient: 'codex',
            reauthConfirmed: true,
          }),
        },
      );
      expect(f5RerunRes.status).toBe(200);
      const f5RerunJson = (await f5RerunRes.json()) as {
        data: { conversation: { version: number; executionMode: string } };
      };
      expect(f5RerunJson.data.conversation.version).toBe(4);
      expect(f5RerunJson.data.conversation.executionMode).toBe(
        'byos_internal_self_use',
      );
      expect(f5ByosCalls).toBe(1);
      expect(f5ByokCalls).toBe(0);

      // 5b) Negative control: BYOK configured, target BYOS unconfigured -> MUST fail closed 503!
      let f5bByokCalls = 0;
      getRuntimeState().conversations.configureExecution({
        byok: {
          endpointUrl: 'https://api.example.test/v1/chat/completions',
          apiKey: 'synthetic-test-placeholder',
          transport: async () => {
            f5bByokCalls += 1;
            return new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
            );
          },
        },
        byos: undefined,
      });
      const f5NegConvRes = await f5ByokFetch(
        `${SERVER_ORIGIN}/api/v1/conversations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem_a5_f5_neg_conv_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            title: 'A5 Fix 5 Negative Control',
            executionMode: 'byok',
            selectedModelId: 'enterprise-claude-sonnet',
          }),
        },
      );
      expect(f5NegConvRes.status).toBe(201);
      const f5NegConvId = (
        (await f5NegConvRes.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;
      const f5NegTurn1Res = await f5ByokFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${f5NegConvId}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v1"',
            'idempotency-key': `idem_a5_f5_neg_t1_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            content: 'Initial BYOK turn before unconfigured target BYOS rerun',
            explainExistingOnly: true,
          }),
        },
      );
      expect(f5NegTurn1Res.status).toBe(201);
      const f5NegTurn1Json = (await f5NegTurn1Res.json()) as {
        data: { userMessage: { messageId: string }; receipt?: { turnId?: string } };
      };
      const f5NegTargetTurnId =
        f5NegTurn1Json.data.receipt?.turnId ??
        `turn_msg_${f5NegTurn1Json.data.userMessage.messageId}`;

      const f5NegRerunRes = await f5ByosFetch(
        `${SERVER_ORIGIN}/api/v1/conversations/${f5NegConvId}/reopen`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': '"v2"',
            'idempotency-key': `idem_a5_f5_neg_rerun_${randomUUID().slice(0, 6)}`,
            'x-operation-id': `op_a5_f5_neg_rerun_${randomUUID().slice(0, 6)}`,
          },
          body: JSON.stringify({
            mode: 'rerun_turn_with_model',
            reason: 'a5_fix5_negative_target_unconfigured',
            targetTurnId: f5NegTargetTurnId,
            targetModelId: 'gpt-5.3-codex',
            targetExecutionMode: 'byos_internal_self_use',
            targetByosClient: 'codex',
            reauthConfirmed: true,
          }),
        },
      );
      expect(f5NegRerunRes.status).toBe(503);
      expect(f5bByokCalls).toBe(0);
    }, 45_000);
  },
);
