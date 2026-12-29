import { z } from 'zod';
import { getDeviceTrustService } from '@/policy';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  getRuntimeState,
  mapCorePersistenceErrorToResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const VerifyDeviceAccessBodySchema = z.object({
  deviceTrustId: z.string().min(6).max(128),
  deviceToken: z.string().min(1).max(256),
  vector: z.enum([
    'api_request',
    'deep_link',
    'cached_receipt',
    'notification_fetch',
    'badge_count',
    'search_query',
  ]),
  targetPath: z.string().max(300).optional(),
});

/**
 * F06 / US-045: Post-unbind access gate for deep-links, cached receipts,
 * notifications, search queries, and badge counts.
 * Strictly returns 401 UNAUTHENTICATED_CLEAR_SCREEN + clearClientCache=true on any unbound device.
 */
export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  // Consensus P1-A (Codex B1): Hydrate persisted device_trust_sessions from PG18 on cold start
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }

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

  const parsed = VerifyDeviceAccessBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid device verification payload',
      requestId,
    });
  }

  const deviceService = getDeviceTrustService();
  const verification = deviceService.verifyDeviceAccess({
    deviceTrustId: parsed.data.deviceTrustId,
    deviceToken: parsed.data.deviceToken,
    vector: parsed.data.vector,
    targetPath: parsed.data.targetPath,
  });

  if (!verification.allowed) {
    return apiErrorResponse({
      status: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message: verification.reason,
      requestId,
      clearClientCache: true,
      headers: {
        'X-OpcOrbit-Screen-Clear': 'true',
        'X-OpcOrbit-Access-Vector': verification.vector,
      },
    });
  }

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(verification.session.tenantId),
      controlEpoch: verification.currentControlEpoch,
      allowedActions: ['access_authorized_view'],
    }),
    data: {
      allowed: true,
      vector: parsed.data.vector,
      device: verification.session,
      currentControlEpoch: verification.currentControlEpoch,
    },
  });
}
