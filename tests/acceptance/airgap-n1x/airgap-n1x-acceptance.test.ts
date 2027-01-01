import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createSharedEpochRevocationChecker,
  RevocationAbortError,
} from '@/ai/provider-api/ticket-egress';
import { buildFormalN1xExecutionPolicy, validatePrivateEndpoint } from '@/ai/vllm/offline-guard';
import {
  executeN1xVllmRawCall,
  executeN1xVllmToolRoundTrip,
  VllmDisconnectedError,
  VllmNonPrivateEndpointError,
} from '@/ai/vllm/vllm-client';
import { LocalOfflineCloudBridge } from '@/cloud-protocol';
import {
  issuerPublicKey, local, NONCE, NOW, redactedPush, registration, session, signedProof, signedRevoke,
} from '../../unit/cloud-protocol/cloud-protocol-fixtures';
import { installLoopbackProbe } from './loopback-probe';

const guard = { strictOfflineOnly: true, allowedPrivateHosts: ['127.0.0.1'] };
const model = 'n1x-fixture-model';
const privateText = 'synthetic inference request for offline validation';
const auditQuery = 'synthetic-audit-query';
const toolName = 'inspect_fixture';
const toolCallId = 'call_n1x_fixture';
const tools = [{
  type: 'function' as const,
  function: {
    name: toolName,
    parameters: { type: 'object', properties: { fixtureId: { type: 'string' } }, required: ['fixtureId'] },
  },
}];
const rawToolResponse = JSON.stringify({
  choices: [{
    finish_reason: 'tool_calls',
    message: {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: toolCallId,
        type: 'function',
        function: { name: toolName, arguments: '{"fixtureId":"fixture-a"}' },
      }],
    },
  }],
});
const rawFinalResponse = JSON.stringify({
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'fixture verified' } }],
});

