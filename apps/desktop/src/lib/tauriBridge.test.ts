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
  desktopRuntimeHygiene,
  desktopSpeechAction,
  listenDesktopSpeechEvents,
  desktopUpdaterAction,
  dropPreviewArtifactBindingForTest,
  normalizeSecurityError,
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

  it('W4 PR-a (G-PRA-P1-01 + Bugbot #5114470336): defers GET /api/plane1/health 8s TimeoutError probe across 10s cold wake up to 26s ceiling while preserving instant explicit AbortError and non-health behavior', async () => {
    vi.useFakeTimers();
    try {
      const capturedReqs: Array<Record<string, unknown>> = [];
      const closeCalls: string[] = [];

      const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'desktop_api_fetch') {
          const req = args?.request as Record<string, unknown>;
          capturedReqs.push(req);
          if (String(req.path).startsWith('/api/plane1/health')) {
            return new Promise((resolve) => {
              setTimeout(() => {
                resolve({
                  status: 200,
                  status_text: 'OK',
                  headers: { 'content-type': 'application/json' },
                  body_base64: Buffer.from('{"ok":true,"executionMode":"byos_internal_self_use"}').toString('base64'),
                });
              }, 10_000);
            });
          }
          return new Promise(() => {});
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
        wakeGraceMs: 21_000,
        deferHealthTimeoutSignalDuringWake: true,
      });

      // (a) GET /api/plane1/health?reconnect=1 with simulated 8s TimeoutError (matching AbortSignal.timeout(8000))
      //     survives past 8s and resolves 200 at 10s without cancelling Rust wake IPC!
      const timeoutCtrl = new AbortController();
      const timeoutTimer = setTimeout(() => {
        timeoutCtrl.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      }, 8_000);
      const userCtrl = new AbortController();
      const combinedProbeSignal = AbortSignal.any([userCtrl.signal, timeoutCtrl.signal]);

      const healthPromise = ipcFetch('/api/plane1/health?reconnect=1', {
        method: 'GET',
        signal: combinedProbeSignal,
      });

      await vi.advanceTimersByTimeAsync(8_500);
      expect(combinedProbeSignal.aborted).toBe(true);
      expect((combinedProbeSignal.reason as { name?: string })?.name).toBe('TimeoutError');
      expect(capturedReqs.length).toBe(1);
      expect(Number(capturedReqs[0]?.timeout_ms)).toBeGreaterThan(0);
      expect(Number(capturedReqs[0]?.timeout_ms)).toBeLessThanOrEqual(5_000);
      expect(closeCalls).toEqual([]);

      await vi.advanceTimersByTimeAsync(1_600);
      clearTimeout(timeoutTimer);
      const healthRes = await healthPromise;
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({
        ok: true,
        executionMode: 'byos_internal_self_use',
      });
      expect(closeCalls).toEqual([]);

      // (b) Explicit AbortController.abort() (AbortError) on the EXACT SAME GET /api/plane1/health
      //     still cancels instantaneously and calls desktop_api_sse_close!
      const explicitAbortCtrl = new AbortController();
      const abortedHealthPromise = ipcFetch('/api/plane1/health', {
        method: 'GET',
        signal: explicitAbortCtrl.signal,
      });
      const abortedHealthAssertion = expect(abortedHealthPromise).rejects.toThrow(/aborted/i);
      await vi.advanceTimersByTimeAsync(50);
      const abortedReqId = String(capturedReqs[1]?.client_request_id);
      explicitAbortCtrl.abort();
      await abortedHealthAssertion;
      expect(closeCalls).toContain(abortedReqId);

      // (c) Non-health request (/api/plane1/tasks) with TimeoutError STILL aborts immediately at 8s!
      const nonHealthTimeoutCtrl = new AbortController();
      setTimeout(() => {
        nonHealthTimeoutCtrl.abort(new DOMException('timeout', 'TimeoutError'));
      }, 8_000);
      const nonHealthPromise = ipcFetch('/api/plane1/tasks', {
        method: 'GET',
        signal: nonHealthTimeoutCtrl.signal,
      });
      const nonHealthAssertion = expect(nonHealthPromise).rejects.toThrow(/aborted/i);
      await vi.advanceTimersByTimeAsync(8_100);
      const nonHealthReqId = String(capturedReqs[2]?.client_request_id);
      await nonHealthAssertion;
      expect(closeCalls).toContain(nonHealthReqId);

      // (d) With deferHealthTimeoutSignalDuringWake: false (default), GET /api/plane1/health preserves original abort behavior!
      const defaultFetch = createDesktopIpcFetchImpl({
        invokeImpl: invokeMock as unknown as <T>(
          cmd: string,
          args?: Record<string, unknown>,
        ) => Promise<T>,
        createChannelImpl: () => ({ onmessage: null }),
        defaultTimeoutMs: 5_000,
        wakeGraceMs: 21_000,
        deferHealthTimeoutSignalDuringWake: false,
      });
      const defaultTimeoutCtrl = new AbortController();
      setTimeout(() => {
        defaultTimeoutCtrl.abort(new DOMException('timeout', 'TimeoutError'));
      }, 8_000);
      const defaultHealthPromise = defaultFetch('/api/plane1/health', {
        method: 'GET',
        signal: defaultTimeoutCtrl.signal,
      });
      const defaultHealthAssertion = expect(defaultHealthPromise).rejects.toThrow(/aborted/i);
      await vi.advanceTimersByTimeAsync(8_100);
      const defaultReqId = String(capturedReqs[3]?.client_request_id);
      await defaultHealthAssertion;
      expect(closeCalls).toContain(defaultReqId);

      // (e) Bounded 26,000ms (5000 + 21000) ceiling STILL rejects hanging health wake with IPC_FETCH_TIMEOUT!
      const hangInvokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'desktop_api_fetch') {
          capturedReqs.push(args?.request as Record<string, unknown>);
          return new Promise(() => {});
        }
        if (cmd === 'desktop_api_sse_close') {
          closeCalls.push(String(args?.stream_id));
          return { stream_id: String(args?.stream_id), closed: true, already_closed: false };
        }
        throw new Error(`Unexpected command ${cmd}`);
      });
      const hangHealthFetch = createDesktopIpcFetchImpl({
        invokeImpl: hangInvokeMock as unknown as <T>(
          cmd: string,
          args?: Record<string, unknown>,
        ) => Promise<T>,
        createChannelImpl: () => ({ onmessage: null }),
        defaultTimeoutMs: 5_000,
        wakeGraceMs: 21_000,
        deferHealthTimeoutSignalDuringWake: true,
      });
      const hangTimeoutCtrl = new AbortController();
      setTimeout(() => {
        hangTimeoutCtrl.abort(new DOMException('timeout', 'TimeoutError'));
      }, 8_000);
      const hangHealthPromise = hangHealthFetch('/api/plane1/health', {
        method: 'GET',
        signal: hangTimeoutCtrl.signal,
      });
      const hangHealthAssertion = expect(hangHealthPromise).rejects.toMatchObject({
        code: 'IPC_FETCH_TIMEOUT',
      });
      await vi.advanceTimersByTimeAsync(25_900);
      const hangHealthReqId = String(capturedReqs[4]?.client_request_id);
      expect(closeCalls).not.toContain(hangHealthReqId);
      await vi.advanceTimersByTimeAsync(200);
      await hangHealthAssertion;
      expect(closeCalls).toContain(hangHealthReqId);
    } finally {
      vi.useRealTimers();
    }

    // (f) Real-timer check against native WHATWG AbortSignal.timeout(...) + AbortSignal.any(...)!
    const realCloseCalls: string[] = [];
    const realInvokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'desktop_api_fetch') {
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              status: 200,
              status_text: 'OK',
              headers: { 'content-type': 'application/json' },
              body_base64: Buffer.from('{"ok":true}').toString('base64'),
            });
          }, 90);
        });
      }
      if (cmd === 'desktop_api_sse_close') {
        realCloseCalls.push(String(args?.stream_id));
        return { stream_id: String(args?.stream_id), closed: true, already_closed: false };
      }
      throw new Error(`Unexpected command ${cmd}`);
    });
    const realHealthFetch = createDesktopIpcFetchImpl({
      invokeImpl: realInvokeMock as unknown as <T>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>,
      createChannelImpl: () => ({ onmessage: null }),
      defaultTimeoutMs: 60,
      wakeGraceMs: 400,
      deferHealthTimeoutSignalDuringWake: true,
    });
    const realUserCtrl = new AbortController();
    const nativeProbeSignal = AbortSignal.any([
      realUserCtrl.signal,
      AbortSignal.timeout(30),
    ]);
    const realRes = await realHealthFetch('/api/plane1/health?reconnect=1', {
      method: 'GET',
      signal: nativeProbeSignal,
    });
    expect(nativeProbeSignal.aborted).toBe(true);
    expect((nativeProbeSignal.reason as { name?: string })?.name).toBe('TimeoutError');
    expect(realRes.status).toBe(200);
    expect(realCloseCalls).toEqual([]);
  });

  it('W4 PR-a (PR-A-S2-02): desktopRuntimeHygiene validates non-null refreshed_session_view via validateSanitizedSessionView', async () => {
    const previousWindow = (globalThis as Record<string, unknown>).window;
    let payload: Record<string, unknown> = {};
    (globalThis as Record<string, unknown>).window = {
      location: { origin: 'tauri://localhost' },
      __TAURI_INTERNALS__: {
        invoke: vi.fn(async (cmd: string) => {
          if (cmd === 'desktop_runtime_hygiene') {
            return payload;
          }
          throw new Error(`Unexpected command ${cmd}`);
        }),
      },
    };
    try {
      const baseSnap = {
        lifecycle_phase: 'running_managed',
        runtime_ownership: 'managed',
        accept_first_mouse_enabled: true,
        idle_timeout_secs: 1800,
        idle_elapsed_secs: 5,
        hibernation_count: 1,
        wake_count: 1,
        last_hibernated_at_ms: 1_700_000_000_000,
        last_woke_at_ms: 1_700_000_010_000,
        active_fetch_count: 0,
        active_sse_count: 0,
        in_flight_human_confirms: 0,
        host_pid: 4242,
        managed_runtime_pid: 4343,
        host_rss_bytes: 50_000_000,
        host_phys_footprint_bytes: 40_000_000,
        managed_rss_bytes: 30_000_000,
        managed_phys_footprint_bytes: 20_000_000,
        cache_scope: 'app_cache/opcorbit-cache',
        cache_bytes: 0,
        cache_files: 0,
        cache_max_bytes: 256 * 1024 * 1024,
        cache_ttl_secs: 604800,
        last_cleanup: null,
      };

      // Valid refreshed_session_view passes sanitization cleanly
      payload = {
        ...baseSnap,
        refreshed_session_view: {
          connected: true,
          runtime_connected: true,
          authenticated: true,
          locked: false,
          lock_reason: null,
          session_generation: 3,
          issuer_fingerprint: 'a'.repeat(64),
          principal_summary: 'owner@local',
          execution_mode: 'byos_internal_self_use',
          transport_mode: 'tauri_ipc_zero_credential',
          api_base_url: 'http://127.0.0.1:49999/',
          browser_target_url: 'http://127.0.0.1:49999/__local-browser-target?tag=desktop-live',
          runtime_pid: 4343,
          allowed_origins: ['tauri://localhost'],
          clean_exit_state: 'dirty',
          pending_revoke_locked: false,
        },
      };
      const validSnap = await desktopRuntimeHygiene({ action: 'inspect' });
      expect(validSnap.refreshed_session_view?.api_base_url).toBe('http://127.0.0.1:49999');

      // Leaked session_token inside refreshed_session_view MUST throw CREDENTIAL_LEAK_BLOCKED!
      payload = {
        ...baseSnap,
        refreshed_session_view: {
          ...(payload.refreshed_session_view as Record<string, unknown>),
          session_token: 'test-placeholder',
        },
      };
      await expect(desktopRuntimeHygiene({ action: 'inspect' })).rejects.toMatchObject({
        code: 'CREDENTIAL_LEAK_BLOCKED',
      });
    } finally {
      if (previousWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = previousWindow;
      }
    }
  });

  it('W4 PR-b (E-W4B-01 + E-W4B-08): desktopUpdaterAction enforces Fail-Closed default-off and blocks leaked secrets or local paths', async () => {
    const previousWindow = (globalThis as Record<string, unknown>).window;
    try {
      // 1. Browser preview fallback (no Tauri runtime) fails closed cleanly
      delete (globalThis as Record<string, unknown>).window;
      const previewStatus = await desktopUpdaterAction({ action: 'get_status' });
      expect(previewStatus.configured).toBe(false);
      expect(previewStatus.update_available).toBe(false);
      expect(previewStatus.reason_code).toBe('UPDATER_NOT_CONFIGURED');
      await expect(
        desktopUpdaterAction({
          action: 'confirm_install_and_relaunch',
          pending_token: 'upd_tok_preview',
        }),
      ).rejects.toMatchObject({ code: 'UPDATER_NOT_CONFIGURED' });

      // 2. Tauri runtime: valid sanitized snapshot passes; leaked secret key or local path throws!
      let payload: Record<string, unknown> = {
        configured: false,
        state: 'not_configured',
        current_version: '0.1.0',
        update_available: false,
        reason_code: 'UPDATER_NOT_CONFIGURED',
        message: '未配置发布公钥（Fail-Closed 默认关闭）',
        pending_update: null,
        checked_at_ms: null,
        cleaned_stale_staging_dirs: 0,
      };
      (globalThis as Record<string, unknown>).window = {
        __TAURI_INTERNALS__: {
          invoke: async (cmd: string) => {
            expect(cmd).toBe('desktop_updater_action');
            return payload;
          },
        },
      };

      const okSnap = await desktopUpdaterAction({ action: 'check' });
      expect(okSnap.reason_code).toBe('UPDATER_NOT_CONFIGURED');

      payload = {
        ...payload,
        session_token: 'leaked_secret_value',
      };
      await expect(desktopUpdaterAction({ action: 'get_status' })).rejects.toMatchObject({
        code: 'CREDENTIAL_LEAK_BLOCKED',
      });

      payload = {
        configured: false,
        state: 'not_configured',
        current_version: '0.1.0',
        update_available: false,
        reason_code: 'UPDATER_NOT_CONFIGURED',
        message: 'failed at /Users/local/Applications/OpcOrbit Desktop.app',
        pending_update: null,
        checked_at_ms: null,
        cleaned_stale_staging_dirs: 0,
      };
      await expect(desktopUpdaterAction({ action: 'get_status' })).rejects.toMatchObject({
        code: 'PATH_LEAK_BLOCKED',
      });

      // 3. Option A error mapping: maps UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP,
      //    UPDATE_WORKSPACE_PERMISSIONS_INVALID, UPDATE_SWAP_FAILED cleanly without echoing raw OS text,
      //    and drops obsolete two-step rollback codes.
      const volErr = normalizeSecurityError({
        code: 'UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP',
        message: 'raw os errno=45 /Volumes/FAT32/secret',
      });
      expect(volErr.code).toBe('UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP');
      expect(volErr.message).not.toContain('errno=45');
      expect(volErr.message).not.toContain('/Volumes/');

      const permErr = normalizeSecurityError({
        code: 'UPDATE_WORKSPACE_PERMISSIONS_INVALID',
        message: 'raw mode 0755 at /Users/alice/.opcorbit-desktop-updater-ws',
      });
      expect(permErr).toEqual({
        code: 'UPDATE_WORKSPACE_PERMISSIONS_INVALID',
        message: 'UPDATE_WORKSPACE_PERMISSIONS_INVALID',
      });

      const swapErr = normalizeSecurityError({
        code: 'UPDATE_SWAP_FAILED',
        message: 'raw errno=13 /Users/alice',
      });
      expect(swapErr).toEqual({
        code: 'UPDATE_SWAP_FAILED',
        message: 'UPDATE_SWAP_FAILED',
      });

      expect(
        normalizeSecurityError({ code: 'UPDATE_SWAP_ROLLED_BACK', message: 'obsolete' }).code,
      ).toBe('UNEXPECTED_RUNTIME_ERROR');
      expect(
        normalizeSecurityError({
          code: 'UPDATE_ROLLBACK_FAILED_BACKUP_PRESERVED',
          message: 'obsolete',
        }).code,
      ).toBe('UNEXPECTED_RUNTIME_ERROR');
    } finally {
      if (previousWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = previousWindow;
      }
    }
  });
});

