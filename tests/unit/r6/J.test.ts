import { eq, getTableColumns } from 'drizzle-orm';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { runLeases, workGraphs, workNodes } from '@db/schema/index';
import {
  PhysicalStopRequiredError,
  SingleActiveLeaseScheduler,
  SingleActiveSlotBusyError,
  StaleLeaseFenceError,
  type LeaseFenceContext,
  type LeaseFenceRejectionReason,
} from '@/dispatch/scheduler';

type LeaseRow = typeof runLeases.$inferSelect;
type GraphRow = typeof workGraphs.$inferSelect;
type NodeRow = Pick<typeof workNodes.$inferSelect, 'status' | 'executionId'>;
type SqlQuery = { text: string; rowMode?: string };
type Stop = 'unknown' | 'confirmed' | 'manual-closed' | 'probe-confirmed';
type Holder = 'current' | 'released' | 'stale-fence' | 'stale-recovery';

const anchorAcquiredIso = '2030-06-15T11:59:30.000Z';
const acquiredAt = new Date(anchorAcquiredIso);
const expiresAt = new Date(acquiredAt.getTime() + 30_000);
const tenantId = 'tenant_r6j';
const graphId = 'graph_r6j';
const nodeId = 'node_r6j';
const replacementId = 'lease_replacement';
const incumbent = {
  id: 'lease_incumbent',
  tenantId,
  workGraphId: graphId,
  workNodeId: nodeId,
  executionId: 'exec_incumbent',
  fence: 1,
  attempt: 1,
  policyEpoch: 2,
  controlEpoch: 1,
  recoveryId: 'recovery_current',
  workerPid: 42,
  acquiredAt,
  expiresAt,
  releasedAt: null,
} satisfies LeaseRow;

const graph = {
  id: graphId,
  tenantId,
  projectId: 'project_r6j',
  workRev: 1,
  planRev: 1,
  graphRev: 1,
  maxActiveSlots: 1,
  allowRecursion: false,
  totalBudgetCapCents: 100,
  status: 'active',
  createdAt: acquiredAt,
  updatedAt: acquiredAt,
} satisfies GraphRow;

const leaseColumns = Object.values(getTableColumns(runLeases));
const leaseFields = leaseColumns.map((column) => `"${column.name}"`).join(', ');
const graphFields = Object.values(getTableColumns(workGraphs))
  .map((column) => `"${column.name}"`)
  .join(', ');
const lockSql = 'SELECT pg_advisory_xact_lock(hashtext($1))';
const leaseById = '"run_leases"."id" = $';
const nodeById = '"work_nodes"."id" = $';
const activeForTenant = '"run_leases"."tenant_id" = $1 and "run_leases"."released_at" is null';
const leaseNodeMatches = '"run_leases"."work_node_id" = $1';

function driverValues(row: GraphRow | LeaseRow): unknown[] {
  return Object.values(row).map((value) => value instanceof Date ? value.toISOString() : value);
}

