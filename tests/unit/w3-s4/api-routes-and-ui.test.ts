import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sendControlRevokeRequest } from '@/control-plane';
import {
  computeTextSha256,
  resetAnnotationsP3Service,
} from '@/artifacts/annotations-p3';
import { resetEngineeringEvidenceP5Service } from '@/artifacts/engineering-evidence-p5';
import { resetArtifactVault } from '@/artifacts/vault-service';
import { resetReleaseStore } from '@/domain/releases';
import { resetRuntimeState } from '@/http';
import {
  ensureControlPlaneStarted,
  stopRuntimeControlPlane,
} from '@/http/integrated-adapters';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import {
  GET as getAnnotations,
  POST as postAnnotations,
} from '../../../app/api/v1/annotations/route';
import {
  GET as getAnnotationById,
  PATCH as patchAnnotationById,
} from '../../../app/api/v1/annotations/[id]/route';
import {
  GET as getSuites,
  POST as postSuites,
} from '../../../app/api/v1/annotations/suites/route';
import {
  GET as getEngineeringReview,
  POST as postEngineeringReview,
} from '../../../app/api/v1/engineering-review/route';
import {
  GET as getEngineeringReviewById,
  PATCH as patchEngineeringReviewById,
} from '../../../app/api/v1/engineering-review/[id]/route';
import { POST as postSession } from '../../../app/api/v1/session/route';

function makeReq(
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
    makeReq('/api/v1/session', {
      method: 'POST',
      body: { actorId, passcode: getSyntheticActorTestPasscode(actorId) },
    }),
  );
  expect(res.status).toBe(201);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

