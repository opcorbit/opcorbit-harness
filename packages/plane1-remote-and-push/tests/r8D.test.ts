import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  CommuteRemoteStore,
  applyCommuteConnectivityChange,
  completeCommuteServerRehydrate,
  createInitialCommuteOfflineGuardState,
  evaluateCommuteApprovalGate,
  type CommuteBackendAdapter,
  type CommuteOfflineGuardState,
  type NeedsYouCard,
} from '../src/mobile/index';

type ServerTruth = Parameters<typeof completeCommuteServerRehydrate>[1];
type Connectivity = Parameters<typeof applyCommuteConnectivityChange>[1];

const cardId = 'synthetic-approval';
const oldSyncTime = '2026-12-28T10:00:00.000Z';
const newSyncTime = '2026-12-28T10:01:00.000Z';
const target = { targetId: cardId, expectedVersion: 2 };

function truth(overrides: Partial<ServerTruth> = {}): ServerTruth {
  return {
    version: 5,
    controlEpoch: 3,
    syncedAt: newSyncTime,
    rehydratedTargets: { [cardId]: 2 },
    ...overrides,
  };
}

function reconnectingGuard(): CommuteOfflineGuardState {
  const initial = createInitialCommuteOfflineGuardState(5, 3, 'authoritative');
  const synced = completeCommuteServerRehydrate(initial, truth({ syncedAt: oldSyncTime }));
  const disconnected = applyCommuteConnectivityChange(synced, { isConnected: false });
  return applyCommuteConnectivityChange(disconnected, { isConnected: true });
}

function approval(state: CommuteOfflineGuardState, expectedVersion = target.expectedVersion) {
  return evaluateCommuteApprovalGate(state, 'approve', { ...target, expectedVersion });
}

const rollbackReplies = [
  { serverVersion: 4, controlEpoch: 3, targetVersion: 2 },
  { serverVersion: 6, controlEpoch: 2, targetVersion: 2 },
];

function commuteFixture() {
  const pendingCard: NeedsYouCard = {
    cardId,
    title: 'Synthetic approval',
    summary: 'In-memory fixture',
    actionKind: 'approve',
    status: 'pending',
    version: 2,
    opportunityId: 'synthetic-opportunity',
    sessionId: 'synthetic-session',
    updatedAt: newSyncTime,
  };
  const acceptedReply = { serverVersion: 5, controlEpoch: 3, targetVersion: 2 };
  let reply = acceptedReply;
  const submit = vi.fn<CommuteBackendAdapter['submitNeedsYouDecision']>().mockResolvedValue({
    ok: false,
    httpStatus: 422,
    message: 'Unexpected synthetic submission',
  });
  const store = new CommuteRemoteStore({
    backend: {
      fetchAuthoritativeState: async () => ({
        ok: true,
        httpStatus: 200,
        serverVersion: reply.serverVersion,
        controlEpoch: reply.controlEpoch,
        syncedAt: newSyncTime,
        cards: [{ ...pendingCard, version: reply.targetVersion }],
      }),
      submitNeedsYouDecision: submit,
    },
  });
  store.authenticateSession({
    actorId: 'synthetic-actor',
    deviceId: 'synthetic-device',
    tenantId: 'synthetic-tenant',
    sessionToken: 'in-memory-fixture',
    serverVersion: 5,
    controlEpoch: 3,
  });
  return {
    pendingCard,
    store,
    submit,
    rehydrate(next = acceptedReply) {
      reply = next;
      return store.rehydrateFromServer([cardId]);
    },
  };
}

