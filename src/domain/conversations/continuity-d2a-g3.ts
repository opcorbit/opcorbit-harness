import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import {
  ClientSurfaceKindSchema,
  DualToolReviewEntrySchema,
  DualToolSameVersionReviewSchema,
  SessionProvenanceRecordSchema,
  type DualToolSameVersionReview,
  type SessionProvenanceRecord,
} from '@contracts/specialized-w4';

export type ClientSurfaceKind = z.infer<typeof ClientSurfaceKindSchema>;
export type DualToolReviewEntry = z.infer<typeof DualToolReviewEntrySchema>;
import {
  ActorIdSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from '@contracts/identity';

/**
 * Wave 4 Slot 2 (`Y` + `S`) Domain Engine:
 * - `US-137` (`G3`): Strict separation of Desktop Session / CLI Delegation / Mobile Continuity provenance.
 *   Manual pointers or temporary delegations CANNOT masquerade as verified native original-thread continuation.
 * - `US-136` (`D2a`): Bidirectional cross-tool same-version review (`sourceVersion === reviewVersion`),
 *   isolated selection digest (zero full history / author private context / peer verdict leakage),
 *   explicit cost & execution authority kept in the original tool, and `412` rejection on version mismatch.
 */

export type OriginChannel =
  | 'desktop_session'
  | 'cli_delegation'
  | 'mobile_continuity';

export type ContinuityMode =
  | 'verified_native_continuation'
  | 'manual_pointer_only'
  | 'temporary_delegation'
  | 'new_independent_task';

export type ProvenanceActionKind =
  | 'view_handoff_summary'
  | 'return_to_original_session'
  | 'create_independent_task';

export interface ProvenanceAvailableAction {
  action: ProvenanceActionKind;
  label: string;
  enabled: boolean;
  requiresManualReturn: boolean;
  carriesOriginalToolHistory: false;
}

export interface NativeContinuityProof {
  nativeCapabilityAttestationId: string;
  verifiedPlatformAdapter: 'desktop_tauri_native' | 'mobile_ios_native';
  originalThreadId: string;
  originalThreadDigestSha256: string;
  verifiedAt: string;
}

export interface ContinuityProvenanceEntry {
  provenanceId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  sessionId: string;
  originChannel: OriginChannel;
  clientSurface: ClientSurfaceKind;
  sourceToolId: string;
  originalThreadId: string;
  nativeContinuityVerified: boolean;
  continuityMode: ContinuityMode;
  isManualPointer: boolean;
  isTemporaryDelegation: boolean;
  canResumeOriginalThreadNatively: boolean;
  provenanceSeparated: true;
  targetVersionDigest: string;
  handoffSummary: string;
  openItems: string[];
  availableActions: ProvenanceAvailableAction[];
  nativeProof: NativeContinuityProof | null;
  macReadableHandoffRef: string;
  contractRecord: SessionProvenanceRecord;
  version: number;
  recordedAt: string;
}

export interface RecordProvenanceInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  sessionId: string;
  originChannel: OriginChannel;
  clientSurface?: ClientSurfaceKind;
  sourceToolId: string;
  originalThreadId: string;
  nativeContinuityVerified?: boolean;
  requestedContinuityMode?: ContinuityMode;
  isManualPointer?: boolean;
  isTemporaryDelegation?: boolean;
  targetVersionDigest?: string;
  selectionContent?: string;
  handoffSummary: string;
  openItems?: string[];
  nativeProof?: NativeContinuityProof | null;
  now?: string;
}

export interface ContinuationCheckInput {
  tenantId: string;
  provenanceId: string;
  targetSurface: ClientSurfaceKind;
  requestedMode: ContinuityMode;
  nativeProof?: NativeContinuityProof | null;
}

export interface ContinuationCheckResult {
  provenanceId: string;
  originChannel: OriginChannel;
  originalThreadId: string;
  requestedMode: ContinuityMode;
  effectiveMode: ContinuityMode;
  nativeContinuityVerified: boolean;
  canResumeOriginalThreadNatively: boolean;
  availableActions: ProvenanceAvailableAction[];
  macReadableHandoffRef: string;
}

export interface SpawnIndependentTaskInput {
  tenantId: string;
  provenanceId: string;
  actorId: string;
  taskTitle: string;
  selectedOpenItems?: string[];
  now?: string;
}

export interface IndependentTaskPreview {
  independentTaskId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  sourceProvenanceId: string;
  sourceOriginChannel: OriginChannel;
  sourceOriginalThreadId: string;
  macReadableHandoffRef: string;
  taskTitle: string;
  necessarySummary: string;
  openItems: string[];
  carriesOriginalToolHistory: false;
  originalToolHistoryBytes: 0;
  continuityMode: 'new_independent_task';
  createdAt: string;
}

// ---------------------------------------------------------------------------
// US-136 (D2a): Bidirectional Cross-Tool Same-Version Review Types
// ---------------------------------------------------------------------------

