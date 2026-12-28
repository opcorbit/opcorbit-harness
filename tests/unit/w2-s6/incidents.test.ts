import { describe, expect, it } from 'vitest';
import {
  dedupAndClusterIncidents,
  IncidentDomainError,
  IncidentService,
  resolveIncidentClosureConflict,
  type SyntheticIncidentAlertInput,
} from '@/domain/incidents';

describe('W2-S6 Incident Deduplication & Closure Conflict Resolution (US-150, US-152)', () => {
  describe('US-150: dedupAndClusterIncidents (13 -> 2 deterministic dedup, isolation, stale guard, silent window)', () => {
    it('deterministically deduplicates 13 raw alerts (10 repeated + 1 independent + 1 escalation + 1 recovery) into EXACTLY 2 incident clusters with read-only diagnostics and 0 auto-remediation', () => {
      const alerts: SyntheticIncidentAlertInput[] = [];

      // 10 repeated reports for Incident A (pg_pool exhaustion)
      for (let i = 1; i <= 10; i += 1) {
        const minute = String(i).padStart(2, '0');
        alerts.push({
          tenantId: 'tenant_synth_001',
          alertId: `alt_pg_${minute}`,
          fingerprint: 'fp_pg_pool_exhausted',
          subsystem: 'pg_pool',
          severity: 'high',
          summary: '合成数据库连接池等待超时',
          observedAt: `2026-12-28T01:${minute}:00.000Z`,
          eventKind: 'alert',
          trustedEventId: `evt_pg_${minute}`,
        });
      }

      // 1 independent Incident B (sse_stream heartbeat)
      alerts.push({
        tenantId: 'tenant_synth_001',
        alertId: 'alt_sse_01',
        fingerprint: 'fp_sse_heartbeat_jitter',
        subsystem: 'sse_stream',
        severity: 'warn',
        summary: '合成事件流心跳抖动',
        observedAt: '2026-12-28T01:05:30.000Z',
        eventKind: 'alert',
        trustedEventId: 'evt_sse_01',
      });

      // 1 escalation on Incident A
      alerts.push({
        tenantId: 'tenant_synth_001',
        alertId: 'alt_pg_esc_11',
        fingerprint: 'fp_pg_pool_exhausted',
        subsystem: 'pg_pool',
        severity: 'critical',
        summary: '连接池等待持续超阈值，升级至负责人',
        observedAt: '2026-12-28T01:11:00.000Z',
        eventKind: 'escalation',
        escalateToRole: 'sme_owner',
        trustedEventId: 'evt_pg_esc_11',
      });

      // 1 recovery on Incident A
      alerts.push({
        tenantId: 'tenant_synth_001',
        alertId: 'alt_pg_rec_12',
        fingerprint: 'fp_pg_pool_exhausted',
        subsystem: 'pg_pool',
        severity: 'warn',
        summary: '连接池指标恢复正常（待人工核验）',
        observedAt: '2026-12-28T01:15:00.000Z',
        eventKind: 'recovery',
        trustedEventId: 'evt_pg_rec_12',
      });

      expect(alerts).toHaveLength(13);

      const res = dedupAndClusterIncidents({
        syntheticOnly: true,
        autoRemediationEnabled: false,
        alerts,
      });

      expect(res.totalInputAlerts).toBe(13);
      expect(res.dedupedClusterCount).toBe(2);
      expect(res.clusters).toHaveLength(2);
      expect(res.diagnosticsReadOnly).toBe(true);
      expect(res.autoRemediationExecuted).toBe(false);
      expect(res.externalTriggersFired).toBe(0);

      const pgCluster = res.clusters.find(
        (c) => c.cycle.fingerprint === 'fp_pg_pool_exhausted',
      )!;
      const sseCluster = res.clusters.find(
        (c) => c.cycle.fingerprint === 'fp_sse_heartbeat_jitter',
      )!;

      expect(pgCluster.cycle.mergedAlertCount).toBe(12);
      expect(pgCluster.foldedDuplicateCount).toBe(9);
      expect(pgCluster.escalationCount).toBe(1);
      expect(pgCluster.cycle.escalatedToRole).toBe('sme_owner');
      expect(pgCluster.recoveryObserved).toBe(true);
      expect(pgCluster.pendingHumanVerification).toBe(true);
      expect(pgCluster.cycle.status).toBe('investigating');
      expect(pgCluster.cycle.closedAt).toBeNull();
      expect(pgCluster.diagnosticsEvidence).toHaveLength(12);
      expect(pgCluster.diagnosticsEvidence.every((d) => d.readOnly)).toBe(true);

      expect(sseCluster.cycle.mergedAlertCount).toBe(1);
      expect(sseCluster.cycle.status).toBe('open');
    });

    it('NEVER merges identical titles/fingerprints across different tenants, ignores stale late failure after recovery, preserves untrusted alerts, and suppresses mobile delta in silent window', () => {
      const res = dedupAndClusterIncidents({
        syntheticOnly: true,
        autoRemediationEnabled: false,
        alerts: [
          {
            tenantId: 'tenant_synth_001',
            alertId: 'alt_t1_01',
            fingerprint: 'fp_same_title',
            subsystem: 'byok_egress',
            severity: 'high',
            summary: '上游超时',
            observedAt: '2026-12-28T02:00:00.000Z',
            eventKind: 'alert',
            trustedEventId: 'evt_t1_01',
            silentWindowActive: true,
            handledDuringSilentWindow: true,
          },
          {
            tenantId: 'tenant_synth_001',
            alertId: 'alt_t1_esc',
            fingerprint: 'fp_same_title',
            subsystem: 'byok_egress',
            severity: 'critical',
            summary: '上游超时升级',
            observedAt: '2026-12-28T02:05:00.000Z',
            eventKind: 'escalation',
            trustedEventId: 'evt_t1_02',
            silentWindowActive: true,
            handledDuringSilentWindow: true,
          },
          {
            tenantId: 'tenant_synth_001',
            alertId: 'alt_t1_rec',
            fingerprint: 'fp_same_title',
            subsystem: 'byok_egress',
            severity: 'warn',
            summary: '上游恢复',
            observedAt: '2026-12-28T02:10:00.000Z',
            eventKind: 'recovery',
            trustedEventId: 'evt_t1_03',
            silentWindowActive: true,
            handledDuringSilentWindow: true,
          },
          // Late-arriving stale alert observed BEFORE recovery (02:03 < 02:10) -> must NOT overwrite recovery!
          {
            tenantId: 'tenant_synth_001',
            alertId: 'alt_t1_late_stale',
            fingerprint: 'fp_same_title',
            subsystem: 'byok_egress',
            severity: 'critical',
            summary: '迟到的旧故障包',
            observedAt: '2026-12-28T02:03:00.000Z',
            eventKind: 'alert',
            trustedEventId: 'evt_t1_04',
          },
          // Different tenant with identical title & fingerprint -> MUST remain separate!
          {
            tenantId: 'tenant_synth_002',
            alertId: 'alt_t2_01',
            fingerprint: 'fp_same_title',
            subsystem: 'byok_egress',
            severity: 'high',
            summary: '上游超时',
            observedAt: '2026-12-28T02:01:00.000Z',
            eventKind: 'alert',
            trustedEventId: 'evt_t2_01',
            silentWindowActive: true,
            handledDuringSilentWindow: true,
          },
          // Missing trustedEventId -> preserved in pendingVerificationAlerts, NEVER silently dropped!
          {
            tenantId: 'tenant_synth_001',
            alertId: 'alt_untrusted_99',
            fingerprint: 'fp_unknown_src',
            subsystem: 'sandbox_worker',
            severity: 'warn',
            summary: '无事件号告警',
            observedAt: '2026-12-28T02:02:00.000Z',
            eventKind: 'alert',
            trustedEventId: null,
          },
        ],
      });

      expect(res.dedupedClusterCount).toBe(2);
      expect(res.pendingVerificationAlerts).toHaveLength(1);
      expect(res.pendingVerificationAlerts[0]?.alertId).toBe('alt_untrusted_99');

      const t1 = res.clusters.find((c) => c.cycle.tenantId === 'tenant_synth_001')!;
      expect(t1.staleLateAlertsIgnored).toEqual(['alt_t1_late_stale']);
      expect(t1.cycle.recoveryVerifiedAt).toBe('2026-12-28T02:10:00.000Z');
      expect(t1.cycle.latestFailureAt).toBe('2026-12-28T02:05:00.000Z');
      // RC3 silent window handled & recovered => 0 net mobile online alert disturbances
      expect(res.mobileOnlineNotificationDelta).toBe(0);
    });
  });

  describe('US-152: resolveIncidentClosureConflict (exact RC3 both orderings + lifecycle guards)', () => {
    const baseCycle = {
      incidentCycleId: 'inc_pg_pool_c1',
      tenantId: 'tenant_synth_001',
      cycleKey: 'tenant_synth_001::pg_pool::fp_pg_pool_exhausted',
      fingerprint: 'fp_pg_pool_exhausted',
      cycleNumber: 1,
      previousClosedCycleId: null,
      status: 'investigating' as const,
      mergedAlertCount: 12,
      sourceAlertIds: ['alt_pg_01', 'alt_pg_rec_12'],
      diagnosticsReadOnly: true as const,
      escalatedToRole: 'sme_owner' as const,
      latestFailureAt: '2026-12-28T01:11:00.000Z',
      recoveryVerifiedAt: '2026-12-28T01:15:00.000Z',
      closedAt: null,
      openedAt: '2026-12-28T01:01:00.000Z',
    };

    it('Ordering 1: New failure commits BEFORE close command -> REJECTED with 409 NEW_FAILURE_BLOCKS_CLOSE', () => {
      const result = resolveIncidentClosureConflict({
        cycle: baseCycle,
        actorId: 'single_sme_owner',
        actorRole: 'sme_owner',
        expectedLatestFailureAt: '2026-12-28T01:11:00.000Z',
        recoveryCheckPassedAt: '2026-12-28T01:15:00.000Z',
        recoveryVerified: true,
        executionReceiptId: 'exec_rcpt_001',
        closeRequestedAt: '2026-12-28T01:20:00.000Z',
        competingFailure: {
          alertId: 'alt_pg_new_fail_13',
          summary: '结案前突发新故障',
          observedAt: '2026-12-28T01:19:30.000Z',
          committedAt: '2026-12-28T01:19:45.000Z', // BEFORE 01:20:00 close!
        },
      });

      expect(result.outcome).toBe('rejected_close_blocked');
      expect(result.httpStatus).toBe(409);
      expect(result.errorCode).toBe('NEW_FAILURE_BLOCKS_CLOSE');
      expect(result.closeAccepted).toBe(false);
      expect(result.cycle.status).toBe('closure_blocked_by_new_failure');
      expect(result.cycle.closedAt).toBeNull();
      expect(result.cycle.sourceAlertIds).toContain('alt_pg_new_fail_13');
      expect(result.linkedNewCycle).toBeNull();
    });

    it('Ordering 2: Close commits BEFORE recurrence arrives -> original cycle closed_verified AND recurrence opens NEW linked cycle with linkedPriorCycleId', () => {
      const result = resolveIncidentClosureConflict({
        cycle: baseCycle,
        actorId: 'single_sme_owner',
        actorRole: 'sme_owner',
        expectedLatestFailureAt: '2026-12-28T01:11:00.000Z',
        recoveryCheckPassedAt: '2026-12-28T01:15:00.000Z',
        recoveryVerified: true,
        executionReceiptId: 'exec_rcpt_001',
        closeRequestedAt: '2026-12-28T01:20:00.000Z',
        competingFailure: {
          alertId: 'alt_pg_recur_14',
          summary: '结案后 10 分钟复发',
          observedAt: '2026-12-28T01:30:00.000Z',
          committedAt: '2026-12-28T01:30:05.000Z', // AFTER 01:20:00 close!
        },
      });

      expect(result.outcome).toBe('opened_linked_recurrence_cycle');
      expect(result.httpStatus).toBe(201);
      expect(result.closeAccepted).toBe(true);
      if (result.outcome !== 'opened_linked_recurrence_cycle') {
        throw new Error('Expected opened_linked_recurrence_cycle');
      }
      expect(result.priorClosedCycle.status).toBe('closed_verified');
      expect(result.priorClosedCycle.closedAt).toBe('2026-12-28T01:20:00.000Z');
      expect(result.linkedPriorCycleId).toBe(baseCycle.incidentCycleId);
      expect(result.linkedNewCycle.cycleNumber).toBe(2);
      expect(result.linkedNewCycle.previousClosedCycleId).toBe(baseCycle.incidentCycleId);
      expect(result.linkedNewCycle.status).toBe('open');
      expect(result.linkedNewCycle.closedAt).toBeNull();
      expect(result.linkedNewCycle.sourceAlertIds).toEqual(['alt_pg_recur_14']);
    });

    it('enforces lifecycle separation (ack/plan never execute remediation, proposal-only cannot close, stale epoch & revoked actor rejected)', () => {
      // Proposal-only (missing execution receipt / unverified recovery) cannot close
      expect(() =>
        resolveIncidentClosureConflict({
          cycle: baseCycle,
          actorId: 'single_sme_owner',
          expectedLatestFailureAt: '2026-12-28T01:11:00.000Z',
          recoveryCheckPassedAt: '2026-12-28T01:15:00.000Z',
          recoveryVerified: false,
          executionReceiptId: null,
          closeRequestedAt: '2026-12-28T01:20:00.000Z',
        }),
      ).toThrowError(IncidentDomainError);

      // Stale controlEpoch rejected
      expect(() =>
        resolveIncidentClosureConflict({
          cycle: baseCycle,
          actorId: 'single_sme_owner',
          decisionControlEpoch: 1,
          currentControlEpoch: 2,
          expectedLatestFailureAt: '2026-12-28T01:11:00.000Z',
          recoveryCheckPassedAt: '2026-12-28T01:15:00.000Z',
          recoveryVerified: true,
          executionReceiptId: 'exec_rcpt_001',
          closeRequestedAt: '2026-12-28T01:20:00.000Z',
        }),
      ).toThrowError(IncidentDomainError);

      // Revoked actor rejected
      expect(() =>
        resolveIncidentClosureConflict({
          cycle: baseCycle,
          actorId: 'single_sme_owner',
          actorRevoked: true,
          expectedLatestFailureAt: '2026-12-28T01:11:00.000Z',
          recoveryCheckPassedAt: '2026-12-28T01:15:00.000Z',
          recoveryVerified: true,
          executionReceiptId: 'exec_rcpt_001',
          closeRequestedAt: '2026-12-28T01:20:00.000Z',
        }),
      ).toThrowError(IncidentDomainError);

      // Full iPhone ack -> Mac claim -> plan approval timeline records remediationExecutedByAckOrPlan: false
      const service = new IncidentService();
      const ingested = service.ingestSyntheticAlerts({
        syntheticOnly: true,
        autoRemediationEnabled: false,
        alerts: [
          {
            tenantId: 'tenant_synth_001',
            alertId: 'alt_life_01',
            fingerprint: 'fp_life_test',
            subsystem: 'pg_pool',
            severity: 'high',
            summary: '测试生命周期',
            observedAt: '2026-12-28T01:00:00.000Z',
          },
        ],
      });
      const cycleId = ingested.result.clusters[0]!.cycle.incidentCycleId;

      const afterAck = service.recordLifecycleStage({
        tenantId: 'tenant_synth_001',
        incidentCycleId: cycleId,
        stage: 'acknowledged',
        actorId: 'single_sme_owner',
        deviceKind: 'iphone_safari',
        note: '手机确认收到',
      });
      expect(afterAck.remediationExecutedByAckOrPlan).toBe(false);

      const afterPlan = service.recordLifecycleStage({
        tenantId: 'tenant_synth_001',
        incidentCycleId: cycleId,
        stage: 'remediation_plan_approved',
        actorId: 'single_sme_owner',
        deviceKind: 'mac_web',
        note: 'Mac 审批处置方案（尚未执行）',
      });
      expect(afterPlan.remediationExecutedByAckOrPlan).toBe(false);
      expect(afterPlan.executionReceiptId).toBeNull();
      expect(afterPlan.timeline).toHaveLength(2);
    });
  });
});
