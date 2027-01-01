/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Gap 2 Wave 1 (PR-2B-1) Immutable Negative-Control Evals:
 * 1. `getBotModel` space-filtered `availableConnections` for explicit `project`/`personal`
 *    and `requestedSpace === null` (`R1-N-09`, zero null-pointer crash, zero cross-tenant/space leak).
 * 2. `cachedInputTokens` & terminal `actualModelVersion` validation, `settleBudget` /
 *    `recordUsageFromRun` persistence, `GET /wb30/bots/:id/usage` (`toPublicUsageEntry`) readback,
 *    cold-restart snapshot recovery, immutable `configuredModelId`/`modelRevisionSnapshot`,
 *    and strict 409 idempotency tampering defense.
 * 3. Zero-cent `byos_internal_self_use` budget reservation (`budgetCents: 10`, 5 consecutive runs,
 *    `unknownCostRequestIds`, and end-to-end `Wb30Runtime` `reserveForRun` default 0-cent behavior
 *    while preserving `offline-stub` default cost reservation).
 * 4. B07 `POST /wb30/bots` & `POST /wb30/bots/:id/copy` default connection pinned to
 *    `conn-offline-stub` over lexicographically earlier `conn-byos-agy` (`R1-N-08`) + 47-route lock.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WB30_ROUTE_PREFIX,
  createWb30Runtime,
  wb30Ok,
  type BotUsageResult,
  type ModelConfigResult,
  type Wb30ActorContext,
  type Wb30LiveExecutorPort,
  type Wb30Space,
} from '../../src/wb30/index.ts';

function createWave2LiveExecutorStub(): Wb30LiveExecutorPort {
  return {
    async prepareRun(input) {
      return wb30Ok({
        preparedId: `prep_${input.operationId}`,
        connectionId: input.connectionId,
        configuredModelId: input.configuredModelId,
        executionChannel: 'byos_internal_self_use' as const,
        releaseUnused() {},
      });
    },
    launchPreparedRun() {},
    getRun() {
      return null;
    },
    async requestStop(_runId, _reason, callbacks) {
      const endedAt = new Date().toISOString();
      await callbacks.onStopped({
        runId: _runId,
        stopReceiptId: `stop_${_runId}`,
        endedAt,
      });
      return wb30Ok({ state: 'stopped' as const, stopReceiptId: `stop_${_runId}`, endedAt });
    },
  };
}

const TENANT_MAIN = 'tenant-pr2b1-main';
const TENANT_FOREIGN = 'tenant-pr2b1-foreign';
const PROJECT_A: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'proj-alpha',
});
const PROJECT_B: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'proj-beta',
});
const PERSONAL_SPACE: Wb30Space = Object.freeze({ kind: 'personal' });

function makeActor(overrides?: Partial<Wb30ActorContext>): Wb30ActorContext {
  return Object.freeze({
    tenantId: TENANT_MAIN,
    actorId: 'actor-owner',
    role: 'owner',
    deploymentId: 'deploy-local-pr2b1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
    ...overrides,
  });
}

function relativeUsageWindow(nowMs = Date.now()): Readonly<{
  from: string;
  to: string;
}> {
  return Object.freeze({
    from: new Date(nowMs - 86_400_000).toISOString(),
    to: new Date(nowMs + 86_400_000).toISOString(),
  });
}

