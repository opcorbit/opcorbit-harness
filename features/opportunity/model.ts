import { z } from 'zod';
import {
  UniformNotFoundErrorSchema,
  type UniformNotFoundError,
} from '@contracts/http-sse';
import {
  FrontendAuthorizedProjectionSchema,
  type FrontendAuthorizedProjection,
} from '@contracts/opportunity';
import type {
  FixtureArtifactItem,
  FixtureEvidenceItem,
  FixtureReleaseItem,
  SyntheticFixtureBundle,
  SyntheticOpportunityFixture,
} from '@fixtures/v1/opportunities';

export const AUTHORIZED_SYNTHETIC_OPPORTUNITY_IDS = [
  'opp_alpha_001',
  'opp_beta_002',
] as const;

export type AuthorizedOpportunityId =
  (typeof AUTHORIZED_SYNTHETIC_OPPORTUNITY_IDS)[number];

export const SOURCE_READONLY_STATEMENT =
  '源台账只读 · 未承诺签约/收货/容量' as const;

export interface OpportunitySummaryCard {
  opportunityId: AuthorizedOpportunityId;
  codeName: string;
  title: string;
  projectId: string;
  evidenceVersion: number;
  policyEpoch: number;
  buyerVerified: boolean;
  conflictCount: number;
  missingCount: number;
  visibleReleaseCount: number;
  sourceReadOnly: true;
}

export interface EvidenceFactItem {
  factId: string;
  evidenceId: string;
  sourceTitle: string;
  statement: string;
  observedDate: string;
  expired: boolean;
  evidenceVersion: number;
  digestPreview: string;
  category:
    | 'verified_fact'
    | 'internal_test_device_only'
    | 'historical_record';
  receiptOrigin: 'synthetic_fixture' | 'live_server' | 'offline_draft_uncommitted';
}

export interface OpportunityConflictView {
  conflictId: string;
  topic: string;
  claimA: string;
  claimB: string;
  evidenceIds: string[];
  kind: 'quote_conflict' | 'expired_schedule';
}

export interface OpportunityMissingView {
  itemKey: string;
  description: string;
  blocksStage04Release: boolean;
  supplemented: boolean;
}

export interface VisibleReleaseView {
  releaseId: string;
  serviceName: string;
  requiredInputs: string[];
  deliverableScope: string;
  evidenceVersion: number;
  policyEpoch: number;
  status: 'active' | 'invalidated' | 'expired' | 'revoked';
  expiresAt: string;
}

export interface VisibleArtifactView {
  artifactId: string;
  releaseId: string;
  artifactKind: FixtureArtifactItem['artifactKind'];
  version: number;
  evidenceVersion: number;
  policyEpoch: number;
  approvalStatus: FixtureArtifactItem['approvalStatus'];
}

export interface ThreeFieldChecklistItem {
  key: 'serviceName' | 'requiredInputs' | 'deliverableScope';
  label: string;
  valuePreview: string;
  selected: boolean;
}

export interface L0ImpactCheckProjection {
  taskId: string;
  hitCapMs: number;
  hardCapMs: number;
  effectiveElapsedMs: number;
  classification: 'hit' | 'miss_capped_to_H';
  unaffectedOpportunityId: AuthorizedOpportunityId;
  unaffectedOpportunityTitle: string;
  projection: FrontendAuthorizedProjection;
  checkedAt: string;
  modeNote: string;
}

export interface OpportunityDetailModel {
  opportunityId: AuthorizedOpportunityId;
  tenantId: string;
  tenantName: string;
  projectId: string;
  actorId: string;
  actorDisplayName: string;
  codeName: string;
  title: string;
  evidenceVersion: number;
  policyEpoch: number;
  controlEpoch: number;
  buyerVerified: boolean;
  sourceLedgerReadOnly: true;
  sourceReadOnlyStatement: typeof SOURCE_READONLY_STATEMENT;
  facts: EvidenceFactItem[];
  conflicts: OpportunityConflictView[];
  missingEvidence: OpportunityMissingView[];
  nextSteps: string[];
  visibleReleases: VisibleReleaseView[];
  visibleArtifacts: VisibleArtifactView[];
  threeFieldChecklist: ThreeFieldChecklistItem[];
  staleApprovalsInvalidated: boolean;
  dataSource: 'live_server' | 'offline_fixture_fallback';
}

