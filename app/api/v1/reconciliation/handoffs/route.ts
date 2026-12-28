import { NextResponse } from 'next/server';
import { z } from 'zod';
import { HandoffIdSchema, HandoffTargetSchema } from '@contracts/handoff-r0';
import { ProjectIdSchema, Sha256HexSchema } from '@contracts/identity';
import {
  getReconciliationService,
  HandoffCarryItemSchema,
  ReconciliationDomainError,
} from '@/domain/reconciliation';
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
  idempotencyKeyRequiredResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const DispatchHandoffBodySchema = z.object({
  action: z.literal('dispatch'),
  operationId: z.string().min(6).max(128).optional(),
  handoffGroupId: z.string().min(6).max(128),
  projectId: ProjectIdSchema,
  workItemId: z.string().min(4).max(64),
  sourceThreadId: z.string().min(4).max(128),
  sourceVersion: z.number().int().positive(),
  approvalVersion: z.number().int().positive(),
  explicitlyAuthorized: z.boolean().optional(),
  alignedUsIds: z.array(z.string().min(3).max(32)).min(1),
  sharedExcerptText: z.string().min(1).max(4000).optional(),
  sharedExcerptDigest: Sha256HexSchema.optional(),
  targets: z.array(HandoffTargetSchema).min(1).max(2),
  attemptAutoExternalDispatch: z.boolean().optional(),
  carryItems: z.array(HandoffCarryItemSchema).optional(),
  syntheticOnly: z.literal(true),
  createdAt: z.iso.datetime().optional(),
});

const RecordReturnBodySchema = z.object({
  action: z.literal('record_return'),
  operationId: z.string().min(6).max(128).optional(),
  handoffGroupId: z.string().min(6).max(128),
  handoffId: HandoffIdSchema,
  gateId: z.string().min(3).max(64),
  targetThreadId: z.string().min(4).max(128),
  returnedForSourceVersion: z.number().int().positive(),
  returnPayloadDigest: Sha256HexSchema,
  returnLocation: z.string().min(3).max(200),
  coveredUsIds: z.array(z.string().min(3).max(32)).optional(),
  syntheticOnly: z.literal(true),
  returnedAt: z.iso.datetime().optional(),
});

const HandoffsPostSchema = z.discriminatedUnion('action', [
  DispatchHandoffBodySchema,
  RecordReturnBodySchema,
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getReconciliationService();
  const version = service.getTenantVersion(actor.tenantId);
  const ledgers = service.listHandoffLedgers(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['dispatch_dual_target_handoff', 'record_handoff_return'],
    }),
    data: {
      handoffs: ledgers,
      count: ledgers.length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getReconciliationService();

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

  const parsed = HandoffsPostSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid dual-target handoff payload (syntheticOnly=true required)',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  if (!operationId) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'operationId (body or x-operation-id header) is required',
      requestId,
    });
  }

  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `reconciliation:${actor.tenantId}:handoffs:${parsed.data.action}`;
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
        ...(idem.record.etagVersion !== undefined
          ? { ETag: `"v${idem.record.etagVersion}"` }
          : {}),
      },
    });
  }

  const currentVersion = service.getTenantVersion(actor.tenantId);
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state !== 'valid' || ifMatch.version !== currentVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${currentVersion}"`,
      requestId,
      operationId,
    });
  }

  try {
    if (parsed.data.action === 'dispatch') {
      const { ledger, version } = service.dispatchHandoff({
        handoffGroupId: parsed.data.handoffGroupId,
        tenantId: actor.tenantId,
        projectId: parsed.data.projectId,
        workItemId: parsed.data.workItemId,
        sourceThreadId: parsed.data.sourceThreadId,
        sourceVersion: parsed.data.sourceVersion,
        approvalVersion: parsed.data.approvalVersion,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        requestedByActorId: actor.actorId,
        explicitlyAuthorized: parsed.data.explicitlyAuthorized,
        alignedUsIds: parsed.data.alignedUsIds,
        sharedExcerptText: parsed.data.sharedExcerptText,
        sharedExcerptDigest: parsed.data.sharedExcerptDigest,
        targets: parsed.data.targets,
        attemptAutoExternalDispatch: parsed.data.attemptAutoExternalDispatch,
        carryItems: parsed.data.carryItems,
        syntheticOnly: parsed.data.syntheticOnly,
        createdAt: parsed.data.createdAt,
      });

      const response = apiSuccessResponse({
        status: 201,
        requestId,
        operationId,
        etagVersion: version,
        meta: buildDefaultMeta({
          workRev: version,
          policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
          controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
          allowedActions: ['record_handoff_return'],
        }),
        data: { ledger },
      });

      const clonedBody = (await response.clone().json()) as Record<string, unknown>;
      runtime.recordIdempotency({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        status: 201,
        body: clonedBody,
        etagVersion: version,
        createdAt: new Date().toISOString(),
      });

      return response;
    }

    const { ledger, handoffReturn, version } = service.recordHandoffReturn({
      tenantId: actor.tenantId,
      handoffGroupId: parsed.data.handoffGroupId,
      handoffId: parsed.data.handoffId,
      gateId: parsed.data.gateId,
      targetThreadId: parsed.data.targetThreadId,
      returnedForSourceVersion: parsed.data.returnedForSourceVersion,
      returnPayloadDigest: parsed.data.returnPayloadDigest,
      returnLocation: parsed.data.returnLocation,
      coveredUsIds: parsed.data.coveredUsIds,
      acceptedByActorId: actor.actorId,
      returnedAt: parsed.data.returnedAt,
    });

    const response = apiSuccessResponse({
      status: 200,
      requestId,
      operationId,
      etagVersion: version,
      meta: buildDefaultMeta({
        workRev: version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['view_handoff_alignment'],
      }),
      data: { ledger, handoffReturn },
    });

    const clonedBody = (await response.clone().json()) as Record<string, unknown>;
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status: 200,
      body: clonedBody,
      etagVersion: version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof ReconciliationDomainError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.httpStatus === 403
            ? 'FORBIDDEN_ACTION'
            : err.httpStatus === 409
              ? 'CONFLICT_PARAMS_OR_INVALIDATED'
              : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Handoff dispatch failed',
      requestId,
      operationId,
    });
  }
}
