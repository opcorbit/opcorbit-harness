import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildUntrackedFileDiff,
  detectShikiLanguage,
  extractAnchorFromDiff,
  parseUnifiedDiff,
} from './diff-parser';
import {
  DiffReviewError,
  GitCommandError,
  GitWorktreeError,
} from './errors';
import { defaultProcessRunner, type ProcessRunner } from './process';
import type { GitWorktreeRepository } from './repository';
import {
  DEFAULT_TENANT_ID,
  type AddInlineCommentInput,
  type CommentStateTransition,
  type DiffFile,
  type InlineDiffComment,
  type ListCommentsFilter,
  type ResolveInlineCommentInput,
  type UpdateInlineCommentInput,
  type WorkerFixPromptContext,
  type WorkerFixPromptItem,
  type WorkerFixPromptPackage,
  type WorktreeDiffOptions,
} from './types';
import {
  assertSafeRelativeFilePath,
  assertValidGitRef,
  canonicalizeExistingDirectory,
  isStrictlyInside,
} from './validation';

export interface DiffReviewEngineOptions {
  repository: GitWorktreeRepository;
  runner?: ProcessRunner;
  allowedBaseDirs?: readonly string[];
  rejectSymlinkLeaf?: boolean;
}

const DEFAULT_MAX_UNTRACKED_BYTES = 512 * 1024;

/**
 * Structured Unified Diff reader & inline line-level review comment engine
 * with Worker fix-prompt packaging and `open -> dispatched -> resolved`
 * comment lifecycle tracking.
 */
export class DiffReviewEngine {
  private readonly repository: GitWorktreeRepository;
  private readonly runner: ProcessRunner;
  private readonly allowedBaseDirs?: readonly string[];
  private readonly rejectSymlinkLeaf: boolean;

  constructor(options: DiffReviewEngineOptions) {
    this.repository = options.repository;
    this.runner = options.runner ?? defaultProcessRunner;
    this.allowedBaseDirs = options.allowedBaseDirs;
    this.rejectSymlinkLeaf = options.rejectSymlinkLeaf ?? true;
  }

  /**
   * Extract structured `DiffFile[]` directly from a real Git worktree via
   * `git diff --unified=3` plus optional untracked new-file previews.
   */
  async getWorktreeDiff(
    worktreePath: string,
    options: WorktreeDiffOptions = {},
  ): Promise<DiffFile[]> {
    const canonicalWtPath = await canonicalizeExistingDirectory(worktreePath, {
      allowedBaseDirs: this.allowedBaseDirs,
      rejectSymlinkLeaf: this.rejectSymlinkLeaf,
    });

    const contextLines =
      options.contextLines !== undefined && Number.isInteger(options.contextLines)
        ? Math.max(0, Math.min(options.contextLines, 20))
        : 3;
    const scope = options.scope ?? 'head';
    const includeUntracked =
      options.includeUntracked ?? scope !== 'staged';
    const maxUntrackedBytes =
      options.maxUntrackedFileBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;

    let rawDiff = '';
    if (scope === 'base_ref') {
      if (!options.baseRef) {
        throw new GitWorktreeError(
          'INVALID_INPUT',
          'baseRef is required when scope is "base_ref"',
        );
      }
      const safeBaseRef = assertValidGitRef(options.baseRef, 'baseRef');
      rawDiff = await this.execGitDiff(canonicalWtPath, [
        'diff',
        `--unified=${contextLines}`,
        '--no-ext-diff',
        '--no-color',
        safeBaseRef,
      ]);
    } else if (scope === 'staged') {
      rawDiff = await this.execGitDiff(canonicalWtPath, [
        'diff',
        `--unified=${contextLines}`,
        '--no-ext-diff',
        '--no-color',
        '--cached',
      ]);
    } else if (scope === 'working_tree') {
      rawDiff = await this.execGitDiff(canonicalWtPath, [
        'diff',
        `--unified=${contextLines}`,
        '--no-ext-diff',
        '--no-color',
      ]);
    } else {
      // Default `head`: captures both staged and unstaged edits relative to HEAD
      const hasHead = await this.hasHeadCommit(canonicalWtPath);
      if (hasHead) {
        rawDiff = await this.execGitDiff(canonicalWtPath, [
          'diff',
          `--unified=${contextLines}`,
          '--no-ext-diff',
          '--no-color',
          'HEAD',
        ]);
      } else {
        const stagedDiff = await this.execGitDiff(canonicalWtPath, [
          'diff',
          `--unified=${contextLines}`,
          '--no-ext-diff',
          '--no-color',
          '--cached',
        ]);
        const workingDiff = await this.execGitDiff(canonicalWtPath, [
          'diff',
          `--unified=${contextLines}`,
          '--no-ext-diff',
          '--no-color',
        ]);
        rawDiff = [stagedDiff, workingDiff].filter((part) => part.length > 0).join('\n');
      }
    }

    const parsedFiles = parseUnifiedDiff(rawDiff);
    const seenPaths = new Set(parsedFiles.map((file) => file.filePath));

    if (includeUntracked) {
      const untrackedFiles = await this.collectUntrackedFileDiffs(
        canonicalWtPath,
        maxUntrackedBytes,
      );
      for (const untracked of untrackedFiles) {
        if (!seenPaths.has(untracked.filePath)) {
          parsedFiles.push(untracked);
          seenPaths.add(untracked.filePath);
        }
      }
    }

    return parsedFiles.sort((a, b) => a.filePath.localeCompare(b.filePath));
  }

