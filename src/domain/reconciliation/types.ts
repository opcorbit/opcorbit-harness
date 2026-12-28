import { z } from 'zod';
import {
  ActorIdSchema,
  ByosClientKindSchema,
  EpochSchema,
  ExecutionModeSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from '@contracts/identity';
import {
  HandoffIdSchema,
  HandoffReceiptSchema,
  HandoffReturnSchema,
  HandoffTargetKindSchema,
  HandoffTargetSchema,
} from '@contracts/handoff-r0';
import {
  BillingSourceMirrorRecordSchema,
  DedupedLogicalUsageItemSchema,
  ReconciliationSummarySchema,
} from '@contracts/reconciliation';

export class ReconciliationDomainError extends Error {
  readonly code: string;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;

  constructor(
    code: string,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422 = 422,
  ) {
    super(message);
    this.name = 'ReconciliationDomainError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/* ==========================================================================
 * US-123: Precondition Evaluation (Business Input vs Execution Authorization)
 * ========================================================================== */

export const PreconditionBranchInputSchema = z.object({
  branchId: z.string().min(2).max(64),
  branchTitle: z.string().min(1).max(160),
  requiredBusinessInputs: z.array(z.string().min(1).max(64)),
  providedBusinessInputs: z.record(z.string(), z.unknown()).default({}),
  affectedConclusions: z.array(z.string().min(1).max(200)).default([]),
  requiresPaidExecution: z.boolean().default(true),
  executionAuthorizationGranted: z.boolean().default(false),
  executionAuthorizationTokenId: z.string().min(4).max(128).nullable().default(null),
});

export const EvaluatePreconditionsInputSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  workItemId: z.string().min(3).max(64),
  actorId: ActorIdSchema,
  questionVersion: z.number().int().positive().default(1),
  answeredQuestionVersion: z.number().int().positive().nullable().default(null),
  /**
   * Explicit flag confirming whether a separate execution/spend authorization
   * (distinct from business data like budget numbers) has been granted.
   */
  globalExecutionAuthorizationGranted: z.boolean().default(false),
  globalAuthorizationNote: z.string().max(240).nullable().default(null),
  /**
   * Synthetic-only flag enforced at domain & API boundary.
   */
  syntheticOnly: z.literal(true).default(true),
  branches: z.array(PreconditionBranchInputSchema).min(1),
  evaluatedAt: IsoTimestampSchema.optional(),
});

export type PreconditionBranchInput = z.infer<typeof PreconditionBranchInputSchema>;
export type EvaluatePreconditionsInput = z.input<typeof EvaluatePreconditionsInputSchema>;

export interface PreconditionClarificationItem {
  clarificationId: string;
  branchId: string;
  kind: 'missing_business_input' | 'missing_execution_authorization' | 'question_version_conflict';
  missingFields: string[];
  question: string;
  options: string[];
  allowFreeText: boolean;
  affectedConclusions: string[];
  defaultAutoSubmitted: false;
  actionableGuidance: string;
}

export type PreconditionOverallStatus =
  | 'ready'
  | 'partial_blocked_missing_business_input'
  | 'blocked_missing_business_input'
  | 'blocked_missing_execution_authorization'
  | 'blocked_missing_both_input_and_authorization'
  | 'blocked_question_version_conflict';

export interface EvaluatePreconditionsResult {
  workItemId: string;
  tenantId: string;
  projectId: string;
  overallStatus: PreconditionOverallStatus;
  missingBusinessInput: boolean;
  missingExecutionAuthorization: boolean;
  questionVersionConflict: boolean;
  /**
   * Hard invariant (US-123): Answering business values (such as budget amount)
   * NEVER implicitly authorizes spend or paid execution.
   */
  businessInputDoesNotGrantSpendAuthorization: true;
  /**
   * Hard invariant (US-123): Zero new paid delegations in every negative case.
   */
  newPaidDelegationsCount: 0;
  paidDelegationDispatched: false;
  autoChargeTriggered: false;
  runnableBranchIds: string[];
  blockedByInputBranchIds: string[];
  blockedByAuthBranchIds: string[];
  clarifications: PreconditionClarificationItem[];
  evaluatedAt: string;
}

/* ==========================================================================
 * US-124: Explain First, Then Revise on Explicit Confirmation
 * ========================================================================== */

export const DraftSectionSchema = z.object({
  sectionId: z.string().min(1).max(64),
  heading: z.string().min(1).max(160),
  body: z.string().min(1).max(4000),
  evidenceIds: z.array(z.string().min(2).max(128)).default([]),
  assumptions: z.array(z.string().min(1).max(300)).default([]),
});

export const ExplainAndReviseInputSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  draftId: z.string().min(4).max(128),
  currentVersion: z.number().int().positive(),
  actorId: ActorIdSchema,
  targetSectionId: z.string().min(1).max(64),
  sections: z.array(DraftSectionSchema).min(1),
  questionPrompt: z.string().min(1).max(1000),
  counterexampleQuery: z.string().min(1).max(1000).optional(),
  candidateFactCorrection: z.string().min(1).max(1000).optional(),
  proposedRevisedBody: z.string().min(1).max(4000).optional(),
  /**
   * Must be explicitly true to create a revised draft version (V+1).
   * False/omitted strictly stays in explanation-only mode with zero draft mutation.
   */
  confirmRevision: z.boolean().default(false),
  /**
   * If true, indicates explaining requires invoking a new model run;
   * requires meteringAuthorizationGranted === true or blocks with 0 calls.
   */
  requiresNewModelRun: z.boolean().default(false),
  meteringAuthorizationGranted: z.boolean().default(false),
  confirmedOriginalJudgmentError: z.boolean().default(false),
  affectedJudgmentRefs: z.array(z.string().min(1).max(128)).default([]),
  syntheticOnly: z.literal(true).default(true),
  now: IsoTimestampSchema.optional(),
});

