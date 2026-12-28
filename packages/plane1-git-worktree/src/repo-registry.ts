import fs from 'node:fs/promises';
import path from 'node:path';
import {
  GitWorktreeError,
  InvalidRepositoryError,
  SecurityViolationError,
} from './errors';
import { defaultProcessRunner, type ProcessRunner } from './process';
import type { GitWorktreeRepository } from './repository';
import {
  DEFAULT_TENANT_ID,
  type RegisterRepoInput,
  type RepoRecord,
} from './types';
import {
  canonicalizeExistingDirectory,
  canonicalizeOrCreateWorktreeRoot,
  isPathInside,
} from './validation';

export interface RepoRegistryOptions {
  repository: GitWorktreeRepository;
  runner?: ProcessRunner;
  allowedBaseDirs?: readonly string[];
  rejectSymlinkLeaf?: boolean;
}

/**
 * Multi-repository registry with strict canonicalization, symlink-escape
 * blocking, and genuine `.git` verification.
 */
export class RepoRegistry {
  private readonly repository: GitWorktreeRepository;
  private readonly runner: ProcessRunner;
  private readonly allowedBaseDirs?: readonly string[];
  private readonly rejectSymlinkLeaf: boolean;

  constructor(options: RepoRegistryOptions) {
    this.repository = options.repository;
    this.runner = options.runner ?? defaultProcessRunner;
    this.allowedBaseDirs = options.allowedBaseDirs;
    this.rejectSymlinkLeaf = options.rejectSymlinkLeaf ?? true;
  }

  async registerRepo(input: RegisterRepoInput): Promise<RepoRecord> {
    let canonicalRoot: string;
    try {
      canonicalRoot = await canonicalizeExistingDirectory(input.rootPath, {
        allowedBaseDirs: this.allowedBaseDirs,
        rejectSymlinkLeaf: this.rejectSymlinkLeaf,
      });
    } catch (err) {
      if (err instanceof SecurityViolationError) {
        throw err;
      }
      throw new InvalidRepositoryError(
        input.rootPath,
        err instanceof Error
          ? err.message
          : `Repository root "${input.rootPath}" is invalid`,
      );
    }

    const dotGitPath = path.join(canonicalRoot, '.git');
    let dotGitStat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      dotGitStat = await fs.lstat(dotGitPath);
    } catch {
      throw new InvalidRepositoryError(
        canonicalRoot,
        `Path "${canonicalRoot}" is not a Git repository (missing .git entry)`,
      );
    }

    if (dotGitStat.isSymbolicLink()) {
      throw new SecurityViolationError(
        'SYMLINK_ESCAPE',
        `Repository .git entry at "${dotGitPath}" is a symbolic link and is rejected`,
        { dotGitPath },
      );
    }

    if (!dotGitStat.isDirectory()) {
      throw new InvalidRepositoryError(
        canonicalRoot,
        `Path "${canonicalRoot}" does not contain a primary .git directory (child worktrees or submodules cannot be registered as primary repositories)`,
      );
    }

    const insideRes = await this.runner.run(
      'git',
      ['-C', canonicalRoot, 'rev-parse', '--is-inside-work-tree'],
      { cwd: canonicalRoot },
    );
    if (insideRes.exitCode !== 0 || insideRes.stdout.trim() !== 'true') {
      throw new InvalidRepositoryError(
        canonicalRoot,
        `Git rejected "${canonicalRoot}" as a valid working tree: ${insideRes.stderr.trim()}`,
      );
    }

    const topLevelRes = await this.runner.run(
      'git',
      ['-C', canonicalRoot, 'rev-parse', '--show-toplevel'],
      { cwd: canonicalRoot },
    );
    if (topLevelRes.exitCode !== 0 || topLevelRes.stdout.trim().length === 0) {
      throw new InvalidRepositoryError(
        canonicalRoot,
        `Failed to resolve git top-level directory for "${canonicalRoot}"`,
      );
    }
    const realTopLevel = await fs.realpath(topLevelRes.stdout.trim());
    if (realTopLevel !== canonicalRoot) {
      throw new InvalidRepositoryError(
        canonicalRoot,
        `Path "${canonicalRoot}" is a subdirectory of Git repository "${realTopLevel}", not its root`,
        { actualTopLevel: realTopLevel },
      );
    }

