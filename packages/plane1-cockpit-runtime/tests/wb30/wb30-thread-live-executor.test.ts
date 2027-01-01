/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Gap 2 Wave 2 (PR-2B-2) Immutable Negative-Control Evals:
 * 1. Four-phase dual-track execution + post-tx `activeTxStorage.exit` persistence across cold restart,
 *    zero `txQueue` stall during slow `prepareRun`, 0ms fast-stream completion, empty `finalText` safety,
 *    nullable incomplete usage honesty, and `StoredRun.connectionId` parity.
 * 2. Pre-tx rejections (429/403/503) with zero `wb30_operations` write / zero budget leak / stable
 *    same-operationId retry; tx failure/replay `releaseUnused()`; Stage 1->3 concurrent model switch 409.
 * 3. `R2-N-01` pre-tx authorization, role (`readonly`/`reviewer`), personal-space privacy, stale
 *    revision/epoch guards (0 `prepareRun` calls), unavailable connection 422, and Fail-Closed 422 when
 *    `liveExecutor` is omitted.
 * 4. `R2-N-05` post-tx `stopRun` + `finalizeStoppedLiveRun` budget release + restart readback,
 *    `failLiveRun` budget release, idempotent late terminal callbacks, and `R2-N-04` `AbortSignal` passthrough.
 * 5. `R2-N-03` one-shot cold-start convergence of stranded `running`/`stopping` live runs AND critical
 *    negative control verifying unrelated tx rollback (`restoreSnapshot`) never kills active live runs.
 * 6. Coexistence with `conn-offline-stub` (`realModelCalls === 0`) and strict 47-route lock.
 */

import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WB30_BYOS_INTERNAL_SELF_USE_BANNER,
  WB30_ROUTE_PREFIX,
  createWb30Runtime,
  wb30Err,
  wb30Ok,
  type BotUsageResult,
  type CreateConversationResult,
  type CreateTurnResult,
  type GetConversationResult,
  type StopRunResult,
  type Wb30ActorContext,
  type Wb30LiveExecutorObservation,
  type Wb30LiveExecutorPort,
  type Wb30LivePreparedRun,
  type Wb30LiveRunLaunchMeta,
  type Wb30LiveRunStoppedInput,
  type Wb30Result,
  type Wb30Runtime,
  type Wb30Space,
  type Wb30ThreadRunResult,
} from '../../src/wb30/index.ts';

const TENANT_MAIN = 'tenant-pr2b2-live';
const PROJECT_A: Wb30Space = Object.freeze({ kind: 'project', projectId: 'proj-live-a' });
const PERSONAL_SPACE: Wb30Space = Object.freeze({ kind: 'personal' });

function makeActor(overrides?: Partial<Wb30ActorContext>): Wb30ActorContext {
  return Object.freeze({
    tenantId: TENANT_MAIN,
    actorId: 'actor-owner',
    role: 'owner',
    deploymentId: 'deploy-local-pr2b2',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
    ...overrides,
  });
}

function relativeUsageWindow(nowMs = Date.now()): Readonly<{ from: string; to: string }> {
  return Object.freeze({
    from: new Date(nowMs - 86_400_000).toISOString(),
    to: new Date(nowMs + 86_400_000).toISOString(),
  });
}

type PrepareHook = (
  input: Parameters<Wb30LiveExecutorPort['prepareRun']>[0],
) => Promise<Wb30Result<Wb30LivePreparedRun> | null>;

type LaunchHook = (
  prepared: Wb30LivePreparedRun,
  meta: Wb30LiveRunLaunchMeta,
) => void | Promise<void>;

type StopHook = (
  runId: string,
  reason: string,
  callbacks: Readonly<{ onStopped(input: Wb30LiveRunStoppedInput): Promise<void> }>,
) => Promise<
  Wb30Result<
    Readonly<{
      state: 'stopping' | 'stopped' | 'stop_failed' | 'completed' | 'failed';
      stopReceiptId?: string | null;
      endedAt?: string | null;
      failureReason?: string | null;
    }>
  >
>;

class ControlledLiveExecutorHarness implements Wb30LiveExecutorPort {
  prepareCalls: Array<Parameters<Wb30LiveExecutorPort['prepareRun']>[0]> = [];
  releasedPrepared: Array<{ preparedId: string; reason?: string }> = [];
  launchedRuns = new Map<string, Wb30LiveRunLaunchMeta>();
  launchOrder: string[] = [];
  observations = new Map<string, Wb30LiveExecutorObservation>();
  stopCalls: Array<{ runId: string; reason: string; onStopped: (i: Wb30LiveRunStoppedInput) => Promise<void> }> = [];
  onPrepare?: PrepareHook;
  onLaunch?: LaunchHook;
  onStop?: StopHook;

  async prepareRun(
    input: Parameters<Wb30LiveExecutorPort['prepareRun']>[0],
  ): Promise<Wb30Result<Wb30LivePreparedRun>> {
    this.prepareCalls.push(input);
    if (this.onPrepare) {
      const custom = await this.onPrepare(input);
      if (custom !== null) return custom;
    }
    const preparedId = `prep_${this.prepareCalls.length}_${input.operationId}`;
    return wb30Ok({
      preparedId,
      connectionId: input.connectionId,
      configuredModelId: input.configuredModelId,
      executionChannel: 'byos_internal_self_use' as const,
      releaseUnused: (reason?: string) => {
        this.releasedPrepared.push({ preparedId, reason });
      },
    });
  }

  launchPreparedRun(prepared: Wb30LivePreparedRun, meta: Wb30LiveRunLaunchMeta): void | Promise<void> {
    this.launchedRuns.set(meta.runId, meta);
    this.launchOrder.push(meta.runId);
    this.observations.set(
      meta.runId,
      Object.freeze({
        runId: meta.runId,
        state: 'running',
        actualExecutionChannel: 'byos_internal_self_use',
        actualModelVersion: meta.configuredModelId,
        usage: Object.freeze({ state: 'pending', reason: 'live_in_progress' }),
      }),
    );
    if (this.onLaunch) return this.onLaunch(prepared, meta);
  }

  getRun(runId: string): Wb30LiveExecutorObservation | null {
    return this.observations.get(runId) ?? null;
  }

  async requestStop(
    runId: string,
    reason: string,
    callbacks: Readonly<{ onStopped(input: Wb30LiveRunStoppedInput): Promise<void> }>,
  ) {
    this.stopCalls.push({ runId, reason, onStopped: callbacks.onStopped });
    if (this.onStop) return this.onStop(runId, reason, callbacks);
    const cur = this.observations.get(runId);
    if (cur) {
      this.observations.set(runId, Object.freeze({ ...cur, state: 'stopping' }));
    }
    return wb30Ok({ state: 'stopping' as const });
  }
}

