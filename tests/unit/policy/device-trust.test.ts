import { DeviceTrustPolicyService, type DeviceAccessVector, type EnrollTrustedDeviceInput } from '@/policy';
import { describe, expect, it } from 'vitest';

const BOUND = '2026-12-28T12:00:00.000Z';
const ACTIVE = '2026-12-28T12:01:00.000Z';
const EXPIRES = '2026-12-29T12:00:00.000Z';
const ENROLLMENT = {
  tenantId: 'tenant_policy',
  actorId: 'actor_device',
  sessionId: 'session_device',
  deviceId: 'device_policy',
  deviceKind: 'mac_web',
  deviceLabel: 'Policy device',
  originUrl: 'https://device.example',
  independentIdentityVerified: true,
  now: BOUND,
} satisfies EnrollTrustedDeviceInput;

function device() {
  const service = new DeviceTrustPolicyService();
  const staged = service.stageEnrollDevice(ENROLLMENT);
  service.publishEnrolledDevice(staged);
  const access = {
    deviceTrustId: staged.session.deviceTrustId,
    deviceToken: staged.deviceToken,
    tenantId: ENROLLMENT.tenantId,
    actorId: ENROLLMENT.actorId,
    vector: 'api_request' as const,
    now: ACTIVE,
  };
  return { service, staged, access };
}

describe('trusted device access', () => {
  it('checks device clocks before rollover and accepts an equivalent offset', () => {
    const service = new DeviceTrustPolicyService();
    const staged = service.stageEnrollDevice({ ...ENROLLMENT, now: '2026-03-02T19:00:00+08:00' });
    service.publishEnrolledDevice(staged);
    const access = {
      deviceTrustId: staged.session.deviceTrustId,
      deviceToken: staged.deviceToken,
      vector: 'api_request' as const,
    };
    expect(service.verifyDeviceAccess({ ...access, now: '2026-03-02T07:00:00-05:00' }).allowed).toBe(true);
    expect(service.verifyDeviceAccess({ ...access, now: '2026-02-30T12:00:00Z' }))
      .toMatchObject({ allowed: false, httpStatus: 401, clearClientCache: true });
  });

  it('rejects invalid clocks, pre-binding requests and the exact expiry boundary', () => {
    const { service, access } = device();
    expect(service.verifyDeviceAccess({ ...access, now: BOUND })).toMatchObject({ allowed: true });
    expect(service.verifyDeviceAccess({ ...access, now: '2026-12-29T11:59:59.999Z' }))
      .toMatchObject({ allowed: true });
    for (const now of ['invalid', '2026-12-28T11:59:59.999Z', EXPIRES]) {
      expect(service.verifyDeviceAccess({ ...access, now }))
        .toMatchObject({ allowed: false, httpStatus: 401, clearClientCache: true });
    }
  });

  it('rejects altered credentials, malformed stored digests and empty explicit identity claims', () => {
    const { service, staged, access } = device();
    expect(service.verifyDeviceAccess(access)).toMatchObject({ allowed: true });
    for (const overrides of [{ deviceToken: staged.deviceToken + 'x' }, { tenantId: '' }, { actorId: '' }]) {
      expect(service.verifyDeviceAccess({ ...access, ...overrides })).toMatchObject({ allowed: false });
    }
    service.hydrateDevicesFromPersisted([{
      ...staged.session,
      tokenDigestSha256: staged.tokenDigestSha256 + 'x',
    }]);
    expect(service.verifyDeviceAccess(access)).toMatchObject({ allowed: false });
  });

  it('keeps a revoked device blocked across every vector after delayed snapshots', () => {
    const { service, staged, access } = device();
    service.unbindDevice({
      deviceTrustId: access.deviceTrustId,
      tenantId: access.tenantId,
      revokedByActorId: access.actorId,
      revokedByRole: 'operator',
      now: ACTIVE,
    });
    const vectors: DeviceAccessVector[] = [
      'api_request', 'deep_link', 'cached_receipt', 'notification_fetch', 'badge_count', 'search_query',
    ];
    for (const refresh of [
      () => service.hydrateDevicesFromPersisted([{ ...staged.session, tokenDigestSha256: staged.tokenDigestSha256 }]),
      () => service.publishEnrolledDevice(staged),
    ]) {
      refresh();
      for (const vector of vectors) {
        expect(service.verifyDeviceAccess({ ...access, vector })).toMatchObject({
          allowed: false, httpStatus: 401, screenClearSignal: true, clearClientCache: true,
        });
      }
    }
  });

  it('binds a decision to the device identified by its credential', () => {
    const { service, access } = device();
    const decision = {
      resourceType: 'work_item',
      resourceId: 'work_policy',
      tenantId: access.tenantId,
      projectId: 'project_policy',
      opportunityId: 'opp_policy',
      action: 'cancel',
      actorId: access.actorId,
      deviceTrustId: access.deviceTrustId,
      deviceToken: access.deviceToken,
      operationId: 'op_policy_device',
      expectedIfMatchVersion: 1,
      now: ACTIVE,
    } as const;
    expect(service.submitDualDeviceDecision({ ...decision, deviceId: 'other_device' }))
      .toMatchObject({ committed: false, httpStatus: 401 });
    expect(service.getResource(access.tenantId, decision.resourceType, decision.resourceId)).toBeNull();
    expect(service.submitDualDeviceDecision({ ...decision, deviceId: ENROLLMENT.deviceId }))
      .toMatchObject({ committed: true, decision: { deviceId: ENROLLMENT.deviceId } });
  });

  it('rejects unknown device decisions before mutating the resource', () => {
    const { service } = device();
    const resource = service.getResource('tenant_synth_001', 'deliverable_draft', 'drf_alpha_001');
    expect(resource?.version).toBe(2);
    expect(() => service.submitDualDeviceDecision({
      resourceType: 'deliverable_draft',
      resourceId: 'drf_alpha_001',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      action: 'Approve' as 'approve',
      actorId: ENROLLMENT.actorId,
      deviceId: ENROLLMENT.deviceId,
      operationId: 'op_policy',
      expectedIfMatchVersion: 2,
      now: ACTIVE,
    })).toThrow(/decision action/i);
    expect(service.getResource('tenant_synth_001', 'deliverable_draft', 'drf_alpha_001')).toEqual(resource);
  });
});
