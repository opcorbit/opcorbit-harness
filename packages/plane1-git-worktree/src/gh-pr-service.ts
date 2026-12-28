import {
  AutoMergeForbiddenError,
  GhCliError,
  GhNotAuthenticatedError,
  GitWorktreeError,
  ProtectedBranchError,
} from './errors';
import {
  defaultProcessRunner,
  type ProcessExecResult,
  type ProcessRunner,
} from './process';
import type { GitWorktreeRepository } from './repository';
import {
  DEFAULT_PROTECTED_BRANCHES,
  DEFAULT_TENANT_ID,
  type CreatePrInput,
  type CreatePrResult,
  type ListPrChecksInput,
  type ManualMergePrInput,
  type ManualMergePrResult,
  type PrCheckBucket,
  type PrCheckItem,
  type PrChecksOverallStatus,
  type PrChecksReport,
  type PrLookupInput,
  type PrMergeableState,
  type PrMergeBlocker,
  type PrMergeabilityReport,
  type PrState,
  type PrStatus,
} from './types';
import {
  assertNotProtectedBranch,
  assertSafeCliToken,
  assertSafePathInput,
  assertSafePrRef,
  assertSafeRepoSlug,
  assertValidBranchName,
  assertValidGitRef,
  normalizeBranchShortName,
} from './validation';

export const GH_PR_VIEW_FIELDS = [
  'number',
  'title',
  'url',
  'state',
  'isDraft',
  'headRefName',
  'headRefOid',
  'baseRefName',
  'baseRefOid',
  'mergeable',
  'mergeStateStatus',
  'reviewDecision',
  'statusCheckRollup',
  'additions',
  'deletions',
  'changedFiles',
  'createdAt',
  'updatedAt',
  'mergedAt',
  'closedAt',
  'author',
].join(',');

export const GH_PR_CHECKS_FIELDS = [
  'bucket',
  'completedAt',
  'description',
  'event',
  'link',
  'name',
  'startedAt',
  'state',
  'workflow',
].join(',');

const GH_UNAUTHENTICATED_PATTERNS: readonly RegExp[] = [
  /gh auth login/i,
  /not logged into any github hosts/i,
  /to get started with github cli/i,
  /authentication failed/i,
  /http 401/i,
  /bad credentials/i,
  /requires authentication/i,
  /invalid gh_token/i,
];

const NO_CHECKS_REPORTED_PATTERN = /no checks reported/i;

export function isGhUnauthenticatedOutput(
  stderr: string,
  stdout = '',
): boolean {
  const combined = `${stderr}\n${stdout}`;
  return GH_UNAUTHENTICATED_PATTERNS.some((pattern) => pattern.test(combined));
}

