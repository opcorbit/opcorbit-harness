/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-A3 · EVIDENCE Service Implementation.
 *
 * Covers:
 * - Attachments & revision/sheet/range-bound selection reads (`POST /attachments`, `GET /attachments/:id/selection`)
 * - Message evidence with F3 strict separation of `sourceLinkKey` vs `targetMessageId` (`GET /messages/:mid/evidence`)
 * - Staged next-turn context manifests + `ContextManifestPort` + `noTransfer` (`POST /contexts`)
 * - Strictly private personal bookmarks (`POST /bookmarks`, `GET /bookmarks`, `GET /bookmarks/:id`)
 * - Verified project artifacts with denied/rejected audit (`POST /artifacts`, `GET /artifacts/:id`)
 * - Artifact task plan & partial-retry batch creation without starting execution (`GET /artifacts/:id/plan`, `POST /plans/:id/tasks`, `GET /plans/:id`)
 *
 * Commercial Isolation Guarantee: imports ONLY from `../core/index.ts` and sibling `./validation.ts`.
 */

import {
  executeIdempotentCommand,
  isValidWb30Identifier,
  parseSpace,
  sha256Hex,
  wb30Err,
  wb30Ok,
  type AuditPort,
  type ClockPort,
  type ConfirmedKnowledgeItem,
  type ContextManifestPort,
  type ContextManifestSnapshot,
  type CreateArtifactCmd,
  type CreateAttachmentCmd,
  type CreateAttachmentResult,
  type CreateBookmarkCmd,
  type CreateBookmarkResult,
  type CreatePlanTasksCmd,
  type CreatePlanTasksResult,
  type GetArtifactPlanResult,
  type GetArtifactResult,
  type GetAttachmentSelectionResult,
  type GetMessageEvidenceResult,
  type GetPlanResult,
  type KnowledgeRefPort,
  type OperationStorePort,
  type OutboxPort,
  type StageContextCmd,
  type StageContextResult,
  type ThreadMessageSnapshot,
  type ThreadReadPort,
  type TransactionRunnerPort,
  type TransactionalStateSlice,
  type Wb30ActorContext,
  type Wb30AttachmentProcessingStatus,
  type Wb30AttachmentRange,
  type Wb30AttachmentSelectionSpec,
  type Wb30EvidenceCitation,
  type Wb30PlanTaskItemIntent,
  type Wb30PlanTaskItemOutcome,
  type Wb30PlanTaskPreview,
  type Wb30Receipt,
  type Wb30Ref,
  type Wb30Result,
  type Wb30Space,
  type Wb30TransactionContext,
  type Wb30AuthorizeFn,
} from '../core/index.ts';
import {
  assertSafeEvidenceInput,
  parseA1Bounds,
  parseAttachmentSelectionSpec,
  parseCreateArtifactCmd,
  parseCreateAttachmentCmd,
  parseCreateBookmarkCmd,
  parseCreatePlanTasksCmd,
  parseStageContextCmd,
  refsEqual,
  spaceKey,
  spacesEqual,
} from './validation.ts';

// ---------------------------------------------------------------------------
// Public Ports & Extended Types
// ---------------------------------------------------------------------------

export interface ProjectAccessPort {
  canWriteProject?(
    actor: Wb30ActorContext,
    input: Readonly<{
      projectId: string;
      action: string;
      sourceSpace: Wb30Space;
      botId?: string;
    }>,
  ): Promise<Wb30Result<void>>;
}

export type WorkItemCreationInput = Readonly<{
  tenantId: string;
  actorId: string;
  planId: string;
  planRevision: string;
  targetProjectId: string;
  sourceRef: Wb30Ref;
  task: Wb30PlanTaskItemIntent;
  carryIds: readonly string[];
  attemptNumber: number;
}>;

export type WorkItemCreationResult =
  | Readonly<{
      ok: true;
      workItemId: string;
      receiptId: string;
      executionStarted: false;
    }>
  | Readonly<{
      ok: false;
      reason: string;
      retryable?: boolean;
    }>;

export interface WorkItemCreatorPort {
  createWorkItem(
    input: WorkItemCreationInput,
    tx?: Wb30TransactionContext,
  ): Promise<WorkItemCreationResult>;
}

export interface EvidenceServicePorts {
  readonly authorize: Wb30AuthorizeFn;
  readonly operationStore: OperationStorePort;
  readonly auditStore: AuditPort;
  readonly outboxStore: OutboxPort;
  readonly clock: ClockPort;
  readonly transactionRunner: TransactionRunnerPort;
  readonly threadReadPort: ThreadReadPort;
  readonly knowledgeRefPort: KnowledgeRefPort;
  readonly projectAccessPort?: ProjectAccessPort;
  readonly workItemCreator?: WorkItemCreatorPort;
  readonly registerTransactionalSlice?: (slice: TransactionalStateSlice) => void;
  readonly restoredSnapshot?: unknown;
  readonly attachmentTransferAllowed?: boolean;
  readonly sliceName?: string;
}

export type CreateArtifactResult = Readonly<
  GetArtifactResult & {
    receipt: Wb30Receipt;
  }
>;

export type GetMessageEvidenceQuery = Readonly<{
  space: Wb30Space;
  botId: string;
  conversationId: string;
  targetMessageId: string;
  revision?: string;
  sourceLinkKey?: string | null;
}>;

export type GetAttachmentSelectionQuery = Readonly<{
  attachmentId: string;
  fileRevision: string;
  sheet: string;
  range: Wb30AttachmentRange;
  space?: Wb30Space;
}>;

export type Wb30PrivateBookmarkView = Readonly<{
  bookmarkId: string;
  source: Wb30Ref;
  targetMessageId: string;
  sourceLinkKey: string | null;
  visibility: 'private_personal';
  note: string | null;
  status: 'valid' | 'missing' | 'forbidden';
  invalidReason: string | null;
  createdAt: string;
}>;

export type ListBookmarksResult = Readonly<{
  items: readonly Wb30PrivateBookmarkView[];
  validMessageIds: readonly string[];
}>;

export type MaterializedAttachmentSlice = Readonly<{
  selection: Wb30AttachmentSelectionSpec;
  rows: readonly Readonly<{ rowNumber: number; values: readonly string[] }>[];
}>;

export type MaterializedContextExecutionPayload = Readonly<{
  manifest: ContextManifestSnapshot;
  messages: readonly ThreadMessageSnapshot[];
  attachmentSlices: readonly MaterializedAttachmentSlice[];
  selectedRowMarkers: readonly string[];
  knowledgeItems: readonly ConfirmedKnowledgeItem[];
  attachmentReadsDelta: number;
}>;

export type EvidenceTelemetry = Readonly<{
  attachmentReads: number;
  workItemsCreated: number;
  executionStarts: 0;
  contextMutations: number;
  planMutations: number;
}>;

export type SeedAttachmentInput = Readonly<{
  tenantId: string;
  attachmentId: string;
  space: Wb30Space;
  conversationId?: string | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  contentSha256: string;
  fileRevision: string;
  status: Wb30AttachmentProcessingStatus;
  unavailableReason?: string | null;
  sheets: readonly Readonly<{ sheet: string; totalRows: number }>[];
  rowsBySheet?: Readonly<
    Record<string, readonly Readonly<{ rowNumber: number; values: readonly string[] }>[]>
  >;
  createdBy: string;
  operationId?: string;
  createdAt?: string;
}>;

export type SeedEvidenceInput = Readonly<{
  tenantId: string;
  evidenceId?: string;
  ref: Wb30Ref;
  targetMessageId: string;
  sourceLinkKey: string | null;
  sourceMessageId?: string | null;
  replyMessageId?: string | null;
  ownerActorId?: string | null;
  facts: readonly string[];
  judgments: readonly string[];
  gaps: readonly string[];
  citations: readonly Wb30EvidenceCitation[];
  answerComplete: boolean;
}>;

export type SeedArtifactPlanInput = Readonly<{
  tenantId: string;
  planId: string;
  planRevision?: string;
  artifactId: string;
  artifactRevision: string;
  sourceRef: Wb30Ref;
  initialProjectId: string | null;
  tasks: readonly Wb30PlanTaskPreview[];
  initiallySelectedIds: readonly string[];
  carryIds: readonly string[];
  createdBy: string;
}>;

export type Wb30ConversationAttachmentMetadata = Readonly<{
  attachmentId: string;
  fileRevision: string;
  name: string;
  status: Wb30AttachmentProcessingStatus;
  unavailableReason: string | null;
  availableSelections: readonly Wb30AttachmentSelectionSpec[];
}>;

export type Wb30ConversationContextMetadata = Readonly<{
  attachmentTransferAllowed: boolean;
  attachments: readonly Wb30ConversationAttachmentMetadata[];
}>;

export interface EvidenceService extends ContextManifestPort {
  readonly contextManifestPort: ContextManifestPort;

  /**
   * Strictly read-only metadata view for conversation attachments and channel transfer policy.
   * NEVER slices sheet rows and NEVER increments `attachmentReads`.
   */
  getConversationContextMetadata(
    actor: Wb30ActorContext,
    input: Readonly<{
      conversationId: string;
      space: Wb30Space;
      referencedAttachmentIds?: readonly string[];
    }>,
  ): Promise<Wb30ConversationContextMetadata>;

  createAttachment(
    actor: Wb30ActorContext,
    cmd: unknown,
  ): Promise<Wb30Result<CreateAttachmentResult>>;

  getMessageEvidence(
    actor: Wb30ActorContext,
    query: GetMessageEvidenceQuery,
  ): Promise<Wb30Result<GetMessageEvidenceResult>>;

  getAttachmentSelection(
    actor: Wb30ActorContext,
    query: GetAttachmentSelectionQuery,
  ): Promise<Wb30Result<GetAttachmentSelectionResult>>;

  stageContext(
    actor: Wb30ActorContext,
    cmd: unknown,
  ): Promise<Wb30Result<StageContextResult>>;

  getLatestContextRevision(
    tenantId: string,
    space: Wb30Space,
    botId: string,
    conversationId: string,
  ): string | null;

  materializeContextForExecution(
    actor: Wb30ActorContext,
    input: Readonly<{
      space: Wb30Space;
      botId: string;
      conversationId: string;
      contextRevision: string;
    }>,
  ): Promise<Wb30Result<MaterializedContextExecutionPayload>>;

  createBookmark(
    actor: Wb30ActorContext,
    cmd: unknown,
  ): Promise<Wb30Result<CreateBookmarkResult>>;

  listBookmarks(actor: Wb30ActorContext): Promise<Wb30Result<ListBookmarksResult>>;

  getBookmark(
    actor: Wb30ActorContext,
    bookmarkId: string,
  ): Promise<Wb30Result<Wb30PrivateBookmarkView>>;

  createArtifact(
    actor: Wb30ActorContext,
    cmd: unknown,
  ): Promise<Wb30Result<CreateArtifactResult>>;

  getArtifact(
    actor: Wb30ActorContext,
    query: Readonly<{ artifactId: string; revision?: string }>,
  ): Promise<Wb30Result<GetArtifactResult>>;

  getArtifactPlan(
    actor: Wb30ActorContext,
    query: Readonly<{ artifactId: string; revision?: string }>,
  ): Promise<Wb30Result<GetArtifactPlanResult>>;

  createPlanTasks(
    actor: Wb30ActorContext,
    cmd: unknown,
  ): Promise<Wb30Result<CreatePlanTasksResult>>;

  getPlan(actor: Wb30ActorContext, planId: string): Promise<Wb30Result<GetPlanResult>>;

  // Synthetic test / fixture seeding & readback helpers
  seedAttachment(input: SeedAttachmentInput): void;
  setAttachmentStatus(
    tenantId: string,
    attachmentId: string,
    status: Wb30AttachmentProcessingStatus,
    unavailableReason?: string | null,
  ): void;
  seedEvidence(input: SeedEvidenceInput): void;
  seedArtifactPlan(input: SeedArtifactPlanInput): void;
  getTelemetry(): EvidenceTelemetry;
  captureSnapshot(): unknown;
  restoreSnapshot(snapshot: unknown): void;
}

// ---------------------------------------------------------------------------
// Internal Transactional State Structures
// ---------------------------------------------------------------------------

interface StoredSheetRow {
  readonly rowNumber: number;
  readonly values: readonly string[];
}

