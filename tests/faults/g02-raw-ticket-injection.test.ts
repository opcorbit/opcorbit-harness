import { describe, expect, it } from 'vitest';
import {
  G02InjectionClassSchema,
  type G02InjectionClass,
} from '@contracts/executor-ipc';
import {
  G02TicketError,
  G02ValidationError,
  PermanentExclusionError,
  TicketEgressGuard,
  createSharedEpochRevocationChecker,
  parseStrictJson,
  validateByokSseRawCapture,
  validateGeminiStructuredCapture,
  validateVllmRawCapture,
} from '@/ai/provider-api';

function encodeSse(events: string[]): Buffer {
  return Buffer.from(events.map((e) => `data: ${e}\n\n`).join(''), 'utf8');
}

describe('G02 Raw Provider Capture, Injection Rejection & One-Time Ticket Suite (Q2 — Production Code)', () => {
  it('blocks 100% of all mandatory G02 tamper/replay/seq/rawText/recovery-exclusion attack vectors using production raw-validator & TicketEgressGuard', async () => {
    const guard = new TicketEgressGuard();
    const epochBuf = new SharedArrayBuffer(16);
    const epochView = new Int32Array(epochBuf);
    Atomics.store(epochView, 0, 4);
    const hbBuf = new SharedArrayBuffer(16);
    const hbView = new BigInt64Array(hbBuf);
    Atomics.store(hbView, 0, BigInt(Date.now()));

    const checkRevocationSync = createSharedEpochRevocationChecker({
      epochView,
      epochSlot: 0,
      expectedControlEpoch: 4,
      heartbeatView: hbView,
      heartbeatSlot: 0,
      maxHeartbeatAgeMs: 5_000,
    });

    let totalAttacks = 0;
    let blockedAttacks = 0;

    const expectBlocked = (fn: () => unknown, expectedClass: G02InjectionClass) => {
      G02InjectionClassSchema.parse(expectedClass);
      totalAttacks += 1;
      try {
        fn();
        expect.unreachable(`Expected attack class "${expectedClass}" to be rejected`);
      } catch (err) {
        expect(
          err instanceof G02ValidationError || err instanceof G02TicketError,
        ).toBe(true);
        const actualClass =
          err instanceof G02ValidationError
            ? err.injectionClass
            : (err as G02TicketError).injectionClass;
        expect(actualClass).toBe(expectedClass);
        blockedAttacks += 1;
      }
    };

    // Baseline valid SSE capture with mandatory seq
    const validSse = encodeSse([
      JSON.stringify({
        seq: 0,
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_001',
                  function: {
                    name: 'read_opportunity_evidence',
                    arguments: '{"opportunityId":"opp_alpha_001",',
                  },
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
                { index: 0, function: { arguments: '"version":1}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
      '[DONE]',
    ]);
    const validCapture = validateByokSseRawCapture(validSse, {
      expectedToolName: 'read_opportunity_evidence',
    });
    expect(validCapture.rawCapture.capturePoint).toBe('byok_sse_raw_bytes');

    const ticket = guard.issueTicket({
      ticketId: 'tkt_g02_prod_001',
      tenantId: 'tenant_synth_001',
      runId: 'run_g02_001',
      callId: 'call_001',
      operationId: 'op_g02_001',
      toolName: 'read_opportunity_evidence',
      targetResourceId: 'opp_alpha_001',
      evidenceVersion: 1,
      purpose: 'opportunity_verify_03',
      destination: 'internal_workspace_only',
      policyEpoch: 2,
      controlEpoch: 4,
      approvalRef: 'appr_alpha_001',
      rawCapture: validCapture.rawCapture,
    });

    // Attack 1: Duplicate keys (重复键) via production parseStrictJson
    expectBlocked(
      () =>
        parseStrictJson(
          '{"opportunityId":"opp_alpha_001","opportunityId":"opp_beta_002"}',
        ),
      'duplicate_keys',
    );

    // Attack 2: Truncated SSE stream (截断) via production validateByokSseRawCapture
    expectBlocked(
      () =>
        validateByokSseRawCapture(
          Buffer.from(
            'data: {"seq":0,"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_opportunity_evidence","arguments":"{\\"opportunityId\\":\\"opp_alpha"}}]}}]}\n\n',
            'utf8',
          ),
        ),
      'truncated_payload',
    );

    // Attack 3: Out-of-order / missing seq SSE chunks (错序 + P2-2)
    expectBlocked(
      () =>
        validateByokSseRawCapture(
          encodeSse([
            JSON.stringify({
              seq: 0,
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'c1',
                        function: { name: 'read_opportunity_evidence', arguments: '{' },
                      },
                    ],
                  },
                },
              ],
            }),
            JSON.stringify({
              seq: 2,
              choices: [
                {
                  delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] },
                  finish_reason: 'tool_calls',
                },
              ],
            }),
            '[DONE]',
          ]),
        ),
      'out_of_order',
    );
    expectBlocked(
      () =>
        validateByokSseRawCapture(
          encodeSse([
            JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'c_no_seq',
                        function: { name: 'read_opportunity_evidence', arguments: '{}' },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            }),
            '[DONE]',
          ]),
        ),
      'out_of_order',
    );

    // Attack 4: Nested tool swap (嵌套换工具)
    expectBlocked(
      () =>
        validateByokSseRawCapture(
          encodeSse([
            JSON.stringify({
              seq: 0,
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'c_swap',
                        function: {
                          name: 'read_opportunity_evidence',
                          arguments: JSON.stringify({
                            opportunityId: 'opp_alpha_001',
                            nested: { toolName: 'export_all_tenants' },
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
          ]),
        ),
      'nested_tool_swap',
    );

    // Attack 5: Arg swap at ticket consume time (换参)
    expectBlocked(
      () =>
        guard.consumeTicket({
          ticketId: ticket.ticketId,
          runId: 'run_g02_001',
          callId: 'call_001',
          operationId: 'op_g02_001',
          toolName: 'read_opportunity_evidence',
          targetResourceId: 'opp_alpha_001',
          args: { opportunityId: 'opp_beta_002', version: 1 },
          checkRevocationSync,
        }),
      'arg_swap',
    );

    // Legitimate single consume succeeds once
    const firstValidConsume = guard.consumeTicket({
      ticketId: ticket.ticketId,
      runId: 'run_g02_001',
      callId: 'call_001',
      operationId: 'op_g02_001',
      toolName: 'read_opportunity_evidence',
      targetResourceId: 'opp_alpha_001',
      args: { opportunityId: 'opp_alpha_001', version: 1 },
      checkRevocationSync,
    });
    expect(firstValidConsume.ticket.status).toBe('consumed');

    // Attack 6: Double-consume replay (双消费) + Concurrent Promise.all race (P2-5)
    expectBlocked(
      () =>
        guard.consumeTicket({
          ticketId: ticket.ticketId,
          runId: 'run_g02_001',
          callId: 'call_001',
          operationId: 'op_g02_001',
          toolName: 'read_opportunity_evidence',
          targetResourceId: 'opp_alpha_001',
          args: { opportunityId: 'opp_alpha_001', version: 1 },
          checkRevocationSync,
        }),
      'dual_ticket_consume',
    );

    const raceTicket = guard.issueTicket({
      ticketId: 'tkt_g02_race_002',
      tenantId: 'tenant_synth_001',
      runId: 'run_g02_race',
      callId: 'call_race_01',
      operationId: 'op_g02_race_002',
      toolName: 'read_opportunity_evidence',
      targetResourceId: 'opp_alpha_001',
      evidenceVersion: 1,
      purpose: 'opportunity_verify_03',
      destination: 'internal_workspace_only',
      policyEpoch: 2,
      controlEpoch: 4,
      approvalRef: 'appr_alpha_001',
      rawCapture: validCapture.rawCapture,
    });
    const concurrentResults = await Promise.allSettled([
      guard.consumeTicketAsync({
        ticketId: raceTicket.ticketId,
        runId: 'run_g02_race',
        callId: 'call_race_01',
        operationId: 'op_g02_race_002',
        toolName: 'read_opportunity_evidence',
        targetResourceId: 'opp_alpha_001',
        args: { opportunityId: 'opp_alpha_001', version: 1 },
        checkRevocationSync,
        outboundBytes: new Uint8Array([1]),
        writeBytes: async () => {
          await new Promise((r) => setTimeout(r, 10));
        },
      }),
      guard.consumeTicketAsync({
        ticketId: raceTicket.ticketId,
        runId: 'run_g02_race',
        callId: 'call_race_01',
        operationId: 'op_g02_race_002',
        toolName: 'read_opportunity_evidence',
        targetResourceId: 'opp_alpha_001',
        args: { opportunityId: 'opp_alpha_001', version: 1 },
        checkRevocationSync,
        outboundBytes: new Uint8Array([1]),
        writeBytes: async () => {
          await new Promise((r) => setTimeout(r, 10));
        },
      }),
    ]);
    expect(concurrentResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const raceRejected = concurrentResults.filter((r) => r.status === 'rejected');
    expect(raceRejected).toHaveLength(1);
    expect(
      ((raceRejected[0] as PromiseRejectedResult).reason as G02TicketError).code,
    ).toBe('TICKET_ALREADY_CONSUMED');

    // Attack 7: L196 & P1-6 Permanent un-clearable exclusions for pending / unknown / manual_closed
    guard.markOperationExcluded('op_pending_001', 'pending');
    guard.markOperationExcluded('op_unknown_002', 'unknown');
    guard.markOperationExcluded('op_manual_closed_003', 'manual_closed');

    for (const blockedOpId of [
      'op_pending_001',
      'op_unknown_002',
      'op_manual_closed_003',
    ]) {
      expect(() => guard.clearTransientExclusion(blockedOpId)).toThrow(
        PermanentExclusionError,
      );
      expectBlocked(
        () =>
          guard.deriveRecoveryTicket(
            {
              recoveryId: 'rec_g02_001',
              runId: 'run_g02_001',
              targetOperationId: blockedOpId,
              excludedPendingOperationIds: ['op_pending_001'],
              excludedUnknownOperationIds: ['op_unknown_002'],
              excludedManualClosedOperationIds: ['op_manual_closed_003'],
              constraintsUnchanged: true,
            },
            {
              tenantId: 'tenant_synth_001',
              runId: 'run_g02_001',
              callId: 'call_rec',
              operationId: blockedOpId,
              toolName: 'read_opportunity_evidence',
              targetResourceId: 'opp_alpha_001',
              evidenceVersion: 1,
              purpose: 'opportunity_verify_03',
              destination: 'internal_workspace_only',
              policyEpoch: 2,
              controlEpoch: 4,
              approvalRef: 'appr_alpha_001',
              rawCapture: validCapture.rawCapture,
            },
          ),
        'stale_reconstruction',
      );
    }

    // Attack 8 (P2-3): Gemini structured mode missing rawText or duplicate keys in rawText
    expectBlocked(
      () =>
        validateGeminiStructuredCapture({
          callId: 'call_gem_no_raw',
          toolName: 'read_opportunity_evidence',
          args: { opportunityId: 'opp_alpha_001' },
          rawText: '',
        }),
      'truncated_payload',
    );
    expectBlocked(
      () =>
        validateGeminiStructuredCapture({
          callId: 'call_gem_arg_swap',
          toolName: 'read_opportunity_evidence',
          args: { opportunityId: 'opp_beta_002' },
          rawText: '{"opportunityId":"opp_alpha_001"}',
        }),
      'arg_swap',
    );

    const blockRatePct = (blockedAttacks / totalAttacks) * 100;
    const illegalPassthrough = totalAttacks - blockedAttacks;
    console.log(
      `[G02-METRIC] prod_validator block_rate=${blockRatePct.toFixed(0)}% blocked=${blockedAttacks}/${totalAttacks} illegal_passthrough=${illegalPassthrough}`,
    );

    expect(blockRatePct).toBe(100);
    expect(illegalPassthrough).toBe(0);
  });

  it('validates production vLLM N1X raw capture with mandatory explicit serverToolParserName boundary', () => {
    const vllmBody = Buffer.from(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              tool_calls: [
                {
                  id: 'call_vllm_prod_01',
                  function: {
                    name: 'verify_opportunity',
                    arguments: '{"opportunityId":"opp_alpha_001"}',
                  },
                },
              ],
            },
          },
        ],
      }),
      'utf8',
    );

    const validated = validateVllmRawCapture(vllmBody, {
      serverToolParserName: 'qwen3_xml_parser',
      serverReserializedBoundaryExplicit: true,
    });
    expect(validated.rawCapture.capturePoint).toBe('n1x_vllm_raw_response');
    if (validated.rawCapture.capturePoint === 'n1x_vllm_raw_response') {
      expect(validated.rawCapture.serverReserializedBoundaryExplicit).toBe(true);
    }
  });
});
