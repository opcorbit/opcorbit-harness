import crypto from 'node:crypto';
import {
  RunLeaseSchema,
  type RunLease,
} from '@contracts/index';
import * as schema from '@db/schema/index';
import { and, desc, eq, isNull, lte, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool, PoolClient } from 'pg';
import {
  ControlRevocationError,
  DEFAULT_MAX_HEARTBEAT_AGE_MS,
  assertNotRevokedSync,
  type ControlEpochMemoryView,
} from '../control-plane/epoch-memory';

export type DispatchTransactionDb = NodePgDatabase<typeof schema>;

export type LeaseFenceRejectionReason =
  | 'LEASE_NOT_FOUND'
  | 'LEASE_ALREADY_RELEASED'
  | 'STALE_LEASE_FENCE'
  | 'PRE_RECOVERY_EPOCH_REJECTED'
  | 'LEASE_EXPIRED'
  | 'POLICY_EPOCH_MISMATCH'
  | 'CONTROL_EPOCH_REVOKED';

export class SingleActiveSlotBusyError extends Error {
  readonly status = 409 as const;
  readonly code = 'CONFLICT_PARAMS_OR_INVALIDATED' as const;
  readonly tenantId: string;
  readonly activeLeaseId: string;
  readonly activeExecutionId: string;

  constructor(details: {
    tenantId: string;
    activeLeaseId: string;
    activeExecutionId: string;
  }) {
    super(
      `S1 single-active slot for tenant "${details.tenantId}" is already held by lease "${details.activeLeaseId}" (executionId=${details.activeExecutionId})`,
    );
    this.name = 'SingleActiveSlotBusyError';
    this.tenantId = details.tenantId;
    this.activeLeaseId = details.activeLeaseId;
    this.activeExecutionId = details.activeExecutionId;
  }
}

export class PhysicalStopRequiredError extends Error {
  readonly status = 409 as const;
  readonly code = 'CONFLICT_PARAMS_OR_INVALIDATED' as const;
  readonly leaseId: string;
  readonly executionId: string;

  constructor(details: {
    leaseId: string;
    executionId: string;
    reason?: string;
  }) {
    super(
      details.reason ??
        `Physical stop confirmation or responsible-person manual_closed is required before releasing or reassigning lease "${details.leaseId}" (executionId=${details.executionId})`,
    );
    this.name = 'PhysicalStopRequiredError';
    this.leaseId = details.leaseId;
    this.executionId = details.executionId;
  }
}

export class StaleLeaseFenceError extends Error {
  readonly status = 409 as const;
  readonly code = 'CONFLICT_PARAMS_OR_INVALIDATED' as const;
  readonly reason: LeaseFenceRejectionReason;
  readonly leaseId: string;

  constructor(
    reason: LeaseFenceRejectionReason,
    leaseId: string,
    message: string,
  ) {
    super(message);
    this.name = 'StaleLeaseFenceError';
    this.reason = reason;
    this.leaseId = leaseId;
  }
}

export interface PhysicalStopProof {
  confirmedBy: string;
  stoppedAt: string;
  signalOrExitCode: string;
}

export interface ManualCloseGateProof {
  actorId: string;
  actorRole: 'sme_owner' | 'opportunity_approver';
  riskAcceptanceNote: string;
  unknownCostUpperBoundCents: number;
  auditEventId: string;
  closedAt: string;
}

export interface ClaimLeaseInput {
  tenantId: string;
  workGraphId: string;
  workNodeId: string;
  executionId: string;
  recoveryId: string;
  policyEpoch: number;
  controlEpoch: number;
  workerPid: number;
  ttlMs?: number;
  leaseId?: string;
  now?: Date;
  controlMemory?: ControlEpochMemoryView;
  partitionKey?: string;
  maxHeartbeatAgeMs?: number;
}

export interface HeartbeatLeaseInput {
  leaseId: string;
  tenantId: string;
  fence: number;
  recoveryId: string;
  activeRecoveryId: string;
  currentPolicyEpoch: number;
  ttlMs?: number;
  now?: Date;
  controlMemory?: ControlEpochMemoryView;
  partitionKey?: string;
  maxHeartbeatAgeMs?: number;
}

