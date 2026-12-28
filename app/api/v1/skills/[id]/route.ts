import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  KnowledgeSkillsError,
  ToolRuntimeProfileSchema,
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

const PatchSkillBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('attempt_tool_switch'),
    operationId: z.string().min(6).max(128).optional(),
    targetToolId: z.string().min(2).max(128),
    targetToolProfileOverride: ToolRuntimeProfileSchema.optional(),
  }),
  z.object({
    action: z.literal('update_skill_status'),
    operationId: z.string().min(6).max(128).optional(),
    lifecycleStatus: z.enum(['draft', 'active', 'deprecated']),
    explicitHumanConfirmed: z.boolean(),
  }),
]);

function mapSkillError(
  err: unknown,
  requestId: string,
  operationId: string | null,
): NextResponse {
  if (err instanceof KnowledgeSkillsError) {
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
    message: err instanceof Error ? err.message : 'Skill update failed',
    requestId,
    operationId,
  });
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
  const service = getKnowledgeSkillsService();
  const skill = service.getSkill(actor.tenantId, id, actor.allowedProjectIds);
  if (!skill || !runtime.policy.canAccessProject(actor, skill.projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: skill.version,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['attempt_tool_switch', 'update_skill_status'],
    }),
    data: {
      skill,
      toolProfiles: service.listToolProfiles(),
    },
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
  const service = getKnowledgeSkillsService();
  const existing = service.getSkill(actor.tenantId, id, actor.allowedProjectIds);
  if (
    !existing ||
    !runtime.policy.canAccessProject(actor, existing.projectId)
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

  const parsed = PatchSkillBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid skill patch payload',
      requestId,
    });
  }

  const payload = parsed.data;
  const operationId = extractOperationId(request, payload.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for skill mutations',
      operationId,
    );
  }

  const scope = `skills:${id}:patch:${payload.action}`;
  const paramsHash = computeCanonicalParamsHash({ skillId: id, payload });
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
    let nextVersion = existing.version;
    let data: Record<string, unknown>;

    if (payload.action === 'attempt_tool_switch') {
      const result = service.attemptSkillToolSwitch({
        tenantId: actor.tenantId,
        projectId: existing.projectId,
        actorId: actor.actorId,
        skillId: id,
        targetToolId: payload.targetToolId,
        expectedVersion: ifMatch.version,
        targetToolProfileOverride: payload.targetToolProfileOverride,
      });
      nextVersion = result.skill.version;
      data = {
        switched: result.switched,
        skill: result.skill,
        gapReport: result.gapReport,
      };
    } else {
      const skill = service.updateSkillLifecycleStatus({
        tenantId: actor.tenantId,
        projectId: existing.projectId,
        actorId: actor.actorId,
        skillId: id,
        expectedVersion: ifMatch.version,
        lifecycleStatus: payload.lifecycleStatus,
        explicitHumanConfirmed: payload.explicitHumanConfirmed,
      });
      nextVersion = skill.version;
      data = { skill };
    }

    const response = apiSuccessResponse({
      status: 200,
      requestId,
      operationId,
      etagVersion: nextVersion,
      meta: buildDefaultMeta({
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['attempt_tool_switch', 'update_skill_status'],
      }),
      data,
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
      etagVersion: nextVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    return mapSkillError(err, requestId, operationId);
  }
}
