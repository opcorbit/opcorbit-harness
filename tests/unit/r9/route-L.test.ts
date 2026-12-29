import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { ArtifactVaultService } from '@/artifacts';
import { DeliverableStore, type DeliverableVersionDiff, type ManagedDeliverableDraft } from '@/domain/marketing';
import { ReleaseStore } from '@/domain/releases';
import {
  CorePersistenceUnavailableError,
  DurableVersionConflictError,
  RuntimeState,
  type CorePersistenceTx,
  type StoredIdempotencyRecord,
} from '@/http';
import { POST } from '../../../app/api/v1/deliverables/[id]/redraft/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

const boundary = vi.hoisted(() => ({
  getRuntimeState: vi.fn(),
  getDeliverableStore: vi.fn(),
  hydrate: vi.fn<typeof import('@/http').ensureCoreStateHydratedFromPg>(),
  transact: vi.fn<typeof import('@/http').withCorePersistenceTransaction>(),
  disturbOnCloneRead: false,
}));

vi.mock('@/http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/http')>();
  return {
    ...actual,
    getRuntimeState: boundary.getRuntimeState,
    ensureCoreStateHydratedFromPg: boundary.hydrate,
    withCorePersistenceTransaction: boundary.transact,
    apiSuccessResponse: (params: Parameters<typeof actual.apiSuccessResponse>[0]) => {
      const response = actual.apiSuccessResponse(params);
      if (boundary.disturbOnCloneRead) {
        const cloneResponse = response.clone.bind(response);
        response.clone = () => {
          const clone = cloneResponse();
          const readClone = clone.json.bind(clone);
          clone.json = async () => {
            const value: unknown = await readClone();
            // Model the native stream fault on this response instance only.
            await response.arrayBuffer();
            return value;
          };
          return clone;
        };
      }
      return response;
    },
  };
});

vi.mock('@/domain/marketing', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/domain/marketing')>(),
  getDeliverableStore: boundary.getDeliverableStore,
}));

const draftId = 'drf_r9l_returned';
const returnReason = '请完善内部审阅说明';
const revisedScope = '仅限内部品牌单页审阅，不提供外部承诺。';
const intents = [
  {
    intent: 'clarify_scope_boundary',
    scopeMessage: '边界澄清：本单页严格限定于已放行交付范围，不包含未实测性能或对外报价承诺。',
  },
  {
    intent: 'tighten_wording_within_release',
    scopeMessage: '措辞收紧：所有表述均严格对应 03 放行三字段原文，未新增未验证事实。',
  },
] as const;

const reviewTopics = [
  '验收范围', '交付格式', '证据来源', '版本边界',
  '脱敏规则', '内部归档', '审阅权限', '输入清单',
];
const reviewActions = [
  '补充限定语', '调整段落次序', '展开缩写', '合并重复提示',
  '明确主语', '缩短长句', '标明适用范围', '统一术语',
];
const reviewConstraints = [
  '仅引用已放行内容', '不引入政策承诺', '不加入未验证数字', '不出现客户名称',
  '保持只读边界', '保留原有分发限制', '避免新增服务条目', '不引用历史对话',
];

type JsonRecord = Record<string, unknown>;
type TxBoundary = Pick<
  CorePersistenceTx,
  'reserveIdempotencyInFlight' | 'lockReleaseForUpdate' | 'assertDeliverableDraftMutableForRedraft'
  | 'upsertDeliverableDraft' | 'upsertArtifact' | 'finalizeIdempotency'
>;
type PgReplay = Extract<Awaited<ReturnType<TxBoundary['reserveIdempotencyInFlight']>>, { kind: 'replay' }>;
type SuccessBody = {
  data: { deliverable: ManagedDeliverableDraft; diff: DeliverableVersionDiff };
};