export type DraftSection = z.infer<typeof DraftSectionSchema>;
export type ExplainAndReviseInput = z.input<typeof ExplainAndReviseInputSchema>;

export interface SectionRevisionDiff {
  sectionId: string;
  heading: string;
  changed: boolean;
  beforeBody: string;
  afterBody: string;
  reusableUnchanged: boolean;
}

export interface ExplainAndReviseResult {
  draftId: string;
  tenantId: string;
  phase: 'explained_only' | 'metering_authorization_required' | 'revised_version_created';
  currentVersion: number;
  resultingVersion: number;
  draftMutated: boolean;
  newVersionCreated: boolean;
  newPaidDelegationsCount: number;
  explanation: {
    targetSectionId: string;
    targetHeading: string;
    rationaleSummary: string;
    citedEvidenceIds: string[];
    evidenceStatus: 'grounded' | 'missing_evidence_pending_verification';
    assumptions: string[];
    counterexampleAnalysis: string | null;
    candidateCorrection: {
      factText: string;
      status: 'candidate_only' | 'applied_to_revision';
    } | null;
    affectedOriginalJudgments: string[];
  };
  revision: {
    previousVersion: number;
    newVersion: number;
    revisedSectionIds: string[];
    reusableSectionIds: string[];
    sectionDiffs: SectionRevisionDiff[];
    previousVersionSnapshot: DraftSection[];
    newVersionSections: DraftSection[];
  } | null;
  evaluatedAt: string;
}

/* ==========================================================================
 * US-126 & US-139: Dual-Target Handoff & Sanitized Handoff Draft Ledger
 * ========================================================================== */

export const HandoffCarryItemStatusSchema = z.enum([
  'decided_approved',
  'rejected_suggestion',
  'pending_reverification',
  'unverified_receipt',
]);

export const HandoffCarryItemSchema = z.object({
  itemId: z.string().min(2).max(128),
  title: z.string().min(1).max(200),
  status: HandoffCarryItemStatusSchema,
  ownerActorId: ActorIdSchema,
  nextCheckpoint: z.string().min(2).max(200),
  sourceRefId: z.string().min(2).max(128),
  sourceVersion: z.number().int().positive(),
  allowedReference: z.boolean().default(true),
  revoked: z.boolean().default(false),
  sanitizedSummary: z.string().min(1).max(1000),
});

export const DispatchDualTargetHandoffInputSchema = z.object({
  handoffGroupId: z.string().min(6).max(128),
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  workItemId: z.string().min(4).max(64),
  sourceThreadId: z.string().min(4).max(128),
  sourceVersion: z.number().int().positive(),
  approvalVersion: z.number().int().positive(),
  policyEpoch: EpochSchema,
  requestedByActorId: ActorIdSchema,
  explicitlyAuthorized: z.boolean().default(true),
  alignedUsIds: z.array(z.string().min(3).max(32)).min(1),
  sharedExcerptText: z.string().min(1).max(4000).optional(),
  sharedExcerptDigest: Sha256HexSchema.optional(),
  targets: z.array(HandoffTargetSchema).min(1).max(2),
  /**
   * Explicit guardrail test input: if caller attempts to auto-dispatch to a
   * manual_external_draft target without verified native write capability,
   * the dispatcher strictly blocks external auto-send and preserves draft-only mode.
   */
  attemptAutoExternalDispatch: z.boolean().default(false),
  carryItems: z.array(HandoffCarryItemSchema).default([]),
  syntheticOnly: z.literal(true).default(true),
  createdAt: IsoTimestampSchema.optional(),
});

