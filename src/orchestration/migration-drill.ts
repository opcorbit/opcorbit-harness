import { createHash, randomUUID } from 'node:crypto';
import {
  RetainToolHandoffSchema,
  type RetainToolHandoff,
} from '@contracts/extended-w3';

/**
 * Wave 3 · Slot 1 (`O`) — Paused-Task Takeover (`P10`), Per-Category Readiness (`P10`),
 * and Controlled Category Migration & Reverse Rollback Drill (`L2`).
 *
 * Covers:
 * - US-113: Takeover ONE paused/stopped task from Orca (blocks when external tool still running or
 *           in-flight > 0, enforces single linked matter & blocks duplicate registration, distinguishes
 *           relayed vs verified conclusions, requires separate scoped new-side authorization,
 *           preserves old-tool handoff checkpoint, separates completion from return-to-origin).
 * - US-115: Per-category migration readiness assessment (computes e.g. 3/5 independent completion,
 *           per-sample traceability to return steps, blocking reasons, manual effort minutes,
 *           recommends migration ONLY for independently signed-off categories while retaining others).
 * - US-164: Controlled category migration & reverse rollback drill (synthetic-only, old client running
 *           or uncleared in-flight keeps new side read-only and blocks takeover, requires explicit
 *           stop-dispatch proof + separate takeover approval with atomic generation epoch switch,
 *           audited reverse rollback back to original tool, cross-side business-key deduplication
 *           proving event E processed once even after forward/reverse handover + restart replay
 *           with zero dropped pending todos).
 */

export class MigrationDrillError extends Error {
  readonly code: string;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422 = 422,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'MigrationDrillError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function assertIsoTimestamp(value: string, fieldName: string): void {
  if (Number.isNaN(Date.parse(value))) {
    throw new MigrationDrillError(
      'INVALID_TIMESTAMP',
      `${fieldName} must be a valid ISO-8601 timestamp`,
      422,
    );
  }
}

// ---------------------------------------------------------------------------
// US-113: Takeover ONE paused/stopped external task
// ---------------------------------------------------------------------------

export interface ImportedConclusionItem {
  conclusionId: string;
  text: string;
  epistemicStatus: 'relayed_unverified' | 'verified_with_evidence';
  evidenceRef: string | null;
}

export interface TakeoverPausedTaskInput {
  takeoverId?: string;
  tenantId: string;
  projectId: string;
  sourceTool: 'orca' | 'external_tool';
  sourceTaskKey: string;
  taskTitle: string;
  externalToolState: 'running' | 'paused_confirmed_stopped' | 'stopped';
  inFlightWorkCount: number;
  fromActorId: string;
  toActorId: string;
  oldToolHandoffPoint: string;
  conclusions: ImportedConclusionItem[];
  newSideAuthorizationGranted: boolean;
  authorizedScopeTask: string;
  now?: string;
}

