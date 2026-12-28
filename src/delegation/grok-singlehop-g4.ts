import { createHash, randomUUID } from 'node:crypto';
import {
  ControlledSingleHopQaSchema,
  type ControlledSingleHopQa,
} from '@contracts/specialized-w4';
import {
  ActorIdSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  TenantIdSchema,
} from '@contracts/identity';

/**
 * Wave 4 Slot 2 (`S` · `US-153` `G4`) — Controlled Antigravity -> Grok Bot Single-Hop Q&A Adapter.
 *
 * Enforces ALL RC3 / G4 invariants:
 * - Single-hop only (`hopCount: 1`), bound to stable `singleQuestionId`, independent `attemptId`,
 *   monotonic `attemptEpoch`, `targetBot: 'grok_bot'`, `returnAnchor`, and `inputDigestSha256`.
 * - Wrong-ID / mismatched question/correlation ID isolated & rejected (`WRONG_QUESTION_ID_ISOLATED`)
 *   without consuming the active delegation.
 * - Stale previous attempt returning first CANNOT consume a newer delegation (`STALE_ATTEMPT_ISOLATED`).
 * - One-time adoption (`adoptedOnce: true`, `adoptionCount: 1`): second adopt rejected (`ALREADY_ADOPTED`).
 * - Zero callback (`callbackAllowed: false`) & NO 5th execution path (`isExecutionPath: false`,
 *   `fifthExecutionPathForbidden: true`, cannot dispatch tools, cannot chain/re-dispatch).
 * - Answers return strictly as pending judgment material (`pending_judgment_material_only`).
 */

export type SingleHopChannelMode = 'synthetic_simulation' | 'manual_candidate';

export interface SingleHopReturnAnchor {
  projectId: string;
  threadId: string;
  messageId?: string;
  sectionAnchor?: string;
}

export type SingleHopLifecycleStage =
  | 'submitted'
  | 'target_accepted'
  | 'answer_received'
  | 'adopted_once'
  | 'superseded';

export interface SingleHopStatusTimelineEntry {
  stage: SingleHopLifecycleStage;
  label: string;
  timestamp: string;
  detail: string;
}

export interface SingleHopAnswerPayload {
  answerId: string;
  responseQuestionId: string;
  responseCorrelationId: string;
  responseAttemptId: string;
  responderBot: 'grok_bot';
  answerText: string;
  citations: string[];
  materialDisposition: 'pending_judgment_material_only';
  receivedAt: string;
}

export interface IsolatedSingleHopEvent {
  eventId: string;
  tenantId: string;
  projectId: string;
  singleQuestionId: string;
  qaId: string;
  reasonCode:
    | 'WRONG_QUESTION_ID_ISOLATED'
    | 'STALE_ATTEMPT_ISOLATED'
    | 'CALLBACK_FORBIDDEN'
    | 'FIFTH_EXECUTION_PATH_FORBIDDEN'
    | 'RE_DISPATCH_FORBIDDEN';
  requestedCorrelationId: string;
  receivedCorrelationId: string;
  receivedQuestionId: string;
  receivedAttemptId: string | null;
  consumedActiveDelegation: false;
  contractSnapshot: ControlledSingleHopQa | null;
  detail: string;
  recordedAt: string;
}

export interface GrokSingleHopRecord {
  qaId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  singleQuestionId: string;
  attemptId: string;
  attemptEpoch: number;
  requestedCorrelationId: string;
  sourceAgent: 'antigravity';
  targetBot: 'grok_bot';
  returnAnchor: SingleHopReturnAnchor;
  questionPrompt: string;
  inputDigestSha256: string;
  channelMode: SingleHopChannelMode;
  hopCount: 1;
  callbackAllowed: false;
  isExecutionPath: false;
  fifthExecutionPathForbidden: true;
  toolDispatchAllowed: false;
  reDispatchAllowed: false;
  stage: SingleHopLifecycleStage;
  statusTimeline: SingleHopStatusTimelineEntry[];
  answer: SingleHopAnswerPayload | null;
  adoptedOnce: boolean;
  adoptionCount: 0 | 1;
  adoptedAt: string | null;
  adoptedByActorId: string | null;
  supersededByQaId: string | null;
  contractRecord: ControlledSingleHopQa | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface SubmitSingleHopQuestionInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  singleQuestionId: string;
  targetBot?: string;
  returnAnchor: SingleHopReturnAnchor;
  questionPrompt: string;
  channelMode?: SingleHopChannelMode;
  /**
   * Explicitly forbidden guard inputs (fail closed if set):
   */
  hopCount?: number;
  callbackAllowed?: boolean;
  callbackUrl?: string;
  isExecutionPath?: boolean;
  allowToolDispatch?: boolean;
  allowReDispatch?: boolean;
  chainedTargetBot?: string;
  realLiveTransferWithoutProof?: boolean;
  now?: string;
}