export type HandoffCarryItem = z.infer<typeof HandoffCarryItemSchema>;
export type DispatchDualTargetHandoffInput = z.input<
  typeof DispatchDualTargetHandoffInputSchema
>;

export const RecordDualTargetReturnInputSchema = z.object({
  tenantId: TenantIdSchema,
  handoffGroupId: z.string().min(6).max(128),
  handoffId: HandoffIdSchema,
  gateId: z.string().min(3).max(64),
  targetThreadId: z.string().min(4).max(128),
  returnedForSourceVersion: z.number().int().positive(),
  returnPayloadDigest: Sha256HexSchema,
  returnLocation: z.string().min(3).max(200),
  coveredUsIds: z.array(z.string().min(3).max(32)).default([]),
  acceptedByActorId: ActorIdSchema.nullable(),
  returnedAt: IsoTimestampSchema.optional(),
});

export type RecordDualTargetReturnInput = z.input<
  typeof RecordDualTargetReturnInputSchema
>;

export interface TargetDispatchLedgerEntry {
  handoffId: string;
  targetRoleLabel: string;
  targetKind: z.infer<typeof HandoffTargetKindSchema>;
  targetThreadId: string;
  gateId: string;
  returnLocation: string;
  requiredReturnFields: string[];
  manualDraftOnly: boolean;
  externalSendExecuted: false;
  statusLabel: string;
  receipt: z.infer<typeof HandoffReceiptSchema>;
}

export interface UsAlignmentRow {
  usId: string;
  coveredByTargets: string[];
  pendingTargets: string[];
  versionMatched: boolean;
}

export interface DualTargetHandoffLedgerRecord {
  handoffGroupId: string;
  tenantId: string;
  projectId: string;
  workItemId: string;
  sourceThreadId: string;
  sourceVersion: number;
  approvalVersion: number;
  policyEpoch: number;
  sharedExcerptDigest: string;
  requestedByActorId: string;
  alignedUsIds: string[];
  overallStatus:
    | 'draft_only'
    | 'dispatched_pending_returns'
    | 'partial_pending'
    | 'all_acknowledged'
    | 'version_conflict_detected';
  allTargetsCompleted: boolean;
  externalAutoDispatchBlocked: boolean;
  externalWriteExecuted: false;
  targets: TargetDispatchLedgerEntry[];
  returns: Array<z.infer<typeof HandoffReturnSchema>>;
  versionConflicts: Array<{
    handoffId: string;
    targetThreadId: string;
    returnedForSourceVersion: number;
    currentSourceVersion: number;
    reason: string;
  }>;
  alignmentMatrix: UsAlignmentRow[];
  sanitizedDraft: {
    decidedApproved: HandoffCarryItem[];
    rejectedSuggestions: HandoffCarryItem[];
    pendingReverification: HandoffCarryItem[];
    unverifiedReceipts: HandoffCarryItem[];
    revokedReferenceIds: string[];
    sessionClosePreservesPending: true;
  };
  createdAt: string;
  updatedAt: string;
}

/* ==========================================================================
 * US-134: Verified Capability Inventory
 * ========================================================================== */

export const CapabilityInventoryQuerySchema = z.object({
  requestedTaskKind: z
    .enum(['readonly_research', 'change_review', 'external_delivery', 'internal_draft'])
    .default('readonly_research'),
  requireExternalDelivery: z.boolean().default(false),
  requirePerCallInterception: z.boolean().default(false),
  requireNativeSessionAttach: z.boolean().default(false),
  byosSubscriptionVerified: z.boolean().default(true),
  byokKeyConfigured: z.boolean().default(true),
  n1xEndpointHealthy: z.boolean().default(true),
  modelIdentityVisible: z.boolean().default(true),
});

export type CapabilityInventoryQuery = z.input<typeof CapabilityInventoryQuerySchema>;