export interface PausedTaskTakeoverRecord {
  takeoverId: string;
  tenantId: string;
  projectId: string;
  sourceTool: 'orca' | 'external_tool';
  sourceTaskKey: string;
  linkedWorkItemId: string;
  linkedMatterCount: 1;
  taskTitle: string;
  oldToolHandoffPoint: string;
  handoffDigestSha256: string;
  conclusions: ImportedConclusionItem[];
  relayedConclusionCount: number;
  verifiedConclusionCount: number;
  newSideAuthorizationGranted: true;
  authorizedScopeTask: string;
  onlyExecuteScopedTask: true;
  disposition:
    | 'active_scoped_in_workbench'
    | 'completed_in_workbench'
    | 'returned_to_original_tool';
  handoffRecord: RetainToolHandoff;
  version: number;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// US-115: Per-Category Migration Readiness Assessment
// ---------------------------------------------------------------------------

export type MigrationSampleOutcome =
  | 'independently_completed'
  | 'review_only'
  | 'returned_to_origin'
  | 'blocked';

export interface ReadinessSampleInput {
  sampleId: string;
  workCategory: string;
  title: string;
  outcome: MigrationSampleOutcome;
  independentlySignedOff: boolean;
  returnStep: string | null;
  blockingReason: string | null;
  manualMinutesSpent: number;
  inFlightOnOrigin: boolean;
}

export interface CategoryReadinessSummary {
  workCategory: string;
  totalSamples: number;
  independentlyCompletedCount: number;
  reviewOnlyCount: number;
  returnedToOriginCount: number;
  blockedCount: number;
  independentCompletionRate: number;
  totalManualMinutesSpent: number;
  inFlightOnOriginCount: number;
  allIndependentSamplesSignedOff: boolean;
  recommendation: 'eligible_for_migration' | 'retain_in_original_tool';
  recommendationReason: string;
  samples: ReadinessSampleInput[];
}

export interface AssessReadinessInput {
  assessmentId?: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  minIndependentRateForMigration?: number;
  samples: ReadinessSampleInput[];
  now?: string;
}

export interface MigrationReadinessAssessmentRecord {
  assessmentId: string;
  tenantId: string;
  projectId: string;
  assessedByActorId: string;
  totalSamples: number;
  independentlyCompletedCount: number;
  independentRatioLabel: string;
  overallIndependentRate: number;
  eligibleCategories: string[];
  retainedOriginalToolCategories: string[];
  categories: CategoryReadinessSummary[];
  createdAt: string;
}

// ---------------------------------------------------------------------------
// US-164: Controlled Category Migration & Reverse Rollback Drill
// ---------------------------------------------------------------------------

export type ExecutionSide = 'original_tool' | 'new_workbench';

export interface StopDispatchProof {
  proofId: string;
  oldTriggerStopped: true;
  inFlightCleared: true;
  stopWatermarkSeq: number;
  verifiedByActorId: string;
  verifiedAt: string;
  stopProofDigestSha256: string;
}

export interface ProcessedBusinessEventRecord {
  businessKey: string;
  firstProcessedSide: ExecutionSide;
  firstProcessedGeneration: number;
  firstProcessedAt: string;
  executionCount: 1;
  dedupedReplayCount: number;
  lastReplayedAt: string | null;
  workOutcome: MigrationSampleOutcome;
}

export interface PendingMigrationTodo {
  todoId: string;
  businessKey: string;
  title: string;
  status: 'pending' | 'completed';
  ownerSide: ExecutionSide;
}

export interface MigrationGenerationAuditEntry {
  auditId: string;
  action:
    | 'drill_initialized'
    | 'stop_proof_recorded'
    | 'takeover_approved'
    | 'rollback_to_original'
    | 'crash_restart_replayed';
  actorId: string;
  previousGenerationEpoch: number;
  newGenerationEpoch: number;
  previousOwnerSide: ExecutionSide;
  newOwnerSide: ExecutionSide;
  reason: string;
  stateDigestSha256: string;
  handoffRecord: RetainToolHandoff | null;
  at: string;
}

export interface CreateCategoryMigrationDrillInput {
  drillId?: string;
  tenantId: string;
  projectId: string;
  workCategory: string;
  sourceTool: string;
  actorId: string;
  syntheticOnly: boolean;
  oldClientStillRunning: boolean;
  inFlightCleared: boolean;
  initialStopWatermarkSeq?: number;
  initialPendingTodos?: Array<{
    todoId: string;
    businessKey: string;
    title: string;
  }>;
  now?: string;
}

export interface CategoryMigrationDrillRecord {
  drillId: string;
  tenantId: string;
  projectId: string;
  workCategory: string;
  sourceTool: string;
  syntheticOnly: true;
  version: number;
  generationEpoch: number;
  activeOwnerSide: ExecutionSide;
  readOnlySampleMode: boolean;
  oldClientStillRunning: boolean;
  inFlightCleared: boolean;
  stopWatermarkSeq: number;
  stopProof: StopDispatchProof | null;
  takeoverApprovedByActorId: string | null;
  takeoverApprovedAt: string | null;
  rollbackCount: number;
  restartCount: number;
  pendingTodos: PendingMigrationTodo[];
  processedEventsByBusinessKey: Record<string, ProcessedBusinessEventRecord>;
  outcomeBreakdown: Record<MigrationSampleOutcome, number>;
  auditLog: MigrationGenerationAuditEntry[];
  rollbackAuditLog: MigrationGenerationAuditEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface RecordStopProofInput {
  drillId: string;
  tenantId: string;
  actorId: string;
  oldTriggerStopped: boolean;
  inFlightCleared: boolean;
  stopWatermarkSeq: number;
  now?: string;
}

export interface ApproveTakeoverInput {
  drillId: string;
  tenantId: string;
  actorId: string;
  fromActorId: string;
  reason: string;
  now?: string;
}

export interface ProcessCategoryEventInput {
  drillId: string;
  tenantId: string;
  actorId: string;
  side: ExecutionSide;
  businessKey: string;
  expectedGenerationEpoch: number;
  workOutcome?: MigrationSampleOutcome;
  now?: string;
}

export interface ProcessCategoryEventResult {
  drill: CategoryMigrationDrillRecord;
  businessKey: string;
  processedNow: boolean;
  deduped: boolean;
  totalExecutionCountForKey: 1;
  tenantVersion: number;
}

export interface RollbackCategoryInput {
  drillId: string;
  tenantId: string;
  actorId: string;
  returnToActorId: string;
  reason: string;
  now?: string;
}

export interface SimulateRestartReplayInput {
  drillId: string;
  tenantId: string;
  actorId: string;
  replayBusinessKeys: string[];
  now?: string;
}

export interface SimulateRestartReplayResult {
  drill: CategoryMigrationDrillRecord;
  replayedKeys: Array<{
    businessKey: string;
    processedNow: boolean;
    deduped: boolean;
    totalExecutionCountForKey: 1;
  }>;
  pendingTodosPreservedCount: number;
  droppedTodosCount: 0;
  tenantVersion: number;
}

export class MigrationDrillService {
  private readonly takeovers = new Map<string, PausedTaskTakeoverRecord>();
  private readonly uniqueTakeoverKeyToId = new Map<string, string>();
  private readonly readinessAssessments = new Map<
    string,
    MigrationReadinessAssessmentRecord
  >();
  private readonly drills = new Map<string, CategoryMigrationDrillRecord>();
  private readonly tenantVersions = new Map<string, number>();

  getTenantVersion(tenantId: string): number {
    return this.tenantVersions.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.tenantVersions.set(tenantId, next);
    return next;
  }

