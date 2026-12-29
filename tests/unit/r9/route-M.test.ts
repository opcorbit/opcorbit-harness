import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../../app/api/v1/deliverables/[id]/approve/route';
import type { StoredArtifactEntry } from '@/artifacts';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  getDeliverableStore,
  type ManagedDeliverableDraft,
  type ServerApprovalReceipt,
} from '@/domain/marketing';
import {
  CorePersistenceUnavailableError,
  DurableVersionConflictError,
  getRuntimeState,
  resetRuntimeState,
  withCorePersistenceTransaction,
  type CorePersistenceTx,
} from '@/http';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

let disturbOriginalOnCloneRead = false;

vi.mock('@/http/errors', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/http/errors')>();
  return {
    ...actual,
    apiSuccessResponse: (params: Parameters<typeof actual.apiSuccessResponse>[0]) => {
      const response = actual.apiSuccessResponse(params);
      if (disturbOriginalOnCloneRead) {
        const clone = response.clone.bind(response);
        response.clone = () => {
          const branch = clone();
          const json = branch.json.bind(branch);
          branch.json = async () => {
            const body: unknown = await json();
            // Model the original becoming unreadable after the clone is consumed.
            await response.arrayBuffer();
            return body;
          };
          return branch;
        };
      }
      return response;
    },
  };
});

vi.mock('@/http/core-persistence', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/http/core-persistence')>(),
  ensureCoreStateHydratedFromPg: vi.fn(async () => false),
  withCorePersistenceTransaction: vi.fn(),
}));

const tenantId = 'tenant_synth_001';
const projectId = 'proj_synth_pilot_a';
const reviewerActorId = 'reviewer_b';
const recordedAt = '2026-12-01T10:01:02.000Z';
const headlines = ['内部评审', 'Review "scope"', 'Line 1\nLine 2', 'Résumé / 🧾'];

function fixture(index: number) {
  const version = 1 + index % 4;
  const evidenceVersion = 1 + Math.floor(index / 4) % 4;
  const policyEpoch = 1 + Math.floor(index / 16) % 4;
  const controlEpoch = 1 + Math.floor(index / 64) % 4;
  const title = headlines[Math.floor(index / 256) % 4]!;
  const draftId = `drf_r9m_${index}`;
  const releaseId = 'rel_r9m_local';
  const opportunityId = 'opp_r9m_local';
  const operationId = `operation-r9m-${index}`;
  const idempotencyKey = `idem-r9m-${index}`;
  const requestId = `req-r9m-first-${index}`;
  const markdown = `${title}\nEvidence revision: ${evidenceVersion}`;
  const digest = createHash('sha256').update(markdown).digest('hex');
  const selfReview = version % 2 === 0;
  const approverActorId = selfReview ? reviewerActorId : 'approver_a';
  const sodMode = selfReview ? 'single_person_self_review' : 'two_person';
  const artifactId = version % 2 ? null : `art_r9m_${index}`;
  const bytes = new TextEncoder().encode(markdown);
  const stagedArtifactEntry: StoredArtifactEntry | null = artifactId === null ? null : {
    record: {
      artifactId, tenantId, projectId, opportunityId, releaseId, version, evidenceVersion, policyEpoch,
      artifactKind: 'brand_onepager_04',
      sha256Digest: digest,
      byteLength: bytes.length,
      storageZone: 'isolated_immutable_vault',
      approvalStatus: 'approved_internal_only',
      externalDistributionForbidden: true,
      createdAt: recordedAt,
    },
    bytes,
    visibleToOperator: true,
    originalReleaseEpoch: controlEpoch,
    controlEpoch,
    sessionId: null,
    supersededByArtifactId: null,
    revokedAt: null,
    revocationReason: null,
  };

  const receipt: ServerApprovalReceipt = {
    receiptId: `appr_rcpt_r9m_${index}`,
    tenantId,
    projectId,
    opportunityId,
    resourceType: 'deliverable_draft',
    resourceId: draftId,
    releaseId,
    version,
    expectedRenderedSha256: digest,
    approverActorId,
    reviewerActorId,
    sodMode,
    selfReviewMarker: selfReview,
    policyEpoch,
    controlEpoch,
    operationId,
    idempotencyKey,
    recordedAt,
  };
  const draft: ManagedDeliverableDraft = {
    record: {
      draftId, tenantId, projectId, opportunityId, releaseId,
      artifactId, version, evidenceVersion, policyEpoch, title,
      status: 'draft_pending_review',
      sections: [{ sectionKey: 'service_overview', heading: title, bodyMarkdown: markdown }],
      renderedSha256: digest,
      externalDistributionForbidden: true,
      returnReason: null,
      reviewerActorId: null,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
    },
    markdown,
    visibleToOperator: true,
    priorDraftId: null,
    revisionIntent: null,
    requiredChanges: [],
    approvalDecision: null,
    stage03HistoryInherited: false,
  };
  const approved: ManagedDeliverableDraft = {
    ...draft,
    record: {
      ...draft.record, status: 'approved_internal_only', reviewerActorId, updatedAt: recordedAt,
    },
    approvalDecision: {
      decisionId: `dec_r9m_${index}`,
      receiptId: receipt.receiptId,
      approverActorId, reviewerActorId, sodMode, selfReviewMarker: selfReview,
      approvedVersion: version,
      approvedRenderedSha256: digest,
      controlEpoch,
      approvedAt: recordedAt,
    },
  };
  const body = {
    operationId,
    projectId,
    expectedRenderedSha256: digest,
    ...(selfReview ? { ifMatchVersion: version } : {}),
    ...(policyEpoch % 2 ? { expectedPolicyEpoch: policyEpoch } : { policyEpoch }),
    expectedControlEpoch: controlEpoch,
    smeSinglePersonModeEnabled: selfReview,
    requestSinglePersonSelfReview: selfReview,
    singlePersonModeOptInAt: selfReview ? '2026-12-01T09:30:00.000Z' : null,
    stage1Confirmation: {
      confirmationId: 'confirm-r9m-first', actorId: reviewerActorId, stage: 1,
      actionSummary: `Review: ${title}`, confirmedAt: '2026-12-01T10:00:00.000Z',
    },
    stage2Confirmation: {
      confirmationId: 'confirm-r9m-second', actorId: reviewerActorId, stage: 2,
      actionSummary: `Sign revision ${version}`, confirmedAt: '2026-12-01T10:01:00.000Z',
    },
  };
  const expected = {
    ok: true,
    status: 200,
    requestId,
    operationId,
    meta: {
      workRev: evidenceVersion, planRev: 1, graphRev: 1, nodeRev: 1, policyEpoch, controlEpoch,
      allowedActions: ['download_artifact', 'verify_reopen'],
      blockingReasons: ['external_distribution_forbidden'],
    },
    data: {
      deliverable: approved,
      approvalSigned: true,
      approvalReceipt: receipt,
      serverReceipt: receipt,
      externalMessagesSent: 0,
    },
  };

  return {
    body, expected, draft, approved, receipt, stagedArtifactEntry, requestId, idempotencyKey, operationId,
    version, evidenceVersion, policyEpoch, controlEpoch, title, draftId, releaseId, opportunityId,
  };
}

