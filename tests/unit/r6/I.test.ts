import { strict as assert } from 'node:assert';
import { describe, expect, it } from 'vitest';
import {
  HOST_OFFLINE_UNAVAILABLE,
  HostContinuityRegistry,
  evaluateHostContinuity,
  type EvaluateHostContinuityInput,
  type ExecutorHealthStatus,
  type HostContinuityRecord,
  type HostContinuityStatus,
  type HostServiceWindow,
} from '@/dispatch/host-continuity-d1a';

const TENANT = 'tenant_r6i';
const OTHER_TENANT = 'tenant_r6i_other';
const ID = 'r6i_host';
const PRIMARY = 'synthetic_primary';
const BACKUP = 'synthetic_backup';
const EXECUTOR = 'synthetic_executor';
const START = '2026-12-28T01:00:00.000Z';
const NEXT = '2026-12-28T02:00:00.000Z';
const LATER = '2026-12-28T03:00:00.000Z';
const FORGED_VERSION = 99;

function input(): EvaluateHostContinuityInput {
  return {
    continuityId: ID,
    tenantId: TENANT,
    topology: 'window_closed_daemon_alive',
    primaryHostId: PRIMARY,
    primaryHostOnline: true,
    serviceWindow: {
      timezone: 'Asia/Shanghai',
      opensAtLocal: '00:00',
      closesAtLocal: '23:59',
      mode: '24x7_always_on',
      isWithinWindow: true,
      lastHeartbeatAt: START,
      nextExpectedWakeAt: null,
    },
    deviceConnection: {
      macWindowState: 'closed',
      daemonAlive: true,
      mobileRemoteConnected: true,
    },
    executors: [{
      executorId: EXECUTOR,
      branchKind: 'byok',
      hostId: PRIMARY,
      status: 'online',
      lastHeartbeatAt: START,
    }],
    checkedAt: START,
    reason: 'Initial observation',
  };
}

function record(value: HostContinuityRecord | null | undefined): HostContinuityRecord {
  assert(value, 'Expected a host continuity record');
  return value;
}

function mismatch(operation: () => unknown): void {
  expect(operation).toThrow(
    expect.objectContaining({
      name: 'HostContinuityError',
      code: 'PRECONDITION_VERSION_MISMATCH',
      httpStatus: 412,
    }),
  );
}

function mutateSnapshot(snapshot: HostContinuityRecord): void {
  snapshot.version = FORGED_VERSION;
  snapshot.serviceWindow.lastHeartbeatAt = LATER;
  snapshot.deviceConnection.daemonAlive = !snapshot.deviceConnection.daemonAlive;
  const executor = snapshot.executors[0];
  const firstTransition = snapshot.transitionHistory[0];
  assert(executor && firstTransition);
  executor.status = executor.status === 'online' ? 'offline' : 'online';
  executor.canServeRequests = !executor.canServeRequests;
  executor.lastHeartbeatAt = LATER;
  snapshot.executors.push({ ...executor, executorId: 'synthetic_extra' });
  snapshot.capabilities.availableExecutorIds.push('synthetic_available');
  snapshot.capabilities.waitingExecutorIds.push('synthetic_waiting');
  snapshot.capabilities.canReceiveDeliverable = !snapshot.capabilities.canReceiveDeliverable;
  snapshot.blockingReasons.push('forged_reason');
  snapshot.contractRecord.continuityVerified = !snapshot.contractRecord.continuityVerified;
  firstTransition.reason = 'forged_transition';
  snapshot.transitionHistory.pop();
}