  async addComment(input: AddInlineCommentInput): Promise<InlineDiffComment> {
    const filePath = assertSafeRelativeFilePath(input.filePath);
    if (input.side !== 'old' && input.side !== 'new') {
      throw new DiffReviewError(
        'DIFF_REVIEW_ERROR',
        `Invalid diff side "${String(input.side)}"; expected "old" or "new"`,
      );
    }
    if (!Number.isInteger(input.lineNumber) || input.lineNumber < 1) {
      throw new DiffReviewError(
        'DIFF_REVIEW_ERROR',
        `lineNumber must be a positive integer, got ${input.lineNumber}`,
      );
    }
    const endLineNumber = input.endLineNumber ?? null;
    if (
      endLineNumber !== null &&
      (!Number.isInteger(endLineNumber) || endLineNumber < input.lineNumber)
    ) {
      throw new DiffReviewError(
        'DIFF_REVIEW_ERROR',
        `endLineNumber (${endLineNumber}) must be an integer >= lineNumber (${input.lineNumber})`,
      );
    }
    const trimmedBody = input.body.trim();
    if (trimmedBody.length === 0) {
      throw new DiffReviewError(
        'DIFF_REVIEW_ERROR',
        'Comment body must not be empty',
      );
    }
    const trimmedAuthor = input.authorId.trim();
    if (trimmedAuthor.length === 0) {
      throw new DiffReviewError(
        'DIFF_REVIEW_ERROR',
        'authorId must not be empty',
      );
    }

    let codeSnippet = input.codeSnippet ?? null;
    let diffHunkHeader = input.diffHunkHeader ?? null;

    if (input.diffFiles) {
      const anchor = extractAnchorFromDiff(input.diffFiles, {
        filePath,
        side: input.side,
        lineNumber: input.lineNumber,
        endLineNumber,
      });
      if (!anchor && input.validateAnchor !== false) {
        throw new DiffReviewError(
          'DIFF_REVIEW_ERROR',
          `Anchor ${filePath} (${input.side}:L${input.lineNumber}) does not exist in the provided diff`,
          { filePath, side: input.side, lineNumber: input.lineNumber },
        );
      }
      if (anchor) {
        codeSnippet = codeSnippet ?? anchor.snippet;
        diffHunkHeader = diffHunkHeader ?? anchor.hunk.header;
      }
    }

    return this.repository.createComment({
      id: input.id,
      tenantId: input.tenantId ?? DEFAULT_TENANT_ID,
      worktreeId: input.worktreeId,
      filePath,
      side: input.side,
      lineNumber: input.lineNumber,
      endLineNumber,
      body: trimmedBody,
      severity: input.severity ?? 'suggestion',
      authorId: trimmedAuthor,
      codeSnippet,
      diffHunkHeader,
    });
  }

