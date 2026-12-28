import { getReconciliationService } from '@/domain/reconciliation';
import {
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  getRuntimeState,
  requireAuthContext,
} from '@/http';

export const dynamic = 'force-dynamic';

function parseBoolParam(value: string | null, fallback: boolean): boolean {
  if (value === null) return fallback;
  return value === 'true' || value === '1';
}

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getReconciliationService();
  const url = new URL(request.url);

  const requestedTaskKindParam = url.searchParams.get('taskKind');
  const requestedTaskKind =
    requestedTaskKindParam === 'change_review' ||
    requestedTaskKindParam === 'external_delivery' ||
    requestedTaskKindParam === 'internal_draft'
      ? requestedTaskKindParam
      : 'readonly_research';

  const inventory = service.queryCapabilityInventory({
    requestedTaskKind,
    requireExternalDelivery: parseBoolParam(
      url.searchParams.get('requireExternalDelivery'),
      false,
    ),
    requirePerCallInterception: parseBoolParam(
      url.searchParams.get('requirePerCallInterception'),
      false,
    ),
    requireNativeSessionAttach: parseBoolParam(
      url.searchParams.get('requireNativeSessionAttach'),
      false,
    ),
    byosSubscriptionVerified: parseBoolParam(
      url.searchParams.get('byosSubscriptionVerified'),
      true,
    ),
    byokKeyConfigured: parseBoolParam(
      url.searchParams.get('byokKeyConfigured'),
      true,
    ),
    n1xEndpointHealthy: parseBoolParam(
      url.searchParams.get('n1xEndpointHealthy'),
      true,
    ),
    modelIdentityVisible: parseBoolParam(
      url.searchParams.get('modelIdentityVisible'),
      true,
    ),
  });

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['compare_capabilities', 'select_manual_handoff'],
    }),
    data: {
      inventory,
    },
  });
}