function seedWorkflow() {
  const fixtures = loadSyntheticFixtures();
  const approver = fixtures.actors.find((actor) => actor.actorId === 'approver_a')!;
  const reviewer = fixtures.actors.find((actor) => actor.actorId === 'reviewer_b')!;
  vi.stubEnv('OPCORBIT_ACTOR_PASSCODES_JSON', JSON.stringify(Object.fromEntries(
    fixtures.actors.map((actor) => [actor.actorId, randomBytes(24).toString('hex')]),
  )));
  const releases = new ReleaseStore();
  const vault = new ArtifactVaultService(releases);
  const store = new DeliverableStore(releases, vault);
  const runtime = new RuntimeState({ authSecret: randomBytes(32).toString('hex') });
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const fields = {
    serviceName: '合成资料核对服务',
    requiredInputs: ['脱敏资料摘要', '审阅清单'],
    deliverableScope: revisedScope,
  };

  releases.supplementOpportunityEvidence({
    actor: approver,
    opportunityId: 'opp_alpha_001',
    sourceTitle: '合成角色证明',
    excerpt: '采购负责人角色已确认。',
    verifiesBuyerRole: true,
    now: at(5),
  });
  const issued = releases.issueDigestBoundRelease({
    actor: approver,
    tenantId: approver.tenantId,
    projectId: 'proj_synth_pilot_a',
    opportunityId: 'opp_alpha_001',
    fields,
    checklist: {
      serviceNameApproved: true,
      requiredInputsApproved: true,
      deliverableScopeApproved: true,
      expiresAtReviewed: true,
    },
    reviewerActorId: reviewer.actorId,
    stage1Confirmation: {
      confirmationId: 'conf_r9l_1',
      actorId: approver.actorId,
      stage: 1,
      actionSummary: '核认三字段',
      confirmedAt: at(4),
    },
    stage2Confirmation: {
      confirmationId: 'conf_r9l_2',
      actorId: reviewer.actorId,
      stage: 2,
      actionSummary: '独立复核',
      confirmedAt: at(3),
    },
    now: at(3),
  });
  if (!issued.ok) throw new Error(issued.message);
  const release = issued.release.record;
  const generated = store.generateBrandOnePager04({
    actor: reviewer,
    draftId,
    tenantId: release.tenantId,
    projectId: release.projectId,
    opportunityId: release.opportunityId,
    releaseId: release.releaseId,
    threeFieldValueDigest: release.threeFieldValueDigest,
    approvedFields: fields,
    evidenceVersion: release.evidenceVersion,
    policyEpoch: release.policyEpoch,
    rawOpportunitySourceAttached: false,
    rawEvidenceExcerptsAttached: false,
    stage04ReadOnlyBoundary: true,
    requestedByActorId: reviewer.actorId,
    requestedAt: at(2),
  });
  if (!generated.ok) throw new Error(generated.message);
  const returned = store.returnForRevision({
    actor: reviewer,
    payload: {
      draftId,
      releaseId: release.releaseId,
      reviewerActorId: reviewer.actorId,
      returnReason,
      requiredChanges: ['保持内部审阅边界'],
      invalidatesPriorApproval: true,
      requiresFreshResign: true,
      ifMatchVersion: 1,
      returnedAt: at(1),
    },
  });
  if (!returned.ok) throw new Error(returned.message);
  return { runtime, store, vault, release, reviewer, previous: returned.draft };
}

function makeCommand(
  payload: JsonRecord = { revisionIntent: intents[0].intent, revisionNote: '保留内部审阅边界' },
  precondition: 'header' | 'body' = 'header',
) {
  return {
    requestId: `req_${randomUUID()}`,
    operationId: `op_${randomUUID()}`,
    key: randomUUID(),
    payload: precondition === 'body' ? { ...payload, ifMatchVersion: 1 } : payload,
    ifMatch: precondition === 'header' ? '"v1"' : null,
  };
}

