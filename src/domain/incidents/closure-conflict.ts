import { createHash } from 'node:crypto';
import {
  IncidentCloseAttemptSchema,
  IncidentCycleSchema,
  type IncidentCycle,
} from '@contracts/daily-incidents';
import {
  IncidentDomainError,
  ResolveIncidentClosureConflictInputSchema,
  type ResolveIncidentClosureConflictInput,
  type ResolveIncidentClosureConflictResult,
} from './types';

function deterministicId(prefix: string, seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12);
  return `${prefix}_${digest}`;
}

function baseCycleKeyWithoutSuffix(cycleKey: string): string {
  return cycleKey.replace(/:c\d+$/, '');
}

/**
 * US-152: Enforces exact RC3 incident closure & recurrence conflict rules:
 *
 * 1. Auth & verification guardrails:
 *    - Revoked actor or stale control epoch decision is rejected (403/409).
 *    - Proposal-only / unverified recovery cannot close an incident (422).
 *
 * 2. Conflict Rule #1 — New failure commits BEFORE close command:
 *    - Detected when:
 *      (a) `competingFailure` committed at or before `closeRequestedAt`
 *          (`Date.parse(competingFailure.committedAt) <= Date.parse(closeRequestedAt)`), OR
 *      (b) `cycle.latestFailureAt` is newer than `expectedLatestFailureAt` or `recoveryCheckPassedAt`.
 *    - Stale close command is REJECTED with `409 NEW_FAILURE_BLOCKS_CLOSE`.
 *    - Incident cycle status transitions to `'closure_blocked_by_new_failure'` with `closedAt: null`.
 *
 * 3. Conflict Rule #2 — Close commits BEFORE recurrence arrives:
 *    - Close succeeds first on the original cycle (`status: 'closed_verified'`, validated by
 *      `IncidentCycleSchema`).
 *    - When a recurrence arrives AFTER `closeRequestedAt`
 *      (`Date.parse(competingFailure.committedAt) > Date.parse(closeRequestedAt)`),
 *      the closed cycle remains immutable (`closed_verified`) and recurrence opens a brand-new
 *      linked incident cycle (`cycleNumber: prior.cycleNumber + 1`,
 *      `previousClosedCycleId: prior.incidentCycleId`,
 *      `linkedPriorCycleId: prior.incidentCycleId`, `status: 'open'`), validated by
 *      `IncidentCycleSchema`.
 */
