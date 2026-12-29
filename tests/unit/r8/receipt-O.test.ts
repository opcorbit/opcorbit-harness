import { setImmediate } from 'node:timers/promises';
import { NextResponse } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ApiMetaState } from '@contracts/http-sse';
import type { FrontendAuthorizedProjection } from '@contracts/opportunity';
import type { FixtureEvidenceItem } from '@fixtures/v1/opportunities';
import { resetArtifactVault } from '@/artifacts';
import { resetDeliverableStore } from '@/domain/marketing';
import { resetReleaseStore } from '@/domain/releases';
import {
  CorePersistenceUnavailableError,
  DurableVersionConflictError,
  RuntimeState,
  SESSION_COOKIE_NAME,
  type CorePersistenceTx,
} from '@/http';
import { signSessionCookieValue } from '@/http/auth-context';
import { POST } from '../../../app/api/v1/opportunities/[id]/evidence/route';

const offline = vi.hoisted(() => ({
  getRuntimeState: vi.fn<() => RuntimeState>(),
  transaction: vi.fn<typeof import('@/http').withCorePersistenceTransaction>(),
}));

vi.mock('@/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/http')>(),
  getRuntimeState: offline.getRuntimeState,
  ensureCoreStateHydratedFromPg: async () => false,
  withCorePersistenceTransaction: offline.transaction,
}));

type EvidenceInput = {
  sourceTitle: string;
  excerpt: string;
  observedDate: string;
  expired?: boolean;
  verifiesBuyerRole?: boolean;
};

type Receipt = {
  ok: true;
  status: 201;
  requestId: string;
  operationId: string | null;
  meta: ApiMetaState;
  data: {
    evidence: FixtureEvidenceItem;
    opportunity: ReturnType<RuntimeState['projectOpportunityForActor']>;
    authorizedProjection: FrontendAuthorizedProjection;
  };
};

type EvidenceTransaction = Pick<CorePersistenceTx,
  | 'reserveIdempotencyInFlight'
  | 'assertOpportunityEvidenceVersion'
  | 'upsertOpportunity'
  | 'insertOpportunityEvidence'
  | 'upsertRelease'
  | 'upsertDeliverableDraft'
  | 'upsertArtifact'
  | 'appendControlEpoch'
  | 'finalizeIdempotency'
>;

const opportunityId = 'opp_alpha_001';
const actorId = 'approver_a';
const evidence: EvidenceInput = {
  sourceTitle: '合成预算角色核验',
  excerpt: '经核验，财务负责人是本项目买单人。\n补证原文含“签认”及 📎。',
  observedDate: '2026-12-27',
  verifiesBuyerRole: true,
};

const tx = {
  reserveIdempotencyInFlight: vi.fn<EvidenceTransaction['reserveIdempotencyInFlight']>(),
  assertOpportunityEvidenceVersion: vi.fn<EvidenceTransaction['assertOpportunityEvidenceVersion']>(),
  upsertOpportunity: vi.fn<EvidenceTransaction['upsertOpportunity']>(),
  insertOpportunityEvidence: vi.fn<EvidenceTransaction['insertOpportunityEvidence']>(),
  upsertRelease: vi.fn<EvidenceTransaction['upsertRelease']>(),
  upsertDeliverableDraft: vi.fn<EvidenceTransaction['upsertDeliverableDraft']>(),
  upsertArtifact: vi.fn<EvidenceTransaction['upsertArtifact']>(),
  appendControlEpoch: vi.fn<EvidenceTransaction['appendControlEpoch']>(),
  finalizeIdempotency: vi.fn<EvidenceTransaction['finalizeIdempotency']>(),
} satisfies EvidenceTransaction;

let runtime: RuntimeState;
let cookie: string;
let beforeCommit: (() => void) | undefined;

function startSyntheticRuntime() {
  runtime = new RuntimeState();
  offline.getRuntimeState.mockReturnValue(runtime);
  const session = runtime.createSession({ actorId });
  if (!session) throw new Error('Synthetic approver is missing');
  cookie = `${SESSION_COOKIE_NAME}=${signSessionCookieValue(session.sessionId, runtime.getAuthSecret())}`;
  const releases = resetReleaseStore();
  resetDeliverableStore(releases, resetArtifactVault(releases));
}

