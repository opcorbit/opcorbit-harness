import { randomUUID } from 'node:crypto';
import type { Actor } from '@contracts/identity';
import {
  DeliverableDraftRecordSchema,
  DeliverableReturnForRevisionSchema,
  Stage04ControlledRenderInputSchema,
  type DeliverableDraftRecord,
  type DeliverableReturnForRevision,
  type Stage04ControlledRenderInput,
} from '@contracts/deliverables';
import type { ThreeFieldReleasePayload } from '@contracts/releases';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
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
import {
  getArtifactVault,
  type ArtifactVaultService,
  type StoredArtifactEntry,
} from '@/artifacts';

/**
 * Forbidden keys that indicate raw 03 opportunity records, sensitive attachments,
 * raw evidence excerpts, or cross-role 03 conversation history (#11).
 */
const FORBIDDEN_STAGE04_INPUT_KEYS = [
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

const PROHIBITED_CONTENT_PATTERNS: ReadonlyArray<{
  code: string;
  pattern: RegExp;
  reason: string;
}> = [
  {
    code: 'CANARY_MARKER_LEAK',
    pattern: /SYNTH_(?:ALPHA|BETA)_CANARY_[A-Z0-9]+/i,
    reason: 'Raw 03 synthetic canary marker detected in stage 04 payload',
  },
  {
    code: 'EXTERNAL_LINK_FORBIDDEN',
    pattern: /https?:\/\/[^\s)]+/i,
    reason: 'External URLs / implicit outbound links are forbidden in internal one-pager',
  },
  {
    code: 'CUSTOMER_PII_FORBIDDEN',
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
    reason: 'Customer email/PII is forbidden inside stage 04 brand one-pager',
  },
  {
    code: 'UNVERIFIED_CAPACITY_PROMISE',
    pattern: /(?:承诺|保证|实测达标).{0,12}(?:并发|吞吐|QPS|TPS)|(?:客户已收货|合同已签|已收到回款)/i,
    reason: 'Prohibited unverified device/capacity/contract claim detected (#03 / US-030)',
  },
];

export type AuthorizedRevisionIntent =
  | 'clarify_scope_boundary'
  | 'refine_internal_watermark'
  | 'format_checklist_clarity'
  | 'tighten_wording_within_release';

export interface ServerApprovalReceipt {
  receiptId: string;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  resourceType: 'deliverable_draft' | 'release';
  resourceId: string;
  releaseId: string;
  version: number;
  expectedRenderedSha256: string;
  approverActorId: string;
  reviewerActorId: string;
  sodMode: 'two_person' | 'single_person_self_review';
  selfReviewMarker: boolean;
  policyEpoch: number;
  controlEpoch: number;
  operationId: string | null;
  idempotencyKey: string | null;
  recordedAt: string;
}

export interface ManagedDeliverableDraft {
  record: DeliverableDraftRecord;
  markdown: string;
  visibleToOperator: boolean;
  priorDraftId: string | null;
  revisionIntent: AuthorizedRevisionIntent | null;
  requiredChanges: string[];
  approvalDecision: {
    decisionId: string;
    receiptId?: string;
    reviewerActorId: string;
    approverActorId: string;
    sodMode: 'two_person' | 'single_person_self_review';
    selfReviewMarker: boolean;
    approvedVersion: number;
    approvedRenderedSha256: string;
    controlEpoch?: number;
    approvedAt: string;
  } | null;
  stage03HistoryInherited: false;
}

export interface DraftDiffLine {
  kind: 'added' | 'removed' | 'unchanged';
  text: string;
}

export interface DraftSectionDiff {
  sectionKey: DeliverableDraftRecord['sections'][number]['sectionKey'];
  heading: string;
  changed: boolean;
  previousMarkdown: string;
  currentMarkdown: string;
  lines: DraftDiffLine[];
}

export interface DeliverableVersionDiff {
  previousDraftId: string;
  currentDraftId: string;
  previousVersion: number;
  currentVersion: number;
  previousRenderedSha256: string;
  currentRenderedSha256: string;
  returnReason: string | null;
  changedSectionKeys: string[];
  sections: DraftSectionDiff[];
}

export type MarketingErrorCode =
  | 'STAGE04_CONTAMINATION_REJECTED'
  | 'STAGE03_HISTORY_INHERITANCE_FORBIDDEN'
  | 'FORGED_OR_INVALID_RELEASE'
  | 'DIGEST_MISMATCH'
  | 'PROJECT_SCOPE_MISMATCH'
  | 'CONTROL_EPOCH_REQUIRED'
  | 'CONTROL_EPOCH_REVOKED'
  | 'STALE_POLICY_EPOCH'
  | 'STALE_EVIDENCE_VERSION'
  | 'SOURCE_UNREADABLE_FROZEN'
  | 'RESOURCE_NOT_FOUND'
  | 'PRECONDITION_VERSION_MISMATCH'
  | 'G06_SOD_VIOLATION'
  | 'REQUIRES_STAGE03_REVERIFICATION'
  | 'DRAFT_INVALIDATED'
  | 'DRAFT_ALREADY_APPROVED'
  | 'DRAFT_ALREADY_RETURNED'
  | 'DRAFT_RETURNED_FOR_REVISION'
  | 'EXTERNAL_SEND_FORBIDDEN'
  | 'INVALID_RENDER_INPUT';

export type GenerateBrandOnePagerInput = Stage04ControlledRenderInput & {
  actor: Actor;
  visibleToOperator?: boolean;
  controlEpoch?: number;
  stageOnly?: boolean;
  /**
   * Extra runtime keys are intentionally inspectable so `#11` contamination
   * attempts (raw 03 records, sensitive attachments, 03 chat history) are
   * caught and explicitly rejected with structured error codes.
   */
  [extraKey: string]: unknown;
};

export type GenerateBrandOnePagerResult =
  | {
      ok: true;
      draft: ManagedDeliverableDraft;
      stagedArtifactEntry?: StoredArtifactEntry | null;
    }
  | {
      ok: false;
      status: 403 | 404 | 409 | 422;
      code: MarketingErrorCode;
      message: string;
      violatedRules?: string[];
    };

export interface ReturnForRevisionInput {
  actor: Actor;
  payload: DeliverableReturnForRevision;
  stageOnly?: boolean;
}

export type ReturnForRevisionResult =
  | {
      ok: true;
      draft: ManagedDeliverableDraft;
      stagedArtifactEntry?: StoredArtifactEntry | null;
    }
  | {
      ok: false;
      status: 403 | 404 | 409 | 412 | 422;
      code: MarketingErrorCode;
      message: string;
    };

