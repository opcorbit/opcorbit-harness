import type { LanguageModel } from 'ai';
import { z } from 'zod';
import type { OneTimeExecutionTicket } from '@contracts/executor-ipc';
import { executeByokRawEgressCall, type ByokRawTransport, type ByokRawTransportRequest } from '@/ai/provider-api/byok-client';
import { G02ValidationError, parseStrictJson } from '@/ai/provider-api/raw-validator';
import { G02TicketError, RevocationAbortError, type SyncRevocationChecker, type TicketEgressGuard } from '@/ai/provider-api/ticket-egress';
import type { MeteringLedger } from '@/ai/metering/ledger';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import { VllmDisconnectedError, VllmNonPrivateEndpointError } from '@/ai/vllm/vllm-client';
import { runBoundedToolLoop, type AnyBoundedToolDefinition } from '@/worker/tool-loop-agent';
import { ConversationDomainError, type ConversationThread } from './service';

export interface FormalToolLoopMeteringConfig {
  readonly ledger: MeteringLedger; readonly accountId: string;
  readonly estimatedTurnCostMicros: number; readonly costMicrosPer1kTokens?: number;
}
export interface FormalToolLoopConfig {
  readonly enabled: boolean; readonly tools: Readonly<Record<string, AnyBoundedToolDefinition>>;
  readonly maxSteps?: number; readonly timeoutMs?: number; readonly systemPrompt?: string;
  readonly maxHistoryMessages?: number; readonly excludeZeroCallSynthetic?: boolean;
  readonly metering?: FormalToolLoopMeteringConfig;
}
type FormalLanguageModelV4 = Extract<LanguageModel, { specificationVersion: 'v4' }>;
type FormalV4CallOptions = Parameters<FormalLanguageModelV4['doGenerate']>[0];
type FormalV4GenerateResult = Awaited<ReturnType<FormalLanguageModelV4['doGenerate']>>;
type FormalTerminalKind = 'aborted' | 'revoked' | 'failed' | 'timed_out';
type ChatMsg = { role: 'system' | 'user' | 'assistant'; content: string };
interface FormalToolLoopParams {
  thread: ConversationThread; expectedVersion: number; selectedModelId: string; content: string;
  excludeHistoryMessageIds?: readonly string[]; runId: string; executionId: string; operationId: string;
  targetResourceId: string; policyEpoch: number; controlEpoch: number; config: FormalToolLoopConfig;
  endpointUrl: string; apiKey: string; byokTransport?: ByokRawTransport; ticketGuard: TicketEgressGuard;
  checkRevocationSync: SyncRevocationChecker; abortSignal?: AbortSignal;
  assertBeforeExternalTransport?: () => void; onOutputDelta?: (delta: string) => boolean | void;
  persistTerminalAudit: (kind: FormalTerminalKind, facts: { upstreamInvocationStarted: boolean; modelCallsExecuted: number; ticketId?: string | null }) => Promise<string | null>;
}

const isZeroCall = (m: ConversationThread['messages'][number]) => m.role === 'assistant' && (m.receipt?.preSelectZeroCall === true || m.content.startsWith('[零调用依据说明]'));
const isRevocationErr = (err: unknown): boolean => err instanceof ControlRevocationError || err instanceof RevocationAbortError || (typeof err === 'object' && err !== null && 'code' in err && ['C01_REVOKED_AT_EGRESS', 'CONTROL_EPOCH_REVOKED', 'REVOKED', 'HEARTBEAT_EXPIRED_FAIL_CLOSED'].includes(String((err as { code?: unknown }).code ?? '')));
const isAbortErr = (err: unknown): boolean => err instanceof Error && err.name === 'AbortError';
const isWhitelistedErr = (err: unknown): err is Error => err instanceof VllmDisconnectedError || err instanceof VllmNonPrivateEndpointError || err instanceof G02ValidationError || err instanceof G02TicketError || (err instanceof ConversationDomainError && err.code === 'TOOL_UNAUTHORIZED_FAIL_CLOSED' && err.status === 403);
const nonNegToken = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const mapNoToolFinishReason = (raw: string | null): 'stop' | 'length' | 'content-filter' | 'error' | 'other' => (raw === 'stop' || raw === 'length' || raw === 'error' ? raw : raw === 'content_filter' ? 'content-filter' : 'other');

