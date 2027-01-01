import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DirtyWorktreeError,
  GitCommandError,
  GitWorktreeError,
  ProtectedBranchError,
  SecurityViolationError,
} from './errors';
import { defaultProcessRunner, type ProcessRunner } from './process';
import type { GitWorktreeRepository } from './repository';
import {
  DEFAULT_PROTECTED_BRANCHES,
  DEFAULT_TENANT_ID,
  type CreateWorktreeInput,
  type PruneWorktreesResult,
  type RemoveWorktreeInput,
  type RemoveWorktreeResult,
  type RepoRecord,
  type WorktreeListItem,
  type WorktreeRecord,
} from './types';
import {
  assertNotProtectedBranch,
  assertSafePathInput,
  assertSafePruneExpire,
  assertValidBranchName,
  assertValidGitRef,
  canonicalizeExistingDirectory,
  canonicalizeOrCreateWorktreeRoot,
  deriveWorktreeDirectoryName,
  isPathInside,
  isStrictlyInside,
} from './validation';

// Coordinate managers in this process across Git and repository updates.
// Lock acquisition order invariant: always acquire `path:*` before `ref:*`.
const pendingWorktreeMutations = new Map<string, Promise<unknown>>();

async function serializeWorktreeMutation<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = pendingWorktreeMutations.get(key) ?? Promise.resolve();
  const pending = previous.then(
    () => operation(),
    () => operation(),
  );
  pendingWorktreeMutations.set(key, pending);
  try {
    return await pending;
  } finally {
    if (pendingWorktreeMutations.get(key) === pending) {
      pendingWorktreeMutations.delete(key);
    }
  }
}

async function resolveCanonicalLockPath(inputPath: string): Promise<string> {
  let current = path.resolve(inputPath);
  const missingSegments: string[] = [];

  while (true) {
    try {
      const realCurrent = await fs.realpath(current);
      return missingSegments.length === 0
        ? realCurrent
        : path.join(realCurrent, ...missingSegments.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return missingSegments.length === 0
          ? current
          : path.join(current, ...missingSegments.reverse());
      }
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

function buildPathLockKey(canonicalPath: string): string {
  return `path:${canonicalPath.toLowerCase()}`;
}

function buildRefLockKey(gitDir: string, branchName: string): string {
  return `ref:${gitDir.toLowerCase()}:${branchName.toLowerCase()}`;
}

export interface ParsedPorcelainWorktree {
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
}

export interface GitStatusSummary {
  dirtyCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  dirtyFiles: string[];
}

export interface WorktreeManagerOptions {
  repository: GitWorktreeRepository;
  runner?: ProcessRunner;
  protectedBranches?: readonly string[];
  allowedBaseDirs?: readonly string[];
  rejectSymlinkLeaf?: boolean;
}

/**
 * Pure parser for `git worktree list --porcelain` output.
 */
export function parseWorktreeListPorcelain(
  rawOutput: string,
): ParsedPorcelainWorktree[] {
  const normalized = rawOutput.replace(/\r\n/g, '\n').trim();
  if (normalized.length === 0) {
    return [];
  }

  const blocks = normalized.split(/\n{2,}/);
  const results: ParsedPorcelainWorktree[] = [];

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx];
    if (!block) continue;
    const lines = block.split('\n').filter((line) => line.length > 0);
    let worktreePath: string | null = null;
    let headSha: string | null = null;
    let branchName: string | null = null;
    let isDetached = false;
    let isBare = false;
    let isLocked = false;
    let lockReason: string | null = null;
    let isPrunable = false;
    let prunableReason: string | null = null;

    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        worktreePath = line.slice('worktree '.length);
      } else if (line.startsWith('HEAD ')) {
        headSha = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        branchName = line
          .slice('branch '.length)
          .trim()
          .replace(/^refs\/heads\//, '');
      } else if (line === 'detached') {
        isDetached = true;
      } else if (line === 'bare') {
        isBare = true;
      } else if (line === 'locked') {
        isLocked = true;
      } else if (line.startsWith('locked ')) {
        isLocked = true;
        lockReason = line.slice('locked '.length);
      } else if (line === 'prunable') {
        isPrunable = true;
      } else if (line.startsWith('prunable ')) {
        isPrunable = true;
        prunableReason = line.slice('prunable '.length);
      }
    }

    if (worktreePath !== null) {
      results.push({
        worktreePath,
        headSha,
        branchName,
        isDetached,
        isBare,
        isMain: idx === 0,
        isLocked,
        lockReason,
        isPrunable,
        prunableReason,
      });
    }
  }

  return results;
}

