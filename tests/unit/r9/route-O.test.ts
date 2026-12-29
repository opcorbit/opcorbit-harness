import { randomBytes } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { resetDailyBriefService } from '@/domain/daily';
import { RuntimeState } from '@/http/runtime-state';
import { GET, POST } from '../../../app/api/v1/daily/briefs/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

const fault = vi.hoisted(() => ({ enabled: false, invalidated: 0 }));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();

  class TestNextResponse extends actual.NextResponse {
    static override json<T>(body: T, init?: ResponseInit) {
      const response = actual.NextResponse.json(body, init);
      if (fault.enabled) {
        const clone = response.clone.bind(response);
        vi.spyOn(response, 'clone').mockImplementation(() => {
          const copy = clone();
          const readCopy = copy.json.bind(copy);
          vi.spyOn(copy, 'json').mockImplementation(async () => {
            const value: unknown = await readCopy();
            // Model the original stream becoming consumed when its clone is read.
            await response.arrayBuffer();
            fault.invalidated += 1;
            return value;
          });
          return copy;
        });
      }
      return response;
    }
  }

  return { ...actual, NextResponse: TestNextResponse };
});

vi.mock('@/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/http')>(),
  getRuntimeState: () => runtime,
}));

const url = 'http://daily.test/api/v1/daily/briefs';
const actorId = 'single_sme_owner';
const tenantId = 'tenant_synth_001';
const projectId = 'proj_synth_pilot_a';
const itemKey = 'wi_synth_today';
const day = '2026-12-01';
const windowStart = `${day}T00:00:00.000Z`;
const windowEnd = `${day}T15:59:59.000Z`;
const decisionDeadline = '2026-12-02';
const common = { projectId, syntheticFixtureOnly: true } as const;

let runtime: RuntimeState;
let headers: Record<string, string>;

beforeEach(() => {
  fault.enabled = false;
  fault.invalidated = 0;
  runtime = new RuntimeState({ authSecret: randomBytes(32).toString('hex') });
  headers = createSignedAuthHeaders(actorId, {}, runtime);
  resetDailyBriefService();
});

