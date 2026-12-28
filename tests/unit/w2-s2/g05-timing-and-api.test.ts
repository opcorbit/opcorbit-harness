import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import { UniformNotFoundErrorSchema } from '@contracts/http-sse';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { resetRuntimeState } from '@/http';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';
import {
  computeThreeFieldValueDigest,
  getReleaseStore,
  resetReleaseStore,
} from '@/domain/releases';
import { resetArtifactVault } from '@/artifacts';
import { resetDeliverableStore } from '@/domain/marketing';
import * as releasesCollectionRoute from '../../../app/api/v1/releases/route';
import * as releaseItemRoute from '../../../app/api/v1/releases/[id]/route';
import * as releaseRevokeRoute from '../../../app/api/v1/releases/[id]/revoke/route';
import * as deliverablesCollectionRoute from '../../../app/api/v1/deliverables/route';
import * as deliverableItemRoute from '../../../app/api/v1/deliverables/[id]/route';
import * as deliverableReturnRoute from '../../../app/api/v1/deliverables/[id]/return/route';
import * as deliverableRedraftRoute from '../../../app/api/v1/deliverables/[id]/redraft/route';
import * as deliverableApproveRoute from '../../../app/api/v1/deliverables/[id]/approve/route';
import * as deliverableExternalSendRoute from '../../../app/api/v1/deliverables/[id]/external-send/route';
import * as artifactsCollectionRoute from '../../../app/api/v1/artifacts/route';
import * as artifactItemRoute from '../../../app/api/v1/artifacts/[id]/route';
import * as artifactReopenRoute from '../../../app/api/v1/artifacts/[id]/verify-reopen/route';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

