import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import { getAnnotationsP3Service } from '@/artifacts/annotations-p3';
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

const SuiteMemberSchema = z.object({
  artifactId: z.string().min(3).max(128),
  artifactKind: z.enum([
    'brand_onepager_04',
    'evidence_export',
    'audit_pack',
    'companion_file',
  ]),
  version: z.number().int().min(1),
  evidenceVersion: z.number().int().min(1),
  policyEpoch: z.number().int().min(1),
  sha256Digest: z.string().regex(/^[a-f0-9]{64}$/),
  byteLength: z.number().int().positive(),
  approvalStatus: z.enum([
    'draft_pending_review',
    'approved_internal_only',
    'returned_for_revision',
    'invalidated',
  ]),
});

const RetrieveSuiteBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  suiteId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64),
  opportunityId: z.string().min(3).max(128),
  releaseId: z.string().min(3).max(128),
  artifacts: z.array(SuiteMemberSchema).min(1).optional(),
  visibleToOperator: z.boolean().optional(),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getAnnotationsP3Service();
  const url = new URL(request.url);
  const opportunityId = url.searchParams.get('opportunityId');
  const releaseId = url.searchParams.get('releaseId');
  const projectId = url.searchParams.get('projectId');

  if (opportunityId && releaseId && projectId) {
    const res = service.verifyAndRetrieveDeliverableSuite({
      actor,
      projectId,
      opportunityId,
      releaseId,
      requestId,
    });
    if (!res.ok) {
      if (res.status === 404) return uniformNotFoundResponse(requestId);
      const codeMap = {
        403: 'FORBIDDEN_ACTION',
        409: 'CONFLICT_PARAMS_OR_INVALIDATED',
        412: 'PRECONDITION_VERSION_MISMATCH',
        422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      } as const;
      return apiErrorResponse({
        status: res.status,
        code: codeMap[res.status],
        message: `${res.code}: ${res.message}`,
        requestId,
      });
    }
    return apiSuccessResponse({
      requestId,
      etagVersion: service.getBoardVersion(),
      meta: buildDefaultMeta({
        workRev: res.data.approvedVersion,
        policyEpoch: res.data.policyEpoch,
        controlEpoch: runtime.controlPlane.getControlEpoch(
          actor.tenantId,
          opportunityId,
        ),
        allowedActions: ['retrieve_deliverable_suite'],
      }),
      data: {
        suite: res.data,
        bundleVersionConsistent: res.data.bundleVersionConsistent,
      },
    });
  }

  const suites = service.listAuthorizedSuites(actor);
  return apiSuccessResponse({
    requestId,
    etagVersion: service.getBoardVersion(),
    meta: buildDefaultMeta({
      workRev: service.getBoardVersion(),
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['retrieve_deliverable_suite'],
    }),
    data: {
      suites,
      authorizedVisibleCount: suites.length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getAnnotationsP3Service();

  let rawBody: Record<string, unknown>;
  try {
    const parsedJson = (await request.json()) as unknown;
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      throw new Error('Body must be an object');
    }
    rawBody = parsedJson as Record<string, unknown>;
  } catch {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid JSON request body',
      requestId,
    });
  }

  const operationId = extractOperationId(request, rawBody['operationId']);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for deliverable suite retrieval registration',
      operationId,
    );
  }

  const scope = `annotations:suites:post:${String(rawBody['releaseId'] ?? 'unknown')}`;
  const paramsHash = computeCanonicalParamsHash(rawBody);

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

  const expectedVersion = service.getBoardVersion();
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${expectedVersion}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== expectedVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${expectedVersion}"`,
      requestId,
      operationId,
    });
  }

  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      typeof rawBody['opportunityId'] === 'string' ? rawBody['opportunityId'] : null,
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

  const parsed = RetrieveSuiteBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid suite payload',
      requestId,
      operationId,
    });
  }

  const res = service.verifyAndRetrieveDeliverableSuite({
    actor,
    suiteId: parsed.data.suiteId,
    projectId: parsed.data.projectId,
    opportunityId: parsed.data.opportunityId,
    releaseId: parsed.data.releaseId,
    artifacts: parsed.data.artifacts,
    visibleToOperator: parsed.data.visibleToOperator,
    requestId,
  });

  if (!res.ok) {
    if (res.status === 404) return uniformNotFoundResponse(requestId);
    const codeMap = {
      403: 'FORBIDDEN_ACTION',
      409: 'CONFLICT_PARAMS_OR_INVALIDATED',
      412: 'PRECONDITION_VERSION_MISMATCH',
      422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    } as const;
    return apiErrorResponse({
      status: res.status,
      code: codeMap[res.status],
      message: `${res.code}: ${res.message}`,
      requestId,
      operationId,
    });
  }

  const nextVersion = service.getBoardVersion();
  const response = apiSuccessResponse({
    status: 201,
    requestId,
    operationId,
    etagVersion: nextVersion,
    meta: buildDefaultMeta({
      workRev: res.data.approvedVersion,
      policyEpoch: res.data.policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(
        actor.tenantId,
        parsed.data.opportunityId,
      ),
      allowedActions: ['retrieve_deliverable_suite'],
    }),
    data: {
      suite: res.data,
      bundleVersionConsistent: res.data.bundleVersionConsistent,
      boardVersion: nextVersion,
    },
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
}
