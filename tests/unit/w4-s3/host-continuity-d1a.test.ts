import { beforeEach, describe, expect, it } from 'vitest';
import { HostTopologyContinuitySchema } from '@contracts/specialized-w4';
import {
  HOST_OFFLINE_UNAVAILABLE,
  HostContinuityError,
  HostContinuityRegistry,
  assertHostContinuityAvailable,
  evaluateHostContinuity,
  type HostServiceWindow,
} from '@/dispatch/host-continuity-d1a';

const TENANT_A = 'tenant_synth_001';
const TENANT_B = 'tenant_synth_002';
const NOW = '2026-12-28T01:30:00.000Z';

function makeWindow(
  overrides: Partial<HostServiceWindow> = {},
): HostServiceWindow {
  return {
    timezone: 'Asia/Shanghai',
    opensAtLocal: '00:00',
    closesAtLocal: '23:59',
    mode: '24x7_always_on',
    isWithinWindow: true,
    lastHeartbeatAt: NOW,
    nextExpectedWakeAt: null,
    ...overrides,
  };
}

describe('W4-S3 D1a (US-107): 4-Topology Host Continuity & Honest Offline Rule', () => {
  let registry: HostContinuityRegistry;

  beforeEach(() => {
    registry = new HostContinuityRegistry();
  });

  it('Topology 1 (window_closed_daemon_alive): stays CONTINUITY_READY when Mac window closes but daemon and executors remain alive', () => {
    const record = evaluateHostContinuity({
      continuityId: 'hcont_win_closed_01',
      tenantId: TENANT_A,
      topology: 'window_closed_daemon_alive',
      primaryHostId: 'local-workstation',
      primaryHostOnline: true,
      failoverHostId: null,
      serviceWindow: makeWindow({
        mode: 'scheduled_window',
        opensAtLocal: '08:00',
        closesAtLocal: '23:00',
      }),
      deviceConnection: {
        macWindowState: 'closed',
        daemonAlive: true,
        mobileRemoteConnected: true,
      },
      executors: [
        {
          executorId: 'exec_ctrl_local',
          branchKind: 'control_service',
          hostId: 'local-workstation',
          status: 'online',
          lastHeartbeatAt: NOW,
        },
        {
          executorId: 'exec_byok_main',
          branchKind: 'byok',
          hostId: 'local-workstation',
          status: 'online',
          lastHeartbeatAt: NOW,
        },
      ],
      checkedAt: NOW,
    });

    expect(record.topology).toBe('window_closed_daemon_alive');
    expect(record.status).toBe('CONTINUITY_READY');
    expect(record.errorCode).toBeNull();
    expect(record.succeeded).toBe(true);
    expect(record.continuityVerified).toBe(true);
    expect(record.activeHostId).toBe('local-workstation');
    expect(record.deviceConnection.macWindowState).toBe('closed');
    expect(record.deviceConnection.daemonAlive).toBe(true);
    expect(record.capabilities.canReplyFromMobile).toBe(true);
    expect(record.capabilities.canReceiveDeliverable).toBe(true);
    expect(record.capabilities.canReviewOnMobile).toBe(true);
    expect(record.capabilities.canReopenOnMobile).toBe(true);
    expect(record.capabilities.waitingExecutorIds).toEqual([]);
    expect(HostTopologyContinuitySchema.safeParse(record.contractRecord).success).toBe(
      true,
    );
  });

  it('Topology 2 (laptop_sleep_wake): enforces Honest Offline Rule (HOST_OFFLINE_UNAVAILABLE) during sleep and recovers cleanly on wake', () => {
    // Phase 1: Sole configured laptop is asleep -> MUST return HOST_OFFLINE_UNAVAILABLE, NEVER fake succeeded
    const sleeping = registry.registerOrEvaluate(
      {
        continuityId: 'hcont_laptop_01',
        tenantId: TENANT_A,
        topology: 'laptop_sleep_wake',
        primaryHostId: 'local-workstation',
        primaryHostOnline: false,
        failoverHostId: null,
        serviceWindow: makeWindow({
          mode: 'best_effort_laptop',
          isWithinWindow: false,
          lastHeartbeatAt: '2026-12-28T00:10:00.000Z',
          nextExpectedWakeAt: '2026-12-28T08:00:00.000Z',
        }),
        deviceConnection: {
          macWindowState: 'asleep',
          daemonAlive: false,
          mobileRemoteConnected: true,
        },
        executors: [
          {
            executorId: 'exec_laptop_byos',
            branchKind: 'byos_agy',
            hostId: 'local-workstation',
            status: 'online', // Even if stale caller reports online, offline host MUST override!
            lastHeartbeatAt: '2026-12-28T00:10:00.000Z',
          },
        ],
        checkedAt: NOW,
      },
      0,
    );

    expect(sleeping.status).toBe(HOST_OFFLINE_UNAVAILABLE);
    expect(sleeping.errorCode).toBe(HOST_OFFLINE_UNAVAILABLE);
    expect(sleeping.succeeded).toBe(false);
    expect(sleeping.continuityVerified).toBe(false);
    expect(sleeping.activeHostId).toBeNull();
    expect(sleeping.serviceHealth).toBe('sleeping');
    expect(sleeping.capabilities.canReplyFromMobile).toBe(false);
    expect(sleeping.capabilities.canReceiveDeliverable).toBe(false);
    expect(sleeping.capabilities.canReviewOnMobile).toBe(false);
    expect(sleeping.capabilities.canReopenOnMobile).toBe(false);
    expect(sleeping.blockingReasons).toContain(HOST_OFFLINE_UNAVAILABLE);
    expect(sleeping.blockingReasons).toContain('SOLE_CONFIGURED_HOST_OFFLINE');
    expect(sleeping.executors[0]?.canServeRequests).toBe(false);
    expect(sleeping.contractRecord.continuityVerified).toBe(false);

    // Asserting availability throws HOST_OFFLINE_UNAVAILABLE (503)
    expect(() => assertHostContinuityAvailable(sleeping)).toThrowError(
      HostContinuityError,
    );
    try {
      assertHostContinuityAvailable(sleeping);
    } catch (err) {
      expect(err).toBeInstanceOf(HostContinuityError);
      expect((err as HostContinuityError).code).toBe(HOST_OFFLINE_UNAVAILABLE);
      expect((err as HostContinuityError).httpStatus).toBe(503);
    }

    // Phase 2: Laptop wakes up -> transitions cleanly with version 1 -> 2
    const woke = registry.update(
      TENANT_A,
      'hcont_laptop_01',
      {
        primaryHostOnline: true,
        serviceWindow: makeWindow({
          mode: 'best_effort_laptop',
          isWithinWindow: true,
          lastHeartbeatAt: '2026-12-28T08:01:00.000Z',
        }),
        deviceConnection: {
          macWindowState: 'open',
          daemonAlive: true,
          mobileRemoteConnected: true,
        },
        executors: [
          {
            executorId: 'exec_laptop_byos',
            branchKind: 'byos_agy',
            hostId: 'local-workstation',
            status: 'online',
            lastHeartbeatAt: '2026-12-28T08:01:00.000Z',
          },
        ],
        checkedAt: '2026-12-28T08:01:00.000Z',
        reason: 'Laptop woke from sleep and daemon heartbeat resumed',
      },
      1,
    );

    expect(woke).not.toBeNull();
    expect(woke!.version).toBe(2);
    expect(woke!.status).toBe('CONTINUITY_READY');
    expect(woke!.errorCode).toBeNull();
    expect(woke!.succeeded).toBe(true);
    expect(woke!.continuityVerified).toBe(true);
    expect(woke!.activeHostId).toBe('local-workstation');
    expect(woke!.transitionHistory).toHaveLength(2);
    expect(woke!.transitionHistory[0]?.nextStatus).toBe(
      HOST_OFFLINE_UNAVAILABLE,
    );
    expect(woke!.transitionHistory[1]?.previousStatus).toBe(
      HOST_OFFLINE_UNAVAILABLE,
    );
    expect(woke!.transitionHistory[1]?.nextStatus).toBe('CONTINUITY_READY');
  });

  it('Topology 3 (subscription_host_sleep): keeps independent service answering on mobile while sleeping BYOS branch explicitly waits', () => {
    const record = evaluateHostContinuity({
      continuityId: 'hcont_sub_sleep_01',
      tenantId: TENANT_A,
      topology: 'subscription_host_sleep',
      primaryHostId: 'macos-host',
      primaryHostOnline: true,
      failoverHostId: null,
      serviceWindow: makeWindow({ mode: '24x7_always_on' }),
      deviceConnection: {
        macWindowState: 'asleep',
        daemonAlive: true,
        mobileRemoteConnected: true,
      },
      executors: [
        {
          executorId: 'exec_ctrl_48g',
          branchKind: 'control_service',
          hostId: 'macos-host',
          status: 'online',
          lastHeartbeatAt: NOW,
        },
        {
          executorId: 'exec_byok_48g',
          branchKind: 'byok',
          hostId: 'macos-host',
          status: 'online',
          lastHeartbeatAt: NOW,
        },
        {
          executorId: 'exec_byos_codex_laptop',
          branchKind: 'byos_codex',
          hostId: 'local-workstation',
          status: 'sleeping',
          lastHeartbeatAt: '2026-12-28T00:05:00.000Z',
        },
      ],
      checkedAt: NOW,
    });

    expect(record.topology).toBe('subscription_host_sleep');
    expect(record.status).toBe('PARTIAL_EXECUTOR_WAITING');
    expect(record.serviceHealth).toBe('degraded');
    expect(record.activeHostId).toBe('macos-host');
    expect(record.capabilities.canReplyFromMobile).toBe(true);
    expect(record.capabilities.canReviewOnMobile).toBe(true);
    expect(record.capabilities.canReceiveDeliverable).toBe(true);
    expect(record.capabilities.canReopenOnMobile).toBe(false);
    expect(record.capabilities.availableExecutorIds).toEqual([
      'exec_ctrl_48g',
      'exec_byok_48g',
    ]);
    expect(record.capabilities.waitingExecutorIds).toEqual([
      'exec_byos_codex_laptop',
    ]);
    expect(record.blockingReasons).toContain('SUBSCRIPTION_EXECUTOR_SLEEPING');

    const sleepingExec = record.executors.find(
      (e) => e.executorId === 'exec_byos_codex_laptop',
    );
    expect(sleepingExec?.canServeRequests).toBe(false);
    expect(sleepingExec?.waitingReason).toContain('asleep');

    // Requiring the sleeping executor specifically MUST fail closed
    expect(() =>
      assertHostContinuityAvailable(record, {
        requireExecutorId: 'exec_byos_codex_laptop',
      }),
    ).toThrowError(HostContinuityError);
    // Requiring the online BYOK executor succeeds
    expect(() =>
      assertHostContinuityAvailable(record, {
        requireExecutorId: 'exec_byok_48g',
      }),
    ).not.toThrow();
  });

  it('Topology 4 (always_on_host_48g): supports full 24x7 chain, healthy failover, and honest HOST_OFFLINE_UNAVAILABLE when all hosts are offline', () => {
    // 4a: Primary 48g host + N1X online
    const online48g = evaluateHostContinuity({
      continuityId: 'hcont_48g_01',
      tenantId: TENANT_A,
      topology: 'always_on_host_48g',
      primaryHostId: 'macos-host',
      primaryHostOnline: true,
      failoverHostId: 'secondary-macos-host',
      failoverHostOnline: true,
      serviceWindow: makeWindow({ mode: '24x7_always_on' }),
      deviceConnection: {
        macWindowState: 'closed',
        daemonAlive: true,
        mobileRemoteConnected: true,
      },
      executors: [
        {
          executorId: 'exec_48g_ctrl',
          branchKind: 'control_service',
          hostId: 'macos-host',
          status: 'online',
          lastHeartbeatAt: NOW,
        },
        {
          executorId: 'exec_n1x_vllm',
          branchKind: 'n1x_vllm',
          hostId: 'linux-gpu-host',
          status: 'online',
          lastHeartbeatAt: NOW,
        },
      ],
      checkedAt: NOW,
    });

    expect(online48g.status).toBe('CONTINUITY_READY');
    expect(online48g.contractTopology).toBe('mac_plus_n1x_lan');
    expect(online48g.activeHostId).toBe('macos-host');
    expect(online48g.capabilities.canReopenOnMobile).toBe(true);

    // 4b: Primary 48g offline, failover 16g online -> FAILOVER_ACTIVE
    const failover = evaluateHostContinuity({
      continuityId: 'hcont_48g_01',
      tenantId: TENANT_A,
      topology: 'always_on_host_48g',
      primaryHostId: 'macos-host',
      primaryHostOnline: false,
      failoverHostId: 'secondary-macos-host',
      failoverHostOnline: true,
      serviceWindow: makeWindow({ mode: '24x7_always_on' }),
      deviceConnection: {
        macWindowState: 'offline',
        daemonAlive: false,
        mobileRemoteConnected: true,
      },
      executors: [
        {
          executorId: 'exec_16g_byok',
          branchKind: 'byok',
          hostId: 'secondary-macos-host',
          status: 'online',
          lastHeartbeatAt: NOW,
        },
      ],
      checkedAt: NOW,
    });

    expect(failover.status).toBe('FAILOVER_ACTIVE');
    expect(failover.activeHostId).toBe('secondary-macos-host');
    expect(failover.continuityVerified).toBe(true);

    // 4c: Primary 48g offline AND failover offline -> honest HOST_OFFLINE_UNAVAILABLE
    const totalOffline = evaluateHostContinuity({
      continuityId: 'hcont_48g_01',
      tenantId: TENANT_A,
      topology: 'always_on_host_48g',
      primaryHostId: 'macos-host',
      primaryHostOnline: false,
      failoverHostId: 'secondary-macos-host',
      failoverHostOnline: false,
      serviceWindow: makeWindow({ mode: '24x7_always_on' }),
      deviceConnection: {
        macWindowState: 'offline',
        daemonAlive: false,
        mobileRemoteConnected: true,
      },
      executors: [
        {
          executorId: 'exec_48g_ctrl',
          branchKind: 'control_service',
          hostId: 'macos-host',
          status: 'offline',
          lastHeartbeatAt: null,
        },
      ],
      checkedAt: NOW,
    });

    expect(totalOffline.status).toBe(HOST_OFFLINE_UNAVAILABLE);
    expect(totalOffline.errorCode).toBe(HOST_OFFLINE_UNAVAILABLE);
    expect(totalOffline.succeeded).toBe(false);
    expect(totalOffline.continuityVerified).toBe(false);
    expect(totalOffline.activeHostId).toBeNull();
  });

  it('enforces strict tenant isolation and optimistic concurrency version checks in HostContinuityRegistry', () => {
    registry.registerOrEvaluate(
      {
        continuityId: 'hcont_iso_01',
        tenantId: TENANT_A,
        topology: 'always_on_host_48g',
        primaryHostId: 'macos-host',
        primaryHostOnline: true,
        serviceWindow: makeWindow(),
        deviceConnection: {
          macWindowState: 'closed',
          daemonAlive: true,
          mobileRemoteConnected: true,
        },
        executors: [
          {
            executorId: 'exec_a',
            branchKind: 'byok',
            hostId: 'macos-host',
            status: 'online',
            lastHeartbeatAt: NOW,
          },
        ],
        checkedAt: NOW,
      },
      0,
    );

    // Cross-tenant lookup MUST return null
    expect(registry.getById(TENANT_B, 'hcont_iso_01')).toBeNull();
    expect(registry.listByTenant(TENANT_B)).toEqual([]);

    // Stale expectedVersion MUST throw 412 PRECONDITION_VERSION_MISMATCH
    expect(() =>
      registry.update(
        TENANT_A,
        'hcont_iso_01',
        { primaryHostOnline: false },
        99,
      ),
    ).toThrowError(HostContinuityError);
  });
});