export interface ReleaseLeaseInput {
  leaseId: string;
  tenantId: string;
  fence: number;
  recoveryId: string;
  /**
   * Physical-stop gate: MUST be true (or previously confirmed via confirmPhysicalStop)
   * unless a valid responsible-person `manualClosedProof` is provided.
   */
  physicalStopped: boolean;
  manualClosedProof?: ManualCloseGateProof;
  finalNodeStatus?: 'completed' | 'failed' | 'invalidated';
  now?: Date;
}

export interface ReconcileOrphansInput {
  tenantId: string;
  now?: Date;
  /**
   * Optional runtime probe checking whether an expired lease's worker/remote
   * process is physically confirmed stopped. Defaults strictly to false (fail-closed).
   */
  probePhysicalStop?: (lease: RunLease) => Promise<boolean>;
}

export interface ReconcileOrphansResult {
  releasedOrphans: RunLease[];
  fencedPendingPhysicalStop: RunLease[];
}

export interface LeaseFenceContext {
  leaseId: string;
  tenantId: string;
  workNodeId: string;
  executionId: string;
  fence: number;
  recoveryId: string;
  activeRecoveryId: string;
  policyEpoch: number;
  currentPolicyEpoch: number;
  controlEpoch: number;
  now?: Date;
  controlMemory?: ControlEpochMemoryView;
  partitionKey?: string;
  maxHeartbeatAgeMs?: number;
}

export interface FencedWritebackInput<TResult> extends LeaseFenceContext {
  writeback: (
    tx: DispatchTransactionDb,
    client: PoolClient,
    lease: RunLease,
  ) => Promise<TResult>;
}

function toRunLeaseContract(
  row: typeof schema.runLeases.$inferSelect,
): RunLease {
  return RunLeaseSchema.parse({
    leaseId: row.id,
    tenantId: row.tenantId,
    workItemId: row.workGraphId,
    nodeId: row.workNodeId,
    executionId: row.executionId,
    fence: row.fence,
    attempt: row.attempt,
    policyEpoch: row.policyEpoch,
    controlEpoch: row.controlEpoch,
    recoveryId: row.recoveryId,
    workerPid: row.workerPid,
    acquiredAt: row.acquiredAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    releasedAt: row.releasedAt ? row.releasedAt.toISOString() : null,
  });
}

function validateManualClosedProof(
  proof: ManualCloseGateProof | undefined,
): boolean {
  if (!proof) return false;
  if (
    proof.actorRole !== 'sme_owner' &&
    proof.actorRole !== 'opportunity_approver'
  ) {
    return false;
  }
  if (proof.riskAcceptanceNote.trim().length < 10) {
    return false;
  }
  if (
    !Number.isInteger(proof.unknownCostUpperBoundCents) ||
    proof.unknownCostUpperBoundCents < 0
  ) {
    return false;
  }
  if (proof.auditEventId.trim().length < 6) {
    return false;
  }
  return true;
}

