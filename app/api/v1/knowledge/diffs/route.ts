import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  KnowledgeSkillsError,
  MonitoredSectionSchema,
  getKnowledgeSkillsService,
} from '@/domain/agents/knowledge-skills';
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

const ComputeDiffBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  monitorId: z.string().min(2).max(128),
  sourceRef: z.string().min(1).max(256),
  beforeVersionLabel: z.string().min(1).max(120),
  afterVersionLabel: z.string().min(1).max(120),
  beforeSections: z.array(MonitoredSectionSchema),
  afterSections: z.array(MonitoredSectionSchema),
  ignoreWhitespaceOnly: z.boolean().optional(),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getKnowledgeSkillsService();
  const diffs = service.listMonitoredDiffs(
    actor.tenantId,
    actor.allowedProjectIds,
  );
  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: policyEpoch,
    meta: buildDefaultMeta({
      policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['list_monitored_diffs', 'compute_monitored_diff'],
    }),
    data: {
      diffs,
      authorizedTotalCount: diffs.length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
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

  const parsed = ComputeDiffBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid diff payload',
      requestId,
    });
  }

  const payload = parsed.data;
  const projectId = payload.projectId ?? actor.allowedProjectIds[0];
  if (!projectId || !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, payload.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for monitored diff creation',
      operationId,
    );
  }

  const scope = 'knowledge:diffs:post';
  const paramsHash = computeCanonicalParamsHash({ projectId, payload });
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

  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${policyEpoch}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== policyEpoch) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${policyEpoch}"`,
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
    const service = getKnowledgeSkillsService();
    const diff = service.computeMonitoredDiff({
      tenantId: actor.tenantId,
      projectId,
      actorId: actor.actorId,
      monitorId: payload.monitorId,
      sourceRef: payload.sourceRef,
      beforeVersionLabel: payload.beforeVersionLabel,
      afterVersionLabel: payload.afterVersionLabel,
      beforeSections: payload.beforeSections,
      afterSections: payload.afterSections,
      ignoreWhitespaceOnly: payload.ignoreWhitespaceOnly,
    });

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: policyEpoch,
      meta: buildDefaultMeta({
        policyEpoch,
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['list_monitored_diffs'],
      }),
      data: { diff },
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
      status: 201,
      body: clonedBody,
      etagVersion: policyEpoch,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof KnowledgeSkillsError) {
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.httpStatus === 403
            ? 'FORBIDDEN_ACTION'
            : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Monitored diff failed',
      requestId,
      operationId,
    });
  }
}