beforeEach(() => {
  vi.clearAllMocks();
  startSyntheticRuntime();
  beforeCommit = undefined;
  tx.reserveIdempotencyInFlight.mockResolvedValue({ kind: 'reserved' });
  tx.assertOpportunityEvidenceVersion.mockResolvedValue({ evidenceVersion: 1, buyerVerified: false });
  offline.transaction.mockImplementation(async (_runtime, execute) => {
    // This fake exposes only the persistence operations exercised by this POST.
    const evidenceTransaction: EvidenceTransaction = tx;
    await execute(evidenceTransaction as CorePersistenceTx);
    await setImmediate();
    beforeCommit?.();
    return true;
  });
});

function submit(body: EvidenceInput | string = evidence, overrides: Record<string, string | null> = {}) {
  const headers = new Headers({
    cookie,
    'content-type': 'application/json',
    'if-match': '"v1"',
    'idempotency-key': 'idem-r8o',
    'x-operation-id': 'operation-r8o',
    'x-request-id': 'request-r8o',
  });
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return POST(new Request(`http://offline.invalid/api/v1/opportunities/${opportunityId}/evidence`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }), { params: Promise.resolve({ id: opportunityId }) });
}

async function readFirst(response: Response): Promise<Receipt> {
  expect(response.status).toBe(201);
  expect(Object.fromEntries(response.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    etag: '"v2"',
    'x-request-id': 'request-r8o',
  });
  return await response.json() as Receipt;
}

async function readReplay(response: Response): Promise<Receipt> {
  expect(response.status).toBe(201);
  expect(Object.fromEntries(response.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    etag: '"v2"',
    'x-idempotency-replayed': 'true',
  });
  return await response.json() as Receipt;
}

function expectBuyerReceipt(body: Receipt) {
  expect(body).toMatchObject({
    ok: true,
    status: 201,
    requestId: 'request-r8o',
    operationId: 'operation-r8o',
    meta: {
      workRev: 2,
      planRev: 1,
      graphRev: 1,
      nodeRev: 1,
      policyEpoch: 2,
      controlEpoch: 2,
      allowedActions: ['view_opportunity', 'reapprove_release_03_to_04'],
      blockingReasons: ['evidence_revised_reapproval_required'],
    },
    data: {
      evidence: {
        sourceTitle: evidence.sourceTitle,
        excerpt: evidence.excerpt,
        observedDate: evidence.observedDate,
        expired: false,
        evidenceVersion: 2,
      },
      opportunity: { opportunityId, buyerVerified: true, evidenceVersion: 2, policyEpoch: 2, controlEpoch: 2 },
      authorizedProjection: {
        authorizedInvalidatedReleaseIds: ['rel_alpha_visible_001'],
        authorizedInvalidatedArtifactIds: ['art_alpha_visible_001'],
        authorizedVisibleInvalidatedCount: 2,
        hiddenDependencyMetadataPresent: false,
      },
    },
  });
  expect(body.data.opportunity.missingEvidence.every((item) => !item.blocksStage04Release)).toBe(true);
}

const replayHeaders = { 'x-request-id': 'request-replay-r8o' };

it('normal control: commits a readable buyer receipt and replays it before the stale If-Match check', async () => {
  const original = structuredClone(runtime.opportunities.get(opportunityId));
  beforeCommit = () => {
    expect(runtime.opportunities.get(opportunityId)).toEqual(original);
    expect(tx.finalizeIdempotency).toHaveBeenCalledTimes(1);
  };

  const first = await readFirst(await submit());
  expectBuyerReceipt(first);
  expect(tx.reserveIdempotencyInFlight).toHaveBeenCalledWith(expect.objectContaining({
    idempotencyKey: 'idem-r8o', operationId: 'operation-r8o', expectedVersion: 1,
  }));
  expect(tx.assertOpportunityEvidenceVersion).toHaveBeenCalledExactlyOnceWith(opportunityId, 1);
  expect(tx.insertOpportunityEvidence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    excerpt: evidence.excerpt, evidenceVersion: 2, evidenceKind: 'buyer_verification',
  }));
  expect(tx.appendControlEpoch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    opportunityId, epochValue: 2, reason: 'evidence_supplemented',
  }));
  expect(tx.finalizeIdempotency).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    status: 201, outcomeStatus: 'completed', etagVersion: 2, body: first,
  }));
  expect(runtime.opportunities.get(opportunityId)).toMatchObject({ evidenceVersion: 2, buyerVerified: true });

  const replay = await readReplay(await submit(evidence, replayHeaders));
  expect(replay).toEqual(first);
  expect(offline.transaction).toHaveBeenCalledTimes(1);
  expect(tx.insertOpportunityEvidence).toHaveBeenCalledTimes(1);

  const collision = await submit({ ...evidence, excerpt: '篡改后的合成补证' }, replayHeaders);
  expect(collision.status).toBe(409);
  expect(await collision.json()).toMatchObject({ code: 'CONFLICT_PARAMS_OR_INVALIDATED' });
  expect(offline.transaction).toHaveBeenCalledTimes(1);
});

