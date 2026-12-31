import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  beginApprovalStage1,
  clearPendingApprovalIdempotencyKeys,
  completeApprovalStage2,
  isApprovalConfirmationReady,
  requestServerDownloadReceipt,
  submitDeliverableApproval,
  submitIssueReleaseAndGenerateDraft,
  validateApprovalResponsePayload,
  type DeliverableDraftView,
  type DeliverableOpportunityView,
} from '@features/deliverables';

const ROOT_DIR = process.cwd();
const VALID_SHA256 = 'a'.repeat(64);
const OTHER_SHA256 = 'b'.repeat(64);

function makePendingDraft(
  overrides: Partial<DeliverableDraftView> = {},
): DeliverableDraftView {
  return {
    draftId: 'drf_alpha_test_v2',
    projectId: 'proj_synth_pilot_a',
    opportunityId: 'opp_alpha_001',
    releaseId: 'rel_alpha_visible_001',
    artifactId: 'art_alpha_test_v2',
    version: 2,
    evidenceVersion: 1,
    policyEpoch: 1,
    status: 'draft_pending_review',
    title: '合成电商运营核对服务 · 品牌单页（内部审阅 v2）',
    sections: [
      {
        sectionKey: 'service_overview',
        heading: '服务概览',
        bodyMarkdown: '仅依据已放行三字段生成',
      },
    ],
    markdown: '# 合成电商运营核对服务\n\n仅限内部签收',
    renderedSha256: VALID_SHA256,
    returnReason: null,
    requiredChanges: [],
    approverActorId: 'approver_a',
    approverName: '合成负责人甲',
    reviewerName: null,
    sodModeLabel: '默认双人分权复核',
    selfReviewMarker: false,
    updatedAt: '2026-12-28T10:00:00.000Z',
    approvalDecision: null,
    persistedOnServer: true,
    ...overrides,
  };
}

