import { describe, expect, it } from 'vitest';
import {
  createContinuityHandoff,
  DeviceContinuityStore,
  resumeOnTargetDevice,
  type AuthoritativeServerState,
  type LocalUncommittedDraft,
  type ResumeOnTargetDeviceInput,
} from '@/client-runtime/continuity';
import { ScopedCacheStore } from '@/client-runtime/scoped-cache';

const NOW = '2026-12-28T00:30:00.000Z';
const LATER = '2026-12-28T00:31:00.000Z';
type DraftOwner = Pick<LocalUncommittedDraft, 'deviceId' | 'resourceId'>;

const owners = {
  target: { deviceId: 'dev::branch', resourceId: 'conv::draft' },
  collision: { deviceId: 'dev::branch::conv', resourceId: 'draft' },
  sameDevice: { deviceId: 'dev::branch', resourceId: 'conv' },
  sameResource: { deviceId: 'other-device', resourceId: 'conv::draft' },
  missing: { deviceId: 'dev::branch', resourceId: 'unwritten' },
} satisfies Record<string, DraftOwner>;

function makeDraft(
  owner: DraftOwner,
  draftText = '初稿',
  pendingModelSelection: string | null = 'model-local',
  updatedAt = NOW,
): LocalUncommittedDraft {
  return { ...owner, draftText, pendingModelSelection, updatedAt };
}

const scope = { tenantId: 'tenant-synth', opportunityId: 'opp-synth' };
const cacheKey = `continuity:${owners.target.resourceId}`;

const pointer = createContinuityHandoff({
  handoffId: 'handoff-synth',
  tenantId: scope.tenantId,
  projectId: 'project-synth',
  actorId: 'actor-synth',
  sourceSessionId: 'session-source',
  sourceDeviceId: owners.collision.deviceId,
  sourceDeviceKind: 'mac_web',
  targetDeviceKind: 'iphone_safari',
  resourceKind: 'conversation',
  resourceId: owners.target.resourceId,
  opportunityId: scope.opportunityId,
  expectedVersion: 7,
  expectedPolicyEpoch: 2,
  expectedControlEpoch: 3,
  lastSeenSseSeq: 10,
  now: new Date(NOW),
});

function resumeInput(
  cacheStore: ScopedCacheStore,
  serverOverrides: Partial<AuthoritativeServerState> = {},
): ResumeOnTargetDeviceInput {
  return {
    pointer,
    targetSessionId: 'session-target',
    targetDeviceId: owners.target.deviceId,
    targetDeviceKind: 'iphone_safari',
    targetActorId: 'actor-synth',
    targetTenantId: scope.tenantId,
    authoritativeState: {
      tenantId: scope.tenantId,
      projectId: 'project-synth',
      resourceId: owners.target.resourceId,
      version: 7,
      policyEpoch: 2,
      controlEpoch: 3,
      latestSseSeq: 10,
      actorStillAuthorized: true,
      sessionRevoked: false,
      deviceTrustRevoked: false,
      committedMessageIds: ['msg-synth'],
      committedModelId: 'model-server',
      committedUsageTotalCents: 42,
      usageCountedAt: NOW,
      hostTopology: 'client_closed_host_online',
      hostReachable: true,
      originalExecutorReachable: true,
      activeRunId: null,
      snapshotAt: NOW,
      ...serverOverrides,
    },
    cacheStore,
  };
}

function readDraft(store: DeviceContinuityStore, owner: DraftOwner) {
  return store.getLocalDraft(owner.deviceId, owner.resourceId);
}