export type ReviewDirection = 'tool_a_to_tool_b' | 'tool_b_to_tool_a';
export type ReviewVerdict = 'approved' | 'changes_requested' | 'blocked';
export type ModelVisibility = 'disclosed' | 'subscription_opaque';
export type FindingDisposition =
  | 'accepted'
  | 'partially_accepted'
  | 'rejected_with_rationale'
  | 'deferred';

export interface DelegationCostMetadata {
  delegationSource: string;
  toolId: string;
  clientSurface: ClientSurfaceKind;
  modelId: string;
  modelVisibility: ModelVisibility;
  purpose: 'authoring' | 'independent_review';
  estimatedCostCents: number;
  currency: 'CNY' | 'USD';
  costOwnerToolId: string;
  executionAuthority: 'author_owner' | 'read_only_review_only';
}

export interface CrossToolReviewFinding {
  findingId: string;
  reviewerToolId: string;
  severity: 'high' | 'medium' | 'low';
  summary: string;
  suggestedChange: string;
}

export interface RevisionFindingResolution {
  findingId: string;
  disposition: FindingDisposition;
  rationale: string;
  appliedInVersion: number;
  resolvedByActorId: string;
  resolvedAt: string;
}

export interface CrossToolReviewSubmission {
  toolId: string;
  clientSurface: ClientSurfaceKind;
  modelId: string;
  modelVisibility: ModelVisibility;
  reviewVersion: number;
  reviewedDigestSha256: string;
  verdict: ReviewVerdict;
  findings: CrossToolReviewFinding[];
  estimatedCostCents: number;
  currency: 'CNY' | 'USD';
  executionAuthority: 'read_only_review_only';
  submittedByActorId: string;
  submittedAt: string;
  contractEntry: DualToolReviewEntry;
}

export interface CrossToolSameVersionReviewRecord {
  reviewPairId: string;
  tenantId: string;
  projectId: string;
  createdByActorId: string;
  direction: ReviewDirection;
  authorToolId: string;
  authorSurface: ClientSurfaceKind;
  reviewerToolId: string;
  reviewerSurface: ClientSurfaceKind;
  sourceVersion: number;
  selectionExcerpt: string;
  selectionDigestSha256: string;
  isolationGuarantees: {
    selectedDraftOnly: true;
    fullHistoryShared: false;
    authorPrivateContextShared: false;
    otherReviewerVerdictsShared: false;
  };
  authorityGuarantees: {
    executionAuthorityOwnerToolId: string;
    executionAuthorityRetainedBySourceTool: true;
    reviewerExecutionAuthority: 'read_only_review_only';
  };
  authorDelegation: DelegationCostMetadata;
  reviewerDelegation: DelegationCostMetadata;
  toolASubmission: CrossToolReviewSubmission | null;
  toolBSubmission: CrossToolReviewSubmission | null;
  contractReview: DualToolSameVersionReview | null;
  status: 'pending_review' | 'partially_reviewed' | 'dual_reviewed' | 'revised';
  revisionHistory: Array<{
    fromVersion: number;
    toVersion: number;
    newSelectionDigestSha256: string;
    resolutions: RevisionFindingResolution[];
    updatedAt: string;
  }>;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateCrossToolReviewInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  direction?: ReviewDirection;
  authorToolId: string;
  authorSurface: ClientSurfaceKind;
  authorModelId: string;
  authorModelVisibility?: ModelVisibility;
  authorEstimatedCostCents?: number;
  reviewerToolId: string;
  reviewerSurface: ClientSurfaceKind;
  reviewerModelId: string;
  reviewerModelVisibility?: ModelVisibility;
  reviewerEstimatedCostCents?: number;
  currency?: 'CNY' | 'USD';
  sourceVersion: number;
  selectionExcerpt: string;
  /**
   * Explicitly forbidden leakage/authority escalation toggles:
   * if any of these are true, the engine fails closed immediately.
   */
  includeFullHistory?: boolean;
  includeAuthorPrivateContext?: boolean;
  includeOtherReviewConclusions?: boolean;
  grantExecutionAuthorityToReviewer?: boolean;
  now?: string;
}

export interface SubmitCrossToolReviewInput {
  tenantId: string;
  reviewPairId: string;
  actorId: string;
  toolId: string;
  clientSurface: ClientSurfaceKind;
  modelId?: string;
  modelVisibility?: ModelVisibility;
  reviewVersion: number;
  reviewedDigestSha256?: string;
  verdict: ReviewVerdict;
  findings?: Array<{
    findingId?: string;
    severity: 'high' | 'medium' | 'low';
    summary: string;
    suggestedChange: string;
  }>;
  estimatedCostCents?: number;
  currency?: 'CNY' | 'USD';
  requestExecutionAuthority?: boolean;
  now?: string;
}

