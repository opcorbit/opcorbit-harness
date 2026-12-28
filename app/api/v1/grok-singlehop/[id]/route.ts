import { getGrokSingleHopG4Adapter } from '@/delegation/grok-singlehop-g4';
import {
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  getRuntimeState,
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const { id } = await context.params;
  const adapter = getGrokSingleHopG4Adapter();

  const record =
    adapter.getRecord(actor.tenantId, id) ??
    adapter.getActiveRecordForQuestion(actor.tenantId, id);

  if (!record || !runtime.policy.canAccessProject(actor, record.projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const isolatedEvents = adapter
    .listIsolatedEvents(actor.tenantId, {
      singleQuestionId: record.singleQuestionId,
    })
    .filter((ev) => runtime.policy.canAccessProject(actor, ev.projectId));

  const version = adapter.getTenantVersion(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['mark_accepted', 'receive_answer', 'adopt_answer'],
    }),
    data: {
      question: record,
      isolatedEvents,
    },
  });
}