describe('R6C draft ownership and snapshots', () => {
  it('stores delimiter-bearing pairs independently and clears only the requested pair', () => {
    const store = new DeviceContinuityStore(new ScopedCacheStore());
    const rows = [
      makeDraft(owners.target, '目标设备'),
      makeDraft(owners.collision, '另一配对'),
      makeDraft(owners.sameDevice, '同设备其他资源'),
      makeDraft(owners.sameResource, '同资源其他设备'),
    ];
    for (const row of rows) store.saveLocalDraft(row);
    for (const row of rows) expect(readDraft(store, row)).toStrictEqual(row);
    expect(store.draftCount).toBe(4);

    const replacement = makeDraft(owners.target, '覆盖目标草稿', null, LATER);
    expect(store.saveLocalDraft(replacement)).toStrictEqual(replacement);
    expect(store.draftCount).toBe(4);
    store.clearLocalDraft(owners.target.deviceId, owners.target.resourceId);
    store.clearLocalDraft(owners.target.deviceId, owners.target.resourceId);
    expect(readDraft(store, owners.target)).toBeNull();
    expect(store.draftCount).toBe(3);
    for (const neighbor of rows.slice(1)) {
      expect(readDraft(store, neighbor)).toStrictEqual(neighbor);
    }
  });

  it('leaves storage unchanged when the save return is edited', () => {
    const store = new DeviceContinuityStore(new ScopedCacheStore());
    const original = makeDraft(owners.target);
    const returned = store.saveLocalDraft(original);
    expect(returned).toStrictEqual(original);
    returned.deviceId = owners.collision.deviceId;
    returned.resourceId = owners.collision.resourceId;
    returned.draftText = '改写保存结果';
    returned.pendingModelSelection = null;
    returned.updatedAt = LATER;
    expect(readDraft(store, owners.target)).toStrictEqual(original);
    expect(readDraft(store, owners.collision)).toBeNull();
    expect(store.draftCount).toBe(1);
  });

  it('leaves storage and other snapshots unchanged when a read return is edited', () => {
    const store = new DeviceContinuityStore(new ScopedCacheStore());
    const original = makeDraft(owners.target);
    store.saveLocalDraft(original);
    const first = readDraft(store, owners.target);
    const second = readDraft(store, owners.target);
    if (!first || !second) throw new Error('expected two readable snapshots');
    first.draftText = '改写第一份读取结果';
    first.pendingModelSelection = null;
    first.updatedAt = LATER;
    expect(second).toStrictEqual(original);
    expect(readDraft(store, owners.target)).toStrictEqual(original);
  });

  it('isolates the original input and keeps the last good value after an invalid save', () => {
    const store = new DeviceContinuityStore(new ScopedCacheStore());
    const original = makeDraft(owners.target);
    const input = { ...original };
    store.saveLocalDraft(input);
    input.draftText = '改写输入对象';
    input.pendingModelSelection = '';
    expect(() => store.saveLocalDraft(input)).toThrow();
    expect(readDraft(store, owners.target)).toStrictEqual(original);
    expect(store.draftCount).toBe(1);
  });
});

describe('R6C handoff draft eligibility', () => {
  const versions = [
    { version: 7, status: 'resumed' },
    { version: 8, status: 'stale_requires_refresh' },
  ] as const;

  const foreignOwners = [
    { label: 'same resource on another device', owner: owners.sameResource },
    { label: 'same device on another resource', owner: owners.sameDevice },
    { label: 'a colliding pair with both ownership fields different', owner: owners.collision },
  ];

  for (const { version, status } of versions) {
    it(`preserves the exact local draft as a snapshot on ${status}`, () => {
      const cache = new ScopedCacheStore();
      const input = makeDraft(owners.target);
      const result = resumeOnTargetDevice({
        ...resumeInput(cache, { version }),
        targetLocalDraft: input,
      });
      if (result.status !== status) throw new Error(`unexpected ${result.status}`);
      expect(result.preservedLocalDraft).toStrictEqual(input);
      input.draftText = '恢复后继续编辑';
      expect(result.preservedLocalDraft?.draftText).toBe('初稿');
      expect(result.extraRunTriggered).toBe(false);
      expect(result.extraChargeTriggered).toBe(false);
      if (result.status === 'resumed') {
        expect(result.committedModelId).toBe('model-server');
        expect(result.committedUsageTotalCents).toBe(42);
        expect(cache.get(scope, cacheKey)).toMatchObject({ version: 7 });
      } else {
        expect(result).toMatchObject({
          focusRestored: false,
          requiresSnapshotRefresh: true,
          stalePageSubmitBlocked: true,
          reasons: ['version_advanced'],
        });
        expect(cache.size).toBe(0);
      }
    });

    for (const { label, owner } of foreignOwners) {
      it(`omits ${label} on ${status}`, () => {
        const result = resumeOnTargetDevice({
          ...resumeInput(new ScopedCacheStore(), { version }),
          targetLocalDraft: makeDraft(owner, '外部草稿'),
        });
        expect(result).toMatchObject({ status, preservedLocalDraft: null });
      });
    }
  }

  it('ignores invalid foreign draft content and still validates matching content', () => {
    const input = resumeInput(new ScopedCacheStore());
    const foreign = makeDraft(owners.sameDevice, '外部草稿', '');
    expect(resumeOnTargetDevice({ ...input, targetLocalDraft: foreign })).toMatchObject({
      status: 'resumed',
      preservedLocalDraft: null,
    });
    const local = makeDraft(owners.target, '本地草稿', '');
    expect(() => resumeOnTargetDevice({ ...input, targetLocalDraft: local })).toThrow();
  });

  it('wipes cache and every draft before the revocation callback even with a stale pointer', () => {
    const cache = new ScopedCacheStore();
    const store = new DeviceContinuityStore(cache);
    const local = store.saveLocalDraft(makeDraft(owners.target));
    store.saveLocalDraft(makeDraft(owners.sameDevice));
    cache.set(scope, cacheKey, { version: 7 });
    const reasons: string[] = [];
    const result = resumeOnTargetDevice({
      ...resumeInput(cache, { version: 8, deviceTrustRevoked: true }),
      targetLocalDraft: local,
      onScreenClear(reason) {
        reasons.push(reason);
        expect(store.draftCount).toBe(0);
        expect(cache.get(scope, cacheKey)).toBeUndefined();
      },
    });
    expect(result).toMatchObject({
      status: 'revoked_screen_cleared',
      revocationReason: 'device_trust_revoked',
      focusRestored: false,
      clearScreen: true,
      requiresSnapshotRefresh: false,
      stalePageSubmitBlocked: true,
      extraRunTriggered: false,
      extraChargeTriggered: false,
    });
    expect(result).not.toHaveProperty('preservedLocalDraft');
    expect(readDraft(store, owners.target)).toBeNull();
    expect(readDraft(store, owners.sameDevice)).toBeNull();
    expect(store.totalScreenClears).toBe(1);
    expect(cache.generation).toBe(1);
    expect(reasons).toEqual(['device_trust_revoked']);
  });
});

