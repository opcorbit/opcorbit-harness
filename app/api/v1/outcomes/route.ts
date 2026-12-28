import { NextResponse } from 'next/server';
import { z } from 'zod';
import { SessionPreviewConversionSchema } from '@contracts/extended-w3';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  OutcomesDomainError,
  getOutcomesP1Service,
} from '@/orchestration/outcomes-p1';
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

const CreateOutcomeBodySchema = z.object({
  action: z.literal('create_next_step').default('create_next_step'),
  operationId: z.string().min(6).max(128).optional(),
  outcomeId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  sourceKind: z.enum(['opportunity', 'release', 'conversation', 'work_node']),
  sourceId: z.string().min(3).max(128),
  sourceVersion: z.number().int().min(1),
  sourceDigestSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  nextStepKey: z.string().min(1).max(128),
  ownerActorId: z.string().min(3).max(64).optional(),
  title: z.string().min(1).max(240),
  summary: z.string().min(1).max(2000),
  followUpDueAt: z.string().nullable().optional(),
  originalLedgerDigestSha256: z.string().nullable().optional(),
  externalSend: z.boolean().optional(),
  mutateOriginalLedger: z.boolean().optional(),
});

const CreateEodCloseoutBodySchema = z.object({
  action: z.literal('eod_closeout'),
  operationId: z.string().min(6).max(128).optional(),
  closeoutId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  businessDate: z.string().min(8).max(32),
  sourceConversion: SessionPreviewConversionSchema,
  originalMinutesId: z.string().min(3).max(128),
  originalMinutesVersion: z.number().int().min(1),
  originalMinutesDigestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  items: z
    .array(
      z.object({
        previewId: z.string().min(3).max(128),
        title: z.string().min(1).max(240),
        disposition: z.enum(['work_item', 'draft']),
        targetId: z.string().min(3).max(128),
        outcomeId: z.string().min(4).max(128).nullable().optional(),
        eodStatus: z.enum([
          'signed_off',
          'awaiting_evidence',
          'undispatched_draft',
        ]),
        evidenceNote: z.string().min(1).max(1000),
        adoptedFromMinutesExcerpt: z.string().min(1).max(1000),
      }),
    )
    .min(1),
  externalSend: z.boolean().optional(),
});

const SplitRequirementBodySchema = z.object({
  action: z.literal('split_requirement'),
  operationId: z.string().min(6).max(128).optional(),
  splitId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  requirementId: z.string().min(3).max(128),
  requirementTitle: z.string().min(1).max(240),
  calendarAssumptionNote: z.string().min(1).max(1000),
  packages: z
    .array(
      z.object({
        packageId: z.string().min(2).max(128),
        title: z.string().min(1).max(240),
        ownerActorId: z.string().min(3).max(64),
        roleKind: z.enum(['contract_maintainer', 'implementation_package']),
        inputs: z.array(z.string().min(1)).min(1),
        outputs: z.array(z.string().min(1)).min(1),
        dependsOnPackageIds: z.array(z.string().min(2)),
        acceptanceCriteria: z.array(z.string().min(1)).min(1),
        estimatedPersonDays: z.number().positive(),
        calendarDaysAssumption: z.number().positive(),
      }),
    )
    .min(1),
});

const PostOutcomesBodySchema = z.union([
  CreateEodCloseoutBodySchema,
  SplitRequirementBodySchema,
  CreateOutcomeBodySchema,
]);

function mapOutcomeErrorCode(err: OutcomesDomainError) {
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

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getOutcomesP1Service();
  const version = service.getTenantVersion(actor.tenantId);
  const outcomes = service.listOutcomes(actor.tenantId, actor.allowedProjectIds);
  const eodCloseouts = service.listEodCloseouts(
    actor.tenantId,
    actor.allowedProjectIds,
  );
  const requirementSplits = service.listRequirementSplits(
    actor.tenantId,
    actor.allowedProjectIds,
  );

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'create_next_step',
        'record_followup',
        'pause_or_reopen_outcome',
        'eod_closeout',
        'split_requirement',
      ],
    }),
    data: {
      outcomes,
      activeTodoCount: outcomes.filter((o) => o.inActiveTodoList).length,
      eodCloseouts,
      requirementSplits,
      originalLedgerMutationsCount: 0,
      externalAutoSendBlocked: true,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getOutcomesP1Service();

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

  const parsed = PostOutcomesBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid outcomes request payload',
      requestId,
    });
  }

  const data = parsed.data;
  const projectId = data.projectId ?? actor.allowedProjectIds[0];
  if (!projectId || !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for outcomes mutations',
      operationId,
    );
  }

  const scope = `outcomes:${actor.tenantId}:${data.action}:post`;
  const paramsHash = computeCanonicalParamsHash({
    projectId,
    payload: data,
  });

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
    let responseData: Record<string, unknown>;
    let nextVersion: number;

    if (data.action === 'eod_closeout') {
      const res = service.createEodThreeItemCloseout({
        closeoutId: data.closeoutId,
        tenantId: actor.tenantId,
        projectId,
        actorId: actor.actorId,
        businessDate: data.businessDate,
        sourceConversion: data.sourceConversion,
        originalMinutesId: data.originalMinutesId,
        originalMinutesVersion: data.originalMinutesVersion,
        originalMinutesDigestSha256: data.originalMinutesDigestSha256,
        items: data.items,
        externalSend: data.externalSend,
      });
      responseData = { closeout: res.closeout };
      nextVersion = res.tenantVersion;
    } else if (data.action === 'split_requirement') {
      const res = service.splitEngineeringRequirement({
        splitId: data.splitId,
        tenantId: actor.tenantId,
        projectId,
        requirementId: data.requirementId,
        requirementTitle: data.requirementTitle,
        createdByActorId: actor.actorId,
        calendarAssumptionNote: data.calendarAssumptionNote,
        packages: data.packages,
      });
      responseData = { requirementSplit: res.split };
      nextVersion = res.tenantVersion;
    } else {
      const res = service.createOutcomeNextStep({
        outcomeId: data.outcomeId,
        tenantId: actor.tenantId,
        projectId,
        sourceKind: data.sourceKind,
        sourceId: data.sourceId,
        sourceVersion: data.sourceVersion,
        sourceDigestSha256: data.sourceDigestSha256,
        nextStepKey: data.nextStepKey,
        ownerActorId: data.ownerActorId ?? actor.actorId,
        title: data.title,
        summary: data.summary,
        followUpDueAt: data.followUpDueAt ?? null,
        originalLedgerDigestSha256: data.originalLedgerDigestSha256 ?? null,
        externalSend: data.externalSend,
        mutateOriginalLedger: data.mutateOriginalLedger,
      });
      responseData = { outcome: res.outcome };
      nextVersion = res.tenantVersion;
    }

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: nextVersion,
      meta: buildDefaultMeta({
        workRev: nextVersion,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['record_followup', 'pause', 'terminate', 'reopen'],
      }),
      data: responseData,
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
      etagVersion: nextVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof OutcomesDomainError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code: mapOutcomeErrorCode(err),
        message: `${err.code}: ${err.message}`,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        err instanceof Error ? err.message : 'Outcomes operation failed',
      requestId,
      operationId,
    });
  }
}
