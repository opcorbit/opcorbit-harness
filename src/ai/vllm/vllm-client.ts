import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  parseStrictJson,
  sha256Hex,
  validateVllmRawCapture,
  type ValidatedRawCaptureResult,
  type ValidatedToolCallPayload,
} from '../provider-api/raw-validator';
import {
  emitBytesWithRevocationGuard,
  type SyncRevocationChecker,
} from '../provider-api/ticket-egress';
import {
  assertPrivateLanVllmEndpoint,
  buildFormalN1xExecutionPolicy,
  buildOfflineGuardAuditRecord,
  createOfflineDisconnectError,
  validatePrivateEndpoint,
  VllmDisconnectedError,
  VllmNonPrivateEndpointError,
  type OfflineGuardAuditRecord,
  type OfflineGuardOptions,
} from './offline-guard';

export {
  assertPrivateLanVllmEndpoint,
  VllmDisconnectedError,
  VllmNonPrivateEndpointError,
};

export type ToolParserBoundaryMode =
  | 'vllm_server_tool_parser'
  | 'raw_text_unparsed';

export interface ToolParserBoundaryMetadata {
  mode: ToolParserBoundaryMode;
  serverToolParserName: string | null;
  serverReserializedBoundaryExplicit: boolean;
  /**
   * Formal RC8 G02 invariant: vLLM OpenAI-compatible tool_calls JSON is produced by the
   * server-side tool parser; never claim raw unparsed model bytes when re-serialized.
   */
  rawBytesClaimedFromModelDirectly: false;
  formalToolContractEligible: boolean;
}

export class VllmToolParserBoundaryError extends Error {
  readonly code = 'VLLM_RAW_TEXT_UNPARSED_BOUNDARY_REJECTED' as const;
  readonly boundaryMode: ToolParserBoundaryMode;

  constructor(boundaryMode: ToolParserBoundaryMode, message: string) {
    super(`[VLLM_TOOL_PARSER_BOUNDARY:${boundaryMode}] ${message}`);
    this.name = 'VllmToolParserBoundaryError';
    this.boundaryMode = boundaryMode;
  }
}

export type VllmRawTransport = (req: {
  endpointUrl: string;
  bodyBytes: Uint8Array;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}) => Promise<Uint8Array>;

export interface OpenAiToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}