export interface RedraftDeliverableInput {
  actor: Actor;
  previousDraftId: string;
  ifMatchVersion: number;
  revisionIntent: AuthorizedRevisionIntent;
  revisionNote?: string;
  /**
   * Optional explicit UTC ISO timestamp for deterministic domain/unit tests.
   * Defaults to `new Date().toISOString()`. HTTP routes MUST NEVER populate this
   * from untrusted client request payloads.
   */
  now?: string;
  controlEpoch?: number;
  stageOnly?: boolean;
  /**
   * If true, indicates the requested edit requires new business facts outside
   * the 3 approved fields -> rejected with REQUIRES_STAGE03_REVERIFICATION (US-035).
   */
  requiresNewBusinessFacts?: boolean;
  /**
   * Explicitly checked to guarantee 04 redrafts never attach 03 history or raw files.
   */
  [extraKey: string]: unknown;
}

export type RedraftDeliverableResult =
  | {
      ok: true;
      draft: ManagedDeliverableDraft;
      diff: DeliverableVersionDiff;
      stagedArtifactEntry?: StoredArtifactEntry | null;
      stagedSupersededArtifactEntry?: StoredArtifactEntry | null;
    }
  | {
      ok: false;
      status: 403 | 404 | 409 | 412 | 422;
      code: MarketingErrorCode;
      message: string;
    };

export interface AcceptDeliverableVersionInput {
  actor: Actor;
  draftId: string;
  projectId?: string;
  ifMatchVersion: number;
  expectedRenderedSha256: string;
  expectedPolicyEpoch?: number;
  expectedControlEpoch: number;
  currentControlEpoch?: number;
  operationId?: string | null;
  idempotencyKey?: string | null;
  smeSinglePersonModeEnabled?: boolean;
  requestSinglePersonSelfReview?: boolean;
  singlePersonModeOptInAt?: string | null;
  stage1Confirmation: ConfirmationStepRecord;
  stage2Confirmation: ConfirmationStepRecord;
  approvedAt?: string;
  stageOnly?: boolean;
}

export type AcceptDeliverableVersionResult =
  | {
      ok: true;
      draft: ManagedDeliverableDraft;
      approvalReceipt: ServerApprovalReceipt;
      stagedArtifactEntry?: StoredArtifactEntry | null;
    }
  | {
      ok: false;
      status: 403 | 404 | 409 | 412 | 422;
      code: MarketingErrorCode;
      message: string;
    };

export interface ExternalSendBlockedResult {
  ok: false;
  status: 403;
  code: 'EXTERNAL_SEND_FORBIDDEN';
  message: string;
  externalMessagesSent: 0;
}

function detectStage04Contamination(
  rawInput: Record<string, unknown>,
  approvedFields: ThreeFieldReleasePayload | undefined,
): { code: MarketingErrorCode; message: string; violatedRules: string[] } | null {
  const violatedKeys: string[] = [];
  let hasHistoryInheritance = false;

  for (const key of FORBIDDEN_STAGE04_INPUT_KEYS) {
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
        'Stage 04 brand one-pager context MUST NEVER inherit 03 conversation history (#11)',
      violatedRules: violatedKeys,
    };
  }

  if (violatedKeys.length > 0) {
    return {
      code: 'STAGE04_CONTAMINATION_REJECTED',
      message: `Stage 04 strictly rejects raw 03 opportunity records or sensitive attachments: ${violatedKeys.join(', ')}`,
      violatedRules: violatedKeys,
    };
  }

  if (approvedFields) {
    const textToScan = [
      approvedFields.serviceName,
      approvedFields.deliverableScope,
      ...approvedFields.requiredInputs,
    ].join('\n');

    const contentViolations: string[] = [];
    for (const rule of PROHIBITED_CONTENT_PATTERNS) {
      if (rule.pattern.test(textToScan)) {
        contentViolations.push(`${rule.code}: ${rule.reason}`);
      }
    }
    if (contentViolations.length > 0) {
      return {
        code: 'STAGE04_CONTAMINATION_REJECTED',
        message: `Stage 04 content hygiene guard rejected prohibited content: ${contentViolations[0]}`,
        violatedRules: contentViolations,
      };
    }
  }

  return null;
}

function renderControlledSections(params: {
  fields: ThreeFieldReleasePayload;
  releaseId: string;
  threeFieldValueDigest: string;
  version: number;
  revisionIntent?: AuthorizedRevisionIntent | null;
  revisionNote?: string;
}): {
  title: string;
  sections: DeliverableDraftRecord['sections'];
  markdown: string;
  renderedSha256: string;
} {
  const { fields, releaseId, threeFieldValueDigest, version } = params;
  const title = `${fields.serviceName} · 品牌单页（内部审阅 v${version}）`;

  const scopeSuffix =
    params.revisionIntent === 'clarify_scope_boundary'
      ? `\n\n> 边界澄清：本单页严格限定于已放行交付范围，不包含未实测性能或对外报价承诺。${params.revisionNote ? `（修订说明：${params.revisionNote}）` : ''}`
      : params.revisionIntent === 'tighten_wording_within_release'
        ? `\n\n> 措辞收紧：所有表述均严格对应 03 放行三字段原文，未新增未验证事实。${params.revisionNote ? `（修订说明：${params.revisionNote}）` : ''}`
        : '';

  const checklistBody =
    params.revisionIntent === 'format_checklist_clarity'
      ? fields.requiredInputs
          .map((item, idx) => `${idx + 1}. [必需输入] ${item}`)
          .join('\n')
      : fields.requiredInputs.map((item) => `- ${item}`).join('\n');

  const watermarkExtra =
    params.revisionIntent === 'refine_internal_watermark'
      ? '\n- 强制水印复核：仅限内部签收与授权归档，严禁对外发送客户或自动分享。'
      : '';

  const sections: DeliverableDraftRecord['sections'] = [
    {
      sectionKey: 'service_overview',
      heading: '服务概览',
      bodyMarkdown: `**服务名称**：${fields.serviceName}\n\n本单页仅依据已放行三字段生成，未接入任何原始商机台账、未公开报价或历史会话记录。`,
    },
    {
      sectionKey: 'required_inputs_checklist',
      heading: '所需输入清单',
      bodyMarkdown: checklistBody,
    },
    {
      sectionKey: 'deliverable_scope_boundary',
      heading: '交付范围边界',
      bodyMarkdown: `${fields.deliverableScope}${scopeSuffix}`,
    },
    {
      sectionKey: 'internal_review_watermark',
      heading: '内部审阅与防外发声明',
      bodyMarkdown: [
        '- 放行许可编号：`' + releaseId + '`',
        '- 三字段值摘要（SHA-256）：`' + threeFieldValueDigest + '`',
        `- 草稿版本：v${version}`,
        '- 分发限制：**禁止外发（仅内部签收）**',
      ].join('\n') + watermarkExtra,
    },
  ];

  const markdown = [
    `# ${title}`,
    '',
    ...sections.flatMap((sec) => [`## ${sec.heading}`, '', sec.bodyMarkdown, '']),
  ].join('\n');

  const renderedSha256 = sha256Bytes(markdown);
  return { title, sections, markdown, renderedSha256 };
}