function relativeLuminance(hex: string): number {
  const num = Number.parseInt(hex.replace(/^#/, ''), 16);
  const rgb = [(num >> 16) & 255, (num >> 8) & 255, num & 255].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function makeApprovedServerPayload(
  draft: DeliverableDraftView,
  decisionId = 'dec_srv_99887766',
  receiptId = 'appr_rcpt_srv_99887766',
) {
  return {
    ok: true,
    requestId: 'req_srv_approval_01',
    operationId: 'op_srv_approval_01',
    data: {
      approvalSigned: true,
      serverReceipt: {
        receiptId,
        approvalDecisionId: decisionId,
        controlEpoch: 1,
        issuedAt: '2026-12-28T10:05:00.000Z',
      },
      deliverable: {
        record: {
          draftId: draft.draftId,
          tenantId: 'tenant_synth_001',
          projectId: draft.projectId,
          opportunityId: draft.opportunityId,
          releaseId: draft.releaseId,
          artifactId: draft.artifactId,
          version: draft.version,
          status: 'approved_internal_only',
          title: draft.title,
          sections: draft.sections,
          renderedSha256: draft.renderedSha256,
          evidenceVersion: draft.evidenceVersion,
          policyEpoch: draft.policyEpoch,
          returnReason: null,
          reviewerActorId: 'reviewer_b',
          updatedAt: '2026-12-28T10:05:00.000Z',
        },
        markdown: draft.markdown,
        requiredChanges: [],
        approvalDecision: {
          decisionId,
          receiptId,
          reviewerActorId: 'reviewer_b',
          approverActorId: 'approver_a',
          sodMode: 'two_person',
          selfReviewMarker: false,
          approvedVersion: draft.version,
          approvedRenderedSha256: draft.renderedSha256,
          approvedAt: '2026-12-28T10:05:00.000Z',
        },
      },
      externalMessagesSent: 0,
    },
  };
}

describe('W0-B Anti-Fake-Green Web Approval (R0-01) & Persistent BYOS Banner (R0-04)', () => {
  it('R0-01 static guard: zero Date.now().toString(36) or local rcpt_ forgery in DeliverablesWorkspace.tsx', () => {
    const src = fs.readFileSync(
      path.join(ROOT_DIR, 'features/deliverables/DeliverablesWorkspace.tsx'),
      'utf8',
    );
    expect(src).not.toContain('Date.now().toString(36)');
    expect(src).not.toMatch(/`rcpt_/);
    expect(src).toContain('submitDeliverableApproval');
    expect(src).toContain('requestServerDownloadReceipt');
    expect(src).toContain('submitServerReopenVerification');
    expect(src).toContain('stickyTop');
  });

  it('R0-04 static & contrast guard: sticky top BYOS 54-char banner is non-collapsible and >= 4.5:1 in light & dark themes', () => {
    expect(INTERNAL_SELF_USE_NOTICE.length).toBe(54);

    const globalsCss = fs.readFileSync(
      path.join(ROOT_DIR, 'src/ui/theme/globals.css'),
      'utf8',
    );
    const tokensCss = fs.readFileSync(
      path.join(ROOT_DIR, 'src/ui/theme/tokens.css'),
      'utf8',
    );

    // Sticky moved off .stage > .mast onto .stage > .self-use-banner
    expect(globalsCss).toMatch(
      /\.stage\s*>\s*\.self-use-banner[\s\S]*?position:\s*sticky;\s*top:\s*0;/,
    );
    expect(globalsCss).toContain('scroll-padding-top:');

    // Verify light & dark contrast ratios >= 4.5:1
    const lightWarn = tokensCss.match(/--warn:\s*(#[0-9a-fA-F]{6})/)?.[1];
    const lightWarnBg = tokensCss.match(/--warnBg:\s*(#[0-9a-fA-F]{6})/)?.[1];
    const darkBlock = tokensCss.match(/:root\[data-theme='dark'\]\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    const darkWarn = darkBlock.match(/--warn:\s*(#[0-9a-fA-F]{6})/)?.[1];
    const darkWarnBg = darkBlock.match(/--warnBg:\s*(#[0-9a-fA-F]{6})/)?.[1];

    expect(lightWarn && lightWarnBg).toBeTruthy();
    expect(darkWarn && darkWarnBg).toBeTruthy();
    expect(contrastRatio(lightWarn!, lightWarnBg!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkWarn!, darkWarnBg!)).toBeGreaterThanOrEqual(4.5);
  });

  it('R0-01 two-stage confirmation state machine forbids skipping stage 1 or reusing confirmation across versions/digests', () => {
    const draft = makePendingDraft();
    expect(completeApprovalStage2(draft, null)).toBeNull();
    expect(isApprovalConfirmationReady(draft, null, null)).toBe(false);

    const stage1 = beginApprovalStage1(draft, Date.parse('2026-12-28T10:01:00.000Z'));
    expect(stage1).not.toBeNull();
    expect(isApprovalConfirmationReady(draft, stage1, null)).toBe(false);

    // Digest changed -> stage 1 cannot be used to complete stage 2
    const mutatedDraft = makePendingDraft({ renderedSha256: OTHER_SHA256 });
    expect(completeApprovalStage2(mutatedDraft, stage1)).toBeNull();

    const stage2 = completeApprovalStage2(
      draft,
      stage1,
      Date.parse('2026-12-28T10:01:02.000Z'),
    );
    expect(stage2).not.toBeNull();
    expect(stage2!.confirmationId).not.toBe(stage1!.confirmationId);
    expect(Date.parse(stage2!.confirmedAt)).toBeGreaterThan(
      Date.parse(stage1!.confirmedAt),
    );
    expect(isApprovalConfirmationReady(draft, stage1, stage2)).toBe(true);
    expect(isApprovalConfirmationReady(mutatedDraft, stage1, stage2)).toBe(false);
  });

  it('R0-01 positive flow: sends projectId/expectedRenderedSha256/version, validates real server receipt, and re-reads GET /api/v1/deliverables/:id', async () => {
    const draft = makePendingDraft();
    const stage1 = beginApprovalStage1(draft, Date.parse('2026-12-28T10:01:00.000Z'))!;
    const stage2 = completeApprovalStage2(draft, stage1, Date.parse('2026-12-28T10:01:05.000Z'))!;

    const calls: Array<{ url: string; method: string; headers: HeadersInit | undefined; body: unknown }> = [];
    const serverPayload = makeApprovedServerPayload(
      draft,
      'dec_pg_real_001',
      'appr_rcpt_pg_real_001',
    );

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, headers: init?.headers, body });

      if (method === 'POST' && url.endsWith(`/api/v1/deliverables/${draft.draftId}/approve`)) {
        return new Response(JSON.stringify(serverPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'GET' && url.endsWith(`/api/v1/deliverables/${draft.draftId}`)) {
        return new Response(JSON.stringify(serverPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 500 });
    };

    const res = await submitDeliverableApproval({
      draft,
      currentActorId: 'reviewer_b',
      releaseApproverActorId: 'approver_a',
      singlePersonMode: false,
      singlePersonOptInAt: null,
      expectedControlEpoch: 3,
      stage1,
      stage2,
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.receiptId).toBe('appr_rcpt_pg_real_001');
    expect(res.data.draft.approvalDecision?.decisionId).toBe('dec_pg_real_001');
    expect(res.data.draft.approvalDecision?.receiptId).toBe('appr_rcpt_pg_real_001');
    expect(res.data.reverifiedFromServer).toBe(true);
    expect(res.data.draft.status).toBe('approved_internal_only');

    // Verify exact write + re-read sequence and fields
    expect(calls).toHaveLength(2);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe(`/api/v1/deliverables/${draft.draftId}/approve`);
    const postBody = calls[0]!.body as Record<string, unknown>;
    expect(postBody['projectId']).toBe(draft.projectId);
    expect(postBody['expectedRenderedSha256']).toBe(draft.renderedSha256);
    expect(postBody['ifMatchVersion']).toBe(draft.version);
    expect(postBody['policyEpoch']).toBe(draft.policyEpoch);
    expect(postBody['expectedControlEpoch']).toBe(3);
    expect(calls[1]!.method).toBe('GET');
    expect(calls[1]!.url).toBe(`/api/v1/deliverables/${draft.draftId}`);
  });

  it('R0-01 strict negatives: offline, timeout, 401/403/409/412/500, missing server receipt, and failed post-write re-read NEVER return ok:true', async () => {
    const draft = makePendingDraft();
    const stage1 = beginApprovalStage1(draft, Date.parse('2026-12-28T10:01:00.000Z'))!;
    const stage2 = completeApprovalStage2(draft, stage1, Date.parse('2026-12-28T10:01:05.000Z'))!;

    const baseArgs = {
      draft,
      currentActorId: 'reviewer_b',
      releaseApproverActorId: 'approver_a',
      expectedControlEpoch: 1,
      singlePersonMode: false,
      singlePersonOptInAt: null,
      stage1,
      stage2,
    };

    // 1. Offline / network error
    const offline = await submitDeliverableApproval({
      ...baseArgs,
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    expect(offline.ok).toBe(false);
    if (!offline.ok) expect(offline.kind).toBe('network');

    // 2. Timeout
    const timeout = await submitDeliverableApproval({
      ...baseArgs,
      timeoutMs: 25,
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });
    expect(timeout.ok).toBe(false);
    if (!timeout.ok) {
      expect(timeout.kind).toBe('timeout');
      expect(timeout.code).toBe('REQUEST_TIMEOUT');
    }

    // 3. HTTP 401 revoked -> clearClientCache: true
    const revoked = await submitDeliverableApproval({
      ...baseArgs,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            status: 401,
            code: 'UNAUTHENTICATED_CLEAR_SCREEN',
            message: 'Session revoked',
            clearClientCache: true,
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) {
      expect(revoked.kind).toBe('revoked');
      expect(revoked.clearClientCache).toBe(true);
    }

    // 4. HTTP 403 forbidden
    const forbidden = await submitDeliverableApproval({
      ...baseArgs,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            status: 403,
            code: 'FORBIDDEN_ACTION',
            message: 'G06_SOD_VIOLATION',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) expect(forbidden.kind).toBe('forbidden');

    // 5. HTTP 409 conflict
    const conflict = await submitDeliverableApproval({
      ...baseArgs,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            status: 409,
            code: 'CONFLICT_PARAMS_OR_INVALIDATED',
            message: 'Draft invalidated',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.kind).toBe('conflict');

    // 6. HTTP 412 hash/version mismatch
    const mismatch = await submitDeliverableApproval({
      ...baseArgs,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            status: 412,
            code: 'PRECONDITION_VERSION_MISMATCH',
            message: 'DIGEST_MISMATCH',
          }),
          { status: 412, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.kind).toBe('precondition');

    // 7. HTTP 200 missing server receipt (approvalDecision: null)
    const missingReceiptPayload = makeApprovedServerPayload(draft);
    missingReceiptPayload.data.deliverable.approvalDecision = null as never;
    const validatedMissing = validateApprovalResponsePayload({
      payload: missingReceiptPayload,
      expectedDraftId: draft.draftId,
      expectedVersion: draft.version,
      expectedRenderedSha256: draft.renderedSha256,
    });
    expect(validatedMissing.ok).toBe(false);
    if (!validatedMissing.ok) {
      expect(validatedMissing.kind).toBe('missing_receipt');
      expect(validatedMissing.code).toBe('MISSING_SERVER_APPROVAL_RECEIPT');
    }

    // 7b. P1-1: HTTP 200 with decisionId ONLY (missing serverReceipt.receiptId) MUST fail closed (never impersonate decisionId)
    const decisionOnlyPayload = makeApprovedServerPayload(draft);
    delete (decisionOnlyPayload.data as Record<string, unknown>).serverReceipt;
    delete (
      decisionOnlyPayload.data.deliverable.approvalDecision as Record<
        string,
        unknown
      >
    ).receiptId;
    const validatedDecisionOnly = validateApprovalResponsePayload({
      payload: decisionOnlyPayload,
      expectedDraftId: draft.draftId,
      expectedVersion: draft.version,
      expectedRenderedSha256: draft.renderedSha256,
    });
    expect(validatedDecisionOnly.ok).toBe(false);
    if (!validatedDecisionOnly.ok) {
      expect(validatedDecisionOnly.kind).toBe('missing_receipt');
      expect(validatedDecisionOnly.code).toBe('MISSING_SERVER_APPROVAL_RECEIPT');
    }

    // 7c. P1-1: HTTP 200 with approvalSigned !== true MUST fail closed
    const unsignedPayload = makeApprovedServerPayload(draft);
    unsignedPayload.data.approvalSigned = false;
    const validatedUnsigned = validateApprovalResponsePayload({
      payload: unsignedPayload,
      expectedDraftId: draft.draftId,
      expectedVersion: draft.version,
      expectedRenderedSha256: draft.renderedSha256,
    });
    expect(validatedUnsigned.ok).toBe(false);
    if (!validatedUnsigned.ok) {
      expect(validatedUnsigned.kind).toBe('missing_receipt');
      expect(validatedUnsigned.code).toBe('MISSING_SERVER_APPROVAL_RECEIPT');
    }

    // 8. HTTP 200 on write, but post-write GET re-read shows draft still pending (not persisted!)
    const writeOk = makeApprovedServerPayload(draft, 'dec_not_persisted');
    const rereadStillPending = makeApprovedServerPayload(draft);
    rereadStillPending.data.deliverable.record.status = 'draft_pending_review';
    rereadStillPending.data.deliverable.approvalDecision = null as never;

    const unpersisted = await submitDeliverableApproval({
      ...baseArgs,
      fetchImpl: async (_input, init) => {
        if (init?.method === 'POST') {
          return new Response(JSON.stringify(writeOk), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(rereadStillPending), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    expect(unpersisted.ok).toBe(false);
    if (!unpersisted.ok) {
      expect(unpersisted.code).toBe('POST_APPROVAL_STATE_NOT_PERSISTED');
    }

    // 9. Download receipt missing serverReleaseReceiptId MUST be rejected
    const badDownload = await requestServerDownloadReceipt({
      artifactId: draft.artifactId,
      releaseId: draft.releaseId,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              artifact: {
                artifactId: draft.artifactId,
                releaseId: draft.releaseId,
                sha256Digest: VALID_SHA256,
                byteLength: 42,
                approvalStatus: 'approved_internal_only',
              },
              contentUtf8: '# ok',
              receipt: { serverReleaseReceiptId: '' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(badDownload.ok).toBe(false);
    if (!badDownload.ok) {
      expect(badDownload.kind).toBe('missing_receipt');
      expect(badDownload.code).toBe('MISSING_SERVER_RELEASE_RECEIPT');
    }
  });

  it('Codex P1-05 + P2-02: Web release rejects approvalSigned:false or missing/mismatched serverReceipt BEFORE creating draft, and reuses idempotency key on unknown transport outcome', async () => {
    clearPendingApprovalIdempotencyKeys();
    const opp: DeliverableOpportunityView = {
      opportunityId: 'opp_alpha_001',
      projectId: 'proj_synth_pilot_a',
      title: 'SYNTH-ALPHA 商机',
      evidenceVersion: 2,
      policyEpoch: 1,
      controlEpoch: 2,
      buyerVerified: true,
      missingBlockingDescription: null,
      defaultServiceName: '合规运营核对服务',
      defaultRequiredInputs: ['脱敏台账摘要'],
      defaultDeliverableScope: '内部品牌单页',
      activeReleaseId: null,
      activeReleaseStatus: 'active',
      activeArtifactId: null,
      activeArtifactStatus: 'draft_pending_review',
    };
    const actor = {
      actorId: 'approver_a',
      tenantId: 'tenant_synth_001',
      displayName: 'Approver A',
      role: 'opportunity_approver',
      allowedProjectIds: ['proj_synth_pilot_a'],
    };

    // 1. Negative control: POST /api/v1/releases returns approvalSigned: false -> MUST reject before /deliverables!
    const calledUrls: string[] = [];
    const unsignedReleaseRes = await submitIssueReleaseAndGenerateDraft({
      opportunity: opp,
      currentActor: actor,
      reviewerActorId: 'reviewer_b',
      expectedControlEpoch: 2,
      fields: {
        serviceName: '合规运营核对服务',
        requiredInputs: ['脱敏台账摘要'],
        deliverableScope: '内部品牌单页',
      },
      checklist: {
        serviceNameApproved: true,
        requiredInputsApproved: true,
        deliverableScopeApproved: true,
        expiresAtReviewed: true,
      },
      singlePersonMode: false,
      singlePersonOptInAt: null,
      stage1ConfirmedAt: '2026-12-28T10:00:00.000Z',
      stage2ConfirmedAt: '2026-12-28T10:00:05.000Z',
      fetchImpl: async (input) => {
        calledUrls.push(String(input));
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              approvalSigned: false,
              release: {
                record: {
                  releaseId: 'rel_fake_001',
                  tenantId: 'tenant_synth_001',
                  projectId: 'proj_synth_pilot_a',
                  opportunityId: 'opp_alpha_001',
                  fields: {
                    serviceName: '合规运营核对服务',
                    requiredInputs: ['脱敏台账摘要'],
                    deliverableScope: '内部品牌单页',
                  },
                  threeFieldValueDigest: VALID_SHA256,
                  approverId: 'approver_a',
                  evidenceVersion: 2,
                  policyEpoch: 1,
                  status: 'active',
                  issuedAt: '2026-12-28T10:00:06.000Z',
                  expiresAt: new Date(
                    Date.parse('2026-12-28T10:00:06.000Z') + 24 * 3600_000,
                  ).toISOString(),
                },
                version: 1,
                serverReceiptId: 'rel_rcpt_fake001',
                sodMode: 'two_person',
                sodAuditTrail: {
                  selfReviewMarker: false,
                  stage1ConfirmationId: 'c1',
                  stage2ConfirmationId: 'c2',
                },
              },
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    expect(unsignedReleaseRes.ok).toBe(false);
    if (!unsignedReleaseRes.ok) {
      expect(unsignedReleaseRes.code).toBe('MISSING_SERVER_RELEASE_RECEIPT');
    }
    expect(calledUrls).toEqual(['/api/v1/releases']);

    // 2. Unknown transport outcome retry MUST reuse the EXACT same Idempotency-Key & X-Operation-Id!
    const draft = makePendingDraft();
    const stage1 = beginApprovalStage1(draft, Date.parse('2026-12-28T10:05:00.000Z'))!;
    const stage2 = completeApprovalStage2(draft, stage1, Date.parse('2026-12-28T10:05:05.000Z'))!;
    const seenHeaders: Array<{ idem: string | null; opId: string | null }> = [];
    let attempt = 0;

    const retryFetch: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') {
        const hdrs = new Headers(init.headers);
        seenHeaders.push({
          idem: hdrs.get('Idempotency-Key'),
          opId: hdrs.get('X-Operation-Id'),
        });
        attempt += 1;
        if (attempt === 1) {
          throw new TypeError('Network dropped after send');
        }
        return new Response(
          JSON.stringify(makeApprovedServerPayload(draft, 'dec_retry_ok_001')),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify(makeApprovedServerPayload(draft, 'dec_retry_ok_001')),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const firstTry = await submitDeliverableApproval({
      draft,
      currentActorId: 'reviewer_b',
      releaseApproverActorId: 'approver_a',
      expectedControlEpoch: 2,
      singlePersonMode: false,
      singlePersonOptInAt: null,
      stage1,
      stage2,
      fetchImpl: retryFetch,
    });
    expect(firstTry.ok).toBe(false);

    const secondTry = await submitDeliverableApproval({
      draft,
      currentActorId: 'reviewer_b',
      releaseApproverActorId: 'approver_a',
      expectedControlEpoch: 2,
      singlePersonMode: false,
      singlePersonOptInAt: null,
      stage1,
      stage2,
      fetchImpl: retryFetch,
    });
    expect(secondTry.ok).toBe(true);
    expect(seenHeaders).toHaveLength(2);
    expect(seenHeaders[0]!.idem).toBeTruthy();
    expect(seenHeaders[1]!.idem).toBe(seenHeaders[0]!.idem);
    expect(seenHeaders[1]!.opId).toBe(seenHeaders[0]!.opId);
  });
});
