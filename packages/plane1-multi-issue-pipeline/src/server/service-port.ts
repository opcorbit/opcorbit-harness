/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

export type ApprovalAction = 'triage_apply' | 'plan_yellow_gate' | 'merge_queue_execute';

export interface HumanApprovalReceipt {
  readonly v: 1;
  readonly protocol: 'mip_appr.v1';
  readonly receiptId: string;
  readonly action: ApprovalAction;
  readonly targetId: string;
  readonly payloadSha256: string;
  readonly approvedBy: string;
  readonly nonce: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly signature: string;
}

export interface MipHealthResponse {
  ok: true;
  plane: 'plane1';
  executionMode: 'byos_internal_self_use';
  notice: '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';
  activeRunIds: readonly string[];
  queueLength: number;
}

export interface BacklogIssue {
  number: number;
  title: string;
  body?: string;
  labels: readonly string[];
  authorIsBot?: boolean;
  updatedAt: string;
  linkedPullRequests?: readonly { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED' }[];
  paths?: readonly string[];
  domainUnknown?: boolean;
  dependsOnIssueNumbers?: readonly number[];
}

export interface BacklogSnapshot {
  repoSlug: string;
  issues: readonly BacklogIssue[];
  fetchedAt?: string;
}

export interface TriageRulesConfig {
  staleWarnDays: number;
  staleCloseDays: number;
}

export type TriageBucket = 'Noise' | 'P0-Now' | 'Stale' | 'P2-Icebox' | 'P1-Batch';
export interface TriagedIssue extends BacklogIssue {
  bucket: TriageBucket;
  ageDaysSinceUpdate: number;
  eligibleForPipeline: boolean;
}

export type TriageMutation =
  | { kind: 'close_issue'; issueNumber: number }
  | { kind: 'add_label'; issueNumber: number; label: 'status/stale' };

export interface TriageProposal {
  proposalId: string;
  proposalSha256: string;
  repoSlug: string;
  nowIso: string;
  issues: readonly TriagedIssue[];
  proposedMutations: readonly TriageMutation[];
  remoteWritesExecuted: number;
  /** Older clients can omit this field. Engine responses always include it. */
  status?: 'proposed' | 'applied';
}

export type StatefulTriageProposal = TriageProposal & { status: 'proposed' | 'applied' };

export type RiskTier = 'red' | 'yellow' | 'green';
export interface RedQuarantinedIssue {
  issue: TriagedIssue;
  riskTier: 'red';
  reasons: readonly string[];
  routedTo: 'high_spec_single_review_queue';
}

export interface DependencyBlockedIssue {
  issue: TriagedIssue;
  status: 'blocked_dependency';
  unavailableIssueNumbers: readonly number[];
}

interface ExecutionUnitBase {
  unitId: string;
  issueNumbers: readonly number[];
  issues: readonly TriagedIssue[];
  conflictDomains: readonly string[];
  dependsOnUnitIds: readonly string[];
}

type UnitRisk =
  | { riskTier: 'green'; requiresPlanApproval: false }
  | { riskTier: 'yellow'; requiresPlanApproval: true };

export type SharedPrimitiveSerialUnit = ExecutionUnitBase & {
  kind: 'SharedPrimitiveSerialUnit'; riskTier: 'yellow'; requiresPlanApproval: true;
};
export type SameModuleBatchUnit = ExecutionUnitBase & {
  kind: 'SameModuleBatchUnit'; riskTier: 'green'; requiresPlanApproval: false;
};
export type IsolatedParallelUnit = ExecutionUnitBase & UnitRisk & { kind: 'IsolatedParallelUnit' };
export type ExecutionUnit = SharedPrimitiveSerialUnit | SameModuleBatchUnit | IsolatedParallelUnit;

export interface BatchExecutionPlan {
  planId: string;
  planSha256: string;
  proposalId: string;
  repoSlug: string;
  units: readonly ExecutionUnit[];
  waves: readonly (readonly string[])[];
  redQuarantinedQueue: readonly RedQuarantinedIssue[];
  blockedIssues?: readonly DependencyBlockedIssue[];
  requiresPlanApproval: boolean;
  noConflictInvariantVerified: true;
}

export type GuardViolationCode =
  | 'LOCKFILE_MUTATED' | 'STAGE01_FORBIDDEN_FILE_TOUCHED' | 'RED_TIER_PATH_ESCALATION';
export type PipelineUnitStatus =
  | 'pending' | 'running' | 'paused_wip_limit' | 'paused_quota' | 'paused_plan_approval'
  | 'succeeded' | 'failed' | 'failed_guard_violation' | 'skipped_dependency' | 'aborted';
export type PipelineRunStatus = 'running' | 'paused' | 'completed' | 'failed' | 'aborted';

export interface PipelineUnitSnapshot {
  unitId: string;
  issueNumbers: readonly number[];
  status: PipelineUnitStatus;
  branchName?: string;
  baseSha?: string;
  candidateSha?: string;
  port?: number;
  slotIndex?: number;
  guardViolation?: GuardViolationCode;
  pauseReason?: string;
  error?: string;
  reviewId?: string;
}

export interface PipelineRunSnapshot {
  runId: string;
  planId: string;
  repoSlug: string;
  status: PipelineRunStatus;
  units: readonly PipelineUnitSnapshot[];
  peakActiveWorkers: number;
  maxConcurrency: number;
  reviewWipLimit: number;
  silentDowngradePermitted: false;
  abortReason?: string;
  error?: string;
}

export interface MergeGateLog {
  gateId: string;
  exitCode: number | null;
  logFile: string;
  sha256: string;
}

export interface WhiteboxProofCard {
  queueItemId: string;
  repoSlug: string;
  branchName: string;
  candidateSha: string;
  rebasedOntoMainSha: string;
  rebasedHeadSha: string;
  summary: readonly [string, string, string];
  changedFiles: readonly string[];
  zeroStage01CollisionVerified: true;
  zeroLockfileDriftVerified: true;
  gateLogs: readonly MergeGateLog[];
  humanAcceptanceSteps: readonly string[];
  autoMergeAllowed: false;
  proofDigestSha256: string;
}

export type MergeQueueStatus = 'queued' | 'rebasing' | 'running_gates' | 'ready_for_human_merge'
  | 'rejected_text_conflict' | 'rejected_semantic_conflict' | 'rejected_by_human' | 'merged';

export interface EnqueueMergeCandidateInput {
  repoSlug: string;
  branchName: string;
  runId: string;
  unitId: string;
}

export interface MergeQueueItem extends EnqueueMergeCandidateInput {
  queueItemId: string;
  status: MergeQueueStatus;
  candidateSha: string;
  rebasedOntoMainSha?: string;
  rebasedHeadSha?: string;
  mergedMainSha?: string;
  conflictFiles?: readonly string[];
  failedGateId?: string;
  gateLogs?: readonly MergeGateLog[];
  rebaseLog?: MergeGateLog;
  proof?: WhiteboxProofCard;
  reason?: string;
}

/** The engine owns signature/payload verification and durable receipt consumption. */
export interface MipServicePort {
  getHealth(): Promise<MipHealthResponse>;
  runTriage(input: { repoSlug: string; config?: Partial<TriageRulesConfig>; nowIso?: string }): Promise<TriageProposal>;
  applyTriage(input: { proposalId: string; receipt: HumanApprovalReceipt | null | undefined }): Promise<TriageProposal>;
  buildPlan(input: { proposalId: string; maxBatchIssuesPerPr?: number }): Promise<BatchExecutionPlan>;
  startExecution(input: { planId: string; yellowApprovalReceipt?: HumanApprovalReceipt | null }): Promise<PipelineRunSnapshot>;
  getRun(runId: string): Promise<PipelineRunSnapshot | null>;
  listRuns(): Promise<readonly PipelineRunSnapshot[]>;
  abortRun(input: { runId: string; reason: string }): Promise<PipelineRunSnapshot>;
  listMergeQueue(): Promise<readonly MergeQueueItem[]>;
  enqueueMergeCandidate(input: EnqueueMergeCandidateInput): Promise<MergeQueueItem>;
  processNextMergeCandidate(): Promise<MergeQueueItem | null>;
  approveAndMerge(input: { queueItemId: string; receipt: HumanApprovalReceipt | null | undefined }): Promise<MergeQueueItem>;
  rejectMergeCandidate(input: { queueItemId: string; reason: string }): Promise<MergeQueueItem>;
}

const INTERNAL_USE_NOTICE: MipHealthResponse['notice'] =
  '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';

type PipelineServiceWithLegacyHealth = Omit<MipServicePort, 'getHealth'> & {
  getHealth(): Promise<Omit<MipHealthResponse, 'notice'> & { notice: string }>;
};

/** Bind a core service whose health declaration predates the literal wire notice. */
export function bindMipServicePort(service: PipelineServiceWithLegacyHealth): MipServicePort {
  return new Proxy(service as MipServicePort, {
    get(target, property) {
      if (property === 'getHealth') return async () => {
        const health = await service.getHealth();
        if (health.notice !== INTERNAL_USE_NOTICE) throw new Error('Unexpected MIP boundary notice');
        return { ...health, notice: INTERNAL_USE_NOTICE };
      };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
