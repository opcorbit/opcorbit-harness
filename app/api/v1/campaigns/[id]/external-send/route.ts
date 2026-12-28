import { NextResponse } from 'next/server';
import {
  createRequestId,
  extractOperationId,
  getRuntimeState,
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';
import { getCampaignPlanStore } from '@/domain/marketing/campaign-plan-g1';

export const dynamic = 'force-dynamic';

/**
 * Hard external-send prohibition endpoint for 04 independent marketing campaign plans:
 * Strictly preview-only; ANY external distribution attempt returns 403 EXTERNAL_SEND_FORBIDDEN
 * with externalMessagesSent: 0 (after P0-1 auth and G05 constant-work uniform 404 check).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const store = getCampaignPlanStore();
  const lookup = store.lookupPlanConstantWork(actor, id, requestId);

  if (!lookup.foundAndAuthorized) {
    return uniformNotFoundResponse(requestId);
  }

  const blocked = store.attemptExternalSend(id);
  return NextResponse.json(
    {
      ok: false,
      status: 403,
      code: blocked.code,
      message: blocked.message,
      requestId,
      operationId: extractOperationId(request),
      clearClientCache: false,
      previewOnly: true,
      externalDistributionForbidden: true,
      externalMessagesSent: 0,
    },
    {
      status: 403,
      headers: {
        'Cache-Control': 'no-store',
        'x-request-id': requestId,
      },
    },
  );
}
