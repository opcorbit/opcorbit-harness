import { randomBytes, randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import {
  resetCapturePriorityService,
  type StoredQuickCapture,
} from '@/domain/daily/capture-priority-p6-opt';
import { resetRuntimeState } from '@/http';
import { GET, POST } from '../../../app/api/v1/captures/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

const cloneFault = vi.hoisted(() => ({ enabled: false, reads: 0 }));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  class FaultInjectingNextResponse extends actual.NextResponse {
    static override json<JsonBody>(body: JsonBody, init?: ResponseInit) {
      const response = actual.NextResponse.json(body, init);
      if (cloneFault.enabled) {
        const cloneResponse = response.clone.bind(response);
        Object.defineProperty(response, 'clone', {
          value() {
            const copy = cloneResponse();
            const readJson = copy.json.bind(copy);
            const readText = copy.text.bind(copy);
            async function disturbAfter<T>(readCopy: () => Promise<T>): Promise<T> {
              const value = await readCopy();
              cloneFault.reads++;
              // Emulate the stream becoming disturbed after the clone has been read.
              if (!response.bodyUsed) await response.text();
              return value;
            }
            return Object.defineProperties(copy, {
              json: { value: () => disturbAfter(readJson) },
              text: { value: () => disturbAfter(readText) },
            });
          },
        });
      }
      return response;
    }
  }
  return { ...actual, NextResponse: FaultInjectingNextResponse };
});

afterEach(() => {
  cloneFault.enabled = false;
  cloneFault.reads = 0;
  vi.restoreAllMocks();
});

const projectId = 'proj_synth_pilot_a';
const tenantId = 'tenant_synth_001';
const actorId = 'single_sme_owner';
const endpoint = 'https://r9p.invalid/api/v1/captures';
const timestamp = '2026-12-28T09:00:00.000Z';
const businessDate = '2026-12-28';

type Mutation = { action: string; [field: string]: unknown };