export interface RecordRevisionDispositionInput {
  tenantId: string;
  reviewPairId: string;
  actorId: string;
  newVersion: number;
  newSelectionExcerpt: string;
  resolutions: Array<{
    findingId: string;
    disposition: FindingDisposition;
    rationale: string;
  }>;
  now?: string;
}

export type ContinuityD2aG3ErrorCode =
  | 'PROVENANCE_MASQUERADE_REJECTED'
  | 'PROVENANCE_NOT_FOUND'
  | 'INVALID_PROVENANCE_SURFACE'
  | 'REVIEW_NOT_FOUND'
  | 'SAME_TOOL_REVIEW_FORBIDDEN'
  | 'VERSION_MISMATCH_412'
  | 'REVIEW_ALREADY_SUBMITTED'
  | 'ISOLATION_BOUNDARY_VIOLATION'
  | 'EXECUTION_AUTHORITY_TRANSFER_FORBIDDEN'
  | 'UNRECOGNIZED_REVIEWER_TOOL'
  | 'INVALID_REVISION_VERSION'
  | 'FINDING_NOT_FOUND';

export class ContinuityD2aG3Error extends Error {
  readonly code: ContinuityD2aG3ErrorCode;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ContinuityD2aG3ErrorCode,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ContinuityD2aG3Error';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export function computeSelectionDigestSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function defaultSurfaceForOrigin(originChannel: OriginChannel): ClientSurfaceKind {
  switch (originChannel) {
    case 'desktop_session':
      return 'desktop_tauri';
    case 'cli_delegation':
      return 'cli';
    case 'mobile_continuity':
      return 'mobile_ios';
  }
}

function assertSurfaceMatchesOrigin(
  originChannel: OriginChannel,
  surface: ClientSurfaceKind,
): void {
  if (originChannel === 'cli_delegation' && surface !== 'cli') {
    throw new ContinuityD2aG3Error(
      'INVALID_PROVENANCE_SURFACE',
      `CLI delegation provenance must use clientSurface "cli" (received "${surface}")`,
      422,
    );
  }
  if (
    originChannel === 'desktop_session' &&
    surface !== 'desktop_tauri' &&
    surface !== 'web'
  ) {
    throw new ContinuityD2aG3Error(
      'INVALID_PROVENANCE_SURFACE',
      `Desktop session provenance must use "desktop_tauri" or "web" (received "${surface}")`,
      422,
    );
  }
  if (originChannel === 'mobile_continuity' && surface !== 'mobile_ios') {
    throw new ContinuityD2aG3Error(
      'INVALID_PROVENANCE_SURFACE',
      `Mobile continuity provenance must use "mobile_ios" (received "${surface}")`,
      422,
    );
  }
}

function validateNativeContinuityProof(params: {
  originChannel: OriginChannel;
  originalThreadId: string;
  targetVersionDigest: string;
  isManualPointer: boolean;
  isTemporaryDelegation: boolean;
  proof: NativeContinuityProof | null | undefined;
}): { verified: boolean; reason?: string } {
  if (params.isManualPointer) {
    return {
      verified: false,
      reason:
        'Manual pointer cannot masquerade as verified native original-thread continuation (US-137)',
    };
  }
  if (params.isTemporaryDelegation || params.originChannel === 'cli_delegation') {
    return {
      verified: false,
      reason:
        'Temporary CLI delegation cannot masquerade as verified native original-thread continuation (US-137)',
    };
  }
  if (!params.proof) {
    return {
      verified: false,
      reason:
        'Missing native capability attestation proof; fail-closed to manual return / independent task (US-137)',
    };
  }
  const expectedAdapter =
    params.originChannel === 'desktop_session'
      ? 'desktop_tauri_native'
      : 'mobile_ios_native';
  if (params.proof.verifiedPlatformAdapter !== expectedAdapter) {
    return {
      verified: false,
      reason: `Native proof adapter "${params.proof.verifiedPlatformAdapter}" does not match originChannel "${params.originChannel}"`,
    };
  }
  if (params.proof.originalThreadId !== params.originalThreadId) {
    return {
      verified: false,
      reason: 'Native proof originalThreadId does not match target thread',
    };
  }
  if (params.proof.originalThreadDigestSha256 !== params.targetVersionDigest) {
    return {
      verified: false,
      reason: 'Native proof digest does not match targetVersionDigest',
    };
  }
  if (
    !params.proof.nativeCapabilityAttestationId ||
    params.proof.nativeCapabilityAttestationId.trim().length < 6
  ) {
    return {
      verified: false,
      reason: 'Native capability attestation ID is missing or invalid',
    };
  }
  IsoTimestampSchema.parse(params.proof.verifiedAt);
  Sha256HexSchema.parse(params.proof.originalThreadDigestSha256);
  return { verified: true };
}

