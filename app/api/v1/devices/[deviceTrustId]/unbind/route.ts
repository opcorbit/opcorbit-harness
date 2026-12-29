import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  DeviceTrustPolicyError,
  getDeviceTrustService,
} from '@/policy';
import { notifyControlPlaneSessionLogout } from '@/control-plane/controller';
import { INTERNAL_REVOKED_SESSION_HEADER } from '@/http/reverse-proxy';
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
  idempotencyKeyRequiredResponse,
  withCorePersistenceTransaction,
} from '@/http';

export const dynamic = 'force-dynamic';

const UnbindDeviceBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  reason: z.string().min(1).max(200).default('device_unbound_or_lost'),
  revokedFromDeviceId: z.string().min(3).max(128).optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ deviceTrustId: string }> },
) {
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

  const { deviceTrustId } = await context.params;
  const { actor } = auth.context;
  const deviceService = getDeviceTrustService();

  // If caller itself presents a device trust header, ensure caller device is still trusted!
  const callerDeviceTrustId = request.headers
    .get('x-opcorbit-device-trust-id')
    ?.trim();
  if (callerDeviceTrustId) {
    const callerToken =
      request.headers.get('x-opcorbit-device-token')?.trim() ?? '';
    const callerCheck = deviceService.verifyDeviceAccess({
      deviceTrustId: callerDeviceTrustId,
      deviceToken: callerToken,
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      vector: 'api_request',
    });
    if (!callerCheck.allowed) {
      return apiErrorResponse({
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: callerCheck.reason,
        requestId,
        clearClientCache: true,
      });
    }
  }

  let rawBody: unknown = {};
  try {
    const text = await request.text();
    if (text.trim().length > 0) {
      rawBody = JSON.parse(text);
    }
  } catch {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid JSON request body',
      requestId,
    });
  }

  const parsed = UnbindDeviceBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid device unbind payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `devices:${deviceTrustId}:unbind`;
  const paramsHash = computeCanonicalParamsHash({
    deviceTrustId,
    payload: parsed.data,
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
      },
    });
  }

  const existing = deviceService.getDeviceSession(deviceTrustId);
  if (!existing || existing.tenantId !== actor.tenantId) {
    return uniformNotFoundResponse(requestId);
  }
  if (existing.actorId !== actor.actorId) {
    return NextResponse.json(
      {
        ok: false,
        status: 403,
        code: 'FORBIDDEN_DEVICE_UNBIND',
        message: 'Cannot unbind a trusted device owned by another user.',
        requestId,
        operationId,
      },
      {
        status: 403,
        headers: {
          'x-request-id': requestId,
          'cache-control': 'no-store',
        },
      },
    );
  }
  const linkedSession = runtime.getActiveSession(existing.sessionId);
  if (
    linkedSession &&
    (linkedSession.session.tenantId !== actor.tenantId ||
      linkedSession.session.actorId !== actor.actorId)
  ) {
    return NextResponse.json(
      {
        ok: false,
        status: 403,
        code: 'FORBIDDEN_DEVICE_UNBIND',
        message: 'Device linked session does not belong to the authenticated caller.',
        requestId,
        operationId,
      },
      {
        status: 403,
        headers: {
          'x-request-id': requestId,
          'cache-control': 'no-store',
        },
      },
    );
  }

  const ifMatchHeader = request.headers.get('if-match');
  if (ifMatchHeader !== null) {
    const ifMatch = parseIfMatchVersion(ifMatchHeader);
    const expectedEpoch =
      existing.controlEpochAtRevoke ?? existing.controlEpochAtBind;
    if (ifMatch.state !== 'valid' || ifMatch.version !== expectedEpoch) {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match epoch mismatch: expected "v${expectedEpoch}"`,
        requestId,
        operationId,
      });
    }
  }

  try {
    // Grok P0-2 + P0-3 + Codex P0-02: Commit-Before-Publish!
    // Stage unbind + revoked session + bumped epoch WITHOUT mutating live deviceService,
    // runtime.sessions, or controlPlane until PG18 COMMIT succeeds.
    const currentTenantEpoch = Math.max(
      runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      deviceService.getControlEpoch(actor.tenantId),
    );
    const stagedUnbind = deviceService.stageUnbindDevice({
      deviceTrustId,
      tenantId: actor.tenantId,
      revokedByActorId: actor.actorId,
      revokedByRole: actor.role,
      revokedFromDeviceId: parsed.data.revokedFromDeviceId ?? null,
      reason: parsed.data.reason,
      minimumEpochAfter: currentTenantEpoch + 1,
    });
    const syncedControlEpoch = stagedUnbind.newControlEpoch;

    const existingSessSnap = runtime.captureSessionSnapshot(
      stagedUnbind.session.sessionId,
    );
    const stagedRevokedSession = existingSessSnap?.session
      ? {
          ...existingSessSnap.session,
          revokedAt: stagedUnbind.session.unboundAt ?? new Date().toISOString(),
          controlEpoch: syncedControlEpoch,
        }
      : null;

    const response = apiSuccessResponse({
      requestId,
      operationId,
      etagVersion: syncedControlEpoch,
      meta: buildDefaultMeta({
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: syncedControlEpoch,
        allowedActions: ['list_trusted_devices'],
      }),
      data: {
        device: stagedUnbind.session,
        audit: stagedUnbind.audit,
        screenClearSignal: stagedUnbind.screenClearSignal,
        clientCacheCleared: stagedUnbind.clientCacheCleared,
        otherTrustedDeviceIds: stagedUnbind.otherTrustedDeviceIds,
      },
    });
    // Internal signal intercepted & stripped by split reverse proxy for O(1) revokedSessionIds
    response.headers.set(
      INTERNAL_REVOKED_SESSION_HEADER,
      stagedUnbind.session.sessionId,
    );

    const cloned = (await response.clone().json()) as Record<string, unknown>;
    const idemRec = {
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      expectedVersion:
        existing.controlEpochAtRevoke ?? existing.controlEpochAtBind,
      outcomeStatus: 'completed' as const,
      status: 200,
      body: cloned,
      etagVersion: syncedControlEpoch,
      createdAt: new Date().toISOString(),
    };

    let pgReplayBody: Record<string, unknown> | null = null;
    let pgReplayStatus = 200;
    try {
      await withCorePersistenceTransaction(runtime, async (tx) => {
        const pgRes = await tx.reserveIdempotencyInFlight({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          scope,
          idempotencyKey,
          operationId,
          paramsHash,
          expectedVersion: idemRec.expectedVersion,
          createdAt: idemRec.createdAt,
        });
        if (pgRes.kind === 'replay') {
          pgReplayBody = pgRes.record.body;
          pgReplayStatus = pgRes.record.status;
          return;
        }

        if (stagedRevokedSession) {
          await tx.upsertSession(
            stagedRevokedSession,
            runtime.getExplicitSessionAuthorizedExecutionMode(
              stagedRevokedSession.sessionId,
            ),
          );
        }
        await tx.upsertDeviceTrustSession({
          deviceTrustId: stagedUnbind.session.deviceTrustId,
          tenantId: stagedUnbind.session.tenantId,
          actorId: stagedUnbind.session.actorId,
          sessionId: stagedUnbind.session.sessionId,
          deviceId: stagedUnbind.session.deviceId,
          deviceKind: stagedUnbind.session.deviceKind,
          deviceLabel: stagedUnbind.session.deviceLabel,
          originUrl: stagedUnbind.session.originUrl,
          trustStatus: stagedUnbind.session.trustStatus,
          controlEpochAtBind: stagedUnbind.session.controlEpochAtBind,
          controlEpochAtRevoke: stagedUnbind.session.controlEpochAtRevoke,
          boundAt: stagedUnbind.session.boundAt,
          unboundAt: stagedUnbind.session.unboundAt,
          tokenDigestSha256: stagedUnbind.tokenDigestSha256,
        });
        await tx.appendControlEpoch({
          tenantId: actor.tenantId,
          opportunityId: null,
          epochValue: syncedControlEpoch,
          actorId: actor.actorId,
          reason: parsed.data.reason,
        });
        await tx.finalizeIdempotency(idemRec);
      });
    } catch (pgErr) {
      const mapped = mapCorePersistenceErrorToResponse(
        pgErr,
        requestId,
        operationId,
      );
      if (mapped) return mapped;
      throw pgErr;
    }

    if (pgReplayBody !== null) {
      return NextResponse.json(pgReplayBody, {
        status: pgReplayStatus,
        headers: {
          'Cache-Control': 'no-store',
          'X-Idempotency-Replayed': 'true',
        },
      });
    }

    // Publish committed unbind + session revocation + control epoch ONLY AFTER PG18 COMMIT succeeded!
    deviceService.publishUnboundDevice(stagedUnbind);
    runtime.revokeSession(stagedUnbind.session.sessionId, undefined, {
      tenantId: actor.tenantId,
      actorId: actor.actorId,
    });
    await notifyControlPlaneSessionLogout(stagedUnbind.session.sessionId);
    runtime.hydrateControlEpochFromPersisted(
      actor.tenantId,
      null,
      syncedControlEpoch,
    );
    runtime.recordIdempotency(idemRec);
    return response;
  } catch (err) {
    if (err instanceof DeviceTrustPolicyError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.httpStatus === 403
            ? 'FORBIDDEN_ACTION'
            : 'CONFLICT_PARAMS_OR_INVALIDATED',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Failed to unbind device',
      requestId,
      operationId,
    });
  }
}