describe('R8D authoritative commute re-read', () => {
  it.each([
    { version: 4, controlEpoch: 3 },
    { version: 6, controlEpoch: 2 },
    { version: 4, controlEpoch: 4 },
  ])('blocks rollback at version $version / epoch $controlEpoch', (rolledBack) => {
    const state = completeCommuteServerRehydrate(reconnectingGuard(), truth(rolledBack));
    expect(approval(state)).toMatchObject({ allowed: false, disabled: true, fakeLocalReceiptForbidden: true });
    expect(state).toMatchObject({
      requiresServerRehydrate: true,
      lastServerVersion: 5,
      lastControlEpoch: 3,
      lastSyncedAt: oldSyncTime,
    });
    expect(state.rehydratedTargetVersions).toEqual({});
  });

  it.each([1.5, 0, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects a malformed target version %s even when the request matches it',
    (version) => {
      const state = completeCommuteServerRehydrate(reconnectingGuard(), truth({
        rehydratedTargets: { [cardId]: version, 'valid-sibling': 3 },
      }));
      expect(approval(state, version).allowed).toBe(false);
      expect(evaluateCommuteApprovalGate(state, 'approve', {
        targetId: 'valid-sibling', expectedVersion: 3,
      }).allowed).toBe(false);
      expect(state.requiresServerRehydrate).toBe(true);
      expect(state.lastSyncedAt).toBe(oldSyncTime);
      expect(state.rehydratedTargetVersions).toEqual({});
    },
  );

  it('drops existing confirmations on invalid re-read and recovers with a new valid one', () => {
    const online = completeCommuteServerRehydrate(reconnectingGuard(), truth());
    const rejected = completeCommuteServerRehydrate(online, truth({ version: 4 }));
    expect(approval(rejected).allowed).toBe(false);
    expect(rejected.rehydratedTargetVersions).toEqual({});
    expect(approval(online).allowed).toBe(true);
    expect(approval(completeCommuteServerRehydrate(rejected, truth())).allowed).toBe(true);
  });

  it('rejects a malformed target map or blank target ID', () => {
    const invalidMaps: unknown[] = [null, undefined, 'card', [2], new Date(0), { ' ': 2 }, { [cardId]: '2' }];
    for (const invalidMap of invalidMaps) {
      const state = completeCommuteServerRehydrate(reconnectingGuard(), truth({
        rehydratedTargets: invalidMap as ServerTruth['rehydratedTargets'],
      }));
      expect(state.requiresServerRehydrate).toBe(true);
      expect(evaluateCommuteApprovalGate(state, 'approve').allowed).toBe(false);
    }
  });

  it('requires an own confirmation and a valid expected version even for an existing guard state', () => {
    const online = completeCommuteServerRehydrate(reconnectingGuard(), truth());
    const inherited: Record<string, number> = Object.create({ [cardId]: 2 });
    expect(approval({ ...online, rehydratedTargetVersions: inherited }).reasonCode).toBe('TARGET_REREAD_REQUIRED');
    expect(approval({ ...online, rehydratedTargetVersions: { [cardId]: 1.5 } }, 1.5).reasonCode)
      .toBe('TARGET_REREAD_REQUIRED');
  });

  it('accepts a same-version re-read and replaces old confirmations without aliasing the response', () => {
    const targets = { [cardId]: 2, second: 7 };
    const online = completeCommuteServerRehydrate(reconnectingGuard(), truth({ rehydratedTargets: targets }));
    targets[cardId] = 99;
    expect(approval(online).reasonCode).toBe('ALLOWED');
    expect(approval(online, 99).reasonCode).toBe('TARGET_REREAD_REQUIRED');
    const next = completeCommuteServerRehydrate(online, truth({ version: 6, controlEpoch: 4 }));
    expect(approval(next).reasonCode).toBe('ALLOWED');
    expect(evaluateCommuteApprovalGate(next, 'approve', { targetId: 'second', expectedVersion: 7 }).reasonCode)
      .toBe('TARGET_REREAD_REQUIRED');
    const empty = completeCommuteServerRehydrate(next, truth({
      version: 6, controlEpoch: 4, rehydratedTargets: {},
    }));
    expect(approval(empty).reasonCode).toBe('TARGET_REREAD_REQUIRED');
    expect(evaluateCommuteApprovalGate(empty, 'approve').reasonCode).toBe('ALLOWED');
  });

  it('accepts valid boundary counters and an absent optional timestamp', () => {
    const initial = createInitialCommuteOfflineGuardState(1, 0);
    const state = completeCommuteServerRehydrate(initial, {
      version: Number.MAX_SAFE_INTEGER,
      controlEpoch: 0,
      rehydratedTargets: { [cardId]: Number.MAX_SAFE_INTEGER },
    });
    expect(approval(state, Number.MAX_SAFE_INTEGER).reasonCode).toBe('ALLOWED');
    expect(state.lastSyncedAt).not.toBeNull();
  });

  it('keeps approval offline on all three connectivity signals', () => {
    const disconnections: Connectivity[] = [
      { isConnected: false },
      { isInternetReachable: false },
      { simulatedOffline: true },
    ];
    const pending = reconnectingGuard();
    for (const signal of disconnections) {
      const offline = applyCommuteConnectivityChange(pending, signal);
      const state = completeCommuteServerRehydrate(offline, truth({ version: 6, controlEpoch: 4 }));
      expect(approval(state).reasonCode).toBe('OFFLINE_HARD_BLOCKED');
      expect(evaluateCommuteApprovalGate(state, 'approve').reasonCode).toBe('OFFLINE_HARD_BLOCKED');
      expect(state).toMatchObject({
        lastServerVersion: 5, lastControlEpoch: 3, lastSyncedAt: oldSyncTime, rehydratedTargetVersions: {},
      });
    }
  });

  it.each([
    ...rollbackReplies,
    { serverVersion: 5, controlEpoch: 3, targetVersion: 1.5 },
  ])('blocks approval after an invalid first read %j', async (reply) => {
    const { pendingCard, store, submit, rehydrate } = commuteFixture();
    expect(store.getSnapshot().needsYouCards).toEqual([]);

    const refresh = await rehydrate(reply);
    const cards = store.getSnapshot().needsYouCards;
    const result = await store.submitNeedsYouDecision({ cardId, decision: 'approve' });
    expect(submit).toHaveBeenCalledTimes(0);
    expect(result).toMatchObject({
      ok: false,
      approved: false,
      localReceiptGenerated: false,
      operationId: null,
      serverReceipt: null,
    });

    if (cards.some((card) => card.cardId === cardId)) {
      expect(cards).toEqual([{ ...pendingCard, version: reply.targetVersion }]);
      expect(refresh).toMatchObject({ ok: true, rehydratedCardCount: 1 });
      expect(result).toMatchObject({
        httpStatus: 503,
        blockedByF07: true,
        gateDecision: {
          allowed: false,
          disabled: true,
          fakeLocalReceiptForbidden: true,
          reasonCode: 'STALE_OFFLINE_VERSION_LOCKED',
        },
      });
    } else {
      expect(reply.targetVersion).toBe(2);
      expect(cards).toEqual([]);
      expect(refresh).toMatchObject({
        ok: false, revoked: false, serverVersion: 5, controlEpoch: 3, rehydratedCardCount: 0,
      });
      expect(result).toMatchObject({ httpStatus: 404, blockedByF07: false });
      expect(result.gateDecision).toBeUndefined();
    }

    expect(store.getSnapshot().offlineGuard).toMatchObject({
      requiresServerRehydrate: true,
      lastServerVersion: 5,
      lastControlEpoch: 3,
      lastSyncedAt: null,
      rehydratedTargetVersions: {},
    });
  });

  it.each(rollbackReplies)('keeps a previously confirmed pending card F07-locked after %j', async (reply) => {
    const { pendingCard, store, submit, rehydrate } = commuteFixture();
    expect(await rehydrate()).toMatchObject({
      ok: true, serverVersion: 5, controlEpoch: 3, rehydratedCardCount: 1,
    });
    expect(store.getSnapshot().needsYouCards).toEqual([pendingCard]);
    expect(store.getCardApprovalGate(cardId).reasonCode).toBe('ALLOWED');

    store.setConnectivity({ simulatedOffline: true });
    expect(store.getCardApprovalGate(cardId).reasonCode).toBe('OFFLINE_HARD_BLOCKED');
    store.setConnectivity({ simulatedOffline: false });
    expect(store.getCardApprovalGate(cardId).reasonCode).toBe('RECONNECT_REHYDRATE_REQUIRED');

    const refresh = await rehydrate(reply);
    const result = await store.submitNeedsYouDecision({ cardId, decision: 'approve' });
    expect(submit).toHaveBeenCalledTimes(0);
    expect(result).toMatchObject({
      ok: false,
      approved: false,
      httpStatus: 503,
      blockedByF07: true,
      localReceiptGenerated: false,
      operationId: null,
      serverReceipt: null,
      gateDecision: {
        allowed: false,
        disabled: true,
        fakeLocalReceiptForbidden: true,
        reasonCode: refresh.ok ? 'STALE_OFFLINE_VERSION_LOCKED' : 'RECONNECT_REHYDRATE_REQUIRED',
      },
    });
    const snapshot = store.getSnapshot();
    expect(snapshot.needsYouCards).toEqual([pendingCard]);
    expect(snapshot.offlineGuard).toMatchObject({
      phase: 'reconnecting_resync_required',
      requiresServerRehydrate: true,
      lastServerVersion: 5,
      lastControlEpoch: 3,
      rehydratedTargetVersions: {},
    });
  });

  it('checks a deterministic business matrix against preclassified inputs and gate outcomes', () => {
    // Each row uses the same card ID and requested version. Only business inputs vary.
    const versions = [
      [4, false], [5, true], [6, true], [5.5, false],
      [NaN, false], [0, false], [-1, false], [Number.MAX_SAFE_INTEGER + 1, false],
    ] as const;
    const epochs = [
      [2, false], [3, true], [4, true], [3.5, false],
      [NaN, false], [0, false], [-1, false], [Infinity, false],
    ] as const;
    const targets = [
      [2, 'match'], [3, 'mismatch'], [undefined, 'missing'], [1.5, 'invalid'],
      [NaN, 'invalid'], [0, 'invalid'], [-1, 'invalid'], [Number.MAX_SAFE_INTEGER + 1, 'invalid'],
    ] as const;
    const connectivity = [
      ['reconnected', {}],
      ['link-down', { isConnected: false }],
      ['unreachable', { isInternetReachable: false }],
      ['simulated', { simulatedOffline: true }],
    ] as const;

    const semanticInputs = new Set<string>();
    const examples: unknown[] = [];
    let total = 0;
    let failures = 0;
    for (const [version, freshVersion] of versions) {
      for (const [controlEpoch, freshEpoch] of epochs) {
        for (const [targetVersion, targetClass] of targets) {
          for (const [network, flags] of connectivity) {
            const key = [version, controlEpoch, targetVersion, network].map(String).join('/');
            semanticInputs.add(key);
            total += 1;

            const rehydratedTargets: ServerTruth['rehydratedTargets'] =
              targetVersion === undefined ? {} : { [cardId]: targetVersion };
            const pending = applyCommuteConnectivityChange(reconnectingGuard(), flags);
            const state = completeCommuteServerRehydrate(pending, truth({ version, controlEpoch, rehydratedTargets }));
            const gate = approval(state);
            const noTargetGate = evaluateCommuteApprovalGate(state, 'approve');

            const offline = network !== 'reconnected';
            const accepted = !offline && freshVersion && freshEpoch && targetClass !== 'invalid';
            const allowed = accepted && targetClass === 'match';
            const expected = {
              counters: accepted ? [version, controlEpoch] : [5, 3],
              syncTime: accepted ? newSyncTime : oldSyncTime,
              confirmed: accepted && targetClass !== 'missing' ? targetVersion : undefined,
              mode: offline ? 'offline' : accepted ? 'online_verified' : 'reconnecting_resync_required',
              syncState: accepted ? 'authoritative' : 'stale_offline',
              locked: !accepted,
              noTargetAllowed: accepted,
              allowed,
              disabled: !allowed,
              noLocalReceipt: true,
              reason: offline ? 'OFFLINE_HARD_BLOCKED'
                : !accepted ? 'STALE_OFFLINE_VERSION_LOCKED'
                : allowed ? 'ALLOWED' : 'TARGET_REREAD_REQUIRED',
            };
            const actual = {
              counters: [state.lastServerVersion, state.lastControlEpoch],
              syncTime: state.lastSyncedAt,
              confirmed: state.rehydratedTargetVersions[cardId],
              mode: state.phase,
              syncState: state.versionSyncState,
              locked: state.requiresServerRehydrate,
              noTargetAllowed: noTargetGate.allowed,
              allowed: gate.allowed,
              disabled: gate.disabled,
              noLocalReceipt: gate.fakeLocalReceiptForbidden,
              reason: gate.reasonCode,
            };
            if (!isDeepStrictEqual(actual, expected)) {
              failures += 1;
              if (examples.length < 4) examples.push({ input: key, expected, actual });
            }
          }
        }
      }
    }
    console.log(`R8D_CASES=${total}`);
    expect(total).toBeGreaterThanOrEqual(1024);
    expect(semanticInputs.size).toBe(total);
    expect(examples, `${failures}/${total} matrix cases differed`).toEqual([]);
  });
});
