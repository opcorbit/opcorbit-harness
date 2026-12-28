import { NextResponse } from 'next/server';
import {
  createRequestId,
  extractOperationId,
  getRuntimeState,
  requireAuthContext,
} from '@/http';
import { getDeliverableStore } from '@/domain/marketing';

export const dynamic = 'force-dynamic';

/**
 * Hard external-send prohibition endpoint:
 * Any attempt to externally distribute or auto-share a deliverable returns
 * `403 EXTERNAL_SEND_FORBIDDEN` (after G05 constant-work authorization check).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const store = getDeliverableStore();
  const { id } = await context.params;
  const { actor } = auth.context;

  const lookup = store.lookupDraftConstantWork(actor, id, requestId);
  if (!lookup.foundAndAuthorized) {
    return new NextResponse(lookup.serializedBody, {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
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
      externalMessagesSent: 0,
    },
    {
      status: 403,
      headers: {
        'Cache-Control': 'no-store',
      },
    },
  );
}
