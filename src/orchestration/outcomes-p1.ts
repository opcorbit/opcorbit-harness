import { createHash, randomUUID } from 'node:crypto';
import {
  ExtendedLifecycleOptRecordSchema,
  SessionPreviewConversionSchema,
  WorkOutcomeRecordSchema,
  type ExtendedLifecycleOptRecord,
  type SessionPreviewConversion,
  type WorkOutcomeRecord,
} from '@contracts/extended-w3';

export type WorkOutcomeStatus = WorkOutcomeRecord['status'];

/**
 * Wave 3 · Slot 1 (`O`) — Outcomes (`P1`), End-of-Day Closeout (`P2`),
 * and Engineering Requirement Package Splitting (`OPT`).
 *
 * Covers:
 * - US-051: Outcome next-steps after valid delivery (unique internal todo, dual-device visible,
 *           zero customer send, zero mutation of original business ledger).
 * - US-052: Follow-up result tracking (`completed` exits todo with traceable basis,
 *           `needs_evidence` returns to original task, `deferred` requires explicit new review date,
 *           zero original ledger mutation).
 * - US-053: Pause (requires reviewer + review date), terminate (exits active list, preserves history),
 *           and reopen (re-verifies auth + evidence, preserves prior versions).
 * - US-114: End-of-day 3-item closeout linked to US-084 preview conversion & US-050/051 outcomes
 *           (1 signed-off, 1 awaiting evidence, 1 undispatched draft -> 2 created work items,
 *           next-day todo contains ONLY the unresolved work item, traceable to original minutes).
 * - US-130: Engineering requirement splitting into independent return packages
 *           (owner, inputs, outputs, dependencies, acceptance criteria, single contract maintainer,
 *           contract-freeze gate, critical path + person-days vs calendar-days assumptions,
 *           review-only without inferring external completion).
 */

export class OutcomesDomainError extends Error {
  readonly code: string;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;

