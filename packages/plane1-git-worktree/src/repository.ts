import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DiffReviewError,
  GitWorktreeError,
  ProtectedBranchError,
} from './errors';
import {
  DEFAULT_TENANT_ID,
  type DiffCommentSeverity,
  type DiffCommentStatus,
  type InlineDiffComment,
  type ListCommentsFilter,
  type PrLinkRecord,
  type PrMergeableState,
  type PrState,
  type RepoRecord,
  type WorktreeRecord,
  type WorktreeStatus,
} from './types';
import { normalizeBranchShortName } from './validation';

const currentDir = path.dirname(fileURLToPath(import.meta.url));

/** Absolute path to the idempotent PG18 migration file for the `plane1` schema. */
export const PLANE1_GIT_WORKTREE_MIGRATION_PATH = path.resolve(
  currentDir,
  '..',
  'sql',
  '001_plane1_git_worktree.sql',
);

export async function readPlane1GitWorktreeMigrationSql(): Promise<string> {
  return fs.readFile(PLANE1_GIT_WORKTREE_MIGRATION_PATH, 'utf8');
}

/**
 * Minimal structural query executor interface compatible with `pg.Pool`,
 * `pg.PoolClient`, `pg.Client`, and unit-test fakes without forcing a hard
 * runtime dependency on `pg`.
 */
export interface PgQueryResult<TRow = Record<string, unknown>> {
  rows: TRow[];
  rowCount?: number | null;
}

export interface PgQueryExecutor {
  query<TRow = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<PgQueryResult<TRow>>;
}

export interface UpsertRepoRecordInput {
  id?: string;
  tenantId?: string;
  name: string;
  rootPath: string;
  gitDir: string;
  defaultBranch: string;
  remoteUrl: string | null;
  worktreeBaseDir: string | null;
  metadata?: Record<string, unknown>;
}

export interface CreateWorktreeRecordInput {
  id?: string;
  tenantId?: string;
  repoId: string;
  worktreePath: string;
  branchName: string;
  baseRef: string;
  headSha: string | null;
  isMainWorktree: boolean;
  status?: WorktreeStatus;
  dirtyCount?: number;
  aheadCount?: number;
  behindCount?: number;
  assignedWorkerId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface UpdateWorktreeStatsInput {
  headSha?: string | null;
  dirtyCount: number;
  aheadCount: number;
  behindCount: number;
}

export interface CreateDiffCommentRecordInput {
  id?: string;
  tenantId?: string;
  worktreeId: string;
  filePath: string;
  side: 'old' | 'new';
  lineNumber: number;
  endLineNumber: number | null;
  body: string;
  severity: DiffCommentSeverity;
  authorId: string;
  codeSnippet: string | null;
  diffHunkHeader: string | null;
}

export interface UpdateDiffCommentRecordInput {
  body?: string;
  severity?: DiffCommentSeverity;
  codeSnippet?: string | null;
  diffHunkHeader?: string | null;
}

export interface UpsertPrLinkRecordInput {
  id?: string;
  tenantId?: string;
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
}

export interface GitWorktreeRepository {
  // Repos
  upsertRepo(input: UpsertRepoRecordInput): Promise<RepoRecord>;
  getRepoById(id: string, tenantId?: string): Promise<RepoRecord | null>;
  getRepoByPath(rootPath: string, tenantId?: string): Promise<RepoRecord | null>;
  listRepos(tenantId?: string): Promise<RepoRecord[]>;
  deleteRepo(id: string, tenantId?: string): Promise<boolean>;

  // Worktrees
  createWorktree(input: CreateWorktreeRecordInput): Promise<WorktreeRecord>;
  getWorktreeById(id: string, tenantId?: string): Promise<WorktreeRecord | null>;
  getWorktreeByPath(
    worktreePath: string,
    tenantId?: string,
  ): Promise<WorktreeRecord | null>;
  listWorktreesByRepo(
    repoId: string,
    options?: { tenantId?: string; includeInactive?: boolean },
  ): Promise<WorktreeRecord[]>;
  updateWorktreeStats(
    id: string,
    stats: UpdateWorktreeStatsInput,
    tenantId?: string,
  ): Promise<WorktreeRecord | null>;
  markWorktreeStatus(
    id: string,
    status: WorktreeStatus,
    tenantId?: string,
  ): Promise<WorktreeRecord | null>;

  // Diff comments
  createComment(input: CreateDiffCommentRecordInput): Promise<InlineDiffComment>;
  getCommentById(
    id: string,
    tenantId?: string,
  ): Promise<InlineDiffComment | null>;
  listComments(filter: ListCommentsFilter): Promise<InlineDiffComment[]>;
  updateComment(
    id: string,
    patch: UpdateDiffCommentRecordInput,
    tenantId?: string,
  ): Promise<InlineDiffComment>;
  markCommentsDispatched(
    commentIds: readonly string[],
    dispatchBatchId: string,
    dispatchedAt: string,
    tenantId?: string,
  ): Promise<InlineDiffComment[]>;
  resolveComment(
    id: string,
    input: { resolvedBy: string; resolutionNote: string | null; resolvedAt: string },
    tenantId?: string,
  ): Promise<InlineDiffComment>;
  reopenComment(id: string, tenantId?: string): Promise<InlineDiffComment>;
  deleteComment(id: string, tenantId?: string): Promise<boolean>;