type ApprovalCase = ReturnType<typeof fixture>;

function approve(
  example: ApprovalCase,
  headers: Record<string, string>,
  options: { requestId?: string; body?: string; ifMatch?: string; idempotencyKey?: string } = {},
) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set('x-request-id', options.requestId ?? example.requestId);
  requestHeaders.set('idempotency-key', options.idempotencyKey ?? example.idempotencyKey);
  if (options.ifMatch !== undefined || example.body.ifMatchVersion === undefined) {
    requestHeaders.set('if-match', options.ifMatch ?? `"v${example.version}"`);
  }
  return POST(
    new Request(`http://r9m.invalid/api/v1/deliverables/${example.draftId}/approve`, {
      method: 'POST',
      headers: requestHeaders,
      body: options.body ?? JSON.stringify(example.body),
    }),
    { params: Promise.resolve({ id: example.draftId }) },
  );
}

function arrange(example: ApprovalCase) {
  const store = getDeliverableStore();
  const runtime = getRuntimeState();
  const events: string[] = [];
  const lookup = vi.spyOn(store, 'lookupDraftConstantWork').mockReturnValue({
    foundAndAuthorized: true, value: structuredClone(example.draft), workTag: 'synthetic-r9m-lookup',
  });
  let liveEpoch = example.controlEpoch;
  vi.spyOn(runtime.controlPlane, 'getControlEpoch').mockImplementation(() => liveEpoch);
  const assertAllowed = vi.spyOn(runtime, 'assertMutationAllowedSync').mockImplementation(
    (_tenant, _opportunity, expectedEpoch) => {
      if (expectedEpoch !== liveEpoch) {
        throw new ControlRevocationError('REVOKED', 'stale test epoch', {
          partitionKey: example.opportunityId,
          expectedEpoch: expectedEpoch ?? 0,
          observedEpoch: liveEpoch,
          heartbeatAgeMs: 0,
        });
      }
    },
  );
  const stage = vi.spyOn(store, 'acceptDeliverableVersion').mockImplementation(() => {
    events.push('stage');
    return structuredClone({
      ok: true as const,
      draft: example.approved,
      approvalReceipt: example.receipt,
      stagedArtifactEntry: example.stagedArtifactEntry,
    });
  });
  const publish = vi.spyOn(store, 'publishApprovedDraft').mockImplementation(() => {
    events.push('publish');
  });
  const record = vi.spyOn(runtime, 'recordIdempotency');
  const release = vi.spyOn(runtime, 'releaseIdempotencyInFlight');
  const tx = {
    reserveIdempotencyInFlight: vi.fn<CorePersistenceTx['reserveIdempotencyInFlight']>(async () => {
      events.push('reserve');
      return { kind: 'reserved' };
    }),
    lockReleaseForUpdate: vi.fn<CorePersistenceTx['lockReleaseForUpdate']>(async () => {
      events.push('lock release');
      return null;
    }),
    assertDeliverableDraftMutableForApproval: vi.fn<CorePersistenceTx['assertDeliverableDraftMutableForApproval']>(async () => {
      events.push('lock draft');
      return null;
    }),
    upsertDeliverableDraft: vi.fn<CorePersistenceTx['upsertDeliverableDraft']>(async () => {
      events.push('upsert draft');
    }),
    insertApprovalReceipt: vi.fn<CorePersistenceTx['insertApprovalReceipt']>(async () => {
      events.push('insert receipt');
    }),
    finalizeIdempotency: vi.fn<CorePersistenceTx['finalizeIdempotency']>(async () => {
      events.push('finalize');
    }),
    assertApprovalReplayStillValid: vi.fn<CorePersistenceTx['assertApprovalReplayStillValid']>(async () => {
      events.push('validate replay');
    }),
  };
  let beforeCommit = async () => {};
  const transaction: Pick<CorePersistenceTx, keyof typeof tx> = tx;
  const run = vi.mocked(withCorePersistenceTransaction).mockReset().mockImplementation(async (_runtime, callback) => {
    events.push('begin');
    // The route receives only the transaction operations exercised by this suite.
    await callback(transaction as CorePersistenceTx);
    expect(publish).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    await beforeCommit();
    events.push('commit');
    return true;
  });

  return {
    lookup, assertAllowed, stage, publish, record, release, tx, events, run,
    advanceControlEpoch() { liveEpoch++; },
    beforeCommit(action: () => Promise<void>) { beforeCommit = action; },
  };
}

