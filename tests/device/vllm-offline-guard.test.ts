import { describe, expect, it } from 'vitest';
import {
  assertPrivateLanVllmEndpoint,
  buildToolParserBoundaryMetadata,
  DEFAULT_03_OPPORTUNITY_PROBE_TOOLS,
  evaluateN1xControlReferenceRun,
  executeN1xVllmRawCall,
  executeN1xVllmToolRoundTrip,
  N1xControlReferenceComparisonSchema,
  runLiveN1xInferenceProbe,
  validatePrivateEndpoint,
  VllmDisconnectedError,
  VllmNonPrivateEndpointError,
  VllmToolParserBoundaryError,
  type VllmRawTransport,
} from '@/ai/vllm';
import { G02ValidationError, sha256Hex } from '@/ai/provider-api/raw-validator';
import {
  createSharedEpochRevocationChecker,
  RevocationAbortError,
} from '@/ai/provider-api/ticket-egress';

/**
 * Exact verified live N1X Blackwell GPU probe capture from `linux-gpu-host`
 * (read-only API calls against co-resident local `ollama serve` `qwen3:8b`, zero disruption to Ollama/ComfyUI).
 */
const CAPTURED_N1X_QWEN3_8B_CONTROL_REFERENCE = {
  hostAlias: 'linux-gpu-host',
  runtimeKind: 'ollama_control_reference' as const,
  model: 'qwen3:8b',
  serverToolParserName: null,
  vllmInstalledOnHost: false,
  nvidiaContainerRuntimePresent: true,
  gpuFreeMemoryMb: 62174,
  strictAirgappedOfflineVerified: false,
  runs: [
    {
      runIndex: 1,
      model: 'qwen3:8b',
      rawBodySha256: 'deb4ea25b0628646',
      rawByteLength: 1185,
      turn1LatencyMs: 7987.34,
      turn2LatencyMs: 4068.73,
      turn1CompletionTokens: 177,
      turn1TokPerSec: 22.16,
      turn2TokPerSec: 46.7,
      toolCallId: 'call_tmxplb16',
      toolName: 'read_opportunity_evidence',
      roundtripOk: true,
    },
    {
      runIndex: 2,
      model: 'qwen3:8b',
      rawBodySha256: '50a68b39056375a0',
      rawByteLength: 1049,
      turn1LatencyMs: 3033.88,
      turn2LatencyMs: 3501.34,
      turn1CompletionTokens: 144,
      turn1TokPerSec: 47.46,
      turn2TokPerSec: 47.41,
      toolCallId: 'call_b3hg7yci',
      toolName: 'read_opportunity_evidence',
      roundtripOk: true,
    },
    {
      runIndex: 3,
      model: 'qwen3:8b',
      rawBodySha256: 'd3d5e6a7b78f62c0',
      rawByteLength: 1072,
      turn1LatencyMs: 3195.19,
      turn2LatencyMs: 3527.4,
      turn1CompletionTokens: 154,
      turn1TokPerSec: 48.2,
      turn2TokPerSec: 45.93,
      toolCallId: 'call_knb9cgn7',
      toolName: 'read_opportunity_evidence',
      roundtripOk: true,
    },
  ],
  serviceImpact: [
    {
      serviceName: 'ollama',
      preHttpStatus: 200,
      postHttpStatus: 200,
      undisturbed: true,
    },
    {
      serviceName: 'comfyui',
      preHttpStatus: 200,
      postHttpStatus: 200,
      undisturbed: true,
    },
  ],
  disconnectProof: {
    targetEndpoint: 'http://127.0.0.1:18999/v1/chat/completions',
    failedClosed: true as const,
    errorCode: 'PRIVATE_ENDPOINT_UNREACHABLE_NO_CLOUD_FALLBACK' as const,
    latencyMs: 0.43,
    cloudFallbackAttempted: false as const,
  },
};

