import { BYOS_INTERNAL_SELF_USE_NOTICE } from '../../plane1-cockpit-ui/src/constants';
import { assertSafeRepoSlug } from '../../plane1-git-worktree/src/validation';
import type { BatchExecutionPlan, EnqueueMergeCandidateInput, HumanApprovalReceipt, MergeQueueItem,
  MipHealthResponse, PipelineRunSnapshot, StatefulTriageProposal, TriageRulesConfig } from './client-types';
import { applyTriageProposal, triageBacklog } from './m1-triage';
import { buildBatchExecutionPlan } from './m2-planner';
import { ParallelPool } from './m3-executor';
import { MergeQueue } from './m4-merge-queue';
import type { PipelineServiceDeps } from './types';

export const INTERNAL_SELF_USE_NOTICE_54_CHARS: MipHealthResponse['notice'] = BYOS_INTERNAL_SELF_USE_NOTICE;

export class PipelineService {
  private readonly proposals = new Map<string, StatefulTriageProposal>();
  private readonly plans = new Map<string, BatchExecutionPlan>();
  private readonly pool: ParallelPool;
  private readonly mergeQueue: MergeQueue;

  constructor(private readonly deps: PipelineServiceDeps) {
    this.pool = new ParallelPool({ ...deps.execution, approvalVerifier: deps.verifier });
    this.mergeQueue = new MergeQueue({ ...deps.mergeQueue, approvalVerifier: deps.verifier,
      resolveRepository: deps.execution.resolveRepository });
  }

  async getHealth(): Promise<MipHealthResponse> {
    return {
      ok: true, plane: 'plane1', executionMode: 'byos_internal_self_use', notice: INTERNAL_SELF_USE_NOTICE_54_CHARS,
      activeRunIds: this.pool.listRuns().filter(({ status }) => status === 'running' || status === 'paused')
        .map(({ runId }) => runId),
      queueLength: this.mergeQueue.list().filter(({ status }) =>
        ['queued', 'rebasing', 'running_gates', 'ready_for_human_merge'].includes(status)).length,
    };
  }

  async runTriage(input: { repoSlug: string; config?: Partial<TriageRulesConfig>; nowIso?: string }): Promise<StatefulTriageProposal> {
    const repoSlug = assertSafeRepoSlug(input.repoSlug).toLowerCase();
    const snapshot = await this.deps.fetchOpenBacklog(repoSlug);
    if (assertSafeRepoSlug(snapshot.repoSlug).toLowerCase() !== repoSlug) throw new Error('Backlog repository mismatch');
    const proposal = triageBacklog(snapshot, input.config, input.nowIso);
    if (!this.proposals.has(proposal.proposalId)) this.proposals.set(proposal.proposalId, proposal);
    return structuredClone(this.proposal(proposal.proposalId));
  }

  async applyTriage(input: { proposalId: string; receipt: HumanApprovalReceipt | null | undefined }): Promise<StatefulTriageProposal> {
    const proposal = await applyTriageProposal(this.proposal(input.proposalId), input.receipt, {
      verifier: this.deps.verifier, execute: this.deps.triageExecutor,
    });
    this.proposals.set(proposal.proposalId, proposal);
    return structuredClone(proposal);
  }

  async buildPlan(input: { proposalId: string; maxBatchIssuesPerPr?: number }): Promise<BatchExecutionPlan> {
    const plan = buildBatchExecutionPlan(this.proposal(input.proposalId), input.maxBatchIssuesPerPr);
    this.plans.set(plan.planId, plan);
    return structuredClone(plan);
  }

  async startExecution(input: { planId: string; yellowApprovalReceipt?: HumanApprovalReceipt | null }): Promise<PipelineRunSnapshot> {
    const plan = this.plans.get(input.planId);
    if (!plan) throw new Error('Unknown execution plan');
    return this.pool.start(plan, input.yellowApprovalReceipt);
  }

  async getRun(runId: string): Promise<PipelineRunSnapshot | null> {
    return this.pool.getRun(runId);
  }

  async listRuns(): Promise<readonly PipelineRunSnapshot[]> {
    return this.pool.listRuns();
  }

  async abortRun(input: { runId: string; reason: string }): Promise<PipelineRunSnapshot> {
    return this.pool.abortRun(input.runId, input.reason);
  }

  async listMergeQueue(): Promise<readonly MergeQueueItem[]> {
    return this.mergeQueue.list();
  }

  async enqueueMergeCandidate(input: EnqueueMergeCandidateInput): Promise<MergeQueueItem> {
    const run = this.pool.getRun(input.runId);
    const unit = run?.units.find(({ unitId }) => unitId === input.unitId);
    if (run?.repoSlug !== input.repoSlug.toLowerCase() || unit?.status !== 'succeeded' ||
      unit.branchName !== input.branchName || !unit.candidateSha) {
      throw new Error('Merge candidate must come from a successful guarded execution unit');
    }
    return this.mergeQueue.enqueue({ ...input, candidateSha: unit.candidateSha });
  }

  async processNextMergeCandidate(): Promise<MergeQueueItem | null> {
    return this.mergeQueue.processNext();
  }

  async approveAndMerge(input: { queueItemId: string; receipt: HumanApprovalReceipt | null | undefined }): Promise<MergeQueueItem> {
    return this.mergeQueue.approveAndMerge(input.queueItemId, input.receipt);
  }

  async rejectMergeCandidate(input: { queueItemId: string; reason: string }): Promise<MergeQueueItem> {
    return this.mergeQueue.reject(input.queueItemId, input.reason);
  }

  private proposal(id: string): StatefulTriageProposal {
    const proposal = this.proposals.get(id);
    if (!proposal) throw new Error('Unknown triage proposal');
    return proposal;
  }
}

export function createMipPipelineService(deps: PipelineServiceDeps): PipelineService {
  return new PipelineService(deps);
}
