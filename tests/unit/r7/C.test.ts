import { describe, expect, it } from 'vitest';
import {
  MultiTurnConversationEngine,
  MultiTurnError,
} from '@/domain/conversations/multiturn';

type HandoffInput = Parameters<MultiTurnConversationEngine['sendTargetedHandoff']>[0];
type StatusEvent = Parameters<MultiTurnConversationEngine['updateTargetedHandoffStatus']>[1];
type DeliveryStatus = ReturnType<MultiTurnConversationEngine['updateTargetedHandoffStatus']>['deliveryStatus'];

const sentAt = '2026-12-29T00:00:00.000Z';
const retryAt = '2026-12-29T00:00:10.000Z';
const statusTimes = [
  '2026-12-29T00:00:01.000Z',
  '2026-12-29T00:00:02.000Z',
  '2026-12-29T00:00:03.000Z',
  '2026-12-29T00:00:04.000Z',
] as const;
const unavailable = {
  code: 'HANDOFF_TARGET_UNAVAILABLE_NO_REROUTE',
  details: { rerouteToOtherBotForbidden: true },
};
const conflict = { code: 'HANDOFF_OPERATION_CONFLICT' };

function createSource(
  engine: MultiTurnConversationEngine,
  conversationId: string,
  tenantId = 'synth-tenant',
  actorId = 'synth-operator',
): void {
  engine.createSession({
    tenantId,
    actorId,
    conversationId,
    projectId: 'synth-planning',
    botId: 'synth-planner',
    title: '离线计划样本',
    executionMode: 'byok',
    now: sentAt,
  });
}

function fixture(): { engine: MultiTurnConversationEngine; request: HandoffInput } {
  const engine = new MultiTurnConversationEngine();
  createSource(engine, 'source-plan');
  createSource(engine, 'source-review');
  return {
    engine,
    request: {
      tenantId: 'synth-tenant',
      actorId: 'synth-operator',
      sourceConversationId: 'source-plan',
      operationId: 'handoff-operation',
      targetProjectId: 'synth-architecture',
      targetThreadId: 'architecture-thread',
      targetThreadTitle: '技术架构',
      targetBotId: 'synth-architect',
      targetAuthorized: true,
      selectedExcerpt: '请规划离线库存核对',
      sourceVersionLink: 'conv://plan/v1#stock',
      returnLocation: 'conv://plan#review',
      allowInference: false,
      now: sentAt,
    },
  };
}

function intentValues(input: HandoffInput): unknown[] {
  return [
    input.sourceConversationId, input.targetProjectId, input.targetThreadId, input.targetBotId,
    input.selectedExcerpt, input.sourceVersionLink, input.scopeDirective ?? '只规划',
    input.returnLocation, input.allowInference,
  ];
}

const profiles = [
  { name: 'planning-only', input: {}, scope: '只规划', modelCalls: 0 },
  {
    name: 'cost-review',
    input: {
      scopeDirective: '只规划',
      selectedExcerpt: '整理合成成本分类',
      sourceVersionLink: 'conv://plan/v2#cost',
      returnLocation: 'conv://plan#budget',
    },
    scope: '只规划',
    modelCalls: 0,
  },
  {
    name: 'draft-inference',
    input: {
      allowInference: true,
      scopeDirective: '只生成草案',
      selectedExcerpt: '为样本订单生成草案',
      sourceVersionLink: 'conv://plan/v3#orders',
    },
    scope: '只生成草案',
    modelCalls: 1,
  },
  {
    name: 'field-audit',
    input: {
      scopeDirective: '只核对字段',
      selectedExcerpt: '核对样本台账的日期字段',
      returnLocation: 'conv://plan#dates',
    },
    scope: '只核对字段',
    modelCalls: 0,
  },
] satisfies Array<{ name: string; input: Partial<HandoffInput>; scope: string; modelCalls: number }>;

