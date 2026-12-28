import { createHash } from 'node:crypto';
import {
  IncidentCycleSchema,
  type IncidentCycle,
} from '@contracts/daily-incidents';
import {
  DedupAndClusterInputSchema,
  type ClusteredIncidentCard,
  type DedupAndClusterInput,
  type DedupAndClusterResult,
  type IncidentNotificationEntry,
  type PendingVerificationUntrustedAlert,
  type ReadOnlyDiagnosticEvidence,
} from './types';

function deterministicId(prefix: string, seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12);
  return `${prefix}_${digest}`;
}

const SEVERITY_RANK: Record<'warn' | 'high' | 'critical', number> = {
  warn: 1,
  high: 2,
  critical: 3,
};

interface MutableClusterState {
  tenantId: string;
  cycleKey: string;
  fingerprint: string;
  subsystem: 'pg_pool' | 'control_plane' | 'sandbox_worker' | 'byok_egress' | 'n1x_vllm' | 'sse_stream';
  cycleNumber: number;
  previousClosedCycleId: string | null;
  status: IncidentCycle['status'];
  highestSeverity: 'warn' | 'high' | 'critical';
  escalatedToRole: 'sme_owner' | 'opportunity_approver' | null;
  sourceAlertIds: string[];
  firstObservedAt: string;
  latestObservedAt: string;
  latestFailureAt: string;
  recoveryVerifiedAt: string | null;
  closedAt: string | null;
  impactScope: string;
  foldedDuplicateCount: number;
  escalationCount: number;
  recoveryObserved: boolean;
  pendingHumanVerification: boolean;
  staleLateAlertsIgnored: string[];
  diagnosticsEvidence: ReadOnlyDiagnosticEvidence[];
  handledInSilentWindow: boolean;
}

/**
 * US-150: Deterministic incident deduplication & clustering (e.g. 13 alerts -> 2 clusters).
 *
 * Invariants:
 * - Groups strictly by composite key `${tenantId}::${subsystem}::${fingerprint}` so identical
 *   titles across different tenants NEVER merge.
 * - Folds duplicate alerts into one cluster, tracks first/latest timestamps, escalation count,
 *   and recovery status.
 * - Late-arriving stale failure (`observedAt < recoveryVerifiedAt`) cannot overwrite newer
 *   recovery evidence.
 * - Missing `trustedEventId` is retained in `pendingVerificationAlerts` (never silently dropped).
 * - Quiet-window RC3 rule: if escalated and recovered/handled during `silentWindowActive`,
 *   mobile online notification delta is 0.
 * - Strictly read-only diagnostics (`diagnosticsReadOnly: true`, `autoRemediationExecuted: false`,
 *   `externalTriggersFired: 0`).
 */
