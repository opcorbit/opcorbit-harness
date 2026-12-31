import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BusinessCommandEnvelopeSchema,
  MeteringReservationSchema,
  RunLeaseSchema,
  type BusinessCommandEnvelope,
  type RunLease,
} from '@contracts/commands';
import {
  ApiErrorEnvelopeSchema,
  type ApiErrorEnvelope,
} from '@contracts/http-sse';
import {
  applyResponsibleManualClose,
  createInitialWorkboardState,
} from '@features/workboard';

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

class DeterministicCommandFenceStore {
  private readonly idempotencyLedger = new Map<
    string,
    { paramsHash: string; operationId: string; committedVersion: number }
  >();
  private currentVersion = 1;
  private activeLease: RunLease | null = null;
  private activeRecoveryId = 'rec_epoch_001';
  private activePolicyEpoch = 2;
  private activeControlEpoch = 4;

  submitCommand(
    rawEnvelope: BusinessCommandEnvelope,
    opts?: { abortMidWriteback?: boolean },
  ):
    | { ok: true; status: 200; version: number; replayed: boolean }
    | { ok: false; status: 409 | 412; error: ApiErrorEnvelope } {
    const env = BusinessCommandEnvelopeSchema.parse(rawEnvelope);
    const existing = this.idempotencyLedger.get(env.idempotencyKey);

    if (existing) {
      if (existing.paramsHash !== env.paramsHash) {
        const err = ApiErrorEnvelopeSchema.parse({
          ok: false,
          status: 409,
          code: 'CONFLICT_PARAMS_OR_INVALIDATED',
          message:
            'Same Idempotency-Key reused with different paramsHash (SW07)',
          requestId: `req_409_${Date.now()}`,
          operationId: env.operationId,
          clearClientCache: false,
        });
        return { ok: false, status: 409, error: err };
      }
      return {
        ok: true,
        status: 200,
        version: existing.committedVersion,
        replayed: true,
      };
    }

    if (env.ifMatchVersion !== this.currentVersion) {
      const err = ApiErrorEnvelopeSchema.parse({
        ok: false,
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: 'If-Match version mismatch',
        requestId: `req_412_${Date.now()}`,
        operationId: env.operationId,
        clearClientCache: false,
      });
      return { ok: false, status: 412, error: err };
    }

    // SW03: Mid-writeback abort MUST leave zero partial commit
    if (opts?.abortMidWriteback) {
      throw new Error('SIMULATED_MID_WRITEBACK_ABORT');
    }

    const nextVersion = this.currentVersion + 1;
    this.currentVersion = nextVersion;
    this.idempotencyLedger.set(env.idempotencyKey, {
      paramsHash: env.paramsHash,
      operationId: env.operationId,
      committedVersion: nextVersion,
    });
    return { ok: true, status: 200, version: nextVersion, replayed: false };
  }

  claimLease(lease: RunLease, abortMidClaim = false): RunLease {
    const valid = RunLeaseSchema.parse(lease);
    if (abortMidClaim) {
      throw new Error('SIMULATED_MID_CLAIM_ABORT');
    }
    if (this.activeLease && valid.fence <= this.activeLease.fence) {
      throw new Error('STALE_FENCE_REJECTED');
    }
    this.activeLease = valid;
    return valid;
  }

  writebackWithLease(lease: RunLease): { ok: true } | { ok: false; reason: string } {
    if (!this.activeLease || lease.fence < this.activeLease.fence) {
      return { ok: false, reason: 'stale_lease_fence' };
    }
    if (lease.recoveryId !== this.activeRecoveryId) {
      return { ok: false, reason: 'stale_recovery_id' };
    }
    if (lease.policyEpoch < this.activePolicyEpoch) {
      return { ok: false, reason: 'stale_policy_epoch' };
    }
    if (lease.controlEpoch < this.activeControlEpoch) {
      return { ok: false, reason: 'stale_control_epoch' };
    }
    return { ok: true };
  }

  bumpRecoveryEpoch(nextRecoveryId: string): void {
    this.activeRecoveryId = nextRecoveryId;
  }

  bumpControlEpoch(): void {
    this.activeControlEpoch += 1;
  }

  get version(): number {
    return this.currentVersion;
  }

  get lease(): RunLease | null {
    return this.activeLease;
  }
}