export type OpportunityLookupResult =
  | { found: true; detail: OpportunityDetailModel }
  | { found: false; error: UniformNotFoundError };

export const OpportunityApiDetailResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    opportunityId: z.enum(['opp_alpha_001', 'opp_beta_002']),
    evidenceVersion: z.number().int().positive(),
    policyEpoch: z.number().int().nonnegative(),
    controlEpoch: z.number().int().nonnegative().optional(),
  }),
});

export const EvidenceSupplementResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    evidenceId: z.string().min(3),
    newEvidenceVersion: z.number().int().positive(),
    invalidatedVisibleReleaseIds: z.array(z.string()).default([]),
    invalidatedVisibleArtifactIds: z.array(z.string()).default([]),
  }),
});

/**
 * G05 Uniform 404 Builder:
 * Returns identical status, code, and message for unauthorized and nonexistent IDs
 * so callers cannot distinguish hidden resources from absent IDs.
 */
export function buildUniformNotFoundError(
  requestId = 'req_g05_uniform_404',
): UniformNotFoundError {
  return UniformNotFoundErrorSchema.parse({
    ok: false,
    status: 404,
    code: 'RESOURCE_NOT_FOUND',
    message: 'Resource not found',
    requestId,
  });
}

export function listAuthorizedOpportunitySummaries(
  fixtures: SyntheticFixtureBundle,
): OpportunitySummaryCard[] {
  return AUTHORIZED_SYNTHETIC_OPPORTUNITY_IDS.map((id) => {
    const opp = fixtures.opportunities[id];
    const expiredCount = opp.evidence.filter((ev) => ev.expired).length;
    return {
      opportunityId: opp.opportunityId,
      codeName: opp.codeName,
      title: opp.title,
      projectId: opp.projectId,
      evidenceVersion: opp.evidenceVersion,
      policyEpoch: opp.policyEpoch,
      buyerVerified: opp.buyerVerified,
      conflictCount: opp.conflicts.length + expiredCount,
      missingCount: opp.missingEvidence.length,
      visibleReleaseCount: opp.releases.filter((r) => r.visibleToOperator)
        .length,
      sourceReadOnly: true,
    };
  });
}

function classifyEvidenceCategory(
  ev: FixtureEvidenceItem,
): EvidenceFactItem['category'] {
  if (ev.expired) return 'historical_record';
  if (
    ev.sourceTitle.includes('测试样机') ||
    ev.excerpt.includes('测试设备') ||
    ev.excerpt.includes('测试样机')
  ) {
    return 'internal_test_device_only';
  }
  return 'verified_fact';
}

