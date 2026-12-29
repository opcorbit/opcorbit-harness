import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Stage04ControlledRenderInput } from '@contracts/deliverables';
import type { ThreeFieldReleasePayload } from '@contracts/releases';
import { ArtifactVaultService } from '@/artifacts';
import { DeliverableStore, type ManagedDeliverableDraft } from '@/domain/marketing';
import { ReleaseStore } from '@/domain/releases';
import {
  CorePersistenceUnavailableError,
  DurableVersionConflictError,
  RuntimeState,
  type CorePersistenceTx,
  type RuntimeInboxItem,
  type StoredIdempotencyRecord,
} from '@/http';
import { GET, POST } from '../../../app/api/v1/deliverables/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

type DraftTransaction = Pick<
  CorePersistenceTx,
  'reserveIdempotencyInFlight' | 'upsertDeliverableDraft' | 'upsertInboxItem' | 'finalizeIdempotency'
>;

const seams = vi.hoisted(() => ({
  runtime: vi.fn<() => RuntimeState>(),
  releases: vi.fn<() => ReleaseStore>(),
  deliverables: vi.fn<() => DeliverableStore>(),
  hydrate: vi.fn<(runtime: RuntimeState) => Promise<void>>(),
  transact: vi.fn<(runtime: RuntimeState, work: (tx: DraftTransaction) => Promise<void>) => Promise<boolean>>(),
  loseClonedBodyAtCommit: false,
  clonedBodiesRead: new Set<Response>(),
}));

vi.mock('@/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/http')>()),
  getRuntimeState: seams.runtime,
  ensureCoreStateHydratedFromPg: seams.hydrate,
  withCorePersistenceTransaction: seams.transact,
}));

vi.mock('@/domain/releases', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/domain/releases')>()),
  getReleaseStore: seams.releases,
}));

vi.mock('@/domain/marketing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/domain/marketing')>()),
  getDeliverableStore: seams.deliverables,
}));

vi.mock('next/server', async (importOriginal) => {
  const next = await importOriginal<typeof import('next/server')>();

  class NextResponse extends next.NextResponse {
    static override json<JsonBody>(body: JsonBody, init?: ResponseInit) {
      const response = next.NextResponse.json(body, init);
      if (seams.loseClonedBodyAtCommit) {
        const clone = response.clone.bind(response);
        Object.defineProperty(response, 'clone', {
          value() {
            const twin = clone();
            const read = twin.json.bind(twin);
            Object.defineProperty(twin, 'json', {
              async value() {
                const payload: unknown = await read();
                seams.clonedBodiesRead.add(response);
                return payload;
              },
            });
            return twin;
          },
        });
      }
      return response;
    }
  }

  return { ...next, NextResponse };
});

const endpoint = 'https://synthetic.invalid/api/v1/deliverables';
const issuedAt = '2026-12-28T05:02:00.000Z';
const requestedAt = '2026-12-28T05:05:00.000Z';
const tenantId = 'tenant_synth_001';
const projectId = 'proj_synth_pilot_a';
const opportunityId = 'opp_alpha_001';
const reviewerId = 'reviewer_b';
const approverId = 'approver_a';

function transaction(tx: DraftTransaction, beforeCommit: () => void = () => {}) {
  return async (_runtime: RuntimeState, work: (tx: DraftTransaction) => Promise<void>) => {
    await work(tx);
    beforeCommit();
    // Consume the original only after its clone was parsed, as if the stream
    // became disturbed while the transaction was finishing.
    for (const original of seams.clonedBodiesRead) {
      if (!original.bodyUsed) await original.arrayBuffer();
    }
    seams.clonedBodiesRead.clear();
    return true;
  };
}