const retries = [
  { name: 'exact-intent', change: {}, sameIntent: true },
  { name: 'other-source', change: { sourceConversationId: 'source-review' }, sameIntent: false },
  { name: 'other-project', change: { targetProjectId: 'synth-audit' }, sameIntent: false },
  { name: 'other-thread-same-title', change: { targetThreadId: 'other-architecture-thread' }, sameIntent: false },
  { name: 'other-bot', change: { targetBotId: 'synth-reviewer' }, sameIntent: false },
  { name: 'changed-excerpt', change: { selectedExcerpt: '切换为样本发货计划' }, sameIntent: false },
  { name: 'changed-version', change: { sourceVersionLink: 'conv://plan/v4#new' }, sameIntent: false },
  { name: 'changed-scope', change: { scopeDirective: '只列风险' }, sameIntent: false },
  { name: 'changed-return', change: { returnLocation: 'conv://plan#summary' }, sameIntent: false },
  { name: 'changed-inference', change: {}, sameIntent: false },
] satisfies Array<{ name: string; change: Partial<HandoffInput>; sameIntent: boolean }>;

const targets = [
  { name: 'available', input: { targetAuthorized: true, targetArchived: false }, error: undefined },
  { name: 'unauthorized', input: { targetAuthorized: false, targetArchived: false }, error: unavailable },
  { name: 'archived', input: { targetAuthorized: true, targetArchived: true }, error: unavailable },
  { name: 'archived-and-unauthorized', input: { targetAuthorized: false, targetArchived: true }, error: unavailable },
] as const;

type ReceiptTrace = {
  events: StatusEvent[];
  receipts: Array<readonly [status: DeliveryStatus, updatedAt: string]>;
};

const traces = [
  { events: [], receipts: [] },
  { events: ['accepted'], receipts: [['accepted', statusTimes[0]]] },
  { events: ['replied'], receipts: [['replied', statusTimes[0]]] },
  { events: ['accepted', 'accepted'], receipts: [['accepted', statusTimes[0]], ['accepted', statusTimes[0]]] },
  { events: ['accepted', 'replied'], receipts: [['accepted', statusTimes[0]], ['replied', statusTimes[1]]] },
  { events: ['replied', 'accepted'], receipts: [['replied', statusTimes[0]], ['replied', statusTimes[0]]] },
  { events: ['replied', 'replied'], receipts: [['replied', statusTimes[0]], ['replied', statusTimes[0]]] },
  {
    events: ['accepted', 'replied', 'accepted', 'replied'],
    receipts: [
      ['accepted', statusTimes[0]],
      ['replied', statusTimes[1]],
      ['replied', statusTimes[1]],
      ['replied', statusTimes[1]],
    ],
  },
] satisfies ReceiptTrace[];

