import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Actor } from '@contracts/identity';
import type { ThreeFieldReleasePayload } from '@contracts/releases';
import {
  CampaignPlanSchema,
  CampaignPlanStatusSchema,
  type CampaignPlan,
} from '@contracts/specialized-w4';
import {
  evaluateSmeSeparationOfDuties,
  type ConfirmationStepRecord,
} from '@/policy/sme-sod';
import {
  constantTimeSha256Equals,
  constantWorkLookup,
  getReleaseStore,
  parseStrictUtcIsoTimestampMs,
  sha256Bytes,
  type ConstantWorkLookupResult,
  type ReleaseStore,
} from '@/domain/releases';
import { getArtifactVault, type ArtifactVaultService } from '@/artifacts';
import {
  getDeliverableStore,
  type DeliverableStore,
} from './onepager-service';

/**
 * Forbidden runtime keys indicating raw 03 opportunity records, sensitive attachments,
 * cross-role 03 conversation history, or external-send attempts (#11 / US-110).
 */
const FORBIDDEN_CAMPAIGN_INPUT_KEYS = [
  'rawOpportunity',
  'rawOpportunityRecord',
  'opportunityRecord',
  'sourceLedger',
  'rawEvidence',
  'evidenceExcerpts',
  'evidence',
  'quotes',
  'pricingTable',
  'sensitiveAttachments',
  'attachments',
  'rawFiles',
  'conversationHistory',
  'stage03History',
  'stage03ConversationHistory',
  'priorMessages',
  'chatHistory',
  'customerEmail',
  'customerPhone',
  'canaryMarker',
] as const;

const EXTERNAL_SEND_ATTEMPT_KEYS = [
  'externalSend',
  'shareExternally',
  'autoPublish',
  'publishExternally',
  'dispatchToCustomer',
] as const;

const PROHIBITED_CONTENT_PATTERNS: ReadonlyArray<{
  code: string;
  pattern: RegExp;
  reason: string;
}> = [
  {
    code: 'CANARY_MARKER_LEAK',
    pattern: /SYNTH_(?:ALPHA|BETA)_CANARY_[A-Z0-9]+/i,
    reason: 'Raw 03 synthetic canary marker detected in stage 04 campaign plan',
  },
  {
    code: 'EXTERNAL_LINK_FORBIDDEN',
    pattern: /https?:\/\/[^\s)]+/i,
    reason: 'External URLs / outbound links are forbidden in internal preview-only campaign plan',
  },
  {
    code: 'CUSTOMER_PII_FORBIDDEN',
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
    reason: 'Customer email/PII is forbidden inside stage 04 campaign plan',
  },
  {
    code: 'UNVERIFIED_CAPACITY_PROMISE',
    pattern:
      /(?:承诺|保证|实测达标).{0,12}(?:并发|吞吐|QPS|TPS)|(?:客户已收货|合同已签|已收到回款)/i,
    reason:
      'Prohibited unverified device/capacity/contract claim detected in campaign plan',
  },
];

export const CampaignRecommendationsSchema = z.object({
  objectives: z.array(z.string().min(1).max(300)).min(1).max(12),
  messagingAngles: z.array(z.string().min(1).max(300)).min(1).max(12),
  internalPreviewChannels: z.array(z.string().min(1).max(120)).min(1).max(10),
  milestones: z.array(z.string().min(1).max(300)).min(1).max(12),
  riskAndBoundaryNotes: z.array(z.string().min(1).max(300)).max(12).default([]),
});

export type CampaignRecommendations = z.infer<
  typeof CampaignRecommendationsSchema
>;

export interface LinkedOnePagerRef {
  draftId: string;
  releaseId: string;
  onePagerVersion: number;
  boundCampaignVersion: number;
  requiresOnePagerReReview: boolean;
  onePagerStatus:
    | 'draft_rendering'
    | 'draft_pending_review'
    | 'returned_for_revision'
    | 'approved_internal_only'
    | 'invalidated';
  invalidatedAt: string | null;
  invalidatedByCampaignVersion: number | null;
  invalidationReason: string | null;
}

export interface CampaignPlanVersionSnapshot {
  campaignVersion: number;
  status: CampaignPlan['status'];
  title: string;
  renderedSha256: string;
  revisionNote: string | null;
  revisedByActorId: string;
  linkedOnePagerIdsAtVersion: string[];
  invalidatedOnePagerIdsAtVersion: string[];
  capturedAt: string;
}

export interface CampaignPlanApprovalDecision {
  decisionId: string;
  campaignVersion: number;
  approvedRenderedSha256: string;
  reviewerActorId: string;
  approverActorId: string;
  sodMode: 'two_person' | 'single_person_self_review';
  selfReviewMarker: boolean;
  cannotSubstituteOnePagerSignoff: true;
  approvedAt: string;
}

export interface CampaignPlanReturnRecord {
  returnId: string;
  campaignVersion: number;
  returnedByActorId: string;
  reason: string;
  requiredChanges: string[];
  returnedAt: string;
}

export interface ManagedCampaignPlan {
  /**
   * Authoritative frozen Wave 4 contract record (`CampaignPlanSchema`).
   * `record.independentVersion` is the plan's OWN `campaignVersion`.
   */
  record: CampaignPlan;
  /**
   * Explicit alias for `record.independentVersion` (separate from `onePagerVersion`).
   */
  campaignVersion: number;
  /**
   * Source 03->04 release anchor (strictly 3 approved fields only; 03 history never inherited).
   */
  sourceReleaseId: string;
  threeFieldValueDigest: string;
  evidenceVersion: number;
  policyEpoch: number;
  /**
   * Known verified facts strictly from the 03->04 release, separated from recommendations (US-110).
   */
  knownApprovedFacts: ThreeFieldReleasePayload;
  /**
   * Independent marketing recommendations (strictly separated from known facts).
   */
  campaignRecommendations: CampaignRecommendations;
  /**
   * Linked 04 brand one-pagers with independent `onePagerVersion` tracking.
   */
  linkedOnePagers: LinkedOnePagerRef[];
  /**
   * Automatically set to `true` whenever a campaign plan revision invalidates linked one-pagers.
   */
  requiresOnePagerReReview: boolean;
  /**
   * All invalidated 04 one-pager draft IDs triggered by campaign plan revision.
   */
  invalidatedOnePagerIds: string[];
  /**
   * Deterministic internal preview markdown & SHA-256 digest.
   */
  previewMarkdown: string;
  renderedSha256: string;
  /**
   * Hard invariants enforced at type and runtime level.
   */
  previewOnly: true;
  externalDistributionForbidden: true;
  externalMessagesSent: 0;
  stage03HistoryInherited: false;
  cannotSubstituteOnePagerSignoff: true;
  visibleToOperator: boolean;
  sourceReleaseInvalidated: boolean;
  sourceInvalidationReason: string | null;
  approvalDecision: CampaignPlanApprovalDecision | null;
  returnHistory: CampaignPlanReturnRecord[];
  versionHistory: CampaignPlanVersionSnapshot[];
  createdAt: string;
  updatedAt: string;
}

