import { beforeEach, describe, expect, it } from 'vitest';
import { resetRuntimeState } from '@/http';
import { UNIFORM_NOT_FOUND_BODY } from '@/http/errors';
import { resetContinuityD2aG3Engine } from '@/domain/conversations/continuity-d2a-g3';
import { resetGrokSingleHopG4Adapter } from '@/delegation/grok-singlehop-g4';
import {
  GET as getCrossToolReview,
  POST as postCrossToolReview,
} from '../../../app/api/v1/cross-tool-review/route';
import { GET as getCrossToolReviewById } from '../../../app/api/v1/cross-tool-review/[id]/route';
import {
  GET as getGrokSingleHop,
  POST as postGrokSingleHop,
} from '../../../app/api/v1/grok-singlehop/route';
import { GET as getGrokSingleHopById } from '../../../app/api/v1/grok-singlehop/[id]/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

function authHeaders(
  extra: Record<string, string> = {},
  actorId = 'single_sme_owner',
): Record<string, string> {
  return createSignedAuthHeaders(actorId, {
    'x-opcorbit-tenant': 'tenant_synth_001',
    ...extra,
  });
}

describe('W4-S2 Authenticated API Routes (/api/v1/{cross-tool-review,grok-singlehop})', () => {
  beforeEach(() => {
    resetRuntimeState();
    resetContinuityD2aG3Engine();
    resetGrokSingleHopG4Adapter();
  });

  it('enforces P0-1 signed cookie auth (401 UNAUTHENTICATED_CLEAR_SCREEN + clearClientCache=true) and rejects spoofed actor headers', async () => {
    const calls = [
      () =>
        getCrossToolReview(
          new Request('http://localhost:3000/api/v1/cross-tool-review'),
        ),
      () =>
        getGrokSingleHop(
          new Request('http://localhost:3000/api/v1/grok-singlehop'),
        ),
      () =>
        postCrossToolReview(
          new Request('http://localhost:3000/api/v1/cross-tool-review', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-opcorbit-actor': 'single_sme_owner',
            },
            body: JSON.stringify({ action: 'create_review_request' }),
          }),
        ),
      () =>
        postGrokSingleHop(
          new Request('http://localhost:3000/api/v1/grok-singlehop', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-opcorbit-actor': 'single_sme_owner',
            },
            body: JSON.stringify({ action: 'submit_question' }),
          }),
        ),
    ];

    for (const invoke of calls) {
      const res = await invoke();
      expect(res.status).toBe(401);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
      expect(body.clearClientCache).toBe(true);
    }
  });

  it('enforces Idempotency-Key (400), If-Match (412), replay, 409 conflict, G05 uniform 404, US-137 provenance & US-136 412 version check', async () => {
    const provPayload = {
      action: 'record_provenance',
      operationId: 'op_w4_prov_001',
      projectId: 'proj_synth_pilot_a',
      sessionId: 'sess_cli_api_001',
      originChannel: 'cli_delegation',
      sourceToolId: 'codex-cli',
      originalThreadId: 'thr_main_001',
      handoffSummary: 'CLI 委派交接摘要',
      openItems: ['复核接口 412 语义'],
    };

    // Missing Idempotency-Key -> 400
    const noIdem = await postCrossToolReview(
      new Request('http://localhost:3000/api/v1/cross-tool-review', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v1"' }),
        body: JSON.stringify(provPayload),
      }),
    );
    expect(noIdem.status).toBe(400);
    expect(((await noIdem.json()) as Record<string, unknown>).code).toBe(
      'IDEMPOTENCY_KEY_REQUIRED',
    );

    // Missing If-Match -> 412
    const noIfMatch = await postCrossToolReview(
      new Request('http://localhost:3000/api/v1/cross-tool-review', {
        method: 'POST',
        headers: authHeaders({ 'idempotency-key': 'k-prov-1' }),
        body: JSON.stringify(provPayload),
      }),
    );
    expect(noIfMatch.status).toBe(412);
    expect(((await noIfMatch.json()) as Record<string, unknown>).code).toBe(
      'PRECONDITION_REQUIRED',
    );

    // Valid creation -> 201 + ETag "v2"
    const createdProvRes = await postCrossToolReview(
      new Request('http://localhost:3000/api/v1/cross-tool-review', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-prov-1',
          'if-match': '"v1"',
        }),
        body: JSON.stringify(provPayload),
      }),
    );
    expect(createdProvRes.status).toBe(201);
    expect(createdProvRes.headers.get('etag')).toBe('"v2"');
    const createdProvBody = (await createdProvRes.json()) as {
      data: { provenance: { provenanceId: string; nativeContinuityVerified: boolean } };
    };
    expect(createdProvBody.data.provenance.nativeContinuityVerified).toBe(false);

    // Replay same Idempotency-Key + same params -> X-Idempotency-Replayed: true
    const replayRes = await postCrossToolReview(
      new Request('http://localhost:3000/api/v1/cross-tool-review', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-prov-1',
          'if-match': '"v1"',
        }),
        body: JSON.stringify(provPayload),
      }),
    );
    expect(replayRes.status).toBe(201);
    expect(replayRes.headers.get('x-idempotency-replayed')).toBe('true');

    // Same Idempotency-Key + altered params -> 409 conflict
    const conflictRes = await postCrossToolReview(
      new Request('http://localhost:3000/api/v1/cross-tool-review', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-prov-1',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          ...provPayload,
          handoffSummary: '篡改后的摘要',
        }),
      }),
    );
    expect(conflictRes.status).toBe(409);

    // G05 Uniform 404: unauthorized_c probing pilot_a provenance vs nonexistent ID -> byte-identical 404
    const provId = createdProvBody.data.provenance.provenanceId;
    const unauthProbe = await getCrossToolReviewById(
      new Request(`http://localhost:3000/api/v1/cross-tool-review/${provId}`, {
        headers: authHeaders({}, 'unauthorized_c'),
      }),
      { params: Promise.resolve({ id: provId }) },
    );
    const missingProbe = await getCrossToolReviewById(
      new Request(
        'http://localhost:3000/api/v1/cross-tool-review/prov_does_not_exist',
        { headers: authHeaders({}, 'unauthorized_c') },
      ),
      { params: Promise.resolve({ id: 'prov_does_not_exist' }) },
    );
    expect(unauthProbe.status).toBe(404);
    expect(missingProbe.status).toBe(404);
    const unauthText = await unauthProbe.text();
    const missingText = await missingProbe.text();
    expect(unauthText).toBe(UNIFORM_NOT_FOUND_BODY);
    expect(missingText).toBe(UNIFORM_NOT_FOUND_BODY);

    // US-136: Create cross-tool review & verify 412 on version mismatch
    const reviewCreateRes = await postCrossToolReview(
      new Request('http://localhost:3000/api/v1/cross-tool-review', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-dtr-1',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'create_review_request',
          operationId: 'op_dtr_001',
          projectId: 'proj_synth_pilot_a',
          authorToolId: 'antigravity',
          authorSurface: 'desktop_tauri',
          authorModelId: 'gemini-neon',
          reviewerToolId: 'codex',
          reviewerSurface: 'cli',
          reviewerModelId: 'gpt-codex',
          sourceVersion: 2,
          selectionExcerpt: 'API 验收用选定稿件 V2',
        }),
      }),
    );
    expect(reviewCreateRes.status).toBe(201);
    const reviewCreateBody = (await reviewCreateRes.json()) as {
      data: { review: { reviewPairId: string; selectionDigestSha256: string } };
    };
    const reviewPairId = reviewCreateBody.data.review.reviewPairId;

    // Submit review with mismatched reviewVersion (1 !== 2) -> HTTP 412
    const mismatchRes = await postCrossToolReview(
      new Request('http://localhost:3000/api/v1/cross-tool-review', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-dtr-2',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'submit_tool_review',
          operationId: 'op_dtr_002',
          reviewPairId,
          toolId: 'codex',
          clientSurface: 'cli',
          reviewVersion: 1,
          verdict: 'approved',
        }),
      }),
    );
    expect(mismatchRes.status).toBe(412);
    expect(mismatchRes.headers.get('x-opcorbit-domain-error')).toBe(
      'VERSION_MISMATCH_412',
    );

    // Submit review with exact same version (2 === 2) -> 200
    const matchRes = await postCrossToolReview(
      new Request('http://localhost:3000/api/v1/cross-tool-review', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-dtr-3',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'submit_tool_review',
          operationId: 'op_dtr_003',
          reviewPairId,
          toolId: 'codex',
          clientSurface: 'cli',
          reviewVersion: 2,
          reviewedDigestSha256:
            reviewCreateBody.data.review.selectionDigestSha256,
          verdict: 'approved',
        }),
      }),
    );
    expect(matchRes.status).toBe(200);
  });

  it('enforces full US-153 (G4) Grok single-hop invariants over /api/v1/grok-singlehop (wrong-ID, stale-race, one-time adopt, zero callback/5th path)', async () => {
    // Attempt 1 (v1 -> v2)
    const sub1Res = await postGrokSingleHop(
      new Request('http://localhost:3000/api/v1/grok-singlehop', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-g4-1',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'submit_question',
          operationId: 'op_g4_sub_1',
          projectId: 'proj_synth_pilot_a',
          singleQuestionId: 'q_api_g4_01',
          returnAnchor: {
            projectId: 'proj_synth_pilot_a',
            threadId: 'thr_api_g4_01',
          },
          questionPrompt: '第一代次单跳问题',
        }),
      }),
    );
    expect(sub1Res.status).toBe(201);
    const sub1Body = (await sub1Res.json()) as {
      data: {
        question: {
          qaId: string;
          requestedCorrelationId: string;
          attemptId: string;
        };
      };
    };
    const q1 = sub1Body.data.question;

    // Attempt 2 supersedes Attempt 1 (v2 -> v3)
    const sub2Res = await postGrokSingleHop(
      new Request('http://localhost:3000/api/v1/grok-singlehop', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-g4-2',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'submit_question',
          operationId: 'op_g4_sub_2',
          projectId: 'proj_synth_pilot_a',
          singleQuestionId: 'q_api_g4_01',
          returnAnchor: {
            projectId: 'proj_synth_pilot_a',
            threadId: 'thr_api_g4_01',
          },
          questionPrompt: '第二代次新委托',
        }),
      }),
    );
    expect(sub2Res.status).toBe(201);
    const sub2Body = (await sub2Res.json()) as {
      data: {
        question: {
          qaId: string;
          requestedCorrelationId: string;
          attemptId: string;
        };
      };
    };
    const q2 = sub2Body.data.question;

    // Stale Attempt 1 returning first -> 409 STALE_ATTEMPT_ISOLATED (does NOT advance version or consume Attempt 2)
    const staleRes = await postGrokSingleHop(
      new Request('http://localhost:3000/api/v1/grok-singlehop', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-g4-3',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'receive_answer',
          operationId: 'op_g4_stale_1',
          qaId: q1.qaId,
          responseQuestionId: 'q_api_g4_01',
          responseCorrelationId: q1.requestedCorrelationId,
          responseAttemptId: q1.attemptId,
          responderBot: 'grok_bot',
          answerText: '旧尝试抢先返回',
        }),
      }),
    );
    expect(staleRes.status).toBe(409);
    expect(staleRes.headers.get('x-opcorbit-domain-error')).toBe(
      'STALE_ATTEMPT_ISOLATED',
    );

    // Wrong correlation ID against Attempt 2 -> 409 WRONG_QUESTION_ID_ISOLATED
    const wrongIdRes = await postGrokSingleHop(
      new Request('http://localhost:3000/api/v1/grok-singlehop', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-g4-4',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'receive_answer',
          operationId: 'op_g4_wrong_id',
          qaId: q2.qaId,
          responseQuestionId: 'q_api_g4_01',
          responseCorrelationId: 'corr_wrong_mismatched_999',
          responderBot: 'grok_bot',
          answerText: '错号注入答复',
        }),
      }),
    );
    expect(wrongIdRes.status).toBe(409);
    expect(wrongIdRes.headers.get('x-opcorbit-domain-error')).toBe(
      'WRONG_QUESTION_ID_ISOLATED',
    );

    // Forbidden callback attempt -> 403 CALLBACK_FORBIDDEN
    const cbRes = await postGrokSingleHop(
      new Request('http://localhost:3000/api/v1/grok-singlehop', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-g4-5',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'attempt_forbidden_side_effect',
          operationId: 'op_g4_cb_forbid',
          qaId: q2.qaId,
          attemptedAction: 'callback',
          target: 'https://callback.invalid/hook',
        }),
      }),
    );
    expect(cbRes.status).toBe(403);
    expect(cbRes.headers.get('x-opcorbit-domain-error')).toBe(
      'CALLBACK_FORBIDDEN',
    );

    // Valid answer for Attempt 2 (v3 -> v4)
    const ansRes = await postGrokSingleHop(
      new Request('http://localhost:3000/api/v1/grok-singlehop', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-g4-6',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'receive_answer',
          operationId: 'op_g4_ans_2',
          qaId: q2.qaId,
          responseQuestionId: 'q_api_g4_01',
          responseCorrelationId: q2.requestedCorrelationId,
          responseAttemptId: q2.attemptId,
          responderBot: 'grok_bot',
          answerText: '第二代次核验通过的答复',
        }),
      }),
    );
    expect(ansRes.status).toBe(200);

    // First adopt succeeds (v4 -> v5)
    const adopt1Res = await postGrokSingleHop(
      new Request('http://localhost:3000/api/v1/grok-singlehop', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-g4-7',
          'if-match': '"v4"',
        }),
        body: JSON.stringify({
          action: 'adopt_answer',
          operationId: 'op_g4_adopt_1',
          qaId: q2.qaId,
          returnAnchorThreadId: 'thr_api_g4_01',
        }),
      }),
    );
    expect(adopt1Res.status).toBe(200);

    // Second adopt with new Idempotency-Key -> 409 ALREADY_ADOPTED
    const adopt2Res = await postGrokSingleHop(
      new Request('http://localhost:3000/api/v1/grok-singlehop', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'k-g4-8',
          'if-match': '"v5"',
        }),
        body: JSON.stringify({
          action: 'adopt_answer',
          operationId: 'op_g4_adopt_2',
          qaId: q2.qaId,
          returnAnchorThreadId: 'thr_api_g4_01',
        }),
      }),
    );
    expect(adopt2Res.status).toBe(409);
    expect(adopt2Res.headers.get('x-opcorbit-domain-error')).toBe(
      'ALREADY_ADOPTED',
    );

    // GET by ID returns question + isolated events, and unauthorized_c gets uniform 404
    const getOk = await getGrokSingleHopById(
      new Request(`http://localhost:3000/api/v1/grok-singlehop/${q2.qaId}`, {
        headers: authHeaders(),
      }),
      { params: Promise.resolve({ id: q2.qaId }) },
    );
    expect(getOk.status).toBe(200);
    const getOkBody = (await getOk.json()) as {
      data: {
        question: { adoptedOnce: boolean; adoptionCount: number };
        isolatedEvents: Array<{ reasonCode: string }>;
      };
    };
    expect(getOkBody.data.question.adoptedOnce).toBe(true);
    expect(getOkBody.data.question.adoptionCount).toBe(1);
    expect(getOkBody.data.isolatedEvents.map((e) => e.reasonCode)).toEqual([
      'STALE_ATTEMPT_ISOLATED',
      'WRONG_QUESTION_ID_ISOLATED',
      'CALLBACK_FORBIDDEN',
    ]);

    const getUnauth = await getGrokSingleHopById(
      new Request(`http://localhost:3000/api/v1/grok-singlehop/${q2.qaId}`, {
        headers: authHeaders({}, 'unauthorized_c'),
      }),
      { params: Promise.resolve({ id: q2.qaId }) },
    );
    expect(getUnauth.status).toBe(404);
    expect(await getUnauth.text()).toBe(UNIFORM_NOT_FOUND_BODY);
  });
});