  constructor(
    code: string,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422 = 422,
  ) {
    super(message);
    this.name = 'OutcomesDomainError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export type OutcomeLifecycleState = 'active' | 'paused' | 'terminated' | 'completed';

export interface OutcomeVersionSnapshot {
  version: number;
  status: WorkOutcomeStatus;
  lifecycleState: OutcomeLifecycleState;
  title: string;
  summary: string;
  followUpDueAt: string | null;
  snapshotDigestSha256: string;
  capturedAt: string;
  capturedByActorId: string;
  reason: string;
}

export interface OutcomeFollowUpEntry {
  entryId: string;
  outcomeVersion: number;
  resultKind: 'completed' | 'needs_evidence' | 'deferred';
  basisSummary: string;
  evidenceRefs: string[];
  returnedToSourceId: string | null;
  newReviewDueAt: string | null;
  recordedByActorId: string;
  recordedAt: string;
  originalLedgerMutationsCount: 0;
}

export interface ManagedOutcomeRecord {
  record: WorkOutcomeRecord;
  version: number;
  nextStepKey: string;
  sourceVersion: number;
  sourceDigestSha256: string;
  lifecycleState: OutcomeLifecycleState;
  inActiveTodoList: boolean;
  dualDeviceVisible: true;
  separateBusinessClosureRequired: true;
  originalLedgerMutationsCount: 0;
  customerMessagesSent: 0;
  originalLedgerDigestSha256: string | null;
  pauseReviewerActorId: string | null;
  pauseReviewDueAt: string | null;
  pauseReason: string | null;
  terminatedAt: string | null;
  terminatedByActorId: string | null;
  terminationReason: string | null;
  reopenedFromVersion: number | null;
  reopenVerifiedAt: string | null;
  reopenVerifiedByActorId: string | null;
  priorVersions: OutcomeVersionSnapshot[];
  followUpHistory: OutcomeFollowUpEntry[];
}

export interface CreateOutcomeNextStepInput {
  outcomeId?: string;
  tenantId: string;
  projectId: string;
  sourceKind: WorkOutcomeRecord['sourceKind'];
  sourceId: string;
  sourceVersion: number;
  sourceDigestSha256?: string;
  nextStepKey: string;
  ownerActorId: string;
  title: string;
  summary: string;
  followUpDueAt?: string | null;
  originalLedgerDigestSha256?: string | null;
  externalSend?: boolean;
  mutateOriginalLedger?: boolean;
  now?: string;
}

export interface RecordFollowUpInput {
  outcomeId: string;
  tenantId: string;
  actorId: string;
  resultKind: 'completed' | 'needs_evidence' | 'deferred';
  basisSummary: string;
  evidenceRefs?: string[];
  newReviewDueAt?: string | null;
  currentOriginalLedgerDigestSha256?: string | null;
  externalSend?: boolean;
  mutateOriginalLedger?: boolean;
  now?: string;
}

export interface PauseOutcomeInput {
  outcomeId: string;
  tenantId: string;
  actorId: string;
  reviewerActorId: string;
  reviewDueAt: string;
  reason: string;
  now?: string;
}

export interface TerminateOutcomeInput {
  outcomeId: string;
  tenantId: string;
  actorId: string;
  reason: string;
  now?: string;
}

export interface ReopenOutcomeInput {
  outcomeId: string;
  tenantId: string;
  actorId: string;
  actorAuthorized: boolean;
  evidenceValid: boolean;
  verifiedSourceVersion: number;
  verifiedSourceDigestSha256: string;
  reason: string;
  now?: string;
}

// ---------------------------------------------------------------------------
// US-114: End-of-Day 3-Item Closeout linked to US-084 / US-050
// ---------------------------------------------------------------------------

export type EodItemStatus =
  | 'signed_off'
  | 'awaiting_evidence'
  | 'undispatched_draft';

export interface EodMorningItemInput {
  previewId: string;
  title: string;
  disposition: 'work_item' | 'draft';
  targetId: string;
  outcomeId?: string | null;
  eodStatus: EodItemStatus;
  evidenceNote: string;
  adoptedFromMinutesExcerpt: string;
}

export interface CreateEodCloseoutInput {
  closeoutId?: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  businessDate: string;
  sourceConversion: SessionPreviewConversion;
  originalMinutesId: string;
  originalMinutesVersion: number;
  originalMinutesDigestSha256: string;
  items: EodMorningItemInput[];
  externalSend?: boolean;
  now?: string;
}

export interface EodAdoptionLink {
  previewId: string;
  targetId: string;
  outcomeId: string | null;
  disposition: 'work_item' | 'draft';
  eodStatus: EodItemStatus;
  adoptedFromMinutesExcerpt: string;
  entersNextDayTodo: boolean;
}

export interface EodThreeItemCloseoutRecord {
  closeoutId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  businessDate: string;
  sourceConversionId: string;
  sourceConversationId: string;
  originalMinutesId: string;
  originalMinutesVersion: number;
  originalMinutesDigestSha256: string;
  totalMorningItems: number;
  signedOffItems: EodMorningItemInput[];
  awaitingEvidenceItems: EodMorningItemInput[];
  undispatchedDraftItems: EodMorningItemInput[];
  createdWorkItemCount: number;
  undispatchedDraftCount: number;
  nextDayTodoItems: EodMorningItemInput[];
  adoptionRecords: EodAdoptionLink[];
  externalAutoSendBlocked: true;
  originalLedgerMutationsCount: 0;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// US-130: Engineering Requirement Splitting into Independent Return Packages
// ---------------------------------------------------------------------------

export type ReturnPackageRoleKind =
  | 'contract_maintainer'
  | 'implementation_package';

export type ReturnPackageStatus =
  | 'contract_draft'
  | 'contract_frozen'
  | 'waiting_contract_freeze'
  | 'ready_for_return'
  | 'pending_evidence'
  | 'reviewed_accepted';

export interface EngineeringReturnPackageInput {
  packageId: string;
  title: string;
  ownerActorId: string;
  roleKind: ReturnPackageRoleKind;
  inputs: string[];
  outputs: string[];
  dependsOnPackageIds: string[];
  acceptanceCriteria: string[];
  estimatedPersonDays: number;
  calendarDaysAssumption: number;
}

export interface ManagedEngineeringReturnPackage
  extends EngineeringReturnPackageInput {
  status: ReturnPackageStatus;
  contractFrozen: boolean;
  frozenContractDigestSha256: string | null;
  reviewEvidenceDigestSha256: string | null;
  reviewedByActorId: string | null;
  reviewedAt: string | null;
  inferredExternalCompletion: false;
}

export interface CreateRequirementSplitInput {
  splitId?: string;
  tenantId: string;
  projectId: string;
  requirementId: string;
  requirementTitle: string;
  createdByActorId: string;
  calendarAssumptionNote: string;
  packages: EngineeringReturnPackageInput[];
  now?: string;
}

export interface RequirementSplitRecord {
  splitId: string;
  tenantId: string;
  projectId: string;
  requirementId: string;
  requirementTitle: string;
  version: number;
  contractMaintainerPackageId: string;
  contractMaintainerActorId: string;
  contractFrozen: boolean;
  frozenContractDigestSha256: string | null;
  packages: ManagedEngineeringReturnPackage[];
  topologicalOrder: string[];
  criticalPathPackageIds: string[];
  criticalPathCalendarDays: number;
  criticalPathPersonDays: number;
  totalPersonDays: number;
  calendarAssumptionNote: string;
  reviewOnlyMode: true;
  engineeringExecutionForbidden: true;
  inferredExternalCompletion: false;
  optRecord: ExtendedLifecycleOptRecord;
  createdByActorId: string;
  createdAt: string;
  updatedAt: string;
}

export interface FreezeContractInput {
  splitId: string;
  tenantId: string;
  actorId: string;
  contractDigestSha256: string;
  now?: string;
}

export interface SubmitPackageReviewInput {
  splitId: string;
  tenantId: string;
  packageId: string;
  reviewerActorId: string;
  reviewEvidenceDigestSha256: string | null;
  reviewNotes: string;
  now?: string;
}

function assertIsoTimestamp(value: string, fieldName: string): void {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new OutcomesDomainError(
      'INVALID_TIMESTAMP',
      `${fieldName} must be a valid ISO-8601 timestamp`,
      422,
    );
  }
}

function assertZeroExternalOrLedgerMutation(opts: {
  externalSend?: boolean;
  mutateOriginalLedger?: boolean;
}): void {
  if (opts.externalSend === true) {
    throw new OutcomesDomainError(
      'EXTERNAL_SEND_FORBIDDEN',
      'External customer messaging or auto-send is strictly forbidden for internal outcomes',
      403,
    );
  }
  if (opts.mutateOriginalLedger === true) {
    throw new OutcomesDomainError(
      'ORIGINAL_LEDGER_MUTATION_FORBIDDEN',
      'Outcome tracking must never mutate the original business ledger (separate approval required)',
      403,
    );
  }
}

function computeCriticalPath(packages: EngineeringReturnPackageInput[]): {
  topologicalOrder: string[];
  criticalPathPackageIds: string[];
  criticalPathCalendarDays: number;
  criticalPathPersonDays: number;
  totalPersonDays: number;
} {
  const byId = new Map<string, EngineeringReturnPackageInput>();
  for (const pkg of packages) {
    if (byId.has(pkg.packageId)) {
      throw new OutcomesDomainError(
        'DUPLICATE_PACKAGE_ID',
        `Duplicate packageId "${pkg.packageId}" in requirement split`,
        422,
      );
    }
    byId.set(pkg.packageId, pkg);
  }

  // Validate dependency references
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const pkg of packages) {
    inDegree.set(pkg.packageId, 0);
    dependents.set(pkg.packageId, []);
  }
  for (const pkg of packages) {
    for (const depId of pkg.dependsOnPackageIds) {
      if (!byId.has(depId)) {
        throw new OutcomesDomainError(
          'UNKNOWN_PACKAGE_DEPENDENCY',
          `Package "${pkg.packageId}" depends on unknown package "${depId}"`,
          422,
        );
      }
      if (depId === pkg.packageId) {
        throw new OutcomesDomainError(
          'PACKAGE_DEPENDENCY_CYCLE',
          `Package "${pkg.packageId}" cannot depend on itself`,
          422,
        );
      }
      inDegree.set(pkg.packageId, (inDegree.get(pkg.packageId) ?? 0) + 1);
      dependents.get(depId)!.push(pkg.packageId);
    }
  }

  // Deterministic Kahn's topological sort
  const queue = packages
    .filter((p) => (inDegree.get(p.packageId) ?? 0) === 0)
    .map((p) => p.packageId)
    .sort((a, b) => a.localeCompare(b));

  const topologicalOrder: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    topologicalOrder.push(current);
    const nextIds = (dependents.get(current) ?? []).sort((a, b) =>
      a.localeCompare(b),
    );
    for (const nextId of nextIds) {
      const deg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, deg);
      if (deg === 0) {
        queue.push(nextId);
        queue.sort((a, b) => a.localeCompare(b));
      }
    }
  }

  if (topologicalOrder.length !== packages.length) {
    throw new OutcomesDomainError(
      'PACKAGE_DEPENDENCY_CYCLE',
      'Engineering requirement package graph contains a dependency cycle',
      422,
    );
  }

  // Longest path by calendarDaysAssumption
  const distCalendar = new Map<string, number>();
  const distPerson = new Map<string, number>();
  const prevNode = new Map<string, string | null>();

  for (const pkgId of topologicalOrder) {
    const pkg = byId.get(pkgId)!;
    let bestPred: string | null = null;
    let bestPredCal = 0;
    let bestPredPerson = 0;
    for (const depId of pkg.dependsOnPackageIds) {
      const candCal = distCalendar.get(depId) ?? 0;
      const candPerson = distPerson.get(depId) ?? 0;
      if (
        candCal > bestPredCal ||
        (candCal === bestPredCal && candPerson > bestPredPerson)
      ) {
        bestPred = depId;
        bestPredCal = candCal;
        bestPredPerson = candPerson;
      }
    }
    distCalendar.set(pkgId, bestPredCal + pkg.calendarDaysAssumption);
    distPerson.set(pkgId, bestPredPerson + pkg.estimatedPersonDays);
    prevNode.set(pkgId, bestPred);
  }

  let endPkgId = topologicalOrder[0]!;
  let maxCal = -1;
  let maxPerson = -1;
  for (const pkgId of topologicalOrder) {
    const cal = distCalendar.get(pkgId) ?? 0;
    const per = distPerson.get(pkgId) ?? 0;
    if (cal > maxCal || (cal === maxCal && per > maxPerson)) {
      maxCal = cal;
      maxPerson = per;
      endPkgId = pkgId;
    }
  }

  const criticalPathPackageIds: string[] = [];
  let cursor: string | null = endPkgId;
  while (cursor) {
    criticalPathPackageIds.unshift(cursor);
    cursor = prevNode.get(cursor) ?? null;
  }

  const totalPersonDays = packages.reduce(
    (sum, p) => sum + p.estimatedPersonDays,
    0,
  );

  return {
    topologicalOrder,
    criticalPathPackageIds,
    criticalPathCalendarDays: maxCal,
    criticalPathPersonDays: maxPerson,
    totalPersonDays,
  };
}

