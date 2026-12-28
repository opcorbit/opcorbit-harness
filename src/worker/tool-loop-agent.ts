import { createHash } from 'node:crypto';
import {
  ToolLoopAgent,
  stepCountIs,
  tool,
  type LanguageModel,
  type ToolSet,
} from 'ai';
import type { z } from 'zod';

export type BoundedToolLoopStopReason =
  | 'completed'
  | 'revoked_by_control_epoch'
  | 'step_limit_reached'
  | 'timeout'
  | 'budget_exhausted'
  | 'unauthorized_tool'
  | 'provider_error';

export type ToolPreCheckDenyCode =
  | 'quota_exceeded'
  | 'revoked'
  | 'unauthorized'
  | 'policy_denied';

export interface ToolPreCheckContext {
  runId: string;
  executionId: string;
  stepIndex: number;
  callIndexInRun: number;
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export type ToolPreCheckDecision =
  | { allowed: true }
  | {
      allowed: false;
      code: ToolPreCheckDenyCode;
      reason: string;
    };

export interface SyncRevocationCheckResult {
  revoked: boolean;
  heartbeatExpired?: boolean;
  reason?: string;
}

export interface BoundedToolDefinition<
  TSchema extends z.ZodTypeAny = z.ZodTypeAny,
  TOutput = unknown,
> {
  description: string;
  inputSchema: TSchema;
  execute: (
    input: z.infer<TSchema>,
    meta: { toolCallId: string; abortSignal?: AbortSignal },
  ) => Promise<TOutput> | TOutput;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyBoundedToolDefinition = BoundedToolDefinition<any, any>;

export function defineBoundedTool<
  TSchema extends z.ZodTypeAny,
  TOutput,
>(
  def: BoundedToolDefinition<TSchema, TOutput>,
): BoundedToolDefinition<TSchema, TOutput> {
  return def;
}

export interface ExecutedToolRecord {
  toolCallId: string;
  toolName: string;
  stepIndex: number;
  durationMs: number;
}

export interface DeniedToolRecord {
  toolCallId: string;
  toolName: string;
  code: ToolPreCheckDenyCode;
  reason: string;
}

export interface BoundedToolLoopUsageReceipt {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface BoundedToolLoopResult {
  ok: boolean;
  runId: string;
  executionId: string;
  stopReason: BoundedToolLoopStopReason;
  finishReason: string | null;
  text: string;
  outputDigest: string | null;
  stepCount: number;
  requestIds: string[];
  toolCallIds: string[];
  executedTools: ExecutedToolRecord[];
  deniedTools: DeniedToolRecord[];
  usage: BoundedToolLoopUsageReceipt;
  errorMessage?: string;
}

export interface RunBoundedToolLoopOptions {
  runId: string;
  executionId: string;
  model: LanguageModel;
  instructions?: string;
  prompt: string;
  tools: Record<string, AnyBoundedToolDefinition>;
  maxSteps: number;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  beforeToolExecute?: (
    ctx: ToolPreCheckContext,
  ) => Promise<ToolPreCheckDecision> | ToolPreCheckDecision;
  checkRevocationSync?: () => SyncRevocationCheckResult;
}

class ToolLoopAbortReason extends Error {
  readonly stopReason: BoundedToolLoopStopReason;

  constructor(stopReason: BoundedToolLoopStopReason, message: string) {
    super(message);
    this.name = 'ToolLoopAbortReason';
    this.stopReason = stopReason;
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function mapDenyCodeToStopReason(
  code: ToolPreCheckDenyCode,
): BoundedToolLoopStopReason {
  switch (code) {
    case 'revoked':
      return 'revoked_by_control_epoch';
    case 'quota_exceeded':
      return 'budget_exhausted';
    case 'unauthorized':
    case 'policy_denied':
      return 'unauthorized_tool';
  }
}

/**
 * Bounded native TypeScript ToolLoopAgent adapter built on Vercel AI SDK 7 (`ai@7.1.21`).
 *
 * Security & Governance Guarantees:
 * - Strictly serial tool execution (`toolCallConcurrency: 1`, `maxRetries: 0`) so
 *   per-tool pre-execution authorization & quota checks block the 2nd tool in the
 *   same round BEFORE execution (`#09`).
 * - Hard step bound (`stepCountIs(maxSteps)`) and wall-clock timeout (`timeoutMs`)
 *   that NEVER classify step-limit exhaustion or timeout as success (`#08`).
 * - Synchronous out-of-loop revocation check before every tool execution (`C01`).
 * - Returns deterministic audit receipt with all request IDs, tool call IDs,
 *   executed/denied tools, stop reason, and usage counters (`US-027/109`, `#01`).
 */
export async function runBoundedToolLoop(
  options: RunBoundedToolLoopOptions,
): Promise<BoundedToolLoopResult> {
  if (!Number.isInteger(options.maxSteps) || options.maxSteps < 1 || options.maxSteps > 16) {
    throw new Error('maxSteps must be an integer between 1 and 16');
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error('timeoutMs must be a positive number');
  }

  const abortController = new AbortController();
  let forcedStopReason: BoundedToolLoopStopReason | null = null;
  let forcedErrorMessage: string | undefined;

  const triggerAbort = (reason: BoundedToolLoopStopReason, message: string) => {
    if (!forcedStopReason) {
      forcedStopReason = reason;
      forcedErrorMessage = message;
    }
    if (!abortController.signal.aborted) {
      abortController.abort(new ToolLoopAbortReason(reason, message));
    }
  };

  const onExternalAbort = () => {
    triggerAbort(
      'revoked_by_control_epoch',
      'External abort signal triggered revocation',
    );
  };

  if (options.abortSignal) {
    if (options.abortSignal.aborted) {
      onExternalAbort();
    } else {
      options.abortSignal.addEventListener('abort', onExternalAbort, {
        once: true,
      });
    }
  }

  const timeoutTimer = setTimeout(() => {
    triggerAbort('timeout', `ToolLoopAgent exceeded timeoutMs (${options.timeoutMs}ms)`);
  }, options.timeoutMs);

  let currentStepIndex = 0;
  let callIndexInRun = 0;
  const requestIds: string[] = [];
  const toolCallIds: string[] = [];
  const executedTools: ExecutedToolRecord[] = [];
  const deniedTools: DeniedToolRecord[] = [];
  let accumulatedInputTokens = 0;
  let accumulatedOutputTokens = 0;

  // Wrap every tool with pre-execution revocation + authorization/quota gate
  const wrappedTools: ToolSet = {};
  for (const [toolName, def] of Object.entries(options.tools)) {
    wrappedTools[toolName] = tool({
      description: def.description,
      inputSchema: def.inputSchema,
      execute: async (input, execOptions) => {
        const toolCallId = execOptions.toolCallId;

        if (abortController.signal.aborted) {
          throw (
            abortController.signal.reason ??
            new ToolLoopAbortReason(
              forcedStopReason ?? 'revoked_by_control_epoch',
              'Execution already aborted prior to tool invocation',
            )
          );
        }

        // Synchronous out-of-event-loop revocation check (C01)
        if (options.checkRevocationSync) {
          const rev = options.checkRevocationSync();
          if (rev.revoked || rev.heartbeatExpired) {
            const reason =
              rev.reason ??
              (rev.heartbeatExpired
                ? 'Control-plane heartbeat expired (fail-closed)'
                : 'Revoked by control epoch');
            deniedTools.push({
              toolCallId,
              toolName,
              code: 'revoked',
              reason,
            });
            triggerAbort('revoked_by_control_epoch', reason);
            throw new ToolLoopAbortReason('revoked_by_control_epoch', reason);
          }
        }

        // Pre-execution authorization & quota gate (#09)
        if (options.beforeToolExecute) {
          const decision = await options.beforeToolExecute({
            runId: options.runId,
            executionId: options.executionId,
            stepIndex: currentStepIndex,
            callIndexInRun,
            toolCallId,
            toolName,
            input,
          });
          if (!decision.allowed) {
            deniedTools.push({
              toolCallId,
              toolName,
              code: decision.code,
              reason: decision.reason,
            });
            const mappedStop = mapDenyCodeToStopReason(decision.code);
            triggerAbort(mappedStop, decision.reason);
            throw new ToolLoopAbortReason(mappedStop, decision.reason);
          }
        }

        callIndexInRun += 1;
        toolCallIds.push(toolCallId);
        const startedAt = Date.now();
        const output = await def.execute(input, {
          toolCallId,
          abortSignal: abortController.signal,
        });
        executedTools.push({
          toolCallId,
          toolName,
          stepIndex: currentStepIndex,
          durationMs: Date.now() - startedAt,
        });
        return output;
      },
    });
  }

  try {
    // Check pre-flight revocation before hitting the model at all
    if (options.checkRevocationSync) {
      const rev = options.checkRevocationSync();
      if (rev.revoked || rev.heartbeatExpired) {
        const reason =
          rev.reason ??
          (rev.heartbeatExpired
            ? 'Control-plane heartbeat expired (fail-closed)'
            : 'Revoked before step 0');
        triggerAbort('revoked_by_control_epoch', reason);
        return {
          ok: false,
          runId: options.runId,
          executionId: options.executionId,
          stopReason: 'revoked_by_control_epoch',
          finishReason: null,
          text: '',
          outputDigest: null,
          stepCount: 0,
          requestIds,
          toolCallIds,
          executedTools,
          deniedTools,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          errorMessage: reason,
        };
      }
    }

    const agent = new ToolLoopAgent({
      id: `opcorbit-${options.runId}`,
      model: options.model,
      instructions: options.instructions,
      tools: wrappedTools,
      maxRetries: 0,
      toolCallConcurrency: 1,
      stopWhen: stepCountIs(options.maxSteps),
    });

    const result = await agent.generate({
      prompt: options.prompt,
      abortSignal: abortController.signal,
      onStepFinish: (step) => {
        currentStepIndex += 1;
        if (step.response?.id) {
          requestIds.push(step.response.id);
        }
        const stepInput = step.usage?.inputTokens ?? 0;
        const stepOutput = step.usage?.outputTokens ?? 0;
        accumulatedInputTokens += stepInput;
        accumulatedOutputTokens += stepOutput;
      },
    });

    const usageInput = result.usage?.inputTokens ?? accumulatedInputTokens;
    const usageOutput = result.usage?.outputTokens ?? accumulatedOutputTokens;
    const usageTotal = result.usage?.totalTokens ?? usageInput + usageOutput;

    // Ensure forced abort or denied tool NEVER reports success
    if (forcedStopReason) {
      return {
        ok: false,
        runId: options.runId,
        executionId: options.executionId,
        stopReason: forcedStopReason,
        finishReason: result.finishReason,
        text: '',
        outputDigest: null,
        stepCount: result.steps.length,
        requestIds,
        toolCallIds,
        executedTools,
        deniedTools,
        usage: {
          inputTokens: usageInput,
          outputTokens: usageOutput,
          totalTokens: usageTotal,
        },
        errorMessage: forcedErrorMessage,
      };
    }

    // #08: Never mark step-limit exhaustion as success!
    const stoppedByCondition =
      result.stoppedBy !== undefined &&
      typeof result.stoppedBy === 'object' &&
      result.stoppedBy !== null &&
      'type' in result.stoppedBy &&
      (result.stoppedBy as { type: string }).type === 'stop-condition';

    const hitStepLimit =
      stoppedByCondition ||
      result.finishReason === 'tool-calls' ||
      (result.steps.length >= options.maxSteps && result.finishReason !== 'stop');

    if (hitStepLimit) {
      return {
        ok: false,
        runId: options.runId,
        executionId: options.executionId,
        stopReason: 'step_limit_reached',
        finishReason: result.finishReason,
        text: result.text,
        outputDigest: null,
        stepCount: result.steps.length,
        requestIds,
        toolCallIds,
        executedTools,
        deniedTools,
        usage: {
          inputTokens: usageInput,
          outputTokens: usageOutput,
          totalTokens: usageTotal,
        },
        errorMessage: `Stopped at maxSteps (${options.maxSteps}) before model completed`,
      };
    }

    if (result.finishReason !== 'stop') {
      return {
        ok: false,
        runId: options.runId,
        executionId: options.executionId,
        stopReason: 'provider_error',
        finishReason: result.finishReason,
        text: result.text,
        outputDigest: null,
        stepCount: result.steps.length,
        requestIds,
        toolCallIds,
        executedTools,
        deniedTools,
        usage: {
          inputTokens: usageInput,
          outputTokens: usageOutput,
          totalTokens: usageTotal,
        },
        errorMessage: `Model finished with non-stop reason: ${result.finishReason}`,
      };
    }

    return {
      ok: true,
      runId: options.runId,
      executionId: options.executionId,
      stopReason: 'completed',
      finishReason: result.finishReason,
      text: result.text,
      outputDigest: sha256Hex(result.text),
      stepCount: result.steps.length,
      requestIds,
      toolCallIds,
      executedTools,
      deniedTools,
      usage: {
        inputTokens: usageInput,
        outputTokens: usageOutput,
        totalTokens: usageTotal,
      },
    };
  } catch (err) {
    const resolvedStop: BoundedToolLoopStopReason =
      forcedStopReason ??
      (err instanceof ToolLoopAbortReason
        ? err.stopReason
        : abortController.signal.aborted
          ? 'revoked_by_control_epoch'
          : 'provider_error');

    const errorMessage =
      forcedErrorMessage ??
      (err instanceof Error ? err.message : String(err));

    return {
      ok: false,
      runId: options.runId,
      executionId: options.executionId,
      stopReason: resolvedStop,
      finishReason: null,
      text: '',
      outputDigest: null,
      stepCount: currentStepIndex,
      requestIds,
      toolCallIds,
      executedTools,
      deniedTools,
      usage: {
        inputTokens: accumulatedInputTokens,
        outputTokens: accumulatedOutputTokens,
        totalTokens: accumulatedInputTokens + accumulatedOutputTokens,
      },
      errorMessage,
    };
  } finally {
    clearTimeout(timeoutTimer);
    if (options.abortSignal) {
      options.abortSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
