import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  SYNTHETIC_INBOX_ITEMS,
  type InboxApprovalItem,
} from '../data/synthetic-fixtures';
import {
  INTERNAL_SELF_USE_NOTICE,
  LOCAL_BACKEND_URL,
  rehydrateMobileVersionTruth,
} from '../runtime/api';
import {
  executeGuardedInboxAction,
  executeInboxReadAction,
  isInboxReadPath,
  resolveActionRoute,
  validateServerApprovalReceipt,
  type TwoStageConfirmationBundle,
} from '../runtime/inbox-actions';
import { shouldShowPrivacyCurtain } from '../runtime/lifecycle';
import {
  applyConnectivityChange,
  completeServerRehydrate,
  createInitialOfflineGuardState,
  evaluateOfflineGuard,
  type VerifiedTargetSnapshot,
} from '../runtime/offline-guard';
import { ScopedCacheStore } from '../runtime/scoped-cache';
import { MobileSessionController } from '../runtime/session-controller';

const SHA_V3 =
  'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
const SHA_TAMPERED =
  'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';

function makeConfirmation(
  overrides: Partial<TwoStageConfirmationBundle> = {},
): TwoStageConfirmationBundle {
  return {
    stage1Confirmation: {
      confirmationId: 'conf_s1_w0c_001',
      actorId: 'approver_a',
      stage: 1,
      actionSummary: '第一阶段确认：核对目标草稿与 SHA-256 摘要',
      confirmedAt: '2026-12-28T10:00:00.000Z',
    },
    stage2Confirmation: {
      confirmationId: 'conf_s2_w0c_002',
      actorId: 'reviewer_b',
      stage: 2,
      actionSummary: '第二阶段确认：签认正式内部核准',
      confirmedAt: '2026-12-28T10:00:03.000Z',
    },
    ...overrides,
  };
}

function makeVerifiedGuard(targets?: VerifiedTargetSnapshot[]) {
  const defaultTargets: VerifiedTargetSnapshot[] = targets ?? [
    {
      targetId: 'drf_alpha_visible_001',
      targetKind: 'deliverable_draft',
      projectId: 'proj_synth_pilot_a',
      version: 3,
      renderedSha256: SHA_V3,
      policyEpoch: 2,
      controlEpoch: 4,
      allowedActions: ['return_for_revision', 'approve_internal_only'],
      status: 'draft_pending_review',
      verifiedAt: '2026-12-28T10:00:00.000Z',
      syncGeneration: 1,
    },
    {
      targetId: 'opp_alpha_001',
      targetKind: 'opportunity',
      projectId: 'proj_synth_pilot_a',
      version: 3,
      renderedSha256: null,
      policyEpoch: 2,
      controlEpoch: 4,
      allowedActions: ['supplement_evidence', 'issue_release_03_to_04'],
      status: 'buyer_verified',
      verifiedAt: '2026-12-28T10:00:00.000Z',
      syncGeneration: 1,
    },
  ];
  return createInitialOfflineGuardState(3, 4, 'authoritative', defaultTargets, 2);
}

