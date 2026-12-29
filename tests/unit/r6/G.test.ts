import { describe, expect, it } from 'vitest';
import {
  applyConnectivityChange,
  completeServerRehydrate,
  createInitialOfflineGuardState,
  evaluateOfflineGuard,
  executeGuardedAction,
  markAccountSwitchLocked,
  markLifecycleTransitionLocked,
  recordSessionEpochOnly,
  type GuardedActionKind,
  type OfflineGuardState,
  type VerifiedTargetSnapshot,
} from '../../../apps/mobile/src/runtime/offline-guard';

const FIRST_READ = '2026-12-29T06:00:00.000Z';
const NEXT_READ = '2026-12-29T06:01:00.000Z';
const DIGEST = 'a'.repeat(64);

type RehydrateTruth = Parameters<typeof completeServerRehydrate>[1];

function draft(overrides: Partial<VerifiedTargetSnapshot> = {}): VerifiedTargetSnapshot {
  return {
    targetId: 'draft-main',
    targetKind: 'deliverable_draft',
    projectId: 'project-main',
    version: 9,
    renderedSha256: DIGEST,
    policyEpoch: 3,
    controlEpoch: 4,
    allowedActions: ['approve', 'release'],
    status: 'pending_review',
    approvalReceiptId: null,
    inboxId: 'inbox-main',
    inboxSourceVersion: 2,
    verifiedAt: FIRST_READ,
    syncGeneration: 1,
    ...overrides,
  };
}

function opportunity(version: number): VerifiedTargetSnapshot {
  return draft({
    targetId: 'opportunity-sibling',
    targetKind: 'opportunity',
    version,
    renderedSha256: null,
    allowedActions: ['submit_review'],
    inboxId: null,
    inboxSourceVersion: null,
  });
}

function truth(
  verifiedTargets: VerifiedTargetSnapshot[],
  overrides: Partial<RehydrateTruth> = {},
): RehydrateTruth {
  return {
    version: Math.max(1, ...verifiedTargets.map(({ version }) => version)),
    controlEpoch: 5,
    policyEpoch: 4,
    syncedAt: NEXT_READ,
    expectedSyncGeneration: 1,
    verifiedTargets,
    ...overrides,
  };
}

function verified(...targets: VerifiedTargetSnapshot[]): OfflineGuardState {
  return completeServerRehydrate(
    createInitialOfflineGuardState(),
    truth(targets, { policyEpoch: 3, controlEpoch: 4, syncedAt: FIRST_READ }),
  );
}

function gate(
  state: OfflineGuardState,
  target: VerifiedTargetSnapshot,
  action: GuardedActionKind = 'approve',
) {
  return evaluateOfflineGuard(state, action, {
    targetId: target.targetId,
    targetKind: target.targetKind,
    projectId: target.projectId,
    expectedVersion: target.version,
    expectedRenderedSha256: target.renderedSha256,
    expectedPolicyEpoch: target.policyEpoch,
    expectedControlEpoch: target.controlEpoch,
    requiredAction: action,
  });
}

