import { z } from 'zod';
import {
  DeviceTrustPolicyError,
  getDeviceTrustService,
} from '@/policy';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  parseIfMatchVersion,
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const ResourceTypeSchema = z.enum(['release', 'deliverable_draft', 'work_item']);

const DecisionPostBodySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('decision'),
    resourceType: ResourceTypeSchema,
    resourceId: z.string().min(4).max(128),
    projectId: z.string().min(3).max(64),
    opportunityId: z.string().min(3).max(64).optional(),
    action: z.enum([
      'approve',
      'return_for_revision',
      'revoke',
      'cancel',
      'reassign',
    ]),
    deviceId: z.string().min(4).max(128),
    deviceTrustId: z.string().min(6).max(128).optional(),
    deviceToken: z.string().min(1).max(256).optional(),
    operationId: z.string().min(6).max(128).optional(),
    expectedIfMatchVersion: z.number().int().positive().optional(),
    expectedPolicyEpoch: z.number().int().positive().optional(),
    expectedControlEpoch: z.number().int().positive().optional(),
    reason: z.string().max(400).optional(),
    reassignToExecutorId: z.string().min(3).max(128).optional(),
  }),
  z.object({
    kind: z.literal('evidence_revision'),
    resourceType: ResourceTypeSchema,
    resourceId: z.string().min(4).max(128),
    projectId: z.string().min(3).max(64),
    reason: z.string().max(400).optional(),
  }),
  z.object({
    kind: z.literal('late_result'),
    resourceType: ResourceTypeSchema,
    resourceId: z.string().min(4).max(128),
    projectId: z.string().min(3).max(64),
    sourceDeviceId: z.string().min(4).max(128),
    sourceExecutorId: z.string().min(3).max(128),
    reportedForVersion: z.number().int().positive(),
    payloadSummary: z.string().min(1).max(500),
  }),
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const deviceService = getDeviceTrustService();

  const deviceTrustId = request.headers.get('x-opcorbit-device-trust-id')?.trim();
  if (deviceTrustId) {
    const token = request.headers.get('x-opcorbit-device-token')?.trim() ?? '';
    const check = deviceService.verifyDeviceAccess({
      deviceTrustId,
      deviceToken: token,
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      vector: 'api_request',
    });
    if (!check.allowed) {
      return apiErrorResponse({
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: check.reason,
        requestId,
        clearClientCache: true,
      });
    }
  }

  const url = new URL(request.url);
  const resourceTypeRaw = url.searchParams.get('resourceType') ?? 'deliverable_draft';
  const resourceId = url.searchParams.get('resourceId');
  const parsedType = ResourceTypeSchema.safeParse(resourceTypeRaw);
  if (!parsedType.success || !resourceId) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Query params resourceType and resourceId are required',
      requestId,
    });
  }

  const res = deviceService.getResource(
    actor.tenantId,
    parsedType.data,
    resourceId,
  );
  if (!res || !runtime.policy.canAccessProject(actor, res.projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: res.version,
    meta: buildDefaultMeta({
      workRev: res.version,
      policyEpoch: res.policyEpoch,
      controlEpoch: res.controlEpoch,
      allowedActions: ['submit_decision'],
    }),
    data: {
      resource: res,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const deviceService = getDeviceTrustService();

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

  const parsed = DecisionPostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid dual-device decision payload',
      requestId,
    });
  }

  if (!runtime.policy.canAccessProject(actor, parsed.data.projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  if (parsed.data.kind === 'evidence_revision') {
    try {
      const updated = deviceService.invalidateResourceOnEvidenceRevision({
        tenantId: actor.tenantId,
        resourceType: parsed.data.resourceType,
        resourceId: parsed.data.resourceId,
        actorId: actor.actorId,
        reason: parsed.data.reason,
      });
      return apiSuccessResponse({
        requestId,
        etagVersion: updated.version,
        meta: buildDefaultMeta({
          workRev: updated.version,
          policyEpoch: updated.policyEpoch,
          controlEpoch: updated.controlEpoch,
          allowedActions: ['review_revised_evidence'],
        }),
        data: {
          resource: updated,
        },
      });
    } catch (err) {
      if (err instanceof DeviceTrustPolicyError && err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message:
          err instanceof Error ? err.message : 'Failed to revise evidence',
        requestId,
      });
    }
  }

  if (parsed.data.kind === 'late_result') {
    try {
      const quarantined = deviceService.recordLateStaleResult({
        tenantId: actor.tenantId,
        resourceType: parsed.data.resourceType,
        resourceId: parsed.data.resourceId,
        sourceDeviceId: parsed.data.sourceDeviceId,
        sourceExecutorId: parsed.data.sourceExecutorId,
        reportedForVersion: parsed.data.reportedForVersion,
        payloadSummary: parsed.data.payloadSummary,
      });
      return apiSuccessResponse({
        requestId,
        etagVersion: quarantined.resource.version,
        meta: buildDefaultMeta({
          workRev: quarantined.resource.version,
          policyEpoch: quarantined.resource.policyEpoch,
          controlEpoch: quarantined.resource.controlEpoch,
          allowedActions: ['inspect_late_result'],
        }),
        data: quarantined,
      });
    } catch (err) {
      if (err instanceof DeviceTrustPolicyError && err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message:
          err instanceof Error ? err.message : 'Failed to quarantine late result',
        requestId,
      });
    }
  }

  // kind === 'decision'
  const operationId =
    extractOperationId(request, parsed.data.operationId) ??
    `op_dec_${requestId}`;
  const idempotencyKey = extractIdempotencyKey(request);

  const ifMatchHeader = request.headers.get('if-match');
  let expectedVersion = parsed.data.expectedIfMatchVersion;
  if (ifMatchHeader !== null) {
    const parsedIfMatch = parseIfMatchVersion(ifMatchHeader);
    if (parsedIfMatch.state !== 'valid') {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: 'Invalid If-Match header format',
        requestId,
        operationId,
      });
    }
    expectedVersion = parsedIfMatch.version;
  }

  if (expectedVersion === undefined) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: 'If-Match version header or expectedIfMatchVersion is required for F08 decisions',
      requestId,
      operationId,
    });
  }

  const deviceTrustId =
    parsed.data.deviceTrustId ??
    request.headers.get('x-opcorbit-device-trust-id')?.trim();
  const deviceToken =
    parsed.data.deviceToken ??
    request.headers.get('x-opcorbit-device-token')?.trim();

  const result = deviceService.submitDualDeviceDecision({
    resourceType: parsed.data.resourceType,
    resourceId: parsed.data.resourceId,
    tenantId: actor.tenantId,
    projectId: parsed.data.projectId,
    opportunityId: parsed.data.opportunityId,
    action: parsed.data.action,
    actorId: actor.actorId,
    deviceId: parsed.data.deviceId,
    deviceTrustId,
    deviceToken,
    operationId,
    idempotencyKey,
    expectedIfMatchVersion: expectedVersion,
    expectedPolicyEpoch: parsed.data.expectedPolicyEpoch,
    expectedControlEpoch: parsed.data.expectedControlEpoch,
    reason: parsed.data.reason,
    reassignToExecutorId: parsed.data.reassignToExecutorId,
  });

  if (!result.committed) {
    if (result.httpStatus === 401) {
      return apiErrorResponse({
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: result.message,
        requestId,
        operationId,
        clearClientCache: true,
        headers: { 'X-OpcOrbit-Screen-Clear': 'true' },
      });
    }
    return apiErrorResponse({
      status: result.httpStatus,
      code: result.code,
      message: result.message,
      requestId,
      operationId,
      headers: {
        'X-OpcOrbit-Latest-Version': `v${result.latestResource.version}`,
      },
    });
  }

  return apiSuccessResponse({
    requestId,
    operationId,
    etagVersion: result.resource.version,
    meta: buildDefaultMeta({
      workRev: result.resource.version,
      policyEpoch: result.resource.policyEpoch,
      controlEpoch: result.resource.controlEpoch,
      allowedActions: ['view_decision_log'],
    }),
    data: {
      committed: true,
      replayed: result.replayed,
      priorApprovalInvalidated: result.priorApprovalInvalidated,
      decision: result.decision,
      resource: result.resource,
    },
    headers: result.replayed ? { 'X-Idempotency-Replayed': 'true' } : undefined,
  });
}
