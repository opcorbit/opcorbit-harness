import {
  createRequestId,
  formatSseFrame,
  formatSseResyncDirective,
  getRuntimeState,
  requireAuthContext,
} from '@/http';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const url = new URL(request.url);
  const lastEventId =
    request.headers.get('last-event-id') ?? url.searchParams.get('lastEventId');
  const once = url.searchParams.get('once') === '1';

  const catchup = runtime.sseBus.getCatchupEvents(actor, lastEventId);
  const encoder = new TextEncoder();

  let unsubscribe: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (catchup.gapDetected && catchup.resyncDirective) {
        controller.enqueue(
          encoder.encode(formatSseResyncDirective(catchup.resyncDirective)),
        );
      }

      for (const frame of catchup.frames) {
        controller.enqueue(encoder.encode(formatSseFrame(frame)));
      }

      if (once) {
        controller.close();
        return;
      }

      unsubscribe = runtime.sseBus.subscribe(actor, (frame) => {
        try {
          controller.enqueue(encoder.encode(formatSseFrame(frame)));
        } catch {
          unsubscribe?.();
          unsubscribe = null;
        }
      });

      request.signal.addEventListener('abort', () => {
        unsubscribe?.();
        unsubscribe = null;
        try {
          controller.close();
        } catch {
          // Stream already closed
        }
      });
    },
    cancel() {
      unsubscribe?.();
      unsubscribe = null;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-OpcOrbit-Request-Id': requestId,
      'X-OpcOrbit-Projection-Scope': 'caller_authorized_only',
    },
  });
}
