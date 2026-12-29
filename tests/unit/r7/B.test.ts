import assert from 'node:assert/strict';
import { describe, expect, it, vi } from 'vitest';
import {
  ModelSwitchCoordinator,
  type ConnectionModelEntry,
  type LeafTurnUsageReceipt,
  type SwitchModelResult,
} from '@/domain/conversations/model-switch';

const conversationId = 'r7b-conversation';
const otherConversationId = 'r7b-other-conversation';
const actor = { tenantId: 'tenant-r7b', actorId: 'actor-r7b' };
const early = '2026-01-01T00:00:00.000Z';
const late = '2026-01-01T00:00:01.000Z';

function model(
  modelId: string,
  executionMode: ConnectionModelEntry['executionMode'],
  connectionId: string,
  providerId: string,
  supportsTools: boolean,
): ConnectionModelEntry {
  const meteringTypes: Record<
    ConnectionModelEntry['executionMode'],
    ConnectionModelEntry['meteringType']
  > = {
    byok: 'byok_enterprise_api',
    n1x_vllm: 'n1x_private_vllm',
    byos_internal_self_use: 'byos_local_subscription',
  };
  return {
    modelId,
    executionMode,
    connectionId,
    providerId,
    versionOrAlias: modelId + '-v1',
    label: modelId,
    connectionLabel: connectionId,
    ...(executionMode === 'byos_internal_self_use' ? { byosClient: 'codex' } : {}),
    meteringType: meteringTypes[executionMode],
    capabilities: {
      supportsTools,
      supportsAttachments: executionMode !== 'n1x_vllm',
      supportsCancel: executionMode !== 'byos_internal_self_use',
    },
    availabilityStatus: 'available',
    unavailableReason: null,
    contextWindowTokens: 64000,
    estimatedCostPer1kCents: 2,
  };
}

const a = model('model-a', 'byok', 'connection-a', 'provider-a', true);
const b = model('model-b', 'byok', 'connection-a', 'provider-a', false);
const profiles = [
  { name: 'same-connection', pair: [a, b] },
  {
    name: 'cross-connection',
    pair: [a, model('model-b', 'byok', 'connection-b', 'provider-b', false)],
  },
  {
    name: 'private-lan',
    pair: [a, model('model-b', 'n1x_vllm', 'connection-b', 'provider-b', false)],
  },
  {
    name: 'internal-subscription',
    pair: [
      a,
      model('model-b', 'byos_internal_self_use', 'connection-b', 'provider-b', false),
    ],
  },
] as const;

function initialize(
  coordinator: ModelSwitchCoordinator,
  entry: ConnectionModelEntry,
  id = conversationId,
) {
  return coordinator.initializeConversationSelection({
    conversationId: id,
    executionMode: entry.executionMode,
    modelId: entry.modelId,
  });
}

function stage(
  coordinator: ModelSwitchCoordinator,
  target: ConnectionModelEntry,
  step: 'first' | 'second',
  now = early,
  reauthConfirmed = true,
) {
  return coordinator.switchModel({
    ...actor,
    actorRole: 'operator',
    conversationId,
    operationId: 'operation-' + step,
    targetModelId: target.modelId,
    targetConnectionId: target.connectionId,
    reauthConfirmed,
    stageOnly: true,
    now,
  });
}

function stageReceipt(
  coordinator: ModelSwitchCoordinator,
  selection: SwitchModelResult,
  turnIndex: number,
  id = conversationId,
) {
  const { modelId, executionMode } = selection.activeSelection;
  return coordinator.recordLeafTurnReceipt({
    ...actor,
    conversationId: id,
    turnId: 'turn-' + turnIndex,
    runId: 'run-' + turnIndex,
    leafOperationId: selection.switchEvent.operationId,
    turnIndex,
    modelId,
    executionMode,
    inputTokens: turnIndex * 10,
    outputTokens: turnIndex,
    costCents: turnIndex,
    stageOnly: true,
    now: selection.switchEvent.switchedAt,
  });
}

function roundTrip(
  coordinator: ModelSwitchCoordinator,
  start: ConnectionModelEntry,
  middle: ConnectionModelEntry,
  times: readonly [string, string] = [early, late],
) {
  initialize(coordinator, start);
  const first = stage(coordinator, middle, 'first', times[0]);
  coordinator.publishStagedSwitch(conversationId, first);
  const second = stage(coordinator, start, 'second', times[1]);
  return { first, second };
}