function buildAvailableActions(
  nativeContinuityVerified: boolean,
): ProvenanceAvailableAction[] {
  return [
    {
      action: 'view_handoff_summary',
      label: '查看交接摘要',
      enabled: true,
      requiresManualReturn: false,
      carriesOriginalToolHistory: false,
    },
    {
      action: 'return_to_original_session',
      label: '回原会话',
      enabled: true,
      requiresManualReturn: !nativeContinuityVerified,
      carriesOriginalToolHistory: false,
    },
    {
      action: 'create_independent_task',
      label: '新建独立任务',
      enabled: true,
      requiresManualReturn: false,
      carriesOriginalToolHistory: false,
    },
  ];
}

export class ContinuityD2aG3Engine {
  private readonly provenanceById = new Map<string, ContinuityProvenanceEntry>();
  private readonly provenanceByHandoffRef = new Map<string, string>();
  private readonly independentTasksById = new Map<string, IndependentTaskPreview>();
  private readonly reviewsById = new Map<string, CrossToolSameVersionReviewRecord>();
  private readonly tenantVersions = new Map<string, number>();

  getTenantVersion(tenantId: string): number {
    return this.tenantVersions.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.tenantVersions.set(tenantId, next);
    return next;
  }

  // =========================================================================
  // US-137 (G3): Session Provenance Separation
  // =========================================================================

  recordSessionProvenance(
    input: RecordProvenanceInput,
  ): { record: ContinuityProvenanceEntry; version: number } {
    TenantIdSchema.parse(input.tenantId);
    ProjectIdSchema.parse(input.projectId);
    ActorIdSchema.parse(input.actorId);

    const now = input.now ?? new Date().toISOString();
    IsoTimestampSchema.parse(now);

    const clientSurface = ClientSurfaceKindSchema.parse(
      input.clientSurface ?? defaultSurfaceForOrigin(input.originChannel),
    );
    assertSurfaceMatchesOrigin(input.originChannel, clientSurface);

    const targetVersionDigest = input.targetVersionDigest
      ? Sha256HexSchema.parse(input.targetVersionDigest)
      : computeSelectionDigestSha256(
          input.selectionContent ?? `${input.originalThreadId}:${input.handoffSummary}`,
        );

    const isTemporaryDelegation =
      input.isTemporaryDelegation ?? input.originChannel === 'cli_delegation';
    const isManualPointer = input.isManualPointer ?? false;

    const proofCheck = validateNativeContinuityProof({
      originChannel: input.originChannel,
      originalThreadId: input.originalThreadId,
      targetVersionDigest,
      isManualPointer,
      isTemporaryDelegation,
      proof: input.nativeProof,
    });

    const callerClaimedNative =
      input.nativeContinuityVerified === true ||
      input.requestedContinuityMode === 'verified_native_continuation';

    if (callerClaimedNative && !proofCheck.verified) {
      throw new ContinuityD2aG3Error(
        'PROVENANCE_MASQUERADE_REJECTED',
        `PROVENANCE_MASQUERADE_REJECTED: ${proofCheck.reason}`,
        422,
        {
          originChannel: input.originChannel,
          originalThreadId: input.originalThreadId,
          isManualPointer,
          isTemporaryDelegation,
        },
      );
    }

    const nativeContinuityVerified = callerClaimedNative && proofCheck.verified;

    let continuityMode: ContinuityMode;
    if (nativeContinuityVerified) {
      continuityMode = 'verified_native_continuation';
    } else if (input.requestedContinuityMode === 'new_independent_task') {
      continuityMode = 'new_independent_task';
    } else if (isTemporaryDelegation || input.originChannel === 'cli_delegation') {
      continuityMode = 'temporary_delegation';
    } else {
      continuityMode = 'manual_pointer_only';
    }

    const provenanceId = `prov_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const macReadableHandoffRef = `hof_ref_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    const contractRecord = SessionProvenanceRecordSchema.parse({
      provenanceId,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      clientSurface,
      sourceToolId: input.sourceToolId,
      provenanceSeparated: true,
      targetVersionDigest,
      recordedAt: now,
    });

    const nextVersion = this.bumpTenantVersion(input.tenantId);
    const entry: ContinuityProvenanceEntry = {
      provenanceId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      originChannel: input.originChannel,
      clientSurface,
      sourceToolId: input.sourceToolId,
      originalThreadId: input.originalThreadId,
      nativeContinuityVerified,
      continuityMode,
      isManualPointer: !nativeContinuityVerified && (isManualPointer || continuityMode === 'manual_pointer_only'),
      isTemporaryDelegation,
      canResumeOriginalThreadNatively: nativeContinuityVerified,
      provenanceSeparated: true,
      targetVersionDigest,
      handoffSummary: input.handoffSummary,
      openItems: [...(input.openItems ?? [])],
      availableActions: buildAvailableActions(nativeContinuityVerified),
      nativeProof: nativeContinuityVerified ? (input.nativeProof ?? null) : null,
      macReadableHandoffRef,
      contractRecord,
      version: nextVersion,
      recordedAt: now,
    };

    this.provenanceById.set(provenanceId, entry);
    this.provenanceByHandoffRef.set(macReadableHandoffRef, provenanceId);

    return { record: entry, version: nextVersion };
  }