// Drizzle still compiles queries and maps driver rows. This client handles only
// the statements needed by these paths and rejects unexpected SQL or parameters.
function syntheticTransaction(row: LeaseRow, stop: Stop) {
  const committed: { leases: LeaseRow[]; node: NodeRow } = {
    leases: [row],
    node: {
      status: stop === 'manual-closed' ? 'manual_closed' : 'running',
      executionId: row.executionId,
    },
  };
  let pending: typeof committed | undefined;
  const events: string[] = [];
  const client = {
    async query(query: string | SqlQuery, params: readonly unknown[] = []) {
      if (query === 'BEGIN') {
        expect(pending).toBeUndefined();
        pending = { leases: [...committed.leases], node: { ...committed.node } };
        events.push('BEGIN');
        return { rows: [] };
      }
      if (!pending) throw new Error('Expected an open synthetic transaction');
      const { leases, node } = pending;

      if (query === 'COMMIT' || query === 'ROLLBACK') {
        if (query === 'COMMIT') Object.assign(committed, pending);
        pending = undefined;
        events.push(query);
        return { rows: [] };
      }
      if (query === lockSql) {
        expect(params).toEqual([`opcorbit:s1_slot:${tenantId}`]);
        return { rows: [] };
      }
      if (typeof query === 'string') throw new Error(`Unexpected command: ${query}`);

      const { text } = query;
      const selectLease = `select ${leaseFields} from "run_leases" where `;
      const byTenant = '"run_leases"."tenant_id" = $2';
      const byNode = '"run_leases"."work_node_id" = $3';
      const scopedLease = `${selectLease}(${leaseById}1 and ${byTenant}`;
      if (text === `${scopedLease}) for update` || text === `${scopedLease} and ${byNode}) for update`) {
        const [id, tenant, workNode] = params;
        expect(query.rowMode).toBe('array');
        return {
          rows: leases.filter((lease) => lease.id === id && lease.tenantId === tenant &&
            (params.length === 2 || lease.workNodeId === workNode)).map(driverValues),
        };
      }
      if (text === `${selectLease}(${activeForTenant})` ||
          text === `${selectLease}(${activeForTenant} and "run_leases"."expires_at" <= $2)`) {
        const [tenant, deadline] = params;
        const active = leases.filter((lease) => lease.tenantId === tenant && lease.releasedAt === null);
        if (deadline === undefined) return { rows: active.map(driverValues) };
        if (typeof deadline !== 'string') throw new Error('Expected a timestamp parameter');
        return { rows: active.filter((lease) => lease.expiresAt <= new Date(deadline)).map(driverValues) };
      }
      if (text === `select ${graphFields} from "work_graphs" where ("work_graphs"."id" = $1 and "work_graphs"."tenant_id" = $2) limit $3`) {
        expect(params).toEqual([graphId, tenantId, 1]);
        return { rows: [driverValues(graph)] };
      }
      if (text === `select "status" from "work_nodes" where ${nodeById}1 limit $2`) {
        expect(params).toEqual([nodeId, 1]);
        return { rows: [[node.status]] };
      }
      if (text === `select "fence" from "run_leases" where ${leaseNodeMatches} order by "run_leases"."fence" desc limit $2`) {
        expect(params).toEqual([nodeId, 1]);
        return { rows: [[Math.max(...leases.map((lease) => lease.fence))]] };
      }
      if (text === `select COALESCE(MAX("fence"), 0)::text, COALESCE(MAX("attempt"), 0)::text from "run_leases" where ${leaseNodeMatches}`) {
        expect(params).toEqual([nodeId]);
        return { rows: [[
          String(Math.max(...leases.map((lease) => lease.fence))),
          String(Math.max(...leases.map((lease) => lease.attempt))),
        ]] };
      }

      const returningLease = ` returning ${leaseFields}`;
      const updateMatch = /^update "run_leases" set "(expires_at|released_at)" = \$1 where "run_leases"\."id" = \$2( returning .+)?$/.exec(text);
      if (updateMatch && (updateMatch[2] === undefined || updateMatch[2] === returningLease)) {
        const [value, id] = params;
        const index = leases.findIndex((lease) => lease.id === id);
        const original = leases[index];
        if (!original || typeof value !== 'string') throw new Error('Unmatched lease update');
        const key = updateMatch[1] === 'expires_at' ? 'expiresAt' : 'releasedAt';
        const updated = { ...original, [key]: new Date(value) };
        leases[index] = updated;
        events.push(`SET ${key}`);
        return { rows: updateMatch[2] ? [driverValues(updated)] : [] };
      }
      const insertParams = leaseColumns.map((_, index) => `$${index + 1}`).join(', ');
      if (text === `insert into "run_leases" (${leaseFields}) values (${insertParams})${returningLease}`) {
        const [id, tenant, graphKey, nodeKey, execution, fence, attempt, policy, control,
          recovery, pid, start, end, released] = params;
        expect([id, tenant, graphKey, nodeKey, released]).toEqual([replacementId, tenantId, graphId, nodeId, null]);
        if (typeof execution !== 'string' || typeof recovery !== 'string' ||
            typeof fence !== 'number' || typeof attempt !== 'number' ||
            typeof policy !== 'number' || typeof control !== 'number' || typeof pid !== 'number' ||
            typeof start !== 'string' || typeof end !== 'string') {
          throw new Error('Unexpected lease insert parameters');
        }
        const inserted: LeaseRow = {
          ...incumbent, id: replacementId, executionId: execution, fence, attempt,
          policyEpoch: policy, controlEpoch: control, recoveryId: recovery, workerPid: pid,
          acquiredAt: new Date(start), expiresAt: new Date(end), releasedAt: null,
        };
        leases.push(inserted);
        events.push('INSERT lease');
        return { rows: [driverValues(inserted)] };
      }
      const updateStatus = 'update "work_nodes" set "status" = $1';
      if (text === `${updateStatus} where ${nodeById}2`) {
        const [status] = params;
        expect(params[1]).toBe(nodeId);
        if (typeof status !== 'string') throw new Error('Expected node status');
        node.status = status;
        events.push('SET node');
        return { rows: [] };
      }
      if (text === `${updateStatus}, "execution_id" = $2 where (${nodeById}3 and "work_nodes"."tenant_id" = $4)`) {
        const [status, execution] = params;
        expect(params.slice(2)).toEqual([nodeId, tenantId]);
        if (typeof status !== 'string' || typeof execution !== 'string') throw new Error('Expected node update');
        Object.assign(node, { status, executionId: execution });
        events.push('SET node');
        return { rows: [] };
      }
      throw new Error(`Unexpected synthetic query: ${text}`);
    },
    release() {
      expect(pending).toBeUndefined();
      events.push('RELEASE client');
    },
  };

  // The sole driver type adapter. The scheduler gets a fresh in-memory client.
  const scheduler = new SingleActiveLeaseScheduler({ connect: async () => client } as unknown as Pool);
  if (stop === 'confirmed') {
    scheduler.confirmPhysicalStop(row.id, {
      confirmedBy: 'synthetic_worker',
      stoppedAt: row.acquiredAt.toISOString(),
      signalOrExitCode: 'EXIT_0',
    });
  }
  return { scheduler, committed, events };
}

