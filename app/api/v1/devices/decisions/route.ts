import { z } from 'zod';
import { Sha256HexSchema } from '@contracts/identity';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  DeviceTrustPolicyError,
  getDeviceTrustService,
} from '@/policy';
import { getDeliverableStore } from '@/domain/marketing';
import { constantTimeSha256Equals, getReleaseStore } from '@/domain/releases';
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
    expectedControlEpoch: z.number().int().positive(),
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
    const evData = parsed.data;
    // Attempt 3 P0-A3: PG idempotency reservation + Commit-Before-Publish!
    // NEVER mutate live DeviceTrustPolicyService resources or tenantControlEpoch before PG18 COMMIT!
    const operationId =
      extractOperationId(request) ?? `op_evrev_${requestId}`;
    const idempotencyKey = extractIdempotencyKey(request);
    const effectiveIdempotencyKey = idempotencyKey ?? `op:${operationId}`;
    const scope = `devices:decisions:evidence_revision:${evData.resourceType}:${evData.resourceId}`;
    const paramsHash = computeCanonicalParamsHash({
      kind: 'evidence_revision',
      resourceType: evData.resourceType,
      resourceId: evData.resourceId,
      projectId: evData.projectId,
      reason: evData.reason ?? null,
    });

    const reservedEv = runtime.reserveIdempotencyInFlight({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey: effectiveIdempotencyKey,
      operationId,
      paramsHash,
    });
    if (reservedEv.kind === 'conflict' || reservedEv.kind === 'version_mismatch') {
      return apiErrorResponse({
        status: reservedEv.kind === 'version_mismatch' ? 412 : 409,
        code:
          reservedEv.kind === 'version_mismatch'
            ? 'PRECONDITION_VERSION_MISMATCH'
            : 'CONFLICT_PARAMS_OR_INVALIDATED',
        message: reservedEv.reason,
        requestId,
        operationId,
      });
    }
    if (reservedEv.kind === 'replay') {
      return new Response(JSON.stringify(reservedEv.record.body), {
        status: reservedEv.record.status,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Idempotency-Replayed': 'true',
          'x-request-id': requestId,
        },
      });
    }

    const releaseEvInFlight = () => {
      runtime.releaseIdempotencyInFlight({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey: effectiveIdempotencyKey,
        operationId,
      });
    };

    try {
      const liveEvRes = deviceService.getResource(
        actor.tenantId,
        evData.resourceType,
        evData.resourceId,
      );
      const evOppId =
        liveEvRes?.opportunityId && liveEvRes.opportunityId !== '*'
          ? liveEvRes.opportunityId
          : null;
      const currentPartitionEpoch = evOppId
        ? (runtime.controlPlane.getExactPartitionEpoch?.(
            actor.tenantId,
            evOppId,
          ) ?? runtime.controlPlane.getControlEpoch(actor.tenantId, evOppId))
        : runtime.controlPlane.getControlEpoch(actor.tenantId, null);

      const staged = deviceService.stageInvalidateResourceOnEvidenceRevision({
        tenantId: actor.tenantId,
        resourceType: evData.resourceType,
        resourceId: evData.resourceId,
        actorId: actor.actorId,
        reason: evData.reason,
        currentPartitionEpoch,
      });

      const response = apiSuccessResponse({
        requestId,
        operationId,
        etagVersion: staged.stagedResource.version,
        meta: buildDefaultMeta({
          workRev: staged.stagedResource.version,
          policyEpoch: staged.stagedResource.policyEpoch,
          controlEpoch: staged.stagedResource.controlEpoch,
          allowedActions: ['review_revised_evidence'],
        }),
        data: {
          resource: staged.stagedResource,
        },
      });

      const clonedBody = (await response.clone().json()) as Record<
        string,
        unknown
      >;
      const idemRec = {
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey: effectiveIdempotencyKey,
        operationId,
        paramsHash,
        expectedVersion: staged.previousVersion,
        outcomeStatus: 'completed' as const,
        status: 200,
        body: clonedBody,
        etagVersion: staged.stagedResource.version,
        createdAt: staged.stagedResource.updatedAt,
      };

      let pgReplayBody: Record<string, unknown> | null = null;
      let pgReplayStatus = 200;
      await withCorePersistenceTransaction(runtime, async (tx) => {
        const pgRes = await tx.reserveIdempotencyInFlight({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          scope,
          idempotencyKey: effectiveIdempotencyKey,
          operationId,
          paramsHash,
          expectedVersion: staged.previousVersion,
          createdAt: staged.stagedResource.updatedAt,
        });
        if (pgRes.kind === 'replay') {
          pgReplayBody = structuredClone(pgRes.record.body);
          pgReplayStatus = pgRes.record.status;
          return;
        }
        // Attempt 4 Point 2 (Codex R4 N1): Handle unpersisted default seed (existingRow === null) cleanly!
        const existingRow = await tx.assertDualDeviceDecisionMutable(
          actor.tenantId,
          staged.stagedResource.resourceType,
          staged.stagedResource.resourceId,
          staged.previousVersion,
        );
        await tx.upsertDualDeviceDecisionResource(
          staged.stagedResource,
          deviceService.exportReplayCacheForResource(
            actor.tenantId,
            staged.stagedResource.resourceType,
            staged.stagedResource.resourceId,
          ),
          {
            isInitialCreate: existingRow === null,
            expectedPreviousVersion: existingRow?.version,
          },
        );
        // Attempt 4 Point 4 (Codex R4 N3): Scope epoch bump to target opportunity partition (NEVER global wildcard when opportunity-scoped!)
        await tx.appendControlEpoch({
          tenantId: actor.tenantId,
          opportunityId: staged.targetOpportunityId,
          epochValue: staged.nextControlEpoch,
          actorId: actor.actorId,
          reason: evData.reason ?? 'evidence_revision',
        });
        await tx.finalizeIdempotency(idemRec);
      });

      if (pgReplayBody !== null) {
        releaseEvInFlight();
        return new Response(JSON.stringify(pgReplayBody), {
          status: pgReplayStatus,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Idempotency-Replayed': 'true',
            'x-request-id': requestId,
          },
        });
      }

      // Publish into live memory + controlPlane ONLY AFTER PG18 COMMIT succeeded!
      deviceService.publishEvidenceRevision(staged);
      runtime.hydrateControlEpochFromPersisted(
        actor.tenantId,
        staged.targetOpportunityId,
        staged.nextControlEpoch,
      );
      runtime.recordIdempotency(idemRec);
      return response;
    } catch (err) {
      releaseEvInFlight();
      const mapped = mapCorePersistenceErrorToResponse(
        err,
        requestId,
        operationId,
      );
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
        operationId,
      });
    }
  }

  if (parsed.data.kind === 'late_result') {
    // Attempt 3 P0-A3 + B6: PG idempotency reservation + Commit-Before-Publish +
    // dedicated `pgAppendDualDeviceLateStaleResult` preserving business version!
    const operationId =
      extractOperationId(request) ?? `op_late_${requestId}`;
    const idempotencyKey = extractIdempotencyKey(request);
    const effectiveIdempotencyKey = idempotencyKey ?? `op:${operationId}`;
    const scope = `devices:decisions:late_result:${parsed.data.resourceType}:${parsed.data.resourceId}`;
    const paramsHash = computeCanonicalParamsHash({
      kind: 'late_result',
      resourceType: parsed.data.resourceType,
      resourceId: parsed.data.resourceId,
      projectId: parsed.data.projectId,
      sourceDeviceId: parsed.data.sourceDeviceId,
      sourceExecutorId: parsed.data.sourceExecutorId,
      reportedForVersion: parsed.data.reportedForVersion,
      payloadSummary: parsed.data.payloadSummary,
    });

    const reservedLate = runtime.reserveIdempotencyInFlight({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey: effectiveIdempotencyKey,
      operationId,
      paramsHash,
    });
    if (
      reservedLate.kind === 'conflict' ||
      reservedLate.kind === 'version_mismatch'
    ) {
      return apiErrorResponse({
        status: reservedLate.kind === 'version_mismatch' ? 412 : 409,
        code:
          reservedLate.kind === 'version_mismatch'
            ? 'PRECONDITION_VERSION_MISMATCH'
            : 'CONFLICT_PARAMS_OR_INVALIDATED',
        message: reservedLate.reason,
        requestId,
        operationId,
      });
    }
    if (reservedLate.kind === 'replay') {
      return new Response(JSON.stringify(reservedLate.record.body), {
        status: reservedLate.record.status,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Idempotency-Replayed': 'true',
          'x-request-id': requestId,
        },
      });
    }

    const releaseLateInFlight = () => {
      runtime.releaseIdempotencyInFlight({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey: effectiveIdempotencyKey,
        operationId,
      });
    };

    try {
      const staged = deviceService.stageRecordLateStaleResult({
        tenantId: actor.tenantId,
        resourceType: parsed.data.resourceType,
        resourceId: parsed.data.resourceId,
        sourceDeviceId: parsed.data.sourceDeviceId,
        sourceExecutorId: parsed.data.sourceExecutorId,
        reportedForVersion: parsed.data.reportedForVersion,
        payloadSummary: parsed.data.payloadSummary,
      });

      const response = apiSuccessResponse({
        requestId,
        operationId,
        etagVersion: staged.stagedResource.version,
        meta: buildDefaultMeta({
          workRev: staged.stagedResource.version,
          policyEpoch: staged.stagedResource.policyEpoch,
          controlEpoch: staged.stagedResource.controlEpoch,
          allowedActions: ['inspect_late_result'],
        }),
        data: {
          quarantined: staged.quarantined,
          overwroteActiveDecision: staged.overwroteActiveDecision,
          record: staged.record,
          resource: staged.stagedResource,
        },
      });

      const clonedBody = (await response.clone().json()) as Record<
        string,
        unknown
      >;
      const idemRec = {
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey: effectiveIdempotencyKey,
        operationId,
        paramsHash,
        expectedVersion: staged.stagedResource.version,
        outcomeStatus: 'completed' as const,
        status: 200,
        body: clonedBody,
        etagVersion: staged.stagedResource.version,
        createdAt: staged.stagedResource.updatedAt,
      };

      let pgReplayBody: Record<string, unknown> | null = null;
      let pgReplayStatus = 200;
      let mergedLateResults = staged.stagedResource.lateStaleResults;
      await withCorePersistenceTransaction(runtime, async (tx) => {
        const pgRes = await tx.reserveIdempotencyInFlight({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          scope,
          idempotencyKey: effectiveIdempotencyKey,
          operationId,
          paramsHash,
          expectedVersion: staged.stagedResource.version,
          createdAt: staged.stagedResource.updatedAt,
        });
        if (pgRes.kind === 'replay') {
          pgReplayBody = structuredClone(pgRes.record.body);
          pgReplayStatus = pgRes.record.status;
          return;
        }
        // Attempt 4 Point 3 (Codex R4 N2 + Grok R4 P2-2): Atomic DB append under FOR UPDATE lock!
        mergedLateResults = await tx.appendDualDeviceLateStaleResult({
          tenantId: actor.tenantId,
          resourceType: staged.stagedResource.resourceType,
          resourceId: staged.stagedResource.resourceId,
          expectedVersion: staged.stagedResource.version,
          newRecord: staged.record,
          initialResource: staged.stagedResource,
          updatedAt: staged.stagedResource.updatedAt,
        });
        staged.stagedResource.lateStaleResults = mergedLateResults;
        const mergedData = clonedBody.data as
          | { resource?: { lateStaleResults?: unknown } }
          | undefined;
        if (mergedData?.resource) {
          mergedData.resource.lateStaleResults = mergedLateResults;
        }
        await tx.finalizeIdempotency(idemRec);
      });

      if (pgReplayBody !== null) {
        releaseLateInFlight();
        return new Response(JSON.stringify(pgReplayBody), {
          status: pgReplayStatus,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Idempotency-Replayed': 'true',
            'x-request-id': requestId,
          },
        });
      }

      // Publish DB-merged late_stale_results into live memory ONLY AFTER PG18 COMMIT succeeded!
      staged.stagedResource.lateStaleResults = mergedLateResults;
      deviceService.publishLateStaleResult(staged);
      runtime.recordIdempotency(idemRec);
      return apiSuccessResponse({
        requestId,
        operationId,
        etagVersion: staged.stagedResource.version,
        meta: buildDefaultMeta({
          workRev: staged.stagedResource.version,
          policyEpoch: staged.stagedResource.policyEpoch,
          controlEpoch: staged.stagedResource.controlEpoch,
          allowedActions: ['inspect_late_result'],
        }),
        data: {
          quarantined: staged.quarantined,
          overwroteActiveDecision: staged.overwroteActiveDecision,
          record: staged.record,
          resource: staged.stagedResource,
        },
      });
    } catch (err) {
      releaseLateInFlight();
      const mapped = mapCorePersistenceErrorToResponse(
        err,
        requestId,
        operationId,
      );
      if (mapped) return mapped;
      if (err instanceof DeviceTrustPolicyError && err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message:
          err instanceof Error
            ? err.message
            : 'Failed to quarantine late result',
        requestId,
        operationId,
      });
    }
  }

  // kind === 'decision'
  const decData = parsed.data;
  const operationId =
    extractOperationId(request, decData.operationId) ??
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

  // P0-B + P1-4 + Codex P0-01: Always guard decisions with command_idempotency in PG18
  // (derive deterministic `op:${operationId}` key when Idempotency-Key header is omitted).
  const effectiveIdempotencyKey = idempotencyKey ?? `op:${operationId}`;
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

  // P0-C + Codex P0-04 + Attempt 4 Point 1 & Point 4:
  // Resolve authoritative opportunityId from payload, live dual-device resource, draft, or release!
  const existingDecisionRes = deviceService.getResource(
    actor.tenantId,
    decData.resourceType,
    decData.resourceId,
  );
  const liveUnderlyingDraft =
    decData.resourceType === 'deliverable_draft'
      ? getDeliverableStore().drafts.get(decData.resourceId)
      : undefined;
  const liveUnderlyingRelease =
    decData.resourceType === 'release'
      ? getReleaseStore().releases.get(decData.resourceId)
      : liveUnderlyingDraft
        ? getReleaseStore().releases.get(liveUnderlyingDraft.record.releaseId)
        : undefined;
  const resolvedOppId =
    decData.opportunityId ??
    liveUnderlyingDraft?.record.opportunityId ??
    liveUnderlyingRelease?.record.opportunityId ??
    (existingDecisionRes?.opportunityId &&
    existingDecisionRes.opportunityId !== '*'
      ? existingDecisionRes.opportunityId
      : null);

  // Strictly mandatory expectedControlEpoch BEFORE any write or replay!
  const effectiveExpectedControlEpoch = decData.expectedControlEpoch;
  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      null,
      effectiveExpectedControlEpoch,
    );
    if (resolvedOppId) {
      runtime.assertMutationAllowedSync(
        actor.tenantId,
        resolvedOppId,
        effectiveExpectedControlEpoch,
      );
    }
  } catch (err) {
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

  // Attempt 4 Point 1 (Codex R4 A1): Block BOTH fresh approvals AND replays if underlying
  // deliverable_draft or release is invalidated/revoked!
  if (
    liveUnderlyingDraft?.record.status === 'invalidated' ||
    liveUnderlyingRelease?.record.status === 'invalidated' ||
    liveUnderlyingRelease?.record.status === 'revoked'
  ) {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: `底层交付件或放行凭证已失效/撤回，禁止核准或重放旧审批回执（resourceId=${decData.resourceId}）`,
      requestId,
      operationId,
      clearClientCache: true,
    });
  }

  const reserved = runtime.reserveIdempotencyInFlight({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey: effectiveIdempotencyKey,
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
    // Attempt 3 P0-A1 + Attempt 4 Point 1 (Codex R4 A1):
    // Block replaying stale approvalSigned=true after invalidation/revocation/cancel OR exact opp partition advance!
    const liveRes = deviceService.getResource(
      actor.tenantId,
      decData.resourceType,
      decData.resourceId,
    );
    const replayDataObj = reserved.record.body?.data as
      | {
          approvalSigned?: boolean;
          opportunityExactControlEpoch?: number;
          decision?: { decisionId?: string; action?: string };
          resource?: { version?: number; status?: string };
        }
      | undefined;
    const replayWasApproval =
      Boolean(replayDataObj?.approvalSigned) ||
      replayDataObj?.decision?.action === 'approve';
    const replayOppExactEpoch =
      typeof replayDataObj?.opportunityExactControlEpoch === 'number'
        ? replayDataObj.opportunityExactControlEpoch
        : null;
    const liveOppExactEpoch = resolvedOppId
      ? (runtime.controlPlane.getExactPartitionEpoch?.(
          actor.tenantId,
          resolvedOppId,
        ) ?? null)
      : null;

    if (
      replayOppExactEpoch !== null &&
      liveOppExactEpoch !== null &&
      liveOppExactEpoch > replayOppExactEpoch
    ) {
      return apiErrorResponse({
        status: 409,
        code: 'CONTROL_EPOCH_STALE',
        message: `商机 ${resolvedOppId} 控制纪元已推进（${replayOppExactEpoch} -> ${liveOppExactEpoch}），禁止重放旧审批回执`,
        requestId,
        operationId,
        clearClientCache: true,
      });
    }

    if (liveRes) {
      const invalidatedStatus =
        liveRes.status === 'invalidated_by_evidence' ||
        liveRes.status === 'revoked_invalidated';
      const epochAdvanced = liveRes.controlEpoch > effectiveExpectedControlEpoch;

      if (replayWasApproval) {
        const approvalBlocked =
          invalidatedStatus ||
          liveRes.status === 'cancelled' ||
          liveRes.status === 'returned_for_revision' ||
          liveRes.status !== 'approved' ||
          Boolean(liveRes.activeDecision?.priorApprovalInvalidated);
        if (approvalBlocked || epochAdvanced) {
          return apiErrorResponse({
            status: 409,
            code: 'CONTROL_EPOCH_STALE',
            message: `双端决议目标 ${decData.resourceId} 当前状态为 ${liveRes.status}（controlEpoch=${liveRes.controlEpoch}），禁止重放旧审批回执`,
            requestId,
            operationId,
            clearClientCache: true,
          });
        }
      } else {
        // Attempt 5 Fix 3 (Codex R5-1): Valid non-approval self-retry (`cancel` / `return_for_revision`)
        // replays 200 iff live resource STILL matches this exact decision and was NOT invalidated/epoch-advanced!
        const replayedDecisionId = replayDataObj?.decision?.decisionId;
        const replayedVersion = replayDataObj?.resource?.version;
        const replayedStatus = replayDataObj?.resource?.status;
        const matchesExactDecision =
          typeof replayedDecisionId === 'string' &&
          replayedDecisionId.length > 0 &&
          liveRes.activeDecision?.decisionId === replayedDecisionId &&
          (replayedVersion === undefined || liveRes.version === replayedVersion) &&
          (replayedStatus === undefined || liveRes.status === replayedStatus);
        if (invalidatedStatus || epochAdvanced || !matchesExactDecision) {
          return apiErrorResponse({
            status: 409,
            code: 'CONTROL_EPOCH_STALE',
            message: `双端决议目标 ${decData.resourceId} 当前状态为 ${liveRes.status}（v${liveRes.version}, controlEpoch=${liveRes.controlEpoch}），禁止重放已被取代的决议`,
            requestId,
            operationId,
            clearClientCache: true,
          });
        }
      }
    }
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

  const releaseInFlight = () => {
    runtime.releaseIdempotencyInFlight({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey: effectiveIdempotencyKey,
      operationId,
    });
  };

  // Codex P1-03: Sync ONLY tenant-wildcard epoch (never pollute tenant epoch with an opportunity partition epoch!)
  const tenantWildcardEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );
  deviceService.syncTenantControlEpoch(actor.tenantId, tenantWildcardEpoch);

  const deviceTrustId =
    parsed.data.deviceTrustId ??
    request.headers.get('x-opcorbit-device-trust-id')?.trim();
  const deviceToken =
    parsed.data.deviceToken ??
    request.headers.get('x-opcorbit-device-token')?.trim();

  // Commit-Before-Publish (Codex P0-02 + Grok P0-2): stage on isolated shadow copy;
  // live DeviceTrustPolicyService is NEVER mutated until PG18 COMMIT succeeds!
  const partitionControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    resolvedOppId,
  );
  const opportunityExactControlEpoch = resolvedOppId
    ? (runtime.controlPlane.getExactPartitionEpoch?.(
        actor.tenantId,
        resolvedOppId,
      ) ?? null)
    : null;
  const staged = deviceService.stageSubmitDualDeviceDecision({
    resourceType: decData.resourceType,
    resourceId: decData.resourceId,
    tenantId: actor.tenantId,
    projectId: decData.projectId,
    opportunityId: resolvedOppId ?? undefined,
    action: decData.action,
    actorId: actor.actorId,
    deviceId: decData.deviceId,
    deviceTrustId,
    deviceToken,
    operationId,
    idempotencyKey: idempotencyKey ?? undefined,
    expectedIfMatchVersion: expectedVersion,
    expectedPolicyEpoch: decData.expectedPolicyEpoch,
    expectedControlEpoch: effectiveExpectedControlEpoch,
    initialControlEpoch: partitionControlEpoch,
    currentPartitionEpoch: partitionControlEpoch,
    reason: decData.reason,
    reassignToExecutorId: decData.reassignToExecutorId,
  });
  const result = staged.result;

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
      ...(opportunityExactControlEpoch !== null
        ? { opportunityExactControlEpoch }
        : {}),
      decision: result.decision,
      resource: result.resource,
      serverReceipt,
    },
    headers: result.replayed ? { 'X-Idempotency-Replayed': 'true' } : undefined,
  });

  // Codex P0-01 + P0-02 + P1-04: Reserve command_idempotency FIRST in PG18 TX,
  // enforce strict initial-create / expectedPreviousVersion fencing, and finalize idempotency
  // atomically BEFORE publishing into live memory!
  if (!result.replayed) {
    const clonedBody = (await response.clone().json()) as Record<string, unknown>;
    const idemRec = {
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey: effectiveIdempotencyKey,
      operationId,
      paramsHash,
      expectedVersion,
      outcomeStatus: 'completed' as const,
      status: 200,
      body: clonedBody,
      etagVersion: result.resource.version,
      createdAt: result.decision.committedAt,
    };

    try {
      let pgReplayRecord: Record<string, unknown> | null = null;
      let pgReplayStatus = 200;
      await withCorePersistenceTransaction(runtime, async (tx) => {
        const pgRes = await tx.reserveIdempotencyInFlight({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          scope,
          idempotencyKey: effectiveIdempotencyKey,
          operationId,
          paramsHash,
          expectedVersion,
          createdAt: result.decision.committedAt,
        });
        if (pgRes.kind === 'replay') {
          const pgReplayData = pgRes.record.body?.data as
            | {
                approvalSigned?: boolean;
                opportunityExactControlEpoch?: number;
                decision?: { decisionId?: string; action?: string };
                resource?: { version?: number; status?: string };
              }
            | undefined;
          const pgReplayWasApproval =
            Boolean(pgReplayData?.approvalSigned) ||
            pgReplayData?.decision?.action === 'approve';
          await tx.assertApprovalReplayStillValid({
            tenantId: actor.tenantId,
            opportunityId: resolvedOppId,
            expectedControlEpoch: effectiveExpectedControlEpoch,
            expectedExactOpportunityEpoch:
              typeof pgReplayData?.opportunityExactControlEpoch === 'number'
                ? pgReplayData.opportunityExactControlEpoch
                : null,
            dualDeviceResourceType: decData.resourceType,
            dualDeviceResourceId: decData.resourceId,
            replayedApprovalSigned: pgReplayWasApproval,
            replayedDecisionId: pgReplayData?.decision?.decisionId ?? null,
            replayedVersion:
              typeof pgReplayData?.resource?.version === 'number'
                ? pgReplayData.resource.version
                : null,
            replayedStatus: pgReplayData?.resource?.status ?? null,
          });
          pgReplayRecord = structuredClone(pgRes.record.body);
          pgReplayStatus = pgRes.record.status;
          return;
        }

        const existingRow = await tx.assertDualDeviceDecisionMutable(
          actor.tenantId,
          result.resource.resourceType,
          result.resource.resourceId,
          expectedVersion,
        );
        await tx.upsertDualDeviceDecisionResource(
          staged.nextResource ?? result.resource,
          staged.nextReplayCache,
          {
            isInitialCreate: existingRow === null,
            expectedPreviousVersion: existingRow?.version,
          },
        );
        await tx.finalizeIdempotency(idemRec);
      });

      if (pgReplayRecord !== null) {
        releaseInFlight();
        const replayObj = pgReplayRecord as Record<string, unknown>;
        if (
          replayObj.data &&
          typeof replayObj.data === 'object' &&
          !Array.isArray(replayObj.data)
        ) {
          (replayObj.data as Record<string, unknown>).replayed = true;
        }
        return new Response(JSON.stringify(replayObj), {
          status: pgReplayStatus,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Idempotency-Replayed': 'true',
            'x-request-id': requestId,
          },
        });
      }
    } catch (err) {
      releaseInFlight();
      const mapped = mapCorePersistenceErrorToResponse(
        err,
        requestId,
        operationId,
      );
      if (mapped) return mapped;
      throw err;
    }

    // Publish committed state into live memory ONLY AFTER PG18 COMMIT succeeded
    deviceService.publishDualDeviceDecision(
      actor.tenantId,
      parsed.data.resourceType,
      parsed.data.resourceId,
      staged,
    );
    runtime.recordIdempotency(idemRec);
  } else {
    releaseInFlight();
  }

  return response;
}