function fixture() {
  const workflow = seedWorkflow();
  const { runtime, store, release, reviewer } = workflow;
  let authHeaders = createSignedAuthHeaders(reviewer.actorId, {}, runtime);
  const stages: string[] = [];
  const staged = vi.spyOn(store, 'redraftDeliverableVersion');
  const publish = store.publishRedraftedDraft.bind(store);
  const publishSpy = vi.spyOn(store, 'publishRedraftedDraft').mockImplementation((...args) => {
    stages.push('publish');
    publish(...args);
  });
  const record = runtime.recordIdempotency.bind(runtime);
  const recordSpy = vi.spyOn(runtime, 'recordIdempotency').mockImplementation((value) => {
    stages.push('cache');
    record(value);
  });
  const releaseSpy = vi.spyOn(runtime, 'releaseIdempotencyInFlight');
  let durableReplay: PgReplay | undefined;
  let commitError: Error | undefined;
  let finalized: StoredIdempotencyRecord | undefined;
  const tx = {
    reserveIdempotencyInFlight: vi.fn<TxBoundary['reserveIdempotencyInFlight']>(async () => {
      stages.push('reserve');
      return durableReplay ?? { kind: 'reserved' };
    }),
    lockReleaseForUpdate: vi.fn<TxBoundary['lockReleaseForUpdate']>(async (id) => {
      stages.push('lock');
      expect(id).toBe(release.releaseId);
      return { status: release.status, version: 1 };
    }),
    assertDeliverableDraftMutableForRedraft: vi.fn<TxBoundary['assertDeliverableDraftMutableForRedraft']>(
      async (id, version) => {
        stages.push('assert-version');
        expect([id, version]).toEqual([draftId, 1]);
        return { version, status: workflow.previous.record.status };
      },
    ),
    upsertDeliverableDraft: vi.fn<TxBoundary['upsertDeliverableDraft']>(async (draft, options) => {
      stages.push('upsert-draft');
      expect(store.drafts.has(draft.record.draftId)).toBe(false);
      expect(options?.stagedArtifactEntry?.record.artifactId).toBe(draft.record.artifactId);
      expect(workflow.vault.getEntrySnapshot(draft.record.artifactId!)).toBeNull();
    }),
    upsertArtifact: vi.fn<TxBoundary['upsertArtifact']>(async (entry) => {
      stages.push('supersede-artifact');
      expect(entry.record.artifactId).toBe(workflow.previous.record.artifactId);
      expect(entry.supersededByArtifactId).toBeTruthy();
    }),
    finalizeIdempotency: vi.fn<TxBoundary['finalizeIdempotency']>(async (value) => {
      stages.push('finalize');
      finalized = structuredClone(value);
    }),
  } satisfies TxBoundary;
  const redraftTx: TxBoundary = tx;

  boundary.getRuntimeState.mockReturnValue(runtime);
  boundary.getDeliverableStore.mockReturnValue(store);
  boundary.hydrate.mockResolvedValue(false);
  boundary.transact.mockImplementation(async (_, run) => {
    stages.push('begin');
    await run(redraftTx as CorePersistenceTx);
    if (commitError) {
      stages.push('rollback');
      finalized = undefined;
      throw commitError;
    }
    stages.push('commit');
    return true;
  });

  function post(
    command: ReturnType<typeof makeCommand>,
    options: { id?: string; body?: string; auth?: boolean; includeKey?: boolean; requestId?: string } = {},
  ) {
    const id = options.id ?? draftId;
    const headers = new Headers(options.auth === false ? undefined : authHeaders);
    headers.set('content-type', 'application/json');
    headers.set('x-request-id', options.requestId ?? command.requestId);
    headers.set('x-operation-id', command.operationId);
    if (options.includeKey !== false) headers.set('idempotency-key', command.key);
    if (command.ifMatch !== null) headers.set('if-match', command.ifMatch);
    return POST(
      new Request(`http://synthetic.invalid/api/v1/deliverables/${id}/redraft`, {
        method: 'POST',
        headers,
        body: options.body ?? JSON.stringify(command.payload),
      }),
      { params: Promise.resolve({ id }) },
    );
  }

  return {
    ...workflow, post, stages, staged, publishSpy, recordSpy, releaseSpy, tx,
    get finalized() { return finalized; },
    failCommitWith(error: Error) {
      commitError = error;
    },
    replayFromDurableRecord(replay: PgReplay) {
      durableReplay = replay;
    },
    restartMemory() {
      const restarted = new RuntimeState({ authSecret: randomBytes(32).toString('hex') });
      authHeaders = createSignedAuthHeaders(reviewer.actorId, {}, restarted);
      boundary.getRuntimeState.mockReturnValue(restarted);
    },
  };
}

function firstHeaders(command: ReturnType<typeof makeCommand>) {
  return {
    'cache-control': 'no-store',
    'content-type': 'application/json',
    etag: '"v2"',
    'x-request-id': command.requestId,
  };
}

const replayHeaders = {
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'x-idempotency-replayed': 'true',
};

const committedOrder = [
  'begin', 'reserve', 'lock', 'assert-version', 'upsert-draft', 'supersede-artifact',
  'finalize', 'commit', 'publish', 'cache',
];