const phases = [
  { offsetMs: -250, expired: false },
  { offsetMs: -1, expired: false },
  { offsetMs: 0, expired: true },
  { offsetMs: 1, expired: true },
] as const;

type Phase = (typeof phases)[number];

const holderRejection: Record<Holder, LeaseFenceRejectionReason | undefined> = {
  current: undefined,
  released: 'LEASE_ALREADY_RELEASED',
  'stale-fence': 'STALE_LEASE_FENCE',
  'stale-recovery': 'PRE_RECOVERY_EPOCH_REJECTED',
};

function scenario(phase: Phase, holder: Holder, fence: number, ttlMs: number) {
  const now = new Date(expiresAt.getTime() + phase.offsetMs);
  const row: LeaseRow = {
    ...incumbent,
    fence,
    attempt: fence + 1,
    releasedAt: holder === 'released' ? acquiredAt : null,
  };
  const ctx: LeaseFenceContext = {
    now,
    leaseId: row.id,
    tenantId,
    workNodeId: nodeId,
    executionId: row.executionId,
    fence: holder === 'stale-fence' ? fence - 1 : fence,
    recoveryId: holder === 'stale-recovery' ? 'recovery_previous' : row.recoveryId,
    activeRecoveryId: row.recoveryId,
    policyEpoch: row.policyEpoch,
    currentPolicyEpoch: row.policyEpoch,
    controlEpoch: row.controlEpoch,
  };
  const rejection = holderRejection[holder] ?? (phase.expired ? 'LEASE_EXPIRED' : undefined);
  return { phase, row, ctx, now, ttlMs, rejection };
}

type Scenario = ReturnType<typeof scenario>;

async function expectFenceRejection(
  result: Promise<unknown>,
  reason: LeaseFenceRejectionReason,
) {
  await expect(result).rejects.toBeInstanceOf(StaleLeaseFenceError);
  await expect(result).rejects.toMatchObject({ reason, leaseId: incumbent.id });
}

