import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Sha256HexSchema } from '@contracts/identity';

/**
 * Wave 2 Slot 4 — Three-Seat Isolated Blind Review Engine
 * Covers US-079, US-092, US-101:
 * - Spawns 3 mutually isolated non-author review seats (RV1, RV2, RV3)
 * - Strictly pinned to the exact same artifact version + sha256 + sha8
 * - Hides peer verdicts until ALL 3 seats have submitted (strict blind seal)
 * - NEVER merges by majority vote: ANY P0 blocks regardless of 2:1 approvals
 * - Never masquerades same model runs as distinct models (records actualModel or 'unknown')
 * - Revisions (V1 -> V2) launch a fresh review round; old V1 opinions NEVER sign off V2
 * - Passing a plan review still NEVER auto-executes paid/external actions
 */

export const BLIND_REVIEW_SEATS = ['RV1', 'RV2', 'RV3'] as const;
export type BlindReviewSeatId = (typeof BLIND_REVIEW_SEATS)[number];

export type BlindReviewFocus =
  | 'business_scenario'
  | 'runtime_recovery_auth'
  | 'policy_cost_engineering';

export type BlindReviewVerdictChoice =
  | 'approve'
  | 'request_changes'
  | 'p0_block';

export type FindingSeverity = 'P0' | 'P1' | 'P2';

export interface BlindReviewFinding {
  findingId: string;
  severity: FindingSeverity;
  summary: string;
  evidenceRef: string;
  disposition: 'open' | 'adopted' | 'evidence_requested' | 'rejected_with_reason';
  dispositionByActorId: string | null;
  dispositionRationale: string | null;
  disposedAt: string | null;
}

export interface BlindReviewSeatAssignment {
  seatId: BlindReviewSeatId;
  focus: BlindReviewFocus;
  reviewerActorId: string;
  reviewerBotId: string | null;
  claimedModel: string;
  actualModel: string | 'unknown';
  status: 'pending' | 'submitted';
  submittedAt: string | null;
  verdict: BlindReviewVerdictChoice | null;
  rationale: string | null;
  findings: BlindReviewFinding[];
  usageCostCents: number | null;
  pinnedArtifactSha8: string;
  pinnedArtifactVersion: number;
  authorIdentityStripped: true;
  upstreamChatHistoryExcluded: true;
}

export type BlindReviewOutcomeStatus =
  | 'incomplete'
  | 'blocked_by_p0'
  | 'disagreement_requires_arbitration'
  | 'unanimous_plan_approved_no_auto_exec';

export interface BlindReviewEvaluation {
  status: BlindReviewOutcomeStatus;
  allSeatsSubmitted: boolean;
  submittedSeatCount: number;
  missingSeatIds: BlindReviewSeatId[];
  approveCount: number;
  requestChangesCount: number;
  p0BlockCount: number;
  openP0FindingIds: string[];
  mergeAllowed: boolean;
  majorityVoteForbidden: true;
  majorityVoteBlocked: boolean;
  autoExecutionAllowed: false;
  sameModelIndependentRuns: boolean;
  distinctActualModels: string[];
  blockingReasons: string[];
}

export interface BlindReviewRound {
  roundId: string;
  workItemId: string;
  tenantId: string;
  projectId: string;
  roundNumber: number;
  previousRoundId: string | null;
  artifactId: string;
  artifactVersion: number;
  artifactSha256: string;
  artifactSha8: string;
  sanitizedArtifactSummary: string;
  authorActorId: string;
  authorBotId: string | null;
  status: 'sealed_collecting' | 'revealed' | 'superseded_by_revision';
  seats: Record<BlindReviewSeatId, BlindReviewSeatAssignment>;
  versionDiffSummary: string | null;
  reReviewScope: string[];
  createdAt: string;
  revealedAt: string | null;
  supersededAt: string | null;
  /** Old rounds explicitly cannot sign off newer artifact versions */
  validForArtifactVersion: number;
}

