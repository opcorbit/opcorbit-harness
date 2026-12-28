export const DEFAULT_TENANT_ID = 'default' as const;

export const DEFAULT_PROTECTED_BRANCHES = ['main', 'master'] as const;

export type WorktreeStatus = 'active' | 'pruned' | 'removed';

export type DiffSide = 'old' | 'new';

export type DiffLineKind = 'context' | 'add' | 'delete';

export type DiffFileStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked';

export type DiffCommentSeverity =
  | 'blocker'
  | 'major'
  | 'minor'
  | 'suggestion'
  | 'nit';

export type DiffCommentStatus = 'open' | 'dispatched' | 'resolved';

export type PrState = 'OPEN' | 'CLOSED' | 'MERGED';

export type PrMergeableState = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';

export type PrCheckBucket =
  | 'pass'
  | 'fail'
  | 'pending'
  | 'skipping'
  | 'cancel'
  | 'unknown';

export type PrChecksOverallStatus = 'pass' | 'fail' | 'pending' | 'empty';

export type PrMergeBlocker =
  | 'PR_NOT_OPEN'
  | 'PR_IS_DRAFT'
  | 'MERGE_CONFLICTS'
  | 'MERGEABILITY_UNKNOWN'
  | 'MERGE_STATE_BLOCKED'
  | 'CHANGES_REQUESTED'
  | 'REVIEW_REQUIRED'
  | 'CHECKS_FAILED'
  | 'CHECKS_PENDING';

export type PrMergeMethod = 'merge' | 'squash' | 'rebase';