describe('R6I HostContinuityRegistry snapshots', () => {
  it('advances record and tenant versions only through accepted writes', () => {
    const registry = new HostContinuityRegistry();
    expect(registry.getTenantCollectionVersion(TENANT)).toBe(0);
    mismatch(() => registry.registerOrEvaluate(input(), 1));
    expect(registry.listByTenant(TENANT)).toEqual([]);
    expect(registry.getTenantCollectionVersion(TENANT)).toBe(0);

    const initial = registry.registerOrEvaluate(input(), 0);
    expect(initial).toMatchObject({ version: 1, status: 'CONTINUITY_READY' });
    mismatch(() => registry.update(TENANT, ID, { checkedAt: NEXT }, 0));
    expect(registry.getTenantCollectionVersion(TENANT)).toBe(1);
    expect(registry.getById(TENANT, ID)).toEqual(initial);

    const updated = registry.update(TENANT, ID, {
      primaryHostOnline: false,
      checkedAt: NEXT,
    }, 1);
    expect(updated).toMatchObject({ version: 2, status: HOST_OFFLINE_UNAVAILABLE });
    expect(registry.getTenantCollectionVersion(TENANT)).toBe(2);

    const second = { ...input(), continuityId: 'r6i_second' };
    mismatch(() => registry.registerOrEvaluate(second, 1));
    expect(registry.registerOrEvaluate(second, 2).version).toBe(1);
    expect(registry.getTenantCollectionVersion(TENANT)).toBe(3);

    const recovered = registry.registerOrEvaluate({ ...input(), checkedAt: LATER }, 2);
    expect(recovered).toMatchObject({ version: 3, status: 'CONTINUITY_READY' });
    expect(recovered.transitionHistory.map(({ version, previousStatus, nextStatus }) =>
      [version, previousStatus, nextStatus],
    )).toEqual([
      [1, null, 'CONTINUITY_READY'],
      [2, 'CONTINUITY_READY', HOST_OFFLINE_UNAVAILABLE],
      [3, HOST_OFFLINE_UNAVAILABLE, 'CONTINUITY_READY'],
    ]);
    expect(registry.getTenantCollectionVersion(TENANT)).toBe(4);
    expect(registry.getTenantCollectionVersion(OTHER_TENANT)).toBe(0);
    expect(registry.update(OTHER_TENANT, ID, {}, 3)).toBeNull();
  });

  it('rejects a forged update version from the registration response', () => {
    const registry = new HostContinuityRegistry();
    const registered = registry.registerOrEvaluate(input(), 0);
    const original = structuredClone(registered);
    mutateSnapshot(registered);

    mismatch(() => registry.update(TENANT, ID, { checkedAt: NEXT }, FORGED_VERSION));
    expect(registry.getById(TENANT, ID)).toEqual(original);
    expect(registry.getTenantCollectionVersion(TENANT)).toBe(1);
    expect(registry.update(TENANT, ID, { checkedAt: NEXT }, 1)?.version).toBe(2);
  });

  it('rejects a forged re-registration version from an update response', () => {
    const registry = new HostContinuityRegistry();
    registry.registerOrEvaluate(input(), 0);
    const updated = record(registry.update(TENANT, ID, { checkedAt: NEXT }, 1));
    const original = structuredClone(updated);
    mutateSnapshot(updated);

    mismatch(() => registry.registerOrEvaluate({ ...input(), checkedAt: LATER }, FORGED_VERSION));
    expect(registry.getById(TENANT, ID)).toEqual(original);
    expect(registry.getTenantCollectionVersion(TENANT)).toBe(2);
    expect(registry.registerOrEvaluate({ ...input(), checkedAt: LATER }, 2).version).toBe(3);
  });

  it('keeps point reads detached from each other and from a later valid update', () => {
    const registry = new HostContinuityRegistry();
    const registration = registry.registerOrEvaluate(input(), 0);
    const original = structuredClone(registration);
    const firstRead = record(registry.getById(TENANT, ID));
    const secondRead = record(registry.getById(TENANT, ID));
    mutateSnapshot(firstRead);

    expect(secondRead).toEqual(original);
    expect(registration).toEqual(original);
    expect(registry.getById(TENANT, ID)).toEqual(original);
    const updated = record(registry.update(TENANT, ID, { checkedAt: NEXT }, 1));
    expect(updated).toMatchObject({
      version: 2,
      serviceWindow: { lastHeartbeatAt: START },
      executors: [{ status: 'online', canServeRequests: true, lastHeartbeatAt: START }],
      transitionHistory: [{ reason: 'Initial observation' }, { version: 2 }],
    });
  });

  it('isolates list entries, membership, filters and tenant boundaries', () => {
    const registry = new HostContinuityRegistry();
    const listed = input();
    const laterId = 'r6i_z_last';
    registry.registerOrEvaluate({
      ...listed, continuityId: laterId, topology: 'laptop_sleep_wake',
    }, 0);
    const original = structuredClone(registry.registerOrEvaluate(listed, 1));
    const other = structuredClone(registry.registerOrEvaluate({
      ...listed, tenantId: OTHER_TENANT,
    }, 0));

    const all = registry.listByTenant(TENANT);
    const filtered = registry.listByTenant(TENANT, listed.topology);
    expect(all.map(({ continuityId }) => continuityId)).toEqual([ID, laterId]);
    expect(filtered).toEqual([original]);
    mutateSnapshot(record(filtered[0]));
    filtered.length = 0;

    expect(all[0]).toEqual(original);
    mutateSnapshot(record(all[0]));
    all.reverse();
    expect(registry.getById(TENANT, ID)).toEqual(original);
    expect(registry.listByTenant(TENANT, listed.topology)).toEqual([original]);
    expect(registry.listByTenant(OTHER_TENANT)).toEqual([other]);
    expect(registry.getTenantCollectionVersion(TENANT)).toBe(2);
    expect(registry.getTenantCollectionVersion(OTHER_TENANT)).toBe(1);
  });

  it('takes input snapshots at registration and update, and preserves state on invalid input', () => {
    const registry = new HostContinuityRegistry();
    const supplied = input();
    const expectedInitial = structuredClone(registry.registerOrEvaluate(supplied, 0));
    supplied.serviceWindow.lastHeartbeatAt = LATER;
    supplied.deviceConnection.daemonAlive = false;
    const originalExecutor = supplied.executors[0];
    assert(originalExecutor);
    originalExecutor.status = 'sleeping';
    originalExecutor.lastHeartbeatAt = LATER;
    supplied.executors.length = 0;
    expect(registry.getById(TENANT, ID)).toEqual(expectedInitial);

    const changed = input();
    const serviceWindow: HostServiceWindow = { ...changed.serviceWindow, lastHeartbeatAt: NEXT };
    const patch = {
      serviceWindow,
      deviceConnection: changed.deviceConnection,
      executors: changed.executors,
      checkedAt: NEXT,
    };
    const expectedUpdate = structuredClone(record(registry.update(TENANT, ID, patch, 1)));
    expect(expectedUpdate).toMatchObject({
      version: 2, serviceWindow: { lastHeartbeatAt: NEXT },
    });
    patch.serviceWindow.lastHeartbeatAt = null;
    patch.deviceConnection.mobileRemoteConnected = false;
    const patchedExecutor = patch.executors[0];
    assert(patchedExecutor);
    patchedExecutor.status = 'offline';
    patch.executors.length = 0;

    expect(() => registry.update(TENANT, ID, patch, 2)).toThrow();
    expect(registry.getById(TENANT, ID)).toEqual(expectedUpdate);
    expect(registry.getTenantCollectionVersion(TENANT)).toBe(2);
  });

  it('snapshots evaluator history entries supplied by the caller', () => {
    const initial = evaluateHostContinuity(input());
    const next = evaluateHostContinuity({ ...input(), checkedAt: NEXT }, {
      version: 2,
      previousStatus: initial.status,
      previousHistory: initial.transitionHistory,
    });
    const previous = initial.transitionHistory[0];
    const copied = next.transitionHistory[0];
    assert(previous && copied);
    previous.reason = 'changed by input owner';
    expect(copied.reason).toBe('Initial observation');
    copied.version = FORGED_VERSION;
    expect(previous.version).toBe(1);
  });
});

