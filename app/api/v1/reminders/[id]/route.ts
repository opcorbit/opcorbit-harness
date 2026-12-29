import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  RemindersP9Error,
  getRemindersP9Service,
} from '@/orchestration/reminders-p9';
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
  type StoredIdempotencyRecord,
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

type PatchReceipt = Pick<StoredIdempotencyRecord, 'status' | 'body'> & {
  json: string;
  headers: Headers;
};

const PatchReminderBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('trigger_due'),
    operationId: z.string().min(6).max(128).optional(),
    expectedEventVersion: z.number().int().min(1),
    pushChannelRequested: z.boolean().optional(),
    pushPermission: z.enum(['granted', 'denied', 'not_configured']).optional(),
    quietHoursBypassRequested: z.boolean().optional(),
    quietHoursBypassApproved: z.boolean().optional(),
    targetPushChannel: z.enum(['mac_push', 'ios_push']).optional(),
    outputSummary: z.string().max(1000).optional(),
  }),
  z.object({
    action: z.literal('advance_stage'),
    operationId: z.string().min(6).max(128).optional(),
    nextStage: z.enum(['dispatched', 'delivered', 'read', 'handled']),
    channel: z.enum(['internal_inbox', 'mac_push', 'ios_push']),
    expectedEventVersion: z.number().int().min(1),
    deviceReceiptId: z.string().nullable().optional(),
  }),
  z.object({
    action: z.literal('record_late_receipt'),
    operationId: z.string().min(6).max(128).optional(),
    channel: z.enum(['internal_inbox', 'mac_push', 'ios_push']),
    receiptId: z.string().min(3).max(128),
    reportedStage: z.enum(['delivered', 'read']),
  }),
  z.object({
    action: z.literal('disable'),
    operationId: z.string().min(6).max(128).optional(),
    reason: z.string().min(1).max(500),
  }),
]);

function mapRemindersErrorCode(err: RemindersP9Error) {
  switch (err.httpStatus) {
    case 403:
      return 'FORBIDDEN_ACTION' as const;
    case 409:
      return 'CONFLICT_PARAMS_OR_INVALIDATED' as const;
    case 412:
      return 'PRECONDITION_VERSION_MISMATCH' as const;
    case 404:
      return 'RESOURCE_NOT_FOUND' as const;
    default:
      return 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' as const;
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const service = getRemindersP9Service();

  const reminder = service.getReminder(actor.tenantId, id);
  if (
    !reminder ||
    !runtime.policy.canAccessProject(actor, reminder.projectId) ||
    (reminder.recipientActorId !== actor.actorId &&
      actor.role !== 'sme_owner')
  ) {
    return uniformNotFoundResponse(requestId);
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: reminder.version,
    meta: buildDefaultMeta({
      workRev: reminder.version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: reminder.itemClosed
        ? ['record_late_receipt']
        : ['trigger_due', 'advance_stage', 'disable'],
    }),
    data: { reminder },
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const service = getRemindersP9Service();

  const existing = service.getReminder(actor.tenantId, id);
  if (
    !existing ||
    !runtime.policy.canAccessProject(actor, existing.projectId) ||
    (existing.recipientActorId !== actor.actorId &&
      actor.role !== 'sme_owner')
  ) {
    return uniformNotFoundResponse(requestId);
  }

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

  const parsed = PatchReminderBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid reminder patch payload',
      requestId,
    });
  }

  const data = parsed.data;
  const operationId = extractOperationId(request, data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for reminder mutations',
      operationId,
    );
  }

  const scope = `reminders:${id}:patch`;
  const paramsHash = computeCanonicalParamsHash({ id, payload: data });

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

  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${existing.version}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== existing.version) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${existing.version}"`,
      requestId,
      operationId,
    });
  }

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

  try {
    const recipientActor = runtime.getActor(existing.recipientActorId);
    const recipientAuthorized = Boolean(
      recipientActor &&
        recipientActor.active &&
        runtime.policy.canAccessProject(recipientActor, existing.projectId),
    );

    let responseData: Record<string, unknown>;
    let nextResourceVersion: number;

    if (data.action === 'trigger_due') {
      const res = service.triggerDueReminder({
        reminderId: id,
        tenantId: actor.tenantId,
        expectedEventVersion: data.expectedEventVersion,
        recipientAuthorized,
        pushChannelRequested: data.pushChannelRequested,
        pushPermission: data.pushPermission,
        quietHoursBypassRequested: data.quietHoursBypassRequested,
        quietHoursBypassApproved: data.quietHoursBypassApproved,
        targetPushChannel: data.targetPushChannel,
        outputSummary: data.outputSummary,
      });
      responseData = {
        reminder: res.reminder,
        emitted: res.emitted,
        emittedCountDelta: res.emittedCountDelta,
        suppressedReason: res.suppressedReason,
        pushBlocked: res.pushBlocked,
        silentFallbackUsed: res.silentFallbackUsed,
      };
      nextResourceVersion = res.reminder.version;
    } else if (data.action === 'advance_stage') {
      const res = service.advanceReminderStage({
        reminderId: id,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        nextStage: data.nextStage,
        channel: data.channel,
        expectedEventVersion: data.expectedEventVersion,
        recipientAuthorized,
        deviceReceiptId: data.deviceReceiptId ?? null,
      });
      responseData = { reminder: res.reminder };
      nextResourceVersion = res.reminder.version;
    } else if (data.action === 'record_late_receipt') {
      const res = service.recordLateDeviceReceipt({
        reminderId: id,
        tenantId: actor.tenantId,
        channel: data.channel,
        receiptId: data.receiptId,
        reportedStage: data.reportedStage,
      });
      responseData = {
        reminder: res.reminder,
        resurrected: res.resurrected,
        lateReceiptIgnored: res.lateReceiptIgnored,
      };
      nextResourceVersion = res.reminder.version;
    } else {
      const res = service.disableReminder({
        reminderId: id,
        tenantId: actor.tenantId,
        reason: data.reason,
      });
      responseData = { reminder: res.reminder };
      nextResourceVersion = res.reminder.version;
    }

    const draft = apiSuccessResponse({
      status: 200,
      requestId,
      operationId,
      etagVersion: nextResourceVersion,
      meta: buildDefaultMeta({
        workRev: nextResourceVersion,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['advance_stage', 'trigger_due', 'disable'],
      }),
      data: responseData,
    });

    // Buffer the formatted JSON and give the client a fresh, independent body.
    const json = await draft.text();
    const receipt: PatchReceipt = {
      json,
      body: JSON.parse(json) as PatchReceipt['body'],
      status: draft.status,
      headers: draft.headers,
    };
    const response = new NextResponse(receipt.json, {
      status: receipt.status,
      headers: receipt.headers,
    });

    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status: receipt.status,
      body: receipt.body,
      etagVersion: nextResourceVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof RemindersP9Error) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code: mapRemindersErrorCode(err),
        message: `${err.code}: ${err.message}`,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Reminder patch failed',
      requestId,
      operationId,
    });
  }
}