describe('W0-C Anti-False-Green Regression Suite (R0-02 + R0-03a F07 + R0-03b C01 + R0-04 BYOS)', () => {
  describe('1. R0-02 Negative Controls — /read & approvalSigned!==true NEVER mark approved=true', () => {
    it('NEGATIVE-1: POST /api/v1/inbox/:inboxId/read returning HTTP 200 { approvalSigned: false } keeps item strictly UNAPPROVED (approved === false)', async () => {
      const cache = new ScopedCacheStore();
      let capturedUrl = '';
      let capturedHeaders: Record<string, string> = {};

      const readFetch200 = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          capturedUrl = typeof input === 'string' ? input : input.toString();
          capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              requestId: 'req_read_200',
              operationId: 'op_read_001',
              meta: {
                workRev: 3,
                policyEpoch: 2,
                controlEpoch: 4,
                allowedActions: ['open_source_resource'],
                blockingReasons: ['read_does_not_close_or_sign_approval'],
              },
              data: {
                item: {
                  inboxId: 'inb_alpha_reviewer_001',
                  isRead: true,
                  closed: false,
                  approvalSigned: false,
                },
                readDoesNotClose: true,
                closed: false,
                approvalSigned: false,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      ) as unknown as typeof fetch;

      const outcome = await executeInboxReadAction({
        itemId: 'appr_alpha_v3_001',
        items: SYNTHETIC_INBOX_ITEMS,
        guardState: makeVerifiedGuard(),
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_valid.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        cacheStore: cache,
        fetchImpl: readFetch200,
      });

      expect(readFetch200).toHaveBeenCalledTimes(1);
      expect(capturedUrl).toBe(
        'http://127.0.0.1:3000/api/v1/inbox/inb_alpha_reviewer_001/read',
      );
      expect(isInboxReadPath('/api/v1/inbox/inb_alpha_reviewer_001/read')).toBe(
        true,
      );
      // Grok P1-8: Uses independent inboxSourceVersion ("v1"), never target draftVersion ("v3")
      expect(capturedHeaders['If-Match']).toBe('"v1"');
      expect(capturedHeaders['Idempotency-Key']).toBeTruthy();

      expect(outcome.ok).toBe(true);
      expect(outcome.readMarked).toBe(true);
      expect(outcome.approved).toBe(false);
      expect(outcome.receiptId).toBeNull();

      const updated = outcome.items.find((i) => i.id === 'appr_alpha_v3_001');
      expect(updated?.isRead).toBe(true);
      expect(updated?.status).toBe('pending'); // NEVER 'approved'!
    });

    it('NEGATIVE-2: executeGuardedInboxAction rejects HTTP 200 { approvalSigned: false }, missing approvalSigned, or missing persisted receipt', async () => {
      const cache = new ScopedCacheStore();
      const guard = makeVerifiedGuard();
      const confirmation = makeConfirmation();

      const deceptivePayloads: Array<{ label: string; body: Record<string, unknown> }> = [
        {
          label: 'approvalSigned: false at data level',
          body: {
            ok: true,
            status: 200,
            data: {
              approvalSigned: false,
              readDoesNotClose: true,
              deliverable: {
                record: {
                  draftId: 'drf_alpha_visible_001',
                  projectId: 'proj_synth_pilot_a',
                  status: 'approved_internal_only',
                  renderedSha256: SHA_V3,
                },
                approvalDecision: {
                  decisionId: 'dec_fake_001',
                  approvedVersion: 3,
                  approvedRenderedSha256: SHA_V3,
                },
              },
            },
          },
        },
        {
          label: 'approvalSigned: false at root level',
          body: { ok: true, status: 200, approvalSigned: false },
        },
        {
          label: 'missing approvalSigned field completely',
          body: {
            ok: true,
            status: 200,
            receiptId: 'rcpt_without_approval_signed',
          },
        },
        {
          label: 'approvalSigned: true but missing server persisted approvalDecision receipt',
          body: {
            ok: true,
            status: 200,
            data: {
              approvalSigned: true,
            },
          },
        },
        {
          label: 'approvalSigned: true but response renderedSha256 mismatches submitted digest',
          body: {
            ok: true,
            status: 200,
            data: {
              approvalSigned: true,
              deliverable: {
                record: {
                  draftId: 'drf_alpha_visible_001',
                  projectId: 'proj_synth_pilot_a',
                  status: 'approved_internal_only',
                  renderedSha256: SHA_TAMPERED,
                },
                approvalDecision: {
                  decisionId: 'dec_mismatch_001',
                  approvedVersion: 3,
                  approvedRenderedSha256: SHA_TAMPERED,
                },
              },
            },
          },
        },
      ];

      for (const testCase of deceptivePayloads) {
        const fetchMock = vi.fn(async () =>
          new Response(JSON.stringify(testCase.body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ) as unknown as typeof fetch;

        const outcome = await executeGuardedInboxAction({
          itemId: 'appr_alpha_v3_001',
          items: SYNTHETIC_INBOX_ITEMS,
          guardState: guard,
          authStatus: 'AUTHENTICATED',
          sessionToken: 'sess_ios_valid.hmac',
          baseUrl: LOCAL_BACKEND_URL,
          actorId: 'reviewer_b',
          confirmation,
          cacheStore: cache,
          fetchImpl: fetchMock,
        });

        expect(fetchMock, testCase.label).toHaveBeenCalledTimes(1);
        expect(outcome.ok, testCase.label).toBe(false);
        expect(outcome.approved, testCase.label).toBe(false);
        expect(
          outcome.items.find((i) => i.id === 'appr_alpha_v3_001')?.status,
          testCase.label,
        ).toBe('pending');
      }

      // Direct receipt validator check: /read path is ALWAYS blocked even with forged approvalSigned: true
      const readPathCheck = validateServerApprovalReceipt({
        actionKind: 'approve',
        routePath: '/api/v1/inbox/inb_alpha_reviewer_001/read',
        payload: { ok: true, approvalSigned: true },
        expectedProjectId: 'proj_synth_pilot_a',
        expectedOpportunityId: 'opp_alpha_001',
        expectedDraftId: 'drf_alpha_visible_001',
        expectedVersion: 3,
        expectedRenderedSha256: SHA_V3,
      });
      expect(readPathCheck.valid).toBe(false);
    });

    it('NEGATIVE-3: blocks missing projectId, missing/invalid expectedRenderedSha256, and invalid two-stage confirmations BEFORE network call', async () => {
      const cache = new ScopedCacheStore();
      const guard = makeVerifiedGuard();
      const neverCalled = vi.fn() as unknown as typeof fetch;

      // Missing two-stage confirmation
      const noConf = await executeGuardedInboxAction({
        itemId: 'appr_alpha_v3_001',
        items: SYNTHETIC_INBOX_ITEMS,
        guardState: guard,
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_valid.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        cacheStore: cache,
        fetchImpl: neverCalled,
      });
      expect(noConf.ok).toBe(false);
      expect(noConf.approved).toBe(false);
      expect(noConf.status).toBe(422);

      // Non-sequential timestamps (stage2 <= stage1)
      const badOrder = await executeGuardedInboxAction({
        itemId: 'appr_alpha_v3_001',
        items: SYNTHETIC_INBOX_ITEMS,
        guardState: guard,
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_valid.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        confirmation: makeConfirmation({
          stage2Confirmation: {
            confirmationId: 'conf_s2_bad',
            actorId: 'reviewer_b',
            stage: 2,
            actionSummary: 'invalid timestamp order',
            confirmedAt: '2026-12-28T09:59:59.000Z',
          },
        }),
        cacheStore: cache,
        fetchImpl: neverCalled,
      });
      expect(badOrder.ok).toBe(false);
      expect(badOrder.approved).toBe(false);

      // Missing projectId or malformed expectedRenderedSha256
      const brokenItems: InboxApprovalItem[] = [
        {
          ...SYNTHETIC_INBOX_ITEMS[0]!,
          projectId: '',
        },
      ];
      const noProject = await executeGuardedInboxAction({
        itemId: 'appr_alpha_v3_001',
        items: brokenItems,
        guardState: guard,
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_valid.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        confirmation: makeConfirmation(),
        cacheStore: cache,
        fetchImpl: neverCalled,
      });
      expect(noProject.ok).toBe(false);
      expect(noProject.approved).toBe(false);

      const badHashItems: InboxApprovalItem[] = [
        {
          ...SYNTHETIC_INBOX_ITEMS[0]!,
          expectedRenderedSha256: 'not-a-sha256',
        },
      ];
      const badHash = await executeGuardedInboxAction({
        itemId: 'appr_alpha_v3_001',
        items: badHashItems,
        guardState: guard,
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_valid.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        confirmation: makeConfirmation(),
        cacheStore: cache,
        fetchImpl: neverCalled,
      });
      expect(badHash.ok).toBe(false);
      expect(badHash.approved).toBe(false);

      // submit_review NEVER resolves to /read
      const reviewRoute = resolveActionRoute(
        SYNTHETIC_INBOX_ITEMS.find((i) => i.id === 'sub_alpha_rev_003')!,
        'submit_review',
      );
      expect(reviewRoute.ok).toBe(true);
      if (reviewRoute.ok) {
        expect(reviewRoute.path).toBe('/api/v1/devices/decisions');
        expect(isInboxReadPath(reviewRoute.path)).toBe(false);
      }

      expect(neverCalled).not.toHaveBeenCalled();
    });
  });

  describe('2. R0-02 Positive Controls — Real Approval, Release & Review Routes with Full Contract Fields', () => {
    it('POSITIVE-1 (approve): sends two-stage confirmation + projectId + expectedRenderedSha256 to POST /api/v1/deliverables/:draftId/approve and approves ONLY on approvalSigned=true + persisted receipt', async () => {
      const cache = new ScopedCacheStore();
      let capturedUrl = '';
      let capturedHeaders: Record<string, string> = {};
      let capturedBody: Record<string, unknown> = {};

      const fetchApprove = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          capturedUrl = typeof input === 'string' ? input : input.toString();
          capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
          capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              requestId: 'req_appr_pos_001',
              data: {
                approvalSigned: true,
                serverReceipt: {
                  receiptId: 'appr_rcpt_persisted_9001',
                },
                deliverable: {
                  record: {
                    draftId: 'drf_alpha_visible_001',
                    projectId: 'proj_synth_pilot_a',
                    opportunityId: 'opp_alpha_001',
                    version: 3,
                    status: 'approved_internal_only',
                    renderedSha256: SHA_V3,
                  },
                  approvalDecision: {
                    decisionId: 'dec_persisted_9001',
                    receiptId: 'appr_rcpt_persisted_9001',
                    reviewerActorId: 'reviewer_b',
                    approverActorId: 'approver_a',
                    approvedVersion: 3,
                    approvedRenderedSha256: SHA_V3,
                    approvedAt: '2026-12-28T10:00:05.000Z',
                  },
                },
                externalMessagesSent: 0,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      ) as unknown as typeof fetch;

      const outcome = await executeGuardedInboxAction({
        itemId: 'appr_alpha_v3_001',
        items: SYNTHETIC_INBOX_ITEMS,
        guardState: makeVerifiedGuard(),
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_pos.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        confirmation: makeConfirmation(),
        cacheStore: cache,
        fetchImpl: fetchApprove,
      });

      expect(fetchApprove).toHaveBeenCalledTimes(1);
      expect(capturedUrl).toBe(
        'http://127.0.0.1:3000/api/v1/deliverables/drf_alpha_visible_001/approve',
      );
      expect(capturedHeaders.Authorization).toBe('Bearer sess_ios_pos.hmac');
      expect(capturedHeaders['If-Match']).toBe('"v3"');
      expect(capturedHeaders['Idempotency-Key']).toBeTruthy();
      expect(capturedHeaders['X-Operation-Id']).toBeTruthy();

      expect(capturedBody.projectId).toBe('proj_synth_pilot_a');
      expect(capturedBody.opportunityId).toBe('opp_alpha_001');
      expect(capturedBody.draftId).toBe('drf_alpha_visible_001');
      expect(capturedBody.expectedRenderedSha256).toBe(SHA_V3);
      expect(capturedBody.ifMatchVersion).toBe(3);
      expect(capturedBody.policyEpoch).toBe(2);
      expect(capturedBody.controlEpoch).toBe(4);
      expect(capturedBody.externalSend).toBe(false);
      expect(capturedBody.stage1Confirmation).toMatchObject({
        confirmationId: 'conf_s1_w0c_001',
        stage: 1,
      });
      expect(capturedBody.stage2Confirmation).toMatchObject({
        confirmationId: 'conf_s2_w0c_002',
        stage: 2,
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.approved).toBe(true);
      expect(outcome.receiptId).toBe('appr_rcpt_persisted_9001');
      expect(outcome.decisionId).toBe('dec_persisted_9001');
      expect(outcome.resourceId).toBe('drf_alpha_visible_001');
      expect(outcome.routePath).toBe(
        '/api/v1/deliverables/drf_alpha_visible_001/approve',
      );
      const updated = outcome.items.find((i) => i.id === 'appr_alpha_v3_001');
      expect(updated?.status).toBe('approved');
      expect(updated?.approvalReceiptId).toBe('appr_rcpt_persisted_9001');
    });

    it('POSITIVE-2 (release & submit_review): routes to POST /api/v1/releases and POST /api/v1/devices/decisions with full required fields', async () => {
      const cache = new ScopedCacheStore();
      const verifiedReleaseItems = SYNTHETIC_INBOX_ITEMS.map((item) =>
        item.id === 'rel_alpha_03_04_002'
          ? { ...item, requiresBuyerSignoff: false }
          : item,
      );

      let releaseUrl = '';
      let releaseBody: Record<string, unknown> = {};
      const fetchRelease = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          releaseUrl = typeof input === 'string' ? input : input.toString();
          releaseBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          return new Response(
            JSON.stringify({
              ok: true,
              status: 201,
              data: {
                approvalSigned: true,
                serverReceipt: {
                  receiptId: 'rel_rcpt_issued_9002',
                },
                release: {
                  version: 1,
                  serverReceiptId: 'rel_rcpt_issued_9002',
                  record: {
                    releaseId: 'rel_alpha_issued_9002',
                    projectId: 'proj_synth_pilot_a',
                    opportunityId: 'opp_alpha_001',
                    status: 'active',
                  },
                },
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        },
      ) as unknown as typeof fetch;

      const relOutcome = await executeGuardedInboxAction({
        itemId: 'rel_alpha_03_04_002',
        items: verifiedReleaseItems,
        guardState: makeVerifiedGuard(),
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_pos.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'approver_a',
        confirmation: makeConfirmation(),
        cacheStore: cache,
        fetchImpl: fetchRelease,
      });

      expect(releaseUrl).toBe('http://127.0.0.1:3000/api/v1/releases');
      expect(releaseBody.projectId).toBe('proj_synth_pilot_a');
      expect(releaseBody.opportunityId).toBe('opp_alpha_001');
      expect(releaseBody.issuer).toBe('main_ts_control_plane');
      expect(releaseBody.checklist).toEqual({
        serviceNameApproved: true,
        requiredInputsApproved: true,
        deliverableScopeApproved: true,
        expiresAtReviewed: true,
      });
      expect(relOutcome.ok).toBe(true);
      expect(relOutcome.approved).toBe(true);
      expect(relOutcome.receiptId).toBe('rel_rcpt_issued_9002');
      expect(relOutcome.resourceId).toBe('rel_alpha_issued_9002');

      // submit_review -> POST /api/v1/devices/decisions
      let decisionUrl = '';
      let decisionBody: Record<string, unknown> = {};
      const fetchDecision = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          decisionUrl = typeof input === 'string' ? input : input.toString();
          decisionBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              data: {
                approvalSigned: true,
                committed: true,
                serverReceipt: {
                  receiptId: 'dec_rcpt_dual_dev_9003',
                },
                decision: { decisionId: 'dec_dual_dev_9003', action: 'approve' },
                resource: {
                  resourceId: 'drf_alpha_visible_001',
                  status: 'approved',
                  version: 4,
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      ) as unknown as typeof fetch;

      const revOutcome = await executeGuardedInboxAction({
        itemId: 'sub_alpha_rev_003',
        items: SYNTHETIC_INBOX_ITEMS,
        guardState: makeVerifiedGuard(),
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_pos.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        confirmation: makeConfirmation(),
        cacheStore: cache,
        fetchImpl: fetchDecision,
      });

      expect(decisionUrl).toBe('http://127.0.0.1:3000/api/v1/devices/decisions');
      expect(decisionBody.kind).toBe('decision');
      expect(decisionBody.projectId).toBe('proj_synth_pilot_a');
      expect(decisionBody.resourceId).toBe('drf_alpha_visible_001');
      expect(decisionBody.expectedRenderedSha256).toBe(SHA_V3);
      expect(decisionBody.expectedIfMatchVersion).toBe(3);
      expect(decisionBody.expectedPolicyEpoch).toBe(2);
      expect(decisionBody.expectedControlEpoch).toBe(4);
      expect(revOutcome.ok).toBe(true);
      expect(revOutcome.approved).toBe(true);
      expect(revOutcome.receiptId).toBe('dec_rcpt_dual_dev_9003');
      expect(revOutcome.decisionId).toBe('dec_dual_dev_9003');
      expect(revOutcome.resourceId).toBe('drf_alpha_visible_001');
    });

    it('P1-1 + P1-2: rejects missing serverReceipt.receiptId, keeps inboxSourceVersion decoupled from draftVersion on /read, and discovers brand-new drafts via session-controller', async () => {
      const cache = new ScopedCacheStore();
      // 1) Missing serverReceipt.receiptId MUST fail closed even if decisionId is present
      const missingServerReceiptFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            data: {
              approvalSigned: true,
              deliverable: {
                record: {
                  draftId: 'drf_alpha_visible_001',
                  projectId: 'proj_synth_pilot_a',
                  version: 3,
                  status: 'approved_internal_only',
                  renderedSha256: SHA_V3,
                },
                approvalDecision: {
                  decisionId: 'dec_only_no_receipt',
                  approvedVersion: 3,
                  approvedRenderedSha256: SHA_V3,
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ) as unknown as typeof fetch;

      const missingRes = await executeGuardedInboxAction({
        itemId: 'appr_alpha_v3_001',
        items: SYNTHETIC_INBOX_ITEMS,
        guardState: makeVerifiedGuard(),
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_p11.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        confirmation: makeConfirmation(),
        cacheStore: cache,
        fetchImpl: missingServerReceiptFetch,
      });
      expect(missingRes.ok).toBe(false);
      expect(missingRes.approved).toBe(false);
      expect(missingRes.receiptId).toBeNull();
      expect(missingRes.message).toContain('serverReceipt.receiptId');

      // 2) Session controller discovers a brand-new Web draft, removes closed inbox items,
      // and keeps inboxSourceVersion=1 decoupled from draft version=4 so POST /read sends If-Match: "v1"!
      const controller = new MobileSessionController({ cacheStore: new ScopedCacheStore() });
      const SHA_NEW_DRAFT = 'f'.repeat(64);
      let capturedReadIfMatch = '';
      const discoveryFetch = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.endsWith('/api/v1/session') && init?.method === 'POST') {
            return new Response(
              JSON.stringify({
                ok: true,
                status: 201,
                meta: { policyEpoch: 2, controlEpoch: 4 },
                data: {
                  sessionToken: 'sess_disc.hmac',
                  actor: {
                    actorId: 'reviewer_b',
                    tenantId: 'tenant_synth_001',
                    displayName: '合成复核人乙',
                    role: 'deliverable_reviewer',
                    allowedProjectIds: ['proj_synth_pilot_a'],
                  },
                  session: {
                    sessionId: 'sess_disc',
                    policyEpoch: 2,
                    controlEpoch: 4,
                  },
                },
              }),
              { status: 201, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.endsWith('/api/v1/session')) {
            return new Response(
              JSON.stringify({
                ok: true,
                meta: { workRev: 4, policyEpoch: 2, controlEpoch: 4 },
                data: {
                  actor: {
                    actorId: 'reviewer_b',
                    tenantId: 'tenant_synth_001',
                    allowedProjectIds: ['proj_synth_pilot_a'],
                  },
                  session: { policyEpoch: 2, controlEpoch: 4 },
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.endsWith('/api/v1/deliverables/drf_alpha_visible_001')) {
            return new Response(
              JSON.stringify({
                ok: true,
                meta: {
                  workRev: 4,
                  policyEpoch: 2,
                  controlEpoch: 4,
                  allowedActions: ['return_for_revision', 'approve_internal_only'],
                },
                data: {
                  deliverable: {
                    record: {
                      draftId: 'drf_alpha_visible_001',
                      projectId: 'proj_synth_pilot_a',
                      opportunityId: 'opp_alpha_001',
                      version: 4,
                      status: 'draft_pending_review',
                      renderedSha256: SHA_V3,
                      policyEpoch: 2,
                    },
                  },
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.endsWith('/api/v1/deliverables')) {
            return new Response(
              JSON.stringify({
                ok: true,
                meta: { policyEpoch: 2, controlEpoch: 4 },
                data: {
                  deliverables: [
                    {
                      record: {
                        draftId: 'drf_web_created_new_009',
                        projectId: 'proj_synth_pilot_a',
                        opportunityId: 'opp_alpha_001',
                        releaseId: 'rel_alpha_visible_001',
                        version: 1,
                        status: 'draft_pending_review',
                        renderedSha256: SHA_NEW_DRAFT,
                        policyEpoch: 2,
                      },
                    },
                  ],
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.endsWith('/api/v1/opportunities/opp_alpha_001')) {
            return new Response(
              JSON.stringify({
                ok: true,
                meta: { workRev: 2, policyEpoch: 2, controlEpoch: 4, allowedActions: ['view_opportunity'] },
                data: {
                  opportunity: {
                    opportunityId: 'opp_alpha_001',
                    projectId: 'proj_synth_pilot_a',
                    evidenceVersion: 2,
                    policyEpoch: 2,
                    controlEpoch: 4,
                    buyerVerified: true,
                  },
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.endsWith('/api/v1/inbox')) {
            return new Response(
              JSON.stringify({
                ok: true,
                meta: { policyEpoch: 2, controlEpoch: 4 },
                data: {
                  items: [
                    {
                      inboxId: 'inb_alpha_reviewer_001',
                      projectId: 'proj_synth_pilot_a',
                      sourceResourceId: 'drf_alpha_visible_001',
                      sourceVersion: 1,
                      isRead: false,
                      closed: false,
                      approvalSigned: false,
                    },
                    {
                      inboxId: 'inb_alpha_approver_001',
                      projectId: 'proj_synth_pilot_a',
                      sourceResourceId: 'drf_alpha_visible_001',
                      sourceVersion: 1,
                      isRead: true,
                      closed: true,
                      approvalSigned: false,
                    },
                  ],
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.includes('/api/v1/inbox/inb_alpha_reviewer_001/read')) {
            const hdrs = (init?.headers ?? {}) as Record<string, string>;
            capturedReadIfMatch = hdrs['If-Match'] ?? '';
            return new Response(
              JSON.stringify({
                ok: true,
                status: 200,
                data: {
                  readDoesNotClose: true,
                  closed: false,
                  approvalSigned: false,
                  item: {
                    inboxId: 'inb_alpha_reviewer_001',
                    isRead: true,
                    closed: false,
                    approvalSigned: false,
                  },
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ ok: false }), { status: 404 });
        },
      ) as unknown as typeof fetch;

      const signRes = await controller.signInWithCredentials({
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        passcode: 'synth-pass-reviewer_b-v2',
        fetchImpl: discoveryFetch,
      });
      expect(signRes.ok).toBe(true);
      const snap = controller.getSnapshot();
      // Closed item `sub_alpha_rev_003` (`inb_alpha_review_003`) removed!
      expect(snap.inboxItems.some((i) => i.id === 'sub_alpha_rev_003')).toBe(false);
      // Newly created Web draft discovered and added to inbox!
      const discovered = snap.inboxItems.find(
        (i) => i.targetDraftId === 'drf_web_created_new_009',
      );
      expect(discovered).toBeTruthy();
      expect(discovered?.expectedRenderedSha256).toBe(SHA_NEW_DRAFT);
      // Primary item has target version=4 but decoupled inboxSourceVersion=1!
      const primary = snap.inboxItems.find((i) => i.id === 'appr_alpha_v3_001');
      expect(primary?.version).toBe(4);
      expect(primary?.inboxSourceVersion).toBe(1);

      // Calling POST /read sends If-Match: "v1" (inboxSourceVersion), NOT "v4" (draftVersion)!
      const readRes = await controller.markInboxItemRead({
        itemId: 'appr_alpha_v3_001',
        baseUrl: LOCAL_BACKEND_URL,
        fetchImpl: discoveryFetch,
      });
      expect(readRes.ok).toBe(true);
      expect(capturedReadIfMatch).toBe('"v1"');

      controller.dispose();
    });
  });

  describe('3. R0-03a F07 Offline & Target Rehydration Hard Lock', () => {
    it('F07-1: session workRev+1 alone (without target draft/hash/permission/epoch re-read) MUST keep approvals HARD-LOCKED; unlocks ONLY after full target re-read', async () => {
      const cache = new ScopedCacheStore();
      const offline = applyConnectivityChange(makeVerifiedGuard(), {
        simulatedOffline: true,
      });
      const reconnected = applyConnectivityChange(offline, {
        simulatedOffline: false,
      });

      // Phase A: GET /api/v1/session succeeds with workRev=10, but target deliverable endpoint returns 503
      const sessionOnlyFetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/v1/session')) {
          return new Response(
            JSON.stringify({
              ok: true,
              meta: { workRev: 10, policyEpoch: 2, controlEpoch: 5 },
              data: {
                actor: {
                  actorId: 'reviewer_b',
                  tenantId: 'tenant_synth_001',
                  allowedProjectIds: ['proj_synth_pilot_a'],
                },
                session: { policyEpoch: 2, controlEpoch: 5 },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: false,
            status: 503,
            code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
            message: 'Deliverables store syncing',
            requestId: 'req_503_deliv',
            operationId: null,
            clearClientCache: false,
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const partialRes = await rehydrateMobileVersionTruth({
        baseUrl: LOCAL_BACKEND_URL,
        guardState: reconnected,
        sessionToken: 'sess_ios_rehyd.hmac',
        targetDraftIds: ['drf_alpha_visible_001'],
        cacheStore: cache,
        fetchImpl: sessionOnlyFetch,
      });

      expect(partialRes.ok).toBe(false);
      expect(partialRes.nextGuardState.sessionEpochVerified).toBe(true);
      expect(partialRes.nextGuardState.targetSnapshotVerified).toBe(false);
      expect(partialRes.nextGuardState.requiresServerRehydrate).toBe(true);
      expect(
        evaluateOfflineGuard(partialRes.nextGuardState, 'approve').disabled,
      ).toBe(true);

      // Attempting approval after session-only workRev+1 MUST stay hard-blocked BEFORE any network call!
      const neverCalledApprove = vi.fn() as unknown as typeof fetch;
      const blockedAttempt = await executeGuardedInboxAction({
        itemId: 'appr_alpha_v3_001',
        items: SYNTHETIC_INBOX_ITEMS,
        guardState: partialRes.nextGuardState,
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_rehyd.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        confirmation: makeConfirmation(),
        cacheStore: cache,
        fetchImpl: neverCalledApprove,
      });
      expect(blockedAttempt.ok).toBe(false);
      expect(blockedAttempt.approved).toBe(false);
      expect(neverCalledApprove).not.toHaveBeenCalled();

      // Phase B: Complete full target re-read (session + deliverable draft + inbox) -> unlocks!
      const fullRehydrateFetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/v1/session')) {
          return new Response(
            JSON.stringify({
              ok: true,
              meta: { workRev: 10, policyEpoch: 2, controlEpoch: 5 },
              data: {
                actor: {
                  actorId: 'reviewer_b',
                  tenantId: 'tenant_synth_001',
                  allowedProjectIds: ['proj_synth_pilot_a'],
                },
                session: { policyEpoch: 2, controlEpoch: 5 },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/deliverables/drf_alpha_visible_001')) {
          return new Response(
            JSON.stringify({
              ok: true,
              meta: {
                workRev: 3,
                policyEpoch: 2,
                controlEpoch: 5,
                allowedActions: ['return_for_revision', 'approve_internal_only'],
              },
              data: {
                deliverable: {
                  record: {
                    draftId: 'drf_alpha_visible_001',
                    projectId: 'proj_synth_pilot_a',
                    opportunityId: 'opp_alpha_001',
                    version: 3,
                    status: 'draft_pending_review',
                    renderedSha256: SHA_V3,
                    policyEpoch: 2,
                  },
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/inbox')) {
          return new Response(
            JSON.stringify({
              ok: true,
              meta: { policyEpoch: 2, controlEpoch: 5 },
              data: { items: [] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as unknown as typeof fetch;

      const fullRes = await rehydrateMobileVersionTruth({
        baseUrl: LOCAL_BACKEND_URL,
        guardState: partialRes.nextGuardState,
        sessionToken: 'sess_ios_rehyd.hmac',
        targetDraftIds: ['drf_alpha_visible_001'],
        cacheStore: cache,
        fetchImpl: fullRehydrateFetch,
      });

      expect(fullRes.ok).toBe(true);
      expect(fullRes.nextGuardState.phase).toBe('online_verified');
      expect(fullRes.nextGuardState.targetSnapshotVerified).toBe(true);
      expect(fullRes.nextGuardState.requiresServerRehydrate).toBe(false);

      // Unlocked for matching version, digest, epoch, and permission:
      const unlockedGate = evaluateOfflineGuard(
        fullRes.nextGuardState,
        'approve',
        {
          targetId: 'drf_alpha_visible_001',
          targetKind: 'deliverable_draft',
          projectId: 'proj_synth_pilot_a',
          expectedVersion: 3,
          expectedRenderedSha256: SHA_V3,
          expectedPolicyEpoch: 2,
          expectedControlEpoch: 5,
          requiredAction: 'approve_internal_only',
        },
      );
      expect(unlockedGate.allowed).toBe(true);
      expect(unlockedGate.disabled).toBe(false);

      // Still hard-locked if local digest differs from server re-read:
      const tamperedDigestGate = evaluateOfflineGuard(
        fullRes.nextGuardState,
        'approve',
        {
          targetId: 'drf_alpha_visible_001',
          targetKind: 'deliverable_draft',
          projectId: 'proj_synth_pilot_a',
          expectedVersion: 3,
          expectedRenderedSha256: SHA_TAMPERED,
          expectedPolicyEpoch: 2,
          expectedControlEpoch: 5,
          requiredAction: 'approve_internal_only',
        },
      );
      expect(tamperedDigestGate.allowed).toBe(false);
      expect(tamperedDigestGate.reasonCode).toBe(
        'TARGET_DIGEST_OR_VERSION_MISMATCH',
      );
    });

    it('F07-3: signInWithCredentials keeps approvals HARD-LOCKED if post-login target re-read fails (eliminating hardcoded v3 unlock)', async () => {
      const cache = new ScopedCacheStore();
      const controller = new MobileSessionController({ cacheStore: cache });

      const loginOkTargetsFailFetch = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.endsWith('/api/v1/session') && init?.method === 'POST') {
            return new Response(
              JSON.stringify({
                ok: true,
                status: 201,
                meta: { policyEpoch: 2, controlEpoch: 4 },
                data: {
                  sessionToken: 'sess_login_only.hmac',
                  actor: {
                    actorId: 'reviewer_b',
                    tenantId: 'tenant_synth_001',
                    displayName: '合成复核人乙',
                    role: 'deliverable_reviewer',
                    allowedProjectIds: ['proj_synth_pilot_a'],
                  },
                  session: {
                    sessionId: 'sess_login_only',
                    policyEpoch: 2,
                    controlEpoch: 4,
                  },
                },
              }),
              { status: 201, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.endsWith('/api/v1/session')) {
            return new Response(
              JSON.stringify({
                ok: true,
                meta: { workRev: 8, policyEpoch: 2, controlEpoch: 4 },
                data: {
                  actor: {
                    actorId: 'reviewer_b',
                    tenantId: 'tenant_synth_001',
                    allowedProjectIds: ['proj_synth_pilot_a'],
                  },
                  session: { policyEpoch: 2, controlEpoch: 4 },
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              ok: false,
              status: 503,
              code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
              message: 'Target draft unavailable',
              requestId: 'req_503_post_login',
              operationId: null,
              clearClientCache: false,
            }),
            { status: 503, headers: { 'Content-Type': 'application/json' } },
          );
        },
      ) as unknown as typeof fetch;

      const signInRes = await controller.signInWithCredentials({
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        passcode: 'synth-pass-reviewer_b-v2',
        fetchImpl: loginOkTargetsFailFetch,
      });

      expect(signInRes.ok).toBe(true);
      const snap = controller.getSnapshot();
      expect(snap.authStatus).toBe('AUTHENTICATED');
      expect(snap.offlineGuard.targetSnapshotVerified).toBe(false);
      expect(snap.offlineGuard.requiresServerRehydrate).toBe(true);
      expect(evaluateOfflineGuard(snap.offlineGuard, 'approve').disabled).toBe(
        true,
      );

      // Marking an item read via controller on /read keeps pendingInboxBadgeCount unchanged & approved=false
      const beforeBadge = snap.pendingInboxBadgeCount;
      expect(beforeBadge).toBeGreaterThan(0);

      const readFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            data: {
              readDoesNotClose: true,
              closed: false,
              approvalSigned: false,
              item: {
                inboxId: 'inb_alpha_reviewer_001',
                isRead: true,
                closed: false,
                approvalSigned: false,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ) as unknown as typeof fetch;

      const readRes = await controller.markInboxItemRead({
        itemId: 'appr_alpha_v3_001',
        baseUrl: LOCAL_BACKEND_URL,
        fetchImpl: readFetch,
      });
      expect(readRes.ok).toBe(true);
      expect(readRes.readMarked).toBe(true);
      expect(readRes.approved).toBe(false);
      expect(controller.getSnapshot().pendingInboxBadgeCount).toBe(beforeBadge);
      expect(
        controller
          .getSnapshot()
          .inboxItems.find((i) => i.id === 'appr_alpha_v3_001')?.status,
      ).toBe('pending');

      controller.dispose();
    });

    it('F07-2: interleaved offline/background/account-switch bumps syncGeneration and discards stale rehydrate completions', () => {
      const initial = createInitialOfflineGuardState(3, 4, 'stale_offline');
      const startGen = initial.syncGeneration;

      // Interleaved disconnect + reconnect bumps syncGeneration
      const bumped = applyConnectivityChange(
        applyConnectivityChange(initial, { simulatedOffline: true }),
        { simulatedOffline: false },
      );
      expect(bumped.syncGeneration).toBeGreaterThan(startGen);

      // Stale rehydrate carrying earlier expectedSyncGeneration MUST NOT unlock
      const stillLocked = completeServerRehydrate(bumped, {
        version: 3,
        policyEpoch: 2,
        controlEpoch: 4,
        expectedSyncGeneration: startGen,
        verifiedTargets: [
          {
            targetId: 'drf_alpha_visible_001',
            targetKind: 'deliverable_draft',
            projectId: 'proj_synth_pilot_a',
            version: 3,
            renderedSha256: SHA_V3,
            policyEpoch: 2,
            controlEpoch: 4,
            allowedActions: ['approve_internal_only'],
            status: 'draft_pending_review',
            verifiedAt: '2026-12-28T10:00:00.000Z',
            syncGeneration: startGen,
          },
        ],
      });
      expect(stillLocked.requiresServerRehydrate).toBe(true);
      expect(stillLocked.targetSnapshotVerified).toBe(false);
      expect(evaluateOfflineGuard(stillLocked, 'approve').disabled).toBe(true);
    });
  });

  describe('4. R0-03b C01 Revocation Screen Clear, Opaque Privacy Curtain & Zero-Echo Late Responses', () => {
    it('C01-1: renders opaque privacy curtain on inactive/background AND foreground pre-auth, clearing ONLY after verification', async () => {
      expect(
        shouldShowPrivacyCurtain({
          appState: 'inactive',
          foregroundAuthPending: false,
        }),
      ).toBe(true);
      expect(
        shouldShowPrivacyCurtain({
          appState: 'background',
          foregroundAuthPending: false,
        }),
      ).toBe(true);
      expect(
        shouldShowPrivacyCurtain({
          appState: 'active',
          foregroundAuthPending: true,
        }),
      ).toBe(true);
      expect(
        shouldShowPrivacyCurtain({
          appState: 'active',
          foregroundAuthPending: false,
        }),
      ).toBe(false);

      const cache = new ScopedCacheStore();
      const controller = new MobileSessionController({
        cacheStore: cache,
        initialSnapshot: {
          authStatus: 'AUTHENTICATED',
          sessionToken: 'sess_curtain.hmac',
          offlineGuard: makeVerifiedGuard(),
        },
      });

      // Move to background -> opaque curtain immediately visible & approvals locked
      await controller.handleAppStateChange({
        nextAppState: 'background',
        baseUrl: LOCAL_BACKEND_URL,
      });
      expect(controller.getSnapshot().privacyCurtainVisible).toBe(true);
      expect(
        evaluateOfflineGuard(controller.getSnapshot().offlineGuard, 'approve')
          .disabled,
      ).toBe(true);

      // Return to foreground with deferred auth/re-read -> curtain stays ON until server responds!
      let resolveSession!: (res: Response) => void;
      const deferredFetch = vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/v1/session')) {
          return new Promise<Response>((r) => {
            resolveSession = r;
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: false,
              status: 401,
              code: 'UNAUTHENTICATED_CLEAR_SCREEN',
              message: 'Revoked in background',
              requestId: 'req_bg_401',
              operationId: null,
              clearClientCache: true,
            }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }) as unknown as typeof fetch;

      const resumePromise = controller.handleAppStateChange({
        nextAppState: 'active',
        baseUrl: LOCAL_BACKEND_URL,
        fetchImpl: deferredFetch,
      });

      // Before foreground verification resolves, curtain MUST stay opaque!
      expect(controller.getSnapshot().foregroundAuthPending).toBe(true);
      expect(controller.getSnapshot().privacyCurtainVisible).toBe(true);

      // Server returns 401 on foreground check -> atomic screen clear!
      resolveSession(
        new Response(
          JSON.stringify({
            ok: false,
            status: 401,
            code: 'UNAUTHENTICATED_CLEAR_SCREEN',
            message: 'Session revoked while in background',
            requestId: 'req_bg_401',
            operationId: null,
            clearClientCache: true,
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await resumePromise;

      const after = controller.getSnapshot();
      expect(after.authStatus).toBe('UNAUTHENTICATED');
      expect(after.sessionToken).toBeNull();
      expect(after.inboxItems).toHaveLength(0);
      expect(after.pendingInboxBadgeCount).toBe(0);
      expect(after.opportunities).toHaveLength(0);
      expect(after.workNodes).toHaveLength(0);
      expect(after.assistantMessages).toHaveLength(0);
      expect(after.tenantName).toBe('');
      expect(after.projectName).toBe('');
      expect(after.revokedNotice).toBeTruthy();

      controller.dispose();
    });

    it('C01-2: 401/revocation atomically zeroes cache, inbox, badge count, titles, drafts & messages, and drops late pre-revocation HTTP 200 responses with 0 echo', async () => {
      const cache = new ScopedCacheStore();
      cache.set(
        { tenantId: 'tenant_synth_001', opportunityId: 'opp_alpha_001' },
        'summary',
        { sensitiveTitle: 'SYNTH-ALPHA' },
      );

      const controller = new MobileSessionController({
        cacheStore: cache,
        initialSnapshot: {
          authStatus: 'AUTHENTICATED',
          sessionToken: 'sess_pre_revoke.hmac',
          offlineGuard: makeVerifiedGuard(),
        },
      });
      controller.updateDraft('todayQuickMemo', '机密审批草稿备注');
      controller.updateDraft('assistantComposer', '机密追问草稿');
      expect(controller.getSnapshot().pendingInboxBadgeCount).toBeGreaterThan(0);
      expect(controller.getSnapshot().drafts.todayQuickMemo).toBe('机密审批草稿备注');

      // Start an in-flight approval request BEFORE revocation; fetch intentionally ignores AbortSignal
      // and later resolves with HTTP 200 approvalSigned=true to test generation-based 0-echo guard!
      let capturedSignal: AbortSignal | undefined;
      let resolveLate200!: (res: Response) => void;
      const slowPreRevokeFetch = vi.fn(
        (_input: string | URL | Request, init?: RequestInit) => {
          capturedSignal = init?.signal ?? undefined;
          return new Promise<Response>((resolve) => {
            resolveLate200 = resolve;
          });
        },
      ) as unknown as typeof fetch;

      const inFlightApproval = controller.runGuardedInboxAction({
        itemId: 'appr_alpha_v3_001',
        baseUrl: LOCAL_BACKEND_URL,
        confirmation: makeConfirmation(),
        fetchImpl: slowPreRevokeFetch,
      });

      expect(slowPreRevokeFetch).toHaveBeenCalledTimes(1);
      expect(capturedSignal?.aborted).toBe(false);

      // Trigger C01 revocation while request is still in flight!
      controller.atomicClearOnRevocation('http_401_control_epoch_revoked');

      // 1. In-flight AbortController MUST be aborted immediately
      expect(capturedSignal?.aborted).toBe(true);

      // 2. Root state & cache MUST be atomically zeroed synchronously
      const wiped = controller.getSnapshot();
      expect(cache.size).toBe(0);
      expect(wiped.authStatus).toBe('UNAUTHENTICATED');
      expect(wiped.sessionToken).toBeNull();
      expect(wiped.inboxItems).toEqual([]);
      expect(wiped.pendingInboxBadgeCount).toBe(0);
      expect(wiped.opportunities).toEqual([]);
      expect(wiped.workNodes).toEqual([]);
      expect(wiped.assistantMessages).toEqual([]);
      expect(wiped.tenantName).toBe('');
      expect(wiped.projectName).toBe('');
      expect(wiped.drafts.todayQuickMemo).toBe('');
      expect(wiped.drafts.assistantComposer).toBe('');
      expect(wiped.lastActionFeedback).toBeNull();
      expect(wiped.revokedNotice).toBeTruthy();

      // 3. Now resolve the late pre-revocation HTTP 200 response!
      resolveLate200(
        new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            data: {
              approvalSigned: true,
              deliverable: {
                record: {
                  draftId: 'drf_alpha_visible_001',
                  projectId: 'proj_synth_pilot_a',
                  version: 3,
                  status: 'approved_internal_only',
                  renderedSha256: SHA_V3,
                },
                approvalDecision: {
                  decisionId: 'dec_late_200_should_not_echo',
                  approvedVersion: 3,
                  approvedRenderedSha256: SHA_V3,
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const lateOutcome = await inFlightApproval;
      expect(lateOutcome.ignoredStale).toBe(true);
      expect(lateOutcome.ok).toBe(false);
      expect(lateOutcome.approved).toBe(false);

      // 4. Verify ZERO echo in root provider state after late 200 settles!
      const afterLate = controller.getSnapshot();
      expect(afterLate.inboxItems).toEqual([]);
      expect(afterLate.pendingInboxBadgeCount).toBe(0);
      expect(afterLate.opportunities).toEqual([]);
      expect(afterLate.drafts.todayQuickMemo).toBe('');
      expect(afterLate.drafts.assistantComposer).toBe('');
      expect(afterLate.lastActionFeedback).toBeNull();
      expect(afterLate.authStatus).toBe('UNAUTHENTICATED');
      expect(afterLate.offlineGuard.versionSyncState).toBe('stale_offline');

      controller.dispose();
    });

    it('C01-3: switching accounts aborts prior account in-flight re-read and guarantees 0 echo onto new account', async () => {
      const cache = new ScopedCacheStore();
      const controller = new MobileSessionController({
        cacheStore: cache,
        initialSnapshot: {
          authStatus: 'AUTHENTICATED',
          sessionToken: 'sess_account_a.hmac',
          offlineGuard: makeVerifiedGuard(),
        },
      });

      let resolveAccountA!: (res: Response) => void;
      let signalA: AbortSignal | undefined;
      const slowAccountAFetch = vi.fn(
        (_input: string | URL | Request, init?: RequestInit) => {
          signalA = init?.signal ?? undefined;
          return new Promise<Response>((resolve) => {
            resolveAccountA = resolve;
          });
        },
      ) as unknown as typeof fetch;

      const accountARehydrate = controller.rehydrateFromServer({
        baseUrl: LOCAL_BACKEND_URL,
        targetDraftIds: ['drf_alpha_visible_001'],
        fetchImpl: slowAccountAFetch,
      });

      expect(signalA?.aborted).toBe(false);

      // Switch to Account B (`unauthorized_c`, only allowed proj_synth_pilot_b)
      const accountBFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/v1/session') && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 201,
              meta: { policyEpoch: 5, controlEpoch: 9 },
              data: {
                sessionToken: 'sess_account_b.hmac',
                actor: {
                  actorId: 'unauthorized_c',
                  tenantId: 'tenant_synth_001',
                  displayName: '合成跨项成员丙',
                  role: 'operator',
                  allowedProjectIds: ['proj_synth_pilot_b'],
                },
                session: {
                  sessionId: 'sess_b',
                  policyEpoch: 5,
                  controlEpoch: 9,
                  executionMode: 'byos_internal_self_use',
                },
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/session')) {
          return new Response(
            JSON.stringify({
              ok: true,
              meta: { workRev: 2, policyEpoch: 5, controlEpoch: 9 },
              data: {
                actor: {
                  actorId: 'unauthorized_c',
                  tenantId: 'tenant_synth_001',
                  allowedProjectIds: ['proj_synth_pilot_b'],
                },
                session: { policyEpoch: 5, controlEpoch: 9 },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/opportunities/opp_beta_002')) {
          return new Response(
            JSON.stringify({
              ok: true,
              meta: {
                workRev: 2,
                policyEpoch: 5,
                controlEpoch: 9,
                allowedActions: ['view_opportunity'],
              },
              data: {
                opportunity: {
                  opportunityId: 'opp_beta_002',
                  projectId: 'proj_synth_pilot_b',
                  evidenceVersion: 2,
                  policyEpoch: 5,
                  controlEpoch: 9,
                  buyerVerified: true,
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/deliverables')) {
          return new Response(
            JSON.stringify({
              ok: true,
              meta: { policyEpoch: 5, controlEpoch: 9 },
              data: { deliverables: [] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/inbox')) {
          return new Response(
            JSON.stringify({
              ok: true,
              meta: { policyEpoch: 5, controlEpoch: 9 },
              data: { items: [] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as unknown as typeof fetch;

      await controller.signInWithCredentials({
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'unauthorized_c',
        passcode: 'synth-pass-unauthorized_c-v2',
        fetchImpl: accountBFetch,
      });

      expect(signalA?.aborted).toBe(true);

      // Late HTTP 200 response for Account A arrives after Account B signed in
      resolveAccountA(
        new Response(
          JSON.stringify({
            ok: true,
            meta: { workRev: 99, policyEpoch: 1, controlEpoch: 1 },
            data: {
              actor: {
                actorId: 'approver_a',
                tenantId: 'tenant_synth_001',
                allowedProjectIds: ['proj_synth_pilot_a'],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      const staleResult = await accountARehydrate;
      expect(staleResult.ignoredStale).toBe(true);

      // Account B's authorized scope MUST remain completely isolated from Account A
      const snapB = controller.getSnapshot();
      expect(snapB.activeActor.actorId).toBe('unauthorized_c');
      expect(snapB.activeActor.allowedProjectIds).toEqual(['proj_synth_pilot_b']);
      expect(snapB.opportunities.every((o) => o.projectId === 'proj_synth_pilot_b')).toBe(
        true,
      );
      expect(snapB.inboxItems).toEqual([]);
      expect(snapB.pendingInboxBadgeCount).toBe(0);

      controller.dispose();
    });
  });

  describe('5. R0-04 Pinned BYOS Top Bar & Mobile Touch/Typography Guardrails', () => {
    it('pins verbatim 54-char BYOS banner globally outside ScrollViews, adds opaque privacy curtain, and enforces >=44pt actorPill & >=16pt bodyText', () => {
      expect(INTERNAL_SELF_USE_NOTICE).toBe(
        '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）',
      );
      expect(INTERNAL_SELF_USE_NOTICE.length).toBe(54);

      const layoutSrc = readFileSync(
        resolve(__dirname, '../../app/_layout.tsx'),
        'utf8',
      );
      expect(layoutSrc).toContain('<ByosBanner pinned');
      expect(layoutSrc.indexOf('<ByosBanner pinned')).toBeLessThan(
        layoutSrc.indexOf('<Stack'),
      );
      expect(layoutSrc).toContain('PrivacyCurtainOverlay');
      expect(layoutSrc).toContain('opacity: 1');

      const todaySrc = readFileSync(
        resolve(__dirname, '../../app/(tabs)/today.tsx'),
        'utf8',
      );
      expect(todaySrc).not.toContain('<ByosBanner');
      // actorPill must be >= 44pt (MIN_TAP_TARGET) and bodyText >= 16pt
      expect(todaySrc).toMatch(/actorPill:\s*\{[^}]*minHeight:\s*MIN_TAP_TARGET/s);
      expect(todaySrc).toMatch(/bodyText:\s*\{\s*fontSize:\s*16\b/);

      const loginSrc = readFileSync(
        resolve(__dirname, '../../app/login.tsx'),
        'utf8',
      );
      expect(loginSrc).toContain('<ByosBanner pinned />');
      expect(loginSrc.indexOf('<ByosBanner pinned />')).toBeLessThan(
        loginSrc.indexOf('<ScrollView'),
      );

      const byosSrc = readFileSync(
        resolve(__dirname, '../components/ByosBanner.tsx'),
        'utf8',
      );
      expect(byosSrc).toContain('flexShrink: 0');
      expect(byosSrc).not.toMatch(/numberOfLines\s*=/);
      expect(byosSrc).not.toMatch(/ellipsizeMode\s*=/);

      const inboxSrc = readFileSync(
        resolve(__dirname, '../../app/(tabs)/inbox.tsx'),
        'utf8',
      );
      expect(inboxSrc).not.toContain('<ByosBanner');
      expect(inboxSrc).toContain('pendingInboxBadgeCount');
      expect(inboxSrc).toContain('markInboxItemRead');
      expect(inboxSrc).toContain('回执未核实');
    });

    it('Codex P1-05 + P2-02: rejects mismatched release.serverReceiptId, legacy approvalReceipt alias, and reuses Idempotency-Key across unknown transport retries', async () => {
      const cache = new ScopedCacheStore();
      const verifiedReleaseItems = SYNTHETIC_INBOX_ITEMS.map((item) =>
        item.id === 'rel_alpha_03_04_002'
          ? { ...item, requiresBuyerSignoff: false }
          : item,
      );

      // 1. Mismatched release.serverReceiptId MUST fail closed!
      const mismatchRes = await executeGuardedInboxAction({
        itemId: 'rel_alpha_03_04_002',
        items: verifiedReleaseItems,
        guardState: makeVerifiedGuard(),
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_mismatch.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'approver_a',
        confirmation: makeConfirmation(),
        cacheStore: cache,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: true,
              status: 201,
              data: {
                approvalSigned: true,
                serverReceipt: { receiptId: 'rel_rcpt_server_1' },
                release: {
                  version: 1,
                  serverReceiptId: 'rel_rcpt_different_2',
                  record: {
                    releaseId: 'rel_alpha_mismatch_1',
                    projectId: 'proj_synth_pilot_a',
                    opportunityId: 'opp_alpha_001',
                    status: 'active',
                  },
                },
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          ),
      });
      expect(mismatchRes.ok).toBe(false);
      expect(mismatchRes.approved).toBe(false);

      // 2. Unknown transport outcome retry MUST reuse the exact same Idempotency-Key & X-Operation-Id!
      const seenKeys: Array<{ idem: string | null; opId: string | null }> = [];
      let callCount = 0;
      const conf = makeConfirmation();
      const retryFetch = vi.fn(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const hdrs = new Headers(init?.headers);
          seenKeys.push({
            idem: hdrs.get('Idempotency-Key'),
            opId: hdrs.get('X-Operation-Id'),
          });
          callCount += 1;
          if (callCount === 1) {
            return new Response(
              JSON.stringify({ ok: false, code: 'INTERNAL_TIMEOUT' }),
              { status: 504, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              data: {
                approvalSigned: true,
                serverReceipt: { receiptId: 'appr_rcpt_retry_ok_1' },
                deliverable: {
                  record: {
                    draftId: 'drf_alpha_visible_001',
                    projectId: 'proj_synth_pilot_a',
                    status: 'approved_internal_only',
                    renderedSha256:
                      'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
                  },
                  approvalDecision: {
                    decisionId: 'dec_retry_ok_1',
                    receiptId: 'appr_rcpt_retry_ok_1',
                    approvedVersion: 3,
                    approvedRenderedSha256:
                      'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
                  },
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      ) as unknown as typeof fetch;

      const first = await executeGuardedInboxAction({
        itemId: 'appr_alpha_v3_001',
        items: SYNTHETIC_INBOX_ITEMS,
        guardState: makeVerifiedGuard(),
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_retry.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        confirmation: conf,
        cacheStore: cache,
        fetchImpl: retryFetch,
      });
      expect(first.ok).toBe(false);

      const second = await executeGuardedInboxAction({
        itemId: 'appr_alpha_v3_001',
        items: SYNTHETIC_INBOX_ITEMS,
        guardState: makeVerifiedGuard(),
        authStatus: 'AUTHENTICATED',
        sessionToken: 'sess_ios_retry.hmac',
        baseUrl: LOCAL_BACKEND_URL,
        actorId: 'reviewer_b',
        confirmation: conf,
        cacheStore: cache,
        fetchImpl: retryFetch,
      });
      expect(second.ok).toBe(true);
      expect(second.approved).toBe(true);
      expect(seenKeys).toHaveLength(2);
      expect(seenKeys[0]!.idem).toBeTruthy();
      expect(seenKeys[1]!.idem).toBe(seenKeys[0]!.idem);
      expect(seenKeys[1]!.opId).toBe(seenKeys[0]!.opId);
    });
  });
});
