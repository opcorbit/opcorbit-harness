export type Plane1ErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_REPOSITORY'
  | 'REPOSITORY_NOT_FOUND'
  | 'WORKTREE_NOT_FOUND'
  | 'WORKTREE_ALREADY_EXISTS'
  | 'DIRTY_WORKTREE'
  | 'PROTECTED_BRANCH'
  | 'SECURITY_VIOLATION'
  | 'SYMLINK_ESCAPE'
  | 'PATH_TRAVERSAL'
  | 'INVALID_GIT_REF'
  | 'GIT_COMMAND_FAILED'
  | 'DIFF_REVIEW_ERROR'
  | 'COMMENT_NOT_FOUND'
  | 'INVALID_COMMENT_STATE'
  | 'GH_NOT_AUTHENTICATED'
  | 'GH_NOT_INSTALLED'
  | 'GH_COMMAND_FAILED'
  | 'AUTO_MERGE_FORBIDDEN';

export class GitWorktreeError extends Error {
  readonly code: Plane1ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: Plane1ErrorCode,
    message: string,
    details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export class SecurityViolationError extends GitWorktreeError {
  constructor(
    code: Extract<
      Plane1ErrorCode,
      'SECURITY_VIOLATION' | 'SYMLINK_ESCAPE' | 'PATH_TRAVERSAL' | 'INVALID_GIT_REF'
    >,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(code, message, details);
  }
}

export class ProtectedBranchError extends GitWorktreeError {
  readonly branchName: string;

  constructor(branchName: string, message?: string) {
    super(
      'PROTECTED_BRANCH',
      message ??
        `Protected branch "${branchName}" cannot be used as a writable worktree or PR head branch`,
      { branchName },
    );
    this.branchName = branchName;
  }
}

export class InvalidRepositoryError extends GitWorktreeError {
  readonly repoPath: string;

  constructor(repoPath: string, message: string, details?: Record<string, unknown>) {
    super('INVALID_REPOSITORY', message, { repoPath, ...details });
    this.repoPath = repoPath;
  }
}

export class DirtyWorktreeError extends GitWorktreeError {
  readonly worktreePath: string;
  readonly dirtyCount: number;
  readonly dirtyFiles: readonly string[];

  constructor(worktreePath: string, dirtyFiles: readonly string[]) {
    super(
      'DIRTY_WORKTREE',
      `Refusing to remove worktree "${worktreePath}" with ${dirtyFiles.length} uncommitted change(s); commit/discard changes or pass force: true`,
      { worktreePath, dirtyCount: dirtyFiles.length, dirtyFiles },
    );
    this.worktreePath = worktreePath;
    this.dirtyCount = dirtyFiles.length;
    this.dirtyFiles = dirtyFiles;
  }
}

export class GitCommandError extends GitWorktreeError {
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(
    message: string,
    info: {
      args: readonly string[];
      exitCode: number | null;
      stdout: string;
      stderr: string;
      cwd?: string;
    },
    options?: ErrorOptions,
  ) {
    super(
      'GIT_COMMAND_FAILED',
      message,
      {
        args: info.args,
        exitCode: info.exitCode,
        cwd: info.cwd,
        stderr: info.stderr,
      },
      options,
    );
    this.args = info.args;
    this.exitCode = info.exitCode;
    this.stdout = info.stdout;
    this.stderr = info.stderr;
  }
}

export class DiffReviewError extends GitWorktreeError {
  constructor(
    code: Extract<
      Plane1ErrorCode,
      'DIFF_REVIEW_ERROR' | 'COMMENT_NOT_FOUND' | 'INVALID_COMMENT_STATE'
    >,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(code, message, details);
  }
}

export class GhCliError extends GitWorktreeError {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly guidance?: string;

  constructor(
    code: Extract<
      Plane1ErrorCode,
      'GH_COMMAND_FAILED' | 'GH_NOT_AUTHENTICATED' | 'GH_NOT_INSTALLED'
    >,
    message: string,
    info: {
      exitCode: number | null;
      stdout: string;
      stderr: string;
      guidance?: string;
    },
    options?: ErrorOptions,
  ) {
    super(
      code,
      message,
      {
        exitCode: info.exitCode,
        stderr: info.stderr,
        ...(info.guidance ? { guidance: info.guidance } : {}),
      },
      options,
    );
    this.exitCode = info.exitCode;
    this.stdout = info.stdout;
    this.stderr = info.stderr;
    if (info.guidance !== undefined) {
      this.guidance = info.guidance;
    }
  }
}

export class GhNotAuthenticatedError extends GhCliError {
  override readonly guidance: string;

  constructor(info: { exitCode: number | null; stdout: string; stderr: string }) {
    const guidance =
      'GitHub CLI (`gh`) is not authenticated. Run `gh auth login` interactively in a terminal or export a valid `GH_TOKEN` environment variable, then verify with `gh auth status`.';
    super(
      'GH_NOT_AUTHENTICATED',
      'GitHub CLI authentication is required before running PR operations.',
      { ...info, guidance },
    );
    this.guidance = guidance;
  }
}

export class AutoMergeForbiddenError extends GitWorktreeError {
  constructor(message?: string, details?: Record<string, unknown>) {
    super(
      'AUTO_MERGE_FORBIDDEN',
      message ??
        'Automated PR merge is forbidden by safety policy. Merging requires explicit manual-merge enablement and a verified human confirmation token.',
      details,
    );
  }
}