export class OutcomesP1Service {
  private readonly outcomes = new Map<string, ManagedOutcomeRecord>();
  private readonly uniqueKeyToOutcomeId = new Map<string, string>();
  private readonly eodCloseouts = new Map<string, EodThreeItemCloseoutRecord>();
  private readonly requirementSplits = new Map<string, RequirementSplitRecord>();
  private readonly tenantVersions = new Map<string, number>();

  getTenantVersion(tenantId: string): number {
    return this.tenantVersions.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.tenantVersions.set(tenantId, next);
    return next;
  }

  private buildUniqueKey(
    tenantId: string,
    sourceKind: WorkOutcomeRecord['sourceKind'],
    sourceId: string,
    sourceVersion: number,
    nextStepKey: string,
  ): string {
    return `${tenantId}|${sourceKind}|${sourceId}|v${sourceVersion}|${nextStepKey.trim()}`;
  }

  private makeSnapshot(
    managed: ManagedOutcomeRecord,
    actorId: string,
    reason: string,
    now: string,
  ): OutcomeVersionSnapshot {
    const digest = sha256Hex(
      JSON.stringify({
        outcomeId: managed.record.outcomeId,
        version: managed.version,
        status: managed.record.status,
        lifecycleState: managed.lifecycleState,
        title: managed.record.title,
        summary: managed.record.summary,
        followUpDueAt: managed.record.followUpDueAt,
        sourceVersion: managed.sourceVersion,
        sourceDigestSha256: managed.sourceDigestSha256,
      }),
    );
    return {
      version: managed.version,
      status: managed.record.status,
      lifecycleState: managed.lifecycleState,
      title: managed.record.title,
      summary: managed.record.summary,
      followUpDueAt: managed.record.followUpDueAt,
      snapshotDigestSha256: digest,
      capturedAt: now,
      capturedByActorId: actorId,
      reason,
    };
  }