const topologies = [
  { topology: 'window_closed_daemon_alive', windowState: 'closed', branchKind: 'byok' },
  { topology: 'laptop_sleep_wake', windowState: 'open', branchKind: 'byos_agy' },
  { topology: 'subscription_host_sleep', windowState: 'asleep', branchKind: 'byos_codex' },
  { topology: 'always_on_host_48g', windowState: 'closed', branchKind: 'n1x_vllm' },
] as const;

const routes = [
  { primaryHostOnline: true, failoverHostId: null, failoverHostOnline: false,
    daemonAlive: true, executorHost: PRIMARY, activeHost: PRIMARY },
  { primaryHostOnline: true, failoverHostId: null, failoverHostOnline: false,
    daemonAlive: false, executorHost: PRIMARY, activeHost: null },
  { primaryHostOnline: false, failoverHostId: BACKUP, failoverHostOnline: true,
    daemonAlive: false, executorHost: BACKUP, activeHost: BACKUP },
  { primaryHostOnline: false, failoverHostId: BACKUP, failoverHostOnline: false,
    daemonAlive: false, executorHost: BACKUP, activeHost: null },
] as const;

const executorStates = ['online', 'sleeping', 'offline', 'degraded'] as const;

const windows = [
  { mode: '24x7_always_on', isWithinWindow: true, lastHeartbeatAt: START, nextExpectedWakeAt: null },
  { mode: 'scheduled_window', isWithinWindow: true, lastHeartbeatAt: null, nextExpectedWakeAt: null },
  { mode: 'scheduled_window', isWithinWindow: false, lastHeartbeatAt: START, nextExpectedWakeAt: LATER },
  { mode: 'best_effort_laptop', isWithinWindow: false, lastHeartbeatAt: null, nextExpectedWakeAt: NEXT },
] as const;

const surfaces = ['register', 'update', 'get', 'list'] as const;