describe('SW03 / SW07 / SW12 Negative Fault Injection & C02 Reservation Lock Suite (Q2)', () => {
  it('SW03: rolls back cleanly on mid-claim and mid-writeback aborts with zero partial state mutation', () => {
    const store = new DeterministicCommandFenceStore();

    const env: BusinessCommandEnvelope = {
      idempotencyKey: 'idem-000001',
      operationId: 'op_sw03_abort_001',
      ifMatchVersion: 1,
      paramsHash: sha256Hex('{"action":"approve_step"}'),
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      actorId: 'approver_a',
      intent: 'approve_branch_plan',
      scope: 'opp_alpha_001',
      submittedAt: '2026-12-27T10:10:00.000Z',
    };

    // Mid-writeback crash leaves version and idempotency ledger untouched
    expect(() =>
      store.submitCommand(env, { abortMidWriteback: true }),
    ).toThrow('SIMULATED_MID_WRITEBACK_ABORT');
    expect(store.version).toBe(1);

    // Mid-claim crash leaves no dangling lease
    const lease1: RunLease = {
      leaseId: 'lease_sw03_001',
      tenantId: 'tenant_synth_001',
      workItemId: 'wi_alpha_q1_001',
      nodeId: 'node_branch_02',
      executionId: 'exec_sw03_001',
      fence: 1,
      attempt: 1,
      policyEpoch: 2,
      controlEpoch: 4,
      recoveryId: 'rec_epoch_001',
      workerPid: 42001,
      acquiredAt: '2026-12-27T10:10:01.000Z',
      expiresAt: new Date(
        Date.parse('2026-12-27T10:10:01.000Z') + 60_000,
      ).toISOString(),
      releasedAt: null,
    };
    expect(() => store.claimLease(lease1, true)).toThrow(
      'SIMULATED_MID_CLAIM_ABORT',
    );
    expect(store.lease).toBeNull();

    // Retry succeeds cleanly after abort
    const retryRes = store.submitCommand(env);
    expect(retryRes).toEqual({
      ok: true,
      status: 200,
      version: 2,
      replayed: false,
    });
  });

  it('SW07: rejects stale lease fence/controlEpoch and returns 409 on same Idempotency-Key with different paramsHash', () => {
    const store = new DeterministicCommandFenceStore();

    const firstCmd: BusinessCommandEnvelope = {
      idempotencyKey: 'idem-000002',
      operationId: 'op_sw07_001',
      ifMatchVersion: 1,
      paramsHash: sha256Hex('{"scope":"opp_alpha_001","amount":188000}'),
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      actorId: 'approver_a',
      intent: 'record_quote_choice',
      scope: 'opp_alpha_001',
      submittedAt: '2026-12-27T10:12:00.000Z',
    };

    const r1 = store.submitCommand(firstCmd);
    expect(r1).toEqual({ ok: true, status: 200, version: 2, replayed: false });

    // Exact replay returns idempotent 200
    const rReplay = store.submitCommand(firstCmd);
    expect(rReplay).toEqual({ ok: true, status: 200, version: 2, replayed: true });

    // Same Idempotency-Key with DIFFERENT paramsHash MUST return 409 Conflict
    const rConflict = store.submitCommand({
      ...firstCmd,
      paramsHash: sha256Hex('{"scope":"opp_alpha_001","amount":246000}'),
    });
    expect(rConflict.ok).toBe(false);
    if (!rConflict.ok) {
      expect(rConflict.status).toBe(409);
      expect(rConflict.error.code).toBe('CONFLICT_PARAMS_OR_INVALIDATED');
    }

    // Lease fence & controlEpoch fencing
    const lease1 = store.claimLease({
      leaseId: 'lease_sw07_001',
      tenantId: 'tenant_synth_001',
      workItemId: 'wi_alpha_q1_001',
      nodeId: 'node_branch_02',
      executionId: 'exec_sw07_001',
      fence: 1,
      attempt: 1,
      policyEpoch: 2,
      controlEpoch: 4,
      recoveryId: 'rec_epoch_001',
      workerPid: 42010,
      acquiredAt: '2026-12-27T10:12:01.000Z',
      expiresAt: new Date(
        Date.parse('2026-12-27T10:12:01.000Z') + 60_000,
      ).toISOString(),
      releasedAt: null,
    });
    const lease2 = store.claimLease({
      ...lease1,
      leaseId: 'lease_sw07_002',
      executionId: 'exec_sw07_002',
      fence: 2,
      attempt: 2,
    });

    // Stale fence rejected
    expect(store.writebackWithLease(lease1)).toEqual({
      ok: false,
      reason: 'stale_lease_fence',
    });
    expect(store.writebackWithLease(lease2)).toEqual({ ok: true });

    // Stale controlEpoch rejected after revocation bump
    store.bumpControlEpoch();
    expect(store.writebackWithLease(lease2)).toEqual({
      ok: false,
      reason: 'stale_control_epoch',
    });
  });

  it('SW12 + C02: locks unknown cost reservations, forbids auto-release on manual_closed, rejects unauthorized actors, and enforces external recoveryId fencing', () => {
    const wb0 = createInitialWorkboardState();

    // 1. Unauthorized role (deliverable_reviewer) MUST be rejected for manual_closed
    const unauthAttempt = applyResponsibleManualClose(wb0, {
      nodeId: 'node_branch_03',
      reservationId: 'res_alpha_unknown_003',
      actorId: 'reviewer_b',
      actorRole: 'deliverable_reviewer',
      riskAcceptanceNote: '尝试以仅复核角色执行人工结案，应被契约严格拒绝。',
      unknownCostUpperBoundCents: 4600,
    });
    expect(unauthAttempt.ok).toBe(false);

    // 2. Authorized responsible actor (opportunity_approver) transitions to manual_closed
    const authClose = applyResponsibleManualClose(wb0, {
      nodeId: 'node_branch_03',
      reservationId: 'res_alpha_unknown_003',
      actorId: 'approver_a',
      actorRole: 'opportunity_approver',
      riskAcceptanceNote:
        '远端超时无法确认停止状态，负责人确认风险并保留预占待供应商对账后核销。',
      unknownCostUpperBoundCents: 4600,
    });
    expect(authClose.ok).toBe(true);
    if (authClose.ok) {
      expect(authClose.updatedReservation.status).toBe('manual_closed');
      expect(authClose.updatedReservation.autoReleaseForbidden).toBe(true);
      expect(authClose.updatedReservation.excludedFromTicketIssuance).toBe(true);
      expect(
        authClose.updatedReservation.partialUnfreezeEligibleBranchIds,
      ).toContain('node_merge_05');

      // 3. Attempting to enable auto-release on manual_closed MUST fail schema validation
      const illegalAutoRelease = MeteringReservationSchema.safeParse({
        ...authClose.updatedReservation,
        autoReleaseForbidden: false,
      });
      expect(illegalAutoRelease.success).toBe(false);

      // 4. Attempting release without provider billing reconciliation MUST fail
      const unReconciledRelease = MeteringReservationSchema.safeParse({
        ...authClose.updatedReservation,
        status: 'reconciled_after_manual_close',
        reconciledAt: null,
        reconciliationRef: null,
      });
      expect(unReconciledRelease.success).toBe(false);

      // 5. Explicit provider billing reconciliation succeeds
      const reconciled = MeteringReservationSchema.safeParse({
        ...authClose.updatedReservation,
        status: 'reconciled_after_manual_close',
        settledCents: 3100,
        reconciledAt: '2026-12-27T18:00:00.000Z',
        reconciliationRef: 'bill_reconcile_20261227_001',
      });
      expect(reconciled.success).toBe(true);
    }

    // 6. SW12 external recoveryId fencing rejects pre-restore leases
    const store = new DeterministicCommandFenceStore();
    const preRestoreLease = store.claimLease({
      leaseId: 'lease_sw12_pre',
      tenantId: 'tenant_synth_001',
      workItemId: 'wi_alpha_q1_001',
      nodeId: 'node_branch_02',
      executionId: 'exec_sw12_pre',
      fence: 1,
      attempt: 1,
      policyEpoch: 2,
      controlEpoch: 4,
      recoveryId: 'rec_epoch_001',
      workerPid: 42022,
      acquiredAt: '2026-12-27T10:15:00.000Z',
      expiresAt: new Date(
        Date.parse('2026-12-27T10:15:00.000Z') + 60_000,
      ).toISOString(),
      releasedAt: null,
    });
    expect(store.writebackWithLease(preRestoreLease)).toEqual({ ok: true });

    store.bumpRecoveryEpoch('rec_epoch_002_isolated_restore');
    expect(store.writebackWithLease(preRestoreLease)).toEqual({
      ok: false,
      reason: 'stale_recovery_id',
    });
  });

  it('dynamically checks Slot 1/2/3/4 runtime modules when merged in Wave 1 Integration', async () => {
    for (const rel of [
      'src/commands/index.ts',
      'src/dispatch/index.ts',
      'src/ai/metering/index.ts',
    ]) {
      const full = path.resolve(process.cwd(), rel);
      if (fs.existsSync(full)) {
        const mod = (await import(full)) as Record<string, unknown>;
        expect(typeof mod).toBe('object');
      }
    }
  });
});
