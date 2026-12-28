import {
  CONTRACTS_VERSION,
  CONTROL_REVOKE_PATH,
  INTERNAL_SELF_USE_NOTICE,
} from '@contracts/index';
import { isByosLoopbackBindingProven } from '@/delegation/common/local-cli';
import {
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  getRuntimeState,
} from '@/http';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const modeSummary = runtime.getExecutionModeSummary();
  const policyEpoch = runtime.getTenantPolicyEpoch(runtime.tenant.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    runtime.tenant.tenantId,
    null,
  );
  const controlPlaneListening = runtime.isControlPlaneListening();
  const runtimeMode = runtime.isPgLiveConfigured()
    ? 'postgres_live'
    : 'in_process_deterministic';

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch,
      controlEpoch,
      allowedActions: ['health_check'],
    }),
    data: {
      service: 'opcorbit-harness',
      status: controlPlaneListening ? 'healthy' : 'degraded',
      contractsVersion: CONTRACTS_VERSION,
      runtimeMode,
      defaultExecutionMode: modeSummary.defaultExecutionMode,
      internalSelfUseNotice:
        modeSummary.defaultExecutionMode === 'byos_internal_self_use'
          ? INTERNAL_SELF_USE_NOTICE
          : null,
      controlPlaneListening,
      controlRevokePath: controlPlaneListening ? CONTROL_REVOKE_PATH : null,
      byosLocalCliActive: runtime.isByosLocalCliActive(),
      byosLoopbackBindProven: isByosLoopbackBindingProven(process.env),
      formalChannelsIntact: ['byok', 'n1x_vllm'],
      timestamp: new Date().toISOString(),
    },
  });
}