it('keeps the first 201 readable when the runtime reclaims an original stream after its clone is read', async () => {
  const cloneResponse = NextResponse.prototype.clone;
  const cloneSpy = vi.spyOn(NextResponse.prototype, 'clone').mockImplementation(function (this: NextResponse) {
    const original = this;
    const cloned = cloneResponse.call(original);
    const readClone = cloned.json.bind(cloned);
    vi.spyOn(cloned, 'json').mockImplementationOnce(async () => {
      const body: unknown = await readClone();
      await original.body?.cancel();
      return body;
    });
    return cloned;
  });

  try {
    const response = await submit();
    expect(response.status).toBe(201);
    const replay = await readReplay(await submit(evidence, replayHeaders));
    expectBuyerReceipt(replay);
    const first = await readFirst(response);
    expect(first).toEqual(replay);
    expect(tx.insertOpportunityEvidence).toHaveBeenCalledTimes(1);
  } finally {
    cloneSpy.mockRestore();
  }
});

it('returns the stored transaction replay after a fresh runtime without republishing or writing evidence', async () => {
  const first = await readFirst(await submit());
  const record = tx.finalizeIdempotency.mock.calls[0]![0];
  startSyntheticRuntime();
  const snapshot = structuredClone(runtime.opportunities.get(opportunityId));
  vi.clearAllMocks();
  tx.reserveIdempotencyInFlight.mockResolvedValue({
    kind: 'replay',
    record: { ...record, outcomeStatus: 'completed', runId: null, auditEventId: null },
  });

  expect(await readReplay(await submit(evidence, replayHeaders))).toEqual(first);
  expect(offline.transaction).toHaveBeenCalledTimes(1);
  expect(tx.reserveIdempotencyInFlight).toHaveBeenCalledTimes(1);
  expect(tx.assertOpportunityEvidenceVersion).not.toHaveBeenCalled();
  expect(tx.insertOpportunityEvidence).not.toHaveBeenCalled();
  expect(tx.finalizeIdempotency).not.toHaveBeenCalled();
  expect(runtime.opportunities.get(opportunityId)).toEqual(snapshot);
});