/**
 * Pure parser for `git status --porcelain=v1` output.
 * Preserves leading whitespace because XY column 1 may be a space.
 */
export function parseGitStatusPorcelain(rawOutput: string): GitStatusSummary {
  const lines = rawOutput
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => line.length > 0);

  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;

  for (const line of lines) {
    if (line.startsWith('?? ')) {
      untrackedCount += 1;
      continue;
    }
    const indexStatus = line[0] ?? ' ';
    const workTreeStatus = line[1] ?? ' ';
    if (indexStatus !== ' ' && indexStatus !== '?') {
      stagedCount += 1;
    }
    if (workTreeStatus !== ' ' && workTreeStatus !== '?') {
      unstagedCount += 1;
    }
  }

  return {
    dirtyCount: lines.length,
    stagedCount,
    unstagedCount,
    untrackedCount,
    dirtyFiles: lines,
  };
}

/**
 * Real Git worktree lifecycle controller backed exclusively by `execFile`
 * argv invocation (zero shell interpolation).
 */
export class WorktreeManager {
  private readonly repository: GitWorktreeRepository;
  private readonly runner: ProcessRunner;
  private readonly protectedBranches: readonly string[];
  private readonly allowedBaseDirs?: readonly string[];
  private readonly rejectSymlinkLeaf: boolean;

  constructor(options: WorktreeManagerOptions) {
    this.repository = options.repository;
    this.runner = options.runner ?? defaultProcessRunner;
    this.protectedBranches =
      options.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES;
    this.allowedBaseDirs = options.allowedBaseDirs;
    this.rejectSymlinkLeaf = options.rejectSymlinkLeaf ?? true;
  }

  async createWorktree(input: CreateWorktreeInput): Promise<WorktreeRecord> {
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const repo = await this.repository.getRepoById(input.repoId, tenantId);
    if (!repo) {
      throw new GitWorktreeError(
        'REPOSITORY_NOT_FOUND',
        `Repository "${input.repoId}" is not registered`,
        { repoId: input.repoId, tenantId },
      );
    }

    const branchName = assertValidBranchName(input.branchName, 'branchName');
    assertNotProtectedBranch(branchName, this.protectedBranches);

    const baseRef = assertValidGitRef(
      input.baseRef ?? repo.defaultBranch,
      'baseRef',
    );

    const realWorktreeRoot = await canonicalizeOrCreateWorktreeRoot(
      input.worktreeRoot,
      {
        allowedBaseDirs: this.allowedBaseDirs,
        rejectSymlinkLeaf: this.rejectSymlinkLeaf,
      },
    );

    const dirName = deriveWorktreeDirectoryName(branchName, input.worktreeName);
    const targetPath = path.resolve(realWorktreeRoot, dirName);

    if (!isStrictlyInside(targetPath, realWorktreeRoot)) {
      throw new SecurityViolationError(
        'PATH_TRAVERSAL',
        `Computed worktree path "${targetPath}" escapes worktreeRoot "${realWorktreeRoot}"`,
        { targetPath, worktreeRoot: realWorktreeRoot },
      );
    }

    if (
      isPathInside(targetPath, repo.rootPath) ||
      isPathInside(repo.rootPath, targetPath)
    ) {
      throw new SecurityViolationError(
        'PATH_TRAVERSAL',
        `Worktree path "${targetPath}" must be isolated outside primary repository "${repo.rootPath}"`,
        { targetPath, repoRoot: repo.rootPath },
      );
    }

    const pathLockKey = buildPathLockKey(
      await resolveCanonicalLockPath(targetPath),
    );
    const refLockKey = buildRefLockKey(repo.gitDir, branchName);
    return serializeWorktreeMutation(pathLockKey, () =>
      serializeWorktreeMutation(refLockKey, () =>
        this.createWorktreeAtPath(repo, input, targetPath, branchName, baseRef),
      ),
    );
  }