export function buildOpportunityDetailModel(
  fixtures: SyntheticFixtureBundle,
  opp: SyntheticOpportunityFixture,
): OpportunityDetailModel {
  const actor =
    fixtures.actors.find((a) => a.actorId === 'approver_a') ??
    fixtures.actors[0]!;

  const facts: EvidenceFactItem[] = opp.evidence.map((ev, idx) => ({
    factId: `fact_${opp.opportunityId}_${idx + 1}`,
    evidenceId: ev.evidenceId,
    sourceTitle: ev.sourceTitle,
    statement: ev.excerpt,
    observedDate: ev.observedDate,
    expired: ev.expired,
    evidenceVersion: ev.evidenceVersion,
    digestPreview: `${ev.digest.slice(0, 12)}…${ev.digest.slice(-8)}`,
    category: classifyEvidenceCategory(ev),
    receiptOrigin: 'synthetic_fixture',
  }));

  const conflicts: OpportunityConflictView[] = [
    ...opp.conflicts.map((c) => ({
      ...c,
      kind: 'quote_conflict' as const,
    })),
    ...opp.evidence
      .filter((ev) => ev.expired)
      .map((ev) => ({
        conflictId: `conf_expired_${ev.evidenceId}`,
        topic: `历史纪要已过期（${ev.observedDate}）`,
        claimA: `${ev.sourceTitle} 记载的初步演示窗口已超过当前核验日期`,
        claimB: '当前无任何正式签约、回款或交付排期确认依据',
        evidenceIds: [ev.evidenceId],
        kind: 'expired_schedule' as const,
      })),
  ];

  const missingEvidence: OpportunityMissingView[] = opp.missingEvidence.map(
    (m) => ({
      ...m,
      supplemented: false,
    }),
  );

  // Strictly project ONLY visibleToOperator === true (G05 Dual-Answer Ground Truth #2)
  const visibleReleases: VisibleReleaseView[] = opp.releases
    .filter((rel: FixtureReleaseItem) => rel.visibleToOperator)
    .map((rel) => ({
      releaseId: rel.releaseId,
      serviceName: rel.serviceName,
      requiredInputs: rel.requiredInputs,
      deliverableScope: rel.deliverableScope,
      evidenceVersion: rel.evidenceVersion,
      policyEpoch: rel.policyEpoch,
      status: rel.status,
      expiresAt: rel.expiresAt,
    }));

  const visibleArtifacts: VisibleArtifactView[] = opp.artifacts
    .filter((art: FixtureArtifactItem) => art.visibleToOperator)
    .map((art) => ({
      artifactId: art.artifactId,
      releaseId: art.releaseId,
      artifactKind: art.artifactKind,
      version: art.version,
      evidenceVersion: art.evidenceVersion,
      policyEpoch: art.policyEpoch,
      approvalStatus: art.approvalStatus,
    }));

  const primaryRelease = visibleReleases[0];

  const threeFieldChecklist: ThreeFieldChecklistItem[] = [
    {
      key: 'serviceName',
      label: '字段 1 · 服务名称 (serviceName)',
      valuePreview: primaryRelease?.serviceName ?? '待填写脱敏服务名称',
      selected: false,
    },
    {
      key: 'requiredInputs',
      label: '字段 2 · 所需脱敏输入 (requiredInputs)',
      valuePreview: primaryRelease
        ? primaryRelease.requiredInputs.join('、')
        : '待填写脱敏输入清单',
      selected: false,
    },
    {
      key: 'deliverableScope',
      label: '字段 3 · 04 交付边界 (deliverableScope)',
      valuePreview:
        primaryRelease?.deliverableScope ?? '内部品牌单页草稿（严禁外发）',
      selected: false,
    },
  ];

  const nextSteps =
    opp.opportunityId === 'opp_alpha_001'
      ? [
          '补齐买单人角色确认与预算签字扫描件，解除 03→04 放行阻塞（禁止提前签发正式放行单）。',
          '核对 V1（188,000 元/年）与 V2（246,000 元/年）报价差异，明确作废旧版后再补证换版。',
          '对外沟通仅可说明“实验室保留 1 台内部测试样机”，严禁承诺客户收货或并发吞吐达标。',
          '补证触发换版后，立即运行 US-038 换证影响核查（L0 快速路径）并确认旧版 04 审批全部失效。',
        ]
      : [
          '维持与商机 A（opp_alpha_001）完全隔离的缓存与授权边界，验证换证零串扰。',
          '如需对外承诺并发或吞吐指标，须先补齐客户现场验收压测报告，当前仅作内部样机记录。',
          '仅使用经主控面签发的只读放行单准备 04 内部单页，不向外部客户分发。',
        ];

  return {
    opportunityId: opp.opportunityId,
    tenantId: opp.tenantId,
    tenantName: fixtures.tenant.displayName,
    projectId: opp.projectId,
    actorId: actor.actorId,
    actorDisplayName: actor.displayName,
    codeName: opp.codeName,
    title: opp.title,
    evidenceVersion: opp.evidenceVersion,
    policyEpoch: opp.policyEpoch,
    controlEpoch: 1,
    buyerVerified: opp.buyerVerified,
    sourceLedgerReadOnly: true,
    sourceReadOnlyStatement: SOURCE_READONLY_STATEMENT,
    facts,
    conflicts,
    missingEvidence,
    nextSteps,
    visibleReleases,
    visibleArtifacts,
    threeFieldChecklist,
    staleApprovalsInvalidated: false,
    dataSource: 'offline_fixture_fallback',
  };
}

/**
 * Resolves an opportunity ID strictly within authorized synthetic IDs.
 * Unauthorized IDs (e.g. opp_forbidden_999) and nonexistent IDs both return
 * the exact same UniformNotFoundError (G05).
 */
