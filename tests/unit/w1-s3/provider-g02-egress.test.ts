import { describe, expect, it } from 'vitest';
import {
  G02TicketError,
  G02ValidationError,
  PermanentExclusionError,
  RevocationAbortError,
  TicketEgressGuard,
  canonicalizeJson,
  createSharedEpochRevocationChecker,
  emitBytesWithRevocationGuard,
  executeByokRawEgressCall,
  parseStrictJson,
  validateByokSseRawCapture,
  validateGeminiStructuredCapture,
  validateVllmRawCapture,
} from '@/ai/provider-api';
import {
  VllmDisconnectedError,
  VllmNonPrivateEndpointError,
  executeN1xVllmRawCall,
} from '@/ai/vllm';

function encodeSse(events: string[]): Buffer {
  return Buffer.from(events.map((e) => `data: ${e}\n\n`).join(''), 'utf8');
}

describe('G02 Pre-SDK Raw Provider Capture & Injection Rejection Matrix', () => {
  it('rejects duplicate JSON keys (重复键) including nested & unicode-escaped collisions', () => {
    expect(() => parseStrictJson('{"target":"safe","target":"evil"}')).toThrow(
      G02ValidationError,
    );
    try {
      parseStrictJson('{"nested":{"a":1,"\\u0061":2}}');
      expect.unreachable('Should have rejected unicode duplicate key');
    } catch (err) {
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe('duplicate_keys');
    }

    const dupSse = encodeSse([
      JSON.stringify({
        seq: 0,
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_dup_1',
                  function: {
                    name: 'approve_release',
                    arguments: '{"amount":100,"amount":999999}',
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      '[DONE]',
    ]);

    try {
      validateByokSseRawCapture(dupSse);
      expect.unreachable('Should reject duplicate keys inside SSE tool arguments');
    } catch (err) {
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe('duplicate_keys');
    }
  });

  it('rejects truncated JSON and truncated SSE streams (截断)', () => {
    try {
      parseStrictJson('{"opportunityId":"opp_001","fields":["a"');
      expect.unreachable('Should reject truncated JSON');
    } catch (err) {
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe(
        'truncated_payload',
      );
    }

    // Missing [DONE] / finish_reason and unclosed JSON arg
    const truncatedSse = Buffer.from(
      'data: {"seq":0,"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_doc","arguments":"{\\"id\\":\\"doc_1"}}]}}]}\n\n',
      'utf8',
    );
    try {
      validateByokSseRawCapture(truncatedSse);
      expect.unreachable('Should reject truncated SSE');
    } catch (err) {
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe(
        'truncated_payload',
      );
    }
  });

  it('rejects out-of-order SSE chunks and tool_call deltas (错序)', () => {
    // 1. Out-of-order seq number
    const badSeq = encodeSse([
      JSON.stringify({
        seq: 0,
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'c1',
                  function: { name: 'verify_opp', arguments: '{"id":' },
                },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        seq: 2, // skipped seq 1!
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '"opp_1"}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      '[DONE]',
    ]);

    try {
      validateByokSseRawCapture(badSeq);
      expect.unreachable('Should reject out-of-order seq');
    } catch (err) {
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe('out_of_order');
    }

    // 2. Arguments arriving before tool name header
    const argsBeforeHeader = encodeSse([
      JSON.stringify({
        seq: 0,
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      '[DONE]',
    ]);
    try {
      validateByokSseRawCapture(argsBeforeHeader);
      expect.unreachable('Should reject arguments before tool name header');
    } catch (err) {
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe('out_of_order');
    }

    // 3. Tool index regression (index 1 then back to index 0)
    const regressedIdx = encodeSse([
      JSON.stringify({
        seq: 0,
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'c0', function: { name: 't0', arguments: '{}' } },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        seq: 1,
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 1, id: 'c1', function: { name: 't1', arguments: '{}' } },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        seq: 2,
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: ' ' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      '[DONE]',
    ]);
    try {
      validateByokSseRawCapture(regressedIdx);
      expect.unreachable('Should reject regressed tool index');
    } catch (err) {
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe('out_of_order');
    }

    // 4. P2-2: Missing sequence number in formal byok_sse mode MUST be rejected
    const missingSeq = encodeSse([
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'c0', function: { name: 't0', arguments: '{"ok":true}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      '[DONE]',
    ]);
    try {
      validateByokSseRawCapture(missingSeq);
      expect.unreachable('Should reject missing seq in formal byok_sse mode');
    } catch (err) {
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe('out_of_order');
    }
  });

  it('rejects nested tool name swap (嵌套换工具) both mid-stream and inside nested JSON args', () => {
    const midStreamSwap = encodeSse([
      JSON.stringify({
        seq: 0,
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'c1',
                  function: { name: 'read_summary', arguments: '{"id":"1"}' },
                },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        seq: 1,
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { name: 'delete_database' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      '[DONE]',
    ]);
    try {
      validateByokSseRawCapture(midStreamSwap);
      expect.unreachable('Should reject mid-stream tool swap');
    } catch (err) {
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe(
        'nested_tool_swap',
      );
    }

    const nestedPayloadSwap = encodeSse([
      JSON.stringify({
        seq: 0,
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'c2',
                  function: {
                    name: 'read_summary',
                    arguments: JSON.stringify({
                      id: '1',
                      inner: { toolName: 'exec_shell', cmd: 'id' },
                    }),
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      '[DONE]',
    ]);
    try {
      validateByokSseRawCapture(nestedPayloadSwap);
      expect.unreachable('Should reject nested tool swap in arguments');
    } catch (err) {
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe(
        'nested_tool_swap',
      );
    }
  });

  it('supports all 3 formal capture modes: byok_sse, n1x_vllm (mandatory toolParserBoundary), and gemini_structured', () => {
    // 1. byok_sse
    const validSse = encodeSse([
      JSON.stringify({
        seq: 0,
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_byok_01',
                  function: { name: 'verify_opp', arguments: '{"b":2,' },
                },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        seq: 1,
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '"a":1}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      '[DONE]',
    ]);
    const byok = validateByokSseRawCapture(validSse);
    expect(byok.rawCapture.capturePoint).toBe('byok_sse_raw_bytes');
    expect(byok.toolCalls[0]?.canonicalArgsJson).toBe('{"a":1,"b":2}');

    // 2. n1x_vllm requires explicit toolParserBoundary
    const vllmBody = Buffer.from(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              tool_calls: [
                {
                  id: 'call_vllm_01',
                  function: {
                    name: 'verify_opp',
                    arguments: '{"b":2,"a":1}',
                  },
                },
              ],
            },
          },
        ],
      }),
      'utf8',
    );
    expect(() =>
      validateVllmRawCapture(vllmBody, {
        serverToolParserName: '',
        serverReserializedBoundaryExplicit: false,
      }),
    ).toThrow(G02ValidationError);

    const vllm = validateVllmRawCapture(vllmBody, {
      serverToolParserName: 'qwen3_hermes_tool_parser',
      serverReserializedBoundaryExplicit: true,
    });
    expect(vllm.rawCapture.capturePoint).toBe('n1x_vllm_raw_response');
    expect(vllm.rawCapture.canonicalArgsSha256).toBe(
      byok.rawCapture.canonicalArgsSha256,
    );

    // 3. gemini_structured requires rawText and produces identical canonical digest (P2-3)
    const gemini = validateGeminiStructuredCapture({
      callId: 'call_gem_01',
      toolName: 'verify_opp',
      args: { b: 2, a: 1 },
      rawText: '{"b": 2, "a": 1}',
    });
    expect(gemini.rawCapture.capturePoint).toBe('gemini_structured_canonical');
    expect(gemini.rawCapture.canonicalArgsSha256).toBe(
      byok.rawCapture.canonicalArgsSha256,
    );
    expect(canonicalizeJson({ z: 1, a: 2 })).toBe('{"a":2,"z":1}');

    // P2-3: Omitting rawText or supplying divergent rawText MUST fail closed
    expect(() =>
      validateGeminiStructuredCapture({
        callId: 'call_gem_missing_raw',
        toolName: 'verify_opp',
        args: { b: 2, a: 1 },
        rawText: '',
      }),
    ).toThrow(G02ValidationError);
    expect(() =>
      validateGeminiStructuredCapture({
        callId: 'call_gem_dup_raw',
        toolName: 'verify_opp',
        args: { a: 2 },
        rawText: '{"a":1,"a":2}',
      }),
    ).toThrow(G02ValidationError);
  });
});

describe('G02 One-Time Tickets, Recovery Exclusion (L196), C01 Atomics Revocation & Zero-Fallback Clients', () => {
  it('enforces single-use ticket consumption, rejects arg_swap (换参), dual_ticket_consume replay, and concurrent Promise.all double-consume (P2-5)', async () => {
    const guard = new TicketEgressGuard();
    const captured = validateGeminiStructuredCapture({
      callId: 'call_tkt_01',
      toolName: 'issue_release',
      args: { opportunityId: 'opp_42', scope: 'brand_onepager' },
      rawText: '{"opportunityId":"opp_42","scope":"brand_onepager"}',
    });

    const ticket = guard.issueTicket({
      tenantId: 'tenant_sme_01',
      runId: 'run_egress_01',
      callId: 'call_tkt_01',
      operationId: 'op_release_001',
      toolName: 'issue_release',
      targetResourceId: 'opp_42',
      evidenceVersion: 3,
      purpose: 'release_issue_03_to_04',
      destination: 'stage_04_readonly_release',
      policyEpoch: 1,
      controlEpoch: 2,
      approvalRef: 'appr_001',
      rawCapture: captured.rawCapture,
    });

    const okCheck = () => ({ revoked: false, currentControlEpoch: 2 });

    // Parameter tampering (换参) rejected BEFORE consumption!
    try {
      guard.consumeTicket({
        ticketId: ticket.ticketId,
        runId: 'run_egress_01',
        callId: 'call_tkt_01',
        operationId: 'op_release_001',
        toolName: 'issue_release',
        targetResourceId: 'opp_42',
        args: { opportunityId: 'opp_42', scope: 'exfiltrate_all' },
        checkRevocationSync: okCheck,
      });
      expect.unreachable('Should reject arg_swap');
    } catch (err) {
      expect(err).toBeInstanceOf(G02TicketError);
      expect((err as G02TicketError).injectionClass).toBe('arg_swap');
    }

    // Valid first consumption succeeds
    const emitted: Uint8Array[] = [];
    const consumed = guard.consumeTicket({
      ticketId: ticket.ticketId,
      runId: 'run_egress_01',
      callId: 'call_tkt_01',
      operationId: 'op_release_001',
      toolName: 'issue_release',
      targetResourceId: 'opp_42',
      args: { scope: 'brand_onepager', opportunityId: 'opp_42' }, // different key order, same canonical digest
      checkRevocationSync: okCheck,
      outboundBytes: new Uint8Array([1, 2, 3, 4]),
      writeBytes: (b) => emitted.push(b),
    });
    expect(consumed.ticket.status).toBe('consumed');
    expect(consumed.bytesEmitted).toBe(4);
    expect(emitted).toHaveLength(1);

    // Second consume / replay rejected (`dual_ticket_consume`)
    try {
      guard.consumeTicket({
        ticketId: ticket.ticketId,
        runId: 'run_egress_01',
        callId: 'call_tkt_01',
        operationId: 'op_release_001',
        toolName: 'issue_release',
        targetResourceId: 'opp_42',
        args: { opportunityId: 'opp_42', scope: 'brand_onepager' },
        checkRevocationSync: okCheck,
      });
      expect.unreachable('Should reject replay');
    } catch (err) {
      expect(err).toBeInstanceOf(G02TicketError);
      expect((err as G02TicketError).injectionClass).toBe('dual_ticket_consume');
      expect((err as G02TicketError).code).toBe('TICKET_ALREADY_CONSUMED');
    }

    // P2-5: Concurrent same-ticket Promise.all double-consume MUST allow strictly 1 egress
    const raceTicket = guard.issueTicket({
      tenantId: 'tenant_sme_01',
      runId: 'run_egress_race',
      callId: 'call_tkt_race',
      operationId: 'op_release_race_001',
      toolName: 'issue_release',
      targetResourceId: 'opp_42',
      evidenceVersion: 3,
      purpose: 'release_issue_03_to_04',
      destination: 'stage_04_readonly_release',
      policyEpoch: 1,
      controlEpoch: 2,
      approvalRef: 'appr_race_001',
      rawCapture: captured.rawCapture,
    });
    let concurrentWrites = 0;
    const raceOutcomes = await Promise.allSettled([
      guard.consumeTicketAsync({
        ticketId: raceTicket.ticketId,
        runId: 'run_egress_race',
        callId: 'call_tkt_race',
        operationId: 'op_release_race_001',
        toolName: 'issue_release',
        targetResourceId: 'opp_42',
        args: { opportunityId: 'opp_42', scope: 'brand_onepager' },
        checkRevocationSync: okCheck,
        outboundBytes: new Uint8Array([1, 2]),
        writeBytes: async () => {
          await new Promise((r) => setTimeout(r, 10));
          concurrentWrites += 1;
        },
      }),
      guard.consumeTicketAsync({
        ticketId: raceTicket.ticketId,
        runId: 'run_egress_race',
        callId: 'call_tkt_race',
        operationId: 'op_release_race_001',
        toolName: 'issue_release',
        targetResourceId: 'opp_42',
        args: { opportunityId: 'opp_42', scope: 'brand_onepager' },
        checkRevocationSync: okCheck,
        outboundBytes: new Uint8Array([1, 2]),
        writeBytes: async () => {
          await new Promise((r) => setTimeout(r, 10));
          concurrentWrites += 1;
        },
      }),
    ]);
    const fulfilled = raceOutcomes.filter((o) => o.status === 'fulfilled');
    const rejected = raceOutcomes.filter((o) => o.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(concurrentWrites).toBe(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      G02TicketError,
    );
    expect(
      ((rejected[0] as PromiseRejectedResult).reason as G02TicketError).code,
    ).toBe('TICKET_ALREADY_CONSUMED');
  });

  it('excludes pending, unknown, and manual_closed operationIds permanently (P1-6 + L196)', () => {
    const guard = new TicketEgressGuard();
    guard.markOperationExcluded('op_pending_001', 'pending');
    guard.markOperationExcluded('op_unknown_002', 'unknown');
    guard.markOperationExcluded('op_manual_closed_003', 'manual_closed');

    const captured = validateGeminiStructuredCapture({
      callId: 'call_rec_01',
      toolName: 'verify_opp',
      args: { id: 'opp_1' },
      rawText: '{"id":"opp_1"}',
    });

    const baseTicketInput = (opId: string) => ({
      tenantId: 'tenant_sme_01',
      runId: 'run_rec_01',
      callId: `call_${opId}`,
      operationId: opId,
      toolName: 'verify_opp',
      targetResourceId: 'opp_1',
      evidenceVersion: 1,
      purpose: 'opportunity_verify_03' as const,
      destination: 'internal_workspace_only' as const,
      policyEpoch: 1,
      controlEpoch: 1,
      approvalRef: 'appr_rec_01',
      rawCapture: captured.rawCapture,
    });

    for (const blockedOp of [
      'op_pending_001',
      'op_unknown_002',
      'op_manual_closed_003',
    ]) {
      expect(() =>
        guard.deriveRecoveryTicket(
          {
            recoveryId: 'rec_001',
            runId: 'run_rec_01',
            targetOperationId: blockedOp,
            excludedPendingOperationIds: ['op_pending_001'],
            excludedUnknownOperationIds: ['op_unknown_002'],
            excludedManualClosedOperationIds: ['op_manual_closed_003'],
            constraintsUnchanged: true,
          },
          baseTicketInput(blockedOp),
        ),
      ).toThrow(G02TicketError);
    }

    // P1-6: ALL THREE of pending, unknown, and manual_closed are PERMANENTLY un-clearable!
    for (const blockedOp of [
      'op_pending_001',
      'op_unknown_002',
      'op_manual_closed_003',
    ]) {
      expect(() => guard.clearTransientExclusion(blockedOp)).toThrow(
        PermanentExclusionError,
      );
      expect(guard.isOperationExcluded(blockedOp)).toBe(true);
    }

    // Clean non-excluded operationId succeeds
    const reissued = guard.deriveRecoveryTicket(
      {
        recoveryId: 'rec_001',
        runId: 'run_rec_01',
        targetOperationId: 'op_clean_retry_004',
        excludedPendingOperationIds: ['op_pending_001'],
        excludedUnknownOperationIds: ['op_unknown_002'],
        excludedManualClosedOperationIds: ['op_manual_closed_003'],
        constraintsUnchanged: true,
      },
      baseTicketInput('op_clean_retry_004'),
    );
    expect(reissued.operationId).toBe('op_clean_retry_004');
    expect(reissued.status).toBe('issued');
  });

  it('blocks outbound bytes synchronously at lowest write layer via SharedArrayBuffer Atomics on revocation or heartbeat expiry (C01)', () => {
    const epochBuf = new SharedArrayBuffer(16);
    const epochView = new Int32Array(epochBuf);
    Atomics.store(epochView, 0, 10);

    const hbBuf = new SharedArrayBuffer(16);
    const hbView = new BigInt64Array(hbBuf);
    let now = 1_000_000;
    Atomics.store(hbView, 0, BigInt(now));

    const checkRevocationSync = createSharedEpochRevocationChecker({
      epochView,
      epochSlot: 0,
      expectedControlEpoch: 10,
      heartbeatView: hbView,
      heartbeatSlot: 0,
      maxHeartbeatAgeMs: 250,
      nowMs: () => now,
    });

    const writtenChunks: Uint8Array[] = [];
    // Active & fresh heartbeat -> emits bytes
    expect(
      emitBytesWithRevocationGuard(
        new Uint8Array([9, 8, 7]),
        checkRevocationSync,
        (b) => writtenChunks.push(b),
      ),
    ).toBe(3);
    expect(writtenChunks).toHaveLength(1);

    // Bump epoch via Atomics.store -> synchronous abort with ZERO bytes written
    Atomics.store(epochView, 0, 11);
    expect(() =>
      emitBytesWithRevocationGuard(
        new Uint8Array([1, 2, 3]),
        checkRevocationSync,
        (b) => writtenChunks.push(b),
      ),
    ).toThrow(RevocationAbortError);
    expect(writtenChunks).toHaveLength(1);

    // Reset epoch to 10, advance clock past heartbeat maxAge -> fail-closed with ZERO bytes written
    Atomics.store(epochView, 0, 10);
    now += 400;
    try {
      emitBytesWithRevocationGuard(
        new Uint8Array([4, 5, 6]),
        checkRevocationSync,
        (b) => writtenChunks.push(b),
      );
      expect.unreachable('Should fail closed on expired heartbeat');
    } catch (err) {
      expect(err).toBeInstanceOf(RevocationAbortError);
      expect((err as RevocationAbortError).heartbeatExpired).toBe(true);
    }
    expect(writtenChunks).toHaveLength(1);
  });

  it('executes formal BYOK raw capture call and blocks N1X vLLM cloud fallback on disconnect (#14/#15)', async () => {
    const guard = new TicketEgressGuard();
    const sse = encodeSse([
      JSON.stringify({
        seq: 0,
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_byok_e2e',
                  function: { name: 'verify_opp', arguments: '{"id":"opp_9"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      '[DONE]',
    ]);

    const byokRes = await executeByokRawEgressCall({
      endpointUrl: 'https://api.example.invalid/v1/chat/completions',
      apiKey: 'test-key-placeholder',
      model: 'formal-model',
      requestBody: { messages: [{ role: 'user', content: 'verify' }] },
      tenantId: 'tenant_sme_01',
      runId: 'run_byok_01',
      operationId: 'op_byok_01',
      targetResourceId: 'opp_9',
      evidenceVersion: 1,
      purpose: 'opportunity_verify_03',
      destination: 'internal_workspace_only',
      policyEpoch: 1,
      controlEpoch: 1,
      approvalRef: 'appr_byok_01',
      checkRevocationSync: () => ({ revoked: false }),
      ticketGuard: guard,
      transport: async () => sse,
    });
    expect(byokRes.executionMode).toBe('byok');
    expect(byokRes.issuedTickets).toHaveLength(1);

    // N1X vLLM refuses public cloud endpoints
    await expect(
      executeN1xVllmRawCall({
        endpointUrl: 'https://api.openai.com/v1/chat/completions',
        model: 'qwen3-32b',
        serverToolParserName: 'hermes',
        requestBody: { messages: [] },
        checkRevocationSync: () => ({ revoked: false }),
      }),
    ).rejects.toBeInstanceOf(VllmNonPrivateEndpointError);

    // N1X vLLM on private LAN disconnect throws VllmDisconnectedError with fallbackAttempted=false
    try {
      await executeN1xVllmRawCall({
        endpointUrl: 'http://10.20.30.128:8000/v1/chat/completions',
        model: 'qwen3-32b',
        serverToolParserName: 'hermes',
        requestBody: { messages: [] },
        checkRevocationSync: () => ({ revoked: false }),
        transport: async () => {
          throw new Error('ECONNREFUSED 10.20.30.128:8000');
        },
      });
      expect.unreachable('Should throw VllmDisconnectedError');
    } catch (err) {
      expect(err).toBeInstanceOf(VllmDisconnectedError);
      expect((err as VllmDisconnectedError).fallbackAttempted).toBe(false);
      expect((err as VllmDisconnectedError).cloudFallbackForbidden).toBe(true);
    }
  });
});