function post(body: unknown, requestId: string, version: number, overrides: HeadersInit = {}) {
  const requestHeaders = new Headers({
    ...headers,
    'x-request-id': requestId,
    'idempotency-key': `idem-${requestId}`,
    'if-match': `"v${version}"`,
  });
  new Headers(overrides).forEach((value, key) => requestHeaders.set(key, value));
  return POST(new Request(url, {
    method: 'POST',
    headers: requestHeaders,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
}

const profiles = [
  {
    syncState: 'synced', authorized: true, readiness: 'ready', included: true, excluded: 0,
    outcome: 'signed_off', adhoc: false, decisionType: 'prioritize_now', carryCount: 0,
  },
  {
    syncState: 'pending_sync', authorized: true, readiness: 'partial_ready', included: true, excluded: 0,
    outcome: 'deferred', adhoc: false, decisionType: 'defer_to_tomorrow', carryCount: 1,
  },
  {
    syncState: 'revoked', authorized: false, readiness: 'ready', included: false, excluded: 0,
    outcome: 'awaiting_evidence', adhoc: false, decisionType: 'convert_signal_to_todo', carryCount: 1,
  },
  {
    syncState: 'synced', authorized: true, readiness: 'ready', included: false, excluded: 1,
    outcome: 'unresolved_alert', adhoc: true, decisionType: 'convert_signal_to_todo', carryCount: 1,
  },
] as const;

type Action = 'morning_brief' | 'evening_brief' | 'daily_decision' | 'diff_carryover';

async function exerciseReceipts() {
  const recorded = vi.spyOn(runtime, 'recordIdempotency');
  const inputSignatures = new Set<string>();
  const expectedSignatures = new Set<string>();
  const unreadable = new Map<Action, { count: number; first: string }>();

  for (let index = 0; index < 256; index += 1) {
    const service = resetDailyBriefService();
    const executions = {
      morning_brief: vi.spyOn(service, 'createOrRefreshMorningBrief'),
      evening_brief: vi.spyOn(service, 'createEveningBrief'),
      daily_decision: vi.spyOn(service, 'applyDecision'),
      diff_carryover: vi.spyOn(service, 'computeDiff'),
    };
    const profile = profiles[index % profiles.length]!;
    const businessDate = `2026-12-${String(1 + Math.floor(index / 16)).padStart(2, '0')}`;
    const nextDate = `2026-12-${String(2 + Math.floor(index / 16)).padStart(2, '0')}`;
    const minute = String(5 + Math.floor(index / 4) % 4 * 10).padStart(2, '0');
    const generatedAt = `${businessDate}T14:${minute}:00.000Z`;
    const computedAt = `${businessDate}T14:${minute}:0${index % profiles.length}.000Z`;
    const start = `${businessDate}T00:00:00.000Z`;
    const end = `${businessDate}T16:00:00.000Z`;
    const timezone = profile.adhoc ? 'UTC' : 'Asia/Shanghai';
    const observedAt = profile.excluded ? `${businessDate}T17:00:00.000Z` : generatedAt;
    const deferredDate = profile.outcome === 'deferred'
      ? `2026-12-${String(3 + Math.floor(index / 16)).padStart(2, '0')}`
      : null;
    const ownerActorId = profile.outcome === 'awaiting_evidence' ? actorId : null;
    const checkpoint = profile.adhoc ? end : null;
    const outcome = {
      originWorkItemKey: itemKey, title: '核验 a\u2028b 与 🧪', category: 'evidence_gap',
      severity: 'warn', deepLinkHref: '/today', outcome: profile.outcome,
      isAdhocEveningItem: profile.adhoc, deferredUntilDate: deferredDate,
      ownerActorId, evidenceNote: '合成证据', decidedAt: generatedAt,
    };

    const cases = [
      {
        action: 'morning_brief',
        input: {
          timezone, windowStart: start, windowEnd: end, generatedAt,
          sources: [{
            sourceId: 'src_work', sourceKind: 'work_items', label: '工作项',
            syncState: profile.syncState, syncedAt: profile.syncState === 'synced' ? start : null,
            authorized: profile.authorized,
          }],
          sourceItems: [{
            originWorkItemKey: itemKey, sourceId: 'src_work', category: 'evidence_gap',
            severity: 'warn', title: outcome.title, summary: '人工核验', deepLinkHref: '/today',
            observedAt,
          }],
        },
        expected: {
          morningBrief: {
            snapshot: { businessDate, period: 'morning', manualOnly: true, generatedAt },
            timezone, readiness: profile.readiness, excludedOutOfWindowCount: profile.excluded,
            originWorkItemKeys: profile.included ? [itemKey] : [], duplicateWorkItemsCreated: 0,
          },
        },
        status: 201, from: 1, to: 2, allowed: ['daily_decision', 'evening_brief'],
      },
      {
        action: 'evening_brief',
        input: { windowStart: start, windowEnd: end, reportObservedAt: generatedAt, generatedAt, itemOutcomes: [outcome] },
        expected: {
          eveningBrief: {
            snapshot: { businessDate, period: 'evening', generatedAt },
            originalMorningOutcomes: profile.adhoc ? [] : [outcome],
            adhocEveningItems: profile.adhoc ? [outcome] : [],
          },
        },
        status: 201, from: 2, to: 3, allowed: ['diff_carryover'],
      },
      {
        action: 'daily_decision',
        input: {
          expectedBriefVersion: 1, currentBriefVersion: 1, actionType: profile.decisionType,
          itemKey, decidedAt: generatedAt, deferredUntilDate: deferredDate, reviewCheckpointAt: checkpoint,
        },
        expected: {
          decision: {
            businessDate, actionType: profile.decisionType, deferredUntilDate: deferredDate,
            decidedAt: generatedAt, reviewCheckpointAt: checkpoint, itemKey, actorId,
            deduplicatedExistingTodo: false, duplicateWorkItemsCreated: 0,
            externalCalendarMutated: false, invitationsSent: 0, autoApprovedCount: 0,
          },
        },
        status: 200, from: 3, to: 4, allowed: ['evening_brief', 'diff_carryover'],
      },
      {
        action: 'diff_carryover',
        input: { computedAt, manualFallbackOutcomes: [] },
        expected: {
          diff: {
            businessDate, nextBusinessDate: nextDate, computedAt,
            manualReconciliationMode: false, morningItemKeys: profile.included ? [itemKey] : [],
            signedOffKeys: profile.carryCount === 0 ? [itemKey] : [],
            nextDayCarryover: profile.carryCount === 0 ? [] : [{
              originWorkItemKey: itemKey, carryReason: profile.outcome,
              targetBusinessDate: deferredDate ?? nextDate,
            }],
            duplicateWorkItemsCreated: 0,
          },
        },
        status: 200, from: 4, to: 4, allowed: ['carryover_to_next_morning'],
      },
    ] as const;

    for (const entry of cases) {
      const { action, status, from, to } = entry;
      const requestId = `req-r9o-${index}-${action}`;
      const operationId = `op-r9o-${index}-${action}`;
      const payload = { ...common, businessDate, action, operationId, ...entry.input };
      inputSignatures.add(JSON.stringify([action, businessDate, entry.input]));
      expectedSignatures.add(JSON.stringify(entry.expected));

      const writes = recorded.mock.calls.length;
      const response = await post(payload, requestId, from);
      expect(service.getTenantVersion(tenantId)).toBe(to);
      expect(executions[action]).toHaveBeenCalledTimes(1);
      expect(recorded).toHaveBeenCalledTimes(writes + 1);
      const wasUsed = response.bodyUsed;
      const first = await response.json().then(
        (value: unknown) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error: String(error) }),
      );
      if (wasUsed || !first.ok) {
        const failure = unreadable.get(action);
        unreadable.set(action, {
          count: (failure?.count ?? 0) + 1,
          first: failure?.first ?? `bodyUsed=${wasUsed}, json=${first.ok ? 'resolved' : first.error}`,
        });
      }

      const expectedEnvelope = {
        ok: true, status, requestId, operationId,
        meta: {
          workRev: to, planRev: 1, graphRev: 1, nodeRev: 1, policyEpoch: 1,
          controlEpoch: 1, allowedActions: entry.allowed, blockingReasons: [],
        },
        data: entry.expected,
      };
      const etag = `"v${to}"`;
      expect(response.status).toBe(status);
      expect(Object.fromEntries(response.headers)).toEqual({
        'cache-control': 'no-store', 'content-type': 'application/json',
        etag, 'x-request-id': requestId,
      });
      const stored = recorded.mock.lastCall?.[0];
      expect(stored).toMatchObject({
        tenantId, actorId, scope: `daily:${tenantId}:${action}`,
        idempotencyKey: `idem-${requestId}`, operationId,
        status, etagVersion: to, body: expectedEnvelope,
      });

      // Use the original precondition and a different request ID on repeat.
      const replay = await post(payload, `${requestId}-retry`, from, {
        'idempotency-key': `idem-${requestId}`,
      });
      expect(replay.status).toBe(status);
      expect(Object.fromEntries(replay.headers)).toEqual({
        'cache-control': 'no-store', 'content-type': 'application/json',
        etag, 'x-idempotency-replayed': 'true',
      });
      expect(replay.bodyUsed).toBe(false);
      const replayBody: unknown = await replay.json();
      expect(replayBody).toMatchObject(expectedEnvelope);
      expect(replayBody).toEqual(stored?.body);
      if (first.ok) {
        expect(first.value).toEqual(replayBody);
      }
      expect(executions[action]).toHaveBeenCalledTimes(1);
      expect(recorded).toHaveBeenCalledTimes(writes + 1);
      expect(service.getTenantVersion(tenantId)).toBe(to);
      const bundle = service.getBriefBundle({ tenantId, projectId, businessDate });
      expect(bundle.decisions).toHaveLength(to === 4 ? 1 : 0);
      expect(bundle.morningBrief?.briefVersion).toBe(1);
    }
  }

  expect(inputSignatures.size).toBe(1024);
  expect(expectedSignatures.size).toBe(1024);
  console.log(`R9O_CASES=${inputSignatures.size}`);
  console.log(`R9O_INVALIDATED=${fault.invalidated}`);
  expect(Object.fromEntries(unreadable)).toEqual({});
  expect(fault.invalidated).toBe(0);
}

it('reads first receipts and replays with native response behavior', exerciseReceipts, 30_000);

it('reads first receipts and replays when reading a clone invalidates the original', async () => {
  fault.enabled = true;
  await exerciseReceipts();
}, 30_000);

it('preserves validation and domain errors without recording or retrying writes', async () => {
  fault.enabled = true;
  const service = resetDailyBriefService();
  const recorded = vi.spyOn(runtime, 'recordIdempotency');
  const decision = {
    ...common, businessDate: day, action: 'daily_decision', operationId: 'op-r9o-negative',
    expectedBriefVersion: 1, currentBriefVersion: 1, actionType: 'defer_to_tomorrow',
    itemKey, deferredUntilDate: decisionDeadline,
  };

  const errors: { body: unknown; headers?: HeadersInit; status: number; code: string }[] = [
    { body: decision, headers: { cookie: '' }, status: 401, code: 'UNAUTHENTICATED_CLEAR_SCREEN' },
    { body: '{', status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
    { body: { ...decision, action: 'nonsense' }, status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
    { body: { ...decision, operationId: undefined }, status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
    { body: decision, headers: { 'idempotency-key': '' }, status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' },
    { body: decision, headers: { 'if-match': 'W/"v1"' }, status: 412, code: 'PRECONDITION_VERSION_MISMATCH' },
    { body: { ...decision, currentBriefVersion: 2 }, status: 412, code: 'PRECONDITION_VERSION_MISMATCH' },
    { body: { ...decision, deferredUntilDate: null }, status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
    {
      body: {
        ...common, businessDate: day, action: 'evening_brief', operationId: decision.operationId,
        windowStart, windowEnd, reportObservedAt: windowStart, latestEveningDecisionAt: windowEnd,
        itemOutcomes: [],
      },
      status: 409, code: 'CONFLICT_PARAMS_OR_INVALIDATED',
    },
  ];
  for (const [index, entry] of errors.entries()) {
    const requestId = `req-r9o-negative-${index}`;
    const response = await post(entry.body, requestId, 1, entry.headers);
    expect(response.status).toBe(entry.status);
    expect(response.headers.get('x-request-id')).toBe(requestId);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('x-idempotency-replayed')).toBe(false);
    expect(await response.json()).toMatchObject({
      ok: false, status: entry.status, code: entry.code, requestId,
      clearClientCache: entry.status === 401,
    });
  }

  const missing = await post({
    ...common, businessDate: day, action: 'diff_carryover', operationId: decision.operationId,
  }, 'req-r9o-missing', 1);
  expect(missing.status).toBe(404);
  expect(missing.headers.get('content-type')).toBe('application/json; charset=utf-8');
  expect(missing.headers.get('x-request-id')).toBe('req-r9o-missing');
  expect(await missing.text()).toBe('{"code":"NOT_FOUND","message":"Resource not found"}');
  expect(recorded).not.toHaveBeenCalled();
  expect(service.getTenantVersion(tenantId)).toBe(1);

  const created = await post(decision, 'req-r9o-created', 1);
  expect(created.status).toBe(200);
  const conflict = await post({ ...decision, itemKey: 'wi_altered' }, 'req-r9o-conflict', 2);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    ok: false, code: 'CONFLICT_PARAMS_OR_INVALIDATED',
    message: 'operationId was previously used with different request parameters or scope',
  });

  const writeFailure = vi.spyOn(service, 'applyDecision').mockImplementationOnce(() => {
    throw new Error('synthetic domain write failure');
  });
  const failed = await post({ ...decision, operationId: 'op-r9o-write-failure' }, 'req-r9o-write-failure', 2);
  expect(failed.status).toBe(422);
  expect(await failed.json()).toMatchObject({ ok: false, message: 'synthetic domain write failure' });
  expect(writeFailure).toHaveBeenCalledTimes(1);
  expect(recorded).toHaveBeenCalledTimes(1);
  expect(service.getTenantVersion(tenantId)).toBe(2);

  const read = await GET(new Request(`${url}?projectId=${projectId}&businessDate=${day}`, { headers }));
  expect(read.status).toBe(200);
  expect(read.headers.get('etag')).toBe('"v2"');
  expect(await read.json()).toMatchObject({
    data: { manualOnly: true, morningBrief: null, eveningBrief: null, decisions: [{ itemKey }], version: 2 },
  });
});

it('preserves a failed idempotency record as an error after one domain write', async () => {
  const service = resetDailyBriefService();
  const write = vi.spyOn(service, 'applyDecision');
  const record = vi.spyOn(runtime, 'recordIdempotency').mockImplementationOnce(() => {
    throw new Error('synthetic receipt write failure');
  });
  const response = await post({
    ...common, businessDate: day, action: 'daily_decision', operationId: 'op-r9o-record-failure',
    expectedBriefVersion: 1, currentBriefVersion: 1, actionType: 'prioritize_now', itemKey,
  }, 'req-r9o-record-failure', 1);
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ ok: false, message: 'synthetic receipt write failure' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(record).toHaveBeenCalledTimes(1);
  expect(service.getTenantVersion(tenantId)).toBe(2);
});
