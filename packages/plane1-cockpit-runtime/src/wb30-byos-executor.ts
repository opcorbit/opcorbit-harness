// Copyright 2026 OpcOrbit Contributors
// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { channel as diagnosticsChannel } from 'node:diagnostics_channel';
import { addAbortListener } from 'node:events';
import type { ServerResponse } from 'node:http';
import {
  assertGrokModelAndArgsAllowed, GROK_DEFAULT_ALLOWED_MODELS, INTERNAL_SELF_USE_NOTICE, isByosDriverError,
  resolveAgyModelSelection, type ByosDriverRegistry, type ByosTurnRequest, type ByosUsageSummary, type ByosStreamEvent, type ProcessGroupHandle,
} from '../../plane1-byos-drivers/src/index.ts';
import { signChannelAuthToken, type GuardedByosRuntimeBridge } from '../../plane1-integration-suite/src/bridges.ts';
import { isProcessGroupAlive, terminateProcessGroup, SerialBucketContentionError, type QuotaVelocityGuard, type SerialBucketLease, type SerialBucketMutex } from '../../plane1-runtime-guard/src/index.ts';
import { SystemClock } from './wb30/core/system-clock.ts';
import { wb30Err, wb30Ok } from './wb30/core/contracts.ts';
import type {
  Wb30LiveExecutorObservation, Wb30LiveExecutorPort, Wb30LivePreparedRun, Wb30LivePrepareRunInput,
  Wb30LiveRunLaunchMeta, Wb30Result,
} from './wb30/index.ts';

type Source = { driverId: 'agy' | 'grok'; providerFamily: 'google_primary' | '3p' | 'xai_grok' };
type Ticket = Source & { tenantId: string; lease?: SerialBucketLease };
type StopCallbacks = Pick<Wb30LiveRunLaunchMeta['callbacks'], 'onStopped'>;
export interface ByosBackedExecutorOptions {
  getExecutionMode: () => string; channelAuthSecret: string;
  byosRegistry: ByosDriverRegistry; byosBridge: GuardedByosRuntimeBridge;
  quotaGuard: QuotaVelocityGuard; serialMutex: SerialBucketMutex;
  resolveCwd: (input: Pick<Wb30LiveRunLaunchMeta, 'tenantId' | 'botId' | 'space'>) => string;
  waitForSourceQuota?: (input: Source & { signal?: AbortSignal }) => Promise<void>;
  failClosedMissingTelemetrySources?: ReadonlySet<Source['driverId']>;
  shutdownPersistenceTimeoutMs?: number;
  clock?: { nowMs(): number; nowIso(): string };
}
export type Wb30SseTerminalFallback = Pick<Wb30LiveExecutorObservation, 'state' | 'stopReceiptId' | 'failureReason' | 'endedAt'>;
export type Wb30RunSseEvent = { runId: string } & (
  | ({ type: 'run_completed' | 'run_stopped' | 'run_failed' } & Wb30SseTerminalFallback)
  | { type: 'run_state'; state: Wb30LiveExecutorObservation['state']; accumulatedText: string; accumulatedReasoning: string;
      reportedModelId: string | null; usage?: ByosUsageSummary; internalSelfUseNotice: string; externalCustomerDeliveryBlocked: true }
  | { type: 'text_delta' | 'reasoning_delta'; delta: string }
  | { type: 'usage'; usage: ByosUsageSummary }
);
type RunProcess = { pgid: number; handle?: ProcessGroupHandle; killing?: Promise<void> };
type RunGroups = { fenceKey: string; groups: Map<number, RunProcess>; startup?: Set<ChildProcess>; lease?: SerialBucketLease };
type ActiveRunState = Ticket & RunGroups & {
  meta: Wb30LiveRunLaunchMeta; observation: Wb30LiveExecutorObservation;
  controller: AbortController; clients: Set<ServerResponse>;
  accumulatedText: string; accumulatedReasoning: string; reportedModelId: string | null; usage?: ByosUsageSummary;
  terminationKind?: 'complete' | 'stop' | 'fail'; finalizing?: Promise<void>; done?: Promise<void>;
  reaping?: Promise<boolean>;
  persistenceFailed?: boolean;
};

