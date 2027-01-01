import {
  ActorIdSchema,
  SmeSeparationOfDutiesSchema,
  type SmeSeparationOfDuties,
} from '@contracts/index';
import { isPolicyIdentifier } from './policy-names';
import { parseTimestampMs, PolicyTimestampSchema } from './timestamps';

export interface ConfirmationStepRecord {
  confirmationId: string;
  actorId: string;
  stage: 1 | 2;
  actionSummary: string;
  confirmedAt: string;
}

export interface EvaluateSmeSodInput {
  approverActorId: string;
  reviewerActorId: string;
  /**
   * Explicit tenant/workspace opt-in flag for SME single-person self-review mode.
   * Defaults to false (two distinct people required).
   */
  smeSinglePersonModeEnabled: boolean;
  /**
   * Caller's explicit opt-in request for single-person mode on this release/acceptance.
   */
  requestSinglePersonSelfReview?: boolean;
  singlePersonModeOptInAt: string | null;
  stage1Confirmation: ConfirmationStepRecord;
  stage2Confirmation: ConfirmationStepRecord;
  /** Trusted identity and expiry data for approvals backed by a separate context. */
  approvalContext?: {
    approverPrincipalId: string;
    reviewerPrincipalId: string;
    expiresAt: string;
    now?: string;
  };
  /**
   * Optional minimum separation between confirmation stage 1 and stage 2 (ms).
   * Defaults to 1ms (strictly sequential: stage2 > stage1).
   */
  minConfirmationSeparationMs?: number;
}

export type SmeSodDenialCode =
  | 'SEPARATION_OF_DUTIES_VIOLATION'
  | 'SINGLE_PERSON_MODE_NOT_OPTED_IN'
  | 'SINGLE_PERSON_OPT_IN_TIMESTAMP_MISSING'
  | 'INVALID_CONFIRMATION_STAGES'
  | 'CONFIRMATIONS_NOT_INDEPENDENT'
  | 'CONFIRMATIONS_NOT_SEQUENTIAL'
  | 'CONFIRMATION_ACTOR_MISMATCH'
  | 'INVALID_APPROVAL_CONTEXT'
  | 'SOD_SCHEMA_INVALID';

export type EvaluateSmeSodResult =
  | {
      allowed: true;
      mode: 'two_person' | 'single_person_self_review';
      record: SmeSeparationOfDuties;
      auditTrail: {
        selfReviewMarker: boolean;
        stage1ConfirmationId: string;
        stage2ConfirmationId: string;
        confirmationSeparationMs: number;
      };
    }
  | {
      allowed: false;
      code: SmeSodDenialCode;
      message: string;
    };

function isActionSummary(value: unknown): boolean {
  return typeof value === 'string' && isPolicyIdentifier(value.normalize('NFC').replaceAll(' ', ''));
}

/**
 * G06 SME Separation of Duties Evaluator:
 * - Default policy requires two distinct people (approverActorId !== reviewerActorId).
 * - Explicit `single_person_self_review` mode requires tenant opt-in AND explicit
 *   opt-in timestamp, forces `selfReviewMarker: true`, and enforces two sequential,
 *   independent confirmation step records (distinct confirmationIds and stage2 > stage1)
 *   before release or acceptance can proceed.
 */