it('E-W4C-02/07 main-only speech IPC bounds transcript data and exposes only static hints', async () => {
  let respond: (data: unknown) => void = () => { throw new Error('missing listener'); };
  const invoke = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'plugin:event|listen') {
      expect(args).toMatchObject({ event: 'opcorbit://speech-event', target: { kind: 'AnyLabel', label: 'main' } });
      return 7;
    }
    if (name === 'plugin:event|unlisten') return;
    expect(name).toBe('desktop_speech_action');
    const action = args.action as { action: string };
    if (action.action === 'start') return { state: 'listening', session_id: 42, secret: 'omit' };
    if (action.action === 'check_status') return { state: 'degraded', reason_code: 'SPEECH_PERMISSION_RESTRICTED' };
    throw { code: 'unknown/os/path', message: 'sensitive' };
  });
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {
      invoke,
      transformCallback(fn: typeof respond) { respond = fn; return 1; },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: vi.fn() },
  });
  try {
    const accept = vi.fn();
    const off = await listenDesktopSpeechEvents(accept);
    const start = { action: 'start', locale: 'zh-CN', user_initiated: true } as const;
    expect(await desktopSpeechAction(start)).toEqual({ state: 'listening', session_id: 42 });
    expect(invoke).toHaveBeenCalledWith('desktop_speech_action', { action: start }, undefined);
    expect(await desktopSpeechAction({ action: 'check_status' })).toEqual({
      state: 'degraded', hint: '系统限制了听写权限，可继续打字。',
    });
    expect(await desktopSpeechAction({ action: 'stop' })).toEqual({
      state: 'degraded', hint: '本机听写暂不可用，可继续打字。',
    });
    for (const payload of [null, {}, { session_id: -1, kind: 'final', text: 'bad' },
      { session_id: 42, kind: 'final', text: '語'.repeat(4097) }]) respond({ payload });
    expect(accept).not.toHaveBeenCalled();
    const final = { session_id: 42, kind: 'final', text: '🎙'.repeat(4096) };
    respond({ payload: { ...final, path: 'omit' } });
    expect(accept).toHaveBeenCalledWith(final);
    for (const [reason_code, hint] of [
      ['SPEECH_RECOGNITION_FAILED', '本机听写中断，请重试，可继续打字。'],
      ['ON_DEVICE_SPEECH_UNAVAILABLE', '当前语言暂不支持本机听写，可继续打字。'],
    ]) {
      respond({ payload: { session_id: 42, kind: 'discarded', reason_code, text: 'omit', error: 'private path' } });
      expect(accept).toHaveBeenLastCalledWith({ session_id: 42, kind: 'discarded', text: '', hint });
    }
    await off();
    expect(invoke).toHaveBeenCalledWith('plugin:event|unlisten', { event: 'opcorbit://speech-event', eventId: 7 }, undefined);
  } finally {
    vi.unstubAllGlobals();
  }
});
