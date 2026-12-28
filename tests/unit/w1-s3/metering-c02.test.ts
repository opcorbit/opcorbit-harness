import { describe, expect, it } from 'vitest';
import {
  InsufficientBalanceError,
  MeteringLedger,
  MeteringLedgerError,
  UnauthorizedManualCloseError,
} from '@/ai/metering';
import {
  G02TicketError,
  TicketEgressGuard,
  validateGeminiStructuredCapture,
} from '@/ai/provider-api';

describe('K2 Metering Reservation Ledger & C02 Responsible-Person manual_closed', () => {
  it('handles atomic reservation, exact leaf settlement, and late adjustment cleanly', () => {
    const ledger = new MeteringLedger();
    ledger.createAccount({
      accountId: 'acct_byok_01',
      tenantId: 'tenant_sme_01',
      accountKind: 'byok_enterprise',
      currency: 'CNY',
      initialBalanceMicros: 500_000, // 50 cents
    });

    const res = ledger.reserve({
      accountId: 'acct_byok_01',
      tenantId: 'tenant_sme_01',
      operationId: 'op_leaf_001',
      leafOperationId: 'leaf_001',
      amountMicros: 200_000,
    });
    expect(res.status).toBe('reserved');
    expect(ledger.getAccountSnapshot('acct_byok_01').availableMicros).toBe(
      300_000,
    );

    const settled = ledger.settle({
      reservationId: res.reservationId,
      actualCostMicros: 120_000,
      providerReceiptRef: 'prov_rcpt_001',
    });
    expect(settled.status).toBe('settled');
    expect(settled.settledMicros).toBe(120_000);
    expect(ledger.getAccountSnapshot('acct_byok_01').balanceMicros).toBe(380_000);
    expect(ledger.getAccountSnapshot('acct_byok_01').reservedMicros).toBe(0);

    const adjusted = ledger.lateAdjust({
      reservationId: res.reservationId,
      deltaMicros: 15_000,
      adjustmentRef: 'bill_adj_001',
      reason: 'Cached token billing true-up',
    });
    expect(adjusted.settledMicros).toBe(135_000);
    expect(ledger.getAccountSnapshot('acct_byok_01').balanceMicros).toBe(365_000);
  });

  it('prevents oversubscription under concurrent reservation contention (#08)', async () => {
    const ledger = new MeteringLedger();
    ledger.createAccount({
      accountId: 'acct_race_01',
      tenantId: 'tenant_sme_01',
      accountKind: 'byok_enterprise',
      currency: 'CNY',
      initialBalanceMicros: 250_000, // enough for at most 2 reservations of 100_000
    });

    const attempts = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((i) =>
        ledger.reserveAtomic({
          accountId: 'acct_race_01',
          tenantId: 'tenant_sme_01',
          operationId: `op_race_00${i}`,
          leafOperationId: `leaf_race_00${i}`,
          amountMicros: 100_000,
          simulateAsyncDelayMs: 5,
        }),
      ),
    );

    const succeeded = attempts.filter((a) => a.status === 'fulfilled');
    const failed = attempts.filter((a) => a.status === 'rejected');
    expect(succeeded).toHaveLength(2);
    expect(failed).toHaveLength(3);
    for (const f of failed) {
      expect((f as PromiseRejectedResult).reason).toBeInstanceOf(
        InsufficientBalanceError,
      );
    }

    const snap = ledger.getAccountSnapshot('acct_race_01');
    expect(snap.reservedMicros).toBe(200_000);
    expect(snap.availableMicros).toBe(50_000);
    expect(snap.balanceMicros).toBe(250_000);
  });

  it('holds unknown cost (never zero), rejects non-responsible manualClose, preserves held reservation on manualClose until formal reconciliation, permanently excludes operationId, and emits unfreezableIndependentBranches', () => {
    const ticketGuard = new TicketEgressGuard();
    const ledger = new MeteringLedger({
      onOperationExcluded: (opId, state) =>
        ticketGuard.markOperationExcluded(opId, state),
    });

    ledger.createAccount({
      accountId: 'acct_c02_01',
      tenantId: 'tenant_sme_01',
      accountKind: 'byok_enterprise',
      currency: 'CNY',
      initialBalanceMicros: 1_000_000,
    });

    const res = ledger.reserve({
      accountId: 'acct_c02_01',
      tenantId: 'tenant_sme_01',
      operationId: 'op_remote_lost_001',
      leafOperationId: 'leaf_remote_lost_001',
      amountMicros: 300_000,
      branchId: 'branch_a',
    });

    // Remote timeout -> pending_remote_unknown; unknown cost is NEVER treated as zero
    const pending = ledger.markPendingReconcile({
      reservationId: res.reservationId,
      reason: 'Provider TCP disconnect mid-flight; remote state unknown',
    });
    expect(pending.status).toBe('pending_remote_unknown');
    expect(pending.settledMicros).toBeNull();
    expect(pending.heldMicros).toBe(300_000);
    expect(ledger.getAccountSnapshot('acct_c02_01').reservedMicros).toBe(300_000);

    // Auto-release is strictly forbidden
    expect(() =>
      ledger.releaseUnexecuted({
        reservationId: res.reservationId,
        reason: 'Attempted auto-release on unknown cost',
      }),
    ).toThrow(MeteringLedgerError);

    // Non-responsible actors rejected from manualClose
    for (const unauthorizedRole of [
      'operator',
      'deliverable_reviewer',
      'auditor_readonly',
      'member',
    ] as const) {
      expect(() =>
        ledger.manualClose({
          reservationId: res.reservationId,
          manualClosedBy: 'actor_op_01',
          actorRole: unauthorizedRole,
          riskAcceptanceNote: 'Trying to close without owner/responsible role',
          unknownCostUpperBoundMicros: 300_000,
          independentBranchIds: ['branch_b', 'branch_c'],
        }),
      ).toThrow(UnauthorizedManualCloseError);
    }

    // Authorized responsible actor (`responsible_lead` / `owner`) executes manualClose
    const closeResult = ledger.manualClose({
      reservationId: res.reservationId,
      manualClosedBy: 'owner_primary_01',
      actorRole: 'responsible_lead',
      riskAcceptanceNote:
        'Provider unreachable >30m; accepting worst-case upper bound pending formal monthly bill reconciliation.',
      unknownCostUpperBoundMicros: 350_000,
      independentBranchIds: ['branch_a', 'branch_b', 'branch_c'],
      executionMode: 'byok',
      policyEpoch: 4,
      controlEpoch: 7,
    });

    expect(closeResult.reservation.status).toBe('manual_closed');
    expect(closeResult.reservation.autoReleaseForbidden).toBe(true);
    expect(closeResult.reservation.excludedFromTicketIssuance).toBe(true);
    expect(closeResult.reservation.heldMicros).toBe(300_000);
    expect(closeResult.auditEntry.eventType).toBe('metering.manual_closed');
    // branch_a (pending branch itself) excluded; independent sibling branches emitted
    expect(closeResult.unfreezableIndependentBranches).toEqual([
      'branch_b',
      'branch_c',
    ]);

    // Held reservation MUST remain locked on account until formal reconciliation
    expect(ledger.getAccountSnapshot('acct_c02_01').reservedMicros).toBe(300_000);
    expect(ledger.getAccountSnapshot('acct_c02_01').availableMicros).toBe(
      700_000,
    );

    // Auto-release STILL strictly forbidden after manual_closed
    expect(() =>
      ledger.releaseUnexecuted({
        reservationId: res.reservationId,
        reason: 'Cannot auto-release after manual_closed',
      }),
    ).toThrow(MeteringLedgerError);

    // Contract schema validation passes
    const contractProj = ledger.toContractReservation(res.reservationId);
    expect(contractProj.status).toBe('manual_closed');
    expect(contractProj.autoReleaseForbidden).toBe(true);
    expect(contractProj.excludedFromTicketIssuance).toBe(true);
    expect(contractProj.partialUnfreezeEligibleBranchIds).toEqual([
      'branch_b',
      'branch_c',
    ]);

    // Recovery ticket re-issue MUST permanently exclude op_remote_lost_001
    expect(ledger.isOperationExcluded('op_remote_lost_001')).toBe(true);
    expect(ticketGuard.isOperationExcluded('op_remote_lost_001')).toBe(true);
    const cap = validateGeminiStructuredCapture({
      callId: 'call_retry_bad',
      toolName: 'verify_opp',
      args: { id: 'opp_1' },
      rawText: '{"id":"opp_1"}',
    });
    expect(() =>
      ticketGuard.deriveRecoveryTicket(
        {
          recoveryId: 'rec_c02_01',
          runId: 'run_c02_01',
          targetOperationId: 'op_remote_lost_001',
          excludedPendingOperationIds: [],
          excludedUnknownOperationIds: [],
          excludedManualClosedOperationIds: [], // even if caller omits it, guard's registry rejects!
          constraintsUnchanged: true,
        },
        {
          tenantId: 'tenant_sme_01',
          runId: 'run_c02_01',
          callId: 'call_retry_bad',
          operationId: 'op_remote_lost_001',
          toolName: 'verify_opp',
          targetResourceId: 'opp_1',
          evidenceVersion: 1,
          purpose: 'opportunity_verify_03',
          destination: 'internal_workspace_only',
          policyEpoch: 4,
          controlEpoch: 7,
          approvalRef: 'appr_01',
          rawCapture: cap.rawCapture,
        },
      ),
    ).toThrow(G02TicketError);

    // Formal billing reconciliation arrives -> releases held reservation cleanly
    const reconciled = ledger.releaseReservationAfterReconcile({
      reservationId: res.reservationId,
      reconciliationRef: 'prov_invoice_2026_12_0091',
      reconciledCostMicros: 210_000,
      reconciledBy: 'owner_primary_01',
    });
    expect(reconciled.status).toBe('reconciled_after_manual_close');
    expect(reconciled.heldMicros).toBe(0);
    expect(reconciled.settledMicros).toBe(210_000);
    expect(reconciled.excludedFromTicketIssuance).toBe(true);
    expect(ledger.getAccountSnapshot('acct_c02_01').reservedMicros).toBe(0);
    expect(ledger.getAccountSnapshot('acct_c02_01').balanceMicros).toBe(790_000);
    expect(ledger.toContractReservation(res.reservationId).status).toBe(
      'reconciled_after_manual_close',
    );
  });
});