export function dedupAndClusterIncidents(
  rawInput: DedupAndClusterInput,
): DedupAndClusterResult {
  const input = DedupAndClusterInputSchema.parse(rawInput);

  const clustersByKey = new Map<string, MutableClusterState>();
  const pendingVerificationAlerts: PendingVerificationUntrustedAlert[] = [];
  const notifications: IncidentNotificationEntry[] = [];

  for (const existing of input.existingCycles) {
    clustersByKey.set(existing.cycleKey, {
      tenantId: existing.tenantId,
      cycleKey: existing.cycleKey,
      fingerprint: existing.fingerprint,
      subsystem: 'pg_pool',
      cycleNumber: existing.cycleNumber,
      previousClosedCycleId: existing.previousClosedCycleId,
      status: existing.status,
      highestSeverity: existing.status === 'escalated' ? 'critical' : 'high',
      escalatedToRole: existing.escalatedToRole,
      sourceAlertIds: [...existing.sourceAlertIds],
      firstObservedAt: existing.openedAt,
      latestObservedAt: existing.latestFailureAt,
      latestFailureAt: existing.latestFailureAt,
      recoveryVerifiedAt: existing.recoveryVerifiedAt,
      closedAt: existing.closedAt,
      impactScope: 'existing_cycle',
      foldedDuplicateCount: Math.max(0, existing.mergedAlertCount - 1),
      escalationCount: existing.escalatedToRole ? 1 : 0,
      recoveryObserved: existing.recoveryVerifiedAt !== null,
      pendingHumanVerification: existing.status !== 'closed_verified',
      staleLateAlertsIgnored: [],
      diagnosticsEvidence: [],
      handledInSilentWindow: false,
    });
  }

  for (const alert of input.alerts) {
    // Missing trusted event ID -> preserve for verification, NEVER silently drop
    if (!alert.trustedEventId || alert.trustedEventId.trim().length < 4) {
      pendingVerificationAlerts.push({
        alertId: alert.alertId,
        tenantId: alert.tenantId,
        fingerprint: alert.fingerprint,
        summary: alert.summary,
        reason: '缺少可信事件号（trustedEventId），已保留至待核队列，未静默丢弃',
        observedAt: alert.observedAt,
      });
      continue;
    }

    const cycleKey = `${alert.tenantId}::${alert.subsystem}::${alert.fingerprint}`;
    const existing = clustersByKey.get(cycleKey);
    const obsMs = Date.parse(alert.observedAt);

    const diagEntry: ReadOnlyDiagnosticEvidence = {
      evidenceId: deterministicId('diag', `${cycleKey}:${alert.alertId}`),
      alertId: alert.alertId,
      subsystem: alert.subsystem,
      observedAt: alert.observedAt,
      excerpt:
        alert.diagnosticExcerpt ??
        `[read-only] ${alert.subsystem}/${alert.eventKind}: ${alert.summary}`,
      readOnly: true,
    };

    if (!existing) {
      const isEscalation = alert.eventKind === 'escalation';
      const isRecovery = alert.eventKind === 'recovery';

      const state: MutableClusterState = {
        tenantId: alert.tenantId,
        cycleKey,
        fingerprint: alert.fingerprint,
        subsystem: alert.subsystem,
        cycleNumber: 1,
        previousClosedCycleId: null,
        status: isEscalation ? 'escalated' : 'open',
        highestSeverity: alert.severity,
        escalatedToRole: isEscalation
          ? alert.escalateToRole ?? 'sme_owner'
          : null,
        sourceAlertIds: [alert.alertId],
        firstObservedAt: alert.observedAt,
        latestObservedAt: alert.observedAt,
        latestFailureAt: alert.observedAt,
        recoveryVerifiedAt: isRecovery ? alert.observedAt : null,
        closedAt: null,
        impactScope: alert.impactScope,
        foldedDuplicateCount: 0,
        escalationCount: isEscalation ? 1 : 0,
        recoveryObserved: isRecovery,
        pendingHumanVerification: true,
        staleLateAlertsIgnored: [],
        diagnosticsEvidence: [diagEntry],
        handledInSilentWindow:
          alert.silentWindowActive && alert.handledDuringSilentWindow,
      };
      clustersByKey.set(cycleKey, state);

      const suppressedBySilent =
        alert.silentWindowActive && alert.handledDuringSilentWindow;
      notifications.push({
        notificationId: deterministicId('ntf', `${cycleKey}:${alert.alertId}`),
        cycleKey,
        kind: isEscalation ? 'escalation' : 'initial_alert',
        suppressedByDedup: false,
        suppressedBySilentWindow: suppressedBySilent,
        mobileOnlineDelta: suppressedBySilent ? 0 : 1,
        summary: alert.summary,
        emittedAt: alert.observedAt,
      });
      continue;
    }

    // Existing cluster: merge deterministically
    if (!existing.sourceAlertIds.includes(alert.alertId)) {
      existing.sourceAlertIds.push(alert.alertId);
    }
    existing.diagnosticsEvidence.push(diagEntry);

    if (obsMs < Date.parse(existing.firstObservedAt)) {
      existing.firstObservedAt = alert.observedAt;
    }
    if (obsMs > Date.parse(existing.latestObservedAt)) {
      existing.latestObservedAt = alert.observedAt;
    }
    if (SEVERITY_RANK[alert.severity] > SEVERITY_RANK[existing.highestSeverity]) {
      existing.highestSeverity = alert.severity;
    }

    if (alert.eventKind === 'alert') {
      // Late-arriving stale failure cannot overwrite newer recovery evidence
      if (
        existing.recoveryVerifiedAt &&
        obsMs < Date.parse(existing.recoveryVerifiedAt)
      ) {
        existing.staleLateAlertsIgnored.push(alert.alertId);
        existing.foldedDuplicateCount += 1;
        continue;
      }

      if (obsMs > Date.parse(existing.latestFailureAt)) {
        existing.latestFailureAt = alert.observedAt;
      }
      existing.foldedDuplicateCount += 1;

      notifications.push({
        notificationId: deterministicId('ntf', `${cycleKey}:${alert.alertId}`),
        cycleKey,
        kind: 'initial_alert',
        suppressedByDedup: true,
        suppressedBySilentWindow: alert.silentWindowActive,
        mobileOnlineDelta: 0,
        summary: `已折叠重复告警：${alert.summary}`,
        emittedAt: alert.observedAt,
      });
      continue;
    }

    if (alert.eventKind === 'escalation') {
      existing.escalationCount += 1;
      existing.escalatedToRole = alert.escalateToRole ?? 'sme_owner';
      if (!existing.recoveryObserved) {
        existing.status = 'escalated';
      }
      if (obsMs > Date.parse(existing.latestFailureAt)) {
        existing.latestFailureAt = alert.observedAt;
      }
      const suppressedBySilent =
        alert.silentWindowActive && alert.handledDuringSilentWindow;
      if (suppressedBySilent) {
        existing.handledInSilentWindow = true;
      }
      notifications.push({
        notificationId: deterministicId('ntf', `${cycleKey}:${alert.alertId}`),
        cycleKey,
        kind: 'escalation',
        suppressedByDedup: false,
        suppressedBySilentWindow: suppressedBySilent,
        mobileOnlineDelta: suppressedBySilent ? 0 : 1,
        summary: `事件升级：${alert.summary}`,
        emittedAt: alert.observedAt,
      });
      continue;
    }

    // Recovery event updates the original card & marks pending human verification
    if (alert.eventKind === 'recovery') {
      existing.recoveryObserved = true;
      if (
        !existing.recoveryVerifiedAt ||
        obsMs > Date.parse(existing.recoveryVerifiedAt)
      ) {
        existing.recoveryVerifiedAt = alert.observedAt;
      }
      if (existing.status === 'open' || existing.status === 'escalated') {
        existing.status = 'investigating';
      }
      existing.pendingHumanVerification = true;

      if (alert.silentWindowActive && alert.handledDuringSilentWindow) {
        existing.handledInSilentWindow = true;
        // RC3 quiet window rule: if escalated and recovered/handled during quiet window,
        // mobile coming online receives 0 net new alert disturbances for this cluster
        for (const n of notifications) {
          if (n.cycleKey === cycleKey) {
            n.suppressedBySilentWindow = true;
            n.mobileOnlineDelta = 0;
          }
        }
      }

      notifications.push({
        notificationId: deterministicId('ntf', `${cycleKey}:${alert.alertId}`),
        cycleKey,
        kind: 'recovery_update',
        suppressedByDedup: false,
        suppressedBySilentWindow:
          alert.silentWindowActive && alert.handledDuringSilentWindow,
        mobileOnlineDelta: 0,
        summary: `原事件已更新恢复信号（待人工核实后方可结案）：${alert.summary}`,
        emittedAt: alert.observedAt,
      });
    }
  }

  const clusters: ClusteredIncidentCard[] = [...clustersByKey.values()]
    .sort((a, b) => a.cycleKey.localeCompare(b.cycleKey))
    .map((state) => {
      const cycle = IncidentCycleSchema.parse({
        incidentCycleId: deterministicId(
          'inc',
          `${state.cycleKey}:c${state.cycleNumber}`,
        ),
        tenantId: state.tenantId,
        cycleKey: state.cycleKey,
        fingerprint: state.fingerprint,
        cycleNumber: state.cycleNumber,
        previousClosedCycleId: state.previousClosedCycleId,
        status: state.status,
        mergedAlertCount: state.sourceAlertIds.length,
        sourceAlertIds: [...state.sourceAlertIds],
        diagnosticsReadOnly: true,
        escalatedToRole: state.escalatedToRole,
        latestFailureAt: state.latestFailureAt,
        recoveryVerifiedAt: state.recoveryVerifiedAt,
        closedAt: state.closedAt,
        openedAt: state.firstObservedAt,
      });

      return {
        cycle,
        subsystem: state.subsystem,
        highestSeverity: state.highestSeverity,
        firstObservedAt: state.firstObservedAt,
        latestObservedAt: state.latestObservedAt,
        impactScope: state.impactScope,
        foldedDuplicateCount: state.foldedDuplicateCount,
        escalationCount: state.escalationCount,
        recoveryObserved: state.recoveryObserved,
        pendingHumanVerification: state.pendingHumanVerification,
        staleLateAlertsIgnored: [...state.staleLateAlertsIgnored],
        diagnosticsEvidence: state.diagnosticsEvidence,
        autoRemediationExecuted: false,
        externalTriggersFired: 0,
      };
    });

  const mobileOnlineNotificationDelta = notifications.reduce(
    (sum, n) => sum + n.mobileOnlineDelta,
    0,
  );

  return {
    totalInputAlerts: input.alerts.length,
    dedupedClusterCount: clusters.length,
    clusters,
    pendingVerificationAlerts,
    notifications,
    mobileOnlineNotificationDelta,
    diagnosticsReadOnly: true,
    autoRemediationExecuted: false,
    externalTriggersFired: 0,
  };
}