it('checks 1024 distinct host and write scenarios against independent expectations', () => {
  const seen = new Set<string>();
  for (const surface of surfaces) {
    for (const topology of topologies) {
      for (const route of routes) {
        for (const executorState of executorStates) {
          for (const window of windows) {
            const observation = input();
            Object.assign(observation, {
              topology: topology.topology,
              primaryHostOnline: route.primaryHostOnline,
              failoverHostId: route.failoverHostId,
              failoverHostOnline: route.failoverHostOnline,
            });
            Object.assign(observation.serviceWindow, window);
            Object.assign(observation.deviceConnection, {
              macWindowState: topology.windowState,
              daemonAlive: route.daemonAlive,
            });
            observation.executors = [{
              executorId: EXECUTOR,
              branchKind: topology.branchKind,
              hostId: route.executorHost,
              status: executorState,
              lastHeartbeatAt: window.lastHeartbeatAt,
            }];
            const signature = JSON.stringify([
              surface, observation.topology, observation.primaryHostOnline,
              observation.failoverHostId !== null, observation.failoverHostOnline,
              observation.deviceConnection, executorState, observation.serviceWindow,
            ]);
            expect(seen.has(signature), signature).toBe(false);
            seen.add(signature);

            const registry = new HostContinuityRegistry();
            const updated = surface === 'update';
            const version = updated ? 2 : 1;
            let snapshot: HostContinuityRecord;
            if (updated) {
              registry.registerOrEvaluate(input(), 0);
              snapshot = record(registry.update(TENANT, ID, observation, 1));
            } else {
              const registered = registry.registerOrEvaluate(observation, 0);
              if (surface === 'get') {
                snapshot = record(registry.getById(TENANT, ID));
              } else if (surface === 'list') {
                const entries = registry.listByTenant(TENANT, topology.topology);
                expect(entries, signature).toHaveLength(1);
                snapshot = record(entries[0]);
              } else {
                snapshot = registered;
              }
            }

            const hostAvailable = route.activeHost !== null;
            const effectiveExecutorState: ExecutorHealthStatus =
              hostAvailable || executorState === 'sleeping' ? executorState : 'offline';
            const executorAvailable = effectiveExecutorState === 'online';
            const status: HostContinuityStatus = !hostAvailable
              ? HOST_OFFLINE_UNAVAILABLE
              : route.activeHost === BACKUP
                ? 'FAILOVER_ACTIVE'
                : executorAvailable ? 'CONTINUITY_READY' : 'PARTIAL_EXECUTOR_WAITING';
            const expected = {
              version,
              topology: topology.topology,
              status,
              activeHostId: route.activeHost,
              errorCode: hostAvailable ? null : HOST_OFFLINE_UNAVAILABLE,
              succeeded: hostAvailable,
              continuityVerified: hostAvailable,
              serviceWindow: window,
              deviceConnection: { daemonAlive: route.daemonAlive },
              executors: [{
                executorId: EXECUTOR,
                hostId: route.executorHost,
                status: effectiveExecutorState,
                canServeRequests: executorAvailable,
                lastHeartbeatAt: window.lastHeartbeatAt,
              }],
              capabilities: {
                availableExecutorIds: executorAvailable ? [EXECUTOR] : [],
                waitingExecutorIds: executorAvailable ? [] : [EXECUTOR],
                canReceiveDeliverable: executorAvailable,
                canReplyFromMobile: hostAvailable,
                canReviewOnMobile: hostAvailable,
                canReopenOnMobile: executorAvailable,
              },
            };
            expect(snapshot, signature).toMatchObject(expected);
            expect(snapshot.blockingReasons.includes('OUTSIDE_DECLARED_SERVICE_WINDOW'), signature)
              .toBe(route.activeHost === PRIMARY && !window.isWithinWindow);
            const pristine = structuredClone(snapshot);
            mutateSnapshot(snapshot);
            expect(registry.getById(TENANT, ID), signature).toEqual(pristine);
            mismatch(() => registry.update(TENANT, ID, { checkedAt: NEXT }, FORGED_VERSION));
            expect(registry.getById(TENANT, ID), signature).toEqual(pristine);
            expect(registry.getTenantCollectionVersion(TENANT), signature).toBe(version);

            const accepted = record(registry.update(TENANT, ID, {
              checkedAt: LATER,
              primaryHostOnline: false,
              failoverHostId: null,
            }, version));
            expect(accepted, signature).toMatchObject({
              version: version + 1,
              status: HOST_OFFLINE_UNAVAILABLE,
              activeHostId: null,
              continuityVerified: false,
              serviceWindow: window,
            });
            expect(accepted.transitionHistory, signature).toHaveLength(version + 1);
            expect(accepted.transitionHistory.at(-1), signature).toMatchObject({
              version: version + 1,
              previousStatus: status,
              nextStatus: HOST_OFFLINE_UNAVAILABLE,
              recordedAt: LATER,
            });
            expect(registry.getTenantCollectionVersion(TENANT), signature).toBe(version + 1);
          }
        }
      }
    }
  }
  expect(seen.size).toBe(1024);
  console.log(`R6I_CASES=${seen.size}`);
});
