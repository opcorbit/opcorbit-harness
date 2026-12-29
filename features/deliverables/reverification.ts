import type { ManagedEngineeringEvidenceBoard } from '@/artifacts/engineering-evidence-p5';

export interface ReverificationDraft {
  sourceVersion: number;
  commitSha: string;
  evidence: string;
}

export function reverificationKey(reviewId: string, issueId: string) {
  return JSON.stringify([reviewId, issueId]);
}

export function isCompleteReverificationDraft(draft: ReverificationDraft) {
  return (
    /^[a-f0-9]{7,40}$/.test(draft.commitSha.trim()) &&
    draft.evidence.trim().length > 0 &&
    draft.evidence.trim().length <= 2000
  );
}

export function buildReverificationPayload(
  board: ManagedEngineeringEvidenceBoard,
  issueId: string,
  draft: ReverificationDraft | undefined,
  verifiedPass: boolean,
) {
  if (
    !draft ||
    draft.sourceVersion !== board.recordVersion ||
    !isCompleteReverificationDraft(draft) ||
    !board.issues.some((issue) => issue.issueId === issueId && issue.status === 'open')
  ) return null;

  return {
    action: 'reverify_issues' as const,
    revisedCommitSha: draft.commitSha.trim(),
    verifications: [{ issueId, verifiedPass, verificationEvidence: draft.evidence.trim() }],
  };
}

export function mergeEngineeringBoard(
  boards: ManagedEngineeringEvidenceBoard[],
  incoming: ManagedEngineeringEvidenceBoard,
) {
  const reviewId = incoming.review.reviewId;
  const current = boards.find((board) => board.review.reviewId === reviewId);
  if (!current || current.recordVersion > incoming.recordVersion) return boards;
  return boards.map((board) => board.review.reviewId === reviewId ? incoming : board);
}

export function clearSubmittedDraft(
  drafts: Record<string, ReverificationDraft>,
  key: string,
  submitted: ReverificationDraft,
) {
  if (drafts[key] !== submitted) return drafts;
  const remaining = { ...drafts };
  delete remaining[key];
  return remaining;
}
