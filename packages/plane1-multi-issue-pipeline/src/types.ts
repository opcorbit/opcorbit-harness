import type { GhPrService } from '../../plane1-git-worktree/src/gh-pr-service';
import type { QuotaProviderFamily } from '../../plane1-runtime-guard/src/types';
import type { HumanApprovalVerifier } from './approval-receipt';
import type { BacklogSnapshot, ExecutionUnit } from './client-types';
import type { TriageApplyExecutor } from './m1-triage';
import type { MergeQueueOptions } from './m4-merge-queue';
import type { ParallelPoolOptions } from './m3-executor';

export interface LocalRepository {
  repoPath: string;
  worktreeRoot: string;
}

export type RepositoryProvider = (repoSlug: string) => LocalRepository | Promise<LocalRepository>;

export interface WorkerCommand {
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
}

export type WorkerCommandProvider = (input: {
  repoSlug: string;
  runId: string;
  unit: ExecutionUnit;
  signal: AbortSignal;
}) => WorkerCommand | Promise<WorkerCommand>;

export interface GateCommand extends WorkerCommand {
  gateId: string;
  timeoutMs?: number;
}

export interface ReviewCandidate {
  repoSlug: string;
  runId: string;
  unit: ExecutionUnit;
  branchName: string;
  candidateSha: string;
  worktreePath: string;
  signal: AbortSignal;
}

export interface ReviewWipProvider {
  getPendingReviewCount(repoSlug: string, signal: AbortSignal): number | Promise<number>;
  /** The review must be visible to getPendingReviewCount before this call resolves. */
  publishCandidate(candidate: ReviewCandidate): Promise<string>;
}

export type QuotaFamilyProvider = QuotaProviderFamily | ((unit: ExecutionUnit) => QuotaProviderFamily);

export interface PipelineServiceDeps {
  verifier: HumanApprovalVerifier;
  fetchOpenBacklog(repoSlug: string): Promise<BacklogSnapshot>;
  triageExecutor: TriageApplyExecutor['execute'];
  execution: Omit<ParallelPoolOptions, 'approvalVerifier'>;
  mergeQueue: Omit<MergeQueueOptions, 'approvalVerifier' | 'resolveRepository'>;
}

export function createGhReviewWipProvider(
  gh: GhPrService,
  getPendingReviewCount: ReviewWipProvider['getPendingReviewCount'],
  publishBranch: (candidate: ReviewCandidate) => Promise<void>,
): ReviewWipProvider {
  return {
    getPendingReviewCount,
    async publishCandidate(candidate) {
      const { repoSlug, unit, branchName, worktreePath, signal } = candidate;
      signal.throwIfAborted();
      await publishBranch(candidate);
      signal.throwIfAborted();
      const issues = unit.issueNumbers.map((number) => `#${number}`).join(', ');
      const review = await gh.createPr({
        cwd: worktreePath, repoSlug, headBranch: branchName, baseBranch: 'main',
        title: `Batch ${issues}`, body: `Issues: ${issues}`,
      });
      return review.url;
    },
  };
}
