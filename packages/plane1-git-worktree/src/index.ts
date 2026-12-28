export {
  AutoMergeForbiddenError,
  DiffReviewError,
  DirtyWorktreeError,
  GhCliError,
  GhNotAuthenticatedError,
  GitCommandError,
  GitWorktreeError,
  InvalidRepositoryError,
  ProtectedBranchError,
  SecurityViolationError,
  type Plane1ErrorCode,
} from './errors';

export {
  DEFAULT_PROTECTED_BRANCHES,
  DEFAULT_TENANT_ID,
  type AddInlineCommentInput,
  type CommentStateTransition,
  type CreatePrInput,
  type CreatePrResult,
  type CreateWorktreeInput,
  type DiffCommentSeverity,
  type DiffCommentStatus,
  type DiffFile,
  type DiffFileStatus,
  type DiffHunk,
  type DiffLine,
  type DiffLineKind,
  type DiffSide,
  type InlineDiffComment,
  type ListCommentsFilter,
  type ListPrChecksInput,
  type ManualMergePrInput,
  type ManualMergePrResult,
  type PrCheckBucket,
  type PrCheckItem,
  type PrChecksOverallStatus,
  type PrChecksReport,
  type PrLinkRecord,
  type PrLookupInput,
  type PrMergeableState,
  type PrMergeBlocker,
  type PrMergeabilityReport,
  type PrMergeMethod,
  type PrState,
  type PrStatus,
  type PruneWorktreesResult,
  type RegisterRepoInput,
  type RemoveWorktreeInput,
  type RemoveWorktreeResult,
  type RepoRecord,
  type ResolveInlineCommentInput,
  type UpdateInlineCommentInput,
  type WorkerFixPromptContext,
  type WorkerFixPromptItem,
  type WorkerFixPromptPackage,
  type WorktreeDiffOptions,
  type WorktreeListItem,
  type WorktreeRecord,
  type WorktreeStatus,
} from './types';

export {
  assertNotProtectedBranch,
  assertSafeCliToken,
  assertSafePathInput,
  assertSafePrRef,
  assertSafePruneExpire,
  assertSafeRelativeFilePath,
  assertSafeRepoSlug,
  assertSafeWorktreeDirectoryName,
  assertValidBranchName,
  assertValidGitRef,
  assertWithinAllowedBases,
  canonicalizeExistingDirectory,
  canonicalizeOrCreateWorktreeRoot,
  deriveWorktreeDirectoryName,
  isPathInside,
  isStrictlyInside,
  normalizeBranchShortName,
  type CanonicalPathOptions,
} from './validation';

export {
  defaultProcessRunner,
  SafeExecFileRunner,
  type ProcessExecOptions,
  type ProcessExecResult,
  type ProcessRunner,
} from './process';

export {
  InMemoryGitWorktreeRepository,
  PgGitWorktreeRepository,
  PLANE1_GIT_WORKTREE_MIGRATION_PATH,
  readPlane1GitWorktreeMigrationSql,
  type CreateDiffCommentRecordInput,
  type CreateWorktreeRecordInput,
  type GitWorktreeRepository,
  type PgQueryExecutor,
  type PgQueryResult,
  type UpdateDiffCommentRecordInput,
  type UpdateWorktreeStatsInput,
  type UpsertPrLinkRecordInput,
  type UpsertRepoRecordInput,
} from './repository';

export {
  RepoRegistry,
  type RepoRegistryOptions,
} from './repo-registry';

export {
  parseGitStatusPorcelain,
  parseWorktreeListPorcelain,
  WorktreeManager,
  type GitStatusSummary,
  type ParsedPorcelainWorktree,
  type WorktreeManagerOptions,
} from './worktree-manager';

export {
  buildUntrackedFileDiff,
  detectShikiLanguage,
  extractAnchorFromDiff,
  isBinaryBuffer,
  parseUnifiedDiff,
  type ExtractedDiffAnchor,
} from './diff-parser';

export {
  DiffReviewEngine,
  type DiffReviewEngineOptions,
} from './diff-review-engine';

export {
  evaluatePrMergeability,
  extractPrNumberFromUrl,
  GH_PR_CHECKS_FIELDS,
  GH_PR_VIEW_FIELDS,
  GhPrService,
  isGhUnauthenticatedOutput,
  parseGhPrChecksJson,
  parseGhPrStatusJson,
  summarizeChecks,
  type GhPrServiceOptions,
  type HumanConfirmationContext,
} from './gh-pr-service';
