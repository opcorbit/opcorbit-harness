import { NextResponse } from 'next/server';
import { z } from 'zod';
import { EngineeringEvidenceStageSchema } from '@contracts/extended-w3';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  CommitShaSchema,
  ForbiddenExecutionActionSchema,
  P5_READ_ONLY_BANNER,
  getEngineeringEvidenceP5Service,
} from '@/artifacts/engineering-evidence-p5';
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

const CreateEngineeringBoardBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64),
  title: z.string().min(1).max(240),
  workspaceId: z.string().min(1).max(160),
  repoSlug: z.string().min(1).max(160),
  branchName: z.string().min(1).max(160),
  commitSha: CommitShaSchema,
  stage: EngineeringEvidenceStageSchema,
  prNumber: z.number().int().positive().nullable().optional(),
  mergeCommitSha: CommitShaSchema.nullable().optional(),
  mergedAt: z.iso.datetime().nullable().optional(),
  deploymentRef: z.string().min(1).max(160).nullable().optional(),
  deploymentEnvironment: z.string().min(1).max(80).nullable().optional(),
  deployedAt: z.iso.datetime().nullable().optional(),
  claimDeployed: z.boolean().optional(),
  evidenceSummary: z.string().min(1).max(2000),
  sanitized: z.boolean().optional(),
  confirmBaselineNow: z.boolean().optional(),
  visibleToOperator: z.boolean().optional(),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getEngineeringEvidenceP5Service();
  const url = new URL(request.url);
  const stageParam = url.searchParams.get('stage');
  const stageParsed = stageParam
    ? EngineeringEvidenceStageSchema.safeParse(stageParam)
    : null;

  if (stageParam && (!stageParsed || !stageParsed.success)) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid stage query parameter (allowed: modified, merged, deployed)',
      requestId,
    });
  }

  const boards = service.listAuthorizedBoards(
    actor,
    stageParsed?.success ? stageParsed.data : undefined,
  );
  const collectionVersion = service.getCollectionVersion();

  return apiSuccessResponse({
    requestId,
    etagVersion: collectionVersion,
    meta: buildDefaultMeta({
      workRev: collectionVersion,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'confirm_baseline',
        'localize_error',
        'return_issues',
        'reverify_issues',
        'update_stage',
      ],
      blockingReasons: ['engineering_execution_forbidden_read_only'],
    }),
    data: {
      readOnlyBanner: P5_READ_ONLY_BANNER,
      readOnly: true,
      engineeringExecutionForbidden: true,
      collectionVersion,
      boards,
      authorizedVisibleCount: boards.length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getEngineeringEvidenceP5Service();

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

  // P1-7: Mandatory Idempotency-Key on ALL mutation requests
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for engineering evidence review creation',
      operationId,
    );
  }

  const scope = `engineering-review:post:${String(rawBody['projectId'] ?? 'unknown')}`;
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

  // P1-7: Mandatory If-Match on ALL mutation requests
  const expectedVersion = service.getCollectionVersion();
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

  // P0-2: C01 revocation fence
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

  // Strictly block any command / merge / deploy execution attempt
  const actionVal = rawBody['action'];
  if (
    ForbiddenExecutionActionSchema.safeParse(actionVal).success ||
    typeof rawBody['executeCommand'] === 'string' ||
    typeof rawBody['command'] === 'string' ||
    rawBody['attemptMergeOrDeploy'] === true
  ) {
    return apiErrorResponse({
      status: 403,
      code: 'FORBIDDEN_ACTION',
      message:
        'ENGINEERING_EXECUTION_FORBIDDEN: 工程证据看板严格只读，禁止执行命令、合入或上线操作',
      requestId,
      operationId,
    });
  }

  const parsed = CreateEngineeringBoardBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid engineering evidence board payload',
      requestId,
      operationId,
    });
  }

  const res = service.createEvidenceBoard({
    actor,
    projectId: parsed.data.projectId,
    title: parsed.data.title,
    workspaceId: parsed.data.workspaceId,
    repoSlug: parsed.data.repoSlug,
    branchName: parsed.data.branchName,
    commitSha: parsed.data.commitSha,
    stage: parsed.data.stage,
    prNumber: parsed.data.prNumber,
    mergeCommitSha: parsed.data.mergeCommitSha,
    mergedAt: parsed.data.mergedAt,
    deploymentRef: parsed.data.deploymentRef,
    deploymentEnvironment: parsed.data.deploymentEnvironment,
    deployedAt: parsed.data.deployedAt,
    claimDeployed: parsed.data.claimDeployed,
    evidenceSummary: parsed.data.evidenceSummary,
    sanitized: parsed.data.sanitized,
    confirmBaselineNow: parsed.data.confirmBaselineNow,
    visibleToOperator: parsed.data.visibleToOperator,
  });

  if (!res.ok) {
    if (res.status === 404) return uniformNotFoundResponse(requestId);
    const codeMap = {
      403: 'FORBIDDEN_ACTION',
      409: 'CONFLICT_PARAMS_OR_INVALIDATED',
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

  const nextVersion = service.getCollectionVersion();
  const response = apiSuccessResponse({
    status: 201,
    requestId,
    operationId,
    etagVersion: nextVersion,
    meta: buildDefaultMeta({
      workRev: nextVersion,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'confirm_baseline',
        'localize_error',
        'return_issues',
        'reverify_issues',
        'update_stage',
      ],
      blockingReasons: ['engineering_execution_forbidden_read_only'],
    }),
    data: {
      board: res.data,
      collectionVersion: nextVersion,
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
