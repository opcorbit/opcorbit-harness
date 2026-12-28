import { NextResponse } from 'next/server';
import { z } from 'zod';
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
import {
  getPersonalAutomationService,
  toPersonalAutomationContractRule,
} from '@/orchestration/personal-automation-d3a';
import {
  computeAllowedAutomationActions,
  mapAutomationErrorToResponse,
} from '../../_shared';

export const dynamic = 'force-dynamic';

const PauseAutomationBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  reason: z.string().min(1).max(400).optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const service = getPersonalAutomationService();

  const existing = service.getForOwner(
    id,
    actor.tenantId,
    actor.actorId,
    actor.allowedProjectIds,
  );
  if (!existing) {
    return uniformNotFoundResponse(requestId);
  }

  let rawBody: unknown = {};
  const contentLength = request.headers.get('content-length');
  if (contentLength !== '0') {
    const text = await request.text();
    if (text.trim().length > 0) {
      try {
        rawBody = JSON.parse(text);
      } catch {
        return apiErrorResponse({
          status: 422,
          code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
          message: 'Invalid JSON request body',
          requestId,
        });
      }
    }
  }

  const parsed = PauseAutomationBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid pause payload',
      requestId,
    });
  }

  const payload = parsed.data;
  const operationId = extractOperationId(request, payload.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required to pause a personal automation',
      operationId,
    );
  }

  const scope = `automations-draft:${id}:pause`;
  const paramsHash = computeCanonicalParamsHash({
    automationId: id,
    payload,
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

    const paused = service.pause(
      id,
      actor.tenantId,
      actor.actorId,
      actor.allowedProjectIds,
      {
        pausedBy: actor.actorId,
        reason: payload.reason,
        expectedVersion: ifMatch.version,
      },
    );

    const response = apiSuccessResponse({
      requestId,
      operationId,
      etagVersion: paused.version,
      meta: buildDefaultMeta({
        workRev: paused.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: computeAllowedAutomationActions(paused),
      }),
      data: {
        automation: paused,
        contractRule: toPersonalAutomationContractRule(paused),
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
      status: 200,
      body: clonedBody,
      etagVersion: paused.version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    return mapAutomationErrorToResponse(err, requestId, operationId);
  }
}