  private async createWorktreeAtPath(
    repo: RepoRecord,
    input: CreateWorktreeInput,
    targetPath: string,
    branchName: string,
    baseRef: string,
  ): Promise<WorktreeRecord> {
    const alreadyExists = await pathExists(targetPath);
    if (alreadyExists) {
      throw new GitWorktreeError(
        'WORKTREE_ALREADY_EXISTS',
        `Target worktree directory already exists: "${targetPath}"`,
        { targetPath },
      );
    }

    const branchExists = await this.localBranchExists(repo.rootPath, branchName);
    if (branchExists) {
      await this.execGitOrThrow(repo.rootPath, [
        'worktree',
        'add',
        '--',
        targetPath,
        branchName,
      ]);
    } else {
      await this.assertRefResolvesToCommit(repo.rootPath, baseRef);
      await this.execGitOrThrow(repo.rootPath, [
        'worktree',
        'add',
        '-b',
        branchName,
        '--',
        targetPath,
        baseRef,
      ]);
    }

    const canonicalTargetPath = await fs.realpath(targetPath);
    const headSha = await this.getHeadSha(canonicalTargetPath);

    return this.repository.createWorktree({
      tenantId: input.tenantId ?? DEFAULT_TENANT_ID,
      repoId: repo.id,
      worktreePath: canonicalTargetPath,
      branchName,
      baseRef,
      headSha,
      isMainWorktree: false,
      status: 'active',
      dirtyCount: 0,
      aheadCount: 0,
      behindCount: 0,
      assignedWorkerId: input.assignedWorkerId ?? null,
      metadata: input.metadata,
    });
  }

  async listWorktrees(
    repoPath: string,
    options: { tenantId?: string } = {},
  ): Promise<WorktreeListItem[]> {
    const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;
    const canonicalRepoPath = await canonicalizeExistingDirectory(repoPath, {
      allowedBaseDirs: this.allowedBaseDirs,
      rejectSymlinkLeaf: this.rejectSymlinkLeaf,
    });

    const listOutput = await this.execGitOrThrow(canonicalRepoPath, [
      'worktree',
      'list',
      '--porcelain',
    ]);
    const parsed = parseWorktreeListPorcelain(listOutput.stdout);

    const registeredRepo = await this.repository.getRepoByPath(
      canonicalRepoPath,
      tenantId,
    );
    const persistedWorktrees = registeredRepo
      ? await this.repository.listWorktreesByRepo(registeredRepo.id, {
          tenantId,
          includeInactive: true,
        })
      : [];
    const persistedByPath = new Map<string, WorktreeRecord>(
      persistedWorktrees.map((w) => [w.worktreePath, w]),
    );

    const items: WorktreeListItem[] = [];
    for (const entry of parsed) {
      const canonicalWtPath = await safeRealpath(entry.worktreePath);
      const persisted = persistedByPath.get(canonicalWtPath) ?? null;

      let dirtyCount = 0;
      let stagedCount = 0;
      let unstagedCount = 0;
      let untrackedCount = 0;
      let aheadCount = 0;
      let behindCount = 0;
      let comparisonRef: string | null = null;

      const existsOnDisk = !entry.isBare && !entry.isPrunable && (await pathExists(canonicalWtPath));
      if (existsOnDisk) {
        const statusSummary = await this.getStatusSummary(canonicalWtPath);
        dirtyCount = statusSummary.dirtyCount;
        stagedCount = statusSummary.stagedCount;
        unstagedCount = statusSummary.unstagedCount;
        untrackedCount = statusSummary.untrackedCount;

        const divergence = await this.computeAheadBehind(
          canonicalWtPath,
          entry.branchName,
          persisted?.baseRef ?? registeredRepo?.defaultBranch ?? null,
        );
        aheadCount = divergence.aheadCount;
        behindCount = divergence.behindCount;
        comparisonRef = divergence.comparisonRef;

        if (persisted && persisted.status === 'active') {
          await this.repository.updateWorktreeStats(
            persisted.id,
            {
              headSha: entry.headSha,
              dirtyCount,
              aheadCount,
              behindCount,
            },
            tenantId,
          );
        }
      }

      items.push({
        worktreeId: persisted?.id ?? null,
        repoId: persisted?.repoId ?? registeredRepo?.id ?? null,
        worktreePath: canonicalWtPath,
        headSha: entry.headSha,
        branchName: entry.branchName,
        isDetached: entry.isDetached,
        isBare: entry.isBare,
        isMain: entry.isMain,
        isLocked: entry.isLocked,
        lockReason: entry.lockReason,
        isPrunable: entry.isPrunable,
        prunableReason: entry.prunableReason,
        dirtyCount,
        stagedCount,
        unstagedCount,
        untrackedCount,
        aheadCount,
        behindCount,
        comparisonRef,
      });
    }

    return items;
  }