export function resolveIncidentClosureConflict(
  rawInput: ResolveIncidentClosureConflictInput,
): ResolveIncidentClosureConflictResult {
  const input = ResolveIncidentClosureConflictInputSchema.parse(rawInput);

  if (input.actorRevoked) {
    throw new IncidentDomainError(
      'ACTOR_REVOKED',
      'Revoked actor decision is invalid and cannot close incident cycle',
      403,
    );
  }

  if (input.decisionControlEpoch < input.currentControlEpoch) {
    throw new IncidentDomainError(
      'CONTROL_EPOCH_STALE',
      `Stale controlEpoch (${input.decisionControlEpoch} < ${input.currentControlEpoch}): expired decision cannot close incident`,
      409,
    );
  }

  if (input.actorRole === 'auditor_readonly') {
    throw new IncidentDomainError(
      'FORBIDDEN_ACTION',
      'Read-only auditor cannot execute manual incident closure',
      403,
    );
  }

  if (!input.recoveryVerified || !input.executionReceiptId) {
    throw new IncidentDomainError(
      'RECOVERY_EVIDENCE_REQUIRED',
      'Unverified recovery or proposal-only state without execution receipt cannot close incident',
      422,
    );
  }

  const closeRequestedMs = Date.parse(input.closeRequestedAt);
  const expectedFailureMs = Date.parse(input.expectedLatestFailureAt);
  const recoveryPassedMs = Date.parse(input.recoveryCheckPassedAt);
  const currentFailureMs = Date.parse(input.cycle.latestFailureAt);

  // Determine whether a new failure committed BEFORE the close command
  const competingBeforeClose =
    input.competingFailure !== null &&
    Date.parse(input.competingFailure.committedAt) <= closeRequestedMs;

  const existingNewerThanExpectedOrRecovery =
    currentFailureMs > expectedFailureMs || currentFailureMs > recoveryPassedMs;

  if (competingBeforeClose || existingNewerThanExpectedOrRecovery) {
    const newestFailureAt =
      competingBeforeClose && input.competingFailure
        ? Date.parse(input.competingFailure.observedAt) > currentFailureMs
          ? input.competingFailure.observedAt
          : input.cycle.latestFailureAt
        : input.cycle.latestFailureAt;

    const mergedAlertIds =
      competingBeforeClose &&
      input.competingFailure &&
      !input.cycle.sourceAlertIds.includes(input.competingFailure.alertId)
        ? [...input.cycle.sourceAlertIds, input.competingFailure.alertId]
        : [...input.cycle.sourceAlertIds];

    const blockedCycle: IncidentCycle = IncidentCycleSchema.parse({
      ...input.cycle,
      status: 'closure_blocked_by_new_failure',
      latestFailureAt: newestFailureAt,
      mergedAlertCount: mergedAlertIds.length,
      sourceAlertIds: mergedAlertIds,
      closedAt: null,
    });

    return {
      outcome: 'rejected_close_blocked',
      httpStatus: 409,
      errorCode: 'NEW_FAILURE_BLOCKS_CLOSE',
      message:
        'NEW_FAILURE_BLOCKS_CLOSE: A newer failure committed before the stale close command; close rejected and cycle marked closure_blocked_by_new_failure',
      closeAccepted: false,
      cycle: blockedCycle,
      linkedPriorCycleId: null,
      linkedNewCycle: null,
    };
  }

  // Validate close attempt against frozen contract IncidentCloseAttemptSchema
  IncidentCloseAttemptSchema.parse({
    incidentCycleId: input.cycle.incidentCycleId,
    actorId: input.actorId,
    expectedLatestFailureAt: input.expectedLatestFailureAt,
    actualLatestFailureAt: input.cycle.latestFailureAt,
    recoveryCheckPassedAt: input.recoveryCheckPassedAt,
    diagnosticsReadOnly: true,
  });

  // Commit closure on the current cycle (immutable once closed_verified)
  const closedCycle: IncidentCycle = IncidentCycleSchema.parse({
    ...input.cycle,
    status: 'closed_verified',
    recoveryVerifiedAt: input.recoveryCheckPassedAt,
    closedAt: input.closeRequestedAt,
  });

  // Rule #2: If a recurrence arrives AFTER close committed, open a NEW linked cycle
  if (
    input.competingFailure !== null &&
    Date.parse(input.competingFailure.committedAt) > closeRequestedMs
  ) {
    const nextCycleNumber = closedCycle.cycleNumber + 1;
    const baseKey = baseCycleKeyWithoutSuffix(closedCycle.cycleKey);
    const nextCycleKey = `${baseKey}:c${nextCycleNumber}`;
    const nextCycleId = deterministicId(
      'inc',
      `${nextCycleKey}:${input.competingFailure.alertId}`,
    );

    const linkedNewCycle: IncidentCycle = IncidentCycleSchema.parse({
      incidentCycleId: nextCycleId,
      tenantId: closedCycle.tenantId,
      cycleKey: nextCycleKey,
      fingerprint: closedCycle.fingerprint,
      cycleNumber: nextCycleNumber,
      previousClosedCycleId: closedCycle.incidentCycleId,
      status: 'open',
      mergedAlertCount: 1,
      sourceAlertIds: [input.competingFailure.alertId],
      diagnosticsReadOnly: true,
      escalatedToRole: null,
      latestFailureAt: input.competingFailure.observedAt,
      recoveryVerifiedAt: null,
      closedAt: null,
      openedAt: input.competingFailure.committedAt,
    });

    return {
      outcome: 'opened_linked_recurrence_cycle',
      httpStatus: 201,
      errorCode: null,
      message: `Prior cycle ${closedCycle.incidentCycleId} closed_verified; recurrence opened new linked cycle ${linkedNewCycle.incidentCycleId} (cycle #${nextCycleNumber})`,
      closeAccepted: true,
      cycle: closedCycle,
      priorClosedCycle: closedCycle,
      linkedPriorCycleId: closedCycle.incidentCycleId,
      linkedNewCycle,
    };
  }

  return {
    outcome: 'closed_verified',
    httpStatus: 200,
    errorCode: null,
    message: `Incident cycle ${closedCycle.incidentCycleId} verified and manually closed`,
    closeAccepted: true,
    cycle: closedCycle,
    linkedPriorCycleId: null,
    linkedNewCycle: null,
  };
}
