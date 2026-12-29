import { describe, expect, it } from 'vitest';
import {
  ReconciliationService,
  RecordDualTargetReturnInputSchema,
  dispatchDualTargetHandoff,
  recordDualTargetReturn,
  type DispatchDualTargetHandoffInput,
  type DualTargetHandoffLedgerRecord,
  type RecordDualTargetReturnInput,
} from '@/domain/reconciliation';

const alignedUsIds = ['US-126', 'US-139', 'US-134'];

const dispatchInput = {
  handoffGroupId: 'hg_return_coverage',
  tenantId: 'tenant_synth_001',
  projectId: 'proj_synth_pilot_a',
  workItemId: 'wi_alpha_001',
  sourceThreadId: 'thr_plan_001',
  sourceVersion: 2,
  approvalVersion: 2,
  policyEpoch: 1,
  requestedByActorId: 'single_sme_owner',
  alignedUsIds,
  targets: [
    {
      targetRoleLabel: 'UI',
      targetKind: 'in_product_thread',
      targetThreadId: 'thr_ui_001',
      gateId: 'gate_ui_review',
      returnLocation: '/work-items/wi_alpha_001#ui',
      requiredReturnFields: ['summary'],
    },
    {
      targetRoleLabel: 'Architecture',
      targetKind: 'in_product_thread',
      targetThreadId: 'thr_arch_001',
      gateId: 'gate_arch_review',
      returnLocation: '/work-items/wi_alpha_001#arch',
      requiredReturnFields: ['summary'],
    },
  ],
} satisfies DispatchDualTargetHandoffInput;

function returnInput(
  ledger: DualTargetHandoffLedgerRecord,
  targetIndex: number,
  digestDigit: string,
  overrides: Partial<
    Pick<RecordDualTargetReturnInput, 'coveredUsIds' | 'returnedForSourceVersion'>
  > = {},
): RecordDualTargetReturnInput {
  const target = ledger.targets[targetIndex]!;
  return {
    tenantId: ledger.tenantId,
    handoffGroupId: ledger.handoffGroupId,
    handoffId: target.handoffId,
    gateId: target.gateId,
    targetThreadId: target.targetThreadId,
    returnedForSourceVersion: ledger.sourceVersion,
    returnPayloadDigest: digestDigit.repeat(64),
    returnLocation: target.returnLocation,
    acceptedByActorId: 'single_sme_owner',
    returnedAt: '2026-12-29T01:00:00.000Z',
    ...overrides,
  };
}

function expectCoverage(
  ledger: DualTargetHandoffLedgerRecord,
  coveredByRow: string[][],
  versionMatched = true,
) {
  expect(ledger.alignmentMatrix).toEqual(
    alignedUsIds.map((usId, index) => {
      const coveredByTargets = coveredByRow[index]!;
      return {
        usId,
        coveredByTargets,
        pendingTargets: ledger.targets
          .map((target) => target.targetRoleLabel)
          .filter((label) => !coveredByTargets.includes(label)),
        versionMatched,
      };
    }),
  );
}

