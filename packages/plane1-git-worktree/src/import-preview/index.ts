import fs from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import { defaultProcessRunner } from '../process';

export type PreviewHead =
  | { readonly kind: 'branch'; readonly branch: string; readonly oid: string | null }
  | { readonly kind: 'detached'; readonly branch: null; readonly oid: string }
  | { readonly kind: 'bare'; readonly branch: null; readonly oid: null };

const conflictCodes: ReadonlySet<string> = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export type PreviewChange =
  | { readonly kind: 'untracked'; readonly path: string; readonly xy: '??' }
  | { readonly kind: 'tracked' | 'conflicted'; readonly path: string; readonly xy: string };

type IdentityFailure = 'identity-mismatch' | 'git-error';

export type PreviewStatus =
  | { readonly kind: 'clean' }
  | { readonly kind: 'dirty'; readonly changes: readonly [PreviewChange, ...PreviewChange[]] }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unavailable'; readonly reason: 'bare' | 'prunable' | IdentityFailure };

export interface PreviewWorktree {
  readonly path: string;
  readonly head: PreviewHead;
  readonly status: PreviewStatus;
}

export interface PreviewProject {
  readonly path: string;
  readonly name: string;
  readonly gitCommonDir: string;
  readonly worktrees: readonly PreviewWorktree[];
}

export interface PreviewIssue {
  readonly path: string;
  readonly reason: 'missing' | 'not-worktree' | IdentityFailure;
}

export interface PreviewBranchConflict {
  readonly projectPath: string;
  readonly branch: string;
  readonly worktreePaths: readonly [string, string, ...string[]];
}

export interface ImportPreview {
  readonly projects: readonly PreviewProject[];
  readonly issues: readonly PreviewIssue[];
  readonly branchConflicts: readonly PreviewBranchConflict[];
}

interface WorktreeLocation {
  readonly path: string;
  readonly gitCommonDir: string;
  readonly gitDir: string;
}

interface ListedWorktree {
  readonly path: string;
  readonly head: PreviewHead;
  readonly isPrunable: boolean;
}

function readGit(cwd: string, args: readonly string[], settings: ReadonlyMap<string, string> = new Map()) {
  // The process runner overlays env on process.env. Unset Git context overrides inherited from callers.
  const env: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase().startsWith('GIT_')) env[key] = undefined;
  }
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_CONFIG_COUNT: String(settings.size),
  });
  let i = 0;
  for (const [key, value] of settings) {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
    i += 1;
  }
  return defaultProcessRunner.run(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false',
      '-c', `core.excludesFile=${devNull}`, '-c', `core.attributesFile=${devNull}`, ...args],
    { cwd, env },
  );
}