export interface BlindReviewSeatView {
  roundId: string;
  workItemId: string;
  roundNumber: number;
  artifactVersion: number;
  artifactSha8: string;
  artifactSha256: string;
  sanitizedArtifactSummary: string;
  viewerSeatId: BlindReviewSeatId;
  roundStatus: BlindReviewRound['status'];
  peerVerdictsHidden: boolean;
  ownSeat: BlindReviewSeatAssignment;
  peers: Array<
    | {
        seatId: BlindReviewSeatId;
        focus: BlindReviewFocus;
        submitted: boolean;
        sealed: true;
      }
    | {
        seatId: BlindReviewSeatId;
        focus: BlindReviewFocus;
        submitted: true;
        sealed: false;
        actualModel: string | 'unknown';
        verdict: BlindReviewVerdictChoice;
        rationale: string;
        findings: BlindReviewFinding[];
      }
  >;
  evaluation: BlindReviewEvaluation | null;
}

export class BlindReviewError extends Error {
  readonly code: string;
  readonly httpStatus: 403 | 409 | 412 | 422;

  constructor(
    code: string,
    message: string,
    httpStatus: 403 | 409 | 412 | 422 = 422,
  ) {
    super(message);
    this.name = 'BlindReviewError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function nowIso(now?: string): string {
  return now ?? new Date().toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export interface CreateBlindReviewRoundInput {
  workItemId: string;
  tenantId: string;
  projectId: string;
  artifactId: string;
  artifactVersion: number;
  artifactSha256: string;
  sanitizedArtifactSummary: string;
  authorActorId: string;
  authorBotId?: string | null;
  seats: {
    RV1: {
      reviewerActorId: string;
      reviewerBotId?: string | null;
      claimedModel: string;
    };
    RV2: {
      reviewerActorId: string;
      reviewerBotId?: string | null;
      claimedModel: string;
    };
    RV3: {
      reviewerActorId: string;
      reviewerBotId?: string | null;
      claimedModel: string;
    };
  };
  roundNumber?: number;
  previousRoundId?: string | null;
  versionDiffSummary?: string | null;
  reReviewScope?: string[];
  now?: string;
}

const SEAT_FOCUS: Record<BlindReviewSeatId, BlindReviewFocus> = {
  RV1: 'business_scenario',
  RV2: 'runtime_recovery_auth',
  RV3: 'policy_cost_engineering',
};

/**
 * Spawns a 3-seat isolated blind review round pinned to exact artifact sha8/version.
 */
export function createBlindReviewRound(
  input: CreateBlindReviewRoundInput,
): BlindReviewRound {
  const parsedSha = Sha256HexSchema.safeParse(input.artifactSha256);
  if (!parsedSha.success) {
    throw new BlindReviewError(
      'INVALID_ARTIFACT_SHA256',
      'Blind review requires a valid 64-character SHA-256 artifact digest',
      422,
    );
  }
  if (!Number.isInteger(input.artifactVersion) || input.artifactVersion < 1) {
    throw new BlindReviewError(
      'INVALID_ARTIFACT_VERSION',
      'artifactVersion must be a positive integer',
      422,
    );
  }

  const artifactSha8 = parsedSha.data.slice(0, 8);
  const seenActors = new Set<string>();
  const seenBots = new Set<string>();

  for (const seatId of BLIND_REVIEW_SEATS) {
    const spec = input.seats[seatId];
    if (spec.reviewerActorId === input.authorActorId) {
      throw new BlindReviewError(
        'AUTHOR_CANNOT_BLIND_REVIEW',
        `Non-author isolation violated: seat ${seatId} reviewer "${spec.reviewerActorId}" is the artifact author`,
        403,
      );
    }
    if (
      input.authorBotId &&
      spec.reviewerBotId &&
      spec.reviewerBotId === input.authorBotId
    ) {
      throw new BlindReviewError(
        'AUTHOR_BOT_CANNOT_BLIND_REVIEW',
        `Non-author isolation violated: seat ${seatId} bot "${spec.reviewerBotId}" is the authoring bot`,
        403,
      );
    }
    if (seenActors.has(spec.reviewerActorId)) {
      throw new BlindReviewError(
        'DUPLICATE_REVIEW_SEAT_ACTOR',
        `Three-seat blind review requires 3 distinct isolated seats; duplicate actor "${spec.reviewerActorId}"`,
        422,
      );
    }
    seenActors.add(spec.reviewerActorId);
    if (spec.reviewerBotId) {
      if (seenBots.has(spec.reviewerBotId)) {
        throw new BlindReviewError(
          'DUPLICATE_REVIEW_SEAT_BOT',
          `Blind review bot "${spec.reviewerBotId}" is assigned to multiple seats`,
        );
      }
      seenBots.add(spec.reviewerBotId);
    }
  }

  const ts = nowIso(input.now);
  const buildSeat = (seatId: BlindReviewSeatId): BlindReviewSeatAssignment => ({
    seatId,
    focus: SEAT_FOCUS[seatId],
    reviewerActorId: input.seats[seatId].reviewerActorId,
    reviewerBotId: input.seats[seatId].reviewerBotId ?? null,
    claimedModel: input.seats[seatId].claimedModel,
    actualModel: 'unknown',
    status: 'pending',
    submittedAt: null,
    verdict: null,
    rationale: null,
    findings: [],
    usageCostCents: null,
    pinnedArtifactSha8: artifactSha8,
    pinnedArtifactVersion: input.artifactVersion,
    authorIdentityStripped: true,
    upstreamChatHistoryExcluded: true,
  });

  return {
    roundId: makeId('brnd'),
    workItemId: input.workItemId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    roundNumber: input.roundNumber ?? 1,
    previousRoundId: input.previousRoundId ?? null,
    artifactId: input.artifactId,
    artifactVersion: input.artifactVersion,
    artifactSha256: parsedSha.data,
    artifactSha8,
    sanitizedArtifactSummary: input.sanitizedArtifactSummary,
    authorActorId: input.authorActorId,
    authorBotId: input.authorBotId ?? null,
    status: 'sealed_collecting',
    seats: {
      RV1: buildSeat('RV1'),
      RV2: buildSeat('RV2'),
      RV3: buildSeat('RV3'),
    },
    versionDiffSummary: input.versionDiffSummary ?? null,
    reReviewScope: [...(input.reReviewScope ?? [])],
    createdAt: ts,
    revealedAt: null,
    supersededAt: null,
    validForArtifactVersion: input.artifactVersion,
  };
}

export interface SubmitBlindVerdictInput {
  seatId: BlindReviewSeatId;
  reviewerActorId: string;
  artifactVersion: number;
  artifactSha8: string;
  actualModel?: string | 'unknown';
  verdict: BlindReviewVerdictChoice;
  rationale: string;
  findings?: Array<{
    severity: FindingSeverity;
    summary: string;
    evidenceRef: string;
  }>;
  usageCostCents?: number | null;
  now?: string;
}

/**
 * Submits one seat's independent verdict.
 * - Rejects wrong actor, superseded round, mismatched sha8/version, or duplicate submission.
 * - Keeps peer verdicts strictly sealed until ALL 3 seats have submitted.
 * - Enforces that `p0_block` verdicts include at least one P0 finding with evidence.
 */
export function submitBlindReviewVerdict(
  round: BlindReviewRound,
  input: SubmitBlindVerdictInput,
): BlindReviewRound {
  if (round.status === 'superseded_by_revision') {
    throw new BlindReviewError(
      'ROUND_SUPERSEDED',
      `Blind review round "${round.roundId}" was superseded by a newer artifact revision`,
      409,
    );
  }

  const seat = round.seats[input.seatId];
  if (!seat) {
    throw new BlindReviewError(
      'INVALID_SEAT_ID',
      `Unknown blind review seat: ${input.seatId}`,
      422,
    );
  }
  if (seat.reviewerActorId !== input.reviewerActorId) {
    throw new BlindReviewError(
      'SEAT_ACTOR_MISMATCH',
      `Actor "${input.reviewerActorId}" is not assigned to seat ${input.seatId}`,
      403,
    );
  }
  if (seat.status === 'submitted') {
    throw new BlindReviewError(
      'SEAT_ALREADY_SUBMITTED',
      `Seat ${input.seatId} has already submitted an immutable verdict for round "${round.roundId}"`,
      409,
    );
  }
  if (
    input.artifactVersion !== round.artifactVersion ||
    input.artifactSha8 !== round.artifactSha8
  ) {
    throw new BlindReviewError(
      'ARTIFACT_PIN_MISMATCH',
      `Verdict pinned to v${input.artifactVersion}/${input.artifactSha8} does not match round v${round.artifactVersion}/${round.artifactSha8}`,
      412,
    );
  }
  if (!input.rationale.trim()) {
    throw new BlindReviewError(
      'RATIONALE_REQUIRED',
      'Blind review verdict requires a non-empty rationale',
      422,
    );
  }

  const findings: BlindReviewFinding[] = (input.findings ?? []).map((f) => ({
    findingId: makeId('fnd'),
    severity: f.severity,
    summary: f.summary.trim(),
    evidenceRef: f.evidenceRef.trim(),
    disposition: 'open',
    dispositionByActorId: null,
    dispositionRationale: null,
    disposedAt: null,
  }));

  if (
    input.verdict === 'p0_block' &&
    !findings.some((f) => f.severity === 'P0')
  ) {
    throw new BlindReviewError(
      'P0_FINDING_REQUIRED',
      'A p0_block verdict must include at least one P0 finding with evidence',
      422,
    );
  }

  const ts = nowIso(input.now);
  const next: BlindReviewRound = structuredClone(round);
  const nextSeat = next.seats[input.seatId];
  nextSeat.status = 'submitted';
  nextSeat.submittedAt = ts;
  nextSeat.actualModel = input.actualModel?.trim() || 'unknown';
  nextSeat.verdict = input.verdict;
  nextSeat.rationale = input.rationale.trim();
  nextSeat.findings = findings;
  nextSeat.usageCostCents = input.usageCostCents ?? null;

  const allSubmitted = BLIND_REVIEW_SEATS.every(
    (s) => next.seats[s].status === 'submitted',
  );
  if (allSubmitted) {
    next.status = 'revealed';
    next.revealedAt = ts;
  }

  recordRoundUpdate(round, next);
  return next;
}

/**
 * Returns a strictly isolated view for a seat:
 * - A round without a reveal timestamp keeps peer receipts sealed, including after revision.
 * - Once all 3 seats submit (`revealed`), all 3 independent receipts and the evaluation are exposed.
 */
export function getBlindReviewViewForSeat(
  round: BlindReviewRound,
  viewerSeatId: BlindReviewSeatId,
): BlindReviewSeatView {
  const isRevealed = round.revealedAt !== null;
  const peerSeats = BLIND_REVIEW_SEATS.filter((s) => s !== viewerSeatId);

  const peers: BlindReviewSeatView['peers'] = peerSeats.map((seatId) => {
    const peer = round.seats[seatId];
    if (!isRevealed || peer.status !== 'submitted') {
      return {
        seatId,
        focus: peer.focus,
        submitted: peer.status === 'submitted',
        sealed: true as const,
      };
    }
    return {
      seatId,
      focus: peer.focus,
      submitted: true as const,
      sealed: false as const,
      actualModel: peer.actualModel,
      verdict: peer.verdict!,
      rationale: peer.rationale!,
      findings: structuredClone(peer.findings),
    };
  });

  return {
    roundId: round.roundId,
    workItemId: round.workItemId,
    roundNumber: round.roundNumber,
    artifactVersion: round.artifactVersion,
    artifactSha8: round.artifactSha8,
    artifactSha256: round.artifactSha256,
    sanitizedArtifactSummary: round.sanitizedArtifactSummary,
    viewerSeatId,
    roundStatus: round.status,
    peerVerdictsHidden: !isRevealed,
    ownSeat: structuredClone(round.seats[viewerSeatId]),
    peers,
    evaluation: isRevealed ? evaluateBlindReviewOutcome(round) : null,
  };
}

function reviewModelFamily(actualModel: string): string {
  const model = actualModel.toLowerCase().split('/').at(-1)!
    .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|v\d+(?:\.\d+)*)$/, '');
  return model.match(/^(?:gpt|gemini|qwen|llama)-?\d+(?=[.\-]|$)/)?.[0] ?? model;
}