export interface MarkTargetAcceptedInput {
  tenantId: string;
  qaId: string;
  responderBot?: string;
  targetReceiptId?: string;
  now?: string;
}

export interface ReceiveSingleHopAnswerInput {
  tenantId: string;
  qaId: string;
  responseQuestionId: string;
  responseCorrelationId: string;
  responseAttemptId?: string;
  responderBot: string;
  answerText: string;
  citations?: string[];
  /**
   * Forbidden side-effect attempts inside a response payload:
   */
  requestedToolCalls?: Array<{ toolName: string; args?: Record<string, unknown> }>;
  callbackUrl?: string;
  reDispatchTargetBot?: string;
  now?: string;
}

export interface AdoptSingleHopAnswerInput {
  tenantId: string;
  qaId: string;
  actorId: string;
  returnAnchorThreadId?: string;
  now?: string;
}

export type GrokSingleHopErrorCode =
  | 'WRONG_QUESTION_ID_ISOLATED'
  | 'STALE_ATTEMPT_ISOLATED'
  | 'ALREADY_ADOPTED'
  | 'CALLBACK_FORBIDDEN'
  | 'FIFTH_EXECUTION_PATH_FORBIDDEN'
  | 'RE_DISPATCH_FORBIDDEN'
  | 'INVALID_TARGET_BOT'
  | 'UNVERIFIED_REAL_TRANSFER_FORBIDDEN'
  | 'QUESTION_NOT_FOUND'
  | 'ANSWER_NOT_READY'
  | 'RETURN_ANCHOR_MISMATCH';

export class GrokSingleHopG4Error extends Error {
  readonly code: GrokSingleHopErrorCode;
  readonly httpStatus: 403 | 404 | 409 | 422;
  readonly details?: Record<string, unknown>;

