import { NextResponse } from 'next/server';
import { z } from 'zod';
import { DeviceKindSchema } from '@contracts/devices-recovery';
import {
  DeviceTrustPolicyError,
  getDeviceTrustService,
} from '@/policy';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  requireAuthContext,
  idempotencyKeyRequiredResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const EnrollDeviceBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  deviceId: z.string().min(4).max(128),
  deviceKind: DeviceKindSchema,
  deviceLabel: z.string().min(1).max(120),
  originUrl: z.string().url(),
  sessionId: z.string().min(6).max(128).optional(),
  independentIdentityVerified: z.boolean().default(true),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const deviceService = getDeviceTrustService();

  // F06: If caller presents device trust headers, strictly verify before returning list/counts
  const deviceTrustId = request.headers.get('x-opcorbit-device-trust-id')?.trim();
  if (deviceTrustId) {
    const deviceToken = request.headers.get('x-opcorbit-device-token')?.trim() ?? '';
    const check = deviceService.verifyDeviceAccess({
      deviceTrustId,
      deviceToken,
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

  const devices = deviceService.listDevicesForActor(actor.tenantId, actor.actorId);
  const audits = deviceService.listRevocationAudits(actor.tenantId);
  const controlEpoch = Math.max(
    runtime.controlPlane.getControlEpoch(actor.tenantId, null),
    deviceService.getControlEpoch(actor.tenantId),
  );

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch,
      allowedActions: ['enroll_trusted_device', 'unbind_trusted_device'],
    }),
    data: {
      devices,
      trustedCount: devices.filter((d) => d.trustStatus === 'trusted').length,
      revocationAudits: audits,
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

  const parsed = EnrollDeviceBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid device enrollment payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `devices:enroll:${actor.actorId}`;
  const paramsHash = computeCanonicalParamsHash({
    actorId: actor.actorId,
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

  const deviceService = getDeviceTrustService();
  try {
    let boundSessionId: string;
    if (parsed.data.sessionId !== undefined) {
      const targetSession = runtime.getActiveSession(parsed.data.sessionId);
      if (
        !targetSession ||
        targetSession.session.tenantId !== actor.tenantId ||
        targetSession.session.actorId !== actor.actorId
      ) {
        return NextResponse.json(
          {
            ok: false,
            status: 403,
            code: 'FORBIDDEN_SESSION_OWNERSHIP',
            message:
              'Provided sessionId does not exist or does not belong to the authenticated caller.',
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
      boundSessionId = targetSession.session.sessionId;
    } else {
      // Bind cleanly to the caller's own sessionId when omitted
      boundSessionId =
        session?.sessionId ??
        runtime.createSession({
          actorId: actor.actorId,
          tenantId: actor.tenantId,
          deviceId: parsed.data.deviceId,
          deviceType: parsed.data.deviceKind,
        })?.sessionId ??
        `sess_dev_${Date.now()}`;
    }

    const enrolled = deviceService.enrollDevice({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      sessionId: boundSessionId,
      deviceId: parsed.data.deviceId,
      deviceKind: parsed.data.deviceKind,
      deviceLabel: parsed.data.deviceLabel,
      originUrl: parsed.data.originUrl,
      independentIdentityVerified: parsed.data.independentIdentityVerified,
      controlEpochAtBind: Math.max(
        runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        deviceService.getControlEpoch(actor.tenantId),
      ),
    });

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: enrolled.session.controlEpochAtBind,
      meta: buildDefaultMeta({
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: enrolled.session.controlEpochAtBind,
        allowedActions: ['verify_device_access', 'unbind_trusted_device'],
      }),
      data: {
        device: enrolled.session,
        deviceToken: enrolled.deviceToken,
        tokenDigestSha256: enrolled.tokenDigestSha256,
      },
    });

    if (idempotencyKey) {
      const cloned = (await response.clone().json()) as Record<string, unknown>;
      runtime.recordIdempotency({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        status: 201,
        body: cloned,
        createdAt: new Date().toISOString(),
      });
    }

    return response;
  } catch (err) {
    if (err instanceof DeviceTrustPolicyError) {
      const code =
        err.httpStatus === 403
          ? 'FORBIDDEN_ACTION'
          : err.httpStatus === 409
            ? 'CONFLICT_PARAMS_OR_INVALIDATED'
            : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH';
      return apiErrorResponse({
        status: err.httpStatus,
        code,
        message: err.message,
        requestId,
        operationId,
        clearClientCache: err.clearClientCache,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Failed to enroll device',
      requestId,
      operationId,
    });
  }
}
