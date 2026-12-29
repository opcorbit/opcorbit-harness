import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Actor } from '@contracts/identity';
import type { UniformNotFoundError } from '@contracts/http-sse';
import {
  DeliverableAnnotationSchema,
  DeliverableSuiteRetrievalSchema,
  type DeliverableAnnotation,
  type DeliverableSuiteRetrieval,
} from '@contracts/extended-w3';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  constantTimeSha256Equals,
  constantWorkLookup,
  sha256Bytes,
} from '@/domain/releases';
import { getArtifactVault, type ArtifactVaultService } from './vault-service';

/**
 * Wave 3 · Slot 4 — P3: Read-Only File/Screenshot Review, Immutable Anchor
 * Annotations & Version-Consistent Deliverable Suite Retrieval
 *
 * Covered User Stories:
 * - US-074: Screenshot question & follow-up revision (strictly read-only; original tool executes mutations)
 * - US-082: File & revision result review (strictly read-only; original tool executes mutations)
 * - US-125: Deliverable anchor annotation pinned to immutable content offset/hash;
 *           revision invalidating anchor -> `ANCHOR_LOST_RESELECT_REQUIRED`, forcing
 *           explicit re-selection & versioned re-sign before approval!
 * - US-127: Bundled deliverable suite retrieval verifying every artifact in the
 *           delivery bundle shares the exact same approved version (`bundleVersionConsistent: true`).
 */

export const P3_READ_ONLY_NOTICE =
  '只读审阅与批注模式：本系统仅保存定位批注与复核建议，任何文件或截图修改均须回到原工具执行。' as const;

export const MediaKindSchema = z.enum([
  'document_text',
  'screenshot_region',
  'pdf_page',
]);

export type MediaKind = z.infer<typeof MediaKindSchema>;