describe('R6G mobile guard rehydrate', () => {
  it('keeps v9 authoritative when the delayed v8 truth names the same target', () => {
    const newest = draft();
    const stale = draft({ version: 8, allowedActions: ['submit'] });
    const previous = verified(newest);
    const next = completeServerRehydrate(previous, truth([stale]));
    expect([next.lastServerVersion, next.verifiedTargets[newest.targetId]?.version])
      .toEqual([9, 9]);
    expect(next).toEqual(previous);
    expect(gate(next, newest, 'approve').allowed).toBe(true);
    expect(gate(next, stale, 'submit').reasonCode).toBe('TARGET_DIGEST_OR_VERSION_MISMATCH');
  });

  it('rejects a stale target even when a newer sibling raises the response version', () => {
    const previous = verified(draft(), opportunity(5));
    const next = completeServerRehydrate(previous, truth([draft({ version: 8 }), opportunity(12)]));
    expect(next).toEqual(previous);
  });

  it('rejects a regressive response version for an unchanged target scope', () => {
    const previous = verified(draft());
    const next = completeServerRehydrate(previous, truth([draft()], { version: 8 }));
    expect(next).toEqual(previous);
  });

  it('rejects a stale target after the required session-only lock', () => {
    const previous = verified(draft());
    const pending = recordSessionEpochOnly(previous, {
      policyEpoch: 4,
      controlEpoch: 5,
      expectedSyncGeneration: previous.syncGeneration,
    });
    expect(pending.verifiedTargets).toEqual({});
    expect(gate(pending, draft()).allowed).toBe(false);
    expect(completeServerRehydrate(pending, truth([draft({ version: 8 })])))
      .toEqual(pending);

    const fresh = draft({ version: 10 });
    const next = completeServerRehydrate(pending, truth([fresh]));
    expect(next.lastServerVersion).toBe(10);
    expect(gate(next, fresh).allowed).toBe(true);
  });

  it('rejects a previously seen target version after switching target scope', () => {
    const other = opportunity(2);
    const switched = completeServerRehydrate(verified(draft()), truth([other]));
    expect(gate(switched, other, 'submit_review').allowed).toBe(true);

    const stale = draft({ version: 8 });
    expect(completeServerRehydrate(switched, truth([stale]))).toEqual(switched);
    const changedAccount = markAccountSwitchLocked(switched);
    const next = completeServerRehydrate(changedAccount, truth([stale], {
      expectedSyncGeneration: changedAccount.syncGeneration,
    }));
    expect(next.lastServerVersion).toBe(8);
    expect(gate(next, stale).allowed).toBe(true);
  });

  const duplicateConflicts = {
    version: { version: 10 },
    digest: { renderedSha256: 'b'.repeat(64) },
    permissions: { allowedActions: ['approve', 'submit'] },
    kind: { targetKind: 'release' },
    project: { projectId: 'project-other' },
    policy: { policyEpoch: 4 },
    control: { controlEpoch: 5 },
    status: { status: 'invalidated' },
    receipt: { approvalReceiptId: 'receipt-other' },
    inbox: { inboxId: 'inbox-other' },
    inboxVersion: { inboxSourceVersion: 3 },
    invalidDigest: { renderedSha256: 'bad-digest' },
  } satisfies Record<string, Partial<VerifiedTargetSnapshot>>;

  it.each(Object.entries(duplicateConflicts))(
    'rejects conflicting duplicate targets in either order (%s)',
    (_field, change) => {
      const valid = draft();
      const conflict = draft(change);
      const pending = createInitialOfflineGuardState();
      const previous = verified(valid);
      for (const targets of [[valid, conflict], [conflict, valid]]) {
        const response = truth([...targets, opportunity(12)]);
        const blocked = completeServerRehydrate(pending, response);
        expect(blocked).toEqual(pending);
        expect(gate(blocked, valid).allowed).toBe(false);
        expect(completeServerRehydrate(previous, response)).toEqual(previous);
      }
    },
  );

  it('blocks conflicting duplicate seed targets', () => {
    const initial = createInitialOfflineGuardState(9, 4, 'authoritative', [
      draft(),
      draft({ allowedActions: ['submit'] }),
      opportunity(12),
    ]);
    expect(initial.verifiedTargets).toEqual({});
    expect(gate(initial, draft()).reasonCode).toBe('RECONNECT_REHYDRATE_REQUIRED');
  });

  it('does not inherit permission edits through response or seed arrays', () => {
    const responseTarget = draft();
    const seedTarget = draft();
    const rehydrated = verified(responseTarget);
    const seeded = createInitialOfflineGuardState(9, 4, 'authoritative', [seedTarget]);

    responseTarget.allowedActions.splice(0, 2, 'submit');
    seedTarget.allowedActions.splice(0, 2, 'submit');
    for (const state of [rehydrated, seeded]) {
      expect(gate(state, draft(), 'approve').allowed).toBe(true);
      expect(gate(state, draft(), 'submit').reasonCode).toBe('TARGET_PERMISSION_DENIED');
    }
  });

  it('control: accepts a newer version and a same-version permission refresh', () => {
    const v10 = draft({ version: 10 });
    const updated = completeServerRehydrate(verified(draft()), truth([v10]));
    expect(updated.lastServerVersion).toBe(10);
    expect(gate(updated, v10).allowed).toBe(true);

    const revoked = { ...v10, allowedActions: ['submit'], policyEpoch: 4 };
    const refreshed = completeServerRehydrate(updated, truth([revoked]));
    expect(gate(refreshed, revoked).reasonCode).toBe('TARGET_PERMISSION_DENIED');
    expect(gate(refreshed, revoked, 'submit').allowed).toBe(true);
  });

  it('control: allows a lower summary after changing scope or narrowing to a current target', () => {
    const previous = verified(draft(), opportunity(13));
    const narrowed = completeServerRehydrate(previous, truth([draft()]));
    expect(narrowed.lastServerVersion).toBe(9);
    expect(gate(narrowed, draft()).allowed).toBe(true);
    expect(gate(narrowed, opportunity(13), 'submit_review').reasonCode)
      .toBe('TARGET_REHYDRATE_REQUIRED');

    const other = { ...opportunity(2), targetId: 'opportunity-other' };
    const switched = completeServerRehydrate(narrowed, truth([other]));
    expect(switched.lastServerVersion).toBe(2);
    expect(gate(switched, other, 'submit_review').allowed).toBe(true);
  });

  it('control: stays locked offline and through reconnect until a current-generation read', async () => {
    const previous = verified(draft());
    const response = truth([draft({ version: 8 })]);
    const offline = applyConnectivityChange(previous, { isConnected: false });
    const blocked = completeServerRehydrate(offline, {
      ...response,
      expectedSyncGeneration: offline.syncGeneration,
    });
    expect(blocked.verifiedTargets).toEqual({});
    let calls = 0;
    const executor = async () => ++calls;
    const result = await executeGuardedAction(blocked, 'approve', executor);
    expect(result).toMatchObject({
      executed: false,
      decision: { reasonCode: 'OFFLINE_HARD_BLOCKED' },
      localReceiptGenerated: false,
    });
    expect(calls).toBe(0);

    const reconnecting = applyConnectivityChange(offline, { isConnected: true });
    expect(completeServerRehydrate(reconnecting, response)).toEqual(reconnecting);
    const sessionOnly = completeServerRehydrate(reconnecting, truth([], {
      version: 10,
      expectedSyncGeneration: reconnecting.syncGeneration,
    }));
    expect(gate(sessionOnly, draft()).reasonCode).toBe('RECONNECT_REHYDRATE_REQUIRED');
    const fresh = completeServerRehydrate(sessionOnly, {
      ...response,
      expectedSyncGeneration: reconnecting.syncGeneration,
    });
    expect(fresh.lastServerVersion).toBe(8);
    expect(gate(fresh, draft({ version: 8 })).allowed).toBe(true);
  });

  it('control: blocks background completion and accepts a fresh foreground read', () => {
    const target = draft({ version: 8 });
    const background = markLifecycleTransitionLocked(verified(draft()), true);
    const response = truth([target], { expectedSyncGeneration: background.syncGeneration });
    expect(gate(completeServerRehydrate(background, response), target).reasonCode)
      .toBe('LIFECYCLE_BACKGROUND_LOCKED');
    const foreground = markLifecycleTransitionLocked(background, false);
    expect(gate(foreground, target).reasonCode).toBe('RECONNECT_REHYDRATE_REQUIRED');
    expect(gate(completeServerRehydrate(foreground, response), target).allowed).toBe(true);
  });

  it('runs 1024 distinct deterministic rehydrate and action-gate scenarios', () => {
    const lifecycles = [
      { phase: 'same-generation', prepare: (state: OfflineGuardState) => state },
      { phase: 'account-recovery', prepare: markAccountSwitchLocked },
      {
        phase: 'previous-generation',
        prepare: (state: OfflineGuardState) => applyConnectivityChange(
          applyConnectivityChange(state, { isInternetReachable: false }),
          { isInternetReachable: true },
        ),
      },
      {
        phase: 'offline',
        prepare: (state: OfflineGuardState) => applyConnectivityChange(state, { simulatedOffline: true }),
      },
    ] as const;
    const revisions = [
      { targetVersion: 8, responseVersion: 8, stale: true },
      { targetVersion: 8, responseVersion: 11, stale: true },
      { targetVersion: 9, responseVersion: 9, stale: false },
      { targetVersion: 10, responseVersion: 10, stale: false },
    ] as const;
    const scopes = [
      { previousSibling: false, incomingSibling: false, overlap: true },
      { previousSibling: true, incomingSibling: true, overlap: true },
      { previousSibling: true, incomingSibling: false, overlap: true },
      { previousSibling: false, incomingSibling: false, overlap: false },
    ] as const;
    const duplicates = ['unique', 'equivalent', 'permissions-conflict', 'status-conflict'] as const;
    const actions = ['approve', 'release', 'submit', 'submit_review'] as const;
    const scenarios = new Set<string>();

    for (const { phase, prepare } of lifecycles) {
      for (const revision of revisions) {
        for (const scope of scopes) {
          for (const duplicate of duplicates) {
            for (const action of actions) {
              const original = draft();
              const seeded = scope.previousSibling
                ? verified(original, opportunity(13))
                : verified(original);
              const previous = prepare(seeded);
              const target = draft({
                ...(scope.overlap ? {} : {
                  targetId: 'release-other',
                  targetKind: 'release',
                  projectId: 'project-other',
                  renderedSha256: null,
                }),
                version: revision.targetVersion,
                policyEpoch: 4,
                controlEpoch: 5,
                allowedActions: ['approve', 'submit'],
                verifiedAt: NEXT_READ,
              });
              const intended = scope.incomingSibling ? [target, opportunity(13)] : [target];
              const batch = [...intended];
              if (duplicate === 'equivalent') {
                batch.push({ ...target, allowedActions: ['submit', 'approve'], verifiedAt: FIRST_READ });
              } else if (duplicate === 'permissions-conflict') {
                batch.push({ ...target, allowedActions: ['release'] });
              } else if (duplicate === 'status-conflict') {
                batch.push({ ...target, status: 'invalidated' });
              }
              const offline = phase === 'offline';
              const obsoleteGeneration = phase === 'previous-generation';
              const generation = phase === 'account-recovery' || offline ? 2 : 1;
              const responseVersion = scope.incomingSibling && revision.responseVersion !== 11
                ? 13
                : revision.responseVersion;
              const response = truth(batch, {
                version: responseVersion,
                expectedSyncGeneration: generation,
              });
              const semanticKey = JSON.stringify({
                phase,
                prior: scope.previousSibling ? [9, 13] : [9],
                responseVersion,
                targets: batch.map(({ targetKind, version, status, allowedActions }) => [
                  targetKind, version, status, [...allowedActions].sort(),
                ]),
                action,
              });
              expect(scenarios.has(semanticKey), semanticKey).toBe(false);
              scenarios.add(semanticKey);

              const retained = structuredClone(previous);
              const next = completeServerRehydrate(previous, response);
              const conflict = duplicate === 'permissions-conflict' || duplicate === 'status-conflict';
              const stale = phase === 'same-generation' && scope.overlap && revision.stale;
              if (offline || obsoleteGeneration || conflict || stale) {
                expect(structuredClone(next), semanticKey).toEqual(retained);
                const expectedReason = offline ? 'OFFLINE_HARD_BLOCKED'
                  : obsoleteGeneration || phase === 'account-recovery' ? 'RECONNECT_REHYDRATE_REQUIRED'
                    : original.allowedActions.includes(action) ? 'ALLOWED' : 'TARGET_PERMISSION_DENIED';
                expect(gate(next, original, action).reasonCode, semanticKey).toBe(expectedReason);
              } else {
                const expectedSnapshots = Object.fromEntries(intended.map((item) => [
                  item.targetId, { ...item, syncGeneration: generation },
                ]));
                expect(next, semanticKey).toMatchObject({
                  phase: 'online_verified',
                  versionSyncState: 'authoritative',
                  syncGeneration: generation,
                  requiresServerRehydrate: false,
                  sessionEpochVerified: true,
                  targetSnapshotVerified: true,
                  lastServerVersion: responseVersion,
                  lastPolicyEpoch: 4,
                  lastControlEpoch: 5,
                  lastSyncedAt: NEXT_READ,
                });
                expect(next.verifiedTargets, semanticKey).toEqual(expectedSnapshots);
                const allowed = action === 'approve' || action === 'submit';
                expect(gate(next, target, action), semanticKey).toMatchObject({
                  allowed,
                  disabled: !allowed,
                  reasonCode: allowed ? 'ALLOWED' : 'TARGET_PERMISSION_DENIED',
                  fakeLocalReceiptForbidden: true,
                });
              }
            }
          }
        }
      }
    }
    expect(scenarios.size).toBe(1024);
    console.log(`R6G_CASES=${scenarios.size}`);
  });
});
