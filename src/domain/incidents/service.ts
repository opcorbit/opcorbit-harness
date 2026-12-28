import type { IncidentCycle } from '@contracts/daily-incidents';
import { dedupAndClusterIncidents } from './dedup';
import { resolveIncidentClosureConflict } from './closure-conflict';
import {
  IncidentDomainError,
  type DedupAndClusterInput,
  type DedupAndClusterResult,
  type IncidentLifecycleState,
  type ResolveIncidentClosureConflictInput,
  type ResolveIncidentClosureConflictResult,
} from './types';

export class IncidentService {
  private readonly versionsByTenant = new Map<string, number>();
  private readonly cyclesById = new Map<string, IncidentLifecycleState>();

  getTenantVersion(tenantId: string): number {
    return this.versionsByTenant.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.versionsByTenant.set(tenantId, next);
    return next;
  }

  ingestSyntheticAlerts(
    input: DedupAndClusterInput,
  ): { result: DedupAndClusterResult; version: number } {
    const tenantIds = new Set(input.alerts.map((a) => a.tenantId));
    const existingCycles: IncidentCycle[] = [];
    for (const state of this.cyclesById.values()) {
      if (tenantIds.has(state.cycle.tenantId) && state.cycle.status !== 'closed_verified') {
        existingCycles.push(structuredClone(state.cycle));
      }
    }

    const result = dedupAndClusterIncidents({
      ...input,
      existingCycles: [...(input.existingCycles ?? []), ...existingCycles],
    });

    for (const card of result.clusters) {
      const prior = this.cyclesById.get(card.cycle.incidentCycleId);
      if (prior) {
        prior.cycle = structuredClone(card.cycle);
        prior.version += 1;
      } else {
        this.cyclesById.set(card.cycle.incidentCycleId, {
          cycle: structuredClone(card.cycle),
          subsystem: card.subsystem,
          version: 1,
          acknowledgedAt: null,
          acknowledgedByActorId: null,
          assigneeActorId: null,
          reviewScheduledAt: null,
          missingEvidenceNotes: [],
          remediationPlanApprovedAt: null,
          executionReceiptId: null,
          executionReceiptRecordedAt: null,
          remediationExecutedByAckOrPlan: false,
          timeline: [],
        });
      }
    }

    let version = 1;
    for (const tid of tenantIds) {
      version = this.bumpTenantVersion(tid);
    }

    return { result: structuredClone(result), version };
  }

  listTenantIncidents(tenantId: string): IncidentLifecycleState[] {
    const out: IncidentLifecycleState[] = [];
    for (const item of this.cyclesById.values()) {
      if (item.cycle.tenantId === tenantId) {
        out.push(structuredClone(item));
      }
    }
    return out.sort((a, b) =>
      a.cycle.incidentCycleId.localeCompare(b.cycle.incidentCycleId),
    );
  }

  getIncident(tenantId: string, incidentCycleId: string): IncidentLifecycleState | null {
    const item = this.cyclesById.get(incidentCycleId);
    if (!item || item.cycle.tenantId !== tenantId) {
      return null;
    }
    return structuredClone(item);
  }

  recordLifecycleStage(params: {
    tenantId: string;
    incidentCycleId: string;
    stage:
      | 'acknowledged'
      | 'claimed'
      | 'remediation_plan_approved'
      | 'execution_receipt_recorded'
      | 'recovery_verified';
    actorId: string;
    deviceKind: 'iphone_safari' | 'mac_web' | 'desktop_tauri' | 'mobile_rn';
    note: string;
    assigneeActorId?: string;
    reviewScheduledAt?: string;
    missingEvidenceNotes?: string[];
    executionReceiptId?: string;
    evidenceRef?: string;
    occurredAt?: string;
  }): IncidentLifecycleState {
    const state = this.cyclesById.get(params.incidentCycleId);
    if (!state || state.cycle.tenantId !== params.tenantId) {
      throw new IncidentDomainError(
        'INCIDENT_NOT_FOUND',
        `Incident cycle "${params.incidentCycleId}" not found`,
        404,
      );
    }

    const now = params.occurredAt ?? new Date().toISOString();
    switch (params.stage) {
      case 'acknowledged':
        state.acknowledgedAt = now;
        state.acknowledgedByActorId = params.actorId;
        break;
      case 'claimed':
        state.assigneeActorId = params.assigneeActorId ?? params.actorId;
        state.reviewScheduledAt = params.reviewScheduledAt ?? null;
        if (params.missingEvidenceNotes) {
          state.missingEvidenceNotes = [...params.missingEvidenceNotes];
        }
        if (state.cycle.status === 'open') {
          state.cycle.status = 'investigating';
        }
        break;
      case 'remediation_plan_approved':
        state.remediationPlanApprovedAt = now;
        break;
      case 'execution_receipt_recorded':
        state.executionReceiptId = params.executionReceiptId ?? 'exec_rcpt_manual';
        state.executionReceiptRecordedAt = now;
        break;
      case 'recovery_verified':
        state.cycle.recoveryVerifiedAt = now;
        break;
    }

    state.timeline.push({
      stage: params.stage,
      actorId: params.actorId,
      deviceKind: params.deviceKind,
      note: params.note,
      evidenceRef: params.evidenceRef ?? params.executionReceiptId ?? null,
      occurredAt: now,
    });
    state.version += 1;
    this.bumpTenantVersion(params.tenantId);

    return structuredClone(state);
  }