export const ContentAnchorOffsetSchema = z
  .object({
    startOffset: z.number().int().nonnegative(),
    endOffset: z.number().int().positive(),
    excerptText: z.string().min(1).max(1000),
    excerptSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .superRefine((val, ctx) => {
    if (val.endOffset <= val.startOffset) {
      ctx.addIssue({
        code: 'custom',
        path: ['endOffset'],
        message: 'endOffset must be strictly greater than startOffset',
      });
    }
  });

export type ContentAnchorOffset = z.infer<typeof ContentAnchorOffsetSchema>;

export const ScreenshotRegionSchema = z.object({
  x: z.number().nonnegative(),
  y: z.number().nonnegative(),
  width: z.number().positive(),
  height: z.number().positive(),
  regionDigestSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export type ScreenshotRegion = z.infer<typeof ScreenshotRegionSchema>;

export interface DeliverableTargetRecord {
  deliverableId: string;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  releaseId: string;
  title: string;
  mediaKind: MediaKind;
  artifactVersion: number;
  artifactSha256: string;
  contentUtf8: string;
  screenshotRegions: Record<string, string>; // bbox selector -> region digest
  originalToolId: string;
  readOnlyInHarness: true;
  visibleToOperator: boolean;
  recordVersion: number;
  updatedAt: string;
}

export interface ManagedAnnotationRecord {
  record: DeliverableAnnotation;
  recordVersion: number;
  contentAnchor: ContentAnchorOffset | null;
  screenshotRegion: ScreenshotRegion | null;
  originalToolId: string;
  reviewReadOnly: true;
  directFileMutationForbidden: true;
  originalToolExecutesMutation: true;
  lostAnchorReason: string | null;
  resignedAt: string | null;
  resignedByActorId: string | null;
  resignDigestSha256: string | null;
  followUpQuestions: Array<{
    questionId: string;
    authorActorId: string;
    questionText: string;
    handbackInstructionForOriginalTool: string;
    createdAt: string;
  }>;
  visibleToOperator: boolean;
}

export interface ReadOnlyMediaReviewRecord {
  reviewId: string;
  tenantId: string;
  projectId: string;
  deliverableId: string;
  usId: 'US-074' | 'US-082';
  mediaKind: MediaKind;
  originalToolId: string;
  reviewReadOnly: true;
  directFileMutationForbidden: true;
  originalToolExecutesMutation: true;
  artifactVersion: number;
  artifactSha256: string;
  previousArtifactSha256: string | null;
  anchorSelector: string;
  questionOrFinding: string;
  handbackInstructionForOriginalTool: string;
  revisionVerifiedStatus: 'question_logged' | 'revision_observed_read_only' | 'follow_up_needed';
  authorActorId: string;
  recordVersion: number;
  visibleToOperator: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SuiteBundleMember {
  artifactId: string;
  artifactKind: 'brand_onepager_04' | 'evidence_export' | 'audit_pack' | 'companion_file';
  version: number;
  evidenceVersion: number;
  policyEpoch: number;
  sha256Digest: string;
  byteLength: number;
  approvalStatus:
    | 'draft_pending_review'
    | 'approved_internal_only'
    | 'returned_for_revision'
    | 'invalidated';
}

export interface ManagedDeliverableSuite {
  suite: DeliverableSuiteRetrieval;
  approvedVersion: number;
  evidenceVersion: number;
  policyEpoch: number;
  bundleVersionConsistent: true;
  artifacts: SuiteBundleMember[];
  visibleToOperator: boolean;
  recordVersion: number;
}

export type P3ErrorCode =
  | 'RESOURCE_NOT_FOUND'
  | 'READ_ONLY_REVIEW_ORIGINAL_TOOL_ONLY'
  | 'INVALID_ANCHOR_OR_DIGEST'
  | 'ANCHOR_LOST_RESELECT_REQUIRED'
  | 'ANCHOR_NOT_LOST'
  | 'RESIGN_CONFIRMATION_REQUIRED'
  | 'VERSION_MISMATCH'
  | 'BUNDLE_VERSION_INCONSISTENT'
  | 'BUNDLE_UNAPPROVED_OR_EMPTY'
  | 'DELIVERABLE_APPROVAL_BLOCKED_BY_LOST_ANCHOR';

export type P3ServiceResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: 404;
      code: 'RESOURCE_NOT_FOUND';
      error: UniformNotFoundError;
      serializedBody: string;
    }
  | {
      ok: false;
      status: 403 | 409 | 412 | 422;
      code: Exclude<P3ErrorCode, 'RESOURCE_NOT_FOUND'>;
      message: string;
      details?: Record<string, unknown>;
    };

export interface CreateAnnotationInput {
  actor: Actor;
  deliverableId: string;
  mediaKind: MediaKind;
  anchorSelector: string;
  commentText: string;
  contentOffset?: {
    startOffset: number;
    endOffset: number;
  };
  screenshotRegion?: {
    x: number;
    y: number;
    width: number;
    height: number;
    regionDigestSha256?: string;
  };
  attemptDirectMutation?: boolean;
  executeInAppMutation?: boolean;
  requestId?: string;
  now?: string;
}

export interface CreateMediaReviewInput {
  actor: Actor;
  deliverableId: string;
  usId: 'US-074' | 'US-082';
  mediaKind: MediaKind;
  anchorSelector: string;
  questionOrFinding: string;
  handbackInstructionForOriginalTool: string;
  previousArtifactSha256?: string | null;
  revisionVerifiedStatus?: ReadOnlyMediaReviewRecord['revisionVerifiedStatus'];
  attemptDirectMutation?: boolean;
  executeInAppMutation?: boolean;
  requestId?: string;
  now?: string;
}

export interface ReviseDeliverableVersionInput {
  actor: Actor;
  deliverableId: string;
  newVersion: number;
  newContentUtf8: string;
  updatedScreenshotRegions?: Record<string, string>;
  originalToolRevisionRef: string;
  requestId?: string;
  now?: string;
}

export interface ReviseDeliverableVersionOutput {
  deliverable: DeliverableTargetRecord;
  recheckedAnnotationsCount: number;
  lostAnchorAnnotationIds: string[];
  preservedAnnotationIds: string[];
  approvalBlockedByLostAnchors: boolean;
  errorCodeIfBlocked: 'ANCHOR_LOST_RESELECT_REQUIRED' | null;
}

export interface ReselectAndResignInput {
  actor: Actor;
  annotationId: string;
  newAnchorSelector: string;
  contentOffset?: {
    startOffset: number;
    endOffset: number;
  };
  screenshotRegion?: {
    x: number;
    y: number;
    width: number;
    height: number;
    regionDigestSha256?: string;
  };
  updatedCommentText?: string;
  expectedDeliverableVersion: number;
  resignConfirmed: boolean;
  requestId?: string;
  now?: string;
}

export interface AppendFollowUpQuestionInput {
  actor: Actor;
  annotationId: string;
  questionText: string;
  handbackInstructionForOriginalTool: string;
  attemptDirectMutation?: boolean;
  requestId?: string;
  now?: string;
}

export interface RegisterOrRetrieveSuiteInput {
  actor: Actor;
  suiteId?: string;
  opportunityId: string;
  releaseId: string;
  projectId: string;
  artifacts?: SuiteBundleMember[];
  visibleToOperator?: boolean;
  requestId?: string;
  now?: string;
}

export function computeTextSha256(text: string): string {
  return sha256Bytes(new TextEncoder().encode(text));
}

export function formatOffsetAnchorSelector(
  startOffset: number,
  endOffset: number,
  excerptSha256: string,
): string {
  return `offset:${startOffset}..${endOffset}#sha256:${excerptSha256.slice(0, 16)}`;
}

export function formatBboxAnchorSelector(
  x: number,
  y: number,
  width: number,
  height: number,
): string {
  return `bbox:${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)}`;
}

export function computeSuiteBundleDigest(artifacts: SuiteBundleMember[]): string {
  const canonical = [...artifacts]
    .sort((a, b) => a.artifactId.localeCompare(b.artifactId))
    .map(
      (a) =>
        `${a.artifactId}:v${a.version}:ev${a.evidenceVersion}:ep${a.policyEpoch}:${a.sha256Digest}`,
    )
    .join('|');
  return computeTextSha256(canonical);
}

function requiresAnchorResign(annotation: DeliverableAnnotation): boolean {
  return (
    annotation.anchorStatus === 'anchor_lost_reselect_required' ||
    annotation.versionedResignRequired
  );
}

function buildDummyDeliverable(): DeliverableTargetRecord {
  const content = 'placeholder-deliverable';
  return {
    deliverableId: 'deliv_dummy_000',
    tenantId: 'tenant_dummy_000',
    projectId: 'proj_dummy_000',
    opportunityId: 'opp_dummy_000',
    releaseId: 'rel_dummy_000',
    title: 'placeholder',
    mediaKind: 'document_text',
    artifactVersion: 1,
    artifactSha256: computeTextSha256(content),
    contentUtf8: content,
    screenshotRegions: {},
    originalToolId: 'external-editor',
    readOnlyInHarness: true,
    visibleToOperator: false,
    recordVersion: 1,
    updatedAt: '2026-12-28T00:00:00.000Z',
  };
}

function buildDummyAnnotation(): ManagedAnnotationRecord {
  const sha = '0'.repeat(64);
  return {
    record: {
      annotationId: 'ann_dummy_000',
      tenantId: 'tenant_dummy_000',
      projectId: 'proj_dummy_000',
      deliverableId: 'deliv_dummy_000',
      artifactVersion: 1,
      artifactSha256: sha,
      mediaKind: 'document_text',
      anchorSelector: 'offset:0..1',
      anchorStatus: 'attached',
      requiresReselectOnLostAnchor: true,
      versionedResignRequired: false,
      commentText: 'placeholder',
      authorActorId: 'dummy_actor',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
    },
    recordVersion: 1,
    contentAnchor: null,
    screenshotRegion: null,
    originalToolId: 'external-editor',
    reviewReadOnly: true,
    directFileMutationForbidden: true,
    originalToolExecutesMutation: true,
    lostAnchorReason: null,
    resignedAt: null,
    resignedByActorId: null,
    resignDigestSha256: null,
    followUpQuestions: [],
    visibleToOperator: false,
  };
}

export class AnnotationsP3Service {
  private readonly deliverables = new Map<string, DeliverableTargetRecord>();
  private readonly annotations = new Map<string, ManagedAnnotationRecord>();
  private readonly mediaReviews = new Map<string, ReadOnlyMediaReviewRecord>();
  private readonly suites = new Map<string, ManagedDeliverableSuite>();
  private readonly dummyDeliverable = buildDummyDeliverable();
  private readonly dummyAnnotation = buildDummyAnnotation();
  private boardVersion = 1;

  constructor(private readonly vault: ArtifactVaultService = getArtifactVault()) {
    this.seedFromFixtures();
  }

  getBoardVersion(): number {
    return this.boardVersion;
  }

  private bumpBoardVersion(): number {
    this.boardVersion += 1;
    return this.boardVersion;
  }

  private seedFromFixtures(): void {
    const fixtures = loadSyntheticFixtures();
    const seedNow = '2026-12-28T01:00:00.000Z';

    for (const opp of Object.values(fixtures.opportunities)) {
      const primaryRel = opp.releases[0];
      const primaryArt = opp.artifacts[0];
      if (!primaryRel || !primaryArt) continue;

      const deliverableId = `deliv_${opp.opportunityId}`;
      const contentUtf8 = [
        `# ${primaryRel.serviceName}（内部审阅单页）`,
        `范围边界：${primaryRel.deliverableScope}`,
        `所需输入：${primaryRel.requiredInputs.join('、')}`,
        `合规水印：仅内部审阅，禁止直接外发客户，原始编辑请在原工具完成。`,
      ].join('\n');
      const artifactSha256 = computeTextSha256(contentUtf8);
      const regionSelector = formatBboxAnchorSelector(24, 48, 360, 120);
      const regionDigest = computeTextSha256(
        `${deliverableId}:v${primaryArt.version}:${regionSelector}`,
      );

      this.deliverables.set(deliverableId, {
        deliverableId,
        tenantId: opp.tenantId,
        projectId: opp.projectId,
        opportunityId: opp.opportunityId,
        releaseId: primaryRel.releaseId,
        title: `${primaryRel.serviceName} 审阅交付件`,
        mediaKind: 'document_text',
        artifactVersion: primaryArt.version,
        artifactSha256,
        contentUtf8,
        screenshotRegions: {
          [regionSelector]: regionDigest,
        },
        originalToolId: 'opcorbit-original-doc-editor',
        readOnlyInHarness: true,
        visibleToOperator: primaryArt.visibleToOperator,
        recordVersion: 1,
        updatedAt: seedNow,
      });

      // Seed one attached anchor annotation on Alpha so UI/tests have immediate data
      if (opp.opportunityId === 'opp_alpha_001') {
        const excerptStart = contentUtf8.indexOf('范围边界：');
        const excerptEnd = contentUtf8.indexOf('\n', excerptStart);
        const excerptText = contentUtf8.slice(excerptStart, excerptEnd);
        const excerptSha256 = computeTextSha256(excerptText);
        const anchorSelector = formatOffsetAnchorSelector(
          excerptStart,
          excerptEnd,
          excerptSha256,
        );

        const annRecord = DeliverableAnnotationSchema.parse({
          annotationId: 'ann_alpha_seed_001',
          tenantId: opp.tenantId,
          projectId: opp.projectId,
          deliverableId,
          artifactVersion: primaryArt.version,
          artifactSha256,
          mediaKind: 'document_text',
          anchorSelector,
          anchorStatus: 'attached',
          requiresReselectOnLostAnchor: true,
          versionedResignRequired: false,
          commentText: '请确认范围边界中已明确写出不含未实测报价，修改请在原文档工具中执行。',
          authorActorId: 'reviewer_b',
          createdAt: seedNow,
          updatedAt: seedNow,
        });

        this.annotations.set(annRecord.annotationId, {
          record: annRecord,
          recordVersion: 1,
          contentAnchor: {
            startOffset: excerptStart,
            endOffset: excerptEnd,
            excerptText,
            excerptSha256,
          },
          screenshotRegion: null,
          originalToolId: 'opcorbit-original-doc-editor',
          reviewReadOnly: true,
          directFileMutationForbidden: true,
          originalToolExecutesMutation: true,
          lostAnchorReason: null,
          resignedAt: null,
          resignedByActorId: null,
          resignDigestSha256: null,
          followUpQuestions: [],
          visibleToOperator: primaryArt.visibleToOperator,
        });

        // Seed a consistent companion deliverable suite for Alpha (US-127)
        const suiteMembers: SuiteBundleMember[] = [
          {
            artifactId: primaryArt.artifactId,
            artifactKind: primaryArt.artifactKind,
            version: primaryArt.version,
            evidenceVersion: primaryArt.evidenceVersion,
            policyEpoch: primaryArt.policyEpoch,
            sha256Digest: artifactSha256,
            byteLength: new TextEncoder().encode(contentUtf8).byteLength,
            approvalStatus: 'approved_internal_only',
          },
          {
            artifactId: `${primaryArt.artifactId}_checklist`,
            artifactKind: 'audit_pack',
            version: primaryArt.version,
            evidenceVersion: primaryArt.evidenceVersion,
            policyEpoch: primaryArt.policyEpoch,
            sha256Digest: computeTextSha256(
              `checklist:${primaryRel.releaseId}:v${primaryArt.version}`,
            ),
            byteLength: 256,
            approvalStatus: 'approved_internal_only',
          },
        ];
        const suiteId = `suite_${opp.opportunityId}_${primaryRel.releaseId}`;
        const suiteRecord = DeliverableSuiteRetrievalSchema.parse({
          suiteId,
          tenantId: opp.tenantId,
          projectId: opp.projectId,
          opportunityId: opp.opportunityId,
          releaseId: primaryRel.releaseId,
          artifactIds: suiteMembers.map((m) => m.artifactId),
          suiteDigestSha256: computeSuiteBundleDigest(suiteMembers),
          retrievedAt: seedNow,
        });
        this.suites.set(suiteId, {
          suite: suiteRecord,
          approvedVersion: primaryArt.version,
          evidenceVersion: primaryArt.evidenceVersion,
          policyEpoch: primaryArt.policyEpoch,
          bundleVersionConsistent: true,
          artifacts: suiteMembers,
          visibleToOperator: primaryArt.visibleToOperator,
          recordVersion: 1,
        });
      }
    }
  }

  private canActorAccess(
    actor: Actor,
    tenantId: string,
    projectId: string,
    visibleToOperator: boolean,
  ): boolean {
    if (!actor.active) return false;
    if (actor.tenantId !== tenantId) return false;
    if (!actor.allowedProjectIds.includes(projectId)) return false;
    if (!visibleToOperator && actor.role !== 'sme_owner') return false;
    return true;
  }

  listAuthorizedDeliverables(actor: Actor): DeliverableTargetRecord[] {
    const out: DeliverableTargetRecord[] = [];
    for (const d of this.deliverables.values()) {
      if (this.canActorAccess(actor, d.tenantId, d.projectId, d.visibleToOperator)) {
        out.push(structuredClone(d));
      }
    }
    return out.sort((a, b) => a.deliverableId.localeCompare(b.deliverableId));
  }

  listAuthorizedAnnotations(
    actor: Actor,
    deliverableId?: string,
  ): ManagedAnnotationRecord[] {
    const out: ManagedAnnotationRecord[] = [];
    for (const entry of this.annotations.values()) {
      if (
        deliverableId &&
        entry.record.deliverableId !== deliverableId
      ) {
        continue;
      }
      if (
        this.canActorAccess(
          actor,
          entry.record.tenantId,
          entry.record.projectId,
          entry.visibleToOperator,
        )
      ) {
        out.push(structuredClone(entry));
      }
    }
    return out.sort((a, b) =>
      a.record.annotationId.localeCompare(b.record.annotationId),
    );
  }

  listAuthorizedMediaReviews(
    actor: Actor,
    deliverableId?: string,
  ): ReadOnlyMediaReviewRecord[] {
    const out: ReadOnlyMediaReviewRecord[] = [];
    for (const rev of this.mediaReviews.values()) {
      if (deliverableId && rev.deliverableId !== deliverableId) continue;
      if (
        this.canActorAccess(
          actor,
          rev.tenantId,
          rev.projectId,
          rev.visibleToOperator,
        )
      ) {
        out.push(structuredClone(rev));
      }
    }
    return out.sort((a, b) => a.reviewId.localeCompare(b.reviewId));
  }

  listAuthorizedSuites(actor: Actor): ManagedDeliverableSuite[] {
    const out: ManagedDeliverableSuite[] = [];
    for (const entry of this.suites.values()) {
      if (
        this.canActorAccess(
          actor,
          entry.suite.tenantId,
          entry.suite.projectId,
          entry.visibleToOperator,
        )
      ) {
        out.push(structuredClone(entry));
      }
    }
    return out.sort((a, b) => a.suite.suiteId.localeCompare(b.suite.suiteId));
  }

  getAnnotationConstantWork(
    actor: Actor,
    annotationId: string,
    requestId: string = `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
  ): P3ServiceResult<ManagedAnnotationRecord> {
    const lookup = constantWorkLookup<ManagedAnnotationRecord>({
      targetId: annotationId,
      requestId,
      entries: this.annotations.entries(),
      fallbackRecord: this.dummyAnnotation,
      isAuthorized: (candidate) =>
        this.canActorAccess(
          actor,
          candidate.record.tenantId,
          candidate.record.projectId,
          candidate.visibleToOperator,
        ),
    });

    if (!lookup.foundAndAuthorized) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        error: lookup.error,
        serializedBody: lookup.serializedBody,
      };
    }

    return {
      ok: true,
      data: structuredClone(lookup.value),
    };
  }

  /**
   * US-074 & US-082: Strictly read-only screenshot question & file revision review.
   * Rejects any direct mutation attempt (`403 READ_ONLY_REVIEW_ORIGINAL_TOOL_ONLY`).
   */
  createReadOnlyMediaReview(
    input: CreateMediaReviewInput,
  ): P3ServiceResult<ReadOnlyMediaReviewRecord> {
    if (input.attemptDirectMutation || input.executeInAppMutation) {
      return {
        ok: false,
        status: 403,
        code: 'READ_ONLY_REVIEW_ORIGINAL_TOOL_ONLY',
        message:
          '文件与截图审阅严格只读：禁止在系统内直接修改原文件，请由原工具执行修改后重新提交审阅',
      };
    }

    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const lookup = constantWorkLookup<DeliverableTargetRecord>({
      targetId: input.deliverableId,
      requestId,
      entries: this.deliverables.entries(),
      fallbackRecord: this.dummyDeliverable,
      isAuthorized: (candidate) =>
        this.canActorAccess(
          input.actor,
          candidate.tenantId,
          candidate.projectId,
          candidate.visibleToOperator,
        ),
    });

    if (!lookup.foundAndAuthorized) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        error: lookup.error,
        serializedBody: lookup.serializedBody,
      };
    }

    const deliv = lookup.value;
    if (
      !input.questionOrFinding.trim() ||
      !input.handbackInstructionForOriginalTool.trim()
    ) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ANCHOR_OR_DIGEST',
        message: '必须提供审阅问题/意见以及原工具可执行修改指引',
      };
    }

    if (
      input.usId === 'US-074' &&
      input.mediaKind === 'screenshot_region' &&
      !input.anchorSelector.startsWith('bbox:')
    ) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ANCHOR_OR_DIGEST',
        message: '截图区域提问必须提供 bbox:x,y,w,h 框选坐标',
      };
    }

    const now = input.now ?? new Date().toISOString();
    const reviewId = `mrev_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const record: ReadOnlyMediaReviewRecord = {
      reviewId,
      tenantId: deliv.tenantId,
      projectId: deliv.projectId,
      deliverableId: deliv.deliverableId,
      usId: input.usId,
      mediaKind: input.mediaKind,
      originalToolId: deliv.originalToolId,
      reviewReadOnly: true,
      directFileMutationForbidden: true,
      originalToolExecutesMutation: true,
      artifactVersion: deliv.artifactVersion,
      artifactSha256: deliv.artifactSha256,
      previousArtifactSha256: input.previousArtifactSha256 ?? null,
      anchorSelector: input.anchorSelector.trim(),
      questionOrFinding: input.questionOrFinding.trim(),
      handbackInstructionForOriginalTool:
        input.handbackInstructionForOriginalTool.trim(),
      revisionVerifiedStatus:
        input.revisionVerifiedStatus ??
        (input.previousArtifactSha256
          ? 'revision_observed_read_only'
          : 'question_logged'),
      authorActorId: input.actor.actorId,
      recordVersion: 1,
      visibleToOperator: deliv.visibleToOperator,
      createdAt: now,
      updatedAt: now,
    };

    this.mediaReviews.set(reviewId, record);
    this.bumpBoardVersion();

    return {
      ok: true,
      data: structuredClone(record),
    };
  }

  /**
   * US-125: Anchor a comment to immutable content offset/hash (or screenshot bbox/digest).
   */
  createAnnotation(
    input: CreateAnnotationInput,
  ): P3ServiceResult<ManagedAnnotationRecord> {
    if (input.attemptDirectMutation || input.executeInAppMutation) {
      return {
        ok: false,
        status: 403,
        code: 'READ_ONLY_REVIEW_ORIGINAL_TOOL_ONLY',
        message:
          '批注模式严格只读，禁止直接改写交付件正文，修改必须交回原工具执行',
      };
    }

    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const lookup = constantWorkLookup<DeliverableTargetRecord>({
      targetId: input.deliverableId,
      requestId,
      entries: this.deliverables.entries(),
      fallbackRecord: this.dummyDeliverable,
      isAuthorized: (candidate) =>
        this.canActorAccess(
          input.actor,
          candidate.tenantId,
          candidate.projectId,
          candidate.visibleToOperator,
        ),
    });

    if (!lookup.foundAndAuthorized) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        error: lookup.error,
        serializedBody: lookup.serializedBody,
      };
    }

    const deliv = lookup.value;
    const now = input.now ?? new Date().toISOString();
    let contentAnchor: ContentAnchorOffset | null = null;
    let screenshotRegion: ScreenshotRegion | null = null;
    let resolvedSelector = input.anchorSelector.trim();

    if (input.mediaKind === 'document_text' || input.mediaKind === 'pdf_page') {
      if (!input.contentOffset) {
        return {
          ok: false,
          status: 422,
          code: 'INVALID_ANCHOR_OR_DIGEST',
          message:
            '文档/PDF 批注必须绑定不可变内容偏移量 (startOffset..endOffset) 与片段摘要',
        };
      }
      const { startOffset, endOffset } = input.contentOffset;
      if (
        !Number.isInteger(startOffset) ||
        !Number.isInteger(endOffset) ||
        startOffset < 0 ||
        endOffset <= startOffset ||
        endOffset > deliv.contentUtf8.length
      ) {
        return {
          ok: false,
          status: 422,
          code: 'INVALID_ANCHOR_OR_DIGEST',
          message: `锚点偏移量越界 (${startOffset}..${endOffset}, length=${deliv.contentUtf8.length})`,
        };
      }
      const excerptText = deliv.contentUtf8.slice(startOffset, endOffset);
      const excerptSha256 = computeTextSha256(excerptText);
      contentAnchor = ContentAnchorOffsetSchema.parse({
        startOffset,
        endOffset,
        excerptText,
        excerptSha256,
      });
      resolvedSelector = formatOffsetAnchorSelector(
        startOffset,
        endOffset,
        excerptSha256,
      );
    } else if (input.mediaKind === 'screenshot_region') {
      if (!input.screenshotRegion) {
        return {
          ok: false,
          status: 422,
          code: 'INVALID_ANCHOR_OR_DIGEST',
          message: '截图批注必须提供有效框选区域坐标 (x, y, width, height)',
        };
      }
      const bboxSelector = formatBboxAnchorSelector(
        input.screenshotRegion.x,
        input.screenshotRegion.y,
        input.screenshotRegion.width,
        input.screenshotRegion.height,
      );
      const digest =
        input.screenshotRegion.regionDigestSha256 ??
        deliv.screenshotRegions[bboxSelector] ??
        computeTextSha256(
          `${deliv.deliverableId}:v${deliv.artifactVersion}:${bboxSelector}`,
        );
      screenshotRegion = ScreenshotRegionSchema.parse({
        x: input.screenshotRegion.x,
        y: input.screenshotRegion.y,
        width: input.screenshotRegion.width,
        height: input.screenshotRegion.height,
        regionDigestSha256: digest,
      });
      deliv.screenshotRegions[bboxSelector] = digest;
      resolvedSelector = `${bboxSelector}#sha256:${digest.slice(0, 16)}`;
    }

    const annotationId = `ann_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const parsed = DeliverableAnnotationSchema.safeParse({
      annotationId,
      tenantId: deliv.tenantId,
      projectId: deliv.projectId,
      deliverableId: deliv.deliverableId,
      artifactVersion: deliv.artifactVersion,
      artifactSha256: deliv.artifactSha256,
      mediaKind: input.mediaKind,
      anchorSelector: resolvedSelector,
      anchorStatus: 'attached',
      requiresReselectOnLostAnchor: true,
      versionedResignRequired: false,
      commentText: input.commentText.trim(),
      authorActorId: input.actor.actorId,
      createdAt: now,
      updatedAt: now,
    });

    if (!parsed.success) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ANCHOR_OR_DIGEST',
        message:
          parsed.error.issues[0]?.message ?? 'Deliverable annotation schema failed',
      };
    }

    const managed: ManagedAnnotationRecord = {
      record: parsed.data,
      recordVersion: 1,
      contentAnchor,
      screenshotRegion,
      originalToolId: deliv.originalToolId,
      reviewReadOnly: true,
      directFileMutationForbidden: true,
      originalToolExecutesMutation: true,
      lostAnchorReason: null,
      resignedAt: null,
      resignedByActorId: null,
      resignDigestSha256: null,
      followUpQuestions: [],
      visibleToOperator: deliv.visibleToOperator,
    };

    this.annotations.set(annotationId, managed);
    this.bumpBoardVersion();

    return {
      ok: true,
      data: structuredClone(managed),
    };
  }

  /**
   * US-125: When the original tool produces a revised deliverable version,
   * re-verify anchors against the new immutable content/hash. Once an anchor
   * is lost, it blocks approval until explicitly re-selected and re-signed,
   * even if its original content or screenshot region matches again.
   */
  reviseDeliverableVersion(
    input: ReviseDeliverableVersionInput,
  ): P3ServiceResult<ReviseDeliverableVersionOutput> {
    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const lookup = constantWorkLookup<DeliverableTargetRecord>({
      targetId: input.deliverableId,
      requestId,
      entries: this.deliverables.entries(),
      fallbackRecord: this.dummyDeliverable,
      isAuthorized: (candidate) =>
        this.canActorAccess(
          input.actor,
          candidate.tenantId,
          candidate.projectId,
          candidate.visibleToOperator,
        ),
    });

    if (!lookup.foundAndAuthorized) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        error: lookup.error,
        serializedBody: lookup.serializedBody,
      };
    }

    const deliv = lookup.value;
    if (!Number.isSafeInteger(input.newVersion) || input.newVersion <= 0) {
      return {
        ok: false,
        status: 409,
        code: 'VERSION_MISMATCH',
        message: '新版本号必须为正安全整数',
      };
    }

    if (input.newVersion <= deliv.artifactVersion) {
      return {
        ok: false,
        status: 409,
        code: 'VERSION_MISMATCH',
        message: `新版本号 v${input.newVersion} 必须大于当前版本 v${deliv.artifactVersion}`,
      };
    }

    if (!input.newContentUtf8 || input.newContentUtf8.trim().length === 0) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ANCHOR_OR_DIGEST',
        message: '修订后交付件内容不能为空',
      };
    }

    const now = input.now ?? new Date().toISOString();
    const newSha256 = computeTextSha256(input.newContentUtf8);

    deliv.artifactVersion = input.newVersion;
    deliv.artifactSha256 = newSha256;
    deliv.contentUtf8 = input.newContentUtf8;
    if (input.updatedScreenshotRegions) {
      deliv.screenshotRegions = { ...input.updatedScreenshotRegions };
    }
    deliv.recordVersion += 1;
    deliv.updatedAt = now;

    const lostAnchorAnnotationIds: string[] = [];
    const preservedAnnotationIds: string[] = [];
    let recheckedCount = 0;

    for (const ann of this.annotations.values()) {
      if (ann.record.deliverableId !== deliv.deliverableId) continue;
      recheckedCount += 1;

      let stillValid = false;

      if (ann.contentAnchor) {
        const { startOffset, endOffset, excerptSha256 } = ann.contentAnchor;
        if (endOffset <= input.newContentUtf8.length) {
          const sliceAtOffset = input.newContentUtf8.slice(startOffset, endOffset);
          const sliceHash = computeTextSha256(sliceAtOffset);
          stillValid = constantTimeSha256Equals(sliceHash, excerptSha256);
        }
      } else if (ann.screenshotRegion) {
        const bboxKey = formatBboxAnchorSelector(
          ann.screenshotRegion.x,
          ann.screenshotRegion.y,
          ann.screenshotRegion.width,
          ann.screenshotRegion.height,
        );
        const newRegionDigest = deliv.screenshotRegions[bboxKey];
        if (newRegionDigest) {
          stillValid = constantTimeSha256Equals(
            newRegionDigest,
            ann.screenshotRegion.regionDigestSha256,
          );
        }
      }

      if (!stillValid) {
        ann.record = DeliverableAnnotationSchema.parse({
          ...ann.record,
          anchorStatus: 'anchor_lost_reselect_required',
          requiresReselectOnLostAnchor: true,
          versionedResignRequired: true,
          updatedAt: now,
        });
        ann.lostAnchorReason = `原工具修订 ${input.originalToolRevisionRef} 升至 v${input.newVersion} 后，原定位片段或区域摘要已变化，触发 ANCHOR_LOST_RESELECT_REQUIRED`;
        ann.recordVersion += 1;
      }

      if (requiresAnchorResign(ann.record)) {
        lostAnchorAnnotationIds.push(ann.record.annotationId);
      } else {
        preservedAnnotationIds.push(ann.record.annotationId);
      }
    }

    this.bumpBoardVersion();

    return {
      ok: true,
      data: {
        deliverable: structuredClone(deliv),
        recheckedAnnotationsCount: recheckedCount,
        lostAnchorAnnotationIds: lostAnchorAnnotationIds.sort(),
        preservedAnnotationIds: preservedAnnotationIds.sort(),
        approvalBlockedByLostAnchors: lostAnchorAnnotationIds.length > 0,
        errorCodeIfBlocked:
          lostAnchorAnnotationIds.length > 0
            ? 'ANCHOR_LOST_RESELECT_REQUIRED'
            : null,
      },
    };
  }

  /**
   * US-125 Approval Gate: blocks approval whenever any annotation on the
   * deliverable has an unresolved lost anchor (`ANCHOR_LOST_RESELECT_REQUIRED`).
   */
  checkDeliverableApprovalGate(
    actor: Actor,
    deliverableId: string,
    requestId: string = `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
  ): P3ServiceResult<{
    deliverableId: string;
    artifactVersion: number;
    approvalReady: true;
    totalAnnotations: number;
    lostAnchorCount: 0;
  }> {
    const lookup = constantWorkLookup<DeliverableTargetRecord>({
      targetId: deliverableId,
      requestId,
      entries: this.deliverables.entries(),
      fallbackRecord: this.dummyDeliverable,
      isAuthorized: (candidate) =>
        this.canActorAccess(
          actor,
          candidate.tenantId,
          candidate.projectId,
          candidate.visibleToOperator,
        ),
    });

    if (!lookup.foundAndAuthorized) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        error: lookup.error,
        serializedBody: lookup.serializedBody,
      };
    }

    const deliv = lookup.value;
    const lostIds: string[] = [];
    let total = 0;
    for (const ann of this.annotations.values()) {
      if (ann.record.deliverableId !== deliv.deliverableId) continue;
      total += 1;
      if (requiresAnchorResign(ann.record)) {
        lostIds.push(ann.record.annotationId);
      }
    }

    if (lostIds.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'ANCHOR_LOST_RESELECT_REQUIRED',
        message: `存在 ${lostIds.length} 条失效锚点批注未重新框选并按版本重签，禁止核准交付件`,
        details: {
          deliverableId: deliv.deliverableId,
          artifactVersion: deliv.artifactVersion,
          lostAnchorAnnotationIds: lostIds.sort(),
        },
      };
    }

    return {
      ok: true,
      data: {
        deliverableId: deliv.deliverableId,
        artifactVersion: deliv.artifactVersion,
        approvalReady: true,
        totalAnnotations: total,
        lostAnchorCount: 0,
      },
    };
  }

  /**
   * US-125: Re-select a lost anchor on the latest deliverable version and
   * complete explicit versioned re-sign (`anchorStatus -> 'reattached'`).
   */
  reselectAndResignAnnotation(
    input: ReselectAndResignInput,
  ): P3ServiceResult<ManagedAnnotationRecord> {
    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const lookup = constantWorkLookup<ManagedAnnotationRecord>({
      targetId: input.annotationId,
      requestId,
      entries: this.annotations.entries(),
      fallbackRecord: this.dummyAnnotation,
      isAuthorized: (candidate) =>
        this.canActorAccess(
          input.actor,
          candidate.record.tenantId,
          candidate.record.projectId,
          candidate.visibleToOperator,
        ),
    });

    if (!lookup.foundAndAuthorized) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        error: lookup.error,
        serializedBody: lookup.serializedBody,
      };
    }

    const ann = lookup.value;
    if (!requiresAnchorResign(ann.record)) {
      return {
        ok: false,
        status: 409,
        code: 'ANCHOR_NOT_LOST',
        message: '该批注锚点当前未失效，无需重选重签',
      };
    }

    if (!input.resignConfirmed) {
      return {
        ok: false,
        status: 422,
        code: 'RESIGN_CONFIRMATION_REQUIRED',
        message: '锚点重选必须附带明确的版本化重签确认 (resignConfirmed: true)',
      };
    }

    const deliv = this.deliverables.get(ann.record.deliverableId);
    if (!deliv) {
      return {
        ok: false,
        status: 409,
        code: 'VERSION_MISMATCH',
        message: '关联交付件不存在',
      };
    }

    if (input.expectedDeliverableVersion !== deliv.artifactVersion) {
      return {
        ok: false,
        status: 412,
        code: 'VERSION_MISMATCH',
        message: `重签版本号不匹配：期望绑定当前最新版本 v${deliv.artifactVersion}，收到 v${input.expectedDeliverableVersion}`,
      };
    }

    let nextContentAnchor: ContentAnchorOffset | null = null;
    let nextScreenshotRegion: ScreenshotRegion | null = null;
    let resolvedSelector = input.newAnchorSelector.trim();

    if (
      ann.record.mediaKind === 'document_text' ||
      ann.record.mediaKind === 'pdf_page'
    ) {
      if (!input.contentOffset) {
        return {
          ok: false,
          status: 422,
          code: 'INVALID_ANCHOR_OR_DIGEST',
          message: '重选文档/PDF 锚点必须提供新的偏移量区间',
        };
      }
      const { startOffset, endOffset } = input.contentOffset;
      if (
        !Number.isInteger(startOffset) ||
        !Number.isInteger(endOffset) ||
        startOffset < 0 ||
        endOffset <= startOffset ||
        endOffset > deliv.contentUtf8.length
      ) {
        return {
          ok: false,
          status: 422,
          code: 'INVALID_ANCHOR_OR_DIGEST',
          message: '新锚点偏移量超出最新交付件内容范围',
        };
      }
      const excerptText = deliv.contentUtf8.slice(startOffset, endOffset);
      const excerptSha256 = computeTextSha256(excerptText);
      nextContentAnchor = ContentAnchorOffsetSchema.parse({
        startOffset,
        endOffset,
        excerptText,
        excerptSha256,
      });
      resolvedSelector = formatOffsetAnchorSelector(
        startOffset,
        endOffset,
        excerptSha256,
      );
    } else if (ann.record.mediaKind === 'screenshot_region') {
      if (!input.screenshotRegion) {
        return {
          ok: false,
          status: 422,
          code: 'INVALID_ANCHOR_OR_DIGEST',
          message: '重选截图锚点必须提供新的框选区域',
        };
      }
      const bboxKey = formatBboxAnchorSelector(
        input.screenshotRegion.x,
        input.screenshotRegion.y,
        input.screenshotRegion.width,
        input.screenshotRegion.height,
      );
      const regionDigest =
        input.screenshotRegion.regionDigestSha256 ??
        deliv.screenshotRegions[bboxKey] ??
        computeTextSha256(
          `${deliv.deliverableId}:v${deliv.artifactVersion}:${bboxKey}`,
        );
      nextScreenshotRegion = ScreenshotRegionSchema.parse({
        x: input.screenshotRegion.x,
        y: input.screenshotRegion.y,
        width: input.screenshotRegion.width,
        height: input.screenshotRegion.height,
        regionDigestSha256: regionDigest,
      });
      deliv.screenshotRegions[bboxKey] = regionDigest;
      resolvedSelector = `${bboxKey}#sha256:${regionDigest.slice(0, 16)}`;
    }

    const now = input.now ?? new Date().toISOString();
    const resignDigestSha256 = computeTextSha256(
      `${ann.record.annotationId}:${deliv.deliverableId}:v${deliv.artifactVersion}:${deliv.artifactSha256}:${resolvedSelector}:${input.actor.actorId}:${now}`,
    );

    ann.record = DeliverableAnnotationSchema.parse({
      ...ann.record,
      artifactVersion: deliv.artifactVersion,
      artifactSha256: deliv.artifactSha256,
      anchorSelector: resolvedSelector,
      anchorStatus: 'reattached',
      requiresReselectOnLostAnchor: true,
      versionedResignRequired: false,
      commentText: input.updatedCommentText?.trim() || ann.record.commentText,
      updatedAt: now,
    });
    ann.contentAnchor = nextContentAnchor;
    ann.screenshotRegion = nextScreenshotRegion;
    ann.lostAnchorReason = null;
    ann.resignedAt = now;
    ann.resignedByActorId = input.actor.actorId;
    ann.resignDigestSha256 = resignDigestSha256;
    ann.recordVersion += 1;
    this.bumpBoardVersion();

    return {
      ok: true,
      data: structuredClone(ann),
    };
  }

  /**
   * US-074 / US-082: Append a read-only follow-up question on an annotation,
   * recording handback instructions for the original tool (never mutating files).
   */
  appendFollowUpQuestion(
    input: AppendFollowUpQuestionInput,
  ): P3ServiceResult<ManagedAnnotationRecord> {
    if (input.attemptDirectMutation) {
      return {
        ok: false,
        status: 403,
        code: 'READ_ONLY_REVIEW_ORIGINAL_TOOL_ONLY',
        message: '追问修正仅输出只读指令，严禁在系统内直接改写源文件',
      };
    }

    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const lookup = constantWorkLookup<ManagedAnnotationRecord>({
      targetId: input.annotationId,
      requestId,
      entries: this.annotations.entries(),
      fallbackRecord: this.dummyAnnotation,
      isAuthorized: (candidate) =>
        this.canActorAccess(
          input.actor,
          candidate.record.tenantId,
          candidate.record.projectId,
          candidate.visibleToOperator,
        ),
    });

    if (!lookup.foundAndAuthorized) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        error: lookup.error,
        serializedBody: lookup.serializedBody,
      };
    }

    if (
      !input.questionText.trim() ||
      !input.handbackInstructionForOriginalTool.trim()
    ) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ANCHOR_OR_DIGEST',
        message: '追问内容与原工具修正说明均不能为空',
      };
    }

    const ann = lookup.value;
    const now = input.now ?? new Date().toISOString();
    ann.followUpQuestions.push({
      questionId: `fq_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      authorActorId: input.actor.actorId,
      questionText: input.questionText.trim(),
      handbackInstructionForOriginalTool:
        input.handbackInstructionForOriginalTool.trim(),
      createdAt: now,
    });
    ann.record = DeliverableAnnotationSchema.parse({
      ...ann.record,
      updatedAt: now,
    });
    ann.recordVersion += 1;
    this.bumpBoardVersion();

    return {
      ok: true,
      data: structuredClone(ann),
    };
  }

  /**
   * US-127: Bundled deliverable suite retrieval.
   * Verifies that EVERY artifact in the bundle:
   * 1. Is authorized for the actor;
   * 2. Has `approvalStatus === 'approved_internal_only'`;
   * 3. Shares the EXACT SAME approved `version`, `evidenceVersion`, and `policyEpoch`
   *    (`bundleVersionConsistent: true`).
   * Fails closed (`409 BUNDLE_VERSION_INCONSISTENT`) if any artifact version diverges!
   */
  verifyAndRetrieveDeliverableSuite(
    input: RegisterOrRetrieveSuiteInput,
  ): P3ServiceResult<ManagedDeliverableSuite> {
    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const visibleToOperator = input.visibleToOperator ?? true;

    if (
      !this.canActorAccess(
        input.actor,
        input.actor.tenantId,
        input.projectId,
        visibleToOperator,
      )
    ) {
      const dummyLookup = constantWorkLookup<DeliverableTargetRecord>({
        targetId: '__force_uniform_404__',
        requestId,
        entries: this.deliverables.entries(),
        fallbackRecord: this.dummyDeliverable,
        isAuthorized: () => false,
      });
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        error: dummyLookup.foundAndAuthorized
          ? {
              ok: false,
              status: 404,
              code: 'RESOURCE_NOT_FOUND',
              message: 'Resource not found',
              requestId,
            }
          : dummyLookup.error,
        serializedBody: dummyLookup.foundAndAuthorized
          ? '{"code":"NOT_FOUND","message":"Resource not found"}'
          : dummyLookup.serializedBody,
      };
    }

    // Resolve bundle artifacts either from caller-supplied bundle or existing vault/suite
    let members: SuiteBundleMember[] = [];
    if (input.artifacts && input.artifacts.length > 0) {
      members = input.artifacts;
    } else {
      // Check registered suite first
      for (const existing of this.suites.values()) {
        if (
          existing.suite.tenantId === input.actor.tenantId &&
          existing.suite.projectId === input.projectId &&
          existing.suite.opportunityId === input.opportunityId &&
          existing.suite.releaseId === input.releaseId
        ) {
          if (
            !this.canActorAccess(
              input.actor,
              existing.suite.tenantId,
              existing.suite.projectId,
              existing.visibleToOperator,
            )
          ) {
            continue;
          }
          members = existing.artifacts;
          break;
        }
      }

      // Fallback to authorized artifacts in vault matching opportunityId + releaseId
      if (members.length === 0) {
        const vaultArtifacts = this.vault
          .listAuthorizedArtifacts(input.actor)
          .filter(
            (a) =>
              a.projectId === input.projectId &&
              a.opportunityId === input.opportunityId &&
              a.releaseId === input.releaseId,
          );
        members = vaultArtifacts.map((a) => ({
          artifactId: a.artifactId,
          artifactKind: a.artifactKind,
          version: a.version,
          evidenceVersion: a.evidenceVersion,
          policyEpoch: a.policyEpoch,
          sha256Digest: a.sha256Digest,
          byteLength: a.byteLength,
          approvalStatus: a.approvalStatus,
        }));
      }
    }

    if (members.length === 0) {
      return {
        ok: false,
        status: 422,
        code: 'BUNDLE_UNAPPROVED_OR_EMPTY',
        message: '未找到匹配的成套交付物，无法打包取回',
      };
    }

    // Verify all artifacts are approved_internal_only
    const unapproved = members.filter(
      (m) => m.approvalStatus !== 'approved_internal_only',
    );
    if (unapproved.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'BUNDLE_UNAPPROVED_OR_EMPTY',
        message: `交付套包包含未核准或已失效文件 (${unapproved.map((u) => u.artifactId).join(', ')})，禁止混装取回`,
        details: {
          bundleVersionConsistent: false,
          unapprovedArtifactIds: unapproved.map((u) => u.artifactId),
        },
      };
    }

    // Strict version consistency check across ALL artifacts in the bundle (US-127)
    const first = members[0]!;
    const mismatched = members.filter(
      (m) =>
        m.version !== first.version ||
        m.evidenceVersion !== first.evidenceVersion ||
        m.policyEpoch !== first.policyEpoch,
    );

    if (mismatched.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'BUNDLE_VERSION_INCONSISTENT',
        message: `成套交付物版本不一致：基准为 v${first.version}/ev${first.evidenceVersion}/ep${first.policyEpoch}，但存在混版产物 (${mismatched.map((m) => `${m.artifactId}@v${m.version}`).join(', ')})`,
        details: {
          bundleVersionConsistent: false,
          expectedVersion: first.version,
          expectedEvidenceVersion: first.evidenceVersion,
          expectedPolicyEpoch: first.policyEpoch,
          mismatchedArtifacts: mismatched.map((m) => ({
            artifactId: m.artifactId,
            version: m.version,
            evidenceVersion: m.evidenceVersion,
            policyEpoch: m.policyEpoch,
          })),
        },
      };
    }

    const now = input.now ?? new Date().toISOString();
    const suiteId =
      input.suiteId ??
      `suite_${input.opportunityId}_${input.releaseId}_v${first.version}`;
    const suiteDigestSha256 = computeSuiteBundleDigest(members);

    const parsedSuite = DeliverableSuiteRetrievalSchema.safeParse({
      suiteId,
      tenantId: input.actor.tenantId,
      projectId: input.projectId,
      opportunityId: input.opportunityId,
      releaseId: input.releaseId,
      artifactIds: [...members]
        .sort((a, b) => a.artifactId.localeCompare(b.artifactId))
        .map((m) => m.artifactId),
      suiteDigestSha256,
      retrievedAt: now,
    });

    if (!parsedSuite.success) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ANCHOR_OR_DIGEST',
        message:
          parsedSuite.error.issues[0]?.message ??
          'Deliverable suite schema validation failed',
      };
    }

    const existing = this.suites.get(suiteId);
    const managedSuite: ManagedDeliverableSuite = {
      suite: parsedSuite.data,
      approvedVersion: first.version,
      evidenceVersion: first.evidenceVersion,
      policyEpoch: first.policyEpoch,
      bundleVersionConsistent: true,
      artifacts: structuredClone(members),
      visibleToOperator,
      recordVersion: existing ? existing.recordVersion + 1 : 1,
    };

    this.suites.set(suiteId, managedSuite);
    this.bumpBoardVersion();

    return {
      ok: true,
      data: structuredClone(managedSuite),
    };
  }
}

declare global {
  var __opcorbitAnnotationsP3Service: AnnotationsP3Service | undefined;
}

export function getAnnotationsP3Service(): AnnotationsP3Service {
  if (!globalThis.__opcorbitAnnotationsP3Service) {
    globalThis.__opcorbitAnnotationsP3Service = new AnnotationsP3Service(
      getArtifactVault(),
    );
  }
  return globalThis.__opcorbitAnnotationsP3Service;
}

export function resetAnnotationsP3Service(
  vault: ArtifactVaultService = getArtifactVault(),
): AnnotationsP3Service {
  globalThis.__opcorbitAnnotationsP3Service = new AnnotationsP3Service(vault);
  return globalThis.__opcorbitAnnotationsP3Service;
}