  verifyContinuationAttempt(input: ContinuationCheckInput): ContinuationCheckResult {
    const existing = this.provenanceById.get(input.provenanceId);
    if (!existing || existing.tenantId !== input.tenantId) {
      throw new ContinuityD2aG3Error(
        'PROVENANCE_NOT_FOUND',
        `Provenance record "${input.provenanceId}" not found`,
        404,
      );
    }

    if (input.requestedMode === 'verified_native_continuation') {
      const proofCheck = validateNativeContinuityProof({
        originChannel: existing.originChannel,
        originalThreadId: existing.originalThreadId,
        targetVersionDigest: existing.targetVersionDigest,
        isManualPointer: existing.isManualPointer,
        isTemporaryDelegation: existing.isTemporaryDelegation,
        proof: input.nativeProof ?? existing.nativeProof,
      });

      if (!proofCheck.verified) {
        throw new ContinuityD2aG3Error(
          'PROVENANCE_MASQUERADE_REJECTED',
          `PROVENANCE_MASQUERADE_REJECTED: ${proofCheck.reason}`,
          422,
          {
            provenanceId: existing.provenanceId,
            originChannel: existing.originChannel,
            targetSurface: input.targetSurface,
          },
        );
      }

      return {
        provenanceId: existing.provenanceId,
        originChannel: existing.originChannel,
        originalThreadId: existing.originalThreadId,
        requestedMode: input.requestedMode,
        effectiveMode: 'verified_native_continuation',
        nativeContinuityVerified: true,
        canResumeOriginalThreadNatively: true,
        availableActions: buildAvailableActions(true),
        macReadableHandoffRef: existing.macReadableHandoffRef,
      };
    }

    return {
      provenanceId: existing.provenanceId,
      originChannel: existing.originChannel,
      originalThreadId: existing.originalThreadId,
      requestedMode: input.requestedMode,
      effectiveMode: input.requestedMode,
      nativeContinuityVerified: existing.nativeContinuityVerified,
      canResumeOriginalThreadNatively: existing.nativeContinuityVerified,
      availableActions: existing.availableActions,
      macReadableHandoffRef: existing.macReadableHandoffRef,
    };
  }