function fixture() {
  const runtime = new RuntimeState({ authSecret: randomBytes(32).toString('hex') });
  const releases = new ReleaseStore();
  const vault = new ArtifactVaultService(releases);
  const store = new DeliverableStore(releases, vault);

  const approver = runtime.getActor(approverId);
  if (!approver) throw new Error('Missing synthetic approver');
  releases.supplementOpportunityEvidence({
    actor: approver,
    opportunityId,
    sourceTitle: '合成角色证明',
    excerpt: '业务负责人角色已证实。',
    verifiesBuyerRole: true,
    now: '2026-12-28T05:00:00.000Z',
  });
  runtime.controlPlane.bumpControlEpoch(tenantId, opportunityId);

  const tx = {
    reserveIdempotencyInFlight: vi.fn<DraftTransaction['reserveIdempotencyInFlight']>()
      .mockResolvedValue({ kind: 'reserved' }),
    upsertDeliverableDraft: vi.fn<DraftTransaction['upsertDeliverableDraft']>()
      .mockResolvedValue(undefined),
    upsertInboxItem: vi.fn<DraftTransaction['upsertInboxItem']>()
      .mockResolvedValue(undefined),
    finalizeIdempotency: vi.fn<DraftTransaction['finalizeIdempotency']>()
      .mockResolvedValue(undefined),
  } satisfies DraftTransaction;
  const publishDraft = vi.spyOn(store, 'publishGeneratedDraft');
  const publishInbox = vi.spyOn(runtime, 'publishInboxItem');
  const recordIdempotency = vi.spyOn(runtime, 'recordIdempotency');
  const commit = vi.fn();
  seams.runtime.mockReturnValue(runtime);
  seams.releases.mockReturnValue(releases);
  seams.deliverables.mockReturnValue(store);
  seams.transact.mockImplementation(transaction(tx, commit));

  const issue = (fields: ThreeFieldReleasePayload, index: number) => {
    const release = releases.issueDigestBoundRelease({
      actor: approver,
      tenantId,
      projectId,
      opportunityId,
      fields,
      checklist: {
        serviceNameApproved: true,
        requiredInputsApproved: true,
        deliverableScopeApproved: true,
        expiresAtReviewed: true,
      },
      reviewerActorId: reviewerId,
      stage1Confirmation: {
        confirmationId: 'conf_r9j_stage1',
        actorId: approverId,
        stage: 1,
        actionSummary: '确认三字段',
        confirmedAt: '2026-12-28T05:01:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_r9j_stage2',
        actorId: reviewerId,
        stage: 2,
        actionSummary: '复核放行',
        confirmedAt: issuedAt,
      },
      now: issuedAt,
    });
    if (!release.ok) throw new Error(release.message);

    const body = {
      draftId: `drf_r9j_${index}`,
      tenantId,
      projectId,
      opportunityId,
      releaseId: release.release.record.releaseId,
      threeFieldValueDigest: release.release.record.threeFieldValueDigest,
      approvedFields: fields,
      evidenceVersion: 2,
      policyEpoch: release.release.record.policyEpoch,
      rawOpportunitySourceAttached: false,
      rawEvidenceExcerptsAttached: false,
      stage04ReadOnlyBoundary: true,
      requestedByActorId: reviewerId,
      requestedAt,
      operationId: `op_r9j_${index}`,
    } satisfies Stage04ControlledRenderInput & { operationId: string };
    const idempotencyKey = randomUUID();
    const requestId = `req_r9j_${index}`;
    const authHeaders = createSignedAuthHeaders(reviewerId, {}, runtime);
    function request(
      payload: unknown = body,
      options: { replay?: boolean; key?: boolean; authenticated?: boolean } = {},
    ) {
      const headers = new Headers(options.authenticated === false ? {} : authHeaders);
      headers.set('x-request-id', options.replay ? `${requestId}_retry` : requestId);
      if (options.key !== false) headers.set('idempotency-key', idempotencyKey);
      return new Request(endpoint, { method: 'POST', headers, body: JSON.stringify(payload) });
    }
    return { body, idempotencyKey, requestId, request };
  };

  return { runtime, vault, store, issue, tx, commit, publishDraft, publishInbox, recordIdempotency };
}