export interface CapabilityPathCard {
  pathId: 'byos_agy' | 'byos_codex' | 'byok' | 'n1x_vllm' | 'manual_tools';
  executionMode: z.infer<typeof ExecutionModeSchema> | 'manual_handoff_only';
  toolName: string;
  byosClient: z.infer<typeof ByosClientKindSchema> | null;
  availableModels: string[];
  modelIdentityKnown: boolean;
  accountOwnershipScope: string;
  verifiedCapabilities: string[];
  limitations: string[];
  meteringMethod: string;
  returnFormat: string;
  retryInterceptionSupported: boolean;
  rawProviderCaptureRequired: boolean;
  externalCustomerDeliveryBlocked: boolean;
  nativeSessionAttachSupported: boolean;
  autoDelegationAllowed: boolean;
  recommendedAction:
    | 'allow_single_delegation'
    | 'keep_in_current_tool'
    | 'manual_handoff_only'
    | 'blocked';
  rejectionReasons: string[];
  internalSelfUseNotice: string | null;
}

export interface CapabilityInventoryResult {
  toolAndModelStrictlySeparated: true;
  delegationsInitiated: 0;
  requestedTaskKind: z.infer<typeof CapabilityInventoryQuerySchema>['requestedTaskKind'];
  cards: CapabilityPathCard[];
  generatedAt: string;
}

/* ==========================================================================
 * US-138: Source Mirror Reconciliation (Read-Only Diff, Zero K2 Mutation)
 * ========================================================================== */

export const K2QuotaLedgerSnapshotEntrySchema = z.object({
  logicalDelegationId: z.string().min(4).max(128),
  reservedCents: z.number().int().nonnegative(),
  settledCents: z.number().int().nonnegative().nullable(),
  status: z.enum([
    'reserved',
    'settled',
    'released_unexecuted',
    'pending_remote_unknown',
    'manual_closed',
    'reconciled_after_manual_close',
  ]),
  unknownCostUpperBoundCents: z.number().int().nonnegative().nullable().default(null),
});

export const ReconcileSourceMirrorsInputSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  periodLabel: z.string().min(4).max(64),
  actorId: ActorIdSchema,
  executionModeByDelegation: z
    .record(z.string(), ExecutionModeSchema)
    .default({}),
  defaultExecutionMode: ExecutionModeSchema.default('byok'),
  records: z.array(BillingSourceMirrorRecordSchema),
  /**
   * Optional read-only snapshot of K2's quota ledger for diff comparison ONLY.
   * K3 NEVER mutates K2's quota ledger.
   */
  quotaLedgerSnapshot: z.array(K2QuotaLedgerSnapshotEntrySchema).default([]),
  syntheticOnly: z.literal(true).default(true),
  generatedAt: IsoTimestampSchema.optional(),
});

export type K2QuotaLedgerSnapshotEntry = z.infer<typeof K2QuotaLedgerSnapshotEntrySchema>;
export type ReconcileSourceMirrorsInput = z.input<typeof ReconcileSourceMirrorsInputSchema>;

export interface ReconciliationLedgerDiff {
  logicalDelegationId: string;
  displayName: string;
  diffType:
    | 'matched'
    | 'amount_mismatch'
    | 'missing_in_k2_snapshot'
    | 'unknown_pending_reconciliation';
  reconciledActualPaidCents: number | null;
  k2SnapshotSettledCents: number | null;
  deltaCents: number | null;
  note: string;
}

export interface PendingReviewMirrorItem {
  mirrorKey: string;
  reason: string;
  displayName: string;
  logicalDelegationId: string;
}

export interface ReconcileSourceMirrorsResult {
  reconciliationRunId: string;
  tenantId: string;
  projectId: string;
  periodLabel: string;
  rawRecordCount: number;
  dedupedCount: number;
  sameNameDistinctIdPreserved: true;
  unknownStrictlySeparatedFromKnown: true;
  /**
   * Hard architectural invariant (Role K3): NEVER mutates K2's quota ledger.
   */
  quotaLedgerMutated: false;
  items: Array<z.infer<typeof DedupedLogicalUsageItemSchema>>;
  summary: z.infer<typeof ReconciliationSummarySchema>;
  reconciliationDiffs: ReconciliationLedgerDiff[];
  pendingReviewItems: PendingReviewMirrorItem[];
  byDisplayNameAudit: Array<{
    displayName: string;
    distinctLogicalDelegationIds: string[];
    keptSeparate: boolean;
  }>;
}