export type CampaignPlanErrorCode =
  | 'EXTERNAL_SEND_FORBIDDEN'
  | 'STAGE04_CONTAMINATION_REJECTED'
  | 'STAGE03_HISTORY_INHERITANCE_FORBIDDEN'
  | 'FORGED_OR_INVALID_RELEASE'
  | 'DIGEST_MISMATCH'
  | 'STALE_POLICY_EPOCH'
  | 'STALE_EVIDENCE_VERSION'
  | 'SOURCE_UNREADABLE_FROZEN'
  | 'RESOURCE_NOT_FOUND'
  | 'PRECONDITION_VERSION_MISMATCH'
  | 'ONE_PAGER_NOT_FOUND_OR_UNAUTHORIZED'
  | 'ONE_PAGER_SCOPE_MISMATCH'
  | 'CAMPAIGN_PLAN_ARCHIVED_OR_INVALIDATED'
  | 'CAMPAIGN_PLAN_ALREADY_APPROVED'
  | 'ONE_PAGER_SIGNOFF_SUBSTITUTION_FORBIDDEN'
  | 'G06_SOD_VIOLATION'
  | 'INVALID_CAMPAIGN_INPUT';

export interface CreateCampaignPlanInput {
  actor: Actor;
  tenantId?: string;
  projectId: string;
  opportunityId: string;
  releaseId: string;
  threeFieldValueDigest: string;
  approvedFields: ThreeFieldReleasePayload;
  evidenceVersion: number;
  policyEpoch: number;
  title: string;
  recommendations: CampaignRecommendations;
  linkedOnePagerDraftIds?: string[];
  visibleToOperator?: boolean;
  requestedAt?: string;
  [extraKey: string]: unknown;
}

export type CreateCampaignPlanResult =
  | { ok: true; plan: ManagedCampaignPlan }
  | {
      ok: false;
      status: 403 | 404 | 409 | 422;
      code: CampaignPlanErrorCode;
      message: string;
      violatedRules?: string[];
    };

export interface LinkOnePagerToCampaignInput {
  actor: Actor;
  planId: string;
  ifMatchVersion: number;
  onePagerDraftId: string;
  linkedAt?: string;
}

export type LinkOnePagerToCampaignResult =
  | { ok: true; plan: ManagedCampaignPlan; linkedOnePager: LinkedOnePagerRef }
  | {
      ok: false;
      status: 403 | 404 | 409 | 412 | 422;
      code: CampaignPlanErrorCode;
      message: string;
    };

export interface ReviseCampaignPlanInput {
  actor: Actor;
  planId: string;
  ifMatchVersion: number;
  title?: string;
  recommendations: CampaignRecommendations;
  revisionNote: string;
  revisedAt?: string;
  [extraKey: string]: unknown;
}

export type ReviseCampaignPlanResult =
  | {
      ok: true;
      plan: ManagedCampaignPlan;
      previousCampaignVersion: number;
      newCampaignVersion: number;
      requiresOnePagerReReview: boolean;
      invalidatedOnePagerIds: string[];
      externalMessagesSent: 0;
    }
  | {
      ok: false;
      status: 403 | 404 | 409 | 412 | 422;
      code: CampaignPlanErrorCode;
      message: string;
      violatedRules?: string[];
    };

export interface ReturnCampaignPlanInput {
  actor: Actor;
  planId: string;
  ifMatchVersion: number;
  reason: string;
  requiredChanges: string[];
  returnedAt?: string;
}

export type ReturnCampaignPlanResult =
  | { ok: true; plan: ManagedCampaignPlan }
  | {
      ok: false;
      status: 403 | 404 | 409 | 412 | 422;
      code: CampaignPlanErrorCode;
      message: string;
    };

export interface ApproveCampaignPlanInput {
  actor: Actor;
  planId: string;
  ifMatchVersion: number;
  expectedRenderedSha256: string;
  /**
   * Explicitly rejects any attempt to reuse a brand one-pager approval decision
   * as campaign plan approval (US-110).
   */
  substituteOnePagerDecisionId?: string;
  smeSinglePersonModeEnabled?: boolean;
  requestSinglePersonSelfReview?: boolean;
  singlePersonModeOptInAt?: string | null;
  stage1Confirmation: ConfirmationStepRecord;
  stage2Confirmation: ConfirmationStepRecord;
  approvedAt?: string;
}

export type ApproveCampaignPlanResult =
  | { ok: true; plan: ManagedCampaignPlan }
  | {
      ok: false;
      status: 403 | 404 | 409 | 412 | 422;
      code: CampaignPlanErrorCode;
      message: string;
    };

export interface CampaignExternalSendBlockedResult {
  ok: false;
  status: 403;
  code: 'EXTERNAL_SEND_FORBIDDEN';
  message: string;
  previewOnly: true;
  externalDistributionForbidden: true;
  externalMessagesSent: 0;
}

function detectCampaignContamination(
  rawInput: Record<string, unknown>,
  textsToScan: string[],
): { code: CampaignPlanErrorCode; message: string; violatedRules: string[] } | null {
  for (const key of EXTERNAL_SEND_ATTEMPT_KEYS) {
    if (rawInput[key] === true) {
      return {
        code: 'EXTERNAL_SEND_FORBIDDEN',
        message:
          '禁止外发（仅内部预览）：04 独立营销方案严禁对外发送、自动发布或外部共享',
        violatedRules: [key],
      };
    }
  }

  const violatedKeys: string[] = [];
  let hasHistoryInheritance = false;

  for (const key of FORBIDDEN_CAMPAIGN_INPUT_KEYS) {
    const val = rawInput[key];
    if (val !== undefined && val !== null && val !== false) {
      if (Array.isArray(val) && val.length === 0) continue;
      violatedKeys.push(key);
      if (
        key === 'conversationHistory' ||
        key === 'stage03History' ||
        key === 'stage03ConversationHistory' ||
        key === 'priorMessages' ||
        key === 'chatHistory'
      ) {
        hasHistoryInheritance = true;
      }
    }
  }

  if (hasHistoryInheritance) {
    return {
      code: 'STAGE03_HISTORY_INHERITANCE_FORBIDDEN',
      message:
        'Stage 04 independent campaign plan MUST NEVER inherit 03 conversation history (#11 / US-110)',
      violatedRules: violatedKeys,
    };
  }

  if (violatedKeys.length > 0) {
    return {
      code: 'STAGE04_CONTAMINATION_REJECTED',
      message: `Stage 04 campaign plan strictly rejects raw 03 opportunity records or sensitive attachments: ${violatedKeys.join(', ')}`,
      violatedRules: violatedKeys,
    };
  }

  const combined = textsToScan.join('\n');
  const contentViolations: string[] = [];
  for (const rule of PROHIBITED_CONTENT_PATTERNS) {
    if (rule.pattern.test(combined)) {
      contentViolations.push(`${rule.code}: ${rule.reason}`);
    }
  }
  if (contentViolations.length > 0) {
    return {
      code: 'STAGE04_CONTAMINATION_REJECTED',
      message: `Campaign plan content hygiene guard rejected prohibited content: ${contentViolations[0]}`,
      violatedRules: contentViolations,
    };
  }

  return null;
}

