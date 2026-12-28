import { NextResponse } from 'next/server';
import { z } from 'zod';
import { EngineeringEvidenceStageSchema } from '@contracts/extended-w3';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  CommitShaSchema,
  ForbiddenExecutionActionSchema,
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

const PatchEngineeringReviewBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('confirm_baseline'),
    operationId: z.string().min(6).max(128).optional(),
    expectedWorkspaceId: z.string().min(1).max(160),
    expectedCommitSha: CommitShaSchema,
    branchName: z.string().min(1).max(160).optional(),
  }),
  z.object({
    action: z.literal('localize_error'),
    operationId: z.string().min(6).max(128).optional(),
    pinnedCommitSha: CommitShaSchema,
    sanitizedErrorExcerpt: z.string().min(1).max(4000),
    sanitized: z.boolean().optional(),
    evidenceSufficient: z.boolean(),
    suspectedLocations: z
      .array(
        z.object({
          filePath: z.string().min(1).max(260),
          lineNumber: z.number().int().positive(),
          symbolName: z.string().min(1).max(160),
          confidence: z.enum(['high', 'medium', 'low']),
        }),
      )
      .optional(),
    missingEvidenceItems: z.array(z.string().min(1).max(400)).optional(),
    summary: z.string().min(1).max(2000),
  }),
  z.object({
    action: z.literal('return_issues'),
    operationId: z.string().min(6).max(128).optional(),
    pinnedCommitSha: CommitShaSchema,
    clientSurface: z.enum(['mobile_web', 'desktop_web', 'ios_app']),
    issues: z
      .array(
        z.object({
          filePath: z.string().min(1).max(260),
          lineRange: z.string().min(1).max(60),
          severity: z.enum(['blocking', 'major', 'minor']),
          description: z.string().min(1).max(1000),
        }),
      )
      .min(1),
  }),
  z.object({
    action: z.literal('reverify_issues'),
    operationId: z.string().min(6).max(128).optional(),
    revisedCommitSha: CommitShaSchema,
    verifications: z
      .array(
        z.object({
          issueId: z.string().min(3).max(128),
          verifiedPass: z.boolean(),
          verificationEvidence: z.string().min(1).max(2000),
        }),
      )
      .min(1),
  }),
  z.object({
    action: z.literal('close_review'),
    operationId: z.string().min(6).max(128).optional(),
    closingSummary: z.string().min(1).max(2000),
  }),
  z.object({
    action: z.literal('update_stage'),
    operationId: z.string().min(6).max(128).optional(),
    stage: EngineeringEvidenceStageSchema,
    commitSha: CommitShaSchema,
    prNumber: z.number().int().positive().nullable().optional(),
    mergeCommitSha: CommitShaSchema.nullable().optional(),
    mergedAt: z.iso.datetime().nullable().optional(),
    deploymentRef: z.string().min(1).max(160).nullable().optional(),
    deploymentEnvironment: z.string().min(1).max(80).nullable().optional(),
    deployedAt: z.iso.datetime().nullable().optional(),
    claimDeployed: z.boolean().optional(),
    evidenceSummary: z.string().min(1).max(2000),
    sanitized: z.boolean().optional(),
  }),
]);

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
  const service = getEngineeringEvidenceP5Service();

  const lookup = service.getBoardConstantWork(actor, id, requestId);
  if (!lookup.ok) {
    if (lookup.status === 404) return uniformNotFoundResponse(requestId);
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: lookup.message,
      requestId,
    });
  }

  const openIssuesCount = lookup.data.issues.filter(
    (i) => i.status === 'open',
  ).length;

  return apiSuccessResponse({
    requestId,
    etagVersion: lookup.data.recordVersion,
    meta: buildDefaultMeta({
      workRev: lookup.data.recordVersion,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'confirm_baseline',
        'localize_error',
        'return_issues',
        'reverify_issues',
        'close_review',
        'update_stage',
      ],
      blockingReasons:
        openIssuesCount > 0
          ? ['UNVERIFIED_ISSUES_REMAIN_OPEN', 'engineering_execution_forbidden_read_only']
          : ['engineering_execution_forbidden_read_only'],
    }),
    data: {
      board: lookup.data,
      openIssuesCount,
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
  const service = getEngineeringEvidenceP5Service();

  const existing = service.getBoardConstantWork(actor, id, requestId);
  if (!existing.ok) {
    if (existing.status === 404) return uniformNotFoundResponse(requestId);
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: existing.message,
      requestId,
    });
  }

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
      'Idempotency-Key header is required for engineering review mutations',
      operationId,
    );
  }

  const scope = `engineering-review:${id}:patch`;
  const paramsHash = computeCanonicalParamsHash({
    reviewId: id,
    payload: rawBody,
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

  const expectedRev = existing.data.recordVersion;
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${expectedRev}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== expectedRev) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${expectedRev}"`,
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

  // Strictly block ANY engineering execution, merge, or deploy attempt
  if (
    ForbiddenExecutionActionSchema.safeParse(rawBody['action']).success ||
    typeof rawBody['executeCommand'] === 'string' ||
    typeof rawBody['command'] === 'string' ||
    rawBody['attemptMergeOrDeploy'] === true
  ) {
    return apiErrorResponse({
      status: 403,
      code: 'FORBIDDEN_ACTION',
      message:
        'ENGINEERING_EXECUTION_FORBIDDEN: 工程证据看板严格只读，禁止执行命令、合入代码或触发上线',
      requestId,
      operationId,
    });
  }

  const parsed = PatchEngineeringReviewBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid engineering review patch payload',
      requestId,
      operationId,
    });
  }

  const body = parsed.data;
  const codeMap = {
    403: 'FORBIDDEN_ACTION',
    409: 'CONFLICT_PARAMS_OR_INVALIDATED',
    422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
  } as const;

  let responseData: Record<string, unknown>;
  let nextRecordVersion: number;

  if (body.action === 'confirm_baseline') {
    const res = service.confirmBaseline({
      actor,
      reviewId: id,
      expectedWorkspaceId: body.expectedWorkspaceId,
      expectedCommitSha: body.expectedCommitSha,
      branchName: body.branchName,
      requestId,
    });
    if (!res.ok) {
      if (res.status === 404) return uniformNotFoundResponse(requestId);
      return apiErrorResponse({
        status: res.status,
        code: codeMap[res.status],
        message: `${res.code}: ${res.message}`,
        requestId,
        operationId,
      });
    }
    nextRecordVersion = res.data.recordVersion;
    responseData = { board: res.data };
  } else if (body.action === 'localize_error') {
    const res = service.localizeErrorStack({
      actor,
      reviewId: id,
      pinnedCommitSha: body.pinnedCommitSha,
      sanitizedErrorExcerpt: body.sanitizedErrorExcerpt,
      sanitized: body.sanitized,
      evidenceSufficient: body.evidenceSufficient,
      suspectedLocations: body.suspectedLocations,
      missingEvidenceItems: body.missingEvidenceItems,
      summary: body.summary,
      requestId,
    });
    if (!res.ok) {
      if (res.status === 404) return uniformNotFoundResponse(requestId);
      return apiErrorResponse({
        status: res.status,
        code: codeMap[res.status],
        message: `${res.code}: ${res.message}`,
        requestId,
        operationId,
      });
    }
    nextRecordVersion = res.data.recordVersion;
    responseData = { board: res.data };
  } else if (body.action === 'return_issues') {
    const res = service.returnChangeWithIssues({
      actor,
      reviewId: id,
      pinnedCommitSha: body.pinnedCommitSha,
      clientSurface: body.clientSurface,
      issues: body.issues,
      requestId,
    });
    if (!res.ok) {
      if (res.status === 404) return uniformNotFoundResponse(requestId);
      return apiErrorResponse({
        status: res.status,
        code: codeMap[res.status],
        message: `${res.code}: ${res.message}`,
        requestId,
        operationId,
      });
    }
    nextRecordVersion = res.data.recordVersion;
    responseData = { board: res.data };
  } else if (body.action === 'reverify_issues') {
    const res = service.reverifyIssues({
      actor,
      reviewId: id,
      revisedCommitSha: body.revisedCommitSha,
      verifications: body.verifications,
      requestId,
    });
    if (!res.ok) {
      if (res.status === 404) return uniformNotFoundResponse(requestId);
      return apiErrorResponse({
        status: res.status,
        code: codeMap[res.status],
        message: `${res.code}: ${res.message}`,
        requestId,
        operationId,
      });
    }
    nextRecordVersion = res.data.board.recordVersion;
    responseData = {
      board: res.data.board,
      newlyClosedIssueIds: res.data.newlyClosedIssueIds,
      remainingOpenIssueIds: res.data.remainingOpenIssueIds,
      readyToClose: res.data.readyToClose,
    };
  } else if (body.action === 'close_review') {
    const res = service.closeReview({
      actor,
      reviewId: id,
      closingSummary: body.closingSummary,
      requestId,
    });
    if (!res.ok) {
      if (res.status === 404) return uniformNotFoundResponse(requestId);
      return apiErrorResponse({
        status: res.status,
        code: codeMap[res.status],
        message: `${res.code}: ${res.message}`,
        requestId,
        operationId,
      });
    }
    nextRecordVersion = res.data.recordVersion;
    responseData = { board: res.data };
  } else {
    const res = service.updateEvidenceStage({
      actor,
      reviewId: id,
      stage: body.stage,
      commitSha: body.commitSha,
      prNumber: body.prNumber,
      mergeCommitSha: body.mergeCommitSha,
      mergedAt: body.mergedAt,
      deploymentRef: body.deploymentRef,
      deploymentEnvironment: body.deploymentEnvironment,
      deployedAt: body.deployedAt,
      claimDeployed: body.claimDeployed,
      evidenceSummary: body.evidenceSummary,
      sanitized: body.sanitized,
      requestId,
    });
    if (!res.ok) {
      if (res.status === 404) return uniformNotFoundResponse(requestId);
      return apiErrorResponse({
        status: res.status,
        code: codeMap[res.status],
        message: `${res.code}: ${res.message}`,
        requestId,
        operationId,
      });
    }
    nextRecordVersion = res.data.recordVersion;
    responseData = { board: res.data };
  }

  const response = apiSuccessResponse({
    status: 200,
    requestId,
    operationId,
    etagVersion: nextRecordVersion,
    meta: buildDefaultMeta({
      workRev: nextRecordVersion,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'confirm_baseline',
        'localize_error',
        'return_issues',
        'reverify_issues',
        'close_review',
        'update_stage',
      ],
      blockingReasons: ['engineering_execution_forbidden_read_only'],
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
    status: 200,
    body: clonedBody,
    etagVersion: nextRecordVersion,
    createdAt: new Date().toISOString(),
  });

  return response;
}