async function checkHeartbeat({ row, ctx, now, ttlMs, rejection }: Scenario) {
  const { scheduler, committed, events } = syntheticTransaction(row, 'unknown');
  const result = scheduler.heartbeatLease({ ...ctx, ttlMs });
  if (rejection) {
    await expectFenceRejection(result, rejection);
    expect(events).toEqual(['BEGIN', 'ROLLBACK', 'RELEASE client']);
    expect(committed.leases).toEqual([row]);
    return;
  }

  const nextExpiry = new Date(now.getTime() + ttlMs);
  await expect(result).resolves.toMatchObject({
    leaseId: row.id, fence: row.fence, expiresAt: nextExpiry.toISOString(),
  });
  expect(events).toEqual(['BEGIN', 'SET expiresAt', 'COMMIT', 'RELEASE client']);
  expect(committed.leases).toEqual([{ ...row, expiresAt: nextExpiry }]);
}

async function checkWriteback({ row, ctx, rejection }: Scenario) {
  const { scheduler, committed, events } = syntheticTransaction(row, 'unknown');
  let calls = 0;
  const result = scheduler.executeFencedWriteback({
    ...ctx,
    async writeback(tx, _client, lease) {
      calls++;
      expect(lease).toMatchObject({ leaseId: row.id, fence: row.fence, expiresAt: expiresAt.toISOString() });
      await tx.update(workNodes).set({ status: 'completed' }).where(eq(workNodes.id, nodeId));
      return 'written';
    },
  });

  if (rejection) {
    await expectFenceRejection(result, rejection);
    expect(calls).toBe(0);
    expect(events).toEqual(['BEGIN', 'ROLLBACK', 'RELEASE client']);
    expect(committed.node.status).toBe('running');
    return;
  }

  await expect(result).resolves.toBe('written');
  expect(calls).toBe(1);
  expect(events).toEqual(['BEGIN', 'SET node', 'COMMIT', 'RELEASE client']);
  expect(committed.node.status).toBe('completed');
}

async function checkClaim({ row, phase, now, ttlMs }: Scenario, stop: Stop) {
  const { scheduler, committed, events } = syntheticTransaction(row, stop);
  const result = scheduler.claimLease({
    now,
    ttlMs,
    leaseId: replacementId,
    tenantId,
    workGraphId: graphId,
    workNodeId: nodeId,
    executionId: 'exec_replacement',
    recoveryId: row.recoveryId,
    policyEpoch: row.policyEpoch,
    controlEpoch: row.controlEpoch,
    workerPid: 43,
  });
  const unreleased = row.releasedAt === null;
  const canReassign = stop === 'manual-closed' || (phase.expired && stop === 'confirmed');
  if (unreleased && !canReassign) {
    const expected = phase.expired ? PhysicalStopRequiredError : SingleActiveSlotBusyError;
    await expect(result).rejects.toBeInstanceOf(expected);
    expect(events).toEqual(['BEGIN', 'ROLLBACK', 'RELEASE client']);
    expect(committed.leases).toEqual([row]);
    return;
  }

  const nextExpiry = new Date(now.getTime() + ttlMs);
  await expect(result).resolves.toMatchObject({
    leaseId: replacementId,
    fence: row.fence + 1,
    attempt: row.attempt + 1,
    acquiredAt: now.toISOString(),
    expiresAt: nextExpiry.toISOString(),
    releasedAt: null,
  });
  expect(committed.leases).toEqual([
    { ...row, releasedAt: row.releasedAt ?? now },
    {
      ...row, id: replacementId, fence: row.fence + 1, attempt: row.attempt + 1,
      executionId: 'exec_replacement', workerPid: 43, acquiredAt: now, expiresAt: nextExpiry, releasedAt: null,
    },
  ]);
  expect(committed.node).toEqual({ status: 'running', executionId: 'exec_replacement' });
  const release = unreleased ? ['SET releasedAt'] : [];
  expect(events).toEqual(['BEGIN', ...release, 'INSERT lease', 'SET node', 'COMMIT', 'RELEASE client']);
}