function renderCampaignPreviewMarkdown(params: {
  title: string;
  campaignVersion: number;
  releaseId: string;
  threeFieldValueDigest: string;
  knownApprovedFacts: ThreeFieldReleasePayload;
  recommendations: CampaignRecommendations;
  linkedOnePagers: LinkedOnePagerRef[];
  revisionNote: string | null;
}): { markdown: string; renderedSha256: string } {
  const lines = [
    `# ${params.title}（内部预览方案 · campaignVersion v${params.campaignVersion}）`,
    '',
    '> 仅限内部预览与审阅 · 禁止外发（externalDistributionForbidden=true, externalMessagesSent=0）',
    '> 本营销方案独立于 04 品牌单页版本，单页签收不可替代本方案独立核准。',
    '',
    '## 一、已核实已知事实（严格源自 03→04 放行三字段）',
    `- 放行编号：\`${params.releaseId}\``,
    `- 三字段摘要（SHA-256）：\`${params.threeFieldValueDigest}\``,
    `- 服务名称：${params.knownApprovedFacts.serviceName}`,
    `- 交付范围边界：${params.knownApprovedFacts.deliverableScope}`,
    '- 必需输入清单：',
    ...params.knownApprovedFacts.requiredInputs.map((item) => `  - ${item}`),
    '',
    '## 二、独立营销方案建议（与已知事实分离，须独立审阅）',
    '### 2.1 目标设定',
    ...params.recommendations.objectives.map((item) => `- ${item}`),
    '### 2.2 核心传播角度',
    ...params.recommendations.messagingAngles.map((item) => `- ${item}`),
    '### 2.3 内部预演渠道（禁止自动外发）',
    ...params.recommendations.internalPreviewChannels.map((item) => `- ${item}`),
    '### 2.4 内部推进里程碑',
    ...params.recommendations.milestones.map((item) => `- ${item}`),
  ];

  if (params.recommendations.riskAndBoundaryNotes.length > 0) {
    lines.push(
      '### 2.5 风险与边界提示',
      ...params.recommendations.riskAndBoundaryNotes.map((item) => `- ${item}`),
    );
  }

  if (params.revisionNote) {
    lines.push('', `## 三、本次版本修订说明（v${params.campaignVersion}）`, params.revisionNote);
  }

  if (params.linkedOnePagers.length > 0) {
    lines.push(
      '',
      '## 四、关联 04 品牌单页状态',
      ...params.linkedOnePagers.map(
        (op) =>
          `- ${op.draftId} (onePagerVersion=v${op.onePagerVersion}, release=${op.releaseId}, requiresOnePagerReReview=${op.requiresOnePagerReReview}, status=${op.onePagerStatus})`,
      ),
    );
  }

  const markdown = lines.join('\n');
  const renderedSha256 = sha256Bytes(markdown);
  return { markdown, renderedSha256 };
}

function buildDummyCampaignPlan(): ManagedCampaignPlan {
  const digest = sha256Bytes('dummy-campaign-plan');
  const now = '2026-12-27T00:00:00.000Z';
  const record = CampaignPlanSchema.parse({
    planId: 'camp_dummy_placeholder',
    tenantId: 'tenant_dummy_000',
    projectId: 'proj_dummy_000',
    opportunityId: 'opp_dummy_000',
    independentVersion: 1,
    title: 'dummy',
    status: 'draft',
    linkedOnePagerReleaseIds: [],
    revisionTriggeredInvalidation: false,
    invalidatedOnePagerIds: [],
    externalDistributionForbidden: true,
    ownerActorId: 'actor_dummy',
    updatedAt: now,
  });

  return {
    record,
    campaignVersion: 1,
    sourceReleaseId: 'rel_dummy_placeholder',
    threeFieldValueDigest: digest,
    evidenceVersion: 1,
    policyEpoch: 1,
    knownApprovedFacts: {
      serviceName: 'dummy',
      requiredInputs: ['dummy'],
      deliverableScope: 'dummy',
    },
    campaignRecommendations: {
      objectives: ['dummy'],
      messagingAngles: ['dummy'],
      internalPreviewChannels: ['internal_preview'],
      milestones: ['m1'],
      riskAndBoundaryNotes: [],
    },
    linkedOnePagers: [],
    requiresOnePagerReReview: false,
    invalidatedOnePagerIds: [],
    previewMarkdown: 'dummy',
    renderedSha256: digest,
    previewOnly: true,
    externalDistributionForbidden: true,
    externalMessagesSent: 0,
    stage03HistoryInherited: false,
    cannotSubstituteOnePagerSignoff: true,
    visibleToOperator: false,
    sourceReleaseInvalidated: false,
    sourceInvalidationReason: null,
    approvalDecision: null,
    returnHistory: [],
    versionHistory: [],
    createdAt: now,
    updatedAt: now,
  };
}

export class CampaignPlanStore {
  private readonly releaseStore: ReleaseStore;
  private readonly deliverableStore: DeliverableStore;
  private readonly vault: ArtifactVaultService;
  readonly plans = new Map<string, ManagedCampaignPlan>();
  private readonly dummyPlan = buildDummyCampaignPlan();

  constructor(
    releaseStore: ReleaseStore = getReleaseStore(),
    deliverableStore: DeliverableStore = getDeliverableStore(),
    vault: ArtifactVaultService = getArtifactVault(),
  ) {
    this.releaseStore = releaseStore;
    this.deliverableStore = deliverableStore;
    this.vault = vault;

    // Cascade invalidation if the backing 03 opportunity or release is invalidated/revoked
    this.releaseStore.registerCascadeListener({
      invalidateByOpportunity: (opportunityId, reason, invalidatedAt) => {
        this.invalidatePlansByOpportunity(opportunityId, reason, invalidatedAt);
        return { invalidatedDraftIds: [], invalidatedArtifactIds: [] };
      },
      invalidateByRelease: (releaseId, reason, invalidatedAt) => {
        this.invalidatePlansByRelease(releaseId, reason, invalidatedAt);
        return { invalidatedDraftIds: [], invalidatedArtifactIds: [] };
      },
    });
  }