function scenario() {
  const runtime = resetRuntimeState({ authSecret: randomBytes(32).toString('hex') });
  const service = resetCapturePriorityService();
  const sessionHeaders = createSignedAuthHeaders(actorId, {}, runtime);
  const recordIdempotency = vi.spyOn(runtime, 'recordIdempotency');
  const unreadable: string[] = [];
  let completed = 0;

  function request(
    payload: Mutation | string,
    headers: Record<string, string> = {},
    authHeaders = sessionHeaders,
  ) {
    return new Request(endpoint, {
      method: 'POST',
      headers: { ...authHeaders, ...headers },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
  }

  async function mutate<T>(payload: Mutation, status: 200 | 201, expectedData: unknown) {
    const idempotencyKey = randomUUID();
    const operationId = randomUUID();
    const requestId = randomUUID();
    const replayRequestId = randomUUID();
    const version = completed + 2;
    const headers = { 'idempotency-key': idempotencyKey, 'if-match': `"v${version - 1}"` };
    const parameters = { ...payload, operationId };
    const first = await POST(request(parameters, { ...headers, 'x-request-id': requestId }));

    expect(first.status).toBe(status);
    expect(first.statusText).toBe('');
    expect(Object.fromEntries(first.headers)).toEqual({
      'cache-control': 'no-store',
      'content-type': 'application/json',
      etag: `"v${version}"`,
      'x-request-id': requestId,
    });
    // The route must finish its single domain mutation and receipt write before returning.
    expect(service.getTenantVersion(tenantId)).toBe(version);
    expect(recordIdempotency).toHaveBeenCalledTimes(++completed);
    const record = recordIdempotency.mock.lastCall?.[0];
    expect(record).toEqual({
      tenantId, actorId, operationId, idempotencyKey, status,
      scope: `captures:${tenantId}:${payload.action}`,
      paramsHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      etagVersion: version,
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      body: expect.any(Object),
    });
    const expectedReceipt = {
      ok: true, status, requestId, operationId,
      meta: {
        workRev: version, planRev: 1, graphRev: 1, nodeRev: 1,
        policyEpoch: runtime.getTenantPolicyEpoch(tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(tenantId, null),
        allowedActions: [
          'quick_capture', 'classify_captures', 'confirm_classification',
          'undo_classification', 'morning_verify', 'compute_priority_order',
        ],
        blockingReasons: [],
      },
      data: expectedData,
    };

    // Keep exercising the whole matrix on the original route so replay is verified on red too.
    const bodyUsed = first.bodyUsed;
    const firstRead = await first.json().then(
      (body: unknown) => ({ ok: true as const, body }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (firstRead.ok) {
      expect(bodyUsed).toBe(false);
      expect(firstRead.body).toEqual(expectedReceipt);
      expect(firstRead.body).toEqual(record?.body);
    } else {
      unreadable.push(`${payload.action} bodyUsed=${bodyUsed}, ${String(firstRead.error)}`);
    }

    // The original If-Match is now stale. Replay still returns the recorded receipt.
    const replay = await POST(request(parameters, { ...headers, 'x-request-id': replayRequestId }));
    expect(replay.status).toBe(status);
    expect(replay.statusText).toBe('');
    expect(Object.fromEntries(replay.headers)).toEqual({
      'cache-control': 'no-store',
      'content-type': 'application/json',
      etag: `"v${version}"`,
      'x-idempotency-replayed': 'true',
      'x-request-id': replayRequestId,
    });
    expect(replay.bodyUsed).toBe(false);
    const replayBody = await replay.json() as { data: T };
    expect(replayBody).toEqual(expectedReceipt);
    expect(replayBody).toEqual(record?.body);
    expect(service.getTenantVersion(tenantId)).toBe(version);
    expect(recordIdempotency).toHaveBeenCalledTimes(completed);
    return replayBody.data;
  }

  function expectReadable() {
    expect(
      unreadable.length,
      `Unreadable first receipts: ${unreadable.length}/${completed}; ` +
        `clone reads: ${cloneFault.reads}; ${unreadable[0] ?? ''}`,
    ).toBe(0);
  }

  return { runtime, service, recordIdempotency, sessionHeaders, request, mutate, expectReadable };
}

function captureInput(rawContent: string): Mutation {
  return { action: 'quick_capture', projectId, rawContent, capturedAt: timestamp };
}

function expectedCapture(fields: Partial<StoredQuickCapture>) {
  return {
    capture: expect.objectContaining({
      tenantId, projectId, actorId, capturedAt: timestamp,
      webFetchRequestsMade: 0,
      modelInferenceRunsOnCapture: 0,
      ...fields,
    }),
  };
}

it('reads the original response in the ordinary clone lifetime', async () => {
  const { mutate, expectReadable } = scenario();
  await mutate(
    captureInput('整理交付验收意见'),
    201,
    expectedCapture({ rawContent: '整理交付验收意见', lifecycleState: 'captured_raw' }),
  );
  expectReadable();
});

it('disturbs the original stream after reading its clone', async () => {
  cloneFault.enabled = true;
  const original = NextResponse.json({ rawContent: '核对纸张样品' });
  expect(original.bodyUsed).toBe(false);
  expect(await original.clone().json()).toEqual({ rawContent: '核对纸张样品' });
  expect(cloneFault.reads).toBe(1);
  expect(original.bodyUsed).toBe(true);
  await expect(original.json()).rejects.toThrow(TypeError);
});

it('reads first receipts and replays after clone disturbance for 1024 distinct business inputs', async () => {
  cloneFault.enabled = true;
  const { mutate, expectReadable } = scenario();
  const topics = [
    '跟进报价', '复核交付', '整理模板', '梳理商机',
    '核对账款', '安排回访', '比较样品', '更新风险记录',
  ];
  const subjects = ['纸张', '木材', '布料', '填料', '玻璃', '模具', '涂料', '包装'];
  const surfaces = ['mobile_quick_bar', 'mac_desktop', 'inbox_capture', 'web_shortcut'] as const;
  const referenceKinds = ['验收单', '对账单', '版本记录', '会议纪要'];
  const semantics = new Set<string>();
  const expectedSemantics = new Set<string>();

  for (const topic of topics) {
    for (const subject of subjects) {
      for (const sourceSurface of surfaces) {
        for (const label of referenceKinds) {
          const rawContent = `${topic}："${subject}"\n请保留原文 📝`;
          const url = `https://synthetic.invalid/reference/${encodeURIComponent(label)}`;
          const lazyLinks = [{ url, label }];
          const storedLinks = [{ url, label, fetched: false as const, fetchPolicy: 'inert_reference_only' as const }];
          const { capture } = await mutate<{ capture: StoredQuickCapture }>(
            { ...captureInput(`  ${rawContent}  `), sourceSurface, lazyLinks },
            201,
            expectedCapture({ rawContent, sourceSurface, lazyLinks: storedLinks, lifecycleState: 'captured_raw' }),
          );
          expectedSemantics.add(JSON.stringify([rawContent, sourceSurface, label]));
          semantics.add(JSON.stringify([capture.rawContent, capture.sourceSurface, capture.lazyLinks[0]?.label]));
        }
      }
    }
  }

  expect(expectedSemantics.size).toBe(1024);
  expect(semantics).toEqual(expectedSemantics);
  console.info(`R9P_CASES=${semantics.size}`);
  expectReadable();
}, 60_000);

it('checks the other eight mutation branches and GET against the in-memory workspace', async () => {
  cloneFault.enabled = true;
  const { mutate, expectReadable, sessionHeaders, service } = scenario();
  const { capture } = await mutate<{ capture: StoredQuickCapture }>(
    captureInput('明天确认包装报价'),
    201,
    expectedCapture({ rawContent: '明天确认包装报价', lifecycleState: 'captured_raw' }),
  );
  const { captureId, undoToken } = capture;
  const scope = {
    grantId: randomUUID(), scope: 'capture_session_only', projectId,
    allowCrossProjectMemory: false, grantedByActorId: actorId, grantedAt: timestamp,
  };
  await mutate({
    action: 'classify_captures', projectId, captureIds: [captureId],
    modelClassificationAuthorized: true, scopedMemoryGrant: scope, classifiedAt: timestamp,
  }, 200, {
    classification: expect.objectContaining({
      classifiedCount: 1, unclearPendingCount: 0, webFetchRequestsMade: 0,
      memoryGrantId: scope.grantId,
      captures: [expect.objectContaining({ captureId, suggestedCategory: 'followup_todo' })],
    }),
  });

  const { capture: confirmed } = await mutate<{ capture: StoredQuickCapture }>({
    action: 'confirm_classification', projectId, captureId, confirmedAt: timestamp,
  }, 200, {
    ...expectedCapture({ captureId, lifecycleState: 'confirmed', confirmedCategory: 'followup_todo' }),
    todoCreatedNow: true, handedTo03Now: false,
  });
  expect(confirmed.createdTodoId).toEqual(expect.any(String));
  await mutate({
    action: 'undo_classification', projectId, captureId, undoToken, undoneAt: timestamp,
  }, 200, {
    ...expectedCapture({
      captureId, lifecycleState: 'undone', confirmedCategory: null,
      createdTodoId: null, undoneAt: timestamp,
    }),
    restoredTodoId: confirmed.createdTodoId,
  });
  await mutate({
    action: 'reclassify_capture', projectId, captureId, newCategory: 'deliverable_feedback',
    reasonNote: '归档为样品验收反馈',
  }, 200, expectedCapture({
    captureId, suggestedCategory: 'deliverable_feedback', classificationRationale: '归档为样品验收反馈',
  }));

  const conclusionId = 'conclusion_packaging';
  const evidenceId = 'evidence_packaging';
  const yesterdayDigest = randomBytes(32).toString('hex');
  const currentDigest = randomBytes(32).toString('hex');
  await mutate({
    action: 'morning_verify', projectId, businessDate, checkedAt: timestamp,
    conclusions: [{
      conclusionId, projectId, title: '包装报价', yesterdayJudgment: '旧样品价格',
      capturedAt: timestamp, sourceVersionRef: 'quote-v1', sourceVersionUrl: '/quote?v=1',
      evidenceId, evidenceDigestSha256: yesterdayDigest,
    }],
    currentEvidence: [{
      evidenceId, currentVersionRef: 'quote-v2', currentDigestSha256: currentDigest,
      currentSummary: '改用再生纸', observedAt: timestamp,
    }],
  }, 201, {
    verificationReport: expect.objectContaining({
      businessDate, confirmedCount: 0, conflictCount: 1, missingEvidenceCount: 0,
      sourceMutated: false, externalTaskStarted: false,
      items: [expect.objectContaining({ conclusionId, status: 'conflict_needs_verification' })],
    }),
  });
  const reviewDate = '2026-12-30';
  await mutate({
    action: 'assign_verification_followup', projectId, businessDate,
    conclusionId, supplementOwnerActorId: actorId, reviewDate,
  }, 200, {
    item: expect.objectContaining({ conclusionId, supplementOwnerActorId: actorId, reviewDate }),
  });

  const tasks = [
    { itemId: 'proof', title: '复核打样', urgencyScore: 90 },
    { itemId: 'visit', title: '安排回访', urgencyScore: 30 },
  ].map((task) => ({
    ...task, projectId, projectDisplayName: '合成包装项目', originItemUrl: '/projects/tasks',
    readiness: 'ready_today', rationaleHint: '本周交付',
  }));
  const priority = (itemIds: string[]) => ({
    priorityView: expect.objectContaining({
      businessDate, agentRunsInitiated: 0, waitingBlockedList: [],
      todayActionList: itemIds.map((itemId, index) => expect.objectContaining({ itemId, rank: index + 1 })),
    }),
  });
  await mutate({
    action: 'compute_priority_order', businessDate, tasks, generatedAt: timestamp,
  }, 201, priority(['proof', 'visit']));
  await mutate({
    action: 'reorder_priority', businessDate, orderedItemIds: ['visit', 'proof'],
  }, 200, priority(['visit', 'proof']));

  const snapshot = await GET(new Request(
    `${endpoint}?projectId=${projectId}&businessDate=${businessDate}`,
    { headers: sessionHeaders },
  ));
  expect(snapshot.status).toBe(200);
  expect(snapshot.headers.get('etag')).toBe('"v10"');
  expect(snapshot.bodyUsed).toBe(false);
  expect(await snapshot.json()).toMatchObject({
    data: {
      version: 10,
      captures: [expect.objectContaining({ captureId, suggestedCategory: 'deliverable_feedback' })],
      morningVerification: {
        items: [expect.objectContaining({ conclusionId, reviewDate })],
      },
      ...priority(['visit', 'proof']),
    },
  });
  expect(service.getTenantVersion(tenantId)).toBe(10);
  expectReadable();
});

it('preserves validation, idempotency conflicts, domain errors and the write fence', async () => {
  cloneFault.enabled = true;
  const { mutate, runtime, service, request, recordIdempotency, expectReadable } = scenario();
  const payload = captureInput('核对包装样品');
  const valid = { 'idempotency-key': randomUUID(), 'if-match': '"v1"' };
  const failures = [
    [request(payload, valid, {}), 401, 'UNAUTHENTICATED_CLEAR_SCREEN'],
    [request('{', valid), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
    [request(captureInput(''), valid), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
    [request({ ...payload, projectId: 'proj_synthetic_unknown' }, valid), 404, 'NOT_FOUND'],
    [request(payload, { 'if-match': '"v1"' }), 400, 'IDEMPOTENCY_KEY_REQUIRED'],
    [request(payload, { 'idempotency-key': randomUUID() }), 412, 'PRECONDITION_REQUIRED'],
    [request(payload, { ...valid, 'if-match': 'W/"v1"' }), 412, 'PRECONDITION_VERSION_MISMATCH'],
    [request(payload, { ...valid, 'if-match': '"v8"' }), 412, 'PRECONDITION_VERSION_MISMATCH'],
    [request(captureInput('   '), valid), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
    [request({
      action: 'classify_captures', projectId, captureIds: ['capture_missing'],
      modelClassificationAuthorized: false, scopedMemoryGrant: null,
    }, valid), 403, 'FORBIDDEN_ACTION'],
    [request({
      action: 'reclassify_capture', projectId,
      captureId: 'capture_missing', newCategory: 'followup_todo',
    }, valid), 404, 'NOT_FOUND'],
  ] as const;
  const notFoundBodies = new Set<string>();
  for (const [input, status, code] of failures) {
    const result = await POST(input);
    expect(result.status).toBe(status);
    expect(result.bodyUsed).toBe(false);
    const text = await result.text();
    expect(JSON.parse(text)).toMatchObject({ code });
    if (status === 404) notFoundBodies.add(text);
  }
  expect(notFoundBodies).toEqual(new Set(['{"code":"NOT_FOUND","message":"Resource not found"}']));
  expect(service.getTenantVersion(tenantId)).toBe(1);
  expect(recordIdempotency).not.toHaveBeenCalled();

  await mutate(payload, 201, expectedCapture({ rawContent: '核对包装样品' }));
  expectReadable();
  const saved = recordIdempotency.mock.lastCall?.[0];
  if (!saved) throw new Error('Missing idempotency receipt');
  const conflict = await POST(request(captureInput('改为核对验收单'), {
    'idempotency-key': saved.idempotencyKey, 'if-match': '"v2"',
  }));
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ code: 'CONFLICT_PARAMS_OR_INVALIDATED' });

  runtime.controlPlane.bumpControlEpoch(tenantId, null);
  const revoked = await POST(request(payload, { ...valid, 'if-match': '"v2"' }));
  expect(revoked.status).toBe(409);
  expect(await revoked.json()).toMatchObject({ code: 'CONTROL_EPOCH_STALE' });
  expect(service.getTenantVersion(tenantId)).toBe(2);
  expect(recordIdempotency).toHaveBeenCalledTimes(1);
});

it('propagates a receipt write failure after the mutation without retrying it', async () => {
  const { request, service, recordIdempotency } = scenario();
  const failure = new Error('Synthetic idempotency write failure');
  recordIdempotency.mockImplementationOnce(() => { throw failure; });
  const input = request(captureInput('补齐验收单'), {
    'idempotency-key': randomUUID(), 'if-match': '"v1"',
  });
  await expect(POST(input)).rejects.toBe(failure);
  expect(service.getTenantVersion(tenantId)).toBe(2);
  expect(recordIdempotency).toHaveBeenCalledTimes(1);
});
