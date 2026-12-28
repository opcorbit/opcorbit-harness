import { z } from 'zod';
import {
  ActorIdSchema,
  EpochSchema,
  IsoTimestampSchema,
  TenantIdSchema,
} from '@contracts/identity';
import {
  IncidentAlertEventSchema,
  IncidentCycleIdSchema,
  IncidentCycleSchema,
} from '@contracts/daily-incidents';

export class IncidentDomainError extends Error {
  readonly code: string;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;

  constructor(
    code: string,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422 = 422,
  ) {
    super(message);
    this.name = 'IncidentDomainError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export const SyntheticIncidentAlertInputSchema = IncidentAlertEventSchema.extend({
  tenantId: TenantIdSchema,
  eventKind: z.enum(['alert', 'escalation', 'recovery']).default('alert'),
  trustedEventId: z.string().min(4).max(128).nullable().default('evt_trusted'),
  escalateToRole: z
    .enum(['sme_owner', 'opportunity_approver'])
    .nullable()
    .default(null),
  silentWindowActive: z.boolean().default(false),
  handledDuringSilentWindow: z.boolean().default(false),
  impactScope: z.string().min(1).max(200).default('synthetic_sandbox_node'),
  diagnosticExcerpt: z.string().min(1).max(400).optional(),
});

export const DedupAndClusterInputSchema = z.object({
  syntheticOnly: z.literal(true).default(true),
  autoRemediationEnabled: z.literal(false).default(false),
  alerts: z.array(SyntheticIncidentAlertInputSchema).min(1),
  existingCycles: z.array(IncidentCycleSchema).default([]),
});

export type SyntheticIncidentAlertInput = z.input<
  typeof SyntheticIncidentAlertInputSchema
>;
export type DedupAndClusterInput = z.input<typeof DedupAndClusterInputSchema>;

export interface ReadOnlyDiagnosticEvidence {
  evidenceId: string;
  alertId: string;
  subsystem: z.infer<typeof IncidentAlertEventSchema>['subsystem'];
  observedAt: string;
  excerpt: string;
  readOnly: true;
}

export interface IncidentNotificationEntry {
  notificationId: string;
  cycleKey: string;
  kind: 'initial_alert' | 'escalation' | 'recovery_update';
  suppressedByDedup: boolean;
  suppressedBySilentWindow: boolean;
  mobileOnlineDelta: 0 | 1;
  summary: string;
  emittedAt: string;
}

export interface ClusteredIncidentCard {
  cycle: z.infer<typeof IncidentCycleSchema>;
  subsystem: z.infer<typeof IncidentAlertEventSchema>['subsystem'];
  highestSeverity: z.infer<typeof IncidentAlertEventSchema>['severity'];
  firstObservedAt: string;
  latestObservedAt: string;
  impactScope: string;
  foldedDuplicateCount: number;
  escalationCount: number;
  recoveryObserved: boolean;
  pendingHumanVerification: boolean;
  staleLateAlertsIgnored: string[];
  diagnosticsEvidence: ReadOnlyDiagnosticEvidence[];
  autoRemediationExecuted: false;
  externalTriggersFired: 0;
}

export interface PendingVerificationUntrustedAlert {
  alertId: string;
  tenantId: string;
  fingerprint: string;
  summary: string;
  reason: string;
  observedAt: string;
}

export interface DedupAndClusterResult {
  totalInputAlerts: number;
  dedupedClusterCount: number;
  clusters: ClusteredIncidentCard[];
  pendingVerificationAlerts: PendingVerificationUntrustedAlert[];
  notifications: IncidentNotificationEntry[];
  mobileOnlineNotificationDelta: number;
  diagnosticsReadOnly: true;
  autoRemediationExecuted: false;
  externalTriggersFired: 0;
}

/* ==========================================================================
 * US-152: Lifecycle Timeline & Closure/Recurrence Conflict Resolution
 * ========================================================================== */