function buildConversationHistoryMessages(thread: ConversationThread, opts: FormalToolLoopConfig & { excludeHistoryMessageIds?: readonly string[] }): ChatMsg[] {
  const excluded = new Set(opts.excludeHistoryMessageIds ?? []);
  const skipZero = opts.excludeZeroCallSynthetic !== false;
  const out: ChatMsg[] = [];
  for (let i = 0; i < thread.messages.length; i += 1) {
    const m = thread.messages[i];
    if (!m || excluded.has(m.messageId) || !m.content.trim()) continue;
    if (skipZero && (isZeroCall(m) || (m.role === 'user' && thread.messages[i + 1] && isZeroCall(thread.messages[i + 1]!)))) continue;
    out.push({ role: m.role, content: m.content });
  }
  const sys = opts.systemPrompt?.trim();
  if (sys && (out[0]?.role !== 'system' || out[0].content !== sys)) out.unshift({ role: 'system', content: sys });
  const max = opts.maxHistoryMessages;
  if (max === undefined || max < 0 || out.length <= max) return out;
  return max === 0 ? [] : out[0]?.role === 'system' ? (max === 1 ? [out[0]] : [out[0], ...out.slice(-(max - 1))]) : out.slice(-max);
}
function serializeToolsToOpenAi(tools: Readonly<Record<string, AnyBoundedToolDefinition>>) {
  return Object.entries(tools).map(([name, def]) => {
    let parameters: Record<string, unknown> = { type: 'object', properties: {} };
    try { const s = z.toJSONSchema(def.inputSchema); if (s && typeof s === 'object' && !Array.isArray(s)) parameters = s as Record<string, unknown>; } catch { /* fallback */ }
    return { type: 'function' as const, function: { name, description: def.description, parameters } };
  });
}
function unwrapV4ToolResult(output: Record<string, unknown>): string {
  if (output.type === 'text' || output.type === 'error-text') return String(output.value ?? '');
  if (output.type === 'json' || output.type === 'error-json') return JSON.stringify(output.value ?? null);
  if (output.type === 'execution-denied') return JSON.stringify({ denied: true, reason: output.reason ?? 'denied' });
  if (output.type === 'content' && Array.isArray(output.value)) return output.value.map((p) => (p && typeof p === 'object' && (p as { type?: string }).type === 'text' ? String((p as { text?: unknown }).text ?? '') : JSON.stringify(p))).join('\n');
  return JSON.stringify(output);
}
function convertV4PromptToOpenAiMessages(historyPrefix: readonly ChatMsg[], prompt: FormalV4CallOptions['prompt']): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = historyPrefix.map((m) => ({ role: m.role, content: m.content }));
  for (const msg of prompt) {
    if (msg.role === 'system') out.push({ role: 'system', content: msg.content });
    else if (msg.role === 'user') out.push({ role: 'user', content: msg.content.map((p) => (p.type === 'text' ? p.text : '')).join('') });
    else if (msg.role === 'assistant') {
      const text = msg.content.filter((p) => p.type === 'text').map((p) => p.text).join('');
      const toolCalls = msg.content.filter((p) => p.type === 'tool-call').map((p) => ({ id: p.toolCallId, type: 'function', function: { name: p.toolName, arguments: typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? {}) } }));
      out.push(toolCalls.length > 0 ? { role: 'assistant', content: text || null, tool_calls: toolCalls } : { role: 'assistant', content: text });
    } else if (msg.role === 'tool') {
      for (const p of msg.content) if (p.type === 'tool-result') out.push({ role: 'tool', tool_call_id: p.toolCallId, content: unwrapV4ToolResult(p.output as unknown as Record<string, unknown>) });
    }
  }
  return out;
}
function extractSseAssistantContentAndUsage(rawBytes: Uint8Array) {
  const parts: string[] = []; let usage: { inputTokens: number; outputTokens: number } | null = null;
  for (const block of new TextDecoder('utf-8', { fatal: true }).decode(rawBytes).replace(/\r\n/g, '\n').split('\n\n')) {
    const dataLines = block.trim().split('\n').filter((l) => !l.startsWith(':') && l.startsWith('data:')).map((l) => l.slice(5).trimStart());
    if (!dataLines.length) continue;
    const payload = dataLines.join('\n');
    if (payload === '[DONE]') break;
    const parsed = parseStrictJson(payload);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const root = parsed as Record<string, unknown>;
    const delta = (Array.isArray(root.choices) && root.choices[0] && typeof root.choices[0] === 'object' ? (root.choices[0] as Record<string, unknown>).delta : null) as Record<string, unknown> | null;
    if (typeof delta?.content === 'string') parts.push(delta.content);
    if (root.usage && typeof root.usage === 'object' && !Array.isArray(root.usage)) {
      const u = root.usage as Record<string, unknown>;
      usage = { inputTokens: nonNegToken(u.prompt_tokens), outputTokens: nonNegToken(u.completion_tokens) };
    }
  }
  return { assistantText: parts.join(''), usage };
}
async function fetchByokRawBytes(req: ByokRawTransportRequest): Promise<Uint8Array> {
  const res = await fetch(req.endpointUrl, { method: 'POST', headers: req.headers, body: Buffer.from(req.bodyBytes), signal: req.abortSignal });
  if (!res.ok) throw new Error(`BYOK provider returned HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  const makeAbort = () => Object.assign(new Error('BYOK outbound call aborted'), { name: 'AbortError' });
  if (signal.aborted) return Promise.reject(makeAbort());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbort());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); }, (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
  });
}

export async function executeFormalToolLoop(params: FormalToolLoopParams) {
  const { config, ticketGuard, checkRevocationSync } = params;
  const toolEntries = Object.entries(config.tools ?? {});
  const maxSteps = config.maxSteps ?? 6; const timeoutMs = config.timeoutMs ?? 30_000;
  const trackedOpIds = new Set<string>([params.operationId]);
  const pendingTickets = new Map<string, { ticket: Readonly<OneTimeExecutionTicket>; rawParsedArgs: unknown }>();
  const stepRawCaptureSha256s: string[] = []; const consumedTicketIds: string[] = [];
  const s = { upstream: false, calls: 0, step: 0, toolSha: null as string | null, inTok: 0, outTok: 0, hasUsage: false, err: null as unknown, preErr: null as unknown, resId: null as string | null, resOpen: false, ok: false };
  const metering = config.metering;
  const excludeAllTrackedOperations = () => { for (const opId of trackedOpIds) ticketGuard.markOperationExcluded(opId, 'unknown'); };
  const finalizeFailure = (reason: string) => {
    if (s.upstream) excludeAllTrackedOperations();
    if (!metering || !s.resId || !s.resOpen) return;
    s.resOpen = false;
    if (!s.upstream) metering.ledger.releaseUnexecuted({ reservationId: s.resId, reason });
    else metering.ledger.markPendingReconcile({ reservationId: s.resId, reason, actorId: params.thread.actorId, executionMode: 'byok', policyEpoch: params.policyEpoch, controlEpoch: params.controlEpoch });
  };
  const auditFailure = (kind: FormalTerminalKind) => params.persistTerminalAudit(kind, { upstreamInvocationStarted: s.upstream, modelCallsExecuted: s.calls, ticketId: consumedTicketIds[0] ?? null });
  const failTurn = async (kind: FormalTerminalKind, code: string, message: string, status: number, reason: string): Promise<never> => {
    finalizeFailure(reason);
    throw new ConversationDomainError(code, message, status, { runId: params.runId, auditEventId: await auditFailure(kind), terminalStatus: kind });
  };
  const rethrowAudited = async (err: unknown, reason: string): Promise<never> => { finalizeFailure(reason); await auditFailure('failed'); throw err; };
  if (toolEntries.length === 0) await failTurn('failed', 'TOOL_REGISTRY_REQUIRED_FAIL_CLOSED', 'Formal tool loop requires non-empty tool registry', 400, 'empty_tool_registry');
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 16 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) await failTurn('failed', 'INVALID_TOOL_LOOP_CONFIG', 'Invalid maxSteps or timeoutMs', 400, 'invalid_config');
  const registeredToolNames = new Set(toolEntries.map(([name]) => name)); const allowedToolNames = Array.from(registeredToolNames);
  const openAiTools = serializeToolsToOpenAi(config.tools); const historyPrefix = buildConversationHistoryMessages(params.thread, { ...config, excludeHistoryMessageIds: params.excludeHistoryMessageIds });
  if (metering) {
    try { s.resId = (await metering.ledger.reserveAtomic({ accountId: metering.accountId, tenantId: params.thread.tenantId, operationId: params.operationId, leafOperationId: `${params.operationId}:turn`, amountMicros: metering.estimatedTurnCostMicros })).reservationId; s.resOpen = true; }
    catch (err) { await rethrowAudited(err, 'reserve_failed'); }
  }
  try {
  const preRev = checkRevocationSync();
  if (preRev.revoked || preRev.heartbeatExpired) await failTurn('revoked', 'CONTROL_EPOCH_REVOKED', 'byok turn revoked before egress', 409, 'revoked_before_egress');
  if (params.abortSignal?.aborted) await failTurn('aborted', 'TURN_ABORTED', 'byok turn aborted before egress', 409, 'aborted_before_egress');
  if (ticketGuard.isOperationExcluded(params.operationId)) await rethrowAudited(new G02TicketError('stale_reconstruction', `Operation "${params.operationId}" is excluded`), 'operation_excluded');
  const baseTransport = params.byokTransport ?? fetchByokRawBytes;
  const model: FormalLanguageModelV4 = {
    specificationVersion: 'v4', provider: 'opcorbit-byok', modelId: params.selectedModelId, supportedUrls: {},
    doStream: async () => { throw new ConversationDomainError('FORMAL_LOOP_STREAM_UNSUPPORTED', 'doStream unsupported in formal tool loop', 500); },
    doGenerate: async (callOptions: FormalV4CallOptions): Promise<FormalV4GenerateResult> => {
      const step = s.step++;
      if (step === 0) { try { params.assertBeforeExternalTransport?.(); } catch (err) { s.preErr = err; throw err; } }
      else {
        const rev = checkRevocationSync();
        if (rev.revoked || rev.heartbeatExpired) throw (s.err = new RevocationAbortError(rev.reason ?? 'Revoked before next step'));
        if (params.abortSignal?.aborted) throw (s.err = Object.assign(new Error('Aborted before next step'), { name: 'AbortError' }));
        if (ticketGuard.isOperationExcluded(params.operationId)) throw (s.err = new G02TicketError('stale_reconstruction', `Operation "${params.operationId}" excluded`));
      }
      const stepOpId = step === 0 ? params.operationId : `${params.operationId}:s${step}`;
      trackedOpIds.add(stepOpId); let stepBytes: Uint8Array | null = null;
      const tappingTransport: ByokRawTransport = async (req) => { s.upstream = true; s.calls += 1; stepBytes = await raceWithAbort(baseTransport(req), req.abortSignal); return stepBytes; };
      let res;
      try {
        res = await executeByokRawEgressCall({
          endpointUrl: params.endpointUrl, apiKey: params.apiKey, model: params.selectedModelId,
          requestBody: { messages: convertV4PromptToOpenAiMessages(historyPrefix, callOptions.prompt), tools: openAiTools, tool_choice: 'auto' },
          tenantId: params.thread.tenantId, runId: params.runId, operationId: stepOpId, targetResourceId: params.targetResourceId, evidenceVersion: params.expectedVersion,
          purpose: 'opportunity_verify_03', destination: 'internal_workspace_only', policyEpoch: params.policyEpoch, controlEpoch: params.controlEpoch,
          approvalRef: `appr_${params.thread.conversationId}`, allowedToolNames, checkRevocationSync, ticketGuard, abortSignal: callOptions.abortSignal, transport: tappingTransport,
        });
      } catch (err) { if (!s.err) s.err = err; throw err; }
      for (const t of res.issuedTickets) trackedOpIds.add(t.operationId);
      if ('rawPayloadSha256' in res.validated.rawCapture && res.validated.rawCapture.rawPayloadSha256) stepRawCaptureSha256s.push(res.validated.rawCapture.rawPayloadSha256);
      const { assistantText, usage } = extractSseAssistantContentAndUsage(stepBytes ?? new Uint8Array());
      if (usage) { s.inTok += usage.inputTokens; s.outTok += usage.outputTokens; s.hasUsage = true; }
      pendingTickets.clear(); const calls = res.validated.toolCalls;
      if (calls.length > 0) {
        s.toolSha = res.validated.rawCapture.canonicalArgsSha256;
        for (let i = 0; i < calls.length; i += 1) {
          const tc = calls[i]; const t = res.issuedTickets[i];
          if (!tc || !registeredToolNames.has(tc.toolName)) { excludeAllTrackedOperations(); throw (s.err = new ConversationDomainError('TOOL_UNAUTHORIZED_FAIL_CLOSED', `Unauthorized tool "${tc?.toolName ?? 'unknown'}"`, 403, { runId: params.runId, terminalStatus: 'failed' })); }
          if (!t || pendingTickets.has(tc.callId)) throw (s.err = new G02TicketError('stale_reconstruction', `Invalid or duplicate ticket for "${tc.callId}"`));
          pendingTickets.set(tc.callId, { ticket: t, rawParsedArgs: tc.parsedArgs });
        }
      }
      const rawFinish = res.validated.finishReason;
      return {
        content: calls.length > 0 ? calls.map((tc) => ({ type: 'tool-call' as const, toolCallId: tc.callId, toolName: tc.toolName, input: tc.rawArgumentsJson })) : [{ type: 'text' as const, text: assistantText }],
        finishReason: calls.length > 0 ? { unified: 'tool-calls' as const, raw: rawFinish ?? 'tool_calls' } : { unified: mapNoToolFinishReason(rawFinish), raw: rawFinish ?? undefined },
        usage: { inputTokens: { total: usage?.inputTokens, noCache: usage?.inputTokens, cacheRead: usage ? 0 : undefined, cacheWrite: usage ? 0 : undefined }, outputTokens: { total: usage?.outputTokens, text: usage?.outputTokens, reasoning: usage ? 0 : undefined } },
        warnings: [],
      };
    },
  };
  const loopResult = await runBoundedToolLoop({
    runId: params.runId, executionId: params.executionId, model, prompt: params.content, tools: { ...config.tools }, maxSteps, timeoutMs, abortSignal: params.abortSignal, checkRevocationSync,
    beforeToolExecute: (ctx) => {
      const rev = checkRevocationSync();
      if (rev.revoked || rev.heartbeatExpired) return { allowed: false, code: 'revoked', reason: rev.reason ?? 'Revoked by control epoch' };
      if (params.abortSignal?.aborted) { s.err = Object.assign(new Error('Aborted before tool'), { name: 'AbortError' }); return { allowed: false, code: 'policy_denied', reason: 'Aborted' }; }
      const entry = pendingTickets.get(ctx.toolCallId);
      if (!entry) { s.err = new G02TicketError('stale_reconstruction', `Missing ticket for "${ctx.toolCallId}"`); return { allowed: false, code: 'policy_denied', reason: 'Missing ticket' }; }
      try {
        consumedTicketIds.push(ticketGuard.consumeTicket({ ticketId: entry.ticket.ticketId, runId: params.runId, callId: ctx.toolCallId, operationId: entry.ticket.operationId, toolName: ctx.toolName, targetResourceId: params.targetResourceId, args: entry.rawParsedArgs, checkRevocationSync }).ticket.ticketId);
        return { allowed: true };
      } catch (err) { s.err = err; return { allowed: false, code: isRevocationErr(err) ? 'revoked' : 'policy_denied', reason: err instanceof Error ? err.message : String(err) }; }
    },
  });
  if (s.preErr && !s.upstream) await rethrowAudited(s.preErr, 'pre_transport_lock_lost');
  if (!loopResult.ok) {
    const revNow = checkRevocationSync(); const clientAborted = Boolean(params.abortSignal?.aborted);
    const revokedNow = isRevocationErr(s.err) || loopResult.deniedTools.some((d) => d.code === 'revoked') || (!clientAborted && loopResult.stopReason !== 'timeout' && (revNow.revoked || revNow.heartbeatExpired)) || (!clientAborted && !isAbortErr(s.err) && loopResult.stopReason === 'revoked_by_control_epoch');
    if (revokedNow) await failTurn('revoked', 'CONTROL_EPOCH_REVOKED', 'byok turn terminated by C01 revocation', 409, 'control_epoch_revoked');
    if (loopResult.stopReason === 'timeout' && !clientAborted) await failTurn('timed_out', 'TOOL_LOOP_TIMEOUT', loopResult.errorMessage ?? 'Formal tool loop timed out', 504, 'tool_loop_timeout');
    if (clientAborted || isAbortErr(s.err)) await failTurn('aborted', 'TURN_ABORTED', 'byok turn aborted by client signal', 409, 'client_aborted');
    if (isWhitelistedErr(s.err)) await rethrowAudited(s.err, s.err.name);
    if (loopResult.stopReason === 'step_limit_reached') await failTurn('failed', 'TOOL_LOOP_STEP_LIMIT_EXCEEDED', loopResult.errorMessage ?? 'Max steps exceeded', 422, 'step_limit_reached');
    if (loopResult.stopReason === 'unauthorized_tool') await failTurn('failed', 'TOOL_UNAUTHORIZED_FAIL_CLOSED', loopResult.errorMessage ?? 'Unauthorized tool denied', 403, 'unauthorized_tool');
    await failTurn('failed', 'FORMAL_TOOL_LOOP_FAILED', loopResult.errorMessage ?? 'Formal tool loop failed closed', 503, 'provider_error');
  }
  const finalText = loopResult.text;
  if (!finalText.trim()) await failTurn('failed', 'FORMAL_TOOL_LOOP_EMPTY_RESPONSE', 'Model returned empty final response', 502, 'empty_final_response');
  if (params.thread.version !== params.expectedVersion) await failTurn('failed', 'CONVERSATION_VERSION_CONFLICT', 'Conversation version changed before delivery', 409, 'version_conflict');
  const finalRev = checkRevocationSync();
  if (finalRev.revoked || finalRev.heartbeatExpired) await failTurn('revoked', 'CONTROL_EPOCH_REVOKED', 'byok turn revoked before final delivery', 409, 'revoked_before_delivery');
  let deltaAccepted = !params.abortSignal?.aborted;
  if (deltaAccepted && params.onOutputDelta) { try { deltaAccepted = params.onOutputDelta(finalText) !== false; } catch { deltaAccepted = false; } }
  if (!deltaAccepted) await failTurn('aborted', 'TURN_ABORTED', 'Downstream output stream aborted before commit', 409, 'downstream_aborted');
  if (metering && s.resId && s.resOpen) {
    const actualCostMicros = metering.costMicrosPer1kTokens !== undefined && s.hasUsage ? Math.max(0, Math.ceil(((s.inTok + s.outTok) / 1000) * metering.costMicrosPer1kTokens)) : metering.estimatedTurnCostMicros;
    try { metering.ledger.settle({ reservationId: s.resId, actualCostMicros }); s.resOpen = false; } catch (err) { await rethrowAudited(err, 'settle_failed'); }
  }
  s.ok = true;
  return {
    assistantReplyText: finalText, modelCallsExecuted: s.calls, inputTokens: s.hasUsage ? s.inTok : null, outputTokens: s.hasUsage ? s.outTok : null,
    tokenUsageSource: (s.hasUsage ? 'provider_reported' : 'not_reported') as 'provider_reported' | 'not_reported', rawCaptureSha256: stepRawCaptureSha256s.at(-1) ?? null,
    canonicalArgsSha256: s.toolSha, ticketId: consumedTicketIds[0] ?? null, consumedTicketIds, executedToolNames: loopResult.executedTools.map((t) => t.toolName),
    toolLoopSteps: loopResult.stepCount, stepRawCaptureSha256s, excludeAllTrackedOperations,
  };
  } finally { if (!s.ok && (s.resOpen || s.upstream)) finalizeFailure('unexpected_exit'); }
}