export interface RepoRecord {
  id: string;
  tenantId: string;
  name: string;
  rootPath: string;
  gitDir: string;
  defaultBranch: string;
  remoteUrl: string | null;
  worktreeBaseDir: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface RegisterRepoInput {
  id?: string;
  tenantId?: string;
  name?: string;
  rootPath: string;
  worktreeBaseDir?: string;
  metadata?: Record<string, unknown>;
}

export interface WorktreeRecord {
  id: string;
  tenantId: string;
  repoId: string;
  worktreePath: string;
  branchName: string;
  baseRef: string;
  headSha: string | null;
  isMainWorktree: boolean;
  status: WorktreeStatus;
  dirtyCount: number;
  aheadCount: number;
  behindCount: number;
  assignedWorkerId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  removedAt: string | null;
}

export interface CreateWorktreeInput {
  repoId: string;
  tenantId?: string;
  branchName: string;
  baseRef?: string;
  worktreeRoot: string;
  worktreeName?: string;
  assignedWorkerId?: string;
  metadata?: Record<string, unknown>;
}

export interface WorktreeListItem {
  worktreeId: string | null;
  repoId: string | null;
  worktreePath: string;
  headSha: string | null;
  branchName: string | null;
  isDetached: boolean;
  isBare: boolean;
  isMain: boolean;
  isLocked: boolean;
  lockReason: string | null;
  isPrunable: boolean;
  prunableReason: string | null;
  dirtyCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  aheadCount: number;
  behindCount: number;
  comparisonRef: string | null;
}

export interface RemoveWorktreeInput {
  worktreePath: string;
  repoPath?: string;
  tenantId?: string;
  force?: boolean;
  deleteBranch?: boolean;
}

export interface RemoveWorktreeResult {
  worktreePath: string;
  removed: boolean;
  branchDeleted: boolean;
  deletedBranchName: string | null;
  forced: boolean;
  dirtyCountAtRemoval: number;
}

export interface PruneWorktreesResult {
  repoPath: string;
  prunedCount: number;
  prunedEntries: string[];
  remainingWorktrees: WorktreeListItem[];
}

export interface DiffLine {
  kind: DiffLineKind;
  content: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  noNewlineAtEndOfFile?: boolean;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  sectionHeading: string | null;
  lines: DiffLine[];
}

export interface DiffFile {
  filePath: string;
  oldPath: string | null;
  newPath: string | null;
  status: DiffFileStatus;
  language: string;
  isBinary: boolean;
  isUntracked: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface WorktreeDiffOptions {
  scope?: 'head' | 'working_tree' | 'staged' | 'base_ref';
  baseRef?: string;
  includeUntracked?: boolean;
  maxUntrackedFileBytes?: number;
  contextLines?: number;
}

export interface InlineDiffComment {
  id: string;
  tenantId: string;
  worktreeId: string;
  filePath: string;
  side: DiffSide;
  lineNumber: number;
  endLineNumber: number | null;
  body: string;
  severity: DiffCommentSeverity;
  status: DiffCommentStatus;
  authorId: string;
  codeSnippet: string | null;
  diffHunkHeader: string | null;
  dispatchBatchId: string | null;
  dispatchedAt: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolutionNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AddInlineCommentInput {
  id?: string;
  tenantId?: string;
  worktreeId: string;
  filePath: string;
  side: DiffSide;
  lineNumber: number;
  endLineNumber?: number | null;
  body: string;
  severity?: DiffCommentSeverity;
  authorId: string;
  codeSnippet?: string | null;
  diffHunkHeader?: string | null;
  diffFiles?: readonly DiffFile[];
  validateAnchor?: boolean;
}

export interface UpdateInlineCommentInput {
  body?: string;
  severity?: DiffCommentSeverity;
  codeSnippet?: string | null;
  diffHunkHeader?: string | null;
}

export interface ResolveInlineCommentInput {
  resolvedBy: string;
  resolutionNote?: string | null;
}

export interface ListCommentsFilter {
  tenantId?: string;
  worktreeId: string;
  filePath?: string;
  status?: DiffCommentStatus;
  dispatchBatchId?: string;
}

export interface WorkerFixPromptContext {
  repoName: string;
  repoPath?: string;
  worktreeId?: string;
  worktreePath: string;
  branchName: string;
  baseRef?: string;
  diffFiles?: readonly DiffFile[];
  contextLines?: number;
  additionalInstructions?: string;
  dispatchBatchId?: string;
  transitionToDispatched?: boolean;
}

export interface CommentStateTransition {
  commentId: string;
  from: DiffCommentStatus;
  to: DiffCommentStatus;
  at: string;
}

export interface WorkerFixPromptItem {
  commentId: string;
  filePath: string;
  side: DiffSide;
  lineNumber: number;
  endLineNumber: number | null;
  severity: DiffCommentSeverity;
  body: string;
  hunkHeader: string | null;
  snippet: string | null;
  language: string;
  previousStatus: DiffCommentStatus;
  nextStatus: DiffCommentStatus;
}

export interface WorkerFixPromptPackage {
  batchId: string;
  generatedAt: string;
  repoName: string;
  worktreePath: string;
  branchName: string;
  baseRef: string | null;
  commentIds: string[];
  items: WorkerFixPromptItem[];
  transitions: CommentStateTransition[];
  promptMarkdown: string;
}

export interface PrLinkRecord {
  id: string;
  tenantId: string;
  repoId: string;
  worktreeId: string | null;
  prNumber: number;
  prUrl: string;
  title: string;
  headBranch: string;
  baseBranch: string;
  state: PrState;
  isDraft: boolean;
  mergeable: PrMergeableState;
  mergeStateStatus: string;
  reviewDecision: string | null;
  checksSummary: Record<string, unknown>;
  autoMergeBlocked: true;
  lastSyncedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface PrCheckItem {
  name: string;
  workflow: string | null;
  bucket: PrCheckBucket;
  state: string;
  link: string | null;
  description: string | null;
  event: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface PrChecksReport {
  overallStatus: PrChecksOverallStatus;
  counts: {
    total: number;
    pass: number;
    fail: number;
    pending: number;
    skipping: number;
    cancel: number;
    unknown: number;
  };
  checks: PrCheckItem[];
}

export interface PrStatus {
  number: number;
  title: string;
  url: string;
  state: PrState;
  isDraft: boolean;
  headRefName: string;
  headRefOid: string | null;
  baseRefName: string;
  baseRefOid: string | null;
  mergeable: PrMergeableState;
  mergeStateStatus: string;
  reviewDecision: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  createdAt: string | null;
  updatedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  authorLogin: string | null;
  checksSummary: PrChecksReport | null;
}

export interface PrMergeabilityReport {
  prNumber: number;
  url: string;
  state: PrState;
  isDraft: boolean;
  mergeable: PrMergeableState;
  mergeStateStatus: string;
  reviewDecision: string | null;
  checks: PrChecksReport;
  isReadyForHumanMerge: boolean;
  blockingReasons: PrMergeBlocker[];
  autoMergeAllowed: false;
}

export interface CreatePrInput {
  cwd: string;
  title: string;
  body: string;
  baseBranch?: string;
  headBranch?: string;
  draft?: boolean;
  repoSlug?: string;
  labels?: readonly string[];
  reviewers?: readonly string[];
  tenantId?: string;
  repoId?: string;
  worktreeId?: string;
}

export interface CreatePrResult {
  url: string;
  number: number;
  headBranch: string;
  baseBranch: string;
  isDraft: boolean;
  status: PrStatus | null;
  prLink: PrLinkRecord | null;
}

export interface PrLookupInput {
  cwd: string;
  prRef: number | string;
  repoSlug?: string;
}

export interface ListPrChecksInput extends PrLookupInput {
  requiredOnly?: boolean;
}

export interface ManualMergePrInput extends PrLookupInput {
  mergeMethod: PrMergeMethod;
  confirmedBy: string;
  humanConfirmationToken: string;
  deleteBranch?: boolean;
}

export interface ManualMergePrResult {
  prNumber: number;
  merged: boolean;
  mergeMethod: PrMergeMethod;
  confirmedBy: string;
  stdout: string;
}
