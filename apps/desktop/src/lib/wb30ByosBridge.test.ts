import { expect, it, vi } from 'vitest';
import { HttpCockpitAdapter } from '@opcorbit/plane1-cockpit-runtime/adapter';
import { createDesktopIpcFetchImpl, type DesktopIpcChannelLike, type DesktopSseChannelEvent } from './tauriBridge';

function bridge() {
  const channel: DesktopIpcChannelLike<DesktopSseChannelEvent> = { onmessage: null };
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    if (command === 'desktop_api_sse_open') {
      expect(args?.on_event).toBe(channel);
      return { stream_id: 'sse_fixture', status: 200, headers: { 'content-type': 'text/event-stream' } };
    }
    if (command === 'desktop_api_sse_close') return { closed: true };
    if (command !== 'desktop_api_fetch') throw Error('unexpected command');
    await new Promise(resolve => setTimeout(resolve, 5000));
    throw Error('simulated IPC deadline');
  });
  const fetchImpl = createDesktopIpcFetchImpl({
    invokeImpl: invoke as unknown as <T>(command: string, args?: Record<string, unknown>) => Promise<T>,
    createChannelImpl: () => channel, defaultTimeoutMs: 5000, wakeGraceMs: 21000,
  });
  const adapter = new HttpCockpitAdapter({ fetchImpl, baseUrl: '', sessionToken: '' });
  const push = (type: string, data: object) => {
    const frame = 'event: ' + type + '\ndata: ' + JSON.stringify({ type, runId: 'run_live', ...data }) + '\n\n';
    channel.onmessage?.({ kind: 'chunk', stream_id: 'sse_fixture', data_base64: Buffer.from(frame).toString('base64') });
  };
  return { adapter, invoke, push };
}

it.each(['abort', 'terminal'])('E10 streams before end and closes exactly once via %s', async mode => {
  const { adapter, invoke, push } = bridge();
  const controller = new AbortController(), seen: string[] = [];
  const watching = adapter.watchWb30Run('run_live', controller.signal, text => seen.push(text));
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  expect(invoke).toHaveBeenCalledWith('desktop_api_sse_open', expect.objectContaining({
    request: expect.objectContaining({ method: 'GET', path: '/api/plane1/wb30/runs/run_live/events',
      headers: expect.objectContaining({ accept: 'text/event-stream' }) }),
  }));
  expect(JSON.stringify(invoke.mock.calls)).not.toMatch(/session-token|authorization/i);
  push('run_state', { state: 'running', accumulatedText: '正在' });
  await vi.waitFor(() => expect(seen).toEqual(['正在']));
  push('text_delta', { delta: '核实' });
  await vi.waitFor(() => expect(seen).toEqual(['正在', '正在核实']));
  if (mode === 'abort') {
    controller.abort();
    await expect(watching).rejects.toThrow();
  } else {
    push('run_completed', { state: 'completed' });
    expect(await watching).toBe('completed');
    controller.abort();
  }
  expect(invoke.mock.calls.slice(1)).toEqual([['desktop_api_sse_close', { stream_id: 'sse_fixture' }]]);
});

it.each([false, true])('E10 JSON writes retain the 5s native deadline with 21s JS grace, turn=%s', async turn => {
  vi.useFakeTimers();
  try {
    const { adapter, invoke } = bridge();
    const pending = turn ? adapter.wb30.createTurn('conv_a', {} as never) : adapter.wb30.createConversation({} as never);
    await vi.advanceTimersByTimeAsync(0);
    const [command, args] = invoke.mock.calls[0]!;
    expect(command).toBe('desktop_api_fetch');
    const request = args?.request as { timeout_ms: number };
    expect(request).toMatchObject({ method: 'POST', path: '/api/plane1/ip01/wb30/conversations' + (turn ? '/conv_a/turns' : '') });
    expect(JSON.stringify(request)).not.toMatch(/session-token|authorization/i);
    expect(request.timeout_ms).toBeGreaterThan(0);
    expect(request.timeout_ms).toBeLessThanOrEqual(5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toMatchObject({ ok: false, status: 0, code: 'NETWORK_ERROR' });
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