export interface N1xVllmUsageSummary {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface N1xVllmCallOptions {
  endpointUrl: string;
  model: string;
  serverToolParserName: string;
  /**
   * Explicit tool-parser boundary classification (`vllm_server_tool_parser` vs `raw_text_unparsed`).
   * Defaults to `vllm_server_tool_parser`. Setting `raw_text_unparsed` fails closed for formal
   * tool execution unless `allowUnparsedTextOnly` is explicitly true (e.g. Turn 2 final text/JSON).
   */
  toolParserBoundaryMode?: ToolParserBoundaryMode;
  allowUnparsedTextOnly?: boolean;
  requestBody: Record<string, unknown>;
  responseFormat?: 'json' | 'sse';
  timeoutMs?: number;
  expectedToolName?: string;
  allowedToolNames?: readonly string[];
  offlineGuard?: OfflineGuardOptions;
  checkRevocationSync: SyncRevocationChecker;
  abortSignal?: AbortSignal;
  transport?: VllmRawTransport;
}

export interface N1xVllmCallResult {
  executionMode: 'n1x_vllm';
  validated: ValidatedRawCaptureResult;
  /** Raw UTF-8 response payload captured BEFORE SDK parsing. */
  rawBody: string;
  rawBodyBytes: Uint8Array;
  rawBodySha256: string;
  toolParserBoundary: ToolParserBoundaryMetadata;
  offlineGuardAudit: OfflineGuardAuditRecord;
  assistantMessageContent: string | null;
  usage: N1xVllmUsageSummary | null;
  latencyMs: number;
  tokensPerSec: number | null;
  bytesSent: number;
  fallbackAttempted: false;
}

export interface N1xVllmToolRoundTripOptions {
  endpointUrl: string;
  model: string;
  serverToolParserName: string;
  systemPrompt: string;
  userPrompt: string;
  tools: readonly OpenAiToolDefinition[];
  expectedToolName?: string;
  allowedToolNames?: readonly string[];
  timeoutMs?: number;
  temperature?: number;
  offlineGuard?: OfflineGuardOptions;
  checkRevocationSync: SyncRevocationChecker;
  executeToolLocally: (
    toolCall: ValidatedToolCallPayload,
  ) => Promise<Record<string, unknown> | string> | Record<string, unknown> | string;
  transport?: VllmRawTransport;
}

export interface N1xVllmToolRoundTripResult {
  executionMode: 'n1x_vllm';
  model: string;
  endpointUrl: string;
  toolParserBoundary: ToolParserBoundaryMetadata;
  turn1: N1xVllmCallResult;
  turn2: N1xVllmCallResult;
  executedToolCalls: ReadonlyArray<{
    callId: string;
    toolName: string;
    canonicalArgsSha256: string;
    toolOutputJson: string;
  }>;
  finalAssistantContent: string;
  totalLatencyMs: number;
  fallbackAttempted: false;
}

export function buildToolParserBoundaryMetadata(params: {
  mode?: ToolParserBoundaryMode;
  serverToolParserName: string;
}): ToolParserBoundaryMetadata {
  const mode: ToolParserBoundaryMode = params.mode ?? 'vllm_server_tool_parser';
  const trimmedName = params.serverToolParserName.trim();
  if (mode === 'vllm_server_tool_parser') {
    const valid = trimmedName.length > 0;
    return {
      mode,
      serverToolParserName: valid ? trimmedName : null,
      serverReserializedBoundaryExplicit: valid,
      rawBytesClaimedFromModelDirectly: false,
      formalToolContractEligible: valid,
    };
  }
  return {
    mode: 'raw_text_unparsed',
    serverToolParserName: null,
    serverReserializedBoundaryExplicit: false,
    rawBytesClaimedFromModelDirectly: false,
    formalToolContractEligible: false,
  };
}

async function defaultVllmFetchTransport(req: {
  endpointUrl: string;
  bodyBytes: Uint8Array;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}): Promise<Uint8Array> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (req.abortSignal) {
    if (req.abortSignal.aborted) {
      controller.abort();
    } else {
      req.abortSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), req.timeoutMs);
  try {
    const res = await fetch(req.endpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(req.bodyBytes),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
    req.abortSignal?.removeEventListener('abort', onParentAbort);
  }
}

function extractResponseMetadata(
  rawBody: string,
  responseFormat: 'json' | 'sse',
): {
  assistantMessageContent: string | null;
  usage: N1xVllmUsageSummary | null;
} {
  if (responseFormat !== 'json') {
    return { assistantMessageContent: null, usage: null };
  }
  try {
    const parsed = parseStrictJson(rawBody);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { assistantMessageContent: null, usage: null };
    }
    const root = parsed as Record<string, unknown>;
    let assistantMessageContent: string | null = null;
    if (Array.isArray(root.choices) && root.choices.length > 0) {
      const first = root.choices[0];
      if (typeof first === 'object' && first !== null) {
        const msg = (first as Record<string, unknown>).message;
        if (typeof msg === 'object' && msg !== null) {
          const content = (msg as Record<string, unknown>).content;
          if (typeof content === 'string') {
            assistantMessageContent = content;
          }
        }
      }
    }
    let usage: N1xVllmUsageSummary | null = null;
    if (typeof root.usage === 'object' && root.usage !== null && !Array.isArray(root.usage)) {
      const u = root.usage as Record<string, unknown>;
      const promptTokens = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0;
      const completionTokens =
        typeof u.completion_tokens === 'number' ? u.completion_tokens : 0;
      const totalTokens =
        typeof u.total_tokens === 'number'
          ? u.total_tokens
          : promptTokens + completionTokens;
      usage = { promptTokens, completionTokens, totalTokens };
    }
    return { assistantMessageContent, usage };
  } catch {
    return { assistantMessageContent: null, usage: null };
  }
}

/**
 * Formal N1X Private LAN vLLM Client (Role V · US-024 · #14/#15).
 * - Enforces private LAN / loopback endpoint only (zero cloud fallback on disconnect/timeout).
 * - Runs synchronous C01 revocation guard immediately before outbound write.
 * - Captures raw HTTP/SSE payload (`rawBody`, `rawBodySha256`) BEFORE SDK parsing with mandatory
 *   `toolParserBoundary` metadata (`vllm_server_tool_parser` vs `raw_text_unparsed`).
 */
