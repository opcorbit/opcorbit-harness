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
import { afterEach, describe, expect, it } from 'vitest';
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
      state: 'stopping' | 'stopped' | 'stop_failed';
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
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('runs prepareRun outside txQueue (<50ms concurrent PATCH /role), persists 0ms fast-stream reply + cachedInputTokens + reportedModelId via activeTxStorage.exit across cold restart, safely handles empty finalText & partial null usage, and preserves StoredRun.connectionId', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b2-stage04-'));
    tempDirs.push(dataDir);
    const stateFile = path.join(dataDir, 'wb30-state.json');

    const live = new ControlledLiveExecutorHarness();
    const runtime = createWb30Runtime({ stateFile, liveExecutor: live });
    const owner = makeActor();
    seedLiveAndStubBots(runtime, owner);

    // 1. Hold prepareRun open for 400ms and verify concurrent PATCH /role commits in <50ms (0 txQueue stall).
    let releaseSlowPrepare!: () => void;
    let enteredPrepare!: () => void;
    const enteredPreparePromise = new Promise<void>((r) => {
      enteredPrepare = r;
    });
    live.onPrepare = async () => {
      enteredPrepare();
      await new Promise<void>((r) => {
        releaseSlowPrepare = r;
      });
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
    const roleStart = Date.now();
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
    const roleElapsedMs = Date.now() - roleStart;
    expect(rolePatch.ok).toBe(true);
    expect(roleElapsedMs).toBeLessThan(50);

    // Hold slow prepareRun for 400ms total while concurrent PATCH /role already committed in <50ms.
    await new Promise((r) => setTimeout(r, 400));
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

    // 2. Stage 3 tx failure (non-existent quoteRef) MUST invoke prepared.releaseUnused() and NEVER launchPreparedRun.
    live.onPrepare = undefined;
    const beforeRel = live.releasedPrepared.length;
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
    expect(live.releasedPrepared.length).toBe(beforeRel + 1);
    expect(live.launchOrder).toHaveLength(0);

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

    // 4. Concurrent same-operationId race passing Stage 0 together -> loser releases prepared without launching twice.
    let barrierCount = 0;
    let releaseBarrier!: () => void;
    const barrierPromise = new Promise<void>((r) => {
      releaseBarrier = r;
    });
    live.onPrepare = async () => {
      barrierCount += 1;
      if (barrierCount === 2) releaseBarrier();
      await barrierPromise;
      return null;
    };
    const relBeforeRace = live.releasedPrepared.length;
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
    const [raceA, raceB] = await Promise.all([
      runtime.dispatch({ method: 'POST', pathname: `${WB30_ROUTE_PREFIX}/conversations`, actor: owner, body: raceBody }),
      runtime.dispatch({ method: 'POST', pathname: `${WB30_ROUTE_PREFIX}/conversations`, actor: owner, body: raceBody }),
    ]);
    expect(raceA.ok && raceB.ok).toBe(true);
    expect(live.launchOrder.length).toBe(launchBeforeRace + 1);
    expect(live.releasedPrepared.length).toBe(relBeforeRace + 1);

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
      expect(run3After.data.failureReason).toBe('kill_pgid_eperm');
    }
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
      expect(dto.endedAt).not.toBeNull();
    }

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
      expect(dto.endedAt).not.toBeNull();
    }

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
});
