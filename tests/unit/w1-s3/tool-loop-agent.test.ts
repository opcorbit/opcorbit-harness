import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineBoundedTool, runBoundedToolLoop } from '@/worker/tool-loop-agent';

function makeUsage(inputTotal: number, outputTotal: number) {
  return {
    inputTokens: {
      total: inputTotal,
      noCache: inputTotal,
      cacheRead: 0,
      cacheWrite: 0,
    },
    outputTokens: {
      total: outputTotal,
      text: outputTotal,
      reasoning: 0,
    },
  };
}

describe('AI SDK 7 ToolLoopAgent Bounded Adapter (#01, #08, #09, US-027/109)', () => {
  it('completes a mandatory 2-round tool round-trip returning requestIds, toolCallIds, stopReason, and usage receipt', async () => {
    let stepCalls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return {
            content: [
              {
                type: 'tool-call',
                toolCallId: 'call_round1_lookup',
                toolName: 'lookup_opportunity',
                input: JSON.stringify({ opportunityId: 'opp_001' }),
              },
            ],
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage: makeUsage(120, 30),
            warnings: [],
            response: {
              id: 'resp_step_001',
              modelId: 'mock-v4',
              timestamp: new Date(),
            },
          };
        }
        if (stepCalls === 2) {
          return {
            content: [
              {
                type: 'tool-call',
                toolCallId: 'call_round2_verify',
                toolName: 'verify_evidence',
                input: JSON.stringify({ digest: 'sha256_opp_001' }),
              },
            ],
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage: makeUsage(180, 40),
            warnings: [],
            response: {
              id: 'resp_step_002',
              modelId: 'mock-v4',
              timestamp: new Date(),
            },
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: 'Opportunity opp_001 verified across 2 tool rounds.',
            },
          ],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: makeUsage(220, 50),
          warnings: [],
          response: {
            id: 'resp_step_003',
            modelId: 'mock-v4',
            timestamp: new Date(),
          },
        };
      },
    });

    const result = await runBoundedToolLoop({
      runId: 'run_loop_2round_01',
      executionId: 'exec_loop_2round_01',
      model,
      prompt: 'Verify opportunity opp_001',
      maxSteps: 5,
      timeoutMs: 10_000,
      tools: {
        lookup_opportunity: defineBoundedTool({
          description: 'Lookup opportunity record',
          inputSchema: z.object({ opportunityId: z.string() }),
          execute: async ({ opportunityId }) => ({
            opportunityId,
            digest: 'sha256_opp_001',
          }),
        }),
        verify_evidence: defineBoundedTool({
          description: 'Verify evidence digest',
          inputSchema: z.object({ digest: z.string() }),
          execute: async ({ digest }) => ({ digest, valid: true }),
        }),
      },
    });

    expect(result.ok).toBe(true);
    expect(result.stopReason).toBe('completed');
    expect(result.stepCount).toBe(3);
    expect(result.requestIds).toEqual([
      'resp_step_001',
      'resp_step_002',
      'resp_step_003',
    ]);
    expect(result.toolCallIds).toEqual([
      'call_round1_lookup',
      'call_round2_verify',
    ]);
    expect(result.executedTools).toHaveLength(2);
    expect(result.deniedTools).toHaveLength(0);
    expect(result.usage.inputTokens).toBe(520);
    expect(result.usage.outputTokens).toBe(120);
    expect(result.outputDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects same-round 2nd tool over-limit BEFORE execution (#09)', async () => {
    let tool1Executions = 0;
    let tool2Executions = 0;

    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call_same_round_1',
            toolName: 'chargeable_tool',
            input: JSON.stringify({ step: 1 }),
          },
          {
            type: 'tool-call',
            toolCallId: 'call_same_round_2',
            toolName: 'chargeable_tool',
            input: JSON.stringify({ step: 2 }),
          },
        ],
        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
        usage: makeUsage(100, 25),
        warnings: [],
        response: {
          id: 'resp_quota_01',
          modelId: 'mock-v4',
          timestamp: new Date(),
        },
      }),
    });

    let remainingQuota = 1;
    const result = await runBoundedToolLoop({
      runId: 'run_quota_same_round',
      executionId: 'exec_quota_same_round',
      model,
      prompt: 'Execute two tools in the same round',
      maxSteps: 4,
      timeoutMs: 10_000,
      beforeToolExecute: () => {
        if (remainingQuota <= 0) {
          return {
            allowed: false,
            code: 'quota_exceeded',
            reason: 'Per-run tool quota exhausted before 2nd tool in same round',
          };
        }
        remainingQuota -= 1;
        return { allowed: true };
      },
      tools: {
        chargeable_tool: defineBoundedTool({
          description: 'Metered tool',
          inputSchema: z.object({ step: z.number() }),
          execute: async ({ step }) => {
            if (step === 1) tool1Executions += 1;
            if (step === 2) tool2Executions += 1;
            return { ok: true, step };
          },
        }),
      },
    });

    expect(tool1Executions).toBe(1);
    expect(tool2Executions).toBe(0);
    expect(result.ok).toBe(false);
    expect(result.stopReason).toBe('budget_exhausted');
    expect(result.deniedTools).toHaveLength(1);
    expect(result.deniedTools[0]?.toolCallId).toBe('call_same_round_2');
    expect(result.deniedTools[0]?.code).toBe('quota_exceeded');
  });

  it('rejects post-revoke 2nd tool synchronously BEFORE execution (C01)', async () => {
    let revoked = false;
    let tool2Executions = 0;

    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call_rev_1',
            toolName: 'step_tool',
            input: JSON.stringify({ n: 1 }),
          },
          {
            type: 'tool-call',
            toolCallId: 'call_rev_2',
            toolName: 'step_tool',
            input: JSON.stringify({ n: 2 }),
          },
        ],
        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
        usage: makeUsage(80, 20),
        warnings: [],
      }),
    });

    const result = await runBoundedToolLoop({
      runId: 'run_post_revoke_01',
      executionId: 'exec_post_revoke_01',
      model,
      prompt: 'Run tools until revoked',
      maxSteps: 4,
      timeoutMs: 10_000,
      checkRevocationSync: () => ({
        revoked,
        reason: revoked ? 'Control epoch bumped mid-round' : undefined,
      }),
      tools: {
        step_tool: defineBoundedTool({
          description: 'Step tool',
          inputSchema: z.object({ n: z.number() }),
          execute: async ({ n }) => {
            if (n === 1) {
              revoked = true; // Simulate out-of-loop revocation right after tool 1
            } else {
              tool2Executions += 1;
            }
            return { n };
          },
        }),
      },
    });

    expect(tool2Executions).toBe(0);
    expect(result.ok).toBe(false);
    expect(result.stopReason).toBe('revoked_by_control_epoch');
    expect(result.deniedTools[0]?.toolCallId).toBe('call_rev_2');
  });

  it('never marks maxSteps exhaustion as success (#08)', async () => {
    let callNum = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        callNum += 1;
        return {
          content: [
            {
              type: 'tool-call',
              toolCallId: `call_inf_${callNum}`,
              toolName: 'ping',
              input: JSON.stringify({ n: callNum }),
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
          usage: makeUsage(40, 10),
          warnings: [],
        };
      },
    });

    const result = await runBoundedToolLoop({
      runId: 'run_maxsteps_01',
      executionId: 'exec_maxsteps_01',
      model,
      prompt: 'Loop forever',
      maxSteps: 2,
      timeoutMs: 10_000,
      tools: {
        ping: defineBoundedTool({
          description: 'Ping',
          inputSchema: z.object({ n: z.number() }),
          execute: async ({ n }) => ({ pong: n }),
        }),
      },
    });

    expect(result.ok).toBe(false);
    expect(result.stopReason).toBe('step_limit_reached');
    expect(result.stepCount).toBe(2);
    expect(result.outputDigest).toBeNull();
  });

  it('never marks timeoutMs expiry as success (#08)', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async ({ abortSignal }) =>
        new Promise((_, reject) => {
          const onAbort = () => reject(abortSignal?.reason ?? new Error('aborted'));
          if (abortSignal?.aborted) {
            onAbort();
            return;
          }
          abortSignal?.addEventListener('abort', onAbort, { once: true });
        }),
    });

    const result = await runBoundedToolLoop({
      runId: 'run_timeout_01',
      executionId: 'exec_timeout_01',
      model,
      prompt: 'Hang indefinitely',
      maxSteps: 2,
      timeoutMs: 60,
      tools: {},
    });

    expect(result.ok).toBe(false);
    expect(result.stopReason).toBe('timeout');
    expect(result.outputDigest).toBeNull();
  });
});