function makeHeaders(
  actorId: string,
  extra: Record<string, string> = {},
): HeadersInit {
  return createSignedAuthHeaders(actorId, {
    'x-opcorbit-tenant': 'tenant_synth_001',
    ...extra,
  });
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

describe('G05 Uniform 404 + Timing Side-Channel Defense, REST API Loop & Commercial UI Hygiene', () => {
  beforeEach(() => {
    resetRuntimeState();
    const relStore = resetReleaseStore();
    const vault = resetArtifactVault(relStore);
    resetDeliverableStore(relStore, vault);
  });

  it('G05 Uniform 404 & Timing Side-Channel Counter-Test: nonexistent vs unauthorized existing release/artifact return byte-identical 404 with tight median latency delta', async () => {
    const fixtures = loadSyntheticFixtures();
    const unauthorizedC = fixtures.actors.find(
      (a) => a.actorId === 'unauthorized_c',
    )!;
    const relStore = getReleaseStore();

    // 1. Byte-identical 404 payload check across /api/v1/releases/[id] & /api/v1/artifacts/[id]
    const reqId = 'req_g05_identical_01';
    const [relMissingRes, relUnauthRes, artMissingRes, artUnauthRes] =
      await Promise.all([
        releaseItemRoute.GET(
          new Request('http://localhost/api/v1/releases/rel_nonexistent_999', {
            headers: makeHeaders('unauthorized_c', { 'x-request-id': reqId }),
          }),
          { params: Promise.resolve({ id: 'rel_nonexistent_999' }) },
        ),
        releaseItemRoute.GET(
          new Request(
            'http://localhost/api/v1/releases/rel_alpha_visible_001',
            {
              headers: makeHeaders('unauthorized_c', { 'x-request-id': reqId }),
            },
          ),
          { params: Promise.resolve({ id: 'rel_alpha_visible_001' }) },
        ),
        artifactItemRoute.GET(
          new Request('http://localhost/api/v1/artifacts/art_nonexistent_999', {
            headers: makeHeaders('unauthorized_c', { 'x-request-id': reqId }),
          }),
          { params: Promise.resolve({ id: 'art_nonexistent_999' }) },
        ),
        artifactItemRoute.GET(
          new Request(
            'http://localhost/api/v1/artifacts/art_alpha_hidden_002',
            {
              headers: makeHeaders('approver_a', { 'x-request-id': reqId }),
            },
          ),
          { params: Promise.resolve({ id: 'art_alpha_hidden_002' }) },
        ),
      ]);

    expect(relMissingRes.status).toBe(404);
    expect(relUnauthRes.status).toBe(404);
    expect(artMissingRes.status).toBe(404);
    expect(artUnauthRes.status).toBe(404);

    const [relMissingBody, relUnauthBody, artMissingBody, artUnauthBody] =
      await Promise.all([
        relMissingRes.text(),
        relUnauthRes.text(),
        artMissingRes.text(),
        artUnauthRes.text(),
      ]);

    // Strictly byte-identical JSON responses!
    expect(relMissingBody).toBe(relUnauthBody);
    expect(artMissingBody).toBe(artUnauthBody);
    expect(relMissingBody).toBe(artMissingBody);
    expect(
      UniformNotFoundErrorSchema.safeParse(JSON.parse(relMissingBody)).success,
    ).toBe(true);

    // 2. Timing side-channel counter-test (warmup + interleaved 200 paired trials)
    for (let i = 0; i < 40; i += 1) {
      relStore.lookupReleaseConstantWork(
        unauthorizedC,
        'rel_nonexistent_999',
        `req_warm_m_${i}`,
      );
      relStore.lookupReleaseConstantWork(
        unauthorizedC,
        'rel_alpha_hidden_002',
        `req_warm_u_${i}`,
      );
    }

    const nonexistentTimes: number[] = [];
    const unauthorizedExistingTimes: number[] = [];
    const trials = 200;

    for (let i = 0; i < trials; i += 1) {
      if (i % 2 === 0) {
        const t0 = performance.now();
        const r1 = relStore.lookupReleaseConstantWork(
          unauthorizedC,
          'rel_nonexistent_999',
          `req_t_m_${i}`,
        );
        nonexistentTimes.push(performance.now() - t0);
        expect(r1.foundAndAuthorized).toBe(false);

        const t1 = performance.now();
        const r2 = relStore.lookupReleaseConstantWork(
          unauthorizedC,
          'rel_alpha_hidden_002',
          `req_t_u_${i}`,
        );
        unauthorizedExistingTimes.push(performance.now() - t1);
        expect(r2.foundAndAuthorized).toBe(false);
      } else {
        const t1 = performance.now();
        const r2 = relStore.lookupReleaseConstantWork(
          unauthorizedC,
          'rel_alpha_hidden_002',
          `req_t_u_${i}`,
        );
        unauthorizedExistingTimes.push(performance.now() - t1);
        expect(r2.foundAndAuthorized).toBe(false);

        const t0 = performance.now();
        const r1 = relStore.lookupReleaseConstantWork(
          unauthorizedC,
          'rel_nonexistent_999',
          `req_t_m_${i}`,
        );
        nonexistentTimes.push(performance.now() - t0);
        expect(r1.foundAndAuthorized).toBe(false);
      }
    }

    const medNonexistent = median(nonexistentTimes);
    const medUnauthorized = median(unauthorizedExistingTimes);
    const absDeltaMs = Math.abs(medNonexistent - medUnauthorized);
    const relativeDelta =
      absDeltaMs / Math.max(medNonexistent, medUnauthorized, 0.05);

    // Tight statistical tolerance: < 0.5ms absolute median delta and < 25% relative delta
    expect(absDeltaMs).toBeLessThan(0.5);
    expect(relativeDelta).toBeLessThan(0.25);
  });

  it('HTTP REST E2E: enforces 401, If-Match 412, Idempotency-Key replay & 409 conflict, 403 EXTERNAL_SEND_FORBIDDEN, full 03->04->reopen->revoke->410 loop', async () => {
    // 1. Unauthenticated request returns 401 UNAUTHENTICATED_CLEAR_SCREEN with clearClientCache=true
    const unauthRes = await releasesCollectionRoute.GET(
      new Request('http://localhost/api/v1/releases'),
    );
    expect(unauthRes.status).toBe(401);
    const unauthJson = (await unauthRes.json()) as {
      code: string;
      clearClientCache: boolean;
    };
    expect(unauthJson.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(unauthJson.clearClientCache).toBe(true);

    // Prepare Opp A with buyer role proof (v2)
    const relStore = getReleaseStore();
    const fixtures = loadSyntheticFixtures();
    const approverA = fixtures.actors.find((a) => a.actorId === 'approver_a')!;
    relStore.supplementOpportunityEvidence({
      actor: approverA,
      opportunityId: 'opp_alpha_001',
      sourceTitle: 'A2',
      excerpt: '业务负责人确认角色',
      verifiesBuyerRole: true,
    });

    const fields = {
      serviceName: '合成电商运营核对服务 HTTP',
      requiredInputs: ['脱敏台账摘要', '核对清单模板'],
      deliverableScope: '内部品牌单页（HTTP 全链路验证）',
    };

    const releasePayload = {
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      expectedControlEpoch: 1,
      fields,
      checklist: {
        serviceNameApproved: true,
        requiredInputsApproved: true,
        deliverableScopeApproved: true,
        expiresAtReviewed: true,
      },
      reviewerActorId: 'reviewer_b',
      stage1Confirmation: {
        confirmationId: 'conf_http_1',
        actorId: 'approver_a',
        stage: 1,
        actionSummary: '三字段核认',
        confirmedAt: '2026-12-28T06:00:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_http_2',
        actorId: 'reviewer_b',
        stage: 2,
        actionSummary: '独立复核',
        confirmedAt: '2026-12-28T06:01:00.000Z',
      },
    };

    // 2. Stale If-Match on POST /api/v1/releases returns 412
    const staleRelRes = await releasesCollectionRoute.POST(
      new Request('http://localhost/api/v1/releases', {
        method: 'POST',
        headers: makeHeaders('approver_a', {
          'if-match': '"v1"',
          'idempotency-key': 'idem-rel-stale-001',
        }),
        body: JSON.stringify(releasePayload),
      }),
    );
    expect(staleRelRes.status).toBe(412);

    // 3. Valid POST /api/v1/releases with Idempotency-Key returns 201
    const createRelRes = await releasesCollectionRoute.POST(
      new Request('http://localhost/api/v1/releases', {
        method: 'POST',
        headers: makeHeaders('approver_a', {
          'if-match': '"v2"',
          'idempotency-key': 'idem-rel-001',
        }),
        body: JSON.stringify(releasePayload),
      }),
    );
    expect(createRelRes.status).toBe(201);
    const createRelJson = (await createRelRes.json()) as {
      data: { release: { record: { releaseId: string; evidenceVersion: number; policyEpoch: number; threeFieldValueDigest: string } } };
    };
    const relRec = createRelJson.data.release.record;
    expect(relRec.threeFieldValueDigest).toBe(
      computeThreeFieldValueDigest(fields),
    );

    // Idempotency replay returns identical payload with X-Idempotency-Replayed
    const replayRelRes = await releasesCollectionRoute.POST(
      new Request('http://localhost/api/v1/releases', {
        method: 'POST',
        headers: makeHeaders('approver_a', {
          'if-match': '"v2"',
          'idempotency-key': 'idem-rel-001',
        }),
        body: JSON.stringify(releasePayload),
      }),
    );
    expect(replayRelRes.status).toBe(201);
    expect(replayRelRes.headers.get('x-idempotency-replayed')).toBe('true');

    // Altered params with same Idempotency-Key returns 409 CONFLICT
    const conflictRelRes = await releasesCollectionRoute.POST(
      new Request('http://localhost/api/v1/releases', {
        method: 'POST',
        headers: makeHeaders('approver_a', {
          'if-match': '"v2"',
          'idempotency-key': 'idem-rel-001',
        }),
        body: JSON.stringify({
          ...releasePayload,
          fields: { ...fields, serviceName: '篡改参数' },
        }),
      }),
    );
    expect(conflictRelRes.status).toBe(409);

    // 4. POST /api/v1/deliverables renders v1
    const renderV1Res = await deliverablesCollectionRoute.POST(
      new Request('http://localhost/api/v1/deliverables', {
        method: 'POST',
        headers: makeHeaders('reviewer_b', { 'idempotency-key': 'idem-drf-v1' }),
        body: JSON.stringify({
          draftId: 'drf_http_alpha_v1',
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          releaseId: relRec.releaseId,
          threeFieldValueDigest: relRec.threeFieldValueDigest,
          approvedFields: fields,
          evidenceVersion: relRec.evidenceVersion,
          policyEpoch: relRec.policyEpoch,
          rawOpportunitySourceAttached: false,
          rawEvidenceExcerptsAttached: false,
          stage04ReadOnlyBoundary: true,
        }),
      }),
    );
    expect(renderV1Res.status).toBe(201);

    // 5. Return v1 -> Redraft v2 -> Approve v2
    const retV1Res = await deliverableReturnRoute.POST(
      new Request('http://localhost/api/v1/deliverables/drf_http_alpha_v1/return', {
        method: 'POST',
        headers: makeHeaders('reviewer_b', {
          'if-match': '"v1"',
          'idempotency-key': 'idem-ret-v1',
        }),
        body: JSON.stringify({
          releaseId: relRec.releaseId,
          returnReason: '补充边界澄清声明',
          requiredChanges: ['补充内部审阅边界说明'],
        }),
      }),
      { params: Promise.resolve({ id: 'drf_http_alpha_v1' }) },
    );
    expect(retV1Res.status).toBe(200);

    const redraftV2Res = await deliverableRedraftRoute.POST(
      new Request('http://localhost/api/v1/deliverables/drf_http_alpha_v1/redraft', {
        method: 'POST',
        headers: makeHeaders('reviewer_b', {
          'if-match': '"v1"',
          'idempotency-key': 'idem-redraft-v2',
        }),
        body: JSON.stringify({
          revisionIntent: 'clarify_scope_boundary',
          revisionNote: '已补充仅内部审阅边界',
        }),
      }),
      { params: Promise.resolve({ id: 'drf_http_alpha_v1' }) },
    );
    expect(redraftV2Res.status).toBe(201);
    const redraftV2Json = (await redraftV2Res.json()) as {
      data: {
        deliverable: {
          record: { draftId: string; artifactId: string; renderedSha256: string; version: number };
        };
        diff: { changedSectionKeys: string[] };
      };
    };
    const v2Id = redraftV2Json.data.deliverable.record.draftId;
    const v2ArtId = redraftV2Json.data.deliverable.record.artifactId;
    const v2Sha = redraftV2Json.data.deliverable.record.renderedSha256;
    expect(redraftV2Json.data.diff.changedSectionKeys).toContain(
      'deliverable_scope_boundary',
    );

    // GET /api/v1/deliverables/[id] returns draft + diff
    const getV2Res = await deliverableItemRoute.GET(
      new Request(`http://localhost/api/v1/deliverables/${v2Id}`, {
        headers: makeHeaders('reviewer_b'),
      }),
      { params: Promise.resolve({ id: v2Id }) },
    );
    expect(getV2Res.status).toBe(200);

    // Approve v2
    const approveV2Res = await deliverableApproveRoute.POST(
      new Request(`http://localhost/api/v1/deliverables/${v2Id}/approve`, {
        method: 'POST',
        headers: makeHeaders('reviewer_b', {
          'if-match': '"v2"',
          'idempotency-key': 'idem-app-v2',
        }),
        body: JSON.stringify({
          projectId: 'proj_synth_pilot_a',
          expectedControlEpoch: 1,
          expectedRenderedSha256: v2Sha,
          stage1Confirmation: {
            confirmationId: 'conf_http_app_1',
            actorId: 'approver_a',
            stage: 1,
            actionSummary: '放行确认',
            confirmedAt: '2026-12-28T06:05:00.000Z',
          },
          stage2Confirmation: {
            confirmationId: 'conf_http_app_2',
            actorId: 'reviewer_b',
            stage: 2,
            actionSummary: '独立内部核准 v2',
            confirmedAt: '2026-12-28T06:06:00.000Z',
          },
        }),
      }),
      { params: Promise.resolve({ id: v2Id }) },
    );
    expect(approveV2Res.status).toBe(200);

    // 6. External-send prohibition returns 403 EXTERNAL_SEND_FORBIDDEN
    const extRes = await deliverableExternalSendRoute.POST(
      new Request(`http://localhost/api/v1/deliverables/${v2Id}/external-send`, {
        method: 'POST',
        headers: makeHeaders('reviewer_b'),
      }),
      { params: Promise.resolve({ id: v2Id }) },
    );
    expect(extRes.status).toBe(403);
    const extJson = (await extRes.json()) as {
      code: string;
      externalMessagesSent: number;
    };
    expect(extJson.code).toBe('EXTERNAL_SEND_FORBIDDEN');
    expect(extJson.externalMessagesSent).toBe(0);

    // 7. GET /api/v1/artifacts list + download + verify-reopen
    const listArtRes = await artifactsCollectionRoute.GET(
      new Request('http://localhost/api/v1/artifacts', {
        headers: makeHeaders('reviewer_b'),
      }),
    );
    expect(listArtRes.status).toBe(200);

    const dlArtRes = await artifactItemRoute.GET(
      new Request(`http://localhost/api/v1/artifacts/${v2ArtId}?mode=download`, {
        headers: makeHeaders('reviewer_b'),
      }),
      { params: Promise.resolve({ id: v2ArtId }) },
    );
    expect(dlArtRes.status).toBe(200);
    const dlArtJson = (await dlArtRes.json()) as {
      data: {
        contentUtf8: string;
        receipt: { serverReleaseReceiptId: string };
      };
    };

    const reopenRes = await artifactReopenRoute.POST(
      new Request(`http://localhost/api/v1/artifacts/${v2ArtId}/verify-reopen`, {
        method: 'POST',
        headers: makeHeaders('reviewer_b', { 'idempotency-key': 'idem-reopen-1' }),
        body: JSON.stringify({
          releaseId: relRec.releaseId,
          serverReleaseReceiptId: dlArtJson.data.receipt.serverReleaseReceiptId,
          reopenedContentUtf8: dlArtJson.data.contentUtf8,
        }),
      }),
      { params: Promise.resolve({ id: v2ArtId }) },
    );
    expect(reopenRes.status).toBe(200);
    const reopenJson = (await reopenRes.json()) as {
      data: { verification: { verified: boolean; serverReceiptOnlyDoesNotProveLocalSave: boolean } };
    };
    expect(reopenJson.data.verification.verified).toBe(true);
    expect(
      reopenJson.data.verification.serverReceiptOnlyDoesNotProveLocalSave,
    ).toBe(true);

    // 8. Revoke release via POST /api/v1/releases/[id]/revoke -> old artifact returns 410 immediately
    const revokeRes = await releaseRevokeRoute.POST(
      new Request(`http://localhost/api/v1/releases/${relRec.releaseId}/revoke`, {
        method: 'POST',
        headers: makeHeaders('approver_a', {
          'if-match': '"v1"',
          'idempotency-key': 'idem-revoke-rel',
        }),
        body: JSON.stringify({ reason: 'evidence_changed_post_approval' }),
      }),
      { params: Promise.resolve({ id: relRec.releaseId }) },
    );
    expect(revokeRes.status).toBe(200);

    const dlAfterRevoke = await artifactItemRoute.GET(
      new Request(`http://localhost/api/v1/artifacts/${v2ArtId}?mode=download`, {
        headers: makeHeaders('reviewer_b'),
      }),
      { params: Promise.resolve({ id: v2ArtId }) },
    );
    expect(dlAfterRevoke.status).toBe(410);
  });

  it('Role X7 Commercial UI Guard: ZERO engineering codes, explicit external-send prohibition, verbatim internal self-use banner, and >= 96px mobile bottom clearance', () => {
    const uiSource = fs.readFileSync(
      path.join(ROOT_DIR, 'features/deliverables/DeliverablesWorkspace.tsx'),
      'utf8',
    );
    const cssSource = fs.readFileSync(
      path.join(ROOT_DIR, 'features/deliverables/deliverables.module.css'),
      'utf8',
    );

    // ZERO visible engineering codes
    expect(uiSource).not.toMatch(/\bX7\b/);
    expect(uiSource).not.toMatch(/\bD4\b/);
    expect(uiSource).not.toMatch(/\bG05\b/);
    expect(uiSource).not.toMatch(/\bG06\b/);
    expect(uiSource).not.toMatch(/\bUS-0\d\d\b/);

    // Explicit external-send prohibition label & InternalSelfUseBanner present
    expect(uiSource).toContain('禁止外发（仅内部签收）');
    expect(uiSource).toContain('InternalSelfUseBanner');
    expect(INTERNAL_SELF_USE_NOTICE).toContain('内部自用模式');

    // Mobile 390px bottom clearance >= 96px (116px)
    expect(cssSource).toContain('@media (max-width: 650px)');
    const bottomPadMatch = cssSource.match(
      /padding:\s*16px\s+14px\s+(\d+)px/,
    );
    expect(bottomPadMatch).not.toBeNull();
    expect(Number(bottomPadMatch![1])).toBeGreaterThanOrEqual(96);
  });
});