/**
 * Evaluates the 3-seat blind review round:
 * - NEVER merges by majority vote (2:1 approve with 1 P0 -> BLOCKED).
 * - Missing even 1 seat -> incomplete (mergeAllowed: false).
 * - Open P0 finding -> blocked_by_p0 (mergeAllowed: false).
 * - Unresolved disagreement -> disagreement_requires_arbitration (mergeAllowed: false).
 * - Even 3/3 unanimous approval -> autoExecutionAllowed: false.
 */
export function evaluateBlindReviewOutcome(
  round: BlindReviewRound,
): BlindReviewEvaluation {
  const submittedSeats = BLIND_REVIEW_SEATS.filter(
    (s) => round.seats[s].status === 'submitted',
  );
  const missingSeatIds = BLIND_REVIEW_SEATS.filter(
    (s) => round.seats[s].status !== 'submitted',
  );
  const allSeatsSubmitted = missingSeatIds.length === 0;

  let approveCount = 0;
  let requestChangesCount = 0;
  let p0BlockCount = 0;
  const openP0FindingIds: string[] = [];
  const openNonP0FindingIds: string[] = [];
  const actualModels: string[] = [];

  for (const seatId of submittedSeats) {
    const seat = round.seats[seatId];
    if (seat.verdict === 'approve') approveCount += 1;
    if (seat.verdict === 'request_changes') requestChangesCount += 1;
    if (seat.verdict === 'p0_block') p0BlockCount += 1;
    actualModels.push(seat.actualModel);

    for (const f of seat.findings) {
      if (f.severity === 'P0' && f.disposition !== 'rejected_with_reason') {
        openP0FindingIds.push(f.findingId);
      } else if (f.severity !== 'P0' && f.disposition === 'open') {
        openNonP0FindingIds.push(f.findingId);
      }
    }
  }

  const distinctActualModels = Array.from(new Set(actualModels)).sort((a, b) =>
    a.localeCompare(b),
  );
  const knownFamilies = actualModels.map(reviewModelFamily).filter((family) => family && family !== 'unknown');
  const sameModelIndependentRuns = new Set(knownFamilies).size < knownFamilies.length;

  const blockingReasons: string[] = [];
  if (!allSeatsSubmitted) {
    blockingReasons.push(
      `三席盲审未齐（缺席：${missingSeatIds.join(', ')}），禁止提前合并`,
    );
  }
  if (p0BlockCount > 0 || openP0FindingIds.length > 0) {
    blockingReasons.push(
      `存在 ${Math.max(p0BlockCount, openP0FindingIds.length)} 项 P0 阻断风险，严禁按多数票覆盖（须修订重审）`,
    );
  }
  if (requestChangesCount > 0 || openNonP0FindingIds.length > 0) {
    blockingReasons.push(
      `存在 ${requestChangesCount} 席修订意见 / ${openNonP0FindingIds.length} 项未裁决分歧`,
    );
  }

  let status: BlindReviewOutcomeStatus;
  let mergeAllowed = false;

  if (!allSeatsSubmitted) {
    status = 'incomplete';
    mergeAllowed = false;
  } else if (p0BlockCount > 0 || openP0FindingIds.length > 0) {
    // Hard invariant: ANY P0 blocks merge; majority vote NEVER overrides P0
    status = 'blocked_by_p0';
    mergeAllowed = false;
  } else if (requestChangesCount > 0 || openNonP0FindingIds.length > 0) {
    status = 'disagreement_requires_arbitration';
    mergeAllowed = false;
  } else {
    status = 'unanimous_plan_approved_no_auto_exec';
    mergeAllowed = true;
  }

  return {
    status,
    allSeatsSubmitted,
    submittedSeatCount: submittedSeats.length,
    missingSeatIds,
    approveCount,
    requestChangesCount,
    p0BlockCount,
    openP0FindingIds,
    mergeAllowed,
    majorityVoteForbidden: true,
    majorityVoteBlocked: approveCount >= 2 && !mergeAllowed,
    autoExecutionAllowed: false,
    sameModelIndependentRuns,
    distinctActualModels,
    blockingReasons,
  };
}