type Slot = keyof typeof owners;
type SavedSlot = Exclude<Slot, 'missing'>;
type Write = { slot: SavedSlot; value: 'initial' | 'overwrite' | 'afterRevocation' };
type Mutation = 'saveResult' | 'readResult' | 'input' | 'otherReadResult';
type Revocation = 'cache' | 'identity' | 'session' | 'control';
type DraftHandles = Record<Mutation, LocalUncommittedDraft>;
type Operation =
  | { kind: 'save'; write: Write }
  | { kind: 'capture' }
  | { kind: 'mutate'; handle: Mutation }
  | { kind: 'clear'; slot: Slot }
  | { kind: 'revoke'; via: Revocation };

const initialWrites: readonly Write[] = [
  { slot: 'target', value: 'initial' },
  { slot: 'collision', value: 'initial' },
];
const writePatterns: readonly (readonly Write[])[] = [
  initialWrites,
  [...initialWrites, { slot: 'target', value: 'overwrite' }],
  [...initialWrites, { slot: 'sameDevice', value: 'initial' }],
  [...initialWrites, { slot: 'sameResource', value: 'initial' }],
];
const mutations: readonly Mutation[] = ['saveResult', 'readResult', 'input', 'otherReadResult'];
const clearPatterns: readonly (readonly Slot[])[] = [
  ['target'],
  ['collision'],
  ['missing'],
  ['target', 'target'],
];
const revocations: readonly Revocation[] = ['cache', 'identity', 'session', 'control'];
const resumeRevocations = {
  identity: {
    target: { targetActorId: 'actor-switched' },
    server: {},
    reason: 'identity_switched',
  },
  session: {
    target: {},
    server: { sessionRevoked: true },
    reason: 'session_revoked',
  },
  control: {
    target: {},
    server: { controlEpoch: 4 },
    reason: 'control_epoch_revoked',
  },
};
const reopened: Operation = { kind: 'save', write: { slot: 'target', value: 'afterRevocation' } };

function schedule(
  writePattern: readonly Write[],
  handle: Mutation,
  clearPattern: readonly Slot[],
  via: Revocation,
): Operation[][] {
  const prefix: Operation[] = [
    ...writePattern.map((write): Operation => ({ kind: 'save', write })),
    { kind: 'capture' },
  ];
  const mutate: Operation = { kind: 'mutate', handle };
  const clears = clearPattern.map((slot): Operation => ({ kind: 'clear', slot }));
  const revoke: Operation = { kind: 'revoke', via };
  return [
    [...prefix, mutate, ...clears, revoke, reopened],
    [...prefix, ...clears, mutate, revoke, reopened],
    [...prefix, mutate, revoke, reopened, ...clears],
    [...prefix, revoke, reopened, mutate, ...clears],
  ];
}

