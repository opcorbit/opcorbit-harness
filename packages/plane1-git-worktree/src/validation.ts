import fs from 'node:fs/promises';
import path from 'node:path';
import {
  GitWorktreeError,
  ProtectedBranchError,
  SecurityViolationError,
} from './errors';
import { DEFAULT_PROTECTED_BRANCHES } from './types';

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const SHELL_META_REGEX = /[;&|`$()<>\\'"!*?[\]{}~^:]/;
const SAFE_GIT_REF_REGEX = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const SAFE_SLUG_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const SAFE_REPO_SLUG_REGEX = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_PR_URL_REGEX = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/;
const SAFE_PRUNE_EXPIRE_REGEX = /^(now|\d+\.(seconds|minutes|hours|days|weeks|months|years)\.ago)$/;

/**
 * Normalize a branch name by stripping refs/heads/ or remotes/origin/ prefixes
 * when checking protected-branch policies.
 */
export function normalizeBranchShortName(branchName: string): string {
  return branchName
    .trim()
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/remotes\/[^/]+\//, '')
    .replace(/^origin\//, '');
}

/**
 * Strictly validate a Git branch name against injection, traversal, leading-dash
 * option smuggling, and git-check-ref-format rules.
 */
export function assertValidBranchName(
  branchName: string,
  fieldName = 'branchName',
): string {
  if (typeof branchName !== 'string' || branchName.length === 0) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} must be a non-empty string`,
      { fieldName },
    );
  }
  if (branchName.trim() !== branchName) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} must not contain leading or trailing whitespace`,
      { fieldName, value: branchName },
    );
  }
  if (CONTROL_CHAR_REGEX.test(branchName) || /\s/.test(branchName)) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} contains disallowed whitespace or control characters`,
      { fieldName, value: branchName },
    );
  }
  if (branchName.startsWith('-')) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} must not start with '-' (option injection blocked)`,
      { fieldName, value: branchName },
    );
  }
  if (SHELL_META_REGEX.test(branchName)) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} contains forbidden shell metacharacters`,
      { fieldName, value: branchName },
    );
  }
  if (
    branchName.includes('..') ||
    branchName.includes('//') ||
    branchName.includes('/.') ||
    branchName.includes('./') ||
    branchName.includes('@{') ||
    branchName.startsWith('/') ||
    branchName.endsWith('/') ||
    branchName.startsWith('.') ||
    branchName.endsWith('.') ||
    branchName.endsWith('.lock') ||
    branchName === '@' ||
    branchName === 'HEAD'
  ) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} violates Git ref format or traversal rules`,
      { fieldName, value: branchName },
    );
  }
  if (!SAFE_GIT_REF_REGEX.test(branchName)) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} contains unsupported characters`,
      { fieldName, value: branchName },
    );
  }
  return branchName;
}

/**
 * Validate a read-only Git base ref (branch, remote-tracking branch, tag, or SHA).
 * Permits HEAD/main/origin/main while strictly rejecting injection and traversal.
 */
export function assertValidGitRef(refName: string, fieldName = 'baseRef'): string {
  if (typeof refName !== 'string' || refName.length === 0) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} must be a non-empty string`,
      { fieldName },
    );
  }
  if (refName.trim() !== refName) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} must not contain leading or trailing whitespace`,
      { fieldName, value: refName },
    );
  }
  if (CONTROL_CHAR_REGEX.test(refName) || /\s/.test(refName)) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} contains disallowed whitespace or control characters`,
      { fieldName, value: refName },
    );
  }
  if (refName.startsWith('-')) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} must not start with '-' (option injection blocked)`,
      { fieldName, value: refName },
    );
  }
  if (SHELL_META_REGEX.test(refName)) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} contains forbidden shell metacharacters`,
      { fieldName, value: refName },
    );
  }
  if (
    refName.includes('..') ||
    refName.includes('//') ||
    refName.includes('/.') ||
    refName.includes('./') ||
    refName.includes('@{') ||
    refName.startsWith('/') ||
    refName.endsWith('/') ||
    refName.startsWith('.') ||
    refName.endsWith('.') ||
    refName.endsWith('.lock') ||
    refName === '@'
  ) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} violates Git ref format or traversal rules`,
      { fieldName, value: refName },
    );
  }
  if (!SAFE_GIT_REF_REGEX.test(refName)) {
    throw new SecurityViolationError(
      'INVALID_GIT_REF',
      `${fieldName} contains unsupported characters`,
      { fieldName, value: refName },
    );
  }
  return refName;
}

