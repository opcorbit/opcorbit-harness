import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ProjectIdSchema } from '@contracts/identity';
import {
  getResearchP11Engine,
  ResearchP11Error,
} from '@/domain/conversations/research-p11';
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

const FetchedClaimSchema = z.object({
  claimText: z.string().min(1).max(1000),
  claimKind: z.enum(['fact', 'judgment']),
  locator: z.string().min(1).max(200),
  excerpt: z.string().min(1).max(1000),
  evidenceDate: z.string().min(4).max(64),
  contradictsClaim: z.string().min(1).max(1000).optional(),
  contradictionSeverity: z.enum(['high', 'medium', 'low']).optional(),
});

const FetchedDocumentSchema = z.object({
  url: z.string().min(1).max(2048),
  title: z.string().min(1).max(300),
  bodyText: z.string().max(50000),
  evidenceDate: z.string().min(4).max(64),
  claims: z.array(FetchedClaimSchema).optional(),
  fetchedAt: z.iso.datetime().optional(),
});

const ResearchPostBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('set_allowlist'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: ProjectIdSchema,
    allowedDomains: z.array(z.string().min(1).max(255)),
    allowedUrlPrefixes: z.array(z.string().min(1).max(2048)).optional(),
    controlledOnlineFetchApproved: z.boolean().optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('run_research'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: ProjectIdSchema,
    conversationId: z.string().min(3).max(128).nullable().optional(),
    botId: z.string().min(2).max(128).optional(),
    query: z.string().min(1).max(1000),
    candidateUrls: z.array(z.string().min(1).max(2048)).min(1).max(50),
    allowedDomains: z.array(z.string().min(1).max(255)).optional(),
    allowedUrlPrefixes: z.array(z.string().min(1).max(2048)).optional(),
    controlledOnlineFetchApproved: z.boolean().optional(),
    sourceDocumentsByUrl: z.record(z.string(), FetchedDocumentSchema).optional(),
    knownGapTopics: z.array(z.string().min(1).max(240)).optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('request_followup'),
    operationId: z.string().min(6).max(128).optional(),
    researchId: z.string().min(4).max(128),
    focusTopic: z.string().min(1).max(400),
    targetSourceId: z.string().min(4).max(128).nullable().optional(),
    additionalUrls: z.array(z.string().min(1).max(2048)).min(1).max(20),
    allowedDomains: z.array(z.string().min(1).max(255)).optional(),
    allowedUrlPrefixes: z.array(z.string().min(1).max(2048)).optional(),
    sourceDocumentsByUrl: z.record(z.string(), FetchedDocumentSchema).optional(),
    now: z.iso.datetime().optional(),
  }),
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const engine = getResearchP11Engine();
  const url = new URL(request.url);
  const projectId = url.searchParams.get('projectId')?.trim() || undefined;

  if (projectId && !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const runs = engine
    .listResearchRuns(actor.tenantId, projectId)
    .filter((r) => runtime.policy.canAccessProject(actor, r.projectId));
  const version = engine.getTenantVersion(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['set_allowlist', 'run_research', 'request_followup'],
    }),
    data: {
      runs,
      count: runs.length,
      version,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const engine = getResearchP11Engine();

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

  const parsed = ResearchPostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid research request payload',
      requestId,
    });
  }

  const data = parsed.data;
  const operationId = extractOperationId(request, data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for research mutation requests',
      operationId,
    );
  }

  // Enforce project access before mutation
  if (data.action === 'set_allowlist' || data.action === 'run_research') {
    if (!runtime.policy.canAccessProject(actor, data.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
  } else {
    const existing = engine.getResearchRun(actor.tenantId, data.researchId);
    if (!existing || !runtime.policy.canAccessProject(actor, existing.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
  }

  const scope = `research:${actor.tenantId}:${data.action}:post`;
  const paramsHash = computeCanonicalParamsHash(data);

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

  const currentVersion = engine.getTenantVersion(actor.tenantId);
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
    let status: 200 | 201 = 200;
    let nextVersion = currentVersion;
    let payloadData: Record<string, unknown>;

    if (data.action === 'set_allowlist') {
      const updated = engine.setAllowlistPolicy({
        tenantId: actor.tenantId,
        projectId: data.projectId,
        allowedDomains: data.allowedDomains,
        allowedUrlPrefixes: data.allowedUrlPrefixes,
        controlledOnlineFetchApproved: data.controlledOnlineFetchApproved,
        now: data.now,
      });
      nextVersion = updated.version;
      payloadData = { policy: updated.policy };
    } else if (data.action === 'run_research') {
      status = 201;
      const executed = await engine.executeResearch({
        tenantId: actor.tenantId,
        projectId: data.projectId,
        actorId: actor.actorId,
        botId: data.botId,
        conversationId: data.conversationId,
        query: data.query,
        candidateUrls: data.candidateUrls,
        allowedDomains: data.allowedDomains,
        allowedUrlPrefixes: data.allowedUrlPrefixes,
        controlledOnlineFetchApproved: data.controlledOnlineFetchApproved,
        sourceDocumentsByUrl: data.sourceDocumentsByUrl,
        knownGapTopics: data.knownGapTopics,
        now: data.now,
      });
      nextVersion = executed.version;
      payloadData = { research: executed.result };
    } else {
      const follow = await engine.requestFollowUpCheck({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        researchId: data.researchId,
        focusTopic: data.focusTopic,
        targetSourceId: data.targetSourceId,
        additionalUrls: data.additionalUrls,
        allowedDomains: data.allowedDomains,
        allowedUrlPrefixes: data.allowedUrlPrefixes,
        sourceDocumentsByUrl: data.sourceDocumentsByUrl,
        now: data.now,
      });
      nextVersion = follow.version;
      payloadData = {
        research: follow.result,
        followUp: follow.followUp,
      };
    }

    const response = apiSuccessResponse({
      status,
      requestId,
      operationId,
      etagVersion: nextVersion,
      meta: buildDefaultMeta({
        workRev: nextVersion,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['run_research', 'request_followup'],
      }),
      data: payloadData,
    });

    const clonedBody = (await response.clone().json()) as Record<string, unknown>;
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status,
      body: clonedBody,
      etagVersion: nextVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof ResearchP11Error) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.httpStatus === 403
            ? 'FORBIDDEN_ACTION'
            : err.httpStatus === 409
              ? 'CONFLICT_PARAMS_OR_INVALIDATED'
              : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Research execution failed',
      requestId,
      operationId,
    });
  }
}
