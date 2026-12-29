import { randomBytes, randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { beforeEach, expect, expectTypeOf, it, vi } from 'vitest';
import { RuntimeState, type StoredIdempotencyRecord } from '@/http';
import {
  resetRemindersP9Service,
  type ReminderChannelKind,
} from '@/orchestration/reminders-p9';
import { GET, PATCH } from '../../../app/api/v1/reminders/[id]/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

let runtime: RuntimeState;
let faultEnabled = false;

vi.mock('@/http', async (importOriginal) => {
  const http = await importOriginal<typeof import('@/http')>();
  return { ...http, getRuntimeState: () => runtime };
});

vi.mock('next/server', async (importOriginal) => {
  const server = await importOriginal<typeof import('next/server')>();

  function simulateCloneReadFault(response: NextResponse) {
    if (!faultEnabled) return;
    const clone = response.clone.bind(response);
    response.clone = () => {
      const copy = clone();
      const json = copy.json.bind(copy);
      copy.json = async () => {
        const value: unknown = await json();
        // Model the observable effect of GC after reading the clone.
        await response.arrayBuffer();
        return value;
      };
      return copy;
    };
  }

  class SyntheticNextResponse extends server.NextResponse {
    constructor(body?: BodyInit | null, init?: ResponseInit) {
      super(body, init);
      simulateCloneReadFault(this);
    }

    static override json<T>(body: T, init?: ResponseInit): NextResponse<T> {
      const response = server.NextResponse.json(body, init);
      simulateCloneReadFault(response);
      return response;
    }
  }

  return { ...server, NextResponse: SyntheticNextResponse };
});

const tenantId = 'tenant_synth_001';
const actorId = 'approver_a';
const projectId = 'proj_synth_pilot_a';
const origin = 'https://reminders.invalid';
const subjects = [
  '发票对账', '季度续约', '库存盘点', '付款审批',
  '供应商复核', '报价确认', '发布复核', '差旅审计',
];
const dueSlots = [
  '2030-01-07T01:00:00.000Z', '2030-01-07T05:00:00.000Z',
  '2030-01-08T01:00:00.000Z', '2030-01-08T05:00:00.000Z',
];
const audiences = ['前台', '财务', '采购', '销售', '法务', '运维', '仓储', '经理'];
const actions = ['trigger_due', 'advance_stage', 'record_late_receipt', 'disable'] as const;
type Action = typeof actions[number];

function businessCase(action: Action, subject: string, dueAt: string, variant: number) {
  const scenario = `${subject} / ${audiences[variant]} / ${dueAt}`;
  if (action === 'trigger_due') {
    const pushOptions = [
      { pushChannelRequested: false },
      { pushChannelRequested: true, pushPermission: 'granted', targetPushChannel: 'ios_push' },
      { pushChannelRequested: true, pushPermission: 'denied', targetPushChannel: 'mac_push' },
      { pushChannelRequested: true, pushPermission: 'granted', targetPushChannel: 'mac_push',
        quietHoursBypassRequested: true, quietHoursBypassApproved: false },
    ] as const;
    const options = pushOptions[variant % 4];
    if (!options) throw new Error('Missing push scenario');
    return {
      payload: { action, expectedEventVersion: 1, ...options, outputSummary: scenario },
      expected: {
        reminder: { version: 2, emittedCount: 1, audit: { currentStage: 'dispatched' } },
        emitted: true, emittedCountDelta: 1, suppressedReason: null,
        pushBlocked: variant % 4 >= 2, silentFallbackUsed: false,
      },
    };
  }
  if (action === 'advance_stage') {
    const stages = ['dispatched', 'delivered', 'read', 'handled'] as const;
    const nextStage = stages[variant % 4];
    if (!nextStage) throw new Error('Missing stage');
    const channel = variant < 4 ? 'internal_inbox' : 'mac_push';
    const deviceReceiptId = `回执 ${scenario}`;
    return {
      payload: { action, nextStage, channel, expectedEventVersion: 1, deviceReceiptId },
      expected: {
        reminder: {
          version: 2, itemClosed: nextStage === 'handled', audit: { currentStage: nextStage },
          channels: { [channel]: { stage: nextStage, deviceReceiptId } },
        },
      },
    };
  }
  if (action === 'record_late_receipt') {
    const channels: ReminderChannelKind[] = ['internal_inbox', 'ios_push', 'mac_push'];
    const channel = channels[variant % channels.length];
    if (!channel) throw new Error('Missing late receipt channel');
    const reportedStage = variant < 4 ? 'delivered' : 'read';
    const receiptId = `离线回执 ${scenario}`;
    return {
      payload: { action, channel, receiptId, reportedStage },
      expected: {
        reminder: {
          version: 3, itemClosed: true, audit: { currentStage: 'handled' },
          lateReceiptsAudit: [{
            channel, receiptId, reportedStage, resurrected: false,
            ignoredReason: 'ALREADY_HANDLED_NO_RESURRECTION',
          }],
        },
        lateReceiptIgnored: true, resurrected: false,
      },
    };
  }

  const reason = `改由人工跟进：${scenario}\n核对“原始安排”`;
  return {
    payload: { action, reason: `  ${reason}  ` },
    expected: { reminder: { version: 2, disabled: true, disabledReason: reason } },
  };
}

let service: ReturnType<typeof resetRemindersP9Service>;
let authHeaders: Record<string, string>;

beforeEach(() => {
  faultEnabled = false;
  runtime = new RuntimeState({ authSecret: randomBytes(32).toString('hex') });
  service = resetRemindersP9Service();
  authHeaders = createSignedAuthHeaders(actorId, {}, runtime);
});

function seed(id: string, title: string, dueAt: string, handled = false) {
  service.createReminder({
    reminderId: id, tenantId, projectId, recipientActorId: actorId,
    title, body: '合成提醒正文', scheduleKind: 'one_shot', dueAt,
  });
  if (handled) {
    service.advanceReminderStage({
      reminderId: id, tenantId, actorId, nextStage: 'handled', channel: 'internal_inbox',
      expectedEventVersion: 1, recipientAuthorized: true,
    });
  }
}

function context(id: string) {
  return { params: Promise.resolve({ id }) };
}

function patchRequest(id: string, body: unknown, requestHeaders: Record<string, string>) {
  return new Request(`${origin}/api/v1/reminders/${id}`, {
    method: 'PATCH', headers: { ...authHeaders, ...requestHeaders }, body: JSON.stringify(body),
  });
}

function expectedHeaders(requestId: string, version?: number, replayed = false) {
  return {
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-request-id': requestId,
    ...(version === undefined ? {} : { etag: `"v${version}"` }),
    ...(replayed ? { 'x-idempotency-replayed': 'true' } : {}),
  };
}

function expectHeaders(response: Response, expected: Record<string, string>) {
  expect(Object.fromEntries(response.headers)).toEqual(expected);
}

type ReadFailure = { count: number; firstError: string };
type Coverage = {
  input: Set<string>;
  expected: Set<string>;
  unreadable: Partial<Record<Action, ReadFailure>>;
  used: number;
};

async function exercise(
  action: Action, subject: string, dueAt: string, variant: number, coverage: Coverage,
  writes: ReturnType<typeof watchWrites>,
) {
  const { payload, expected } = businessCase(action, subject, dueAt, variant);
  const title = `${subject} / ${audiences[variant]}`;
  coverage.input.add(JSON.stringify({ title, dueAt, payload }));
  coverage.expected.add(JSON.stringify({ title, dueAt, ...expected }));

  const id = `synthetic-reminder-${coverage.input.size}`;
  const existingVersion = action === 'record_late_receipt' ? 2 : 1;
  seed(id, title, dueAt, existingVersion === 2);
  for (const spy of Object.values(writes)) spy.mockClear();

  const operationId = randomUUID();
  const requestId = 'r9r-first-receipt';
  const headers = {
    'idempotency-key': randomUUID(),
    'x-operation-id': operationId,
    'if-match': `"v${existingVersion}"`,
    'x-request-id': requestId,
  };
  const first = await PATCH(patchRequest(id, payload, headers), context(id));
  const version = expected.reminder.version;
  expect(first.status).toBe(200);
  expectHeaders(first, expectedHeaders(requestId, version));
  expect(writes[action]).toHaveBeenCalledTimes(1);
  expect(writes.record).toHaveBeenCalledTimes(1);
  const saved = service.getReminder(tenantId, id);
  expect(saved).toMatchObject({ ...expected.reminder, title, dueAt });
  const expectedBody = {
    ok: true, status: 200, requestId, operationId,
    meta: {
      workRev: version, planRev: 1, graphRev: 1, nodeRev: 1, policyEpoch: 1,
      controlEpoch: 1, allowedActions: ['advance_stage', 'trigger_due', 'disable'],
      blockingReasons: [],
    },
    data: { ...expected, reminder: saved },
  };
  expect(writes.record.mock.calls[0]?.[0]).toMatchObject({
    status: 200, body: expectedBody, etagVersion: version, operationId, tenantId, actorId,
    scope: `reminders:${id}:patch`, idempotencyKey: headers['idempotency-key'],
  });

  // Read the actual returned Response after the command and its receipt write.
  if (first.bodyUsed) coverage.used++;
  let firstBody: unknown;
  try {
    firstBody = await first.json();
  } catch (error) {
    if (!(error instanceof TypeError) || !first.bodyUsed) throw error;
    const failure = coverage.unreadable[action] ?? { count: 0, firstError: error.message };
    failure.count++;
    coverage.unreadable[action] = failure;
  }
  if (firstBody !== undefined) expect(firstBody).toStrictEqual(expectedBody);

  const replayRequestId = 'r9r-replay-receipt';
  const replay = await PATCH(
    patchRequest(id, payload, { ...headers, 'x-request-id': replayRequestId }),
    context(id),
  );
  expect(replay.status).toBe(200);
  expectHeaders(replay, expectedHeaders(replayRequestId, version, true));
  expect(replay.bodyUsed).toBe(false);
  expect(await replay.json()).toStrictEqual(expectedBody);
  expect(writes[action]).toHaveBeenCalledTimes(1);
  expect(writes.record).toHaveBeenCalledTimes(1);
  expect(service.getReminder(tenantId, id)).toStrictEqual(saved);
}

function watchWrites() {
  return {
    trigger_due: vi.spyOn(service, 'triggerDueReminder'),
    advance_stage: vi.spyOn(service, 'advanceReminderStage'),
    record_late_receipt: vi.spyOn(service, 'recordLateDeviceReceipt'),
    disable: vi.spyOn(service, 'disableReminder'),
    record: vi.spyOn(runtime, 'recordIdempotency'),
  };
}

it('calibrates clone-read stream loss on only the synthetic response instance', async () => {
  faultEnabled = true;
  const original = NextResponse.json({ ok: true });
  expect(original.bodyUsed).toBe(false);
  expect(await original.clone().json()).toEqual({ ok: true });
  expect(original.bodyUsed).toBe(true);
  await expect(original.json()).rejects.toBeInstanceOf(TypeError);
  expect(await new Response('healthy').text()).toBe('healthy');
});

it('returns readable first and replay receipts for all actions in the normal runtime', async () => {
  const coverage: Coverage = { input: new Set(), expected: new Set(), unreadable: {}, used: 0 };
  const writes = watchWrites();
  for (const action of actions) {
    await exercise(action, '季度续约', '2030-01-07T05:00:00.000Z', 2, coverage, writes);
  }
  expect(coverage.unreadable).toEqual({});
  expect(coverage.used).toBe(0);
});

it('returns readable first and replay receipts despite clone-read stream loss', async () => {
  faultEnabled = true;
  const coverage: Coverage = { input: new Set(), expected: new Set(), unreadable: {}, used: 0 };
  const writes = watchWrites();
  let caseCount = 0;
  for (const action of actions) {
    for (const subject of subjects) {
      for (const dueAt of dueSlots) {
        for (let variant = 0; variant < audiences.length; variant++) {
          await exercise(action, subject, dueAt, variant, coverage, writes);
          caseCount++;
        }
      }
    }
  }
  expect(caseCount).toBeGreaterThanOrEqual(1024);
  expect(coverage.input.size).toBe(caseCount);
  expect(coverage.expected.size).toBe(caseCount);
  console.log(`R9R_CASES=${caseCount} FIRST_BODY_USED=${coverage.used}`);
  expect(coverage.unreadable).toEqual({});
  expect(coverage.used).toBe(0);
}, 60_000);

it('preserves readable GET, uniform 404, validation, preconditions and conflict receipts', async () => {
  faultEnabled = true;
  const id = 'synthetic-negative-reminder';
  seed(id, '离线提醒', '2030-01-07T01:00:00.000Z');
  const writes = watchWrites();
  const requestId = 'r9r-negative-request';
  const idempotencyKey = randomUUID();
  const operationId = randomUUID();
  const headers = { 'x-request-id': requestId, 'x-operation-id': operationId };
  const valid = { ...headers, 'idempotency-key': idempotencyKey, 'if-match': '"v1"' };
  const get = await GET(
    new Request(`${origin}/api/v1/reminders/${id}`, { headers: { ...authHeaders, ...headers } }),
    context(id),
  );
  expect(get.status).toBe(200);
  expectHeaders(get, expectedHeaders(requestId, 1));
  expect(get.bodyUsed).toBe(false);
  expect(await get.json()).toMatchObject({
    ok: true, status: 200, requestId, operationId: null,
    data: { reminder: { reminderId: id, version: 1 } },
  });

  const payload = { action: 'disable', reason: '改到下期' };
  const unauthorized = await PATCH(
    new Request(`${origin}/api/v1/reminders/${id}`, { method: 'PATCH', headers }),
    context(id),
  );
  expect(unauthorized.status).toBe(401);
  expectHeaders(unauthorized, expectedHeaders(requestId));
  expect(await unauthorized.json()).toMatchObject({
    code: 'UNAUTHENTICATED_CLEAR_SCREEN', clearClientCache: true,
  });

  const missing = await PATCH(patchRequest(id, payload, valid), context('synthetic-missing'));
  expect(missing.status).toBe(404);
  expectHeaders(missing, { ...expectedHeaders(requestId), 'content-type': 'application/json; charset=utf-8' });
  expect(await missing.text()).toBe('{"code":"NOT_FOUND","message":"Resource not found"}');

  const invalid: [unknown, Record<string, string>, number, string][] = [
    [{ action: 'disable', reason: '' }, valid, 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
    [payload, headers, 400, 'IDEMPOTENCY_KEY_REQUIRED'],
    [payload, { ...valid, 'if-match': '' }, 412, 'PRECONDITION_REQUIRED'],
    [payload, { ...valid, 'if-match': 'W/"v1"' }, 412, 'PRECONDITION_VERSION_MISMATCH'],
    [payload, { ...valid, 'if-match': '"v2"' }, 412, 'PRECONDITION_VERSION_MISMATCH'],
    [{ action: 'trigger_due', expectedEventVersion: 2 }, valid, 409, 'CONFLICT_PARAMS_OR_INVALIDATED'],
  ];
  for (const [body, inputHeaders, status, code] of invalid) {
    const failure = await PATCH(patchRequest(id, body, inputHeaders), context(id));
    expect(failure.status).toBe(status);
    expectHeaders(failure, expectedHeaders(requestId));
    expect(failure.bodyUsed).toBe(false);
    expect(await failure.json()).toMatchObject({ ok: false, status, code, requestId });
    expect(writes.disable).not.toHaveBeenCalled();
    expect(writes.record).not.toHaveBeenCalled();
    expect(service.getReminder(tenantId, id)?.version).toBe(1);
  }
  expect(writes.trigger_due).toHaveBeenCalledTimes(1);

  const first = await PATCH(patchRequest(id, payload, valid), context(id));
  expect(first.status).toBe(200);
  const conflict = await PATCH(patchRequest(id, { ...payload, reason: '改由他人' }, valid), context(id));
  expect(conflict.status).toBe(409);
  expectHeaders(conflict, expectedHeaders(requestId));
  expect(await conflict.json()).toMatchObject({
    code: 'CONFLICT_PARAMS_OR_INVALIDATED', operationId, requestId,
  });
  expect(writes.disable).toHaveBeenCalledTimes(1);
  expect(writes.record).toHaveBeenCalledTimes(1);
  expect(service.getReminder(tenantId, id)?.disabledReason).toBe(payload.reason);
});

it('typechecks materialized JSON as receipt data and rejects response streams', () => {
  expectTypeOf<{ ok: true; data: { version: number } }>()
    .toExtend<StoredIdempotencyRecord['body']>();
  expectTypeOf<NextResponse>().not.toExtend<StoredIdempotencyRecord['body']>();
  expectTypeOf<ReadableStream>().not.toExtend<StoredIdempotencyRecord['body']>();
});