const channel = 'byos_internal_self_use';
const childStarts = diagnosticsChannel('child_process');
const launchScope = new AsyncLocalStorage<Set<ChildProcess>>();
const quotaFamilies = { google_primary: 'gemini', '3p': '3p', xai_grok: 'grok' } as const;
const passthroughBucketLock = { acquire: async () => () => {} };
// The frozen WB30 status union cannot express 429/499/503. The HTTP adapter must use the upstream status.
function reject(upstreamHttpStatus: number, upstreamCode: string, details: Record<string, unknown> = {}) {
  const code = upstreamHttpStatus === 403 ? 'FORBIDDEN' : upstreamHttpStatus === 409 ? 'REVISION_CONFLICT' : 'CAPABILITY_UNSUPPORTED';
  return wb30Err(code, upstreamCode, { details: { upstreamHttpStatus, upstreamCode, ...details } });
}
function release(lease?: SerialBucketLease, reason = 'wb30_finished') { if (lease && !lease.isReleased()) lease.release(reason); }
async function interruptible<T>(signal: AbortSignal, start: () => Promise<T>) {
  let listener!: Disposable;
  const stop = new Promise<void>(resolve => { listener = addAbortListener(signal, () => resolve()); });
  try { return await Promise.race([start(), stop]); }
  finally { listener[Symbol.dispose](); }
}
const closed = (res: ServerResponse) => res.destroyed || res.writableEnded || Boolean(res.socket?.destroyed);
function send(res: ServerResponse, event: Wb30RunSseEvent) {
  if (closed(res)) return;
  try { res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`); }
  catch { res.destroy(); }
}
function terminal(runId: string, { state, endedAt, failureReason, stopReceiptId }: Wb30SseTerminalFallback): Wb30RunSseEvent {
  const type = state === 'completed' ? 'run_completed' : state === 'stopped' ? 'run_stopped' : 'run_failed';
  return { runId, type, state, endedAt, failureReason, stopReceiptId };
}

export class ByosBackedExecutor implements Wb30LiveExecutorPort {
  private readonly shutdownController = new AbortController();
  private readonly prepared = new Map<Wb30LivePreparedRun, Ticket>();
  private readonly cancelled = new WeakSet<Wb30LivePreparedRun>();
  private readonly active = new Map<string, ActiveRunState>();
  private readonly recent = new Map<string, { tenantId: string; observation: Wb30LiveExecutorObservation }>();
  private readonly survivingGroups = new Map<string, RunGroups>();
  private readonly clock;
  constructor(private readonly options: ByosBackedExecutorOptions) { this.clock = options.clock ?? new SystemClock(); }
  private get shuttingDown() { return this.shutdownController.signal.aborted; }

  async prepareRun(input: Wb30LivePrepareRunInput): Promise<Wb30Result<Wb30LivePreparedRun>> {
    const { connectionId, configuredModelId: model, operationId, requestSignal } = input;
    const { getExecutionMode, waitForSourceQuota, byosRegistry, quotaGuard, failClosedMissingTelemetrySources, serialMutex } = this.options;
    const signal = requestSignal ? AbortSignal.any([this.shutdownController.signal, requestSignal]) : this.shutdownController.signal;
    const cancelled = () => this.shuttingDown ? reject(503, 'ERR_SERVER_STOPPING') : reject(499, 'ERR_REQUEST_ABORTED');
    const formal = () => reject(409, 'ERR_FORMAL_EXECUTOR_UNAVAILABLE');
    if (signal.aborted) return cancelled();
    if (getExecutionMode() !== channel) return formal();
    if ([connectionId, model].some(id => /^(?:codex|conn-byos-codex|gpt-)/i.test(id.trim())))
      return reject(422, 'CAPABILITY_UNSUPPORTED', { reason: 'codex_frozen' });
    let source: Source;
    if (connectionId === 'conn-byos-grok') {
      try { assertGrokModelAndArgsAllowed({ requestedModel: model, allowedModels: GROK_DEFAULT_ALLOWED_MODELS, runId: operationId }); }
      catch { return reject(403, 'ERR_GROK_MODEL_FORBIDDEN'); }
      if (model !== 'grok-4.7') return reject(422, 'CAPABILITY_UNSUPPORTED');
      source = { driverId: 'grok', providerFamily: 'xai_grok' };
    } else if (connectionId === 'conn-byos-agy' && (model === 'gemini-4-neon' || model === 'claude-opus-5-5')) {
      source = { driverId: 'agy', providerFamily: resolveAgyModelSelection(model).bucket };
    } else return reject(422, 'CAPABILITY_UNSUPPORTED');

    if (waitForSourceQuota) {
      try { await interruptible(signal, () => waitForSourceQuota({ ...source, signal })); }
      catch { return signal.aborted ? cancelled() : reject(503, 'ERR_QUOTA_REFRESH_FAILED'); }
    }
    if (signal.aborted) return cancelled();
    if (getExecutionMode() !== channel) return formal();
    const { driverId, providerFamily } = source;
    const gate = byosRegistry.getCircuitBreaker().canExecute(driverId);
    if (!gate.allowed) return reject(503, 'ERR_CIRCUIT_BREAKER_OPEN', { explicitDowngradeNotice: gate.decision.explicitDowngradeNotice });
    const decision = quotaGuard.evaluateDispatch({ requestId: operationId, providerFamily: quotaFamilies[providerFamily], nowMs: this.clock.nowMs() });
    if (!decision.allowed) return reject(429, 'ERR_QUOTA_BLOCKED', { decision });
    if ((failClosedMissingTelemetrySources?.has(driverId) ?? true) && !decision.evaluatedBuckets.some(b => b.sourceCli === driverId))
      return reject(429, 'ERR_QUOTA_BLOCKED', { decision: { ...decision, allowed: false, decision: 'block_no_bucket_telemetry',
        humanReason: `${driverId} 缺少实时配额遥测，禁止静默降档。` } });

    let lease: SerialBucketLease | undefined;
    if (providerFamily === '3p') {
      try { lease = await serialMutex.acquire({ bucketKey: '3p', holderId: `wb30_prep_${operationId}`, mode: 'reject', signal }); }
      catch (err) {
        if (signal.aborted) return cancelled();
        if (err instanceof SerialBucketContentionError && err.reason === 'busy_rejected')
          return reject(429, 'ERR_QUOTA_BLOCKED', { reason: 'serial_3p_bucket_busy' });
        return reject(503, 'ERR_SERIAL_LOCK_FAILED');
      }
      if (signal.aborted) { release(lease, 'cancelled'); return cancelled(); }
    }
    const prepared: Wb30LivePreparedRun = Object.freeze({
      preparedId: randomUUID(), connectionId, configuredModelId: model, executionChannel: channel,
      releaseUnused: (reason?: string) => { if (this.prepared.delete(prepared)) release(lease, reason); },
    });
    this.prepared.set(prepared, { ...source, lease, tenantId: input.tenantId });
    return wb30Ok(prepared);
  }

  launchPreparedRun(prepared: Wb30LivePreparedRun, meta: Wb30LiveRunLaunchMeta) {
    const { runId, tenantId, conversationId, configuredModelId, callbacks } = meta;
    const ticket = this.prepared.get(prepared);
    if (this.cancelled.delete(prepared)) return callbacks.onFail({ runId, failureReason: 'ERR_SERVER_STOPPING', endedAt: this.clock.nowIso() });
    this.prepared.delete(prepared);
    if (!ticket || ticket.tenantId !== tenantId || this.getRun(runId) || this.survivingGroups.has(runId) ||
        prepared.connectionId !== meta.connectionId || prepared.configuredModelId !== configuredModelId) {
      release(ticket?.lease, 'invalid_launch');
      throw new Error('ERR_WB30_INVALID_LAUNCH');
    }
    const run: ActiveRunState = {
      ...ticket, meta, fenceKey: `wb30:${tenantId}:${conversationId}:${runId}`, controller: new AbortController(), clients: new Set(),
      groups: new Map(), accumulatedText: '', accumulatedReasoning: '', reportedModelId: null,
      observation: { runId, state: 'running', actualExecutionChannel: channel, actualModelVersion: configuredModelId,
        usage: { state: 'pending', reason: 'awaiting_live_byos_completion' } },
    };
    this.active.set(runId, run);
    run.done = this.pump(run).catch(() => {
      run.persistenceFailed = true;
      console.error('WB30 terminal callback failed', runId);
    });
  }

  private dispatch(run: ActiveRunState) {
    const { byosBridge, byosRegistry, getExecutionMode, channelAuthSecret, resolveCwd } = this.options;
    const { tenantId, botId, space, actorId, runId, configuredModelId: model, promptText: prompt } = run.meta;
    const { driverId, fenceKey: sessionId } = run;
    const epochs = byosBridge.getCurrentEpochs();
    const grant = { ...epochs, allowedProvider: driverId, actorRole: 'operator' as const };
    const unsigned = { ...grant, tenantId, actorId, sessionId, tokenId: randomUUID(), issuedAt: this.clock.nowIso(),
      expiresAt: new Date(this.clock.nowMs() + 5 * 60_000).toISOString(), allowedModels: [model] };
    const groups = byosBridge.createProcessGroupController();
    const request: ByosTurnRequest = {
      runId, model, prompt, cwd: resolveCwd({ tenantId, botId, space }), abortSignal: run.controller.signal,
      sessionFence: byosBridge.createSessionFenceAdapter(sessionId), bucketLock: passthroughBucketLock,
      processGroupController: { ...groups, registerProcess: p => {
        const handle = groups.registerProcess({ ...p, sessionId });
        // Bridge termination is memoized by runId. Additional PGIDs need their own POSIX kill.
        const group = run.groups.get(p.pgid) ?? { pgid: p.pgid, handle: run.groups.size ? undefined : handle };
        run.groups.set(p.pgid, group);
        const terminate = () => this.killGroup(group).catch(() => {}); // Driver abort hooks are fire-and-forget.
        if (run.terminationKind || run.controller.signal.aborted) void terminate().then(() => {
          if (!this.active.has(runId)) this.retainSurvivors(runId, run);
        });
        return { ...handle, terminate };
      } },
      authContext: {
        authToken: { ...unsigned, signature: signChannelAuthToken(unsigned, channelAuthSecret) },
        policyDecision: { ...grant, allowed: true, action: 'execute_turn', switchModelVerified: true,
          decidedAt: unsigned.issuedAt, wave1UnlockSatisfied: true },
        currentPolicyEpoch: epochs.policyEpoch, currentControlEpoch: epochs.controlEpoch,
      },
    };
    if (getExecutionMode() !== channel) throw new Error('ERR_FORMAL_EXECUTOR_UNAVAILABLE');
    const dispatch = byosBridge.evaluateQuotaAndDispatch({ registry: byosRegistry, driverId, request,
      providerFamily: quotaFamilies[run.providerFamily], nowMs: this.clock.nowMs() });
    this.resolveRunProcessHandles(runId, run);
    return dispatch;
  }

  // A new Grok turn has no resume session. Keep every observed PGID even after bridge stream cleanup.
  private resolveRunProcessHandles(runId: string, run: RunGroups) {
    for (const p of this.options.byosBridge.getActiveProcesses()) {
      if ((p.runId === runId || p.sessionId === run.fenceKey) && !run.groups.has(p.pgid)) run.groups.set(p.pgid, { pgid: p.pgid });
    }
    // A detached child is its own PGID leader. A stopped first read can precede registerProcess.
    for (const { pid } of run.startup ?? []) {
      if (pid && !run.groups.has(pid) && isProcessGroupAlive(pid)) run.groups.set(pid, { pgid: pid });
    }
    return [...run.groups.values()];
  }

  private killGroup(group: RunProcess) {
    return group.killing ??= group.handle ? group.handle.terminate('SIGTERM', 25)
      : terminateProcessGroup(group.pgid, { gracePeriodMs: 25, reason: 'manual_kill' }).then(() => {});
  }

  private finish(run: ActiveRunState, result: Wb30SseTerminalFallback) {
    const { runId } = run.meta;
    const usage = result.state === 'completed' ? run.observation.usage
      : { state: 'unavailable' as const, reason: result.failureReason ?? 'run_stopped' };
    run.observation = Object.freeze({ ...run.observation, ...result, usage });
    this.recent.set(runId, { tenantId: run.meta.tenantId, observation: run.observation });
    if (this.recent.size > 128) this.recent.delete(this.recent.keys().next().value!);
    this.close(run, terminal(runId, result));
  }

  // Node publishes the child object before spawn assigns its PID. Observe only this driver's first read.
  private async firstRead(run: ActiveRunState, iter: AsyncIterator<ByosStreamEvent>) {
    const children = run.startup = new Set<ChildProcess>();
    const observe = (event: unknown) => {
      if (launchScope.getStore() === children) children.add((event as { process: ChildProcess }).process);
    };
    childStarts.subscribe(observe);
    try { return await launchScope.run(children, () => interruptible(run.controller.signal, () => iter.next())); }
    finally {
      childStarts.unsubscribe(observe);
      this.resolveRunProcessHandles(run.meta.runId, run);
      children.clear();
      run.startup = undefined;
    }
  }

  private async pump(run: ActiveRunState) {
    const { runId } = run.meta;
    let iter: AsyncIterator<ByosStreamEvent> | undefined;
    try {
      const dispatch = this.dispatch(run);
      if (!dispatch.allowed) throw new Error('ERR_QUOTA_BLOCKED');
      iter = dispatch.stream[Symbol.asyncIterator]();
      let errorCode: string | undefined;
      for (let next = await this.firstRead(run, iter); next && !next.done && !run.terminationKind;
        next = await interruptible(run.controller.signal, () => iter!.next())) {
        if (errorCode) continue;
        const event = next.value;
        if (event.type === 'error') { errorCode = event.code; continue; } // Drain so registry accounts for the failure.
        if (event.type === 'session_started' || event.type === 'turn_completed') {
          run.reportedModelId = event.reportedModelId ?? run.reportedModelId;
          if (run.reportedModelId) run.observation = { ...run.observation, actualModelVersion: run.reportedModelId };
        }
        if (event.type === 'text_delta' || event.type === 'reasoning_delta' || event.type === 'usage') {
          if (event.type === 'usage') run.usage = event.usage;
          else if (event.type === 'text_delta') run.accumulatedText += event.delta;
          else run.accumulatedReasoning += event.delta;
          const { type } = event;
          for (const res of run.clients) send(res, type === 'usage' ? { runId, type, usage: event.usage } : { runId, type, delta: event.delta });
        }
        if (event.type === 'turn_completed') {
          if (this.resolveRunProcessHandles(runId, run).some(p => isProcessGroupAlive(p.pgid))) throw new Error('ERR_BYOS_ORPHAN_GROUP');
          run.terminationKind = 'complete';
          run.finalizing = Promise.resolve().then(() => this.complete(run, event));
          // Drain the registry's success accounting without letting a stalled trailing read block cleanup.
          await Promise.race([iter.next(), run.finalizing]);
          break;
        }
      }
      if (!run.terminationKind) throw new Error(errorCode ?? 'ERR_PROTOCOL_INCOMPLETE_STREAM');
    } catch (err) {
      const code = isByosDriverError(err) ? err.code : err instanceof Error ? err.message : '';
      if (!run.terminationKind) run.finalizing = this.terminate(run, /^ERR_[A-Z0-9_]+$/.test(code) ? code : 'ERR_BYOS_FAILED');
    } finally {
      try { await run.finalizing; } finally {
        this.cleanupRunResources(run);
        void Promise.resolve().then(() => iter?.return?.()).catch(() => {});
      }
    }
  }

  private async complete(run: ActiveRunState, event: Extract<ByosStreamEvent, { type: 'turn_completed' }>) {
    const { runId, requestId, callbacks } = run.meta;
    const { inputTokens, outputTokens, totalTokens, cachedInputTokens } = event.usage;
    const receiptId = `rcpt_${randomUUID()}`, endedAt = this.clock.nowIso();
    const usage = { inputTokens, outputTokens, totalTokens: totalTokens ?? null, cachedInputTokens };
    try { await callbacks.onComplete({ runId, finalText: event.finalText, reportedModelId: run.reportedModelId, usage, receiptId, endedAt }); }
    catch { return this.terminate(run, 'ERR_WB30_COMPLETION_WRITE_FAILED'); }
    run.observation = { ...run.observation, usage: inputTokens !== null && outputTokens !== null
      ? { state: 'confirmed', requestId, receiptId, inputTokens, outputTokens, totalTokens: totalTokens ?? inputTokens + outputTokens,
          costCents: null, currency: null } : { state: 'unavailable', reason: 'upstream_usage_incomplete' } };
    this.finish(run, { state: 'completed', endedAt });
  }

  private async reapProcessGroups(run: ActiveRunState, reason: string) {
    const { byosBridge, byosRegistry } = this.options;
    const { runId } = run.meta;
    const pgid = this.resolveRunProcessHandles(runId, run)[0]?.pgid;
    const fence = byosBridge.sessionFenceRegistry.fenceSession({ sessionId: run.fenceKey, runId, reason, pgid, ...byosBridge.getCurrentEpochs() });
    // Claim the driver's kill promise before its fire-and-forget abort hook can drop an EPERM rejection.
    const stopping = [fence, byosRegistry.abortTurn(run.driverId, runId, reason)];
    run.controller.abort(reason);
    // The managed runner checks the fence and abort signal synchronously immediately before spawn.
    // Join every kill, including registrations that arrived while an earlier group was terminating.
    let failed = false;
    let groups: RunProcess[];
    do {
      groups = this.resolveRunProcessHandles(runId, run);
      const kills = groups.map(p => p.killing ?? (isProcessGroupAlive(p.pgid) ? this.killGroup(p) : undefined));
      const results = await Promise.allSettled([...stopping, ...kills]);
      if (results.some(r => r.status === 'rejected')) failed = true;
    } while (groups.length !== this.resolveRunProcessHandles(runId, run).length);
    return failed || groups.some(p => isProcessGroupAlive(p.pgid));
  }

  private async terminate(run: ActiveRunState, reason: string, stop?: StopCallbacks) {
    run.terminationKind = stop ? 'stop' : 'fail';
    const { runId, callbacks } = run.meta;
    run.reaping = this.reapProcessGroups(run, reason);
    const failed = await run.reaping;
    const endedAt = this.clock.nowIso();
    if (stop) {
      const stopReceiptId = failed ? null : `stop_${randomUUID()}`, failureReason = failed ? 'ERR_STOP_FAILED' : null;
      try { await stop.onStopped({ runId, stopReceiptId, endedAt, failed, failureReason }); }
      catch { reason = 'ERR_WB30_STOP_WRITE_FAILED'; run.terminationKind = 'fail'; }
      if (run.terminationKind === 'stop') return this.finish(run, { state: failed ? 'stop_failed' : 'stopped', stopReceiptId, failureReason, endedAt });
    }
    await callbacks.onFail({ runId, failureReason: reason, endedAt });
    this.finish(run, { state: 'failed', failureReason: reason, endedAt });
  }

  private retainSurvivors(runId: string, run: RunGroups) {
    const { lease, fenceKey } = run;
    const live = this.resolveRunProcessHandles(runId, run).filter(p => isProcessGroupAlive(p.pgid));
    if (live.length) {
      const groups = new Map(live.map(p => [p.pgid, p]));
      this.survivingGroups.set(runId, { lease, groups, fenceKey });
      return true;
    }
    this.survivingGroups.delete(runId);
    release(lease);
    return false;
  }

  private cleanupRunResources(run: ActiveRunState) {
    this.retainSurvivors(run.meta.runId, run);
    this.active.delete(run.meta.runId);
    this.close(run);
  }

  async requestStop(runId: string, reason: string, callbacks: StopCallbacks): ReturnType<Wb30LiveExecutorPort['requestStop']> {
    const run = this.active.get(runId);
    if (run && !run.terminationKind) {
      run.observation = { ...run.observation, state: 'stopping' };
      run.finalizing = this.terminate(run, reason, callbacks);
    }
    if (run?.terminationKind === 'stop' && !run.observation.endedAt) return wb30Ok({ state: 'stopping' as const }, 202);
    try { await run?.finalizing; } catch { return reject(503, 'ERR_WB30_TERMINAL_WRITE_FAILED'); }
    const result = run?.observation ?? this.recent.get(runId)?.observation;
    if (!result) return wb30Err('NOT_FOUND', 'No such BYOS run.');
    const { state } = result;
    if (state === 'running' || state === 'queued' || state === 'waiting_input') return reject(503, 'ERR_WB30_TERMINAL_WRITE_FAILED');
    return wb30Ok({ state, stopReceiptId: result.stopReceiptId ?? null, endedAt: result.endedAt, failureReason: result.failureReason });
  }

  // The thread port has already authorized the stored run. Direct tenant-scoped callers must match its owner.
  getRun(runId: string, tenantId?: string) {
    const run = this.active.get(runId) ?? this.recent.get(runId);
    return run && (tenantId === undefined || run.tenantId === tenantId) ? run.observation : null;
  }

  private close(run: ActiveRunState, event?: Wb30RunSseEvent) {
    for (const res of run.clients) {
      if (event) send(res, event);
      if (!closed(res)) res.end();
    }
    run.clients.clear();
  }

  subscribeRunEvents(runId: string, res: ServerResponse, tenantId: string, terminalFallback?: Wb30SseTerminalFallback) {
    if (closed(res)) return;
    const run = this.active.get(runId), recent = this.recent.get(runId);
    if (!tenantId || ((run || recent) ? !this.getRun(runId, tenantId) : !terminalFallback)) {
      res.writeHead(404); res.end(); return;
    }
    const snapshot = recent?.observation ?? (!run ? terminalFallback : undefined);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    if (snapshot && ['completed', 'failed', 'stopped', 'stop_failed'].includes(snapshot.state)) {
      send(res, terminal(runId, snapshot));
      if (!closed(res)) res.end();
    } else if (run && !this.shuttingDown) {
      send(res, { runId, type: 'run_state', state: run.observation.state, accumulatedText: run.accumulatedText,
        accumulatedReasoning: run.accumulatedReasoning, reportedModelId: run.reportedModelId, usage: run.usage,
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE, externalCustomerDeliveryBlocked: true });
      if (closed(res)) return;
      run.clients.add(res);
      res.once('close', () => run.clients.delete(res));
    } else res.end();
  }

  async shutdownAll() {
    this.shutdownController.abort();
    for (const prepared of this.prepared.keys()) { this.cancelled.add(prepared); prepared.releaseUnused('shutdown'); }
    const runs = [...this.active.values()];
    for (const run of runs) this.close(run);
    for (const run of runs) if (!run.terminationKind) void this.requestStop(run.meta.runId, 'shutdown', run.meta.callbacks);
    // Only shutdown may release after physical exit but before publication. Normal stop still
    // holds its lease through the receipt. Never race a timeout against a live process group.
    await Promise.all(runs.map(async run => {
      await run.reaping;
      this.retainSurvivors(run.meta.runId, run);
    }));
    // A bridge handle memoizes its first attempt. Retry surviving groups through the POSIX guard directly.
    const held = await Promise.all([...this.survivingGroups].map(async ([id, run]) => {
      const live = this.resolveRunProcessHandles(id, run).filter(p => isProcessGroupAlive(p.pgid));
      await Promise.allSettled(live.map(p => terminateProcessGroup(p.pgid, { gracePeriodMs: 25, reason: 'shutdown' })));
      return this.retainSurvivors(id, run);
    }));
    if (held.some(Boolean)) throw new Error('ERR_STOP_FAILED');
    if (!runs.length) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([Promise.all(runs.map(run => run.done)), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('ERR_WB30_SHUTDOWN_PERSISTENCE_TIMEOUT')),
          this.options.shutdownPersistenceTimeoutMs ?? 100);
      })]);
      if (runs.some(run => run.persistenceFailed)) throw new Error('ERR_WB30_SHUTDOWN_PERSISTENCE_FAILED');
    } finally { clearTimeout(timer); }
  }
}
