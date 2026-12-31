import { randomUUID } from 'node:crypto';
import { IsoTimestampSchema, type Actor } from '@contracts/identity';
import {
  AuthorizationPurposeSchema,
  type SmeSeparationOfDuties,
} from '@contracts/authorization';
import type { UniformNotFoundError } from '@contracts/http-sse';
import {
  BackendFullInvalidationRecordSchema,
  FrontendAuthorizedProjectionSchema,
  type BackendFullInvalidationRecord,
  type FrontendAuthorizedProjection,
} from '@contracts/opportunity';
import {
  ReleaseRecordSchema,
  ThreeFieldReleasePayloadSchema,
  type ReleaseRecord,
  type ThreeFieldReleasePayload,
} from '@contracts/releases';
import {
  loadSyntheticFixtures,
  type FixtureEvidenceItem,
  type SyntheticOpportunityFixture,
} from '@fixtures/v1/opportunities';
import {
  evaluateSmeSeparationOfDuties,
  type ConfirmationStepRecord,
} from '@/policy/sme-sod';
import {
  computeThreeFieldValueDigest,
  sha256Bytes,
  verifyThreeFieldValueDigest,
} from './digest';
import {
  constantWorkLookup,
  createUniformNotFoundError,
  type ConstantWorkLookupResult,
} from './timing-defense';

export interface Stage03ItemApprovalChecklist {
  serviceNameApproved: boolean;
  requiredInputsApproved: boolean;
  deliverableScopeApproved: boolean;
  expiresAtReviewed: boolean;
}

export interface ManagedReleaseRecord {
  record: ReleaseRecord;
  version: number;
  visibleToOperator: boolean;
  stage03Checklist: Stage03ItemApprovalChecklist;
  sodMode: 'two_person' | 'single_person_self_review';
  sodAuditTrail: {
    selfReviewMarker: boolean;
    stage1ConfirmationId: string;
    stage2ConfirmationId: string;
    confirmationSeparationMs: number;
  };
  revocationReason: string | null;
  controlEpoch?: number;
  serverReceiptId?: string | null;
}

export interface PendingExportJob {
  exportId: string;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  releaseId: string;
  artifactId: string | null;
  status: 'pending' | 'invalidated' | 'completed';
  createdAt: string;
  invalidatedAt: string | null;
}

export interface OfflineCopyDisposalNotice {
  noticeId: string;
  opportunityId: string;
  affectedReleaseIds: string[];
  remoteRecallImpossible: true;
  manualDisposalRequired: true;
  guidance: string;
  recordedAt: string;
}

export interface OpportunityReleaseState {
  opportunityId: string;
  tenantId: string;
  projectId: string;
  codeName: string;
  title: string;
  evidenceVersion: number;
  policyEpoch: number;
  controlEpoch: number;
  buyerVerified: boolean;
  buyerApproverRoleLabel: string | null;
  budgetApprovalStatus: 'unknown' | 'approved' | 'rejected';
  sourceReadOnly: true;
  sourceReadable: boolean;
  sourceFreezeReason: string | null;
  sourceEvidenceHash: string;
  takeoverFenceEpoch: number;
  activeTakeoverActorId: string | null;
  evidence: FixtureEvidenceItem[];
  conflicts: SyntheticOpportunityFixture['conflicts'];
  missingEvidence: SyntheticOpportunityFixture['missingEvidence'];
  invalidationHistory: BackendFullInvalidationRecord[];
  offlineCopyNotices: OfflineCopyDisposalNotice[];
  updatedAt: string;
}

export interface ReleaseCascadeListener {
  invalidateByOpportunity: (
    opportunityId: string,
    reason: string,
    invalidatedAt: string,
  ) => {
    invalidatedDraftIds: string[];
    invalidatedArtifactIds: string[];
    visibleInvalidatedArtifactIdsForOperator?: string[];
  };
  invalidateByRelease: (
    releaseId: string,
    reason: string,
    invalidatedAt: string,
  ) => {
    invalidatedDraftIds: string[];
    invalidatedArtifactIds: string[];
  };
}

export interface IssueDigestBoundReleaseInput {
  actor: Actor;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  /**
   * Must always be `'main_ts_control_plane'`. Any attempt by stage 04 or external
   * caller to spoof another issuer is rejected immediately (G06).
   */
  issuer?: string;
  fields: ThreeFieldReleasePayload;
  checklist: Stage03ItemApprovalChecklist;
  purpose?: ReleaseRecord['purpose'];
  expectedEvidenceVersion?: number;
  /**
   * Required in default two-person SME SoD mode; must differ from `actor.actorId`.
   */
  reviewerActorId: string;
  /**
   * Optional explicit opt-in for SME single-person self-review mode.
   */
  smeSinglePersonModeEnabled?: boolean;
  requestSinglePersonSelfReview?: boolean;
  singlePersonModeOptInAt?: string | null;
  stage1Confirmation: ConfirmationStepRecord;
  stage2Confirmation: ConfirmationStepRecord;
  ttlHours?: number;
  visibleToOperator?: boolean;
  controlEpoch?: number;
  stageOnly?: boolean;
  now?: string;
}

export type ReleaseErrorCode =
  | 'FORBIDDEN_ROLE_ESCALATION'
  | 'FORBIDDEN_ISSUER'
  | 'RESOURCE_NOT_FOUND'
  | 'SOURCE_UNREADABLE_FROZEN'
  | 'MISSING_REQUIRED_EVIDENCE'
  | 'INCOMPLETE_ITEM_APPROVAL'
  | 'STALE_EVIDENCE_VERSION'
  | 'INVALID_THREE_FIELD_PAYLOAD'
  | 'G06_SOD_VIOLATION'
  | 'RELEASE_ALREADY_TERMINAL'
  | 'RESURRECTION_FORBIDDEN'
  | 'STALE_FENCE_REJECTED';

export type IssueReleaseResult =
  | {
      ok: true;
      release: ManagedReleaseRecord;
    }
  | {
      ok: false;
      status: 403 | 404 | 409 | 412 | 422;
      code: ReleaseErrorCode;
      message: string;
      missingItems?: Array<{
        itemKey: string;
        description: string;
        blocksStage04Release: boolean;
      }>;
      returnPath?: string;
    };

const STRICT_UTC_ISO_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

/**
 * Strictly validates a UTC ISO-8601 timestamp (must end with `Z`, satisfy
 * `IsoTimestampSchema`, and round-trip calendar fields with zero rollover such
 * as `2026-02-30`). Returns epoch ms or `null` if invalid.
 */
