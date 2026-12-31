import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Actor } from '@contracts/identity';
import type { UniformNotFoundError } from '@contracts/http-sse';
import {
  EngineeringEvidenceReviewSchema,
  EngineeringEvidenceStageSchema,
  type EngineeringEvidenceReview,
} from '@contracts/extended-w3';

export type EngineeringEvidenceStage = z.infer<
  typeof EngineeringEvidenceStageSchema
>;
export type { EngineeringEvidenceReview };
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { constantWorkLookup, sha256Bytes } from '@/domain/releases';

/**
 * Wave 3 · Slot 4 — P5: Strictly Read-Only Sanitized Engineering Evidence Board
 *
 * Covered User Stories:
 * - US-128: Baseline confirmation — explicitly pin workspace + repo + branch + commit SHA
 * - US-129: Error stack localization — allows `insufficient_evidence` without fabricating causes
 * - US-131: Mobile change review & return — return concrete, itemized issues from mobile/desktop
 * - US-132: Re-verify & close — closes ONLY issues genuinely re-verified against revised commit;
 *           unverified issues stay open and block review closure
 * - US-133: Strict 3-state separation — `modified` vs `merged` vs `deployed`;
 *           NEVER conflates `merged` with `deployed`!
 *
 * Hard Safety Invariants:
 * - `readOnly: true` AND `engineeringExecutionForbidden: true` ALWAYS
 * - NEVER executes shell/git/build/merge/deploy commands (returns 403 ENGINEERING_EXECUTION_FORBIDDEN)
 * - Rejects raw un-sanitized secrets, credentials, private keys, or raw env/log dumps (422)
 */

export const P5_READ_ONLY_BANNER =
  '工程证据只读脱敏看板：仅展示已脱敏基线、报错片段与变更复核记录，严禁在本系统内执行任何代码命令、合入或上线操作。' as const;

export const CommitShaSchema = z.string().regex(/^[a-f0-9]{7,40}$/);

export const ForbiddenExecutionActionSchema = z.enum([
  'execute_command',
  'run_shell',
  'git_push',
  'merge_pr',
  'trigger_deploy',
  'rollback_deploy',
]);

export type ForbiddenExecutionAction = z.infer<
  typeof ForbiddenExecutionActionSchema
>;

export interface SanitizationCheckResult {
  clean: boolean;
  violations: string[];
}

interface SecretDetectionRule {
  ruleId: string;
  label: string;
  pattern: RegExp;
}