/**
 * US-101: Record human arbitration disposition on a specific finding after all 3 seats reveal.
 * Note: Even if a P0 finding is adopted or evidence-requested, merge remains blocked until
 * a fresh revision round is reviewed and cleared!
 */
export function arbitrateBlindReviewFinding(
  round: BlindReviewRound,
  params: {
    findingId: string;
    actorId: string;
    disposition: 'adopted' | 'evidence_requested' | 'rejected_with_reason';
    rationale: string;
    now?: string;
  },
): BlindReviewRound {
  if (round.status !== 'revealed') {
    throw new BlindReviewError(
      'ROUND_NOT_REVEALED',
      'Cannot arbitrate findings before all 3 blind review seats have submitted and revealed',
      409,
    );
  }
  if (!params.rationale.trim()) {
    throw new BlindReviewError(
      'DISPOSITION_RATIONALE_REQUIRED',
      'Arbitration disposition requires an explicit rationale',
      422,
    );
  }

  const ts = nowIso(params.now);
  const next: BlindReviewRound = structuredClone(round);
  let found = false;

  for (const seatId of BLIND_REVIEW_SEATS) {
    const finding = next.seats[seatId].findings.find(
      (f) => f.findingId === params.findingId,
    );
    if (finding) {
      finding.disposition = params.disposition;
      finding.dispositionByActorId = params.actorId;
      finding.dispositionRationale = params.rationale.trim();
      finding.disposedAt = ts;
      found = true;
      break;
    }
  }

  if (!found) {
    throw new BlindReviewError(
      'FINDING_NOT_FOUND',
      `Blind review finding not found: ${params.findingId}`,
      422,
    );
  }

  recordRoundUpdate(round, next);
  return next;
}