export function parseStrictUtcIsoTimestampMs(value: string): number | null {
  if (typeof value !== 'string') return null;
  const match = STRICT_UTC_ISO_REGEX.exec(value);
  if (!match) return null;
  if (!IsoTimestampSchema.safeParse(value).success) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;

  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }

  return ms;
}

export type VerifyReleaseForStage04Result =
  | {
      valid: true;
      release: ManagedReleaseRecord;
      opportunity: OpportunityReleaseState;
    }
  | {
      valid: false;
      code:
        | 'FORGED_OR_UNKNOWN_RELEASE'
        | 'SCOPE_MISMATCH'
        | 'RELEASE_NOT_ACTIVE'
        | 'RELEASE_EXPIRED'
        | 'INVALID_TIMESTAMP'
        | 'DIGEST_MISMATCH'
        | 'STALE_POLICY_EPOCH'
        | 'STALE_EVIDENCE_VERSION'
        | 'SOURCE_UNREADABLE_FROZEN'
        | 'INVALID_ISSUER_OR_BOUNDARY';
      message: string;
    };

export interface InvalidateOpportunityCascadeInput {
  actor: Actor;
  opportunityId: string;
  triggerReason: BackendFullInvalidationRecord['triggerReason'];
  newEvidence?: {
    sourceTitle: string;
    excerpt: string;
    observedDate?: string;
    expired?: boolean;
    verifiesBuyerRole?: boolean;
    buyerApproverRoleLabel?: string;
  };
  now?: string;
}

export interface InvalidateOpportunityCascadeResult {
  opportunity: OpportunityReleaseState;
  backendInvalidation: BackendFullInvalidationRecord;
  authorizedProjection: FrontendAuthorizedProjection;
  invalidatedDraftIds: string[];
  invalidatedPendingExportIds: string[];
  offlineCopyNotice: OfflineCopyDisposalNotice;
}

export interface RevokeReleaseResult {
  release: ManagedReleaseRecord;
  opportunity: OpportunityReleaseState;
  invalidatedDraftIds: string[];
  invalidatedArtifactIds: string[];
  invalidatedPendingExportIds: string[];
  authorizedProjection: FrontendAuthorizedProjection;
  offlineCopyNotice: OfflineCopyDisposalNotice;
}

export interface SourceRecoveryResult {
  opportunityId: string;
  sourceReadable: boolean;
  evidenceChanged: boolean;
  requiresFullResignChain: boolean;
  reverifiedEvidenceVersion: number;
  reverifiedPolicyEpoch: number;
  invalidationResult: InvalidateOpportunityCascadeResult | null;
  message: string;
}

export interface HumanTakeoverResult {
  opportunityId: string;
  previousFenceEpoch: number;
  newFenceEpoch: number;
  takeoverActorId: string;
  recordedAt: string;
}

const ALLOWED_RELEASE_APPROVER_ROLES = new Set<Actor['role']>([
  'opportunity_approver',
  'sme_owner',
]);

function computeEvidenceSnapshotHash(evidence: readonly FixtureEvidenceItem[]): string {
  const canonical = evidence
    .map((ev) => `${ev.evidenceId}:${ev.evidenceVersion}:${ev.digest}:${ev.expired}`)
    .sort()
    .join('|');
  return sha256Bytes(canonical);
}

function buildDummyReleaseRecord(): ManagedReleaseRecord {
  const fields: ThreeFieldReleasePayload = {
    serviceName: 'placeholder',
    requiredInputs: ['placeholder'],
    deliverableScope: 'placeholder',
  };
  const digest = computeThreeFieldValueDigest(fields);
  const sod: SmeSeparationOfDuties = {
    approverActorId: 'dummy_approver',
    reviewerActorId: 'dummy_reviewer',
    smeSinglePersonMode: false,
    selfReviewMarker: false,
    singlePersonModeOptInAt: null,
    confirmationStage1At: '2026-12-27T00:00:00.000Z',
    confirmationStage2At: '2026-12-27T00:01:00.000Z',
  };
  return {
    record: {
      releaseId: 'rel_dummy_placeholder',
      tenantId: 'tenant_dummy_000',
      projectId: 'proj_dummy_000',
      opportunityId: 'opp_dummy_000',
      issuer: 'main_ts_control_plane',
      stage04ReadOnly: true,
      fields,
      threeFieldValueDigest: digest,
      approverId: 'dummy_approver',
      purpose: 'release_issue_03_to_04',
      evidenceVersion: 1,
      policyEpoch: 1,
      smeSeparationOfDuties: sod,
      status: 'active',
      issuedAt: '2026-12-27T00:00:00.000Z',
      expiresAt: '2099-12-31T00:00:00.000Z',
      invalidatedAt: null,
    },
    version: 1,
    visibleToOperator: false,
    stage03Checklist: {
      serviceNameApproved: true,
      requiredInputsApproved: true,
      deliverableScopeApproved: true,
      expiresAtReviewed: true,
    },
    sodMode: 'two_person',
    sodAuditTrail: {
      selfReviewMarker: false,
      stage1ConfirmationId: 'conf_dummy_1',
      stage2ConfirmationId: 'conf_dummy_2',
      confirmationSeparationMs: 60_000,
    },
    revocationReason: null,
  };
}

export class ReleaseStore {
  readonly tenantId: string;
  tenantSinglePersonModeEnabled: boolean;
  readonly opportunities = new Map<string, OpportunityReleaseState>();
  readonly releases = new Map<string, ManagedReleaseRecord>();
  readonly pendingExports = new Map<string, PendingExportJob>();
  private readonly cascadeListeners = new Set<ReleaseCascadeListener>();
  private readonly dummyRelease = buildDummyReleaseRecord();

  constructor() {
    const fixtures = loadSyntheticFixtures();
    this.tenantId = fixtures.tenant.tenantId;
    this.tenantSinglePersonModeEnabled =
      fixtures.tenant.smeSinglePersonModeEnabled;
    this.seedFromFixtures();
  }

