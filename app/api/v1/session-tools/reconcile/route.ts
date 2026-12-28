import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ProjectIdSchema } from '@contracts/identity';
import {
  CrossToolReconcileError,
  getCrossToolReconcile154Engine,
} from '@/domain/conversations/cross-tool-reconcile-154';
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

const DirectionSchema = z.enum([
  'workbench_to_external',
  'external_to_workbench',
]);

const Reconcile154PostBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('register_dispatch'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: ProjectIdSchema,
    correlationId: z.string().min(4).max(128),
    direction: DirectionSchema,
    sourceClientId: z.string().min(2).max(128),
    targetClientId: z.string().min(2).max(128),
    sourceVersion: z.number().int().positive(),
    payloadBody: z.string().min(1).max(20000),
    expiresAt: z.iso.datetime(),
    deliveredAt: z.iso.datetime().nullable().optional(),
    factualScopeSummary: z.string().min(1).max(500).optional(),
    syntheticOnly: z.literal(true),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('mark_timeout'),
    operationId: z.string().min(6).max(128).optional(),
    dispatchId: z.string().min(4).max(128),
    observedAt: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('resign_after_timeout'),
    operationId: z.string().min(6).max(128).optional(),
    dispatchId: z.string().min(4).max(128),
    confirmedUnacceptedByTarget: z.boolean(),
    ledgerReconciledCleared: z.boolean(),
    newExpiresAt: z.iso.datetime(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('ingest_reply'),
    operationId: z.string().min(6).max(128).optional(),
    dispatchId: z.string().min(4).max(128),
    replyId: z.string().min(2).max(128),
    generation: z.number().int().positive(),
    direction: DirectionSchema,
    senderClientId: z.string().min(2).max(128),
    replyBody: z.string().min(1).max(20000),
    observedAt: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('revoke_exchange'),
    operationId: z.string().min(6).max(128).optional(),
    dispatchId: z.string().min(4).max(128),
    reason: z.string().min(1).max(300),
    deliveredScopeOverride: z.string().min(1).max(500).optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('confirm_client_stopped'),
    operationId: z.string().min(6).max(128).optional(),
    dispatchId: z.string().min(4).max(128),
    oldClientStoppedConfirmed: z.boolean(),
    inFlightClearedConfirmed: z.boolean(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('attempt_takeover'),
    operationId: z.string().min(6).max(128).optional(),
    dispatchId: z.string().min(4).max(128),
    requestingClientId: z.string().min(2).max(128),
    now: z.iso.datetime().optional(),
  }),
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const engine = getCrossToolReconcile154Engine();
  const url = new URL(request.url);
  const dispatchId = url.searchParams.get('dispatchId')?.trim();
  const includeBody = url.searchParams.get('includeBody') === 'true';

  if (dispatchId) {
    const exchange = engine.getExchange(actor.tenantId, dispatchId);
    if (!exchange || !runtime.policy.canAccessProject(actor, exchange.projectId)) {
      return uniformNotFoundResponse(requestId);
    }

    if (includeBody) {
      try {
        const bodyResult = engine.readExchangeBody(actor.tenantId, dispatchId);
        return apiSuccessResponse({
          requestId,
          etagVersion: engine.getTenantVersion(actor.tenantId),
          meta: buildDefaultMeta({
            workRev: engine.getTenantVersion(actor.tenantId),
            policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
            controlEpoch: exchange.controlEpoch,
            allowedActions: ['revoke_exchange'],
          }),
          data: {
            exchange,
            body: bodyResult,
          },
        });
      } catch (err) {
        if (err instanceof CrossToolReconcileError) {
          return apiErrorResponse({
            status: err.httpStatus,
            code: 'FORBIDDEN_ACTION',
            message: err.message,
            requestId,
          });
        }
        throw err;
      }
    }

    return apiSuccessResponse({
      requestId,
      etagVersion: engine.getTenantVersion(actor.tenantId),
      meta: buildDefaultMeta({
        workRev: engine.getTenantVersion(actor.tenantId),
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: exchange.controlEpoch,
        allowedActions: exchange.revoked
          ? ['view_factual_delivery_scope']
          : ['ingest_reply', 'revoke_exchange', 'attempt_takeover'],
      }),
      data: {
        exchange,
      },
    });
  }

  const exchanges = engine
    .listExchanges(actor.tenantId)
    .filter((ex) => runtime.policy.canAccessProject(actor, ex.projectId));
  const version = engine.getTenantVersion(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['register_dispatch', 'ingest_reply', 'revoke_exchange'],
    }),
    data: {
      exchanges,
      count: exchanges.length,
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
  const engine = getCrossToolReconcile154Engine();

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

  const parsed = Reconcile154PostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid US-154 reconcile payload (syntheticOnly=true required for dispatch)',
      requestId,
    });
  }

  const data = parsed.data;
  const operationId = extractOperationId(request, data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for cross-tool reconcile mutations',
      operationId,
    );
  }

  if (data.action === 'register_dispatch') {
    if (!runtime.policy.canAccessProject(actor, data.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
  } else {
    const existing = engine.getExchange(actor.tenantId, data.dispatchId);
    if (!existing || !runtime.policy.canAccessProject(actor, existing.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
  }

  const scope = `session-tools-reconcile:${actor.tenantId}:${data.action}:post`;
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

    switch (data.action) {
      case 'register_dispatch': {
        status = 201;
        const res = engine.registerDispatch({
          tenantId: actor.tenantId,
          projectId: data.projectId,
          actorId: actor.actorId,
          correlationId: data.correlationId,
          direction: data.direction,
          sourceClientId: data.sourceClientId,
          targetClientId: data.targetClientId,
          sourceVersion: data.sourceVersion,
          payloadBody: data.payloadBody,
          expiresAt: data.expiresAt,
          deliveredAt: data.deliveredAt,
          factualScopeSummary: data.factualScopeSummary,
          syntheticOnly: data.syntheticOnly,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { exchange: res.exchange };
        break;
      }
      case 'mark_timeout': {
        const res = engine.markTimeoutPendingCheck({
          tenantId: actor.tenantId,
          dispatchId: data.dispatchId,
          observedAt: data.observedAt,
        });
        nextVersion = res.version;
        payloadData = { exchange: res.exchange };
        break;
      }
      case 'resign_after_timeout': {
        const res = engine.resignAfterTimeout({
          tenantId: actor.tenantId,
          dispatchId: data.dispatchId,
          actorId: actor.actorId,
          confirmedUnacceptedByTarget: data.confirmedUnacceptedByTarget,
          ledgerReconciledCleared: data.ledgerReconciledCleared,
          newExpiresAt: data.newExpiresAt,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { exchange: res.exchange };
        break;
      }
      case 'ingest_reply': {
        const res = engine.ingestReply({
          tenantId: actor.tenantId,
          dispatchId: data.dispatchId,
          replyId: data.replyId,
          generation: data.generation,
          direction: data.direction,
          senderClientId: data.senderClientId,
          replyBody: data.replyBody,
          observedAt: data.observedAt,
        });
        nextVersion = res.version;
        payloadData = {
          outcome: res.outcome,
          acceptedCount: res.acceptedCount,
          duplicateIgnoredCount: res.duplicateIgnoredCount,
          isolatedLateReplyCount: res.isolatedLateReplyCount,
          overwroteActiveDecision: res.overwroteActiveDecision,
          exchange: res.exchange,
        };
        break;
      }
      case 'revoke_exchange': {
        const res = engine.revokeExchange({
          tenantId: actor.tenantId,
          dispatchId: data.dispatchId,
          actorId: actor.actorId,
          reason: data.reason,
          deliveredScopeOverride: data.deliveredScopeOverride,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { exchange: res.exchange };
        break;
      }
      case 'confirm_client_stopped': {
        const res = engine.confirmOldClientStopped({
          tenantId: actor.tenantId,
          dispatchId: data.dispatchId,
          oldClientStoppedConfirmed: data.oldClientStoppedConfirmed,
          inFlightClearedConfirmed: data.inFlightClearedConfirmed,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = { exchange: res.exchange };
        break;
      }
      case 'attempt_takeover': {
        const res = engine.attemptClientTakeover({
          tenantId: actor.tenantId,
          dispatchId: data.dispatchId,
          actorId: actor.actorId,
          requestingClientId: data.requestingClientId,
          now: data.now,
        });
        nextVersion = res.version;
        payloadData = {
          allowed: res.allowed,
          newActiveOwnerClientId: res.newActiveOwnerClientId,
          generationAtTakeover: res.generationAtTakeover,
          exchange: res.exchange,
        };
        break;
      }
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
        allowedActions: ['ingest_reply', 'revoke_exchange', 'attempt_takeover'],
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
    if (err instanceof CrossToolReconcileError) {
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
      message:
        err instanceof Error ? err.message : 'Cross-tool reconcile failed',
      requestId,
      operationId,
    });
  }
}