  canActorAccessPlan(actor: Actor, plan: ManagedCampaignPlan): boolean {
    if (!actor.active) return false;
    if (actor.tenantId !== plan.record.tenantId) return false;
    if (!actor.allowedProjectIds.includes(plan.record.projectId)) return false;
    if (!plan.visibleToOperator && actor.role !== 'sme_owner') return false;
    return true;
  }

  listAuthorizedPlans(actor: Actor): ManagedCampaignPlan[] {
    const out: ManagedCampaignPlan[] = [];
    for (const plan of this.plans.values()) {
      if (this.canActorAccessPlan(actor, plan)) {
        out.push(structuredClone(plan));
      }
    }
    return out.sort((a, b) => a.record.planId.localeCompare(b.record.planId));
  }

  /**
   * G05 Constant-Work Lookup: returns byte-identical uniform 404 for unauthorized
   * and nonexistent campaign plan IDs.
   */
  lookupPlanConstantWork(
    actor: Actor,
    planId: string,
    requestId: string,
  ): ConstantWorkLookupResult<ManagedCampaignPlan> {
    const result = constantWorkLookup<ManagedCampaignPlan>({
      targetId: planId,
      requestId,
      entries: this.plans.entries(),
      fallbackRecord: this.dummyPlan,
      isAuthorized: (candidate) => this.canActorAccessPlan(actor, candidate),
    });
    if (result.foundAndAuthorized) {
      return {
        ...result,
        value: structuredClone(result.value),
      };
    }
    return result;
  }