describe('R7B post-commit model switch publication', () => {
  it('baseline: stages without publishing, then projects committed selections and zero calls', () => {
    const coordinator = new ModelSwitchCoordinator([a, b]);
    const fetch = vi.fn(() => {
      throw new Error('Unexpected outbound fetch during preselection');
    });
    vi.stubGlobal('fetch', fetch);
    try {
      const initial = initialize(coordinator, a);
      const first = stage(coordinator, b, 'first');
      const receipt = stageReceipt(coordinator, first, 1);
      expect(coordinator.getActiveSelection(conversationId)).toEqual(initial);
      expect(coordinator.getSwitchHistory(conversationId)).toEqual([]);
      expect(coordinator.getLeafReceipts(conversationId)).toEqual([]);

      const payload = structuredClone({ ...first, leafReceipt: receipt });
      coordinator.publishStagedSwitch(conversationId, payload);
      // Publication owns its copies of the committed payload.
      payload.activeSelection.capabilities.supportsTools = true;
      payload.switchEvent.toModelId = 'changed-after-publication';
      payload.leafReceipt.inputTokens = 999;
      expect(coordinator.getActiveSelection(conversationId)).toEqual(first.activeSelection);
      expect(coordinator.getSwitchHistory(conversationId)).toEqual([first.switchEvent]);
      expect(coordinator.getLeafReceipts(conversationId)).toEqual([receipt]);

      const second = stage(coordinator, a, 'second');
      const secondReceipt = stageReceipt(coordinator, second, 2);
      coordinator.publishStagedSwitch(conversationId, { ...second, leafReceipt: receipt });
      coordinator.publishStagedSwitch(conversationId, { ...second, leafReceipt: secondReceipt });
      coordinator.publishStagedSwitch(conversationId, { ...second, leafReceipt: secondReceipt });
      expect(coordinator.getActiveSelection(conversationId)).toEqual(second.activeSelection);
      expect(coordinator.getSwitchHistory(conversationId)).toEqual([
        first.switchEvent,
        second.switchEvent,
      ]);
      expect(coordinator.getLeafReceipts(conversationId)).toEqual([receipt, secondReceipt]);
      expect(coordinator.summarizeUsageByModel(conversationId)).toMatchObject([
        { modelId: b.modelId, turnCount: 1, inputTokens: 10, totalCostCents: 1 },
        { modelId: a.modelId, turnCount: 1, inputTokens: 20, totalCostCents: 2 },
      ]);
      for (const staged of [first, second]) {
        expect(staged).toMatchObject({
          preSelectZeroCall: true,
          preSelectOutboundCalls: 0,
          modelCallsExecuted: 0,
          switchEvent: { preSelectZeroCall: true, modelCallsExecuted: 0 },
        });
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('baseline: blocks cross-mode staging without explicit reauthorization', () => {
    const [start, target] = profiles[2].pair;
    const coordinator = new ModelSwitchCoordinator([start, target]);
    const initial = initialize(coordinator, start);
    expect(() => stage(coordinator, target, 'first', early, false)).toThrow(
      expect.objectContaining({ code: 'EXPLICIT_REAUTH_REQUIRED', status: 409 }),
    );
    expect(coordinator.getActiveSelection(conversationId)).toEqual(initial);
    expect(coordinator.getSwitchHistory(conversationId)).toEqual([]);
  });

  it('regression: a replay after A → B → A can add its late receipt only once', () => {
    const coordinator = new ModelSwitchCoordinator([a, b]);
    const { first, second } = roundTrip(coordinator, a, b);
    coordinator.publishStagedSwitch(conversationId, second);
    const receipt = stageReceipt(coordinator, first, 1);
    const replay = { ...first, leafReceipt: receipt };
    coordinator.publishStagedSwitch(conversationId, replay);
    coordinator.publishStagedSwitch(conversationId, {
      ...replay,
      leafReceipt: { ...receipt, inputTokens: 999 },
    });
    expect(coordinator.getSwitchHistory(conversationId)).toEqual([
      first.switchEvent,
      second.switchEvent,
    ]);
    expect(coordinator.getLeafReceipts(conversationId)).toEqual([receipt]);
    expect(coordinator.getActiveSelection(conversationId)).toEqual(second.activeSelection);
  });

  it('regression: retains unique late history and receipts after a newer commit arrives first', () => {
    const writer = new ModelSwitchCoordinator([a, b]);
    const reader = new ModelSwitchCoordinator([a, b]);
    const { first, second } = roundTrip(writer, a, b, [late, early]);
    const firstReceipt = stageReceipt(writer, first, 1);
    const secondReceipt = stageReceipt(writer, second, 2);

    reader.publishStagedSwitch(conversationId, { ...second, leafReceipt: secondReceipt });
    reader.publishStagedSwitch(conversationId, { ...first, leafReceipt: firstReceipt });
    expect(reader.getSwitchHistory(conversationId)).toEqual([second.switchEvent, first.switchEvent]);
    expect(reader.getLeafReceipts(conversationId)).toEqual([secondReceipt, firstReceipt]);
    expect(reader.getActiveSelection(conversationId)).toEqual(second.activeSelection);
  });

  it('regression: does not let a different switch at the same count replace the active selection', () => {
    const coordinator = new ModelSwitchCoordinator([a, b]);
    initialize(coordinator, a);
    const first = stage(coordinator, b, 'first');
    const second = stage(coordinator, a, 'second', late);
    expect(first.preSelectionChangeCount).toBe(second.preSelectionChangeCount);
    coordinator.publishStagedSwitch(conversationId, first);
    coordinator.publishStagedSwitch(conversationId, second);

    expect(coordinator.getSwitchHistory(conversationId)).toEqual([first.switchEvent, second.switchEvent]);
    expect(coordinator.getActiveSelection(conversationId)).toEqual(first.activeSelection);
  });

  it('regression: ignores a wrong conversation, before and after it has a projection', () => {
    const writer = new ModelSwitchCoordinator([a, b]);
    const reader = new ModelSwitchCoordinator([a, b]);
    const { first } = roundTrip(writer, a, b);
    const receipt = stageReceipt(writer, first, 1);
    reader.publishStagedSwitch(otherConversationId, { ...first, leafReceipt: receipt });
    expect(reader.captureConversationSnapshot(otherConversationId)).toBeNull();
    expect(reader.captureConversationSnapshot(conversationId)).toBeNull();

    initialize(reader, a, otherConversationId);
    const before = reader.captureConversationSnapshot(otherConversationId);
    reader.publishStagedSwitch(otherConversationId, { ...first, leafReceipt: receipt });
    expect(reader.captureConversationSnapshot(otherConversationId)).toEqual(before);
  });

  it('regression: publishes a valid switch without attaching a different conversation’s receipt', () => {
    const writer = new ModelSwitchCoordinator([a, b]);
    const reader = new ModelSwitchCoordinator([a, b]);
    const { first } = roundTrip(writer, a, b);
    const foreign = stageReceipt(writer, first, 1, otherConversationId);
    reader.publishStagedSwitch(conversationId, { ...first, leafReceipt: foreign });
    expect(reader.getActiveSelection(conversationId)).toEqual(first.activeSelection);
    expect(reader.getSwitchHistory(conversationId)).toEqual([first.switchEvent]);
    expect(reader.getLeafReceipts(conversationId)).toEqual([]);
  });
});

type SwitchStep = 'first' | 'second';
type SelectionStep = SwitchStep | 'initial';
type Delivery = readonly [event: SwitchStep, destination: 'correct' | 'wrong', selected: SelectionStep];

const deliveryPlans: ReadonlyArray<readonly Delivery[]> = [
  [['first', 'correct', 'first'], ['second', 'correct', 'second'], ['first', 'correct', 'second']],
  [['second', 'correct', 'second'], ['first', 'correct', 'second'], ['second', 'correct', 'second']],
  [['second', 'correct', 'second'], ['first', 'wrong', 'second'], ['first', 'correct', 'second']],
  [['second', 'wrong', 'initial'], ['first', 'correct', 'first'], ['second', 'correct', 'second']],
];
const clocks = [
  [early, late],
  [early, early],
  [late, early],
] as const;
const receiptPlans = [
  [],
  ['first'],
  ['second'],
  ['first', 'second'],
] as const satisfies readonly (readonly SwitchStep[])[];
const initialStates = ['cold', 'initialized', 'hydrated-first', 'hydrated-second'] as const;

interface Scenario {
  profile: (typeof profiles)[number];
  direction: 'forward' | 'reverse';
  times: readonly [string, string];
  deliveries: readonly Delivery[];
  offeredReceipts: readonly SwitchStep[];
  initialState: (typeof initialStates)[number];
}

function checkScenario({
  profile: { pair },
  direction,
  times,
  deliveries,
  offeredReceipts,
  initialState,
}: Scenario) {
  const [start, middle] = direction === 'forward' ? pair : [pair[1], pair[0]];
  const producer = new ModelSwitchCoordinator(pair);
  const live = new ModelSwitchCoordinator(pair);
  const staged = roundTrip(producer, start, middle, times);
  const receipts: Partial<Record<SwitchStep, LeafTurnUsageReceipt>> = {};
  for (const step of offeredReceipts) {
    receipts[step] = stageReceipt(producer, staged[step], step === 'first' ? 1 : 2);
  }

  const committed = new Set<SwitchStep>();
  const billed = new Set<SwitchStep>();
  if (initialState === 'initialized') {
    initialize(live, start);
  }
  if (initialState === 'hydrated-first' || initialState === 'hydrated-second') {
    committed.add('first');
    const hydratedStep = initialState === 'hydrated-first' ? 'first' : 'second';
    committed.add(hydratedStep);
    const initialReceipts: LeafTurnUsageReceipt[] = [];
    for (const step of committed) {
      const receipt = receipts[step];
      if (receipt) {
        initialReceipts.push(receipt);
        billed.add(step);
      }
    }
    const selected = hydratedStep === 'first' ? middle : start;
    live.hydrateConversationStateFromPersisted({
      conversationId,
      executionMode: selected.executionMode,
      modelId: selected.modelId,
      switchHistory: Array.from(committed, (step) => staged[step].switchEvent),
      leafReceipts: initialReceipts,
    });
  }

  for (const [step, destination, expectedFromDelivery] of deliveries) {
    const leafReceipt = receipts[step];
    live.publishStagedSwitch(
      destination === 'correct' ? conversationId : otherConversationId,
      { ...staged[step], leafReceipt },
    );
    if (destination === 'correct') {
      committed.add(step);
      if (leafReceipt) billed.add(step);
    }

    // The delivery plan specifies the causal winner after each delivery.
    let expectedStep = expectedFromDelivery;
    if (initialState === 'hydrated-second') {
      expectedStep = 'second';
    } else if (initialState === 'hydrated-first' && expectedStep === 'initial') {
      expectedStep = 'first';
    }
    const expectedModel = expectedStep === 'first' ? middle : start;
    const actual = live.getActiveSelection(conversationId);
    const expected = expectedStep === 'initial' && initialState === 'cold'
      ? null
      : {
          modelId: expectedModel.modelId,
          executionMode: expectedModel.executionMode,
          connectionId: expectedModel.connectionId,
          providerId: expectedModel.providerId,
          capabilities: expectedModel.capabilities,
          count: { initial: 0, first: 1, second: 2 }[expectedStep],
          outboundCalls: 0,
        };
    const active = actual && {
      modelId: actual.modelId,
      executionMode: actual.executionMode,
      connectionId: actual.connectionId,
      providerId: actual.providerId,
      capabilities: actual.capabilities,
      count: actual.preSelectionChangeCount,
      outboundCalls: actual.preSelectOutboundCalls,
    };
    assert.deepEqual(active, expected, 'active selection after ' + step);
    assert.deepEqual(
      live.getSwitchHistory(conversationId),
      Array.from(committed, (committedStep) => staged[committedStep].switchEvent),
    );
    assert.deepEqual(
      live.getLeafReceipts(conversationId),
      Array.from(billed, (billedStep) => receipts[billedStep]),
    );
    assert.equal(live.captureConversationSnapshot(otherConversationId), null);
  }
}

it('matrix: matches independent committed projections across distinct business scenarios', () => {
  const cases = new Set<string>();
  let failures = 0;
  let firstFailure: Error | undefined;
  for (const profile of profiles) {
    for (const direction of ['forward', 'reverse'] as const) {
      for (const times of clocks) {
        for (const deliveries of deliveryPlans) {
          for (const offeredReceipts of receiptPlans) {
            for (const initialState of initialStates) {
              const [a, b] = profile.pair;
              const ordered = direction === 'forward' ? [a, b] : [b, a];
              const key = JSON.stringify([
                ordered.map(({ executionMode, capabilities }) => [executionMode, capabilities]),
                a.connectionId === b.connectionId,
                a.providerId === b.providerId,
                times,
                deliveries.map(([event, destination]) => [event, destination]),
                offeredReceipts,
                initialState,
              ]);
              assert(!cases.has(key), 'Duplicate business scenario: ' + key);
              cases.add(key);
              try {
                checkScenario({ profile, direction, times, deliveries, offeredReceipts, initialState });
              } catch (error) {
                failures++;
                firstFailure ??= new Error(profile.name + ' ' + key, { cause: error });
              }
            }
          }
        }
      }
    }
  }
  console.log('R7B_CASES=' + cases.size);
  expect(cases.size).toBe(1536);
  if (firstFailure) throw new Error(failures + ' scenarios failed', { cause: firstFailure });
});