/**
 * Deterministic side-by-side section and line diff between two deliverable versions (US-035).
 */
export function computeDraftDiff(
  previous: DeliverableDraftRecord,
  current: DeliverableDraftRecord,
  returnReason: string | null = previous.returnReason,
): DeliverableVersionDiff {
  const prevByKey = new Map(previous.sections.map((s) => [s.sectionKey, s]));
  const sections: DraftSectionDiff[] = [];
  const changedSectionKeys: string[] = [];

  for (const curSec of current.sections) {
    const prevSec = prevByKey.get(curSec.sectionKey);
    const prevText = prevSec?.bodyMarkdown ?? '';
    const curText = curSec.bodyMarkdown;
    const changed = prevText !== curText;
    if (changed) {
      changedSectionKeys.push(curSec.sectionKey);
    }

    const prevLines = prevText.split('\n');
    const curLines = curText.split('\n');
    const prevSet = new Set(prevLines);
    const curSet = new Set(curLines);
    const lines: DraftDiffLine[] = [];

    for (const line of prevLines) {
      if (!curSet.has(line)) {
        lines.push({ kind: 'removed', text: line });
      }
    }
    for (const line of curLines) {
      if (!prevSet.has(line)) {
        lines.push({ kind: 'added', text: line });
      } else {
        lines.push({ kind: 'unchanged', text: line });
      }
    }

    sections.push({
      sectionKey: curSec.sectionKey,
      heading: curSec.heading,
      changed,
      previousMarkdown: prevText,
      currentMarkdown: curText,
      lines,
    });
  }

  return {
    previousDraftId: previous.draftId,
    currentDraftId: current.draftId,
    previousVersion: previous.version,
    currentVersion: current.version,
    previousRenderedSha256: previous.renderedSha256,
    currentRenderedSha256: current.renderedSha256,
    returnReason,
    changedSectionKeys,
    sections,
  };
}

function buildDummyDraft(): ManagedDeliverableDraft {
  const renderedSha256 = sha256Bytes('dummy-draft');
  return {
    record: {
      draftId: 'drf_dummy_placeholder',
      tenantId: 'tenant_dummy_000',
      projectId: 'proj_dummy_000',
      opportunityId: 'opp_dummy_000',
      releaseId: 'rel_dummy_placeholder',
      artifactId: null,
      version: 1,
      status: 'draft_pending_review',
      title: 'dummy',
      sections: [
        {
          sectionKey: 'service_overview',
          heading: 'dummy',
          bodyMarkdown: 'dummy',
        },
      ],
      renderedSha256,
      evidenceVersion: 1,
      policyEpoch: 1,
      externalDistributionForbidden: true,
      returnReason: null,
      reviewerActorId: null,
      createdAt: '2026-12-27T00:00:00.000Z',
      updatedAt: '2026-12-27T00:00:00.000Z',
    },
    markdown: 'dummy',
    visibleToOperator: false,
    priorDraftId: null,
    revisionIntent: null,
    requiredChanges: [],
    approvalDecision: null,
    stage03HistoryInherited: false,
  };
}

export class DeliverableStore {
  private readonly releaseStore: ReleaseStore;
  private readonly vault: ArtifactVaultService;
  readonly drafts = new Map<string, ManagedDeliverableDraft>();
  readonly approvalReceipts = new Map<string, ServerApprovalReceipt>();
  private readonly dummyDraft = buildDummyDraft();

  constructor(
    releaseStore: ReleaseStore = getReleaseStore(),
    vault: ArtifactVaultService = getArtifactVault(),
  ) {
    this.releaseStore = releaseStore;
    this.vault = vault;
    this.seedFromFixtures();
    this.releaseStore.registerCascadeListener({
      invalidateByOpportunity: (opportunityId, reason, invalidatedAt) => ({
        invalidatedDraftIds: this.invalidateByOpportunity(
          opportunityId,
          reason,
          invalidatedAt,
        ),
        invalidatedArtifactIds: [],
      }),
      invalidateByRelease: (releaseId, reason, invalidatedAt) => ({
        invalidatedDraftIds: this.invalidateByRelease(
          releaseId,
          reason,
          invalidatedAt,
        ),
        invalidatedArtifactIds: [],
      }),
    });
  }

  private seedFromFixtures(): void {
    const fixtures = loadSyntheticFixtures();
    const seedNow = '2026-12-27T10:00:00.000Z';

    for (const opp of Object.values(fixtures.opportunities)) {
      for (const art of opp.artifacts) {
        if (art.artifactKind !== 'brand_onepager_04') continue;
        const managedRel = this.releaseStore.releases.get(art.releaseId);
        if (!managedRel) continue;
        const rendered = renderControlledSections({
          fields: managedRel.record.fields,
          releaseId: managedRel.record.releaseId,
          threeFieldValueDigest: managedRel.record.threeFieldValueDigest,
          version: art.version,
        });
        const draftId = `drf_${art.artifactId.replace(/^art_/, '')}`;
        const record = DeliverableDraftRecordSchema.parse({
          draftId,
          tenantId: opp.tenantId,
          projectId: opp.projectId,
          opportunityId: opp.opportunityId,
          releaseId: art.releaseId,
          artifactId: art.artifactId,
          version: art.version,
          status: art.approvalStatus,
          title: rendered.title,
          sections: rendered.sections,
          renderedSha256: rendered.renderedSha256,
          evidenceVersion: art.evidenceVersion,
          policyEpoch: art.policyEpoch,
          externalDistributionForbidden: true,
          returnReason: null,
          reviewerActorId:
            opp.opportunityId === 'opp_beta_002'
              ? 'single_sme_owner'
              : 'reviewer_b',
          createdAt: seedNow,
          updatedAt: seedNow,
        });

        this.drafts.set(draftId, {
          record,
          markdown: rendered.markdown,
          visibleToOperator: art.visibleToOperator,
          priorDraftId: null,
          revisionIntent: null,
          requiredChanges: [],
          approvalDecision:
            art.approvalStatus === 'approved_internal_only'
              ? {
                  decisionId: `dec_seed_${draftId}`,
                  reviewerActorId: record.reviewerActorId ?? 'reviewer_b',
                  approverActorId: managedRel.record.approverId,
                  sodMode: managedRel.sodMode,
                  selfReviewMarker:
                    managedRel.sodMode === 'single_person_self_review',
                  approvedVersion: art.version,
                  approvedRenderedSha256: rendered.renderedSha256,
                  approvedAt: seedNow,
                }
              : null,
          stage03HistoryInherited: false,
        });
      }
    }
  }