  private seedFromFixtures(): void {
    const fixtures = loadSyntheticFixtures();
    const seedNow = '2026-12-27T10:00:00.000Z';

    for (const opp of Object.values(fixtures.opportunities)) {
      const oppState: OpportunityReleaseState = {
        opportunityId: opp.opportunityId,
        tenantId: opp.tenantId,
        projectId: opp.projectId,
        codeName: opp.codeName,
        title: opp.title,
        evidenceVersion: opp.evidenceVersion,
        policyEpoch: opp.policyEpoch,
        controlEpoch: 1,
        buyerVerified: opp.buyerVerified,
        buyerApproverRoleLabel: opp.buyerVerified ? '业务负责人' : null,
        budgetApprovalStatus: 'unknown',
        sourceReadOnly: true,
        sourceReadable: true,
        sourceFreezeReason: null,
        sourceEvidenceHash: computeEvidenceSnapshotHash(opp.evidence),
        takeoverFenceEpoch: 1,
        activeTakeoverActorId: null,
        evidence: structuredClone(opp.evidence),
        conflicts: structuredClone(opp.conflicts),
        missingEvidence: structuredClone(opp.missingEvidence),
        invalidationHistory: [],
        offlineCopyNotices: [],
        updatedAt: seedNow,
      };
      this.opportunities.set(opp.opportunityId, oppState);

      for (const rel of opp.releases) {
        const fields: ThreeFieldReleasePayload = {
          serviceName: rel.serviceName,
          requiredInputs: [...rel.requiredInputs],
          deliverableScope: rel.deliverableScope,
        };
        const genuineDigest = computeThreeFieldValueDigest(fields);
        const isSingleOwner = rel.approverId === 'single_sme_owner';
        const reviewerId = isSingleOwner ? 'single_sme_owner' : 'reviewer_b';
        const sod: SmeSeparationOfDuties = isSingleOwner
          ? {
              approverActorId: rel.approverId,
              reviewerActorId: reviewerId,
              smeSinglePersonMode: true,
              selfReviewMarker: true,
              singlePersonModeOptInAt: '2026-12-27T07:50:00.000Z',
              confirmationStage1At: '2026-12-27T07:55:00.000Z',
              confirmationStage2At: '2026-12-27T07:59:00.000Z',
            }
          : {
              approverActorId: rel.approverId,
              reviewerActorId: reviewerId,
              smeSinglePersonMode: false,
              selfReviewMarker: false,
              singlePersonModeOptInAt: null,
              confirmationStage1At: '2026-12-27T07:55:00.000Z',
              confirmationStage2At: '2026-12-27T07:59:00.000Z',
            };

        const validated = ReleaseRecordSchema.parse({
          releaseId: rel.releaseId,
          tenantId: opp.tenantId,
          projectId: opp.projectId,
          opportunityId: opp.opportunityId,
          issuer: 'main_ts_control_plane',
          stage04ReadOnly: true,
          fields,
          threeFieldValueDigest: genuineDigest,
          approverId: rel.approverId,
          purpose: AuthorizationPurposeSchema.parse(rel.purpose),
          evidenceVersion: rel.evidenceVersion,
          policyEpoch: rel.policyEpoch,
          smeSeparationOfDuties: sod,
          status: rel.status,
          issuedAt: rel.issuedAt,
          expiresAt: rel.expiresAt,
          invalidatedAt: null,
        });

        this.releases.set(rel.releaseId, {
          record: validated,
          version: 1,
          visibleToOperator: rel.visibleToOperator,
          stage03Checklist: {
            serviceNameApproved: true,
            requiredInputsApproved: true,
            deliverableScopeApproved: true,
            expiresAtReviewed: true,
          },
          sodMode: isSingleOwner ? 'single_person_self_review' : 'two_person',
          sodAuditTrail: {
            selfReviewMarker: isSingleOwner,
            stage1ConfirmationId: `conf_seed_${rel.releaseId}_s1`,
            stage2ConfirmationId: `conf_seed_${rel.releaseId}_s2`,
            confirmationSeparationMs: 240_000,
          },
          revocationReason: null,
        });
      }
    }

    // Seed one pending export per opportunity so cascade invalidation can prove
    // Opp A's pending exports invalidate while Opp B's remain pending/untouched.
    this.pendingExports.set('exp_alpha_pending_001', {
      exportId: 'exp_alpha_pending_001',
      tenantId: this.tenantId,
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      releaseId: 'rel_alpha_visible_001',
      artifactId: 'art_alpha_visible_001',
      status: 'pending',
      createdAt: seedNow,
      invalidatedAt: null,
    });
    this.pendingExports.set('exp_beta_pending_001', {
      exportId: 'exp_beta_pending_001',
      tenantId: this.tenantId,
      projectId: 'proj_synth_pilot_b',
      opportunityId: 'opp_beta_002',
      releaseId: 'rel_beta_active_001',
      artifactId: 'art_beta_active_001',
      status: 'pending',
      createdAt: seedNow,
      invalidatedAt: null,
    });
  }

  registerCascadeListener(listener: ReleaseCascadeListener): () => void {
    this.cascadeListeners.add(listener);
    return () => {
      this.cascadeListeners.delete(listener);
    };
  }

  canActorAccessRelease(actor: Actor, managed: ManagedReleaseRecord): boolean {
    if (!actor.active) return false;
    if (actor.tenantId !== managed.record.tenantId) return false;
    if (!actor.allowedProjectIds.includes(managed.record.projectId)) {
      return false;
    }
    if (!managed.visibleToOperator && actor.role !== 'sme_owner') {
      return false;
    }
    return true;
  }

  canActorAccessOpportunity(actor: Actor, opp: OpportunityReleaseState): boolean {
    return (
      actor.active &&
      actor.tenantId === opp.tenantId &&
      actor.allowedProjectIds.includes(opp.projectId)
    );
  }

  listAuthorizedReleases(actor: Actor): ManagedReleaseRecord[] {
    const items: ManagedReleaseRecord[] = [];
    for (const rel of this.releases.values()) {
      if (this.canActorAccessRelease(actor, rel)) {
        items.push(structuredClone(rel));
      }
    }
    return items.sort((a, b) =>
      a.record.releaseId.localeCompare(b.record.releaseId),
    );
  }