type DraftCase = ReturnType<ReturnType<typeof fixture>['issue']>;

const services = ['库存盘点', '订单复核', '门店巡检', '设备交接', '装箱核对', '仓库轮班', '采购归档', '工单分类'];
const inputLists = [
  ['交接清单'],
  ['巡检表', '现场备注'],
  ['工单摘要', '任务分组', '标签索引'],
  ['表单 “甲”', '路径 A\\B'],
  ['库存快照', '已脱敏分类'],
  ['归档目录', '复核模板'],
  ['状态记录', '指派表'],
  ['例外项', '质量统计', '抽样说明'],
];
const scopeSubjects = ['文档模板', '操作清单', '角色指引', '交接摘要'];
const scopeLimits = ['仅供内部评阅', '仅含已完成事项', '仅记录本期工作', '仅覆盖当前项目'];
const simpleFields = {
  serviceName: '资料核对',
  requiredInputs: ['交接清单'],
  deliverableScope: '操作清单，仅供内部评阅',
};

function expectedReceipt(draftCase: DraftCase) {
  const { body, requestId } = draftCase;
  const fields = body.approvedFields;
  const title = `${fields.serviceName} · 品牌单页（内部审阅 v1）`;
  const inboxItems = [reviewerId, approverId].map((recipientActorId) => ({
    inboxId: `inb_drf_${body.draftId}_${recipientActorId}`,
    tenantId,
    projectId,
    recipientActorId,
    sourceResourceType: 'deliverable_draft',
    sourceResourceId: body.draftId,
    sourceVersion: 1,
    category: 'approval_required',
    title: `待复核交付件：${title}`,
    summary: '品牌单页 v1（仅内部审阅），请核对摘要后决定核准或退回。',
    isRead: false,
    closed: false,
    approvalSigned: false,
    revokedAt: null,
    createdAt: requestedAt,
  } satisfies RuntimeInboxItem));
  return {
    ok: true,
    status: 201,
    requestId,
    operationId: body.operationId,
    meta: {
      workRev: 2,
      planRev: 1,
      graphRev: 1,
      nodeRev: 1,
      policyEpoch: body.policyEpoch,
      controlEpoch: 2,
      allowedActions: ['return_for_revision', 'approve_internal_only'],
      blockingReasons: ['pending_independent_human_review'],
    },
    data: {
      deliverable: expect.objectContaining({
        record: expect.objectContaining({
          draftId: body.draftId,
          releaseId: body.releaseId,
          tenantId,
          projectId,
          opportunityId,
          version: 1,
          status: 'draft_pending_review',
          title,
          evidenceVersion: 2,
          policyEpoch: body.policyEpoch,
          externalDistributionForbidden: true,
          createdAt: requestedAt,
        }),
        stage03HistoryInherited: false,
      }),
      inboxItem: inboxItems[0],
      inboxItems,
    },
  };
}

function expectCreatedHeaders(response: Response, requestId: string) {
  expect(response.status).toBe(201);
  expect(Object.fromEntries(response.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    etag: '"v1"',
    'x-request-id': requestId,
  });
}

function expectReplayHeaders(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.bodyUsed).toBe(false);
  expect(Object.fromEntries(response.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-idempotency-replayed': 'true',
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  seams.loseClonedBodyAtCommit = false;
  seams.clonedBodiesRead.clear();
  seams.hydrate.mockResolvedValue(undefined);
});