  // PR links
  upsertPrLink(input: UpsertPrLinkRecordInput): Promise<PrLinkRecord>;
  getPrLinkByNumber(
    repoId: string,
    prNumber: number,
    tenantId?: string,
  ): Promise<PrLinkRecord | null>;
  listPrLinksByRepo(repoId: string, tenantId?: string): Promise<PrLinkRecord[]>;
  listPrLinksByWorktree(
    worktreeId: string,
    tenantId?: string,
  ): Promise<PrLinkRecord[]>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function cloneRecord<T>(value: T): T {
  return structuredClone(value);
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function toNullableIsoString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toIsoString(value);
}

function toRecordObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function assertWorktreeBranchInvariant(
  branchName: string,
  isMainWorktree: boolean,
): void {
  if (!isMainWorktree) {
    const shortName = normalizeBranchShortName(branchName).toLowerCase();
    if (shortName === 'main' || shortName === 'master') {
      throw new ProtectedBranchError(branchName);
    }
  }
}

/**
 * Deterministic in-memory repository with full schema constraint parity for
 * local usage, desktop standalone mode, and E2E tests.
 */
export class InMemoryGitWorktreeRepository implements GitWorktreeRepository {
  private readonly repos = new Map<string, RepoRecord>();
  private readonly worktrees = new Map<string, WorktreeRecord>();
  private readonly comments = new Map<string, InlineDiffComment>();
  private readonly prLinks = new Map<string, PrLinkRecord>();

  async upsertRepo(input: UpsertRepoRecordInput): Promise<RepoRecord> {
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const now = nowIso();
    const existingByPath = [...this.repos.values()].find(
      (r) => r.tenantId === tenantId && r.rootPath === input.rootPath,
    );

    if (existingByPath) {
      const updated: RepoRecord = {
        ...existingByPath,
        name: input.name,
        gitDir: input.gitDir,
        defaultBranch: input.defaultBranch,
        remoteUrl: input.remoteUrl,
        worktreeBaseDir: input.worktreeBaseDir,
        metadata: { ...(input.metadata ?? existingByPath.metadata) },
        updatedAt: now,
      };
      this.repos.set(updated.id, updated);
      return cloneRecord(updated);
    }

    const id = input.id ?? `repo_${crypto.randomUUID()}`;
    const record: RepoRecord = {
      id,
      tenantId,
      name: input.name,
      rootPath: input.rootPath,
      gitDir: input.gitDir,
      defaultBranch: input.defaultBranch,
      remoteUrl: input.remoteUrl,
      worktreeBaseDir: input.worktreeBaseDir,
      metadata: { ...(input.metadata ?? {}) },
      createdAt: now,
      updatedAt: now,
    };
    this.repos.set(id, record);
    return cloneRecord(record);
  }