const writeOrder = ['stage', 'begin', 'reserve', 'lock release', 'lock draft', 'upsert draft', 'insert receipt', 'finalize', 'commit', 'publish'];

async function checkFirstAndReplay(example: ApprovalCase, headers: Record<string, string>) {
  const { stage, publish, record, tx, events, run } = arrange(example);
  try {
    const first = await approve(example, headers);
    expect(first.status).toBe(200);
    expect(Object.fromEntries(first.headers)).toStrictEqual({
      'cache-control': 'no-store',
      'content-type': 'application/json',
      etag: `"v${example.version}"`,
      'x-request-id': example.requestId,
    });
    expect(events).toStrictEqual(writeOrder);
    expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      draftId: example.draftId,
      projectId,
      ifMatchVersion: example.version,
      expectedRenderedSha256: example.receipt.expectedRenderedSha256,
      expectedPolicyEpoch: example.policyEpoch,
      expectedControlEpoch: example.controlEpoch,
      currentControlEpoch: example.controlEpoch,
      operationId: example.operationId,
      idempotencyKey: example.idempotencyKey,
      requestSinglePersonSelfReview: example.receipt.selfReviewMarker,
      stage1Confirmation: example.body.stage1Confirmation,
      stage2Confirmation: example.body.stage2Confirmation,
      stageOnly: true,
    }));
    expect(tx.lockReleaseForUpdate).toHaveBeenCalledExactlyOnceWith(example.releaseId);
    expect(tx.assertDeliverableDraftMutableForApproval).toHaveBeenCalledExactlyOnceWith(example.draftId, example.version);
    expect(tx.upsertDeliverableDraft).toHaveBeenCalledExactlyOnceWith(example.approved, {
      enforceMonotonicUpdate: true, stagedArtifactEntry: example.stagedArtifactEntry,
    });
    expect(tx.insertApprovalReceipt).toHaveBeenCalledExactlyOnceWith(example.receipt, {
      skipParentReleaseUpsert: true,
    });
    const expectedRecord = {
      tenantId,
      actorId: reviewerActorId,
      scope: `deliverables:${example.draftId}:approve`,
      idempotencyKey: example.idempotencyKey,
      operationId: example.operationId,
      paramsHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      expectedVersion: example.version,
      outcomeStatus: 'completed',
      status: 200,
      body: example.expected,
      etagVersion: example.version,
      createdAt: recordedAt,
    };
    expect(tx.finalizeIdempotency).toHaveBeenCalledExactlyOnceWith(expectedRecord);
    expect(record).toHaveBeenCalledExactlyOnceWith(expectedRecord);
    expect(publish).toHaveBeenCalledExactlyOnceWith(example.approved, example.receipt, example.stagedArtifactEntry);

    const wasUsed = first.bodyUsed;
    const firstBody: unknown = await first.json().catch((cause: unknown) => {
      throw new Error(`first read after commit (bodyUsed=${wasUsed})`, { cause });
    });
    expect(wasUsed).toBe(false);
    expect(firstBody).toStrictEqual(example.expected);
    const replay = await approve(example, headers, { requestId: 'req-r9m-repeat' });
    await checkReplay(replay, example.expected);
    expect(run).toHaveBeenCalledTimes(1);
    expect(events).toStrictEqual(writeOrder);
  } finally {
    vi.restoreAllMocks();
  }
}

