import {
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  getRuntimeState,
  requireAuthContext,
} from '@/http';
import { getArtifactVault } from '@/artifacts';
import { getDeliverableStore } from '@/domain/marketing';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  getDeliverableStore();
  const vault = getArtifactVault();
  const { actor } = auth.context;
  const artifacts = vault.listAuthorizedArtifacts(actor);

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['preview_artifact', 'download_artifact', 'verify_reopen'],
      blockingReasons: ['external_distribution_forbidden'],
    }),
    data: {
      artifacts,
      authorizedVisibleCount: artifacts.length,
    },
  });
}
