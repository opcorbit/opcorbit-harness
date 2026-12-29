import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ProjectIdSchema } from '@contracts/identity';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  CapturePriorityDomainError,
  CaptureSourceSurfaceSchema,
  CurrentEvidenceSnapshotSchema,
  getCapturePriorityService,
  LazyLinkSchema,
  MultiProjectTaskInputSchema,
  ScopedMemoryGrantSchema,
  YesterdayConclusionInputSchema,
} from '@/domain/daily/capture-priority-p6-opt';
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

type CaptureReceipt = {
  readonly bodyText: string;
  readonly replayBody: StoredIdempotencyRecord['body'];
  readonly responseInit: Required<Pick<ResponseInit, 'status' | 'statusText' | 'headers'>>;
};

async function snapshotCaptureReceipt(response: NextResponse): Promise<CaptureReceipt> {
  const bodyText = await response.text();
  return {
    bodyText,
    replayBody: JSON.parse(bodyText) as StoredIdempotencyRecord['body'],
    responseInit: {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    },
  };
}

const CaptureCategorySchema = z.enum([
  'opportunity_note',
  'followup_todo',
  'deliverable_feedback',
  'knowledge_candidate',
]);

const BusinessDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const QuickCaptureActionSchema = z.object({
  action: z.literal('quick_capture'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  rawContent: z.string().min(1).max(4000),
  lazyLinks: z.array(LazyLinkSchema).optional(),
  sourceSurface: CaptureSourceSurfaceSchema.optional(),
  capturedAt: z.iso.datetime().optional(),
});

const ClassifyCapturesActionSchema = z.object({
  action: z.literal('classify_captures'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  captureIds: z.array(z.string().min(4).max(128)).min(1),
  modelClassificationAuthorized: z.boolean(),
  scopedMemoryGrant: ScopedMemoryGrantSchema.nullable(),
  classifiedAt: z.iso.datetime().optional(),
});

const ConfirmClassificationActionSchema = z.object({
  action: z.literal('confirm_classification'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  captureId: z.string().min(4).max(128),
  overrideCategory: CaptureCategorySchema.optional(),
  handoffLeadTo03: z.boolean().optional(),
  confirmedAt: z.iso.datetime().optional(),
});

const UndoClassificationActionSchema = z.object({
  action: z.literal('undo_classification'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  captureId: z.string().min(4).max(128),
  undoToken: z.string().min(6).max(128),
  undoneAt: z.iso.datetime().optional(),
});

const ReclassifyCaptureActionSchema = z.object({
  action: z.literal('reclassify_capture'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  captureId: z.string().min(4).max(128),
  newCategory: CaptureCategorySchema,
  reasonNote: z.string().max(300).optional(),
});

const MorningVerifyActionSchema = z.object({
  action: z.literal('morning_verify'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  businessDate: BusinessDateSchema,
  conclusions: z.array(YesterdayConclusionInputSchema).min(1),
  currentEvidence: z.array(CurrentEvidenceSnapshotSchema),
  explicitOptIn: z.boolean().optional(),
  checkedAt: z.iso.datetime().optional(),
});

const AssignVerificationFollowUpActionSchema = z.object({
  action: z.literal('assign_verification_followup'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  businessDate: BusinessDateSchema,
  conclusionId: z.string().min(3).max(128),
  supplementOwnerActorId: z.string().min(3).max(128),
  reviewDate: BusinessDateSchema,
});

const ComputePriorityOrderActionSchema = z.object({
  action: z.literal('compute_priority_order'),
  operationId: z.string().min(6).max(128).optional(),
  businessDate: BusinessDateSchema,
  tasks: z.array(MultiProjectTaskInputSchema),
  explicitOptIn: z.boolean().optional(),
  generatedAt: z.iso.datetime().optional(),
});

const ReorderPriorityActionSchema = z.object({
  action: z.literal('reorder_priority'),
  operationId: z.string().min(6).max(128).optional(),
  businessDate: BusinessDateSchema,
  orderedItemIds: z.array(z.string().min(3).max(128)).min(1),
});

const CapturesPostSchema = z.discriminatedUnion('action', [
  QuickCaptureActionSchema,
  ClassifyCapturesActionSchema,
  ConfirmClassificationActionSchema,
  UndoClassificationActionSchema,
  ReclassifyCaptureActionSchema,
  MorningVerifyActionSchema,
  AssignVerificationFollowUpActionSchema,
  ComputePriorityOrderActionSchema,
  ReorderPriorityActionSchema,
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const url = new URL(request.url);
  const projectId = url.searchParams.get('projectId') ?? undefined;
  const businessDate = url.searchParams.get('businessDate') ?? undefined;

  if (projectId && !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const service = getCapturePriorityService();
  const snapshot = service.getWorkspaceSnapshot({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    allowedProjectIds: actor.allowedProjectIds,
    projectId,
    businessDate,
  });

  return apiSuccessResponse({
    requestId,
    etagVersion: snapshot.version,
    meta: buildDefaultMeta({
      workRev: snapshot.version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'quick_capture',
        'classify_captures',
        'undo_classification',
        'morning_verify',
        'compute_priority_order',
      ],
    }),
    data: snapshot,
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getCapturePriorityService();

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

  const parsed = CapturesPostSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid captures payload',
      requestId,
    });
  }

  // Project-scoped authorization check -> G05 uniform 404
  if (
    'projectId' in parsed.data &&
    !runtime.policy.canAccessProject(actor, parsed.data.projectId)
  ) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  // P1-7: Mandatory Idempotency-Key on ALL mutation requests
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for capture & priority mutations',
      operationId,
    );
  }

  const scope = `captures:${actor.tenantId}:${parsed.data.action}`;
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
    // 幂等记录和首次回执使用同一份已序列化的 JSON，首次回执有独立的响应流。
    const receipt = await snapshotCaptureReceipt(apiSuccessResponse({
      status,
      requestId,
      operationId,
      etagVersion: version,
      meta: buildDefaultMeta({
        workRev: version,
        policyEpoch,
        controlEpoch,
        allowedActions: [
          'quick_capture',
          'classify_captures',
          'confirm_classification',
          'undo_classification',
          'morning_verify',
          'compute_priority_order',
        ],
      }),
      data,
    }));

    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status,
      body: receipt.replayBody,
      etagVersion: version,
      createdAt: new Date().toISOString(),
    });
    return new NextResponse(receipt.bodyText, receipt.responseInit);
  };

  try {
    const payload = parsed.data;
    switch (payload.action) {
      case 'quick_capture': {
        const { capture, version } = service.createQuickCapture({
          tenantId: actor.tenantId,
          projectId: payload.projectId,
          actorId: actor.actorId,
          rawContent: payload.rawContent,
          lazyLinks: payload.lazyLinks,
          sourceSurface: payload.sourceSurface,
          capturedAt: payload.capturedAt,
        });
        return finalize(201, version, { capture });
      }
      case 'classify_captures': {
        const { result, version } = service.classifyCapturesWithBot({
          tenantId: actor.tenantId,
          projectId: payload.projectId,
          captureIds: payload.captureIds,
          modelClassificationAuthorized: payload.modelClassificationAuthorized,
          scopedMemoryGrant: payload.scopedMemoryGrant,
          classifiedAt: payload.classifiedAt,
        });
        return finalize(200, version, { classification: result });
      }
      case 'confirm_classification': {
        const res = service.confirmCaptureClassification({
          tenantId: actor.tenantId,
          captureId: payload.captureId,
          overrideCategory: payload.overrideCategory,
          handoffLeadTo03: payload.handoffLeadTo03,
          confirmedAt: payload.confirmedAt,
        });
        return finalize(200, res.version, {
          capture: res.capture,
          todoCreatedNow: res.todoCreatedNow,
          handedTo03Now: res.handedTo03Now,
        });
      }
      case 'undo_classification': {
        const res = service.undoCaptureClassification({
          tenantId: actor.tenantId,
          captureId: payload.captureId,
          undoToken: payload.undoToken,
          undoneAt: payload.undoneAt,
        });
        return finalize(200, res.version, {
          capture: res.capture,
          restoredTodoId: res.restoredTodoId,
        });
      }
      case 'reclassify_capture': {
        const { capture, version } = service.reclassifyCapture({
          tenantId: actor.tenantId,
          captureId: payload.captureId,
          newCategory: payload.newCategory,
          reasonNote: payload.reasonNote,
        });
        return finalize(200, version, { capture });
      }
      case 'morning_verify': {
        const { report, version } = service.verifyYesterdayConclusions({
          tenantId: actor.tenantId,
          projectId: payload.projectId,
          businessDate: payload.businessDate,
          conclusions: payload.conclusions,
          currentEvidence: payload.currentEvidence,
          explicitOptIn: payload.explicitOptIn,
          checkedAt: payload.checkedAt,
        });
        return finalize(201, version, { verificationReport: report });
      }
      case 'assign_verification_followup': {
        const { item, version } = service.assignVerificationFollowUp({
          tenantId: actor.tenantId,
          projectId: payload.projectId,
          businessDate: payload.businessDate,
          conclusionId: payload.conclusionId,
          supplementOwnerActorId: payload.supplementOwnerActorId,
          reviewDate: payload.reviewDate,
        });
        return finalize(200, version, { item });
      }
      case 'compute_priority_order': {
        const { view, version } = service.computeMultiProjectPriorityOrder({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          businessDate: payload.businessDate,
          allowedProjectIds: actor.allowedProjectIds,
          tasks: payload.tasks,
          explicitOptIn: payload.explicitOptIn,
          generatedAt: payload.generatedAt,
        });
        return finalize(201, version, { priorityView: view });
      }
      case 'reorder_priority': {
        const { view, version } = service.reorderTodayPriority({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          businessDate: payload.businessDate,
          orderedItemIds: payload.orderedItemIds,
        });
        return finalize(200, version, { priorityView: view });
      }
    }
  } catch (err) {
    if (err instanceof CapturePriorityDomainError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      const code =
        err.httpStatus === 403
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
        err instanceof Error
          ? err.message
          : 'Capture/priority operation failed',
      requestId,
      operationId,
    });
  }
}