  async updateComment(
    commentId: string,
    patch: UpdateInlineCommentInput,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment> {
    const existing = await this.repository.getCommentById(commentId, tenantId);
    if (!existing) {
      throw new DiffReviewError(
        'COMMENT_NOT_FOUND',
        `Diff comment "${commentId}" not found`,
        { commentId },
      );
    }
    if (existing.status === 'resolved') {
      throw new DiffReviewError(
        'INVALID_COMMENT_STATE',
        `Cannot edit resolved comment "${commentId}"; reopen it first`,
        { commentId, status: existing.status },
      );
    }
    if (patch.body !== undefined && patch.body.trim().length === 0) {
      throw new DiffReviewError(
        'DIFF_REVIEW_ERROR',
        'Updated comment body must not be empty',
      );
    }

    return this.repository.updateComment(
      commentId,
      {
        ...patch,
        ...(patch.body !== undefined ? { body: patch.body.trim() } : {}),
      },
      tenantId,
    );
  }

  async resolveComment(
    commentId: string,
    input: ResolveInlineCommentInput,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment> {
    const existing = await this.repository.getCommentById(commentId, tenantId);
    if (!existing) {
      throw new DiffReviewError(
        'COMMENT_NOT_FOUND',
        `Diff comment "${commentId}" not found`,
        { commentId },
      );
    }
    if (existing.status === 'resolved') {
      throw new DiffReviewError(
        'INVALID_COMMENT_STATE',
        `Comment "${commentId}" is already resolved`,
        { commentId, status: existing.status },
      );
    }
    if (input.resolvedBy.trim().length === 0) {
      throw new DiffReviewError(
        'DIFF_REVIEW_ERROR',
        'resolvedBy must be non-empty',
      );
    }

    return this.repository.resolveComment(
      commentId,
      {
        resolvedBy: input.resolvedBy.trim(),
        resolutionNote: input.resolutionNote?.trim() || null,
        resolvedAt: new Date().toISOString(),
      },
      tenantId,
    );
  }

  async reopenComment(
    commentId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment> {
    return this.repository.reopenComment(commentId, tenantId);
  }

  async deleteComment(
    commentId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<boolean> {
    return this.repository.deleteComment(commentId, tenantId);
  }

  async listComments(filter: ListCommentsFilter): Promise<InlineDiffComment[]> {
    return this.repository.listComments(filter);
  }

  /**
   * Package multiple inline diff review comments into a structured Worker fix
   * prompt containing exact file paths, line numbers, surrounding code
   * snippets, and comment state transitions (`open -> dispatched`).
   */
  async buildWorkerFixPrompt(
    comments: readonly InlineDiffComment[],
    context: WorkerFixPromptContext,
  ): Promise<WorkerFixPromptPackage> {
    const firstComment = comments[0];
    if (!firstComment) {
      throw new DiffReviewError(
        'DIFF_REVIEW_ERROR',
        'Cannot build a worker fix prompt from an empty comment list',
      );
    }

    const { tenantId, worktreeId } = firstComment;
    if (context.worktreeId !== undefined && context.worktreeId !== worktreeId) {
      throw new DiffReviewError(
        'DIFF_REVIEW_ERROR',
        'Worker fix prompt context does not match the comment batch worktree',
      );
    }

    const seenIds = new Set<string>();
    for (const comment of comments) {
      if (comment.worktreeId !== worktreeId || comment.tenantId !== tenantId) {
        throw new DiffReviewError(
          'DIFF_REVIEW_ERROR',
          'All comments in a worker fix batch must belong to the same worktree and tenant',
          { commentId: comment.id },
        );
      }
      if (seenIds.has(comment.id)) {
        throw new DiffReviewError(
          'DIFF_REVIEW_ERROR',
          'Duplicate comment ID in worker fix batch',
          { commentId: comment.id },
        );
      }
      seenIds.add(comment.id);

      if (comment.status === 'resolved') {
        throw new DiffReviewError(
          'INVALID_COMMENT_STATE',
          `Comment "${comment.id}" is already resolved and cannot be dispatched for fix`,
          { commentId: comment.id, status: comment.status },
        );
      }
    }

    const batchId = context.dispatchBatchId ?? `fix_${crypto.randomUUID()}`;
    const generatedAt = new Date().toISOString();
    const contextRadius = Math.max(0, context.contextLines ?? 3);
    const shouldTransition = context.transitionToDispatched ?? true;

    const sorted = [...comments].sort((a, b) => {
      const fileCmp = a.filePath.localeCompare(b.filePath);
      if (fileCmp !== 0) return fileCmp;
      if (a.lineNumber !== b.lineNumber) return a.lineNumber - b.lineNumber;
      const sideCmp = a.side.localeCompare(b.side);
      if (sideCmp !== 0) return sideCmp;
      return a.id.localeCompare(b.id);
    });

    const items: WorkerFixPromptItem[] = [];
    const transitions: CommentStateTransition[] = [];

    for (const comment of sorted) {
      let snippet: string | null = comment.codeSnippet;
      let hunkHeader: string | null = comment.diffHunkHeader;

      if (context.diffFiles) {
        const anchor = extractAnchorFromDiff(context.diffFiles, {
          filePath: comment.filePath,
          side: comment.side,
          lineNumber: comment.lineNumber,
          endLineNumber: comment.endLineNumber,
          contextLines: contextRadius,
        });
        if (anchor) {
          snippet = anchor.snippet;
          hunkHeader = anchor.hunk.header;
        }
      }

      if (!snippet && comment.side === 'new' && context.worktreePath) {
        snippet = await this.readFallbackFileSnippet(
          context.worktreePath,
          comment.filePath,
          comment.lineNumber,
          comment.endLineNumber ?? comment.lineNumber,
          contextRadius,
        );
      }

      const nextStatus = shouldTransition ? 'dispatched' : comment.status;
      if (shouldTransition) {
        transitions.push({
          commentId: comment.id,
          from: comment.status,
          to: 'dispatched',
          at: generatedAt,
        });
      }

      items.push({
        commentId: comment.id,
        filePath: comment.filePath,
        side: comment.side,
        lineNumber: comment.lineNumber,
        endLineNumber: comment.endLineNumber,
        severity: comment.severity,
        body: comment.body,
        hunkHeader,
        snippet,
        language: detectShikiLanguage(comment.filePath),
        previousStatus: comment.status,
        nextStatus,
      });
    }

    const commentIds = items.map((item) => item.commentId);
    const promptMarkdown = formatWorkerFixPromptMarkdown({
      batchId,
      generatedAt,
      context,
      items,
    });

    if (shouldTransition) {
      await this.repository.markCommentsDispatched(
        commentIds,
        batchId,
        generatedAt,
        tenantId,
      );
    }

    return {
      batchId,
      generatedAt,
      repoName: context.repoName,
      worktreePath: context.worktreePath,
      branchName: context.branchName,
      baseRef: context.baseRef ?? null,
      commentIds,
      items,
      transitions,
      promptMarkdown,
    };
  }

  /**
   * Transition every dispatched comment belonging to a fix batch into
   * `resolved` once the worker completes and verifies the fixes.
   */
  async markBatchResolved(
    worktreeId: string,
    batchId: string,
    input: ResolveInlineCommentInput,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<InlineDiffComment[]> {
    const batchComments = await this.repository.listComments({
      tenantId,
      worktreeId,
      dispatchBatchId: batchId,
    });
    const resolved: InlineDiffComment[] = [];
    for (const comment of batchComments) {
      if (comment.status === 'resolved') {
        continue;
      }
      const updated = await this.resolveComment(comment.id, input, tenantId);
      resolved.push(updated);
    }
    return resolved;
  }

  private async hasHeadCommit(worktreePath: string): Promise<boolean> {
    const res = await this.runner.run(
      'git',
      ['-C', worktreePath, 'rev-parse', '--verify', '--quiet', 'HEAD'],
      { cwd: worktreePath },
    );
    return res.exitCode === 0;
  }

  private async execGitDiff(
    worktreePath: string,
    args: readonly string[],
  ): Promise<string> {
    const fullArgs = ['-c', 'core.quotepath=false', '-C', worktreePath, ...args];
    const res = await this.runner.run('git', fullArgs, { cwd: worktreePath });
    if (res.exitCode !== 0) {
      throw new GitCommandError(
        `Git diff command failed: ${res.stderr.trim() || res.stdout.trim()}`,
        {
          args: fullArgs,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          cwd: worktreePath,
        },
      );
    }
    return res.stdout;
  }

  private async collectUntrackedFileDiffs(
    canonicalWtPath: string,
    maxUntrackedBytes: number,
  ): Promise<DiffFile[]> {
    const lsRes = await this.runner.run(
      'git',
      [
        '-c',
        'core.quotepath=false',
        '-C',
        canonicalWtPath,
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
      ],
      { cwd: canonicalWtPath },
    );
    if (lsRes.exitCode !== 0 || lsRes.stdout.length === 0) {
      return [];
    }

    const relPaths = lsRes.stdout
      .split('\0')
      .filter((entry) => entry.length > 0);
    const diffs: DiffFile[] = [];

    for (const rawRel of relPaths) {
      const safeRel = assertSafeRelativeFilePath(rawRel);
      const absPath = path.resolve(canonicalWtPath, safeRel);
      let lstatEntry: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        lstatEntry = await fs.lstat(absPath);
      } catch {
        continue;
      }
      // Never follow symlinks when previewing untracked files
      if (lstatEntry.isSymbolicLink() || !lstatEntry.isFile()) {
        continue;
      }
      const realFile = await fs.realpath(absPath);
      if (!isStrictlyInside(realFile, canonicalWtPath)) {
        continue;
      }
      if (lstatEntry.size > maxUntrackedBytes) {
        diffs.push(
          buildUntrackedFileDiff(safeRel, Buffer.alloc(maxUntrackedBytes + 1), {
            maxBytes: maxUntrackedBytes,
          }),
        );
        continue;
      }
      const content = await fs.readFile(realFile);
      diffs.push(
        buildUntrackedFileDiff(safeRel, content, {
          maxBytes: maxUntrackedBytes,
        }),
      );
    }

    return diffs;
  }

  private async readFallbackFileSnippet(
    worktreePath: string,
    relFilePath: string,
    startLine: number,
    endLine: number,
    contextRadius: number,
  ): Promise<string | null> {
    try {
      const realWt = await fs.realpath(path.resolve(worktreePath));
      const safeRel = assertSafeRelativeFilePath(relFilePath);
      const candidate = path.resolve(realWt, safeRel);
      const lstatEntry = await fs.lstat(candidate);
      if (lstatEntry.isSymbolicLink() || !lstatEntry.isFile()) {
        return null;
      }
      const realFile = await fs.realpath(candidate);
      if (!isStrictlyInside(realFile, realWt)) {
        return null;
      }
      const raw = await fs.readFile(realFile, 'utf8');
      const lines = raw.replace(/\r\n/g, '\n').split('\n');
      const from = Math.max(1, startLine - contextRadius);
      const to = Math.min(lines.length, endLine + contextRadius);
      const out: string[] = [];
      for (let lineNo = from; lineNo <= to; lineNo++) {
        const marker = lineNo >= startLine && lineNo <= endLine ? '>' : ' ';
        out.push(
          `${marker} ${String(lineNo).padStart(4, ' ')} |  ${lines[lineNo - 1] ?? ''}`,
        );
      }
      return out.join('\n');
    } catch {
      return null;
    }
  }
}

function formatWorkerFixPromptMarkdown(params: {
  batchId: string;
  generatedAt: string;
  context: WorkerFixPromptContext;
  items: readonly WorkerFixPromptItem[];
}): string {
  const { batchId, generatedAt, context, items } = params;
  const sections: string[] = [];

  sections.push(`# Inline Diff Review Fix Batch (${batchId})`);
  sections.push('');
  sections.push(`- **Repository**: \`${context.repoName}\``);
  sections.push(`- **Branch**: \`${context.branchName}\``);
  sections.push(`- **Worktree Path**: \`${context.worktreePath}\``);
  if (context.baseRef) {
    sections.push(`- **Base Ref**: \`${context.baseRef}\``);
  }
  sections.push(`- **Generated At**: \`${generatedAt}\``);
  sections.push(`- **Review Comments**: ${items.length}`);
  sections.push('');
  sections.push('## Instructions');
  sections.push(
    'Address every line-level review comment below inside the isolated worktree without touching unrelated files or protected branches (`main`/`master`).',
  );
  if (context.additionalInstructions && context.additionalInstructions.trim().length > 0) {
    sections.push('');
    sections.push(context.additionalInstructions.trim());
  }
  sections.push('');
  sections.push('## Line-Level Comments');

  const grouped = new Map<string, WorkerFixPromptItem[]>();
  for (const item of items) {
    const existing = grouped.get(item.filePath) ?? [];
    existing.push(item);
    grouped.set(item.filePath, existing);
  }

  for (const [filePath, fileItems] of grouped.entries()) {
    const lang = fileItems[0]?.language ?? 'text';
    sections.push('');
    sections.push(`### \`${filePath}\``);

    for (const item of fileItems) {
      const lineLabel =
        item.endLineNumber && item.endLineNumber > item.lineNumber
          ? `L${item.lineNumber}-L${item.endLineNumber}`
          : `L${item.lineNumber}`;
      sections.push('');
      sections.push(
        `- **[${item.severity.toUpperCase()}]** \`${item.filePath}:${lineLabel}\` (side: \`${item.side}\`, commentId: \`${item.commentId}\`)`,
      );
      if (item.hunkHeader) {
        sections.push(`  - Hunk: \`${item.hunkHeader}\``);
      }
      sections.push(`  - Feedback: ${item.body}`);
      if (item.snippet) {
        sections.push('');
        sections.push(`\`\`\`${lang}`);
        sections.push(item.snippet);
        sections.push('```');
      }
    }
  }

  sections.push('');
  sections.push('## Completion Checklist');
  for (const item of items) {
    const lineLabel =
      item.endLineNumber && item.endLineNumber > item.lineNumber
        ? `L${item.lineNumber}-L${item.endLineNumber}`
        : `L${item.lineNumber}`;
    sections.push(
      `- [ ] Resolve \`${item.commentId}\` at \`${item.filePath}:${lineLabel}\` (${item.side})`,
    );
  }

  return sections.join('\n');
}