  async removeWorktree(
    input: RemoveWorktreeInput,
  ): Promise<RemoveWorktreeResult> {
    const rawPath = assertSafePathInput(input.worktreePath, 'worktreePath');
    const resolvedInputPath = path.resolve(rawPath);
    const pathLockKey = buildPathLockKey(
      await resolveCanonicalLockPath(resolvedInputPath),
    );
    return serializeWorktreeMutation(pathLockKey, () =>
      this.removeWorktreeAtPath(input, resolvedInputPath),
    );
  }

  private async removeWorktreeAtPath(
    input: RemoveWorktreeInput,
    resolvedInputPath: string,
  ): Promise<RemoveWorktreeResult> {
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    let canonicalWtPath: string;
    const existsOnDisk = await pathExists(resolvedInputPath);
    if (existsOnDisk) {
      canonicalWtPath = await canonicalizeExistingDirectory(resolvedInputPath, {
        allowedBaseDirs: this.allowedBaseDirs,
        rejectSymlinkLeaf: this.rejectSymlinkLeaf,
      });
    } else {
      canonicalWtPath = resolvedInputPath;
    }

    const persistedWorktree = await this.repository.getWorktreeByPath(
      canonicalWtPath,
      tenantId,
    );

    const mainRepoPath = await this.resolveOwningMainRepoPath({
      explicitRepoPath: input.repoPath,
      worktreePath: canonicalWtPath,
      existsOnDisk,
      persistedWorktree,
      tenantId,
    });

    const persistedRepo = persistedWorktree?.branchName
      ? await this.repository.getRepoById(persistedWorktree.repoId, tenantId)
      : null;
    const precheckRefLockKey =
      persistedWorktree?.branchName && persistedRepo
        ? buildRefLockKey(persistedRepo.gitDir, persistedWorktree.branchName)
        : null;

    type AttemptOutcome =
      | { kind: 'done'; result: RemoveWorktreeResult }
      | { kind: 'retry'; refLockKey: string };

    const runRemovalAttempt = async (
      heldRefLockKey: string | null,
      allowRefRetry: boolean,
    ): Promise<AttemptOutcome> => {
      const listOutput = await this.execGitOrThrow(mainRepoPath, [
        'worktree',
        'list',
        '--porcelain',
      ]);
      const parsedEntries = parseWorktreeListPorcelain(listOutput.stdout);
      let matchedEntry: ParsedPorcelainWorktree | null = null;
      for (const entry of parsedEntries) {
        const entryCanonical = await safeRealpath(entry.worktreePath);
        if (entryCanonical === canonicalWtPath) {
          matchedEntry = { ...entry, worktreePath: entryCanonical };
          break;
        }
      }

      if (!matchedEntry) {
        throw new GitWorktreeError(
          'WORKTREE_NOT_FOUND',
          `Path "${canonicalWtPath}" is not a registered worktree of "${mainRepoPath}"`,
          { worktreePath: canonicalWtPath, repoPath: mainRepoPath },
        );
      }

      if (matchedEntry.isMain) {
        throw new ProtectedBranchError(
          matchedEntry.branchName ?? 'main',
          `Refusing to remove the primary repository worktree "${canonicalWtPath}"`,
        );
      }

      const branchToDelete =
        matchedEntry.branchName ?? persistedWorktree?.branchName ?? null;
      const desiredRefLockKey = branchToDelete
        ? buildRefLockKey(
            await this.resolveCanonicalGitDir(
              mainRepoPath,
              persistedWorktree,
              tenantId,
            ),
            branchToDelete,
          )
        : null;

      const finishRemoval = async (): Promise<RemoveWorktreeResult> => {
        let dirtyCountAtRemoval = 0;
        if (existsOnDisk) {
          const status = await this.getStatusSummary(canonicalWtPath);
          dirtyCountAtRemoval = status.dirtyCount;
          if (status.dirtyCount > 0 && input.force !== true) {
            throw new DirtyWorktreeError(canonicalWtPath, status.dirtyFiles);
          }
        }

        const removeArgs = ['worktree', 'remove'];
        if (input.force === true) {
          removeArgs.push('--force');
        }
        removeArgs.push(canonicalWtPath);
        await this.execGitOrThrow(mainRepoPath, removeArgs);

        // Record the completed removal even if optional branch cleanup fails.
        if (persistedWorktree) {
          await this.repository.markWorktreeStatus(
            persistedWorktree.id,
            'removed',
            tenantId,
          );
        }

        let branchDeleted = false;
        let deletedBranchName: string | null = null;
        if (input.deleteBranch === true && branchToDelete) {
          assertValidBranchName(branchToDelete, 'branchName');
          assertNotProtectedBranch(branchToDelete, this.protectedBranches);
          const deleteFlag = input.force === true ? '-D' : '-d';
          await this.execGitOrThrow(mainRepoPath, [
            'branch',
            deleteFlag,
            branchToDelete,
          ]);
          branchDeleted = true;
          deletedBranchName = branchToDelete;
        }

        return {
          worktreePath: canonicalWtPath,
          removed: true,
          branchDeleted,
          deletedBranchName,
          forced: input.force === true,
          dirtyCountAtRemoval,
        };
      };

      if (desiredRefLockKey !== null && desiredRefLockKey !== heldRefLockKey) {
        if (heldRefLockKey === null) {
          return {
            kind: 'done',
            result: await serializeWorktreeMutation(
              desiredRefLockKey,
              finishRemoval,
            ),
          };
        }
        if (allowRefRetry) {
          return { kind: 'retry', refLockKey: desiredRefLockKey };
        }
      }

      return { kind: 'done', result: await finishRemoval() };
    };

    const firstOutcome = precheckRefLockKey
      ? await serializeWorktreeMutation(precheckRefLockKey, () =>
          runRemovalAttempt(precheckRefLockKey, true),
        )
      : await runRemovalAttempt(null, false);

    if (firstOutcome.kind === 'done') {
      return firstOutcome.result;
    }

    const retryOutcome = await serializeWorktreeMutation(
      firstOutcome.refLockKey,
      () => runRemovalAttempt(firstOutcome.refLockKey, false),
    );
    return (retryOutcome as { kind: 'done'; result: RemoveWorktreeResult }).result;
  }

