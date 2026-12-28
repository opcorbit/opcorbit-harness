import {
  probeLocalByosCliStatus,
  serializePublicByosStatusSnapshot,
} from '@/delegation/common/local-cli';
import {
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  getRuntimeState,
  requireAuthContext,
} from '@/http';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/byos/status
 * - Strictly requires authenticated session (`requireAuthContext` -> 401 when unauthenticated).
 * - Non-intrusive readiness self-check (`--version` only when enabled, zero LLM calls, zero Codex quota).
 * - NEVER reads, parses, or returns any vendor OAuth tokens, Keychain entries, API keys,
 *   sensitive environment variables, or host absolute filesystem paths (P1-3).
 */
export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const rawStatus = await probeLocalByosCliStatus(process.env);
  const publicStatus = serializePublicByosStatusSnapshot(rawStatus);

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['read_byos_status'],
    }),
    data: {
      ...publicStatus,
      runtimeExecutorActive: runtime.isByosLocalCliActive(),
    },
  });
}
