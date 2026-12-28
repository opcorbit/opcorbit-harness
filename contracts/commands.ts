import { z } from 'zod';
import {
  ActorIdSchema,
  ActorRoleSchema,
  EpochSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from './identity';

export const BusinessCommandEnvelopeSchema = z.object({
  idempotencyKey: z.string().min(8).max(128),
  operationId: z.string().min(8).max(128),
  ifMatchVersion: z.number().int().nonnegative(),
  paramsHash: Sha256HexSchema,
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  actorId: ActorIdSchema,
  intent: z.string().min(3).max(128),
  scope: z.string().min(3).max(128),
  submittedAt: IsoTimestampSchema,
});

export const WorkNodeKindSchema = z.enum([
  'plan_split',
  'branch_execution',
  'merge_synthesis',
  'blind_review',
]);

export const WorkNodeSchema = z.object({
  nodeId: z.string().min(3).max(64),
  kind: WorkNodeKindSchema,
  title: z.string().min(1).max(160),
  dependsOnNodeIds: z.array(z.string().min(3).max(64)),
  requiredForClosure: z.boolean(),
  budgetCapCents: z.number().int().nonnegative(),
  status: z.enum([
    'not_dispatched',
    'queued',
    'running',
    'waiting_human',
    'waiting_dependency',
    'completed',
    'failed',
    'pending_remote_unknown',
    'manual_closed',
    'invalidated',
  ]),
  executionId: z.string().min(6).max(128).nullable(),
});

/**
 * S1 Single-Active Work Graph:
 * - Single layer, max 8 execution nodes, recursion forbidden
 * - Global 1 active execution slot (S2 dual-slot isolated out of mainnet)
 * - Strictly acyclic DAG validated deterministically
 */
export const WorkGraphSchema = z
  .object({
    workItemId: z.string().min(4).max(64),
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    workRev: z.number().int().positive(),
    planRev: z.number().int().positive(),
    graphRev: z.number().int().positive(),
    maxActiveSlots: z.literal(1),
    allowRecursion: z.literal(false),
    nodes: z.array(WorkNodeSchema).min(1).max(8),
    totalBudgetCapCents: z.number().int().nonnegative(),
  })
  .superRefine((val, ctx) => {
    const ids = new Set<string>();
    for (const node of val.nodes) {
      if (ids.has(node.nodeId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['nodes'],
          message: `Duplicate nodeId in work graph: ${node.nodeId}`,
        });
      }
      ids.add(node.nodeId);
    }

    const adj = new Map<string, string[]>();
    for (const node of val.nodes) {
      for (const dep of node.dependsOnNodeIds) {
        if (!ids.has(dep)) {
          ctx.addIssue({
            code: 'custom',
            path: ['nodes'],
            message: `Node ${node.nodeId} depends on unknown node ${dep}`,
          });
        }
      }
      adj.set(node.nodeId, node.dependsOnNodeIds);
    }

    // Deterministic DFS cycle detection
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const hasCycle = (nodeId: string): boolean => {
      if (visiting.has(nodeId)) return true;
      if (visited.has(nodeId)) return false;
      visiting.add(nodeId);
      for (const dep of adj.get(nodeId) ?? []) {
        if (hasCycle(dep)) return true;
      }
      visiting.delete(nodeId);
      visited.add(nodeId);
      return false;
    };
    for (const node of val.nodes) {
      if (hasCycle(node.nodeId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['nodes'],
          message: 'Work graph must be acyclic (cycle detected)',
        });
        break;
      }
    }
  });

/**
 * Lease / Epoch Fencing with recoveryId external to PG snapshot (US-048, SW12).
 */
export const RunLeaseSchema = z.object({
  leaseId: z.string().min(6).max(128),
  tenantId: TenantIdSchema,
  workItemId: z.string().min(4).max(64),
  nodeId: z.string().min(3).max(64),
  executionId: z.string().min(6).max(128),
  fence: z.number().int().positive(),
  attempt: z.number().int().positive(),
  policyEpoch: EpochSchema,
  controlEpoch: EpochSchema,
  recoveryId: z.string().min(6).max(128),
  workerPid: z.number().int().positive(),
  acquiredAt: IsoTimestampSchema,
  expiresAt: IsoTimestampSchema,
  releasedAt: IsoTimestampSchema.nullable(),
});

