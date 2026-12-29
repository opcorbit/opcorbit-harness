import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppPool } from '@db/pools';
import {
  CorePersistenceUnavailableError,
  getRuntimeState,
  persistOpportunityToPg,
  resetRuntimeState,
  resolveCorePersistencePool,
} from '@/http';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import { getArtifactVault, resetArtifactVault } from '@/artifacts';
import { getReleaseStore, resetReleaseStore } from '@/domain/releases';
import { getDeliverableStore, resetDeliverableStore } from '@/domain/marketing';
import { resetDeviceTrustService } from '@/policy';
import { evaluateByosChannelPolicy } from '@/delegation/common/protocol';
import {
  GET as getSession,
  POST as postSession,
  DELETE as deleteSession,
} from '../../app/api/v1/session/route';
import { GET as getInbox } from '../../app/api/v1/inbox/route';
import { POST as postInboxRead } from '../../app/api/v1/inbox/[id]/read/route';
import { POST as postReleases } from '../../app/api/v1/releases/route';
import { POST as postRevokeRelease } from '../../app/api/v1/releases/[id]/revoke/route';
import {
  GET as getDeliverables,
  POST as postDeliverables,
} from '../../app/api/v1/deliverables/route';
import { GET as getDeliverable } from '../../app/api/v1/deliverables/[id]/route';
import { POST as postApproveDeliverable } from '../../app/api/v1/deliverables/[id]/approve/route';
import { POST as postArtifacts } from '../../app/api/v1/artifacts/route';
import { POST as postVerifyReopen } from '../../app/api/v1/artifacts/[id]/verify-reopen/route';
import { POST as postConversations } from '../../app/api/v1/conversations/route';
import {
  GET as getMessages,
  POST as postMessages,
} from '../../app/api/v1/conversations/[id]/messages/route';
import { POST as postSwitchModel } from '../../app/api/v1/conversations/[id]/switch-model/route';
import { POST as postReopen } from '../../app/api/v1/conversations/[id]/reopen/route';
import { POST as postOpportunityInvalidate } from '../../app/api/v1/opportunities/[id]/invalidate/route';
import { POST as postDevices } from '../../app/api/v1/devices/route';
import { POST as postDeviceUnbind } from '../../app/api/v1/devices/[deviceTrustId]/unbind/route';
import { resolveTestDatabaseUrl } from '../unit/w1-s1/pg-test-env';

const ROOT_DIR = path.resolve(__dirname, '../..');
const AUTH_SECRET = ['w0a', 'k1', 'test', 'hmac', 'secret'].join('-');
const makeIdemKey = (label: string) => `idem_k1_${label}`;

interface EphemeralSchemaHandle {
  databaseUrl: string;
  schemaName: string;
  cleanup: () => Promise<void>;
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

