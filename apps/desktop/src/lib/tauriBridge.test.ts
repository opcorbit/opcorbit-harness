import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  F04_DEFAULT_FILENAME,
  INTERNAL_SELF_USE_NOTICE,
  SCOPED_SEARCH_CORPUS,
  SYNTHETIC_TENANT,
  buildF04ApprovedV2Content,
} from '../data/syntheticFixtures';
import {
  CONVERGED_DESKTOP_CSP,
  clearPreviewArtifactVaultForTest,
  computeSha256Hex,
  createDesktopIpcFetchImpl,
  dropPreviewArtifactBindingForTest,
  reopenAndVerifyArtifact,
  saveVerifiedArtifact,
  tamperPreviewArtifactBytesForTest,
  validateBackendUrl,
  type DesktopIpcChannelLike,
  type DesktopSseChannelEvent,
} from './tauriBridge';

describe('OpcOrbit Desktop F04/F05 bridge & governance guards', () => {
  beforeEach(() => {
    clearPreviewArtifactVaultForTest();
  });

  it('enforces exact verbatim 54-char INTERNAL_SELF_USE_NOTICE', () => {
    expect(INTERNAL_SELF_USE_NOTICE).toBe(
      '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）',
    );
  });

  it('allows only loopback HTTP backend URLs aligned with converged loopback-only CSP (F05 / P2-03)', () => {
    expect(validateBackendUrl('http://127.0.0.1:3000').ok).toBe(true);
    expect(validateBackendUrl('http://127.0.0.1:3195/').ok).toBe(true);
    expect(validateBackendUrl('http://localhost:3000/').ok).toBe(true);
    expect(validateBackendUrl('https://harness.lan.internal:3000').ok).toBe(false);
    expect(validateBackendUrl('http://harness.lan.internal:3000').ok).toBe(false);
    expect(validateBackendUrl('https://198.51.100.10:3000').ok).toBe(false);
    expect(validateBackendUrl('http://198.51.100.10:3000').ok).toBe(false);
    expect(validateBackendUrl('https://evil.example.com').ok).toBe(false);
    expect(validateBackendUrl('javascript:alert(1)').ok).toBe(false);
  });

  it('persists immutable binding metadata, rejects same-bytes stale epoch, rejects 1-byte tamper, missing binding, and path traversal', async () => {
    const content = buildF04ApprovedV2Content('中文复核测试意见');
    const digest = await computeSha256Hex(content);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);

    const saved = await saveVerifiedArtifact({
      filename: F04_DEFAULT_FILENAME,
      content,
      expectedSha256: digest,
      artifactId: 'art_alpha_visible_001',
      releaseId: 'rel_alpha_visible_001',
      originalReleaseEpoch: 2,
      serverReleaseReceiptId: 'rcpt_bridge_test_001',
      boundOrigin: 'http://127.0.0.1:3000',
    });
    expect(saved.sha256).toBe(digest);
    expect(saved.artifact_id).toBe('art_alpha_visible_001');
    expect(saved.original_release_epoch).toBe(2);

    // Valid reopen at matching epoch passes local persisted-binding check.
    const reopened = await reopenAndVerifyArtifact({
      filename: F04_DEFAULT_FILENAME,
      currentReleaseEpoch: 2,
      expectedArtifactId: 'art_alpha_visible_001',
    });
    expect(reopened.byte_exact_match).toBe(true);
    expect(reopened.original_release_epoch).toBe(2);
    expect(reopened.content).toBe(content);

    // Same bytes on disk, but currentReleaseEpoch advanced to 3 (C01 revoked) -> 100% REJECTED!
    await expect(
      reopenAndVerifyArtifact({
        filename: F04_DEFAULT_FILENAME,
        currentReleaseEpoch: 3,
        expectedArtifactId: 'art_alpha_visible_001',
      }),
    ).rejects.toMatchObject({ code: 'STALE_DRAFT_REJECTED' });

    // 1-byte tamper on disk (same length) -> 100% REJECTED with DIGEST_MISMATCH!
    const raw = new TextEncoder().encode(content);
    raw[0] = raw[0]! ^ 0x01;
    tamperPreviewArtifactBytesForTest(F04_DEFAULT_FILENAME, raw);
    await expect(
      reopenAndVerifyArtifact({
        filename: F04_DEFAULT_FILENAME,
        currentReleaseEpoch: 2,
      }),
    ).rejects.toMatchObject({ code: 'DIGEST_MISMATCH' });

    // Missing binding metadata -> 100% FAIL-CLOSED!
    dropPreviewArtifactBindingForTest(F04_DEFAULT_FILENAME);
    await expect(
      reopenAndVerifyArtifact({
        filename: F04_DEFAULT_FILENAME,
        currentReleaseEpoch: 2,
      }),
    ).rejects.toMatchObject({ code: 'BINDING_METADATA_MISSING' });

    // Path traversal -> 100% REJECTED!
    await expect(
      saveVerifiedArtifact({
        filename: '../etc/passwd',
        content,
        expectedSha256: digest,
        artifactId: 'art_alpha_visible_001',
        releaseId: 'rel_alpha_visible_001',
        originalReleaseEpoch: 2,
        serverReleaseReceiptId: 'rcpt_bridge_test_002',
      }),
    ).rejects.toMatchObject({ code: 'PATH_TRAVERSAL_REJECTED' });
  });

  it('excludes unauthorized project B records from scoped search (US-003)', () => {
    const authorizedHits = SCOPED_SEARCH_CORPUS.filter((item) =>
      SYNTHETIC_TENANT.authorizedProjectIds.includes(item.projectId as 'proj_synth_pilot_a'),
    );
    expect(authorizedHits.length).toBeGreaterThan(0);
    expect(authorizedHits.some((item) => item.projectId === 'proj_synth_pilot_b')).toBe(false);
  });

  it('enforces converged tight loopback-only CSP with blob screenshots, no broad https: exfiltration, no global wildcard, and no unsafe-eval/unsafe-inline (P1-11)', () => {
    expect(CONVERGED_DESKTOP_CSP).toContain("default-src 'self'");
    expect(CONVERGED_DESKTOP_CSP).toContain("script-src 'self'");
    expect(CONVERGED_DESKTOP_CSP).toContain("img-src 'self' blob:");
    expect(CONVERGED_DESKTOP_CSP).toContain("object-src 'none'");
    expect(CONVERGED_DESKTOP_CSP).not.toContain('unsafe-eval');
    expect(CONVERGED_DESKTOP_CSP).not.toContain('unsafe-inline');
    expect(CONVERGED_DESKTOP_CSP).toContain(
      "connect-src 'self' http://127.0.0.1:* http://localhost:*;",
    );
    expect(CONVERGED_DESKTOP_CSP).not.toContain('https:');
    // Strictly forbid any wildcard outside loopback connect-src port tokens
    for (const directive of CONVERGED_DESKTOP_CSP.split(';').map((d) => d.trim()).filter(Boolean)) {
      const [name, ...tokens] = directive.split(/\s+/);
      for (const token of tokens) {
        if (token.includes('*')) {
          expect(name).toBe('connect-src');
          expect(['http://127.0.0.1:*', 'http://localhost:*']).toContain(token);
        }
      }
    }
    // D0-5 ADR-4 guard: child-src 'none' and frame-src 'none' strictly intact in D0
    expect(CONVERGED_DESKTOP_CSP).toContain("child-src 'none'");
    expect(CONVERGED_DESKTOP_CSP).toContain("frame-src 'none'");
    expect(CONVERGED_DESKTOP_CSP).not.toContain('opcorbit-card:');
  });

  it('C3 zero-credential IPC fetchImpl strips client auth headers and preserves binary response.blob()', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xfe]);
    const pngBase64 = Buffer.from(pngBytes).toString('base64');

    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      expect(cmd).toBe('desktop_api_fetch');
      const req = args?.request as {
        method: string;
        path: string;
        headers: Record<string, string>;
      };
      expect(req.method).toBe('GET');
      expect(req.path).toBe('/api/plane1/browser-ops/sess1/screenshot?v=2');
      // C3 guarantee: zero plaintext credentials or handles ever cross IPC from JS
      expect(req.headers.authorization).toBeUndefined();
      expect(req.headers.cookie).toBeUndefined();
      expect(req.headers['x-opcorbit-session-token']).toBeUndefined();
      expect(req.headers.accept).toBe('image/png');
      return {
        status: 200,
        status_text: 'OK',
        headers: { 'content-type': 'image/png' },
        body_base64: pngBase64,
      };
    });

    const ipcFetch = createDesktopIpcFetchImpl({
      invokeImpl: invokeMock as unknown as <T>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>,
    });

    const response = await ipcFetch(
      'http://127.0.0.1:49152/api/plane1/browser-ops/sess1/screenshot?v=2',
      {
        method: 'GET',
        headers: {
          Accept: 'image/png',
          Authorization: 'Bearer FORGED_JS_TOKEN',
          Cookie: 'opcorbit_session=FORGED',
          'x-opcorbit-session-token': 'FORGED_TOK',
        },
      },
    );

    expect(response.status).toBe(200);
    const blob = await response.blob();
    expect(blob.type).toBe('image/png');
    const actualBytes = new Uint8Array(await blob.arrayBuffer());
    expect(Array.from(actualBytes)).toEqual(Array.from(pngBytes));

    // Rejects non-loopback external URLs and path traversal fail-closed before invoke
    await expect(ipcFetch('https://evil.example.com/api/plane1/health')).rejects.toMatchObject({
      code: 'INVALID_IPC_PATH',
    });
    await expect(ipcFetch('/api/plane1/../../etc/passwd')).rejects.toMatchObject({
      code: 'INVALID_IPC_PATH',
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('R2 P1-2 IPC fetchImpl streams POST SSE with JSON body via Channel into response.body.getReader() and triggers desktop_api_sse_close on AbortSignal', async () => {
    const channels: Array<DesktopIpcChannelLike<DesktopSseChannelEvent>> = [];
    const closedStreamIds: string[] = [];

    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'desktop_api_sse_open') {
        const req = args?.request as {
          method: string;
          path: string;
          headers: Record<string, string>;
          body?: string;
        };
        const ch = args?.on_event as DesktopIpcChannelLike<DesktopSseChannelEvent>;
        expect(req.method).toBe('POST');
        expect(req.path).toBe('/api/plane1/turns');
        expect(req.body).toBe(JSON.stringify({ botId: 'bot_cos', prompt: 'hello sse' }));
        expect(req.headers.authorization).toBeUndefined();
        expect(req.headers['x-opcorbit-session-token']).toBeUndefined();

        // Push initial chunk immediately to prove early buffering + streaming read
        queueMicrotask(() => {
          ch.onmessage?.({
            kind: 'chunk',
            stream_id: 'sse_post_turn_001',
            data_base64: Buffer.from('event: delta\ndata: {"token":"hi"}\n\n', 'utf8').toString(
              'base64',
            ),
          });
        });

        return {
          stream_id: 'sse_post_turn_001',
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        };
      }
      if (cmd === 'desktop_api_sse_close') {
        closedStreamIds.push(String(args?.stream_id));
        return {
          stream_id: String(args?.stream_id),
          closed: true,
          already_closed: false,
        };
      }
      throw new Error(`Unexpected IPC command: ${cmd}`);
    });

    const ipcFetch = createDesktopIpcFetchImpl({
      invokeImpl: invokeMock as unknown as <T>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>,
      createChannelImpl: () => {
        const ch: DesktopIpcChannelLike<DesktopSseChannelEvent> = { onmessage: null };
        channels.push(ch);
        return ch;
      },
    });

    const abortController = new AbortController();
    const res = await ipcFetch('/api/plane1/turns', {
      method: 'POST',
      headers: {
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        Authorization: 'Bearer MUST_BE_STRIPPED',
      },
      body: JSON.stringify({ botId: 'bot_cos', prompt: 'hello sse' }),
      signal: abortController.signal,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe('event: delta\ndata: {"token":"hi"}\n\n');

    // Push second chunk and verify streaming continuity
    channels[0]!.onmessage?.({
      kind: 'chunk',
      stream_id: 'sse_post_turn_001',
      data_base64: Buffer.from('event: delta\ndata: {"token":" world"}\n\n', 'utf8').toString(
        'base64',
      ),
    });
    const second = await reader.read();
    expect(second.done).toBe(false);
    expect(new TextDecoder().decode(second.value)).toBe(
      'event: delta\ndata: {"token":" world"}\n\n',
    );

    // AbortSignal MUST invoke desktop_api_sse_close with exact stream_id (once!)
    abortController.abort();
    await expect(reader.read()).rejects.toThrow(/aborted/i);
    expect(closedStreamIds).toEqual(['sse_post_turn_001']);
  });

  it('P1-02: SSE aborts immediately before open (same-tick) and while waiting for headers (triggers single close on pre-allocated stream_id)', async () => {
    const openCalls: Array<{ clientStreamId?: string }> = [];
    const closeCalls: string[] = [];
    const delayedOpenResolvers: Array<(v: unknown) => void> = [];

    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'desktop_api_sse_open') {
        const req = args?.request as { client_stream_id?: string };
        openCalls.push({ clientStreamId: req.client_stream_id });
        return new Promise((resolve) => {
          delayedOpenResolvers.push(resolve);
        });
      }
      if (cmd === 'desktop_api_sse_close') {
        closeCalls.push(String(args?.stream_id));
        return { stream_id: String(args?.stream_id), closed: true, already_closed: false };
      }
      throw new Error(`Unexpected command ${cmd}`);
    });

    const ipcFetch = createDesktopIpcFetchImpl({
      invokeImpl: invokeMock as unknown as <T>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>,
      createChannelImpl: () => ({ onmessage: null }),
    });

    // 1. Same-tick abort with Blob body (async serialization): 0 open IPC calls!
    const ctrl1 = new AbortController();
    const pendingSameTick = ipcFetch('/api/plane1/turns', {
      method: 'POST',
      headers: { Accept: 'text/event-stream' },
      body: new Blob([JSON.stringify({ prompt: 'abort before open' })]),
      signal: ctrl1.signal,
    });
    ctrl1.abort();
    await expect(pendingSameTick).rejects.toThrow(/aborted/i);
    expect(openCalls.length).toBe(0);

    // 2. Abort while awaiting open headers -> settles IMMEDIATELY with AbortError & triggers single close!
    const ctrl2 = new AbortController();
    const pendingHeaderWait = ipcFetch('/api/plane1/turns', {
      method: 'POST',
      headers: { Accept: 'text/event-stream' },
      body: JSON.stringify({ prompt: 'abort during headers' }),
      signal: ctrl2.signal,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(openCalls.length).toBe(1);
    const preAllocatedId = openCalls[0]!.clientStreamId!;
    expect(preAllocatedId).toMatch(/^sse_c_/);

    ctrl2.abort();
    await expect(pendingHeaderWait).rejects.toThrow(/aborted/i);
    expect(closeCalls).toEqual([preAllocatedId]);

    // P1-02: Late resolution of open with same stream_id STILL issues idempotent post-open close
    // so an open that raced past the pre-open close can NEVER leak a live stream!
    delayedOpenResolvers[0]?.({
      stream_id: preAllocatedId,
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(closeCalls).toEqual([preAllocatedId, preAllocatedId]);
  });

  it('R2-P1-10 + P1-03: early SSE 256 events pass, 257th & >2MiB immediately error reader.read() with 0 abort listeners, slow Blob respects abort/timeout, and in-flight REST abort invokes desktop_api_sse_close(req_c_*)', async () => {
    const closeCalls: string[] = [];
    const restCalls: Array<Record<string, unknown>> = [];

    // 1. R2-P1-10: 256 early events pass cleanly; 257th event AND >2 MiB immediately error reader.read() & attach 0 abort listeners!
    for (const scenario of ['pass_256', 'overflow_257', 'overflow_2mib'] as const) {
      let addedListeners = 0;
      let removedListeners = 0;
      const ctrl = new AbortController();
      const origAdd = ctrl.signal.addEventListener.bind(ctrl.signal);
      const origRemove = ctrl.signal.removeEventListener.bind(ctrl.signal);
      ctrl.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
        addedListeners += 1;
        return origAdd(...args);
      }) as typeof origAdd;
      ctrl.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
        removedListeners += 1;
        return origRemove(...args);
      }) as typeof origRemove;

      const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'desktop_api_sse_open') {
          const req = args?.request as { client_stream_id: string };
          const ch = args?.on_event as DesktopIpcChannelLike<DesktopSseChannelEvent>;
          if (scenario === 'pass_256') {
            for (let i = 0; i < 256; i += 1) {
              ch.onmessage?.({
                kind: 'chunk',
                stream_id: req.client_stream_id,
                data_base64: Buffer.from('a').toString('base64'),
              });
            }
            ch.onmessage?.({ kind: 'end', stream_id: req.client_stream_id, reason: 'eof' });
          } else if (scenario === 'overflow_257') {
            for (let i = 0; i < 257; i += 1) {
              ch.onmessage?.({
                kind: 'chunk',
                stream_id: req.client_stream_id,
                data_base64: Buffer.from('a').toString('base64'),
              });
            }
          } else {
            // Single 2.1 MiB chunk exceeds 2 MiB early buffer cap
            const big = Buffer.alloc(2 * 1024 * 1024 + 1024, 0x41).toString('base64');
            ch.onmessage?.({
              kind: 'chunk',
              stream_id: req.client_stream_id,
              data_base64: big,
            });
          }
          return {
            stream_id: req.client_stream_id,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          };
        }
        if (cmd === 'desktop_api_sse_close') {
          closeCalls.push(String(args?.stream_id));
          return { stream_id: String(args?.stream_id), closed: true, already_closed: false };
        }
        throw new Error(`Unexpected cmd ${cmd}`);
      });

      const ipcFetch = createDesktopIpcFetchImpl({
        invokeImpl: invokeMock as unknown as <T>(
          cmd: string,
          args?: Record<string, unknown>,
        ) => Promise<T>,
        createChannelImpl: () => ({ onmessage: null }),
      });

      const res = await ipcFetch('/api/plane1/ip01/status-events', {
        headers: { Accept: 'text/event-stream' },
        signal: ctrl.signal,
      });
      const reader = res.body!.getReader();
      if (scenario === 'pass_256') {
        let count = 0;
        while (true) {
          const item = await reader.read();
          if (item.done) break;
          count += item.value.byteLength;
        }
        expect(count).toBe(256);
      } else {
        await expect(reader.read()).rejects.toThrow(/SSE_EARLY_BUFFER_LIMIT_EXCEEDED/);
      }
      // Net live abort listeners on signal MUST be 0 (no listener leak)!
      expect(addedListeners - removedListeners).toBe(0);
    }

    // 2. P1-03: Slow Blob serialization aborts immediately with 0 IPC calls, AND in-flight REST abort
    //    invokes desktop_api_sse_close({ stream_id: 'req_c_...' }) to cancel single Rust socket!
    const restInvokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'desktop_api_fetch') {
        restCalls.push(args?.request as Record<string, unknown>);
        return new Promise(() => {});
      }
      if (cmd === 'desktop_api_sse_close') {
        closeCalls.push(String(args?.stream_id));
        return { stream_id: String(args?.stream_id), closed: true, already_closed: false };
      }
      throw new Error(`Unexpected cmd ${cmd}`);
    });
    const restIpcFetch = createDesktopIpcFetchImpl({
      invokeImpl: restInvokeMock as unknown as <T>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>,
      defaultTimeoutMs: 5_000,
    });

    const slowBlob = new Blob(['x']);
    slowBlob.arrayBuffer = () => new Promise<ArrayBuffer>(() => {});
    const blobAbort = new AbortController();
    const pendingBlob = restIpcFetch('/api/plane1/turns', {
      method: 'POST',
      body: slowBlob,
      signal: blobAbort.signal,
    });
    blobAbort.abort();
    await expect(pendingBlob).rejects.toThrow(/aborted/i);
    expect(restCalls.length).toBe(0);

    const restAbort = new AbortController();
    const pendingRest = restIpcFetch('/api/plane1/execution-mode', {
      method: 'POST',
      body: JSON.stringify({ executionMode: 'byok' }),
      signal: restAbort.signal,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(restCalls.length).toBe(1);
    const reqId = String(restCalls[0]?.client_request_id);
    expect(reqId).toMatch(/^req_c_/);
    restAbort.abort();
    await expect(pendingRest).rejects.toThrow(/aborted/i);
    expect(closeCalls).toContain(reqId);
  });

  it('R3-P2-07 + R3-P2-08: accepts exact 2,097,152-byte early SSE buffer, rejects 2,097,153 bytes, and invokes no-op on late Tauri Channel messages without TypeError', async () => {
    const closeCalls: string[] = [];

    // 1. R3-P2-07: Two 1,048,576-byte chunks (= exact 2 MiB = 2,097,152 bytes with Base64 `=` padding!) MUST PASS,
    //    while 2,097,153 bytes MUST reject with SSE_EARLY_BUFFER_LIMIT_EXCEEDED!
    const exactHalfMiB = Buffer.alloc(1_048_576, 0x42).toString('base64');
    // 1,048,576 % 3 === 1 -> Base64 ends with '==' (which naive ceil(len*3/4) overcounted by +2 bytes each!)
    expect(exactHalfMiB.endsWith('==')).toBe(true);

    for (const mode of ['exact_2mib', '2mib_plus_1'] as const) {
      const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'desktop_api_sse_open') {
          const req = args?.request as { client_stream_id: string };
          const ch = args?.on_event as DesktopIpcChannelLike<DesktopSseChannelEvent>;
          ch.onmessage?.({
            kind: 'chunk',
            stream_id: req.client_stream_id,
            data_base64: exactHalfMiB,
          });
          ch.onmessage?.({
            kind: 'chunk',
            stream_id: req.client_stream_id,
            data_base64: exactHalfMiB,
          });
          if (mode === '2mib_plus_1') {
            ch.onmessage?.({
              kind: 'chunk',
              stream_id: req.client_stream_id,
              data_base64: Buffer.from('X').toString('base64'),
            });
          } else {
            ch.onmessage?.({ kind: 'end', stream_id: req.client_stream_id, reason: 'eof' });
          }
          return {
            stream_id: req.client_stream_id,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          };
        }
        if (cmd === 'desktop_api_sse_close') {
          closeCalls.push(String(args?.stream_id));
          return { stream_id: String(args?.stream_id), closed: true, already_closed: false };
        }
        throw new Error(`Unexpected cmd ${cmd}`);
      });

      const ipcFetch = createDesktopIpcFetchImpl({
        invokeImpl: invokeMock as unknown as <T>(
          cmd: string,
          args?: Record<string, unknown>,
        ) => Promise<T>,
        createChannelImpl: () => ({ onmessage: null }),
      });

      const res = await ipcFetch('/api/plane1/ip01/status-events', {
        headers: { Accept: 'text/event-stream' },
      });
      const reader = res.body!.getReader();
      if (mode === 'exact_2mib') {
        let total = 0;
        while (true) {
          const item = await reader.read();
          if (item.done) break;
          total += item.value.byteLength;
        }
        expect(total).toBe(2_097_152);
      } else {
        await expect(reader.read()).rejects.toThrow(/SSE_EARLY_BUFFER_LIMIT_EXCEEDED/);
      }
    }

    // 2. R3-P2-08: Channel modeled after @tauri-apps/api (`onmessage.call(...)`) receives late events
    //    after 257-event overflow (258th event) AND after abort -> ZERO TypeError!
    const createdChannels: Array<DesktopIpcChannelLike<DesktopSseChannelEvent>> = [];
    const dispatchLikeTauriChannel = (
      ch: DesktopIpcChannelLike<DesktopSseChannelEvent>,
      ev: DesktopSseChannelEvent,
    ) => {
      // Mirrors @tauri-apps/api/core.js: directly calls `onmessage.call(null, ev)` without null check!
      (ch.onmessage as unknown as (e: DesktopSseChannelEvent) => void).call(null, ev);
    };

    const invokeLateMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'desktop_api_sse_open') {
        const req = args?.request as { client_stream_id: string; path: string };
        const ch = args?.on_event as DesktopIpcChannelLike<DesktopSseChannelEvent>;
        if (req.path === '/api/plane1/overflow-258') {
          for (let i = 0; i < 258; i += 1) {
            dispatchLikeTauriChannel(ch, {
              kind: 'chunk',
              stream_id: req.client_stream_id,
              data_base64: Buffer.from('z').toString('base64'),
            });
          }
        }
        return {
          stream_id: req.client_stream_id,
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        };
      }
      if (cmd === 'desktop_api_sse_close') {
        return { stream_id: String(args?.stream_id), closed: true, already_closed: false };
      }
      throw new Error(`Unexpected cmd ${cmd}`);
    });

    const ipcFetchLate = createDesktopIpcFetchImpl({
      invokeImpl: invokeLateMock as unknown as <T>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>,
      createChannelImpl: () => {
        const ch: DesktopIpcChannelLike<DesktopSseChannelEvent> = { onmessage: () => {} };
        createdChannels.push(ch);
        return ch;
      },
    });

    // Overflow at 257 -> 258th event calls cleaned-up no-op handler with 0 TypeError!
    const overflowRes = await ipcFetchLate('/api/plane1/overflow-258', {
      headers: { Accept: 'text/event-stream' },
    });
    expect(typeof createdChannels[0]?.onmessage).toBe('function');
    await expect(overflowRes.body!.getReader().read()).rejects.toThrow(
      /SSE_EARLY_BUFFER_LIMIT_EXCEEDED/,
    );

    // Abort active stream -> late event delivered afterwards triggers 0 TypeError!
    const abortCtrl = new AbortController();
    const liveRes = await ipcFetchLate('/api/plane1/live-abort', {
      headers: { Accept: 'text/event-stream' },
      signal: abortCtrl.signal,
    });
    const liveReader = liveRes.body!.getReader();
    abortCtrl.abort();
    await expect(liveReader.read()).rejects.toThrow(/aborted/i);
    expect(() =>
      dispatchLikeTauriChannel(createdChannels[1]!, {
        kind: 'chunk',
        stream_id: 'late',
        data_base64: Buffer.from('late').toString('base64'),
      }),
    ).not.toThrow();
  });

  it('P1-03 + P2-02 + P2-03: REST passes timeout_ms, aborts immediately, inherits Request body/signal, removes SSE abort listener on normal End, and handles 204/205/304 null bodies', async () => {
    const capturedRequests: Array<Record<string, unknown>> = [];
    const closeCalls: string[] = [];
    const channels: Array<DesktopIpcChannelLike<DesktopSseChannelEvent>> = [];
    let restMode: 'hang' | 'status_205' | 'echo' = 'hang';

    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'desktop_api_fetch') {
        const req = args?.request as Record<string, unknown>;
        capturedRequests.push(req);
        if (restMode === 'hang') {
          return new Promise(() => {});
        }
        if (restMode === 'status_205') {
          return { status: 205, status_text: 'Reset Content', headers: {}, body_base64: '' };
        }
        return {
          status: 200,
          status_text: 'OK',
          headers: { 'content-type': 'application/json' },
          body_base64: Buffer.from('{"ok":true}').toString('base64'),
        };
      }
      if (cmd === 'desktop_api_sse_open') {
        const req = args?.request as { path: string; client_stream_id: string };
        const ch = args?.on_event as DesktopIpcChannelLike<DesktopSseChannelEvent>;
        channels.push(ch);
        if (req.path === '/api/plane1/sse-204') {
          return { stream_id: req.client_stream_id, status: 204, headers: {} };
        }
        return {
          stream_id: req.client_stream_id,
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        };
      }
      if (cmd === 'desktop_api_sse_close') {
        closeCalls.push(String(args?.stream_id));
        return { stream_id: String(args?.stream_id), closed: true, already_closed: false };
      }
      throw new Error(`Unexpected command ${cmd}`);
    });

    const ipcFetch = createDesktopIpcFetchImpl({
      invokeImpl: invokeMock as unknown as <T>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>,
      createChannelImpl: () => ({ onmessage: null }),
      defaultTimeoutMs: 5_000,
    });

    // 1. P1-03: In-flight REST passes remaining timeout_ms (<= 5000) & client_request_id and aborts immediately
    const restAbort = new AbortController();
    const pendingRest = ipcFetch('/api/plane1/execution-mode', {
      method: 'POST',
      body: JSON.stringify({ executionMode: 'byok' }),
      signal: restAbort.signal,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(Number(capturedRequests[0]?.timeout_ms)).toBeGreaterThan(0);
    expect(Number(capturedRequests[0]?.timeout_ms)).toBeLessThanOrEqual(5_000);
    expect(String(capturedRequests[0]?.client_request_id)).toMatch(/^req_c_/);
    restAbort.abort();
    await expect(pendingRest).rejects.toThrow(/aborted/i);
    expect(closeCalls).toContain(String(capturedRequests[0]?.client_request_id));

    // 2. P2-02: REST HTTP 205 returns null-body Response without TypeError
    restMode = 'status_205';
    const res205 = await ipcFetch('/api/plane1/reset', { method: 'POST' });
    expect(res205.status).toBe(205);
    expect(res205.body).toBeNull();

    // 3. P2-03: `input instanceof Request` inherits method, headers, body, and signal
    restMode = 'echo';
    const reqCtrl = new AbortController();
    const requestObj = new Request('http://127.0.0.1:4310/api/plane1/turns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer STRIP_ME' },
      body: JSON.stringify({ fromRequest: true }),
      signal: reqCtrl.signal,
    });
    const reqRes = await ipcFetch(requestObj);
    expect(reqRes.status).toBe(200);
    const lastReq = capturedRequests[capturedRequests.length - 1]!;
    expect(lastReq.method).toBe('POST');
    expect(lastReq.path).toBe('/api/plane1/turns');
    expect(
      Buffer.from(String(lastReq.body_base64), 'base64').toString('utf8'),
    ).toBe(JSON.stringify({ fromRequest: true }));
    expect((lastReq.headers as Record<string, string>).authorization).toBeUndefined();

    // 4. P2-02: SSE HTTP 204 returns null-body Response and closes stream without throwing TypeError
    const closeCallsBefore204 = closeCalls.length;
    const sse204 = await ipcFetch('/api/plane1/sse-204', {
      headers: { Accept: 'text/event-stream' },
    });
    expect(sse204.status).toBe(204);
    expect(sse204.body).toBeNull();
    expect(closeCalls.length).toBe(closeCallsBefore204 + 1);

    // 5. P2-02: Normal SSE End removes abort listener so later signal.abort() triggers 0 extra closes!
    const endCtrl = new AbortController();
    const sseOk = await ipcFetch('/api/plane1/ip01/status-events', {
      headers: { Accept: 'text/event-stream' },
      signal: endCtrl.signal,
    });
    const reader = sseOk.body!.getReader();
    const liveCh = channels[channels.length - 1]!;
    liveCh.onmessage?.({ kind: 'end', stream_id: 'done', reason: 'eof' });
    const eof = await reader.read();
    expect(eof.done).toBe(true);
    const closeCountBeforeAbort = closeCalls.length;
    endCtrl.abort();
    await Promise.resolve();
    expect(closeCalls.length).toBe(closeCountBeforeAbort);
  });

  it('W4 PR-a (E-W4A-04 / P1-03): wakeGraceMs prevents 5s JS false-timeout during 6s cold wake while capping Rust timeout_ms <= 5000ms and preserving instant AbortSignal', async () => {
    vi.useFakeTimers();
    try {
      const capturedRestReqs: Array<Record<string, unknown>> = [];
      const capturedSseReqs: Array<Record<string, unknown>> = [];
      const closeCalls: string[] = [];

      const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'desktop_api_fetch') {
          const req = args?.request as Record<string, unknown>;
          capturedRestReqs.push(req);
          if (req.path === '/api/plane1/cold-wake-6s') {
            return new Promise((resolve) => {
              setTimeout(() => {
                resolve({
                  status: 200,
                  status_text: 'OK',
                  headers: { 'content-type': 'application/json' },
                  body_base64: Buffer.from('{"woken":true}').toString('base64'),
                });
              }, 6_000);
            });
          }
          return new Promise(() => {});
        }
        if (cmd === 'desktop_api_sse_open') {
          const req = args?.request as Record<string, unknown>;
          capturedSseReqs.push(req);
          return new Promise((resolve) => {
            setTimeout(() => {
              resolve({
                stream_id: String(req.client_stream_id),
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              });
            }, 6_000);
          });
        }
        if (cmd === 'desktop_api_sse_close') {
          closeCalls.push(String(args?.stream_id));
          return { stream_id: String(args?.stream_id), closed: true, already_closed: false };
        }
        throw new Error(`Unexpected command ${cmd}`);
      });

      const ipcFetch = createDesktopIpcFetchImpl({
        invokeImpl: invokeMock as unknown as <T>(
          cmd: string,
          args?: Record<string, unknown>,
        ) => Promise<T>,
        createChannelImpl: () => ({ onmessage: null }),
        defaultTimeoutMs: 5_000,
        wakeGraceMs: 15_000,
      });

      // 1. 6s cold wake REST request succeeds without JS 5s IPC_FETCH_TIMEOUT, while Rust request.timeout_ms <= 5000!
      const wakeRestPromise = ipcFetch('/api/plane1/cold-wake-6s', { method: 'GET' });
      await vi.advanceTimersByTimeAsync(5_500);
      expect(capturedRestReqs.length).toBe(1);
      expect(Number(capturedRestReqs[0]?.timeout_ms)).toBeGreaterThan(0);
      expect(Number(capturedRestReqs[0]?.timeout_ms)).toBeLessThanOrEqual(5_000);
      expect(closeCalls.length).toBe(0);

      await vi.advanceTimersByTimeAsync(600);
      const wakeRes = await wakeRestPromise;
      expect(wakeRes.status).toBe(200);
      expect(await wakeRes.json()).toEqual({ woken: true });

      // 2. 6s cold wake SSE open ALSO survives past 5s and succeeds at 6s!
      const wakeSsePromise = ipcFetch('/api/plane1/ip01/status-events', {
        headers: { Accept: 'text/event-stream' },
      });
      await vi.advanceTimersByTimeAsync(6_100);
      const wakeSseRes = await wakeSsePromise;
      expect(wakeSseRes.status).toBe(200);
      expect(Number(capturedSseReqs[0]?.timeout_ms)).toBeLessThanOrEqual(5_000);
      await wakeSseRes.body!.cancel();

      // 3. Explicit caller AbortSignal STILL aborts instantaneously (at t=50ms, NOT waiting 20s)!
      const abortCtrl = new AbortController();
      const abortPromise = ipcFetch('/api/plane1/hang-forever', {
        method: 'GET',
        signal: abortCtrl.signal,
      });
      const abortAssertion = expect(abortPromise).rejects.toThrow(/aborted/i);
      await vi.advanceTimersByTimeAsync(50);
      const reqId = String(capturedRestReqs[1]?.client_request_id);
      abortCtrl.abort();
      await abortAssertion;
      expect(closeCalls).toContain(reqId);

      // 4. Hang exceeding full 20,000ms (5000 + 15000) DOES timeout with IPC_FETCH_TIMEOUT & cancels on Rust!
      const hangPromise = ipcFetch('/api/plane1/hang-forever', { method: 'GET' });
      const hangAssertion = expect(hangPromise).rejects.toMatchObject({
        code: 'IPC_FETCH_TIMEOUT',
      });
      await vi.advanceTimersByTimeAsync(19_900);
      const hangReqId = String(capturedRestReqs[2]?.client_request_id);
      expect(closeCalls).not.toContain(hangReqId);
      await vi.advanceTimersByTimeAsync(200);
      await hangAssertion;
      expect(closeCalls).toContain(hangReqId);
    } finally {
      vi.useRealTimers();
    }
  });
});