export interface IncidentTimelineEntry {
  stage:
    | 'acknowledged'
    | 'claimed'
    | 'remediation_plan_approved'
    | 'execution_receipt_recorded'
    | 'recovery_verified'
    | 'closure_blocked_by_new_failure'
    | 'closed_verified'
    | 'recurrence_opened_linked_cycle';
  actorId: string;
  deviceKind: 'iphone_safari' | 'mac_web' | 'desktop_tauri' | 'mobile_rn' | 'system_ingest';
  note: string;
  evidenceRef: string | null;
  occurredAt: string;
}

export interface IncidentLifecycleState {
  cycle: z.infer<typeof IncidentCycleSchema>;
  subsystem: z.infer<typeof IncidentAlertEventSchema>['subsystem'];
  version: number;
  acknowledgedAt: string | null;
  acknowledgedByActorId: string | null;
  assigneeActorId: string | null;
  reviewScheduledAt: string | null;
  missingEvidenceNotes: string[];
  remediationPlanApprovedAt: string | null;
  executionReceiptId: string | null;
  executionReceiptRecordedAt: string | null;
  remediationExecutedByAckOrPlan: false;
  timeline: IncidentTimelineEntry[];
}

export const ResolveIncidentClosureConflictInputSchema = z.object({
  cycle: IncidentCycleSchema,
  subsystem: IncidentAlertEventSchema.shape.subsystem.default('pg_pool'),
  actorId: ActorIdSchema,
  actorRole: z
    .enum(['sme_owner', 'opportunity_approver', 'operator', 'auditor_readonly'])
    .default('sme_owner'),
  actorRevoked: z.boolean().default(false),
  decisionControlEpoch: EpochSchema.default(1),
  currentControlEpoch: EpochSchema.default(1),
  expectedLatestFailureAt: IsoTimestampSchema,
  recoveryCheckPassedAt: IsoTimestampSchema,
  recoveryVerified: z.boolean().default(true),
  executionReceiptId: z.string().min(4).max(128).nullable().default('exec_rcpt_verified_01'),
  closeRequestedAt: IsoTimestampSchema,
  /**
   * Optional competing failure / recurrence event with its commit timestamp:
   * - If `competingFailure.committedAt <= closeRequestedAt` (new failure commits BEFORE close),
   *   the stale close command is REJECTED with 409 NEW_FAILURE_BLOCKS_CLOSE.
   * - If `competingFailure.committedAt > closeRequestedAt` (close commits BEFORE recurrence),
   *   close succeeds on the original cycle AND recurrence opens a NEW linked cycle
   *   with `linkedPriorCycleId = priorClosedCycle.incidentCycleId`.
   */
  competingFailure: z
    .object({
      alertId: z.string().min(4).max(128),
      summary: z.string().min(1).max(500),
      observedAt: IsoTimestampSchema,
      committedAt: IsoTimestampSchema,
    })
    .nullable()
    .default(null),
  syntheticOnly: z.literal(true).default(true),
});

export type ResolveIncidentClosureConflictInput = z.input<
  typeof ResolveIncidentClosureConflictInputSchema
>;

export type ResolveIncidentClosureConflictResult =
  | {
      outcome: 'rejected_close_blocked';
      httpStatus: 409;
      errorCode: 'NEW_FAILURE_BLOCKS_CLOSE';
      message: string;
      closeAccepted: false;
      cycle: z.infer<typeof IncidentCycleSchema>;
      linkedPriorCycleId: null;
      linkedNewCycle: null;
    }
  | {
      outcome: 'closed_verified';
      httpStatus: 200;
      errorCode: null;
      message: string;
      closeAccepted: true;
      cycle: z.infer<typeof IncidentCycleSchema>;
      linkedPriorCycleId: null;
      linkedNewCycle: null;
    }
  | {
      outcome: 'opened_linked_recurrence_cycle';
      httpStatus: 201;
      errorCode: null;
      message: string;
      closeAccepted: true;
      cycle: z.infer<typeof IncidentCycleSchema>;
      priorClosedCycle: z.infer<typeof IncidentCycleSchema>;
      linkedPriorCycleId: z.infer<typeof IncidentCycleIdSchema>;
      linkedNewCycle: z.infer<typeof IncidentCycleSchema>;
    };
