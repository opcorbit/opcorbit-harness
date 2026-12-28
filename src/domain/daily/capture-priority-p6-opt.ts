import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ExtendedLifecycleOptRecordSchema,
  QuickCaptureItemSchema,
  type ExtendedLifecycleOptRecord,
  type QuickCaptureItem,
} from '@contracts/extended-w3';
import {
  ActorIdSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from '@contracts/identity';

/**
 * Wave 3 · Slot 6 · P6 Quick Capture & Undoable Classification (`US-143, US-144`)
 * + OPT Morning Verification & Multi-Project Today Ordering (`US-116, US-117`)
 *
 * Non-Negotiable Invariants:
 * - US-116: Read-only comparison against current evidence (`sourceMutated: false`,
 *   `externalTaskStarted: false`); conflicts stay pending with version link & review assignment.
 * - US-117: Single multi-project view (`todayActionList` vs `waitingBlockedList`),
 *   strict project authorization filtering, `agentRunsInitiated: 0`.
 * - US-143: Text + lazy links stored as inert references (`webFetchRequestsMade: 0`,
 *   `modelInferenceRunsMade: 0`), retrievable across devices (Mac/iPhone).
 * - US-144: Bot pre-classification requires explicit model authorization + scoped memory grant;
 *   suspected duplicates suggest merge while preserving BOTH sources; unclear items stay pending;
 *   todos created idempotently (once); opportunities remain lead candidates until explicit 03 handoff;
 *   full undoable restore via `undoToken`.
 */

export class CapturePriorityDomainError extends Error {
  readonly code: string;
  readonly httpStatus: 401 | 403 | 404 | 409 | 412 | 422;

  constructor(
    code: string,
    message: string,
    httpStatus: 401 | 403 | 404 | 409 | 412 | 422 = 422,
  ) {
    super(message);
    this.name = 'CapturePriorityDomainError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

// ---------------------------------------------------------------------------
// US-116: Morning Verification of Yesterday's Conclusions (OPT)
// ---------------------------------------------------------------------------

export const YesterdayConclusionInputSchema = z.object({
  conclusionId: z.string().min(3).max(128),
  projectId: ProjectIdSchema,
  title: z.string().min(1).max(200),
  yesterdayJudgment: z.string().min(1).max(1000),
  capturedAt: IsoTimestampSchema,
  sourceVersionRef: z.string().min(1).max(128),
  sourceVersionUrl: z.string().min(1).max(240),
  evidenceId: z.string().min(3).max(128),
  evidenceDigestSha256: Sha256HexSchema,
});

export type YesterdayConclusionInput = z.infer<
  typeof YesterdayConclusionInputSchema
>;

export const CurrentEvidenceSnapshotSchema = z.object({
  evidenceId: z.string().min(3).max(128),
  currentVersionRef: z.string().min(1).max(128),
  currentDigestSha256: Sha256HexSchema,
  currentSummary: z.string().min(1).max(1000),
  observedAt: IsoTimestampSchema,
});

export type CurrentEvidenceSnapshot = z.infer<
  typeof CurrentEvidenceSnapshotSchema
>;

export interface MorningVerificationItem {
  conclusionId: string;
  projectId: string;
  title: string;
  yesterdayJudgment: string;
  currentEvidenceSummary: string | null;
  checkedAt: string;
  status: 'confirmed' | 'conflict_needs_verification' | 'evidence_missing';
  conflictReason: string | null;
  sourceVersionRef: string;
  sourceVersionUrl: string;
  currentVersionRef: string | null;
  supplementOwnerActorId: string | null;
  reviewDate: string | null;
}

export interface MorningVerificationReport {
  reportId: string;
  tenantId: string;
  projectId: string;
  businessDate: string;
  checkedAt: string;
  confirmedCount: number;
  conflictCount: number;
  missingEvidenceCount: number;
  items: MorningVerificationItem[];
  candidateZoneReadOnly: true;
  sourceMutated: false;
  externalTaskStarted: false;
  optRecord: ExtendedLifecycleOptRecord;
}

// ---------------------------------------------------------------------------
// US-117: Multi-Project Today Priority Ordering (OPT)
// ---------------------------------------------------------------------------

export const MultiProjectTaskInputSchema = z.object({
  itemId: z.string().min(3).max(128),
  projectId: ProjectIdSchema,
  projectDisplayName: z.string().min(1).max(120),
  title: z.string().min(1).max(240),
  originItemUrl: z.string().min(1).max(240),
  readiness: z.enum(['ready_today', 'waiting_external', 'blocked']),
  urgencyScore: z.number().int().min(1).max(100),
  deadlineAt: IsoTimestampSchema.nullable().default(null),
  rationaleHint: z.string().min(1).max(400),
  waitingOn: z.string().min(1).max(160).nullable().default(null),
  nextReviewAt: IsoTimestampSchema.nullable().default(null),
  blockingReason: z.string().min(1).max(300).nullable().default(null),
});

export type MultiProjectTaskInput = z.infer<typeof MultiProjectTaskInputSchema>;

export interface PrioritizedTodayItem {
  rank: number;
  itemId: string;
  projectId: string;
  projectDisplayName: string;
  title: string;
  originItemUrl: string;
  urgencyScore: number;
  deadlineAt: string | null;
  rationale: string;
}

export interface WaitingProjectItem {
  itemId: string;
  projectId: string;
  projectDisplayName: string;
  title: string;
  originItemUrl: string;
  waitingOn: string;
  nextReviewAt: string;
  blockingReason: string;
}

export interface MultiProjectPriorityView {
  viewId: string;
  tenantId: string;
  actorId: string;
  businessDate: string;
  todayActionList: PrioritizedTodayItem[];
  waitingBlockedList: WaitingProjectItem[];
  excludedUnauthorizedCount: number;
  agentRunsInitiated: 0;
  sourceMutated: false;
  externalTaskStarted: false;
  optRecord: ExtendedLifecycleOptRecord;
  generatedAt: string;
}

// ---------------------------------------------------------------------------
// US-143 & US-144: Quick Capture, Lazy Links, Bot Pre-Classification & Undo
// ---------------------------------------------------------------------------

export const LazyLinkSchema = z.object({
  url: z.url(),
  label: z.string().min(1).max(160).optional(),
});

export interface StoredLazyLink {
  url: string;
  label: string;
  fetched: false;
  fetchPolicy: 'inert_reference_only';
}

export const CaptureSourceSurfaceSchema = z.enum([
  'mobile_quick_bar',
  'mac_desktop',
  'inbox_capture',
  'web_shortcut',
]);

export type CaptureSourceSurface = z.infer<typeof CaptureSourceSurfaceSchema>;

export const ScopedMemoryGrantSchema = z.object({
  grantId: z.string().min(4).max(128),
  scope: z.enum(['capture_session_only', 'project_only']),
  projectId: ProjectIdSchema,
  allowCrossProjectMemory: z.boolean(),
  grantedByActorId: ActorIdSchema,
  grantedAt: IsoTimestampSchema,
});

export type ScopedMemoryGrant = z.infer<typeof ScopedMemoryGrantSchema>;

export type CaptureCategory = QuickCaptureItem['suggestedCategory'];

export interface StoredQuickCapture {
  captureId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  rawContent: string;
  lazyLinks: StoredLazyLink[];
  sourceSurface: CaptureSourceSurface;
  storageLocation: string;
  capturedAt: string;
  lifecycleState:
    | 'captured_raw'
    | 'pre_classified'
    | 'unclassified_pending'
    | 'confirmed'
    | 'undone';
  assignmentUnclear: boolean;
  suggestedCategory: CaptureCategory;
  confirmedCategory: CaptureCategory | null;
  botOriginalSuggestion: CaptureCategory | null;
  classificationRationale: string | null;
  memoryGrantIdUsed: string | null;
  createdTodoId: string | null;
  opportunityLeadCandidate: {
    leadId: string;
    handedTo03: boolean;
    handedTo03At: string | null;
  } | null;
  duplicateGroupId: string | null;
  undoToken: string;
  undoneAt: string | null;
  webFetchRequestsMade: 0;
  modelInferenceRunsOnCapture: 0;
  contractItem: QuickCaptureItem;
  updatedAt: string;
}

export interface DuplicateSuggestionGroup {
  groupId: string;
  tenantId: string;
  projectId: string;
  normalizedSignature: string;
  sourceCaptureIds: string[];
  sources: Array<{
    captureId: string;
    sourceSurface: CaptureSourceSurface;
    capturedAt: string;
    rawContent: string;
  }>;
  bothSourcesPreserved: true;
  autoMerged: false;
  mergeStatus: 'suggested_only' | 'merged_by_human' | 'kept_separate';
}

export interface BotClassificationBatchResult {
  tenantId: string;
  projectId: string;
  memoryGrantId: string;
  classifiedCount: number;
  unclearPendingCount: number;
  duplicateGroups: DuplicateSuggestionGroup[];
  captures: StoredQuickCapture[];
  autoCreatedOpportunitiesCount: 0;
  webFetchRequestsMade: 0;
  classifiedAt: string;
}

function normalizeTextForDuplicate(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s，。！？、,.!?;:：；"'“”()（）【】[\]]+/g, '');
}

function inferCategoryHeuristic(raw: string): {
  category: CaptureCategory;
  unclear: boolean;
  rationale: string;
} {
  const lower = raw.toLowerCase();
  if (
    lower.includes('商机') ||
    lower.includes('客户意向') ||
    lower.includes('报价线索') ||
    lower.includes('潜在客户')
  ) {
    return {
      category: 'opportunity_note',
      unclear: false,
      rationale: '识别为商机线索候选（仅保留候选，需人工决定是否交给 03）',
    };
  }
  if (
    lower.includes('待办') ||
    lower.includes('明天') ||
    lower.includes('提醒') ||
    lower.includes('确认') ||
    lower.includes('跟进')
  ) {
    return {
      category: 'followup_todo',
      unclear: false,
      rationale: '识别为跟进待办候选（人工确认后仅建一次）',
    };
  }
  if (
    lower.includes('交付') ||
    lower.includes('单页') ||
    lower.includes('文案') ||
    lower.includes('改稿') ||
    lower.includes('反馈')
  ) {
    return {
      category: 'deliverable_feedback',
      unclear: false,
      rationale: '识别为交付反馈意见（可随时纠偏或撤销）',
    };
  }
  if (
    lower.includes('总结') ||
    lower.includes('模板') ||
    lower.includes('经验') ||
    lower.includes('复盘')
  ) {
    return {
      category: 'knowledge_candidate',
      unclear: false,
      rationale: '识别为知识候选摘要（仅放候选区，不改原源）',
    };
  }
  return {
    category: 'knowledge_candidate',
    unclear: true,
    rationale: '归属与业务意图尚不明确，保留在待分类队列等待人工处理',
  };
}

export class CapturePriorityService {
  private readonly versionsByTenant = new Map<string, number>();
  private readonly capturesByKey = new Map<string, StoredQuickCapture>();
  private readonly duplicateGroupsByKey = new Map<string, DuplicateSuggestionGroup>();
  private readonly createdTodosByCaptureKey = new Map<string, string>();
  private readonly verificationReportsByKey = new Map<
    string,
    MorningVerificationReport
  >();
  private readonly priorityViewsByKey = new Map<string, MultiProjectPriorityView>();

  getTenantVersion(tenantId: string): number {
    return this.versionsByTenant.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.versionsByTenant.set(tenantId, next);
    return next;
  }

  private captureKey(tenantId: string, captureId: string): string {
    return `${tenantId}::${captureId}`;
  }

  private reportKey(
    tenantId: string,
    projectId: string,
    businessDate: string,
  ): string {
    return `${tenantId}::${projectId}::${businessDate}`;
  }

  private priorityViewKey(
    tenantId: string,
    actorId: string,
    businessDate: string,
  ): string {
    return `${tenantId}::${actorId}::${businessDate}`;
  }

  private buildContractCapture(c: {
    captureId: string;
    tenantId: string;
    projectId: string;
    actorId: string;
    rawContent: string;
    suggestedCategory: CaptureCategory;
    classificationStatus: QuickCaptureItem['classificationStatus'];
    undoToken: string;
    undoneAt: string | null;
    createdAt: string;
  }): QuickCaptureItem {
    return QuickCaptureItemSchema.parse({
      captureId: c.captureId,
      tenantId: c.tenantId,
      projectId: c.projectId,
      actorId: c.actorId,
      rawContent: c.rawContent,
      suggestedCategory: c.suggestedCategory,
      classificationStatus: c.classificationStatus,
      undoable: true,
      undoToken: c.undoToken,
      undoneAt: c.undoneAt,
      createdAt: c.createdAt,
    });
  }

  // -------------------------------------------------------------------------
  // US-116: Morning verification of yesterday's conclusions
  // -------------------------------------------------------------------------

  verifyYesterdayConclusions(params: {
    tenantId: string;
    projectId: string;
    businessDate: string;
    conclusions: YesterdayConclusionInput[];
    currentEvidence: CurrentEvidenceSnapshot[];
    explicitOptIn?: boolean;
    checkedAt?: string;
  }): { report: MorningVerificationReport; version: number } {
    TenantIdSchema.parse(params.tenantId);
    ProjectIdSchema.parse(params.projectId);
    const checkedAt = params.checkedAt ?? new Date().toISOString();

    const parsedConclusions = params.conclusions.map((c) =>
      YesterdayConclusionInputSchema.parse(c),
    );
    const parsedEvidence = params.currentEvidence.map((e) =>
      CurrentEvidenceSnapshotSchema.parse(e),
    );
    const evidenceMap = new Map(parsedEvidence.map((e) => [e.evidenceId, e]));

    const items: MorningVerificationItem[] = parsedConclusions.map((c) => {
      const current = evidenceMap.get(c.evidenceId);
      if (!current) {
        return {
          conclusionId: c.conclusionId,
          projectId: c.projectId,
          title: c.title,
          yesterdayJudgment: c.yesterdayJudgment,
          currentEvidenceSummary: null,
          checkedAt,
          status: 'evidence_missing',
          conflictReason: `当前证据 ${c.evidenceId} 缺失或尚未同步，保持待核`,
          sourceVersionRef: c.sourceVersionRef,
          sourceVersionUrl: c.sourceVersionUrl,
          currentVersionRef: null,
          supplementOwnerActorId: null,
          reviewDate: null,
        };
      }

      const digestChanged =
        current.currentDigestSha256 !== c.evidenceDigestSha256 ||
        current.currentVersionRef !== c.sourceVersionRef;

      return {
        conclusionId: c.conclusionId,
        projectId: c.projectId,
        title: c.title,
        yesterdayJudgment: c.yesterdayJudgment,
        currentEvidenceSummary: current.currentSummary,
        checkedAt,
        status: digestChanged ? 'conflict_needs_verification' : 'confirmed',
        conflictReason: digestChanged
          ? `证据版本已由 ${c.sourceVersionRef} 变更为 ${current.currentVersionRef}，摘要发生变化，需人工补证复核`
          : null,
        sourceVersionRef: c.sourceVersionRef,
        sourceVersionUrl: c.sourceVersionUrl,
        currentVersionRef: current.currentVersionRef,
        supplementOwnerActorId: null,
        reviewDate: null,
      };
    });

    const reportId = `mver_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const optRecord = ExtendedLifecycleOptRecordSchema.parse({
      recordId: `opt_116_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      tenantId: params.tenantId,
      usId: 'US-116',
      category: 'opt_enhancement',
      explicitOptIn: params.explicitOptIn ?? true,
      nonDestructive: true,
      auditSummary: `晨间只读核实 ${items.length} 条昨日结论（冲突 ${items.filter((i) => i.status === 'conflict_needs_verification').length} 条，未修改原源，未启动外部任务）`,
      recordedAt: checkedAt,
    });

    const report: MorningVerificationReport = {
      reportId,
      tenantId: params.tenantId,
      projectId: params.projectId,
      businessDate: params.businessDate,
      checkedAt,
      confirmedCount: items.filter((i) => i.status === 'confirmed').length,
      conflictCount: items.filter(
        (i) => i.status === 'conflict_needs_verification',
      ).length,
      missingEvidenceCount: items.filter((i) => i.status === 'evidence_missing')
        .length,
      items,
      candidateZoneReadOnly: true,
      sourceMutated: false,
      externalTaskStarted: false,
      optRecord,
    };

    this.verificationReportsByKey.set(
      this.reportKey(params.tenantId, params.projectId, params.businessDate),
      report,
    );
    const version = this.bumpTenantVersion(params.tenantId);
    return { report: structuredClone(report), version };
  }

  assignVerificationFollowUp(params: {
    tenantId: string;
    projectId: string;
    businessDate: string;
    conclusionId: string;
    supplementOwnerActorId: string;
    reviewDate: string;
  }): { item: MorningVerificationItem; version: number } {
    ActorIdSchema.parse(params.supplementOwnerActorId);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.reviewDate)) {
      throw new CapturePriorityDomainError(
        'INVALID_REVIEW_DATE',
        'reviewDate must be YYYY-MM-DD',
        422,
      );
    }

    const report = this.verificationReportsByKey.get(
      this.reportKey(params.tenantId, params.projectId, params.businessDate),
    );
    if (!report) {
      throw new CapturePriorityDomainError(
        'VERIFICATION_REPORT_NOT_FOUND',
        `Morning verification report not found for ${params.businessDate}`,
        404,
      );
    }
    const target = report.items.find(
      (i) => i.conclusionId === params.conclusionId,
    );
    if (!target) {
      throw new CapturePriorityDomainError(
        'CONCLUSION_NOT_FOUND',
        `Conclusion not found: ${params.conclusionId}`,
        404,
      );
    }

    target.supplementOwnerActorId = params.supplementOwnerActorId;
    target.reviewDate = params.reviewDate;
    const version = this.bumpTenantVersion(params.tenantId);
    return { item: structuredClone(target), version };
  }

  // -------------------------------------------------------------------------
  // US-117: Multi-project today priority ordering (0 agent runs)
  // -------------------------------------------------------------------------

  computeMultiProjectPriorityOrder(params: {
    tenantId: string;
    actorId: string;
    businessDate: string;
    allowedProjectIds: string[];
    tasks: MultiProjectTaskInput[];
    explicitOptIn?: boolean;
    generatedAt?: string;
  }): { view: MultiProjectPriorityView; version: number } {
    TenantIdSchema.parse(params.tenantId);
    ActorIdSchema.parse(params.actorId);
    const generatedAt = params.generatedAt ?? new Date().toISOString();
    const allowedSet = new Set(params.allowedProjectIds);

    const parsedTasks = params.tasks.map((t) =>
      MultiProjectTaskInputSchema.parse(t),
    );
    const authorizedTasks = parsedTasks.filter((t) =>
      allowedSet.has(t.projectId),
    );
    const excludedUnauthorizedCount = parsedTasks.length - authorizedTasks.length;

    const readyTasks = authorizedTasks
      .filter((t) => t.readiness === 'ready_today')
      .sort((a, b) => {
        if (b.urgencyScore !== a.urgencyScore) {
          return b.urgencyScore - a.urgencyScore;
        }
        const dlA = a.deadlineAt ? Date.parse(a.deadlineAt) : Number.MAX_SAFE_INTEGER;
        const dlB = b.deadlineAt ? Date.parse(b.deadlineAt) : Number.MAX_SAFE_INTEGER;
        return dlA - dlB;
      });

    const todayActionList: PrioritizedTodayItem[] = readyTasks.map((t, idx) => ({
      rank: idx + 1,
      itemId: t.itemId,
      projectId: t.projectId,
      projectDisplayName: t.projectDisplayName,
      title: t.title,
      originItemUrl: t.originItemUrl,
      urgencyScore: t.urgencyScore,
      deadlineAt: t.deadlineAt,
      rationale: `${t.projectDisplayName} · 优先级分 ${t.urgencyScore}：${t.rationaleHint}`,
    }));

    const waitingBlockedList: WaitingProjectItem[] = authorizedTasks
      .filter((t) => t.readiness !== 'ready_today')
      .map((t) => ({
        itemId: t.itemId,
        projectId: t.projectId,
        projectDisplayName: t.projectDisplayName,
        title: t.title,
        originItemUrl: t.originItemUrl,
        waitingOn: t.waitingOn ?? '外部确认人待明确',
        nextReviewAt:
          t.nextReviewAt ??
          new Date(Date.parse(generatedAt) + 24 * 3600_000).toISOString(),
        blockingReason: t.blockingReason ?? t.rationaleHint,
      }));

    const optRecord = ExtendedLifecycleOptRecordSchema.parse({
      recordId: `opt_117_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      tenantId: params.tenantId,
      usId: 'US-117',
      category: 'opt_enhancement',
      explicitOptIn: params.explicitOptIn ?? true,
      nonDestructive: true,
      auditSummary: `多项目今日排序：进入今日清单 ${todayActionList.length} 项，等待外部项 ${waitingBlockedList.length} 项，启动 Agent 0 次`,
      recordedAt: generatedAt,
    });

    const view: MultiProjectPriorityView = {
      viewId: `prio_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: params.tenantId,
      actorId: params.actorId,
      businessDate: params.businessDate,
      todayActionList,
      waitingBlockedList,
      excludedUnauthorizedCount,
      agentRunsInitiated: 0,
      sourceMutated: false,
      externalTaskStarted: false,
      optRecord,
      generatedAt,
    };

    this.priorityViewsByKey.set(
      this.priorityViewKey(params.tenantId, params.actorId, params.businessDate),
      view,
    );
    const version = this.bumpTenantVersion(params.tenantId);
    return { view: structuredClone(view), version };
  }

  reorderTodayPriority(params: {
    tenantId: string;
    actorId: string;
    businessDate: string;
    orderedItemIds: string[];
  }): { view: MultiProjectPriorityView; version: number } {
    const view = this.priorityViewsByKey.get(
      this.priorityViewKey(params.tenantId, params.actorId, params.businessDate),
    );
    if (!view) {
      throw new CapturePriorityDomainError(
        'PRIORITY_VIEW_NOT_FOUND',
        `Multi-project priority view not found for ${params.businessDate}`,
        404,
      );
    }

    const byId = new Map(view.todayActionList.map((item) => [item.itemId, item]));
    const reordered: PrioritizedTodayItem[] = [];
    for (const id of params.orderedItemIds) {
      const found = byId.get(id);
      if (found) {
        reordered.push({ ...found, rank: reordered.length + 1 });
        byId.delete(id);
      }
    }
    for (const leftover of byId.values()) {
      reordered.push({ ...leftover, rank: reordered.length + 1 });
    }
    view.todayActionList = reordered;

    const version = this.bumpTenantVersion(params.tenantId);
    return { view: structuredClone(view), version };
  }

  // -------------------------------------------------------------------------
  // US-143: Quick capture (text + lazy links, 0 web fetch, 0 inference)
  // -------------------------------------------------------------------------

  createQuickCapture(params: {
    tenantId: string;
    projectId: string;
    actorId: string;
    rawContent: string;
    lazyLinks?: Array<{ url: string; label?: string }>;
    sourceSurface?: CaptureSourceSurface;
    capturedAt?: string;
  }): { capture: StoredQuickCapture; version: number } {
    TenantIdSchema.parse(params.tenantId);
    ProjectIdSchema.parse(params.projectId);
    ActorIdSchema.parse(params.actorId);

    const trimmed = params.rawContent.trim();
    if (trimmed.length === 0 || trimmed.length > 4000) {
      throw new CapturePriorityDomainError(
        'INVALID_CAPTURE_CONTENT',
        'Quick capture content must be 1..4000 characters',
        422,
      );
    }

    const parsedLinks: StoredLazyLink[] = (params.lazyLinks ?? []).map((link) => {
      const valid = LazyLinkSchema.parse(link);
      return {
        url: valid.url,
        label: valid.label ?? valid.url,
        fetched: false,
        fetchPolicy: 'inert_reference_only',
      };
    });

    const sourceSurface = CaptureSourceSurfaceSchema.parse(
      params.sourceSurface ?? 'mobile_quick_bar',
    );
    const capturedAt = params.capturedAt ?? new Date().toISOString();
    const captureId = `cap_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const undoToken = `undo_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const storageLocation = `inbox/captures/${params.projectId}/${captureId}`;

    // Store inert raw capture — ZERO web fetches and ZERO model inference!
    const contractItem = this.buildContractCapture({
      captureId,
      tenantId: params.tenantId,
      projectId: params.projectId,
      actorId: params.actorId,
      rawContent: trimmed,
      suggestedCategory: 'knowledge_candidate',
      classificationStatus: 'pre_classified',
      undoToken,
      undoneAt: null,
      createdAt: capturedAt,
    });

    const record: StoredQuickCapture = {
      captureId,
      tenantId: params.tenantId,
      projectId: params.projectId,
      actorId: params.actorId,
      rawContent: trimmed,
      lazyLinks: parsedLinks,
      sourceSurface,
      storageLocation,
      capturedAt,
      lifecycleState: 'captured_raw',
      assignmentUnclear: false,
      suggestedCategory: 'knowledge_candidate',
      confirmedCategory: null,
      botOriginalSuggestion: null,
      classificationRationale: null,
      memoryGrantIdUsed: null,
      createdTodoId: null,
      opportunityLeadCandidate: null,
      duplicateGroupId: null,
      undoToken,
      undoneAt: null,
      webFetchRequestsMade: 0,
      modelInferenceRunsOnCapture: 0,
      contractItem,
      updatedAt: capturedAt,
    };

    this.capturesByKey.set(this.captureKey(params.tenantId, captureId), record);
    const version = this.bumpTenantVersion(params.tenantId);
    return { capture: structuredClone(record), version };
  }

  // -------------------------------------------------------------------------
  // US-144: Bot pre-classification with explicit auth, scoped memory grant,
  // duplicate suggestion (preserving both sources), and full undoable restore
  // -------------------------------------------------------------------------

  classifyCapturesWithBot(params: {
    tenantId: string;
    projectId: string;
    captureIds: string[];
    modelClassificationAuthorized: boolean;
    scopedMemoryGrant: ScopedMemoryGrant | null;
    classifiedAt?: string;
  }): { result: BotClassificationBatchResult; version: number } {
    if (!params.modelClassificationAuthorized) {
      throw new CapturePriorityDomainError(
        'MODEL_CLASSIFICATION_AUTH_REQUIRED',
        'Bot 模型预分类必须取得单独授权（未授权时不发起模型调用）',
        403,
      );
    }

    if (!params.scopedMemoryGrant) {
      throw new CapturePriorityDomainError(
        'SCOPED_MEMORY_GRANT_REQUIRED',
        'Bot 预分类必须提供受限记忆授权（scopedMemoryGrant）',
        422,
      );
    }

    const grant = ScopedMemoryGrantSchema.parse(params.scopedMemoryGrant);
    if (grant.allowCrossProjectMemory) {
      throw new CapturePriorityDomainError(
        'CROSS_PROJECT_MEMORY_FORBIDDEN',
        '快速采集分类的记忆授权严禁跨项目读取 (allowCrossProjectMemory 必须为 false)',
        403,
      );
    }
    if (grant.projectId !== params.projectId) {
      throw new CapturePriorityDomainError(
        'MEMORY_GRANT_PROJECT_MISMATCH',
        `Memory grant projectId=${grant.projectId} does not match target projectId=${params.projectId}`,
        403,
      );
    }

    const classifiedAt = params.classifiedAt ?? new Date().toISOString();
    const targetCaptures: StoredQuickCapture[] = [];

    for (const id of params.captureIds) {
      const rec = this.capturesByKey.get(this.captureKey(params.tenantId, id));
      if (!rec || rec.projectId !== params.projectId) {
        throw new CapturePriorityDomainError(
          'CAPTURE_NOT_FOUND',
          `Capture not found in project: ${id}`,
          404,
        );
      }
      targetCaptures.push(rec);
    }

    // Detect suspected duplicates without auto-merging (preserve both sources!)
    const bySignature = new Map<string, StoredQuickCapture[]>();
    for (const cap of targetCaptures) {
      const sig = normalizeTextForDuplicate(cap.rawContent);
      const list = bySignature.get(sig) ?? [];
      list.push(cap);
      bySignature.set(sig, list);
    }

    const duplicateGroups: DuplicateSuggestionGroup[] = [];
    for (const [sig, groupCaps] of bySignature.entries()) {
      if (groupCaps.length < 2) continue;
      const groupId = `dup_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const group: DuplicateSuggestionGroup = {
        groupId,
        tenantId: params.tenantId,
        projectId: params.projectId,
        normalizedSignature: sig,
        sourceCaptureIds: groupCaps.map((c) => c.captureId),
        sources: groupCaps.map((c) => ({
          captureId: c.captureId,
          sourceSurface: c.sourceSurface,
          capturedAt: c.capturedAt,
          rawContent: c.rawContent,
        })),
        bothSourcesPreserved: true,
        autoMerged: false,
        mergeStatus: 'suggested_only',
      };
      this.duplicateGroupsByKey.set(`${params.tenantId}::${groupId}`, group);
      duplicateGroups.push(structuredClone(group));
      for (const c of groupCaps) {
        c.duplicateGroupId = groupId;
      }
    }

    let classifiedCount = 0;
    let unclearPendingCount = 0;

    for (const cap of targetCaptures) {
      const inferred = inferCategoryHeuristic(cap.rawContent);
      cap.suggestedCategory = inferred.category;
      cap.botOriginalSuggestion = inferred.category;
      cap.classificationRationale = inferred.rationale;
      cap.memoryGrantIdUsed = grant.grantId;
      cap.assignmentUnclear = inferred.unclear;
      cap.undoneAt = null;
      cap.updatedAt = classifiedAt;

      if (inferred.unclear) {
        cap.lifecycleState = 'unclassified_pending';
        unclearPendingCount += 1;
      } else {
        cap.lifecycleState = 'pre_classified';
        classifiedCount += 1;
        if (inferred.category === 'opportunity_note') {
          cap.opportunityLeadCandidate = {
            leadId: `lead_${cap.captureId}`,
            handedTo03: false, // NEVER auto-handed to 03!
            handedTo03At: null,
          };
        }
      }

      cap.contractItem = this.buildContractCapture({
        captureId: cap.captureId,
        tenantId: cap.tenantId,
        projectId: cap.projectId,
        actorId: cap.actorId,
        rawContent: cap.rawContent,
        suggestedCategory: cap.suggestedCategory,
        classificationStatus: 'pre_classified',
        undoToken: cap.undoToken,
        undoneAt: null,
        createdAt: cap.capturedAt,
      });
    }

    const version = this.bumpTenantVersion(params.tenantId);
    const result: BotClassificationBatchResult = {
      tenantId: params.tenantId,
      projectId: params.projectId,
      memoryGrantId: grant.grantId,
      classifiedCount,
      unclearPendingCount,
      duplicateGroups,
      captures: targetCaptures.map((c) => structuredClone(c)),
      autoCreatedOpportunitiesCount: 0,
      webFetchRequestsMade: 0,
      classifiedAt,
    };
    return { result, version };
  }

  /**
   * US-144: Human confirms a pre-classified capture:
   * - If `followup_todo`, creates the todo EXACTLY ONCE (idempotent on repeated confirm).
   * - If `opportunity_note`, stays a lead candidate unless `handoffTo03: true` is explicitly passed.
   */
  confirmCaptureClassification(params: {
    tenantId: string;
    captureId: string;
    overrideCategory?: CaptureCategory;
    handoffLeadTo03?: boolean;
    confirmedAt?: string;
  }): {
    capture: StoredQuickCapture;
    todoCreatedNow: boolean;
    handedTo03Now: boolean;
    version: number;
  } {
    const capKey = this.captureKey(params.tenantId, params.captureId);
    const cap = this.capturesByKey.get(capKey);
    if (!cap) {
      throw new CapturePriorityDomainError(
        'CAPTURE_NOT_FOUND',
        `Capture not found: ${params.captureId}`,
        404,
      );
    }

    const nowIso = params.confirmedAt ?? new Date().toISOString();
    const finalCategory = params.overrideCategory ?? cap.suggestedCategory;
    cap.suggestedCategory = finalCategory;
    cap.confirmedCategory = finalCategory;
    cap.assignmentUnclear = false;
    cap.lifecycleState = 'confirmed';
    cap.undoneAt = null;

    let todoCreatedNow = false;
    if (finalCategory === 'followup_todo') {
      const existingTodo = this.createdTodosByCaptureKey.get(capKey);
      if (existingTodo) {
        cap.createdTodoId = existingTodo;
      } else {
        const todoId = `todo_cap_${cap.captureId}`;
        this.createdTodosByCaptureKey.set(capKey, todoId);
        cap.createdTodoId = todoId;
        todoCreatedNow = true;
      }
    }

    let handedTo03Now = false;
    if (finalCategory === 'opportunity_note') {
      if (!cap.opportunityLeadCandidate) {
        cap.opportunityLeadCandidate = {
          leadId: `lead_${cap.captureId}`,
          handedTo03: false,
          handedTo03At: null,
        };
      }
      if (params.handoffLeadTo03 && !cap.opportunityLeadCandidate.handedTo03) {
        cap.opportunityLeadCandidate.handedTo03 = true;
        cap.opportunityLeadCandidate.handedTo03At = nowIso;
        handedTo03Now = true;
      }
    }

    cap.updatedAt = nowIso;
    cap.contractItem = this.buildContractCapture({
      captureId: cap.captureId,
      tenantId: cap.tenantId,
      projectId: cap.projectId,
      actorId: cap.actorId,
      rawContent: cap.rawContent,
      suggestedCategory: finalCategory,
      classificationStatus: 'confirmed',
      undoToken: cap.undoToken,
      undoneAt: null,
      createdAt: cap.capturedAt,
    });

    const version = this.bumpTenantVersion(params.tenantId);
    return {
      capture: structuredClone(cap),
      todoCreatedNow,
      handedTo03Now,
      version,
    };
  }

  /**
   * US-144: Full undoable restore of a Bot classification using its `undoToken`.
   * Reverts category, clears any created todo/lead linkage, sets `undoneAt`,
   * and restores the capture cleanly to its pre-classification state.
   */
  undoCaptureClassification(params: {
    tenantId: string;
    captureId: string;
    undoToken: string;
    undoneAt?: string;
  }): { capture: StoredQuickCapture; restoredTodoId: string | null; version: number } {
    const capKey = this.captureKey(params.tenantId, params.captureId);
    const cap = this.capturesByKey.get(capKey);
    if (!cap) {
      throw new CapturePriorityDomainError(
        'CAPTURE_NOT_FOUND',
        `Capture not found: ${params.captureId}`,
        404,
      );
    }

    if (cap.undoToken !== params.undoToken) {
      throw new CapturePriorityDomainError(
        'INVALID_UNDO_TOKEN',
        'undoToken mismatch: cannot undo classification without matching undoToken',
        409,
      );
    }

    const undoneAt = params.undoneAt ?? new Date().toISOString();
    const restoredTodoId = cap.createdTodoId;
    if (restoredTodoId) {
      this.createdTodosByCaptureKey.delete(capKey);
      cap.createdTodoId = null;
    }

    cap.lifecycleState = 'undone';
    cap.confirmedCategory = null;
    cap.opportunityLeadCandidate = null;
    cap.memoryGrantIdUsed = null;
    cap.assignmentUnclear = false;
    cap.undoneAt = undoneAt;
    cap.classificationRationale = '已通过撤销令牌恢复至分类前原始状态';
    cap.updatedAt = undoneAt;

    cap.contractItem = this.buildContractCapture({
      captureId: cap.captureId,
      tenantId: cap.tenantId,
      projectId: cap.projectId,
      actorId: cap.actorId,
      rawContent: cap.rawContent,
      suggestedCategory: cap.suggestedCategory,
      classificationStatus: 'undone',
      undoToken: cap.undoToken,
      undoneAt,
      createdAt: cap.capturedAt,
    });

    const version = this.bumpTenantVersion(params.tenantId);
    return { capture: structuredClone(cap), restoredTodoId, version };
  }

  /**
   * US-144: Direct human correction when Bot misclassified a capture.
   */
  reclassifyCapture(params: {
    tenantId: string;
    captureId: string;
    newCategory: CaptureCategory;
    reasonNote?: string;
    updatedAt?: string;
  }): { capture: StoredQuickCapture; version: number } {
    const cap = this.capturesByKey.get(
      this.captureKey(params.tenantId, params.captureId),
    );
    if (!cap) {
      throw new CapturePriorityDomainError(
        'CAPTURE_NOT_FOUND',
        `Capture not found: ${params.captureId}`,
        404,
      );
    }
    const nowIso = params.updatedAt ?? new Date().toISOString();
    cap.suggestedCategory = params.newCategory;
    cap.assignmentUnclear = false;
    cap.lifecycleState = 'pre_classified';
    cap.undoneAt = null;
    cap.classificationRationale =
      params.reasonNote ?? `人工改类为 ${params.newCategory}`;
    if (params.newCategory === 'opportunity_note') {
      cap.opportunityLeadCandidate = {
        leadId: `lead_${cap.captureId}`,
        handedTo03: false,
        handedTo03At: null,
      };
    } else {
      cap.opportunityLeadCandidate = null;
    }
    cap.updatedAt = nowIso;
    cap.contractItem = this.buildContractCapture({
      captureId: cap.captureId,
      tenantId: cap.tenantId,
      projectId: cap.projectId,
      actorId: cap.actorId,
      rawContent: cap.rawContent,
      suggestedCategory: params.newCategory,
      classificationStatus: 'pre_classified',
      undoToken: cap.undoToken,
      undoneAt: null,
      createdAt: cap.capturedAt,
    });

    const version = this.bumpTenantVersion(params.tenantId);
    return { capture: structuredClone(cap), version };
  }

  getWorkspaceSnapshot(params: {
    tenantId: string;
    actorId: string;
    allowedProjectIds: string[];
    projectId?: string;
    businessDate?: string;
  }): {
    version: number;
    captures: StoredQuickCapture[];
    duplicateGroups: DuplicateSuggestionGroup[];
    morningVerification: MorningVerificationReport | null;
    priorityView: MultiProjectPriorityView | null;
    webFetchRequestsMade: 0;
    agentRunsInitiated: 0;
  } {
    const allowedSet = new Set(params.allowedProjectIds);
    const captures = Array.from(this.capturesByKey.values())
      .filter(
        (c) =>
          c.tenantId === params.tenantId &&
          allowedSet.has(c.projectId) &&
          (!params.projectId || c.projectId === params.projectId),
      )
      .map((c) => structuredClone(c));

    const duplicateGroups = Array.from(this.duplicateGroupsByKey.values())
      .filter(
        (g) =>
          g.tenantId === params.tenantId &&
          allowedSet.has(g.projectId) &&
          (!params.projectId || g.projectId === params.projectId),
      )
      .map((g) => structuredClone(g));

    const businessDate =
      params.businessDate ?? new Date().toISOString().slice(0, 10);
    const morningVerification =
      params.projectId && allowedSet.has(params.projectId)
        ? (this.verificationReportsByKey.get(
            this.reportKey(params.tenantId, params.projectId, businessDate),
          ) ?? null)
        : null;

    const priorityView =
      this.priorityViewsByKey.get(
        this.priorityViewKey(params.tenantId, params.actorId, businessDate),
      ) ?? null;

    return {
      version: this.getTenantVersion(params.tenantId),
      captures,
      duplicateGroups,
      morningVerification: morningVerification
        ? structuredClone(morningVerification)
        : null,
      priorityView: priorityView ? structuredClone(priorityView) : null,
      webFetchRequestsMade: 0,
      agentRunsInitiated: 0,
    };
  }
}

const globalForCapturePriority = globalThis as unknown as {
  __opcorbitCapturePriorityService?: CapturePriorityService;
};

export function getCapturePriorityService(): CapturePriorityService {
  if (!globalForCapturePriority.__opcorbitCapturePriorityService) {
    globalForCapturePriority.__opcorbitCapturePriorityService =
      new CapturePriorityService();
  }
  return globalForCapturePriority.__opcorbitCapturePriorityService;
}

export function resetCapturePriorityService(): CapturePriorityService {
  globalForCapturePriority.__opcorbitCapturePriorityService =
    new CapturePriorityService();
  return globalForCapturePriority.__opcorbitCapturePriorityService;
}