interface StoredAttachment {
  readonly tenantId: string;
  readonly attachmentId: string;
  readonly space: Wb30Space;
  readonly conversationId: string | null;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly contentSha256: string;
  readonly fileRevision: string;
  readonly status: Wb30AttachmentProcessingStatus;
  readonly unavailableReason: string | null;
  readonly sheets: readonly Readonly<{ sheet: string; totalRows: number }>[];
  readonly availableSelections: readonly Wb30AttachmentSelectionSpec[];
  readonly rowsBySheet: Readonly<Record<string, readonly StoredSheetRow[]>>;
  readonly createdBy: string;
  readonly operationId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface StoredEvidence {
  readonly tenantId: string;
  readonly evidenceId: string;
  readonly ref: Wb30Ref;
  readonly targetMessageId: string;
  readonly sourceLinkKey: string | null;
  readonly sourceMessageId: string | null;
  readonly replyMessageId: string | null;
  readonly ownerActorId: string | null;
  readonly facts: readonly string[];
  readonly judgments: readonly string[];
  readonly gaps: readonly string[];
  readonly citations: readonly Wb30EvidenceCitation[];
  readonly answerComplete: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface StoredContextManifest {
  readonly tenantId: string;
  readonly actorId: string;
  readonly contextRevision: string;
  readonly space: Wb30Space;
  readonly botId: string;
  readonly conversationId: string;
  readonly messageIds: readonly string[];
  readonly selections: readonly Wb30AttachmentSelectionSpec[];
  readonly knowledgeRefs: readonly Readonly<{
    knowledgeId: string;
    revision: string;
    scope: Wb30Space;
  }>[];
  readonly noTransfer: boolean;
  readonly operationId: string;
  readonly createdAt: string;
}

interface StoredBookmark {
  readonly tenantId: string;
  readonly actorId: string;
  readonly bookmarkId: string;
  readonly source: Wb30Ref;
  readonly targetMessageId: string;
  readonly sourceLinkKey: string | null;
  readonly visibility: 'private_personal';
  readonly note: string | null;
  readonly operationId: string;
  readonly createdAt: string;
}

interface StoredArtifact {
  readonly tenantId: string;
  readonly artifactId: string;
  readonly revision: string;
  readonly title: string;
  readonly source: Wb30Ref;
  readonly sourceVersion: string;
  readonly targetProjectId: string;
  readonly visibility: GetArtifactResult['visibility'];
  readonly selectedExcerpt: string;
  readonly createdBy: string;
  readonly operationId: string;
  readonly createdAt: string;
}

interface StoredPlan {
  readonly tenantId: string;
  readonly planId: string;
  readonly planRevision: string;
  readonly revisionSeq: number;
  readonly artifactId: string;
  readonly artifactRevision: string;
  readonly sourceRef: Wb30Ref;
  readonly initialProjectId: string | null;
  readonly targetProjectId: string | null;
  readonly tasks: readonly Wb30PlanTaskPreview[];
  readonly initiallySelectedIds: readonly string[];
  readonly carryIds: readonly string[];
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface StoredPlanTask {
  readonly tenantId: string;
  readonly planId: string;
  readonly taskId: string;
  readonly idempotencyKey: string;
  readonly targetProjectId: string | null;
  readonly title: string;
  readonly ownerId: string | null;
  readonly dueDate: string | null;
  readonly scope: string;
  readonly status: 'created' | 'failed' | 'draft';
  readonly workItemId: string | null;
  readonly receiptId: string | null;
  readonly attemptCount: number;
  readonly reason: string | null;
  readonly lastOperationId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface SerializedEvidenceState {
  readonly version: 1;
  readonly seq: number;
  readonly attachments: readonly StoredAttachment[];
  readonly evidence: readonly StoredEvidence[];
  readonly contexts: readonly StoredContextManifest[];
  readonly latestContextRev: readonly Readonly<[string, string]>[];
  readonly bookmarks: readonly StoredBookmark[];
  readonly artifacts: readonly StoredArtifact[];
  readonly latestArtifactRev: readonly Readonly<[string, string]>[];
  readonly plans: readonly StoredPlan[];
  readonly planTasks: readonly StoredPlanTask[];
  readonly telemetry: {
    readonly attachmentReads: number;
    readonly workItemsCreated: number;
    readonly contextMutations: number;
    readonly planMutations: number;
  };
}

// ---------------------------------------------------------------------------
// Composite Key Helpers
// ---------------------------------------------------------------------------

function attMapKey(tenantId: string, attachmentId: string): string {
  return `${tenantId}\u0000${attachmentId}`;
}

function evidenceMapKey(
  tenantId: string,
  space: Wb30Space,
  botId: string,
  conversationId: string,
  targetMessageId: string,
  revision: string,
): string {
  return `${tenantId}\u0000${spaceKey(space)}\u0000${botId}\u0000${conversationId}\u0000${targetMessageId}\u0000${revision}`;
}

function convContextKey(
  tenantId: string,
  space: Wb30Space,
  botId: string,
  conversationId: string,
): string {
  return `${tenantId}\u0000${spaceKey(space)}\u0000${botId}\u0000${conversationId}`;
}

function contextMapKey(tenantId: string, contextRevision: string): string {
  return `${tenantId}\u0000${contextRevision}`;
}

function bookmarkMapKey(tenantId: string, actorId: string, bookmarkId: string): string {
  return `${tenantId}\u0000${actorId}\u0000${bookmarkId}`;
}

function artifactRevKey(tenantId: string, artifactId: string, revision: string): string {
  return `${tenantId}\u0000${artifactId}\u0000${revision}`;
}

function artifactLatestKey(tenantId: string, artifactId: string): string {
  return `${tenantId}\u0000${artifactId}`;
}

function planMapKey(tenantId: string, planId: string): string {
  return `${tenantId}\u0000${planId}`;
}

function planTaskMapKey(tenantId: string, planId: string, taskId: string): string {
  return `${tenantId}\u0000${planId}\u0000${taskId}`;
}

// ---------------------------------------------------------------------------
// Default Offline WorkItemCreator (Zero Model Calls, Zero Execution Start)
// ---------------------------------------------------------------------------

const defaultWorkItemCreator: WorkItemCreatorPort = {
  async createWorkItem(input) {
    const hash = sha256Hex(
      `${input.tenantId}:${input.planId}:${input.targetProjectId}:${input.task.taskId}:${input.task.idempotencyKey}`,
    );
    return Object.freeze({
      ok: true as const,
      workItemId: `wi_${hash.slice(0, 16)}`,
      receiptId: `wircpt_${hash.slice(16, 40)}`,
      executionStarted: false as const,
    });
  },
};

// ---------------------------------------------------------------------------
// Range Evaluation Helpers
// ---------------------------------------------------------------------------

function buildAvailableSelections(
  attachmentId: string,
  fileRevision: string,
  sheets: readonly Readonly<{ sheet: string; totalRows: number }>[],
): readonly Wb30AttachmentSelectionSpec[] {
  return Object.freeze(
    sheets.map((s) =>
      Object.freeze({
        attachmentId,
        fileRevision,
        sheet: s.sheet,
        range: Object.freeze({
          kind: 'rows' as const,
          from: s.totalRows >= 2 ? 2 : 1,
          to: s.totalRows,
        }),
      }),
    ),
  );
}

function checkRangeWithinSheet(
  sheetMeta: Readonly<{ sheet: string; totalRows: number }>,
  range: Wb30AttachmentRange,
): { ok: true } | { ok: false; reason: string } {
  if (range.kind === 'rows') {
    if (range.from < 1 || range.to < range.from || range.to > sheetMeta.totalRows) {
      return { ok: false, reason: 'range_out_of_bounds' };
    }
    return { ok: true };
  }
  const parsed = parseA1Bounds(range.a1);
  if (!parsed.ok) {
    return { ok: false, reason: 'invalid_a1_range' };
  }
  if (parsed.data.endRow > sheetMeta.totalRows) {
    return { ok: false, reason: 'range_out_of_bounds' };
  }
  return { ok: true };
}

function sliceSheetRows(
  attachment: StoredAttachment,
  sheetMeta: Readonly<{ sheet: string; totalRows: number }>,
  range: Wb30AttachmentRange,
): readonly StoredSheetRow[] {
  const seededRows = Object.hasOwn(attachment.rowsBySheet, sheetMeta.sheet)
    ? attachment.rowsBySheet[sheetMeta.sheet]
    : undefined;
  const rowMap = new Map<number, readonly string[]>();
  if (seededRows) {
    for (const r of seededRows) {
      rowMap.set(r.rowNumber, r.values);
    }
  }

  const getRowValues = (rowNumber: number): readonly string[] => {
    const existing = rowMap.get(rowNumber);
    if (existing !== undefined) {
      return existing;
    }
    return Object.freeze([
      sheetMeta.sheet,
      `row-${rowNumber}-marker`,
      `${attachment.attachmentId}@${attachment.fileRevision}`,
    ]);
  };

  if (range.kind === 'rows') {
    const out: StoredSheetRow[] = [];
    for (let r = range.from; r <= range.to; r += 1) {
      out.push(Object.freeze({ rowNumber: r, values: Object.freeze([...getRowValues(r)]) }));
    }
    return Object.freeze(out);
  }

  const parsed = parseA1Bounds(range.a1);
  if (!parsed.ok) {
    return Object.freeze([]);
  }
  const { startRow, endRow, startCol, endCol } = parsed.data;
  const out: StoredSheetRow[] = [];
  for (let r = startRow; r <= endRow; r += 1) {
    const fullRow = getRowValues(r);
    const sliced: string[] = [];
    for (let c = startCol; c <= endCol; c += 1) {
      sliced.push(fullRow[c] ?? '');
    }
    out.push(Object.freeze({ rowNumber: r, values: Object.freeze(sliced) }));
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------------------
// Service Factory
// ---------------------------------------------------------------------------

export function createEvidenceService(ports: EvidenceServicePorts): EvidenceService {
  const {
    authorize,
    operationStore,
    auditStore,
    outboxStore,
    clock,
    transactionRunner,
    threadReadPort,
    knowledgeRefPort,
    projectAccessPort,
    workItemCreator = defaultWorkItemCreator,
    attachmentTransferAllowed = true,
    sliceName = 'wb30-evidence',
  } = ports;

  let seq = 0;
  const attachments = new Map<string, StoredAttachment>();
  const evidenceMap = new Map<string, StoredEvidence>();
  const contexts = new Map<string, StoredContextManifest>();
  const latestContextRev = new Map<string, string>();
  const bookmarks = new Map<string, StoredBookmark>();
  const artifacts = new Map<string, StoredArtifact>();
  const latestArtifactRev = new Map<string, string>();
  const plans = new Map<string, StoredPlan>();
  const planTasks = new Map<string, StoredPlanTask>();
  let attachmentReads = 0;
  let workItemsCreated = 0;
  let contextMutations = 0;
  let planMutations = 0;

  function captureSnapshot(): SerializedEvidenceState {
    return structuredClone({
      version: 1 as const,
      seq,
      attachments: Array.from(attachments.values()),
      evidence: Array.from(evidenceMap.values()),
      contexts: Array.from(contexts.values()),
      latestContextRev: Array.from(latestContextRev.entries()),
      bookmarks: Array.from(bookmarks.values()),
      artifacts: Array.from(artifacts.values()),
      latestArtifactRev: Array.from(latestArtifactRev.entries()),
      plans: Array.from(plans.values()),
      planTasks: Array.from(planTasks.values()),
      telemetry: {
        attachmentReads,
        workItemsCreated,
        contextMutations,
        planMutations,
      },
    });
  }

  function restoreSnapshot(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const snap = structuredClone(raw) as SerializedEvidenceState;
    if (snap.version !== 1) return;
    seq = snap.seq;
    attachments.clear();
    for (const a of snap.attachments) {
      attachments.set(attMapKey(a.tenantId, a.attachmentId), Object.freeze(a));
    }
    evidenceMap.clear();
    for (const e of snap.evidence) {
      evidenceMap.set(
        evidenceMapKey(
          e.tenantId,
          e.ref.space,
          e.ref.botId,
          e.ref.conversationId,
          e.targetMessageId,
          e.ref.revision,
        ),
        Object.freeze(e),
      );
    }
    contexts.clear();
    for (const c of snap.contexts) {
      contexts.set(contextMapKey(c.tenantId, c.contextRevision), Object.freeze(c));
    }
    latestContextRev.clear();
    for (const [k, v] of snap.latestContextRev) {
      latestContextRev.set(k, v);
    }
    bookmarks.clear();
    for (const b of snap.bookmarks) {
      bookmarks.set(bookmarkMapKey(b.tenantId, b.actorId, b.bookmarkId), Object.freeze(b));
    }
    artifacts.clear();
    for (const art of snap.artifacts) {
      artifacts.set(artifactRevKey(art.tenantId, art.artifactId, art.revision), Object.freeze(art));
    }
    latestArtifactRev.clear();
    for (const [k, v] of snap.latestArtifactRev) {
      latestArtifactRev.set(k, v);
    }
    plans.clear();
    for (const p of snap.plans) {
      plans.set(planMapKey(p.tenantId, p.planId), Object.freeze(p));
    }
    planTasks.clear();
    for (const t of snap.planTasks) {
      planTasks.set(planTaskMapKey(t.tenantId, t.planId, t.taskId), Object.freeze(t));
    }
    attachmentReads = snap.telemetry.attachmentReads;
    workItemsCreated = snap.telemetry.workItemsCreated;
    contextMutations = snap.telemetry.contextMutations;
    planMutations = snap.telemetry.planMutations;
  }

  if (ports.restoredSnapshot !== undefined) {
    restoreSnapshot(ports.restoredSnapshot);
  }
  if (ports.registerTransactionalSlice) {
    ports.registerTransactionalSlice({
      name: sliceName,
      captureSnapshot,
      restoreSnapshot,
    });
  }

  // -------------------------------------------------------------------------
  // Authorization Helpers
  // -------------------------------------------------------------------------

  async function authorizeAttachmentRead(
    actor: Wb30ActorContext,
    attachment: StoredAttachment,
  ): Promise<Wb30Result<void>> {
    const spaceAuth = await authorize(actor, attachment.space);
    if (!spaceAuth.ok) return spaceAuth;
    if (attachment.space.kind === 'personal' && attachment.createdBy !== actor.actorId) {
      return wb30Err('FORBIDDEN', 'Personal attachments are private to their owner.');
    }
    return wb30Ok(undefined);
  }

  async function authorizeArtifactRead(
    actor: Wb30ActorContext,
    artifact: StoredArtifact,
  ): Promise<Wb30Result<void>> {
    if (artifact.visibility === 'private_personal') {
      if (artifact.createdBy !== actor.actorId) {
        return wb30Err('FORBIDDEN', 'Private personal artifact is only readable by its owner.');
      }
      return wb30Ok(undefined);
    }
    const projSpace: Wb30Space = Object.freeze({
      kind: 'project',
      projectId: artifact.targetProjectId,
    });
    const projAuth = await authorize(actor, projSpace);
    if (!projAuth.ok) return projAuth;
    if (artifact.visibility === 'project_admins' && actor.role !== 'owner') {
      return wb30Err('FORBIDDEN', 'Artifact visibility is restricted to project admins.');
    }
    return wb30Ok(undefined);
  }

  async function verifyExplicitTargetMessage(
    actor: Wb30ActorContext,
    ref: Wb30Ref,
  ): Promise<Wb30Result<ThreadMessageSnapshot>> {
    const res = await threadReadPort.getMessageByRef(actor, ref);
    if (!res.ok) {
      return res;
    }
    // Defense-in-depth F3 guard: reject any ThreadReadPort implementation that
    // mistakenly falls back to a different message or revision.
    if (!refsEqual(res.data.ref, ref)) {
      return wb30Err(
        'NOT_FOUND',
        `Explicit target message "${ref.messageId}@${ref.revision}" did not match returned message.`,
      );
    }
    return res;
  }

  async function verifyExactMessageIds(
    actor: Wb30ActorContext,
    input: Readonly<{
      space: Wb30Space;
      botId: string;
      conversationId: string;
      messageIds: readonly string[];
    }>,
  ): Promise<Wb30Result<readonly ThreadMessageSnapshot[]>> {
    if (input.messageIds.length === 0) {
      return wb30Ok(Object.freeze([]));
    }
    const res = await threadReadPort.getMessagesByIds(actor, input);
    if (!res.ok) {
      return res;
    }
    const byId = new Map<string, ThreadMessageSnapshot>();
    for (const msg of res.data) {
      if (
        spacesEqual(msg.ref.space, input.space) &&
        msg.ref.botId === input.botId &&
        msg.ref.conversationId === input.conversationId
      ) {
        byId.set(msg.ref.messageId, msg);
      }
    }
    const ordered: ThreadMessageSnapshot[] = [];
    for (const id of input.messageIds) {
      const found = byId.get(id);
      if (!found) {
        return wb30Err(
          'NOT_FOUND',
          `Explicit message "${id}" was not found in conversation "${input.conversationId}".`,
        );
      }
      ordered.push(found);
    }
    return wb30Ok(Object.freeze(ordered));
  }

  async function verifyAttachmentSelectionMeta(
    actor: Wb30ActorContext,
    sel: Wb30AttachmentSelectionSpec,
  ): Promise<Wb30Result<StoredAttachment>> {
    const att = attachments.get(attMapKey(actor.tenantId, sel.attachmentId));
    if (!att) {
      return wb30Err('NOT_FOUND', `Attachment "${sel.attachmentId}" was not found.`);
    }
    const readAuth = await authorizeAttachmentRead(actor, att);
    if (!readAuth.ok) return readAuth;

    if (att.status !== 'ready') {
      return wb30Err(
        'CAPABILITY_UNSUPPORTED',
        `Attachment "${sel.attachmentId}" is currently unavailable (${att.status}).`,
        { details: { status: att.status, reason: att.unavailableReason } },
      );
    }
    if (att.fileRevision !== sel.fileRevision) {
      return wb30Err(
        'REVISION_CONFLICT',
        `Attachment "${sel.attachmentId}" fileRevision "${sel.fileRevision}" does not match current "${att.fileRevision}".`,
        { currentRevision: att.fileRevision },
      );
    }
    const sheetMeta = att.sheets.find((s) => s.sheet === sel.sheet);
    if (!sheetMeta) {
      return wb30Err(
        'NOT_FOUND',
        `Sheet "${sel.sheet}" was not found on attachment "${sel.attachmentId}".`,
      );
    }
    const bounds = checkRangeWithinSheet(sheetMeta, sel.range);
    if (!bounds.ok) {
      return wb30Err(
        'VALIDATION_ERROR',
        `Selection range is out of bounds for sheet "${sel.sheet}" (${bounds.reason}).`,
      );
    }
    return wb30Ok(att);
  }

  // -------------------------------------------------------------------------
  // 1. POST /attachments
  // -------------------------------------------------------------------------

  async function createAttachment(
    actor: Wb30ActorContext,
    rawCmd: unknown,
  ): Promise<Wb30Result<CreateAttachmentResult>> {
    const parsedRes = parseCreateAttachmentCmd(rawCmd);
    if (!parsedRes.ok) return parsedRes;
    const cmd: CreateAttachmentCmd = parsedRes.data;

    return executeIdempotentCommand({
      actor,
      action: 'wb30.evidence.attachment.create',
      cmd: {
        operationId: cmd.operationId,
        space: cmd.space,
        expectedRevision: cmd.expectedRevision,
        expectedPolicyEpoch: cmd.expectedPolicyEpoch,
      },
      payload: {
        conversationId: cmd.conversationId ?? null,
        name: cmd.name,
        mimeType: cmd.mimeType,
        sizeBytes: cmd.sizeBytes,
        contentSha256: cmd.contentSha256,
        sheets: cmd.sheets ?? [],
      },
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        conversationId: cmd.conversationId ?? null,
        mimeType: cmd.mimeType,
        sizeBytes: cmd.sizeBytes,
        contentSha256: cmd.contentSha256,
      },
      execute: async (_tx, parsedCmd) => {
        if (parsedCmd.expectedRevision !== null) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Creating a new attachment requires expectedRevision === null.',
              retryable: false,
              currentRevision: null,
            },
            persistRejection: true,
          };
        }

        seq += 1;
        const now = clock.nowIso();
        const attachmentId = `att_${sha256Hex(
          `${actor.tenantId}:${actor.actorId}:${parsedCmd.operationId}:${cmd.contentSha256}:${seq}`,
        ).slice(0, 16)}`;
        const fileRevision = 'frev-1';
        const sheets = Object.freeze([...(cmd.sheets ?? [])]);
        const availableSelections = buildAvailableSelections(attachmentId, fileRevision, sheets);

        const stored: StoredAttachment = Object.freeze({
          tenantId: actor.tenantId,
          attachmentId,
          space: parsedCmd.space,
          conversationId: cmd.conversationId ?? null,
          name: cmd.name,
          mimeType: cmd.mimeType,
          sizeBytes: cmd.sizeBytes,
          contentSha256: cmd.contentSha256,
          fileRevision,
          status: 'ready',
          unavailableReason: null,
          sheets,
          availableSelections,
          rowsBySheet: Object.freeze({}),
          createdBy: actor.actorId,
          operationId: parsedCmd.operationId,
          createdAt: now,
          updatedAt: now,
        });

        attachments.set(attMapKey(actor.tenantId, attachmentId), stored);

        return {
          ok: true,
          resourceId: attachmentId,
          revision: fileRevision,
          httpStatus: 201,
          buildData: (receipt): CreateAttachmentResult =>
            Object.freeze({
              receipt,
              attachmentId,
              fileRevision,
              name: stored.name,
              availableSelections,
              status: stored.status,
            }),
          auditMetadata: {
            attachmentId,
            fileRevision,
            sheetCount: sheets.length,
          },
          outboxEvents: [
            {
              eventType: 'wb30.evidence.attachment.created',
              payload: { attachmentId, fileRevision, status: stored.status },
            },
          ],
        };
      },
    });
  }

  // -------------------------------------------------------------------------
  // 2. GET /messages/:mid/evidence (F3 · Strict Separation of LinkKey vs TargetID)
  // -------------------------------------------------------------------------

  async function getMessageEvidence(
    actor: Wb30ActorContext,
    query: GetMessageEvidenceQuery,
  ): Promise<Wb30Result<GetMessageEvidenceResult>> {
    const guard = assertSafeEvidenceInput(query, 'GetMessageEvidenceQuery');
    if (!guard.ok) return guard;

    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const spaceRes = parseSpace(query.space);
    if (!spaceRes.ok) return spaceRes;
    const space = spaceRes.data;

    if (!isValidWb30Identifier(query.botId)) {
      return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.');
    }
    if (!isValidWb30Identifier(query.conversationId)) {
      return wb30Err('VALIDATION_ERROR', 'conversationId must be a valid identifier.');
    }
    if (!isValidWb30Identifier(query.targetMessageId)) {
      return wb30Err('VALIDATION_ERROR', 'targetMessageId must be a valid identifier.');
    }
    if (query.revision !== undefined && !isValidWb30Identifier(query.revision)) {
      return wb30Err('VALIDATION_ERROR', 'revision must be a valid identifier if provided.');
    }
    if (
      query.sourceLinkKey !== undefined &&
      query.sourceLinkKey !== null &&
      !isValidWb30Identifier(query.sourceLinkKey)
    ) {
      return wb30Err('VALIDATION_ERROR', 'sourceLinkKey must be null or a valid identifier.');
    }

    const spaceAuth = await authorize(actor, space);
    if (!spaceAuth.ok) return spaceAuth;

    // F3: Resolve ONLY the explicit targetMessageId via ThreadReadPort.
    // Never fall back to the conversation's latest message on miss or error.
    let verifiedMsg: ThreadMessageSnapshot;
    if (query.revision !== undefined) {
      const explicitRef: Wb30Ref = Object.freeze({
        space,
        botId: query.botId,
        conversationId: query.conversationId,
        messageId: query.targetMessageId,
        revision: query.revision,
      });
      const msgRes = await verifyExplicitTargetMessage(actor, explicitRef);
      if (!msgRes.ok) return msgRes;
      verifiedMsg = msgRes.data;
    } else {
      const listRes = await verifyExactMessageIds(actor, {
        space,
        botId: query.botId,
        conversationId: query.conversationId,
        messageIds: [query.targetMessageId],
      });
      if (!listRes.ok) return listRes;
      const matched = listRes.data[0];
      if (!matched || matched.ref.messageId !== query.targetMessageId) {
        return wb30Err(
          'NOT_FOUND',
          `Explicit target message "${query.targetMessageId}" was not found.`,
        );
      }
      verifiedMsg = matched;
    }

    // F3: If caller explicitly constrained sourceLinkKey, verify it without conflating it with targetMessageId.
    if (
      query.sourceLinkKey !== undefined &&
      query.sourceLinkKey !== null &&
      verifiedMsg.sourceLinkKey !== null &&
      verifiedMsg.sourceLinkKey !== query.sourceLinkKey
    ) {
      return wb30Err(
        'NOT_FOUND',
        `Explicit sourceLinkKey "${query.sourceLinkKey}" does not match target message "${verifiedMsg.ref.messageId}".`,
      );
    }

    const stored = evidenceMap.get(
      evidenceMapKey(
        actor.tenantId,
        verifiedMsg.ref.space,
        verifiedMsg.ref.botId,
        verifiedMsg.ref.conversationId,
        verifiedMsg.ref.messageId,
        verifiedMsg.ref.revision,
      ),
    );

    if (!stored) {
      // Explicit target message exists and is authorized, but has zero recorded evidence.
      // Never substitute another turn's evidence.
      return wb30Ok(
        Object.freeze({
          ref: verifiedMsg.ref,
          targetMessageId: verifiedMsg.ref.messageId,
          sourceLinkKey: verifiedMsg.sourceLinkKey,
          facts: Object.freeze([]),
          judgments: Object.freeze([]),
          gaps: Object.freeze([]),
          citations: Object.freeze([]),
          answerComplete: false,
        }),
        200,
      );
    }

    if (
      stored.ref.space.kind === 'personal' &&
      stored.ownerActorId !== null &&
      stored.ownerActorId !== actor.actorId
    ) {
      return wb30Err('FORBIDDEN', 'Personal message evidence is private to its owner.');
    }

    if (
      query.sourceLinkKey !== undefined &&
      query.sourceLinkKey !== null &&
      stored.sourceLinkKey !== null &&
      stored.sourceLinkKey !== query.sourceLinkKey
    ) {
      return wb30Err(
        'NOT_FOUND',
        `Evidence sourceLinkKey mismatch for target message "${verifiedMsg.ref.messageId}".`,
      );
    }

    // Live re-verification of every citation's bound attachmentId + fileRevision + sheet + range.
    // Unavailable citations MUST return available: false with NO old fact / NO fallback material.
    const verifiedCitations: Wb30EvidenceCitation[] = [];
    let anyCitationUnavailable = false;

    for (const citation of stored.citations) {
      if (citation.targetMessageId !== verifiedMsg.ref.messageId) {
        continue;
      }

      const att = attachments.get(attMapKey(actor.tenantId, citation.attachmentId));
      let available = false;
      let unavailableReason: string | undefined;

      if (!att) {
        unavailableReason = 'attachment_not_found';
      } else {
        const readAuth = await authorizeAttachmentRead(actor, att);
        if (!readAuth.ok) {
          unavailableReason = 'attachment_unauthorized';
        } else if (att.status !== 'ready') {
          unavailableReason = att.unavailableReason ?? `attachment_${att.status}`;
        } else if (att.fileRevision !== citation.fileRevision) {
          unavailableReason = 'file_revision_mismatch';
        } else {
          const sheetMeta = att.sheets.find((s) => s.sheet === citation.sheet);
          if (!sheetMeta) {
            unavailableReason = 'sheet_not_found';
          } else {
            const bounds = checkRangeWithinSheet(sheetMeta, citation.range);
            if (!bounds.ok) {
              unavailableReason = bounds.reason;
            } else {
              available = true;
            }
          }
        }
      }

      if (available) {
        verifiedCitations.push(
          Object.freeze({
            id: citation.id,
            ordinal: citation.ordinal,
            linkKey: citation.linkKey,
            targetMessageId: citation.targetMessageId,
            attachmentId: citation.attachmentId,
            fileRevision: citation.fileRevision,
            sheet: citation.sheet,
            range: citation.range,
            available: true,
            ...(citation.locationLabel !== undefined
              ? { locationLabel: citation.locationLabel }
              : {}),
            ...(citation.fact !== undefined ? { fact: citation.fact } : {}),
          }),
        );
      } else {
        anyCitationUnavailable = true;
        verifiedCitations.push(
          Object.freeze({
            id: citation.id,
            ordinal: citation.ordinal,
            linkKey: citation.linkKey,
            targetMessageId: citation.targetMessageId,
            attachmentId: citation.attachmentId,
            fileRevision: citation.fileRevision,
            sheet: citation.sheet,
            range: citation.range,
            available: false,
            ...(citation.locationLabel !== undefined
              ? { locationLabel: citation.locationLabel }
              : {}),
            // Explicitly omit `fact` so stale facts NEVER leak when unavailable.
            unavailableReason: unavailableReason ?? 'attachment_unavailable',
          }),
        );
      }
    }

    const facts = anyCitationUnavailable
      ? Object.freeze(
          verifiedCitations.flatMap((c) =>
            c.available && c.fact !== undefined ? [c.fact] : [],
          ),
        )
      : stored.facts;
    // Withhold cached judgments when any underlying citation is unavailable (no stale summary).
    const judgments = anyCitationUnavailable ? Object.freeze([]) : stored.judgments;

    return wb30Ok(
      Object.freeze({
        ref: verifiedMsg.ref,
        targetMessageId: verifiedMsg.ref.messageId,
        sourceLinkKey: stored.sourceLinkKey ?? verifiedMsg.sourceLinkKey,
        facts,
        judgments,
        gaps: stored.gaps,
        citations: Object.freeze(verifiedCitations),
        answerComplete: stored.answerComplete,
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // 3. GET /attachments/:id/selection
  // -------------------------------------------------------------------------

  async function getAttachmentSelection(
    actor: Wb30ActorContext,
    query: GetAttachmentSelectionQuery,
  ): Promise<Wb30Result<GetAttachmentSelectionResult>> {
    const guard = assertSafeEvidenceInput(query, 'GetAttachmentSelectionQuery');
    if (!guard.ok) return guard;

    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    let expectedSpace: Wb30Space | undefined;
    if (query.space !== undefined) {
      const sp = parseSpace(query.space);
      if (!sp.ok) return sp;
      const spAuth = await authorize(actor, sp.data);
      if (!spAuth.ok) return spAuth;
      expectedSpace = sp.data;
    }

    const specRes = parseAttachmentSelectionSpec({
      attachmentId: query.attachmentId,
      fileRevision: query.fileRevision,
      sheet: query.sheet,
      range: query.range,
    });
    if (!specRes.ok) return specRes;
    const spec = specRes.data;

    const att = attachments.get(attMapKey(actor.tenantId, spec.attachmentId));
    if (!att) {
      return wb30Ok(
        Object.freeze({
          available: false as const,
          attachmentId: spec.attachmentId,
          fileRevision: spec.fileRevision,
          sheet: spec.sheet,
          range: spec.range,
          reason: 'attachment_not_found',
        }),
        200,
      );
    }

    const readAuth = await authorizeAttachmentRead(actor, att);
    if (!readAuth.ok) return readAuth;

    if (expectedSpace !== undefined && !spacesEqual(att.space, expectedSpace)) {
      return wb30Err(
        'FORBIDDEN',
        `Attachment "${spec.attachmentId}" does not belong to requested space.`,
      );
    }

    if (att.status !== 'ready') {
      return wb30Ok(
        Object.freeze({
          available: false as const,
          attachmentId: spec.attachmentId,
          fileRevision: spec.fileRevision,
          sheet: spec.sheet,
          range: spec.range,
          reason: att.unavailableReason ?? `attachment_${att.status}`,
        }),
        200,
      );
    }

    if (att.fileRevision !== spec.fileRevision) {
      return wb30Ok(
        Object.freeze({
          available: false as const,
          attachmentId: spec.attachmentId,
          fileRevision: spec.fileRevision,
          sheet: spec.sheet,
          range: spec.range,
          reason: 'file_revision_mismatch',
        }),
        200,
      );
    }

    const sheetMeta = att.sheets.find((s) => s.sheet === spec.sheet);
    if (!sheetMeta) {
      return wb30Ok(
        Object.freeze({
          available: false as const,
          attachmentId: spec.attachmentId,
          fileRevision: spec.fileRevision,
          sheet: spec.sheet,
          range: spec.range,
          reason: 'sheet_not_found',
        }),
        200,
      );
    }

    const bounds = checkRangeWithinSheet(sheetMeta, spec.range);
    if (!bounds.ok) {
      return wb30Ok(
        Object.freeze({
          available: false as const,
          attachmentId: spec.attachmentId,
          fileRevision: spec.fileRevision,
          sheet: spec.sheet,
          range: spec.range,
          reason: bounds.reason,
        }),
        200,
      );
    }

    const rows = sliceSheetRows(att, sheetMeta, spec.range);
    attachmentReads += 1;

    return wb30Ok(
      Object.freeze({
        available: true as const,
        attachmentId: spec.attachmentId,
        fileRevision: spec.fileRevision,
        sheet: spec.sheet,
        range: spec.range,
        rows,
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // 4. POST /contexts & ContextManifestPort
  // -------------------------------------------------------------------------

  async function stageContext(
    actor: Wb30ActorContext,
    rawCmd: unknown,
  ): Promise<Wb30Result<StageContextResult>> {
    const parsedRes = parseStageContextCmd(rawCmd);
    if (!parsedRes.ok) return parsedRes;
    const cmd: StageContextCmd = parsedRes.data;

    return executeIdempotentCommand({
      actor,
      action: 'wb30.evidence.context.stage',
      cmd: {
        operationId: cmd.operationId,
        space: cmd.space,
        expectedRevision: cmd.expectedRevision,
        expectedPolicyEpoch: cmd.expectedPolicyEpoch,
      },
      payload: {
        conversationId: cmd.conversationId,
        botId: cmd.botId,
        messageIds: cmd.messageIds,
        selections: cmd.selections,
        knowledgeRefs: cmd.knowledgeRefs,
        noTransfer: Boolean(cmd.noTransfer),
      },
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        conversationId: cmd.conversationId,
        botId: cmd.botId,
        messageCount: cmd.messageIds.length,
        selectionCount: cmd.selections.length,
        knowledgeCount: cmd.knowledgeRefs.length,
        noTransfer: Boolean(cmd.noTransfer),
      },
      execute: async (_tx, parsedCmd) => {
        const effectiveNoTransfer = Boolean(cmd.noTransfer) || !attachmentTransferAllowed;

        // Hard noTransfer invariant: plain text only, zero attachment selections, zero attachment reads.
        if (effectiveNoTransfer && cmd.selections.length > 0) {
          return {
            ok: false,
            error: {
              code: 'CAPABILITY_UNSUPPORTED',
              httpStatus: 422,
              message:
                'Attachment selections are not allowed in noTransfer mode (plain text only).',
              retryable: false,
            },
            persistRejection: true,
          };
        }

        // Re-check explicit message read authorization & tenant visibility BEFORE optimistic lock
        // so cross-tenant callers receive 403/404 instead of leaking revision conflicts.
        const msgCheck = await verifyExactMessageIds(actor, {
          space: parsedCmd.space,
          botId: cmd.botId,
          conversationId: cmd.conversationId,
          messageIds: cmd.messageIds,
        });
        if (!msgCheck.ok) {
          return {
            ok: false,
            error: msgCheck.error,
            resourceId: cmd.conversationId,
            persistRejection: true,
          };
        }

        // Optimistic lock against latest staged contextRevision for this conversation.
        const convKey = convContextKey(
          actor.tenantId,
          parsedCmd.space,
          cmd.botId,
          cmd.conversationId,
        );
        const currentRev = latestContextRev.get(convKey) ?? null;
        if (parsedCmd.expectedRevision !== null && parsedCmd.expectedRevision !== currentRev) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Expected contextRevision "${parsedCmd.expectedRevision}" does not match current "${currentRev ?? 'none'}".`,
              retryable: false,
              currentRevision: currentRev,
            },
            resourceId: cmd.conversationId,
            revision: currentRev,
            persistRejection: true,
          };
        }

        // Re-check explicit attachment selection authorization & revision bounds (ONLY when !noTransfer).
        if (!effectiveNoTransfer) {
          for (const sel of cmd.selections) {
            const selCheck = await verifyAttachmentSelectionMeta(actor, sel);
            if (!selCheck.ok) {
              return {
                ok: false,
                error: selCheck.error,
                resourceId: sel.attachmentId,
                persistRejection: true,
              };
            }
          }
        }

        // Re-check confirmed knowledge references via KnowledgeRefPort (B4 -> A3).
        if (cmd.knowledgeRefs.length > 0) {
          const kRes = await knowledgeRefPort.listConfirmedKnowledge(actor, {
            botId: cmd.botId,
            space: parsedCmd.space,
            requestedRefs: cmd.knowledgeRefs,
          });
          if (!kRes.ok) {
            return {
              ok: false,
              error: kRes.error,
              resourceId: cmd.conversationId,
              persistRejection: true,
            };
          }
          const confirmed = kRes.data;
          for (const reqRef of cmd.knowledgeRefs) {
            const matched = confirmed.find(
              (item) =>
                item.knowledgeId === reqRef.knowledgeId &&
                item.revision === reqRef.revision &&
                spacesEqual(item.scope, reqRef.scope),
            );
            if (!matched) {
              return {
                ok: false,
                error: {
                  code: 'FORBIDDEN',
                  httpStatus: 403,
                  message: `Knowledge reference "${reqRef.knowledgeId}@${reqRef.revision}" is unconfirmed, revoked, or out of scope.`,
                  retryable: false,
                },
                resourceId: reqRef.knowledgeId,
                persistRejection: true,
              };
            }
          }
        }

        seq += 1;
        contextMutations += 1;
        const now = clock.nowIso();
        const contextRevision = `ctxrev-${seq}-${sha256Hex(
          `${actor.tenantId}:${actor.actorId}:${parsedCmd.operationId}:${cmd.conversationId}:${seq}`,
        ).slice(0, 8)}`;

        const storedSelections = effectiveNoTransfer
          ? Object.freeze([])
          : Object.freeze([...cmd.selections]);

        const manifest: StoredContextManifest = Object.freeze({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          contextRevision,
          space: parsedCmd.space,
          botId: cmd.botId,
          conversationId: cmd.conversationId,
          messageIds: Object.freeze([...cmd.messageIds]),
          selections: storedSelections,
          knowledgeRefs: Object.freeze([...cmd.knowledgeRefs]),
          noTransfer: effectiveNoTransfer,
          operationId: parsedCmd.operationId,
          createdAt: now,
        });

        contexts.set(contextMapKey(actor.tenantId, contextRevision), manifest);
        latestContextRev.set(convKey, contextRevision);

        return {
          ok: true,
          resourceId: contextRevision,
          revision: contextRevision,
          httpStatus: 201,
          buildData: (receipt): StageContextResult =>
            Object.freeze({
              receipt,
              contextRevision,
              conversationId: manifest.conversationId,
              messageIds: manifest.messageIds,
              selections: manifest.selections,
              knowledgeRefs: manifest.knowledgeRefs,
              noTransfer: manifest.noTransfer,
            }),
          auditMetadata: {
            contextRevision,
            conversationId: cmd.conversationId,
            noTransfer: effectiveNoTransfer,
            selectionCount: storedSelections.length,
          },
          outboxEvents: [
            {
              eventType: 'wb30.evidence.context.staged',
              payload: {
                contextRevision,
                conversationId: cmd.conversationId,
                noTransfer: effectiveNoTransfer,
              },
            },
          ],
        };
      },
    });
  }

  async function resolveContextManifest(
    actor: Wb30ActorContext,
    input: Readonly<{
      space: Wb30Space;
      botId: string;
      conversationId: string;
      contextRevision: string;
    }>,
  ): Promise<Wb30Result<ContextManifestSnapshot>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const spaceRes = parseSpace(input.space);
    if (!spaceRes.ok) return spaceRes;
    const space = spaceRes.data;

    if (
      !isValidWb30Identifier(input.botId) ||
      !isValidWb30Identifier(input.conversationId) ||
      !isValidWb30Identifier(input.contextRevision)
    ) {
      return wb30Err('VALIDATION_ERROR', 'botId, conversationId, and contextRevision must be valid identifiers.');
    }

    const spaceAuth = await authorize(actor, space);
    if (!spaceAuth.ok) return spaceAuth;

    const stored = contexts.get(contextMapKey(actor.tenantId, input.contextRevision));
    if (
      !stored ||
      !spacesEqual(stored.space, space) ||
      stored.botId !== input.botId ||
      stored.conversationId !== input.conversationId
    ) {
      return wb30Err(
        'NOT_FOUND',
        `Context manifest "${input.contextRevision}" was not found for conversation "${input.conversationId}".`,
      );
    }

    if (stored.space.kind === 'personal' && stored.actorId !== actor.actorId) {
      return wb30Err('FORBIDDEN', 'Personal context manifest is private to its owner.');
    }

    // Re-check read authorization on all referenced messages.
    const msgCheck = await verifyExactMessageIds(actor, {
      space,
      botId: input.botId,
      conversationId: input.conversationId,
      messageIds: stored.messageIds,
    });
    if (!msgCheck.ok) return msgCheck;

    // Re-check attachment selection authorization (never touch attachments in noTransfer mode).
    const effectiveNoTransfer = stored.noTransfer || !attachmentTransferAllowed;
    if (effectiveNoTransfer) {
      if (stored.selections.length > 0) {
        return wb30Err(
          'CAPABILITY_UNSUPPORTED',
          'Attachment selections cannot be resolved while noTransfer mode is active.',
        );
      }
    } else {
      for (const sel of stored.selections) {
        const selCheck = await verifyAttachmentSelectionMeta(actor, sel);
        if (!selCheck.ok) return selCheck;
      }
    }

    // Re-check confirmed knowledge references (blocks revoked B4 preferences).
    if (stored.knowledgeRefs.length > 0) {
      const kRes = await knowledgeRefPort.listConfirmedKnowledge(actor, {
        botId: input.botId,
        space,
        requestedRefs: stored.knowledgeRefs,
      });
      if (!kRes.ok) return kRes;
      for (const reqRef of stored.knowledgeRefs) {
        const matched = kRes.data.find(
          (item) =>
            item.knowledgeId === reqRef.knowledgeId &&
            item.revision === reqRef.revision &&
            spacesEqual(item.scope, reqRef.scope),
        );
        if (!matched) {
          return wb30Err(
            'FORBIDDEN',
            `Knowledge reference "${reqRef.knowledgeId}@${reqRef.revision}" is no longer confirmed or in scope.`,
          );
        }
      }
    }

    return wb30Ok(
      Object.freeze({
        contextRevision: stored.contextRevision,
        space: stored.space,
        botId: stored.botId,
        conversationId: stored.conversationId,
        messageIds: stored.messageIds,
        selections: effectiveNoTransfer ? Object.freeze([]) : stored.selections,
        knowledgeRefs: stored.knowledgeRefs,
        noTransfer: effectiveNoTransfer,
        createdAt: stored.createdAt,
      }),
      200,
    );
  }

  async function materializeContextForExecution(
    actor: Wb30ActorContext,
    input: Readonly<{
      space: Wb30Space;
      botId: string;
      conversationId: string;
      contextRevision: string;
    }>,
  ): Promise<Wb30Result<MaterializedContextExecutionPayload>> {
    const readsBefore = attachmentReads;
    const manifestRes = await resolveContextManifest(actor, input);
    if (!manifestRes.ok) return manifestRes;
    const manifest = manifestRes.data;

    const msgRes = await verifyExactMessageIds(actor, {
      space: manifest.space,
      botId: manifest.botId,
      conversationId: manifest.conversationId,
      messageIds: manifest.messageIds,
    });
    if (!msgRes.ok) return msgRes;

    const attachmentSlices: MaterializedAttachmentSlice[] = [];
    const selectedRowMarkers: string[] = [];

    if (!manifest.noTransfer) {
      for (const sel of manifest.selections) {
        const selRes = await getAttachmentSelection(actor, {
          attachmentId: sel.attachmentId,
          fileRevision: sel.fileRevision,
          sheet: sel.sheet,
          range: sel.range,
        });
        if (!selRes.ok) return selRes;
        if (!selRes.data.available) {
          return wb30Err(
            'CAPABILITY_UNSUPPORTED',
            `Staged attachment selection "${sel.attachmentId}" is unavailable: ${selRes.data.reason}.`,
          );
        }
        attachmentSlices.push(
          Object.freeze({
            selection: sel,
            rows: selRes.data.rows,
          }),
        );
        for (const row of selRes.data.rows) {
          selectedRowMarkers.push(...row.values);
        }
      }
    }

    let knowledgeItems: readonly ConfirmedKnowledgeItem[] = Object.freeze([]);
    if (manifest.knowledgeRefs.length > 0) {
      const kRes = await knowledgeRefPort.listConfirmedKnowledge(actor, {
        botId: manifest.botId,
        space: manifest.space,
        requestedRefs: manifest.knowledgeRefs,
      });
      if (!kRes.ok) return kRes;
      knowledgeItems = Object.freeze(
        kRes.data.filter((item) =>
          manifest.knowledgeRefs.some(
            (req) =>
              req.knowledgeId === item.knowledgeId &&
              req.revision === item.revision &&
              spacesEqual(req.scope, item.scope),
          ),
        ),
      );
    }

    return wb30Ok(
      Object.freeze({
        manifest,
        messages: msgRes.data,
        attachmentSlices: Object.freeze(attachmentSlices),
        selectedRowMarkers: Object.freeze(selectedRowMarkers),
        knowledgeItems,
        attachmentReadsDelta: attachmentReads - readsBefore,
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // 5. POST /bookmarks & GET /bookmarks (Strict Private Personal Projection)
  // -------------------------------------------------------------------------

  async function createBookmark(
    actor: Wb30ActorContext,
    rawCmd: unknown,
  ): Promise<Wb30Result<CreateBookmarkResult>> {
    const parsedRes = parseCreateBookmarkCmd(rawCmd);
    if (!parsedRes.ok) return parsedRes;
    const cmd: CreateBookmarkCmd = parsedRes.data;

    return executeIdempotentCommand({
      actor,
      action: 'wb30.evidence.bookmark.create',
      cmd: {
        operationId: cmd.operationId,
        space: cmd.space,
        expectedRevision: cmd.expectedRevision,
        expectedPolicyEpoch: cmd.expectedPolicyEpoch,
      },
      payload: {
        source: cmd.source,
        targetMessageId: cmd.targetMessageId,
        sourceLinkKey: cmd.sourceLinkKey ?? null,
        note: cmd.note ?? null,
      },
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      auditMetadata: {
        targetMessageId: cmd.targetMessageId,
        sourceConversationId: cmd.source.conversationId,
        visibility: 'private_personal',
      },
      execute: async (_tx, parsedCmd) => {
        if (parsedCmd.expectedRevision !== null) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Creating a bookmark requires expectedRevision === null.',
              retryable: false,
              currentRevision: null,
            },
            persistRejection: true,
          };
        }

        // Re-verify actor read access on source.space (even when cmd.space is personal).
        const sourceAuth = await authorize(actor, cmd.source.space);
        if (!sourceAuth.ok) {
          return {
            ok: false,
            error: sourceAuth.error,
            resourceId: cmd.targetMessageId,
            persistRejection: true,
          };
        }

        // F3: Explicit target message MUST exist and match ref; NEVER fall back to latest message.
        const msgRes = await verifyExplicitTargetMessage(actor, cmd.source);
        if (!msgRes.ok) {
          return {
            ok: false,
            error: msgRes.error,
            resourceId: cmd.targetMessageId,
            persistRejection: true,
          };
        }

        if (
          cmd.sourceLinkKey !== undefined &&
          cmd.sourceLinkKey !== null &&
          msgRes.data.sourceLinkKey !== null &&
          msgRes.data.sourceLinkKey !== cmd.sourceLinkKey
        ) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `sourceLinkKey "${cmd.sourceLinkKey}" does not match target message "${cmd.targetMessageId}".`,
              retryable: false,
            },
            resourceId: cmd.targetMessageId,
            persistRejection: true,
          };
        }

        const now = clock.nowIso();
        // Deduplicate per (tenant, actor, conversation, targetMessageId, revision) for clean personal projection.
        let existingBookmark: StoredBookmark | undefined;
        for (const b of bookmarks.values()) {
          if (
            b.tenantId === actor.tenantId &&
            b.actorId === actor.actorId &&
            refsEqual(b.source, msgRes.data.ref)
          ) {
            existingBookmark = b;
            break;
          }
        }

        seq += 1;
        const bookmarkId =
          existingBookmark?.bookmarkId ??
          `bmk_${sha256Hex(
            `${actor.tenantId}:${actor.actorId}:${msgRes.data.ref.conversationId}:${msgRes.data.ref.messageId}:${msgRes.data.ref.revision}`,
          ).slice(0, 16)}`;

        const stored: StoredBookmark = Object.freeze({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          bookmarkId,
          source: msgRes.data.ref,
          targetMessageId: msgRes.data.ref.messageId,
          sourceLinkKey: cmd.sourceLinkKey ?? msgRes.data.sourceLinkKey,
          visibility: 'private_personal',
          note: cmd.note ?? existingBookmark?.note ?? null,
          operationId: parsedCmd.operationId,
          createdAt: existingBookmark?.createdAt ?? now,
        });

        bookmarks.set(bookmarkMapKey(actor.tenantId, actor.actorId, bookmarkId), stored);

        return {
          ok: true,
          resourceId: bookmarkId,
          revision: msgRes.data.ref.revision,
          httpStatus: 201,
          buildData: (receipt): CreateBookmarkResult =>
            Object.freeze({
              receipt,
              bookmarkId,
              source: stored.source,
              visibility: 'private_personal',
            }),
          auditMetadata: {
            bookmarkId,
            targetMessageId: stored.targetMessageId,
            visibility: 'private_personal',
          },
          outboxEvents: [
            {
              eventType: 'wb30.evidence.bookmark.created',
              payload: {
                bookmarkId,
                targetMessageId: stored.targetMessageId,
                visibility: 'private_personal',
              },
            },
          ],
        };
      },
    });
  }

  async function listBookmarks(
    actor: Wb30ActorContext,
  ): Promise<Wb30Result<ListBookmarksResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const items: Wb30PrivateBookmarkView[] = [];
    const validMessageIds: string[] = [];

    for (const b of bookmarks.values()) {
      // Strictly private personal projection: ONLY actor's own bookmarks in actor's tenant.
      if (b.tenantId !== actor.tenantId || b.actorId !== actor.actorId) {
        continue;
      }
      const spaceAuth = await authorize(actor, b.source.space);
      if (!spaceAuth.ok) {
        items.push(
          Object.freeze({
            bookmarkId: b.bookmarkId,
            source: b.source,
            targetMessageId: b.targetMessageId,
            sourceLinkKey: b.sourceLinkKey,
            visibility: 'private_personal',
            note: b.note,
            status: 'forbidden',
            invalidReason: spaceAuth.error.message,
            createdAt: b.createdAt,
          }),
        );
        continue;
      }
      const msgCheck = await verifyExplicitTargetMessage(actor, b.source);
      if (!msgCheck.ok) {
        items.push(
          Object.freeze({
            bookmarkId: b.bookmarkId,
            source: b.source,
            targetMessageId: b.targetMessageId,
            sourceLinkKey: b.sourceLinkKey,
            visibility: 'private_personal',
            note: b.note,
            status: msgCheck.httpStatus === 403 ? 'forbidden' : 'missing',
            invalidReason: msgCheck.error.message,
            createdAt: b.createdAt,
          }),
        );
        continue;
      }
      validMessageIds.push(b.targetMessageId);
      items.push(
        Object.freeze({
          bookmarkId: b.bookmarkId,
          source: b.source,
          targetMessageId: b.targetMessageId,
          sourceLinkKey: b.sourceLinkKey,
          visibility: 'private_personal',
          note: b.note,
          status: 'valid',
          invalidReason: null,
          createdAt: b.createdAt,
        }),
      );
    }

    return wb30Ok(
      Object.freeze({
        items: Object.freeze(items),
        validMessageIds: Object.freeze(validMessageIds),
      }),
      200,
    );
  }

  async function getBookmark(
    actor: Wb30ActorContext,
    bookmarkId: string,
  ): Promise<Wb30Result<Wb30PrivateBookmarkView>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    if (!isValidWb30Identifier(bookmarkId)) {
      return wb30Err('VALIDATION_ERROR', 'bookmarkId must be a valid identifier.');
    }

    const stored = bookmarks.get(bookmarkMapKey(actor.tenantId, actor.actorId, bookmarkId));
    if (!stored) {
      return wb30Err('NOT_FOUND', `Bookmark "${bookmarkId}" was not found.`);
    }

    const spaceAuth = await authorize(actor, stored.source.space);
    if (!spaceAuth.ok) {
      return spaceAuth;
    }

    // F3: Re-verify bookmarked target message; stale/missing target returns exact 404/403, NEVER falls back!
    const msgCheck = await verifyExplicitTargetMessage(actor, stored.source);
    if (!msgCheck.ok) {
      return msgCheck;
    }

    return wb30Ok(
      Object.freeze({
        bookmarkId: stored.bookmarkId,
        source: stored.source,
        targetMessageId: stored.targetMessageId,
        sourceLinkKey: stored.sourceLinkKey,
        visibility: 'private_personal',
        note: stored.note,
        status: 'valid',
        invalidReason: null,
        createdAt: stored.createdAt,
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // 6. POST /artifacts & GET /artifacts/:id
  // -------------------------------------------------------------------------

  async function createArtifact(
    actor: Wb30ActorContext,
    rawCmd: unknown,
  ): Promise<Wb30Result<CreateArtifactResult>> {
    const parsedRes = parseCreateArtifactCmd(rawCmd);
    if (!parsedRes.ok) return parsedRes;
    const cmd: CreateArtifactCmd = parsedRes.data;

    return executeIdempotentCommand({
      actor,
      action: 'wb30.evidence.artifact.create',
      cmd: {
        operationId: cmd.operationId,
        space: cmd.space,
        expectedRevision: cmd.expectedRevision,
        expectedPolicyEpoch: cmd.expectedPolicyEpoch,
      },
      payload: {
        source: cmd.source,
        sourceVersion: cmd.sourceVersion,
        targetProjectId: cmd.targetProjectId,
        visibility: cmd.visibility,
        title: cmd.title,
        selectedExcerpt: cmd.selectedExcerpt,
      },
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      recordDeniedAudit: true,
      auditMetadata: {
        sourceMessageId: cmd.source.messageId,
        sourceConversationId: cmd.source.conversationId,
        sourceVersion: cmd.sourceVersion,
        targetProjectId: cmd.targetProjectId,
        visibility: cmd.visibility,
        excerptLength: cmd.selectedExcerpt.length,
      },
      execute: async (_tx, parsedCmd) => {
        if (parsedCmd.expectedRevision !== null) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: 'Creating a new artifact requires expectedRevision === null.',
              retryable: false,
              currentRevision: null,
            },
            persistRejection: true,
          };
        }

        // 1. Source readable check
        const sourceAuth = await authorize(actor, cmd.source.space);
        if (!sourceAuth.ok) {
          return {
            ok: false,
            error: sourceAuth.error,
            resourceId: cmd.source.messageId,
            persistRejection: true,
            auditMetadata: { deniedStage: 'source_space_read' },
          };
        }

        // 2. Target project writable check (space ACL + optional B10 ProjectAccessPort)
        const targetSpace: Wb30Space = Object.freeze({
          kind: 'project',
          projectId: cmd.targetProjectId,
        });
        const targetAuth = await authorize(actor, targetSpace);
        if (!targetAuth.ok) {
          return {
            ok: false,
            error: targetAuth.error,
            resourceId: cmd.targetProjectId,
            persistRejection: true,
            auditMetadata: { deniedStage: 'target_project_write' },
          };
        }

        if (projectAccessPort?.canWriteProject) {
          const policyCheck = await projectAccessPort.canWriteProject(actor, {
            projectId: cmd.targetProjectId,
            action: 'wb30.evidence.artifact.create',
            sourceSpace: cmd.source.space,
            botId: cmd.source.botId,
          });
          if (!policyCheck.ok) {
            return {
              ok: false,
              error: policyCheck.error,
              resourceId: cmd.targetProjectId,
              persistRejection: true,
              auditMetadata: { deniedStage: 'project_access_policy' },
            };
          }
        }

        // 3. Explicit source message verification (F3: never fall back to latest message)
        const msgRes = await verifyExplicitTargetMessage(actor, cmd.source);
        if (!msgRes.ok) {
          return {
            ok: false,
            error: msgRes.error,
            resourceId: cmd.source.messageId,
            persistRejection: true,
            auditMetadata: { deniedStage: 'source_message_lookup' },
          };
        }

        if (cmd.sourceVersion !== msgRes.data.ref.revision) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `sourceVersion "${cmd.sourceVersion}" does not match verified message revision "${msgRes.data.ref.revision}".`,
              retryable: false,
              currentRevision: msgRes.data.ref.revision,
            },
            resourceId: cmd.source.messageId,
            revision: msgRes.data.ref.revision,
            persistRejection: true,
          };
        }

        seq += 1;
        const now = clock.nowIso();
        const artifactId = `art_${sha256Hex(
          `${actor.tenantId}:${actor.actorId}:${parsedCmd.operationId}:${cmd.targetProjectId}:${seq}`,
        ).slice(0, 16)}`;
        const revision = 'art-rev-1';

        // Store ONLY selectedExcerpt & verified source provenance — zero full private chat or unselected attachments.
        const stored: StoredArtifact = Object.freeze({
          tenantId: actor.tenantId,
          artifactId,
          revision,
          title: cmd.title,
          source: msgRes.data.ref,
          sourceVersion: cmd.sourceVersion,
          targetProjectId: cmd.targetProjectId,
          visibility: cmd.visibility,
          selectedExcerpt: cmd.selectedExcerpt,
          createdBy: actor.actorId,
          operationId: parsedCmd.operationId,
          createdAt: now,
        });

        artifacts.set(artifactRevKey(actor.tenantId, artifactId, revision), stored);
        latestArtifactRev.set(artifactLatestKey(actor.tenantId, artifactId), revision);

        return {
          ok: true,
          resourceId: artifactId,
          revision,
          httpStatus: 201,
          buildData: (receipt): CreateArtifactResult =>
            Object.freeze({
              receipt,
              artifactId: stored.artifactId,
              revision: stored.revision,
              title: stored.title,
              source: stored.source,
              sourceVersion: stored.sourceVersion,
              targetProjectId: stored.targetProjectId,
              visibility: stored.visibility,
              selectedExcerpt: stored.selectedExcerpt,
              createdBy: stored.createdBy,
              createdAt: stored.createdAt,
            }),
          auditMetadata: {
            artifactId,
            revision,
            targetProjectId: stored.targetProjectId,
            visibility: stored.visibility,
          },
          outboxEvents: [
            {
              eventType: 'wb30.evidence.artifact.created',
              payload: {
                artifactId,
                revision,
                targetProjectId: stored.targetProjectId,
                visibility: stored.visibility,
              },
            },
          ],
        };
      },
    });
  }

  async function getArtifact(
    actor: Wb30ActorContext,
    query: Readonly<{ artifactId: string; revision?: string }>,
  ): Promise<Wb30Result<GetArtifactResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    if (!isValidWb30Identifier(query.artifactId)) {
      return wb30Err('VALIDATION_ERROR', 'artifactId must be a valid identifier.');
    }
    if (query.revision !== undefined && !isValidWb30Identifier(query.revision)) {
      return wb30Err('VALIDATION_ERROR', 'revision must be a valid identifier if provided.');
    }

    const rev =
      query.revision ??
      latestArtifactRev.get(artifactLatestKey(actor.tenantId, query.artifactId));
    if (!rev) {
      return wb30Err('NOT_FOUND', `Artifact "${query.artifactId}" was not found.`);
    }

    const stored = artifacts.get(artifactRevKey(actor.tenantId, query.artifactId, rev));
    if (!stored) {
      return wb30Err(
        'NOT_FOUND',
        `Artifact "${query.artifactId}" at revision "${rev}" was not found.`,
      );
    }

    const readAuth = await authorizeArtifactRead(actor, stored);
    if (!readAuth.ok) return readAuth;

    return wb30Ok(
      Object.freeze({
        artifactId: stored.artifactId,
        revision: stored.revision,
        title: stored.title,
        source: stored.source,
        sourceVersion: stored.sourceVersion,
        targetProjectId: stored.targetProjectId,
        visibility: stored.visibility,
        selectedExcerpt: stored.selectedExcerpt,
        createdBy: stored.createdBy,
        createdAt: stored.createdAt,
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // 7. GET /artifacts/:id/plan, POST /plans/:id/tasks, GET /plans/:id
  // -------------------------------------------------------------------------

  async function getArtifactPlan(
    actor: Wb30ActorContext,
    query: Readonly<{ artifactId: string; revision?: string }>,
  ): Promise<Wb30Result<GetArtifactPlanResult>> {
    const artRes = await getArtifact(actor, query);
    if (!artRes.ok) return artRes;
    const art = artRes.data;

    let matchedPlan: StoredPlan | undefined;
    for (const plan of plans.values()) {
      if (
        plan.tenantId === actor.tenantId &&
        plan.artifactId === art.artifactId &&
        plan.artifactRevision === art.revision
      ) {
        matchedPlan = plan;
        break;
      }
    }

    if (!matchedPlan) {
      return wb30Err(
        'NOT_FOUND',
        `No task plan exists for artifact "${art.artifactId}@${art.revision}".`,
      );
    }

    // F3: Explicit source message verification — never fall back to latest message!
    const sourceAuth = await authorize(actor, matchedPlan.sourceRef.space);
    if (!sourceAuth.ok) return sourceAuth;

    const msgCheck = await verifyExplicitTargetMessage(actor, matchedPlan.sourceRef);
    if (!msgCheck.ok) return msgCheck;

    return wb30Ok(
      Object.freeze({
        planId: matchedPlan.planId,
        planRevision: matchedPlan.planRevision,
        artifactId: matchedPlan.artifactId,
        artifactRevision: matchedPlan.artifactRevision,
        sourceRef: matchedPlan.sourceRef,
        initialProjectId: matchedPlan.initialProjectId,
        tasks: matchedPlan.tasks,
        initiallySelectedIds: matchedPlan.initiallySelectedIds,
        carryIds: matchedPlan.carryIds,
      }),
      200,
    );
  }

  function buildPlanTaskOutcome(
    plan: StoredPlan,
    preview: Wb30PlanTaskPreview,
  ): Wb30PlanTaskItemOutcome {
    const stored = planTasks.get(planTaskMapKey(plan.tenantId, plan.planId, preview.taskId));
    if (!stored) {
      return Object.freeze({
        taskId: preview.taskId,
        idempotencyKey: '',
        status: 'draft' as const,
        workItemId: null,
        receiptId: null,
        attemptCount: 0,
        reason: null,
      });
    }
    return Object.freeze({
      taskId: stored.taskId,
      idempotencyKey: stored.idempotencyKey,
      status: stored.status,
      workItemId: stored.workItemId,
      receiptId: stored.receiptId,
      attemptCount: stored.attemptCount,
      reason: stored.reason,
    });
  }

  async function createPlanTasks(
    actor: Wb30ActorContext,
    rawCmd: unknown,
  ): Promise<Wb30Result<CreatePlanTasksResult>> {
    const parsedRes = parseCreatePlanTasksCmd(rawCmd);
    if (!parsedRes.ok) return parsedRes;
    const cmd: CreatePlanTasksCmd = parsedRes.data;

    return executeIdempotentCommand({
      actor,
      action: 'wb30.evidence.plan.tasks.create',
      cmd: {
        operationId: cmd.operationId,
        space: cmd.space,
        expectedRevision: cmd.expectedRevision,
        expectedPolicyEpoch: cmd.expectedPolicyEpoch,
      },
      payload: {
        planId: cmd.planId,
        planRevision: cmd.planRevision,
        sourceRef: cmd.sourceRef,
        targetProjectId: cmd.targetProjectId,
        tasks: cmd.tasks,
        carryIds: cmd.carryIds,
      },
      authorize,
      operationStore,
      auditStore,
      outboxStore,
      clock,
      transactionRunner,
      recordDeniedAudit: true,
      auditMetadata: {
        planId: cmd.planId,
        planRevision: cmd.planRevision,
        targetProjectId: cmd.targetProjectId,
        submittedTaskIds: cmd.tasks.map((t) => t.taskId),
        carryIds: cmd.carryIds,
      },
      execute: async (tx, parsedCmd) => {
        const plan = plans.get(planMapKey(actor.tenantId, cmd.planId));
        if (!plan) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Plan "${cmd.planId}" was not found.`,
              retryable: false,
            },
            resourceId: cmd.planId,
            persistRejection: true,
          };
        }

        // Optimistic lock on planRevision / expectedRevision
        if (
          (parsedCmd.expectedRevision !== null &&
            parsedCmd.expectedRevision !== plan.planRevision) ||
          cmd.planRevision !== plan.planRevision
        ) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Plan revision conflict: expected "${parsedCmd.expectedRevision ?? cmd.planRevision}", current "${plan.planRevision}".`,
              retryable: false,
              currentRevision: plan.planRevision,
            },
            resourceId: plan.planId,
            revision: plan.planRevision,
            persistRejection: true,
          };
        }

        // Re-verify artifact readability if linked artifact exists
        const linkedArt = artifacts.get(
          artifactRevKey(actor.tenantId, plan.artifactId, plan.artifactRevision),
        );
        if (linkedArt) {
          const artAuth = await authorizeArtifactRead(actor, linkedArt);
          if (!artAuth.ok) {
            return {
              ok: false,
              error: artAuth.error,
              resourceId: plan.planId,
              persistRejection: true,
            };
          }
        }

        // 1. Source readable check + F3 explicit target message verification
        const sourceAuth = await authorize(actor, plan.sourceRef.space);
        if (!sourceAuth.ok) {
          return {
            ok: false,
            error: sourceAuth.error,
            resourceId: plan.planId,
            persistRejection: true,
          };
        }

        if (!refsEqual(cmd.sourceRef, plan.sourceRef)) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: 'Submitted sourceRef does not match the explicit plan sourceRef.',
              retryable: false,
            },
            resourceId: plan.planId,
            persistRejection: true,
          };
        }

        const msgCheck = await verifyExplicitTargetMessage(actor, plan.sourceRef);
        if (!msgCheck.ok) {
          return {
            ok: false,
            error: msgCheck.error,
            resourceId: plan.planId,
            persistRejection: true,
          };
        }

        // 2. Target project writable check
        const targetSpace: Wb30Space = Object.freeze({
          kind: 'project',
          projectId: cmd.targetProjectId,
        });
        const targetAuth = await authorize(actor, targetSpace);
        if (!targetAuth.ok) {
          return {
            ok: false,
            error: targetAuth.error,
            resourceId: cmd.targetProjectId,
            persistRejection: true,
          };
        }

        if (projectAccessPort?.canWriteProject) {
          const policyCheck = await projectAccessPort.canWriteProject(actor, {
            projectId: cmd.targetProjectId,
            action: 'wb30.evidence.plan.tasks.create',
            sourceSpace: plan.sourceRef.space,
            botId: plan.sourceRef.botId,
          });
          if (!policyCheck.ok) {
            return {
              ok: false,
              error: policyCheck.error,
              resourceId: cmd.targetProjectId,
              persistRejection: true,
            };
          }
        }

        if (plan.targetProjectId !== null && plan.targetProjectId !== cmd.targetProjectId) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Plan "${plan.planId}" is already bound to project "${plan.targetProjectId}".`,
              retryable: false,
              currentRevision: plan.planRevision,
            },
            resourceId: plan.planId,
            revision: plan.planRevision,
            persistRejection: true,
          };
        }

        // 3. Enforce carryIds subset (never carry arbitrary private chat or unselected attachments)
        const allowedCarry = new Set(plan.carryIds);
        for (const carryId of cmd.carryIds) {
          if (!allowedCarry.has(carryId)) {
            return {
              ok: false,
              error: {
                code: 'VALIDATION_ERROR',
                httpStatus: 400,
                message: `carryId "${carryId}" is not declared on plan "${plan.planId}".`,
                retryable: false,
              },
              resourceId: plan.planId,
              persistRejection: true,
            };
          }
        }

        // 4. Validate taskIds belong to plan & check row-level idempotencyKey integrity
        const planTaskById = new Map<string, Wb30PlanTaskPreview>();
        for (const preview of plan.tasks) {
          planTaskById.set(preview.taskId, preview);
        }

        const existingKeyToTaskId = new Map<string, string>();
        for (const existing of planTasks.values()) {
          if (existing.tenantId === actor.tenantId && existing.planId === plan.planId) {
            if (existing.idempotencyKey) {
              existingKeyToTaskId.set(existing.idempotencyKey, existing.taskId);
            }
          }
        }

        for (const item of cmd.tasks) {
          if (!planTaskById.has(item.taskId)) {
            return {
              ok: false,
              error: {
                code: 'VALIDATION_ERROR',
                httpStatus: 400,
                message: `taskId "${item.taskId}" does not belong to plan "${plan.planId}".`,
                retryable: false,
              },
              resourceId: plan.planId,
              persistRejection: true,
            };
          }

          const existingForTask = planTasks.get(
            planTaskMapKey(actor.tenantId, plan.planId, item.taskId),
          );
          if (
            existingForTask &&
            existingForTask.status === 'created' &&
            existingForTask.idempotencyKey !== item.idempotencyKey
          ) {
            return {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                httpStatus: 409,
                message: `Created task "${item.taskId}" already bound to a different idempotencyKey.`,
                retryable: false,
              },
              resourceId: plan.planId,
              persistRejection: true,
            };
          }

          const ownerTaskForKey = existingKeyToTaskId.get(item.idempotencyKey);
          if (ownerTaskForKey !== undefined && ownerTaskForKey !== item.taskId) {
            return {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                httpStatus: 409,
                message: `idempotencyKey "${item.idempotencyKey}" is already bound to task "${ownerTaskForKey}".`,
                retryable: false,
              },
              resourceId: plan.planId,
              persistRejection: true,
            };
          }
        }

        // 5. Execute per-task creation strictly for non-created submitted rows (zero bot execution!).
        const now = clock.nowIso();
        const existingWorkItemIds = new Set<string>();
        for (const existing of planTasks.values()) {
          if (existing.tenantId === actor.tenantId && existing.workItemId !== null) {
            existingWorkItemIds.add(existing.workItemId);
          }
        }

        const batchOutcomes: Wb30PlanTaskItemOutcome[] = [];
        const updatedTaskEdits = new Map<string, Wb30PlanTaskPreview>();

        for (const item of cmd.tasks) {
          const mapKey = planTaskMapKey(actor.tenantId, plan.planId, item.taskId);
          const existing = planTasks.get(mapKey);

          // Already created with matching idempotencyKey -> keep workItemId & attemptCount stable!
          if (existing && existing.status === 'created') {
            batchOutcomes.push(
              Object.freeze({
                taskId: existing.taskId,
                idempotencyKey: existing.idempotencyKey,
                status: 'created' as const,
                workItemId: existing.workItemId,
                receiptId: existing.receiptId,
                attemptCount: existing.attemptCount,
                reason: null,
              }),
            );
            continue;
          }

          const attemptNumber = (existing?.attemptCount ?? 0) + 1;
          const createRes = await workItemCreator.createWorkItem(
            {
              tenantId: actor.tenantId,
              actorId: actor.actorId,
              planId: plan.planId,
              planRevision: plan.planRevision,
              targetProjectId: cmd.targetProjectId,
              sourceRef: plan.sourceRef,
              task: item,
              carryIds: cmd.carryIds,
              attemptNumber,
            },
            tx,
          );

          updatedTaskEdits.set(
            item.taskId,
            Object.freeze({
              taskId: item.taskId,
              title: item.title,
              ownerId: item.ownerId,
              dueDate: item.dueDate,
              scope: item.scope,
            }),
          );

          if (createRes.ok) {
            if (
              !createRes.workItemId.trim() ||
              !createRes.receiptId.trim() ||
              existingWorkItemIds.has(createRes.workItemId)
            ) {
              const failedRow: StoredPlanTask = Object.freeze({
                tenantId: actor.tenantId,
                planId: plan.planId,
                taskId: item.taskId,
                idempotencyKey: item.idempotencyKey,
                targetProjectId: cmd.targetProjectId,
                title: item.title,
                ownerId: item.ownerId,
                dueDate: item.dueDate,
                scope: item.scope,
                status: 'failed',
                workItemId: null,
                receiptId: null,
                attemptCount: attemptNumber,
                reason: 'invalid_or_duplicate_work_item_id',
                lastOperationId: parsedCmd.operationId,
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
              });
              planTasks.set(mapKey, failedRow);
              batchOutcomes.push(
                Object.freeze({
                  taskId: failedRow.taskId,
                  idempotencyKey: failedRow.idempotencyKey,
                  status: 'failed' as const,
                  workItemId: null,
                  receiptId: null,
                  attemptCount: failedRow.attemptCount,
                  reason: failedRow.reason,
                }),
              );
            } else {
              existingWorkItemIds.add(createRes.workItemId);
              workItemsCreated += 1;
              const createdRow: StoredPlanTask = Object.freeze({
                tenantId: actor.tenantId,
                planId: plan.planId,
                taskId: item.taskId,
                idempotencyKey: item.idempotencyKey,
                targetProjectId: cmd.targetProjectId,
                title: item.title,
                ownerId: item.ownerId,
                dueDate: item.dueDate,
                scope: item.scope,
                status: 'created',
                workItemId: createRes.workItemId,
                receiptId: createRes.receiptId,
                attemptCount: attemptNumber,
                reason: null,
                lastOperationId: parsedCmd.operationId,
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
              });
              planTasks.set(mapKey, createdRow);
              batchOutcomes.push(
                Object.freeze({
                  taskId: createdRow.taskId,
                  idempotencyKey: createdRow.idempotencyKey,
                  status: 'created' as const,
                  workItemId: createdRow.workItemId,
                  receiptId: createdRow.receiptId,
                  attemptCount: createdRow.attemptCount,
                  reason: null,
                }),
              );
            }
          } else {
            const failedRow: StoredPlanTask = Object.freeze({
              tenantId: actor.tenantId,
              planId: plan.planId,
              taskId: item.taskId,
              idempotencyKey: item.idempotencyKey,
              targetProjectId: cmd.targetProjectId,
              title: item.title,
              ownerId: item.ownerId,
              dueDate: item.dueDate,
              scope: item.scope,
              status: 'failed',
              workItemId: null,
              receiptId: null,
              attemptCount: attemptNumber,
              reason: createRes.reason,
              lastOperationId: parsedCmd.operationId,
              createdAt: existing?.createdAt ?? now,
              updatedAt: now,
            });
            planTasks.set(mapKey, failedRow);
            batchOutcomes.push(
              Object.freeze({
                taskId: failedRow.taskId,
                idempotencyKey: failedRow.idempotencyKey,
                status: 'failed' as const,
                workItemId: null,
                receiptId: null,
                attemptCount: failedRow.attemptCount,
                reason: failedRow.reason,
              }),
            );
          }
        }

        // Preserve unselected rows explicitly as drafts.
        const updatedTasks: Wb30PlanTaskPreview[] = [];
        const retainedDraftTaskIds: string[] = [];
        for (const preview of plan.tasks) {
          const edited = updatedTaskEdits.get(preview.taskId) ?? preview;
          updatedTasks.push(edited);
          const storedTask = planTasks.get(
            planTaskMapKey(actor.tenantId, plan.planId, preview.taskId),
          );
          if (!storedTask || storedTask.status === 'draft') {
            retainedDraftTaskIds.push(preview.taskId);
          }
        }

        planMutations += 1;
        const nextSeq = plan.revisionSeq + 1;
        const nextRevision = `plan-rev-${nextSeq}`;
        const updatedPlan: StoredPlan = Object.freeze({
          ...plan,
          planRevision: nextRevision,
          revisionSeq: nextSeq,
          targetProjectId: cmd.targetProjectId,
          tasks: Object.freeze(updatedTasks),
          updatedAt: now,
        });
        plans.set(planMapKey(actor.tenantId, plan.planId), updatedPlan);

        const frozenOutcomes = Object.freeze(batchOutcomes);
        const frozenDraftIds = Object.freeze(retainedDraftTaskIds);

        return {
          ok: true,
          resourceId: plan.planId,
          revision: nextRevision,
          httpStatus: 201,
          buildData: (receipt): CreatePlanTasksResult =>
            Object.freeze({
              receipt,
              planId: updatedPlan.planId,
              planRevision: updatedPlan.planRevision,
              targetProjectId: cmd.targetProjectId,
              items: frozenOutcomes,
              retainedDraftTaskIds: frozenDraftIds,
            }),
          auditMetadata: {
            planId: updatedPlan.planId,
            planRevision: nextRevision,
            createdCount: frozenOutcomes.filter((o) => o.status === 'created').length,
            failedCount: frozenOutcomes.filter((o) => o.status === 'failed').length,
            retainedDraftCount: frozenDraftIds.length,
            executionStarted: false,
          },
          outboxEvents: [
            {
              eventType: 'wb30.evidence.plan.tasks.recorded',
              payload: {
                planId: updatedPlan.planId,
                planRevision: nextRevision,
                targetProjectId: cmd.targetProjectId,
                createdWorkItemIds: frozenOutcomes
                  .filter((o) => o.status === 'created' && o.workItemId !== null)
                  .map((o) => o.workItemId),
                executionStarted: false,
              },
            },
          ],
        };
      },
    });
  }

  async function getPlan(
    actor: Wb30ActorContext,
    planId: string,
  ): Promise<Wb30Result<GetPlanResult>> {
    const baseAuth = await authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    if (!isValidWb30Identifier(planId)) {
      return wb30Err('VALIDATION_ERROR', 'planId must be a valid identifier.');
    }

    const plan = plans.get(planMapKey(actor.tenantId, planId));
    if (!plan) {
      return wb30Err('NOT_FOUND', `Plan "${planId}" was not found.`);
    }

    const linkedArt = artifacts.get(
      artifactRevKey(actor.tenantId, plan.artifactId, plan.artifactRevision),
    );
    if (linkedArt) {
      const artAuth = await authorizeArtifactRead(actor, linkedArt);
      if (!artAuth.ok) return artAuth;
    }

    const sourceAuth = await authorize(actor, plan.sourceRef.space);
    if (!sourceAuth.ok) return sourceAuth;

    if (plan.targetProjectId !== null) {
      const targetAuth = await authorize(actor, {
        kind: 'project',
        projectId: plan.targetProjectId,
      });
      if (!targetAuth.ok) return targetAuth;
    }

    // F3: Verify explicit source message still exists and is authorized; never fall back.
    const msgCheck = await verifyExplicitTargetMessage(actor, plan.sourceRef);
    if (!msgCheck.ok) return msgCheck;

    const items: Wb30PlanTaskItemOutcome[] = [];
    const retainedDrafts: Wb30PlanTaskPreview[] = [];

    for (const preview of plan.tasks) {
      const outcome = buildPlanTaskOutcome(plan, preview);
      items.push(outcome);
      if (outcome.status === 'draft') {
        retainedDrafts.push(preview);
      }
    }

    return wb30Ok(
      Object.freeze({
        planId: plan.planId,
        planRevision: plan.planRevision,
        artifactId: plan.artifactId,
        sourceRef: plan.sourceRef,
        targetProjectId: plan.targetProjectId,
        items: Object.freeze(items),
        retainedDrafts: Object.freeze(retainedDrafts),
        updatedAt: plan.updatedAt,
      }),
      200,
    );
  }

  // -------------------------------------------------------------------------
  // Seeding & Telemetry Helpers
  // -------------------------------------------------------------------------

  function seedAttachment(input: SeedAttachmentInput): void {
    const now = input.createdAt ?? clock.nowIso();
    const sheets = Object.freeze(input.sheets.map((s) => Object.freeze({ ...s })));
    const rowsBySheet: Record<string, readonly StoredSheetRow[]> = {};
    if (input.rowsBySheet) {
      for (const [sheetName, rows] of Object.entries(input.rowsBySheet)) {
        rowsBySheet[sheetName] = Object.freeze(
          rows.map((r) =>
            Object.freeze({
              rowNumber: r.rowNumber,
              values: Object.freeze([...r.values]),
            }),
          ),
        );
      }
    }
    const stored: StoredAttachment = Object.freeze({
      tenantId: input.tenantId,
      attachmentId: input.attachmentId,
      space: structuredClone(input.space),
      conversationId: input.conversationId ?? null,
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      contentSha256: input.contentSha256,
      fileRevision: input.fileRevision,
      status: input.status,
      unavailableReason: input.unavailableReason ?? null,
      sheets,
      availableSelections: buildAvailableSelections(
        input.attachmentId,
        input.fileRevision,
        sheets,
      ),
      rowsBySheet: Object.freeze(rowsBySheet),
      createdBy: input.createdBy,
      operationId: input.operationId ?? `seed-${input.attachmentId}`,
      createdAt: now,
      updatedAt: now,
    });
    attachments.set(attMapKey(input.tenantId, input.attachmentId), stored);
  }

  function setAttachmentStatus(
    tenantId: string,
    attachmentId: string,
    status: Wb30AttachmentProcessingStatus,
    unavailableReason: string | null = null,
  ): void {
    const key = attMapKey(tenantId, attachmentId);
    const existing = attachments.get(key);
    if (!existing) {
      throw new Error(`Attachment "${attachmentId}" not found in tenant "${tenantId}".`);
    }
    attachments.set(
      key,
      Object.freeze({
        ...existing,
        status,
        unavailableReason,
        updatedAt: clock.nowIso(),
      }),
    );
  }

  function seedEvidence(input: SeedEvidenceInput): void {
    if (input.targetMessageId !== input.ref.messageId) {
      throw new Error(
        `F3 violation in seedEvidence: targetMessageId "${input.targetMessageId}" must equal ref.messageId "${input.ref.messageId}".`,
      );
    }
    const now = clock.nowIso();
    const evidenceId =
      input.evidenceId ??
      `ev_${sha256Hex(
        `${input.tenantId}:${input.ref.conversationId}:${input.targetMessageId}:${input.ref.revision}`,
      ).slice(0, 16)}`;
    const stored: StoredEvidence = Object.freeze({
      tenantId: input.tenantId,
      evidenceId,
      ref: structuredClone(input.ref),
      targetMessageId: input.targetMessageId,
      sourceLinkKey: input.sourceLinkKey,
      sourceMessageId: input.sourceMessageId ?? null,
      replyMessageId: input.replyMessageId ?? input.targetMessageId,
      ownerActorId: input.ownerActorId ?? null,
      facts: Object.freeze([...input.facts]),
      judgments: Object.freeze([...input.judgments]),
      gaps: Object.freeze([...input.gaps]),
      citations: Object.freeze(input.citations.map((c) => structuredClone(c))),
      answerComplete: input.answerComplete,
      createdAt: now,
      updatedAt: now,
    });
    evidenceMap.set(
      evidenceMapKey(
        input.tenantId,
        input.ref.space,
        input.ref.botId,
        input.ref.conversationId,
        input.targetMessageId,
        input.ref.revision,
      ),
      stored,
    );
  }

  function seedArtifactPlan(input: SeedArtifactPlanInput): void {
    const now = clock.nowIso();
    const planRevision = input.planRevision ?? 'plan-rev-1';
    const revMatch = /^plan-rev-(\d+)$/.exec(planRevision);
    const revisionSeq = revMatch ? Number(revMatch[1]) : 1;
    const stored: StoredPlan = Object.freeze({
      tenantId: input.tenantId,
      planId: input.planId,
      planRevision,
      revisionSeq,
      artifactId: input.artifactId,
      artifactRevision: input.artifactRevision,
      sourceRef: structuredClone(input.sourceRef),
      initialProjectId: input.initialProjectId,
      targetProjectId: null,
      tasks: Object.freeze(input.tasks.map((t) => Object.freeze({ ...t }))),
      initiallySelectedIds: Object.freeze([...input.initiallySelectedIds]),
      carryIds: Object.freeze([...input.carryIds]),
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    });
    plans.set(planMapKey(input.tenantId, input.planId), stored);
  }

  const contextManifestPort: ContextManifestPort = Object.freeze({
    resolveContextManifest,
  });

  async function getConversationContextMetadata(
    actor: Wb30ActorContext,
    input: Readonly<{
      conversationId: string;
      space: Wb30Space;
      referencedAttachmentIds?: readonly string[];
    }>,
  ): Promise<Wb30ConversationContextMetadata> {
    const referencedSet = new Set(input.referencedAttachmentIds ?? []);
    const citationsByAttachment = new Map<string, Wb30AttachmentSelectionSpec[]>();
    for (const ev of evidenceMap.values()) {
      if (
        ev.tenantId !== actor.tenantId ||
        ev.ref.conversationId !== input.conversationId ||
        !spacesEqual(ev.ref.space, input.space)
      ) {
        continue;
      }
      for (const cit of ev.citations) {
        const list = citationsByAttachment.get(cit.attachmentId) ?? [];
        list.push(
          Object.freeze({
            attachmentId: cit.attachmentId,
            fileRevision: cit.fileRevision,
            sheet: cit.sheet,
            range: cit.range,
          }),
        );
        citationsByAttachment.set(cit.attachmentId, list);
      }
    }

    const out: Wb30ConversationAttachmentMetadata[] = [];
    for (const att of attachments.values()) {
      if (att.tenantId !== actor.tenantId) continue;
      const matchesConversation =
        att.conversationId === input.conversationId && spacesEqual(att.space, input.space);
      const isReferenced = referencedSet.has(att.attachmentId);
      if (!matchesConversation && !isReferenced) continue;
      const readAuth = await authorizeAttachmentRead(actor, att);
      if (!readAuth.ok) continue;

      const dedupSelections = new Map<string, Wb30AttachmentSelectionSpec>();
      const addSelection = (sel: Wb30AttachmentSelectionSpec) => {
        const key =
          sel.range.kind === 'rows'
            ? `${sel.sheet}!rows:${sel.range.from}:${sel.range.to}`
            : `${sel.sheet}!cells:${sel.range.a1}`;
        if (!dedupSelections.has(key)) {
          dedupSelections.set(key, sel);
        }
      };
      for (const citSel of citationsByAttachment.get(att.attachmentId) ?? []) {
        addSelection(citSel);
      }
      for (const defaultSel of att.availableSelections) {
        addSelection(defaultSel);
      }

      out.push(
        Object.freeze({
          attachmentId: att.attachmentId,
          fileRevision: att.fileRevision,
          name: att.name,
          status: att.status,
          unavailableReason: att.unavailableReason,
          availableSelections: Object.freeze(Array.from(dedupSelections.values())),
        }),
      );
    }

    return Object.freeze({
      attachmentTransferAllowed,
      attachments: Object.freeze(out),
    });
  }

  return {
    contextManifestPort,
    getConversationContextMetadata,
    createAttachment,
    getMessageEvidence,
    getAttachmentSelection,
    stageContext,
    resolveContextManifest,
    getLatestContextRevision(tenantId, space, botId, conversationId) {
      return latestContextRev.get(convContextKey(tenantId, space, botId, conversationId)) ?? null;
    },
    materializeContextForExecution,
    createBookmark,
    listBookmarks,
    getBookmark,
    createArtifact,
    getArtifact,
    getArtifactPlan,
    createPlanTasks,
    getPlan,
    seedAttachment,
    setAttachmentStatus,
    seedEvidence,
    seedArtifactPlan,
    getTelemetry() {
      return Object.freeze({
        attachmentReads,
        workItemsCreated,
        executionStarts: 0 as const,
        contextMutations,
        planMutations,
      });
    },
    captureSnapshot,
    restoreSnapshot,
  };
}

export function createContextManifestPort(service: EvidenceService): ContextManifestPort {
  return service.contextManifestPort;
}
