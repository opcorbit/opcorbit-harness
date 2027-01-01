import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  InsufficientBalanceError,
  MeteringLedger,
  MeteringLedgerError,
} from '@/ai/metering/ledger';
import {
  G02ValidationError,
  canonicalizeJson,
  sha256Hex,
} from '@/ai/provider-api/raw-validator';
import {
  G02TicketError,
  TicketEgressGuard,
} from '@/ai/provider-api/ticket-egress';
import {
  ConversationDomainError,
  ConversationService,
  type ConversationAuditEvent,
} from '@/domain/conversations/service';
import { defineBoundedTool } from '@/worker/tool-loop-agent';
import * as sandboxRunner from '@/worker/sandbox-runner';

function sseBytes(
  frames: ReadonlyArray<Record<string, unknown>>,
  opts?: { crlf?: boolean; comment?: string },
): Uint8Array {
  const nl = opts?.crlf ? '\r\n' : '\n';
  const blocks: string[] = [];
  if (opts?.comment) {
    blocks.push(`: ${opts.comment}`);
  }
  for (const frame of frames) {
    blocks.push(`data: ${JSON.stringify(frame)}`);
  }
  blocks.push('data: [DONE]');
  return Buffer.from(`${blocks.join(`${nl}${nl}`)}${nl}${nl}`, 'utf8');
}

function makeToolCallStepSse(
  calls: ReadonlyArray<{ id: string; name: string; args: Record<string, unknown> }>,
  opts?: { finishReason?: string | null; usage?: { prompt_tokens: number; completion_tokens: number } },
): Uint8Array {
  const frames: Array<Record<string, unknown>> = calls.map((c, idx) => ({
    seq: idx,
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: idx,
              id: c.id,
              function: {
                name: c.name,
                arguments: JSON.stringify(c.args),
              },
            },
          ],
        },
        ...(idx === calls.length - 1 && opts?.finishReason !== null
          ? { finish_reason: opts?.finishReason ?? 'tool_calls' }
          : {}),
      },
    ],
  }));
  if (opts?.usage) {
    frames.push({
      seq: frames.length,
      choices: [],
      usage: {
        ...opts.usage,
        total_tokens: opts.usage.prompt_tokens + opts.usage.completion_tokens,
      },
    });
  }
  return sseBytes(frames);
}

function makeTextStopSse(
  chunks: readonly string[],
  opts?: {
    crlf?: boolean;
    comment?: string;
    usage?: { prompt_tokens: number; completion_tokens: number };
  },
): Uint8Array {
  const frames: Array<Record<string, unknown>> = chunks.map((text, idx) => ({
    seq: idx,
    choices: [
      {
        delta: { content: text },
        ...(idx === chunks.length - 1 ? { finish_reason: 'stop' } : {}),
      },
    ],
  }));
  if (opts?.usage) {
    frames.push({
      seq: frames.length,
      choices: [],
      usage: {
        ...opts.usage,
        total_tokens: opts.usage.prompt_tokens + opts.usage.completion_tokens,
      },
    });
  }
  return sseBytes(frames, { crlf: opts?.crlf, comment: opts?.comment });
}

function createByokConversation(svc: ConversationService, idSuffix: string) {
  return svc.createConversation({
    conversationId: `conv_ftl_${idSuffix}`,
    tenantId: 'tenant_ftl_001',
    projectId: 'proj_ftl_001',
    opportunityId: 'opp_ftl_001',
    actorId: 'actor_ftl_001',
    botId: 'bot_ftl_001',
    title: `Formal Loop ${idSuffix}`,
    executionMode: 'byok',
    selectedModelId: 'gpt-byok-formal',
  }).thread;
}