function seedLiveAndStubBots(runtime: Wb30Runtime, owner: Wb30ActorContext): void {
  runtime.host.grantActor(owner, { allowedProjectIds: ['proj-live-a'] });

  runtime.modelStore.seedConnection({
    tenantId: TENANT_MAIN,
    connectionId: 'conn-byos-agy',
    label: 'BYOS Agy Live',
    status: 'available',
    executionChannel: 'byos_internal_self_use',
    supportedModelIds: ['gemini-4-neon', 'claude-opus-5-5'],
    allowedBillingOwners: ['owner-live', 'owner-stub'],
    supportedCurrencies: ['CNY', 'USD'],
  });
  runtime.modelStore.seedConnection({
    tenantId: TENANT_MAIN,
    connectionId: 'conn-byos-grok',
    label: 'BYOS Grok Live',
    status: 'available',
    executionChannel: 'byos_internal_self_use',
    supportedModelIds: ['grok-4.7'],
    allowedBillingOwners: ['owner-live'],
    supportedCurrencies: ['CNY', 'USD'],
  });
  runtime.modelStore.seedConnection({
    tenantId: TENANT_MAIN,
    connectionId: 'conn-offline-stub',
    label: 'Offline Stub',
    status: 'available',
    executionChannel: 'offline-stub',
    supportedModelIds: ['offline-stub-default', 'gemini-4-neon'],
    allowedBillingOwners: ['owner-live', 'owner-stub'],
    supportedCurrencies: ['CNY', 'USD'],
  });

  const seedBot = (params: {
    botId: string;
    connectionId: string;
    modelId: string;
    billingOwner: string;
    spaces: readonly Wb30Space[];
  }) => {
    runtime.directoryStore.seedBot({
      botId: params.botId,
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: params.spaces[0]!,
      allowedSpaces: params.spaces,
      name: `Bot ${params.botId}`,
      responsibility: 'Live executor test bot',
      systemPrompt: 'Live executor test prompt.',
      defaultModelId: params.modelId,
      lifecycle: 'active',
      runtime: 'idle',
      botRevision: 'botrev-1',
      modelRevision: 'modelrev-1',
      policyEpoch: owner.policyEpoch,
    });
    runtime.roleStore.seedRole({
      botId: params.botId,
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: params.spaces[0]!,
      allowedSpaces: params.spaces,
      botVersion: 1,
      botRevision: 'botrev-1',
      name: `Bot ${params.botId}`,
      description: 'Live executor test bot',
      instruction: 'Live executor test prompt.',
      roleLabel: `Bot ${params.botId}`,
      policyEpoch: owner.policyEpoch,
      createdByActorId: owner.actorId,
    });
    runtime.modelStore.seedBotModel({
      botId: params.botId,
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: params.spaces[0]!,
      allowedSpaces: params.spaces,
      defaultModelId: params.modelId,
      connectionId: params.connectionId,
      budgetCents: 20,
      currency: 'CNY',
      billingOwner: params.billingOwner,
      policyEpoch: owner.policyEpoch,
    });
  };

  seedBot({
    botId: 'bot-live',
    connectionId: 'conn-byos-agy',
    modelId: 'gemini-4-neon',
    billingOwner: 'owner-live',
    spaces: [PROJECT_A, PERSONAL_SPACE],
  });
  seedBot({
    botId: 'bot-stub',
    connectionId: 'conn-offline-stub',
    modelId: 'offline-stub-default',
    billingOwner: 'owner-stub',
    spaces: [PROJECT_A],
  });
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe('PR-2B-2 · WB30 ThreadService two-phase live executor, R2-N-01..05 & cold-start convergence', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('runs prepareRun outside txQueue (deterministic barrier for concurrent PATCH /role), persists 0ms fast-stream reply + cachedInputTokens + reportedModelId via activeTxStorage.exit across cold restart, safely handles empty finalText & partial null usage, and preserves StoredRun.connectionId', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b2-stage04-'));
    tempDirs.push(dataDir);
    const stateFile = path.join(dataDir, 'wb30-state.json');

    const live = new ControlledLiveExecutorHarness();
    const runtime = createWb30Runtime({ stateFile, liveExecutor: live });
    const owner = makeActor();
    seedLiveAndStubBots(runtime, owner);

    // 1. Hold prepareRun suspended on a deterministic Promise barrier and verify concurrent
    //    PATCH /role commits BEFORE prepareRun is released (PR58-C-14, zero wall-clock flakiness).
    let releaseSlowPrepare!: () => void;
    let enteredPrepare!: () => void;
    let prepareResolved = false;
    const enteredPreparePromise = new Promise<void>((r) => {
      enteredPrepare = r;
    });
    live.onPrepare = async () => {
      enteredPrepare();
      await new Promise<void>((r) => {
        releaseSlowPrepare = r;
      });
      prepareResolved = true;
      return null;
    };

    // 2. 0ms synchronous/instant fast-stream completion right inside launchPreparedRun!
    let fastCompletePromise: Promise<void> | null = null;
    live.onLaunch = (_prepared, meta) => {
      fastCompletePromise = meta.callbacks.onComplete({
        runId: meta.runId,
        finalText: 'LIVE_AGY_FAST_REPLY_OK',
        reportedModelId: 'gemini-4-neon-202612',
        usage: {
          inputTokens: 1500,
          outputTokens: 320,
          totalTokens: 1820,
          cachedInputTokens: 1200,
        },
        receiptId: 'rcpt-fast-1',
      });
    };

    const convPromise = runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-live-conv-fast',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-live-fast',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Hello live fast stream', attachmentIds: [], quoteRefs: [] },
      },
    });

    await enteredPreparePromise;
    const rolePatch = await runtime.dispatch({
      method: 'PATCH',
      pathname: `${WB30_ROUTE_PREFIX}/bots/bot-live/role`,
      actor: owner,
      body: {
        operationId: 'op-concurrent-role-patch',
        space: PROJECT_A,
        expectedRevision: 'botrev-1',
        expectedBotRevision: 'botrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        draft: {
          name: 'Bot live renamed while prepareRun waits',
          description: 'Concurrent role update',
          instruction: 'Updated instruction during slow prepareRun.',
          roleLabel: 'Live Concurrent Role',
        },
      },
    });
    expect(rolePatch.ok).toBe(true);
    // Deterministic proof: PATCH /role committed on txQueue while prepareRun is still suspended.
    expect(prepareResolved).toBe(false);

    releaseSlowPrepare();

    const convRes = await convPromise;
    expect(convRes.ok).toBe(true);
    if (!convRes.ok) throw new Error(JSON.stringify(convRes));
    expect(convRes.httpStatus).toBe(201);
    const convData = convRes.data as CreateConversationResult;
    expect(convData.actualExecutionChannel).toBe('byos_internal_self_use');
    expect(convData.actualModelVersion).toBe('gemini-4-neon');
    expect(convData.executionModeBanner).toBe(WB30_BYOS_INTERNAL_SELF_USE_BANNER);

    expect(fastCompletePromise).not.toBeNull();
    await fastCompletePromise!;

    // Verify StoredRun.connectionId is preserved in listUsageLedger & getUsageByRequestId (NOT 'conn-byos_internal_self_use').
    const threadLedger = await runtime.thread.listUsageLedger(owner, { botId: 'bot-live' });
    expect(threadLedger.ok).toBe(true);
    if (threadLedger.ok) {
      expect(threadLedger.data).toHaveLength(1);
      expect(threadLedger.data[0]?.connectionId).toBe('conn-byos-agy');
      expect(threadLedger.data[0]?.actualModelVersion).toBe('gemini-4-neon-202612');
    }
    const singleLedger = await runtime.thread.getUsageByRequestId(owner, convData.requestId);
    expect(singleLedger.ok).toBe(true);
    if (singleLedger.ok) {
      expect(singleLedger.data.connectionId).toBe('conn-byos-agy');
      expect(singleLedger.data.totalTokens).toBe(1820);
    }

    // 3. Follow-up createTurn with EMPTY/WHITESPACE finalText + INCOMPLETE nullable usage (must not crash or fake 0!).
    live.onPrepare = undefined;
    let turnCompletePromise: Promise<void> | null = null;
    live.onLaunch = (_prepared, meta) => {
      turnCompletePromise = meta.callbacks.onComplete({
        runId: meta.runId,
        finalText: '   \n\t  ',
        reportedModelId: 'gemini-4-neon-partial',
        usage: {
          inputTokens: 210,
          outputTokens: null,
          totalTokens: null,
          cachedInputTokens: 64,
        },
        receiptId: 'rcpt-partial-2',
      });
    };

    const convAfterTurn1 = await runtime.thread.getConversation(owner, convData.conversationId);
    expect(convAfterTurn1.ok).toBe(true);
    if (!convAfterTurn1.ok) throw new Error('expected convAfterTurn1');
    expect(convAfterTurn1.data.messages).toHaveLength(2);
    expect(convAfterTurn1.data.messages[1]?.text).toBe('LIVE_AGY_FAST_REPLY_OK');

    const turnRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations/${convData.conversationId}/turns`,
      actor: owner,
      body: {
        operationId: 'op-live-turn-empty-partial',
        space: PROJECT_A,
        expectedRevision: convAfterTurn1.data.revision,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        modelRevision: 'modelrev-1',
        message: { text: 'Return blank text with partial usage', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(turnRes.ok).toBe(true);
    if (!turnRes.ok) throw new Error(JSON.stringify(turnRes));
    const turnData = turnRes.data as CreateTurnResult;
    expect('executionModeBanner' in turnData).toBe(false);
    expect(turnData.actualExecutionChannel).toBe('byos_internal_self_use');
    await turnCompletePromise!;

    // 4. Cold-restart a brand new Wb30Runtime from disk stateFile (WITHOUT liveExecutor!) and read everything back.
    expect(fs.existsSync(stateFile)).toBe(true);
    const restarted = createWb30Runtime({ stateFile });

    const convReadback = await restarted.dispatch({
      method: 'GET',
      pathname: `${WB30_ROUTE_PREFIX}/conversations/${convData.conversationId}`,
      actor: owner,
    });
    expect(convReadback.ok).toBe(true);
    if (convReadback.ok) {
      const dto = convReadback.data as GetConversationResult;
      // 3 messages: turn1 user + turn1 assistant + turn2 user (turn2 blank finalText cleanly skipped!).
      expect(dto.messages).toHaveLength(3);
      expect(dto.messages[1]?.role).toBe('assistant');
      expect(dto.messages[1]?.text).toBe('LIVE_AGY_FAST_REPLY_OK');
      expect(dto.sourceLinks).toHaveLength(1);
      expect(dto.sourceLinks[0]?.sourceMessageId).toBe(convData.messageId);
      expect(dto.sourceLinks[0]?.replyMessageId).toBe(dto.messages[1]?.ref.messageId);
    }

    const run1Readback = await restarted.thread.getRun(owner, convData.runId);
    expect(run1Readback.ok).toBe(true);
    if (run1Readback.ok) {
      expect(run1Readback.data.state).toBe('completed');
      expect(run1Readback.data.actualModelVersion).toBe('gemini-4-neon-202612');
      expect(run1Readback.data.usage.state).toBe('confirmed');
      if (run1Readback.data.usage.state === 'confirmed') {
        expect(run1Readback.data.usage.inputTokens).toBe(1500);
        expect(run1Readback.data.usage.outputTokens).toBe(320);
        expect(run1Readback.data.usage.totalTokens).toBe(1820);
      }
    }

    const run2Readback = await restarted.thread.getRun(owner, turnData.runId);
    expect(run2Readback.ok).toBe(true);
    if (run2Readback.ok) {
      expect(run2Readback.data.state).toBe('completed');
      expect(run2Readback.data.actualModelVersion).toBe('gemini-4-neon-partial');
      expect(run2Readback.data.usage).toEqual({
        state: 'unavailable',
        reason: 'upstream_usage_incomplete',
      });
    }

    const win = relativeUsageWindow();
    const botUsageReadback = await restarted.dispatch({
      method: 'GET',
      pathname: `${WB30_ROUTE_PREFIX}/bots/bot-live/usage`,
      query: { from: win.from, to: win.to, space: 'project', projectId: 'proj-live-a' },
      actor: owner,
    });
    expect(botUsageReadback.ok).toBe(true);
    if (botUsageReadback.ok) {
      const dto = botUsageReadback.data as BotUsageResult;
      const byReq = new Map(dto.entries.map((e) => [e.requestId, e]));
      const e1 = byReq.get(convData.requestId);
      const e2 = byReq.get(turnData.requestId);
      expect(e1?.connectionId).toBe('conn-byos-agy');
      expect(e1?.actualModelVersion).toBe('gemini-4-neon-202612');
      expect(e1?.cachedInputTokens).toBe(1200);
      expect(e1?.inputTokens).toBe(1500);
      expect(e1?.outputTokens).toBe(320);
      expect(e1?.totalTokens).toBe(1820);
      expect(e2?.connectionId).toBe('conn-byos-agy');
      expect(e2?.actualModelVersion).toBe('gemini-4-neon-partial');
      expect(e2?.cachedInputTokens).toBe(64);
      expect(e2?.inputTokens).toBe(210);
      expect(e2?.outputTokens).toBeNull();
      expect(e2?.totalTokens).toBeNull();
      expect(dto.unknownCostRequestIds).toEqual(expect.arrayContaining([convData.requestId, turnData.requestId]));
    }
    expect(restarted.host.executor.realModelCalls).toBe(0);
  });

  it('keeps pre-tx 429/403/503 rejections free of wb30_operations writes and budget leaks with stable same-op retry, calls releaseUnused on tx abort/replay, and blocks Stage 1->3 concurrent model switch with 409', async () => {
    const live = new ControlledLiveExecutorHarness();
    const runtime = createWb30Runtime({ liveExecutor: live });
    const owner = makeActor();
    seedLiveAndStubBots(runtime, owner);

    const countReservations = async () =>
      (await runtime.modelStore.listBudgetReservationsByOwner(TENANT_MAIN, 'owner-live', 'CNY')).length;

    // 1. Pre-tx rejections: 429 quota, 403 grok whitelist, 503 circuit breaker -> 0 wb30_operations, 0 budget leak, stable retry.
    const preRejectCases = [
      {
        opId: 'op-pre-429',
        code: 'CAPABILITY_UNSUPPORTED' as const,
        upstreamHttpStatus: 429,
        upstreamCode: 'ERR_QUOTA_BLOCKED',
      },
      {
        opId: 'op-pre-403',
        code: 'FORBIDDEN' as const,
        upstreamHttpStatus: 403,
        upstreamCode: 'ERR_GROK_MODEL_FORBIDDEN',
      },
      {
        opId: 'op-pre-503',
        code: 'CAPABILITY_UNSUPPORTED' as const,
        upstreamHttpStatus: 503,
        upstreamCode: 'ERR_CIRCUIT_BREAKER_OPEN',
      },
    ];

    for (const c of preRejectCases) {
      live.onPrepare = async () =>
        wb30Err(c.code, `Blocked by ${c.upstreamCode}`, {
          details: { upstreamHttpStatus: c.upstreamHttpStatus, upstreamCode: c.upstreamCode },
        });
      for (const attempt of [1, 2]) {
        const res = await runtime.dispatch({
          method: 'POST',
          pathname: `${WB30_ROUTE_PREFIX}/conversations`,
          actor: owner,
          body: {
            operationId: c.opId,
            space: PROJECT_A,
            expectedRevision: null,
            expectedPolicyEpoch: owner.policyEpoch,
            botId: 'bot-live',
            draftId: `draft-${c.opId}`,
            modelRevision: 'modelrev-1',
            firstMessage: { text: `Attempt ${attempt}`, attachmentIds: [], quoteRefs: [] },
          },
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error.details?.upstreamHttpStatus).toBe(c.upstreamHttpStatus);
          expect(res.error.details?.upstreamCode).toBe(c.upstreamCode);
        }
        const opLookup = await runtime.lookupOperation(owner, c.opId);
        expect(opLookup.ok).toBe(true);
        if (opLookup.ok) {
          expect(opLookup.data.state).toBe('unknown');
        }
      }
    }
    expect(await countReservations()).toBe(0);
    expect(live.launchOrder).toHaveLength(0);

    // 2a. PR58-C-03: Initial missing quoteRef is rejected in Stage 1 -> 0 prepareRun, 404, 0 launch.
    live.onPrepare = undefined;
    const prepBeforeBadQuote = live.prepareCalls.length;
    const badQuoteRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-tx-fail-quote',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-tx-fail',
        modelRevision: 'modelrev-1',
        firstMessage: {
          text: 'Quote missing message',
          attachmentIds: [],
          quoteRefs: [
            {
              ref: {
                space: { ...PROJECT_A },
                botId: 'bot-live',
                conversationId: 'conv_missing',
                messageId: 'msg_missing',
                revision: 'rev-1',
              },
              excerpt: 'nope',
            },
          ],
        },
      },
    });
    expect(badQuoteRes.ok).toBe(false);
    if (!badQuoteRes.ok) expect(badQuoteRes.httpStatus).toBe(404);
    expect(live.prepareCalls.length).toBe(prepBeforeBadQuote);
    expect(live.launchOrder).toHaveLength(0);

    // 2b. Dynamic Stage 1->3 tx rejection (bot paused while prepareRun is in flight) ->
    //     MUST invoke prepared.releaseUnused() once and NEVER launchPreparedRun.
    const beforeRel = live.releasedPrepared.length;
    live.onPrepare = async () => {
      const bot = await runtime.directoryStore.getBot(TENANT_MAIN, 'bot-live');
      await runtime.directoryStore.saveBot(Object.freeze({ ...bot!, lifecycle: 'paused' }));
      return null;
    };
    const pausedDuringPrep = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-tx-fail-paused-mid-prep',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-tx-fail-paused',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Paused mid-prepare', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(pausedDuringPrep.ok).toBe(false);
    if (!pausedDuringPrep.ok) expect(pausedDuringPrep.httpStatus).toBe(403);
    expect(live.releasedPrepared.length).toBe(beforeRel + 1);
    expect(live.launchOrder).toHaveLength(0);
    // Restore bot lifecycle to active for subsequent steps.
    const pausedBot = await runtime.directoryStore.getBot(TENANT_MAIN, 'bot-live');
    await runtime.directoryStore.saveBot(Object.freeze({ ...pausedBot!, lifecycle: 'active' }));
    live.onPrepare = undefined;

    // 3. Committed operation replay -> Stage 0 bypasses prepareRun & launchPreparedRun.
    const committed = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-commit-once',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-commit-once',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Commit strictly once', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(committed.ok).toBe(true);
    const prepCountAfterCommit = live.prepareCalls.length;
    const launchCountAfterCommit = live.launchOrder.length;
    const replayed = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-commit-once',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-commit-once',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Commit strictly once', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(replayed.ok).toBe(true);
    if (replayed.ok) expect(replayed.replayed).toBe(true);
    expect(live.prepareCalls.length).toBe(prepCountAfterCommit);
    expect(live.launchOrder.length).toBe(launchCountAfterCommit);

    // 4. PR58-C-05: Per-key singleflight outside txQueue serializes concurrent same-operationId
    //    requests so prepareRun & launchPreparedRun run strictly once, identical follower replays
    //    200 replayed=true, and altered-payload follower returns 409 IDEMPOTENCY_PAYLOAD_MISMATCH.
    let enteredSingleflight!: () => void;
    const enteredSingleflightPromise = new Promise<void>((r) => {
      enteredSingleflight = r;
    });
    let releaseSingleflight!: () => void;
    live.onPrepare = async () => {
      enteredSingleflight();
      await new Promise<void>((r) => {
        releaseSingleflight = r;
      });
      return null;
    };
    const prepBeforeRace = live.prepareCalls.length;
    const launchBeforeRace = live.launchOrder.length;
    const raceBody = {
      operationId: 'op-concurrent-race',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-live',
      draftId: 'draft-race',
      modelRevision: 'modelrev-1',
      firstMessage: { text: 'Concurrent duplicate opId', attachmentIds: [], quoteRefs: [] },
    };
    const raceAPromise = runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: raceBody,
    });
    await enteredSingleflightPromise;
    const raceBPromise = runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: raceBody,
    });
    const raceMismatchPromise = runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        ...raceBody,
        firstMessage: { text: 'Altered payload same opId', attachmentIds: [], quoteRefs: [] },
      },
    });
    releaseSingleflight();
    const [raceA, raceB, raceMismatch] = await Promise.all([
      raceAPromise,
      raceBPromise,
      raceMismatchPromise,
    ]);
    expect(raceA.ok).toBe(true);
    expect(raceB.ok).toBe(true);
    if (raceA.ok && raceB.ok) {
      expect(raceA.replayed).toBe(false);
      expect(raceB.replayed).toBe(true);
      expect(raceB.httpStatus).toBe(200);
    }
    expect(raceMismatch.ok).toBe(false);
    if (!raceMismatch.ok) {
      expect(raceMismatch.httpStatus).toBe(409);
      expect(raceMismatch.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }
    expect(live.prepareCalls.length).toBe(prepBeforeRace + 1);
    expect(live.launchOrder.length).toBe(launchBeforeRace + 1);

    // 5a. Stage 1->3 concurrent PATCH /model switch -> 409 REVISION_CONFLICT + releaseUnused + 0 launch.
    let enteredPatchRace!: () => void;
    const enteredPatchRacePromise = new Promise<void>((r) => {
      enteredPatchRace = r;
    });
    let releasePatchRace!: () => void;
    live.onPrepare = async () => {
      enteredPatchRace();
      await new Promise<void>((r) => {
        releasePatchRace = r;
      });
      return null;
    };
    const relBeforePatchRace = live.releasedPrepared.length;
    const launchBeforePatchRace = live.launchOrder.length;
    const switchedConvPromise = runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-switch-model-race',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-switch-race',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Racing against model switch', attachmentIds: [], quoteRefs: [] },
      },
    });
    await enteredPatchRacePromise;
    const patchModel = await runtime.dispatch({
      method: 'PATCH',
      pathname: `${WB30_ROUTE_PREFIX}/bots/bot-live/model`,
      actor: owner,
      body: {
        operationId: 'op-patch-switch-to-grok',
        space: PROJECT_A,
        expectedRevision: 'modelrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        expectedModelRevision: 'modelrev-1',
        defaultModelId: 'grok-4.7',
        connectionId: 'conn-byos-grok',
        budgetCents: 20,
        currency: 'CNY',
        billingOwner: 'owner-live',
        unavailablePolicyId: 'ask',
      },
    });
    expect(patchModel.ok).toBe(true);
    releasePatchRace();
    const switchedConv = await switchedConvPromise;
    expect(switchedConv.ok).toBe(false);
    if (!switchedConv.ok) {
      expect(switchedConv.httpStatus).toBe(409);
      expect(switchedConv.error.code).toBe('REVISION_CONFLICT');
    }
    expect(live.releasedPrepared.length).toBe(relBeforePatchRace + 1);
    expect(live.launchOrder.length).toBe(launchBeforePatchRace);

    // 5b. In-place binding drift without revision bump -> Stage 3 guard intercepts 409, releases reservation & prepared.
    let enteredDrift!: () => void;
    const enteredDriftPromise = new Promise<void>((r) => {
      enteredDrift = r;
    });
    let releaseDrift!: () => void;
    live.onPrepare = async () => {
      enteredDrift();
      await new Promise<void>((r) => {
        releaseDrift = r;
      });
      return null;
    };
    const relBeforeDrift = live.releasedPrepared.length;
    const launchBeforeDrift = live.launchOrder.length;
    const driftPromise = runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-inplace-drift',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-inplace-drift',
        modelRevision: 'modelrev-2',
        firstMessage: { text: 'In-place drift check', attachmentIds: [], quoteRefs: [] },
      },
    });
    await enteredDriftPromise;
    const curModel = await runtime.modelStore.getBotModel(TENANT_MAIN, 'bot-live');
    runtime.modelStore.seedBotModel({
      ...curModel!,
      modelVersion: 2,
      modelRevision: 'modelrev-2',
      connectionId: 'conn-byos-agy',
      defaultModelId: 'gemini-4-neon',
    });
    releaseDrift();
    const driftRes = await driftPromise;
    expect(driftRes.ok).toBe(false);
    if (!driftRes.ok) {
      expect(driftRes.httpStatus).toBe(409);
      expect(driftRes.error.code).toBe('REVISION_CONFLICT');
    }
    expect(live.releasedPrepared.length).toBe(relBeforeDrift + 1);
    expect(live.launchOrder.length).toBe(launchBeforeDrift);
    const activeResvs = (
      await runtime.modelStore.listBudgetReservationsByOwner(TENANT_MAIN, 'owner-live', 'CNY')
    ).filter((r) => r.state === 'reserved');
    // Only the 2 committed conversations ('op-commit-once' and 'op-concurrent-race') remain reserved.
    expect(activeResvs).toHaveLength(2);
  });

  it('enforces R2-N-01 pre-tx guards (readonly/reviewer 403, cross-user personal 404, stale revision/epoch 409 -> 0 prepareRun) and Fail-Closed 422 when liveExecutor is omitted or connection unavailable', async () => {
    const live = new ControlledLiveExecutorHarness();
    const runtime = createWb30Runtime({ liveExecutor: live });
    const owner = makeActor({ actorId: 'actor-owner', role: 'owner' });
    const memberB = makeActor({ actorId: 'actor-member-b', role: 'member' });
    const readonlyActor = makeActor({ actorId: 'actor-readonly', role: 'readonly' });
    const reviewerActor = makeActor({ actorId: 'actor-reviewer', role: 'reviewer' });
    seedLiveAndStubBots(runtime, owner);
    runtime.host.grantActor(memberB, { allowedProjectIds: ['proj-live-a'] });
    runtime.host.grantActor(readonlyActor, { allowedProjectIds: ['proj-live-a'] });
    runtime.host.grantActor(reviewerActor, { allowedProjectIds: ['proj-live-a'] });

    // Seed an owner personal conversation & a project conversation for turn tests.
    const personalConv = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-owner-personal-conv',
        space: PERSONAL_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-owner-personal',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Owner private thread', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(personalConv.ok).toBe(true);
    const personalCid = (personalConv.ok ? (personalConv.data as CreateConversationResult).conversationId : '');

    const projConv = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-owner-proj-conv',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-owner-proj',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Shared project thread', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(projConv.ok).toBe(true);
    const projCid = (projConv.ok ? (projConv.data as CreateConversationResult).conversationId : '');

    const prepBaseline = live.prepareCalls.length;

    // 1. readonly & reviewer on POST /conversations and POST /turns -> 0 prepareRun, 403 READ_ONLY_ROLE + denied audit.
    for (const roActor of [readonlyActor, reviewerActor]) {
      const cRes = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: roActor,
        body: {
          operationId: `op-ro-conv-${roActor.role}`,
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: roActor.policyEpoch,
          botId: 'bot-live',
          draftId: `draft-ro-${roActor.role}`,
          modelRevision: 'modelrev-1',
          firstMessage: { text: 'Readonly attempt', attachmentIds: [], quoteRefs: [] },
        },
      });
      expect(cRes.ok).toBe(false);
      if (!cRes.ok) {
        expect(cRes.httpStatus).toBe(403);
        expect(cRes.error.code).toBe('READ_ONLY_ROLE');
      }

      const tRes = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations/${projCid}/turns`,
        actor: roActor,
        body: {
          operationId: `op-ro-turn-${roActor.role}`,
          space: PROJECT_A,
          expectedRevision: 'rev-1',
          expectedPolicyEpoch: roActor.policyEpoch,
          botId: 'bot-live',
          modelRevision: 'modelrev-1',
          message: { text: 'Readonly turn attempt', attachmentIds: [], quoteRefs: [] },
        },
      });
      expect(tRes.ok).toBe(false);
      if (!tRes.ok) {
        expect(tRes.httpStatus).toBe(403);
        expect(tRes.error.code).toBe('READ_ONLY_ROLE');
      }
      const deniedAudits = await runtime.host.auditStore.listByTenant(TENANT_MAIN, {
        operationId: `op-ro-conv-${roActor.role}`,
      });
      expect(deniedAudits.some((a) => a.outcome === 'denied' && a.errorCode === 'READ_ONLY_ROLE')).toBe(true);
    }

    // 2. Member B posting turn into Owner's personal conversation -> 0 prepareRun, 404 NOT_FOUND.
    const crossUserTurn = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations/${personalCid}/turns`,
      actor: memberB,
      body: {
        operationId: 'op-member-b-private-probe',
        space: PERSONAL_SPACE,
        expectedRevision: 'rev-1',
        expectedPolicyEpoch: memberB.policyEpoch,
        botId: 'bot-live',
        modelRevision: 'modelrev-1',
        message: { text: 'Probing owner private conv', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(crossUserTurn.ok).toBe(false);
    if (!crossUserTurn.ok) {
      expect(crossUserTurn.httpStatus).toBe(404);
      expect(crossUserTurn.error.code).toBe('NOT_FOUND');
    }

    // 3. Stale expectedRevision / expectedPolicyEpoch / modelRevision -> 0 prepareRun, native 400/409.
    const staleRevTurn = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations/${projCid}/turns`,
      actor: owner,
      body: {
        operationId: 'op-stale-rev',
        space: PROJECT_A,
        expectedRevision: 'rev-999',
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        modelRevision: 'modelrev-1',
        message: { text: 'Stale rev', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(staleRevTurn.ok).toBe(false);
    if (!staleRevTurn.ok) expect(staleRevTurn.httpStatus).toBe(409);

    const staleEpochConv = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-stale-epoch',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 99,
        botId: 'bot-live',
        draftId: 'draft-stale-epoch',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Stale epoch', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(staleEpochConv.ok).toBe(false);
    if (!staleEpochConv.ok) expect(staleEpochConv.httpStatus).toBe(409);

    const staleModelRev = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-stale-modelrev',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-stale-modelrev',
        modelRevision: 'modelrev-99',
        firstMessage: { text: 'Stale modelRevision', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(staleModelRev.ok).toBe(false);
    if (!staleModelRev.ok) expect(staleModelRev.httpStatus).toBe(409);

    // 4. Unavailable BYOS connection -> 0 prepareRun, falls through to reserveBudget 422 connection_unavailable.
    runtime.modelStore.setConnectionStatus(TENANT_MAIN, 'conn-byos-agy', 'unavailable', 'maintenance');
    const unavailRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-unavail-byos',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-unavail',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Unavailable connection', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(unavailRes.ok).toBe(false);
    if (!unavailRes.ok) {
      expect(unavailRes.httpStatus).toBe(422);
      expect(unavailRes.error.details?.reason).toBe('connection_unavailable');
    }

    // Strict assertion: ZERO prepareRun calls across all unauthorized/invalid/unavailable requests!
    expect(live.prepareCalls.length).toBe(prepBaseline);

    // 5. Runtime WITHOUT liveExecutor on available conn-byos-agy -> Fail-Closed 422 live_byos_executor_disabled (0 fallback).
    const disabledRuntime = createWb30Runtime();
    seedLiveAndStubBots(disabledRuntime, owner);
    const disabledRes = await disabledRuntime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-disabled-live-byos',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-disabled-live',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Must fail closed when liveExecutor omitted', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(disabledRes.ok).toBe(false);
    if (!disabledRes.ok) {
      expect(disabledRes.httpStatus).toBe(422);
      expect(disabledRes.error.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(disabledRes.error.details?.reason).toBe('live_byos_executor_disabled');
    }
    const disabledOp = await disabledRuntime.lookupOperation(owner, 'op-disabled-live-byos');
    expect(disabledOp.ok && disabledOp.data.state === 'unknown').toBe(true);
    expect(disabledRuntime.thread.getRunCount(TENANT_MAIN)).toBe(0);
    expect(disabledRuntime.host.executor.realModelCalls).toBe(0);
  });

  it('handles R2-N-05 post-tx stopRun & budget release across restart, failLiveRun + late callback idempotency, and R2-N-04 request AbortSignal passthrough', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b2-stop-fail-'));
    tempDirs.push(dataDir);
    const stateFile = path.join(dataDir, 'wb30-state.json');

    const live = new ControlledLiveExecutorHarness();
    const runtime = createWb30Runtime({ stateFile, liveExecutor: live });
    const owner = makeActor();
    seedLiveAndStubBots(runtime, owner);

    // 1. R2-N-04: verify dispatch({ signal }) propagates exact AbortSignal into prepareRun.requestSignal.
    const abortCtrl = new AbortController();
    const conv1 = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      signal: abortCtrl.signal,
      body: {
        operationId: 'op-stop-target',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-stop-target',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Run to be stopped', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(conv1.ok).toBe(true);
    if (!conv1.ok) throw new Error(JSON.stringify(conv1));
    const run1 = conv1.data as CreateConversationResult;
    expect(live.prepareCalls[0]?.requestSignal).toBe(abortCtrl.signal);
    abortCtrl.abort('client_disconnected');
    expect(live.prepareCalls[0]?.requestSignal?.aborted).toBe(true);

    // 2. R2-N-05: stopRun updates state='stopping' in tx, then calls liveExecutor.requestStop post-tx;
    //    async onStopped 20ms later persists 'stopped' + stopReceiptId + releaseBudget + flushSnapshot().
    live.onStop = async (runId, _reason, callbacks) => {
      setTimeout(() => {
        void callbacks.onStopped({
          runId,
          stopReceiptId: 'stop_rcpt_live_001',
          endedAt: runtime.host.clock.nowIso(),
        });
      }, 20);
      return wb30Ok({ state: 'stopping' as const });
    };

    const stopRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${run1.runId}/stop`,
      actor: owner,
      body: {
        operationId: 'op-stop-run-1',
        space: PROJECT_A,
        expectedRevision: 'run-rev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        reason: 'user_cancelled',
      },
    });
    expect(stopRes.ok).toBe(true);
    if (stopRes.ok) {
      expect(stopRes.httpStatus).toBe(202);
      const dto = stopRes.data as StopRunResult;
      expect(dto.state).toBe('stopping');
      expect(dto.alreadyTerminal).toBe(false);
    }
    expect(live.stopCalls).toHaveLength(1);

    await waitUntil(async () => {
      const r = await runtime.thread.getRun(owner, run1.runId);
      return r.ok && r.data.state === 'stopped';
    });

    // Duplicate late onComplete after stopped MUST be ignored idempotently!
    await live.launchedRuns.get(run1.runId)!.callbacks.onComplete({
      runId: run1.runId,
      finalText: 'LATE_REPLY_MUST_BE_IGNORED',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
    });

    // 3. failLiveRun persists 'failed' + releases budget + ignores duplicate late callbacks.
    const conv2 = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-fail-target',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-fail-target',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Run that will fail', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(conv2.ok).toBe(true);
    if (!conv2.ok) throw new Error(JSON.stringify(conv2));
    const run2 = conv2.data as CreateConversationResult;

    await live.launchedRuns.get(run2.runId)!.callbacks.onFail({
      runId: run2.runId,
      failureReason: 'upstream_stream_eof',
    });
    // Late duplicate callbacks after failed MUST be ignored.
    await live.launchedRuns.get(run2.runId)!.callbacks.onComplete({
      runId: run2.runId,
      finalText: 'SHOULD_NOT_WRITE_AFTER_FAIL',
      usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
    });

    // stopRun when liveExecutor.requestStop throws MUST safely converge to stop_failed & release budget without rejecting.
    const conv3 = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-stop-throw-target',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-stop-throw',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Stop throws test', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(conv3.ok).toBe(true);
    if (!conv3.ok) throw new Error(JSON.stringify(conv3));
    const run3 = conv3.data as CreateConversationResult;
    live.onStop = async () => {
      throw new Error('kill_pgid_eperm');
    };
    const stopThrowRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${run3.runId}/stop`,
      actor: owner,
      body: {
        operationId: 'op-stop-run-3-throw',
        space: PROJECT_A,
        expectedRevision: 'run-rev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        reason: 'force_stop',
      },
    });
    expect(stopThrowRes.ok).toBe(true);
    const run3After = await runtime.thread.getRun(owner, run3.runId);
    expect(run3After.ok).toBe(true);
    if (run3After.ok) {
      expect(run3After.data.state).toBe('stop_failed');
      // PR58-C-12: Unknown raw exception text ('kill_pgid_eperm') is mapped to whitelisted code.
      expect(run3After.data.failureReason).toBe('live_stop_failed');
      expect(run3After.data.usage).toEqual({
        state: 'unavailable',
        reason: 'live_stop_failed',
      });
    }
    expect(runtime.serializeSnapshot()).not.toContain('kill_pgid_eperm');
    const resv3After = await runtime.modelStore.getBudgetReservationByRequest(TENANT_MAIN, run3.requestId);
    expect(resv3After?.state).toBe('released');

    // 4. Cold-restart from disk and verify BOTH stopped & failed states + released reservations persisted!
    const restarted = createWb30Runtime({ stateFile });
    const r1After = await restarted.thread.getRun(owner, run1.runId);
    expect(r1After.ok).toBe(true);
    if (r1After.ok) {
      expect(r1After.data.state).toBe('stopped');
      expect(r1After.data.stopReceiptId).toBe('stop_rcpt_live_001');
    }
    const resv1After = await restarted.modelStore.getBudgetReservationByRequest(TENANT_MAIN, run1.requestId);
    expect(resv1After?.state).toBe('released');

    const c1After = await restarted.thread.getConversation(owner, run1.conversationId);
    expect(c1After.ok && c1After.data.messages.length === 1).toBe(true);

    const r2After = await restarted.thread.getRun(owner, run2.runId);
    expect(r2After.ok).toBe(true);
    if (r2After.ok) {
      expect(r2After.data.state).toBe('failed');
      expect(r2After.data.failureReason).toBe('upstream_stream_eof');
    }
    const resv2After = await restarted.modelStore.getBudgetReservationByRequest(TENANT_MAIN, run2.requestId);
    expect(resv2After?.state).toBe('released');

    const c2After = await restarted.thread.getConversation(owner, run2.conversationId);
    expect(c2After.ok && c2After.data.messages.length === 1).toBe(true);

    // stopRun on a live run when liveExecutor is NOT wired MUST fail closed 422.
    const stopNoExec = await restarted.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${run1.runId}/stop`,
      actor: owner,
      body: {
        operationId: 'op-stop-without-live-exec',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        reason: 'retry_after_restart_disabled',
      },
    });
    expect(stopNoExec.ok).toBe(false);
    if (!stopNoExec.ok) {
      expect(stopNoExec.httpStatus).toBe(422);
      expect(stopNoExec.error.details?.reason).toBe('live_byos_executor_disabled');
    }
  });

  it('R2-N-03: converges stranded running/stopping live runs on cold restart, AND unrelated tx rollback (restoreSnapshot) NEVER kills active live runs', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b2-r2n03-'));
    tempDirs.push(dataDir);
    const stateFile = path.join(dataDir, 'wb30-state.json');

    const live = new ControlledLiveExecutorHarness();
    const runtime = createWb30Runtime({ stateFile, liveExecutor: live });
    const owner = makeActor();
    seedLiveAndStubBots(runtime, owner);

    // Start Run A (stays running), Run B (enters stopping without finishing), and Run C (active during tx rollback).
    const startConv = async (opId: string, text: string) => {
      const res = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: opId,
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: owner.policyEpoch,
          botId: 'bot-live',
          draftId: `draft-${opId}`,
          modelRevision: 'modelrev-1',
          firstMessage: { text, attachmentIds: [], quoteRefs: [] },
        },
      });
      if (!res.ok) throw new Error(JSON.stringify(res));
      return res.data as CreateConversationResult;
    };

    const runA = await startConv('op-stranded-running', 'Stranded running before crash');
    const runB = await startConv('op-stranded-stopping', 'Stranded stopping before crash');
    const runC = await startConv('op-survive-rollback', 'Active during unrelated rollback');

    // Put Run B in 'stopping' without firing onStopped.
    const stopB = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${runB.runId}/stop`,
      actor: owner,
      body: {
        operationId: 'op-stop-b-stranded',
        space: PROJECT_A,
        expectedRevision: 'run-rev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        reason: 'stopping_when_power_lost',
      },
    });
    expect(stopB.ok).toBe(true);

    // CRITICAL NEGATIVE CONTROL (R2-N-03):
    // Trigger an unrelated transaction rollback via host.transactionRunner -> invokes slice.restoreSnapshot()!
    await expect(
      runtime.host.transactionRunner.runInTransaction(async () => {
        // Mutate another slice and throw so transactionRunner calls restoreSnapshot on EVERY slice including wb30-thread!
        const dirBot = await runtime.directoryStore.getBot(TENANT_MAIN, 'bot-live');
        await runtime.directoryStore.saveBot(Object.freeze({ ...dirBot!, name: 'Rolled Back Name' }));
        throw new Error('simulated_unrelated_slice_failure');
      }),
    ).rejects.toThrow('simulated_unrelated_slice_failure');

    // Active live Run C MUST STILL be 'running' after restoreSnapshot rollback!
    const runCAfterRollback = await runtime.thread.getRun(owner, runC.runId);
    expect(runCAfterRollback.ok).toBe(true);
    if (runCAfterRollback.ok) {
      expect(runCAfterRollback.data.state).toBe('running');
      expect(runCAfterRollback.data.failureReason).toBeNull();
    }

    // Complete Run C normally and verify it persists as completed.
    await live.launchedRuns.get(runC.runId)!.callbacks.onComplete({
      runId: runC.runId,
      finalText: 'RUN_C_SURVIVED_ROLLBACK_OK',
      reportedModelId: 'gemini-4-neon',
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100, cachedInputTokens: 10 },
    });

    // Simulate power loss while Run A is 'running' and Run B is 'stopping' (already flushed to stateFile).
    runtime.flushSnapshot();
    const coldRestart1 = createWb30Runtime({ stateFile });

    const runAAfterRestart = await coldRestart1.dispatch({
      method: 'GET',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${runA.runId}`,
      actor: owner,
    });
    expect(runAAfterRestart.ok).toBe(true);
    if (runAAfterRestart.ok) {
      const dto = runAAfterRestart.data as Wb30ThreadRunResult;
      expect(dto.state).toBe('failed');
      expect(dto.failureReason).toBe('runtime_restarted_before_completion');
      expect(dto.usage).toEqual({ state: 'unavailable', reason: 'runtime_restarted_before_completion' });
      expect(dto.endedAt).not.toBeNull();
    }
    expect((await coldRestart1.modelStore.getBudgetReservationByRequest(TENANT_MAIN, runA.requestId))?.state).toBe('released');
    const snapAAfter = await coldRestart1.modelStore.getRunSnapshot(TENANT_MAIN, runA.runId);
    expect(snapAAfter?.runState).toBe('failed');
    expect(snapAAfter?.finalizedAt).not.toBeNull();

    const runBAfterRestart = await coldRestart1.dispatch({
      method: 'GET',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${runB.runId}`,
      actor: owner,
    });
    expect(runBAfterRestart.ok).toBe(true);
    if (runBAfterRestart.ok) {
      const dto = runBAfterRestart.data as Wb30ThreadRunResult;
      expect(dto.state).toBe('failed');
      expect(dto.failureReason).toBe('runtime_restarted_before_completion');
      expect(dto.usage).toEqual({ state: 'unavailable', reason: 'runtime_restarted_before_completion' });
      expect(dto.endedAt).not.toBeNull();
    }
    expect((await coldRestart1.modelStore.getBudgetReservationByRequest(TENANT_MAIN, runB.requestId))?.state).toBe('released');
    const snapBAfter = await coldRestart1.modelStore.getRunSnapshot(TENANT_MAIN, runB.runId);
    expect(snapBAfter?.runState).toBe('failed');
    expect(snapBAfter?.finalizedAt).not.toBeNull();

    const runCAfterRestart = await coldRestart1.thread.getRun(owner, runC.runId);
    expect(runCAfterRestart.ok).toBe(true);
    if (runCAfterRestart.ok) {
      expect(runCAfterRestart.data.state).toBe('completed');
    }

    // Verify disk snapshot was flushed cleanly after cold-start convergence (0 stranded running/stopping on disk).
    const persistedRaw = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
      slices?: { 'wb30-thread'?: { runs?: Array<{ runId: string; state: string; failureReason: string | null }> } };
    };
    const diskRuns = new Map((persistedRaw.slices?.['wb30-thread']?.runs ?? []).map((r) => [r.runId, r]));
    expect(diskRuns.get(runA.runId)?.state).toBe('failed');
    expect(diskRuns.get(runA.runId)?.failureReason).toBe('runtime_restarted_before_completion');
    expect(diskRuns.get(runB.runId)?.state).toBe('failed');
    expect(diskRuns.get(runC.runId)?.state).toBe('completed');
  });

  it('preserves conn-offline-stub coexistence (realModelCalls === 0, 0 live prepareRun) and strict 47-route lock', async () => {
    const live = new ControlledLiveExecutorHarness();
    const runtime = createWb30Runtime({ liveExecutor: live });
    const owner = makeActor();
    seedLiveAndStubBots(runtime, owner);

    // 1. Live bot uses liveExecutor.
    const liveConv = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-coexist-live',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-coexist-live',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Live channel request', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(liveConv.ok).toBe(true);
    if (liveConv.ok) {
      expect((liveConv.data as CreateConversationResult).actualExecutionChannel).toBe('byos_internal_self_use');
    }
    expect(live.prepareCalls).toHaveLength(1);

    // 2. Offline-stub sibling bot uses InMemoryOfflineExecutor without touching liveExecutor.
    const stubConv = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-coexist-stub',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-stub',
        draftId: 'draft-coexist-stub',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Offline stub channel request', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(stubConv.ok).toBe(true);
    if (stubConv.ok) {
      const dto = stubConv.data as CreateConversationResult;
      expect(dto.actualExecutionChannel).toBe('offline-stub');
      expect(dto.actualModelVersion).toBe('offline-stub-v1');
      expect(dto.executionModeBanner).toBeUndefined();
    }
    expect(live.prepareCalls).toHaveLength(1);
    expect(runtime.host.executor.realModelCalls).toBe(0);
    expect(runtime.listRoutes()).toHaveLength(47);
  });

  it('PR58-C-01 & PR58-C-02: never publishes uncommitted pending ops or half-terminal snapshots, and atomically rolls back on ENOSPC so same-op retry launches cleanly once', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b2-c01-c02-'));
    tempDirs.push(dataDir);
    const stateFile = path.join(dataDir, 'wb30-state.json');

    const capturedSnapshots: string[] = [];
    let injectEnospcOnce = false;
    const realRenameSync = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (String(newPath) === stateFile) {
        if (injectEnospcOnce) {
          injectEnospcOnce = false;
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        capturedSnapshots.push(fs.readFileSync(oldPath, 'utf8'));
      }
      return realRenameSync(oldPath, newPath);
    });

    // 1. PR58-C-01 Repro A: Request A hangs in beforeBudgetReserveCommit while Request B hits
    //    pre-tx 429 rejection; A then throws & rolls back -> disk MUST have 0 pending ops so
    //    cold restart + same-op retry A succeeds 201 (NEVER 409 OPERATION_PENDING).
    let enteredReserveA!: () => void;
    const enteredReserveAPromise = new Promise<void>((r) => {
      enteredReserveA = r;
    });
    let failReserveA!: (err: Error) => void;
    let holdFirstReserve = true;

    const liveA = new ControlledLiveExecutorHarness();
    const runtimeA = createWb30Runtime({
      stateFile,
      liveExecutor: liveA,
      estimateRunCostCents: () => 7,
      beforeBudgetReserveCommit: async () => {
        if (!holdFirstReserve) return;
        holdFirstReserve = false;
        enteredReserveA();
        await new Promise<void>((_res, rej) => {
          failReserveA = rej;
        });
      },
    });
    const owner = makeActor();
    seedLiveAndStubBots(runtimeA, owner);
    runtimeA.flushSnapshot();
    const snapsBeforeA = capturedSnapshots.length;

    const reqABody = {
      operationId: 'op-c01-pending-a',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-live',
      draftId: 'draft-c01-a',
      modelRevision: 'modelrev-1',
      firstMessage: { text: 'Pending A', attachmentIds: [], quoteRefs: [] },
    };
    const reqAPromise = runtimeA.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: reqABody,
    });
    await enteredReserveAPromise;

    // Concurrent B gets pre-tx 429 while A holds txQueue with pending operation in memory.
    liveA.onPrepare = async () =>
      wb30Err('CAPABILITY_UNSUPPORTED', 'Quota full', {
        details: { upstreamHttpStatus: 429, upstreamCode: 'ERR_QUOTA_BLOCKED' },
      });
    const reqBRes = await runtimeA.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-c01-reject-b',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-c01-b',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Pre-tx rejected B', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(reqBRes.ok).toBe(false);
    // B's pre-tx rejection MUST NOT publish A's uncommitted pending state!
    expect(capturedSnapshots.length).toBe(snapsBeforeA);

    failReserveA(new Error('simulated_reserve_abort'));
    await expect(reqAPromise).rejects.toThrow('simulated_reserve_abort');
    expect(capturedSnapshots.length).toBe(snapsBeforeA);

    // Cold-restart from stateFile and retry A with the EXACT same operationId -> MUST commit 201!
    const liveRestartA = new ControlledLiveExecutorHarness();
    const restartedA = createWb30Runtime({
      stateFile,
      liveExecutor: liveRestartA,
      estimateRunCostCents: () => 7,
    });
    const retryARes = await restartedA.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: reqABody,
    });
    expect(retryARes.ok).toBe(true);
    if (retryARes.ok) {
      expect(retryARes.httpStatus).toBe(201);
      expect(retryARes.replayed).toBe(false);
    }

    // 2. PR58-C-01 Repro B: 0ms instant onComplete, onFail & onStopped publish ZERO
    //    intermediate half-terminal snapshots (every single snapshot read back via fresh runtime).
    const instantDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b2-c01-instant-'));
    tempDirs.push(instantDir);
    const instantFile = path.join(instantDir, 'wb30-state.json');
    const instantSnaps: string[] = [];
    vi.restoreAllMocks();
    vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (String(newPath) === instantFile) {
        if (injectEnospcOnce) {
          injectEnospcOnce = false;
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        instantSnaps.push(fs.readFileSync(oldPath, 'utf8'));
      }
      return realRenameSync(oldPath, newPath);
    });

    const liveInst = new ControlledLiveExecutorHarness();
    const runtimeInst = createWb30Runtime({
      stateFile: instantFile,
      liveExecutor: liveInst,
      estimateRunCostCents: () => 7,
    });
    seedLiveAndStubBots(runtimeInst, owner);
    const win = relativeUsageWindow();

    // 2a. 0ms instant onComplete
    let cbPromise: Promise<void> | null = null;
    liveInst.onLaunch = (_p, meta) => {
      cbPromise = meta.callbacks.onComplete({
        runId: meta.runId,
        finalText: 'INSTANT_ATOMIC_REPLY',
        reportedModelId: 'gemini-4-neon-atomic',
        usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14, cachedInputTokens: 4 },
        receiptId: 'rcpt-instant-ok',
      });
    };
    const startSnapIdx1 = instantSnaps.length;
    const cOk = await runtimeInst.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-c01-instant-ok',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-c01-instant-ok',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Instant complete', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(cOk.ok).toBe(true);
    await cbPromise!;
    const okData = (cOk as { ok: true; data: CreateConversationResult }).data;
    const okSnaps = instantSnaps.slice(startSnapIdx1);
    expect(okSnaps.length).toBeGreaterThanOrEqual(2);
    for (let idx = 0; idx < okSnaps.length; idx += 1) {
      const raw = okSnaps[idx]!;
      const probeFile = path.join(instantDir, `probe-ok-${idx}.json`);
      fs.writeFileSync(probeFile, raw, 'utf8');
      const probe = createWb30Runtime({ stateFile: probeFile });
      const runSnap = await probe.modelStore.getRunSnapshot(TENANT_MAIN, okData.runId);
      const parsed = JSON.parse(raw) as {
        slices?: { 'wb30-thread'?: { runs?: Array<{ runId: string; state: string }> } };
      };
      const rawRun = parsed.slices?.['wb30-thread']?.runs?.find((r) => r.runId === okData.runId);
      if (rawRun?.state === 'completed') {
        expect(runSnap?.runState).toBe('completed');
        expect(runSnap?.finalizedAt).not.toBeNull();
        const conv = await probe.thread.getConversation(owner, okData.conversationId);
        expect(conv.ok && conv.data.messages.length === 2).toBe(true);
        const usageRes = await probe.model.getBotUsage(owner, {
          botId: 'bot-live', space: PROJECT_A, from: win.from, to: win.to,
        });
        expect(usageRes.ok).toBe(true);
        if (usageRes.ok) {
          const entry = usageRes.data.entries.find((e) => e.requestId === okData.requestId);
          expect(entry?.inputTokens).toBe(11);
          expect(entry?.cachedInputTokens).toBe(4);
        }
      }
    }

    // 2b. 0ms instant onFail & 0ms instant onStopped
    for (const mode of ['fail', 'stopped'] as const) {
      cbPromise = null;
      liveInst.onLaunch = (_p, meta) => {
        cbPromise =
          mode === 'fail'
            ? meta.callbacks.onFail({ runId: meta.runId, failureReason: 'upstream_stream_eof' })
            : meta.callbacks.onStopped({
                runId: meta.runId,
                stopReceiptId: 'stop_rcpt_instant',
                endedAt: runtimeInst.host.clock.nowIso(),
              });
      };
      const snapIdx = instantSnaps.length;
      const cRes = await runtimeInst.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: `op-c01-instant-${mode}`,
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: owner.policyEpoch,
          botId: 'bot-live',
          draftId: `draft-c01-instant-${mode}`,
          modelRevision: 'modelrev-1',
          firstMessage: { text: `Instant ${mode}`, attachmentIds: [], quoteRefs: [] },
        },
      });
      expect(cRes.ok).toBe(true);
      await cbPromise!;
      const cData = (cRes as { ok: true; data: CreateConversationResult }).data;
      for (const raw of instantSnaps.slice(snapIdx)) {
        const parsed = JSON.parse(raw) as {
          slices?: {
            'wb30-thread'?: { runs?: Array<{ runId: string; state: string; usage: { state: string } }> };
            'wb30-model'?: {
              budgetReservations?: Array<{ requestId: string; state: string }>;
              runSnapshots?: Array<{ runId: string; runState: string; finalizedAt: string | null }>;
            };
          };
        };
        const rawRun = parsed.slices?.['wb30-thread']?.runs?.find((r) => r.runId === cData.runId);
        if (rawRun?.state === 'failed' || rawRun?.state === 'stopped') {
          expect(rawRun.usage.state).toBe('unavailable');
          const rawResv = parsed.slices?.['wb30-model']?.budgetReservations?.find(
            (r) => r.requestId === cData.requestId,
          );
          const rawModelSnap = parsed.slices?.['wb30-model']?.runSnapshots?.find(
            (s) => s.runId === cData.runId,
          );
          expect(rawResv?.state).toBe('released');
          expect(rawModelSnap?.runState).toBe(mode === 'fail' ? 'failed' : 'stopped');
          expect(rawModelSnap?.finalizedAt).not.toBeNull();
        }
      }
    }

    // 3. PR58-C-02: First renameSync throws ENOSPC -> tx rolls back atomically, prepared
    //    released once, 0 launch, 0 committed op; retry after disk recovers succeeds 201 & launches ONCE!
    liveInst.onLaunch = undefined;
    const relBeforeEnospc = liveInst.releasedPrepared.length;
    const launchBeforeEnospc = liveInst.launchOrder.length;
    const enospcBody = {
      operationId: 'op-c02-enospc-retry',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-live',
      draftId: 'draft-c02-enospc',
      modelRevision: 'modelrev-1',
      firstMessage: { text: 'Disk full on first flush', attachmentIds: [], quoteRefs: [] },
    };
    injectEnospcOnce = true;
    await expect(
      runtimeInst.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: enospcBody,
      }),
    ).rejects.toThrow('ENOSPC');
    expect(liveInst.releasedPrepared.length).toBe(relBeforeEnospc + 1);
    expect(liveInst.launchOrder.length).toBe(launchBeforeEnospc);
    const opAfterEnospc = await runtimeInst.lookupOperation(owner, 'op-c02-enospc-retry');
    expect(opAfterEnospc.ok && opAfterEnospc.data.state === 'unknown').toBe(true);

    const retryAfterEnospc = await runtimeInst.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: enospcBody,
    });
    expect(retryAfterEnospc.ok).toBe(true);
    if (retryAfterEnospc.ok) {
      expect(retryAfterEnospc.httpStatus).toBe(201);
      expect(retryAfterEnospc.replayed).toBe(false);
    }
    expect(liveInst.launchOrder.length).toBe(launchBeforeEnospc + 1);
  });

  it('PR58-C-03, PR58-C-04 & PR58-C-13: blocks stale actor.policyEpoch/missing refs/missing contextRevision/revoked/malformed in Stage 1 (0 prepareRun), enforces space & live status across Stage 1/3, and treats degraded consistently as 422', async () => {
    const live = new ControlledLiveExecutorHarness();
    let onReserveHook: (() => Promise<void> | void) | null = null;
    const runtime = createWb30Runtime({
      liveExecutor: live,
      beforeBudgetReserveCommit: async () => {
        if (onReserveHook) await onReserveHook();
      },
    });
    const owner = makeActor();
    seedLiveAndStubBots(runtime, owner);

    // Seed one valid project conversation for createTurn checks.
    const baseConv = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-c03-base-conv',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-c03-base',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Base conversation', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(baseConv.ok).toBe(true);
    const baseCid = (baseConv as { ok: true; data: CreateConversationResult }).data.conversationId;

    // 1. PR58-C-03: actor.policyEpoch=2 & grant.policyEpoch=2 while bot & cmd are policyEpoch=1 -> 0 prepareRun.
    const ownerEpoch2 = makeActor({ policyEpoch: 2 });
    runtime.host.grantActor(ownerEpoch2, { allowedProjectIds: ['proj-live-a'] });
    const prepBaseline = live.prepareCalls.length;

    const staleActorEpochConv = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: ownerEpoch2,
      body: {
        operationId: 'op-c03-actor-epoch-conv',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        draftId: 'draft-c03-actor-epoch',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Stale actor epoch conv', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(staleActorEpochConv.ok).toBe(false);
    if (!staleActorEpochConv.ok) expect(staleActorEpochConv.httpStatus).toBe(409);

    const staleActorEpochTurn = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations/${baseCid}/turns`,
      actor: ownerEpoch2,
      body: {
        operationId: 'op-c03-actor-epoch-turn',
        space: PROJECT_A,
        expectedRevision: 'rev-1',
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        modelRevision: 'modelrev-1',
        message: { text: 'Stale actor epoch turn', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(staleActorEpochTurn.ok).toBe(false);
    if (!staleActorEpochTurn.ok) expect(staleActorEpochTurn.httpStatus).toBe(409);

    // Restore owner grant to policyEpoch=1 for subsequent missing contextRevision / quoteRefs / revoked / malformed checks.
    runtime.host.grantActor(owner, { allowedProjectIds: ['proj-live-a'] });

    const missingCtxConv = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-c03-missing-ctx-conv',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        draftId: 'draft-c03-missing-ctx',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Missing ctx', attachmentIds: [], quoteRefs: [], contextRevision: 'ctx-404' },
      },
    });
    expect(missingCtxConv.ok).toBe(false);
    if (!missingCtxConv.ok) expect(missingCtxConv.httpStatus).toBe(404);

    const missingCtxTurn = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations/${baseCid}/turns`,
      actor: owner,
      body: {
        operationId: 'op-c03-missing-ctx-turn',
        space: PROJECT_A,
        expectedRevision: 'rev-1',
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        modelRevision: 'modelrev-1',
        message: { text: 'Missing ctx turn', attachmentIds: [], quoteRefs: [], contextRevision: 'ctx-404' },
      },
    });
    expect(missingCtxTurn.ok).toBe(false);
    if (!missingCtxTurn.ok) expect(missingCtxTurn.httpStatus).toBe(404);

    const missingQuoteTurn = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations/${baseCid}/turns`,
      actor: owner,
      body: {
        operationId: 'op-c03-missing-quote-turn',
        space: PROJECT_A,
        expectedRevision: 'rev-1',
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        modelRevision: 'modelrev-1',
        message: {
          text: 'Missing quote turn',
          attachmentIds: [],
          quoteRefs: [
            {
              ref: { space: { ...PROJECT_A }, botId: 'bot-live', conversationId: 'conv_missing', messageId: 'msg_missing', revision: 'rev-1' },
              excerpt: 'missing',
            },
          ],
        },
      },
    });
    expect(missingQuoteTurn.ok).toBe(false);
    if (!missingQuoteTurn.ok) expect(missingQuoteTurn.httpStatus).toBe(404);

    const malformed = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: { operationId: 'bad id with spaces', botId: '' },
    });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.httpStatus).toBe(400);

    const revokedActor = makeActor({ actorId: 'actor-revoked-c03' });
    runtime.host.grantActor(revokedActor, { allowedProjectIds: ['proj-live-a'] });
    runtime.host.revokeActor(TENANT_MAIN, revokedActor.actorId, 'revoked_before_start');
    const revokedStart = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: revokedActor,
      body: {
        operationId: 'op-c03-revoked-start',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        draftId: 'draft-c03-revoked',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Revoked start', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(revokedStart.ok).toBe(false);
    if (!revokedStart.ok) expect(revokedStart.error.code).toBe('ACTOR_REVOKED');

    expect(live.prepareCalls.length).toBe(prepBaseline);

    // 2. PR58-C-04 Repro A: conn-byos-grok restricted strictly to PROJECT_A -> switching bot-live
    //    in PROJECT_A succeeds, then starting bot-live in PERSONAL_SPACE MUST reject 403 with 0 prepareRun.
    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-byos-grok',
      label: 'BYOS Grok Project-A Only',
      status: 'available',
      executionChannel: 'byos_internal_self_use',
      supportedModelIds: ['grok-4.7'],
      allowedBillingOwners: ['owner-live'],
      supportedCurrencies: ['CNY', 'USD'],
      allowedSpaces: [PROJECT_A],
    });
    const patchToGrok = await runtime.dispatch({
      method: 'PATCH',
      pathname: `${WB30_ROUTE_PREFIX}/bots/bot-live/model`,
      actor: owner,
      body: {
        operationId: 'op-c04-patch-grok',
        space: PROJECT_A,
        expectedRevision: 'modelrev-1',
        expectedPolicyEpoch: 1,
        expectedModelRevision: 'modelrev-1',
        defaultModelId: 'grok-4.7',
        connectionId: 'conn-byos-grok',
        budgetCents: 20,
        currency: 'CNY',
        billingOwner: 'owner-live',
        unavailablePolicyId: 'ask',
      },
    });
    expect(patchToGrok.ok).toBe(true);

    const personalForbidden = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-c04-personal-grok-blocked',
        space: PERSONAL_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        draftId: 'draft-c04-personal',
        modelRevision: 'modelrev-2',
        firstMessage: { text: 'Grok in personal space must fail', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(personalForbidden.ok).toBe(false);
    if (!personalForbidden.ok) {
      expect(personalForbidden.httpStatus).toBe(403);
      expect(personalForbidden.error.details?.reason).toBe('connection_space_forbidden');
    }
    expect(live.prepareCalls.length).toBe(prepBaseline);

    // 3. PR58-C-04 Repro B1: Narrow allowedSpaces DURING onPrepare (same ID/rev/status) ->
    //    Stage 3 blocks 403 connection_space_forbidden, calls releaseUnused once, 0 launch.
    const relBeforeNarrow = live.releasedPrepared.length;
    const launchBeforeNarrow = live.launchOrder.length;
    live.onPrepare = async () => {
      runtime.modelStore.seedConnection({
        tenantId: TENANT_MAIN,
        connectionId: 'conn-byos-grok',
        label: 'BYOS Grok Narrowed',
        status: 'available',
        executionChannel: 'byos_internal_self_use',
        supportedModelIds: ['grok-4.7'],
        allowedBillingOwners: ['owner-live'],
        supportedCurrencies: ['CNY', 'USD'],
        allowedSpaces: [PERSONAL_SPACE],
      });
      return null;
    };
    const narrowRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-c04-narrow-mid-prep',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        draftId: 'draft-c04-narrow',
        modelRevision: 'modelrev-2',
        firstMessage: { text: 'Narrowed mid prepare', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(narrowRes.ok).toBe(false);
    if (!narrowRes.ok) {
      expect(narrowRes.httpStatus).toBe(403);
      expect(narrowRes.error.details?.reason).toBe('connection_space_forbidden');
    }
    expect(live.releasedPrepared.length).toBe(relBeforeNarrow + 1);
    expect(live.launchOrder.length).toBe(launchBeforeNarrow);

    // 4. PR58-C-04 Repro B2: Connection becomes unavailable DURING beforeBudgetReserveCommit ->
    //    Stage 3 re-check blocks 422 connection_unavailable, calls releaseUnused once, 0 launch.
    live.onPrepare = undefined;
    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-byos-grok',
      label: 'BYOS Grok Project-A Restored',
      status: 'available',
      executionChannel: 'byos_internal_self_use',
      supportedModelIds: ['grok-4.7'],
      allowedBillingOwners: ['owner-live'],
      supportedCurrencies: ['CNY', 'USD'],
      allowedSpaces: [PROJECT_A],
    });
    const relBeforeUnavail = live.releasedPrepared.length;
    onReserveHook = () => {
      runtime.modelStore.setConnectionStatus(TENANT_MAIN, 'conn-byos-grok', 'unavailable', 'mid_reserve_outage');
    };
    const midReserveUnavail = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-c04-unavail-mid-reserve',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        draftId: 'draft-c04-mid-reserve',
        modelRevision: 'modelrev-2',
        firstMessage: { text: 'Unavailable mid reserve', attachmentIds: [], quoteRefs: [] },
      },
    });
    onReserveHook = null;
    expect(midReserveUnavail.ok).toBe(false);
    if (!midReserveUnavail.ok) {
      expect(midReserveUnavail.httpStatus).toBe(422);
      expect(midReserveUnavail.error.details?.reason).toBe('connection_unavailable');
    }
    expect(live.releasedPrepared.length).toBe(relBeforeUnavail + 1);
    expect(live.launchOrder.length).toBe(launchBeforeNarrow);

    // 5. PR58-C-13: Degraded live BYOS connection -> consistent 422 connection_unavailable (NEVER 409) & 0 prepareRun.
    runtime.modelStore.setConnectionStatus(TENANT_MAIN, 'conn-byos-grok', 'degraded', 'upstream_degraded');
    const prepBeforeDegraded = live.prepareCalls.length;
    const degradedRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-c13-degraded-consistent',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        draftId: 'draft-c13-degraded',
        modelRevision: 'modelrev-2',
        firstMessage: { text: 'Degraded connection check', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(degradedRes.ok).toBe(false);
    if (!degradedRes.ok) {
      expect(degradedRes.httpStatus).toBe(422);
      expect(degradedRes.error.details?.reason).toBe('connection_unavailable');
    }
    expect(live.prepareCalls.length).toBe(prepBeforeDegraded);
  });

  it('PR58-C-05 & PR58-C-06: recovers cleanly when first same-op request rolls back (0 poisoned 409) and rolls back Stage 3 recordInitialUsage/binding-conflict revocation with 0 orphan reservations', async () => {
    const live = new ControlledLiveExecutorHarness();
    let reserveBehavior: ((info: { requestId: string }) => Promise<void> | void) | null = null;
    const runtime = createWb30Runtime({
      liveExecutor: live,
      estimateRunCostCents: () => 7,
      beforeBudgetReserveCommit: async (info) => {
        if (reserveBehavior) await reserveBehavior(info);
      },
    });
    const owner = makeActor();
    seedLiveAndStubBots(runtime, owner);

    // 1. PR58-C-05 Repro B: Request A hangs in beforeBudgetReserveCommit and throws (rolls back);
    //    concurrent Request B with the SAME operationId waits on singleflight, then executes full
    //    Stage 1->2->3->4, commits 201, and launches strictly once (0 poisoned 409!).
    let enteredA!: () => void;
    const enteredAPromise = new Promise<void>((r) => {
      enteredA = r;
    });
    let abortA!: (err: Error) => void;
    let firstAttempt = true;
    reserveBehavior = async () => {
      if (!firstAttempt) return;
      firstAttempt = false;
      enteredA();
      await new Promise<void>((_res, rej) => {
        abortA = rej;
      });
    };
    const sameOpBody = {
      operationId: 'op-c05-rollback-recovery',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-live',
      draftId: 'draft-c05-recover',
      modelRevision: 'modelrev-1',
      firstMessage: { text: 'Same op rollback recovery', attachmentIds: [], quoteRefs: [] },
    };
    const reqAPromise = runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: sameOpBody,
    });
    await enteredAPromise;
    const reqBPromise = runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: sameOpBody,
    });
    abortA(new Error('first_attempt_tx_aborted'));
    await expect(reqAPromise).rejects.toThrow('first_attempt_tx_aborted');
    const reqBRes = await reqBPromise;
    expect(reqBRes.ok).toBe(true);
    if (reqBRes.ok) {
      expect(reqBRes.httpStatus).toBe(201);
      expect(reqBRes.replayed).toBe(false);
    }
    expect(live.launchOrder).toHaveLength(1);
    const replayC = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: sameOpBody,
    });
    expect(replayC.ok && replayC.replayed).toBe(true);
    expect(live.launchOrder).toHaveLength(1);

    // 2. PR58-C-06 Repro A: Actor revoked inside beforeBudgetReserveCommit -> recordInitialUsage
    //    returns 403 ACTOR_REVOKED -> whole tx rolls back atomically (NOT 201, 0 orphan 7-cent reservation).
    const activeBeforeC06 = (
      await runtime.modelStore.listBudgetReservationsByOwner(TENANT_MAIN, 'owner-live', 'CNY')
    ).filter((r) => r.state === 'reserved').length;
    const relBeforeC06A = live.releasedPrepared.length;
    reserveBehavior = () => {
      runtime.host.revokeActor(TENANT_MAIN, owner.actorId, 'revoked_between_reserve_and_usage');
    };
    const c06ARes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-c06-usage-revoked',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        draftId: 'draft-c06-a',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Revoked before recordInitialUsage', attachmentIds: [], quoteRefs: [] },
      },
    });
    reserveBehavior = null;
    expect(c06ARes.ok).toBe(false);
    if (!c06ARes.ok) {
      expect(c06ARes.httpStatus).toBe(403);
      expect(c06ARes.error.code).toBe('ACTOR_REVOKED');
    }
    expect(live.releasedPrepared.length).toBe(relBeforeC06A + 1);
    expect(live.launchOrder).toHaveLength(1);
    const activeAfterC06A = (
      await runtime.modelStore.listBudgetReservationsByOwner(TENANT_MAIN, 'owner-live', 'CNY')
    ).filter((r) => r.state === 'reserved').length;
    expect(activeAfterC06A).toBe(activeBeforeC06);

    // 3. PR58-C-06 Repro B: Connection channel switched to offline-stub during onPrepare AND
    //    actor revoked during beforeBudgetReserveCommit -> atomic rollback returns 409 with 0 orphan 7-cent reservation.
    const owner2 = makeActor({ actorId: 'actor-owner-c06b' });
    runtime.host.grantActor(owner2, { allowedProjectIds: ['proj-live-a'] });
    const relBeforeC06B = live.releasedPrepared.length;
    live.onPrepare = async () => {
      runtime.modelStore.seedConnection({
        tenantId: TENANT_MAIN,
        connectionId: 'conn-byos-agy',
        label: 'Channel flipped offline mid prepare',
        status: 'available',
        executionChannel: 'offline-stub',
        supportedModelIds: ['gemini-4-neon'],
        allowedBillingOwners: ['owner-live'],
        supportedCurrencies: ['CNY', 'USD'],
      });
      return null;
    };
    reserveBehavior = () => {
      runtime.host.revokeActor(TENANT_MAIN, owner2.actorId, 'revoked_during_channel_conflict');
    };
    const c06BRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner2,
      body: {
        operationId: 'op-c06-binding-conflict-revoked',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        draftId: 'draft-c06-b',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Channel conflict plus revocation', attachmentIds: [], quoteRefs: [] },
      },
    });
    live.onPrepare = undefined;
    reserveBehavior = null;
    expect(c06BRes.ok).toBe(false);
    if (!c06BRes.ok) {
      expect(c06BRes.httpStatus).toBe(409);
      expect(c06BRes.error.code).toBe('REVISION_CONFLICT');
    }
    expect(live.releasedPrepared.length).toBe(relBeforeC06B + 1);
    expect(live.launchOrder).toHaveLength(1);
    const activeAfterC06B = (
      await runtime.modelStore.listBudgetReservationsByOwner(TENANT_MAIN, 'owner-live', 'CNY')
    ).filter((r) => r.state === 'reserved').length;
    expect(activeAfterC06B).toBe(activeBeforeC06);
  });

  it('PR58-C-07, PR58-G-04, Bugbot #5114776330 & PR58-C-12: releases prepared on sync/async launch failure with 0 unhandledRejection and redacts raw exception text from failureReason, snapshot & audits', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const live = new ControlledLiveExecutorHarness();
      const runtime = createWb30Runtime({ liveExecutor: live, estimateRunCostCents: () => 7 });
      const owner = makeActor();
      seedLiveAndStubBots(runtime, owner);

      // 1. Sync throw from launchPreparedRun -> releaseUnused('live_launch_failed') ONCE,
      //    budget released, snapshot finalized, and raw secret marker redacted everywhere.
      live.onLaunch = () => {
        throw new Error('launch_diag_secret_marker_sync');
      };
      const rel0 = live.releasedPrepared.length;
      const syncFailConv = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: 'op-c07-sync-throw',
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: 1,
          botId: 'bot-live',
          draftId: 'draft-c07-sync',
          modelRevision: 'modelrev-1',
          firstMessage: { text: 'Sync launch throw', attachmentIds: [], quoteRefs: [] },
        },
      });
      expect(syncFailConv.ok).toBe(true);
      const syncData = (syncFailConv as { ok: true; data: CreateConversationResult }).data;
      expect(live.releasedPrepared.length).toBe(rel0 + 1);
      expect(live.releasedPrepared[rel0]?.reason).toBe('live_launch_failed');
      const syncRun = await runtime.thread.getRun(owner, syncData.runId);
      expect(syncRun.ok).toBe(true);
      if (syncRun.ok) {
        expect(syncRun.data.state).toBe('failed');
        expect(syncRun.data.failureReason).toBe('live_launch_failed');
        expect(syncRun.data.usage).toEqual({ state: 'unavailable', reason: 'live_launch_failed' });
      }
      expect((await runtime.modelStore.getBudgetReservationByRequest(TENANT_MAIN, syncData.requestId))?.state).toBe('released');
      expect((await runtime.modelStore.getRunSnapshot(TENANT_MAIN, syncData.runId))?.runState).toBe('failed');

      // 2. Async Promise rejection from launchPreparedRun -> releaseUnused ONCE, budget released, redacted.
      live.onLaunch = () => Promise.reject(new Error('launch_diag_secret_marker_async'));
      const rel1 = live.releasedPrepared.length;
      const asyncFailConv = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: 'op-c07-async-reject',
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: 1,
          botId: 'bot-live',
          draftId: 'draft-c07-async',
          modelRevision: 'modelrev-1',
          firstMessage: { text: 'Async launch reject', attachmentIds: [], quoteRefs: [] },
        },
      });
      expect(asyncFailConv.ok).toBe(true);
      const asyncData = (asyncFailConv as { ok: true; data: CreateConversationResult }).data;
      await waitUntil(async () => {
        const r = await runtime.thread.getRun(owner, asyncData.runId);
        return r.ok && r.data.state === 'failed';
      });
      expect(live.releasedPrepared.length).toBe(rel1 + 1);
      expect(live.releasedPrepared[rel1]?.reason).toBe('live_launch_failed');
      const asyncRun = await runtime.thread.getRun(owner, asyncData.runId);
      if (asyncRun.ok) {
        expect(asyncRun.data.failureReason).toBe('live_launch_failed');
        expect(asyncRun.data.usage).toEqual({ state: 'unavailable', reason: 'live_launch_failed' });
      }
      expect((await runtime.modelStore.getBudgetReservationByRequest(TENANT_MAIN, asyncData.requestId))?.state).toBe('released');

      // 3. Secondary storage throw inside failLiveRun cleanup -> STILL releases prepared once & 0 unhandledRejection!
      const origSaveResv = runtime.modelStore.saveBudgetReservation.bind(runtime.modelStore);
      let failSaveOnce = false;
      vi.spyOn(runtime.modelStore, 'saveBudgetReservation').mockImplementation(async (rec) => {
        if (failSaveOnce && rec.state === 'released') {
          failSaveOnce = false;
          throw new Error('secondary_save_budget_boom');
        }
        return origSaveResv(rec);
      });
      failSaveOnce = true;
      live.onLaunch = () => Promise.reject(new Error('launch_diag_secret_marker_secondary'));
      const rel2 = live.releasedPrepared.length;
      const secFailConv = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: 'op-c07-secondary-fail',
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: 1,
          botId: 'bot-live',
          draftId: 'draft-c07-secondary',
          modelRevision: 'modelrev-1',
          firstMessage: { text: 'Secondary cleanup throw', attachmentIds: [], quoteRefs: [] },
        },
      });
      expect(secFailConv.ok).toBe(true);
      await waitUntil(() => live.releasedPrepared.length === rel2 + 1);
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toHaveLength(0);
      vi.restoreAllMocks();

      // 4. Raw markers on onFail and requestStop MUST NEVER appear in failureReason, snapshot, or audits.
      live.onLaunch = undefined;
      const failMarkerConv = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: 'op-c12-raw-fail',
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: 1,
          botId: 'bot-live',
          draftId: 'draft-c12-fail',
          modelRevision: 'modelrev-1',
          firstMessage: { text: 'Raw fail marker', attachmentIds: [], quoteRefs: [] },
        },
      });
      const failMarkerData = (failMarkerConv as { ok: true; data: CreateConversationResult }).data;
      await live.launchedRuns.get(failMarkerData.runId)!.callbacks.onFail({
        runId: failMarkerData.runId,
        failureReason: 'raw_fail_secret_marker',
      });
      const fmRun = await runtime.thread.getRun(owner, failMarkerData.runId);
      expect(fmRun.ok && fmRun.data.failureReason === 'live_execution_failed').toBe(true);

      const stopMarkerConv = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: 'op-c12-raw-stop',
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: 1,
          botId: 'bot-live',
          draftId: 'draft-c12-stop',
          modelRevision: 'modelrev-1',
          firstMessage: { text: 'Raw stop marker', attachmentIds: [], quoteRefs: [] },
        },
      });
      const stopMarkerData = (stopMarkerConv as { ok: true; data: CreateConversationResult }).data;
      live.onStop = async () => {
        throw new Error('stop_diag_secret_marker');
      };
      await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/runs/${stopMarkerData.runId}/stop`,
        actor: owner,
        body: {
          operationId: 'op-c12-stop-call',
          space: PROJECT_A,
          expectedRevision: 'run-rev-1',
          expectedPolicyEpoch: 1,
          reason: 'user_cancelled',
        },
      });

      const snapshotJson = runtime.serializeSnapshot();
      const allAuditsJson = JSON.stringify(await runtime.host.auditStore.listByTenant(TENANT_MAIN));
      for (const secret of [
        'launch_diag_secret_marker_sync',
        'launch_diag_secret_marker_async',
        'launch_diag_secret_marker_secondary',
        'raw_fail_secret_marker',
        'stop_diag_secret_marker',
      ]) {
        expect(snapshotJson).not.toContain(secret);
        expect(allAuditsJson).not.toContain(secret);
      }
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('PR58-C-08, PR58-G-03 & Bugbot #5114776324: fails closed & system-releases budget when actor is revoked mid-run, and rolls back completeLiveRun atomically on settlement mismatch', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b2-c08-'));
    tempDirs.push(dataDir);
    const stateFile = path.join(dataDir, 'wb30-state.json');

    const live = new ControlledLiveExecutorHarness();
    const runtime = createWb30Runtime({ stateFile, liveExecutor: live, estimateRunCostCents: () => 7 });
    const owner = makeActor({ actorId: 'actor-owner-revokable' });
    const witness = makeActor({ actorId: 'actor-owner-witness' });
    seedLiveAndStubBots(runtime, owner);
    runtime.host.grantActor(witness, { allowedProjectIds: ['proj-live-a'] });

    const startLive = async (opId: string, actor = owner) => {
      const res = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor,
        body: {
          operationId: opId,
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: actor.policyEpoch,
          botId: 'bot-live',
          draftId: `draft-${opId}`,
          modelRevision: 'modelrev-1',
          firstMessage: { text: `Run ${opId}`, attachmentIds: [], quoteRefs: [] },
        },
      });
      if (!res.ok) throw new Error(JSON.stringify(res));
      return res.data as CreateConversationResult;
    };

    // Start 3 runs under owner before revoking owner mid-flight (20 cents budget -> bump limit first).
    const botModel = await runtime.modelStore.getBotModel(TENANT_MAIN, 'bot-live');
    runtime.modelStore.seedBotModel({ ...botModel!, budgetCents: 100 });

    const runRevokedComplete = await startLive('op-c08-revoked-complete');
    const runRevokedFail = await startLive('op-c08-revoked-fail');
    const runRevokedStopped = await startLive('op-c08-revoked-stopped');
    const runSettleConflict = await startLive('op-c08-settle-conflict', witness);

    // Revoke owner mid-run.
    runtime.host.revokeActor(TENANT_MAIN, owner.actorId, 'revoked_mid_flight');

    // 1. Revoked actor + onComplete -> atomic failed/actor_revoked_before_completion, 0 assistant reply,
    //    7-cent reservation released, RunModelSnapshot failed & finalized!
    await live.launchedRuns.get(runRevokedComplete.runId)!.callbacks.onComplete({
      runId: runRevokedComplete.runId,
      finalText: 'MUST_NEVER_BE_WRITTEN_FOR_REVOKED_ACTOR',
      reportedModelId: 'gemini-4-neon',
      usage: { inputTokens: 9, outputTokens: 3, totalTokens: 12 },
    });

    const rComp = await runtime.thread.getRun(witness, runRevokedComplete.runId);
    expect(rComp.ok).toBe(true);
    if (rComp.ok) {
      expect(rComp.data.state).toBe('failed');
      expect(rComp.data.failureReason).toBe('actor_revoked_before_completion');
      expect(rComp.data.usage).toEqual({
        state: 'unavailable',
        reason: 'actor_revoked_before_completion',
      });
    }
    const cComp = await runtime.thread.getConversation(witness, runRevokedComplete.conversationId);
    expect(cComp.ok && cComp.data.messages.length === 1).toBe(true);
    expect((await runtime.modelStore.getBudgetReservationByRequest(TENANT_MAIN, runRevokedComplete.requestId))?.state).toBe('released');
    const snapComp = await runtime.modelStore.getRunSnapshot(TENANT_MAIN, runRevokedComplete.runId);
    expect(snapComp?.runState).toBe('failed');
    expect(snapComp?.finalizedAt).not.toBeNull();

    // 2. Revoked actor + onFail & onStopped -> reservation released, snapshot finalized, usage unavailable.
    await live.launchedRuns.get(runRevokedFail.runId)!.callbacks.onFail({
      runId: runRevokedFail.runId,
      failureReason: 'upstream_stream_eof',
    });
    expect((await runtime.modelStore.getBudgetReservationByRequest(TENANT_MAIN, runRevokedFail.requestId))?.state).toBe('released');
    expect((await runtime.modelStore.getRunSnapshot(TENANT_MAIN, runRevokedFail.runId))?.runState).toBe('failed');
    expect((await runtime.modelStore.getRunSnapshot(TENANT_MAIN, runRevokedFail.runId))?.finalizedAt).not.toBeNull();

    await live.launchedRuns.get(runRevokedStopped.runId)!.callbacks.onStopped({
      runId: runRevokedStopped.runId,
      stopReceiptId: 'stop_rcpt_revoked',
      endedAt: runtime.host.clock.nowIso(),
    });
    expect((await runtime.modelStore.getBudgetReservationByRequest(TENANT_MAIN, runRevokedStopped.requestId))?.state).toBe('released');
    expect((await runtime.modelStore.getRunSnapshot(TENANT_MAIN, runRevokedStopped.runId))?.runState).toBe('stopped');
    expect((await runtime.modelStore.getRunSnapshot(TENANT_MAIN, runRevokedStopped.runId))?.finalizedAt).not.toBeNull();

    // 3. Valid actor + settleBudget IDEMPOTENCY_PAYLOAD_MISMATCH (receiptId collides with init_<requestId>) ->
    //    ENTIRE terminal tx rolls back: 0 assistant reply saved, run stays running, model snapshot stays active!
    await expect(
      live.launchedRuns.get(runSettleConflict.runId)!.callbacks.onComplete({
        runId: runSettleConflict.runId,
        finalText: 'MUST_ROLL_BACK_ON_SETTLE_CONFLICT',
        reportedModelId: 'gemini-4-neon',
        usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14 },
        receiptId: `init_${runSettleConflict.requestId}`,
      }),
    ).rejects.toThrow('settle_terminal_failed:IDEMPOTENCY_PAYLOAD_MISMATCH');

    const cConflict = await runtime.thread.getConversation(witness, runSettleConflict.conversationId);
    expect(cConflict.ok && cConflict.data.messages.length === 1).toBe(true);
    const rConflict = await runtime.thread.getRun(witness, runSettleConflict.runId);
    expect(rConflict.ok && rConflict.data.state === 'running').toBe(true);
    expect((await runtime.modelStore.getRunSnapshot(TENANT_MAIN, runSettleConflict.runId))?.runState).toBe('active');

    // Verify cold restart preserves all revoked-actor released states accurately.
    const restarted = createWb30Runtime({ stateFile });
    expect((await restarted.modelStore.getBudgetReservationByRequest(TENANT_MAIN, runRevokedComplete.requestId))?.state).toBe('released');
    expect((await restarted.modelStore.getBudgetReservationByRequest(TENANT_MAIN, runRevokedFail.requestId))?.state).toBe('released');
    expect((await restarted.modelStore.getBudgetReservationByRequest(TENANT_MAIN, runRevokedStopped.requestId))?.state).toBe('released');
  });

  it('PR58-C-09, PR58-G-01, PR58-G-06 & Bugbot #5114776318: cold-start releases 0-cent & 7-cent stranded reservations, finalizes RunModelSnapshot, converges usage, and heals legacy partially-converged snapshots idempotently', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b2-c09-'));
    tempDirs.push(dataDir);
    const stateFile = path.join(dataDir, 'wb30-state.json');

    const live = new ControlledLiveExecutorHarness();
    const runtime = createWb30Runtime({ stateFile, liveExecutor: live, estimateRunCostCents: () => 7 });
    const owner = makeActor();
    seedLiveAndStubBots(runtime, owner);
    // Budget is 20 cents -> 2 stranded 7-cent runs consume 14 cents (leaving 6 cents < 7 cents!).
    const startRun = async (opId: string) => {
      const res = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: opId,
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: 1,
          botId: 'bot-live',
          draftId: `draft-${opId}`,
          modelRevision: 'modelrev-1',
          firstMessage: { text: opId, attachmentIds: [], quoteRefs: [] },
        },
      });
      if (!res.ok) throw new Error(JSON.stringify(res));
      return res.data as CreateConversationResult;
    };

    const strandedRunning = await startRun('op-c09-7cent-running');
    const strandedStopping = await startRun('op-c09-7cent-stopping');
    await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${strandedStopping.runId}/stop`,
      actor: owner,
      body: {
        operationId: 'op-c09-stop-before-crash',
        space: PROJECT_A,
        expectedRevision: 'run-rev-1',
        expectedPolicyEpoch: 1,
        reason: 'user_cancelled',
      },
    });

    // Synthesize a legacy partially-converged snapshot where Thread already marked strandedRunning as
    // failed/runtime_restarted_before_completion with pending usage while Model stayed reserved/active.
    const rawSnap = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
      slices: {
        'wb30-thread': {
          runs: Array<{
            runId: string;
            state: string;
            failureReason: string | null;
            endedAt: string | null;
            usage: { state: string; reason?: string };
          }>;
        };
      };
    };
    const legacyTarget = rawSnap.slices['wb30-thread'].runs.find((r) => r.runId === strandedRunning.runId)!;
    legacyTarget.state = 'failed';
    legacyTarget.failureReason = 'runtime_restarted_before_completion';
    legacyTarget.endedAt = runtime.host.clock.nowIso();
    legacyTarget.usage = { state: 'pending', reason: 'awaiting_live_byos_completion' };
    fs.writeFileSync(stateFile, JSON.stringify(rawSnap), 'utf8');

    // Cold restart MUST heal BOTH the legacy partially-converged run AND the stopping run!
    const live2 = new ControlledLiveExecutorHarness();
    const restarted = createWb30Runtime({ stateFile, liveExecutor: live2, estimateRunCostCents: () => 7 });

    for (const target of [strandedRunning, strandedStopping]) {
      const r = await restarted.thread.getRun(owner, target.runId);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.data.state).toBe('failed');
        expect(r.data.failureReason).toBe('runtime_restarted_before_completion');
        expect(r.data.usage).toEqual({
          state: 'unavailable',
          reason: 'runtime_restarted_before_completion',
        });
      }
      const resv = await restarted.modelStore.getBudgetReservationByRequest(TENANT_MAIN, target.requestId);
      expect(resv?.state).toBe('released');
      expect(resv?.settledCents).toBe(0);
      const snap = await restarted.modelStore.getRunSnapshot(TENANT_MAIN, target.runId);
      expect(snap?.runState).toBe('failed');
      expect(snap?.finalizedAt).not.toBeNull();
    }

    // Reclaimed 14 cents allows a brand new 7-cent run to succeed within the 20-cent cap!
    const postRecoveryRun = await restarted.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-c09-post-recovery-7cent',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        draftId: 'draft-c09-post',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Budget reclaimed after crash', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(postRecoveryRun.ok).toBe(true);

    // Second cold restart is idempotent on already-healed runs (no extra revision bump).
    const rev1 = (await restarted.thread.getRun(owner, strandedRunning.runId) as { ok: true; data: Wb30ThreadRunResult }).data.revision;
    const restarted2 = createWb30Runtime({ stateFile });
    const rev2 = (await restarted2.thread.getRun(owner, strandedRunning.runId) as { ok: true; data: Wb30ThreadRunResult }).data.revision;
    expect(rev2).toBe(rev1);
  });

  it('PR58-C-10, PR58-G-02, PR58-G-05, Bugbot #5114776335 & PR58-C-11: enforces stopping read monotonicity, idempotent second stopRun, terminal bypass of liveExecutor.getRun, stopping-vs-stopped completion precedence, and cross-run callback isolation', async () => {
    const live = new ControlledLiveExecutorHarness();
    const runtime = createWb30Runtime({ liveExecutor: live });
    const owner = makeActor();
    seedLiveAndStubBots(runtime, owner);

    const startConv = async (opId: string, botId: 'bot-live' | 'bot-stub' = 'bot-live') => {
      const res = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: opId,
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: 1,
          botId,
          draftId: `draft-${opId}`,
          modelRevision: 'modelrev-1',
          firstMessage: { text: opId, attachmentIds: [], quoteRefs: [] },
        },
      });
      if (!res.ok) throw new Error(JSON.stringify(res));
      return res.data as CreateConversationResult;
    };

    // 1. PR58-C-10 / PR58-G-02 / Bugbot #5114776335:
    //    requestStop keeps observation at 'running' (simulating executor lag) and throws on any 2nd call.
    const runStopMono = await startConv('op-c10-stop-mono');
    let capturedOnStopped!: (i: Wb30LiveRunStoppedInput) => Promise<void>;
    live.onStop = async (_runId, _reason, callbacks) => {
      if (live.stopCalls.length > 1) {
        throw new Error('duplicate_stop_must_never_be_called');
      }
      // Deliberately keep live.observations at 'running' to test read monotonicity!
      capturedOnStopped = callbacks.onStopped;
      return wb30Ok({ state: 'stopping' as const });
    };

    const stop1 = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${runStopMono.runId}/stop`,
      actor: owner,
      body: {
        operationId: 'op-c10-stop-1',
        space: PROJECT_A,
        expectedRevision: 'run-rev-1',
        expectedPolicyEpoch: 1,
        reason: 'user_cancelled',
      },
    });
    expect(stop1.ok && stop1.httpStatus === 202).toBe(true);
    expect(live.stopCalls).toHaveLength(1);

    // Immediate GET MUST keep state === 'stopping' despite stale 'running' observation!
    const getWhileLagging = await runtime.thread.getRun(owner, runStopMono.runId);
    expect(getWhileLagging.ok).toBe(true);
    if (getWhileLagging.ok) {
      expect(getWhileLagging.data.state).toBe('stopping');
      expect(getWhileLagging.data.revision).toBe('run-rev-2');
    }

    // Second stopRun with a NEW operationId & expectedRevision=null MUST return idempotent 202,
    // keep revision === 'run-rev-2', and NOT invoke liveExecutor.requestStop a second time!
    const stop2 = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${runStopMono.runId}/stop`,
      actor: owner,
      body: {
        operationId: 'op-c10-stop-2-new-key',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        reason: 'user_cancelled_again',
      },
    });
    expect(stop2.ok && stop2.httpStatus === 202).toBe(true);
    if (stop2.ok) {
      const dto = stop2.data as StopRunResult;
      expect(dto.state).toBe('stopping');
      expect(dto.receipt.revision).toBe('run-rev-2');
    }
    expect(live.stopCalls).toHaveLength(1);

    // First stop's onStopped now completes cleanly to 'stopped' + stopReceiptId.
    await capturedOnStopped({
      runId: runStopMono.runId,
      stopReceiptId: 'stop_rcpt_first_wins',
      endedAt: runtime.host.clock.nowIso(),
    });
    const afterStopped = await runtime.thread.getRun(owner, runStopMono.runId);
    expect(afterStopped.ok && afterStopped.data.state === 'stopped').toBe(true);
    if (afterStopped.ok) {
      expect(afterStopped.data.stopReceiptId).toBe('stop_rcpt_first_wins');
      expect(afterStopped.data.usage.state).toBe('unavailable');
    }

    // Late onComplete AFTER 'stopped' is ignored idempotently (0 assistant reply).
    await live.launchedRuns.get(runStopMono.runId)!.callbacks.onComplete({
      runId: runStopMono.runId,
      finalText: 'LATE_AFTER_STOPPED_IGNORED',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
    });
    const convAfterStopped = await runtime.thread.getConversation(owner, runStopMono.conversationId);
    expect(convAfterStopped.ok && convAfterStopped.data.messages.length === 1).toBe(true);

    // 2. PR58-G-05 explicit contract lock: during 'stopping' (before onStopped commits),
    //    onComplete wins the race and commits completed + assistant reply.
    const runStopRace = await startConv('op-c10-stopping-complete-race');
    live.onStop = async () => wb30Ok({ state: 'stopping' as const });
    await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${runStopRace.runId}/stop`,
      actor: owner,
      body: {
        operationId: 'op-c10-stop-race',
        space: PROJECT_A,
        expectedRevision: 'run-rev-1',
        expectedPolicyEpoch: 1,
        reason: 'user_cancelled',
      },
    });
    await live.launchedRuns.get(runStopRace.runId)!.callbacks.onComplete({
      runId: runStopRace.runId,
      finalText: 'COMPLETION_WINS_STOPPING_RACE',
      usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
    });
    const rRace = await runtime.thread.getRun(owner, runStopRace.runId);
    expect(rRace.ok && rRace.data.state === 'completed').toBe(true);
    const cRace = await runtime.thread.getConversation(owner, runStopRace.conversationId);
    expect(cRace.ok && cRace.data.messages.length === 2 && cRace.data.messages[1]?.text === 'COMPLETION_WINS_STOPPING_RACE').toBe(true);

    // 3. PR58-C-10: Committed terminal runs NEVER invoke liveExecutor.getRun (even if getRun throws!).
    const origGetRun = live.getRun.bind(live);
    const getRunSpy = vi.spyOn(live, 'getRun').mockImplementation((id: string) => {
      if (id === runStopMono.runId || id === runStopRace.runId) {
        throw new Error('liveExecutor.getRun must NOT be called for terminal runs');
      }
      return origGetRun(id);
    });
    const termGet = await runtime.thread.getRun(owner, runStopRace.runId);
    expect(termGet.ok && termGet.data.state === 'completed').toBe(true);
    const termUsage = await runtime.thread.getUsageByRequestId(owner, runStopRace.requestId);
    expect(termUsage.ok && termUsage.data.totalTokens === 20).toBe(true);
    const termLedger = await runtime.thread.listUsageLedger(owner, { botId: 'bot-live' });
    expect(termLedger.ok).toBe(true);
    expect(getRunSpy).not.toHaveBeenCalledWith(runStopMono.runId);
    expect(getRunSpy).not.toHaveBeenCalledWith(runStopRace.runId);
    getRunSpy.mockRestore();

    // 4. PR58-C-11: Cross-run callback spoofing (Live A's callbacks targeting Offline B & Live C) -> 0 mutation!
    const liveA = await startConv('op-c11-live-a', 'bot-live');
    const stubB = await startConv('op-c11-stub-b', 'bot-stub');
    const liveC = await startConv('op-c11-live-c', 'bot-live');

    const stubBMsgBefore = (await runtime.thread.getConversation(owner, stubB.conversationId) as { ok: true; data: GetConversationResult }).data.messages.length;
    const stubBStateBefore = (await runtime.thread.getRun(owner, stubB.runId) as { ok: true; data: Wb30ThreadRunResult }).data.state;

    const aCallbacks = live.launchedRuns.get(liveA.runId)!.callbacks;
    await aCallbacks.onComplete({
      runId: stubB.runId,
      finalText: 'SPOOFED_REPLY_ONTO_OFFLINE_B',
      usage: { inputTokens: 99, outputTokens: 99, totalTokens: 198 },
    });
    await aCallbacks.onComplete({
      runId: liveC.runId,
      finalText: 'SPOOFED_REPLY_ONTO_LIVE_C',
      usage: { inputTokens: 99, outputTokens: 99, totalTokens: 198 },
    });
    await aCallbacks.onFail({ runId: liveC.runId, failureReason: 'live_execution_failed' });
    await aCallbacks.onStopped({ runId: liveC.runId, stopReceiptId: 'spoof_stop', endedAt: runtime.host.clock.nowIso() });

    // Also spoof via stop callback bound to runStopMono against liveC!
    await capturedOnStopped({ runId: liveC.runId, stopReceiptId: 'spoof_stop_2', endedAt: runtime.host.clock.nowIso() });

    const stubBConvAfter = await runtime.thread.getConversation(owner, stubB.conversationId);
    expect(stubBConvAfter.ok && stubBConvAfter.data.messages.length === stubBMsgBefore).toBe(true);
    const stubBRunAfter = await runtime.thread.getRun(owner, stubB.runId);
    expect(stubBRunAfter.ok && stubBRunAfter.data.state === stubBStateBefore).toBe(true);

    const liveCConvAfter = await runtime.thread.getConversation(owner, liveC.conversationId);
    expect(liveCConvAfter.ok && liveCConvAfter.data.messages.length === 1).toBe(true);
    const liveCRunAfter = await runtime.thread.getRun(owner, liveC.runId);
    expect(liveCRunAfter.ok && liveCRunAfter.data.state === 'running').toBe(true);
  });

  it('Fix Round 2 #1 (Bugbot #5114979176): keeps POST /bots & /copy atomic with downstream partition sync across ENOSPC and backfills missing partitions idempotently on replay', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b2-r2-bugbot-'));
    tempDirs.push(dataDir);
    const stateFile = path.join(dataDir, 'wb30-state.json');

    let failRenameOnce = false;
    const realRenameSync = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (String(newPath) === stateFile && failRenameOnce) {
        failRenameOnce = false;
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return realRenameSync(oldPath, newPath);
    });

    const runtime = createWb30Runtime({ stateFile });
    const owner = makeActor();
    runtime.host.grantActor(owner, { allowedProjectIds: ['proj-live-a'] });

    // 1. POST /wb30/bots hits ENOSPC on first flushSnapshot -> rolls back bot + partitions atomically;
    //    retrying with the EXACT SAME operationId creates bot + all 4 downstream partitions!
    const createBotBody = {
      operationId: 'op-r2-create-bot-enospc',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      mode: 'blank',
      config: {
        name: 'Atomic Bot R2',
        responsibility: 'Verify atomic partition sync',
        systemPrompt: 'Atomic prompt.',
        outputFormat: 'Markdown',
      },
    };
    failRenameOnce = true;
    await expect(
      runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/bots`,
        actor: owner,
        body: createBotBody,
      }),
    ).rejects.toThrow('ENOSPC');
    const opAfterCreateFail = await runtime.lookupOperation(owner, 'op-r2-create-bot-enospc');
    expect(opAfterCreateFail.ok && opAfterCreateFail.data.state === 'unknown').toBe(true);

    const createRetry = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/bots`,
      actor: owner,
      body: createBotBody,
    });
    expect(createRetry.ok).toBe(true);
    if (!createRetry.ok) throw new Error(JSON.stringify(createRetry));
    const createdBot = (createRetry.data as { bot: { botId: string; botRevision: string } }).bot;
    const createdBotId = createdBot.botId;
    expect(await runtime.roleStore.getRole(TENANT_MAIN, createdBotId)).not.toBeNull();
    expect(await runtime.accessStore.getBotAccess(TENANT_MAIN, createdBotId)).not.toBeNull();
    expect(await runtime.modelStore.getBotModel(TENANT_MAIN, createdBotId)).not.toBeNull();
    expect(await runtime.knowledgeStore.getBot(TENANT_MAIN, createdBotId)).not.toBeNull();

    // 2. POST /wb30/bots/:id/copy hits ENOSPC -> rolls back atomically; retry populates all 4 partitions!
    const copyBotBody = {
      operationId: 'op-r2-copy-bot-enospc',
      space: PROJECT_A,
      expectedRevision: createdBot.botRevision,
      expectedPolicyEpoch: owner.policyEpoch,
      sourceBotId: createdBotId,
      targetSpace: { ...PROJECT_A },
      name: 'Atomic Bot R2 Copy',
      inheritance: 'structure_only',
    };
    failRenameOnce = true;
    await expect(
      runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/bots/${createdBotId}/copy`,
        actor: owner,
        body: copyBotBody,
      }),
    ).rejects.toThrow('ENOSPC');
    const opAfterCopyFail = await runtime.lookupOperation(owner, 'op-r2-copy-bot-enospc');
    expect(opAfterCopyFail.ok && opAfterCopyFail.data.state === 'unknown').toBe(true);

    const copyRetry = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/bots/${createdBotId}/copy`,
      actor: owner,
      body: copyBotBody,
    });
    expect(copyRetry.ok).toBe(true);
    if (!copyRetry.ok) throw new Error(JSON.stringify(copyRetry));
    const copiedBotId = (copyRetry.data as { bot: { botId: string } }).bot.botId;
    expect(await runtime.roleStore.getRole(TENANT_MAIN, copiedBotId)).not.toBeNull();
    expect(await runtime.accessStore.getBotAccess(TENANT_MAIN, copiedBotId)).not.toBeNull();
    expect(await runtime.modelStore.getBotModel(TENANT_MAIN, copiedBotId)).not.toBeNull();
    expect(await runtime.knowledgeStore.getBot(TENANT_MAIN, copiedBotId)).not.toBeNull();

    // 3. Replay backfill safety net: direct directory.createBot without partitions followed by
    //    replayed dispatch POST /bots idempotently backfills all 4 missing partitions!
    const directBody = {
      operationId: 'op-r2-direct-bot-replay-backfill',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      mode: 'blank' as const,
      config: {
        name: 'Backfill Replay Bot',
        responsibility: 'Replay backfill test',
        systemPrompt: 'Backfill prompt.',
        outputFormat: 'Plain',
      },
    };
    const directRes = await runtime.directory.createBot(owner, directBody);
    expect(directRes.ok).toBe(true);
    if (!directRes.ok) throw new Error(JSON.stringify(directRes));
    const directBotId = directRes.data.bot.botId;
    expect(await runtime.roleStore.getRole(TENANT_MAIN, directBotId)).toBeNull();
    expect(await runtime.modelStore.getBotModel(TENANT_MAIN, directBotId)).toBeNull();

    const replayBackfill = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/bots`,
      actor: owner,
      body: directBody,
    });
    expect(replayBackfill.ok && replayBackfill.replayed === true).toBe(true);
    expect(await runtime.roleStore.getRole(TENANT_MAIN, directBotId)).not.toBeNull();
    expect(await runtime.accessStore.getBotAccess(TENANT_MAIN, directBotId)).not.toBeNull();
    expect(await runtime.modelStore.getBotModel(TENANT_MAIN, directBotId)).not.toBeNull();
    expect(await runtime.knowledgeStore.getBot(TENANT_MAIN, directBotId)).not.toBeNull();
  });

  it('Fix Round 2 #2 & #3: handles nested tx binding conflict without pending op/orphan reservation, prevents host.transactionRunner deadlock on readonly audit, and preserves denied audit on Stage 3 revocation rollback', async () => {
    const live = new ControlledLiveExecutorHarness();
    let onReserveHook: (() => void) | null = null;
    const runtime = createWb30Runtime({
      liveExecutor: live,
      estimateRunCostCents: () => 7,
      beforeBudgetReserveCommit: async () => {
        if (onReserveHook) onReserveHook();
      },
    });
    const owner = makeActor();
    const readonlyActor = makeActor({ actorId: 'actor-ro-r2', role: 'readonly' });
    seedLiveAndStubBots(runtime, owner);
    runtime.host.grantActor(readonlyActor, { allowedProjectIds: ['proj-live-a'] });

    // 1. Nested reentrant tx calling createConversation with Stage 3 binding conflict ->
    //    returns 409 REVISION_CONFLICT, op-nested is rejected (NEVER pending), 7-cent reservation
    //    is released (NEVER reserved), and retrying op-nested returns 409 REVISION_CONFLICT!
    const relBeforeNested = live.releasedPrepared.length;
    live.onPrepare = async () => {
      const cur = await runtime.modelStore.getBotModel(TENANT_MAIN, 'bot-live');
      runtime.modelStore.seedBotModel({
        ...cur!,
        modelVersion: 1,
        modelRevision: 'modelrev-1',
        connectionId: 'conn-byos-grok',
        defaultModelId: 'grok-4.7',
      });
      return null;
    };
    const nestedBody = {
      operationId: 'op-nested-r2-conflict',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-live',
      draftId: 'draft-nested-r2',
      modelRevision: 'modelrev-1',
      firstMessage: { text: 'Nested binding conflict', attachmentIds: [], quoteRefs: [] },
    };
    const nestedRes = await runtime.host.transactionRunner.runInTransaction(async () =>
      runtime.thread.createConversation(owner, nestedBody),
    );
    live.onPrepare = undefined;
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) {
      expect(nestedRes.httpStatus).toBe(409);
      expect(nestedRes.error.code).toBe('REVISION_CONFLICT');
    }
    expect(live.releasedPrepared.length).toBe(relBeforeNested + 1);
    const opNested = await runtime.lookupOperation(owner, 'op-nested-r2-conflict');
    expect(opNested.ok && opNested.data.state === 'rejected').toBe(true);
    const resvsAfterNested = await runtime.modelStore.listBudgetReservationsByOwner(TENANT_MAIN, 'owner-live', 'CNY');
    expect(resvsAfterNested.every((r) => r.state === 'released')).toBe(true);

    // Retry op-nested MUST return 409 REVISION_CONFLICT (NEVER 409 OPERATION_PENDING).
    const retryNested = await runtime.thread.createConversation(owner, nestedBody);
    expect(retryNested.ok).toBe(false);
    if (!retryNested.ok) {
      expect(retryNested.httpStatus).toBe(409);
      expect(retryNested.error.code).toBe('REVISION_CONFLICT');
    }

    // 2. Direct runtime.host.transactionRunner.runInTransaction executing readonly write ->
    //    MUST NOT deadlock and MUST record READ_ONLY_ROLE denied audit!
    const roNestedRes = await runtime.host.transactionRunner.runInTransaction(async () =>
      runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: readonlyActor,
        body: {
          operationId: 'op-r2-ro-inside-host-tx',
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: readonlyActor.policyEpoch,
          botId: 'bot-live',
          draftId: 'draft-ro-host-tx',
          modelRevision: 'modelrev-1',
          firstMessage: { text: 'Readonly inside host tx', attachmentIds: [], quoteRefs: [] },
        },
      }),
    );
    expect(roNestedRes.ok).toBe(false);
    if (!roNestedRes.ok) {
      expect(roNestedRes.httpStatus).toBe(403);
      expect(roNestedRes.error.code).toBe('READ_ONLY_ROLE');
    }
    const roAudits = await runtime.host.auditStore.listByTenant(TENANT_MAIN, {
      operationId: 'op-r2-ro-inside-host-tx',
    });
    expect(roAudits.some((a) => a.outcome === 'denied' && a.errorCode === 'READ_ONLY_ROLE')).toBe(true);

    // 3. Stage 3 revocation triggering LiveTxRollbackError -> rolls back 7-cent reservation
    //    AND preserves a denied ACTOR_REVOKED audit record in auditStore!
    const revokable = makeActor({ actorId: 'actor-r2-rollback-audit' });
    runtime.host.grantActor(revokable, { allowedProjectIds: ['proj-live-a'] });
    const curModel = await runtime.modelStore.getBotModel(TENANT_MAIN, 'bot-live');
    runtime.modelStore.seedBotModel({
      ...curModel!,
      modelVersion: 1,
      modelRevision: 'modelrev-1',
      connectionId: 'conn-byos-agy',
      defaultModelId: 'gemini-4-neon',
    });
    onReserveHook = () => {
      runtime.host.revokeActor(TENANT_MAIN, revokable.actorId, 'revoked_for_audit_preservation_test');
    };
    const revokedRollback = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: revokable,
      body: {
        operationId: 'op-r2-stage3-revoked-audit',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: revokable.policyEpoch,
        botId: 'bot-live',
        draftId: 'draft-r2-revoked-audit',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Revoked mid Stage 3', attachmentIds: [], quoteRefs: [] },
      },
    });
    onReserveHook = null;
    expect(revokedRollback.ok).toBe(false);
    if (!revokedRollback.ok) {
      expect(revokedRollback.httpStatus).toBe(403);
      expect(revokedRollback.error.code).toBe('ACTOR_REVOKED');
    }
    const activeResvs = (
      await runtime.modelStore.listBudgetReservationsByOwner(TENANT_MAIN, 'owner-live', 'CNY')
    ).filter((r) => r.state === 'reserved');
    expect(activeResvs).toHaveLength(0);
    const revokedAudits = await runtime.host.auditStore.listByTenant(TENANT_MAIN, {
      operationId: 'op-r2-stage3-revoked-audit',
    });
    expect(revokedAudits.some((a) => a.outcome === 'denied' && a.errorCode === 'ACTOR_REVOKED')).toBe(true);
  });

  it('Fix Round 2 #4, #5 & #6: isolates onStopped ENOSPC from stop_failed, heals R1 legacy failed/stopped snapshots on cold restart, and accepts natural completed/failed from requestStop', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b2-r2-stop-cold-'));
    tempDirs.push(dataDir);
    const stateFile = path.join(dataDir, 'wb30-state.json');

    let failRenameOnce = false;
    const realRenameSync = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (String(newPath) === stateFile && failRenameOnce) {
        failRenameOnce = false;
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return realRenameSync(oldPath, newPath);
    });

    const live = new ControlledLiveExecutorHarness();
    const runtime = createWb30Runtime({
      stateFile,
      liveExecutor: live,
      estimateRunCostCents: () => 7,
    });
    const owner = makeActor();
    seedLiveAndStubBots(runtime, owner);

    const startConv = async (opId: string) => {
      const res = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: opId,
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: 1,
          botId: 'bot-live',
          draftId: `draft-${opId}`,
          modelRevision: 'modelrev-1',
          firstMessage: { text: opId, attachmentIds: [], quoteRefs: [] },
        },
      });
      if (!res.ok) throw new Error(JSON.stringify(res));
      return res.data as CreateConversationResult;
    };

    // 1. Fix Round 2 #4: requestStop confirms stop via callbacks.onStopped, and onStopped hits ENOSPC ->
    //    MUST NOT overwrite run state to stop_failed!
    const runStopEnospc = await startConv('op-r2-stop-enospc');
    let retryStoppedCb!: () => Promise<void>;
    live.onStop = async (runId, _reason, callbacks) => {
      const payload = {
        runId,
        stopReceiptId: 'stop_rcpt_after_enospc',
        endedAt: runtime.host.clock.nowIso(),
      };
      retryStoppedCb = () => callbacks.onStopped(payload);
      failRenameOnce = true;
      await callbacks.onStopped(payload);
      return wb30Ok({ state: 'stopped' as const, stopReceiptId: payload.stopReceiptId, endedAt: payload.endedAt });
    };
    const stopEnospcRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${runStopEnospc.runId}/stop`,
      actor: owner,
      body: {
        operationId: 'op-r2-stop-enospc-cmd',
        space: PROJECT_A,
        expectedRevision: 'run-rev-1',
        expectedPolicyEpoch: 1,
        reason: 'user_cancelled',
      },
    });
    expect(stopEnospcRes.ok && stopEnospcRes.httpStatus === 202).toBe(true);
    const runAfterEnospc = await runtime.thread.getRun(owner, runStopEnospc.runId);
    expect(runAfterEnospc.ok).toBe(true);
    if (runAfterEnospc.ok) {
      expect(runAfterEnospc.data.state).toBe('stopping');
      expect(runAfterEnospc.data.state).not.toBe('stop_failed');
    }
    // Once disk recovers, retrying onStopped persists stopped cleanly with original receipt.
    await retryStoppedCb();
    const runRecoveredStop = await runtime.thread.getRun(owner, runStopEnospc.runId);
    expect(runRecoveredStop.ok && runRecoveredStop.data.state === 'stopped').toBe(true);
    if (runRecoveredStop.ok) {
      expect(runRecoveredStop.data.stopReceiptId).toBe('stop_rcpt_after_enospc');
    }

    // 2. Fix Round 2 #6: requestStop returning { state: 'completed', stopReceiptId: null } MUST NOT
    //    overwrite run to stop_failed; natural completion callback still succeeds cleanly!
    const runNaturalComp = await startConv('op-r2-stop-natural-complete');
    live.onStop = async () => wb30Ok({ state: 'completed' as const, stopReceiptId: null });
    const stopNaturalRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/runs/${runNaturalComp.runId}/stop`,
      actor: owner,
      body: {
        operationId: 'op-r2-stop-natural-cmd',
        space: PROJECT_A,
        expectedRevision: 'run-rev-1',
        expectedPolicyEpoch: 1,
        reason: 'user_cancelled',
      },
    });
    expect(stopNaturalRes.ok && stopNaturalRes.httpStatus === 202).toBe(true);
    const runBeforeNaturalCb = await runtime.thread.getRun(owner, runNaturalComp.runId);
    expect(runBeforeNaturalCb.ok && runBeforeNaturalCb.data.state === 'stopping').toBe(true);
    await live.launchedRuns.get(runNaturalComp.runId)!.callbacks.onComplete({
      runId: runNaturalComp.runId,
      finalText: 'NATURAL_COMPLETION_PRESERVED',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    const runAfterNaturalCb = await runtime.thread.getRun(owner, runNaturalComp.runId);
    expect(runAfterNaturalCb.ok && runAfterNaturalCb.data.state === 'completed').toBe(true);

    // 3. Fix Round 2 #5: Legacy R1 snapshot with state='failed' + failureReason='upstream_stream_eof'
    //    + usage='pending' + reservation='reserved'(7) + snapshot='active' (AND legacy 'stopped')
    //    heals completely on cold restart and reclaims budget pool!
    vi.restoreAllMocks();
    const legacyDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b2-r2-legacy-'));
    tempDirs.push(legacyDir);
    const legacyFile = path.join(legacyDir, 'wb30-state.json');
    const liveLegacy = new ControlledLiveExecutorHarness();
    const rtLegacy = createWb30Runtime({
      stateFile: legacyFile,
      liveExecutor: liveLegacy,
      estimateRunCostCents: () => 7,
    });
    seedLiveAndStubBots(rtLegacy, owner);
    const mkLegacy = async (opId: string) => {
      const r = await rtLegacy.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: opId,
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: 1,
          botId: 'bot-live',
          draftId: `draft-${opId}`,
          modelRevision: 'modelrev-1',
          firstMessage: { text: opId, attachmentIds: [], quoteRefs: [] },
        },
      });
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.data as CreateConversationResult;
    };
    // Budget is 20 cents -> 2 legacy 7-cent runs hold 14 cents (leaving 6 < 7).
    const legacyFailed = await mkLegacy('op-r2-legacy-failed');
    const legacyStopped = await mkLegacy('op-r2-legacy-stopped');
    const rawLegacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8')) as {
      slices: {
        'wb30-thread': {
          runs: Array<{
            runId: string;
            state: string;
            failureReason: string | null;
            endedAt: string | null;
            stopReceiptId: string | null;
            usage: { state: string; reason?: string };
          }>;
        };
      };
    };
    const rf = rawLegacy.slices['wb30-thread'].runs.find((r) => r.runId === legacyFailed.runId)!;
    rf.state = 'failed';
    rf.failureReason = 'upstream_stream_eof';
    rf.endedAt = rtLegacy.host.clock.nowIso();
    rf.usage = { state: 'pending', reason: 'awaiting_live_byos_completion' };
    const rs = rawLegacy.slices['wb30-thread'].runs.find((r) => r.runId === legacyStopped.runId)!;
    rs.state = 'stopped';
    rs.stopReceiptId = 'stop_legacy_rcpt';
    rs.endedAt = rtLegacy.host.clock.nowIso();
    rs.usage = { state: 'pending', reason: 'awaiting_live_byos_completion' };
    fs.writeFileSync(legacyFile, JSON.stringify(rawLegacy), 'utf8');

    const liveAfterUpgrade = new ControlledLiveExecutorHarness();
    const upgraded = createWb30Runtime({
      stateFile: legacyFile,
      liveExecutor: liveAfterUpgrade,
      estimateRunCostCents: () => 7,
    });
    const fAfter = await upgraded.thread.getRun(owner, legacyFailed.runId);
    expect(fAfter.ok).toBe(true);
    if (fAfter.ok) {
      expect(fAfter.data.state).toBe('failed');
      expect(fAfter.data.failureReason).toBe('upstream_stream_eof');
      expect(fAfter.data.usage).toEqual({ state: 'unavailable', reason: 'upstream_stream_eof' });
    }
    expect((await upgraded.modelStore.getBudgetReservationByRequest(TENANT_MAIN, legacyFailed.requestId))?.state).toBe('released');
    const fSnap = await upgraded.modelStore.getRunSnapshot(TENANT_MAIN, legacyFailed.runId);
    expect(fSnap?.runState).toBe('failed');
    expect(fSnap?.finalizedAt).not.toBeNull();

    const sAfter = await upgraded.thread.getRun(owner, legacyStopped.runId);
    expect(sAfter.ok).toBe(true);
    if (sAfter.ok) {
      expect(sAfter.data.state).toBe('stopped');
      expect(sAfter.data.usage).toEqual({ state: 'unavailable', reason: 'run_stopped' });
    }
    expect((await upgraded.modelStore.getBudgetReservationByRequest(TENANT_MAIN, legacyStopped.requestId))?.state).toBe('released');
    const sSnap = await upgraded.modelStore.getRunSnapshot(TENANT_MAIN, legacyStopped.runId);
    expect(sSnap?.runState).toBe('stopped');
    expect(sSnap?.finalizedAt).not.toBeNull();

    // Budget pool reclaimed -> a brand new 7-cent run succeeds!
    const postUpgrade = await upgraded.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-r2-post-upgrade-7cent',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-live',
        draftId: 'draft-r2-post-upgrade',
        modelRevision: 'modelrev-1',
        firstMessage: { text: 'Budget reclaimed from R1 legacy snapshot', attachmentIds: [], quoteRefs: [] },
      },
    });
    expect(postUpgrade.ok).toBe(true);
  });
});
