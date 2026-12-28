import { z } from 'zod';
import { Sha256HexSchema } from '@contracts/identity';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  DeviceTrustPolicyError,
  getDeviceTrustService,
} from '@/policy';
import { getDeliverableStore } from '@/domain/marketing';
import { constantTimeSha256Equals } from '@/domain/releases';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  mapCorePersistenceErrorToResponse,
  parseIfMatchVersion,
  requireAuthContext,
  uniformNotFoundResponse,
  withCorePersistenceTransaction,
} from '@/http';

export const dynamic = 'force-dynamic';

const ResourceTypeSchema = z.enum(['release', 'deliverable_draft', 'work_item']);

const ConfirmationStepSchema = z.object({
  confirmationId: z.string().min(3).max(128),
  actorId: z.string().min(3).max(64),
  stage: z.union([z.literal(1), z.literal(2)]),
  actionSummary: z.string().min(1).max(300),
  confirmedAt: z.iso.datetime(),
});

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
    expectedRenderedSha256: Sha256HexSchema.optional(),
    stage1Confirmation: ConfirmationStepSchema.optional(),
    stage2Confirmation: ConfirmationStepSchema.optional(),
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
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }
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
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor, session } = auth.context;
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
      message:
        parsed.error.issues[0]?.message ?? 'Invalid dual-device decision payload',
      requestId,
    });
  }

  if (!runtime.policy.canAccessProject(actor, parsed.data.projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  if (parsed.data.kind === 'evidence_revision') {
    const prevSnap = deviceService.captureResourceSnapshot(
      actor.tenantId,
      parsed.data.resourceType,
      parsed.data.resourceId,
    );
    try {
      const updated = deviceService.invalidateResourceOnEvidenceRevision({
        tenantId: actor.tenantId,
        resourceType: parsed.data.resourceType,
        resourceId: parsed.data.resourceId,
        actorId: actor.actorId,
        reason: parsed.data.reason,
      });
      await withCorePersistenceTransaction(runtime, async (tx) => {
        await tx.upsertDualDeviceDecisionResource(
          updated,
          deviceService.exportReplayCacheForResource(
            actor.tenantId,
            updated.resourceType,
            updated.resourceId,
          ),
        );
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
      deviceService.restoreResourceSnapshot(
        actor.tenantId,
        parsed.data.resourceType,
        parsed.data.resourceId,
        prevSnap,
      );
      const mapped = mapCorePersistenceErrorToResponse(err, requestId);
      if (mapped) return mapped;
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
    const prevSnap = deviceService.captureResourceSnapshot(
      actor.tenantId,
      parsed.data.resourceType,
      parsed.data.resourceId,
    );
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
      await withCorePersistenceTransaction(runtime, async (tx) => {
        await tx.upsertDualDeviceDecisionResource(
          quarantined.resource,
          deviceService.exportReplayCacheForResource(
            actor.tenantId,
            quarantined.resource.resourceType,
            quarantined.resource.resourceId,
          ),
        );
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
      deviceService.restoreResourceSnapshot(
        actor.tenantId,
        parsed.data.resourceType,
        parsed.data.resourceId,
        prevSnap,
      );
      const mapped = mapCorePersistenceErrorToResponse(err, requestId);
      if (mapped) return mapped;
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
      message:
        'If-Match version header or expectedIfMatchVersion is required for F08 decisions',
      requestId,
      operationId,
    });
  }

  // Validate sequential two-stage confirmation when supplied
  if (parsed.data.stage1Confirmation || parsed.data.stage2Confirmation) {
    const s1 = parsed.data.stage1Confirmation;
    const s2 = parsed.data.stage2Confirmation;
    if (
      !s1 ||
      !s2 ||
      s1.stage !== 1 ||
      s2.stage !== 2 ||
      s1.confirmationId.trim() === s2.confirmationId.trim() ||
      !(Date.parse(s2.confirmedAt) > Date.parse(s1.confirmedAt))
    ) {
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message:
          'Invalid two-stage confirmation: stage1Confirmation (stage=1) must strictly precede stage2Confirmation (stage=2) with distinct confirmationId',
        requestId,
        operationId,
      });
    }
  }

  // Validate expectedRenderedSha256 against authoritative deliverable draft when provided
  if (
    parsed.data.expectedRenderedSha256 &&
    parsed.data.resourceType === 'deliverable_draft'
  ) {
    const deliverableStore = getDeliverableStore();
    const draft = deliverableStore.drafts.get(parsed.data.resourceId);
    if (
      draft &&
      draft.record.tenantId === actor.tenantId &&
      !constantTimeSha256Equals(
        parsed.data.expectedRenderedSha256,
        draft.record.renderedSha256,
      )
    ) {
      return apiErrorResponse({
        status: 409,
        code: 'CONFLICT_PARAMS_OR_INVALIDATED',
        message:
          'expectedRenderedSha256 does not match authoritative server deliverable draft digest',
        requestId,
        operationId,
      });
    }
  }

  // P0-B + P1-4: Check & reserve command idempotency in-flight when Idempotency-Key is supplied
  const scope = `devices:decisions:${parsed.data.resourceType}:${parsed.data.resourceId}`;
  const paramsHash = computeCanonicalParamsHash({
    resourceType: parsed.data.resourceType,
    resourceId: parsed.data.resourceId,
    action: parsed.data.action,
    deviceId: parsed.data.deviceId,
    expectedVersion,
    expectedRenderedSha256: parsed.data.expectedRenderedSha256 ?? null,
    reason: parsed.data.reason ?? null,
    reassignToExecutorId: parsed.data.reassignToExecutorId ?? null,
  });

  if (idempotencyKey) {
    const reserved = runtime.reserveIdempotencyInFlight({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      expectedVersion,
    });
    if (reserved.kind === 'version_mismatch') {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: reserved.reason,
        requestId,
        operationId,
      });
    }
    if (reserved.kind === 'conflict') {
      return apiErrorResponse({
        status: 409,
        code: 'CONFLICT_PARAMS_OR_INVALIDATED',
        message: reserved.reason,
        requestId,
        operationId,
      });
    }
    if (reserved.kind === 'replay') {
      const replayBody = structuredClone(reserved.record.body) as Record<
        string,
        unknown
      >;
      if (
        replayBody.data &&
        typeof replayBody.data === 'object' &&
        !Array.isArray(replayBody.data)
      ) {
        (replayBody.data as Record<string, unknown>).replayed = true;
      }
      return new Response(JSON.stringify(replayBody), {
        status: reserved.record.status,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Idempotency-Replayed': 'true',
          'x-request-id': requestId,
        },
      });
    }
  }

  const releaseInFlight = () => {
    if (idempotencyKey) {
      runtime.releaseIdempotencyInFlight({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
      });
    }
  };

  // P0-C: Strict C01 fail-closed epoch binding (NEVER fall back to live currentControlEpoch!)
  const existingResource = deviceService.getResource(
    actor.tenantId,
    parsed.data.resourceType,
    parsed.data.resourceId,
  );
  const boundFallbackControlEpoch =
    existingResource && session?.controlEpoch !== undefined
      ? Math.min(existingResource.controlEpoch, session.controlEpoch)
      : (existingResource?.controlEpoch ?? session?.controlEpoch ?? 1);
  const effectiveExpectedControlEpoch =
    parsed.data.expectedControlEpoch ?? boundFallbackControlEpoch;

  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      null,
      effectiveExpectedControlEpoch,
    );
    if (parsed.data.opportunityId) {
      runtime.assertMutationAllowedSync(
        actor.tenantId,
        parsed.data.opportunityId,
        effectiveExpectedControlEpoch,
      );
    }
  } catch (err) {
    releaseInFlight();
    if (err instanceof ControlRevocationError) {
      return apiErrorResponse({
        status: 409,
        code: 'CONTROL_EPOCH_STALE',
        message: err.message,
        requestId,
        operationId,
        clearClientCache: true,
      });
    }
    throw err;
  }

  const currentRuntimeControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    parsed.data.opportunityId ?? null,
  );
  deviceService.syncTenantControlEpoch(
    actor.tenantId,
    currentRuntimeControlEpoch,
  );

  const deviceTrustId =
    parsed.data.deviceTrustId ??
    request.headers.get('x-opcorbit-device-trust-id')?.trim();
  const deviceToken =
    parsed.data.deviceToken ??
    request.headers.get('x-opcorbit-device-token')?.trim();

  const prevSnap = deviceService.captureResourceSnapshot(
    actor.tenantId,
    parsed.data.resourceType,
    parsed.data.resourceId,
  );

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
    expectedControlEpoch: effectiveExpectedControlEpoch,
    reason: parsed.data.reason,
    reassignToExecutorId: parsed.data.reassignToExecutorId,
  });

  if (!result.committed) {
    releaseInFlight();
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

  const approvalSigned =
    result.decision.action === 'approve' &&
    result.resource.status === 'approved';
  const serverReceipt = {
    receiptId: `dec_rcpt_${result.decision.decisionId}`,
    decisionId: result.decision.decisionId,
    tenantId: result.resource.tenantId,
    projectId: result.resource.projectId,
    opportunityId: result.resource.opportunityId,
    resourceType: result.resource.resourceType,
    resourceId: result.resource.resourceId,
    action: result.decision.action,
    version: result.resource.version,
    expectedRenderedSha256: parsed.data.expectedRenderedSha256 ?? null,
    actorId: result.decision.actorId,
    deviceId: result.decision.deviceId,
    policyEpoch: result.resource.policyEpoch,
    controlEpoch: result.resource.controlEpoch,
    operationId,
    idempotencyKey: idempotencyKey ?? null,
    recordedAt: result.decision.committedAt,
  };

  const response = apiSuccessResponse({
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
      approvalSigned,
      decision: result.decision,
      resource: result.resource,
      serverReceipt,
    },
    headers: result.replayed ? { 'X-Idempotency-Replayed': 'true' } : undefined,
  });

  // P0-B + P1-4: Skip DB overwrite on replay; otherwise persist resource + opReplayCache + command_idempotency atomically!
  if (!result.replayed) {
    const clonedBody = (await response.clone().json()) as Record<string, unknown>;
    const idemRec = idempotencyKey
      ? {
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          scope,
          idempotencyKey,
          operationId,
          paramsHash,
          expectedVersion,
          outcomeStatus: 'completed' as const,
          status: 200,
          body: clonedBody,
          etagVersion: result.resource.version,
          createdAt: result.decision.committedAt,
        }
      : null;

    try {
      await withCorePersistenceTransaction(runtime, async (tx) => {
        await tx.assertDualDeviceDecisionMutable(
          actor.tenantId,
          result.resource.resourceType,
          result.resource.resourceId,
          expectedVersion,
        );
        await tx.upsertDualDeviceDecisionResource(
          result.resource,
          deviceService.exportReplayCacheForResource(
            actor.tenantId,
            result.resource.resourceType,
            result.resource.resourceId,
          ),
        );
        if (idemRec) {
          await tx.upsertIdempotency(idemRec);
        }
      });
    } catch (err) {
      deviceService.restoreResourceSnapshot(
        actor.tenantId,
        parsed.data.resourceType,
        parsed.data.resourceId,
        prevSnap,
      );
      releaseInFlight();
      const mapped = mapCorePersistenceErrorToResponse(
        err,
        requestId,
        operationId,
      );
      if (mapped) return mapped;
      throw err;
    }

    if (idemRec) {
      runtime.recordIdempotency(idemRec);
    }
  } else {
    releaseInFlight();
  }

  return response;
}