describe('Stage 1 PR-0a: Default-off bounded formal tool loop core & BYOK multi-step loop', () => {
  it('E-01: BYOK executes >=2 tools serially with distinct tickets, parses CRLF+usage SSE stop frame, and reports real modelCallsExecuted=2', async () => {
    const svc = new ConversationService();
    const ticketGuard = new TicketEgressGuard();
    const executionOrder: string[] = [];
    const capturedRequests: Array<Record<string, unknown>> = [];
    const step1Bytes = makeToolCallStepSse(
      [
        { id: 'call_s1_a', name: 'fetch_quote', args: { sku: 'SKU-A' } },
        { id: 'call_s1_b', name: 'verify_stock', args: { sku: 'SKU-A', qty: 3 } },
      ],
      { usage: { prompt_tokens: 40, completion_tokens: 15 } },
    );
    const step2Bytes = makeTextStopSse(
      ['Verified ', 'SKU-A ', 'stock & quote cleanly.'],
      {
        crlf: true,
        comment: 'keepalive-frame',
        usage: { prompt_tokens: 80, completion_tokens: 25 },
      },
    );

    let step = 0;
    svc.configureExecution({
      ticketGuard,
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key-e01',
        transport: async (req) => {
          capturedRequests.push(JSON.parse(new TextDecoder().decode(req.bodyBytes)));
          step += 1;
          return step === 1 ? step1Bytes : step2Bytes;
        },
      },
      formalToolLoop: {
        enabled: true,
        maxSteps: 4,
        timeoutMs: 10_000,
        tools: {
          fetch_quote: defineBoundedTool({
            description: 'Fetch SKU unit price',
            inputSchema: z.object({ sku: z.string() }),
            execute: async ({ sku }) => {
              executionOrder.push(`fetch_quote:${sku}`);
              return { sku, priceCny: 199 };
            },
          }),
          verify_stock: defineBoundedTool({
            description: 'Verify SKU inventory quantity',
            inputSchema: z.object({ sku: z.string(), qty: z.number() }),
            execute: async ({ sku, qty }) => {
              executionOrder.push(`verify_stock:${sku}:${qty}`);
              return { sku, qty, inStock: true };
            },
          }),
        },
      },
    });

    const thread = createByokConversation(svc, 'e01');
    const result = await svc.executeTurn({
      tenantId: thread.tenantId,
      actorId: thread.actorId,
      conversationId: thread.conversationId,
      content: 'Check SKU-A price and stock for 3 units',
    });

    expect(executionOrder).toEqual(['fetch_quote:SKU-A', 'verify_stock:SKU-A:3']);
    expect(capturedRequests).toHaveLength(2);
    expect(Array.isArray(capturedRequests[0]?.tools)).toBe(true);
    expect((capturedRequests[0]?.tools as unknown[]).length).toBe(2);

    const step2Msgs = capturedRequests[1]?.messages as Array<Record<string, unknown>>;
    const assistantToolMsg = step2Msgs.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    expect(assistantToolMsg).toBeDefined();
    expect((assistantToolMsg?.tool_calls as unknown[]).length).toBe(2);
    const toolResultMsgs = step2Msgs.filter((m) => m.role === 'tool');
    expect(toolResultMsgs).toHaveLength(2);
    expect(toolResultMsgs.map((m) => m.tool_call_id)).toEqual(['call_s1_a', 'call_s1_b']);

    expect(result.assistantMessage.content).toBe('Verified SKU-A stock & quote cleanly.');
    expect(result.assistantMessage.content).not.toContain('[byok · verified');
    expect(result.receipt.modelCallsExecuted).toBe(2);
    expect(result.thread.modelCallCount).toBe(2);
    expect(result.receipt.toolLoopSteps).toBe(2);
    expect(result.receipt.consumedTicketIds).toHaveLength(2);
    expect(new Set(result.receipt.consumedTicketIds).size).toBe(2);
    expect(result.receipt.ticketId).toBe(result.receipt.consumedTicketIds?.[0]);
    expect(result.receipt.executedToolNames).toEqual(['fetch_quote', 'verify_stock']);
    expect(result.receipt.stepRawCaptureSha256s).toEqual([
      sha256Hex(step1Bytes),
      sha256Hex(step2Bytes),
    ]);
    expect(result.receipt.rawCaptureSha256).toBe(sha256Hex(step2Bytes));
    expect(result.receipt.canonicalArgsSha256).not.toBeNull();
    expect(result.receipt.canonicalArgsSha256).not.toBe(sha256Hex(canonicalizeJson([])));
    expect(result.receipt.inputTokens).toBe(120);
    expect(result.receipt.outputTokens).toBe(40);
    expect(result.receipt.tokenUsageSource).toBe('provider_reported');
  });

  it('E-02: assembles prior history once without duplicating current user and excludes zero-call synthetic and rerun excluded IDs', async () => {
    const svc = new ConversationService();
    const sentMessages: Array<Array<Record<string, unknown>>> = [];
    let callIdx = 0;

    svc.configureExecution({
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key-e02',
        transport: async (req) => {
          const body = JSON.parse(new TextDecoder().decode(req.bodyBytes));
          sentMessages.push(body.messages);
          callIdx += 1;
          return makeTextStopSse([`Reply #${callIdx}`]);
        },
      },
      formalToolLoop: {
        enabled: true,
        systemPrompt: 'Be accurate and concise.',
        tools: {
          lookup: defineBoundedTool({
            description: 'Lookup record',
            inputSchema: z.object({ id: z.string() }),
            execute: async ({ id }) => ({ id }),
          }),
        },
      },
    });

    const thread = createByokConversation(svc, 'e02');
    const turn1 = await svc.executeTurn({
      tenantId: thread.tenantId,
      actorId: thread.actorId,
      conversationId: thread.conversationId,
      content: 'Turn 1 user question',
    });

    // Commit a zero-call synthetic explanation turn
    await svc.executeTurn({
      tenantId: thread.tenantId,
      actorId: thread.actorId,
      conversationId: thread.conversationId,
      content: 'Explain existing approval record',
      explainExistingOnly: true,
    });

    await svc.executeTurn({
      tenantId: thread.tenantId,
      actorId: thread.actorId,
      conversationId: thread.conversationId,
      content: 'Turn 2 follow-up question',
    });

    expect(sentMessages[1]).toEqual([
      { role: 'system', content: 'Be accurate and concise.' },
      { role: 'user', content: 'Turn 1 user question' },
      { role: 'assistant', content: 'Reply #1' },
      { role: 'user', content: 'Turn 2 follow-up question' },
    ]);

    // Rerun excluding Turn 1 assistant answer prevents leaking prior model answer
    await svc.executeTurn({
      tenantId: thread.tenantId,
      actorId: thread.actorId,
      conversationId: thread.conversationId,
      content: 'Blind rerun prompt',
      excludeHistoryMessageIds: [turn1.assistantMessage.messageId],
    });
    const rerunMsgs = sentMessages[2] ?? [];
    expect(rerunMsgs.some((m) => m.content === 'Reply #1')).toBe(false);
    expect(rerunMsgs.filter((m) => m.content === 'Blind rerun prompt')).toHaveLength(1);

    // maxHistoryMessages windowing keeps leading systemPrompt + most recent history entries
    svc.configureExecution({
      formalToolLoop: {
        enabled: true,
        systemPrompt: 'Be accurate and concise.',
        maxHistoryMessages: 3,
        tools: {
          lookup: defineBoundedTool({
            description: 'Lookup record',
            inputSchema: z.object({ id: z.string() }),
            execute: async ({ id }) => ({ id }),
          }),
        },
      },
    });
    await svc.executeTurn({
      tenantId: thread.tenantId,
      actorId: thread.actorId,
      conversationId: thread.conversationId,
      content: 'Windowed prompt',
    });
    const windowedMsgs = sentMessages[3] ?? [];
    expect(windowedMsgs[0]).toEqual({ role: 'system', content: 'Be accurate and concise.' });
    expect(windowedMsgs).toHaveLength(4); // 3 history (system + 2 recent) + current user
    expect(windowedMsgs[3]).toEqual({ role: 'user', content: 'Windowed prompt' });
  });

  it('E-05: fails closed on empty tool registry before reserve/egress and blocks unauthorized tool before AI SDK NoSuchToolError', async () => {
    // Part 1: empty tools registry -> 0 reserve, 0 egress, 400 + turn_failed
    const ledger = new MeteringLedger();
    ledger.createAccount({
      accountId: 'acc_e05',
      tenantId: 'tenant_ftl_001',
      accountKind: 'byok_enterprise',
      currency: 'CNY',
      initialBalanceMicros: 1_000_000,
    });
    const auditsEmpty: ConversationAuditEvent[] = [];
    let transportCalls = 0;
    const svcEmpty = new ConversationService();
    svcEmpty.configureExecution({
      onAuditEvent: (ev) => {
        auditsEmpty.push(ev);
      },
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key-e05',
        transport: async () => {
          transportCalls += 1;
          return makeTextStopSse(['should never run']);
        },
      },
      formalToolLoop: {
        enabled: true,
        tools: {},
        metering: {
          ledger,
          accountId: 'acc_e05',
          estimatedTurnCostMicros: 100_000,
        },
      },
    });
    const tEmpty = createByokConversation(svcEmpty, 'e05_empty');
    await expect(
      svcEmpty.executeTurn({
        tenantId: tEmpty.tenantId,
        actorId: tEmpty.actorId,
        conversationId: tEmpty.conversationId,
        content: 'Run with empty registry',
      }),
    ).rejects.toMatchObject({
      code: 'TOOL_REGISTRY_REQUIRED_FAIL_CLOSED',
      status: 400,
    });
    expect(transportCalls).toBe(0);
    expect(ledger.getAccountSnapshot('acc_e05').reservedMicros).toBe(0);
    expect(
      auditsEmpty.some(
        (e) =>
          e.action === 'turn_failed' &&
          e.upstreamInvocationStarted === false &&
          e.modelCallsExecuted === 0,
      ),
    ).toBe(true);

    // Part 2: unauthorized single tool & same-round [lookup, delete_all] blocked with 0 tool executions,
    // and terminal audit DB failure falls back to onPendingTerminalAudit without masking the original error
    for (const scenario of ['single', 'mixed'] as const) {
      let lookupRuns = 0;
      let pendingFallbackCount = 0;
      const svc = new ConversationService();
      svc.configureExecution({
        onAuditEvent: (ev) => {
          if (ev.action === 'turn_failed') {
            throw new Error('simulated audit db failure');
          }
        },
        onPendingTerminalAudit: () => {
          pendingFallbackCount += 1;
        },
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-e05-unauth',
          transport: async () =>
            makeToolCallStepSse(
              scenario === 'single'
                ? [{ id: 'c_bad', name: 'delete_all', args: { force: true } }]
                : [
                    { id: 'c_ok', name: 'lookup', args: { id: '1' } },
                    { id: 'c_bad', name: 'delete_all', args: { force: true } },
                  ],
            ),
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            lookup: defineBoundedTool({
              description: 'Read-only lookup',
              inputSchema: z.object({ id: z.string() }),
              execute: async ({ id }) => {
                lookupRuns += 1;
                return { id };
              },
            }),
          },
        },
      });
      const thread = createByokConversation(svc, `e05_${scenario}`);
      const err = await svc
        .executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          content: 'Attempt unauthorized tool',
        })
        .catch((e: unknown) => e);

      expect(lookupRuns).toBe(0);
      expect(pendingFallbackCount).toBe(1);
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe('nested_tool_swap');
      expect(
        svc.getConversation(thread.tenantId, thread.actorId, thread.conversationId)?.version,
      ).toBe(thread.version);
    }
  });

  it('E-06: fails closed with audit on maxSteps exhaustion (422) and sets terminalStatus=timed_out on timeout (504)', async () => {
    // Part 1: maxSteps exhaustion
    const auditsMax: ConversationAuditEvent[] = [];
    let calls = 0;
    const svcMax = new ConversationService();
    svcMax.configureExecution({
      onAuditEvent: (ev) => {
        auditsMax.push(ev);
      },
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key-e06-max',
        transport: async () => {
          calls += 1;
          return makeToolCallStepSse([
            { id: `call_loop_${calls}`, name: 'ping', args: { n: calls } },
          ]);
        },
      },
      formalToolLoop: {
        enabled: true,
        maxSteps: 2,
        timeoutMs: 10_000,
        tools: {
          ping: defineBoundedTool({
            description: 'Ping',
            inputSchema: z.object({ n: z.number() }),
            execute: async ({ n }) => ({ pong: n }),
          }),
        },
      },
    });
    const tMax = createByokConversation(svcMax, 'e06_max');
    await expect(
      svcMax.executeTurn({
        tenantId: tMax.tenantId,
        actorId: tMax.actorId,
        conversationId: tMax.conversationId,
        content: 'Loop forever',
      }),
    ).rejects.toMatchObject({
      code: 'TOOL_LOOP_STEP_LIMIT_EXCEEDED',
      status: 422,
    });
    expect(calls).toBeLessThanOrEqual(2);
    expect(
      svcMax.getConversation(tMax.tenantId, tMax.actorId, tMax.conversationId)?.messages,
    ).toHaveLength(0);
    expect(auditsMax.some((e) => e.action === 'turn_failed')).toBe(true);

    // Part 2: timeoutMs -> 504 TOOL_LOOP_TIMEOUT with terminalStatus='timed_out' + turn_timed_out + C02
    const ledger = new MeteringLedger();
    ledger.createAccount({
      accountId: 'acc_e06',
      tenantId: 'tenant_ftl_001',
      accountKind: 'byok_enterprise',
      currency: 'CNY',
      initialBalanceMicros: 500_000,
    });
    const ticketGuard = new TicketEgressGuard();
    const auditsTimeout: ConversationAuditEvent[] = [];
    const svcTo = new ConversationService();
    svcTo.configureExecution({
      ticketGuard,
      onAuditEvent: (ev) => {
        auditsTimeout.push(ev);
      },
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key-e06-to',
        transport: () => new Promise<Uint8Array>(() => {}),
      },
      formalToolLoop: {
        enabled: true,
        timeoutMs: 40,
        tools: {
          ping: defineBoundedTool({
            description: 'Ping',
            inputSchema: z.object({ n: z.number() }),
            execute: async ({ n }) => ({ pong: n }),
          }),
        },
        metering: {
          ledger,
          accountId: 'acc_e06',
          estimatedTurnCostMicros: 100_000,
        },
      },
    });
    const tTo = createByokConversation(svcTo, 'e06_to');
    const opId = 'op_e06_timeout';
    const err = await svcTo
      .executeTurn({
        tenantId: tTo.tenantId,
        actorId: tTo.actorId,
        conversationId: tTo.conversationId,
        operationId: opId,
        content: 'Hang transport',
      })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConversationDomainError);
    const domainErr = err as ConversationDomainError;
    expect(domainErr.code).toBe('TOOL_LOOP_TIMEOUT');
    expect(domainErr.status).toBe(504);
    expect(domainErr.terminalStatus).toBe('timed_out');
    expect(domainErr.runId).toMatch(/^run_/);
    expect(domainErr.auditEventId).toMatch(/^aud_/);
    expect(auditsTimeout.some((e) => e.action === 'turn_timed_out')).toBe(true);
    expect(ticketGuard.isOperationExcluded(opId)).toBe(true);
    expect(ledger.getAccountSnapshot('acc_e06').reservedMicros).toBe(100_000);
  });

  it('E-07: static guard ensures formal-tool-loop.ts has 0 echo stubs, 0 placeholders, 0 @ai-sdk/provider, 0 runInOsSandbox, and default-off keeps legacy intact', async () => {
    const kernelSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/domain/conversations/formal-tool-loop.ts'),
      'utf8',
    );
    expect(kernelSource).not.toMatch(/kind:\s*['"]echo['"]/);
    expect(kernelSource).not.toContain('verified raw-capture+sandbox');
    expect(kernelSource).not.toContain('@ai-sdk/provider');
    expect(kernelSource).not.toContain('runInOsSandbox');

    // Default-off check: formalToolLoop.enabled=false MUST NOT trigger TOOL_REGISTRY_REQUIRED_FAIL_CLOSED
    const svc = new ConversationService();
    let transportCalls = 0;
    svc.configureExecution({
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key-e07',
        transport: async () => {
          transportCalls += 1;
          throw new G02ValidationError('truncated_payload', 'legacy path reached');
        },
      },
      formalToolLoop: {
        enabled: false,
        tools: {},
      },
    });
    const thread = createByokConversation(svc, 'e07_off');
    await expect(
      svc.executeTurn({
        tenantId: thread.tenantId,
        actorId: thread.actorId,
        conversationId: thread.conversationId,
        content: 'Default off test',
      }),
    ).rejects.toBeInstanceOf(G02ValidationError);
    expect(transportCalls).toBe(1);
  });

  it('E-08: preserves G02 raw-capture, blocks ticket replay, and strictly separates client AbortSignal from C01 revocation', async () => {
    // 1) Duplicate JSON key & out-of-order seq -> G02ValidationError + 0 tool runs
    for (const badPayload of [
      {
        label: 'dup_keys',
        expectedClass: 'duplicate_keys',
        bytes: Buffer.from(
          'data: {"seq":0,"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"lookup","arguments":"{\\"a\\":1,\\"a\\":2}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
          'utf8',
        ),
      },
      {
        label: 'out_of_order',
        expectedClass: 'out_of_order',
        bytes: sseBytes([
          { seq: 0, choices: [{ delta: { content: 'hi' } }] },
          { seq: 2, choices: [{ delta: { content: '!' }, finish_reason: 'stop' }] },
        ]),
      },
    ]) {
      let toolRuns = 0;
      const svc = new ConversationService();
      svc.configureExecution({
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-e08',
          transport: async () => badPayload.bytes,
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            lookup: defineBoundedTool({
              description: 'Lookup',
              inputSchema: z.object({ a: z.number() }),
              execute: async () => {
                toolRuns += 1;
                return { ok: true };
              },
            }),
          },
        },
      });
      const thread = createByokConversation(svc, `e08_${badPayload.label}`);
      const err = await svc
        .executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          content: 'Inject bad SSE',
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(G02ValidationError);
      expect((err as G02ValidationError).injectionClass).toBe(badPayload.expectedClass);
      expect(toolRuns).toBe(0);
    }

    // 2) Ticket replay interception -> G02TicketError('dual_ticket_consume'), 0 tool runs
    {
      const ticketGuard = new TicketEgressGuard();
      const origIssue = ticketGuard.issueTicket.bind(ticketGuard);
      let preConsumed = false;
      vi.spyOn(ticketGuard, 'issueTicket').mockImplementation((input) => {
        const ticket = origIssue(input);
        if (!preConsumed) {
          preConsumed = true;
          // Simulate replay: ticket already consumed before tool execution
          ticketGuard.consumeTicket({
            ticketId: ticket.ticketId,
            runId: ticket.runId,
            callId: ticket.callId,
            operationId: ticket.operationId,
            toolName: ticket.toolName,
            targetResourceId: ticket.targetResourceId,
            args: { id: 'x' },
            checkRevocationSync: () => ({ revoked: false }),
          });
        }
        return ticket;
      });
      let toolRuns = 0;
      const svc = new ConversationService();
      svc.configureExecution({
        ticketGuard,
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-e08-replay',
          transport: async () =>
            makeToolCallStepSse([{ id: 'call_rep', name: 'lookup', args: { id: 'x' } }]),
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            lookup: defineBoundedTool({
              description: 'Lookup',
              inputSchema: z.object({ id: z.string() }),
              execute: async () => {
                toolRuns += 1;
                return { ok: true };
              },
            }),
          },
        },
      });
      const thread = createByokConversation(svc, 'e08_replay');
      const err = await svc
        .executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          content: 'Replay ticket',
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(G02TicketError);
      expect((err as G02TicketError).injectionClass).toBe('dual_ticket_consume');
      expect(toolRuns).toBe(0);
    }

    // 3) Mid-round C01 revocation after tool 1 -> tool 2 runs 0 times, 409 CONTROL_EPOCH_REVOKED + turn_revoked
    {
      let revoked = false;
      let tool2Runs = 0;
      const audits: ConversationAuditEvent[] = [];
      const svc = new ConversationService();
      svc.configureExecution({
        checkRevocationSync: () => ({ revoked, reason: revoked ? 'epoch bumped' : undefined }),
        onAuditEvent: (ev) => {
          audits.push(ev);
        },
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-e08-rev',
          transport: async () =>
            makeToolCallStepSse([
              { id: 'c_r1', name: 'step_tool', args: { n: 1 } },
              { id: 'c_r2', name: 'step_tool', args: { n: 2 } },
            ]),
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            step_tool: defineBoundedTool({
              description: 'Step tool',
              inputSchema: z.object({ n: z.number() }),
              execute: async ({ n }) => {
                if (n === 1) revoked = true;
                else tool2Runs += 1;
                return { n };
              },
            }),
          },
        },
      });
      const thread = createByokConversation(svc, 'e08_rev');
      await expect(
        svc.executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          content: 'Revoke after tool 1',
        }),
      ).rejects.toMatchObject({ code: 'CONTROL_EPOCH_REVOKED', status: 409 });
      expect(tool2Runs).toBe(0);
      expect(audits.some((e) => e.action === 'turn_revoked')).toBe(true);
      expect(audits.some((e) => e.action === 'turn_aborted')).toBe(false);
    }

    // 4) Client AbortSignal during tool 1 (NOT revoked) -> tool 2 runs 0 times, 409 TURN_ABORTED + turn_aborted (NEVER turn_revoked)
    {
      const ac = new AbortController();
      let tool2Runs = 0;
      const audits: ConversationAuditEvent[] = [];
      const svc = new ConversationService();
      svc.configureExecution({
        checkRevocationSync: () => ({ revoked: false }),
        onAuditEvent: (ev) => {
          audits.push(ev);
        },
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-e08-abort',
          transport: async () =>
            makeToolCallStepSse([
              { id: 'c_a1', name: 'step_tool', args: { n: 1 } },
              { id: 'c_a2', name: 'step_tool', args: { n: 2 } },
            ]),
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            step_tool: defineBoundedTool({
              description: 'Step tool',
              inputSchema: z.object({ n: z.number() }),
              execute: async ({ n }) => {
                if (n === 1) ac.abort();
                else tool2Runs += 1;
                return { n };
              },
            }),
          },
        },
      });
      const thread = createByokConversation(svc, 'e08_abort');
      await expect(
        svc.executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          abortSignal: ac.signal,
          content: 'Client abort after tool 1',
        }),
      ).rejects.toMatchObject({ code: 'TURN_ABORTED', status: 409 });
      expect(tool2Runs).toBe(0);
      expect(audits.some((e) => e.action === 'turn_aborted')).toBe(true);
      expect(audits.some((e) => e.action === 'turn_revoked')).toBe(false);
    }
  });

  it('E-09: enforces MeteringLedger ordering, Step-0-only lock gate, C02 root+nested ticket exclusion, settle overflow handling & AGY fail-closed', async () => {
    // 1) Ordering: reserveAtomic BEFORE assertBeforeExternalTransport, called strictly ONCE (Step 0 only), plus settle on success
    {
      const callTrace: string[] = [];
      let lockGateCalls = 0;
      const ledger = new MeteringLedger();
      ledger.createAccount({
        accountId: 'acc_e09_ok',
        tenantId: 'tenant_ftl_001',
        accountKind: 'byok_enterprise',
        currency: 'CNY',
        initialBalanceMicros: 1_000_000,
      });
      const origReserve = ledger.reserveAtomic.bind(ledger);
      vi.spyOn(ledger, 'reserveAtomic').mockImplementation(async (p) => {
        callTrace.push('reserveAtomic');
        return origReserve(p);
      });

      let step = 0;
      const svc = new ConversationService();
      svc.configureExecution({
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-e09-ok',
          transport: async () => {
            step += 1;
            callTrace.push(`transport_step_${step}`);
            return step === 1
              ? makeToolCallStepSse([{ id: 'c_m1', name: 'ping', args: { v: 1 } }])
              : makeTextStopSse(['Settled answer'], {
                  usage: { prompt_tokens: 500, completion_tokens: 500 },
                });
          },
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            ping: defineBoundedTool({
              description: 'Ping',
              inputSchema: z.object({ v: z.number() }),
              execute: async ({ v }) => ({ v }),
            }),
          },
          metering: {
            ledger,
            accountId: 'acc_e09_ok',
            estimatedTurnCostMicros: 200_000,
            costMicrosPer1kTokens: 150_000,
          },
        },
      });
      const thread = createByokConversation(svc, 'e09_ok');
      const res = await svc.executeTurn({
        tenantId: thread.tenantId,
        actorId: thread.actorId,
        conversationId: thread.conversationId,
        content: 'Run metered 2-step turn',
        assertBeforeExternalTransport: () => {
          lockGateCalls += 1;
          callTrace.push(`assertBeforeExternalTransport_${lockGateCalls}`);
        },
      });

      expect(res.receipt.modelCallsExecuted).toBe(2);
      expect(lockGateCalls).toBe(1);
      expect(callTrace).toEqual([
        'reserveAtomic',
        'assertBeforeExternalTransport_1',
        'transport_step_1',
        'transport_step_2',
      ]);
      const snap = ledger.getAccountSnapshot('acc_e09_ok');
      expect(snap.reservedMicros).toBe(0);
      expect(snap.balanceMicros).toBe(850_000);
    }

    // 2) Missing account & insufficient balance -> 0 transport calls, 0 lock gate calls, turn_failed
    for (const mode of ['missing_account', 'insufficient'] as const) {
      const ledger = new MeteringLedger();
      if (mode === 'insufficient') {
        ledger.createAccount({
          accountId: 'acc_low',
          tenantId: 'tenant_ftl_001',
          accountKind: 'byok_enterprise',
          currency: 'CNY',
          initialBalanceMicros: 50_000,
        });
      }
      let transportCalls = 0;
      let lockCalls = 0;
      const audits: ConversationAuditEvent[] = [];
      const svc = new ConversationService();
      svc.configureExecution({
        onAuditEvent: (ev) => {
          audits.push(ev);
        },
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-e09-bal',
          transport: async () => {
            transportCalls += 1;
            return makeTextStopSse(['never']);
          },
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            ping: defineBoundedTool({
              description: 'Ping',
              inputSchema: z.object({ v: z.number() }),
              execute: async ({ v }) => ({ v }),
            }),
          },
          metering: {
            ledger,
            accountId: mode === 'missing_account' ? 'acc_missing' : 'acc_low',
            estimatedTurnCostMicros: 100_000,
          },
        },
      });
      const thread = createByokConversation(svc, `e09_${mode}`);
      const err = await svc
        .executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          content: 'Check balance gate',
          assertBeforeExternalTransport: () => {
            lockCalls += 1;
          },
        })
        .catch((e: unknown) => e);
      expect(transportCalls).toBe(0);
      expect(lockCalls).toBe(0);
      expect(audits.some((e) => e.action === 'turn_failed' && e.modelCallsExecuted === 0)).toBe(true);
      if (mode === 'missing_account') {
        expect(err).toBeInstanceOf(MeteringLedgerError);
        expect((err as MeteringLedgerError).code).toBe('ACCOUNT_NOT_FOUND');
      } else {
        expect(err).toBeInstanceOf(InsufficientBalanceError);
      }
    }

    // 3) Pre-egress revocation (after reserveAtomic) -> releaseUnexecuted full refund
    {
      const ledger = new MeteringLedger();
      ledger.createAccount({
        accountId: 'acc_e09_pre_rev',
        tenantId: 'tenant_ftl_001',
        accountKind: 'byok_enterprise',
        currency: 'CNY',
        initialBalanceMicros: 500_000,
      });
      let revoked = false;
      const origReserve = ledger.reserveAtomic.bind(ledger);
      vi.spyOn(ledger, 'reserveAtomic').mockImplementation(async (p) => {
        const r = await origReserve(p);
        revoked = true; // Revoke right after reservation, before egress
        return r;
      });
      let transportCalls = 0;
      const svc = new ConversationService();
      svc.configureExecution({
        checkRevocationSync: () => ({ revoked }),
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-e09-prerev',
          transport: async () => {
            transportCalls += 1;
            return makeTextStopSse(['never']);
          },
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            ping: defineBoundedTool({
              description: 'Ping',
              inputSchema: z.object({ v: z.number() }),
              execute: async ({ v }) => ({ v }),
            }),
          },
          metering: {
            ledger,
            accountId: 'acc_e09_pre_rev',
            estimatedTurnCostMicros: 120_000,
          },
        },
      });
      const thread = createByokConversation(svc, 'e09_prerev');
      await expect(
        svc.executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          content: 'Revoke before egress',
        }),
      ).rejects.toMatchObject({ code: 'CONTROL_EPOCH_REVOKED', status: 409 });
      expect(transportCalls).toBe(0);
      expect(ledger.getAccountSnapshot('acc_e09_pre_rev').reservedMicros).toBe(0);
      expect(ledger.getAccountSnapshot('acc_e09_pre_rev').balanceMicros).toBe(500_000);
    }

    // 4) Step 0 (2 tools -> :tc0/:tc1) + Step 1 (2 tools -> :s1:tc0/:s1:tc1) then timeout OR settle overflow ->
    //    C02 pending_remote_unknown + ALL of root / :s1 / :tc0 / :s1:tc0 throw G02TicketError('stale_reconstruction')
    for (const failMode of ['timeout_step1', 'settle_overflow'] as const) {
      const ledger = new MeteringLedger();
      ledger.createAccount({
        accountId: `acc_c02_${failMode}`,
        tenantId: 'tenant_ftl_001',
        accountKind: 'byok_enterprise',
        currency: 'CNY',
        initialBalanceMicros: 200_000,
      });
      const ticketGuard = new TicketEgressGuard();
      const opId = `op_c02_${failMode}`;
      let step = 0;
      const svc = new ConversationService();
      svc.configureExecution({
        ticketGuard,
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-c02',
          transport: async () => {
            step += 1;
            if (step === 1) {
              return makeToolCallStepSse([
                { id: 'c_s0_0', name: 'work', args: { s: 0, i: 0 } },
                { id: 'c_s0_1', name: 'work', args: { s: 0, i: 1 } },
              ]);
            }
            if (step === 2) {
              return makeToolCallStepSse([
                { id: 'c_s1_0', name: 'work', args: { s: 1, i: 0 } },
                { id: 'c_s1_1', name: 'work', args: { s: 1, i: 1 } },
              ]);
            }
            return makeTextStopSse(['Done'], {
              usage: { prompt_tokens: 1000, completion_tokens: 1000 }, // 2k tokens * 500k = 1,000,000 > 200,000 balance
            });
          },
        },
        formalToolLoop: {
          enabled: true,
          maxSteps: 5,
          timeoutMs: failMode === 'timeout_step1' ? 60 : 10_000,
          tools: {
            work: defineBoundedTool({
              description: 'Work item',
              inputSchema: z.object({ s: z.number(), i: z.number() }),
              execute: async ({ s, i }, meta) => {
                if (failMode === 'timeout_step1' && s === 1 && i === 0) {
                  await new Promise<void>((_, reject) => {
                    meta.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), {
                      once: true,
                    });
                  });
                }
                return { s, i };
              },
            }),
          },
          metering: {
            ledger,
            accountId: `acc_c02_${failMode}`,
            estimatedTurnCostMicros: 100_000,
            costMicrosPer1kTokens: 500_000,
          },
        },
      });
      const thread = createByokConversation(svc, `e09_${failMode}`);
      const err = await svc
        .executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          operationId: opId,
          content: 'Trigger C02 exclusion across nested keys',
        })
        .catch((e: unknown) => e);

      if (failMode === 'timeout_step1') {
        expect(err).toBeInstanceOf(ConversationDomainError);
        expect((err as ConversationDomainError).code).toBe('TOOL_LOOP_TIMEOUT');
      } else {
        expect(err).toBeInstanceOf(InsufficientBalanceError);
      }

      // Held reservation stays locked in pending_remote_unknown (never released!)
      expect(ledger.getAccountSnapshot(`acc_c02_${failMode}`).reservedMicros).toBe(100_000);
      expect(
        svc.getConversation(thread.tenantId, thread.actorId, thread.conversationId)?.messages,
      ).toHaveLength(0);

      // Re-issuing a ticket for root, :s1, :tc0, AND nested :s1:tc0 MUST ALL throw stale_reconstruction
      const sampleCapture = {
        capturePoint: 'byok_sse_raw_bytes' as const,
        capturedBeforeSdkParse: true as const,
        rawPayloadSha256: sha256Hex('x'),
        rawByteLength: 1,
        canonicalArgsSha256: sha256Hex('{}'),
        rejectedInjections: [],
      };
      for (const excludedKey of [opId, `${opId}:s1`, `${opId}:tc0`, `${opId}:s1:tc0`]) {
        let reissueErr: unknown;
        try {
          ticketGuard.issueTicket({
            tenantId: thread.tenantId,
            runId: 'run_reissue',
            callId: 'call_reissue',
            operationId: excludedKey,
            toolName: 'work',
            targetResourceId: 'opp_ftl_001',
            evidenceVersion: 1,
            purpose: 'opportunity_verify_03',
            destination: 'internal_workspace_only',
            policyEpoch: 1,
            controlEpoch: 1,
            approvalRef: 'appr_test',
            rawCapture: sampleCapture,
            nowMs: Date.now(),
          });
        } catch (e) {
          reissueErr = e;
        }
        expect(reissueErr).toBeInstanceOf(G02TicketError);
        expect((reissueErr as G02TicketError).injectionClass).toBe('stale_reconstruction');
      }
    }

    // 5) AGY strict sandbox disabled invariant remains 100% intact
    {
      const svc = new ConversationService();
      const agyThread = svc.createConversation({
        tenantId: 'tenant_ftl_001',
        projectId: 'proj_ftl_001',
        actorId: 'actor_ftl_001',
        botId: 'bot_ftl_001',
        title: 'AGY blocked',
        executionMode: 'byos_internal_self_use',
        byosClient: 'agy',
      }).thread;
      await expect(
        svc.executeTurn({
          tenantId: agyThread.tenantId,
          actorId: agyThread.actorId,
          conversationId: agyThread.conversationId,
          content: 'Should fail AGY',
        }),
      ).rejects.toMatchObject({ code: 'AGY_STRICT_SANDBOX_DISABLED', status: 503 });
    }
  });

  it('E-10: commits real natural language reply cleanly when model finishes with stop and 0 tool calls', async () => {
    const svc = new ConversationService();
    svc.configureExecution({
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key-e10',
        transport: async () => makeTextStopSse(['Direct ', 'answer without tools.']),
      },
      formalToolLoop: {
        enabled: true,
        tools: {
          lookup: defineBoundedTool({
            description: 'Lookup',
            inputSchema: z.object({ id: z.string() }),
            execute: async ({ id }) => ({ id }),
          }),
        },
      },
    });
    const thread = createByokConversation(svc, 'e10');
    const res = await svc.executeTurn({
      tenantId: thread.tenantId,
      actorId: thread.actorId,
      conversationId: thread.conversationId,
      content: 'Say hello directly',
    });

    expect(res.assistantMessage.content).toBe('Direct answer without tools.');
    expect(res.receipt.modelCallsExecuted).toBe(1);
    expect(res.receipt.ticketId).toBeNull();
    expect(res.receipt.canonicalArgsSha256).toBeNull();
    expect(res.receipt.consumedTicketIds).toEqual([]);
    expect(res.receipt.executedToolNames).toEqual([]);

    // Also verify default fetch byte-tap fallback when byok.transport is omitted
    const fetchBytes = makeTextStopSse(['Default fetch reply']);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(Buffer.from(fetchBytes), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    try {
      const svcFetch = new ConversationService();
      svcFetch.configureExecution({
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-fetch',
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            lookup: defineBoundedTool({
              description: 'Lookup',
              inputSchema: z.object({ id: z.string() }),
              execute: async ({ id }) => ({ id }),
            }),
          },
        },
      });
      const tFetch = createByokConversation(svcFetch, 'e10_fetch');
      const rFetch = await svcFetch.executeTurn({
        tenantId: tFetch.tenantId,
        actorId: tFetch.actorId,
        conversationId: tFetch.conversationId,
        content: 'Use default fetch byte-tap',
      });
      expect(rFetch.assistantMessage.content).toBe('Default fetch reply');
      expect(rFetch.receipt.rawCaptureSha256).toBe(sha256Hex(fetchBytes));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('E-11: suppresses intermediate deltas, aborts commit when onOutputDelta returns false, and keeps live thread messages/version/auditEvents untouched on stageOnly failure', async () => {
    // Part 1: 2-step loop -> 0 deltas on Step 1, exactly 1 delta with final text after Step 2
    {
      const deltas: string[] = [];
      let step = 0;
      const svc = new ConversationService();
      svc.configureExecution({
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-e11-a',
          transport: async () => {
            step += 1;
            return step === 1
              ? makeToolCallStepSse([{ id: 'c_d1', name: 'lookup', args: { id: '1' } }])
              : makeTextStopSse(['Final ', 'verified answer']);
          },
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            lookup: defineBoundedTool({
              description: 'Lookup',
              inputSchema: z.object({ id: z.string() }),
              execute: async ({ id }) => {
                expect(deltas).toEqual([]); // 0 deltas emitted before final step!
                return { id };
              },
            }),
          },
        },
      });
      const thread = createByokConversation(svc, 'e11_a');
      await svc.executeTurn({
        tenantId: thread.tenantId,
        actorId: thread.actorId,
        conversationId: thread.conversationId,
        content: 'Verify delta suppression',
        onOutputDelta: (d) => {
          deltas.push(d);
          return true;
        },
      });
      expect(deltas).toEqual(['Final verified answer']);
    }

    // Part 2 & 3: onOutputDelta returns false + stageOnly: true -> 409 TURN_ABORTED, C02 locked,
    // AND live thread messages, version, and auditEvents are ALL 0-polluted
    {
      const ledger = new MeteringLedger();
      ledger.createAccount({
        accountId: 'acc_e11_b',
        tenantId: 'tenant_ftl_001',
        accountKind: 'byok_enterprise',
        currency: 'CNY',
        initialBalanceMicros: 300_000,
      });
      const ticketGuard = new TicketEgressGuard();
      const sinkAudits: ConversationAuditEvent[] = [];
      const svc = new ConversationService();
      svc.configureExecution({
        ticketGuard,
        onAuditEvent: (ev) => {
          sinkAudits.push(ev);
        },
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-e11-b',
          transport: async () => makeTextStopSse(['Should not commit']),
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            lookup: defineBoundedTool({
              description: 'Lookup',
              inputSchema: z.object({ id: z.string() }),
              execute: async ({ id }) => ({ id }),
            }),
          },
          metering: {
            ledger,
            accountId: 'acc_e11_b',
            estimatedTurnCostMicros: 100_000,
          },
        },
      });
      const thread = createByokConversation(svc, 'e11_b');
      const liveBefore = svc.getConversation(thread.tenantId, thread.actorId, thread.conversationId)!;
      const opId = 'op_e11_delta_false';

      await expect(
        svc.executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          operationId: opId,
          content: 'Drop downstream stream',
          stageOnly: true,
          onOutputDelta: () => false,
        }),
      ).rejects.toMatchObject({ code: 'TURN_ABORTED', status: 409 });

      const liveAfter = svc.getConversation(thread.tenantId, thread.actorId, thread.conversationId)!;
      expect(liveAfter.messages).toHaveLength(liveBefore.messages.length);
      expect(liveAfter.version).toBe(liveBefore.version);
      expect(liveAfter.auditEvents).toHaveLength(liveBefore.auditEvents.length);
      expect(sinkAudits.some((e) => e.action === 'turn_aborted')).toBe(true);
      expect(ledger.getAccountSnapshot('acc_e11_b').reservedMicros).toBe(100_000);
      expect(ticketGuard.isOperationExcluded(opId)).toBe(true);
    }
  });

  it('E-12: isolates per-turn byte-tap and loop state across concurrent interleaved conversations on one singleton', async () => {
    const svc = new ConversationService();
    const bytesA = makeTextStopSse(['Answer for Conversation ALPHA']);
    const bytesB = makeTextStopSse(['Answer for Conversation BETA']);
    let resolveA!: (v: Uint8Array) => void;
    let resolveB!: (v: Uint8Array) => void;
    const deferredA = new Promise<Uint8Array>((r) => {
      resolveA = r;
    });
    const deferredB = new Promise<Uint8Array>((r) => {
      resolveB = r;
    });

    svc.configureExecution({
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key-e12',
        transport: (req) => {
          const body = JSON.parse(new TextDecoder().decode(req.bodyBytes));
          const text = JSON.stringify(body.messages);
          return text.includes('ALPHA') ? deferredA : deferredB;
        },
      },
      formalToolLoop: {
        enabled: true,
        tools: {
          lookup: defineBoundedTool({
            description: 'Lookup',
            inputSchema: z.object({ id: z.string() }),
            execute: async ({ id }) => ({ id }),
          }),
        },
      },
    });

    const threadA = createByokConversation(svc, 'e12_alpha');
    const threadB = createByokConversation(svc, 'e12_beta');

    const pA = svc.executeTurn({
      tenantId: threadA.tenantId,
      actorId: threadA.actorId,
      conversationId: threadA.conversationId,
      content: 'Prompt ALPHA',
    });
    const pB = svc.executeTurn({
      tenantId: threadB.tenantId,
      actorId: threadB.actorId,
      conversationId: threadB.conversationId,
      content: 'Prompt BETA',
    });

    // Deliberately resolve B before A to verify per-turn closure isolation
    resolveB(bytesB);
    await new Promise((r) => setTimeout(r, 10));
    resolveA(bytesA);

    const [resA, resB] = await Promise.all([pA, pB]);
    expect(resA.assistantMessage.content).toBe('Answer for Conversation ALPHA');
    expect(resA.receipt.rawCaptureSha256).toBe(sha256Hex(bytesA));
    expect(resB.assistantMessage.content).toBe('Answer for Conversation BETA');
    expect(resB.receipt.rawCaptureSha256).toBe(sha256Hex(bytesB));
  });

  it('R2-G-S1-03: when formalToolLoop is enabled, executeTurn(n1x_vllm) fails closed (503) and sync appendTurn(byok/n1x_vllm) fails closed (400) with 0 egress and 0 runInOsSandbox calls', async () => {
    const sandboxAsyncSpy = vi.spyOn(sandboxRunner, 'runInOsSandbox');
    const sandboxSyncSpy = vi.spyOn(sandboxRunner, 'runInOsSandboxSync');
    const audits: ConversationAuditEvent[] = [];
    let n1xTransportCalls = 0;
    let byokSyncCalls = 0;
    let n1xSyncCalls = 0;

    const svc = new ConversationService();
    svc.configureExecution({
      onAuditEvent: (ev) => {
        audits.push(ev);
      },
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key-r2',
        syncTransport: () => {
          byokSyncCalls += 1;
          return makeTextStopSse(['never']);
        },
      },
      n1xVllm: {
        endpointUrl: 'http://127.0.0.1:8000/v1/chat/completions',
        serverToolParserName: 'qwen3_hermes_tool_parser',
        transport: async () => {
          n1xTransportCalls += 1;
          return Buffer.from('{}', 'utf8');
        },
        syncTransport: () => {
          n1xSyncCalls += 1;
          return Buffer.from('{}', 'utf8');
        },
      },
      formalToolLoop: {
        enabled: true,
        tools: {
          lookup: defineBoundedTool({
            description: 'Lookup',
            inputSchema: z.object({ id: z.string() }),
            execute: async ({ id }) => ({ id }),
          }),
        },
      },
    });

    const n1xThread = svc.createConversation({
      conversationId: 'conv_r2_n1x',
      tenantId: 'tenant_ftl_001',
      projectId: 'proj_ftl_001',
      actorId: 'actor_ftl_001',
      botId: 'bot_ftl_001',
      title: 'N1X fail-closed under PR-0a',
      executionMode: 'n1x_vllm',
    }).thread;

    // 1) Async executeTurn on N1X must fail closed with N1X_FORMAL_LOOP_NOT_WIRED (503)
    await expect(
      svc.executeTurn({
        tenantId: n1xThread.tenantId,
        actorId: n1xThread.actorId,
        conversationId: n1xThread.conversationId,
        content: 'Attempt N1X while PR-0a enabled',
      }),
    ).rejects.toMatchObject({ code: 'N1X_FORMAL_LOOP_NOT_WIRED', status: 503 });

    // 2) Sync appendTurn on N1X must fail closed with ASYNC_TOOL_LOOP_REQUIRED (400)
    expect(() =>
      svc.appendTurn({
        tenantId: n1xThread.tenantId,
        actorId: n1xThread.actorId,
        conversationId: n1xThread.conversationId,
        content: 'Sync N1X while enabled',
      }),
    ).toThrow(expect.objectContaining({ code: 'ASYNC_TOOL_LOOP_REQUIRED', status: 400 }));

    // 3) Sync appendTurn on BYOK must fail closed with ASYNC_TOOL_LOOP_REQUIRED (400)
    const byokThread = createByokConversation(svc, 'r2_sync_byok');
    expect(() =>
      svc.appendTurn({
        tenantId: byokThread.tenantId,
        actorId: byokThread.actorId,
        conversationId: byokThread.conversationId,
        content: 'Sync BYOK while enabled',
      }),
    ).toThrow(expect.objectContaining({ code: 'ASYNC_TOOL_LOOP_REQUIRED', status: 400 }));

    expect(n1xTransportCalls).toBe(0);
    expect(byokSyncCalls).toBe(0);
    expect(n1xSyncCalls).toBe(0);
    expect(sandboxAsyncSpy).not.toHaveBeenCalled();
    expect(sandboxSyncSpy).not.toHaveBeenCalled();
    expect(audits.filter((e) => e.action === 'turn_failed').length).toBeGreaterThanOrEqual(3);

    sandboxAsyncSpy.mockRestore();
    sandboxSyncSpy.mockRestore();
  });

  it('PR52-N-S1-01: fails closed on abnormal finish_reason (length, content_filter, omitted finish_reason) with 0 commit, 0 delta, C02 lock & turn_failed', async () => {
    const cases: Array<{ label: string; finishReason?: string | null }> = [
      { label: 'length', finishReason: 'length' },
      { label: 'content_filter', finishReason: 'content_filter' },
      { label: 'omitted_done_only', finishReason: null },
    ];
    for (const c of cases) {
      const ledger = new MeteringLedger();
      ledger.createAccount({
        accountId: `acc_fr_${c.label}`,
        tenantId: 'tenant_ftl_001',
        accountKind: 'byok_enterprise',
        currency: 'CNY',
        initialBalanceMicros: 300_000,
      });
      const ticketGuard = new TicketEgressGuard();
      const audits: ConversationAuditEvent[] = [];
      const deltas: string[] = [];
      const opId = `op_fr_${c.label}`;
      const payload = sseBytes([
        {
          seq: 0,
          choices: [
            {
              delta: { content: 'Truncated partial draft...' },
              ...(c.finishReason ? { finish_reason: c.finishReason } : {}),
            },
          ],
        },
      ]);

      const svc = new ConversationService();
      svc.configureExecution({
        ticketGuard,
        onAuditEvent: (ev) => {
          audits.push(ev);
        },
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-fr',
          transport: async () => payload,
        },
        formalToolLoop: {
          enabled: true,
          maxSteps: 4,
          tools: {
            lookup: defineBoundedTool({
              description: 'Lookup',
              inputSchema: z.object({ id: z.string() }),
              execute: async ({ id }) => ({ id }),
            }),
          },
          metering: {
            ledger,
            accountId: `acc_fr_${c.label}`,
            estimatedTurnCostMicros: 100_000,
          },
        },
      });

      const thread = createByokConversation(svc, `fr_${c.label}`);
      await expect(
        svc.executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          operationId: opId,
          content: 'Generate complete answer',
          onOutputDelta: (d) => {
            deltas.push(d);
            return true;
          },
        }),
      ).rejects.toMatchObject({ code: 'FORMAL_TOOL_LOOP_FAILED', status: 503 });

      expect(deltas).toEqual([]);
      expect(
        svc.getConversation(thread.tenantId, thread.actorId, thread.conversationId)?.messages,
      ).toHaveLength(0);
      expect(audits.some((e) => e.action === 'turn_failed')).toBe(true);
      expect(ticketGuard.isOperationExcluded(opId)).toBe(true);
      const snap = ledger.getAccountSnapshot(`acc_fr_${c.label}`);
      expect(snap.reservedMicros).toBe(100_000);
      const auditEntries = ledger.getAuditLog();
      expect(auditEntries.some((a) => a.eventType === 'metering.pending_remote_unknown')).toBe(true);
    }
  });

  it('PR52-N-S1-02 + PR52-G-S1-02: catches synchronous throw in onOutputDelta (0-tool direct & multi-step) with TURN_ABORTED (409), pending_remote_unknown (0 orphan reserved), turn_aborted & full root/:s1/:tc0 exclusion', async () => {
    const sampleCapture = {
      capturePoint: 'byok_sse_raw_bytes' as const,
      capturedBeforeSdkParse: true as const,
      rawPayloadSha256: sha256Hex('delta_throw'),
      rawByteLength: 11,
      canonicalArgsSha256: sha256Hex('{}'),
      rejectedInjections: [],
    };

    for (const mode of ['direct_stop', 'multi_step'] as const) {
      const ledger = new MeteringLedger();
      ledger.createAccount({
        accountId: `acc_dthrow_${mode}`,
        tenantId: 'tenant_ftl_001',
        accountKind: 'byok_enterprise',
        currency: 'CNY',
        initialBalanceMicros: 400_000,
      });
      const ticketGuard = new TicketEgressGuard();
      const audits: ConversationAuditEvent[] = [];
      const opId = `op_dthrow_${mode}`;
      let step = 0;

      const svc = new ConversationService();
      svc.configureExecution({
        ticketGuard,
        onAuditEvent: (ev) => {
          audits.push(ev);
        },
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-dthrow',
          transport: async () => {
            step += 1;
            if (mode === 'multi_step' && step === 1) {
              return makeToolCallStepSse([
                { id: 'c_dt_0', name: 'work', args: { k: 0 } },
                { id: 'c_dt_1', name: 'work', args: { k: 1 } },
              ]);
            }
            return makeTextStopSse(['Final text that triggers delta throw']);
          },
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            work: defineBoundedTool({
              description: 'Work',
              inputSchema: z.object({ k: z.number() }),
              execute: async ({ k }) => ({ k }),
            }),
          },
          metering: {
            ledger,
            accountId: `acc_dthrow_${mode}`,
            estimatedTurnCostMicros: 120_000,
          },
        },
      });

      const thread = createByokConversation(svc, `dthrow_${mode}`);
      await expect(
        svc.executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          operationId: opId,
          content: 'Trigger synchronous onOutputDelta error',
          onOutputDelta: () => {
            throw new Error('SSE sink closed abruptly');
          },
        }),
      ).rejects.toMatchObject({ code: 'TURN_ABORTED', status: 409 });

      expect(
        svc.getConversation(thread.tenantId, thread.actorId, thread.conversationId)?.messages,
      ).toHaveLength(0);
      expect(audits.some((e) => e.action === 'turn_aborted')).toBe(true);
      expect(ledger.getAccountSnapshot(`acc_dthrow_${mode}`).reservedMicros).toBe(120_000);
      expect(
        ledger.getAuditLog().some((a) => a.eventType === 'metering.pending_remote_unknown'),
      ).toBe(true);

      const expectedKeys =
        mode === 'multi_step' ? [opId, `${opId}:s1`, `${opId}:tc0`] : [opId];
      for (const excludedKey of expectedKeys) {
        let reissueErr: unknown;
        try {
          ticketGuard.issueTicket({
            tenantId: thread.tenantId,
            runId: 'run_reissue_dt',
            callId: 'call_reissue_dt',
            operationId: excludedKey,
            toolName: 'work',
            targetResourceId: 'opp_ftl_001',
            evidenceVersion: 1,
            purpose: 'opportunity_verify_03',
            destination: 'internal_workspace_only',
            policyEpoch: 1,
            controlEpoch: 1,
            approvalRef: 'appr_dt',
            rawCapture: sampleCapture,
            nowMs: Date.now(),
          });
        } catch (e) {
          reissueErr = e;
        }
        expect(reissueErr).toBeInstanceOf(G02TicketError);
        expect((reissueErr as G02TicketError).injectionClass).toBe('stale_reconstruction');
      }
    }
  });

  it('PR52-N-S1-03: excludes root operationId and :s1 on commitTurnResultAsync AUDIT_PERSISTENCE_FAILED and CONVERSATION_VERSION_CONFLICT', async () => {
    const sampleCapture = {
      capturePoint: 'byok_sse_raw_bytes' as const,
      capturedBeforeSdkParse: true as const,
      rawPayloadSha256: sha256Hex('commit_fail'),
      rawByteLength: 11,
      canonicalArgsSha256: sha256Hex('{}'),
      rejectedInjections: [],
    };

    for (const failKind of ['audit_fail', 'version_conflict'] as const) {
      const ticketGuard = new TicketEgressGuard();
      const audits: ConversationAuditEvent[] = [];
      const opId = `op_cfail_${failKind}`;
      let step = 0;

      const svc = new ConversationService();
      svc.configureExecution({
        ticketGuard,
        onAuditEvent: (ev) => {
          audits.push(ev);
          if (ev.action === 'turn_executed') {
            if (failKind === 'audit_fail') {
              throw new Error('PG commit write failed');
            }
            throw new ConversationDomainError(
              'CONVERSATION_VERSION_CONFLICT',
              'Version bumped during commit',
              409,
            );
          }
        },
        byok: {
          endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
          apiKey: 'test-key-cfail',
          transport: async () => {
            step += 1;
            if (step === 1) {
              return makeToolCallStepSse([
                { id: 'c_cf_0', name: 'work', args: { k: 0 } },
                { id: 'c_cf_1', name: 'work', args: { k: 1 } },
              ]);
            }
            return makeTextStopSse(['Answer before commit failure']);
          },
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            work: defineBoundedTool({
              description: 'Work',
              inputSchema: z.object({ k: z.number() }),
              execute: async ({ k }) => ({ k }),
            }),
          },
        },
      });

      const thread = createByokConversation(svc, `cfail_${failKind}`);
      await expect(
        svc.executeTurn({
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          conversationId: thread.conversationId,
          operationId: opId,
          content: 'Execute 2 tools then fail commit',
        }),
      ).rejects.toMatchObject({
        code: failKind === 'audit_fail' ? 'AUDIT_PERSISTENCE_FAILED' : 'CONVERSATION_VERSION_CONFLICT',
      });

      expect(ticketGuard.isOperationExcluded(opId)).toBe(true);
      expect(ticketGuard.isOperationExcluded(`${opId}:s1`)).toBe(true);
      if (failKind === 'version_conflict') {
        expect(audits.some((e) => e.action === 'turn_failed')).toBe(true);
      }

      for (const excludedKey of [opId, `${opId}:s1`]) {
        let reissueErr: unknown;
        try {
          ticketGuard.issueTicket({
            tenantId: thread.tenantId,
            runId: 'run_reissue_cf',
            callId: 'call_reissue_cf',
            operationId: excludedKey,
            toolName: 'work',
            targetResourceId: 'opp_ftl_001',
            evidenceVersion: 1,
            purpose: 'opportunity_verify_03',
            destination: 'internal_workspace_only',
            policyEpoch: 1,
            controlEpoch: 1,
            approvalRef: 'appr_cf',
            rawCapture: sampleCapture,
            nowMs: Date.now(),
          });
        } catch (e) {
          reissueErr = e;
        }
        expect(reissueErr).toBeInstanceOf(G02TicketError);
        expect((reissueErr as G02TicketError).injectionClass).toBe('stale_reconstruction');
      }
    }
  });

  it('PR52-G-S1-01: verifies ticket against rawParsedArgs when Zod strips extra keys or injects defaults', async () => {
    const seenInputs: Array<Record<string, unknown>> = [];
    let step = 0;
    const svc = new ConversationService();
    svc.configureExecution({
      byok: {
        endpointUrl: 'https://byok.test.invalid/v1/chat/completions',
        apiKey: 'test-key-zod',
        transport: async () => {
          step += 1;
          if (step === 1) {
            return makeToolCallStepSse([
              { id: 'c_strip', name: 'lookup_strip', args: { id: 'abc', extra: 'strip-me' } },
              { id: 'c_def', name: 'lookup_default', args: { id: 'abc' } },
            ]);
          }
          return makeTextStopSse(['Both stripped and defaulted tool calls succeeded.'], {
            usage: { prompt_tokens: -99, completion_tokens: 12 }, // also tests PR52-N-S2-01 negative token clamp
          });
        },
      },
      formalToolLoop: {
        enabled: true,
        tools: {
          lookup_strip: defineBoundedTool({
            description: 'Strips unknown keys via Zod object',
            inputSchema: z.object({ id: z.string() }),
            execute: async (input) => {
              seenInputs.push(input as Record<string, unknown>);
              return { ok: true, id: input.id };
            },
          }),
          lookup_default: defineBoundedTool({
            description: 'Injects default limit=10 via Zod',
            inputSchema: z.object({ id: z.string(), limit: z.number().default(10) }),
            execute: async (input) => {
              seenInputs.push(input as Record<string, unknown>);
              return { ok: true, id: input.id, limit: input.limit };
            },
          }),
        },
      },
    });

    const thread = createByokConversation(svc, 'zod_args');
    const res = await svc.executeTurn({
      tenantId: thread.tenantId,
      actorId: thread.actorId,
      conversationId: thread.conversationId,
      content: 'Call tools with extra key and omitted default',
    });

    expect(seenInputs).toEqual([
      { id: 'abc' },
      { id: 'abc', limit: 10 },
    ]);
    expect(res.assistantMessage.content).toBe('Both stripped and defaulted tool calls succeeded.');
    expect(res.receipt.consumedTicketIds).toHaveLength(2);
    expect(res.receipt.inputTokens).toBe(0);
    expect(res.receipt.outputTokens).toBe(12);
  });

  it('PR52-G-S1-03: never routes syncTransport wrapper into formalToolLoop and uses real fetch with multi-step messages+tools', async () => {
    let syncCalls = 0;
    const fetchBodies: Array<Record<string, unknown>> = [];
    let fetchStep = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      fetchStep += 1;
      fetchBodies.push(JSON.parse(Buffer.from(init?.body as Uint8Array).toString('utf8')));
      const payload =
        fetchStep === 1
          ? makeToolCallStepSse([{ id: 'c_f1', name: 'lookup', args: { id: '42' } }])
          : makeTextStopSse(['Fetched multi-step final answer.']);
      return new Response(Buffer.from(payload), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    try {
      const svc = new ConversationService();
      svc.configureExecution({
        byok: {
          endpointUrl: 'https://byok.real.invalid/v1/chat/completions',
          apiKey: 'test-key-real-fetch',
          syncTransport: () => {
            syncCalls += 1;
            return makeTextStopSse(['stale sync transport should never run']);
          },
        },
        formalToolLoop: {
          enabled: true,
          tools: {
            lookup: defineBoundedTool({
              description: 'Lookup item',
              inputSchema: z.object({ id: z.string() }),
              execute: async ({ id }) => ({ id, status: 'verified' }),
            }),
          },
        },
      });

      const thread = createByokConversation(svc, 'no_sync_wrap');
      const res = await svc.executeTurn({
        tenantId: thread.tenantId,
        actorId: thread.actorId,
        conversationId: thread.conversationId,
        content: 'Run 2-step loop over fetch ignoring syncTransport',
      });

      expect(syncCalls).toBe(0);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const step2Messages = fetchBodies[1]?.messages as Array<Record<string, unknown>>;
      expect(step2Messages.some((m) => m.role === 'tool' && m.tool_call_id === 'c_f1')).toBe(true);
      expect(res.assistantMessage.content).toBe('Fetched multi-step final answer.');
      expect(res.receipt.modelCallsExecuted).toBe(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