describe('R7C · targeted handoff', () => {
  it('baseline control: delivers the original route once and preserves the legal accepted-to-replied path', () => {
    const { engine, request } = fixture();
    const first = engine.sendTargetedHandoff(request);
    expect(first).toMatchObject({
      deduplicated: false,
      record: {
        sourceConversationId: request.sourceConversationId,
        targetProjectId: request.targetProjectId,
        targetThreadId: request.targetThreadId,
        targetBotId: request.targetBotId,
        selectedExcerpt: request.selectedExcerpt,
        sourceVersionLink: request.sourceVersionLink,
        scopeDirective: '只规划',
        returnLocation: request.returnLocation,
        deliveryStatus: 'dispatched',
        modelCallsExecuted: 0,
        rerouteToOtherBotForbidden: true,
        createdAt: sentAt,
        updatedAt: sentAt,
      },
    });
    expect(engine.sendTargetedHandoff({
      ...request,
      targetThreadTitle: '技术架构评审',
      scopeDirective: '只规划',
      now: retryAt,
    })).toEqual({
      record: first.record,
      deduplicated: true,
    });
    const accepted = engine.updateTargetedHandoffStatus(first.record.handoffId, 'accepted', statusTimes[0]);
    expect(accepted).toEqual({ ...first.record, deliveryStatus: 'accepted', updatedAt: statusTimes[0] });
    const replied = engine.updateTargetedHandoffStatus(first.record.handoffId, 'replied', statusTimes[1]);
    expect(replied).toEqual({ ...first.record, deliveryStatus: 'replied', updatedAt: statusTimes[1] });
    expect(engine.sendTargetedHandoff(request)).toEqual({ record: replied, deduplicated: true });
    expect(engine.sendTargetedHandoff({ ...request, operationId: 'explicit-inference', allowInference: true }))
      .toMatchObject({ deduplicated: false, record: { modelCallsExecuted: 1 } });
  });

  it('baseline control: rejects an unavailable first send without using the operation slot', () => {
    const { engine, request } = fixture();
    expect(() => engine.sendTargetedHandoff({ ...request, targetAuthorized: false })).toThrowError(MultiTurnError);
    expect(() => engine.sendTargetedHandoff({ ...request, targetArchived: true }))
      .toThrowError(expect.objectContaining(unavailable));
    expect(engine.sendTargetedHandoff(request)).toMatchObject({
      deduplicated: false,
      record: { targetThreadId: request.targetThreadId, targetBotId: request.targetBotId },
    });
  });

  it('rejects redirecting an existing operation to a different same-title thread', () => {
    const { engine, request } = fixture();
    const original = engine.sendTargetedHandoff(request);
    const changed = { ...request, targetThreadId: 'other-architecture-thread' };
    expect(() => engine.sendTargetedHandoff(changed)).toThrowError(expect.objectContaining(conflict));
    expect(engine.sendTargetedHandoff(request)).toEqual({ record: original.record, deduplicated: true });
    const newSend = engine.sendTargetedHandoff({ ...changed, operationId: 'confirmed-other-thread' });
    expect(newSend).toMatchObject({
      deduplicated: false,
      record: { targetThreadId: changed.targetThreadId, rerouteToOtherBotForbidden: true },
    });
    expect(newSend.record.handoffId).not.toBe(original.record.handoffId);
  });

  it('checks current authorization and archive state before replaying a receipt', () => {
    const { engine, request } = fixture();
    const original = engine.sendTargetedHandoff(request);
    expect.soft(() => engine.sendTargetedHandoff({ ...request, targetArchived: true }))
      .toThrowError(expect.objectContaining(unavailable));
    expect.soft(() => engine.sendTargetedHandoff({ ...request, targetAuthorized: false }))
      .toThrowError(expect.objectContaining(unavailable));
    expect(engine.sendTargetedHandoff({ ...request, targetArchived: false, now: retryAt }))
      .toEqual({ record: original.record, deduplicated: true });
  });

  it('preserves a direct reply and its timestamp when acceptance arrives late', () => {
    const { engine, request } = fixture();
    const { record } = engine.sendTargetedHandoff(request);
    const replied = engine.updateTargetedHandoffStatus(record.handoffId, 'replied', statusTimes[0]);
    expect(replied).toEqual({ ...record, deliveryStatus: 'replied', updatedAt: statusTimes[0] });
    expect(engine.updateTargetedHandoffStatus(record.handoffId, 'accepted', statusTimes[1])).toEqual(replied);
    expect(engine.sendTargetedHandoff(request)).toEqual({ record: replied, deduplicated: true });
    expect(() => engine.updateTargetedHandoffStatus('missing-handoff', 'replied', statusTimes[0]))
      .toThrowError(expect.objectContaining({ code: 'HANDOFF_NOT_FOUND' }));
  });

  it('preserves source authorization and binds the operation to the original actor', () => {
    const { engine, request } = fixture();
    engine.sendTargetedHandoff(request);
    const otherActor = { ...request, actorId: 'synth-replacement' };
    expect(() => engine.sendTargetedHandoff(otherActor))
      .toThrowError(expect.objectContaining({ code: 'CONVERSATION_NOT_FOUND' }));
    engine.revokeSession(request.tenantId, request.sourceConversationId, statusTimes[0]);
    expect(() => engine.sendTargetedHandoff(request))
      .toThrowError(expect.objectContaining({ code: 'CONVERSATION_ACCESS_REVOKED' }));
    createSource(engine, request.sourceConversationId, request.tenantId, otherActor.actorId);
    expect(() => engine.sendTargetedHandoff(otherActor)).toThrowError(expect.objectContaining(conflict));
  });

  it('keeps tenant operation slots independent even when the IDs contain delimiters', () => {
    const { engine, request } = fixture();
    const first = { ...request, tenantId: 'synth::team', operationId: 'review' };
    const other = { ...request, tenantId: 'synth', operationId: 'team::review', sourceConversationId: 'other-source' };
    createSource(engine, first.sourceConversationId, first.tenantId);
    createSource(engine, other.sourceConversationId, other.tenantId);

    const one = engine.sendTargetedHandoff(first);
    const two = engine.sendTargetedHandoff(other);
    expect(one.deduplicated).toBe(false);
    expect(two.deduplicated).toBe(false);
    expect(two.record.handoffId).not.toBe(one.record.handoffId);
    expect(engine.sendTargetedHandoff(first)).toEqual({ record: one.record, deduplicated: true });
    expect(engine.sendTargetedHandoff(other)).toEqual({ record: two.record, deduplicated: true });
  });

  it('matches the deterministic business matrix for intent, target availability and receipt order', () => {
    const semanticCases = new Set<string>();
    let executed = 0;
    for (const profile of profiles) {
      for (const retry of retries) {
        for (const target of targets) {
          for (const trace of traces) {
            const { engine, request: base } = fixture();
            const request: HandoffInput = { ...base, ...profile.input };
            const retried: HandoffInput = { ...request, ...retry.change, ...target.input, now: retryAt };
            if (retry.name === 'changed-inference') {
              retried.allowInference = !request.allowInference;
            }
            const key = JSON.stringify([
              intentValues(request),
              intentValues(retried),
              retried.targetAuthorized,
              retried.targetArchived,
              trace.events,
            ]);
            const label = [profile.name, retry.name, target.name, trace.events.join(' → ') || 'no receipt'].join(' / ');
            expect(semanticCases.has(key), label).toBe(false);
            semanticCases.add(key);

            const first = engine.sendTargetedHandoff(request);
            expect(first, label).toMatchObject({
              deduplicated: false,
              record: {
                sourceConversationId: request.sourceConversationId,
                targetProjectId: request.targetProjectId,
                targetThreadId: request.targetThreadId,
                targetThreadTitle: request.targetThreadTitle,
                targetBotId: request.targetBotId,
                selectedExcerpt: request.selectedExcerpt,
                sourceVersionLink: request.sourceVersionLink,
                scopeDirective: profile.scope,
                returnLocation: request.returnLocation,
                allowInference: request.allowInference,
                deliveryStatus: 'dispatched',
                modelCallsExecuted: profile.modelCalls,
                rerouteToOtherBotForbidden: true,
                createdAt: sentAt,
                updatedAt: sentAt,
              },
            });

            trace.events.forEach((event, index) => {
              const expected = trace.receipts[index];
              expect(expected, label).toBeDefined();
              const receipt = engine.updateTargetedHandoffStatus(first.record.handoffId, event, statusTimes[index]);
              expect([receipt.deliveryStatus, receipt.updatedAt], label).toEqual(expected);
            });

            const [deliveryStatus, updatedAt] = trace.receipts.at(-1) ?? ['dispatched', sentAt];
            const originalReceipt = { ...first.record, deliveryStatus, updatedAt };
            const expectedError = target.error ?? (retry.sameIntent ? undefined : conflict);
            if (expectedError) {
              expect(() => engine.sendTargetedHandoff(retried), label)
                .toThrowError(expect.objectContaining(expectedError));
            } else {
              expect(engine.sendTargetedHandoff(retried), label)
                .toEqual({ record: originalReceipt, deduplicated: true });
            }
            expect(engine.sendTargetedHandoff(request), label)
              .toEqual({ record: originalReceipt, deduplicated: true });
            executed += 1;
          }
        }
      }
    }
    expect(executed).toBe(1_280);
    expect(semanticCases.size).toBe(executed);
    console.log(`R7C_CASES=${executed}`);
  });
});