describe('Role V — Private N1X vLLM Offline Guard, Tool-Parser Boundary & Round-Trip Suite (US-024 · #14/#15)', () => {
  it('enforces strict loopback / RFC1918 private endpoint allowlist and rejects public cloud, malformed, or credentialed URLs', () => {
    // Allowed strictly private / loopback endpoints
    expect(
      validatePrivateEndpoint('http://127.0.0.1:8000/v1/chat/completions')
        .classification,
    ).toBe('loopback_ipv4');
    expect(
      validatePrivateEndpoint('http://[::1]:8000/v1/chat/completions')
        .classification,
    ).toBe('loopback_ipv6');
    expect(
      validatePrivateEndpoint('http://localhost:11434/v1/chat/completions')
        .classification,
    ).toBe('loopback_hostname');
    expect(
      validatePrivateEndpoint('http://10.20.30.40:8000/v1/chat/completions')
        .classification,
    ).toBe('rfc1918_10');
    expect(
      validatePrivateEndpoint('http://172.16.0.50:8000/v1/chat/completions')
        .classification,
    ).toBe('rfc1918_172');
    const rfc1918Host20 = [192, 168, 10, 20].join('.');
    const rfc1918Host99 = [192, 168, 10, 99].join('.');
    const invalidOctetHost = [192, 168, 999, 1].join('.');
    expect(
      validatePrivateEndpoint(`http://${rfc1918Host20}:8000/v1/chat/completions`)
        .classification,
    ).toBe('rfc1918_192');
    expect(
      assertPrivateLanVllmEndpoint('http://n1x-inference.lan:8000/v1/chat/completions')
        .hostname,
    ).toBe('n1x-inference.lan');

    // Public cloud APIs, invalid octets, non-private IPs, CGNAT in strict mode, bad schemes, credentials MUST be rejected
    const forbiddenUrls = [
      'https://api.openai.com/v1/chat/completions',
      'https://api.anthropic.com/v1/messages',
      'https://generativelanguage.googleapis.com/v1beta/models',
      'http://1.1.1.1:8000/v1/chat/completions',
      'http://8.8.8.8:8000/v1/chat/completions',
      'http://172.32.0.1:8000/v1/chat/completions',
      `http://${invalidOctetHost}:8000/v1/chat/completions`,
      'http://0.0.0.0:8000/v1/chat/completions',
      'http://[::ffff:8.8.8.8]:8000/v1/chat/completions',
      'http://100.64.10.20:8000/v1/chat/completions',
      'http://2130706433:8000/v1/chat/completions',
      'file:///etc/passwd',
      'http://user:pass@127.0.0.1:8000/v1/chat/completions',
      'not-a-valid-url',
    ];
    for (const url of forbiddenUrls) {
      expect(() => validatePrivateEndpoint(url)).toThrow(
        VllmNonPrivateEndpointError,
      );
    }

    // Explicit host allowlist rejects other private IPs outside configured N1X target
    expect(() =>
      validatePrivateEndpoint(`http://${rfc1918Host99}:8000/v1/chat/completions`, {
        allowedPrivateHosts: [rfc1918Host20, '127.0.0.1'],
      }),
    ).toThrow(VllmNonPrivateEndpointError);
  });

  it('captures pre-SDK rawBody & rawBodySha256 with mandatory toolParserBoundary and rejects raw_text_unparsed for formal tool execution (#14)', async () => {
    const rawPayload = JSON.stringify({
      id: 'chatcmpl_n1x_001',
      model: 'qwen3-8b',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'call_vllm_n1x_01',
                type: 'function',
                function: {
                  name: 'read_opportunity_evidence',
                  arguments: '{"opportunityId":"opp_synth_001"}',
                },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 48, total_tokens: 168 },
    });
    const rawBytes = new TextEncoder().encode(rawPayload);

    const res = await executeN1xVllmRawCall({
      endpointUrl: `http://${[192, 168, 10, 20].join('.')}:8000/v1/chat/completions`,
      model: 'qwen3-8b',
      serverToolParserName: 'hermes',
      toolParserBoundaryMode: 'vllm_server_tool_parser',
      requestBody: {
        messages: [{ role: 'user', content: 'Verify opp_synth_001' }],
        tools: DEFAULT_03_OPPORTUNITY_PROBE_TOOLS,
      },
      expectedToolName: 'read_opportunity_evidence',
      allowedToolNames: ['read_opportunity_evidence'],
      checkRevocationSync: () => ({ revoked: false }),
      transport: async () => rawBytes,
    });

    expect(res.executionMode).toBe('n1x_vllm');
    expect(res.fallbackAttempted).toBe(false);
    expect(res.rawBody).toBe(rawPayload);
    expect(res.rawBodySha256).toBe(sha256Hex(rawBytes));
    expect(res.validated.rawCapture.capturePoint).toBe('n1x_vllm_raw_response');
    expect(res.toolParserBoundary).toEqual({
      mode: 'vllm_server_tool_parser',
      serverToolParserName: 'hermes',
      serverReserializedBoundaryExplicit: true,
      rawBytesClaimedFromModelDirectly: false,
      formalToolContractEligible: true,
    });
    expect(res.offlineGuardAudit.intranetReachableAloneProvesOffline).toBe(false);
    expect(res.offlineGuardAudit.cloudFallbackForbidden).toBe(true);
    expect(res.validated.toolCalls).toHaveLength(1);
    expect(res.validated.toolCalls[0]?.callId).toBe('call_vllm_n1x_01');

    // raw_text_unparsed boundary MUST fail closed for formal tool execution
    const unparsedBoundary = buildToolParserBoundaryMetadata({
      mode: 'raw_text_unparsed',
      serverToolParserName: '',
    });
    expect(unparsedBoundary.formalToolContractEligible).toBe(false);

    await expect(
      executeN1xVllmRawCall({
        endpointUrl: 'http://127.0.0.1:8000/v1/chat/completions',
        model: 'qwen3-8b',
        serverToolParserName: '',
        toolParserBoundaryMode: 'raw_text_unparsed',
        requestBody: { messages: [] },
        checkRevocationSync: () => ({ revoked: false }),
        transport: async () => rawBytes,
      }),
    ).rejects.toBeInstanceOf(VllmToolParserBoundaryError);

    // G02 injection defense: duplicate JSON key inside vLLM tool arguments MUST reject pre-SDK
    const dupKeyPayload = new TextEncoder().encode(
      '{"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","tool_calls":[{"id":"call_dup","type":"function","function":{"name":"read_opportunity_evidence","arguments":"{\\"opportunityId\\":\\"a\\",\\"opportunityId\\":\\"b\\"}"}}]}}]}',
    );
    await expect(
      executeN1xVllmRawCall({
        endpointUrl: 'http://127.0.0.1:8000/v1/chat/completions',
        model: 'qwen3-8b',
        serverToolParserName: 'hermes',
        requestBody: { messages: [] },
        checkRevocationSync: () => ({ revoked: false }),
        transport: async () => dupKeyPayload,
      }),
    ).rejects.toBeInstanceOf(G02ValidationError);
  });

  it('completes full 2-turn structured tool-call round-trip and enforces C01 synchronous revocation with 0 bytes emitted', async () => {
    let callCount = 0;
    const mockTransport: VllmRawTransport = async ({ bodyBytes }) => {
      callCount += 1;
      const body = JSON.parse(new TextDecoder().decode(bodyBytes)) as {
        messages: Array<Record<string, unknown>>;
      };
      if (callCount === 1) {
        return new TextEncoder().encode(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'call_rt_n1x_01',
                      type: 'function',
                      function: {
                        name: 'read_opportunity_evidence',
                        arguments: '{"opportunityId":"opp_synth_001"}',
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
          }),
        );
      }
      // Verify Turn 2 carries tool_call_id back to same private endpoint
      const toolMsg = body.messages.find((m) => m.role === 'tool');
      expect(toolMsg?.tool_call_id).toBe('call_rt_n1x_01');
      return new TextEncoder().encode(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: '{"opportunityId":"opp_synth_001","status":"verified","evidenceVersion":3}',
              },
            },
          ],
          usage: { prompt_tokens: 160, completion_tokens: 24, total_tokens: 184 },
        }),
      );
    };

    const roundTrip = await executeN1xVllmToolRoundTrip({
      endpointUrl: 'http://127.0.0.1:8000/v1/chat/completions',
      model: 'qwen3-8b',
      serverToolParserName: 'hermes',
      systemPrompt: 'Verify 03 opportunity via tool.',
      userPrompt: 'Verify opp_synth_001',
      tools: DEFAULT_03_OPPORTUNITY_PROBE_TOOLS,
      expectedToolName: 'read_opportunity_evidence',
      checkRevocationSync: () => ({ revoked: false }),
      executeToolLocally: (tc) => ({
        opportunityId: (tc.parsedArgs as { opportunityId: string }).opportunityId,
        status: 'verified',
        evidenceVersion: 3,
      }),
      transport: mockTransport,
    });

    expect(callCount).toBe(2);
    expect(roundTrip.executedToolCalls).toHaveLength(1);
    expect(roundTrip.executedToolCalls[0]?.callId).toBe('call_rt_n1x_01');
    expect(roundTrip.finalAssistantContent).toContain('"status":"verified"');
    expect(roundTrip.fallbackAttempted).toBe(false);

    // C01 synchronous revocation via real SharedArrayBuffer + Atomics blocks outbound write with 0 bytes emitted
    const sab = new SharedArrayBuffer(24);
    const epochView = new Int32Array(sab, 0, 2);
    const heartbeatView = new BigInt64Array(sab, 8, 1);
    Atomics.store(epochView, 0, 5); // Tightened beyond expected epoch 4
    Atomics.store(heartbeatView, 0, BigInt(Date.now()));
    let transportInvoked = false;
    await expect(
      executeN1xVllmRawCall({
        endpointUrl: 'http://127.0.0.1:8000/v1/chat/completions',
        model: 'qwen3-8b',
        serverToolParserName: 'hermes',
        requestBody: { messages: [] },
        checkRevocationSync: createSharedEpochRevocationChecker({
          epochView,
          epochSlot: 0,
          expectedControlEpoch: 4,
          heartbeatView,
        }),
        transport: async () => {
          transportInvoked = true;
          return new Uint8Array();
        },
      }),
    ).rejects.toBeInstanceOf(RevocationAbortError);
    expect(transportInvoked).toBe(false);
  });

  it('fails closed on private endpoint disconnect/timeout with PRIVATE_ENDPOINT_UNREACHABLE_NO_CLOUD_FALLBACK and zero cloud fallback (#15)', async () => {
    let cloudCalls = 0;
    const disconnectTransport: VllmRawTransport = async ({ endpointUrl }) => {
      if (endpointUrl.includes('api.openai.com')) {
        cloudCalls += 1;
      }
      throw new Error('connect ECONNREFUSED 127.0.0.1:18999');
    };

    try {
      await executeN1xVllmRawCall({
        endpointUrl: 'http://127.0.0.1:18999/v1/chat/completions',
        model: 'qwen3-8b',
        serverToolParserName: 'hermes',
        requestBody: { messages: [{ role: 'user', content: 'offline test' }] },
        checkRevocationSync: () => ({ revoked: false }),
        transport: disconnectTransport,
      });
      expect.unreachable('Expected VllmDisconnectedError');
    } catch (err) {
      expect(err).toBeInstanceOf(VllmDisconnectedError);
      const discErr = err as VllmDisconnectedError;
      expect(discErr.code).toBe('PRIVATE_ENDPOINT_UNREACHABLE_NO_CLOUD_FALLBACK');
      expect(discErr.fallbackAttempted).toBe(false);
      expect(discErr.cloudFallbackForbidden).toBe(true);
      expect(discErr.reason).toBe('disconnect');
      expect(cloudCalls).toBe(0);
    }

    // Timeout also fails closed with reason='timeout' and zero cloud fallback
    try {
      await executeN1xVllmRawCall({
        endpointUrl: `http://${[192, 168, 10, 20].join('.')}:8000/v1/chat/completions`,
        model: 'qwen3-8b',
        serverToolParserName: 'hermes',
        timeoutMs: 100,
        requestBody: { messages: [] },
        checkRevocationSync: () => ({ revoked: false }),
        transport: async () => {
          const abortErr = new Error('The operation was aborted due to timeout');
          abortErr.name = 'AbortError';
          throw abortErr;
        },
      });
      expect.unreachable('Expected VllmDisconnectedError on timeout');
    } catch (err) {
      expect(err).toBeInstanceOf(VllmDisconnectedError);
      expect((err as VllmDisconnectedError).code).toBe(
        'PRIVATE_ENDPOINT_UNREACHABLE_NO_CLOUD_FALLBACK',
      );
      expect((err as VllmDisconnectedError).reason).toBe('timeout');
      expect((err as VllmDisconnectedError).fallbackAttempted).toBe(false);
    }
  });

  it('validates live N1X qwen3:8b control reference evidence and enforces RC8 rule that raw tok/s cannot replace formal vLLM proof', async () => {
    const evaluated = evaluateN1xControlReferenceRun(
      CAPTURED_N1X_QWEN3_8B_CONTROL_REFERENCE,
    );

    expect(evaluated.hostAlias).toBe('linux-gpu-host');
    expect(evaluated.runtimeKind).toBe('ollama_control_reference');
    expect(evaluated.toolCallIds).toEqual([
      'call_tmxplb16',
      'call_b3hg7yci',
      'call_knb9cgn7',
    ]);
    expect(evaluated.latencyP50Ms).toBe(3195.19);
    expect(evaluated.latencyP95Ms).toBe(7987.34);
    expect(evaluated.avgTokPerSec).toBe(39.27);
    expect(evaluated.warmAvgTokPerSec).toBe(47.83);
    expect(evaluated.serviceImpact.every((s) => s.undisturbed)).toBe(true);
    expect(evaluated.disconnectProof.errorCode).toBe(
      'PRIVATE_ENDPOINT_UNREACHABLE_NO_CLOUD_FALLBACK',
    );
    expect(evaluated.disconnectProof.cloudFallbackAttempted).toBe(false);

    // RC8 mandatory invariant: Ollama control reference MUST NOT pass formal vLLM gate!
    expect(evaluated.rawTokPerSecCannotReplaceFormalVllmContractProof).toBe(true);
    expect(evaluated.formalVllmGatePassed).toBe(false);
    expect(evaluated.pendingGaps).toContain(
      'vllm_server_runtime_queued_for_install_on_n1x_blackwell_wsl2',
    );

    // Schema MUST reject any attempt to forge formalVllmGatePassed=true on an Ollama/llama.cpp control reference
    const forged = N1xControlReferenceComparisonSchema.safeParse({
      ...evaluated,
      formalVllmGatePassed: true,
    });
    expect(forged.success).toBe(false);

    // Schema MUST also reject formalVllmGatePassed=true when strictAirgappedOfflineVerified=false (#15)
    const intranetOnlyForged = N1xControlReferenceComparisonSchema.safeParse({
      ...evaluated,
      runtimeKind: 'vllm_formal',
      vllmInstalledOnHost: true,
      serverToolParserName: 'hermes',
      strictAirgappedOfflineVerified: false,
      formalVllmGatePassed: true,
    });
    expect(intranetOnlyForged.success).toBe(false);

    // Exercise runLiveN1xInferenceProbe deterministically against an injected local transport
    let turnToggle = 0;
    const probeReport = await runLiveN1xInferenceProbe({
      endpointUrl: 'http://127.0.0.1:8000/v1/chat/completions',
      unreachablePrivateEndpointUrl: 'http://127.0.0.1:18999/v1/chat/completions',
      hostAlias: 'linux-gpu-host',
      runtimeKind: 'vllm_formal',
      model: 'qwen3-8b',
      serverToolParserName: 'hermes',
      vllmInstalledOnHost: true,
      nvidiaContainerRuntimePresent: true,
      gpuFreeMemoryMb: 62174,
      strictAirgappedOfflineVerified: true,
      iterations: 2,
      checkRevocationSync: () => ({ revoked: false }),
      transport: async ({ endpointUrl, bodyBytes }) => {
        if (endpointUrl.includes(':18999')) {
          throw new Error('ECONNREFUSED 127.0.0.1:18999');
        }
        turnToggle += 1;
        const parsed = JSON.parse(new TextDecoder().decode(bodyBytes)) as {
          messages: Array<{ role: string; content: string }>;
        };
        const userText =
          parsed.messages.find((m) => m.role === 'user')?.content ?? '';
        const oppMatch = /opp_synth_\d+/.exec(userText);
        const oppId = oppMatch ? oppMatch[0] : 'opp_synth_001';
        if (turnToggle % 2 === 1) {
          return new TextEncoder().encode(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                      {
                        id: `call_sim_${turnToggle}`,
                        type: 'function',
                        function: {
                          name: 'read_opportunity_evidence',
                          arguments: JSON.stringify({ opportunityId: oppId }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 80, completion_tokens: 25, total_tokens: 105 },
            }),
          );
        }
        return new TextEncoder().encode(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    opportunityId: oppId,
                    status: 'verified',
                    evidenceVersion: 3,
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
          }),
        );
      },
    });
    expect(probeReport.formalVllmGatePassed).toBe(true);
    expect(probeReport.runs).toHaveLength(2);
    expect(probeReport.disconnectProof.failedClosed).toBe(true);
  });
});