describe('Wave 3 Slot 4 — Authenticated /api/v1/{annotations,engineering-review}/** Routes & Quiet v4 Panel', () => {
  beforeEach(() => {
    delete process.env.OPCORBIT_ALLOW_TEST_ACTOR_HEADER;
    resetRuntimeState();
    const releaseStore = resetReleaseStore();
    const vault = resetArtifactVault(releaseStore);
    resetAnnotationsP3Service(vault);
    resetEngineeringEvidenceP5Service();
  });

  afterEach(async () => {
    await stopRuntimeControlPlane();
  });

  afterAll(async () => {
    await stopRuntimeControlPlane();
  });

  it('P0-1: rejects unauthenticated requests and spoofed x-opcorbit-actor header with 401 + clearClientCache', async () => {
    const spoofedHeaders = { 'x-opcorbit-actor': 'approver_a' };

    const r1 = await getAnnotations(
      makeReq('/api/v1/annotations', { headers: spoofedHeaders }),
    );
    expect(r1.status).toBe(401);
    const j1 = await r1.json();
    expect(j1.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(j1.clearClientCache).toBe(true);

    const r2 = await getEngineeringReview(
      makeReq('/api/v1/engineering-review', { headers: spoofedHeaders }),
    );
    expect(r2.status).toBe(401);
    const j2 = await r2.json();
    expect(j2.clearClientCache).toBe(true);

    const r3 = await getSuites(
      makeReq('/api/v1/annotations/suites', { headers: spoofedHeaders }),
    );
    expect(r3.status).toBe(401);
  });

  it('P1-7 + P3 HTTP Flow: enforces mandatory If-Match & Idempotency-Key across annotation creation, revision lost-anchor, re-select/re-sign, and suite consistency', async () => {
    const cookie = await loginCookie('reviewer_b');
    const approverCookie = await loginCookie('approver_a');

    // Initial GET returns ETag "v1"
    const listRes = await getAnnotations(
      makeReq('/api/v1/annotations', { cookie }),
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('etag')).toBe('"v1"');

    // Missing Idempotency-Key -> 400 IDEMPOTENCY_KEY_REQUIRED
    const noIdem = await postAnnotations(
      makeReq('/api/v1/annotations', {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v1"' },
        body: {
          action: 'create_annotation',
          deliverableId: 'deliv_opp_alpha_001',
          mediaKind: 'document_text',
          anchorSelector: 'offset:0..12',
          contentOffset: { startOffset: 0, endOffset: 12 },
          commentText: '测试缺幂等键',
        },
      }),
    );
    expect(noIdem.status).toBe(400);
    expect((await noIdem.json()).code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // Missing If-Match -> 412 PRECONDITION_REQUIRED
    const noIfMatch = await postAnnotations(
      makeReq('/api/v1/annotations', {
        method: 'POST',
        cookie,
        headers: { 'idempotency-key': 'k-no-ifmatch' },
        body: {
          action: 'create_annotation',
          deliverableId: 'deliv_opp_alpha_001',
          mediaKind: 'document_text',
          anchorSelector: 'offset:0..12',
          contentOffset: { startOffset: 0, endOffset: 12 },
          commentText: '测试缺 If-Match',
        },
      }),
    );
    expect(noIfMatch.status).toBe(412);
    expect((await noIfMatch.json()).code).toBe('PRECONDITION_REQUIRED');

    // Direct mutation attempt -> 403 FORBIDDEN_ACTION
    const directMut = await postAnnotations(
      makeReq('/api/v1/annotations', {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'k-forbid-mut',
        },
        body: {
          action: 'create_media_review',
          deliverableId: 'deliv_opp_alpha_001',
          usId: 'US-074',
          mediaKind: 'screenshot_region',
          anchorSelector: 'bbox:24,48,360,120',
          questionOrFinding: '修改截图文字',
          handbackInstructionForOriginalTool: '原工具修改',
          attemptDirectMutation: true,
        },
      }),
    );
    expect(directMut.status).toBe(403);

    // Valid creation -> 201 + ETag "v2"
    const createPayload = {
      action: 'create_annotation',
      deliverableId: 'deliv_opp_alpha_001',
      mediaKind: 'document_text',
      anchorSelector: 'offset:0..12',
      contentOffset: { startOffset: 0, endOffset: 12 },
      commentText: '请确认标题版本号准确',
    };
    const created = await postAnnotations(
      makeReq('/api/v1/annotations', {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'k-create-1',
        },
        body: createPayload,
      }),
    );
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('"v2"');
    const createdJson = await created.json();
    const annId = createdJson.data.annotation.record.annotationId as string;

    // Replay same Idempotency-Key + identical params -> exact replay
    const replayed = await postAnnotations(
      makeReq('/api/v1/annotations', {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'k-create-1',
        },
        body: createPayload,
      }),
    );
    expect(replayed.status).toBe(201);
    expect(replayed.headers.get('x-idempotency-replayed')).toBe('true');

    // Reuse same Idempotency-Key with altered params -> 409 CONFLICT
    const conflict = await postAnnotations(
      makeReq('/api/v1/annotations', {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v2"',
          'idempotency-key': 'k-create-1',
        },
        body: { ...createPayload, commentText: '篡改了批注内容' },
      }),
    );
    expect(conflict.status).toBe(409);

    // Revise deliverable to v2 -> invalidates anchor -> triggers ANCHOR_LOST_RESELECT_REQUIRED
    const revised = await postAnnotations(
      makeReq('/api/v1/annotations', {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': '"v2"',
          'idempotency-key': 'k-revise-v2',
        },
        body: {
          action: 'revise_deliverable',
          deliverableId: 'deliv_opp_alpha_001',
          newVersion: 2,
          newContentUtf8: '全新 v2 内容，所有原锚点位置已经完全改变！',
          originalToolRevisionRef: 'doc-editor-v2',
        },
      }),
    );
    expect(revised.status).toBe(200);
    const revJson = await revised.json();
    expect(revJson.data.revision.errorCodeIfBlocked).toBe(
      'ANCHOR_LOST_RESELECT_REQUIRED',
    );
    expect(revJson.data.revision.lostAnchorAnnotationIds).toContain(annId);

    // GET /api/v1/annotations/[id] returns updated ETag "v2" for the annotation
    const annGet = await getAnnotationById(
      makeReq(`/api/v1/annotations/${annId}`, { cookie }),
      { params: Promise.resolve({ id: annId }) },
    );
    expect(annGet.status).toBe(200);
    expect(annGet.headers.get('etag')).toBe('"v2"');

    // PATCH /api/v1/annotations/[id] reselect & versioned re-sign
    const resigned = await patchAnnotationById(
      makeReq(`/api/v1/annotations/${annId}`, {
        method: 'PATCH',
        cookie,
        headers: {
          'if-match': '"v2"',
          'idempotency-key': 'k-resign-1',
        },
        body: {
          action: 'reselect_resign',
          newAnchorSelector: 'offset:0..10',
          contentOffset: { startOffset: 0, endOffset: 10 },
          expectedDeliverableVersion: 2,
          resignConfirmed: true,
        },
      }),
      { params: Promise.resolve({ id: annId }) },
    );
    expect(resigned.status).toBe(200);
    const resignedJson = await resigned.json();
    expect(resignedJson.data.annotation.record.anchorStatus).toBe('reattached');
    expect(resignedJson.data.annotation.record.versionedResignRequired).toBe(
      false,
    );

    // US-127 Suite POST: consistent bundle succeeds, mixed bundle returns 409
    const boardEtag = (
      await getAnnotations(makeReq('/api/v1/annotations', { cookie }))
    ).headers.get('etag')!;

    const mixedSuite = await postSuites(
      makeReq('/api/v1/annotations/suites', {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': boardEtag,
          'idempotency-key': 'k-suite-mix',
        },
        body: {
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          releaseId: 'rel_alpha_001',
          artifacts: [
            {
              artifactId: 'art_mix_1',
              artifactKind: 'brand_onepager_04',
              version: 2,
              evidenceVersion: 1,
              policyEpoch: 1,
              sha256Digest: computeTextSha256('a'),
              byteLength: 100,
              approvalStatus: 'approved_internal_only',
            },
            {
              artifactId: 'art_mix_2',
              artifactKind: 'audit_pack',
              version: 1,
              evidenceVersion: 1,
              policyEpoch: 1,
              sha256Digest: computeTextSha256('b'),
              byteLength: 100,
              approvalStatus: 'approved_internal_only',
            },
          ],
        },
      }),
    );
    expect(mixedSuite.status).toBe(409);

    const goodSuite = await postSuites(
      makeReq('/api/v1/annotations/suites', {
        method: 'POST',
        cookie: approverCookie,
        headers: {
          'if-match': boardEtag,
          'idempotency-key': 'k-suite-ok',
        },
        body: {
          projectId: 'proj_synth_pilot_a',
          opportunityId: 'opp_alpha_001',
          releaseId: 'rel_alpha_001',
          artifacts: [
            {
              artifactId: 'art_ok_1',
              artifactKind: 'brand_onepager_04',
              version: 2,
              evidenceVersion: 2,
              policyEpoch: 1,
              sha256Digest: computeTextSha256('ok-1'),
              byteLength: 100,
              approvalStatus: 'approved_internal_only',
            },
            {
              artifactId: 'art_ok_2',
              artifactKind: 'audit_pack',
              version: 2,
              evidenceVersion: 2,
              policyEpoch: 1,
              sha256Digest: computeTextSha256('ok-2'),
              byteLength: 100,
              approvalStatus: 'approved_internal_only',
            },
          ],
        },
      }),
    );
    expect(goodSuite.status).toBe(201);
    const goodSuiteJson = await goodSuite.json();
    expect(goodSuiteJson.data.bundleVersionConsistent).toBe(true);
  });

  it('P1-7 + P5 HTTP Flow: enforces read-only no-execution guard, secret rejection, 3-state separation, and G05 Uniform 404', async () => {
    const cookie = await loginCookie('approver_a');
    const unauthCookie = await loginCookie('unauthorized_c');

    // G05 byte-identical 404 for unauthorized beta board vs nonexistent board
    const unauthGet = await getEngineeringReviewById(
      makeReq('/api/v1/engineering-review/eer_beta_seed_002', {
        cookie: unauthCookie,
      }),
      { params: Promise.resolve({ id: 'eer_beta_seed_002' }) },
    );
    const missingGet = await getEngineeringReviewById(
      makeReq('/api/v1/engineering-review/eer_nonexistent_999', {
        cookie: unauthCookie,
      }),
      { params: Promise.resolve({ id: 'eer_nonexistent_999' }) },
    );
    expect(unauthGet.status).toBe(404);
    expect(missingGet.status).toBe(404);
    expect(await unauthGet.text()).toBe(await missingGet.text());

    // Forbidden execution command on PATCH -> 403 FORBIDDEN_ACTION
    const execBlocked = await patchEngineeringReviewById(
      makeReq('/api/v1/engineering-review/eer_alpha_seed_001', {
        method: 'PATCH',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'k-p5-exec',
        },
        body: {
          action: 'trigger_deploy',
          command: 'kubectl apply -f prod.yaml',
        },
      }),
      { params: Promise.resolve({ id: 'eer_alpha_seed_001' }) },
    );
    expect(execBlocked.status).toBe(403);
    expect((await execBlocked.json()).message).toContain(
      'ENGINEERING_EXECUTION_FORBIDDEN',
    );

    // Raw secret on POST -> 422
    const secretBlocked = await postEngineeringReview(
      makeReq('/api/v1/engineering-review', {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'k-p5-sec',
        },
        body: {
          projectId: 'proj_synth_pilot_a',
          title: '含 GitHub Token 证据',
          workspaceId: 'ws_alpha',
          repoSlug: 'zanehu-ai/opcorbit-harness',
          branchName: 'feat/x',
          commitSha: 'abcdef1',
          stage: 'modified',
          evidenceSummary: `token ${['ghp', '1234567890abcdefghijklmnop'].join('_')} leaked`,
        },
      }),
    );
    expect(secretBlocked.status).toBe(422);
    expect((await secretBlocked.json()).message).toContain(
      'UNSANITIZED_SECRET_OR_RAW_LOG_REJECTED',
    );

    // Stage conflation (merged + claimDeployed=true) -> 422
    const conflated = await patchEngineeringReviewById(
      makeReq('/api/v1/engineering-review/eer_alpha_seed_001', {
        method: 'PATCH',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'k-p5-conf',
        },
        body: {
          action: 'update_stage',
          stage: 'merged',
          commitSha: 'deb5d5e',
          prNumber: 142,
          claimDeployed: true,
          evidenceSummary: '试图将合入伪装为上线',
        },
      }),
      { params: Promise.resolve({ id: 'eer_alpha_seed_001' }) },
    );
    expect(conflated.status).toBe(422);
    expect((await conflated.json()).message).toContain(
      'STAGE_CONFLATION_FORBIDDEN',
    );

    // Valid transition to deployed with explicit deploymentRef -> 200
    const deployed = await patchEngineeringReviewById(
      makeReq('/api/v1/engineering-review/eer_alpha_seed_001', {
        method: 'PATCH',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'k-p5-dep',
        },
        body: {
          action: 'update_stage',
          stage: 'deployed',
          commitSha: 'deb5d5e',
          prNumber: 142,
          deploymentRef: 'deploy-prod-20261228-009',
          deploymentEnvironment: 'prod-cn',
          evidenceSummary: '已验证生产环境部署完成',
        },
      }),
      { params: Promise.resolve({ id: 'eer_alpha_seed_001' }) },
    );
    expect(deployed.status).toBe(200);
    const deployedJson = await deployed.json();
    expect(deployedJson.data.board.stageState.isMerged).toBe(true);
    expect(deployedJson.data.board.stageState.isDeployed).toBe(true);
    expect(deployedJson.data.board.review.deploymentRef).toBe(
      'deploy-prod-20261228-009',
    );
  });

  it('P0-2: C01 live control-plane revocation synchronously blocks P3 & P5 mutations with 409 CONTROL_EPOCH_STALE', async () => {
    const ctrl = await ensureControlPlaneStarted({
      heartbeatIntervalMs: 30,
      defaultMaxHeartbeatAgeMs: 250,
    });
    const cookie = await loginCookie('approver_a');

    const revResp = await sendControlRevokeRequest(
      {
        host: ctrl.host,
        port: ctrl.port,
        controlAuthToken: ctrl.controlAuthToken,
      },
      {
        commandId: `cmd_w3s4_rev_${Date.now()}`,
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

    const blockedP3 = await postAnnotations(
      makeReq('/api/v1/annotations', {
        method: 'POST',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'k-c01-p3',
        },
        body: {
          action: 'create_annotation',
          deliverableId: 'deliv_opp_alpha_001',
          mediaKind: 'document_text',
          anchorSelector: 'offset:0..10',
          contentOffset: { startOffset: 0, endOffset: 10 },
          commentText: '撤权后应被同步拦截',
        },
      }),
    );
    expect(blockedP3.status).toBe(409);
    expect((await blockedP3.json()).code).toBe('CONTROL_EPOCH_STALE');

    const blockedP5 = await patchEngineeringReviewById(
      makeReq('/api/v1/engineering-review/eer_alpha_seed_001', {
        method: 'PATCH',
        cookie,
        headers: {
          'if-match': '"v1"',
          'idempotency-key': 'k-c01-p5',
        },
        body: {
          action: 'confirm_baseline',
          expectedWorkspaceId: 'ws_opcorbit_mac48g_alpha',
          expectedCommitSha: 'deb5d5e',
        },
      }),
      { params: Promise.resolve({ id: 'eer_alpha_seed_001' }) },
    );
    expect(blockedP5.status).toBe(409);
    expect((await blockedP5.json()).code).toBe('CONTROL_EPOCH_STALE');
  });

  it('Quiet v4 UI: AnnotationsEngineeringPanel uses Quiet v4 tokens, sends If-Match/Idempotency-Key, handles revocation wipe, and never exposes execution buttons', () => {
    const panelPath = path.resolve(
      process.cwd(),
      'features/deliverables/AnnotationsEngineeringPanel.tsx',
    );
    const source = fs.readFileSync(panelPath, 'utf8');

    expect(source).toContain("'use client'");
    expect(source).toContain('var(--bg)');
    expect(source).toContain('var(--chrome)');
    expect(source).toContain('var(--panel)');
    expect(source).toContain("fontVariantNumeric: 'tabular-nums'");
    expect(source).toContain('defaultScopedCache.subscribeRevocation');
    expect(source).toContain("'if-match'");
    expect(source).toContain("'idempotency-key'");
    expect(source).toContain('ANCHOR_LOST_RESELECT_REQUIRED');
    expect(source).toContain('bundleVersionConsistent: true');
    expect(source).toContain('insufficient_evidence');
    expect(source).toContain('已合入 · 未上线 (merged)');
    expect(source).toContain('已核验上线 (deployed)');
    // Ensure client component never imports runtime node:crypto modules
    expect(source).not.toContain('node:crypto');
  });
});