async function checkReplay(replay: Response, expectedBody: unknown, status = 200) {
  expect(replay.status).toBe(status);
  expect(Object.fromEntries(replay.headers)).toStrictEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-idempotency-replayed': 'true',
  });
  expect(replay.bodyUsed).toBe(false);
  await expect(replay.json()).resolves.toStrictEqual(expectedBody);
}

describe('deliverable approval receipts', () => {
  let headers: Record<string, string>;
  beforeEach(() => {
    disturbOriginalOnCloneRead = false;
    const runtime = resetRuntimeState({ authSecret: randomBytes(32).toString('hex') });
    headers = createSignedAuthHeaders(reviewerActorId, {}, runtime);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normal control returns a committed receipt and a memory replay', async () => {
    await checkFirstAndReplay(fixture(0), headers);
  });

  it('keeps the first receipt readable after clone-read stream loss and replays consistently', async () => {
    disturbOriginalOnCloneRead = true;
    const semanticCases = new Set<string>();
    for (let index = 0; index < 1024; index++) {
      const example = fixture(index);
      const { version, evidenceVersion, policyEpoch, controlEpoch, title } = example;
      semanticCases.add(JSON.stringify([version, evidenceVersion, policyEpoch, controlEpoch, title]));
      await checkFirstAndReplay(example, headers);
    }
    expect(semanticCases.size).toBe(1024);
    console.log(`R9M_CASES=${semanticCases.size}`);
  }, 45_000);

  it('returns the durable replay status and body, with a live check before replay and no new write', async () => {
    disturbOriginalOnCloneRead = true;
    const example = fixture(33);
    const { tx, events, assertAllowed, publish, record, release } = arrange(example);
    const persisted = { ...example.expected, requestId: 'req-r9m-stored', status: 202 };
    tx.reserveIdempotencyInFlight.mockImplementation(async (reservation) => {
      events.push('reserve');
      return {
        kind: 'replay',
        record: {
          ...reservation,
          idempotencyKey: example.idempotencyKey,
          outcomeStatus: 'completed',
          runId: null,
          auditEventId: null,
          status: 202,
          body: persisted,
          createdAt: recordedAt,
        },
      };
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await checkReplay(await approve(example, headers), persisted, 202);
    }
    expect(assertAllowed.mock.calls).toStrictEqual([
      [tenantId, null, example.controlEpoch], [tenantId, example.opportunityId, example.controlEpoch],
      [tenantId, null, example.controlEpoch], [tenantId, example.opportunityId, example.controlEpoch],
    ]);
    expect(tx.assertApprovalReplayStillValid).toHaveBeenCalledTimes(2);
    expect(tx.assertApprovalReplayStillValid).toHaveBeenLastCalledWith({
      tenantId, opportunityId: example.opportunityId, expectedControlEpoch: example.controlEpoch,
      draftId: example.draftId, releaseId: example.releaseId,
    });
    expect(events).toStrictEqual([
      'stage', 'begin', 'reserve', 'validate replay', 'commit',
      'stage', 'begin', 'reserve', 'validate replay', 'commit',
    ]);
    expect(publish).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(2);

    tx.assertApprovalReplayStillValid.mockRejectedValueOnce(new DurableVersionConflictError(
      409, 'CONFLICT_PARAMS_OR_INVALIDATED', 'synthetic durable replay blocked',
    ));
    const blocked = await approve(example, headers);
    expect(blocked.status).toBe(409);
    expect(blocked.headers.get('x-idempotency-replayed')).toBeNull();
    await expect(blocked.json()).resolves.toMatchObject({
      code: 'CONFLICT_PARAMS_OR_INVALIDATED', message: 'synthetic durable replay blocked',
    });
    expect(tx.finalizeIdempotency).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(3);
  });

  it('does not publish or retry a failed commit and still returns the mapped error', async () => {
    disturbOriginalOnCloneRead = true;
    const example = fixture(31);
    const { beforeCommit, events, publish, record, release, run } = arrange(example);
    beforeCommit(async () => { throw new CorePersistenceUnavailableError('synthetic commit failure'); });
    const response = await approve(example, headers);
    expect(response.status).toBe(503);
    expect(Object.fromEntries(response.headers)).toStrictEqual({
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'x-opcorbit-error-reason': 'PG_CORE_PERSISTENCE_UNAVAILABLE',
      'x-request-id': example.requestId,
    });
    await expect(response.json()).resolves.toStrictEqual({
      ok: false, status: 503, code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message: 'synthetic commit failure', requestId: example.requestId,
      operationId: example.operationId, clearClientCache: false,
    });
    expect(events).toStrictEqual(writeOrder.slice(0, -2));
    expect(run).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('retains early guards and rejects stale or altered repeats without a write', async () => {
    const example = fixture(0);
    const { advanceControlEpoch, lookup, stage, events, run } = arrange(example);
    const checks = [
      { requestHeaders: {}, options: {}, status: 401, code: 'UNAUTHENTICATED_CLEAR_SCREEN' },
      { options: { body: '{' }, status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
      { options: { body: JSON.stringify({ ...example.body, expectedControlEpoch: undefined }) }, status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
      { options: { body: JSON.stringify({ ...example.body, externalSend: true }) }, status: 403, code: 'EXTERNAL_SEND_FORBIDDEN' },
      { options: { idempotencyKey: ' ' }, status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' },
      { options: { ifMatch: 'W/"v1"' }, status: 412, code: 'PRECONDITION_VERSION_MISMATCH' },
    ];
    for (const check of checks) {
      const response = await approve(example, check.requestHeaders ?? headers, check.options);
      expect(response.status).toBe(check.status);
      await expect(response.json()).resolves.toMatchObject({ ok: false, status: check.status, code: check.code });
    }
    const notFound = {
      ok: false,
      status: 404,
      code: 'RESOURCE_NOT_FOUND',
      message: 'Resource not found',
      requestId: example.requestId,
    } as const;
    lookup.mockReturnValueOnce({
      foundAndAuthorized: false, error: notFound,
      serializedBody: JSON.stringify(notFound), workTag: 'synthetic-r9m-hidden',
    });
    const hidden = await approve(example, headers);
    expect(hidden.status).toBe(404);
    expect(Object.fromEntries(hidden.headers)).toStrictEqual({
      'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8',
    });
    await expect(hidden.json()).resolves.toStrictEqual(notFound);
    expect(stage).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    const first = await approve(example, headers);
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toStrictEqual(example.expected);
    const wrongVersion = await approve(example, headers, { ifMatch: '"v2"' });
    expect(wrongVersion.status).toBe(412);
    await expect(wrongVersion.json()).resolves.toMatchObject({ code: 'PRECONDITION_VERSION_MISMATCH' });
    const changed = await approve(example, headers, {
      body: JSON.stringify({ ...example.body, expectedRenderedSha256: '1'.repeat(64) }),
    });
    expect(changed.status).toBe(409);
    await expect(changed.json()).resolves.toMatchObject({ code: 'CONFLICT_PARAMS_OR_INVALIDATED' });

    lookup.mockReturnValueOnce({
      foundAndAuthorized: true,
      value: { ...example.draft, record: { ...example.draft.record, status: 'invalidated' } },
      workTag: 'synthetic-r9m-invalidated',
    });
    const invalidated = await approve(example, headers);
    expect(invalidated.status).toBe(409);
    await expect(invalidated.json()).resolves.toMatchObject({
      code: 'CONFLICT_PARAMS_OR_INVALIDATED', clearClientCache: true,
    });

    advanceControlEpoch();
    const stale = await approve(example, headers);
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({ code: 'CONTROL_EPOCH_STALE', clearClientCache: true });
    expect(events).toStrictEqual(writeOrder);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