async function checkReconcile({ row, phase, now }: Scenario, stop: Stop) {
  const { scheduler, committed, events } = syntheticTransaction(row, stop);
  let probes = 0;
  const result = await scheduler.reconcileOrphans({
    now,
    tenantId,
    async probePhysicalStop(lease) {
      probes++;
      expect(lease.leaseId).toBe(row.id);
      return stop === 'probe-confirmed';
    },
  });
  const eligible = phase.expired && row.releasedAt === null;
  const manual = stop === 'manual-closed';
  const releases = eligible && stop !== 'unknown';
  expect(probes).toBe(eligible && (stop === 'unknown' || stop === 'probe-confirmed') ? 1 : 0);
  if (releases) {
    expect(result.releasedOrphans).toEqual([
      expect.objectContaining({ leaseId: row.id, releasedAt: now.toISOString() }),
    ]);
  } else {
    expect(result.releasedOrphans).toEqual([]);
  }
  if (eligible && !releases) {
    expect(result.fencedPendingPhysicalStop).toEqual([
      expect.objectContaining({ leaseId: row.id, releasedAt: null }),
    ]);
  } else {
    expect(result.fencedPendingPhysicalStop).toEqual([]);
  }
  let expectedStatus = manual ? 'manual_closed' : 'running';
  const writes: string[] = [];
  if (eligible) {
    if (releases) writes.push('SET releasedAt');
    if (!manual) {
      writes.push('SET node');
      expectedStatus = releases ? 'failed' : 'pending_remote_unknown';
    }
  }
  expect(committed.node.status).toBe(expectedStatus);
  expect(committed.leases).toEqual([{ ...row, releasedAt: releases ? now : row.releasedAt }]);
  expect(events).toEqual(['BEGIN', ...writes, 'COMMIT', 'RELEASE client']);
}

describe('R6J lease expiry boundary', () => {
  const boundary = phases.slice(1);

  it.each(boundary)('heartbeat at expiry offset $offsetMs ms', async (phase) => {
    await checkHeartbeat(scenario(phase, 'current', 7, 30_000));
  });

  it.each(boundary)('fenced writeback at expiry offset $offsetMs ms', async (phase) => {
    await checkWriteback(scenario(phase, 'current', 7, 30_000));
  });

  it.each(boundary)('claim and reconcile at expiry offset $offsetMs ms', async (phase) => {
    const input = scenario(phase, 'current', 7, 30_000);
    await checkClaim(input, 'confirmed');
    await checkReconcile(input, 'confirmed');
    await checkClaim(input, 'unknown');
    await checkReconcile(input, 'unknown');
  });

  it('checks 1,024 deterministic lease scenarios against the expected outcomes', async () => {
    const holders: Holder[] = ['current', 'released', 'stale-fence', 'stale-recovery'];
    const stops: Stop[] = ['unknown', 'confirmed', 'manual-closed', 'probe-confirmed'];
    const fences = [2, 7, 64, 1_000];
    const ttlsMs = [1, 250, 30_000, 60_000];
    const semanticCases = new Set<string>();

    for (const phase of phases) {
      for (const holder of holders) {
        for (const stop of stops) {
          for (const fence of fences) {
            for (const ttlMs of ttlsMs) {
              const meaning = JSON.stringify([phase.offsetMs, holder, stop, fence, ttlMs]);
              expect(semanticCases.has(meaning), meaning).toBe(false);
              semanticCases.add(meaning);
              const input = scenario(phase, holder, fence, ttlMs);
              try {
                await checkHeartbeat(input);
                await checkWriteback(input);
                await checkClaim(input, stop);
                await checkReconcile(input, stop);
              } catch (error) {
                throw new Error(`Lease scenario offset/holder/stop/fence/TTL=${meaning}`, { cause: error });
              }
            }
          }
        }
      }
    }

    expect(semanticCases.size).toBe(1_024);
    console.log(`R6J_CASES=${semanticCases.size}`);
  });
});