/**
 * US-101 & US-092: Launch a fresh blind review round when artifact is revised (e.g. V1 -> V2).
 * - Marks previous round `superseded_by_revision`.
 * - Enforces strictly advancing artifactVersion and changed sha256.
 * - Old V1 verdicts NEVER count as V2 sign-off; all 3 seats start fresh & sealed.
 */
export function startFreshRevisionReviewRound(
  previousRound: BlindReviewRound,
  params: {
    newArtifactVersion: number;
    newArtifactSha256: string;
    sanitizedArtifactSummary: string;
    versionDiffSummary: string;
    reReviewScope: string[];
    now?: string;
  },
): {
  supersededRound: BlindReviewRound;
  freshRound: BlindReviewRound;
} {
  if (params.newArtifactVersion <= previousRound.artifactVersion) {
    throw new BlindReviewError(
      'REVISION_VERSION_MUST_ADVANCE',
      `New artifact version (${params.newArtifactVersion}) must strictly exceed previous version (${previousRound.artifactVersion})`,
      422,
    );
  }
  if (params.newArtifactSha256 === previousRound.artifactSha256) {
    throw new BlindReviewError(
      'REVISION_DIGEST_UNCHANGED',
      'Revision round requires a changed artifact SHA-256 digest',
      422,
    );
  }

  const ts = nowIso(params.now);
  const supersededRound: BlindReviewRound = {
    ...structuredClone(previousRound),
    status: 'superseded_by_revision',
    supersededAt: ts,
  };

  const freshRound = createBlindReviewRound({
    workItemId: previousRound.workItemId,
    tenantId: previousRound.tenantId,
    projectId: previousRound.projectId,
    artifactId: previousRound.artifactId,
    artifactVersion: params.newArtifactVersion,
    artifactSha256: params.newArtifactSha256,
    sanitizedArtifactSummary: params.sanitizedArtifactSummary,
    authorActorId: previousRound.authorActorId,
    authorBotId: previousRound.authorBotId,
    seats: {
      RV1: {
        reviewerActorId: previousRound.seats.RV1.reviewerActorId,
        reviewerBotId: previousRound.seats.RV1.reviewerBotId,
        claimedModel: previousRound.seats.RV1.claimedModel,
      },
      RV2: {
        reviewerActorId: previousRound.seats.RV2.reviewerActorId,
        reviewerBotId: previousRound.seats.RV2.reviewerBotId,
        claimedModel: previousRound.seats.RV2.claimedModel,
      },
      RV3: {
        reviewerActorId: previousRound.seats.RV3.reviewerActorId,
        reviewerBotId: previousRound.seats.RV3.reviewerBotId,
        claimedModel: previousRound.seats.RV3.claimedModel,
      },
    },
    roundNumber: previousRound.roundNumber + 1,
    previousRoundId: previousRound.roundId,
    versionDiffSummary: params.versionDiffSummary,
    reReviewScope: params.reReviewScope,
    now: ts,
  });

  if (previousRound.status !== 'superseded_by_revision') {
    recordRoundUpdate(previousRound, supersededRound);
  }
  return { supersededRound, freshRound };
}