export function assertNotProtectedBranch(
  branchName: string,
  protectedBranches: readonly string[] = DEFAULT_PROTECTED_BRANCHES,
): void {
  const shortName = normalizeBranchShortName(branchName).toLowerCase();
  const normalizedProtected = new Set(
    protectedBranches.map((item) => normalizeBranchShortName(item).toLowerCase()),
  );
  if (normalizedProtected.has(shortName)) {
    throw new ProtectedBranchError(branchName);
  }
}

export function assertSafeWorktreeDirectoryName(name: string): string {
  if (typeof name !== 'string' || name.length === 0) {
    throw new SecurityViolationError(
      'PATH_TRAVERSAL',
      'Worktree directory name must be non-empty',
    );
  }
  if (
    CONTROL_CHAR_REGEX.test(name) ||
    SHELL_META_REGEX.test(name) ||
    name.includes('..') ||
    name.includes('/') ||
    name.includes('\\') ||
    name.startsWith('-') ||
    name.startsWith('.')
  ) {
    throw new SecurityViolationError(
      'PATH_TRAVERSAL',
      `Worktree directory name "${name}" contains forbidden path or shell characters`,
      { name },
    );
  }
  if (!SAFE_SLUG_REGEX.test(name)) {
    throw new SecurityViolationError(
      'PATH_TRAVERSAL',
      `Worktree directory name "${name}" does not match allowed slug pattern`,
      { name },
    );
  }
  return name;
}

export function deriveWorktreeDirectoryName(
  branchName: string,
  explicitName?: string,
): string {
  if (explicitName !== undefined) {
    return assertSafeWorktreeDirectoryName(explicitName);
  }
  const validatedBranch = assertValidBranchName(branchName);
  const slug = validatedBranch.replace(/\//g, '-');
  return assertSafeWorktreeDirectoryName(slug);
}

export function assertSafeRelativeFilePath(filePath: string): string {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new GitWorktreeError('INVALID_INPUT', 'filePath must be a non-empty string');
  }
  if (CONTROL_CHAR_REGEX.test(filePath) || filePath.includes('\\')) {
    throw new SecurityViolationError(
      'PATH_TRAVERSAL',
      `filePath "${filePath}" contains forbidden control characters or backslashes`,
      { filePath },
    );
  }
  if (path.posix.isAbsolute(filePath) || filePath.startsWith('/')) {
    throw new SecurityViolationError(
      'PATH_TRAVERSAL',
      `filePath "${filePath}" must be relative to the worktree root`,
      { filePath },
    );
  }
  const normalized = path.posix.normalize(filePath);
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    throw new SecurityViolationError(
      'PATH_TRAVERSAL',
      `filePath "${filePath}" attempts directory traversal outside the worktree`,
      { filePath },
    );
  }
  return normalized;
}

export function assertSafePathInput(inputPath: string, fieldName = 'path'): string {
  if (typeof inputPath !== 'string' || inputPath.trim().length === 0) {
    throw new GitWorktreeError('INVALID_INPUT', `${fieldName} must be a non-empty path`);
  }
  if (CONTROL_CHAR_REGEX.test(inputPath)) {
    throw new SecurityViolationError(
      'SECURITY_VIOLATION',
      `${fieldName} contains disallowed control characters`,
      { fieldName },
    );
  }
  return inputPath;
}

/**
 * Returns true if `candidate` is strictly equal to or inside `parent`.
 * Both paths should already be canonicalized via `fs.realpath`.
 */