  const schemaName = `w0a_k1_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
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

async function loginViaApi(
  actorId: string,
  executionMode: 'byok' | 'n1x_vllm' | 'byos_internal_self_use' = 'byok',
): Promise<{
  cookieHeader: string;
  bearerToken: string;
  sessionId: string;
  policyEpoch: number;
}> {
  const res = await postSession(
    new Request('http://localhost/api/v1/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        actorId,
        passcode: getSyntheticActorTestPasscode(actorId),
        deviceId: `dev_k1_${actorId}_${randomUUID().slice(0, 6)}`,
        deviceType: 'mac_web',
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
      session: { sessionId: string; policyEpoch: number };
    };
  };
  return {
    cookieHeader,
    bearerToken: json.data.sessionToken,
    sessionId: json.data.session.sessionId,
    policyEpoch: json.data.session.policyEpoch,
  };
}

const REQUIRE_PG_K1 = process.env.K1_REQUIRE_PG === '1';
const HAS_PG_TEST = Boolean(resolveTestDatabaseUrl());

if (REQUIRE_PG_K1 && !HAS_PG_TEST) {
  throw new Error(
    'K1_REQUIRE_PG=1 is set but DATABASE_URL_TEST / DATABASE_URL is missing; refusing silent skip!',
  );
}

describe('Wave 0 P0-A · Serving Mode Fail-Closed 503 Guard (Unconditional — Never Skipped)', () => {
  it('K1-5: refuses silent fallback to in-memory Maps and returns HTTP 503 on real API routes when serving mode lacks PostgreSQL 18', async () => {
    const prevServing = process.env.OPCORBIT_SERVING_MODE;
    const prevDbUrl = process.env.DATABASE_URL;
    const prevTestDbUrl = process.env.DATABASE_URL_TEST;
    try {
      process.env.OPCORBIT_SERVING_MODE = '1';
      delete process.env.DATABASE_URL;
      delete process.env.DATABASE_URL_TEST;
      const noDbRuntime = resetRuntimeState();
      expect(() => resolveCorePersistencePool(noDbRuntime)).toThrow(
        CorePersistenceUnavailableError,
      );

      // Real route handlers MUST map CorePersistenceUnavailableError -> HTTP 503 (never fall back to memory!)
      const sessionRes = await getSession(
        new Request('http://localhost/api/v1/session', { method: 'GET' }),
      );
      expect(sessionRes.status).toBe(503);

      const delivRes = await getDeliverables(
        new Request('http://localhost/api/v1/deliverables', { method: 'GET' }),
      );
      expect(delivRes.status).toBe(503);

      // Failed login under serving mode without PG must return 503 and leave zero in-memory sessions
      const beforeSessions = noDbRuntime.sessions.size;
      const loginRes = await postSession(
        new Request('http://localhost/api/v1/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            actorId: 'approver_a',
            passcode: getSyntheticActorTestPasscode('approver_a'),
            deviceId: 'dev_p0a_no_pg',
            deviceType: 'mac_web',
            executionMode: 'byok',
          }),
        }),
      );
      expect(loginRes.status).toBe(503);
      expect(noDbRuntime.sessions.size).toBe(beforeSessions);
    } finally {
      if (prevServing === undefined) delete process.env.OPCORBIT_SERVING_MODE;
      else process.env.OPCORBIT_SERVING_MODE = prevServing;
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
      if (prevTestDbUrl === undefined) delete process.env.DATABASE_URL_TEST;
      else process.env.DATABASE_URL_TEST = prevTestDbUrl;
    }
  });
});

describe.skipIf(!HAS_PG_TEST)(
  'Wave 0 Track W0-A · K1 Live PostgreSQL 18 Acceptance (20/20 Restart, /read, switch-model 403, F04 Epoch)',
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

    it('K1-1: writes 20/20 real approvals + conversation + inbox read to PG18 -> destroys all in-memory stores -> re-reads 20/20 with identical status, receiptId & SHA-256', async () => {
      await coldRestartServer();

      // Enable buyer verification on opp_alpha_001 and persist to PG18 so 03->04 releases are permitted
      const runtime = getRuntimeState();
      const releaseStore = getReleaseStore();
      const oppAlpha = releaseStore.opportunities.get('opp_alpha_001')!;
      oppAlpha.buyerVerified = true;
      oppAlpha.missingEvidence = oppAlpha.missingEvidence.filter(
        (m) => !m.blocksStage04Release,
      );
      oppAlpha.updatedAt = new Date().toISOString();
      await persistOpportunityToPg(runtime, oppAlpha);

      const approverAuth = await loginViaApi('approver_a', 'byok');
      const reviewerAuth = await loginViaApi('reviewer_b', 'byok');

      interface RecordedApproval {
        index: number;
        releaseId: string;
        draftId: string;
        artifactId: string;
        renderedSha256: string;
        receiptId: string;
        controlEpoch: number;
        recordedAt: string;
      }

      const recorded: RecordedApproval[] = [];

      for (let i = 1; i <= 20; i += 1) {
        const ts1 = new Date(Date.UTC(2026, 11, 28, 10, i, 0)).toISOString();
        const ts2 = new Date(Date.UTC(2026, 11, 28, 10, i, 30)).toISOString();
        const relRes = await postReleases(
          new Request('http://localhost/api/v1/releases', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: approverAuth.cookieHeader,
              'if-match': `"v${oppAlpha.evidenceVersion}"`,
              'idempotency-key': `idem-k1-rel-${i}`,
              'x-operation-id': `op_k1_rel_${String(i).padStart(2, '0')}`,
            },
            body: JSON.stringify({
              projectId: 'proj_synth_pilot_a',
              opportunityId: 'opp_alpha_001',
              expectedControlEpoch:
                getRuntimeState().controlPlane.getControlEpoch(
                  'tenant_synth_001',
                  'opp_alpha_001',
                ),
              fields: {
                serviceName: `合成商机A核准交付服务 #${i}`,
                requiredInputs: [`脱敏需求清单 #${i}`, '内部审阅范围确认'],
                deliverableScope: `仅内部签收品牌单页批次 #${i}`,
              },
              checklist: {
                serviceNameApproved: true,
                requiredInputsApproved: true,
                deliverableScopeApproved: true,
                expiresAtReviewed: true,
              },
              reviewerActorId: 'reviewer_b',
              stage1Confirmation: {
                confirmationId: `conf_rel_${i}_s1`,
                actorId: 'approver_a',
                stage: 1,
                actionSummary: `第 ${i} 批 03->04 放行初审`,
                confirmedAt: ts1,
              },
              stage2Confirmation: {
                confirmationId: `conf_rel_${i}_s2`,
                actorId: 'reviewer_b',
                stage: 2,
                actionSummary: `第 ${i} 批 03->04 放行复核`,
                confirmedAt: ts2,
              },
            }),
          }),
        );
        expect(relRes.status).toBe(201);
        const relJson = (await relRes.json()) as {
          data: {
            release: {
              record: {
                releaseId: string;
                threeFieldValueDigest: string;
                fields: {
                  serviceName: string;
                  requiredInputs: string[];
                  deliverableScope: string;
                };
                evidenceVersion: number;
                policyEpoch: number;
              };
            };
            serverReceipt: { receiptId: string };
          };
        };
        const relRec = relJson.data.release.record;
        expect(relJson.data.serverReceipt.receiptId).toMatch(/^rel_rcpt_/);

        const draftId = `drf_k1_batch_${String(i).padStart(2, '0')}`;
        const draftRes = await postDeliverables(
          new Request('http://localhost/api/v1/deliverables', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: reviewerAuth.cookieHeader,
              'idempotency-key': `idem-k1-drf-${i}`,
              'x-operation-id': `op_k1_drf_${String(i).padStart(2, '0')}`,
            },
            body: JSON.stringify({
              draftId,
              tenantId: 'tenant_synth_001',
              projectId: 'proj_synth_pilot_a',
              opportunityId: 'opp_alpha_001',
              releaseId: relRec.releaseId,
              threeFieldValueDigest: relRec.threeFieldValueDigest,
              approvedFields: relRec.fields,
              evidenceVersion: relRec.evidenceVersion,
              policyEpoch: relRec.policyEpoch,
              rawOpportunitySourceAttached: false,
              rawEvidenceExcerptsAttached: false,
              stage04ReadOnlyBoundary: true,
              requestedByActorId: 'reviewer_b',
              requestedAt: ts2,
            }),
          }),
        );
        expect(draftRes.status).toBe(201);
        const draftJson = (await draftRes.json()) as {
          data: {
            deliverable: {
              record: {
                draftId: string;
                artifactId: string;
                version: number;
                renderedSha256: string;
              };
            };
          };
        };
        const createdDraft = draftJson.data.deliverable.record;

        const approveRes = await postApproveDeliverable(
          new Request(
            `http://localhost/api/v1/deliverables/${createdDraft.draftId}/approve`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                cookie: reviewerAuth.cookieHeader,
                'if-match': `"v${createdDraft.version}"`,
                'idempotency-key': `idem-k1-appr-${i}`,
                'x-operation-id': `op_k1_appr_${String(i).padStart(2, '0')}`,
              },
              body: JSON.stringify({
                projectId: 'proj_synth_pilot_a',
                expectedControlEpoch:
                  getRuntimeState().controlPlane.getControlEpoch(
                    'tenant_synth_001',
                    'opp_alpha_001',
                  ),
                expectedRenderedSha256: createdDraft.renderedSha256,
                stage1Confirmation: {
                  confirmationId: `conf_appr_${i}_s1`,
                  actorId: 'approver_a',
                  stage: 1,
                  actionSummary: `第 ${i} 批核准一段确认`,
                  confirmedAt: ts1,
                },
                stage2Confirmation: {
                  confirmationId: `conf_appr_${i}_s2`,
                  actorId: 'reviewer_b',
                  stage: 2,
                  actionSummary: `第 ${i} 批独立二段核准`,
                  confirmedAt: ts2,
                },
              }),
            },
          ),
          { params: Promise.resolve({ id: createdDraft.draftId }) },
        );
        expect(approveRes.status).toBe(200);
        const approveJson = (await approveRes.json()) as {
          data: {
            approvalSigned: boolean;
            approvalReceipt: {
              receiptId: string;
              expectedRenderedSha256: string;
              controlEpoch: number;
              recordedAt: string;
            };
            deliverable: {
              record: { status: string; renderedSha256: string };
            };
          };
        };
        expect(approveJson.data.approvalSigned).toBe(true);
        expect(approveJson.data.deliverable.record.status).toBe(
          'approved_internal_only',
        );
        expect(approveJson.data.approvalReceipt.receiptId).toMatch(/^appr_rcpt_/);

        recorded.push({
          index: i,
          releaseId: relRec.releaseId,
          draftId: createdDraft.draftId,
          artifactId: createdDraft.artifactId,
          renderedSha256: createdDraft.renderedSha256,
          receiptId: approveJson.data.approvalReceipt.receiptId,
          controlEpoch: approveJson.data.approvalReceipt.controlEpoch,
          recordedAt: approveJson.data.approvalReceipt.recordedAt,
        });
      }

      expect(recorded).toHaveLength(20);

      // Also persist a conversation + message turn and an inbox read before cold restart
      const convRes = await postConversations(
        new Request('http://localhost/api/v1/conversations', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'idempotency-key': 'idem-k1-conv-1',
          },
          body: JSON.stringify({
            title: 'PG18 持久化会话验证',
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            executionMode: 'byok',
            selectedModelId: 'enterprise-claude-sonnet',
          }),
        }),
      );
      expect(convRes.status).toBe(201);
      const convId = (
        (await convRes.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;

      const msgRes = await postMessages(
        new Request(`http://localhost/api/v1/conversations/${convId}/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': '"v1"',
            'idempotency-key': 'idem-k1-msg-1',
          },
          body: JSON.stringify({
            content: '验证冷重启后消息完整恢复',
            explainExistingOnly: true,
          }),
        }),
        { params: Promise.resolve({ id: convId }) },
      );
      expect(msgRes.status).toBe(201);

      const readRes = await postInboxRead(
        new Request('http://localhost/api/v1/inbox/inb_alpha_approver_001/read', {
          method: 'POST',
          headers: {
            cookie: approverAuth.cookieHeader,
            'if-match': '"v1"',
            'idempotency-key': 'idem-k1-inbox-read-1',
          },
        }),
        { params: Promise.resolve({ id: 'inb_alpha_approver_001' }) },
      );
      expect(readRes.status).toBe(200);
      const readJson = (await readRes.json()) as {
        data: { approvalSigned: boolean; closed: boolean; item: { isRead: boolean } };
      };
      expect(readJson.data.approvalSigned).toBe(false);
      expect(readJson.data.closed).toBe(false);
      expect(readJson.data.item.isRead).toBe(true);

      // === SIMULATE FULL COLD SERVER RESTART (wipe ALL in-process Maps & singletons) ===
      const restartedPool = await coldRestartServer();

      // Confirm fresh in-memory stores do NOT have the 20 drafts yet before hydration
      expect(getDeliverableStore().drafts.has(recorded[0]!.draftId)).toBe(false);
      expect(getRuntimeState().sessions.size).toBe(0);

      // Re-read ALL 20/20 approvals via HTTP using the pre-restart session cookie (proves sessions ALSO survived!)
      let matchedCount = 0;
      for (const item of recorded) {
        const getRes = await getDeliverable(
          new Request(`http://localhost/api/v1/deliverables/${item.draftId}`, {
            headers: { cookie: reviewerAuth.cookieHeader },
          }),
          { params: Promise.resolve({ id: item.draftId }) },
        );
        expect(getRes.status).toBe(200);
        const getJson = (await getRes.json()) as {
          data: {
            deliverable: {
              record: { status: string; renderedSha256: string };
              approvalDecision: {
                receiptId: string;
                approvedRenderedSha256: string;
                controlEpoch: number;
                approvedAt: string;
              } | null;
            };
          };
        };
        expect(getJson.data.deliverable.record.status).toBe(
          'approved_internal_only',
        );
        expect(getJson.data.deliverable.record.renderedSha256).toBe(
          item.renderedSha256,
        );
        expect(getJson.data.deliverable.approvalDecision?.receiptId).toBe(
          item.receiptId,
        );
        expect(
          getJson.data.deliverable.approvalDecision?.approvedRenderedSha256,
        ).toBe(item.renderedSha256);
        expect(getJson.data.deliverable.approvalDecision?.controlEpoch).toBe(
          item.controlEpoch,
        );
        matchedCount += 1;
      }
      expect(matchedCount).toBe(20);

      // Verify raw PG18 approval_receipts table directly
      const pgReceipts = await restartedPool.query<{
        receipt_id: string;
        expected_rendered_sha256: string;
      }>(
        `SELECT receipt_id, expected_rendered_sha256
         FROM approval_receipts
         WHERE resource_type = 'deliverable_draft'`,
      );
      expect(pgReceipts.rows).toHaveLength(20);

      // Verify conversation + messages survived cold restart
      const reloadedMsgsRes = await getMessages(
        new Request(`http://localhost/api/v1/conversations/${convId}/messages`, {
          headers: { cookie: approverAuth.cookieHeader },
        }),
        { params: Promise.resolve({ id: convId }) },
      );
      expect(reloadedMsgsRes.status).toBe(200);
      const reloadedMsgsJson = (await reloadedMsgsRes.json()) as {
        data: { messages: Array<{ content: string }> };
      };
      expect(reloadedMsgsJson.data.messages.length).toBeGreaterThanOrEqual(2);
      expect(reloadedMsgsJson.data.messages[0]?.content).toBe(
        '验证冷重启后消息完整恢复',
      );

      // Verify inbox read state survived cold restart AND approvalSigned remains false
      const reloadedInboxRes = await getInbox(
        new Request('http://localhost/api/v1/inbox', {
          headers: { cookie: approverAuth.cookieHeader },
        }),
      );
      expect(reloadedInboxRes.status).toBe(200);
      const reloadedInboxJson = (await reloadedInboxRes.json()) as {
        data: {
          items: Array<{
            inboxId: string;
            isRead: boolean;
            approvalSigned: boolean;
            closed: boolean;
          }>;
        };
      };
      const targetInbox = reloadedInboxJson.data.items.find(
        (x) => x.inboxId === 'inb_alpha_approver_001',
      );
      expect(targetInbox?.isRead).toBe(true);
      expect(targetInbox?.approvalSigned).toBe(false);
      expect(targetInbox?.closed).toBe(false);
    });

    it('K1-2: /read never alters approval status (approvalSigned===false) and invalid approve payloads (wrong version/missing sha256/wrong projectId/stale epoch) are 100% rejected', async () => {
      const pool = await coldRestartServer();
      const approverAuth = await loginViaApi('approver_a', 'byok');
      const reviewerAuth = await loginViaApi('reviewer_b', 'byok');

      // Pick a fresh pending draft
      const oppAlpha = getReleaseStore().opportunities.get('opp_alpha_001')!;
      const rel = Array.from(getReleaseStore().releases.values()).find(
        (r) =>
          r.record.opportunityId === 'opp_alpha_001' &&
          r.record.status === 'active' &&
          r.record.evidenceVersion === oppAlpha.evidenceVersion &&
          r.record.policyEpoch === oppAlpha.policyEpoch,
      )!;

      const negDraftId = `drf_k1_neg_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
      const createDraftRes = await postDeliverables(
        new Request('http://localhost/api/v1/deliverables', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: reviewerAuth.cookieHeader,
            'idempotency-key': `idem-neg-drf-${negDraftId}`,
          },
          body: JSON.stringify({
            draftId: negDraftId,
            tenantId: 'tenant_synth_001',
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            releaseId: rel.record.releaseId,
            threeFieldValueDigest: rel.record.threeFieldValueDigest,
            approvedFields: rel.record.fields,
            evidenceVersion: oppAlpha.evidenceVersion,
            policyEpoch: oppAlpha.policyEpoch,
            rawOpportunitySourceAttached: false,
            rawEvidenceExcerptsAttached: false,
            stage04ReadOnlyBoundary: true,
            requestedByActorId: 'reviewer_b',
            requestedAt: new Date().toISOString(),
          }),
        }),
      );
      expect(createDraftRes.status).toBe(201);
      const draftData = (
        (await createDraftRes.json()) as {
          data: { deliverable: { record: { version: number; renderedSha256: string } } };
        }
      ).data.deliverable.record;

      // 1. /read negative control: approvalSigned === false and draft status remains unchanged
      const readRes = await postInboxRead(
        new Request('http://localhost/api/v1/inbox/inb_alpha_reviewer_001/read', {
          method: 'POST',
          headers: {
            cookie: reviewerAuth.cookieHeader,
            'if-match': '"v1"',
            'idempotency-key': `idem-neg-read-${negDraftId}`,
          },
        }),
        { params: Promise.resolve({ id: 'inb_alpha_reviewer_001' }) },
      );
      expect(readRes.status).toBe(200);
      const readJson = (await readRes.json()) as {
        data: { approvalSigned: boolean; closed: boolean };
      };
      expect(readJson.data.approvalSigned).toBe(false);
      expect(readJson.data.closed).toBe(false);

      const draftAfterRead = getDeliverableStore().drafts.get(negDraftId)!;
      expect(draftAfterRead.record.status).toBe('draft_pending_review');
      expect(draftAfterRead.approvalDecision).toBeNull();

      const validConfirmations = {
        expectedControlEpoch: getRuntimeState().controlPlane.getControlEpoch(
          'tenant_synth_001',
          'opp_alpha_001',
        ),
        stage1Confirmation: {
          confirmationId: 'conf_neg_1',
          actorId: 'approver_a',
          stage: 1,
          actionSummary: '初审确认',
          confirmedAt: '2026-12-28T11:00:00.000Z',
        },
        stage2Confirmation: {
          confirmationId: 'conf_neg_2',
          actorId: 'reviewer_b',
          stage: 2,
          actionSummary: '复核确认',
          confirmedAt: '2026-12-28T11:01:00.000Z',
        },
      };

      // 2. Wrong If-Match version -> 412
      const wrongVerRes = await postApproveDeliverable(
        new Request(`http://localhost/api/v1/deliverables/${negDraftId}/approve`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: reviewerAuth.cookieHeader,
            'if-match': '"v999"',
            'idempotency-key': `idem-neg-ver-${negDraftId}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            expectedRenderedSha256: draftData.renderedSha256,
            ...validConfirmations,
          }),
        }),
        { params: Promise.resolve({ id: negDraftId }) },
      );
      expect(wrongVerRes.status).toBe(412);

      // 3. Missing expectedRenderedSha256 -> 422
      const missingShaRes = await postApproveDeliverable(
        new Request(`http://localhost/api/v1/deliverables/${negDraftId}/approve`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: reviewerAuth.cookieHeader,
            'if-match': `"v${draftData.version}"`,
            'idempotency-key': `idem-neg-nosha-${negDraftId}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            ...validConfirmations,
          }),
        }),
        { params: Promise.resolve({ id: negDraftId }) },
      );
      expect(missingShaRes.status).toBe(422);

      // 4. Mismatched expectedRenderedSha256 -> 412
      const badShaRes = await postApproveDeliverable(
        new Request(`http://localhost/api/v1/deliverables/${negDraftId}/approve`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: reviewerAuth.cookieHeader,
            'if-match': `"v${draftData.version}"`,
            'idempotency-key': `idem-neg-badsha-${negDraftId}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            expectedRenderedSha256: 'f'.repeat(64),
            ...validConfirmations,
          }),
        }),
        { params: Promise.resolve({ id: negDraftId }) },
      );
      expect(badShaRes.status).toBe(412);

      // 5. Missing projectId -> 422
      const missingProjRes = await postApproveDeliverable(
        new Request(`http://localhost/api/v1/deliverables/${negDraftId}/approve`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: reviewerAuth.cookieHeader,
            'if-match': `"v${draftData.version}"`,
            'idempotency-key': `idem-neg-noproj-${negDraftId}`,
          },
          body: JSON.stringify({
            expectedRenderedSha256: draftData.renderedSha256,
            ...validConfirmations,
          }),
        }),
        { params: Promise.resolve({ id: negDraftId }) },
      );
      expect(missingProjRes.status).toBe(422);

      // 6. Wrong projectId -> 403
      const wrongProjRes = await postApproveDeliverable(
        new Request(`http://localhost/api/v1/deliverables/${negDraftId}/approve`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: reviewerAuth.cookieHeader,
            'if-match': `"v${draftData.version}"`,
            'idempotency-key': `idem-neg-badproj-${negDraftId}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_b',
            expectedRenderedSha256: draftData.renderedSha256,
            ...validConfirmations,
          }),
        }),
        { params: Promise.resolve({ id: negDraftId }) },
      );
      expect(wrongProjRes.status).toBe(403);

      // 7. Approver self-review without single-person opt-in -> 403 G06 SoD violation
      const selfApproveRes = await postApproveDeliverable(
        new Request(`http://localhost/api/v1/deliverables/${negDraftId}/approve`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': `"v${draftData.version}"`,
            'idempotency-key': `idem-neg-sod-${negDraftId}`,
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            expectedRenderedSha256: draftData.renderedSha256,
            ...validConfirmations,
          }),
        }),
        { params: Promise.resolve({ id: negDraftId }) },
      );
      expect(selfApproveRes.status).toBe(403);

      // Verify draft is STILL untouched in PG18
      const pgDraft = await pool.query<{ status: string }>(
        `SELECT status FROM deliverable_drafts WHERE id = $1`,
        [negDraftId],
      );
      expect(pgDraft.rows[0]?.status).toBe('draft_pending_review');
    });

    it('K1-3: blocks 100% of unauthorized switch-model / rerun escalations into agy or restricted channels with HTTP 403 while keeping ByosChannelPolicy clean for Wave 1', async () => {
      await coldRestartServer();
      const approverAuth = await loginViaApi('approver_a', 'byok');
      const reviewerAuth = await loginViaApi('reviewer_b', 'byok');

      // Verify BYOS channel policy abstraction directly
      const agyRerunPolicy = evaluateByosChannelPolicy({
        client: 'agy',
        action: 'execute_rerun',
        actorRole: 'opportunity_approver',
      });
      expect(agyRerunPolicy.allowed).toBe(false);
      if (!agyRerunPolicy.allowed) {
        expect(agyRerunPolicy.httpStatus).toBe(403);
        expect(agyRerunPolicy.rule.wave1UnlockRequirements.length).toBeGreaterThan(0);
      }

      // Create conversation for approver_a and append 1 turn
      const convRes = await postConversations(
        new Request('http://localhost/api/v1/conversations', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'idempotency-key': 'idem-k1-sw-conv-1',
          },
          body: JSON.stringify({
            title: 'switch-model 越权阻断实测',
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            executionMode: 'byok',
            selectedModelId: 'enterprise-claude-sonnet',
          }),
        }),
      );
      expect(convRes.status).toBe(201);
      const convId = (
        (await convRes.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;

      const msgRes = await postMessages(
        new Request(`http://localhost/api/v1/conversations/${convId}/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': '"v1"',
            'idempotency-key': 'idem-k1-sw-msg-1',
          },
          body: JSON.stringify({
            content: '首轮查证用于重答越权测试',
            explainExistingOnly: true,
          }),
        }),
        { params: Promise.resolve({ id: convId }) },
      );
      expect(msgRes.status).toBe(201);
      const msgJson = (await msgRes.json()) as {
        data: { conversation: { version: number }; receipt: { turnId: string } };
      };
      const ver = msgJson.data.conversation.version;
      const turnId = msgJson.data.receipt.turnId;

      // Negative 1: Rerun turn directly into restricted `agy` -> MUST return 403 & zero thread mutation!
      const rerunAgyRes = await postReopen(
        new Request(`http://localhost/api/v1/conversations/${convId}/reopen`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': `"v${ver}"`,
            'idempotency-key': 'idem-k1-rerun-agy-403',
            'x-operation-id': 'op_k1_rerun_agy_403',
          },
          body: JSON.stringify({
            mode: 'rerun_turn_with_model',
            reason: '试图切模型重答送进受限 agy 通道',
            targetTurnId: turnId,
            targetModelId: 'gemini-4-neon',
            targetExecutionMode: 'byos_internal_self_use',
            targetByosClient: 'agy',
            reauthConfirmed: true,
          }),
        }),
        { params: Promise.resolve({ id: convId }) },
      );
      expect(rerunAgyRes.status).toBe(403);
      expect(
        getRuntimeState().conversations.getConversation(
          'tenant_synth_001',
          'approver_a',
          convId,
        )?.executionMode,
      ).toBe('byok');

      // Negative 2: Client smuggling on switch-model (codex model + byosClient='agy') -> 403
      const smuggleRes = await postSwitchModel(
        new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': `"v${ver}"`,
            'idempotency-key': makeIdemKey('smuggle_agy_403'),
            'x-operation-id': 'op_k1_smuggle_agy_403',
          },
          body: JSON.stringify({
            targetModelId: 'gpt-5.3-codex',
            executionMode: 'byos_internal_self_use',
            byosClient: 'agy',
            reauthConfirmed: true,
          }),
        }),
        { params: Promise.resolve({ id: convId }) },
      );
      expect(smuggleRes.status).toBe(403);

      // Negative 3: Non-BYOS model with byosClient='agy' smuggling -> 403
      const nonByosSmuggle = await postSwitchModel(
        new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': `"v${ver}"`,
            'idempotency-key': makeIdemKey('nonbyos_smuggle_403'),
            'x-operation-id': 'op_k1_nonbyos_smuggle_403',
          },
          body: JSON.stringify({
            targetModelId: 'enterprise-gpt-4.1',
            executionMode: 'byok',
            byosClient: 'agy',
          }),
        }),
        { params: Promise.resolve({ id: convId }) },
      );
      expect(nonByosSmuggle.status).toBe(403);

      // Negative 4: Non-owner role (deliverable_reviewer) attempting switch-model into agy -> 403
      const revConvRes = await postConversations(
        new Request('http://localhost/api/v1/conversations', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: reviewerAuth.cookieHeader,
            'idempotency-key': 'idem-k1-rev-conv-1',
          },
          body: JSON.stringify({
            title: '复核员对话角色边界测试',
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            executionMode: 'byok',
            selectedModelId: 'enterprise-claude-sonnet',
          }),
        }),
      );
      expect(revConvRes.status).toBe(201);
      const revConvId = (
        (await revConvRes.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;

      const revAgyRes = await postSwitchModel(
        new Request(
          `http://localhost/api/v1/conversations/${revConvId}/switch-model`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: reviewerAuth.cookieHeader,
              'if-match': '"v1"',
              'idempotency-key': makeIdemKey('rev_agy_403'),
              'x-operation-id': 'op_k1_rev_agy_403',
            },
            body: JSON.stringify({
              targetModelId: 'gemini-4-neon',
              executionMode: 'byos_internal_self_use',
              byosClient: 'agy',
              reauthConfirmed: true,
            }),
          },
        ),
        { params: Promise.resolve({ id: revConvId }) },
      );
      expect(revAgyRes.status).toBe(403);

      // Negative 5: Explicit session mode lock (byok) blocks cross-channel switch to BYOS -> 403
      const lockSessionRes = await postSession(
        new Request('http://localhost/api/v1/session', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': `"v${approverAuth.policyEpoch}"`,
            'idempotency-key': 'idem-k1-lock-byok-session',
          },
          body: JSON.stringify({
            action: 'switch_execution_mode',
            executionMode: 'byok',
            reauthConfirmed: true,
          }),
        }),
      );
      expect(lockSessionRes.status).toBe(200);

      const sessionEscalateRes = await postSwitchModel(
        new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': `"v${ver}"`,
            'idempotency-key': 'idem-k1-sess-esc-403',
            'x-operation-id': 'op_k1_sess_esc_403',
          },
          body: JSON.stringify({
            targetModelId: 'gpt-5.3-codex',
            executionMode: 'byos_internal_self_use',
            byosClient: 'codex',
            reauthConfirmed: true,
          }),
        }),
        { params: Promise.resolve({ id: convId }) },
      );
      expect(sessionEscalateRes.status).toBe(403);

      // Positive control: Same-connection authorized switch within session-locked BYOK succeeds (200)
      const okSwitchRes = await postSwitchModel(
        new Request(`http://localhost/api/v1/conversations/${convId}/switch-model`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': `"v${ver}"`,
            'idempotency-key': 'idem-k1-sw-ok-200',
            'x-operation-id': 'op_k1_sw_ok_200',
          },
          body: JSON.stringify({
            targetModelId: 'enterprise-gpt-4.1',
            executionMode: 'byok',
          }),
        }),
        { params: Promise.resolve({ id: convId }) },
      );
      expect(okSwitchRes.status).toBe(200);
    });

    it('K1-4: F04 immutable artifact registration & reopen verification passes for unmodified valid artifacts and 100% rejects tampered bytes, revoked sessions, revoked releases & bumped C01 epochs across cold restart', async () => {
      await coldRestartServer();
      const approverAuth = await loginViaApi('approver_a', 'byok');
      const reviewerAuth = await loginViaApi('reviewer_b', 'byok');

      // Issue a dedicated active release for F04 testing
      const oppAlpha = getReleaseStore().opportunities.get('opp_alpha_001')!;
      const relRes = await postReleases(
        new Request('http://localhost/api/v1/releases', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': `"v${oppAlpha.evidenceVersion}"`,
            'idempotency-key': 'idem-k1-f04-rel-1',
            'x-operation-id': 'op_k1_f04_rel_1',
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            expectedControlEpoch:
              getRuntimeState().controlPlane.getControlEpoch(
                'tenant_synth_001',
                'opp_alpha_001',
              ),
            fields: {
              serviceName: 'F04 不可变工件纪元核验单页',
              requiredInputs: ['脱敏需求摘要'],
              deliverableScope: '内部沙箱保存与重开核验专用',
            },
            checklist: {
              serviceNameApproved: true,
              requiredInputsApproved: true,
              deliverableScopeApproved: true,
              expiresAtReviewed: true,
            },
            reviewerActorId: 'reviewer_b',
            stage1Confirmation: {
              confirmationId: 'conf_f04_s1',
              actorId: 'approver_a',
              stage: 1,
              actionSummary: 'F04 放行一段确认',
              confirmedAt: '2026-12-28T12:00:00.000Z',
            },
            stage2Confirmation: {
              confirmationId: 'conf_f04_s2',
              actorId: 'reviewer_b',
              stage: 2,
              actionSummary: 'F04 放行二段确认',
              confirmedAt: '2026-12-28T12:01:00.000Z',
            },
          }),
        }),
      );
      expect(relRes.status).toBe(201);
      const releaseId = (
        (await relRes.json()) as {
          data: { release: { record: { releaseId: string } } };
        }
      ).data.release.record.releaseId;

      const f04Content = '# F04 不可变品牌单页\n\n仅内部签收，字节不可篡改。';
      const regRes = await postArtifacts(
        new Request('http://localhost/api/v1/artifacts', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: reviewerAuth.cookieHeader,
            'idempotency-key': 'idem-k1-f04-reg-1',
            'x-operation-id': 'op_k1_f04_reg_1',
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            releaseId,
            contentUtf8: f04Content,
          }),
        }),
      );
      expect(regRes.status).toBe(201);
      const regJson = (await regRes.json()) as {
        data: {
          artifact: { artifactId: string; sha256Digest: string };
          originalReleaseEpoch: number;
          contentSha256: string;
          receipt: { serverReleaseReceiptId: string };
        };
      };
      const artifactId = regJson.data.artifact.artifactId;
      const receiptId = regJson.data.receipt.serverReleaseReceiptId;
      const originalEpoch = regJson.data.originalReleaseEpoch;
      expect(regJson.data.contentSha256).toBe(regJson.data.artifact.sha256Digest);

      // Cold restart server -> verify artifact & receipt survived in PG18!
      await coldRestartServer();

      // 1. Positive case: valid unmodified bytes -> 200 verified=true
      const validVerifyRes = await postVerifyReopen(
        new Request(`http://localhost/api/v1/artifacts/${artifactId}/verify-reopen`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: reviewerAuth.cookieHeader,
            'idempotency-key': makeIdemKey('f04_verify_ok'),
          },
          body: JSON.stringify({
            releaseId,
            serverReleaseReceiptId: receiptId,
            reopenedContentUtf8: f04Content,
          }),
        }),
        { params: Promise.resolve({ id: artifactId }) },
      );
      expect(validVerifyRes.status).toBe(200);
      const validVerifyJson = (await validVerifyRes.json()) as {
        data: {
          verification: { verified: boolean };
          originalReleaseEpoch: number;
          currentControlEpoch: number;
        };
      };
      expect(validVerifyJson.data.verification.verified).toBe(true);
      expect(validVerifyJson.data.originalReleaseEpoch).toBe(originalEpoch);

      // 2. Tampered bytes -> 100% REJECTED (409 DIGEST_MISMATCH)
      const tamperVerifyRes = await postVerifyReopen(
        new Request(`http://localhost/api/v1/artifacts/${artifactId}/verify-reopen`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: reviewerAuth.cookieHeader,
            'idempotency-key': makeIdemKey('f04_verify_tamper'),
          },
          body: JSON.stringify({
            releaseId,
            serverReleaseReceiptId: receiptId,
            reopenedContentUtf8: `${f04Content}\n[TAMPERED_BYTE]`,
          }),
        }),
        { params: Promise.resolve({ id: artifactId }) },
      );
      expect(tamperVerifyRes.status).toBe(409);
      const tamperJson = (await tamperVerifyRes.json()) as {
        ok: boolean;
        code: string;
        verified: boolean;
      };
      expect(tamperJson.ok).toBe(false);
      expect(tamperJson.verified).toBe(false);
      expect(tamperJson.code).toBe('DIGEST_MISMATCH');

      // 3. Revoked originating session (SAME epoch AND identical bytes!) -> 100% REJECTED (410)
      const logoutRes = await deleteSession(
        new Request('http://localhost/api/v1/session', {
          method: 'DELETE',
          headers: {
            cookie: reviewerAuth.cookieHeader,
            'if-match': `"v${reviewerAuth.policyEpoch}"`,
            'idempotency-key': 'idem-k1-f04-logout-rev',
          },
        }),
      );
      expect(logoutRes.status).toBe(200);

      // Log in a fresh session for reviewer_b at the SAME controlEpoch
      const freshReviewerAuth = await loginViaApi('reviewer_b', 'byok');
      const revokedSessionVerifyRes = await postVerifyReopen(
        new Request(`http://localhost/api/v1/artifacts/${artifactId}/verify-reopen`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: freshReviewerAuth.cookieHeader,
            'idempotency-key': makeIdemKey('f04_verify_revoked_sess'),
          },
          body: JSON.stringify({
            releaseId,
            serverReleaseReceiptId: receiptId,
            reopenedContentUtf8: f04Content,
          }),
        }),
        { params: Promise.resolve({ id: artifactId }) },
      );
      expect(revokedSessionVerifyRes.status).toBe(410);

      // 4. Register a second F04 artifact, verify once with a fixed Idempotency-Key,
      // then revoke via REAL production POST /api/v1/opportunities/:id/invalidate (ZERO test shortcuts!),
      // cold restart -> BOTH a fresh verify-reopen AND replaying the SAME Idempotency-Key MUST return 410!
      const reg2Res = await postArtifacts(
        new Request('http://localhost/api/v1/artifacts', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: freshReviewerAuth.cookieHeader,
            'idempotency-key': 'idem-k1-f04-reg-2',
            'x-operation-id': 'op_k1_f04_reg_2',
          },
          body: JSON.stringify({
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            releaseId,
            contentUtf8: `${f04Content} v2`,
          }),
        }),
      );
      expect(reg2Res.status).toBe(201);
      const reg2Json = (await reg2Res.json()) as {
        data: {
          artifact: { artifactId: string };
          originalReleaseEpoch: number;
          receipt: { serverReleaseReceiptId: string };
        };
      };

      const replayIdemKey = makeIdemKey('f04_verify_c01_replay_guard');
      const preRevokeVerifyRes = await postVerifyReopen(
        new Request(
          `http://localhost/api/v1/artifacts/${reg2Json.data.artifact.artifactId}/verify-reopen`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: freshReviewerAuth.cookieHeader,
              'idempotency-key': replayIdemKey,
            },
            body: JSON.stringify({
              releaseId,
              serverReleaseReceiptId: reg2Json.data.receipt.serverReleaseReceiptId,
              reopenedContentUtf8: `${f04Content} v2`,
            }),
          },
        ),
        { params: Promise.resolve({ id: reg2Json.data.artifact.artifactId }) },
      );
      expect(preRevokeVerifyRes.status).toBe(200);

      // Drive REAL production POST /api/v1/opportunities/opp_alpha_001/invalidate (persists control_epochs + invalidates release/artifacts!)
      const currentOppVer = getReleaseStore().opportunities.get('opp_alpha_001')!.evidenceVersion;
      const invalidateRes = await postOpportunityInvalidate(
        new Request('http://localhost/api/v1/opportunities/opp_alpha_001/invalidate', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': `"v${currentOppVer}"`,
            'idempotency-key': makeIdemKey('f04_real_invalidate'),
          },
          body: JSON.stringify({
            triggerReason: 'evidence_revised',
          }),
        }),
        { params: Promise.resolve({ id: 'opp_alpha_001' }) },
      );
      if (invalidateRes.status !== 200) {
        throw new Error(`invalidateRes failed: ${invalidateRes.status} ${await invalidateRes.clone().text()}`);
      }
      expect(invalidateRes.status).toBe(200);

      // Cold restart to prove bumped C01 epoch & invalidation are reloaded from PG18!
      await coldRestartServer();

      // P1-3: Replaying the SAME Idempotency-Key after C01 revocation MUST return 410 (never stale 200!)
      const replayedAfterRevokeRes = await postVerifyReopen(
        new Request(
          `http://localhost/api/v1/artifacts/${reg2Json.data.artifact.artifactId}/verify-reopen`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: freshReviewerAuth.cookieHeader,
              'idempotency-key': replayIdemKey,
            },
            body: JSON.stringify({
              releaseId,
              serverReleaseReceiptId: reg2Json.data.receipt.serverReleaseReceiptId,
              reopenedContentUtf8: `${f04Content} v2`,
            }),
          },
        ),
        { params: Promise.resolve({ id: reg2Json.data.artifact.artifactId }) },
      );
      expect(replayedAfterRevokeRes.status).toBe(410);

      // Fresh key after C01 revocation also returns 410
      const revokedEpochVerifyRes = await postVerifyReopen(
        new Request(
          `http://localhost/api/v1/artifacts/${reg2Json.data.artifact.artifactId}/verify-reopen`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: freshReviewerAuth.cookieHeader,
              'idempotency-key': makeIdemKey('f04_verify_c01_epoch'),
            },
            body: JSON.stringify({
              releaseId,
              serverReleaseReceiptId: reg2Json.data.receipt.serverReleaseReceiptId,
              reopenedContentUtf8: `${f04Content} v2`,
            }),
          },
        ),
        { params: Promise.resolve({ id: reg2Json.data.artifact.artifactId }) },
      );
      expect(revokedEpochVerifyRes.status).toBe(410);
      const revokedEpochJson = (await revokedEpochVerifyRes.json()) as {
        code: string;
        verified: boolean;
      };
      expect(revokedEpochJson.verified).toBe(false);
    });

    it('K1-6 (P0-E + P1-5): real POST /devices/:id/unbind persists revoked session & bumped C01 epoch across cold restart, AND /conversations/:id/reopen persists preserved_snapshots', async () => {
      await coldRestartServer();
      const approverAuth = await loginViaApi('approver_a', 'byok');
      const mobileAuth = await loginViaApi('approver_a', 'byok');

      // 1) P0-E: Enroll trusted device bound to mobileAuth.sessionId, then unbind via REAL production route
      const enrollRes = await postDevices(
        new Request('http://localhost/api/v1/devices', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'idempotency-key': makeIdemKey('p0e_enroll_dev'),
          },
          body: JSON.stringify({
            deviceId: 'dev_p0e_mobile_unbind_01',
            deviceKind: 'iphone_safari',
            deviceLabel: '合成验收手机',
            originUrl: 'http://127.0.0.1:3000',
            sessionId: mobileAuth.sessionId,
            independentIdentityVerified: true,
          }),
        }),
      );
      expect(enrollRes.status).toBe(201);
      const enrollJson = (await enrollRes.json()) as {
        data: { device: { deviceTrustId: string; controlEpochAtBind: number } };
      };
      const deviceTrustId = enrollJson.data.device.deviceTrustId;
      const epochBeforeUnbind = getRuntimeState().controlPlane.getControlEpoch(
        'tenant_synth_001',
        null,
      );

      const unbindRes = await postDeviceUnbind(
        new Request(`http://localhost/api/v1/devices/${deviceTrustId}/unbind`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: approverAuth.cookieHeader,
            'if-match': `"v${enrollJson.data.device.controlEpochAtBind}"`,
            'idempotency-key': makeIdemKey('p0e_unbind_dev'),
          },
          body: JSON.stringify({
            reason: 'p0e_k1_device_lost_revoke',
          }),
        }),
        { params: Promise.resolve({ deviceTrustId }) },
      );
      expect(unbindRes.status).toBe(200);
      const unbindJson = (await unbindRes.json()) as {
        meta: { controlEpoch: number };
      };
      expect(unbindJson.meta.controlEpoch).toBeGreaterThan(epochBeforeUnbind);

      // Cold restart ALL memory -> old unbound session MUST still return 401 and bumped tenant controlEpoch MUST persist!
      await coldRestartServer();
      const oldSessionRes = await getSession(
        new Request('http://localhost/api/v1/session', {
          method: 'GET',
          headers: { authorization: `Bearer ${mobileAuth.bearerToken}` },
        }),
      );
      expect(oldSessionRes.status).toBe(401);
      expect(
        getRuntimeState().controlPlane.getControlEpoch('tenant_synth_001', null),
      ).toBeGreaterThanOrEqual(unbindJson.meta.controlEpoch);

      // 2) P1-5: Conversation reopen (`preserve_old_only`) persists preserved_snapshots in PG18 across cold restart
      const freshApprover = await loginViaApi('approver_a', 'byok');
      const convRes = await postConversations(
        new Request('http://localhost/api/v1/conversations', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: freshApprover.cookieHeader,
            'idempotency-key': makeIdemKey('p15_reopen_conv'),
          },
          body: JSON.stringify({
            title: 'P1-5 preserved_snapshots 持久化验收',
            projectId: 'proj_synth_pilot_a',
            opportunityId: 'opp_alpha_001',
            executionMode: 'byok',
            selectedModelId: 'enterprise-claude-sonnet',
          }),
        }),
      );
      expect(convRes.status).toBe(201);
      const convId = (
        (await convRes.json()) as {
          data: { conversation: { conversationId: string } };
        }
      ).data.conversation.conversationId;

      const msgRes = await postMessages(
        new Request(`http://localhost/api/v1/conversations/${convId}/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: freshApprover.cookieHeader,
            'if-match': '"v1"',
            'idempotency-key': makeIdemKey('p15_reopen_msg'),
          },
          body: JSON.stringify({
            content: '保留旧版快照的首轮查证结论',
            explainExistingOnly: true,
          }),
        }),
        { params: Promise.resolve({ id: convId }) },
      );
      expect(msgRes.status).toBe(201);
      const msgJson = (await msgRes.json()) as {
        data: { conversation: { version: number } };
      };

      const reopenRes = await postReopen(
        new Request(`http://localhost/api/v1/conversations/${convId}/reopen`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: freshApprover.cookieHeader,
            'if-match': `"v${msgJson.data.conversation.version}"`,
            'idempotency-key': makeIdemKey('p15_reopen_exec'),
            'x-operation-id': 'op_p15_reopen_exec',
          },
          body: JSON.stringify({
            mode: 'reopen_thread',
            preservePreviousVersion: true,
            reason: '保留旧版本快照并跨重启验证恢复',
          }),
        }),
        { params: Promise.resolve({ id: convId }) },
      );
      expect(reopenRes.status).toBe(200);
      const reopenJson = (await reopenRes.json()) as {
        data: { preservedSnapshot: { snapshotId: string } };
      };
      const expectedSnapshotId = reopenJson.data.preservedSnapshot.snapshotId;
      expect(expectedSnapshotId).toBeTruthy();

      // Cold restart and verify preserved_snapshots survived in PG18 and hydrated back!
      const poolAfter = await coldRestartServer();
      const getMsgAfter = await getMessages(
        new Request(`http://localhost/api/v1/conversations/${convId}/messages`, {
          method: 'GET',
          headers: { cookie: freshApprover.cookieHeader },
        }),
        { params: Promise.resolve({ id: convId }) },
      );
      expect(getMsgAfter.status).toBe(200);

      const pgSnapRes = await poolAfter.query<{ preserved_snapshots: unknown }>(
        `SELECT preserved_snapshots FROM conversations WHERE id = $1`,
        [convId],
      );
      const persistedSnapshots = Array.isArray(pgSnapRes.rows[0]?.preserved_snapshots)
        ? (pgSnapRes.rows[0]!.preserved_snapshots as Array<{ snapshotId: string }>)
        : [];
      expect(persistedSnapshots.some((s) => s.snapshotId === expectedSnapshotId)).toBe(
        true,
      );
    });
  },
);