export async function executeN1xVllmRawCall(
  options: N1xVllmCallOptions,
): Promise<N1xVllmCallResult> {
  buildFormalN1xExecutionPolicy();

  const validatedEndpoint = validatePrivateEndpoint(
    options.endpointUrl,
    options.offlineGuard,
  );

  const toolParserBoundary = buildToolParserBoundaryMetadata({
    mode: options.toolParserBoundaryMode,
    serverToolParserName: options.serverToolParserName,
  });

  if (
    toolParserBoundary.mode === 'raw_text_unparsed' &&
    options.allowUnparsedTextOnly !== true
  ) {
    throw new VllmToolParserBoundaryError(
      'raw_text_unparsed',
      'Formal N1X vLLM tool execution requires toolParserBoundary.mode="vllm_server_tool_parser" with explicit serverToolParserName; unparsed text output cannot pass tool-call contract (#14)',
    );
  }

  const responseFormat = options.responseFormat ?? 'json';
  const bodyBytes = new TextEncoder().encode(
    JSON.stringify({
      ...options.requestBody,
      model: options.model,
      stream: responseFormat === 'sse',
    }),
  );

  let emittedBytes: Uint8Array | null = null;
  const bytesSent = emitBytesWithRevocationGuard(
    bodyBytes,
    options.checkRevocationSync,
    (bytes) => {
      emittedBytes = bytes;
    },
  );

  if (!emittedBytes) {
    throw new Error('vLLM outbound payload was not emitted');
  }

  if (options.abortSignal?.aborted) {
    const abortErr = new Error('N1X vLLM outbound call aborted by client signal');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const transport = options.transport ?? defaultVllmFetchTransport;
  const startedAt = performance.now();
  let rawResponseBytes: Uint8Array;
  try {
    rawResponseBytes = await transport({
      endpointUrl: options.endpointUrl,
      bodyBytes: emittedBytes,
      timeoutMs: options.timeoutMs ?? 10_000,
      abortSignal: options.abortSignal,
    });
  } catch (err) {
    if (options.abortSignal?.aborted) {
      throw err;
    }
    // P2-4: Preserve explicit C01 egress revocation errors (same as BYOK) so service.ts
    // consistently maps them to 409 CONTROL_EPOCH_STALE + clearClientCache + turn_revoked!
    if (
      err instanceof ControlRevocationError ||
      (typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (String((err as { code?: unknown }).code ?? '') ===
          'C01_REVOKED_AT_EGRESS' ||
          String((err as { code?: unknown }).code ?? '') ===
            'CONTROL_EPOCH_REVOKED' ||
          String((err as { code?: unknown }).code ?? '') === 'REVOKED' ||
          String((err as { code?: unknown }).code ?? '') ===
            'HEARTBEAT_EXPIRED_FAIL_CLOSED'))
    ) {
      throw err;
    }
    // Hard invariant #14/#15: NEVER fall back to cloud BYOK or BYOS on disconnect/timeout!
    throw createOfflineDisconnectError(options.endpointUrl, err);
  }
  const latencyMs = Number((performance.now() - startedAt).toFixed(2));

  const rawBodySha256 = sha256Hex(rawResponseBytes);
  const rawBody = new TextDecoder('utf-8', { fatal: true }).decode(
    rawResponseBytes,
  );

  const validated = validateVllmRawCapture(rawResponseBytes, {
    serverToolParserName:
      toolParserBoundary.serverToolParserName ?? options.serverToolParserName,
    serverReserializedBoundaryExplicit:
      toolParserBoundary.serverReserializedBoundaryExplicit,
    format: responseFormat,
    expectedToolName: options.expectedToolName,
    allowedToolNames: options.allowedToolNames,
  });

  const { assistantMessageContent, usage } = extractResponseMetadata(
    rawBody,
    responseFormat,
  );
  const tokensPerSec =
    usage && usage.completionTokens > 0 && latencyMs > 0
      ? Number(((usage.completionTokens * 1000) / latencyMs).toFixed(2))
      : null;

  return {
    executionMode: 'n1x_vllm',
    validated,
    rawBody,
    rawBodyBytes: rawResponseBytes,
    rawBodySha256,
    toolParserBoundary,
    offlineGuardAudit: buildOfflineGuardAuditRecord({
      validatedEndpoint,
      strictOfflineOnly: options.offlineGuard?.strictOfflineOnly ?? true,
      disconnected: false,
    }),
    assistantMessageContent,
    usage,
    latencyMs,
    tokensPerSec,
    bytesSent,
    fallbackAttempted: false,
  };
}

/**
 * Executes a full two-turn OpenAI-compatible structured tool-call round-trip on a private
 * N1X vLLM endpoint (`US-024`, `#14`, `#15`):
 * 1. Turn 1 requests tool invocation with `tools` + `tool_choice: 'auto'`, captures pre-SDK raw
 *    response, validates `toolParserBoundary` + G02 canonical args, and requires >= 1 verified tool call.
 * 2. Executes each verified tool locally ONLY after G02 + C01 guards pass.
 * 3. Turn 2 submits `{ role: 'tool', tool_call_id, content }` back to the SAME private endpoint,
 *    captures pre-SDK raw response, and returns structured round-trip proof.
 */
export async function executeN1xVllmToolRoundTrip(
  options: N1xVllmToolRoundTripOptions,
): Promise<N1xVllmToolRoundTripResult> {
  const startedAt = performance.now();
  const baseMessages: Array<Record<string, unknown>> = [
    { role: 'system', content: options.systemPrompt },
    { role: 'user', content: options.userPrompt },
  ];

  const turn1 = await executeN1xVllmRawCall({
    endpointUrl: options.endpointUrl,
    model: options.model,
    serverToolParserName: options.serverToolParserName,
    toolParserBoundaryMode: 'vllm_server_tool_parser',
    requestBody: {
      temperature: options.temperature ?? 0,
      messages: baseMessages,
      tools: options.tools,
      tool_choice: 'auto',
    },
    responseFormat: 'json',
    timeoutMs: options.timeoutMs,
    expectedToolName: options.expectedToolName,
    allowedToolNames:
      options.allowedToolNames ?? options.tools.map((t) => t.function.name),
    offlineGuard: options.offlineGuard,
    checkRevocationSync: options.checkRevocationSync,
    transport: options.transport,
  });

  if (turn1.validated.toolCalls.length === 0) {
    throw new VllmToolParserBoundaryError(
      'raw_text_unparsed',
      'Turn 1 produced 0 structured tool_calls; text-only output does not satisfy US-024/#14 tool round-trip protocol',
    );
  }

  const assistantToolCallMessage: Record<string, unknown> = {
    role: 'assistant',
    content: turn1.assistantMessageContent ?? '',
    tool_calls: turn1.validated.toolCalls.map((tc) => ({
      id: tc.callId,
      type: 'function',
      function: {
        name: tc.toolName,
        arguments: tc.canonicalArgsJson,
      },
    })),
  };

  const toolResultMessages: Array<Record<string, unknown>> = [];
  const executedToolCalls: Array<{
    callId: string;
    toolName: string;
    canonicalArgsSha256: string;
    toolOutputJson: string;
  }> = [];

  for (const tc of turn1.validated.toolCalls) {
    const rawResult = await options.executeToolLocally(tc);
    const toolOutputJson =
      typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult);
    executedToolCalls.push({
      callId: tc.callId,
      toolName: tc.toolName,
      canonicalArgsSha256: tc.canonicalArgsSha256,
      toolOutputJson,
    });
    toolResultMessages.push({
      role: 'tool',
      tool_call_id: tc.callId,
      content: toolOutputJson,
    });
  }

  const turn2 = await executeN1xVllmRawCall({
    endpointUrl: options.endpointUrl,
    model: options.model,
    serverToolParserName: options.serverToolParserName,
    toolParserBoundaryMode: 'vllm_server_tool_parser',
    requestBody: {
      temperature: options.temperature ?? 0,
      messages: [
        ...baseMessages,
        assistantToolCallMessage,
        ...toolResultMessages,
      ],
      tools: options.tools,
    },
    responseFormat: 'json',
    timeoutMs: options.timeoutMs,
    allowedToolNames:
      options.allowedToolNames ?? options.tools.map((t) => t.function.name),
    offlineGuard: options.offlineGuard,
    checkRevocationSync: options.checkRevocationSync,
    transport: options.transport,
  });

  const finalAssistantContent = (turn2.assistantMessageContent ?? '').trim();
  if (finalAssistantContent.length === 0) {
    throw new VllmToolParserBoundaryError(
      'raw_text_unparsed',
      'Turn 2 returned empty final assistant content after tool_call_id submission',
    );
  }

  return {
    executionMode: 'n1x_vllm',
    model: options.model,
    endpointUrl: options.endpointUrl,
    toolParserBoundary: turn1.toolParserBoundary,
    turn1,
    turn2,
    executedToolCalls,
    finalAssistantContent,
    totalLatencyMs: Number((performance.now() - startedAt).toFixed(2)),
    fallbackAttempted: false,
  };
}