describe('R9L POST redraft', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    boundary.disturbOnCloneRead = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('ordinary control reads the 201 receipt and local replay with native response streams', async () => {
    const f = fixture();
    const ordinaryCases = [
      [makeCommand({ revisionIntent: 'format_checklist_clarity' }), 'required_inputs_checklist', '1. [必需输入] 脱敏资料摘要'],
      [makeCommand({ revisionIntent: 'refine_internal_watermark' }, 'body'), 'internal_review_watermark', '强制水印复核'],
    ] as const;
    for (const [command, sectionKey, text] of ordinaryCases) {
      f.stages.length = 0;
      const first = await f.post(command);
      expect(f.stages).toEqual(committedOrder);
      expect(first.status).toBe(201);
      expect(Object.fromEntries(first.headers)).toEqual(firstHeaders(command));
      expect(first.bodyUsed).toBe(false);
      const body: SuccessBody = await first.json();
      expect(body.data.diff.changedSectionKeys).toContain(sectionKey);
      expect(body.data.deliverable.markdown).toContain(text);
      expect(f.finalized?.body).toEqual(body);
      const replay = await f.post(command, { requestId: 'req_ordinary_retry' });
      expect(replay.status).toBe(201);
      expect(Object.fromEntries(replay.headers)).toEqual(replayHeaders);
      await expect(replay.json()).resolves.toEqual(body);
      expect(f.stages).toEqual(committedOrder);
    }
    expect(boundary.transact).toHaveBeenCalledTimes(2);
  });

  it('reads each first receipt after commit and replays 1024 distinct revisions under clone-read disturbance', async () => {
    boundary.disturbOnCloneRead = true;
    const f = fixture();
    const expectedSemantics = new Set<string>();
    const actualScopes = new Set<string>();
    let disturbedFirstBodies = 0;
    let failedFirstReads = 0;
    let firstReadError: string | undefined;

    for (const { intent, scopeMessage } of intents) {
      for (const topic of reviewTopics) {
        for (const action of reviewActions) {
          for (const limit of reviewConstraints) {
            const revisionNote = `${topic}：${action}；${limit}。`;
            const expectedScope = `${revisedScope}\n\n> ${scopeMessage}（修订说明：${revisionNote}）`;
            const command = makeCommand(
              { revisionIntent: intent, revisionNote, requiresNewBusinessFacts: false },
              expectedSemantics.size % 2 === 0 ? 'header' : 'body',
            );
            expectedSemantics.add(expectedScope);
            f.stages.length = 0;
            const first = await f.post(command);
            expect(first.status).toBe(201);
            expect(Object.fromEntries(first.headers)).toEqual(firstHeaders(command));
            expect(f.stages).toEqual(committedOrder);
            expect(f.staged).toHaveBeenLastCalledWith(expect.objectContaining({
              previousDraftId: draftId, ifMatchVersion: 1, revisionIntent: intent, revisionNote,
              requiresNewBusinessFacts: false, stageOnly: true,
            }));

            if (first.bodyUsed) disturbedFirstBodies++;
            const read = await first.json().then(
              (value: unknown) => ({ ok: true, value }) as const,
              (error: unknown) => ({ ok: false, error }) as const,
            );
            if (read.ok) {
              expect(read.value).toEqual(f.finalized?.body);
            } else {
              failedFirstReads++;
              firstReadError ??= String(read.error);
            }

            const repeated = await f.post(command, { requestId: 'req_r9l_repeat' });
            expect(repeated.status).toBe(201);
            expect(Object.fromEntries(repeated.headers)).toEqual(replayHeaders);
            expect(repeated.bodyUsed).toBe(false);
            const replayBody: SuccessBody = await repeated.json();
            expect(replayBody).toMatchObject({
              ok: true,
              status: 201,
              requestId: command.requestId,
              operationId: command.operationId,
              meta: {
                workRev: f.release.evidenceVersion,
                policyEpoch: f.release.policyEpoch,
                controlEpoch: 1,
                planRev: 1,
                graphRev: 1,
                nodeRev: 1,
                allowedActions: ['approve_internal_only', 'return_for_revision'],
                blockingReasons: ['pending_independent_human_review'],
              },
              data: {
                deliverable: {
                  priorDraftId: draftId, revisionIntent: intent, stage03HistoryInherited: false,
                  record: {
                    version: 2, status: 'draft_pending_review', releaseId: f.release.releaseId,
                    externalDistributionForbidden: true, returnReason,
                  },
                },
                diff: {
                  previousDraftId: draftId,
                  previousVersion: 1,
                  currentVersion: 2,
                  changedSectionKeys: ['deliverable_scope_boundary', 'internal_review_watermark'],
                  returnReason,
                },
              },
            });
            const { deliverable, diff } = replayBody.data;
            const scope = deliverable.record.sections.find(({ sectionKey }) => sectionKey === 'deliverable_scope_boundary');
            expect(scope?.bodyMarkdown).toBe(expectedScope);
            expect(diff.sections.find(({ sectionKey }) => sectionKey === 'deliverable_scope_boundary')).toMatchObject({
              changed: true, previousMarkdown: revisedScope, currentMarkdown: expectedScope,
            });
            actualScopes.add(scope!.bodyMarkdown);
            expect(f.store.drafts.get(deliverable.record.draftId)).toEqual(deliverable);
            expect(f.finalized).toMatchObject({
              idempotencyKey: command.key, operationId: command.operationId,
              expectedVersion: 1, etagVersion: 2, status: 201, outcomeStatus: 'completed',
              body: replayBody,
            });
            expect(f.recordSpy).toHaveBeenLastCalledWith(f.finalized);
            expect(f.stages).toEqual(committedOrder);

            // Each synthetic command starts from the same returned draft.
            f.store.drafts.delete(deliverable.record.draftId);
            f.vault.restoreEntrySnapshot(deliverable.record.artifactId!, null);
          }
        }
      }
    }

    console.log(`R9L_CASES=${expectedSemantics.size}`);
    expect(expectedSemantics.size).toBe(1024);
    expect(actualScopes).toEqual(expectedSemantics);
    expect(boundary.transact).toHaveBeenCalledTimes(1024);
    expect(f.tx.finalizeIdempotency).toHaveBeenCalledTimes(1024);
    expect(f.publishSpy).toHaveBeenCalledTimes(1024);
    expect(f.recordSpy).toHaveBeenCalledTimes(1024);
    expect({ disturbedFirstBodies, failedFirstReads, firstReadError }).toEqual({
      disturbedFirstBodies: 0, failedFirstReads: 0, firstReadError: undefined,
    });
  }, 60_000);

  it('returns the durable replay after a local cache miss and performs no second write or publication', async () => {
    const f = fixture();
    const command = makeCommand();
    const first = await f.post(command);
    const original: JsonRecord = await first.json();
    const stored = f.finalized!;
    f.replayFromDurableRecord({
      kind: 'replay',
      record: { ...stored, outcomeStatus: 'completed', runId: null, auditEventId: null },
    });
    f.restartMemory();
    boundary.disturbOnCloneRead = true;
    f.stages.length = 0;
    const replay = await f.post(command, { requestId: 'req_durable_retry' });
    expect(replay.status).toBe(201);
    expect(Object.fromEntries(replay.headers)).toEqual(replayHeaders);
    expect(replay.bodyUsed).toBe(false);
    await expect(replay.json()).resolves.toEqual(original);
    expect(f.stages).toEqual(['begin', 'reserve', 'commit']);
    expect(f.tx.upsertDeliverableDraft).toHaveBeenCalledTimes(1);
    expect(f.tx.upsertArtifact).toHaveBeenCalledTimes(1);
    expect(f.tx.finalizeIdempotency).toHaveBeenCalledTimes(1);
    expect(f.publishSpy).toHaveBeenCalledTimes(1);
  });

  it('preserves validation, authorization and altered-parameter errors', async () => {
    const f = fixture();
    const command = makeCommand();
    const unauthenticated = await f.post(command, { auth: false });
    expect(unauthenticated.status).toBe(401);
    await expect(unauthenticated.json()).resolves.toMatchObject({
      code: 'UNAUTHENTICATED_CLEAR_SCREEN', clearClientCache: true,
    });

    const missing = await f.post(command, { id: 'drf_r9l_missing', body: '{' });
    expect(missing.status).toBe(404);
    expect(Object.fromEntries(missing.headers)).toEqual({
      'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8',
    });
    await expect(missing.json()).resolves.toEqual({
      ok: false, status: 404, code: 'RESOURCE_NOT_FOUND', message: 'Resource not found',
      requestId: command.requestId,
    });

    const errors = [
      [await f.post(command, { body: '{' }), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH', 'Invalid JSON request body'],
      [await f.post({ ...command, payload: { revisionIntent: 'rewrite_everything' } }), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH', 'Invalid option'],
      [await f.post(command, { includeKey: false }), 400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required'],
      [await f.post({ ...command, ifMatch: 'W/"v1"' }), 412, 'PRECONDITION_VERSION_MISMATCH', 'Invalid If-Match header format'],
      [await f.post({ ...command, ifMatch: null }), 412, 'PRECONDITION_VERSION_MISMATCH', 'If-Match header or ifMatchVersion is required'],
      [await f.post({ ...command, ifMatch: '"v2"', payload: { ...command.payload, ifMatchVersion: 1 } }), 412, 'PRECONDITION_VERSION_MISMATCH', 'If-Match version mismatch'],
      [await f.post({ ...command, payload: { ...command.payload, requiresNewBusinessFacts: true } }), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH', 'REQUIRES_STAGE03_REVERIFICATION'],
      [await f.post({ ...command, payload: { ...command.payload, rawOpportunity: { value: 'synthetic' } } }), 403, 'FORBIDDEN_ACTION', 'STAGE04_CONTAMINATION_REJECTED'],
    ] as const;
    for (const [response, status, code, message] of errors) {
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-request-id')).toBe(command.requestId);
      await expect(response.json()).resolves.toMatchObject({
        ok: false, status, code, message: expect.stringContaining(message), requestId: command.requestId,
      });
    }
    expect(boundary.transact).not.toHaveBeenCalled();
    expect(f.publishSpy).not.toHaveBeenCalled();
    expect(f.releaseSpy).toHaveBeenCalledTimes(5);

    const accepted = await f.post(command);
    expect(accepted.status).toBe(201);
    await expect(accepted.json()).resolves.toMatchObject({ ok: true });
    const conflict = await f.post({ ...command, payload: { ...command.payload, revisionNote: '改成另一项修订' } });
    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toMatchObject({
      code: 'CONFLICT_PARAMS_OR_INVALIDATED', operationId: command.operationId,
    });
    expect(boundary.transact).toHaveBeenCalledTimes(1);
  });

  it('maps persistence failures, releases the reservation and leaves staged changes unpublished', async () => {
    boundary.disturbOnCloneRead = true;
    const f = fixture();
    const command = makeCommand();
    const initialDrafts = [...f.store.drafts];
    boundary.hydrate.mockRejectedValueOnce(new CorePersistenceUnavailableError('synthetic hydration failure'));
    const unavailable = await f.post(command);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('x-opcorbit-error-reason')).toBe('PG_CORE_PERSISTENCE_UNAVAILABLE');
    await expect(unavailable.json()).resolves.toMatchObject({
      code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK', message: 'synthetic hydration failure', operationId: null,
    });
    expect(boundary.transact).not.toHaveBeenCalled();

    f.failCommitWith(new DurableVersionConflictError(412, 'PRECONDITION_VERSION_MISMATCH', 'synthetic durable conflict'));
    const rejected = await f.post(command);
    expect(rejected.status).toBe(412);
    expect(rejected.headers.get('x-request-id')).toBe(command.requestId);
    await expect(rejected.json()).resolves.toMatchObject({
      code: 'PRECONDITION_VERSION_MISMATCH', message: 'synthetic durable conflict',
      operationId: command.operationId,
    });
    expect(f.stages).toEqual([...committedOrder.slice(0, 7), 'rollback']);
    expect(f.finalized).toBeUndefined();
    expect(f.publishSpy).not.toHaveBeenCalled();
    expect(f.recordSpy).not.toHaveBeenCalled();
    expect(f.releaseSpy).toHaveBeenCalledTimes(1);
    expect([...f.store.drafts]).toEqual(initialDrafts);
    expect(f.vault.getEntrySnapshot(f.previous.record.artifactId!)?.supersededByArtifactId).toBeFalsy();
    expect(boundary.transact).toHaveBeenCalledTimes(1);
  });
});