  attemptCloseOrResolveConflict(
    tenantId: string,
    incidentCycleId: string,
    input: Omit<ResolveIncidentClosureConflictInput, 'cycle' | 'subsystem'>,
  ): {
    resolution: ResolveIncidentClosureConflictResult;
    state: IncidentLifecycleState;
    linkedNewState: IncidentLifecycleState | null;
  } {
    const existing = this.cyclesById.get(incidentCycleId);
    if (!existing || existing.cycle.tenantId !== tenantId) {
      throw new IncidentDomainError(
        'INCIDENT_NOT_FOUND',
        `Incident cycle "${incidentCycleId}" not found`,
        404,
      );
    }

    // If cycle is already closed_verified and a new recurrence arrives, handle recurrence directly
    if (
      existing.cycle.status === 'closed_verified' &&
      input.competingFailure &&
      existing.cycle.closedAt &&
      Date.parse(input.competingFailure.committedAt) >
        Date.parse(existing.cycle.closedAt)
    ) {
      const syntheticReopenCheck = resolveIncidentClosureConflict({
        ...input,
        cycle: {
          ...existing.cycle,
          status: 'investigating',
          closedAt: null,
        },
        subsystem: existing.subsystem,
        closeRequestedAt: existing.cycle.closedAt,
      });

      if (syntheticReopenCheck.outcome === 'opened_linked_recurrence_cycle') {
        const linkedNewState: IncidentLifecycleState = {
          cycle: structuredClone(syntheticReopenCheck.linkedNewCycle),
          subsystem: existing.subsystem,
          version: 1,
          acknowledgedAt: null,
          acknowledgedByActorId: null,
          assigneeActorId: null,
          reviewScheduledAt: null,
          missingEvidenceNotes: [],
          remediationPlanApprovedAt: null,
          executionReceiptId: null,
          executionReceiptRecordedAt: null,
          remediationExecutedByAckOrPlan: false,
          timeline: [
            {
              stage: 'recurrence_opened_linked_cycle',
              actorId: input.actorId,
              deviceKind: 'system_ingest',
              note: `复发告警触发新关联周期（关联旧结案周期 ${existing.cycle.incidentCycleId}）`,
              evidenceRef: input.competingFailure.alertId,
              occurredAt: input.competingFailure.committedAt,
            },
          ],
        };
        this.cyclesById.set(
          linkedNewState.cycle.incidentCycleId,
          linkedNewState,
        );
        this.bumpTenantVersion(tenantId);
        return {
          resolution: syntheticReopenCheck,
          state: structuredClone(existing),
          linkedNewState: structuredClone(linkedNewState),
        };
      }
    }

    const resolution = resolveIncidentClosureConflict({
      ...input,
      cycle: existing.cycle,
      subsystem: existing.subsystem,
      executionReceiptId:
        input.executionReceiptId !== undefined
          ? input.executionReceiptId
          : existing.executionReceiptId,
    });

    existing.cycle = structuredClone(resolution.cycle);
    existing.version += 1;
    existing.timeline.push({
      stage:
        resolution.outcome === 'rejected_close_blocked'
          ? 'closure_blocked_by_new_failure'
          : 'closed_verified',
      actorId: input.actorId,
      deviceKind: 'mac_web',
      note: resolution.message,
      evidenceRef: input.executionReceiptId ?? null,
      occurredAt: input.closeRequestedAt,
    });

    let linkedNewState: IncidentLifecycleState | null = null;
    if (resolution.outcome === 'opened_linked_recurrence_cycle') {
      linkedNewState = {
        cycle: structuredClone(resolution.linkedNewCycle),
        subsystem: existing.subsystem,
        version: 1,
        acknowledgedAt: null,
        acknowledgedByActorId: null,
        assigneeActorId: null,
        reviewScheduledAt: null,
        missingEvidenceNotes: [],
        remediationPlanApprovedAt: null,
        executionReceiptId: null,
        executionReceiptRecordedAt: null,
        remediationExecutedByAckOrPlan: false,
        timeline: [
          {
            stage: 'recurrence_opened_linked_cycle',
            actorId: input.actorId,
            deviceKind: 'system_ingest',
            note: `结案后复发，已另开新关联周期（linkedPriorCycleId=${resolution.linkedPriorCycleId}）`,
            evidenceRef: input.competingFailure?.alertId ?? null,
            occurredAt: resolution.linkedNewCycle.openedAt,
          },
        ],
      };
      this.cyclesById.set(linkedNewState.cycle.incidentCycleId, linkedNewState);
    }

    this.bumpTenantVersion(tenantId);
    return {
      resolution,
      state: structuredClone(existing),
      linkedNewState: linkedNewState ? structuredClone(linkedNewState) : null,
    };
  }
}

const globalForIncidents = globalThis as unknown as {
  __opcorbitIncidentService?: IncidentService;
};

export function getIncidentService(): IncidentService {
  if (!globalForIncidents.__opcorbitIncidentService) {
    globalForIncidents.__opcorbitIncidentService = new IncidentService();
  }
  return globalForIncidents.__opcorbitIncidentService;
}

export function resetIncidentService(): IncidentService {
  globalForIncidents.__opcorbitIncidentService = new IncidentService();
  return globalForIncidents.__opcorbitIncidentService;
}