  async pruneWorktrees(
    repoPath: string,
    options: { tenantId?: string; expire?: string } = {},
  ): Promise<PruneWorktreesResult> {
    const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;
    const expire = assertSafePruneExpire(options.expire ?? 'now');
    const canonicalRepoPath = await canonicalizeExistingDirectory(repoPath, {
      allowedBaseDirs: this.allowedBaseDirs,
      rejectSymlinkLeaf: this.rejectSymlinkLeaf,
    });

    // Snapshot active records before pruning so concurrent creates cannot be misclassified.
    const registeredRepo = await this.repository.getRepoByPath(
      canonicalRepoPath,
      tenantId,
    );
    const activeTrackedBeforePrune = registeredRepo
      ? await this.repository.listWorktreesByRepo(registeredRepo.id, {
          tenantId,
          includeInactive: false,
        })
      : [];

    const pruneRes = await this.execGitOrThrow(canonicalRepoPath, [
      'worktree',
      'prune',
      '--verbose',
      '--expire',
      expire,
    ]);

    const combined = `${pruneRes.stdout}\n${pruneRes.stderr}`
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const remainingWorktrees = await this.listWorktrees(canonicalRepoPath, {
      tenantId,
    });
    const remainingPathSet = new Set(
      remainingWorktrees.map((item) => item.worktreePath),
    );

    for (const tracked of activeTrackedBeforePrune) {
      if (remainingPathSet.has(tracked.worktreePath)) {
        continue;
      }
      const pathLockKey = buildPathLockKey(
        await resolveCanonicalLockPath(tracked.worktreePath),
      );
      await serializeWorktreeMutation(pathLockKey, async () => {
        const latest = await this.repository.getWorktreeById(
          tracked.id,
          tenantId,
        );
        if (!latest || latest.status !== 'active') {
          return;
        }
        const liveGitPaths = await this.listPorcelainWorktreePaths(
          canonicalRepoPath,
        );
        const latestCanonicalPath = await safeRealpath(latest.worktreePath);
        if (liveGitPaths.has(latestCanonicalPath)) {
          return;
        }
        await this.repository.markWorktreeStatus(
          tracked.id,
          'pruned',
          tenantId,
        );
      });
    }

    return {
      repoPath: canonicalRepoPath,
      prunedCount: combined.length,
      prunedEntries: combined,
      remainingWorktrees,
    };
  }

