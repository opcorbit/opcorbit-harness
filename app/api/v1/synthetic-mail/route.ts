import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ProjectIdSchema } from '@contracts/identity';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  createDefaultSevenThreadFixture,
  DraftEvidenceItemSchema,
  getSyntheticMailGateService,
  SyntheticMailDomainError,
  SyntheticMailMessageInputSchema,
  SyntheticMailTriageCategorySchema,
} from '@/domain/daily/synthetic-mail-p7';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  parseIfMatchVersion,
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

const TriageInboxActionSchema = z.object({
  action: z.literal('triage_inbox'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  syntheticOnly: z.boolean().default(true),
  externalSendBlocked: z.boolean().default(true),
  useDefaultSevenFixture: z.boolean().default(false),
  messages: z.array(SyntheticMailMessageInputSchema).optional(),
  triagedAt: z.iso.datetime().optional(),
});

const CorrectTriageActionSchema = z.object({
  action: z.literal('correct_triage'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  threadId: z.string().min(4).max(128),
  targetCategory: SyntheticMailTriageCategorySchema,
  restoreFromFold: z.boolean().default(false),
  reasonNote: z.string().min(1).max(300),
});

const CreateDraftActionSchema = z.object({
  action: z.literal('create_draft'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  threadId: z.string().min(4).max(128),
  recipientAlias: z.string().min(3).max(160),
  subject: z.string().min(1).max(240),
  bodyText: z.string().min(1).max(4000),
  nextOwnerActorId: z.string().min(3).max(128),
  evidenceItems: z.array(DraftEvidenceItemSchema).min(1),
  pendingFacts: z.array(z.string().min(1)).optional(),
  syntheticOnly: z.boolean().default(true),
  externalSendBlocked: z.boolean().default(true),
});

const ReviewDraftActionSchema = z.object({
  action: z.literal('review_draft'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  draftId: z.string().min(4).max(128),
  decision: z.enum([
    'approve_internal_copy',
    'return_for_revision',
    'hold_draft',
    'abandon_draft',
  ]),
  expectedDraftVersion: z.number().int().positive(),
  note: z.string().max(400).optional(),
  attemptExternalSend: z.boolean().optional(),
  writeExternalMailboxDraft: z.boolean().optional(),
  sendCalendarInvite: z.boolean().optional(),
});

const UpdateDraftRecipientActionSchema = z.object({
  action: z.literal('update_draft_recipient'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  draftId: z.string().min(4).max(128),
  newRecipientAlias: z.string().min(3).max(160),
  recipientAuthorized: z.boolean().default(true),
});

const InvalidateSourceActionSchema = z.object({
  action: z.literal('invalidate_source'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  evidenceId: z.string().min(3).max(128),
  reason: z.string().min(1).max(300),
});

const EvaluateOverdueActionSchema = z.object({
  action: z.literal('evaluate_overdue'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  evaluatedAt: z.iso.datetime(),
  actionMode: z.enum(['remind_only', 'create_internal_draft']).default('remind_only'),
  syntheticOnly: z.boolean().default(true),
  externalSendBlocked: z.boolean().default(true),
});

const RecordReplyActionSchema = z.object({
  action: z.literal('record_reply'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  threadId: z.string().min(4).max(128),
  senderAlias: z.string().min(3).max(160),
  repliedAt: z.iso.datetime(),
  replySummary: z.string().min(1).max(400),
});

const MarkDoNotContactActionSchema = z.object({
  action: z.literal('mark_do_not_contact'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  contactIdOrAlias: z.string().min(3).max(160),
  additionalAliases: z.array(z.string().min(3).max(160)).optional(),
  reason: z.string().min(1).max(300),
});

const DeferFollowUpActionSchema = z.object({
  action: z.literal('defer_followup'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  threadId: z.string().min(4).max(128),
  deferUntilAt: z.iso.datetime(),
  reason: z.string().min(1).max(300),
});

const RecordManualOutcomeActionSchema = z.object({
  action: z.literal('record_manual_outcome'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  threadId: z.string().min(4).max(128),
  outcomeNote: z.string().min(1).max(400),
});

const EvaluateExitGateActionSchema = z.object({
  action: z.literal('evaluate_exit_gate'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  threadId: z.string().min(4).max(128),
  recipientAlias: z.string().min(3).max(160).optional(),
  draftId: z.string().min(4).max(128).nullable().optional(),
  requestedAction: z.enum([
    'internal_reminder',
    'internal_draft_ready',
    'external_email_send',
    'external_forward',
    'external_mailbox_draft_write',
    'external_calendar_invite',
  ]),
  expectedStopGateEpoch: z.number().int().positive().optional(),
  deliveryStateUnknown: z.boolean().optional(),
});

const SyntheticMailPostSchema = z.discriminatedUnion('action', [
  TriageInboxActionSchema,
  CorrectTriageActionSchema,
  CreateDraftActionSchema,
  ReviewDraftActionSchema,
  UpdateDraftRecipientActionSchema,
  InvalidateSourceActionSchema,
  EvaluateOverdueActionSchema,
  RecordReplyActionSchema,
  MarkDoNotContactActionSchema,
  DeferFollowUpActionSchema,
  RecordManualOutcomeActionSchema,
  EvaluateExitGateActionSchema,
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const url = new URL(request.url);
  const projectId = url.searchParams.get('projectId') ?? undefined;
  const draftId = url.searchParams.get('draftId') ?? undefined;

  if (projectId && !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const service = getSyntheticMailGateService();
  if (draftId) {
    try {
      const draft = service.getDraftForPreview({
        tenantId: actor.tenantId,
        draftId,
        sessionRevoked: false,
      });
      if (!runtime.policy.canAccessProject(actor, draft.projectId)) {
        return uniformNotFoundResponse(requestId);
      }
      const version = service.getTenantVersion(actor.tenantId);
      return apiSuccessResponse({
        requestId,
        etagVersion: version,
        meta: buildDefaultMeta({
          workRev: version,
          policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
          controlEpoch: runtime.controlPlane.getControlEpoch(
            actor.tenantId,
            null,
          ),
          allowedActions: ['review_draft', 'evaluate_exit_gate'],
        }),
        data: { draft, externalSendBlocked: true, externalEmailsSent: 0 },
      });
    } catch {
      return uniformNotFoundResponse(requestId);
    }
  }

  const snapshot = service.getWorkspaceSnapshot({
    tenantId: actor.tenantId,
    projectId,
  });

  // Scope threads & drafts strictly to caller's authorized projects
  const allowedSet = new Set(actor.allowedProjectIds);
  const authorizedThreads = snapshot.threads.filter((t) =>
    allowedSet.has(t.projectId),
  );
  const authorizedDrafts = snapshot.drafts.filter((d) =>
    allowedSet.has(d.projectId),
  );

  return apiSuccessResponse({
    requestId,
    etagVersion: snapshot.version,
    meta: buildDefaultMeta({
      workRev: snapshot.version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'triage_inbox',
        'evaluate_overdue',
        'review_draft',
        'mark_do_not_contact',
        'evaluate_exit_gate',
      ],
    }),
    data: {
      ...snapshot,
      threads: authorizedThreads,
      drafts: authorizedDrafts,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getSyntheticMailGateService();

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid JSON request body',
      requestId,
    });
  }

  const parsed = SyntheticMailPostSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid synthetic mail payload',
      requestId,
    });
  }

  // G05 Uniform 404 on unauthorized project probe
  if (!runtime.policy.canAccessProject(actor, parsed.data.projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  // P1-7: Mandatory Idempotency-Key on ALL mutation requests
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for synthetic mail mutations',
      operationId,
    );
  }

  const scope = `synthetic-mail:${actor.tenantId}:${parsed.data.projectId}:${parsed.data.action}`;
  const paramsHash = computeCanonicalParamsHash(parsed.data);

  const idem = runtime.checkIdempotency({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
  });

  if (idem.kind === 'conflict') {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: idem.reason,
      requestId,
      operationId,
    });
  }

  if (idem.kind === 'replay') {
    return NextResponse.json(idem.record.body, {
      status: idem.record.status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
        'x-request-id': requestId,
        ...(idem.record.etagVersion !== undefined
          ? { ETag: `"v${idem.record.etagVersion}"` }
          : {}),
      },
    });
  }

  // P1-7: Mandatory If-Match on ALL mutation requests
  const currentVersion = service.getTenantVersion(actor.tenantId);
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${currentVersion}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== currentVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${currentVersion}"`,
      requestId,
      operationId,
    });
  }

  // P0-2: Lowest write-layer synchronous C01 revocation + heartbeat fail-closed fence
  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      null,
      auth.context.session?.controlEpoch,
    );
  } catch (err) {
    if (err instanceof ControlRevocationError) {
      return apiErrorResponse({
        status: 409,
        code: 'CONTROL_EPOCH_STALE',
        message: err.message,
        requestId,
        operationId,
      });
    }
    throw err;
  }

  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );

  const finalize = async (
    status: 200 | 201,
    version: number,
    data: Record<string, unknown>,
  ) => {
    const response = apiSuccessResponse({
      status,
      requestId,
      operationId,
      etagVersion: version,
      meta: buildDefaultMeta({
        workRev: version,
        policyEpoch,
        controlEpoch,
        allowedActions: [
          'triage_inbox',
          'review_draft',
          'evaluate_overdue',
          'mark_do_not_contact',
          'evaluate_exit_gate',
        ],
      }),
      data: {
        syntheticOnly: true,
        externalSendBlocked: true,
        externalEmailsSent: 0,
        ...data,
      },
    });

    const clonedBody = (await response.clone().json()) as Record<
      string,
      unknown
    >;
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status,
      body: clonedBody,
      etagVersion: version,
      createdAt: new Date().toISOString(),
    });
    return response;
  };

  try {
    const payload = parsed.data;
    switch (payload.action) {
      case 'triage_inbox': {
        const messages =
          payload.useDefaultSevenFixture && !payload.messages
            ? createDefaultSevenThreadFixture({
                ownerActorId: actor.actorId,
                baseTimeIso: payload.triagedAt,
              })
            : (payload.messages ?? []);
        const { result, version } = service.triageSyntheticInbox({
          tenantId: actor.tenantId,
          projectId: payload.projectId,
          syntheticOnly: payload.syntheticOnly,
          externalSendBlocked: payload.externalSendBlocked,
          messages,
          triagedAt: payload.triagedAt,
        });
        return finalize(201, version, { triageResult: result });
      }
      case 'correct_triage': {
        const { thread, blockedByDnc, version } =
          service.correctThreadClassification({
            tenantId: actor.tenantId,
            threadId: payload.threadId,
            targetCategory: payload.targetCategory,
            restoreFromFold: payload.restoreFromFold,
            reasonNote: payload.reasonNote,
            actorId: actor.actorId,
          });
        return finalize(200, version, { thread, blockedByDnc });
      }
      case 'create_draft': {
        const { draft, version } = service.createEvidenceBackedDraft({
          tenantId: actor.tenantId,
          projectId: payload.projectId,
          threadId: payload.threadId,
          recipientAlias: payload.recipientAlias,
          subject: payload.subject,
          bodyText: payload.bodyText,
          nextOwnerActorId: payload.nextOwnerActorId,
          evidenceItems: payload.evidenceItems,
          pendingFacts: payload.pendingFacts,
          syntheticOnly: payload.syntheticOnly,
          externalSendBlocked: payload.externalSendBlocked,
        });
        return finalize(201, version, { draft });
      }
      case 'review_draft': {
        const { draft, version } = service.reviewDraft({
          tenantId: actor.tenantId,
          draftId: payload.draftId,
          decision: payload.decision,
          expectedDraftVersion: payload.expectedDraftVersion,
          reviewerActorId: actor.actorId,
          note: payload.note,
          attemptExternalSend: payload.attemptExternalSend,
          writeExternalMailboxDraft: payload.writeExternalMailboxDraft,
          sendCalendarInvite: payload.sendCalendarInvite,
        });
        return finalize(200, version, { draft });
      }
      case 'update_draft_recipient': {
        const { draft, blockedByDncOrAuth, version } =
          service.updateDraftRecipient({
            tenantId: actor.tenantId,
            draftId: payload.draftId,
            newRecipientAlias: payload.newRecipientAlias,
            recipientAuthorized: payload.recipientAuthorized,
          });
        return finalize(200, version, { draft, blockedByDncOrAuth });
      }
      case 'invalidate_source': {
        const res = service.invalidateDraftSource({
          tenantId: actor.tenantId,
          evidenceId: payload.evidenceId,
          reason: payload.reason,
        });
        return finalize(200, res.version, {
          invalidatedDraftIds: res.invalidatedDraftIds,
          externalForwardsCount: res.externalForwardsCount,
          externalMailboxWrites: res.externalMailboxWrites,
          calendarInvitesSent: res.calendarInvitesSent,
        });
      }
      case 'evaluate_overdue': {
        const { report, version } = service.evaluateOverdueNoReplies({
          tenantId: actor.tenantId,
          projectId: payload.projectId,
          evaluatedAt: payload.evaluatedAt,
          actionMode: payload.actionMode,
          syntheticOnly: payload.syntheticOnly,
          externalSendBlocked: payload.externalSendBlocked,
        });
        return finalize(200, version, { overdueReport: report });
      }
      case 'record_reply': {
        const res = service.recordInboundReply({
          tenantId: actor.tenantId,
          threadId: payload.threadId,
          senderAlias: payload.senderAlias,
          repliedAt: payload.repliedAt,
          replySummary: payload.replySummary,
        });
        return finalize(200, res.version, {
          affectedThreadIds: res.affectedThreadIds,
          staledDraftIds: res.staledDraftIds,
          stopGateEpoch: res.stopGateEpoch,
        });
      }
      case 'mark_do_not_contact': {
        const res = service.markContactDoNotContact({
          tenantId: actor.tenantId,
          contactIdOrAlias: payload.contactIdOrAlias,
          additionalAliases: payload.additionalAliases,
          reason: payload.reason,
        });
        return finalize(200, res.version, {
          contact: res.contact,
          affectedThreadIds: res.affectedThreadIds,
          blockedDraftIds: res.blockedDraftIds,
          stopGateEpoch: res.stopGateEpoch,
        });
      }
      case 'defer_followup': {
        const { thread, version } = service.deferFollowUp({
          tenantId: actor.tenantId,
          threadId: payload.threadId,
          deferUntilAt: payload.deferUntilAt,
          reason: payload.reason,
        });
        return finalize(200, version, { thread });
      }
      case 'record_manual_outcome': {
        const { thread, version } = service.recordManualOutcome({
          tenantId: actor.tenantId,
          threadId: payload.threadId,
          outcomeNote: payload.outcomeNote,
        });
        return finalize(200, version, { thread });
      }
      case 'evaluate_exit_gate': {
        const decision = service.evaluateFinalOutboundExitGate({
          tenantId: actor.tenantId,
          projectId: payload.projectId,
          threadId: payload.threadId,
          recipientAlias: payload.recipientAlias,
          draftId: payload.draftId,
          requestedAction: payload.requestedAction,
          expectedStopGateEpoch: payload.expectedStopGateEpoch,
          deliveryStateUnknown: payload.deliveryStateUnknown,
        });
        return finalize(200, currentVersion, { gateDecision: decision });
      }
    }
  } catch (err) {
    if (err instanceof SyntheticMailDomainError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      const code =
        err.httpStatus === 401
          ? 'UNAUTHENTICATED_CLEAR_SCREEN'
          : err.httpStatus === 403
            ? 'FORBIDDEN_ACTION'
            : err.httpStatus === 409
              ? 'CONFLICT_PARAMS_OR_INVALIDATED'
              : err.httpStatus === 412
                ? 'PRECONDITION_VERSION_MISMATCH'
                : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH';
      return apiErrorResponse({
        status: err.httpStatus,
        code,
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        err instanceof Error ? err.message : 'Synthetic mail operation failed',
      requestId,
      operationId,
    });
  }
}