  /**
   * US-051: Create a unique internal next-step outcome after a valid delivery.
   * Zero customer messages and zero mutation of original business ledger.
   */
  createOutcomeNextStep(
    input: CreateOutcomeNextStepInput,
  ): { outcome: ManagedOutcomeRecord; tenantVersion: number } {
    assertZeroExternalOrLedgerMutation({
      externalSend: input.externalSend,
      mutateOriginalLedger: input.mutateOriginalLedger,
    });

    if (!Number.isInteger(input.sourceVersion) || input.sourceVersion < 1) {
      throw new OutcomesDomainError(
        'INVALID_SOURCE_VERSION',
        'sourceVersion must be a positive integer pointing to a valid delivery version',
        422,
      );
    }

    if (!input.nextStepKey || input.nextStepKey.trim().length === 0) {
      throw new OutcomesDomainError(
        'MISSING_NEXT_STEP_KEY',
        'nextStepKey is required to enforce unique internal next-step generation',
        422,
      );
    }

    const uniqueKey = this.buildUniqueKey(
      input.tenantId,
      input.sourceKind,
      input.sourceId,
      input.sourceVersion,
      input.nextStepKey,
    );
    const existingId = this.uniqueKeyToOutcomeId.get(uniqueKey);
    if (existingId) {
      throw new OutcomesDomainError(
        'DUPLICATE_OUTCOME_NEXT_STEP',
        `Unique internal next-step already exists (${existingId}) for this delivery version`,
        409,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');
    if (input.followUpDueAt) {
      assertIsoTimestamp(input.followUpDueAt, 'followUpDueAt');
    }

    const outcomeId =
      input.outcomeId ?? `out_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    if (this.outcomes.has(outcomeId)) {
      throw new OutcomesDomainError(
        'DUPLICATE_OUTCOME_ID',
        `Outcome "${outcomeId}" already exists`,
        409,
      );
    }

    const record = WorkOutcomeRecordSchema.parse({
      outcomeId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      ownerActorId: input.ownerActorId,
      title: input.title,
      summary: input.summary,
      status: 'open_followup',
      followUpDueAt: input.followUpDueAt ?? null,
      externalAutoSendBlocked: true,
      createdAt: now,
      updatedAt: now,
    });

    const sourceDigestSha256 =
      input.sourceDigestSha256 ??
      sha256Hex(`${input.sourceKind}:${input.sourceId}:v${input.sourceVersion}`);

    const managed: ManagedOutcomeRecord = {
      record,
      version: 1,
      nextStepKey: input.nextStepKey.trim(),
      sourceVersion: input.sourceVersion,
      sourceDigestSha256,
      lifecycleState: 'active',
      inActiveTodoList: true,
      dualDeviceVisible: true,
      separateBusinessClosureRequired: true,
      originalLedgerMutationsCount: 0,
      customerMessagesSent: 0,
      originalLedgerDigestSha256: input.originalLedgerDigestSha256 ?? null,
      pauseReviewerActorId: null,
      pauseReviewDueAt: null,
      pauseReason: null,
      terminatedAt: null,
      terminatedByActorId: null,
      terminationReason: null,
      reopenedFromVersion: null,
      reopenVerifiedAt: null,
      reopenVerifiedByActorId: null,
      priorVersions: [],
      followUpHistory: [],
    };

    this.outcomes.set(outcomeId, managed);
    this.uniqueKeyToOutcomeId.set(uniqueKey, outcomeId);
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { outcome: structuredClone(managed), tenantVersion };
  }

  /**
   * US-052: Record follow-up result without mutating original business ledger.
   * - `completed`: exits active todo list with traceable basis.
   * - `needs_evidence`: returns to original task (`sourceId`).
   * - `deferred`: requires explicit new review date (`newReviewDueAt`).
   */
  recordFollowUpResult(
    input: RecordFollowUpInput,
  ): { outcome: ManagedOutcomeRecord; entry: OutcomeFollowUpEntry; tenantVersion: number } {
    assertZeroExternalOrLedgerMutation({
      externalSend: input.externalSend,
      mutateOriginalLedger: input.mutateOriginalLedger,
    });

    const managed = this.outcomes.get(input.outcomeId);
    if (!managed || managed.record.tenantId !== input.tenantId) {
      throw new OutcomesDomainError(
        'OUTCOME_NOT_FOUND',
        `Outcome "${input.outcomeId}" not found`,
        404,
      );
    }

    if (managed.lifecycleState === 'terminated') {
      throw new OutcomesDomainError(
        'OUTCOME_TERMINATED',
        'Cannot record follow-up on a terminated outcome; reopen first after re-verifying auth and evidence',
        409,
      );
    }

    if (
      managed.originalLedgerDigestSha256 &&
      input.currentOriginalLedgerDigestSha256 &&
      input.currentOriginalLedgerDigestSha256 !==
        managed.originalLedgerDigestSha256
    ) {
      throw new OutcomesDomainError(
        'ORIGINAL_LEDGER_MUTATION_DETECTED',
        'Original business ledger digest changed unexpectedly; follow-up tracking must not mutate original ledger',
        409,
      );
    }

    const basisSummary = input.basisSummary.trim();
    if (basisSummary.length === 0) {
      throw new OutcomesDomainError(
        'MISSING_BASIS_SUMMARY',
        'Follow-up result requires a traceable basisSummary',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    if (input.resultKind === 'deferred') {
      if (!input.newReviewDueAt || input.newReviewDueAt.trim().length === 0) {
        throw new OutcomesDomainError(
          'DEFER_REQUIRES_NEW_REVIEW_DATE',
          'Deferring a follow-up requires an explicit newReviewDueAt date',
          422,
        );
      }
      assertIsoTimestamp(input.newReviewDueAt, 'newReviewDueAt');
    }

    managed.priorVersions.push(
      this.makeSnapshot(
        managed,
        input.actorId,
        `followup:${input.resultKind}`,
        now,
      ),
    );
    managed.version += 1;

    const entry: OutcomeFollowUpEntry = {
      entryId: `fup_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      outcomeVersion: managed.version,
      resultKind: input.resultKind,
      basisSummary,
      evidenceRefs: [...(input.evidenceRefs ?? [])],
      returnedToSourceId:
        input.resultKind === 'needs_evidence' ? managed.record.sourceId : null,
      newReviewDueAt:
        input.resultKind === 'deferred' ? input.newReviewDueAt! : null,
      recordedByActorId: input.actorId,
      recordedAt: now,
      originalLedgerMutationsCount: 0,
    };

    if (input.resultKind === 'completed') {
      managed.record = WorkOutcomeRecordSchema.parse({
        ...managed.record,
        status: 'completed',
        updatedAt: now,
      });
      managed.lifecycleState = 'completed';
      managed.inActiveTodoList = false;
    } else if (input.resultKind === 'needs_evidence') {
      managed.record = WorkOutcomeRecordSchema.parse({
        ...managed.record,
        status: 'awaiting_confirmation',
        updatedAt: now,
      });
      managed.lifecycleState = 'active';
      managed.inActiveTodoList = true;
    } else {
      managed.record = WorkOutcomeRecordSchema.parse({
        ...managed.record,
        status: 'open_followup',
        followUpDueAt: input.newReviewDueAt!,
        updatedAt: now,
      });
      managed.lifecycleState = 'active';
      managed.inActiveTodoList = true;
    }

    managed.followUpHistory.push(entry);
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return {
      outcome: structuredClone(managed),
      entry: structuredClone(entry),
      tenantVersion,
    };
  }

  /**
   * US-053: Pause outcome with mandatory reviewer & review date while preserving prior version.
   */
  pauseOutcome(
    input: PauseOutcomeInput,
  ): { outcome: ManagedOutcomeRecord; tenantVersion: number } {
    const managed = this.outcomes.get(input.outcomeId);
    if (!managed || managed.record.tenantId !== input.tenantId) {
      throw new OutcomesDomainError(
        'OUTCOME_NOT_FOUND',
        `Outcome "${input.outcomeId}" not found`,
        404,
      );
    }

    if (managed.lifecycleState === 'terminated') {
      throw new OutcomesDomainError(
        'OUTCOME_ALREADY_TERMINATED',
        'Cannot pause a terminated outcome',
        409,
      );
    }

    if (
      !input.reviewerActorId ||
      input.reviewerActorId.trim().length < 3 ||
      !input.reviewDueAt ||
      input.reviewDueAt.trim().length === 0
    ) {
      throw new OutcomesDomainError(
        'PAUSE_REQUIRES_REVIEWER_AND_DATE',
        'Pausing an outcome requires an explicit reviewerActorId and reviewDueAt date',
        422,
      );
    }
    assertIsoTimestamp(input.reviewDueAt, 'reviewDueAt');

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    managed.priorVersions.push(
      this.makeSnapshot(managed, input.actorId, `pause:${input.reason}`, now),
    );
    managed.version += 1;
    managed.lifecycleState = 'paused';
    managed.inActiveTodoList = false;
    managed.pauseReviewerActorId = input.reviewerActorId.trim();
    managed.pauseReviewDueAt = input.reviewDueAt;
    managed.pauseReason = input.reason.trim();
    managed.record = WorkOutcomeRecordSchema.parse({
      ...managed.record,
      status: 'awaiting_confirmation',
      followUpDueAt: input.reviewDueAt,
      updatedAt: now,
    });

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { outcome: structuredClone(managed), tenantVersion };
  }

  /**
   * US-053: Terminate outcome, moving it out of active lists while preserving complete history.
   */
  terminateOutcome(
    input: TerminateOutcomeInput,
  ): { outcome: ManagedOutcomeRecord; tenantVersion: number } {
    const managed = this.outcomes.get(input.outcomeId);
    if (!managed || managed.record.tenantId !== input.tenantId) {
      throw new OutcomesDomainError(
        'OUTCOME_NOT_FOUND',
        `Outcome "${input.outcomeId}" not found`,
        404,
      );
    }

    if (!input.reason || input.reason.trim().length === 0) {
      throw new OutcomesDomainError(
        'TERMINATE_REQUIRES_REASON',
        'Terminating an outcome requires an explicit reason',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    managed.priorVersions.push(
      this.makeSnapshot(
        managed,
        input.actorId,
        `terminate:${input.reason}`,
        now,
      ),
    );
    managed.version += 1;
    managed.lifecycleState = 'terminated';
    managed.inActiveTodoList = false;
    managed.terminatedAt = now;
    managed.terminatedByActorId = input.actorId;
    managed.terminationReason = input.reason.trim();
    managed.record = WorkOutcomeRecordSchema.parse({
      ...managed.record,
      status: 'archived',
      updatedAt: now,
    });

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { outcome: structuredClone(managed), tenantVersion };
  }

  /**
   * US-053: Reopen a paused/terminated/completed outcome ONLY after re-verifying
   * both actor authorization AND evidence validity, while preserving all prior versions.
   */
  reopenOutcome(
    input: ReopenOutcomeInput,
  ): { outcome: ManagedOutcomeRecord; tenantVersion: number } {
    const managed = this.outcomes.get(input.outcomeId);
    if (!managed || managed.record.tenantId !== input.tenantId) {
      throw new OutcomesDomainError(
        'OUTCOME_NOT_FOUND',
        `Outcome "${input.outcomeId}" not found`,
        404,
      );
    }

    if (managed.lifecycleState === 'active') {
      throw new OutcomesDomainError(
        'OUTCOME_ALREADY_ACTIVE',
        'Outcome is already active and does not need reopening',
        409,
      );
    }

    if (!input.actorAuthorized) {
      throw new OutcomesDomainError(
        'REOPEN_AUTH_VERIFICATION_FAILED',
        'Reopening an outcome requires re-verified actor authorization',
        403,
      );
    }

    if (!input.evidenceValid) {
      throw new OutcomesDomainError(
        'REOPEN_EVIDENCE_INVALIDATED',
        'Reopening blocked: underlying evidence is stale or invalid and must be re-verified first',
        409,
      );
    }

    if (
      !Number.isInteger(input.verifiedSourceVersion) ||
      input.verifiedSourceVersion < managed.sourceVersion
    ) {
      throw new OutcomesDomainError(
        'REOPEN_STALE_SOURCE_VERSION',
        'verifiedSourceVersion cannot regress below prior sourceVersion',
        409,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    const priorVersionNumber = managed.version;
    managed.priorVersions.push(
      this.makeSnapshot(managed, input.actorId, `reopen:${input.reason}`, now),
    );
    managed.version += 1;
    managed.sourceVersion = input.verifiedSourceVersion;
    managed.sourceDigestSha256 = input.verifiedSourceDigestSha256;
    managed.lifecycleState = 'active';
    managed.inActiveTodoList = true;
    managed.reopenedFromVersion = priorVersionNumber;
    managed.reopenVerifiedAt = now;
    managed.reopenVerifiedByActorId = input.actorId;
    managed.pauseReviewerActorId = null;
    managed.pauseReviewDueAt = null;
    managed.pauseReason = null;
    managed.record = WorkOutcomeRecordSchema.parse({
      ...managed.record,
      status: 'open_followup',
      updatedAt: now,
    });

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { outcome: structuredClone(managed), tenantVersion };
  }

  /**
   * US-114: End-of-day 3-item closeout linked to US-084 preview conversion & US-050/051 outcomes.
   * Distinguishes signed-off, awaiting-evidence, and undispatched draft; computes exact created
   * work-item count and next-day todo list (ONLY unresolved work items), traceable back to original minutes.
   */
  createEodThreeItemCloseout(
    input: CreateEodCloseoutInput,
  ): { closeout: EodThreeItemCloseoutRecord; tenantVersion: number } {
    assertZeroExternalOrLedgerMutation({ externalSend: input.externalSend });

    // Validate US-084 source preview conversion contract
    const conversion = SessionPreviewConversionSchema.parse(
      input.sourceConversion,
    );
    if (conversion.tenantId !== input.tenantId) {
      throw new OutcomesDomainError(
        'TENANT_MISMATCH',
        'sourceConversion belongs to a different tenant',
        403,
      );
    }

    if (input.items.length !== conversion.previewCount) {
      throw new OutcomesDomainError(
        'EOD_ITEM_COUNT_MISMATCH',
        `EOD closeout must account for all ${conversion.previewCount} morning preview items (received ${input.items.length})`,
        422,
      );
    }

    const conversionTargetMap = new Map(
      conversion.targets.map((t) => [t.previewId, t]),
    );

    const signedOffItems: EodMorningItemInput[] = [];
    const awaitingEvidenceItems: EodMorningItemInput[] = [];
    const undispatchedDraftItems: EodMorningItemInput[] = [];
    const nextDayTodoItems: EodMorningItemInput[] = [];
    const adoptionRecords: EodAdoptionLink[] = [];

    for (const item of input.items) {
      const target = conversionTargetMap.get(item.previewId);
      if (!target) {
        throw new OutcomesDomainError(
          'UNKNOWN_PREVIEW_ITEM',
          `Morning item "${item.previewId}" does not exist in US-084 conversion "${conversion.conversionId}"`,
          422,
        );
      }
      if (target.disposition !== item.disposition) {
        throw new OutcomesDomainError(
          'DISPOSITION_MISMATCH',
          `Morning item "${item.previewId}" disposition "${item.disposition}" does not match conversion "${target.disposition}"`,
          422,
        );
      }
      if (
        item.disposition === 'draft' &&
        item.eodStatus !== 'undispatched_draft'
      ) {
        throw new OutcomesDomainError(
          'DRAFT_CANNOT_BE_SIGNED_OFF_OR_ACTIVE',
          `Undispatched draft "${item.previewId}" must remain undispatched_draft (never silently promoted)`,
          422,
        );
      }
      if (
        item.disposition === 'work_item' &&
        item.eodStatus === 'undispatched_draft'
      ) {
        throw new OutcomesDomainError(
          'WORK_ITEM_CANNOT_BE_UNDISPATCHED_DRAFT',
          `Created work item "${item.previewId}" cannot be classified as undispatched_draft`,
          422,
        );
      }
      if (item.outcomeId) {
        const linked = this.outcomes.get(item.outcomeId);
        if (!linked || linked.record.tenantId !== input.tenantId) {
          throw new OutcomesDomainError(
            'LINKED_OUTCOME_NOT_FOUND',
            `Linked US-050/051 outcome "${item.outcomeId}" not found`,
            404,
          );
        }
      }

      let entersNextDayTodo = false;
      if (item.eodStatus === 'signed_off') {
        signedOffItems.push(item);
      } else if (item.eodStatus === 'awaiting_evidence') {
        awaitingEvidenceItems.push(item);
        nextDayTodoItems.push(item);
        entersNextDayTodo = true;
      } else {
        undispatchedDraftItems.push(item);
      }

      adoptionRecords.push({
        previewId: item.previewId,
        targetId: item.targetId,
        outcomeId: item.outcomeId ?? null,
        disposition: item.disposition,
        eodStatus: item.eodStatus,
        adoptedFromMinutesExcerpt: item.adoptedFromMinutesExcerpt,
        entersNextDayTodo,
      });
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    const closeoutId =
      input.closeoutId ?? `eod_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    const closeout: EodThreeItemCloseoutRecord = {
      closeoutId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      actorId: input.actorId,
      businessDate: input.businessDate,
      sourceConversionId: conversion.conversionId,
      sourceConversationId: conversion.conversationId,
      originalMinutesId: input.originalMinutesId,
      originalMinutesVersion: input.originalMinutesVersion,
      originalMinutesDigestSha256: input.originalMinutesDigestSha256,
      totalMorningItems: input.items.length,
      signedOffItems,
      awaitingEvidenceItems,
      undispatchedDraftItems,
      createdWorkItemCount: conversion.createdWorkItemCount,
      undispatchedDraftCount: conversion.createdDraftCount,
      nextDayTodoItems,
      adoptionRecords,
      externalAutoSendBlocked: true,
      originalLedgerMutationsCount: 0,
      createdAt: now,
    };

    this.eodCloseouts.set(closeoutId, closeout);
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { closeout: structuredClone(closeout), tenantVersion };
  }

  /**
   * US-130: Split an engineering requirement into independent return packages.
   * Enforces:
   * - Exactly ONE contract maintainer package; other packages wait for frozen contract.
   * - Acyclic DAG + deterministic critical path + person-days vs calendar-days assumptions.
   * - Review-only: missing evidence never infers external tool completion.
   */
  splitEngineeringRequirement(
    input: CreateRequirementSplitInput,
  ): { split: RequirementSplitRecord; tenantVersion: number } {
    if (input.packages.length < 2) {
      throw new OutcomesDomainError(
        'INSUFFICIENT_PACKAGES',
        'Engineering requirement split requires at least 2 packages (1 contract maintainer + >=1 return package)',
        422,
      );
    }

    const contractMaintainers = input.packages.filter(
      (p) => p.roleKind === 'contract_maintainer',
    );
    if (contractMaintainers.length !== 1) {
      throw new OutcomesDomainError(
        'SINGLE_CONTRACT_MAINTAINER_REQUIRED',
        `Requirement split must have exactly 1 contract_maintainer package (received ${contractMaintainers.length})`,
        422,
      );
    }
    const contractPkg = contractMaintainers[0]!;

    for (const pkg of input.packages) {
      if (
        pkg.inputs.length === 0 ||
        pkg.outputs.length === 0 ||
        pkg.acceptanceCriteria.length === 0
      ) {
        throw new OutcomesDomainError(
          'INCOMPLETE_PACKAGE_SPEC',
          `Package "${pkg.packageId}" must declare non-empty inputs, outputs, and acceptanceCriteria`,
          422,
        );
      }
      if (pkg.estimatedPersonDays <= 0 || pkg.calendarDaysAssumption <= 0) {
        throw new OutcomesDomainError(
          'INVALID_EFFORT_ESTIMATE',
          `Package "${pkg.packageId}" must declare positive estimatedPersonDays and calendarDaysAssumption`,
          422,
        );
      }
    }

    const pathMetrics = computeCriticalPath(input.packages);
    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    const splitId =
      input.splitId ?? `reqsplit_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    if (this.requirementSplits.has(splitId)) {
      throw new OutcomesDomainError(
        'DUPLICATE_SPLIT_ID',
        `Requirement split "${splitId}" already exists`,
        409,
      );
    }

    const managedPackages: ManagedEngineeringReturnPackage[] =
      input.packages.map((pkg) => ({
        ...pkg,
        inputs: [...pkg.inputs],
        outputs: [...pkg.outputs],
        dependsOnPackageIds: [...pkg.dependsOnPackageIds],
        acceptanceCriteria: [...pkg.acceptanceCriteria],
        status:
          pkg.roleKind === 'contract_maintainer'
            ? 'contract_draft'
            : 'waiting_contract_freeze',
        contractFrozen: false,
        frozenContractDigestSha256: null,
        reviewEvidenceDigestSha256: null,
        reviewedByActorId: null,
        reviewedAt: null,
        inferredExternalCompletion: false,
      }));

    const optRecord = ExtendedLifecycleOptRecordSchema.parse({
      recordId: `opt_${splitId}`,
      tenantId: input.tenantId,
      usId: 'US-130',
      category: 'opt_enhancement',
      explicitOptIn: true,
      nonDestructive: true,
      auditSummary: `Split "${input.requirementTitle}" into ${managedPackages.length} packages; single contract maintainer=${contractPkg.ownerActorId}; criticalPath=${pathMetrics.criticalPathPackageIds.join('->')}`,
      recordedAt: now,
    });

    const split: RequirementSplitRecord = {
      splitId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      requirementId: input.requirementId,
      requirementTitle: input.requirementTitle,
      version: 1,
      contractMaintainerPackageId: contractPkg.packageId,
      contractMaintainerActorId: contractPkg.ownerActorId,
      contractFrozen: false,
      frozenContractDigestSha256: null,
      packages: managedPackages,
      topologicalOrder: pathMetrics.topologicalOrder,
      criticalPathPackageIds: pathMetrics.criticalPathPackageIds,
      criticalPathCalendarDays: pathMetrics.criticalPathCalendarDays,
      criticalPathPersonDays: pathMetrics.criticalPathPersonDays,
      totalPersonDays: pathMetrics.totalPersonDays,
      calendarAssumptionNote: input.calendarAssumptionNote,
      reviewOnlyMode: true,
      engineeringExecutionForbidden: true,
      inferredExternalCompletion: false,
      optRecord,
      createdByActorId: input.createdByActorId,
      createdAt: now,
      updatedAt: now,
    };

    this.requirementSplits.set(splitId, split);
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { split: structuredClone(split), tenantVersion };
  }

  /**
   * US-130: Only the designated single contract maintainer may freeze the contract version,
   * unblocking waiting implementation packages into `ready_for_return`.
   */
  freezeRequirementContract(
    input: FreezeContractInput,
  ): { split: RequirementSplitRecord; tenantVersion: number } {
    const split = this.requirementSplits.get(input.splitId);
    if (!split || split.tenantId !== input.tenantId) {
      throw new OutcomesDomainError(
        'SPLIT_NOT_FOUND',
        `Requirement split "${input.splitId}" not found`,
        404,
      );
    }

    if (input.actorId !== split.contractMaintainerActorId) {
      throw new OutcomesDomainError(
        'CONTRACT_MAINTAINER_ONLY',
        `Only designated contract maintainer "${split.contractMaintainerActorId}" can freeze the contract`,
        403,
      );
    }

    if (!/^[a-f0-9]{64}$/.test(input.contractDigestSha256)) {
      throw new OutcomesDomainError(
        'INVALID_CONTRACT_DIGEST',
        'contractDigestSha256 must be a valid 64-char hex SHA-256 digest',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    split.contractFrozen = true;
    split.frozenContractDigestSha256 = input.contractDigestSha256;
    split.version += 1;
    split.updatedAt = now;

    for (const pkg of split.packages) {
      pkg.contractFrozen = true;
      pkg.frozenContractDigestSha256 = input.contractDigestSha256;
      if (pkg.packageId === split.contractMaintainerPackageId) {
        pkg.status = 'contract_frozen';
      } else if (pkg.status === 'waiting_contract_freeze') {
        pkg.status = 'ready_for_return';
      }
    }

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { split: structuredClone(split), tenantVersion };
  }

  /**
   * US-130: Review an independent return package.
   * - Blocked if contract is not yet frozen (`409 CONTRACT_NOT_FROZEN`).
   * - Missing evidence digest keeps package in `pending_evidence` (never infers external completion!).
   */
  submitPackageReturnReview(
    input: SubmitPackageReviewInput,
  ): {
    split: RequirementSplitRecord;
    reviewedPackage: ManagedEngineeringReturnPackage;
    tenantVersion: number;
  } {
    const split = this.requirementSplits.get(input.splitId);
    if (!split || split.tenantId !== input.tenantId) {
      throw new OutcomesDomainError(
        'SPLIT_NOT_FOUND',
        `Requirement split "${input.splitId}" not found`,
        404,
      );
    }

    const pkg = split.packages.find((p) => p.packageId === input.packageId);
    if (!pkg) {
      throw new OutcomesDomainError(
        'PACKAGE_NOT_FOUND',
        `Package "${input.packageId}" not found in split "${input.splitId}"`,
        404,
      );
    }

    if (
      pkg.roleKind === 'implementation_package' &&
      !split.contractFrozen
    ) {
      throw new OutcomesDomainError(
        'CONTRACT_NOT_FROZEN',
        `Package "${pkg.packageId}" is waiting for frozen contract from "${split.contractMaintainerPackageId}"`,
        409,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    split.version += 1;
    split.updatedAt = now;

    if (!input.reviewEvidenceDigestSha256) {
      // US-130 invariant: missing evidence NEVER infers completion in external tool
      pkg.status = 'pending_evidence';
      pkg.reviewEvidenceDigestSha256 = null;
      pkg.reviewedByActorId = input.reviewerActorId;
      pkg.reviewedAt = now;
      pkg.inferredExternalCompletion = false;
    } else {
      if (!/^[a-f0-9]{64}$/.test(input.reviewEvidenceDigestSha256)) {
        throw new OutcomesDomainError(
          'INVALID_EVIDENCE_DIGEST',
          'reviewEvidenceDigestSha256 must be a valid 64-char hex SHA-256 digest',
          422,
        );
      }
      pkg.status = 'reviewed_accepted';
      pkg.reviewEvidenceDigestSha256 = input.reviewEvidenceDigestSha256;
      pkg.reviewedByActorId = input.reviewerActorId;
      pkg.reviewedAt = now;
      pkg.inferredExternalCompletion = false;
    }

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return {
      split: structuredClone(split),
      reviewedPackage: structuredClone(pkg),
      tenantVersion,
    };
  }

  getOutcome(tenantId: string, outcomeId: string): ManagedOutcomeRecord | null {
    const found = this.outcomes.get(outcomeId);
    if (!found || found.record.tenantId !== tenantId) return null;
    return structuredClone(found);
  }

  listOutcomes(
    tenantId: string,
    allowedProjectIds?: readonly string[],
  ): ManagedOutcomeRecord[] {
    return Array.from(this.outcomes.values())
      .filter((o) => {
        if (o.record.tenantId !== tenantId) return false;
        if (
          allowedProjectIds &&
          !allowedProjectIds.includes(o.record.projectId)
        ) {
          return false;
        }
        return true;
      })
      .map((o) => structuredClone(o));
  }

  getEodCloseout(
    tenantId: string,
    closeoutId: string,
  ): EodThreeItemCloseoutRecord | null {
    const found = this.eodCloseouts.get(closeoutId);
    if (!found || found.tenantId !== tenantId) return null;
    return structuredClone(found);
  }

  listEodCloseouts(
    tenantId: string,
    allowedProjectIds?: readonly string[],
  ): EodThreeItemCloseoutRecord[] {
    return Array.from(this.eodCloseouts.values())
      .filter((c) => {
        if (c.tenantId !== tenantId) return false;
        if (allowedProjectIds && !allowedProjectIds.includes(c.projectId)) {
          return false;
        }
        return true;
      })
      .map((c) => structuredClone(c));
  }

  getRequirementSplit(
    tenantId: string,
    splitId: string,
  ): RequirementSplitRecord | null {
    const found = this.requirementSplits.get(splitId);
    if (!found || found.tenantId !== tenantId) return null;
    return structuredClone(found);
  }

  listRequirementSplits(
    tenantId: string,
    allowedProjectIds?: readonly string[],
  ): RequirementSplitRecord[] {
    return Array.from(this.requirementSplits.values())
      .filter((s) => {
        if (s.tenantId !== tenantId) return false;
        if (allowedProjectIds && !allowedProjectIds.includes(s.projectId)) {
          return false;
        }
        return true;
      })
      .map((s) => structuredClone(s));
  }
}

declare global {
  var __opcorbitOutcomesP1Service: OutcomesP1Service | undefined;
}

export function getOutcomesP1Service(): OutcomesP1Service {
  if (!globalThis.__opcorbitOutcomesP1Service) {
    globalThis.__opcorbitOutcomesP1Service = new OutcomesP1Service();
  }
  return globalThis.__opcorbitOutcomesP1Service;
}

export function resetOutcomesP1Service(): OutcomesP1Service {
  globalThis.__opcorbitOutcomesP1Service = new OutcomesP1Service();
  return globalThis.__opcorbitOutcomesP1Service;
}