describe('PR-2B-1 · WB30 B3 availableConnections, cachedInputTokens/actualModelVersion ledger & zero-cent BYOS reserve', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('returns space-filtered availableConnections in getBotModel for explicit spaces and requestedSpace === null without null-pointer crash', async () => {
    const runtime = createWb30Runtime();
    const owner = makeActor({ actorId: 'actor-owner', role: 'owner' });
    const member = makeActor({ actorId: 'actor-member', role: 'member' });
    runtime.host.grantActor(owner, { allowedProjectIds: ['proj-alpha', 'proj-beta'] });
    runtime.host.grantActor(member, { allowedProjectIds: ['proj-alpha'] });

    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-offline-stub',
      label: 'Offline Stub',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['offline-stub-default', 'gemini-4-neon'],
      allowedBillingOwners: ['team-alpha'],
      supportedCurrencies: ['CNY', 'USD'],
      allowedSpaces: null,
    });
    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-byos-agy',
      label: 'BYOS Agy Project A',
      status: 'available',
      executionChannel: 'byos_internal_self_use',
      supportedModelIds: ['gemini-4-neon', 'claude-opus-5-5'],
      allowedBillingOwners: ['team-alpha'],
      supportedCurrencies: ['CNY', 'USD'],
      allowedSpaces: [PROJECT_A],
    });
    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-personal-only',
      label: 'Personal Connection',
      status: 'available',
      executionChannel: 'byok',
      supportedModelIds: ['gemini-4-neon'],
      allowedBillingOwners: ['team-alpha'],
      supportedCurrencies: ['CNY'],
      allowedSpaces: [PERSONAL_SPACE],
    });
    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-project-b-only',
      label: 'Project B Connection',
      status: 'available',
      executionChannel: 'byok',
      supportedModelIds: ['gemini-4-neon'],
      allowedBillingOwners: ['team-alpha'],
      supportedCurrencies: ['CNY'],
      allowedSpaces: [PROJECT_B],
    });
    runtime.modelStore.seedConnection({
      tenantId: TENANT_FOREIGN,
      connectionId: 'conn-foreign-tenant',
      label: 'Foreign Tenant Connection',
      status: 'available',
      executionChannel: 'byok',
      supportedModelIds: ['gemini-4-neon'],
      allowedBillingOwners: ['team-alpha'],
      supportedCurrencies: ['CNY'],
      allowedSpaces: null,
    });

    runtime.modelStore.seedBotModel({
      botId: 'bot-space-filter',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      allowedSpaces: [PROJECT_A, PERSONAL_SPACE],
      defaultModelId: 'gemini-4-neon',
      connectionId: 'conn-offline-stub',
      budgetCents: 1_000,
      currency: 'CNY',
      billingOwner: 'team-alpha',
      policyEpoch: owner.policyEpoch,
    });

    // 1. Explicit project space filters strictly to PROJECT_A + tenant-wide connections.
    const projRes = await runtime.model.getBotModel(owner, {
      botId: 'bot-space-filter',
      space: PROJECT_A,
    });
    expect(projRes.ok).toBe(true);
    if (!projRes.ok) throw new Error('expected projRes ok');
    expect(projRes.data.availableConnections?.map((c) => c.connectionId)).toEqual([
      'conn-byos-agy',
      'conn-offline-stub',
    ]);

    // 2. Explicit personal space filters strictly to PERSONAL + tenant-wide connections.
    const personalRes = await runtime.model.getBotModel(owner, {
      botId: 'bot-space-filter',
      space: PERSONAL_SPACE,
    });
    expect(personalRes.ok).toBe(true);
    if (!personalRes.ok) throw new Error('expected personalRes ok');
    expect(
      personalRes.data.availableConnections?.map((c) => c.connectionId),
    ).toEqual(['conn-offline-stub', 'conn-personal-only']);

    // 3. Explicit space: null and omitted space via HTTP route (R1-N-09 null-safety):
    // Owner has visibleSpaces = [PROJECT_A, PERSONAL], never sees PROJECT_B or foreign tenant.
    const nullSpaceRes = await runtime.model.getBotModel(owner, {
      botId: 'bot-space-filter',
      space: null,
    });
    expect(nullSpaceRes.ok).toBe(true);
    if (!nullSpaceRes.ok) throw new Error('expected nullSpaceRes ok');
    expect(
      nullSpaceRes.data.availableConnections?.map((c) => c.connectionId),
    ).toEqual(['conn-byos-agy', 'conn-offline-stub', 'conn-personal-only']);

    const routeNoSpaceRes = await runtime.dispatch({
      method: 'GET',
      pathname: `${WB30_ROUTE_PREFIX}/bots/bot-space-filter/model`,
      actor: owner,
    });
    expect(routeNoSpaceRes.ok).toBe(true);
    if (routeNoSpaceRes.ok) {
      const dto = routeNoSpaceRes.data as ModelConfigResult;
      expect(dto.availableConnections?.map((c) => c.connectionId)).toEqual([
        'conn-byos-agy',
        'conn-offline-stub',
        'conn-personal-only',
      ]);
    }

    // 4. Member with visibleSpaces = [PROJECT_A] only (cannot see owner's personal space)
    // calling getBotModel with space === null MUST NOT leak personal-only connections.
    const memberNullRes = await runtime.model.getBotModel(member, {
      botId: 'bot-space-filter',
      space: null,
    });
    expect(memberNullRes.ok).toBe(true);
    if (!memberNullRes.ok) throw new Error('expected memberNullRes ok');
    expect(
      memberNullRes.data.availableConnections?.map((c) => c.connectionId),
    ).toEqual(['conn-byos-agy', 'conn-offline-stub']);
    expect(runtime.host.executor.realModelCalls).toBe(0);
  });

  it('validates cachedInputTokens and actualModelVersion, persists across cold restart, keeps pinned snapshot fields immutable, and rejects 409 tampering', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opcorbit-pr2b1-ledger-'));
    tempDirs.push(dataDir);
    const stateFile = path.join(dataDir, 'wb30-state.json');

    const runtime = createWb30Runtime({ stateFile });
    const owner = makeActor({ actorId: 'actor-ledger', role: 'owner' });
    runtime.host.grantActor(owner, { allowedProjectIds: ['proj-alpha'] });

    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-byos-agy',
      label: 'BYOS Agy',
      status: 'available',
      executionChannel: 'byos_internal_self_use',
      supportedModelIds: ['gemini-4-neon', 'claude-opus-5-5'],
      allowedBillingOwners: ['owner-ledger'],
      supportedCurrencies: ['CNY', 'USD'],
    });
    runtime.modelStore.seedBotModel({
      botId: 'bot-ledger',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      defaultModelId: 'gemini-4-neon',
      connectionId: 'conn-byos-agy',
      budgetCents: 1_000,
      currency: 'CNY',
      billingOwner: 'owner-ledger',
      policyEpoch: owner.policyEpoch,
    });

    // Reserve 3 runs at modelrev-1 / configuredModelId = 'gemini-4-neon'
    for (const idx of [1, 2, 3]) {
      const rsv = await runtime.model.reserveBudget(owner, {
        operationId: `op-rsv-${idx}`,
        space: PROJECT_A,
        expectedRevision: 'modelrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-ledger',
        runId: `run-ledger-${idx}`,
        requestId: `req-ledger-${idx}`,
        estimatedCostCents: 0,
        currency: 'CNY',
        actualExecutionChannel: 'byos_internal_self_use',
        actualModelVersion: 'gemini-4-neon',
      });
      expect(rsv.ok).toBe(true);
    }

    // Advance bot default model to modelrev-2 / 'claude-opus-5-5' to verify snapshot immutability.
    const patchRes = await runtime.model.patchBotModel(owner, {
      operationId: 'op-patch-v2',
      space: PROJECT_A,
      expectedRevision: 'modelrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      expectedModelRevision: 'modelrev-1',
      defaultModelId: 'claude-opus-5-5',
      connectionId: 'conn-byos-agy',
      budgetCents: 1_000,
      currency: 'CNY',
      billingOwner: 'owner-ledger',
      unavailablePolicyId: 'ask',
    });
    expect(patchRes.ok).toBe(true);

    // 1. Validation rejections for invalid cachedInputTokens (-1, 3.14, NaN, MAX_SAFE_INTEGER+1, Infinity, non-number) in settleBudget & recordUsageFromRun.
    const badCachedValues: unknown[] = [
      -1,
      3.14,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
      Number.POSITIVE_INFINITY,
      '1200',
    ];
    for (let i = 0; i < badCachedValues.length; i += 1) {
      const badVal = badCachedValues[i];
      const badSettle = await runtime.model.settleBudget(owner, {
        operationId: `op-bad-settle-cache-${i}`,
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-ledger',
        runId: 'run-ledger-1',
        requestId: 'req-ledger-1',
        settlementReceiptId: `rcpt-bad-${i}`,
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cachedInputTokens: badVal as number,
        actualCostCents: null,
        currency: null,
      });
      expect(badSettle.ok).toBe(false);
      if (!badSettle.ok) {
        expect(badSettle.httpStatus).toBe(400);
        expect(badSettle.error.code).toBe('VALIDATION_ERROR');
      }

      const badRecord = await runtime.model.recordUsageFromRun(owner, {
        operationId: `op-bad-record-cache-${i}`,
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-ledger',
        runId: 'run-rec-bad',
        requestId: 'req-rec-bad',
        receiptId: `rcpt-rec-bad-${i}`,
        modelRevisionSnapshot: 'modelrev-1',
        configuredModelId: 'gemini-4-neon',
        actualExecutionChannel: 'byos_internal_self_use',
        actualModelVersion: 'gemini-4-neon',
        connectionId: 'conn-byos-agy',
        billingOwner: 'owner-ledger',
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cachedInputTokens: badVal as number,
        costCents: null,
        currency: null,
      });
      expect(badRecord.ok).toBe(false);
      if (!badRecord.ok) {
        expect(badRecord.httpStatus).toBe(400);
        expect(badRecord.error.code).toBe('VALIDATION_ERROR');
      }
    }

    // 2. Validation rejections for invalid actualModelVersion ('', whitespace, >128 chars, non-string) in settleBudget.
    const badModelVersions: unknown[] = ['', '   ', 'm'.repeat(129), 42, null];
    for (let i = 0; i < badModelVersions.length; i += 1) {
      const badVer = badModelVersions[i];
      const badSettleVer = await runtime.model.settleBudget(owner, {
        operationId: `op-bad-settle-ver-${i}`,
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-ledger',
        runId: 'run-ledger-1',
        requestId: 'req-ledger-1',
        settlementReceiptId: `rcpt-bad-ver-${i}`,
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        actualModelVersion: badVer as string,
        actualCostCents: null,
        currency: null,
      });
      expect(badSettleVer.ok).toBe(false);
      if (!badSettleVer.ok) {
        expect(badSettleVer.httpStatus).toBe(400);
        expect(badSettleVer.error.code).toBe('VALIDATION_ERROR');
      }
    }

    // 3. Valid settleBudget writes positive cachedInputTokens (1200) + terminal actualModelVersion,
    //    zero cachedInputTokens (0), and null cachedInputTokens (null).
    const settle1Cmd = {
      operationId: 'op-settle-1',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-ledger-1',
      requestId: 'req-ledger-1',
      settlementReceiptId: 'rcpt-settle-1',
      inputTokens: 1500,
      outputTokens: 320,
      totalTokens: 1820,
      cachedInputTokens: 1200,
      actualModelVersion: 'gemini-4-neon-202612',
      actualCostCents: null,
      currency: null,
      runState: 'completed' as const,
    };
    const settle1 = await runtime.model.settleBudget(owner, settle1Cmd);
    expect(settle1.ok).toBe(true);
    if (!settle1.ok) throw new Error('expected settle1 ok');
    expect(settle1.data.ledgerEntry.cachedInputTokens).toBe(1200);
    expect(settle1.data.ledgerEntry.actualModelVersion).toBe('gemini-4-neon-202612');
    expect(settle1.data.ledgerEntry.modelVersion).toBe('gemini-4-neon-202612');
    // Pinned reservation snapshot fields MUST stay untouched.
    expect(settle1.data.ledgerEntry.configuredModelId).toBe('gemini-4-neon');
    expect(settle1.data.ledgerEntry.modelRevisionSnapshot).toBe('modelrev-1');

    // RunModelSnapshot also reflects terminal actualModelVersion while keeping configuredModelId & modelRevisionSnapshot immutable.
    const snap1 = await runtime.model.getRunModelSnapshot(owner, {
      runId: 'run-ledger-1',
    });
    expect(snap1.ok).toBe(true);
    if (snap1.ok) {
      expect(snap1.data.actualModelVersion).toBe('gemini-4-neon-202612');
      expect(snap1.data.configuredModelId).toBe('gemini-4-neon');
      expect(snap1.data.modelRevisionSnapshot).toBe('modelrev-1');
      expect(snap1.data.runState).toBe('completed');
    }

    // Same operationId replay with identical parameters succeeds; tampered cachedInputTokens or actualModelVersion -> 409!
    const settle1Replay = await runtime.model.settleBudget(owner, settle1Cmd);
    expect(settle1Replay.ok).toBe(true);
    if (settle1Replay.ok) {
      expect(settle1Replay.replayed).toBe(true);
      expect(settle1Replay.data.ledgerEntry.cachedInputTokens).toBe(1200);
    }

    const settle1TamperCache = await runtime.model.settleBudget(owner, {
      ...settle1Cmd,
      cachedInputTokens: 999,
    });
    expect(settle1TamperCache.ok).toBe(false);
    if (!settle1TamperCache.ok) {
      expect(settle1TamperCache.httpStatus).toBe(409);
      expect(settle1TamperCache.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    const settle1TamperModel = await runtime.model.settleBudget(owner, {
      ...settle1Cmd,
      actualModelVersion: 'grok-4.7',
    });
    expect(settle1TamperModel.ok).toBe(false);
    if (!settle1TamperModel.ok) {
      expect(settle1TamperModel.httpStatus).toBe(409);
      expect(settle1TamperModel.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    // New operationId with SAME settlementReceiptId: identical deduplicates, tampered cachedInputTokens or actualModelVersion -> 409!
    const settle1Dedupe = await runtime.model.settleBudget(owner, {
      ...settle1Cmd,
      operationId: 'op-settle-1-dedupe',
    });
    expect(settle1Dedupe.ok).toBe(true);
    if (settle1Dedupe.ok) {
      expect(settle1Dedupe.data.deduplicated).toBe(true);
    }

    const settle1ReceiptTamperCache = await runtime.model.settleBudget(owner, {
      ...settle1Cmd,
      operationId: 'op-settle-1-rcpt-tamper-cache',
      cachedInputTokens: 500,
    });
    expect(settle1ReceiptTamperCache.ok).toBe(false);
    if (!settle1ReceiptTamperCache.ok) {
      expect(settle1ReceiptTamperCache.httpStatus).toBe(409);
      expect(settle1ReceiptTamperCache.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    const settle1ReceiptTamperModel = await runtime.model.settleBudget(owner, {
      ...settle1Cmd,
      operationId: 'op-settle-1-rcpt-tamper-model',
      actualModelVersion: 'claude-opus-5-5',
    });
    expect(settle1ReceiptTamperModel.ok).toBe(false);
    if (!settle1ReceiptTamperModel.ok) {
      expect(settle1ReceiptTamperModel.httpStatus).toBe(409);
      expect(settle1ReceiptTamperModel.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    // Settle run 2 with cachedInputTokens: 0 and run 3 with cachedInputTokens: null.
    const settle2 = await runtime.model.settleBudget(owner, {
      operationId: 'op-settle-2',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-ledger-2',
      requestId: 'req-ledger-2',
      settlementReceiptId: 'rcpt-settle-2',
      inputTokens: 200,
      outputTokens: 80,
      totalTokens: 280,
      cachedInputTokens: 0,
      actualCostCents: null,
      currency: null,
    });
    expect(settle2.ok).toBe(true);

    const settle3 = await runtime.model.settleBudget(owner, {
      operationId: 'op-settle-3',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-ledger-3',
      requestId: 'req-ledger-3',
      settlementReceiptId: 'rcpt-settle-3',
      inputTokens: 300,
      outputTokens: 90,
      totalTokens: 390,
      cachedInputTokens: null,
      actualCostCents: null,
      currency: null,
    });
    expect(settle3.ok).toBe(true);

    // 4. recordUsageFromRun with cachedInputTokens: 640 (plus replay/tamper checks) & legacy entry omitting cachedInputTokens.
    const rec4Cmd = {
      operationId: 'op-rec-4',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-ledger-4',
      requestId: 'req-ledger-4',
      receiptId: 'rcpt-rec-4',
      modelRevisionSnapshot: 'modelrev-2',
      configuredModelId: 'claude-opus-5-5',
      actualExecutionChannel: 'byos_internal_self_use' as const,
      actualModelVersion: 'claude-opus-5-5',
      connectionId: 'conn-byos-agy',
      billingOwner: 'owner-ledger',
      inputTokens: 900,
      outputTokens: 100,
      totalTokens: 1000,
      cachedInputTokens: 640,
      costCents: null,
      currency: null,
    };
    const rec4 = await runtime.model.recordUsageFromRun(owner, rec4Cmd);
    expect(rec4.ok).toBe(true);
    if (rec4.ok) {
      expect(rec4.data.entry.cachedInputTokens).toBe(640);
    }

    const rec4Replay = await runtime.model.recordUsageFromRun(owner, rec4Cmd);
    expect(rec4Replay.ok && rec4Replay.replayed === true).toBe(true);

    const rec4TamperOp = await runtime.model.recordUsageFromRun(owner, {
      ...rec4Cmd,
      cachedInputTokens: 123,
    });
    expect(rec4TamperOp.ok).toBe(false);
    if (!rec4TamperOp.ok) {
      expect(rec4TamperOp.httpStatus).toBe(409);
      expect(rec4TamperOp.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    const rec4TamperReceipt = await runtime.model.recordUsageFromRun(owner, {
      ...rec4Cmd,
      operationId: 'op-rec-4-tamper-rcpt',
      cachedInputTokens: 123,
    });
    expect(rec4TamperReceipt.ok).toBe(false);
    if (!rec4TamperReceipt.ok) {
      expect(rec4TamperReceipt.httpStatus).toBe(409);
      expect(rec4TamperReceipt.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    const rec5Legacy = await runtime.model.recordUsageFromRun(owner, {
      operationId: 'op-rec-5-legacy',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-ledger-5',
      requestId: 'req-ledger-5',
      receiptId: 'rcpt-rec-5',
      modelRevisionSnapshot: 'modelrev-2',
      configuredModelId: 'claude-opus-5-5',
      actualExecutionChannel: 'byos_internal_self_use',
      actualModelVersion: 'claude-opus-5-5',
      connectionId: 'conn-byos-agy',
      billingOwner: 'owner-ledger',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      costCents: null,
      currency: null,
    });
    expect(rec5Legacy.ok).toBe(true);

    // Verify reconcileLateReceipt preserves cachedInputTokens instead of erasing it.
    const lateReconcile = await runtime.model.reconcileLateReceipt(owner, {
      operationId: 'op-reconcile-keep-cache',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-ledger',
      runId: 'run-ledger-1',
      requestId: 'req-ledger-1',
      receiptId: 'rcpt-late-keep-cache',
      costCents: null,
      currency: null,
    });
    expect(lateReconcile.ok).toBe(true);
    if (lateReconcile.ok) {
      expect(lateReconcile.data.entry.cachedInputTokens).toBe(1200);
    }

    // Verify GET /wb30/bots/:id/usage readback via router (`toPublicUsageEntry`) BEFORE restart.
    const window = relativeUsageWindow();
    const assertUsageReadback = async (
      targetRuntime: ReturnType<typeof createWb30Runtime>,
    ) => {
      const usageRes = await targetRuntime.dispatch({
        method: 'GET',
        pathname: `${WB30_ROUTE_PREFIX}/bots/bot-ledger/usage`,
        query: {
          from: window.from,
          to: window.to,
          space: 'project',
          projectId: 'proj-alpha',
        },
        actor: owner,
      });
      expect(usageRes.ok).toBe(true);
      if (!usageRes.ok) throw new Error('expected usageRes ok');
      const body = usageRes.data as BotUsageResult;
      const byReq = new Map(body.entries.map((e) => [e.requestId, e]));

      const e1 = byReq.get('req-ledger-1');
      expect(e1?.cachedInputTokens).toBe(1200);
      expect(e1?.actualModelVersion).toBe('gemini-4-neon-202612');
      expect(e1?.modelVersion).toBe('gemini-4-neon-202612');
      expect(e1?.configuredModelId).toBe('gemini-4-neon');
      expect(e1?.modelRevisionSnapshot).toBe('modelrev-1');

      expect(byReq.get('req-ledger-2')?.cachedInputTokens).toBe(0);
      expect(byReq.get('req-ledger-3')?.cachedInputTokens).toBeNull();
      expect(byReq.get('req-ledger-4')?.cachedInputTokens).toBe(640);

      // Legacy entry without cachedInputTokens omits the property completely.
      const e5 = byReq.get('req-ledger-5');
      expect(e5).toBeDefined();
      expect(Object.hasOwn(e5!, 'cachedInputTokens')).toBe(false);

      const snapAfter = await targetRuntime.model.getRunModelSnapshot(owner, {
        runId: 'run-ledger-1',
      });
      expect(snapAfter.ok).toBe(true);
      if (snapAfter.ok) {
        expect(snapAfter.data.actualModelVersion).toBe('gemini-4-neon-202612');
        expect(snapAfter.data.configuredModelId).toBe('gemini-4-neon');
        expect(snapAfter.data.modelRevisionSnapshot).toBe('modelrev-1');
      }
    };

    await assertUsageReadback(runtime);

    // 5. Cold-restart recovery via both file-backed stateFile and serializeSnapshot().
    runtime.flushSnapshot();
    const restartedFromDisk = createWb30Runtime({ stateFile });
    expect(restartedFromDisk.restoredFromSnapshot).toBe(true);
    await assertUsageReadback(restartedFromDisk);

    const restartedFromSnapshot = createWb30Runtime({
      snapshot: runtime.serializeSnapshot(),
    });
    expect(restartedFromSnapshot.restoredFromSnapshot).toBe(true);
    await assertUsageReadback(restartedFromSnapshot);
    expect(runtime.host.executor.realModelCalls).toBe(0);
  });

  it('supports zero-cent BYOS budget reservation across 5 rounds with tiny budgetCents=10, records unknownCostRequestIds, and defaults reserveForRun to 0 cents for byos_internal_self_use', async () => {
    const runtime = createWb30Runtime({ liveExecutor: createWave2LiveExecutorStub() });
    const owner = makeActor({ actorId: 'actor-byos-zero', role: 'owner' });
    runtime.host.grantActor(owner, { allowedProjectIds: ['proj-alpha'] });

    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-byos-agy',
      label: 'BYOS Agy',
      status: 'available',
      executionChannel: 'byos_internal_self_use',
      supportedModelIds: ['gemini-4-neon', 'claude-opus-5-5'],
      allowedBillingOwners: ['owner-byos', 'owner-byos-e2e'],
      supportedCurrencies: ['CNY', 'USD'],
    });
    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-offline-stub',
      label: 'Offline Stub',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['offline-stub-default', 'gemini-4-neon'],
      allowedBillingOwners: ['owner-stub-e2e'],
      supportedCurrencies: ['CNY', 'USD'],
    });

    // Part A: Direct 5-round reserveBudget(0) + settleBudget(null cost, actualModelVersion, cachedInputTokens) with budgetCents = 10.
    runtime.modelStore.seedOwnerBudget({
      tenantId: TENANT_MAIN,
      billingOwner: 'owner-byos',
      currency: 'CNY',
      limitCents: 10,
    });
    runtime.modelStore.seedBotModel({
      botId: 'bot-byos-tiny-budget',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      defaultModelId: 'gemini-4-neon',
      connectionId: 'conn-byos-agy',
      budgetCents: 10,
      currency: 'CNY',
      billingOwner: 'owner-byos',
      policyEpoch: owner.policyEpoch,
    });

    const expectedReqIds: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const reqId = `req-byos-round-${i}`;
      const runId = `run-byos-round-${i}`;
      expectedReqIds.push(reqId);

      const reserve = await runtime.model.reserveBudget(owner, {
        operationId: `op-byos-rsv-${i}`,
        space: PROJECT_A,
        expectedRevision: 'modelrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-byos-tiny-budget',
        runId,
        requestId: reqId,
        estimatedCostCents: 0,
        currency: 'CNY',
        actualExecutionChannel: 'byos_internal_self_use',
        actualModelVersion: 'gemini-4-neon',
      });
      expect(reserve.ok).toBe(true);
      if (!reserve.ok) throw new Error(`expected reserve ${i} ok`);
      expect(reserve.data.reservation.reservedCents).toBe(0);
      expect(reserve.data.ownerBudget.usedCents).toBe(0);
      expect(reserve.data.ownerBudget.remainingCents).toBe(10);

      const settle = await runtime.model.settleBudget(owner, {
        operationId: `op-byos-stl-${i}`,
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-byos-tiny-budget',
        runId,
        requestId: reqId,
        settlementReceiptId: `rcpt-byos-stl-${i}`,
        inputTokens: 1600,
        outputTokens: 400,
        totalTokens: 2000,
        cachedInputTokens: 1200,
        actualModelVersion: 'gemini-4-neon',
        actualCostCents: null,
        currency: null,
        runState: 'completed',
      });
      expect(settle.ok).toBe(true);
      if (!settle.ok) throw new Error(`expected settle ${i} ok`);
      expect(settle.data.ownerBudget.usedCents).toBe(0);
      expect(settle.data.ownerBudget.remainingCents).toBe(10);
      expect(settle.data.ledgerEntry.cachedInputTokens).toBe(1200);
      expect(settle.data.ledgerEntry.actualModelVersion).toBe('gemini-4-neon');
    }

    const window = relativeUsageWindow();
    const usageRes = await runtime.model.getBotUsage(owner, {
      botId: 'bot-byos-tiny-budget',
      from: window.from,
      to: window.to,
      space: PROJECT_A,
    });
    expect(usageRes.ok).toBe(true);
    if (!usageRes.ok) throw new Error('expected usageRes ok');
    expect(usageRes.data.entries).toHaveLength(5);
    expect(usageRes.data.knownCostCentsByCurrency).toEqual({});
    expect(usageRes.data.unknownCostRequestIds).toEqual(expectedReqIds);
    for (const entry of usageRes.data.entries) {
      expect(entry.actualExecutionChannel).toBe('byos_internal_self_use');
      expect(entry.actualModelVersion).toBe('gemini-4-neon');
      expect(entry.cachedInputTokens).toBe(1200);
      expect(entry.costCents).toBeNull();
      expect(entry.currency).toBeNull();
    }

    // Part B: End-to-end Wb30Runtime `reserveForRun` defaults estimatedCostCents = 0 for byos_internal_self_use,
    //         while preserving default 10-cent reservation for offline-stub!
    runtime.directoryStore.seedBot({
      botId: 'bot-byos-e2e',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      allowedSpaces: [PROJECT_A],
      name: 'BYOS Runtime Bot',
      responsibility: 'Verify zero-cent reserveForRun',
      systemPrompt: 'Verify zero-cent reserveForRun.',
      defaultModelId: 'gemini-4-neon',
      lifecycle: 'active',
      runtime: 'idle',
      botRevision: 'botrev-1',
      modelRevision: 'modelrev-1',
      policyEpoch: owner.policyEpoch,
    });
    runtime.roleStore.seedRole({
      botId: 'bot-byos-e2e',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      allowedSpaces: [PROJECT_A],
      botVersion: 1,
      botRevision: 'botrev-1',
      name: 'BYOS Runtime Bot',
      description: 'Verify zero-cent reserveForRun',
      instruction: 'Verify zero-cent reserveForRun.',
      roleLabel: 'BYOS Runtime Bot',
      policyEpoch: owner.policyEpoch,
      createdByActorId: owner.actorId,
    });
    runtime.modelStore.seedBotModel({
      botId: 'bot-byos-e2e',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      defaultModelId: 'gemini-4-neon',
      connectionId: 'conn-byos-agy',
      budgetCents: 10,
      currency: 'CNY',
      billingOwner: 'owner-byos-e2e',
      policyEpoch: owner.policyEpoch,
    });

    // Three consecutive conversations with budgetCents = 10 all succeed because BYOS reserves 0 cents.
    for (let i = 1; i <= 3; i += 1) {
      const convRes = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: `op-byos-e2e-conv-${i}`,
          space: PROJECT_A,
          expectedRevision: null,
          expectedPolicyEpoch: owner.policyEpoch,
          botId: 'bot-byos-e2e',
          draftId: `draft-byos-e2e-${i}`,
          firstMessage: {
            text: `BYOS zero-cent turn ${i}`,
            attachmentIds: [],
            quoteRefs: [],
          },
          modelRevision: 'modelrev-1',
        },
      });
      if (!convRes.ok) {
        throw new Error(`expected BYOS conv ${i} ok: ${JSON.stringify(convRes)}`);
      }
      expect(convRes.ok).toBe(true);
      const convData = convRes.data as { runId: string; requestId: string };
      const resv = await runtime.modelStore.getBudgetReservationByRequest(
        TENANT_MAIN,
        convData.requestId,
      );
      expect(resv).not.toBeNull();
      expect(resv?.reservedCents).toBe(0);
      // Wave 2 ThreadService commits live BYOS runs atomically: all 4 views MUST agree 100% (0 split!).
      expect(resv?.actualExecutionChannel).toBe('byos_internal_self_use');
      expect(resv?.actualModelVersion).toBe('gemini-4-neon');

      const snap = await runtime.modelStore.getRunSnapshot(
        TENANT_MAIN,
        convData.runId,
      );
      expect(snap?.actualExecutionChannel).toBe('byos_internal_self_use');
      expect(snap?.actualModelVersion).toBe('gemini-4-neon');

      const ledgerEntry = await runtime.modelStore.getUsageEntryByRequest(
        TENANT_MAIN,
        convData.requestId,
      );
      expect(ledgerEntry?.actualExecutionChannel).toBe('byos_internal_self_use');
      expect(ledgerEntry?.actualModelVersion).toBe('gemini-4-neon');

      const runRes = await runtime.dispatch({
        method: 'GET',
        pathname: `${WB30_ROUTE_PREFIX}/runs/${convData.runId}`,
        actor: owner,
      });
      expect(runRes.ok).toBe(true);
      if (runRes.ok) {
        const runView = runRes.data as { actualExecutionChannel: string };
        expect(runView.actualExecutionChannel).toBe('byos_internal_self_use');
      }
    }

    const byosE2eUsage = await runtime.dispatch({
      method: 'GET',
      pathname: `${WB30_ROUTE_PREFIX}/bots/bot-byos-e2e/usage`,
      query: {
        from: window.from,
        to: window.to,
        space: 'project',
        projectId: 'proj-alpha',
      },
      actor: owner,
    });
    expect(byosE2eUsage.ok).toBe(true);
    if (byosE2eUsage.ok) {
      const body = byosE2eUsage.data as BotUsageResult;
      expect(body.entries).toHaveLength(3);
      for (const entry of body.entries) {
        expect(entry.actualExecutionChannel).toBe('byos_internal_self_use');
        expect(entry.actualModelVersion).toBe('gemini-4-neon');
      }
    }

    const byosSummary = await runtime.model.getBillingOwnerBudgetSummary(owner, {
      billingOwner: 'owner-byos-e2e',
      currency: 'CNY',
      space: PROJECT_A,
    });
    expect(byosSummary.ok).toBe(true);
    if (byosSummary.ok) {
      expect(byosSummary.data.usedCents).toBe(0);
      expect(byosSummary.data.activeReservationCount).toBe(3);
    }

    // Sibling offline-stub bot with budgetCents = 10 still reserves 10 cents on turn 1 and rejects turn 2.
    runtime.directoryStore.seedBot({
      botId: 'bot-stub-e2e',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      allowedSpaces: [PROJECT_A],
      name: 'Stub Runtime Bot',
      responsibility: 'Verify offline-stub default reserve unchanged',
      systemPrompt: 'Verify offline-stub default reserve unchanged.',
      defaultModelId: 'offline-stub-default',
      lifecycle: 'active',
      runtime: 'idle',
      botRevision: 'botrev-1',
      modelRevision: 'modelrev-1',
      policyEpoch: owner.policyEpoch,
    });
    runtime.roleStore.seedRole({
      botId: 'bot-stub-e2e',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      allowedSpaces: [PROJECT_A],
      botVersion: 1,
      botRevision: 'botrev-1',
      name: 'Stub Runtime Bot',
      description: 'Verify offline-stub default reserve unchanged',
      instruction: 'Verify offline-stub default reserve unchanged.',
      roleLabel: 'Stub Runtime Bot',
      policyEpoch: owner.policyEpoch,
      createdByActorId: owner.actorId,
    });
    runtime.modelStore.seedBotModel({
      botId: 'bot-stub-e2e',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      defaultModelId: 'offline-stub-default',
      connectionId: 'conn-offline-stub',
      budgetCents: 10,
      currency: 'CNY',
      billingOwner: 'owner-stub-e2e',
      policyEpoch: owner.policyEpoch,
    });

    const stubConv1 = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-stub-e2e-conv-1',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-stub-e2e',
        draftId: 'draft-stub-e2e-1',
        firstMessage: {
          text: 'Offline stub turn 1',
          attachmentIds: [],
          quoteRefs: [],
        },
        modelRevision: 'modelrev-1',
      },
    });
    expect(stubConv1.ok).toBe(true);
    if (stubConv1.ok) {
      const stubData = stubConv1.data as { requestId: string };
      const stubResv = await runtime.modelStore.getBudgetReservationByRequest(
        TENANT_MAIN,
        stubData.requestId,
      );
      expect(stubResv?.reservedCents).toBe(10);
      expect(stubResv?.actualExecutionChannel).toBe('offline-stub');
    }

    const stubConv2 = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-stub-e2e-conv-2',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-stub-e2e',
        draftId: 'draft-stub-e2e-2',
        firstMessage: {
          text: 'Offline stub turn 2 exceeds 10-cent budget',
          attachmentIds: [],
          quoteRefs: [],
        },
        modelRevision: 'modelrev-1',
      },
    });
    expect(stubConv2.ok).toBe(false);
    if (!stubConv2.ok) {
      expect(stubConv2.httpStatus).toBe(422);
      expect(stubConv2.error.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(stubConv2.error.details?.reason).toBe('budget_exceeded');
    }
    expect(runtime.host.executor.realModelCalls).toBe(0);
  });

  it('pins B07 createBot and copyBot default connection to conn-offline-stub even when conn-byos-agy sorts first, and locks route count at 47', async () => {
    const runtime = createWb30Runtime();
    const owner = makeActor({ actorId: 'actor-b07', role: 'owner' });
    runtime.host.grantActor(owner, { allowedProjectIds: ['proj-alpha', 'proj-beta'] });

    // Seed BOTH conn-byos-agy ('conn-byos-agy' < 'conn-offline-stub') and conn-offline-stub.
    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-byos-agy',
      label: 'BYOS Agy',
      status: 'available',
      executionChannel: 'byos_internal_self_use',
      supportedModelIds: ['gemini-4-neon', 'claude-opus-5-5'],
      allowedBillingOwners: ['owner_personal', 'team_project'],
      supportedCurrencies: ['CNY', 'USD'],
    });
    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-offline-stub',
      label: 'Offline Stub',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['gemini-4-neon', 'offline-stub-default'],
      allowedBillingOwners: ['owner_personal', 'team_project'],
      supportedCurrencies: ['CNY', 'USD'],
    });

    // Confirm lexicographical ordering puts conn-byos-agy BEFORE conn-offline-stub.
    const listedConns = await runtime.modelStore.listConnections(TENANT_MAIN);
    expect(listedConns.map((c) => c.connectionId)).toEqual([
      'conn-byos-agy',
      'conn-offline-stub',
    ]);

    // 1. B07 POST /wb30/bots MUST bind new bot to conn-offline-stub (NOT conn-byos-agy!).
    const createRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/bots`,
      actor: owner,
      body: {
        operationId: 'op-b07-create-default-stub',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        mode: 'blank',
        config: {
          name: 'B07 Default Stub Bot',
          responsibility: 'Verify default connection stays conn-offline-stub',
          systemPrompt: 'You are a test bot.',
          outputFormat: 'concise',
        },
      },
    });
    expect(createRes.ok).toBe(true);
    if (!createRes.ok) throw new Error('expected createRes ok');
    const createdBot = (
      createRes.data as { bot: { botId: string; botRevision: string } }
    ).bot;

    const createdModel = await runtime.model.getBotModel(owner, {
      botId: createdBot.botId,
      space: PROJECT_A,
    });
    expect(createdModel.ok).toBe(true);
    if (!createdModel.ok) throw new Error('expected createdModel ok');
    expect(createdModel.data.connectionId).toBe('conn-offline-stub');
    expect(createdModel.data.executionChannel).toBe('offline-stub');
    expect(
      createdModel.data.availableConnections?.map((c) => c.connectionId),
    ).toEqual(['conn-byos-agy', 'conn-offline-stub']);

    // 2. B07 POST /wb30/bots/:id/copy MUST ALSO bind copied bot to conn-offline-stub!
    const copyRes = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/bots/${createdBot.botId}/copy`,
      actor: owner,
      body: {
        operationId: 'op-b07-copy-default-stub',
        space: PROJECT_A,
        expectedRevision: createdBot.botRevision,
        expectedPolicyEpoch: owner.policyEpoch,
        targetSpace: PROJECT_B,
        name: 'B07 Copied Default Stub Bot',
        inheritance: 'structure_only',
      },
    });
    expect(copyRes.ok).toBe(true);
    if (!copyRes.ok) throw new Error('expected copyRes ok');
    const copiedBot = (copyRes.data as { bot: { botId: string } }).bot;

    const copiedModel = await runtime.model.getBotModel(owner, {
      botId: copiedBot.botId,
      space: PROJECT_B,
    });
    expect(copiedModel.ok).toBe(true);
    if (!copiedModel.ok) throw new Error('expected copiedModel ok');
    expect(copiedModel.data.connectionId).toBe('conn-offline-stub');
    expect(copiedModel.data.executionChannel).toBe('offline-stub');

    // 3. Route count lock strictly stays at 47.
    expect(runtime.listRoutes()).toHaveLength(47);
    expect(runtime.host.executor.realModelCalls).toBe(0);
  });

  it('deduplicates omitted optional fields on same-receipt replay across settleBudget & recordUsageFromRun while rejecting explicit conflicts and supports dotted model versions (PR49-N-01/G-02/N-05)', async () => {
    const runtime = createWb30Runtime();
    const owner = makeActor({ actorId: 'actor-replay-omit', role: 'owner' });
    runtime.host.grantActor(owner, { allowedProjectIds: ['proj-alpha'] });

    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-byos-multi',
      label: 'BYOS Multi',
      status: 'available',
      executionChannel: 'byos_internal_self_use',
      supportedModelIds: ['gemini-4-neon', 'grok-4.7', 'gpt-6.3-astra', 'claude-opus-5.5'],
      allowedBillingOwners: ['owner-replay'],
      supportedCurrencies: ['CNY', 'USD'],
    });
    runtime.modelStore.seedBotModel({
      botId: 'bot-replay',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      defaultModelId: 'gemini-4-neon',
      connectionId: 'conn-byos-multi',
      budgetCents: 1_000,
      currency: 'CNY',
      billingOwner: 'owner-replay',
      policyEpoch: owner.policyEpoch,
    });

    // Reserve runs for (1) positive cachedInputTokens=1200 + terminal model, (2) cachedInputTokens=0,
    // and (3..5) dotted model versions (grok-4.7, gpt-6.3-astra, claude-opus-5.5).
    for (const idx of [1, 2, 3, 4, 5]) {
      const rsv = await runtime.model.reserveBudget(owner, {
        operationId: `op-omit-rsv-${idx}`,
        space: PROJECT_A,
        expectedRevision: 'modelrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-replay',
        runId: `run-omit-${idx}`,
        requestId: `req-omit-${idx}`,
        estimatedCostCents: 0,
        currency: 'CNY',
        actualExecutionChannel: 'byos_internal_self_use',
        actualModelVersion: 'gemini-4-neon',
      });
      expect(rsv.ok).toBe(true);
    }

    // 1. Settle run 1 with cachedInputTokens=1200 & actualModelVersion='gemini-4-neon-202612' (null cost).
    const firstSettle = await runtime.model.settleBudget(owner, {
      operationId: 'op-omit-s1',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-replay',
      runId: 'run-omit-1',
      requestId: 'req-omit-1',
      settlementReceiptId: 'rcpt-omit-1',
      inputTokens: 1500,
      outputTokens: 300,
      totalTokens: 1800,
      cachedInputTokens: 1200,
      actualModelVersion: 'gemini-4-neon-202612',
      actualCostCents: null,
      currency: null,
    });
    expect(firstSettle.ok).toBe(true);

    // Second amending receipt rcpt-omit-2 adds verified cost while OMITTING optional cachedInputTokens & actualModelVersion.
    const amendCmd = {
      operationId: 'op-omit-s2',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-replay',
      runId: 'run-omit-1',
      requestId: 'req-omit-1',
      settlementReceiptId: 'rcpt-omit-2',
      inputTokens: 1500,
      outputTokens: 300,
      totalTokens: 1800,
      actualCostCents: 20,
      currency: 'CNY',
    };
    const amendRes = await runtime.model.settleBudget(owner, amendCmd);
    expect(amendRes.ok).toBe(true);
    if (amendRes.ok) {
      expect(amendRes.data.corrected).toBe(true);
      expect(amendRes.data.ledgerEntry.cachedInputTokens).toBe(1200);
      expect(amendRes.data.ledgerEntry.actualModelVersion).toBe('gemini-4-neon-202612');
    }

    // Replaying identical rcpt-omit-2 under a NEW operationId (omitting optional fields) MUST deduplicate 200!
    const amendRetry = await runtime.model.settleBudget(owner, {
      ...amendCmd,
      operationId: 'op-omit-s2-retry',
    });
    expect(amendRetry.ok).toBe(true);
    if (amendRetry.ok) {
      expect(amendRetry.httpStatus).toBe(200);
      expect(amendRetry.data.deduplicated).toBe(true);
      expect(amendRetry.data.ledgerEntry.cachedInputTokens).toBe(1200);
      expect(amendRetry.data.ledgerEntry.actualModelVersion).toBe('gemini-4-neon-202612');
    }

    // Explicit conflicting actualModelVersion on rcpt-omit-2 still MUST fail with 409!
    const amendConflictModel = await runtime.model.settleBudget(owner, {
      ...amendCmd,
      operationId: 'op-omit-s2-conflict-model',
      actualModelVersion: 'grok-4.7',
    });
    expect(amendConflictModel.ok).toBe(false);
    if (!amendConflictModel.ok) {
      expect(amendConflictModel.httpStatus).toBe(409);
      expect(amendConflictModel.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    // 2. Settle run 2 with cachedInputTokens=0, amend omitting cachedInputTokens, retry dedupes 200,
    //    while explicit cachedInputTokens=null against stored 0 MUST return 409!
    const zeroSettle1 = await runtime.model.settleBudget(owner, {
      operationId: 'op-zero-s1',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-replay',
      runId: 'run-omit-2',
      requestId: 'req-omit-2',
      settlementReceiptId: 'rcpt-zero-1',
      inputTokens: 200,
      outputTokens: 50,
      totalTokens: 250,
      cachedInputTokens: 0,
      actualCostCents: null,
      currency: null,
    });
    expect(zeroSettle1.ok).toBe(true);

    const zeroAmendCmd = {
      operationId: 'op-zero-s2',
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-replay',
      runId: 'run-omit-2',
      requestId: 'req-omit-2',
      settlementReceiptId: 'rcpt-zero-2',
      inputTokens: 200,
      outputTokens: 50,
      totalTokens: 250,
      actualCostCents: 15,
      currency: 'CNY',
    };
    const zeroAmend = await runtime.model.settleBudget(owner, zeroAmendCmd);
    expect(zeroAmend.ok).toBe(true);

    const zeroAmendRetry = await runtime.model.settleBudget(owner, {
      ...zeroAmendCmd,
      operationId: 'op-zero-s2-retry',
    });
    expect(zeroAmendRetry.ok).toBe(true);
    if (zeroAmendRetry.ok) {
      expect(zeroAmendRetry.httpStatus).toBe(200);
      expect(zeroAmendRetry.data.deduplicated).toBe(true);
      expect(zeroAmendRetry.data.ledgerEntry.cachedInputTokens).toBe(0);
    }

    const zeroConflictNull = await runtime.model.settleBudget(owner, {
      ...zeroAmendCmd,
      operationId: 'op-zero-s2-conflict-null',
      cachedInputTokens: null,
    });
    expect(zeroConflictNull.ok).toBe(false);
    if (!zeroConflictNull.ok) {
      expect(zeroConflictNull.httpStatus).toBe(409);
      expect(zeroConflictNull.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    // 3. recordUsageFromRun with cachedInputTokens=640: new operationId + same receiptId omitting cachedInputTokens -> 200 dedupe;
    //    explicit conflicting value -> 409.
    const recBase = {
      space: PROJECT_A,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-replay',
      runId: 'run-rec-omit',
      requestId: 'req-rec-omit',
      receiptId: 'rcpt-rec-omit-1',
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'gemini-4-neon',
      actualExecutionChannel: 'byos_internal_self_use' as const,
      actualModelVersion: 'gemini-4-neon',
      connectionId: 'conn-byos-multi',
      billingOwner: 'owner-replay',
      inputTokens: 800,
      outputTokens: 200,
      totalTokens: 1000,
      costCents: null,
      currency: null,
    };
    const rec1 = await runtime.model.recordUsageFromRun(owner, {
      ...recBase,
      operationId: 'op-rec-omit-1',
      cachedInputTokens: 640,
    });
    expect(rec1.ok).toBe(true);

    const recOmitRetry = await runtime.model.recordUsageFromRun(owner, {
      ...recBase,
      operationId: 'op-rec-omit-1-retry',
    });
    expect(recOmitRetry.ok).toBe(true);
    if (recOmitRetry.ok) {
      expect(recOmitRetry.httpStatus).toBe(200);
      expect(recOmitRetry.data.deduplicated).toBe(true);
      expect(recOmitRetry.data.entry.cachedInputTokens).toBe(640);
    }

    const recConflictNull = await runtime.model.recordUsageFromRun(owner, {
      ...recBase,
      operationId: 'op-rec-omit-1-conflict',
      cachedInputTokens: null,
    });
    expect(recConflictNull.ok).toBe(false);
    if (!recConflictNull.ok) {
      expect(recConflictNull.httpStatus).toBe(409);
      expect(recConflictNull.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    // 4. Dotted model versions (grok-4.7, gpt-6.3-astra, claude-opus-5.5) settle & read back cleanly.
    const dottedModels = [
      { idx: 3, model: 'grok-4.7' },
      { idx: 4, model: 'gpt-6.3-astra' },
      { idx: 5, model: 'claude-opus-5.5' },
    ];
    for (const item of dottedModels) {
      const res = await runtime.model.settleBudget(owner, {
        operationId: `op-dotted-${item.idx}`,
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-replay',
        runId: `run-omit-${item.idx}`,
        requestId: `req-omit-${item.idx}`,
        settlementReceiptId: `rcpt-dotted-${item.idx}`,
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cachedInputTokens: 40,
        actualModelVersion: item.model,
        actualCostCents: null,
        currency: null,
      });
      expect(res.ok).toBe(true);
    }
    const win = relativeUsageWindow();
    const usageAfter = await runtime.model.getBotUsage(owner, {
      botId: 'bot-replay',
      from: win.from,
      to: win.to,
      space: PROJECT_A,
    });
    expect(usageAfter.ok).toBe(true);
    if (usageAfter.ok) {
      const byReq = new Map(usageAfter.data.entries.map((e) => [e.requestId, e]));
      expect(byReq.get('req-omit-3')?.actualModelVersion).toBe('grok-4.7');
      expect(byReq.get('req-omit-4')?.actualModelVersion).toBe('gpt-6.3-astra');
      expect(byReq.get('req-omit-5')?.actualModelVersion).toBe('claude-opus-5.5');
    }
  });

  it('enforces space authorization in B07 default connection selection without overwriting operator-restricted/disabled conn-offline-stub (PR49-N-02/G-03)', async () => {
    const runtime = createWb30Runtime();
    const owner = makeActor({ actorId: 'actor-b07-space', role: 'owner' });
    runtime.host.grantActor(owner, { allowedProjectIds: ['proj-alpha', 'proj-beta'] });

    // conn-offline-stub is restricted to PROJECT_A ONLY; conn-project-b is authorized for PROJECT_B.
    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-offline-stub',
      label: 'Project A Offline Stub',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['gemini-4-neon', 'offline-stub-default'],
      allowedBillingOwners: ['team_project'],
      supportedCurrencies: ['CNY'],
      allowedSpaces: [PROJECT_A],
    });
    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-project-b',
      label: 'Project B Connection',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['gemini-4-neon', 'offline-stub-default'],
      allowedBillingOwners: ['team_project'],
      supportedCurrencies: ['CNY'],
      allowedSpaces: [PROJECT_B],
    });

    // 1. Creating a B07 bot in PROJECT_B MUST select conn-project-b (NOT unauthorized conn-offline-stub).
    const createB = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/bots`,
      actor: owner,
      body: {
        operationId: 'op-b07-space-create-b',
        space: PROJECT_B,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        mode: 'blank',
        config: {
          name: 'Project B Bot',
          responsibility: 'Verify space-scoped default connection',
          systemPrompt: 'Project B prompt.',
          outputFormat: 'concise',
        },
      },
    });
    expect(createB.ok).toBe(true);
    if (!createB.ok) throw new Error('expected createB ok');
    const botB = (createB.data as { bot: { botId: string; botRevision: string } }).bot;

    const modelB = await runtime.model.getBotModel(owner, {
      botId: botB.botId,
      space: PROJECT_B,
    });
    expect(modelB.ok).toBe(true);
    if (!modelB.ok) throw new Error('expected modelB ok');
    expect(modelB.data.connectionId).toBe('conn-project-b');
    expect(modelB.data.availableConnections?.map((c) => c.connectionId)).toEqual([
      'conn-project-b',
    ]);

    // PATCH /wb30/bots/:newId/model (updating budget) MUST succeed 200 (NOT 403 unauthorized connection!).
    const patchB = await runtime.dispatch({
      method: 'PATCH',
      pathname: `${WB30_ROUTE_PREFIX}/bots/${botB.botId}/model`,
      actor: owner,
      body: {
        operationId: 'op-b07-space-patch-b',
        space: PROJECT_B,
        expectedRevision: modelB.data.modelRevision,
        expectedPolicyEpoch: owner.policyEpoch,
        expectedModelRevision: modelB.data.modelRevision,
        defaultModelId: modelB.data.defaultModelId,
        connectionId: modelB.data.connectionId,
        budgetCents: 2_500,
        currency: modelB.data.currency,
        billingOwner: modelB.data.billingOwner,
        unavailablePolicyId: modelB.data.unavailablePolicyId,
      },
    });
    expect(patchB.ok).toBe(true);
    if (patchB.ok) {
      expect(patchB.httpStatus).toBe(200);
    }

    // 2. Copying a PROJECT_A bot into PROJECT_B MUST ALSO bind conn-project-b, and NEVER mutate conn-offline-stub.
    const createA = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/bots`,
      actor: owner,
      body: {
        operationId: 'op-b07-space-create-a',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        mode: 'blank',
        config: {
          name: 'Project A Bot',
          responsibility: 'Source bot for cross-space copy',
          systemPrompt: 'Project A prompt.',
          outputFormat: 'concise',
        },
      },
    });
    expect(createA.ok).toBe(true);
    if (!createA.ok) throw new Error('expected createA ok');
    const botA = (createA.data as { bot: { botId: string; botRevision: string } }).bot;

    const copyToB = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/bots/${botA.botId}/copy`,
      actor: owner,
      body: {
        operationId: 'op-b07-space-copy-to-b',
        space: PROJECT_A,
        expectedRevision: botA.botRevision,
        expectedPolicyEpoch: owner.policyEpoch,
        targetSpace: PROJECT_B,
        name: 'Copied Into Project B',
        inheritance: 'structure_only',
      },
    });
    expect(copyToB.ok).toBe(true);
    if (!copyToB.ok) throw new Error('expected copyToB ok');
    const copiedB = (copyToB.data as { bot: { botId: string } }).bot;

    const copiedModelB = await runtime.model.getBotModel(owner, {
      botId: copiedB.botId,
      space: PROJECT_B,
    });
    expect(copiedModelB.ok).toBe(true);
    if (!copiedModelB.ok) throw new Error('expected copiedModelB ok');
    expect(copiedModelB.data.connectionId).toBe('conn-project-b');

    // 3. When conn-offline-stub is operator-disabled and NO connection is allowed in PERSONAL_SPACE,
    //    both B07 createBot AND copyBot into PERSONAL_SPACE MUST:
    //    (a) never overwrite/resurrect conn-offline-stub;
    //    (b) unconditionally seed the model partition with connectionId = 'conn-unassigned' so
    //        GET /model (200 unavailable/connection_not_found/executionChannel=null) & GET /usage (200) work;
    //    (c) Fail-Closed with 422 CAPABILITY_UNSUPPORTED (connection_unavailable) on POST /conversations once active;
    //    (d) recover cleanly via PATCH /model (200) once an authorized connection is later registered.
    runtime.modelStore.setConnectionStatus(
      TENANT_MAIN,
      'conn-offline-stub',
      'unavailable',
      'operator_disabled',
    );
    const createPersonal = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/bots`,
      actor: owner,
      body: {
        operationId: 'op-b07-space-create-personal',
        space: PERSONAL_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        mode: 'blank',
        config: {
          name: 'Personal Bot No Conn',
          responsibility: 'Verify disabled stub is not resurrected and model partition stays fail-closed',
          systemPrompt: 'Personal prompt.',
          outputFormat: 'concise',
        },
      },
    });
    expect(createPersonal.ok).toBe(true);
    if (!createPersonal.ok) throw new Error('expected createPersonal ok');
    const createdPersonalBot = (
      createPersonal.data as { bot: { botId: string; botRevision: string } }
    ).bot;

    const copyPersonal = await runtime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/bots/${botA.botId}/copy`,
      actor: owner,
      body: {
        operationId: 'op-b07-space-copy-personal',
        space: PROJECT_A,
        expectedRevision: botA.botRevision,
        expectedPolicyEpoch: owner.policyEpoch,
        targetSpace: PERSONAL_SPACE,
        name: 'Copied Personal Bot No Conn',
        inheritance: 'structure_only',
      },
    });
    expect(copyPersonal.ok).toBe(true);
    if (!copyPersonal.ok) throw new Error('expected copyPersonal ok');
    const copiedPersonalBot = (copyPersonal.data as { bot: { botId: string } }).bot;

    // Disabled & restricted conn-offline-stub MUST stay untouched.
    const stubAfter = await runtime.modelStore.getConnection(
      TENANT_MAIN,
      'conn-offline-stub',
    );
    expect(stubAfter?.status).toBe('unavailable');
    expect(stubAfter?.unavailableReason).toBe('operator_disabled');
    expect(stubAfter?.allowedSpaces).toEqual([PROJECT_A]);

    const personalWindow = relativeUsageWindow();
    for (const [label, targetBotId] of [
      ['created', createdPersonalBot.botId],
      ['copied', copiedPersonalBot.botId],
    ] as const) {
      // (b) GET /model & GET /usage MUST return 200 (never 404 bricking!)
      const getModelRes = await runtime.dispatch({
        method: 'GET',
        pathname: `${WB30_ROUTE_PREFIX}/bots/${targetBotId}/model`,
        query: { space: 'personal' },
        actor: owner,
      });
      expect(getModelRes.ok).toBe(true);
      if (!getModelRes.ok) throw new Error(`expected ${label} GET /model ok`);
      expect(getModelRes.httpStatus).toBe(200);
      const modelDto = getModelRes.data as ModelConfigResult;
      expect(modelDto.connectionId).toBe('conn-unassigned');
      expect(modelDto.connectionStatus).toBe('unavailable');
      expect(modelDto.connectionStatusReason).toBe('connection_not_found');
      expect(modelDto.executionChannel).toBeNull();
      expect(modelDto.availableConnections).toEqual([]);
      expect(modelDto.billingOwner).toBe('owner_personal');

      const getUsageRes = await runtime.dispatch({
        method: 'GET',
        pathname: `${WB30_ROUTE_PREFIX}/bots/${targetBotId}/usage`,
        query: {
          from: personalWindow.from,
          to: personalWindow.to,
          space: 'personal',
        },
        actor: owner,
      });
      expect(getUsageRes.ok).toBe(true);
      if (getUsageRes.ok) {
        expect(getUsageRes.httpStatus).toBe(200);
      }

      // (c) Activate bot and send POST /conversations -> MUST Fail-Closed 422 (never 201 Fail-Open!).
      const dirRec = await runtime.directoryStore.getBot(TENANT_MAIN, targetBotId);
      expect(dirRec).not.toBeNull();
      await runtime.directoryStore.saveBot(
        Object.freeze({
          ...dirRec!,
          lifecycle: 'active',
          runtime: 'idle',
        }),
      );
      const blockedConv = await runtime.dispatch({
        method: 'POST',
        pathname: `${WB30_ROUTE_PREFIX}/conversations`,
        actor: owner,
        body: {
          operationId: `op-unassigned-conv-${label}`,
          space: PERSONAL_SPACE,
          expectedRevision: null,
          expectedPolicyEpoch: owner.policyEpoch,
          botId: targetBotId,
          draftId: `draft-unassigned-${label}`,
          firstMessage: {
            text: `Fail-closed check for ${label} unassigned bot`,
            attachmentIds: [],
            quoteRefs: [],
          },
          modelRevision: modelDto.modelRevision,
        },
      });
      expect(blockedConv.ok).toBe(false);
      if (!blockedConv.ok) {
        expect(blockedConv.httpStatus).toBe(422);
        expect(blockedConv.error.code).toBe('CAPABILITY_UNSUPPORTED');
        expect(blockedConv.error.details?.reason).toBe('connection_unavailable');
        expect(blockedConv.error.details?.silentFallbackBlocked).toBe(true);
      }
    }

    // (d) Once operator registers an authorized connection for PERSONAL_SPACE, PATCH /model recovers both bots to 200!
    runtime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-personal-stub',
      label: 'Personal Stub',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['gemini-4-neon', 'offline-stub-default'],
      allowedBillingOwners: ['owner_personal'],
      supportedCurrencies: ['CNY'],
      allowedSpaces: [PERSONAL_SPACE],
    });

    for (const [label, targetBotId] of [
      ['created', createdPersonalBot.botId],
      ['copied', copiedPersonalBot.botId],
    ] as const) {
      const recoverPatch = await runtime.dispatch({
        method: 'PATCH',
        pathname: `${WB30_ROUTE_PREFIX}/bots/${targetBotId}/model`,
        actor: owner,
        body: {
          operationId: `op-recover-personal-${label}`,
          space: PERSONAL_SPACE,
          expectedRevision: 'modelrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          expectedModelRevision: 'modelrev-1',
          defaultModelId: 'offline-stub-default',
          connectionId: 'conn-personal-stub',
          budgetCents: 3_000,
          currency: 'CNY',
          billingOwner: 'owner_personal',
          unavailablePolicyId: 'ask',
        },
      });
      expect(recoverPatch.ok).toBe(true);
      if (recoverPatch.ok) {
        expect(recoverPatch.httpStatus).toBe(200);
      }
      const afterRecover = await runtime.model.getBotModel(owner, {
        botId: targetBotId,
        space: PERSONAL_SPACE,
      });
      expect(afterRecover.ok).toBe(true);
      if (afterRecover.ok) {
        expect(afterRecover.data.connectionId).toBe('conn-personal-stub');
        expect(afterRecover.data.connectionStatus).toBe('available');
        expect(afterRecover.data.modelRevision).toBe('modelrev-2');
      }
    }
  });

  it('respects custom estimateRunCostCents callback over zero-cent BYOS default and fails closed (422) when BYOS connection is unavailable (PR49-G-01/N-05)', async () => {
    const customRuntime = createWb30Runtime({
      estimateRunCostCents: () => 7,
      liveExecutor: createWave2LiveExecutorStub(),
    });
    const owner = makeActor({ actorId: 'actor-custom-est', role: 'owner' });
    customRuntime.host.grantActor(owner, { allowedProjectIds: ['proj-alpha'] });

    customRuntime.modelStore.seedConnection({
      tenantId: TENANT_MAIN,
      connectionId: 'conn-byos-agy',
      label: 'BYOS Agy',
      status: 'available',
      executionChannel: 'byos_internal_self_use',
      supportedModelIds: ['gemini-4-neon'],
      allowedBillingOwners: ['owner-custom-est'],
      supportedCurrencies: ['CNY'],
    });
    customRuntime.directoryStore.seedBot({
      botId: 'bot-custom-est',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      allowedSpaces: [PROJECT_A],
      name: 'Custom Est BYOS Bot',
      responsibility: 'Verify custom estimateRunCostCents priority',
      systemPrompt: 'Custom est prompt.',
      defaultModelId: 'gemini-4-neon',
      lifecycle: 'active',
      runtime: 'idle',
      botRevision: 'botrev-1',
      modelRevision: 'modelrev-1',
      policyEpoch: owner.policyEpoch,
    });
    customRuntime.roleStore.seedRole({
      botId: 'bot-custom-est',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      allowedSpaces: [PROJECT_A],
      botVersion: 1,
      botRevision: 'botrev-1',
      name: 'Custom Est BYOS Bot',
      description: 'Verify custom estimateRunCostCents priority',
      instruction: 'Custom est prompt.',
      roleLabel: 'Custom Est BYOS Bot',
      policyEpoch: owner.policyEpoch,
      createdByActorId: owner.actorId,
    });
    customRuntime.modelStore.seedBotModel({
      botId: 'bot-custom-est',
      tenantId: TENANT_MAIN,
      ownerActorId: owner.actorId,
      space: PROJECT_A,
      defaultModelId: 'gemini-4-neon',
      connectionId: 'conn-byos-agy',
      budgetCents: 100,
      currency: 'CNY',
      billingOwner: 'owner-custom-est',
      policyEpoch: owner.policyEpoch,
    });

    const convRes = await customRuntime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-custom-est-1',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-custom-est',
        draftId: 'draft-custom-est-1',
        firstMessage: {
          text: 'Test custom estimator',
          attachmentIds: [],
          quoteRefs: [],
        },
        modelRevision: 'modelrev-1',
      },
    });
    expect(convRes.ok).toBe(true);
    if (convRes.ok) {
      const data = convRes.data as { requestId: string };
      const resv = await customRuntime.modelStore.getBudgetReservationByRequest(
        TENANT_MAIN,
        data.requestId,
      );
      expect(resv?.reservedCents).toBe(7);
      expect(resv?.actualExecutionChannel).toBe('byos_internal_self_use');
      expect(resv?.actualModelVersion).toBe('gemini-4-neon');
    }

    // Marking conn-byos-agy unavailable MUST Fail-Closed with 422 CAPABILITY_UNSUPPORTED.
    customRuntime.modelStore.setConnectionStatus(
      TENANT_MAIN,
      'conn-byos-agy',
      'unavailable',
      'live_byos_disabled',
    );
    const blockedRes = await customRuntime.dispatch({
      method: 'POST',
      pathname: `${WB30_ROUTE_PREFIX}/conversations`,
      actor: owner,
      body: {
        operationId: 'op-custom-est-blocked',
        space: PROJECT_A,
        expectedRevision: null,
        expectedPolicyEpoch: owner.policyEpoch,
        botId: 'bot-custom-est',
        draftId: 'draft-custom-est-2',
        firstMessage: {
          text: 'Must fail closed when BYOS connection unavailable',
          attachmentIds: [],
          quoteRefs: [],
        },
        modelRevision: 'modelrev-1',
      },
    });
    expect(blockedRes.ok).toBe(false);
    if (!blockedRes.ok) {
      expect(blockedRes.httpStatus).toBe(422);
      expect(blockedRes.error.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(blockedRes.error.details?.reason).toBe('connection_unavailable');
    }
    expect(customRuntime.host.executor.realModelCalls).toBe(0);
  });
});