export function evaluateSmeSeparationOfDuties(
  input: EvaluateSmeSodInput,
): EvaluateSmeSodResult {
  const { stage1Confirmation, stage2Confirmation, approvalContext } = input;
  const wantsSinglePerson = input.requestSinglePersonSelfReview === true;

  // Validate confirmation stage structure first
  if (
    stage1Confirmation?.stage !== 1 ||
    stage2Confirmation?.stage !== 2
  ) {
    return {
      allowed: false,
      code: 'INVALID_CONFIRMATION_STAGES',
      message:
        'SME confirmation requires stage 1 followed by stage 2 step records',
    };
  }

  if (
    !isPolicyIdentifier(stage1Confirmation.confirmationId) ||
    !isPolicyIdentifier(stage2Confirmation.confirmationId) ||
    stage1Confirmation.confirmationId === stage2Confirmation.confirmationId
  ) {
    return {
      allowed: false,
      code: 'CONFIRMATIONS_NOT_INDEPENDENT',
      message:
        'Stage 1 and Stage 2 confirmations must be two independent records with distinct confirmationIds',
    };
  }

  if (
    !isActionSummary(stage1Confirmation.actionSummary) ||
    !isActionSummary(stage2Confirmation.actionSummary)
  ) {
    return {
      allowed: false,
      code: 'INVALID_CONFIRMATION_STAGES',
      message: 'Both confirmation stages must record non-empty action summaries',
    };
  }

  const confirmationStage1At = PolicyTimestampSchema.safeParse(stage1Confirmation.confirmedAt).data;
  const confirmationStage2At = PolicyTimestampSchema.safeParse(stage2Confirmation.confirmedAt).data;
  const t1 = confirmationStage1At === undefined ? NaN : Date.parse(confirmationStage1At);
  const t2 = confirmationStage2At === undefined ? NaN : Date.parse(confirmationStage2At);
  const minSep = Math.max(1, input.minConfirmationSeparationMs ?? 1);
  if (!Number.isFinite(t1) || !Number.isFinite(t2) || !Number.isFinite(minSep) || t2 - t1 < minSep) {
    return {
      allowed: false,
      code: 'CONFIRMATIONS_NOT_SEQUENTIAL',
      message: `Stage 2 confirmation must strictly follow Stage 1 by at least ${minSep}ms`,
    };
  }

  if (stage1Confirmation.actorId !== input.approverActorId) {
    return {
      allowed: false,
      code: 'CONFIRMATION_ACTOR_MISMATCH',
      message: 'Stage 1 confirmation actorId must match approverActorId',
    };
  }

  if (stage2Confirmation.actorId !== input.reviewerActorId) {
    return {
      allowed: false,
      code: 'CONFIRMATION_ACTOR_MISMATCH',
      message: 'Stage 2 confirmation actorId must match reviewerActorId',
    };
  }

  if (approvalContext !== undefined) {
    const nowMs = approvalContext?.now === undefined ? Date.now() : parseTimestampMs(approvalContext.now);
    const expiresMs = parseTimestampMs(approvalContext?.expiresAt);
    if (!approvalContext ||
      !ActorIdSchema.safeParse(approvalContext.approverPrincipalId).success ||
      !ActorIdSchema.safeParse(approvalContext.reviewerPrincipalId).success ||
      !Number.isFinite(nowMs) || !Number.isFinite(expiresMs) || t2 > nowMs || nowMs >= expiresMs) {
      return { allowed: false, code: 'INVALID_APPROVAL_CONTEXT', message: 'Approval context must identify both principals and be current' };
    }
  }
  const samePerson = input.approverActorId === input.reviewerActorId ||
    (approvalContext !== undefined && approvalContext.approverPrincipalId === approvalContext.reviewerPrincipalId);

  if (samePerson || wantsSinglePerson) {
    if (input.smeSinglePersonModeEnabled !== true || !wantsSinglePerson) {
      return {
        allowed: false,
        code: samePerson
          ? 'SEPARATION_OF_DUTIES_VIOLATION'
          : 'SINGLE_PERSON_MODE_NOT_OPTED_IN',
        message:
          'Default SME Separation of Duties requires distinct approver and reviewer; single-person self-review requires explicit tenant and action opt-in',
      };
    }

    if (!input.singlePersonModeOptInAt) {
      return {
        allowed: false,
        code: 'SINGLE_PERSON_OPT_IN_TIMESTAMP_MISSING',
        message:
          'Single-person self-review mode requires explicit singlePersonModeOptInAt timestamp',
      };
    }

    const singlePersonModeOptInAt = PolicyTimestampSchema.safeParse(input.singlePersonModeOptInAt).data;
    const optInMs = singlePersonModeOptInAt === undefined ? NaN : Date.parse(singlePersonModeOptInAt);
    if (!Number.isFinite(optInMs) || optInMs > t1) {
      return {
        allowed: false,
        code: 'SINGLE_PERSON_OPT_IN_TIMESTAMP_MISSING',
        message:
          'singlePersonModeOptInAt must be a valid timestamp at or before Stage 1 confirmation',
      };
    }

    const parsed = SmeSeparationOfDutiesSchema.safeParse({
      approverActorId: input.approverActorId,
      reviewerActorId: input.reviewerActorId,
      smeSinglePersonMode: true,
      selfReviewMarker: true,
      singlePersonModeOptInAt,
      confirmationStage1At,
      confirmationStage2At,
    });

    if (!parsed.success) {
      return {
        allowed: false,
        code: 'SOD_SCHEMA_INVALID',
        message:
          parsed.error.issues[0]?.message ??
          'Single-person SME SoD record failed contract validation',
      };
    }

    return {
      allowed: true,
      mode: 'single_person_self_review',
      record: parsed.data,
      auditTrail: {
        selfReviewMarker: true,
        stage1ConfirmationId: stage1Confirmation.confirmationId,
        stage2ConfirmationId: stage2Confirmation.confirmationId,
        confirmationSeparationMs: t2 - t1,
      },
    };
  }

  // Default two-person mode (approverActorId !== reviewerActorId)
  const parsed = SmeSeparationOfDutiesSchema.safeParse({
    approverActorId: input.approverActorId,
    reviewerActorId: input.reviewerActorId,
    smeSinglePersonMode: false,
    selfReviewMarker: false,
    singlePersonModeOptInAt: null,
    confirmationStage1At,
    confirmationStage2At,
  });

  if (!parsed.success) {
    return {
      allowed: false,
      code: 'SOD_SCHEMA_INVALID',
      message:
        parsed.error.issues[0]?.message ??
        'Two-person SME SoD record failed contract validation',
    };
  }

  return {
    allowed: true,
    mode: 'two_person',
    record: parsed.data,
    auditTrail: {
      selfReviewMarker: false,
      stage1ConfirmationId: stage1Confirmation.confirmationId,
      stage2ConfirmationId: stage2Confirmation.confirmationId,
      confirmationSeparationMs: t2 - t1,
    },
  };
}
