import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ExecutionModeSchema } from '@contracts/identity';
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

const RegisterSkillBodySchema = z.object({
  action: z.literal('register_skill'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  skillId: z.string().min(4).max(128).optional(),
  name: z.string().min(1).max(160),
  summary: z.string().min(1).max(800),
  lifecycleStatus: z.enum(['draft', 'active', 'deprecated']).optional(),
  requiredTools: z.array(z.string().min(1).max(128)),
  requiredPermissions: z.array(z.string().min(1).max(128)),
  requiredCapabilities: z.array(z.string().min(1).max(128)),
  supportedTaskTags: z.array(z.string().min(1).max(64)).min(1),
  supportedExecutionModes: z.array(ExecutionModeSchema).min(1),
  activeToolId: z.string().min(2).max(128),
  verifiedPassRate: z.number().min(0).max(1).optional(),
  reuseCount: z.number().int().nonnegative().optional(),
  autoEnable: z.boolean().optional(),
});

const CompareSkillsBodySchema = z.object({
  action: z.literal('compare_skills'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  needSummary: z.string().min(1).max(1000),
  requiredTaskTags: z.array(z.string().min(1).max(64)).min(1),
  availableTools: z.array(z.string().min(1).max(128)),
  grantedPermissions: z.array(z.string().min(1).max(128)),
  availableCapabilities: z.array(z.string().min(1).max(128)).optional(),
  candidateSkillIds: z.array(z.string().min(4).max(128)).optional(),
});

const SelectSkillBodySchema = z.object({
  action: z.literal('select_skill'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  comparisonId: z.string().min(4).max(128),
  selectedSkillId: z.string().min(4).max(128),
  rationale: z.string().min(1).max(1000),
  explicitHumanConfirmed: z.boolean(),
});

const CheckCapabilityGapsBodySchema = z.object({
  action: z.literal('check_capability_gaps'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  skillId: z.string().min(4).max(128),
  targetToolId: z.string().min(2).max(128),
  sourceToolProfileOverride: ToolRuntimeProfileSchema.optional(),
  targetToolProfileOverride: ToolRuntimeProfileSchema.optional(),
});

const PostSkillsBodySchema = z.discriminatedUnion('action', [
  RegisterSkillBodySchema,
  CompareSkillsBodySchema,
  SelectSkillBodySchema,
  CheckCapabilityGapsBodySchema,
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
    message: err instanceof Error ? err.message : 'Invalid skills request',
    requestId,
    operationId,
  });
}

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getKnowledgeSkillsService();
  const skills = service.listSkills(actor.tenantId, actor.allowedProjectIds);
  const toolProfiles = service.listToolProfiles();
  const comparisons = service.listComparisons(
    actor.tenantId,
    actor.allowedProjectIds,
  );
  const gapReports = service.listGapReports(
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
      allowedActions: [
        'list_skills',
        'register_skill',
        'compare_skills',
        'check_capability_gaps',
      ],
    }),
    data: {
      skills,
      toolProfiles,
      comparisons,
      gapReports,
      authorizedTotalCount: skills.length,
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

  const parsed = PostSkillsBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid skills payload',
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
      'Idempotency-Key header is required for skills governance mutations',
      operationId,
    );
  }

  const scope = `skills:post:${payload.action}`;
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

  const service = getKnowledgeSkillsService();
  try {
    let status: 200 | 201 = 200;
    let etagVersion = policyEpoch;
    let data: Record<string, unknown>;

    switch (payload.action) {
      case 'register_skill': {
        const skill = service.registerSkill({
          skillId: payload.skillId,
          tenantId: actor.tenantId,
          projectId,
          actorId: actor.actorId,
          name: payload.name,
          summary: payload.summary,
          lifecycleStatus: payload.lifecycleStatus,
          requiredTools: payload.requiredTools,
          requiredPermissions: payload.requiredPermissions,
          requiredCapabilities: payload.requiredCapabilities,
          supportedTaskTags: payload.supportedTaskTags,
          supportedExecutionModes: payload.supportedExecutionModes,
          activeToolId: payload.activeToolId,
          verifiedPassRate: payload.verifiedPassRate,
          reuseCount: payload.reuseCount,
          autoEnable: payload.autoEnable,
        });
        status = 201;
        etagVersion = skill.version;
        data = { skill };
        break;
      }
      case 'compare_skills': {
        const comparison = service.compareSkillsForNeed({
          tenantId: actor.tenantId,
          projectId,
          actorId: actor.actorId,
          needSummary: payload.needSummary,
          requiredTaskTags: payload.requiredTaskTags,
          availableTools: payload.availableTools,
          grantedPermissions: payload.grantedPermissions,
          availableCapabilities: payload.availableCapabilities,
          candidateSkillIds: payload.candidateSkillIds,
        });
        status = 201;
        data = { comparison };
        break;
      }
      case 'select_skill': {
        const selection = service.selectSkillForReuse({
          tenantId: actor.tenantId,
          projectId,
          actorId: actor.actorId,
          comparisonId: payload.comparisonId,
          selectedSkillId: payload.selectedSkillId,
          rationale: payload.rationale,
          explicitHumanConfirmed: payload.explicitHumanConfirmed,
        });
        status = 201;
        data = { selection };
        break;
      }
      case 'check_capability_gaps': {
        const gapReport = service.detectCrossToolCapabilityGaps({
          tenantId: actor.tenantId,
          projectId,
          actorId: actor.actorId,
          skillId: payload.skillId,
          targetToolId: payload.targetToolId,
          sourceToolProfileOverride: payload.sourceToolProfileOverride,
          targetToolProfileOverride: payload.targetToolProfileOverride,
        });
        status = 200;
        data = { gapReport };
        break;
      }
    }

    const response = apiSuccessResponse({
      status,
      requestId,
      operationId,
      etagVersion,
      meta: buildDefaultMeta({
        policyEpoch,
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['compare_skills', 'check_capability_gaps', 'attempt_tool_switch'],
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
      status,
      body: clonedBody,
      etagVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    return mapSkillError(err, requestId, operationId);
  }
}
