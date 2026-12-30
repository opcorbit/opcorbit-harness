import { lstat, readFile, realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { SafeExecFileRunner } from '../../../plane1-git-worktree/src/process';
import type { ProcessExecOptions, ProcessExecResult } from '../../../plane1-git-worktree/src/process';
import { sha256 } from '../approval-receipt';
import type { GuardViolationCode } from '../client-types';
import { isRedTierPath, isStage01ForbiddenPath, normalizeRepoPath } from '../m2-planner';

export { STAGE01_FORBIDDEN_PATHS } from '../m2-planner';

const gitRunner = new SafeExecFileRunner();
const lockfilePattern = /(?:^|\/)(?:pnpm-lock\.(?:yaml|yml)|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|deno\.lock|Cargo\.lock|Pipfile\.lock|poetry\.lock|uv\.lock|pdm\.lock|composer\.lock|Gemfile\.lock|mix\.lock|flake\.lock|packages\.lock\.json|gradle\.lockfile|Podfile\.lock|Package\.resolved|go\.sum|[^/]+\.lock)$/i;

export function gitResult(cwd: string, args: readonly string[], options?: ProcessExecOptions): Promise<ProcessExecResult> {
  return gitRunner.run('git', ['-c', `core.hooksPath=${devNull}`, ...args], { ...options, cwd });
}

export async function git(cwd: string, args: readonly string[], options?: ProcessExecOptions): Promise<string> {
  const result = await gitResult(cwd, args, options);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args[0]} failed (${result.exitCode ?? result.errorCode}): ${result.stderr.trim()}`);
  }
  return result.stdout;
}

export async function gitCommonDir(cwd: string): Promise<string> {
  return realpath((await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
}

export function gitPaths(raw: string): string[] {
  return raw.split('\0').filter(Boolean);
}

export class GuardViolationError extends Error {
  constructor(readonly code: GuardViolationCode, readonly paths: readonly string[], detail?: string) {
    super(`${code}${detail ? ` (${detail})` : ''}: ${paths.join(', ')}`);
    this.name = 'GuardViolationError';
  }
}

async function pathInfo(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
}

async function unsafeOnDisk(root: string, path: string, verifiedDirectories: Set<string>): Promise<boolean> {
  if (normalizeRepoPath(path) !== path) return true;
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    if (verifiedDirectories.has(current)) continue;
    const info = await pathInfo(current);
    if (!info) return false;
    if (info.isSymbolicLink()) return true;
    const target = relative(root, await realpath(current));
    if (isAbsolute(target) || target === '..' || target.startsWith(`..${sep}`)) return true;
    if (info.isDirectory()) verifiedDirectories.add(current);
  }
  return false;
}

async function lockfiles(cwd: string): Promise<Map<string, string>> {
  const paths = gitPaths(await git(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']));
  const hashes = new Map<string, string>();
  const verifiedDirectories = new Set<string>();
  for (const path of new Set(paths.filter((name) => lockfilePattern.test(name)))) {
    if (await unsafeOnDisk(cwd, path, verifiedDirectories)) {
      throw new GuardViolationError('LOCKFILE_MUTATED', [path], 'symbolic link or path outside the worktree');
    }
    const fullPath = join(cwd, path);
    const info = await pathInfo(fullPath);
    if (!info) continue;
    if (!info.isFile()) throw new GuardViolationError('LOCKFILE_MUTATED', [path]);
    hashes.set(path, sha256(await readFile(fullPath)));
  }
  return hashes;
}

async function worktreeChanges(cwd: string, baseSha: string) {
  const [unstaged, staged, untracked, ignored, commits] = await Promise.all([
    git(cwd, ['diff', '--raw', '--no-renames', '-z', baseSha, '--']),
    git(cwd, ['diff', '--cached', '--raw', '--no-renames', '-z', baseSha, '--']),
    git(cwd, ['ls-files', '-z', '--others', '--exclude-standard']),
    git(cwd, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard']),
    git(cwd, ['rev-list', `${baseSha}..HEAD`]),
  ]);
  const paths = new Set(gitPaths(untracked));
  const symlinks = new Set<string>();
  const record = (raw: string) => {
    const records = gitPaths(raw);
    for (let index = 0; index < records.length; index += 2) {
      const modes = /^:(\d{6}) (\d{6}) /.exec(records[index] ?? '');
      const path = records[index + 1];
      if (!modes || !path) throw new Error('Malformed Git raw diff');
      paths.add(path);
      if (modes[1] === '120000' || modes[2] === '120000') symlinks.add(path);
    }
  };
  record(unstaged);
  record(staged);
  for (const sha of commits.trim().split('\n').filter(Boolean)) {
    record(await git(cwd, ['diff-tree', '--no-commit-id', '-m', '-r', '-z', '--raw', '--no-renames', sha]));
  }
  return { modified: [...paths].sort(), ignored: gitPaths(ignored), symlinks };
}

export class LockfileIntegrityGuard {
  private constructor(private readonly cwd: string, private readonly baseSha: string,
    private readonly before: Map<string, string>) {}

  static async capture(cwd: string, baseSha: string): Promise<LockfileIntegrityGuard> {
    const root = await realpath(cwd);
    return new LockfileIntegrityGuard(root, baseSha, await lockfiles(root));
  }

  async verify(): Promise<string[]> {
    const [after, { modified, ignored, symlinks }] = await Promise.all([lockfiles(this.cwd), worktreeChanges(this.cwd, this.baseSha)]);
    const drift = new Set(modified.filter((path) => lockfilePattern.test(path)));
    for (const path of new Set([...this.before.keys(), ...after.keys()])) {
      if (this.before.get(path) !== after.get(path)) drift.add(path);
    }
    if (drift.size) throw new GuardViolationError('LOCKFILE_MUTATED', [...drift].sort());
    const forbidden = modified.filter(isStage01ForbiddenPath);
    if (forbidden.length) throw new GuardViolationError('STAGE01_FORBIDDEN_FILE_TOUCHED', forbidden);
    const verifiedDirectories = new Set<string>();
    for (const path of new Set([...modified, ...ignored])) {
      if (await unsafeOnDisk(this.cwd, path, verifiedDirectories)) symlinks.add(path);
    }
    if (symlinks.size) {
      throw new GuardViolationError('RED_TIER_PATH_ESCALATION', [...symlinks].sort(), 'symbolic link or path outside the worktree');
    }
    const red = modified.filter(isRedTierPath);
    if (red.length) throw new GuardViolationError('RED_TIER_PATH_ESCALATION', red);
    return modified;
  }
}