const UNSANITIZED_SECRET_OR_RAW_LOG_RULES: readonly SecretDetectionRule[] = [
  {
    ruleId: 'private_key_pem',
    label: 'PEM private key material',
    pattern: /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/i,
  },
  {
    ruleId: 'aws_access_key',
    label: 'AWS access key ID',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    ruleId: 'github_pat',
    label: 'GitHub personal access token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  },
  {
    ruleId: 'provider_api_key',
    label: 'API secret token (sk-/xoxb-/AIza)',
    pattern: /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/,
  },
  {
    ruleId: 'bearer_token',
    label: 'Raw Bearer authorization header',
    pattern: /\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._-]{12,}/i,
  },
  {
    ruleId: 'jwt_token',
    label: 'Raw JWT token',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    ruleId: 'database_url_with_creds',
    label: 'Database connection URI with embedded credentials',
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s]+@[^\s]+/i,
  },
  {
    ruleId: 'env_secret_assignment',
    label: 'Raw secret/password environment assignment',
    pattern: /\b(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|DB_PASSWORD|PRIVATE_KEY|OPCORBIT_AUTH_SECRET)\s*=\s*(?!\[REDACTED\]|REDACTED|\*{3,})[^\s'"]{6,}/i,
  },
  {
    ruleId: 'raw_env_dump_marker',
    label: 'Un-sanitized environment dump or raw system log',
    pattern: /\b(?:RAW_UNSANITIZED_LOG|ENV_DUMP_BEGIN|process\.env\s*=\s*\{)/i,
  },
];

/**
 * Scans arbitrary text payloads for raw un-sanitized secrets or unredacted log dumps.
 */
export function scanForUnsanitizedSecretsOrRawLogs(
  texts: ReadonlyArray<string | null | undefined>,
  explicitRawFlag?: boolean,
): SanitizationCheckResult {
  const violations: string[] = [];

  if (explicitRawFlag === true) {
    violations.push('raw_unsanitized_flag: payload explicitly marked unsanitized/raw');
  }

  for (const text of texts) {
    if (!text) continue;
    for (const rule of UNSANITIZED_SECRET_OR_RAW_LOG_RULES) {
      if (rule.pattern.test(text)) {
        violations.push(`${rule.ruleId}: ${rule.label}`);
      }
    }
  }

  return {
    clean: violations.length === 0,
    violations: [...new Set(violations)],
  };
}

export interface WorkspaceBaselinePin {
  workspaceId: string;
  repoSlug: string;
  branchName: string;
  commitSha: string;
  baselineDigestSha256: string;
  baselineConfirmed: boolean;
  confirmedByActorId: string | null;
  confirmedAt: string | null;
}

export interface ErrorSuspectedLocation {
  filePath: string;
  lineNumber: number;
  symbolName: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface ErrorLocalizationRecord {
  localizationId: string;
  pinnedCommitSha: string;
  sanitizedErrorExcerpt: string;
  verdict: 'root_cause_localized' | 'insufficient_evidence';
  fabricatedCauseForbidden: true;
  suspectedLocations: ErrorSuspectedLocation[];
  missingEvidenceItems: string[];
  summary: string;
  analyzedByActorId: string;
  analyzedAt: string;
}

export interface ChangeReviewIssue {
  issueId: string;
  filePath: string;
  lineRange: string;
  severity: 'blocking' | 'major' | 'minor';
  description: string;
  status: 'open' | 'reverified_closed';
  returnedFromSurface: 'mobile_web' | 'desktop_web' | 'ios_app';
  returnedByActorId: string;
  returnedAt: string;
  reverifiedAt: string | null;
  reverifiedByActorId: string | null;
  reverifiedCommitSha: string | null;
  reverificationEvidence: string | null;
}

export interface StageSeparationState {
  stage: EngineeringEvidenceStage;
  isModified: true;
  isMerged: boolean;
  isDeployed: boolean;
  mergedVsDeployedWarning: string;
  prNumber: number | null;
  mergeCommitSha: string | null;
  mergedAt: string | null;
  deploymentRef: string | null;
  deploymentEnvironment: string | null;
  deployedAt: string | null;
  deploymentEvidenceDigestSha256: string | null;
}

export interface ManagedEngineeringEvidenceBoard {
  review: EngineeringEvidenceReview;
  title: string;
  baseline: WorkspaceBaselinePin;
  stageState: StageSeparationState;
  reviewLifecycleStatus:
    | 'awaiting_baseline'
    | 'in_review'
    | 'returned_with_issues'
    | 'closed_verified';
  localizations: ErrorLocalizationRecord[];
  issues: ChangeReviewIssue[];
  sanitizationVerified: true;
  visibleToOperator: boolean;
  recordVersion: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  closedByActorId: string | null;
}

export type P5ErrorCode =
  | 'RESOURCE_NOT_FOUND'
  | 'ENGINEERING_EXECUTION_FORBIDDEN'
  | 'UNSANITIZED_SECRET_OR_RAW_LOG_REJECTED'
  | 'INVALID_ENGINEERING_PAYLOAD'
  | 'BASELINE_NOT_CONFIRMED'
  | 'BASELINE_MISMATCH_RECONFIRM_REQUIRED'
  | 'INSUFFICIENT_EVIDENCE_FOR_LOCALIZATION'
  | 'CONCRETE_ISSUE_REQUIRED_FOR_RETURN'
  | 'PER_ISSUE_REVERIFICATION_REQUIRED'
  | 'UNVERIFIED_ISSUES_REMAIN_OPEN'
  | 'STAGE_CONFLATION_FORBIDDEN'
  | 'DEPLOYMENT_REF_REQUIRED';

export type P5ServiceResult<T> =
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
      status: 403 | 409 | 422;
      code: Exclude<P5ErrorCode, 'RESOURCE_NOT_FOUND'>;
      message: string;
      details?: Record<string, unknown>;
    };

export interface CreateEngineeringBoardInput {
  actor: Actor;
  projectId: string;
  title: string;
  workspaceId: string;
  repoSlug: string;
  branchName: string;
  commitSha: string;
  stage: EngineeringEvidenceStage;
  prNumber?: number | null;
  mergeCommitSha?: string | null;
  mergedAt?: string | null;
  deploymentRef?: string | null;
  deploymentEnvironment?: string | null;
  deployedAt?: string | null;
  claimDeployed?: boolean;
  evidenceSummary: string;
  sanitized?: boolean;
  executeCommand?: string;
  attemptMergeOrDeploy?: boolean;
  confirmBaselineNow?: boolean;
  visibleToOperator?: boolean;
  now?: string;
}

export interface ConfirmBaselineInput {
  actor: Actor;
  reviewId: string;
  expectedWorkspaceId: string;
  expectedCommitSha: string;
  branchName?: string;
  requestId?: string;
  now?: string;
}

export interface LocalizeErrorInput {
  actor: Actor;
  reviewId: string;
  pinnedCommitSha: string;
  sanitizedErrorExcerpt: string;
  sanitized?: boolean;
  evidenceSufficient: boolean;
  suspectedLocations?: ErrorSuspectedLocation[];
  missingEvidenceItems?: string[];
  summary: string;
  requestId?: string;
  now?: string;
}

export interface ReturnChangeIssuesInput {
  actor: Actor;
  reviewId: string;
  pinnedCommitSha: string;
  clientSurface: 'mobile_web' | 'desktop_web' | 'ios_app';
  issues: Array<{
    filePath: string;
    lineRange: string;
    severity: 'blocking' | 'major' | 'minor';
    description: string;
  }>;
  requestId?: string;
  now?: string;
}

export interface ReverifyIssuesInput {
  actor: Actor;
  reviewId: string;
  revisedCommitSha: string;
  verifications: Array<{
    issueId: string;
    verifiedPass: boolean;
    verificationEvidence: string;
  }>;
  requestId?: string;
  now?: string;
}

export interface ReverifyIssuesOutput {
  board: ManagedEngineeringEvidenceBoard;
  newlyClosedIssueIds: string[];
  remainingOpenIssueIds: string[];
  readyToClose: boolean;
}

export interface CloseReviewInput {
  actor: Actor;
  reviewId: string;
  closingSummary: string;
  requestId?: string;
  now?: string;
}

export interface UpdateEvidenceStageInput {
  actor: Actor;
  reviewId: string;
  stage: EngineeringEvidenceStage;
  commitSha: string;
  prNumber?: number | null;
  mergeCommitSha?: string | null;
  mergedAt?: string | null;
  deploymentRef?: string | null;
  deploymentEnvironment?: string | null;
  deployedAt?: string | null;
  claimDeployed?: boolean;
  evidenceSummary: string;
  sanitized?: boolean;
  attemptMergeOrDeploy?: boolean;
  requestId?: string;
  now?: string;
}

function sha256Text(text: string): string {
  return sha256Bytes(new TextEncoder().encode(text));
}

function buildStageSeparationState(params: {
  stage: EngineeringEvidenceStage;
  commitSha: string;
  prNumber: number | null;
  mergeCommitSha: string | null;
  mergedAt: string | null;
  deploymentRef: string | null;
  deploymentEnvironment: string | null;
  deployedAt: string | null;
  claimDeployed?: boolean;
  now: string;
}):
  | { ok: true; state: StageSeparationState }
  | {
      ok: false;
      status: 422;
      code: 'STAGE_CONFLATION_FORBIDDEN' | 'DEPLOYMENT_REF_REQUIRED';
      message: string;
    } {
  if (params.stage === 'modified') {
    if (
      params.deploymentRef !== null ||
      params.claimDeployed === true ||
      params.mergedAt !== null
    ) {
      return {
        ok: false,
        status: 422,
        code: 'STAGE_CONFLATION_FORBIDDEN',
        message:
          '已改 (modified) 阶段不得声称已合入或已上线，必须与 merged / deployed 严格分列',
      };
    }
    return {
      ok: true,
      state: {
        stage: 'modified',
        isModified: true,
        isMerged: false,
        isDeployed: false,
        mergedVsDeployedWarning: '仅本地/分支已改 (modified)，尚未合入也未上线',
        prNumber: params.prNumber,
        mergeCommitSha: null,
        mergedAt: null,
        deploymentRef: null,
        deploymentEnvironment: null,
        deployedAt: null,
        deploymentEvidenceDigestSha256: null,
      },
    };
  }

  if (params.stage === 'merged') {
    if (params.claimDeployed === true || params.deploymentRef !== null) {
      return {
        ok: false,
        status: 422,
        code: 'STAGE_CONFLATION_FORBIDDEN',
        message:
          '严禁将已合入 (merged) 等同为已上线 (deployed)：merged 阶段不可携带 deploymentRef 或宣称已上线',
      };
    }
    if (!params.prNumber || params.prNumber <= 0) {
      return {
        ok: false,
        status: 422,
        code: 'STAGE_CONFLATION_FORBIDDEN',
        message: '已合入 (merged) 阶段必须提供有效的 PR 编号 (prNumber > 0)',
      };
    }
    return {
      ok: true,
      state: {
        stage: 'merged',
        isModified: true,
        isMerged: true,
        isDeployed: false,
        mergedVsDeployedWarning:
          '已合入目标分支 (merged)，但尚未确认上线 (isDeployed: false) — 请勿将已合入当作已上线',
        prNumber: params.prNumber,
        mergeCommitSha: params.mergeCommitSha ?? params.commitSha,
        mergedAt: params.mergedAt ?? params.now,
        deploymentRef: null,
        deploymentEnvironment: null,
        deployedAt: null,
        deploymentEvidenceDigestSha256: null,
      },
    };
  }

  // stage === 'deployed'
  if (!params.deploymentRef || params.deploymentRef.trim().length === 0) {
    return {
      ok: false,
      status: 422,
      code: 'DEPLOYMENT_REF_REQUIRED',
      message:
        '真的已上线 (deployed) 必须提供明确的部署凭证引用 (deploymentRef)，不可仅凭已合入推定上线',
    };
  }
  if (!params.prNumber || params.prNumber <= 0) {
    return {
      ok: false,
      status: 422,
      code: 'STAGE_CONFLATION_FORBIDDEN',
      message: '已上线 (deployed) 阶段必须关联已合入的 PR 编号 (prNumber > 0)',
    };
  }

  const trimmedRef = params.deploymentRef.trim();
  const env = params.deploymentEnvironment?.trim() || 'production';
  const deployedAt = params.deployedAt ?? params.now;
  return {
    ok: true,
    state: {
      stage: 'deployed',
      isModified: true,
      isMerged: true,
      isDeployed: true,
      mergedVsDeployedWarning: `已核验真实上线 (deployed · ${env} · ${trimmedRef})`,
      prNumber: params.prNumber,
      mergeCommitSha: params.mergeCommitSha ?? params.commitSha,
      mergedAt: params.mergedAt ?? deployedAt,
      deploymentRef: trimmedRef,
      deploymentEnvironment: env,
      deployedAt,
      deploymentEvidenceDigestSha256: sha256Text(
        `${params.commitSha}:${params.prNumber}:${env}:${trimmedRef}:${deployedAt}`,
      ),
    },
  };
}

function buildDummyBoard(): ManagedEngineeringEvidenceBoard {
  const now = '2026-12-28T00:00:00.000Z';
  const sha = '0000000';
  return {
    review: {
      reviewId: 'eer_dummy_000',
      tenantId: 'tenant_dummy_000',
      projectId: 'proj_dummy_000',
      readOnly: true,
      engineeringExecutionForbidden: true,
      stage: 'modified',
      commitSha: sha,
      prNumber: null,
      deploymentRef: null,
      evidenceSummary: 'placeholder',
      reviewedAt: now,
    },
    title: 'placeholder',
    baseline: {
      workspaceId: 'ws_dummy',
      repoSlug: 'dummy/repo',
      branchName: 'main',
      commitSha: sha,
      baselineDigestSha256: '0'.repeat(64),
      baselineConfirmed: false,
      confirmedByActorId: null,
      confirmedAt: null,
    },
    stageState: {
      stage: 'modified',
      isModified: true,
      isMerged: false,
      isDeployed: false,
      mergedVsDeployedWarning: 'placeholder',
      prNumber: null,
      mergeCommitSha: null,
      mergedAt: null,
      deploymentRef: null,
      deploymentEnvironment: null,
      deployedAt: null,
      deploymentEvidenceDigestSha256: null,
    },
    reviewLifecycleStatus: 'awaiting_baseline',
    localizations: [],
    issues: [],
    sanitizationVerified: true,
    visibleToOperator: false,
    recordVersion: 1,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    closedByActorId: null,
  };
}

export class EngineeringEvidenceP5Service {
  private readonly boards = new Map<string, ManagedEngineeringEvidenceBoard>();
  private readonly dummyBoard = buildDummyBoard();
  private boardCollectionVersion = 1;

  constructor() {
    this.seedFromFixtures();
  }

  getCollectionVersion(): number {
    return this.boardCollectionVersion;
  }

  private bumpCollectionVersion(): number {
    this.boardCollectionVersion += 1;
    return this.boardCollectionVersion;
  }

  private seedFromFixtures(): void {
    const fixtures = loadSyntheticFixtures();
    const seedNow = '2026-12-28T01:05:00.000Z';

    const alphaOpp = fixtures.opportunities.opp_alpha_001;
    const betaOpp = fixtures.opportunities.opp_beta_002;

    const alphaReviewId = 'eer_alpha_seed_001';
    const alphaCommit = 'deb5d5e';
    const alphaBoard: ManagedEngineeringEvidenceBoard = {
      review: EngineeringEvidenceReviewSchema.parse({
        reviewId: alphaReviewId,
        tenantId: alphaOpp.tenantId,
        projectId: alphaOpp.projectId,
        readOnly: true,
        engineeringExecutionForbidden: true,
        stage: 'merged',
        commitSha: alphaCommit,
        prNumber: 142,
        deploymentRef: null,
        evidenceSummary:
          '已完成 PR #142 合入主分支（已脱敏构建证据），当前尚未进入生产上线阶段。',
        reviewedAt: seedNow,
      }),
      title: '商机甲网关限流修复只读证据板',
      baseline: {
        workspaceId: 'ws_opcorbit_mac48g_alpha',
        repoSlug: 'zanehu-ai/opcorbit-harness',
        branchName: 'integration/v2-164us',
        commitSha: alphaCommit,
        baselineDigestSha256: sha256Text(
          `ws_opcorbit_mac48g_alpha:zanehu-ai/opcorbit-harness:integration/v2-164us:${alphaCommit}`,
        ),
        baselineConfirmed: true,
        confirmedByActorId: 'approver_a',
        confirmedAt: seedNow,
      },
      stageState: {
        stage: 'merged',
        isModified: true,
        isMerged: true,
        isDeployed: false,
        mergedVsDeployedWarning:
          '已合入目标分支 (merged)，但尚未确认上线 (isDeployed: false) — 请勿将已合入当作已上线',
        prNumber: 142,
        mergeCommitSha: alphaCommit,
        mergedAt: seedNow,
        deploymentRef: null,
        deploymentEnvironment: null,
        deployedAt: null,
        deploymentEvidenceDigestSha256: null,
      },
      reviewLifecycleStatus: 'in_review',
      localizations: [
        {
          localizationId: 'loc_alpha_seed_001',
          pinnedCommitSha: alphaCommit,
          sanitizedErrorExcerpt:
            'TimeoutError: upstream quota check exceeded 3000ms at src/http/errors.ts:112 [REDACTED_TOKEN]',
          verdict: 'insufficient_evidence',
          fabricatedCauseForbidden: true,
          suspectedLocations: [],
          missingEvidenceItems: [
            '需要脱敏后的 PG 慢查询计划摘要',
            '需要同时间窗控制面心跳延迟统计',
          ],
          summary: '仅凭单条脱敏超时日志尚不足以锁定根因，需补充慢查询摘要后再判责。',
          analyzedByActorId: 'reviewer_b',
          analyzedAt: seedNow,
        },
      ],
      issues: [],
      sanitizationVerified: true,
      visibleToOperator: true,
      recordVersion: 1,
      createdAt: seedNow,
      updatedAt: seedNow,
      closedAt: null,
      closedByActorId: null,
    };
    this.boards.set(alphaReviewId, alphaBoard);

    // Seed a Beta project board (inaccessible to proj_synth_pilot_a-only actors -> G05 404 test)
    const betaReviewId = 'eer_beta_seed_002';
    const betaCommit = 'b47e3ac';
    const betaBoard: ManagedEngineeringEvidenceBoard = {
      review: EngineeringEvidenceReviewSchema.parse({
        reviewId: betaReviewId,
        tenantId: betaOpp.tenantId,
        projectId: betaOpp.projectId,
        readOnly: true,
        engineeringExecutionForbidden: true,
        stage: 'modified',
        commitSha: betaCommit,
        prNumber: null,
        deploymentRef: null,
        evidenceSummary: '项目乙本地分支脱敏改动证据（仅 modified 阶段）。',
        reviewedAt: seedNow,
      }),
      title: '项目乙隔离证据板',
      baseline: {
        workspaceId: 'ws_opcorbit_mac48g_beta',
        repoSlug: 'zanehu-ai/opcorbit-harness',
        branchName: 'feat/beta-only',
        commitSha: betaCommit,
        baselineDigestSha256: sha256Text(
          `ws_opcorbit_mac48g_beta:zanehu-ai/opcorbit-harness:feat/beta-only:${betaCommit}`,
        ),
        baselineConfirmed: false,
        confirmedByActorId: null,
        confirmedAt: null,
      },
      stageState: {
        stage: 'modified',
        isModified: true,
        isMerged: false,
        isDeployed: false,
        mergedVsDeployedWarning: '仅本地/分支已改 (modified)，尚未合入也未上线',
        prNumber: null,
        mergeCommitSha: null,
        mergedAt: null,
        deploymentRef: null,
        deploymentEnvironment: null,
        deployedAt: null,
        deploymentEvidenceDigestSha256: null,
      },
      reviewLifecycleStatus: 'awaiting_baseline',
      localizations: [],
      issues: [],
      sanitizationVerified: true,
      visibleToOperator: false,
      recordVersion: 1,
      createdAt: seedNow,
      updatedAt: seedNow,
      closedAt: null,
      closedByActorId: null,
    };
    this.boards.set(betaReviewId, betaBoard);
  }

  private canActorAccess(
    actor: Actor,
    board: ManagedEngineeringEvidenceBoard,
  ): boolean {
    if (!actor.active) return false;
    if (actor.tenantId !== board.review.tenantId) return false;
    if (!actor.allowedProjectIds.includes(board.review.projectId)) return false;
    if (!board.visibleToOperator && actor.role !== 'sme_owner') return false;
    return true;
  }

  listAuthorizedBoards(
    actor: Actor,
    stageFilter?: EngineeringEvidenceStage,
  ): ManagedEngineeringEvidenceBoard[] {
    const out: ManagedEngineeringEvidenceBoard[] = [];
    for (const board of this.boards.values()) {
      if (stageFilter && board.review.stage !== stageFilter) continue;
      if (this.canActorAccess(actor, board)) {
        out.push(structuredClone(board));
      }
    }
    return out.sort((a, b) =>
      a.review.reviewId.localeCompare(b.review.reviewId),
    );
  }

  getBoardConstantWork(
    actor: Actor,
    reviewId: string,
    requestId: string = `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
  ): P5ServiceResult<ManagedEngineeringEvidenceBoard> {
    const lookup = constantWorkLookup<ManagedEngineeringEvidenceBoard>({
      targetId: reviewId,
      requestId,
      entries: this.boards.entries(),
      fallbackRecord: this.dummyBoard,
      isAuthorized: (candidate) => this.canActorAccess(actor, candidate),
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
   * Explicitly blocks any engineering execution, merge, or deploy command attempt.
   */
  rejectForbiddenExecution(actionName: string): P5ServiceResult<never> {
    return {
      ok: false,
      status: 403,
      code: 'ENGINEERING_EXECUTION_FORBIDDEN',
      message: `工程证据看板严格只读，禁止执行 "${actionName}"（严禁运行命令、合入代码或触发上线）`,
      details: {
        readOnly: true,
        engineeringExecutionForbidden: true,
        rejectedAction: actionName,
      },
    };
  }

  /**
   * Creates a strictly read-only, sanitized P5 engineering evidence board pinned
   * to an explicit workspace + commit SHA (`US-128`, `US-133`).
   */
  createEvidenceBoard(
    input: CreateEngineeringBoardInput,
  ): P5ServiceResult<ManagedEngineeringEvidenceBoard> {
    if (input.executeCommand || input.attemptMergeOrDeploy) {
      return this.rejectForbiddenExecution(
        input.executeCommand ?? 'merge_or_deploy',
      );
    }

    if (
      !input.actor.active ||
      !input.actor.allowedProjectIds.includes(input.projectId)
    ) {
      const dummy = constantWorkLookup<ManagedEngineeringEvidenceBoard>({
        targetId: '__force_uniform_404__',
        requestId: `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        entries: this.boards.entries(),
        fallbackRecord: this.dummyBoard,
        isAuthorized: () => false,
      });
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        error: dummy.foundAndAuthorized
          ? {
              ok: false,
              status: 404,
              code: 'RESOURCE_NOT_FOUND',
              message: 'Resource not found',
              requestId: 'req_uniform_404',
            }
          : dummy.error,
        serializedBody: dummy.foundAndAuthorized
          ? '{"code":"NOT_FOUND","message":"Resource not found"}'
          : dummy.serializedBody,
      };
    }

    // Validate workspace & commit SHA pinning
    const shaParsed = CommitShaSchema.safeParse(input.commitSha);
    if (!shaParsed.success) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ENGINEERING_PAYLOAD',
        message: 'commitSha 必须为 7-40 位小写十六进制提交哈希',
      };
    }

    if (
      !input.workspaceId.trim() ||
      !input.repoSlug.trim() ||
      !input.branchName.trim()
    ) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ENGINEERING_PAYLOAD',
        message: '必须明确固定 workspaceId、repoSlug 与 branchName 基线信息',
      };
    }

    // Strict secret & raw log sanitization check
    const scan = scanForUnsanitizedSecretsOrRawLogs(
      [
        input.title,
        input.evidenceSummary,
        input.deploymentRef,
        input.workspaceId,
        input.branchName,
      ],
      input.sanitized === false,
    );
    if (!scan.clean) {
      return {
        ok: false,
        status: 422,
        code: 'UNSANITIZED_SECRET_OR_RAW_LOG_REJECTED',
        message: `检测到未脱敏密钥或原始日志，已拒绝入板：${scan.violations.join('; ')}`,
        details: { violations: scan.violations },
      };
    }

    const now = input.now ?? new Date().toISOString();
    const stageBuilt = buildStageSeparationState({
      stage: input.stage,
      commitSha: input.commitSha,
      prNumber: input.prNumber ?? null,
      mergeCommitSha: input.mergeCommitSha ?? null,
      mergedAt: input.mergedAt ?? null,
      deploymentRef: input.deploymentRef ?? null,
      deploymentEnvironment: input.deploymentEnvironment ?? null,
      deployedAt: input.deployedAt ?? null,
      claimDeployed: input.claimDeployed,
      now,
    });
    if (!stageBuilt.ok) {
      return stageBuilt;
    }

    const reviewId = `eer_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const parsedReview = EngineeringEvidenceReviewSchema.safeParse({
      reviewId,
      tenantId: input.actor.tenantId,
      projectId: input.projectId,
      readOnly: true,
      engineeringExecutionForbidden: true,
      stage: stageBuilt.state.stage,
      commitSha: input.commitSha,
      prNumber: stageBuilt.state.prNumber,
      deploymentRef: stageBuilt.state.deploymentRef,
      evidenceSummary: input.evidenceSummary.trim(),
      reviewedAt: now,
    });

    if (!parsedReview.success) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ENGINEERING_PAYLOAD',
        message:
          parsedReview.error.issues[0]?.message ??
          'EngineeringEvidenceReviewSchema validation failed',
      };
    }

    const confirmed = input.confirmBaselineNow === true;
    const baseline: WorkspaceBaselinePin = {
      workspaceId: input.workspaceId.trim(),
      repoSlug: input.repoSlug.trim(),
      branchName: input.branchName.trim(),
      commitSha: input.commitSha,
      baselineDigestSha256: sha256Text(
        `${input.workspaceId.trim()}:${input.repoSlug.trim()}:${input.branchName.trim()}:${input.commitSha}`,
      ),
      baselineConfirmed: confirmed,
      confirmedByActorId: confirmed ? input.actor.actorId : null,
      confirmedAt: confirmed ? now : null,
    };

    const board: ManagedEngineeringEvidenceBoard = {
      review: parsedReview.data,
      title: input.title.trim(),
      baseline,
      stageState: stageBuilt.state,
      reviewLifecycleStatus: confirmed ? 'in_review' : 'awaiting_baseline',
      localizations: [],
      issues: [],
      sanitizationVerified: true,
      visibleToOperator: input.visibleToOperator ?? true,
      recordVersion: 1,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      closedByActorId: null,
    };

    this.boards.set(reviewId, board);
    this.bumpCollectionVersion();

    return {
      ok: true,
      data: structuredClone(board),
    };
  }

  /**
   * US-128: Explicitly confirm pinned workspace + commit SHA baseline before reviewing.
   */
  confirmBaseline(
    input: ConfirmBaselineInput,
  ): P5ServiceResult<ManagedEngineeringEvidenceBoard> {
    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const lookup = constantWorkLookup<ManagedEngineeringEvidenceBoard>({
      targetId: input.reviewId,
      requestId,
      entries: this.boards.entries(),
      fallbackRecord: this.dummyBoard,
      isAuthorized: (candidate) => this.canActorAccess(input.actor, candidate),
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

    const board = lookup.value;
    if (
      board.baseline.workspaceId !== input.expectedWorkspaceId.trim() ||
      board.baseline.commitSha !== input.expectedCommitSha.trim() ||
      (input.branchName && board.baseline.branchName !== input.branchName.trim())
    ) {
      return {
        ok: false,
        status: 409,
        code: 'BASELINE_MISMATCH_RECONFIRM_REQUIRED',
        message: `工作区或基线提交不匹配：当前固定为 ${board.baseline.workspaceId}@${board.baseline.commitSha}，收到 ${input.expectedWorkspaceId}@${input.expectedCommitSha}`,
        details: {
          pinnedWorkspaceId: board.baseline.workspaceId,
          pinnedCommitSha: board.baseline.commitSha,
          pinnedBranchName: board.baseline.branchName,
        },
      };
    }

    const now = input.now ?? new Date().toISOString();
    board.baseline.baselineConfirmed = true;
    board.baseline.confirmedByActorId = input.actor.actorId;
    board.baseline.confirmedAt = now;
    if (board.reviewLifecycleStatus === 'awaiting_baseline') {
      board.reviewLifecycleStatus = 'in_review';
    }
    board.recordVersion += 1;
    board.updatedAt = now;
    this.bumpCollectionVersion();

    return {
      ok: true,
      data: structuredClone(board),
    };
  }

  /**
   * US-129: Error stack localization against pinned commit SHA.
   * Explicitly permits `insufficient_evidence` without fabricating a root cause!
   */
  localizeErrorStack(
    input: LocalizeErrorInput,
  ): P5ServiceResult<ManagedEngineeringEvidenceBoard> {
    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const lookup = constantWorkLookup<ManagedEngineeringEvidenceBoard>({
      targetId: input.reviewId,
      requestId,
      entries: this.boards.entries(),
      fallbackRecord: this.dummyBoard,
      isAuthorized: (candidate) => this.canActorAccess(input.actor, candidate),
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

    const board = lookup.value;
    if (!board.baseline.baselineConfirmed) {
      return {
        ok: false,
        status: 409,
        code: 'BASELINE_NOT_CONFIRMED',
        message: '接手报错定位前必须先确认工作区与基线提交 (US-128)',
      };
    }

    if (board.baseline.commitSha !== input.pinnedCommitSha) {
      return {
        ok: false,
        status: 409,
        code: 'BASELINE_MISMATCH_RECONFIRM_REQUIRED',
        message: `报错定位基线漂移：看板固定为 ${board.baseline.commitSha}，提交的为 ${input.pinnedCommitSha}`,
      };
    }

    const scan = scanForUnsanitizedSecretsOrRawLogs(
      [
        input.sanitizedErrorExcerpt,
        input.summary,
        ...(input.missingEvidenceItems ?? []),
      ],
      input.sanitized === false,
    );
    if (!scan.clean) {
      return {
        ok: false,
        status: 422,
        code: 'UNSANITIZED_SECRET_OR_RAW_LOG_REJECTED',
        message: `报错堆栈包含未脱敏密钥或原始日志，已拦截：${scan.violations.join('; ')}`,
        details: { violations: scan.violations },
      };
    }

    if (!input.sanitizedErrorExcerpt.trim()) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ENGINEERING_PAYLOAD',
        message: '必须提供脱敏后的报错堆栈片段',
      };
    }

    const locations = input.suspectedLocations ?? [];
    const missing = (input.missingEvidenceItems ?? []).filter(
      (x) => x.trim().length > 0,
    );

    if (input.evidenceSufficient && locations.length === 0) {
      return {
        ok: false,
        status: 422,
        code: 'INSUFFICIENT_EVIDENCE_FOR_LOCALIZATION',
        message:
          '声称已定位根因时必须提供至少一处具体代码位置；若证据不足请明确标记 evidenceSufficient=false',
      };
    }

    if (!input.evidenceSufficient && missing.length === 0) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ENGINEERING_PAYLOAD',
        message: '判定为证据不足 (insufficient_evidence) 时须列明尚缺哪些脱敏证据',
      };
    }

    const now = input.now ?? new Date().toISOString();
    const record: ErrorLocalizationRecord = {
      localizationId: `loc_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      pinnedCommitSha: board.baseline.commitSha,
      sanitizedErrorExcerpt: input.sanitizedErrorExcerpt.trim(),
      verdict: input.evidenceSufficient
        ? 'root_cause_localized'
        : 'insufficient_evidence',
      fabricatedCauseForbidden: true,
      suspectedLocations: input.evidenceSufficient ? locations : [],
      missingEvidenceItems: missing,
      summary: input.summary.trim(),
      analyzedByActorId: input.actor.actorId,
      analyzedAt: now,
    };

    board.localizations.push(record);
    board.recordVersion += 1;
    board.updatedAt = now;
    this.bumpCollectionVersion();

    return {
      ok: true,
      data: structuredClone(board),
    };
  }

  /**
   * US-131: Mobile/desktop change review & return with concrete itemized issues.
   */
  returnChangeWithIssues(
    input: ReturnChangeIssuesInput,
  ): P5ServiceResult<ManagedEngineeringEvidenceBoard> {
    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const lookup = constantWorkLookup<ManagedEngineeringEvidenceBoard>({
      targetId: input.reviewId,
      requestId,
      entries: this.boards.entries(),
      fallbackRecord: this.dummyBoard,
      isAuthorized: (candidate) => this.canActorAccess(input.actor, candidate),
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

    const board = lookup.value;
    if (!board.baseline.baselineConfirmed) {
      return {
        ok: false,
        status: 409,
        code: 'BASELINE_NOT_CONFIRMED',
        message: '复核退回前必须先确认工作区与基线提交',
      };
    }

    if (board.baseline.commitSha !== input.pinnedCommitSha) {
      return {
        ok: false,
        status: 409,
        code: 'BASELINE_MISMATCH_RECONFIRM_REQUIRED',
        message: `退回所基于的提交 ${input.pinnedCommitSha} 与当前基线 ${board.baseline.commitSha} 不一致`,
      };
    }

    if (!input.issues || input.issues.length === 0) {
      return {
        ok: false,
        status: 422,
        code: 'CONCRETE_ISSUE_REQUIRED_FOR_RETURN',
        message: '退回变更必须列出至少 1 条具体问题（含文件路径与问题描述）',
      };
    }

    const allTexts: string[] = [];
    for (const item of input.issues) {
      if (
        !item.filePath.trim() ||
        !item.lineRange.trim() ||
        !item.description.trim()
      ) {
        return {
          ok: false,
          status: 422,
          code: 'CONCRETE_ISSUE_REQUIRED_FOR_RETURN',
          message: '每条退回问题都必须明确文件路径、行号范围与具体问题描述',
        };
      }
      allTexts.push(item.filePath, item.lineRange, item.description);
    }

    const scan = scanForUnsanitizedSecretsOrRawLogs(allTexts);
    if (!scan.clean) {
      return {
        ok: false,
        status: 422,
        code: 'UNSANITIZED_SECRET_OR_RAW_LOG_REJECTED',
        message: `退回问题描述包含未脱敏敏感信息：${scan.violations.join('; ')}`,
        details: { violations: scan.violations },
      };
    }

    const now = input.now ?? new Date().toISOString();
    for (const item of input.issues) {
      board.issues.push({
        issueId: `iss_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        filePath: item.filePath.trim(),
        lineRange: item.lineRange.trim(),
        severity: item.severity,
        description: item.description.trim(),
        status: 'open',
        returnedFromSurface: input.clientSurface,
        returnedByActorId: input.actor.actorId,
        returnedAt: now,
        reverifiedAt: null,
        reverifiedByActorId: null,
        reverifiedCommitSha: null,
        reverificationEvidence: null,
      });
    }

    board.reviewLifecycleStatus = 'returned_with_issues';
    board.closedAt = null;
    board.closedByActorId = null;
    board.recordVersion += 1;
    board.updatedAt = now;
    this.bumpCollectionVersion();

    return {
      ok: true,
      data: structuredClone(board),
    };
  }

  /**
   * US-132: After revision, close ONLY issues genuinely re-verified with sanitized
   * verification evidence against the revised commit SHA. Unverified or failed
   * issues MUST remain open!
   */
  reverifyIssues(
    input: ReverifyIssuesInput,
  ): P5ServiceResult<ReverifyIssuesOutput> {
    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const lookup = constantWorkLookup<ManagedEngineeringEvidenceBoard>({
      targetId: input.reviewId,
      requestId,
      entries: this.boards.entries(),
      fallbackRecord: this.dummyBoard,
      isAuthorized: (candidate) => this.canActorAccess(input.actor, candidate),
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

    if (!CommitShaSchema.safeParse(input.revisedCommitSha).success) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ENGINEERING_PAYLOAD',
        message: 'revisedCommitSha 必须为合法提交哈希',
      };
    }

    if (!input.verifications || input.verifications.length === 0) {
      return {
        ok: false,
        status: 422,
        code: 'PER_ISSUE_REVERIFICATION_REQUIRED',
        message: '必须逐条提供复验结果与脱敏证据，禁止批量盲关问题',
      };
    }

    const scan = scanForUnsanitizedSecretsOrRawLogs(
      input.verifications.map((v) => v.verificationEvidence),
    );
    if (!scan.clean) {
      return {
        ok: false,
        status: 422,
        code: 'UNSANITIZED_SECRET_OR_RAW_LOG_REJECTED',
        message: `复验证据包含未脱敏密钥或原始日志：${scan.violations.join('; ')}`,
        details: { violations: scan.violations },
      };
    }

    const board = lookup.value;
    const now = input.now ?? new Date().toISOString();
    const newlyClosedIssueIds: string[] = [];

    for (const v of input.verifications) {
      const target = board.issues.find((i) => i.issueId === v.issueId);
      if (!target) {
        return {
          ok: false,
          status: 422,
          code: 'PER_ISSUE_REVERIFICATION_REQUIRED',
          message: `未找到待复验问题 ID: ${v.issueId}`,
        };
      }
      if (!v.verificationEvidence || v.verificationEvidence.trim().length === 0) {
        return {
          ok: false,
          status: 422,
          code: 'PER_ISSUE_REVERIFICATION_REQUIRED',
          message: `问题 ${v.issueId} 缺少复验证据，禁止关闭`,
        };
      }
      if (v.verifiedPass) {
        target.status = 'reverified_closed';
        target.reverifiedAt = now;
        target.reverifiedByActorId = input.actor.actorId;
        target.reverifiedCommitSha = input.revisedCommitSha;
        target.reverificationEvidence = v.verificationEvidence.trim();
        newlyClosedIssueIds.push(target.issueId);
      } else {
        // Explicit failed re-verification keeps the issue strictly open with latest note
        target.status = 'open';
        target.reverifiedAt = null;
        target.reverifiedByActorId = null;
        target.reverifiedCommitSha = input.revisedCommitSha;
        target.reverificationEvidence = v.verificationEvidence.trim();
      }
    }

    // Update pinned commit SHA to revised commit while keeping baseline confirmed
    board.baseline.commitSha = input.revisedCommitSha;
    board.baseline.baselineDigestSha256 = sha256Text(
      `${board.baseline.workspaceId}:${board.baseline.repoSlug}:${board.baseline.branchName}:${input.revisedCommitSha}`,
    );
    board.review = EngineeringEvidenceReviewSchema.parse({
      ...board.review,
      commitSha: input.revisedCommitSha,
      reviewedAt: now,
    });

    const remainingOpenIssueIds = board.issues
      .filter((i) => i.status === 'open')
      .map((i) => i.issueId)
      .sort();

    board.reviewLifecycleStatus =
      remainingOpenIssueIds.length === 0 ? 'in_review' : 'returned_with_issues';
    board.recordVersion += 1;
    board.updatedAt = now;
    this.bumpCollectionVersion();

    return {
      ok: true,
      data: {
        board: structuredClone(board),
        newlyClosedIssueIds: newlyClosedIssueIds.sort(),
        remainingOpenIssueIds,
        readyToClose: remainingOpenIssueIds.length === 0,
      },
    };
  }

  /**
   * US-132: Close review ONLY when ZERO unverified open issues remain!
   */
  closeReview(
    input: CloseReviewInput,
  ): P5ServiceResult<ManagedEngineeringEvidenceBoard> {
    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const lookup = constantWorkLookup<ManagedEngineeringEvidenceBoard>({
      targetId: input.reviewId,
      requestId,
      entries: this.boards.entries(),
      fallbackRecord: this.dummyBoard,
      isAuthorized: (candidate) => this.canActorAccess(input.actor, candidate),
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

    const board = lookup.value;
    if (!board.baseline.baselineConfirmed) {
      return {
        ok: false,
        status: 409,
        code: 'BASELINE_NOT_CONFIRMED',
        message: '未确认基线的证据看板不可结案',
      };
    }

    const scan = scanForUnsanitizedSecretsOrRawLogs([input.closingSummary]);
    if (!scan.clean) {
      return {
        ok: false,
        status: 422,
        code: 'UNSANITIZED_SECRET_OR_RAW_LOG_REJECTED',
        message: `结案摘要包含未脱敏敏感信息：${scan.violations.join('; ')}`,
      };
    }

    const openIssueIds = board.issues
      .filter((i) => i.status !== 'reverified_closed')
      .map((i) => i.issueId)
      .sort();

    if (openIssueIds.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'UNVERIFIED_ISSUES_REMAIN_OPEN',
        message: `仍有 ${openIssueIds.length} 条退回问题未完成真正复验，禁止关闭复核单`,
        details: {
          remainingOpenIssueIds: openIssueIds,
        },
      };
    }

    const now = input.now ?? new Date().toISOString();
    board.reviewLifecycleStatus = 'closed_verified';
    board.closedAt = now;
    board.closedByActorId = input.actor.actorId;
    board.review = EngineeringEvidenceReviewSchema.parse({
      ...board.review,
      evidenceSummary: input.closingSummary.trim() || board.review.evidenceSummary,
      reviewedAt: now,
    });
    board.recordVersion += 1;
    board.updatedAt = now;
    this.bumpCollectionVersion();

    return {
      ok: true,
      data: structuredClone(board),
    };
  }

  /**
   * US-133: Record/update strictly separated engineering stage:
   * `modified` vs `merged` vs `deployed` (NEVER conflates merged with deployed!).
   */
  updateEvidenceStage(
    input: UpdateEvidenceStageInput,
  ): P5ServiceResult<ManagedEngineeringEvidenceBoard> {
    if (input.attemptMergeOrDeploy) {
      return this.rejectForbiddenExecution('merge_or_deploy');
    }

    const requestId =
      input.requestId ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const lookup = constantWorkLookup<ManagedEngineeringEvidenceBoard>({
      targetId: input.reviewId,
      requestId,
      entries: this.boards.entries(),
      fallbackRecord: this.dummyBoard,
      isAuthorized: (candidate) => this.canActorAccess(input.actor, candidate),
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

    const scan = scanForUnsanitizedSecretsOrRawLogs(
      [input.evidenceSummary, input.deploymentRef],
      input.sanitized === false,
    );
    if (!scan.clean) {
      return {
        ok: false,
        status: 422,
        code: 'UNSANITIZED_SECRET_OR_RAW_LOG_REJECTED',
        message: `阶段证据包含未脱敏密钥或原始日志：${scan.violations.join('; ')}`,
        details: { violations: scan.violations },
      };
    }

    const stageValid = EngineeringEvidenceStageSchema.safeParse(input.stage);
    if (!stageValid.success) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ENGINEERING_PAYLOAD',
        message: 'stage 仅允许 modified | merged | deployed',
      };
    }

    const now = input.now ?? new Date().toISOString();
    const stageBuilt = buildStageSeparationState({
      stage: stageValid.data,
      commitSha: input.commitSha,
      prNumber: input.prNumber ?? null,
      mergeCommitSha: input.mergeCommitSha ?? null,
      mergedAt: input.mergedAt ?? null,
      deploymentRef: input.deploymentRef ?? null,
      deploymentEnvironment: input.deploymentEnvironment ?? null,
      deployedAt: input.deployedAt ?? null,
      claimDeployed: input.claimDeployed,
      now,
    });
    if (!stageBuilt.ok) {
      return stageBuilt;
    }

    const board = lookup.value;
    const parsedReview = EngineeringEvidenceReviewSchema.safeParse({
      ...board.review,
      readOnly: true,
      engineeringExecutionForbidden: true,
      stage: stageBuilt.state.stage,
      commitSha: input.commitSha,
      prNumber: stageBuilt.state.prNumber,
      deploymentRef: stageBuilt.state.deploymentRef,
      evidenceSummary: input.evidenceSummary.trim(),
      reviewedAt: now,
    });

    if (!parsedReview.success) {
      return {
        ok: false,
        status: 422,
        code: 'INVALID_ENGINEERING_PAYLOAD',
        message:
          parsedReview.error.issues[0]?.message ??
          'EngineeringEvidenceReviewSchema validation failed',
      };
    }

    board.review = parsedReview.data;
    board.stageState = stageBuilt.state;
    board.baseline.commitSha = input.commitSha;
    board.baseline.baselineDigestSha256 = sha256Text(
      `${board.baseline.workspaceId}:${board.baseline.repoSlug}:${board.baseline.branchName}:${input.commitSha}`,
    );
    board.recordVersion += 1;
    board.updatedAt = now;
    this.bumpCollectionVersion();

    return {
      ok: true,
      data: structuredClone(board),
    };
  }
}

declare global {
  var __opcorbitEngineeringEvidenceP5Service:
    | EngineeringEvidenceP5Service
    | undefined;
}

export function getEngineeringEvidenceP5Service(): EngineeringEvidenceP5Service {
  if (!globalThis.__opcorbitEngineeringEvidenceP5Service) {
    globalThis.__opcorbitEngineeringEvidenceP5Service =
      new EngineeringEvidenceP5Service();
  }
  return globalThis.__opcorbitEngineeringEvidenceP5Service;
}

export function resetEngineeringEvidenceP5Service(): EngineeringEvidenceP5Service {
  globalThis.__opcorbitEngineeringEvidenceP5Service =
    new EngineeringEvidenceP5Service();
  return globalThis.__opcorbitEngineeringEvidenceP5Service;
}