  canActorAccessDraft(actor: Actor, draft: ManagedDeliverableDraft): boolean {
    if (!actor.active) return false;
    if (actor.tenantId !== draft.record.tenantId) return false;
    if (!actor.allowedProjectIds.includes(draft.record.projectId)) {
      return false;
    }
    if (!draft.visibleToOperator && actor.role !== 'sme_owner') {
      return false;
    }
    return true;
  }

  listAuthorizedDrafts(actor: Actor): ManagedDeliverableDraft[] {
    const items: ManagedDeliverableDraft[] = [];
    for (const draft of this.drafts.values()) {
      if (this.canActorAccessDraft(actor, draft)) {
        items.push(structuredClone(draft));
      }
    }
    return items.sort((a, b) => a.record.draftId.localeCompare(b.record.draftId));
  }

  /**
   * G05 Constant-Work Lookup for 04 deliverable drafts.
   */
  lookupDraftConstantWork(
    actor: Actor,
    draftId: string,
    requestId: string,
  ): ConstantWorkLookupResult<ManagedDeliverableDraft> {
    const result = constantWorkLookup<ManagedDeliverableDraft>({
      targetId: draftId,
      requestId,
      entries: this.drafts.entries(),
      fallbackRecord: this.dummyDraft,
      isAuthorized: (candidate) => this.canActorAccessDraft(actor, candidate),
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
   * Role D4 core renderer:
   * Accepts ONLY a valid, active, non-expired, non-invalidated `releaseId` + its
   * exact 3 approved fields. Strictly rejects raw 03 opportunity records, forged
   * releaseIds, tampered digests, stale policyEpoch/evidenceVersion, sensitive
   * attachments, or inherited 03 conversation history (#11 / US-034).
   */
  generateBrandOnePager04(
    input: GenerateBrandOnePagerInput,
  ): GenerateBrandOnePagerResult {
    const { actor, visibleToOperator, ...rawPayload } = input;

    if (
      !actor.active ||
      actor.tenantId !== input.tenantId ||
      !actor.allowedProjectIds.includes(input.projectId)
    ) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    // 1. #11 Hard Contamination & 03 History Inheritance Guard
    const contamination = detectStage04Contamination(
      rawPayload,
      input.approvedFields,
    );
    if (contamination) {
      return {
        ok: false,
        status: 403,
        code: contamination.code,
        message: contamination.message,
        violatedRules: contamination.violatedRules,
      };
    }

    // 2. Strict Zod contract validation (rawOpportunitySourceAttached=false, rawEvidenceExcerptsAttached=false, stage04ReadOnlyBoundary=true)
    const parsed = Stage04ControlledRenderInputSchema.safeParse(rawPayload);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const isBoundaryViolation =
        firstIssue?.path.includes('rawOpportunitySourceAttached') ||
        firstIssue?.path.includes('rawEvidenceExcerptsAttached') ||
        firstIssue?.path.includes('stage04ReadOnlyBoundary');
      return {
        ok: false,
        status: isBoundaryViolation ? 403 : 422,
        code: isBoundaryViolation
          ? 'STAGE04_CONTAMINATION_REJECTED'
          : 'INVALID_RENDER_INPUT',
        message:
          firstIssue?.message ?? 'Stage 04 controlled render input is invalid',
      };
    }

    const req = parsed.data;

    // 3. Verify releaseId authenticity, active status, expiry, epoch, evidenceVersion & SHA-256 3-field digest
    const verify = this.releaseStore.verifyReleaseForStage04({
      tenantId: req.tenantId,
      projectId: req.projectId,
      opportunityId: req.opportunityId,
      releaseId: req.releaseId,
      threeFieldValueDigest: req.threeFieldValueDigest,
      approvedFields: req.approvedFields,
      policyEpoch: req.policyEpoch,
      evidenceVersion: req.evidenceVersion,
      now: req.requestedAt,
    });

    if (!verify.valid) {
      const statusMap: Record<typeof verify.code, 403 | 409 | 422> = {
        FORGED_OR_UNKNOWN_RELEASE: 403,
        INVALID_ISSUER_OR_BOUNDARY: 403,
        SCOPE_MISMATCH: 403,
        RELEASE_NOT_ACTIVE: 409,
        RELEASE_EXPIRED: 409,
        INVALID_TIMESTAMP: 422,
        SOURCE_UNREADABLE_FROZEN: 409,
        STALE_POLICY_EPOCH: 409,
        STALE_EVIDENCE_VERSION: 409,
        DIGEST_MISMATCH: 422,
      };
      const codeMap: Record<typeof verify.code, MarketingErrorCode> = {
        FORGED_OR_UNKNOWN_RELEASE: 'FORGED_OR_INVALID_RELEASE',
        INVALID_ISSUER_OR_BOUNDARY: 'FORGED_OR_INVALID_RELEASE',
        SCOPE_MISMATCH: 'FORGED_OR_INVALID_RELEASE',
        RELEASE_NOT_ACTIVE: 'FORGED_OR_INVALID_RELEASE',
        RELEASE_EXPIRED: 'FORGED_OR_INVALID_RELEASE',
        INVALID_TIMESTAMP: 'INVALID_RENDER_INPUT',
        SOURCE_UNREADABLE_FROZEN: 'SOURCE_UNREADABLE_FROZEN',
        STALE_POLICY_EPOCH: 'STALE_POLICY_EPOCH',
        STALE_EVIDENCE_VERSION: 'STALE_EVIDENCE_VERSION',
        DIGEST_MISMATCH: 'DIGEST_MISMATCH',
      };
      return {
        ok: false,
        status: statusMap[verify.code],
        code: codeMap[verify.code],
        message: verify.message,
      };
    }

    // Determine next version number for this releaseId
    let maxVersion = 0;
    for (const existing of this.drafts.values()) {
      if (existing.record.releaseId === req.releaseId) {
        maxVersion = Math.max(maxVersion, existing.record.version);
      }
    }
    const nextVersion = maxVersion + 1;

    const rendered = renderControlledSections({
      fields: verify.release.record.fields,
      releaseId: req.releaseId,
      threeFieldValueDigest: verify.release.record.threeFieldValueDigest,
      version: nextVersion,
    });

    const rawControlEpoch =
      typeof input.controlEpoch === 'number' &&
      Number.isInteger(input.controlEpoch) &&
      input.controlEpoch >= 1
        ? input.controlEpoch
        : verify.release.controlEpoch ?? 1;

    const storedArtifact = this.vault.storeImmutableArtifact({
      tenantId: req.tenantId,
      projectId: req.projectId,
      opportunityId: req.opportunityId,
      releaseId: req.releaseId,
      artifactKind: 'brand_onepager_04',
      version: nextVersion,
      content: rendered.markdown,
      evidenceVersion: req.evidenceVersion,
      policyEpoch: req.policyEpoch,
      originalReleaseEpoch: rawControlEpoch,
      controlEpoch: rawControlEpoch,
      approvalStatus: 'draft_pending_review',
      visibleToOperator:
        visibleToOperator ?? verify.release.visibleToOperator,
      createdAt: req.requestedAt,
    });

    if (!storedArtifact.ok) {
      return {
        ok: false,
        status: 409,
        code: 'INVALID_RENDER_INPUT',
        message: storedArtifact.message,
      };
    }

    const record = DeliverableDraftRecordSchema.parse({
      draftId: req.draftId,
      tenantId: req.tenantId,
      projectId: req.projectId,
      opportunityId: req.opportunityId,
      releaseId: req.releaseId,
      artifactId: storedArtifact.record.artifactId,
      version: nextVersion,
      status: 'draft_pending_review',
      title: rendered.title,
      sections: rendered.sections,
      renderedSha256: rendered.renderedSha256,
      evidenceVersion: req.evidenceVersion,
      policyEpoch: req.policyEpoch,
      externalDistributionForbidden: true,
      returnReason: null,
      reviewerActorId: null,
      createdAt: req.requestedAt,
      updatedAt: req.requestedAt,
    });

    const managed: ManagedDeliverableDraft = {
      record,
      markdown: rendered.markdown,
      visibleToOperator:
        visibleToOperator ?? verify.release.visibleToOperator,
      priorDraftId: null,
      revisionIntent: null,
      requiredChanges: [],
      approvalDecision: null,
      stage03HistoryInherited: false,
    };

    const stagedArtifactEntry = this.vault.getEntrySnapshot(
      storedArtifact.record.artifactId,
    );
    if (input.stageOnly === true) {
      // Commit-Before-Publish: remove staged artifact from live vault until PG COMMIT succeeds!
      this.vault.restoreEntrySnapshot(storedArtifact.record.artifactId, null);
      return {
        ok: true,
        draft: structuredClone(managed),
        stagedArtifactEntry,
      };
    }

    this.drafts.set(record.draftId, managed);

    return {
      ok: true,
      draft: structuredClone(managed),
      stagedArtifactEntry,
    };
  }

  publishGeneratedDraft(
    draft: ManagedDeliverableDraft,
    stagedArtifactEntry?: StoredArtifactEntry | null,
  ): void {
    if (stagedArtifactEntry) {
      this.vault.restoreEntrySnapshot(
        stagedArtifactEntry.record.artifactId,
        stagedArtifactEntry,
      );
    }
    this.drafts.set(draft.record.draftId, structuredClone(draft));
  }

  /**
   * US-035: Human reviewer returns a deliverable draft for revision.
   * Immediately invalidates prior approval and marks linked artifact
   * `returned_for_revision` so v1 cannot be downloaded.
   */
  returnForRevision(input: ReturnForRevisionInput): ReturnForRevisionResult {
    const parsed = DeliverableReturnForRevisionSchema.safeParse(input.payload);
    if (!parsed.success) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_RENDER_INPUT',
        message:
          parsed.error.issues[0]?.message ?? 'Invalid return-for-revision payload',
      };
    }

    const payload = parsed.data;
    const draft = this.drafts.get(payload.draftId);
    if (!draft || !this.canActorAccessDraft(input.actor, draft)) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    if (draft.record.status === 'invalidated') {
      return {
        ok: false,
        status: 409,
        code: 'DRAFT_INVALIDATED',
        message: '该交付件草稿已失效，请重新签发 03→04 许可后再起稿',
      };
    }

    // Codex P0-03 + Grok P0-1: Strict monotonic deliverable state machine!
    // Approved drafts can NEVER be rewound back to `returned_for_revision` (receipt would be orphaned).
    if (draft.record.status === 'approved_internal_only') {
      return {
        ok: false,
        status: 409,
        code: 'DRAFT_ALREADY_APPROVED',
        message: `版本 v${draft.record.version} 已完成内部核准并落盘回执，禁止退回覆盖`,
      };
    }

    if (draft.record.status === 'returned_for_revision') {
      return {
        ok: false,
        status: 409,
        code: 'DRAFT_ALREADY_RETURNED',
        message: `版本 v${draft.record.version} 已处于退回修订状态，请通过重起稿生成新版本`,
      };
    }

    if (draft.record.releaseId !== payload.releaseId) {
      return {
        ok: false,
        status: 422,
        code: 'FORGED_OR_INVALID_RELEASE',
        message: 'releaseId does not match target deliverable draft',
      };
    }

    if (payload.ifMatchVersion !== draft.record.version) {
      return {
        ok: false,
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match version mismatch: expected v${draft.record.version}, got v${payload.ifMatchVersion}`,
      };
    }

    const stagedDraft = structuredClone(draft);
    stagedDraft.record.status = 'returned_for_revision';
    stagedDraft.record.returnReason = payload.returnReason;
    stagedDraft.record.reviewerActorId = input.actor.actorId;
    stagedDraft.record.updatedAt = payload.returnedAt;
    stagedDraft.requiredChanges = [...payload.requiredChanges];
    stagedDraft.approvalDecision = null;

    let stagedArtifactEntry: StoredArtifactEntry | null = null;
    if (stagedDraft.record.artifactId) {
      const existingArt = this.vault.getEntrySnapshot(
        stagedDraft.record.artifactId,
      );
      if (existingArt) {
        stagedArtifactEntry = structuredClone(existingArt);
        stagedArtifactEntry.record.approvalStatus = 'returned_for_revision';
      }
    }

    if (input.stageOnly) {
      return {
        ok: true,
        draft: stagedDraft,
        stagedArtifactEntry,
      };
    }

    this.publishReturnedDraft(stagedDraft, stagedArtifactEntry);
    return {
      ok: true,
      draft: structuredClone(stagedDraft),
      stagedArtifactEntry,
    };
  }

  publishReturnedDraft(
    draft: ManagedDeliverableDraft,
    stagedArtifactEntry?: StoredArtifactEntry | null,
  ): void {
    this.drafts.set(draft.record.draftId, structuredClone(draft));
    if (stagedArtifactEntry) {
      this.vault.restoreEntrySnapshot(
        stagedArtifactEntry.record.artifactId,
        stagedArtifactEntry,
      );
    } else if (draft.record.artifactId) {
      this.vault.updateArtifactApprovalStatus({
        artifactId: draft.record.artifactId,
        approvalStatus: 'returned_for_revision',
      });
    }
  }

  /**
   * US-035: Redrafts a returned deliverable into v(N+1) strictly within the
   * active 3-field release boundary, producing a structured side-by-side diff.
   */
  redraftDeliverableVersion(
    input: RedraftDeliverableInput,
  ): RedraftDeliverableResult {
    const {
      actor,
      previousDraftId,
      ifMatchVersion,
      revisionIntent,
      revisionNote,
      requiresNewBusinessFacts,
      now: providedNow,
      controlEpoch: _controlEpoch,
      stageOnly: _stageOnly,
      ...extra
    } = input;

    const contamination = detectStage04Contamination(extra, undefined);
    if (contamination) {
      return {
        ok: false,
        status: 403,
        code: contamination.code,
        message: contamination.message,
      };
    }

    if (requiresNewBusinessFacts) {
      return {
        ok: false,
        status: 422,
        code: 'REQUIRES_STAGE03_REVERIFICATION',
        message:
          '修订涉及新的业务事实，禁止在 04 阶段直接补充；请返回 03 商机查证补齐证据并重新签发许可',
      };
    }

    const previous = this.drafts.get(previousDraftId);
    if (!previous || !this.canActorAccessDraft(actor, previous)) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    if (previous.record.status === 'invalidated') {
      return {
        ok: false,
        status: 409,
        code: 'DRAFT_INVALIDATED',
        message: '旧草稿已失效，无法在其基础上修订',
      };
    }

    if (ifMatchVersion !== previous.record.version) {
      return {
        ok: false,
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match version mismatch: expected v${previous.record.version}`,
      };
    }

    const managedRel = this.releaseStore.releases.get(previous.record.releaseId);
    if (!managedRel) {
      return {
        ok: false,
        status: 409,
        code: 'FORGED_OR_INVALID_RELEASE',
        message: 'Backing release not found',
      };
    }

    if (
      providedNow !== undefined &&
      parseStrictUtcIsoTimestampMs(providedNow) === null
    ) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_RENDER_INPUT',
        message:
          'Invalid now timestamp: expected strict UTC ISO-8601 datetime ending with Z',
      };
    }