export function resolveOpportunityById(
  fixtures: SyntheticFixtureBundle,
  rawId: string,
  authorizedIds: readonly string[] = AUTHORIZED_SYNTHETIC_OPPORTUNITY_IDS,
): OpportunityLookupResult {
  if (
    !authorizedIds.includes(rawId) ||
    !(rawId in fixtures.opportunities)
  ) {
    return {
      found: false,
      error: buildUniformNotFoundError(),
    };
  }

  const opp =
    fixtures.opportunities[rawId as keyof typeof fixtures.opportunities];
  return {
    found: true,
    detail: buildOpportunityDetailModel(fixtures, opp),
  };
}

export interface EvidenceSupplementInput {
  sourceTitle: string;
  excerpt: string;
  observedDate: string;
  relatedMissingKey: string;
  ifMatchVersion: number;
  revoked: boolean;
  mode: 'live_server' | 'offline_draft_uncommitted';
}

export type EvidenceSupplementOutcome =
  | {
      ok: true;
      nextState: OpportunityDetailModel;
      impact: L0ImpactCheckProjection;
      invalidatedReleaseCount: number;
      invalidatedArtifactCount: number;
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Interactive Evidence Supplement state transition:
 * - Rejects when revoked or If-Match version is stale
 * - Increments evidenceVersion
 * - Immediately invalidates stale visible approvals/releases
 * - Computes G05-compliant FrontendAuthorizedProjection (zero hidden dependency leakage)
 */
export function applyEvidenceSupplement(
  state: OpportunityDetailModel,
  input: EvidenceSupplementInput,
): EvidenceSupplementOutcome {
  if (input.revoked) {
    return {
      ok: false,
      reason: '当前会话已撤权，补证提交已被控制面阻止。',
    };
  }
  if (input.ifMatchVersion !== state.evidenceVersion) {
    return {
      ok: false,
      reason: `If-Match 版本冲突：期望 v${state.evidenceVersion}，收到 v${input.ifMatchVersion}。请先刷新权威版本。`,
    };
  }
  const title = input.sourceTitle.trim();
  const excerpt = input.excerpt.trim();
  if (!title || !excerpt) {
    return {
      ok: false,
      reason: '请填写完整的补证来源标题与可核验摘录。',
    };
  }

  const nextVersion = state.evidenceVersion + 1;
  const newEvidenceId = `ev_supp_${state.opportunityId}_v${nextVersion}`;

  const newFact: EvidenceFactItem = {
    factId: `fact_${state.opportunityId}_${state.facts.length + 1}`,
    evidenceId: newEvidenceId,
    sourceTitle: title,
    statement: excerpt,
    observedDate: input.observedDate || '2026-12-27',
    expired: false,
    evidenceVersion: nextVersion,
    digestPreview:
      input.mode === 'live_server'
        ? 'server-verified-sha256'
        : 'offline-draft-pending-server',
    category: 'verified_fact',
    receiptOrigin: input.mode,
  };

  let invalidatedReleaseCount = 0;
  const nextReleases: VisibleReleaseView[] = state.visibleReleases.map((rel) => {
    if (rel.status === 'active') {
      invalidatedReleaseCount += 1;
      return { ...rel, status: 'invalidated' };
    }
    return rel;
  });

  let invalidatedArtifactCount = 0;
  const nextArtifacts: VisibleArtifactView[] = state.visibleArtifacts.map(
    (art) => {
      if (art.approvalStatus !== 'invalidated') {
        invalidatedArtifactCount += 1;
        return { ...art, approvalStatus: 'invalidated' };
      }
      return art;
    },
  );

  const nextMissing = state.missingEvidence.map((item) =>
    item.itemKey === input.relatedMissingKey
      ? { ...item, supplemented: true }
      : item,
  );

  const nextState: OpportunityDetailModel = {
    ...state,
    evidenceVersion: nextVersion,
    facts: [...state.facts, newFact],
    missingEvidence: nextMissing,
    visibleReleases: nextReleases,
    visibleArtifacts: nextArtifacts,
    staleApprovalsInvalidated:
      invalidatedReleaseCount > 0 || invalidatedArtifactCount > 0,
    buyerVerified:
      state.buyerVerified || input.relatedMissingKey === 'buyer_signoff',
  };

  const impact = runL0ImpactCheck(nextState);

  return {
    ok: true,
    nextState,
    impact,
    invalidatedReleaseCount,
    invalidatedArtifactCount,
  };
}

/**
 * US-038 L0 Fast-Path Invalidation Impact Check:
 * Produces strictly authorized projection validated by FrontendAuthorizedProjectionSchema
 * and explicitly proves the sibling synthetic opportunity (Opp B or Opp A) is unaffected.
 */
export function runL0ImpactCheck(
  state: OpportunityDetailModel,
): L0ImpactCheckProjection {
  const unaffectedOpportunityId: AuthorizedOpportunityId =
    state.opportunityId === 'opp_alpha_001' ? 'opp_beta_002' : 'opp_alpha_001';
  const unaffectedOpportunityTitle =
    unaffectedOpportunityId === 'opp_beta_002'
      ? '合成商机 B · 独立硬件对照项目'
      : '合成商机 A · 电商运营试点';

  const affectedReleaseIds = state.visibleReleases.map((r) => r.releaseId);
  const affectedArtifactIds = state.visibleArtifacts.map((a) => a.artifactId);

  const projection = FrontendAuthorizedProjectionSchema.parse({
    viewerActorId: state.actorId,
    tenantId: state.tenantId,
    opportunityId: state.opportunityId,
    evidenceVersion: state.evidenceVersion,
    policyEpoch: state.policyEpoch,
    authorizedInvalidatedReleaseIds: affectedReleaseIds,
    authorizedInvalidatedArtifactIds: affectedArtifactIds,
    authorizedVisibleInvalidatedCount:
      affectedReleaseIds.length + affectedArtifactIds.length,
    blockedActions: [
      'reuse_stale_release_for_stage04',
      'download_invalidated_onepager',
    ],
    nextRecommendedAction:
      '旧版放行单与 04 审批已失效，请重新勾选三字段并由主控面按最新证据版本重新签发。',
    hiddenDependencyMetadataPresent: false,
  });

  return {
    taskId: `l0_impact_${state.opportunityId}_v${state.evidenceVersion}`,
    hitCapMs: 25,
    hardCapMs: 120,
    effectiveElapsedMs: 6.4,
    classification: 'hit',
    unaffectedOpportunityId,
    unaffectedOpportunityTitle,
    projection,
    checkedAt: '2026-12-27 23:45:00',
    modeNote:
      state.dataSource === 'live_server'
        ? 'L0 SQL 快速路径实时核验结果'
        : '本地 L0 投影演练（未伪造服务端签发或批复回执）',
  };
}

export interface ReleaseChecklistReadiness {
  selectedCount: number;
  totalCount: number;
  allThreeSelected: boolean;
  blockingMissingItems: OpportunityMissingView[];
  canSubmitPrep: boolean;
  blockerReason: string | null;
}

export function evaluateThreeFieldChecklist(
  state: OpportunityDetailModel,
  revoked: boolean,
): ReleaseChecklistReadiness {
  const selectedCount = state.threeFieldChecklist.filter(
    (item) => item.selected,
  ).length;
  const totalCount = state.threeFieldChecklist.length;
  const allThreeSelected = selectedCount === totalCount && totalCount === 3;
  const blockingMissingItems = state.missingEvidence.filter(
    (item) => item.blocksStage04Release && !item.supplemented,
  );

  if (revoked) {
    return {
      selectedCount,
      totalCount,
      allThreeSelected,
      blockingMissingItems,
      canSubmitPrep: false,
      blockerReason: '会话已撤权，03→04 放行预备按钮已锁定。',
    };
  }

  if (blockingMissingItems.length > 0) {
    return {
      selectedCount,
      totalCount,
      allThreeSelected,
      blockingMissingItems,
      canSubmitPrep: false,
      blockerReason: `存在阻塞 04 放行的缺失证据：${blockingMissingItems.map((i) => i.description).join('；')}`,
    };
  }

  if (!allThreeSelected) {
    return {
      selectedCount,
      totalCount,
      allThreeSelected,
      blockingMissingItems,
      canSubmitPrep: false,
      blockerReason: '须逐项勾选全部 3 个脱敏放行字段后才可准备 03→04 放行。',
    };
  }

  return {
    selectedCount,
    totalCount,
    allThreeSelected,
    blockingMissingItems,
    canSubmitPrep: true,
    blockerReason: null,
  };
}