  private computeDrillDigest(drill: CategoryMigrationDrillRecord): string {
    return sha256Hex(
      JSON.stringify({
        drillId: drill.drillId,
        workCategory: drill.workCategory,
        generationEpoch: drill.generationEpoch,
        activeOwnerSide: drill.activeOwnerSide,
        stopWatermarkSeq: drill.stopWatermarkSeq,
        processedKeys: Object.keys(drill.processedEventsByBusinessKey).sort(),
        pendingTodoIds: drill.pendingTodos.map((t) => t.todoId).sort(),
      }),
    );
  }

  /**
   * US-113: Takeover ONE already-paused/stopped task from Orca.
   * - Blocks if external tool is still running or has in-flight work (`409 EXTERNAL_TOOL_STILL_RUNNING`).
   * - Blocks duplicate registration for the same `(tenantId, sourceTool, sourceTaskKey)` (`409 DUPLICATE_TAKEOVER_REGISTRATION`).
   * - Validates conclusion epistemic tagging (`relayed_unverified` vs `verified_with_evidence`).
   * - Requires separate explicit new-side authorization (`newSideAuthorizationGranted: true`).
   */
  takeoverPausedTask(
    input: TakeoverPausedTaskInput,
  ): { takeover: PausedTaskTakeoverRecord; tenantVersion: number } {
    if (
      input.externalToolState === 'running' ||
      input.inFlightWorkCount > 0
    ) {
      throw new MigrationDrillError(
        'EXTERNAL_TOOL_STILL_RUNNING',
        `Cannot take over task "${input.sourceTaskKey}": external tool state is "${input.externalToolState}" with ${input.inFlightWorkCount} in-flight item(s)`,
        409,
        {
          externalToolState: input.externalToolState,
          inFlightWorkCount: input.inFlightWorkCount,
        },
      );
    }

    const uniqueKey = `${input.tenantId}|${input.sourceTool}|${input.sourceTaskKey.trim()}`;
    const existingTakeoverId = this.uniqueTakeoverKeyToId.get(uniqueKey);
    if (existingTakeoverId) {
      throw new MigrationDrillError(
        'DUPLICATE_TAKEOVER_REGISTRATION',
        `Task "${input.sourceTaskKey}" from "${input.sourceTool}" is already registered under takeover "${existingTakeoverId}"`,
        409,
        { existingTakeoverId, duplicateBlocked: true },
      );
    }

    if (!input.newSideAuthorizationGranted) {
      throw new MigrationDrillError(
        'NEW_SIDE_AUTHORIZATION_REQUIRED',
        'New workbench requires explicit separate authorization before executing the scoped follow-up question',
        403,
      );
    }

    if (
      !input.authorizedScopeTask ||
      input.authorizedScopeTask.trim().length === 0
    ) {
      throw new MigrationDrillError(
        'MISSING_AUTHORIZED_SCOPE_TASK',
        'authorizedScopeTask must specify the exact scoped task authorized on the new side',
        422,
      );
    }

    if (
      !input.oldToolHandoffPoint ||
      input.oldToolHandoffPoint.trim().length === 0
    ) {
      throw new MigrationDrillError(
        'MISSING_OLD_TOOL_HANDOFF_POINT',
        'oldToolHandoffPoint is required so the old tool checkpoint remains traceable',
        422,
      );
    }

    for (const c of input.conclusions) {
      if (
        c.epistemicStatus === 'verified_with_evidence' &&
        (!c.evidenceRef || c.evidenceRef.trim().length === 0)
      ) {
        throw new MigrationDrillError(
          'VERIFIED_CONCLUSION_REQUIRES_EVIDENCE',
          `Conclusion "${c.conclusionId}" marked verified_with_evidence must provide an evidenceRef`,
          422,
        );
      }
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    const takeoverId =
      input.takeoverId ?? `tko_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const linkedWorkItemId = `wi_tko_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const handoffDigestSha256 = sha256Hex(
      JSON.stringify({
        sourceTool: input.sourceTool,
        sourceTaskKey: input.sourceTaskKey,
        oldToolHandoffPoint: input.oldToolHandoffPoint,
        conclusions: input.conclusions,
      }),
    );

    const handoffRecord = RetainToolHandoffSchema.parse({
      handoffId: `hof_${takeoverId}`,
      tenantId: input.tenantId,
      projectId: input.projectId,
      kind: 'operator_takeover',
      retainOriginalTool: true,
      fromActorId: input.fromActorId,
      toActorId: input.toActorId,
      stateDigestSha256: handoffDigestSha256,
      rollbackSupported: true,
      createdAt: now,
    });

    const relayedConclusionCount = input.conclusions.filter(
      (c) => c.epistemicStatus === 'relayed_unverified',
    ).length;
    const verifiedConclusionCount = input.conclusions.filter(
      (c) => c.epistemicStatus === 'verified_with_evidence',
    ).length;

    const record: PausedTaskTakeoverRecord = {
      takeoverId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      sourceTool: input.sourceTool,
      sourceTaskKey: input.sourceTaskKey.trim(),
      linkedWorkItemId,
      linkedMatterCount: 1,
      taskTitle: input.taskTitle,
      oldToolHandoffPoint: input.oldToolHandoffPoint.trim(),
      handoffDigestSha256,
      conclusions: input.conclusions.map((c) => ({ ...c })),
      relayedConclusionCount,
      verifiedConclusionCount,
      newSideAuthorizationGranted: true,
      authorizedScopeTask: input.authorizedScopeTask.trim(),
      onlyExecuteScopedTask: true,
      disposition: 'active_scoped_in_workbench',
      handoffRecord,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };

    this.takeovers.set(takeoverId, record);
    this.uniqueTakeoverKeyToId.set(uniqueKey, takeoverId);
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { takeover: structuredClone(record), tenantVersion };
  }

  /**
   * US-113: Explicitly mark a taken-over task as either completed in workbench OR returned to original tool.
   */
  resolveTakeoverDisposition(input: {
    takeoverId: string;
    tenantId: string;
    disposition: 'completed_in_workbench' | 'returned_to_original_tool';
    now?: string;
  }): { takeover: PausedTaskTakeoverRecord; tenantVersion: number } {
    const found = this.takeovers.get(input.takeoverId);
    if (!found || found.tenantId !== input.tenantId) {
      throw new MigrationDrillError(
        'TAKEOVER_NOT_FOUND',
        `Takeover "${input.takeoverId}" not found`,
        404,
      );
    }
    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    found.disposition = input.disposition;
    found.version += 1;
    found.updatedAt = now;
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { takeover: structuredClone(found), tenantVersion };
  }

  /**
   * US-115: Per-category migration readiness assessment.
   * Tracks independent completion ratio (e.g. 3/5), return steps, blocking reasons, and manual minutes.
   * Only recommends migration for categories with independent sign-off and zero blockers/in-flight work.
   */
  assessCategoryMigrationReadiness(
    input: AssessReadinessInput,
  ): { assessment: MigrationReadinessAssessmentRecord; tenantVersion: number } {
    if (input.samples.length === 0) {
      throw new MigrationDrillError(
        'EMPTY_READINESS_SAMPLES',
        'At least one work sample is required for migration readiness assessment',
        422,
      );
    }

    for (const s of input.samples) {
      if (s.manualMinutesSpent < 0 || !Number.isFinite(s.manualMinutesSpent)) {
        throw new MigrationDrillError(
          'INVALID_MANUAL_MINUTES',
          `Sample "${s.sampleId}" has invalid manualMinutesSpent`,
          422,
        );
      }
      if (
        s.outcome === 'returned_to_origin' &&
        (!s.returnStep || s.returnStep.trim().length === 0)
      ) {
        throw new MigrationDrillError(
          'RETURNED_SAMPLE_REQUIRES_RETURN_STEP',
          `Returned sample "${s.sampleId}" must specify traceable returnStep`,
          422,
        );
      }
      if (
        s.outcome === 'blocked' &&
        (!s.blockingReason || s.blockingReason.trim().length === 0)
      ) {
        throw new MigrationDrillError(
          'BLOCKED_SAMPLE_REQUIRES_REASON',
          `Blocked sample "${s.sampleId}" must specify traceable blockingReason`,
          422,
        );
      }
    }

    const threshold = input.minIndependentRateForMigration ?? 1.0;
    const byCategory = new Map<string, ReadinessSampleInput[]>();
    for (const s of input.samples) {
      const list = byCategory.get(s.workCategory) ?? [];
      list.push({ ...s });
      byCategory.set(s.workCategory, list);
    }

    const categories: CategoryReadinessSummary[] = [];
    const eligibleCategories: string[] = [];
    const retainedOriginalToolCategories: string[] = [];

    for (const [workCategory, samples] of Array.from(byCategory.entries()).sort(
      ([a], [b]) => a.localeCompare(b),
    )) {
      const independentlyCompleted = samples.filter(
        (s) => s.outcome === 'independently_completed',
      );
      const reviewOnlyCount = samples.filter(
        (s) => s.outcome === 'review_only',
      ).length;
      const returnedToOriginCount = samples.filter(
        (s) => s.outcome === 'returned_to_origin',
      ).length;
      const blockedCount = samples.filter((s) => s.outcome === 'blocked').length;
      const inFlightOnOriginCount = samples.filter(
        (s) => s.inFlightOnOrigin,
      ).length;
      const independentCompletionRate =
        Math.round((independentlyCompleted.length / samples.length) * 1000) /
        1000;
      const totalManualMinutesSpent = samples.reduce(
        (sum, s) => sum + s.manualMinutesSpent,
        0,
      );
      const allIndependentSamplesSignedOff =
        independentlyCompleted.length > 0 &&
        independentlyCompleted.every((s) => s.independentlySignedOff);

      const eligible =
        independentCompletionRate >= threshold &&
        allIndependentSamplesSignedOff &&
        blockedCount === 0 &&
        returnedToOriginCount === 0 &&
        inFlightOnOriginCount === 0;

      let recommendationReason: string;
      if (eligible) {
        recommendationReason =
          'Category achieved independent completion with formal sign-off, zero blockers, and zero origin in-flight items';
        eligibleCategories.push(workCategory);
      } else {
        const reasons: string[] = [];
        if (independentCompletionRate < threshold) {
          reasons.push(
            `independent rate ${independentlyCompleted.length}/${samples.length} below threshold ${threshold}`,
          );
        }
        if (!allIndependentSamplesSignedOff) {
          reasons.push('missing independent sign-off');
        }
        if (returnedToOriginCount > 0) {
          reasons.push(`${returnedToOriginCount} returned-to-origin step(s)`);
        }
        if (blockedCount > 0) {
          reasons.push(`${blockedCount} blocked sample(s)`);
        }
        if (inFlightOnOriginCount > 0) {
          reasons.push(`${inFlightOnOriginCount} in-flight item(s) on origin`);
        }
        recommendationReason = `Retain in original tool: ${reasons.join('; ')}`;
        retainedOriginalToolCategories.push(workCategory);
      }

      categories.push({
        workCategory,
        totalSamples: samples.length,
        independentlyCompletedCount: independentlyCompleted.length,
        reviewOnlyCount,
        returnedToOriginCount,
        blockedCount,
        independentCompletionRate,
        totalManualMinutesSpent,
        inFlightOnOriginCount,
        allIndependentSamplesSignedOff,
        recommendation: eligible
          ? 'eligible_for_migration'
          : 'retain_in_original_tool',
        recommendationReason,
        samples,
      });
    }

    const totalSamples = input.samples.length;
    const independentlyCompletedCount = input.samples.filter(
      (s) => s.outcome === 'independently_completed',
    ).length;

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    const assessmentId =
      input.assessmentId ??
      `mra_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    const assessment: MigrationReadinessAssessmentRecord = {
      assessmentId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      assessedByActorId: input.actorId,
      totalSamples,
      independentlyCompletedCount,
      independentRatioLabel: `${independentlyCompletedCount}/${totalSamples}`,
      overallIndependentRate:
        Math.round((independentlyCompletedCount / totalSamples) * 1000) / 1000,
      eligibleCategories,
      retainedOriginalToolCategories,
      categories,
      createdAt: now,
    };

    this.readinessAssessments.set(assessmentId, assessment);
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { assessment: structuredClone(assessment), tenantVersion };
  }

  /**
   * US-164: Initialize a controlled synthetic category migration & reverse rollback drill.
   * While old client is running or in-flight is unclear, new workbench stays strictly read-only.
   */
  createCategoryMigrationDrill(
    input: CreateCategoryMigrationDrillInput,
  ): { drill: CategoryMigrationDrillRecord; tenantVersion: number } {
    if (input.syntheticOnly !== true) {
      throw new MigrationDrillError(
        'SYNTHETIC_DRILL_ONLY',
        'US-164 category migration drill must run with syntheticOnly=true',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    const drillId =
      input.drillId ?? `mdr_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    if (this.drills.has(drillId)) {
      throw new MigrationDrillError(
        'DUPLICATE_DRILL_ID',
        `Migration drill "${drillId}" already exists`,
        409,
      );
    }

    const pendingTodos: PendingMigrationTodo[] = (
      input.initialPendingTodos ?? []
    ).map((t) => ({
      todoId: t.todoId,
      businessKey: t.businessKey,
      title: t.title,
      status: 'pending',
      ownerSide: 'original_tool',
    }));

    const drill: CategoryMigrationDrillRecord = {
      drillId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      workCategory: input.workCategory,
      sourceTool: input.sourceTool,
      syntheticOnly: true,
      version: 1,
      generationEpoch: 1,
      activeOwnerSide: 'original_tool',
      readOnlySampleMode: true,
      oldClientStillRunning: input.oldClientStillRunning,
      inFlightCleared: input.inFlightCleared,
      stopWatermarkSeq: input.initialStopWatermarkSeq ?? 0,
      stopProof: null,
      takeoverApprovedByActorId: null,
      takeoverApprovedAt: null,
      rollbackCount: 0,
      restartCount: 0,
      pendingTodos,
      processedEventsByBusinessKey: {},
      outcomeBreakdown: {
        independently_completed: 0,
        review_only: 0,
        returned_to_origin: 0,
        blocked: 0,
      },
      auditLog: [],
      rollbackAuditLog: [],
      createdAt: now,
      updatedAt: now,
    };

    const digest = this.computeDrillDigest(drill);
    drill.auditLog.push({
      auditId: `aud_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      action: 'drill_initialized',
      actorId: input.actorId,
      previousGenerationEpoch: 0,
      newGenerationEpoch: 1,
      previousOwnerSide: 'original_tool',
      newOwnerSide: 'original_tool',
      reason: `Initialized synthetic migration drill for category "${input.workCategory}" in read-only sample mode`,
      stateDigestSha256: digest,
      handoffRecord: null,
      at: now,
    });

    this.drills.set(drillId, drill);
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { drill: structuredClone(drill), tenantVersion };
  }

  /**
   * US-164: Record synthetic stop-dispatch proof confirming old triggers stopped and in-flight work cleared.
   * Does NOT auto-switch ownership; takeover still requires a separate explicit approval.
   */
  recordStopDispatchProof(
    input: RecordStopProofInput,
  ): { drill: CategoryMigrationDrillRecord; tenantVersion: number } {
    const drill = this.drills.get(input.drillId);
    if (!drill || drill.tenantId !== input.tenantId) {
      throw new MigrationDrillError(
        'DRILL_NOT_FOUND',
        `Migration drill "${input.drillId}" not found`,
        404,
      );
    }

    if (!input.oldTriggerStopped || !input.inFlightCleared) {
      throw new MigrationDrillError(
        'STOP_PROOF_INCOMPLETE',
        'Stop-dispatch proof requires both oldTriggerStopped=true and inFlightCleared=true; new side remains read-only',
        409,
      );
    }

    if (
      !Number.isInteger(input.stopWatermarkSeq) ||
      input.stopWatermarkSeq < drill.stopWatermarkSeq
    ) {
      throw new MigrationDrillError(
        'INVALID_STOP_WATERMARK',
        `stopWatermarkSeq must be an integer >= current watermark (${drill.stopWatermarkSeq})`,
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    const proofDigest = sha256Hex(
      JSON.stringify({
        drillId: drill.drillId,
        workCategory: drill.workCategory,
        stopWatermarkSeq: input.stopWatermarkSeq,
        verifiedByActorId: input.actorId,
        at: now,
      }),
    );

    drill.oldClientStillRunning = false;
    drill.inFlightCleared = true;
    drill.stopWatermarkSeq = input.stopWatermarkSeq;
    drill.stopProof = {
      proofId: `stp_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      oldTriggerStopped: true,
      inFlightCleared: true,
      stopWatermarkSeq: input.stopWatermarkSeq,
      verifiedByActorId: input.actorId,
      verifiedAt: now,
      stopProofDigestSha256: proofDigest,
    };
    // Still read-only until separate takeover approval!
    drill.readOnlySampleMode = drill.activeOwnerSide !== 'new_workbench';
    drill.version += 1;
    drill.updatedAt = now;

    drill.auditLog.push({
      auditId: `aud_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      action: 'stop_proof_recorded',
      actorId: input.actorId,
      previousGenerationEpoch: drill.generationEpoch,
      newGenerationEpoch: drill.generationEpoch,
      previousOwnerSide: drill.activeOwnerSide,
      newOwnerSide: drill.activeOwnerSide,
      reason: `Recorded stop-dispatch proof at watermark ${input.stopWatermarkSeq}; awaiting separate takeover approval`,
      stateDigestSha256: this.computeDrillDigest(drill),
      handoffRecord: null,
      at: now,
    });

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { drill: structuredClone(drill), tenantVersion };
  }

  /**
   * US-164: Approve takeover and atomically increment `generationEpoch` to switch active owner
   * to `new_workbench`.
   * STRICTLY BLOCKED if old client is still running, in-flight is unclear, or stop proof is missing!
   */
  approveTakeover(
    input: ApproveTakeoverInput,
  ): { drill: CategoryMigrationDrillRecord; tenantVersion: number } {
    const drill = this.drills.get(input.drillId);
    if (!drill || drill.tenantId !== input.tenantId) {
      throw new MigrationDrillError(
        'DRILL_NOT_FOUND',
        `Migration drill "${input.drillId}" not found`,
        404,
      );
    }

    if (
      drill.oldClientStillRunning ||
      !drill.inFlightCleared ||
      !drill.stopProof
    ) {
      throw new MigrationDrillError(
        'OLD_CLIENT_STILL_RUNNING_BLOCKS_TAKEOVER',
        'Takeover blocked: old client is still running, in-flight items are unclear, or stop-dispatch proof is missing (new side remains read-only)',
        409,
        {
          oldClientStillRunning: drill.oldClientStillRunning,
          inFlightCleared: drill.inFlightCleared,
          hasStopProof: drill.stopProof !== null,
          readOnlySampleMode: drill.readOnlySampleMode,
        },
      );
    }

    if (drill.activeOwnerSide === 'new_workbench') {
      throw new MigrationDrillError(
        'ALREADY_OWNED_BY_NEW_WORKBENCH',
        'New workbench already holds active generation ownership for this category',
        409,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    const prevGen = drill.generationEpoch;
    const prevSide = drill.activeOwnerSide;
    drill.generationEpoch += 1;
    drill.activeOwnerSide = 'new_workbench';
    drill.readOnlySampleMode = false;
    drill.takeoverApprovedByActorId = input.actorId;
    drill.takeoverApprovedAt = now;
    drill.version += 1;
    drill.updatedAt = now;

    for (const todo of drill.pendingTodos) {
      if (todo.status === 'pending') {
        todo.ownerSide = 'new_workbench';
      }
    }

    const digest = this.computeDrillDigest(drill);
    const handoffRecord = RetainToolHandoffSchema.parse({
      handoffId: `hof_takeover_${drill.drillId}_g${drill.generationEpoch}`,
      tenantId: drill.tenantId,
      projectId: drill.projectId,
      kind: 'workspace_migration',
      retainOriginalTool: true,
      fromActorId: input.fromActorId,
      toActorId: input.actorId,
      stateDigestSha256: digest,
      rollbackSupported: true,
      createdAt: now,
    });

    drill.auditLog.push({
      auditId: `aud_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      action: 'takeover_approved',
      actorId: input.actorId,
      previousGenerationEpoch: prevGen,
      newGenerationEpoch: drill.generationEpoch,
      previousOwnerSide: prevSide,
      newOwnerSide: 'new_workbench',
      reason: input.reason.trim(),
      stateDigestSha256: digest,
      handoffRecord,
      at: now,
    });

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { drill: structuredClone(drill), tenantVersion };
  }

  /**
   * US-164: Process a business-keyed event on the active side under current generationEpoch.
   * - If `businessKey` (e.g. `E`) was ALREADY processed on ANY side (old or new, before or after rollback),
   *   deduplicates cleanly so cumulative execution count stays strictly === 1!
   * - Rejects writes from an inactive side or stale generationEpoch with 409!
   */
  processCategoryEvent(
    input: ProcessCategoryEventInput,
  ): ProcessCategoryEventResult {
    const drill = this.drills.get(input.drillId);
    if (!drill || drill.tenantId !== input.tenantId) {
      throw new MigrationDrillError(
        'DRILL_NOT_FOUND',
        `Migration drill "${input.drillId}" not found`,
        404,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    const key = input.businessKey.trim();
    if (key.length === 0) {
      throw new MigrationDrillError(
        'MISSING_BUSINESS_KEY',
        'businessKey is required for cross-side deduplication',
        422,
      );
    }

    // Check cross-side business-key dedup ledger FIRST so replays across handover/rollback always count 1
    const existing = drill.processedEventsByBusinessKey[key];
    if (existing) {
      existing.dedupedReplayCount += 1;
      existing.lastReplayedAt = now;
      drill.version += 1;
      drill.updatedAt = now;
      const tenantVersion = this.bumpTenantVersion(input.tenantId);
      return {
        drill: structuredClone(drill),
        businessKey: key,
        processedNow: false,
        deduped: true,
        totalExecutionCountForKey: 1,
        tenantVersion,
      };
    }

    // New event execution MUST match the current active owner side & generationEpoch!
    if (input.side !== drill.activeOwnerSide) {
      throw new MigrationDrillError(
        'INACTIVE_SIDE_EXECUTION_BLOCKED',
        `Side "${input.side}" cannot process new event "${key}" while activeOwnerSide is "${drill.activeOwnerSide}" (readOnlySampleMode=${drill.readOnlySampleMode})`,
        409,
      );
    }

    if (input.expectedGenerationEpoch !== drill.generationEpoch) {
      throw new MigrationDrillError(
        'STALE_GENERATION_EPOCH',
        `Generation epoch mismatch: expected ${drill.generationEpoch}, got ${input.expectedGenerationEpoch}`,
        409,
      );
    }

    const workOutcome: MigrationSampleOutcome =
      input.workOutcome ?? 'independently_completed';

    drill.processedEventsByBusinessKey[key] = {
      businessKey: key,
      firstProcessedSide: input.side,
      firstProcessedGeneration: drill.generationEpoch,
      firstProcessedAt: now,
      executionCount: 1,
      dedupedReplayCount: 0,
      lastReplayedAt: null,
      workOutcome,
    };
    drill.outcomeBreakdown[workOutcome] += 1;

    // Mark matching pending todo completed if present
    for (const todo of drill.pendingTodos) {
      if (todo.businessKey === key) {
        todo.status = 'completed';
      }
    }

    drill.version += 1;
    drill.updatedAt = now;
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return {
      drill: structuredClone(drill),
      businessKey: key,
      processedNow: true,
      deduped: false,
      totalExecutionCountForKey: 1,
      tenantVersion,
    };
  }

  /**
   * US-164: Controlled reverse rollback back to original tool with atomic generation bump & full audit trail.
   * Preserves ALL pending todos and cross-side processed business keys with zero loss.
   */
  rollbackCategoryToOriginalTool(
    input: RollbackCategoryInput,
  ): { drill: CategoryMigrationDrillRecord; tenantVersion: number } {
    const drill = this.drills.get(input.drillId);
    if (!drill || drill.tenantId !== input.tenantId) {
      throw new MigrationDrillError(
        'DRILL_NOT_FOUND',
        `Migration drill "${input.drillId}" not found`,
        404,
      );
    }

    if (drill.activeOwnerSide !== 'new_workbench') {
      throw new MigrationDrillError(
        'NOT_OWNED_BY_NEW_WORKBENCH',
        'Cannot roll back to original tool when new workbench is not the active owner',
        409,
      );
    }

    if (!input.reason || input.reason.trim().length === 0) {
      throw new MigrationDrillError(
        'ROLLBACK_REQUIRES_REASON',
        'Reverse rollback requires an explicit audit reason',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    const prevGen = drill.generationEpoch;
    drill.generationEpoch += 1;
    drill.activeOwnerSide = 'original_tool';
    drill.readOnlySampleMode = true;
    drill.oldClientStillRunning = true;
    drill.stopProof = null;
    drill.rollbackCount += 1;
    drill.version += 1;
    drill.updatedAt = now;

    // Transfer ALL pending todos safely back to original_tool without dropping any
    for (const todo of drill.pendingTodos) {
      if (todo.status === 'pending') {
        todo.ownerSide = 'original_tool';
      }
    }

    const digest = this.computeDrillDigest(drill);
    const handoffRecord = RetainToolHandoffSchema.parse({
      handoffId: `hof_rollback_${drill.drillId}_g${drill.generationEpoch}`,
      tenantId: drill.tenantId,
      projectId: drill.projectId,
      kind: 'retain_tool_handoff',
      retainOriginalTool: true,
      fromActorId: input.actorId,
      toActorId: input.returnToActorId,
      stateDigestSha256: digest,
      rollbackSupported: true,
      createdAt: now,
    });

    const auditEntry: MigrationGenerationAuditEntry = {
      auditId: `aud_rb_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      action: 'rollback_to_original',
      actorId: input.actorId,
      previousGenerationEpoch: prevGen,
      newGenerationEpoch: drill.generationEpoch,
      previousOwnerSide: 'new_workbench',
      newOwnerSide: 'original_tool',
      reason: input.reason.trim(),
      stateDigestSha256: digest,
      handoffRecord,
      at: now,
    };

    drill.auditLog.push(auditEntry);
    drill.rollbackAuditLog.push(auditEntry);

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { drill: structuredClone(drill), tenantVersion };
  }

  /**
   * US-164: Simulate crash/restart and replay business keys (e.g. `E`).
   * Proves previously processed keys stay strictly at executionCount === 1 and zero pending todos are lost.
   */
  simulateCrashRestartAndReplay(
    input: SimulateRestartReplayInput,
  ): SimulateRestartReplayResult {
    const drill = this.drills.get(input.drillId);
    if (!drill || drill.tenantId !== input.tenantId) {
      throw new MigrationDrillError(
        'DRILL_NOT_FOUND',
        `Migration drill "${input.drillId}" not found`,
        404,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    drill.restartCount += 1;
    const replayedKeys: SimulateRestartReplayResult['replayedKeys'] = [];

    for (const rawKey of input.replayBusinessKeys) {
      const key = rawKey.trim();
      const existing = drill.processedEventsByBusinessKey[key];
      if (existing) {
        existing.dedupedReplayCount += 1;
        existing.lastReplayedAt = now;
        replayedKeys.push({
          businessKey: key,
          processedNow: false,
          deduped: true,
          totalExecutionCountForKey: 1,
        });
      } else {
        drill.processedEventsByBusinessKey[key] = {
          businessKey: key,
          firstProcessedSide: drill.activeOwnerSide,
          firstProcessedGeneration: drill.generationEpoch,
          firstProcessedAt: now,
          executionCount: 1,
          dedupedReplayCount: 0,
          lastReplayedAt: null,
          workOutcome: 'independently_completed',
        };
        drill.outcomeBreakdown.independently_completed += 1;
        for (const todo of drill.pendingTodos) {
          if (todo.businessKey === key) {
            todo.status = 'completed';
          }
        }
        replayedKeys.push({
          businessKey: key,
          processedNow: true,
          deduped: false,
          totalExecutionCountForKey: 1,
        });
      }
    }

    const pendingTodosPreservedCount = drill.pendingTodos.filter(
      (t) => t.status === 'pending',
    ).length;

    drill.version += 1;
    drill.updatedAt = now;
    drill.auditLog.push({
      auditId: `aud_rst_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      action: 'crash_restart_replayed',
      actorId: input.actorId,
      previousGenerationEpoch: drill.generationEpoch,
      newGenerationEpoch: drill.generationEpoch,
      previousOwnerSide: drill.activeOwnerSide,
      newOwnerSide: drill.activeOwnerSide,
      reason: `Simulated restart #${drill.restartCount} and replayed [${input.replayBusinessKeys.join(', ')}]`,
      stateDigestSha256: this.computeDrillDigest(drill),
      handoffRecord: null,
      at: now,
    });

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return {
      drill: structuredClone(drill),
      replayedKeys,
      pendingTodosPreservedCount,
      droppedTodosCount: 0,
      tenantVersion,
    };
  }

  // -------------------------------------------------------------------------
  // Query helpers
  // -------------------------------------------------------------------------

  getTakeover(
    tenantId: string,
    takeoverId: string,
  ): PausedTaskTakeoverRecord | null {
    const found = this.takeovers.get(takeoverId);
    if (!found || found.tenantId !== tenantId) return null;
    return structuredClone(found);
  }

  listTakeovers(
    tenantId: string,
    allowedProjectIds?: readonly string[],
  ): PausedTaskTakeoverRecord[] {
    return Array.from(this.takeovers.values())
      .filter((t) => {
        if (t.tenantId !== tenantId) return false;
        if (allowedProjectIds && !allowedProjectIds.includes(t.projectId)) {
          return false;
        }
        return true;
      })
      .map((t) => structuredClone(t));
  }

  listReadinessAssessments(
    tenantId: string,
    allowedProjectIds?: readonly string[],
  ): MigrationReadinessAssessmentRecord[] {
    return Array.from(this.readinessAssessments.values())
      .filter((a) => {
        if (a.tenantId !== tenantId) return false;
        if (allowedProjectIds && !allowedProjectIds.includes(a.projectId)) {
          return false;
        }
        return true;
      })
      .map((a) => structuredClone(a));
  }

  getDrill(
    tenantId: string,
    drillId: string,
  ): CategoryMigrationDrillRecord | null {
    const found = this.drills.get(drillId);
    if (!found || found.tenantId !== tenantId) return null;
    return structuredClone(found);
  }

  listDrills(
    tenantId: string,
    allowedProjectIds?: readonly string[],
  ): CategoryMigrationDrillRecord[] {
    return Array.from(this.drills.values())
      .filter((d) => {
        if (d.tenantId !== tenantId) return false;
        if (allowedProjectIds && !allowedProjectIds.includes(d.projectId)) {
          return false;
        }
        return true;
      })
      .map((d) => structuredClone(d));
  }
}

declare global {
  var __opcorbitMigrationDrillService: MigrationDrillService | undefined;
}

export function getMigrationDrillService(): MigrationDrillService {
  if (!globalThis.__opcorbitMigrationDrillService) {
    globalThis.__opcorbitMigrationDrillService = new MigrationDrillService();
  }
  return globalThis.__opcorbitMigrationDrillService;
}

export function resetMigrationDrillService(): MigrationDrillService {
  globalThis.__opcorbitMigrationDrillService = new MigrationDrillService();
  return globalThis.__opcorbitMigrationDrillService;
}