function draftFor({ slot, value }: Write): LocalUncommittedDraft {
  switch (value) {
    case 'initial':
      return makeDraft(owners[slot], `初稿 ${slot}`);
    case 'overwrite':
      return makeDraft(owners[slot], '覆盖内容', null, LATER);
    case 'afterRevocation':
      return makeDraft(owners[slot], '撤权后新写入', 'model-new', LATER);
  }
}

function sameOwner(left: DraftOwner, right: DraftOwner): boolean {
  return left.deviceId === right.deviceId && left.resourceId === right.resourceId;
}

function runScenario(operations: readonly Operation[], context: string): void {
  const cache = new ScopedCacheStore();
  const store = new DeviceContinuityStore(cache);
  cache.set(scope, cacheKey, { version: 7 });
  // The oracle is a list of values with exact pair comparison and no shared references.
  let expectedRows: LocalUncommittedDraft[] = [];
  let expectedClears = 0;
  let latestTargetWrite: Pick<DraftHandles, 'input' | 'saveResult'> | undefined;
  let handles: DraftHandles | undefined;

  for (const [index, operation] of operations.entries()) {
    const step = `${context} step ${index} (${operation.kind})`;
    switch (operation.kind) {
      case 'save': {
        const expected = draftFor(operation.write);
        expectedRows = expectedRows.filter((row) => !sameOwner(row, expected));
        expectedRows.push(expected);
        const input = { ...expected };
        const saveResult = store.saveLocalDraft(input);
        expect(saveResult, step).toStrictEqual(expected);
        if (operation.write.slot === 'target') latestTargetWrite = { input, saveResult };
        break;
      }
      case 'capture': {
        const readResult = readDraft(store, owners.target);
        const otherReadResult = readDraft(store, owners.collision);
        if (!latestTargetWrite || !readResult || !otherReadResult) {
          throw new Error(`${step}: expected saved and readable drafts`);
        }
        handles = { ...latestTargetWrite, readResult, otherReadResult };
        break;
      }
      case 'mutate': {
        if (!handles) throw new Error(`${step}: expected captured references`);
        const draft = handles[operation.handle];
        draft.draftText = '外部编辑';
        draft.pendingModelSelection = 'model-external';
        draft.updatedAt = LATER;
        draft.deviceId = owners.missing.deviceId;
        draft.resourceId = owners.missing.resourceId;
        break;
      }
      case 'clear': {
        const owner = owners[operation.slot];
        store.clearLocalDraft(owner.deviceId, owner.resourceId);
        expectedRows = expectedRows.filter((row) => !sameOwner(row, owner));
        break;
      }
      case 'revoke': {
        expectedRows = [];
        expectedClears += 1;
        if (operation.via === 'cache') {
          cache.clearAllOnRevocation();
          break;
        }
        const { target, server, reason } = resumeRevocations[operation.via];
        const reasons: string[] = [];
        const result = resumeOnTargetDevice({
          ...resumeInput(cache, { version: 8, ...server }),
          ...target,
          targetLocalDraft: readDraft(store, owners.target),
          onScreenClear: (clearedReason) => reasons.push(clearedReason),
        });
        expect(result, step).toMatchObject({
          status: 'revoked_screen_cleared',
          revocationReason: reason,
          clearScreen: true,
        });
        expect(result, step).not.toHaveProperty('preservedLocalDraft');
        expect(reasons, step).toEqual([reason]);
        break;
      }
    }

    expect(store.draftCount, step).toBe(expectedRows.length);
    expect(store.totalScreenClears, step).toBe(expectedClears);
    expect(cache.generation, step).toBe(expectedClears);
    expect(cache.get(scope, cacheKey), step).toStrictEqual(
      expectedClears ? undefined : { version: 7 },
    );
    for (const [slot, owner] of Object.entries(owners)) {
      const expected = expectedRows.find((row) => sameOwner(row, owner)) ?? null;
      expect(readDraft(store, owner), `${step} ${slot}`).toStrictEqual(expected);
    }
  }
}

it('R6C matrix matches an independent model for interleaved draft and revocation operations', () => {
  const cases = new Set<string>();
  for (const writes of writePatterns) {
    for (const mutation of mutations) {
      for (const clears of clearPatterns) {
        for (const revocation of revocations) {
          for (const operations of schedule(writes, mutation, clears, revocation)) {
            const signature = JSON.stringify(operations);
            expect(cases.has(signature), signature).toBe(false);
            runScenario(operations, signature);
            cases.add(signature);
          }
        }
      }
    }
  }
  expect(cases.size).toBe(1024);
  console.log(`R6C_CASES=${cases.size}`);
});