  /**
   * G05 Timing Side-Channel & Uniform 404 Release Lookup:
   * Nonexistent releaseId and unauthorized existing releaseId execute identical
   * constant-work code paths and return byte-identical 404 responses.
   */
  lookupReleaseConstantWork(
    actor: Actor,
    releaseId: string,
    requestId: string,
  ): ConstantWorkLookupResult<ManagedReleaseRecord> {
    const result = constantWorkLookup<ManagedReleaseRecord>({
      targetId: releaseId,
      requestId,
      entries: this.releases.entries(),
      fallbackRecord: this.dummyRelease,
      isAuthorized: (candidate) => this.canActorAccessRelease(actor, candidate),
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
   * US-029: Supplement buyer role proof or new evidence on an opportunity
   * (e.g., submitting role proof A2 so buyerVerified becomes true while budget
   * approval remains 'unknown' until explicitly proven).
   */
  supplementOpportunityEvidence(params: {
    actor: Actor;
    opportunityId: string;
    sourceTitle: string;
    excerpt: string;
    observedDate?: string;
    expired?: boolean;
    verifiesBuyerRole?: boolean;
    buyerApproverRoleLabel?: string;
    now?: string;
  }): InvalidateOpportunityCascadeResult | null {
    return this.invalidateOpportunityCascade({
      actor: params.actor,
      opportunityId: params.opportunityId,
      triggerReason: 'evidence_revised',
      newEvidence: {
        sourceTitle: params.sourceTitle,
        excerpt: params.excerpt,
        observedDate: params.observedDate,
        expired: params.expired,
        verifiesBuyerRole: params.verifiesBuyerRole,
        buyerApproverRoleLabel: params.buyerApproverRoleLabel,
      },
      now: params.now,
    });
  }

  /**
   * Role L core command: issue a digest-bound immutable `releaseId` for 03->04 handoff.
   * Enforces:
   * - Main TS control plane sole issuer (04 cannot self-issue or escalate scope)
   * - US-028 missing buyer evidence hard block (zero release created)
   * - US-033 item-by-item 3-field checklist & fresh evidenceVersion check
   * - US-039 source unreadable freeze check
   * - G06 SME Separation of Duties (default two-person vs explicit single-person dual confirmation)
   */
  issueDigestBoundRelease(input: IssueDigestBoundReleaseInput): IssueReleaseResult {
    const now = input.now ?? new Date().toISOString();

    if (input.issuer !== undefined && input.issuer !== 'main_ts_control_plane') {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN_ISSUER',
        message:
          'Only main_ts_control_plane may issue digest-bound 03->04 releases',
      };
    }

    // G06: Stage 04 reviewer or operator cannot self-issue or escalate into approver role
    if (!ALLOWED_RELEASE_APPROVER_ROLES.has(input.actor.role)) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN_ROLE_ESCALATION',
        message: `Role ${input.actor.role} cannot issue 03->04 material releases or escalate scope`,
      };
    }

    const opp = this.opportunities.get(input.opportunityId);
    if (
      !opp ||
      opp.tenantId !== input.tenantId ||
      opp.projectId !== input.projectId ||
      !this.canActorAccessOpportunity(input.actor, opp)
    ) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    // US-039: Freeze release issuance if evidence source is currently unreadable
    if (!opp.sourceReadable) {
      return {
        ok: false,
        status: 409,
        code: 'SOURCE_UNREADABLE_FROZEN',
        message:
          opp.sourceFreezeReason ??
          '证据来源当前不可读，已保留待办并冻结放行，须恢复并重验后方可签发许可',
      };
    }

    // US-028: Block 03->04 handoff when buyer verification or blocking evidence is missing
    const blockingMissing = opp.missingEvidence.filter(
      (item) => item.blocksStage04Release,
    );
    if (!opp.buyerVerified || blockingMissing.length > 0) {
      return {
        ok: false,
        status: 422,
        code: 'MISSING_REQUIRED_EVIDENCE',
        message:
          '缺少必需买单人依据，禁止签发 03→04 素材许可，品牌单页不可起稿，请先返回补齐证据',
        missingItems:
          blockingMissing.length > 0
            ? structuredClone(blockingMissing)
            : [
                {
                  itemKey: 'buyer_signoff',
                  description: '缺少买单人角色确认依据',
                  blocksStage04Release: true,
                },
              ],
        returnPath: `/opportunities/${opp.opportunityId}`,
      };
    }

    // US-033: Check stale evidenceVersion during confirmation
    if (
      input.expectedEvidenceVersion !== undefined &&
      input.expectedEvidenceVersion !== opp.evidenceVersion
    ) {
      return {
        ok: false,
        status: 412,
        code: 'STALE_EVIDENCE_VERSION',
        message: `证据版本已更新（当前 v${opp.evidenceVersion}，提交为 v${input.expectedEvidenceVersion}），请重读差异后再签发`,
      };
    }

    // US-033: Item-by-item approval checklist MUST have all 3 fields + expiry checked
    if (
      !input.checklist.serviceNameApproved ||
      !input.checklist.requiredInputsApproved ||
      !input.checklist.deliverableScopeApproved ||
      !input.checklist.expiresAtReviewed
    ) {
      return {
        ok: false,
        status: 422,
        code: 'INCOMPLETE_ITEM_APPROVAL',
        message:
          '必须逐项勾选服务名称、所需输入、交付范围及有效期复核，漏选任一项均不可签发素材许可',
      };
    }

    const parsedFields = ThreeFieldReleasePayloadSchema.safeParse(input.fields);
    if (!parsedFields.success) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_THREE_FIELD_PAYLOAD',
        message:
          parsedFields.error.issues[0]?.message ??
          'Three-field release payload is invalid',
      };
    }

    // G06 SME Separation of Duties enforcement
    const sodResult = evaluateSmeSeparationOfDuties({
      approverActorId: input.actor.actorId,
      reviewerActorId: input.reviewerActorId,
      smeSinglePersonModeEnabled:
        input.smeSinglePersonModeEnabled ?? this.tenantSinglePersonModeEnabled,
      requestSinglePersonSelfReview: input.requestSinglePersonSelfReview,
      singlePersonModeOptInAt: input.singlePersonModeOptInAt ?? null,
      stage1Confirmation: input.stage1Confirmation,
      stage2Confirmation: input.stage2Confirmation,
    });

    if (!sodResult.allowed) {
      return {
        ok: false,
        status: 403,
        code: 'G06_SOD_VIOLATION',
        message: `${sodResult.code}: ${sodResult.message}`,
      };
    }

    const threeFieldValueDigest = computeThreeFieldValueDigest(parsedFields.data);
    const issuedMs = Date.parse(now);
    const ttlHours = Math.max(1, Math.min(24 * 30, input.ttlHours ?? 72));
    const issuedAt = new Date(issuedMs).toISOString();
    const expiresAt = new Date(issuedMs + ttlHours * 60 * 60 * 1000).toISOString();
    const releaseId = `rel_${opp.opportunityId.replace(/^opp_/, '')}_v${opp.evidenceVersion}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;

    const record = ReleaseRecordSchema.parse({
      releaseId,
      tenantId: opp.tenantId,
      projectId: opp.projectId,
      opportunityId: opp.opportunityId,
      issuer: 'main_ts_control_plane',
      stage04ReadOnly: true,
      fields: parsedFields.data,
      threeFieldValueDigest,
      approverId: input.actor.actorId,
      purpose: input.purpose ?? 'release_issue_03_to_04',
      evidenceVersion: opp.evidenceVersion,
      policyEpoch: opp.policyEpoch,
      smeSeparationOfDuties: sodResult.record,
      status: 'active',
      issuedAt,
      expiresAt,
      invalidatedAt: null,
    });

    const managed: ManagedReleaseRecord = {
      record,
      version: 1,
      visibleToOperator: input.visibleToOperator ?? true,
      stage03Checklist: { ...input.checklist },
      sodMode: sodResult.mode,
      sodAuditTrail: sodResult.auditTrail,
      revocationReason: null,
      controlEpoch: input.controlEpoch ?? opp.controlEpoch,
      serverReceiptId: `rel_rcpt_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
    };

    if (!input.stageOnly) {
      this.releases.set(releaseId, managed);
    }

    return {
      ok: true,
      release: structuredClone(managed),
    };
  }

  publishIssuedRelease(release: ManagedReleaseRecord): void {
    this.releases.set(release.record.releaseId, structuredClone(release));
  }

  /**
   * Commit-Before-Publish: Computes release revocation snapshots without mutating
   * live maps or listeners until PG18 COMMIT succeeds.
   */
  stageRevokeRelease(params: {
    actor: Actor;
    releaseId: string;
    reason?: string;
    now?: string;
  }):
    | {
        ok: true;
        stagedRelease: ManagedReleaseRecord;
        stagedOpportunity: OpportunityReleaseState;
        reason: string;
        now: string;
      }
    | { ok: false; status: 404 | 409; code: ReleaseErrorCode; message: string } {
    const managed = this.releases.get(params.releaseId);
    if (!managed || !this.canActorAccessRelease(params.actor, managed)) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    const opp = this.opportunities.get(managed.record.opportunityId);
    if (!opp) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    const now = params.now ?? new Date().toISOString();
    const reason = params.reason ?? 'release_revoked';

    const stagedRelease = structuredClone(managed);
    stagedRelease.record.status = 'revoked';
    stagedRelease.record.invalidatedAt = stagedRelease.record.invalidatedAt ?? now;
    stagedRelease.revocationReason = reason;
    stagedRelease.version += 1;

    const stagedOpportunity = structuredClone(opp);
    stagedOpportunity.policyEpoch += 1;
    stagedOpportunity.controlEpoch += 1;
    stagedOpportunity.updatedAt = now;

    return {
      ok: true,
      stagedRelease,
      stagedOpportunity,
      reason,
      now,
    };
  }

  /**
   * Strictly validates a releaseId for Stage 04 rendering or artifact download.
   * Rejects forged IDs, expired/revoked/invalidated releases, tampered 3-field
   * digests, stale policyEpoch/evidenceVersion, or frozen unreadable sources.
   */
  verifyReleaseForStage04(params: {
    tenantId: string;
    projectId: string;
    opportunityId: string;
    releaseId: string;
    threeFieldValueDigest: string;
    approvedFields: ThreeFieldReleasePayload;
    policyEpoch: number;
    evidenceVersion: number;
    now?: string;
  }): VerifyReleaseForStage04Result {
    const managed = this.releases.get(params.releaseId);
    if (!managed) {
      return {
        valid: false,
        code: 'FORGED_OR_UNKNOWN_RELEASE',
        message: `Release ${params.releaseId} was not issued by main_ts_control_plane`,
      };
    }

    const rec = managed.record;
    if (rec.issuer !== 'main_ts_control_plane' || !rec.stage04ReadOnly) {
      return {
        valid: false,
        code: 'INVALID_ISSUER_OR_BOUNDARY',
        message: 'Release does not satisfy main_ts_control_plane read-only stage 04 boundary',
      };
    }

    if (
      rec.tenantId !== params.tenantId ||
      rec.projectId !== params.projectId ||
      rec.opportunityId !== params.opportunityId
    ) {
      return {
        valid: false,
        code: 'SCOPE_MISMATCH',
        message: 'Release scope (tenant/project/opportunity) does not match request',
      };
    }

    const opp = this.opportunities.get(rec.opportunityId);
    if (!opp) {
      return {
        valid: false,
        code: 'SCOPE_MISMATCH',
        message: 'Backing opportunity state missing for release',
      };
    }

    if (!opp.sourceReadable) {
      return {
        valid: false,
        code: 'SOURCE_UNREADABLE_FROZEN',
        message:
          opp.sourceFreezeReason ??
          '证据来源当前不可读，已冻结放行与交付物生成',
      };
    }

    if (rec.status !== 'active') {
      return {
        valid: false,
        code: 'RELEASE_NOT_ACTIVE',
        message: `Release ${rec.releaseId} is ${rec.status} and cannot be used`,
      };
    }

    const effectiveNow = params.now ?? new Date().toISOString();
    const nowMs = parseStrictUtcIsoTimestampMs(effectiveNow);
    if (nowMs === null) {
      return {
        valid: false,
        code: 'INVALID_TIMESTAMP',
        message: 'Invalid evaluation timestamp: expected strict UTC ISO-8601 datetime ending with Z',
      };
    }

    const expiresAtMs = parseStrictUtcIsoTimestampMs(rec.expiresAt);
    if (expiresAtMs === null) {
      return {
        valid: false,
        code: 'INVALID_TIMESTAMP',
        message: `Release ${rec.releaseId} has an invalid expiresAt timestamp`,
      };
    }

    if (nowMs >= expiresAtMs) {
      rec.status = 'expired';
      return {
        valid: false,
        code: 'RELEASE_EXPIRED',
        message: `Release ${rec.releaseId} expired at ${rec.expiresAt}`,
      };
    }

    if (
      rec.policyEpoch !== opp.policyEpoch ||
      params.policyEpoch !== opp.policyEpoch
    ) {
      return {
        valid: false,
        code: 'STALE_POLICY_EPOCH',
        message: `Stale policyEpoch: release=${rec.policyEpoch}, input=${params.policyEpoch}, current=${opp.policyEpoch}`,
      };
    }

    if (
      rec.evidenceVersion !== opp.evidenceVersion ||
      params.evidenceVersion !== opp.evidenceVersion
    ) {
      return {
        valid: false,
        code: 'STALE_EVIDENCE_VERSION',
        message: `Stale evidenceVersion: release=${rec.evidenceVersion}, input=${params.evidenceVersion}, current=${opp.evidenceVersion}`,
      };
    }

    // Verify both caller-supplied digest and actual field values match the stored immutable digest
    if (
      params.threeFieldValueDigest !== rec.threeFieldValueDigest ||
      !verifyThreeFieldValueDigest(
        params.approvedFields,
        rec.threeFieldValueDigest,
      )
    ) {
      return {
        valid: false,
        code: 'DIGEST_MISMATCH',
        message:
          'Approved 3-field values or threeFieldValueDigest do not match the immutable release digest',
      };
    }

    return {
      valid: true,
      release: structuredClone(managed),
      opportunity: structuredClone(opp),
    };
  }

  /**
   * #06 / US-038 / US-108 Atomic Reverse-Dependency Invalidation:
   * Invalidates ALL releases, 04 drafts, immutable artifacts, and pending exports
   * bound to `opportunityId`, while leaving ALL other opportunities (e.g. opp_beta_002)
   * 100% valid and unaffected.
   */
  invalidateOpportunityCascade(
    input: InvalidateOpportunityCascadeInput,
  ): InvalidateOpportunityCascadeResult | null {
    const opp = this.opportunities.get(input.opportunityId);
    if (!opp || !this.canActorAccessOpportunity(input.actor, opp)) {
      return null;
    }

    const now = input.now ?? new Date().toISOString();
    const previousVersion = opp.evidenceVersion;
    const nextVersion = previousVersion + 1;

    if (input.newEvidence) {
      const evidenceId = `ev_${opp.opportunityId.replace(/^opp_/, '')}_v${nextVersion}_${randomUUID().replace(/-/g, '').slice(0, 6)}`;
      opp.evidence.push({
        evidenceId,
        sourceTitle: input.newEvidence.sourceTitle,
        evidenceVersion: nextVersion,
        excerpt: input.newEvidence.excerpt,
        digest: sha256Bytes(
          `${opp.opportunityId}:${nextVersion}:${input.newEvidence.sourceTitle}:${input.newEvidence.excerpt}`,
        ),
        observedDate: input.newEvidence.observedDate ?? now.slice(0, 10),
        expired: input.newEvidence.expired ?? false,
        isHiddenDependent: false,
      });

      if (input.newEvidence.verifiesBuyerRole) {
        opp.buyerVerified = true;
        opp.buyerApproverRoleLabel =
          input.newEvidence.buyerApproverRoleLabel ?? '业务负责人';
        opp.missingEvidence = opp.missingEvidence.filter(
          (item) => item.itemKey !== 'buyer_signoff',
        );
      }
    }

    opp.evidenceVersion = nextVersion;
    opp.policyEpoch += 1;
    opp.controlEpoch += 1;
    opp.sourceEvidenceHash = computeEvidenceSnapshotHash(opp.evidence);
    opp.updatedAt = now;

    const allInvalidatedReleaseIds: string[] = [];
    const allInvalidatedApprovalIds: string[] = [];
    const allInvalidatedArtifactIds: string[] = [];
    const invalidatedDraftIds: string[] = [];
    const invalidatedPendingExportIds: string[] = [];

    // 1. Invalidate all releases for THIS opportunity ONLY
    for (const managed of this.releases.values()) {
      if (
        managed.record.tenantId === opp.tenantId &&
        managed.record.opportunityId === opp.opportunityId
      ) {
        if (
          managed.record.status === 'active' ||
          managed.record.status === 'invalidated'
        ) {
          managed.record.status = 'invalidated';
          managed.record.invalidatedAt = managed.record.invalidatedAt ?? now;
          managed.revocationReason = input.triggerReason;
          managed.version += 1;
          allInvalidatedReleaseIds.push(managed.record.releaseId);
          allInvalidatedApprovalIds.push(`appr_${managed.record.releaseId}`);
        }
      }
    }

    // 2. Invalidate all pending exports for THIS opportunity ONLY
    for (const exp of this.pendingExports.values()) {
      if (
        exp.tenantId === opp.tenantId &&
        exp.opportunityId === opp.opportunityId &&
        exp.status === 'pending'
      ) {
        exp.status = 'invalidated';
        exp.invalidatedAt = now;
        invalidatedPendingExportIds.push(exp.exportId);
      }
    }

    // 3. Cascade atomically to 04 deliverable drafts & immutable artifacts
    for (const listener of this.cascadeListeners) {
      const cascaded = listener.invalidateByOpportunity(
        opp.opportunityId,
        input.triggerReason,
        now,
      );
      invalidatedDraftIds.push(...cascaded.invalidatedDraftIds);
      allInvalidatedArtifactIds.push(...cascaded.invalidatedArtifactIds);
    }

    const dedupArtifactIds = [...new Set(allInvalidatedArtifactIds)].sort();
    const dedupDraftIds = [...new Set(invalidatedDraftIds)].sort();

    const unaffectedOpportunityIds = Array.from(this.opportunities.values())
      .filter(
        (other) =>
          other.tenantId === opp.tenantId &&
          other.opportunityId !== opp.opportunityId,
      )
      .map((other) => other.opportunityId)
      .sort((a, b) => a.localeCompare(b));

    const backendInvalidation = BackendFullInvalidationRecordSchema.parse({
      invalidationId: `inv_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: opp.tenantId,
      opportunityId: opp.opportunityId,
      triggerReason: input.triggerReason,
      previousEvidenceVersion: previousVersion,
      newEvidenceVersion: nextVersion,
      newPolicyEpoch: opp.policyEpoch,
      allInvalidatedReleaseIds: allInvalidatedReleaseIds.sort(),
      allInvalidatedArtifactIds: dedupArtifactIds,
      allInvalidatedApprovalIds: allInvalidatedApprovalIds.sort(),
      unaffectedOpportunityIds,
      committedAt: now,
    });

    opp.invalidationHistory.push(backendInvalidation);

    const offlineCopyNotice: OfflineCopyDisposalNotice = {
      noticeId: `disp_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      opportunityId: opp.opportunityId,
      affectedReleaseIds: this.listAuthorizedInvalidatedReleaseIds(
        input.actor,
        opp.opportunityId,
      ),
      remoteRecallImpossible: true,
      manualDisposalRequired: true,
      guidance:
        '已合法保存的本地离线副本无法远程追回，请按人工处置流程归档或删除；系统内已立即阻断旧版本预览、下载与导出。',
      recordedAt: now,
    };
    opp.offlineCopyNotices.push(offlineCopyNotice);

    const authorizedProjection = this.buildAuthorizedProjection(
      input.actor,
      opp,
      dedupArtifactIds,
    );

    return {
      opportunity: structuredClone(opp),
      backendInvalidation,
      authorizedProjection,
      invalidatedDraftIds: dedupDraftIds,
      invalidatedPendingExportIds,
      offlineCopyNotice,
    };
  }

  /**
   * Explicitly revokes a single `releaseId` and cascades invalidation to its
   * dependent 04 drafts, immutable artifacts, and pending exports.
   * Never allows resurrecting a revoked/invalidated release back to `active`.
   */
  revokeRelease(params: {
    actor: Actor;
    releaseId: string;
    reason?: string;
    now?: string;
  }):
    | { ok: true; result: RevokeReleaseResult }
    | { ok: false; status: 404 | 409; code: ReleaseErrorCode; message: string } {
    const managed = this.releases.get(params.releaseId);
    if (!managed || !this.canActorAccessRelease(params.actor, managed)) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    const opp = this.opportunities.get(managed.record.opportunityId);
    if (!opp) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    const now = params.now ?? new Date().toISOString();
    const reason = params.reason ?? 'release_revoked';

    managed.record.status = 'revoked';
    managed.record.invalidatedAt = managed.record.invalidatedAt ?? now;
    managed.revocationReason = reason;
    managed.version += 1;

    opp.policyEpoch += 1;
    opp.controlEpoch += 1;
    opp.updatedAt = now;

    const invalidatedDraftIds: string[] = [];
    const invalidatedArtifactIds: string[] = [];
    const invalidatedPendingExportIds: string[] = [];

    for (const exp of this.pendingExports.values()) {
      if (exp.releaseId === params.releaseId && exp.status === 'pending') {
        exp.status = 'invalidated';
        exp.invalidatedAt = now;
        invalidatedPendingExportIds.push(exp.exportId);
      }
    }

    for (const listener of this.cascadeListeners) {
      const cascaded = listener.invalidateByRelease(
        params.releaseId,
        reason,
        now,
      );
      invalidatedDraftIds.push(...cascaded.invalidatedDraftIds);
      invalidatedArtifactIds.push(...cascaded.invalidatedArtifactIds);
    }

    const offlineCopyNotice: OfflineCopyDisposalNotice = {
      noticeId: `disp_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      opportunityId: opp.opportunityId,
      affectedReleaseIds: [params.releaseId],
      remoteRecallImpossible: true,
      manualDisposalRequired: true,
      guidance:
        '许可已撤销，系统内不再允许取回旧内容；如此前已下载至本地磁盘，须由经办人手工处置离线副本。',
      recordedAt: now,
    };
    opp.offlineCopyNotices.push(offlineCopyNotice);

    const authorizedProjection = this.buildAuthorizedProjection(
      params.actor,
      opp,
      invalidatedArtifactIds,
    );

    return {
      ok: true,
      result: {
        release: structuredClone(managed),
        opportunity: structuredClone(opp),
        invalidatedDraftIds: [...new Set(invalidatedDraftIds)].sort(),
        invalidatedArtifactIds: [...new Set(invalidatedArtifactIds)].sort(),
        invalidatedPendingExportIds,
        authorizedProjection,
        offlineCopyNotice,
      },
    };
  }

  /**
   * Enforces irreversible invalidation/revocation: attempting to reactivate a
   * revoked or invalidated release MUST fail (US-039 / US-108).
   */
  attemptResurrectRelease(releaseId: string): {
    ok: false;
    code: 'RESURRECTION_FORBIDDEN';
    message: string;
  } {
    return {
      ok: false,
      code: 'RESURRECTION_FORBIDDEN',
      message: `Release ${releaseId} cannot be resurrected from cache or service restart; issue a fresh release after re-verification`,
    };
  }

  /**
   * US-039: Mark an opportunity's evidence source unreadable (freezes approvals & downloads).
   */
  setSourceReadability(params: {
    opportunityId: string;
    readable: boolean;
    reason?: string;
    now?: string;
  }): OpportunityReleaseState | null {
    const opp = this.opportunities.get(params.opportunityId);
    if (!opp) return null;
    opp.sourceReadable = params.readable;
    opp.sourceFreezeReason = params.readable
      ? null
      : (params.reason ?? '证据来源暂时不可读，已冻结放行与下载并保留待办');
    opp.updatedAt = params.now ?? new Date().toISOString();
    return structuredClone(opp);
  }

  /**
   * US-039: Recover source readability and re-verify version, authorization, and dependencies.
   * If upstream evidence changed during outage, invalidates all old releases/drafts/artifacts
   * and requires a fresh full 03 -> release -> 04 -> review -> download chain.
   */
  recoverSourceAndReverify(params: {
    actor: Actor;
    opportunityId: string;
    recoveredEvidenceHash?: string;
    updatedEvidence?: {
      sourceTitle: string;
      excerpt: string;
      observedDate?: string;
      verifiesBuyerRole?: boolean;
    };
    now?: string;
  }): SourceRecoveryResult | null {
    const opp = this.opportunities.get(params.opportunityId);
    if (!opp || !this.canActorAccessOpportunity(params.actor, opp)) {
      return null;
    }

    const now = params.now ?? new Date().toISOString();
    opp.sourceReadable = true;
    opp.sourceFreezeReason = null;
    opp.updatedAt = now;

    const hashChanged =
      params.recoveredEvidenceHash !== undefined &&
      params.recoveredEvidenceHash !== opp.sourceEvidenceHash;
    const evidenceChanged = Boolean(params.updatedEvidence) || hashChanged;

    if (evidenceChanged) {
      const invalidationResult = this.invalidateOpportunityCascade({
        actor: params.actor,
        opportunityId: opp.opportunityId,
        triggerReason: 'evidence_revised',
        newEvidence: params.updatedEvidence,
        now,
      });
      const updatedOpp = this.opportunities.get(opp.opportunityId)!;
      return {
        opportunityId: opp.opportunityId,
        sourceReadable: true,
        evidenceChanged: true,
        requiresFullResignChain: true,
        reverifiedEvidenceVersion: updatedOpp.evidenceVersion,
        reverifiedPolicyEpoch: updatedOpp.policyEpoch,
        invalidationResult,
        message:
          '来源恢复后检测到依据已变更，旧许可与旧稿件已全部失效，须重新完成 03 核查、许可签发、04 起稿、复核与下载。',
      };
    }

    return {
      opportunityId: opp.opportunityId,
      sourceReadable: true,
      evidenceChanged: false,
      requiresFullResignChain: false,
      reverifiedEvidenceVersion: opp.evidenceVersion,
      reverifiedPolicyEpoch: opp.policyEpoch,
      invalidationResult: null,
      message: '来源恢复且当前版本摘要一致，可继续按当前有效授权版本办理。',
    };
  }

  /**
   * US-032: Mid-flight human takeover bumps the fencing epoch so delayed writes
   * from a superseded executor are rejected deterministically.
   */
  recordHumanTakeover(params: {
    actor: Actor;
    opportunityId: string;
    now?: string;
  }): HumanTakeoverResult | null {
    const opp = this.opportunities.get(params.opportunityId);
    if (!opp || !this.canActorAccessOpportunity(params.actor, opp)) {
      return null;
    }
    const previousFenceEpoch = opp.takeoverFenceEpoch;
    opp.takeoverFenceEpoch += 1;
    opp.activeTakeoverActorId = params.actor.actorId;
    const recordedAt = params.now ?? new Date().toISOString();
    opp.updatedAt = recordedAt;

    return {
      opportunityId: opp.opportunityId,
      previousFenceEpoch,
      newFenceEpoch: opp.takeoverFenceEpoch,
      takeoverActorId: params.actor.actorId,
      recordedAt,
    };
  }

  assertWriteFenceValid(
    opportunityId: string,
    presentedFenceEpoch: number,
  ):
    | { ok: true }
    | { ok: false; code: 'STALE_FENCE_REJECTED'; message: string } {
    const opp = this.opportunities.get(opportunityId);
    if (!opp || presentedFenceEpoch !== opp.takeoverFenceEpoch) {
      return {
        ok: false,
        code: 'STALE_FENCE_REJECTED',
        message: `Stale executor fence epoch ${presentedFenceEpoch} rejected after human takeover`,
      };
    }
    return { ok: true };
  }

  /**
   * Registers a pending export job linked to an opportunity/release so invalidation
   * cascades cancel it atomically.
   */
  registerPendingExport(params: {
    opportunityId: string;
    releaseId: string;
    artifactId: string | null;
    now?: string;
  }): PendingExportJob | null {
    const opp = this.opportunities.get(params.opportunityId);
    if (!opp) return null;
    const job: PendingExportJob = {
      exportId: `exp_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      tenantId: opp.tenantId,
      projectId: opp.projectId,
      opportunityId: opp.opportunityId,
      releaseId: params.releaseId,
      artifactId: params.artifactId,
      status: 'pending',
      createdAt: params.now ?? new Date().toISOString(),
      invalidatedAt: null,
    };
    this.pendingExports.set(job.exportId, job);
    return structuredClone(job);
  }

  private listAuthorizedInvalidatedReleaseIds(
    actor: Actor,
    opportunityId: string,
  ): string[] {
    const ids: string[] = [];
    for (const rel of this.releases.values()) {
      if (
        rel.record.opportunityId === opportunityId &&
        (rel.record.status === 'invalidated' || rel.record.status === 'revoked') &&
        this.canActorAccessRelease(actor, rel)
      ) {
        ids.push(rel.record.releaseId);
      }
    }
    return ids.sort();
  }

  private buildAuthorizedProjection(
    actor: Actor,
    opp: OpportunityReleaseState,
    invalidatedArtifactIds: string[],
  ): FrontendAuthorizedProjection {
    const visibleReleases = this.listAuthorizedInvalidatedReleaseIds(
      actor,
      opp.opportunityId,
    );
    // Filter hidden artifact IDs for non-sme_owner callers (G05)
    const visibleArtifacts =
      actor.role === 'sme_owner'
        ? [...invalidatedArtifactIds].sort()
        : invalidatedArtifactIds
            .filter((id) => !id.includes('hidden'))
            .sort();

    return FrontendAuthorizedProjectionSchema.parse({
      viewerActorId: actor.actorId,
      tenantId: opp.tenantId,
      opportunityId: opp.opportunityId,
      evidenceVersion: opp.evidenceVersion,
      policyEpoch: opp.policyEpoch,
      authorizedInvalidatedReleaseIds: visibleReleases,
      authorizedInvalidatedArtifactIds: visibleArtifacts,
      authorizedVisibleInvalidatedCount:
        visibleReleases.length + visibleArtifacts.length,
      blockedActions: ['download_artifact', 'export_stage_04_deliverable'],
      nextRecommendedAction: '复核最新证据并重新签发 03→04 摘要许可',
      hiddenDependencyMetadataPresent: false,
    });
  }

  getUniformNotFound(requestId: string): UniformNotFoundError {
    return createUniformNotFoundError(requestId);
  }

  hydrateFromPersisted(params: {
    opportunities?: ReadonlyArray<{
      opportunityId: string;
      evidenceVersion: number;
      policyEpoch: number;
      buyerVerified: boolean;
      updatedAt: string;
    }>;
    releases?: readonly ManagedReleaseRecord[];
  }): void {
    if (params.opportunities) {
      for (const pOpp of params.opportunities) {
        const existing = this.opportunities.get(pOpp.opportunityId);
        if (existing) {
          existing.evidenceVersion = pOpp.evidenceVersion;
          existing.policyEpoch = pOpp.policyEpoch;
          existing.buyerVerified = pOpp.buyerVerified;
          existing.updatedAt = pOpp.updatedAt;
          if (pOpp.buyerVerified) {
            existing.missingEvidence = existing.missingEvidence.filter(
              (m) => !m.blocksStage04Release,
            );
          }
        }
      }
    }
    if (params.releases) {
      for (const rel of params.releases) {
        this.releases.set(rel.record.releaseId, structuredClone(rel));
      }
    }
  }

  captureReleaseSnapshot(releaseId: string): ManagedReleaseRecord | null {
    const existing = this.releases.get(releaseId);
    return existing ? structuredClone(existing) : null;
  }

  restoreReleaseSnapshot(
    releaseId: string,
    snapshot: ManagedReleaseRecord | null,
  ): void {
    if (snapshot) {
      this.releases.set(releaseId, structuredClone(snapshot));
    } else {
      this.releases.delete(releaseId);
    }
  }
}

declare global {
  var __opcorbitReleaseStore: ReleaseStore | undefined;
}

export function getReleaseStore(): ReleaseStore {
  if (!globalThis.__opcorbitReleaseStore) {
    globalThis.__opcorbitReleaseStore = new ReleaseStore();
  }
  return globalThis.__opcorbitReleaseStore;
}

export function resetReleaseStore(): ReleaseStore {
  globalThis.__opcorbitReleaseStore = new ReleaseStore();
  return globalThis.__opcorbitReleaseStore;
}

/**
 * Convenience top-level function for issuing a digest-bound release on the
 * active store (or an explicit store instance).
 */
export function issueDigestBoundRelease(
  input: IssueDigestBoundReleaseInput,
  store: ReleaseStore = getReleaseStore(),
): IssueReleaseResult {
  return store.issueDigestBoundRelease(input);
}