/**
 * Checks whether a given review round is valid as sign-off for a specific artifact version/sha8.
 */
export function isRoundValidSignOffForVersion(
  round: BlindReviewRound,
  artifactVersion: number,
  artifactSha8: string,
): boolean {
  if (round.status !== 'revealed') return false;
  if (
    round.validForArtifactVersion !== artifactVersion ||
    round.artifactSha8 !== artifactSha8
  ) {
    return false;
  }
  return evaluateBlindReviewOutcome(round).mergeAllowed;
}

interface RoundUpdate {
  source: BlindReviewRound;
  before: BlindReviewRound;
  after: BlindReviewRound;
  prior: RoundUpdate | undefined;
}

const roundUpdates = new WeakMap<BlindReviewRound, RoundUpdate>();
const savedRoundOrigins = new WeakMap<BlindReviewRound, WeakSet<BlindReviewRound>>();

function recordRoundUpdate(source: BlindReviewRound, result: BlindReviewRound): void {
  const prior = roundUpdates.get(source);
  roundUpdates.set(result, {
    source,
    before: structuredClone(source),
    after: structuredClone(result),
    prior: prior && isDeepStrictEqual(source, prior.after) ? prior : undefined,
  });
}

function recordSavedRoundOrigin(view: BlindReviewRound, stored: BlindReviewRound): void {
  let origins = savedRoundOrigins.get(view);
  if (!origins) {
    origins = new WeakSet();
    savedRoundOrigins.set(view, origins);
  }
  origins.add(stored);
}