async function acquireTenantSlotLock(
  client: PoolClient,
  tenantId: string,
): Promise<void> {
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext($1))`,
    [`opcorbit:s1_slot:${tenantId}`],
  );
}

/**
 * Role B2 Single-Active Lease & Epoch Fencing Scheduler:
 * - Enforces S1 single-active slot per tenant via transactional advisory lock
 * - Enforces monotonic `fence` (leaseEpoch) & external `recoveryId` fencing (#07)
 * - Enforces physical-stop gate: a slot CANNOT be released or reassigned while
 *   `physicalStopped === false` unless explicitly closed via responsible-person
 *   `manual_closed` (C02)
 */
export class SingleActiveLeaseScheduler {
  private readonly pool: Pool;
  private readonly physicalStopLedger = new Map<string, PhysicalStopProof>();

  constructor(pool: Pool) {
    this.pool = pool;
  }

  confirmPhysicalStop(leaseId: string, proof: PhysicalStopProof): void {
    this.physicalStopLedger.set(leaseId, proof);
  }

  isPhysicalStopped(leaseId: string): boolean {
    return this.physicalStopLedger.has(leaseId);
  }

  getPhysicalStopProof(leaseId: string): PhysicalStopProof | null {
    return this.physicalStopLedger.get(leaseId) ?? null;
  }

  /**
   * Claims the S1 single-active execution slot for a work node.
   * Rejects if another active lease holds the slot OR if an expired lease is
   * still pending physical-stop confirmation (`physicalStopped === false`).
   */
  async claimLease(input: ClaimLeaseInput): Promise<RunLease> {
    const now = input.now ?? new Date();
    const ttlMs = input.ttlMs ?? 30_000;
    const partitionKey = input.partitionKey ?? `${input.tenantId}:*`;

    if (input.controlMemory) {
      assertNotRevokedSync(
        input.controlMemory,
        partitionKey,
        input.controlEpoch,
        input.maxHeartbeatAgeMs ?? DEFAULT_MAX_HEARTBEAT_AGE_MS,
        now.getTime(),
      );
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await acquireTenantSlotLock(client, input.tenantId);
      const tx = drizzle(client, { schema });

      const graphs = await tx
        .select()
        .from(schema.workGraphs)
        .where(
          and(
            eq(schema.workGraphs.id, input.workGraphId),
            eq(schema.workGraphs.tenantId, input.tenantId),
          ),
        )
        .limit(1);

      const graph = graphs[0];
      if (!graph) {
        throw new Error(
          `Work graph "${input.workGraphId}" not found for tenant "${input.tenantId}"`,
        );
      }
      if (graph.maxActiveSlots !== 1) {
        throw new Error(
          `S1 single-active slot invariant violated: maxActiveSlots=${graph.maxActiveSlots}`,
        );
      }

      // Check for ANY unreleased lease holding the tenant's S1 slot
      const activeLeases = await tx
        .select()
        .from(schema.runLeases)
        .where(
          and(
            eq(schema.runLeases.tenantId, input.tenantId),
            isNull(schema.runLeases.releasedAt),
          ),
        );

      for (const existing of activeLeases) {
        const isExpired = existing.expiresAt.getTime() <= now.getTime();
        const nodeRows = await tx
          .select({ status: schema.workNodes.status })
          .from(schema.workNodes)
          .where(eq(schema.workNodes.id, existing.workNodeId))
          .limit(1);
        const isManualClosed = nodeRows[0]?.status === 'manual_closed';
        const stopped = this.isPhysicalStopped(existing.id) || isManualClosed;

        if (!isExpired && !isManualClosed) {
          throw new SingleActiveSlotBusyError({
            tenantId: input.tenantId,
            activeLeaseId: existing.id,
            activeExecutionId: existing.executionId,
          });
        }

        // Expired lease still unreleased: enforce physical-stop gate!
        if (!stopped) {
          throw new PhysicalStopRequiredError({
            leaseId: existing.id,
            executionId: existing.executionId,
            reason: `Cannot reassign S1 slot: expired lease "${existing.id}" is still pending physical-stop confirmation or manual_closed`,
          });
        }

        // Physically stopped orphan can be cleanly finalized before claiming
        await tx
          .update(schema.runLeases)
          .set({ releasedAt: now })
          .where(eq(schema.runLeases.id, existing.id));
      }

      // Compute strictly monotonic fence and attempt for this workNode
      const prevRows = await tx
        .select({
          maxFence: sql<string>`COALESCE(MAX(${schema.runLeases.fence}), 0)::text`,
          maxAttempt: sql<string>`COALESCE(MAX(${schema.runLeases.attempt}), 0)::text`,
        })
        .from(schema.runLeases)
        .where(eq(schema.runLeases.workNodeId, input.workNodeId));

      const nextFence =
        Number.parseInt(prevRows[0]?.maxFence ?? '0', 10) + 1;
      const nextAttempt =
        Number.parseInt(prevRows[0]?.maxAttempt ?? '0', 10) + 1;

      const leaseId =
        input.leaseId ?? `lease_${crypto.randomBytes(10).toString('hex')}`;
      const expiresAt = new Date(now.getTime() + ttlMs);

      const inserted = await tx
        .insert(schema.runLeases)
        .values({
          id: leaseId,
          tenantId: input.tenantId,
          workGraphId: input.workGraphId,
          workNodeId: input.workNodeId,
          executionId: input.executionId,
          fence: nextFence,
          attempt: nextAttempt,
          policyEpoch: input.policyEpoch,
          controlEpoch: input.controlEpoch,
          recoveryId: input.recoveryId,
          workerPid: input.workerPid,
          acquiredAt: now,
          expiresAt,
          releasedAt: null,
        })
        .returning();

      await tx
        .update(schema.workNodes)
        .set({
          status: 'running',
          executionId: input.executionId,
        })
        .where(
          and(
            eq(schema.workNodes.id, input.workNodeId),
            eq(schema.workNodes.tenantId, input.tenantId),
          ),
        );

      // Re-check revocation fence immediately before COMMIT
      if (input.controlMemory) {
        assertNotRevokedSync(
          input.controlMemory,
          partitionKey,
          input.controlEpoch,
          input.maxHeartbeatAgeMs ?? DEFAULT_MAX_HEARTBEAT_AGE_MS,
          now.getTime(),
        );
      }

      await client.query('COMMIT');
      // Newly claimed lease starts with physicalStopped = false
      this.physicalStopLedger.delete(leaseId);
      return toRunLeaseContract(inserted[0]!);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Extends lease expiry if and only if fence, recoveryId, policyEpoch,
   * expiry, and C01 control epoch are all valid.
   */
  async heartbeatLease(input: HeartbeatLeaseInput): Promise<RunLease> {
    const now = input.now ?? new Date();
    const ttlMs = input.ttlMs ?? 30_000;
    const partitionKey = input.partitionKey ?? `${input.tenantId}:*`;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx = drizzle(client, { schema });

      const rows = await tx
        .select()
        .from(schema.runLeases)
        .where(
          and(
            eq(schema.runLeases.id, input.leaseId),
            eq(schema.runLeases.tenantId, input.tenantId),
          ),
        )
        .for('update');

      const lease = rows[0];
      if (!lease) {
        throw new StaleLeaseFenceError(
          'LEASE_NOT_FOUND',
          input.leaseId,
          `Lease "${input.leaseId}" not found`,
        );
      }
      if (lease.releasedAt !== null) {
        throw new StaleLeaseFenceError(
          'LEASE_ALREADY_RELEASED',
          input.leaseId,
          `Lease "${input.leaseId}" has already been released`,
        );
      }
      if (
        lease.recoveryId !== input.activeRecoveryId ||
        input.recoveryId !== input.activeRecoveryId
      ) {
        throw new StaleLeaseFenceError(
          'PRE_RECOVERY_EPOCH_REJECTED',
          input.leaseId,
          `Lease "${input.leaseId}" belongs to stale recoveryId "${lease.recoveryId}" (active=${input.activeRecoveryId})`,
        );
      }
      if (lease.fence !== input.fence) {
        throw new StaleLeaseFenceError(
          'STALE_LEASE_FENCE',
          input.leaseId,
          `Stale lease fence: presented ${input.fence}, stored ${lease.fence}`,
        );
      }
      if (lease.policyEpoch !== input.currentPolicyEpoch) {
        throw new StaleLeaseFenceError(
          'POLICY_EPOCH_MISMATCH',
          input.leaseId,
          `Lease policyEpoch ${lease.policyEpoch} != current ${input.currentPolicyEpoch}`,
        );
      }
      if (lease.expiresAt.getTime() <= now.getTime()) {
        throw new StaleLeaseFenceError(
          'LEASE_EXPIRED',
          input.leaseId,
          `Lease "${input.leaseId}" expired at ${lease.expiresAt.toISOString()}`,
        );
      }

      if (input.controlMemory) {
        try {
          assertNotRevokedSync(
            input.controlMemory,
            partitionKey,
            lease.controlEpoch,
            input.maxHeartbeatAgeMs ?? DEFAULT_MAX_HEARTBEAT_AGE_MS,
            now.getTime(),
          );
        } catch (err) {
          throw new StaleLeaseFenceError(
            'CONTROL_EPOCH_REVOKED',
            input.leaseId,
            err instanceof Error ? err.message : 'Control epoch revoked',
          );
        }
      }

      const nextExpiresAt = new Date(now.getTime() + ttlMs);
      const updated = await tx
        .update(schema.runLeases)
        .set({ expiresAt: nextExpiresAt })
        .where(eq(schema.runLeases.id, lease.id))
        .returning();

      await client.query('COMMIT');
      return toRunLeaseContract(updated[0]!);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Releases an active lease ONLY when the physical-stop gate is satisfied:
   * - `physicalStopped === true` (or previously confirmed via `confirmPhysicalStop`), OR
   * - valid responsible-person `manualClosedProof` (`sme_owner` / `opportunity_approver`).
   *
   * When `physicalStopped === false` and no valid `manualClosedProof` is given,
   * marks the work node `pending_remote_unknown`, keeps `released_at = NULL`
   * (protecting the S1 slot!), and throws `PhysicalStopRequiredError`.
   */
  async releaseLease(input: ReleaseLeaseInput): Promise<{
    released: true;
    leaseId: string;
    releasedAt: string;
    viaManualClose: boolean;
  }> {
    const now = input.now ?? new Date();
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');
      await acquireTenantSlotLock(client, input.tenantId);
      const tx = drizzle(client, { schema });

      const rows = await tx
        .select()
        .from(schema.runLeases)
        .where(
          and(
            eq(schema.runLeases.id, input.leaseId),
            eq(schema.runLeases.tenantId, input.tenantId),
          ),
        )
        .for('update');

      const lease = rows[0];
      if (!lease) {
        throw new StaleLeaseFenceError(
          'LEASE_NOT_FOUND',
          input.leaseId,
          `Lease "${input.leaseId}" not found`,
        );
      }
      if (lease.releasedAt !== null) {
        throw new StaleLeaseFenceError(
          'LEASE_ALREADY_RELEASED',
          input.leaseId,
          `Lease "${input.leaseId}" already released`,
        );
      }
      if (lease.fence !== input.fence) {
        throw new StaleLeaseFenceError(
          'STALE_LEASE_FENCE',
          input.leaseId,
          `Cannot release lease with stale fence ${input.fence} (expected ${lease.fence})`,
        );
      }
      if (lease.recoveryId !== input.recoveryId) {
        throw new StaleLeaseFenceError(
          'PRE_RECOVERY_EPOCH_REJECTED',
          input.leaseId,
          `Cannot release lease with mismatched recoveryId "${input.recoveryId}"`,
        );
      }

      const stopConfirmed =
        input.physicalStopped === true || this.isPhysicalStopped(lease.id);
      const manualCloseValid = validateManualClosedProof(
        input.manualClosedProof,
      );

      if (!stopConfirmed && !manualCloseValid) {
        // Persist pending_remote_unknown state on the work node while keeping
        // the lease row unreleased so the S1 slot stays strictly fenced!
        await tx
          .update(schema.workNodes)
          .set({ status: 'pending_remote_unknown' })
          .where(eq(schema.workNodes.id, lease.workNodeId));
        await client.query('COMMIT');

        throw new PhysicalStopRequiredError({
          leaseId: lease.id,
          executionId: lease.executionId,
        });
      }

      if (stopConfirmed && !this.isPhysicalStopped(lease.id)) {
        this.confirmPhysicalStop(lease.id, {
          confirmedBy: 'caller_physical_stop_flag',
          stoppedAt: now.toISOString(),
          signalOrExitCode: 'CONFIRMED_STOPPED',
        });
      }

      await tx
        .update(schema.runLeases)
        .set({ releasedAt: now })
        .where(eq(schema.runLeases.id, lease.id));

      const nextNodeStatus = manualCloseValid
        ? 'manual_closed'
        : (input.finalNodeStatus ?? 'completed');

      await tx
        .update(schema.workNodes)
        .set({ status: nextNodeStatus })
        .where(eq(schema.workNodes.id, lease.workNodeId));

      await client.query('COMMIT');

      return {
        released: true,
        leaseId: lease.id,
        releasedAt: now.toISOString(),
        viaManualClose: !stopConfirmed && manualCloseValid,
      };
    } catch (err) {
      if (!(err instanceof PhysicalStopRequiredError)) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Detects expired orphan leases for a tenant.
   * - Releases an orphan ONLY if physical stop is confirmed (or node is `manual_closed`).
   * - Otherwise fences the slot (`released_at` stays NULL) and marks the node
   *   `pending_remote_unknown` so no duplicate execution can steal the slot.
   */
  async reconcileOrphans(
    input: ReconcileOrphansInput,
  ): Promise<ReconcileOrphansResult> {
    const now = input.now ?? new Date();
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');
      await acquireTenantSlotLock(client, input.tenantId);
      const tx = drizzle(client, { schema });

      const expiredRows = await tx
        .select()
        .from(schema.runLeases)
        .where(
          and(
            eq(schema.runLeases.tenantId, input.tenantId),
            isNull(schema.runLeases.releasedAt),
            lte(schema.runLeases.expiresAt, now),
          ),
        );

      const releasedOrphans: RunLease[] = [];
      const fencedPendingPhysicalStop: RunLease[] = [];

      for (const row of expiredRows) {
        const lease = toRunLeaseContract(row);
        const nodeRows = await tx
          .select({ status: schema.workNodes.status })
          .from(schema.workNodes)
          .where(eq(schema.workNodes.id, row.workNodeId))
          .limit(1);
        const nodeStatus = nodeRows[0]?.status ?? 'running';

        let physicalStopped =
          this.isPhysicalStopped(row.id) || nodeStatus === 'manual_closed';
        if (!physicalStopped && input.probePhysicalStop) {
          physicalStopped = await input.probePhysicalStop(lease);
          if (physicalStopped) {
            this.confirmPhysicalStop(row.id, {
              confirmedBy: 'orphan_probe',
              stoppedAt: now.toISOString(),
              signalOrExitCode: 'PROBE_CONFIRMED_STOPPED',
            });
          }
        }

        if (physicalStopped) {
          const updated = await tx
            .update(schema.runLeases)
            .set({ releasedAt: now })
            .where(eq(schema.runLeases.id, row.id))
            .returning();

          if (nodeStatus !== 'manual_closed') {
            await tx
              .update(schema.workNodes)
              .set({ status: 'failed' })
              .where(eq(schema.workNodes.id, row.workNodeId));
          }
          releasedOrphans.push(toRunLeaseContract(updated[0]!));
        } else {
          // Physical stop NOT confirmed -> keep slot fenced!
          await tx
            .update(schema.workNodes)
            .set({ status: 'pending_remote_unknown' })
            .where(eq(schema.workNodes.id, row.workNodeId));
          fencedPendingPhysicalStop.push(lease);
        }
      }

      await client.query('COMMIT');
      return {
        releasedOrphans,
        fencedPendingPhysicalStop,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Validates lease fence & recoveryId inside an active transaction (#07).
   */
  async assertLeaseFenceValidInTx(
    tx: DispatchTransactionDb,
    ctx: LeaseFenceContext,
  ): Promise<RunLease> {
    const now = ctx.now ?? new Date();
    const partitionKey = ctx.partitionKey ?? `${ctx.tenantId}:*`;

    if (ctx.controlMemory) {
      try {
        assertNotRevokedSync(
          ctx.controlMemory,
          partitionKey,
          ctx.controlEpoch,
          ctx.maxHeartbeatAgeMs ?? DEFAULT_MAX_HEARTBEAT_AGE_MS,
          now.getTime(),
        );
      } catch (err) {
        const message =
          err instanceof ControlRevocationError
            ? err.message
            : 'Control epoch revoked';
        throw new StaleLeaseFenceError(
          'CONTROL_EPOCH_REVOKED',
          ctx.leaseId,
          message,
        );
      }
    }

    if (ctx.recoveryId !== ctx.activeRecoveryId) {
      throw new StaleLeaseFenceError(
        'PRE_RECOVERY_EPOCH_REJECTED',
        ctx.leaseId,
        `Rejected writeback from pre-recovery recoveryId "${ctx.recoveryId}" (active="${ctx.activeRecoveryId}")`,
      );
    }

    const rows = await tx
      .select()
      .from(schema.runLeases)
      .where(
        and(
          eq(schema.runLeases.id, ctx.leaseId),
          eq(schema.runLeases.tenantId, ctx.tenantId),
          eq(schema.runLeases.workNodeId, ctx.workNodeId),
        ),
      )
      .for('update');

    const lease = rows[0];
    if (!lease) {
      throw new StaleLeaseFenceError(
        'LEASE_NOT_FOUND',
        ctx.leaseId,
        `Lease "${ctx.leaseId}" does not exist for node "${ctx.workNodeId}"`,
      );
    }

    if (lease.releasedAt !== null) {
      throw new StaleLeaseFenceError(
        'LEASE_ALREADY_RELEASED',
        ctx.leaseId,
        `Rejected writeback on already-released lease "${ctx.leaseId}"`,
      );
    }

    if (lease.executionId !== ctx.executionId) {
      throw new StaleLeaseFenceError(
        'STALE_LEASE_FENCE',
        ctx.leaseId,
        `ExecutionId mismatch for lease "${ctx.leaseId}"`,
      );
    }

    if (lease.recoveryId !== ctx.activeRecoveryId) {
      throw new StaleLeaseFenceError(
        'PRE_RECOVERY_EPOCH_REJECTED',
        ctx.leaseId,
        `Stored lease "${ctx.leaseId}" belongs to pre-recovery epoch "${lease.recoveryId}" (active="${ctx.activeRecoveryId}")`,
      );
    }

    // Check strict monotonic fence against both the lease row and highest node fence
    const latestForNode = await tx
      .select({ fence: schema.runLeases.fence })
      .from(schema.runLeases)
      .where(eq(schema.runLeases.workNodeId, ctx.workNodeId))
      .orderBy(desc(schema.runLeases.fence))
      .limit(1);

    const highestFence = latestForNode[0]?.fence ?? 0;
    if (lease.fence !== ctx.fence || ctx.fence < highestFence) {
      throw new StaleLeaseFenceError(
        'STALE_LEASE_FENCE',
        ctx.leaseId,
        `Rejected stale leaseEpoch/fence writeback: presented=${ctx.fence}, lease=${lease.fence}, highest=${highestFence}`,
      );
    }

    if (
      lease.policyEpoch !== ctx.currentPolicyEpoch ||
      ctx.policyEpoch !== ctx.currentPolicyEpoch
    ) {
      throw new StaleLeaseFenceError(
        'POLICY_EPOCH_MISMATCH',
        ctx.leaseId,
        `Rejected writeback with stale policyEpoch (lease=${lease.policyEpoch}, presented=${ctx.policyEpoch}, current=${ctx.currentPolicyEpoch})`,
      );
    }

    if (lease.expiresAt.getTime() <= now.getTime()) {
      throw new StaleLeaseFenceError(
        'LEASE_EXPIRED',
        ctx.leaseId,
        `Rejected writeback on expired lease "${ctx.leaseId}"`,
      );
    }

    return toRunLeaseContract(lease);
  }

  /**
   * Executes a state writeback ONLY if the lease fence, recoveryId, policyEpoch,
   * expiry, and C01 control epoch all pass inside the same transaction (#07).
   */
  async executeFencedWriteback<TResult>(
    input: FencedWritebackInput<TResult>,
  ): Promise<TResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx = drizzle(client, { schema });
      const lease = await this.assertLeaseFenceValidInTx(tx, input);
      const result = await input.writeback(tx, client, lease);

      // Final pre-commit revocation fence
      if (input.controlMemory) {
        assertNotRevokedSync(
          input.controlMemory,
          input.partitionKey ?? `${input.tenantId}:*`,
          input.controlEpoch,
          input.maxHeartbeatAgeMs ?? DEFAULT_MAX_HEARTBEAT_AGE_MS,
          (input.now ?? new Date()).getTime(),
        );
      }

      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