export function isPathInside(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isStrictlyInside(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export interface CanonicalPathOptions {
  allowedBaseDirs?: readonly string[];
  rejectSymlinkLeaf?: boolean;
  mustExist?: boolean;
}

/**
 * Canonicalize an existing directory path and reject escaping symlinks.
 */
export async function canonicalizeExistingDirectory(
  inputPath: string,
  options: CanonicalPathOptions = {},
): Promise<string> {
  const raw = assertSafePathInput(inputPath, 'directoryPath');
  const resolved = path.resolve(raw);

  let lstatEntry: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lstatEntry = await fs.lstat(resolved);
  } catch (err) {
    throw new GitWorktreeError(
      'INVALID_INPUT',
      `Directory does not exist or is not accessible: "${resolved}"`,
      { path: resolved },
      { cause: err },
    );
  }

  const rejectSymlinkLeaf = options.rejectSymlinkLeaf ?? true;
  if (rejectSymlinkLeaf && lstatEntry.isSymbolicLink()) {
    throw new SecurityViolationError(
      'SYMLINK_ESCAPE',
      `Path "${resolved}" is a symbolic link and is rejected for repository/worktree isolation`,
      { path: resolved },
    );
  }

  const realTarget = await fs.realpath(resolved);
  const realStat = await fs.stat(realTarget);
  if (!realStat.isDirectory()) {
    throw new GitWorktreeError(
      'INVALID_INPUT',
      `Path "${realTarget}" is not a directory`,
      { path: realTarget },
    );
  }

  if (options.allowedBaseDirs && options.allowedBaseDirs.length > 0) {
    await assertWithinAllowedBases(realTarget, options.allowedBaseDirs);
  }

  return realTarget;
}

/**
 * Canonicalize a worktree parent root directory, creating it if requested while
 * checking every existing ancestor against symlink escapes and allowedBaseDirs.
 */
export async function canonicalizeOrCreateWorktreeRoot(
  inputPath: string,
  options: {
    allowedBaseDirs?: readonly string[];
    rejectSymlinkLeaf?: boolean;
  } = {},
): Promise<string> {
  const raw = assertSafePathInput(inputPath, 'worktreeRoot');
  if (raw.split(/[\\/]/).includes('..')) {
    throw new SecurityViolationError(
      'PATH_TRAVERSAL',
      `worktreeRoot "${raw}" must not contain '..' traversal segments`,
      { worktreeRoot: raw },
    );
  }

  const resolved = path.resolve(raw);
  const rejectSymlinkLeaf = options.rejectSymlinkLeaf ?? true;

  try {
    const lstatEntry = await fs.lstat(resolved);
    if (rejectSymlinkLeaf && lstatEntry.isSymbolicLink()) {
      throw new SecurityViolationError(
        'SYMLINK_ESCAPE',
        `worktreeRoot "${resolved}" is a symbolic link and cannot be used`,
        { worktreeRoot: resolved },
      );
    }
    const realRoot = await fs.realpath(resolved);
    const statEntry = await fs.stat(realRoot);
    if (!statEntry.isDirectory()) {
      throw new GitWorktreeError(
        'INVALID_INPUT',
        `worktreeRoot "${realRoot}" exists and is not a directory`,
        { worktreeRoot: realRoot },
      );
    }
    if (options.allowedBaseDirs && options.allowedBaseDirs.length > 0) {
      await assertWithinAllowedBases(realRoot, options.allowedBaseDirs);
    }
    return realRoot;
  } catch (err) {
    if (err instanceof GitWorktreeError) {
      throw err;
    }
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code !== 'ENOENT') {
      throw new GitWorktreeError(
        'INVALID_INPUT',
        `Unable to access worktreeRoot "${resolved}"`,
        { worktreeRoot: resolved },
        { cause: err },
      );
    }
  }

  // Locate nearest existing ancestor to validate before creating directory tree.
  let ancestor = path.dirname(resolved);
  const missingSegments: string[] = [path.basename(resolved)];
  while (true) {
    try {
      const ancestorLstat = await fs.lstat(ancestor);
      if (rejectSymlinkLeaf && ancestorLstat.isSymbolicLink()) {
        throw new SecurityViolationError(
          'SYMLINK_ESCAPE',
          `Ancestor "${ancestor}" of worktreeRoot is a symbolic link`,
          { ancestor, worktreeRoot: resolved },
        );
      }
      const realAncestor = await fs.realpath(ancestor);
      const projectedReal = path.resolve(realAncestor, ...missingSegments.reverse());
      if (options.allowedBaseDirs && options.allowedBaseDirs.length > 0) {
        await assertWithinAllowedBases(projectedReal, options.allowedBaseDirs);
      }
      await fs.mkdir(projectedReal, { recursive: true });
      return await fs.realpath(projectedReal);
    } catch (err) {
      if (err instanceof GitWorktreeError) {
        throw err;
      }
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code !== 'ENOENT') {
        throw new GitWorktreeError(
          'INVALID_INPUT',
          `Failed inspecting ancestor "${ancestor}" for worktreeRoot`,
          { ancestor },
          { cause: err },
        );
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        throw new GitWorktreeError(
          'INVALID_INPUT',
          `Could not resolve existing ancestor for worktreeRoot "${resolved}"`,
          { worktreeRoot: resolved },
        );
      }
      missingSegments.push(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

export async function assertWithinAllowedBases(
  canonicalPath: string,
  allowedBaseDirs: readonly string[],
): Promise<void> {
  const realBases: string[] = [];
  for (const base of allowedBaseDirs) {
    try {
      realBases.push(await fs.realpath(path.resolve(base)));
    } catch {
      // Skip non-existent configured roots
    }
  }

  const permitted = realBases.some((base) => isPathInside(canonicalPath, base));
  if (!permitted) {
    throw new SecurityViolationError(
      'SYMLINK_ESCAPE',
      `Resolved path "${canonicalPath}" escapes allowed workspace roots`,
      { canonicalPath, allowedBaseDirs: realBases },
    );
  }
}

export function assertSafeRepoSlug(repoSlug: string): string {
  if (!SAFE_REPO_SLUG_REGEX.test(repoSlug)) {
    throw new SecurityViolationError(
      'SECURITY_VIOLATION',
      `Invalid GitHub repository slug "${repoSlug}"; expected "owner/repo"`,
      { repoSlug },
    );
  }
  return repoSlug;
}

export function assertSafePrRef(prRef: number | string): string {
  if (typeof prRef === 'number') {
    if (!Number.isInteger(prRef) || prRef <= 0) {
      throw new GitWorktreeError('INVALID_INPUT', `PR number must be a positive integer`);
    }
    return String(prRef);
  }
  if (typeof prRef !== 'string' || prRef.trim().length === 0) {
    throw new GitWorktreeError('INVALID_INPUT', 'PR reference must be non-empty');
  }
  if (/^\d+$/.test(prRef)) {
    const parsed = Number.parseInt(prRef, 10);
    if (parsed <= 0) {
      throw new GitWorktreeError('INVALID_INPUT', 'PR number must be positive');
    }
    return prRef;
  }
  if (SAFE_PR_URL_REGEX.test(prRef)) {
    return prRef;
  }
  return assertValidGitRef(prRef, 'prRef');
}

export function assertSafeCliToken(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GitWorktreeError('INVALID_INPUT', `${fieldName} must be non-empty`);
  }
  if (CONTROL_CHAR_REGEX.test(value) || value.startsWith('-')) {
    throw new SecurityViolationError(
      'SECURITY_VIOLATION',
      `${fieldName} contains disallowed characters or leading dash`,
      { fieldName, value },
    );
  }
  return value.trim();
}

export function assertSafePruneExpire(expire: string): string {
  if (!SAFE_PRUNE_EXPIRE_REGEX.test(expire)) {
    throw new SecurityViolationError(
      'SECURITY_VIOLATION',
      `Invalid git worktree prune expire value "${expire}"`,
      { expire },
    );
  }
  return expire;
}
