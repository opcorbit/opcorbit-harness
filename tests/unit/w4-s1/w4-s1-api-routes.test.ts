import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sendControlRevokeRequest } from '@/control-plane';
import { resetArtifactVault } from '@/artifacts';
import {
  SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND,
  buildSyntheticPngWithMetadata,
  resetSelectionIsolationStore,
} from '@/artifacts/selection-isolation-g2';
import { resetDeliverableStore } from '@/domain/marketing';
import { resetCampaignPlanStore } from '@/domain/marketing/campaign-plan-g1';
import { resetReleaseStore } from '@/domain/releases';
import { resetRuntimeState } from '@/http';
import { UNIFORM_NOT_FOUND_BODY } from '@/http/errors';
import {
  ensureControlPlaneStarted,
  stopRuntimeControlPlane,
} from '@/http/integrated-adapters';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import { POST as postSession } from '../../../app/api/v1/session/route';
import {
  GET as getCampaigns,
  POST as postCampaigns,
} from '../../../app/api/v1/campaigns/route';
import {
  GET as getCampaignById,
  PATCH as patchCampaignById,
} from '../../../app/api/v1/campaigns/[id]/route';
import { POST as postReviseCampaign } from '../../../app/api/v1/campaigns/[id]/revise/route';
import { POST as postCampaignExternalSend } from '../../../app/api/v1/campaigns/[id]/external-send/route';
import {
  GET as getSelectionGuards,
  POST as postSelectionGuard,
} from '../../../app/api/v1/selection-guard/route';
import {
  GET as getSelectionGuardById,
  PATCH as patchSelectionGuardById,
} from '../../../app/api/v1/selection-guard/[id]/route';