  constructor(
    code: GrokSingleHopErrorCode,
    message: string,
    httpStatus: 403 | 404 | 409 | 422,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'GrokSingleHopG4Error';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export function computeSingleHopInputDigest(
  singleQuestionId: string,
  questionPrompt: string,
): string {
  return createHash('sha256')
    .update(`${singleQuestionId}\n${questionPrompt}`, 'utf8')
    .digest('hex');
}

export class GrokSingleHopG4Adapter {
  private readonly recordsByQaId = new Map<string, GrokSingleHopRecord>();
  private readonly activeQaIdByQuestionKey = new Map<string, string>();
  private readonly epochByQuestionKey = new Map<string, number>();
  private readonly isolatedEvents: IsolatedSingleHopEvent[] = [];
  private readonly tenantVersions = new Map<string, number>();

  private questionKey(tenantId: string, singleQuestionId: string): string {
    return `${tenantId}::${singleQuestionId}`;
  }

  getTenantVersion(tenantId: string): number {
    return this.tenantVersions.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.tenantVersions.set(tenantId, next);
    return next;
  }

  private recordIsolatedEvent(event: Omit<IsolatedSingleHopEvent, 'eventId'>): IsolatedSingleHopEvent {
    const full: IsolatedSingleHopEvent = {
      eventId: `iso_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      ...event,
    };
    this.isolatedEvents.push(full);
    return full;
  }

  /**
   * Submits a controlled single-hop question from Antigravity to Grok Bot (`US-153`).
   * If an earlier attempt already exists for the same `singleQuestionId`, the older attempt is
   * superseded and a brand-new monotonic `attemptEpoch` + `attemptId` + `requestedCorrelationId`
   * becomes active so any late/stale return from the older attempt CANNOT consume this delegation.
   */
  submitSingleHopQuestion(
    input: SubmitSingleHopQuestionInput,
  ): { record: GrokSingleHopRecord; version: number } {
    TenantIdSchema.parse(input.tenantId);
    ProjectIdSchema.parse(input.projectId);
    ActorIdSchema.parse(input.actorId);

    const now = input.now ?? new Date().toISOString();
    IsoTimestampSchema.parse(now);

    if (input.returnAnchor.projectId !== input.projectId) {
      throw new GrokSingleHopG4Error(
        'RETURN_ANCHOR_MISMATCH',
        'returnAnchor.projectId must match request projectId',
        422,
      );
    }

    // Strict G4 / RC3 boundary checks (fail closed)
    if (input.callbackAllowed === true || (input.callbackUrl && input.callbackUrl.trim().length > 0)) {
      throw new GrokSingleHopG4Error(
        'CALLBACK_FORBIDDEN',
        'CALLBACK_FORBIDDEN: Controlled single-hop Q&A strictly enforces callbackAllowed=false (US-153)',
        403,
      );
    }

    if (input.isExecutionPath === true || input.allowToolDispatch === true) {
      throw new GrokSingleHopG4Error(
        'FIFTH_EXECUTION_PATH_FORBIDDEN',
        'FIFTH_EXECUTION_PATH_FORBIDDEN: Grok single-hop Q&A is NOT a 5th execution path (isExecutionPath=false) and cannot dispatch tools (US-153)',
        403,
      );
    }

    if (
      input.allowReDispatch === true ||
      (input.hopCount !== undefined && input.hopCount !== 1) ||
      (input.chainedTargetBot && input.chainedTargetBot.trim().length > 0)
    ) {
      throw new GrokSingleHopG4Error(
        'RE_DISPATCH_FORBIDDEN',
        'RE_DISPATCH_FORBIDDEN: Controlled single-hop Q&A enforces hopCount=1 with zero chaining or re-dispatch (US-153)',
        403,
      );
    }

    const targetBot = input.targetBot ?? 'grok_bot';
    if (targetBot !== 'grok_bot') {
      throw new GrokSingleHopG4Error(
        'INVALID_TARGET_BOT',
        `INVALID_TARGET_BOT: Single-hop Q&A only targets "grok_bot" (received "${targetBot}")`,
        422,
      );
    }

    if (input.realLiveTransferWithoutProof === true) {
      throw new GrokSingleHopG4Error(
        'UNVERIFIED_REAL_TRANSFER_FORBIDDEN',
        'UNVERIFIED_REAL_TRANSFER_FORBIDDEN: Real external transfer is forbidden without verified integration proof; use synthetic_simulation or manual_candidate (US-153)',
        403,
      );
    }

    const qKey = this.questionKey(input.tenantId, input.singleQuestionId);
    const prevActiveQaId = this.activeQaIdByQuestionKey.get(qKey);
    const nextAttemptEpoch = (this.epochByQuestionKey.get(qKey) ?? 0) + 1;

    const qaId = `gqa_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const attemptId = `att_${nextAttemptEpoch}_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const requestedCorrelationId = `corr_${input.singleQuestionId}_e${nextAttemptEpoch}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;

    if (prevActiveQaId) {
      const prev = this.recordsByQaId.get(prevActiveQaId);
      if (prev && prev.stage !== 'adopted_once') {
        prev.stage = 'superseded';
        prev.supersededByQaId = qaId;
        prev.updatedAt = now;
        prev.statusTimeline.push({
          stage: 'superseded',
          label: '已被新委托代次替代',
          timestamp: now,
          detail: `Superseded by attemptEpoch=${nextAttemptEpoch} (${qaId}); late returns will be isolated`,
        });
      }
    }

    const nextVersion = this.bumpTenantVersion(input.tenantId);
    const record: GrokSingleHopRecord = {
      qaId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      actorId: input.actorId,
      singleQuestionId: input.singleQuestionId,
      attemptId,
      attemptEpoch: nextAttemptEpoch,
      requestedCorrelationId,
      sourceAgent: 'antigravity',
      targetBot: 'grok_bot',
      returnAnchor: { ...input.returnAnchor },
      questionPrompt: input.questionPrompt,
      inputDigestSha256: computeSingleHopInputDigest(
        input.singleQuestionId,
        input.questionPrompt,
      ),
      channelMode: input.channelMode ?? 'synthetic_simulation',
      hopCount: 1,
      callbackAllowed: false,
      isExecutionPath: false,
      fifthExecutionPathForbidden: true,
      toolDispatchAllowed: false,
      reDispatchAllowed: false,
      stage: 'submitted',
      statusTimeline: [
        {
          stage: 'submitted',
          label: '已提交',
          timestamp: now,
          detail: `Single-hop question "${input.singleQuestionId}" attemptEpoch=${nextAttemptEpoch} submitted to grok_bot`,
        },
      ],
      answer: null,
      adoptedOnce: false,
      adoptionCount: 0,
      adoptedAt: null,
      adoptedByActorId: null,
      supersededByQaId: null,
      contractRecord: null,
      version: nextVersion,
      createdAt: now,
      updatedAt: now,
    };

    this.recordsByQaId.set(qaId, record);
    this.activeQaIdByQuestionKey.set(qKey, qaId);
    this.epochByQuestionKey.set(qKey, nextAttemptEpoch);

    return { record, version: nextVersion };
  }

  /**
   * Records explicit target acceptance (`对方已接受`) on the active single-hop delegation.
   */
  markTargetAccepted(
    input: MarkTargetAcceptedInput,
  ): { record: GrokSingleHopRecord; version: number } {
    const rec = this.recordsByQaId.get(input.qaId);
    if (!rec || rec.tenantId !== input.tenantId) {
      throw new GrokSingleHopG4Error(
        'QUESTION_NOT_FOUND',
        `Single-hop Q&A "${input.qaId}" not found`,
        404,
      );
    }

    if (input.responderBot && input.responderBot !== 'grok_bot') {
      throw new GrokSingleHopG4Error(
        'INVALID_TARGET_BOT',
        `Only "grok_bot" can accept this single-hop question (received "${input.responderBot}")`,
        422,
      );
    }

    const qKey = this.questionKey(rec.tenantId, rec.singleQuestionId);
    const activeQaId = this.activeQaIdByQuestionKey.get(qKey);
    if (rec.stage === 'superseded' || activeQaId !== rec.qaId) {
      throw new GrokSingleHopG4Error(
        'STALE_ATTEMPT_ISOLATED',
        `STALE_ATTEMPT_ISOLATED: Attempt ${rec.attemptId} (epoch ${rec.attemptEpoch}) is superseded by newer delegation`,
        409,
      );
    }

    const now = input.now ?? new Date().toISOString();
    IsoTimestampSchema.parse(now);
    const nextVersion = this.bumpTenantVersion(input.tenantId);

    if (rec.stage === 'submitted') {
      rec.stage = 'target_accepted';
      rec.statusTimeline.push({
        stage: 'target_accepted',
        label: '对方已接受',
        timestamp: now,
        detail: `grok_bot accepted attempt=${rec.attemptId}${input.targetReceiptId ? ` (receipt=${input.targetReceiptId})` : ''}`,
      });
    }
    rec.version = nextVersion;
    rec.updatedAt = now;

    return { record: rec, version: nextVersion };
  }

  /**
   * Receives a single-hop response from `grok_bot`.
   * - Rejects & isolates forbidden tool dispatch, callback, or re-dispatch payloads.
   * - Rejects & isolates stale previous attempts (`STALE_ATTEMPT_ISOLATED`) WITHOUT consuming the active delegation.
   * - Rejects & isolates wrong question / correlation ID (`WRONG_QUESTION_ID_ISOLATED`) with `adoptionCount: 0`
   *   and `status: 'rejected_wrong_id'` validated by `ControlledSingleHopQaSchema`, WITHOUT consuming the active delegation.
   */
  receiveSingleHopAnswer(
    input: ReceiveSingleHopAnswerInput,
  ): { record: GrokSingleHopRecord; version: number } {
    const rec = this.recordsByQaId.get(input.qaId);
    if (!rec || rec.tenantId !== input.tenantId) {
      throw new GrokSingleHopG4Error(
        'QUESTION_NOT_FOUND',
        `Single-hop Q&A "${input.qaId}" not found`,
        404,
      );
    }

    const now = input.now ?? new Date().toISOString();
    IsoTimestampSchema.parse(now);

    // 1. Guard against callback / 5th execution path / re-dispatch inside incoming answer
    if (input.callbackUrl && input.callbackUrl.trim().length > 0) {
      const event = this.recordIsolatedEvent({
        tenantId: rec.tenantId,
        projectId: rec.projectId,
        singleQuestionId: rec.singleQuestionId,
        qaId: rec.qaId,
        reasonCode: 'CALLBACK_FORBIDDEN',
        requestedCorrelationId: rec.requestedCorrelationId,
        receivedCorrelationId: input.responseCorrelationId,
        receivedQuestionId: input.responseQuestionId,
        receivedAttemptId: input.responseAttemptId ?? null,
        consumedActiveDelegation: false,
        contractSnapshot: null,
        detail: `Incoming answer attempted forbidden callback "${input.callbackUrl}"`,
        recordedAt: now,
      });
      throw new GrokSingleHopG4Error(
        'CALLBACK_FORBIDDEN',
        'CALLBACK_FORBIDDEN: Grok Bot response cannot trigger callbacks (callbackAllowed=false)',
        403,
        { isolatedEvent: event },
      );
    }

    if (input.requestedToolCalls && input.requestedToolCalls.length > 0) {
      const event = this.recordIsolatedEvent({
        tenantId: rec.tenantId,
        projectId: rec.projectId,
        singleQuestionId: rec.singleQuestionId,
        qaId: rec.qaId,
        reasonCode: 'FIFTH_EXECUTION_PATH_FORBIDDEN',
        requestedCorrelationId: rec.requestedCorrelationId,
        receivedCorrelationId: input.responseCorrelationId,
        receivedQuestionId: input.responseQuestionId,
        receivedAttemptId: input.responseAttemptId ?? null,
        consumedActiveDelegation: false,
        contractSnapshot: null,
        detail: `Incoming answer attempted ${input.requestedToolCalls.length} forbidden tool dispatch(es)`,
        recordedAt: now,
      });
      throw new GrokSingleHopG4Error(
        'FIFTH_EXECUTION_PATH_FORBIDDEN',
        'FIFTH_EXECUTION_PATH_FORBIDDEN: Grok Bot single-hop answer cannot dispatch tools (isExecutionPath=false)',
        403,
        { isolatedEvent: event },
      );
    }

    if (input.reDispatchTargetBot && input.reDispatchTargetBot.trim().length > 0) {
      const event = this.recordIsolatedEvent({
        tenantId: rec.tenantId,
        projectId: rec.projectId,
        singleQuestionId: rec.singleQuestionId,
        qaId: rec.qaId,
        reasonCode: 'RE_DISPATCH_FORBIDDEN',
        requestedCorrelationId: rec.requestedCorrelationId,
        receivedCorrelationId: input.responseCorrelationId,
        receivedQuestionId: input.responseQuestionId,
        receivedAttemptId: input.responseAttemptId ?? null,
        consumedActiveDelegation: false,
        contractSnapshot: null,
        detail: `Incoming answer attempted forbidden re-dispatch to "${input.reDispatchTargetBot}"`,
        recordedAt: now,
      });
      throw new GrokSingleHopG4Error(
        'RE_DISPATCH_FORBIDDEN',
        `RE_DISPATCH_FORBIDDEN: Grok Bot cannot chain or re-dispatch to "${input.reDispatchTargetBot}"`,
        403,
        { isolatedEvent: event },
      );
    }

    // 2. Stale previous attempt returning first CANNOT consume the newer delegation
    const qKey = this.questionKey(rec.tenantId, rec.singleQuestionId);
    const activeQaId = this.activeQaIdByQuestionKey.get(qKey);
    if (rec.stage === 'superseded' || activeQaId !== rec.qaId) {
      const event = this.recordIsolatedEvent({
        tenantId: rec.tenantId,
        projectId: rec.projectId,
        singleQuestionId: rec.singleQuestionId,
        qaId: rec.qaId,
        reasonCode: 'STALE_ATTEMPT_ISOLATED',
        requestedCorrelationId: rec.requestedCorrelationId,
        receivedCorrelationId: input.responseCorrelationId,
        receivedQuestionId: input.responseQuestionId,
        receivedAttemptId: input.responseAttemptId ?? rec.attemptId,
        consumedActiveDelegation: false,
        contractSnapshot: null,
        detail: `Stale attempt ${rec.attemptId} (epoch ${rec.attemptEpoch}) returned after newer delegation ${activeQaId}; isolated with zero consumption`,
        recordedAt: now,
      });
      throw new GrokSingleHopG4Error(
        'STALE_ATTEMPT_ISOLATED',
        `STALE_ATTEMPT_ISOLATED: Stale attempt "${rec.attemptId}" (epoch ${rec.attemptEpoch}) cannot consume newer active delegation "${activeQaId}" (US-153)`,
        409,
        { isolatedEvent: event, activeQaId },
      );
    }

    // 3. Wrong-ID / mismatched question / correlation / attempt ID / responder bot
    const wrongResponder = input.responderBot !== 'grok_bot';
    const wrongQuestionId = input.responseQuestionId !== rec.singleQuestionId;
    const wrongCorrelationId =
      input.responseCorrelationId !== rec.requestedCorrelationId;
    const wrongAttemptId =
      input.responseAttemptId !== undefined &&
      input.responseAttemptId !== rec.attemptId;

    if (wrongResponder || wrongQuestionId || wrongCorrelationId || wrongAttemptId) {
      const contractSnapshot = ControlledSingleHopQaSchema.parse({
        qaId: `${rec.qaId}_rej_${randomUUID().replace(/-/g, '').slice(0, 6)}`,
        tenantId: rec.tenantId,
        sourceAgent: 'antigravity',
        targetAgent: 'grok_bot',
        hopCount: 1,
        callbackAllowed: false,
        fifthExecutionPathForbidden: true,
        requestedCorrelationId: rec.requestedCorrelationId,
        responseCorrelationId:
          input.responseCorrelationId === rec.requestedCorrelationId
            ? `${input.responseCorrelationId}_mismatch`
            : input.responseCorrelationId,
        status: 'rejected_wrong_id',
        oneTimeAdopted: false,
        adoptionCount: 0,
        createdAt: now,
      });

      const event = this.recordIsolatedEvent({
        tenantId: rec.tenantId,
        projectId: rec.projectId,
        singleQuestionId: rec.singleQuestionId,
        qaId: rec.qaId,
        reasonCode: 'WRONG_QUESTION_ID_ISOLATED',
        requestedCorrelationId: rec.requestedCorrelationId,
        receivedCorrelationId: input.responseCorrelationId,
        receivedQuestionId: input.responseQuestionId,
        receivedAttemptId: input.responseAttemptId ?? null,
        consumedActiveDelegation: false,
        contractSnapshot,
        detail: `Mismatched response isolated (expected q=${rec.singleQuestionId}, corr=${rec.requestedCorrelationId}, attempt=${rec.attemptId}; got q=${input.responseQuestionId}, corr=${input.responseCorrelationId}, bot=${input.responderBot})`,
        recordedAt: now,
      });

      throw new GrokSingleHopG4Error(
        'WRONG_QUESTION_ID_ISOLATED',
        `WRONG_QUESTION_ID_ISOLATED: Mismatched question/correlation ID isolated with 0 adoption; active delegation preserved (US-153)`,
        409,
        { isolatedEvent: event, contractSnapshot },
      );
    }

    // 4. Reject overwriting an already-adopted delegation
    if (rec.adoptedOnce) {
      throw new GrokSingleHopG4Error(
        'ALREADY_ADOPTED',
        `ALREADY_ADOPTED: Delegation "${rec.qaId}" has already been adopted once`,
        409,
      );
    }

    // 5. Valid matched response -> store as pending judgment material only
    const contractRecord = ControlledSingleHopQaSchema.parse({
      qaId: rec.qaId,
      tenantId: rec.tenantId,
      sourceAgent: 'antigravity',
      targetAgent: 'grok_bot',
      hopCount: 1,
      callbackAllowed: false,
      fifthExecutionPathForbidden: true,
      requestedCorrelationId: rec.requestedCorrelationId,
      responseCorrelationId: input.responseCorrelationId,
      status: 'answered',
      oneTimeAdopted: false,
      adoptionCount: 0,
      createdAt: rec.createdAt,
    });

    const nextVersion = this.bumpTenantVersion(input.tenantId);

    if (rec.stage === 'submitted') {
      rec.statusTimeline.push({
        stage: 'target_accepted',
        label: '对方已接受',
        timestamp: now,
        detail: `grok_bot accepted attempt=${rec.attemptId}`,
      });
    }

    rec.stage = 'answer_received';
    rec.answer = {
      answerId: `ans_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      responseQuestionId: input.responseQuestionId,
      responseCorrelationId: input.responseCorrelationId,
      responseAttemptId: rec.attemptId,
      responderBot: 'grok_bot',
      answerText: input.answerText,
      citations: [...(input.citations ?? [])],
      materialDisposition: 'pending_judgment_material_only',
      receivedAt: now,
    };
    rec.contractRecord = contractRecord;
    rec.version = nextVersion;
    rec.updatedAt = now;
    rec.statusTimeline.push({
      stage: 'answer_received',
      label: '收到答复',
      timestamp: now,
      detail: `Received verified answer from grok_bot (corr=${input.responseCorrelationId}) as pending judgment material`,
    });

    return { record: rec, version: nextVersion };
  }

  /**
   * One-time adoption (`adoptedOnce: true`, `adoptionCount: 1`) into `returnAnchor`.
   * Any second adopt attempt MUST fail with `ALREADY_ADOPTED`.
   */
  adoptSingleHopAnswer(
    input: AdoptSingleHopAnswerInput,
  ): { record: GrokSingleHopRecord; version: number } {
    ActorIdSchema.parse(input.actorId);
    const rec = this.recordsByQaId.get(input.qaId);
    if (!rec || rec.tenantId !== input.tenantId) {
      throw new GrokSingleHopG4Error(
        'QUESTION_NOT_FOUND',
        `Single-hop Q&A "${input.qaId}" not found`,
        404,
      );
    }

    if (rec.adoptedOnce || rec.adoptionCount >= 1) {
      throw new GrokSingleHopG4Error(
        'ALREADY_ADOPTED',
        `ALREADY_ADOPTED: Single-hop answer for "${rec.qaId}" can only be adopted once (US-153)`,
        409,
        {
          qaId: rec.qaId,
          adoptedOnce: rec.adoptedOnce,
          adoptionCount: rec.adoptionCount,
          adoptedAt: rec.adoptedAt,
        },
      );
    }

    const qKey = this.questionKey(rec.tenantId, rec.singleQuestionId);
    const activeQaId = this.activeQaIdByQuestionKey.get(qKey);
    if (rec.stage === 'superseded' || activeQaId !== rec.qaId) {
      throw new GrokSingleHopG4Error(
        'STALE_ATTEMPT_ISOLATED',
        `STALE_ATTEMPT_ISOLATED: Cannot adopt superseded attempt "${rec.attemptId}"`,
        409,
      );
    }

    if (!rec.answer || rec.stage !== 'answer_received') {
      throw new GrokSingleHopG4Error(
        'ANSWER_NOT_READY',
        `ANSWER_NOT_READY: No verified answer is available to adopt for "${rec.qaId}"`,
        422,
      );
    }

    if (
      input.returnAnchorThreadId &&
      input.returnAnchorThreadId !== rec.returnAnchor.threadId
    ) {
      throw new GrokSingleHopG4Error(
        'RETURN_ANCHOR_MISMATCH',
        `RETURN_ANCHOR_MISMATCH: Answer must return strictly to original thread "${rec.returnAnchor.threadId}"`,
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    IsoTimestampSchema.parse(now);

    const contractRecord = ControlledSingleHopQaSchema.parse({
      qaId: rec.qaId,
      tenantId: rec.tenantId,
      sourceAgent: 'antigravity',
      targetAgent: 'grok_bot',
      hopCount: 1,
      callbackAllowed: false,
      fifthExecutionPathForbidden: true,
      requestedCorrelationId: rec.requestedCorrelationId,
      responseCorrelationId: rec.answer.responseCorrelationId,
      status: 'adopted_once',
      oneTimeAdopted: true,
      adoptionCount: 1,
      createdAt: rec.createdAt,
    });

    const nextVersion = this.bumpTenantVersion(input.tenantId);

    rec.adoptedOnce = true;
    rec.adoptionCount = 1;
    rec.adoptedAt = now;
    rec.adoptedByActorId = input.actorId;
    rec.stage = 'adopted_once';
    rec.contractRecord = contractRecord;
    rec.version = nextVersion;
    rec.updatedAt = now;
    rec.statusTimeline.push({
      stage: 'adopted_once',
      label: '已一次性采纳为待判断材料',
      timestamp: now,
      detail: `Adopted once by ${input.actorId} into returnAnchor thread=${rec.returnAnchor.threadId}`,
    });

    return { record: rec, version: nextVersion };
  }

  /**
   * Explicit fail-closed enforcement guard for runtime attempts to invoke callbacks,
   * dispatch tools (5th execution path), or chain/re-dispatch from a Grok single-hop Q&A.
   */
  rejectForbiddenSideEffect(params: {
    tenantId: string;
    qaId: string;
    attemptedAction: 'callback' | 'tool_dispatch' | 're_dispatch';
    target?: string;
    now?: string;
  }): never {
    const rec = this.recordsByQaId.get(params.qaId);
    if (!rec || rec.tenantId !== params.tenantId) {
      throw new GrokSingleHopG4Error(
        'QUESTION_NOT_FOUND',
        `Single-hop Q&A "${params.qaId}" not found`,
        404,
      );
    }

    const now = params.now ?? new Date().toISOString();
    IsoTimestampSchema.parse(now);

    if (params.attemptedAction === 'callback') {
      const event = this.recordIsolatedEvent({
        tenantId: rec.tenantId,
        projectId: rec.projectId,
        singleQuestionId: rec.singleQuestionId,
        qaId: rec.qaId,
        reasonCode: 'CALLBACK_FORBIDDEN',
        requestedCorrelationId: rec.requestedCorrelationId,
        receivedCorrelationId: rec.requestedCorrelationId,
        receivedQuestionId: rec.singleQuestionId,
        receivedAttemptId: rec.attemptId,
        consumedActiveDelegation: false,
        contractSnapshot: null,
        detail: `Blocked callback attempt to "${params.target ?? 'unknown'}"`,
        recordedAt: now,
      });
      throw new GrokSingleHopG4Error(
        'CALLBACK_FORBIDDEN',
        'CALLBACK_FORBIDDEN: callbackAllowed is strictly false on Grok single-hop Q&A (US-153)',
        403,
        { isolatedEvent: event },
      );
    }

    if (params.attemptedAction === 'tool_dispatch') {
      const event = this.recordIsolatedEvent({
        tenantId: rec.tenantId,
        projectId: rec.projectId,
        singleQuestionId: rec.singleQuestionId,
        qaId: rec.qaId,
        reasonCode: 'FIFTH_EXECUTION_PATH_FORBIDDEN',
        requestedCorrelationId: rec.requestedCorrelationId,
        receivedCorrelationId: rec.requestedCorrelationId,
        receivedQuestionId: rec.singleQuestionId,
        receivedAttemptId: rec.attemptId,
        consumedActiveDelegation: false,
        contractSnapshot: null,
        detail: `Blocked tool dispatch attempt "${params.target ?? 'unknown'}"`,
        recordedAt: now,
      });
      throw new GrokSingleHopG4Error(
        'FIFTH_EXECUTION_PATH_FORBIDDEN',
        'FIFTH_EXECUTION_PATH_FORBIDDEN: isExecutionPath is strictly false; tool dispatch is forbidden (US-153)',
        403,
        { isolatedEvent: event },
      );
    }

    const event = this.recordIsolatedEvent({
      tenantId: rec.tenantId,
      projectId: rec.projectId,
      singleQuestionId: rec.singleQuestionId,
      qaId: rec.qaId,
      reasonCode: 'RE_DISPATCH_FORBIDDEN',
      requestedCorrelationId: rec.requestedCorrelationId,
      receivedCorrelationId: rec.requestedCorrelationId,
      receivedQuestionId: rec.singleQuestionId,
      receivedAttemptId: rec.attemptId,
      consumedActiveDelegation: false,
      contractSnapshot: null,
      detail: `Blocked re-dispatch attempt to "${params.target ?? 'unknown'}"`,
      recordedAt: now,
    });
    throw new GrokSingleHopG4Error(
      'RE_DISPATCH_FORBIDDEN',
      'RE_DISPATCH_FORBIDDEN: Grok Bot cannot re-dispatch or chain further hops (US-153)',
      403,
      { isolatedEvent: event },
    );
  }

  getRecord(tenantId: string, qaId: string): GrokSingleHopRecord | null {
    const rec = this.recordsByQaId.get(qaId);
    if (!rec || rec.tenantId !== tenantId) return null;
    return rec;
  }

  getActiveRecordForQuestion(
    tenantId: string,
    singleQuestionId: string,
  ): GrokSingleHopRecord | null {
    const activeId = this.activeQaIdByQuestionKey.get(
      this.questionKey(tenantId, singleQuestionId),
    );
    if (!activeId) return null;
    return this.getRecord(tenantId, activeId);
  }

  listRecords(
    tenantId: string,
    filter?: { projectId?: string; singleQuestionId?: string },
  ): GrokSingleHopRecord[] {
    const out: GrokSingleHopRecord[] = [];
    for (const rec of this.recordsByQaId.values()) {
      if (rec.tenantId !== tenantId) continue;
      if (filter?.projectId && rec.projectId !== filter.projectId) continue;
      if (
        filter?.singleQuestionId &&
        rec.singleQuestionId !== filter.singleQuestionId
      ) {
        continue;
      }
      out.push(rec);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  listIsolatedEvents(
    tenantId: string,
    filter?: { projectId?: string; singleQuestionId?: string; qaId?: string },
  ): IsolatedSingleHopEvent[] {
    return this.isolatedEvents.filter((ev) => {
      if (ev.tenantId !== tenantId) return false;
      if (filter?.projectId && ev.projectId !== filter.projectId) return false;
      if (
        filter?.singleQuestionId &&
        ev.singleQuestionId !== filter.singleQuestionId
      ) {
        return false;
      }
      if (filter?.qaId && ev.qaId !== filter.qaId) return false;
      return true;
    });
  }
}

declare global {
  var __opcorbitGrokSingleHopG4Adapter: GrokSingleHopG4Adapter | undefined;
}

export function getGrokSingleHopG4Adapter(): GrokSingleHopG4Adapter {
  if (!globalThis.__opcorbitGrokSingleHopG4Adapter) {
    globalThis.__opcorbitGrokSingleHopG4Adapter = new GrokSingleHopG4Adapter();
  }
  return globalThis.__opcorbitGrokSingleHopG4Adapter;
}

export function resetGrokSingleHopG4Adapter(): GrokSingleHopG4Adapter {
  globalThis.__opcorbitGrokSingleHopG4Adapter = new GrokSingleHopG4Adapter();
  return globalThis.__opcorbitGrokSingleHopG4Adapter;
}