  private async resolveCanonicalGitDir(
    mainRepoPath: string,
    persistedWorktree: WorktreeRecord | null,
    tenantId: string,
  ): Promise<string> {
    if (persistedWorktree) {
      const repo = await this.repository.getRepoById(
        persistedWorktree.repoId,
        tenantId,
      );
      if (repo) {
        return repo.gitDir;
      }
    }

    const repoByPath = await this.repository.getRepoByPath(
      mainRepoPath,
      tenantId,
    );
    if (repoByPath) {
      return repoByPath.gitDir;
    }

    const commonDirRes = await this.execGitOrThrow(mainRepoPath, [
      'rev-parse',
      '--git-common-dir',
    ]);
    return safeRealpath(
      path.resolve(mainRepoPath, commonDirRes.stdout.trim()),
    );
  }

  private async listPorcelainWorktreePaths(
    canonicalRepoPath: string,
  ): Promise<Set<string>> {
    const listOutput = await this.execGitOrThrow(canonicalRepoPath, [
      'worktree',
      'list',
      '--porcelain',
    ]);
    const parsedEntries = parseWorktreeListPorcelain(listOutput.stdout);
    const livePaths = new Set<string>();
    for (const entry of parsedEntries) {
      livePaths.add(await safeRealpath(entry.worktreePath));
    }
    return livePaths;
  }

  private async resolveOwningMainRepoPath(params: {
    explicitRepoPath?: string;
    worktreePath: string;
    existsOnDisk: boolean;
    persistedWorktree: WorktreeRecord | null;
    tenantId: string;
  }): Promise<string> {
    if (params.explicitRepoPath) {
      return canonicalizeExistingDirectory(params.explicitRepoPath, {
        allowedBaseDirs: this.allowedBaseDirs,
        rejectSymlinkLeaf: this.rejectSymlinkLeaf,
      });
    }

    if (params.persistedWorktree) {
      const repo = await this.repository.getRepoById(
        params.persistedWorktree.repoId,
        params.tenantId,
      );
      if (repo) {
        return repo.rootPath;
      }
    }

    if (params.existsOnDisk) {
      const listRes = await this.execGitOrThrow(params.worktreePath, [
        'worktree',
        'list',
        '--porcelain',
      ]);
      const entries = parseWorktreeListPorcelain(listRes.stdout);
      const mainEntry = entries[0];
      if (mainEntry) {
        return safeRealpath(mainEntry.worktreePath);
      }
    }

    throw new GitWorktreeError(
      'REPOSITORY_NOT_FOUND',
      `Could not determine owning repository for worktree "${params.worktreePath}"; pass repoPath explicitly`,
      { worktreePath: params.worktreePath },
    );
  }