function req(
  urlPath: string,
  opts: {
    method?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Request {
  const headers = new Headers(opts.headers);
  if (opts.cookie) headers.set('cookie', opts.cookie);
  if (opts.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`https://opcorbit.local${urlPath}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

async function loginCookie(actorId: string): Promise<string> {
  const res = await postSession(
    req('/api/v1/session', {
      method: 'POST',
      body: { actorId, passcode: getSyntheticActorTestPasscode(actorId) },
    }),
  );
  expect(res.status).toBe(201);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

describe('Wave 4 Slot 1 Authenticated API Routes (/api/v1/campaigns & /api/v1/selection-guard)', () => {
  beforeEach(() => {
    delete process.env.OPCORBIT_ALLOW_TEST_ACTOR_HEADER;
    resetRuntimeState();
    const relStore = resetReleaseStore();
    const vault = resetArtifactVault(relStore);
    const delivStore = resetDeliverableStore(relStore, vault);
    resetCampaignPlanStore(relStore, delivStore, vault);
    resetSelectionIsolationStore();
  });

  afterEach(async () => {
    await stopRuntimeControlPlane();
  });

  afterAll(async () => {
    await stopRuntimeControlPlane();
  });

  it('enforces P0-1 auth, mandatory Idempotency-Key & If-Match, G05 uniform 404, revision invalidation, and 0 external send on /api/v1/campaigns', async () => {
    // 1. Unauthenticated and spoofed x-opcorbit-actor header MUST return 401
    const unauth = await getCampaigns(req('/api/v1/campaigns'));
    expect(unauth.status).toBe(401);
    const spoofed = await getCampaigns(
      req('/api/v1/campaigns', { headers: { 'x-opcorbit-actor': 'approver_a' } }),
    );
    expect(spoofed.status).toBe(401);

    const cookieA = await loginCookie('approver_a');
    const cookieC = await loginCookie('unauthorized_c');

    const relStore = resetReleaseStore();
    const vault = resetArtifactVault(relStore);
    const delivStore = resetDeliverableStore(relStore, vault);
    resetCampaignPlanStore(relStore, delivStore, vault);
    const rel = relStore.releases.get('rel_alpha_visible_001')!;

    const createPayload = {
      projectId: rel.record.projectId,
      opportunityId: rel.record.opportunityId,
      releaseId: rel.record.releaseId,
      threeFieldValueDigest: rel.record.threeFieldValueDigest,
      approvedFields: rel.record.fields,
      evidenceVersion: rel.record.evidenceVersion,
      policyEpoch: rel.record.policyEpoch,
      title: 'API 独立营销方案 v1',
      recommendations: {
        objectives: ['明确内部试点目标'],
        messagingAngles: ['突出脱敏核对边界'],
        internalPreviewChannels: ['内部预览看板'],
        milestones: ['阶段一内部审阅'],
        riskAndBoundaryNotes: ['禁止外发'],
      },
      linkedOnePagerDraftIds: ['drf_alpha_visible_001'],
    };

    // 2. Missing Idempotency-Key -> 400 IDEMPOTENCY_KEY_REQUIRED
    const noIdem = await postCampaigns(
      req('/api/v1/campaigns', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'if-match': '"v1"' },
        body: createPayload,
      }),
    );
    expect(noIdem.status).toBe(400);
    expect((await noIdem.json()).code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // 3. Missing If-Match -> 412 PRECONDITION_REQUIRED
    const noIfMatch = await postCampaigns(
      req('/api/v1/campaigns', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'idempotency-key': 'camp-create-no-ifmatch' },
        body: createPayload,
      }),
    );
    expect(noIfMatch.status).toBe(412);
    expect((await noIfMatch.json()).code).toBe('PRECONDITION_REQUIRED');

    // 4. Valid POST /api/v1/campaigns -> 201 + ETag "v1"
    const createdRes = await postCampaigns(
      req('/api/v1/campaigns', {
        method: 'POST',
        cookie: cookieA,
        headers: {
          'idempotency-key': 'camp-create-001',
          'if-match': '"v1"',
        },
        body: createPayload,
      }),
    );
    expect(createdRes.status).toBe(201);
    expect(createdRes.headers.get('etag')).toBe('"v1"');
    const createdJson = await createdRes.json();
    const planId = createdJson.data.campaign.record.planId as string;
    expect(createdJson.data.campaign.campaignVersion).toBe(1);
    expect(createdJson.data.campaign.externalDistributionForbidden).toBe(true);

    // 5. Idempotency replay & conflict checks
    const replayed = await postCampaigns(
      req('/api/v1/campaigns', {
        method: 'POST',
        cookie: cookieA,
        headers: {
          'idempotency-key': 'camp-create-001',
          'if-match': '"v1"',
        },
        body: createPayload,
      }),
    );
    expect(replayed.status).toBe(201);
    expect(replayed.headers.get('x-idempotency-replayed')).toBe('true');

    const conflict = await postCampaigns(
      req('/api/v1/campaigns', {
        method: 'POST',
        cookie: cookieA,
        headers: {
          'idempotency-key': 'camp-create-001',
          'if-match': '"v1"',
        },
        body: { ...createPayload, title: '篡改参数触发 409' },
      }),
    );
    expect(conflict.status).toBe(409);

    // 6. G05 byte-identical 404 for unauthorized_c vs nonexistent planId
    const unauthGet = await getCampaignById(
      req(`/api/v1/campaigns/${planId}`, { cookie: cookieC }),
      { params: Promise.resolve({ id: planId }) },
    );
    const missingGet = await getCampaignById(
      req('/api/v1/campaigns/camp_missing_999999', { cookie: cookieC }),
      { params: Promise.resolve({ id: 'camp_missing_999999' }) },
    );
    expect(unauthGet.status).toBe(404);
    expect(missingGet.status).toBe(404);
    const body1 = await unauthGet.text();
    const body2 = await missingGet.text();
    expect(body1).toBe(UNIFORM_NOT_FOUND_BODY);
    expect(body2).toBe(UNIFORM_NOT_FOUND_BODY);

    // 7. POST /api/v1/campaigns/:id/revise with stale If-Match -> 412; valid If-Match "v1" -> 200 & invalidates linked one-pager!
    const staleRevise = await postReviseCampaign(
      req(`/api/v1/campaigns/${planId}/revise`, {
        method: 'POST',
        cookie: cookieA,
        headers: {
          'idempotency-key': 'camp-rev-stale',
          'if-match': '"v9"',
        },
        body: {
          recommendations: createPayload.recommendations,
          revisionNote: 'stale version check',
        },
      }),
      { params: Promise.resolve({ id: planId }) },
    );
    expect(staleRevise.status).toBe(412);

    const reviseRes = await postReviseCampaign(
      req(`/api/v1/campaigns/${planId}/revise`, {
        method: 'POST',
        cookie: cookieA,
        headers: {
          'idempotency-key': 'camp-rev-001',
          'if-match': '"v1"',
        },
        body: {
          title: 'API 独立营销方案 v2',
          recommendations: {
            ...createPayload.recommendations,
            objectives: ['修订后内部推广目标'],
          },
          revisionNote: '方案修订触发品牌单页自动失效重审',
        },
      }),
      { params: Promise.resolve({ id: planId }) },
    );
    expect(reviseRes.status).toBe(200);
    expect(reviseRes.headers.get('etag')).toBe('"v2"');
    const reviseJson = await reviseRes.json();
    expect(reviseJson.data.previousCampaignVersion).toBe(1);
    expect(reviseJson.data.newCampaignVersion).toBe(2);
    expect(reviseJson.data.requiresOnePagerReReview).toBe(true);
    expect(reviseJson.data.invalidatedOnePagerIds).toContain(
      'drf_alpha_visible_001',
    );
    expect(reviseJson.data.externalMessagesSent).toBe(0);

    // Verify linked one-pager in DeliverableStore was invalidated
    expect(delivStore.drafts.get('drf_alpha_visible_001')?.record.status).toBe(
      'invalidated',
    );

    // 8. External send endpoint ALWAYS returns 403 EXTERNAL_SEND_FORBIDDEN with 0 messages sent
    const extSendRes = await postCampaignExternalSend(
      req(`/api/v1/campaigns/${planId}/external-send`, {
        method: 'POST',
        cookie: cookieA,
      }),
      { params: Promise.resolve({ id: planId }) },
    );
    expect(extSendRes.status).toBe(403);
    const extJson = await extSendRes.json();
    expect(extJson.code).toBe('EXTERNAL_SEND_FORBIDDEN');
    expect(extJson.externalMessagesSent).toBe(0);

    // 9. PATCH /api/v1/campaigns/:id supports return action with If-Match "v2"
    const patchRet = await patchCampaignById(
      req(`/api/v1/campaigns/${planId}`, {
        method: 'PATCH',
        cookie: cookieA,
        headers: {
          'idempotency-key': 'camp-ret-001',
          'if-match': '"v2"',
        },
        body: {
          action: 'return',
          reason: '补充内部风险边界说明',
          requiredChanges: ['补充核对清单对照项'],
        },
      }),
      { params: Promise.resolve({ id: planId }) },
    );
    expect(patchRet.status).toBe(200);
    const patchRetJson = await patchRet.json();
    expect(patchRetJson.data.campaign.returnHistory).toHaveLength(1);
  });

  it('enforces P0-1 auth, mandatory Idempotency-Key & If-Match, strict isolation proof, per-item removal, and fail-closed 0-outbound on /api/v1/selection-guard', async () => {
    const unauth = await getSelectionGuards(req('/api/v1/selection-guard'));
    expect(unauth.status).toBe(401);

    const cookieA = await loginCookie('approver_a');
    const cookieC = await loginCookie('unauthorized_c');

    // Build dirty PNG with EXIF chunk
    const enc = new TextEncoder();
    const EXIF_CANARY = 'CANARY_API_PNG_EXIF_777';
    const dirtyPng = buildSyntheticPngWithMetadata({
      width: 4,
      height: 4,
      colorType: 6,
      pixels: new Uint8Array(4 * 4 * 4).fill(128),
      extraChunks: [
        { type: 'eXIf', data: enc.encode(`Exif\u0000\u0000${EXIF_CANARY}`) },
      ],
    });

    const validSources = [
      {
        kind: 'text',
        itemId: 'sel_txt_1',
        sourceId: 'doc_1',
        fullText: 'CANARY_BEFORE|ONLY_SELECTED_PART|CANARY_AFTER',
        selection: { mode: 'char_range', startChar: 14, endChar: 32 },
        hiddenFields: { secret: 'CANARY_HIDDEN_FIELD' },
        forbiddenCanaryTokens: [
          'CANARY_BEFORE',
          'CANARY_AFTER',
          'CANARY_HIDDEN_FIELD',
        ],
      },
      {
        kind: 'image',
        itemId: 'sel_img_1',
        sourceId: 'img_1.png',
        mimeType: 'image/png',
        imageBytes: Buffer.from(dirtyPng).toString('base64'),
        crop: { x: 1, y: 1, width: 2, height: 2 },
        forbiddenCanaryTokens: [EXIF_CANARY],
      },
    ];

    // Missing Idempotency-Key -> 400
    const missingIdem = await postSelectionGuard(
      req('/api/v1/selection-guard', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'if-match': '"v1"' },
        body: { projectId: 'proj_synth_pilot_a', sources: validSources },
      }),
    );
    expect(missingIdem.status).toBe(400);

    // Missing If-Match -> 412
    const missingIfMatch = await postSelectionGuard(
      req('/api/v1/selection-guard', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'idempotency-key': 'sel-no-ifmatch' },
        body: { projectId: 'proj_synth_pilot_a', sources: validSources },
      }),
    );
    expect(missingIfMatch.status).toBe(412);

    // Valid POST /api/v1/selection-guard -> 201 with cryptographic proof & 0 leaked bytes
    const createdRes = await postSelectionGuard(
      req('/api/v1/selection-guard', {
        method: 'POST',
        cookie: cookieA,
        headers: {
          'idempotency-key': 'sel-eval-001',
          'if-match': '"v1"',
        },
        body: { projectId: 'proj_synth_pilot_a', sources: validSources },
      }),
    );
    expect(createdRes.status).toBe(201);
    expect(createdRes.headers.get('etag')).toBe('"v1"');
    const createdJson = await createdRes.json();
    const bundleId = createdJson.data.bundle.bundleId as string;
    expect(createdJson.data.proof.proofStatus).toBe('proven_isolated');
    expect(createdJson.data.proof.outOfSelectionBytes).toBe(0);
    expect(createdJson.data.proof.hiddenFieldsBytes).toBe(0);
    expect(createdJson.data.proof.exifMetadataBytes).toBe(0);
    expect(createdJson.data.metrics.hiddenFieldBytes).toBe(0);
    expect(createdJson.data.metrics.imageMetadataBytes).toBe(0);
    expect(createdJson.data.bundle.items[0].emittedTextUtf8).toBe(
      'ONLY_SELECTED_PART',
    );
    const cleanPngBytes = Buffer.from(
      createdJson.data.bundle.items[1].emittedBase64,
      'base64',
    ).toString('latin1');
    expect(cleanPngBytes).not.toContain(EXIF_CANARY);
    expect(cleanPngBytes).not.toContain('eXIf');

    // G05 Uniform 404 on unauthorized_c vs nonexistent bundleId
    const unauthGet = await getSelectionGuardById(
      req(`/api/v1/selection-guard/${bundleId}`, { cookie: cookieC }),
      { params: Promise.resolve({ id: bundleId }) },
    );
    const missingGet = await getSelectionGuardById(
      req('/api/v1/selection-guard/selg_nonexistent_999', { cookie: cookieC }),
      { params: Promise.resolve({ id: 'selg_nonexistent_999' }) },
    );
    expect(unauthGet.status).toBe(404);
    expect(missingGet.status).toBe(404);
    expect(await unauthGet.text()).toBe(UNIFORM_NOT_FOUND_BODY);
    expect(await missingGet.text()).toBe(UNIFORM_NOT_FOUND_BODY);

    // Mobile per-item removal via PATCH /api/v1/selection-guard/:id
    const removedRes = await patchSelectionGuardById(
      req(`/api/v1/selection-guard/${bundleId}`, {
        method: 'PATCH',
        cookie: cookieA,
        headers: {
          'idempotency-key': 'sel-remove-001',
          'if-match': '"v1"',
        },
        body: { action: 'remove_item', itemId: 'sel_img_1' },
      }),
      { params: Promise.resolve({ id: bundleId }) },
    );
    expect(removedRes.status).toBe(200);
    expect(removedRes.headers.get('etag')).toBe('"v2"');
    const removedJson = await removedRes.json();
    expect(removedJson.data.bundle.items).toHaveLength(1);
    expect(removedJson.data.bundle.items[0].itemId).toBe('sel_txt_1');

    // Unprovable binary format -> 422 SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND + 0 outbound
    const failRes = await postSelectionGuard(
      req('/api/v1/selection-guard', {
        method: 'POST',
        cookie: cookieA,
        headers: {
          'idempotency-key': 'sel-fail-binary-001',
          'if-match': '"v1"',
        },
        body: {
          projectId: 'proj_synth_pilot_a',
          sources: [
            {
              kind: 'binary',
              sourceId: 'secret.pdf',
              mimeType: 'application/pdf',
              rawBytes: Buffer.from('%PDF-1.7 SECRET').toString('base64'),
            },
          ],
        },
      }),
    );
    expect(failRes.status).toBe(422);
    const failJson = await failRes.json();
    expect(failJson.code).toBe(SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND);
    expect(failJson.outboundBlocked).toBe(true);
    expect(failJson.outboundPayloadBytes).toBe(0);
    expect(failJson.outboundRequestsSent).toBe(0);
    expect(failJson.proof.proofStatus).toBe('unprovable_zero_outbound');
  });

  it('blocks /api/v1/campaigns and /api/v1/selection-guard mutations synchronously on live C01 control plane revocation', async () => {
    const ctrl = await ensureControlPlaneStarted({
      heartbeatIntervalMs: 30,
      defaultMaxHeartbeatAgeMs: 1500,
    });
    const cookieA = await loginCookie('approver_a');

    const revResp = await sendControlRevokeRequest(
      {
        host: ctrl.host,
        port: ctrl.port,
        controlAuthToken: ctrl.controlAuthToken,
      },
      {
        commandId: `cmd_w4s1_rev_${Date.now()}`,
        tenantId: 'tenant_synth_001',
        opportunityId: null,
        partitionKey: 'tenant_synth_001:*',
        actorId: 'approver_a',
        reason: 'user_stop_or_plan_only',
        tightenOnly: true,
        requestedAt: new Date().toISOString(),
      },
    );
    expect(revResp.ok).toBe(true);

    const blockedSel = await postSelectionGuard(
      req('/api/v1/selection-guard', {
        method: 'POST',
        cookie: cookieA,
        headers: {
          'idempotency-key': 'sel-revoked-001',
          'if-match': '"v1"',
        },
        body: {
          projectId: 'proj_synth_pilot_a',
          sources: [
            {
              kind: 'text',
              sourceId: 'doc_1',
              fullText: 'hello world',
              selection: { mode: 'char_range', startChar: 0, endChar: 5 },
            },
          ],
        },
      }),
    );
    expect(blockedSel.status).toBe(409);
    expect((await blockedSel.json()).code).toBe('CONTROL_EPOCH_STALE');
  });
});