function missing(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function locateWorktree(inputPath: string): Promise<WorktreeLocation | PreviewIssue> {
  let canonicalPath: string;
  try {
    canonicalPath = await fs.realpath(inputPath);
    if (!(await fs.stat(canonicalPath)).isDirectory()) return { path: inputPath, reason: 'not-worktree' };
  } catch (error) {
    return { path: inputPath, reason: missing(error) ? 'missing' : 'git-error' };
  }

  try {
    const dotGit = await fs.lstat(path.join(canonicalPath, '.git'));
    if (!dotGit.isDirectory() && !dotGit.isFile()) return { path: inputPath, reason: 'not-worktree' };
    const root = await readGit(canonicalPath, ['rev-parse', '--is-inside-work-tree', '--show-prefix']);
    if (root.exitCode !== 0) return { path: inputPath, reason: 'git-error' };
    if (root.stdout !== 'true\n\n') return { path: inputPath, reason: 'not-worktree' };

    const common = await readGit(canonicalPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (common.exitCode !== 0 || !common.stdout.endsWith('\n')) {
      return { path: inputPath, reason: 'git-error' };
    }
    const privateDir = await readGit(canonicalPath, ['rev-parse', '--absolute-git-dir']);
    if (privateDir.exitCode !== 0 || !privateDir.stdout.endsWith('\n')) {
      return { path: inputPath, reason: 'git-error' };
    }
    return {
      path: canonicalPath,
      gitCommonDir: await fs.realpath(common.stdout.slice(0, -1)),
      gitDir: await fs.realpath(privateDir.stdout.slice(0, -1)),
    };
  } catch (error) {
    return { path: inputPath, reason: missing(error) ? 'not-worktree' : 'git-error' };
  }
}

function parseHead(fields: readonly string[]): PreviewHead | null {
  if (fields.includes('bare')) return { kind: 'bare', branch: null, oid: null };
  const oid = fields.find((field) => field.startsWith('HEAD '))?.slice('HEAD '.length);
  if (!oid || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) return null;
  const commit = /^0+$/.test(oid) ? null : oid;
  if (fields.includes('detached')) {
    return commit ? { kind: 'detached', branch: null, oid: commit } : null;
  }
  const branchPrefix = 'branch refs/heads/';
  const branch = fields.find((field) => field.startsWith(branchPrefix))?.slice(branchPrefix.length);
  return branch ? { kind: 'branch', branch, oid: commit } : null;
}

function parseWorktreeList(output: string): ListedWorktree[] {
  if (!output.endsWith('\0\0')) return [];
  const paths = new Map<string, ListedWorktree>();
  for (const record of output.slice(0, -2).split('\0\0')) {
    const [pathField, ...fields] = record.split('\0');
    const listedPath = pathField?.startsWith('worktree ') ? pathField.slice('worktree '.length) : '';
    const head = parseHead(fields);
    if (!path.isAbsolute(listedPath) || !head) return [];
    const worktreePath = path.normalize(listedPath);
    if (!paths.has(worktreePath)) {
      paths.set(worktreePath, {
        path: worktreePath,
        head,
        isPrunable: fields.some((field) => field === 'prunable' || field.startsWith('prunable ')),
      });
    }
  }
  return [...paths.values()];
}

async function readStatus(cwd: string): Promise<PreviewStatus> {
  // A status refresh can invoke configured clean/process filters when comparing contents.
  const filters = await readGit(cwd, [
    'config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$',
  ]);
  if (filters.exitCode !== 0 && filters.exitCode !== 1) {
    return { kind: 'unavailable', reason: 'git-error' };
  }
  const settings = new Map<string, string>();
  for (const key of filters.stdout.split('\0').filter(Boolean)) {
    settings.set(key, key.endsWith('.required') ? 'false' : '');
  }

  const result = await readGit(cwd, [
    'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=dirty',
  ], settings);
  if (result.exitCode !== 0 || (result.stdout && !result.stdout.endsWith('\0'))) {
    return { kind: 'unavailable', reason: 'git-error' };
  }
  const changes: PreviewChange[] = [];
  for (const record of result.stdout.slice(0, -1).split('\0').filter(Boolean)) {
    const filePath = record.slice(3);
    const xy = record.slice(0, 2);
    if (!filePath || record[2] !== ' ') return { kind: 'unavailable', reason: 'git-error' };
    if (xy === '??') {
      changes.push({ path: filePath, xy, kind: 'untracked' });
    } else {
      changes.push({ path: filePath, xy, kind: conflictCodes.has(xy) ? 'conflicted' : 'tracked' });
    }
  }
  const [first, ...rest] = changes;
  return first ? { kind: 'dirty', changes: [first, ...rest] } : { kind: 'clean' };
}

async function checkWorktreeIdentity(
  live: WorktreeLocation,
  entry: ListedWorktree,
  gitCommonDir: string,
  isPrimary: boolean,
): Promise<IdentityFailure | null> {
  if (live.path !== entry.path || live.gitCommonDir !== gitCommonDir) return 'identity-mismatch';
  if (isPrimary) return live.gitDir === gitCommonDir ? null : 'identity-mismatch';
  if (path.dirname(live.gitDir) !== path.join(gitCommonDir, 'worktrees')) return 'identity-mismatch';

  // Git discovers a linked checkout via its .git file. Its private directory must also point back.
  const registration = path.join(live.gitDir, 'gitdir');
  try {
    if (!(await fs.lstat(registration)).isFile()) return 'identity-mismatch';
    const backlink = (await fs.readFile(registration, 'utf8')).replace(/\r?\n$/, '');
    if (backlink && path.resolve(live.gitDir, backlink) === path.join(entry.path, '.git')) return null;
    return 'identity-mismatch';
  } catch (error) {
    return missing(error) ? 'identity-mismatch' : 'git-error';
  }
}

async function previewStatus(
  entry: ListedWorktree,
  gitCommonDir: string,
  isPrimary: boolean,
): Promise<PreviewStatus> {
  if (entry.head.kind === 'bare') return { kind: 'unavailable', reason: 'bare' };
  const live = await locateWorktree(entry.path);
  if ('reason' in live) {
    if (live.reason === 'missing') return { kind: 'missing' };
    return {
      kind: 'unavailable',
      reason: live.reason === 'not-worktree' ? 'identity-mismatch' : live.reason,
    };
  }
  const failure = await checkWorktreeIdentity(live, entry, gitCommonDir, isPrimary);
  if (failure) return { kind: 'unavailable', reason: failure };
  if (entry.isPrunable) return { kind: 'unavailable', reason: 'prunable' };
  return readStatus(live.path);
}

/** Read Git's worktree registrations for explicit checkout roots, without importing or updating them. */
export async function previewImport(inputPaths: readonly string[]): Promise<ImportPreview> {
  const projects = new Map<string, PreviewProject>();
  const issues: PreviewIssue[] = [];
  const branchConflicts: PreviewBranchConflict[] = [];
  const uniquePaths = new Set(inputPaths.map((input) => input && path.resolve(input)));

  for (const inputPath of uniquePaths) {
    if (!inputPath || inputPath.includes('\0')) {
      issues.push({ path: inputPath, reason: 'not-worktree' });
      continue;
    }
    const location = await locateWorktree(inputPath);
    if ('reason' in location) {
      issues.push(location);
      continue;
    }
    const listed = await readGit(location.path, ['worktree', 'list', '--porcelain', '-z']);
    const entries = listed.exitCode === 0 ? parseWorktreeList(listed.stdout) : [];
    const primary = entries[0];
    if (!primary) {
      issues.push({ path: inputPath, reason: 'git-error' });
      continue;
    }
    const inputEntry = entries.find((entry) => entry.path === location.path);
    if (!inputEntry) {
      issues.push({ path: inputPath, reason: 'not-worktree' });
      continue;
    }
    const inputFailure = await checkWorktreeIdentity(location, inputEntry, location.gitCommonDir, inputEntry === primary);
    if (inputFailure) {
      issues.push({ path: inputPath, reason: inputFailure });
      continue;
    }
    if (projects.has(location.gitCommonDir)) continue;

    const worktrees: PreviewWorktree[] = [];
    const branchPaths = new Map<string, string[]>();
    for (const entry of entries) {
      worktrees.push({
        path: entry.path,
        head: entry.head,
        status: await previewStatus(entry, location.gitCommonDir, entry === primary),
      });
      if (entry.head.kind === 'branch') {
        const paths = branchPaths.get(entry.head.branch) ?? [];
        paths.push(entry.path);
        branchPaths.set(entry.head.branch, paths);
      }
    }
    for (const [branch, paths] of branchPaths) {
      const [first, second, ...rest] = paths.sort();
      if (first !== undefined && second !== undefined) {
        branchConflicts.push({ projectPath: primary.path, branch, worktreePaths: [first, second, ...rest] });
      }
    }
    projects.set(location.gitCommonDir, {
      name: path.basename(primary.path),
      path: primary.path,
      gitCommonDir: location.gitCommonDir,
      worktrees,
    });
  }
  return { projects: [...projects.values()], issues, branchConflicts };
}