    const gitDirRes = await this.runner.run(
      'git',
      ['-C', canonicalRoot, 'rev-parse', '--absolute-git-dir'],
      { cwd: canonicalRoot },
    );
    if (gitDirRes.exitCode !== 0 || gitDirRes.stdout.trim().length === 0) {
      throw new InvalidRepositoryError(
        canonicalRoot,
        `Failed to resolve .git directory for "${canonicalRoot}"`,
      );
    }
    const canonicalGitDir = await fs.realpath(gitDirRes.stdout.trim());
    if (!isPathInside(canonicalGitDir, canonicalRoot)) {
      throw new SecurityViolationError(
        'SYMLINK_ESCAPE',
        `Resolved .git directory "${canonicalGitDir}" lies outside repository root "${canonicalRoot}"`,
        { canonicalGitDir, canonicalRoot },
      );
    }

    let canonicalWorktreeBaseDir: string | null = null;
    if (input.worktreeBaseDir !== undefined) {
      canonicalWorktreeBaseDir = await canonicalizeOrCreateWorktreeRoot(
        input.worktreeBaseDir,
        {
          allowedBaseDirs: this.allowedBaseDirs,
          rejectSymlinkLeaf: this.rejectSymlinkLeaf,
        },
      );
      if (isPathInside(canonicalWorktreeBaseDir, canonicalRoot)) {
        throw new SecurityViolationError(
          'PATH_TRAVERSAL',
          `worktreeBaseDir "${canonicalWorktreeBaseDir}" must be isolated outside repository root "${canonicalRoot}"`,
          { worktreeBaseDir: canonicalWorktreeBaseDir, rootPath: canonicalRoot },
        );
      }
    }

    const defaultBranch = await this.detectDefaultBranch(canonicalRoot);
    const remoteUrl = await this.detectOriginRemoteUrl(canonicalRoot);
    const name =
      input.name !== undefined && input.name.trim().length > 0
        ? input.name.trim()
        : path.basename(canonicalRoot);

    return this.repository.upsertRepo({
      id: input.id,
      tenantId: input.tenantId ?? DEFAULT_TENANT_ID,
      name,
      rootPath: canonicalRoot,
      gitDir: canonicalGitDir,
      defaultBranch,
      remoteUrl,
      worktreeBaseDir: canonicalWorktreeBaseDir,
      metadata: input.metadata,
    });
  }

  async getRepo(
    repoId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<RepoRecord> {
    const repo = await this.repository.getRepoById(repoId, tenantId);
    if (!repo) {
      throw new GitWorktreeError(
        'REPOSITORY_NOT_FOUND',
        `Repository "${repoId}" is not registered`,
        { repoId, tenantId },
      );
    }
    return repo;
  }

  async getRepoByPath(
    rootPath: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<RepoRecord | null> {
    const canonical = await canonicalizeExistingDirectory(rootPath, {
      allowedBaseDirs: this.allowedBaseDirs,
      rejectSymlinkLeaf: this.rejectSymlinkLeaf,
    });
    return this.repository.getRepoByPath(canonical, tenantId);
  }

  async listRepos(tenantId: string = DEFAULT_TENANT_ID): Promise<RepoRecord[]> {
    return this.repository.listRepos(tenantId);
  }

  async unregisterRepo(
    repoId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): Promise<boolean> {
    return this.repository.deleteRepo(repoId, tenantId);
  }

  private async detectDefaultBranch(repoRoot: string): Promise<string> {
    const remoteHead = await this.runner.run(
      'git',
      ['-C', repoRoot, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
      { cwd: repoRoot },
    );
    if (remoteHead.exitCode === 0 && remoteHead.stdout.trim().length > 0) {
      return remoteHead.stdout.trim().replace(/^origin\//, '');
    }

    const currentHead = await this.runner.run(
      'git',
      ['-C', repoRoot, 'symbolic-ref', '--short', 'HEAD'],
      { cwd: repoRoot },
    );
    if (currentHead.exitCode === 0 && currentHead.stdout.trim().length > 0) {
      return currentHead.stdout.trim();
    }

    return 'main';
  }

  private async detectOriginRemoteUrl(repoRoot: string): Promise<string | null> {
    const remoteRes = await this.runner.run(
      'git',
      ['-C', repoRoot, 'remote', 'get-url', 'origin'],
      { cwd: repoRoot },
    );
    if (remoteRes.exitCode === 0 && remoteRes.stdout.trim().length > 0) {
      return remoteRes.stdout.trim();
    }
    return null;
  }
}