describe('US-126 handoff return coverage', () => {
  it.each([
    { first: 0, second: 1 },
    { first: 1, second: 0 },
  ])('keeps both targets scoped when target $first returns first', ({ first, second }) => {
    const service = new ReconciliationService();
    const { ledger } = service.dispatchHandoff(dispatchInput);
    const firstResult = service.recordHandoffReturn(
      returnInput(ledger, first, 'a', { coveredUsIds: [alignedUsIds[first]!] }),
    );
    expect(firstResult.ledger.overallStatus).toBe('partial_pending');
    expect(firstResult.ledger.allTargetsCompleted).toBe(false);

    const result = service.recordHandoffReturn(
      returnInput(ledger, second, 'b', { coveredUsIds: [alignedUsIds[second]!] }),
    );
    expectCoverage(result.ledger, [['UI'], ['Architecture'], []]);
    expect(result.version).toBe(4);
    expect(result.ledger.overallStatus).toBe('all_acknowledged');
    expect(result.ledger.allTargetsCompleted).toBe(true);
    const listed = service.listHandoffLedgers(ledger.tenantId);
    expect(listed).toEqual([result.ledger]);
    expect(Reflect.ownKeys(listed[0]!)).toEqual(Reflect.ownKeys(ledger));
    expect(Reflect.ownKeys(result.ledger)).toEqual(Reflect.ownKeys(ledger));
    expect(Reflect.ownKeys(result.handoffReturn).sort()).toEqual([
      'acceptedByActorId', 'currentSourceVersion', 'gateId', 'handoffId',
      'returnId', 'returnLocation', 'returnPayloadDigest', 'returnedAt',
      'returnedForSourceVersion', 'targetThreadId', 'unlocksGate',
    ].sort());
    expect(result.ledger.returns[1]).toEqual(result.handoffReturn);
  });

  it.each(['a', 'b'])('unions valid scopes across repeats and a follow-up with digest %s', (digest) => {
    const ledger = dispatchDualTargetHandoff(dispatchInput);
    const firstInput = returnInput(ledger, 0, 'a', { coveredUsIds: ['US-126', 'US-126'] });
    const first = recordDualTargetReturn(ledger, firstInput);
    const repeat = recordDualTargetReturn(first.ledger, firstInput);
    expect(repeat.handoffReturn.returnId).toBe(first.handoffReturn.returnId);
    expectCoverage(repeat.ledger, [['UI'], [], []]);

    const second = recordDualTargetReturn(
      repeat.ledger,
      returnInput(ledger, 0, digest, { coveredUsIds: ['US-139'] }),
    );
    expectCoverage(second.ledger, [['UI'], ['UI'], []]);
    expectCoverage(first.ledger, [['UI'], [], []]);
  });

  it('does not widen or erase valid scopes when another return is stale', () => {
    const service = new ReconciliationService();
    const { ledger } = service.dispatchHandoff(dispatchInput);
    service.recordHandoffReturn(returnInput(ledger, 0, 'a', { coveredUsIds: ['US-126'] }));
    service.recordHandoffReturn(returnInput(ledger, 0, 'b', { coveredUsIds: ['US-139'] }));
    const result = service.recordHandoffReturn(
      returnInput(ledger, 0, 'c', {
        coveredUsIds: ['US-134'],
        returnedForSourceVersion: 1,
      }),
    );
    expect(result.handoffReturn.unlocksGate).toBe(false);
    expect(result.handoffReturn.acceptedByActorId).toBeNull();
    expect(result.ledger.targets[0]?.receipt.deliveryStatus).toBe('superseded_by_version_change');
    expect(result.ledger.overallStatus).toBe('version_conflict_detected');
    expect(result.ledger.allTargetsCompleted).toBe(false);
    expect(result.ledger.versionConflicts).toMatchObject([
      { handoffId: result.handoffReturn.handoffId, returnedForSourceVersion: 1, currentSourceVersion: 2 },
    ]);
    expectCoverage(result.ledger, [['UI'], ['UI'], []], false);
    expect(service.listHandoffLedgers(ledger.tenantId)).toEqual([result.ledger]);
  });

  it('does not carry a previously unlocked scope into a newer source version', () => {
    const ledger = dispatchDualTargetHandoff(dispatchInput);
    const old = recordDualTargetReturn(
      ledger,
      returnInput(ledger, 0, 'a', { coveredUsIds: ['US-126'] }),
    );
    expect(old.handoffReturn.unlocksGate).toBe(true);
    old.ledger.sourceVersion = 3;
    const current = recordDualTargetReturn(
      old.ledger,
      returnInput(old.ledger, 0, 'b', { coveredUsIds: ['US-139'] }),
    );
    expect(current.handoffReturn.unlocksGate).toBe(true);
    expectCoverage(current.ledger, [[], ['UI'], []], false);
  });

  it.each([
    { name: 'omitted', scope: {} },
    { name: 'empty', scope: { coveredUsIds: [] } },
  ])('preserves a known full declaration when its input was $name', ({ scope }) => {
    const ledger = dispatchDualTargetHandoff(dispatchInput);
    const first = recordDualTargetReturn(ledger, returnInput(ledger, 0, 'a', scope));
    expect(first.handoffReturn.unlocksGate).toBe(true);
    expectCoverage(first.ledger, [['UI'], ['UI'], ['UI']]);

    const second = recordDualTargetReturn(
      first.ledger,
      returnInput(ledger, 0, 'b', { coveredUsIds: ['US-126'] }),
    );
    expectCoverage(second.ledger, [['UI'], ['UI'], ['UI']]);
  });

  it('rejects null at parsing and leaves the stored ledger and version intact', () => {
    const service = new ReconciliationService();
    const { ledger, version } = service.dispatchHandoff(dispatchInput);
    const input = { ...returnInput(ledger, 0, 'a'), coveredUsIds: null };
    const parsed = RecordDualTargetReturnInputSchema.safeParse(input);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toMatchObject([{ path: ['coveredUsIds'] }]);
    }
    expect(() => service.recordHandoffReturn(input as unknown as RecordDualTargetReturnInput))
      .toThrow(/coveredUsIds/);
    expect(service.listHandoffLedgers(ledger.tenantId)).toEqual([ledger]);
    expect(service.getTenantVersion(ledger.tenantId)).toBe(version);
  });

  it('does not count IDs outside the aligned list or treat them as a full declaration', () => {
    const ledger = dispatchDualTargetHandoff(dispatchInput);
    const result = recordDualTargetReturn(
      ledger,
      returnInput(ledger, 0, 'a', { coveredUsIds: ['US-999', 'US-999'] }),
    );
    expect(result.handoffReturn.unlocksGate).toBe(true);
    expectCoverage(result.ledger, [[], [], []]);

    const next = recordDualTargetReturn(
      result.ledger,
      returnInput(ledger, 1, 'b', { coveredUsIds: ['US-126', 'US-999'] }),
    );
    expectCoverage(next.ledger, [['Architecture'], [], []]);
  });

  it('keeps historical receipts without coverage facts pending on matrix rebuild', () => {
    const service = new ReconciliationService();
    const { ledger } = service.dispatchHandoff(dispatchInput);
    service.recordHandoffReturn(returnInput(ledger, 0, 'a', { coveredUsIds: ['US-126'] }));

    const [publicLedger] = service.listHandoffLedgers(ledger.tenantId);
    const historical: DualTargetHandoffLedgerRecord = JSON.parse(JSON.stringify(publicLedger));
    expect(historical.returns[0]?.unlocksGate).toBe(true);
    const result = recordDualTargetReturn(
      historical,
      returnInput(ledger, 1, 'b', { coveredUsIds: ['US-139'] }),
    );
    expectCoverage(result.ledger, [[], ['Architecture'], []]);
  });
});