function copySavedRound(stored: BlindReviewRound): BlindReviewRound {
  const view = structuredClone(stored);
  recordSavedRoundOrigin(view, stored);
  return view;
}

function updateStartsAt(update: RoundUpdate | undefined, stored: BlindReviewRound): boolean {
  for (let step = update; step; step = step.prior) {
    // Internal object identity distinguishes equal-looking states across saves.
    if (savedRoundOrigins.get(step.source)?.has(stored) && isDeepStrictEqual(step.before, stored)) {
      return true;
    }
  }
  return false;
}

/**
 * Stateful Blind Review Service (used by API routes).
 */
export class BlindReviewService {
  private readonly rounds = new Map<string, BlindReviewRound>();

  saveRound(round: BlindReviewRound): BlindReviewRound {
    const next = structuredClone(round);
    const current = this.rounds.get(next.roundId);
    if (current && isDeepStrictEqual(current, next)) return copySavedRound(current);

    const update = roundUpdates.get(round);
    if (
      (update && !isDeepStrictEqual(update.after, next))
      || (current && (
        current.status === 'superseded_by_revision' || !updateStartsAt(update, current)
      ))
    ) {
      throw new BlindReviewError(
        'ROUND_SAVE_CONFLICT',
        `Blind review round "${next.roundId}" differs from its stored state without a valid update`,
        409,
      );
    }

    this.rounds.set(next.roundId, next);
    recordSavedRoundOrigin(round, next);
    return copySavedRound(next);
  }

  getRound(roundId: string): BlindReviewRound | null {
    const r = this.rounds.get(roundId);
    return r ? copySavedRound(r) : null;
  }

  listRoundsForWorkItem(tenantId: string, workItemId: string): BlindReviewRound[] {
    const out: BlindReviewRound[] = [];
    for (const r of this.rounds.values()) {
      if (r.tenantId === tenantId && r.workItemId === workItemId) {
        out.push(copySavedRound(r));
      }
    }
    return out.sort((a, b) => a.roundNumber - b.roundNumber);
  }

  getLatestRoundForWorkItem(
    tenantId: string,
    workItemId: string,
  ): BlindReviewRound | null {
    const all = this.listRoundsForWorkItem(tenantId, workItemId);
    return all.length > 0 ? all[all.length - 1]! : null;
  }

  clear(): void {
    this.rounds.clear();
  }
}

declare global {
  var __opcorbitBlindReviewService: BlindReviewService | undefined;
}

export function getBlindReviewService(): BlindReviewService {
  if (!globalThis.__opcorbitBlindReviewService) {
    globalThis.__opcorbitBlindReviewService = new BlindReviewService();
  }
  return globalThis.__opcorbitBlindReviewService;
}

export function resetBlindReviewService(): BlindReviewService {
  globalThis.__opcorbitBlindReviewService = new BlindReviewService();
  return globalThis.__opcorbitBlindReviewService;
}