  spawnIndependentTaskFromProvenance(
    input: SpawnIndependentTaskInput,
  ): { task: IndependentTaskPreview; version: number } {
    const existing = this.provenanceById.get(input.provenanceId);
    if (!existing || existing.tenantId !== input.tenantId) {
      throw new ContinuityD2aG3Error(
        'PROVENANCE_NOT_FOUND',
        `Provenance record "${input.provenanceId}" not found`,
        404,
      );
    }

    const now = input.now ?? new Date().toISOString();
    IsoTimestampSchema.parse(now);
    const nextVersion = this.bumpTenantVersion(input.tenantId);

    const task: IndependentTaskPreview = {
      independentTaskId: `itask_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      tenantId: existing.tenantId,
      projectId: existing.projectId,
      actorId: input.actorId,
      sourceProvenanceId: existing.provenanceId,
      sourceOriginChannel: existing.originChannel,
      sourceOriginalThreadId: existing.originalThreadId,
      macReadableHandoffRef: existing.macReadableHandoffRef,
      taskTitle: input.taskTitle,
      necessarySummary: existing.handoffSummary,
      openItems:
        input.selectedOpenItems && input.selectedOpenItems.length > 0
          ? [...input.selectedOpenItems]
          : [...existing.openItems],
      carriesOriginalToolHistory: false,
      originalToolHistoryBytes: 0,
      continuityMode: 'new_independent_task',
      createdAt: now,
    };

    this.independentTasksById.set(task.independentTaskId, task);
    return { task, version: nextVersion };
  }

  getProvenance(
    tenantId: string,
    provenanceIdOrHandoffRef: string,
  ): ContinuityProvenanceEntry | null {
    const direct = this.provenanceById.get(provenanceIdOrHandoffRef);
    if (direct && direct.tenantId === tenantId) {
      return direct;
    }
    const mappedId = this.provenanceByHandoffRef.get(provenanceIdOrHandoffRef);
    if (mappedId) {
      const byRef = this.provenanceById.get(mappedId);
      if (byRef && byRef.tenantId === tenantId) {
        return byRef;
      }
    }
    return null;
  }

  listProvenance(
    tenantId: string,
    filter?: { projectId?: string; sessionId?: string; originChannel?: OriginChannel },
  ): ContinuityProvenanceEntry[] {
    const results: ContinuityProvenanceEntry[] = [];
    for (const rec of this.provenanceById.values()) {
      if (rec.tenantId !== tenantId) continue;
      if (filter?.projectId && rec.projectId !== filter.projectId) continue;
      if (filter?.sessionId && rec.sessionId !== filter.sessionId) continue;
      if (filter?.originChannel && rec.originChannel !== filter.originChannel) continue;
      results.push(rec);
    }
    return results.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  }

  listIndependentTasks(
    tenantId: string,
    projectId?: string,
  ): IndependentTaskPreview[] {
    const results: IndependentTaskPreview[] = [];
    for (const task of this.independentTasksById.values()) {
      if (task.tenantId !== tenantId) continue;
      if (projectId && task.projectId !== projectId) continue;
      results.push(task);
    }
    return results.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  // =========================================================================
  // US-136 (D2a): Bidirectional Cross-Tool Same-Version Review
  // =========================================================================

  createCrossToolReview(
    input: CreateCrossToolReviewInput,
  ): { review: CrossToolSameVersionReviewRecord; version: number } {
    TenantIdSchema.parse(input.tenantId);
    ProjectIdSchema.parse(input.projectId);
    ActorIdSchema.parse(input.actorId);
    ClientSurfaceKindSchema.parse(input.authorSurface);
    ClientSurfaceKindSchema.parse(input.reviewerSurface);

    if (input.authorToolId.trim() === input.reviewerToolId.trim()) {
      throw new ContinuityD2aG3Error(
        'SAME_TOOL_REVIEW_FORBIDDEN',
        'SAME_TOOL_REVIEW_FORBIDDEN: Dual-tool independent review requires two distinct tools (US-136)',
        422,
      );
    }

    if (
      input.includeFullHistory === true ||
      input.includeAuthorPrivateContext === true ||
      input.includeOtherReviewConclusions === true
    ) {
      throw new ContinuityD2aG3Error(
        'ISOLATION_BOUNDARY_VIOLATION',
        'ISOLATION_BOUNDARY_VIOLATION: Cross-tool review MUST carry only the selected draft excerpt; sharing full history, author private context, or peer review verdicts is forbidden (US-136)',
        422,
      );
    }

    if (input.grantExecutionAuthorityToReviewer === true) {
      throw new ContinuityD2aG3Error(
        'EXECUTION_AUTHORITY_TRANSFER_FORBIDDEN',
        'EXECUTION_AUTHORITY_TRANSFER_FORBIDDEN: Execution authority MUST remain strictly in the original authoring tool; reviewer is read-only (US-136)',
        403,
      );
    }

    if (!Number.isInteger(input.sourceVersion) || input.sourceVersion < 1) {
      throw new ContinuityD2aG3Error(
        'INVALID_REVISION_VERSION',
        'sourceVersion must be a positive integer',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    IsoTimestampSchema.parse(now);

    const selectionDigestSha256 = computeSelectionDigestSha256(
      input.selectionExcerpt,
    );
    const reviewPairId = `dtr_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const direction: ReviewDirection = input.direction ?? 'tool_a_to_tool_b';
    const currency = input.currency ?? 'CNY';
    const nextVersion = this.bumpTenantVersion(input.tenantId);

    const record: CrossToolSameVersionReviewRecord = {
      reviewPairId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      createdByActorId: input.actorId,
      direction,
      authorToolId: input.authorToolId,
      authorSurface: input.authorSurface,
      reviewerToolId: input.reviewerToolId,
      reviewerSurface: input.reviewerSurface,
      sourceVersion: input.sourceVersion,
      selectionExcerpt: input.selectionExcerpt,
      selectionDigestSha256,
      isolationGuarantees: {
        selectedDraftOnly: true,
        fullHistoryShared: false,
        authorPrivateContextShared: false,
        otherReviewerVerdictsShared: false,
      },
      authorityGuarantees: {
        executionAuthorityOwnerToolId: input.authorToolId,
        executionAuthorityRetainedBySourceTool: true,
        reviewerExecutionAuthority: 'read_only_review_only',
      },
      authorDelegation: {
        delegationSource: `author:${input.authorToolId}`,
        toolId: input.authorToolId,
        clientSurface: input.authorSurface,
        modelId: input.authorModelId,
        modelVisibility: input.authorModelVisibility ?? 'disclosed',
        purpose: 'authoring',
        estimatedCostCents: input.authorEstimatedCostCents ?? 0,
        currency,
        costOwnerToolId: input.authorToolId,
        executionAuthority: 'author_owner',
      },
      reviewerDelegation: {
        delegationSource: `review:${input.reviewerToolId}`,
        toolId: input.reviewerToolId,
        clientSurface: input.reviewerSurface,
        modelId: input.reviewerModelId,
        modelVisibility: input.reviewerModelVisibility ?? 'disclosed',
        purpose: 'independent_review',
        estimatedCostCents: input.reviewerEstimatedCostCents ?? 0,
        currency,
        costOwnerToolId: input.reviewerToolId,
        executionAuthority: 'read_only_review_only',
      },
      toolASubmission: null,
      toolBSubmission: null,
      contractReview: null,
      status: 'pending_review',
      revisionHistory: [],
      version: nextVersion,
      createdAt: now,
      updatedAt: now,
    };

    this.reviewsById.set(reviewPairId, record);
    return { review: structuredClone(record), version: nextVersion };
  }

  submitCrossToolReview(
    input: SubmitCrossToolReviewInput,
  ): { review: CrossToolSameVersionReviewRecord; version: number } {
    const existing = this.reviewsById.get(input.reviewPairId);
    if (!existing || existing.tenantId !== input.tenantId) {
      throw new ContinuityD2aG3Error(
        'REVIEW_NOT_FOUND',
        `Cross-tool review "${input.reviewPairId}" not found`,
        404,
      );
    }

    if (input.requestExecutionAuthority === true) {
      throw new ContinuityD2aG3Error(
        'EXECUTION_AUTHORITY_TRANSFER_FORBIDDEN',
        'EXECUTION_AUTHORITY_TRANSFER_FORBIDDEN: Reviewer cannot acquire execution authority from the authoring tool (US-136)',
        403,
      );
    }

    const isAuthorSide = input.toolId === existing.authorToolId;
    const isReviewerSide = input.toolId === existing.reviewerToolId;
    if (!isAuthorSide && !isReviewerSide) {
      throw new ContinuityD2aG3Error(
        'UNRECOGNIZED_REVIEWER_TOOL',
        `Tool "${input.toolId}" is not part of review pair "${existing.reviewPairId}"`,
        422,
      );
    }

    // Strict same-version precondition check (412 on mismatch)
    if (input.reviewVersion !== existing.sourceVersion) {
      throw new ContinuityD2aG3Error(
        'VERSION_MISMATCH_412',
        `VERSION_MISMATCH_412: sourceVersion (${existing.sourceVersion}) !== reviewVersion (${input.reviewVersion}); cross-tool review requires exact same version (US-136)`,
        412,
        {
          sourceVersion: existing.sourceVersion,
          reviewVersion: input.reviewVersion,
        },
      );
    }

    const reviewedDigest =
      input.reviewedDigestSha256 ?? existing.selectionDigestSha256;
    Sha256HexSchema.parse(reviewedDigest);

    if (reviewedDigest !== existing.selectionDigestSha256) {
      throw new ContinuityD2aG3Error(
        'VERSION_MISMATCH_412',
        `VERSION_MISMATCH_412: reviewedDigestSha256 does not match isolated selectionDigestSha256 for sourceVersion v${existing.sourceVersion} (US-136)`,
        412,
        {
          expectedDigest: existing.selectionDigestSha256,
          reviewedDigest,
        },
      );
    }

    const priorSubmission = isAuthorSide
      ? existing.toolASubmission
      : existing.toolBSubmission;
    const now =
      input.now ?? priorSubmission?.submittedAt ?? new Date().toISOString();
    IsoTimestampSchema.parse(now);
    // Compare retries using the timestamp and generated finding IDs of the accepted receipt.
    const submittedAt = priorSubmission?.submittedAt ?? now;

    const contractEntry = DualToolReviewEntrySchema.parse({
      toolId: input.toolId,
      clientSurface: input.clientSurface,
      reviewedDigest,
      verdict: input.verdict,
      reviewedAt: submittedAt,
    });

    const findings: CrossToolReviewFinding[] = (input.findings ?? []).map(
      (f, idx) => ({
        findingId:
          f.findingId ??
          priorSubmission?.findings[idx]?.findingId ??
          `fnd_${existing.reviewPairId.slice(-6)}_${idx + 1}_${randomUUID().slice(0, 4)}`,
        reviewerToolId: input.toolId,
        severity: f.severity,
        summary: f.summary,
        suggestedChange: f.suggestedChange,
      }),
    );

    const delegationDefaults = isAuthorSide
      ? existing.authorDelegation
      : existing.reviewerDelegation;

    const submission: CrossToolReviewSubmission = {
      toolId: input.toolId,
      clientSurface: input.clientSurface,
      modelId: input.modelId ?? delegationDefaults.modelId,
      modelVisibility: input.modelVisibility ?? delegationDefaults.modelVisibility,
      reviewVersion: input.reviewVersion,
      reviewedDigestSha256: reviewedDigest,
      verdict: input.verdict,
      findings,
      estimatedCostCents:
        input.estimatedCostCents ?? delegationDefaults.estimatedCostCents,
      currency: input.currency ?? delegationDefaults.currency,
      executionAuthority: 'read_only_review_only',
      submittedByActorId: input.actorId,
      submittedAt,
      contractEntry,
    };

    if (priorSubmission) {
      if (!isDeepStrictEqual(priorSubmission, submission)) {
        throw new ContinuityD2aG3Error(
          'REVIEW_ALREADY_SUBMITTED',
          'A different review is already submitted for this tool and source version (US-136)',
          409,
        );
      }
      return { review: structuredClone(existing), version: existing.version };
    }

    const toolASubmission = isAuthorSide ? submission : existing.toolASubmission;
    const toolBSubmission = isReviewerSide ? submission : existing.toolBSubmission;
    const contractReview =
      toolASubmission && toolBSubmission
        ? DualToolSameVersionReviewSchema.parse({
            reviewPairId: existing.reviewPairId,
            tenantId: existing.tenantId,
            targetVersionDigest: existing.selectionDigestSha256,
            toolA: toolASubmission.contractEntry,
            toolB: toolBSubmission.contractEntry,
          })
        : null;

    const nextVersion = this.bumpTenantVersion(input.tenantId);
    existing.toolASubmission = toolASubmission;
    existing.toolBSubmission = toolBSubmission;
    existing.contractReview = contractReview;
    existing.status = contractReview ? 'dual_reviewed' : 'partially_reviewed';
    existing.version = nextVersion;
    existing.updatedAt = now;

    return { review: structuredClone(existing), version: nextVersion };
  }

  recordRevisionDisposition(
    input: RecordRevisionDispositionInput,
  ): { review: CrossToolSameVersionReviewRecord; version: number } {
    const existing = this.reviewsById.get(input.reviewPairId);
    if (!existing || existing.tenantId !== input.tenantId) {
      throw new ContinuityD2aG3Error(
        'REVIEW_NOT_FOUND',
        `Cross-tool review "${input.reviewPairId}" not found`,
        404,
      );
    }

    if (
      !Number.isInteger(input.newVersion) ||
      input.newVersion <= existing.sourceVersion
    ) {
      throw new ContinuityD2aG3Error(
        'INVALID_REVISION_VERSION',
        `newVersion (${input.newVersion}) must be strictly greater than current sourceVersion (${existing.sourceVersion})`,
        422,
      );
    }

    const knownFindingIds = new Set<string>();
    for (const f of existing.toolASubmission?.findings ?? []) {
      knownFindingIds.add(f.findingId);
    }
    for (const f of existing.toolBSubmission?.findings ?? []) {
      knownFindingIds.add(f.findingId);
    }

    const now = input.now ?? new Date().toISOString();
    IsoTimestampSchema.parse(now);

    const resolutions: RevisionFindingResolution[] = input.resolutions.map((r) => {
      if (!knownFindingIds.has(r.findingId)) {
        throw new ContinuityD2aG3Error(
          'FINDING_NOT_FOUND',
          `Review finding "${r.findingId}" does not exist on review "${existing.reviewPairId}"`,
          422,
        );
      }
      return {
        findingId: r.findingId,
        disposition: r.disposition,
        rationale: r.rationale,
        appliedInVersion: input.newVersion,
        resolvedByActorId: input.actorId,
        resolvedAt: now,
      };
    });

    const prevVersion = existing.sourceVersion;
    const newDigest = computeSelectionDigestSha256(input.newSelectionExcerpt);
    const nextTenantVersion = this.bumpTenantVersion(input.tenantId);

    existing.revisionHistory.push({
      fromVersion: prevVersion,
      toVersion: input.newVersion,
      newSelectionDigestSha256: newDigest,
      resolutions,
      updatedAt: now,
    });

    existing.sourceVersion = input.newVersion;
    existing.selectionExcerpt = input.newSelectionExcerpt;
    existing.selectionDigestSha256 = newDigest;
    existing.toolASubmission = null;
    existing.toolBSubmission = null;
    existing.contractReview = null;
    existing.status = 'revised';
    existing.version = nextTenantVersion;
    existing.updatedAt = now;

    return { review: structuredClone(existing), version: nextTenantVersion };
  }

  getReview(
    tenantId: string,
    reviewPairId: string,
  ): CrossToolSameVersionReviewRecord | null {
    const rec = this.reviewsById.get(reviewPairId);
    if (!rec || rec.tenantId !== tenantId) return null;
    return structuredClone(rec);
  }

  listReviews(
    tenantId: string,
    projectId?: string,
  ): CrossToolSameVersionReviewRecord[] {
    const results: CrossToolSameVersionReviewRecord[] = [];
    for (const rec of this.reviewsById.values()) {
      if (rec.tenantId !== tenantId) continue;
      if (projectId && rec.projectId !== projectId) continue;
      results.push(structuredClone(rec));
    }
    return results.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

declare global {
  var __opcorbitContinuityD2aG3Engine: ContinuityD2aG3Engine | undefined;
}

export function getContinuityD2aG3Engine(): ContinuityD2aG3Engine {
  if (!globalThis.__opcorbitContinuityD2aG3Engine) {
    globalThis.__opcorbitContinuityD2aG3Engine = new ContinuityD2aG3Engine();
  }
  return globalThis.__opcorbitContinuityD2aG3Engine;
}

export function resetContinuityD2aG3Engine(): ContinuityD2aG3Engine {
  globalThis.__opcorbitContinuityD2aG3Engine = new ContinuityD2aG3Engine();
  return globalThis.__opcorbitContinuityD2aG3Engine;
}