  async getRepoById(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<RepoRecord | null> {
    const found = this.repos.get(id);
    if (!found || found.tenantId !== tenantId) {
      return null;
    }
    return cloneRecord(found);
  }

  async getRepoByPath(
    rootPath: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<RepoRecord | null> {
    const found = [...this.repos.values()].find(
      (r) => r.tenantId === tenantId && r.rootPath === rootPath,
    );
    return found ? cloneRecord(found) : null;
  }

  async listRepos(tenantId: string = DEFAULT_TENANT_ID): Promise<RepoRecord[]> {
    return [...this.repos.values()]
      .filter((r) => r.tenantId === tenantId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(cloneRecord);
  }

  async deleteRepo(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<boolean> {
    const existing = this.repos.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      return false;
    }
    const hasWorktrees = [...this.worktrees.values()].some(
      (w) => w.tenantId === tenantId && w.repoId === id && w.status === 'active',
    );
    if (hasWorktrees) {
      throw new GitWorktreeError(
        'INVALID_INPUT',
        `Cannot delete repository "${id}" while active worktrees remain`,
        { repoId: id },
      );
    }
    this.repos.delete(id);
    return true;
  }

  async createWorktree(input: CreateWorktreeRecordInput): Promise<WorktreeRecord> {
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const repo = this.repos.get(input.repoId);
    if (!repo || repo.tenantId !== tenantId) {
      throw new GitWorktreeError(
        'REPOSITORY_NOT_FOUND',
        `Repository "${input.repoId}" not found`,
        { repoId: input.repoId },
      );
    }
    assertWorktreeBranchInvariant(input.branchName, input.isMainWorktree);

    const duplicate = [...this.worktrees.values()].find(
      (w) => w.tenantId === tenantId && w.worktreePath === input.worktreePath,
    );
    if (duplicate && duplicate.status === 'active') {
      throw new GitWorktreeError(
        'WORKTREE_ALREADY_EXISTS',
        `Active worktree already tracked at "${input.worktreePath}"`,
        { worktreePath: input.worktreePath },
      );
    }

    const now = nowIso();
    const id = input.id ?? `wt_${crypto.randomUUID()}`;
    const record: WorktreeRecord = {
      id,
      tenantId,
      repoId: input.repoId,
      worktreePath: input.worktreePath,
      branchName: input.branchName,
      baseRef: input.baseRef,
      headSha: input.headSha,
      isMainWorktree: input.isMainWorktree,
      status: input.status ?? 'active',
      dirtyCount: input.dirtyCount ?? 0,
      aheadCount: input.aheadCount ?? 0,
      behindCount: input.behindCount ?? 0,
      assignedWorkerId: input.assignedWorkerId ?? null,
      metadata: { ...(input.metadata ?? {}) },
      createdAt: now,
      updatedAt: now,
      removedAt: null,
    };

    if (duplicate) {
      this.worktrees.delete(duplicate.id);
    }
    this.worktrees.set(id, record);
    return cloneRecord(record);
  }

  async getWorktreeById(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<WorktreeRecord | null> {
    const found = this.worktrees.get(id);
    if (!found || found.tenantId !== tenantId) {
      return null;
    }
    return cloneRecord(found);
  }

  async getWorktreeByPath(
    worktreePath: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<WorktreeRecord | null> {
    const found = [...this.worktrees.values()].find(
      (w) => w.tenantId === tenantId && w.worktreePath === worktreePath,
    );
    return found ? cloneRecord(found) : null;
  }

  async listWorktreesByRepo(
    repoId: string,
    options: { tenantId?: string; includeInactive?: boolean } = {},
  ): Promise<WorktreeRecord[]> {
    const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;
    const includeInactive = options.includeInactive ?? false;
    return [...this.worktrees.values()]
      .filter(
        (w) =>
          w.tenantId === tenantId &&
          w.repoId === repoId &&
          (includeInactive || w.status === 'active'),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(cloneRecord);
  }

  async updateWorktreeStats(
    id: string,
    stats: UpdateWorktreeStatsInput,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<WorktreeRecord | null> {
    const existing = this.worktrees.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      return null;
    }
    const updated: WorktreeRecord = {
      ...existing,
      headSha: stats.headSha !== undefined ? stats.headSha : existing.headSha,
      dirtyCount: Math.max(0, stats.dirtyCount),
      aheadCount: Math.max(0, stats.aheadCount),
      behindCount: Math.max(0, stats.behindCount),
      updatedAt: nowIso(),
    };
    this.worktrees.set(id, updated);
    return cloneRecord(updated);
  }

  async markWorktreeStatus(
    id: string,
    status: WorktreeStatus,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<WorktreeRecord | null> {
    const existing = this.worktrees.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      return null;
    }
    const now = nowIso();
    const updated: WorktreeRecord = {
      ...existing,
      status,
      removedAt: status === 'active' ? null : now,
      updatedAt: now,
    };
    this.worktrees.set(id, updated);
    return cloneRecord(updated);
  }

  async createComment(
    input: CreateDiffCommentRecordInput,
  ): Promise<InlineDiffComment> {
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const now = nowIso();
    const id = input.id ?? `cmt_${crypto.randomUUID()}`;
    const comment: InlineDiffComment = {
      id,
      tenantId,
      worktreeId: input.worktreeId,
      filePath: input.filePath,
      side: input.side,
      lineNumber: input.lineNumber,
      endLineNumber: input.endLineNumber,
      body: input.body,
      severity: input.severity,
      status: 'open',
      authorId: input.authorId,
      codeSnippet: input.codeSnippet,
      diffHunkHeader: input.diffHunkHeader,
      dispatchBatchId: null,
      dispatchedAt: null,
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: null,
      createdAt: now,
      updatedAt: now,
    };
    this.comments.set(id, comment);
    return cloneRecord(comment);
  }

  async getCommentById(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment | null> {
    const found = this.comments.get(id);
    if (!found || found.tenantId !== tenantId) {
      return null;
    }
    return cloneRecord(found);
  }

  async listComments(filter: ListCommentsFilter): Promise<InlineDiffComment[]> {
    const tenantId = filter.tenantId ?? DEFAULT_TENANT_ID;
    return [...this.comments.values()]
      .filter((c) => {
        if (c.tenantId !== tenantId || c.worktreeId !== filter.worktreeId) {
          return false;
        }
        if (filter.filePath !== undefined && c.filePath !== filter.filePath) {
          return false;
        }
        if (filter.status !== undefined && c.status !== filter.status) {
          return false;
        }
        if (
          filter.dispatchBatchId !== undefined &&
          c.dispatchBatchId !== filter.dispatchBatchId
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const fileCmp = a.filePath.localeCompare(b.filePath);
        if (fileCmp !== 0) return fileCmp;
        if (a.lineNumber !== b.lineNumber) return a.lineNumber - b.lineNumber;
        return a.createdAt.localeCompare(b.createdAt);
      })
      .map(cloneRecord);
  }

  async updateComment(
    id: string,
    patch: UpdateDiffCommentRecordInput,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment> {
    const existing = this.comments.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      throw new DiffReviewError(
        'COMMENT_NOT_FOUND',
        `Diff comment "${id}" not found`,
        { commentId: id },
      );
    }
    const updated: InlineDiffComment = {
      ...existing,
      body: patch.body !== undefined ? patch.body : existing.body,
      severity: patch.severity !== undefined ? patch.severity : existing.severity,
      codeSnippet:
        patch.codeSnippet !== undefined ? patch.codeSnippet : existing.codeSnippet,
      diffHunkHeader:
        patch.diffHunkHeader !== undefined
          ? patch.diffHunkHeader
          : existing.diffHunkHeader,
      updatedAt: nowIso(),
    };
    this.comments.set(id, updated);
    return cloneRecord(updated);
  }

  async markCommentsDispatched(
    commentIds: readonly string[],
    dispatchBatchId: string,
    dispatchedAt: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment[]> {
    const updatedList: InlineDiffComment[] = [];
    for (const id of commentIds) {
      const existing = this.comments.get(id);
      if (!existing || existing.tenantId !== tenantId) {
        throw new DiffReviewError(
          'COMMENT_NOT_FOUND',
          `Diff comment "${id}" not found`,
          { commentId: id },
        );
      }
      const updated: InlineDiffComment = {
        ...existing,
        status: 'dispatched',
        dispatchBatchId,
        dispatchedAt,
        updatedAt: dispatchedAt,
      };
      this.comments.set(id, updated);
      updatedList.push(cloneRecord(updated));
    }
    return updatedList;
  }

  async resolveComment(
    id: string,
    input: { resolvedBy: string; resolutionNote: string | null; resolvedAt: string },
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment> {
    const existing = this.comments.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      throw new DiffReviewError(
        'COMMENT_NOT_FOUND',
        `Diff comment "${id}" not found`,
        { commentId: id },
      );
    }
    const updated: InlineDiffComment = {
      ...existing,
      status: 'resolved',
      resolvedAt: input.resolvedAt,
      resolvedBy: input.resolvedBy,
      resolutionNote: input.resolutionNote,
      updatedAt: input.resolvedAt,
    };
    this.comments.set(id, updated);
    return cloneRecord(updated);
  }

  async reopenComment(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment> {
    const existing = this.comments.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      throw new DiffReviewError(
        'COMMENT_NOT_FOUND',
        `Diff comment "${id}" not found`,
        { commentId: id },
      );
    }
    const updated: InlineDiffComment = {
      ...existing,
      status: 'open',
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: null,
      updatedAt: nowIso(),
    };
    this.comments.set(id, updated);
    return cloneRecord(updated);
  }

  async deleteComment(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<boolean> {
    const existing = this.comments.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      return false;
    }
    this.comments.delete(id);
    return true;
  }

  async upsertPrLink(input: UpsertPrLinkRecordInput): Promise<PrLinkRecord> {
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const now = nowIso();
    const existing = [...this.prLinks.values()].find(
      (p) =>
        p.tenantId === tenantId &&
        p.repoId === input.repoId &&
        p.prNumber === input.prNumber,
    );

    if (existing) {
      const updated: PrLinkRecord = {
        ...existing,
        worktreeId: input.worktreeId ?? existing.worktreeId,
        prUrl: input.prUrl,
        title: input.title,
        headBranch: input.headBranch,
        baseBranch: input.baseBranch,
        state: input.state,
        isDraft: input.isDraft,
        mergeable: input.mergeable,
        mergeStateStatus: input.mergeStateStatus,
        reviewDecision: input.reviewDecision,
        checksSummary: cloneRecord(input.checksSummary),
        autoMergeBlocked: true,
        lastSyncedAt: now,
        updatedAt: now,
      };
      this.prLinks.set(updated.id, updated);
      return cloneRecord(updated);
    }

    const id = input.id ?? `pr_${crypto.randomUUID()}`;
    const record: PrLinkRecord = {
      id,
      tenantId,
      repoId: input.repoId,
      worktreeId: input.worktreeId,
      prNumber: input.prNumber,
      prUrl: input.prUrl,
      title: input.title,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
      state: input.state,
      isDraft: input.isDraft,
      mergeable: input.mergeable,
      mergeStateStatus: input.mergeStateStatus,
      reviewDecision: input.reviewDecision,
      checksSummary: cloneRecord(input.checksSummary),
      autoMergeBlocked: true,
      lastSyncedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    this.prLinks.set(id, record);
    return cloneRecord(record);
  }

  async getPrLinkByNumber(
    repoId: string,
    prNumber: number,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<PrLinkRecord | null> {
    const found = [...this.prLinks.values()].find(
      (p) =>
        p.tenantId === tenantId &&
        p.repoId === repoId &&
        p.prNumber === prNumber,
    );
    return found ? cloneRecord(found) : null;
  }

  async listPrLinksByRepo(
    repoId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<PrLinkRecord[]> {
    return [...this.prLinks.values()]
      .filter((p) => p.tenantId === tenantId && p.repoId === repoId)
      .sort((a, b) => b.prNumber - a.prNumber)
      .map(cloneRecord);
  }

  async listPrLinksByWorktree(
    worktreeId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<PrLinkRecord[]> {
    return [...this.prLinks.values()]
      .filter((p) => p.tenantId === tenantId && p.worktreeId === worktreeId)
      .sort((a, b) => b.prNumber - a.prNumber)
      .map(cloneRecord);
  }
}

interface RepoRow {
  id: string;
  tenant_id: string;
  name: string;
  root_path: string;
  git_dir: string;
  default_branch: string;
  remote_url: string | null;
  worktree_base_dir: string | null;
  metadata: unknown;
  created_at: Date | string;
  updated_at: Date | string;
}

interface WorktreeRow {
  id: string;
  tenant_id: string;
  repo_id: string;
  worktree_path: string;
  branch_name: string;
  base_ref: string;
  head_sha: string | null;
  is_main_worktree: boolean;
  status: WorktreeStatus;
  dirty_count: number;
  ahead_count: number;
  behind_count: number;
  assigned_worker_id: string | null;
  metadata: unknown;
  created_at: Date | string;
  updated_at: Date | string;
  removed_at: Date | string | null;
}

interface DiffCommentRow {
  id: string;
  tenant_id: string;
  worktree_id: string;
  file_path: string;
  side: 'old' | 'new';
  line_number: number;
  end_line_number: number | null;
  body: string;
  severity: DiffCommentSeverity;
  status: DiffCommentStatus;
  author_id: string;
  code_snippet: string | null;
  diff_hunk_header: string | null;
  dispatch_batch_id: string | null;
  dispatched_at: Date | string | null;
  resolved_at: Date | string | null;
  resolved_by: string | null;
  resolution_note: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface PrLinkRow {
  id: string;
  tenant_id: string;
  repo_id: string;
  worktree_id: string | null;
  pr_number: number;
  pr_url: string;
  title: string;
  head_branch: string;
  base_branch: string;
  state: PrState;
  is_draft: boolean;
  mergeable: PrMergeableState;
  merge_state_status: string;
  review_decision: string | null;
  checks_summary: unknown;
  auto_merge_blocked: boolean;
  last_synced_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapRepoRow(row: RepoRow): RepoRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    rootPath: row.root_path,
    gitDir: row.git_dir,
    defaultBranch: row.default_branch,
    remoteUrl: row.remote_url,
    worktreeBaseDir: row.worktree_base_dir,
    metadata: toRecordObject(row.metadata),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapWorktreeRow(row: WorktreeRow): WorktreeRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    repoId: row.repo_id,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    baseRef: row.base_ref,
    headSha: row.head_sha,
    isMainWorktree: Boolean(row.is_main_worktree),
    status: row.status,
    dirtyCount: Number(row.dirty_count),
    aheadCount: Number(row.ahead_count),
    behindCount: Number(row.behind_count),
    assignedWorkerId: row.assigned_worker_id,
    metadata: toRecordObject(row.metadata),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    removedAt: toNullableIsoString(row.removed_at),
  };
}

function mapCommentRow(row: DiffCommentRow): InlineDiffComment {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    worktreeId: row.worktree_id,
    filePath: row.file_path,
    side: row.side,
    lineNumber: Number(row.line_number),
    endLineNumber:
      row.end_line_number === null ? null : Number(row.end_line_number),
    body: row.body,
    severity: row.severity,
    status: row.status,
    authorId: row.author_id,
    codeSnippet: row.code_snippet,
    diffHunkHeader: row.diff_hunk_header,
    dispatchBatchId: row.dispatch_batch_id,
    dispatchedAt: toNullableIsoString(row.dispatched_at),
    resolvedAt: toNullableIsoString(row.resolved_at),
    resolvedBy: row.resolved_by,
    resolutionNote: row.resolution_note,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapPrLinkRow(row: PrLinkRow): PrLinkRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    repoId: row.repo_id,
    worktreeId: row.worktree_id,
    prNumber: Number(row.pr_number),
    prUrl: row.pr_url,
    title: row.title,
    headBranch: row.head_branch,
    baseBranch: row.base_branch,
    state: row.state,
    isDraft: Boolean(row.is_draft),
    mergeable: row.mergeable,
    mergeStateStatus: row.merge_state_status,
    reviewDecision: row.review_decision,
    checksSummary: toRecordObject(row.checks_summary),
    autoMergeBlocked: true,
    lastSyncedAt: toIsoString(row.last_synced_at),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

/**
 * PostgreSQL 18 repository backed by the isolated `plane1` schema using
 * strictly parameterized SQL statements.
 */
export class PgGitWorktreeRepository implements GitWorktreeRepository {
  private readonly db: PgQueryExecutor;

  constructor(db: PgQueryExecutor) {
    this.db = db;
  }

  async applyMigration(): Promise<void> {
    const sql = await readPlane1GitWorktreeMigrationSql();
    await this.db.query(sql);
  }

  async upsertRepo(input: UpsertRepoRecordInput): Promise<RepoRecord> {
    const id = input.id ?? `repo_${crypto.randomUUID()}`;
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const result = await this.db.query<RepoRow>(
      `
      INSERT INTO plane1.repos (
        id, tenant_id, name, root_path, git_dir, default_branch,
        remote_url, worktree_base_dir, metadata, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, NOW())
      ON CONFLICT (tenant_id, root_path) DO UPDATE SET
        name = EXCLUDED.name,
        git_dir = EXCLUDED.git_dir,
        default_branch = EXCLUDED.default_branch,
        remote_url = EXCLUDED.remote_url,
        worktree_base_dir = EXCLUDED.worktree_base_dir,
        metadata = EXCLUDED.metadata,
        updated_at = NOW()
      RETURNING *
      `,
      [
        id,
        tenantId,
        input.name,
        input.rootPath,
        input.gitDir,
        input.defaultBranch,
        input.remoteUrl,
        input.worktreeBaseDir,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new GitWorktreeError(
        'INVALID_INPUT',
        'Failed to upsert repository record in plane1.repos',
      );
    }
    return mapRepoRow(row);
  }

  async getRepoById(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<RepoRecord | null> {
    const result = await this.db.query<RepoRow>(
      `SELECT * FROM plane1.repos WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [id, tenantId],
    );
    return result.rows[0] ? mapRepoRow(result.rows[0]) : null;
  }

  async getRepoByPath(
    rootPath: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<RepoRecord | null> {
    const result = await this.db.query<RepoRow>(
      `SELECT * FROM plane1.repos WHERE root_path = $1 AND tenant_id = $2 LIMIT 1`,
      [rootPath, tenantId],
    );
    return result.rows[0] ? mapRepoRow(result.rows[0]) : null;
  }

  async listRepos(tenantId: string = DEFAULT_TENANT_ID): Promise<RepoRecord[]> {
    const result = await this.db.query<RepoRow>(
      `SELECT * FROM plane1.repos WHERE tenant_id = $1 ORDER BY created_at ASC`,
      [tenantId],
    );
    return result.rows.map(mapRepoRow);
  }

  async deleteRepo(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      `DELETE FROM plane1.repos WHERE id = $1 AND tenant_id = $2 RETURNING id`,
      [id, tenantId],
    );
    return result.rows.length > 0;
  }

  async createWorktree(input: CreateWorktreeRecordInput): Promise<WorktreeRecord> {
    assertWorktreeBranchInvariant(input.branchName, input.isMainWorktree);
    const id = input.id ?? `wt_${crypto.randomUUID()}`;
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const result = await this.db.query<WorktreeRow>(
      `
      INSERT INTO plane1.worktrees (
        id, tenant_id, repo_id, worktree_path, branch_name, base_ref,
        head_sha, is_main_worktree, status, dirty_count, ahead_count,
        behind_count, assigned_worker_id, metadata, updated_at
      )
      VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10, $11,
        $12, $13, $14::jsonb, NOW()
      )
      ON CONFLICT (tenant_id, worktree_path) DO UPDATE SET
        repo_id = EXCLUDED.repo_id,
        branch_name = EXCLUDED.branch_name,
        base_ref = EXCLUDED.base_ref,
        head_sha = EXCLUDED.head_sha,
        is_main_worktree = EXCLUDED.is_main_worktree,
        status = 'active',
        dirty_count = EXCLUDED.dirty_count,
        ahead_count = EXCLUDED.ahead_count,
        behind_count = EXCLUDED.behind_count,
        assigned_worker_id = EXCLUDED.assigned_worker_id,
        metadata = EXCLUDED.metadata,
        removed_at = NULL,
        updated_at = NOW()
      RETURNING *
      `,
      [
        id,
        tenantId,
        input.repoId,
        input.worktreePath,
        input.branchName,
        input.baseRef,
        input.headSha,
        input.isMainWorktree,
        input.status ?? 'active',
        input.dirtyCount ?? 0,
        input.aheadCount ?? 0,
        input.behindCount ?? 0,
        input.assignedWorkerId ?? null,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new GitWorktreeError(
        'INVALID_INPUT',
        'Failed to insert worktree record in plane1.worktrees',
      );
    }
    return mapWorktreeRow(row);
  }

  async getWorktreeById(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<WorktreeRecord | null> {
    const result = await this.db.query<WorktreeRow>(
      `SELECT * FROM plane1.worktrees WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [id, tenantId],
    );
    return result.rows[0] ? mapWorktreeRow(result.rows[0]) : null;
  }

  async getWorktreeByPath(
    worktreePath: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<WorktreeRecord | null> {
    const result = await this.db.query<WorktreeRow>(
      `SELECT * FROM plane1.worktrees WHERE worktree_path = $1 AND tenant_id = $2 LIMIT 1`,
      [worktreePath, tenantId],
    );
    return result.rows[0] ? mapWorktreeRow(result.rows[0]) : null;
  }

  async listWorktreesByRepo(
    repoId: string,
    options: { tenantId?: string; includeInactive?: boolean } = {},
  ): Promise<WorktreeRecord[]> {
    const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;
    const includeInactive = options.includeInactive ?? false;
    const sql = includeInactive
      ? `SELECT * FROM plane1.worktrees WHERE tenant_id = $1 AND repo_id = $2 ORDER BY created_at ASC`
      : `SELECT * FROM plane1.worktrees WHERE tenant_id = $1 AND repo_id = $2 AND status = 'active' ORDER BY created_at ASC`;
    const result = await this.db.query<WorktreeRow>(sql, [tenantId, repoId]);
    return result.rows.map(mapWorktreeRow);
  }

  async updateWorktreeStats(
    id: string,
    stats: UpdateWorktreeStatsInput,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<WorktreeRecord | null> {
    const result = await this.db.query<WorktreeRow>(
      `
      UPDATE plane1.worktrees
      SET
        head_sha = COALESCE($3, head_sha),
        dirty_count = $4,
        ahead_count = $5,
        behind_count = $6,
        updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2
      RETURNING *
      `,
      [
        id,
        tenantId,
        stats.headSha ?? null,
        Math.max(0, stats.dirtyCount),
        Math.max(0, stats.aheadCount),
        Math.max(0, stats.behindCount),
      ],
    );
    return result.rows[0] ? mapWorktreeRow(result.rows[0]) : null;
  }

  async markWorktreeStatus(
    id: string,
    status: WorktreeStatus,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<WorktreeRecord | null> {
    const result = await this.db.query<WorktreeRow>(
      `
      UPDATE plane1.worktrees
      SET
        status = $3,
        removed_at = CASE WHEN $3 = 'active' THEN NULL ELSE NOW() END,
        updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2
      RETURNING *
      `,
      [id, tenantId, status],
    );
    return result.rows[0] ? mapWorktreeRow(result.rows[0]) : null;
  }

  async createComment(
    input: CreateDiffCommentRecordInput,
  ): Promise<InlineDiffComment> {
    const id = input.id ?? `cmt_${crypto.randomUUID()}`;
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const result = await this.db.query<DiffCommentRow>(
      `
      INSERT INTO plane1.diff_comments (
        id, tenant_id, worktree_id, file_path, side, line_number,
        end_line_number, body, severity, status, author_id,
        code_snippet, diff_hunk_header, updated_at
      )
      VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, 'open', $10,
        $11, $12, NOW()
      )
      RETURNING *
      `,
      [
        id,
        tenantId,
        input.worktreeId,
        input.filePath,
        input.side,
        input.lineNumber,
        input.endLineNumber,
        input.body,
        input.severity,
        input.authorId,
        input.codeSnippet,
        input.diffHunkHeader,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new DiffReviewError(
        'DIFF_REVIEW_ERROR',
        'Failed to insert diff comment in plane1.diff_comments',
      );
    }
    return mapCommentRow(row);
  }

  async getCommentById(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment | null> {
    const result = await this.db.query<DiffCommentRow>(
      `SELECT * FROM plane1.diff_comments WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [id, tenantId],
    );
    return result.rows[0] ? mapCommentRow(result.rows[0]) : null;
  }

  async listComments(filter: ListCommentsFilter): Promise<InlineDiffComment[]> {
    const tenantId = filter.tenantId ?? DEFAULT_TENANT_ID;
    const conditions: string[] = ['tenant_id = $1', 'worktree_id = $2'];
    const values: unknown[] = [tenantId, filter.worktreeId];

    if (filter.filePath !== undefined) {
      values.push(filter.filePath);
      conditions.push(`file_path = $${values.length}`);
    }
    if (filter.status !== undefined) {
      values.push(filter.status);
      conditions.push(`status = $${values.length}`);
    }
    if (filter.dispatchBatchId !== undefined) {
      values.push(filter.dispatchBatchId);
      conditions.push(`dispatch_batch_id = $${values.length}`);
    }

    const result = await this.db.query<DiffCommentRow>(
      `
      SELECT * FROM plane1.diff_comments
      WHERE ${conditions.join(' AND ')}
      ORDER BY file_path ASC, line_number ASC, created_at ASC
      `,
      values,
    );
    return result.rows.map(mapCommentRow);
  }

  async updateComment(
    id: string,
    patch: UpdateDiffCommentRecordInput,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment> {
    const sets: string[] = ['updated_at = NOW()'];
    const values: unknown[] = [id, tenantId];

    if (patch.body !== undefined) {
      values.push(patch.body);
      sets.push(`body = $${values.length}`);
    }
    if (patch.severity !== undefined) {
      values.push(patch.severity);
      sets.push(`severity = $${values.length}`);
    }
    if (patch.codeSnippet !== undefined) {
      values.push(patch.codeSnippet);
      sets.push(`code_snippet = $${values.length}`);
    }
    if (patch.diffHunkHeader !== undefined) {
      values.push(patch.diffHunkHeader);
      sets.push(`diff_hunk_header = $${values.length}`);
    }

    const result = await this.db.query<DiffCommentRow>(
      `
      UPDATE plane1.diff_comments
      SET ${sets.join(', ')}
      WHERE id = $1 AND tenant_id = $2
      RETURNING *
      `,
      values,
    );
    const row = result.rows[0];
    if (!row) {
      throw new DiffReviewError(
        'COMMENT_NOT_FOUND',
        `Diff comment "${id}" not found`,
        { commentId: id },
      );
    }
    return mapCommentRow(row);
  }

  async markCommentsDispatched(
    commentIds: readonly string[],
    dispatchBatchId: string,
    dispatchedAt: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment[]> {
    if (commentIds.length === 0) {
      return [];
    }
    const result = await this.db.query<DiffCommentRow>(
      `
      UPDATE plane1.diff_comments
      SET
        status = 'dispatched',
        dispatch_batch_id = $3,
        dispatched_at = $4::timestamptz,
        updated_at = $4::timestamptz
      WHERE tenant_id = $1 AND id = ANY($2::text[])
      RETURNING *
      `,
      [tenantId, [...commentIds], dispatchBatchId, dispatchedAt],
    );
    return result.rows.map(mapCommentRow);
  }

  async resolveComment(
    id: string,
    input: { resolvedBy: string; resolutionNote: string | null; resolvedAt: string },
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment> {
    const result = await this.db.query<DiffCommentRow>(
      `
      UPDATE plane1.diff_comments
      SET
        status = 'resolved',
        resolved_by = $3,
        resolution_note = $4,
        resolved_at = $5::timestamptz,
        updated_at = $5::timestamptz
      WHERE id = $1 AND tenant_id = $2
      RETURNING *
      `,
      [id, tenantId, input.resolvedBy, input.resolutionNote, input.resolvedAt],
    );
    const row = result.rows[0];
    if (!row) {
      throw new DiffReviewError(
        'COMMENT_NOT_FOUND',
        `Diff comment "${id}" not found`,
        { commentId: id },
      );
    }
    return mapCommentRow(row);
  }

  async reopenComment(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment> {
    const result = await this.db.query<DiffCommentRow>(
      `
      UPDATE plane1.diff_comments
      SET
        status = 'open',
        resolved_at = NULL,
        resolved_by = NULL,
        resolution_note = NULL,
        updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2
      RETURNING *
      `,
      [id, tenantId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new DiffReviewError(
        'COMMENT_NOT_FOUND',
        `Diff comment "${id}" not found`,
        { commentId: id },
      );
    }
    return mapCommentRow(row);
  }

  async deleteComment(
    id: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      `DELETE FROM plane1.diff_comments WHERE id = $1 AND tenant_id = $2 RETURNING id`,
      [id, tenantId],
    );
    return result.rows.length > 0;
  }

  async upsertPrLink(input: UpsertPrLinkRecordInput): Promise<PrLinkRecord> {
    const id = input.id ?? `pr_${crypto.randomUUID()}`;
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const result = await this.db.query<PrLinkRow>(
      `
      INSERT INTO plane1.pr_links (
        id, tenant_id, repo_id, worktree_id, pr_number, pr_url, title,
        head_branch, base_branch, state, is_draft, mergeable,
        merge_state_status, review_decision, checks_summary,
        auto_merge_blocked, last_synced_at, updated_at
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12,
        $13, $14, $15::jsonb,
        TRUE, NOW(), NOW()
      )
      ON CONFLICT (tenant_id, repo_id, pr_number) DO UPDATE SET
        worktree_id = COALESCE(EXCLUDED.worktree_id, plane1.pr_links.worktree_id),
        pr_url = EXCLUDED.pr_url,
        title = EXCLUDED.title,
        head_branch = EXCLUDED.head_branch,
        base_branch = EXCLUDED.base_branch,
        state = EXCLUDED.state,
        is_draft = EXCLUDED.is_draft,
        mergeable = EXCLUDED.mergeable,
        merge_state_status = EXCLUDED.merge_state_status,
        review_decision = EXCLUDED.review_decision,
        checks_summary = EXCLUDED.checks_summary,
        auto_merge_blocked = TRUE,
        last_synced_at = NOW(),
        updated_at = NOW()
      RETURNING *
      `,
      [
        id,
        tenantId,
        input.repoId,
        input.worktreeId,
        input.prNumber,
        input.prUrl,
        input.title,
        input.headBranch,
        input.baseBranch,
        input.state,
        input.isDraft,
        input.mergeable,
        input.mergeStateStatus,
        input.reviewDecision,
        JSON.stringify(input.checksSummary),
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new GitWorktreeError(
        'INVALID_INPUT',
        'Failed to upsert PR link in plane1.pr_links',
      );
    }
    return mapPrLinkRow(row);
  }

  async getPrLinkByNumber(
    repoId: string,
    prNumber: number,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<PrLinkRecord | null> {
    const result = await this.db.query<PrLinkRow>(
      `SELECT * FROM plane1.pr_links WHERE tenant_id = $1 AND repo_id = $2 AND pr_number = $3 LIMIT 1`,
      [tenantId, repoId, prNumber],
    );
    return result.rows[0] ? mapPrLinkRow(result.rows[0]) : null;
  }

  async listPrLinksByRepo(
    repoId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<PrLinkRecord[]> {
    const result = await this.db.query<PrLinkRow>(
      `SELECT * FROM plane1.pr_links WHERE tenant_id = $1 AND repo_id = $2 ORDER BY pr_number DESC`,
      [tenantId, repoId],
    );
    return result.rows.map(mapPrLinkRow);
  }

  async listPrLinksByWorktree(
    worktreeId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<PrLinkRecord[]> {
    const result = await this.db.query<PrLinkRow>(
      `SELECT * FROM plane1.pr_links WHERE tenant_id = $1 AND worktree_id = $2 ORDER BY pr_number DESC`,
      [tenantId, worktreeId],
    );
    return result.rows.map(mapPrLinkRow);
  }
}
