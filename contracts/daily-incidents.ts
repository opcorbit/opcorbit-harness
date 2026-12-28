import { z } from 'zod';
import {
  ActorIdSchema,
  EpochSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  TenantIdSchema,
} from './identity';

/**
 * Wave 2 Synthetic Daily Checks & Incident Deduplication / Lifecycle Contracts:
 * Covers US-140..142 (manual-only morning/evening checks) and US-150..152 (13->2 dedup,
 * read-only diagnostics, recovery closure conflict, recurrence opens linked cycle).
 */

export const DailyBriefIdSchema = z
  .string()
  .min(6)
  .max(128)
  .regex(/^brf_[a-z0-9_-]+$/);

export const IncidentCycleIdSchema = z
  .string()
  .min(6)
  .max(128)
  .regex(/^inc_[a-z0-9_-]+$/);

export const DailyCheckPeriodSchema = z.enum(['morning', 'evening']);

export const DailyBriefItemSchema = z.object({
  itemKey: z.string().min(2).max(128),
  category: z.enum([
    'pending_approval',
    'evidence_gap',
    'metering_unknown',
    'incident_watch',
    'sandbox_health',
  ]),
  severity: z.enum(['info', 'warn', 'critical']),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(1000),
  deepLinkHref: z.string().startsWith('/'),
});

/**
 * US-140..142: Strictly manual-triggered morning/evening daily brief snapshot.
 * Zero autonomous background dispatch / zero unapproved side effects.
 */
export const DailyBriefSnapshotSchema = z.object({
  briefId: DailyBriefIdSchema,
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  period: DailyCheckPeriodSchema,
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  triggeredByActorId: ActorIdSchema,
  manualOnly: z.literal(true),
  autoScheduleEnabled: z.literal(false),
  autoDispatchEnabled: z.literal(false),
  readOnlyCheck: z.literal(true),
  policyEpoch: EpochSchema,
  controlEpoch: EpochSchema,
  items: z.array(DailyBriefItemSchema),
  generatedAt: IsoTimestampSchema,
});

export const IncidentStatusSchema = z.enum([
  'open',
  'investigating',
  'escalated',
  'closure_blocked_by_new_failure',
  'closed_verified',
]);

export const IncidentAlertEventSchema = z.object({
  alertId: z.string().min(4).max(128),
  fingerprint: z.string().min(4).max(128),
  subsystem: z.enum([
    'pg_pool',
    'control_plane',
    'sandbox_worker',
    'byok_egress',
    'n1x_vllm',
    'sse_stream',
  ]),
  severity: z.enum(['warn', 'high', 'critical']),
  summary: z.string().min(1).max(500),
  observedAt: IsoTimestampSchema,
});

/**
 * US-150..152: Incident cycle with deterministic dedup/merge (e.g. 13 raw alerts -> 2 cycles),
 * read-only diagnostics, new-failure closure conflict guard, and recurrence linking.
 */
export const IncidentCycleSchema = z
  .object({
    incidentCycleId: IncidentCycleIdSchema,
    tenantId: TenantIdSchema,
    cycleKey: z.string().min(4).max(160),
    fingerprint: z.string().min(4).max(128),
    cycleNumber: z.number().int().positive(),
    previousClosedCycleId: IncidentCycleIdSchema.nullable(),
    status: IncidentStatusSchema,
    mergedAlertCount: z.number().int().positive(),
    sourceAlertIds: z.array(z.string().min(4).max(128)).min(1),
    diagnosticsReadOnly: z.literal(true),
    escalatedToRole: z.enum(['sme_owner', 'opportunity_approver']).nullable(),
    latestFailureAt: IsoTimestampSchema,
    recoveryVerifiedAt: IsoTimestampSchema.nullable(),
    closedAt: IsoTimestampSchema.nullable(),
    openedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.cycleNumber > 1 && !val.previousClosedCycleId) {
      ctx.addIssue({
        code: 'custom',
        path: ['previousClosedCycleId'],
        message:
          'Recurrence cycle (cycleNumber > 1) MUST link to previousClosedCycleId instead of reopening mutated history',
      });
    }
    if (val.status === 'closed_verified') {
      if (!val.recoveryVerifiedAt || !val.closedAt) {
        ctx.addIssue({
          code: 'custom',
          path: ['closedAt'],
          message:
            'closed_verified incident requires both recoveryVerifiedAt and closedAt',
        });
      } else if (
        Date.parse(val.latestFailureAt) > Date.parse(val.recoveryVerifiedAt)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['status'],
          message:
            'Cannot close incident cycle: a newer failure arrived after recoveryVerifiedAt (US-152 conflict)',
        });
      }
    }
  });

export const IncidentCloseAttemptSchema = z
  .object({
    incidentCycleId: IncidentCycleIdSchema,
    actorId: ActorIdSchema,
    expectedLatestFailureAt: IsoTimestampSchema,
    actualLatestFailureAt: IsoTimestampSchema,
    recoveryCheckPassedAt: IsoTimestampSchema,
    diagnosticsReadOnly: z.literal(true),
  })
  .superRefine((val, ctx) => {
    if (
      Date.parse(val.actualLatestFailureAt) >
      Date.parse(val.recoveryCheckPassedAt)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['actualLatestFailureAt'],
        message:
          'New failure observed after recovery check; old incident close MUST be blocked',
      });
    }
  });

export type DailyBriefSnapshot = z.infer<typeof DailyBriefSnapshotSchema>;
export type IncidentAlertEvent = z.infer<typeof IncidentAlertEventSchema>;
export type IncidentCycle = z.infer<typeof IncidentCycleSchema>;
export type IncidentCloseAttempt = z.infer<typeof IncidentCloseAttemptSchema>;