export const MeteringReservationStatusSchema = z.enum([
  'reserved',
  'settled',
  'released_unexecuted',
  'pending_remote_unknown',
  'manual_closed',
  'reconciled_after_manual_close',
]);

/**
 * C02 / P0-03 Metering Reservation + Responsible-Person Manual Close terminal state.
 * - manual_closed requires explicit riskAcceptanceNote, unknownCostUpperBoundCents,
 *   authorized responsible actor, auditEventId, and autoReleaseForbidden=true.
 * - Reservation release after manual_closed is permitted ONLY after billing reconciliation.
 */
export const MeteringReservationSchema = z
  .object({
    reservationId: z.string().min(6).max(128),
    accountId: z.string().min(4).max(64),
    tenantId: TenantIdSchema,
    operationId: z.string().min(6).max(128),
    leafOperationId: z.string().min(6).max(128),
    reservedCents: z.number().int().nonnegative(),
    settledCents: z.number().int().nonnegative().nullable(),
    currency: z.enum(['CNY', 'USD']),
    status: MeteringReservationStatusSchema,
    autoReleaseForbidden: z.boolean(),
    excludedFromTicketIssuance: z.boolean(),
    manualClosedByActorId: ActorIdSchema.nullable(),
    manualClosedByRole: ActorRoleSchema.nullable(),
    manualClosedAt: IsoTimestampSchema.nullable(),
    riskAcceptanceNote: z.string().min(10).max(1000).nullable(),
    unknownCostUpperBoundCents: z.number().int().nonnegative().nullable(),
    manualCloseAuditEventId: z.string().min(6).max(128).nullable(),
    reconciledAt: IsoTimestampSchema.nullable(),
    reconciliationRef: z.string().min(4).max(128).nullable(),
    partialUnfreezeEligibleBranchIds: z.array(z.string().min(3).max(64)),
  })
  .superRefine((val, ctx) => {
    if (
      val.status === 'manual_closed' ||
      val.status === 'reconciled_after_manual_close'
    ) {
      if (!val.autoReleaseForbidden) {
        ctx.addIssue({
          code: 'custom',
          path: ['autoReleaseForbidden'],
          message: 'manual_closed reservations MUST forbid automatic release',
        });
      }
      if (!val.excludedFromTicketIssuance) {
        ctx.addIssue({
          code: 'custom',
          path: ['excludedFromTicketIssuance'],
          message:
            'manual_closed operationId MUST be permanently excluded from ticket issuance',
        });
      }
      if (
        !val.manualClosedByActorId ||
        !val.manualClosedAt ||
        !val.riskAcceptanceNote ||
        val.unknownCostUpperBoundCents === null ||
        !val.manualCloseAuditEventId
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['status'],
          message:
            'manual_closed requires actor, timestamp, riskAcceptanceNote, unknownCostUpperBoundCents, and auditEventId',
        });
      }
      if (
        val.manualClosedByRole !== 'sme_owner' &&
        val.manualClosedByRole !== 'opportunity_approver'
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['manualClosedByRole'],
          message:
            'Only an authorized responsible person (sme_owner / opportunity_approver) may execute manual_closed',
        });
      }
    }
    if (
      val.status === 'reconciled_after_manual_close' &&
      (!val.reconciledAt || !val.reconciliationRef)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['reconciliationRef'],
        message:
          'Release after manual_closed requires explicit provider billing reconciliation reference',
      });
    }
    if (val.status === 'manual_closed' && val.reconciledAt !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['reconciledAt'],
        message:
          'Unreconciled manual_closed must not mark reconciledAt before reconciliation transition',
      });
    }
  });

export type BusinessCommandEnvelope = z.infer<
  typeof BusinessCommandEnvelopeSchema
>;
export type WorkNode = z.infer<typeof WorkNodeSchema>;
export type WorkGraph = z.infer<typeof WorkGraphSchema>;
export type RunLease = z.infer<typeof RunLeaseSchema>;
export type MeteringReservation = z.infer<typeof MeteringReservationSchema>;
