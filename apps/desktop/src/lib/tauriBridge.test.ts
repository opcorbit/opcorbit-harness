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
});
