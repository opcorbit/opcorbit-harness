import { expect, it, vi } from 'vitest';
import { HttpCockpitAdapter } from '../src/http-cockpit-adapter.ts';

const runId = 'run_fixture';
const frame = (type: string, data: object) =>
  'event: ' + type + '\r\ndata: ' + JSON.stringify({ type, runId, ...data }) + '\r\n\r\n';
const snapshot = frame('run_state', { state: 'running', accumulatedText: '前缀' });
const delta = frame('text_delta', { delta: '文' });
const make = (fetchImpl: typeof fetch) => new HttpCockpitAdapter({ baseUrl: '', sessionToken: 'fixture', fetchImpl });
const response = (body: BodyInit) => new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });

it.each(['completed', 'stopped', 'failed', 'stop_failed'])('E04 parses fragmented UTF8, replaces snapshots and ends at %s', async state => {
  const terminal = frame(state === 'stop_failed' ? 'run_failed' : 'run_' + state, { state });
  const bytes = new TextEncoder().encode(snapshot + delta + frame('reasoning_delta', { delta: 'private' }) +
    frame('usage', { usage: { inputTokens: 1, outputTokens: 2 } }) + snapshot + terminal);
  const cancel = vi.fn();
  const adapter = make(async (url, init) => {
    expect(url).toBe('/api/plane1/wb30/runs/run_fixture/events');
    const headers = new Headers(init?.headers);
    expect(headers.get('accept')).toBe('text/event-stream');
    expect(headers.get('x-opcorbit-session-token')).toBe('fixture');
    return response(new ReadableStream({ start(controller) {
      const cut = bytes.indexOf(0xe5) + 1;
      controller.enqueue(bytes.slice(0, cut));
      controller.enqueue(bytes.slice(cut, cut + 15));
      controller.enqueue(bytes.slice(cut + 15));
    }, cancel }));
  });
  const seen: string[] = [];
  expect(await adapter.watchWb30Run(runId, new AbortController().signal, text => seen.push(text))).toBe(state);
  expect(seen).toEqual(['前缀', '前缀文', '前缀']);
  expect(cancel).toHaveBeenCalledOnce();
  const replay = make(async () => response(terminal));
  expect(await replay.watchWb30Run(runId, new AbortController().signal, () => expect.fail())).toBe(state);
});

it.each([snapshot.replace(runId, 'wrong'), delta.replace('event: text_delta', 'event: run_state'),
  frame('text_delta', { delta: false }), frame('run_completed', { state: 'running' }), delta.slice(0, -2), ''])
  ('E04 rejects corrupt or incomplete frames %#', async body => {
    const a = make(async () => response(body));
    await expect(a.watchWb30Run(runId, new AbortController().signal, () => expect.fail())).rejects.toThrow();
  });

it.each([[401, {}, true], [403, { code: 'ACTOR_REVOKED' }, true], [409, { error: { code: 'ACCESS_LOST' } }, true],
  [403, { code: 'FORBIDDEN' }, false], [404, null, false]] as const)('E04 classifies HTTP %i %#', async (status, body, revoked) => {
  const a = make(async () => body ? Response.json(body, { status }) : new Response(null, { status }));
  const revoke = vi.spyOn(a, 'onSessionRevoked');
  await expect(a.watchWb30Run(runId, new AbortController().signal, () => expect.fail())).rejects.toThrow();
  expect(revoke).toHaveBeenCalledTimes(Number(revoked));
});

it('E04 aborts a stalled reader even with a signal-oblivious transport', async () => {
  const ctrl = new AbortController(), cancel = vi.fn();
  const adapter = make(async () => response(new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode(delta));
  }, cancel })));
  await expect(adapter.watchWb30Run(runId, ctrl.signal, () => ctrl.abort())).rejects.toThrow();
  expect(cancel).toHaveBeenCalledOnce();
});

for (const turn of [false, true]) {
  it.each([429, 503, 422, 403, 409, 0])('E05 preserves actual HTTP %i and nested details, turn=' + turn, async status => {
    const details = { upstreamCode: status === 429 ? 'ERR_QUOTA_BLOCKED' : 'ERR_CIRCUIT_BREAKER_OPEN' };
    const adapter = make(async () => {
      if (!status) throw Error('offline');
      return Response.json({ status: 422, ok: false, code: 'FORBIDDEN', message: 'fallback',
        ...(status !== 422 && { error: { httpStatus: 422, code: 'CAPABILITY_UNSUPPORTED', message: 'nested', details } }) }, { status });
    });
    const result = await (turn ? adapter.wb30.createTurn('conv', {} as never) : adapter.wb30.createConversation({} as never));
    expect(result).toMatchObject({ ok: false, status, error: { httpStatus: status },
      code: !status ? 'NETWORK_ERROR' : status === 422 ? 'FORBIDDEN' : 'CAPABILITY_UNSUPPORTED' });
    if (status && !result.ok) expect(result.message).toBe(status === 422 ? 'fallback' : 'nested');
    if (status && status !== 422 && !result.ok) expect(result.error.details).toEqual(details);
  });
}