describe('deliverables collection receipt', () => {
  it('returns a readable first receipt with normal streams', async () => {
    const f = fixture();
    const c = f.issue(simpleFields, 0);
    const first = await POST(c.request());
    expectCreatedHeaders(first, c.requestId);
    expect(first.bodyUsed).toBe(false);
    const json: unknown = await first.json();
    expect(json).toEqual(expectedReceipt(c));

    const replay = await POST(c.request(c.body, { replay: true }));
    expectReplayHeaders(replay, 201);
    expect(await replay.json()).toEqual(json);

    const conflict = await POST(c.request({ ...c.body, visibleToOperator: false }));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      operationId: c.body.operationId,
    });

    const list = await GET(new Request(endpoint, { headers: c.request().headers }));
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({
      data: {
        deliverables: expect.arrayContaining([expect.objectContaining({
          record: expect.objectContaining({ draftId: c.body.draftId }),
          controlEpoch: 2,
          inboxId: `inb_drf_${c.body.draftId}_${reviewerId}`,
          inboxSourceVersion: 1,
        })]),
      },
    });
    expect(f.commit).toHaveBeenCalledTimes(1);

    const nextDraft = c.request({
      ...c.body,
      draftId: 'drf_r9j_version_two',
      operationId: 'op_r9j_version_two',
    });
    nextDraft.headers.set('idempotency-key', randomUUID());
    const next = await POST(nextDraft);
    expect(next.status).toBe(201);
    expect(next.bodyUsed).toBe(false);
    expect(next.headers.get('etag')).toBe('"v2"');
    expect(await next.json()).toMatchObject({
      data: { deliverable: { record: { version: 2 } } },
    });
    const firstAgain = await POST(c.request(c.body, { replay: true }));
    expectReplayHeaders(firstAgain, 201);
    expect(await firstAgain.json()).toEqual(json);
    expect(f.commit).toHaveBeenCalledTimes(2);
  });

  it('keeps first receipts readable after commit when reading a clone disturbs the original', async () => {
    const f = fixture();
    seams.loseClonedBodyAtCommit = true;
    const semanticInputs = new Set<string>();
    const renderedSemantics = new Set<string>();
    let index = 0;
    let unreadable = 0;
    let firstReadError: string | null = null;

    const combinations = services.flatMap((serviceName) =>
      inputLists.flatMap((requiredInputs) =>
        scopeSubjects.flatMap((subject) =>
          scopeLimits.map((limit) => ({
            serviceName, requiredInputs, deliverableScope: `${subject}，${limit}`,
          })),
        ),
      ),
    );
    for (const fields of combinations) {
      const { serviceName, requiredInputs, deliverableScope } = fields;
      index += 1;
      semanticInputs.add(JSON.stringify(fields));
      const c = f.issue(fields, index);
      const expected = expectedReceipt(c);
      const finalized = f.tx.finalizeIdempotency;
      f.commit.mockImplementation(() => {
        expect(f.store.drafts.has(c.body.draftId)).toBe(false);
        for (const item of expected.data.inboxItems) {
          expect(f.runtime.inboxItems.has(item.inboxId)).toBe(false);
        }
        const staged = f.tx.upsertDeliverableDraft.mock.lastCall?.[1]?.stagedArtifactEntry;
        if (!staged) throw new Error('Missing staged immutable artifact');
        expect(f.vault.getEntrySnapshot(staged.record.artifactId)).toBeNull();
        expect(finalized).toHaveBeenCalledTimes(index);
      });

      const first = await POST(c.request());
      expectCreatedHeaders(first, c.requestId);
      expect(f.commit).toHaveBeenCalledTimes(index);
      const wasUsed = first.bodyUsed;
      const firstRead = await first.json().then(
        (json: unknown) => ({ ok: true as const, json }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      if (wasUsed || !firstRead.ok) {
        unreadable += 1;
        firstReadError ??= `bodyUsed=${wasUsed}; ${firstRead.ok ? 'unexpectedly readable' : String(firstRead.error)}`;
      }

      const replay = await POST(c.request(c.body, { replay: true }));
      expectReplayHeaders(replay, 201);
      const replayJson = (await replay.json()) as { data: { deliverable: ManagedDeliverableDraft } };
      expect(replayJson).toEqual(expected);
      if (firstRead.ok) expect(firstRead.json).toEqual(replayJson);

      const draft = replayJson.data.deliverable;
      const sections = new Map(draft.record.sections.map((section) => [section.sectionKey, section.bodyMarkdown]));
      expect(sections.get('service_overview')).toContain(`**服务名称**：${serviceName}\n`);
      expect(sections.get('required_inputs_checklist')).toBe(requiredInputs.map((item) => `- ${item}`).join('\n'));
      expect(sections.get('deliverable_scope_boundary')).toBe(deliverableScope);
      renderedSemantics.add(JSON.stringify([
        sections.get('service_overview'),
        sections.get('required_inputs_checklist'),
        sections.get('deliverable_scope_boundary'),
      ]));
      expect(draft.record.renderedSha256).toBe(createHash('sha256').update(draft.markdown).digest('hex'));
      expect(f.store.drafts.get(c.body.draftId)).toEqual(draft);
      expect(f.vault.getEntrySnapshot(draft.record.artifactId ?? '')?.record.artifactId).toBe(draft.record.artifactId);
      for (const item of expected.data.inboxItems) {
        expect(f.runtime.inboxItems.get(item.inboxId)).toEqual(item);
      }
      expect(finalized).toHaveBeenLastCalledWith(expect.objectContaining({
        idempotencyKey: c.idempotencyKey,
        operationId: c.body.operationId,
        status: 201,
        body: replayJson,
        etagVersion: 1,
        outcomeStatus: 'completed',
      } satisfies Partial<StoredIdempotencyRecord>));
    }

    expect(semanticInputs.size).toBe(index);
    expect(renderedSemantics.size).toBe(index);
    expect(index).toBeGreaterThanOrEqual(1_024);
    expect(seams.transact).toHaveBeenCalledTimes(index);
    expect(f.tx.reserveIdempotencyInFlight).toHaveBeenCalledTimes(index);
    expect(f.tx.upsertDeliverableDraft).toHaveBeenCalledTimes(index);
    expect(f.tx.upsertInboxItem).toHaveBeenCalledTimes(index * 2);
    expect(f.tx.finalizeIdempotency).toHaveBeenCalledTimes(index);
    expect(f.publishDraft).toHaveBeenCalledTimes(index);
    expect(f.publishInbox).toHaveBeenCalledTimes(index * 2);
    expect(f.recordIdempotency).toHaveBeenCalledTimes(index);
    console.info(`R9J_CASES=${index}`);
    expect({ unreadable, firstReadError }).toEqual({ unreadable: 0, firstReadError: null });
  }, 30_000);

  it('returns the durable replay without finalizing or publishing a locally staged draft', async () => {
    const f = fixture();
    const c = f.issue(simpleFields, 0);
    const persistedBody = {
      ok: true,
      status: 201,
      requestId: 'req_previous_process',
      operationId: c.body.operationId,
      data: { deliverable: { record: { draftId: c.body.draftId } } },
    };
    f.tx.reserveIdempotencyInFlight.mockResolvedValue({
      kind: 'replay',
      record: {
        tenantId,
        actorId: reviewerId,
        scope: `deliverables:post:${c.body.releaseId}`,
        idempotencyKey: c.idempotencyKey,
        operationId: c.body.operationId,
        paramsHash: createHash('sha256').update(JSON.stringify(c.body)).digest('hex'),
        outcomeStatus: 'completed',
        runId: null,
        auditEventId: null,
        status: 201,
        body: persistedBody,
        etagVersion: 1,
        createdAt: requestedAt,
      },
    });

    const replay = await POST(c.request(c.body, { replay: true }));
    expectReplayHeaders(replay, 201);
    expect(await replay.json()).toEqual(persistedBody);
    expect(f.tx.reserveIdempotencyInFlight).toHaveBeenCalledTimes(1);
    expect(f.tx.upsertDeliverableDraft).not.toHaveBeenCalled();
    expect(f.tx.upsertInboxItem).not.toHaveBeenCalled();
    expect(f.tx.finalizeIdempotency).not.toHaveBeenCalled();
    expect(f.publishDraft).not.toHaveBeenCalled();
    expect(f.publishInbox).not.toHaveBeenCalled();
    expect(f.recordIdempotency).not.toHaveBeenCalled();
  });

  it('preserves hydration errors and route guards without opening a transaction', async () => {
    const f = fixture();
    const c = f.issue(simpleFields, 0);
    const invalidJson = new Request(endpoint, {
      method: 'POST', headers: c.request().headers, body: '[',
    });
    const cases = [
      [c.request(c.body, { authenticated: false }), 401, 'UNAUTHENTICATED_CLEAR_SCREEN'],
      [invalidJson, 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
      [c.request({ ...c.body, externalSend: true }), 403, 'EXTERNAL_SEND_FORBIDDEN'],
      [c.request({ ...c.body, shareExternally: true }), 403, 'EXTERNAL_SEND_FORBIDDEN'],
      [c.request(c.body, { key: false }), 400, 'IDEMPOTENCY_KEY_REQUIRED'],
      [c.request({ ...c.body, projectId: 'proj_unknown' }), 404, 'NOT_FOUND'],
      [c.request({ ...c.body, rawOpportunitySourceAttached: true }), 403, 'FORBIDDEN_ACTION'],
      [c.request({ ...c.body, policyEpoch: c.body.policyEpoch + 1 }), 409, 'CONFLICT_PARAMS_OR_INVALIDATED'],
      [c.request({ ...c.body, draftId: 'invalid' }), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
    ] as const;
    for (const [request, status, code] of cases) {
      const response = await POST(request);
      expect(response.status).toBe(status);
      expect(response.bodyUsed).toBe(false);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toMatchObject({ code });
    }

    for (const handler of [GET, POST]) {
      seams.hydrate.mockRejectedValueOnce(new CorePersistenceUnavailableError('offline hydration'));
      const response = await handler(c.request());
      expect(response.status).toBe(503);
      expect(response.headers.get('x-opcorbit-error-reason')).toBe('PG_CORE_PERSISTENCE_UNAVAILABLE');
      expect(await response.json()).toMatchObject({
        code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
        requestId: c.requestId,
        operationId: null,
      });
    }
    expect(seams.transact).not.toHaveBeenCalled();
    expect(f.publishDraft).not.toHaveBeenCalled();
  });

  it('maps transaction conflicts and rethrows unexpected failures without publishing or retrying', async () => {
    const f = fixture();
    const c = f.issue(simpleFields, 0);
    const failure = new Error('synthetic transaction failure');
    const releaseReservation = vi.spyOn(f.runtime, 'releaseIdempotencyInFlight');
    f.tx.upsertDeliverableDraft.mockRejectedValueOnce(
      new DurableVersionConflictError(412, 'PRECONDITION_VERSION_MISMATCH', 'stale in storage'),
    ).mockRejectedValueOnce(failure);

    const mapped = await POST(c.request());
    expect(mapped.status).toBe(412);
    expect(mapped.headers.get('x-request-id')).toBe(c.requestId);
    expect(await mapped.json()).toEqual({
      ok: false,
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: 'stale in storage',
      requestId: c.requestId,
      operationId: c.body.operationId,
      clearClientCache: false,
    });
    expect(seams.transact).toHaveBeenCalledTimes(1);
    expect(releaseReservation).toHaveBeenCalledTimes(1);
    await expect(POST(c.request())).rejects.toBe(failure);
    expect(seams.transact).toHaveBeenCalledTimes(2);
    expect(releaseReservation).toHaveBeenCalledTimes(2);
    expect(f.tx.upsertInboxItem).not.toHaveBeenCalled();
    expect(f.tx.finalizeIdempotency).not.toHaveBeenCalled();
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.publishDraft).not.toHaveBeenCalled();
    expect(f.publishInbox).not.toHaveBeenCalled();
    expect(f.recordIdempotency).not.toHaveBeenCalled();
  });
});