  private async localBranchExists(
    repoRoot: string,
    branchName: string,
  ): Promise<boolean> {
    const res = await this.runner.run(
      'git',
      [
        '-C',
        repoRoot,
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${branchName}`,
      ],
      { cwd: repoRoot },
    );
    return res.exitCode === 0;
  }

  private async assertRefResolvesToCommit(
    repoRoot: string,
    refName: string,
  ): Promise<void> {
    const res = await this.runner.run(
      'git',
      ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `${refName}^{commit}`],
      { cwd: repoRoot },
    );
    if (res.exitCode !== 0) {
      throw new GitCommandError(
        `Base ref "${refName}" does not resolve to a valid commit in "${repoRoot}"`,
        {
          args: ['rev-parse', '--verify', '--quiet', `${refName}^{commit}`],
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          cwd: repoRoot,
        },
      );
    }
  }

  private async getHeadSha(worktreePath: string): Promise<string | null> {
    const res = await this.runner.run(
      'git',
      ['-C', worktreePath, 'rev-parse', 'HEAD'],
      { cwd: worktreePath },
    );
    return res.exitCode === 0 ? res.stdout.trim() : null;
  }

  private async getStatusSummary(worktreePath: string): Promise<GitStatusSummary> {
    const res = await this.execGitOrThrow(worktreePath, [
      'status',
      '--porcelain=v1',
      '-uall',
    ]);
    return parseGitStatusPorcelain(res.stdout);
  }

  private async computeAheadBehind(
    worktreePath: string,
    branchName: string | null,
    fallbackBaseRef: string | null,
  ): Promise<{
    aheadCount: number;
    behindCount: number;
    comparisonRef: string | null;
  }> {
    // 1. Prefer configured upstream tracking branch
    const upstreamRes = await this.runner.run(
      'git',
      [
        '-C',
        worktreePath,
        'rev-parse',
        '--abbrev-ref',
        '--symbolic-full-name',
        '@{upstream}',
      ],
      { cwd: worktreePath },
    );

    const candidateRefs: string[] = [];
    if (upstreamRes.exitCode === 0 && upstreamRes.stdout.trim().length > 0) {
      candidateRefs.push(upstreamRes.stdout.trim());
    }
    if (fallbackBaseRef && fallbackBaseRef !== branchName) {
      candidateRefs.push(fallbackBaseRef);
      if (!fallbackBaseRef.startsWith('origin/')) {
        candidateRefs.push(`origin/${fallbackBaseRef}`);
      }
    }

    for (const ref of candidateRefs) {
      const countRes = await this.runner.run(
        'git',
        [
          '-C',
          worktreePath,
          'rev-list',
          '--left-right',
          '--count',
          `${ref}...HEAD`,
        ],
        { cwd: worktreePath },
      );
      if (countRes.exitCode === 0) {
        const parts = countRes.stdout.trim().split(/\s+/);
        const behind = Number.parseInt(parts[0] ?? '0', 10);
        const ahead = Number.parseInt(parts[1] ?? '0', 10);
        if (Number.isFinite(behind) && Number.isFinite(ahead)) {
          return {
            aheadCount: Math.max(0, ahead),
            behindCount: Math.max(0, behind),
            comparisonRef: ref,
          };
        }
      }
    }

    return { aheadCount: 0, behindCount: 0, comparisonRef: null };
  }

  private async execGitOrThrow(
    cwd: string,
    args: readonly string[],
  ): Promise<{ stdout: string; stderr: string }> {
    const fullArgs = ['-c', 'core.quotepath=false', '-C', cwd, ...args];
    const res = await this.runner.run('git', fullArgs, { cwd });
    if (res.exitCode !== 0) {
      throw new GitCommandError(
        `Git command failed (git ${args.join(' ')}): ${res.stderr.trim() || res.stdout.trim()}`,
        {
          args: fullArgs,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          cwd,
        },
      );
    }
    return { stdout: res.stdout, stderr: res.stderr };
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function safeRealpath(targetPath: string): Promise<string> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}
