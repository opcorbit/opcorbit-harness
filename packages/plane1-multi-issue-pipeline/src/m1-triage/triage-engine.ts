import { assertSafeRepoSlug } from '../../../plane1-git-worktree/src/validation';
import { ApprovalRequiredError, sha256 } from '../approval-receipt';
import type { HumanApprovalVerifier } from '../approval-receipt';
import type { BacklogIssue, BacklogSnapshot, HumanApprovalReceipt, StatefulTriageProposal, TriageBucket, TriageMutation,
  TriageProposal, TriageRulesConfig, TriagedIssue } from '../client-types';

const dayMs = 86_400_000;
const noiseLabels = ['status/needs-verify', 'ci-auto-alert', 'automated-ci'];
const p0Labels = ['priority/p0', 'severity/critical', 'p0', 'blocker', 'incident'];
const iceboxLabels = ['priority/p2', 'p2', 'icebox', 'backlog', 'nice-to-have', 'needs-repro'];
const authorizations = new WeakSet<TriageProposal>();
const proposalApplications = new WeakMap<HumanApprovalVerifier, Set<string>>();

export class TriageAlreadyAppliedError extends Error {
  readonly code = 'ERR_TRIAGE_ALREADY_APPLIED';

  constructor(proposalId: string) {
    super(`Triage approval for ${proposalId} is already being applied or has been applied`);
    this.name = 'TriageAlreadyAppliedError';
  }
}

export interface TriageApplyExecutor {
  verifier: HumanApprovalVerifier;
  execute(proposal: TriageProposal): Promise<number>;
}

export function claimTriageWriteAuthorization(proposal: TriageProposal): void {
  if (!authorizations.delete(proposal)) {
    throw new ApprovalRequiredError('ERR_APPROVAL_REQUIRED', 'Triage writer requires a verified proposal');
  }
}

function normalizeIssue(issue: BacklogIssue): BacklogIssue {
  if (!Number.isSafeInteger(issue.number) || issue.number < 1 || !Number.isFinite(Date.parse(issue.updatedAt))) {
    throw new Error('Invalid issue number or update timestamp');
  }
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? '',
    labels: [...new Set(issue.labels.map((label) => label.trim().toLowerCase()))].sort(),
    authorIsBot: issue.authorIsBot ?? false,
    updatedAt: new Date(issue.updatedAt).toISOString(),
    linkedPullRequests: [...(issue.linkedPullRequests ?? [])]
      .map(({ number, state }) => ({ number, state }))
      .sort((left, right) => left.number - right.number || left.state.localeCompare(right.state, 'en')),
    paths: [...new Set(issue.paths ?? [])].sort(),
    domainUnknown: issue.domainUnknown ?? false,
    dependsOnIssueNumbers: [...new Set(issue.dependsOnIssueNumbers ?? [])].sort((a, b) => a - b),
  };
}

function classify(issue: BacklogIssue, age: number, staleWarnDays: number): TriageBucket {
  const hasAny = (labels: readonly string[]) => labels.some((label) => issue.labels.includes(label));
  if (/^\s*\[auto\]/i.test(issue.title) || hasAny(noiseLabels) ||
    (issue.authorIsBot && /CI|workflow|alert/i.test(issue.title))) return 'Noise';
  if (hasAny(p0Labels)) return 'P0-Now';
  if (age >= staleWarnDays && !issue.linkedPullRequests?.some((pr) => pr.state === 'OPEN')) return 'Stale';
  if (hasAny(iceboxLabels)) return 'P2-Icebox';
  return 'P1-Batch';
}

function digest(proposal: Pick<TriageProposal, 'repoSlug' | 'nowIso' | 'issues' | 'proposedMutations'>): string {
  const { repoSlug, nowIso, issues, proposedMutations } = proposal;
  return sha256(JSON.stringify({ repoSlug, nowIso, issues, proposedMutations }));
}

export function triageBacklog(snapshot: BacklogSnapshot, config: Partial<TriageRulesConfig> = {},
  nowIso = snapshot.fetchedAt ?? new Date().toISOString()): StatefulTriageProposal {
  const repoSlug = assertSafeRepoSlug(snapshot.repoSlug).toLowerCase();
  const now = new Date(nowIso);
  const staleWarnDays = config.staleWarnDays ?? 60;
  const staleCloseDays = config.staleCloseDays ?? 90;
  if (!Number.isSafeInteger(staleWarnDays) || !Number.isSafeInteger(staleCloseDays) ||
    staleWarnDays < 1 || staleCloseDays < staleWarnDays) throw new Error('Invalid stale thresholds');
  const seen = new Set<number>();
  const issues: TriagedIssue[] = [];
  const proposedMutations: TriageMutation[] = [];
  for (const raw of [...snapshot.issues].sort((a, b) => a.number - b.number)) {
    const issue = normalizeIssue(raw);
    if (seen.has(issue.number)) throw new Error(`Duplicate issue #${issue.number}`);
    seen.add(issue.number);
    const ageDaysSinceUpdate = Math.max(0, Math.floor((now.getTime() - Date.parse(issue.updatedAt)) / dayMs));
    const bucket = classify(issue, ageDaysSinceUpdate, staleWarnDays);
    issues.push({ ...issue, bucket, ageDaysSinceUpdate, eligibleForPipeline: bucket === 'P0-Now' || bucket === 'P1-Batch' });
    if (bucket === 'Stale') {
      proposedMutations.push(ageDaysSinceUpdate >= staleCloseDays
        ? { kind: 'close_issue', issueNumber: issue.number }
        : { kind: 'add_label', issueNumber: issue.number, label: 'status/stale' });
    }
  }
  const payload = { repoSlug, nowIso: now.toISOString(), issues, proposedMutations };
  const proposalSha256 = digest(payload);
  return { ...payload, proposalId: `triage-${proposalSha256}`, proposalSha256, remoteWritesExecuted: 0, status: 'proposed' };
}

export async function applyTriageProposal(proposal: TriageProposal, receipt: HumanApprovalReceipt | null | undefined,
  executor: TriageApplyExecutor): Promise<StatefulTriageProposal> {
  const approved = structuredClone(proposal);
  if (digest(approved) !== approved.proposalSha256 || approved.proposalId !== `triage-${approved.proposalSha256}`) {
    throw new ApprovalRequiredError('ERR_APPROVAL_MISMATCH', 'Triage proposal digest is invalid');
  }
  await executor.verifier.require(receipt, {
    action: 'triage_apply', targetId: approved.proposalId, payloadSha256: approved.proposalSha256,
  });
  let applications = proposalApplications.get(executor.verifier);
  if (!applications) {
    applications = new Set();
    proposalApplications.set(executor.verifier, applications);
  }
  if (approved.status === 'applied' || approved.remoteWritesExecuted > 0 || applications.has(approved.proposalId)) {
    throw new TriageAlreadyAppliedError(approved.proposalId);
  }
  applications.add(approved.proposalId);
  authorizations.add(approved);
  try {
    const remoteWritesExecuted = await executor.execute(approved);
    return { ...approved, remoteWritesExecuted, status: 'applied' };
  } catch (error) {
    applications.delete(approved.proposalId);
    throw error;
  } finally {
    authorizations.delete(approved);
  }
}