export function extractPrNumberFromUrl(url: string): number | null {
  const match = url.trim().match(/\/pull\/(\d+)(?:[/?#].*)?$/);
  if (!match || !match[1]) {
    return null;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function normalizeCheckBucket(rawBucket: unknown, rawState: unknown): PrCheckBucket {
  const bucket = typeof rawBucket === 'string' ? rawBucket.toLowerCase() : '';
  if (
    bucket === 'pass' ||
    bucket === 'fail' ||
    bucket === 'pending' ||
    bucket === 'skipping' ||
    bucket === 'cancel'
  ) {
    return bucket;
  }

  const state = typeof rawState === 'string' ? rawState.toUpperCase() : '';
  if (state === 'SUCCESS' || state === 'NEUTRAL' || state === 'COMPLETED') {
    return 'pass';
  }
  if (
    state === 'FAILURE' ||
    state === 'ERROR' ||
    state === 'TIMED_OUT' ||
    state === 'ACTION_REQUIRED' ||
    state === 'STARTUP_FAILURE'
  ) {
    return 'fail';
  }
  if (
    state === 'PENDING' ||
    state === 'QUEUED' ||
    state === 'IN_PROGRESS' ||
    state === 'EXPECTED' ||
    state === 'WAITING' ||
    state === 'REQUESTED'
  ) {
    return 'pending';
  }
  if (state === 'SKIPPED') {
    return 'skipping';
  }
  if (state === 'CANCELLED' || state === 'STALE') {
    return 'cancel';
  }
  return 'unknown';
}

export function summarizeChecks(checks: readonly PrCheckItem[]): PrChecksReport {
  let pass = 0;
  let fail = 0;
  let pending = 0;
  let skipping = 0;
  let cancel = 0;
  let unknown = 0;

  for (const check of checks) {
    switch (check.bucket) {
      case 'pass':
        pass += 1;
        break;
      case 'fail':
        fail += 1;
        break;
      case 'pending':
        pending += 1;
        break;
      case 'skipping':
        skipping += 1;
        break;
      case 'cancel':
        cancel += 1;
        break;
      case 'unknown':
        unknown += 1;
        break;
    }
  }

  let overallStatus: PrChecksOverallStatus;
  if (checks.length === 0) {
    overallStatus = 'empty';
  } else if (fail > 0 || cancel > 0) {
    overallStatus = 'fail';
  } else if (pending > 0 || unknown > 0) {
    overallStatus = 'pending';
  } else {
    overallStatus = 'pass';
  }

  return {
    overallStatus,
    counts: {
      total: checks.length,
      pass,
      fail,
      pending,
      skipping,
      cancel,
      unknown,
    },
    checks: [...checks],
  };
}

interface RawGhCheckRow {
  name?: unknown;
  workflow?: unknown;
  bucket?: unknown;
  state?: unknown;
  link?: unknown;
  description?: unknown;
  event?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  // Also supports `statusCheckRollup` entries embedded in `gh pr view --json`
  context?: unknown;
  status?: unknown;
  conclusion?: unknown;
  workflowName?: unknown;
  detailsUrl?: unknown;
  targetUrl?: unknown;
}

function mapRawCheckItem(raw: RawGhCheckRow): PrCheckItem {
  const name =
    typeof raw.name === 'string' && raw.name.length > 0
      ? raw.name
      : typeof raw.context === 'string' && raw.context.length > 0
        ? raw.context
        : 'unnamed-check';
  const rawState =
    typeof raw.state === 'string' && raw.state.length > 0
      ? raw.state
      : typeof raw.conclusion === 'string' && raw.conclusion.length > 0
        ? raw.conclusion
        : typeof raw.status === 'string' && raw.status.length > 0
          ? raw.status
          : 'UNKNOWN';

  return {
    name,
    workflow:
      typeof raw.workflow === 'string' && raw.workflow.length > 0
        ? raw.workflow
        : typeof raw.workflowName === 'string' && raw.workflowName.length > 0
          ? raw.workflowName
          : null,
    bucket: normalizeCheckBucket(raw.bucket, rawState),
    state: rawState,
    link:
      typeof raw.link === 'string' && raw.link.length > 0
        ? raw.link
        : typeof raw.detailsUrl === 'string' && raw.detailsUrl.length > 0
          ? raw.detailsUrl
          : typeof raw.targetUrl === 'string' && raw.targetUrl.length > 0
            ? raw.targetUrl
            : null,
    description:
      typeof raw.description === 'string' && raw.description.length > 0
        ? raw.description
        : null,
    event:
      typeof raw.event === 'string' && raw.event.length > 0 ? raw.event : null,
    startedAt:
      typeof raw.startedAt === 'string' && raw.startedAt.length > 0
        ? raw.startedAt
        : null,
    completedAt:
      typeof raw.completedAt === 'string' && raw.completedAt.length > 0
        ? raw.completedAt
        : null,
  };
}

/**
 * Parse JSON output from `gh pr checks --json ...`.
 */
export function parseGhPrChecksJson(rawJson: string): PrChecksReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new GhCliError(
      'GH_COMMAND_FAILED',
      'Failed to parse JSON output from `gh pr checks`',
      { exitCode: 0, stdout: rawJson, stderr: '' },
      { cause: err },
    );
  }

  if (!Array.isArray(parsed)) {
    throw new GhCliError(
      'GH_COMMAND_FAILED',
      'Expected JSON array from `gh pr checks`',
      { exitCode: 0, stdout: rawJson, stderr: '' },
    );
  }

  const items = parsed
    .filter((entry): entry is RawGhCheckRow => typeof entry === 'object' && entry !== null)
    .map(mapRawCheckItem);

  return summarizeChecks(items);
}

function normalizePrState(value: unknown): PrState {
  if (value === 'OPEN' || value === 'CLOSED' || value === 'MERGED') {
    return value;
  }
  return 'OPEN';
}

function normalizeMergeable(value: unknown): PrMergeableState {
  if (value === 'MERGEABLE' || value === 'CONFLICTING' || value === 'UNKNOWN') {
    return value;
  }
  return 'UNKNOWN';
}

/**
 * Parse JSON output from `gh pr view --json ...`.
 */
export function parseGhPrStatusJson(rawJson: string): PrStatus {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new GhCliError(
      'GH_COMMAND_FAILED',
      'Failed to parse JSON output from `gh pr view`',
      { exitCode: 0, stdout: rawJson, stderr: '' },
      { cause: err },
    );
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new GhCliError(
      'GH_COMMAND_FAILED',
      'Expected JSON object from `gh pr view`',
      { exitCode: 0, stdout: rawJson, stderr: '' },
    );
  }

  const raw = parsed as Record<string, unknown>;
  const number = Number(raw.number);
  if (!Number.isInteger(number) || number <= 0) {
    throw new GhCliError(
      'GH_COMMAND_FAILED',
      'Missing valid PR number in `gh pr view` JSON payload',
      { exitCode: 0, stdout: rawJson, stderr: '' },
    );
  }

  const rollup = Array.isArray(raw.statusCheckRollup)
    ? summarizeChecks(
        raw.statusCheckRollup
          .filter(
            (entry): entry is RawGhCheckRow =>
              typeof entry === 'object' && entry !== null,
          )
          .map(mapRawCheckItem),
      )
    : null;

  const authorObj =
    typeof raw.author === 'object' && raw.author !== null
      ? (raw.author as Record<string, unknown>)
      : null;

  return {
    number,
    title: typeof raw.title === 'string' ? raw.title : '',
    url: typeof raw.url === 'string' ? raw.url : '',
    state: normalizePrState(raw.state),
    isDraft: Boolean(raw.isDraft),
    headRefName: typeof raw.headRefName === 'string' ? raw.headRefName : '',
    headRefOid: typeof raw.headRefOid === 'string' ? raw.headRefOid : null,
    baseRefName: typeof raw.baseRefName === 'string' ? raw.baseRefName : '',
    baseRefOid: typeof raw.baseRefOid === 'string' ? raw.baseRefOid : null,
    mergeable: normalizeMergeable(raw.mergeable),
    mergeStateStatus:
      typeof raw.mergeStateStatus === 'string' && raw.mergeStateStatus.length > 0
        ? raw.mergeStateStatus
        : 'UNKNOWN',
    reviewDecision:
      typeof raw.reviewDecision === 'string' && raw.reviewDecision.length > 0
        ? raw.reviewDecision
        : null,
    additions: Number.isFinite(Number(raw.additions)) ? Number(raw.additions) : 0,
    deletions: Number.isFinite(Number(raw.deletions)) ? Number(raw.deletions) : 0,
    changedFiles: Number.isFinite(Number(raw.changedFiles))
      ? Number(raw.changedFiles)
      : 0,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    mergedAt: typeof raw.mergedAt === 'string' ? raw.mergedAt : null,
    closedAt: typeof raw.closedAt === 'string' ? raw.closedAt : null,
    authorLogin:
      authorObj && typeof authorObj.login === 'string' ? authorObj.login : null,
    checksSummary: rollup,
  };
}

/**
 * Deterministically evaluate whether a PR is ready for human-confirmed merge.
 * `autoMergeAllowed` is permanently `false`.
 */
export function evaluatePrMergeability(
  status: PrStatus,
  checks: PrChecksReport,
): PrMergeabilityReport {
  const blockers: PrMergeBlocker[] = [];

  if (status.state !== 'OPEN') {
    blockers.push('PR_NOT_OPEN');
  }
  if (status.isDraft) {
    blockers.push('PR_IS_DRAFT');
  }
  if (status.mergeable === 'CONFLICTING') {
    blockers.push('MERGE_CONFLICTS');
  } else if (status.mergeable === 'UNKNOWN') {
    blockers.push('MERGEABILITY_UNKNOWN');
  }

  const mergeState = status.mergeStateStatus.toUpperCase();
  if (
    mergeState === 'DIRTY' ||
    mergeState === 'BLOCKED' ||
    mergeState === 'BEHIND' ||
    mergeState === 'UNSTABLE'
  ) {
    blockers.push('MERGE_STATE_BLOCKED');
  }

  if (status.reviewDecision === 'CHANGES_REQUESTED') {
    blockers.push('CHANGES_REQUESTED');
  } else if (status.reviewDecision === 'REVIEW_REQUIRED') {
    blockers.push('REVIEW_REQUIRED');
  }

  if (checks.overallStatus === 'fail') {
    blockers.push('CHECKS_FAILED');
  } else if (checks.overallStatus === 'pending') {
    blockers.push('CHECKS_PENDING');
  }

  return {
    prNumber: status.number,
    url: status.url,
    state: status.state,
    isDraft: status.isDraft,
    mergeable: status.mergeable,
    mergeStateStatus: status.mergeStateStatus,
    reviewDecision: status.reviewDecision,
    checks,
    isReadyForHumanMerge: blockers.length === 0,
    blockingReasons: blockers,
    autoMergeAllowed: false,
  };
}

export interface HumanConfirmationContext {
  prNumber: number;
  confirmedBy: string;
}

export interface GhPrServiceOptions {
  runner?: ProcessRunner;
  repository?: GitWorktreeRepository;
  protectedBranches?: readonly string[];
  /**
   * Disabled by default. Automated PR merging is never permitted; even when set
   * to `true`, `mergePr` requires a verified human confirmation token and never
   * invokes `gh pr merge --auto`.
   */
  allowManualMerge?: boolean;
  verifyHumanConfirmationToken?: (
    token: string,
    context: HumanConfirmationContext,
  ) => boolean | Promise<boolean>;
}

/**
 * Safe GitHub CLI (`gh`) PR & CI Checks service built strictly on `execFile`
 * with protected-branch push/PR guards, unauthenticated error classification,
 * and fail-closed merge protection.
 */
export class GhPrService {
  private readonly runner: ProcessRunner;
  private readonly repository?: GitWorktreeRepository;
  private readonly protectedBranches: readonly string[];
  private readonly allowManualMerge: boolean;
  private readonly verifyHumanConfirmationToken?: (
    token: string,
    context: HumanConfirmationContext,
  ) => boolean | Promise<boolean>;

  constructor(options: GhPrServiceOptions = {}) {
    this.runner = options.runner ?? defaultProcessRunner;
    this.repository = options.repository;
    this.protectedBranches =
      options.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES;
    this.allowManualMerge = options.allowManualMerge ?? false;
    this.verifyHumanConfirmationToken = options.verifyHumanConfirmationToken;
  }

  async createPr(input: CreatePrInput): Promise<CreatePrResult> {
    const cwd = assertSafePathInput(input.cwd, 'cwd');
    const title = input.title.trim();
    if (title.length === 0) {
      throw new GitWorktreeError('INVALID_INPUT', 'PR title must not be empty');
    }

    // Mandatory branch verification (cannot be bypassed)
    const checkedOutBranch = await this.detectCurrentBranchOrThrow(cwd);
    const headBranch =
      input.headBranch !== undefined
        ? assertValidBranchName(input.headBranch, 'headBranch')
        : checkedOutBranch;

    if (headBranch !== checkedOutBranch) {
      throw new ProtectedBranchError(
        headBranch,
        `PR headBranch "${headBranch}" does not match checked-out branch "${checkedOutBranch}"; switch to the intended isolated branch first`,
      );
    }

    assertNotProtectedBranch(headBranch, this.protectedBranches);
    await this.assertUpstreamNotProtected(cwd, headBranch);

    const baseBranch = assertValidGitRef(
      input.baseBranch ?? 'main',
      'baseBranch',
    );
    if (
      normalizeBranchShortName(headBranch).toLowerCase() ===
      normalizeBranchShortName(baseBranch).toLowerCase()
    ) {
      throw new ProtectedBranchError(
        headBranch,
        `PR headBranch "${headBranch}" cannot equal baseBranch "${baseBranch}"`,
      );
    }

    const args: string[] = [
      'pr',
      'create',
      '--title',
      title,
      '--body',
      input.body,
      '--base',
      baseBranch,
      '--head',
      headBranch,
    ];

    if (input.draft) {
      args.push('--draft');
    }
    if (input.repoSlug) {
      args.push('--repo', assertSafeRepoSlug(input.repoSlug));
    }
    if (input.labels) {
      for (const label of input.labels) {
        args.push('--label', assertSafeCliToken(label, 'label'));
      }
    }
    if (input.reviewers) {
      for (const reviewer of input.reviewers) {
        args.push('--reviewer', assertSafeCliToken(reviewer, 'reviewer'));
      }
    }

    const res = await this.execGh(args, cwd);
    this.assertGhSuccess(res, 'gh pr create');

    const prUrl =
      res.stdout
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.startsWith('https://')) ?? res.stdout.trim();
    const prNumber = extractPrNumberFromUrl(prUrl);
    if (prNumber === null) {
      throw new GhCliError(
        'GH_COMMAND_FAILED',
        `Unable to extract PR number from \`gh pr create\` output: "${prUrl}"`,
        { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr },
      );
    }

    let status: PrStatus | null = null;
    try {
      status = await this.getPrStatus({
        cwd,
        prRef: prNumber,
        repoSlug: input.repoSlug,
      });
    } catch {
      status = null;
    }

    let prLink = null;
    if (this.repository && input.repoId) {
      prLink = await this.repository.upsertPrLink({
        tenantId: input.tenantId ?? DEFAULT_TENANT_ID,
        repoId: input.repoId,
        worktreeId: input.worktreeId ?? null,
        prNumber,
        prUrl,
        title: status?.title || title,
        headBranch,
        baseBranch,
        state: status?.state ?? 'OPEN',
        isDraft: status?.isDraft ?? Boolean(input.draft),
        mergeable: status?.mergeable ?? 'UNKNOWN',
        mergeStateStatus: status?.mergeStateStatus ?? 'UNKNOWN',
        reviewDecision: status?.reviewDecision ?? null,
        checksSummary: (status?.checksSummary as unknown as Record<string, unknown>) ?? {},
      });
    }

    return {
      url: prUrl,
      number: prNumber,
      headBranch,
      baseBranch,
      isDraft: status?.isDraft ?? Boolean(input.draft),
      status,
      prLink,
    };
  }

  async getPrStatus(input: PrLookupInput): Promise<PrStatus> {
    const cwd = assertSafePathInput(input.cwd, 'cwd');
    const prRef = assertSafePrRef(input.prRef);
    const args = ['pr', 'view', prRef, '--json', GH_PR_VIEW_FIELDS];
    if (input.repoSlug) {
      args.push('--repo', assertSafeRepoSlug(input.repoSlug));
    }

    const res = await this.execGh(args, cwd);
    this.assertGhSuccess(res, 'gh pr view');
    return parseGhPrStatusJson(res.stdout);
  }

  async listPrChecks(input: ListPrChecksInput): Promise<PrChecksReport> {
    const cwd = assertSafePathInput(input.cwd, 'cwd');
    const prRef = assertSafePrRef(input.prRef);
    const args = ['pr', 'checks', prRef, '--json', GH_PR_CHECKS_FIELDS];
    if (input.requiredOnly) {
      args.push('--required');
    }
    if (input.repoSlug) {
      args.push('--repo', assertSafeRepoSlug(input.repoSlug));
    }

    const res = await this.execGh(args, cwd);
    if (res.errorCode === 'ENOENT') {
      throw new GhCliError(
        'GH_NOT_INSTALLED',
        'GitHub CLI (`gh`) is not installed or not on PATH.',
        {
          exitCode: null,
          stdout: res.stdout,
          stderr: res.stderr,
          guidance:
            'Install GitHub CLI from https://cli.github.com/ and authenticate with `gh auth login`.',
        },
      );
    }

    if (isGhUnauthenticatedOutput(res.stderr, res.stdout)) {
      throw new GhNotAuthenticatedError({
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
      });
    }

    // Real `gh pr checks` uses exit code 8 for pending checks and exit code 1
    // for failed checks even when valid JSON is printed to stdout.
    const trimmedStdout = res.stdout.trim();
    if (
      (res.exitCode === 0 || res.exitCode === 1 || res.exitCode === 8) &&
      trimmedStdout.startsWith('[')
    ) {
      return parseGhPrChecksJson(trimmedStdout);
    }

    if (NO_CHECKS_REPORTED_PATTERN.test(res.stderr)) {
      return summarizeChecks([]);
    }

    this.assertGhSuccess(res, 'gh pr checks');
    return parseGhPrChecksJson(trimmedStdout);
  }

  async getPrMergeability(input: PrLookupInput): Promise<PrMergeabilityReport> {
    const status = await this.getPrStatus(input);
    const checks = await this.listPrChecks(input);
    return evaluatePrMergeability(status, checks);
  }

  /**
   * Fail-closed manual merge gate.
   * Disabled by default; never permits automated merging (`--auto` is never used)
   * and requires explicit service opt-in + verified human confirmation token.
   */
  async mergePr(input: ManualMergePrInput): Promise<ManualMergePrResult> {
    if (!this.allowManualMerge || !this.verifyHumanConfirmationToken) {
      throw new AutoMergeForbiddenError(
        'PR merging is disabled on this GhPrService instance. Automated PR merges are forbidden; enable allowManualMerge with a human confirmation verifier to permit manual human-confirmed merges.',
        { prRef: input.prRef },
      );
    }

    const cwd = assertSafePathInput(input.cwd, 'cwd');
    const prRef = assertSafePrRef(input.prRef);
    const confirmedBy = input.confirmedBy?.trim() ?? '';
    const token = input.humanConfirmationToken?.trim() ?? '';

    if (confirmedBy.length === 0 || token.length === 0) {
      throw new AutoMergeForbiddenError(
        'Both confirmedBy and humanConfirmationToken are required for a manual PR merge.',
        { prRef },
      );
    }

    if (
      input.mergeMethod !== 'merge' &&
      input.mergeMethod !== 'squash' &&
      input.mergeMethod !== 'rebase'
    ) {
      throw new GitWorktreeError(
        'INVALID_INPUT',
        `Unsupported mergeMethod "${String(input.mergeMethod)}"`,
      );
    }

    const prNumber =
      typeof input.prRef === 'number'
        ? input.prRef
        : /^\d+$/.test(prRef)
          ? Number.parseInt(prRef, 10)
          : (extractPrNumberFromUrl(prRef) ?? (await this.getPrStatus(input)).number);

    const verified = await this.verifyHumanConfirmationToken(token, {
      prNumber,
      confirmedBy,
    });
    if (!verified) {
      throw new AutoMergeForbiddenError(
        'Human confirmation token verification failed; refusing to merge PR.',
        { prNumber, confirmedBy },
      );
    }

    const args = ['pr', 'merge', String(prNumber), `--${input.mergeMethod}`];
    if (input.deleteBranch) {
      args.push('--delete-branch');
    }
    if (input.repoSlug) {
      args.push('--repo', assertSafeRepoSlug(input.repoSlug));
    }

    const res = await this.execGh(args, cwd);
    this.assertGhSuccess(res, 'gh pr merge');

    return {
      prNumber,
      merged: true,
      mergeMethod: input.mergeMethod,
      confirmedBy,
      stdout: res.stdout.trim(),
    };
  }

  private async detectCurrentBranchOrThrow(cwd: string): Promise<string> {
    const res = await this.runner.run(
      'git',
      ['-C', cwd, 'symbolic-ref', '--short', 'HEAD'],
      { cwd },
    );
    if (res.exitCode !== 0 || res.stdout.trim().length === 0) {
      throw new ProtectedBranchError(
        'HEAD',
        'Cannot create a PR from a detached HEAD or invalid Git repository; checkout a dedicated feature branch first.',
      );
    }
    return assertValidBranchName(res.stdout.trim(), 'currentBranch');
  }

  private async assertUpstreamNotProtected(
    cwd: string,
    headBranch: string,
  ): Promise<void> {
    const upstreamRes = await this.runner.run(
      'git',
      [
        '-C',
        cwd,
        'rev-parse',
        '--abbrev-ref',
        '--symbolic-full-name',
        '@{upstream}',
      ],
      { cwd },
    );
    if (upstreamRes.exitCode !== 0 || upstreamRes.stdout.trim().length === 0) {
      return;
    }
    const upstream = upstreamRes.stdout.trim();
    const shortUpstream = normalizeBranchShortName(upstream).toLowerCase();
    const protectedSet = new Set(
      this.protectedBranches.map((b) => normalizeBranchShortName(b).toLowerCase()),
    );
    if (protectedSet.has(shortUpstream)) {
      throw new ProtectedBranchError(
        upstream,
        `Local branch "${headBranch}" tracks protected remote branch "${upstream}"; refusing to push or open PR without an isolated remote branch`,
      );
    }
  }

  private async execGh(
    args: readonly string[],
    cwd: string,
  ): Promise<ProcessExecResult> {
    return this.runner.run('gh', args, { cwd });
  }

  private assertGhSuccess(res: ProcessExecResult, operation: string): void {
    if (res.errorCode === 'ENOENT') {
      throw new GhCliError(
        'GH_NOT_INSTALLED',
        'GitHub CLI (`gh`) is not installed or not on PATH.',
        {
          exitCode: null,
          stdout: res.stdout,
          stderr: res.stderr,
          guidance:
            'Install GitHub CLI from https://cli.github.com/ and authenticate with `gh auth login`.',
        },
      );
    }

    if (isGhUnauthenticatedOutput(res.stderr, res.stdout)) {
      throw new GhNotAuthenticatedError({
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
      });
    }

    if (res.exitCode !== 0) {
      throw new GhCliError(
        'GH_COMMAND_FAILED',
        `\`${operation}\` failed (exit ${String(res.exitCode)}): ${res.stderr.trim() || res.stdout.trim()}`,
        {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
        },
      );
    }
  }
}
