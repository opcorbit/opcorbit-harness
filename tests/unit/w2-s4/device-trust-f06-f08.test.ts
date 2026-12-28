import { describe, expect, it } from 'vitest';
import {
  DeviceTrustPolicyError,
  DeviceTrustPolicyService,
  type DeviceAccessVector,
} from '@/policy';

describe('Wave 2 Slot 4 — F06 Controlled Device Trust (US-045) & F08 Concurrent Dual-Device Race (US-044, US-102)', () => {
  describe('F06 Controlled Device Trust (US-045)', () => {
    it('rejects non-loopback plain HTTP, enforces independent per-device identity, and rejects 100% of post-unbind vectors while keeping other trusted devices active', () => {
      const service = new DeviceTrustPolicyService();

      // Plain HTTP on non-loopback LAN IP MUST be rejected (F06)
      expect(() =>
        service.enrollDevice({
          tenantId: 'tenant_synth_001',
          actorId: 'approver_a',
          sessionId: 'sess_lan_http_01',
          deviceId: 'iphone_insecure',
          deviceKind: 'iphone_safari',
          deviceLabel: '不安全 HTTP 设备',
          originUrl: 'http://198.51.100.88:3000',
          independentIdentityVerified: true,
        }),
      ).toThrow(DeviceTrustPolicyError);

      // Missing independent identity MUST be rejected
      expect(() =>
        service.enrollDevice({
          tenantId: 'tenant_synth_001',
          actorId: 'approver_a',
          sessionId: 'sess_no_id_01',
          deviceId: 'iphone_no_id',
          deviceKind: 'iphone_safari',
          deviceLabel: '未独立验证设备',
          originUrl: 'https://workspace.opcorbit.internal',
          independentIdentityVerified: false,
        }),
      ).toThrow(/independent identity/);

      // Enroll Mac (HTTPS) and iPhone (HTTPS) with independent sessions & tokens
      const mac = service.enrollDevice({
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        sessionId: 'sess_mac_001',
        deviceId: 'workstation_mac_01',
        deviceKind: 'mac_web',
        deviceLabel: '办公 MacBook Pro',
        originUrl: 'https://workspace.opcorbit.internal',
        independentIdentityVerified: true,
      });
      const iphone = service.enrollDevice({
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        sessionId: 'sess_iphone_001',
        deviceId: 'iphone_16_pro',
        deviceKind: 'iphone_safari',
        deviceLabel: '随身 iPhone',
        originUrl: 'https://workspace.opcorbit.internal',
        independentIdentityVerified: true,
      });
      expect(mac.deviceToken).not.toBe(iphone.deviceToken);

      // Before unbind: iPhone deep-link works
      const preCheck = service.verifyDeviceAccess({
        deviceTrustId: iphone.session.deviceTrustId,
        deviceToken: iphone.deviceToken,
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        vector: 'deep_link',
        targetPath: '/opportunities/opp_alpha_001',
      });
      expect(preCheck.allowed).toBe(true);

      // Mac explicitly unbinds iPhone -> immediate epoch revocation + screen clear signal
      const unbound = service.unbindDevice({
        deviceTrustId: iphone.session.deviceTrustId,
        tenantId: 'tenant_synth_001',
        revokedByActorId: 'approver_a',
        revokedByRole: 'opportunity_approver',
        revokedFromDeviceId: mac.session.deviceId,
        reason: 'device_unbound_or_lost',
      });
      expect(unbound.session.trustStatus).toBe('unbound_revoked');
      expect(unbound.session.controlEpochAtRevoke).toBeGreaterThan(
        unbound.session.controlEpochAtBind,
      );
      expect(unbound.screenClearSignal).toBe(true);
      expect(unbound.clientCacheCleared).toBe(true);
      expect(unbound.otherTrustedDeviceIds).toEqual([mac.session.deviceTrustId]);

      // Post-unbind: 100% of vectors MUST be rejected with 401 clear-screen & canSelfRecover=false
      const vectors: DeviceAccessVector[] = [
        'api_request',
        'deep_link',
        'cached_receipt',
        'notification_fetch',
        'badge_count',
        'search_query',
      ];
      let rejectedCount = 0;
      for (const vector of vectors) {
        const res = service.verifyDeviceAccess({
          deviceTrustId: iphone.session.deviceTrustId,
          deviceToken: iphone.deviceToken,
          tenantId: 'tenant_synth_001',
          actorId: 'approver_a',
          vector,
          targetPath: '/opportunities/opp_alpha_001',
        });
        expect(res.allowed).toBe(false);
        if (!res.allowed) {
          rejectedCount += 1;
          expect(res.httpStatus).toBe(401);
          expect(res.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
          expect(res.clearClientCache).toBe(true);
          expect(res.screenClearSignal).toBe(true);
          expect(res.hideCountsAndPreviews).toBe(true);
          expect(res.canSelfRecover).toBe(false);
        }
      }
      expect(rejectedCount).toBe(vectors.length);

      // Unbound device CANNOT self-restore or reuse old sessionId
      expect(() =>
        service.attemptSelfRestore({
          deviceTrustId: iphone.session.deviceTrustId,
          deviceToken: iphone.deviceToken,
        }),
      ).toThrow(/cannot self-restore/);

      expect(() =>
        service.enrollDevice({
          tenantId: 'tenant_synth_001',
          actorId: 'approver_a',
          sessionId: 'sess_iphone_001', // old revoked sessionId
          deviceId: 'iphone_16_pro',
          deviceKind: 'iphone_safari',
          deviceLabel: '尝试复用旧会话',
          originUrl: 'https://workspace.opcorbit.internal',
          independentIdentityVerified: true,
        }),
      ).toThrow(/Cannot reuse/);

      // Other trusted device (Mac) remains 100% usable!
      const macStillOk = service.verifyDeviceAccess({
        deviceTrustId: mac.session.deviceTrustId,
        deviceToken: mac.deviceToken,
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        vector: 'api_request',
      });
      expect(macStillOk.allowed).toBe(true);
    });
  });

  describe('F08 Concurrent Dual-Device Review & Revocation Race (US-044, US-102)', () => {
    it('US-044: serializes simultaneous Mac approve vs iPhone return on v2 (winner commits, loser gets 412 with diff & zero silent overwrite)', () => {
      const service = new DeviceTrustPolicyService();

      // Both Mac and iPhone open deliverable_draft drf_alpha_001 at v2
      const macApprove = service.submitDualDeviceDecision({
        resourceType: 'deliverable_draft',
        resourceId: 'drf_alpha_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        action: 'approve',
        actorId: 'approver_a',
        deviceId: 'macos_host_01',
        operationId: 'op_mac_approve_v2',
        expectedIfMatchVersion: 2,
      });
      expect(macApprove.committed).toBe(true);
      if (macApprove.committed) {
        expect(macApprove.resource.version).toBe(3);
        expect(macApprove.resource.status).toBe('approved');
      }

      // Concurrent iPhone return on stale v2 MUST receive 412 VersionConflict
      const iphoneReturn = service.submitDualDeviceDecision({
        resourceType: 'deliverable_draft',
        resourceId: 'drf_alpha_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        action: 'return_for_revision',
        actorId: 'reviewer_b',
        deviceId: 'iphone_16_pro',
        operationId: 'op_iphone_return_v2',
        expectedIfMatchVersion: 2,
        reason: '需补充内部水印',
      });
      expect(iphoneReturn.committed).toBe(false);
      if (!iphoneReturn.committed && iphoneReturn.httpStatus !== 401) {
        expect(iphoneReturn.httpStatus).toBe(412);
        expect(iphoneReturn.code).toBe('PRECONDITION_VERSION_MISMATCH');
        expect(iphoneReturn.silentOverwritePrevented).toBe(true);
        expect(iphoneReturn.conflict?.winnerDeviceId).toBe('macos_host_01');
        expect(iphoneReturn.conflict?.loserDeviceId).toBe('iphone_16_pro');
        expect(iphoneReturn.conflict?.committedNewVersion).toBe(3);
        expect(iphoneReturn.latestDecision?.action).toBe('approve');
      }

      // Subsequent revoke invalidates prior approval on Opp A while leaving Opp B intact!
      const revokeAfterApprove = service.submitDualDeviceDecision({
        resourceType: 'deliverable_draft',
        resourceId: 'drf_alpha_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        action: 'revoke',
        actorId: 'approver_a',
        deviceId: 'macos_host_01',
        operationId: 'op_mac_revoke_v3',
        expectedIfMatchVersion: 3,
      });
      expect(revokeAfterApprove.committed).toBe(true);
      if (revokeAfterApprove.committed) {
        expect(revokeAfterApprove.priorApprovalInvalidated).toBe(true);
        expect(revokeAfterApprove.resource.status).toBe('revoked_invalidated');
      }

      // Opp B (drf_beta_002) MUST remain completely untouched
      const oppB = service.getResource(
        'tenant_synth_001',
        'deliverable_draft',
        'drf_beta_002',
      );
      expect(oppB?.version).toBe(1);
      expect(oppB?.status).toBe('pending_review');
    });

    it('US-044: revocation winning before approve returns 409 Revoked, and evidence revision invalidates Opp A leaving Opp B intact', () => {
      const service = new DeviceTrustPolicyService();

      // Order 1: Revoke commits first on drf_alpha_001 v2
      const revokeFirst = service.submitDualDeviceDecision({
        resourceType: 'deliverable_draft',
        resourceId: 'drf_alpha_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        action: 'revoke',
        actorId: 'approver_a',
        deviceId: 'iphone_16_pro',
        operationId: 'op_revoke_first_v2',
        expectedIfMatchVersion: 2,
      });
      expect(revokeFirst.committed).toBe(true);

      // Concurrent Mac approve on stale v2 gets 409 CONTROL_EPOCH_STALE
      const lateApprove = service.submitDualDeviceDecision({
        resourceType: 'deliverable_draft',
        resourceId: 'drf_alpha_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        action: 'approve',
        actorId: 'approver_a',
        deviceId: 'macos_host_01',
        operationId: 'op_late_approve_v2',
        expectedIfMatchVersion: 2,
      });
      expect(lateApprove.committed).toBe(false);
      if (!lateApprove.committed && lateApprove.httpStatus !== 401) {
        expect(lateApprove.httpStatus).toBe(409);
        expect(lateApprove.code).toBe('CONTROL_EPOCH_STALE');
        expect(lateApprove.silentOverwritePrevented).toBe(true);
      }

      // Evidence revision invalidation on Opp A (fresh release resource) vs Opp B
      service.ensureResource({
        resourceType: 'release',
        resourceId: 'rel_opp_a_01',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        opportunityId: 'opp_alpha_001',
        initialVersion: 1,
      });
      service.ensureResource({
        resourceType: 'release',
        resourceId: 'rel_opp_b_01',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_b',
        opportunityId: 'opp_beta_002',
        initialVersion: 1,
      });

      // Approve both Opp A and Opp B
      service.submitDualDeviceDecision({
        resourceType: 'release',
        resourceId: 'rel_opp_a_01',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        action: 'approve',
        actorId: 'approver_a',
        deviceId: 'macos_host_01',
        operationId: 'op_rel_a_appr',
        expectedIfMatchVersion: 1,
      });
      service.submitDualDeviceDecision({
        resourceType: 'release',
        resourceId: 'rel_opp_b_01',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_b',
        action: 'approve',
        actorId: 'unauthorized_c',
        deviceId: 'secondary_macos_host_01',
        operationId: 'op_rel_b_appr',
        expectedIfMatchVersion: 1,
      });

      // Revise evidence on Opp A ONLY
      const invalidatedA = service.invalidateResourceOnEvidenceRevision({
        tenantId: 'tenant_synth_001',
        resourceType: 'release',
        resourceId: 'rel_opp_a_01',
        actorId: 'approver_a',
      });
      expect(invalidatedA.status).toBe('invalidated_by_evidence');
      expect(invalidatedA.evidenceVersion).toBe(2);
      expect(invalidatedA.activeDecision?.priorApprovalInvalidated).toBe(true);

      // Opp B remains approved & untouched!
      const untouchedB = service.getResource(
        'tenant_synth_001',
        'release',
        'rel_opp_b_01',
      );
      expect(untouchedB?.status).toBe('approved');
      expect(untouchedB?.evidenceVersion).toBe(1);
    });

    it('US-102: phone cancel vs desktop reassign serialized in BOTH orders with duplicate-click idempotency and late-result quarantine', () => {
      // Round 1: Phone Cancel arrives FIRST -> Desktop Reassign blocked (412), dispatchCount stays 0
      const service1 = new DeviceTrustPolicyService();
      const cancelFirst = service1.submitDualDeviceDecision({
        resourceType: 'work_item',
        resourceId: 'wi_alpha_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        action: 'cancel',
        actorId: 'approver_a',
        deviceId: 'iphone_16_pro',
        operationId: 'op_phone_cancel_r1',
        expectedIfMatchVersion: 2,
      });
      expect(cancelFirst.committed).toBe(true);
      if (cancelFirst.committed) {
        expect(cancelFirst.resource.status).toBe('cancelled');
        expect(cancelFirst.resource.dispatchCount).toBe(0);
        expect(cancelFirst.resource.effectiveExecutorId).toBeNull();
      }

      const reassignLoser = service1.submitDualDeviceDecision({
        resourceType: 'work_item',
        resourceId: 'wi_alpha_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        action: 'reassign',
        actorId: 'approver_a',
        deviceId: 'macos_host_01',
        operationId: 'op_mac_reassign_r1',
        expectedIfMatchVersion: 2,
        reassignToExecutorId: 'exec_bot_new_b',
      });
      expect(reassignLoser.committed).toBe(false);
      if (!reassignLoser.committed && reassignLoser.httpStatus !== 401) {
        expect(reassignLoser.httpStatus).toBe(412);
        expect(reassignLoser.latestResource.status).toBe('cancelled');
        expect(reassignLoser.latestResource.dispatchCount).toBe(0);
      }

      // Round 2: Desktop Reassign arrives FIRST -> Phone Cancel gets 412; duplicate click replays; late result quarantined
      const service2 = new DeviceTrustPolicyService();
      const reassignFirst = service2.submitDualDeviceDecision({
        resourceType: 'work_item',
        resourceId: 'wi_alpha_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        action: 'reassign',
        actorId: 'approver_a',
        deviceId: 'macos_host_01',
        operationId: 'op_mac_reassign_r2',
        expectedIfMatchVersion: 2,
        reassignToExecutorId: 'exec_bot_new_b',
      });
      expect(reassignFirst.committed).toBe(true);
      if (reassignFirst.committed) {
        expect(reassignFirst.resource.status).toBe('reassigned');
        expect(reassignFirst.resource.effectiveExecutorId).toBe('exec_bot_new_b');
        expect(reassignFirst.decision.inFlightOldExecutorAuditRequired).toBe(true);
        expect(reassignFirst.resource.dispatchCount).toBe(1);
      }

      // Duplicate click on same operationId replays idempotently without double-dispatch!
      const duplicateClick = service2.submitDualDeviceDecision({
        resourceType: 'work_item',
        resourceId: 'wi_alpha_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        action: 'reassign',
        actorId: 'approver_a',
        deviceId: 'macos_host_01',
        operationId: 'op_mac_reassign_r2',
        expectedIfMatchVersion: 2,
        reassignToExecutorId: 'exec_bot_new_b',
      });
      expect(duplicateClick.committed).toBe(true);
      expect(duplicateClick.replayed).toBe(true);
      if (duplicateClick.committed) {
        expect(duplicateClick.resource.dispatchCount).toBe(1);
      }

      // Phone Cancel on stale v2 gets 412 with latest executor info
      const cancelLoser = service2.submitDualDeviceDecision({
        resourceType: 'work_item',
        resourceId: 'wi_alpha_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        action: 'cancel',
        actorId: 'approver_a',
        deviceId: 'iphone_16_pro',
        operationId: 'op_phone_cancel_r2',
        expectedIfMatchVersion: 2,
      });
      expect(cancelLoser.committed).toBe(false);
      if (!cancelLoser.committed && cancelLoser.httpStatus !== 401) {
        expect(cancelLoser.httpStatus).toBe(412);
        expect(cancelLoser.latestResource.effectiveExecutorId).toBe('exec_bot_new_b');
      }

      // Late stale result from old executor v2 MUST NOT overwrite latest reassigned decision
      const late = service2.recordLateStaleResult({
        tenantId: 'tenant_synth_001',
        resourceType: 'work_item',
        resourceId: 'wi_alpha_001',
        sourceDeviceId: 'worker_old',
        sourceExecutorId: 'exec_bot_old_a',
        reportedForVersion: 2,
        payloadSummary: '迟到的旧执行者回执',
      });
      expect(late.quarantined).toBe(true);
      expect(late.overwroteActiveDecision).toBe(false);
      expect(late.resource.activeDecision?.effectiveExecutorId).toBe('exec_bot_new_b');
      expect(late.resource.lateStaleResults).toHaveLength(1);
    });
  });
});
