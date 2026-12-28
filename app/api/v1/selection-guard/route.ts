import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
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
  SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND,
  getSelectionIsolationStore,
  type SelectionSourceInput,
} from '@/artifacts/selection-isolation-g2';

export const dynamic = 'force-dynamic';

const TextRangeSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('byte_range'),
    startByte: z.number().int().nonnegative(),
    endByte: z.number().int().positive(),
  }),
  z.object({
    mode: z.literal('char_range'),
    startChar: z.number().int().nonnegative(),
    endChar: z.number().int().positive(),
  }),
  z.object({
    mode: z.literal('line_range'),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  }),
]);

const CropRectSchema = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const SelectionSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('text'),
    itemId: z.string().min(2).max(128).optional(),
    sourceId: z.string().min(2).max(128),
    mimeType: z.enum(['text/plain', 'text/markdown']).optional(),
    fullText: z.string(),
    selection: TextRangeSchema,
    hiddenFields: z.record(z.string(), z.unknown()).optional(),
    annotations: z
      .array(z.object({ note: z.string(), author: z.string().optional() }))
      .optional(),
    forbiddenCanaryTokens: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    kind: z.literal('structured_json'),
    itemId: z.string().min(2).max(128).optional(),
    sourceId: z.string().min(2).max(128),
    document: z.record(z.string(), z.unknown()),
    selectedFieldPaths: z.array(z.string().min(1)).min(1),
    forbiddenCanaryTokens: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    kind: z.literal('image'),
    itemId: z.string().min(2).max(128).optional(),
    sourceId: z.string().min(2).max(128),
    mimeType: z.string().min(3).max(128),
    imageBytes: z.string().min(1),
    crop: CropRectSchema.optional(),
    hiddenFields: z.record(z.string(), z.unknown()).optional(),
    forbiddenCanaryTokens: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    kind: z.literal('binary'),
    itemId: z.string().min(2).max(128).optional(),
    sourceId: z.string().min(2).max(128),
    mimeType: z.string().min(1).max(128),
    rawBytes: z.string(),
    forbiddenCanaryTokens: z.array(z.string().min(1)).optional(),
  }),
]);

const EvaluateSelectionGuardBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64),
  sources: z.array(SelectionSourceSchema).min(1).max(32),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const store = getSelectionIsolationStore();
  const { actor } = auth.context;
  const bundles = store.listAuthorizedBundles(actor);

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['evaluate_selection_isolation', 'remove_selection_item'],
    }),
    data: {
      bundles,
      authorizedVisibleCount: bundles.length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor, session } = auth.context;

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

  const operationId = extractOperationId(
    request,
    rawBody && typeof rawBody === 'object'
      ? (rawBody as Record<string, unknown>)['operationId']
      : undefined,
  );

  // P1-7: Mandatory Idempotency-Key
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for selection-guard evaluation',
      operationId,
    );
  }

  const parsed = EvaluateSelectionGuardBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid selection-guard payload',
      requestId,
      operationId,
    });
  }

  const body = parsed.data;
  const scope = `selection-guard:post:${body.projectId}`;
  const paramsHash = computeCanonicalParamsHash({
    projectId: body.projectId,
    sources: body.sources,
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

  // P1-7: Mandatory If-Match pinned to current tenant policyEpoch
  const currentPolicyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected policyEpoch "v${currentPolicyEpoch}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== currentPolicyEpoch) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match policyEpoch mismatch: expected "v${currentPolicyEpoch}"`,
      requestId,
      operationId,
    });
  }

  // P0-2: C01 revocation + heartbeat fail-closed fence
  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      null,
      session?.controlEpoch,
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

  const store = getSelectionIsolationStore();
  const result = store.evaluateAndRecordBundle({
    actor,
    projectId: body.projectId,
    policyEpoch: currentPolicyEpoch,
    sources: body.sources as SelectionSourceInput[],
  });

  if (!result.ok) {
    if (result.status === 404) {
      return uniformNotFoundResponse(requestId);
    }
    const failBody = {
      ok: false as const,
      status: 422 as const,
      code: SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND,
      message: result.reason,
      requestId,
      operationId,
      clearClientCache: false,
      outboundBlocked: true,
      outboundPayloadBytes: 0,
      outboundRequestsSent: 0,
      proof: result.bundle?.proof ?? null,
      bundle: result.bundle ?? null,
    };
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status: 422,
      body: failBody,
      createdAt: new Date().toISOString(),
    });
    return NextResponse.json(failBody, {
      status: 422,
      headers: {
        'Cache-Control': 'no-store',
        'x-request-id': requestId,
      },
    });
  }

  const response = apiSuccessResponse({
    status: 201,
    requestId,
    operationId,
    etagVersion: result.bundle.version,
    meta: buildDefaultMeta({
      policyEpoch: currentPolicyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['remove_selection_item', 'dispatch_isolated_round'],
    }),
    data: {
      bundle: result.bundle,
      proof: result.bundle.proof,
      metrics: result.bundle.metrics,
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
    etagVersion: result.bundle.version,
    createdAt: new Date().toISOString(),
  });

  return response;
}