const rejectedRequests: Array<{
  name: string;
  body: EvidenceInput | string;
  headers: Record<string, string | null>;
  status: number;
  code: string;
}> = [
  { name: 'no auth', body: evidence, headers: { cookie: null }, status: 401, code: 'UNAUTHENTICATED_CLEAR_SCREEN' },
  { name: 'invalid JSON', body: '{', headers: {}, status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
  { name: 'invalid title', body: { ...evidence, sourceTitle: '' }, headers: {}, status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
  { name: 'missing key', body: evidence, headers: { 'idempotency-key': null }, status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' },
  { name: 'missing version', body: evidence, headers: { 'if-match': null }, status: 412, code: 'PRECONDITION_VERSION_MISMATCH' },
  { name: 'stale version', body: evidence, headers: { 'if-match': '"v0"' }, status: 412, code: 'PRECONDITION_VERSION_MISMATCH' },
];

it.each(rejectedRequests)(
  'rejects $name before starting a transaction',
  async ({ body, headers, status, code }) => {
    const response = await submit(body, headers);
    expect(response.status).toBe(status);
    expect(response.headers.get('x-request-id')).toBe('request-r8o');
    expect(await response.json()).toMatchObject({ code });
    expect(offline.transaction).not.toHaveBeenCalled();
    expect(runtime.opportunities.get(opportunityId)?.evidenceVersion).toBe(1);
  },
);

it('maps a durable version conflict without inserting evidence or publishing', async () => {
  tx.assertOpportunityEvidenceVersion.mockRejectedValueOnce(
    new DurableVersionConflictError(412, 'PRECONDITION_VERSION_MISMATCH', 'synthetic durable version mismatch'),
  );
  const response = await submit();
  expect(response.status).toBe(412);
  expect(await response.json()).toMatchObject({ code: 'PRECONDITION_VERSION_MISMATCH' });
  expect(tx.insertOpportunityEvidence).not.toHaveBeenCalled();
  expect(tx.finalizeIdempotency).not.toHaveBeenCalled();
  expect(runtime.opportunities.get(opportunityId)?.evidenceVersion).toBe(1);
});

it('maps a commit failure and leaves the published opportunity and idempotency cache untouched', async () => {
  const original = structuredClone(runtime.opportunities.get(opportunityId));
  beforeCommit = () => {
    throw new CorePersistenceUnavailableError('synthetic commit failure');
  };

  const response = await submit();
  expect(response.status).toBe(503);
  expect(response.headers.get('x-opcorbit-error-reason')).toBe('PG_CORE_PERSISTENCE_UNAVAILABLE');
  expect(await response.json()).toMatchObject({
    code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
    requestId: 'request-r8o',
    operationId: 'operation-r8o',
  });
  expect(runtime.opportunities.get(opportunityId)).toEqual(original);
  expect(runtime.checkIdempotency(tx.reserveIdempotencyInFlight.mock.calls[0]![0])).toEqual({ kind: 'new' });
});

it('checks 1024 distinct evidence cases against an independent buyer, expiry and revision oracle', async () => {
  const sources = [
    ['买单人预算审批函', true],
    ['采购买单人访谈', true],
    ['买单人会议纪要', true],
    ['买单人权限清单', true],
    ['项目预算台账', false],
    ['执行负责人访谈', false],
    ['交付里程碑记录', false],
    ['投标资料归档', false],
  ] as const;
  const findings = [
    ['确认授权额度', true],
    ['已完成签字', true],
    ['经内部复核后核认', true],
    ['确认授权范围，附原始纪要 📎', true],
    ['预算仍待会审', false],
    ['留存历史记录', false],
    ['仅内部讨论\n待复核', false],
    ['材料不完整，暂缓提交', false],
  ] as const;
  const dates = ['2026-01-01', '2026-02-28', '2026-03-31', '2026-04-15',
    '2026-06-30', '2026-08-01', '2026-10-31', '2026-12-27'];
  const original = runtime.opportunities.get(opportunityId)!;
  const combinationsPerDate = sources.length * findings.length;
  const caseCount = dates.length * combinationsPerDate * 2;
  const receipts = new Set<string>();
  let verifiedCount = 0;

  for (let index = 0; index < caseCount; index++) {
    const [sourceTitle, identifiesBuyer] = sources[index % sources.length]!;
    const [excerpt, hasSignoff] = findings[Math.floor(index / sources.length) % findings.length]!;
    const observedDate = dates[Math.floor(index / combinationsPerDate) % dates.length]!;
    const expired = index >= caseCount / 2;
    const buyerVerified = identifiesBuyer && hasSignoff && !expired;
    const input = { sourceTitle, excerpt, observedDate, expired };
    runtime.opportunities.set(opportunityId, structuredClone(original));

    const first = await readFirst(await submit(input, {
      'idempotency-key': `idem-r8o-case-${index}`,
      'x-operation-id': null,
    }));
    const { evidence: saved, opportunity } = first.data;
    const semantics = {
      sourceTitle: saved.sourceTitle,
      excerpt: saved.excerpt,
      observedDate: saved.observedDate,
      expired: saved.expired,
      buyerVerified: opportunity.buyerVerified,
    };
    expect(semantics).toEqual({ ...input, buyerVerified });
    expect([saved.evidenceVersion, opportunity.evidenceVersion, first.meta.workRev]).toEqual([2, 2, 2]);
    expect(opportunity.missingEvidence.some((item) => item.blocksStage04Release)).toBe(!buyerVerified);
    if (opportunity.buyerVerified) verifiedCount += 1;
    receipts.add(JSON.stringify(semantics));
  }

  expect(receipts.size).toBe(1024);
  expect(verifiedCount).toBe(128);
  expect(tx.insertOpportunityEvidence).toHaveBeenCalledTimes(1024);
  console.log(`R8O_CASES=${receipts.size}`);
}, 30_000);