  /**
   * US-110 (G1): Create an independent 04 marketing campaign plan from the 3 approved
   * release fields with its OWN `campaignVersion` (starting at v1), separate from
   * any linked 04 brand one-pager's `onePagerVersion`.
   */
  createCampaignPlan(input: CreateCampaignPlanInput): CreateCampaignPlanResult {
    const { actor, visibleToOperator, ...rawPayload } = input;
    const tenantId = input.tenantId ?? actor.tenantId;

    if (
      !actor.active ||
      actor.tenantId !== tenantId ||
      !actor.allowedProjectIds.includes(input.projectId)
    ) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    const parsedRecs = CampaignRecommendationsSchema.safeParse(
      input.recommendations,
    );
    if (!parsedRecs.success) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_CAMPAIGN_INPUT',
        message:
          parsedRecs.error.issues[0]?.message ??
          'Campaign plan recommendations are invalid',
      };
    }

    if (!input.title || input.title.trim().length === 0 || input.title.length > 240) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_CAMPAIGN_INPUT',
        message: 'Campaign plan title must be 1..240 characters',
      };
    }

    const textsToScan = [
      input.title,
      input.approvedFields?.serviceName ?? '',
      input.approvedFields?.deliverableScope ?? '',
      ...(input.approvedFields?.requiredInputs ?? []),
      ...parsedRecs.data.objectives,
      ...parsedRecs.data.messagingAngles,
      ...parsedRecs.data.internalPreviewChannels,
      ...parsedRecs.data.milestones,
      ...parsedRecs.data.riskAndBoundaryNotes,
    ];

    const contamination = detectCampaignContamination(rawPayload, textsToScan);
    if (contamination) {
      return {
        ok: false,
        status: 403,
        code: contamination.code,
        message: contamination.message,
        violatedRules: contamination.violatedRules,
      };
    }

    const now = input.requestedAt ?? new Date().toISOString();
    const verify = this.releaseStore.verifyReleaseForStage04({
      tenantId,
      projectId: input.projectId,
      opportunityId: input.opportunityId,
      releaseId: input.releaseId,
      threeFieldValueDigest: input.threeFieldValueDigest,
      approvedFields: input.approvedFields,
      policyEpoch: input.policyEpoch,
      evidenceVersion: input.evidenceVersion,
      now,
    });

    if (!verify.valid) {
      const statusMap: Record<typeof verify.code, 403 | 409 | 422> = {
        FORGED_OR_UNKNOWN_RELEASE: 403,
        INVALID_ISSUER_OR_BOUNDARY: 403,
        SCOPE_MISMATCH: 403,
        DIGEST_MISMATCH: 409,
        RELEASE_NOT_ACTIVE: 409,
        RELEASE_EXPIRED: 409,
        INVALID_TIMESTAMP: 422,
        STALE_POLICY_EPOCH: 409,
        STALE_EVIDENCE_VERSION: 409,
        SOURCE_UNREADABLE_FROZEN: 409,
      };
      const codeMap: Record<typeof verify.code, CampaignPlanErrorCode> = {
        FORGED_OR_UNKNOWN_RELEASE: 'FORGED_OR_INVALID_RELEASE',
        INVALID_ISSUER_OR_BOUNDARY: 'FORGED_OR_INVALID_RELEASE',
        SCOPE_MISMATCH: 'FORGED_OR_INVALID_RELEASE',
        DIGEST_MISMATCH: 'DIGEST_MISMATCH',
        RELEASE_NOT_ACTIVE: 'FORGED_OR_INVALID_RELEASE',
        RELEASE_EXPIRED: 'FORGED_OR_INVALID_RELEASE',
        INVALID_TIMESTAMP: 'INVALID_CAMPAIGN_INPUT',
        STALE_POLICY_EPOCH: 'STALE_POLICY_EPOCH',
        STALE_EVIDENCE_VERSION: 'STALE_EVIDENCE_VERSION',
        SOURCE_UNREADABLE_FROZEN: 'SOURCE_UNREADABLE_FROZEN',
      };
      return {
        ok: false,
        status: statusMap[verify.code],
        code: codeMap[verify.code],
        message: verify.message,
      };
    }

    // Validate & bind optional linked 04 brand one-pagers
    const linkedOnePagers: LinkedOnePagerRef[] = [];
    const seenDraftIds = new Set<string>();
    for (const draftId of input.linkedOnePagerDraftIds ?? []) {
      if (seenDraftIds.has(draftId)) continue;
      seenDraftIds.add(draftId);

      const draft = this.deliverableStore.drafts.get(draftId);
      if (!draft || !this.deliverableStore.canActorAccessDraft(actor, draft)) {
        return {
          ok: false,
          status: 404,
          code: 'ONE_PAGER_NOT_FOUND_OR_UNAUTHORIZED',
          message: `Linked one-pager ${draftId} not found or unauthorized`,
        };
      }
      if (
        draft.record.tenantId !== tenantId ||
        draft.record.projectId !== input.projectId ||
        draft.record.opportunityId !== input.opportunityId
      ) {
        return {
          ok: false,
          status: 403,
          code: 'ONE_PAGER_SCOPE_MISMATCH',
          message: `Linked one-pager ${draftId} belongs to a different tenant/project/opportunity scope`,
        };
      }

      linkedOnePagers.push({
        draftId: draft.record.draftId,
        releaseId: draft.record.releaseId,
        onePagerVersion: draft.record.version,
        boundCampaignVersion: 1,
        requiresOnePagerReReview: draft.record.status === 'invalidated',
        onePagerStatus: draft.record.status,
        invalidatedAt: null,
        invalidatedByCampaignVersion: null,
        invalidationReason: null,
      });
    }

    const planId = `camp_${input.opportunityId.replace(/^opp_/, '')}_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const knownApprovedFacts = structuredClone(verify.release.record.fields);
    const rendered = renderCampaignPreviewMarkdown({
      title: input.title.trim(),
      campaignVersion: 1,
      releaseId: verify.release.record.releaseId,
      threeFieldValueDigest: verify.release.record.threeFieldValueDigest,
      knownApprovedFacts,
      recommendations: parsedRecs.data,
      linkedOnePagers,
      revisionNote: null,
    });

    const linkedReleaseIds = Array.from(
      new Set(linkedOnePagers.map((item) => item.releaseId)),
    ).sort();

    const record = CampaignPlanSchema.parse({
      planId,
      tenantId,
      projectId: input.projectId,
      opportunityId: input.opportunityId,
      independentVersion: 1,
      title: input.title.trim(),
      status: 'draft',
      linkedOnePagerReleaseIds: linkedReleaseIds,
      revisionTriggeredInvalidation: false,
      invalidatedOnePagerIds: [],
      externalDistributionForbidden: true,
      ownerActorId: actor.actorId,
      updatedAt: now,
    });

    const snapshot: CampaignPlanVersionSnapshot = {
      campaignVersion: 1,
      status: 'draft',
      title: record.title,
      renderedSha256: rendered.renderedSha256,
      revisionNote: null,
      revisedByActorId: actor.actorId,
      linkedOnePagerIdsAtVersion: linkedOnePagers.map((o) => o.draftId),
      invalidatedOnePagerIdsAtVersion: [],
      capturedAt: now,
    };

    const managed: ManagedCampaignPlan = {
      record,
      campaignVersion: 1,
      sourceReleaseId: verify.release.record.releaseId,
      threeFieldValueDigest: verify.release.record.threeFieldValueDigest,
      evidenceVersion: verify.release.record.evidenceVersion,
      policyEpoch: verify.release.record.policyEpoch,
      knownApprovedFacts,
      campaignRecommendations: structuredClone(parsedRecs.data),
      linkedOnePagers,
      requiresOnePagerReReview: false,
      invalidatedOnePagerIds: [],
      previewMarkdown: rendered.markdown,
      renderedSha256: rendered.renderedSha256,
      previewOnly: true,
      externalDistributionForbidden: true,
      externalMessagesSent: 0,
      stage03HistoryInherited: false,
      cannotSubstituteOnePagerSignoff: true,
      visibleToOperator:
        visibleToOperator ?? verify.release.visibleToOperator,
      sourceReleaseInvalidated: false,
      sourceInvalidationReason: null,
      approvalDecision: null,
      returnHistory: [],
      versionHistory: [snapshot],
      createdAt: now,
      updatedAt: now,
    };

    this.plans.set(planId, managed);

    return {
      ok: true,
      plan: structuredClone(managed),
    };
  }

  /**
   * Links a 04 brand one-pager draft to this independent campaign plan while
   * keeping `onePagerVersion` and `campaignVersion` strictly decoupled.
   */
  linkOnePager(
    input: LinkOnePagerToCampaignInput,
  ): LinkOnePagerToCampaignResult {
    const plan = this.plans.get(input.planId);
    if (!plan || !this.canActorAccessPlan(input.actor, plan)) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    if (plan.record.status === 'archived' || plan.sourceReleaseInvalidated) {
      return {
        ok: false,
        status: 409,
        code: 'CAMPAIGN_PLAN_ARCHIVED_OR_INVALIDATED',
        message: 'Campaign plan is archived or its 03->04 release was invalidated',
      };
    }

    if (input.ifMatchVersion !== plan.campaignVersion) {
      return {
        ok: false,
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match campaignVersion mismatch: expected v${plan.campaignVersion}`,
      };
    }

    const draft = this.deliverableStore.drafts.get(input.onePagerDraftId);
    if (!draft || !this.deliverableStore.canActorAccessDraft(input.actor, draft)) {
      return {
        ok: false,
        status: 404,
        code: 'ONE_PAGER_NOT_FOUND_OR_UNAUTHORIZED',
        message: 'Linked one-pager not found or unauthorized',
      };
    }

    if (
      draft.record.tenantId !== plan.record.tenantId ||
      draft.record.projectId !== plan.record.projectId ||
      draft.record.opportunityId !== plan.record.opportunityId
    ) {
      return {
        ok: false,
        status: 403,
        code: 'ONE_PAGER_SCOPE_MISMATCH',
        message: 'Linked one-pager scope does not match campaign plan scope',
      };
    }

    const now = input.linkedAt ?? new Date().toISOString();
    if (parseStrictUtcIsoTimestampMs(now) === null) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_CAMPAIGN_INPUT',
        message:
          'Invalid linkedAt timestamp: expected strict UTC ISO-8601 datetime ending with Z',
      };
    }

    const existingIdx = plan.linkedOnePagers.findIndex(
      (item) => item.draftId === draft.record.draftId,
    );

    const ref: LinkedOnePagerRef = {
      draftId: draft.record.draftId,
      releaseId: draft.record.releaseId,
      onePagerVersion: draft.record.version,
      boundCampaignVersion: plan.campaignVersion,
      requiresOnePagerReReview: draft.record.status === 'invalidated',
      onePagerStatus: draft.record.status,
      invalidatedAt: null,
      invalidatedByCampaignVersion: null,
      invalidationReason: null,
    };

    if (existingIdx >= 0) {
      plan.linkedOnePagers[existingIdx] = ref;
    } else {
      plan.linkedOnePagers.push(ref);
    }

    const linkedReleaseIds = Array.from(
      new Set(plan.linkedOnePagers.map((item) => item.releaseId)),
    ).sort();

    plan.record = CampaignPlanSchema.parse({
      ...plan.record,
      linkedOnePagerReleaseIds: linkedReleaseIds,
      updatedAt: now,
    });
    plan.updatedAt = now;

    const rendered = renderCampaignPreviewMarkdown({
      title: plan.record.title,
      campaignVersion: plan.campaignVersion,
      releaseId: plan.sourceReleaseId,
      threeFieldValueDigest: plan.threeFieldValueDigest,
      knownApprovedFacts: plan.knownApprovedFacts,
      recommendations: plan.campaignRecommendations,
      linkedOnePagers: plan.linkedOnePagers,
      revisionNote:
        plan.versionHistory[plan.versionHistory.length - 1]?.revisionNote ??
        null,
    });
    plan.previewMarkdown = rendered.markdown;
    plan.renderedSha256 = rendered.renderedSha256;

    return {
      ok: true,
      plan: structuredClone(plan),
      linkedOnePager: structuredClone(ref),
    };
  }

  /**
   * US-110 (G1): Revise an independent marketing campaign plan:
   * - Bumps its OWN `campaignVersion` (`independentVersion += 1`) without mutating
   *   linked one-pagers' `onePagerVersion`.
   * - AUTOMATICALLY invalidates ALL linked 04 brand one-pagers in `DeliverableStore`
   *   and `ArtifactVaultService`, setting `requiresOnePagerReReview: true`,
   *   `revisionTriggeredInvalidation: true`, and recording `invalidatedOnePagerIds`.
   * - Remains strictly internal preview-only (`externalDistributionForbidden: true`, `0` external sends).
   */
  reviseCampaignPlan(input: ReviseCampaignPlanInput): ReviseCampaignPlanResult {
    const {
      actor,
      planId,
      ifMatchVersion,
      title,
      recommendations,
      revisionNote,
      revisedAt,
      ...restExtras
    } = input;

    const plan = this.plans.get(planId);
    if (!plan || !this.canActorAccessPlan(actor, plan)) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    if (plan.record.status === 'archived' || plan.sourceReleaseInvalidated) {
      return {
        ok: false,
        status: 409,
        code: 'CAMPAIGN_PLAN_ARCHIVED_OR_INVALIDATED',
        message:
          'Campaign plan is archived or its 03->04 source release has been invalidated',
      };
    }

    if (ifMatchVersion !== plan.campaignVersion) {
      return {
        ok: false,
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match campaignVersion mismatch: expected v${plan.campaignVersion}`,
      };
    }

    const parsedRecs = CampaignRecommendationsSchema.safeParse(recommendations);
    if (!parsedRecs.success) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_CAMPAIGN_INPUT',
        message:
          parsedRecs.error.issues[0]?.message ??
          'Revised recommendations are invalid',
      };
    }

    const trimmedNote = revisionNote.trim();
    if (trimmedNote.length === 0 || trimmedNote.length > 500) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_CAMPAIGN_INPUT',
        message: 'revisionNote must be 1..500 characters',
      };
    }

    const nextTitle = (title ?? plan.record.title).trim();
    if (nextTitle.length === 0 || nextTitle.length > 240) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_CAMPAIGN_INPUT',
        message: 'Campaign plan title must be 1..240 characters',
      };
    }

    const contamination = detectCampaignContamination(restExtras, [
      nextTitle,
      trimmedNote,
      ...parsedRecs.data.objectives,
      ...parsedRecs.data.messagingAngles,
      ...parsedRecs.data.internalPreviewChannels,
      ...parsedRecs.data.milestones,
      ...parsedRecs.data.riskAndBoundaryNotes,
    ]);
    if (contamination) {
      return {
        ok: false,
        status: 403,
        code: contamination.code,
        message: contamination.message,
        violatedRules: contamination.violatedRules,
      };
    }

    // Re-verify backing 03->04 release before accepting revision (fail closed)
    const now = revisedAt ?? new Date().toISOString();
    const verify = this.releaseStore.verifyReleaseForStage04({
      tenantId: plan.record.tenantId,
      projectId: plan.record.projectId,
      opportunityId: plan.record.opportunityId,
      releaseId: plan.sourceReleaseId,
      threeFieldValueDigest: plan.threeFieldValueDigest,
      approvedFields: plan.knownApprovedFacts,
      policyEpoch: plan.policyEpoch,
      evidenceVersion: plan.evidenceVersion,
      now,
    });

    if (!verify.valid) {
      return {
        ok: false,
        status: verify.code === 'INVALID_TIMESTAMP' ? 422 : 409,
        code:
          verify.code === 'INVALID_TIMESTAMP'
            ? 'INVALID_CAMPAIGN_INPUT'
            : verify.code === 'SOURCE_UNREADABLE_FROZEN'
              ? 'SOURCE_UNREADABLE_FROZEN'
              : verify.code === 'STALE_POLICY_EPOCH'
                ? 'STALE_POLICY_EPOCH'
                : verify.code === 'STALE_EVIDENCE_VERSION'
                  ? 'STALE_EVIDENCE_VERSION'
                  : 'FORGED_OR_INVALID_RELEASE',
        message: verify.message,
      };
    }

    const previousCampaignVersion = plan.campaignVersion;
    const newCampaignVersion = previousCampaignVersion + 1;
    const invalidationReason = `营销方案 ${plan.record.planId} 修订至 campaignVersion v${newCampaignVersion}（${trimmedNote}），关联品牌单页须重新审阅核准`;

    // AUTOMATICALLY invalidate ALL linked 04 brand one-pagers
    const invalidatedIdSet = new Set<string>();
    for (const linked of plan.linkedOnePagers) {
      const draft = this.deliverableStore.drafts.get(linked.draftId);
      if (draft) {
        draft.record.status = 'invalidated';
        draft.record.returnReason = invalidationReason;
        draft.record.updatedAt = now;
        draft.approvalDecision = null;
        if (draft.record.artifactId) {
          this.vault.updateArtifactApprovalStatus({
            artifactId: draft.record.artifactId,
            approvalStatus: 'invalidated',
          });
        }
      }
      linked.requiresOnePagerReReview = true;
      linked.onePagerStatus = 'invalidated';
      linked.invalidatedAt = now;
      linked.invalidatedByCampaignVersion = newCampaignVersion;
      linked.invalidationReason = invalidationReason;
      invalidatedIdSet.add(linked.draftId);
    }

    // Also cascade to any other drafts in DeliverableStore under linkedOnePagerReleaseIds
    for (const releaseId of plan.record.linkedOnePagerReleaseIds) {
      for (const draft of this.deliverableStore.drafts.values()) {
        if (
          draft.record.releaseId === releaseId &&
          draft.record.opportunityId === plan.record.opportunityId &&
          !invalidatedIdSet.has(draft.record.draftId)
        ) {
          draft.record.status = 'invalidated';
          draft.record.returnReason = invalidationReason;
          draft.record.updatedAt = now;
          draft.approvalDecision = null;
          if (draft.record.artifactId) {
            this.vault.updateArtifactApprovalStatus({
              artifactId: draft.record.artifactId,
              approvalStatus: 'invalidated',
            });
          }
          invalidatedIdSet.add(draft.record.draftId);
          plan.linkedOnePagers.push({
            draftId: draft.record.draftId,
            releaseId: draft.record.releaseId,
            onePagerVersion: draft.record.version,
            boundCampaignVersion: previousCampaignVersion,
            requiresOnePagerReReview: true,
            onePagerStatus: 'invalidated',
            invalidatedAt: now,
            invalidatedByCampaignVersion: newCampaignVersion,
            invalidationReason,
          });
        }
      }
    }

    const invalidatedOnePagerIds = Array.from(invalidatedIdSet).sort();
    const hasLinkedOnePagers =
      plan.linkedOnePagers.length > 0 ||
      plan.record.linkedOnePagerReleaseIds.length > 0;
    const requiresOnePagerReReview = invalidatedOnePagerIds.length > 0;

    // If linkedOnePagerReleaseIds had entries with no active drafts in store, preserve release IDs in invalidated list to satisfy CampaignPlanSchema invariant
    const contractInvalidatedIds =
      invalidatedOnePagerIds.length > 0
        ? invalidatedOnePagerIds
        : hasLinkedOnePagers
          ? [...plan.record.linkedOnePagerReleaseIds]
          : [];

    const rendered = renderCampaignPreviewMarkdown({
      title: nextTitle,
      campaignVersion: newCampaignVersion,
      releaseId: plan.sourceReleaseId,
      threeFieldValueDigest: plan.threeFieldValueDigest,
      knownApprovedFacts: plan.knownApprovedFacts,
      recommendations: parsedRecs.data,
      linkedOnePagers: plan.linkedOnePagers,
      revisionNote: trimmedNote,
    });

    const linkedReleaseIds = Array.from(
      new Set([
        ...plan.record.linkedOnePagerReleaseIds,
        ...plan.linkedOnePagers.map((item) => item.releaseId),
      ]),
    ).sort();

    const updatedRecord = CampaignPlanSchema.parse({
      ...plan.record,
      independentVersion: newCampaignVersion,
      title: nextTitle,
      status: 'revised',
      linkedOnePagerReleaseIds: linkedReleaseIds,
      revisionTriggeredInvalidation: hasLinkedOnePagers,
      invalidatedOnePagerIds: contractInvalidatedIds,
      externalDistributionForbidden: true,
      updatedAt: now,
    });

    plan.record = updatedRecord;
    plan.campaignVersion = newCampaignVersion;
    plan.campaignRecommendations = structuredClone(parsedRecs.data);
    plan.requiresOnePagerReReview = requiresOnePagerReReview || hasLinkedOnePagers;
    plan.invalidatedOnePagerIds = contractInvalidatedIds;
    plan.previewMarkdown = rendered.markdown;
    plan.renderedSha256 = rendered.renderedSha256;
    plan.approvalDecision = null; // Previous campaign version approval does not carry over
    plan.updatedAt = now;
    plan.versionHistory.push({
      campaignVersion: newCampaignVersion,
      status: 'revised',
      title: nextTitle,
      renderedSha256: rendered.renderedSha256,
      revisionNote: trimmedNote,
      revisedByActorId: actor.actorId,
      linkedOnePagerIdsAtVersion: plan.linkedOnePagers.map((o) => o.draftId),
      invalidatedOnePagerIdsAtVersion: contractInvalidatedIds,
      capturedAt: now,
    });

    return {
      ok: true,
      plan: structuredClone(plan),
      previousCampaignVersion,
      newCampaignVersion,
      requiresOnePagerReReview: plan.requiresOnePagerReReview,
      invalidatedOnePagerIds: [...contractInvalidatedIds],
      externalMessagesSent: 0,
    };
  }

  /**
   * Version-bound return for revision (US-110: "退回与核准按版本留痕").
   */
  returnCampaignPlanForRevision(
    input: ReturnCampaignPlanInput,
  ): ReturnCampaignPlanResult {
    const plan = this.plans.get(input.planId);
    if (!plan || !this.canActorAccessPlan(input.actor, plan)) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    if (plan.record.status === 'archived' || plan.sourceReleaseInvalidated) {
      return {
        ok: false,
        status: 409,
        code: 'CAMPAIGN_PLAN_ARCHIVED_OR_INVALIDATED',
        message: 'Campaign plan is archived or invalidated',
      };
    }

    if (input.ifMatchVersion !== plan.campaignVersion) {
      return {
        ok: false,
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match campaignVersion mismatch: expected v${plan.campaignVersion}`,
      };
    }

    const trimmedReason = input.reason.trim();
    if (trimmedReason.length === 0 || input.requiredChanges.length === 0) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_CAMPAIGN_INPUT',
        message: 'Return reason and at least one required change are mandatory',
      };
    }

    const now = input.returnedAt ?? new Date().toISOString();
    if (parseStrictUtcIsoTimestampMs(now) === null) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_CAMPAIGN_INPUT',
        message:
          'Invalid returnedAt timestamp: expected strict UTC ISO-8601 datetime ending with Z',
      };
    }

    plan.returnHistory.push({
      returnId: `ret_camp_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      campaignVersion: plan.campaignVersion,
      returnedByActorId: input.actor.actorId,
      reason: trimmedReason,
      requiredChanges: [...input.requiredChanges],
      returnedAt: now,
    });
    plan.approvalDecision = null;
    plan.record = CampaignPlanSchema.parse({
      ...plan.record,
      status: 'draft',
      updatedAt: now,
    });
    plan.updatedAt = now;

    return {
      ok: true,
      plan: structuredClone(plan),
    };
  }

  /**
   * Independent human sign-off for a specific campaignVersion (internal preview-only).
   * - Cannot be substituted by a 04 brand one-pager approval decision (US-110).
   * - Re-verifies 03->04 release license + G06 SME SoD + exact campaignVersion & SHA-256 digest.
   * - Strictly preserves externalDistributionForbidden=true (zero external sends).
   */
  approveCampaignPlanInternal(
    input: ApproveCampaignPlanInput,
  ): ApproveCampaignPlanResult {
    if (input.substituteOnePagerDecisionId) {
      return {
        ok: false,
        status: 403,
        code: 'ONE_PAGER_SIGNOFF_SUBSTITUTION_FORBIDDEN',
        message:
          '禁止以 04 品牌单页签收代替独立营销方案核准（US-110），必须对当前 campaignVersion 执行独立审阅核准',
      };
    }

    const plan = this.plans.get(input.planId);
    if (!plan || !this.canActorAccessPlan(input.actor, plan)) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    if (plan.record.status === 'archived' || plan.sourceReleaseInvalidated) {
      return {
        ok: false,
        status: 409,
        code: 'CAMPAIGN_PLAN_ARCHIVED_OR_INVALIDATED',
        message: 'Campaign plan is archived or invalidated and cannot be approved',
      };
    }

    if (
      plan.record.status === 'active' &&
      plan.approvalDecision?.campaignVersion === plan.campaignVersion
    ) {
      return {
        ok: false,
        status: 409,
        code: 'CAMPAIGN_PLAN_ALREADY_APPROVED',
        message: `Campaign plan campaignVersion v${plan.campaignVersion} is already internally approved`,
      };
    }

    if (input.ifMatchVersion !== plan.campaignVersion) {
      return {
        ok: false,
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match campaignVersion mismatch: expected v${plan.campaignVersion}`,
      };
    }

    if (
      !constantTimeSha256Equals(
        input.expectedRenderedSha256,
        plan.renderedSha256,
      )
    ) {
      return {
        ok: false,
        status: 412,
        code: 'DIGEST_MISMATCH',
        message:
          'Campaign plan rendered SHA-256 digest mismatch; stale approval decision cannot be reused',
      };
    }

    const managedRel = this.releaseStore.releases.get(plan.sourceReleaseId);
    if (!managedRel) {
      return {
        ok: false,
        status: 409,
        code: 'FORGED_OR_INVALID_RELEASE',
        message: 'Backing 03->04 release missing; cannot approve campaign plan',
      };
    }

    const now = input.approvedAt ?? new Date().toISOString();
    const verify = this.releaseStore.verifyReleaseForStage04({
      tenantId: plan.record.tenantId,
      projectId: plan.record.projectId,
      opportunityId: plan.record.opportunityId,
      releaseId: plan.sourceReleaseId,
      threeFieldValueDigest: plan.threeFieldValueDigest,
      approvedFields: plan.knownApprovedFacts,
      policyEpoch: plan.policyEpoch,
      evidenceVersion: plan.evidenceVersion,
      now,
    });

    if (!verify.valid) {
      return {
        ok: false,
        status: verify.code === 'INVALID_TIMESTAMP' ? 422 : 409,
        code:
          verify.code === 'INVALID_TIMESTAMP'
            ? 'INVALID_CAMPAIGN_INPUT'
            : verify.code === 'SOURCE_UNREADABLE_FROZEN'
              ? 'SOURCE_UNREADABLE_FROZEN'
              : verify.code === 'STALE_POLICY_EPOCH'
                ? 'STALE_POLICY_EPOCH'
                : verify.code === 'STALE_EVIDENCE_VERSION'
                  ? 'STALE_EVIDENCE_VERSION'
                  : 'FORGED_OR_INVALID_RELEASE',
        message: verify.message,
      };
    }

    const sod = evaluateSmeSeparationOfDuties({
      approverActorId: managedRel.record.approverId,
      reviewerActorId: input.actor.actorId,
      smeSinglePersonModeEnabled:
        input.smeSinglePersonModeEnabled ??
        this.releaseStore.tenantSinglePersonModeEnabled,
      requestSinglePersonSelfReview: input.requestSinglePersonSelfReview,
      singlePersonModeOptInAt: input.singlePersonModeOptInAt ?? null,
      stage1Confirmation: input.stage1Confirmation,
      stage2Confirmation: input.stage2Confirmation,
    });

    if (!sod.allowed) {
      return {
        ok: false,
        status: 403,
        code: 'G06_SOD_VIOLATION',
        message: `${sod.code}: ${sod.message}`,
      };
    }

    plan.record = CampaignPlanSchema.parse({
      ...plan.record,
      status: CampaignPlanStatusSchema.parse('active'),
      externalDistributionForbidden: true,
      updatedAt: now,
    });
    plan.updatedAt = now;
    plan.approvalDecision = {
      decisionId: `dec_camp_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      campaignVersion: plan.campaignVersion,
      approvedRenderedSha256: plan.renderedSha256,
      reviewerActorId: input.actor.actorId,
      approverActorId: managedRel.record.approverId,
      sodMode: sod.mode,
      selfReviewMarker: sod.auditTrail.selfReviewMarker,
      cannotSubstituteOnePagerSignoff: true,
      approvedAt: now,
    };

    return {
      ok: true,
      plan: structuredClone(plan),
    };
  }

  /**
   * Hard external-send prohibition guard: campaign plans are strictly internal preview-only.
   */
  attemptExternalSend(planId: string): CampaignExternalSendBlockedResult {
    return {
      ok: false,
      status: 403,
      code: 'EXTERNAL_SEND_FORBIDDEN',
      message: `禁止外发（仅内部预览）：04 独立营销方案 ${planId} 严禁对外发送客户或外部平台发布`,
      previewOnly: true,
      externalDistributionForbidden: true,
      externalMessagesSent: 0,
    };
  }

  private invalidatePlansByOpportunity(
    opportunityId: string,
    reason: string,
    invalidatedAt: string,
  ): void {
    for (const plan of this.plans.values()) {
      if (plan.record.opportunityId === opportunityId) {
        plan.sourceReleaseInvalidated = true;
        plan.sourceInvalidationReason = reason;
        plan.approvalDecision = null;
        plan.record = CampaignPlanSchema.parse({
          ...plan.record,
          status: 'archived',
          updatedAt: invalidatedAt,
        });
        plan.updatedAt = invalidatedAt;
      }
    }
  }

  private invalidatePlansByRelease(
    releaseId: string,
    reason: string,
    invalidatedAt: string,
  ): void {
    for (const plan of this.plans.values()) {
      if (plan.sourceReleaseId === releaseId) {
        plan.sourceReleaseInvalidated = true;
        plan.sourceInvalidationReason = reason;
        plan.approvalDecision = null;
        plan.record = CampaignPlanSchema.parse({
          ...plan.record,
          status: 'archived',
          updatedAt: invalidatedAt,
        });
        plan.updatedAt = invalidatedAt;
      }
    }
  }
}

declare global {
  var __opcorbitCampaignPlanStore: CampaignPlanStore | undefined;
}

export function getCampaignPlanStore(): CampaignPlanStore {
  if (!globalThis.__opcorbitCampaignPlanStore) {
    globalThis.__opcorbitCampaignPlanStore = new CampaignPlanStore(
      getReleaseStore(),
      getDeliverableStore(),
      getArtifactVault(),
    );
  }
  return globalThis.__opcorbitCampaignPlanStore;
}

export function resetCampaignPlanStore(
  releaseStore: ReleaseStore = getReleaseStore(),
  deliverableStore: DeliverableStore = getDeliverableStore(),
  vault: ArtifactVaultService = getArtifactVault(),
): CampaignPlanStore {
  globalThis.__opcorbitCampaignPlanStore = new CampaignPlanStore(
    releaseStore,
    deliverableStore,
    vault,
  );
  return globalThis.__opcorbitCampaignPlanStore;
}