    const now = providedNow ?? new Date().toISOString();
    const verify = this.releaseStore.verifyReleaseForStage04({
      tenantId: previous.record.tenantId,
      projectId: previous.record.projectId,
      opportunityId: previous.record.opportunityId,
      releaseId: previous.record.releaseId,
      threeFieldValueDigest: managedRel.record.threeFieldValueDigest,
      approvedFields: managedRel.record.fields,
      policyEpoch: previous.record.policyEpoch,
      evidenceVersion: previous.record.evidenceVersion,
      now,
    });

    if (!verify.valid) {
      return {
        ok: false,
        status: verify.code === 'INVALID_TIMESTAMP' ? 422 : 409,
        code:
          verify.code === 'INVALID_TIMESTAMP'
            ? 'INVALID_RENDER_INPUT'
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

    const nextVersion = previous.record.version + 1;
    const nextDraftId = `drf_${previous.record.opportunityId.replace(/^opp_/, '')}_v${nextVersion}_${randomUUID().replace(/-/g, '').slice(0, 6)}`;

    const rendered = renderControlledSections({
      fields: verify.release.record.fields,
      releaseId: previous.record.releaseId,
      threeFieldValueDigest: verify.release.record.threeFieldValueDigest,
      version: nextVersion,
      revisionIntent,
      revisionNote,
    });

    const redraftControlEpoch =
      typeof input.controlEpoch === 'number' &&
      Number.isInteger(input.controlEpoch) &&
      input.controlEpoch >= 1
        ? input.controlEpoch
        : verify.release.controlEpoch ?? 1;

    const storedArtifact = this.vault.storeImmutableArtifact({
      tenantId: previous.record.tenantId,
      projectId: previous.record.projectId,
      opportunityId: previous.record.opportunityId,
      releaseId: previous.record.releaseId,
      artifactKind: 'brand_onepager_04',
      version: nextVersion,
      content: rendered.markdown,
      evidenceVersion: previous.record.evidenceVersion,
      policyEpoch: previous.record.policyEpoch,
      originalReleaseEpoch: redraftControlEpoch,
      controlEpoch: redraftControlEpoch,
      approvalStatus: 'draft_pending_review',
      visibleToOperator: previous.visibleToOperator,
      createdAt: now,
    });

    if (!storedArtifact.ok) {
      return {
        ok: false,
        status: 409,
        code: 'INVALID_RENDER_INPUT',
        message: storedArtifact.message,
      };
    }

    const prevArtSnap = previous.record.artifactId
      ? this.vault.getEntrySnapshot(previous.record.artifactId)
      : null;

    // Mark previous version's artifact superseded so v1 can never be downloaded
    let stagedSupersededArtifactEntry: StoredArtifactEntry | null = null;
    if (previous.record.artifactId && prevArtSnap) {
      stagedSupersededArtifactEntry = structuredClone(prevArtSnap);
      stagedSupersededArtifactEntry.record.approvalStatus =
        'returned_for_revision';
      stagedSupersededArtifactEntry.supersededByArtifactId =
        storedArtifact.record.artifactId;
    }

    const nextRecord = DeliverableDraftRecordSchema.parse({
      draftId: nextDraftId,
      tenantId: previous.record.tenantId,
      projectId: previous.record.projectId,
      opportunityId: previous.record.opportunityId,
      releaseId: previous.record.releaseId,
      artifactId: storedArtifact.record.artifactId,
      version: nextVersion,
      status: 'draft_pending_review',
      title: rendered.title,
      sections: rendered.sections,
      renderedSha256: rendered.renderedSha256,
      evidenceVersion: previous.record.evidenceVersion,
      policyEpoch: previous.record.policyEpoch,
      externalDistributionForbidden: true,
      returnReason: previous.record.returnReason,
      reviewerActorId: null,
      createdAt: now,
      updatedAt: now,
    });

    const nextDraft: ManagedDeliverableDraft = {
      record: nextRecord,
      markdown: rendered.markdown,
      visibleToOperator: previous.visibleToOperator,
      priorDraftId: previous.record.draftId,
      revisionIntent,
      requiredChanges: [...previous.requiredChanges],
      approvalDecision: null,
      stage03HistoryInherited: false,
    };

    const stagedArtifactEntry = this.vault.getEntrySnapshot(
      storedArtifact.record.artifactId,
    );
    const diff = computeDraftDiff(
      previous.record,
      nextRecord,
      previous.record.returnReason,
    );

    if (input.stageOnly === true) {
      this.vault.restoreEntrySnapshot(storedArtifact.record.artifactId, null);
      return {
        ok: true,
        draft: structuredClone(nextDraft),
        diff,
        stagedArtifactEntry,
        stagedSupersededArtifactEntry,
      };
    }

    this.publishRedraftedDraft(
      nextDraft,
      stagedArtifactEntry,
      stagedSupersededArtifactEntry,
    );

    return {
      ok: true,
      draft: structuredClone(nextDraft),
      diff,
      stagedArtifactEntry,
      stagedSupersededArtifactEntry,
    };
  }

  publishRedraftedDraft(
    draft: ManagedDeliverableDraft,
    stagedArtifactEntry?: StoredArtifactEntry | null,
    stagedSupersededArtifactEntry?: StoredArtifactEntry | null,
  ): void {
    if (stagedArtifactEntry) {
      this.vault.restoreEntrySnapshot(
        stagedArtifactEntry.record.artifactId,
        stagedArtifactEntry,
      );
    }
    if (stagedSupersededArtifactEntry) {
      this.vault.restoreEntrySnapshot(
        stagedSupersededArtifactEntry.record.artifactId,
        stagedSupersededArtifactEntry,
      );
    }
    this.drafts.set(draft.record.draftId, structuredClone(draft));
  }

  /**
   * US-036 / G06: Independent second human sign-off for a specific deliverable version.
   * - Separate from 03->04 release approval.
   * - Enforces G06 SME SoD (two-person default vs explicit single-person dual sequential confirmation).
   * - Enforces version & renderedSha256 binding (old decision cannot be reused if content changed).
   * - Guarantees externalDistributionForbidden=true (zero customer messages emitted).
   */
  acceptDeliverableVersion(
    input: AcceptDeliverableVersionInput,
  ): AcceptDeliverableVersionResult {
    const draft = this.drafts.get(input.draftId);
    if (!draft || !this.canActorAccessDraft(input.actor, draft)) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    if (
      input.projectId !== undefined &&
      input.projectId !== draft.record.projectId
    ) {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_SCOPE_MISMATCH',
        message: `projectId (${input.projectId}) 与目标交付件归属项目不匹配，禁止越界核准`,
      };
    }

    if (
      input.expectedPolicyEpoch !== undefined &&
      input.expectedPolicyEpoch !== draft.record.policyEpoch
    ) {
      return {
        ok: false,
        status: 412,
        code: 'STALE_POLICY_EPOCH',
        message: `策略纪元不匹配（当前 ${draft.record.policyEpoch}，提交为 ${input.expectedPolicyEpoch}）`,
      };
    }

    // Codex P0-04 + Grok P1-7: Strictly require explicit expectedControlEpoch (fail-closed even at epoch 1!)
    if (
      input.expectedControlEpoch === undefined ||
      !Number.isInteger(input.expectedControlEpoch) ||
      input.expectedControlEpoch < 1
    ) {
      return {
        ok: false,
        status: 422,
        code: 'CONTROL_EPOCH_REQUIRED',
        message: '必须显式提供有效的 expectedControlEpoch 才可执行核准落库',
      };
    }

    const effectiveControlEpoch = input.currentControlEpoch ?? 1;
    if (
      effectiveControlEpoch > input.expectedControlEpoch ||
      input.expectedControlEpoch !== effectiveControlEpoch
    ) {
      return {
        ok: false,
        status: 409,
        code: 'CONTROL_EPOCH_REVOKED',
        message: `控制纪元已变化或已撤权（当前 ${effectiveControlEpoch}，提交为 ${input.expectedControlEpoch}）`,
      };
    }

    if (draft.record.status === 'invalidated') {
      return {
        ok: false,
        status: 409,
        code: 'DRAFT_INVALIDATED',
        message: '交付件已失效，禁止核准，请重新完成 03 查证与放行',
      };
    }

    if (draft.record.status === 'approved_internal_only') {
      return {
        ok: false,
        status: 409,
        code: 'DRAFT_ALREADY_APPROVED',
        message: `版本 v${draft.record.version} 已完成内部核准`,
      };
    }

    // Codex P0-03 + Grok P1-11: Returned draft MUST be redrafted to v(N+1) before approval!
    if (draft.record.status === 'returned_for_revision') {
      return {
        ok: false,
        status: 409,
        code: 'DRAFT_RETURNED_FOR_REVISION',
        message: `版本 v${draft.record.version} 已退回修订，禁止对同一版本直接核准，请先重起稿生成新版本`,
      };
    }

    if (input.ifMatchVersion !== draft.record.version) {
      return {
        ok: false,
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match version mismatch: expected v${draft.record.version}`,
      };
    }

    if (
      !constantTimeSha256Equals(
        input.expectedRenderedSha256,
        draft.record.renderedSha256,
      )
    ) {
      return {
        ok: false,
        status: 412,
        code: 'DIGEST_MISMATCH',
        message:
          '稿件渲染摘要已变化，旧审核决定不可复用，请核对最新正文后重新核准',
      };
    }

    const managedRel = this.releaseStore.releases.get(draft.record.releaseId);
    if (!managedRel) {
      return {
        ok: false,
        status: 409,
        code: 'FORGED_OR_INVALID_RELEASE',
        message: '关联素材放行记录缺失，无法核准',
      };
    }

    const now = input.approvedAt ?? new Date().toISOString();
    const verify = this.releaseStore.verifyReleaseForStage04({
      tenantId: draft.record.tenantId,
      projectId: draft.record.projectId,
      opportunityId: draft.record.opportunityId,
      releaseId: draft.record.releaseId,
      threeFieldValueDigest: managedRel.record.threeFieldValueDigest,
      approvedFields: managedRel.record.fields,
      policyEpoch: draft.record.policyEpoch,
      evidenceVersion: draft.record.evidenceVersion,
      now,
    });

    if (!verify.valid) {
      return {
        ok: false,
        status: verify.code === 'INVALID_TIMESTAMP' ? 422 : 409,
        code:
          verify.code === 'INVALID_TIMESTAMP'
            ? 'INVALID_RENDER_INPUT'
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

    // G06 SME Separation of Duties: reviewer signing deliverable vs release approver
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

    const decisionId = `dec_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const receiptId = `appr_rcpt_${randomUUID().replace(/-/g, '').slice(0, 14)}`;

    const stagedDraft = structuredClone(draft);
    stagedDraft.record.status = 'approved_internal_only';
    stagedDraft.record.reviewerActorId = input.actor.actorId;
    stagedDraft.record.updatedAt = now;
    stagedDraft.approvalDecision = {
      decisionId,
      receiptId,
      reviewerActorId: input.actor.actorId,
      approverActorId: managedRel.record.approverId,
      sodMode: sod.mode,
      selfReviewMarker: sod.auditTrail.selfReviewMarker,
      approvedVersion: stagedDraft.record.version,
      approvedRenderedSha256: stagedDraft.record.renderedSha256,
      controlEpoch: effectiveControlEpoch,
      approvedAt: now,
    };

    const approvalReceipt: ServerApprovalReceipt = {
      receiptId,
      tenantId: stagedDraft.record.tenantId,
      projectId: stagedDraft.record.projectId,
      opportunityId: stagedDraft.record.opportunityId,
      resourceType: 'deliverable_draft',
      resourceId: stagedDraft.record.draftId,
      releaseId: stagedDraft.record.releaseId,
      version: stagedDraft.record.version,
      expectedRenderedSha256: stagedDraft.record.renderedSha256,
      approverActorId: managedRel.record.approverId,
      reviewerActorId: input.actor.actorId,
      sodMode: sod.mode,
      selfReviewMarker: sod.auditTrail.selfReviewMarker,
      policyEpoch: stagedDraft.record.policyEpoch,
      controlEpoch: effectiveControlEpoch,
      operationId: input.operationId ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      recordedAt: now,
    };

    let stagedArtifactEntry: StoredArtifactEntry | null = null;
    if (stagedDraft.record.artifactId) {
      const existingArt = this.vault.getEntrySnapshot(
        stagedDraft.record.artifactId,
      );
      if (existingArt) {
        stagedArtifactEntry = structuredClone(existingArt);
        stagedArtifactEntry.record.approvalStatus = 'approved_internal_only';
        stagedArtifactEntry.originalReleaseEpoch = Math.max(
          stagedArtifactEntry.originalReleaseEpoch,
          effectiveControlEpoch,
        );
        stagedArtifactEntry.controlEpoch = Math.max(
          stagedArtifactEntry.controlEpoch,
          effectiveControlEpoch,
        );
      }
    }

    // Codex P0-02 + Grok P1-1: Commit-Before-Publish — do NOT mutate live maps when stageOnly=true!
    if (input.stageOnly) {
      return {
        ok: true,
        draft: stagedDraft,
        approvalReceipt,
        stagedArtifactEntry,
      };
    }

    this.publishApprovedDraft(stagedDraft, approvalReceipt, stagedArtifactEntry);
    return {
      ok: true,
      draft: structuredClone(stagedDraft),
      approvalReceipt: structuredClone(approvalReceipt),
      stagedArtifactEntry,
    };
  }

  publishApprovedDraft(
    draft: ManagedDeliverableDraft,
    approvalReceipt: ServerApprovalReceipt,
    stagedArtifactEntry?: StoredArtifactEntry | null,
  ): void {
    this.drafts.set(draft.record.draftId, structuredClone(draft));
    this.approvalReceipts.set(
      approvalReceipt.receiptId,
      structuredClone(approvalReceipt),
    );
    if (stagedArtifactEntry) {
      this.vault.restoreEntrySnapshot(
        stagedArtifactEntry.record.artifactId,
        stagedArtifactEntry,
      );
    } else if (draft.record.artifactId) {
      this.vault.updateArtifactApprovalStatus({
        artifactId: draft.record.artifactId,
        approvalStatus: 'approved_internal_only',
        originalReleaseEpoch: approvalReceipt.controlEpoch,
        controlEpoch: approvalReceipt.controlEpoch,
      });
    }
  }

  /**
   * Hard external-send prohibition guard (US-036 / US-037).
   */
  attemptExternalSend(draftId: string): ExternalSendBlockedResult {
    return {
      ok: false,
      status: 403,
      code: 'EXTERNAL_SEND_FORBIDDEN',
      message: `禁止外发（仅内部签收）：交付件 ${draftId} 严禁对外发送客户或自动分享`,
      externalMessagesSent: 0,
    };
  }

  getDiffForDraft(draftId: string): DeliverableVersionDiff | null {
    const current = this.drafts.get(draftId);
    if (!current || !current.priorDraftId) return null;
    const previous = this.drafts.get(current.priorDraftId);
    if (!previous) return null;
    return computeDraftDiff(
      previous.record,
      current.record,
      previous.record.returnReason,
    );
  }

  captureDraftSnapshot(draftId: string): ManagedDeliverableDraft | null {
    const existing = this.drafts.get(draftId);
    return existing ? structuredClone(existing) : null;
  }

  restoreDraftSnapshot(
    draftId: string,
    snapshot: ManagedDeliverableDraft | null,
    receiptIdToDelete?: string | null,
  ): void {
    if (snapshot) {
      this.drafts.set(draftId, structuredClone(snapshot));
    } else {
      this.drafts.delete(draftId);
    }
    if (receiptIdToDelete) {
      this.approvalReceipts.delete(receiptIdToDelete);
    }
  }

  invalidateByOpportunity(
    opportunityId: string,
    reason: string,
    invalidatedAt: string,
  ): string[] {
    const ids: string[] = [];
    for (const draft of this.drafts.values()) {
      if (draft.record.opportunityId === opportunityId) {
        draft.record.status = 'invalidated';
        draft.record.returnReason = reason;
        draft.record.updatedAt = invalidatedAt;
        draft.approvalDecision = null;
        ids.push(draft.record.draftId);
      }
    }
    return ids.sort();
  }

  invalidateByRelease(
    releaseId: string,
    reason: string,
    invalidatedAt: string,
  ): string[] {
    const ids: string[] = [];
    for (const draft of this.drafts.values()) {
      if (draft.record.releaseId === releaseId) {
        draft.record.status = 'invalidated';
        draft.record.returnReason = reason;
        draft.record.updatedAt = invalidatedAt;
        draft.approvalDecision = null;
        ids.push(draft.record.draftId);
      }
    }
    return ids.sort();
  }

  hydrateFromPersisted(
    drafts: readonly ManagedDeliverableDraft[],
    receipts: readonly ServerApprovalReceipt[] = [],
  ): void {
    for (const draft of drafts) {
      this.drafts.set(draft.record.draftId, structuredClone(draft));
    }
    for (const receipt of receipts) {
      this.approvalReceipts.set(receipt.receiptId, structuredClone(receipt));
    }
  }
}

declare global {
  var __opcorbitDeliverableStore: DeliverableStore | undefined;
}

export function getDeliverableStore(): DeliverableStore {
  if (!globalThis.__opcorbitDeliverableStore) {
    globalThis.__opcorbitDeliverableStore = new DeliverableStore(
      getReleaseStore(),
      getArtifactVault(),
    );
  }
  return globalThis.__opcorbitDeliverableStore;
}

export function resetDeliverableStore(
  releaseStore: ReleaseStore = getReleaseStore(),
  vault: ArtifactVaultService = getArtifactVault(),
): DeliverableStore {
  globalThis.__opcorbitDeliverableStore = new DeliverableStore(
    releaseStore,
    vault,
  );
  return globalThis.__opcorbitDeliverableStore;
}

export function generateBrandOnePager04(
  input: GenerateBrandOnePagerInput,
  store: DeliverableStore = getDeliverableStore(),
): GenerateBrandOnePagerResult {
  return store.generateBrandOnePager04(input);
}

export function returnForRevision(
  input: ReturnForRevisionInput,
  store: DeliverableStore = getDeliverableStore(),
): ReturnForRevisionResult {
  return store.returnForRevision(input);
}

export function acceptDeliverableVersion(
  input: AcceptDeliverableVersionInput,
  store: DeliverableStore = getDeliverableStore(),
): AcceptDeliverableVersionResult {
  return store.acceptDeliverableVersion(input);
}