describe('T4 N1X process-level airgap acceptance', () => {
  it('blocks all tested public dial APIs before I/O, including raw sockets, TLS, custom lookup, and DNS', () => {
    const probe = installLoopbackProbe();
    const lookupAllSpy = vi.fn((
      _host: string,
      _options: dns.LookupAllOptions,
      callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
    ) => {
      callback(null, [{ address: '203.0.113.10', family: 4 }]);
    });
    const lookupOneSpy = vi.fn<net.LookupFunction>((_host, _options, callback) => {
      callback(null, '203.0.113.10', 4);
    });
    const lookupAllExternal = lookupAllSpy as unknown as net.LookupFunction;
    const lookupOneExternal: net.LookupFunction = lookupOneSpy;
    try {
      const external = 'http://n1x-public.example.invalid/v1/chat/completions';
      const externalHost = new URL(external).hostname;
      const attempts = [
        ['fetch', () => fetch(new Request(external))],
        ['http.request', () => http.request(new URL(external))],
        ['http.request', () => http.request('http://8.8.8.8/', { host: '127.0.0.1' })],
        ['http.request', () => http.request({ host: '127.0.0.1', port: 80, lookup: lookupOneExternal })],
        ['https.request', () => https.request({ hostname: externalHost })],
        ['http.get', () => http.get('http://localhost', { hostname: externalHost })],
        ['https.get', () => https.get(new URL(external.replace('http:', 'https:')))],
        ['Socket.connect', () => net.connect({ host: externalHost, port: 443 })],
        ['Socket.connect', () => net.connect({ port: 53, hostname: '8.8.8.8' } as unknown as net.NetConnectOpts)],
        [
          'Socket.connect',
          () => net.connect({ port: 53, hostname: '2001:4860:4860::8888' } as unknown as net.NetConnectOpts),
        ],
        ['Socket.connect', () => net.connect({ port: 443, host: 'localhost', lookup: lookupAllExternal })],
        ['Socket.connect', () => net.connect({ port: 443, host: 'localhost', lookup: lookupOneExternal })],
        ['Socket.connect', () => tls.connect({ port: 443, host: 'localhost', lookup: lookupOneExternal })],
        ['Socket.connect', () => net.createConnection(443, externalHost)],
        ['Socket.connect', () => new net.Socket().connect(443, externalHost)],
        ['dns.lookup', () => dns.lookup(externalHost, () => {})],
        ['dns.resolve4', () => dns.promises.resolve4(externalHost)],
        ['dns.resolve4', () => new dns.Resolver().resolve4(externalHost, () => {})],
        ['dns.resolve6', () => new dns.promises.Resolver().resolve6(externalHost)],
      ] as const;
      for (const [api, attempt] of attempts) {
        let created: { destroy?: () => void } | undefined;
        try {
          expect(() => {
            const result = attempt();
            if (result && typeof result === 'object' && 'destroy' in result) {
              created = result as { destroy?: () => void };
            }
          }).toThrow(`AIRGAP_BLOCKED: ${api}`);
        } finally {
          created?.destroy?.();
        }
      }
      expect(probe.blocked).toEqual(attempts.map(([api]) => api));
      expect(probe.observed).toEqual([]);
      expect(lookupAllSpy).not.toHaveBeenCalled();
      expect(lookupOneSpy).not.toHaveBeenCalled();
    } finally {
      probe.restore();
      probe.restore();
    }
  });

  it('checks the commercial hard-404, completes two real loopback HTTP turns and cuts off revoked egress', async () => {
    const probe = installLoopbackProbe();
    const received: Array<{ method: string | undefined; path: string | undefined; body: unknown }> = [];
    let disconnect = false;
    const app = http.createServer((request, response) => {
      if (disconnect) {
        request.socket.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        try {
          received.push({
            method: request.method,
            path: request.url,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(received.length === 1 ? rawToolResponse : rawFinalResponse);
        } catch {
          response.writeHead(400).end();
        }
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        app.once('error', reject);
        app.listen(0, '127.0.0.1', resolve);
      });
      const address = app.address();
      if (!address || typeof address === 'string') throw new Error('Expected loopback IP listener');
      const origin = `http://127.0.0.1:${address.port}`;
      const path = '/v1/chat/completions';
      const endpointUrl = `${origin}${path}?trace=${auditQuery}`;
      expect(validatePrivateEndpoint(endpointUrl, guard)).toMatchObject({
        normalizedHost: '127.0.0.1', classification: 'loopback_ipv4', isStrictOfflineEligible: true,
      });
      expect(buildFormalN1xExecutionPolicy()).toMatchObject({
        executionMode: 'n1x_vllm', retryInterceptionSupported: true, rawProviderCaptureRequired: true,
        silentFallbackForbidden: true, externalCustomerDeliveryBlocked: false,
      });

      vi.stubEnv('OPCORBIT_BUILD_PROFILE', 'commercial');
      vi.stubEnv('OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT', '1');
      vi.stubEnv('PLANE1_RUNTIME_URL', origin);
      const route = await import('../../../app/api/plane1/[...path]/route.plane1');
      const nextRequest = new NextRequest(`${origin}/api/plane1/probe`, {
        headers: { host: new URL(origin).host },
      });
      const commercialResponse = await route.GET(nextRequest, { params: Promise.resolve({ path: ['probe'] }) });
      expect(commercialResponse.status).toBe(404);
      await expect(commercialResponse.json()).resolves.toMatchObject({ code: 'PLANE1_DISABLED_IN_COMMERCIAL_BUILD' });
      expect(probe.observed).toEqual([]);
      expect(received).toEqual([]);

      const bridge = new LocalOfflineCloudBridge({ trustedIssuerPublicKey: issuerPublicKey });
      expect(bridge.getStatus()).toMatchObject({ mode: 'local_offline', networkEnabled: false });
      expect(bridge.registerDeviceTrust(registration).ok).toBe(true);
      expect(bridge.validateSession(session, { nowMs: NOW, boundRegistration: registration }).ok).toBe(true);
      expect(bridge.prepareRedactedPush(redactedPush)).toMatchObject({ ok: true, data: redactedPush });
      expect(bridge.prepareRedactedPush({ ...redactedPush, body: privateText })).toMatchObject({
        ok: false, code: 'PUSH_ALLOWLIST_VIOLATION',
      });
      expect(probe.observed).toEqual([]);

      const epochMemory = new SharedArrayBuffer(16);
      const epochView = new Int32Array(epochMemory, 0, 1);
      const heartbeatView = new BigInt64Array(epochMemory, 8, 1);
      Atomics.store(epochView, 0, local.controlEpoch);
      Atomics.store(heartbeatView, 0, BigInt(NOW));
      const checkRevocationSync = createSharedEpochRevocationChecker({
        epochView, epochSlot: 0, expectedControlEpoch: local.controlEpoch, heartbeatView, nowMs: () => NOW,
      });
      const common = { endpointUrl, model, serverToolParserName: 'hermes', offlineGuard: guard, timeoutMs: 3_000 };
      const executed: string[] = [];
      const roundTrip = await executeN1xVllmToolRoundTrip({
        ...common,
        tools,
        expectedToolName: toolName,
        systemPrompt: 'Verify the local fixture.',
        userPrompt: privateText,
        checkRevocationSync,
        executeToolLocally(toolCall) {
          expect(toolCall).toMatchObject({ toolName, callId: toolCallId, parsedArgs: { fixtureId: 'fixture-a' } });
          executed.push(toolCall.callId);
          return { verified: true };
        },
      });
      expect(executed).toEqual([toolCallId]);
      expect(roundTrip).toMatchObject({ executionMode: 'n1x_vllm', fallbackAttempted: false, finalAssistantContent: 'fixture verified' });
      expect(roundTrip.turn1.rawBody).toBe(rawToolResponse);
      expect(roundTrip.turn2.rawBody).toBe(rawFinalResponse);
      expect(roundTrip.turn1.validated.rawCapture.capturePoint).toBe('n1x_vllm_raw_response');
      for (const turn of [roundTrip.turn1, roundTrip.turn2]) {
        expect(turn.offlineGuardAudit).toEqual({
          endpointOrigin: origin, normalizedHost: '127.0.0.1', classification: 'loopback_ipv4',
          strictOfflineOnly: true, isStrictOfflineEligible: true, intranetReachableAloneProvesOffline: false,
          cloudFallbackForbidden: true, fallbackAttempted: false, failureCode: null,
        });
        expect(JSON.stringify(turn.offlineGuardAudit)).not.toContain(privateText);
        expect(JSON.stringify(turn.offlineGuardAudit)).not.toContain(auditQuery);
      }
      expect(received).toEqual([
        expect.objectContaining({
          method: 'POST', path: `${path}?trace=${auditQuery}`,
          body: expect.objectContaining({ model, stream: false, messages: [
            { role: 'system', content: 'Verify the local fixture.' }, { role: 'user', content: privateText },
          ] }),
        }),
        expect.objectContaining({
          method: 'POST', path: `${path}?trace=${auditQuery}`,
          body: expect.objectContaining({ model, messages: expect.arrayContaining([
            expect.objectContaining({ role: 'assistant', tool_calls: [expect.objectContaining({ id: toolCallId })] }),
            { role: 'tool', tool_call_id: toolCallId, content: '{"verified":true}' },
          ]) }),
        }),
      ]);
      expect(probe.observed.filter(api => api === 'fetch')).toEqual(['fetch', 'fetch']);
      expect(probe.observed).toContain('Socket.connect');

      const revoked = bridge.handleRevokeBroadcast(signedRevoke(), local);
      expect(revoked).toMatchObject({
        ok: true, data: { action: 'revoke_and_clear_screen', clearClientCache: true, nextControlEpoch: 7 },
      });
      if (!revoked.ok) throw new Error('Expected a valid offline revocation');
      expect(bridge.verifyOfflineReconnect(signedProof(), local, { expectedNonce: NONCE, nowMs: NOW })).toMatchObject({
        ok: true, data: { action: 'invalidate_and_resync', clearClientCache: true },
      });

      // Carry the validated offline decision into the caller-owned shared control watermark.
      Atomics.store(epochView, 0, revoked.data.nextControlEpoch);
      const rawCall = { ...common, requestBody: { messages: [] }, checkRevocationSync };
      const networkEventsBeforeRevoke = probe.observed.length;
      await expect(executeN1xVllmRawCall(rawCall)).rejects.toBeInstanceOf(RevocationAbortError);
      expect(probe.observed).toHaveLength(networkEventsBeforeRevoke);
      expect(received).toHaveLength(2);

      disconnect = true;
      const freshChecker = createSharedEpochRevocationChecker({
        epochView, epochSlot: 0, expectedControlEpoch: revoked.data.nextControlEpoch,
        heartbeatView, nowMs: () => NOW,
      });
      const disconnectedCall = executeN1xVllmRawCall({ ...rawCall, checkRevocationSync: freshChecker });
      await expect(disconnectedCall).rejects.toBeInstanceOf(VllmDisconnectedError);
      await expect(disconnectedCall).rejects.toMatchObject({
        code: 'PRIVATE_ENDPOINT_UNREACHABLE_NO_CLOUD_FALLBACK',
        reason: 'disconnect', cloudFallbackForbidden: true, fallbackAttempted: false,
      });
      expect(probe.observed.filter(api => api === 'fetch')).toEqual(['fetch', 'fetch', 'fetch']);
    } finally {
      const closed = app.listening ? new Promise<void>(resolve => app.close(() => resolve())) : Promise.resolve();
      app.closeAllConnections();
      try {
        await closed;
      } finally {
        vi.unstubAllEnvs();
        probe.restore();
        expect(probe.blocked).toEqual([]);
      }
    }
  });

  it('rejects public, non-allowlisted, and missing endpoints before any DNS, network or C01 call', async () => {
    const probe = installLoopbackProbe();
    const checkRevocationSync = vi.fn(() => ({ revoked: false }));
    const candidates = [
      'https://n1x-public.example.invalid/v1/chat/completions',
      'http://203.0.113.10/v1/chat/completions',
      'http://192.168.99.21/v1/chat/completions',
      'http://n1x-fixture.lan/v1/chat/completions',
      'http://127.0.0.2/v1/chat/completions',
      '',
    ];
    try {
      for (const endpointUrl of candidates) {
        expect(() => validatePrivateEndpoint(endpointUrl, guard)).toThrow(VllmNonPrivateEndpointError);
        const refused = executeN1xVllmRawCall({
          endpointUrl, model, serverToolParserName: 'hermes', offlineGuard: guard,
          requestBody: { messages: [] }, checkRevocationSync,
        });
        await expect(refused).rejects.toBeInstanceOf(VllmNonPrivateEndpointError);
        await expect(refused).rejects.toMatchObject({
          code: 'N1X_VLLM_NON_PRIVATE_ENDPOINT', cloudFallbackForbidden: true,
        });
      }
      expect(checkRevocationSync).not.toHaveBeenCalled();
    } finally {
      probe.restore();
      expect(probe.observed).toEqual([]);
    }
  });
});