it('E04 accepts the session header alone at a live loopback run, never Bearer/query-only', async () => {
  const { Plane1RuntimeServer } = await import('../src/server.ts');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dataDir = mkdtempSync(join(tmpdir(), 'wb30-auth-'));
  const binaryPath = join(dataDir, 'peer.cjs');
  writeFileSync(binaryPath, `#!/usr/bin/env node
console.log(JSON.stringify({type:'system',subtype:'init',model:'grok-4.7'}));
console.log(JSON.stringify({type:'text_delta',delta:'fixture'}));
console.log(JSON.stringify({type:'result',result:'fixture',model:'grok-4.7',usage:{input_tokens:1,output_tokens:1}}));
`, { mode: 0o700 });
  const server = new Plane1RuntimeServer({ port: 0, dataDir, serveHostApp: false, enableWb30: true, wb30EnableLiveByos: true,
    byosDrivers: { grok: { binaryPath }, agy: { binaryPath }, codex: { binaryPath } },
    quotaCollectors: [{ sourceCli: 'grok', async collect() {
      const collectedAt = new Date().toISOString(), sourceCli = 'grok' as const;
      return { sourceCli, collectedAt, status: 'ok', degradedReason: null, latencyMs: 1, buckets: [{
        bucketId: 'grok-5h', sourceCli, providerFamily: 'grok', window: '5h', usedPercent: 0, remainingPercent: 100,
        collectedAt, windowDurationMs: 18000000, resetAt: new Date(Date.now() + 18000000).toISOString(),
      }] };
    } }],
  });
  try {
    const { url } = await server.start();
    const adapter = new HttpCockpitAdapter({ baseUrl: url, sessionToken: server.sessionToken });
    const api = adapter.wb30, botId = 'bot_cos', space = { kind: 'personal' } as const;
    const base = { botId, space, expectedPolicyEpoch: 1 };
    const binding = await api.patchBotModel(botId, { ...base, operationId: crypto.randomUUID(),
      expectedRevision: 'modelrev-1', expectedModelRevision: 'modelrev-1', defaultModelId: 'grok-4.7',
      connectionId: 'conn-byos-grok', billingOwner: 'owner_personal', budgetCents: 10, currency: 'CNY', unavailablePolicyId: 'ask' });
    if (!binding.ok) throw Error(binding.code);
    const created = await api.createConversation({ ...base, expectedRevision: null, operationId: crypto.randomUUID(),
      modelRevision: binding.data.modelRevision, draftId: crypto.randomUUID(),
      firstMessage: { text: 'fixture', attachmentIds: [], quoteRefs: [] } });
    if (!created.ok) throw Error(created.code);
    const { runId } = created.data;
    const path = url + '/api/plane1/wb30/runs/' + runId + '/events';
    const requests = [fetch(path), fetch(path + '?token=fixture'), fetch(path, { headers: { Authorization: 'Bearer fixture' } })];
    for (const response of await Promise.all(requests)) {
      await response.body?.cancel();
      expect(response.status).toBe(401);
    }
    expect(await adapter.watchWb30Run(runId, AbortSignal.timeout(5000), () => {})).toBe('completed');
  } finally {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it('R1 MIME accepts mixed case streams and JSON revocation responses', async () => {
  const adapter = make(async () => new Response(frame('run_completed', { state: 'completed' }),
    { headers: { 'Content-Type': 'Text/Event-Stream; charset=utf-8' } }));
  expect(await adapter.watchWb30Run(runId, new AbortController().signal, vi.fn())).toBe('completed');
  const denied = make(async () => Response.json({ error: { code: 'ACCESS_LOST' } },
    { status: 409, headers: { 'Content-Type': 'Application/JSON; charset=UTF-8' } }));
  const revoke = vi.spyOn(denied, 'onSessionRevoked');
  await expect(denied.watchWb30Run(runId, new AbortController().signal, vi.fn())).rejects.toThrow();
  expect(revoke).toHaveBeenCalledOnce();
});
